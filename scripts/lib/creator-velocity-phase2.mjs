/**
 * scripts/lib/creator-velocity-phase2.mjs
 *
 * Phase 2: 20-Worker `workspace_creator_tracked_pins` Pidgets Hydration
 *          (sharded via `shardModSql(sql, 'wctp.pin_id', workerIndex, workerTotal)`
 *          matching `idx_wctp_active_mod20`, skipping paused watchlisted creators)
 * Re-exports Mode B (`runSingleAccountSwarm`) from `./creator-velocity-swarm.mjs`.
 */

import {
  fetchPinsBatchFromPidgets,
  randomJitterMs,
  sleep
} from '../../src/core/pinterest/index.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import {
  shardModSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  PHASE2_PIDGETS_DEDUP_MINUTES,
  syncPinsToMasterCatalog
} from './creator-velocity-context.mjs';
import {
  resolveCreatorForceRefresh,
  buildCreatorPhase2FreshnessClause
} from './creator-velocity-velocity.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from './creator-velocity-pin-refresh.mjs';

export { runSingleAccountSwarm } from './creator-velocity-swarm.mjs';

/**
 * Fetches active tracked creator pins from `workspace_creator_tracked_pins`
 * sharded deterministically across 20 workers via `shardModSql` (`idx_wctp_active_mod20`),
 * skipping paused watchlisted creators for each tracked row's `workspace_id`.
 */
export async function fetchTrackedCreatorPinsForWorker(
  targetSql,
  {
    workerIndex = 0,
    workerTotal = 20,
    workspaceId = null,
    folderId = null,
    limit = 1000,
    excludePinIds = [],
    forceRefresh = false,
    pidgetsDedupMinutes = PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours = 18,
    emptyAnnotationRetryEnabled = true,
    emptyAnnotationRetryDays = 7
  } = {}
) {
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const maxLimit = Math.max(1, Math.min(50000, Number(limit) || 1000));
  const cleanExcludes = Array.isArray(excludePinIds) && excludePinIds.length > 0
    ? [...new Set(excludePinIds.map((p) => String(p || '').trim()).filter(Boolean))]
    : [];
  const excludeClause = cleanExcludes.length > 0
    ? targetSql`AND NOT (wctp.pin_id = ANY(${cleanExcludes}::text[]))`
    : targetSql``;
  const phase2FreshnessClause = buildCreatorPhase2FreshnessClause(targetSql, {
    forceRefresh,
    pidgetsDedupMinutes,
    deepFreshnessHours,
    emptyAnnotationRetryEnabled,
    emptyAnnotationRetryDays
  });

  return targetSql`
    WITH candidate_tracked AS (
      SELECT DISTINCT ON (wctp.pin_id)
        wctp.pin_id,
        wctp.competitor_id,
        wctp.workspace_id,
        cp.username AS account_username,
        p.board_name,
        p.board_id,
        p.save_count AS saves,
        p.repin_count AS repins,
        p.comment_count AS comments,
        p.share_count,
        p.daily_save_velocity AS velocity,
        p.updated_at AS last_updated_at,
        p.created_at_pinterest,
        p.last_scraped_at,
        p.visual_annotations,
        p.image_signature,
        p.is_hydrated,
        p.creation_method,
        p.is_repin,
        p.root_pin_id,
        p.root_age_verified,
        p.metadata AS ump_metadata
      FROM public.workspace_creator_tracked_pins wctp
      INNER JOIN public.competitor_profiles cp
        ON cp.id = wctp.competitor_id
      INNER JOIN public.universal_master_pins p
        ON p.pin_id = wctp.pin_id
      WHERE wctp.is_active = TRUE
        AND ${shardModSql(targetSql, 'wctp.pin_id', workerIndex, workerTotal)}
        AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
        AND (${cleanFid}::int IS NULL OR EXISTS (SELECT 1 FROM public.folder_competitor_items fci WHERE fci.competitor_id = wctp.competitor_id AND fci.folder_id = ${cleanFid} AND fci.workspace_id = wctp.workspace_id AND fci.is_active = TRUE))
        AND ${trackedCreatorPinWatchlistGuardSql(targetSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
        AND ${phase2FreshnessClause}
        ${excludeClause}
      ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC
    )
    SELECT *
    FROM candidate_tracked
    ORDER BY last_scraped_at ASC NULLS FIRST, saves DESC NULLS LAST
    LIMIT ${maxLimit};
  `;
}

