/**
 * Dual-Auth Gate Security Core (src/http/auth-gate.mjs)
 * Layer-1 module (`node:crypto` + `../lib/validators.mjs` only; 0 cycles).
 */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { hasMalformedRequestTarget, normalizeRawUrlPathForRouter, sanitizeRequestHost } from '../lib/validators.mjs';
import { isTrustedProxyPeerIp } from './client-ip.mjs';

export {
  LOGIN_MAX_FAILURES, LOGIN_LOCKOUT_WINDOW_MS, getTrustedClientIp,
  checkLoginRateLimit, recordLoginFailure, clearLoginFailures
} from './client-ip.mjs';

export const SESSION_COOKIE_NAME = 'pae_session';
const EDGE_SHIELD_COOKIE_NAME = 'pae_shield_auth';
const EDGE_AUTH_HEADER_NAME = 'x-pae-edge-auth';
const EDGE_AUTH_COOKIE_MARKER = 'cookie';
export const CSRF_HEADER_NAME = 'x-csrf-token';
export const CSRF_META_NAME = 'csrf-token';
export const SESSION_MAX_AGE_SEC = 604800; // 7 days

const BROWSER_SESSION_COOKIE_RE = new RegExp(
  `(?:^|;)\\s*(?:${EDGE_SHIELD_COOKIE_NAME}|${SESSION_COOKIE_NAME})=`,
  'i'
);

const HKDF_SALT = Buffer.from('pae-browser-session-v1', 'utf8');
const HKDF_INFO_SESSION = Buffer.from('pae-session-cookie-v1', 'utf8');
const HKDF_INFO_CSRF = Buffer.from('pae-csrf-token-v1', 'utf8');
const DEV_ONLY_SESSION_MASTER = 'pae-dev-only-session-master-salt-v1';

const derivedSubkeyCache = new Map();
const MAX_SUBKEY_CACHE_ENTRIES = 32;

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

  const isTest = resolvedNodeEnv === 'test' || resolvedEnvironment === 'test' || (!hasExplicitEnv && Boolean(globalThis.__PAE_TEST_MODE__));
  const isDev = !isTest && (resolvedNodeEnv === 'development' || resolvedEnvironment === 'development' || resolvedNodeEnv === 'dev' || resolvedEnvironment === 'dev');
  const isExplicitNonProd = isTest || isDev;
  return { mode: isTest ? 'test' : (isDev ? 'development' : ''), isProd: !isExplicitNonProd, isTest, isDev, isExplicitNonProd, hasExplicitEnv };
}

function readRequestHeaderNormalized(request, name, arrayJoiner = ', ') {
  const headers = request?.headers;
  if (!headers) return '';
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return String(headers.get(name) ?? '');
  }
  const lower = String(name).toLowerCase();
  let raw = headers[lower] ?? headers[name];
  if (raw === undefined && typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        raw = headers[key];
        break;
      }
    }
  }
  if (raw !== undefined && raw !== null) {
    return Array.isArray(raw) ? raw.join(arrayJoiner) : String(raw);
  }
  if (typeof headers.get === 'function') {
    return String(headers.get(name) ?? '');
  }
  return '';
}

const getRequestHeader = (request, name) => readRequestHeaderNormalized(request, name, ', ');

/**
 * Canonical origin browser-session detector shared by machine-only routes.
 * Returns true if origin auth mode is `'session'`, the edge-auth provenance header
 * carries `'cookie'`, or incoming cookies include the edge shield or origin session cookie.
 */
export function isBrowserSessionRequest(request) {
  if (!request || typeof request !== 'object') return false;
  if (request.authMode === 'session' || request.paeAuthMode === 'session') return true;
  const edgeAuthHeader = readRequestHeaderNormalized(request, EDGE_AUTH_HEADER_NAME, ',');
  if (edgeAuthHeader.split(',').some((part) => part.trim().toLowerCase() === EDGE_AUTH_COOKIE_MARKER)) return true;
  const rawCookieHeader = readRequestHeaderNormalized(request, 'cookie', '; ');
  return BROWSER_SESSION_COOKIE_RE.test(rawCookieHeader);
}

function readSecretField(env, key, allowProcessFallback) {
  if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, key)) {
    return String(env[key] ?? '').trim();
  }
  if (allowProcessFallback && typeof process !== 'undefined' && process.env) {
    return String(process.env[key] ?? '').trim();
  }
  return '';
}

