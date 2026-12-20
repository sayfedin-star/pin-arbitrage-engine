/**
 * src/modules/newborn/launchpad.mjs
 *
 * Trends & Zero-Query Launchpad Feed and Idea Page Intelligence (`< 500 LOC`).
 * Backed cleanly by `trends_cache`, `workspace_newborn_pins`, and `keyword_expansions`.
 */

import { invalidateWorkspaceEdgeCache } from '../../http/security-and-response.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  createShardCookiePoolSession,
  runWorkspaceAuthSession
} from '../workspaces/auth-session-guard.mjs';
import { buildPoolCookieSource } from '../workspaces/auth-session-sql.mjs';
import { loadWorkspaceCookiePool } from '../workspaces/cookie-pool.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry } from '../keywords/trends-cache.mjs';
import {
  persistTrendsExpansions,
  persistTypeaheadExpansions,
  persistInterestExpansions,
  handleExpansionPersistError
} from '../keywords/expansion-engine.mjs';
import { buildRelatedPinsStatus, getWorkspaceSettingsBundle } from '../workspaces/context.mjs';
import {
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  getNewbornSettings,
  resolveNewbornRawCookie
} from './settings.mjs';
import { sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import {
  resolveIdeaPageIntelligence,
  harvestGrowingTrendsSurface,
  harvestZeroQueryPopularSurface,
  mergeOverlappingTrendRows
} from './surface-trends.mjs';
import { sanitizeNewbornWireMetadata } from './surface-normalizers-helpers.mjs';

function sanitizeLaunchpadTrendItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  return sanitizeNewbornWireMetadata(item);
}

export { fetchNewbornCandidateAccounts } from './launchpad-accounts.mjs';

const LAUNCHPAD_TRENDS_CACHE_KIND = 'launchpad_trends';
const LAUNCHPAD_ZERO_QUERY_CACHE_KIND = 'launchpad_zero_query';
const LAUNCHPAD_TTL_SECONDS = 21600;

function buildLaunchpadBucketKey({
  country,
  trendType,
  l1Interest,
  moments = '',
  age = '',
  gender = '',
  includeTerms = '',
  excludeTerms = ''
}) {
  const norm = (v) => String(v || '').trim().toLowerCase();
  const base = `${country}:${trendType}:${l1Interest}`;
  const extras = [
    norm(moments) ? `m=${norm(moments)}` : '',
    norm(age) ? `a=${norm(age)}` : '',
    norm(gender) ? `g=${norm(gender)}` : '',
    norm(includeTerms) ? `in=${norm(includeTerms)}` : '',
    norm(excludeTerms) ? `ex=${norm(excludeTerms)}` : ''
  ].filter(Boolean);
  return extras.length > 0 ? `${base}|${extras.join('&')}` : base;
}

function resolveLaunchpadQueryParams({
  country = null, trendType = 'growing', l1Interest = 'all',
  moments = '', age = '', gender = '', includeTerms = '', excludeTerms = '', limit = 50
}, settings) {
  const resolvedCountry = /^[A-Z]{2}$/.test(String(country || '').toUpperCase())
    ? String(country).toUpperCase()
    : (settings.discovery?.country || 'US');
  const resolvedType = SUPPORTED_TREND_TYPES.includes(String(trendType || '').toLowerCase())
    ? String(trendType).toLowerCase()
    : 'growing';
  const resolvedInterest = String(l1Interest || settings.discovery?.default_l1_interest || 'all').toLowerCase();
  const resolvedLimit = Math.max(5, Math.min(100, Number(limit) || 50));
  const filters = {
    moments: String(moments || '').trim(),
    age: String(age || '').trim(),
    gender: String(gender || '').trim(),
    include_terms: String(includeTerms || '').trim(),
    exclude_terms: String(excludeTerms || '').trim()
  };
  const bucketKey = buildLaunchpadBucketKey({
    country: resolvedCountry, trendType: resolvedType, l1Interest: resolvedInterest,
    moments, age, gender, includeTerms, excludeTerms
  });
  return { resolvedCountry, resolvedType, resolvedInterest, resolvedLimit, filters, bucketKey };
}

/**
 * Pure read-only Trends & Zero-Query Launchpad feed (`GET /api/newborn/launchpad`).
 * Reads from `trends_cache` + `workspace_newborn_pins`. Safe even when `sql` is null / offline.
 */
