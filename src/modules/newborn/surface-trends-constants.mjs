/**
 * src/modules/newborn/surface-trends-constants.mjs
 *
 * Pinterest Trends Preset Codes, L1 Interest ID Map & Latest Available Date Resolver (`< 500 LOC`).
 */

import { safeString } from '../../core/pinterest/pins.mjs';
import { ZERO_BASELINE_GROWTH_SENTINEL } from '../../core/pinterest/trends-client.mjs';

let cachedTrendsLatestDate = { value: null, expiresAt: 0 };

const TREND_FEED_TYPE_RANK = Object.freeze({ growing: 4, seasonal: 3, monthly: 2, yearly: 1 });

function pickPreferredGrowth(currentVal, incomingVal, currentLive, incomingLive) {
  const curOk = currentVal !== null && currentVal !== undefined && Number.isFinite(Number(currentVal));
  const incOk = incomingVal !== null && incomingVal !== undefined && Number.isFinite(Number(incomingVal));
  if (!curOk && !incOk) return null;
  if (!curOk) return Math.round(Number(incomingVal));
  if (!incOk) return Math.round(Number(currentVal));
  const curN = Math.round(Number(currentVal));
  const incN = Math.round(Number(incomingVal));
  if (currentLive && !incomingLive) return curN;
  if (incomingLive && !currentLive) return incN;
  return Math.max(curN, incN);
}

/**
 * Deterministically merges overlapping Pinterest Trends rows so live/higher-priority
 * high-velocity breakouts are never overwritten by stale cached rows.
 */
export function mergeOverlappingTrendRows(rows = []) {
  const byTerm = new Map();
  for (const raw of (Array.isArray(rows) ? rows : [])) {
    if (!raw || typeof raw !== 'object') continue;
    const term = safeString(raw.term || raw.keyword || '').trim().toLowerCase();
    if (!term) continue;
    const incLive = raw.from_cache !== true;
    const incTypeRank = TREND_FEED_TYPE_RANK[String(raw.trend_type || '').toLowerCase()] || 0;
    const existing = byTerm.get(term);
    if (!existing) {
      byTerm.set(term, { ...raw, term, _live: incLive, _typeRank: incTypeRank });
      continue;
    }
    const curLive = existing._live === true;
    const preferInc = (incLive && !curLive) || (incLive === curLive && incTypeRank > existing._typeRank);
    const weekly = pickPreferredGrowth(existing.weekly_change, raw.weekly_change, curLive, incLive);
    const monthly = pickPreferredGrowth(existing.monthly_change, raw.monthly_change, curLive, incLive);
    const yearly = pickPreferredGrowth(existing.yearly_change, raw.yearly_change, curLive, incLive);
    const curCounts = Array.isArray(existing.counts) ? existing.counts : null;
    const incCounts = Array.isArray(raw.counts) ? raw.counts : null;
    const counts = (incLive && !curLive && incCounts && incCounts.length >= 2)
      ? incCounts
      : (curCounts && curCounts.length >= (incCounts?.length || 0) ? curCounts : (incCounts || curCounts));
    const predGrowth = pickPreferredGrowth(existing.predicted_90d_growth, raw.predicted_90d_growth, curLive, incLive);
    byTerm.set(term, {
      ...existing,
      ...(preferInc ? { trend_type: raw.trend_type || existing.trend_type } : {}),
      l1_interest: preferInc ? (raw.l1_interest || existing.l1_interest || null) : (existing.l1_interest || raw.l1_interest || null),
      weekly_change: weekly, weekly_growth_pct: weekly,
      monthly_change: monthly, monthly_growth_pct: monthly,
      yearly_change: yearly, yearly_growth_pct: yearly,
      seasonality_score: existing.seasonality_score ?? raw.seasonality_score ?? null,
      search_count: Math.max(Number(existing.search_count || 0), Number(raw.search_count || 0)) || existing.search_count || raw.search_count || null,
      vol_index: preferInc ? (raw.vol_index ?? existing.vol_index ?? null) : (existing.vol_index ?? raw.vol_index ?? null),
      exact_volume: Math.max(Number(existing.exact_volume || 0), Number(raw.exact_volume || 0)) || existing.exact_volume || raw.exact_volume || null,
      counts,
      has_prediction: Boolean(existing.has_prediction || raw.has_prediction || predGrowth !== null),
      predicted_90d_growth: predGrowth !== null ? Math.min(ZERO_BASELINE_GROWTH_SENTINEL * 10, predGrowth) : null,
      predicted_peak_date: preferInc ? (raw.predicted_peak_date || existing.predicted_peak_date || null) : (existing.predicted_peak_date || raw.predicted_peak_date || null),
      is_predicted_peak_rising: Boolean(existing.is_predicted_peak_rising || raw.is_predicted_peak_rising || (predGrowth !== null && predGrowth > 5)),
      from_cache: !(curLive || incLive),
      _live: curLive || incLive,
      _typeRank: Math.max(existing._typeRank, incTypeRank)
    });
  }
  return Array.from(byTerm.values()).map(({ _live, _typeRank, ...row }) => row);
}

