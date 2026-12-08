/**
 * scripts/lib/cluster-intel-http.mjs
 *
 * Resilient HTTP fetch (`fetchWithRetry`) with Zone-A 412/401 guest fallback,
 * per-host circuit breaker + AIMD pacing, and `sqlWithRetry` wrapper.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { withDbRetry } from '../../src/db/client.mjs';
import {
  sleep,
  resolveDispatcherAndFetch,
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { stripAllCookiesFromHeaders } from '../../src/modules/newborn/cookie-router.mjs';
import {
  persistVaultCookieExpired,
  persistVaultCookieValid
} from '../../src/modules/newborn/cookie-router-ssr.mjs';

const retryContextStorage = new AsyncLocalStorage();

export function createSqlRetryContext(getSqlFn) {
  const resolveClient = (preferNoRetry = false) => {
    const client = getSqlFn();
    if (!client) return client;
    if (preferNoRetry && client.noRetry) return client.noRetry;
    return client;
  };

  let noRetrySql;
  const makeProxy = (isNoRetry) => new Proxy(() => {}, {
    apply(_target, _thisArg, args) {
      const useNoRetry = isNoRetry || Boolean(retryContextStorage.getStore()?.useNoRetry);
      const active = resolveClient(useNoRetry);
      return active(...args);
    },
    get(_target, prop) {
      if (prop === 'noRetry') return noRetrySql;
      if (prop === 'then') return undefined;
      const useNoRetry = isNoRetry || Boolean(retryContextStorage.getStore()?.useNoRetry);
      const active = resolveClient(useNoRetry);
      if (!active) return undefined;
      const val = Reflect.get(active, prop, active);
      return typeof val === 'function' ? val.bind(active) : val;
    },
    has(_target, prop) {
      if (prop === 'noRetry') return true;
      const useNoRetry = isNoRetry || Boolean(retryContextStorage.getStore()?.useNoRetry);
      const active = resolveClient(useNoRetry);
      return Boolean(active && (prop in active));
    }
  });

  noRetrySql = makeProxy(true);
  const sql = makeProxy(false);

  const sqlWithRetry = async (queryFn, maxRetries = 3, options = {}) => {
    const retrySql = options.sqlClient ? (options.sqlClient.noRetry || options.sqlClient) : noRetrySql;
    return retryContextStorage.run({ useNoRetry: true }, () =>
      withDbRetry(() => queryFn(retrySql), {
        maxRetries: Math.max(0, maxRetries - 1),
        baseDelayMs: options.baseDelayMs ?? 500,
        maxDelayMs: options.maxDelayMs ?? 2000,
        ...(typeof options.sleepFn === 'function' ? { sleepFn: options.sleepFn } : {})
      })
    );
  };

  return { sql, noRetrySql, sqlWithRetry };
}

export function createZoneASeedAuthState({ sql = null, workspaceId = null, cookieSource = '' } = {}) {
  return {
    sql: typeof sql === 'function' ? sql : null,
    workspaceId,
    cookieSource: typeof cookieSource === 'string' ? cookieSource.trim() : '',
    degraded: false,
    degradedReason: null,
    consecutive412Count: 0,
    expiredPersisted: false,
    validatedPersisted: false
  };
}

/**
 * Fetch with resilience: timeout abort, HTTP 429 backoff, Zone-A sticky 401/3x412 guest fallback, jitter.
 */
