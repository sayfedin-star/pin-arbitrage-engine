/**
 * src/modules/newborn/run-queue.mjs
 *
 * Bounded Async Run Queue + Single-Flight Deduplication Facade (Sub-50ms HTTP 202, `< 500 LOC`).
 * Preserves all public exports via re-exports from `run-queue-state.mjs` and `run-queue-fleet.mjs`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import {
  invalidateEdgeCache,
  isValidPinId,
  redactSecrets,
  tripPinterestCircuitBreaker
} from '../../http/security-and-response.mjs';
import { CircuitBreakerOpenError } from '../../core/pinterest/client.mjs';
import { getNewbornRuleProfile } from './settings.mjs';
import {
  runNewbornDiscovery,
  runNewbornSnowball,
  pollNewbornWatchlist,
  runNewbornAutoCycle
} from './orchestrator.mjs';
import {
  assertFolderInWorkspace,
  buildRelatedPinsStatus,
  getWorkspaceSettings
} from '../workspaces/context.mjs';
import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  NewbornRunQueue,
  newbornBackgroundQueue,
  getInMemoryRunProgress,
  clearNewbornInflightRunsForTest,
  buildNewbornDedupeKey,
  assertClusterInWorkspace
} from './run-queue-state.mjs';
import {
  getNewbornRunById,
  cancelNewbornRun,
  createFleetBackedNewbornRun
} from './run-queue-fleet.mjs';

export {
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  NewbornRunQueue,
  newbornBackgroundQueue,
  getInMemoryRunProgress,
  clearNewbornInflightRunsForTest,
  buildNewbornDedupeKey,
  getNewbornRunById,
  cancelNewbornRun,
  createFleetBackedNewbornRun
};

/**
 * Validates input, deduplicates in-flight hunts on `(run_type, normalized_seeds, folder_id)`,
 * creates a `newborn_runs` row, enqueues background execution on `newbornBackgroundQueue`,
 * forwards `enableRelatedPins`, and resolves in `< 50ms` for HTTP 202 Accepted.
 */
