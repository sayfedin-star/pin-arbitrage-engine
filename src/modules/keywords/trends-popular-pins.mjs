/**
 * src/modules/keywords/trends-popular-pins.mjs
 *
 * Pinterest Trends Popular Pins Resolver & Wire Sanitizer (`< 485 LOC`).
 * - Resolves the active workspace cookie when available; skips wasted AUTH_COOKIE round-trip when guest.
 * - Resolves Guest `e1_*` obfuscated pins deterministically via 32-hex `image_signature` lookup
 *   against `universal_master_pins`, bounded Zero-Cookie Pidgets creator feed fallback, and
 *   Zero-Cookie SSR `/search/pins/?q=...` HTML extraction.
 * - Reads/writes `trends_cache` (`cacheKind = 'popular_pins'`) and avoids duplicate `term_images/` fan-out
 *   when the caller sets `includeCollage: false`.
 */

import {
  PINTEREST_PAGE_HEADERS,
  getStandardPinterestHeaders,
  globalPidgetsCircuitBreaker,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { Semaphore } from '../../utils.mjs';
import { extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl, sanitizePopularPinsWire } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
import { jsonbParam } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry, isPgProgrammingError } from './trends-cache.mjs';
import { normalizeTrendCountry, fetchPinterestTrendsCollage } from './trends-interest.mjs';

const POPULAR_PIN_KEY_RE = /^(?:pin_id|id|title|image_url|link|destination_url|url|board_url|saves|save_count|domain)$/i;
const SAFE_CREATOR_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;
const RESERVED_PIDGETS_HANDLES = new Set([
  'pin', 'pins', 'search', 'ideas', 'resource', 'resources', 'settings',
  'today', 'explore', 'business', 'categories', 'topics', 'v3', 'pidgets',
  'users', 'boards', 'api', 'login', 'logout', 'auth', 'oauth', 'account'
]);
const MAX_TRENDS_PIDGETS_CREATORS = 6;
const SNOWFLAKE_PIN_ID_RE = /^\d{10,30}$/;

function extractSafePinnerUsername(item) {
  const raw = toSafePrimitiveString(
    item?.pinner?.username || item?.creator?.username || item?.native_creator?.username || ''
  ).replace(/^@+/, '').trim().toLowerCase();
  if (!raw || raw.includes('..') || RESERVED_PIDGETS_HANDLES.has(raw)) return null;
  return SAFE_CREATOR_RE.test(raw) ? raw : null;
}

