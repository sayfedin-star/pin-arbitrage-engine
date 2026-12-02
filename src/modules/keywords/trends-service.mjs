/**
 * Pinterest Trends & 52-Week Seasonality Service
 * Queries official live REST endpoints on trends.pinterest.com (Zero Cookie Required)
 * Extracts 52-week search momentum, seasonal peak estimation, demographics, and related trends.
 */

import crypto from 'node:crypto';
import {
  getStandardPinterestHeaders,
  pinterestFetch,
  extractCanonicalNumericPinId
} from '../../core/pinterest/index.mjs';
import { isCommercialOrAdPin } from './ad-filter.mjs';
import { Semaphore } from '../../utils.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { tripPinterestCircuitBreaker } from '../../http/security-and-response.mjs';
import { jsonbParam } from '../../db/client.mjs';

export const PINTEREST_FANOUT_CONCURRENCY = 4;

const TRENDS_CACHE_MAX = 300;
const TRENDS_TTL_MS = 60 * 60 * 1000; // 1 Hour TTL
const trendsCache = new TtlSingleflightCache({ maxEntries: TRENDS_CACHE_MAX, defaultTtlMs: TRENDS_TTL_MS });

const INTEREST_CACHE_MAX = 500;
const INTEREST_TTL_MS = 2 * 60 * 60 * 1000; // 2 Hours TTL
const interestCache = new TtlSingleflightCache({ maxEntries: INTEREST_CACHE_MAX, defaultTtlMs: INTEREST_TTL_MS });

const INTEREST_NEGATIVE_CACHE_MAX = 800;
const INTEREST_NEGATIVE_TTL_MS = 20 * 60 * 1000; // 20 Minutes Negative Cache for unindexed terms
const interestNegativeCache = new TtlSingleflightCache({
  maxEntries: INTEREST_NEGATIVE_CACHE_MAX,
  defaultTtlMs: INTEREST_NEGATIVE_TTL_MS
});

const DEFAULT_INTEREST_TIMEOUT_MS = 3500;

const VELOCITY_CACHE_MAX = 500;
const VELOCITY_TTL_MS = 60 * 60 * 1000; // 1 Hour TTL
const velocityCache = new TtlSingleflightCache({ maxEntries: VELOCITY_CACHE_MAX, defaultTtlMs: VELOCITY_TTL_MS });

const RELATED_INTERESTS_CACHE_MAX = 200;
const RELATED_INTERESTS_TTL_MS = 2 * 60 * 60 * 1000; // 2 Hours TTL
const relatedInterestsCache = new TtlSingleflightCache({ maxEntries: RELATED_INTERESTS_CACHE_MAX, defaultTtlMs: RELATED_INTERESTS_TTL_MS });

const ISO_COUNTRY_CODE_RE = /^[A-Z]{2}$/;

/**
 * Strict ISO-3166 alpha-2 country code validator (`^[A-Z]{2}$`).
 * Prevents query-string parameter injection into `trends.pinterest.com` URLs.
 * Returns `defaultCountry` when omitted/blank, or `null` when explicitly invalid.
 */
export function normalizeTrendCountry(country, { defaultCountry = 'US' } = {}) {
  if (country === null || country === undefined) return defaultCountry;
  const trimmed = String(country).trim();
  if (!trimmed) return defaultCountry;
  const upper = trimmed.toUpperCase();
  if (!ISO_COUNTRY_CODE_RE.test(upper)) return null;
  return upper;
}

function resolveSafeTrendCountry(country, fallback = 'US') {
  return normalizeTrendCountry(country, { defaultCountry: fallback }) || fallback;
}

/**
 * Clears in-memory InterestResource positive and negative caches (for deterministic offline tests).
 */
export function clearInterestVolumeCaches() {
  interestCache.clear();
  interestNegativeCache.clear();
}

/**
 * Normalizes an interest / annotation term into a clean Pinterest /ideas/ slug.
 * Strips apostrophes (e.g. "Men's Fashion" -> "mens-fashion") while preserving
 * non-English Unicode letters and numbers.
 */
