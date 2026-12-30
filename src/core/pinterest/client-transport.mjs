/**
 * src/core/pinterest/client-transport.mjs
 *
 * Layer-2 Pure Transport Primitives (`0` SQL or `src/modules/` imports):
 * Two-Zone Cookie/CSRF Header Sanitization, Strict Zero-Cookie Endpoint Boundary Rules,
 * Trends Double-Submit CSRF, and Jitter/Backoff Primitives (`< 420 LOC`).
 */

import crypto from 'node:crypto';
import { normalizePinterestCookie } from '../../utils.mjs';
import {
  encodeHeaderPath,
  sanitizeHeaderByteString,
  sanitizeOutgoingHeaders
} from './header-encoding.mjs';

const PINTEREST_ORIGIN = 'https://www.pinterest.com';
const TRENDS_ORIGIN = 'https://trends.pinterest.com';
const TRENDS_HOST_RE = /^https?:\/\/trends\.pinterest\.com(?:\/|\?|#|$)/i;
const PUBLIC_SSR_HTML_URL_RE = /^https?:\/\/(?!api\.|widgets\.)(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/+(?!\/|resource(?:\/|$)|api(?:\/|$)|v1(?:\/|$)|v3(?:\/|$)|_)/i;

export const COOKIE_ZONES = Object.freeze({
  AUTH_SESSION: 'auth_session',
  ZERO_COOKIE: 'zero_cookie'
});

const STRICT_ZERO = Object.freeze({ zone: COOKIE_ZONES.ZERO_COOKIE, strictZeroCookie: true });

export const ENDPOINT_BOUNDARY_RULES = Object.freeze({
  related_pin_feed: STRICT_ZERO,
  related_modules: Object.freeze({ zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true }),
  search_pins: Object.freeze({ zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: true, requiresAuthCookie: false }),
  board_more_ideas: Object.freeze({ zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true }),
  best_pins_ideas: STRICT_ZERO,
  search_tab_ideas: Object.freeze({ zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true }),
  home_feed: Object.freeze({ zone: COOKIE_ZONES.AUTH_SESSION, allowGuestRetry: false, requiresAuthCookie: true }),
  pin_resource: STRICT_ZERO,
  pidgets: STRICT_ZERO,
  user_resource: STRICT_ZERO,
  user_activity_pins: STRICT_ZERO,
  boards_resource: STRICT_ZERO,
  board_feed: STRICT_ZERO,
  board_sections: STRICT_ZERO,
  advanced_typeahead: STRICT_ZERO,
  search_boards: STRICT_ZERO,
  interest_resource: STRICT_ZERO,
  trends_api: Object.freeze({ zone: COOKIE_ZONES.ZERO_COOKIE, strictZeroCookie: true, extraHeaders: Object.freeze({ 'x-new-site': 'true' }) }),
  ssr_page_zero_cookie: STRICT_ZERO
});

export const STRICT_ZERO_COOKIE_URL_PATTERNS = Object.freeze([
  /\/+resource\/+UserActivityPinsResource\b/i,
  /\/+resource\/+BoardsResource\b/i,
  /\/+resource\/+BoardResource\/+get\b/i,
  /\/+resource\/+BoardFeedResource\b/i,
  /\/+resource\/+BoardSectionsResource\b/i,
  /\/+resource\/+AdvancedTypeaheadResource\b/i,
  /\/+resource\/+InterestResource\b/i,
  /\/+resource\/+BestPinsFeedAltResource\b/i,
  /\/+resource\/+RelatedPinFeedResource\b/i,
  /\/+resource\/+PinResource\b/i,
  /\/+resource\/+UserResource\b/i,
  /widgets\.pinterest\.com\/+v3\/+pidgets\b/i,
  /api\.pinterest\.com\/+url_shortener\//i,
  /\/+v1\/+urls\/+count\.json\b/i,
  /\.rss(?:\?|#|$)/i,
  TRENDS_HOST_RE,
  /^https?:\/\/(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+\/+pin\/+[0-9]+(?:\/|\?|#|$)/i,
  PUBLIC_SSR_HTML_URL_RE
]);

function isTrendsPostRequest(url, method) {
  if (String(method || 'GET').trim().toUpperCase() !== 'POST') return false;
  try { return new URL(String(url || '')).hostname.toLowerCase() === 'trends.pinterest.com'; }
  catch (_) { return /^https?:\/\/trends\.pinterest\.com(?:\/|\?|#|$)/i.test(String(url || '')); }
}

export function formatPinterestAuthCookie(rawCookie) {
  const trimmed = typeof rawCookie === 'string' ? rawCookie.trim() : '';
  if (!trimmed) return '';
  const normalized = normalizePinterestCookie(trimmed, { authFlag: 1 });
  return (normalized && normalized.includes('_auth=1')) ? normalized : '';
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

export function isVpsRuntimeZeroAuthEgress(env = process.env) {
  const eff = (env && typeof env === 'object') ? env : (typeof process !== 'undefined' ? process.env : null);
  return String(eff?.PAE_VPS_RUNTIME || '').trim() === '1';
}

const TRENDS_SYNTHETIC_CSRF_COOKIE_RE = /^csrftoken=[0-9a-f]{16,128}$/i;
const SESSION_OR_AUTH_COOKIE_RE = /(?:^|;\s*)(?:_pinterest_sess\s*=|_auth\s*=\s*1(?:\s*;|$))/i;

function buildVpsAuthEgressBlockedError(detail = 'Authenticated Pinterest cookie egress is blocked on VPS runtime.') {
  return Object.assign(new Error(detail), { status: 503, code: 'VPS_AUTH_COOKIE_EGRESS_BLOCKED' });
}

export function assertVpsZeroAuthCookieEgress({ zone, headers, url = '', method = '', env = process.env } = {}) {
  if (!isVpsRuntimeZeroAuthEgress(env)) return;
  if (normalizeZone(zone) === 'AUTH_COOKIE') throw buildVpsAuthEgressBlockedError();
  const norm = normalizeHeadersToPlainObject(headers, { skipNullValues: true, stringifyPlainValues: true });
  let cookieVal = '', csrfVal = '', cookieCount = 0, csrfCount = 0;
  for (const [k, v] of Object.entries(norm)) {
    const lower = k.toLowerCase();
    const str = String(v ?? '').trim();
    if (!str) continue;
    if (lower === 'cookie') { cookieCount += 1; cookieVal = str; }
    else if (lower === 'x-csrftoken') { csrfCount += 1; csrfVal = str; }
  }
  if (cookieCount === 0 && csrfCount === 0) return;
  if (SESSION_OR_AUTH_COOKIE_RE.test(cookieVal)) throw buildVpsAuthEgressBlockedError();
  const isValidTrendsCsrf = isTrendsPostRequest(url, method)
    && cookieCount === 1 && csrfCount === 1
    && TRENDS_SYNTHETIC_CSRF_COOKIE_RE.test(cookieVal)
    && cookieVal.slice('csrftoken='.length) === csrfVal;
  if (!isValidTrendsCsrf) throw buildVpsAuthEgressBlockedError();
}

function isBaseSearchBoardsUrl(url) {
  const urlStr = String(url || '');
  if (!/(?:\/+resource\/+|\/+)BaseSearchResource\b/i.test(urlStr)) return false;
  const decoded = urlStr
    .replace(/\+/g, ' ')
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => {
      try { return decodeURIComponent(m); } catch (_) { return m; }
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return /"scope"\s*:\s*"boards"/i.test(decoded) || /[?&]scope=boards(?=[&#]|$)/i.test(decoded);
}

export function resolveEffectiveZoneForUrl(url, rawZone = 'ZERO_COOKIE') {
  const urlStr = String(url || '');
  for (const pattern of STRICT_ZERO_COOKIE_URL_PATTERNS) {
    if (pattern.test(urlStr)) return 'ZERO_COOKIE';
  }
  if (isBaseSearchBoardsUrl(urlStr)) return 'ZERO_COOKIE';
  return normalizeZone(rawZone);
}

export function resolveUrlCookieZone(urlStr, endpointHint = '') {
  const u = String(urlStr || '');
  if (TRENDS_HOST_RE.test(u)) return ENDPOINT_BOUNDARY_RULES.trends_api;
  if (/PinResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.pin_resource;
  if (/widgets\.pinterest\.com\/+v3\/+pidgets/i.test(u)) return ENDPOINT_BOUNDARY_RULES.pidgets;
  if (/UserActivityPinsResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.user_activity_pins;
  if (/UserResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.user_resource;
  if (/BoardSectionsResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_sections;
  if (/BoardsResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.boards_resource;
  if (/\/+resource\/+BoardResource\/+get\b/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_feed;
  if (/BoardFeedResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_feed;
  if (/AdvancedTypeaheadResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.advanced_typeahead;
  if (/InterestResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.interest_resource;
  if (/BestPinsFeedAltResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.best_pins_ideas;
  if (/RelatedPinFeedResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.related_pin_feed;
  if (STRICT_ZERO_COOKIE_URL_PATTERNS.some((re) => re.test(u))) return ENDPOINT_BOUNDARY_RULES.ssr_page_zero_cookie;
  if (isBaseSearchBoardsUrl(u)) return ENDPOINT_BOUNDARY_RULES.search_boards;

  if (endpointHint && ENDPOINT_BOUNDARY_RULES[endpointHint]) return ENDPOINT_BOUNDARY_RULES[endpointHint];
  if (/BaseSearchResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.search_pins;
  if (/RelatedModulesResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.related_modules;
  if (/SearchTabResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.search_tab_ideas;
  if (/UserHomefeedResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.home_feed;
  if (/BoardContentRecommendationResource\/+get/i.test(u)) return ENDPOINT_BOUNDARY_RULES.board_more_ideas;
  return ENDPOINT_BOUNDARY_RULES.ssr_page_zero_cookie;
}

const isHeadersLike = (input) => Boolean(
  input && typeof input === 'object' && !Array.isArray(input) &&
  (typeof input.entries === 'function' || typeof input.forEach === 'function')
);

const isForbiddenHeaderKey = (k) => k === '__proto__' || k === 'constructor' || k === 'prototype';

export function normalizeHeadersToPlainObject(
  input,
  { skipNullValues = false, stringifyPlainValues = false } = {}
) {
  const out = {};
  if (!input) return out;
  if (isHeadersLike(input)) {
    const pushEntry = (key, value) => {
      if (skipNullValues && (key === undefined || key === null || value === undefined || value === null)) return;
      const k = String(key);
      if (isForbiddenHeaderKey(k)) return;
      out[k] = String(value ?? '');
    };
    if (typeof input.entries === 'function') {
      for (const [key, value] of input.entries()) pushEntry(key, value);
    } else {
      input.forEach((value, key) => pushEntry(key, value));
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

export function stripAllCookiesFromHeaders(headers = {}) {
  const clean = normalizeHeadersToPlainObject(headers, { skipNullValues: true, stringifyPlainValues: true });
  for (const key of Object.keys(clean)) {
    const lower = key.toLowerCase();
    if (lower === 'cookie' || lower === 'x-csrftoken') {
      delete clean[key];
    }
  }
  return clean;
}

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
    if (authCookie) target['Cookie'] = authCookie;
  } else if (isTrendsPostRequest(url, method)) {
    for (const key of Object.keys(target)) {
      const lower = key.toLowerCase();
      if (lower === 'origin' || lower === 'referer') delete target[key];
    }
    const csrfToken = crypto.randomBytes(16).toString('hex');
    target['Cookie'] = `csrftoken=${csrfToken}`;
    target['X-CSRFToken'] = csrfToken;
    target['Origin'] = TRENDS_ORIGIN;
    target['Referer'] = `${TRENDS_ORIGIN}/`;
  }

  return target;
}

export function getStandardPinterestHeaders({
  cookie = '',
  referer = `${PINTEREST_ORIGIN}/`,
  zone = 'ZERO_COOKIE',
  url = '',
  method = '',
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
    const safeReferer = sanitizeHeaderByteString(referer, 'referer');
    if (safeReferer) headers['Referer'] = safeReferer;
  }
  if (extra) mergeHeadersCaseInsensitive(headers, extra);
  if (extraHeaders) mergeHeadersCaseInsensitive(headers, extraHeaders);
  return sanitizeOutgoingHeaders(enforceCookieZoneHeaders(headers, { zone, cookie, url, method }));
}

export function getPinterestXhrHeaders(username = '', activeCookie = '', options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim();
  const rawSrc = String(options.sourceUrl || (cleanUser ? `/${cleanUser}/_created/` : '/')).trim() || '/';
  const isFullSrc = /^https?:\/\//i.test(rawSrc);
  const src = encodeHeaderPath(isFullSrc || rawSrc.startsWith('/') ? rawSrc : `/${rawSrc}`) || '/';
  const handler = options.handler || (cleanUser ? `www/${cleanUser}/_created.js` : 'www/index.js');

  return getStandardPinterestHeaders({
    cookie: activeCookie,
    zone: options.zone || 'ZERO_COOKIE',
    referer: isFullSrc ? src : `${PINTEREST_ORIGIN}${src}`,
    extraHeaders: {
      'X-Pinterest-AppState': 'active',
      'X-Pinterest-PWS-Handler': handler,
      'X-Pinterest-Source-Url': src,
      ...normalizeHeadersToPlainObject(options.extraHeaders)
    }
  });
}

export function buildBaseXhrHeaders({ sourceUrl = '/', handler = 'www/index.js', referer = null, extraHeaders = {} } = {}) {
  const rawSource = String(sourceUrl || '/').trim() || '/';
  const isFullSource = /^https?:\/\//i.test(rawSource);
  const cleanSource = encodeHeaderPath(isFullSource || rawSource.startsWith('/') ? rawSource : `/${rawSource}`) || '/';
  const cleanReferer = referer ? encodeHeaderPath(referer) : (isFullSource ? cleanSource : `${PINTEREST_ORIGIN}${cleanSource}`);
  const normalizedExtra = normalizeHeadersToPlainObject(extraHeaders, { skipNullValues: true, stringifyPlainValues: true });
  return sanitizeOutgoingHeaders({
    'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
    'X-App-Version': CANONICAL_FINGERPRINT.APP_VERSION,
    'Accept': 'application/json, text/javascript, */*, q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Pinterest-AppState': 'active',
    'X-Pinterest-PWS-Handler': handler,
    'X-Pinterest-Source-Url': cleanSource,
    'Referer': cleanReferer,
    'Sec-Ch-Ua': `"Google Chrome";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Chromium";v="${CANONICAL_FINGERPRINT.CHROME_MAJOR}", "Not_A Brand";v="24"`,
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'priority': 'u=0, i',
    ...normalizedExtra
  });
}

function readResponseHeaderCaseInsensitive(res, lowerName) {
  const headers = res?.headers;
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') return headers.get(lowerName) ?? null;
  for (const [k, v] of Object.entries(headers)) if (String(k).toLowerCase() === lowerName) return v ?? null;
  return null;
}

export function extractRetryAfterHeader(res) {
  const retryAfter = readResponseHeaderCaseInsensitive(res, 'retry-after');
  if (retryAfter !== null && retryAfter !== undefined && String(retryAfter).trim() !== '') return retryAfter;
  const xRetryAfter = readResponseHeaderCaseInsensitive(res, 'x-retry-after');
  return (xRetryAfter !== null && xRetryAfter !== undefined && String(xRetryAfter).trim() !== '') ? xRetryAfter : null;
}

export function isPinterestRateLimitedHeader(res) {
  const raw = readResponseHeaderCaseInsensitive(res, 'x-pinterest-rate-limited');
  if (raw === null || raw === undefined) return false;
  const normalized = String(raw).trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

export function randomJitterMs(min = 2500, max = 4000) {
  const low = Math.min(min, max), high = Math.max(min, max);
  return low + Math.floor(Math.random() * (high - low + 1));
}

export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))); }

export function parseRetryAfterSeconds(headerValue, defaultSec = 3) {
  if (headerValue === null || headerValue === undefined || headerValue === '') return defaultSec;
  if (typeof headerValue === 'number') return Number.isFinite(headerValue) && headerValue > 0 ? Math.max(1, Math.ceil(headerValue)) : defaultSec;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return defaultSec;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) { const num = Number(trimmed); return Number.isFinite(num) && num > 0 ? Math.max(1, Math.ceil(num)) : defaultSec; }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) { const diff = Math.ceil((parsedDate - Date.now()) / 1000); return diff > 0 ? diff : defaultSec; }
  return defaultSec;
}
