/**
 * src/core/pinterest/client.mjs
 *
 * Canonical Core Pinterest Two-Zone Client, 4-Host Isolated Circuit Breakers,
 * Live AIMD Concurrency Gating, Undici-ABI-Safe Per-Origin Dispatcher Resolver,
 * and Unified `pinterestFetch` / `pinterestRequestJson` (`< 420 LOC`, zero SQL / `src/modules/`).
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { cancelResponseBody, readBoundedResponseJson, readBoundedResponseText } from '../../lib/bounded-response.mjs';
import { PINTEREST_HOSTS, PINTEREST_ORIGINS } from '../../lib/pinterest-hosts.mjs';
import { globalPinterestAimdController } from './aimd-controller.mjs';
import {
  AuthCookieUnavailableError, checkLocalAuthSlotBlock,
  CircuitBreakerOpenError, globalPinterestCircuitBreaker, globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker, globalTrendsCircuitBreaker, globalPinterestApiCircuitBreaker,
  resolvePinterestCircuitBreaker, isBreakerExemptResponse, isTimeoutError,
  isBreakerBlockedPreWire, buildBreakerOpenError
} from './circuit-breaker-hosts.mjs';
import {
  COOKIE_ZONES, ENDPOINT_BOUNDARY_RULES, CANONICAL_FINGERPRINT,
  formatPinterestAuthCookie, getStandardPinterestHeaders, getPinterestXhrHeaders,
  buildBaseXhrHeaders, extractRetryAfterHeader, isPinterestRateLimitedHeader,
  stripAllCookiesFromHeaders, resolveUrlCookieZone, randomJitterMs, sleep,
  parseRetryAfterSeconds, resolveEffectiveZoneForUrl, normalizeHeadersToPlainObject,
  mergeHeadersCaseInsensitive, enforceCookieZoneHeaders
} from './client-transport.mjs';
import { sanitizeOutgoingHeaders } from './header-encoding.mjs';

const INITIAL_GLOBAL_FETCH = globalThis.fetch;

export {
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker, globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker, globalPinterestApiCircuitBreaker,
  formatPinterestAuthCookie,
  CANONICAL_FINGERPRINT, getStandardPinterestHeaders, getPinterestXhrHeaders,
  randomJitterMs, sleep, parseRetryAfterSeconds
};

let globalDefaultDispatcher = null;
export function setDefaultDispatcher(dispatcher) { globalDefaultDispatcher = dispatcher; }
export function getDefaultDispatcher(url = null) {
  if (globalDefaultDispatcher && url && typeof globalDefaultDispatcher.getDispatcherForOrigin === 'function') {
    return globalDefaultDispatcher.getDispatcherForOrigin(url);
  }
  return globalDefaultDispatcher;
}

function resolveDispatcherAndFetch(url, { dispatcher = undefined, fetchImpl = undefined } = {}) {
  const rawDispatcher = dispatcher !== undefined ? dispatcher : globalDefaultDispatcher;
  const effectiveDispatcher = (rawDispatcher && typeof rawDispatcher.getDispatcherForOrigin === 'function')
    ? rawDispatcher.getDispatcherForOrigin(url)
    : rawDispatcher;
  const hasCustomFetchImpl = typeof fetchImpl === 'function' && fetchImpl !== INITIAL_GLOBAL_FETCH && fetchImpl !== globalThis.fetch;
  if (hasCustomFetchImpl) return { fetchFn: fetchImpl, effectiveDispatcher };
  if (globalThis.fetch !== INITIAL_GLOBAL_FETCH) return { fetchFn: globalThis.fetch, effectiveDispatcher: null };
  if (effectiveDispatcher && typeof effectiveDispatcher.fetch === 'function') return { fetchFn: effectiveDispatcher.fetch, effectiveDispatcher };
  if (rawDispatcher && typeof rawDispatcher.fetch === 'function') return { fetchFn: rawDispatcher.fetch, effectiveDispatcher };
  return { fetchFn: globalThis.fetch, effectiveDispatcher };
}

async function applyAuthHooksAfterResponse(response, { url, authHooks, authState, deferAuthSuccess = false, latencyMs = undefined }) {
  const status = Number(response?.status || 0);
  const retryAfter = extractRetryAfterHeader(response);
  const isRateLimitedHdr = isPinterestRateLimitedHeader(response);
  const hasExplicitRetryAfter = retryAfter !== null;
  if (status === 401) {
    if (authState) { authState.degraded = true; authState.degradedReason = 'HTTP_401'; authState.consecutive412Count = 0; }
    await authHooks?.onAuthExpired?.({ status: 401, reason: 'HTTP 401 session expired', url });
  } else if (status === 412) {
    if (typeof authHooks?.onAuthFailure === 'function') {
      const hookRes = await authHooks.onAuthFailure({ status: 412, url, retryAfter });
      if (hookRes?.tripped && !hookRes?.handledExpiry) {
        await authHooks?.onAuthExpired?.({ status: 412, reason: 'HTTP 412 login required (3 consecutive)', url });
      }
    } else if (authState) {
      authState.consecutive412Count = (authState.consecutive412Count || 0) + 1;
      if (authState.consecutive412Count >= 3) {
        authState.degraded = true;
        authState.degradedReason = 'HTTP_412';
        await authHooks?.onAuthExpired?.({ status: 412, reason: 'HTTP 412 login required (3 consecutive)', url });
      }
    }
  } else if (status === 429 || isRateLimitedHdr || (status === 403 && hasExplicitRetryAfter && !isBreakerExemptResponse(url, status, 'AUTH_COOKIE'))) {
    const effectiveStatus = isRateLimitedHdr ? 429 : status;
    const parsedRetrySec = hasExplicitRetryAfter ? parseRetryAfterSeconds(retryAfter, null) : null;
    const retryAfterSec = parsedRetrySec ?? undefined;
    if (typeof authHooks?.onAuthCooldown === 'function') {
      await authHooks.onAuthCooldown({ status: effectiveStatus, retryAfterSec, retryAfter: retryAfter ?? null, url });
    } else if (authState) {
      authState.cooldownUntilMs = Math.max(authState.cooldownUntilMs || 0, Date.now() + ((parsedRetrySec ?? 15) * 1000));
    }
  } else if (status >= 200 && status < 300) {
    if (deferAuthSuccess === true) {
      await authHooks?.onAuthRequestSent?.({ status, url, latencyMs });
    } else {
      if (authState) authState.consecutive412Count = 0;
      await authHooks?.onAuthSuccess?.({ status, url, latencyMs });
    }
  }
}

function buildTimeoutControl(effectiveTimeoutMs, callerSignal) {
  if (typeof AbortSignal?.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    if (!callerSignal) return { signal: timeoutSignal, cleanup() {} };
    if (typeof AbortSignal?.any === 'function') return { signal: AbortSignal.any([callerSignal, timeoutSignal]), cleanup() {} };
  }
  const controller = new AbortController();
  const fallbackTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), effectiveTimeoutMs);
  if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref();
  let externalAbortListener = null;
  if (callerSignal) {
    externalAbortListener = () => controller.abort(callerSignal.reason);
    callerSignal.addEventListener('abort', externalAbortListener, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(fallbackTimer);
      if (callerSignal && externalAbortListener) callerSignal.removeEventListener('abort', externalAbortListener);
    }
  };
}

const LOCAL_CLIENT_TYPE_ERROR_RE = /ByteString|Invalid URL|invalid header|Header name|Failed to parse URL|ERR_INVALID_URL|not a valid HTTP method|cannot have body/i;
const NETWORK_CAUSE_CODE_RE = /^(?:E[A-Z0-9_]+|UND_ERR_|ERR_TLS_|ERR_SSL_|HPE_)/i;

/**
 * Returns true strictly for local client-side `TypeError`s (invalid URL, WebIDL `ByteString`,
 * malformed header/RequestInit) and strictly false for actual network `TypeError('fetch failed')`
 * or socket/DNS/TLS failures so host circuit breakers are never poisoned by local request bugs.
 */
