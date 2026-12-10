/**
 * Pure HTTP Security, Context, Caching & Response Utilities
 *
 * Framework-agnostic primitives shared across Fastify routes, plugins,
 * and services. Strictly decoupled from scraper/domain clients.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createEdgeCachePrimitives } from './edge-cache.mjs';
import { appendVaryHeader } from './compression.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker,
  buildCircuitBreakerErrorPayload
} from './circuit-breaker-guard.mjs';
import { isValidPinId, clampLimit, normalizePath } from '../lib/validators.mjs';
import {
  CSRF_HEADER_NAME,
  timingSafeEqualStr,
  resolveRuntimeEnvMode,
  verifyApiAuthentication
} from './auth-gate.mjs';

export {
  isValidPinId,
  clampLimit,
  normalizePath,
  timingSafeEqualStr,
  resolveRuntimeEnvMode,
  verifyApiAuthentication,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker
};

export const requestContextStorage = new AsyncLocalStorage();
globalThis.__requestContextStorage = requestContextStorage;

const CORS_ALLOW_HEADERS = `Content-Type, Authorization, x-api-key, ${CSRF_HEADER_NAME}, x-workspace-id`;

// [INVARIANT: RESERVED-SYSTEM-SLUGS-SSOT]
// Expanded reserved slugs registry synchronized across router and UI to prevent route swallowing
export const RESERVED_KEYWORD_SLUGS = new Set([
  'discovery', 'discovery-hub', 'folders', 'folder', 'campaign-folders', 'export', 'sync',
  'batch', 'api', 'add', 'manage', 'import', 'domains', 'domain', 'keywords', 'keyword',
  'accounts', 'creators', 'creator', 'pinarchive', 'fleet', 'pin', 'pins', 'board', 'boards',
  'feed', 'search', 'topics', 'all-pins', 'winning-pins', 'links', 'overview',
  'dashboard', 'related-pins', 'related_pins', 'seeds', 'intersections', 'archive', 'explorer',
  'settings', 'admin', 'health', 'favicon.ico', 'robots.txt', 'assets', 'static', 'vendor', 'pulse', '24h',
  'newborn', 'radar', 'discover', 'campaigns', 'watchlist', 'login', 'logout'
]);

// Zero-Trust Security & Credential Redaction Sanitizer
export function redactSecrets(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/(Bearer\s+)[A-Za-z0-9_.+/=-]{12,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/\bibk_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_INSTABOX_KEY]')
    .replace(/(gh[pousr]_[A-Za-z0-9_]{20,})/gi, '[REDACTED_GH_TOKEN]')
    .replace(/(github_pat_[A-Za-z0-9_]{20,})/gi, '[REDACTED_GH_PAT]')
    .replace(/(_pinterest_sess=)(?:"[^"]*"|'[^']*'|[^;\s"']+)/gi, '$1[REDACTED_COOKIE]')
    .replace(/([?&](?:password|token|secret|apiKey|api_key|shield_pin|session_hmac_secret|api_secret_key_prev)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\b((?:password|passwd|pwd|shield_pin|session_hmac_secret|api_secret_key_prev|api_secret_key|admin_key|internal_ingest_key|instabox_api_key|github_token|cookie_encryption_key_prev|cookie_encryption_key|cf_access_client_secret|x-api-key)\s*[=:]\s*)[^\s,;'"&]+/gi, '$1[REDACTED]');
}

let defaultBackgroundQueue = null;
const drainableBackgroundQueues = new Set();

export function registerDefaultBackgroundQueue(queue) {
  defaultBackgroundQueue = queue;
}

export function registerDrainableQueue(queue) {
  if (queue && typeof queue.drain === 'function') {
    drainableBackgroundQueues.add(queue);
  }
}

export async function drainRegisteredQueues(timeoutMs = 4000, options = {}) {
  for (const queue of drainableBackgroundQueues) {
    await queue.drain(timeoutMs, options);
  }
}

export function safeWaitUntil(promiseOrCtx, explicitPromiseOrCtx = null, taskName = 'bg_task') {
  let effectiveCtx = null;
  let effectiveTask = null;

  const isTaskLike = (val) =>
    typeof val === 'function' || (val && typeof val.then === 'function');

  if (isTaskLike(promiseOrCtx)) {
    effectiveTask = promiseOrCtx;
    if (explicitPromiseOrCtx && typeof explicitPromiseOrCtx.waitUntil === 'function') {
      effectiveCtx = explicitPromiseOrCtx;
    }
  } else if (promiseOrCtx && typeof promiseOrCtx.waitUntil === 'function') {
    effectiveCtx = promiseOrCtx;
    effectiveTask = explicitPromiseOrCtx;
  } else {
    effectiveTask = explicitPromiseOrCtx;
  }

  if (!effectiveCtx) {
    const storage = globalThis.__requestContextStorage || requestContextStorage;
    const store = storage?.getStore?.();
    if (store?.ctx && typeof store.ctx.waitUntil === 'function') {
      effectiveCtx = store.ctx;
    }
  }

  if (!isTaskLike(effectiveTask)) return;

  const isLazyThunk = typeof effectiveTask === 'function';
  const runLoggedThunk = () =>
    Promise.resolve()
      .then(() => effectiveTask())
      .catch((err) => {
        console.error(`[safeWaitUntil] Error in background task "${taskName}":`, redactSecrets(err?.message || String(err)));
      });

  if (!isLazyThunk) {
    effectiveTask.catch((err) => {
      console.error(`[safeWaitUntil] Error in background task "${taskName}":`, redactSecrets(err?.message || String(err)));
    });
  }

  if (effectiveCtx && typeof effectiveCtx.waitUntil === 'function') {
    try {
      if (isLazyThunk) {
        if (effectiveCtx.__supportsThunkWaitUntil === true) {
          effectiveCtx.waitUntil(runLoggedThunk);
        } else {
          effectiveCtx.waitUntil(runLoggedThunk());
        }
      } else {
        effectiveCtx.waitUntil(effectiveTask);
      }
    } catch {
      // Request context may have already closed
    }
  } else if (defaultBackgroundQueue && typeof defaultBackgroundQueue.add === 'function') {
    defaultBackgroundQueue.add(isLazyThunk ? runLoggedThunk : () => effectiveTask).catch(() => {});
  } else if (isLazyThunk) {
    runLoggedThunk();
  }
}

export function sendPinterestCircuitBreakerResponse(cb, reply = null) {
  const { body, headers } = buildCircuitBreakerErrorPayload(cb);
  return jsonResponse(body, 429, 0, headers, reply);
}

/**
 * Fastify v5-safe direct-mode circuit breaker guard (host-isolated: 'www' | 'pidgets' | 'trends' | 'api').
 * Sends HTTP 429 (`X-Circuit-Breaker: OPEN`, `Retry-After`) and returns a primitive
 * boolean (`true` when blocked, `false` when clear) so `await` NEVER assimilates
 * `FastifyReply.prototype.then` into `undefined`.
 */
