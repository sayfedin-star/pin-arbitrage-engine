/**
 * src/modules/newborn/queries-runs.mjs
 *
 * Run Ownership Guards, Listing, Single/Bulk Deletion, and Orphan Pruning (`< 500 LOC`).
 * Backed strictly by `workspace_newborn_pins` and `newborn_runs`.
 */

import { runInTx } from '../../db/client.mjs';
import { assertFolderInWorkspace } from '../workspaces/context.mjs';
import { invalidateWorkspaceMutation } from '../workspaces/workspace-invalidation.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../workspaces/entity-lifecycle.mjs';
import { projectWireNewbornRun } from './run-queue-wire.mjs';
import { getCachedNewbornRunsList, invalidateNewbornRunCache } from './run-read-cache.mjs';

const isActiveNewbornRunStatus = (st) => st === 'queued' || st === 'running' || st === 'cancelling' || st === 'waiting_for_serp';

export function sanitizeNewbornRunRow(row, opts = {}) {
  return projectWireNewbornRun(row, opts);
}

/**
 * Fail-closed ownership guard verifying that `runId` belongs to `workspaceId`.
 */
export async function assertRunInWorkspace(sql, runId, workspaceId = 1) {
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  if (rid === null) {
    const err = new Error('Valid numeric run ID is required.');
    err.status = 400;
    throw err;
  }
  if (!sql || typeof sql !== 'function') {
    const err = new Error(`Newborn run ${rid} not found in workspace ${wid}.`);
    err.status = 404;
    throw err;
  }
  const rows = await sql`
    SELECT id, workspace_id, folder_id
    FROM newborn_runs
    WHERE id = ${rid} AND workspace_id = ${wid}
    LIMIT 1;
  `;
  if (!Array.isArray(rows) || rows.length === 0) {
    const err = new Error(`Newborn run ${rid} not found in workspace ${wid}.`);
    err.status = 404;
    throw err;
  }
  return rows[0];
}

/**
 * Lists recent execution runs from `newborn_runs` alongside the exact workspace/folder
 * total via a single `COUNT(*) OVER()` query (falling back to COUNT only on empty `offset > 0` pages),
 * with optional short-TTL L4 read caching when `allowReadCache === true`.
 */
export async function listNewbornRuns(sql, { limit = 10, offset = 0, folderId = null, workspaceId = 1, allowReadCache = false } = {}) {
  const clamped = Math.min(100, Math.max(1, Number(limit) || 10));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const numericFolderId = parseStrictPositiveInt(folderId);
  const wid = parseStrictPositiveInt(workspaceId) || 1;

  const fetchRunsPage = async () => {
    const rows = await sql`
      SELECT
        id, run_type, status, execution_mode, progress_stage, progress_detail, progress_pct, error_message,
        workspace_id, folder_id, cluster_id, chained_after_intake_batch_id,
        seed_queries, surfaces_used, cookie_mode,
        candidates_discovered, candidates_qualified, golden_pins_count,
        auto_watchlisted_count, auto_promoted_count, snowball_hops_executed,
        shards_total, shards_completed, shards_failed,
        github_run_id, github_run_url, cancel_requested_at,
        telemetry, started_at, completed_at,
        GREATEST(
          CASE WHEN jsonb_typeof(seed_queries) = 'array' THEN jsonb_array_length(seed_queries) ELSE 0 END,
          CASE WHEN jsonb_typeof(selected_keywords) = 'array' THEN jsonb_array_length(selected_keywords) ELSE 0 END
        )::int AS keywords_count,
        COUNT(*) OVER()::int AS _total_count
      FROM newborn_runs
      WHERE workspace_id = ${wid}
        AND (${numericFolderId}::int IS NULL OR folder_id = ${numericFolderId})
      ORDER BY started_at DESC
      LIMIT ${clamped}
      OFFSET ${safeOffset};
    `;
    const rawRows = Array.isArray(rows) ? rows : [];
    let total = 0;
    if (rawRows.length > 0) {
      const parsedTotal = Number(rawRows[0]?._total_count);
      total = Number.isFinite(parsedTotal) && parsedTotal >= rawRows.length
        ? parsedTotal
        : (safeOffset + rawRows.length);
    } else if (safeOffset > 0) {
      const cntRows = await sql`
        SELECT COUNT(*)::int AS total
        FROM newborn_runs
        WHERE workspace_id = ${wid}
          AND (${numericFolderId}::int IS NULL OR folder_id = ${numericFolderId});
      `;
      total = Number(cntRows?.[0]?.total || 0);
    }
    const runs = rawRows.map((row) => {
      if (!row || typeof row !== 'object') return row;
      const { _total_count: _dropTotal, ...cleanRow } = row;
      return projectWireNewbornRun(cleanRow);
    });
    return { runs, total };
  };

  const page = allowReadCache === true
    ? await getCachedNewbornRunsList(sql, { workspaceId: wid, folderId: numericFolderId, limit: clamped, offset: safeOffset }, fetchRunsPage)
    : await fetchRunsPage();
  return { runs: Array.isArray(page?.runs) ? page.runs.slice() : [], total: Number(page?.total || 0) };
}

