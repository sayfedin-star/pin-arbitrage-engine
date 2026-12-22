/**
 * src/core/pinterest/trends-client.mjs
 *
 * Layer-2 Canonical Pinterest Trends & Signals HTTP Client (`< 220 LOC`).
 * - Always enforces `ZERO_COOKIE` + `x-new-site: 'true'` on `trends.pinterest.com/*`.
 * - Single-source growth-% math returning `null` on missing data (never fabricating `0%`)
 *   and guarding `counts.length >= 48` for YoY calculations.
 * - Singleflight + TTL-cached `POST /term_images/` collage fetcher with optional DB cache hooks.
 */

import { getStandardPinterestHeaders, pinterestFetch } from './client.mjs';
import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import { enforceCookieZoneHeaders } from './client-transport.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { registerWorkspaceCache } from '../../lib/cache-registry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactKeyword, redactText } from '../../lib/ci-redaction.mjs';

const ISO_COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const TERM_IMAGES_CACHE_MAX = 400;
const TERM_IMAGES_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const TERM_IMAGES_TTL_MS = 2 * 60 * 60 * 1000;

const termImagesCache = registerWorkspaceCache(
  'trendsTermImagesCache',
  new TtlSingleflightCache({
    maxEntries: TERM_IMAGES_CACHE_MAX,
    maxBytes: TERM_IMAGES_CACHE_MAX_BYTES,
    defaultTtlMs: TERM_IMAGES_TTL_MS
  }),
  { scope: 'trends', workspaceScoped: false }
);

export function clearTrendsTermImagesCache() {
  termImagesCache.clear();
}

/**
 * Strict ISO-3166 alpha-2 country code validator (`^[A-Z]{2}$`).
 */
export function normalizeTrendCountry(country, { defaultCountry = 'US' } = {}) {
  if (country === null || country === undefined) return defaultCountry;
  if (typeof country !== 'string') return null;
  const trimmed = country.trim();
  if (!trimmed) return defaultCountry;
  const upper = trimmed.toUpperCase();
  if (!ISO_COUNTRY_CODE_RE.test(upper)) return null;
  return upper;
}

/**
 * Builds canonical `ZERO_COOKIE` headers for `trends.pinterest.com/*`.
 */
export function buildTrendsApiHeaders(extraHeaders = {}) {
  return getStandardPinterestHeaders({
    zone: 'ZERO_COOKIE',
    referer: 'https://trends.pinterest.com/',
    extraHeaders: {
      Accept: 'application/json, text/plain, */*',
      'x-new-site': 'true',
      ...extraHeaders
    }
  });
}

/**
 * Non-colliding sentinel returned ONLY for zero-baseline infinite jumps (`0 -> positive` / `Infinity`,
 * rendered as `+10,000%+`). Finite percentages (including `>= 10,000%`, e.g. `+28,400%`) never collide.
 */
const ZERO_BASELINE_GROWTH_SENTINEL = 1000000000;

/**
 * Parses a Pinterest Trends growth ratio (`{ value, type }`, raw decimal ratio like `0.45 -> 45`,
 * or percentage-formatted string like `'45%' -> 45`) or a direct percentage value (`directVal`).
 * Strictly returns `null` when absent or non-finite (NEVER fabricates `0%`) and NEVER clamps
 * positive breakouts at `+999%` or `+10,000%`.
 */
