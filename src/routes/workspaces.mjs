/**
 * src/routes/workspaces.mjs
 *
 * V6 Workspaces, Central Workspace Settings & Zone-A Cookie Vault Native Fastify Route Plugin
 * (`/api/workspaces`, `/api/workspaces/*`, including live `POST /api/workspaces/cookie/test`).
 */

import {
  requestContextStorage,
  redactSecrets,
  jsonResponse,
  methodNotAllowedResponse,
  resolveRuntimeEnvMode,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache, invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { normalizePinterestCookie } from '../utils.mjs';
import {
  defaultLivePinterestCookieProbe,
  persistCookieProbeHealth
} from './workspaces-cookie-probe.mjs';
import { normalizeWatchlistPinsRelatedLimit } from '../modules/workspaces/settings-helpers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_SWEEP_INTERVALS,
  VALID_NEWBORN_CADENCE_DAYS,
  VALID_TAXONOMY_REFRESH_DAYS,
  VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS,
  VALID_TAXONOMY_UNMAPPED_RETRY_DAYS,
  VALID_TAXONOMY_MIN_ANNOTATION_PINS,
  VALID_RELATED_PIN_ENGINE_MODES,
  VALID_DEFAULT_CAPSULE_MODES,
  VALID_EMPTY_ANNOTATION_RETRY_DAYS,
  parsePositiveWorkspaceId,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyDailyHarvestLimit,
  normalizeTaxonomyInteractiveSyncLimit,
  normalizeTaxonomyMinAnnotationPins,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  normalizeDefaultCapsuleMode,
  buildWorkspaceCookieHeader,
  buildRelatedPinsStatus,
  computeWorkspaceZoneRoutingMode,
  listWorkspaces,
  getWorkspaceById,
  createWorkspace,
  updateWorkspace,
  deleteWorkspace,
  getWorkspaceSettings,
  updateWorkspaceSettings,
  getWorkspaceCookieStatus,
  resolveWorkspaceRawCookie,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  resolveActivePinterestCookie
} from '../modules/workspaces/context.mjs';
import {
  API_ERROR_RESPONSES,
  WORKSPACES_LIST_200_SCHEMA,
  WORKSPACE_SETTINGS_200_SCHEMA
} from './schemas/hot-responses.mjs';