async function pruneOrphanCandidatesAfterRunDelete(tx, targetPinIds = [], wid = 1) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(targetPinIds) ? targetPinIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
  )).sort((a, b) => a.localeCompare(b));
  if (cleanIds.length === 0) return 0;

  const pruned = await tx`
    DELETE FROM workspace_newborn_pins wnp
    WHERE wnp.workspace_id = ${wid}
      AND wnp.pin_id = ANY(${cleanIds}::text[])
      AND wnp.stage NOT IN ('promoted', 'discarded')
      AND NOT EXISTS (
        SELECT 1 FROM newborn_run_candidates nrc
        WHERE nrc.workspace_id = wnp.workspace_id AND nrc.pin_id = wnp.pin_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.workspace_id = wnp.workspace_id AND ww.entity_type = 'pin' AND ww.entity_key = wnp.pin_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = wnp.workspace_id AND ctp.pin_id = wnp.pin_id AND ctp.is_active = TRUE
      )
    RETURNING wnp.pin_id;
  `;
  return Array.isArray(pruned) ? pruned.length : 0;
}

/**
 * Shared atomic Past Hunt deletion primitive:
 * Step 1 captures target pin_ids BEFORE CASCADE removes `newborn_run_candidates`,
 * Step 2 deletes the runs from `newborn_runs`, Step 3 prunes unpromoted/untracked orphans
 * from `workspace_newborn_pins`.
 */
async function deleteRunsInTx(tx, runIds = [], wid = 1) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(runIds) ? runIds : [])
      .map((id) => Number(id))
      .filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);
  if (cleanIds.length === 0) return { deletedRunIds: [], orphansPruned: 0 };

  const linkedRows = await tx`
    SELECT pin_id FROM newborn_run_candidates
    WHERE workspace_id = ${wid} AND run_id = ANY(${cleanIds}::bigint[])
    UNION
    SELECT pin_id FROM workspace_newborn_pins
    WHERE workspace_id = ${wid} AND first_run_id = ANY(${cleanIds}::bigint[]);
  `;
  const targetPinIds = (linkedRows || []).map((r) => String(r.pin_id || '')).filter(Boolean);

  const deletedRows = await tx`
    DELETE FROM newborn_runs
    WHERE id = ANY(${cleanIds}::bigint[])
      AND workspace_id = ${wid}
    RETURNING id;
  `;
  const deletedRunIds = (deletedRows || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
  const orphansPruned = await pruneOrphanCandidatesAfterRunDelete(tx, targetPinIds, wid);
  return { deletedRunIds, orphansPruned };
}

/**
 * Atomically deletes a single finished/failed/cancelled Past Hunt (`newborn_runs`)
 * and prunes any unpromoted/untracked orphan candidates exclusively tied to it.
 */
export async function deleteNewbornRun(sql, runId, { workspaceId = 1 } = {}) {
  const numericRunId = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  if (numericRunId === null) {
    return { ok: false, status: 400, error: 'BAD_REQUEST', message: 'Valid numeric run ID is required.' };
  }

  const result = await runInTx(sql, async (tx) => {
    const runRows = await tx`
      SELECT id, status, workspace_id
      FROM newborn_runs
      WHERE id = ${numericRunId} AND workspace_id = ${wid}
      LIMIT 1;
    `;
    const run = runRows?.[0];
    if (!run) {
      return { ok: false, status: 404, error: 'NOT_FOUND', message: `Newborn run #${numericRunId} not found.` };
    }

    const st = String(run.status || '').toLowerCase();
    if (isActiveNewbornRunStatus(st)) {
      return {
        ok: false,
        status: 409,
        error: 'RUN_ACTIVE',
        message: `Hunt #${numericRunId} is currently ${st}. Cancel it before deleting.`
      };
    }

    const { orphansPruned } = await deleteRunsInTx(tx, [numericRunId], wid);
    return { ok: true, deleted_run_id: numericRunId, orphans_pruned: orphansPruned };
  });

  if (result.ok) {
    invalidateNewbornRunCache(numericRunId, wid);
    invalidateWorkspaceMutation(wid, { scopes: result.orphans_pruned > 0 ? ['folders', 'newborn'] : ['newborn'] });
  }
  return result;
}

/**
 * Atomically deletes multiple selected Past Hunts (`newborn_runs`) inside the active workspace,
 * skipping any active (`queued`/`running`/`cancelling`) runs and pruning orphan candidates.
 */
