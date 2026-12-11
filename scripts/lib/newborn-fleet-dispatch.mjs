/**
 * scripts/lib/newborn-fleet-dispatch.mjs
 *
 * Stage 0 Newborn Fleet Orchestrator & Schedule Evaluator (`< 280 LOC`).
 * - Gates active campaign selection with `activeNewbornCampaignFilterSql(sql, 'kf')`.
 * - Batches multi-workspace settings & watchlist COUNT(*) queries (`2` queries instead of `2*W`).
 */

import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  getNewbornSettings,
  evaluateAutomationSchedule
} from '../../src/modules/newborn/settings.mjs';
import {
  planNewbornFleetShards,
  extractSettingsOverridesFromSnapshot
} from '../../src/modules/newborn/fleet-work-units.mjs';
import { reapStaleNewbornRuns } from '../../src/modules/newborn/run-queue-state.mjs';
import { parseStrictPositiveInt as parsePositiveInt } from '../../src/lib/validators.mjs';
import { activeNewbornCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import {
  writeGitHubOutput,
  appendStepSummary,
  DEFAULT_FLEET_WORKER_TOTAL,
  parseOptionalWorkspaceId
} from './fleet-runner.mjs';
import { isCiRedactionEnabled } from '../../src/lib/ci-redaction.mjs';
import {
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked,
  isClusterCampaignBlocked,
  buildGitHubRunUrl,
  buildWorkspaceFleetTasks
} from './newborn-fleet-dispatch-tasks.mjs';

export {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  resolveActiveWorkspaceIds,
  isNewbornCampaignBlocked
};

const TERMINAL_RUN_STATUSES = new Set([
  'completed',
  'partial',
  'partial_rate_limited',
  'cancelled',
  'failed'
]);

async function countWorkspaceWatchlistPins(sql, workspaceIds = []) {
  const counts = new Map();
  if (!sql || typeof sql !== 'function' || !Array.isArray(workspaceIds) || workspaceIds.length === 0) {
    return counts;
  }
  const rows = await sql`
    SELECT wnp.workspace_id, COUNT(*)::int AS total
    FROM workspace_newborn_pins wnp
    JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    LEFT JOIN keyword_folders kf
      ON kf.id = wnp.folder_id
     AND kf.workspace_id = wnp.workspace_id
    WHERE wnp.workspace_id = ANY(${workspaceIds}::int[])
      AND wnp.stage = 'watchlist'
      AND (wnp.folder_id IS NULL OR ${activeNewbornCampaignFilterSql(sql, 'kf')})
    GROUP BY wnp.workspace_id;
  `;
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 1 && list[0]?.workspace_id == null && list[0]?.total != null) {
    const sharedTotal = Number(list[0].total || 0);
    for (const wid of workspaceIds) counts.set(Number(wid), sharedTotal);
    return counts;
  }
  for (const row of list) {
    const wid = Number(row?.workspace_id);
    if (Number.isInteger(wid) && wid > 0) counts.set(wid, Number(row?.total || 0));
  }
  return counts;
}

async function loadWorkspaceNewbornSettingsMap(sql, workspaceIds = []) {
  const rowsByWid = new Map();
  if (sql && typeof sql === 'function' && Array.isArray(workspaceIds) && workspaceIds.length > 0) {
    const rows = await sql`
      SELECT workspace_id, newborn_settings, max_pin_age_days, min_repin_count, min_save_count, updated_at
      FROM workspace_settings
      WHERE workspace_id = ANY(${workspaceIds}::int[]);
    `;
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 1 && list[0]?.workspace_id == null) {
      for (const wid of workspaceIds) rowsByWid.set(Number(wid), list[0]);
    } else {
      for (const row of list) {
        const wid = Number(row?.workspace_id);
        if (Number.isInteger(wid) && wid > 0) rowsByWid.set(wid, row);
      }
    }
  }
  const settingsByWid = new Map();
  for (const wid of workspaceIds) {
    const preloadedRow = rowsByWid.has(Number(wid)) ? rowsByWid.get(Number(wid)) : null;
    settingsByWid.set(Number(wid), await getNewbornSettings(sql, { workspaceId: wid, preloadedRow }));
  }
  return settingsByWid;
}

