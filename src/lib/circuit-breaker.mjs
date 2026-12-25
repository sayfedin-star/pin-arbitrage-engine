/**
 * Pinterest HTTP Rate-Limit Circuit Breaker Primitives (src/lib/circuit-breaker.mjs)
 *
 * Layer-0 module (zero imports).
 * Shared circuit breaker class, open error, and www SSOT singleton used by both
 * the Pinterest core client and HTTP middleware without inverted dependencies.
 */

const RETRY_AFTER_MIN_MS = 5_000;
const RETRY_AFTER_MAX_MS = 180_000;
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;

export class CircuitBreakerOpenError extends Error {
  constructor(
    message = 'Circuit breaker is OPEN: Pinterest requests temporarily paused to absorb rate limiting',
    { host = null, retryAfterSeconds = null, remainingSeconds = null } = {}
  ) {
    super(message);
    this.name = 'CircuitBreakerOpenError';
    this.code = 'CIRCUIT_BREAKER_OPEN';
    this.host = host;
    const rawSec = retryAfterSeconds ?? remainingSeconds;
    const parsedSec = Number(rawSec);
    const cleanSec = Number.isFinite(parsedSec) && parsedSec > 0 ? Math.max(1, Math.ceil(parsedSec)) : null;
    this.retryAfterSeconds = cleanSec;
    this.remainingSeconds = cleanSec;
    this.retryAfter = cleanSec;
  }
}

class CircuitBreaker {
  constructor(options = {}) {
    const isDeterministicTest = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    this.name = String(options.name || 'pinterest');
    this.host = String(options.host || 'www');
    this.failureThreshold = Math.max(1, Number(options.failureThreshold) || 5);
    const rawBase = Number(options.baseCooldownMs ?? 30_000);
    this.baseCooldownMs = Number.isFinite(rawBase) && rawBase > 0 ? rawBase : 30_000;
    const rawMax = Number(options.maxCooldownMs ?? Math.max(this.baseCooldownMs * 10, 300_000));
    this.maxCooldownMs = Number.isFinite(rawMax) && rawMax >= this.baseCooldownMs
      ? rawMax
      : Math.max(this.baseCooldownMs, 300_000);
    const rawMaxRetryAfter = Number(options.maxRetryAfterMs ?? RETRY_AFTER_MAX_MS);
    this.maxRetryAfterMs = Number.isFinite(rawMaxRetryAfter) && rawMaxRetryAfter > 0
      ? rawMaxRetryAfter
      : RETRY_AFTER_MAX_MS;
    this.immediateTripOn429 = Boolean(options.immediateTripOn429 === true);
    this.probeTimeoutMs = Math.max(5_000, Number(options.probeTimeoutMs) || 30_000);
    this.jitterRatio = (options.jitterRatio !== undefined && options.jitterRatio !== null)
      ? Math.max(0, Number(options.jitterRatio) || 0)
      : (isDeterministicTest ? 0 : 0.2);
    this.randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;

    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.state = 'CLOSED'; // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this.consecutiveFailures = 0;
    this.consecutiveTrips = 0;
    this.lastFailureTime = null;
    this.lastSuccessTime = null;
    this.openedAt = null;
    this.openUntil = 0;
    this.totalTrips = 0;
  }

  _now() { return Number(this.nowFn()); }

  _getEffectiveTimeoutMs() {
    return (Number.isFinite(this.activeCooldownMs) && this.activeCooldownMs > 0)
      ? this.activeCooldownMs
      : this.baseCooldownMs;
  }

  _getOpenDeadline() {
    return this.openUntil > 0
      ? this.openUntil
      : ((this.openedAt || 0) + this._getEffectiveTimeoutMs());
  }

  _parseRetryAfterMs(retryAfterHeader, ts) {
    if (retryAfterHeader === null || retryAfterHeader === undefined) return null;
    let rawMs = null;

    if (typeof retryAfterHeader === 'number') {
      if (!Number.isFinite(retryAfterHeader) || retryAfterHeader <= 0) return null;
      rawMs = retryAfterHeader * 1000;
    } else if (typeof retryAfterHeader === 'string') {
      const trimmed = retryAfterHeader.trim();
      if (!trimmed) return null;
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const secs = Number(trimmed);
        if (!Number.isFinite(secs) || secs <= 0) return null;
        rawMs = secs * 1000;
      } else {
        const parsedMs = Date.parse(trimmed);
        if (!Number.isFinite(parsedMs)) return null;
        rawMs = parsedMs - ts;
        if (!Number.isFinite(rawMs) || rawMs <= 0) return null;
      }
    } else {
      return null;
    }

