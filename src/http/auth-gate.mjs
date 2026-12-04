/**
 * Dual-Auth Gate Security Core (src/http/auth-gate.mjs)
 * Layer-1 module (`node:crypto` + `../lib/validators.mjs` only; 0 cycles).
 */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { hasMalformedRequestTarget, normalizeRawUrlPathForRouter, sanitizeRequestHost } from '../lib/validators.mjs';

export const SESSION_COOKIE_NAME = 'pae_session';
export const CSRF_HEADER_NAME = 'x-csrf-token';
export const CSRF_META_NAME = 'csrf-token';
export const SESSION_MAX_AGE_SEC = 604800; // 7 days
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCKOUT_WINDOW_MS = 600_000; // 10 minutes

const LOGIN_RATE_STORE_MAX_KEYS = 2000;
const HKDF_SALT = Buffer.from('pae-browser-session-v1', 'utf8');
const HKDF_INFO_SESSION = Buffer.from('pae-session-cookie-v1', 'utf8');
const HKDF_INFO_CSRF = Buffer.from('pae-csrf-token-v1', 'utf8');
const DEV_ONLY_SESSION_MASTER = 'pae-dev-only-session-master-salt-v1';

const loginFailureStore = new Map();
const derivedSubkeyCache = new Map();
const MAX_SUBKEY_CACHE_ENTRIES = 32;

export function _resetLoginRateLimiterForTest() {
  loginFailureStore.clear();
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB) && (a.length === b.length);
}

/**
 * Resolves effective runtime environment mode with strict production precedence.
 * Unset/empty mode fails closed (`isProd: true, isExplicitNonProd: false`).
 */
export function resolveRuntimeEnvMode(env = null) {
  const hasEnvNode = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'NODE_ENV'));
  const hasEnvEnvironment = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'ENVIRONMENT'));
  const hasExplicitEnv = hasEnvNode || hasEnvEnvironment;

  const resolvedNodeEnv = String(
    hasEnvNode ? (env.NODE_ENV ?? '') : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.NODE_ENV ?? '') : '')
  ).trim().toLowerCase();
  const resolvedEnvironment = String(
    hasEnvEnvironment ? (env.ENVIRONMENT ?? '') : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.ENVIRONMENT ?? '') : '')
  ).trim().toLowerCase();

  if (resolvedNodeEnv === 'production' || resolvedEnvironment === 'production') {
    return { mode: 'production', isProd: true, isTest: false, isDev: false, isExplicitNonProd: false, hasExplicitEnv };
  }

  const isTest = (
    resolvedNodeEnv === 'test' ||
    resolvedEnvironment === 'test' ||
    (!hasExplicitEnv && Boolean(globalThis.__PAE_TEST_MODE__))
  );
  const isDev = !isTest && (
    resolvedNodeEnv === 'development' || resolvedEnvironment === 'development' ||
    resolvedNodeEnv === 'dev' || resolvedEnvironment === 'dev'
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

function getRequestHeader(request, name) {
  if (!request?.headers) return '';
  if (typeof request.headers.get === 'function') return String(request.headers.get(name) ?? '');
  const lower = String(name).toLowerCase();
  const raw = request.headers[lower] ?? request.headers[name];
  if (Array.isArray(raw)) return raw.join(', ');
  return raw !== undefined && raw !== null ? String(raw) : '';
}

function readSecretField(env, keys, allowProcessFallback) {
  const hasObj = Boolean(env && typeof env === 'object');
  let sawExplicitKey = false;
  if (hasObj) {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(env, k)) {
        sawExplicitKey = true;
        const val = String(env[k] ?? '').trim();
        if (val) return val;
      }
    }
  }
  if (!sawExplicitKey && allowProcessFallback && typeof process !== 'undefined' && process.env) {
    for (const k of keys) {
      const val = String(process.env[k] ?? '').trim();
      if (val) return val;
    }
  }
  return '';
}

