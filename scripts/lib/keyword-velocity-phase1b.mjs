/**
 * scripts/lib/keyword-velocity-phase1b.mjs
 *
 * Phase 1B streaming concurrent pin inspection (250–500 pin batches) with Pass 2 O(1) PK chunk
 * hydration, configurable soft wall-clock exit (80m default, 110m overnight), same-day UTC skip
 * preservation, and incremental Unified PostgreSQL flush.
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { createFleetPidgetsCooldownState } from '../../src/core/pinterest/pin-pidgets-cooldown.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { clampInt } from './fleet-matrix.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import {
  resolvePhase1BEmptyAnnotationRetryConfig,
  hydratePhase1BChunkPins
} from './keyword-velocity-hydrate.mjs';
import {
  recordDailyPulseSoftWallClockHit,
  recordDailyPulseTransientDeferrals
} from './keyword-fleet-manifest.mjs';

export const PHASE1B_SOFT_WALL_CLOCK_MS = 80 * 60 * 1000;

/**
 * Canonical Phase 1B shard exit-code predicate shared across Modes A, B, and C.
 * Exits non-zero on total Phase 1A failure or unexcused zero-enrichment hard failure,
 * while cleanly exiting 0 on soft wall-clock handoffs or transient Pidgets-429 deferrals.
 */
export function shouldFailVelocitySliceExit({
  phase1aFailed = false,
  softWallClockHit = false,
  transientDeferredCount = 0,
  assignedPinCount = 0,
  enrichedCount = 0,
  aborted = false
} = {}) {
  if (aborted) return false;
  if (phase1aFailed) return true;
  const deferred = Number.isFinite(Number(transientDeferredCount)) ? Number(transientDeferredCount) : 0;
  return !softWallClockHit && deferred === 0 && assignedPinCount > 0 && enrichedCount === 0;
}
const DEFAULT_STREAM_FLUSH_BATCH_SIZE = 350;
const DAILY_PULSE_MANIFEST_CACHE_KIND = 'daily_pulse_manifest';

