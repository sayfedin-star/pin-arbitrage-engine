/**
 * scripts/lib/newborn-fleet-dispatch.mjs
 *
 * Stage 0 Newborn Fleet Orchestrator & Schedule Evaluator (`< 280 LOC`).
 * - Gates active campaign selection with `activeNewbornCampaignFilterSql(sql, 'kf')`.
 * - Batches multi-workspace settings & watchlist COUNT(*) queries (`2` queries instead of `2*W`).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { getNewbornSettings, evaluateAutomationSchedule } from '../../src/modules/newborn/settings.mjs';
import { extractSettingsOverridesFromSnapshot } from '../../src/modules/newborn/fleet-work-units.mjs';
import { planAndPersistStage0WorkItems } from '../../src/modules/newborn/stage0-pivot-planner.mjs';
import { reapStaleNewbornRuns } from '../../src/modules/newborn/run-queue-state.mjs';
import { parseStrictPositiveInt as parsePositiveInt } from '../../src/lib/validators.mjs';
import { isPlainObject } from './fleet-matrix.mjs';
import {
  appendStepSummary,
  emitFleetDispatchOutputs,
  DEFAULT_FLEET_WORKER_TOTAL,
  parseOptionalWorkspaceId
} from './fleet-runner.mjs';
import { resolveFleetLaneBudget } from './fleet-lane-budget.mjs';
import { isCiRedactionEnabled } from '../../src/lib/ci-redaction.mjs';
import {
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked,
  isClusterCampaignBlocked,
  buildGitHubRunUrl,
  buildWorkspaceFleetTasks,
  enforceCompactNewbornMatrix
} from './newborn-fleet-dispatch-tasks.mjs';

export {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked
};

const TERMINAL_RUN_STATUSES = new Set(['completed', 'partial', 'partial_rate_limited', 'cancelled', 'failed']);

async function loadWorkspaceSettingsBundleMap(sql, workspaceIds = [], env = process.env) {
  const bundlesByWid = new Map();
  for (const wid of workspaceIds) {
    const numWid = Number(wid);
    const bundle = await getWorkspaceSettingsBundle(sql, numWid, { includeNewborn: true, includeCookieEnc: false, env: env || {} });
    const newbornSettings = await getNewbornSettings(sql, { workspaceId: numWid, preloadedRow: bundle?.newbornSettings });
    bundlesByWid.set(numWid, { wsSettings: bundle?.wsSettings || null, newbornSettings });
  }
  return bundlesByWid;
}

async function dispatchDbRunMode({ sql, wid, resolvedRunId, resolvedClusterId, preloadedRunRow, parsedArgs, env, nowMs }) {
  let primarySchedule = null;
  let totalWatchlistCount = 0;
  let clusterId = resolvedClusterId;
  let wsSettings = null;

  if (wid !== null) {
    const bundlesMap = await loadWorkspaceSettingsBundleMap(sql, [wid], env);
    const entry = bundlesMap.get(Number(wid));
    wsSettings = entry?.wsSettings || null;
    primarySchedule = evaluateAutomationSchedule(entry?.newbornSettings, new Date(nowMs));
  }

  if (!resolvedRunId) return { matrixTasks: [], skipReason: 'missing_run_id', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
  if (!sql || typeof sql !== 'function') return { matrixTasks: [], skipReason: 'database_unavailable', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
  if (wid === null) return { matrixTasks: [], skipReason: preloadedRunRow ? 'missing_workspace_id' : 'run_not_found', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };

  const runRow = preloadedRunRow;
  if (!clusterId && runRow?.cluster_id) clusterId = Number(runRow.cluster_id) || null;
  if (!runRow) return { matrixTasks: [], skipReason: 'run_not_found', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
  if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
    return { matrixTasks: [], skipReason: 'run_cancelled', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
  }

  const folderPaused = runRow.folder_id
    ? await isNewbornCampaignBlocked(sql, runRow.folder_id)
    : (clusterId ? await isClusterCampaignBlocked(sql, clusterId) : false);
  if (folderPaused) {
    await sql`
      UPDATE newborn_runs
      SET
        status = 'cancelled',
        progress_stage = 'cancelled',
        progress_detail = 'Skipped: campaign folder is paused or Newborn crawling is disabled.',
        completed_at = COALESCE(completed_at, NOW())
      WHERE id = ${resolvedRunId}
        AND status NOT IN ('completed', 'partial', 'partial_rate_limited', 'cancelled', 'failed');
    `;
    return { matrixTasks: [], skipReason: 'folder_paused_or_blocked', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
  }
  if (TERMINAL_RUN_STATUSES.has(String(runRow.status || ''))) {
    return { matrixTasks: [], skipReason: 'run_already_terminal', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
  }

  const selectedKw = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
    ? runRow.selected_keywords
    : (Array.isArray(runRow.seed_queries) && runRow.seed_queries.length > 0
      ? runRow.seed_queries
      : (parsedArgs.seedQueries || []));
  const snapshot = isPlainObject(runRow.config_snapshot) ? runRow.config_snapshot : {};
  const runType = runRow.run_type || 'discovery';
  const laneBudget = resolveFleetLaneBudget({ workflow: 'newborn', runType, keywordCount: selectedKw.length, env });
  const stage0Plan = await planAndPersistStage0WorkItems(sql, {
    runId: resolvedRunId,
    workspaceId: wid,
    runType,
    keywords: selectedKw,
    seedBoards: Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : [],
    settingsOverrides: extractSettingsOverridesFromSnapshot(snapshot),
    workspaceSettings: wsSettings,
    country: snapshot.country || snapshot.discovery?.country || 'US',
    requestedShards: parsedArgs.shards || (Number(runRow.telemetry?.resume_attempt || 0) > 0 ? null : (runRow.shards_total ? Number(runRow.shards_total) : null)),
    maxShards: laneBudget.maxShards,
    env,
    nowMs
  });
  const effectiveShards = stage0Plan.effectiveShards;
  if (effectiveShards <= 0) {
    return {
      matrixTasks: [],
      skipReason: stage0Plan.skipReason || 'no_pending_work_items',
      primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId
    };
  }

  const { githubRunId, githubRunUrl } = buildGitHubRunUrl(env);
  const stageDetail = stage0Plan.resumed
    ? `Fleet resumed (${effectiveShards} shard${effectiveShards === 1 ? '' : 's'}, ${stage0Plan.pendingWorkItems} pending items)…`
    : `Fleet dispatched (${effectiveShards} shard${effectiveShards === 1 ? '' : 's'}, ${stage0Plan.keywordsCount} kw + ${stage0Plan.pivotsCount} pivots)…`;
  const updatedSnapshot = {
    ...snapshot,
    shard_plan: {
      ...(isPlainObject(snapshot.shard_plan) ? snapshot.shard_plan : {}),
      strategy: stage0Plan.strategy,
      effective_shards: effectiveShards
    }
  };
  const startedRows = await sql`
    UPDATE newborn_runs
    SET
      status = 'running',
      progress_stage = 'running',
      progress_detail = ${stageDetail},
      progress_pct = GREATEST(progress_pct, 5),
      shards_total = ${effectiveShards},
      config_snapshot = ${jsonbParam(sql, updatedSnapshot)},
      github_run_id = COALESCE(${githubRunId}::bigint, github_run_id),
      github_run_url = COALESCE(${githubRunUrl}::text, github_run_url),
      started_at = CASE WHEN status IN ('waiting_for_serp', 'queued') THEN NOW() ELSE started_at END
    WHERE id = ${resolvedRunId}
      AND status IN ('waiting_for_serp', 'queued', 'running')
      AND cancel_requested_at IS NULL
    RETURNING id;
  `;
  if (!Array.isArray(startedRows) || startedRows.length === 0) {
    const checkRows = await sql`SELECT status, cancel_requested_at FROM newborn_runs WHERE id = ${resolvedRunId} LIMIT 1;`;
    const latest = Array.isArray(checkRows) ? checkRows[0] : null;
    if (latest && (latest.cancel_requested_at || TERMINAL_RUN_STATUSES.has(String(latest.status || '')))) {
      return {
        matrixTasks: [],
        skipReason: latest.cancel_requested_at || latest.status === 'cancelled' ? 'run_cancelled' : 'run_already_terminal',
        primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId
      };
    }
  }

  // Strictly compact GHA matrix (< 2 KB at 20 shards); shards read assignments from `newborn_run_work_items`
  const matrixTasks = Array.from({ length: effectiveShards }, (_, w) => ({
    run_id: String(resolvedRunId),
    worker_index: w,
    worker_total: effectiveShards
  }));
  return { matrixTasks, skipReason: '', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
}

async function dispatchScheduledWorkspaces({ sql, targetWorkspaceIds, parsedArgs, ciRedact, env, nowMs }) {
  if (!Array.isArray(targetWorkspaceIds) || targetWorkspaceIds.length === 0) {
    return { matrixTasks: [], skipReason: 'no_active_workspaces', primarySchedule: null, totalWatchlistCount: 0 };
  }
  const bundlesMap = await loadWorkspaceSettingsBundleMap(sql, targetWorkspaceIds, env);
  const isMultiWs = targetWorkspaceIds.length > 1;
  const dueWorkspaces = [];
  let primarySchedule = null;
  let lastWsSkip = '';

  for (const wid of targetWorkspaceIds) {
    const entry = bundlesMap.get(Number(wid));
    const schedule = evaluateAutomationSchedule(entry?.newbornSettings, new Date(nowMs));
    if (!primarySchedule) primarySchedule = schedule;
    const scheduleDue = schedule?.should_run !== undefined
      ? Boolean(schedule.should_run)
      : Boolean(schedule?.discovery_due);
    if (!parsedArgs?.force && !scheduleDue) {
      lastWsSkip = !schedule.auto_track_enabled
        ? 'auto_track_disabled'
        : (schedule.cooldown_active
          ? 'cooldown_active'
          : (!schedule.in_target_window ? 'outside_target_window' : 'schedule_not_due'));
      continue;
    }
    dueWorkspaces.push({ wid, wsSettings: entry?.wsSettings || null });
  }

  if (dueWorkspaces.length === 0) {
    return { matrixTasks: [], skipReason: lastWsSkip || 'schedule_not_due', primarySchedule, totalWatchlistCount: 0 };
  }

  const laneBudget = resolveFleetLaneBudget({ workflow: 'newborn', runType: 'auto_cycle', env });
  const planned = dueWorkspaces.map((item) => {
    const built = buildWorkspaceFleetTasks({ parsedArgs, wsSettings: item.wsSettings, maxShards: laneBudget.maxShards, ciRedact });
    if (built.skipReason) lastWsSkip = built.skipReason;
    return { ...item, tasks: built.wsTasks };
  });
  const totalDesired = planned.reduce((sum, p) => sum + p.tasks.length, 0);
  const activeWsCount = planned.filter((p) => p.tasks.length > 0).length;
  const shardBudgetCap = Math.min(DEFAULT_FLEET_WORKER_TOTAL, Math.max(laneBudget.maxShards, activeWsCount));

  if (totalDesired > shardBudgetCap) {
    const budgets = planned.map((p) => (p.tasks.length > 0 ? 1 : 0));
    let used = budgets.reduce((a, b) => a + b, 0);
    while (used < shardBudgetCap) {
      let progressed = false;
      for (let i = 0; i < planned.length && used < shardBudgetCap; i++) {
        if (budgets[i] < planned[i].tasks.length) {
          budgets[i] += 1;
          used += 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
    for (let i = 0; i < planned.length; i++) {
      if (budgets[i] === 0) {
        planned[i].tasks = [];
      } else if (budgets[i] < planned[i].tasks.length) {
        const rebuilt = buildWorkspaceFleetTasks({
          parsedArgs: { ...parsedArgs, shards: budgets[i] },
          wsSettings: planned[i].wsSettings,
          maxShards: budgets[i],
          ciRedact
        });
        planned[i].tasks = rebuilt.wsTasks.slice(0, budgets[i]);
      }
    }
  }

  const matrixTasks = [];
  for (const item of planned) {
    for (const task of item.tasks) {
      task.workspace_id = String(item.wid);
      if (isMultiWs) task.label = `[WS ${item.wid}] ${task.label}`;
      matrixTasks.push(task);
    }
  }

  return {
    matrixTasks,
    skipReason: matrixTasks.length === 0 ? lastWsSkip : '',
    primarySchedule,
    totalWatchlistCount: 0
  };
}

/**
 * Stage 0: Evaluates dynamic settings/schedule and emits deterministic worker matrix tasks.
 */
