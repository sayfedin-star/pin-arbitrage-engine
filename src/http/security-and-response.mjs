/**
 * Pure HTTP Security, Context, Caching & Response Utilities
 *
 * Framework-agnostic primitives shared across Fastify routes, plugins,
 * and services.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';
import { TtlSingleflightCache } from '../lib/ttl-cache.mjs';
import { appendVaryHeader } from './compression.mjs';
import { globalPinterestCircuitBreaker } from '../core/pinterest/client.mjs';

export { getCulinaryColorName, formatAge } from '../utils.mjs';

export const requestContextStorage = new AsyncLocalStorage();
globalThis.__requestContextStorage = requestContextStorage;

// [INVARIANT: RESERVED-SYSTEM-SLUGS-SSOT]
// Expanded reserved slugs registry synchronized across router and UI to prevent route swallowing
export const RESERVED_KEYWORD_SLUGS = new Set([
  'discovery', 'discovery-hub', 'folders', 'folder', 'campaign-folders', 'export', 'sync',
  'batch', 'api', 'add', 'manage', 'import', 'domains', 'domain', 'keywords', 'keyword',
  'accounts', 'creators', 'creator', 'pinarchive', 'fleet', 'pin', 'pins', 'board', 'boards',
  'feed', 'search', 'topics', 'all-pins', 'winning-pins', 'links', 'overview',
  'dashboard', 'related-pins', 'related_pins', 'seeds', 'intersections', 'archive', 'explorer',
  'settings', 'admin', 'health', 'favicon.ico', 'robots.txt', 'assets', 'static', 'pulse', '24h',
  'newborn', 'radar', 'discover', 'campaigns', 'watchlist'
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
    .replace(/([?&](?:password|token|secret|apiKey|api_key)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\b((?:password|passwd|pwd|api_secret_key|admin_key|internal_ingest_key|instabox_api_key|github_token|cookie_encryption_key|cf_access_client_secret|x-api-key)\s*[=:]\s*)[^\s,;'"&]+/gi, '$1[REDACTED]');
}

// Normalized Path Resolver (Resolves traversal %2e%2e, removes duplicate/trailing slashes)
export function normalizePath(rawPathname) {
  if (!rawPathname) return '/';
  let decoded = rawPathname;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch (_) {
    try {
      decoded = decodeURI(rawPathname);
    } catch (_) {}
  }

  const parts = decoded.split('/');
  const stack = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(p);
    }
  }
  return '/' + stack.join('/');
}

// Timing-Safe Constant-Time String Comparison (Defends against byte-by-byte timing attacks via SHA-256 digest + timingSafeEqual)
export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  const isHashMatch = timingSafeEqual(hashA, hashB);
  return isHashMatch && (a.length === b.length);
}

export async function raceWithTimeout(taskOrFactory, ms, errorMessage = 'Operation timed out') {
  let timerId;
  const taskPromise = Promise.resolve().then(() =>
    typeof taskOrFactory === 'function' ? taskOrFactory() : taskOrFactory
  );
  taskPromise.catch(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(errorMessage);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    if (timerId && typeof timerId.unref === 'function') {
      timerId.unref();
    }
  });

  try {
    return await Promise.race([taskPromise, timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

let defaultBackgroundQueue = null;

export function registerDefaultBackgroundQueue(queue) {
  defaultBackgroundQueue = queue;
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
      // Pass lazy thunks through to thunk-capable ctx.waitUntil (e.g. Fastify AsyncTaskQueue);
      // invoke eagerly only for external/Cloudflare waitUntil implementations that expect a Promise.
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
    // No queue or ctx registered (e.g. standalone unit call): execute safely with error logging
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

export function clampLimit(val, fallback = 50, max = 1000) {
  const n = parseInt(val, 10);
  if (isNaN(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

export function isValidPinId(pinId) {
  if (!pinId || typeof pinId !== 'string') return false;
  const clean = pinId.trim();
  // Strictly numeric Snowflake ID (10 to 30 digits), no encrypted e1_ tokens
  return /^\d{10,30}$/.test(clean);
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
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, x-api-key';
    if (matchedOrigin !== '*') {
      headers['Vary'] = 'Origin';
    }
  }

  return headers;
}

/**
 * Resolves effective runtime environment mode with strict production precedence:
 * if EITHER `NODE_ENV` or `ENVIRONMENT` is `'production'`, production wins
 * (`ENVIRONMENT=development` can never override `NODE_ENV=production` or vice versa).
 * Unset/empty mode is fail-closed (`isProd: true, isExplicitNonProd: false`).
 */
