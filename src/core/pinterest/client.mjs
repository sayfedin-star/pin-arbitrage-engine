/**
 * src/core/pinterest/client.mjs
 *
 * Canonical Core Pinterest Two-Zone Client, 4-Host Isolated Circuit Breakers,
 * Live AIMD Concurrency Gating & Undici-ABI-Safe Per-Origin Dispatcher Resolver.
 * Maintains zero static dependency on `undici` so edge bundles remain lightweight.
 *
 * Two-Zone Cookie Hygiene:
 * - ZERO_COOKIE (default): strips ALL Cookie headers completely (never sends _auth=0 or csrftoken).
 * - AUTH_COOKIE (Zone-A opt-in): preserves `_auth=1` session tokens via `formatPinterestAuthCookie`,
 *   omits Cookie cleanly when empty, and never trips IP-ban breakers or AIMD on HTTP 401/412.
 */

import { normalizePinterestCookie } from '../../utils.mjs';
import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker
} from '../../lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from './aimd-controller.mjs';

const PINTEREST_ORIGIN = 'https://www.pinterest.com';
const INITIAL_GLOBAL_FETCH = globalThis.fetch;

export {
  CircuitBreaker as PinterestCircuitBreaker,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker
};

export const globalPidgetsCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-pidgets',
  failureThreshold: 3,
  baseCooldownMs: 30_000,
  maxCooldownMs: 300_000
});

export const globalTrendsCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-trends',
  failureThreshold: 3,
  baseCooldownMs: 30_000,
  maxCooldownMs: 300_000
});

export const globalPinterestApiCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-api',
  failureThreshold: 3,
  baseCooldownMs: 30_000,
  maxCooldownMs: 300_000
});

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

