/**
 * scripts/lib/phase1b-work-batches.mjs
 *
 * Layer-6 Dynamic Phase-1B Work-Stealing Queue Orchestrator (`<= 418 NL`, 0 SCCs).
 * Coordinates non-blocking `batch_no = -1` leader seeding, split-index `SKIP LOCKED` claims,
 * per-chunk lease heartbeat fencing, zero-vortex `429`/`403` exit & backoff peer-handoff,
 * crash-safe settlement, between-batch wall-clock manifest stamping, and ad-hoc run cleanup.
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import {
  globalPidgetsCircuitBreaker,
  globalPinterestCircuitBreaker
} from '../../src/lib/circuit-breaker.mjs';
import { normalizePositiveIntList } from '../../src/lib/validators.mjs';
import { sleepAbortable, toIsoOrNull } from '../../src/utils.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { recordDailyPulseSoftWallClockHit } from './keyword-fleet-manifest.mjs';
import { resolvePhase1BEmptyAnnotationRetryConfig } from './keyword-velocity-hydrate.mjs';
import { PHASE1B_SOFT_WALL_CLOCK_MS, inspectAndFlushVelocitySlice } from './keyword-velocity-phase1b.mjs';
import {
  PHASE1B_BATCH_LEASE_SECONDS,
  MAX_PHASE1B_BATCH_ATTEMPTS,
  MAX_PHASE1B_BATCH_REQUEUES,
  VALID_PHASE1B_MODES,
  resolveAdaptivePhase1BBatchSize,
  ensurePhase1BWorkBatchesSeeded,
  claimNextPhase1BWorkBatch,
  renewPhase1BWorkBatchLease,
  completePhase1BWorkBatch,
  requeuePhase1BWorkBatch,
  failPhase1BWorkBatch,
  peekNextPendingPhase1BBatch,
  inspectPhase1BRunQueueSummary,
  cleanupPhase1BWorkBatchesForRun
} from './phase1b-work-batches-sql.mjs';

export { cleanupPhase1BWorkBatchesForRun, inspectPhase1BRunQueueSummary };

function isBreakerOpen(breaker) {
  if (!breaker || typeof breaker !== 'object') return false;
  if (typeof breaker.isOpen === 'function') return Boolean(breaker.isOpen());
  return breaker.getState?.()?.state === 'OPEN';
}

async function stampBetweenBatchWallClock(sql, { runKey, hasManifestKey, workerIndex, logPrefix, totals }) {
  if (!hasManifestKey) {
    totals.softWallClockHit = true;
    return;
  }
  let summary = null;
  try {
    summary = await inspectPhase1BRunQueueSummary(sql, runKey);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`${logPrefix} Between-batch queue summary warning: ${err?.message || String(err)}`);
  }
  if (summary && summary.wasSeeded && summary.unfinishedBatches === 0 && summary.unfinishedPins === 0) return;
  totals.softWallClockHit = true;
  const unfinishedPins = summary ? Math.max(0, Number(summary.unfinishedPins) || 0) : 0;
  if (unfinishedPins > 0) totals.remainingCount += unfinishedPins;
  try {
    await recordDailyPulseSoftWallClockHit(sql, { manifestKey: runKey, workerIndex, remainingCount: unfinishedPins });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`${logPrefix} Between-batch wall-clock manifest stamp warning: ${err?.message || String(err)}`);
  }
}

function resolveRequeueErrorTag({ pidgetsOpen, wwwOpen, batchRes, signal }) {
  if (pidgetsOpen) return 'pidgets_circuit_open';
  if (batchRes?.pidgetsWafBlocked) return 'pidgets_waf_403';
  if (batchRes?.pidgetsRateLimited) return 'pidgets_rate_limited';
  if (Number(batchRes?.deepTransientSkipCount || 0) > 0 && (wwwOpen || batchRes?.deepRateLimited)) {
    return wwwOpen ? 'www_circuit_open' : 'www_rate_limited';
  }
  if (batchRes?.softWallClockHit) return 'soft_wall_clock_hit';
  if (signal?.aborted) return 'worker_aborted';
  return 'transient_deferred';
}

function accumulateBatchTotals(totals, assignedCount, batchRes, remainingCount) {
  totals.batchesClaimed += 1;
  totals.assignedPinCount += assignedCount;
  totals.enrichedCount += Number(batchRes?.enrichedCount || 0);
  totals.unifiedDbSynced += Number(batchRes?.unifiedDbSynced || 0);
  totals.cachedCount += Number(batchRes?.cachedCount || 0);
  totals.fetchedCount += Number(batchRes?.fetchedCount || 0);
  totals.deadCount += Number(batchRes?.deadCount || 0);
  totals.terminalSkippedCount += Number(batchRes?.terminalSkippedCount || 0);
  totals.skippedSameDayCount += Number(batchRes?.skippedSameDayCount || 0);
  totals.sameDayAttemptSkippedCount += Number(batchRes?.sameDayAttemptSkippedCount || 0);
  totals.stampedStubCount += Number(batchRes?.stampedStubCount || 0);
  totals.transientDeferredCount += Number(batchRes?.transientDeferredCount || 0);
  if (remainingCount > 0) totals.remainingCount += remainingCount;
  if (batchRes?.softWallClockHit) totals.softWallClockHit = true;
}

/**
 * Runs the dynamic Phase-1B work-stealing worker loop: non-blocking sentinel seeding,
 * split-index `SKIP LOCKED` claims, lease-fenced streaming inspection/flush, and crash-safe settlement.
 */
