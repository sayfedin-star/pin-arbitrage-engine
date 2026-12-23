/**
 * workers/wake-shield/src/origin-proxy.mjs
 *
 * Layer-1 origin wake-up orchestration (InstaBox Free-Tier compliant: 60s `edge-wake-`
 * idempotency keys, `/resume` with `/start` fallback, transitional-state non-interference,
 * HTTP 429 Retry-After & HTTP 409 conflict/cooldown handling), throttled metadata inspection,
 * internal shield-probe health polling, and authenticated reverse-proxy forwarder.
 */

import {
  buildNoStoreJsonHeaders, buildNoStoreHtmlHeaders, cancelBodySafely, parseRetryAfterSeconds
} from './crypto-auth.mjs';
import { renderWakingHtml, renderOriginTimeoutHtml } from './templates.mjs';

const TUNNEL_DOWN_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);
const TRANSITIONAL_STATES = new Set(['pausing', 'suspending', 'stopping', 'resuming', 'starting']);
const RESUME_STATES = new Set(['paused', 'suspended']);
const RESUME_FALLBACK_STATUSES = new Set([400, 404, 405, 422, 501]);

const HEALTH_PROBE_TIMEOUT_MS = 3500;
const NAV_INITIAL_TIMEOUT_MS = 5000;
const ORIGIN_FULL_TIMEOUT_MS = 15000;
const WAKE_THROTTLE_MS = 15000;
const MAX_EDGE_BACKOFF_MS = 60000;

const EDGE_AUTH_HEADER = 'x-pae-edge-auth';
const EDGE_AUTH_COOKIE = 'cookie';
const EDGE_AUTH_API_KEY = 'api_key';
const EDGE_AUTH_SHIELD_PROBE = 'shield_probe';

let nextWakeAllowedAt = 0;
let lastWakeResult = null;
let lastMetaCheckAt = 0;
let lastMetaState = null;

export function resetWakeOrchestratorState() {
  nextWakeAllowedAt = 0;
  lastWakeResult = null;
  lastMetaCheckAt = 0;
  lastMetaState = null;
}

export function buildEdgeWakeIdempotencyKey(machineId, nowMs = Date.now()) {
  return `edge-wake-${machineId}-${Math.floor(nowMs / 60000)}`;
}

function recordWakeResult(now, fields, backoffMs = WAKE_THROTTLE_MS) {
  const result = {
    triggered: false, httpStatus: 200, operationId: null, state: 'resuming', phase: 'booting',
    runtimeReady: false, errorCode: null, errorMessage: null, retryAfterSeconds: null, ...fields
  };
  nextWakeAllowedAt = now + Math.max(1000, Math.min(MAX_EDGE_BACKOFF_MS, backoffMs));
  lastWakeResult = result;
  return result;
}

