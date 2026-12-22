/**
 * src/core/pinterest/trends-metrics.mjs
 *
 * Layer-2 Pure Pinterest Trends `/metrics/` & `/latest_available_date/` SSOT (`<= 310 NL`).
 * ZERO `src/modules/*` or `src/db/*` imports.
 * - Canonical `/metrics/` URL (`end_date`, `days=365`, `aggregation=2`,
 *   `normalize_against_group=false`, `predicted_days=84` for `US` ONLY).
 * - Live Array + Object normalizer, `counts[]` splitter (`predictedUpperBoundNormalizedCount !== null`),
 *   `growth_rates * 100` backfill, canonical `90D PEAK = (maxPred - lastHist) / lastHist` + `peakDate`,
 *   negative-cache sentinel `{ metrics_checked: true, has_prediction: false }`, and strict error propagation.
 */

import { Semaphore } from '../../utils.mjs';
import { cancelResponseBody, readBoundedResponseJson, readBoundedResponseText } from '../../lib/bounded-response.mjs';
import { pinterestFetch } from './client.mjs';
import { enforceCookieZoneHeaders } from './client-transport.mjs';
import {
  buildTrendsApiHeaders,
  computeTrendsCurveChanges,
  normalizeTrendCountry,
  parseTrendsGrowthPct
} from './trends-client.mjs';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LATEST_DATE_CACHE_TTL_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
const MAX_FINITE_GROWTH = 999_999_999;

let cachedLatestAvailableDate = { value: null, expiresAt: 0 };

const normalizeTermKey = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const toIsoDateOnly = (raw) => (/^\d{4}-\d{2}-\d{2}/.test(String(raw ?? '').trim()) ? String(raw).trim().slice(0, 10) : null);
const computeFallbackTrendsDate = (nowMs = Date.now()) => new Date(nowMs - 3 * DAY_MS).toISOString().slice(0, 10);

function createTrendsMetricsError(message, { status = 0, code = 'TRENDS_METRICS_ERROR', retryAfter = null, cause = null } = {}) {
  const err = new Error(message || 'Pinterest Trends request failed');
  err.status = Number(status) || 0;
  err.httpStatus = err.status;
  err.code = code;
  if (retryAfter !== null && retryAfter !== undefined) err.retryAfter = retryAfter;
  if (cause) err.cause = cause;
  return err;
}

function isPredictedCountPoint(pt) {
  if (!pt || typeof pt !== 'object') return false;
  return Boolean(
    (pt.predictedUpperBoundNormalizedCount !== undefined && pt.predictedUpperBoundNormalizedCount !== null) ||
    (pt.predicted_upper_bound_normalized_count !== undefined && pt.predicted_upper_bound_normalized_count !== null) ||
    (pt.predictedLowerBoundNormalizedCount !== undefined && pt.predictedLowerBoundNormalizedCount !== null) ||
    (pt.predicted_lower_bound_normalized_count !== undefined && pt.predicted_lower_bound_normalized_count !== null) ||
    pt.isPredicted === true || pt.is_predicted === true
  );
}

