/**
 * src/modules/keywords/serp-dossier-kpi-sql.mjs
 *
 * Layer-3 Shared Set-Based Scope CTE Builder & Cached Server-Paginated KPI Aggregation Leaf
 * extracted from `serp-dossier-list.mjs` (0 SCCs).
 * Eliminates correlated `LEFT JOIN LATERAL` on `keyword_folder_items` across all 3 queries
 * (main `listKeywords`, empty-page `off > 0` fallback COUNT, and `queryKeywordsScopePinKpis`)
 * and caches workspace/folder scope pin KPIs in `keywordsScopeKpisCache` (`KW-7`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { keywordsScopeKpisCache } from '../../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';

const normalizeFolderId = (folderId) => (
  folderId !== null && folderId !== undefined && folderId !== '' && !Number.isNaN(Number(folderId))
    ? Number(folderId)
    : null
);

/**
 * Builds the shared workspace/folder/search/status SQL predicate fragments used by
 * `listKeywords`, empty-page fallback COUNT, and `queryKeywordsScopePinKpis` so counts and rows never drift.
 */
export function buildKeywordsScopeSqlParts(sql, {
  effectiveWid = null,
  hasWs = false,
  folderId = null,
  pattern = null,
  statusFilter = 'ALL'
} = {}) {
  const fId = normalizeFolderId(folderId);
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
  const effActiveExprSql = hasWs ? sql`COALESCE(cfg_f.is_active, wk_f.is_active, TRUE)` : sql`COALESCE(cfg_f.is_active, TRUE)`;
  const statusCondSql = statusFilter === 'ACTIVE'
    ? sql`fk.eff_is_active = TRUE`
    : (statusFilter === 'PAUSED' ? sql`fk.eff_is_active = FALSE` : sql`TRUE`);
  const kwSearchWhereSql = pattern !== null && pattern !== undefined
    ? sql`WHERE (LOWER(tk.keyword) LIKE ${pattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_s JOIN keyword_folders kf_s ON kf_s.id = kfi_s.folder_id WHERE kfi_s.keyword_id = tk.id ${folderSearchWsSql} AND LOWER(kf_s.name) LIKE ${pattern} ESCAPE '\\'))`
    : sql``;

  return {
    fId, countActiveSql, countDispSql, kspWsFilterSql, kipWsMatchSql,
    folderMapWsSql, effActiveExprSql, statusCondSql, kwSearchWhereSql
  };
}

/**
 * Shared set-based CTE builder emitting `scoped_kw_candidates` (pre-`statusCondSql`) without
 * `LEFT JOIN LATERAL` on `keyword_folder_items`.
 * - Folder-scoped (`hasWs && fId !== null`): drives `candidate_kw_ids` from `keyword_folder_items`
 *   `(workspace_id, folder_id)` (uses `UNIQUE(folder_id, keyword_id)` / `idx_kfi_ws_folder_kw`),
 *   then aggregates `kw_folder_cfg` across ALL folders in `workspace_id` for those candidates so
 *   multi-folder `MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n))` and `BOOL_OR(kfi_q.is_active)` stay exact.
 * - Workspace-wide (`hasWs && fId === null`): aggregates `kw_folder_cfg` once for `workspace_id`
 *   and `UNION`s with `workspace_keywords` for ungrouped keywords.
 */
