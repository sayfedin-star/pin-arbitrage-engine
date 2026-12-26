/**
 * src/modules/newborn/run-resume-service.mjs
 *
 * Layer-4b Atomic Server-PAT Auto-Resume Service for `'partial'` Newborn Fleet Runs (`<= 220 NL`).
 *
 * Transitions a `'partial'` run with pending `newborn_run_work_items` rows and
 * `resume_attempt < 3` atomically:
 *   1. Locks the `newborn_runs` row `FOR UPDATE` inside `runInTx`.
 *   2. Verifies `status = 'partial'`, not cancelled, folder not paused, `resume_attempt < maxAttempts`,
 *      and `COUNT(*) > 0` pending `('keyword', 'pivot')` rows in `newborn_run_work_items`.
 *   3. Transitions `'partial' -> 'queued'`, resets `shards_completed = 0, shards_failed = 0,
 *      completed_at = NULL`, refreshes `started_at = NOW()`, increments `telemetry.resume_attempt`,
 *      and resets `telemetry.shards = {}` (archiving compact prior-attempt history).
 *   4. Dispatches `newborn-hunter.yml` with `mode = 'db_run'` and `run_id` using the server PAT.
 *   5. Rolls back atomically to `'partial'` (restoring prior telemetry, counts, and `completed_at`)
 *      if GitHub workflow dispatch fails.
 */