export function slugifyInterestTerm(term) {
  return String(term || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/['’ʼ`]+/g, '')
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildCombinedAbortSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason || timeoutSignal.reason);
  if (externalSignal.aborted || timeoutSignal.aborted) {
    onAbort();
    return controller.signal;
  }
  externalSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

/**
 * Fetch official Pinterest Interest / Annotation metrics (Exact search count, category tree, related taxonomy)
 * Direct access to Pinterest's InterestResource via slug or ID.
 */
export async function fetchPinterestInterestVolume(term, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return null;
  const slug = slugifyInterestTerm(cleanTerm);
  if (!slug) return null;
  const forceRefresh = Boolean(options?.force || options?.refresh);

  if (forceRefresh) {
    interestNegativeCache.delete(slug);
  } else if (interestNegativeCache.has(slug)) {
    return null;
  }

  const externalSignal = options?.signal || null;
  if (externalSignal?.aborted) return null;

  const timeoutMs = Math.max(500, Math.min(15000, Number(options?.timeoutMs) || DEFAULT_INTEREST_TIMEOUT_MS));
  const fetchImpl = typeof options?.fetchImpl === 'function' ? options.fetchImpl : pinterestFetch;
  const env = options?.env || null;

  return await interestCache.getOrFetch(
    slug,
    async () => {
      if (externalSignal?.aborted) return null;
      const encodedSlug = encodeURIComponent(slug);
      const headers = getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: `https://www.pinterest.com/ideas/${encodedSlug}/`,
        extraHeaders: {
          'x-pinterest-pws-handler': 'www/ideas/[interest_url_name]/[interest_id].js'
        }
      });

      const dataParam = encodeURIComponent(JSON.stringify({
        options: { interest: slug, field_set_key: 'ideas_hub' },
        context: {}
      }));
      const url = `https://www.pinterest.com/resource/InterestResource/get/?source_url=%2Fideas%2F${encodedSlug}%2F&data=${dataParam}`;

      let res;
      try {
        res = await fetchImpl(url, {
          zone: 'ZERO_COOKIE',
          headers,
          signal: buildCombinedAbortSignal(timeoutMs, externalSignal)
        });

        if (res.status === 429 || res.status === 403) {
          await tripPinterestCircuitBreaker(
            env,
            `HTTP ${res.status} Rate Limit in InterestResource (${slug})`,
            900
          ).catch(() => {});
          return null;
        }

        if (res.status === 404) {
          interestNegativeCache.set(slug, true, { ttlMs: INTEREST_NEGATIVE_TTL_MS });
          return null;
        }

        if (!res.ok) return null;
        const json = await res.json();
        const data = json?.resource_response?.data;
        const rawInterestId = String(data?.id || '').trim();
        const isOfficialInterest = Boolean(
          data &&
          typeof data === 'object' &&
          !Array.isArray(data) &&
          /^\d+$/.test(rawInterestId) &&
          !/^0+$/.test(rawInterestId)
        );
        if (!isOfficialInterest) {
          interestNegativeCache.set(slug, true, { ttlMs: INTEREST_NEGATIVE_TTL_MS });
          return null;
        }

        interestNegativeCache.delete(slug);
        const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
        const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];

        return {
          success: true,
          id: rawInterestId,
          key: data.key || cleanTerm,
          url_name: data.url_name || slug,
          internal_search_count: Number(data.internal_search_count || 0),
          feed_update_time: data.feed_update_time || null,
          seo_breadcrumbs: Array.isArray(data.seo_breadcrumbs)
            ? data.seo_breadcrumbs.map(b => b.name)
            : [],
          seo_related_interests: rawRelated.map(r => r.name || r.key),
          seo_related_objects: rawRelated.map(r => ({
            name: r.name || r.key,
            key: r.key || r.name,
            id: String(r.id || r.origin_interest_id || ''),
            url: r.url || `/ideas/${encodeURIComponent(slugifyInterestTerm(r.key || r.name) || (r.key || r.name).replace(/\s+/g, '-'))}/${r.id || ''}/`
          })),
          ideas_pivots: rawPivots.map(p => {
            const pivotUrl = p.pivot_url || '';
            const pivotId = pivotUrl.split('/').filter(Boolean).pop() || '';
            return {
              label: p.pivot_display_text,
              full_name: p.pivot_full_name,
              url: pivotUrl,
              id: pivotId
            };
          })
        };
      } catch (_) {
        return null;
      } finally {
        if (res?.body && !res.bodyUsed) {
          await res.body.cancel().catch(() => {});
        }
      }
    },
    { forceRefresh, shouldCache: (val) => Boolean(val) }
  );
}

