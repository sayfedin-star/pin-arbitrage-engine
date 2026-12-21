/**
 * scripts/lib/newborn-fleet-worker.mjs
 *
 * Stage 1 Sharded Newborn Worker (`db_run` & `discovery`) and Stage 2 Fleet Run Consolidator
 * + Executive Telemetry Summary (`<= 380 LOC`).
 */

import { sanitizeForJsonb } from '../../src/utils.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { runNewbornDiscovery } from '../../src/modules/newborn/harvester.mjs';
import { getNewbornOverview } from '../../src/modules/newborn/queries.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker,
  extractSettingsOverridesFromSnapshot,
  deepClonePlain
} from '../../src/modules/newborn/fleet-work-units.mjs';
import { disableHomeFeedInOverrides } from '../../src/modules/newborn/fleet-worker-slice.mjs';
import {
  fetchPendingShardWorkItems,
  getRunWorkItemSummary
} from '../../src/modules/newborn/work-items-repo.mjs';
import { isPlainObject, toPositiveIntOrNull } from './fleet-matrix.mjs';
import {
  DEFAULT_FLEET_WORKER_TOTAL,
  appendStepSummary
} from './fleet-runner.mjs';
import {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked
} from './newborn-fleet-dispatch.mjs';
import {
  consolidateNewbornDbRun,
  buildNewbornTelemetryMarkdown
} from './newborn-fleet-consolidate-helpers.mjs';

function resolveRawWorkspaceInput(parsedArgs, env) {
  return parsedArgs?.workspaceId !== undefined
    ? parsedArgs.workspaceId
    : [env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID].find((v) => v !== undefined && v !== null && String(v).trim() !== '');
}

