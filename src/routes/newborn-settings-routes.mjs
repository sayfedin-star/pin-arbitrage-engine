/**
 * src/routes/newborn-settings-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Trends Launchpad (`GET / POST /api/newborn/launchpad`).
 * Discovery settings are unified into canonical `GET / PATCH /api/workspaces/settings`.
 */

import { normalizeTrendCountry } from '../modules/keywords/trends-service.mjs';
import {
  getNewbornLaunchpadFeed,
  refreshNewbornLaunchpadFeed
} from '../modules/newborn/launchpad.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  checkPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import {
  validateNewbornQueryOwnership,
  resolveNewbornFolderInput,
  sendDirectModeCircuitBreaker,
  handleNewbornRouteError
} from './newborn-helpers.mjs';

export async function newbornSettingsRoutesPlugin(app) {
  // 1A. GET /api/newborn/launchpad (pure read from trends_cache + workspace_newborn_pins)
  app.get('/api/newborn/launchpad', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const ownership = await validateNewbornQueryOwnership(sql, searchParams, workspaceId);
    if (!ownership.ok) {
      return jsonResponse({
        success: false,
        error: ownership.error,
        message: ownership.message
      }, ownership.status, -1);
    }

    const rawCountry = searchParams.get('country');
    const country = rawCountry ? normalizeTrendCountry(rawCountry, { defaultCountry: null }) : null;
    if (rawCountry && !country) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).'
      }, 400, -1);
    }

    const trendType = searchParams.get('trend_type') || searchParams.get('type') || 'growing';
    const l1Interest = searchParams.get('l1_interest') || searchParams.get('interest') || 'all';
    const moments = searchParams.get('moments') || '';
    const age = searchParams.get('age') || '';
    const gender = searchParams.get('gender') || '';
    const includeTerms = searchParams.get('include_terms') || searchParams.get('includeTerms') || '';
    const excludeTerms = searchParams.get('exclude_terms') || searchParams.get('excludeTerms') || '';
    const limit = clampLimit(searchParams.get('limit'), 50, 100);

    const cacheKey = buildCanonicalCacheKey(`ws:${workspaceId}:newborn:launchpad`, searchParams);
    const feed = await getCachedOrFetch(
      cacheKey,
      () => getNewbornLaunchpadFeed(sql, {
        country,
        trendType,
        l1Interest,
        moments,
        age,
        gender,
        includeTerms,
        excludeTerms,
        limit,
        workspaceId
      }),
      15_000
    );
    return jsonResponse({ success: true, ...feed }, 200, 15);
  });

  // 1B. POST /api/newborn/launchpad (live refresh against trends.pinterest.com — isolated 'trends' breaker)
  app.post('/api/newborn/launchpad', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const folderRow = await resolveNewbornFolderInput(sql, body, null, workspaceId);
      const folderId = folderRow ? folderRow.id : null;
      const rawBodyCountry = body?.country;
      const hasBodyCountry = rawBodyCountry !== undefined && rawBodyCountry !== null && rawBodyCountry !== '';
      const launchpadCountry = hasBodyCountry ? normalizeTrendCountry(rawBodyCountry, { defaultCountry: null }) : null;
      if (hasBodyCountry && !launchpadCountry) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).'
        }, 400, -1);
      }
      const strOr = (v, fb = '') => (typeof v === 'string' ? v : fb);
      const cb = await checkPinterestCircuitBreaker(env, 'trends');
      if (cb?.active) return sendDirectModeCircuitBreaker(cb, reply);
      const result = await refreshNewbornLaunchpadFeed(sql, {
        country: launchpadCountry,
        trendType: strOr(body?.trend_type ?? body?.type, 'growing') || 'growing',
        l1Interest: strOr(body?.l1_interest ?? body?.interest, 'all') || 'all',
        moments: strOr(body?.moments, ''),
        age: strOr(body?.age, ''),
        gender: strOr(body?.gender, ''),
        includeTerms: strOr(body?.include_terms ?? body?.includeTerms, ''),
        excludeTerms: strOr(body?.exclude_terms ?? body?.excludeTerms, ''),
        limit: Math.max(5, Math.min(100, ((typeof body?.limit === 'number' || typeof body?.limit === 'string') && Number(body.limit)) || 50)),
        workspaceId,
        folderId,
        routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
        env
      });
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return await handleNewbornRouteError(err, env);
    }
  });
}
