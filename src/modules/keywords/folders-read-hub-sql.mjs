/**
 * src/modules/keywords/folders-read-hub-sql.mjs
 *
 * Extracted `/campaigns` Hub Query Validator & Fast `folder_summary_stats` Snapshot Reader
 * (`< 160 NL`, 0 SCCs) supporting `[10, 25, 50]` pagination (`limit` default `50`),
 * wildcard-escaped `?q=` search, and global sorting across all workspace campaigns.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { escapeSqlWildcards } from '../../utils.mjs';

const VALID_HUB_SORT_FIELDS = Object.freeze([
  'unique_pins_count',
  'domain_count',
  'taxonomy_terms_count',
  'keyword_count',
  'name',
  'updated_at'
]);

const HUB_SORT_ALIASES = Object.freeze({
  unique_pins_count: 'unique_pins_count',
  pins: 'unique_pins_count',
  pin_count: 'unique_pins_count',
  total_unique_pins: 'unique_pins_count',
  domain_count: 'domain_count',
  domains: 'domain_count',
  taxonomy_terms_count: 'taxonomy_terms_count',
  taxonomy: 'taxonomy_terms_count',
  keyword_count: 'keyword_count',
  keywords: 'keyword_count',
  name: 'name',
  updated_at: 'updated_at',
  updated: 'updated_at',
  recent: 'updated_at'
});

const DEFAULT_HUB_LIMIT = 50;
const MAX_HUB_LIMIT = 50;

export function parseFoldersHubQueryOptions({
  q = '',
  search = '',
  sort = '',
  sortDir = '',
  sort_dir = '',
  dir = '',
  limit = null,
  page = null,
  offset = null
} = {}) {
  const cleanQ = String(q || search || '').trim();
  const rawSort = String(sort || '').trim().toLowerCase();
  const resolvedSort = rawSort ? (HUB_SORT_ALIASES[rawSort] || null) : 'updated_at';
  if (!resolvedSort) {
    throw createHttpError(400, `Invalid sort "${String(sort)}". Allowed values: ${VALID_HUB_SORT_FIELDS.join(', ')}.`, {
      code: 'BAD_REQUEST'
    });
  }

  const rawDir = String(sortDir || sort_dir || dir || '').trim().toLowerCase();
  let resolvedDir;
  if (!rawDir) {
    resolvedDir = resolvedSort === 'name' ? 'asc' : 'desc';
  } else if (rawDir === 'asc' || rawDir === 'desc') {
    resolvedDir = rawDir;
  } else {
    throw createHttpError(400, `Invalid sort_dir "${rawDir}". Allowed values: asc, desc.`, {
      code: 'BAD_REQUEST'
    });
  }

  const hasLimit = limit !== null && limit !== undefined && String(limit).trim() !== '';
  const parsedLim = hasLimit ? Number.parseInt(String(limit), 10) : NaN;
  const safeLimit = Number.isInteger(parsedLim) && parsedLim >= 1
    ? Math.min(MAX_HUB_LIMIT, parsedLim)
    : DEFAULT_HUB_LIMIT;

  const parsedPage = page !== null && page !== undefined && String(page).trim() !== ''
    ? Number.parseInt(String(page), 10)
    : NaN;
  const safePage = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  const hasOffset = offset !== null && offset !== undefined && String(offset).trim() !== '';
  const parsedOffset = hasOffset ? Number.parseInt(String(offset), 10) : NaN;
  const safeOffset = Number.isInteger(parsedOffset) && parsedOffset >= 0
    ? parsedOffset
    : (safePage - 1) * safeLimit;
  const effectivePage = hasOffset ? (Math.floor(safeOffset / safeLimit) + 1) : safePage;

  return {
    q: cleanQ,
    sort: resolvedSort,
    sortDir: resolvedDir,
    limit: safeLimit,
    offset: safeOffset,
    page: effectivePage
  };
}

function buildHubOrderBySql(sql, sort, sortDir) {
  const isAsc = sortDir === 'asc';
  if (sort === 'unique_pins_count') {
    return isAsc
      ? sql`wf.unique_pins_count ASC, wf.updated_at DESC, wf.id ASC`
      : sql`wf.unique_pins_count DESC, wf.updated_at DESC, wf.id ASC`;
  }
  if (sort === 'domain_count') {
    return isAsc
      ? sql`wf.domain_count ASC, wf.unique_pins_count DESC, wf.id ASC`
      : sql`wf.domain_count DESC, wf.unique_pins_count DESC, wf.id ASC`;
  }
  if (sort === 'taxonomy_terms_count') {
    return isAsc
      ? sql`wf.taxonomy_terms_count ASC, wf.unique_pins_count DESC, wf.id ASC`
      : sql`wf.taxonomy_terms_count DESC, wf.unique_pins_count DESC, wf.id ASC`;
  }
  if (sort === 'keyword_count') {
    return isAsc
      ? sql`wf.keyword_count ASC, wf.unique_pins_count DESC, wf.id ASC`
      : sql`wf.keyword_count DESC, wf.unique_pins_count DESC, wf.id ASC`;
  }
  if (sort === 'name') {
    return isAsc
      ? sql`LOWER(wf.name) ASC, wf.id ASC`
      : sql`LOWER(wf.name) DESC, wf.id DESC`;
  }
  return isAsc
    ? sql`wf.updated_at ASC, wf.created_at ASC, wf.id ASC`
    : sql`wf.updated_at DESC, wf.created_at DESC, wf.id DESC`;
}

function buildHubSearchWhereSql(sql, wid, q) {
  if (!q) return sql`TRUE`;
  const pattern = `%${escapeSqlWildcards(q.toLowerCase())}%`;
  return sql`(
    LOWER(wf.name) LIKE ${pattern} ESCAPE '\\'
    OR LOWER(COALESCE(wf.description, '')) LIKE ${pattern} ESCAPE '\\'
    OR EXISTS (
      SELECT 1 FROM keyword_folder_items kfi_q
      JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
      WHERE kfi_q.folder_id = wf.id
        AND kfi_q.workspace_id = ${wid}
        AND LOWER(tk_q.keyword) LIKE ${pattern} ESCAPE '\\'
    )
  )`;
}

/**
 * Single-query `< 2 ms` materialized `/campaigns` Hub reader against `folder_summary_stats`
 * returning globally sorted, paginated rows alongside exact workspace dirty IDs and total counts.
 */
