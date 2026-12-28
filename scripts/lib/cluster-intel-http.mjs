/**
 * scripts/lib/cluster-intel-http.mjs — Thin L6 Adapter (`<= 200 NL`)
 *
 * Delegates all Zone-A cookie session state to the unified `createCookiePoolSession`
 * runtime (`DEFAULT_GUARD_TTL_MS = 2_500`), eliminating shadow cookie state machines
 * and decoupling plain non-rate-limit HTTP 403 from cookie cooldown.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { sleepAbortable } from '../../src/utils.mjs';
import { withDbRetry } from '../../src/db/client.mjs';
import { DEFAULT_GUARD_TTL_MS } from '../../src/lib/cookie-runtime-policy.mjs';
import {
  AuthCookieUnavailableError,
  isBreakerExemptResponse
} from '../../src/core/pinterest/circuit-breaker-hosts.mjs';
import { CircuitBreakerOpenError, globalPinterestAimdController, pinterestRequestJson } from '../../src/core/pinterest/index.mjs';
import { stripAllCookiesFromHeaders } from '../../src/core/pinterest/client-transport.mjs';
import { resolvePoolCookieId } from '../../src/modules/workspaces/auth-session-sql.mjs';
import { createCookiePoolSession } from '../../src/modules/workspaces/cookie-pool-session.mjs';

const retryCtx = new AsyncLocalStorage();
const termErr = (msg, extra = {}) => Object.assign(new Error(msg), { noRetry: true, skipCircuitBreaker: true, ...extra });

export function createSqlRetryContext(getSqlFn) {
  const getActive = (noRetry) => { const c = getSqlFn(); return c && (noRetry || retryCtx.getStore()?.useNoRetry) && c.noRetry ? c.noRetry : c; };
  let noRetrySql;
  const makeProxy = (isNoRetry) => new Proxy(() => {}, {
    apply(_t, _this, args) { return getActive(isNoRetry)(...args); },
    get(_t, p) { if (p === 'noRetry') return noRetrySql; if (p === 'then') return undefined; const a = getActive(isNoRetry); const v = a ? Reflect.get(a, p, a) : undefined; return typeof v === 'function' ? v.bind(a) : v; },
    has(_t, p) { const a = getActive(isNoRetry); return p === 'noRetry' || Boolean(a && (p in a)); }
  });
  noRetrySql = makeProxy(true);
  const sql = makeProxy(false);
  const sqlWithRetry = async (queryFn, maxRetries = 3, opts = {}) => retryCtx.run({ useNoRetry: true }, () =>
    withDbRetry(() => queryFn(opts.sqlClient ? (opts.sqlClient.noRetry || opts.sqlClient) : noRetrySql), { maxRetries: Math.max(0, maxRetries - 1), baseDelayMs: opts.baseDelayMs ?? 500, maxDelayMs: opts.maxDelayMs ?? 2000, ...(typeof opts.sleepFn === 'function' ? { sleepFn: opts.sleepFn } : {}) })
  );
  return { sql, noRetrySql, sqlWithRetry };
}

export function createZoneASeedAuthState({
  sql = null,
  workspaceId = null,
  cookieId = null,
  cookieSource = '',
  cookieHealth = null,
  cookieCheckedAt = undefined,
  cooldownUntilMs = undefined,
  checkGuardOnStart = true,
  guardTtlMs = DEFAULT_GUARD_TTL_MS,
  nowMs = undefined
} = {}) {
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const resolvedCid = resolvePoolCookieId(cookieId, src);
  const now = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const parsedTtl = Number(guardTtlMs);
  const safeTtlMs = Number.isFinite(parsedTtl) && parsedTtl >= 0 ? parsedTtl : DEFAULT_GUARD_TTL_MS;
  const state = {
    sql: typeof sql === 'function' ? sql : null,
    workspaceId,
    cookieSource: src,
    guardTtlMs: safeTtlMs
  };
  const session = createCookiePoolSession(state.sql, workspaceId, {
    cookieId: resolvedCid,
    cookieSource: src,
    authLane: 'related_pins',
    ...(cookieHealth != null ? { cookieHealth } : {}),
    ...(cookieCheckedAt !== undefined ? { cookieCheckedAt } : {}),
    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
    authState: state,
    checkSharedGuard: true,
    guardTtlMs: safeTtlMs,
    ...(nowMs !== undefined ? { nowFn: () => now } : {})
  });
  state.guardCheckedAt = checkGuardOnStart ? 0 : now;
  Object.defineProperty(state, '_session', { value: session, enumerable: false, configurable: true });
  return state;
}

export async function fetchWithRetry(url, headers, maxRetries = 3, options = {}) {
  const aimd = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
  const customSleepFn = typeof options.sleepImpl === 'function' ? options.sleepImpl : null;
  const signal = options.signal || null;
  const makeAbortErr = () => Object.assign(new Error('Fetch aborted by caller signal'), { name: 'AbortError' });
  const waitBackoff = async (ms) => {
    if (signal?.aborted) throw makeAbortErr();
    if (customSleepFn) {
      await customSleepFn(ms, signal);
      if (signal?.aborted) throw makeAbortErr();
      return;
    }
    await sleepAbortable(ms, signal, 'Fetch aborted by caller signal');
  };
  const isStrictAuth = /RelatedModulesResource\/+get/i.test(String(url || ''));
  const isStrictZero = /RelatedPinFeedResource\/+get/i.test(String(url || ''));
  const isExplicitZeroCookie = isStrictZero || String(options.zone || '').trim().toUpperCase() === 'ZERO_COOKIE';
  const allowGuest = isStrictAuth ? false : (options.allowGuestFallback !== false);
  const hasExternalAuthHooks = Boolean(!isExplicitZeroCookie && options.authHooks && typeof options.authHooks.onAuthCooldown === 'function');
  const ownsEphemeralSession = !isExplicitZeroCookie && !hasExternalAuthHooks && !options.authState && typeof options.sql === 'function';
  let ephemeralSession = null;
  let authHooks = null;
  let authState = null;

  if (!isExplicitZeroCookie) {
    if (hasExternalAuthHooks) {
      authHooks = options.authHooks;
    } else if (options.authState) {
      authState = options.authState;
      const attachedSession = authState._session || createCookiePoolSession(authState.sql, authState.workspaceId, {
        cookieId: authState.cookieId ?? null,
        cookieSource: authState.cookieSource || '',
        authLane: 'related_pins',
        authState,
        checkSharedGuard: true,
        guardTtlMs: authState.guardTtlMs ?? DEFAULT_GUARD_TTL_MS
      });
      authHooks = attachedSession.createAuthHooks?.() || attachedSession.getPrimaryAuthHooks?.() || null;
    } else if (ownsEphemeralSession) {
      ephemeralSession = createCookiePoolSession(options.sql, options.workspaceId, {
        cookieId: options.cookieId ?? null,
        cookieSource: options.cookieSource || '',
        authLane: 'related_pins',
        checkSharedGuard: true,
        guardTtlMs: options.guardTtlMs ?? DEFAULT_GUARD_TTL_MS
      });
      authHooks = ephemeralSession.createAuthHooks?.() || ephemeralSession.getPrimaryAuthHooks?.() || null;
      authState = ephemeralSession.getActiveSlot?.() || null;
    }
  }

  let activeHeaders = isExplicitZeroCookie ? stripAllCookiesFromHeaders(headers || {}) : { ...(headers || {}) };
  const hasIncomingCookie = !isExplicitZeroCookie && Boolean(activeHeaders.Cookie || activeHeaders.cookie);
  let attemptedGuest = !allowGuest || isExplicitZeroCookie;
  if (hasIncomingCookie && authHooks) {
    const pre = await authHooks.beforeAuthRequest();
    if (pre?.blocked) {
      if (!allowGuest) {
        throw termErr(
          pre.status === 429 ? 'HTTP error 429: Zone-A auth cooldown' : 'HTTP error 412: Zone-A auth expired',
          {
            code: 'AUTH_COOKIE_UNAVAILABLE',
            status: pre.status,
            httpStatus: pre.status,
            reason: pre.reason || (pre.status === 429 ? 'AUTH_COOLDOWN_ACTIVE' : 'AUTH_SESSION_EXPIRED_412'),
            authRequired: pre.status !== 429,
            rateLimited: pre.status === 429
          }
        );
      }
      activeHeaders = stripAllCookiesFromHeaders(activeHeaders);
      attemptedGuest = true;
    }
  } else if (!isExplicitZeroCookie && authState?.degraded) {
    activeHeaders = stripAllCookiesFromHeaders(activeHeaders);
    attemptedGuest = true;
  }
  if (!allowGuest && !(activeHeaders.Cookie || activeHeaders.cookie)) throw termErr('HTTP error 412: Zone-A auth cookie required', { httpStatus: 412, authRequired: true });
  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) throw makeAbortErr();
      try {
        const ck = isExplicitZeroCookie ? '' : (activeHeaders.Cookie || activeHeaders.cookie || '');
        const res = await pinterestRequestJson(url, {
          endpointKey: isStrictAuth ? 'related_modules' : (isStrictZero ? 'related_pin_feed' : (options.endpointKey || '')),
          zone: isExplicitZeroCookie ? 'ZERO_COOKIE' : (ck ? undefined : 'ZERO_COOKIE'),
          cookie: ck,
          headers: activeHeaders,
          signal,
          timeoutMs: 8000,
          circuitBreaker: options.circuitBreaker,
          aimdController: aimd,
          dispatcher: options.dispatcher,
          fetchImpl: typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined,
          allowGuestRetry: !attemptedGuest && allowGuest,
          authHooks: ck && authHooks ? { ...authHooks, beforeAuthRequest: undefined } : null
        });
        if (res.ok) return res.data;
        if (res.status === 404 || res.status === 410) throw termErr(`HTTP error ${res.status}: Not Found`);
        if (res.skippedAuthOnly && !res.usedAuthCookie) {
          const isCooling = res.status === 429 || res.error === 'AUTH_COOLDOWN_ACTIVE' || res.error === 'AUTH_COOKIE_UNAVAILABLE';
          throw termErr(`HTTP error ${res.status}: ${res.error || 'Auth cookie unavailable'}`, {
            code: 'AUTH_COOKIE_UNAVAILABLE', status: res.status, httpStatus: res.status,
            reason: res.error || 'AUTH_COOKIE_UNAVAILABLE', authRequired: !isCooling, rateLimited: isCooling
          });
        }
        if (res.status === 401 || res.status === 412) throw termErr(`HTTP error ${res.status}: Login required`, { httpStatus: res.status, authRequired: true });
        const hasRetryAfter = res.retryAfter !== null && res.retryAfter !== undefined && String(res.retryAfter).trim() !== '';
        const isRateLimited403 = res.status === 403 && (res.rateLimited === true || hasRetryAfter);
        const isExempt403 = res.status === 403 && !isRateLimited403 && isBreakerExemptResponse(url, 403, ck ? 'AUTH_COOKIE' : 'ZERO_COOKIE');
        if (isExempt403) {
          throw termErr(`HTTP error 403: ${res.error || 'Forbidden'}`, { httpStatus: 403, rateLimited: false, breakerExempt: true });
        }
        const isSlotCoolingNow = Boolean(authHooks?.checkLocalSlotReady?.()?.cooling || Number(authHooks?.getState?.()?.cooldownUntilMs || 0) > Date.now());
        if (res.status === 403 && ck && (isRateLimited403 || isSlotCoolingNow)) {
          throw termErr(`HTTP error 403: ${res.error || 'Forbidden'}`, { httpStatus: 403, rateLimited: true });
        }
        if (res.status === 403 && !isRateLimited403) {
          throw termErr(`HTTP error 403: ${res.error || 'Forbidden'}`, { httpStatus: 403, rateLimited: false });
        }
        if (attempt === maxRetries) {
          throw termErr(`HTTP error ${res.status}: ${res.error || 'Failed'}`, {
            httpStatus: res.status,
            rateLimited: res.status === 429 || res.rateLimited === true || isRateLimited403
          });
        }
        await waitBackoff(res.status === 429 ? Math.min(60000, 15000 * attempt) : 3000 * attempt);
      } catch (err) {
        if (
          err instanceof CircuitBreakerOpenError ||
          err?.code === 'CIRCUIT_BREAKER_OPEN' ||
          err instanceof AuthCookieUnavailableError ||
          err?.code === 'AUTH_COOKIE_UNAVAILABLE' ||
          signal?.aborted ||
          err?.noRetry ||
          attempt === maxRetries
        ) {
          throw err;
        }
        await waitBackoff(2500 * attempt);
      }
    }
  } finally {
    if (ephemeralSession) await ephemeralSession.flushTelemetry();
  }
}