export function buildKeywordsFilteredScopeCteSql(
  sql,
  scopeArgs = {},
  prebuiltParts = null,
  { includeKeywordCols = false } = {}
) {
  const parts = prebuiltParts || buildKeywordsScopeSqlParts(sql, scopeArgs);
  const { effectiveWid = null, hasWs = false } = scopeArgs;
  const fId = parts.fId !== undefined ? parts.fId : normalizeFolderId(scopeArgs.folderId);
  const effLastCrawledSql = hasWs
    ? sql`wk_f.last_crawled_at`
    : sql`(SELECT MAX(wk_l.last_crawled_at) FROM workspace_keywords wk_l WHERE wk_l.keyword_id = tk.id)`;
  const selectColsSql = includeKeywordCols
    ? sql`tk.id, tk.keyword, tk.category, tk.interest_id, tk.search_volume, tk.seo_breadcrumbs, tk.taxonomy_checked_at,
          tk.metadata AS tk_metadata, tk.created_at, tk.updated_at AS tk_updated_at, tk.canonical_keyword,
          cfg_f.top_n AS cfg_top_n,
          ${parts.effActiveExprSql} AS eff_is_active,
          ${effLastCrawledSql} AS eff_last_crawled_at,
          SUM(CASE WHEN ${parts.effActiveExprSql} = TRUE THEN 1 ELSE 0 END) OVER()::int AS _active_count,
          SUM(CASE WHEN ${parts.effActiveExprSql} = FALSE THEN 1 ELSE 0 END) OVER()::int AS _paused_count`
    : sql`tk.id, ${parts.effActiveExprSql} AS eff_is_active`;

  if (hasWs && fId !== null) {
    return sql`
      candidate_kw_ids AS (
        SELECT kfi_ws.keyword_id
        FROM keyword_folder_items kfi_ws
        JOIN keyword_folders kf_ws
          ON kf_ws.id = kfi_ws.folder_id
         AND kf_ws.workspace_id = ${effectiveWid}
        WHERE kfi_ws.workspace_id = ${effectiveWid}
          AND kfi_ws.folder_id = ${fId}::int
      ),
      kw_folder_cfg AS (
        SELECT
          kfi_q.keyword_id,
          MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n,
          BOOL_OR(kfi_q.is_active) AS is_active
        FROM keyword_folder_items kfi_q
        JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
        WHERE kfi_q.workspace_id = ${effectiveWid}
          AND kf_q.workspace_id = ${effectiveWid}
          AND kfi_q.keyword_id IN (SELECT keyword_id FROM candidate_kw_ids)
        GROUP BY kfi_q.keyword_id
      ),
      scoped_kw_candidates AS (
        SELECT ${selectColsSql}
        FROM tracked_keywords tk
        JOIN candidate_kw_ids cki ON cki.keyword_id = tk.id
        LEFT JOIN workspace_keywords wk_f ON wk_f.workspace_id = ${effectiveWid} AND wk_f.keyword_id = tk.id
        LEFT JOIN kw_folder_cfg cfg_f ON cfg_f.keyword_id = tk.id
        ${parts.kwSearchWhereSql}
      )`;
  }

  if (hasWs) {
    return sql`
      kw_folder_cfg AS (
        SELECT
          kfi_q.keyword_id,
          MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n,
          BOOL_OR(kfi_q.is_active) AS is_active
        FROM keyword_folder_items kfi_q
        JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
        WHERE kfi_q.workspace_id = ${effectiveWid}
          AND kf_q.workspace_id = ${effectiveWid}
        GROUP BY kfi_q.keyword_id
      ),
      candidate_kw_ids AS (
        SELECT keyword_id FROM kw_folder_cfg
        UNION
        SELECT wk_ws.keyword_id
        FROM workspace_keywords wk_ws
        WHERE wk_ws.workspace_id = ${effectiveWid}
      ),
      scoped_kw_candidates AS (
        SELECT ${selectColsSql}
        FROM tracked_keywords tk
        JOIN candidate_kw_ids cki ON cki.keyword_id = tk.id
        LEFT JOIN workspace_keywords wk_f ON wk_f.workspace_id = ${effectiveWid} AND wk_f.keyword_id = tk.id
        LEFT JOIN kw_folder_cfg cfg_f ON cfg_f.keyword_id = tk.id
        ${parts.kwSearchWhereSql}
      )`;
  }

  return sql`
    kw_folder_cfg AS (
      SELECT
        kfi_q.keyword_id,
        MAX(COALESCE(kfi_q.serp_top_n, kf_q.serp_top_n)) AS top_n,
        BOOL_OR(kfi_q.is_active) AS is_active
      FROM keyword_folder_items kfi_q
      JOIN keyword_folders kf_q ON kf_q.id = kfi_q.folder_id
      GROUP BY kfi_q.keyword_id
    ),
    scoped_kw_candidates AS (
      SELECT ${selectColsSql}
      FROM tracked_keywords tk
      LEFT JOIN kw_folder_cfg cfg_f ON cfg_f.keyword_id = tk.id
      ${parts.kwSearchWhereSql}
    )`;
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

async function queryKeywordsScopePinKpis(sql, scopeArgs = {}, prebuiltParts = null) {
  const parts = prebuiltParts || buildKeywordsScopeSqlParts(sql, scopeArgs);
  const { hasWs, effectiveWid = null } = scopeArgs;
  const scopeCteSql = buildKeywordsFilteredScopeCteSql(sql, scopeArgs, parts);
  try {
    const rows = hasWs
      ? await sql`
          WITH ${scopeCteSql},
          scoped_keywords AS MATERIALIZED (
            SELECT fk.id
            FROM scoped_kw_candidates fk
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
          WITH ${scopeCteSql},
          scoped_keywords AS (
            SELECT fk.id
            FROM scoped_kw_candidates fk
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

function buildKeywordsScopeKpisCacheKey(sql, {
  effectiveWid = null,
  hasWs = false,
  folderId = null,
  pattern = null,
  statusFilter = 'ALL'
} = {}) {
  if (!hasWs || effectiveWid === null || effectiveWid === undefined) return null;
  const wid = Number(effectiveWid);
  if (!Number.isSafeInteger(wid) || wid <= 0) return null;
  const fId = normalizeFolderId(folderId);
  const status = String(statusFilter || 'ALL').trim().toUpperCase();
  const q = encodeURIComponent(pattern || '');
  const sqlTag = getSqlInstanceTag(sql);
  return fId !== null
    ? `ws:${wid}:folder:${fId}:keywords:scope-kpis:s=${status}:q=${q}:sql=${sqlTag}`
    : `ws:${wid}:keywords:scope-kpis:s=${status}:q=${q}:sql=${sqlTag}`;
}

/**
 * Returns cached (`keywordsScopeKpisCache`, 60s TTL) aggregate SERP pin counts across the
 * filtered workspace/folder keyword scope. Bypasses cache when `!hasWs` or `bypassCache: true`.
 */
export async function getCachedKeywordsScopePinKpis(
  sql,
  scopeArgs = {},
  scopeParts = null,
  { bypassCache = false } = {}
) {
  const parts = scopeParts || buildKeywordsScopeSqlParts(sql, scopeArgs);
  const cacheKey = buildKeywordsScopeKpisCacheKey(sql, scopeArgs);
  if (!cacheKey) return await queryKeywordsScopePinKpis(sql, scopeArgs, parts);
  return await keywordsScopeKpisCache.getOrFetch(
    cacheKey,
    () => queryKeywordsScopePinKpis(sql, scopeArgs, parts),
    { workspaceId: Number(scopeArgs.effectiveWid), forceRefresh: Boolean(bypassCache) }
  );
}