/**
 * Fetch complete Related Interests and Sub-Niche Additions/Pivots for a keyword.
 * Concurrently resolves internal_search_count, annotation ID, category tree, and Pinterest URLs.
 * @param {string} term
 * @param {'both'|'related'|'additions'} mode
 */
export async function fetchKeywordRelatedInterests(term, mode = 'both') {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm || cleanTerm.length < 2) {
    return { success: false, error: 'Query term must be at least 2 characters' };
  }

  const cacheKey = `${cleanTerm}_${mode}`;

  return await relatedInterestsCache.getOrFetch(
    cacheKey,
    async () => {
      // Fetch main seed annotation
      const main = await fetchPinterestInterestVolume(cleanTerm);
      if (!main || !main.id || main.id === '0') {
        return {
          success: false,
          term: cleanTerm,
          error: `No official Pinterest Interest Annotation found for "${cleanTerm}". Pinterest has not indexed this term as a taxonomy node yet.`,
          main: null,
          related_interests: [],
          additions: [],
          all: []
        };
      }

    const formatUpdateDate = (dateStr) => {
      if (!dateStr || String(dateStr).includes('1970')) return 'Recent';
      try {
        return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      } catch (_) {
        return 'Recent';
      }
    };

    const mainRow = {
      annotation: main.key,
      search_volume: main.internal_search_count,
      formatted_volume: main.internal_search_count ? main.internal_search_count.toLocaleString() : '0',
      last_updated: formatUpdateDate(main.feed_update_time),
      annotation_id: main.id,
      category_tree: main.seo_breadcrumbs.join(' > '),
      breadcrumbs: main.seo_breadcrumbs,
      link: `https://www.pinterest.com/ideas/${main.url_name}/${main.id}/`,
      type: 'main'
    };

    const interestSem = new Semaphore(PINTEREST_FANOUT_CONCURRENCY);
    const relatedPromises = [];
    const additionPromises = [];

    // Resolve official Related Interests and Additions returned by Pinterest (capped to keep latency bounded and avoid rate-limiting)
    if (mode === 'both' || mode === 'related') {
      const relatedList = (main.seo_related_objects || []).slice(0, 12);
      for (const item of relatedList) {
        if (!item.name) continue;
        relatedPromises.push(interestSem.run(async () => {
          const details = await fetchPinterestInterestVolume(item.name);
          const vol = details?.internal_search_count || 0;
          const annoId = (details?.id && details.id !== '0') ? details.id : (item.id && item.id !== '0' ? item.id : '');
          const breadcrumbs = details?.seo_breadcrumbs || main.seo_breadcrumbs.slice(0, -1);
          const urlName = details?.url_name || item.name.replace(/[\s_]+/g, '-');
          const link = annoId 
            ? `https://www.pinterest.com/ideas/${urlName}/${annoId}/`
            : `https://www.pinterest.com/ideas/${urlName}/`;

          return {
            annotation: details?.key || item.name,
            search_volume: vol,
            formatted_volume: vol ? vol.toLocaleString() : '0',
            last_updated: formatUpdateDate(details?.feed_update_time),
            annotation_id: annoId,
            category_tree: breadcrumbs.join(' > '),
            breadcrumbs,
            link,
            type: 'related'
          };
        }));
      }
    }

    if (mode === 'both' || mode === 'additions') {
      const pivotsList = (main.ideas_pivots || []).slice(0, 8);
      for (const pivot of pivotsList) {
        if (!pivot.full_name) continue;
        additionPromises.push(interestSem.run(async () => {
          const details = await fetchPinterestInterestVolume(pivot.full_name);
          const vol = details?.internal_search_count || 0;
          const annoId = (details?.id && details.id !== '0') ? details.id : (pivot.id && pivot.id !== '0' ? pivot.id : '');
          const breadcrumbs = details?.seo_breadcrumbs || [...main.seo_breadcrumbs, pivot.label].filter(Boolean);
          const link = pivot.url.startsWith('http') ? pivot.url : `https://www.pinterest.com${pivot.url}`;

          return {
            annotation: pivot.full_name,
            search_volume: vol,
            formatted_volume: vol ? vol.toLocaleString() : '0',
            last_updated: formatUpdateDate(details?.feed_update_time),
            annotation_id: annoId,
            category_tree: breadcrumbs.join(' > '),
            breadcrumbs,
            link,
            type: 'addition'
          };
        }));
      }
    }

    const [settledRelated, settledAdditions] = await Promise.all([
      Promise.allSettled(relatedPromises),
      Promise.allSettled(additionPromises)
    ]);

    const relatedInterests = settledRelated
      .filter(r => r.status === 'fulfilled' && r.value)
      .map(r => r.value)
      .sort((a, b) => (b.search_volume || 0) - (a.search_volume || 0));

    const additions = settledAdditions
      .filter(r => r.status === 'fulfilled' && r.value)
      .map(r => r.value)
      .sort((a, b) => (b.search_volume || 0) - (a.search_volume || 0));

    const all = [mainRow, ...relatedInterests, ...additions];

    return {
      success: true,
      term: cleanTerm,
      main: mainRow,
      related_interests: relatedInterests,
      additions,
      all
    };
    },
    { shouldCache: (val) => Boolean(val?.success) }
  );
}

