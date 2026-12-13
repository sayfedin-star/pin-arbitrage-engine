/**
 * src/core/pinterest/client.mjs
 *
 * Canonical Core Pinterest Two-Zone Client, 4-Host Isolated Circuit Breakers,
 * Live AIMD Concurrency Gating & Undici-ABI-Safe Per-Origin Dispatcher Resolver.
 * Maintains zero static dependency on `undici` so edge bundles remain lightweight.
 *
 * Two-Zone Cookie Hygiene:
 * - ZERO_COOKIE (default): strips ALL Cookie and X-CSRFToken headers completely.
 * - AUTH_COOKIE (Zone-A opt-in): preserves `_auth=1` session tokens via `formatPinterestAuthCookie`,
 *   omits Cookie cleanly when empty, and never trips IP-ban breakers or AIMD on HTTP 401/412.
 */

import {
  CircuitBreaker,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker
} from '../../lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from './aimd-controller.mjs';
import {
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  resolvePinterestCircuitBreaker,
  formatPinterestAuthCookie,
  CANONICAL_FINGERPRINT,
  PINTEREST_PAGE_HEADERS,
  getStandardPinterestHeaders,
  getPinterestXhrHeaders,
  randomJitterMs,
  sleep,
  exponentialBackoffWithFullJitter,
  parseRetryAfterSeconds,
  resolveEffectiveZoneForUrl,
  normalizeHeadersToPlainObject,
  isTimeoutError,
  mergeHeadersCaseInsensitive,
  enforceCookieZoneHeaders,
  isTrendsTermImagesUrl,
  isPidgetsWidgetHostUrl
} from './client-transport.mjs';

const INITIAL_GLOBAL_FETCH = globalThis.fetch;

export {
  CircuitBreaker as PinterestCircuitBreaker,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  resolvePinterestCircuitBreaker,
  formatPinterestAuthCookie,
  CANONICAL_FINGERPRINT,
  PINTEREST_PAGE_HEADERS,
  getStandardPinterestHeaders,
  getPinterestXhrHeaders,
  randomJitterMs,
  sleep,
  exponentialBackoffWithFullJitter,
  parseRetryAfterSeconds
};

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

/**
 * Resilient zone-enforced fetcher for Pinterest endpoints.
 * Enforces ZERO_COOKIE / AUTH_COOKIE rules (including strict ZERO_COOKIE stripping of
 * Cookie and X-CSRFToken on public resources), gates live concurrency via per-host AIMD,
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

  const effectiveZone = resolveEffectiveZoneForUrl(url, zone);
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
    throw new CircuitBreakerOpenError(undefined, { host: activeBreaker.host });
  }

  // 2. Normalize Headers & strictly enforce ZERO_COOKIE / AUTH_COOKIE zone rules
  const outgoingHeaders = enforceCookieZoneHeaders(
    mergeHeadersCaseInsensitive({}, normalizeHeadersToPlainObject(incomingHeaders)),
    { zone: effectiveZone, cookie, url, method: restInit.method }
  );
  const hasAuthCookieHeader = Boolean(
    effectiveZone === 'AUTH_COOKIE' &&
    Object.keys(outgoingHeaders).some((k) => k.toLowerCase() === 'cookie' && String(outgoingHeaders[k] || '').trim().length > 0)
  );
  const aimdLane = aimdController?.resolveAimdLane
    ? aimdController.resolveAimdLane(url, hasAuthCookieHeader)
    : url;

  const execNetwork = async () => {
    if (callerSignal?.aborted) {
      throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }

    if (aimdLane === 'www_auth' && aimdController?.paceAuthRequest) {
      await aimdController.paceAuthRequest(aimdLane, { signal: callerSignal });
    }

    // Acquire breaker permit AFTER AIMD slot is granted (prevents starving HALF_OPEN probes)
    if (activeBreaker && !activeBreaker.canExecute()) {
      throw new CircuitBreakerOpenError(undefined, { host: activeBreaker.host });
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

        // Trends `/term_images/` HTTP 403 is a CSRF challenge, NEVER a globalTrendsCircuitBreaker IP-ban
        if (status === 403 && isTrendsTermImagesUrl(url)) {
          activeBreaker?.releaseProbe?.();
          return;
        }

        // Public-widget Pidgets host (`widgets.pinterest.com`) HTTP 403 signals an isolated
        // private/widget-restricted profile, board, or section — NEVER an IP-ban, AIMD throttle,
        // or global public-widget circuit-breaker trip.
        if (status === 403 && isPidgetsWidgetHostUrl(url)) {
          activeBreaker?.releaseProbe?.();
          return;
        }

        if (status === 429 || status === 403 || status >= 500) {
          const retryAfterHeader = response.headers?.get?.('retry-after') ?? null;
          activeBreaker?.recordFailure?.(status, null, retryAfterHeader);
          aimdController?.recordFailure?.(aimdLane, status);
        } else if (status >= 200 && status < 300) {
          activeBreaker?.recordSuccess?.();
          aimdController?.recordSuccess?.(aimdLane, elapsedMs, status);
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
                aimdController?.recordFailure?.(aimdLane, 'TIMEOUT');
              }
              probeSettled = true;
              activeBreaker?.recordFailure?.(null, retryErr);
            }
            throw retryErr;
          }
        }

        if (isTimeoutError(err)) {
          aimdController?.recordFailure?.(aimdLane, 'TIMEOUT');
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
    ? await aimdController.run(aimdLane, execNetwork, callerSignal)
    : await execNetwork();
}