/**
 * Phase 2: Streaming uncapped `workspace_creator_tracked_pins` Pidgets Hydration in 1,000-pin
 * batches with soft wall-clock exit guard and per-batch `ingestPinsBatch` flush.
 */
export async function runPhase2TrackedPinsHydration(
  targetSql,
  {
    workerIndex = 0,
    workerTotal = 20,
    workspaceId = null,
    folderId = null,
    limit = null,
    batchSize = 1000,
    maxDeepFallback = 100,
    pidgetsDedupMinutes = PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours = 18,
    forceRefresh = undefined,
    nowMs = Date.now(),
    deadlineMs = null,
    signal = null,
    skipJitter = false,
    batchPidgetsFn = fetchPinsBatchFromPidgets,
    fetchPinFromPinResourceFn = null,
    fetchPinFromPinterestFn = null,
    syncPinsToMasterCatalogFn = syncPinsToMasterCatalog,
    ingestPinsBatchFn = null
  } = {}
) {
  console.log('\n[*] [Phase 2] Querying active workspace_creator_tracked_pins slice (streaming batches)...');
  const resolvedForceRefresh = resolveCreatorForceRefresh({ forceRefresh });
  const parsedDeepCap = Number(maxDeepFallback);
  const effectiveMaxDeepFallback = Number.isFinite(parsedDeepCap) && parsedDeepCap >= 0
    ? Math.min(2000, Math.floor(parsedDeepCap))
    : 100;
  const parsedLimit = limit !== null && limit !== undefined && limit !== '' ? Number(limit) : NaN;
  const maxTotalPins = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : Infinity;
  const effBatchSize = Math.max(1, Math.min(5000, Math.floor(Number(batchSize) || 1000)));

  const cleanWsId = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const wsSettings = cleanWsId
    ? await getWorkspaceSettings(targetSql, cleanWsId).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[Phase 2] Workspace ${cleanWsId} settings lookup warning:`, redactSecrets(err?.message || String(err)));
        return null;
      })
    : null;
  const emptyAnnotationRetryEnabled = normalizeEmptyAnnotationRetryEnabled(wsSettings?.empty_annotation_retry_enabled, true);
  const emptyAnnotationRetryDays = normalizeEmptyAnnotationRetryDays(wsSettings?.empty_annotation_retry_days, 7);

  let sliceCount = 0;
  let refreshedCount = 0;
  let pidgetsHitCount = 0;
  let deepFallbackCount = 0;
  let deepFallbackCappedCount = 0;
  let syncedCount = 0;
  let batchesCompleted = 0;
  let softWallClockHit = false;
  const allMasterPinsToSync = [];
  const seenPinIds = new Set();

  const tryConsumeDeepFallbackFn = () => {
    if (deepFallbackCount >= effectiveMaxDeepFallback) {
      deepFallbackCappedCount++;
      return false;
    }
    deepFallbackCount++;
    return true;
  };

  while (!signal?.aborted && sliceCount < maxTotalPins) {
    if (deadlineMs && Date.now() >= deadlineMs) {
      softWallClockHit = true;
      console.warn(`[Phase 2] Soft wall-clock budget reached after ${sliceCount} pin(s) (${batchesCompleted} batch(es)) — exiting cleanly.`);
      break;
    }
    const remaining = Number.isFinite(maxTotalPins) ? Math.max(1, maxTotalPins - sliceCount) : effBatchSize;
    const batchLim = Math.min(effBatchSize, remaining);
    const batchSlice = await fetchTrackedCreatorPinsForWorker(targetSql, {
      workerIndex, workerTotal, workspaceId, folderId, limit: batchLim,
      excludePinIds: seenPinIds.size > 0 ? Array.from(seenPinIds) : [],
      forceRefresh: resolvedForceRefresh, pidgetsDedupMinutes, deepFreshnessHours,
      emptyAnnotationRetryEnabled, emptyAnnotationRetryDays
    });
    const rows = Array.isArray(batchSlice) ? batchSlice : [];
    if (rows.length === 0) break;

    const prevSeenSize = seenPinIds.size;
    const uniqueBatch = [];
    for (const row of rows) {
      const pid = String(row?.pin_id || '').trim();
      if (!pid || seenPinIds.has(pid)) continue;
      seenPinIds.add(pid);
      uniqueBatch.push(row);
    }
    if (uniqueBatch.length === 0 && seenPinIds.size === prevSeenSize) break;
    sliceCount += uniqueBatch.length;
    batchesCompleted += 1;

    console.log(
      `[*] [Phase 2] Worker #${workerIndex + 1}/${workerTotal} batch #${batchesCompleted}: ${uniqueBatch.length} tracked creator pin(s) ` +
      `(pidgets >= ${pidgetsDedupMinutes}m / deep >= ${deepFreshnessHours}h${resolvedForceRefresh ? ' [FORCE]' : ''}, cap=${Number.isFinite(maxTotalPins) ? maxTotalPins : 'uncapped'}, maxDeepFallback=${effectiveMaxDeepFallback}).`
    );

    const refreshedPins = [];
    const batchMasterToSync = [];
    const pidgetsMap = await prehydrateCreatorCatalogWithPidgets(uniqueBatch, {
      useFreshnessGate: true, useUmpFields: false, includeAllValidPins: true,
      forceRefresh: resolvedForceRefresh, batchPidgetsFn, signal, nowMs,
      emptyAnnotationRetryEnabled, emptyAnnotationRetryDays
    });
    const sem = new Semaphore(8);
    await Promise.allSettled(uniqueBatch.map((p) => sem.run(async () => {
      if (signal?.aborted) return;
      if (deadlineMs && Date.now() >= deadlineMs) { softWallClockHit = true; return; }
      let res = null;
      try {
        res = await processCreatorCatalogPin(
          p,
          {
            useFreshnessGate: true,
            useUmpFields: false,
            forceRefresh: resolvedForceRefresh,
            tryConsumeDeepFallbackFn,
            fetchPinFromPinResourceFn,
            fetchPinFromPinterestFn,
            nowMs,
            emptyAnnotationRetryEnabled,
            emptyAnnotationRetryDays
          },
          { refreshedPins, masterPinsToSync: batchMasterToSync, pidgetsMap }
        );
        if (res?.refreshed) refreshedCount++;
        if (res?.usedPidgets) pidgetsHitCount++;
      } catch (pinErr) {
        console.warn(`[Phase 2] Pin ${p.pin_id} refresh warning:`, redactSecrets(pinErr?.message || String(pinErr)));
      }
      if (!skipJitter && !res?.usedPidgets && !res?.fromCache && !res?.deepFallbackCapped) {
        await sleep(randomJitterMs(150, 300));
      }
    })));

    if (refreshedPins.length > 0 && batchMasterToSync.length > 0) {
      syncedCount += await syncPinsToMasterCatalogFn(targetSql, batchMasterToSync, ingestPinsBatchFn ? { ingestPinsBatchFn } : {});
      allMasterPinsToSync.push(...batchMasterToSync);
    }
    if (rows.length < batchLim || softWallClockHit || signal?.aborted) break;
  }

  return {
    sliceCount,
    refreshedCount,
    pidgetsHitCount,
    deepFallbackCount,
    deepFallbackCappedCount,
    syncedCount,
    batchesCompleted,
    softWallClockHit,
    masterPinsToSync: allMasterPinsToSync
  };
}
