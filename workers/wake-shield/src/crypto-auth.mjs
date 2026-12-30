/**
 * workers/wake-shield/src/crypto-auth.mjs
 *
 * Layer-0 pure WebCrypto helpers, HMAC-SHA256 expiring cookie token issuance & verification,
 * constant-time comparisons, same-origin CSRF validation, safe logout redirect normalization,
 * and standard no-store security response header builders for Cloudflare Wake-Shield.
 */

export const AUTH_COOKIE_NAME = 'pae_shield_auth';
export const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days (seconds)
export const WAKE_SHIELD_REV_HEADER = 'x-pae-wake-shield-rev';
export const WAKE_SHIELD_CRON_READY_HEADER = 'x-pae-wake-shield-cron-ready';
export const WAKE_SHIELD_PROTOCOL_REV = '2026-12-ws-v3';

const COOKIE_HKDF_SALT = 'pae-wake-shield:cookie-kdf-salt:v2';
const COOKIE_HKDF_INFO = 'pae-wake-shield:browser-session-cookie-hmac:v2';
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  [WAKE_SHIELD_REV_HEADER]: WAKE_SHIELD_PROTOCOL_REV
});

/**
 * Stamps the deterministic Wake-Shield protocol revision header on HTTP responses
 * while passing through status-101 WebSocket Upgrade responses untouched.
 */
export function withWakeShieldRevHeader(response, { cronReady } = {}) {
  if (!response || response.status === 101 || response.webSocket) return response;
  const validCronReady = (cronReady === '1' || cronReady === '0') ? cronReady : null;
  const hasRev = response.headers?.get?.(WAKE_SHIELD_REV_HEADER) === WAKE_SHIELD_PROTOCOL_REV;
  const hasCronReadyHeader = Boolean(response.headers?.has?.(WAKE_SHIELD_CRON_READY_HEADER));
  const cronReadyMatches = validCronReady === null
    ? !hasCronReadyHeader
    : response.headers?.get?.(WAKE_SHIELD_CRON_READY_HEADER) === validCronReady;
  if (hasRev && cronReadyMatches) return response;
  const headers = new Headers(response.headers);
  headers.set(WAKE_SHIELD_REV_HEADER, WAKE_SHIELD_PROTOCOL_REV);
  if (validCronReady !== null) headers.set(WAKE_SHIELD_CRON_READY_HEADER, validCronReady);
  else headers.delete(WAKE_SHIELD_CRON_READY_HEADER);
  return new Response(NULL_BODY_STATUSES.has(response.status) ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

const HTML_SECURITY_HEADERS = Object.freeze({
  ...SECURITY_HEADERS,
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; base-uri 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none';"
});

export function buildNoStoreJsonHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    ...SECURITY_HEADERS,
    ...extra
  };
}

export function buildNoStoreHtmlHeaders(extra = {}) {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    ...HTML_SECURITY_HEADERS,
    ...extra
  };
}

export async function cancelBodySafely(res) {
  try {
    if (res && res.body && !res.bodyUsed && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch (_) {}
}

/**
 * Parses Retry-After HTTP headers (seconds or HTTP-date), JSON retry-delay fields,
 * and `cooldownUntil` timestamps into a positive integer number of seconds (or null).
 */
export function parseRetryAfterSeconds(retryAfterHeader, bodyData = null, nowMs = Date.now()) {
  const candidates = [];
  if (retryAfterHeader !== undefined && retryAfterHeader !== null && String(retryAfterHeader).trim() !== '') {
    const raw = String(retryAfterHeader).trim();
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      candidates.push(Math.ceil(numeric));
    } else {
      const parsedMs = Date.parse(raw);
      if (Number.isFinite(parsedMs) && parsedMs > nowMs) {
        candidates.push(Math.max(1, Math.ceil((parsedMs - nowMs) / 1000)));
      }
    }
  }
  if (bodyData && typeof bodyData === 'object') {
    const errObj = bodyData.error && typeof bodyData.error === 'object' ? bodyData.error : {};
    for (const v of [
      bodyData.retryAfterSeconds, bodyData.retry_after_seconds, bodyData.retryAfter, bodyData.retry_after,
      errObj.retryAfterSeconds, errObj.retry_after_seconds, errObj.retryAfter, errObj.retry_after
    ]) {
      if (v === undefined || v === null || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) candidates.push(Math.ceil(n));
    }
    for (const ts of [bodyData.cooldownUntil, bodyData.cooldown_until, errObj.cooldownUntil, errObj.cooldown_until]) {
      if (!ts) continue;
      const ms = Date.parse(String(ts));
      if (Number.isFinite(ms) && ms > nowMs) {
        candidates.push(Math.max(1, Math.ceil((ms - nowMs) / 1000)));
      }
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

export function isSameOriginCsrfValid(request, url) {
  const reqOrigin = (request.headers.get('Origin') || '').trim();
  const rawSecFetchSite = request.headers.get('Sec-Fetch-Site');
  const secFetchSite = rawSecFetchSite !== null ? rawSecFetchSite.trim().toLowerCase() : null;
  const originMatches = reqOrigin === url.origin;
  const secFetchAllowed = !secFetchSite || secFetchSite === 'same-origin';
  return originMatches && secFetchAllowed;
}

async function deriveShieldCookieHmacKey(secret) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    'HKDF',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: enc.encode(COOKIE_HKDF_SALT),
      info: enc.encode(COOKIE_HKDF_INFO)
    },
    baseKey,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign']
  );
}

async function computeHmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await deriveShieldCookieHmacKey(secret);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  const sigArr = Array.from(new Uint8Array(sigBuf));
  return sigArr.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Constant-time string equality check using WebCrypto SHA-256 digests + XOR loop.
 */
export async function timingSafeEqualWebCrypto(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= (bytesA[i] ^ bytesB[i]);
  }
  return diff === 0 && a.length === b.length;
}