export async function queryFoldersHubSnapshot(sql, {
  projectId = 'default',
  wid,
  q = '',
  sort = 'updated_at',
  sortDir = 'desc',
  limit = DEFAULT_HUB_LIMIT,
  offset = 0
}) {
  const searchWhereSql = buildHubSearchWhereSql(sql, wid, q);
  const orderBySql = buildHubOrderBySql(sql, sort, sortDir);

  const rows = await sql`
    WITH ws_folders AS (
      SELECT
        f.id, f.name, f.description, f.color, f.icon, f.project_id, f.workspace_id, f.source_cluster_id,
        f.serp_top_n, ws.taxonomy_refresh_days AS ws_taxonomy_refresh_days, ws.taxonomy_scope_include_related AS ws_taxonomy_scope_include_related,
        COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
        COALESCE(f.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
        COALESCE(f.newborn_crawl_enabled, TRUE) AS newborn_crawl_enabled, f.newborn_cadence_days,
        COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
        f.newborn_last_hunted_at, f.newborn_next_hunt_at, f.auto_track_serp_creators,
        COALESCE(f.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
        f.pin_graph_rules, f.metadata, f.created_at, f.updated_at,
        COALESCE(fss.keyword_count, 0)::int AS keyword_count,
        COALESCE(fss.creator_count, 0)::int AS creator_count,
        COALESCE(fss.pinned_domain_count, 0)::int AS pinned_domain_count,
        COALESCE(fss.unique_pins_count, 0)::int AS unique_pins_count,
        COALESCE(fss.unique_pins_count, 0)::int AS pin_count,
        COALESCE(fss.unique_pins_count, 0)::int AS total_unique_pins,
        COALESCE(fss.active_pins_count, 0)::int AS active_pins_count,
        COALESCE(fss.vault_pins_count, 0)::int AS vault_pins_count,
        COALESCE(fss.newborn_inbox_count, 0)::int AS newborn_inbox_count,
        COALESCE(fss.domain_count, 0)::int AS domain_count,
        COALESCE(fss.discovered_creator_count, 0)::int AS discovered_creator_count,
        COALESCE(fss.taxonomy_terms_count, 0)::int AS taxonomy_terms_count,
        COALESCE(fss.promoted_ads_count, 0)::int AS promoted_ads_count,
        COALESCE(fss.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count,
        COALESCE(fss.keywords_preview, '[]'::jsonb) AS keywords_preview,
        (fss.folder_id IS NULL OR fss.synced_version < fss.dirty_version) AS _fss_dirty
      FROM keyword_folders f
      LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
      LEFT JOIN folder_summary_stats fss
        ON fss.workspace_id = f.workspace_id AND fss.folder_id = f.id
      WHERE f.project_id = ${projectId}
        AND f.workspace_id = ${wid}
    ),
    dirty_agg AS (
      SELECT
        COALESCE(ARRAY_AGG(wf.id ORDER BY wf.id ASC) FILTER (WHERE wf._fss_dirty), ARRAY[]::int[]) AS _dirty_folder_ids,
        COUNT(*) FILTER (WHERE wf._fss_dirty)::int AS _dirty_count,
        COUNT(*)::int AS _ws_total_folders,
        COALESCE(SUM(wf.keyword_count), 0)::int AS _ws_total_keywords
      FROM ws_folders wf
    )
    SELECT
      wf.*,
      COUNT(*) OVER()::int AS _total_count,
      da._dirty_folder_ids,
      da._dirty_count,
      da._ws_total_folders,
      da._ws_total_keywords
    FROM ws_folders wf
    CROSS JOIN dirty_agg da
    WHERE ${searchWhereSql}
    ORDER BY ${orderBySql}
    LIMIT ${limit} OFFSET ${offset};
  `;

  const rawRows = Array.isArray(rows) ? rows : [];
  if (rawRows.length > 0) {
    const first = rawRows[0];
    const dirtyIds = Array.isArray(first._dirty_folder_ids)
      ? first._dirty_folder_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const total = first._total_count != null ? Math.max(rawRows.length, Number(first._total_count || 0)) : rawRows.length;
    const wsTotalKeywords = first._ws_total_keywords != null ? Number(first._ws_total_keywords || 0) : null;
    return { rows: rawRows, total, dirtyIds, wsTotalKeywords };
  }

  if (!q && offset === 0) {
    return { rows: [], total: 0, dirtyIds: [], wsTotalKeywords: 0 };
  }

  const metaRows = await sql`
    WITH ws_folders AS (
      SELECT
        f.id, f.name, f.description,
        COALESCE(fss.keyword_count, 0)::int AS keyword_count,
        (fss.folder_id IS NULL OR fss.synced_version < fss.dirty_version) AS _fss_dirty
      FROM keyword_folders f
      LEFT JOIN folder_summary_stats fss
        ON fss.workspace_id = f.workspace_id AND fss.folder_id = f.id
      WHERE f.project_id = ${projectId}
        AND f.workspace_id = ${wid}
    )
    SELECT
      COUNT(*) FILTER (WHERE ${searchWhereSql})::int AS _total_count,
      COALESCE(ARRAY_AGG(wf.id ORDER BY wf.id ASC) FILTER (WHERE wf._fss_dirty), ARRAY[]::int[]) AS _dirty_folder_ids,
      COALESCE(SUM(wf.keyword_count), 0)::int AS _ws_total_keywords
    FROM ws_folders wf;
  `;
  const m = Array.isArray(metaRows) ? metaRows[0] : null;
  const dirtyIds = Array.isArray(m?._dirty_folder_ids)
    ? m._dirty_folder_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  return {
    rows: [],
    total: Number(m?._total_count || 0),
    dirtyIds,
    wsTotalKeywords: m?._ws_total_keywords != null ? Number(m._ws_total_keywords || 0) : 0
  };
}