function buildWorkspaceSettingsPayload(rawSettings, numericWid) {
  const relatedPinsStatus = rawSettings?.related_pins_status || buildRelatedPinsStatus(rawSettings?.pin_graph_rules);
  const pickBool = (key, def) => (typeof rawSettings?.[key] === 'boolean' ? rawSettings[key] : def);
  const projected = {
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_taxonomy_refresh_days: normalizeTaxonomyRefreshDays(rawSettings?.default_taxonomy_refresh_days, 7),
    taxonomy_annotation_cooldown_days: normalizeTaxonomyAnnotationCooldownDays(rawSettings?.taxonomy_annotation_cooldown_days, 60),
    taxonomy_unmapped_retry_days: normalizeTaxonomyUnmappedRetryDays(rawSettings?.taxonomy_unmapped_retry_days, 30),
    taxonomy_daily_harvest_limit: normalizeTaxonomyDailyHarvestLimit(rawSettings?.taxonomy_daily_harvest_limit, 1500),
    taxonomy_interactive_sync_limit: normalizeTaxonomyInteractiveSyncLimit(rawSettings?.taxonomy_interactive_sync_limit, 5000),
    taxonomy_min_annotation_pins: normalizeTaxonomyMinAnnotationPins(rawSettings?.taxonomy_min_annotation_pins, 1),
    taxonomy_scope_include_related: normalizeTaxonomyScopeIncludeRelated(rawSettings?.taxonomy_scope_include_related, true),
    empty_annotation_retry_enabled: normalizeEmptyAnnotationRetryEnabled(rawSettings?.empty_annotation_retry_enabled, true),
    empty_annotation_retry_days: normalizeEmptyAnnotationRetryDays(rawSettings?.empty_annotation_retry_days, 7),
    default_capsule_mode: normalizeDefaultCapsuleMode(rawSettings?.default_capsule_mode, 'smart_compound'),
    watchlist_daily_metrics_enabled: pickBool('watchlist_daily_metrics_enabled', true),
    watchlist_full_sweep_enabled: pickBool('watchlist_full_sweep_enabled', true),
    watchlist_sweep_interval_days: Number(rawSettings?.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: pickBool('watchlist_pins_auto_related_enabled', false),
    watchlist_pins_related_limit: normalizeWatchlistPinsRelatedLimit(rawSettings?.watchlist_pins_related_limit, 30),
    related_pins_status: relatedPinsStatus
  };
  const settings = rawSettings && typeof rawSettings === 'object'
    ? {
      ...rawSettings,
      workspace_id: Number.isInteger(Number(rawSettings.workspace_id)) && Number(rawSettings.workspace_id) > 0
        ? Number(rawSettings.workspace_id)
        : numericWid,
      ...projected
    }
    : rawSettings;
  return {
    success: true,
    workspace_id: numericWid,
    ...projected,
    valid_watchlist_sweep_intervals: VALID_WATCHLIST_SWEEP_INTERVALS,
    valid_newborn_cadence_days: VALID_NEWBORN_CADENCE_DAYS,
    valid_taxonomy_refresh_days: VALID_TAXONOMY_REFRESH_DAYS,
    valid_taxonomy_annotation_cooldown_days: VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS,
    valid_taxonomy_unmapped_retry_days: VALID_TAXONOMY_UNMAPPED_RETRY_DAYS,
    valid_taxonomy_min_annotation_pins: VALID_TAXONOMY_MIN_ANNOTATION_PINS,
    valid_related_pin_engine_modes: VALID_RELATED_PIN_ENGINE_MODES,
    valid_default_capsule_modes: VALID_DEFAULT_CAPSULE_MODES,
    valid_empty_annotation_retry_days: VALID_EMPTY_ANNOTATION_RETRY_DAYS,
    settings
  };
}

function isSecureWorkspaceCookieRequest(request, env) {
  return Boolean(
    request?.protocol === 'https'
    || String(request?.headers?.['x-forwarded-proto'] || '').toLowerCase() === 'https'
    || resolveRuntimeEnvMode(env).isProd
  );
}

export async function workspacesRoutesPlugin(app) {
  // 1. GET /api/workspaces
  app.get('/api/workspaces', {
    schema: {
      response: {
        200: WORKSPACES_LIST_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const workspaces = await listWorkspaces(sql);
    const activeId = workspaces.some((w) => w.id === workspaceId)
      ? workspaceId
      : (workspaces[0]?.id || DEFAULT_WORKSPACE_ID);
    return jsonResponse({
      success: true,
      active_workspace_id: activeId,
      workspaces
    });
  });

  // 1B. POST /api/workspaces
  app.post('/api/workspaces', async (request) => {
    const { sql } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const created = await createWorkspace(sql, { name: body.name, icon: body.icon });
    await invalidateEdgeCache('workspaces');
    return jsonResponse({ success: true, workspace: created }, 201);
  });

  // 2. POST /api/workspaces/switch
  app.post('/api/workspaces/switch', async (request, reply) => {
    const { sql, env } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const targetId = parsePositiveWorkspaceId(body.workspace_id ?? body.id);
    if (!targetId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric workspace_id is required.' }, 400);
    }
    const ws = await getWorkspaceById(sql, targetId);
    if (!ws) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    }
    reply.header('Set-Cookie', buildWorkspaceCookieHeader(ws.id, { secure: isSecureWorkspaceCookieRequest(request, env) }));
    return jsonResponse({
      success: true,
      active_workspace_id: ws.id,
      workspace: ws
    });
  });

  // 3. GET /api/workspaces/settings
  app.get('/api/workspaces/settings', {
    schema: {
      response: {
        200: WORKSPACE_SETTINGS_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const rawSettings = await getWorkspaceSettings(sql, workspaceId);
    const numericWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0
      ? Number(workspaceId)
      : DEFAULT_WORKSPACE_ID;
    return jsonResponse(buildWorkspaceSettingsPayload(rawSettings, numericWid), 200, -1);
  });

  // 3B. PATCH /api/workspaces/settings
  app.patch('/api/workspaces/settings', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const body = await request.json().catch(() => ({}));
    if (body.default_serp_top_n !== undefined && body.default_serp_top_n !== null && body.default_serp_top_n !== '') {
      if (!parsePositiveWorkspaceId(body.default_serp_top_n)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer default_serp_top_n is required.' }, 400, -1);
      }
    }
    if (body.watchlist_pins_related_limit !== undefined && body.watchlist_pins_related_limit !== null && body.watchlist_pins_related_limit !== '') {
      if (!parsePositiveWorkspaceId(body.watchlist_pins_related_limit)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer watchlist_pins_related_limit (10-50) is required.' }, 400, -1);
      }
    }
    const rawSaved = await updateWorkspaceSettings(sql, workspaceId, body);
    invalidateWorkspaceCaches(workspaceId);
    await invalidateWorkspaceEdgeCache(workspaceId);
    return jsonResponse(buildWorkspaceSettingsPayload(rawSaved, workspaceId), 200, -1);
  });

  // 4A. GET /api/workspaces/cookie (100% symmetric across WS1 and WSN; zero env fallback)
  app.get('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const wsStatus = await getWorkspaceCookieStatus(sql, workspaceId);
    const wsResolved = await resolveWorkspaceRawCookie(sql, workspaceId, { env });
    if (wsResolved.decryptFailed) {
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: false,
        is_configured: false,
        misconfigured: true,
        status: 'misconfigured',
        cookie_health: 'decrypt_failed',
        cookie_checked_at: wsStatus?.cookie_checked_at || null,
        cookie_last_error: wsResolved.errorCode || wsStatus?.cookie_last_error || 'SECRET_DECRYPT_FAILED',
        error_code: wsResolved.errorCode || 'SECRET_DECRYPT_FAILED',
        preview: '',
        zone_routing_mode: 'misconfigured_cookie_vault'
      }, 200, -1);
    }
    const hasCookie = Boolean(wsStatus?.has_cookie);
    const guestOnly = Boolean(wsStatus?.guest_only_discovery === true);
    const cookieHealth = hasCookie
      ? (wsStatus?.cookie_health && wsStatus.cookie_health !== 'missing' ? wsStatus.cookie_health : 'untested')
      : 'missing';
    const zoneRoutingMode = computeWorkspaceZoneRoutingMode({
      hasCookie,
      cookieHealth,
      guestOnlyDiscovery: guestOnly
    });
    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      has_cookie: hasCookie,
      is_configured: hasCookie,
      guest_only_discovery: guestOnly,
      cookie_health: cookieHealth,
      cookie_checked_at: wsStatus?.cookie_checked_at || null,
      cookie_last_error: wsStatus?.cookie_last_error || null,
      preview: hasCookie ? '[CONFIGURED]' : '',
      zone_routing_mode: zoneRoutingMode
    }, 200, -1);
  });

  // 4B. POST /api/workspaces/cookie
  app.post('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    try {
      const body = await request.json().catch(() => ({}));
      const rawCookieVal = body?.cookie;
      if (rawCookieVal !== undefined && rawCookieVal !== null && typeof rawCookieVal !== 'string') return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'cookie must be a string.' }, 400);
      const rawCookie = String(rawCookieVal ?? '').trim();
      const wsStatus = await saveWorkspaceCookie(sql, workspaceId, rawCookie, { env });
      const hasCookie = Boolean(wsStatus?.has_cookie);
      const guestOnly = Boolean(wsStatus?.guest_only_discovery === true);
      const cookieHealth = wsStatus?.cookie_health || (hasCookie ? 'untested' : 'missing');
      await invalidateWorkspaceEdgeCache(workspaceId).catch(() => {});
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: hasCookie,
        is_configured: hasCookie,
        guest_only_discovery: guestOnly,
        cookie_health: cookieHealth,
        cookie_checked_at: wsStatus?.cookie_checked_at || null,
        cookie_last_error: wsStatus?.cookie_last_error || null,
        preview: hasCookie ? '[CONFIGURED]' : '',
        zone_routing_mode: computeWorkspaceZoneRoutingMode({ hasCookie, cookieHealth, guestOnlyDiscovery: guestOnly })
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 4C. DELETE /api/workspaces/cookie
  app.delete('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const wsStatus = await clearWorkspaceCookie(sql, workspaceId);
    const guestOnly = Boolean(wsStatus?.guest_only_discovery === true);
    await invalidateWorkspaceEdgeCache(workspaceId).catch(() => {});
    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      has_cookie: false,
      is_configured: false,
      guest_only_discovery: guestOnly,
      cookie_health: wsStatus?.cookie_health || 'missing',
      cookie_checked_at: wsStatus?.cookie_checked_at || null,
      cookie_last_error: wsStatus?.cookie_last_error || null,
      preview: '',
      zone_routing_mode: computeWorkspaceZoneRoutingMode({ hasCookie: false, cookieHealth: 'missing', guestOnlyDiscovery: guestOnly })
    }, 200, -1);
  });

  // 4D. POST /api/workspaces/cookie/test — Live Zone-A Pinterest Session Cookie Health Probe
  app.post('/api/workspaces/cookie/test', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');

    const resolved = await resolveActivePinterestCookie(sql, { workspaceId, env });
    if (resolved?.decryptFailed) {
      const lastError = resolved.errorCode || 'SECRET_DECRYPT_FAILED';
      const probeSaved = await persistCookieProbeHealth(sql, workspaceId, 'decrypt_failed', lastError);
      await invalidateEdgeCache(`ws:${workspaceId}:`);
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: false,
        is_configured: false,
        misconfigured: true,
        guest_only_discovery: probeSaved.guestOnlyDiscovery,
        cookie_health: 'decrypt_failed',
        cookie_checked_at: probeSaved.checkedAt,
        cookie_last_error: lastError,
        zone_routing_mode: 'misconfigured_cookie_vault'
      }, 200, -1);
    }

    if (!resolved?.hasCookie) {
      const lastError = 'NO_COOKIE_CONFIGURED';
      const probeSaved = await persistCookieProbeHealth(sql, workspaceId, 'missing', lastError);
      await invalidateEdgeCache(`ws:${workspaceId}:`);
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: false,
        is_configured: false,
        guest_only_discovery: probeSaved.guestOnlyDiscovery,
        cookie_health: 'missing',
        cookie_checked_at: probeSaved.checkedAt,
        cookie_last_error: lastError,
        zone_routing_mode: computeWorkspaceZoneRoutingMode({
          hasCookie: false,
          cookieHealth: 'missing',
          guestOnlyDiscovery: probeSaved.guestOnlyDiscovery
        })
      }, 200, -1);
    }

    const probeFn =
      env?.PINTEREST_COOKIE_PROBE_FN ||
      requestContextStorage.getStore()?.customCtx?.pinterestCookieProbeFn ||
      defaultLivePinterestCookieProbe;
    const probeRes = await probeFn(resolved.rawCookie, {
      workspaceId,
      env,
      formattedCookie: normalizePinterestCookie(resolved.rawCookie, { authFlag: 1 })
    });

    const isValid = Boolean(probeRes?.valid);
    const isInconclusive = !isValid && probeRes?.inconclusive === true;
    const targetHealth = isValid ? 'valid' : 'expired';
    const cookieLastError = isValid
      ? null
      : redactSecrets(String(probeRes?.error || (isInconclusive ? 'PROBE_INCONCLUSIVE' : 'SESSION_EXPIRED'))).slice(0, 128);
    const probeSaved = await persistCookieProbeHealth(sql, workspaceId, targetHealth, cookieLastError, {
      preserveHealth: isInconclusive
    });
    const cookieHealth = isInconclusive ? (probeSaved.cookieHealth || 'untested') : targetHealth;
    await invalidateEdgeCache(`ws:${workspaceId}:`);

    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      has_cookie: true,
      is_configured: true,
      is_valid: isValid,
      inconclusive: isInconclusive,
      guest_only_discovery: probeSaved.guestOnlyDiscovery,
      cookie_health: cookieHealth,
      cookie_checked_at: probeSaved.checkedAt,
      cookie_last_error: cookieLastError,
      zone_routing_mode: computeWorkspaceZoneRoutingMode({
        hasCookie: true,
        cookieHealth,
        guestOnlyDiscovery: probeSaved.guestOnlyDiscovery
      })
    }, 200, -1);
  });

  // 5. GET / PATCH / DELETE /api/workspaces/:id
  const STATIC_WORKSPACE_SUBPATH_ALLOW = {
    switch: 'POST',
    settings: 'GET, PATCH',
    cookie: 'GET, POST, DELETE'
  };
  const resolveWorkspacePathId = (rawParam) => {
    const rawId = String(rawParam || '');
    const staticAllow = STATIC_WORKSPACE_SUBPATH_ALLOW[rawId.toLowerCase()];
    if (staticAllow) return { response: methodNotAllowedResponse(staticAllow) };
    const id = parsePositiveWorkspaceId(rawId);
    if (!id) return { response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer workspace id is required.' }, 400) };
    return { id };
  };

  app.get('/api/workspaces/:id', async (request) => {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const ws = await getWorkspaceById(sql, resolved.id);
    if (!ws) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    return jsonResponse({ success: true, workspace: ws });
  });

  app.patch('/api/workspaces/:id', async (request) => {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const body = await request.json().catch(() => ({}));
    const updated = await updateWorkspace(sql, resolved.id, { name: body.name, icon: body.icon });
    if (!updated) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    await invalidateEdgeCache('workspaces');
    return jsonResponse({ success: true, workspace: updated });
  });

  app.delete('/api/workspaces/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const targetId = resolved.id;
    const deleted = await deleteWorkspace(sql, targetId);
    if (!deleted) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    if (targetId === workspaceId) {
      reply.header('Set-Cookie', buildWorkspaceCookieHeader(DEFAULT_WORKSPACE_ID, { secure: isSecureWorkspaceCookieRequest(request, env) }));
    }
    await invalidateWorkspaceEdgeCache(targetId);
    await invalidateEdgeCache('workspaces');
    invalidateFolderCache(null, targetId);
    await Promise.resolve(invalidateGlobalPulseCache(targetId)).catch(() => {});
    return jsonResponse({
      success: true,
      deleted,
      active_workspace_id: targetId === workspaceId ? DEFAULT_WORKSPACE_ID : workspaceId
    });
  });
}
