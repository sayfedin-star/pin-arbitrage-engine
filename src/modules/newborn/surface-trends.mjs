/**
 * src/modules/newborn/surface-trends.mjs
 *
 * Pinterest Trends, Uncapped Idea Page Intelligence (`ideas_pivots` & `related_interests`),
 * and Zero-Query Popular Surface Harvesters with `trends_cache` backing (`< 500 LOC`).
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import { computeTrendsCurveChanges } from '../../core/pinterest/trends-client.mjs';
import { fetchTrendsMetricsBatch } from '../../core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId, slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { normalizeCountryCode } from '../../domain/normalizers.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  fetchPinterestInterestVolume,
  fetchPinterestBatchVelocity
} from '../keywords/trends-service.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry } from '../keywords/trends-cache.mjs';
import { normalizeSurfaceCandidatePin } from './surface-normalizers.mjs';
import {
  TRENDS_PRESET_CODES,
  resolveTrendsL1InterestId,
  resolveTrendsLatestAvailableDate,
  buildTrendsFilterCacheKey,
  mergeOverlappingTrendRows
} from './surface-trends-constants.mjs';
import {
  TRENDS_API_OPTS,
  toPinterestIdeaUrl,
  TREND_SORTERS,
  applyForecastSeriesToTrend,
  normalizeGrowingTrendItem
} from './surface-trends-parsing.mjs';

export { resolveTrendsLatestAvailableDate, mergeOverlappingTrendRows };

/**
 * Resolves Official Pinterest `Idea Page` Intelligence for any seed keyword with
 * 100% uncapped `related_interests` and `ideas_pivots` arrays.
 */