async function dispatchDbRunMode({ sql, wid, resolvedRunId, resolvedClusterId, preloadedRunRow, parsedArgs, env, nowMs }) {
  let primarySchedule = null;
  let totalWatchlistCount = 0;
  let clusterId = resolvedClusterId;

  if (wid !== null) {
    const [settingsMap, countsMap] = await Promise.all([
      loadWorkspaceNewbornSettingsMap(sql, [wid]),
      countWorkspaceWatchlistPins(sql, [wid])
    ]);
    primarySchedule = evaluateAutomationSchedule(settingsMap.get(Number(wid)), new Date(nowMs));
    totalWatchlistCount = countsMap.get(Number(wid)) || 0;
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
  const snapshot = runRow.config_snapshot && typeof runRow.config_snapshot === 'object' ? runRow.config_snapshot : {};
  const wsSettings = await getWorkspaceSettings(sql, wid);
  const shardPlan = planNewbornFleetShards({
    runType: runRow.run_type || 'discovery',
    keywords: selectedKw,
    seedBoards: Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : [],
    seedPinIds: Array.isArray(snapshot.seed_pin_ids) ? snapshot.seed_pin_ids : [],
    settingsOverrides: extractSettingsOverridesFromSnapshot(snapshot),
    workspaceSettings: wsSettings,
    requestedShards: parsedArgs.shards || Number(runRow.shards_total) || null,
    maxShards: DEFAULT_FLEET_WORKER_TOTAL
  });
  const effectiveShards = shardPlan.effectiveShards;

  const { githubRunId, githubRunUrl } = buildGitHubRunUrl(env);
  await sql`
    UPDATE newborn_runs
    SET
      status = 'running',
      progress_stage = 'running',
      progress_detail = ${`Fleet dispatched (${effectiveShards} parallel shard${effectiveShards === 1 ? '' : 's'})…`},
      progress_pct = GREATEST(progress_pct, 5),
      shards_total = ${effectiveShards},
      github_run_id = COALESCE(${githubRunId}::bigint, github_run_id),
      github_run_url = COALESCE(${githubRunUrl}::text, github_run_url)
    WHERE id = ${resolvedRunId}
      AND status IN ('queued', 'running');
  `;

  const matrixTasks = Array.from({ length: effectiveShards }, (_, w) => ({
    mode: 'db_run',
    workspace_id: String(wid),
    run_id: String(resolvedRunId),
    cluster_id: clusterId ? String(clusterId) : '',
    label: `Run #${resolvedRunId} Shard ${w + 1}/${effectiveShards}`,
    query: '',
    boards: '',
    pin_ids: '',
    worker_index: w,
    worker_slot: w + 1,
    worker_total: effectiveShards,
    force: 'true'
  }));
  return { matrixTasks, skipReason: '', primarySchedule, totalWatchlistCount, resolvedClusterId: clusterId };
}

async function dispatchScheduledWorkspaces({ sql, targetWorkspaceIds, requestedMode, effectiveForce, parsedArgs, ciRedact, nowMs }) {
  const [settingsMap, countsMap] = await Promise.all([
    loadWorkspaceNewbornSettingsMap(sql, targetWorkspaceIds),
    countWorkspaceWatchlistPins(sql, targetWorkspaceIds)
  ]);

  const isMultiWs = targetWorkspaceIds.length > 1;
  const matrixTasks = [];
  let primarySchedule = null;
  let totalWatchlistCount = 0;
  let lastWsSkip = '';

  for (const wid of targetWorkspaceIds) {
    const schedule = evaluateAutomationSchedule(settingsMap.get(Number(wid)), new Date(nowMs));
    if (!primarySchedule) primarySchedule = schedule;

    const wsWatchlistCount = countsMap.get(Number(wid)) || 0;
    totalWatchlistCount += wsWatchlistCount;

    const { wsTasks, skipReason: wsSkip } = buildWorkspaceFleetTasks({
      requestedMode,
      effectiveForce,
      schedule,
      wsWatchlistCount,
      parsedArgs,
      ciRedact,
      env: process.env
    });
    if (wsSkip) lastWsSkip = wsSkip;

    for (const task of wsTasks) {
      task.workspace_id = String(wid);
      if (isMultiWs) task.label = `[WS ${wid}] ${task.label}`;
      matrixTasks.push(task);
    }
  }

  return {
    matrixTasks,
    skipReason: matrixTasks.length === 0 ? lastWsSkip : '',
    primarySchedule,
    totalWatchlistCount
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
  const isScheduledEvent = String(env?.GITHUB_EVENT_NAME || '').toLowerCase() === 'schedule';
  const effectiveForce = parsedArgs.force || (!isScheduledEvent && parsedArgs.targetMode !== 'auto_cycle');
  const requestedMode = (parsedArgs.targetMode === 'db_run' || parsedArgs.runId) ? 'db_run' : (parsedArgs.targetMode || 'auto_cycle');

  const resolvedRunId = parsedArgs.runId || null;
  let resolvedClusterId = parsedArgs.clusterId || null;
  let preloadedRunRow = null;

  if (requestedMode === 'db_run' && resolvedRunId && sql && typeof sql === 'function') {
    const rows = await sql`
      SELECT
        id, workspace_id, run_type, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, shards_total, cluster_id, folder_id
      FROM newborn_runs
      WHERE id = ${resolvedRunId}
      LIMIT 1;
    `;
    preloadedRunRow = rows?.[0] || null;
  }

  const resolvedDbRunWid = parsePositiveInt(preloadedRunRow?.workspace_id) || requestedWid;
  if (sql && typeof sql === 'function') {
    await reapStaleNewbornRuns(sql, {
      workspaceId: requestedMode === 'db_run' ? resolvedDbRunWid : requestedWid,
      nowMs,
      excludeRunId: resolvedRunId
    }).catch(() => ({ reapedCount: 0, reapedIds: [] }));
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
    const settings = await getNewbornSettings(sql, { workspaceId: targetWorkspaceIds[0] });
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
      requestedMode,
      effectiveForce,
      parsedArgs,
      ciRedact,
      nowMs
    });
  }

  const { matrixTasks, skipReason, primarySchedule, totalWatchlistCount } = dispatchRes;
  const outputWorkspaceId = requestedMode === 'db_run'
    ? (targetWorkspaceIds[0] !== undefined ? String(targetWorkspaceIds[0]) : '')
    : (requestedWid !== null ? String(requestedWid) : (targetWorkspaceIds.length === 1 ? String(targetWorkspaceIds[0]) : 'all'));
  const schedule = primarySchedule || evaluateAutomationSchedule({}, new Date(nowMs));
  const watchlistCount = totalWatchlistCount;

  await writeGitHubOutput('effective_mode', requestedMode, githubOutputPath);
  await writeGitHubOutput('task_count', String(matrixTasks.length), githubOutputPath);
  await writeGitHubOutput('matrix_tasks', JSON.stringify(matrixTasks), githubOutputPath);
  await writeGitHubOutput('skip_reason', skipReason, githubOutputPath);
  await writeGitHubOutput('run_id', resolvedRunId ? String(resolvedRunId) : '', githubOutputPath);
  await writeGitHubOutput('cluster_id', resolvedClusterId ? String(resolvedClusterId) : '', githubOutputPath);
  await writeGitHubOutput('workspace_id', outputWorkspaceId, githubOutputPath);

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
    taskCount: matrixTasks.length,
    skipReason: skipReason || null,
    schedule,
    watchlistCount,
    matrixTasks
  };
}