function normalizeMachineId(machineId) {
  if (typeof machineId !== 'string' || /[\r\n\0]/.test(machineId)) return '';
  const trimmed = machineId.trim();
  return (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\?#\s]/.test(trimmed)) ? '' : trimmed;
}

async function fetchMachineMeta(machineId, apiKey, now) {
  const cleanId = normalizeMachineId(machineId);
  if (!cleanId || !apiKey) return { ok: false, status: 0 };
  let res;
  try {
    res = await fetch(`https://api.instabox.sh/v1/machines/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(3500)
    });
    const data = await res.json().catch(() => ({}));
    await cancelBodySafely(res);
    if (res.status === 429) {
      return {
        ok: false, status: 429,
        retryAfterSeconds: parseRetryAfterSeconds(res.headers.get('Retry-After'), data, now) || 5,
        errorCode: data?.error?.code || 'rate_limited',
        errorMessage: data?.error?.message || 'Rate limited by InstaBox API'
      };
    }
    if (!res.ok) return { ok: false, status: res.status };
    const rawState = String(data?.state || '').trim().toLowerCase();
    const rawCooldownUntil = data?.cooldownUntil || null;
    const cdMs = rawCooldownUntil ? Date.parse(rawCooldownUntil) : NaN;
    const isInActiveCooldown = Number.isFinite(cdMs) && cdMs > now;
    return {
      ok: true, status: res.status, rawState, runtimeReady: Boolean(data?.runtime?.ready),
      operationId: data?.operationId || null, isInActiveCooldown,
      cooldownUntil: isInActiveCooldown ? rawCooldownUntil : null,
      cooldownRetrySec: isInActiveCooldown ? Math.max(1, Math.ceil((cdMs - now) / 1000)) : null
    };
  } catch (_) {
    await cancelBodySafely(res);
    return { ok: false, status: 0 };
  }
}

async function postWakeAction(machineId, apiKey, action, idempotencyKey) {
  const res = await fetch(`https://api.instabox.sh/v1/machines/${encodeURIComponent(machineId)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey, Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(5000)
  });
  const data = await res.json().catch(() => ({}));
  await cancelBodySafely(res);
  return { res, data };
}

async function pollConflictOperation(opId, apiKey) {
  let opRes;
  try {
    opRes = await fetch(`https://api.instabox.sh/v1/operations/${encodeURIComponent(opId)}?wait=2s`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(3500)
    });
    const opData = opRes.ok ? await opRes.json().catch(() => ({})) : {};
    await cancelBodySafely(opRes);
    return opData;
  } catch (_) {
    await cancelBodySafely(opRes);
    return {};
  }
}

