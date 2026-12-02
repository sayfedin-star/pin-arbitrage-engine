/**
 * src/routes/newborn-settings-routes.mjs
 *
 * Native Fastify Route Plugin for Newborn Settings, Rule Profiles & Launchpad:
 * - GET / PUT / PATCH /api/newborn/settings
 * - POST /api/newborn/settings/reset
 * - GET / POST /api/newborn/rules
 * - GET / PUT / PATCH / DELETE /api/newborn/rules/:id
 * - GET / POST /api/newborn/launchpad
 */

import { CircuitBreakerOpenError } from '../core/pinterest/client.mjs';
import { normalizeTrendCountry } from '../modules/keywords/trends-service.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import {
  SURFACES_CATALOG,
  VALID_UPLOAD_PROVENANCE,
  OFFICIAL_L1_INTERESTS,
  SUPPORTED_TREND_TYPES,
  SUPPORTED_TREND_COUNTRIES,
  getNewbornSettings,
  updateNewbornSettings,
  patchNewbornSettings,
  resetNewbornSettings,
  evaluateAutomationSchedule,
  listNewbornRuleProfiles,
  getNewbornRuleProfile,
  createNewbornRuleProfile,
  updateNewbornRuleProfile,
  deleteNewbornRuleProfile,
  resolveEffectiveNewbornSettings,
  getNewbornCookieStatus
} from '../modules/newborn/settings.mjs';
import {
  getNewbornLaunchpadFeed,
  refreshNewbornLaunchpadFeed
} from '../modules/newborn/launchpad.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  tripPinterestCircuitBreaker,
  redactSecrets
} from '../http/security-and-response.mjs';
import { validateNewbornQueryOwnership } from './newborn-helpers.mjs';