export async function guardDirectModeCircuitBreaker(env, reply = null, host = 'www') {
  const cb = await checkPinterestCircuitBreaker(env, host);
  if (!cb?.active) return false;
  sendPinterestCircuitBreakerResponse(cb, reply);
  return true;
}

export function getCorsHeaders(requestOrigin = null, env = {}) {
  const allowedOriginsStr = String((env && env.ALLOWED_ORIGINS) || '').trim();
  let matchedOrigin = null;

  if (allowedOriginsStr === '*') {
    matchedOrigin = '*';
  } else if (allowedOriginsStr.length > 0 && requestOrigin && typeof requestOrigin === 'string') {
    const cleanReqOrigin = requestOrigin.trim();
    const list = allowedOriginsStr
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (cleanReqOrigin && list.includes(cleanReqOrigin.toLowerCase())) {
      matchedOrigin = cleanReqOrigin;
    }
  }

  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };

  if (matchedOrigin) {
    headers['Access-Control-Allow-Origin'] = matchedOrigin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Allow-Headers'] = CORS_ALLOW_HEADERS;
    if (matchedOrigin !== '*') {
      headers['Vary'] = 'Origin';
    }
  }

  return headers;
}

function resolveDefaultErrorCode(status) {
  return status === 400 ? 'BAD_REQUEST'
    : status === 401 ? 'UNAUTHORIZED'
    : status === 403 ? 'FORBIDDEN'
    : status === 404 ? 'NOT_FOUND'
    : status === 405 ? 'METHOD_NOT_ALLOWED'
    : status === 409 ? 'CONFLICT'
    : status === 413 ? 'PAYLOAD_TOO_LARGE'
    : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE'
    : status === 429 ? 'RATE_LIMITED'
    : status === 502 ? 'BAD_GATEWAY'
    : status === 503 ? 'SERVICE_UNAVAILABLE'
    : 'INTERNAL_SERVER_ERROR';
}

