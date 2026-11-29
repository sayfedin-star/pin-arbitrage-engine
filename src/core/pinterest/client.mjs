/**
 * src/core/pinterest/client.mjs
 *
 * Canonical Core Pinterest Stateless Client & Dispatcher Bridge.
 * Enforces unauthenticated guest session invariants, browser fingerprint parity,
 * jittered rate-limiting, explicit timeouts, and circuit breaking across PAE v6.0.
 * Maintains zero static dependency on `undici` so edge bundles remain lightweight.
 *
 * // [INVARIANT: STRICT-GUEST-SCRAPING]
 * // [INVARIANT: ZERO-LOGGED-IN-COOKIES]
 */

import { sanitizeGuestCookie } from '../../utils.mjs';

export { sanitizeGuestCookie };

export const CANONICAL_FINGERPRINT = {
  CHROME_VERSION: '131.0.0.0',
  CHROME_MAJOR: '131',
  APP_VERSION: '9302641',
  USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

function normalizeHeadersToPlainObject(input) {
  const out = {};
  if (!input) return out;
  if (typeof Headers !== 'undefined' && input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (Array.isArray(entry) && entry.length >= 2 && entry[0] != null) {
        out[String(entry[0])] = String(entry[1] ?? '');
      }
    }
    return out;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

function stripAndSanitizeCookieHeaders(headersObj, explicitCookie = undefined) {
  let rawCookie = explicitCookie;
  for (const key of Object.keys(headersObj)) {
    if (key.toLowerCase() === 'cookie') {
      if (rawCookie === undefined || rawCookie === null || rawCookie === '') {
        rawCookie = headersObj[key];
      }
      delete headersObj[key];
    }
  }
  if (rawCookie !== undefined && rawCookie !== null && rawCookie !== '') {
    const cleanCookie = sanitizeGuestCookie(rawCookie);
    if (cleanCookie) {
      headersObj['Cookie'] = cleanCookie;
    }
  }
  return headersObj;
}

/**
 * Returns standard Pinterest request headers with 100% Client-Hints and fingerprint parity.
 *
 * @param {object} [options]
 * @param {string} [options.cookie]
 * @param {string} [options.referer]
 * @param {object} [options.extra]
 * @param {object} [options.extraHeaders]
 * @returns {Record<string, string>}
 */
export function getStandardPinterestHeaders(options = {}) {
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

  if (options.referer && typeof options.referer === 'string') {
    headers['Referer'] = options.referer;
  }

  // Merge both `extra` and `extraHeaders` BEFORE cookie sanitization so neither can smuggle auth cookies
  if (options.extra) {
    Object.assign(headers, normalizeHeadersToPlainObject(options.extra));
  }
  if (options.extraHeaders) {
    Object.assign(headers, normalizeHeadersToPlainObject(options.extraHeaders));
  }

  return stripAndSanitizeCookieHeaders(headers, options.cookie);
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

  return {
    ...getStandardPinterestHeaders({
      cookie: activeCookie,
      referer: `https://www.pinterest.com${src}`,
      extraHeaders: {
        'X-Pinterest-AppState': 'active',
        'X-Pinterest-PWS-Handler': handler,
        'X-Pinterest-Source-Url': src,
        ...(options.extraHeaders || {})
      }
    })
  };
}

/**
 * Rate-Limiting Jitter Utilities
 * Fail-safe standards require 2500ms - 4000ms delay to absorb anti-bot gates cleanly.
 */
export function randomJitterMs(min = 2500, max = 4000) {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return low + Math.floor(Math.random() * (high - low + 1));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export async function sleepWithJitter(min = 2500, max = 4000) {
  const delay = randomJitterMs(min, max);
  await sleep(delay);
  return delay;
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

/**
 * Circuit Breaker implementation for Pinterest HTTP endpoints.
 * Automatically halts outbound requests when encountering repeated 429 (Rate Limit)
 * or 403 (Forbidden) responses to prevent IP blocks and runner bans.
 */
export class CircuitBreakerOpenError extends Error {
  constructor(message = 'Circuit breaker is OPEN: Pinterest requests temporarily paused to absorb rate limiting') {
    super(message);
    this.name = 'CircuitBreakerOpenError';
    this.code = 'CIRCUIT_BREAKER_OPEN';
  }
}

export class PinterestCircuitBreaker {
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold || 5;
    this.resetTimeoutMs = options.resetTimeoutMs || 30000; // 30s cooldown
    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.state = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
    this.probeInFlight = false;
    this.consecutiveFailures = 0;
    this.lastFailureTime = null;
    this.lastSuccessTime = null;
    this.openedAt = null;
    this.totalTrips = 0;
  }

  _getEffectiveTimeoutMs() {
    return (Number.isFinite(this.activeCooldownMs) && this.activeCooldownMs > 0)
      ? this.activeCooldownMs
      : this.resetTimeoutMs;
  }

  trip(reason = 'HTTP 429/403 Rate Limit', cooldownMs = null) {
    const now = Date.now();
    this.state = 'OPEN';
    this.probeInFlight = false;
    this.openedAt = now;
    this.lastFailureTime = now;
    this.activeCooldownMs = (Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) > 0)
      ? Number(cooldownMs)
      : this.resetTimeoutMs;
    this.lastTripReason = String(reason || 'HTTP 429/403 Rate Limit');
    this.totalTrips += 1;
  }

  canExecute() {
    const now = Date.now();
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this._getEffectiveTimeoutMs()) {
        this.state = 'HALF_OPEN';
        this.probeInFlight = true;
        return true;
      }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      if (this.probeInFlight) {
        return false;
      }
      this.probeInFlight = true;
      return true;
    }
    return true;
  }

  releaseProbe() {
    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
    }
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.lastSuccessTime = Date.now();
  }

  recordFailure(status, error = null) {
    this.lastFailureTime = Date.now();
    const numericStatus = Number(status) || 0;
    const isRateLimitOrForbidden = numericStatus === 429 || numericStatus === 403;
    const isServerOutage = numericStatus >= 500 && numericStatus <= 599;
    const isNetworkAbort = error?.name === 'TimeoutError' || error?.code === 'UND_ERR_CONNECT_TIMEOUT';

    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
      if (isRateLimitOrForbidden || isServerOutage || isNetworkAbort || error) {
        this.consecutiveFailures += 1;
        this.state = 'OPEN';
        this.openedAt = Date.now();
        this.activeCooldownMs = this.resetTimeoutMs;
        this.lastTripReason = numericStatus ? `HTTP ${numericStatus}` : (error?.message || 'Network failure');
        this.totalTrips += 1;
        return;
      }
    }

    if (isRateLimitOrForbidden || isServerOutage || isNetworkAbort) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.state = 'OPEN';
        this.probeInFlight = false;
        this.openedAt = Date.now();
        this.activeCooldownMs = this.resetTimeoutMs;
        this.lastTripReason = numericStatus ? `HTTP ${numericStatus}` : (error?.message || 'Network failure');
        this.totalTrips += 1;
      }
    }
  }

  reset() {
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
  }

  getRemainingCooldownMs() {
    if (this.state !== 'OPEN' || !this.openedAt) return 0;
    return Math.max(0, this._getEffectiveTimeoutMs() - (Date.now() - this.openedAt));
  }

  getState() {
    return {
      state: this.state,
      probeInFlight: this.probeInFlight,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      activeCooldownMs: this._getEffectiveTimeoutMs(),
      lastTripReason: this.lastTripReason,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      totalTrips: this.totalTrips
    };
  }
}

