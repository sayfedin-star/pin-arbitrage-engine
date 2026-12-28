/**
 * src/modules/system/promoted-reclamation.mjs
 *
 * Layer-4 Workspace Promoted-Ads Residual Telemetry & Non-Blocking PK-Indexed Reclamation (`<= 418 NL`, 0 SCCs).
 * Deletes rows via `keyword_serp_promoted_pins_pkey` `(workspace_id, keyword_id, ad_identity_key)`,
 * synchronizes `folder_summary_stats`, attempts non-blocking `LOCK TABLE ... NOWAIT` + `TRUNCATE`
 * when globally empty, and falls back to bounded post-commit `VACUUM (ANALYZE)` outside any tx.
 */

import { runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';

const DEFAULT_BATCH_SIZE = 25_000;
const DEFAULT_MAX_BATCHES = 40;
const DEFAULT_TIME_BUDGET_MS = 20_000;
const DEFAULT_VACUUM_WAIT_MS = 3_000;

function toSafeNonNegInt(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function parseDeletedBatchCount(rows) {
  if (Array.isArray(rows)) {
    if (rows.length > 0 && rows[0] && typeof rows[0] === 'object' && 'deleted_count' in rows[0]) {
      return Math.max(0, Number(rows[0].deleted_count) || 0);
    }
    return rows.length;
  }
  return Math.max(0, Number(rows) || 0);
}

async function runBoundedPostCommitVacuum(sql, waitMs = DEFAULT_VACUUM_WAIT_MS, { skipTruncate = false } = {}) {
  const rawSql = sql.noRetry || sql;
  let timer = null;
  const vacuumPromise = (async () => {
    try {
      if (skipTruncate) {
        await rawSql`VACUUM (ANALYZE, TRUNCATE FALSE) public.keyword_serp_promoted_pins;`;
      } else {
        await rawSql`VACUUM (ANALYZE) public.keyword_serp_promoted_pins;`;
      }
      return 'completed';
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[promoted-reclamation] Post-clear VACUUM (ANALYZE) warning:', err?.message || String(err));
      return 'warning';
    }
  })();
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve('deferred'), waitMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([vacuumPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Reads workspace-scoped residual promoted-ads telemetry for `/api/workspaces/storage`.
 */
export async function readWorkspacePromotedAdsTelemetry(sql, workspaceId) {
  const empty = { capture_enabled: false, residual_rows: 0, phantom_campaign_count: 0, estimated_bytes: 0 };
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !sql || typeof sql !== 'function') return empty;
  const querySql = sql.noRetry || sql;
  try {
    const rows = await querySql`
      WITH ws_promoted AS (
        SELECT
          COUNT(*)::int AS residual_rows,
          COALESCE(
            (SELECT pc.reltuples FROM pg_catalog.pg_class pc WHERE pc.oid = 'public.keyword_serp_promoted_pins'::regclass),
            -1
          ) AS est_total_rows
        FROM public.keyword_serp_promoted_pins
        WHERE workspace_id = ${wid}
      )
      SELECT
        COALESCE(
          (SELECT COALESCE(ws.capture_promoted_ads, FALSE) FROM public.workspace_settings ws WHERE ws.workspace_id = ${wid} LIMIT 1),
          FALSE
        ) AS capture_enabled,
        wp.residual_rows,
        COALESCE(
          (SELECT COALESCE(SUM(GREATEST(0, COALESCE(promoted_ads_count, 0)))::int, 0) FROM public.folder_summary_stats WHERE workspace_id = ${wid}),
          0
        ) AS phantom_campaign_count,
        CASE
          WHEN wp.residual_rows <= 0 THEN 0::bigint
          ELSE ROUND(
            pg_total_relation_size('public.keyword_serp_promoted_pins'::regclass)::numeric
            * (
              wp.residual_rows::numeric
              / GREATEST(
                wp.residual_rows,
                CASE
                  WHEN wp.est_total_rows > 0 THEN ROUND(wp.est_total_rows)::bigint
                  ELSE (SELECT COUNT(*)::bigint FROM public.keyword_serp_promoted_pins)
                END
              )::numeric
            )
          )::bigint
        END AS estimated_bytes
      FROM ws_promoted wp;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row !== 'object') return empty;
    const residualRows = toSafeNonNegInt(row.residual_rows);
    return {
      capture_enabled: row.capture_enabled === true,
      residual_rows: residualRows,
      phantom_campaign_count: toSafeNonNegInt(row.phantom_campaign_count),
      estimated_bytes: residualRows <= 0 ? 0 : toSafeNonNegInt(row.estimated_bytes)
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return empty;
  }
}

/**
 * Reclaims a workspace's `keyword_serp_promoted_pins` rows via PK-ordered batches, resets
 * `folder_summary_stats`, and performs non-blocking `TRUNCATE` or post-commit `VACUUM (ANALYZE)`.
 */
export async function reclaimWorkspacePromotedAds(sql, workspaceId, options = {}) {
  const numericWid = parseStrictPositiveInt(workspaceId);
  if (!numericWid) {
    throw Object.assign(new RangeError('Invalid workspaceId for promoted ads reclamation.'), { status: 400, statusCode: 400, code: 'BAD_REQUEST' });
  }

  const batchSize = Math.max(1, Math.min(100_000, Math.trunc(Number(options.batchSize) || DEFAULT_BATCH_SIZE)));
  const maxBatches = Math.max(1, Math.min(1_000, Math.trunc(Number(options.maxBatches) || DEFAULT_MAX_BATCHES)));
  const timeBudgetMs = Math.max(100, Math.min(300_000, Math.trunc(Number(options.timeBudgetMs) || DEFAULT_TIME_BUDGET_MS)));
  const vacuumWaitMs = Math.max(50, Math.min(60_000, Math.trunc(Number(options.vacuumWaitMs) || DEFAULT_VACUUM_WAIT_MS)));

  let deletedCount = 0;
  let batches = 0;
  let budgetExhausted = false;
  const deadlineMs = Date.now() + timeBudgetMs;

  while (batches < maxBatches) {
    if (Date.now() >= deadlineMs) {
      budgetExhausted = true;
      break;
    }
    const delRows = await sql`
      WITH deleted AS (
        DELETE FROM keyword_serp_promoted_pins target
        USING (
          SELECT workspace_id, keyword_id, ad_identity_key
          FROM keyword_serp_promoted_pins
          WHERE workspace_id = ${numericWid}
          ORDER BY keyword_id ASC, ad_identity_key ASC
          LIMIT ${batchSize}
        ) doomed
        WHERE target.workspace_id = doomed.workspace_id
          AND target.keyword_id = doomed.keyword_id
          AND target.ad_identity_key = doomed.ad_identity_key
        RETURNING 1
      )
      SELECT COUNT(*)::int AS deleted_count FROM deleted;
    `;
    const chunkDeleted = parseDeletedBatchCount(delRows);
    deletedCount += chunkDeleted;
    batches += 1;
    if (chunkDeleted < batchSize) break;
    if (batches >= maxBatches) budgetExhausted = true;
  }

  if (budgetExhausted) {
    await sql`
      UPDATE folder_summary_stats
      SET dirty_version = dirty_version + 1,
          refreshed_at = NOW()
      WHERE workspace_id = ${numericWid};
    `;
    return { deletedCount, batches, budgetExhausted: true, folderStatsReset: 0, reclamation_mode: 'skipped', vacuum_status: 'skipped' };
  }

  const fssRows = await sql`
    UPDATE folder_summary_stats
    SET promoted_ads_count = 0,
        dirty_version = dirty_version + 1,
        refreshed_at = NOW()
    WHERE workspace_id = ${numericWid}
    RETURNING folder_id;
  `;
  const folderStatsReset = Array.isArray(fssRows) ? fssRows.length : 0;

  if (deletedCount === 0) {
    return { deletedCount: 0, batches, budgetExhausted: false, folderStatsReset, reclamation_mode: 'skipped', vacuum_status: 'skipped' };
  }

  let txOutcome;
  try {
    txOutcome = await runInTx(sql.noRetry || sql, async (tx) => {
      await tx`SET LOCAL lock_timeout = '150ms';`;
      await tx`LOCK TABLE public.keyword_serp_promoted_pins IN ACCESS EXCLUSIVE MODE NOWAIT;`;
      const chkRows = await tx`SELECT EXISTS (SELECT 1 FROM public.keyword_serp_promoted_pins LIMIT 1) AS has_rows;`;
      const chk = Array.isArray(chkRows) ? chkRows[0] : null;
      if (chk && chk.has_rows === false) {
        await tx`TRUNCATE TABLE public.keyword_serp_promoted_pins;`;
        return 'truncated';
      }
      return 'shared';
    });
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    const code = String(err?.code || err?.sqlState || '').trim().toUpperCase();
    if (code === '55P03') txOutcome = 'busy';
    else throw err;
  }

  if (txOutcome === 'truncated') {
    return { deletedCount, batches, budgetExhausted: false, folderStatsReset, reclamation_mode: 'truncated', vacuum_status: 'completed' };
  }

  const vacuumStatus = await runBoundedPostCommitVacuum(sql, vacuumWaitMs, { skipTruncate: txOutcome === 'busy' });
  return {
    deletedCount,
    batches,
    budgetExhausted: false,
    folderStatsReset,
    reclamation_mode: txOutcome === 'busy' ? 'vacuumed_busy' : 'vacuumed_shared',
    vacuum_status: vacuumStatus
  };
}
