/**
 * src/modules/keywords/folders-read-sql.mjs
 *
 * Shared folder-level pin, promoted-ad, seed, domain & taxonomy summary CTE core (`queryFoldersSummaryCore`)
 * powered by Kernel 1 (`campaign-scope-sql.mjs`: 5-surface membership, `campaign_dismissed_pins`,
 * Global Repin Liberation, `PROMOTED_CREATIVE_KEY_SQL` 1-to-1 parity), Kernel 2 (`pin_status = 'live'` &
 * `creatorIsPersonalSql`), and L0 `eligibleExternalDomainSql` (`< 115 LOC`).
 */

import { promotedCreativeKeySql } from '../workspaces/campaign-scope-sql.mjs';
import {
  buildFolderScopedHeaderCtesSql,
  buildFolderPinsAndEntityCtesSql
} from './folders-read-counters-sql.mjs';

async function queryFoldersSummaryCore(sql, { wid, projectId = null, fid = null, folderIds = null }) {
  const isSingle = fid !== null && fid !== undefined;
  const cleanFolderIds = !isSingle && Array.isArray(folderIds)
    ? Array.from(new Set(folderIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b)
    : null;
  const hasFolderIds = Boolean(cleanFolderIds && cleanFolderIds.length > 0);
  const scopedHeaderCtesSql = buildFolderScopedHeaderCtesSql(sql, { wid, isSingle, fid, folderIds: cleanFolderIds, projectId });
  const pinsAndEntityCtesSql = buildFolderPinsAndEntityCtesSql(sql, { wid, isSingle, fid, folderIds: cleanFolderIds });
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const promotedWhereSql = isSingle
    ? sql`kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}`
    : (hasFolderIds
      ? sql`kfi.folder_id = ANY(${cleanFolderIds}::int[]) AND kfi.workspace_id = ${wid}`
      : sql`kfi.workspace_id = ${wid}`);

  const selectHeadSql = isSingle
    ? sql`f.*,
      ws.taxonomy_refresh_days AS ws_taxonomy_refresh_days, ws.taxonomy_scope_include_related AS ws_taxonomy_scope_include_related,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      COALESCE(fss_ver.dirty_version, 1)::bigint AS _snap_dirty_version`
    : sql`f.id, f.name, f.description, f.color, f.icon, f.project_id, f.workspace_id, f.source_cluster_id, f.serp_top_n,
      ws.taxonomy_refresh_days AS ws_taxonomy_refresh_days, ws.taxonomy_scope_include_related AS ws_taxonomy_scope_include_related,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
      COALESCE(f.newborn_crawl_enabled, TRUE) AS newborn_crawl_enabled, f.newborn_cadence_days,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      f.newborn_last_hunted_at, f.newborn_next_hunt_at, f.auto_track_serp_creators,
      COALESCE(f.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
      f.pin_graph_rules, f.metadata, f.created_at, f.updated_at`;

  const keywordsPreviewSql = sql`COALESCE((
        SELECT json_agg(json_build_object('id', kp.id, 'keyword', kp.keyword))
        FROM (
          SELECT tk.id, tk.keyword
          FROM keyword_folder_items kfi
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.folder_id = f.id AND kfi.workspace_id = ${wid}
          ORDER BY kfi.added_at DESC, tk.id ASC
          LIMIT 3
        ) kp
      ), '[]'::json) AS keywords_preview`;

  const selectTailSql = sql`COALESCE(cs.newborn_inbox_count, 0)::int AS newborn_inbox_count,
      COALESCE(cs.taxonomy_terms_count, 0)::int AS taxonomy_terms_count,
      COALESCE(pc_ads.promoted_ads_count, 0)::int AS promoted_ads_count,
      COALESCE(pgsc.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count,
      ${keywordsPreviewSql}`;

  const fssVerJoinSql = isSingle
    ? sql`LEFT JOIN folder_summary_stats fss_ver ON fss_ver.workspace_id = f.workspace_id AND fss_ver.folder_id = f.id`
    : sql``;

  const outerClauseSql = isSingle
    ? sql`WHERE f.id = ${fid} AND f.workspace_id = ${wid} LIMIT 1`
    : (hasFolderIds
      ? sql`WHERE f.id = ANY(${cleanFolderIds}::int[]) AND f.workspace_id = ${wid} ORDER BY f.id ASC`
      : sql`WHERE f.project_id = ${projectId} AND f.workspace_id = ${wid} ORDER BY f.updated_at DESC, f.created_at DESC`);

  return await sql`
    WITH ${scopedHeaderCtesSql},
    ${pinsAndEntityCtesSql},
    promoted_counts AS (
      SELECT kfi.folder_id, COUNT(DISTINCT ${creativeKeySql})::int AS promoted_ads_count
      FROM keyword_folder_items kfi
      JOIN scoped_folders sf ON sf.id = kfi.folder_id
      JOIN keyword_serp_promoted_pins kspp
        ON kspp.workspace_id = kfi.workspace_id
       AND kspp.keyword_id = kfi.keyword_id
      WHERE ${promotedWhereSql}
      GROUP BY kfi.folder_id
    )
    SELECT
      ${selectHeadSql},
      COALESCE(kw.keyword_count, 0) AS keyword_count,
      COALESCE(cr.creator_count, 0) AS creator_count,
      COALESCE(pd.pinned_domain_count, 0) AS pinned_domain_count,
      COALESCE(cs.domain_count, 0) AS domain_count,
      COALESCE(cs.unique_pins_count, 0) AS pin_count,
      COALESCE(cs.unique_pins_count, 0) AS unique_pins_count,
      COALESCE(cs.unique_pins_count, 0) AS total_unique_pins,
      COALESCE(cs.active_pins_count, 0) AS active_pins_count,
      COALESCE(cs.vault_pins_count, 0) AS vault_pins_count,
      COALESCE(cs.discovered_creator_count, 0) AS discovered_creator_count,
      ${selectTailSql}
    FROM keyword_folders f
    LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
    ${fssVerJoinSql}
    LEFT JOIN kw_counts kw ON kw.folder_id = f.id
    LEFT JOIN creator_counts cr ON cr.folder_id = f.id
    LEFT JOIN pinned_counts pd ON pd.folder_id = f.id
    LEFT JOIN combined_summary cs ON cs.folder_id = f.id
    LEFT JOIN promoted_counts pc_ads ON pc_ads.folder_id = f.id
    LEFT JOIN seed_counts pgsc ON pgsc.folder_id = f.id
    ${outerClauseSql};
  `;
}

export async function queryFoldersListWithCounts(sql, { projectId = 'default', wid, folderIds = null }) {
  return await queryFoldersSummaryCore(sql, { projectId, wid, folderIds });
}

export async function querySingleFolderWithCounts(sql, { fid, wid }) {
  const [folder] = await queryFoldersSummaryCore(sql, { fid, wid });
  return folder || null;
}
