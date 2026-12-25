/**
 * src/core/pinterest/pin-pidgets-cooldown.mjs
 *
 * Layer-2 fleet Pidgets steady pacing & bounded 429 cooldown-wait + single-probe (C=1)
 * recovery planner calibrated from live Azure GHA probe telemetry (Run #51808986417).
 */

export const FLEET_PIDGETS_CONCURRENCY = 1;
export const FLEET_PIDGETS_PACE_MIN_MS = 1200;
export const FLEET_PIDGETS_PACE_MAX_MS = 1500;
export const FLEET_PIDGETS_BACKOFF_SCHEDULE_MS = Object.freeze([15_000, 30_000, 60_000, 120_000]);
export const FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS = 180_000;
const COOLDOWN_DEADLINE_SAFETY_MS = 5_000;
const COOLDOWN_JITTER_MAX_FRACTION = 0.15;

/**
 * Creates a mutable worker/shard-scoped cooldown state shared across all streaming batches
 * (`inspectAndFlushVelocitySlice`) and pools inside one Phase 1B shard. Prevents multi-batch
 * `180s` budget multiplication and `pidgetsBreaker.reset()` thrashing on burned Azure IPs.
 */
export function createFleetPidgetsCooldownState({
  maxCooldownBudgetMs = FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS
} = {}) {
  const initialBudgetMs = Math.max(0, Math.floor(Number(maxCooldownBudgetMs) || 0));
  return {
    remainingBudgetMs: initialBudgetMs,
    cooldownAttempt: 0,
    exhausted: false,
    exhaustedReason: null,
    lastRetryAfterSec: null,
    lastRequestStartMs: 0
  };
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

function clampUnitRandom(randomFn) {
  const r = typeof randomFn === 'function' ? Number(randomFn()) : Math.random();
  return Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0.5;
}

/**
 * Computes monotonic inter-chunk steady pacing delay for fleet Pidgets requests (`C=1`, `1200-1500ms`).
 */
function resolveSteadyFleetPaceMs({
  paceMinMs = FLEET_PIDGETS_PACE_MIN_MS,
  paceMaxMs = FLEET_PIDGETS_PACE_MAX_MS,
  randomFn = Math.random
} = {}) {
  const minMs = Math.max(0, Math.floor(Number(paceMinMs) || 0));
  const maxMs = Math.max(minMs, Math.floor(Number(paceMaxMs) || minMs));
  if (maxMs <= 0) return 0;
  if (maxMs === minMs) return minMs;
  return minMs + Math.floor(clampUnitRandom(randomFn) * (maxMs - minMs + 1));
}

/**
 * Computes bounded 429 cooldown wait + single-chunk (C=1) probe recovery plan.
 * - Escalates through `scheduleMs` (`[15s, 30s, 60s, 120s]`) respecting `Retry-After` + `0-15%` positive jitter.
 * - Immediately declines futile waits when authoritative `Retry-After` exceeds remaining shard cooldown budget
 *   (e.g., hard 600s IP ban) or when wall-clock `deadlineMs` cannot accommodate wait + probe.
 */
function resolveFleetCooldownWaitPlan({
  attemptIdx = 0,
  retryAfterSec = null,
  remainingBudgetMs = FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS,
  scheduleMs = FLEET_PIDGETS_BACKOFF_SCHEDULE_MS,
  deadlineMs = null,
  nowMs = Date.now(),
  randomFn = Math.random
} = {}) {
  const safeBudget = Math.max(0, Math.floor(Number(remainingBudgetMs) || 0));
  const schedule = Array.isArray(scheduleMs) && scheduleMs.length > 0
    ? scheduleMs.map((v) => Math.max(0, Math.floor(Number(v) || 0))).filter((v) => v > 0)
    : FLEET_PIDGETS_BACKOFF_SCHEDULE_MS;
  const idx = Math.max(0, Math.trunc(Number(attemptIdx) || 0));
  const parsedRetrySec = retryAfterSec !== null && retryAfterSec !== undefined && Number.isFinite(Number(retryAfterSec))
    ? Math.max(0, Math.ceil(Number(retryAfterSec)))
    : null;
  const retryAfterMs = parsedRetrySec !== null ? parsedRetrySec * 1000 : 0;

  if (retryAfterMs > safeBudget) {
    return {
      shouldWait: false,
      waitMs: 0,
      nextBudgetMs: safeBudget,
      reason: 'retry_after_exceeds_budget'
    };
  }
  if (idx >= schedule.length) {
    return {
      shouldWait: false,
      waitMs: 0,
      nextBudgetMs: safeBudget,
      reason: 'cooldown_schedule_exhausted'
    };
  }

  const baseWaitMs = Math.max(retryAfterMs, schedule[idx]);
  if (baseWaitMs <= 0 || baseWaitMs > safeBudget) {
    return {
      shouldWait: false,
      waitMs: 0,
      nextBudgetMs: safeBudget,
      reason: 'cooldown_budget_exhausted'
    };
  }

  const jitteredMs = Math.round(baseWaitMs * (1 + clampUnitRandom(randomFn) * COOLDOWN_JITTER_MAX_FRACTION));
  const waitMs = Math.min(safeBudget, Math.max(baseWaitMs, jitteredMs));
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (deadlineMs !== null && Number.isFinite(Number(deadlineMs))) {
    const remainingWallMs = Number(deadlineMs) - safeNow;
    if (remainingWallMs <= waitMs + COOLDOWN_DEADLINE_SAFETY_MS) {
      return {
        shouldWait: false,
        waitMs: 0,
        nextBudgetMs: safeBudget,
        reason: 'deadline_exceeded'
      };
    }
  }

  return {
    shouldWait: true,
    waitMs,
    nextBudgetMs: Math.max(0, safeBudget - waitMs),
    reason: 'cooldown_wait_probe'
  };
}

/**
 * Executes Pidgets chunks sequentially (`C=1`) with monotonic `1200-1500ms` pacing and bounded
 * HTTP 429 cooldown-wait + single-chunk (`C=1`) probe recovery.
 * Never fast-drains on a transient 429; defers remaining chunks cleanly on hard IP bans
 * (`Retry-After > remainingBudgetMs`) or cooldown budget/schedule exhaustion.
 */
export async function executeFleetCooldownChunkLoop({
  chunks,
  fetchSingleChunkFn,
  deferChunkFn,
  pidgetsBreaker,
  signal,
  effectiveSignal,
  deadlineMs,
  nowFn,
  randomFn,
  sleepFn,
  cooldownSleepFn,
  isDeadlineExceeded,
  hasRemainingBudget,
  cooldownState = null,
  paceMinMs = FLEET_PIDGETS_PACE_MIN_MS,
  paceMaxMs = FLEET_PIDGETS_PACE_MAX_MS,
  maxCooldownBudgetMs = FLEET_PIDGETS_MAX_COOLDOWN_BUDGET_MS,
  backoffScheduleMs = FLEET_PIDGETS_BACKOFF_SCHEDULE_MS
}) {
  const state = (cooldownState && typeof cooldownState === 'object')
    ? cooldownState
    : createFleetPidgetsCooldownState({ maxCooldownBudgetMs });

  const deferTailFrom = (startIdx, status, code, reason, isRateLimited = false, retryAfter = null, forensic429 = null) => {
    for (let j = startIdx; j < chunks.length; j++) {
      const remSlice = chunks[j];
      if (remSlice && remSlice.length > 0) {
        deferChunkFn(remSlice, 0, status, code, reason, isRateLimited, retryAfter, forensic429);
      }
    }
  };

  if (state.exhausted === true) {
    console.warn(`[Pidgets] Fleet shard cooldown already exhausted (reason=${state.exhaustedReason || 'cooldown_budget_exhausted'}, retryAfter=${state.lastRetryAfterSec ?? 'none'}s) — fast-deferring ${chunks.length} chunk(s) with 0 probes.`);
    deferTailFrom(0, 429, 'COOLDOWN_DEFERRED', state.exhaustedReason || 'cooldown_budget_exhausted', true, state.lastRetryAfterSec);
    return;
  }

  for (let idx = 0; idx < chunks.length; idx++) {
    if (signal?.aborted) break;
    const slice = chunks[idx];
    if (!slice || slice.length === 0) continue;
    if (isDeadlineExceeded()) {
      deferTailFrom(idx, 0, 'DEADLINE_EXCEEDED', 'deadline_exceeded', false, null);
      break;
    }

    if (state.lastRequestStartMs > 0) {
      const targetPaceMs = resolveSteadyFleetPaceMs({ paceMinMs, paceMaxMs, randomFn });
      const elapsedSincePrev = Math.max(0, nowFn() - state.lastRequestStartMs);
      const waitPaceMs = Math.max(0, targetPaceMs - elapsedSincePrev);
      if (waitPaceMs > 0) {
        if (!hasRemainingBudget(waitPaceMs)) {
          deferTailFrom(idx, 0, 'DEADLINE_EXCEEDED', 'deadline_exceeded', false, null);
          break;
        }
        try {
          await sleepFn(waitPaceMs, effectiveSignal);
        } catch (_) {
          if (signal?.aborted) break;
          deferTailFrom(idx, 0, 'DEADLINE_EXCEEDED', isDeadlineExceeded() ? 'deadline_exceeded' : 'aborted', false, null);
          break;
        }
      }
    }

    let chunkDone = false;
    while (!chunkDone) {
      if (signal?.aborted) break;
      if (isDeadlineExceeded()) {
        deferTailFrom(idx, 0, 'DEADLINE_EXCEEDED', 'deadline_exceeded', false, null);
        return;
      }

      state.lastRequestStartMs = nowFn();
      const outcome = await fetchSingleChunkFn(slice, { isCooldownProbe: state.cooldownAttempt > 0, chunkIdx: idx + 1 });
      if (outcome.ok) {
        if (state.cooldownAttempt > 0) {
          pidgetsBreaker?.recordSuccess?.(nowFn());
          state.cooldownAttempt = 0;
          state.lastRetryAfterSec = null;
        }
        chunkDone = true;
        break;
      }

      if (!outcome.isRateLimited) {
        chunkDone = true;
        break;
      }

      const plan = resolveFleetCooldownWaitPlan({
        attemptIdx: state.cooldownAttempt,
        retryAfterSec: outcome.retryAfter,
        remainingBudgetMs: state.remainingBudgetMs,
        scheduleMs: backoffScheduleMs,
        deadlineMs,
        nowMs: nowFn(),
        randomFn
      });
      const hdrSuffix = formatPidgets429TelemetrySuffix(outcome.forensic429);

      if (!plan.shouldWait) {
        state.exhausted = true;
        state.exhaustedReason = plan.reason;
        state.lastRetryAfterSec = outcome.retryAfter ?? state.lastRetryAfterSec;
        console.warn(`[Pidgets] Fleet cooldown-recovery exhausted (chunk=${idx + 1}/${chunks.length}, attempts=${state.cooldownAttempt}, reason=${plan.reason}, retryAfter=${outcome.retryAfter ?? 'none'}s${hdrSuffix}) — deferring remaining ${chunks.length - idx} chunk(s) to fresh Azure IPs.`);
        deferChunkFn(slice, outcome.attempts || 1, 429, outcome.code || 'HTTP_429', plan.reason, true, outcome.retryAfter, outcome.forensic429);
        deferTailFrom(idx + 1, 429, 'COOLDOWN_DEFERRED', plan.reason, true, outcome.retryAfter);
        return;
      }

      console.warn(`[Pidgets] Fleet 429 detected on chunk ${idx + 1}/${chunks.length} (probeAttempt=${state.cooldownAttempt + 1}, retryAfter=${outcome.retryAfter ?? 'none'}s${hdrSuffix}) — pausing ${plan.waitMs}ms (budget left: ${plan.nextBudgetMs}ms) before C=1 probe...`);
      state.remainingBudgetMs = plan.nextBudgetMs;
      state.cooldownAttempt += 1;
      state.lastRetryAfterSec = outcome.retryAfter ?? state.lastRetryAfterSec;
      try {
        await cooldownSleepFn(plan.waitMs, effectiveSignal);
      } catch (_) {
        if (signal?.aborted) return;
        const abortReason = isDeadlineExceeded() ? 'deadline_exceeded' : 'aborted';
        state.exhausted = true;
        state.exhaustedReason = abortReason;
        deferChunkFn(slice, outcome.attempts || 1, 429, 'DEADLINE_EXCEEDED', abortReason, true, outcome.retryAfter, outcome.forensic429);
        deferTailFrom(idx + 1, 429, 'DEADLINE_EXCEEDED', abortReason, true, outcome.retryAfter);
        return;
      }
      if (signal?.aborted) return;
      // Clear local breaker OPEN latch right before the single C=1 probe chunk (0 concurrent lanes exist).
      pidgetsBreaker?.reset?.();
    }
  }
}