export async function triggerInstaBoxWake(machineId, apiKey, { force = false, machineState = null } = {}) {
  const cleanMachineId = normalizeMachineId(machineId);
  if (!cleanMachineId) {
    return { triggered: false, state: 'resuming', phase: 'no_machine_id', errorCode: 'missing_machine_id' };
  }
  if (!apiKey) return { triggered: false, state: 'resuming', phase: 'no_api_key' };

  const now = Date.now();
  if (!force && lastWakeResult && now < nextWakeAllowedAt) return lastWakeResult;

  let resolvedState = machineState ? String(machineState).trim().toLowerCase() : '';
  if (!resolvedState) {
    const meta = await fetchMachineMeta(cleanMachineId, apiKey, now);
    if (meta.status === 429) {
      return recordWakeResult(now, {
        httpStatus: 429, phase: 'rate_limited', errorCode: meta.errorCode,
        errorMessage: meta.errorMessage, retryAfterSeconds: meta.retryAfterSeconds
      }, meta.retryAfterSeconds * 1000);
    }
    if (meta.ok) {
      if (meta.isInActiveCooldown) {
        return recordWakeResult(now, {
          state: 'cooldown', phase: 'machine_cooldown', errorCode: 'machine_cooldown',
          errorMessage: 'Machine in cooldown window', retryAfterSeconds: meta.cooldownRetrySec
        }, meta.cooldownRetrySec * 1000);
      }
      if (meta.rawState === 'running') {
        return recordWakeResult(now, {
          state: 'running', phase: meta.runtimeReady ? 'waiting_tunnel' : 'starting_services',
          runtimeReady: meta.runtimeReady, retryAfterSeconds: 3
        });
      }
      if (TRANSITIONAL_STATES.has(meta.rawState)) {
        return recordWakeResult(now, {
          operationId: meta.operationId, state: meta.rawState, phase: meta.rawState, retryAfterSeconds: 3
        }, 5000);
      }
      resolvedState = meta.rawState;
    }
  }

  if (TRANSITIONAL_STATES.has(resolvedState)) {
    return recordWakeResult(now, { state: resolvedState, phase: resolvedState, retryAfterSeconds: 3 }, 5000);
  }

  const idempotencyKey = buildEdgeWakeIdempotencyKey(cleanMachineId, now);
  const preferResume = resolvedState !== 'stopped';
  try {
    let { res, data } = await postWakeAction(cleanMachineId, apiKey, preferResume ? 'resume' : 'start', idempotencyKey);
    if (preferResume && !res.ok && RESUME_FALLBACK_STATUSES.has(res.status)) {
      ({ res, data } = await postWakeAction(cleanMachineId, apiKey, 'start', idempotencyKey));
    }

    if (res.ok) {
      return recordWakeResult(now, {
        triggered: true, httpStatus: res.status, operationId: data?.id || null,
        state: data?.machine?.state || data?.state || 'resuming', phase: data?.phase || 'booting',
        runtimeReady: Boolean(data?.machine?.runtime?.ready)
      });
    }

    const errObj = data?.error || {};
    const parsedRetry = parseRetryAfterSeconds(res.headers.get('Retry-After'), data, now);
    if (res.status === 429) {
      const retrySec = parsedRetry || 5;
      return recordWakeResult(now, {
        httpStatus: 429, operationId: errObj.operationId || null, phase: 'rate_limited',
        errorCode: errObj.code || 'rate_limited', errorMessage: errObj.message || null, retryAfterSeconds: retrySec
      }, retrySec * 1000);
    }

    const isCooldown = errObj.code === 'machine_cooldown' || (res.status === 409 && Boolean(data?.cooldownUntil || errObj.cooldownUntil));
    if (res.status === 409 && !isCooldown) {
      const opId = errObj.operationId || data?.operationId || data?.id || null;
      const opData = opId ? await pollConflictOperation(opId, apiKey) : {};
      return recordWakeResult(now, {
        httpStatus: 409, operationId: opId,
        state: opData?.machine?.state || 'resuming', phase: opData?.state || errObj.code || 'operation_conflict',
        runtimeReady: Boolean(opData?.machine?.runtime?.ready), errorCode: errObj.code || 'operation_conflict',
        errorMessage: errObj.message || null, retryAfterSeconds: parsedRetry || 3
      }, 5000);
    }

    const retrySec = isCooldown ? (parsedRetry || 60) : parsedRetry;
    return recordWakeResult(now, {
      httpStatus: res.status, operationId: errObj.operationId || null,
      state: isCooldown ? 'cooldown' : 'resuming',
      phase: isCooldown ? 'machine_cooldown' : (errObj.code || `http_${res.status}`),
      errorCode: isCooldown ? 'machine_cooldown' : (errObj.code || null),
      errorMessage: errObj.message || null, retryAfterSeconds: retrySec
    }, retrySec ? retrySec * 1000 : WAKE_THROTTLE_MS);
  } catch (err) {
    return {
      triggered: false, state: 'resuming', phase: 'dispatch_retry', errorCode: null,
      errorMessage: err?.message || 'Network error contacting InstaBox API', retryAfterSeconds: null
    };
  }
}

async function getThrottledInstaBoxMeta(machineId, apiKey, ctx) {
  if (!apiKey) return lastWakeResult || null;
  const cleanMachineId = normalizeMachineId(machineId);
  if (!cleanMachineId) {
    return lastWakeResult || { state: 'resuming', phase: 'no_machine_id', errorCode: 'missing_machine_id' };
  }
  const now = Date.now();
  if (lastMetaState && (now - lastMetaCheckAt < 5500)) return lastMetaState;

  const meta = await fetchMachineMeta(cleanMachineId, apiKey, now);
  if (meta.status === 429) {
    lastMetaState = {
      state: 'resuming', phase: 'rate_limited', runtimeReady: false, cooldownUntil: null,
      errorCode: meta.errorCode, retryAfterSeconds: meta.retryAfterSeconds
    };
    lastMetaCheckAt = now;
    return lastMetaState;
  }
  if (meta.ok) {
    const rawState = meta.rawState || 'resuming';
    if ((RESUME_STATES.has(rawState) || rawState === 'stopped') && !meta.isInActiveCooldown) {
      const wakePromise = triggerInstaBoxWake(cleanMachineId, apiKey, { machineState: rawState });
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(wakePromise);
    }
    lastMetaState = {
      state: meta.isInActiveCooldown ? 'cooldown' : rawState,
      phase: meta.isInActiveCooldown ? 'machine_cooldown' : (meta.runtimeReady ? 'waiting_tunnel' : rawState),
      runtimeReady: meta.runtimeReady, cooldownUntil: meta.cooldownUntil,
      errorCode: meta.isInActiveCooldown ? 'machine_cooldown' : (lastWakeResult?.errorCode || null),
      retryAfterSeconds: meta.cooldownRetrySec || lastWakeResult?.retryAfterSeconds || null
    };
    lastMetaCheckAt = now;
    return lastMetaState;
  }
  return lastMetaState || lastWakeResult || null;
}

