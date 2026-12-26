/**
 * Pinterest HTTP Rate-Limit Circuit Breaker Primitives (src/lib/circuit-breaker.mjs)
 *
 * Layer-0 module importing only L0 `pinterest-hosts.mjs`.
 * Shared circuit breaker class, probe-token fencing, open error, and per-host SSOT singletons
 * used by both the Pinterest core client and HTTP middleware without inverted dependencies.
 */

import { isPidgetsHostAlias, resolvePinterestBreakerHostKey } from './pinterest-hosts.mjs';

const RETRY_AFTER_MIN_MS = 5_000;
const RETRY_AFTER_MAX_MS = 180_000;
const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const EXPLICIT_HTTP_STATUS_RE = /\bHTTP\s+(429|403|5\d{2})\b/i;
const NON_RATE_LIMIT_REASON_RE = /\b(?:timeout|timed out|network failure|econnreset|econnrefused|etimedout|und_err_|socket|fetch failed)\b/i;

function classifyTripReason(reason, explicitStatus = null, explicitIsRateLimit = null) {
  const numStatus = (typeof explicitStatus === 'number' && Number.isFinite(explicitStatus) && explicitStatus >= 0) ? Math.trunc(explicitStatus) : null;
  if (typeof explicitIsRateLimit === 'boolean') return { status: numStatus ?? (explicitIsRateLimit ? 429 : 503), isRateLimit: explicitIsRateLimit };
  if (numStatus !== null) {
    if (numStatus === 429 || numStatus === 403) return { status: numStatus, isRateLimit: true };
    if (numStatus === 0 || (numStatus >= 500 && numStatus <= 599)) return { status: numStatus, isRateLimit: false };
  }
  const text = String(reason || '');
  const httpMatch = text.match(EXPLICIT_HTTP_STATUS_RE);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    return { status: code, isRateLimit: code === 429 || code === 403 };
  }
  if (/\b429\b/.test(text)) return { status: 429, isRateLimit: true };
  const m5xx = text.match(/\b(5\d{2})\b/);
  if (m5xx) return { status: Number(m5xx[1]), isRateLimit: false };
  if (/\b403\b/.test(text)) return { status: 403, isRateLimit: true };
  if (NON_RATE_LIMIT_REASON_RE.test(text)) return { status: 503, isRateLimit: false };
  return { status: 429, isRateLimit: true };
}

export class CircuitBreakerOpenError extends Error {
  constructor(
    message = 'Circuit breaker is OPEN: Pinterest requests temporarily paused to absorb rate limiting',
    { host = null, retryAfterSeconds = null, remainingSeconds = null, reason = null, status = null, isRateLimited = null } = {}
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
    this.reason = reason ? String(reason) : null;
    const parsedStatus = (status !== null && status !== undefined && status !== '') ? Number(status) : NaN;
    this.status = Number.isFinite(parsedStatus) && parsedStatus >= 0 ? Math.trunc(parsedStatus) : null;
    this.isRateLimited = typeof isRateLimited === 'boolean' ? isRateLimited : null;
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
    this.probeTimeoutMs = Math.max(5_000, Number(options.probeTimeoutMs) || DEFAULT_PROBE_TIMEOUT_MS);
    this.jitterRatio = (options.jitterRatio !== undefined && options.jitterRatio !== null)
      ? Math.max(0, Number(options.jitterRatio) || 0)
      : (isDeterministicTest ? 0 : 0.2);
    this.randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;

    this._probeSeq = 0;
    this.lastFailureTime = null;
    this.lastSuccessTime = null;
    this.totalTrips = 0;
    this.reset();
  }

