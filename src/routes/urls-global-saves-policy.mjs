/**
 * URL Global Saves Same-Origin & Rate-Limit Policy
 * (src/routes/urls-global-saves-policy.mjs)
 *
 * Layer-5 sibling helper extracted from `./urls-global-saves-guards.mjs` to keep
 * all route modules strictly `<= 418 NL` with zero SCC cycles.
 * Owns trusted proxy scheme resolution, full-origin CSRF/API verification,
 * `getTrustedClientIp`-keyed batch rate limiting, and per-app GET rate limiting.
 */

import { sanitizeRequestHost } from '../lib/validators.mjs';
import { getTrustedClientIp, isTrustedProxyPeerIp } from '../http/client-ip.mjs';
import { timingSafeEqualStr, resolveRuntimeEnvMode } from '../http/security-and-response.mjs';

const BATCH_GLOBAL_SAVES_WINDOW_MS = 60_000;
const BATCH_GLOBAL_SAVES_MAX_REQUESTS = 20;
const BATCH_GLOBAL_SAVES_MAX_KEYS = 2000;
const SINGLE_GLOBAL_SAVES_WINDOW_MS = 60_000;
const SINGLE_GLOBAL_SAVES_MAX_REQUESTS = 30;
const MAX_CF_VISITOR_LEN = 256;

const batchGlobalSavesRateStore = new Map();

export function _resetBatchGlobalSavesRateLimitForTest() {
  batchGlobalSavesRateStore.clear();
}

export function _getBatchGlobalSavesRateStoreStatsForTest() {
  let maxBucketLength = 0;
  for (const timestamps of batchGlobalSavesRateStore.values()) {
    if (Array.isArray(timestamps) && timestamps.length > maxBucketLength) maxBucketLength = timestamps.length;
  }
  return {
    size: batchGlobalSavesRateStore.size,
    maxKeys: BATCH_GLOBAL_SAVES_MAX_KEYS,
    maxTimestampsPerKey: BATCH_GLOBAL_SAVES_MAX_REQUESTS,
    maxBucketLength
  };
}

function getHeaderValue(request, name) {
  if (!request?.headers) return '';
  if (typeof request.headers.get === 'function') return String(request.headers.get(name) ?? '');
  const lower = String(name).toLowerCase();
  const raw = request.headers[lower] ?? request.headers[name];
  if (Array.isArray(raw)) return raw.join(', ');
  return raw !== undefined && raw !== null ? String(raw) : '';
}

function parseCfVisitorScheme(rawHeader) {
  const trimmed = String(rawHeader || '').trim();
  if (!trimmed || trimmed.length > MAX_CF_VISITOR_LEN) return '';
  try {
    const parsed = JSON.parse(trimmed);
    const scheme = typeof parsed?.scheme === 'string' ? parsed.scheme.trim().toLowerCase() : '';
    return (scheme === 'https' || scheme === 'http') ? `${scheme}:` : '';
  } catch (_) {
    return '';
  }
}

function resolveTrustedCsrfRequestProto(request, env = {}) {
  if (request?.protocol === 'https') return 'https:';
  if (!request?.protocol && typeof request?.fullUrl === 'string' && request.fullUrl.toLowerCase().startsWith('https://')) {
    return 'https:';
  }
  const rawPeerIp = String(
    request?.raw?.socket?.remoteAddress ||
    request?.socket?.remoteAddress ||
    request?.raw?.connection?.remoteAddress ||
    request?.ip ||
    ''
  ).trim();
  if (!rawPeerIp || !isTrustedProxyPeerIp(rawPeerIp, env)) return 'http:';
  const rawTrustCf = (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'TRUST_CLOUDFLARE_HEADER'))
    ? env.TRUST_CLOUDFLARE_HEADER
    : (typeof process !== 'undefined' ? process.env?.TRUST_CLOUDFLARE_HEADER : undefined);
  if (String(rawTrustCf ?? '').trim() === '1') {
    const cfScheme = parseCfVisitorScheme(getHeaderValue(request, 'cf-visitor'));
    if (cfScheme) return cfScheme;
  }
  const xfp = getHeaderValue(request, 'x-forwarded-proto').split(',')[0].trim().toLowerCase();
  return xfp === 'https' ? 'https:' : 'http:';
}

