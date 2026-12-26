/**
 * src/modules/newborn/run-queue-fleet.mjs
 *
 * Run Status Polling (`getNewbornRunById`), Cooperative Cancellation (`cancelNewbornRun`),
 * and GitHub Actions Fleet Dispatch (`createFleetBackedNewbornRun`) (`< 500 LOC`).
 */

import { invalidateEdgeCache, redactSecrets } from '../../http/security-and-response.mjs';
import { cancelGitHubWorkflowRun } from '../../http/github-workflow.mjs';
import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  inMemoryRunProgressCache,
  activeRunAbortControllers,
  setInMemoryRunProgress,
  getInMemoryRunProgress
} from './run-queue-state.mjs';
import { projectWireNewbornRun } from './run-queue-wire.mjs';
import { getCachedNewbornRun, invalidateNewbornRunCache } from './run-read-cache.mjs';

export { createFleetBackedNewbornRun } from './run-queue-fleet-create.mjs';

/**
 * Fetches a single Newborn run by ID for `GET /api/newborn/runs/:id` live progress polling.
 * Uses short-TTL L4 read cache strictly when `allowReadCache === true` (read/poll routes only);
 * callers performing state-transition or concurrency checks MUST keep `allowReadCache: false`.
 */
export async function getNewbornRunById(sql, runId, { lite = false, workspaceId = null, allowReadCache = false } = {}) {
  const numericId = Number(runId);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  const cached = getInMemoryRunProgress(numericId);
  if (cached) {
    if (wid !== null && Number(cached.workspace_id || 1) !== wid) return null;
    if (cached.execution_mode !== 'fleet' && (lite || ACTIVE_RUN_STATUSES.has(cached.status))) {
      return projectWireNewbornRun(cached);
    }
  }

  if (!sql || typeof sql !== 'function') return cached ? projectWireNewbornRun(cached) : null;

  const fetchFromDb = async () => {
    if (lite) {
      const rows = await sql`
        SELECT
          id, workspace_id, run_type, status, execution_mode,
          progress_stage, progress_detail, progress_pct, error_message,
          cookie_mode, candidates_discovered, candidates_qualified, golden_pins_count,
          shards_total, shards_completed, shards_failed,
          github_run_id, github_run_url, cancel_requested_at, started_at, completed_at,
          telemetry->'funnel' AS telemetry_funnel,
          telemetry->'idea_page' AS telemetry_idea_page,
          telemetry->>'stop_reason' AS stop_reason,
          telemetry->'surface_diagnostics' AS surface_diagnostics
        FROM newborn_runs
        WHERE id = ${numericId}
          AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
        LIMIT 1;
      `;
      const row = rows?.[0];
      if (!row) return null;
      const {
        telemetry_funnel: tf,
        telemetry_idea_page: tip,
        stop_reason: sr,
        surface_diagnostics: sd,
        ...rest
      } = row;
      const projected = projectWireNewbornRun({
        ...rest,
        stop_reason: sr || null,
        telemetry: {
          ...(tf ? { funnel: tf } : {}),
          ...(tip ? { idea_page: tip } : {}),
          ...(sr ? { stop_reason: sr } : {}),
          ...(sd ? { surface_diagnostics: sd } : {})
        }
      });
      if (row.seed_queries === undefined && row.selected_keywords === undefined) {
        delete projected.seed_queries;
        if (row.keywords_count === undefined) delete projected.keywords_count;
        delete projected.seed_queries_truncated;
      }
      return projected;
    }

    const rows = await sql`
      SELECT * FROM newborn_runs
      WHERE id = ${numericId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
      LIMIT 1;
    `;
    const row = rows?.[0] || null;
    return row ? projectWireNewbornRun(row) : null;
  };

  if (allowReadCache === true) {
    return await getCachedNewbornRun(sql, { runId: numericId, workspaceId: wid, lite }, fetchFromDb);
  }
  return await fetchFromDb();
}

/**
 * Cooperatively cancels an active Direct or Fleet Newborn run.
 */