export async function getNewbornLaunchpadFeed(sql, options = {}) {
  const wid = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0 ? Number(options.workspaceId) : 1;
  const bundle = await getWorkspaceSettingsBundle(sql, wid, { includeNewborn: true });
  const settings = await getNewbornSettings(sql, { workspaceId: wid, preloadedRow: bundle.newbornSettings });
  const { resolvedCountry, resolvedType, resolvedInterest, resolvedLimit, filters, bucketKey } = resolveLaunchpadQueryParams(options, settings);

  let bucket = null;
  let zeroQueryPayload = null;
  let recentSeeds = [];
  let wsSettings = null;

  if (sql && typeof sql === 'function') {
    const [trendsEntry, zqEntry, seedRows] = await Promise.all([
      getTrendsCacheEntry(sql, { cacheKind: LAUNCHPAD_TRENDS_CACHE_KIND, country: resolvedCountry, filterKey: `ws:${wid}|${bucketKey}` }),
      getTrendsCacheEntry(sql, { cacheKind: LAUNCHPAD_ZERO_QUERY_CACHE_KIND, country: resolvedCountry, filterKey: `ws:${wid}` }),
      sql`
        SELECT seed_query, COUNT(*)::int AS pin_count, MAX(golden_score)::double precision AS max_score
        FROM workspace_newborn_pins
        WHERE workspace_id = ${wid}
          AND seed_query IS NOT NULL
          AND seed_query <> ''
          AND stage <> 'discarded'
        GROUP BY seed_query
        ORDER BY max_score DESC NULLS LAST, pin_count DESC
        LIMIT 16;
      `
    ]);

    if (trendsEntry.hit && trendsEntry.payload) bucket = trendsEntry.payload;
    if (zqEntry.hit && zqEntry.payload) zeroQueryPayload = zqEntry.payload;
    wsSettings = bundle.wsSettings;
    recentSeeds = (seedRows || []).map((r) => ({
      term: r.seed_query,
      pin_count: Number(r.pin_count || 0),
      max_golden_score: Number(r.max_score || 0)
    }));
  }

  const rawTrends = Array.isArray(bucket?.trends) ? bucket.trends : [];
  const fetchedLimit = Number(bucket?.fetched_limit || 0);

  return {
    country: resolvedCountry, trend_type: resolvedType, l1_interest: resolvedInterest, limit: resolvedLimit,
    cached_total: rawTrends.length,
    cache_insufficient: !bucket || (fetchedLimit < resolvedLimit && rawTrends.length < resolvedLimit),
    filters,
    trends: rawTrends.slice(0, resolvedLimit).map(sanitizeLaunchpadTrendItem),
    popular_terms: Array.isArray(zeroQueryPayload?.popular_terms) ? zeroQueryPayload.popular_terms : [],
    ideas_for_you_terms: Array.isArray(zeroQueryPayload?.ideas_for_you_terms) ? zeroQueryPayload.ideas_for_you_terms : [],
    zero_query_used_guest_fallback: Boolean(zeroQueryPayload?.used_guest_fallback),
    recent_seeds: recentSeeds,
    l1_interests_catalog: OFFICIAL_L1_INTERESTS,
    supported_trend_types: SUPPORTED_TREND_TYPES,
    supported_countries: SUPPORTED_TREND_COUNTRIES,
    related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules),
    cached_at: bucket?.fetched_at || zeroQueryPayload?.fetched_at || null
  };
}

/**
 * Live Trends & Zero-Query Launchpad refresh (`POST /api/newborn/launchpad`).
 * Persists results into `trends_cache` and `keyword_expansions`.
 */
