/**
 * src/modules/keywords/serp-dossier-kpi-sql.mjs
 *
 * Layer-3 Shared Scope Predicate Builder & Server-Paginated KPI Aggregation Leaf
 * extracted from `serp-dossier-list.mjs` (`<= 120 NL`, 0 SCCs).
 * Computes true workspace/campaign `total_monitored_pins`, `total_active_pins`, and
 * `total_displaced_pins` across ALL keywords matching the active filter scope (`KW-7`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';

/**
 * Builds the shared workspace/folder/search/status SQL predicate fragments used by both
 * `listKeywords` and `queryKeywordsScopePinKpis` so counts and rows never drift.
 */
export function buildKeywordsScopeSqlParts(sql, {
  effectiveWid = null,
  hasWs = false,
  folderId = null,
  pattern = null,
  statusFilter = 'ALL'
} = {}) {
  const fId = folderId !== null && folderId !== undefined ? Number(folderId) : null;
  const pagedWhereWsSql = hasWs
    ? sql`AND (
        EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_ws
          JOIN keyword_folders kf_ws ON kf_ws.id = kfi_ws.folder_id
          WHERE kfi_ws.keyword_id = tk.id AND kfi_ws.workspace_id = ${effectiveWid}
            AND kf_ws.workspace_id = ${effectiveWid} AND (${fId}::int IS NULL OR kfi_ws.folder_id = ${fId}::int)
        )
        OR (${fId}::int IS NULL AND EXISTS (
          SELECT 1 FROM workspace_keywords wk_ws
          WHERE wk_ws.keyword_id = tk.id AND wk_ws.workspace_id = ${effectiveWid}
        ))
      )`
    : sql``;
  const folderSearchWsSql = hasWs ? sql`AND kfi_s.workspace_id = ${effectiveWid} AND kf_s.workspace_id = ${effectiveWid}` : sql``;
  const countActiveSql = hasWs
    ? sql`COUNT(*) FILTER (WHERE ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))::int`
    : sql`COUNT(DISTINCT ksp.pin_id) FILTER (WHERE ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))::int`;
  const countDispSql = hasWs
    ? sql`COUNT(*) FILTER (WHERE ksp.is_displaced = TRUE)::int`
    : sql`COUNT(DISTINCT ksp.pin_id) FILTER (WHERE ksp.is_displaced = TRUE)::int`;
  const kspWsFilterSql = hasWs ? sql`ksp.workspace_id = ${effectiveWid} AND ` : sql``;
  const kipWsMatchSql = hasWs ? sql`kip.workspace_id = ${effectiveWid}` : sql`kip.workspace_id = ksp.workspace_id`;
  const folderMapWsSql = hasWs ? sql`AND kfi.workspace_id = ${effectiveWid} AND f.workspace_id = ${effectiveWid}` : sql``;
  const cfgWsSql = hasWs ? sql`AND kfi_q.workspace_id = ${effectiveWid} AND kf_q.workspace_id = ${effectiveWid}` : sql``;
  const wkFilterJoinSql = hasWs ? sql`LEFT JOIN workspace_keywords wk_f ON wk_f.workspace_id = ${effectiveWid} AND wk_f.keyword_id = tk.id` : sql``;
  const effActiveExprSql = hasWs ? sql`COALESCE(cfg_f.is_active, wk_f.is_active, TRUE)` : sql`COALESCE(cfg_f.is_active, TRUE)`;
  const statusCondSql = statusFilter === 'ACTIVE'
    ? sql`fk.eff_is_active = TRUE`
    : (statusFilter === 'PAUSED' ? sql`fk.eff_is_active = FALSE` : sql`TRUE`);
  const kwSearchWhereSql = sql`WHERE (${pattern}::text IS NULL OR LOWER(tk.keyword) LIKE ${pattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_s JOIN keyword_folders kf_s ON kf_s.id = kfi_s.folder_id WHERE kfi_s.keyword_id = tk.id ${folderSearchWsSql} AND LOWER(kf_s.name) LIKE ${pattern} ESCAPE '\\')) ${pagedWhereWsSql}`;

  return {
    countActiveSql, countDispSql, kspWsFilterSql, kipWsMatchSql,
    folderMapWsSql, cfgWsSql, wkFilterJoinSql, effActiveExprSql,
    statusCondSql, kwSearchWhereSql
  };
}

