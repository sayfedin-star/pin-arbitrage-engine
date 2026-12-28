/**
 * src/modules/newborn/cookie-router.mjs
 *
 * Layer-4 Two-Zone Pinterest Cookie Router backed by the single unified `createCookiePoolSession`
 * runtime (`<= 310 NL`, 0 SCCs) for BOTH single-cookie and multi-cookie operation.
 * - Single unified auth session state (zero shadow state machines).
 * - Decouples plain non-rate-limit HTTP 403 from cookie cooldown and failover.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { DEFAULT_GUARD_TTL_MS } from '../../lib/cookie-runtime-policy.mjs';
import { normalizePinterestCookie } from '../../utils.mjs';
import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  STRICT_ZERO_COOKIE_URL_PATTERNS,
  resolveUrlCookieZone
} from '../../core/pinterest/client-transport.mjs';
import {
  AuthCookieUnavailableError,
  CircuitBreakerOpenError,
  globalPinterestAuthCircuitBreaker,
  isBreakerExemptResponse,
  resolvePinterestCircuitBreaker
} from '../../core/pinterest/circuit-breaker-hosts.mjs';
import {
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController,
  pinterestRequestJson
} from '../../core/pinterest/index.mjs';
import {
  buildPoolCookieSource,
  resolvePoolCookieId
} from '../workspaces/auth-session-sql.mjs';
import { createCookiePoolSession } from '../workspaces/cookie-pool-session.mjs';

const DEFAULT_RUN_MAX_AUTH_REQUESTS = 2000;
const MIN_SHARD_MAX_AUTH_REQUESTS = 100;

function resolveMaxAuthRequests(options, shardTotal) {
  const parseNonNeg = (v) => (v === Infinity ? Infinity : (v === undefined || v === null || v === '' || typeof v === 'boolean' ? null : (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null)));
  const explicit = parseNonNeg(options.maxAuthRequests);
  if (explicit !== null) return explicit;
  const envShard = parseNonNeg(options.env?.NEWBORN_MAX_AUTH_REQUESTS_PER_SHARD);
  if (envShard !== null) return envShard;
  const envRun = parseNonNeg(options.env?.NEWBORN_MAX_AUTH_REQUESTS);
  if (envRun !== null) return envRun === 0 ? 0 : (shardTotal > 1 ? Math.max(1, Math.floor(envRun / shardTotal)) : envRun);
  return shardTotal > 1 ? Math.max(MIN_SHARD_MAX_AUTH_REQUESTS, Math.floor(DEFAULT_RUN_MAX_AUTH_REQUESTS / shardTotal)) : DEFAULT_RUN_MAX_AUTH_REQUESTS;
}

export class NewbornCookieRouter {
  constructor(options = {}) {
    this.sql = typeof options.sql === 'function' ? options.sql : null;
    this.workspaceId = parseStrictPositiveInt(options.workspaceId);
    this.shardIndex = Math.max(0, Math.floor(Number(options.shardIndex) || 0));
    const rawShardTotal = options.shardTotal ?? options.activeShards ?? options.fleetPacing?.activeShards;
    this.shardTotal = Math.max(1, Math.floor(Number(rawShardTotal) || 1));
    const resolvedFleetPacing = options.fleetPacing !== undefined
      ? (options.fleetPacing && typeof options.fleetPacing === 'object' && options.fleetPacing.activeShards === undefined && this.shardTotal > 1
          ? { ...options.fleetPacing, activeShards: this.shardTotal }
          : options.fleetPacing)
      : (this.shardTotal > 1 ? { enabled: true, activeShards: this.shardTotal, safeRpsPerCookie: 2.0 } : null);
    this.fleetPacing = resolvedFleetPacing;

    const rawSingle = typeof options.rawCookie === 'string' ? options.rawCookie.trim() : '';
    this.authCookieHeader = normalizePinterestCookie(rawSingle, { authFlag: 1 });
    this.cookieId = resolvePoolCookieId(options.cookieId, options.cookieSource || '');
    this.cookieSource = typeof options.cookieSource === 'string' && options.cookieSource.trim()
      ? options.cookieSource.trim()
      : (this.workspaceId && this.cookieId ? buildPoolCookieSource(this.workspaceId, this.cookieId) : '');

    const initialHealth = options.cookieHealth ?? options.cookie_health ?? null;
    const initialCheckedAt = options.cookieCheckedAt !== undefined ? options.cookieCheckedAt : options.cookie_checked_at;
    const initialCooldownMs = options.cooldownUntilMs !== undefined ? options.cooldownUntilMs : options.authCooldownUntilMs;
    const guardTtlMs = options.guardTtlMs !== undefined ? options.guardTtlMs : DEFAULT_GUARD_TTL_MS;

    const authLane = typeof options.authLane === 'string' && options.authLane.trim()
      ? options.authLane.trim()
      : 'newborn_hunt';
    this.maxAuthRequests = resolveMaxAuthRequests(options, this.shardTotal);

    let poolSession = options.poolSession && typeof options.poolSession.runWithCookieFailover === 'function'
      ? options.poolSession
      : null;
    if (!poolSession && Array.isArray(options.cookies) && options.cookies.length > 0) {
      poolSession = createCookiePoolSession(this.sql, this.workspaceId, {
        cookies: options.cookies,
        shardIndex: this.shardIndex,
        guardTtlMs,
        authLane,
        ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {}),
        ...(typeof options.sleepImpl === 'function' ? { sleepImpl: options.sleepImpl } : {}),
        ...(typeof options.nowFn === 'function' ? { nowFn: options.nowFn } : {}),
        ...(typeof options.randomFn === 'function' ? { randomFn: options.randomFn } : {})
      });
    } else if (!poolSession && this.authCookieHeader && this.authCookieHeader.includes('_auth=1')) {
      poolSession = createCookiePoolSession(this.sql, this.workspaceId, {
        rawCookie: this.authCookieHeader,
        formattedCookie: this.authCookieHeader,
        cookieId: this.cookieId,
        cookieSource: this.cookieSource,
        ...(initialHealth != null ? { cookieHealth: initialHealth } : {}),
        ...(initialCheckedAt !== undefined ? { cookieCheckedAt: initialCheckedAt } : {}),
        ...(initialCooldownMs !== undefined ? { cooldownUntilMs: initialCooldownMs } : {}),
        shardIndex: this.shardIndex,
        checkSharedGuard: true,
        guardTtlMs,
        authLane,
        ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {}),
        ...(typeof options.sleepImpl === 'function' ? { sleepImpl: options.sleepImpl } : {}),
        ...(typeof options.nowFn === 'function' ? { nowFn: options.nowFn } : {}),
        ...(typeof options.randomFn === 'function' ? { randomFn: options.randomFn } : {})
      });
    }

    this.poolSession = poolSession && poolSession.size > 0 ? poolSession : null;
    this.hasInitialAuthCookie = Boolean(this.poolSession && this.poolSession.size > 0);
    this._lastDegradedReason = null;
    this._inflightAuthRequests = 0;

    const hasCustomDiscovery = options.discoveryBreaker !== undefined || options.circuitBreaker !== undefined;
    this.discoveryBreaker = options.discoveryBreaker !== undefined
      ? options.discoveryBreaker
      : (options.circuitBreaker !== undefined ? options.circuitBreaker : globalPinterestCircuitBreaker);
    this.authDiscoveryBreaker = options.authDiscoveryBreaker !== undefined
      ? options.authDiscoveryBreaker
      : (hasCustomDiscovery ? this.discoveryBreaker : globalPinterestAuthCircuitBreaker);
    this.pidgetsBreaker = options.pidgetsBreaker !== undefined ? options.pidgetsBreaker : globalPidgetsCircuitBreaker;
    this.trendsBreaker = options.trendsBreaker !== undefined ? options.trendsBreaker : globalTrendsCircuitBreaker;
    this.apiBreaker = options.apiBreaker !== undefined ? options.apiBreaker : globalPinterestApiCircuitBreaker;
    this.circuitBreaker = this.discoveryBreaker;
    this.dispatcher = options.dispatcher !== undefined ? options.dispatcher : undefined;
    this._explicitFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined;
    this.aimdController = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;

    this.telemetry = {
      authZoneRequests: 0,
      zeroCookieZoneRequests: 0,
      http412Fallbacks: 0,
      http401Fallbacks: 0,
      guestRetriesSucceeded: 0,
      skippedAuthOnlyEndpoints: 0,
      cookieFailovers: 0
    };
  }

  markAuthDegraded(reason = 'cookie_unhealthy') {
    const cleanReason = String(reason || 'cookie_unhealthy');
    this._lastDegradedReason = this._lastDegradedReason || cleanReason;
    const slot = this.poolSession?.getActiveSlot?.() || null;
    if (slot && typeof slot === 'object') {
      slot.degraded = true;
      slot.degradedReason = slot.degradedReason || cleanReason;
    }
  }

  get isAuthBudgetExhausted() {
    return Number.isFinite(this.maxAuthRequests) && this.telemetry.authZoneRequests >= this.maxAuthRequests;
  }

  _isAuthSlotAtBudget() {
    return Number.isFinite(this.maxAuthRequests) && (this.telemetry.authZoneRequests + this._inflightAuthRequests) >= this.maxAuthRequests;
  }

  async _handleAuthBudgetExhausted(u, options, allowGuest) {
    this._lastDegradedReason = this._lastDegradedReason || 'auth_budget_exhausted';
    if (allowGuest) return await this._execGuestFallback(u, options);
    this.telemetry.skippedAuthOnlyEndpoints++;
    return {
      ok: false, status: 429, zone: COOKIE_ZONES.AUTH_SESSION, usedAuthCookie: false, skippedAuthOnly: true,
      authRequiredFallback: true, authRequired: false, breakerRecorded: false, retryAfter: null, data: null, error: 'auth_budget_exhausted'
    };
  }

  getDegradedReason() {
    if (this.isAuthBudgetExhausted) return 'auth_budget_exhausted';
    if (this.canUseAuthSession) return null;
    const slot = this.poolSession?.getActiveSlot?.() || null;
    return slot?.degradedReason || slot?.expiredReason || this._lastDegradedReason || null;
  }

  get canUseAuthSession() {
    if (!this.poolSession || this.poolSession.size <= 0) return false;
    if (this.isAuthBudgetExhausted) return false;
    const eligible = Boolean(this.poolSession.hasEligibleSlot?.());
    if (eligible) this._lastDegradedReason = null;
    return eligible;
  }

  get effectiveMode() {
    if (!this.hasInitialAuthCookie) return 'guest_only';
    if (this.isAuthBudgetExhausted) return 'guest_fallback_budget';
    return !this.canUseAuthSession ? 'guest_fallback_412' : 'auth_two_zone';
  }

  getRedactedTelemetry() {
    const canAuth = this.canUseAuthSession;
    const aimdRps = Number(this.poolSession?.getActiveAimdTargetRps?.());
    return {
      mode: this.effectiveMode,
      has_auth_cookie: this.hasInitialAuthCookie,
      pool_size: this.poolSession ? this.poolSession.size : 0,
      auth_degraded: !canAuth && this.hasInitialAuthCookie,
      degraded_reason: canAuth ? null : this.getDegradedReason(),
      auth_zone_requests: this.telemetry.authZoneRequests,
      max_auth_requests: Number.isFinite(this.maxAuthRequests) ? this.maxAuthRequests : null,
      auth_budget_exhausted: this.isAuthBudgetExhausted,
      ...(Number.isFinite(aimdRps) && aimdRps > 0 ? { aimd_target_rps: aimdRps } : {}),
      ...this.telemetry
    };
  }

  async flushTelemetry() {
    if (this.poolSession) return this.poolSession.flushTelemetry();
    return 0;
  }

  _resolveBreaker(u, isAuth) {
    const resolvedDefault = resolvePinterestCircuitBreaker(u, { isAuth });
    if (resolvedDefault === globalPidgetsCircuitBreaker) return this.pidgetsBreaker;
    if (resolvedDefault === globalTrendsCircuitBreaker) return this.trendsBreaker;
    if (resolvedDefault === globalPinterestApiCircuitBreaker) return this.apiBreaker;
    if (resolvedDefault === globalPinterestAuthCircuitBreaker) return this.authDiscoveryBreaker;
    return this.discoveryBreaker;
  }

  async _execGuestFallback(u, options) {
    const guestRes = await pinterestRequestJson(u, {
      ...options,
      zone: 'ZERO_COOKIE',
      cookie: '',
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      circuitBreaker: this._resolveBreaker(u, false),
      aimdController: this.aimdController,
      dispatcher: this.dispatcher,
      fetchImpl: this._explicitFetchImpl,
      authHooks: null,
      authState: null
    });
    this.telemetry.zeroCookieZoneRequests++;
    if (guestRes.ok) this.telemetry.guestRetriesSucceeded++;
    return { ...guestRes, fallbackFromAuth: true, usedGuestFallback: true };
  }

  async requestJson(url, options = {}) {
    const u = String(url || '');
    const rule = STRICT_ZERO_COOKIE_URL_PATTERNS.some((re) => re.test(u))
      ? ENDPOINT_BOUNDARY_RULES.ssr_page_zero_cookie
      : resolveUrlCookieZone(u, options.endpointKey || '');
    const isZeroCookieOverride = String(options.zone || '').trim().toUpperCase() === 'ZERO_COOKIE';

    const effectiveAllowGuest = options.allowGuestRetry !== undefined ? Boolean(options.allowGuestRetry) : Boolean(rule.allowGuestRetry);
    if (!isZeroCookieOverride && rule.zone === COOKIE_ZONES.AUTH_SESSION && this._isAuthSlotAtBudget()) {
      return await this._handleAuthBudgetExhausted(u, options, effectiveAllowGuest);
    }

    if (!isZeroCookieOverride && rule.zone === COOKIE_ZONES.AUTH_SESSION && this.poolSession && !this.canUseAuthSession) {
      if (typeof this.poolSession.syncFromDb === 'function') await this.poolSession.syncFromDb({ force: false });
      else if (typeof this.poolSession.refreshPoolHealth === 'function') await this.poolSession.refreshPoolHealth();
    }

    const isAuth = Boolean(!isZeroCookieOverride && rule.zone === COOKIE_ZONES.AUTH_SESSION && this.canUseAuthSession);

    if (isAuth && this.poolSession) {
      if (this._isAuthSlotAtBudget()) return await this._handleAuthBudgetExhausted(u, options, effectiveAllowGuest);
      const authBreaker = this._resolveBreaker(u, true);
      const poolCircuitBreaker = authBreaker === globalPinterestAuthCircuitBreaker ? undefined : authBreaker;
      let reserved = true;
      this._inflightAuthRequests++;
      const releaseReserve = () => { if (reserved) { reserved = false; this._inflightAuthRequests = Math.max(0, this._inflightAuthRequests - 1); } };
      let failoverOut;
      try {
        failoverOut = await this.poolSession.runWithCookieFailover(async (sel) => {
          if (!reserved) {
            if (this._isAuthSlotAtBudget()) return { failover: false, budgetExhausted: true, res: null };
            reserved = true;
            this._inflightAuthRequests++;
          }
          if (sel?.cookieId != null) this.cookieId = sel.cookieId;
          if (sel?.cookieSource) this.cookieSource = sel.cookieSource;
          let res;
          try {
            res = await pinterestRequestJson(u, {
              ...options, allowGuestRetry: false, cookie: normalizePinterestCookie(sel.formattedCookie || sel.cookie, { authFlag: 1 }),
              timeoutMs: options.timeoutMs ?? this.timeoutMs, circuitBreaker: poolCircuitBreaker,
              aimdController: this.aimdController, dispatcher: this.dispatcher, fetchImpl: this._explicitFetchImpl,
              authHooks: sel.authHooks, authState: null
            });
          } catch (err) {
            if (err instanceof AuthCookieUnavailableError || err?.code === 'AUTH_COOKIE_UNAVAILABLE') {
              this.telemetry.cookieFailovers++;
              return { failover: true, localAuthBlocked: true, status: err.status || 429, reason: err.reason || 'AUTH_COOKIE_UNAVAILABLE', res: null };
            }
            if ((err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') && (err.host === globalPinterestAuthCircuitBreaker.host || !err.host || poolCircuitBreaker === undefined)) {
              this.telemetry.cookieFailovers++;
              return { failover: true, circuitBreakerOpen: true, authBreakerOpen: true, err, res: null };
            }
            throw err;
          }

          if (res?.usedAuthCookie) { releaseReserve(); this.telemetry.authZoneRequests++; }
          if (res.skippedAuthOnly && !res.usedAuthCookie) {
            this.telemetry.cookieFailovers++;
            return { failover: true, localAuthBlocked: true, status: res.status || 429, reason: res.error || 'AUTH_COOKIE_UNAVAILABLE', res };
          }
          if (res.status === 401) { this.telemetry.http401Fallbacks++; this.telemetry.cookieFailovers++; return { failover: true, res }; }
          if (res.status === 412) {
            this.telemetry.http412Fallbacks++;
            if (sel.slot?.expired || sel.slot?.isEnabled === false || sel.slot?.degraded) { this.telemetry.cookieFailovers++; return { failover: true, res }; }
            return { failover: false, transient412: true, res };
          }
          // Decouple plain HTTP 403 (without rate-limit or Retry-After headers) from cookie cooldown & failover.
          const hasRetryAfter = res.retryAfter !== null && res.retryAfter !== undefined && String(res.retryAfter).trim() !== '';
          const isRateLimited403 = res.status === 403 && (res.rateLimited === true || hasRetryAfter);
          const isExempt403 = res.status === 403 && !isRateLimited403 && isBreakerExemptResponse(u, 403, 'AUTH_COOKIE');
          const isRateLimitedRes = res.status === 429 || res.rateLimited === true || isRateLimited403;
          const cooldownTriggered = Boolean(sel.authHooks?.checkLocalSlotReady?.()?.cooling || Number(sel.slot?.cooldownUntilMs || 0) > Date.now());
          if (!isExempt403 && isRateLimitedRes && (cooldownTriggered || this.poolSession.size > 1)) {
            this.telemetry.cookieFailovers++;
            return { failover: true, res };
          }
          return { failover: false, res };
        }, { allowSleepWhenAllCooling: options.allowSleepWhenAllCooling ?? true, signal: options.signal ?? null });
      } finally {
        releaseReserve();
      }

      if (options.signal?.aborted || failoverOut.aborted || failoverOut.reason === 'aborted') {
        throw options.signal?.reason || new DOMException('The operation was aborted.', 'AbortError');
      }

      if (failoverOut.ok) {
        const inner = failoverOut.result;
        if (inner?.budgetExhausted) return await this._handleAuthBudgetExhausted(u, options, effectiveAllowGuest);
        if (inner?.authBreakerOpen || (inner?.transient412 && effectiveAllowGuest)) {
          return await this._execGuestFallback(u, options);
        }
        const res = inner?.res;
        if (res?.skippedAuthOnly) this.telemetry.skippedAuthOnlyEndpoints++;
        if (!res?.usedAuthCookie) this.telemetry.zeroCookieZoneRequests++;
        return res;
      }

      if (failoverOut.degradedToGuest) this._lastDegradedReason = failoverOut.reason || 'cookie_unhealthy';
      if (effectiveAllowGuest) return await this._execGuestFallback(u, options);
      const lastWireRes = failoverOut.lastResult && !failoverOut.lastResult.localAuthBlocked ? failoverOut.lastResult.res : null;
      if (lastWireRes?.status === 401) {
        return this.poolSession.size > 1 ? { ...lastWireRes, skippedAuthOnly: true } : lastWireRes;
      }
      this.telemetry.skippedAuthOnlyEndpoints++;
      return {
        ok: false, status: failoverOut.status || 412, zone: COOKIE_ZONES.AUTH_SESSION, usedAuthCookie: false, skippedAuthOnly: true,
        authRequiredFallback: true, authRequired: !failoverOut.allCooling && !failoverOut.circuitBreakerOpen,
        breakerRecorded: Boolean(failoverOut.circuitBreakerOpen), retryAfter: null, data: null, error: failoverOut.reason || 'AUTH_POOL_EXHAUSTED'
      };
    }

    const res = await pinterestRequestJson(u, {
      ...options,
      cookie: '',
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      circuitBreaker: this._resolveBreaker(u, false),
      aimdController: this.aimdController,
      dispatcher: this.dispatcher,
      fetchImpl: this._explicitFetchImpl,
      authHooks: null,
      authState: null
    });
    if (res.skippedAuthOnly) this.telemetry.skippedAuthOnlyEndpoints++;
    if (res.usedAuthCookie) this.telemetry.authZoneRequests++;
    else this.telemetry.zeroCookieZoneRequests++;
    if (res.fallbackFromAuth && res.ok) this.telemetry.guestRetriesSucceeded++;
    if (res.status === 401) this.telemetry.http401Fallbacks++;
    else if (res.status === 412) this.telemetry.http412Fallbacks++;
    return res;
  }
}
