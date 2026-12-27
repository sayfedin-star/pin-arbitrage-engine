/**
 * src/modules/newborn/run-queue.mjs
 *
 * Bounded Async Run Queue + Single-Flight Deduplication Facade (Sub-50ms HTTP 202, `< 500 LOC`).
 * Preserves all public exports via re-exports from `run-queue-state.mjs` and `run-queue-fleet.mjs`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { CANONICAL_NEWBORN_RUN_TYPES, VALID_NEWBORN_RUN_TYPES } from '../../lib/fleet-lane-budget.mjs';
import {
  invalidateWorkspaceEdgeCache,
  isValidPinId,
  redactSecrets
} from '../../http/security-and-response.mjs';
import { runNewbornDiscovery } from './harvester.mjs';
import { schedulePostCrawlFanout } from '../fanout/post-crawl-fanout.mjs';
import {
  resolveVerifiedFolder,
  getWorkspaceSettings
} from '../workspaces/context.mjs';
import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  newbornBackgroundQueue,
  buildNewbornDedupeKey,
  assertClusterInWorkspace
} from './run-queue-state.mjs';
import {
  getNewbornRunById,
  cancelNewbornRun,
  createFleetBackedNewbornRun
} from './run-queue-fleet.mjs';
import { projectWireNewbornRun } from './run-queue-wire.mjs';
import { invalidateNewbornRunCache } from './run-read-cache.mjs';

export {
  getNewbornRunById,
  cancelNewbornRun,
  createFleetBackedNewbornRun
};

async function markNewbornRunCancelled(sql, runRowId, workspaceId = null) {
  await sql`
    UPDATE newborn_runs
    SET status = 'cancelled', progress_stage = 'cancelled', progress_detail = 'Cancelled by operator.',
        error_message = NULL, completed_at = COALESCE(completed_at, NOW())
    WHERE id = ${runRowId} AND status IN ('waiting_for_serp', 'queued', 'running');
  `.catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[newborn/run-queue] markNewbornRunCancelled DB error:', redactSecrets(err?.message || String(err)));
  });
  invalidateNewbornRunCache(runRowId, workspaceId);
  setInMemoryRunProgress(runRowId, {
    status: 'cancelled', progress_stage: 'cancelled', progress_detail: 'Cancelled by operator.',
    error_message: null, completed_at: new Date().toISOString(), telemetry: { stop_reason: 'operator_cancelled' }
  });
}

async function markNewbornRunFailed(sql, runRowId, safeErrMsg, { activeOnly = false, onlyIfCached = false, workspaceId = null } = {}) {
  const statusCond = activeOnly ? sql`AND status IN ('queued', 'running')` : sql`AND status IN ('waiting_for_serp', 'queued', 'running')`;
  await sql`
    UPDATE newborn_runs
    SET status = 'failed', progress_stage = 'failed', progress_detail = ${safeErrMsg},
        error_message = ${safeErrMsg}, completed_at = COALESCE(completed_at, NOW())
    WHERE id = ${runRowId} ${statusCond};
  `.catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
    console.warn('[newborn/run-queue] markNewbornRunFailed DB error:', redactSecrets(err?.message || String(err)));
  });
  invalidateNewbornRunCache(runRowId, workspaceId);
  if (!onlyIfCached || inMemoryRunProgressCache.has(runRowId)) {
    setInMemoryRunProgress(runRowId, {
      status: 'failed', progress_stage: 'failed', progress_detail: safeErrMsg,
      error_message: safeErrMsg, completed_at: new Date().toISOString()
    });
  }
}

const MAX_ENQUEUE_SEED_QUERIES = 500;
const MAX_ENQUEUE_SEED_PIN_IDS = 200;
const MAX_ENQUEUE_SEED_BOARDS = 50;

/**
 * Validates input, deduplicates in-flight hunts on `(run_type, normalized_seeds, folder_id)`,
 * creates a `newborn_runs` row, enqueues background execution on `newbornBackgroundQueue`,
 * and resolves in `< 50ms` for HTTP 202 Accepted.
 */
