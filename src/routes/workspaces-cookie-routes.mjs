/**
 * src/routes/workspaces-cookie-routes.mjs
 *
 * Layer-5 Unified Plural Multi-Cookie Pool Vault Fastify Routes (`/api/workspaces/cookies*`).
 * Strictly `Cache-Control: no-store`, write-only (0 secrets/hashes on wire), `WS1 === WSN` isolated.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import {
  requestContextStorage, redactSecrets, jsonResponse, invalidateEdgeCache, invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { invalidateWorkspaceSettingsBootstrapCache } from '../lib/cache-registry.mjs';
import {
  AUTO_ADAPTIVE_SHARDS_PER_COOKIE, MANUAL_SHARDS_PER_COOKIE_MIN, MANUAL_SHARDS_PER_COOKIE_MAX,
  normalizeManualShardsPerCookie, computeAutoAdaptiveShardsPerCookie, shouldWarnManualShardCapAntiBan
} from '../lib/cookie-runtime-policy.mjs';
import { Semaphore, normalizePinterestCookie } from '../utils.mjs';
import {
  DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, computeWorkspaceZoneRoutingMode,
  getWorkspaceCookieStatus, saveWorkspaceCookie, clearWorkspaceCookie, listWorkspaceCookies,
  updateWorkspaceCookie, deleteWorkspaceCookie, resolvePoolCookieById, buildZoneAGuardTelemetry
} from '../modules/workspaces/context.mjs';
import { createWorkspacePinterestAuthHooks } from '../modules/workspaces/auth-session-guard.mjs';
import { MAX_WORKSPACE_COOKIES, addWorkspaceCookie, loadWorkspaceCookiePool } from '../modules/workspaces/cookie-pool.mjs';
import { createDisconnectAbortController } from './route-bounds-helpers.mjs';
import {
  COOKIE_PROBE_TIMEOUT_MS, createPerCookieProbeTimeoutSignal,
  defaultLivePinterestCookieProbe, persistCookieProbeHealth
} from './workspaces-cookie-probe.mjs';
import { WORKSPACE_COOKIE_STATUS_200_SCHEMA, WORKSPACE_COOKIES_LIST_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const COOKIE_PROBE_CONCURRENCY = 4;

async function invalidateCookieBootstrap(workspaceId, { useFullPrefix = false } = {}) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateWorkspaceSettingsBootstrapCache(numericWid);
  if (useFullPrefix) await invalidateEdgeCache(`ws:${numericWid}:`);
  else await invalidateWorkspaceEdgeCache(numericWid).catch(() => {});
}

function validateOptionalManualShardsOverride(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'auth_max_concurrent_shards_per_cookie')) return null;
  const raw = body.auth_max_concurrent_shards_per_cookie;
  if (raw === undefined || raw === null) return null;
  const isStrictIntString = typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw);
  const normalized = (typeof raw === 'number' || isStrictIntString) ? normalizeManualShardsPerCookie(raw, null) : null;
  if (normalized === null || normalized < MANUAL_SHARDS_PER_COOKIE_MIN || normalized > MANUAL_SHARDS_PER_COOKIE_MAX) {
    return jsonResponse({
      success: false,
      error: 'BAD_REQUEST',
      message: `auth_max_concurrent_shards_per_cookie must be null (Auto Adaptive) or an integer between ${MANUAL_SHARDS_PER_COOKIE_MIN} and ${MANUAL_SHARDS_PER_COOKIE_MAX}.`
    }, 400, -1);
  }
  return null;
}

function buildCookieEnvelopeFromSummary(summary, extra = null) {
  const s = summary || {};
  const hasCookie = Boolean(s.has_cookie);
  const guestOnly = Boolean(s.guest_only_discovery === true);
  const cookieHealth = String(s.cookie_health || (hasCookie ? 'untested' : 'missing'));
  const misconfigured = s.misconfigured === true || cookieHealth === 'decrypt_failed';
  const healthyCount = Number(s.healthy_count || 0);
  const manualShards = normalizeManualShardsPerCookie(s.auth_max_concurrent_shards_per_cookie, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const autoAdaptiveShards = typeof s.auto_adaptive_shards === 'boolean' ? s.auto_adaptive_shards : manualShards === null;
  const rawEffective = Number(s.effective_shards_per_cookie);
  const effectiveShards = (Number.isInteger(rawEffective) && rawEffective >= 1)
    ? rawEffective
    : (manualShards ?? computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: healthyCount }));
  const antiBanWarning = typeof s.anti_ban_warning === 'boolean'
    ? s.anti_ban_warning
    : shouldWarnManualShardCapAntiBan({ healthyCookieCount: healthyCount, manualShardsPerCookie: manualShards });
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
    healthy_count: healthyCount,
    cooling_count: Number(s.cooling_count || 0),
    expired_count: Number(s.expired_count || 0),
    auth_max_concurrent_shards_per_cookie: manualShards,
    auto_adaptive_shards: autoAdaptiveShards,
    effective_shards_per_cookie: effectiveShards,
    anti_ban_warning: antiBanWarning,
    zone_a_guard: s.zone_a_guard || buildZoneAGuardTelemetry([]),
    ...(extra || {})
  };
}

function resolveProbeFn(env) {
  return env?.PINTEREST_COOKIE_PROBE_FN
    || requestContextStorage.getStore()?.customCtx?.pinterestCookieProbeFn
    || defaultLivePinterestCookieProbe;
}

function resolveProbeTimeoutMs(env) {
  const raw = env?.PINTEREST_COOKIE_PROBE_TIMEOUT_MS;
  return (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) > 0)
    ? Math.round(Number(raw))
    : COOKIE_PROBE_TIMEOUT_MS;
}

async function buildAbortedSingleProbeResult(sql, numericWid, env) {
  const baseSummary = await getWorkspaceCookieStatus(sql, numericWid, { env });
  return {
    isValid: false, inconclusive: true, aborted: true, cookie: null,
    envelope: buildCookieEnvelopeFromSummary(baseSummary, { is_valid: false, inconclusive: true })
  };
}

async function probeSingleResolvedCookie({ sql, workspaceId, env, resolved, signal = null, parentSignal = null, didTimeout = null }) {
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (parentSignal?.aborted || (signal?.aborted && !didTimeout?.())) return buildAbortedSingleProbeResult(sql, numericWid, env);
  if (!resolved || resolved.decryptFailed || !resolved.hasCookie) {
    const isDecryptFail = Boolean(resolved?.decryptFailed);
    const lastError = isDecryptFail ? (resolved.errorCode || 'SECRET_DECRYPT_FAILED') : 'NO_COOKIE_CONFIGURED';
    const health = isDecryptFail ? 'decrypt_failed' : 'missing';
    const probeSaved = resolved?.cookieId
      ? await persistCookieProbeHealth(sql, numericWid, resolved.cookieId, health, lastError, { env })
      : { cookie: null, summary: await getWorkspaceCookieStatus(sql, numericWid, { env }), checkedAt: new Date().toISOString() };
    await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
    const baseSummary = probeSaved.summary || await getWorkspaceCookieStatus(sql, numericWid, { env });
    const hasHealthySibling = Number(baseSummary?.pool_size || 0) > 1
      && (Number(baseSummary?.healthy_count || 0) > 0 || Number(baseSummary?.cooling_count || 0) > 0);
    const overrideMisconfigured = isDecryptFail && !hasHealthySibling;
    return {
      isValid: false, inconclusive: false, cookie: probeSaved.cookie,
      envelope: buildCookieEnvelopeFromSummary(
        {
          ...baseSummary,
          ...(overrideMisconfigured ? { misconfigured: true, has_cookie: false, cookie_health: 'decrypt_failed', cookie_last_error: lastError, zone_routing_mode: 'misconfigured_cookie_vault' } : {})
        },
        {
          preview: hasHealthySibling && baseSummary.has_cookie ? '[CONFIGURED]' : '',
          is_valid: false, inconclusive: false,
          ...(probeSaved.cookie ? { cookie: probeSaved.cookie } : {})
        }
      )
    };
  }

  const probeFn = resolveProbeFn(env);
  const authHooks = (typeof sql === 'function' && resolved.cookieId)
    ? createWorkspacePinterestAuthHooks({
        sql, workspaceId: numericWid, cookieId: resolved.cookieId, cookieSource: resolved.source,
        cookieHealth: resolved.cookieHealth, cookieCheckedAt: resolved.cookieCheckedAt, checkSharedGuard: false
      })
    : null;
  let probeRes;
  try {
    probeRes = await probeFn(resolved.rawCookie, {
      sql, workspaceId: numericWid, cookieId: resolved.cookieId, cookieSource: resolved.source, env,
      formattedCookie: normalizePinterestCookie(resolved.rawCookie, { authFlag: 1 }),
      ...(authHooks ? { authHooks } : {}),
      ...(signal ? { signal } : {})
    });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    if (parentSignal?.aborted) probeRes = { valid: false, inconclusive: true, aborted: true, status: 0, error: 'PROBE_ABORTED' };
    else if (didTimeout?.() || err?.name === 'TimeoutError') probeRes = { valid: false, inconclusive: true, aborted: false, status: 0, error: 'PROBE_TIMEOUT' };
    else if (signal?.aborted || err?.name === 'AbortError') probeRes = { valid: false, inconclusive: true, aborted: true, status: 0, error: 'PROBE_ABORTED' };
    else throw err;
  }
  if (parentSignal?.aborted || (probeRes?.aborted === true && !didTimeout?.())) return buildAbortedSingleProbeResult(sql, numericWid, env);
  if (didTimeout?.() && probeRes?.aborted === true) probeRes = { valid: false, inconclusive: true, aborted: false, status: 0, error: 'PROBE_TIMEOUT' };
  const isRateLimited = Number(probeRes?.status) === 429 || probeRes?.rateLimited === true;
  const isValid = Boolean(probeRes?.valid);
  const isInconclusive = !isValid && (probeRes?.inconclusive === true || isRateLimited);
  const targetHealth = isValid ? 'valid' : 'expired';
  const cookieLastError = isValid
    ? null
    : redactSecrets(String(probeRes?.error || (isInconclusive ? 'PROBE_INCONCLUSIVE' : 'SESSION_EXPIRED'))).slice(0, 128);
  const probeSaved = await persistCookieProbeHealth(sql, numericWid, resolved.cookieId, targetHealth, cookieLastError, {
    preserveHealth: isInconclusive, env, rateLimited: isRateLimited,
    retryAfter: probeRes?.retryAfter ?? null, retryAfterSec: probeRes?.retryAfterSec,
    cooldownPersisted: probeRes?.cooldownPersisted === true
  });
  await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
  const baseSummary = probeSaved.summary || await getWorkspaceCookieStatus(sql, numericWid, { env });
  const hasHealthySibling = Number(baseSummary?.pool_size || 0) > 1
    && (Number(baseSummary?.healthy_count || 0) > 0 || Number(baseSummary?.cooling_count || 0) > 0);
  const preserveAggregateHealth = hasHealthySibling && !isValid;

  return {
    isValid, inconclusive: isInconclusive, cookie: probeSaved.cookie,
    envelope: buildCookieEnvelopeFromSummary(baseSummary, {
      cookie_health: preserveAggregateHealth
        ? (baseSummary.cookie_health || 'valid')
        : (isInconclusive ? (probeSaved.cookieHealth || baseSummary.cookie_health || 'untested') : targetHealth),
      cookie_checked_at: preserveAggregateHealth ? (baseSummary.cookie_checked_at || probeSaved.checkedAt) : probeSaved.checkedAt,
      cookie_last_error: preserveAggregateHealth ? (baseSummary.cookie_last_error || null) : cookieLastError,
      preview: baseSummary.has_cookie ? '[CONFIGURED]' : '',
      is_valid: isValid, inconclusive: isInconclusive,
      ...(probeSaved.cookie ? { cookie: probeSaved.cookie } : {})
    })
  };
}

async function runSingleCookieProbeWithTimeout({ sql, workspaceId, env, resolved, parentSignal, timeoutMs }) {
  const perCookie = createPerCookieProbeTimeoutSignal(parentSignal, timeoutMs);
  try {
    return await probeSingleResolvedCookie({
      sql, workspaceId, env, resolved,
      signal: perCookie.signal, parentSignal, didTimeout: perCookie.didTimeout
    });
  } finally {
    perCookie.cleanup();
  }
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
    const badManual = validateOptionalManualShardsOverride(body);
    if (badManual) return badManual;
    if (body?.cookie !== undefined && body?.cookie !== null && typeof body.cookie !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'cookie must be a string.' }, 400, -1);
    }
    if (body?.label !== undefined && body?.label !== null && typeof body.label !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'label must be a string.' }, 400, -1);
    }
    if (body?.is_enabled !== undefined && typeof body.is_enabled !== 'boolean') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'is_enabled must be a boolean.' }, 400, -1);
    }
    const writeCookieFn = (body?.label !== undefined || body?.is_enabled !== undefined) ? addWorkspaceCookie : saveWorkspaceCookie;
    const saved = await writeCookieFn(sql, workspaceId, String(body?.cookie ?? '').trim(), {
      label: body?.label, is_enabled: body?.is_enabled, env
    });
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieEnvelopeFromSummary(saved, { ...(saved?.cookie ? { cookie: saved.cookie } : {}) }), successStatus, -1);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const rawStatus = Number(err?.status || err?.statusCode || 0);
    const isClientErr = rawStatus >= 400 && rawStatus < 500;
    const isKeyMissing = err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING' && rawStatus === 503;
    if (!isClientErr && !isKeyMissing) throw err;
    const msg = redactSecrets(err?.message || String(err));
    const typedErrCode = (err?.code === 'DUPLICATE_COOKIE' || err?.code === 'COOKIE_TOO_LARGE' || err?.code === 'COOKIE_POOL_LIMIT_EXCEEDED') ? err.code : msg;
    return jsonResponse({ success: false, error: typedErrCode, ...(err?.code ? { code: err.code } : {}), message: msg }, rawStatus, -1);
  }
}

export function registerWorkspaceCookieRoutes(app) {
  app.get('/api/workspaces/cookies', buildOkResponseSchema(WORKSPACE_COOKIES_LIST_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const listed = await listWorkspaceCookies(sql, workspaceId, { env });
    return jsonResponse(buildCookieEnvelopeFromSummary(listed, { cookies: Array.isArray(listed?.cookies) ? listed.cookies : [] }), 200, -1);
  });

  app.post('/api/workspaces/cookies', { schema: { response: { 201: WORKSPACE_COOKIE_STATUS_200_SCHEMA } } }, async (request, reply) => (
    handleSaveCookieRequest(request, reply, 201)
  ));

  app.delete('/api/workspaces/cookies', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const cleared = await clearWorkspaceCookie(sql, workspaceId, { env });
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieEnvelopeFromSummary(cleared, { deleted_count: Number(cleared?.deleted_count || 0) }), 200, -1);
  });

  app.post('/api/workspaces/cookies/test', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const body = await request.json().catch(() => ({}));
    const timeoutMs = resolveProbeTimeoutMs(env);
    const { controller, cleanup } = createDisconnectAbortController(request, reply);
    try {
      if (body?.cookie_id !== undefined && body?.cookie_id !== null) {
        const cid = parsePositiveWorkspaceId(body.cookie_id);
        if (!cid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer cookie_id is required.' }, 400, -1);
        const target = await resolvePoolCookieById(sql, numericWid, cid, { env });
        if (!target) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${cid} not found in workspace ${numericWid}.` }, 404, -1);
        const out = await runSingleCookieProbeWithTimeout({ sql, workspaceId: numericWid, env, resolved: target, parentSignal: controller.signal, timeoutMs });
        return jsonResponse(out.envelope, 200, -1);
      }

      const pool = await loadWorkspaceCookiePool(sql, numericWid, { env, enabledOnly: true });
      const targets = [...pool.cookies, ...(pool.decryptFailedCookies || [])].sort((a, b) => Number(a.id) - Number(b.id)).slice(0, MAX_WORKSPACE_COOKIES);
      const probeSem = new Semaphore(COOKIE_PROBE_CONCURRENCY);
      const results = [];
      await Promise.all(targets.map((slot) => probeSem.run(async () => {
        if (controller.signal.aborted) return;
        const out = await runSingleCookieProbeWithTimeout({ sql, workspaceId: numericWid, env, resolved: slot, parentSignal: controller.signal, timeoutMs });
        if (out.aborted || controller.signal.aborted) return;
        const fallbackHealth = slot.decryptFailed ? 'decrypt_failed' : (out.isValid ? 'valid' : (out.inconclusive ? (slot.cookieHealth || 'untested') : 'expired'));
        const fallbackErr = slot.decryptFailed ? (slot.errorCode || 'SECRET_DECRYPT_FAILED') : null;
        results.push({
          cookie_id: Number(slot.id), label: slot.label || '', is_valid: out.isValid, inconclusive: out.inconclusive,
          cookie_health: out.cookie?.cookie_health || fallbackHealth,
          cookie_checked_at: out.cookie?.cookie_checked_at || null,
          cookie_last_error: out.cookie?.cookie_last_error ?? fallbackErr
        });
      })));
      results.sort((a, b) => a.cookie_id - b.cookie_id);
      const summary = await getWorkspaceCookieStatus(sql, numericWid, { env });
      const allDecryptFailed = pool.cookies.length === 0 && pool.decryptFailedCount > 0;
      const effectiveSummary = allDecryptFailed
        ? { ...summary, has_cookie: false, misconfigured: true, cookie_health: 'decrypt_failed', cookie_last_error: pool.firstDecryptError || summary.cookie_last_error || 'SECRET_DECRYPT_FAILED', zone_routing_mode: 'misconfigured_cookie_vault' }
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

  app.patch('/api/workspaces/cookies/:id', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) return parsed.response;
    try {
      const body = await request.json().catch(() => ({}));
      const badManual = validateOptionalManualShardsOverride(body);
      if (badManual) return badManual;
      const updated = await updateWorkspaceCookie(sql, workspaceId, parsed.id, body, { env });
      if (!updated) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${parsed.id} not found.` }, 404, -1);
      await invalidateCookieBootstrap(workspaceId);
      return jsonResponse(buildCookieEnvelopeFromSummary(updated, { ...(updated.cookie ? { cookie: updated.cookie } : {}) }), 200, -1);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const status = Number(err?.status || err?.statusCode || 0);
      if (status < 400 || status >= 500) throw err;
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: redactSecrets(err?.message || String(err)) }, status, -1);
    }
  });

  app.delete('/api/workspaces/cookies/:id', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) return parsed.response;
    const deleted = await deleteWorkspaceCookie(sql, workspaceId, parsed.id, { env });
    if (!deleted) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${parsed.id} not found.` }, 404, -1);
    await invalidateCookieBootstrap(workspaceId);
    return jsonResponse(buildCookieEnvelopeFromSummary(deleted, { deleted_id: deleted.deleted_id }), 200, -1);
  });

  app.post('/api/workspaces/cookies/:id/test', buildOkResponseSchema(WORKSPACE_COOKIE_STATUS_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) return parsed.response;
    const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const { controller, cleanup } = createDisconnectAbortController(request, reply);
    try {
      const target = await resolvePoolCookieById(sql, numericWid, parsed.id, { env });
      if (!target) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${parsed.id} not found.` }, 404, -1);
      const out = await runSingleCookieProbeWithTimeout({
        sql, workspaceId: numericWid, env, resolved: target,
        parentSignal: controller.signal, timeoutMs: resolveProbeTimeoutMs(env)
      });
      return jsonResponse(out.envelope, 200, -1);
    } finally {
      cleanup();
    }
  });
}
