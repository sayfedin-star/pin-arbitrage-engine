/**
 * src/modules/creators/creator-pins-totals.mjs
 *
 * Layer 4 helper computing board facets, unfiltered catalog totals, SERP totals,
 * and curator totals in ONE single `MATERIALIZED direct_pins` SQL query with
 * `ksp_sub` semi-joined strictly against `all_pin_ids` (0 full-workspace SERP scans).
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';

export async function fetchCreatorPinsFacetsAndTotals(sql, {
  numericId,
  normCreatorUser,
  primaryDomain,
  brandPreviewAlias,
  restrictToPrimaryDomain,
  wid,
  hasFullSweep = false,
  folderId = null
}) {
  const effectiveFullSweep = Boolean(hasFullSweep);
  const safeFolderId = (folderId !== null && folderId !== undefined && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId)
    : null;
  const visibleUmpSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');
  const folderDirectFilterSql = safeFolderId !== null
    ? sql`
        WHERE (
          EXISTS (SELECT 1 FROM folder_competitor_items fci_f WHERE fci_f.folder_id = ${safeFolderId} AND fci_f.workspace_id = ${wid} AND fci_f.competitor_id = ${numericId})
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_f WHERE ctp_f.workspace_id = ${wid} AND ctp_f.folder_id = ${safeFolderId} AND ctp_f.pin_id = dp_raw.pin_id AND ctp_f.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_f
            JOIN keyword_folder_items kfi_f ON kfi_f.keyword_id = ksp_f.keyword_id AND kfi_f.workspace_id = ${wid}
            WHERE ksp_f.workspace_id = ${wid} AND kfi_f.folder_id = ${safeFolderId} AND ksp_f.pin_id = dp_raw.pin_id
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_f WHERE kip_f.workspace_id = ${wid} AND kip_f.keyword_id = ksp_f.keyword_id AND kip_f.pin_id = ksp_f.pin_id)
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_f WHERE wnp_f.workspace_id = ${wid} AND wnp_f.folder_id = ${safeFolderId} AND wnp_f.pin_id = dp_raw.pin_id)
          OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_f WHERE wctp_f.workspace_id = ${wid} AND wctp_f.source_folder_id = ${safeFolderId} AND wctp_f.pin_id = dp_raw.pin_id AND wctp_f.is_active = TRUE)
        )
      `
    : sql``;
  const folderCuratorFilterSql = safeFolderId !== null
    ? sql`
        AND (
          EXISTS (SELECT 1 FROM folder_competitor_items fci_f WHERE fci_f.folder_id = ${safeFolderId} AND fci_f.workspace_id = ${wid} AND fci_f.competitor_id = ${numericId})
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_f WHERE ctp_f.workspace_id = ${wid} AND ctp_f.folder_id = ${safeFolderId} AND ctp_f.pin_id = ump.pin_id AND ctp_f.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_f
            JOIN keyword_folder_items kfi_f ON kfi_f.keyword_id = ksp_f.keyword_id AND kfi_f.workspace_id = ${wid}
            WHERE ksp_f.workspace_id = ${wid} AND kfi_f.folder_id = ${safeFolderId} AND ksp_f.pin_id = ump.pin_id
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_f WHERE kip_f.workspace_id = ${wid} AND kip_f.keyword_id = ksp_f.keyword_id AND kip_f.pin_id = ksp_f.pin_id)
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_f WHERE wnp_f.workspace_id = ${wid} AND wnp_f.folder_id = ${safeFolderId} AND wnp_f.pin_id = ump.pin_id)
        )
      `
    : sql``;

  const rows = await sql`
    WITH direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id) pin_id, board_name, clean_domain, save_count, ump_vel
      FROM (
        SELECT cbp.pin_id, ump.board_name, ump.clean_domain, ump.save_count, ump.daily_save_velocity AS ump_vel, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT ump.pin_id, ump.board_name, ump.clean_domain, ump.save_count, ump.daily_save_velocity AS ump_vel, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${visibleUmpSql}
          AND (
            (${normCreatorUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreatorUser})
            OR (
              ${primaryDomain} <> ''
              AND ump.clean_domain = ${primaryDomain}
              AND (
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR (${brandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${brandPreviewAlias})
              )
            )
          )
      ) dp_raw
      ${folderDirectFilterSql}
      ORDER BY pin_id, src_priority ASC
    ),
    curator_pins AS MATERIALIZED (
      SELECT ump.pin_id, ump.save_count, ump.daily_save_velocity AS ump_vel
      FROM universal_master_pins ump
      WHERE ${primaryDomain} <> ''
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ump.clean_domain = ${primaryDomain}
        AND ${visibleUmpSql}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser}, ${brandPreviewAlias})
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
        ${folderCuratorFilterSql}
    ),
    all_pin_ids AS (
      SELECT pin_id FROM direct_pins
      UNION
      SELECT pin_id FROM curator_pins
    ),
    ksp_scoped AS MATERIALIZED (
      SELECT
        ksp_sub.pin_id,
        TRUE AS has_any_serp,
        BOOL_OR(ksp_sub.is_displaced = FALSE AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL)) AS has_active_serp
      FROM keyword_serp_positions ksp_sub
      WHERE ksp_sub.workspace_id = ${wid}
        AND ksp_sub.pin_id IN (SELECT pin_id FROM all_pin_ids)
        AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL OR ksp_sub.last_known_rank IS NOT NULL OR ksp_sub.last_known_guest_rank IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp_sub.keyword_id AND kip.pin_id = ksp_sub.pin_id
        )
      GROUP BY ksp_sub.pin_id
    ),
    boards_grouped AS (
      SELECT COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General') AS board_name, COUNT(*)::int AS count
      FROM direct_pins dp
      WHERE dp.board_name IS NOT NULL AND TRIM(dp.board_name) <> ''
        AND (
          ${restrictToPrimaryDomain} = FALSE
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain})
          OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        )
      GROUP BY COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General')
    ),
    classified_cp AS (
      SELECT
        dp.pin_id, dp.save_count, dp.ump_vel, ksp.has_any_serp, ksp.has_active_serp,
        (
          ${primaryDomain} = ''
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain})
          OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        ) AS is_official_domain
      FROM direct_pins dp
      LEFT JOIN ksp_scoped ksp ON ksp.pin_id = dp.pin_id
    ),
    unfiltered_agg AS (
      SELECT
        COUNT(*)::int AS catalog_total,
        COUNT(*) FILTER (WHERE is_official_domain = FALSE)::int AS external_pins_total,
        COUNT(*) FILTER (WHERE COALESCE(save_count, 0) >= 100 OR COALESCE(ump_vel, 0) >= 3.5)::int AS qualified_total,
        COUNT(*) FILTER (WHERE has_any_serp = TRUE)::int AS ranked_total,
        COUNT(*) FILTER (WHERE has_active_serp = TRUE)::int AS active_serp_total,
        COUNT(*) FILTER (WHERE has_any_serp = TRUE AND COALESCE(has_active_serp, FALSE) = FALSE)::int AS vault_serp_total,
        COUNT(*) FILTER (WHERE COALESCE(ump_vel, 0) >= 10)::int AS high_velocity_total
      FROM classified_cp
    ),
    curator_agg AS (
      SELECT
        COUNT(*)::int AS curator_pins_total,
        COUNT(*) FILTER (WHERE COALESCE(cp.save_count, 0) >= 100 OR COALESCE(cp.ump_vel, 0) >= 3.5)::int AS curator_qualified_total,
        COUNT(*) FILTER (WHERE ksp.has_any_serp = TRUE)::int AS curator_ranked_total,
        COUNT(*) FILTER (WHERE ksp.has_active_serp = TRUE)::int AS curator_active_serp_total,
        COUNT(*) FILTER (WHERE ksp.has_any_serp = TRUE AND COALESCE(ksp.has_active_serp, FALSE) = FALSE)::int AS curator_vault_serp_total
      FROM curator_pins cp
      LEFT JOIN ksp_scoped ksp ON ksp.pin_id = cp.pin_id
    )
    SELECT
      u.*,
      c.*,
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object('board_name', bg.board_name, 'count', bg.count) ORDER BY bg.count DESC) FROM boards_grouped bg),
        '[]'::jsonb
      ) AS boards_json
    FROM unfiltered_agg u
    CROSS JOIN curator_agg c;
  `;

  const row = (Array.isArray(rows) && rows[0]) ? rows[0] : null;
  let parsedBoards = row?.boards_json;
  if (typeof parsedBoards === 'string') {
    try { parsedBoards = JSON.parse(parsedBoards); } catch (_) { parsedBoards = []; }
  }
  const boardsRows = Array.isArray(parsedBoards)
    ? parsedBoards
    : (Array.isArray(rows) && rows.every((r) => r && r.board_name !== undefined && r.catalog_total === undefined) ? rows : []);

  const unfilteredRow = row ? {
    catalog_total: row.catalog_total,
    external_pins_total: row.external_pins_total,
    qualified_total: row.qualified_total,
    ranked_total: row.ranked_total,
    active_serp_total: row.active_serp_total,
    vault_serp_total: row.vault_serp_total,
    high_velocity_total: row.high_velocity_total
  } : null;

  const curatorRow = row ? {
    curator_pins_total: row.curator_pins_total || 0,
    curator_qualified_total: row.curator_qualified_total || 0,
    curator_ranked_total: row.curator_ranked_total || 0,
    curator_active_serp_total: row.curator_active_serp_total || 0,
    curator_vault_serp_total: row.curator_vault_serp_total || 0
  } : {
    curator_pins_total: 0,
    curator_qualified_total: 0,
    curator_ranked_total: 0,
    curator_active_serp_total: 0,
    curator_vault_serp_total: 0
  };

  return { boardsRows, unfilteredRow, curatorRow };
}