async function persistShardPartialTimeoutFallback(sql, {
  runRowId, workerIndex, workerTotal, keywordsTotal, keywordsCompleted, keywordsRemaining, nowMs
}) {
  const shardKey = String(workerIndex);
  const shardSummary = sanitizeForJsonb({
    shard_index: workerIndex,
    shard_total: workerTotal,
    status: 'partial_timeout',
    stop_reason: 'worker_wall_clock_budget',
    partial_timeout: true,
    keywords_count: keywordsTotal,
    keywords_completed: keywordsCompleted,
    keywords_remaining: keywordsRemaining,
    completed_at: new Date(nowMs).toISOString()
  });
  await sql`
    UPDATE newborn_runs
    SET
      status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
      shards_completed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN shards_completed ELSE shards_completed + 1 END,
      shards_failed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') = 'failed' THEN GREATEST(0, shards_failed - 1) ELSE shards_failed END,
      progress_stage = CASE WHEN cancel_requested_at IS NOT NULL OR status = 'cancelled' THEN 'cancelled' ELSE 'running' END,
      progress_detail = ${`Fleet shard ${workerIndex + 1}/${workerTotal} paused at wall-clock budget (${keywordsCompleted}/${keywordsTotal} kw).`},
      progress_pct = LEAST(95, ROUND(((CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN shards_completed ELSE shards_completed + 1 END)::numeric / GREATEST(1, shards_total)) * 90)),
      telemetry = jsonb_set(jsonb_set(COALESCE(telemetry, '{}'::jsonb), '{shards}', COALESCE(telemetry->'shards', '{}'::jsonb), true), ARRAY['shards', ${shardKey}], ${jsonbParam(sql, shardSummary)}, true)
    WHERE id = ${runRowId};
  `.catch((dbErr) => {
    console.error('[newborn-fleet-worker] Failed to persist shard partial_timeout telemetry:', redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  });
}

async function runShardedOrDirectDiscovery(sql, {
  workspaceId,
  folderId = null,
  clusterId = null,
  existingRunId = null,
  runType = 'discovery',
  keywords = [],
  seedBoards = [],
  seedPinIds = [],
  baseSettingsOverrides = undefined,
  rootSeedQuery = null,
  shardMode = false,
  workerIndex = 0,
  workerTotal = 1,
  emptyReturnExtra = {},
  routerOptions,
  leaseOptions = {},
  signal,
  nowMs,
  env,
  chunkSize = undefined,
  maxWallClockMs = undefined,
  wallClockNow = undefined,
  snapshotStrategy = null,
  isResumedRun = false
}) {
  const settingsBundle = await getWorkspaceSettingsBundle(sql, workspaceId, {
    includeNewborn: true,
    includeCookieEnc: true,
    env
  });
  const wsSettings = settingsBundle?.wsSettings || null;
  const commonOpts = {
    workspaceId,
    folderId,
    rootSeedQuery,
    routerOptions,
    leaseMode: 'fleet',
    leaseOptions,
    wsSettings,
    resolvedCookie: settingsBundle?.resolvedCookie || null,
    preloadedRow: settingsBundle?.newbornSettings,
    signal,
    nowMs,
    env,
    ...(chunkSize !== undefined ? { chunkSize } : {}),
    ...(maxWallClockMs !== undefined ? { maxWallClockMs } : {}),
    ...(wallClockNow !== undefined ? { wallClockNow } : {}),
    ...(existingRunId ? { existingRunId } : {}),
    ...(clusterId != null ? { clusterId } : {})
  };

  if (shardMode) {
    let assignment = null;
    let stage0Pivots = null;
    let keywordPayloads = null;
    let workItemsManaged = false;

    if (existingRunId && typeof sql === 'function') {
      const [wiSummary, shardWork] = await Promise.all([
        getRunWorkItemSummary(sql, { runId: existingRunId, workspaceId }),
        fetchPendingShardWorkItems(sql, { runId: existingRunId, workspaceId, shardIndex: workerIndex })
      ]);
      if (wiSummary.total_work_items > 0) {
        workItemsManaged = true;
        stage0Pivots = shardWork.pivots;
        keywordPayloads = shardWork.keywordPayloads;
        if (snapshotStrategy !== 'multi_dimensional' || isResumedRun) {
          const myBoards = (seedBoards || []).filter((_, idx) => idx % workerTotal === workerIndex);
          const workerOverrides = baseSettingsOverrides ? deepClonePlain(baseSettingsOverrides) : {};
          if (workerIndex > 0) disableHomeFeedInOverrides(workerOverrides);
          if (Array.isArray(keywords) && keywords.length > 0) {
            workerOverrides.discovery = isPlainObject(workerOverrides.discovery) ? workerOverrides.discovery : {};
            workerOverrides.discovery.covered_search_queries = [...keywords];
          }
          const hasWork = shardWork.keywords.length > 0 || shardWork.pivots.length > 0 || myBoards.length > 0;
          assignment = {
            runType,
            myQueries: shardWork.keywords,
            myBoards,
            myPinIds: [],
            surfaceQueries: null,
            workerSettingsOverrides: Object.keys(workerOverrides).length > 0 ? workerOverrides : null,
            empty: !hasWork
          };
        }
      }
    }

    if (!assignment) {
      const shardPlan = planNewbornFleetShards({
        runType,
        keywords,
        seedBoards,
        seedPinIds,
        ...(baseSettingsOverrides ? { settingsOverrides: baseSettingsOverrides } : {}),
        workspaceSettings: wsSettings,
        requestedShards: workerTotal,
        maxShards: DEFAULT_FLEET_WORKER_TOTAL
      });
      assignment = resolveShardAssignmentForWorker(shardPlan, workerIndex, workerTotal);
    }

    if (assignment.empty) {
      return {
        ok: true,
        skipped: true,
        reason: 'empty_shard_slice',
        ...emptyReturnExtra,
        shard_index: workerIndex,
        shard_total: workerTotal
      };
    }
    const res = await runNewbornDiscovery(sql, {
      ...commonOpts,
      runType: assignment.runType || runType,
      seedQueries: assignment.myQueries,
      seedBoards: assignment.myBoards,
      seedPinIds: assignment.myPinIds,
      surfaceQueries: assignment.surfaceQueries || null,
      stage0Pivots,
      keywordPayloads,
      workItemsManaged,
      deferKeywordCompletion: Boolean(workItemsManaged && snapshotStrategy === 'multi_dimensional' && !isResumedRun),
      shardMode: true,
      shardIndex: workerIndex,
      shardTotal: workerTotal,
      settingsOverrides: assignment.workerSettingsOverrides
    });
    const hitBudgetTimeout = Boolean(
      res?.partial_timeout === true ||
      res?.stop_reason === 'worker_wall_clock_budget' ||
      res?.shard_status === 'partial_timeout'
    );
    if (hitBudgetTimeout) {
      const keywordsTotal = Array.isArray(assignment.myQueries) ? assignment.myQueries.length : 0;
      const keywordsCompleted = res?.keywords_completed !== undefined
        ? Math.max(0, Number(res.keywords_completed) || 0)
        : 0;
      const keywordsRemaining = res?.keywords_remaining !== undefined
        ? Math.max(0, Number(res.keywords_remaining) || 0)
        : Math.max(0, keywordsTotal - keywordsCompleted);
      if (existingRunId && sql && typeof sql === 'function' && !res?.shard_telemetry_persisted) {
        await persistShardPartialTimeoutFallback(sql, {
          runRowId: existingRunId,
          workerIndex,
          workerTotal,
          keywordsTotal,
          keywordsCompleted,
          keywordsRemaining,
          nowMs
        });
      }
      return {
        ...res,
        ok: true,
        partial_timeout: true,
        stop_reason: 'worker_wall_clock_budget',
        shard_status: 'partial_timeout',
        keywords_completed: keywordsCompleted,
        keywords_remaining: keywordsRemaining
      };
    }
    return res;
  }

  return await runNewbornDiscovery(sql, {
    ...commonOpts,
    seedQueries: keywords,
    seedPinIds,
    seedBoards
  });
}

/**
 * Stage 1: Executes a single sharded or coordinator Newborn fleet worker
 * (`db_run` or `discovery`).
 */
export async function runNewbornFleetWorker({
  sql,
  parsedArgs,
  env = process.env,
  routerOptions = {},
  leaseOptions = {},
  signal = null,
  nowMs = Date.now(),
  chunkSize = undefined,
  maxWallClockMs = undefined,
  wallClockNow = undefined
}) {
  const {
    mode, runId, clusterId, folderId = null,
    seedQueries, seedPinIds, seedBoards, sliceInputs = false,
    workerIndex, workerTotal
  } = parsedArgs;
  const rawWidInput = resolveRawWorkspaceInput(parsedArgs, env);
  const effectiveRouterOpts = { env, ...routerOptions };

  if (mode === 'db_run') {
    if (!runId) throw new Error('db_run mode requires a valid positive --run-id / NEWBORN_RUN_ID.');
    if (!sql || typeof sql !== 'function') throw new Error('db_run mode requires an active database connection.');

    const [runRow] = await sql`
      SELECT
        id, run_type, workspace_id, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, telemetry, cluster_id, folder_id, shards_total
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;
    if (!runRow) return { ok: true, skipped: true, reason: 'run_not_found', run_id: runId };
    if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
      return { ok: true, skipped: true, reason: 'cancelled', run_id: runId };
    }
    const resolvedWorkspaceId = toPositiveIntOrNull(runRow.workspace_id);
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
    const snapshot = isPlainObject(runRow.config_snapshot) ? runRow.config_snapshot : {};
    const snapshotStrategy = snapshot?.shard_plan?.strategy || null;
    const isResumedRun = Number(runRow.telemetry?.resume_attempt || 0) > 0 || snapshotStrategy === 'work_items_resumed';
    const effectiveTotal = Math.max(1, Number(workerTotal) || Number(runRow.shards_total) || 1);
    const effectiveIndex = Math.max(0, Math.min(effectiveTotal - 1, Number(workerIndex) || 0));

    return await runShardedOrDirectDiscovery(sql, {
      workspaceId: resolvedWorkspaceId,
      folderId: runRow.folder_id ?? null,
      clusterId: runRow.cluster_id ?? clusterId ?? null,
      existingRunId: runId,
      runType: runRow.run_type || 'discovery',
      keywords: allKeywords,
      seedBoards: Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : (seedBoards || []),
      seedPinIds: Array.isArray(snapshot.seed_pin_ids) ? snapshot.seed_pin_ids : (seedPinIds || []),
      baseSettingsOverrides: extractSettingsOverridesFromSnapshot(snapshot),
      snapshotStrategy,
      isResumedRun,
      rootSeedQuery: resolvedRootSeedQuery,
      shardMode: true,
      workerIndex: effectiveIndex,
      workerTotal: effectiveTotal,
      emptyReturnExtra: { run_id: runId },
      routerOptions: effectiveRouterOpts,
      leaseOptions,
      signal,
      nowMs,
      env,
      chunkSize,
      maxWallClockMs,
      wallClockNow
    });
  }

  if (folderId && await isNewbornCampaignBlocked(sql, folderId)) {
    return { ok: true, skipped: true, reason: 'folder_paused_or_blocked', folder_id: folderId };
  }

  const shouldSliceInputs = Boolean(sliceInputs && workerTotal > 1);
  const singleSeedRoot = Array.isArray(seedQueries) && seedQueries.length === 1
    ? String(seedQueries[0] || '').trim().toLowerCase() || null
    : null;
  const runForWorkspace = (wid) => runShardedOrDirectDiscovery(sql, {
    workspaceId: wid,
    folderId,
    keywords: seedQueries,
    seedBoards,
    seedPinIds,
    rootSeedQuery: singleSeedRoot,
    shardMode: shouldSliceInputs,
    workerIndex,
    workerTotal,
    emptyReturnExtra: { workspace_id: wid },
    routerOptions: effectiveRouterOpts,
    leaseOptions,
    signal,
    nowMs,
    env,
    chunkSize,
    maxWallClockMs,
    wallClockNow
  });

  const targetWorkspaceIds = await resolveActiveWorkspaceIds(sql, parseOptionalWorkspaceId(rawWidInput));
  if (targetWorkspaceIds.length === 1) return await runForWorkspace(targetWorkspaceIds[0]);
  const results = [];
  for (const wid of targetWorkspaceIds) {
    if (signal?.aborted) break;
    results.push({ workspace_id: wid, result: await runForWorkspace(wid) });
  }
  return { ok: true, workspace_ids: targetWorkspaceIds, results };
}

/**
 * Stage 2: Consolidates DB-backed Fleet runs (final status & authoritative counts)
 * + Executive Telemetry Summary backed by `workspace_newborn_pins`.
 */
export async function runNewbornFleetConsolidate({ sql, parsedArgs = null, env = process.env, nowMs = Date.now() }) {
  const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;
  const runId = parsedArgs?.runId ?? parsePositiveInt(env?.NEWBORN_RUN_ID ?? env?.RUN_ID);
  const requestedWid = parseOptionalWorkspaceId(resolveRawWorkspaceInput(parsedArgs, env));
  const { wid, consolidatedRun } = await consolidateNewbornDbRun(sql, { runId, requestedWid, nowMs, env });

  const summaryWorkspaceIds = (wid !== null && (consolidatedRun || requestedWid !== null))
    ? [wid]
    : await resolveActiveWorkspaceIds(sql, null);
  const overviews = [];
  for (const wsId of summaryWorkspaceIds) {
    overviews.push({ workspace_id: wsId, overview: await getNewbornOverview(sql, env, { workspaceId: wsId, includeHighlights: true, includeCookieEnc: false }) });
  }
  const overview = overviews[0]?.overview || { counts: {}, cookie_status: {}, crossover_highlights: [] };

  const md = buildNewbornTelemetryMarkdown({ consolidatedRun, overview });
  appendStepSummary(md, stepSummaryPath);
  if (overviews.length > 1) {
    return { ...overview, workspace_ids: summaryWorkspaceIds, workspaces: overviews, ...(consolidatedRun ? { consolidated_run: consolidatedRun } : {}) };
  }
  return consolidatedRun ? { ...overview, consolidated_run: consolidatedRun } : overview;
}