export function inspectAuthConfig(env = {}) {
  const envMode = resolveRuntimeEnvMode(env);
  const allowProc = !envMode.isExplicitNonProd;
  const primaryApiKey = readSecretField(
    env,
    ['API_SECRET_KEY', 'ADMIN_KEY', 'INTERNAL_INGEST_KEY', 'PIN_ARBITRAGE_SECRET'],
    allowProc
  );
  const prevApiKey = readSecretField(env, ['API_SECRET_KEY_PREV'], allowProc);
  const shieldPin = readSecretField(env, ['SHIELD_PIN'], allowProc);
  const sessionHmacSecret = readSecretField(env, ['SESSION_HMAC_SECRET'], allowProc);

  const keyEqualsPin = Boolean(
    (primaryApiKey && shieldPin && timingSafeEqualStr(primaryApiKey, shieldPin)) ||
    (prevApiKey && shieldPin && timingSafeEqualStr(prevApiKey, shieldPin))
  );

  let misconfigured = false;
  let misconfiguredReason = '';
  if (keyEqualsPin) {
    misconfigured = true;
    misconfiguredReason = 'Server auth misconfigured: API_SECRET_KEY must not equal SHIELD_PIN.';
  } else if (envMode.isProd && !primaryApiKey) {
    misconfigured = true;
    misconfiguredReason = 'API_SECRET_KEY is not configured on server. Access denied.';
  }

  return {
    envMode,
    primaryApiKey,
    prevApiKey,
    shieldPin,
    sessionHmacSecret,
    keyEqualsPin,
    misconfigured,
    misconfiguredReason,
    allowDevBypass: envMode.isExplicitNonProd && !primaryApiKey && !shieldPin
  };
}

function resolveSessionMasterSecrets(config) {
  if (config.sessionHmacSecret) return [config.sessionHmacSecret];
  const keys = [];
  if (config.primaryApiKey) keys.push(config.primaryApiKey);
  if (config.prevApiKey && config.prevApiKey !== config.primaryApiKey) keys.push(config.prevApiKey);
  if (keys.length > 0) return keys;
  return config.envMode.isExplicitNonProd ? [DEV_ONLY_SESSION_MASTER] : [];
}

function deriveSubkey(masterSecret, infoBuf, infoTag) {
  const digest = createHash('sha256').update(masterSecret, 'utf8').digest('hex');
  const cacheKey = `${infoTag}:${digest}`;
  const cached = derivedSubkeyCache.get(cacheKey);
  if (cached) return cached;

  const derived = Buffer.from(hkdfSync('sha256', Buffer.from(masterSecret, 'utf8'), HKDF_SALT, infoBuf, 32));
  if (derivedSubkeyCache.size >= MAX_SUBKEY_CACHE_ENTRIES) {
    const oldest = derivedSubkeyCache.keys().next().value;
    if (oldest !== undefined) derivedSubkeyCache.delete(oldest);
  }
  derivedSubkeyCache.set(cacheKey, derived);
  return derived;
}

export function hasForbiddenQueryApiKey(searchParams) {
  return Boolean(searchParams && typeof searchParams.has === 'function' && (searchParams.has('api_key') || searchParams.has('key')));
}

export function verifyMachineApiKey(request, env = {}, precomputedConfig = null) {
  const config = precomputedConfig || inspectAuthConfig(env);
  const headerKey = getRequestHeader(request, 'x-api-key').trim();
  const authHeader = getRequestHeader(request, 'authorization').trim();
  const bearerKey = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const incomingToken = headerKey || bearerKey;

  if (!incomingToken) return { provided: false, matched: false, usedPrevKey: false };
  if (config.misconfigured || (!config.primaryApiKey && !config.prevApiKey)) {
    return { provided: true, matched: false, usedPrevKey: false };
  }

  const matchPrimary = config.primaryApiKey ? timingSafeEqualStr(incomingToken, config.primaryApiKey) : false;
  const matchPrev = config.prevApiKey ? timingSafeEqualStr(incomingToken, config.prevApiKey) : false;
  return { provided: true, matched: matchPrimary || matchPrev, usedPrevKey: !matchPrimary && matchPrev };
}

