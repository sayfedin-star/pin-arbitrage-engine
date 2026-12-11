/**
 * scripts/lib/newborn-fleet-dispatch-tasks.mjs
 *
 * Extracted Newborn Fleet Stage 0 parsing, workspace resolution, campaign-gate checks,
 * and matrix task builders (`< 240 LOC`).
 */

import { parseStrictPositiveInt as parsePositiveInt } from '../../src/lib/validators.mjs';
import { activeNewbornCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import {
  DEFAULT_FLEET_WORKER_TOTAL,
  parseOptionalWorkspaceId
} from './fleet-runner.mjs';
import { formatOpaqueShardLabel } from '../../src/lib/ci-redaction.mjs';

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
      query: ciRedact ? '' : sliceQueries.join(','),
      boards: (ciRedact || sliceBoards.length === 0) ? '' : JSON.stringify(sliceBoards),
      slice_inputs: Boolean(ciRedact && (queries.length > 0 || boards.length > 0 || (seedPinIds || []).length > 0)),
      pin_ids: ciRedact ? '' : (w === 0 ? (seedPinIds || []).join(',') : ''),
      worker_index: w,
      worker_slot: w + 1,
      worker_total: discShards,
      force: forceStr
    });
  }
}

export function buildWorkspaceFleetTasks({
  parsedArgs,
  ciRedact
}) {
  const wsTasks = [];
  appendDiscoveryTasks({
    matrixTasks: wsTasks,
    queries: parsedArgs.seedQueries || [],
    boards: parsedArgs.seedBoards || [],
    seedPinIds: parsedArgs.seedPinIds || [],
    shards: parsedArgs.shards,
    forceStr: 'true',
    defaultLabel: 'Multi-Surface Discovery Sweep',
    ciRedact
  });

  return { wsTasks, skipReason: '' };
}
