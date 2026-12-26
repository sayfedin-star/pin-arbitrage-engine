/**
 * src/modules/fanout/chained-newborn-handoff.mjs
 *
 * Pure Layer-4a leaf (`<= 300 NL`, 0 SCCs) handling atomic `waiting_for_serp -> queued`
 * Newborn Fleet handoff inside `executePostCrawlFanout` when SERP Stage 2 finishes for
 * a chained intake batch (`intake_batch_id`), plus overnight-deferral marking and Stage-7
 * tail draining. Imports only the leaf `run-read-cache.mjs` invalidator from `src/modules/newborn/`.
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { dispatchGitHubWorkflow } from '../../http/github-workflow.mjs';
import { invalidateNewbornRunCache } from '../newborn/run-read-cache.mjs';

const VALID_NEWBORN_TRIGGER_SOURCES = new Set(['manual', 'scheduled_rehunt', 'overnight_tail']);

function normalizeTriggerSource(triggerSource) {
  if (triggerSource === null || triggerSource === undefined) return null;
  const clean = String(triggerSource).trim();
  return VALID_NEWBORN_TRIGGER_SOURCES.has(clean) ? clean : null;
}

/**
 * Stamps matching `'waiting_for_serp'` `newborn_runs` rows when SERP completed during
 * an active Overnight Turbo Train so `reapStaleNewbornRuns` extends their survival window
 * to 480m and Stage-7 `runOvernightTailDrain` launches them once Overnight finishes.
 */