export function verifyApiAuthentication(request, env = {}) {
  const reqUrl = String(request?.url || request?.raw?.url || '/');
  const qIdx = reqUrl.indexOf('?');
  if (qIdx !== -1 && hasForbiddenQueryApiKey(new URLSearchParams(reqUrl.slice(qIdx + 1)))) {
    const msg = 'Passing API keys in URL query string is deprecated and forbidden. Use x-api-key or Authorization header.';
    return { authorized: false, status: 401, reason: msg, payload: { success: false, error: 'UNAUTHORIZED', message: msg } };
  }

  const config = inspectAuthConfig(env);
  if (config.misconfigured) {
    const payload = { success: false, error: 'AUTH_MISCONFIGURED', message: config.misconfiguredReason };
    return { authorized: false, status: 503, reason: payload.message, payload };
  }
  if (!config.primaryApiKey && config.envMode.isExplicitNonProd) {
    return { authorized: true };
  }

  const keyRes = verifyMachineApiKey(request, env, config);
  if (keyRes.provided) {
    const payload = keyRes.matched ? null : { success: false, error: 'UNAUTHORIZED', message: 'Unauthorized: Invalid authentication token.' };
    return { authorized: keyRes.matched, status: keyRes.matched ? 200 : 401, reason: payload?.message || null, payload };
  }

  const msg = 'Missing authentication credentials (Bearer token or x-api-key required).';
  return { authorized: false, status: 401, reason: msg, payload: { success: false, error: 'UNAUTHORIZED', message: msg } };
}

function readCookieFromHeader(cookieHeader, targetName) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx !== -1 && part.slice(0, eqIdx).trim() === targetName) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return '';
}

