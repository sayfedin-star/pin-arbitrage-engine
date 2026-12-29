/**
 * src/modules/system/retention-pruner-class-a-ephemeral-queries.mjs
 *
 * Layer-4 Pure-SQL Class A Ephemeral Queue Retention Helpers (`<= 418 NL`, 0 SCCs).
 * Reaps stale `public.phase1b_work_batches` rows past the 24-hour TTL unconditionally
 * across both global (`workspaceId: null`, including `workspace_id IS NULL` sweep batches)
 * and workspace-scoped (`workspaceId: <positiveInt>`) sweeps with `FOR UPDATE OF wb SKIP LOCKED`
 * + EPQ TTL re-check so active Phase-1B workers are never blocked.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';

export const PHASE1B_WORK_BATCHES_RETENTION_HOURS = 24;

export function deleteStalePhase1BWorkBatchesBatch(
  sql,
  { workspaceId = null, ttlHours = PHASE1B_WORK_BATCHES_RETENTION_HOURS, lim = 5000, dryRun = false } = {}
) {
  let wid = null;
  if (workspaceId !== null && workspaceId !== undefined) {
    wid = parseStrictPositiveInt(workspaceId);
    if (!wid) {
      throw Object.assign(new Error('Invalid workspaceId for phase1b_work_batches retention query.'), {
        status: 400,
        statusCode: 400,
        code: 'BAD_REQUEST'
      });
    }
  }
  const hours = Math.max(1, Math.trunc(Number(ttlHours) || PHASE1B_WORK_BATCHES_RETENTION_HOURS));
  const batchLimit = Math.max(1, Math.min(20_000, Math.trunc(Number(lim) || 5000)));
  if (dryRun) {
    return wid !== null
      ? sql`
          SELECT COUNT(*)::int AS cnt
          FROM public.phase1b_work_batches wb
          WHERE wb.workspace_id = ${wid}
            AND wb.created_at < NOW() - (${hours}::int * INTERVAL '1 hour');
        `
      : sql`
          SELECT COUNT(*)::int AS cnt
          FROM public.phase1b_work_batches wb
          WHERE wb.created_at < NOW() - (${hours}::int * INTERVAL '1 hour');
        `;
  }
  return wid !== null
    ? sql`
        WITH doomed AS (
          SELECT wb.batch_id
          FROM public.phase1b_work_batches wb
          WHERE wb.workspace_id = ${wid}
            AND wb.created_at < NOW() - (${hours}::int * INTERVAL '1 hour')
          ORDER BY wb.created_at ASC
          LIMIT ${batchLimit}
          FOR UPDATE OF wb SKIP LOCKED
        )
        DELETE FROM public.phase1b_work_batches target
        USING doomed d
        WHERE target.batch_id = d.batch_id
          AND target.workspace_id = ${wid}
          AND target.created_at < NOW() - (${hours}::int * INTERVAL '1 hour')
        RETURNING target.batch_id;
      `
    : sql`
        WITH doomed AS (
          SELECT wb.batch_id
          FROM public.phase1b_work_batches wb
          WHERE wb.created_at < NOW() - (${hours}::int * INTERVAL '1 hour')
          ORDER BY wb.created_at ASC
          LIMIT ${batchLimit}
          FOR UPDATE OF wb SKIP LOCKED
        )
        DELETE FROM public.phase1b_work_batches target
        USING doomed d
        WHERE target.batch_id = d.batch_id
          AND target.created_at < NOW() - (${hours}::int * INTERVAL '1 hour')
        RETURNING target.batch_id;
      `;
}