export async function markChainedNewbornDeferredForOvernight({
  sql,
  workspaceId,
  intakeBatchId
} = {}) {
  const cleanBatchId = typeof intakeBatchId === 'string' ? intakeBatchId.trim() : '';
  const wid = Number(workspaceId);
  if (!cleanBatchId || typeof sql !== 'function' || !Number.isInteger(wid) || wid <= 0) {
    return { marked: false, run_ids: [] };
  }

  try {
    const rows = await sql`
      UPDATE newborn_runs
      SET
        telemetry = COALESCE(telemetry, '{}'::jsonb) || ${jsonbParam(sql, { serp_completed_deferred_overnight: true })},
        progress_detail = 'SERP complete — queued for launch after Overnight Train…'
      WHERE workspace_id = ${wid}
        AND chained_after_intake_batch_id = ${cleanBatchId}
        AND status = 'waiting_for_serp'
        AND cancel_requested_at IS NULL
      RETURNING id;
    `;
    const runIds = (Array.isArray(rows) ? rows : [])
      .map((r) => Number(r?.id))
      .filter((id) => Number.isInteger(id) && id > 0);
    if (runIds.length > 0) invalidateNewbornRunCache(runIds, wid);
    return { marked: runIds.length > 0, run_ids: runIds };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[post-crawl-fanout] failed to mark overnight-deferred chained run (ws=${wid}):`, redactSecrets(err?.message || String(err)));
    return { marked: false, run_ids: [] };
  }
}

/**
 * Atomically transitions any `'waiting_for_serp'` `newborn_runs` rows matching
 * `(workspace_id, chained_after_intake_batch_id)` to `'queued'` (resetting `started_at = NOW()`),
 * clears any overnight-deferred telemetry flag, dispatches `newborn-hunter.yml`, and reports
 * whether Stage-3 Fan-Out should defer until Newborn Stage 2 completes.
 *
 * If dispatch fails, marks the run `'failed'` and returns `{ deferred: false }` so callers
 * fall through to Stage-3 Fan-Out immediately (Stage-3 enrichment NEVER drops).
 */
export async function handoffChainedNewbornRunIfWaiting({
  sql,
  env = null,
  workspaceId,
  intakeBatchId,
  triggerSource = null,
  dispatchWorkflowFn = dispatchGitHubWorkflow
} = {}) {
  const cleanBatchId = typeof intakeBatchId === 'string' ? intakeBatchId.trim() : '';
  const wid = Number(workspaceId);
  if (!cleanBatchId || typeof sql !== 'function' || !Number.isInteger(wid) || wid <= 0) {
    return { matched: false, deferred: false, dispatched: false, runs: [] };
  }
  const cleanTrigger = normalizeTriggerSource(triggerSource);

  const claimedRows = await sql`
    UPDATE newborn_runs
    SET
      status = 'queued',
      progress_stage = 'queued',
      progress_detail = 'SERP complete — dispatching Newborn Fleet…',
      progress_pct = GREATEST(progress_pct, 2),
      started_at = NOW(),
      telemetry = COALESCE(telemetry, '{}'::jsonb) - 'serp_completed_deferred_overnight'
    WHERE workspace_id = ${wid}
      AND chained_after_intake_batch_id = ${cleanBatchId}
      AND status = 'waiting_for_serp'
      AND cancel_requested_at IS NULL
    RETURNING id, workspace_id, folder_id, cluster_id, shards_total;
  `;
  const rows = Array.isArray(claimedRows) ? claimedRows.filter((r) => Number(r?.id) > 0) : [];
  if (rows.length > 0) invalidateNewbornRunCache(rows.map((r) => Number(r.id)), wid);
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
          force: 'true',
          ...(cleanTrigger ? { trigger_source: cleanTrigger } : {})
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
      invalidateNewbornRunCache(runId, wid);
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

/**
 * Drains `'waiting_for_serp'` chained Newborn runs whose SERP completed during an active
 * Overnight Turbo Train (`telemetry->>'serp_completed_deferred_overnight' = 'true'`).
 * Called by Stage-7 `runOvernightTailDrain` prior to `triggerDueNewbornRehunts`.
 */
export async function drainOvernightDeferredChainedNewbornRuns({
  sql,
  env = null,
  workspaceId = null,
  dryRun = false,
  limit = 10,
  triggerSource = 'overnight_tail',
  dispatchWorkflowFn = dispatchGitHubWorkflow
} = {}) {
  const isDryRun = Boolean(dryRun);
  const emptyRes = { matched: false, dispatched_count: 0, error_count: 0, dry_run: isDryRun, runs: [], errors: [] };
  if (typeof sql !== 'function') return emptyRes;

  let wid = null;
  if (workspaceId !== null && workspaceId !== undefined && workspaceId !== '' && String(workspaceId).trim().toLowerCase() !== 'all') {
    const parsedWid = Number(workspaceId);
    if (!Number.isInteger(parsedWid) || parsedWid <= 0) return emptyRes;
    wid = parsedWid;
  }
  const safeLimit = Math.max(1, Math.min(100, Math.round(Number(limit) || 10)));
  const cleanTrigger = normalizeTriggerSource(triggerSource) || 'overnight_tail';

  let selectedRows;
  try {
    selectedRows = await sql`
      SELECT id, workspace_id, folder_id, cluster_id, shards_total, chained_after_intake_batch_id
      FROM newborn_runs
      WHERE status = 'waiting_for_serp'
        AND cancel_requested_at IS NULL
        AND chained_after_intake_batch_id IS NOT NULL
        AND NULLIF(BTRIM(chained_after_intake_batch_id), '') IS NOT NULL
        AND COALESCE(telemetry->>'serp_completed_deferred_overnight', 'false') = 'true'
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int)
      ORDER BY id ASC
      LIMIT ${safeLimit};
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const safeMsg = redactSecrets(err?.message || String(err));
    console.warn('[post-crawl-fanout] failed to query overnight-deferred chained runs:', safeMsg);
    return { ...emptyRes, error_count: 1, errors: [{ error: safeMsg }] };
  }

  const rows = (Array.isArray(selectedRows) ? selectedRows : []).filter((r) => (
    Number.isInteger(Number(r?.id)) && Number(r.id) > 0
    && Number.isInteger(Number(r?.workspace_id)) && Number(r.workspace_id) > 0
    && typeof r?.chained_after_intake_batch_id === 'string'
    && r.chained_after_intake_batch_id.trim().length > 0
  ));
  if (rows.length === 0) return emptyRes;

  if (isDryRun) {
    return {
      matched: true,
      dispatched_count: 0,
      error_count: 0,
      dry_run: true,
      runs: rows.map((r) => ({
        dispatched: false,
        dry_run: true,
        run_id: Number(r.id),
        workspace_id: Number(r.workspace_id),
        folder_id: Number(r.folder_id) > 0 ? Number(r.folder_id) : null,
        cluster_id: Number(r.cluster_id) > 0 ? Number(r.cluster_id) : null,
        shards_total: Math.max(1, Math.min(20, Math.round(Number(r.shards_total) || 1))),
        intake_batch_id: r.chained_after_intake_batch_id.trim(),
        workflow: 'newborn-hunter.yml'
      })),
      errors: []
    };
  }

  const seenPairs = new Set();
  const runs = [];
  const errors = [];
  let dispatchedCount = 0;
  let errorCount = 0;

  for (const row of rows) {
    const rowWid = Number(row.workspace_id);
    const batchId = row.chained_after_intake_batch_id.trim();
    const pairKey = `${rowWid}:${batchId}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);

    try {
      const handoff = await handoffChainedNewbornRunIfWaiting({
        sql,
        env,
        workspaceId: rowWid,
        intakeBatchId: batchId,
        triggerSource: cleanTrigger,
        dispatchWorkflowFn
      });
      for (const r of (Array.isArray(handoff?.runs) ? handoff.runs : [])) {
        runs.push({ workspace_id: rowWid, intake_batch_id: batchId, ...r });
        if (r?.dispatched) {
          if (!r.already_handed_off) dispatchedCount += 1;
        } else {
          errorCount += 1;
          errors.push({
            workspace_id: rowWid,
            run_id: r?.run_id ?? null,
            intake_batch_id: batchId,
            error: redactSecrets(r?.error || 'deferred_chained_dispatch_failed')
          });
        }
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const safeMsg = redactSecrets(err?.message || String(err));
      errorCount += 1;
      errors.push({ workspace_id: rowWid, run_id: Number(row.id), intake_batch_id: batchId, error: safeMsg });
    }
  }

  return {
    matched: true,
    dispatched_count: dispatchedCount,
    error_count: errorCount,
    dry_run: false,
    runs,
    errors
  };
}