export async function enqueueNewbornRun(sql, options = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to enqueue a Newborn run.');
    err.status = 503;
    throw err;
  }

  const {
    runType = 'discovery',
    seedQueries = [],
    seedPinIds = [],
    seedBoards = [],
    profileId = null,
    folderId = null,
    workspaceId = 1,
    clusterId = null,
    settingsOverrides = null,
    enableRelatedPins = null,
    workerIndex = 0,
    workerTotal = 1,
    autoPromote = null,
    force = false,
    forceDiscovery = false,
    forceWatchlist = false,
    routerOptions = {},
    env = null,
    ctx = null,
    workerExecutor = null
  } = options;

  const cleanSeeds = Array.from(new Set(
    (Array.isArray(seedQueries) ? seedQueries : [seedQueries])
      .map((q) => String(q || '').trim().toLowerCase())
      .filter(Boolean)
  ));
  const cleanPinIds = Array.from(new Set(
    (Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds])
      .map((id) => String(id || '').trim())
      .filter(isValidPinId)
  ));
  const cleanBoards = Array.isArray(seedBoards)
    ? seedBoards.filter((b) => b && (b.board_id || b.clean_path || b.url))
    : [];
  const numericFolderId = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const numericClusterId = clusterId !== null && clusterId !== undefined && Number(clusterId) > 0 ? Number(clusterId) : null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;

  const clusterRow = numericClusterId !== null ? await assertClusterInWorkspace(sql, numericClusterId, wid) : null;
  const effectiveFolderId = numericFolderId ?? (Number(clusterRow?.folder_id) > 0 ? Number(clusterRow.folder_id) : null);
  if (effectiveFolderId !== null) {
    const folderRow = await assertFolderInWorkspace(sql, effectiveFolderId, wid);
    if (isNewbornFolderPaused(folderRow)) {
      const isToggleDisabled = folderRow?.newborn_crawl_enabled === false;
      const err = new Error(
        isToggleDisabled
          ? `Newborn discovery crawling is disabled for campaign folder ${effectiveFolderId}.`
          : `Campaign folder ${effectiveFolderId} is paused or fleet crawling is blocked.`
      );
      err.status = 409;
      err.code = isToggleDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
      throw err;
    }
  }

  const wsSettings = await getWorkspaceSettings(sql, wid).catch(() => null);
  const relatedPinsStatus = buildRelatedPinsStatus(wsSettings?.pin_graph_rules);

  const dedupeKey = buildNewbornDedupeKey(runType, {
    seedQueries: cleanSeeds,
    seedPinIds: cleanPinIds,
    seedBoards: cleanBoards,
    folderId: effectiveFolderId,
    workspaceId: wid,
    profileId: profileId ?? null,
    clusterId: numericClusterId,
    workerIndex,
    workerTotal,
    autoPromote,
    force,
    forceDiscovery,
    forceWatchlist,
    settingsOverrides
  });

  while (true) {
    const existingInflight = inflightNewbornRuns.get(dedupeKey);
    if (!existingInflight) break;

    if (existingInflight.pending && existingInflight.reservationPromise) {
      try {
        const reserved = await existingInflight.reservationPromise;
        if (reserved && reserved.runId) {
          const currentRow = await getNewbornRunById(sql, reserved.runId).catch(() => reserved.run);
          if (currentRow && ACTIVE_RUN_STATUSES.has(currentRow.status)) {
            return {
              ok: true,
              queued: true,
              deduplicated: true,
              execution_mode: currentRow.execution_mode || 'direct',
              run_id: reserved.runId,
              cluster_id: numericClusterId,
              related_pins_status: relatedPinsStatus,
              run: currentRow
            };
          }
        }
      } catch (_) {}
      if (inflightNewbornRuns.get(dedupeKey) === existingInflight) inflightNewbornRuns.delete(dedupeKey);
      continue;
    }

    const currentRow = await getNewbornRunById(sql, existingInflight.runId).catch(() => null);
    if (currentRow && ACTIVE_RUN_STATUSES.has(currentRow.status)) {
      return {
        ok: true,
        queued: true,
        deduplicated: true,
        execution_mode: currentRow.execution_mode || 'direct',
        run_id: existingInflight.runId,
        cluster_id: numericClusterId,
        related_pins_status: relatedPinsStatus,
        run: currentRow
      };
    }
    if (inflightNewbornRuns.get(dedupeKey) === existingInflight) inflightNewbornRuns.delete(dedupeKey);
    break;
  }

  const queueSlot = newbornBackgroundQueue.reserveSlot();
  if (!queueSlot) {
    const err = new Error('Newborn background hunt queue is currently full. Please retry in a few seconds.');
    err.status = 503;
    err.code = 'QUEUE_SATURATED';
    throw err;
  }

  let resolveReservation;
  let rejectReservation;
  const reservationPromise = new Promise((res, rej) => {
    resolveReservation = res;
    rejectReservation = rej;
  });
  reservationPromise.catch(() => {});

  const reservationEntry = {
    runId: null,
    run: null,
    pending: true,
    reservationPromise,
    startedAt: Date.now()
  };
  inflightNewbornRuns.set(dedupeKey, reservationEntry);

  let runRowId = null;
  let insertedRun = null;

  try {
    let resolvedProfileId = null;
    if (profileId !== null && profileId !== undefined && (typeof profileId !== 'string' || profileId.trim() !== '')) {
      if (typeof profileId !== 'string' && typeof profileId !== 'number') {
        throw Object.assign(new Error('Valid positive integer profile_id or slug is required.'), { status: 400 });
      }
      const str = String(profileId).trim();
      if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(str) && !/^[1-9]\d{0,14}$/.test(str)) {
        throw Object.assign(new Error('Valid positive integer profile_id is required.'), { status: 400 });
      }
      const prof = await getNewbornRuleProfile(sql, str, { workspaceId: wid });
      if (!prof) throw Object.assign(new Error(`Rule profile "${str}" not found in workspace ${wid}.`), { status: 404 });
      resolvedProfileId = prof.id;
    }

    const displaySeedList = [
      ...cleanSeeds,
      ...cleanBoards.map((b) => b.url || b.clean_path || b.board_id).filter(Boolean),
      ...cleanPinIds.map((id) => `pin:${id}`)
    ];

    const rows = await sql`
      INSERT INTO newborn_runs (
        run_type, status, progress_stage, progress_detail, progress_pct,
        profile_id, folder_id, cluster_id, seed_queries, cookie_mode, started_at, workspace_id
      )
      VALUES (
        ${runType}, 'running', 'queued', 'Queued — starting Newborn hunt...', 0,
        ${resolvedProfileId}, ${effectiveFolderId}, ${numericClusterId},
        ${jsonbParam(sql, displaySeedList)}, 'pending', NOW(), ${wid}
      )
      RETURNING *;
    `;
    insertedRun = rows?.[0];
    runRowId = Number(insertedRun.id);

    if (numericClusterId !== null) {
      await sql`
        UPDATE newborn_keyword_clusters SET last_run_id = ${runRowId}, updated_at = NOW()
        WHERE id = ${numericClusterId} AND workspace_id = ${wid};
      `.catch(() => {});
    }

    const abortController = new AbortController();
    activeRunAbortControllers.set(runRowId, abortController);

    setInMemoryRunProgress(runRowId, {
      id: runRowId,
      workspace_id: wid,
      run_type: runType,
      status: 'running',
      execution_mode: 'direct',
      progress_stage: 'queued',
      progress_detail: 'Queued — starting Newborn hunt...',
      progress_pct: 0,
      error_message: null,
      cookie_mode: insertedRun?.cookie_mode || 'pending',
      candidates_discovered: 0,
      candidates_qualified: 0,
      golden_pins_count: 0,
      shards_total: 1,
      shards_completed: 0,
      shards_failed: 0,
      github_run_id: null,
      github_run_url: null,
      cancel_requested_at: null,
      seed_queries: displaySeedList,
      started_at: insertedRun?.started_at || new Date().toISOString(),
      completed_at: null,
      telemetry: { funnel: null }
    });

    const handleLiveProgress = (ev = {}) => {
      const nextStatus = ev.status || (TERMINAL_RUN_STATUSES.has(ev.stage) ? ev.stage : 'running');
      setInMemoryRunProgress(runRowId, {
        status: nextStatus,
        progress_stage: ev.stage || 'running',
        progress_detail: ev.detail || '',
        progress_pct: Number(ev.pct ?? 0),
        ...(ev.cookie_mode ? { cookie_mode: ev.cookie_mode } : {}),
        ...(ev.counters?.candidates_discovered !== undefined ? { candidates_discovered: ev.counters.candidates_discovered } : {}),
        ...(ev.counters?.candidates_qualified !== undefined ? { candidates_qualified: ev.counters.candidates_qualified } : {}),
        ...(ev.counters?.golden_pins_count !== undefined ? { golden_pins_count: ev.counters.golden_pins_count } : {}),
        ...(TERMINAL_RUN_STATUSES.has(nextStatus) ? { completed_at: new Date().toISOString() } : {}),
        telemetry: {
          ...(ev.funnel ? { funnel: ev.funnel } : {}),
          ...(ev.idea_page ? { idea_page: ev.idea_page } : {}),
          ...(ev.stop_reason !== undefined ? { stop_reason: ev.stop_reason } : {}),
          ...(ev.salvaged_pins_count !== undefined ? { salvaged_pins_count: ev.salvaged_pins_count } : {}),
          ...(ev.surface_diagnostics ? { surface_diagnostics: ev.surface_diagnostics } : {})
        }
      });
    };

    const executeBackgroundTask = async () => {
      let finishedCleanly = false;
      let taskResultStatus = null;
      const { signal } = abortController;
      try {
        if (signal.aborted) {
          taskResultStatus = 'cancelled';
          finishedCleanly = true;
          await sql`
            UPDATE newborn_runs
            SET status = 'cancelled', progress_stage = 'cancelled', progress_detail = 'Cancelled by operator.',
                error_message = NULL, completed_at = COALESCE(completed_at, NOW())
            WHERE id = ${runRowId};
          `.catch(() => {});
          setInMemoryRunProgress(runRowId, {
            status: 'cancelled', progress_stage: 'cancelled', progress_detail: 'Cancelled by operator.',
            error_message: null, completed_at: new Date().toISOString(), telemetry: { stop_reason: 'operator_cancelled' }
          });
          return;
        }

        let res = null;
        if (typeof workerExecutor === 'function') {
          res = await workerExecutor({ runId: runRowId, sql, options, signal, onProgress: handleLiveProgress });
        } else if (runType === 'snowball') {
          res = await runNewbornSnowball(sql, {
            seedPinIds: cleanPinIds, profileId: resolvedProfileId, folderId: effectiveFolderId,
            workspaceId: wid, existingRunId: runRowId, settingsOverrides, enableRelatedPins,
            routerOptions, signal, onProgress: handleLiveProgress, env, ctx
          });
        } else if (runType === 'watchlist_poll') {
          res = await pollNewbornWatchlist(sql, {
            profileId: resolvedProfileId, folderId: effectiveFolderId, workspaceId: wid, existingRunId: runRowId,
            settingsOverrides, workerIndex, workerTotal, autoPromote, routerOptions, signal,
            onProgress: handleLiveProgress, env, ctx
          });
        } else if (runType === 'auto_cycle') {
          res = await runNewbornAutoCycle(sql, {
            force, forceDiscovery, forceWatchlist, seedQueries: cleanSeeds, profileId: resolvedProfileId,
            folderId: effectiveFolderId, workspaceId: wid, existingRunId: runRowId, settingsOverrides,
            enableRelatedPins, routerOptions, signal, onProgress: handleLiveProgress, env, ctx
          });
        } else {
          res = await runNewbornDiscovery(sql, {
            seedQueries: cleanSeeds, seedPinIds: cleanPinIds, seedBoards: cleanBoards,
            profileId: resolvedProfileId, folderId: effectiveFolderId, clusterId: numericClusterId,
            workspaceId: wid, existingRunId: runRowId, settingsOverrides, enableRelatedPins,
            routerOptions, signal, onProgress: handleLiveProgress, env, ctx
          });
        }
        taskResultStatus = res?.status || (signal.aborted ? 'cancelled' : 'completed');
        finishedCleanly = true;
      } catch (err) {
        const wasAborted = Boolean(signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
        if (wasAborted) {
          taskResultStatus = 'cancelled';
          finishedCleanly = true;
          await sql`
            UPDATE newborn_runs
            SET status = 'cancelled', progress_stage = 'cancelled', progress_detail = 'Cancelled by operator.',
                error_message = NULL, completed_at = COALESCE(completed_at, NOW())
            WHERE id = ${runRowId};
          `.catch(() => {});
          setInMemoryRunProgress(runRowId, {
            status: 'cancelled', progress_stage: 'cancelled', progress_detail: 'Cancelled by operator.',
            error_message: null, completed_at: new Date().toISOString(), telemetry: { stop_reason: 'operator_cancelled' }
          });
        } else {
          taskResultStatus = 'failed';
          const safeErrMsg = redactSecrets(err?.message || 'Background Newborn run failed').slice(0, 1000);
          if (err instanceof CircuitBreakerOpenError || err?.name === 'CircuitBreakerOpenError') {
            await tripPinterestCircuitBreaker(env, 'Newborn CircuitBreakerOpenError', 300).catch(() => {});
          }
          await sql`
            UPDATE newborn_runs
            SET status = 'failed', progress_stage = 'failed', progress_detail = ${safeErrMsg},
                error_message = ${safeErrMsg}, completed_at = COALESCE(completed_at, NOW())
            WHERE id = ${runRowId};
          `.catch(() => {});
          setInMemoryRunProgress(runRowId, {
            status: 'failed', progress_stage: 'failed', progress_detail: safeErrMsg,
            error_message: safeErrMsg, completed_at: new Date().toISOString()
          });
        }
      } finally {
        activeRunAbortControllers.delete(runRowId);
        if (inflightNewbornRuns.get(dedupeKey) === reservationEntry) inflightNewbornRuns.delete(dedupeKey);
        const fallbackStatus = signal.aborted ? 'cancelled' : (taskResultStatus || (finishedCleanly ? 'completed' : 'failed'));
        await sql`
          UPDATE newborn_runs
          SET
            status = CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ${fallbackStatus} END,
            progress_stage = CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ${fallbackStatus} END,
            progress_pct = CASE WHEN ${finishedCleanly} THEN 100 ELSE progress_pct END,
            error_message = CASE WHEN cancel_requested_at IS NOT NULL OR ${finishedCleanly} THEN error_message ELSE COALESCE(error_message, 'Run terminated unexpectedly') END,
            completed_at = COALESCE(completed_at, NOW())
          WHERE id = ${runRowId} AND status IN ('queued', 'running');
        `.catch(() => {});

        const currentCached = inMemoryRunProgressCache.get(runRowId);
        if (currentCached && ACTIVE_RUN_STATUSES.has(currentCached.status)) {
          setInMemoryRunProgress(runRowId, {
            status: fallbackStatus,
            progress_stage: fallbackStatus,
            progress_pct: finishedCleanly ? 100 : currentCached.progress_pct,
            completed_at: new Date().toISOString()
          });
        }
        await invalidateEdgeCache('newborn').catch(() => {});
      }
    };

    let enqueueRejectedErr = null;
    const bgPromise = newbornBackgroundQueue.add(executeBackgroundTask, queueSlot, { runId: runRowId, dedupeKey });
    bgPromise.catch((err) => { enqueueRejectedErr = err; });
    await Promise.resolve();
    if (enqueueRejectedErr) throw enqueueRejectedErr;

    reservationEntry.runId = runRowId;
    reservationEntry.run = insertedRun;
    reservationEntry.pending = false;
    resolveReservation({ runId: runRowId, run: insertedRun });

    return {
      ok: true,
      queued: true,
      deduplicated: false,
      execution_mode: 'direct',
      run_id: runRowId,
      related_pins_status: relatedPinsStatus,
      run: insertedRun
    };
  } catch (err) {
    newbornBackgroundQueue.releaseSlot(queueSlot);
    if (inflightNewbornRuns.get(dedupeKey) === reservationEntry) inflightNewbornRuns.delete(dedupeKey);
    if (runRowId !== null) {
      activeRunAbortControllers.delete(runRowId);
      const safeErrMsg = redactSecrets(err?.message || 'Failed to enqueue Newborn background run').slice(0, 1000);
      await sql`
        UPDATE newborn_runs
        SET status = 'failed', progress_stage = 'failed', progress_detail = ${safeErrMsg},
            error_message = ${safeErrMsg}, completed_at = COALESCE(completed_at, NOW())
        WHERE id = ${runRowId} AND status IN ('queued', 'running');
      `.catch(() => {});
      if (inMemoryRunProgressCache.has(runRowId)) {
        setInMemoryRunProgress(runRowId, {
          status: 'failed', progress_stage: 'failed', progress_detail: safeErrMsg,
          error_message: safeErrMsg, completed_at: new Date().toISOString()
        });
      }
    }
    rejectReservation(err);
    throw err;
  }
}
