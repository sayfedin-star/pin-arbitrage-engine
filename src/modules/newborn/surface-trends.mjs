/**
 * src/modules/newborn/surface-trends.mjs
 *
 * Pinterest Trends, Uncapped Idea Page Intelligence (`ideas_pivots` & `related_interests`),
 * and Zero-Query Popular Surface Harvesters with `trends_cache` backing (`< 500 LOC`).
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import {
  parseTrendsGrowthPct,
  computeTrendsCurveChanges
} from '../../core/pinterest/trends-client.mjs';
import {
  fetchPinterestInterestVolume,
  fetchPinterestBatchVelocity,
  slugifyInterestTerm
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

export { resolveTrendsL1InterestId, resolveTrendsLatestAvailableDate, mergeOverlappingTrendRows };

/**
 * Resolves Official Pinterest `Idea Page` Intelligence for any seed keyword with
 * 100% uncapped `related_interests` and `ideas_pivots` arrays.
 */
export async function resolveIdeaPageIntelligence(term, { router = null, country = 'US' } = {}) {
  const cleanTerm = String(term || '').trim().toLowerCase();
  if (!cleanTerm || cleanTerm.length < 2) {
    return { found: false, term: cleanTerm, idea_url: null, internal_search_count: 0 };
  }
  const slug = slugifyInterestTerm(cleanTerm);
  if (!slug) return { found: false, term: cleanTerm, idea_url: null, internal_search_count: 0 };

  const cleanCountry = /^[A-Z]{2}$/.test(String(country || '').toUpperCase()) ? String(country).toUpperCase() : 'US';
  const useRouter = Boolean(router && typeof router.requestJson === 'function');

  let interestInfo = null;
  let velocityInfo = null;

  if (useRouter) {
    const dataParam = encodeURIComponent(JSON.stringify({ options: { interest: slug, field_set_key: 'ideas_hub' }, context: {} }));
    const interestUrl = `https://www.pinterest.com/resource/InterestResource/get/?source_url=${encodeURIComponent(`/ideas/${slug}/`)}&data=${dataParam}`;
    const prefixUrl = `https://trends.pinterest.com/prefix_match/?query=${encodeURIComponent(cleanTerm)}&country=${cleanCountry}`;

    const [intRes, prefRes] = await Promise.allSettled([
      router.requestJson(interestUrl, { endpointKey: 'interest_resource', sourceUrl: `/ideas/${slug}/`, handler: 'www/ideas/[interest_url_name]/[interest_id].js' }),
      router.requestJson(prefixUrl, { endpointKey: 'trends_api', referer: 'https://trends.pinterest.com/', extraHeaders: { 'x-new-site': 'true' } })
    ]);

    if (intRes.status === 'fulfilled' && intRes.value?.ok) {
      const data = intRes.value.data?.resource_response?.data || intRes.value.data?.data || null;
      const rawInterestId = String(data?.id || '').trim();
      if (data && typeof data === 'object' && !Array.isArray(data) && /^\d+$/.test(rawInterestId) && !/^0+$/.test(rawInterestId)) {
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
          seo_related_objects: rawRelated.map((r) => ({
            name: safeString(r.name || r.key || ''),
            key: safeString(r.key || r.name || ''),
            id: String(r.id || r.origin_interest_id || ''),
            url: r.url || `/ideas/${String(r.key || r.name || '').replace(/\s+/g, '-')}/${r.id || ''}/`
          })).filter((r) => r.name),
          ideas_pivots: rawPivots.map((p) => {
            const pivotUrl = safeString(p.pivot_url || '');
            const pivotId = pivotUrl.split('/').filter(Boolean).pop() || '';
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
    const resolvedId = intRes.status === 'fulfilled' ? String(intRes.value?.id || '').trim() : '';
    if (intRes.status === 'fulfilled' && intRes.value && /^\d+$/.test(resolvedId) && !/^0+$/.test(resolvedId)) {
      interestInfo = intRes.value;
    }
    if (velMapRes.status === 'fulfilled' && velMapRes.value instanceof Map) {
      velocityInfo = velMapRes.value.get(cleanTerm) || null;
    }
  }

  if (!interestInfo || !interestInfo.id || interestInfo.id === '0') {
    return {
      found: false, term: cleanTerm, id: null, key: cleanTerm, url_name: slug, idea_url: null,
      internal_search_count: 0, formatted_volume: '0',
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
    id: String(interestInfo.id),
    key: interestInfo.key || cleanTerm,
    display_name: interestInfo.display_name || interestInfo.name || interestInfo.key || cleanTerm,
    url_name: urlName,
    idea_url: `https://www.pinterest.com/ideas/${urlName}/${interestInfo.id}/`,
    internal_search_count: searchCount,
    formatted_volume: searchCount > 0 ? searchCount.toLocaleString('en-US') : '0',
    weekly_change: velocityInfo?.weekly_change ?? null,
    monthly_change: velocityInfo?.monthly_change ?? null,
    yearly_change: velocityInfo?.yearly_change ?? null,
    feed_update_time: interestInfo.feed_update_time || null,
    seo_breadcrumbs: Array.isArray(interestInfo.seo_breadcrumbs) ? interestInfo.seo_breadcrumbs : [],
    related_interests: (interestInfo.seo_related_objects || []).map((r) => ({
      name: r.name || r.key,
      key: r.key || r.name,
      id: String(r.id || ''),
      url: r.url && r.url.startsWith('http')
        ? r.url
        : `https://www.pinterest.com${r.url && r.url.startsWith('/') ? r.url : `/ideas/${String(r.key || r.name || '').replace(/\s+/g, '-')}/${r.id || ''}/`}`
    })),
    ideas_pivots: (interestInfo.ideas_pivots || []).map((p) => ({
      label: p.label,
      full_name: p.full_name,
      id: p.id,
      url: p.url && p.url.startsWith('http')
        ? p.url
        : `https://www.pinterest.com${p.url && p.url.startsWith('/') ? p.url : `/ideas/${String(p.full_name || '').toLowerCase().replace(/\s+/g, '-')}/${p.id || ''}/`}`
    }))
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
  const cleanCountry = /^[A-Z]{2}$/.test(String(country || '').toUpperCase()) ? String(country).toUpperCase() : 'US';
  const cleanTrendType = ['growing', 'seasonal', 'monthly', 'yearly'].includes(String(trendType || '').toLowerCase()) ? String(trendType).toLowerCase() : 'growing';
  const presetCode = TRENDS_PRESET_CODES[cleanTrendType] || '3';
  const seasonalParam = cleanTrendType === 'seasonal' ? '&isSeasonal=true' : '';
  const cleanInterest = String(l1Interest || 'all').trim().toLowerCase();
  const resolvedL1Id = resolveTrendsL1InterestId(cleanInterest);
  const interestParam = resolvedL1Id ? `&l1interests=${encodeURIComponent(resolvedL1Id)}` : '';
  const clampedLimit = Math.max(5, Math.min(100, Number(limit) || 50));

  const includeList = (Array.isArray(includeTerms) ? includeTerms : String(includeTerms || '').split(',')).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
  const excludeList = (Array.isArray(excludeTerms) ? excludeTerms : String(excludeTerms || '').split(',')).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);

  const filterKey = buildTrendsFilterCacheKey({ trendType: cleanTrendType, l1Interest: cleanInterest, includeList, excludeList, age, gender, moments });

  if (typeof sql === 'function' && !bypassCache && !skipCache) {
    const cached = await getTrendsCacheEntry(sql, { cacheKind: 'top_trends', country: cleanCountry, filterKey });
    const cachedFetchedLimit = Number(cached.payload?.fetched_limit) || (Array.isArray(cached.payload?.trends) ? cached.payload.trends.length : 0);
    if (cached.hit && Array.isArray(cached.payload?.trends) && cachedFetchedLimit >= clampedLimit) {
      const sliced = cached.payload.trends.slice(0, clampedLimit);
      return {
        ok: true, surface: 'growing_trends', trend_type: cleanTrendType, l1_interest: cleanInterest || 'all',
        latest_available_date: cached.payload.latest_available_date || null, trends: sliced,
        terms: sliced.map((t) => t.term), pins: Array.isArray(cached.payload.pins) ? cached.payload.pins : [], from_cache: true
      };
    }
  }

  const includeParam = includeList.length > 0 ? `&keywordsToInclude=${encodeURIComponent(includeList.join(','))}` : '';
  const excludeParam = excludeList.length > 0 ? `&keywordsToExclude=${encodeURIComponent(excludeList.join(','))}` : '';
  const ageParam = age ? `&ageBuckets=${encodeURIComponent(String(age).trim())}` : '';
  const genderParam = gender ? `&gender=${encodeURIComponent(String(gender).trim())}` : '';
  const momentsParam = moments ? `&moments=${encodeURIComponent(String(moments).trim())}` : '';

  const latestDate = endDate || await resolveTrendsLatestAvailableDate(router);
  const listUrl = `https://trends.pinterest.com/top_trends_filtered/?country=${cleanCountry}&trendsPreset=${presetCode}&rankingMethod=${presetCode}${seasonalParam}${interestParam}${includeParam}${excludeParam}${ageParam}${genderParam}${momentsParam}&endDate=${encodeURIComponent(latestDate)}&numTermsToReturn=${clampedLimit}`;
  const res = await router.requestJson(listUrl, { endpointKey: 'trends_api', referer: 'https://trends.pinterest.com/', extraHeaders: { 'x-new-site': 'true' } });

  if (!res.ok || !res.data) {
    return {
      ok: false, surface: 'growing_trends', trend_type: cleanTrendType, l1_interest: cleanInterest || 'all',
      latest_available_date: latestDate, trends: [], terms: [], pins: [], error: res.error || 'trends_unavailable'
    };
  }

  const isLiveValuesFormat = Boolean(!Array.isArray(res.data) && Array.isArray(res.data.values));
  const rawTrends = Array.isArray(res.data) ? res.data : (res.data.values || res.data.trends || res.data.results || res.data.data || []);

  const extractCountsSeries = (rawSeries) => {
    if (!rawSeries) return null;
    let rawList = null;
    if (Array.isArray(rawSeries)) {
      rawList = rawSeries;
    } else if (typeof rawSeries === 'object') {
      rawList = Object.keys(rawSeries).sort().map((k) => rawSeries[k]);
    }
    if (!rawList || rawList.length < 2) return null;
    const nums = rawList
      .map((pt) => Number(pt && typeof pt === 'object' ? (pt.value ?? pt.count ?? pt.normalized_count ?? pt.normalizedCount ?? NaN) : pt))
      .filter((n) => Number.isFinite(n));
    return nums.length >= 2 ? nums : null;
  };

  const normalizeVolIndex = (rawVal, fallbackCounts) => {
    if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
      const n = Number(rawVal);
      if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)));
    }
    if (Array.isArray(fallbackCounts) && fallbackCounts.length > 0) {
      const last = Number(fallbackCounts[fallbackCounts.length - 1]);
      if (Number.isFinite(last)) return Math.max(0, Math.min(100, Math.round(last)));
    }
    return null;
  };

  const parseExactVolume = (itemObj) => {
    const raw = itemObj?.exact_volume ?? itemObj?.exactVolume ?? itemObj?.internal_search_count ?? itemObj?.volume ?? null;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  };

  const trends = [];
  const pins = [];
  for (const item of rawTrends) {
    if (!item) continue;
    const term = safeString(item.term || item.keyword || item.query || item.name || '').toLowerCase();
    if (!term) continue;
    if (includeList.length > 0 && !includeList.some((inc) => term.includes(inc))) continue;
    if (excludeList.length > 0 && excludeList.some((exc) => term.includes(exc))) continue;

    const weeklyPct = parseTrendsGrowthPct(item.wow_change, item.weekly_change ?? item.perc_change_weekly ?? item.growth_weekly);
    const monthlyPct = parseTrendsGrowthPct(item.mom_change, item.monthly_change ?? item.perc_change_monthly ?? item.growth_monthly);
    const yearlyPct = parseTrendsGrowthPct(item.yoy_change, item.yearly_change ?? item.perc_change_yearly ?? item.growth_yearly);
    const seasonalityScore = item.seasonality_score != null ? Number(item.seasonality_score) : null;
    const predictedPeakDate = safeString(item.predicted_peak_date || item.peak_date || item.peakDate || '') || null;
    const rawPredGrowth = item.predicted_90d_growth ?? item.predictedGrowth ?? null;
    const predicted90dGrowth = rawPredGrowth != null && Number.isFinite(Number(rawPredGrowth)) ? Number(rawPredGrowth) : null;
    const hasPrediction = Boolean(item.hasPrediction === true || item.has_prediction === true || item.isPredicted === true || Boolean(predictedPeakDate) || predicted90dGrowth !== null);
    const countsSeries = extractCountsSeries(item.counts || item.time_series || item.timeSeries);
    const searchCount = item.searchCount !== undefined && item.searchCount !== null
      ? Number(item.searchCount)
      : (item.normalizedCount !== undefined && item.normalizedCount !== null ? Number(item.normalizedCount) : null);
    const safeSearchCount = searchCount !== null && Number.isFinite(searchCount) ? searchCount : null;
    const volIndex = normalizeVolIndex(item.normalizedCount ?? item.vol_index ?? safeSearchCount, countsSeries);
    const exactVolume = parseExactVolume(item);

    trends.push({
      term,
      trend_type: cleanTrendType,
      l1_interest: safeString(item.interest || item.category || (cleanInterest !== 'all' ? cleanInterest : '')) || null,
      weekly_change: weeklyPct,
      weekly_growth_pct: weeklyPct,
      monthly_change: monthlyPct,
      monthly_growth_pct: monthlyPct,
      yearly_change: yearlyPct,
      yearly_growth_pct: yearlyPct,
      seasonality_score: seasonalityScore,
      search_count: safeSearchCount,
      vol_index: volIndex,
      exact_volume: exactVolume,
      counts: countsSeries,
      has_prediction: hasPrediction,
      predicted_90d_growth: predicted90dGrowth,
      predicted_peak_date: predictedPeakDate,
      is_predicted_peak_rising: Boolean(predicted90dGrowth !== null && predicted90dGrowth > 5)
    });

    const samplePins = item.sample_pins || item.pins || item.top_pins || [];
    if (Array.isArray(samplePins)) {
      for (const sp of samplePins) {
        const norm = normalizeSurfaceCandidatePin(sp, { surface: 'growing_trends', seed_query: term });
        if (norm) pins.push(norm);
      }
    }
  }

  const dedupedTrends = mergeOverlappingTrendRows(trends);

  if (isLiveValuesFormat && dedupedTrends.length > 1) {
    const gVal = (v) => (v === null || v === undefined ? -Infinity : Number(v));
    if (cleanTrendType === 'growing') dedupedTrends.sort((a, b) => (gVal(b.weekly_change) - gVal(a.weekly_change)) || (gVal(b.monthly_change) - gVal(a.monthly_change)) || a.term.localeCompare(b.term));
    else if (cleanTrendType === 'monthly') dedupedTrends.sort((a, b) => (gVal(b.monthly_change) - gVal(a.monthly_change)) || (gVal(b.weekly_change) - gVal(a.weekly_change)) || a.term.localeCompare(b.term));
    else if (cleanTrendType === 'yearly') dedupedTrends.sort((a, b) => (gVal(b.yearly_change) - gVal(a.yearly_change)) || (gVal(b.monthly_change) - gVal(a.monthly_change)) || a.term.localeCompare(b.term));
    else if (cleanTrendType === 'seasonal') dedupedTrends.sort((a, b) => ((b.seasonality_score ?? -1) - (a.seasonality_score ?? -1)) || (gVal(b.monthly_change) - gVal(a.monthly_change)) || a.term.localeCompare(b.term));
  }

  const trimmedTrends = dedupedTrends.slice(0, clampedLimit);

  if (fetch90dForecast && trimmedTrends.length > 0) {
    const forecastSlice = trimmedTrends.slice(0, 12).map((t) => t.term);
    const metricsUrl = `https://trends.pinterest.com/metrics/?terms=${encodeURIComponent(forecastSlice.join(','))}&country=${cleanCountry}&predicted_days=90`;
    const metricsRes = await router.requestJson(metricsUrl, { endpointKey: 'trends_api', referer: 'https://trends.pinterest.com/', extraHeaders: { 'x-new-site': 'true' } });

    if (metricsRes.ok && metricsRes.data && typeof metricsRes.data === 'object') {
      const metricsPayload = metricsRes.data.metrics || metricsRes.data.data || metricsRes.data;
      for (const tr of trimmedTrends) {
        const seriesEntry = metricsPayload?.[tr.term];
        const metricCounts = extractCountsSeries(
          seriesEntry?.counts || seriesEntry?.historical || seriesEntry?.time_series || seriesEntry?.timeSeries || seriesEntry?.values
        );
        if (metricCounts && (!Array.isArray(tr.counts) || tr.counts.length < 2)) {
          tr.counts = metricCounts;
          if (tr.vol_index === null || tr.vol_index === undefined) {
            tr.vol_index = normalizeVolIndex(seriesEntry?.normalizedCount ?? seriesEntry?.searchCount, metricCounts);
          }
          const derived = computeTrendsCurveChanges(metricCounts);
          if (tr.weekly_change === null && derived.weekly_change !== null) {
            tr.weekly_change = derived.weekly_change;
            tr.weekly_growth_pct = derived.weekly_change;
          }
          if (tr.monthly_change === null && derived.monthly_change !== null) {
            tr.monthly_change = derived.monthly_change;
            tr.monthly_growth_pct = derived.monthly_change;
          }
          if (tr.yearly_change === null && derived.yearly_change !== null) {
            tr.yearly_change = derived.yearly_change;
            tr.yearly_growth_pct = derived.yearly_change;
          }
        }
        const metricExact = parseExactVolume(seriesEntry);
        if (metricExact !== null && (tr.exact_volume === null || tr.exact_volume === undefined)) {
          tr.exact_volume = metricExact;
        }
        const predictedArr = Array.isArray(seriesEntry?.predicted) ? seriesEntry.predicted : (Array.isArray(seriesEntry?.predictions) ? seriesEntry.predictions : null);
        if (predictedArr && predictedArr.length >= 2) {
          const firstVal = Number(predictedArr[0]?.value ?? predictedArr[0]?.count ?? predictedArr[0] ?? 0);
          const lastVal = Number(predictedArr[predictedArr.length - 1]?.value ?? predictedArr[predictedArr.length - 1]?.count ?? predictedArr[predictedArr.length - 1] ?? 0);
          if (Number.isFinite(firstVal) && Number.isFinite(lastVal) && firstVal > 0) {
            tr.predicted_90d_growth = Math.round(((lastVal - firstVal) / firstVal) * 1000) / 10;
            tr.has_prediction = true;
            tr.is_predicted_peak_rising = tr.predicted_90d_growth > 5;
          }
          let maxVal = -Infinity;
          let peakDate = null;
          for (const pt of predictedArr) {
            const v = Number(pt?.value ?? pt?.count ?? pt ?? NaN);
            if (Number.isFinite(v) && v > maxVal) {
              maxVal = v;
              peakDate = safeString(pt?.date || pt?.ds || pt?.week || '') || null;
            }
          }
          if (peakDate && !tr.predicted_peak_date) {
            tr.predicted_peak_date = peakDate;
            tr.has_prediction = true;
          }
          if (Number.isFinite(firstVal) && firstVal > 0 && maxVal > firstVal * 1.1) {
            tr.is_predicted_peak_rising = true;
            tr.has_prediction = true;
          }
        }
      }
    }
  }

  if (typeof sql === 'function' && trimmedTrends.length > 0) {
    await setTrendsCacheEntry(sql, {
      cacheKind: 'top_trends', country: cleanCountry, filterKey,
      payload: { trends: trimmedTrends, latest_available_date: latestDate, fetched_limit: clampedLimit },
      ttlSeconds: 21600
    });
  }

  return {
    ok: true, surface: 'growing_trends', trend_type: cleanTrendType, l1_interest: cleanInterest || 'all',
    latest_available_date: latestDate, trends: trimmedTrends, terms: trimmedTrends.map((t) => t.term), pins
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

  if (termsSet.size > 0 || pins.length > 0) {
    return {
      ok: true, surface: 'zero_query_popular', terms: Array.from(termsSet),
      popular_terms: Array.from(popularSet), ideas_for_you_terms: Array.from(ideasForYouSet),
      pins, used_guest_fallback: false
    };
  }

  const cleanCountry = /^[A-Z]{2}$/.test(String(country || '').toUpperCase()) ? String(country).toUpperCase() : 'US';
  const latestDate = await resolveTrendsLatestAvailableDate(router);
  const fallbackUrl = `https://trends.pinterest.com/top_trends_filtered/?country=${cleanCountry}&trendsPreset=1&rankingMethod=1&endDate=${encodeURIComponent(latestDate)}&numTermsToReturn=15`;
  const fbRes = await router.requestJson(fallbackUrl, { endpointKey: 'trends_api', referer: 'https://trends.pinterest.com/', extraHeaders: { 'x-new-site': 'true' } });

  if (fbRes.ok && fbRes.data) {
    const list = Array.isArray(fbRes.data) ? fbRes.data : (fbRes.data.values || fbRes.data.trends || fbRes.data.results || []);
    for (const item of list.slice(0, 15)) {
      const t = safeString(item?.term || item?.keyword || item?.query || '').toLowerCase();
      if (t) {
        termsSet.add(t);
        popularSet.add(t);
      }
    }
  }

  return {
    ok: termsSet.size > 0, surface: 'zero_query_popular', terms: Array.from(termsSet),
    popular_terms: Array.from(popularSet), ideas_for_you_terms: Array.from(ideasForYouSet),
    pins, used_guest_fallback: true
  };
}
