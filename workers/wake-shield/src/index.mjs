/**
 * Pin Arbitrage Engine (PAE) - Cloudflare Edge Auto-Wake Shield & Access Gate
 *
 * Entry barrel and top-level request router (`workers/wake-shield/src/index.mjs`):
 * 1. ZERO-TRUST ACCESS GATE:
 *    - Issues HMAC-SHA256 expiring cookies (`<expUnixSec>.<hmacSha256Hex>`) with SameSite=Strict.
 *    - Enforces per-IP PIN brute-force rate limiting via `ShieldRateLimiter` Durable Object.
 *    - Enforces same-origin CSRF validation on mutating cookie-authenticated requests BEFORE
 *      injecting `x-api-key` or waking/proxying the origin.
 *    - Unconditionally overwrites `x-pae-edge-auth` (`cookie` vs `api_key`, and `shield_probe`
 *      on internal `/api/health` readiness probes) to defeat provenance header spoofing.
 * 2. PROACTIVE & RESILIENT AUTO-WAKE SHIELD:
 *    - Enforces fast timeouts on origin tunnel requests and catches 502/503/504/520-530.
 *    - Wakes paused/suspended InstaBox VMs via `POST /v1/machines/:id/resume` (safe `/start`
 *      fallback) and stopped VMs via `POST /v1/machines/:id/start` with 60s `edge-wake-` keys.
 */

import {
  AUTH_COOKIE_NAME,
  COOKIE_MAX_AGE,
  WAKE_SHIELD_REV_HEADER,
  WAKE_SHIELD_CRON_READY_HEADER,
  WAKE_SHIELD_PROTOCOL_REV,
  SECURITY_HEADERS,
  withWakeShieldRevHeader,
  buildNoStoreJsonHeaders,
  buildNoStoreHtmlHeaders,
  isSameOriginCsrfValid,
  timingSafeEqualWebCrypto,
  timingSafeIncludes,
  issueShieldCookieToken,
  verifyShieldCookieToken,
  parseCookie,
  resolveSafeLogoutLocation
} from './crypto-auth.mjs';
import {
  ShieldRateLimiter,
  resetPinFailureStore,
  getClientIpKey,
  checkPinRateLimit,
  recordPinFailure,
  clearPinFailures
} from './rate-limiter.mjs';
import {
  serializeSafeJsonForScript,
  renderAuthGateHtml,
  renderWakingHtml,
  renderLogoutConfirmHtml,
  renderOriginTimeoutHtml
} from './templates.mjs';
import {
  resetWakeOrchestratorState,
  triggerInstaBoxWake,
  handleWakeStatusRequest,
  isWebSocketUpgradeRequest,
  forwardAuthorizedOriginRequest
} from './origin-proxy.mjs';
import { handleScheduledOvernightTrigger, isScheduledCronReady } from './scheduled-cron.mjs';

export {
  ShieldRateLimiter,
  WAKE_SHIELD_REV_HEADER,
  WAKE_SHIELD_CRON_READY_HEADER,
  WAKE_SHIELD_PROTOCOL_REV,
  issueShieldCookieToken,
  verifyShieldCookieToken,
  serializeSafeJsonForScript,
  renderWakingHtml,
  renderLogoutConfirmHtml,
  renderOriginTimeoutHtml
};

export function _resetWakeShieldState() {
  resetWakeOrchestratorState();
  resetPinFailureStore();
}

function handleLogoutRequest(request, url, methodUpper) {
  if (methodUpper === 'GET' || methodUpper === 'HEAD') {
    const logoutAccept = (request.headers.get('accept') || '').toLowerCase();
    const isApiOrJsonLogout = url.pathname.startsWith('/api/') || logoutAccept.includes('application/json');
    if (!isApiOrJsonLogout) {
      return new Response(methodUpper === 'HEAD' ? null : renderLogoutConfirmHtml(), {
        status: 200,
        headers: buildNoStoreHtmlHeaders()
      });
    }
    return new Response(JSON.stringify({
      success: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Logout requires a same-origin POST request.'
    }), {
      status: 405,
      headers: buildNoStoreJsonHeaders({ Allow: 'POST' })
    });
  }
  if (methodUpper !== 'POST') {
    return new Response(JSON.stringify({
      success: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Logout requires a same-origin POST request.'
    }), {
      status: 405,
      headers: buildNoStoreJsonHeaders({ Allow: 'POST' })
    });
  }
  if (!isSameOriginCsrfValid(request, url)) {
    return new Response(JSON.stringify({
      success: false,
      error: 'FORBIDDEN',
      message: 'Cross-origin logout request rejected by Edge CSRF gate.'
    }), {
      status: 403,
      headers: buildNoStoreJsonHeaders()
    });
  }
  const cleanLocation = resolveSafeLogoutLocation(url);
  return new Response(null, {
    status: 302,
    headers: {
      'Location': cleanLocation,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...SECURITY_HEADERS,
      'Set-Cookie': `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`
    }
  });
}