export function isLocalClientRequestTypeError(err) {
  if (!err || (!(err instanceof TypeError) && err?.name !== 'TypeError')) return false;
  if (err?.code === 'ERR_INVALID_URL') return true;
  const msg = String(err?.message || '');
  if (/^fetch failed\b/i.test(msg)) return false;
  const cause = err?.cause;
  if (cause) {
    if (cause?.code === 'ERR_INVALID_URL') return true;
    const causeCode = String(cause?.code || '').trim();
    if (causeCode && NETWORK_CAUSE_CODE_RE.test(causeCode)) return false;
    if (!(cause instanceof TypeError) && cause?.name !== 'TypeError') return false;
    return LOCAL_CLIENT_TYPE_ERROR_RE.test(msg) || LOCAL_CLIENT_TYPE_ERROR_RE.test(String(cause?.message || ''));
  }
  return LOCAL_CLIENT_TYPE_ERROR_RE.test(msg);
}

function isDispatcherMismatchError(err) {
  return Boolean(
    err?.name === 'InvalidArgumentError' || err?.code === 'UND_ERR_INVALID_ARG' ||
    err?.cause?.name === 'InvalidArgumentError' || err?.cause?.code === 'UND_ERR_INVALID_ARG' ||
    String(err?.message || '').toLowerCase().includes('invalid dispatcher') ||
    String(err?.cause?.message || '').toLowerCase().includes('invalid dispatcher')
  );
}