/**
 * Single-folder `< 1 ms` read-only PK snapshot against `folder_summary_stats`
 * (`GET /api/folders/:id` <-> `/campaigns` Hub 100% parity without sync writes or JSONB unnests).
 */
export async function querySingleFolderSummarySnapshot(sql, { fid, wid }) {
  const rows = await sql`
    SELECT
      f.id, f.name, f.description, f.color, f.icon, f.project_id, f.workspace_id, f.source_cluster_id,
      f.serp_top_n, ws.taxonomy_refresh_days AS ws_taxonomy_refresh_days, ws.taxonomy_scope_include_related AS ws_taxonomy_scope_include_related,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
      COALESCE(f.newborn_crawl_enabled, TRUE) AS newborn_crawl_enabled, f.newborn_cadence_days,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      f.newborn_last_hunted_at, f.newborn_next_hunt_at, f.auto_track_serp_creators,
      COALESCE(f.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
      f.pin_graph_rules, f.metadata, f.created_at, f.updated_at,
      COALESCE(fss.keyword_count, 0)::int AS keyword_count,
      COALESCE(fss.creator_count, 0)::int AS creator_count,
      COALESCE(fss.pinned_domain_count, 0)::int AS pinned_domain_count,
      COALESCE(fss.unique_pins_count, 0)::int AS unique_pins_count,
      COALESCE(fss.unique_pins_count, 0)::int AS pin_count,
      COALESCE(fss.unique_pins_count, 0)::int AS total_unique_pins,
      COALESCE(fss.active_pins_count, 0)::int AS active_pins_count,
      COALESCE(fss.vault_pins_count, 0)::int AS vault_pins_count,
      COALESCE(fss.newborn_inbox_count, 0)::int AS newborn_inbox_count,
      COALESCE(fss.domain_count, 0)::int AS domain_count,
      COALESCE(fss.discovered_creator_count, 0)::int AS discovered_creator_count,
      COALESCE(fss.taxonomy_terms_count, 0)::int AS taxonomy_terms_count,
      COALESCE(fss.promoted_ads_count, 0)::int AS promoted_ads_count,
      COALESCE(fss.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count,
      COALESCE(fss.keywords_preview, '[]'::jsonb) AS keywords_preview,
      (fss.folder_id IS NOT NULL) AS _fss_present,
      (fss.folder_id IS NULL OR fss.synced_version < fss.dirty_version) AS _fss_dirty
    FROM keyword_folders f
    LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
    LEFT JOIN folder_summary_stats fss
      ON fss.workspace_id = f.workspace_id AND fss.folder_id = f.id
    WHERE f.id = ${fid}
      AND f.workspace_id = ${wid}
    LIMIT 1;
  `;
  const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  if (!row) return null;
  const hasSummaryRow = row._fss_present !== false;
  const isDirty = row._fss_dirty === true || !hasSummaryRow;
  return { row, hasSummaryRow, isDirty };
}