  _now() { return Number(this.nowFn()); }
  _getEffectiveTimeoutMs() { return (Number.isFinite(this.activeCooldownMs) && this.activeCooldownMs > 0) ? this.activeCooldownMs : this.baseCooldownMs; }
  _getOpenDeadline() { return this.openUntil > 0 ? this.openUntil : ((this.openedAt || 0) + this._getEffectiveTimeoutMs()); }
  _isStaleProbeCaller(probeToken) {
    if (probeToken === undefined) return false;
    if (this.state === 'HALF_OPEN') return probeToken === null || probeToken !== this._activeProbeToken;
    return probeToken !== null && probeToken !== this._activeProbeToken;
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
      }
    } else return null;

    if (!Number.isFinite(rawMs) || rawMs <= 0) return null;
    const capMs = Math.min(this.maxRetryAfterMs, this.maxCooldownMs);
    const minMs = Math.min(RETRY_AFTER_MIN_MS, capMs);
    const clampedMs = Math.min(capMs, Math.max(minMs, Math.round(rawMs)));
    if (this.jitterRatio <= 0) return clampedMs;
    const factor = this.immediateTripOn429 ? (this.randomFn() * this.jitterRatio) : ((this.randomFn() * 2 - 1) * this.jitterRatio);
    return Math.min(this.maxCooldownMs, Math.max(this.immediateTripOn429 ? clampedMs : minMs, Math.round(clampedMs * (1 + factor))));
  }

  trip(reason = 'manual', now = null, retryAfterHeader = null) {
    let ts = this._now();
    let explicitCooldownMs = null;
    let effectiveRetryAfter = retryAfterHeader;
    let explicitStatus = null;
    let explicitIsRateLimit = null;

    if (now && typeof now === 'object') {
      if (typeof now.now === 'number' && Number.isFinite(now.now)) ts = now.now;
      if (Number.isFinite(Number(now.cooldownMs)) && Number(now.cooldownMs) > 0) explicitCooldownMs = Number(now.cooldownMs);
      if (effectiveRetryAfter === null || effectiveRetryAfter === undefined) effectiveRetryAfter = now.retryAfterHeader ?? now.retryAfter ?? null;
      if (now.status !== undefined) explicitStatus = now.status;
      if (typeof now.isRateLimit === 'boolean') explicitIsRateLimit = now.isRateLimit;
    } else if (typeof now === 'number' && Number.isFinite(now)) {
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

    const tripMeta = classifyTripReason(reason, explicitStatus, explicitIsRateLimit);
    this.state = 'OPEN';
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this._activeProbeToken = null;
    this.openedAt = ts;
    this.lastFailureTime = ts;
    this.openUntil = nextOpenUntil;
    this.activeCooldownMs = Math.max(0, this.openUntil - ts);
    this.lastTripReason = String(reason || 'HTTP 429/403 Rate Limit');
    this.lastTripStatus = tripMeta.status;
    this.lastTripIsRateLimit = tripMeta.isRateLimit;
    this.consecutiveTrips += 1;
    this.totalTrips += 1;
  }

  /** Non-mutating check: returns true iff the breaker is OPEN and still within cooldown. */
  isOpen(now = null) {
    if (this.state !== 'OPEN') return false;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    return ts < this._getOpenDeadline();
  }

  /** Non-mutating check: returns true iff the breaker is HALF_OPEN with an unexpired probe in flight. */
  isHalfOpenProbeInFlight(now = null) {
    if (this.state !== 'HALF_OPEN' || !this.probeInFlight) return false;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    return (ts - this.probeStartedAt) < this.probeTimeoutMs;
  }

  /**
   * Expires an active OPEN cooldown latch so the next caller enters HALF_OPEN probe state
   * via `canExecute()` without resetting `consecutiveTrips` or trip escalation history.
   */
  allowCooldownProbe(now = null) {
    if (this.state !== 'OPEN') return false;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    this.openUntil = this.openUntil > 0 ? Math.min(this.openUntil, ts) : ts;
    if (this.openedAt !== null) this.activeCooldownMs = Math.max(0, this.openUntil - this.openedAt);
    return true;
  }

  canExecute(now = null) {
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    if (this.state === 'OPEN') {
      if (ts >= this._getOpenDeadline()) {
        this.state = 'HALF_OPEN';
        this.probeInFlight = true;
        this.probeStartedAt = ts;
        this._activeProbeToken = ++this._probeSeq;
        return true;
      }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      if (this.probeInFlight && (ts - this.probeStartedAt) < this.probeTimeoutMs) return false;
      this.probeInFlight = true;
      this.probeStartedAt = ts;
      this._activeProbeToken = ++this._probeSeq;
      return true;
    }
    return true;
  }

  tryAcquireExecution(now = null) {
    if (!this.canExecute(now)) return { allowed: false, probeToken: null };
    return { allowed: true, probeToken: this.state === 'HALF_OPEN' ? this._activeProbeToken : null };
  }

  releaseProbe(probeToken = undefined) {
    if (probeToken !== undefined && (probeToken === null || probeToken !== this._activeProbeToken)) return false;
    const wasHalfOpen = this.state === 'HALF_OPEN' && this.probeInFlight;
    if (this.state === 'HALF_OPEN') this.probeInFlight = false;
    this.probeStartedAt = 0;
    this._activeProbeToken = null;
    return wasHalfOpen;
  }

  recordSuccess(now = null, probeToken = undefined) {
    if (this._isStaleProbeCaller(probeToken) || (probeToken === null && this.state === 'OPEN')) return false;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    this.reset();
    this.lastSuccessTime = ts;
    return true;
  }

  recordFailure(statusOrReason, now = null, retryAfterHeader = null, probeToken = undefined) {
    let ts = this._now();
    let error = null;
    let effectiveRetryAfter = retryAfterHeader;
    let effectiveProbeToken = probeToken;

    if (now instanceof Error) {
      error = now;
    } else if (now && typeof now === 'object') {
      const hasOptsKey = 'now' in now || 'retryAfterHeader' in now || 'retryAfter' in now || 'error' in now || 'probeToken' in now;
      if (hasOptsKey) {
        if (typeof now.now === 'number' && Number.isFinite(now.now)) ts = now.now;
        if (effectiveRetryAfter === null || effectiveRetryAfter === undefined) effectiveRetryAfter = now.retryAfterHeader ?? now.retryAfter ?? null;
        if (now.error) error = now.error;
        if (effectiveProbeToken === undefined && 'probeToken' in now) effectiveProbeToken = now.probeToken;
      } else error = now;
    } else if (typeof now === 'number' && Number.isFinite(now)) {
      ts = now;
    }

    if (this._isStaleProbeCaller(effectiveProbeToken)) return;
    this.lastFailureTime = ts;

    const isNumericStatus = (
      typeof statusOrReason === 'number' ||
      (typeof statusOrReason === 'string' && /^\d+$/.test(statusOrReason.trim()))
    );
    const numericStatus = isNumericStatus ? Number(statusOrReason) : 0;
    const isPidgetsHost = isPidgetsHostAlias(this.host);

    if (numericStatus === 401 || numericStatus === 412 || numericStatus === 404 || (numericStatus === 403 && isPidgetsHost)) {
      this.releaseProbe(effectiveProbeToken);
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
    const isCountableFailure = Boolean(isRateLimitOrForbidden || isServerOutage || isExplicitReason || isNetworkAbort);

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
    const tripOpts = {
      now: ts,
      retryAfterHeader: effectiveRetryAfter,
      ...(isRateLimitOrForbidden ? { status: numericStatus, isRateLimit: true }
        : (isServerOutage ? { status: numericStatus, isRateLimit: false }
          : ((isNetworkAbort || error) ? { status: 0, isRateLimit: false } : {})))
    };

    if (this.state === 'HALF_OPEN') {
      this.probeInFlight = false;
      this.probeStartedAt = 0;
      this._activeProbeToken = null;
      if (isCountableFailure || error) {
        this.consecutiveFailures += 1;
        this.trip(tripReason, tripOpts);
      }
      return;
    }

    if (isCountableFailure) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold || (this.immediateTripOn429 && numericStatus === 429)) {
        this.trip(tripReason, tripOpts);
      }
    }
  }

  reset() {
    this.state = 'CLOSED';
    this.probeInFlight = false;
    this.probeStartedAt = 0;
    this._activeProbeToken = null;
    this.consecutiveFailures = 0;
    this.consecutiveTrips = 0;
    this.openedAt = null;
    this.openUntil = 0;
    this.activeCooldownMs = null;
    this.lastTripReason = null;
    this.lastTripStatus = null;
    this.lastTripIsRateLimit = null;
  }

  getRemainingCooldownMs(now = null) {
    if (this.state !== 'OPEN') return 0;
    const ts = (typeof now === 'number' && Number.isFinite(now)) ? now : this._now();
    if (this.openUntil > 0) return Math.max(0, this.openUntil - ts);
    if (!this.openedAt) return 0;
    return Math.max(0, this._getEffectiveTimeoutMs() - (ts - this.openedAt));
  }

  getState() {
    return {
      name: this.name, host: this.host, state: this.state,
      probeInFlight: this.probeInFlight, probeStartedAt: this.probeStartedAt, probeToken: this._activeProbeToken,
      consecutiveFailures: this.consecutiveFailures, consecutiveTrips: this.consecutiveTrips,
      openedAt: this.openedAt, openUntil: this.openUntil, activeCooldownMs: this._getEffectiveTimeoutMs(),
      lastTripReason: this.lastTripReason, lastTripStatus: this.lastTripStatus, lastTripIsRateLimit: this.lastTripIsRateLimit,
      lastFailureTime: this.lastFailureTime, lastSuccessTime: this.lastSuccessTime, totalTrips: this.totalTrips
    };
  }
}