function buildOriginProxyHeaders(request, { authSource, secretKeyToInject }) {
  const originHeaders = new Headers(request.headers);
  if (secretKeyToInject) originHeaders.set('x-api-key', secretKeyToInject);
  else if (authSource === 'cookie') originHeaders.delete('x-api-key');
  originHeaders.set(EDGE_AUTH_HEADER, authSource === 'cookie' ? EDGE_AUTH_COOKIE : EDGE_AUTH_API_KEY);
  return originHeaders;
}

async function probeOriginHealth(origin, secretKeyToInject) {
  let healthRes;
  try {
    const healthHeaders = new Headers({ accept: 'application/json', [EDGE_AUTH_HEADER]: EDGE_AUTH_SHIELD_PROBE });
    if (secretKeyToInject) healthHeaders.set('x-api-key', secretKeyToInject);
    healthRes = await fetch(new Request(new URL('/api/health', origin).toString(), {
      method: 'GET', headers: healthHeaders, signal: AbortSignal.timeout(2500)
    }));
    const isReady = Boolean(healthRes?.ok);
    await cancelBodySafely(healthRes);
    return isReady;
  } catch (_) {
    await cancelBodySafely(healthRes);
    return false;
  }
}

export async function handleWakeStatusRequest({ url, machineId, apiKey, secretKeyToInject, ctx }) {
  if (await probeOriginHealth(url.origin, secretKeyToInject)) {
    return new Response(JSON.stringify({ ready: true, state: 'running', phase: 'ready' }), {
      status: 200, headers: buildNoStoreJsonHeaders()
    });
  }
  const meta = url.searchParams.get('meta') === '1'
    ? await getThrottledInstaBoxMeta(machineId, apiKey, ctx)
    : (lastMetaState || lastWakeResult);
  return new Response(JSON.stringify({
    ready: false, state: meta?.state || 'resuming', phase: meta?.phase || 'booting',
    runtimeReady: Boolean(meta?.runtimeReady), cooldownUntil: meta?.cooldownUntil || null,
    errorCode: meta?.errorCode || null, retryAfterSeconds: meta?.retryAfterSeconds || null
  }), { status: 200, headers: buildNoStoreJsonHeaders() });
}

export function isWebSocketUpgradeRequest(request) {
  return String(request?.headers?.get('upgrade') || '').trim().toLowerCase() === 'websocket';
}

