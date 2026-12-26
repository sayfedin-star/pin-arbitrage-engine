/**
 * scripts/lib/newborn-fleet-worker-helpers.mjs
 *
 * Guarded Fleet shard skip checks and idempotent wall-clock `partial_timeout`
 * persistence helper extracted from `scripts/lib/newborn-fleet-worker.mjs` (`<= 90 NL`).
 * Delegates shard status sets and SQL telemetry merging to `src/modules/newborn/shard-telemetry-sql.mjs`.
 */

import {
  TERMINAL_DB_RUN_STATUSES,
  FINISHED_SHARD_STATUSES,
  persistNewbornShardCompletion
} from '../../src/modules/newborn/shard-telemetry-sql.mjs';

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
  await persistNewbornShardCompletion(sql, {
    runRowId,
    workspaceId,
    shardIndex: workerIndex,
    shardSummary: {
      shard_index: workerIndex,
      shard_total: workerTotal,
      status: 'partial_timeout',
      stop_reason: 'worker_wall_clock_budget',
      partial_timeout: true,
      keywords_count: keywordsTotal,
      keywords_completed: keywordsCompleted,
      keywords_remaining: keywordsRemaining,
      completed_at: new Date(nowMs).toISOString()
    },
    progressDetail: `Fleet shard ${workerIndex + 1}/${workerTotal} paused at wall-clock budget (${keywordsCompleted}/${keywordsTotal} kw).`,
    logTag: '[newborn-fleet-worker]'
  });
}
