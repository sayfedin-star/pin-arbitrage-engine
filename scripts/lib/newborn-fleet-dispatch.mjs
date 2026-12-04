/**
 * scripts/lib/newborn-fleet-dispatch.mjs
 *
 * Stage 0 Newborn Fleet Orchestrator & Schedule Evaluator.
 * - Gates active campaign selection with `activeNewbornCampaignFilterSql(sql, 'kf')`.
 * - Counts staged watchlist pins from `workspace_newborn_pins` JOIN `universal_master_pins`.
 */

import {
  getNewbornSettings,
  evaluateAutomationSchedule
} from '../../src/modules/newborn/settings.mjs';
import {
  planNewbornFleetShards,
  extractSettingsOverridesFromSnapshot
} from '../../src/modules/newborn/fleet-work-units.mjs';
import { activeNewbornCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import {
  writeGitHubOutput,
  appendStepSummary,
  DEFAULT_FLEET_WORKER_TOTAL
} from './fleet-runner.mjs';
import { isCiRedactionEnabled, formatOpaqueShardLabel } from './ci-redaction.mjs';

const TERMINAL_RUN_STATUSES = new Set([
  'completed',
  'partial',
  'partial_rate_limited',
  'cancelled',
  'failed'
]);

export function parsePositiveInt(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function parseOptionalWorkspaceId(val) {
  if (val === undefined || val === null) return null;
  const clean = String(val).trim();
  if (!clean || clean.toLowerCase() === 'all') return null;
  if (!/^\d+$/.test(clean)) {
    throw new RangeError(`Invalid WORKSPACE_ID "${val}": must be a positive integer or "all".`);
  }
  const parsed = Number(clean);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Invalid WORKSPACE_ID "${val}": must be a positive integer or "all".`);
  }
  return parsed;
}

export async function resolveActiveWorkspaceIds(sql, requestedWorkspaceId = null) {
  if (requestedWorkspaceId !== null && requestedWorkspaceId !== undefined) {
    const parsed = parseOptionalWorkspaceId(requestedWorkspaceId);
    if (parsed !== null) return [parsed];
  }
  if (sql && typeof sql === 'function') {
    const rows = await sql`SELECT id FROM workspaces ORDER BY id ASC;`;
    const ids = (Array.isArray(rows) ? rows : [])
      .map((r) => parsePositiveInt(r?.id))
      .filter(Boolean);
    if (ids.length > 0) return [...new Set(ids)];
  }
  return [1];
}

/**
 * Checks whether a campaign folder is paused/blocked or has `newborn_crawl_enabled = FALSE`.
 */
export async function isNewbornCampaignBlocked(sql, folderId) {
  const fid = parsePositiveInt(folderId);
  if (!fid || !sql || typeof sql !== 'function') return false;
  const rows = await sql`
    SELECT
      kf.id,
      (${activeNewbornCampaignFilterSql(sql, 'kf')}) AS is_active_newborn
    FROM keyword_folders kf
    WHERE kf.id = ${fid}
    LIMIT 1;
  `;
  const row = rows?.[0];
  if (!row) return false;
  return row.is_active_newborn === false;
}

async function isClusterCampaignBlocked(sql, clusterId) {
  const cid = parsePositiveInt(clusterId);
  if (!cid || !sql || typeof sql !== 'function') return false;
  const rows = await sql`
    SELECT folder_id
    FROM newborn_keyword_clusters
    WHERE id = ${cid}
    LIMIT 1;
  `;
  const folderId = parsePositiveInt(rows?.[0]?.folder_id);
  if (!folderId) return false;
  return await isNewbornCampaignBlocked(sql, folderId);
}

function buildGitHubRunUrl(env = {}) {
  const ghRunId = parsePositiveInt(env?.GITHUB_RUN_ID);
  if (!ghRunId) return { githubRunId: null, githubRunUrl: null };
  const serverUrl = String(env?.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const repo = String(env?.GITHUB_REPOSITORY || '').trim();
  const githubRunUrl = repo ? `${serverUrl}/${repo}/actions/runs/${ghRunId}` : null;
  return { githubRunId: ghRunId, githubRunUrl };
}

function appendDiscoveryTasks({
  matrixTasks,
  queries,
  boards,
  seedPinIds,
  profileId,
  shards,
  forceStr,
  defaultLabel,
  ciRedact = false
}) {
  const totalItems = Math.max(queries.length, boards.length);
  const discShards = totalItems > 1
    ? Math.min(shards || totalItems, totalItems, DEFAULT_FLEET_WORKER_TOTAL)
    : 1;
  for (let w = 0; w < discShards; w++) {
    const sliceQueries = queries.length > 1
      ? queries.filter((_, idx) => idx % discShards === w)
      : (w === 0 ? queries : []);
    const sliceBoards = boards.length > 1
      ? boards.filter((_, idx) => idx % discShards === w)
      : (w === 0 ? boards : []);
    matrixTasks.push({
      mode: 'discovery',
      label: sliceQueries.length > 0
        ? formatOpaqueShardLabel({ slot: w + 1, total: discShards, count: sliceQueries.length, unit: 'seeds', extra: 'Discovery' })
        : (sliceBoards.length > 0
          ? formatOpaqueShardLabel({ slot: w + 1, total: discShards, count: sliceBoards.length, unit: 'boards', extra: 'Discovery' })
          : formatOpaqueShardLabel({ slot: w + 1, total: discShards, extra: defaultLabel })),
      profile: ciRedact ? '' : (profileId || ''),
      query: ciRedact ? '' : sliceQueries.join(','),
      boards: (ciRedact || sliceBoards.length === 0) ? '' : JSON.stringify(sliceBoards),
      slice_inputs: Boolean(ciRedact && (queries.length > 0 || boards.length > 0)),
      pin_ids: w === 0 ? (seedPinIds || []).join(',') : '',
      worker_index: w,
      worker_slot: w + 1,
      worker_total: discShards,
      force: forceStr
    });
  }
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

  const matrixTasks = [];
  let skipReason = '';
  let resolvedRunId = parsedArgs.runId || null;
  let resolvedClusterId = parsedArgs.clusterId || null;
  let preloadedRunRow = null;

  if (requestedMode === 'db_run' && resolvedRunId && sql && typeof sql === 'function') {
    const rows = await sql`
      SELECT
        id, workspace_id, run_type, status, cancel_requested_at, selected_keywords, seed_queries,
        config_snapshot, shards_total, cluster_id, profile_id, folder_id
      FROM newborn_runs
      WHERE id = ${resolvedRunId}
      LIMIT 1;
    `;
    preloadedRunRow = rows?.[0] || null;
  }

  const targetWorkspaceIds = requestedMode === 'db_run'
    ? [parsePositiveInt(preloadedRunRow?.workspace_id) || requestedWid || 1]
    : await resolveActiveWorkspaceIds(sql, requestedWid);

  let primarySchedule = null;
  let totalWatchlistCount = 0;

  if (requestedMode === 'db_run') {
    const wid = targetWorkspaceIds[0];
    const settings = await getNewbornSettings(sql, { workspaceId: wid });
    primarySchedule = evaluateAutomationSchedule(settings, new Date(nowMs));
    if (sql && typeof sql === 'function') {
      const cntRows = await sql`
        SELECT COUNT(*)::int AS total
        FROM workspace_newborn_pins wnp
        JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
        LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id
        WHERE wnp.workspace_id = ${wid}
          AND wnp.stage = 'watchlist'
          AND (wnp.folder_id IS NULL OR ${activeNewbornCampaignFilterSql(sql, 'kf')});
      `;
      totalWatchlistCount = Number(cntRows?.[0]?.total || 0);
    }

    if (!resolvedRunId) {
      skipReason = 'missing_run_id';
    } else if (!sql || typeof sql !== 'function') {
      skipReason = 'database_unavailable';
    } else {
      const runRow = preloadedRunRow;
      if (!resolvedClusterId && runRow?.cluster_id) {
        resolvedClusterId = Number(runRow.cluster_id) || null;
      }
      const folderPaused = runRow?.folder_id
        ? await isNewbornCampaignBlocked(sql, runRow.folder_id)
        : (resolvedClusterId ? await isClusterCampaignBlocked(sql, resolvedClusterId) : false);

      if (!runRow) {
        skipReason = 'run_not_found';
      } else if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
        skipReason = 'run_cancelled';
      } else if (folderPaused) {
        skipReason = 'folder_paused_or_blocked';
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
      } else if (TERMINAL_RUN_STATUSES.has(String(runRow.status || ''))) {
        skipReason = 'run_already_terminal';
      } else {
        const selectedKw = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
          ? runRow.selected_keywords
          : (Array.isArray(runRow.seed_queries) && runRow.seed_queries.length > 0
            ? runRow.seed_queries
            : (parsedArgs.seedQueries || []));
        const snapshot = runRow.config_snapshot && typeof runRow.config_snapshot === 'object'
          ? runRow.config_snapshot
          : {};
        const snapshotBoards = Array.isArray(snapshot.seed_boards) ? snapshot.seed_boards : [];
        const snapshotPinIds = Array.isArray(snapshot.seed_pin_ids) ? snapshot.seed_pin_ids : [];
        const requestedShards = parsedArgs.shards || Number(runRow.shards_total) || 1;
        const shardPlan = planNewbornFleetShards({
          runType: runRow.run_type || 'discovery',
          keywords: selectedKw,
          seedBoards: snapshotBoards,
          seedPinIds: snapshotPinIds,
          settingsOverrides: extractSettingsOverridesFromSnapshot(snapshot),
          requestedShards,
          maxShards: DEFAULT_FLEET_WORKER_TOTAL
        });
        const effectiveShards = shardPlan.effectiveShards;

        if (!resolvedClusterId && runRow.cluster_id) {
          resolvedClusterId = Number(runRow.cluster_id) || null;
        }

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

        for (let w = 0; w < effectiveShards; w++) {
          matrixTasks.push({
            mode: 'db_run',
            workspace_id: String(wid),
            run_id: String(resolvedRunId),
            cluster_id: resolvedClusterId ? String(resolvedClusterId) : '',
            label: `Run #${resolvedRunId} Shard ${w + 1}/${effectiveShards}`,
            profile: runRow.profile_id ? String(runRow.profile_id) : (ciRedact ? '' : (parsedArgs.profileId || '')),
            query: '',
            boards: '',
            pin_ids: '',
            worker_index: w,
            worker_slot: w + 1,
            worker_total: effectiveShards,
            force: 'true'
          });
        }
      }
    }
  } else if (
    (parsedArgs.folderId && await isNewbornCampaignBlocked(sql, parsedArgs.folderId)) ||
    (resolvedClusterId && await isClusterCampaignBlocked(sql, resolvedClusterId))
  ) {
    const settings = await getNewbornSettings(sql, { workspaceId: targetWorkspaceIds[0] });
    primarySchedule = evaluateAutomationSchedule(settings, new Date(nowMs));
    skipReason = 'folder_paused_or_blocked';
  } else {
    const isMultiWs = targetWorkspaceIds.length > 1;
    let lastWsSkip = '';
    for (const wid of targetWorkspaceIds) {
      const settings = await getNewbornSettings(sql, { workspaceId: wid });
      const schedule = evaluateAutomationSchedule(settings, new Date(nowMs));
      if (!primarySchedule) primarySchedule = schedule;

      let wsWatchlistCount = 0;
      if (sql && typeof sql === 'function') {
        const cntRows = await sql`
          SELECT COUNT(*)::int AS total
          FROM workspace_newborn_pins wnp
          JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id
          WHERE wnp.workspace_id = ${wid}
            AND wnp.stage = 'watchlist'
            AND (wnp.folder_id IS NULL OR ${activeNewbornCampaignFilterSql(sql, 'kf')});
        `;
        wsWatchlistCount = Number(cntRows?.[0]?.total || 0);
      }
      totalWatchlistCount += wsWatchlistCount;

      const wsTasks = [];
      if (requestedMode === 'auto_cycle') {
        if (!effectiveForce && !schedule.auto_track_enabled) {
          lastWsSkip = 'auto_track_disabled';
        } else {
          const runPoll = Boolean(effectiveForce || schedule.watchlist_poll_due);
          const runDisc = Boolean(effectiveForce || schedule.discovery_due);
          if (!runPoll && !runDisc) {
            lastWsSkip = schedule.cooldown_active
              ? 'cooldown_active'
              : (!schedule.in_target_window ? 'outside_target_utc_window' : 'interval_not_elapsed');
          } else {
            if (runPoll && wsWatchlistCount > 0) {
              const pollShards = parsedArgs.shards
                ? Math.min(parsedArgs.shards, DEFAULT_FLEET_WORKER_TOTAL)
                : (wsWatchlistCount >= 20 ? DEFAULT_FLEET_WORKER_TOTAL : Math.min(4, Math.max(1, wsWatchlistCount)));
              for (let w = 0; w < pollShards; w++) {
                wsTasks.push({
                  mode: 'watchlist_poll',
                  label: `Watchlist Poll #${w + 1}/${pollShards}`,
                  profile: ciRedact ? '' : (parsedArgs.profileId || ''),
                  query: '',
                  pin_ids: '',
                  worker_index: w,
                  worker_slot: w + 1,
                  worker_total: pollShards,
                  force: effectiveForce ? 'true' : 'false'
                });
              }
            }
            if (runDisc) {
              appendDiscoveryTasks({
                matrixTasks: wsTasks,
                queries: parsedArgs.seedQueries || [],
                boards: parsedArgs.seedBoards || [],
                seedPinIds: parsedArgs.seedPinIds || [],
                profileId: parsedArgs.profileId,
                shards: parsedArgs.shards,
                forceStr: effectiveForce ? 'true' : 'false',
                defaultLabel: '8-Surface Autonomous Discovery',
                ciRedact
              });
            }
          }
        }
      } else if (requestedMode === 'watchlist_poll') {
        const pollShards = parsedArgs.shards || (wsWatchlistCount >= 20 ? DEFAULT_FLEET_WORKER_TOTAL : 1);
        for (let w = 0; w < pollShards; w++) {
          wsTasks.push({
            mode: 'watchlist_poll',
            label: `Watchlist Poll #${w + 1}/${pollShards}`,
            profile: ciRedact ? '' : (parsedArgs.profileId || ''),
            query: '',
            boards: '',
            pin_ids: '',
            worker_index: w,
            worker_slot: w + 1,
            worker_total: pollShards,
            force: 'true'
          });
        }
      } else if (requestedMode === 'snowball') {
        const pinSeeds = Array.isArray(parsedArgs.seedPinIds) ? parsedArgs.seedPinIds.filter(Boolean) : [];
        const snowballShards = pinSeeds.length > 1
          ? Math.max(1, Math.min(parsedArgs.shards || pinSeeds.length, pinSeeds.length, DEFAULT_FLEET_WORKER_TOTAL))
          : 1;
        for (let w = 0; w < snowballShards; w++) {
          const slicePins = pinSeeds.length > 1
            ? pinSeeds.filter((_, idx) => idx % snowballShards === w)
            : pinSeeds;
          wsTasks.push({
            mode: 'snowball',
            label: snowballShards > 1 ? `Golden Pin Snowball #${w + 1}/${snowballShards}` : 'Multi-Hop Golden Pin Snowball',
            profile: ciRedact ? '' : (parsedArgs.profileId || ''),
            query: '',
            boards: '',
            pin_ids: slicePins.join(','),
            worker_index: w,
            worker_slot: w + 1,
            worker_total: snowballShards,
            force: 'true'
          });
        }
      } else {
        appendDiscoveryTasks({
          matrixTasks: wsTasks,
          queries: parsedArgs.seedQueries || [],
          boards: parsedArgs.seedBoards || [],
          seedPinIds: parsedArgs.seedPinIds || [],
          profileId: parsedArgs.profileId,
          shards: parsedArgs.shards,
          forceStr: 'true',
          defaultLabel: '8-Surface Discovery Sweep',
          ciRedact
        });
      }

      for (const task of wsTasks) {
        task.workspace_id = String(wid);
        if (isMultiWs) task.label = `[WS ${wid}] ${task.label}`;
        matrixTasks.push(task);
      }
    }
    if (matrixTasks.length === 0) skipReason = lastWsSkip;
  }

  const outputWorkspaceId = requestedMode === 'db_run'
    ? String(targetWorkspaceIds[0])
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