export async function forwardAuthorizedOriginRequest({
  request, url, methodUpper, authSource, machineId, apiKey, secretKeyToInject, ctx
}) {
  const originHeaders = buildOriginProxyHeaders(request, { authSource, secretKeyToInject });
  let response;
  let isDown = false;

  const acceptHeader = request.headers.get('accept') || '';
  const isApi = url.pathname.startsWith('/api/');
  const isHealthProbe = url.pathname === '/api/health';
  const isWebSocketUpgrade = isWebSocketUpgradeRequest(request);
  const isBrowserNavigation = !isApi && !isWebSocketUpgrade && (
    request.mode === 'navigate' || acceptHeader.includes('text/html') ||
    ((methodUpper === 'GET' || methodUpper === 'HEAD') && !acceptHeader.includes('application/json'))
  );
  const timeoutMs = isWebSocketUpgrade
    ? ORIGIN_FULL_TIMEOUT_MS
    : (isHealthProbe ? HEALTH_PROBE_TIMEOUT_MS : (isBrowserNavigation ? NAV_INITIAL_TIMEOUT_MS : ORIGIN_FULL_TIMEOUT_MS));

  const handshakeAc = new AbortController();
  const handshakeTimer = setTimeout(() => handshakeAc.abort(), timeoutMs);
  try {
    response = await fetch(new Request(request, { headers: originHeaders, signal: handshakeAc.signal }));
    if (TUNNEL_DOWN_STATUSES.has(response.status)) isDown = true;
  } catch (_) {
    isDown = true;
  } finally {
    clearTimeout(handshakeTimer);
  }
  if (!isDown && response) return response;

  const vpsAwake = (!isHealthProbe && !isWebSocketUpgrade) ? await probeOriginHealth(url.origin, secretKeyToInject) : false;
  if (vpsAwake) {
    let effectiveTimeoutMs = timeoutMs;
    const canRetrySafe = !isWebSocketUpgrade && (methodUpper === 'GET' || methodUpper === 'HEAD') &&
      (!response || TUNNEL_DOWN_STATUSES.has(response.status));
    if (canRetrySafe) {
      await cancelBodySafely(response);
      effectiveTimeoutMs = ORIGIN_FULL_TIMEOUT_MS;
      try {
        const retryResponse = await fetch(new Request(request, { headers: originHeaders, signal: AbortSignal.timeout(ORIGIN_FULL_TIMEOUT_MS) }));
        if (retryResponse) return retryResponse;
      } catch (_) { response = null; }
    }
    if (response) return response;
    if (isApi || isWebSocketUpgrade || acceptHeader.includes('application/json')) {
      return new Response(JSON.stringify({
        success: false, error: 'GATEWAY_TIMEOUT',
        message: `Origin request to '${url.pathname}' timed out after ${effectiveTimeoutMs}ms, but VPS instance is awake and healthy.`
      }), { status: 504, headers: buildNoStoreJsonHeaders() });
    }
    return new Response(renderOriginTimeoutHtml(effectiveTimeoutMs), { status: 504, headers: buildNoStoreHtmlHeaders() });
  }

  await cancelBodySafely(response);

  let wakeInfo = lastWakeResult;
  if (apiKey) {
    const isHtmlVisit = !isApi && !isWebSocketUpgrade && !acceptHeader.includes('application/json');
    if (isHtmlVisit || !normalizeMachineId(machineId)) {
      wakeInfo = await triggerInstaBoxWake(machineId, apiKey);
    } else {
      const wakePromise = triggerInstaBoxWake(machineId, apiKey);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(wakePromise);
      else wakeInfo = await wakePromise;
    }
  }

  if (isApi || isWebSocketUpgrade || acceptHeader.includes('application/json')) {
    const retrySec = wakeInfo?.retryAfterSeconds || 3;
    const isCooldown = wakeInfo?.errorCode === 'machine_cooldown';
    return new Response(JSON.stringify({
      success: false, error: isCooldown ? 'MACHINE_COOLDOWN' : 'INSTANCE_WAKING',
      status: wakeInfo?.state || 'resuming', phase: wakeInfo?.phase || 'booting',
      errorCode: wakeInfo?.errorCode || null,
      message: isCooldown
        ? `PAE instance is in mandatory max-run cooldown. Retry in ${retrySec}s.`
        : `PAE dedicated instance is waking up from idle state. Retry in ${retrySec} seconds.`,
      retryAfter: retrySec
    }), { status: 503, headers: buildNoStoreJsonHeaders({ 'Retry-After': String(retrySec) }) });
  }
  return new Response(renderWakingHtml(wakeInfo), { status: 200, headers: buildNoStoreHtmlHeaders() });
}