function readPointValue(pt) {
  const raw = (pt && typeof pt === 'object')
    ? (pt.normalizedCount ?? pt.normalized_count ?? pt.predictedNormalizedCount ?? pt.predicted_normalized_count ?? pt.value ?? pt.count ?? NaN)
    : pt;
  if (raw === null || raw === undefined || raw === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function readPointDate(pt) {
  return (pt && typeof pt === 'object') ? toIsoDateOnly(pt.date ?? pt.ds ?? pt.week ?? pt.timestamp) : null;
}

function parseExactVolume(entry) {
  const raw = entry?.exact_volume ?? entry?.exactVolume ?? entry?.internal_search_count ?? entry?.volume ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function collectSeriesPoints(rawSeries, { splitPredicted = false, historicalOut, predictedOut }) {
  if (Array.isArray(rawSeries)) {
    for (const pt of rawSeries) {
      const value = readPointValue(pt);
      if (!Number.isFinite(value)) continue;
      const point = { value, date: readPointDate(pt) };
      if (splitPredicted && isPredictedCountPoint(pt)) predictedOut.push(point);
      else (splitPredicted ? historicalOut : predictedOut).push(point);
    }
  } else if (rawSeries && typeof rawSeries === 'object') {
    const target = splitPredicted ? historicalOut : predictedOut;
    for (const k of Object.keys(rawSeries).sort()) {
      const value = readPointValue(rawSeries[k]);
      if (Number.isFinite(value)) target.push({ value, date: toIsoDateOnly(k) });
    }
  }
}

async function requestTrendsJsonStrict(url, { router = null, fetchImpl = undefined, signal = null, timeoutMs = 8000, allowPlainTextDate = false } = {}) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : createTrendsMetricsError('Pinterest Trends request aborted', { code: 'ABORT_ERR' });
  }
  if (router && typeof router.requestJson === 'function') {
    const res = await router.requestJson(url, {
      endpointKey: 'trends_api', zone: 'ZERO_COOKIE', referer: 'https://trends.pinterest.com/',
      extraHeaders: { 'x-new-site': 'true' }, ...(signal ? { signal } : {})
    });
    if (!res?.ok) {
      const status = Number(res?.status || 0);
      const errText = String(res?.error || `Pinterest Trends HTTP ${status || 'error'}`);
      const isCb = Boolean(res?.circuitBreakerOpen || errText.toLowerCase().includes('circuit'));
      const code = isCb ? 'CIRCUIT_BREAKER_OPEN' : (status === 429 ? 'HTTP_429_RATE_LIMIT' : 'TRENDS_HTTP_ERROR');
      throw createTrendsMetricsError(errText, { status, code, retryAfter: res?.retryAfter ?? null });
    }
    return res.data;
  }

  const fn = typeof fetchImpl === 'function' ? fetchImpl : pinterestFetch;
  const baseHeaders = buildTrendsApiHeaders();
  const headers = fn === pinterestFetch
    ? baseHeaders
    : enforceCookieZoneHeaders(baseHeaders, { zone: 'ZERO_COOKIE', url, method: 'GET' });
  const res = await fn(url, {
    zone: 'ZERO_COOKIE', headers, ...(signal ? { signal } : {}), ...(fn === pinterestFetch ? { timeoutMs } : {})
  });
  try {
    if (!res?.ok) {
      const status = Number(res?.status || 0);
      const retryAfter = res?.headers?.get?.('retry-after') || null;
      const code = status === 429 ? 'HTTP_429_RATE_LIMIT' : 'TRENDS_HTTP_ERROR';
      throw createTrendsMetricsError(`Pinterest Trends HTTP ${status || 'error'}`, { status, code, retryAfter });
    }
    const hasReadableText = Boolean((res.body && typeof res.body.getReader === 'function') || typeof res.text === 'function');
    if (!hasReadableText) return await readBoundedResponseJson(res, 2 * 1024 * 1024);
    const rawText = await readBoundedResponseText(res, 2 * 1024 * 1024);
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch (parseErr) {
      if (allowPlainTextDate) return trimmed;
      throw createTrendsMetricsError('Invalid JSON from Pinterest Trends API', { status: Number(res.status || 502), code: 'TRENDS_INVALID_JSON', cause: parseErr });
    }
  } finally {
    await cancelResponseBody(res);
  }
}

/** Builds canonical `/metrics/` URL (`predicted_days=84` strictly for `US` ONLY). */
function buildTrendsMetricsUrl({
  terms = [], country = 'US', endDate = null, days = 365, aggregation = 2,
  normalizeAgainstGroup = false, predictedDays = 84, nowMs = Date.now()
} = {}) {
  const cleanTerms = Array.from(new Set((Array.isArray(terms) ? terms : [terms]).map(normalizeTermKey).filter(Boolean)));
  const effCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';
  const effEndDate = toIsoDateOnly(endDate) || computeFallbackTrendsDate(nowMs);
  const effDays = Math.max(7, Math.min(1825, Math.trunc(Number(days) || 365)));
  const effAgg = Math.max(1, Math.min(4, Math.trunc(Number(aggregation) || 2)));
  const parts = [
    `terms=${encodeURIComponent(cleanTerms.join(','))}`,
    `country=${encodeURIComponent(effCountry)}`,
    `end_date=${encodeURIComponent(effEndDate)}`,
    `days=${effDays}`,
    `aggregation=${effAgg}`,
    `normalize_against_group=${normalizeAgainstGroup === true ? 'true' : 'false'}`
  ];
  const predNum = Math.trunc(Number(predictedDays));
  if (effCountry === 'US' && Number.isFinite(predNum) && predNum > 0) parts.push(`predicted_days=${Math.min(90, predNum)}`);
  return `https://trends.pinterest.com/metrics/?${parts.join('&')}`;
}

/** Fetches `/latest_available_date/` (30m live cache). NEVER swallows transport/HTTP/CB errors. */
export async function resolveLatestAvailableTrendsDate({
  router = null, fetchImpl = undefined, signal = null, timeoutMs = 7000, nowMs = Date.now(), forceRefresh = false
} = {}) {
  const isCustomTransport = Boolean(
    forceRefresh || fetchImpl || (router && (router._explicitFetchImpl || router.fetchImpl || router.constructor?.name !== 'NewbornCookieRouter'))
  );
  if (!isCustomTransport && cachedLatestAvailableDate.value && cachedLatestAvailableDate.expiresAt > nowMs) {
    return cachedLatestAvailableDate.value;
  }
  const data = await requestTrendsJsonStrict('https://trends.pinterest.com/latest_available_date/', {
    router, fetchImpl, signal, timeoutMs, allowPlainTextDate: true
  });
  const raw = typeof data === 'string'
    ? data.trim()
    : String(data?.date ?? data?.latest_available_date ?? data?.endDate ?? data?.end_date ?? '').trim();
  const cleanDate = raw.replace(/[^0-9-]/g, '').slice(0, 10);
  if (ISO_DATE_RE.test(cleanDate)) {
    if (!isCustomTransport) cachedLatestAvailableDate = { value: cleanDate, expiresAt: nowMs + LATEST_DATE_CACHE_TTL_MS };
    return cleanDate;
  }
  return computeFallbackTrendsDate(nowMs);
}

/** Normalizes live JSON Array responses & legacy Object maps into `Map<lowercaseTerm, entry>`. */
function normalizeTrendsMetricsPayload(rawPayload) {
  const map = new Map();
  if (!rawPayload || typeof rawPayload !== 'object') return map;
  const inner = Array.isArray(rawPayload)
    ? rawPayload
    : (Array.isArray(rawPayload.metrics) || (rawPayload.metrics && typeof rawPayload.metrics === 'object')
      ? rawPayload.metrics
      : (Array.isArray(rawPayload.data) || (rawPayload.data && typeof rawPayload.data === 'object') ? rawPayload.data : rawPayload));
  if (Array.isArray(inner)) {
    for (const item of inner) {
      if (!item || typeof item !== 'object') continue;
      const key = normalizeTermKey(item.term ?? item.keyword ?? item.query ?? item.name);
      if (key) map.set(key, item);
    }
    return map;
  }
  if (inner && typeof inner === 'object') {
    if (typeof inner.term === 'string' && (Array.isArray(inner.counts) || inner.growth_rates || inner.predicted || inner.predicted_trends)) {
      const key = normalizeTermKey(inner.term);
      if (key) map.set(key, inner);
      return map;
    }
    for (const [rawKey, val] of Object.entries(inner)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const key = normalizeTermKey(val.term ?? rawKey);
      if (key) map.set(key, val);
      const alias = normalizeTermKey(rawKey);
      if (alias && alias !== key) map.set(alias, val);
    }
  }
  return map;
}

/** Builds canonical negative-cache sentinel `{ metrics_checked: true, has_prediction: false }`. */
export function buildNegativeMetricsSentinel(nowIso = null) {
  const out = { metrics_checked: true, has_prediction: false };
  if (typeof nowIso === 'string' && nowIso.trim()) out.last_enriched_at = nowIso.trim();
  return out;
}

/** Returns `true` iff a `trends_cache('predicted_peaks_90d')` payload or row has already been checked. */
export function isPeakMetricsChecked(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.metrics_checked === true || payload.has_prediction === true) return true;
  if (payload.predicted_90d_growth !== null && payload.predicted_90d_growth !== undefined && payload.predicted_90d_growth !== '' && Number.isFinite(Number(payload.predicted_90d_growth))) {
    return true;
  }
  return toIsoDateOnly(payload.predicted_peak_date) !== null;
}