export async function runNewbornFleetDispatch({ sql, parsedArgs, env = process.env, nowMs = Date.now() }) {
  const githubOutputPath = env?.GITHUB_OUTPUT || null;
  const stepSummaryPath = env?.GITHUB_STEP_SUMMARY || null;
  const ciRedact = isCiRedactionEnabled(env);

  const rawWidInput = parsedArgs?.workspaceId !== undefined
    ? parsedArgs.workspaceId
    : [env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID].find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const requestedWid = parseOptionalWorkspaceId(rawWidInput);
  const requestedMode = (parsedArgs.targetMode === 'db_run' || parsedArgs.runId) ? 'db_run' : 'discovery';

  const resolvedRunId = parsedArgs.runId || null;
  let resolvedClusterId = parsedArgs.clusterId || null;
  let preloadedRunRow = null;

  if (requestedMode === 'db_run' && resolvedRunId && sql && typeof sql === 'function') {
    const rows = await sql`
      SELECT
        id, workspace_id, run_type, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, shards_total, cluster_id, folder_id, telemetry
      FROM newborn_runs
      WHERE id = ${resolvedRunId}
      LIMIT 1;
    `;
    preloadedRunRow = rows?.[0] || null;
  }

  const resolvedDbRunWid = parsePositiveInt(preloadedRunRow?.workspace_id) || requestedWid;
  const resolvedFolderId = parsePositiveInt(preloadedRunRow?.folder_id) || parsePositiveInt(parsedArgs?.folderId) || null;
  if (sql && typeof sql === 'function') {
    await reapStaleNewbornRuns(sql, {
      workspaceId: requestedMode === 'db_run' ? resolvedDbRunWid : requestedWid,
      nowMs,
      excludeRunId: resolvedRunId,
      env
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[newborn-fleet-dispatch] reapStaleNewbornRuns warning:', redactSecrets(err?.message || String(err)));
      return { reapedCount: 0, reapedIds: [] };
    });
  }
  const targetWorkspaceIds = requestedMode === 'db_run'
    ? (resolvedDbRunWid !== null ? [resolvedDbRunWid] : [])
    : await resolveActiveWorkspaceIds(sql, requestedWid);

  let dispatchRes;
  if (requestedMode === 'db_run') {
    dispatchRes = await dispatchDbRunMode({
      sql,
      wid: targetWorkspaceIds[0] ?? null,
      resolvedRunId,
      resolvedClusterId,
      preloadedRunRow,
      parsedArgs,
      env,
      nowMs
    });
    resolvedClusterId = dispatchRes.resolvedClusterId;
  } else if (
    (parsedArgs.folderId && await isNewbornCampaignBlocked(sql, parsedArgs.folderId)) ||
    (resolvedClusterId && await isClusterCampaignBlocked(sql, resolvedClusterId))
  ) {
    const bundlesMap = targetWorkspaceIds.length > 0
      ? await loadWorkspaceSettingsBundleMap(sql, [targetWorkspaceIds[0]], env)
      : new Map();
    const settings = targetWorkspaceIds.length > 0
      ? (bundlesMap.get(Number(targetWorkspaceIds[0]))?.newbornSettings || {})
      : {};
    dispatchRes = {
      matrixTasks: [],
      skipReason: 'folder_paused_or_blocked',
      primarySchedule: evaluateAutomationSchedule(settings, new Date(nowMs)),
      totalWatchlistCount: 0
    };
  } else {
    dispatchRes = await dispatchScheduledWorkspaces({
      sql,
      targetWorkspaceIds,
      parsedArgs,
      ciRedact,
      env,
      nowMs
    });
  }

  const { matrixTasks: rawMatrixTasks, skipReason, primarySchedule, totalWatchlistCount } = dispatchRes;
  const { matrixTasks } = enforceCompactNewbornMatrix(rawMatrixTasks);
  const outputWorkspaceId = requestedMode === 'db_run'
    ? (targetWorkspaceIds[0] !== undefined ? String(targetWorkspaceIds[0]) : '')
    : (requestedWid !== null ? String(requestedWid) : (targetWorkspaceIds.length === 1 ? String(targetWorkspaceIds[0]) : 'all'));
  const schedule = primarySchedule || evaluateAutomationSchedule({}, new Date(nowMs));
  const watchlistCount = totalWatchlistCount;

  await emitFleetDispatchOutputs({
    mode: requestedMode,
    modeKey: 'effective_mode',
    matrixTasks,
    githubOutputPath,
    label: 'Newborn Stage-0 matrix_tasks',
    extraOutputs: {
      skip_reason: skipReason,
      run_id: resolvedRunId ? String(resolvedRunId) : '',
      cluster_id: resolvedClusterId ? String(resolvedClusterId) : '',
      folder_id: resolvedFolderId ? String(resolvedFolderId) : '',
      workspace_id: outputWorkspaceId
    }
  });

  if (stepSummaryPath) {
    let md = '## Newborn Breakout Hunter — Stage 0 Fleet Dispatcher\n\n';
    md += `- **Requested Mode**: \`${requestedMode}\`\n`;
    md += `- **Workspaces**: \`${outputWorkspaceId}\` (${targetWorkspaceIds.join(', ')})\n`;
    if (resolvedRunId) md += `- **DB Run ID**: \`#${resolvedRunId}\`${resolvedClusterId ? ` (Cluster \`#${resolvedClusterId}\`)` : ''}\n`;
    md += `- **Auto-Track Master Switch**: \`${schedule.auto_track_enabled ? 'ENABLED' : 'DISABLED'}\`\n`;
    md += `- **UTC Target Window**: \`${schedule.target_window_utc.start_hour}:00–${schedule.target_window_utc.end_hour}:59 UTC\` (In Window: \`${schedule.in_target_window}\`)\n`;
    md += `- **Staged Watchlist Queue**: **${watchlistCount}** pins\n`;
    md += `- **Dispatched Worker Tasks**: **${matrixTasks.length}**${skipReason ? ` (Skipped: \`${skipReason}\`)` : ''}\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  return {
    ok: true,
    effectiveMode: requestedMode,
    workspaceId: requestedWid,
    workspaceIds: targetWorkspaceIds,
    runId: resolvedRunId,
    clusterId: resolvedClusterId,
    folderId: resolvedFolderId,
    taskCount: matrixTasks.length,
    skipReason: skipReason || null,
    schedule,
    watchlistCount,
    matrixTasks
  };
}