async function recordDailyPulseStampedStubTelemetry(sql, {
  manifestKey = '', workerIndex = null, stampedStubCount = 0, sameDayAttemptSkippedCount = 0, targetUtcDate = null
} = {}) {
  const cleanKey = String(manifestKey || '').trim().slice(0, 255);
  const safeStamped = Math.min(100_000_000, Math.max(0, Math.trunc(Number(stampedStubCount) || 0)));
  const safeAttemptSkipped = Math.min(100_000_000, Math.max(0, Math.trunc(Number(sameDayAttemptSkippedCount) || 0)));
  if (typeof sql !== 'function' || !cleanKey || (safeStamped <= 0 && safeAttemptSkipped <= 0)) return false;
  const parsedWorker = workerIndex !== null && workerIndex !== undefined && Number.isFinite(Number(workerIndex))
    ? Math.max(0, Math.trunc(Number(workerIndex)))
    : null;
  const cleanTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(targetUtcDate || '').trim())
    ? String(targetUtcDate).trim()
    : null;
  const patch = {
    ...(cleanTargetUtcDate ? { target_utc_date: cleanTargetUtcDate } : {}),
    stamped_stub_count: safeStamped,
    same_day_attempt_skipped_count: safeAttemptSkipped,
    stamped_stub_worker: parsedWorker,
    stamped_stub_at: new Date().toISOString()
  };
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (${DAILY_PULSE_MANIFEST_CACHE_KIND}, 'GL', ${cleanKey}, ${jsonbParam(sql, patch)}, NOW() + INTERVAL '24 hours', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = (
        (CASE WHEN jsonb_typeof(trends_cache.payload) = 'object' THEN trends_cache.payload ELSE '{}'::jsonb END)
        || EXCLUDED.payload
        || jsonb_build_object(
          'stamped_stub_count',
          LEAST(
            999999999::bigint,
            (CASE WHEN (trends_cache.payload->>'stamped_stub_count') ~ '^[0-9]{1,9}$'
              THEN (trends_cache.payload->>'stamped_stub_count')::bigint
              ELSE 0::bigint END) + ${safeStamped}::bigint
          )::int,
          'same_day_attempt_skipped_count',
          LEAST(
            999999999::bigint,
            (CASE WHEN (trends_cache.payload->>'same_day_attempt_skipped_count') ~ '^[0-9]{1,9}$'
              THEN (trends_cache.payload->>'same_day_attempt_skipped_count')::bigint
              ELSE 0::bigint END) + ${safeAttemptSkipped}::bigint
          )::int
        )
      ),
      updated_at = NOW();
  `;
  return true;
}

export {
  resolvePhase1BEmptyAnnotationRetryConfig as resolvePhase1BEmptyAnnotationRetryConfigForTest,
  recordDailyPulseStampedStubTelemetry as recordDailyPulseStampedStubTelemetryForTest
};

/**
 * Shared Phase 1B workspace settings lookup, Pass 2 chunked PK hydration (250–500 pin batches),
 * streaming concurrent pin inspection, configurable soft wall-clock exit, and incremental PG flush.
 */
export async function inspectAndFlushVelocitySlice({
  sql, pins, context, sliceLabel, workspaceId = null,
  logPrefix = '[Velocity]', defaultKeywordId = null, signal = null,
  streamBatchSize = null, softWallClockMs = null, deadlineMs = null,
  manifestKey = null, workerIndex = null, targetUtcDate = null, inspectOptions = null,
  retryConfig = null, hydrationScope = null
}) {
  const effectiveTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(targetUtcDate ?? inspectOptions?.targetUtcDate ?? '').trim())
    ? String(targetUtcDate ?? inspectOptions?.targetUtcDate).trim()
    : null;
  const {
    emptyAnnotationRetryEnabled,
    emptyAnnotationRetryDays
  } = retryConfig && typeof retryConfig === 'object'
    ? retryConfig
    : await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId, logPrefix });
  const effectiveBatchSize = clampInt(
    streamBatchSize ?? process.env.PHASE1B_STREAM_BATCH_SIZE ?? process.env.BATCH_SIZE,
    DEFAULT_STREAM_FLUSH_BATCH_SIZE, 250, 500
  );
  const resolvedWallMs = softWallClockMs !== null && softWallClockMs !== undefined
    ? Number(softWallClockMs)
    : clampInt(process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS, PHASE1B_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000);
  const effectiveDeadlineMs = Number.isFinite(Number(deadlineMs)) && Number(deadlineMs) > 0
    ? Number(deadlineMs)
    : (Number.isFinite(resolvedWallMs) && resolvedWallMs > 0 ? (Date.now() + resolvedWallMs) : null);

  const shardCooldownState = (inspectOptions && typeof inspectOptions === 'object' && inspectOptions.pidgetsCooldownState)
    ? inspectOptions.pidgetsCooldownState
    : createFleetPidgetsCooldownState();
  const enrichedList = [];
  let unifiedDbSynced = 0;
  let cachedCount = 0;
  let fetchedCount = 0;
  let deadCount = 0;
  let skippedSameDayCount = 0;
  let sameDayAttemptSkippedCount = 0;
  let stampedStubCount = 0;
  let transientDeferredCount = 0;
  let softWallClockHit = false;
  let processedPins = 0;

  for (let offset = 0; offset < pins.length; offset += effectiveBatchSize) {
    if (signal?.aborted) break;
    if (effectiveDeadlineMs && Date.now() >= effectiveDeadlineMs) {
      softWallClockHit = true;
      console.warn(`${logPrefix} Soft wall-clock budget reached after ${processedPins}/${pins.length} pins — exiting cleanly for bounded resume.`);
      break;
    }

    const rawChunkPins = pins.slice(offset, offset + effectiveBatchSize);
    const chunkPins = await hydratePhase1BChunkPins(sql, rawChunkPins, {
      workspaceId,
      folderId: hydrationScope?.folderId ?? context?.folder_id ?? null,
      keywordIds: hydrationScope?.keywordIds ?? null,
      targetTerms: hydrationScope?.targetTerms ?? null,
      includeSerpKeywordIds: hydrationScope?.includeSerpKeywordIds ?? Boolean(context?.is_global_fleet || context?.folder_id),
      signal
    });
    if (signal?.aborted) break;
    const chunkLabel = pins.length > effectiveBatchSize
      ? `${sliceLabel} [${offset + 1}-${offset + rawChunkPins.length}/${pins.length}]`
      : sliceLabel;
    const chunkStats = {
      deadlineSkipped: 0,
      deadlineHit: false,
      pidgetsTransientSkipCount: 0,
      deepTransientSkipCount: 0,
      sameDayAttemptSkippedCount: 0,
      stampedStubCount: 0
    };
    const chunkEnriched = await inspectPinsConcurrently(chunkPins, context, chunkLabel, {
      ...(inspectOptions && typeof inspectOptions === 'object' ? inspectOptions : {}),
      ...(effectiveTargetUtcDate ? { targetUtcDate: effectiveTargetUtcDate } : {}),
      pidgetsCooldownState: shardCooldownState,
      signal,
      deadlineMs: effectiveDeadlineMs,
      emptyAnnotationRetryEnabled,
      emptyAnnotationRetryDays,
      statsOut: chunkStats
    });
    processedPins += Math.max(0, rawChunkPins.length - chunkStats.deadlineSkipped);
    const chunkTransientDeferredCount =
      Math.max(0, Math.trunc(Number(chunkStats.pidgetsTransientSkipCount) || 0)) +
      Math.max(0, Math.trunc(Number(chunkStats.deepTransientSkipCount) || 0));
    transientDeferredCount += chunkTransientDeferredCount;

    const flushableEnriched = [];
    const sameDayPinIds = new Set();
    for (const rec of chunkEnriched) {
      const isSameDayAttemptSkipped = rec?.same_day_attempt_skipped === true;
      const isStampedStub = !isSameDayAttemptSkipped && Boolean(rec?.scrape_failed === true && rec?.extra_meta?.hydration_attempted_utc);
      if (isSameDayAttemptSkipped) {
        sameDayAttemptSkippedCount += 1;
      } else if (isStampedStub) {
        stampedStubCount += 1;
      } else if (rec?.from_hydration_cache) {
        cachedCount += 1;
      } else {
        fetchedCount += 1;
      }
      if (rec?.is_deleted) deadCount += 1;
      if (rec?.skip_db_flush === true) {
        skippedSameDayCount += 1;
        sameDayPinIds.add(String(rec.pin_id));
      } else {
        flushableEnriched.push(rec);
      }
      enrichedList.push({
        pin_id: rec.pin_id,
        from_hydration_cache: Boolean(rec.from_hydration_cache),
        same_day_attempt_skipped: isSameDayAttemptSkipped,
        stamped_stub: isStampedStub,
        is_deleted: Boolean(rec.is_deleted)
      });
    }

    const flushableCandidates = sameDayPinIds.size > 0
      ? chunkPins.filter((p) => !sameDayPinIds.has(String(p?.pin_id)))
      : chunkPins;
    if (flushableCandidates.length > 0 && flushableEnriched.length > 0) {
      unifiedDbSynced += await flushToUnifiedPostgres(
        buildUnifiedSyncList(flushableCandidates, flushableEnriched, defaultKeywordId),
        context,
        signal,
        { sql, workspaceId }
      );
    }

    if (chunkStats.deadlineHit || (effectiveDeadlineMs && Date.now() >= effectiveDeadlineMs && offset + rawChunkPins.length < pins.length)) {
      softWallClockHit = true;
      console.warn(`${logPrefix} Soft wall-clock budget reached after streaming flush (${processedPins}/${pins.length} pins) — exiting cleanly.`);
      break;
    }
  }

  if (stampedStubCount > 0 || sameDayAttemptSkippedCount > 0) {
    console.log(
      `${logPrefix} Stamped-stub telemetry: newly_stamped=${stampedStubCount}, ` +
      `same_day_attempt_skipped=${sameDayAttemptSkippedCount} (cached=${cachedCount}, fetched=${fetchedCount}).`
    );
  }

  const remainingCount = Math.max(0, pins.length - processedPins);
  const hasStampedStubTelemetry = stampedStubCount > 0 || sameDayAttemptSkippedCount > 0;
  if ((softWallClockHit || transientDeferredCount > 0 || hasStampedStubTelemetry) && typeof sql === 'function') {
    const effectiveManifestKey = String(manifestKey ?? process.env.MANIFEST_KEY ?? '').trim();
    const resolvedWorkerIdx = workerIndex ?? process.env.WORKER_INDEX ?? null;
    if (effectiveManifestKey) {
      if (softWallClockHit) {
        await recordDailyPulseSoftWallClockHit(sql, {
          manifestKey: effectiveManifestKey,
          workerIndex: resolvedWorkerIdx,
          remainingCount
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn(`${logPrefix} Soft wall-clock manifest stamp warning:`, redactSecrets(err?.message || String(err)));
        });
      }
      if (transientDeferredCount > 0) {
        await recordDailyPulseTransientDeferrals(sql, {
          manifestKey: effectiveManifestKey,
          workerIndex: resolvedWorkerIdx,
          deferredCount: transientDeferredCount
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn(`${logPrefix} Transient deferral manifest stamp warning:`, redactSecrets(err?.message || String(err)));
        });
      }
      if (hasStampedStubTelemetry) {
        await recordDailyPulseStampedStubTelemetry(sql, {
          manifestKey: effectiveManifestKey,
          workerIndex: resolvedWorkerIdx,
          stampedStubCount,
          sameDayAttemptSkippedCount,
          targetUtcDate: effectiveTargetUtcDate
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn(`${logPrefix} Stamped-stub manifest telemetry warning:`, redactSecrets(err?.message || String(err)));
        });
      }
    }
  }

  return {
    enrichedList,
    enrichedCount: enrichedList.length,
    unifiedDbSynced,
    cachedCount,
    fetchedCount,
    deadCount,
    skippedSameDayCount,
    sameDayAttemptSkippedCount,
    stampedStubCount,
    transientDeferredCount,
    softWallClockHit,
    remainingCount
  };
}