export async function resolveIdeaPageIntelligence(term, { router = null, country = 'US' } = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm || cleanTerm.length < 2) {
    return { found: false, term: cleanTerm, idea_url: null, internal_search_count: 0, formatted_volume: null };
  }
  const slug = slugifyInterestTerm(cleanTerm);
  if (!slug) return { found: false, term: cleanTerm, idea_url: null, internal_search_count: 0, formatted_volume: null };

  const cleanCountry = normalizeCountryCode(country);
  const useRouter = Boolean(router && typeof router.requestJson === 'function');

  let interestInfo = null;
  let velocityInfo = null;

  if (useRouter) {
    const dataParam = encodeURIComponent(JSON.stringify({ options: { interest: slug, field_set_key: 'ideas_hub' }, context: {} }));
    const interestUrl = `https://www.pinterest.com/resource/InterestResource/get/?source_url=${encodeURIComponent(`/ideas/${slug}/`)}&data=${dataParam}`;
    const prefixUrl = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(cleanTerm)}&country=${cleanCountry}`;

    const [intRes, prefRes] = await Promise.allSettled([
      router.requestJson(interestUrl, { endpointKey: 'interest_resource', sourceUrl: `/ideas/${slug}/`, handler: 'www/ideas/[interest_url_name]/[interest_id].js' }),
      router.requestJson(prefixUrl, TRENDS_API_OPTS)
    ]);

    if (intRes.status === 'fulfilled' && intRes.value?.ok) {
      const data = intRes.value.data?.resource_response?.data || intRes.value.data?.data || null;
      const rawInterestId = normalizePinterestInterestId(data?.id);
      if (data && typeof data === 'object' && !Array.isArray(data) && rawInterestId) {
        const rawRelated = Array.isArray(data.seo_related_interests) ? data.seo_related_interests : [];
        const rawPivots = Array.isArray(data.ideas_klp_pivots) ? data.ideas_klp_pivots : [];
        interestInfo = {
          success: true,
          id: rawInterestId,
          key: safeString(data.key || cleanTerm),
          display_name: safeString(data.seo_canonical_display_name || data.name || data.key || cleanTerm),
          url_name: safeString(data.url_name || slug),
          internal_search_count: Number(data.internal_search_count || 0),
          feed_update_time: data.feed_update_time || null,
          seo_breadcrumbs: Array.isArray(data.seo_breadcrumbs) ? data.seo_breadcrumbs.map((b) => safeString(b?.name || b)).filter(Boolean) : [],
          seo_related_objects: rawRelated.map((r) => {
            const relId = normalizePinterestInterestId(r.id ?? r.origin_interest_id);
            const relSlug = slugifyInterestTerm(r.url_name || r.key || r.name || '');
            return {
              name: safeString(r.name || r.key || ''),
              key: safeString(r.key || r.name || ''),
              id: relId,
              url: r.url || (relSlug ? (relId ? `/ideas/${relSlug}/${relId}/` : `/ideas/${relSlug}/`) : '')
            };
          }).filter((r) => r.name),
          ideas_pivots: rawPivots.map((p) => {
            const pivotUrl = safeString(p.pivot_url || '');
            const pivotId = normalizePinterestInterestId(pivotUrl.split('/').filter(Boolean).pop());
            return { label: safeString(p.pivot_display_text || ''), full_name: safeString(p.pivot_full_name || ''), url: pivotUrl, id: pivotId };
          }).filter((p) => p.full_name)
        };
      }
    }

    if (prefRes.status === 'fulfilled' && prefRes.value?.ok && Array.isArray(prefRes.value.data) && prefRes.value.data.length > 0) {
      const exact = prefRes.value.data.find((x) => String(x?.term || '').trim().toLowerCase() === cleanTerm) || null;
      const counts = Array.isArray(exact?.counts) ? exact.counts : [];
      if (counts.length >= 2) {
        velocityInfo = computeTrendsCurveChanges(counts);
      }
    }
  } else {
    const [intRes, velMapRes] = await Promise.allSettled([
      fetchPinterestInterestVolume(cleanTerm),
      fetchPinterestBatchVelocity(cleanTerm, [cleanTerm], cleanCountry)
    ]);
    const resolvedId = intRes.status === 'fulfilled' ? normalizePinterestInterestId(intRes.value?.id) : null;
    if (intRes.status === 'fulfilled' && intRes.value && resolvedId) {
      interestInfo = { ...intRes.value, id: resolvedId };
    }
    if (velMapRes.status === 'fulfilled' && velMapRes.value instanceof Map) {
      velocityInfo = velMapRes.value.get(cleanTerm) || null;
    }
  }

  const validInterestId = normalizePinterestInterestId(interestInfo?.id);
  if (!interestInfo || !validInterestId) {
    return {
      found: false, term: cleanTerm, id: null, key: cleanTerm, url_name: slug, idea_url: null,
      internal_search_count: 0, formatted_volume: null,
      weekly_change: velocityInfo?.weekly_change ?? null,
      monthly_change: velocityInfo?.monthly_change ?? null,
      yearly_change: velocityInfo?.yearly_change ?? null,
      feed_update_time: null, seo_breadcrumbs: [], related_interests: [], ideas_pivots: []
    };
  }

  const urlName = interestInfo.url_name || slug;
  const searchCount = Number(interestInfo.internal_search_count || 0);

  return {
    found: true,
    term: cleanTerm,
    id: validInterestId,
    key: interestInfo.key || cleanTerm,
    display_name: interestInfo.display_name || interestInfo.name || interestInfo.key || cleanTerm,
    url_name: urlName,
    idea_url: `https://www.pinterest.com/ideas/${urlName}/${validInterestId}/`,
    internal_search_count: searchCount,
    formatted_volume: searchCount > 0 ? searchCount.toLocaleString('en-US') : null,
    weekly_change: velocityInfo?.weekly_change ?? null,
    monthly_change: velocityInfo?.monthly_change ?? null,
    yearly_change: velocityInfo?.yearly_change ?? null,
    feed_update_time: interestInfo.feed_update_time || null,
    seo_breadcrumbs: Array.isArray(interestInfo.seo_breadcrumbs) ? interestInfo.seo_breadcrumbs : [],
    related_interests: (interestInfo.seo_related_objects || []).map((r) => {
      const cleanRelId = normalizePinterestInterestId(r.id);
      return {
        name: r.name || r.key,
        key: r.key || r.name,
        id: cleanRelId,
        url: toPinterestIdeaUrl(r.url, slugifyInterestTerm(r.key || r.name || ''), cleanRelId)
      };
    }),
    ideas_pivots: (interestInfo.ideas_pivots || []).map((p) => {
      const cleanPivId = normalizePinterestInterestId(p.id);
      return {
        label: p.label,
        full_name: p.full_name,
        id: cleanPivId,
        url: toPinterestIdeaUrl(p.url, slugifyInterestTerm(p.full_name || p.label || ''), cleanPivId)
      };
    })
  };
}

/**
 * SURFACE 1: Growing / Seasonal / Monthly / Yearly Trends + 90-Day Prediction Metrics
 * (`trends.pinterest.com`, strict zero-cookie + persistent `trends_cache` when `sql` is supplied).
 */
