/**
 * scripts/lib/keyword-velocity-phase1b.mjs
 *
 * Phase 1B streaming concurrent pin inspection (250–500 pin batches),
 * configurable soft wall-clock exit (80m default, 110m overnight), same-day UTC skip preservation,
 * and incremental Unified PostgreSQL flush (`<= 160 NL`).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { clampInt } from './fleet-matrix.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import {
  recordDailyPulseSoftWallClockHit,
  recordDailyPulseTransientDeferrals
} from './keyword-fleet-manifest.mjs';

export const PHASE1B_SOFT_WALL_CLOCK_MS = 80 * 60 * 1000;
const DEFAULT_STREAM_FLUSH_BATCH_SIZE = 350;

/**
 * Resolves effective Phase 1B empty-annotation retry config for a single workspace or globally
 * (`workspaceId === null`): uses `COALESCE(BOOL_OR(...), FALSE)` so 0 active workspaces resolve
 * to `false` (preserving fail-open `true` ONLY on transient DB failure) and filters `MIN(days)`
 * strictly over retry-enabled workspaces so disabled workspaces cannot drag down the window.
 */
async function resolvePhase1BEmptyAnnotationRetryConfig(sql, {
  workspaceId = null,
  logPrefix = '[Velocity]'
} = {}) {
  const cleanWorkspaceId = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  let wsSettings = null;
  if (cleanWorkspaceId !== null) {
    wsSettings = await getWorkspaceSettings(sql, cleanWorkspaceId).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`${logPrefix} Workspace ${cleanWorkspaceId} settings lookup warning:`, redactSecrets(err?.message || String(err)));
      return null;
    });
  } else if (typeof sql === 'function') {
    wsSettings = await sql`
      WITH ws_retry AS (
        SELECT
          COALESCE(
            CASE
              WHEN LOWER(COALESCE(ws.extraction_targets->>'empty_annotation_retry_enabled', '')) IN ('true', 'false')
              THEN (ws.extraction_targets->>'empty_annotation_retry_enabled')::boolean
              ELSE NULL
            END,
            TRUE
          ) AS retry_enabled,
          COALESCE(
            CASE
              WHEN (ws.extraction_targets->>'empty_annotation_retry_days') ~ '^[0-9]+$'
              THEN (ws.extraction_targets->>'empty_annotation_retry_days')::int
              ELSE NULL
            END,
            7
          ) AS retry_days
        FROM workspaces w
        LEFT JOIN workspace_settings ws ON ws.workspace_id = w.id
      )
      SELECT
        COALESCE(BOOL_OR(retry_enabled), FALSE) AS empty_annotation_retry_enabled,
        (MIN(retry_days) FILTER (WHERE retry_enabled = TRUE))::int AS empty_annotation_retry_days
      FROM ws_retry;
    `.then((rows) => rows?.[0] || null).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`${logPrefix} Global workspace settings lookup warning:`, redactSecrets(err?.message || String(err)));
      return null;
    });
  }
  return {
    emptyAnnotationRetryEnabled: normalizeEmptyAnnotationRetryEnabled(wsSettings?.empty_annotation_retry_enabled, true),
    emptyAnnotationRetryDays: normalizeEmptyAnnotationRetryDays(wsSettings?.empty_annotation_retry_days, 7)
  };
}

export { resolvePhase1BEmptyAnnotationRetryConfig as resolvePhase1BEmptyAnnotationRetryConfigForTest };

/**
 * Shared Phase 1B workspace settings lookup, streaming concurrent pin inspection (250–500 pin batches),
 * configurable soft wall-clock exit (80m default, 110m overnight), and incremental Unified PostgreSQL flush.
 */
export async function inspectAndFlushVelocitySlice({
  sql, pins, context, sliceLabel, workspaceId = null,
  logPrefix = '[Velocity]', defaultKeywordId = null, signal = null,
  streamBatchSize = null, softWallClockMs = null, deadlineMs = null,
  manifestKey = null, workerIndex = null, inspectOptions = null
}) {
  const {
    emptyAnnotationRetryEnabled,
    emptyAnnotationRetryDays
  } = await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId, logPrefix });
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

  const enrichedList = [];
  let unifiedDbSynced = 0;
  let cachedCount = 0;
  let fetchedCount = 0;
  let deadCount = 0;
  let skippedSameDayCount = 0;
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

    const chunkPins = pins.slice(offset, offset + effectiveBatchSize);
    const chunkLabel = pins.length > effectiveBatchSize
      ? `${sliceLabel} [${offset + 1}-${offset + chunkPins.length}/${pins.length}]`
      : sliceLabel;
    const chunkStats = { deadlineSkipped: 0, deadlineHit: false, pidgetsTransientSkipCount: 0 };
    const chunkEnriched = await inspectPinsConcurrently(chunkPins, context, chunkLabel, {
      ...(inspectOptions && typeof inspectOptions === 'object' ? inspectOptions : {}),
      signal,
      deadlineMs: effectiveDeadlineMs,
      emptyAnnotationRetryEnabled,
      emptyAnnotationRetryDays,
      statsOut: chunkStats
    });
    processedPins += Math.max(0, chunkPins.length - chunkStats.deadlineSkipped);
    transientDeferredCount += Math.max(0, Math.trunc(Number(chunkStats.pidgetsTransientSkipCount) || 0));

    const flushableEnriched = [];
    const sameDayPinIds = new Set();
    for (const rec of chunkEnriched) {
      if (rec?.from_hydration_cache) cachedCount += 1;
      else fetchedCount += 1;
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

    if (chunkStats.deadlineHit || (effectiveDeadlineMs && Date.now() >= effectiveDeadlineMs && offset + chunkPins.length < pins.length)) {
      softWallClockHit = true;
      console.warn(`${logPrefix} Soft wall-clock budget reached after streaming flush (${processedPins}/${pins.length} pins) — exiting cleanly.`);
      break;
    }
  }

  const remainingCount = Math.max(0, pins.length - processedPins);
  if ((softWallClockHit || transientDeferredCount > 0) && typeof sql === 'function') {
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
    transientDeferredCount,
    softWallClockHit,
    remainingCount
  };
}