export async function pinterestFetch(url, options = {}) {
  const {
    timeoutMs: rawTimeoutMs = 15000, signal: callerSignal, circuitBreaker = undefined,
    dispatcher = undefined, fetchImpl = undefined, skipCircuitBreaker = false,
    zone = 'ZERO_COOKIE', cookie = '', headers: incomingHeaders = {},
    aimdController = globalPinterestAimdController, authHooks = null, authState = null,
    deferAuthSuccess = false, ...restInit
  } = options;

  const effectiveZone = resolveEffectiveZoneForUrl(url, zone);
  const parsedTimeout = Number(rawTimeoutMs);
  const effectiveTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.min(60000, Math.max(500, Math.round(parsedTimeout))) : 15000;
  if (callerSignal?.aborted) throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');

  const outgoingHeaders = sanitizeOutgoingHeaders(enforceCookieZoneHeaders(mergeHeadersCaseInsensitive({}, normalizeHeadersToPlainObject(incomingHeaders)), { zone: effectiveZone, cookie, url, method: restInit.method }));
  const hasAuthCookieHeader = Boolean(effectiveZone === 'AUTH_COOKIE' && Object.keys(outgoingHeaders).some((k) => k.toLowerCase() === 'cookie' && String(outgoingHeaders[k] || '').trim().length > 0));
  const defaultBreaker = resolvePinterestCircuitBreaker(url, { isAuth: hasAuthCookieHeader });
  const hookBreaker = (circuitBreaker === undefined && hasAuthCookieHeader && typeof authHooks?.getCircuitBreaker === 'function') ? authHooks.getCircuitBreaker() : null;
  const activeBreaker = !skipCircuitBreaker ? (circuitBreaker !== undefined ? circuitBreaker : (hookBreaker || defaultBreaker)) : null;
  const externalAuthGuardBreaker = (!skipCircuitBreaker && circuitBreaker === undefined && hookBreaker && defaultBreaker && hookBreaker !== defaultBreaker) ? defaultBreaker : null;
  let [probeToken, preAcquiredProbe, probeSettled] = [undefined, false, false];
  const acquireBreakerPermit = () => {
    if (!activeBreaker) return;
    if (typeof activeBreaker.tryAcquireExecution === 'function') {
      const permit = activeBreaker.tryAcquireExecution();
      if (!permit?.allowed) throw buildBreakerOpenError(activeBreaker);
      probeToken = permit.probeToken;
    } else if (!activeBreaker.canExecute()) throw buildBreakerOpenError(activeBreaker);
  };
  const releaseProbe = () => (probeToken !== undefined ? activeBreaker?.releaseProbe?.(probeToken) : activeBreaker?.releaseProbe?.());
  const recordSuccess = () => (probeToken !== undefined ? activeBreaker?.recordSuccess?.(null, probeToken) : activeBreaker?.recordSuccess?.());
  const recordStatusFail = (st, ra) => (probeToken !== undefined ? activeBreaker?.recordFailure?.(st, null, ra, probeToken) : activeBreaker?.recordFailure?.(st, null, ra));
  const recordNetFail = (err) => (probeToken !== undefined ? activeBreaker?.recordFailure?.(null, { error: err, probeToken }) : activeBreaker?.recordFailure?.(null, err));
  const assertPreWireReady = () => {
    if (hasAuthCookieHeader && (authHooks || authState)) {
      const blocked = checkLocalAuthSlotBlock(authHooks, authState);
      if (blocked) throw new AuthCookieUnavailableError(undefined, blocked);
    }
    if (isBreakerBlockedPreWire(externalAuthGuardBreaker)) throw buildBreakerOpenError(externalAuthGuardBreaker);
    if (preAcquiredProbe) {
      if (activeBreaker?.isOpen?.()) throw buildBreakerOpenError(activeBreaker);
      if (probeToken !== undefined) {
        const snap = activeBreaker?.getState?.();
        if (snap?.state === 'CLOSED') { preAcquiredProbe = false; probeToken = undefined; }
        else if (snap && snap.probeToken !== probeToken) throw buildBreakerOpenError(activeBreaker);
      }
      return;
    }
    if (isBreakerBlockedPreWire(activeBreaker)) throw buildBreakerOpenError(activeBreaker);
  };
  assertPreWireReady();
  if (activeBreaker && (activeBreaker.state === 'OPEN' || activeBreaker.state === 'HALF_OPEN')) { acquireBreakerPermit(); preAcquiredProbe = true; }
  const aimdLane = aimdController?.resolveAimdLane ? aimdController.resolveAimdLane(url, hasAuthCookieHeader) : url;
  let lastElapsedMs = 0;

  const execNetwork = async () => {
    if (callerSignal?.aborted) throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
    assertPreWireReady();
    if (!preAcquiredProbe) acquireBreakerPermit();

    const { signal, cleanup } = buildTimeoutControl(effectiveTimeoutMs, callerSignal);
    try {
      const rawDispatcher = dispatcher !== undefined ? dispatcher : globalDefaultDispatcher;
      const { fetchFn, effectiveDispatcher } = resolveDispatcherAndFetch(url, { dispatcher, fetchImpl });
      const fetchOpts = { ...restInit, headers: outgoingHeaders, signal, ...(effectiveDispatcher ? { dispatcher: effectiveDispatcher } : {}) };
      const startedAt = Date.now();

      const recordResponseOutcome = (response) => {
        probeSettled = true;
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        lastElapsedMs = elapsedMs;
        const status = Number(response?.status || 0);
        const isRateLimitedHdr = isPinterestRateLimitedHeader(response);
        if (isBreakerExemptResponse(url, status, effectiveZone) && !isRateLimitedHdr) { releaseProbe(); return; }
        if (status === 429 || isRateLimitedHdr || status === 403 || status >= 500) {
          const effectiveStatus = (status === 429 || isRateLimitedHdr) ? 429 : status;
          recordStatusFail(effectiveStatus, extractRetryAfterHeader(response));
          aimdController?.recordFailure?.(aimdLane, effectiveStatus);
        } else if ((status >= 200 && status < 300) || status === 404) {
          recordSuccess();
          if (status < 300) aimdController?.recordSuccess?.(aimdLane, elapsedMs, status);
        } else {
          releaseProbe();
        }
      };

      const runWithResponse = (res) => { recordResponseOutcome(res); return res; };

      try {
        return runWithResponse(await fetchFn(url, fetchOpts));
      } catch (err) {
        if (callerSignal?.aborted || isLocalClientRequestTypeError(err)) { probeSettled = true; releaseProbe(); throw err; }
        if (effectiveDispatcher && isDispatcherMismatchError(err)) {
          if (rawDispatcher === globalDefaultDispatcher) globalDefaultDispatcher = null;
          try {
            return runWithResponse(await globalThis.fetch(url, { ...restInit, headers: outgoingHeaders, signal }));
          } catch (retryErr) {
            probeSettled = true;
            if (callerSignal?.aborted || isLocalClientRequestTypeError(retryErr)) releaseProbe();
            else { if (isTimeoutError(retryErr)) aimdController?.recordFailure?.(aimdLane, 'TIMEOUT'); recordNetFail(retryErr); }
            throw retryErr;
          }
        }
        if (isTimeoutError(err)) aimdController?.recordFailure?.(aimdLane, 'TIMEOUT');
        probeSettled = true;
        recordNetFail(err);
        throw err;
      }
    } finally {
      if (!probeSettled) { probeSettled = true; releaseProbe(); }
      cleanup();
    }
  };

  let res;
  try {
    const hookPacing = hasAuthCookieHeader ? authHooks?.getPacingConfig?.() : null;
    const paceOpts = {
      ...(hookPacing?.pacingKey ? { pacingKey: hookPacing.pacingKey } : {}),
      ...(hookPacing?.minMs !== undefined ? { minMs: hookPacing.minMs } : {}),
      ...(hookPacing?.maxMs !== undefined ? { maxMs: hookPacing.maxMs } : {}),
      signal: callerSignal
    };
    if (aimdController?.paceHostRequest) await aimdController.paceHostRequest(aimdLane, paceOpts);
    else if (aimdLane === PINTEREST_HOSTS.WWW_AUTH && aimdController?.paceAuthRequest) await aimdController.paceAuthRequest(aimdLane, paceOpts);
    if (callerSignal?.aborted) throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
    assertPreWireReady();
    res = aimdController ? await aimdController.run(aimdLane, execNetwork, callerSignal) : await execNetwork();
  } finally {
    if (preAcquiredProbe && !probeSettled) { probeSettled = true; releaseProbe(); }
  }
  if (hasAuthCookieHeader && (authHooks || authState)) {
    await applyAuthHooksAfterResponse(res, { url, authHooks, authState, deferAuthSuccess: deferAuthSuccess === true, latencyMs: lastElapsedMs });
  }
  return res;
}