async function handlePinAuthRequest({ request, env, ctx, validPins, machineId, apiKey, nowMs }) {
  const ipKey = getClientIpKey(request);
  const rateCheck = await checkPinRateLimit(ipKey, nowMs, env);
  if (rateCheck.serviceUnavailable) {
    return new Response(JSON.stringify({
      success: false,
      error: 'RATE_LIMIT_UNAVAILABLE',
      message: 'Edge PIN rate limiter is temporarily unavailable. Please retry shortly.',
      retryAfter: rateCheck.retryAfterSec
    }), {
      status: 503,
      headers: buildNoStoreJsonHeaders({ 'Retry-After': String(rateCheck.retryAfterSec) })
    });
  }
  if (rateCheck.limited) {
    return new Response(JSON.stringify({
      success: false,
      error: 'TOO_MANY_ATTEMPTS',
      message: `Too many failed PIN attempts. Retry after ${rateCheck.retryAfterSec} seconds.`,
      retryAfter: rateCheck.retryAfterSec
    }), {
      status: 429,
      headers: buildNoStoreJsonHeaders({ 'Retry-After': String(rateCheck.retryAfterSec) })
    });
  }

  try {
    const body = await request.json();
    const pinAttempt = typeof body?.pin === 'string' ? body.pin.trim() : '';
    if (pinAttempt && (await timingSafeIncludes(pinAttempt, validPins))) {
      await clearPinFailures(ipKey, env);
      const token = await issueShieldCookieToken(validPins[0], nowMs, COOKIE_MAX_AGE);
      if (apiKey && machineId) {
        const wakePromise = triggerInstaBoxWake(machineId, apiKey);
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(wakePromise);
        }
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: buildNoStoreJsonHeaders({
          'Set-Cookie': `${AUTH_COOKIE_NAME}=${token}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Strict; Secure`
        })
      });
    }

    await recordPinFailure(ipKey, nowMs, env);
    return new Response(JSON.stringify({ success: false, error: 'Invalid access PIN' }), {
      status: 401,
      headers: buildNoStoreJsonHeaders()
    });
  } catch (_) {
    return new Response(JSON.stringify({ success: false, error: 'Malformed request' }), {
      status: 400,
      headers: buildNoStoreJsonHeaders()
    });
  }
}

