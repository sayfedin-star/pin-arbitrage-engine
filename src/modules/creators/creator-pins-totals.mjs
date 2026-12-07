/**
 * src/modules/creators/creator-pins-totals.mjs
 *
 * Layer 4 helper computing unfiltered catalog, SERP, board facet, and curator totals
 * for `creator-pins-list.mjs`, strictly aligned to `idx_ump_creator_clean`.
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
  hasFullSweep = false
}) {
  const effectiveFullSweep = Boolean(hasFullSweep);
  const visibleUmpSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');
  const visibleUmpDpSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump_dp');

  const boardsPromise = sql`
    WITH direct_pins AS (
      SELECT DISTINCT ON (pin_id) pin_id, board_name, clean_domain
      FROM (
        SELECT cbp.pin_id, ump.board_name, ump.clean_domain, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT ump.pin_id, ump.board_name, ump.clean_domain, 1 AS src_priority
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
      ORDER BY pin_id, src_priority ASC
    )
    SELECT DISTINCT COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General') AS board_name, COUNT(*)::int AS count
    FROM direct_pins dp
    WHERE dp.board_name IS NOT NULL AND TRIM(dp.board_name) <> ''
      AND (
        ${restrictToPrimaryDomain} = FALSE
        OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain})
        OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      )
    GROUP BY board_name
    ORDER BY count DESC;
  `;

  const unfilteredTotalsPromise = sql`
    WITH direct_pins AS (
      SELECT DISTINCT ON (pin_id) pin_id, clean_domain, save_count, ump_vel
      FROM (
        SELECT cbp.pin_id, ump.clean_domain, ump.save_count, ump.daily_save_velocity AS ump_vel, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT ump.pin_id, ump.clean_domain, ump.save_count, ump.daily_save_velocity AS ump_vel, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${visibleUmpSql}
          AND (
            (${normCreatorUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreatorUser})
            OR (
              ${primaryDomain} <> '' AND ump.clean_domain = ${primaryDomain}
              AND (
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR (${brandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${brandPreviewAlias})
              )
            )
          )
      ) dp_raw
      ORDER BY pin_id, src_priority ASC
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
      LEFT JOIN (
        SELECT ksp_sub.pin_id, TRUE AS has_any_serp, BOOL_OR(ksp_sub.is_displaced = FALSE AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL)) AS has_active_serp
        FROM keyword_serp_positions ksp_sub
        WHERE ksp_sub.workspace_id = ${wid}
          AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL OR ksp_sub.last_known_rank IS NOT NULL OR ksp_sub.last_known_guest_rank IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp_sub.keyword_id AND kip.pin_id = ksp_sub.pin_id
          )
        GROUP BY ksp_sub.pin_id
      ) ksp ON ksp.pin_id = dp.pin_id
    )
    SELECT
      COUNT(*)::int AS catalog_total,
      COUNT(*) FILTER (WHERE is_official_domain = FALSE)::int AS external_pins_total,
      COUNT(*) FILTER (WHERE COALESCE(save_count, 0) >= 100 OR COALESCE(ump_vel, 0) >= 3.5)::int AS qualified_total,
      COUNT(*) FILTER (WHERE has_any_serp = TRUE)::int AS ranked_total,
      COUNT(*) FILTER (WHERE has_active_serp = TRUE)::int AS active_serp_total,
      COUNT(*) FILTER (WHERE has_any_serp = TRUE AND COALESCE(has_active_serp, FALSE) = FALSE)::int AS vault_serp_total,
      COUNT(*) FILTER (WHERE COALESCE(ump_vel, 0) >= 10)::int AS high_velocity_total
    FROM classified_cp;
  `;

  const curatorTotalsPromise = primaryDomain
    ? sql`
        WITH direct_pins AS (
          SELECT DISTINCT pin_id
          FROM (
            SELECT cbp_ex.pin_id FROM competitor_board_pins cbp_ex
            JOIN universal_master_pins ump_chk ON ump_chk.pin_id = cbp_ex.pin_id
            WHERE ${effectiveFullSweep} = TRUE AND cbp_ex.competitor_id = ${numericId} AND ump_chk.pin_id ~ '^[0-9]{10,30}$'
            UNION ALL
            SELECT ump_dp.pin_id FROM universal_master_pins ump_dp
            WHERE ump_dp.pin_id ~ '^[0-9]{10,30}$'
              AND ${visibleUmpDpSql}
              AND (
                (${normCreatorUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump_dp.creator_username, ''), '@', ''))) = ${normCreatorUser})
                OR (
                  ump_dp.clean_domain = ${primaryDomain}
                  AND (
                    LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump_dp.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                    OR (${brandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump_dp.creator_username, ''), '@', ''))) = ${brandPreviewAlias})
                  )
                )
              )
          ) dp_raw
        ),
        curator_pins AS (
          SELECT ump.pin_id, ump.save_count, ump.daily_save_velocity AS ump_vel, ksp.has_any_serp, ksp.has_active_serp
          FROM universal_master_pins ump
          LEFT JOIN (
            SELECT ksp_sub.pin_id, TRUE AS has_any_serp, BOOL_OR(ksp_sub.is_displaced = FALSE AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL)) AS has_active_serp
            FROM keyword_serp_positions ksp_sub
            WHERE ksp_sub.workspace_id = ${wid}
              AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL OR ksp_sub.last_known_rank IS NOT NULL OR ksp_sub.last_known_guest_rank IS NOT NULL)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip
                WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp_sub.keyword_id AND kip.pin_id = ksp_sub.pin_id
              )
            GROUP BY ksp_sub.pin_id
          ) ksp ON ksp.pin_id = ump.pin_id
          WHERE ump.pin_id ~ '^[0-9]{10,30}$'
            AND ump.clean_domain = ${primaryDomain}
            AND ${visibleUmpSql}
            AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser}, ${brandPreviewAlias})
            AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
        )
        SELECT
          COUNT(*)::int AS curator_pins_total,
          COUNT(*) FILTER (WHERE COALESCE(save_count, 0) >= 100 OR COALESCE(ump_vel, 0) >= 3.5)::int AS curator_qualified_total,
          COUNT(*) FILTER (WHERE has_any_serp = TRUE)::int AS curator_ranked_total,
          COUNT(*) FILTER (WHERE has_active_serp = TRUE)::int AS curator_active_serp_total,
          COUNT(*) FILTER (WHERE has_any_serp = TRUE AND COALESCE(has_active_serp, FALSE) = FALSE)::int AS curator_vault_serp_total
        FROM curator_pins;
      `
    : Promise.resolve([{ curator_pins_total: 0, curator_qualified_total: 0, curator_ranked_total: 0, curator_active_serp_total: 0, curator_vault_serp_total: 0 }]);

  const [boardsRows, [unfilteredRow], [curatorRow]] = await Promise.all([
    boardsPromise, unfilteredTotalsPromise, curatorTotalsPromise
  ]);
  return { boardsRows, unfilteredRow, curatorRow };
}
