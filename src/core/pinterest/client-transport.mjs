/**
 * src/core/pinterest/client-transport.mjs
 *
 * Per-host Circuit Breakers, Two-Zone Cookie/CSRF Header Sanitization,
 * Strict Zero-Cookie Endpoint Enforcement, and Jitter/Backoff Primitives.
 */

import crypto from 'node:crypto';
import { normalizePinterestCookie } from '../../utils.mjs';
import {
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
} from '../../lib/circuit-breaker.mjs';

export {
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
};

const PINTEREST_ORIGIN = 'https://www.pinterest.com';
const TRENDS_ORIGIN = 'https://trends.pinterest.com';

export function isTrendsTermImagesUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    const host = parsed.hostname.toLowerCase();
    return (host === 'trends.pinterest.com' || host.startsWith('trends.')) && /\/+term_images(?:\/|$)/i.test(parsed.pathname);
  } catch (_) {
    return /^https?:\/\/trends\.pinterest\.com\/+term_images(?:\/|\?|#|$)/i.test(String(url || ''));
  }
}

export function isPidgetsWidgetHostUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'widgets.pinterest.com' || host.startsWith('widgets.');
  } catch (_) {
    return String(url || '').toLowerCase().includes('widgets.pinterest.com');
  }
}

function isTrendsPostRequest(url, method) {
  if (String(method || 'GET').trim().toUpperCase() !== 'POST') return false;
  try {
    return new URL(String(url || '')).hostname.toLowerCase() === 'trends.pinterest.com';
  } catch (_) {
    return /^https?:\/\/trends\.pinterest\.com(?:\/|\?|#|$)/i.test(String(url || ''));
  }
}

const PUBLIC_SSR_HTML_URL_RE = /^https?:\/\/(?!api\.|widgets\.)(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/+(?!\/|resource(?:\/|$)|api(?:\/|$)|v1(?:\/|$)|v3(?:\/|$)|_)/i;

const STRICT_ZERO_COOKIE_URL_PATTERNS = [
  /\/+resource\/+UserActivityPinsResource\b/i,
  /\/+resource\/+BoardsResource\b/i,
  /\/+resource\/+BoardResource\/+get\b/i,
  /\/+resource\/+BoardFeedResource\b/i,
  /\/+resource\/+BoardSectionsResource\b/i,
  /\/+resource\/+AdvancedTypeaheadResource\b/i,
  /\/+resource\/+InterestResource\b/i,
  /\/+resource\/+PinResource\b/i,
  /\/+resource\/+UserResource\b/i,
  /widgets\.pinterest\.com\/+v3\/+pidgets\b/i,
  /api\.pinterest\.com\/+url_shortener\//i,
  /\/+v1\/+urls\/+count\.json\b/i,
  /\.rss(?:\?|#|$)/i,
  /^https?:\/\/trends\.pinterest\.com(?:\/|\?|#|$)/i,
  /^https?:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/+pin\/+[0-9]+(?:\/|\?|#|$)/i,
  PUBLIC_SSR_HTML_URL_RE
];

/**
 * Routes any Pinterest URL to its isolated per-host CircuitBreaker singleton.
 */
export function resolvePinterestCircuitBreaker(url) {
  try {
    const hostname = new URL(String(url || '')).hostname.toLowerCase();
    if (hostname === 'widgets.pinterest.com' || hostname.startsWith('widgets.')) {
      return globalPidgetsCircuitBreaker;
    }
    if (hostname === 'trends.pinterest.com' || hostname.startsWith('trends.')) {
      return globalTrendsCircuitBreaker;
    }
    if (hostname === 'api.pinterest.com' || hostname.startsWith('api.')) {
      return globalPinterestApiCircuitBreaker;
    }
  } catch (_) {
    const raw = String(url || '').toLowerCase();
    if (raw.includes('widgets.pinterest.com')) return globalPidgetsCircuitBreaker;
    if (raw.includes('trends.pinterest.com')) return globalTrendsCircuitBreaker;
    if (raw.includes('api.pinterest.com')) return globalPinterestApiCircuitBreaker;
  }
  return globalPinterestCircuitBreaker;
}

/**
 * Formats a raw session token or cookie string for Zone-A AUTH_COOKIE endpoints (`_auth=1`).
 * Returns '' if empty/whitespace or no session tokens remain.
 */
export function formatPinterestAuthCookie(rawCookie) {
  if (!rawCookie || typeof rawCookie !== 'string') return '';
  const trimmed = rawCookie.trim();
  if (!trimmed) return '';
  const normalized = normalizePinterestCookie(trimmed, { authFlag: 1 });
  if (!normalized || !normalized.includes('_auth=1')) return '';
  return normalized;
}

export const CANONICAL_FINGERPRINT = {
  CHROME_VERSION: '131.0.0.0',
  CHROME_MAJOR: '131',
  APP_VERSION: '9302641',
  USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

function normalizeZone(rawZone) {
  const upper = String(rawZone || 'ZERO_COOKIE').trim().toUpperCase();
  return (upper === 'AUTH_COOKIE' || upper === 'AUTH_SESSION') ? 'AUTH_COOKIE' : 'ZERO_COOKIE';
}

export function isBaseSearchBoardsUrl(url) {
  const urlStr = String(url || '');
  if (!/(?:\/+resource\/+|\/+)BaseSearchResource\b/i.test(urlStr)) return false;
  const decoded = urlStr
    .replace(/\+/g, ' ')
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
      try { return decodeURIComponent(m); } catch (_) { return m; }
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return /"scope"\s*:\s*"boards"/i.test(decoded)
    || /[?&]scope=boards(?=[&#]|$)/i.test(decoded);
}

/**
 * Enforces strict ZERO_COOKIE routing for public Pinterest resources that must never
 * receive session cookies or CSRF tokens (`UserActivityPinsResource`, `BoardsResource`,
 * `BoardFeedResource`, `BoardSectionsResource`, `AdvancedTypeaheadResource`, `PinResource`,
 * `UserResource`, and Pidgets endpoints).
 */
export function resolveEffectiveZoneForUrl(url, rawZone = 'ZERO_COOKIE') {
  const urlStr = String(url || '');
  for (const pattern of STRICT_ZERO_COOKIE_URL_PATTERNS) {
    if (pattern.test(urlStr)) {
      return 'ZERO_COOKIE';
    }
  }
  if (isBaseSearchBoardsUrl(urlStr)) {
    return 'ZERO_COOKIE';
  }
  return normalizeZone(rawZone);
}

const isHeadersLike = (input) => Boolean(
  input && typeof input === 'object' && !Array.isArray(input) &&
  (typeof input.entries === 'function' || typeof input.forEach === 'function')
);

const isForbiddenHeaderKey = (k) => k === '__proto__' || k === 'constructor' || k === 'prototype';

export function isTimeoutError(err) {
  return Boolean(
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    err?.code === 'ETIMEDOUT' ||
    err?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    String(err?.message || '').toLowerCase().includes('timeout')
  );
}

export function normalizeHeadersToPlainObject(
  input,
  { skipNullValues = false, stringifyPlainValues = false } = {}
) {
  const out = {};
  if (!input) return out;
  if (isHeadersLike(input)) {
    if (typeof input.entries === 'function') {
      for (const [key, value] of input.entries()) {
        if (skipNullValues && (key === undefined || key === null || value === undefined || value === null)) continue;
        const k = String(key);
        if (isForbiddenHeaderKey(k)) continue;
        out[k] = String(value ?? '');
      }
    } else {
      input.forEach((value, key) => {
        if (skipNullValues && (key === undefined || key === null || value === undefined || value === null)) return;
        const k = String(key);
        if (isForbiddenHeaderKey(k)) return;
        out[k] = String(value ?? '');
      });
    }
    return out;
  }
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (Array.isArray(entry) && entry.length >= 2 && entry[0] != null) {
        if (skipNullValues && entry[1] == null) continue;
        const k = String(entry[0]);
        if (isForbiddenHeaderKey(k)) continue;
        out[k] = String(entry[1] ?? '');
      }
    }
    return out;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (isForbiddenHeaderKey(k)) continue;
      if (v === undefined || (skipNullValues && v === null)) continue;
      out[k] = stringifyPlainValues ? String(v) : v;
    }
  }
  return out;
}

export function mergeHeadersCaseInsensitive(target, incoming) {
  const normalized = normalizeHeadersToPlainObject(incoming);
  for (const [k, v] of Object.entries(normalized)) {
    const lower = k.toLowerCase();
    for (const existingKey of Object.keys(target)) {
      if (existingKey.toLowerCase() === lower && existingKey !== k) {
        delete target[existingKey];
      }
    }
    target[k] = v;
  }
  return target;
}

/**
 * Enforces Two-Zone header hygiene:
 * - ZERO_COOKIE: first strips 100% of caller-supplied `cookie` and `x-csrftoken` headers
 *   case-insensitively so workspace Vault cookies (`_pinterest_sess`) can NEVER leak.
 *   Strictly for `POST` requests targeting `trends.pinterest.com` (e.g. `/term_images/`),
 *   synthesizes a fresh random 32-char hex double-submit CSRF token and sets ONLY
 *   `Cookie: csrftoken=<32hex>`, `X-CSRFToken: <32hex>`, `Origin`, and `Referer`.
 * - AUTH_COOKIE: formats `_auth=1` session cookie cleanly, omitting Cookie when empty.
 */
export function enforceCookieZoneHeaders(headersObj, { zone = 'ZERO_COOKIE', cookie = '', url = '', method = '' } = {}) {
  const target = normalizeHeadersToPlainObject(headersObj);
  const effectiveZone = normalizeZone(zone);
  let rawCookie = (typeof cookie === 'string' && cookie.trim()) ? cookie.trim() : '';

  for (const key of Object.keys(target)) {
    const lower = key.toLowerCase();
    if (lower === 'cookie') {
      if (effectiveZone === 'AUTH_COOKIE' && !rawCookie && typeof target[key] === 'string' && target[key].trim()) {
        rawCookie = target[key].trim();
      }
      delete target[key];
    } else if (effectiveZone === 'ZERO_COOKIE' && lower === 'x-csrftoken') {
      delete target[key];
    }
  }

  if (effectiveZone === 'AUTH_COOKIE') {
    const authCookie = formatPinterestAuthCookie(rawCookie);
    if (authCookie) {
      target['Cookie'] = authCookie;
    }
  } else if (isTrendsPostRequest(url, method)) {
    for (const key of Object.keys(target)) {
      const lower = key.toLowerCase();
      if (lower === 'origin' || lower === 'referer') {
        delete target[key];
      }
    }
    const csrfToken = crypto.randomBytes(16).toString('hex');
    target['Cookie'] = `csrftoken=${csrfToken}`;
    target['X-CSRFToken'] = csrfToken;
    target['Origin'] = TRENDS_ORIGIN;
    target['Referer'] = `${TRENDS_ORIGIN}/`;
  }

  return target;
}

/**
 * Returns standard Pinterest request headers with Client-Hints, fingerprint parity,
 * and strict two-zone cookie/CSRF hygiene.
 */
export function getStandardPinterestHeaders({
  cookie = '',
  referer = `${PINTEREST_ORIGIN}/`,
  zone = 'ZERO_COOKIE',
  extra = {},
  extraHeaders = {}
} = {}) {
  const headers = {
    'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
    'X-App-Version': CANONICAL_FINGERPRINT.APP_VERSION,
    'Accept': 'application/json, text/javascript, */*, q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    'Sec-Ch-Ua': `"Google Chrome";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Chromium";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Not_A Brand";v="24"`,
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'priority': 'u=0, i'
  };

  if (referer && typeof referer === 'string') {
    headers['Referer'] = referer;
  }

  // Merge extra + extraHeaders FIRST so neither can smuggle cookies or CSRF into ZERO_COOKIE
  if (extra) {
    mergeHeadersCaseInsensitive(headers, extra);
  }
  if (extraHeaders) {
    mergeHeadersCaseInsensitive(headers, extraHeaders);
  }

  return enforceCookieZoneHeaders(headers, { zone, cookie });
}

/**
 * Page document navigation headers for full HTML fetches.
 */
export const PINTEREST_PAGE_HEADERS = {
  'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Ch-Ua': `"Google Chrome";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Chromium";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Not_A Brand";v="24"`,
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'priority': 'u=0, i',
  'upgrade-insecure-requests': '1',
  'Cache-Control': 'no-cache'
};

/**
 * Returns Pinterest XHR headers for internal resource endpoints.
 */
export function getPinterestXhrHeaders(username = '', activeCookie = '', options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim();
  const src = options.sourceUrl || (cleanUser ? `/${cleanUser}/_created/` : '/');
  const handler = options.handler || (cleanUser ? `www/${cleanUser}/_created.js` : 'www/index.js');

  return getStandardPinterestHeaders({
    cookie: activeCookie,
    zone: options.zone || 'ZERO_COOKIE',
    referer: `${PINTEREST_ORIGIN}${src}`,
    extraHeaders: {
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-PWS-Handler': handler,
      'X-Pinterest-Source-Url': src,
      ...normalizeHeadersToPlainObject(options.extraHeaders)
    }
  });
}

export function randomJitterMs(min = 2500, max = 4000) {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return low + Math.floor(Math.random() * (high - low + 1));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function exponentialBackoffWithFullJitter(attempt = 1, baseMs = 1500, capMs = 15000) {
  const exponent = Math.min(6, Math.max(0, attempt - 1));
  const temp = Math.min(capMs, baseMs * (2 ** exponent));
  return Math.floor(Math.random() * temp);
}

export function parseRetryAfterSeconds(headerValue, defaultSec = 3) {
  if (!headerValue) return defaultSec;
  const num = parseInt(headerValue, 10);
  if (!isNaN(num) && num > 0) return num;
  const parsedDate = Date.parse(headerValue);
  if (!isNaN(parsedDate)) {
    const diff = Math.ceil((parsedDate - Date.now()) / 1000);
    return diff > 0 ? diff : defaultSec;
  }
  return defaultSec;
}