export function resolveRuntimeEnvMode(env = null) {
  const hasEnvNode = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'NODE_ENV'));
  const hasEnvEnvironment = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'ENVIRONMENT'));
  const hasExplicitEnv = hasEnvNode || hasEnvEnvironment;

  const resolvedNodeEnv = String(
    hasEnvNode
      ? (env.NODE_ENV ?? '')
      : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.NODE_ENV ?? '') : '')
  ).trim().toLowerCase();
  const resolvedEnvironment = String(
    hasEnvEnvironment
      ? (env.ENVIRONMENT ?? '')
      : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.ENVIRONMENT ?? '') : '')
  ).trim().toLowerCase();

  if (resolvedNodeEnv === 'production' || resolvedEnvironment === 'production') {
    return {
      mode: 'production',
      isProd: true,
      isTest: false,
      isDev: false,
      isExplicitNonProd: false,
      hasExplicitEnv
    };
  }

  const isTest = (
    resolvedNodeEnv === 'test' ||
    resolvedEnvironment === 'test' ||
    (!hasExplicitEnv && Boolean(globalThis.__PAE_TEST_MODE__))
  );
  const isDev = !isTest && (
    resolvedNodeEnv === 'development' ||
    resolvedEnvironment === 'development' ||
    resolvedNodeEnv === 'dev' ||
    resolvedEnvironment === 'dev'
  );
  const isExplicitNonProd = isTest || isDev;
  return {
    mode: isTest ? 'test' : (isDev ? 'development' : ''),
    isProd: !isExplicitNonProd,
    isTest,
    isDev,
    isExplicitNonProd,
    hasExplicitEnv
  };
}

// [INVARIANT: SEC-01 FAIL-CLOSED PRODUCTION AUTH & URL-KEY DEPRECATION]
export function verifyApiAuthentication(request, env = {}) {
  // Reject URL query string tokens to prevent leakages in server logs (CWE-598)
  try {
    const rawUrl = request?.url || request?.raw?.url || '/';
    const url = new URL(rawUrl, 'http://127.0.0.1');
    if (url.searchParams.has('api_key') || url.searchParams.has('key')) {
      const payload = { success: false, error: 'UNAUTHORIZED', message: 'Passing API keys in URL query string is deprecated and forbidden. Use x-api-key or Authorization header.' };
      return {
        authorized: false,
        status: 401,
        reason: payload.message,
        payload
      };
    }
  } catch (_) {}

  // Fail-closed by default: production takes strict precedence if EITHER NODE_ENV or ENVIRONMENT is 'production';
  // ONLY explicit 'test' or 'development' (never unset/empty/production) may bypass missing API_SECRET_KEY.
  const envMode = resolveRuntimeEnvMode(env);
  const isTestOrLocalDev = envMode.isExplicitNonProd;
  const envSecretKey = env && (
    env.API_SECRET_KEY ||
    env.ADMIN_KEY ||
    env.INTERNAL_INGEST_KEY ||
    env.PIN_ARBITRAGE_SECRET
  );
  const processSecretKey = typeof process !== 'undefined'
    ? (
      process.env.API_SECRET_KEY ||
      process.env.ADMIN_KEY ||
      process.env.INTERNAL_INGEST_KEY ||
      process.env.PIN_ARBITRAGE_SECRET
    )
    : '';
  const secretKey = envSecretKey || (isTestOrLocalDev ? '' : processSecretKey) || '';

  const getHeader = (name) => {
    if (request && request.headers) {
      if (typeof request.headers.get === 'function') {
        return request.headers.get(name);
      }
      return request.headers[name.toLowerCase()] || request.headers[name] || null;
    }
    return null;
  };

  // If secret key is missing, allow test/local dev; in production, fail-closed unconditionally
  if (!secretKey) {
    if (isTestOrLocalDev) {
      return { authorized: true };
    }
    const payload = {
      success: false,
      error: 'AUTH_NOT_CONFIGURED',
      message: 'API_SECRET_KEY is not configured on server. Access denied.'
    };
    return {
      authorized: false,
      status: 503,
      reason: payload.message,
      payload
    };
  }

  const headerKey = getHeader('x-api-key');
  const authHeader = getHeader('Authorization') || getHeader('authorization') || '';
  let bearerKey = null;
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    bearerKey = authHeader.slice(7).trim();
  }

  const incomingToken = headerKey ? headerKey.trim() : (bearerKey ? bearerKey.trim() : '');

  if (incomingToken) {
    const isMatch = timingSafeEqualStr(incomingToken, secretKey);
    const payload = isMatch ? null : { success: false, error: 'UNAUTHORIZED', message: 'Unauthorized: Invalid authentication token.' };
    return {
      authorized: isMatch,
      status: isMatch ? 200 : 401,
      reason: isMatch ? null : 'Unauthorized: Invalid authentication token.',
      payload
    };
  }

  const missingPayload = { success: false, error: 'UNAUTHORIZED', message: 'Missing authentication credentials (Bearer token or x-api-key required).' };
  return {
    authorized: false,
    status: 401,
    reason: missingPayload.message,
    payload: missingPayload
  };
}

