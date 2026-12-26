/**
 * src/modules/newborn/cookie-router.mjs
 *
 * Layer-3 Two-Zone Pinterest Cookie Router with Multi-Cookie Pool Failover (`<= 210 NL`).
 * Supports:
 * - Shard-scoped `createShardCookiePoolSession` (`poolSession` or `cookies` + `shardIndex`)
 *   with instant in-memory failover on HTTP 401 / 3x412 / 429 and per-cookie telemetry flush.
 * - Single-cookie fallback (`rawCookie` + `cookieId`/`cookieSource`) for direct overrides/tests.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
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
import {
  createWorkspacePinterestAuthHooks,
  createShardCookiePoolSession
} from '../workspaces/auth-session-guard.mjs';
import { initCookieSlotState } from '../workspaces/cookie-state-machine.mjs';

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

    let poolSession = options.poolSession && typeof options.poolSession.runWithCookieFailover === 'function'
      ? options.poolSession
      : null;
    if (!poolSession && Array.isArray(options.cookies) && options.cookies.length > 0) {
      poolSession = createShardCookiePoolSession({
        sql: this.sql,
        workspaceId: this.workspaceId,
        cookies: options.cookies,
        shardIndex: this.shardIndex,
        ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {}),
        ...(options.guardTtlMs !== undefined ? { guardTtlMs: options.guardTtlMs } : {}),
        ...(typeof options.sleepImpl === 'function' ? { sleepImpl: options.sleepImpl } : {}),
        ...(typeof options.nowFn === 'function' ? { nowFn: options.nowFn } : {}),
        ...(typeof options.randomFn === 'function' ? { randomFn: options.randomFn } : {})
      });
    }
    this.poolSession = poolSession && poolSession.size > 0 ? poolSession : null;
    this._poolAllExpired = false;

    const rawSingle = typeof options.rawCookie === 'string' ? options.rawCookie.trim() : '';
    this.authCookieHeader = normalizePinterestCookie(rawSingle, { authFlag: 1 });
    this.cookieId = resolvePoolCookieId(options.cookieId, options.cookieSource || '');
    this.cookieSource = typeof options.cookieSource === 'string' && options.cookieSource.trim()
      ? options.cookieSource.trim()
      : (this.workspaceId && this.cookieId ? buildPoolCookieSource(this.workspaceId, this.cookieId) : '');
    this.hasInitialAuthCookie = Boolean(
      this.poolSession
        ? this.poolSession.size > 0
        : (this.authCookieHeader && this.authCookieHeader.includes('_auth=1'))
    );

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

    const initialHealth = options.cookieHealth ?? options.cookie_health ?? null;
    const initialCheckedAt = options.cookieCheckedAt !== undefined ? options.cookieCheckedAt : options.cookie_checked_at;
    const initialCooldownMs = options.cooldownUntilMs !== undefined ? options.cooldownUntilMs : options.authCooldownUntilMs;
    this._authState = initCookieSlotState({}, {
      cookieId: this.cookieId,
      ...(initialHealth != null ? { health: initialHealth } : {}),
      ...(initialCheckedAt !== undefined ? { cookieCheckedAt: initialCheckedAt } : {}),
      ...(initialCooldownMs !== undefined ? { cooldownUntilMs: initialCooldownMs } : {}),
      ...(typeof options.nowFn === 'function' ? { nowMs: options.nowFn() } : {})
    });
    this._authHooks = this.poolSession
      ? this.poolSession.getPrimaryAuthHooks()
      : createWorkspacePinterestAuthHooks({
          sql: this.sql,
          workspaceId: this.workspaceId,
          cookieId: this.cookieId,
          cookieSource: this.cookieSource,
          ...(initialHealth != null ? { cookieHealth: initialHealth } : {}),
          ...(initialCheckedAt !== undefined ? { cookieCheckedAt: initialCheckedAt } : {}),
          authState: this._authState,
          checkSharedGuard: true,
          ...(options.guardTtlMs !== undefined ? { guardTtlMs: options.guardTtlMs } : {}),
          ...(typeof options.nowFn === 'function' ? { nowFn: options.nowFn } : {})
        });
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

  _syncPoolRecoveryState() {
    if (this.poolSession && this._poolAllExpired && this.poolSession.hasEligibleSlot?.()) {
      this._poolAllExpired = false;
      this._authState.degraded = false;
      this._authState.degradedReason = null;
    }
  }

  get canUseAuthSession() {
    if (this.poolSession) {
      this._syncPoolRecoveryState();
      return this.poolSession.size > 0 && !this._poolAllExpired;
    }
    return this.hasInitialAuthCookie && !this._authState.degraded;
  }

  get effectiveMode() {
    if (!this.hasInitialAuthCookie) return 'guest_only';
    return !this.canUseAuthSession ? 'guest_fallback_412' : 'auth_two_zone';
  }

  getRedactedTelemetry() {
    return {
      mode: this.effectiveMode,
      has_auth_cookie: this.hasInitialAuthCookie,
      pool_size: this.poolSession ? this.poolSession.size : (this.hasInitialAuthCookie ? 1 : 0),
      auth_degraded: !this.canUseAuthSession && this.hasInitialAuthCookie,
      degraded_reason: this._authState.degradedReason,
      ...this.telemetry
    };
  }

  async flushTelemetry() {
    if (this.poolSession) return this.poolSession.flushTelemetry();
    return this._authHooks?.flushTelemetry?.() ?? 0;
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
    if (!isZeroCookieOverride && rule.zone === COOKIE_ZONES.AUTH_SESSION) {
      if (this.poolSession && this._poolAllExpired) {
        await this.poolSession.refreshPoolHealth();
        this._syncPoolRecoveryState();
      } else if (!this.poolSession && this.hasInitialAuthCookie && this._authState.degraded && this._authHooks?.beforeAuthRequest) {
        await this._authHooks.beforeAuthRequest();
      }
    }
    const isAuth = Boolean(!isZeroCookieOverride && rule.zone === COOKIE_ZONES.AUTH_SESSION && this.canUseAuthSession);

    if (isAuth && this.poolSession) {
      const effectiveAllowGuestRetry = options.allowGuestRetry !== undefined
        ? Boolean(options.allowGuestRetry)
        : Boolean(rule.allowGuestRetry);
      const authBreaker = this._resolveBreaker(u, true);
      const poolCircuitBreaker = authBreaker === globalPinterestAuthCircuitBreaker ? undefined : authBreaker;

      const failoverOut = await this.poolSession.runWithCookieFailover(async (sel) => {
        if (sel?.cookieId != null) this.cookieId = sel.cookieId;
        if (sel?.cookieSource) this.cookieSource = sel.cookieSource;
        let res;
        try {
          res = await pinterestRequestJson(u, {
            ...options,
            allowGuestRetry: false,
            cookie: normalizePinterestCookie(sel.formattedCookie || sel.cookie, { authFlag: 1 }),
            timeoutMs: options.timeoutMs ?? this.timeoutMs,
            circuitBreaker: poolCircuitBreaker,
            aimdController: this.aimdController,
            dispatcher: this.dispatcher,
            fetchImpl: this._explicitFetchImpl,
            authHooks: sel.authHooks,
            authState: null
          });
        } catch (err) {
          if (err instanceof AuthCookieUnavailableError || err?.code === 'AUTH_COOKIE_UNAVAILABLE') {
            this.telemetry.cookieFailovers++;
            return {
              failover: true,
              localAuthBlocked: true,
              status: err.status || 429,
              reason: err.reason || 'AUTH_COOKIE_UNAVAILABLE',
              res: null
            };
          }
          if (
            (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') &&
            (err.host === globalPinterestAuthCircuitBreaker.host || !err.host || poolCircuitBreaker === undefined)
          ) {
            this.telemetry.cookieFailovers++;
            return { failover: true, circuitBreakerOpen: true, authBreakerOpen: true, err, res: null };
          }
          throw err;
        }

        if (res.skippedAuthOnly && !res.usedAuthCookie) {
          this.telemetry.cookieFailovers++;
          return {
            failover: true,
            localAuthBlocked: true,
            status: res.status || 429,
            reason: res.error || 'AUTH_COOKIE_UNAVAILABLE',
            res
          };
        }
        if (res.status === 401) {
          this.telemetry.http401Fallbacks++;
          this.telemetry.cookieFailovers++;
          return { failover: true, res };
        }
        if (res.status === 412) {
          this.telemetry.http412Fallbacks++;
          if (sel.slot?.expired || sel.slot?.isEnabled === false || sel.slot?.degraded) {
            this.telemetry.cookieFailovers++;
            return { failover: true, res };
          }
          return { failover: false, transient412: true, res };
        }
        const isExempt403 = res.status === 403 && res.rateLimited !== true && isBreakerExemptResponse(u, 403, 'AUTH_COOKIE');
        const isRateLimitedRes = res.status === 429 || res.rateLimited === true;
        const cooldownTriggered = Boolean(sel.authHooks?.checkLocalSlotReady?.()?.cooling || Number(sel.slot?.cooldownUntilMs || 0) > Date.now());
        if (!isExempt403 && (isRateLimitedRes || res.status === 403) && (cooldownTriggered || this.poolSession.size > 1)) {
          this.telemetry.cookieFailovers++;
          return { failover: true, res };
        }
        return { failover: false, res };
      }, {
        allowSleepWhenAllCooling: options.allowSleepWhenAllCooling ?? true,
        signal: options.signal ?? null
      });

      if (options.signal?.aborted || failoverOut.aborted || failoverOut.reason === 'aborted') {
        throw options.signal?.reason || new DOMException('The operation was aborted.', 'AbortError');
      }

      if (failoverOut.ok) {
        const inner = failoverOut.result;
        if (inner?.authBreakerOpen || (inner?.transient412 && effectiveAllowGuestRetry)) {
          return await this._execGuestFallback(u, options);
        }
        const res = inner?.res;
        if (res?.skippedAuthOnly) this.telemetry.skippedAuthOnlyEndpoints++;
        if (res?.usedAuthCookie) this.telemetry.authZoneRequests++;
        else this.telemetry.zeroCookieZoneRequests++;
        return res;
      }

      if (failoverOut.degradedToGuest) {
        this._poolAllExpired = true;
        this._authState.degraded = true;
        this._authState.degradedReason = failoverOut.reason || 'cookie_unhealthy';
      }
      if (effectiveAllowGuestRetry) {
        return await this._execGuestFallback(u, options);
      }
      this.telemetry.skippedAuthOnlyEndpoints++;
      return {
        ok: false,
        status: failoverOut.status || 412,
        zone: COOKIE_ZONES.AUTH_SESSION,
        usedAuthCookie: false,
        skippedAuthOnly: true,
        authRequiredFallback: true,
        authRequired: !failoverOut.allCooling && !failoverOut.circuitBreakerOpen,
        breakerRecorded: Boolean(failoverOut.circuitBreakerOpen),
        retryAfter: null,
        data: null,
        error: failoverOut.reason || 'AUTH_POOL_EXHAUSTED'
      };
    }

    const breaker = this._resolveBreaker(u, isAuth);
    const res = await pinterestRequestJson(u, {
      ...options,
      cookie: isAuth ? this.authCookieHeader : '',
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      circuitBreaker: breaker,
      aimdController: this.aimdController,
      dispatcher: this.dispatcher,
      fetchImpl: this._explicitFetchImpl,
      authHooks: isAuth ? this._authHooks : null,
      authState: isAuth ? this._authState : null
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