async function resolveE1CandidatesViaPidgetsZeroCookie(candidates, { fetchImpl, pidgetsBreaker = globalPidgetsCircuitBreaker, seenIds, cleanTerm, popularPins }) {
  if (!Array.isArray(candidates) || candidates.length === 0 || pidgetsBreaker?.isOpen?.()) return 0;
  const byCreator = new Map();
  for (const cand of candidates) {
    if (!cand?.creator_username || !cand?.image_signature) continue;
    const list = byCreator.get(cand.creator_username);
    if (list) list.push(cand);
    else if (byCreator.size < MAX_TRENDS_PIDGETS_CREATORS) byCreator.set(cand.creator_username, [cand]);
  }
  if (byCreator.size === 0) return 0;

  let resolvedCount = 0;
  const sem = new Semaphore(3);
  await Promise.all(Array.from(byCreator.entries()).map(([username, entries]) => sem.run(async () => {
    if (pidgetsBreaker?.isOpen?.()) return;
    let pRes;
    try {
      const pUrl = `https://widgets.pinterest.com/v3/pidgets/users/${encodeURIComponent(username)}/pins/`;
      pRes = await fetchImpl(pUrl, {
        zone: 'ZERO_COOKIE',
        headers: { ...PINTEREST_PAGE_HEADERS },
        timeoutMs: 4500,
        circuitBreaker: pidgetsBreaker
      });
      if (!pRes?.ok) return;
      const pData = await pRes.json().catch(() => null);
      const creatorPins = Array.isArray(pData?.data?.pins) ? pData.data.pins : [];
      const sigMap = new Map();
      for (const cp of creatorPins) {
        const cpid = toSafePrimitiveString(cp?.id ?? '').trim();
        if (!SNOWFLAKE_PIN_ID_RE.test(cpid)) continue;
        const cpImg = toSafePrimitiveString(
          cp?.images?.['564x']?.url
          || cp?.images?.['736x']?.url
          || cp?.images?.orig?.url
          || cp?.images?.['474x']?.url
          || cp?.images?.['237x']?.url
          || cp?.images?.['236x']?.url
          || cp?.image_url
          || ''
        );
        const cpSig = extractImageSignature(cp, cpImg);
        if (cpSig && IMAGE_SIG_RE.test(cpSig) && !sigMap.has(cpSig.toLowerCase())) {
          sigMap.set(cpSig.toLowerCase(), { pinId: cpid, rawPidgetPin: cp });
        }
      }
      for (const cand of entries) {
        const hit = sigMap.get(cand.image_signature);
        if (!hit || seenIds.has(hit.pinId)) continue;
        const pidgetExplicitSaves = hit.rawPidgetPin?.aggregated_pin_data?.aggregated_stats?.saves;
        const mergedItem = {
          ...cand.item,
          ...(pidgetExplicitSaves != null && Number.isFinite(Number(pidgetExplicitSaves)) && !cand.item?.aggregated_pin_data?.aggregated_stats?.saves
            ? { save_count: Math.max(0, Number(pidgetExplicitSaves)) }
            : {})
        };
        const entry = buildPopularPinEntry(mergedItem, hit.pinId, cleanTerm);
        if (entry) {
          seenIds.add(hit.pinId);
          popularPins.push(entry);
          resolvedCount++;
        }
      }
    } catch (_) {
    } finally {
      if (pRes?.body && !pRes.bodyUsed) await pRes.body.cancel().catch(() => {});
    }
  })));
  return resolvedCount;
}

export function sanitizePopularPinsList(pins, { decodeText = true } = {}) {
  if (!Array.isArray(pins)) return [];
  const cleaned = sanitizePopularPinsWire(pins, { keepEmptyUrlStrings: true, decodeText })
    .filter((pin) => {
      if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false;
      return Object.keys(pin).some((k) => POPULAR_PIN_KEY_RE.test(k));
    })
    .map((pin) => {
      const out = { ...pin };
      if ('image_url' in pin) out.image_url = sanitizeHttpUrl(toSafePrimitiveString(pin.image_url));
      const pinIdStr = toSafePrimitiveString(pin.pin_id).trim();
      const fallbackPinUrl = /^\d+$/.test(pinIdStr)
        ? `https://www.pinterest.com/pin/${pinIdStr}/`
        : '';
      if ('link' in pin) out.link = sanitizeHttpUrl(toSafePrimitiveString(pin.link), { allowRelative: false }) || fallbackPinUrl;
      if ('destination_url' in pin) out.destination_url = sanitizeDestinationUrl(toSafePrimitiveString(pin.destination_url));
      return decodeText ? markWireDecoded(out) : out;
    });
  return decodeText ? markWireDecoded(cleaned) : cleaned;
}

function buildPopularPinEntry(item, pinId, cleanTerm) {
  const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || item.image_url || '';
  const img = sanitizeHttpUrl(String(rawImg));
  if (!img) return null;
  const safeLink = sanitizeHttpUrl(String(item.link || '')) || `https://www.pinterest.com/pin/${pinId}/`;
  let rawTitle = toSafePrimitiveString(item.title || item.grid_title || item.seo_alt_text || '').trim();
  if (!rawTitle && safeLink) {
    const slug = safeLink.split('/').filter(Boolean).pop() || '';
    rawTitle = slug.replace(/[-_]+/g, ' ').replace(/\.[a-z]+$/i, '').trim();
  }
  return {
    pin_id: pinId,
    title: rawTitle || `${cleanTerm} Pin`,
    image_url: img,
    link: safeLink,
    domain: toSafePrimitiveString(item.domain || ''),
    saves: Number(item.aggregated_pin_data?.aggregated_stats?.saves || item.save_count || 0)
  };
}

