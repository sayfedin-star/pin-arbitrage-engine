/**
 * src/modules/newborn/shard-telemetry-sql.mjs
 *
 * Layer-4 SSOT for `newborn_runs` shard status constants and guarded shard completion/failure
 * telemetry persistence (`<= 120 NL`, 0 Tarjan SCCs). Shared by `harvester-finalize.mjs`
 * and `scripts/lib/newborn-fleet-worker-helpers.mjs`.
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { invalidateNewbornRunCache } from './run-read-cache.mjs';

export const TERMINAL_DB_RUN_STATUSES = new Set(['completed', 'failed', 'partial', 'partial_rate_limited']);
export const FINISHED_SHARD_STATUSES = new Set(['completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled']);

/**
 * Atomically merges one shard's finished telemetry (`completed`, `partial`, `partial_rate_limited`,
 * `partial_timeout`, `cancelled`) into `newborn_runs`, guarding active/cancelled run statuses,
 * preventing duplicate shard increments, and invalidating the L4 run read cache.
 */
export async function persistNewbornShardCompletion(sql, {
  runRowId,
  workspaceId = null,
  shardIndex,
  shardSummary,
  progressDetail,
  counters = null,
  surfacesExecuted = null,
  cookieMode = null,
  logTag = '[newborn/harvester]'
}) {
  const shardKey = String(shardIndex);
  const cleanSummary = sanitizeForJsonb(shardSummary);
  const extraColsSql = counters
    ? sql`
        candidates_discovered = candidates_discovered + ${Number(counters.scrolled_pins || 0)},
        candidates_qualified = candidates_qualified + ${Number(counters.qualified_count || 0)},
        golden_pins_count = golden_pins_count + ${Number(counters.golden_pins_count || 0)},
        rookie_creators_count = rookie_creators_count + ${Number(counters.rookie_creators_count || 0)},
        auto_watchlisted_count = auto_watchlisted_count + ${Number(counters.auto_watchlisted_count || 0)},
        auto_promoted_count = auto_promoted_count + ${Number(counters.auto_promoted_count || 0)},
        snowball_hops_executed = GREATEST(snowball_hops_executed, ${Number(counters.snowball_hops_executed || 0)}),`
    : sql``;
  const surfacesSql = Array.isArray(surfacesExecuted)
    ? sql`
        surfaces_used = CASE
          WHEN ${surfacesExecuted.length === 0}::boolean
            OR COALESCE(surfaces_used, '[]'::jsonb) @> ${jsonbParam(sql, surfacesExecuted)}
          THEN surfaces_used
          ELSE COALESCE((SELECT jsonb_agg(DISTINCT elem) FROM (SELECT jsonb_array_elements(COALESCE(surfaces_used, '[]'::jsonb)) AS elem UNION SELECT jsonb_array_elements(${jsonbParam(sql, surfacesExecuted)}) AS elem) ms), '[]'::jsonb)
        END,`
    : sql``;
  const cookieModeSql = cookieMode !== null && cookieMode !== undefined
    ? sql`cookie_mode = ${cookieMode},`
    : sql``;

  await sql`
    UPDATE newborn_runs
    SET
      status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END,
      shards_completed = shards_completed + 1,
      shards_failed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') = 'failed' THEN GREATEST(0, shards_failed - 1) ELSE shards_failed END,
      ${extraColsSql}
      ${surfacesSql}
      ${cookieModeSql}
      progress_stage = CASE WHEN cancel_requested_at IS NOT NULL OR status = 'cancelled' THEN 'cancelled' ELSE 'running' END,
      progress_detail = ${progressDetail},
      progress_pct = CASE WHEN cancel_requested_at IS NOT NULL OR status = 'cancelled' THEN progress_pct ELSE LEAST(95, ROUND(((shards_completed + 1)::numeric / GREATEST(1, shards_total)) * 90)) END,
      telemetry = jsonb_set(jsonb_set(COALESCE(telemetry, '{}'::jsonb), '{shards}', COALESCE(telemetry->'shards', '{}'::jsonb), true), ARRAY['shards', ${shardKey}], ${jsonbParam(sql, cleanSummary)}, true)
    WHERE id = ${runRowId}
      AND status IN ('queued', 'running', 'cancelled')
      AND COALESCE(telemetry->'shards'->${shardKey}->>'status', '') NOT IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled');
  `.catch((dbErr) => {
    console.error(`${logTag} Failed to persist shard newborn_runs telemetry:`, redactSecrets(dbErr?.message || String(dbErr)));
    throw dbErr;
  });
  invalidateNewbornRunCache(runRowId, workspaceId);
}

/**
 * Records a shard failure inside `newborn_runs.telemetry.shards[shardKey]` and increments
 * `shards_failed` idempotently (skipping shards already marked failed or finished).
 */
export async function persistNewbornShardFailure(sql, {
  runRowId,
  workspaceId = null,
  shardIndex,
  shardTotal,
  errorMessage,
  failedAt = new Date().toISOString()
}) {
  const shardKey = String(shardIndex);
  const failedShardPayload = sanitizeForJsonb({
    shard_index: shardIndex,
    shard_total: shardTotal,
    status: 'failed',
    error: errorMessage,
    failed_at: failedAt
  });
  await sql`
    UPDATE newborn_runs
    SET
      shards_failed = shards_failed + 1,
      telemetry = jsonb_set(jsonb_set(COALESCE(telemetry, '{}'::jsonb), '{shards}', COALESCE(telemetry->'shards', '{}'::jsonb), true), ARRAY['shards', ${shardKey}], ${jsonbParam(sql, failedShardPayload)}, true)
    WHERE id = ${runRowId}
      AND status IN ('queued', 'running', 'cancelled')
      AND COALESCE(telemetry->'shards'->${shardKey}->>'status', '') NOT IN ('failed', 'completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled');
  `.catch((dbErr) => {
    if (isFatalPgSqlError(dbErr)) throw dbErr;
    console.warn('[newborn/harvester-finalize] shard failure update warning:', redactSecrets(dbErr?.message || String(dbErr)));
  });
  invalidateNewbornRunCache(runRowId, workspaceId);
}
