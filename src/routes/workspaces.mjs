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
import {
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches,
  invalidateWorkspaceSettingsBootstrapCache
} from '../lib/cache-registry.mjs';
import { normalizePinterestCookie } from '../utils.mjs';
import { defaultLivePinterestCookieProbe, persistCookieProbeHealth } from './workspaces-cookie-probe.mjs';
import { normalizeWorkspaceSettingsPatchBody, buildEnrichedWorkspaceSettingsResponse } from './workspaces-settings-payload.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  buildWorkspaceCookieHeader,
  computeWorkspaceZoneRoutingMode,
  listWorkspaces,
  getWorkspaceById,
  createWorkspace,
  updateWorkspace,
  deleteWorkspace,
  updateWorkspaceSettings,
  getWorkspaceCookieStatus,
  resolveWorkspaceRawCookie,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  resolveActivePinterestCookie,
  buildZoneAGuardTelemetry,
  invalidateWorkspaceCache
} from '../modules/workspaces/context.mjs';
import { WORKSPACES_LIST_200_SCHEMA, WORKSPACE_SETTINGS_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { hasOwn, isBypassCacheQuery, isPlainObj } from './route-helpers.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const STATIC_WORKSPACE_SUBPATH_ALLOW = {
  switch: 'POST',
  settings: 'GET, PATCH',
  cookie: 'GET, POST, DELETE'
};
const WORKSPACE_TAXONOMY_SETTING_KEYS = [
  'taxonomy_scope_include_related', 'default_taxonomy_refresh_days', 'taxonomy_refresh_days',
  'taxonomy_annotation_cooldown_days', 'taxonomy_unmapped_retry_days', 'taxonomy_daily_harvest_limit',
  'taxonomy_interactive_sync_limit', 'taxonomy_min_annotation_pins',
  'empty_annotation_retry_enabled', 'empty_annotation_retry_days'
];

function hasWorkspaceTaxonomySettingMutation(patch) {
  if (!isPlainObj(patch)) return false;
  const targets = isPlainObj(patch.extraction_targets) ? patch.extraction_targets : null;
  return WORKSPACE_TAXONOMY_SETTING_KEYS.some((k) => hasOwn(patch, k) || (targets && hasOwn(targets, k)));
}

function isSecureWorkspaceCookieRequest(request, env) {
  return Boolean(
    request?.protocol === 'https'
    || String(request?.headers?.['x-forwarded-proto'] || '').toLowerCase() === 'https'
    || resolveRuntimeEnvMode(env).isProd
  );
}

function buildCookieStatusEnvelope({
  workspaceId,
  hasCookie,
  guestOnlyDiscovery,
  cookieHealth,
  checkedAt = null,
  lastError = null,
  includePreview = true,
  zoneRoutingMode = null,
  zoneAGuard = null,
  extra = null
}) {
  return {
    success: true,
    workspace_id: workspaceId,
    has_cookie: hasCookie,
    is_configured: hasCookie,
    ...(extra || {}),
    ...(guestOnlyDiscovery !== undefined ? { guest_only_discovery: guestOnlyDiscovery } : {}),
    cookie_health: cookieHealth,
    cookie_checked_at: checkedAt,
    cookie_last_error: lastError,
    ...(includePreview ? { preview: hasCookie ? '[CONFIGURED]' : '' } : {}),
    zone_routing_mode: zoneRoutingMode || computeWorkspaceZoneRoutingMode({ hasCookie, cookieHealth, guestOnlyDiscovery: Boolean(guestOnlyDiscovery) }),
    ...(zoneAGuard ? { zone_a_guard: zoneAGuard } : {})
  };
}

async function invalidateCookieBootstrap(workspaceId, { useFullPrefix = false } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateWorkspaceSettingsBootstrapCache(numericWid);
  if (useFullPrefix) {
    await invalidateEdgeCache(`ws:${numericWid}:`);
  } else {
    await invalidateWorkspaceEdgeCache(numericWid).catch(() => {});
  }
}

