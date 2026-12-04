/**
 * src/routes/workspaces.mjs
 *
 * V4 Workspaces, Central Workspace Settings & Zone-A Cookie Vault Native Fastify Route Plugin
 * (`/api/workspaces`, `/api/workspaces/*`, including live `POST /api/workspaces/cookie/test`).
 */

import {
  requestContextStorage,
  redactSecrets,
  jsonResponse,
  methodNotAllowedResponse,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { CANONICAL_FINGERPRINT } from '../core/pinterest/client.mjs';
import { formatAuthSessionCookie } from '../modules/newborn/cookie-router.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_WATCHLIST_SWEEP_INTERVALS,
  parsePositiveWorkspaceId,
  buildWorkspaceCookieHeader,
  buildRelatedPinsStatus,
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
  WORKSPACES_LIST_200_SCHEMA,
  WORKSPACE_SETTINGS_200_SCHEMA
} from './schemas/hot-responses.mjs';

const PINTEREST_COOKIE_PROBE_URL =
  'https://www.pinterest.com/resource/UserHomefeedResource/get/?source_url=%2F&data=%7B%22options%22%3A%7B%22page_size%22%3A1%7D%2C%22context%22%3A%7B%7D%7D';

async function defaultLivePinterestCookieProbe(rawCookie) {
  const formatted = formatAuthSessionCookie(rawCookie);
  if (!formatted || !formatted.includes('_auth=1')) {
    return { valid: false, status: 400, error: 'INVALID_COOKIE_FORMAT' };
  }
  let res;
  try {
    res = await fetch(PINTEREST_COOKIE_PROBE_URL, {
      method: 'GET',
      headers: {
        'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
        'X-App-Version': CANONICAL_FINGERPRINT.APP_VERSION,
        'Accept': 'application/json, text/javascript, */*, q=0.01',
        'Accept-Language': 'en-US,en;q=0.9',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Pinterest-AppState': 'active',
        'X-Pinterest-PWS-Handler': 'www/index.js',
        'X-Pinterest-Source-Url': '/',
        'Referer': 'https://www.pinterest.com/',
        'Cookie': formatted
      },
      signal: AbortSignal.timeout(8000)
    });
    if (res.status === 401 || res.status === 412) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { valid: false, status: res.status, error: res.status === 401 ? 'HTTP_401_SESSION_EXPIRED' : 'HTTP_412_LOGIN_REQUIRED' };
    }
    if (!res.ok) {
      if (res.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
      return { valid: false, status: res.status, error: `HTTP_${res.status}` };
    }
    const json = await res.json().catch(() => null);
    const errHttp = Number(json?.resource_response?.error?.http_status || 0);
    if (errHttp === 401 || errHttp === 412) {
      return { valid: false, status: errHttp, error: 'SESSION_EXPIRED' };
    }
    return { valid: true, status: res.status };
  } catch (err) {
    if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
    return { valid: false, status: 0, error: redactSecrets(err?.message || 'PROBE_NETWORK_ERROR') };
  }
}

async function persistCookieProbeHealth(sql, workspaceId, cookieHealth, cookieLastError) {
  const fallbackIso = new Date().toISOString();
  const safeErr = cookieLastError == null ? null : String(cookieLastError).slice(0, 128);
  if (!sql || typeof sql !== 'function') return fallbackIso;
  const updated = await sql`
    UPDATE workspace_settings
    SET
      cookie_health = ${cookieHealth},
      cookie_checked_at = NOW(),
      cookie_last_error = ${safeErr},
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId}
    RETURNING cookie_checked_at;
  `;
  let checkedAt = Array.isArray(updated) && updated[0]?.cookie_checked_at ? updated[0].cookie_checked_at : null;
  if (!checkedAt && (!Array.isArray(updated) || updated.length === 0)) {
    const inserted = await sql`
      INSERT INTO workspace_settings (
        workspace_id, cookie_health, cookie_checked_at, cookie_last_error, updated_at
      )
      VALUES (${workspaceId}, ${cookieHealth}, NOW(), ${safeErr}, NOW())
      ON CONFLICT (workspace_id) DO UPDATE SET
        cookie_health = EXCLUDED.cookie_health,
        cookie_checked_at = EXCLUDED.cookie_checked_at,
        cookie_last_error = EXCLUDED.cookie_last_error,
        updated_at = NOW()
      RETURNING cookie_checked_at;
    `;
    checkedAt = Array.isArray(inserted) && inserted[0]?.cookie_checked_at ? inserted[0].cookie_checked_at : null;
  }
  if (checkedAt instanceof Date) return checkedAt.toISOString();
  return checkedAt ? String(checkedAt) : fallbackIso;
}