export async function newbornSettingsRoutesPlugin(app) {
  // 1. GET /api/newborn/settings — strictly no-store
  app.get('/api/newborn/settings', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const [settings, cookieStatus, profiles] = await Promise.all([
      getNewbornSettings(sql, { workspaceId }),
      getNewbornCookieStatus(sql, env, { workspaceId }),
      sql ? listNewbornRuleProfiles(sql, { includeInactive: true, workspaceId }).catch(() => []) : Promise.resolve([])
    ]);
    const schedule = evaluateAutomationSchedule(settings);
    return jsonResponse({
      success: true,
      settings,
      schedule,
      cookie_status: cookieStatus,
      surfaces_catalog: SURFACES_CATALOG,
      valid_upload_provenance: VALID_UPLOAD_PROVENANCE,
      l1_interests_catalog: OFFICIAL_L1_INTERESTS,
      supported_trend_types: SUPPORTED_TREND_TYPES,
      supported_countries: SUPPORTED_TREND_COUNTRIES,
      profiles
    }, 200, -1);
  });

  // 1B. PUT / PATCH /api/newborn/settings
  async function handleSettingsUpdate(request) {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json();
    const rawPayload = (body && typeof body === 'object' && body.settings && typeof body.settings === 'object')
      ? body.settings
      : (body || {});

    const settings = request.method.toUpperCase() === 'PUT'
      ? await updateNewbornSettings(sql, rawPayload, { workspaceId })
      : await patchNewbornSettings(sql, rawPayload, { workspaceId });
    const schedule = evaluateAutomationSchedule(settings);
    await invalidateEdgeCache('newborn');

    return jsonResponse({
      success: true,
      settings,
      schedule
    }, 200, -1);
  }
  app.put('/api/newborn/settings', handleSettingsUpdate);
  app.patch('/api/newborn/settings', handleSettingsUpdate);

  // 1C. POST /api/newborn/settings/reset
  app.post('/api/newborn/settings/reset', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const settings = await resetNewbornSettings(sql, { workspaceId });
    const schedule = evaluateAutomationSchedule(settings);
    await invalidateEdgeCache('newborn');
    return jsonResponse({
      success: true,
      settings,
      schedule
    }, 200, -1);
  });

  // 2. GET /api/newborn/rules
  app.get('/api/newborn/rules', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const includeInactive = searchParams.get('include_inactive') === 'true';
    const folderId = searchParams.get('folder_id') || null;
    if (folderId !== null && String(folderId).trim() !== '') {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    }
    const profiles = await listNewbornRuleProfiles(sql, { includeInactive, folderId, workspaceId });
    return jsonResponse({ success: true, profiles }, 200, -1);
  });

  // 2B. POST /api/newborn/rules
  app.post('/api/newborn/rules', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json();
    if (!body?.name || !String(body.name).trim()) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Rule profile "name" is required.'
      }, 400, -1);
    }
    if (body?.folder_id !== undefined && body?.folder_id !== null && String(body.folder_id).trim() !== '') {
      await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
    }
    const profile = await createNewbornRuleProfile(sql, body, { workspaceId });
    await invalidateEdgeCache('newborn');
    return jsonResponse({ success: true, profile }, 201, -1);
  });

  // 2C. GET /api/newborn/rules/:id
  app.get('/api/newborn/rules/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const idOrSlug = String(request.params?.id ?? '');
    const profile = await getNewbornRuleProfile(sql, idOrSlug, { workspaceId });
    if (!profile) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Rule profile "${idOrSlug}" not found.`
      }, 404, -1);
    }
    const { settings: effectiveSettings } = await resolveEffectiveNewbornSettings(sql, { profileId: profile.id, workspaceId });
    return jsonResponse({
      success: true,
      profile,
      effective_settings: effectiveSettings
    }, 200, -1);
  });

  // 2D. PUT / PATCH /api/newborn/rules/:id
  async function handleRuleUpdate(request) {
    const { sql, workspaceId } = request.paeApi;
    const idOrSlug = String(request.params?.id ?? '');
    const body = await request.json();
    if (body?.folder_id !== undefined && body?.folder_id !== null && String(body.folder_id).trim() !== '') {
      await assertFolderInWorkspace(sql, body.folder_id, workspaceId);
    }
    const updated = await updateNewbornRuleProfile(sql, idOrSlug, body || {}, { workspaceId });
    if (!updated) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Rule profile "${idOrSlug}" not found.`
      }, 404, -1);
    }
    await invalidateEdgeCache('newborn');
    return jsonResponse({ success: true, profile: updated }, 200, -1);
  }
  app.put('/api/newborn/rules/:id', handleRuleUpdate);
  app.patch('/api/newborn/rules/:id', handleRuleUpdate);

  // 2E. DELETE /api/newborn/rules/:id
  app.delete('/api/newborn/rules/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const idOrSlug = String(request.params?.id ?? '');
    const delRes = await deleteNewbornRuleProfile(sql, idOrSlug, { workspaceId });
    if (!delRes.deleted) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Rule profile "${idOrSlug}" not found.`
      }, 404, -1);
    }
    await invalidateEdgeCache('newborn');
    return jsonResponse({ success: true, ...delRes }, 200, -1);
  });

  // 3A. GET /api/newborn/launchpad (pure read)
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
    return jsonResponse({ success: true, ...feed }, 200, -1);
  });

  // 3B. POST /api/newborn/launchpad (live refresh)
  app.post('/api/newborn/launchpad', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    try {
      const rawBodyCountry = body?.country;
      const launchpadCountry = rawBodyCountry ? normalizeTrendCountry(rawBodyCountry, { defaultCountry: null }) : null;
      if (rawBodyCountry && !launchpadCountry) {
        return jsonResponse({
          success: false,
          error: 'BAD_REQUEST',
          message: 'Invalid country code. Must be a 2-letter ISO-3166 alpha-2 code (e.g. US).'
        }, 400, -1);
      }
      const result = await refreshNewbornLaunchpadFeed(sql, {
        country: launchpadCountry,
        trendType: body?.trend_type || body?.type || 'growing',
        l1Interest: body?.l1_interest || body?.interest || 'all',
        moments: body?.moments || '',
        age: body?.age || '',
        gender: body?.gender || '',
        includeTerms: body?.include_terms ?? body?.includeTerms ?? '',
        excludeTerms: body?.exclude_terms ?? body?.excludeTerms ?? '',
        limit: Math.max(5, Math.min(100, Number(body?.limit) || 50)),
        workspaceId,
        routerOptions: { env, ...(typeof env?.NEWBORN_FETCH_IMPL === 'function' ? { fetchImpl: env.NEWBORN_FETCH_IMPL } : {}) },
        env
      });
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      if (err?.status >= 400 && err?.status < 500) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 404 ? 'NOT_FOUND' : 'REQUEST_ERROR'),
          message: redactSecrets(err.message || 'Request error.')
        }, err.status, -1);
      }
      if (err?.status === 503 || err?.code === 'QUEUE_SATURATED') {
        return jsonResponse({
          success: false,
          error: err.code || 'SERVICE_UNAVAILABLE',
          message: redactSecrets(err.message || 'Newborn queue is busy. Please retry shortly.')
        }, 503, -1);
      }
      if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
        await tripPinterestCircuitBreaker(env, 'Newborn CircuitBreakerOpenError', 300).catch(() => {});
        return jsonResponse({
          success: false,
          error: 'PINTEREST_RATE_LIMITED',
          message: redactSecrets(err.message || 'Pinterest rate-limit circuit breaker is open.')
        }, 429, -1);
      }
      throw err;
    }
  });
}
