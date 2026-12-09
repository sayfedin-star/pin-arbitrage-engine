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
import { parseRetryAfterSeconds } from '../../src/core/pinterest/client-transport.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { stripAllCookiesFromHeaders } from '../../src/modules/newborn/cookie-router.mjs';
import {
  persistVaultCookieExpired,
  persistVaultCookieValid
} from '../../src/modules/newborn/cookie-router-ssr.mjs';
import {
  getWorkspaceAuthGuardState,
  recordWorkspaceAuthCooldown,
  recordWorkspaceAuthRequest
} from '../../src/modules/workspaces/auth-session-guard.mjs';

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

const AUTH_GUARD_TTL_MS = 15_000;

export function createZoneASeedAuthState({
  sql = null,
  workspaceId = null,
  cookieSource = '',
  checkGuardOnStart = false,
  guardTtlMs = AUTH_GUARD_TTL_MS
} = {}) {
  return {
    sql: typeof sql === 'function' ? sql : null,
    workspaceId,
    cookieSource: typeof cookieSource === 'string' ? cookieSource.trim() : '',
    degraded: false,
    degradedReason: null,
    consecutive412Count: 0,
    expiredPersisted: false,
    validatedPersisted: false,
    cooldownUntilMs: 0,
    guardCheckedAt: checkGuardOnStart ? 0 : Date.now(),
    guardTtlMs: Math.max(0, Number(guardTtlMs) || AUTH_GUARD_TTL_MS)
  };
}

function isVaultSource(cookieSource = '') {
  return String(cookieSource || '').trim().startsWith('workspace:');
}

function hasCookieHeader(hdrs) {
  return Boolean(hdrs && (hdrs.Cookie || hdrs.cookie));
}

function makeTerminalHttpError(message, extra = {}) {
  return Object.assign(new Error(message), { noRetry: true, skipCircuitBreaker: true, ...extra });
}

