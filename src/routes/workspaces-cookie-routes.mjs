/**
 * src/routes/workspaces-cookie-routes.mjs
 *
 * Layer-5 Unified Plural Multi-Cookie Pool Vault Fastify Routes (`/api/workspaces/cookies*`).
 * Strictly `Cache-Control: no-store`, write-only (0 secrets/hashes on wire), `WS1 === WSN` isolated.
 * Zero-VPS-Egress SSOT: live Pinterest probes dispatch async via `cookie-probe.yml` (HTTP 202) in production.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { isVpsRuntimeZeroAuthEgress } from '../core/pinterest/client-transport.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import {
  requestContextStorage, redactSecrets, jsonResponse, invalidateEdgeCache, invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { invalidateWorkspaceSettingsBootstrapCache } from '../lib/cache-registry.mjs';
import {
  AUTO_ADAPTIVE_SHARDS_PER_COOKIE, MANUAL_SHARDS_PER_COOKIE_MIN, MANUAL_SHARDS_PER_COOKIE_MAX,
  normalizeManualShardsPerCookie, computeAutoAdaptiveShardsPerCookie, shouldWarnManualShardCapAntiBan
} from '../lib/cookie-runtime-policy.mjs';
import {
  DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, computeWorkspaceZoneRoutingMode,
  resolveEffectiveExecutionMode, getWorkspaceCookieStatus, saveWorkspaceCookie, clearWorkspaceCookie,
  listWorkspaceCookies, updateWorkspaceCookie, deleteWorkspaceCookie, resolvePoolCookieById, buildZoneAGuardTelemetry
} from '../modules/workspaces/context.mjs';
import { addWorkspaceCookie, loadWorkspaceCookiePool } from '../modules/workspaces/cookie-pool.mjs';
import {
  COOKIE_PROBE_TIMEOUT_MS, MAX_LIVE_PROBE_POOL_SIZE, defaultLivePinterestCookieProbe,
  persistCookieProbeHealth, executeWorkspaceCookiePoolProbe
} from '../modules/workspaces/cookie-probe.mjs';
import { applyOvernightCollisionGuard } from '../modules/overnight/overnight-collision-guard.mjs';
import { createDisconnectAbortController } from './route-bounds-helpers.mjs';
import {
  WORKSPACE_COOKIE_STATUS_200_SCHEMA, WORKSPACE_COOKIE_PROBE_202_SCHEMA, WORKSPACE_COOKIES_LIST_200_SCHEMA
} from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const COOKIE_PROBE_RESPONSE_SCHEMA = {
  schema: { response: { 200: WORKSPACE_COOKIE_STATUS_200_SCHEMA, 202: WORKSPACE_COOKIE_PROBE_202_SCHEMA } }
};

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
  const isStrictInt = typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw);
  const norm = (typeof raw === 'number' || isStrictInt) ? normalizeManualShardsPerCookie(raw, null) : null;
  if (norm === null || norm < MANUAL_SHARDS_PER_COOKIE_MIN || norm > MANUAL_SHARDS_PER_COOKIE_MAX) {
    return jsonResponse({
      success: false, error: 'BAD_REQUEST',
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
    ? rawEffective : (manualShards ?? computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: healthyCount }));
  const antiBanWarning = typeof s.anti_ban_warning === 'boolean'
    ? s.anti_ban_warning : shouldWarnManualShardCapAntiBan({ healthyCookieCount: healthyCount, manualShardsPerCookie: manualShards });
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
    pool_size: Number(s.pool_size || 0), enabled_count: Number(s.enabled_count || 0),
    healthy_count: healthyCount, cooling_count: Number(s.cooling_count || 0), expired_count: Number(s.expired_count || 0),
    auth_max_concurrent_shards_per_cookie: manualShards, auto_adaptive_shards: autoAdaptiveShards,
    effective_shards_per_cookie: effectiveShards, anti_ban_warning: antiBanWarning,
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
    ? Math.round(Number(raw)) : COOKIE_PROBE_TIMEOUT_MS;
}

function buildSingleDirectProbeEnvelope(out) {
  const baseSummary = out.summary || {};
  if (out.aborted) return buildCookieEnvelopeFromSummary(baseSummary, { is_valid: false, inconclusive: true });
  const hasHealthySibling = Number(baseSummary?.pool_size || 0) > 1
    && (Number(baseSummary?.healthy_count || 0) > 0 || Number(baseSummary?.cooling_count || 0) > 0);
  if (out.isDecryptFail || out.targetHealth === 'missing') {
    const overrideMisc = out.isDecryptFail && !hasHealthySibling;
    return buildCookieEnvelopeFromSummary(
      overrideMisc ? {
        ...baseSummary, misconfigured: true, has_cookie: false, cookie_health: 'decrypt_failed',
        cookie_last_error: out.cookieLastError, zone_routing_mode: 'misconfigured_cookie_vault'
      } : baseSummary,
      { preview: hasHealthySibling && baseSummary.has_cookie ? '[CONFIGURED]' : '', is_valid: false, inconclusive: false, ...(out.cookie ? { cookie: out.cookie } : {}) }
    );
  }
  const preserveAgg = hasHealthySibling && !out.isValid;
  return buildCookieEnvelopeFromSummary(baseSummary, {
    cookie_health: preserveAgg ? (baseSummary.cookie_health || 'valid') : (out.inconclusive ? (out.cookieHealth || baseSummary.cookie_health || 'untested') : out.targetHealth),
    cookie_checked_at: preserveAgg ? (baseSummary.cookie_checked_at || out.checkedAt) : out.checkedAt,
    cookie_last_error: preserveAgg ? (baseSummary.cookie_last_error || null) : out.cookieLastError,
    preview: baseSummary.has_cookie ? '[CONFIGURED]' : '', is_valid: out.isValid, inconclusive: out.inconclusive,
    ...(out.cookie ? { cookie: out.cookie } : {})
  });
}

async function dispatchFleetCookieProbe({ sql, numericWid, targetCookieId, env, reply, body }) {
  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (!githubToken || !githubRepo) {
    const code = !githubToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING';
    return jsonResponse({
      success: false, error: code, code,
      message: !githubToken ? 'GITHUB_TOKEN or GITHUB_PAT is required to dispatch cookie-probe.yml.' : 'Missing GITHUB_REPOSITORY in environment.'
    }, 503, -1);
  }

  const overnightGuard = await applyOvernightCollisionGuard(sql, {
    workflow: 'cookie_probe', workflowFile: 'cookie-probe.yml', triggerSource: 'manual',
    workspaceId: numericWid, isScoped: true, requestedShards: 1, isZoneA: true,
    force: body?.force === true || body?.force === 'true'
  }, reply);
  if (overnightGuard.blocked) return overnightGuard.response;

  const probeRequestedAt = new Date().toISOString();
  const dispatch = await dispatchGitHubWorkflow(env, {
    workflowFile: 'cookie-probe.yml', allowPat: true,
    inputs: { workspace_id: String(numericWid), ...(targetCookieId ? { cookie_id: String(targetCookieId) } : {}) }
  });
  if (!dispatch.ok) {
    const code = dispatch.missingToken ? 'GITHUB_TOKEN_MISSING' : (dispatch.code || 'DISPATCH_FAILED');
    return jsonResponse({
      success: false, error: code, code,
      message: redactSecrets(dispatch.error || 'Failed to dispatch cookie-probe.yml.')
    }, dispatch.missingToken ? 503 : (dispatch.status || 502), -1);
  }

  const statusPayload = await getWorkspaceCookieStatus(sql, numericWid, { env });
  return jsonResponse(buildCookieEnvelopeFromSummary(statusPayload, {
    queued: true, execution_mode: 'fleet', workflow: 'cookie-probe.yml',
    probe_requested_at: probeRequestedAt, target_cookie_id: targetCookieId,
    ...(overnightGuard.decision?.overnight_active ? { overnight_active: true, shard_cap: overnightGuard.decision.shard_cap } : {}),
    message: targetCookieId ? `Queued Fleet cookie probe for cookie #${targetCookieId}.` : 'Queued Fleet cookie pool probe.'
  }), 202, -1);
}

async function handleCookieProbeRequest(request, reply, explicitPathCookieId = null) {
  const { sql, workspaceId, env } = request.paeApi;
  reply.header('Cache-Control', NO_STORE_HEADER);
  const numericWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const body = await request.json().catch(() => ({}));

  let targetCookieId = explicitPathCookieId;
  if (targetCookieId === null && body?.cookie_id !== undefined && body?.cookie_id !== null && body?.cookie_id !== '') {
    const cid = parsePositiveWorkspaceId(body.cookie_id);
    if (!cid) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer cookie_id is required.' }, 400, -1);
    targetCookieId = cid;
  }

  let effectiveMode;
  try {
    effectiveMode = resolveEffectiveExecutionMode({ requestedMode: body?.execution_mode ?? null, env });
  } catch (err) {
    return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400, -1);
  }
  const allowDirect = effectiveMode === 'direct' && !isVpsRuntimeZeroAuthEgress(env);
  const timeoutMs = resolveProbeTimeoutMs(env);
  const { controller, cleanup } = createDisconnectAbortController(request, reply);

  try {
    if (targetCookieId !== null) {
      const target = await resolvePoolCookieById(sql, numericWid, targetCookieId, { env });
      if (!target) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Cookie ${targetCookieId} not found in workspace ${numericWid}.` }, 404, -1);

      // Local synchronous HTTP 200 fast-return on decrypt_failed / missing (0 network & 0 GHA calls)
      if (target.decryptFailed || !target.hasCookie) {
        if (controller.signal.aborted) {
          return jsonResponse(buildCookieEnvelopeFromSummary(await getWorkspaceCookieStatus(sql, numericWid, { env }), { is_valid: false, inconclusive: true }), 200, -1);
        }
        const isDecryptFail = Boolean(target.decryptFailed);
        const lastError = isDecryptFail ? (target.errorCode || 'SECRET_DECRYPT_FAILED') : 'NO_COOKIE_CONFIGURED';
        const health = isDecryptFail ? 'decrypt_failed' : 'missing';
        const saved = await persistCookieProbeHealth(sql, numericWid, target.cookieId, health, lastError, { env });
        await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
        return jsonResponse(buildSingleDirectProbeEnvelope({
          aborted: false, isValid: false, inconclusive: false, isDecryptFail,
          targetHealth: health, cookieLastError: lastError, checkedAt: saved.checkedAt,
          cookie: saved.cookie, summary: saved.summary || await getWorkspaceCookieStatus(sql, numericWid, { env })
        }), 200, -1);
      }

      if (!allowDirect) return await dispatchFleetCookieProbe({ sql, numericWid, targetCookieId, env, reply, body });
      const out = await executeWorkspaceCookiePoolProbe(sql, {
        workspaceId: numericWid, targetCookieId, env, probeFn: resolveProbeFn(env),
        signal: controller.signal, timeoutMs, preloadedTarget: target
      });
      if (!out.aborted) await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
      return jsonResponse(buildSingleDirectProbeEnvelope(out), 200, -1);
    }

    const pool = await loadWorkspaceCookiePool(sql, numericWid, { env, enabledOnly: true });
    const targets = [...(pool.cookies || []), ...(pool.decryptFailedCookies || [])]
      .sort((a, b) => Number(a.id) - Number(b.id)).slice(0, MAX_LIVE_PROBE_POOL_SIZE);

    if (targets.length === 0) {
      return jsonResponse(buildCookieEnvelopeFromSummary(await getWorkspaceCookieStatus(sql, numericWid, { env }), { is_valid: false, inconclusive: false, results: [] }), 200, -1);
    }

    // Local synchronous HTTP 200 fast-return when ALL enabled cookies fail AES-256-GCM decryption
    if (pool.cookies.length === 0 && pool.decryptFailedCount > 0) {
      const results = [];
      if (!controller.signal.aborted) {
        for (const slot of targets) {
          if (controller.signal.aborted) break;
          const lastError = slot.errorCode || 'SECRET_DECRYPT_FAILED';
          const saved = await persistCookieProbeHealth(sql, numericWid, slot.cookieId, 'decrypt_failed', lastError, { env });
          results.push({
            cookie_id: Number(slot.id), label: slot.label || '', is_valid: false, inconclusive: false,
            cookie_health: saved.cookie?.cookie_health || 'decrypt_failed',
            cookie_checked_at: saved.cookie?.cookie_checked_at || saved.checkedAt || null,
            cookie_last_error: saved.cookie?.cookie_last_error ?? lastError
          });
        }
        if (results.length > 0) await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
      }
      const summary = await getWorkspaceCookieStatus(sql, numericWid, { env });
      const errCode = pool.firstDecryptError || summary.cookie_last_error || 'SECRET_DECRYPT_FAILED';
      return jsonResponse(buildCookieEnvelopeFromSummary({
        ...summary, has_cookie: false, misconfigured: true, cookie_health: 'decrypt_failed',
        cookie_last_error: errCode, zone_routing_mode: 'misconfigured_cookie_vault'
      }, { status: 'misconfigured', error_code: errCode, is_valid: false, inconclusive: false, results }), 200, -1);
    }

    if (!allowDirect) return await dispatchFleetCookieProbe({ sql, numericWid, targetCookieId: null, env, reply, body });
    const out = await executeWorkspaceCookiePoolProbe(sql, {
      workspaceId: numericWid, targetCookieId: null, env, probeFn: resolveProbeFn(env),
      signal: controller.signal, timeoutMs, preloadedPool: pool
    });
    if (!controller.signal.aborted && out.results.length > 0) await invalidateCookieBootstrap(numericWid, { useFullPrefix: true });
    return jsonResponse(buildCookieEnvelopeFromSummary(out.summary, { is_valid: out.isValid, inconclusive: out.inconclusive, results: out.results }), 200, -1);
  } finally {
    cleanup();
  }
}

function parseCookiePathId(raw) {
  const id = parsePositiveWorkspaceId(raw);
  return id ? { id } : { response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer cookie id is required.' }, 400, -1) };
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
    const saved = await writeCookieFn(sql, workspaceId, String(body?.cookie ?? '').trim(), { label: body?.label, is_enabled: body?.is_enabled, env });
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

  app.post('/api/workspaces/cookies/test', COOKIE_PROBE_RESPONSE_SCHEMA, async (request, reply) => (
    handleCookieProbeRequest(request, reply, null)
  ));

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

  app.post('/api/workspaces/cookies/:id/test', COOKIE_PROBE_RESPONSE_SCHEMA, async (request, reply) => {
    const parsed = parseCookiePathId(request.params?.id);
    if (parsed.response) { reply.header('Cache-Control', NO_STORE_HEADER); return parsed.response; }
    return handleCookieProbeRequest(request, reply, parsed.id);
  });
}