export async function refreshNewbornLaunchpadFeed(sql, options = {}) {
  const {
    workspaceId = null, folderId = null, routerOptions = {}, env = null,
    harvestTrendsFn = harvestGrowingTrendsSurface, harvestZeroQueryFn = harvestZeroQueryPopularSurface
  } = options;

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const bundle = await getWorkspaceSettingsBundle(sql, wid, {
    includeNewborn: true, includeCookieEnc: true, env: env || routerOptions.env || {}
  });
  const settings = await getNewbornSettings(sql, { workspaceId: wid, preloadedRow: bundle.newbornSettings });
  const wsSettings = sql && typeof sql === 'function' ? bundle.wsSettings : null;
  const { resolvedCountry, resolvedType, resolvedInterest, resolvedLimit, filters, bucketKey } = resolveLaunchpadQueryParams(options, settings);

  const guestOnly = wsSettings?.guest_only_discovery === true;
  const effectiveEnv = env || routerOptions.env || {};
  const resolvedCookie = guestOnly
    ? { cookieId: null, rawCookie: '', source: 'guest_only_mode' }
    : await resolveNewbornRawCookie(sql, effectiveEnv, { workspaceId: wid, resolvedCookie: bundle.resolvedCookie });
  let poolSession = null;
  if (!guestOnly && typeof sql === 'function') {
    const pool = await loadWorkspaceCookiePool(sql, wid, { env: effectiveEnv, enabledOnly: true }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    });
    if (pool && Array.isArray(pool.cookies) && pool.cookies.length > 0) {
      poolSession = createShardCookiePoolSession({ sql, workspaceId: wid, cookies: pool.cookies, shardIndex: 0 });
    }
  }
  const router = new NewbornCookieRouter({
    ...routerOptions,
    sql,
    workspaceId: wid,
    poolSession,
    cookieId: guestOnly ? null : (resolvedCookie.cookieId ?? null),
    rawCookie: guestOnly ? '' : resolvedCookie.rawCookie,
    cookieSource: guestOnly ? 'guest_only_mode' : (resolvedCookie.source || (resolvedCookie.cookieId ? buildPoolCookieSource(wid, resolvedCookie.cookieId) : ''))
  });

  const fetchLimit = 100;
  const runZeroQueryBurst = async () => {
    if (!router.canUseAuthSession || typeof sql !== 'function') {
      return harvestZeroQueryFn(router, { country: resolvedCountry });
    }
    if (router.poolSession && router.poolSession.size > 0) {
      return harvestZeroQueryFn(router, { country: resolvedCountry });
    }
    let zqOut;
    const sessionRes = await runWorkspaceAuthSession(sql, wid, async () => {
      zqOut = await harvestZeroQueryFn(router, { country: resolvedCountry });
      return { bursted: true };
    }, {
      cookieId: resolvedCookie.cookieId ?? null,
      cookieSource: resolvedCookie.source || (resolvedCookie.cookieId ? buildPoolCookieSource(wid, resolvedCookie.cookieId) : ''),
      authHooks: router._authHooks,
      authState: router._authState
    });
    if (sessionRes?.blocked) {
      const guestRouter = new NewbornCookieRouter({
        ...routerOptions,
        sql,
        workspaceId: wid,
        rawCookie: '',
        cookieSource: 'guest_guard_fallback'
      });
      return harvestZeroQueryFn(guestRouter, { country: resolvedCountry });
    }
    return zqOut;
  };
  let trendsRes;
  let zeroQueryRes;
  try {
    [trendsRes, zeroQueryRes] = await Promise.all([
      harvestTrendsFn(router, {
        sql, country: resolvedCountry, trendType: resolvedType, l1Interest: resolvedInterest, limit: fetchLimit,
        moments: filters.moments, age: filters.age, gender: filters.gender,
        includeTerms: filters.include_terms, excludeTerms: filters.exclude_terms,
        fetch90dForecast: true, skipCache: true
      }),
      runZeroQueryBurst()
    ]);
  } finally {
    await router.flushTelemetry();
  }

  const allTrends = mergeOverlappingTrendRows(Array.isArray(trendsRes.trends) ? trendsRes.trends : []);
  const popularTerms = zeroQueryRes.popular_terms || zeroQueryRes.terms || [];
  const ideasForYouTerms = zeroQueryRes.ideas_for_you_terms || [];
  const nowIso = new Date().toISOString();

  if (sql && typeof sql === 'function') {
    const trendSourceType = `trends_${resolvedType}`;
    const zqCombined = Array.from(new Set([...popularTerms, ...ideasForYouTerms]));
    await Promise.all([
      setTrendsCacheEntry(sql, {
        cacheKind: LAUNCHPAD_TRENDS_CACHE_KIND, country: resolvedCountry, filterKey: `ws:${wid}|${bucketKey}`,
        payload: { trends: allTrends, fetched_limit: fetchLimit, fetched_at: nowIso }, ttlSeconds: LAUNCHPAD_TTL_SECONDS
      }),
      setTrendsCacheEntry(sql, {
        cacheKind: LAUNCHPAD_ZERO_QUERY_CACHE_KIND, country: resolvedCountry, filterKey: `ws:${wid}`,
        payload: { popular_terms: popularTerms, ideas_for_you_terms: ideasForYouTerms, used_guest_fallback: Boolean(zeroQueryRes.used_guest_fallback), fetched_at: nowIso },
        ttlSeconds: LAUNCHPAD_TTL_SECONDS
      }),
      allTrends.length > 0
        ? persistTrendsExpansions(sql, {
            workspaceId: wid, folderId: fid,
            seedTerm: filters.include_terms || resolvedInterest || 'pinterest_trends',
            items: allTrends, sourceType: trendSourceType, country: resolvedCountry,
            l1Interest: resolvedInterest !== 'all' ? resolvedInterest : null
          }).catch(handleExpansionPersistError(trendSourceType))
        : Promise.resolve(),
      zqCombined.length > 0
        ? persistTypeaheadExpansions(sql, {
            workspaceId: wid, folderId: fid, seedTerm: `zero_query_${resolvedCountry.toLowerCase()}`,
            suggestions: zqCombined, sourceType: 'zero_query', country: resolvedCountry
          }).catch(handleExpansionPersistError('zero_query'))
        : Promise.resolve()
    ]);
  }

  await invalidateWorkspaceEdgeCache(wid, 'newborn:launchpad');

  return {
    ok: Boolean(trendsRes.ok || zeroQueryRes.ok),
    country: resolvedCountry, trend_type: resolvedType, l1_interest: resolvedInterest, limit: resolvedLimit,
    cached_total: allTrends.length, cache_insufficient: false, filters,
    trends: allTrends.slice(0, resolvedLimit).map(sanitizeLaunchpadTrendItem),
    popular_terms: popularTerms, ideas_for_you_terms: ideasForYouTerms,
    zero_query_used_guest_fallback: Boolean(zeroQueryRes.used_guest_fallback),
    related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules),
    router_telemetry: router.getRedactedTelemetry(), cached_at: nowIso
  };
}