/**
 * Batch resolve authentic 30-day trending velocity from official Pinterest 52-week curves.
 * Formula: ((latest_week - 4_weeks_prior) / 4_weeks_prior) * 100%
 * @param {string} seedQuery - Seed query term
 * @param {string[]} terms - Array of suggestion terms to resolve
 * @param {string} [country='US'] - Country code
 * @returns {Promise<Map<string, { velocity_30d: number | null, counts: number[] }>>}
 */
export async function fetchPinterestBatchVelocity(seedQuery, terms = [], country = 'US') {
  const safeCountry = resolveSafeTrendCountry(country, 'US');
  const encodedCountry = encodeURIComponent(safeCountry);
  const cleanSeed = String(seedQuery || '').trim().toLowerCase();
  const normalizedTerms = Array.from(new Set(
    (Array.isArray(terms) ? terms : [])
      .map(t => String(t || '').trim().toLowerCase())
      .filter(Boolean)
  ));

  // Short-circuit empty term lists immediately without issuing upstream requests
  if (normalizedTerms.length === 0) {
    return new Map();
  }

  const parseItemVelocity = (item) => {
    if (!item || !item.term) return null;
    const counts = Array.isArray(item.counts) ? item.counts : [];
    if (counts.length === 0) {
      return {
        weekly_change: null,
        monthly_change: null,
        yearly_change: null,
        velocity_30d: null,
        counts: [],
        hasPrediction: false
      };
    }

    const len = counts.length;
    const currVal = counts[len - 1];
    const prevWeekVal = len >= 2 ? counts[len - 2] : null;
    const prevMonthVal = len >= 5 ? counts[len - 5] : null;
    const prevYearVal = len >= 48 ? counts[0] : null;

    const calcPct = (curr, past) => {
      if (curr === null || curr === undefined || curr === '' || past === null || past === undefined || past === '') {
        return null;
      }
      const c = Number(curr);
      const p = Number(past);
      if (!Number.isFinite(c) || !Number.isFinite(p)) return null;
      if (p > 0) {
        const pct = Math.round(((c - p) / p) * 100);
        return Math.max(-100, Math.min(999, pct));
      } else if (c > 0) {
        return 100;
      }
      return 0;
    };

    const weekly = calcPct(currVal, prevWeekVal);
    const monthly = calcPct(currVal, prevMonthVal);
    const yearly = calcPct(currVal, prevYearVal);

    return {
      weekly_change: weekly,
      monthly_change: monthly,
      yearly_change: yearly,
      velocity_30d: monthly,
      counts,
      hasPrediction: Boolean(item.hasPrediction)
    };
  };

  // 1. Check LRU cache for all terms
  const cachedResult = new Map();
  const missingTerms = [];
  for (const term of normalizedTerms) {
    const cacheKey = `${term}_${safeCountry}`;
    const cached = velocityCache.get(cacheKey);
    if (cached) {
      cachedResult.set(term, cached);
    } else {
      missingTerms.push(term);
    }
  }

  // If all terms are cached, return a fresh per-caller Map immediately
  if (missingTerms.length === 0) {
    return cachedResult;
  }

  // Stampede protection: hash ALL sorted normalized terms so callers never collide on truncated slices,
  // and return a fresh cloned Map per caller so concurrent callers cannot mutate a shared closure.
  const sortedTermsKey = [...normalizedTerms].sort().join('|');
  const termsDigest = crypto.createHash('sha256').update(sortedTermsKey).digest('hex').slice(0, 16);
  const inflightKey = `batch:${cleanSeed}_${safeCountry}_${termsDigest}`;
  const fetchedEntries = await velocityCache.runSingleflight(inflightKey, async () => {
    const localMap = new Map(cachedResult);
    const headers = getStandardPinterestHeaders({
      zone: 'ZERO_COOKIE',
      referer: 'https://trends.pinterest.com/',
      extraHeaders: {
        'Accept': 'application/json, text/plain, */*'
      }
    });

    // 2. Fetch seed query prefix_match (broadest match returning 10+ matching suggestion curves)
    if (cleanSeed && cleanSeed.length >= 2) {
      let res;
      try {
        const url = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(cleanSeed)}&country=${encodedCountry}`;
        res = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers, timeoutMs: 6000 });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            for (const item of data) {
              const t = String(item.term || '').trim().toLowerCase();
              const parsed = parseItemVelocity(item);
              if (t && parsed) {
                velocityCache.set(`${t}_${safeCountry}`, parsed);
                if (normalizedTerms.includes(t)) {
                  localMap.set(t, parsed);
                }
              }
            }
          }
        }
      } catch (_) {
      } finally {
        if (res?.body && !res.bodyUsed) {
          await res.body.cancel().catch(() => {});
        }
      }
    }

    // 3. For any terms still missing from prefix_match, fetch in parallel (capped at 12, Semaphore(4) concurrency)
    const stillMissing = normalizedTerms.filter(t => !localMap.has(t) && t.length <= 40 && !t.includes('|')).slice(0, 12);
    if (stillMissing.length > 0) {
      const velocitySem = new Semaphore(PINTEREST_FANOUT_CONCURRENCY);
      const missingFetches = stillMissing.map((mTerm) => velocitySem.run(async () => {
        let mRes;
        try {
          const url = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(mTerm)}&country=${encodedCountry}`;
          mRes = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers, timeoutMs: 3000 });
          if (mRes.ok) {
            const data = await mRes.json();
            if (Array.isArray(data) && data.length > 0) {
              const exact = data.find(x => String(x.term || '').trim().toLowerCase() === mTerm) || data[0];
              const parsed = parseItemVelocity(exact);
              if (parsed) {
                velocityCache.set(`${mTerm}_${safeCountry}`, parsed);
                localMap.set(mTerm, parsed);
              }
            }
          }
        } catch (_) {
        } finally {
          if (mRes?.body && !mRes.bodyUsed) {
            await mRes.body.cancel().catch(() => {});
          }
        }
      }));
      await Promise.allSettled(missingFetches);
    }

    return Array.from(localMap.entries());
  });

  return new Map(Array.isArray(fetchedEntries) ? fetchedEntries : []);
}