export const globalPinterestCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-www', host: 'www', failureThreshold: 3, baseCooldownMs: 30_000, maxCooldownMs: 300_000
});

export function createPinterestAuthCircuitBreaker(options = {}) {
  return new CircuitBreaker({ name: 'pinterest-www-auth', host: 'www_auth', failureThreshold: 3, baseCooldownMs: 30_000, maxCooldownMs: 300_000, ...options });
}

export const globalPinterestAuthCircuitBreaker = createPinterestAuthCircuitBreaker();

export const globalPidgetsCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-pidgets', host: 'pidgets', failureThreshold: 5, baseCooldownMs: 15_000,
  maxCooldownMs: 600_000, maxRetryAfterMs: 600_000, immediateTripOn429: true
});

export const globalTrendsCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-trends', host: 'trends', failureThreshold: 4, baseCooldownMs: 30_000, maxCooldownMs: 180_000
});

export const globalPinterestApiCircuitBreaker = new CircuitBreaker({
  name: 'pinterest-api', host: 'api', failureThreshold: 4, baseCooldownMs: 30_000, maxCooldownMs: 180_000
});

const BREAKERS_BY_HOST = Object.freeze({
  www: globalPinterestCircuitBreaker,
  www_auth: globalPinterestAuthCircuitBreaker,
  pidgets: globalPidgetsCircuitBreaker,
  trends: globalTrendsCircuitBreaker,
  api: globalPinterestApiCircuitBreaker
});

export function getPinterestCircuitBreaker(host = 'www') {
  const key = resolvePinterestBreakerHostKey(typeof host === 'string' ? host : String(host || 'www'));
  return BREAKERS_BY_HOST[key] || globalPinterestCircuitBreaker;
}

export function resetAllPinterestCircuitBreakers() {
  globalPinterestCircuitBreaker.reset();
  globalPinterestAuthCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  globalTrendsCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
}