export function sendJsonResponse(reply, data, status = 200, cacheSeconds = 0, customCors = null) {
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
          : status === 503 ? 'SERVICE_UNAVAILABLE'
          : 'INTERNAL_SERVER_ERROR'
      };
    }
  }

  // Automatically sanitize any error payloads before sending over the wire
  if (responsePayload && typeof responsePayload === 'object') {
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
    reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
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
    // V4 Zero-Leakage: Never allow shared CDN/proxy caching across user/workspace Cookie boundaries.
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

export function sendMethodNotAllowedResponse(reply, allow, customCors = null) {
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
    reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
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

export function createBoundJsonResponse(reply, origin = null) {
  return function boundJsonResponse(data, status = 200, cacheSeconds = 0, customCors = null) {
    let cors = customCors;
    if (origin) {
      const hasOriginKey = customCors && Object.keys(customCors).some((k) => k.toLowerCase() === 'access-control-allow-origin');
      cors = hasOriginKey ? customCors : { 'Access-Control-Allow-Origin': origin, ...(customCors || {}) };
    }
    return sendJsonResponse(reply, data, status, cacheSeconds, cors);
  };
}

export function createBoundMethodNotAllowed(reply, origin = null) {
  return function boundMethodNotAllowed(allow, customCors = null) {
    let cors = customCors;
    if (origin) {
      const hasOriginKey = customCors && Object.keys(customCors).some((k) => k.toLowerCase() === 'access-control-allow-origin');
      cors = hasOriginKey ? customCors : { 'Access-Control-Allow-Origin': origin, ...(customCors || {}) };
    }
    return sendMethodNotAllowedResponse(reply, allow, cors);
  };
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
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com https://unpkg.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://api.pinterest.com https://cdn.jsdelivr.net https:; base-uri 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none';"
};

// In-Memory SWR Cache & Single-Flight Request Coalescing (Canonical TtlSingleflightCache)
const MAX_CACHE_ENTRIES = 512;
export const edgeCache = new TtlSingleflightCache({
  maxEntries: MAX_CACHE_ENTRIES,
  defaultTtlMs: 15_000,
  defaultStaleMs: 60_000
});
export const inflightPromises = edgeCache.inflight;
export const swrInflightPromises = edgeCache.swrInflight;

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
  'account_type',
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
