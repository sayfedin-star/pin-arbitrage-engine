/**
 * src/modules/newborn/guest-e1-resolver.mjs
 *
 * Zero-Cookie Deterministic Numeric `pin_id` De-Obfuscation for Fresh Ungated Guest `e1_*` Pins (`< 360 LOC`).
 *
 * Guarantees `universal_master_pins.chk_ump_pin_id_numeric` (`^[0-9]{10,30}$`) is NEVER violated:
 * raw `e1_*` tokens are deterministically resolved to authentic numeric Snowflake `pin_id`s across
 * 3 strictly Zero-Cookie tiers before hydration, and any unresolved `e1_*` token is cleanly dropped:
 *   - Pre-filter: skips stale items whose `created_at` exceeds `max_age_days` before any DB/HTTP lookup.
 *   - Tier 1: Authentic nested pin ID (`story_pin_data.parent_pin.id`, `story_pin_data.metadata.root_pin_id`,
 *             `origin_pin.id`, or `seo_url` `/pin/<digits>/`) strictly rejecting `videos.id`, `board.id`, `pinner.id`.
 *   - Tier 2: Single batched 32-hex `image_signature` lookup against `universal_master_pins` (`0` HTTP requests).
 *   - Tier 3: Bounded Zero-Cookie Pidgets creator feed lookup (`widgets.pinterest.com/v3/pidgets/users/<username>/pins/`,
 *             deduplicated per unique `pinner.username` with a strict per-run cap) matching `image_signature`
 *             against the creator's latest 50 numeric pins.
 */

import { Semaphore } from '../../utils.mjs';
import { globalPidgetsCircuitBreaker } from '../../core/pinterest/client.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { normalizeSurfaceCandidatePin } from './surface-normalizers.mjs';

export const MAX_GUEST_PIDGETS_CREATORS = 25;

