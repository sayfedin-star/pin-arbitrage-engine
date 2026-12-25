/**
 * src/core/pinterest/pin-pidgets.mjs
 *
 * Strict Zero-Cookie 50-Pin Pidgets Batch Hydration Client (`widgets.pinterest.com/v3/pidgets/pins/info/`).
 * Delegates pure item parsing to `./pin-pidgets-parser.mjs`.
 */

import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import { sleepAbortable } from '../../utils.mjs';
import {
  getDefaultDispatcher,
  globalPidgetsCircuitBreaker,
  isLocalClientRequestTypeError,
  pinterestFetch
} from './client.mjs';
import {
  extractRetryAfterHeader,
  isPinterestRateLimitedHeader,
  parseRetryAfterSeconds
} from './client-transport.mjs';
import { globalPinterestAimdController } from './aimd-controller.mjs';
import { PIDGETS_ZERO_COOKIE_HEADERS } from './pin-metrics.mjs';
import { parsePidgetsPinRecord } from './pin-pidgets-parser.mjs';
import {
  FLEET_PIDGETS_CONCURRENCY, FLEET_PIDGETS_PACE_MIN_MS, FLEET_PIDGETS_PACE_MAX_MS,
  FLEET_PIDGETS_BACKOFF_SCHEDULE_MS, FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS,
  executeFleetCooldownChunkLoop, extractSanitizedPidgets429Telemetry, formatPidgets429TelemetrySuffix
} from './pin-pidgets-cooldown.mjs';

const DEFAULT_RETRY_MIN_MS = 500;
const DEFAULT_RETRY_MAX_MS = 1500;
const MAX_TRANSIENT_RETRIES = 1;

function isRetryablePidgetsHttpStatus(status) {
  const code = Number(status || 0);
  return code === 0 || code === 408 || (code >= 500 && code <= 599);
}

function isRetryablePidgetsError(err, signal = null) {
  if (signal?.aborted || !err) return false;
  if (err.code === 'CIRCUIT_BREAKER_OPEN' || err.name === 'CircuitBreakerOpenError') return false;
  if (err.code === 'RESPONSE_TOO_LARGE') return false;
  if (isLocalClientRequestTypeError(err)) return false;
  return true;
}

function formatSafePidgetsErrorCode(err) {
  const raw = err?.code || err?.cause?.code || err?.name || 'NETWORK_ERROR';
  const safe = String(raw).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  return safe || 'NETWORK_ERROR';
}

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;

const EMPTY_PIDGETS_METRICS = Object.freeze({
  saves: null, save_count: null, repins: null, repin_count: null,
  has_explicit_saves: false, has_explicit_repins: false
});

function resolveRetryDelayMs(explicitRetryDelayMs, randomFn) {
  if (explicitRetryDelayMs !== null) return explicitRetryDelayMs;
  const r = Number(randomFn());
  const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0.5;
  return DEFAULT_RETRY_MIN_MS + Math.floor(clamped * (DEFAULT_RETRY_MAX_MS - DEFAULT_RETRY_MIN_MS + 1));
}