export async function fetchWithRetry(url, headers, maxRetries = 3, options = {}) {
  const explicitFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined;
  const breaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPinterestCircuitBreaker;
  const aimd = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
  const sleepFn = typeof options.sleepImpl === 'function' ? options.sleepImpl : sleep;
  const externalSignal = options.signal || null;
  const authState = options.authState || (
    typeof options.sql === 'function'
      ? createZoneASeedAuthState({
          sql: options.sql,
          workspaceId: options.workspaceId,
          cookieSource: options.cookieSource || ''
        })
      : null
  );
  const isStrictAuthOnly = /RelatedPinFeedResource\/+get/i.test(String(url || ''));
  const effectiveAllowGuestFallback = isStrictAuthOnly ? false : (options.allowGuestFallback !== false);
  const initiallyDegraded = Boolean(authState?.degraded);
  let activeHeaders = initiallyDegraded ? stripAllCookiesFromHeaders(headers) : { ...headers };
  let attemptedGuestFallback = initiallyDegraded || !effectiveAllowGuestFallback;

  if (!effectiveAllowGuestFallback && !(activeHeaders.Cookie || activeHeaders.cookie)) {
    const authErr = new Error('HTTP error 412: Zone-A auth cookie required for strict auth-only endpoint');
    authErr.httpStatus = 412;
    authErr.authRequired = true;
    authErr.noRetry = true;
    authErr.skipCircuitBreaker = true;
    throw authErr;
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (externalSignal?.aborted) {
      const abortErr = new Error('Fetch aborted by caller signal');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (breaker && typeof breaker.isOpen === 'function' && breaker.isOpen()) {
      throw new CircuitBreakerOpenError('Pinterest circuit breaker is OPEN: halting RelatedModulesResource fetch');
    }

    const executeLiveAttempt = async () => {
      if (externalSignal?.aborted) {
        const abortErr = new Error('Fetch aborted by caller signal');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (breaker && typeof breaker.canExecute === 'function' && !breaker.canExecute()) {
        throw new CircuitBreakerOpenError('Pinterest circuit breaker is OPEN: halting RelatedModulesResource fetch');
      }
      let probeSettled = false;
      const startedAt = Date.now();
      const timeoutSignal = AbortSignal.timeout(8000);
      const signal = externalSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([externalSignal, timeoutSignal])
        : (externalSignal || timeoutSignal);
      const { fetchFn, effectiveDispatcher } = resolveDispatcherAndFetch(url, {
        dispatcher: options.dispatcher,
        fetchImpl: explicitFetchImpl
      });

      try {
        const response = await fetchFn(url, {
          headers: activeHeaders,
          signal,
          ...(effectiveDispatcher ? { dispatcher: effectiveDispatcher } : {})
        });

        if (response.status === 429 || response.status === 403 || response.status >= 500) {
          if (response?.body) await response.body.cancel().catch(() => {});
          const retryAfterHeader = response.headers?.get?.('retry-after') ?? null;
          probeSettled = true;
          if (breaker && typeof breaker.recordFailure === 'function') {
            breaker.recordFailure(response.status, null, retryAfterHeader);
          }
          if (aimd && typeof aimd.recordFailure === 'function') {
            aimd.recordFailure(url, response.status);
          }
          if (breaker?.state === 'OPEN') {
            throw new CircuitBreakerOpenError(`Pinterest circuit breaker tripped OPEN after HTTP ${response.status}`);
          }
          return { outcome: 'retryable_status', status: response.status, statusText: response.statusText || '' };
        }

        if (response.status === 412 || response.status === 401) {
          if (response?.body) await response.body.cancel().catch(() => {});
          probeSettled = true;
          if (breaker && typeof breaker.releaseProbe === 'function') {
            breaker.releaseProbe();
          }
          return { outcome: 'auth_status', status: response.status, statusText: response.statusText || 'Login required' };
        }

        if (response.status === 404 || response.status === 410) {
          if (response?.body) await response.body.cancel().catch(() => {});
          probeSettled = true;
          if (breaker && typeof breaker.recordSuccess === 'function') {
            breaker.recordSuccess();
          }
          const notFoundErr = new Error(`HTTP error ${response.status}: Not Found`);
          notFoundErr.noRetry = true;
          notFoundErr.skipCircuitBreaker = true;
          throw notFoundErr;
        }

        if (!response.ok) {
          if (response?.body) await response.body.cancel().catch(() => {});
          probeSettled = true;
          if (breaker && typeof breaker.releaseProbe === 'function') {
            breaker.releaseProbe();
          }
          return { outcome: 'other_4xx', status: response.status, statusText: response.statusText || '' };
        }

        const json = await response.json();
        probeSettled = true;
        if (breaker && typeof breaker.recordSuccess === 'function') {
          breaker.recordSuccess();
        }
        if (aimd && typeof aimd.recordSuccess === 'function') {
          aimd.recordSuccess(url, Math.max(0, Date.now() - startedAt), response.status);
        }
        return { outcome: 'ok', json };
      } catch (innerErr) {
        if (innerErr instanceof CircuitBreakerOpenError || innerErr?.code === 'CIRCUIT_BREAKER_OPEN') {
          throw innerErr;
        }
        if (externalSignal?.aborted) {
          probeSettled = true;
          breaker?.releaseProbe?.();
          throw innerErr;
        }
        if (innerErr?.skipCircuitBreaker) {
          throw innerErr;
        }
        const isTimeout = innerErr?.name === 'TimeoutError' || innerErr?.name === 'AbortError' || timeoutSignal.aborted;
        if (isTimeout && aimd && typeof aimd.recordFailure === 'function') {
          aimd.recordFailure(url, 'TIMEOUT');
        }
        probeSettled = true;
        if (breaker && typeof breaker.recordFailure === 'function') {
          breaker.recordFailure(0, innerErr);
        }
        if (breaker?.state === 'OPEN') {
          throw new CircuitBreakerOpenError('Pinterest circuit breaker tripped OPEN after repeated network failures');
        }
        innerErr.skipCircuitBreaker = true;
        throw innerErr;
      } finally {
        if (!probeSettled) {
          breaker?.releaseProbe?.();
        }
      }
    };

    try {
      const step = aimd && typeof aimd.run === 'function'
        ? await aimd.run(url, executeLiveAttempt, externalSignal)
        : await executeLiveAttempt();

      if (step.outcome === 'ok') {
        const usedAuth = Boolean(activeHeaders.Cookie || activeHeaders.cookie);
        if (usedAuth && authState) {
          authState.consecutive412Count = 0;
          if (!authState.validatedPersisted) {
            authState.validatedPersisted = true;
            await persistVaultCookieValid(authState.sql, authState.workspaceId, authState.cookieSource);
          }
        }
        return step.json;
      }

      if (step.outcome === 'auth_status') {
        const hadCookie = Boolean(activeHeaders.Cookie || activeHeaders.cookie);
        if (hadCookie) {
          if (authState) {
            if (step.status === 401) {
              authState.degraded = true;
              authState.degradedReason = 'HTTP_401';
              if (!authState.expiredPersisted) {
                authState.expiredPersisted = true;
                await persistVaultCookieExpired(authState.sql, authState.workspaceId, authState.cookieSource, 'HTTP 401 session expired');
              }
            } else {
              authState.consecutive412Count = (authState.consecutive412Count || 0) + 1;
              if (authState.consecutive412Count >= 3) {
                authState.degraded = true;
                authState.degradedReason = 'HTTP_412';
                if (!authState.expiredPersisted) {
                  authState.expiredPersisted = true;
                  await persistVaultCookieExpired(authState.sql, authState.workspaceId, authState.cookieSource, 'HTTP 412 login required (3 consecutive)');
                }
              }
            }
          }
          if (!attemptedGuestFallback) {
            attemptedGuestFallback = true;
            activeHeaders = stripAllCookiesFromHeaders(activeHeaders);
            console.warn(`[!] HTTP ${step.status} on Zone-A session cookie; retrying once with zero-cookie guest headers...`);
            attempt--;
            continue;
          }
        }
        const authErr = new Error(`HTTP error ${step.status}: ${step.statusText || 'Login required'}`);
        authErr.httpStatus = step.status;
        authErr.authRequired = true;
        authErr.noRetry = true;
        authErr.skipCircuitBreaker = true;
        throw authErr;
      }

      if (step.outcome === 'retryable_status') {
        if (step.status === 429) {
          if (attempt === maxRetries) {
            const err429 = new Error('HTTP error 429: Rate limited');
            err429.noRetry = true;
            err429.skipCircuitBreaker = true;
            throw err429;
          }
          console.warn(`[!] HTTP 429 Rate limited (attempt ${attempt}/${maxRetries}). Backing off...`);
          await sleepFn(Math.min(60000, 15000 * attempt));
          continue;
        }
        if (step.status === 403) {
          console.error(`[-] HTTP 403 Forbidden on attempt ${attempt}: Pinterest blocked request.`);
          if (attempt === maxRetries) {
            const err403 = new Error(`HTTP error 403: ${step.statusText || 'Forbidden'}`);
            err403.noRetry = true;
            err403.skipCircuitBreaker = true;
            throw err403;
          }
          await sleepFn(3000 * attempt);
          continue;
        }
        console.warn(`[!] HTTP ${step.status} ${step.statusText} on attempt ${attempt}`);
        if (attempt === maxRetries) {
          const err5xx = new Error(`HTTP error ${step.status}: ${step.statusText}`);
          err5xx.noRetry = true;
          err5xx.skipCircuitBreaker = true;
          throw err5xx;
        }
        await sleepFn(3000 * attempt);
        continue;
      }

      if (step.outcome === 'other_4xx') {
        console.warn(`[!] HTTP ${step.status} ${step.statusText} on attempt ${attempt}`);
        if (attempt === maxRetries) {
          const err4xx = new Error(`HTTP error ${step.status}: ${step.statusText}`);
          err4xx.noRetry = true;
          err4xx.skipCircuitBreaker = true;
          throw err4xx;
        }
        await sleepFn(3000 * attempt);
        continue;
      }
    } catch (err) {
      if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') throw err;
      if (externalSignal?.aborted || err?.noRetry) throw err;
      if (!err?.skipCircuitBreaker) {
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        if (isTimeout && aimd && typeof aimd.recordFailure === 'function') aimd.recordFailure(url, 'TIMEOUT');
        if (breaker && typeof breaker.recordFailure === 'function') breaker.recordFailure(0, err);
        if (breaker?.state === 'OPEN') {
          throw new CircuitBreakerOpenError('Pinterest circuit breaker tripped OPEN after repeated network failures');
        }
      }
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        console.warn(`[!] Request timed out (attempt ${attempt}/${maxRetries})`);
      } else {
        console.warn(`[!] Network error on attempt ${attempt}: ${redactSecrets(err?.message || String(err))}`);
      }
      if (attempt === maxRetries) throw err;
      await sleepFn(2500 * attempt);
    }
  }
}
