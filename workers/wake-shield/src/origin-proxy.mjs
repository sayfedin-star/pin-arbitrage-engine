/**
 * workers/wake-shield/src/origin-proxy.mjs
 *
 * Layer-1 origin wake-up orchestration, throttled InstaBox metadata inspection,
 * internal shield-probe health polling, and authenticated reverse-proxy forwarder
 * with unconditional anti-spoofing `x-pae-edge-auth` provenance header stamping.
 */

import { buildNoStoreJsonHeaders, buildNoStoreHtmlHeaders, cancelBodySafely } from './crypto-auth.mjs';
import { renderWakingHtml, renderOriginTimeoutHtml } from './templates.mjs';

export const MACHINE_ID = 'm_agq2t32m5xv5joj67rqoze5h4u';

const TUNNEL_DOWN_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);
const HEALTH_PROBE_TIMEOUT_MS = 3500;
const NAV_INITIAL_TIMEOUT_MS = 5000;
const ORIGIN_FULL_TIMEOUT_MS = 15000;

const EDGE_AUTH_HEADER = 'x-pae-edge-auth';
const EDGE_AUTH_COOKIE = 'cookie';
const EDGE_AUTH_API_KEY = 'api_key';
const EDGE_AUTH_SHIELD_PROBE = 'shield_probe';

let lastWakeAt = 0;
let lastWakeResult = null;
let lastMetaCheckAt = 0;
let lastMetaState = null;

export function resetWakeOrchestratorState() {
  lastWakeAt = 0;
  lastWakeResult = null;
  lastMetaCheckAt = 0;
  lastMetaState = null;
}

/**
 * Triggers InstaBox machine start/resume in compliance with InstaBox OpenAPI 3.1.0:
 * - Route: POST /v1/machines/{id}/start
 * - Header: Idempotency-Key (20s time-bucketed)
 * - Body: JSON.stringify({})
 */
export async function triggerInstaBoxWake(machineId, apiKey, { force = false } = {}) {
  if (!apiKey) {
    return { triggered: false, state: 'resuming', phase: 'no_api_key' };
  }

  const now = Date.now();
  if (!force && lastWakeResult && (now - lastWakeAt < 15000)) {
    return lastWakeResult;
  }

  const idempotencyBucket = Math.floor(now / 20000);
  const idempotencyKey = `wake-${machineId}-${idempotencyBucket}`;

  let res;
  try {
    res = await fetch(`https://api.instabox.sh/v1/machines/${machineId}/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(5000)
    });

    const data = await res.json().catch(() => ({}));
    await cancelBodySafely(res);
    if (res.ok) {
      lastWakeResult = {
        triggered: true,
        httpStatus: res.status,
        operationId: data?.id || null,
        state: data?.machine?.state || data?.state || 'resuming',
        phase: data?.phase || 'booting',
        runtimeReady: Boolean(data?.machine?.runtime?.ready),
        errorCode: null,
        errorMessage: null,
        retryAfterSeconds: null
      };
    } else {
      const errObj = data?.error || {};
      const retryHeader = Number(res.headers.get('Retry-After'));
      lastWakeResult = {
        triggered: false,
        httpStatus: res.status,
        operationId: errObj.operationId || null,
        state: errObj.code === 'machine_cooldown' ? 'cooldown' : 'resuming',
        phase: errObj.code || `http_${res.status}`,
        runtimeReady: false,
        errorCode: errObj.code || null,
        errorMessage: errObj.message || null,
        retryAfterSeconds: errObj.retryAfterSeconds || (Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null)
      };
    }
    lastWakeAt = now;
    return lastWakeResult;
  } catch (err) {
    await cancelBodySafely(res);
    return {
      triggered: false,
      state: 'resuming',
      phase: 'dispatch_retry',
      errorCode: null,
      errorMessage: err?.message || 'Network error contacting InstaBox API',
      retryAfterSeconds: null
    };
  }
}

/**
 * Throttled metadata check (at most once every 5.5s per isolate).
 * Only invoked when browser explicitly requests `/api/shield-wake-status?meta=1`.
 */
async function getThrottledInstaBoxMeta(machineId, apiKey, ctx) {
  if (!apiKey) return lastWakeResult || null;

  const now = Date.now();
  if (lastMetaState && (now - lastMetaCheckAt < 5500)) {
    return lastMetaState;
  }

  let res;
  try {
    res = await fetch(`https://api.instabox.sh/v1/machines/${machineId}`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(3500)
    });

    if (res.ok) {
      const machine = await res.json().catch(() => ({}));
      const rawState = machine?.state || 'resuming';
      const runtimeReady = Boolean(machine?.runtime?.ready);
      const rawCooldownUntil = machine?.cooldownUntil || null;
      const cooldownMs = rawCooldownUntil ? Date.parse(rawCooldownUntil) : NaN;
      const isInActiveCooldown = Number.isFinite(cooldownMs) && cooldownMs > now;
      const cooldownUntil = isInActiveCooldown ? rawCooldownUntil : null;
      const cooldownRetrySec = isInActiveCooldown ? Math.max(1, Math.ceil((cooldownMs - now) / 1000)) : null;

      if ((rawState === 'suspended' || rawState === 'stopped') && !isInActiveCooldown) {
        const wakePromise = triggerInstaBoxWake(machineId, apiKey);
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(wakePromise);
        }
      }

      lastMetaState = {
        state: isInActiveCooldown ? 'cooldown' : rawState,
        phase: isInActiveCooldown ? 'machine_cooldown' : (runtimeReady ? 'waiting_tunnel' : rawState),
        runtimeReady,
        cooldownUntil,
        errorCode: isInActiveCooldown ? 'machine_cooldown' : (lastWakeResult?.errorCode || null),
        retryAfterSeconds: cooldownRetrySec || lastWakeResult?.retryAfterSeconds || null
      };
      lastMetaCheckAt = now;
      return lastMetaState;
    }
    await cancelBodySafely(res);
  } catch (_) {
    await cancelBodySafely(res);
  }

  return lastMetaState || lastWakeResult || null;
}

