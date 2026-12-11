/**
 * scripts/lib/newborn-fleet-worker.mjs
 *
 * Stage 1 Sharded Newborn Worker (`< 245 LOC`).
 * Stage 2 Fleet Run Consolidator lives in `./newborn-fleet-consolidate.mjs` and is re-exported here.
 */

import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { runNewbornDiscovery } from '../../src/modules/newborn/orchestrator.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker,
  extractSettingsOverridesFromSnapshot
} from '../../src/modules/newborn/fleet-work-units.mjs';
import { DEFAULT_FLEET_WORKER_TOTAL } from './fleet-runner.mjs';
import {
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked
} from './newborn-fleet-dispatch.mjs';
import { runNewbornFleetConsolidate } from './newborn-fleet-consolidate.mjs';

export { runNewbornFleetConsolidate };

/**
 * Stage 1: Executes a single sharded or coordinator Newborn fleet worker
 * (`db_run` or `discovery`).
 */
export async function runNewbornFleetWorker({
  sql,
  parsedArgs,
  env = process.env,
  routerOptions = {},
  signal = null,
  nowMs = Date.now()
}) {
  const {
    mode,
    runId,
    clusterId,
    folderId = null,
    seedQueries,
    seedPinIds,
    seedBoards,
    sliceInputs = false,
    workerIndex,
    workerTotal
  } = parsedArgs;
  const rawWidInput = parsedArgs?.workspaceId !== undefined
    ? parsedArgs.workspaceId
    : [env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID].find((v) => v !== undefined && v !== null && String(v).trim() !== '');

  const effectiveRouterOpts = { env, ...routerOptions };

  if (mode === 'db_run') {
    if (!runId) {
      throw new Error('db_run mode requires a valid positive --run-id / NEWBORN_RUN_ID.');
    }
    if (!sql || typeof sql !== 'function') {
      throw new Error('db_run mode requires an active database connection.');
    }

    const [runRow] = await sql`
      SELECT
        id, run_type, workspace_id, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, cluster_id, folder_id, shards_total
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;

    if (!runRow) {
      return { ok: true, skipped: true, reason: 'run_not_found', run_id: runId };
    }
    if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
      return { ok: true, skipped: true, reason: 'cancelled', run_id: runId };
    }
    const resolvedWorkspaceId = Number.isSafeInteger(Number(runRow.workspace_id)) && Number(runRow.workspace_id) > 0
      ? Number(runRow.workspace_id)
      : null;
    if (resolvedWorkspaceId === null) {
      throw new RangeError(`db_run #${runId} has missing/invalid workspace_id; refusing to default to workspace 1.`);
    }
    if (runRow.folder_id && await isNewbornCampaignBlocked(sql, runRow.folder_id)) {
      return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', run_id: runId, folder_id: Number(runRow.folder_id) };
    }

    const allKeywords = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
      ? runRow.selected_keywords
      : (Array.isArray(runRow.seed_queries) ? runRow.seed_queries : []);
    let resolvedRootSeedQuery = allKeywords.length === 1
      ? String(allKeywords[0] || '').trim().toLowerCase() || null
      : null;
    if (!resolvedRootSeedQuery && runRow.cluster_id) {
      const cRows = await sql`
        SELECT seed_keyword FROM newborn_keyword_clusters
        WHERE id = ${Number(runRow.cluster_id)} AND workspace_id = ${resolvedWorkspaceId}
        LIMIT 1;
      `;
      const clusterSeed = String(cRows?.[0]?.seed_keyword || '').trim().toLowerCase();
      if (clusterSeed) resolvedRootSeedQuery = clusterSeed;
    }
    const snapshot = runRow.config_snapshot && typeof runRow.config_snapshot === 'object'
      ? runRow.config_snapshot
      : {};
    const allBoards = Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : (seedBoards || []);
    const allPinIds = Array.isArray(snapshot.seed_pin_ids) ? snapshot.seed_pin_ids : (seedPinIds || []);
    const baseSettingsOverrides = extractSettingsOverridesFromSnapshot(snapshot);
    const settingsBundle = await getWorkspaceSettingsBundle(sql, resolvedWorkspaceId, {
      includeNewborn: true,
      includeCookieEnc: true,
      env
    });
    const wsSettings = settingsBundle?.wsSettings || null;
    const effectiveTotal = Math.max(1, Number(workerTotal) || Number(runRow.shards_total) || 1);
    const effectiveIndex = Math.max(0, Math.min(effectiveTotal - 1, Number(workerIndex) || 0));

    const shardPlan = planNewbornFleetShards({
      runType: runRow.run_type || 'discovery',
      keywords: allKeywords,
      seedBoards: allBoards,
      seedPinIds: allPinIds,
      settingsOverrides: baseSettingsOverrides,
      workspaceSettings: wsSettings,
      requestedShards: effectiveTotal,
      maxShards: DEFAULT_FLEET_WORKER_TOTAL
    });
    const assignment = resolveShardAssignmentForWorker(shardPlan, effectiveIndex, effectiveTotal);

    if (assignment.empty) {
      return {
        ok: true,
        skipped: true,
        reason: 'empty_shard_slice',
        run_id: runId,
        shard_index: effectiveIndex,
        shard_total: effectiveTotal
      };
    }

    return await runNewbornDiscovery(sql, {
      runType: assignment.runType || runRow.run_type || 'discovery',
      seedQueries: assignment.myQueries,
      seedBoards: assignment.myBoards,
      seedPinIds: assignment.myPinIds,
      surfaceQueries: assignment.surfaceQueries || null,
      existingRunId: runId,
      shardMode: true,
      shardIndex: effectiveIndex,
      shardTotal: effectiveTotal,
      settingsOverrides: assignment.workerSettingsOverrides,
      workspaceId: resolvedWorkspaceId,
      folderId: runRow.folder_id ?? null,
      clusterId: runRow.cluster_id ?? clusterId ?? null,
      rootSeedQuery: resolvedRootSeedQuery,
      routerOptions: effectiveRouterOpts,
      wsSettings,
      resolvedCookie: settingsBundle?.resolvedCookie || null,
      preloadedRow: settingsBundle?.newbornSettings,
      signal,
      nowMs,
      env
    });
  }

  if (folderId && await isNewbornCampaignBlocked(sql, folderId)) {
    return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', folder_id: folderId };
  }

  const shouldSliceInputs = Boolean(sliceInputs && workerTotal > 1);

  const runForWorkspace = async (wid) => {
    const settingsBundle = await getWorkspaceSettingsBundle(sql, wid, {
      includeNewborn: true,
      includeCookieEnc: true,
      env
    });
    const wsSettings = settingsBundle?.wsSettings || null;
    const singleSeedRoot = Array.isArray(seedQueries) && seedQueries.length === 1
      ? String(seedQueries[0] || '').trim().toLowerCase() || null
      : null;

    if (shouldSliceInputs) {
      const shardPlan = planNewbornFleetShards({
        runType: 'discovery',
        keywords: seedQueries,
        seedBoards,
        seedPinIds,
        workspaceSettings: wsSettings,
        requestedShards: workerTotal,
        maxShards: DEFAULT_FLEET_WORKER_TOTAL
      });
      const assignment = resolveShardAssignmentForWorker(shardPlan, workerIndex, workerTotal);
      if (assignment.empty) {
        return {
          ok: true,
          skipped: true,
          reason: 'empty_shard_slice',
          workspace_id: wid,
          shard_index: workerIndex,
          shard_total: workerTotal
        };
      }
      return await runNewbornDiscovery(sql, {
        runType: assignment.runType || 'discovery',
        seedQueries: assignment.myQueries,
        seedPinIds: assignment.myPinIds,
        seedBoards: assignment.myBoards,
        surfaceQueries: assignment.surfaceQueries || null,
        settingsOverrides: assignment.workerSettingsOverrides,
        shardMode: true,
        shardIndex: workerIndex,
        shardTotal: workerTotal,
        rootSeedQuery: singleSeedRoot,
        folderId,
        workspaceId: wid,
        routerOptions: effectiveRouterOpts,
        wsSettings,
        resolvedCookie: settingsBundle?.resolvedCookie || null,
        preloadedRow: settingsBundle?.newbornSettings,
        signal,
        nowMs,
        env
      });
    }

    return await runNewbornDiscovery(sql, {
      seedQueries,
      seedPinIds,
      seedBoards,
      rootSeedQuery: singleSeedRoot,
      folderId,
      workspaceId: wid,
      routerOptions: effectiveRouterOpts,
      wsSettings,
      resolvedCookie: settingsBundle?.resolvedCookie || null,
      preloadedRow: settingsBundle?.newbornSettings,
      signal,
      nowMs,
      env
    });
  };

  const targetWorkspaceIds = await resolveActiveWorkspaceIds(sql, parseOptionalWorkspaceId(rawWidInput));
  if (targetWorkspaceIds.length === 1) {
    return await runForWorkspace(targetWorkspaceIds[0]);
  }
  const results = [];
  for (const wid of targetWorkspaceIds) {
    if (signal?.aborted) break;
    results.push({ workspace_id: wid, result: await runForWorkspace(wid) });
  }
  return { ok: true, workspace_ids: targetWorkspaceIds, results };
}