export function parseTrendsGrowthPct(ratioObj, directVal = null) {
  const MAX_FINITE_GROWTH = ZERO_BASELINE_GROWTH_SENTINEL - 1;
  const clampPct = (pct) => Math.min(MAX_FINITE_GROWTH, Math.max(-100, pct));
  const parseRatioScalar = (rawVal, isDecrease = false) => {
    if (rawVal === undefined || rawVal === null || rawVal === '') return null;
    if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim();
      if (!trimmed) return null;
      const lower = trimmed.toLowerCase();
      if (lower === 'infinity' || lower === '+infinity') return ZERO_BASELINE_GROWTH_SENTINEL;
      if (trimmed.endsWith('%')) {
        const pctNum = Number(trimmed.slice(0, -1).trim());
        if (!Number.isFinite(pctNum)) return null;
        const pct = Math.round(pctNum);
        return clampPct(isDecrease && pct > 0 ? -pct : pct);
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return null;
      const pct = Math.round(n * 100);
      return clampPct(isDecrease && pct > 0 ? -pct : pct);
    }
    if (typeof rawVal === 'number') {
      if (rawVal === Infinity) return ZERO_BASELINE_GROWTH_SENTINEL;
      if (!Number.isFinite(rawVal)) return null;
      const pct = Math.round(rawVal * 100);
      return clampPct(isDecrease && pct > 0 ? -pct : pct);
    }
    return null;
  };

  if (ratioObj && typeof ratioObj === 'object' && ratioObj.value !== undefined && ratioObj.value !== null && ratioObj.value !== '') {
    const isDecrease = String(ratioObj.type || '').trim().toUpperCase() === 'DECREASE';
    const parsed = parseRatioScalar(ratioObj.value, isDecrease);
    if (parsed !== null) return parsed;
  } else if (typeof ratioObj === 'number' || typeof ratioObj === 'string') {
    const parsed = parseRatioScalar(ratioObj, false);
    if (parsed !== null) return parsed;
  }

  if (directVal !== undefined && directVal !== null && directVal !== '') {
    if (typeof directVal === 'string') {
      const trimmed = directVal.trim();
      if (!trimmed) return null;
      const lower = trimmed.toLowerCase();
      if (lower === 'infinity' || lower === '+infinity') return ZERO_BASELINE_GROWTH_SENTINEL;
      const numericText = trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed;
      const d = Number(numericText);
      if (Number.isFinite(d)) return clampPct(Math.round(d));
    } else if (typeof directVal === 'number') {
      if (directVal === Infinity) return ZERO_BASELINE_GROWTH_SENTINEL;
      if (Number.isFinite(directVal)) return clampPct(Math.round(directVal));
    }
  }
  return null;
}

/**
 * Computes percentage change from `past` to `curr` on a time series.
 * Returns `null` when either endpoint is missing/non-finite; NEVER clamps positive finite growth;
 * uses `ZERO_BASELINE_GROWTH_SENTINEL` (`1000000000` -> `+10,000%+`) ONLY for zero-baseline jumps (`0 -> >0`).
 */
function computeSeriesGrowthPct(curr, past) {
  if (
    curr === null || curr === undefined || curr === '' ||
    past === null || past === undefined || past === ''
  ) {
    return null;
  }
  const c = Number(curr);
  const p = Number(past);
  if (!Number.isFinite(c) || !Number.isFinite(p)) return null;
  if (p > 0) return Math.min(ZERO_BASELINE_GROWTH_SENTINEL - 1, Math.max(-100, Math.round(((c - p) / p) * 100)));
  if (p === 0) return c > 0 ? ZERO_BASELINE_GROWTH_SENTINEL : 0;
  return null;
}

/**
 * Computes WoW (`len >= 2`), MoM (`len >= 5`), and YoY (`len >= 48`) percentages
 * from a Pinterest Trends weekly `counts` array.
 * Anchors at `endIdx = len - 2` when the trailing bucket is an unclosed `0` week (`len >= 3 && arr[len - 1] === 0 && arr[len - 2] > 0`).
 */