export async function cancelNewbornRun(sql, runId, { env = null, workspaceId = null } = {}) {
  const numericId = Number(runId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    return {
      ok: false,
      status: 400,
      error: 'BAD_REQUEST',
      message: `Invalid run ID "${runId}". Expected a positive integer.`
    };
  }

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  let row = null;
  let dbQueried = false;
  if (sql && typeof sql === 'function') {
    dbQueried = true;
    const rows = await sql`
      SELECT id, workspace_id, run_type, status, execution_mode, github_run_id, github_run_url, cancel_requested_at
      FROM newborn_runs
      WHERE id = ${numericId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
      LIMIT 1;
    `;
    row = rows?.[0] || null;
  }
  if (!row) {
    const memRow = getInMemoryRunProgress(numericId);
    if (memRow && (wid === null || Number(memRow.workspace_id || 1) === wid)) {
      if (!dbQueried || wid === null || Number(memRow.workspace_id || 1) === wid) row = memRow;
    }
  }
  if (!row) {
    return { ok: false, status: 404, error: 'NOT_FOUND', message: `Newborn run #${numericId} not found.` };
  }

  if (TERMINAL_RUN_STATUSES.has(row.status)) {
    return {
      ok: true,
      cancelled: false,
      already_terminal: true,
      run_id: numericId,
      status: row.status,
      execution_mode: row.execution_mode || 'direct'
    };
  }

  const nowIso = new Date().toISOString();
  if (sql && typeof sql === 'function' && !row.cancel_requested_at) {
    await sql`
      UPDATE newborn_runs
      SET cancel_requested_at = COALESCE(cancel_requested_at, NOW())
      WHERE id = ${numericId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
        AND cancel_requested_at IS NULL;
    `;
  }

  const controller = activeRunAbortControllers.get(numericId);
  let abortedInProcess = false;
  if (controller) {
    abortedInProcess = true;
    try { controller.abort(new DOMException('Operator cancelled', 'AbortError')); } catch (_) {}
  }

  let githubCancelResult = null;
  if (row.execution_mode === 'fleet' && row.github_run_id) {
    githubCancelResult = await cancelGitHubWorkflowRun(env, { runId: row.github_run_id, allowPat: true })
      .catch((err) => ({ ok: false, error: redactSecrets(err?.message || 'GitHub cancel failed') }));
  }

  const immediateCancel = row.status === 'waiting_for_serp' || row.status === 'queued' || row.execution_mode === 'fleet' || !abortedInProcess;
  if (immediateCancel) {
    if (sql && typeof sql === 'function') {
      await sql`
        UPDATE newborn_runs
        SET status = 'cancelled', progress_stage = 'cancelled', progress_detail = 'Cancelled by operator.',
            cancel_requested_at = COALESCE(cancel_requested_at, NOW()), completed_at = COALESCE(completed_at, NOW())
        WHERE id = ${numericId}
          AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
          AND status IN ('waiting_for_serp', 'queued', 'running');
      `;
    }
    if (inMemoryRunProgressCache.has(numericId)) {
      setInMemoryRunProgress(numericId, {
        status: 'cancelled',
        progress_stage: 'cancelled',
        progress_detail: 'Cancelled by operator.',
        cancel_requested_at: nowIso,
        completed_at: nowIso,
        telemetry: { stop_reason: 'operator_cancelled' }
      });
    }
  } else if (inMemoryRunProgressCache.has(numericId)) {
    setInMemoryRunProgress(numericId, {
      cancel_requested_at: nowIso,
      progress_detail: 'Cancellation requested — saving verified winners and stopping…'
    });
  }

  const cacheWid = wid ?? (Number.isInteger(Number(row.workspace_id)) && Number(row.workspace_id) > 0 ? Number(row.workspace_id) : null);
  invalidateNewbornRunCache(numericId, cacheWid);
  await invalidateEdgeCache(cacheWid ? `ws:${cacheWid}:newborn` : 'newborn').catch(() => {});

  return {
    ok: true,
    cancelled: true,
    run_id: numericId,
    status: immediateCancel ? 'cancelled' : 'running',
    execution_mode: row.execution_mode || 'direct',
    cancel_requested_at: nowIso,
    aborted_in_process: abortedInProcess,
    github_cancelled: Boolean(githubCancelResult?.ok),
    ...(githubCancelResult && !githubCancelResult.ok ? { github_cancel_error: redactSecrets(githubCancelResult.error || '') } : {})
  };
}