const MACHINE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;

function resolveNormalizedErrorCode(rawError, status) {
  const redacted = typeof rawError === 'string' ? redactSecrets(rawError).trim() : '';
  if (redacted && MACHINE_ERROR_CODE_RE.test(redacted)) {
    return redacted;
  }
  if (status === 503 && /database|\bdb\b/i.test(redacted)) {
    return 'DB_UNAVAILABLE';
  }
  return resolveDefaultErrorCode(status);
}

function sendJsonResponse(reply, data, status = 200, cacheSeconds = 0, customCors = null) {
  let responsePayload = data;

  if (responsePayload && typeof responsePayload === 'object' && !Array.isArray(responsePayload)) {
    if (status >= 400) {
      // Enforce uniform JSON error envelope: { success: false, error: '<UPPER_SNAKE_CODE>', message, ... }
      const sanitized = { ...responsePayload, success: false };
      delete sanitized.ok;
      const rawErrStr = typeof sanitized.error === 'string' ? redactSecrets(sanitized.error).trim() : '';
      const rawMsgStr = typeof sanitized.message === 'string' ? redactSecrets(sanitized.message).trim() : '';
      const machineCode = resolveNormalizedErrorCode(rawErrStr, status);
      sanitized.error = machineCode;
      sanitized.message = rawMsgStr || rawErrStr || machineCode;
      responsePayload = sanitized;
    } else if (
      Object.prototype.hasOwnProperty.call(responsePayload, 'ok') ||
      responsePayload.success === undefined ||
      typeof responsePayload.error === 'string'
    ) {
      // Enforce uniform 2xx success envelope without unnecessary hot-path cloning when already clean
      const normalized = { ...responsePayload };
      if (normalized.success === undefined) {
        normalized.success = typeof normalized.ok === 'boolean' ? normalized.ok : true;
      }
      delete normalized.ok;
      if (typeof normalized.error === 'string') normalized.error = redactSecrets(normalized.error);
      if (typeof normalized.message === 'string') normalized.message = redactSecrets(normalized.message);
      responsePayload = normalized;
    }
  }

  const store = requestContextStorage.getStore();
  const resolvedOrigin = customCors?.['Access-Control-Allow-Origin'] ?? store?.origin ?? null;

  reply.code(status);
  reply.header('Content-Type', 'application/json; charset=utf-8');
  if (resolvedOrigin) {
    reply.header('Access-Control-Allow-Origin', resolvedOrigin);
    reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    reply.header('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
    if (resolvedOrigin !== '*') {
      appendVaryHeader(reply, 'Origin, Cookie');
    } else {
      appendVaryHeader(reply, 'Cookie');
    }
  } else {
    appendVaryHeader(reply, 'Cookie');
  }
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (customCors) {
    for (const [k, v] of Object.entries(customCors)) {
      if (k.toLowerCase() === 'vary') {
        appendVaryHeader(reply, v);
      } else {
        reply.header(k, v);
      }
    }
  }

  const hasExplicitCacheControl = Boolean(
    customCors && Object.keys(customCors).some(k => k.toLowerCase() === 'cache-control')
  );
  if (!hasExplicitCacheControl) {
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (cacheSeconds <= 0) {
      reply.header('Pragma', 'no-cache');
    }
  }

  return reply.send(responsePayload);
}

export function jsonResponse(data, status = 200, cacheSeconds = 0, customCors = null, reply = null) {
  const store = requestContextStorage.getStore();
  const effectiveReply = reply || store?.reply;
  if (!effectiveReply || typeof effectiveReply.send !== 'function') {
    throw new Error('[http] jsonResponse requires an active Fastify reply context.');
  }
  if (effectiveReply.sent) return effectiveReply;
  return sendJsonResponse(effectiveReply, data, status, cacheSeconds, customCors);
}

export function apiOk(payload = {}, status = 200, cacheSeconds = 0, customHeaders = null, reply = null) {
  const body = (payload && typeof payload === 'object' && !Array.isArray(payload))
    ? { ...payload, success: true }
    : { success: true, data: payload };
  delete body.ok;
  return jsonResponse(body, status, cacheSeconds, customHeaders, reply);
}

export function apiError(errorCode, message = '', status = 400, extra = null, customHeaders = null, reply = null) {
  const safeStatus = Number.isInteger(Number(status)) && Number(status) >= 400 ? Number(status) : 400;
  const rawErr = typeof errorCode === 'string' ? redactSecrets(errorCode).trim() : '';
  const rawMsg = typeof message === 'string' ? redactSecrets(message).trim() : '';
  const code = resolveNormalizedErrorCode(rawErr, safeStatus);
  const safeMessage = rawMsg || rawErr || code;
  const extraObj = (extra && typeof extra === 'object' && !Array.isArray(extra)) ? { ...extra } : {};
  delete extraObj.ok;
  delete extraObj.success;
  return jsonResponse({
    ...extraObj,
    success: false,
    error: code,
    message: safeMessage
  }, safeStatus, 0, customHeaders, reply);
}

function sendMethodNotAllowedResponse(reply, allow, customCors = null) {
  const store = requestContextStorage.getStore();
  const resolvedOrigin = customCors?.['Access-Control-Allow-Origin'] ?? store?.origin ?? null;

  const payload = {
    success: false,
    error: 'METHOD_NOT_ALLOWED',
    message: `HTTP method not allowed. Allowed methods: ${allow}`
  };

  reply.code(405);
  reply.header('Content-Type', 'application/json; charset=utf-8');
  reply.header('Allow', allow);
  if (resolvedOrigin) {
    reply.header('Access-Control-Allow-Origin', resolvedOrigin);
    reply.header('Access-Control-Allow-Methods', allow);
    reply.header('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
    if (resolvedOrigin !== '*') {
      appendVaryHeader(reply, 'Origin');
    }
  }
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (customCors) {
    for (const [k, v] of Object.entries(customCors)) {
      if (k.toLowerCase() === 'vary') {
        appendVaryHeader(reply, v);
      } else {
        reply.header(k, v);
      }
    }
  }

  return reply.send(payload);
}

export function methodNotAllowedResponse(allow, customCors = null, reply = null) {
  const store = requestContextStorage.getStore();
  const effectiveReply = reply || store?.reply;
  if (!effectiveReply || typeof effectiveReply.send !== 'function') {
    throw new Error('[http] methodNotAllowedResponse requires an active Fastify reply context.');
  }
  if (effectiveReply.sent) return effectiveReply;
  return sendMethodNotAllowedResponse(effectiveReply, allow, customCors);
}

// Operator HTML shells must never be cached in shared CDN/proxy caches across Cookie boundaries.
export const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-cache, no-store, must-revalidate',
  'Vary': 'Cookie',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://cloudflareinsights.com https://static.cloudflareinsights.com; base-uri 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none';"
};

/**
 * Anti-swap HTTP error factory setting both `err.status` and `err.statusCode`.
 */
export function createHttpError(status, message, { code = null } = {}) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  if (code) err.code = code;
  return err;
}