export function buildKeywordsOrderSql(sql, sortMode) {
  const orderInnerSql = sortMode === 'name'
    ? sql`LOWER(sf.keyword) ASC, sf.id ASC`
    : (sortMode === 'created_asc'
      ? sql`sf.created_at ASC, sf.id ASC`
      : (sortMode === 'crawled'
        ? sql`sf.eff_last_crawled_at DESC NULLS LAST, sf.created_at DESC, sf.id DESC`
        : (sortMode === 'total_pins'
          ? sql`(COALESCE(kc.active_cnt, 0) + COALESCE(kc.displaced_cnt, 0)) DESC, sf.created_at DESC, sf.id DESC`
          : sql`sf.created_at DESC, sf.id DESC`)));
  const orderOuterSql = sortMode === 'name'
    ? sql`LOWER(pk.keyword) ASC, pk.id ASC`
    : (sortMode === 'created_asc'
      ? sql`pk.created_at ASC, pk.id ASC`
      : (sortMode === 'crawled'
        ? sql`pk.eff_last_crawled_at DESC NULLS LAST, pk.created_at DESC, pk.id DESC`
        : (sortMode === 'total_pins'
          ? sql`(COALESCE(pk.active_cnt, 0) + COALESCE(pk.displaced_cnt, 0)) DESC, pk.created_at DESC, pk.id DESC`
          : sql`pk.created_at DESC, pk.id DESC`)));
  return { orderInnerSql, orderOuterSql };
}

/**
 * Set-based Index-Only Scan per-keyword SERP pin count CTEs (`idx_ksp_ws_kw_displaced`)
 * minus tiny `keyword_ignored_pins`, replacing the 15k-keyword correlated `kcLateralSql` scan
 * when `sort=total_pins`.
 */
export function buildKeywordsSetBasedPinCountsCtesSql(sql, { effectiveWid = null, hasWs = false } = {}) {
  if (hasWs) {
    return sql`kw_raw_counts AS (
        SELECT
          ksp.keyword_id,
          COUNT(*) FILTER (WHERE ksp.is_displaced = FALSE)::int AS active_cnt,
          COUNT(*) FILTER (WHERE ksp.is_displaced = TRUE)::int AS displaced_cnt
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${effectiveWid}
          AND ksp.keyword_id IN (SELECT id FROM filtered_sf)
        GROUP BY ksp.keyword_id
      ),
      kw_ignored_counts AS (
        SELECT
          kip.keyword_id,
          COUNT(*) FILTER (WHERE ksp.is_displaced = FALSE)::int AS ign_active,
          COUNT(*) FILTER (WHERE ksp.is_displaced = TRUE)::int AS ign_disp
        FROM keyword_ignored_pins kip
        JOIN keyword_serp_positions ksp
          ON ksp.workspace_id = kip.workspace_id
         AND ksp.keyword_id = kip.keyword_id
         AND ksp.pin_id = kip.pin_id
        WHERE kip.workspace_id = ${effectiveWid}
          AND kip.keyword_id IN (SELECT id FROM filtered_sf)
        GROUP BY kip.keyword_id
      ),
      kw_pin_counts AS (
        SELECT
          rc.keyword_id,
          GREATEST(0, rc.active_cnt - COALESCE(ic.ign_active, 0))::int AS active_cnt,
          GREATEST(0, rc.displaced_cnt - COALESCE(ic.ign_disp, 0))::int AS displaced_cnt
        FROM kw_raw_counts rc
        LEFT JOIN kw_ignored_counts ic ON ic.keyword_id = rc.keyword_id
      ),`;
  }
  return sql`kw_pin_counts AS (
      SELECT
        ksp.keyword_id,
        COUNT(DISTINCT ksp.pin_id) FILTER (WHERE ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1))::int AS active_cnt,
        COUNT(DISTINCT ksp.pin_id) FILTER (WHERE ksp.is_displaced = TRUE)::int AS displaced_cnt
      FROM keyword_serp_positions ksp
      WHERE ksp.keyword_id IN (SELECT id FROM filtered_sf)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ),`;
}

