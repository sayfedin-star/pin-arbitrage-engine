/**
 * src/modules/creators/creator-pins-list-facets.mjs
 *
 * Extracted single-pass `MATERIALIZED direct_pins` facets, board counts,
 * and curator totals SQL query for `creator-pins-list.mjs` (`< 180 LOC`, 0 SCCs).
 */

import { parseJsonArray } from '../../utils.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../domain/pin-intelligence-domain.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { PINTEREST_METRIC_CEILING } from '../../lib/hydration-sql.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorFolderScopeFilterSql } from './creator-detail-helpers.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';
import { CREATOR_PLACEHOLDER_HANDLES } from './creator-verified-domains-sql.mjs';

const NORM_UMP_CREATOR_SQL = `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))`;

export async function fetchCreatorPinsFacetsAndTotals(sql, {
  numericId,
  normCreatorUser,
  primaryDomain = '',
  verifiedDomains = [],
  brandPreviewAliases = [],
  restrictToPrimaryDomain,
  wid,
  hasFullSweep = false,
  folderId = null
}) {
  const effectiveFullSweep = Boolean(hasFullSweep);
  const safeVerifiedDomains = Array.isArray(verifiedDomains) && verifiedDomains.length > 0
    ? verifiedDomains
    : (primaryDomain ? [primaryDomain] : []);
  const hasVerifiedDomains = Array.isArray(verifiedDomains) ? verifiedDomains.length > 0 : Boolean(primaryDomain);
  const safeAliases = Array.isArray(brandPreviewAliases) ? brandPreviewAliases : [];
  const safeFolderId = (folderId !== null && folderId !== undefined && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId)
    : null;
  const visibleUmpSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');
  const folderDirectFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'dp_raw.pin_id', clause: 'WHERE', includeCreatorTracked: true
  });
  const folderCuratorFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'ump.pin_id', clause: 'AND', includeCreatorTracked: false
  });
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'all_pin_ids' });
  const officialDomPredSql = (flag) => sql`(
    ${flag} = FALSE
    OR COALESCE(dp.is_linkless, FALSE) = TRUE
    OR dp.clean_domain IS NULL
    OR dp.clean_domain = ''
    OR dp.clean_domain = ANY(${safeVerifiedDomains}::text[])
    OR (dp.clean_domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
  )`;

  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));
  const rows = await sql`
    WITH direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id) pin_id, board_name, clean_domain, is_linkless, save_count
      FROM (
        SELECT cbp.pin_id, ump.board_name, ump.clean_domain, ump.is_linkless, ump.save_count, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$' AND ${liveUmpSql}
        UNION ALL
        SELECT ump.pin_id, ump.board_name, ump.clean_domain, ump.is_linkless, ump.save_count, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${liveUmpSql}
          AND ${visibleUmpSql}
          AND (
            (${normCreatorUser} <> '' AND ${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ${normCreatorUser})
            OR (
              ${hasVerifiedDomains} = TRUE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
              AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
              AND (
                ${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ANY(${CREATOR_PLACEHOLDER_HANDLES}::text[])
                OR ${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ANY(${safeAliases}::text[])
              )
            )
          )
      ) dp_raw
      ${folderDirectFilterSql}
      ORDER BY pin_id, src_priority ASC
    ),
    curator_pins AS MATERIALIZED (
      SELECT ump.pin_id, ump.save_count
      FROM universal_master_pins ump
      WHERE ${hasVerifiedDomains} = TRUE
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveUmpSql}
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
        AND ${visibleUmpSql}
        AND NOT (${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ANY(${CREATOR_PLACEHOLDER_HANDLES}::text[]))
        AND ${sql.unsafe(NORM_UMP_CREATOR_SQL)} <> ${normCreatorUser}
        AND NOT (${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ANY(${safeAliases}::text[]))
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
        ${folderCuratorFilterSql}
    ),
    all_pin_ids AS MATERIALIZED (
      SELECT pin_id FROM direct_pins UNION SELECT pin_id FROM curator_pins
    ),
    ${velocityGateCtesSql}
    ksp_scoped AS MATERIALIZED (
      SELECT ksp_sub.pin_id, TRUE AS has_any_serp,
        BOOL_OR(ksp_sub.is_displaced = FALSE) AS has_active_serp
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
      WHERE dp.board_name IS NOT NULL AND TRIM(dp.board_name) <> '' AND ${officialDomPredSql(restrictToPrimaryDomain)}
      GROUP BY COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General')
    ),
    classified_cp AS (
      SELECT dp.pin_id, dp.save_count,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL::double precision
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(dp.save_count, 0) >= ${ceilLitSql} THEN 0::double precision
          ELSE pvg.ws_daily_save_velocity
        END AS ws_daily_save_velocity,
        ksp.has_any_serp, ksp.has_active_serp,
        ${officialDomPredSql(hasVerifiedDomains)} AS is_official_domain
      FROM direct_pins dp
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = dp.pin_id
      LEFT JOIN ksp_scoped ksp ON ksp.pin_id = dp.pin_id
    ),
    unfiltered_agg AS (
      SELECT
        COUNT(*)::int AS catalog_total,
        COUNT(*) FILTER (WHERE is_official_domain = FALSE)::int AS external_pins_total,
        COUNT(*) FILTER (WHERE COALESCE(save_count, 0) >= 100 OR COALESCE(ws_daily_save_velocity, 0) >= 3.5)::int AS qualified_total,
        COUNT(*) FILTER (WHERE has_any_serp = TRUE)::int AS ranked_total,
        COUNT(*) FILTER (WHERE has_active_serp = TRUE)::int AS active_serp_total,
        COUNT(*) FILTER (WHERE has_any_serp = TRUE AND COALESCE(has_active_serp, FALSE) = FALSE)::int AS vault_serp_total,
        COUNT(*) FILTER (WHERE COALESCE(ws_daily_save_velocity, 0) >= 10)::int AS high_velocity_total
      FROM classified_cp
    ),
    curator_agg AS (
      SELECT
        COUNT(*)::int AS curator_pins_total,
        COUNT(*) FILTER (WHERE COALESCE(cp.save_count, 0) >= 100 OR (pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(cp.save_count, 0) < ${ceilLitSql} AND COALESCE(pvg.ws_daily_save_velocity, 0) >= 3.5))::int AS curator_qualified_total,
        COUNT(*) FILTER (WHERE ksp.has_any_serp = TRUE)::int AS curator_ranked_total,
        COUNT(*) FILTER (WHERE ksp.has_active_serp = TRUE)::int AS curator_active_serp_total,
        COUNT(*) FILTER (WHERE ksp.has_any_serp = TRUE AND COALESCE(ksp.has_active_serp, FALSE) = FALSE)::int AS curator_vault_serp_total
      FROM curator_pins cp
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = cp.pin_id
      LEFT JOIN ksp_scoped ksp ON ksp.pin_id = cp.pin_id
    )
    SELECT u.*, c.*,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('board_name', bg.board_name, 'count', bg.count) ORDER BY bg.count DESC) FROM boards_grouped bg), '[]'::jsonb) AS boards_json
    FROM unfiltered_agg u CROSS JOIN curator_agg c;
  `;

  const row = (Array.isArray(rows) && rows[0]) ? rows[0] : null;
  const parsedBoards = row?.boards_json != null ? parseJsonArray(row.boards_json) : null;
  const boardsRows = Array.isArray(parsedBoards)
    ? parsedBoards
    : (Array.isArray(rows) && rows.every((r) => r && r.board_name !== undefined && r.catalog_total === undefined) ? rows : []);
  const curatorRow = {
    curator_pins_total: row?.curator_pins_total || 0,
    curator_qualified_total: row?.curator_qualified_total || 0,
    curator_ranked_total: row?.curator_ranked_total || 0,
    curator_active_serp_total: row?.curator_active_serp_total || 0,
    curator_vault_serp_total: row?.curator_vault_serp_total || 0
  };
  return { boardsRows, unfilteredRow: row, curatorRow };
}