/**
 * Builds outbound origin headers with unconditional anti-spoofing `x-pae-edge-auth`
 * and `x-api-key` overwrites so client-supplied headers can never forge provenance.
 */
function buildOriginProxyHeaders(request, { authSource, secretKeyToInject }) {
  const originHeaders = new Headers(request.headers);
  if (secretKeyToInject) {
    originHeaders.set('x-api-key', secretKeyToInject);
  } else if (authSource === 'cookie') {
    originHeaders.delete('x-api-key');
  }
  originHeaders.set(
    EDGE_AUTH_HEADER,
    authSource === 'cookie' ? EDGE_AUTH_COOKIE : EDGE_AUTH_API_KEY
  );
  return originHeaders;
}

/**
 * Internal edge-to-origin `/api/health` readiness probe stamped with the canonical
 * internal `shield_probe` provenance marker (shared by wake-status and tunnel polls).
 */
async function probeOriginHealth(origin, secretKeyToInject) {
  let healthRes;
  try {
    const healthUrl = new URL('/api/health', origin);
    const healthHeaders = new Headers({
      accept: 'application/json',
      [EDGE_AUTH_HEADER]: EDGE_AUTH_SHIELD_PROBE
    });
    if (secretKeyToInject) {
      healthHeaders.set('x-api-key', secretKeyToInject);
    }
    const healthReq = new Request(healthUrl.toString(), {
      method: 'GET',
      headers: healthHeaders,
      signal: AbortSignal.timeout(2500)
    });
    healthRes = await fetch(healthReq);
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
    return new Response(JSON.stringify({
      ready: true,
      state: 'running',
      phase: 'ready'
    }), {
      status: 200,
      headers: buildNoStoreJsonHeaders()
    });
  }

  const wantMeta = url.searchParams.get('meta') === '1';
  const meta = wantMeta
    ? await getThrottledInstaBoxMeta(machineId, apiKey, ctx)
    : (lastMetaState || lastWakeResult);

  return new Response(JSON.stringify({
    ready: false,
    state: meta?.state || 'resuming',
    phase: meta?.phase || 'booting',
    runtimeReady: Boolean(meta?.runtimeReady),
    cooldownUntil: meta?.cooldownUntil || null,
    errorCode: meta?.errorCode || null,
    retryAfterSeconds: meta?.retryAfterSeconds || null
  }), {
    status: 200,
    headers: buildNoStoreJsonHeaders()
  });
}

export function isWebSocketUpgradeRequest(request) {
  return String(request?.headers?.get('upgrade') || '').trim().toLowerCase() === 'websocket';
}