/**
 * Maps scoped domain errors with status in `allowedStatuses` to redacted JSON responses.
 */
export function handleScopedHttpError(err, allowedStatuses = [400, 404]) {
  const status = err?.status ?? err?.statusCode;
  if (allowedStatuses.includes(status)) {
    const code = err.code || resolveDefaultErrorCode(status);
    return jsonResponse({ success: false, error: code, message: redactSecrets(err.message) }, status);
  }
  throw err;
}

/**
 * Builds canonical operator HTML page response headers, relaxing frame-ancestors only when `allowDevIframe` is true.
 */
export function buildPageHtmlHeaders(allowDevIframe = false) {
  if (!allowDevIframe) return HTML_HEADERS;
  const headers = {
    ...HTML_HEADERS,
    'Content-Security-Policy': HTML_HEADERS['Content-Security-Policy'].replace(
      "frame-ancestors 'none';",
      'frame-ancestors *;'
    )
  };
  delete headers['X-Frame-Options'];
  return headers;
}

// In-Memory SWR Cache & Single-Flight Request Coalescing (Canonical TtlSingleflightCache)
const {
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  invalidateEdgeCache
} = createEdgeCachePrimitives({ requestContextStorage, redactSecrets, safeWaitUntil });

export {
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateWorkspaceEdgeCache,
  invalidateEdgeCache
};