/**
 * Resolves Official Pinterest `Idea Page` Intelligence (`GET /api/newborn/idea-intelligence`)
 * with uncapped `related_interests` & `ideas_pivots` and persists expansions to `keyword_expansions`
 * when `sql` is provided.
 */
export async function getNewbornIdeaPageIntelligence(term, {
  country = 'US',
  routerOptions = {},
  env = null,
  sql = null,
  workspaceId = 1,
  folderId = null
} = {}) {
  const cleanTerm = String(term || '').trim();
  const isOversizedOrInvalid = Boolean(
    cleanTerm.length > 120 ||
    /https?:\/\//i.test(cleanTerm) ||
    /[\r\n]/.test(cleanTerm) ||
    cleanTerm.split(/\s+/).filter(Boolean).length > 12
  );
  if (!cleanTerm || cleanTerm.length < 2 || isOversizedOrInvalid) {
    return {
      ok: true,
      found: false,
      ...(isOversizedOrInvalid ? { skipped_reason: 'query_too_long_or_not_keyword' } : {}),
      term: cleanTerm.slice(0, 120),
      idea_url: null,
      internal_search_count: 0,
      formatted_volume: '0',
      weekly_change: null,
      monthly_change: null,
      yearly_change: null,
      seo_breadcrumbs: [],
      related_interests: [],
      ideas_pivots: []
    };
  }

  const fetchImpl = routerOptions.fetchImpl || (typeof env?.NEWBORN_FETCH_IMPL === 'function' ? env.NEWBORN_FETCH_IMPL : undefined);
  const router = new NewbornCookieRouter({
    rawCookie: '',
    sql,
    workspaceId,
    ...routerOptions,
    ...(fetchImpl ? { fetchImpl } : {})
  });

  const info = await resolveIdeaPageIntelligence(cleanTerm, { router, country });
  if (sql && typeof sql === 'function' && info?.found) {
    await persistInterestExpansions(sql, {
      workspaceId,
      folderId,
      seedTerm: cleanTerm,
      relatedInterests: info.related_interests || [],
      ideasPivots: info.ideas_pivots || [],
      country
    }).catch(handleExpansionPersistError('idea_page'));
  }
  return sanitizeWireMetadata({
    ok: true,
    ...info
  }, { parseJson: false });
}