function makeAbortError() {
  const err = new Error('Fetch aborted by caller signal');
  err.name = 'AbortError';
  return err;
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
      ? createZoneASeedAuthState({ sql: options.sql, workspaceId: options.workspaceId, cookieSource: options.cookieSource || '' })
      : null
  );
  const isStrictAuthOnly = /RelatedPinFeedResource\/+get/i.test(String(url || ''));
  const effectiveAllowGuestFallback = isStrictAuthOnly ? false : (options.allowGuestFallback !== false);
  const initiallyDegraded = Boolean(authState?.degraded);
  let activeHeaders = initiallyDegraded ? stripAllCookiesFromHeaders(headers) : { ...headers };
  let attemptedGuestFallback = initiallyDegraded || !effectiveAllowGuestFallback;

  if (hasCookieHeader(activeHeaders) && authState) {
    const now = Date.now();
    const shouldRefreshRemoteGuard = Boolean(
      authState.sql && authState.workspaceId && isVaultSource(authState.cookieSource) &&
      (options.checkAuthGuard === true || (now - Number(authState.guardCheckedAt || 0)) >= Number(authState.guardTtlMs || AUTH_GUARD_TTL_MS))
    );
    if (shouldRefreshRemoteGuard) {
      authState.guardCheckedAt = now;
      const guardState = await getWorkspaceAuthGuardState(authState.sql, authState.workspaceId, { nowMs: now }).catch(() => null);
      if (guardState?.rowFound) {
        if (guardState.cookieHealth === 'expired' || guardState.cookieHealth === 'missing' || guardState.cookieHealth === 'decrypt_failed') {
          authState.degraded = true;
          authState.degradedReason = 'VAULT_EXPIRED';
        } else if (guardState.cooldownActive) {
          const parsedMs = guardState.cooldownUntil ? Date.parse(guardState.cooldownUntil) : 0;
          authState.cooldownUntilMs = Number.isFinite(parsedMs) && parsedMs > now
            ? parsedMs
            : now + (Math.max(15, Number(guardState.cooldownRemainingSec || 180)) * 1000);
        }
      }
    }
    const cooldownActive = Number(authState.cooldownUntilMs || 0) > Date.now();
    if (authState.degraded || cooldownActive) {
      if (effectiveAllowGuestFallback) {
        activeHeaders = stripAllCookiesFromHeaders(activeHeaders);
        attemptedGuestFallback = true;
      } else {
        throw makeTerminalHttpError(
          cooldownActive ? 'HTTP error 429: Zone-A auth session in workspace cooldown' : 'HTTP error 412: Zone-A auth cookie expired for strict auth-only endpoint',
          { httpStatus: cooldownActive ? 429 : 412, authRequired: !cooldownActive, rateLimited: cooldownActive }
        );
      }
    }
  }

  if (!effectiveAllowGuestFallback && !hasCookieHeader(activeHeaders)) {
    throw makeTerminalHttpError('HTTP error 412: Zone-A auth cookie required for strict auth-only endpoint', { httpStatus: 412, authRequired: true });
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (externalSignal?.aborted) throw makeAbortError();
    if (breaker?.isOpen?.()) throw new CircuitBreakerOpenError('Pinterest circuit breaker is OPEN: halting RelatedModulesResource fetch');

    const attemptHasCookie = hasCookieHeader(activeHeaders);
    const aimdLane = aimd?.resolveAimdLane ? aimd.resolveAimdLane(url, attemptHasCookie) : url;

    const executeLiveAttempt = async () => {
      if (externalSignal?.aborted) throw makeAbortError();
      if (aimdLane === 'www_auth' && aimd?.paceAuthRequest) {
        await aimd.paceAuthRequest(aimdLane, { signal: externalSignal, sleepFn });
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
            aimd.recordFailure(aimdLane, response.status);
          }
          if (breaker?.state === 'OPEN') {
            throw new CircuitBreakerOpenError(`Pinterest circuit breaker tripped OPEN after HTTP ${response.status}`);
          }
          return { outcome: 'retryable_status', status: response.status, statusText: response.statusText || '', retryAfter: retryAfterHeader };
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
          breaker?.recordSuccess?.();
          throw makeTerminalHttpError(`HTTP error ${response.status}: Not Found`);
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
          aimd.recordSuccess(aimdLane, Math.max(0, Date.now() - startedAt), response.status);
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
          aimd.recordFailure(aimdLane, 'TIMEOUT');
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
        ? await aimd.run(aimdLane, executeLiveAttempt, externalSignal)
        : await executeLiveAttempt();

      if (step.outcome === 'ok') {
        const usedAuth = hasCookieHeader(activeHeaders);
        if (usedAuth && authState) {
          authState.consecutive412Count = 0;
          if (!authState.validatedPersisted) {
            authState.validatedPersisted = true;
            await persistVaultCookieValid(authState.sql, authState.workspaceId, authState.cookieSource);
          }
          if (authState.sql && authState.workspaceId && isVaultSource(authState.cookieSource)) {
            await recordWorkspaceAuthRequest(authState.sql, authState.workspaceId, { count: 1 }).catch(() => {});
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
        throw makeTerminalHttpError(`HTTP error ${step.status}: ${step.statusText || 'Login required'}`, { httpStatus: step.status, authRequired: true });
      }

      if (step.outcome === 'retryable_status') {
        if ((step.status === 429 || step.status === 403) && attemptHasCookie && authState) {
          const cooldownSec = parseRetryAfterSeconds(step.retryAfter, 180);
          authState.cooldownUntilMs = Math.max(authState.cooldownUntilMs || 0, Date.now() + (cooldownSec * 1000));
          if (authState.sql && authState.workspaceId && isVaultSource(authState.cookieSource)) {
            await recordWorkspaceAuthCooldown(authState.sql, authState.workspaceId, {
              status: step.status, retryAfterSec: cooldownSec, reason: 'cluster_intel_rate_limit'
            }).catch(() => {});
          }
        }
        if (step.status === 429) {
          if (attempt === maxRetries) throw makeTerminalHttpError('HTTP error 429: Rate limited');
          console.warn(`[!] HTTP 429 Rate limited (attempt ${attempt}/${maxRetries}). Backing off...`);
          await sleepFn(Math.min(60000, 15000 * attempt));
          continue;
        }
        if (step.status === 403) {
          console.error(`[-] HTTP 403 Forbidden on attempt ${attempt}: Pinterest blocked request.`);
          if (attempt === maxRetries) throw makeTerminalHttpError(`HTTP error 403: ${step.statusText || 'Forbidden'}`);
          await sleepFn(3000 * attempt);
          continue;
        }
        console.warn(`[!] HTTP ${step.status} ${step.statusText} on attempt ${attempt}`);
        if (attempt === maxRetries) throw makeTerminalHttpError(`HTTP error ${step.status}: ${step.statusText}`);
        await sleepFn(3000 * attempt);
        continue;
      }

      if (step.outcome === 'other_4xx') {
        console.warn(`[!] HTTP ${step.status} ${step.statusText} on attempt ${attempt}`);
        if (attempt === maxRetries) throw makeTerminalHttpError(`HTTP error ${step.status}: ${step.statusText}`);
        await sleepFn(3000 * attempt);
        continue;
      }
    } catch (err) {
      if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') throw err;
      if (externalSignal?.aborted || err?.noRetry) throw err;
      if (!err?.skipCircuitBreaker) {
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        if (isTimeout && aimd && typeof aimd.recordFailure === 'function') aimd.recordFailure(aimdLane, 'TIMEOUT');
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