    if (!Number.isFinite(rawMs) || rawMs <= 0) return null;
    const capMs = Math.min(this.maxRetryAfterMs, this.maxCooldownMs);
    const minMs = Math.min(RETRY_AFTER_MIN_MS, capMs);
    const clampedMs = Math.min(capMs, Math.max(minMs, Math.round(rawMs)));
    if (this.jitterRatio > 0) {
      const factor = this.immediateTripOn429
        ? (this.randomFn() * this.jitterRatio)
        : ((this.randomFn() * 2 - 1) * this.jitterRatio);
      const jittered = Math.round(clampedMs * (1 + factor));
      return Math.min(this.maxCooldownMs, Math.max(this.immediateTripOn429 ? clampedMs : minMs, jittered));
    }
    return clampedMs;
  }

  trip(reason = 'manual', now = null, retryAfterHeader = null) {
    let ts = this._now();
    let explicitCooldownMs = null;
    let effectiveRetryAfter = retryAfterHeader;

    if (now && typeof now === 'object') {
      if (typeof now.now === 'number' && Number.isFinite(now.now)) {
        ts = now.now;
      }
      if (Number.isFinite(Number(now.cooldownMs)) && Number(now.cooldownMs) > 0) {
        explicitCooldownMs = Number(now.cooldownMs);
      }
      if (effectiveRetryAfter === null || effectiveRetryAfter === undefined) {
        effectiveRetryAfter = now.retryAfterHeader ?? now.retryAfter ?? null;
      }
    } else if (typeof now === 'number' && Number.isFinite(now)) {
      // Distinguish legacy trip(reason, cooldownMs) from trip(reason, nowTimestamp, retryAfterHeader)
      if (arguments.length === 2 && now >= 0 && now < EPOCH_MS_THRESHOLD) {
        if (now > 0) explicitCooldownMs = now;
      } else if (now >= EPOCH_MS_THRESHOLD || arguments.length >= 3) {
        ts = now;
      }
    }

    const baseCooldown = explicitCooldownMs !== null
      ? Math.min(this.maxCooldownMs, explicitCooldownMs)
      : Math.min(this.maxCooldownMs, this.baseCooldownMs * (2 ** Math.min(4, this.consecutiveTrips)));

    const prevOpenUntil = this.state === 'OPEN' ? (this.openUntil || 0) : 0;
    const maxAllowedUntil = ts + this.maxCooldownMs;
    let nextOpenUntil = Math.min(maxAllowedUntil, Math.max(prevOpenUntil, ts + baseCooldown));

    const retryAfterMs = this._parseRetryAfterMs(effectiveRetryAfter, ts);
    if (retryAfterMs !== null) {
      nextOpenUntil = Math.min(maxAllowedUntil, Math.max(nextOpenUntil, ts + retryAfterMs));
    }

    this.state = 'OPEN';
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this.openedAt = ts;
    this.lastFailureTime = ts;
    this.openUntil = nextOpenUntil;
    this.activeCooldownMs = Math.max(0, this.openUntil - ts);
    this.lastTripReason = String(reason || 'HTTP 429/403 Rate Limit');
    this.consecutiveTrips += 1;
    this.totalTrips += 1;
  }

  /**
   * Non-mutating check: returns true iff the breaker is OPEN and still within cooldown.
   */
  isOpen(now = null) {
    if (this.state !== 'OPEN') return false;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    return ts < this._getOpenDeadline();
  }

  canExecute(now = null) {
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    if (this.state === 'OPEN') {
      if (ts >= this._getOpenDeadline()) {
        this.state = 'HALF_OPEN';
        this.probeInFlight = true;
        this.probeStartedAt = ts;
        return true;
      }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      if (this.probeInFlight && (ts - this.probeStartedAt) < this.probeTimeoutMs) {
        return false;
      }
      this.probeInFlight = true;
      this.probeStartedAt = ts;
      return true;
    }
    return true;
  }

  releaseProbe() {
    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
    }
    this.probeStartedAt = 0;
  }

  recordSuccess(now = null) {
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    this.consecutiveFailures = 0;
    this.consecutiveTrips = 0;
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this.openedAt = null;
    this.openUntil = 0;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.lastSuccessTime = ts;
  }

  recordFailure(statusOrReason, now = null, retryAfterHeader = null) {
    let ts = this._now();
    let error = null;
    let effectiveRetryAfter = retryAfterHeader;

    if (now instanceof Error) {
      error = now;
    } else if (now && typeof now === 'object') {
      const hasOptsKey = 'now' in now || 'retryAfterHeader' in now || 'retryAfter' in now || 'error' in now;
      if (hasOptsKey) {
        if (typeof now.now === 'number' && Number.isFinite(now.now)) ts = now.now;
        if (effectiveRetryAfter === null || effectiveRetryAfter === undefined) {
          effectiveRetryAfter = now.retryAfterHeader ?? now.retryAfter ?? null;
        }
        if (now.error) error = now.error;
      } else {
        error = now;
      }
    } else if (typeof now === 'number' && Number.isFinite(now)) {
      ts = now;
    }

    this.lastFailureTime = ts;

    const isNumericStatus = (
      typeof statusOrReason === 'number' ||
      (typeof statusOrReason === 'string' && /^\d+$/.test(statusOrReason.trim()))
    );
    const numericStatus = isNumericStatus ? Number(statusOrReason) : 0;

    const hostLower = String(this.host || '').trim().toLowerCase();
    const isPidgetsHost = hostLower === 'pidgets' || hostLower === 'widgets' || hostLower === 'widgets.pinterest.com';

    // HTTP 401/412/404 are cookie/missing signals, never IP-ban failures;
    // isolated HTTP 403 on the public-widget Pidgets host signals a restricted resource, never a host IP ban.
    if (numericStatus === 401 || numericStatus === 412 || numericStatus === 404 || (numericStatus === 403 && isPidgetsHost)) {
      this.releaseProbe();
      return;
    }

    const isRateLimitOrForbidden = numericStatus === 429 || numericStatus === 403;
    const isServerOutage = numericStatus >= 500 && numericStatus <= 599;
    const isExplicitReason = !isNumericStatus && typeof statusOrReason === 'string' && statusOrReason.trim().length > 0;
    const isNetworkAbort = Boolean(
      error?.name === 'TimeoutError' ||
      error?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
      error?.code === 'ETIMEDOUT' ||
      error?.code === 'ECONNRESET' ||
      error?.code === 'ECONNREFUSED'
    );
    const isCountableFailure = Boolean(
      isRateLimitOrForbidden || isServerOutage || isExplicitReason || isNetworkAbort
    );

    if (this.state === 'OPEN') {
      const retryAfterMs = this._parseRetryAfterMs(effectiveRetryAfter, ts);
      if (retryAfterMs !== null) {
        this.openUntil = Math.min(ts + this.maxCooldownMs, Math.max(this.openUntil || 0, ts + retryAfterMs));
        this.activeCooldownMs = Math.min(
          this.maxCooldownMs,
          Math.max(this.activeCooldownMs || 0, this.openUntil - (this.openedAt || ts))
        );
      }
      return;
    }

    const tripReason = numericStatus
      ? `HTTP ${numericStatus}`
      : (isExplicitReason ? statusOrReason.trim() : (error?.message || 'Network failure'));

    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
      this.probeStartedAt = 0;
      if (isCountableFailure || error) {
        this.consecutiveFailures += 1;
        this.trip(tripReason, ts, effectiveRetryAfter);
      }
      return;
    }

    if (isCountableFailure) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold || (this.immediateTripOn429 && numericStatus === 429)) {
        this.trip(tripReason, ts, effectiveRetryAfter);
      }
    }
  }

  reset() {
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this.consecutiveFailures = 0;
    this.consecutiveTrips = 0;
    this.openedAt = null;
    this.openUntil = 0;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
  }

  getRemainingCooldownMs(now = null) {
    if (this.state !== 'OPEN') return 0;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    if (this.openUntil > 0) {
      return Math.max(0, this.openUntil - ts);
    }
    if (!this.openedAt) return 0;
    return Math.max(0, this._getEffectiveTimeoutMs() - (ts - this.openedAt));
  }

  getState() {
    return {
      name: this.name,
      host: this.host,
      state: this.state,
      probeInFlight: this.probeInFlight,
      probeStartedAt: this.probeStartedAt,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      openUntil: this.openUntil,
      activeCooldownMs: this._getEffectiveTimeoutMs(),
      lastTripReason: this.lastTripReason,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      totalTrips: this.totalTrips
    };
  }
}