/**
 * Constant-time membership check across an array of valid secrets.
 */
export async function timingSafeIncludes(candidateOrList, allowedOrCandidate) {
  const candidate = typeof candidateOrList === 'string'
    ? candidateOrList
    : (typeof allowedOrCandidate === 'string' ? allowedOrCandidate : null);
  const allowedValues = Array.isArray(allowedOrCandidate)
    ? allowedOrCandidate
    : (Array.isArray(candidateOrList) ? candidateOrList : null);

  if (!candidate || !allowedValues || allowedValues.length === 0) return false;

  let matchFound = false;
  for (const item of allowedValues) {
    if (await timingSafeEqualWebCrypto(candidate, String(item))) {
      matchFound = true;
    }
  }
  return matchFound;
}

/**
 * Issues an expiring `<expUnixSec>.<hmacSha256Hex>` cookie token.
 */
export async function issueShieldCookieToken(secret, nowMs = Date.now(), maxAgeSec = COOKIE_MAX_AGE) {
  const expUnixSec = Math.floor(nowMs / 1000) + Math.max(1, Math.floor(maxAgeSec));
  const expStr = String(expUnixSec);
  const hmacHex = await computeHmacSha256Hex(secret, expStr);
  return `${expStr}.${hmacHex}`;
}

/**
 * Verifies `<expUnixSec>.<hmacSha256Hex>` cookie token in constant time with expiry enforcement.
 */
export async function verifyShieldCookieToken(cookieValue, validSecrets, nowMs = Date.now()) {
  if (typeof cookieValue !== 'string' || !Array.isArray(validSecrets) || validSecrets.length === 0) {
    return false;
  }
  const dotIdx = cookieValue.indexOf('.');
  if (dotIdx <= 0 || cookieValue.indexOf('.', dotIdx + 1) !== -1) {
    return false;
  }
  const expStr = cookieValue.slice(0, dotIdx);
  const providedHmac = cookieValue.slice(dotIdx + 1).toLowerCase();
  if (!/^\d{1,15}$/.test(expStr) || !/^[0-9a-f]{64}$/.test(providedHmac)) {
    return false;
  }

  const expUnixSec = Number(expStr);
  const isUnexpired = Number.isSafeInteger(expUnixSec) && (nowMs / 1000) < expUnixSec;

  let hmacValid = false;
  for (const secret of validSecrets) {
    const expectedHmac = await computeHmacSha256Hex(String(secret), expStr);
    if (await timingSafeEqualWebCrypto(providedHmac, expectedHmac)) {
      hmacValid = true;
    }
  }

  return hmacValid && isUnexpired;
}

export function parseCookie(request, name) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch (_) {
    return match[1];
  }
}

/**
 * Normalizes logout redirect targets strictly to a single-slash same-origin path.
 */
export function resolveSafeLogoutLocation(url) {
  const cleanSearch = new URLSearchParams(url.searchParams);
  cleanSearch.delete('logout');
  const rawPath = url.pathname === '/logout' ? '/' : url.pathname;
  const singleSlashPath = '/' + rawPath.replace(/^\/+/, '').replace(/^\\+/, '');
  const querySuffix = cleanSearch.toString() ? `?${cleanSearch.toString()}` : '';
  const cleanTarget = singleSlashPath === '/logout' ? '/' : `${singleSlashPath}${querySuffix}`;

  try {
    const resolved = new URL(cleanTarget, url.origin);
    if (resolved.origin !== url.origin) {
      return '/';
    }
    const finalPath = '/' + resolved.pathname.replace(/^\/+/, '').replace(/^\\+/, '');
    return `${finalPath}${resolved.search}`;
  } catch (_) {
    return '/';
  }
}
