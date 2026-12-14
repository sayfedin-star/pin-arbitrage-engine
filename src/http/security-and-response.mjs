/**
 * Pure HTTP Security, Context, Caching & Response Utilities (src/http/security-and-response.mjs)
 *
 * Framework-agnostic primitives shared across Fastify routes, plugins,
 * and services. Strictly decoupled from scraper/domain clients.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { RESERVED_KEYWORD_ROUTE_SEGMENTS } from '../domain/keyword-slug.mjs';
import { isValidPinId, clampLimit, normalizePath } from '../lib/validators.mjs';
import { createEdgeCachePrimitives } from './edge-cache.mjs';
import { appendVaryHeader } from './compression.mjs';
import { hasForceRefreshQuery, isStrictNoStorePath } from './conditional-cache.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker,
  buildCircuitBreakerErrorPayload
} from './circuit-breaker-guard.mjs';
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

const CORS_ALLOW_HEADERS = `Content-Type, Authorization, x-api-key, ${CSRF_HEADER_NAME}, x-workspace-id`;
const MACHINE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;
const NO_STORE_CACHE_CONTROL = 'private, no-store, no-cache, must-revalidate';
const STATUS_ERROR_CODES = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE'
};

export const requestContextStorage = new AsyncLocalStorage();
globalThis.__requestContextStorage = requestContextStorage;

// [INVARIANT: RESERVED-SYSTEM-SLUGS-SSOT]
// Single SSOT synchronized with `src/domain/keyword-slug.mjs` to prevent route swallowing.
export const RESERVED_KEYWORD_SLUGS = RESERVED_KEYWORD_ROUTE_SEGMENTS;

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

export function getCorsHeaders(requestOrigin = null, env = {}) {
  const allowedOriginsStr = String((env && env.ALLOWED_ORIGINS) || '').trim();
  let matchedOrigin = null;
  if (allowedOriginsStr === '*') {
    matchedOrigin = '*';
  } else if (allowedOriginsStr.length > 0 && requestOrigin && typeof requestOrigin === 'string') {
    const cleanReqOrigin = requestOrigin.trim();
    const list = allowedOriginsStr.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (cleanReqOrigin && list.includes(cleanReqOrigin.toLowerCase())) matchedOrigin = cleanReqOrigin;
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
    if (matchedOrigin !== '*') headers['Vary'] = 'Origin';
  }
  return headers;
}

function resolveDefaultErrorCode(status) {
  return STATUS_ERROR_CODES[status] || 'INTERNAL_SERVER_ERROR';
}

function resolveNormalizedErrorCode(rawError, status) {
  const redacted = typeof rawError === 'string' ? redactSecrets(rawError).trim() : '';
  if (redacted && MACHINE_ERROR_CODE_RE.test(redacted)) return redacted;
  if (status === 503 && /database|\bdb\b/i.test(redacted)) return 'DB_UNAVAILABLE';
  return resolveDefaultErrorCode(status);
}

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
 * Extracts structured partial-dispatch fields when a multi-workflow intake commits and
 * dispatches one pipeline while a second pipeline fails (`S1-5`).
 */
export function pickPartialDispatchFields(err) {
  if (!err || err.partial_dispatch !== true) return null;
  const out = { partial_dispatch: true };
  if (Array.isArray(err.dispatched_pipelines)) out.dispatched_pipelines = err.dispatched_pipelines;
  if (typeof err.failed_pipeline === 'string' && err.failed_pipeline) out.failed_pipeline = err.failed_pipeline;
  if (typeof err.intake_batch_id === 'string' && err.intake_batch_id) out.intake_batch_id = err.intake_batch_id;
  if (Number.isInteger(Number(err.failed_newborn_run_id)) && Number(err.failed_newborn_run_id) > 0) {
    out.failed_newborn_run_id = Number(err.failed_newborn_run_id);
  }
  return out;
}

let defaultBackgroundQueue = null;
const drainableBackgroundQueues = new Set();

export function registerDefaultBackgroundQueue(queue) {
  defaultBackgroundQueue = queue;
}

export function registerDrainableQueue(queue) {
  if (queue && typeof queue.drain === 'function') drainableBackgroundQueues.add(queue);
}

export async function drainRegisteredQueues(timeoutMs = 4000, options = {}) {
  for (const queue of drainableBackgroundQueues) {
    await queue.drain(timeoutMs, options);
  }
}

