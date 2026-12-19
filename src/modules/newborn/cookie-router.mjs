/**
 * src/modules/newborn/cookie-router.mjs — Thin L3 Cookie Router (< 70 LOC)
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
  globalPinterestAuthCircuitBreaker,
  resolvePinterestCircuitBreaker
} from '../../core/pinterest/circuit-breaker-hosts.mjs';
import {
  globalPinterestCircuitBreaker, globalPidgetsCircuitBreaker, globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker, globalPinterestAimdController, pinterestRequestJson
} from '../../core/pinterest/index.mjs';
import { createWorkspacePinterestAuthHooks } from '../workspaces/auth-session-guard.mjs';

export class NewbornCookieRouter {
  constructor(options = {}) {
    this.authCookieHeader = normalizePinterestCookie(typeof options.rawCookie === 'string' ? options.rawCookie.trim() : '', { authFlag: 1 });
    this.hasInitialAuthCookie = Boolean(this.authCookieHeader && this.authCookieHeader.includes('_auth=1'));
    this.sql = typeof options.sql === 'function' ? options.sql : null;
    this.workspaceId = parseStrictPositiveInt(options.workspaceId);
    this.cookieSource = typeof options.cookieSource === 'string' ? options.cookieSource.trim() : '';
    const hasCustomDiscovery = options.discoveryBreaker !== undefined || options.circuitBreaker !== undefined;
    this.discoveryBreaker = options.discoveryBreaker !== undefined ? options.discoveryBreaker : (options.circuitBreaker !== undefined ? options.circuitBreaker : globalPinterestCircuitBreaker);
    this.authDiscoveryBreaker = options.authDiscoveryBreaker !== undefined ? options.authDiscoveryBreaker : (hasCustomDiscovery ? this.discoveryBreaker : globalPinterestAuthCircuitBreaker);
    this.pidgetsBreaker = options.pidgetsBreaker !== undefined ? options.pidgetsBreaker : globalPidgetsCircuitBreaker;
    this.trendsBreaker = options.trendsBreaker !== undefined ? options.trendsBreaker : globalTrendsCircuitBreaker;
    this.apiBreaker = options.apiBreaker !== undefined ? options.apiBreaker : globalPinterestApiCircuitBreaker;
    this.circuitBreaker = this.discoveryBreaker;
    this.dispatcher = options.dispatcher !== undefined ? options.dispatcher : undefined;
    this._explicitFetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : undefined;
    this.aimdController = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
    this._authState = { degraded: false, degradedReason: null, consecutive412Count: 0, expiredPersisted: false, validatedPersisted: false, cooldownUntilMs: 0, guardCheckedAt: 0 };
    this._authHooks = createWorkspacePinterestAuthHooks({ sql: this.sql, workspaceId: this.workspaceId, cookieSource: this.cookieSource, authState: this._authState, checkSharedGuard: true });
    this.telemetry = { authZoneRequests: 0, zeroCookieZoneRequests: 0, http412Fallbacks: 0, http401Fallbacks: 0, guestRetriesSucceeded: 0, skippedAuthOnlyEndpoints: 0 };
  }
  get canUseAuthSession() { return this.hasInitialAuthCookie && !this._authState.degraded; }
  get effectiveMode() { return !this.hasInitialAuthCookie ? 'guest_only' : (this._authState.degraded ? 'guest_fallback_412' : 'auth_two_zone'); }
  getRedactedTelemetry() { return { mode: this.effectiveMode, has_auth_cookie: this.hasInitialAuthCookie, auth_degraded: this._authState.degraded, degraded_reason: this._authState.degradedReason, ...this.telemetry }; }
  async flushTelemetry() { return this._authHooks.flushTelemetry(); }
  async requestJson(url, options = {}) {
    const u = String(url || '');
    const rule = STRICT_ZERO_COOKIE_URL_PATTERNS.some((re) => re.test(u)) ? ENDPOINT_BOUNDARY_RULES.ssr_page_zero_cookie : resolveUrlCookieZone(u, options.endpointKey || '');
    const isZeroCookieOverride = String(options.zone || '').trim().toUpperCase() === 'ZERO_COOKIE';
    const isAuth = Boolean(!isZeroCookieOverride && rule.zone === COOKIE_ZONES.AUTH_SESSION && this.canUseAuthSession);
    const resolvedDefault = resolvePinterestCircuitBreaker(u, { isAuth });
    const breaker = resolvedDefault === globalPidgetsCircuitBreaker ? this.pidgetsBreaker
      : (resolvedDefault === globalTrendsCircuitBreaker ? this.trendsBreaker
        : (resolvedDefault === globalPinterestApiCircuitBreaker ? this.apiBreaker
          : (resolvedDefault === globalPinterestAuthCircuitBreaker ? this.authDiscoveryBreaker : this.discoveryBreaker)));
    const res = await pinterestRequestJson(u, { ...options, cookie: this.authCookieHeader, timeoutMs: options.timeoutMs ?? this.timeoutMs, circuitBreaker: breaker, aimdController: this.aimdController, dispatcher: this.dispatcher, fetchImpl: this._explicitFetchImpl, authHooks: this._authHooks, authState: this._authState });
    if (res.skippedAuthOnly) this.telemetry.skippedAuthOnlyEndpoints++;
    if (res.usedAuthCookie) this.telemetry.authZoneRequests++; else this.telemetry.zeroCookieZoneRequests++;
    if (res.fallbackFromAuth && res.ok) this.telemetry.guestRetriesSucceeded++;
    if (res.status === 401) this.telemetry.http401Fallbacks++; else if (res.status === 412) this.telemetry.http412Fallbacks++;
    return res;
  }
}
