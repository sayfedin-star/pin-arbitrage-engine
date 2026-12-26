/**
 * src/core/pinterest/circuit-breaker-hosts.mjs
 *
 * Layer-2 Pure Per-Host Circuit Breaker Routing, 403 Breaker Exemptions
 * (`widgets` & `trends/term_images`), and Timeout Classification (`< 150 LOC`,
 * `0` SQL or `src/modules/` imports).
 */

import {
  CircuitBreakerOpenError,
  createPinterestAuthCircuitBreaker,
  getPinterestCircuitBreaker,
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
} from '../../lib/circuit-breaker.mjs';
import {
  PINTEREST_HOSTS,
  isPidgetsHostAlias,
  resolveCanonicalPinterestHost,
  resolvePinterestBreakerHostKey
} from '../../lib/pinterest-hosts.mjs';

export {
  CircuitBreakerOpenError,
  createPinterestAuthCircuitBreaker,
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
};

export class AuthCookieUnavailableError extends Error {
  constructor(message = 'Auth cookie slot unavailable locally', {
    status = 429, reason = 'AUTH_COOLDOWN_ACTIVE', cookieId = null, retryAfterSec = null
  } = {}) {
    super(message);
    this.name = 'AuthCookieUnavailableError';
    this.code = 'AUTH_COOKIE_UNAVAILABLE';
    this.status = Number(status) || 429;
    this.httpStatus = this.status;
    this.reason = String(reason || (this.status === 429 ? 'AUTH_COOLDOWN_ACTIVE' : 'AUTH_SESSION_EXPIRED_412'));
    this.cookieId = cookieId ?? null;
    const parsedSec = Number(retryAfterSec);
    this.retryAfterSec = Number.isFinite(parsedSec) && parsedSec > 0 ? Math.max(1, Math.ceil(parsedSec)) : null;
    this._authCooldownRecorded = true;
  }
}

export function checkLocalAuthSlotBlock(authHooks = null, authState = null) {
  if (typeof authHooks?.checkLocalSlotReady === 'function') {
    const res = authHooks.checkLocalSlotReady();
    if (res?.blocked) return res;
  } else {
    const hs = typeof authHooks?.getState === 'function' ? authHooks.getState() : null;
    const now = Date.now();
    for (const st of [hs, authState]) {
      if (!st || typeof st !== 'object') continue;
      if (st.isEnabled === false) {
        return { blocked: true, status: 412, reason: st.expiredReason || st.degradedReason || 'COOKIE_DISABLED', disabled: true, cookieId: st.cookieId ?? null };
      }
      if (st.expired || st.degraded) {
        return { blocked: true, status: 412, reason: st.degradedReason || st.expiredReason || 'AUTH_SESSION_EXPIRED_412', expired: Boolean(st.expired), cookieId: st.cookieId ?? null };
      }
      const cdMs = Number(st.cooldownUntilMs || 0);
      if (cdMs > now) {
        return {
          blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE',
          retryAfterSec: Math.max(1, Math.ceil((cdMs - now) / 1000)), cookieId: st.cookieId ?? null
        };
      }
    }
  }
  return null;
}

function isTrendsTermImagesUrl(url) {
  try {
    const parsed = new URL(String(url || ''));
    return resolveCanonicalPinterestHost(parsed.hostname) === PINTEREST_HOSTS.TRENDS && /\/+term_images(?:\/|$)/i.test(parsed.pathname);
  } catch (_) {
    return /^https?:\/\/trends\.pinterest\.com\/+term_images(?:\/|\?|#|$)/i.test(String(url || ''));
  }
}

function isPidgetsWidgetHostUrl(url) {
  return isPidgetsHostAlias(String(url || ''));
}

export function isBreakerExemptResponse(url, status, zone = 'ZERO_COOKIE') {
  const code = Number(status || 0);
  if (zone === 'AUTH_COOKIE' && (code === 401 || code === 412)) return true;
  if (code === 403 && isTrendsTermImagesUrl(url)) return true;
  if (code === 403 && isPidgetsWidgetHostUrl(url)) return true;
  return false;
}

export function isTimeoutError(err) {
  return Boolean(
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    err?.code === 'ETIMEDOUT' ||
    err?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    String(err?.message || '').toLowerCase().includes('timeout')
  );
}

/**
 * Routes any Pinterest URL to its isolated per-host CircuitBreaker singleton
 * (`www`, `www_auth`, `pidgets`, `trends`, `api`).
 */
export function resolvePinterestCircuitBreaker(url, { isAuth = false } = {}) {
  return getPinterestCircuitBreaker(resolvePinterestBreakerHostKey(String(url || ''), { isAuth }));
}

/**
 * Non-mutating pre-wire gate: returns true when `breaker` is OPEN within cooldown
 * OR HALF_OPEN with an unexpired probe already in flight (minimal-spy-breaker safe).
 */
export function isBreakerBlockedPreWire(breaker) {
  if (!breaker) return false;
  if (breaker.isOpen?.()) return true;
  if (typeof breaker.isHalfOpenProbeInFlight === 'function') return breaker.isHalfOpenProbeInFlight();
  return Boolean(
    breaker.state === 'HALF_OPEN' &&
    breaker.probeInFlight === true &&
    (Date.now() - Number(breaker.probeStartedAt || 0)) < (Number(breaker.probeTimeoutMs) || 60_000)
  );
}

/** Builds a `CircuitBreakerOpenError` enriched with remaining cooldown & trip classification. */
export function buildBreakerOpenError(breaker) {
  const remMs = Number(breaker?.getRemainingCooldownMs?.() ?? 0);
  const retryAfterSeconds = remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : null;
  const snap = typeof breaker?.getState === 'function' ? breaker.getState() : null;
  const reason = snap?.lastTripReason ?? breaker?.lastTripReason ?? null;
  const status = snap?.lastTripStatus ?? breaker?.lastTripStatus ?? null;
  const isRateLimited = typeof snap?.lastTripIsRateLimit === 'boolean'
    ? snap.lastTripIsRateLimit
    : (typeof breaker?.lastTripIsRateLimit === 'boolean' ? breaker.lastTripIsRateLimit : null);
  return new CircuitBreakerOpenError(undefined, {
    host: breaker?.host ?? null,
    ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
    ...(reason !== null ? { reason } : {}),
    ...(status !== null ? { status } : {}),
    ...(isRateLimited !== null ? { isRateLimited } : {})
  });
}