/**
 * Queries true aggregate SERP pin counts (`total_monitored_pins`, `total_active_pins`,
 * `total_displaced_pins`) across the entire filtered keyword scope.
 */
export async function queryKeywordsScopePinKpis(sql, scopeArgs = {}, prebuiltParts = null) {
  const parts = prebuiltParts || buildKeywordsScopeSqlParts(sql, scopeArgs);
  const { hasWs, effectiveWid = null } = scopeArgs;
  try {
    const rows = hasWs
      ? await sql`
          WITH scoped_keywords AS MATERIALIZED (
            SELECT fk.id
            FROM (
              SELECT tk.id, ${parts.effActiveExprSql} AS eff_is_active
              FROM tracked_keywords tk
              ${parts.wkFilterJoinSql}
              LEFT JOIN LATERAL (
                SELECT BOOL_OR(kfi_q.is_active) AS is_active
                FROM keyword_folder_items kfi_q
                JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
                WHERE kfi_q.keyword_id = tk.id ${parts.cfgWsSql}
              ) cfg_f ON TRUE
              ${parts.kwSearchWhereSql}
            ) fk
            WHERE ${parts.statusCondSql}
          ),
          raw_totals AS (
            SELECT
              COUNT(*) FILTER (WHERE ksp.is_displaced = FALSE)::int AS active_cnt,
              COUNT(*) FILTER (WHERE ksp.is_displaced = TRUE)::int AS displaced_cnt
            FROM keyword_serp_positions ksp
            JOIN scoped_keywords sk ON sk.id = ksp.keyword_id
            WHERE ksp.workspace_id = ${effectiveWid}
          ),
          ignored_totals AS (
            SELECT
              COUNT(*) FILTER (WHERE ksp.is_displaced = FALSE)::int AS ign_active,
              COUNT(*) FILTER (WHERE ksp.is_displaced = TRUE)::int AS ign_disp
            FROM keyword_ignored_pins kip
            JOIN scoped_keywords sk ON sk.id = kip.keyword_id
            JOIN keyword_serp_positions ksp
              ON ksp.workspace_id = kip.workspace_id
             AND ksp.keyword_id = kip.keyword_id
             AND ksp.pin_id = kip.pin_id
            WHERE kip.workspace_id = ${effectiveWid}
          )
          SELECT
            GREATEST(0, COALESCE(rt.active_cnt, 0) - COALESCE(it.ign_active, 0))::int AS total_active_pins,
            GREATEST(0, COALESCE(rt.displaced_cnt, 0) - COALESCE(it.ign_disp, 0))::int AS total_displaced_pins
          FROM raw_totals rt
          CROSS JOIN ignored_totals it;
        `
      : await sql`
          WITH scoped_keywords AS (
            SELECT fk.id
            FROM (
              SELECT tk.id, ${parts.effActiveExprSql} AS eff_is_active
              FROM tracked_keywords tk
              ${parts.wkFilterJoinSql}
              LEFT JOIN LATERAL (
                SELECT BOOL_OR(kfi_q.is_active) AS is_active
                FROM keyword_folder_items kfi_q
                JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
                WHERE kfi_q.keyword_id = tk.id ${parts.cfgWsSql}
              ) cfg_f ON TRUE
              ${parts.kwSearchWhereSql}
            ) fk
            WHERE ${parts.statusCondSql}
          )
          SELECT
            COALESCE(COUNT(DISTINCT (ksp.keyword_id, ksp.pin_id)) FILTER (WHERE ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)), 0)::int AS total_active_pins,
            COALESCE(COUNT(DISTINCT (ksp.keyword_id, ksp.pin_id)) FILTER (WHERE ksp.is_displaced = TRUE), 0)::int AS total_displaced_pins
          FROM keyword_serp_positions ksp
          JOIN scoped_keywords sk ON sk.id = ksp.keyword_id
          WHERE NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          );
        `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || (row.total_active_pins == null && row.total_displaced_pins == null)) return null;
    const totalActive = Math.max(0, Number(row.total_active_pins || 0));
    const totalDisplaced = Math.max(0, Number(row.total_displaced_pins || 0));
    return {
      total_active_pins: totalActive,
      total_displaced_pins: totalDisplaced,
      total_monitored_pins: totalActive + totalDisplaced
    };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}