/** Parses one `/metrics/` entry: splits `counts[]`, applies `growth_rates * 100`, computes canonical 90D PEAK. */
export function parseTrendsMetricsEntry(seriesEntry) {
  if (!seriesEntry || typeof seriesEntry !== 'object' || Array.isArray(seriesEntry)) return null;
  const historicalPoints = [];
  const predictedPoints = [];
  collectSeriesPoints(
    seriesEntry.counts ?? seriesEntry.normalized_trends ?? seriesEntry.historical ?? seriesEntry.time_series ?? seriesEntry.timeSeries ?? seriesEntry.values,
    { splitPredicted: true, historicalOut: historicalPoints, predictedOut: predictedPoints }
  );
  if (predictedPoints.length === 0) {
    collectSeriesPoints(
      seriesEntry.predicted ?? seriesEntry.predictions ?? seriesEntry.predicted_trends,
      { splitPredicted: false, historicalOut: historicalPoints, predictedOut: predictedPoints }
    );
  }

  const histNums = historicalPoints.map((p) => p.value);
  const curveChanges = histNums.length >= 2 ? computeTrendsCurveChanges(histNums) : { weekly_change: null, monthly_change: null, yearly_change: null };
  const gr = (seriesEntry.growth_rates && typeof seriesEntry.growth_rates === 'object')
    ? seriesEntry.growth_rates
    : (seriesEntry.growthRates && typeof seriesEntry.growthRates === 'object' ? seriesEntry.growthRates : null);
  const weekly_change = parseTrendsGrowthPct(gr?.week ?? gr?.weekly ?? gr?.wow ?? gr?.week_over_week ?? seriesEntry.wow_change, null) ?? curveChanges.weekly_change;
  const monthly_change = parseTrendsGrowthPct(gr?.month ?? gr?.monthly ?? gr?.mom ?? gr?.month_over_month ?? seriesEntry.mom_change, null) ?? curveChanges.monthly_change;
  const yearly_change = parseTrendsGrowthPct(gr?.year ?? gr?.yearly ?? gr?.yoy ?? gr?.year_over_year ?? seriesEntry.yoy_change, null) ?? curveChanges.yearly_change;

  let predicted_90d_growth = null;
  let predicted_peak_date = null;
  let is_predicted_peak_rising = false;
  let has_prediction = false;
  if (predictedPoints.length >= 1) {
    const trailingZero = histNums.length >= 3 && histNums[histNums.length - 1] === 0 && histNums[histNums.length - 2] > 0;
    const lastHist = histNums.length > 0
      ? (trailingZero ? histNums[histNums.length - 2] : histNums[histNums.length - 1])
      : (predictedPoints.length >= 2 ? predictedPoints[0].value : NaN);
    let maxPred = -Infinity;
    let peakDate = null;
    for (const pt of predictedPoints) {
      if (pt.value > maxPred) { maxPred = pt.value; peakDate = pt.date || peakDate; }
      else if (pt.value === maxPred && !peakDate && pt.date) peakDate = pt.date;
    }
    if (peakDate) { predicted_peak_date = peakDate; has_prediction = true; }
    if (Number.isFinite(lastHist) && lastHist > 0 && Number.isFinite(maxPred)) {
      predicted_90d_growth = Math.min(MAX_FINITE_GROWTH, Math.max(-100, Math.round(((maxPred - lastHist) / lastHist) * 1000) / 10));
      has_prediction = true;
      is_predicted_peak_rising = predicted_90d_growth > 5;
    }
  }

  if (histNums.length === 0 && weekly_change === null && monthly_change === null && yearly_change === null && !has_prediction) return null;
  const rawNorm = seriesEntry.normalizedCount ?? seriesEntry.searchCount;
  const normalized_count = rawNorm !== null && rawNorm !== undefined && rawNorm !== '' && Number.isFinite(Number(rawNorm))
    ? Math.max(0, Math.min(100, Math.round(Number(rawNorm))))
    : (histNums.length > 0 ? Math.max(0, Math.min(100, Math.round(histNums[histNums.length - 1]))) : null);
  return {
    metrics_checked: true, historical_counts: histNums.length >= 2 ? histNums : null,
    weekly_change, monthly_change, yearly_change,
    predicted_90d_growth, predicted_peak_date, is_predicted_peak_rising, has_prediction,
    normalized_count, exact_volume: parseExactVolume(seriesEntry)
  };
}

