/**
 * src/modules/fanout/chained-newborn-handoff.mjs
 *
 * Pure Layer-4a leaf (`<= 120 NL`, 0 SCCs) handling atomic `waiting_for_serp -> queued`
 * Newborn Fleet handoff inside `executePostCrawlFanout` when SERP Stage 2 finishes for
 * a chained intake batch (`intake_batch_id`). Imports ZERO modules from `src/modules/newborn/`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';

/**
 * Atomically transitions any `'waiting_for_serp'` `newborn_runs` rows matching
 * `(workspace_id, chained_after_intake_batch_id)` to `'queued'` (resetting `started_at = NOW()`),
 * dispatches `newborn-hunter.yml`, and reports whether Stage-3 Fan-Out should defer until
 * Newborn Stage 2 completes.
 *
 * If dispatch fails, marks the run `'failed'` and returns `{ deferred: false }` so callers
 * fall through to Stage-3 Fan-Out immediately (Stage-3 enrichment NEVER drops).
 */
export async function handoffChainedNewbornRunIfWaiting({
  sql,
  env = null,
  workspaceId,
  intakeBatchId,
  dispatchWorkflowFn = dispatchGitHubWorkflow
} = {}) {
  const cleanBatchId = typeof intakeBatchId === 'string' ? intakeBatchId.trim() : '';
  const wid = Number(workspaceId);
  if (!cleanBatchId || typeof sql !== 'function' || !Number.isInteger(wid) || wid <= 0) {
    return { matched: false, deferred: false, dispatched: false, runs: [] };
  }

  const claimedRows = await sql`
    UPDATE newborn_runs
    SET
      status = 'queued',
      progress_stage = 'queued',
      progress_detail = 'SERP complete — dispatching Newborn Fleet…',
      progress_pct = GREATEST(progress_pct, 2),
      started_at = NOW()
    WHERE workspace_id = ${wid}
      AND chained_after_intake_batch_id = ${cleanBatchId}
      AND status = 'waiting_for_serp'
      AND cancel_requested_at IS NULL
    RETURNING id, workspace_id, folder_id, cluster_id, shards_total;
  `;
  const rows = Array.isArray(claimedRows) ? claimedRows.filter((r) => Number(r?.id) > 0) : [];
  if (rows.length === 0) {
    const activeRows = await sql`
      SELECT id, workspace_id, folder_id, cluster_id, shards_total, status
      FROM newborn_runs
      WHERE workspace_id = ${wid}
        AND chained_after_intake_batch_id = ${cleanBatchId}
        AND status IN ('queued', 'running')
        AND cancel_requested_at IS NULL
      ORDER BY id DESC
      LIMIT 1;
    `;
    const active = Array.isArray(activeRows) ? activeRows.find((r) => Number(r?.id) > 0) : null;
    if (active) {
      return {
        matched: true,
        deferred: true,
        dispatched: true,
        already_handed_off: true,
        runs: [{
          dispatched: true,
          already_handed_off: true,
          run_id: Number(active.id),
          folder_id: Number(active.folder_id) > 0 ? Number(active.folder_id) : null,
          cluster_id: Number(active.cluster_id) > 0 ? Number(active.cluster_id) : null,
          shards_total: Math.max(1, Math.min(20, Math.round(Number(active.shards_total) || 1))),
          workflow: 'newborn-hunter.yml',
          status: 204
        }]
      };
    }
    return { matched: false, deferred: false, dispatched: false, runs: [] };
  }

  const outcomes = [];
  let dispatchedCount = 0;
  for (const row of rows) {
    const runId = Number(row.id);
    const clusterId = Number(row.cluster_id) > 0 ? Number(row.cluster_id) : null;
    const shards = Math.max(1, Math.min(20, Math.round(Number(row.shards_total) || 1)));
    let ghRes;
    try {
      ghRes = (await dispatchWorkflowFn(env, {
        workflowFile: 'newborn-hunter.yml',
        allowPat: true,
        timeoutMs: 10000,
        inputs: {
          mode: 'db_run',
          workspace_id: String(wid),
          run_id: String(runId),
          cluster_id: clusterId ? String(clusterId) : '',
          shards: String(shards),
          force: 'true'
        }
      })) || {};
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      ghRes = { ok: false, status: err?.status || 502, error: redactSecrets(err?.message || String(err)) };
    }

    if (ghRes.ok) {
      dispatchedCount += 1;
      if (clusterId !== null) {
        await sql`
          UPDATE newborn_keyword_clusters
          SET last_run_id = ${runId}, updated_at = NOW()
          WHERE id = ${clusterId} AND workspace_id = ${wid};
        `.catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn(`[post-crawl-fanout] cluster last_run_id update warning (run=${runId}):`, redactSecrets(err?.message || String(err)));
        });
      }
      outcomes.push({
        dispatched: true,
        run_id: runId,
        folder_id: Number(row.folder_id) > 0 ? Number(row.folder_id) : null,
        cluster_id: clusterId,
        shards_total: shards,
        workflow: 'newborn-hunter.yml',
        status: Number(ghRes.status) || 204
      });
    } else {
      const safeErr = redactSecrets(ghRes.error || ghRes.message || 'Failed to dispatch chained newborn-hunter.yml.').slice(0, 1000);
      await sql`
        UPDATE newborn_runs
        SET status = 'failed', progress_stage = 'failed',
            progress_detail = ${safeErr}, error_message = ${safeErr},
            completed_at = COALESCE(completed_at, NOW())
        WHERE id = ${runId} AND workspace_id = ${wid} AND status IN ('queued', 'waiting_for_serp');
      `.catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[post-crawl-fanout] failed to mark chained run #${runId} failed:`, redactSecrets(err?.message || String(err)));
      });
      outcomes.push({
        dispatched: false,
        run_id: runId,
        workflow: 'newborn-hunter.yml',
        status: Number(ghRes.status) || 502,
        error: safeErr
      });
    }
  }

  return {
    matched: true,
    deferred: dispatchedCount > 0,
    dispatched: dispatchedCount > 0,
    runs: outcomes
  };
}
