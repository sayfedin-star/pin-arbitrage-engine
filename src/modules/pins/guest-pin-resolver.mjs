/**
 * src/modules/pins/guest-pin-resolver.mjs
 *
 * Layer-3 Unified 4-Tier Zero-Cookie Guest Pin Resolver (`< 350 LOC`):
 *   - Tier 0: Auth SERP in-memory `image_signature` dictionary match
 *   - Tier 1: `extractTier1NestedPinId` (strictly rejecting `videos.id`, `board.id`, `pinner.id`)
 *   - Tier 2: Batched PG16 `image_signature` lookup across Guest SERP, Newborn, and Popular Pins (`/736x/`)
 *   - Tier 3: Deduplicated per-`creator_username` Pidgets (`maxPidgetsCreators = 50`, `Semaphore(4)`, `_repin_source: 'pidgets'`)
 *   - Tier 4: Persist unresolved items in `keyword_serp_guest_unresolved` & `'sig:' || image_signature` in `keyword_serp_daily_history`
 */

import { Semaphore } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { extractImageSignature, RESERVED_PINTEREST_PATHS, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { extractCanonicalNumericPinId, globalPidgetsCircuitBreaker, pinterestRequestJson } from '../../core/pinterest/index.mjs';

const MAX_GUEST_PIDGETS_CREATORS = 50;
const SQL_BATCH_CHUNK_SIZE = 500;
const SNOWFLAKE_PIN_ID_RE = /^\d{10,30}$/;
const SEO_URL_PIN_RE = /\/pin\/(\d{10,30})(?:\/|\?|#|$)/;
const SAFE_CREATOR_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;
const MS_PER_DAY = 86_400_000;

function extractTier1NestedPinId(rawPin) {
  if (!rawPin || typeof rawPin !== 'object') return null;
  const blocked = new Set();
  for (const val of [
    rawPin?.videos?.id, rawPin?.videos?.video_list?.id, rawPin?.board?.id, rawPin?.board?.entityId, rawPin?.board?.owner?.id,
    rawPin?.pinner?.id, rawPin?.pinner?.entityId, rawPin?.origin_pinner?.id, rawPin?.native_creator?.id, rawPin?.creator?.id, rawPin?.aggregated_pin_data?.id
  ]) {
    const s = toSafePrimitiveString(val).trim();
    if (s) blocked.add(s);
  }
  const seoUrlStr = toSafePrimitiveString(rawPin.seo_url || rawPin.seoUrl || '');
  const seoMatch = seoUrlStr ? seoUrlStr.match(SEO_URL_PIN_RE)?.[1] : null;
  for (const raw of [rawPin.story_pin_data?.parent_pin?.id, rawPin.story_pin_data?.metadata?.root_pin_id, rawPin.origin_pin?.id, rawPin.originPin?.id, seoMatch]) {
    const s = toSafePrimitiveString(raw).trim();
    if (SNOWFLAKE_PIN_ID_RE.test(s) && !blocked.has(s)) return s;
  }
  return null;
}

function isGuestE1ItemWithinAgeWindow(rawPin, maxAgeDays = 30, nowMs = Date.now()) {
  const cap = Number(maxAgeDays);
  if (!Number.isFinite(cap) || cap <= 0) return true;
  const rawDate = rawPin?.created_at || rawPin?.story_pin_data?.metadata?.pin_created_at || null;
  if (!rawDate) return true;
  const ts = Date.parse(String(rawDate));
  return !Number.isFinite(ts) || Math.max(0, (nowMs - ts) / MS_PER_DAY) <= cap;
}

function getRawItemImageSignature(item) {
  const rawPin = item?.rawPin || item?.raw_item || item;
  const direct = toSafePrimitiveString(item?.image_signature || rawPin?.image_signature || rawPin?.imageSignature || '').trim().toLowerCase();
  if (IMAGE_SIG_RE.test(direct)) return direct;
  const imgUrl = toSafePrimitiveString(rawPin?.images?.['736x']?.url || rawPin?.images?.orig?.url || rawPin?.images?.['474x']?.url || rawPin?.images?.['564x']?.url || rawPin?.images?.['237x']?.url || rawPin?.images?.['236x']?.url || item?.image_url || rawPin?.image_url || '');
  const sig = extractImageSignature(rawPin, imgUrl);
  return sig && IMAGE_SIG_RE.test(sig) ? sig.toLowerCase() : null;
}

function getRawItemCreatorUsername(item) {
  const rawPin = item?.rawPin || item?.raw_item || item;
  const raw = toSafePrimitiveString(item?.creator_username || rawPin?.pinner?.username || rawPin?.creator?.username || rawPin?.native_creator?.username || '').replace(/^@+/, '').trim().toLowerCase();
  return (!raw || raw.includes('..') || RESERVED_PINTEREST_PATHS.has(raw) || !SAFE_CREATOR_RE.test(raw)) ? null : raw;
}

function buildAuthSigDictFromResults(rawAuthResults = []) {
  const bySig = new Map();
  for (const item of (Array.isArray(rawAuthResults) ? rawAuthResults : [])) {
    if (!item || typeof item !== 'object' || (item.type && item.type !== 'pin')) continue;
    const pid = extractCanonicalNumericPinId(item);
    const sig = pid ? getRawItemImageSignature(item) : null;
    if (!pid || !sig) continue;
    const saves = Number(item.aggregated_pin_data?.aggregated_stats?.saves ?? item.save_count);
    const entry = {
      pin_id: pid, image_signature: sig,
      clean_domain: toSafePrimitiveString(item.domain || item.clean_domain || '').replace(/^www\./i, '').trim().toLowerCase(),
      creator_username: toSafePrimitiveString(item.pinner?.username || '').replace(/^@+/, '').trim().toLowerCase(),
      destination_url: toSafePrimitiveString(item.link || item.destination_url || '').trim(),
      save_count: Number.isFinite(saves) ? saves : -1, raw_item: item
    };
    const list = bySig.get(sig);
    if (list) { if (!list.some((x) => x.pin_id === pid)) list.push(entry); } else bySig.set(sig, [entry]);
  }
  return bySig;
}

function pickBestAuthMatch(matches, candDomain, candCreator, candDest) {
  if (!Array.isArray(matches) || matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  return [...matches].sort((a, b) => (
    ((candDomain && candCreator && b.clean_domain === candDomain && b.creator_username === candCreator ? 1 : 0) - (candDomain && candCreator && a.clean_domain === candDomain && a.creator_username === candCreator ? 1 : 0)) ||
    ((candDest && b.destination_url === candDest ? 1 : 0) - (candDest && a.destination_url === candDest ? 1 : 0)) ||
    (b.save_count - a.save_count) || a.pin_id.localeCompare(b.pin_id)
  ))[0];
}

async function lookupTier2Signatures(sql, pendingEntries, { workspaceId = null, keywordId = null } = {}) {
  if (typeof sql !== 'function' || pendingEntries.length === 0) return new Map();
  const payload = pendingEntries.filter((e) => e.imageSignature).map((e) => ({
    image_signature: e.imageSignature,
    clean_domain: toSafePrimitiveString(e.cleanDomain || e.rawPin?.domain || '').toLowerCase().replace(/^www\./, ''),
    creator_username: e.creatorUsername || '',
    destination_url: toSafePrimitiveString(e.destinationUrl || e.rawPin?.link || '')
  })).sort((a, b) => a.image_signature.localeCompare(b.image_signature));
  if (payload.length === 0) return new Map();
  const wid = parseStrictPositiveInt(workspaceId) || 0;
  const kid = parseStrictPositiveInt(keywordId) || 0;
  const map = new Map();
  try {
    for (let offset = 0; offset < payload.length; offset += SQL_BATCH_CHUNK_SIZE) {
      const batchPayload = payload.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
      const rows = await sql`
        SELECT DISTINCT ON (g.image_signature) g.image_signature, ump.pin_id
        FROM jsonb_to_recordset(${jsonbParam(sql, batchPayload)}) AS g(image_signature text, clean_domain text, creator_username text, destination_url text)
        JOIN universal_master_pins ump ON ump.image_signature = g.image_signature AND ump.image_signature IS NOT NULL AND ump.image_signature <> '' AND ${liveMasterPinPredicateSql(sql, 'ump')}
        LEFT JOIN keyword_serp_positions ksp_cur ON ksp_cur.workspace_id = ${wid} AND ksp_cur.keyword_id = ${kid} AND ksp_cur.pin_id = ump.pin_id
        LEFT JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id
        ORDER BY g.image_signature ASC, (ksp_cur.pin_id IS NOT NULL) DESC, (wnp.pin_id IS NOT NULL) DESC,
          (g.clean_domain <> '' AND ump.clean_domain = g.clean_domain AND g.creator_username <> '' AND LOWER(COALESCE(ump.creator_username, '')) = g.creator_username) DESC,
          (g.destination_url <> '' AND ump.destination_url IS NOT NULL AND ump.destination_url = g.destination_url) DESC,
          COALESCE(ump.save_count, -1) DESC, ump.is_hydrated DESC, ump.pin_id ASC;
      `;
      for (const r of (Array.isArray(rows) ? rows : [])) {
        const sig = String(r?.image_signature || '').toLowerCase();
        const pid = String(r?.pin_id || '').trim();
        if (sig && SNOWFLAKE_PIN_ID_RE.test(pid)) map.set(sig, pid);
      }
    }
    const remaining = payload.map((p) => p.image_signature).filter((s) => !map.has(s));
    if (remaining.length > 0 && wid > 0) {
      for (let offset = 0; offset < remaining.length; offset += SQL_BATCH_CHUNK_SIZE) {
        const batchRemaining = remaining.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
        const popRows = await sql`
          SELECT DISTINCT ON (kpph.image_signature) kpph.image_signature, kpph.resolved_pin_id AS pin_id
          FROM keyword_popular_pins_history kpph
          JOIN universal_master_pins ump_p
            ON ump_p.pin_id = kpph.resolved_pin_id
           AND ${liveMasterPinPredicateSql(sql, 'ump_p')}
          WHERE kpph.image_signature = ANY(${batchRemaining}::text[])
            AND kpph.resolved_pin_id IS NOT NULL
          ORDER BY kpph.image_signature ASC, kpph.recorded_date DESC;
        `;
        for (const r of (Array.isArray(popRows) ? popRows : [])) {
          const sig = String(r?.image_signature || '').toLowerCase();
          const pid = String(r?.pin_id || '').trim();
          if (sig && SNOWFLAKE_PIN_ID_RE.test(pid) && !map.has(sig)) map.set(sig, pid);
        }
      }
    }
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[guest-pin-resolver] Tier 2 signature lookup warning:', redactSecrets(err?.message || String(err)));
  }
  return map;
}

async function persistTier4Unresolved(txOrSql, { workspaceId, keywordId, unresolvedPins = [] }) {
  const wid = parseStrictPositiveInt(workspaceId);
  const kid = parseStrictPositiveInt(keywordId);
  if (typeof txOrSql !== 'function' || !wid || !kid || unresolvedPins.length === 0) return 0;
  const dedup = [];
  const seen = new Set();
  for (const u of unresolvedPins) {
    const sig = String(u?.image_signature || u?.imageSignature || '').trim().toLowerCase();
    const rawGRank = u?.guest_rank_position ?? u?.guestRank;
    const gRank = rawGRank != null ? Number(rawGRank) : NaN;
    if (!IMAGE_SIG_RE.test(sig) || !Number.isInteger(gRank) || gRank < 1 || seen.has(sig)) continue;
    seen.add(sig);
    dedup.push({
      image_signature: sig, guest_rank_position: gRank, title: u.title || null, domain: u.domain || null,
      clean_domain: u.clean_domain || u.cleanDomain || null, destination_url: u.destination_url || u.destinationUrl || null,
      image_url: u.image_url || u.imageUrl || null, creator_username: u.creator_username || u.creatorUsername || null,
      board_name: u.board_name || null, save_count: u.save_count ?? null, repin_count: u.repin_count ?? null, dominant_color: u.dominant_color || '#888888'
    });
  }
  if (dedup.length === 0) return 0;
  dedup.sort((a, b) => a.image_signature.localeCompare(b.image_signature));

  for (let offset = 0; offset < dedup.length; offset += SQL_BATCH_CHUNK_SIZE) {
    const batchDedup = dedup.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
    await txOrSql`
      INSERT INTO keyword_serp_guest_unresolved (
        workspace_id, keyword_id, image_signature, guest_rank_position, prev_guest_rank_position, last_known_guest_rank,
        guest_seen_count, is_displaced, displaced_date, title, domain, clean_domain, destination_url, image_url,
        creator_username, board_name, save_count, repin_count, dominant_color, first_seen_at, last_seen_at, updated_at
      )
      SELECT ${wid}, ${kid}, u.image_signature, u.guest_rank_position, NULL::int, u.guest_rank_position,
        1, FALSE, NULL, u.title, u.domain, u.clean_domain, u.destination_url, u.image_url,
        u.creator_username, u.board_name, u.save_count, u.repin_count, COALESCE(NULLIF(u.dominant_color, ''), '#888888'), NOW(), NOW(), NOW()
      FROM jsonb_to_recordset(${jsonbParam(txOrSql, batchDedup)}) AS u(
        image_signature text, guest_rank_position int, title text, domain text, clean_domain text, destination_url text,
        image_url text, creator_username text, board_name text, save_count bigint, repin_count bigint, dominant_color text
      ) ORDER BY u.image_signature ASC
      ON CONFLICT (workspace_id, keyword_id, image_signature) DO UPDATE SET
        prev_guest_rank_position = CASE WHEN keyword_serp_guest_unresolved.guest_rank_position IS NOT NULL AND (keyword_serp_guest_unresolved.last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN keyword_serp_guest_unresolved.guest_rank_position ELSE COALESCE(keyword_serp_guest_unresolved.prev_guest_rank_position, EXCLUDED.prev_guest_rank_position) END,
        guest_rank_position = EXCLUDED.guest_rank_position, last_known_guest_rank = EXCLUDED.guest_rank_position,
        guest_seen_count = CASE WHEN (keyword_serp_guest_unresolved.last_seen_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN keyword_serp_guest_unresolved.guest_seen_count + 1 ELSE keyword_serp_guest_unresolved.guest_seen_count END,
        is_displaced = FALSE, displaced_date = NULL, last_seen_at = NOW(), updated_at = NOW();
    `;
    await txOrSql`
      INSERT INTO keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, image_signature, auth_rank, guest_rank, recorded_at)
      SELECT ${wid}, ${kid}, (NOW() AT TIME ZONE 'UTC')::date, 'sig:' || u.image_signature, NULL, u.image_signature, NULL, u.guest_rank_position, NOW()
      FROM jsonb_to_recordset(${jsonbParam(txOrSql, batchDedup)}) AS u(image_signature text, guest_rank_position int)
      WHERE u.image_signature ~ '^[0-9a-f]{32}$' AND u.guest_rank_position >= 1 ORDER BY u.image_signature ASC
      ON CONFLICT (workspace_id, keyword_id, recorded_date, entity_key) DO UPDATE SET
        guest_rank = LEAST(COALESCE(keyword_serp_daily_history.guest_rank, EXCLUDED.guest_rank), EXCLUDED.guest_rank), recorded_at = NOW();
    `;
  }
  return dedup.length;
}

export async function resolveGuestPinsFourTier(rawEntries = [], options = {}) {
  const {
    sql = null, router = null, fetchImpl = undefined, workspaceId = null, keywordId = null,
    authSignatureDict = null, rawAuthResults = null, ignoredPinSet = new Set(), excludeIgnoredPins = true,
    maxAgeDays = 30, maxPidgetsCreators = MAX_GUEST_PIDGETS_CREATORS, nowMs = Date.now(), signal = null,
    normalizeItemFn = null, persistTier4 = false, allowPidgetsWithoutRouter = false
  } = options;
  const stats = {
    input_count: Array.isArray(rawEntries) ? rawEntries.length : 0, stale_skipped: 0,
    tier0_auth_dict_resolved: 0, tier1_nested_resolved: 0, tier2_ump_sig_resolved: 0,
    tier3_pidgets_resolved: 0, tier4_unresolved_persisted: 0, pidgets_creators_queried: 0, unresolved_dropped: 0
  };
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return { resolvedPins: [], unresolvedPins: [], signatureToPinId: new Map(), stats };

  const authDict = authSignatureDict instanceof Map ? authSignatureDict : (Array.isArray(rawAuthResults) && rawAuthResults.length > 0 ? buildAuthSigDictFromResults(rawAuthResults) : null);
  const resolvedMap = new Map(), signatureToPinId = new Map(), seenDedupKeys = new Set(), pendingTier2 = [], unresolvedPins = [];

  const pushResolved = (entry, numericPinId, tier, extraRaw = null) => {
    if (!SNOWFLAKE_PIN_ID_RE.test(numericPinId)) return 'filtered';
    if (excludeIgnoredPins && ignoredPinSet instanceof Set && ignoredPinSet.has(numericPinId)) return 'ignored';
    if (resolvedMap.has(numericPinId)) {
      if (entry.imageSignature && !signatureToPinId.has(entry.imageSignature)) signatureToPinId.set(entry.imageSignature, numericPinId);
      return 'duplicate';
    }
    const rawPin = entry?.rawPin || entry?.raw_item || entry;
    const mergedRaw = extraRaw ? { ...rawPin, ...extraRaw, id: numericPinId, pin_id: numericPinId } : { ...rawPin, id: numericPinId, pin_id: numericPinId };
    const norm = typeof normalizeItemFn === 'function'
      ? normalizeItemFn(mergedRaw, entry, extraRaw)
      : { ...entry, pin_id: numericPinId, numeric_pin_id: numericPinId, raw_item: mergedRaw, resolution_tier: tier, ...(extraRaw?._repin_source === 'pidgets' ? { _repin_source: 'pidgets', has_hydrated_repins: true } : {}) };
    const finalId = String(norm?.pin_id || numericPinId);
    if (!norm || !SNOWFLAKE_PIN_ID_RE.test(finalId)) return 'filtered';
    if (excludeIgnoredPins && ignoredPinSet instanceof Set && ignoredPinSet.has(finalId)) return 'ignored';
    if (resolvedMap.has(finalId)) {
      if (entry.imageSignature && !signatureToPinId.has(entry.imageSignature)) signatureToPinId.set(entry.imageSignature, finalId);
      return 'duplicate';
    }
    resolvedMap.set(finalId, norm);
    if (entry.imageSignature) signatureToPinId.set(entry.imageSignature, finalId);
    return 'resolved';
  };

  for (const rawEntry of rawEntries) {
    const rawPin = rawEntry?.rawPin || rawEntry?.raw_item || rawEntry;
    if (!rawPin || typeof rawPin !== 'object') continue;
    const imageSignature = getRawItemImageSignature(rawEntry);
    const rawId = toSafePrimitiveString(rawEntry.numeric_pin_id ?? rawPin.id ?? rawPin.pin_id ?? '').trim();
    const dedupKey = SNOWFLAKE_PIN_ID_RE.test(rawId) ? `id:${rawId}` : (imageSignature ? `sig:${imageSignature}` : (rawId ? `raw:${rawId}` : null));
    if (dedupKey) { if (seenDedupKeys.has(dedupKey)) continue; seenDedupKeys.add(dedupKey); }
    if (!isGuestE1ItemWithinAgeWindow(rawPin, maxAgeDays, nowMs)) { stats.stale_skipped++; continue; }
    const item = {
      ...rawEntry, rawPin, imageSignature, creatorUsername: getRawItemCreatorUsername(rawEntry),
      cleanDomain: toSafePrimitiveString(rawEntry.clean_domain || rawPin.domain || '').toLowerCase().replace(/^www\./, ''),
      destinationUrl: toSafePrimitiveString(rawEntry.destination_url || rawPin.link || '')
    };
    if (SNOWFLAKE_PIN_ID_RE.test(rawId)) { pushResolved(item, rawId, 'direct_numeric'); continue; }
    if (imageSignature && authDict?.has(imageSignature)) {
      const hit = pickBestAuthMatch(authDict.get(imageSignature), item.cleanDomain, item.creatorUsername, item.destinationUrl);
      const outcome0 = hit ? pushResolved(item, hit.pin_id, 'tier0_auth_dict', hit.raw_item || null) : null;
      if (outcome0 === 'resolved') { stats.tier0_auth_dict_resolved++; continue; }
      if (outcome0 === 'ignored' || outcome0 === 'duplicate') continue;
    }
    const nestedPinId = extractTier1NestedPinId(rawPin);
    if (nestedPinId) {
      const outcome1 = pushResolved(item, nestedPinId, 'tier1_nested_id');
      if (outcome1 === 'resolved') stats.tier1_nested_resolved++;
      else if (outcome1 !== 'ignored' && outcome1 !== 'duplicate') { stats.unresolved_dropped++; unresolvedPins.push(item); }
      continue;
    }
    if (!imageSignature) { stats.unresolved_dropped++; continue; }
    pendingTier2.push(item);
  }

  const pendingTier3 = [];
  if (pendingTier2.length > 0) {
    const umpSigMap = await lookupTier2Signatures(sql, pendingTier2, { workspaceId, keywordId });
    for (const entry of pendingTier2) {
      const hitPid = umpSigMap.get(entry.imageSignature);
      if (hitPid) {
        const outcome2 = pushResolved(entry, hitPid, 'tier2_ump_sig');
        if (outcome2 === 'resolved') stats.tier2_ump_sig_resolved++;
        else if (outcome2 !== 'ignored' && outcome2 !== 'duplicate') { stats.unresolved_dropped++; unresolvedPins.push(entry); }
      } else pendingTier3.push(entry);
    }
  }

  const canQueryPidgets = Boolean(!signal?.aborted && ((router && typeof router.requestJson === 'function') || allowPidgetsWithoutRouter));
  const parsedCap = Number(maxPidgetsCreators);
  const creatorCap = (maxPidgetsCreators !== undefined && maxPidgetsCreators !== null && Number.isFinite(parsedCap)) ? Math.max(0, Math.min(50, Math.trunc(parsedCap))) : MAX_GUEST_PIDGETS_CREATORS;
  const byCreator = new Map();
  for (const entry of pendingTier3) {
    if (!canQueryPidgets || creatorCap <= 0 || !entry.creatorUsername) { stats.unresolved_dropped++; unresolvedPins.push(entry); continue; }
    const list = byCreator.get(entry.creatorUsername);
    if (list) list.push(entry); else if (byCreator.size < creatorCap) byCreator.set(entry.creatorUsername, [entry]);
    else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
  }

  if (byCreator.size > 0) {
    const pidgetsBreaker = router?.pidgetsBreaker || globalPidgetsCircuitBreaker;
    const sem = new Semaphore(4);
    await Promise.all(Array.from(byCreator.entries()).map(([username, entries]) => sem.run(async () => {
      if (signal?.aborted || pidgetsBreaker?.isOpen?.()) { stats.unresolved_dropped += entries.length; unresolvedPins.push(...entries); return; }
      stats.pidgets_creators_queried++;
      const url = `https://widgets.pinterest.com/v3/pidgets/users/${encodeURIComponent(username)}/pins/`;
      const res = router && typeof router.requestJson === 'function'
        ? await router.requestJson(url, { endpointKey: 'pidgets', referer: 'https://www.pinterest.com/', signal }).catch(() => ({ ok: false, data: null }))
        : await pinterestRequestJson(url, { endpointKey: 'pidgets', zone: 'ZERO_COOKIE', referer: 'https://www.pinterest.com/', signal, fetchImpl, circuitBreaker: pidgetsBreaker }).catch(() => ({ ok: false, data: null }));
      const creatorSigMap = new Map();
      for (const cp of (Array.isArray(res?.data?.data?.pins) ? res.data.data.pins : [])) {
        const cpid = toSafePrimitiveString(cp?.id ?? '').trim();
        const cpSig = SNOWFLAKE_PIN_ID_RE.test(cpid) ? getRawItemImageSignature(cp) : null;
        if (cpSig && !creatorSigMap.has(cpSig)) creatorSigMap.set(cpSig, { pinId: cpid, rawPidgetPin: cp });
      }
      for (const entry of entries) {
        const hit = creatorSigMap.get(entry.imageSignature);
        if (hit) {
          const extra = {};
          const rawRepins = entry.rawPin?.repin_count;
          if (hit.rawPidgetPin?.repin_count != null && (rawRepins == null || Number(rawRepins) === 0)) { extra.repin_count = hit.rawPidgetPin.repin_count; extra._repin_source = 'pidgets'; }
          if (hit.rawPidgetPin?.pinner && typeof hit.rawPidgetPin.pinner === 'object') extra.pinner = { ...(entry.rawPin?.pinner || {}), ...hit.rawPidgetPin.pinner };
          const outcome3 = pushResolved(entry, hit.pinId, 'tier3_pidgets', extra);
          if (outcome3 === 'resolved') stats.tier3_pidgets_resolved++;
          else if (outcome3 !== 'ignored' && outcome3 !== 'duplicate') { stats.unresolved_dropped++; unresolvedPins.push(entry); }
        } else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
      }
    })));
  }

  if (persistTier4 && unresolvedPins.length > 0 && typeof sql === 'function') {
    stats.tier4_unresolved_persisted = await persistTier4Unresolved(sql, { workspaceId, keywordId, unresolvedPins });
  }
  return { resolvedPins: Array.from(resolvedMap.values()), unresolvedPins, signatureToPinId, stats };
}