export async function forwardAuthorizedOriginRequest({
  request,
  url,
  methodUpper,
  authSource,
  machineId,
  apiKey,
  secretKeyToInject,
  ctx
}) {
  const originHeaders = buildOriginProxyHeaders(request, { authSource, secretKeyToInject });

  let response;
  let isDown = false;

  const acceptHeader = request.headers.get('accept') || '';
  const isApi = url.pathname.startsWith('/api/');
  const isHealthProbe = url.pathname === '/api/health';
  const isWebSocketUpgrade = isWebSocketUpgradeRequest(request);
  const isBrowserNavigation = !isApi && !isWebSocketUpgrade && (
    request.mode === 'navigate' ||
    acceptHeader.includes('text/html') ||
    ((methodUpper === 'GET' || methodUpper === 'HEAD') && !acceptHeader.includes('application/json'))
  );
  const timeoutMs = isWebSocketUpgrade
    ? ORIGIN_FULL_TIMEOUT_MS
    : (isHealthProbe ? HEALTH_PROBE_TIMEOUT_MS : (isBrowserNavigation ? NAV_INITIAL_TIMEOUT_MS : ORIGIN_FULL_TIMEOUT_MS));

  const handshakeAc = new AbortController();
  const handshakeTimer = setTimeout(() => handshakeAc.abort(), timeoutMs);
  try {
    const originRequest = new Request(request, {
      headers: originHeaders,
      signal: handshakeAc.signal
    });
    response = await fetch(originRequest);
    if (TUNNEL_DOWN_STATUSES.has(response.status)) {
      isDown = true;
    }
  } catch (_) {
    isDown = true;
  } finally {
    clearTimeout(handshakeTimer);
  }

  if (!isDown && response) {
    return response;
  }

  const vpsAwake = (!isHealthProbe && !isWebSocketUpgrade) ? await probeOriginHealth(url.origin, secretKeyToInject) : false;

  if (vpsAwake) {
    let effectiveTimeoutMs = timeoutMs;
    const canRetrySafeRequest = !isWebSocketUpgrade && (methodUpper === 'GET' || methodUpper === 'HEAD') && (
      !response || TUNNEL_DOWN_STATUSES.has(response.status)
    );

    if (canRetrySafeRequest) {
      await cancelBodySafely(response);
      effectiveTimeoutMs = ORIGIN_FULL_TIMEOUT_MS;
      try {
        const retryRequest = new Request(request, {
          headers: originHeaders,
          signal: AbortSignal.timeout(ORIGIN_FULL_TIMEOUT_MS)
        });
        const retryResponse = await fetch(retryRequest);
        if (retryResponse) {
          return retryResponse;
        }
      } catch (_) {
        response = null;
      }
    }

    if (response) {
      return response;
    }
    const isJsonRequest = isApi || isWebSocketUpgrade || acceptHeader.includes('application/json');
    if (isJsonRequest) {
      return new Response(JSON.stringify({
        success: false,
        error: 'GATEWAY_TIMEOUT',
        message: `Origin request to '${url.pathname}' timed out after ${effectiveTimeoutMs}ms, but VPS instance is awake and healthy.`
      }), {
        status: 504,
        headers: buildNoStoreJsonHeaders()
      });
    }
    return new Response(renderOriginTimeoutHtml(effectiveTimeoutMs), {
      status: 504,
      headers: buildNoStoreHtmlHeaders()
    });
  }

  // Machine is asleep -> cancel unread tunnel-down response body before waking
  await cancelBodySafely(response);

  let wakeInfo = lastWakeResult;
  if (apiKey) {
    const isHtmlVisit = !isApi && !isWebSocketUpgrade && !acceptHeader.includes('application/json');
    if (isHtmlVisit) {
      wakeInfo = await triggerInstaBoxWake(machineId, apiKey);
    } else {
      const wakePromise = triggerInstaBoxWake(machineId, apiKey);
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(wakePromise);
      } else {
        wakeInfo = await wakePromise;
      }
    }
  }

  if (isApi || isWebSocketUpgrade || acceptHeader.includes('application/json')) {
    const retrySec = wakeInfo?.retryAfterSeconds || 3;
    const isCooldown = wakeInfo?.errorCode === 'machine_cooldown';
    return new Response(JSON.stringify({
      success: false,
      error: isCooldown ? 'MACHINE_COOLDOWN' : 'INSTANCE_WAKING',
      status: wakeInfo?.state || 'resuming',
      phase: wakeInfo?.phase || 'booting',
      errorCode: wakeInfo?.errorCode || null,
      message: isCooldown
        ? `PAE instance is in mandatory max-run cooldown. Retry in ${retrySec}s.`
        : 'PAE dedicated instance is waking up from idle state. Retry in 3 seconds.',
      retryAfter: retrySec
    }), {
      status: 503,
      headers: buildNoStoreJsonHeaders({ 'Retry-After': String(retrySec) })
    });
  }

  return new Response(renderWakingHtml(wakeInfo), {
    status: 200,
    headers: buildNoStoreHtmlHeaders()
  });
}