export function safeWaitUntil(promiseOrCtx, explicitPromiseOrCtx = null, taskName = 'bg_task') {
  const isTaskLike = (val) => typeof val === 'function' || (val && typeof val.then === 'function');
  let effectiveCtx = null;
  let effectiveTask = null;

  if (isTaskLike(promiseOrCtx)) {
    effectiveTask = promiseOrCtx;
    if (explicitPromiseOrCtx && typeof explicitPromiseOrCtx.waitUntil === 'function') effectiveCtx = explicitPromiseOrCtx;
  } else if (promiseOrCtx && typeof promiseOrCtx.waitUntil === 'function') {
    effectiveCtx = promiseOrCtx;
    effectiveTask = explicitPromiseOrCtx;
  } else {
    effectiveTask = explicitPromiseOrCtx;
  }

  if (!effectiveCtx) {
    const store = (globalThis.__requestContextStorage || requestContextStorage)?.getStore?.();
    if (store?.ctx && typeof store.ctx.waitUntil === 'function') effectiveCtx = store.ctx;
  }
  if (!isTaskLike(effectiveTask)) return;

  const isLazyThunk = typeof effectiveTask === 'function';
  const logErr = (err) => console.error(`[safeWaitUntil] Error in background task "${taskName}":`, redactSecrets(err?.message || String(err)));
  const runLoggedThunk = () => Promise.resolve().then(() => effectiveTask()).catch(logErr);
  if (!isLazyThunk) effectiveTask.catch(logErr);

  if (effectiveCtx && typeof effectiveCtx.waitUntil === 'function') {
    try {
      const arg = isLazyThunk
        ? (effectiveCtx.__supportsThunkWaitUntil === true ? runLoggedThunk : runLoggedThunk())
        : effectiveTask;
      effectiveCtx.waitUntil(arg);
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

function applyStandardJsonHeaders(reply, status, { allowMethods = 'GET, POST, PUT, PATCH, DELETE, OPTIONS', customCors = null, varyCookie = true } = {}) {
  const store = requestContextStorage.getStore();
  const resolvedOrigin = customCors?.['Access-Control-Allow-Origin'] ?? store?.origin ?? null;

  reply.code(status);
  reply.header('Content-Type', 'application/json; charset=utf-8');
  if (resolvedOrigin) {
    reply.header('Access-Control-Allow-Origin', resolvedOrigin);
    reply.header('Access-Control-Allow-Methods', allowMethods);
    reply.header('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
    if (resolvedOrigin !== '*') appendVaryHeader(reply, varyCookie ? 'Origin, Cookie' : 'Origin');
    else if (varyCookie) appendVaryHeader(reply, 'Cookie');
  } else if (varyCookie) {
    appendVaryHeader(reply, 'Cookie');
  }

  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (customCors) {
    for (const [k, v] of Object.entries(customCors)) {
      if (k.toLowerCase() === 'vary') appendVaryHeader(reply, v);
      else reply.header(k, v);
    }
  }
  return store;
}

function resolveActiveReply(reply, callerName) {
  const effectiveReply = reply || requestContextStorage.getStore()?.reply;
  if (!effectiveReply || typeof effectiveReply.send !== 'function') {
    throw new Error(`[http] ${callerName} requires an active Fastify reply context.`);
  }
  return effectiveReply;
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

  const store = applyStandardJsonHeaders(reply, status, { customCors, varyCookie: true });
  const hasExplicitCacheControl = Boolean(
    customCors && Object.keys(customCors).some((k) => k.toLowerCase() === 'cache-control')
  );
  if (!hasExplicitCacheControl) {
    const req = store?.request;
    const reqMethod = String(req?.method || 'GET').toUpperCase();
    const isDegraded = Boolean(
      responsePayload &&
      typeof responsePayload === 'object' &&
      (responsePayload.degraded || responsePayload._degraded || responsePayload.is_degraded)
    );
    const isRevalidatableGet = Boolean(
      status === 200 &&
      (reqMethod === 'GET' || reqMethod === 'HEAD') &&
      cacheSeconds > 0 &&
      !isDegraded &&
      !isStrictNoStorePath(req) &&
      !hasForceRefreshQuery(req)
    );
    if (isRevalidatableGet) {
      appendVaryHeader(reply, 'x-workspace-id');
      reply.header('Cache-Control', 'private, no-cache');
      reply.removeHeader('pragma');
    } else {
      reply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
      reply.header('Pragma', 'no-cache');
    }
  }

  return reply.send(responsePayload);
}

export function jsonResponse(data, status = 200, cacheSeconds = 0, customCors = null, reply = null) {
  const effectiveReply = resolveActiveReply(reply, 'jsonResponse');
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
  return jsonResponse({ ...extraObj, success: false, error: code, message: safeMessage }, safeStatus, 0, customHeaders, reply);
}

export function methodNotAllowedResponse(allow, customCors = null, reply = null) {
  const effectiveReply = resolveActiveReply(reply, 'methodNotAllowedResponse');
  if (effectiveReply.sent) return effectiveReply;
  effectiveReply.header('Allow', allow);
  applyStandardJsonHeaders(effectiveReply, 405, { allowMethods: allow, customCors, varyCookie: false });
  effectiveReply.header('Cache-Control', NO_STORE_CACHE_CONTROL);
  effectiveReply.header('Pragma', 'no-cache');
  return effectiveReply.send({
    success: false,
    error: 'METHOD_NOT_ALLOWED',
    message: `HTTP method not allowed. Allowed methods: ${allow}`
  });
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

export function handleScopedHttpError(err, allowedStatuses = [400, 404]) {
  const status = err?.status ?? err?.statusCode;
  if (allowedStatuses.includes(status)) {
    const code = err.code || resolveDefaultErrorCode(status);
    const partial = pickPartialDispatchFields(err);
    return jsonResponse({
      success: false,
      error: code,
      message: redactSecrets(err.message),
      ...(partial || {})
    }, status);
  }
  throw err;
}

/**
 * Builds canonical operator HTML page response headers, relaxing frame-ancestors only when `allowDevIframe` is true.
 */
export function buildPageHtmlHeaders(allowDevIframe = false, { revalidatable = false } = {}) {
  if (!allowDevIframe && !revalidatable) return HTML_HEADERS;
  const headers = { ...HTML_HEADERS };
  if (revalidatable) {
    headers['Cache-Control'] = 'private, no-cache';
    headers['Vary'] = 'Cookie, Accept-Encoding';
  }
  if (allowDevIframe) {
    headers['Content-Security-Policy'] = HTML_HEADERS['Content-Security-Policy'].replace(
      "frame-ancestors 'none';",
      'frame-ancestors *;'
    );
    delete headers['X-Frame-Options'];
  }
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