function buildRequestJsonHeaders({ explicitHeaders, isDocumentHtml, rule, sourceUrl, handler, referer, extraHeaders }) {
  const normExtra = normalizeHeadersToPlainObject(extraHeaders, { skipNullValues: true, stringifyPlainValues: true });
  if (explicitHeaders) return normalizeHeadersToPlainObject(explicitHeaders, { skipNullValues: true, stringifyPlainValues: true });
  if (isDocumentHtml) {
    return getStandardPinterestHeaders({
      zone: 'ZERO_COOKIE', referer: referer || '',
      extraHeaders: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1', 'upgrade-insecure-requests': '1', 'Cache-Control': 'no-cache', ...normExtra
      }
    });
  }
  if (rule === ENDPOINT_BOUNDARY_RULES.trends_api) {
    return getStandardPinterestHeaders({
      zone: 'ZERO_COOKIE', referer: referer || `${PINTEREST_ORIGINS.TRENDS}/`,
      extraHeaders: { Accept: 'application/json, text/plain, */*', ...(rule.extraHeaders || {}), ...normExtra }
    });
  }
  return buildBaseXhrHeaders({ sourceUrl, handler, referer, extraHeaders: { ...(rule.extraHeaders || {}), ...normExtra } });
}

export async function pinterestRequestJson(url, options = {}) {
  const {
    endpointKey = '', zone = undefined, cookie = '', headers: explicitHeaders = null,
    sourceUrl = '/', handler = 'www/index.js', referer = null, extraHeaders = {},
    isDocumentHtml = false, method = 'GET', body = undefined, timeoutMs = 8000, signal = null,
    circuitBreaker = undefined, skipCircuitBreaker = false, aimdController = globalPinterestAimdController,
    dispatcher = undefined, fetchImpl = undefined, allowGuestRetry = undefined, authHooks = null, authState = null
  } = options;

  const rule = resolveUrlCookieZone(url, endpointKey);
  const effectiveRuleZone = String(zone || '').trim().toUpperCase() === 'ZERO_COOKIE' ? COOKIE_ZONES.ZERO_COOKIE : rule.zone;
  const effectiveAllowGuestRetry = allowGuestRetry !== undefined ? Boolean(allowGuestRetry) : Boolean(rule.allowGuestRetry);
  const baseHeaders = buildRequestJsonHeaders({ explicitHeaders, isDocumentHtml, rule, sourceUrl, handler, referer, extraHeaders });
  const netOpts = { method, ...(body !== undefined ? { body } : {}), timeoutMs, signal, circuitBreaker, skipCircuitBreaker, aimdController, dispatcher, fetchImpl };
  const fail = (status, resZone, usedAuthCookie, extra = {}) => ({ ok: false, status, zone: resZone, usedAuthCookie, retryAfter: null, breakerRecorded: true, data: null, error: `HTTP_${status}`, ...extra });
  const okResp = async (res, resZone, usedAuthCookie, extra = {}) => ({
    ok: true, status: res.status, zone: resZone, usedAuthCookie, retryAfter: extractRetryAfterHeader(res), breakerRecorded: true,
    data: isDocumentHtml ? await readBoundedResponseText(res, 5 * 1024 * 1024) : await readBoundedResponseJson(res, 4 * 1024 * 1024),
    ...extra
  });
  const drain = (res) => cancelResponseBody(res);

  const execGuest = async (extra = {}, guestNetOverrides = null) => {
    const autoGuestBreaker = netOpts.circuitBreaker === globalPinterestAuthCircuitBreaker ? { circuitBreaker: undefined } : null;
    const guestNetOpts = (autoGuestBreaker || guestNetOverrides)
      ? { ...netOpts, ...autoGuestBreaker, ...guestNetOverrides }
      : netOpts;
    const res = await pinterestFetch(url, { ...guestNetOpts, zone: 'ZERO_COOKIE', cookie: '', headers: stripAllCookiesFromHeaders(baseHeaders) });
    const retryAfter = extractRetryAfterHeader(res);
    const isRateLimitedHdr = isPinterestRateLimitedHeader(res);
    if (!res.ok || isRateLimitedHdr) {
      await drain(res);
      const effectiveStatus = isRateLimitedHdr ? 429 : res.status;
      return fail(effectiveStatus, COOKIE_ZONES.ZERO_COOKIE, false, {
        ...extra,
        retryAfter,
        ...(isRateLimitedHdr ? { rateLimited: true } : {}),
        ...(effectiveStatus === 412 || effectiveStatus === 401 ? { authRequiredFallback: true, authRequired: true } : {})
      });
    }
    return await okResp(res, COOKIE_ZONES.ZERO_COOKIE, false, extra);
  };

  if (effectiveRuleZone === COOKIE_ZONES.ZERO_COOKIE) return await execGuest();

  const formattedCookie = formatPinterestAuthCookie(cookie);
  const guardRes = authHooks?.beforeAuthRequest ? await authHooks.beforeAuthRequest({ url, hasCookie: Boolean(formattedCookie) }) : null;
  const cooldownBlocked = Boolean(guardRes?.blocked || (authState?.cooldownUntilMs > Date.now()));
  if (!formattedCookie || authState?.degraded || authHooks?.getState?.()?.degraded || cooldownBlocked) {
    if (rule.requiresAuthCookie && !effectiveAllowGuestRetry) {
      return fail(guardRes?.status || (cooldownBlocked ? 429 : 412), COOKIE_ZONES.AUTH_SESSION, false, {
        skippedAuthOnly: true, authRequiredFallback: true, authRequired: !cooldownBlocked, breakerRecorded: false,
        error: guardRes?.reason || authState?.degradedReason || (formattedCookie ? 'AUTH_SESSION_EXPIRED_412' : 'NO_AUTH_COOKIE_CONFIGURED')
      });
    }
    return await execGuest({ fallbackFromAuth: true, usedGuestFallback: true });
  }

  let res;
  try {
    res = await pinterestFetch(url, { ...netOpts, zone: 'AUTH_COOKIE', cookie: formattedCookie, headers: stripAllCookiesFromHeaders(baseHeaders), authHooks, authState });
  } catch (err) {
    if (err instanceof AuthCookieUnavailableError || err?.code === 'AUTH_COOKIE_UNAVAILABLE') {
      if (effectiveAllowGuestRetry) return await execGuest({ fallbackFromAuth: true, usedGuestFallback: true });
      const st = Number(err?.status || 429);
      return fail(st, COOKIE_ZONES.AUTH_SESSION, false, { skippedAuthOnly: true, authRequiredFallback: true, authRequired: st !== 429, breakerRecorded: false, error: err?.reason || 'AUTH_COOKIE_UNAVAILABLE' });
    }
    if (
      err instanceof CircuitBreakerOpenError &&
      err.host === globalPinterestAuthCircuitBreaker.host &&
      effectiveAllowGuestRetry
    ) {
      const guestOverrides = circuitBreaker === globalPinterestAuthCircuitBreaker ? { circuitBreaker: undefined } : null;
      return await execGuest({ fallbackFromAuth: true, usedGuestFallback: true }, guestOverrides);
    }
    throw err;
  }
  const retryAfter = extractRetryAfterHeader(res);
  const isAuthRateLimitedHdr = isPinterestRateLimitedHeader(res);
  if (res.status === 401 || res.status === 412) {
    await drain(res);
    if (effectiveAllowGuestRetry) {
      const retryOut = await execGuest({ fallbackFromAuth: true, usedGuestFallback: true });
      return retryOut.ok ? retryOut : fail(retryOut.status, COOKIE_ZONES.ZERO_COOKIE, false, { authRequiredFallback: true, authRequired: retryOut.status === 401 || retryOut.status === 412, usedGuestFallback: true, retryAfter: retryOut.retryAfter });
    }
    const degradedNow = Boolean(authState?.degraded || authHooks?.getState?.()?.degraded);
    return fail(res.status, COOKIE_ZONES.AUTH_SESSION, true, { authRequiredFallback: true, authRequired: true, breakerRecorded: false, retryAfter, error: redactSecrets(`Session cookie rejected with HTTP ${res.status}${degradedNow ? '; degraded to guest surfaces.' : ' (transient).'}`) });
  }
  if (!res.ok || isAuthRateLimitedHdr) {
    await drain(res);
    return fail(isAuthRateLimitedHdr ? 429 : res.status, COOKIE_ZONES.AUTH_SESSION, true, { retryAfter, ...(isAuthRateLimitedHdr ? { rateLimited: true } : {}) });
  }
  return await okResp(res, COOKIE_ZONES.AUTH_SESSION, true);
}
