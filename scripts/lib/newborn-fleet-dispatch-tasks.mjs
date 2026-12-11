/**
 * scripts/lib/newborn-fleet-dispatch-tasks.mjs
 *
 * Extracted Newborn Fleet Stage 0 parsing, workspace resolution, campaign-gate checks,
 * and matrix task builders (`< 240 LOC`).
 */

import { parseStrictPositiveInt as parsePositiveInt } from '../../src/lib/validators.mjs';
import { activeNewbornCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import {
  planNewbornFleetShards,
  resolveShardAssignmentForWorker
} from '../../src/modules/newborn/fleet-work-units.mjs';
import {
  DEFAULT_FLEET_WORKER_TOTAL,
  parseOptionalWorkspaceId
} from './fleet-runner.mjs';
import { formatOpaqueShardLabel } from '../../src/lib/ci-redaction.mjs';

const COMPACT_NEWBORN_ITEM_THRESHOLD = 40;
const COMPACT_NEWBORN_MATRIX_BYTES = 220 * 1024;
const MAX_NEWBORN_MATRIX_BYTES = 256 * 1024;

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

export async function isClusterCampaignBlocked(sql, clusterId) {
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

export function buildGitHubRunUrl(env = {}) {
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
  wsSettings = null,
  shards,
  forceStr,
  defaultLabel,
  ciRedact = false
}) {
  const shardPlan = planNewbornFleetShards({
    runType: 'discovery',
    keywords: queries,
    seedBoards: boards,
    seedPinIds,
    workspaceSettings: wsSettings,
    requestedShards: shards,
    maxShards: DEFAULT_FLEET_WORKER_TOTAL
  });
  const discShards = Math.max(1, Math.min(DEFAULT_FLEET_WORKER_TOTAL, shardPlan.effectiveShards || 1));
  const hasInputs = queries.length > 0 || boards.length > 0 || (seedPinIds || []).length > 0;
  const totalInputItems = queries.length + boards.length + (seedPinIds || []).length;
  const forceCompact = ciRedact || totalInputItems > COMPACT_NEWBORN_ITEM_THRESHOLD;
  const requiresStage1SurfacePlan = (
    shardPlan.strategy === 'multi_dimensional' ||
    shardPlan.strategy === 'seed_assets' ||
    shardPlan.strategy === 'snowball_pins'
  );

  for (let w = 0; w < discShards; w++) {
    const assignment = resolveShardAssignmentForWorker(shardPlan, w, discShards);
    if (assignment.empty && discShards > 1) continue;
    const sliceQueries = assignment.myQueries || [];
    const sliceBoards = assignment.myBoards || [];
    const slicePinIds = assignment.myPinIds || [];
    const sliceInputsFlag = Boolean(hasInputs && (forceCompact || (discShards > 1 && requiresStage1SurfacePlan)));
    const inlineQueries = forceCompact ? '' : (sliceInputsFlag ? queries.join(',') : sliceQueries.join(','));
    const inlineBoardsArr = forceCompact ? [] : (sliceInputsFlag ? boards : sliceBoards);
    const inlinePinIds = forceCompact ? '' : (sliceInputsFlag ? (seedPinIds || []).join(',') : slicePinIds.join(','));

    matrixTasks.push({
      mode: 'discovery',
      label: sliceQueries.length > 0
        ? formatOpaqueShardLabel({ slot: w + 1, total: discShards, count: sliceQueries.length, unit: 'seeds', extra: 'Discovery' })
        : (sliceBoards.length > 0
          ? formatOpaqueShardLabel({ slot: w + 1, total: discShards, count: sliceBoards.length, unit: 'boards', extra: 'Discovery' })
          : formatOpaqueShardLabel({ slot: w + 1, total: discShards, extra: defaultLabel })),
      query: inlineQueries,
      boards: inlineBoardsArr.length === 0 ? '' : JSON.stringify(inlineBoardsArr),
      slice_inputs: sliceInputsFlag,
      pin_ids: inlinePinIds,
      worker_index: w,
      worker_slot: w + 1,
      worker_total: discShards,
      force: forceStr
    });
  }
}

export function enforceCompactNewbornMatrix(matrixTasks = []) {
  const tasks = Array.isArray(matrixTasks) ? matrixTasks : [];
  let matrixJson = JSON.stringify(tasks);
  if (Buffer.byteLength(matrixJson, 'utf8') >= COMPACT_NEWBORN_MATRIX_BYTES) {
    const compacted = tasks.map((t) => ({
      ...t,
      query: '',
      boards: '',
      pin_ids: '',
      slice_inputs: Boolean(t.slice_inputs || t.query || t.boards || t.pin_ids)
    }));
    matrixJson = JSON.stringify(compacted);
    if (Buffer.byteLength(matrixJson, 'utf8') >= MAX_NEWBORN_MATRIX_BYTES) {
      throw new RangeError(
        `Newborn Stage-0 matrix_tasks (${Buffer.byteLength(matrixJson, 'utf8')} B) exceeds GitHub Actions 256 KB limit.`
      );
    }
    return { matrixTasks: compacted, matrixJson, compacted: true };
  }
  return { matrixTasks: tasks, matrixJson, compacted: false };
}

export function buildWorkspaceFleetTasks({
  parsedArgs,
  wsSettings = null,
  ciRedact
}) {
  const wsTasks = [];
  appendDiscoveryTasks({
    matrixTasks: wsTasks,
    queries: parsedArgs.seedQueries || [],
    boards: parsedArgs.seedBoards || [],
    seedPinIds: parsedArgs.seedPinIds || [],
    wsSettings,
    shards: parsedArgs.shards,
    forceStr: 'true',
    defaultLabel: 'Multi-Surface Discovery Sweep',
    ciRedact
  });

  return { wsTasks, skipReason: '' };
}