const SNOWFLAKE_PIN_ID_RE = /^\d{10,30}$/;
const SEO_URL_PIN_RE = /\/pin\/(\d{10,30})(?:\/|\?|#|$)/;
const SAFE_CREATOR_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;
const RESERVED_PINTEREST_PATHS = new Set([
  'pin', 'pins', 'search', 'ideas', 'resource', 'resources', 'settings',
  'today', 'explore', 'business', 'categories', 'topics', 'v3', 'pidgets',
  'users', 'boards', 'api', 'login', 'logout', 'auth', 'oauth', 'account'
]);
const MS_PER_DAY = 86_400_000;

function collectForbiddenNonPinIds(rawPin) {
  const blocked = new Set();
  const add = (val) => {
    const s = toSafePrimitiveString(val).trim();
    if (s) blocked.add(s);
  };
  add(rawPin?.videos?.id);
  add(rawPin?.videos?.video_list?.id);
  add(rawPin?.board?.id);
  add(rawPin?.board?.entityId);
  add(rawPin?.board?.owner?.id);
  add(rawPin?.pinner?.id);
  add(rawPin?.pinner?.entityId);
  add(rawPin?.origin_pinner?.id);
  add(rawPin?.native_creator?.id);
  add(rawPin?.creator?.id);
  add(rawPin?.aggregated_pin_data?.id);
  return blocked;
}

/**
 * Tier 1: Extracts an authentic numeric Snowflake pin ID from verified nested pin-ID paths ONLY.
 * Strictly rejects `videos.id`, `board.id`, and `pinner.id` collisions.
 */
export function extractTier1NestedPinId(rawPin) {
  if (!rawPin || typeof rawPin !== 'object') return null;
  const blocked = collectForbiddenNonPinIds(rawPin);
  const seoUrlStr = toSafePrimitiveString(rawPin.seo_url || rawPin.seoUrl || '');
  const seoMatch = seoUrlStr ? seoUrlStr.match(SEO_URL_PIN_RE)?.[1] : null;

  const candidates = [
    rawPin.story_pin_data?.parent_pin?.id,
    rawPin.story_pin_data?.metadata?.root_pin_id,
    rawPin.origin_pin?.id,
    rawPin.originPin?.id,
    seoMatch
  ];

  for (const raw of candidates) {
    const s = toSafePrimitiveString(raw).trim();
    if (SNOWFLAKE_PIN_ID_RE.test(s) && !blocked.has(s)) {
      return s;
    }
  }
  return null;
}

/**
 * Pre-filters Guest `e1_*` items on age when `created_at` is present so we never waste
 * DB or Pidgets lookups on stale pins beyond `maxAgeDays`.
 */
export function isGuestE1ItemWithinAgeWindow(rawPin, maxAgeDays = 30, nowMs = Date.now()) {
  const cap = Number(maxAgeDays);
  if (!Number.isFinite(cap) || cap <= 0) return true;
  const rawDate = rawPin?.created_at || rawPin?.story_pin_data?.metadata?.pin_created_at || null;
  if (!rawDate) return true;
  const ts = Date.parse(String(rawDate));
  if (!Number.isFinite(ts)) return true;
  const ageDays = Math.max(0, (nowMs - ts) / MS_PER_DAY);
  return ageDays <= cap;
}

function getRawItemImageSignature(rawPin) {
  const imgUrl = toSafePrimitiveString(
    rawPin?.images?.['736x']?.url
    || rawPin?.images?.orig?.url
    || rawPin?.images?.['474x']?.url
    || rawPin?.images?.['564x']?.url
    || rawPin?.images?.['237x']?.url
    || rawPin?.images?.['236x']?.url
    || rawPin?.image_url
    || ''
  );
  const sig = extractImageSignature(rawPin, imgUrl);
  return sig && IMAGE_SIG_RE.test(sig) ? sig.toLowerCase() : null;
}

function getRawItemCreatorUsername(rawPin) {
  const raw = toSafePrimitiveString(
    rawPin?.pinner?.username || rawPin?.creator?.username || rawPin?.native_creator?.username || ''
  ).replace(/^@+/, '').trim().toLowerCase();
  if (!raw || raw.includes('..') || RESERVED_PINTEREST_PATHS.has(raw)) return null;
  return SAFE_CREATOR_RE.test(raw) ? raw : null;
}

async function lookupTier2UmpSignatures(sql, pendingEntries) {
  if (typeof sql !== 'function' || pendingEntries.length === 0) return new Map();
  const payload = pendingEntries
    .filter((e) => e.imageSignature)
    .map((e) => ({
      image_signature: e.imageSignature,
      clean_domain: toSafePrimitiveString(e.rawPin?.domain || '').toLowerCase().replace(/^www\./, ''),
      creator_username: e.creatorUsername || '',
      destination_url: toSafePrimitiveString(e.rawPin?.link || '')
    }))
    .sort((a, b) => a.image_signature.localeCompare(b.image_signature));
  if (payload.length === 0) return new Map();

  try {
    const rows = await sql`
      SELECT DISTINCT ON (g.image_signature)
        g.image_signature,
        ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(sql, payload)}) AS g(
        image_signature text,
        clean_domain text,
        creator_username text,
        destination_url text
      )
      JOIN universal_master_pins ump
        ON ump.image_signature = g.image_signature
       AND ump.image_signature IS NOT NULL
       AND ump.image_signature <> ''
      ORDER BY
        g.image_signature ASC,
        (g.clean_domain <> '' AND LOWER(COALESCE(ump.clean_domain, '')) = g.clean_domain
          AND g.creator_username <> '' AND LOWER(COALESCE(ump.creator_username, '')) = g.creator_username) DESC,
        (g.destination_url <> '' AND ump.destination_url IS NOT NULL AND ump.destination_url = g.destination_url) DESC,
        COALESCE(ump.save_count, -1) DESC,
        ump.is_hydrated DESC,
        ump.pin_id ASC;
    `;
    const map = new Map();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      const sig = String(r?.image_signature || '').toLowerCase();
      const pid = String(r?.pin_id || '').trim();
      if (sig && SNOWFLAKE_PIN_ID_RE.test(pid)) map.set(sig, pid);
    }
    return map;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[newborn/guest-e1] Tier 2 UMP signature lookup warning:', redactSecrets(err?.message || String(err)));
    return new Map();
  }
}

