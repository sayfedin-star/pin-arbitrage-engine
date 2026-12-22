/**
 * src/modules/newborn/surface-trends-parsing.mjs
 *
 * Internal trend item parsing, forecast curve application, and URL/country normalization
 * helpers extracted from `surface-trends.mjs`.
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import { parseTrendsGrowthPct } from '../../core/pinterest/trends-client.mjs';
import { parseTrendsMetricsEntry } from '../../core/pinterest/trends-metrics.mjs';
import { normalizePinterestInterestId } from '../../domain/interest-slug.mjs';
import { normalizeSurfaceCandidatePin } from './surface-normalizers.mjs';

export const TRENDS_API_OPTS = Object.freeze({
  endpointKey: 'trends_api',
  referer: 'https://trends.pinterest.com/',
  extraHeaders: { 'x-new-site': 'true' }
});
const MAX_TREND_FILTER_TERMS = 50;

export function normalizeCountryCode(country) {
  const up = String(country || '').toUpperCase();
  return /^[A-Z]{2}$/.test(up) ? up : 'US';
}

export function toPinterestIdeaUrl(rawUrl, fallbackSlug, id) {
  if (rawUrl && rawUrl.startsWith('http')) return rawUrl;
  const cleanId = normalizePinterestInterestId(id);
  const path = rawUrl && rawUrl.startsWith('/')
    ? rawUrl
    : (fallbackSlug ? (cleanId ? `/ideas/${fallbackSlug}/${cleanId}/` : `/ideas/${fallbackSlug}/`) : '');
  return path ? `https://www.pinterest.com${path}` : null;
}

function isPredictedPoint(pt) {
  if (!pt || typeof pt !== 'object') return false;
  return Boolean(
    (pt.predictedUpperBoundNormalizedCount !== undefined && pt.predictedUpperBoundNormalizedCount !== null) ||
    (pt.predicted_upper_bound_normalized_count !== undefined && pt.predicted_upper_bound_normalized_count !== null) ||
    (pt.predictedLowerBoundNormalizedCount !== undefined && pt.predictedLowerBoundNormalizedCount !== null) ||
    (pt.predicted_lower_bound_normalized_count !== undefined && pt.predicted_lower_bound_normalized_count !== null) ||
    pt.isPredicted === true || pt.is_predicted === true
  );
}

function extractCountsSeries(rawSeries) {
  if (!rawSeries) return null;
  const rawList = Array.isArray(rawSeries)
    ? rawSeries
    : (typeof rawSeries === 'object' ? Object.keys(rawSeries).sort().map((k) => rawSeries[k]) : null);
  if (!rawList || rawList.length < 2) return null;
  const nums = rawList
    .filter((pt) => !isPredictedPoint(pt))
    .map((pt) => Number(pt && typeof pt === 'object' ? (pt.normalizedCount ?? pt.normalized_count ?? pt.value ?? pt.count ?? NaN) : pt))
    .filter((n) => Number.isFinite(n));
  return nums.length >= 2 ? nums : null;
}

function normalizeVolIndex(rawVal, fallbackCounts) {
  const pick = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : null);
  const direct = pick(rawVal);
  if (direct !== null) return direct;
  return Array.isArray(fallbackCounts) && fallbackCounts.length > 0 ? pick(fallbackCounts[fallbackCounts.length - 1]) : null;
}

function parseExactVolume(itemObj) {
  const raw = itemObj?.exact_volume ?? itemObj?.exactVolume ?? itemObj?.internal_search_count ?? itemObj?.volume ?? null;
  const n = (raw === null || raw === undefined || raw === '') ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

export const TREND_SORTERS = {
  growing: (a, b, g) => (g(b.weekly_change) - g(a.weekly_change)) || (g(b.monthly_change) - g(a.monthly_change)) || a.term.localeCompare(b.term),
  monthly: (a, b, g) => (g(b.monthly_change) - g(a.monthly_change)) || (g(b.weekly_change) - g(a.weekly_change)) || a.term.localeCompare(b.term),
  yearly: (a, b, g) => (g(b.yearly_change) - g(a.yearly_change)) || (g(b.monthly_change) - g(a.monthly_change)) || a.term.localeCompare(b.term),
  seasonal: (a, b, g) => ((b.seasonality_score ?? -1) - (a.seasonality_score ?? -1)) || (g(b.monthly_change) - g(a.monthly_change)) || a.term.localeCompare(b.term)
};

export function applyForecastSeriesToTrend(tr, seriesEntry) {
  if (!tr || !seriesEntry || typeof seriesEntry !== 'object') return;
  const parsed = seriesEntry.metrics_checked === true
    ? seriesEntry
    : parseTrendsMetricsEntry(seriesEntry);
  if (!parsed) return;
  tr.metrics_checked = true;
  if (Array.isArray(parsed.historical_counts) && parsed.historical_counts.length >= 2 && (!Array.isArray(tr.counts) || tr.counts.length < 2)) {
    tr.counts = parsed.historical_counts;
  }
  if ((tr.vol_index === null || tr.vol_index === undefined) && parsed.normalized_count !== null && parsed.normalized_count !== undefined) {
    tr.vol_index = parsed.normalized_count;
  }
  for (const [k, gk] of [['weekly_change', 'weekly_growth_pct'], ['monthly_change', 'monthly_growth_pct'], ['yearly_change', 'yearly_growth_pct']]) {
    if ((tr[k] === null || tr[k] === undefined) && parsed[k] !== null && parsed[k] !== undefined) {
      tr[k] = parsed[k];
      tr[gk] = parsed[k];
    }
  }
  if (parsed.exact_volume !== null && parsed.exact_volume !== undefined && (tr.exact_volume === null || tr.exact_volume === undefined)) {
    tr.exact_volume = parsed.exact_volume;
  }
  if (parsed.has_prediction) {
    if (parsed.predicted_90d_growth !== null && parsed.predicted_90d_growth !== undefined) {
      tr.predicted_90d_growth = parsed.predicted_90d_growth;
    }
    if (parsed.predicted_peak_date && !tr.predicted_peak_date) {
      tr.predicted_peak_date = parsed.predicted_peak_date;
    }
    tr.has_prediction = true;
    tr.is_predicted_peak_rising = Boolean(tr.is_predicted_peak_rising || parsed.is_predicted_peak_rising);
  }
}

export function normalizeGrowingTrendItem(item, { cleanTrendType, cleanInterest, includeList, excludeList }) {
  if (!item) return null;
  const term = safeString(item.term || item.keyword || item.query || item.name || '').toLowerCase();
  if (!term) return null;
  const boundedInclude = Array.isArray(includeList)
    ? (includeList.length > MAX_TREND_FILTER_TERMS ? includeList.slice(0, MAX_TREND_FILTER_TERMS) : includeList)
    : [];
  const boundedExclude = Array.isArray(excludeList)
    ? (excludeList.length > MAX_TREND_FILTER_TERMS ? excludeList.slice(0, MAX_TREND_FILTER_TERMS) : excludeList)
    : [];
  if (boundedInclude.length > 0 && !boundedInclude.some((inc) => term.includes(inc))) return null;
  if (boundedExclude.length > 0 && boundedExclude.some((exc) => term.includes(exc))) return null;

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

  const trend = {
    term, trend_type: cleanTrendType,
    l1_interest: safeString(item.interest || item.category || (cleanInterest !== 'all' ? cleanInterest : '')) || null,
    weekly_change: weeklyPct, weekly_growth_pct: weeklyPct,
    monthly_change: monthlyPct, monthly_growth_pct: monthlyPct,
    yearly_change: yearlyPct, yearly_growth_pct: yearlyPct,
    seasonality_score: seasonalityScore, search_count: safeSearchCount, vol_index: volIndex,
    exact_volume: exactVolume, counts: countsSeries, has_prediction: hasPrediction,
    predicted_90d_growth: predicted90dGrowth, predicted_peak_date: predictedPeakDate,
    is_predicted_peak_rising: Boolean(predicted90dGrowth !== null && predicted90dGrowth > 5)
  };

  const pins = [];
  const samplePins = item.sample_pins || item.pins || item.top_pins || [];
  if (Array.isArray(samplePins)) {
    for (const sp of samplePins) {
      const norm = normalizeSurfaceCandidatePin(sp, { surface: 'growing_trends', seed_query: term });
      if (norm) pins.push(norm);
    }
  }
  return { trend, pins };
}