export async function deleteNewbornRunsBulk(sql, runIds = [], { workspaceId = 1 } = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  if (!Array.isArray(runIds) || runIds.length === 0) {
    return { ok: false, status: 400, error: 'BAD_REQUEST', message: 'Provide a non-empty array of valid positive integer run IDs.' };
  }
  const parsed = parseStrictPositiveIntList(runIds, { maxItems: Math.max(100, runIds.length) });
  if (!parsed.ok || parsed.ids.length === 0) {
    return { ok: false, status: 400, error: 'BAD_REQUEST', message: 'Every run ID must be a valid positive integer.' };
  }
  const cleanIds = parsed.ids.slice(0, 100);

  const result = await runInTx(sql, async (tx) => {
    const matchingRows = await tx`
      SELECT id, status
      FROM newborn_runs
      WHERE id = ANY(${cleanIds}::bigint[])
        AND workspace_id = ${wid}
      ORDER BY id ASC;
    `;
    if (!matchingRows || matchingRows.length !== cleanIds.length) {
      return { ok: false, status: 404, error: 'NOT_FOUND', message: 'One or more Newborn hunts were not found in this workspace.' };
    }

    const deletableIds = [];
    const skippedActiveIds = [];
    for (const row of matchingRows) {
      const id = Number(row.id);
      const st = String(row.status || '').toLowerCase();
      if (isActiveNewbornRunStatus(st)) skippedActiveIds.push(id);
      else deletableIds.push(id);
    }

    if (deletableIds.length === 0) {
      return {
        ok: false,
        status: 409,
        error: 'RUN_ACTIVE',
        message: 'Selected hunts are currently active. Cancel them before deleting.',
        skipped_active_ids: skippedActiveIds
      };
    }

    const { deletedRunIds, orphansPruned } = await deleteRunsInTx(tx, deletableIds, wid);
    return {
      ok: true,
      deleted_runs: deletedRunIds.length,
      deleted_run_ids: deletedRunIds,
      skipped_active_ids: skippedActiveIds,
      orphans_pruned: orphansPruned
    };
  });

  if (result.ok && result.deleted_runs > 0) {
    invalidateNewbornRunCache(result.deleted_run_ids, wid);
    invalidateWorkspaceMutation(wid, { scopes: result.orphans_pruned > 0 ? ['folders', 'newborn'] : ['newborn'] });
  }
  return result;
}

/**
 * Atomically deletes all failed, cancelled, or empty (0 winners / 0 linked pins) Past Hunts
 * inside the active workspace (optionally scoped to `folderId`) and prunes orphan candidates.
 */
export async function clearFailedAndEmptyNewbornRuns(sql, { workspaceId = 1, folderId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  let fid = null;
  if (folderId !== null && folderId !== undefined && (typeof folderId !== 'string' || folderId.trim() !== '')) {
    fid = parseStrictPositiveInt(folderId);
    if (fid === null) {
      const err = new Error('Valid positive integer folder_id is required.');
      err.status = 400;
      throw err;
    }
    await assertFolderInWorkspace(sql, fid, wid);
  }

  const result = await runInTx(sql, async (tx) => {
    const targetRuns = await tx`
      SELECT nr.id
      FROM newborn_runs nr
      WHERE nr.workspace_id = ${wid}
        AND (${fid}::int IS NULL OR nr.folder_id = ${fid})
        AND LOWER(COALESCE(nr.status, '')) NOT IN ('queued', 'running', 'cancelling', 'waiting_for_serp')
        AND (
          LOWER(COALESCE(nr.status, '')) IN ('failed', 'cancelled', 'error')
          OR (
            COALESCE(nr.candidates_qualified, 0) = 0
            AND COALESCE(nr.golden_pins_count, 0) = 0
            AND NOT EXISTS (SELECT 1 FROM newborn_run_candidates nrc WHERE nrc.workspace_id = nr.workspace_id AND nrc.run_id = nr.id)
          )
        )
      ORDER BY nr.id ASC;
    `;

    const runIds = (targetRuns || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
    if (runIds.length === 0) {
      return { ok: true, deleted_runs: 0, deleted_run_ids: [], orphans_pruned: 0 };
    }

    const { orphansPruned } = await deleteRunsInTx(tx, runIds, wid);
    return { ok: true, deleted_runs: runIds.length, deleted_run_ids: runIds, orphans_pruned: orphansPruned };
  });

  if (result.deleted_runs > 0) {
    invalidateNewbornRunCache(result.deleted_run_ids, wid);
    invalidateWorkspaceMutation(wid, {
      ...(fid !== null ? { folderId: fid } : {}),
      scopes: result.orphans_pruned > 0 ? ['folders', 'newborn'] : ['newborn']
    });
  }
  return result;
}
