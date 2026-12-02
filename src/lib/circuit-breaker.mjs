/**
 * Pinterest HTTP Rate-Limit Circuit Breaker Primitives (src/lib/circuit-breaker.mjs)
 *
 * Layer-0 module (zero imports).
 * Shared singleton circuit breakers used by both the Pinterest core client and HTTP middleware
 * without introducing inverted `http -> core/pinterest` dependencies.
 */

export class PinterestCircuitBreaker {
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold || 5;
    this.resetTimeoutMs = options.resetTimeoutMs || 30000; // 30s cooldown
    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.state = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
    this.probeInFlight = false;
    this.consecutiveFailures = 0;
    this.lastFailureTime = null;
    this.lastSuccessTime = null;
    this.openedAt = null;
    this.totalTrips = 0;
  }

  _getEffectiveTimeoutMs() {
    return (Number.isFinite(this.activeCooldownMs) && this.activeCooldownMs > 0)
      ? this.activeCooldownMs
      : this.resetTimeoutMs;
  }

  trip(reason = 'HTTP 429/403 Rate Limit', cooldownMs = null) {
    const now = Date.now();
    this.state = 'OPEN';
    this.probeInFlight = false;
    this.openedAt = now;
    this.lastFailureTime = now;
    this.activeCooldownMs = (Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) > 0)
      ? Number(cooldownMs)
      : this.resetTimeoutMs;
    this.lastTripReason = String(reason || 'HTTP 429/403 Rate Limit');
    this.totalTrips += 1;
  }

  canExecute() {
    const now = Date.now();
    if (this.state === 'OPEN') {
      if (now - this.openedAt >= this._getEffectiveTimeoutMs()) {
        this.state = 'HALF_OPEN';
        this.probeInFlight = true;
        return true;
      }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      if (this.probeInFlight) {
        return false;
      }
      this.probeInFlight = true;
      return true;
    }
    return true;
  }

  releaseProbe() {
    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
    }
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.lastSuccessTime = Date.now();
  }

  recordFailure(status, error = null) {
    this.lastFailureTime = Date.now();
    const numericStatus = Number(status) || 0;
    const isRateLimitOrForbidden = numericStatus === 429 || numericStatus === 403;
    const isServerOutage = numericStatus >= 500 && numericStatus <= 599;
    const isNetworkAbort = error?.name === 'TimeoutError' || error?.code === 'UND_ERR_CONNECT_TIMEOUT';

    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
      if (isRateLimitOrForbidden || isServerOutage || isNetworkAbort || error) {
        this.consecutiveFailures += 1;
        this.state = 'OPEN';
        this.openedAt = Date.now();
        this.activeCooldownMs = this.resetTimeoutMs;
        this.lastTripReason = numericStatus ? `HTTP ${numericStatus}` : (error?.message || 'Network failure');
        this.totalTrips += 1;
        return;
      }
    }

    if (isRateLimitOrForbidden || isServerOutage || isNetworkAbort) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.state = 'OPEN';
        this.probeInFlight = false;
        this.openedAt = Date.now();
        this.activeCooldownMs = this.resetTimeoutMs;
        this.lastTripReason = numericStatus ? `HTTP ${numericStatus}` : (error?.message || 'Network failure');
        this.totalTrips += 1;
      }
    }
  }

  reset() {
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
  }

  getRemainingCooldownMs() {
    if (this.state !== 'OPEN' || !this.openedAt) return 0;
    return Math.max(0, this._getEffectiveTimeoutMs() - (Date.now() - this.openedAt));
  }

  getState() {
    return {
      state: this.state,
      probeInFlight: this.probeInFlight,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      activeCooldownMs: this._getEffectiveTimeoutMs(),
      lastTripReason: this.lastTripReason,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      totalTrips: this.totalTrips
    };
  }
}

export const globalPinterestCircuitBreaker = new PinterestCircuitBreaker({
  failureThreshold: 5,
  resetTimeoutMs: 30000
});

export const globalPidgetsCircuitBreaker = new PinterestCircuitBreaker({
  failureThreshold: 5,
  resetTimeoutMs: 30000
});
