/**
 * Host-Isolated Pinterest HTTP Circuit-Breaker Guard Primitives
 * (`src/http/circuit-breaker-guard.mjs`)
 *
 * Extracted from `src/http/security-and-response.mjs` so L1 HTTP modules stay
 * cohesive (< 450 LOC) and every host (`www`, `www_auth`, `pidgets`, `trends`, `api`)
 * uses its own isolated circuit breaker without cross-host blackout propagation.
 */

import {
  CircuitBreakerOpenError,
  getPinterestCircuitBreaker,
  resetAllPinterestCircuitBreakers
} from '../lib/circuit-breaker.mjs';

export function isCircuitBreakerOpenError(err) {
  return Boolean(
    err && (
      err instanceof CircuitBreakerOpenError ||
      err.code === 'CIRCUIT_BREAKER_OPEN' ||
      err.name === 'CircuitBreakerOpenError'
    )
  );
}

export async function checkPinterestCircuitBreaker(_env, host = 'www') {
  const breaker = getPinterestCircuitBreaker(host);
  const remainingMs = breaker.getRemainingCooldownMs();
  if (breaker.state === 'OPEN' && remainingMs > 0) {
    const snap = breaker.getState();
    return {
      active: true,
      host: breaker.host,
      remaining_seconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      reason: snap.lastTripReason || 'HTTP 429/403 Rate Limit',
      triggered_at: snap.openedAt || Date.now()
    };
  }
  return null;
}

export async function tripPinterestCircuitBreaker(
  _env,
  reason = 'HTTP 429/403 Rate Limit',
  cooldownSeconds = 300,
  host = 'www'
) {
  const breaker = getPinterestCircuitBreaker(host);
  const secs = Number(cooldownSeconds);
  const cooldownMs = Number.isFinite(secs) && secs > 0
    ? Math.min(breaker.maxCooldownMs, secs * 1000)
    : breaker.maxCooldownMs;
  breaker.trip(reason, cooldownMs);
}

export function resetPinterestCircuitBreakerForTest(host = null) {
  if (host) {
    getPinterestCircuitBreaker(host).reset();
    return;
  }
  resetAllPinterestCircuitBreakers();
}

export function buildCircuitBreakerErrorPayload(cb) {
  const remaining = Math.max(1, Number(cb?.remaining_seconds) || 60);
  return {
    remaining,
    body: {
      success: false,
      error: 'PINTEREST_RATE_LIMITED',
      message: `Pinterest rate-limit circuit breaker is active. Operations cooling down for ${remaining}s.`,
      retry_after: remaining,
      reason: cb?.reason || 'HTTP 429/403 Rate Limit',
      ...(cb?.host ? { host: cb.host } : {})
    },
    headers: {
      'Retry-After': String(remaining),
      'X-Circuit-Breaker': 'OPEN'
    }
  };
}