export function verifySameOriginBrowserOrApiRequest(request, env = {}) {
  const originHeader = getHeaderValue(request, 'Origin').trim();
  const secFetchSite = getHeaderValue(request, 'Sec-Fetch-Site').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return { allowed: false, reason: 'Cross-site requests to batch-global-saves are forbidden.' };
  }

  if (originHeader) {
    try {
      const parsedOrigin = new URL(originHeader);
      if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
        return { allowed: false, reason: 'Invalid Origin scheme.' };
      }
      const callerOrigin = parsedOrigin.origin.toLowerCase();
      const rawHostHeader = getHeaderValue(request, 'host').trim();
      const reqProto = resolveTrustedCsrfRequestProto(request, env);
      let baseHost = '';
      if (rawHostHeader) {
        const hostCheck = sanitizeRequestHost(rawHostHeader);
        if (!hostCheck.valid) return { allowed: false, reason: 'Malformed Host header.' };
        baseHost = hostCheck.host.toLowerCase();
      } else {
        baseHost = new URL(request.fullUrl || request.url || '', 'http://localhost').host.toLowerCase();
      }
      const expectedHttpHost = baseHost.replace(/:80$/, '');
      const expectedHttpsHost = baseHost.replace(/:443$/, '');
      const expectedOrigin = reqProto === 'https:'
        ? (expectedHttpsHost ? `https://${expectedHttpsHost}` : '')
        : (expectedHttpHost ? `http://${expectedHttpHost}` : '');
      const allowedList = String(env?.ALLOWED_ORIGINS || '')
        .split(',').map((s) => s.trim().toLowerCase()).filter((s) => Boolean(s) && s !== '*');
      const isAllowedOrigin = allowedList.includes(callerOrigin);
      if (reqProto === 'https:' && parsedOrigin.protocol === 'http:' && !isAllowedOrigin) {
        return { allowed: false, reason: 'Origin scheme downgrade rejected.' };
      }
      const originMatches = reqProto === 'https:'
        ? (Boolean(expectedOrigin) && callerOrigin === expectedOrigin)
        : (Boolean(expectedOrigin) && (callerOrigin === expectedOrigin || (Boolean(expectedHttpsHost) && callerOrigin === `https://${expectedHttpsHost}`)));
      if (!originMatches && !isAllowedOrigin) {
        return { allowed: false, reason: `Origin mismatch (${callerOrigin} !== ${expectedOrigin || 'unknown'}).` };
      }
      return { allowed: true };
    } catch (_) {
      return { allowed: false, reason: 'Malformed Origin header.' };
    }
  }

  if (request?.authMode === 'session' || request?.authMode === 'api_key' || secFetchSite === 'same-origin') {
    return { allowed: true };
  }

  const apiKey = getHeaderValue(request, 'x-api-key').trim();
  const authHeader = getHeaderValue(request, 'Authorization').trim();
  const candidateToken = apiKey || (authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '');
  if (candidateToken) {
    const allowProc = !resolveRuntimeEnvMode(env).isExplicitNonProd && typeof process !== 'undefined';
    const pickSecret = (src) => String(src?.API_SECRET_KEY || src?.ADMIN_KEY || src?.INTERNAL_INGEST_KEY || src?.PIN_ARBITRAGE_SECRET || '').trim();
    const expectedSecret = pickSecret(env) || (allowProc ? pickSecret(process.env) : '');
    const expectedPrevSecret = String(env?.API_SECRET_KEY_PREV || '').trim() || (allowProc ? String(process.env?.API_SECRET_KEY_PREV || '').trim() : '');
    if ((expectedSecret && timingSafeEqualStr(candidateToken, expectedSecret)) || (expectedPrevSecret && timingSafeEqualStr(candidateToken, expectedPrevSecret))) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'Invalid API credentials.' };
  }

  return { allowed: false, reason: 'Same-origin Origin header or valid API credentials required.' };
}

function checkSlidingWindowLru(store, key, { nowMs, windowMs, maxRequests, maxKeys }) {
  const existing = store.get(key);
  const recent = existing ? existing.filter((ts) => nowMs - ts < windowMs).slice(-maxRequests) : [];
  const touchLru = (timestamps) => {
    if (store.has(key)) {
      store.delete(key);
    } else {
      while (store.size >= maxKeys) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
    }
    store.set(key, timestamps.slice(-maxRequests));
  };

  if (recent.length >= maxRequests) {
    touchLru(recent);
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((windowMs - (nowMs - recent[0])) / 1000)) };
  }
  recent.push(nowMs);
  touchLru(recent);
  return { limited: false, remaining: Math.max(0, maxRequests - recent.length) };
}

export function enforceBatchGlobalSavesRateLimit(
  request,
  nowMsOrOpts = Date.now(),
  maxRequests = BATCH_GLOBAL_SAVES_MAX_REQUESTS,
  maxKeys = BATCH_GLOBAL_SAVES_MAX_KEYS,
  env = {}
) {
  const isOpts = Boolean(nowMsOrOpts && typeof nowMsOrOpts === 'object');
  const nowMs = isOpts ? (Number(nowMsOrOpts.nowMs) || Date.now()) : (Number(nowMsOrOpts) || Date.now());
  const rawMaxReq = isOpts ? nowMsOrOpts.maxRequests : maxRequests;
  const rawMaxKeys = isOpts ? nowMsOrOpts.maxKeys : maxKeys;
  const effectiveEnv = isOpts ? (nowMsOrOpts.env || {}) : env;
  const safeMaxRequests = Math.max(1, Math.floor(Number(rawMaxReq) || BATCH_GLOBAL_SAVES_MAX_REQUESTS));
  const safeMaxKeys = Math.max(1, Math.floor(Number(rawMaxKeys) || BATCH_GLOBAL_SAVES_MAX_KEYS));
  const clientKey = getTrustedClientIp(request, effectiveEnv);
  return checkSlidingWindowLru(batchGlobalSavesRateStore, clientKey, {
    nowMs,
    windowMs: BATCH_GLOBAL_SAVES_WINDOW_MS,
    maxRequests: safeMaxRequests,
    maxKeys: safeMaxKeys
  });
}

export function createSingleUrlSavesRateLimiter({
  windowMs = SINGLE_GLOBAL_SAVES_WINDOW_MS,
  maxRequests = SINGLE_GLOBAL_SAVES_MAX_REQUESTS,
  maxKeys = BATCH_GLOBAL_SAVES_MAX_KEYS
} = {}) {
  const store = new Map();
  const safeMaxRequests = Math.max(1, Math.floor(Number(maxRequests) || SINGLE_GLOBAL_SAVES_MAX_REQUESTS));
  const safeMaxKeys = Math.max(1, Math.floor(Number(maxKeys) || BATCH_GLOBAL_SAVES_MAX_KEYS));
  return {
    check(request, env = {}, workspaceId = 1, nowMs = Date.now()) {
      const clientIp = getTrustedClientIp(request, env);
      const key = `${clientIp}:${workspaceId}`;
      return checkSlidingWindowLru(store, key, {
        nowMs,
        windowMs,
        maxRequests: safeMaxRequests,
        maxKeys: safeMaxKeys
      });
    }
  };
}