export async function fetchPinterestTrends(term, country = 'US', force = false) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm || cleanTerm.length < 2) {
    return { success: false, error: 'Query term must be at least 2 characters' };
  }
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' });
  if (!safeCountry) {
    return { success: false, error: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' };
  }
  const encodedCountry = encodeURIComponent(safeCountry);

  const cacheKey = `${cleanTerm}_${safeCountry}`;
  const { value, cached } = await trendsCache.getOrFetchWithMeta(
    cacheKey,
    async () => {
      try {
        const headers = getStandardPinterestHeaders({
          zone: 'ZERO_COOKIE',
          referer: 'https://trends.pinterest.com/',
          extraHeaders: {
            'Accept': 'application/json, text/plain, */*'
          }
        });

        // 1. Fetch exact prefix match for the term to get primary 52-week curve
        const prefixUrl = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(cleanTerm)}&country=${encodedCountry}`;
        // 2. Fetch related terms for comparison and related sparklines
        const relatedUrl = `https://trends.pinterest.com/related_terms/?requestTerm=${encodeURIComponent(cleanTerm)}&country=${encodedCountry}`;

        // Concurrent fetch: Trends curve + Related terms + Official Interest Volume + Live Official Demographics + Official Collage Images
        const today = new Date().toISOString().slice(0, 10);
        const demoUrl = `https://trends.pinterest.com/demographics/?terms=${encodeURIComponent(cleanTerm)}&country=${encodedCountry}&end_date=${today}&days=365`;

        const [prefixRes, relatedRes, interestData, demoRes, collageList] = await Promise.allSettled([
          pinterestFetch(prefixUrl, { zone: 'ZERO_COOKIE', headers, signal: AbortSignal.timeout(7000) }),
          pinterestFetch(relatedUrl, { zone: 'ZERO_COOKIE', headers, signal: AbortSignal.timeout(7000) }),
          fetchPinterestInterestVolume(cleanTerm),
          pinterestFetch(demoUrl, { zone: 'ZERO_COOKIE', headers, signal: AbortSignal.timeout(7000) }),
          fetchPinterestTrendsCollage(cleanTerm, safeCountry)
        ]);

        let primaryCounts = [];
        let matchedTerm = cleanTerm;

        if (prefixRes.status === 'fulfilled') {
          if (prefixRes.value.ok) {
            try {
              const prefixData = await prefixRes.value.json();
              if (Array.isArray(prefixData) && prefixData.length > 0) {
                const exact = prefixData.find(p => p.term?.toLowerCase() === cleanTerm) || prefixData[0];
                primaryCounts = Array.isArray(exact.counts) ? exact.counts : [];
                matchedTerm = exact.term || cleanTerm;
              }
            } catch (_) {}
          } else if (prefixRes.value.body) {
            await prefixRes.value.body.cancel().catch(() => {});
          }
        }

        let relatedTrends = [];
        if (relatedRes.status === 'fulfilled') {
          if (relatedRes.value.ok) {
            try {
              const relatedData = await relatedRes.value.json();
              if (Array.isArray(relatedData)) {
                relatedTrends = relatedData.map(r => ({
                  term: r.term,
                  counts: Array.isArray(r.counts) ? r.counts : [],
                  hasPrediction: Boolean(r.hasPrediction)
                }));
                if (primaryCounts.length === 0) {
                  const exactInRelated = relatedData.find(r => r.term?.toLowerCase() === cleanTerm);
                  if (exactInRelated && Array.isArray(exactInRelated.counts)) {
                    primaryCounts = exactInRelated.counts;
                  }
                }
              }
            } catch (_) {}
          } else if (relatedRes.value.body) {
            await relatedRes.value.body.cancel().catch(() => {});
          }
        }

        let peakIndex = 0;
        let peakVal = 0;
        let sum = 0;
        let avgCount = 0;
        let latestCount = null;
        let prevCount = null;
        let momentumDelta = null;

        if (primaryCounts.length > 0) {
          primaryCounts.forEach((val, idx) => {
            const v = Number(val || 0);
            sum += v;
            if (v > peakVal) {
              peakVal = v;
              peakIndex = idx;
            }
          });
          avgCount = Math.round(sum / (primaryCounts.length || 1));
          latestCount = primaryCounts[primaryCounts.length - 1] ?? 0;
          prevCount = primaryCounts.length >= 2 ? primaryCounts[primaryCounts.length - 2] : latestCount;
          momentumDelta = latestCount - prevCount;
        }

        const interestInfo = interestData.status === 'fulfilled' ? interestData.value : null;
        const exactSearchCount = interestInfo?.internal_search_count || 0;

        const estimatedMonthlyVolume = exactSearchCount > 0 ? exactSearchCount : null;

        let demographics = null;
        if (demoRes.status === 'fulfilled') {
          if (demoRes.value.ok) {
            try {
              const demoJson = await demoRes.value.json();
              const termDist = demoJson?.term_distributions?.[cleanTerm] || demoJson?.term_distributions?.[matchedTerm];
              if (termDist && (termDist.age_distribution || termDist.gender_distribution)) {
                const ageDist = termDist.age_distribution || {};
                const genderDist = termDist.gender_distribution || {};

                const parsePct = (val) => Math.round(Number(val || 0) * 100);
                const formatDisplayPct = (pct) => {
                  if (pct < 5 && pct > 0) return '<5%';
                  if (pct === 0) return '0%';
                  return `${pct}%`;
                };

                const femalePct = parsePct(genderDist.female);
                const malePct = parsePct(genderDist.male);
                const unspecifiedPct = parsePct(genderDist.unspecified);

                const ageGroups = ['18-24', '25-34', '35-44', '45-49', '50-54', '55-64', '65+'];
                const ageList = ageGroups.map(group => {
                  const pct = parsePct(ageDist[group]);
                  return {
                    group,
                    pct,
                    display_pct: formatDisplayPct(pct)
                  };
                });

                demographics = {
                  gender: {
                    female_pct: femalePct,
                    female_display: formatDisplayPct(femalePct),
                    male_pct: malePct,
                    male_display: formatDisplayPct(malePct),
                    unspecified_pct: unspecifiedPct,
                    unspecified_display: formatDisplayPct(unspecifiedPct)
                  },
                  age: ageList
                };
              }
            } catch (_) {}
          } else if (demoRes.value.body) {
            await demoRes.value.body.cancel().catch(() => {});
          }
        }

        const hasAnyTrendData =
          primaryCounts.length > 0 ||
          relatedTrends.length > 0 ||
          Boolean(interestInfo) ||
          Boolean(demographics) ||
          (collageList.status === 'fulfilled' && Array.isArray(collageList.value) && collageList.value.length > 0);
        const prefixFailed = prefixRes.status === 'rejected' || !prefixRes.value?.ok;
        const relatedFailed = relatedRes.status === 'rejected' || !relatedRes.value?.ok;
        const demoFailed = demoRes.status === 'rejected' || !demoRes.value?.ok;
        const interestFailed = interestData.status === 'rejected' || !interestData.value;
        const allUpstreamErrored =
          prefixFailed &&
          relatedFailed &&
          demoFailed &&
          interestFailed &&
          !hasAnyTrendData;

        return {
          success: true,
          ...(allUpstreamErrored ? { degraded: true } : {}),
          term: matchedTerm,
          country: safeCountry,
          counts_52_weeks: primaryCounts,
          current_index: latestCount,
          peak_index: peakIndex,
          peak_value: peakVal,
          average_index: avgCount,
          momentum_delta: momentumDelta,
          estimated_volume: estimatedMonthlyVolume,
          exact_volume: exactSearchCount || null,
          annotation_id: interestInfo?.id || null,
          category_tree: interestInfo?.seo_breadcrumbs || [],
          related_interests: interestInfo?.seo_related_interests || [],
          ideas_pivots: interestInfo?.ideas_pivots || [],
          feed_update_time: interestInfo?.feed_update_time || null,
          related_trends: relatedTrends,
          demographics,
          collage_images: (collageList.status === 'fulfilled' && Array.isArray(collageList.value)) ? collageList.value : []
        };
      } catch (err) {
        console.warn(`[fetchPinterestTrends] Error for "${cleanTerm}":`, err.message);
        return { success: false, error: err.message };
      }
    },
    { forceRefresh: Boolean(force), shouldCache: (val) => Boolean(val?.success && val?.degraded !== true) }
  );

  if (!value?.success) {
    return value;
  }
  return { ...value, cached };
}