export async function runPhase1BDynamicQueueWorker({
  sql, mode = 'keyword_sweep', cfg = {}, context, sliceLabel, logPrefix = '[Velocity]',
  workspaceId = null, folderId = null, defaultKeywordId = null, scopedKeywordIds = null,
  targetTerms = null, includeStandalonePools = true, hydrationScope = null,
  retryConfig = null, signal = null, inspectOptions = null
} = {}) {
  const totals = {
    assignedPinCount: 0, enrichedCount: 0, unifiedDbSynced: 0, cachedCount: 0,
    fetchedCount: 0, deadCount: 0, terminalSkippedCount: 0, skippedSameDayCount: 0,
    sameDayAttemptSkippedCount: 0, stampedStubCount: 0, transientDeferredCount: 0,
    softWallClockHit: false, remainingCount: 0, batchesClaimed: 0
  };
  if (typeof sql !== 'function' || signal?.aborted) return totals;

  const cleanMode = VALID_PHASE1B_MODES.has(String(mode || '').trim()) ? String(mode).trim() : 'keyword_sweep';
  const cleanWid = toPositiveIntOrNull(workspaceId ?? cfg?.workspaceIdInput);
  const cleanFid = toPositiveIntOrNull(folderId ?? cfg?.folderIdInput);
  const scopedKwList = Array.isArray(scopedKeywordIds) ? normalizePositiveIntList(scopedKeywordIds) : [];
  const cleanKid = toPositiveIntOrNull(
    defaultKeywordId ?? (cleanMode === 'pin_partition' ? (cfg?.keywordIdInput ?? scopedKwList[0]) : null)
  );
  const workerIndex = Number.isFinite(Number(cfg?.workerIndex)) ? Math.max(0, Math.trunc(Number(cfg.workerIndex))) : 0;
  const workerTotal = Math.max(1, Math.trunc(Number(cfg?.workerTotal) || 1));
  const cleanTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(cfg?.targetUtcDate || '').trim())
    ? String(cfg.targetUtcDate).trim()
    : null;
  const effectiveEnforceCap = (cfg?.enforceDailyFreshnessCap ?? inspectOptions?.enforceDailyFreshnessCap) === true;
  const effectiveRunStartedAt = toIsoOrNull(cfg?.runStartedAt ?? inspectOptions?.runStartedAt);
  const rawManifestKey = String(cfg?.manifestKey || '').trim().slice(0, 255);
  const explicitRunKey = String(cfg?.runKey ?? process.env.PHASE1B_RUN_KEY ?? '').trim().slice(0, 255);
  const hasManifestKey = Boolean(rawManifestKey);
  const adhocSuffix = process.env.GITHUB_RUN_ID
    ? String(process.env.GITHUB_RUN_ID).trim()
    : (workerTotal > 1 ? (cleanTargetUtcDate || new Date().toISOString().slice(0, 10)) : String(process.pid));
  const runKey = (
    rawManifestKey ||
    explicitRunKey ||
    `adhoc-p1b:${cleanMode}:w${cleanWid ?? 'all'}:f${cleanFid ?? 'all'}:k${cleanKid ?? 'all'}:${adhocSuffix}`
  ).slice(0, 255);
  const claimedBy = `w${workerIndex + 1}/${workerTotal}:${process.env.GITHUB_RUN_ID || process.pid}`.slice(0, 96);
  const maxCatalogInspect = Number.isFinite(Number(cfg?.maxCatalogInspect)) && Number(cfg.maxCatalogInspect) > 0
    ? Math.trunc(Number(cfg.maxCatalogInspect))
    : 0;
  const effectiveRetryConfig = retryConfig && typeof retryConfig === 'object'
    ? retryConfig
    : await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: cleanWid, logPrefix });
  const rawSoftWall = cfg?.softWallClockMs;
  const resolvedWallMs = rawSoftWall !== null && rawSoftWall !== undefined
    ? Math.max(0, Number(rawSoftWall) || 0)
    : clampInt(process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS, PHASE1B_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000);
  const deadlineMs = Number.isFinite(resolvedWallMs) && resolvedWallMs > 0 ? (Date.now() + resolvedWallMs) : null;
  const safeLeaseSec = clampInt(cfg?.leaseSeconds, PHASE1B_BATCH_LEASE_SECONDS, 30, 3600);
  const renewIntervalMs = cfg?.leaseRenewIntervalMs !== undefined
    ? Math.max(0, Math.trunc(Number(cfg.leaseRenewIntervalMs) || 0))
    : Math.min(30_000, Math.max(1_000, Math.floor((safeLeaseSec * 1000) / 3)));

  const activePidgetsBreaker = inspectOptions?.circuitBreaker ?? globalPidgetsCircuitBreaker;
  const activeWwwBreaker = globalPinterestCircuitBreaker;
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
  const baseBackoffMs = cfg?.requeueBackoffMs !== undefined
    ? Math.max(0, Math.trunc(Number(cfg.requeueBackoffMs) || 0))
    : (isTest ? 25 : 1000);
  const localPeerGraceMs = cfg?.localPeerGraceMs !== undefined
    ? Math.max(0, Math.trunc(Number(cfg.localPeerGraceMs) || 0))
    : (isTest ? 25 : 2000);
  const maxLocalNoProgress = clampInt(cfg?.maxLocalNoProgressRetries, 2, 1, 5);

  const excludedUntilByBatchId = new Map();
  const zeroProgressClaimsByBatchId = new Map();
  const abandonedBatchIds = new Set();

  let workerErr = null;
  let cleanupFatalErr = null;
  try {
    await ensurePhase1BWorkBatchesSeeded(sql, {
      runKey, hasManifestKey, mode: cleanMode, workspaceId: cleanWid, folderId: cleanFid,
      keywordId: cleanKid, scopedKeywordIds, targetTerms, targetUtcDate: cleanTargetUtcDate,
      includeStandalonePools, enforceDailyFreshnessCap: effectiveEnforceCap, runStartedAt: effectiveRunStartedAt,
      skipSameDayUtc: cfg?.skipSameDayUtc, force: cfg?.force, forceDeep: cfg?.forceDeep,
      emptyAnnotationRetryEnabled: effectiveRetryConfig.emptyAnnotationRetryEnabled,
      emptyAnnotationRetryDays: effectiveRetryConfig.emptyAnnotationRetryDays,
      maxCatalogInspect, workerTotal, claimedBy, signal, deadlineMs,
      ...(cfg?.seedPollMs !== undefined ? { seedPollMs: cfg.seedPollMs } : {}),
      ...(cfg?.maxSeedWaitMs !== undefined ? { maxSeedWaitMs: cfg.maxSeedWaitMs } : {})
    });

    while (true) {
      if (signal?.aborted) break;
      if (deadlineMs !== null && Date.now() >= deadlineMs) {
        await stampBetweenBatchWallClock(sql, { runKey, hasManifestKey, workerIndex, logPrefix, totals });
        break;
      }
      if (isBreakerOpen(activePidgetsBreaker)) break;

      const loopNow = Date.now();
      for (const [bid, until] of excludedUntilByBatchId.entries()) {
        if (until <= loopNow) excludedUntilByBatchId.delete(bid);
      }
      const excludeBatchIds = Array.from(new Set([...excludedUntilByBatchId.keys(), ...abandonedBatchIds]));

      const wb = await claimNextPhase1BWorkBatch(sql, {
        runKey, claimedBy, leaseToken: crypto.randomUUID(), leaseSeconds: safeLeaseSec, excludeBatchIds
      });
      if (!wb) {
        const nextPendingAtMs = await peekNextPendingPhase1BBatch(sql, runKey, Array.from(abandonedBatchIds));
        if (nextPendingAtMs === null) break;
        const nowMs = Date.now();
        let minExcludedUntil = Infinity;
        for (const until of excludedUntilByBatchId.values()) {
          if (until > nowMs && until < minExcludedUntil) minExcludedUntil = until;
        }
        const wakeTargetMs = nextPendingAtMs > nowMs
          ? nextPendingAtMs
          : (Number.isFinite(minExcludedUntil) ? minExcludedUntil : null);
        if (wakeTargetMs === null) break;
        if (deadlineMs !== null && wakeTargetMs >= deadlineMs) {
          await stampBetweenBatchWallClock(sql, { runKey, hasManifestKey, workerIndex, logPrefix, totals });
          break;
        }
        const maxWait = deadlineMs !== null ? Math.max(1, deadlineMs - nowMs) : 15_000;
        const sleepMs = Math.max(10, Math.min(15_000, maxWait, wakeTargetMs - nowMs + 15));
        try {
          await sleepAbortable(sleepMs, signal);
        } catch (sleepErr) {
          if (signal?.aborted) break;
          throw sleepErr;
        }
        continue;
      }

      const wbId = toPositiveIntOrNull(wb.batch_id);
      const rawPinIds = Array.isArray(wb.pin_ids) ? wb.pin_ids.map((id) => String(id ?? '').trim()).filter(Boolean) : [];
      if (rawPinIds.length === 0) {
        await completePhase1BWorkBatch(sql, { batchId: wb.batch_id, leaseToken: wb.lease_token });
        continue;
      }

      const batchPins = rawPinIds.map((pin_id) => (cleanKid !== null ? { pin_id, keyword_id: cleanKid } : { pin_id }));
      let batchSettled = false;
      try {
        const batchRes = await inspectAndFlushVelocitySlice({
          sql, pins: batchPins, context,
          sliceLabel: sliceLabel ? `${sliceLabel} [batch #${wb.batch_no}]` : `Phase 1B Batch #${wb.batch_no}`,
          workspaceId: cleanWid, logPrefix, defaultKeywordId: cleanKid, signal, deadlineMs,
          softWallClockMs: resolvedWallMs, manifestKey: hasManifestKey ? runKey : null,
          workerIndex, targetUtcDate: cleanTargetUtcDate,
          enforceDailyFreshnessCap: effectiveEnforceCap, runStartedAt: effectiveRunStartedAt, inspectOptions,
          retryConfig: effectiveRetryConfig, hydrationScope,
          renewLeaseFn: () => renewPhase1BWorkBatchLease(sql, {
            batchId: wb.batch_id, leaseToken: wb.lease_token, leaseSeconds: safeLeaseSec
          }),
          leaseRenewIntervalMs: renewIntervalMs,
          alwaysRenewBeforeFlush: Boolean(cfg?.alwaysRenewBeforeFlush)
        });

        if (batchRes?.leaseLost === true) {
          batchSettled = true;
          console.warn(`${logPrefix} Lease fencing lost on batch #${wb.batch_no} (batch_id=${wb.batch_id}) — skipping settlement & telemetry.`);
          continue;
        }

        const remainingPinIds = Array.isArray(batchRes?.deferredPinIds) ? batchRes.deferredPinIds : [];
        const pidgetsOpen = isBreakerOpen(activePidgetsBreaker) || batchRes?.pidgetsBreakerOpen === true;
        const wwwOpen = isBreakerOpen(activeWwwBreaker) || batchRes?.wwwBreakerOpen === true;
        const workerIpBlocked = Boolean(
          pidgetsOpen ||
          batchRes?.pidgetsRateLimited === true ||
          batchRes?.pidgetsWafBlocked === true ||
          (Number(batchRes?.deepTransientSkipCount || 0) > 0 && (wwwOpen || batchRes?.deepRateLimited === true))
        );
        const shouldStopWorker = Boolean(workerIpBlocked || batchRes?.softWallClockHit || signal?.aborted);

        let transitionOk = false;
        if (remainingPinIds.length === 0) {
          transitionOk = await completePhase1BWorkBatch(sql, { batchId: wb.batch_id, leaseToken: wb.lease_token });
          batchSettled = true;
        } else if (Number(wb.requeue_count || 0) + 1 < MAX_PHASE1B_BATCH_REQUEUES) {
          const errTag = resolveRequeueErrorTag({ pidgetsOpen, wwwOpen, batchRes, signal });
          const isPidgetsBlocked = Boolean(pidgetsOpen || batchRes?.pidgetsRateLimited || batchRes?.pidgetsWafBlocked);
          const nextBackoffMs = (batchRes?.softWallClockHit || signal?.aborted)
            ? 0
            : (isPidgetsBlocked
                ? (5_000 + Math.floor(Math.random() * 10_001))
                : (shouldStopWorker
                    ? 0
                    : Math.min(15_000, baseBackoffMs * (2 ** Math.min(4, Math.max(0, Math.trunc(Number(wb.requeue_count) || 0)))))));
          transitionOk = await requeuePhase1BWorkBatch(sql, {
            batchId: wb.batch_id, leaseToken: wb.lease_token, remainingPinIds, lastError: errTag, backoffMs: nextBackoffMs
          });
          batchSettled = true;
          if (!shouldStopWorker && wbId !== null) {
            if (Number(batchRes?.enrichedCount || 0) === 0) {
              const nextZero = (zeroProgressClaimsByBatchId.get(wbId) || 0) + 1;
              zeroProgressClaimsByBatchId.set(wbId, nextZero);
              if (nextZero >= maxLocalNoProgress) abandonedBatchIds.add(wbId);
              else excludedUntilByBatchId.set(wbId, Date.now() + Math.max(nextBackoffMs, localPeerGraceMs));
            } else {
              zeroProgressClaimsByBatchId.set(wbId, 0);
              excludedUntilByBatchId.set(wbId, Date.now() + Math.max(nextBackoffMs, localPeerGraceMs));
            }
          }
        } else {
          transitionOk = await failPhase1BWorkBatch(sql, {
            batchId: wb.batch_id, leaseToken: wb.lease_token, remainingPinIds, lastError: 'max_requeues_exceeded'
          });
          batchSettled = true;
        }

        if (!transitionOk) {
          console.warn(`${logPrefix} Lease fencing rejected settlement on batch #${wb.batch_no} (batch_id=${wb.batch_id}) — skipping duplicate telemetry.`);
          if (shouldStopWorker) break;
          continue;
        }

        accumulateBatchTotals(totals, batchPins.length, batchRes, remainingPinIds.length);
        if (shouldStopWorker) break;
      } catch (batchErr) {
        if (!batchSettled) {
          const isAbort = Boolean(signal?.aborted || batchErr?.name === 'AbortError');
          const errCode = String(batchErr?.code || batchErr?.name || 'batch_worker_error').trim().slice(0, 120);
          const crashTag = `crash:${errCode}`.slice(0, 240);
          const exhaustedAttempts = !isAbort && Number(wb.attempt_count || 0) >= MAX_PHASE1B_BATCH_ATTEMPTS;
          const exhaustedRequeues = Number(wb.requeue_count || 0) + 1 >= MAX_PHASE1B_BATCH_REQUEUES;
          try {
            if (exhaustedAttempts || exhaustedRequeues) {
              await failPhase1BWorkBatch(sql, {
                batchId: wb.batch_id, leaseToken: wb.lease_token, remainingPinIds: rawPinIds,
                lastError: exhaustedAttempts ? `max_attempts_exceeded:${errCode}`.slice(0, 240) : crashTag
              });
            } else {
              await requeuePhase1BWorkBatch(sql, {
                batchId: wb.batch_id, leaseToken: wb.lease_token, remainingPinIds: rawPinIds,
                lastError: crashTag, backoffMs: 0, penalizeAttempt: !isAbort
              });
            }
          } catch (settleErr) {
            console.warn(`${logPrefix} Phase 1B crash settlement warning for batch #${wb.batch_no}: ${settleErr?.message || String(settleErr)}`);
          }
        }
        throw batchErr;
      }
    }
  } catch (err) {
    workerErr = err;
  } finally {
    if (!hasManifestKey && workerTotal <= 1) {
      try {
        await cleanupPhase1BWorkBatchesForRun(sql, runKey);
      } catch (err) {
        if (isFatalPgSqlError(err)) cleanupFatalErr = err;
        else console.warn(`${logPrefix} Ad-hoc Phase 1B work-batch cleanup warning: ${err?.message || String(err)}`);
      }
    }
  }
  if (workerErr) {
    if (cleanupFatalErr) {
      console.error(`${logPrefix} Secondary fatal Phase 1B cleanup error (preserving primary error): ${cleanupFatalErr?.message || String(cleanupFatalErr)}`);
    }
    throw workerErr;
  }
  if (cleanupFatalErr) throw cleanupFatalErr;

  return totals;
}

export {
  ensurePhase1BWorkBatchesSeeded as ensurePhase1BWorkBatchesSeededForTest,
  claimNextPhase1BWorkBatch as claimNextPhase1BWorkBatchForTest,
  renewPhase1BWorkBatchLease as renewPhase1BWorkBatchLeaseForTest,
  completePhase1BWorkBatch as completePhase1BWorkBatchForTest,
  requeuePhase1BWorkBatch as requeuePhase1BWorkBatchForTest,
  failPhase1BWorkBatch as failPhase1BWorkBatchForTest,
  peekNextPendingPhase1BBatch as peekNextPendingPhase1BBatchForTest,
  resolveAdaptivePhase1BBatchSize as resolveAdaptivePhase1BBatchSizeForTest
};