export default {
  async fetch(request, env, ctx) {
    const rawMachineId = env?.INSTABOX_MACHINE_ID ? String(env.INSTABOX_MACHINE_ID) : '';
    const machineId = /[\r\n\0]/.test(rawMachineId) ? '' : rawMachineId.trim();
    const apiKey = env?.INSTABOX_API_KEY;
    const nowMs = Date.now();

    // Fail-closed: require explicit SHIELD_PIN or API_SECRET_KEY in Worker environment,
    // reject misconfigured deployments where SHIELD_PIN === API_SECRET_KEY, and strictly
    // isolate human browser PIN auth from API_SECRET_KEY whenever SHIELD_PIN is configured.
    const dedicatedPin = env.SHIELD_PIN ? String(env.SHIELD_PIN).trim() : '';
    const machineApiKey = env.API_SECRET_KEY ? String(env.API_SECRET_KEY) : '';
    const validPins = dedicatedPin ? [dedicatedPin] : (machineApiKey ? [machineApiKey] : []);
    const headerApiKeys = machineApiKey ? [machineApiKey] : [];
    if (validPins.length === 0) {
      return new Response(JSON.stringify({
        success: false,
        error: 'AUTH_NOT_CONFIGURED',
        message: 'Wake Shield misconfigured: SHIELD_PIN or API_SECRET_KEY is required.'
      }), {
        status: 503,
        headers: buildNoStoreJsonHeaders()
      });
    }
    if (
      dedicatedPin &&
      machineApiKey &&
      (await timingSafeEqualWebCrypto(dedicatedPin, machineApiKey))
    ) {
      return new Response(JSON.stringify({
        success: false,
        error: 'AUTH_MISCONFIGURED',
        message: 'Wake Shield misconfigured: SHIELD_PIN and API_SECRET_KEY must be distinct secrets.'
      }), {
        status: 503,
        headers: buildNoStoreJsonHeaders()
      });
    }

    const url = new URL(request.url);
    const methodUpper = (request.method || 'GET').toUpperCase();

    // A. Logout handler (?logout=true or /logout) — POST + CSRF only
    if (url.searchParams.get('logout') === 'true' || url.pathname === '/logout') {
      return handleLogoutRequest(request, url, methodUpper);
    }

    // B. AJAX PIN submission (POST /api/shield-auth) with DO/KV/isolate rate limit
    if (methodUpper === 'POST' && url.pathname === '/api/shield-auth') {
      return handlePinAuthRequest({ request, env, ctx, validPins, machineId, apiKey, nowMs });
    }

    // C. Authentication verification (distinguish machine API-key header vs browser shield cookie)
    let isAuthorized = false;
    let authSource = null;

    const headerApiKey = request.headers.get('x-api-key') || '';
    const authHeader = request.headers.get('Authorization') || '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';

    if (
      (headerApiKey && (await timingSafeIncludes(headerApiKey, headerApiKeys))) ||
      (bearerToken && (await timingSafeIncludes(bearerToken, headerApiKeys)))
    ) {
      isAuthorized = true;
      authSource = 'header';
    } else {
      const clientToken = parseCookie(request, AUTH_COOKIE_NAME);
      if (clientToken && (await verifyShieldCookieToken(clientToken, validPins, nowMs))) {
        isAuthorized = true;
        authSource = 'cookie';
      }
    }

    // D. Access denied — stop here without waking or contacting origin
    if (!isAuthorized) {
      const acceptHeader = request.headers.get('accept') || '';
      if (url.pathname.startsWith('/api/') || isWebSocketUpgradeRequest(request) || acceptHeader.includes('application/json')) {
        return new Response(JSON.stringify({
          success: false,
          error: 'UNAUTHORIZED',
          message: 'Cloudflare Edge Access Gate: Valid PIN or API Secret Key required.'
        }), {
          status: 401,
          headers: buildNoStoreJsonHeaders()
        });
      }
      return new Response(renderAuthGateHtml(), {
        status: 401,
        headers: buildNoStoreHtmlHeaders()
      });
    }

    // E. Strict same-origin CSRF gate on mutating cookie-authenticated requests
    const isSafeMethod = methodUpper === 'GET' || methodUpper === 'HEAD' || methodUpper === 'OPTIONS';
    if (authSource === 'cookie' && !isSafeMethod && !isSameOriginCsrfValid(request, url)) {
      return new Response(JSON.stringify({
        success: false,
        error: 'FORBIDDEN',
        message: 'Cross-origin mutating request rejected by Edge CSRF gate.'
      }), {
        status: 403,
        headers: buildNoStoreJsonHeaders()
      });
    }

    const secretKeyToInject = env.API_SECRET_KEY ? String(env.API_SECRET_KEY) : '';

    // F. Dedicated wake polling endpoint (GET /api/shield-wake-status)
    if (url.pathname === '/api/shield-wake-status') {
      return handleWakeStatusRequest({ url, machineId, apiKey, secretKeyToInject, ctx });
    }

    // G. Operator authorized -> forward with unconditional provenance stamp & auto-wake fallback
    return withWakeShieldRevHeader(await forwardAuthorizedOriginRequest({
      request,
      url,
      methodUpper,
      authSource,
      machineId,
      apiKey,
      secretKeyToInject,
      ctx
    }), {
      cronReady: authSource === 'header' ? (isScheduledCronReady(env) ? '1' : '0') : undefined
    });
  },

  async scheduled(controller, env, ctx) {
    return await handleScheduledOvernightTrigger(controller, env, ctx);
  }
};
