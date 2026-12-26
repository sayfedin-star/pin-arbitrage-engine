/**
 * src/routes/workspaces-cookie-routes.mjs
 *
 * Layer-5 Unified Plural Multi-Cookie Pool Vault Fastify Routes (`/api/workspaces/cookies*`).
 * Strictly `Cache-Control: no-store`, write-only (0 secrets/hashes on wire), `WS1 === WSN` isolated.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import {
  requestContextStorage,
  redactSecrets,
  jsonResponse,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { invalidateWorkspaceSettingsBootstrapCache } from '../lib/cache-registry.mjs';
import { normalizePinterestCookie } from '../utils.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  computeWorkspaceZoneRoutingMode,
  getWorkspaceCookieStatus,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  listWorkspaceCookies,
  updateWorkspaceCookie,
  deleteWorkspaceCookie,
  resolvePoolCookieById,
  buildZoneAGuardTelemetry
} from '../modules/workspaces/context.mjs';
import { MAX_WORKSPACE_COOKIES, loadWorkspaceCookiePool } from '../modules/workspaces/cookie-pool.mjs';
import { createDisconnectAbortController } from './route-bounds-helpers.mjs';
import { defaultLivePinterestCookieProbe, persistCookieProbeHealth } from './workspaces-cookie-probe.mjs';
import {
  WORKSPACE_COOKIE_STATUS_200_SCHEMA,
  WORKSPACE_COOKIES_LIST_200_SCHEMA
} from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';

async function invalidateCookieBootstrap(workspaceId, { useFullPrefix = false } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateWorkspaceSettingsBootstrapCache(numericWid);
  if (useFullPrefix) await invalidateEdgeCache(`ws:${numericWid}:`);
  else await invalidateWorkspaceEdgeCache(numericWid).catch(() => {});
}

function buildCookieEnvelopeFromSummary(summary, extra = null) {
  const s = summary || {};
  const hasCookie = Boolean(s.has_cookie);
  const guestOnly = Boolean(s.guest_only_discovery === true);
  const cookieHealth = String(s.cookie_health || (hasCookie ? 'untested' : 'missing'));
  const misconfigured = s.misconfigured === true || cookieHealth === 'decrypt_failed';
  return {
    success: true,
    workspace_id: Number(s.workspace_id || DEFAULT_WORKSPACE_ID),
    has_cookie: misconfigured ? false : hasCookie,
    is_configured: misconfigured ? false : hasCookie,
    guest_only_discovery: guestOnly,
    ...(misconfigured ? { misconfigured: true, status: 'misconfigured', error_code: String(s.cookie_last_error || 'SECRET_DECRYPT_FAILED') } : {}),
    cookie_health: cookieHealth,
    cookie_checked_at: s.cookie_checked_at || null,
    cookie_last_error: s.cookie_last_error || null,
    preview: (hasCookie && !misconfigured) ? '[CONFIGURED]' : '',
    zone_routing_mode: s.zone_routing_mode || computeWorkspaceZoneRoutingMode({ hasCookie, cookieHealth, decryptFailed: misconfigured, guestOnlyDiscovery: guestOnly }),
    pool_size: Number(s.pool_size || 0),
    enabled_count: Number(s.enabled_count || 0),
    healthy_count: Number(s.healthy_count || 0),
    cooling_count: Number(s.cooling_count || 0),
    expired_count: Number(s.expired_count || 0),
    auth_max_concurrent_shards_per_cookie: Number(s.auth_max_concurrent_shards_per_cookie ?? 4),
    zone_a_guard: s.zone_a_guard || buildZoneAGuardTelemetry([]),
    ...(extra || {})
  };
}

function resolveProbeFn(env) {
  return env?.PINTEREST_COOKIE_PROBE_FN
    || requestContextStorage.getStore()?.customCtx?.pinterestCookieProbeFn
    || defaultLivePinterestCookieProbe;
}

async function buildAbortedSingleProbeResult(sql, numericWid) {
  const baseSummary = await getWorkspaceCookieStatus(sql, numericWid);
  return {
    isValid: false,
    inconclusive: true,
    aborted: true,
    cookie: null,
    envelope: buildCookieEnvelopeFromSummary(baseSummary, {
      is_valid: false,
      inconclusive: true
    })
  };
}

async function probeSingleResolvedCookie({ sql, workspaceId, env, resolved, signal = null }) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (signal?.aborted) return buildAbortedSingleProbeResult(sql, numericWid);
  if (!resolved || resolved.decryptFailed || !resolved.hasCookie) {
    const isDecryptFail = Boolean(resolved?.decryptFailed);
    const lastError = isDecryptFail ? (resolved.errorCode || 'SECRET_DECRYPT_FAILED') : 'NO_COOKIE_CONFIGURED';
    const health = isDecryptFail ? 'decrypt_failed' : 'missing';
    const probeSaved = resolved?.cookieId
      ? await persistCookieProbeHealth(sql, numericWid, resolved.cookieId, health, lastError)
      : { cookie: null, summary: await getWorkspaceCookieStatus(sql, numericWid), checkedAt: new Date().toISOString() };
    await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
    const baseSummary = probeSaved.summary || await getWorkspaceCookieStatus(sql, numericWid);
    const hasHealthySibling = Number(baseSummary?.pool_size || 0) > 1
      && (Number(baseSummary?.healthy_count || 0) > 0 || Number(baseSummary?.cooling_count || 0) > 0);
    const overrideMisconfigured = isDecryptFail && !hasHealthySibling;
    return {
      isValid: false,
      inconclusive: false,
      cookie: probeSaved.cookie,
      envelope: buildCookieEnvelopeFromSummary(
        {
          ...baseSummary,
          ...(overrideMisconfigured ? { misconfigured: true, has_cookie: false, cookie_health: 'decrypt_failed', cookie_last_error: lastError, zone_routing_mode: 'misconfigured_cookie_vault' } : {})
        },
        {
          preview: hasHealthySibling && baseSummary.has_cookie ? '[CONFIGURED]' : '',
          is_valid: false,
          inconclusive: false,
          ...(probeSaved.cookie ? { cookie: probeSaved.cookie } : {})
        }
      )
    };
  }

  const probeFn = resolveProbeFn(env);
  let probeRes;
  try {
    probeRes = await probeFn(resolved.rawCookie, {
      workspaceId: numericWid,
      cookieId: resolved.cookieId,
      cookieSource: resolved.source,
      env,
      formattedCookie: normalizePinterestCookie(resolved.rawCookie, { authFlag: 1 }),
      ...(signal ? { signal } : {})
    });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    if (!signal?.aborted && err?.name !== 'AbortError') throw err;
    probeRes = { valid: false, inconclusive: true, aborted: true, status: 0, error: 'PROBE_ABORTED' };
  }
  if (signal?.aborted || probeRes?.aborted === true) {
    return buildAbortedSingleProbeResult(sql, numericWid);
  }
  const isValid = Boolean(probeRes?.valid);
  const isInconclusive = !isValid && probeRes?.inconclusive === true;
  const targetHealth = isValid ? 'valid' : 'expired';
  const cookieLastError = isValid
    ? null
    : redactSecrets(String(probeRes?.error || (isInconclusive ? 'PROBE_INCONCLUSIVE' : 'SESSION_EXPIRED'))).slice(0, 128);
  const probeSaved = await persistCookieProbeHealth(sql, numericWid, resolved.cookieId, targetHealth, cookieLastError, { preserveHealth: isInconclusive });
  await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
  const baseSummary = probeSaved.summary || await getWorkspaceCookieStatus(sql, numericWid);
  const hasHealthySibling = Number(baseSummary?.pool_size || 0) > 1
    && (Number(baseSummary?.healthy_count || 0) > 0 || Number(baseSummary?.cooling_count || 0) > 0);
  const preserveAggregateHealth = hasHealthySibling && !isValid;

  return {
    isValid,
    inconclusive: isInconclusive,
    cookie: probeSaved.cookie,
    envelope: buildCookieEnvelopeFromSummary(baseSummary, {
      cookie_health: preserveAggregateHealth
        ? (baseSummary.cookie_health || 'valid')
        : (isInconclusive ? (probeSaved.cookieHealth || baseSummary.cookie_health || 'untested') : targetHealth),
      cookie_checked_at: preserveAggregateHealth ? (baseSummary.cookie_checked_at || probeSaved.checkedAt) : probeSaved.checkedAt,
      cookie_last_error: preserveAggregateHealth ? (baseSummary.cookie_last_error || null) : cookieLastError,
      preview: baseSummary.has_cookie ? '[CONFIGURED]' : '',
      is_valid: isValid,
      inconclusive: isInconclusive,
      ...(probeSaved.cookie ? { cookie: probeSaved.cookie } : {})
    })
  };
}

function parseCookiePathId(raw) {
  const id = parsePositiveWorkspaceId(raw);
  if (!id) {
    return { response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer cookie id is required.' }, 400, -1) };
  }
  return { id };
}

async function handleSaveCookieRequest(request, reply, successStatus = 201) {
  const { sql, workspaceId, env } = request.paeApi;
  reply.header('Cache-Control', NO_STORE_HEADER);
  try {
    const body = await request.json().catch(() => ({}));
    if (body?.cookie !== undefined && body?.cookie !== null && typeof body.cookie !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'cookie must be a string.' }, 400, -1);
    }
    if (body?.label !== undefined && body?.label !== null && typeof body.label !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'label must be a string.' }, 400, -1);
    }
    if (body?.is_enabled !== undefined && typeof body.is_enabled !== 'boolean') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'is_enabled must be a boolean.' }, 400, -1);
    }
    const saved = await saveWorkspaceCookie(sql, workspaceId, String(body?.cookie ?? '').trim(), {
      label: body?.label,
      is_enabled: body?.is_enabled,
      env
    });
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieEnvelopeFromSummary(saved, {
      ...(saved?.cookie ? { cookie: saved.cookie } : {})
    }), successStatus, -1);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const rawStatus = Number(err?.status || err?.statusCode || 0);
    const isClientErr = rawStatus >= 400 && rawStatus < 500;
    const isKeyMissing = err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING' && rawStatus === 503;
    if (!isClientErr && !isKeyMissing) throw err;
    const msg = redactSecrets(err?.message || String(err));
    const typedErrCode = (err?.code === 'DUPLICATE_COOKIE' || err?.code === 'COOKIE_TOO_LARGE' || err?.code === 'COOKIE_POOL_LIMIT_EXCEEDED')
      ? err.code
      : msg;
    return jsonResponse({
      success: false,
      error: typedErrCode,
      ...(err?.code ? { code: err.code } : {}),
      message: msg
    }, rawStatus, -1);
  }
}

export function registerWorkspaceCookieRoutes(app) {
  // GET /api/workspaces/cookies — live AES-256-GCM decrypt-verified pool list + aggregate summary
  app.get('/api/workspaces/cookies', buildOkResponseSchema(WORKSPACE_COOKIES_LIST_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const listed = await listWorkspaceCookies(sql, workspaceId, { env });
    return jsonResponse(buildCookieEnvelopeFromSummary(listed, {
      cookies: Array.isArray(listed?.cookies) ? listed.cookies : []
    }), 200, -1);
  });

  // POST /api/workspaces/cookies — add a new encrypted cookie to the pool (201)
  app.post('/api/workspaces/cookies', { schema: { response: { 201: WORKSPACE_COOKIE_STATUS_200_SCHEMA } } }, async (request, reply) => (
    handleSaveCookieRequest(request, reply, 201)
  ));

  // DELETE /api/workspaces/cookies — clear entire workspace cookie pool
  app.delete('/api/workspaces/cookies', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const cleared = await clearWorkspaceCookie(sql, workspaceId);
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieEnvelopeFromSummary(cleared, {
      deleted_count: Number(cleared?.deleted_count || 0)
    }), 200, -1);
  });

  // POST /api/workspaces/cookies/test — live probe (all enabled by default, or specific cookie_id)
  app.post('/api/workspaces/cookies/test', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const body = await request.json().catch(() => ({}));

    const { controller, cleanup } = createDisconnectAbortController(request, reply);
    try {
      if (body?.cookie_id !== undefined && body?.cookie_id !== null) {
        const cid = parsePositiveWorkspaceId(body.cookie_id);
        if (!cid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer cookie_id is required.' }, 400, -1);
        const target = await resolvePoolCookieById(sql, numericWid, cid, { env });
        if (!target) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${cid} not found in workspace ${numericWid}.` }, 404, -1);
        const out = await probeSingleResolvedCookie({ sql, workspaceId: numericWid, env, resolved: target, signal: controller.signal });
        return jsonResponse(out.envelope, 200, -1);
      }

      const pool = await loadWorkspaceCookiePool(sql, numericWid, { env, enabledOnly: true });
      const targets = [...pool.cookies, ...(pool.decryptFailedCookies || [])]
        .sort((a, b) => Number(a.id) - Number(b.id))
        .slice(0, MAX_WORKSPACE_COOKIES);
      const results = [];
      for (const slot of targets) {
        if (controller.signal.aborted) break;
        const out = await probeSingleResolvedCookie({ sql, workspaceId: numericWid, env, resolved: slot, signal: controller.signal });
        if (out.aborted || controller.signal.aborted) break;
        const fallbackHealth = slot.decryptFailed ? 'decrypt_failed' : (out.isValid ? 'valid' : (out.inconclusive ? (slot.cookieHealth || 'untested') : 'expired'));
        const fallbackErr = slot.decryptFailed ? (slot.errorCode || 'SECRET_DECRYPT_FAILED') : null;
        results.push({
          cookie_id: slot.id,
          label: slot.label || '',
          is_valid: out.isValid,
          inconclusive: out.inconclusive,
          cookie_health: out.cookie?.cookie_health || fallbackHealth,
          cookie_checked_at: out.cookie?.cookie_checked_at || null,
          cookie_last_error: out.cookie?.cookie_last_error ?? fallbackErr
        });
      }
      const summary = await getWorkspaceCookieStatus(sql, numericWid);
      const allDecryptFailed = pool.cookies.length === 0 && pool.decryptFailedCount > 0;
      const effectiveSummary = allDecryptFailed
        ? {
            ...summary,
            has_cookie: false,
            misconfigured: true,
            cookie_health: 'decrypt_failed',
            cookie_last_error: pool.firstDecryptError || summary.cookie_last_error || 'SECRET_DECRYPT_FAILED',
            zone_routing_mode: 'misconfigured_cookie_vault'
          }
        : summary;
      return jsonResponse(buildCookieEnvelopeFromSummary(effectiveSummary, {
        ...(allDecryptFailed ? { status: 'misconfigured', error_code: pool.firstDecryptError || 'SECRET_DECRYPT_FAILED' } : {}),
        is_valid: results.some((r) => r.is_valid),
        inconclusive: results.length > 0 && results.every((r) => r.inconclusive),
        results
      }), 200, -1);
    } finally {
      cleanup();
    }
  });

  // PATCH /api/workspaces/cookies/:id — update label and/or is_enabled
  app.patch('/api/workspaces/cookies/:id', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) return parsed.response;
    try {
      const body = await request.json().catch(() => ({}));
      const updated = await updateWorkspaceCookie(sql, workspaceId, parsed.id, body);
      if (!updated) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${parsed.id} not found.` }, 404, -1);
      }
      await invalidateCookieBootstrap(workspaceId);
      return jsonResponse(buildCookieEnvelopeFromSummary(updated, {
        ...(updated.cookie ? { cookie: updated.cookie } : {})
      }), 200, -1);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const status = Number(err?.status || err?.statusCode || 0);
      if (status < 400 || status >= 500) throw err;
      const msg = redactSecrets(err?.message || String(err));
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: msg }, status, -1);
    }
  });

  // DELETE /api/workspaces/cookies/:id — remove a single cookie from the pool
  app.delete('/api/workspaces/cookies/:id', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) return parsed.response;
    const deleted = await deleteWorkspaceCookie(sql, workspaceId, parsed.id);
    if (!deleted) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${parsed.id} not found.` }, 404, -1);
    }
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieEnvelopeFromSummary(deleted, {
      deleted_id: deleted.deleted_id
    }), 200, -1);
  });

  // POST /api/workspaces/cookies/:id/test — live health probe for a single pool cookie
  app.post('/api/workspaces/cookies/:id/test', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) return parsed.response;
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const { controller, cleanup } = createDisconnectAbortController(request, reply);
    try {
      const target = await resolvePoolCookieById(sql, numericWid, parsed.id, { env });
      if (!target) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${parsed.id} not found.` }, 404, -1);
      }
      const out = await probeSingleResolvedCookie({ sql, workspaceId: numericWid, env, resolved: target, signal: controller.signal });
      return jsonResponse(out.envelope, 200, -1);
    } finally {
      cleanup();
    }
  });
}