export const globalPinterestCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-www',
  host: 'www',
  failureThreshold: 3,
  baseCooldownMs: 30_000,
  maxCooldownMs: 300_000
});

export function createPinterestAuthCircuitBreaker(options = {}) {
  return new CircuitBreaker({ name: 'pinterest-www-auth', host: 'www_auth', failureThreshold: 3, baseCooldownMs: 30_000, maxCooldownMs: 300_000, ...options });
}

export const globalPinterestAuthCircuitBreaker = createPinterestAuthCircuitBreaker();

export const globalPidgetsCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-pidgets',
  host: 'pidgets',
  failureThreshold: 5,
  baseCooldownMs: 15_000,
  maxCooldownMs: 600_000,
  maxRetryAfterMs: 600_000,
  immediateTripOn429: true
});

export const globalTrendsCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-trends',
  host: 'trends',
  failureThreshold: 4,
  baseCooldownMs: 30_000,
  maxCooldownMs: 180_000
});

export const globalPinterestApiCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-api',
  host: 'api',
  failureThreshold: 4,
  baseCooldownMs: 30_000,
  maxCooldownMs: 180_000
});

const BREAKERS_BY_HOST = Object.freeze({
  www: globalPinterestCircuitBreaker,
  www_auth: globalPinterestAuthCircuitBreaker,
  pidgets: globalPidgetsCircuitBreaker,
  widgets: globalPidgetsCircuitBreaker,
  trends: globalTrendsCircuitBreaker,
  api: globalPinterestApiCircuitBreaker
});

export function getPinterestCircuitBreaker(host = 'www') {
  const key = String(host || 'www').trim().toLowerCase();
  return BREAKERS_BY_HOST[key] || globalPinterestCircuitBreaker;
}

export function resetAllPinterestCircuitBreakers() {
  globalPinterestCircuitBreaker.reset();
  globalPinterestAuthCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  globalTrendsCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
}