function mergeHeadersCaseInsensitive(target, incoming) {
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

function enforceCookieZoneHeaders(headersObj, { zone = 'ZERO_COOKIE', cookie = '' } = {}) {
  const effectiveZone = normalizeZone(zone);
  let rawCookie = (typeof cookie === 'string' && cookie.trim()) ? cookie.trim() : '';

  for (const key of Object.keys(headersObj)) {
    if (key.toLowerCase() === 'cookie') {
      if (!rawCookie && typeof headersObj[key] === 'string' && headersObj[key].trim()) {
        rawCookie = headersObj[key].trim();
      }
      delete headersObj[key];
    }
  }

  if (effectiveZone === 'AUTH_COOKIE') {
    const authCookie = formatPinterestAuthCookie(rawCookie);
    if (authCookie) {
      headersObj['Cookie'] = authCookie;
    }
  }

  return headersObj;
}

/**
 * Returns standard Pinterest request headers with Client-Hints, fingerprint parity,
 * and strict two-zone cookie hygiene.
 *
 * @param {object} [options]
 * @param {string} [options.cookie='']
 * @param {string} [options.referer='https://www.pinterest.com/']
 * @param {'ZERO_COOKIE'|'AUTH_COOKIE'} [options.zone='ZERO_COOKIE']
 * @param {object} [options.extra]
 * @param {object} [options.extraHeaders]
 * @returns {Record<string, string>}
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

  // Merge extra + extraHeaders FIRST so neither can smuggle cookies into ZERO_COOKIE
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
      ...(options.extraHeaders || {})
    }
  });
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

let globalDefaultDispatcher = null;

export function setDefaultDispatcher(dispatcher) {
  globalDefaultDispatcher = dispatcher;
}

export function getDefaultDispatcher(url = null) {
  if (
    globalDefaultDispatcher &&
    url &&
    typeof globalDefaultDispatcher.getDispatcherForOrigin === 'function'
  ) {
    return globalDefaultDispatcher.getDispatcherForOrigin(url);
  }
  return globalDefaultDispatcher;
}

/**
 * Resolves the ABI-matched `{ fetchFn, effectiveDispatcher }` pair for a URL.
 * Guarantees `undici@8` `Pool`/`Agent` dispatchers always execute via their paired
 * `undici.fetch` (never crashing Node's bundled `globalThis.fetch` with
 * `invalid onRequestStart method`), while always honoring explicit `fetchImpl`
 * overrides and mocked `globalThis.fetch` in unit tests.
 */
export function resolveDispatcherAndFetch(url, { dispatcher = undefined, fetchImpl = undefined } = {}) {
  const rawDispatcher = dispatcher !== undefined ? dispatcher : globalDefaultDispatcher;
  const effectiveDispatcher = (
    rawDispatcher &&
    typeof rawDispatcher.getDispatcherForOrigin === 'function'
  )
    ? rawDispatcher.getDispatcherForOrigin(url)
    : rawDispatcher;

  const hasCustomFetchImpl = (
    typeof fetchImpl === 'function' &&
    fetchImpl !== INITIAL_GLOBAL_FETCH &&
    fetchImpl !== globalThis.fetch
  );
  const isGlobalFetchMocked = globalThis.fetch !== INITIAL_GLOBAL_FETCH;

  if (hasCustomFetchImpl) {
    return { fetchFn: fetchImpl, effectiveDispatcher };
  }
  if (isGlobalFetchMocked) {
    return { fetchFn: globalThis.fetch, effectiveDispatcher: null };
  }
  if (effectiveDispatcher && typeof effectiveDispatcher.fetch === 'function') {
    return { fetchFn: effectiveDispatcher.fetch, effectiveDispatcher };
  }
  if (rawDispatcher && typeof rawDispatcher.fetch === 'function') {
    return { fetchFn: rawDispatcher.fetch, effectiveDispatcher };
  }
  return { fetchFn: globalThis.fetch, effectiveDispatcher };
}

function isTimeoutError(err) {
  return Boolean(
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    err?.code === 'ETIMEDOUT' ||
    err?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    String(err?.message || '').toLowerCase().includes('timeout')
  );
}

/**
 * Resilient zone-enforced fetcher for Pinterest endpoints.
 * Enforces ZERO_COOKIE / AUTH_COOKIE rules, gates live concurrency via per-host AIMD,
 * auto-routes per-host CircuitBreakers with RAII HALF_OPEN probe cleanup,
 * propagates Retry-After headers, and pairs per-origin Undici pools with their matching fetch.
 *
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<Response>}
 */
export async function pinterestFetch(url, options = {}) {
  const {
    timeoutMs: rawTimeoutMs = 15000,
    signal: callerSignal,
    circuitBreaker = undefined,
    dispatcher = undefined,
    skipCircuitBreaker = false,
    zone = 'ZERO_COOKIE',
    cookie = '',
    headers: incomingHeaders = {},
    aimdController = globalPinterestAimdController,
    ...restInit
  } = options;

  const effectiveZone = normalizeZone(zone);
  const parsedTimeout = Number(rawTimeoutMs);
  const effectiveTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.min(60000, Math.max(500, Math.round(parsedTimeout)))
    : 15000;

  if (callerSignal?.aborted) {
    throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
  }

  // 1. Auto-route per-host Circuit Breaker (preserve explicit null to disable breaker)
  const resolvedBreaker = circuitBreaker === undefined
    ? resolvePinterestCircuitBreaker(url)
    : circuitBreaker;
  const activeBreaker = (!skipCircuitBreaker && resolvedBreaker) ? resolvedBreaker : null;

  // Non-mutating fast pre-check before entering AIMD concurrency queue
  if (activeBreaker && typeof activeBreaker.isOpen === 'function' && activeBreaker.isOpen()) {
    throw new CircuitBreakerOpenError();
  }

  // 2. Normalize Headers & strictly enforce ZERO_COOKIE / AUTH_COOKIE zone rules
  const outgoingHeaders = enforceCookieZoneHeaders(
    mergeHeadersCaseInsensitive({}, incomingHeaders),
    { zone: effectiveZone, cookie }
  );

  const execNetwork = async () => {
    if (callerSignal?.aborted) {
      throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }

    // Acquire breaker permit AFTER AIMD slot is granted (prevents starving HALF_OPEN probes)
    if (activeBreaker && !activeBreaker.canExecute()) {
      throw new CircuitBreakerOpenError();
    }

    let probeSettled = false;
    let signal = callerSignal;
    let fallbackTimer = null;
    let externalAbortListener = null;

    try {
      // Composable Timeout + External AbortSignal Guard started inside AIMD slot (true wire timeout)
      if (typeof AbortSignal?.timeout === 'function') {
        const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
        if (callerSignal && typeof AbortSignal?.any === 'function') {
          signal = AbortSignal.any([callerSignal, timeoutSignal]);
        } else if (!callerSignal) {
          signal = timeoutSignal;
        } else {
          const controller = new AbortController();
          fallbackTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), effectiveTimeoutMs);
          if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
          externalAbortListener = () => controller.abort(callerSignal.reason);
          callerSignal.addEventListener('abort', externalAbortListener, { once: true });
          signal = controller.signal;
        }
      } else {
        const controller = new AbortController();
        fallbackTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), effectiveTimeoutMs);
        if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
        if (callerSignal) {
          externalAbortListener = () => controller.abort(callerSignal.reason);
          callerSignal.addEventListener('abort', externalAbortListener, { once: true });
        }
        signal = controller.signal;
      }

      const rawDispatcher = dispatcher !== undefined ? dispatcher : globalDefaultDispatcher;
      const { fetchFn, effectiveDispatcher } = resolveDispatcherAndFetch(url, { dispatcher });

      const fetchOpts = {
        ...restInit,
        headers: outgoingHeaders,
        signal,
        ...(effectiveDispatcher ? { dispatcher: effectiveDispatcher } : {})
      };

      const startedAt = Date.now();

      const recordResponseOutcome = (response) => {
        probeSettled = true;
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        const status = Number(response?.status || 0);

        // AUTH_COOKIE 401/412 are session-state signals, NEVER IP-ban or AIMD throttle events
        if (effectiveZone === 'AUTH_COOKIE' && (status === 401 || status === 412)) {
          activeBreaker?.releaseProbe?.();
          return;
        }

        if (status === 429 || status === 403 || status >= 500) {
          const retryAfterHeader = response.headers?.get?.('retry-after') ?? null;
          activeBreaker?.recordFailure?.(status, null, retryAfterHeader);
          aimdController?.recordFailure?.(url, status);
        } else if (status >= 200 && status < 300) {
          activeBreaker?.recordSuccess?.();
          aimdController?.recordSuccess?.(url, elapsedMs, status);
        } else if (status === 404) {
          activeBreaker?.recordSuccess?.();
        } else {
          activeBreaker?.releaseProbe?.();
        }
      };

      try {
        const response = await fetchFn(url, fetchOpts);
        recordResponseOutcome(response);
        return response;
      } catch (err) {
        if (callerSignal?.aborted) {
          probeSettled = true;
          activeBreaker?.releaseProbe?.();
          throw err;
        }

        // Retry local Undici dispatcher mismatch BEFORE recording failure on the Pinterest circuit breaker
        const isDispatcherMismatch = effectiveDispatcher && (
          err?.name === 'InvalidArgumentError' ||
          err?.code === 'UND_ERR_INVALID_ARG' ||
          err?.cause?.name === 'InvalidArgumentError' ||
          err?.cause?.code === 'UND_ERR_INVALID_ARG' ||
          String(err?.message || '').toLowerCase().includes('invalid dispatcher') ||
          String(err?.cause?.message || '').toLowerCase().includes('invalid dispatcher')
        );
        if (isDispatcherMismatch) {
          if (rawDispatcher === globalDefaultDispatcher) {
            globalDefaultDispatcher = null;
          }
          try {
            const retryResponse = await globalThis.fetch(url, { ...restInit, headers: outgoingHeaders, signal });
            recordResponseOutcome(retryResponse);
            return retryResponse;
          } catch (retryErr) {
            if (callerSignal?.aborted) {
              probeSettled = true;
              activeBreaker?.releaseProbe?.();
            } else {
              if (isTimeoutError(retryErr)) {
                aimdController?.recordFailure?.(url, 'TIMEOUT');
              }
              probeSettled = true;
              activeBreaker?.recordFailure?.(null, retryErr);
            }
            throw retryErr;
          }
        }

        if (isTimeoutError(err)) {
          aimdController?.recordFailure?.(url, 'TIMEOUT');
        }
        probeSettled = true;
        activeBreaker?.recordFailure?.(null, err);
        throw err;
      }
    } finally {
      if (!probeSettled) {
        activeBreaker?.releaseProbe?.();
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
      }
      if (callerSignal && externalAbortListener) {
        callerSignal.removeEventListener('abort', externalAbortListener);
      }
    }
  };

  return aimdController
    ? await aimdController.run(url, execNetwork, callerSignal)
    : await execNetwork();
}