import { parseJsonObject, sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { invalidateWorkspaceEdgeCache, redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../../http/github-workflow.mjs';
import { projectWireNewbornRun } from './run-queue-wire.mjs';
import { invalidateNewbornRunCache } from './run-read-cache.mjs';

export const MAX_NEWBORN_RESUME_ATTEMPTS = 3;

function buildNextResumeTelemetry(prevTelemetry, { currentAttempt, nextAttempt, prevShardsCompleted, prevShardsFailed, pendingCount, source, nowIso }) {
  const prevObj = parseJsonObject(prevTelemetry, { fallback: {} });
  const prevHistory = Array.isArray(prevObj.resume_history) ? prevObj.resume_history.slice(-4) : [];
  prevHistory.push({
    attempt: currentAttempt,
    shards_completed: Number(prevShardsCompleted || 0),
    shards_failed: Number(prevShardsFailed || 0),
    pending_work_items: pendingCount,
    resumed_at: nowIso
  });
  return sanitizeForJsonb({
    ...prevObj,
    shards: {},
    resume_attempt: nextAttempt,
    last_resumed_at: nowIso,
    resume_source: String(source || 'auto_resume').slice(0, 64),
    resume_history: prevHistory
  });
}

/**
 * Atomically transitions a `'partial'` Newborn Fleet run back to `'queued'` and dispatches
 * `newborn-hunter.yml` via the server's configured GitHub PAT (`allowPat: true`), rolling
 * back cleanly to `'partial'` if GitHub dispatch fails.
 */
export async function resumePartialNewbornRun(sql, runId, {
  workspaceId = null,
  env = null,
  maxAttempts = MAX_NEWBORN_RESUME_ATTEMPTS,
  source = 'auto_resume',
  nowMs = Date.now()
} = {}) {
  const rid = parseStrictPositiveInt(runId);
  if (!rid) {
    return { ok: false, status: 400, error: 'BAD_REQUEST', message: `Invalid run ID "${runId}". Expected a positive integer.` };
  }
  if (typeof sql !== 'function') {
    return { ok: false, status: 503, error: 'DB_UNAVAILABLE', message: 'Database client is required to resume a Newborn run.' };
  }

  const wid = parseStrictPositiveInt(workspaceId);
  const safeMaxAttempts = Math.max(1, Math.min(10, Math.floor(Number(maxAttempts) || MAX_NEWBORN_RESUME_ATTEMPTS)));
  const nowIso = new Date(nowMs).toISOString();

  const { githubToken, githubRepo } = resolveGitHubAuth(env, { allowPat: true });
  if (!githubToken || !githubRepo) {
    const missingToken = !githubToken;
    return {
      ok: false,
      status: 503,
      missingToken,
      error: missingToken ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_REPOSITORY_MISSING',
      message: missingToken ? 'GITHUB_TOKEN_MISSING' : 'Missing GITHUB_REPOSITORY in environment'
    };
  }
  const cleanRepo = String(githubRepo).trim();
  if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(cleanRepo) || cleanRepo.includes('..')) {
    return { ok: false, status: 400, error: 'BAD_REQUEST', message: 'Invalid GITHUB_REPOSITORY format for GitHub dispatch' };
  }

  const claimRes = await runInTx(sql, async (tx) => {
    const rows = await tx`
      SELECT
        id, workspace_id, folder_id, cluster_id, run_type, status, cancel_requested_at,
        shards_total, shards_completed, shards_failed,
        progress_stage, progress_detail, progress_pct, completed_at, started_at, telemetry
      FROM newborn_runs
      WHERE id = ${rid}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
      LIMIT 1
      FOR UPDATE;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) {
      return { ok: false, status: 404, error: 'NOT_FOUND', message: `Newborn run #${rid} not found.` };
    }
    const rowWid = parseStrictPositiveInt(row.workspace_id);
    if (!rowWid) {
      return { ok: false, status: 500, error: 'INVALID_WORKSPACE', message: `Newborn run #${rid} has invalid workspace_id.` };
    }
    if (row.cancel_requested_at || row.status === 'cancelled') {
      return { ok: false, status: 409, error: 'RUN_CANCELLED', message: `Newborn run #${rid} was cancelled and cannot be resumed.` };
    }
    if (String(row.status || '').trim() !== 'partial') {
      return {
        ok: false,
        status: 409,
        error: 'RUN_NOT_PARTIAL',
        current_status: String(row.status || ''),
        message: `Newborn run #${rid} has status "${row.status}"; only "partial" runs can be resumed.`
      };
    }

    if (row.folder_id) {
      const fRows = await tx`
        SELECT id, newborn_crawl_enabled, metadata
        FROM keyword_folders
        WHERE id = ${Number(row.folder_id)} AND workspace_id = ${rowWid}
        LIMIT 1;
      `;
      if (fRows?.[0] && isNewbornFolderPaused(fRows[0])) {
        const isDisabled = fRows[0].newborn_crawl_enabled === false;
        return {
          ok: false,
          status: 409,
          error: isDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED',
          message: `Campaign folder ${row.folder_id} is paused or Newborn crawling is disabled.`
        };
      }
    }

    const prevTelemetry = parseJsonObject(row.telemetry, { fallback: {} });
    const currentAttempt = Math.max(0, Math.floor(Number(prevTelemetry.resume_attempt || 0)));
    if (currentAttempt >= safeMaxAttempts) {
      return {
        ok: false,
        status: 409,
        error: 'RESUME_ATTEMPT_LIMIT_REACHED',
        resume_attempt: currentAttempt,
        max_attempts: safeMaxAttempts,
        message: `Newborn run #${rid} has reached the maximum ${safeMaxAttempts} auto-resume attempts.`
      };
    }

    const pendingRows = await tx`
      SELECT COUNT(*)::int AS pending_count
      FROM newborn_run_work_items
      WHERE run_id = ${rid}
        AND workspace_id = ${rowWid}
        AND item_kind IN ('keyword', 'pivot')
        AND status = 'pending';
    `;
    const pendingCount = Number(pendingRows?.[0]?.pending_count || 0);
    if (pendingCount <= 0) {
      return {
        ok: false,
        status: 409,
        error: 'NO_PENDING_WORK_ITEMS',
        pending_work_items: 0,
        message: `Newborn run #${rid} has no pending work items remaining to resume.`
      };
    }

    const nextAttempt = currentAttempt + 1;
    const nextTelemetry = buildNextResumeTelemetry(prevTelemetry, {
      currentAttempt,
      nextAttempt,
      prevShardsCompleted: row.shards_completed,
      prevShardsFailed: row.shards_failed,
      pendingCount,
      source,
      nowIso
    });
    const nextDetail = `Auto-resuming partial run (attempt ${nextAttempt}/${safeMaxAttempts}, ${pendingCount} pending item${pendingCount === 1 ? '' : 's'})…`;

    const updatedRows = await tx`
      UPDATE newborn_runs
      SET
        status = 'queued',
        progress_stage = 'queued',
        progress_detail = ${nextDetail},
        progress_pct = 5,
        shards_completed = 0,
        shards_failed = 0,
        completed_at = NULL,
        started_at = NOW(),
        telemetry = ${jsonbParam(tx, nextTelemetry)}
      WHERE id = ${rid}
        AND workspace_id = ${rowWid}
        AND status = 'partial'
        AND cancel_requested_at IS NULL
      RETURNING *;
    `;
    const updatedRow = Array.isArray(updatedRows) ? updatedRows[0] : null;
    if (!updatedRow) {
      return { ok: false, status: 409, error: 'RUN_STATE_CHANGED', message: `Newborn run #${rid} changed state concurrently.` };
    }

    return {
      ok: true,
      rowWid,
      runType: String(row.run_type || 'discovery').trim().toLowerCase(),
      clusterId: row.cluster_id ? Number(row.cluster_id) : null,
      pendingCount,
      currentAttempt,
      nextAttempt,
      updatedRow,
      rollbackSnapshot: {
        progress_stage: row.progress_stage || 'partial',
        progress_detail: row.progress_detail || 'Partial run paused with pending work items.',
        progress_pct: Number(row.progress_pct ?? 100),
        shards_completed: Number(row.shards_completed || 0),
        shards_failed: Number(row.shards_failed || 0),
        completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : nowIso,
        started_at: row.started_at ? new Date(row.started_at).toISOString() : nowIso,
        telemetry: prevTelemetry
      }
    };
  });

  if (!claimRes.ok) return claimRes;
  invalidateNewbornRunCache(rid, claimRes.rowWid);

  const ghRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'newborn-hunter.yml',
    allowPat: true,
    inputs: {
      mode: 'db_run',
      workspace_id: String(claimRes.rowWid),
      run_id: String(rid),
      cluster_id: claimRes.clusterId ? String(claimRes.clusterId) : '',
      shards: '',
      force: 'true',
      concurrency_scope: claimRes.runType === 'scheduled_rehunt' ? 'scheduled_rehunt' : 'manual'
    }
  });

  if (!ghRes.ok) {
    const safeErr = redactSecrets(ghRes.error || 'Failed to dispatch newborn-hunter.yml resume workflow.').slice(0, 1000);
    const snap = claimRes.rollbackSnapshot;
    const rollbackTelemetry = sanitizeForJsonb({
      ...snap.telemetry,
      last_resume_dispatch_error: safeErr,
      last_resume_dispatch_failed_at: new Date().toISOString()
    });
    await sql`
      UPDATE newborn_runs
      SET
        status = 'partial',
        progress_stage = ${snap.progress_stage},
        progress_detail = ${snap.progress_detail},
        progress_pct = ${snap.progress_pct},
        shards_completed = ${snap.shards_completed},
        shards_failed = ${snap.shards_failed},
        completed_at = ${snap.completed_at}::timestamptz,
        started_at = ${snap.started_at}::timestamptz,
        telemetry = ${jsonbParam(sql, rollbackTelemetry)}
      WHERE id = ${rid}
        AND workspace_id = ${claimRes.rowWid}
        AND status = 'queued';
    `.catch((dbErr) => {
      if (isFatalPgSqlError(dbErr)) throw dbErr;
      console.error(`[newborn/run-resume] Failed to roll back run #${rid} to partial:`, redactSecrets(dbErr?.message || String(dbErr)));
    });
    invalidateNewbornRunCache(rid, claimRes.rowWid);

    return {
      ok: false,
      status: ghRes.missingToken ? 503 : (ghRes.status || 502),
      missingToken: Boolean(ghRes.missingToken),
      rolled_back_to_partial: true,
      error: ghRes.missingToken ? 'GITHUB_TOKEN_MISSING' : 'DISPATCH_FAILED',
      message: safeErr,
      run_id: rid
    };
  }

  await invalidateWorkspaceEdgeCache(claimRes.rowWid, 'newborn').catch(() => {});

  return {
    ok: true,
    resumed: true,
    run_id: rid,
    workspace_id: claimRes.rowWid,
    status: 'queued',
    resume_attempt: claimRes.nextAttempt,
    max_attempts: safeMaxAttempts,
    pending_work_items: claimRes.pendingCount,
    workflow: 'newborn-hunter.yml',
    repo: ghRes.githubRepo || cleanRepo,
    run: projectWireNewbornRun(claimRes.updatedRow)
  };
}