/** Fetches `/metrics/` in chunks (12 terms, conc 4). NEVER swallows transport/HTTP/CB errors. */
export async function fetchTrendsMetricsBatch(terms = [], {
  country = 'US', endDate = null, days = 365, aggregation = 2, normalizeAgainstGroup = false,
  predictedDays = 84, chunkSize = 12, concurrency = 4, router = null, fetchImpl = undefined,
  signal = null, timeoutMs = 8000, nowMs = Date.now()
} = {}) {
  const effCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';
  const uniqueTerms = Array.from(new Set((Array.isArray(terms) ? terms : [terms]).map(normalizeTermKey).filter(Boolean)));
  const results = new Map();
  if (uniqueTerms.length === 0) return { country: effCountry, endDate: toIsoDateOnly(endDate) || null, results };

  const effEndDate = toIsoDateOnly(endDate) || await resolveLatestAvailableTrendsDate({ router, fetchImpl, signal, timeoutMs, nowMs });
  const safeChunk = Math.max(1, Math.min(25, Math.trunc(Number(chunkSize) || 12)));
  const safeConc = Math.max(1, Math.min(8, Math.trunc(Number(concurrency) || 4)));
  const chunks = [];
  for (let i = 0; i < uniqueTerms.length; i += safeChunk) chunks.push(uniqueTerms.slice(i, i + safeChunk));

  const sem = new Semaphore(safeConc);
  await Promise.all(chunks.map((chunk) => sem.run(async () => {
    const url = buildTrendsMetricsUrl({ terms: chunk, country: effCountry, endDate: effEndDate, days, aggregation, normalizeAgainstGroup, predictedDays, nowMs });
    const rawData = await requestTrendsJsonStrict(url, { router, fetchImpl, signal, timeoutMs });
    const entryMap = normalizeTrendsMetricsPayload(rawData);
    for (const term of chunk) {
      const parsed = parseTrendsMetricsEntry(entryMap.get(term));
      results.set(term, parsed || {
        ...buildNegativeMetricsSentinel(),
        historical_counts: null, weekly_change: null, monthly_change: null, yearly_change: null,
        predicted_90d_growth: null, predicted_peak_date: null, is_predicted_peak_rising: false,
        normalized_count: null, exact_volume: null
      });
    }
  })));
  return { country: effCountry, endDate: effEndDate, results };
}