export function inspectAuthConfig(env = {}) {
  const envMode = resolveRuntimeEnvMode(env);
  const allowProc = !envMode.isExplicitNonProd;
  const primaryApiKey = readSecretField(env, 'API_SECRET_KEY', allowProc);
  const prevApiKey = readSecretField(env, 'API_SECRET_KEY_PREV', allowProc);
  const shieldPin = readSecretField(env, 'SHIELD_PIN', allowProc);
  const sessionHmacSecret = readSecretField(env, 'SESSION_HMAC_SECRET', allowProc);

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

const MAX_CF_VISITOR_LEN = 256;
const PUBLIC_GET_EXACT_PATHS = new Set([
  '/login', '/api/health', '/pae-shell.js', '/robots.txt', '/favicon.ico', '/favicon.svg', '/favicon.png'
]);
const csrfFail = (reason) => ({ ok: false, status: 403, error: 'CSRF_REJECTED', reason });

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

function resolveTrustedRequestProto(request, env = {}) {
  const rawProto = String(request?.protocol || '').trim().toLowerCase();
  if (rawProto === 'https' || rawProto === 'https:') return 'https:';
  const rawUrl = (typeof request?.fullUrl === 'string' && request.fullUrl)
    ? request.fullUrl
    : (typeof request?.url === 'string' ? request.url : '');
  if (!rawProto && rawUrl.trim().toLowerCase().startsWith('https://')) return 'https:';
  const rawPeerIp = String(
    request?.raw?.socket?.remoteAddress || request?.socket?.remoteAddress ||
    request?.raw?.connection?.remoteAddress || request?.ip || ''
  ).trim();
  if (!rawPeerIp || !isTrustedProxyPeerIp(rawPeerIp, env)) return 'http:';
  const rawTrustCf = (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'TRUST_CLOUDFLARE_HEADER'))
    ? env.TRUST_CLOUDFLARE_HEADER
    : (typeof process !== 'undefined' ? process.env?.TRUST_CLOUDFLARE_HEADER : undefined);
  if (String(rawTrustCf ?? '').trim() === '1') {
    const cfScheme = parseCfVisitorScheme(getRequestHeader(request, 'cf-visitor'));
    if (cfScheme) return cfScheme;
  }
  const xfp = getRequestHeader(request, 'x-forwarded-proto').split(',')[0].trim().toLowerCase();
  return xfp === 'https' ? 'https:' : 'http:';
}

export const resolveTrustedRequestProtoForTest = resolveTrustedRequestProto;

export function verifyRequestSameOrigin(request, env = {}) {
  const secFetchSite = getRequestHeader(request, 'sec-fetch-site').trim().toLowerCase();
  const originHeader = getRequestHeader(request, 'origin').trim();
  const hasOrigin = Boolean(originHeader);
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return { ok: false, reason: 'Cross-site Sec-Fetch-Site header rejected.', hasOrigin, secFetchSite, reqProto: '' };
  }
  if (!hasOrigin) {
    return { ok: true, reason: null, hasOrigin: false, secFetchSite, reqProto: '' };
  }

  let parsedOrigin;
  try { parsedOrigin = new URL(originHeader); } catch (_) {
    return { ok: false, reason: 'Malformed Origin header.', hasOrigin: true, secFetchSite, reqProto: '' };
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return { ok: false, reason: 'Invalid Origin scheme.', hasOrigin: true, secFetchSite, reqProto: '' };
  }

  const originHost = parsedOrigin.host.toLowerCase();
  const originFull = parsedOrigin.origin.toLowerCase();
  const rawHostHeader = getRequestHeader(request, 'host').trim();
  const reqProto = resolveTrustedRequestProto(request, env);
  const fallbackAuthority = request?.fullUrl
    ? extractAuthorityFromUrl(request.fullUrl)
    : (request?.url ? extractAuthorityFromUrl(request.url) : '');
  const candidateHost = rawHostHeader || fallbackAuthority;
  let normalizedReqHost = '';
  if (candidateHost) {
    const hostCheck = sanitizeRequestHost(candidateHost);
    if (!hostCheck.valid) {
      return { ok: false, reason: 'Malformed Host header.', hasOrigin: true, secFetchSite, reqProto };
    }
    normalizedReqHost = normalizeHostDefaultPort(hostCheck.host, reqProto);
  }

  const allowedOrigins = String(env?.ALLOWED_ORIGINS || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter((s) => Boolean(s) && s !== '*');
  const isAllowedOrigin = allowedOrigins.includes(originFull);
  if (reqProto === 'https:' && parsedOrigin.protocol === 'http:' && !isAllowedOrigin) {
    return { ok: false, reason: 'Origin scheme downgrade rejected.', hasOrigin: true, secFetchSite, reqProto };
  }

  const hostMatches = Boolean(normalizedReqHost) && (
    originHost === normalizedReqHost ||
    (Boolean(rawHostHeader) && originHost === rawHostHeader.toLowerCase())
  );
  if (!hostMatches && !isAllowedOrigin) {
    return { ok: false, reason: 'Origin mismatch rejected.', hasOrigin: true, secFetchSite, reqProto };
  }
  return { ok: true, reason: null, hasOrigin: true, secFetchSite, reqProto };
}

export function verifyCookieCsrf(request, env = {}) {
  const expectedToken = String(request?.csrfToken || verifySessionCookie(request, env).csrfToken || '').trim();
  if (!expectedToken) return csrfFail('Missing session CSRF context.');

  const providedToken = getRequestHeader(request, CSRF_HEADER_NAME).trim();
  if (!providedToken || !timingSafeEqualStr(providedToken, expectedToken)) {
    return csrfFail('Missing or invalid x-csrf-token header.');
  }

  const sameOrigin = verifyRequestSameOrigin(request, env);
  if (!sameOrigin.ok) return csrfFail(sameOrigin.reason);

  return { ok: true, status: 200, error: null, reason: null };
}

export function isPublicUnauthenticatedRoute(method, pathname) {
  const m = String(method || 'GET').toUpperCase();
  const raw = String(pathname || '/');
  if (hasMalformedRequestTarget(raw)) return false;
  const pathLower = normalizeRawUrlPathForRouter(raw).toLowerCase();
  if (m === 'GET' || m === 'HEAD') {
    return PUBLIC_GET_EXACT_PATHS.has(pathLower) || pathLower.startsWith('/assets/js/') || pathLower.startsWith('/vendor/');
  }
  return m === 'POST' && (pathLower === '/api/auth/login' || pathLower === '/api/auth/logout');
}
