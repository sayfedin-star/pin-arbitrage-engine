/**
 * src/core/pinterest/pin-pidgets-cooldown.mjs
 *
 * Layer-2 pure Pidgets deadline AbortSignal composition, open circuit-breaker
 * classification & Retry-After resolution, and allowlisted HTTP 429 diagnostic telemetry helpers.
 */

import { parseRetryAfterSeconds } from './client-transport.mjs';

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const EXPLICIT_HTTP_STATUS_RE = /\bHTTP\s+(429|403|5\d{2})\b/i;
const SERVER_5XX_REASON_RE = /\b(5\d{2})\b/;
const OUTAGE_REASON_RE = /\b(?:timeout|timed out|network failure|econnreset|econnrefused|etimedout|und_err_|socket|fetch failed)\b/i;

/** Returns whole-second Retry-After remaining on an OPEN breaker, or `null` if none. */
export function resolveOpenBreakerRetryAfterSec(breaker) {
  const remMs = Number(breaker?.getRemainingCooldownMs?.() ?? 0);
  return (Number.isFinite(remMs) && remMs > 0) ? Math.max(1, Math.ceil(remMs / 1000)) : null;
}

/** Returns true when a breaker is in a non-CLOSED, non-OPEN recovery state requiring a serial probe. */
export function needsSerialRecoveryProbe(breaker) {
  if (!breaker || breaker.isOpen?.()) return false;
  const state = typeof breaker.getState === 'function' ? breaker.getState()?.state : breaker.state;
  return Boolean(state && state !== 'CLOSED');
}

/** Creates a composed caller + wall-clock deadline `AbortSignal` with timer/listener cleanup. */
export function createPidgetsDeadlineSignal(deadlineMs, callerSignal = null, nowFn = Date.now) {
  const numericDeadline = (deadlineMs === null || deadlineMs === undefined || typeof deadlineMs === 'boolean' || deadlineMs === '')
    ? NaN
    : Number(deadlineMs);
  if (!Number.isFinite(numericDeadline) || numericDeadline <= 0) {
    return { effectiveSignal: callerSignal || undefined, deadlineSignal: null, cleanup() {} };
  }
  const deadlineController = new AbortController();
  const abortForDeadline = () => {
    if (!deadlineController.signal.aborted) {
      deadlineController.abort(new DOMException('Pidgets deadline exceeded.', 'AbortError'));
    }
  };
  let timer = null;
  const resolveNow = typeof nowFn === 'function' ? nowFn : Date.now;
  const initRemMs = numericDeadline - resolveNow();
  if (initRemMs <= 0) abortForDeadline();
  else if (initRemMs <= MAX_TIMEOUT_DELAY_MS) {
    timer = setTimeout(abortForDeadline, Math.max(0, Math.floor(initRemMs)));
    timer.unref?.();
  }
  const deadlineSignal = deadlineController.signal;
  const clearTimer = () => { if (timer !== null) clearTimeout(timer); };
  if (!callerSignal) return { effectiveSignal: deadlineSignal, deadlineSignal, cleanup: clearTimer };
  if (typeof AbortSignal?.any === 'function') {
    return { effectiveSignal: AbortSignal.any([callerSignal, deadlineSignal]), deadlineSignal, cleanup: clearTimer };
  }
  const composed = new AbortController();
  const onCaller = () => composed.abort(callerSignal.reason);
  const onDeadline = () => composed.abort(deadlineSignal.reason);
  if (callerSignal.aborted) onCaller();
  else if (deadlineSignal.aborted) onDeadline();
  else {
    callerSignal.addEventListener('abort', onCaller, { once: true });
    deadlineSignal.addEventListener('abort', onDeadline, { once: true });
  }
  return {
    effectiveSignal: composed.signal,
    deadlineSignal,
    cleanup() {
      clearTimer();
      callerSignal.removeEventListener('abort', onCaller);
      deadlineSignal.removeEventListener('abort', onDeadline);
    }
  };
}

/**
 * Distinguishes rate-limit (`429`) circuit-breaker opens from non-429 (`5xx`/network outage) opens
 * so `5xx`/outage trips are never mislabeled as `status: 429` / `isRateLimited: true`.
 */