export async function harvestGrowingTrendsSurface(router, {
  sql = null, bypassCache = false, skipCache = false, country = 'US', trendType = 'growing',
  l1Interest = 'all', limit = 50, fetch90dForecast = true, includeTerms = [], excludeTerms = [],
  endDate = null, age = null, gender = null, moments = null
} = {}) {
  const cleanCountry = normalizeCountryCode(country);
  const cleanTrendType = ['growing', 'seasonal', 'monthly', 'yearly'].includes(String(trendType || '').toLowerCase()) ? String(trendType).toLowerCase() : 'growing';
  const presetCode = TRENDS_PRESET_CODES[cleanTrendType] || '3';
  const seasonalParam = cleanTrendType === 'seasonal' ? '&isSeasonal=true' : '';
  const cleanInterest = String(l1Interest || 'all').trim().toLowerCase();
  const resolvedL1Id = resolveTrendsL1InterestId(cleanInterest);
  const interestParam = resolvedL1Id ? `&l1interests=${encodeURIComponent(resolvedL1Id)}` : '';
  const clampedLimit = Math.max(5, Math.min(100, Number(limit) || 50));

  const parseTermList = (raw) => (Array.isArray(raw) ? raw : String(raw || '').split(',')).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
  const includeList = parseTermList(includeTerms);
  const excludeList = parseTermList(excludeTerms);

  const filterKey = buildTrendsFilterCacheKey({ trendType: cleanTrendType, l1Interest: cleanInterest, includeList, excludeList, age, gender, moments });
  const baseRes = { surface: 'growing_trends', trend_type: cleanTrendType, l1_interest: cleanInterest || 'all' };

  if (typeof sql === 'function' && !bypassCache && !skipCache) {
    const cached = await getTrendsCacheEntry(sql, { cacheKind: 'top_trends', country: cleanCountry, filterKey });
    const cachedFetchedLimit = Number(cached.payload?.fetched_limit) || (Array.isArray(cached.payload?.trends) ? cached.payload.trends.length : 0);
    if (cached.hit && Array.isArray(cached.payload?.trends) && cachedFetchedLimit >= clampedLimit) {
      const sliced = cached.payload.trends.slice(0, clampedLimit);
      return {
        ok: true, ...baseRes, latest_available_date: cached.payload.latest_available_date || null,
        trends: sliced, terms: sliced.map((t) => t.term), pins: Array.isArray(cached.payload.pins) ? cached.payload.pins : [], from_cache: true
      };
    }
  }

  const extraParams = [
    includeList.length > 0 ? `&keywordsToInclude=${encodeURIComponent(includeList.join(','))}` : '',
    excludeList.length > 0 ? `&keywordsToExclude=${encodeURIComponent(excludeList.join(','))}` : '',
    age ? `&ageBuckets=${encodeURIComponent(String(age).trim())}` : '',
    gender ? `&gender=${encodeURIComponent(String(gender).trim())}` : '',
    moments ? `&moments=${encodeURIComponent(String(moments).trim())}` : ''
  ].join('');

  let latestDate = endDate || null;
  if (!latestDate) {
    try {
      latestDate = await resolveTrendsLatestAvailableDate(router);
    } catch (err) {
      return { ok: false, ...baseRes, latest_available_date: null, trends: [], terms: [], pins: [], error: redactSecrets(err?.message || 'trends_latest_date_unavailable') };
    }
  }
  const listUrl = `https://trends.pinterest.com/top_trends_filtered/?country=${cleanCountry}&trendsPreset=${presetCode}&rankingMethod=${presetCode}${seasonalParam}${interestParam}${extraParams}&endDate=${encodeURIComponent(latestDate)}&numTermsToReturn=${clampedLimit}`;
  const res = await router.requestJson(listUrl, TRENDS_API_OPTS);

  if (!res.ok || !res.data) {
    return { ok: false, ...baseRes, latest_available_date: latestDate, trends: [], terms: [], pins: [], error: res.error || 'trends_unavailable' };
  }

  const isLiveValuesFormat = Boolean(!Array.isArray(res.data) && Array.isArray(res.data.values));
  const rawTrends = Array.isArray(res.data) ? res.data : (res.data.values || res.data.trends || res.data.results || res.data.data || []);

  const trends = [];
  const pins = [];
  for (const item of rawTrends) {
    const parsed = normalizeGrowingTrendItem(item, { cleanTrendType, cleanInterest, includeList, excludeList });
    if (!parsed) continue;
    trends.push(parsed.trend);
    if (parsed.pins.length > 0) pins.push(...parsed.pins);
  }

  const dedupedTrends = mergeOverlappingTrendRows(trends);

  if (isLiveValuesFormat && dedupedTrends.length > 1) {
    const gVal = (v) => (v === null || v === undefined ? -Infinity : Number(v));
    const sorter = TREND_SORTERS[cleanTrendType];
    if (sorter) dedupedTrends.sort((a, b) => sorter(a, b, gVal));
  }

  const trimmedTrends = dedupedTrends.slice(0, clampedLimit);

  let forecastError = null;
  if (fetch90dForecast && trimmedTrends.length > 0) {
    try {
      const batch = await fetchTrendsMetricsBatch(trimmedTrends.map((t) => t.term), {
        country: cleanCountry, endDate: latestDate, router, chunkSize: 12, concurrency: 4
      });
      for (const tr of trimmedTrends) applyForecastSeriesToTrend(tr, batch.results.get(tr.term));
    } catch (err) {
      forecastError = redactSecrets(err?.message || 'trends_metrics_unavailable');
      console.warn(`[surface-trends] /metrics/ forecast batch failed (${cleanCountry}):`, forecastError);
    }
  }

  if (typeof sql === 'function' && trimmedTrends.length > 0 && !forecastError) {
    await setTrendsCacheEntry(sql, {
      cacheKind: 'top_trends', country: cleanCountry, filterKey,
      payload: { trends: trimmedTrends, latest_available_date: latestDate, fetched_limit: clampedLimit },
      ttlSeconds: 21600
    });
  }

  return {
    ok: true, ...baseRes, latest_available_date: latestDate, trends: trimmedTrends,
    terms: trimmedTrends.map((t) => t.term), pins, ...(forecastError ? { forecast_error: forecastError } : {})
  };
}