export async function workspacesRoutesPlugin(app) {
  // 1. GET /api/workspaces
  app.get('/api/workspaces', {
    schema: { response: { 200: WORKSPACES_LIST_200_SCHEMA } }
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
    const { sql } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const targetId = parsePositiveWorkspaceId(body.workspace_id ?? body.id);
    if (!targetId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric workspace_id is required.' }, 400);
    }
    const ws = await getWorkspaceById(sql, targetId);
    if (!ws) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    }
    const isHttps = request?.protocol === 'https';
    reply.header('Set-Cookie', buildWorkspaceCookieHeader(ws.id, { secure: isHttps }));
    return jsonResponse({
      success: true,
      active_workspace_id: ws.id,
      workspace: ws
    });
  });

  // 3. GET /api/workspaces/settings
  app.get('/api/workspaces/settings', {
    schema: { response: { 200: WORKSPACE_SETTINGS_200_SCHEMA } }
  }, async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const rawSettings = await getWorkspaceSettings(sql, workspaceId);
    const numericWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0
      ? Number(workspaceId)
      : DEFAULT_WORKSPACE_ID;
    const relatedPinsStatus = rawSettings?.related_pins_status || buildRelatedPinsStatus(rawSettings?.pin_graph_rules);
    const sweepIntervalDays = Number(rawSettings?.watchlist_sweep_interval_days ?? 7);
    const settings = rawSettings && typeof rawSettings === 'object'
      ? {
        ...rawSettings,
        workspace_id: Number.isInteger(Number(rawSettings.workspace_id)) && Number(rawSettings.workspace_id) > 0
          ? Number(rawSettings.workspace_id)
          : numericWid,
        watchlist_sweep_interval_days: sweepIntervalDays,
        related_pins_status: relatedPinsStatus
      }
      : rawSettings;
    return jsonResponse({
      success: true,
      workspace_id: numericWid,
      watchlist_sweep_interval_days: sweepIntervalDays,
      related_pins_status: relatedPinsStatus,
      valid_watchlist_sweep_intervals: VALID_WATCHLIST_SWEEP_INTERVALS,
      settings
    }, 200, -1);
  });

  // 3B. PUT / PATCH / POST /api/workspaces/settings
  async function handleSettingsWrite(request, reply) {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const body = await request.json().catch(() => ({}));
    if (body.default_serp_top_n !== undefined && body.default_serp_top_n !== null && body.default_serp_top_n !== '') {
      if (!parsePositiveWorkspaceId(body.default_serp_top_n)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer default_serp_top_n is required.' }, 400, -1);
      }
    }
    const rawSaved = await updateWorkspaceSettings(sql, workspaceId, body);
    const relatedPinsStatus = rawSaved?.related_pins_status || buildRelatedPinsStatus(rawSaved?.pin_graph_rules);
    const sweepIntervalDays = Number(rawSaved?.watchlist_sweep_interval_days ?? 7);
    const settings = rawSaved && typeof rawSaved === 'object'
      ? {
        ...rawSaved,
        watchlist_sweep_interval_days: sweepIntervalDays,
        related_pins_status: relatedPinsStatus
      }
      : rawSaved;
    await invalidateEdgeCache(`ws:${workspaceId}:`);
    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      watchlist_sweep_interval_days: sweepIntervalDays,
      related_pins_status: relatedPinsStatus,
      valid_watchlist_sweep_intervals: VALID_WATCHLIST_SWEEP_INTERVALS,
      settings
    }, 200, -1);
  }
  app.put('/api/workspaces/settings', handleSettingsWrite);
  app.patch('/api/workspaces/settings', handleSettingsWrite);
  app.post('/api/workspaces/settings', handleSettingsWrite);

  // 4A. GET /api/workspaces/cookie
  app.get('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const isDefaultWorkspace = Number(workspaceId) === DEFAULT_WORKSPACE_ID;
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
    let hasCookie = Boolean(wsStatus?.has_cookie);
    if (!hasCookie && isDefaultWorkspace) {
      const resolved = await resolveActivePinterestCookie(sql, { workspaceId, env });
      if (resolved?.decryptFailed) {
        return jsonResponse({
          success: true,
          workspace_id: workspaceId,
          has_cookie: false,
          is_configured: false,
          misconfigured: true,
          status: 'misconfigured',
          cookie_health: 'decrypt_failed',
          cookie_checked_at: wsStatus?.cookie_checked_at || null,
          cookie_last_error: resolved.errorCode || wsStatus?.cookie_last_error || 'SECRET_DECRYPT_FAILED',
          error_code: resolved.errorCode || 'SECRET_DECRYPT_FAILED',
          preview: '',
          zone_routing_mode: 'misconfigured_cookie_vault'
        }, 200, -1);
      }
      hasCookie = Boolean(resolved?.hasCookie);
    }
    const cookieHealth = hasCookie
      ? (wsStatus?.cookie_health && wsStatus.cookie_health !== 'missing' ? wsStatus.cookie_health : 'untested')
      : 'missing';
    const zoneRoutingMode = cookieHealth === 'expired'
      ? 'guest_zero_cookie_fallback'
      : (hasCookie ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback');
    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      has_cookie: hasCookie,
      is_configured: hasCookie,
      cookie_health: cookieHealth,
      cookie_checked_at: wsStatus?.cookie_checked_at || null,
      cookie_last_error: wsStatus?.cookie_last_error || null,
      preview: hasCookie ? '[CONFIGURED]' : '',
      zone_routing_mode: zoneRoutingMode
    }, 200, -1);
  });

  // 4B. POST / PUT /api/workspaces/cookie
  async function handleSaveCookie(request, reply) {
    const { sql, workspaceId, env } = request.paeApi;
    const isDefaultWorkspace = Number(workspaceId) === DEFAULT_WORKSPACE_ID;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    try {
      const body = await request.json().catch(() => ({}));
      const rawCookieVal = body?.cookie ?? body?.raw_cookie ?? body?.pinterest_cookie;
      if (rawCookieVal !== undefined && rawCookieVal !== null && typeof rawCookieVal !== 'string') return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'cookie must be a string.' }, 400);
      const rawCookie = String(rawCookieVal ?? '').trim();
      const wsStatus = await saveWorkspaceCookie(sql, workspaceId, rawCookie, { env });
      const hasCookie = Boolean(wsStatus?.has_cookie);
      await Promise.all([
        `ws:${workspaceId}:`, 'settings', 'workspaces', 'keywords', 'creators',
        ...(isDefaultWorkspace ? ['newborn'] : [])
      ].map((scope) => Promise.resolve(invalidateEdgeCache(scope)).catch(() => {})));
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: hasCookie,
        is_configured: hasCookie,
        cookie_health: wsStatus?.cookie_health || (hasCookie ? 'untested' : 'missing'),
        cookie_checked_at: wsStatus?.cookie_checked_at || null,
        cookie_last_error: wsStatus?.cookie_last_error || null,
        preview: hasCookie ? '[CONFIGURED]' : '',
        zone_routing_mode: hasCookie ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback'
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  }
  app.post('/api/workspaces/cookie', handleSaveCookie);
  app.put('/api/workspaces/cookie', handleSaveCookie);

  // 4C. DELETE /api/workspaces/cookie
  app.delete('/api/workspaces/cookie', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    const isDefaultWorkspace = Number(workspaceId) === DEFAULT_WORKSPACE_ID;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const wsStatus = await clearWorkspaceCookie(sql, workspaceId);
    await Promise.all([
      `ws:${workspaceId}:`, 'settings', 'workspaces', 'keywords', 'creators',
      ...(isDefaultWorkspace ? ['newborn'] : [])
    ].map((scope) => Promise.resolve(invalidateEdgeCache(scope)).catch(() => {})));
    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      has_cookie: false,
      is_configured: false,
      cookie_health: wsStatus?.cookie_health || 'missing',
      cookie_checked_at: wsStatus?.cookie_checked_at || null,
      cookie_last_error: wsStatus?.cookie_last_error || null,
      preview: '',
      zone_routing_mode: 'guest_zero_cookie_fallback'
    }, 200, -1);
  });

  // 4D. POST /api/workspaces/cookie/test — Live Zone-A Pinterest Session Cookie Health Probe
  app.post('/api/workspaces/cookie/test', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');

    const resolved = await resolveActivePinterestCookie(sql, { workspaceId, env });
    if (resolved?.decryptFailed) {
      const lastError = resolved.errorCode || 'SECRET_DECRYPT_FAILED';
      const checkedAt = await persistCookieProbeHealth(sql, workspaceId, 'decrypt_failed', lastError);
      await invalidateEdgeCache(`ws:${workspaceId}:`);
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: false,
        is_configured: false,
        misconfigured: true,
        cookie_health: 'decrypt_failed',
        cookie_checked_at: checkedAt,
        cookie_last_error: lastError,
        zone_routing_mode: 'misconfigured_cookie_vault'
      }, 200, -1);
    }

    if (!resolved?.hasCookie) {
      const lastError = 'NO_COOKIE_CONFIGURED';
      const checkedAt = await persistCookieProbeHealth(sql, workspaceId, 'missing', lastError);
      await invalidateEdgeCache(`ws:${workspaceId}:`);
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        has_cookie: false,
        is_configured: false,
        cookie_health: 'missing',
        cookie_checked_at: checkedAt,
        cookie_last_error: lastError,
        zone_routing_mode: 'guest_zero_cookie_fallback'
      }, 200, -1);
    }

    const probeFn =
      env?.PINTEREST_COOKIE_PROBE_FN ||
      requestContextStorage.getStore()?.customCtx?.pinterestCookieProbeFn ||
      defaultLivePinterestCookieProbe;
    const probeRes = await probeFn(resolved.rawCookie, {
      workspaceId,
      env,
      formattedCookie: formatAuthSessionCookie(resolved.rawCookie)
    });

    const isValid = Boolean(probeRes?.valid);
    const cookieHealth = isValid ? 'valid' : 'expired';
    const cookieLastError = isValid
      ? null
      : redactSecrets(String(probeRes?.error || 'SESSION_EXPIRED')).slice(0, 128);
    const checkedAt = await persistCookieProbeHealth(sql, workspaceId, cookieHealth, cookieLastError);
    await invalidateEdgeCache(`ws:${workspaceId}:`);

    return jsonResponse({
      success: true,
      workspace_id: workspaceId,
      has_cookie: cookieHealth === 'valid',
      is_configured: cookieHealth === 'valid',
      cookie_health: cookieHealth,
      cookie_checked_at: checkedAt,
      cookie_last_error: cookieLastError,
      zone_routing_mode: cookieHealth === 'valid' ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback'
    }, 200, -1);
  });

  // 5. GET / PATCH / PUT / DELETE /api/workspaces/:id
  const STATIC_WORKSPACE_SUBPATH_ALLOW = {
    switch: 'POST',
    settings: 'GET, POST, PUT, PATCH',
    cookie: 'GET, POST, PUT, DELETE'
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

  async function handleWorkspaceUpdate(request) {
    const { sql } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const body = await request.json().catch(() => ({}));
    const updated = await updateWorkspace(sql, resolved.id, { name: body.name, icon: body.icon });
    if (!updated) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${resolved.id} not found.` }, 404);
    await invalidateEdgeCache('workspaces');
    return jsonResponse({ success: true, workspace: updated });
  }
  app.patch('/api/workspaces/:id', handleWorkspaceUpdate);
  app.put('/api/workspaces/:id', handleWorkspaceUpdate);

  app.delete('/api/workspaces/:id', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    const resolved = resolveWorkspacePathId(request.params?.id);
    if (resolved.response) return resolved.response;
    const targetId = resolved.id;
    const deleted = await deleteWorkspace(sql, targetId);
    if (!deleted) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Workspace ${targetId} not found.` }, 404);
    if (targetId === workspaceId) {
      const isHttps = request?.protocol === 'https';
      reply.header('Set-Cookie', buildWorkspaceCookieHeader(DEFAULT_WORKSPACE_ID, { secure: isHttps }));
    }
    await invalidateEdgeCache();
    invalidateFolderCache();
    await Promise.resolve(invalidateGlobalPulseCache()).catch(() => {});
    return jsonResponse({
      success: true,
      deleted,
      active_workspace_id: targetId === workspaceId ? DEFAULT_WORKSPACE_ID : workspaceId
    });
  });
}