async function resolveE1PopularPinCandidates(sql, candidates = []) {
  if (typeof sql !== 'function' || !Array.isArray(candidates) || candidates.length === 0) {
    return new Map();
  }
  const payload = candidates
    .filter((c) => c?.image_signature && IMAGE_SIG_RE.test(c.image_signature))
    .map((c) => ({
      image_signature: c.image_signature,
      clean_domain: String(c.domain || '').toLowerCase().replace(/^www\./, ''),
      destination_url: String(c.link || '')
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
        destination_url text
      )
      JOIN universal_master_pins ump
        ON ump.image_signature = g.image_signature
       AND ump.image_signature IS NOT NULL
       AND ump.image_signature <> ''
      ORDER BY
        g.image_signature ASC,
        (g.clean_domain <> '' AND LOWER(COALESCE(ump.clean_domain, '')) = g.clean_domain) DESC,
        (g.destination_url <> '' AND ump.destination_url IS NOT NULL AND ump.destination_url = g.destination_url) DESC,
        COALESCE(ump.save_count, -1) DESC,
        ump.is_hydrated DESC,
        ump.pin_id ASC;
    `;
    return new Map((rows || []).map((r) => [String(r.image_signature).toLowerCase(), String(r.pin_id)]));
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    console.warn('[trends-popular-pins] E1 signature lookup failed:', redactSecrets(err?.message || String(err)));
    return new Map();
  }
}

function extractNumericPinsFromSsrHtml(html, cleanTerm, seenIds, maxCount = 12) {
  if (!html || typeof html !== 'string') return [];
  const found = [];
  const pushCandidate = (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || found.length >= maxCount) return;
    if (isCommercialOrAdPin(node)) return;
    const pid = extractCanonicalNumericPinId(node);
    if (pid && !seenIds.has(pid) && (node.images || node.image_url)) {
      const entry = buildPopularPinEntry(node, pid, cleanTerm);
      if (entry) {
        seenIds.add(pid);
        found.push(entry);
      }
    }
  };
  const walk = (node, depth = 0) => {
    if (depth > 9 || !node || typeof node !== 'object' || found.length >= maxCount) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    pushCandidate(node);
    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') walk(val, depth + 1);
      if (found.length >= maxCount) break;
    }
  };

  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRegex.exec(html)) !== null && found.length < maxCount) {
    const body = match[1]?.trim();
    if (!body || body.length < 40 || (!body.startsWith('{') && !body.startsWith('['))) continue;
    if (!body.includes('images') && !body.includes('pinimg.com')) continue;
    try {
      walk(JSON.parse(body), 0);
    } catch (_) {}
  }
  return found;
}

export async function fetchPinterestTrendsPopularPins(sql, term, country = 'US', force = false, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return { success: false, error: 'Term is required' };
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' });
  if (!safeCountry) {
    return { success: false, error: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' };
  }
  const opts = typeof options === 'object' && options !== null ? options : {};
  const explicitCookie = typeof options === 'string'
    ? options.trim()
    : String(opts.cookie || opts.rawCookie || '').trim();
  const wid = parsePositiveWorkspaceId(opts.workspaceId) || DEFAULT_WORKSPACE_ID;
  const readOnly = opts.readOnly === true;
  const includeCollage = opts.includeCollage !== false;
  const skipCacheWrite = opts.skipCacheWrite === true;
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : pinterestFetch;

  if (typeof sql === 'function' && !force) {
    const [kw] = await sql`
      SELECT tk.id, wk.popular_pins
      FROM workspace_keywords wk
      JOIN tracked_keywords tk ON tk.id = wk.keyword_id
      WHERE wk.workspace_id = ${wid} AND LOWER(tk.keyword) = ${cleanTerm}
      LIMIT 1;
    `;
    if (kw && Array.isArray(kw.popular_pins) && kw.popular_pins.length > 0) {
      const collageImages = includeCollage
        ? await fetchPinterestTrendsCollage(cleanTerm, safeCountry, { sql, force: false, skipCacheWrite })
        : [];
      return { success: true, term: cleanTerm, popular_pins: sanitizePopularPinsList(kw.popular_pins), collage_images: collageImages, cached: true };
    }

    const dbCache = await getTrendsCacheEntry(sql, { cacheKind: 'popular_pins', country: safeCountry, filterKey: cleanTerm });
    if (dbCache.hit && Array.isArray(dbCache.payload?.popular_pins) && dbCache.payload.popular_pins.length > 0) {
      const collageImages = includeCollage
        ? await fetchPinterestTrendsCollage(cleanTerm, safeCountry, { sql, force: false, skipCacheWrite })
        : [];
      return {
        success: true,
        term: cleanTerm,
        popular_pins: sanitizePopularPinsList(dbCache.payload.popular_pins),
        collage_images: collageImages,
        cached: true,
        cache_source: 'trends_cache'
      };
    }
  }

  const hasPreResolvedCookie = Boolean(opts.resolvedCookie && typeof opts.resolvedCookie === 'object');
  let effectiveCookie = explicitCookie || String(opts.resolvedCookie?.rawCookie || '').trim();
  if (!effectiveCookie && !hasPreResolvedCookie && typeof sql === 'function') {
    const active = await resolveActivePinterestCookie(sql, { workspaceId: wid, env: opts.env || null });
    effectiveCookie = String(active?.rawCookie || '').trim();
  }

  const searchQuery = encodeURIComponent(cleanTerm);
  const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(`/search/pins/?q=${cleanTerm}`)}&data=${encodeURIComponent(JSON.stringify({ options: { query: cleanTerm, scope: 'pins', page_size: 25 }, context: {} }))}`;

  let res;
  let usedAuth = false;
  try {
    if (effectiveCookie) {
      const authHeaders = getStandardPinterestHeaders({
        zone: 'AUTH_COOKIE',
        cookie: effectiveCookie,
        referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
        extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
      });
      res = await fetchImpl(url, { zone: 'AUTH_COOKIE', cookie: effectiveCookie, headers: authHeaders, timeoutMs: 7000 });
      usedAuth = true;
      if (res.status === 401 || res.status === 412) {
        if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
        usedAuth = false;
        const guestHeaders = getStandardPinterestHeaders({
          zone: 'ZERO_COOKIE',
          referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
          extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
        });
        res = await fetchImpl(url, { zone: 'ZERO_COOKIE', headers: guestHeaders, timeoutMs: 7000 });
      }
    } else {
      const guestHeaders = getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
        extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
      });
      res = await fetchImpl(url, { zone: 'ZERO_COOKIE', headers: guestHeaders, timeoutMs: 7000 });
    }

    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { success: false, error: `Pinterest returned HTTP ${res.status}` };
    }
    const data = await res.json();
    const rawResults = data?.resource_response?.data?.results || [];
    const popularPins = [];
    const seenIds = new Set();
    const guestE1Candidates = [];

    for (const item of rawResults) {
      if (!item || item.type !== 'pin' || item.format === 'Related Interests' || isCommercialOrAdPin(item)) continue;
      const id = extractCanonicalNumericPinId(item);
      if (id) {
        if (seenIds.has(id)) continue;
        const entry = buildPopularPinEntry(item, id, cleanTerm);
        if (entry) {
          seenIds.add(id);
          popularPins.push(entry);
        }
        continue;
      }
      const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || '';
      const sig = extractImageSignature(item, rawImg);
      if (sig && IMAGE_SIG_RE.test(sig)) {
        guestE1Candidates.push({
          image_signature: sig.toLowerCase(),
          item,
          creator_username: extractSafePinnerUsername(item),
          domain: toSafePrimitiveString(item.domain || ''),
          link: sanitizeHttpUrl(String(item.link || '')) || ''
        });
      }
    }

    let e1ResolvedCount = 0;
    const unresolvedAfterUmp = [];
    if (guestE1Candidates.length > 0 && typeof sql === 'function') {
      const sigMap = await resolveE1PopularPinCandidates(sql, guestE1Candidates);
      for (const cand of guestE1Candidates) {
        const matchedId = sigMap.get(cand.image_signature);
        if (!matchedId) {
          unresolvedAfterUmp.push(cand);
          continue;
        }
        if (seenIds.has(matchedId)) continue;
        const entry = buildPopularPinEntry(cand.item, matchedId, cleanTerm);
        if (entry) {
          seenIds.add(matchedId);
          popularPins.push(entry);
          e1ResolvedCount++;
        }
      }
    } else if (guestE1Candidates.length > 0) {
      unresolvedAfterUmp.push(...guestE1Candidates);
    }

    if (!usedAuth && popularPins.length < 6 && unresolvedAfterUmp.length > 0) {
      e1ResolvedCount += await resolveE1CandidatesViaPidgetsZeroCookie(unresolvedAfterUmp, {
        fetchImpl,
        pidgetsBreaker: opts.pidgetsBreaker !== undefined ? opts.pidgetsBreaker : globalPidgetsCircuitBreaker,
        seenIds,
        cleanTerm,
        popularPins
      });
    }

    let usedSsrFallback = false;
    if (!usedAuth && popularPins.length < 3 && (guestE1Candidates.length > 0 || rawResults.length > 0)) {
      let ssrRes;
      try {
        const ssrUrl = `https://www.pinterest.com/search/pins/?q=${searchQuery}`;
        ssrRes = await fetchImpl(ssrUrl, { zone: 'ZERO_COOKIE', headers: PINTEREST_PAGE_HEADERS, timeoutMs: 6500 });
        if (ssrRes?.ok) {
          const html = await ssrRes.text();
          const ssrPins = extractNumericPinsFromSsrHtml(html, cleanTerm, seenIds, 12 - popularPins.length);
          if (ssrPins.length > 0) {
            popularPins.push(...ssrPins);
            usedSsrFallback = true;
          }
        }
      } catch (_) {
      } finally {
        if (ssrRes?.body && !ssrRes.bodyUsed) await ssrRes.body.cancel().catch(() => {});
      }
    }

    if (typeof sql === 'function' && popularPins.length > 0) {
      if (!skipCacheWrite) {
        try {
          await setTrendsCacheEntry(sql, {
            cacheKind: 'popular_pins',
            country: safeCountry,
            filterKey: cleanTerm,
            payload: { popular_pins: popularPins },
            ttlSeconds: 21600
          });
        } catch (cacheErr) {
          if (isPgProgrammingError(cacheErr)) throw cacheErr;
          console.warn(`[fetchPinterestTrendsPopularPins] trends_cache write failed for "${cleanTerm}":`, redactSecrets(cacheErr?.message || String(cacheErr)));
        }
      }
      if (!readOnly) {
        try {
          await sql`
            UPDATE workspace_keywords wk
            SET popular_pins = ${jsonbParam(sql, popularPins)}, updated_at = NOW()
            FROM tracked_keywords tk
            WHERE wk.keyword_id = tk.id
              AND wk.workspace_id = ${wid}
              AND LOWER(tk.keyword) = ${cleanTerm};
          `;
        } catch (cacheErr) {
          if (isPgProgrammingError(cacheErr)) throw cacheErr;
          console.warn(`[fetchPinterestTrendsPopularPins] cache write failed for "${cleanTerm}" (ws=${wid}):`, redactSecrets(cacheErr?.message || String(cacheErr)));
        }
      }
    }

    const collageImages = includeCollage
      ? await fetchPinterestTrendsCollage(cleanTerm, safeCountry, { sql, force, skipCacheWrite })
      : [];
    return {
      success: true,
      term: cleanTerm,
      popular_pins: sanitizePopularPinsList(popularPins),
      collage_images: collageImages,
      cached: false,
      auth_mode: usedAuth ? 'auth' : 'guest',
      e1_resolved_count: e1ResolvedCount,
      used_ssr_fallback: usedSsrFallback
    };
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    return { success: false, error: redactSecrets(err?.message || String(err)) };
  }
}