function resolveWorkspacePathId(rawParam) {
  const rawId = String(rawParam || '');
  const staticAllow = STATIC_WORKSPACE_SUBPATH_ALLOW[rawId.toLowerCase()];
  if (staticAllow) return { response: methodNotAllowedResponse(staticAllow) };
  const id = parsePositiveWorkspaceId(rawId);
  if (!id) {
    return { response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer workspace id is required.' }, 400) };
  }
  return { id };
}

export async function workspacesRoutesPlugin(app) {
  // 1. GET /api/workspaces
  app.get('/api/workspaces', buildOkResponseSchema(WORKSPACES_LIST_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const workspaces = await listWorkspaces(sql, { bypassCache: isBypassCacheQuery(searchParams) });
    const activeId = workspaces.some((w) => w.id === workspaceId) ? workspaceId : (workspaces[0]?.id || DEFAULT_WORKSPACE_ID);
    return jsonResponse({ success: true, active_workspace_id: activeId, workspaces }, 200, 15);
  });

  // 1B. POST /api/workspaces
  app.post('/api/workspaces', async (request) => {
    const { sql } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const created = await createWorkspace(sql, { name: body.name, icon: body.icon });
    invalidateWorkspaceCache(sql);
    invalidateWorkspaceCaches(null, { scopes: ['workspaces'] });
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
    if (!ws) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    reply.header('Set-Cookie', buildWorkspaceCookieHeader(ws.id, { secure: isSecureWorkspaceCookieRequest(request, env) }));
    return jsonResponse({ success: true, active_workspace_id: ws.id, workspace: ws });
  });

  // 3. GET / PATCH /api/workspaces/settings
  app.get('/api/workspaces/settings', buildOkResponseSchema(WORKSPACE_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    return jsonResponse(await buildEnrichedWorkspaceSettingsResponse(sql, numericWid, { env }), 200, -1);
  });

  app.patch('/api/workspaces/settings', buildOkResponseSchema(WORKSPACE_SETTINGS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const normalizedPatch = normalizeWorkspaceSettingsPatchBody(await request.json().catch(() => ({})));
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const rawSaved = await updateWorkspaceSettings(sql, numericWid, normalizedPatch);
    invalidateWorkspaceCaches(numericWid);
    await invalidateWorkspaceEdgeCache(numericWid);
    if (hasWorkspaceTaxonomySettingMutation(normalizedPatch)) {
      invalidateWorkspaceCaches(numericWid, { scopes: ['trends', 'taxonomy'] });
      await invalidateWorkspaceEdgeCache(numericWid, 'trends', 'taxonomy');
    }
    return jsonResponse(await buildEnrichedWorkspaceSettingsResponse(sql, numericWid, { env, savedSettings: rawSaved }), 200, -1);
  });

  // 4A. GET /api/workspaces/cookie (100% symmetric across WS1 and WSN; zero env fallback)
  app.get('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const wsStatus = await getWorkspaceCookieStatus(sql, workspaceId);
    const zoneAGuard = wsStatus?.zone_a_guard || buildZoneAGuardTelemetry(null);
    const wsResolved = await resolveWorkspaceRawCookie(sql, workspaceId, { env });
    if (wsResolved.decryptFailed) {
      return jsonResponse(buildCookieStatusEnvelope({
        workspaceId,
        hasCookie: false,
        guestOnlyDiscovery: undefined,
        cookieHealth: 'decrypt_failed',
        checkedAt: wsStatus?.cookie_checked_at || null,
        lastError: wsResolved.errorCode || wsStatus?.cookie_last_error || 'SECRET_DECRYPT_FAILED',
        zoneRoutingMode: 'misconfigured_cookie_vault',
        zoneAGuard,
        extra: { misconfigured: true, status: 'misconfigured', error_code: wsResolved.errorCode || 'SECRET_DECRYPT_FAILED' }
      }), 200, -1);
    }
    const hasCookie = Boolean(wsStatus?.has_cookie);
    const cookieHealth = hasCookie ? (wsStatus?.cookie_health && wsStatus.cookie_health !== 'missing' ? wsStatus.cookie_health : 'untested') : 'missing';
    return jsonResponse(buildCookieStatusEnvelope({
      workspaceId,
      hasCookie,
      guestOnlyDiscovery: Boolean(wsStatus?.guest_only_discovery === true),
      cookieHealth,
      checkedAt: wsStatus?.cookie_checked_at || null,
      lastError: wsStatus?.cookie_last_error || null,
      zoneAGuard
    }), 200, -1);
  });

  // 4B. POST /api/workspaces/cookie
  app.post('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    try {
      const body = await request.json().catch(() => ({}));
      if (body?.cookie !== undefined && body?.cookie !== null && typeof body.cookie !== 'string') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'cookie must be a string.' }, 400);
      }
      const wsStatus = await saveWorkspaceCookie(sql, workspaceId, String(body?.cookie ?? '').trim(), { env });
      const hasCookie = Boolean(wsStatus?.has_cookie);
      await invalidateCookieBootstrap(workspaceId);
      return jsonResponse(buildCookieStatusEnvelope({
        workspaceId,
        hasCookie,
        guestOnlyDiscovery: Boolean(wsStatus?.guest_only_discovery === true),
        cookieHealth: wsStatus?.cookie_health || (hasCookie ? 'untested' : 'missing'),
        checkedAt: wsStatus?.cookie_checked_at || null,
        lastError: wsStatus?.cookie_last_error || null,
        zoneAGuard: wsStatus?.zone_a_guard || buildZoneAGuardTelemetry(null)
      }), 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 4C. DELETE /api/workspaces/cookie
  app.delete('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const wsStatus = await clearWorkspaceCookie(sql, workspaceId);
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieStatusEnvelope({
      workspaceId,
      hasCookie: false,
      guestOnlyDiscovery: Boolean(wsStatus?.guest_only_discovery === true),
      cookieHealth: wsStatus?.cookie_health || 'missing',
      checkedAt: wsStatus?.cookie_checked_at || null,
      lastError: wsStatus?.cookie_last_error || null,
      zoneRoutingMode: computeWorkspaceZoneRoutingMode({ hasCookie: false, cookieHealth: 'missing', guestOnlyDiscovery: Boolean(wsStatus?.guest_only_discovery === true) }),
      zoneAGuard: wsStatus?.zone_a_guard || buildZoneAGuardTelemetry(null)
    }), 200, -1);
  });

  // 4D. POST /api/workspaces/cookie/test — Live Zone-A Pinterest Session Cookie Health Probe
  app.post('/api/workspaces/cookie/test', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const resolved = await resolveActivePinterestCookie(sql, { workspaceId, env });

    if (resolved?.decryptFailed || !resolved?.hasCookie) {
      const isDecryptFail = Boolean(resolved?.decryptFailed);
      const lastError = isDecryptFail ? (resolved.errorCode || 'SECRET_DECRYPT_FAILED') : 'NO_COOKIE_CONFIGURED';
      const health = isDecryptFail ? 'decrypt_failed' : 'missing';
      const probeSaved = await persistCookieProbeHealth(sql, numericWid, health, lastError);
      await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
      return jsonResponse(buildCookieStatusEnvelope({
        workspaceId,
        hasCookie: false,
        guestOnlyDiscovery: probeSaved.guestOnlyDiscovery,
        cookieHealth: health,
        checkedAt: probeSaved.checkedAt,
        lastError,
        includePreview: false,
        zoneRoutingMode: isDecryptFail ? 'misconfigured_cookie_vault' : null,
        zoneAGuard: probeSaved.zoneAGuard || buildZoneAGuardTelemetry(null),
        extra: isDecryptFail ? { misconfigured: true } : null
      }), 200, -1);
    }

    const probeFn = env?.PINTEREST_COOKIE_PROBE_FN
      || requestContextStorage.getStore()?.customCtx?.pinterestCookieProbeFn
      || defaultLivePinterestCookieProbe;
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
    const probeSaved = await persistCookieProbeHealth(sql, workspaceId, targetHealth, cookieLastError, { preserveHealth: isInconclusive });
    const cookieHealth = isInconclusive ? (probeSaved.cookieHealth || 'untested') : targetHealth;
    await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });

    return jsonResponse(buildCookieStatusEnvelope({
      workspaceId,
      hasCookie: true,
      guestOnlyDiscovery: probeSaved.guestOnlyDiscovery,
      cookieHealth,
      checkedAt: probeSaved.checkedAt,
      lastError: cookieLastError,
      includePreview: false,
      zoneAGuard: probeSaved.zoneAGuard || buildZoneAGuardTelemetry(null),
      extra: { is_valid: isValid, inconclusive: isInconclusive }
    }), 200, -1);
  });

  // 5. GET / PATCH / DELETE /api/workspaces/:id
  app.get('/api/workspaces/:id', async (request) => {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const ws = await getWorkspaceById(sql, resolved.id);
    if (!ws) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    return jsonResponse({ success: true, workspace: ws }, 200, 15);
  });

  app.patch('/api/workspaces/:id', async (request) => {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const body = await request.json().catch(() => ({}));
    const updated = await updateWorkspace(sql, resolved.id, { name: body.name, icon: body.icon });
    if (!updated) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    invalidateWorkspaceCache(sql);
    invalidateWorkspaceCaches(resolved.id, { scopes: ['workspaces'] });
    await invalidateEdgeCache('workspaces');
    return jsonResponse({ success: true, workspace: updated });
  });

  app.delete('/api/workspaces/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const targetId = resolved.id;
    if (Number(targetId) === DEFAULT_WORKSPACE_ID) {
      return jsonResponse({
        success: false,
        error: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        code: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        message: 'Default Workspace #1 cannot be deleted.'
      }, 400);
    }
    const target = await getWorkspaceById(sql, targetId);
    if (!target) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    }
    if (target.is_default || Number(target.id) === DEFAULT_WORKSPACE_ID) {
      return jsonResponse({
        success: false,
        error: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        code: 'CANNOT_DELETE_DEFAULT_WORKSPACE',
        message: 'Default Workspace #1 cannot be deleted.'
      }, 400);
    }
    if (Number(targetId) === Number(workspaceId)) {
      return jsonResponse({
        success: false,
        error: 'CANNOT_DELETE_ACTIVE_WORKSPACE',
        code: 'CANNOT_DELETE_ACTIVE_WORKSPACE',
        message: 'Switch to another workspace before deleting the active workspace.'
      }, 409);
    }
    const deleted = await deleteWorkspace(sql, targetId);
    if (!deleted) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    await invalidateWorkspaceEdgeCache(targetId);
    await invalidateEdgeCache('workspaces');
    invalidateFolderCache(null, targetId);
    await Promise.resolve(invalidateGlobalPulseCache(targetId)).catch(() => {});
    return jsonResponse({
      success: true,
      deleted,
      active_workspace_id: workspaceId
    });
  });
}
