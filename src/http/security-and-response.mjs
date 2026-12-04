/**
 * Pure HTTP Security, Context, Caching & Response Utilities
 *
 * Framework-agnostic primitives shared across Fastify routes, plugins,
 * and services. Strictly decoupled from scraper/domain clients.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { TtlSingleflightCache } from '../lib/ttl-cache.mjs';
import { appendVaryHeader } from './compression.mjs';
import { globalPinterestCircuitBreaker } from '../lib/circuit-breaker.mjs';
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
  verifyApiAuthentication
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

// Process-Level Pinterest Rate-Limit Circuit Breaker (unified on globalPinterestCircuitBreaker SSOT)
export async function checkPinterestCircuitBreaker(_env) {
  const remainingMs = globalPinterestCircuitBreaker.getRemainingCooldownMs();
  if (globalPinterestCircuitBreaker.state === 'OPEN' && remainingMs > 0) {
    const snap = globalPinterestCircuitBreaker.getState();
    return {
      active: true,
      remaining_seconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      reason: snap.lastTripReason || 'HTTP 429/403 Rate Limit',
      triggered_at: snap.openedAt || Date.now()
    };
  }
  return null;
}

export async function tripPinterestCircuitBreaker(_env, reason = 'HTTP 429/403 Rate Limit', cooldownSeconds = 900) {
  const secs = Number(cooldownSeconds);
  const cooldownMs = Number.isFinite(secs) && secs > 0 ? secs * 1000 : 900 * 1000;
  globalPinterestCircuitBreaker.trip(reason, cooldownMs);
}

export function resetPinterestCircuitBreaker() {
  globalPinterestCircuitBreaker.reset();
}

export function sendPinterestCircuitBreakerResponse(cb, reply = null) {
  const remaining = Math.max(1, Number(cb?.remaining_seconds) || 60);
  return jsonResponse({
    success: false,
    error: 'PINTEREST_RATE_LIMITED',
    message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${remaining}s.`,
    retry_after: remaining,
    reason: cb?.reason || 'HTTP 429/403 Rate Limit'
  }, 429, 0, {
    'Retry-After': String(remaining),
    'X-Circuit-Breaker': 'OPEN'
  }, reply);
}

/**
 * Fastify v5-safe direct-mode circuit breaker guard.
 * Sends HTTP 429 (`X-Circuit-Breaker: OPEN`, `Retry-After`) and returns a primitive
 * boolean (`true` when blocked, `false` when clear) so `await` NEVER assimilates
 * `FastifyReply.prototype.then` into `undefined`.
 */