export function computeTrendsCurveChanges(counts = []) {
  const arr = Array.isArray(counts) ? counts : [];
  const len = arr.length;
  if (len === 0) {
    return { weekly_change: null, monthly_change: null, yearly_change: null };
  }
  const hasTrailingUnclosedZero =
    len >= 3 &&
    arr[len - 1] !== null &&
    arr[len - 1] !== undefined &&
    arr[len - 1] !== '' &&
    Number(arr[len - 1]) === 0 &&
    Number(arr[len - 2]) > 0;
  const endIdx = hasTrailingUnclosedZero ? (len - 2) : (len - 1);
  const currVal = arr[endIdx];
  return {
    weekly_change: endIdx >= 1 ? computeSeriesGrowthPct(currVal, arr[endIdx - 1]) : null,
    monthly_change: endIdx >= 4 ? computeSeriesGrowthPct(currVal, arr[endIdx - 4]) : null,
    yearly_change: len >= 48 && endIdx >= 47 ? computeSeriesGrowthPct(currVal, arr[0]) : null
  };
}

/**
 * Singleflight + TTL-cached `POST https://trends.pinterest.com/term_images/` collage fetcher.
 * Accepts optional `readCache` / `writeCache` hooks so L3 can back it with `trends_cache`.
 */
export async function fetchTrendsTermImages(term, country = 'US', options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return [];
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';
  const forceRefresh = Boolean(options?.force || options?.refresh);
  const timeoutMs = Math.max(1000, Math.min(15000, Number(options?.timeoutMs) || 7000));
  const fetchImpl = typeof options?.fetchImpl === 'function' ? options.fetchImpl : pinterestFetch;
  const externalSignal = options?.signal || null;
  if (externalSignal?.aborted) return [];

  const cacheKey = `${cleanTerm}_${safeCountry}`;
  let loadedFromDbCache = false;
  const images = await termImagesCache.getOrFetch(
    cacheKey,
    async () => {
      if (!forceRefresh && typeof options?.readCache === 'function') {
        const dbImages = await options.readCache(cleanTerm, safeCountry).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          return null;
        });
        if (Array.isArray(dbImages) && dbImages.length > 0) {
          loadedFromDbCache = true;
          return dbImages;
        }
      }
      if (externalSignal?.aborted) return [];
      const termImagesUrl = 'https://trends.pinterest.com/term_images/';
      const baseHeaders = buildTrendsApiHeaders({ 'content-type': 'application/json' });
      const headers = fetchImpl === pinterestFetch
        ? baseHeaders
        : enforceCookieZoneHeaders(baseHeaders, { zone: 'ZERO_COOKIE', url: termImagesUrl, method: 'POST' });
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = externalSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([timeoutSignal, externalSignal])
        : (externalSignal || timeoutSignal);

      let res;
      try {
        res = await fetchImpl(termImagesUrl, {
          zone: 'ZERO_COOKIE',
          method: 'POST',
          headers,
          body: JSON.stringify({
            terms: [cleanTerm],
            country: safeCountry,
            cacheTtlInSeconds: 86400,
            limit: 9,
            batchSize: 20,
            requestImageSize: '236x'
          }),
          signal
        });
        if (!res?.ok) return [];
        const json = await readBoundedResponseJson(res, 2 * 1024 * 1024);
        const rawList = Array.isArray(json?.[cleanTerm])
          ? json[cleanTerm]
          : (Array.isArray(Object.values(json || {})[0]) ? Object.values(json)[0] : []);
        return rawList
          .map((u) => sanitizeHttpUrl(typeof u === 'string' ? u : ''))
          .filter(Boolean)
          .map((u) => u.replace(/\/(236|474)x\//, '/736x/'));
      } catch (err) {
        console.warn(
          `[fetchTrendsTermImages] Failed for ${redactKeyword(cleanTerm)}:`,
          redactSecrets(redactText(err?.message || String(err), { keywords: [cleanTerm] }))
        );
        return [];
      } finally {
        await cancelResponseBody(res);
      }
    },
    { forceRefresh, shouldCache: (val) => Array.isArray(val) && val.length > 0 }
  );

  if (!loadedFromDbCache && Array.isArray(images) && images.length > 0 && typeof options?.writeCache === 'function') {
    await options.writeCache(cleanTerm, safeCountry, images).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
    });
  }

  return Array.isArray(images) ? images : [];
}