function createDeadlineSignal(deadlineMs, callerSignal, nowFn) {
  if (deadlineMs === null) {
    return { effectiveSignal: callerSignal || undefined, deadlineSignal: null, cleanup() {} };
  }
  const deadlineController = new AbortController();
  const abortForDeadline = () => {
    if (!deadlineController.signal.aborted) {
      deadlineController.abort(new DOMException('Pidgets deadline exceeded.', 'AbortError'));
    }
  };
  let timer = null;
  const initRemMs = deadlineMs - nowFn();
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
 * Batch 50-Pin Pidgets Ingestion Client (strict ZERO_COOKIE).
 * Slices arbitrary pin IDs into chunks of at most 50 IDs and queries widgets.pinterest.com/v3/pidgets/pins/info/
 * Delivers 50 hydrated pins in a single subrequest (<550ms, 98% subrequest reduction).
 *
 * @param {Array<string|number>} pinIds - Array of Pinterest pin snowflake IDs
 * @param {object} [options]
 * @returns {Promise<Map<string, object> & { ok: boolean, failedChunks: number, rateLimited: boolean, retryAfter: number|null, pins: Array<object> }>}
 */
export async function fetchPinsBatchFromPidgets(pinIds = [], options = {}) {
  const timeoutMs = options.timeoutMs || 12000;
  const cooldownRecovery = Boolean(options.cooldownRecovery === true);
  const concurrency = cooldownRecovery
    ? FLEET_PIDGETS_CONCURRENCY
    : Math.max(1, Math.min(8, Number(options.concurrency) || 2));
  const explicitSleepMs = options.sleepMs !== undefined ? Math.max(0, Number(options.sleepMs) || 0) : null;
  const pidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;
  const aimdController = options.aimdController !== undefined ? options.aimdController : globalPinterestAimdController;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : (ms, sig) => sleepAbortable(ms, sig);
  const cooldownSleepFn = typeof options.cooldownSleepFn === 'function' ? options.cooldownSleepFn : sleepFn;
  const deadlineMs = Number.isFinite(Number(options.deadlineMs)) && Number(options.deadlineMs) > 0
    ? Number(options.deadlineMs)
    : null;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const randomFn = typeof options.randomFn === 'function' ? options.randomFn : Math.random;
  const explicitRetryDelayMs = options.retryDelayMs !== undefined && options.retryDelayMs !== null
    ? Math.max(0, Math.round(Number(options.retryDelayMs) || 0))
    : null;
  const retrySleepFn = typeof options.retrySleepFn === 'function'
    ? options.retrySleepFn
    : (typeof options.sleepFn === 'function' ? options.sleepFn : (ms, sig) => sleepAbortable(ms, sig));

  const validIds = Array.from(new Set(
    (Array.isArray(pinIds) ? pinIds : [pinIds])
      .map((id) => String(id || '').trim())
      .filter((id) => /^\d{10,30}$/.test(id))
  ));

  const resultsMap = new Map();

  if (validIds.length === 0) {
    return Object.assign(resultsMap, { ok: true, failedChunks: 0, rateLimited: false, retryAfter: null, pins: [] });
  }

  const sanitizedCustomHeaders = {};
  if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const lower = String(k).toLowerCase();
      if (lower === 'cookie' || lower === 'x-csrftoken') continue;
      sanitizedCustomHeaders[k] = v;
    }
  }
  const reqHeaders = { ...PIDGETS_ZERO_COOKIE_HEADERS, ...sanitizedCustomHeaders };

  const chunks = [];
  for (let i = 0; i < validIds.length; i += 50) chunks.push(validIds.slice(i, i + 50));

  let nextChunkIdx = 0;
  let failedChunks = 0;
  let rateLimitedChunks = 0;
  let maxRetryAfterSec = null;
  const workerCount = Math.min(concurrency, chunks.length);

  const getOpenBreakerRetryAfterSeconds = () => {
    const remMs = Number(pidgetsBreaker?.getRemainingCooldownMs?.() ?? 0);
    return remMs > 0 ? Math.max(1, Math.ceil(remMs / 1000)) : null;
  };

  const { effectiveSignal, deadlineSignal, cleanup: cleanupDeadline } = createDeadlineSignal(deadlineMs, options.signal, nowFn);

  const hasRemainingBudget = (delayMs = 0) => {
    if (deadlineMs === null) return true;
    const remaining = deadlineMs - nowFn();
    return delayMs > 0 ? remaining > delayMs : remaining > 0;
  };
  const isDeadlineExceeded = () => Boolean(deadlineSignal?.aborted || !hasRemainingBudget(0));

  const markChunkTransientError = (slice, status = 0, isRateLimited = false, retryAfterSec = null) => {
    const rateLimited = Boolean(isRateLimited || status === 429);
    const cleanRetryAfter = rateLimited
      ? (parseRetryAfterSeconds(retryAfterSec, null) ?? getOpenBreakerRetryAfterSeconds())
      : null;
    failedChunks += 1;
    if (rateLimited) {
      rateLimitedChunks += 1;
      if (cleanRetryAfter !== null && (maxRetryAfterSec === null || cleanRetryAfter > maxRetryAfterSec)) {
        maxRetryAfterSec = cleanRetryAfter;
      }
    }
    for (const id of slice) {
      if (!resultsMap.has(id)) {
        resultsMap.set(id, {
          pin_id: id, id, is_missing: false, is_transient_error: true, rate_limited: rateLimited,
          ...(cleanRetryAfter !== null ? { retryAfter: cleanRetryAfter } : {}),
          ...EMPTY_PIDGETS_METRICS, status
        });
      }
    }
  };

  const deferChunk = (slice, attempts, status, code, reason, isRateLimited = false, retryAfter = null, forensic429 = null) => {
    const hdrSuffix = formatPidgets429TelemetrySuffix(forensic429);
    console.warn(`[Pidgets] PidgetsDeferred chunk (batchSize=${slice.length}, attempts=${attempts}, status=${status}, code=${code}, reason=${reason}${hdrSuffix})`);
    markChunkTransientError(slice, status, isRateLimited, retryAfter);
    return false;
  };

  const deferIfBreakerOrDeadline = (slice, attempts = 0) => {
    if (pidgetsBreaker?.isOpen?.()) {
      deferChunk(slice, attempts, 429, 'CIRCUIT_BREAKER_OPEN', 'circuit_breaker_open', true, getOpenBreakerRetryAfterSeconds());
      return true;
    }
    if (isDeadlineExceeded()) {
      deferChunk(slice, attempts, 0, 'DEADLINE_EXCEEDED', 'deadline_exceeded');
      return true;
    }
    return false;
  };

  const attemptTransientRetryOrDefer = async ({
    slice, attempt, status, code, isRateLimited, retryAfter = null, retryable, nonRetryableReason, forensic429 = null
  }) => {
    const canRetry = (
      attempt <= MAX_TRANSIENT_RETRIES &&
      retryable &&
      !isRateLimited &&
      !effectiveSignal?.aborted &&
      !isDeadlineExceeded() &&
      !pidgetsBreaker?.isOpen?.()
    );
    if (canRetry) {
      const delayMs = resolveRetryDelayMs(explicitRetryDelayMs, randomFn);
      if (!hasRemainingBudget(delayMs)) {
        return deferChunk(slice, attempt, status, code, 'deadline_exceeded', isRateLimited, retryAfter);
      }
      console.warn(`[Pidgets] Chunk transient failure (batchSize=${slice.length}, attempt=${attempt}/${MAX_TRANSIENT_RETRIES + 1}, status=${status}, code=${code}); retrying in ${delayMs}ms...`);
      try {
        await retrySleepFn(delayMs, effectiveSignal);
      } catch (_) {
        const abortReason = options.signal?.aborted ? 'aborted' : (isDeadlineExceeded() ? 'deadline_exceeded' : 'aborted');
        return deferChunk(slice, attempt, status, code, abortReason, isRateLimited, retryAfter);
      }
      if (options.signal?.aborted) return deferChunk(slice, attempt, status, code, 'aborted', isRateLimited, retryAfter);
      if (pidgetsBreaker?.isOpen?.()) {
        return deferChunk(slice, attempt, 429, 'CIRCUIT_BREAKER_OPEN', 'circuit_breaker_open', true, getOpenBreakerRetryAfterSeconds() ?? retryAfter);
      }
      if (isDeadlineExceeded()) return deferChunk(slice, attempt, status, code, 'deadline_exceeded', isRateLimited, retryAfter);
      return true;
    }

    const reason = options.signal?.aborted
      ? 'aborted'
      : ((code === 'CIRCUIT_BREAKER_OPEN' || pidgetsBreaker?.isOpen?.())
        ? 'circuit_breaker_open'
        : (isDeadlineExceeded()
          ? 'deadline_exceeded'
          : (!retryable ? nonRetryableReason : 'retry_exhausted')));
    return deferChunk(slice, attempt, status, code, reason, isRateLimited, retryAfter, forensic429);
  };

  const fetchChunkOnce = async (slice, { deferOn429 = true, chunkIdx = 1 } = {}) => {
    const endpoint = `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${slice.join(',')}`;
    const dispatcher = options.dispatcher || getDefaultDispatcher(endpoint);
    for (let attempt = 1; attempt <= MAX_TRANSIENT_RETRIES + 1; attempt++) {
      if (options.signal?.aborted) return { ok: false, isRateLimited: false, attempts: attempt - 1 };
      if (deferOn429 && deferIfBreakerOrDeadline(slice, attempt - 1)) return { ok: false, isRateLimited: true, attempts: attempt - 1 };
      if (!deferOn429 && isDeadlineExceeded()) {
        deferChunk(slice, attempt - 1, 0, 'DEADLINE_EXCEEDED', 'deadline_exceeded');
        return { ok: false, isRateLimited: false, attempts: attempt - 1 };
      }
      if (!deferOn429 && pidgetsBreaker?.isOpen?.()) {
        return { ok: false, isRateLimited: true, status: 429, code: 'CIRCUIT_BREAKER_OPEN', retryAfter: getOpenBreakerRetryAfterSeconds(), attempts: attempt - 1 };
      }
      try {
        const reqStartMs = nowFn();
        const res = await pinterestFetch(endpoint, {
          headers: reqHeaders, zone: 'ZERO_COOKIE', timeoutMs, signal: effectiveSignal,
          circuitBreaker: pidgetsBreaker, aimdController, dispatcher,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
        });
        const elapsedMs = Math.max(0, Math.round(nowFn() - reqStartMs));
        const rawStatus = Number(res.status || 0);
        const isRateLimitedHdr = isPinterestRateLimitedHeader(res);
        if (!res.ok || isRateLimitedHdr) {
          const isRateLimited = rawStatus === 429 || isRateLimitedHdr;
          const forensic429 = isRateLimited
            ? extractSanitizedPidgets429Telemetry(res, { chunkIdx, chunkTotal: chunks.length, elapsedMs })
            : null;
          await cancelResponseBody(res);
          const status = isRateLimited ? 429 : rawStatus;
          const retryAfterSec = isRateLimited
            ? (parseRetryAfterSeconds(extractRetryAfterHeader(res), null) ?? getOpenBreakerRetryAfterSeconds())
            : null;
          if (isRateLimited && !deferOn429) {
            return { ok: false, isRateLimited: true, status: 429, code: `HTTP_${status}`, retryAfter: retryAfterSec, attempts: attempt, forensic429 };
          }
          const shouldRetry = await attemptTransientRetryOrDefer({
            slice, attempt, status, code: `HTTP_${status}`, isRateLimited, retryAfter: retryAfterSec, forensic429,
            retryable: !isRateLimited && isRetryablePidgetsHttpStatus(status),
            nonRetryableReason: isRateLimited
              ? 'rate_limited_429'
              : ((status >= 400 && status < 500) ? 'non_retryable_http_4xx' : 'non_retryable_http_status')
          });
          if (shouldRetry) continue;
          return { ok: false, isRateLimited, status, code: `HTTP_${status}`, retryAfter: retryAfterSec, attempts: attempt, forensic429 };
        }
        const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
        const rawPins = json?.data?.pins || json?.pins || json?.data || [];
        const pinList = Array.isArray(rawPins) ? rawPins : Object.values(rawPins);
        const returnedIds = new Set();
        for (const pin of pinList) {
          const parsed = parsePidgetsPinRecord(pin);
          if (!parsed) continue;
          returnedIds.add(parsed.pin_id);
          resultsMap.set(parsed.pin_id, parsed);
        }
        for (const id of slice) {
          if (!returnedIds.has(id) && !resultsMap.has(id)) {
            resultsMap.set(id, { pin_id: id, id, is_missing: true, is_transient_error: false, ...EMPTY_PIDGETS_METRICS });
          }
        }
        return { ok: true, isRateLimited: false, attempts: attempt };
      } catch (err) {
        const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN' || err?.name === 'CircuitBreakerOpenError';
        const isDeadlineAbort = !isBreakerOpen && !options.signal?.aborted && isDeadlineExceeded();
        const status = isBreakerOpen ? 429 : 0;
        const code = isBreakerOpen
          ? 'CIRCUIT_BREAKER_OPEN'
          : (isDeadlineAbort ? 'DEADLINE_EXCEEDED' : formatSafePidgetsErrorCode(err));
        const errRetryAfter = isBreakerOpen
          ? (parseRetryAfterSeconds(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after, null) ?? getOpenBreakerRetryAfterSeconds())
          : null;
        if (isBreakerOpen && !deferOn429) {
          return { ok: false, isRateLimited: true, status: 429, code, retryAfter: errRetryAfter, attempts: attempt };
        }
        const shouldRetry = await attemptTransientRetryOrDefer({
          slice, attempt, status, code, isRateLimited: isBreakerOpen, retryAfter: errRetryAfter,
          retryable: isRetryablePidgetsError(err, effectiveSignal),
          nonRetryableReason: isDeadlineAbort ? 'deadline_exceeded' : 'non_retryable_error'
        });
        if (shouldRetry) continue;
        return { ok: false, isRateLimited: isBreakerOpen, status, code, retryAfter: errRetryAfter, attempts: attempt };
      }
    }
    return { ok: false, isRateLimited: false, attempts: MAX_TRANSIENT_RETRIES + 1 };
  };

  const runChunkWorker = async () => {
    while (nextChunkIdx < chunks.length) {
      if (options.signal?.aborted) break;
      const idx = nextChunkIdx++;
      const slice = chunks[idx];
      if (!slice || slice.length === 0) continue;
      if (deferIfBreakerOrDeadline(slice, 0)) continue;

      if (idx > 0 && explicitSleepMs !== null && explicitSleepMs > 0) {
        const delayMs = explicitSleepMs + Math.floor(randomFn() * explicitSleepMs);
        if (!hasRemainingBudget(delayMs)) {
          deferChunk(slice, 0, 0, 'DEADLINE_EXCEEDED', 'deadline_exceeded');
          continue;
        }
        try {
          await sleepFn(delayMs, effectiveSignal);
        } catch (_) {
          if (options.signal?.aborted) break;
          deferChunk(slice, 0, 0, 'DEADLINE_EXCEEDED', isDeadlineExceeded() ? 'deadline_exceeded' : 'aborted');
          continue;
        }
        if (options.signal?.aborted) break;
        if (deferIfBreakerOrDeadline(slice, 0)) continue;
      }

      await fetchChunkOnce(slice, { deferOn429: true, chunkIdx: idx + 1 });
    }
  };

  try {
    if (cooldownRecovery) {
      await executeFleetCooldownChunkLoop({
        chunks, fetchSingleChunkFn: (slice, meta) => fetchChunkOnce(slice, { deferOn429: false, chunkIdx: meta?.chunkIdx ?? 1 }),
        deferChunkFn: deferChunk, pidgetsBreaker, signal: options.signal, effectiveSignal,
        deadlineMs, nowFn, randomFn, sleepFn, cooldownSleepFn, isDeadlineExceeded, hasRemainingBudget,
        cooldownState: options.cooldownState || null,
        paceMinMs: options.paceMinMs ?? FLEET_PIDGETS_PACE_MIN_MS,
        paceMaxMs: options.paceMaxMs ?? FLEET_PIDGETS_PACE_MAX_MS,
        maxCooldownBudgetMs: options.maxCooldownBudgetMs ?? FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS,
        backoffScheduleMs: options.backoffScheduleMs ?? FLEET_PIDGETS_BACKOFF_SCHEDULE_MS
      });
    } else {
      await Promise.all(Array.from({ length: workerCount }, () => runChunkWorker()));
    }
  } finally { cleanupDeadline(); }

  return Object.assign(resultsMap, {
    ok: failedChunks === 0,
    failedChunks,
    rateLimited: rateLimitedChunks > 0,
    retryAfter: maxRetryAfterSec,
    pins: Array.from(resultsMap.values())
  });
}