export function issueSessionCookie(env = {}, { nowSec, maxAgeSec = SESSION_MAX_AGE_SEC, secure = false } = {}) {
  const config = inspectAuthConfig(env);
  const masters = resolveSessionMasterSecrets(config);
  if (masters.length === 0) return null;

  const sessionKey = deriveSubkey(masters[0], HKDF_INFO_SESSION, 'session');
  const csrfKey = deriveSubkey(masters[0], HKDF_INFO_CSRF, 'csrf');
  const iatSec = Math.floor(nowSec !== undefined ? nowSec : (Date.now() / 1000));
  const expSec = iatSec + maxAgeSec;
  const nonce = randomBytes(16).toString('base64url');
  const payload = `${iatSec}.${expSec}.${nonce}`;

  const signature = createHmac('sha256', sessionKey).update(payload).digest('base64url');
  const csrfToken = createHmac('sha256', csrfKey).update(payload).digest('base64url');
  const token = `${payload}.${signature}`;

  const attrs = [`${SESSION_COOKIE_NAME}=${token}`, 'HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${maxAgeSec}`];
  if (secure) attrs.push('Secure');
  return { token, csrfToken, setCookie: attrs.join('; '), iatSec, expSec };
}

export function buildClearSessionCookieHeader({ secure = false } = {}) {
  const attrs = [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function verifySessionCookie(request, env = {}, { nowSec } = {}) {
  const rawToken = readCookieFromHeader(getRequestHeader(request, 'cookie'), SESSION_COOKIE_NAME);
  if (!rawToken) return { present: false, valid: false, csrfToken: '' };

  const parts = rawToken.split('.');
  if (parts.length !== 4) return { present: true, valid: false, csrfToken: '' };
  const [rawIat, rawExp, nonce, sig] = parts;
  if (!/^\d{1,12}$/.test(rawIat) || !/^\d{1,12}$/.test(rawExp) || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{32,64}$/.test(sig)) {
    return { present: true, valid: false, csrfToken: '' };
  }

  const iatSec = Number(rawIat);
  const expSec = Number(rawExp);
  const now = Math.floor(nowSec !== undefined ? nowSec : (Date.now() / 1000));
  if (!Number.isSafeInteger(iatSec) || !Number.isSafeInteger(expSec) || expSec <= now || expSec <= iatSec || iatSec > now + 60 || (expSec - iatSec) > SESSION_MAX_AGE_SEC + 60) {
    return { present: true, valid: false, csrfToken: '' };
  }

  const config = inspectAuthConfig(env);
  if (config.misconfigured) return { present: true, valid: false, csrfToken: '' };

  const payload = `${rawIat}.${rawExp}.${nonce}`;
  for (const master of resolveSessionMasterSecrets(config)) {
    const sessionKey = deriveSubkey(master, HKDF_INFO_SESSION, 'session');
    const expectedSig = createHmac('sha256', sessionKey).update(payload).digest('base64url');
    if (timingSafeEqualStr(sig, expectedSig)) {
      const csrfKey = deriveSubkey(master, HKDF_INFO_CSRF, 'csrf');
      const csrfToken = createHmac('sha256', csrfKey).update(payload).digest('base64url');
      return { present: true, valid: true, csrfToken, iatSec, expSec };
    }
  }
  return { present: true, valid: false, csrfToken: '' };
}

function normalizeHostDefaultPort(validHost, proto) {
  const lower = validHost.toLowerCase();
  if (proto === 'http:' && lower.endsWith(':80')) return lower.slice(0, -3);
  if (proto === 'https:' && lower.endsWith(':443')) return lower.slice(0, -4);
  return lower;
}

function extractAuthorityFromUrl(rawFullUrl) {
  const str = String(rawFullUrl || '');
  const schemeIdx = str.indexOf('://');
  if (schemeIdx === -1) return '';
  const rest = str.slice(schemeIdx + 3);
  let end = rest.length;
  for (const sep of ['/', '?', '#']) {
    const idx = rest.indexOf(sep);
    if (idx !== -1 && idx < end) end = idx;
  }
  return rest.slice(0, end).trim();
}

export function verifyCookieCsrf(request, env = {}) {
  const expectedToken = String(request?.csrfToken || verifySessionCookie(request, env).csrfToken || '').trim();
  if (!expectedToken) {
    return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Missing session CSRF context.' };
  }

  const providedToken = getRequestHeader(request, CSRF_HEADER_NAME).trim();
  if (!providedToken || !timingSafeEqualStr(providedToken, expectedToken)) {
    return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Missing or invalid x-csrf-token header.' };
  }

  const secFetchSite = getRequestHeader(request, 'sec-fetch-site').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Cross-site Sec-Fetch-Site header rejected.' };
  }

  const originHeader = getRequestHeader(request, 'origin').trim();
  if (originHeader) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(originHeader);
    } catch (_) {
      return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Malformed Origin header.' };
    }
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Invalid Origin scheme.' };
    }

    const originHost = parsedOrigin.host.toLowerCase();
    const originFull = parsedOrigin.origin.toLowerCase();
    const rawHostHeader = getRequestHeader(request, 'host').trim();
    const reqProto = request?.protocol === 'https' ? 'https:' : 'http:';

    let normalizedReqHost = '';
    if (rawHostHeader) {
      const hostCheck = sanitizeRequestHost(rawHostHeader);
      if (!hostCheck.valid) {
        return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Malformed Host header.' };
      }
      normalizedReqHost = normalizeHostDefaultPort(hostCheck.host, reqProto);
    } else if (request?.fullUrl) {
      const candidateHost = extractAuthorityFromUrl(request.fullUrl);
      if (candidateHost) {
        const hostCheck = sanitizeRequestHost(candidateHost);
        if (!hostCheck.valid) {
          return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Malformed Host header.' };
        }
        normalizedReqHost = normalizeHostDefaultPort(hostCheck.host, reqProto);
      }
    }

    const allowedOrigins = String(env?.ALLOWED_ORIGINS || '')
      .split(',').map((s) => s.trim().toLowerCase()).filter((s) => Boolean(s) && s !== '*');

    const hostMatches = Boolean(normalizedReqHost) && (
      originHost === normalizedReqHost ||
      (Boolean(rawHostHeader) && originHost === rawHostHeader.toLowerCase())
    );
    if (!hostMatches && !allowedOrigins.includes(originFull)) {
      return { ok: false, status: 403, error: 'CSRF_REJECTED', reason: 'Origin mismatch rejected.' };
    }
  }

  return { ok: true, status: 200, error: null, reason: null };
}

