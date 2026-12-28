/**
 * src/modules/pins/guest-pin-resolver.mjs
 *
 * Layer-3 Unified 4-Tier Zero-Cookie Guest Pin Resolver (`< 350 LOC`):
 *   - Tier 0: Auth SERP in-memory `image_signature` dictionary match
 *   - Tier 1: `extractTier1NestedPinId` (strictly rejecting `videos.id`, `board.id`, `pinner.id`)
 *   - Tier 2: Batched PG16 `image_signature` lookup across Guest SERP, Newborn, and Popular Pins (`/736x/`)
 *   - Tier 3a: Deduplicated per-`creator_username` Pidgets (`maxPidgetsCreators = 50`, clamp `200`, `Semaphore(2)`, `_repin_source: 'pidgets'`)
 *   - Tier 3b: Deduplicated per-`(boardOwner, boardSlug)` Pidgets board feed fallback for Tier 3a misses (gated on breaker + non-429)
 *   - Tier 4: Returns unresolved items (`unresolvedPins`) for atomic persistence via `persistGuestSerpAndUnresolvedTx`
 */

import { Semaphore } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_ORIGINS } from '../../lib/pinterest-hosts.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { extractImageSignature, RESERVED_PINTEREST_PATHS, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { extractCanonicalNumericPinId, globalPidgetsCircuitBreaker, pinterestRequestJson } from '../../core/pinterest/index.mjs';
import { buildPidgetsBoardPinsUrl, buildPidgetsUserPinsUrl } from '../../core/pinterest/urls.mjs';