/**
 * Fetch official Pinterest Trends popular pins collage images (9 images)
 * Queries https://trends.pinterest.com/term_images/ with 236x resolution
 */
async function fetchPinterestTrendsCollage(term, country = 'US') {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return [];
  const safeCountry = resolveSafeTrendCountry(country, 'US');

  const token = crypto.randomBytes(16).toString('hex');
  const headers = getStandardPinterestHeaders({
    zone: 'ZERO_COOKIE',
    referer: 'https://trends.pinterest.com/',
    extraHeaders: {
      'content-type': 'application/json',
      'x-new-site': 'true',
      'x-csrftoken': token
    }
  });

  const payload = {
    terms: [cleanTerm],
    country: safeCountry,
    cacheTtlInSeconds: 86400,
    limit: 9,
    batchSize: 20,
    requestImageSize: '236x'
  };

  let res;
  try {
    res = await pinterestFetch('https://trends.pinterest.com/term_images/', {
      zone: 'ZERO_COOKIE',
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(7000)
    });
    if (!res.ok) return [];
    const json = await res.json();
    const rawList = Array.isArray(json[cleanTerm]) ? json[cleanTerm] : (Array.isArray(Object.values(json || {})[0]) ? Object.values(json)[0] : []);
    return rawList
      .filter(u => typeof u === 'string' && u.startsWith('http'))
      .map(u => u.replace(/\/(236|474)x\//, '/736x/'));
  } catch (err) {
    console.warn(`[fetchPinterestTrendsCollage] Failed for "${cleanTerm}":`, err.message);
    return [];
  } finally {
    if (res?.body && !res.bodyUsed) {
      await res.body.cancel().catch(() => {});
    }
  }
}

/**
 * Fetch Popular Pins associated with a Pinterest Trend / Keyword
 * Queries Pinterest unauthenticated search resource and caches results into tracked_keywords.popular_pins
 */
export async function fetchPinterestTrendsPopularPins(sql, term, country = 'US', force = false, options = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm) return { success: false, error: 'Term is required' };
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' });
  if (!safeCountry) {
    return { success: false, error: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).' };
  }
  const rawCookie = typeof options === 'string'
    ? options.trim()
    : String(options?.cookie || options?.rawCookie || '').trim();

  // 1. Check if cached in tracked_keywords.popular_pins (unless force refresh requested)
  if (sql && !force) {
    try {
      const [kw] = await sql`
        SELECT id, popular_pins
        FROM tracked_keywords
        WHERE LOWER(keyword) = ${cleanTerm}
        LIMIT 1;
      `;
      if (kw && Array.isArray(kw.popular_pins) && kw.popular_pins.length > 0) {
        const collageImages = await fetchPinterestTrendsCollage(cleanTerm, safeCountry);
        return { success: true, term: cleanTerm, popular_pins: kw.popular_pins, collage_images: collageImages, cached: true };
      }
    } catch (_) {}
  }

  // 2. Fetch popular pins via BaseSearchResource (safe JSON.stringify + canonical numeric IDs + ad filtering)
  const searchQuery = encodeURIComponent(cleanTerm);
  const sourceUrlParam = encodeURIComponent(`/search/pins/?q=${cleanTerm}`);
  const dataParam = encodeURIComponent(JSON.stringify({
    options: { query: cleanTerm, scope: 'pins', page_size: 12 },
    context: {}
  }));
  const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${sourceUrlParam}&data=${dataParam}`;
  const headers = getStandardPinterestHeaders({
    zone: 'AUTH_COOKIE',
    cookie: rawCookie,
    referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
    extraHeaders: {
      'x-pinterest-pws-handler': 'www/search/pins.js'
    }
  });

  let res;
  try {
    res = await pinterestFetch(url, { zone: 'AUTH_COOKIE', cookie: rawCookie, headers, timeoutMs: 7000 });
    if (res.status === 401 || res.status === 412) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      const guestHeaders = getStandardPinterestHeaders({
        zone: 'ZERO_COOKIE',
        referer: `https://www.pinterest.com/search/pins/?q=${searchQuery}`,
        extraHeaders: {
          'x-pinterest-pws-handler': 'www/search/pins.js'
        }
      });
      res = await pinterestFetch(url, { zone: 'ZERO_COOKIE', headers: guestHeaders, timeoutMs: 7000 });
    }
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { success: false, error: `Pinterest returned HTTP ${res.status}` };
    }
    const data = await res.json();
    const rawResults = data?.resource_response?.data?.results || [];

    const popularPins = [];
    for (const item of rawResults) {
      if (!item || item.type !== 'pin' || item.format === 'Related Interests') continue;
      if (isCommercialOrAdPin(item)) continue;
      const id = extractCanonicalNumericPinId(item);
      if (!id) continue;
      const img = item.images?.['736x']?.url || item.images?.orig?.url || item.images?.['474x']?.url || item.images?.['236x']?.url || null;
      if (!img) continue;

      let title = item.title || item.grid_title || '';
      if (!title && item.link) {
        const slug = item.link.split('/').filter(Boolean).pop() || '';
        title = slug.replace(/[-_]+/g, ' ').replace(/\.[a-z]+$/i, '').trim();
      }
      if (!title) title = `${cleanTerm} Pin`;

      popularPins.push({
        pin_id: id,
        title,
        image_url: img,
        link: item.link || `https://www.pinterest.com/pin/${id}/`,
        domain: item.domain || '',
        saves: Number(item.aggregated_pin_data?.aggregated_stats?.saves || item.save_count || 0)
      });
    }

    // Persist to tracked_keywords if sql provided
    if (sql && popularPins.length > 0) {
      try {
        await sql`
          UPDATE tracked_keywords
          SET popular_pins = ${jsonbParam(sql, popularPins)}, updated_at = NOW()
          WHERE LOWER(keyword) = ${cleanTerm};
        `;
      } catch (_) {}
    }

    const collageImages = await fetchPinterestTrendsCollage(cleanTerm, safeCountry);
    return { success: true, term: cleanTerm, popular_pins: popularPins, collage_images: collageImages, cached: false };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
