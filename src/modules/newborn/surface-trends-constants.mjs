/**
 * src/modules/newborn/surface-trends-constants.mjs
 *
 * Pinterest Trends Preset Codes, L1 Interest ID Map & Latest Available Date Resolver (`< 500 LOC`).
 */

import { safeString } from '../../core/pinterest/pins.mjs';

let cachedTrendsLatestDate = { value: null, expiresAt: 0 };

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