export async function enqueueNewbornRun(sql, options = {}) {
  if (!sql || typeof sql !== 'function') {
    const err = new Error('Database client is required to enqueue a Newborn run.');
    err.status = 503;
    throw err;
  }

  const {
    runType: rawRunType = 'discovery', seedQueries = [], seedPinIds = [], seedBoards = [],
    folderId = null, workspaceId = 1, clusterId = null, sourceKeywordId = null, rootSeedQuery = null,
    settingsOverrides = null, workerIndex = 0, workerTotal = 1,
    autoPromote = null, force = false, forceDiscovery = false, forceWatchlist = false,
    routerOptions = {}, env = null, ctx = null, workerExecutor = null,
    wsSettings: preloadedWsSettings = null, resolvedCookie = null, preloadedRow = undefined, verifiedFolder = null
  } = options;

  const runType = VALID_NEWBORN_RUN_TYPES.has(String(rawRunType || '').trim()) ? String(rawRunType).trim() : CANONICAL_NEWBORN_RUN_TYPES[0];
  const cleanSeedsSet = new Set();
  for (const q of (Array.isArray(seedQueries) ? seedQueries : [seedQueries])) {
    const clean = String(q || '').trim().toLowerCase();
    if (!clean || cleanSeedsSet.has(clean)) continue;
    cleanSeedsSet.add(clean);
    if (cleanSeedsSet.size >= MAX_ENQUEUE_SEED_QUERIES) break;
  }
  const cleanSeeds = Array.from(cleanSeedsSet);
  const cleanPinIdsSet = new Set();
  for (const id of (Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds])) {
    const clean = String(id || '').trim();
    if (!isValidPinId(clean) || cleanPinIdsSet.has(clean)) continue;
    cleanPinIdsSet.add(clean);
    if (cleanPinIdsSet.size >= MAX_ENQUEUE_SEED_PIN_IDS) break;
  }
  const cleanPinIds = Array.from(cleanPinIdsSet);
  const cleanBoards = [];
  if (Array.isArray(seedBoards)) {
    for (const b of seedBoards) {
      if (b && (b.board_id || b.clean_path || b.url)) {
        cleanBoards.push(b);
        if (cleanBoards.length >= MAX_ENQUEUE_SEED_BOARDS) break;
      }
    }
  }
  const numericFolderId = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const numericClusterId = clusterId !== null && clusterId !== undefined && Number(clusterId) > 0 ? Number(clusterId) : null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;

  const clusterRow = numericClusterId !== null ? await assertClusterInWorkspace(sql, numericClusterId, wid) : null;
  const effectiveFolderId = numericFolderId ?? (Number(clusterRow?.folder_id) > 0 ? Number(clusterRow.folder_id) : null);
  let resolvedFolderRow = null;
  if (effectiveFolderId !== null) {
    resolvedFolderRow = await resolveVerifiedFolder(sql, effectiveFolderId, wid, verifiedFolder);
    if (isNewbornFolderPaused(resolvedFolderRow)) {
      const isToggleDisabled = resolvedFolderRow?.newborn_crawl_enabled === false;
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

  const wsSettings = preloadedWsSettings || await getWorkspaceSettings(sql, wid);
  const pinGraphRules = wsSettings?.pin_graph_rules || null;

  const dedupeKey = buildNewbornDedupeKey(runType, {
    seedQueries: cleanSeeds, seedPinIds: cleanPinIds, seedBoards: cleanBoards,
    folderId: effectiveFolderId, workspaceId: wid, clusterId: numericClusterId,
    workerIndex, workerTotal, autoPromote, force, forceDiscovery, forceWatchlist, settingsOverrides
  });

  const buildDeduplicatedRes = (runId, currentRow) => ({
    ok: true, queued: true, deduplicated: true,
    execution_mode: currentRow.execution_mode || 'direct',
    run_id: runId, cluster_id: numericClusterId, pin_graph_rules: pinGraphRules, run: projectWireNewbornRun(currentRow)
  });

  while (true) {
    const existingInflight = inflightNewbornRuns.get(dedupeKey);
    if (!existingInflight) break;

    let candidateRunId = existingInflight.runId;
    const wasPending = Boolean(existingInflight.pending && existingInflight.reservationPromise);
    if (wasPending) {
      try {
        const reserved = await existingInflight.reservationPromise;
        candidateRunId = reserved?.runId || null;
      } catch (resErr) {
        candidateRunId = null;
        console.warn('[newborn/run-queue] Prior in-flight reservation failed; retrying:', redactSecrets(resErr?.message || String(resErr)));
      }
    }

    if (candidateRunId) {
      const currentRow = await getNewbornRunById(sql, candidateRunId, { allowReadCache: false });
      if (currentRow && ACTIVE_RUN_STATUSES.has(currentRow.status)) {
        return buildDeduplicatedRes(candidateRunId, currentRow);
      }
    }
    if (inflightNewbornRuns.get(dedupeKey) === existingInflight) inflightNewbornRuns.delete(dedupeKey);
    if (wasPending) continue;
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
    const displaySeedList = [
      ...cleanSeeds,
      ...cleanBoards.map((b) => b.url || b.clean_path || b.board_id).filter(Boolean),
      ...cleanPinIds.map((id) => `pin:${id}`)
    ];

    const rows = await sql`
      INSERT INTO newborn_runs (
        run_type, status, progress_stage, progress_detail, progress_pct,
        folder_id, cluster_id, seed_queries, cookie_mode, started_at, workspace_id
      )
      VALUES (
        ${runType}, 'running', 'queued', 'Queued — starting Newborn hunt...', 0,
        ${effectiveFolderId}, ${numericClusterId},
        ${jsonbParam(sql, displaySeedList)}, 'pending', NOW(), ${wid}
      )
      RETURNING *;
    `;
    insertedRun = rows?.[0];
    runRowId = Number(insertedRun.id);
    invalidateNewbornRunCache(runRowId, wid);

    if (numericClusterId !== null) {
      await sql`
        UPDATE newborn_keyword_clusters SET last_run_id = ${runRowId}, updated_at = NOW()
        WHERE id = ${numericClusterId} AND workspace_id = ${wid};
      `;
    }

    const abortController = new AbortController();
    activeRunAbortControllers.set(runRowId, abortController);

    setInMemoryRunProgress(runRowId, {
      id: runRowId, workspace_id: wid, run_type: runType, status: 'running', execution_mode: 'direct',
      progress_stage: 'queued', progress_detail: 'Queued — starting Newborn hunt...', progress_pct: 0,
      error_message: null, cookie_mode: insertedRun?.cookie_mode || 'pending',
      candidates_discovered: 0, candidates_qualified: 0, golden_pins_count: 0,
      shards_total: 1, shards_completed: 0, shards_failed: 0,
      github_run_id: null, github_run_url: null, cancel_requested_at: null,
      seed_queries: displaySeedList, started_at: insertedRun?.started_at || new Date().toISOString(),
      completed_at: null, telemetry: { funnel: null }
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
      let dbTerminalWritten = false;
      const { signal } = abortController;
      try {
        if (signal.aborted) {
          taskResultStatus = 'cancelled';
          finishedCleanly = true;
          dbTerminalWritten = true;
          await markNewbornRunCancelled(sql, runRowId, wid);
          return;
        }
        let res = null;
        if (typeof workerExecutor === 'function') {
          res = await workerExecutor({ runId: runRowId, sql, options, signal, onProgress: handleLiveProgress });
        } else {
          res = await runNewbornDiscovery(sql, {
            seedQueries: cleanSeeds, seedPinIds: cleanPinIds, seedBoards: cleanBoards,
            folderId: effectiveFolderId, clusterId: numericClusterId, sourceKeywordId, rootSeedQuery,
            workspaceId: wid, existingRunId: runRowId, settingsOverrides, leaseMode: 'interactive',
            routerOptions, signal, onProgress: handleLiveProgress, env, ctx,
            wsSettings, resolvedCookie, preloadedRow, verifiedFolder: resolvedFolderRow
          });
          if (res?.run_id === runRowId && TERMINAL_RUN_STATUSES.has(res?.status)) dbTerminalWritten = true;
        }
        taskResultStatus = res?.status || (signal.aborted ? 'cancelled' : 'completed');
        finishedCleanly = true;
      } catch (err) {
        const wasAborted = Boolean(signal.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
        if (wasAborted) {
          taskResultStatus = 'cancelled';
          finishedCleanly = true;
          dbTerminalWritten = true;
          await markNewbornRunCancelled(sql, runRowId, wid);
        } else {
          taskResultStatus = 'failed';
          dbTerminalWritten = true;
          const safeErrMsg = redactSecrets(err?.message || 'Background Newborn run failed').slice(0, 1000);
          await markNewbornRunFailed(sql, runRowId, safeErrMsg, { workspaceId: wid });
        }
      } finally {
        activeRunAbortControllers.delete(runRowId);
        if (inflightNewbornRuns.get(dedupeKey) === reservationEntry) inflightNewbornRuns.delete(dedupeKey);
        const fallbackStatus = signal.aborted ? 'cancelled' : (taskResultStatus || (finishedCleanly ? 'completed' : 'failed'));
        if (!dbTerminalWritten || (signal.aborted && taskResultStatus !== 'cancelled')) {
          await sql`
            UPDATE newborn_runs
            SET
              status = CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ${fallbackStatus} END,
              progress_stage = CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ${fallbackStatus} END,
              progress_pct = CASE WHEN ${finishedCleanly} THEN 100 ELSE progress_pct END,
              shards_completed = CASE WHEN cancel_requested_at IS NULL AND ${fallbackStatus} = 'completed' THEN GREATEST(shards_completed, shards_total, 1) ELSE shards_completed END,
              shards_failed = CASE WHEN cancel_requested_at IS NULL AND ${fallbackStatus} = 'failed' THEN GREATEST(shards_failed, 1) ELSE shards_failed END,
              error_message = CASE WHEN cancel_requested_at IS NOT NULL OR ${finishedCleanly} THEN error_message ELSE COALESCE(error_message, 'Run terminated unexpectedly') END,
              completed_at = COALESCE(completed_at, NOW())
            WHERE id = ${runRowId} AND status IN ('queued', 'running');
          `.catch((err) => {
            if (isFatalPgSqlError(err)) throw err;
            console.warn('[newborn/run-queue] finally status sweep DB error:', redactSecrets(err?.message || String(err)));
          });
        }
        invalidateNewbornRunCache(runRowId, wid);
        const currentCached = inMemoryRunProgressCache.get(runRowId);
        if (currentCached && ACTIVE_RUN_STATUSES.has(currentCached.status)) {
          setInMemoryRunProgress(runRowId, {
            status: fallbackStatus, progress_stage: fallbackStatus,
            progress_pct: finishedCleanly ? 100 : currentCached.progress_pct, completed_at: new Date().toISOString()
          });
        }
        await invalidateWorkspaceEdgeCache(wid, 'newborn').catch(() => {});
        if (finishedCleanly && fallbackStatus !== 'cancelled' && fallbackStatus !== 'failed') {
          schedulePostCrawlFanout({
            sql, env, ctx, workspaceId: wid, folderId: effectiveFolderId,
            source: 'newborn_direct_queue', scopes: ['newborn', 'pulse', 'folders', 'pins']
          });
        }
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
      pin_graph_rules: pinGraphRules,
      run: projectWireNewbornRun(insertedRun)
    };
  } catch (err) {
    newbornBackgroundQueue.releaseSlot(queueSlot);
    if (inflightNewbornRuns.get(dedupeKey) === reservationEntry) inflightNewbornRuns.delete(dedupeKey);
    if (runRowId !== null) {
      activeRunAbortControllers.delete(runRowId);
      const safeErrMsg = redactSecrets(err?.message || 'Failed to enqueue Newborn background run').slice(0, 1000);
      await markNewbornRunFailed(sql, runRowId, safeErrMsg, { activeOnly: true, onlyIfCached: true, workspaceId: wid });
    }
    rejectReservation(err);
    throw err;
  }
}