export async function guardDirectModeCircuitBreaker(env, reply = null) {
  const cb = await checkPinterestCircuitBreaker(env);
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

function sendJsonResponse(reply, data, status = 200, cacheSeconds = 0, customCors = null) {
  let responsePayload = data;

  // Enforce uniform JSON error schema for HTTP 4xx and 5xx
  if (status >= 400 && responsePayload && typeof responsePayload === 'object') {
    if (responsePayload.success === undefined) {
      responsePayload = { ...responsePayload, success: false };
    }
    if (!responsePayload.error) {
      responsePayload = {
        ...responsePayload,
        error: status === 400 ? 'BAD_REQUEST'
          : status === 401 ? 'UNAUTHORIZED'
          : status === 403 ? 'FORBIDDEN'
          : status === 404 ? 'NOT_FOUND'
          : status === 405 ? 'METHOD_NOT_ALLOWED'
          : status === 413 ? 'PAYLOAD_TOO_LARGE'
          : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE'
          : status === 503 ? 'SERVICE_UNAVAILABLE'
          : 'INTERNAL_SERVER_ERROR'
      };
    }
  }

  // Only clone and sanitize error payloads (avoid shallow-cloning 200 OK payloads on hot paths)
  if (
    responsePayload &&
    typeof responsePayload === 'object' &&
    (status >= 400 || typeof responsePayload.error === 'string')
  ) {
    const sanitized = { ...responsePayload };
    if (typeof sanitized.error === 'string') sanitized.error = redactSecrets(sanitized.error);
    if (typeof sanitized.message === 'string') sanitized.message = redactSecrets(sanitized.message);
    responsePayload = sanitized;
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
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self'; base-uri 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none';"
};

// In-Memory SWR Cache & Single-Flight Request Coalescing (Canonical TtlSingleflightCache)
const MAX_CACHE_ENTRIES = 512;
const edgeCache = new TtlSingleflightCache({
  maxEntries: MAX_CACHE_ENTRIES,
  defaultTtlMs: 15_000,
  defaultStaleMs: 60_000
});

const CASE_INSENSITIVE_CACHE_KEYS = new Set([
  'domain',
  'clean_domain',
  'keyword',
  'canonical_keyword',
  'slug',
  'q',
  'query',
  'search',
  'username',
  'creator',
  'account',
  'sort',
  'order',
  'status',
  'stage',
  'types',
  'sweep_mode',
  'topic'
]);

const isEdgePayloadCacheable = (fresh) => Boolean(
  fresh &&
  fresh.success !== false &&
  !fresh.degraded &&
  !fresh._degraded &&
  !fresh.is_degraded
);

export function buildCanonicalCacheKey(prefix, params = {}) {
  const normalizedParams = (params instanceof URLSearchParams || (params && typeof params.entries === 'function' && typeof params.get === 'function'))
    ? Object.fromEntries(params.entries())
    : (params && typeof params === 'object' ? params : {});
  const storeWsId = requestContextStorage?.getStore?.()?.workspaceId;
  const rawWsId = normalizedParams.workspaceId ?? normalizedParams.workspace_id ?? storeWsId;
  const parsedWsId = Number(rawWsId);
  const effectivePrefix = (
    Number.isInteger(parsedWsId) &&
    parsedWsId > 0 &&
    !String(prefix || '').startsWith('ws:')
  )
    ? `ws:${parsedWsId}:${prefix}`
    : prefix;

  const sortedEntries = Object.entries(normalizedParams)
    .filter(([_, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => {
      const trimmed = String(v).trim();
      const normalizedVal = CASE_INSENSITIVE_CACHE_KEYS.has(String(k).toLowerCase())
        ? trimmed.toLowerCase()
        : trimmed;
      return `${encodeURIComponent(k)}=${encodeURIComponent(normalizedVal)}`;
    });
  return sortedEntries.length > 0 ? `${effectivePrefix}?${sortedEntries.join('&')}` : effectivePrefix;
}

export async function getCachedOrFetch(key, fetcher, ttlMs = 15000, staleMs = 60000, { forceRefresh = false, timeoutMs = 18000 } = {}) {
  return await edgeCache.getOrFetch(key, fetcher, {
    ttlMs,
    staleMs,
    forceRefresh,
    timeoutMs,
    shouldCache: isEdgePayloadCacheable,
    onSwrError: (swrErr, k) => {
      console.warn(
        `[getCachedOrFetch] Background SWR revalidation failed for "${k}":`,
        redactSecrets(swrErr?.message || String(swrErr))
      );
    },
    onBackgroundPromise: (revalPromise, k) => {
      const store = requestContextStorage?.getStore?.();
      const ctx = store?.ctx;
      if (ctx && typeof ctx.waitUntil === 'function') {
        safeWaitUntil(ctx, revalPromise, `swr_revalidate_${k}`);
      }
    }
  });
}

export async function invalidateEdgeCache(...prefixes) {
  if (!prefixes || prefixes.length === 0) {
    edgeCache.invalidate('');
    return Promise.resolve();
  }
  for (const prefix of prefixes) {
    edgeCache.invalidate(typeof prefix === 'string' ? prefix : '');
  }
  return Promise.resolve();
}