export const TRENDS_PRESET_CODES = Object.freeze({
  monthly: '1',
  yearly: '2',
  growing: '3',
  seasonal: '4'
});

const TRENDS_L1_INTEREST_IDS = Object.freeze({
  animals: '925056443165',
  architecture: '918105274631',
  art: '961238559656',
  beauty: '935541271955',
  design: '902065567321',
  'diy-and-crafts': '934876475639',
  diy_and_crafts: '934876475639',
  diyandcrafts: '934876475639',
  education: '922134410098',
  electronics: '960887632144',
  entertainment: '953061268473',
  'event-planning': '941870572865',
  event_planning: '941870572865',
  eventplanning: '941870572865',
  finance: '913207199297',
  'food-and-drink': '918530398158',
  'food-and-drinks': '918530398158',
  food_and_drink: '918530398158',
  food_and_drinks: '918530398158',
  foodanddrink: '918530398158',
  gardening: '909983286710',
  'lawn-and-garden': '909983286710',
  lawn_and_garden: '909983286710',
  lawnandgarden: '909983286710',
  health: '898620064290',
  'home-decor': '935249274030',
  home_decor: '935249274030',
  homedecor: '935249274030',
  'mens-fashion': '924581335376',
  mens_fashion: '924581335376',
  parenting: '920236059316',
  quotes: '948192800438',
  sport: '919812032692',
  sports: '919812032692',
  travel: '908182459161',
  vehicles: '918093243960',
  wedding: '903260720461',
  weddings: '903260720461',
  fashion: '948967005229',
  'womens-fashion': '948967005229',
  womens_fashion: '948967005229'
});

export function resolveTrendsL1InterestId(rawInterest) {
  const clean = String(rawInterest || '').trim().toLowerCase();
  if (!clean || clean === 'all') return null;
  if (/^\d{6,20}$/.test(clean)) return clean;
  return TRENDS_L1_INTEREST_IDS[clean] || null;
}

export async function resolveTrendsLatestAvailableDate(router, nowMs = Date.now()) {
  const isCustomMockFetch = Boolean(router && typeof router.fetchImpl === 'function' && router.fetchImpl !== globalThis.fetch);
  if (!isCustomMockFetch && cachedTrendsLatestDate.value && cachedTrendsLatestDate.expiresAt > nowMs) {
    return cachedTrendsLatestDate.value;
  }

  const fallbackDate = new Date(nowMs - 3 * 86_400_000).toISOString().slice(0, 10);
  try {
    const res = await router.requestJson('https://trends.pinterest.com/latest_available_date/', {
      endpointKey: 'trends_api',
      referer: 'https://trends.pinterest.com/',
      extraHeaders: { 'x-new-site': 'true' }
    });
    if (res.ok && res.data) {
      const raw = typeof res.data === 'string'
        ? res.data.trim()
        : safeString(res.data.date || res.data.latest_available_date || res.data.endDate || '');
      const cleanDate = raw.replace(/[^0-9-]/g, '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
        if (!isCustomMockFetch) {
          cachedTrendsLatestDate = { value: cleanDate, expiresAt: nowMs + 30 * 60_000 };
        }
        return cleanDate;
      }
    }
  } catch (_) {}

  return fallbackDate;
}

export function buildTrendsFilterCacheKey({ trendType, l1Interest, includeList, excludeList, age, gender, moments }) {
  const parts = [
    `t=${trendType}`,
    `l1=${l1Interest || 'all'}`,
    includeList.length > 0 ? `in=${includeList.slice().sort().join(',')}` : '',
    excludeList.length > 0 ? `ex=${excludeList.slice().sort().join(',')}` : '',
    age ? `age=${String(age).trim().toLowerCase()}` : '',
    gender ? `g=${String(gender).trim().toLowerCase()}` : '',
    moments ? `m=${String(moments).trim().toLowerCase()}` : ''
  ].filter(Boolean);
  return parts.join('|').slice(0, 255);
}