/**
 * Resolves ungated Guest `e1_*` candidates to authentic numeric Snowflake `pin_id`s
 * using strictly Zero-Cookie Tier 1 (nested pin ID), Tier 2 (UMP batch signature),
 * and Tier 3 (bounded deduplicated Pidgets creator feed lookup).
 */
export async function resolveGuestE1CandidatesZeroCookie(
  rawEntries = [],
  {
    sql = null,
    router = null,
    maxAgeDays = 30,
    maxPidgetsCreators = MAX_GUEST_PIDGETS_CREATORS,
    nowMs = Date.now(),
    signal = null
  } = {}
) {
  const stats = {
    input_count: Array.isArray(rawEntries) ? rawEntries.length : 0,
    stale_skipped: 0,
    tier1_nested_resolved: 0,
    tier2_ump_sig_resolved: 0,
    tier3_pidgets_resolved: 0,
    pidgets_creators_queried: 0,
    unresolved_dropped: 0
  };
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    return { resolvedPins: [], stats };
  }

  const resolvedMap = new Map();
  const seenDedupKeys = new Set();
  const pendingTier2 = [];

  const pushNormalized = (entry, numericPinId, extraRaw = null) => {
    const mergedRaw = extraRaw
      ? { ...entry.rawPin, ...extraRaw, id: numericPinId, pin_id: numericPinId }
      : { ...entry.rawPin, id: numericPinId, pin_id: numericPinId };
    const norm = normalizeSurfaceCandidatePin(mergedRaw, {
      surface: entry.surface || 'pin_serp_capsules',
      seed_query: entry.seed_query || null,
      guided_capsules: entry.guided_capsules || [],
      ...(extraRaw?._repin_source === 'pidgets' ? { has_hydrated_repins: true } : {})
    });
    if (norm && SNOWFLAKE_PIN_ID_RE.test(norm.pin_id) && !resolvedMap.has(norm.pin_id)) {
      resolvedMap.set(norm.pin_id, norm);
      return true;
    }
    return false;
  };

  for (const entry of rawEntries) {
    const rawPin = entry?.rawPin;
    if (!rawPin || typeof rawPin !== 'object') continue;
    const imageSignature = getRawItemImageSignature(rawPin);
    const rawId = toSafePrimitiveString(rawPin.id ?? rawPin.pin_id ?? '').trim();
    const dedupKey = imageSignature ? `sig:${imageSignature}` : (rawId ? `raw:${rawId}` : null);
    if (dedupKey) {
      if (seenDedupKeys.has(dedupKey)) continue;
      seenDedupKeys.add(dedupKey);
    }

    if (!isGuestE1ItemWithinAgeWindow(rawPin, maxAgeDays, nowMs)) {
      stats.stale_skipped++;
      continue;
    }

    // Tier 1: Authentic nested pin ID (0 SQL, 0 HTTP)
    const nestedPinId = extractTier1NestedPinId(rawPin);
    if (nestedPinId) {
      if (pushNormalized(entry, nestedPinId)) stats.tier1_nested_resolved++;
      else stats.unresolved_dropped++;
      continue;
    }

    if (!imageSignature) {
      stats.unresolved_dropped++;
      continue;
    }

    pendingTier2.push({
      ...entry,
      imageSignature,
      creatorUsername: getRawItemCreatorUsername(rawPin)
    });
  }

  // Tier 2: Batch 32-hex image_signature lookup against universal_master_pins (0 HTTP)
  const pendingTier3 = [];
  if (pendingTier2.length > 0) {
    const umpSigMap = await lookupTier2UmpSignatures(sql, pendingTier2);
    for (const entry of pendingTier2) {
      const matchedPid = umpSigMap.get(entry.imageSignature);
      if (matchedPid) {
        if (pushNormalized(entry, matchedPid)) stats.tier2_ump_sig_resolved++;
        else stats.unresolved_dropped++;
      } else {
        pendingTier3.push(entry);
      }
    }
  }

  // Tier 3: Bounded Zero-Cookie Pidgets creator feed lookup (deduplicated per unique pinner.username)
  const canQueryPidgets = Boolean(router && typeof router.requestJson === 'function' && !signal?.aborted);
  const parsedCreatorCap = Number(maxPidgetsCreators);
  const creatorCap = (maxPidgetsCreators !== undefined && maxPidgetsCreators !== null && Number.isFinite(parsedCreatorCap))
    ? Math.max(0, Math.min(50, Math.trunc(parsedCreatorCap)))
    : MAX_GUEST_PIDGETS_CREATORS;
  const byCreator = new Map();
  let droppedWithoutCreator = 0;

  for (const entry of pendingTier3) {
    if (!canQueryPidgets || creatorCap <= 0 || !entry.creatorUsername) {
      droppedWithoutCreator++;
      continue;
    }
    const list = byCreator.get(entry.creatorUsername);
    if (list) list.push(entry);
    else if (byCreator.size < creatorCap) byCreator.set(entry.creatorUsername, [entry]);
    else droppedWithoutCreator++;
  }
  stats.unresolved_dropped += droppedWithoutCreator;

  if (byCreator.size > 0) {
    const pidgetsBreaker = router?.pidgetsBreaker || globalPidgetsCircuitBreaker;
    const sem = new Semaphore(4);
    await Promise.all(Array.from(byCreator.entries()).map(([username, entries]) => sem.run(async () => {
      if (signal?.aborted || pidgetsBreaker?.isOpen?.()) {
        stats.unresolved_dropped += entries.length;
        return;
      }
      stats.pidgets_creators_queried++;
      const url = `https://widgets.pinterest.com/v3/pidgets/users/${encodeURIComponent(username)}/pins/`;
      const res = await router.requestJson(url, {
        endpointKey: 'pidgets',
        referer: 'https://www.pinterest.com/',
        signal
      }).catch(() => ({ ok: false, data: null }));

      const creatorPins = Array.isArray(res?.data?.data?.pins) ? res.data.data.pins : [];
      const creatorSigMap = new Map();
      for (const cp of creatorPins) {
        const cpid = toSafePrimitiveString(cp?.id ?? '').trim();
        if (!SNOWFLAKE_PIN_ID_RE.test(cpid)) continue;
        const cpSig = getRawItemImageSignature(cp);
        if (cpSig && !creatorSigMap.has(cpSig)) {
          creatorSigMap.set(cpSig, { pinId: cpid, rawPidgetPin: cp });
        }
      }

      for (const entry of entries) {
        const hit = creatorSigMap.get(entry.imageSignature);
        if (hit) {
          const extra = {};
          const rawEntryRepins = entry.rawPin?.repin_count;
          const entryRepinsUnconfirmed = rawEntryRepins == null || Number(rawEntryRepins) === 0;
          if (hit.rawPidgetPin?.repin_count != null && entryRepinsUnconfirmed) {
            extra.repin_count = hit.rawPidgetPin.repin_count;
            extra._repin_source = 'pidgets';
          }
          if (hit.rawPidgetPin?.pinner && typeof hit.rawPidgetPin.pinner === 'object') {
            extra.pinner = { ...(entry.rawPin?.pinner || {}), ...hit.rawPidgetPin.pinner };
          }
          if (pushNormalized(entry, hit.pinId, extra)) stats.tier3_pidgets_resolved++;
          else stats.unresolved_dropped++;
        } else {
          stats.unresolved_dropped++;
        }
      }
    })));
  }

  return {
    resolvedPins: Array.from(resolvedMap.values()),
    stats
  };
}
