/**
 * scripts/lib/newborn-fleet-worker-helpers.mjs
 *
 * Guarded Fleet shard skip checks and idempotent wall-clock `partial_timeout`
 * persistence helper extracted from `scripts/lib/newborn-fleet-worker.mjs` (`<= 90 NL`).
 */

import { sanitizeForJsonb } from '../../src/utils.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { invalidateNewbornRunCache } from '../../src/modules/newborn/run-read-cache.mjs';

const TERMINAL_DB_RUN_STATUSES = new Set(['completed', 'failed', 'partial', 'partial_rate_limited']);
const FINISHED_SHARD_STATUSES = new Set(['completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled']);

/**
 * Returns a skip response if a `db_run` row is missing, cancelled, already terminal,
 * or if the target shard already persisted a terminal shard status.
 */
export function resolveDbRunWorkerSkip(runRow, { runId, workerIndex = null } = {}) {
  if (!runRow) return { ok: true, skipped: true, reason: 'run_not_found', run_id: runId };
  if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
    return { ok: true, skipped: true, reason: 'cancelled', run_id: runId };
  }
  const runStatus = String(runRow.status || '').trim();
  if (TERMINAL_DB_RUN_STATUSES.has(runStatus)) {
    return { ok: true, skipped: true, reason: 'run_already_terminal', run_id: runId, status: runStatus };
  }
  if (workerIndex !== null && workerIndex !== undefined) {
    const shardStatus = String(runRow.telemetry?.shards?.[String(workerIndex)]?.status || '').trim();
    if (FINISHED_SHARD_STATUSES.has(shardStatus)) {
      return {
        ok: true,
        skipped: true,
        reason: 'shard_already_finished',
        run_id: runId,
        shard_index: Number(workerIndex),
        shard_status: shardStatus
      };
    }
  }
  return null;
}

/**
 * Persists a shard's `partial_timeout` fallback telemetry into `newborn_runs` ONLY when
 * the run is still active/cancelled (never clobbering consolidated terminal runs) and the
 * shard has not already recorded a finished status (zero redundant row/status rewrites).
 */
export async function persistShardPartialTimeoutFallback(sql, {
  runRowId, workspaceId = null, workerIndex, workerTotal, keywordsTotal, keywordsCompleted, keywordsRemaining, nowMs
}) {
  const shardKey = String(workerIndex);
  const shardSummary = sanitizeForJsonb({
    shard_index: workerIndex,
    shard_total: workerTotal,
    status: 'partial_timeout',
    stop_reason: 'worker_wall_clock_budget',
    partial_timeout: true,
    keywords_count: keywordsTotal,
    keywords_completed: keywordsCompleted,
    keywords_remaining: keywordsRemaining,
    completed_at: new Date(nowMs).toISOString()
  });
  await sql`
    UPDATE newborn_runs
    SET
      status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END,
      shards_completed = shards_completed + 1,
      shards_failed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') = 'failed' THEN GREATEST(0, shards_failed - 1) ELSE shards_failed END,
      progress_stage = CASE WHEN cancel_requested_at IS NOT NULL OR status = 'cancelled' THEN 'cancelled' ELSE 'running' END,
      progress_detail = ${`Fleet shard ${workerIndex + 1}/${workerTotal} paused at wall-clock budget (${keywordsCompleted}/${keywordsTotal} kw).`},
      progress_pct = CASE WHEN cancel_requested_at IS NOT NULL OR status = 'cancelled' THEN progress_pct ELSE LEAST(95, ROUND(((shards_completed + 1)::numeric / GREATEST(1, shards_total)) * 90)) END,
      telemetry = jsonb_set(jsonb_set(COALESCE(telemetry, '{}'::jsonb), '{shards}', COALESCE(telemetry->'shards', '{}'::jsonb), true), ARRAY['shards', ${shardKey}], ${jsonbParam(sql, shardSummary)}, true)
    WHERE id = ${runRowId}
      AND status IN ('queued', 'running', 'cancelled')
      AND COALESCE(telemetry->'shards'->${shardKey}->>'status', '') NOT IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled');
  `.catch((dbErr) => {
    console.error('[newborn-fleet-worker] Failed to persist shard partial_timeout telemetry:', redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  });
  invalidateNewbornRunCache(runRowId, workspaceId);
}
