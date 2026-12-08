/**
 * src/modules/keywords/trends-popular-pins.mjs
 *
 * Pinterest Trends Popular Pins Orchestrator & Wire Normalizer (`< 320 LOC`).
 * Delegates Guest `e1_*` resolution & 736x collage backfill to `./trends-popular-pins-resolvers.mjs`.
 */

import {
  PINTEREST_PAGE_HEADERS, getStandardPinterestHeaders,
  globalPidgetsCircuitBreaker, pinterestFetch, extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { extractImageSignature, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { IMAGE_SIG_RE } from '../../domain/pin-intelligence-domain.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl, sanitizePopularPinsWire } from '../../domain/wire-sanitizer.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, resolveActivePinterestCookie } from '../workspaces/context.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry, isPgProgrammingError } from './trends-cache.mjs';
import { normalizeTrendCountry, fetchPinterestTrendsCollage } from './trends-interest.mjs';
import {
  backfillCollageImagesFromPopularPins, buildEffectivePopularPins,
  extractSafePinnerUsername, buildPopularPinEntry,
  resolveE1CandidatesViaPidgetsZeroCookie, resolveE1PopularPinCandidates, extractNumericPinsFromSsrHtml
} from './trends-popular-pins-resolvers.mjs';

export { backfillCollageImagesFromPopularPins, buildEffectivePopularPins };

const POPULAR_PIN_KEY_RE = /^(?:pin_id|id|title|image_url|link|destination_url|url|board_url|saves|save_count|domain)$/i;

export function sanitizePopularPinsList(pins, { decodeText = true } = {}) {
  if (!Array.isArray(pins)) return [];
  const cleaned = sanitizePopularPinsWire(pins, { keepEmptyUrlStrings: true, decodeText })
    .filter((pin) => pin && typeof pin === 'object' && !Array.isArray(pin) && Object.keys(pin).some((k) => POPULAR_PIN_KEY_RE.test(k)))
    .map((pin) => {
      const out = { ...pin };
      const pinIdStr = toSafePrimitiveString(pin.pin_id ?? pin.id ?? '').trim();
      out.pin_id = pinIdStr;
      out.title = toSafePrimitiveString(pin.title ?? '').trim();
      out.image_url = sanitizeHttpUrl(toSafePrimitiveString(pin.image_url ?? ''));
      const fallbackPinUrl = /^\d+$/.test(pinIdStr) ? `https://www.pinterest.com/pin/${pinIdStr}/` : '';
      out.link = sanitizeHttpUrl(toSafePrimitiveString(pin.link ?? pin.url ?? ''), { allowRelative: false }) || fallbackPinUrl;
      if ('destination_url' in pin) out.destination_url = sanitizeDestinationUrl(toSafePrimitiveString(pin.destination_url));
      out.domain = toSafePrimitiveString(pin.domain ?? '').trim();
      const rawSaves = pin.saves ?? pin.save_count;
      const savesNum = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '' && Number.isFinite(Number(rawSaves)))
        ? Math.max(0, Number(rawSaves))
        : 0;
      out.saves = savesNum;
      out.save_count = savesNum;
      return decodeText ? markWireDecoded(out) : out;
    });
  return decodeText ? markWireDecoded(cleaned) : cleaned;
}