export function getTrustedClientIp(request) {
  const rawIp = request?.ip || request?.socket?.remoteAddress || request?.raw?.socket?.remoteAddress || 'unknown';
  return String(rawIp).trim() || 'unknown';
}

function pruneAndEvictLoginStore(nowMs, maxKeys = LOGIN_RATE_STORE_MAX_KEYS) {
  if (loginFailureStore.size < maxKeys) return;
  for (const [key, list] of loginFailureStore.entries()) {
    const active = list.filter((ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS);
    if (active.length === 0) loginFailureStore.delete(key);
    else loginFailureStore.set(key, active.slice(-LOGIN_MAX_FAILURES));
  }
  while (loginFailureStore.size >= maxKeys) {
    const oldestKey = loginFailureStore.keys().next().value;
    if (oldestKey === undefined) break;
    loginFailureStore.delete(oldestKey);
  }
}

export function checkLoginRateLimit(clientIp, nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const existing = loginFailureStore.get(key);
  if (!existing || existing.length === 0) return { limited: false, retryAfterSec: 0, failures: 0 };
  const recent = existing.filter((ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS).slice(-LOGIN_MAX_FAILURES);
  if (recent.length === 0) {
    loginFailureStore.delete(key);
    return { limited: false, retryAfterSec: 0, failures: 0 };
  }
  if (recent.length >= LOGIN_MAX_FAILURES) {
    loginFailureStore.delete(key);
    loginFailureStore.set(key, recent);
    const retryAfterSec = Math.max(1, Math.ceil((LOGIN_LOCKOUT_WINDOW_MS - (nowMs - recent[0])) / 1000));
    return { limited: true, retryAfterSec, failures: recent.length };
  }
  return { limited: false, retryAfterSec: 0, failures: recent.length };
}

export function recordLoginFailure(clientIp, nowMs = Date.now()) {
  const key = String(clientIp || 'unknown').trim() || 'unknown';
  const existing = loginFailureStore.get(key) || [];
  const recent = existing.filter((ts) => nowMs - ts < LOGIN_LOCKOUT_WINDOW_MS).slice(-(LOGIN_MAX_FAILURES - 1));
  recent.push(nowMs);
  if (loginFailureStore.has(key)) loginFailureStore.delete(key);
  else pruneAndEvictLoginStore(nowMs);
  loginFailureStore.set(key, recent);
  return recent.length;
}

export function clearLoginFailures(clientIp) {
  loginFailureStore.delete(String(clientIp || 'unknown').trim() || 'unknown');
}

export function isPublicUnauthenticatedRoute(method, pathname) {
  const m = String(method || 'GET').toUpperCase();
  const raw = String(pathname || '/');
  if (hasMalformedRequestTarget(raw)) return false;
  const pathLower = normalizeRawUrlPathForRouter(raw).toLowerCase();
  if (m === 'GET' || m === 'HEAD') {
    return (
      pathLower === '/login' ||
      pathLower === '/api/health' ||
      pathLower === '/pae-shell.js' ||
      pathLower === '/robots.txt' ||
      pathLower === '/favicon.ico' ||
      pathLower === '/favicon.svg' ||
      pathLower === '/favicon.png' ||
      pathLower.startsWith('/assets/js/') ||
      pathLower.startsWith('/vendor/')
    );
  }
  if (m === 'POST') {
    return pathLower === '/api/auth/login' || pathLower === '/api/auth/logout';
  }
  return false;
}