/**
 * SURFACE 2: Zero-Query Popular / Ideas for You (`SearchTabResource/get` `_auth=1`, with zero-cookie Trends fallback).
 */
export async function harvestZeroQueryPopularSurface(router, { country = 'US' } = {}) {
  const dataParam = encodeURIComponent(JSON.stringify({ options: { page_size: 25 }, context: {} }));
  const url = `https://www.pinterest.com/resource/SearchTabResource/get/?source_url=%2F&data=${dataParam}`;
  const res = await router.requestJson(url, { endpointKey: 'search_tab_ideas', sourceUrl: '/', handler: 'www/index.js' });

  const termsSet = new Set();
  const popularSet = new Set();
  const ideasForYouSet = new Set();
  const pins = [];

  if (res.ok && res.data) {
    const payload = res.data?.resource_response?.data || res.data?.data || res.data;
    const collectFromModule = (node, depth = 0, bucketHint = '') => {
      if (depth > 8 || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) collectFromModule(item, depth + 1, bucketHint);
        return;
      }
      const q = safeString(node.query || node.search_query || node.term || node.display_query || '');
      if (q && q.length >= 2 && q.length <= 100 && !/^https?:/i.test(q)) {
        const lower = q.toLowerCase();
        termsSet.add(lower);
        if (bucketHint === 'ideas') ideasForYouSet.add(lower);
        else popularSet.add(lower);
      }
      const maybePin = normalizeSurfaceCandidatePin(node, { surface: 'zero_query_popular', seed_query: q || null });
      if (maybePin) pins.push(maybePin);
      for (const k of ['modules', 'items', 'results', 'ideas', 'popular_searches', 'trending_searches', 'pins', 'data']) {
        if (node[k]) {
          const nextHint = k === 'ideas' ? 'ideas' : (k === 'popular_searches' || k === 'trending_searches' ? 'popular' : bucketHint);
          collectFromModule(node[k], depth + 1, nextHint);
        }
      }
    };
    collectFromModule(payload);
  }

  const buildPopularResult = (ok, usedFallback) => ({
    ok, surface: 'zero_query_popular', terms: Array.from(termsSet),
    popular_terms: Array.from(popularSet), ideas_for_you_terms: Array.from(ideasForYouSet),
    pins, used_guest_fallback: usedFallback
  });

  if (termsSet.size > 0 || pins.length > 0) return buildPopularResult(true, false);

  const cleanCountry = normalizeCountryCode(country);
  let latestDate;
  try {
    latestDate = await resolveTrendsLatestAvailableDate(router);
  } catch (err) {
    console.warn('[surface-trends] zero-query fallback latest_available_date failed:', redactSecrets(err?.message || String(err)));
    return buildPopularResult(false, true);
  }
  const fallbackUrl = `https://trends.pinterest.com/top_trends_filtered/?country=${cleanCountry}&trendsPreset=1&rankingMethod=1&endDate=${encodeURIComponent(latestDate)}&numTermsToReturn=15`;
  const fbRes = await router.requestJson(fallbackUrl, TRENDS_API_OPTS);

  if (fbRes.ok && fbRes.data) {
    const list = Array.isArray(fbRes.data) ? fbRes.data : (fbRes.data.values || fbRes.data.trends || fbRes.data.results || []);
    for (const item of list.slice(0, 15)) {
      const t = safeString(item?.term || item?.keyword || item?.query || '').toLowerCase();
      if (t) { termsSet.add(t); popularSet.add(t); }
    }
  }

  return buildPopularResult(termsSet.size > 0, true);
}