export const globalPinterestCircuitBreaker = new PinterestCircuitBreaker({
  failureThreshold: 5,
  resetTimeoutMs: 30000
});

export const globalPidgetsCircuitBreaker = new PinterestCircuitBreaker({
  failureThreshold: 5,
  resetTimeoutMs: 30000
});

let globalDefaultDispatcher = null;

export function setDefaultDispatcher(dispatcher) {
  globalDefaultDispatcher = dispatcher;
}

export function getDefaultDispatcher() {
  return globalDefaultDispatcher;
}

/**
 * Resilient unauthenticated fetcher for Pinterest endpoints.
 * Injects canonical browser fingerprint headers, strict unauthenticated cookies,
 * 8000ms AbortSignal timeout, and circuit breaker protection.
 *
 * @param {string} url
 * @param {object} [init]
 * @returns {Promise<Response>}
 */
export async function pinterestFetch(url, init = {}) {
  const {
    timeoutMs: rawTimeoutMs = 15000,
    signal: externalSignal,
    circuitBreaker = globalPinterestCircuitBreaker,
    dispatcher = globalDefaultDispatcher,
    skipCircuitBreaker = false,
    ...restInit
  } = init;

  const parsedTimeout = Number(rawTimeoutMs);
  const effectiveTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.min(60000, Math.max(500, Math.round(parsedTimeout)))
    : 15000;

  if (externalSignal?.aborted) {
    throw externalSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
  }

  // 1. Inspect Circuit Breaker
  const activeBreaker = (!skipCircuitBreaker && circuitBreaker) ? circuitBreaker : null;
  if (activeBreaker && !activeBreaker.canExecute()) {
    throw new CircuitBreakerOpenError();
  }

  // 2. Composable Timeout + External AbortSignal Guard (zero timer leak)
  let signal = externalSignal;
  let fallbackTimer = null;
  let externalAbortListener = null;

  if (typeof AbortSignal?.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    if (externalSignal && typeof AbortSignal?.any === 'function') {
      signal = AbortSignal.any([externalSignal, timeoutSignal]);
    } else if (!externalSignal) {
      signal = timeoutSignal;
    } else {
      const controller = new AbortController();
      fallbackTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), effectiveTimeoutMs);
      if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
      externalAbortListener = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', externalAbortListener, { once: true });
      signal = controller.signal;
    }
  } else {
    const controller = new AbortController();
    fallbackTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), effectiveTimeoutMs);
    if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
    if (externalSignal) {
      externalAbortListener = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', externalAbortListener, { once: true });
    }
    signal = controller.signal;
  }

  // 3. Normalize Headers (plain object, Headers instance, or tuple array) & sanitize Cookie
  const incomingHeaders = stripAndSanitizeCookieHeaders(
    normalizeHeadersToPlainObject(restInit.headers)
  );

  const fetchOpts = {
    ...restInit,
    headers: incomingHeaders,
    signal,
    ...(dispatcher ? { dispatcher } : {})
  };

  const recordResponseOnBreaker = (response) => {
    if (!activeBreaker) return;
    if (response.status === 429 || response.status === 403 || response.status >= 500) {
      activeBreaker.recordFailure(response.status);
    } else if (response.ok || response.status === 404) {
      activeBreaker.recordSuccess();
    } else {
      activeBreaker.releaseProbe?.();
    }
  };

  try {
    const response = await fetch(url, fetchOpts);
    recordResponseOnBreaker(response);
    return response;
  } catch (err) {
    if (externalSignal?.aborted) {
      activeBreaker?.releaseProbe?.();
      throw err;
    }

    // Retry local Undici dispatcher mismatch BEFORE recording failure on the Pinterest circuit breaker
    const isDispatcherMismatch = dispatcher && (
      err?.name === 'InvalidArgumentError' ||
      err?.code === 'UND_ERR_INVALID_ARG' ||
      err?.cause?.name === 'InvalidArgumentError' ||
      err?.cause?.code === 'UND_ERR_INVALID_ARG' ||
      String(err?.message || '').toLowerCase().includes('invalid dispatcher') ||
      String(err?.cause?.message || '').toLowerCase().includes('invalid dispatcher')
    );
    if (isDispatcherMismatch) {
      globalDefaultDispatcher = null;
      try {
        const retryResponse = await fetch(url, { ...restInit, headers: incomingHeaders, signal });
        recordResponseOnBreaker(retryResponse);
        return retryResponse;
      } catch (retryErr) {
        if (externalSignal?.aborted) {
          activeBreaker?.releaseProbe?.();
        } else {
          activeBreaker?.recordFailure(null, retryErr);
        }
        throw retryErr;
      }
    }

    activeBreaker?.recordFailure(null, err);
    throw err;
  } finally {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
    }
    if (externalSignal && externalAbortListener) {
      externalSignal.removeEventListener('abort', externalAbortListener);
    }
  }
}