export function classifyPidgetsOpenBreaker(breaker, err = null) {
  const snap = typeof breaker?.getState === 'function' ? breaker.getState() : null;
  const reason = String(err?.reason ?? snap?.lastTripReason ?? breaker?.lastTripReason ?? '');
  const rawStatusVal = err?.status ?? snap?.lastTripStatus ?? breaker?.lastTripStatus ?? null;
  const rawStatus = (rawStatusVal !== null && rawStatusVal !== '' && Number.isFinite(Number(rawStatusVal))) ? Math.trunc(Number(rawStatusVal)) : null;
  const explicitFlag = typeof err?.isRateLimited === 'boolean'
    ? err.isRateLimited
    : (typeof snap?.lastTripIsRateLimit === 'boolean'
      ? snap.lastTripIsRateLimit
      : (typeof breaker?.lastTripIsRateLimit === 'boolean' ? breaker.lastTripIsRateLimit : null));

  const rateLimitedResult = () => {
    const remSec = resolveOpenBreakerRetryAfterSec(breaker);
    const errRa = parseRetryAfterSeconds(
      err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after,
      null
    );
    const retryAfter = breaker?.isOpen?.() ? (remSec ?? errRa) : (errRa ?? remSec);
    return { isRateLimited: true, status: 429, retryAfter };
  };

  if (explicitFlag === true) return rateLimitedResult();
  const m5xx = reason.match(SERVER_5XX_REASON_RE);
  if (explicitFlag === false) {
    return { isRateLimited: false, status: (rawStatus !== null && rawStatus >= 500 && rawStatus <= 599) ? rawStatus : (m5xx ? Number(m5xx[1]) : 503), retryAfter: null };
  }
  if (rawStatus !== null) {
    if (rawStatus === 0 || (rawStatus >= 500 && rawStatus <= 599)) return { isRateLimited: false, status: rawStatus >= 500 ? rawStatus : 503, retryAfter: null };
    return rateLimitedResult();
  }
  const httpMatch = reason.match(EXPLICIT_HTTP_STATUS_RE);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    return (code >= 500 && code <= 599) ? { isRateLimited: false, status: code, retryAfter: null } : rateLimitedResult();
  }
  if (/\b429\b/.test(reason)) return rateLimitedResult();
  if (m5xx || OUTAGE_REASON_RE.test(reason)) return { isRateLimited: false, status: m5xx ? Number(m5xx[1]) : 503, retryAfter: null };
  return rateLimitedResult();
}

function sanitizeHeaderToken(raw) {
  if (raw === null || raw === undefined) return 'none';
  const clean = String(raw).replace(/[^a-zA-Z0-9._:, /-]/g, '').trim().slice(0, 48);
  return clean || 'none';
}

/**
 * Extracts strictly allowlisted non-secret diagnostic telemetry on HTTP 429 / rate-limited
 * Pidgets responses (never reads `set-cookie`, `cookie`, or auth headers).
 */
export function extractSanitizedPidgets429Telemetry(res, {
  chunkIdx = 1,
  chunkTotal = 1,
  elapsedMs = 0
} = {}) {
  const headers = res?.headers;
  const readHdr = (name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    const hit = Object.keys(headers).find((k) => k.toLowerCase() === name);
    return hit ? headers[hit] : null;
  };
  return {
    chunkIdx: Math.max(1, Math.trunc(Number(chunkIdx) || 1)),
    chunkTotal: Math.max(1, Math.trunc(Number(chunkTotal) || 1)),
    elapsedMs: Math.max(0, Math.round(Number(elapsedMs) || 0)),
    retryAfterHdr: sanitizeHeaderToken(readHdr('retry-after')),
    xPinterestRateLimited: sanitizeHeaderToken(readHdr('x-pinterest-rate-limited')),
    xEnvoyUpstreamMs: sanitizeHeaderToken(readHdr('x-envoy-upstream-service-time'))
  };
}

export function formatPidgets429TelemetrySuffix(telemetry) {
  if (!telemetry || typeof telemetry !== 'object') return '';
  return `, chunk=${telemetry.chunkIdx}/${telemetry.chunkTotal}, elapsedMs=${telemetry.elapsedMs}, retryAfterHdr=${telemetry.retryAfterHdr}, xPinterestRateLimited=${telemetry.xPinterestRateLimited}, xEnvoyUpstreamMs=${telemetry.xEnvoyUpstreamMs}`;
}