function finalizePopularPinsPayload({ term, popularPins, collageImages, extra = {} }) {
  const sanitizedPins = sanitizePopularPinsList(popularPins);
  const resolvedCollage = backfillCollageImagesFromPopularPins(collageImages, sanitizedPins, 12);
  return {
    success: true,
    term,
    popular_pins: sanitizedPins,
    effective_popular_pins: buildEffectivePopularPins(sanitizedPins, resolvedCollage, term),
    collage_images: resolvedCollage,
    ...extra
  };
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
      return finalizePopularPinsPayload({ term: cleanTerm, popularPins: kw.popular_pins, collageImages, extra: { cached: true } });
    }

    const dbCache = await getTrendsCacheEntry(sql, { cacheKind: 'popular_pins', country: safeCountry, filterKey: cleanTerm });
    if (dbCache.hit && Array.isArray(dbCache.payload?.popular_pins) && dbCache.payload.popular_pins.length > 0) {
      const collageImages = includeCollage
        ? await fetchPinterestTrendsCollage(cleanTerm, safeCountry, { sql, force: false, skipCacheWrite })
        : [];
      return finalizePopularPinsPayload({
        term: cleanTerm, popularPins: dbCache.payload.popular_pins, collageImages,
        extra: { cached: true, cache_source: 'trends_cache' }
      });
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
  const buildSearchHeaders = (zone, cookie = '') => getStandardPinterestHeaders({
    zone, ...(cookie ? { cookie } : {}),
    referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
    extraHeaders: { 'x-pinterest-pws-handler': 'www/search/pins.js' }
  });

  let res;
  let usedAuth = false;
  try {
    if (effectiveCookie) {
      res = await fetchImpl(url, { zone: 'AUTH_COOKIE', cookie: effectiveCookie, headers: buildSearchHeaders('AUTH_COOKIE', effectiveCookie), timeoutMs: 7000 });
      usedAuth = true;
      if (res.status === 401 || res.status === 412) {
        if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
        usedAuth = false;
        res = await fetchImpl(url, { zone: 'ZERO_COOKIE', headers: buildSearchHeaders('ZERO_COOKIE'), timeoutMs: 7000 });
      }
    } else {
      res = await fetchImpl(url, { zone: 'ZERO_COOKIE', headers: buildSearchHeaders('ZERO_COOKIE'), timeoutMs: 7000 });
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
        if (entry) { seenIds.add(id); popularPins.push(entry); }
        continue;
      }
      const rawImg = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || '';
      const sig = extractImageSignature(item, rawImg);
      if (sig && IMAGE_SIG_RE.test(sig)) {
        guestE1Candidates.push({
          image_signature: sig.toLowerCase(), item,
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
        if (!matchedId) { unresolvedAfterUmp.push(cand); continue; }
        if (seenIds.has(matchedId)) continue;
        const entry = buildPopularPinEntry(cand.item, matchedId, cleanTerm);
        if (entry) { seenIds.add(matchedId); popularPins.push(entry); e1ResolvedCount++; }
      }
    } else if (guestE1Candidates.length > 0) {
      unresolvedAfterUmp.push(...guestE1Candidates);
    }

    if (!usedAuth && popularPins.length < 6 && unresolvedAfterUmp.length > 0) {
      e1ResolvedCount += await resolveE1CandidatesViaPidgetsZeroCookie(unresolvedAfterUmp, {
        fetchImpl,
        pidgetsBreaker: opts.pidgetsBreaker !== undefined ? opts.pidgetsBreaker : globalPidgetsCircuitBreaker,
        seenIds, cleanTerm, popularPins
      });
    }

    let usedSsrFallback = false;
    if (!usedAuth && popularPins.length < 3 && (guestE1Candidates.length > 0 || rawResults.length > 0)) {
      let ssrRes;
      try {
        ssrRes = await fetchImpl(`https://www.pinterest.com/search/pins/?q=${searchQuery}`, { zone: 'ZERO_COOKIE', headers: PINTEREST_PAGE_HEADERS, timeoutMs: 6500 });
        if (ssrRes?.ok) {
          const ssrPins = extractNumericPinsFromSsrHtml(await ssrRes.text(), cleanTerm, seenIds, 12 - popularPins.length);
          if (ssrPins.length > 0) { popularPins.push(...ssrPins); usedSsrFallback = true; }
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
            cacheKind: 'popular_pins', country: safeCountry, filterKey: cleanTerm,
            payload: { popular_pins: popularPins }, ttlSeconds: 21600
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
            WHERE wk.keyword_id = tk.id AND wk.workspace_id = ${wid} AND LOWER(tk.keyword) = ${cleanTerm};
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
    return finalizePopularPinsPayload({
      term: cleanTerm, popularPins, collageImages,
      extra: { cached: false, auth_mode: usedAuth ? 'auth' : 'guest', e1_resolved_count: e1ResolvedCount, used_ssr_fallback: usedSsrFallback }
    });
  } catch (err) {
    if (isPgProgrammingError(err)) throw err;
    return { success: false, error: redactSecrets(err?.message || String(err)) };
  }
}
