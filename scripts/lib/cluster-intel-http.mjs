/**
 * scripts/lib/cluster-intel-http.mjs — Thin L6 Adapter (< 90 LOC)
 *
 * Binds `www_auth` (`globalPinterestAuthCircuitBreaker`) for authenticated Zone-A calls
 * (isolating guest `www` breaker) and enforces `checkGuardOnStart = true`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { sleepAbortable } from '../../src/utils.mjs';
import { withDbRetry } from '../../src/db/client.mjs';
import { globalPinterestAuthCircuitBreaker } from '../../src/core/pinterest/circuit-breaker-hosts.mjs';
import { CircuitBreakerOpenError, globalPinterestCircuitBreaker, globalPinterestAimdController, pinterestRequestJson } from '../../src/core/pinterest/index.mjs';
import { stripAllCookiesFromHeaders } from '../../src/core/pinterest/client-transport.mjs';
import { resolvePoolCookieId } from '../../src/modules/workspaces/auth-session-sql.mjs';
import { createWorkspacePinterestAuthHooks } from '../../src/modules/workspaces/auth-session-guard.mjs';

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
  checkGuardOnStart = true,
  guardTtlMs = 15_000
} = {}) {
  const src = typeof cookieSource === 'string' ? cookieSource.trim() : '';
  const resolvedCid = resolvePoolCookieId(cookieId, src);
  return {
    sql: typeof sql === 'function' ? sql : null,
    workspaceId,
    cookieId: resolvedCid,
    cookieSource: src,
    degraded: false,
    degradedReason: null,
    consecutive412Count: 0,
    expiredPersisted: false,
    validatedPersisted: false,
    cooldownUntilMs: 0,
    guardCheckedAt: checkGuardOnStart ? 0 : Date.now(),
    guardTtlMs: Math.max(0, Number(guardTtlMs) || 15_000)
  };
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
  const hasExternalAuthHooks = Boolean(options.authHooks && typeof options.authHooks.onAuthCooldown === 'function');
  const ownsEphemeralAuthState = !hasExternalAuthHooks && !options.authState && typeof options.sql === 'function';
  const authState = hasExternalAuthHooks
    ? null
    : (options.authState || (ownsEphemeralAuthState
        ? createZoneASeedAuthState({
            sql: options.sql,
            workspaceId: options.workspaceId,
            cookieId: options.cookieId ?? null,
            cookieSource: options.cookieSource || '',
            checkGuardOnStart: true
          })
        : null));
  const isStrictAuth = /RelatedPinFeedResource\/+get/i.test(String(url || ''));
  const allowGuest = isStrictAuth ? false : (options.allowGuestFallback !== false);
  const authHooks = hasExternalAuthHooks
    ? options.authHooks
    : (authState
        ? createWorkspacePinterestAuthHooks({
            sql: authState.sql,
            workspaceId: authState.workspaceId,
            cookieId: authState.cookieId ?? null,
            cookieSource: authState.cookieSource,
            authState,
            checkSharedGuard: true,
            guardTtlMs: authState.guardTtlMs
          })
        : null);
  const hasIncomingCookie = Boolean(headers?.Cookie || headers?.cookie);
  let activeHeaders = { ...(headers || {}) };
  let attemptedGuest = !allowGuest;
  if (hasIncomingCookie && authHooks) {
    const pre = await authHooks.beforeAuthRequest();
    if (pre?.blocked) {
      if (!allowGuest) throw termErr(pre.status === 429 ? 'HTTP error 429: Zone-A auth cooldown' : 'HTTP error 412: Zone-A auth expired', { httpStatus: pre.status, authRequired: pre.status !== 429, rateLimited: pre.status === 429 });
      activeHeaders = stripAllCookiesFromHeaders(activeHeaders);
      attemptedGuest = true;
    }
  } else if (authState?.degraded) {
    activeHeaders = stripAllCookiesFromHeaders(activeHeaders);
    attemptedGuest = true;
  }
  if (!allowGuest && !(activeHeaders.Cookie || activeHeaders.cookie)) throw termErr('HTTP error 412: Zone-A auth cookie required', { httpStatus: 412, authRequired: true });
  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) throw Object.assign(new Error('Fetch aborted by caller signal'), { name: 'AbortError' });
      try {
        const ck = activeHeaders.Cookie || activeHeaders.cookie || '';
        const breaker = options.circuitBreaker !== undefined
          ? options.circuitBreaker
          : (ck ? globalPinterestAuthCircuitBreaker : globalPinterestCircuitBreaker);
        const res = await pinterestRequestJson(url, {
          endpointKey: isStrictAuth ? 'related_pin_feed' : 'related_modules', zone: ck ? undefined : 'ZERO_COOKIE', cookie: ck, headers: activeHeaders,
          signal, timeoutMs: 8000, circuitBreaker: breaker, aimdController: aimd, dispatcher: options.dispatcher,
          fetchImpl: typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined, allowGuestRetry: !attemptedGuest && allowGuest,
          authHooks: authHooks ? { ...authHooks, beforeAuthRequest: undefined } : null
        });
        if (res.ok) return res.data;
        if (res.status === 404 || res.status === 410) throw termErr(`HTTP error ${res.status}: Not Found`);
        if (res.status === 401 || res.status === 412) throw termErr(`HTTP error ${res.status}: Login required`, { httpStatus: res.status, authRequired: true });
        if (res.status === 403 && ck && Number(authHooks?.getState?.()?.cooldownUntilMs || 0) > Date.now()) {
          throw termErr(`HTTP error 403: ${res.error || 'Forbidden'}`, { httpStatus: 403, rateLimited: true });
        }
        if (attempt === maxRetries) {
          throw termErr(`HTTP error ${res.status}: ${res.error || 'Failed'}`, { httpStatus: res.status, rateLimited: res.status === 429 || res.status === 403 });
        }
        await waitBackoff(res.status === 429 ? Math.min(60000, 15000 * attempt) : 3000 * attempt);
      } catch (err) {
        if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN' || signal?.aborted || err?.noRetry || attempt === maxRetries) throw err;
        await waitBackoff(2500 * attempt);
      }
    }
  } finally {
    if (ownsEphemeralAuthState && authHooks) await authHooks.flushTelemetry();
  }
}