const MAX_GUEST_PIDGETS_CREATORS = 50;
const MAX_GUEST_PIDGETS_CAP = 200;
const SQL_BATCH_CHUNK_SIZE = 500;
const SNOWFLAKE_PIN_ID_RE = /^\d{10,30}$/;
const SEO_URL_PIN_RE = /\/pin\/(\d{10,30})(?:\/|\?|#|$)/;
const SAFE_CREATOR_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;
const SAFE_BOARD_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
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

function isGuestE1ItemWithinAgeWindow(rawPin, maxAgeDays = 0, nowMs = Date.now()) {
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

function getRawItemSaves(item) {
  const rawPin = item?.rawPin || item?.raw_item || item;
  const raw = rawPin?.aggregated_pin_data?.aggregated_stats?.saves ?? rawPin?.aggregated_stats?.saves ?? rawPin?.save_count ?? rawPin?.saves ?? item?.save_count ?? item?.saves;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : -1;
}

function getRawItemCreatedMs(item) {
  const rawPin = item?.rawPin || item?.raw_item || item;
  const rawDate = rawPin?.created_at || rawPin?.story_pin_data?.metadata?.pin_created_at || item?.pin_created_at || null;
  if (!rawDate) return -1;
  const ts = Date.parse(String(rawDate));
  return Number.isFinite(ts) ? ts : -1;
}

function getRawItemBoardRef(item) {
  const rawPin = item?.rawPin || item?.raw_item || item;
  const board = rawPin?.board && typeof rawPin.board === 'object' ? rawPin.board : null;
  let owner = toSafePrimitiveString(board?.owner?.username || rawPin?.board_owner || '').replace(/^@+/, '').trim().toLowerCase();
  let slug = toSafePrimitiveString(board?.slug || rawPin?.board_slug || '').replace(/^\/+|\/+$/g, '').trim();
  const rawUrl = toSafePrimitiveString(board?.url || rawPin?.board_url || '').trim();
  if ((!owner || !slug) && rawUrl) {
    const absUrl = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    let pathname = rawUrl.split(/[?#]/, 1)[0];
    if (/^https?:\/\//i.test(absUrl)) {
      try { pathname = new URL(absUrl).pathname; } catch (_) { pathname = ''; }
    }
    const segs = pathname.split('/').map((s) => {
      try { return decodeURIComponent(s).trim(); } catch (_) { return s.trim(); }
    }).filter(Boolean);
    if (segs.length >= 2) {
      if (!owner) owner = segs[0].replace(/^@+/, '').toLowerCase();
      if (!slug) slug = segs[1];
    }
  }
  if (!owner) owner = item?.creatorUsername || getRawItemCreatorUsername(item) || '';
  if (!owner || owner.includes('..') || RESERVED_PINTEREST_PATHS.has(owner) || !SAFE_CREATOR_RE.test(owner)) return null;
  if (!slug || slug.includes('..') || !SAFE_BOARD_SLUG_RE.test(slug)) return null;
  return { boardOwner: owner, boardSlug: slug, key: `${owner}/${slug.toLowerCase()}` };
}

function buildPidgetsSigMap(res) {
  const sigMap = new Map();
  for (const cp of (Array.isArray(res?.data?.data?.pins) ? res.data.data.pins : [])) {
    const cpid = toSafePrimitiveString(cp?.id ?? '').trim();
    const cpSig = SNOWFLAKE_PIN_ID_RE.test(cpid) ? getRawItemImageSignature(cp) : null;
    if (cpSig && !sigMap.has(cpSig)) sigMap.set(cpSig, { pinId: cpid, rawPidgetPin: cp });
  }
  return sigMap;
}

function buildPidgetsExtra(entry, rawPidgetPin) {
  const extra = {};
  const rawRepins = entry.rawPin?.repin_count;
  if (rawPidgetPin?.repin_count != null && (rawRepins == null || Number(rawRepins) === 0)) {
    extra.repin_count = rawPidgetPin.repin_count;
    extra._repin_source = 'pidgets';
  }
  if (rawPidgetPin?.pinner && typeof rawPidgetPin.pinner === 'object') {
    extra.pinner = { ...(entry.rawPin?.pinner || {}), ...rawPidgetPin.pinner };
  }
  return extra;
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

export async function resolveGuestPinsFourTier(rawEntries = [], options = {}) {
  const {
    sql = null, router = null, fetchImpl = undefined, dispatcher = undefined, workspaceId = null, keywordId = null,
    authSignatureDict = null, rawAuthResults = null, ignoredPinSet = new Set(), excludeIgnoredPins = true,
    maxAgeDays = 0, maxPidgetsCreators = MAX_GUEST_PIDGETS_CREATORS, nowMs = Date.now(), signal = null,
    normalizeItemFn = null, allowPidgetsWithoutRouter = false
  } = options;
  const stats = {
    input_count: Array.isArray(rawEntries) ? rawEntries.length : 0, stale_skipped: 0,
    tier0_auth_dict_resolved: 0, tier1_nested_resolved: 0, tier2_ump_sig_resolved: 0,
    tier3_pidgets_resolved: 0, tier3b_pidgets_board_resolved: 0, pidgets_creators_queried: 0,
    pidgets_boards_queried: 0, unresolved_dropped: 0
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
  const creatorCap = (maxPidgetsCreators !== undefined && maxPidgetsCreators !== null && Number.isFinite(parsedCap)) ? Math.max(0, Math.min(MAX_GUEST_PIDGETS_CAP, Math.trunc(parsedCap))) : MAX_GUEST_PIDGETS_CREATORS;
  const freshCutoffMs = nowMs - (30 * MS_PER_DAY);
  const sortedPendingTier3 = [...pendingTier3].sort((a, b) => {
    const aMs = getRawItemCreatedMs(a);
    const bMs = getRawItemCreatedMs(b);
    const freshDiff = (bMs >= freshCutoffMs ? 1 : 0) - (aMs >= freshCutoffMs ? 1 : 0);
    if (freshDiff !== 0) return freshDiff;
    const savesDiff = getRawItemSaves(b) - getRawItemSaves(a);
    if (savesDiff !== 0) return savesDiff;
    if (bMs !== aMs) return bMs - aMs;
    return String(a.imageSignature || '').localeCompare(String(b.imageSignature || ''));
  });
  const byCreator = new Map();
  const pendingTier3b = [];
  for (const entry of sortedPendingTier3) {
    if (!canQueryPidgets || creatorCap <= 0) { stats.unresolved_dropped++; unresolvedPins.push(entry); continue; }
    if (!entry.creatorUsername) {
      if (getRawItemBoardRef(entry)) pendingTier3b.push(entry);
      else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
      continue;
    }
    const list = byCreator.get(entry.creatorUsername);
    if (list) list.push(entry);
    else if (byCreator.size < creatorCap) byCreator.set(entry.creatorUsername, [entry]);
    else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
  }

  const pidgetsBreaker = router?.pidgetsBreaker || globalPidgetsCircuitBreaker;
  const sem = new Semaphore(2);
  const referer = `${PINTEREST_ORIGINS.WWW}/`;
  const fetchPidgetsJson = (url) => (
    router && typeof router.requestJson === 'function'
      ? router.requestJson(url, { endpointKey: 'pidgets', referer, signal }).catch(() => ({ ok: false, data: null }))
      : pinterestRequestJson(url, { endpointKey: 'pidgets', zone: 'ZERO_COOKIE', referer, signal, fetchImpl, dispatcher, circuitBreaker: pidgetsBreaker }).catch(() => ({ ok: false, data: null }))
  );

  let tier3aHit429 = false;
  if (byCreator.size > 0) {
    await Promise.all(Array.from(byCreator.entries()).map(([username, entries]) => sem.run(async () => {
      if (signal?.aborted || pidgetsBreaker?.isOpen?.() || tier3aHit429) { stats.unresolved_dropped += entries.length; unresolvedPins.push(...entries); return; }
      stats.pidgets_creators_queried++;
      const tier3aRes = await fetchPidgetsJson(buildPidgetsUserPinsUrl(username));
      const hit429 = Number(tier3aRes?.status) === 429 || tier3aRes?.rateLimited === true;
      if (hit429) tier3aHit429 = true;
      const creatorSigMap = buildPidgetsSigMap(tier3aRes);
      for (const entry of entries) {
        const hit = creatorSigMap.get(entry.imageSignature);
        if (hit) {
          const outcome3 = pushResolved(entry, hit.pinId, 'tier3_pidgets', buildPidgetsExtra(entry, hit.rawPidgetPin));
          if (outcome3 === 'resolved') stats.tier3_pidgets_resolved++;
          else if (outcome3 !== 'ignored' && outcome3 !== 'duplicate') { stats.unresolved_dropped++; unresolvedPins.push(entry); }
        } else if (!hit429 && !signal?.aborted && !pidgetsBreaker?.isOpen?.() && getRawItemBoardRef(entry)) {
          pendingTier3b.push(entry);
        } else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
      }
    })));
  }

  if (pendingTier3b.length > 0) {
    const boardCap = Math.max(0, creatorCap - byCreator.size);
    if (!canQueryPidgets || boardCap <= 0 || signal?.aborted || pidgetsBreaker?.isOpen?.() || tier3aHit429) {
      stats.unresolved_dropped += pendingTier3b.length;
      unresolvedPins.push(...pendingTier3b);
    } else {
      const byBoard = new Map();
      for (const entry of pendingTier3b) {
        const ref = getRawItemBoardRef(entry);
        if (!ref) { stats.unresolved_dropped++; unresolvedPins.push(entry); continue; }
        const existing = byBoard.get(ref.key);
        if (existing) existing.entries.push(entry);
        else if (byBoard.size < boardCap) byBoard.set(ref.key, { ...ref, entries: [entry] });
        else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
      }
      let tier3bHit429 = false;
      await Promise.all(Array.from(byBoard.values()).map(({ boardOwner, boardSlug, entries }) => sem.run(async () => {
        if (signal?.aborted || pidgetsBreaker?.isOpen?.() || tier3aHit429 || tier3bHit429) {
          stats.unresolved_dropped += entries.length;
          unresolvedPins.push(...entries);
          return;
        }
        stats.pidgets_boards_queried++;
        const tier3bRes = await fetchPidgetsJson(buildPidgetsBoardPinsUrl(boardOwner, boardSlug));
        if (Number(tier3bRes?.status) === 429 || tier3bRes?.rateLimited === true) tier3bHit429 = true;
        const boardSigMap = buildPidgetsSigMap(tier3bRes);
        for (const entry of entries) {
          const hit = boardSigMap.get(entry.imageSignature);
          if (hit) {
            const outcome3b = pushResolved(entry, hit.pinId, 'tier3b_pidgets_board', buildPidgetsExtra(entry, hit.rawPidgetPin));
            if (outcome3b === 'resolved') { stats.tier3_pidgets_resolved++; stats.tier3b_pidgets_board_resolved++; }
            else if (outcome3b !== 'ignored' && outcome3b !== 'duplicate') { stats.unresolved_dropped++; unresolvedPins.push(entry); }
          } else { stats.unresolved_dropped++; unresolvedPins.push(entry); }
        }
      })));
    }
  }

  return { resolvedPins: Array.from(resolvedMap.values()), unresolvedPins, signatureToPinId, stats };
}
