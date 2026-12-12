/**
 * src/modules/search/autocomplete-pins-query.mjs
 *
 * Extracted workspace-scoped Cmd+K Pin search query (`< 170 LOC`, 0 SCCs):
 * - Probes `idx_ump_search_trgm` + numeric `pin_id` branch first, projecting the 4 sort columns
 *   ONCE into `candidate_pins` (no second `universal_master_pins` join before `LIMIT`)
 * - Filters candidates by indexed per-pin workspace-visibility `EXISTS` probes (planner may hash
 *   them via AlternativeSubPlan) instead of materializing every workspace-visible pin upfront
 * - Keeps cataloged historical `404` pins searchable (`is_deleted: true`, `velocity: null`)
 * - Hydrates wide `ump_v` columns & workspace-anchored velocity strictly AFTER `LIMIT` (<= 10 rows)
 *   with `>= 10,000,001` ceiling suppression and ZERO `NULL -> 0` coercion (`S8-7`).
 */

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export async function queryAutocompletePins(sql, { wid, norm, lim }) {
  const isNumericQuery = /^\d+$/.test(String(norm.raw || ''));
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'paged_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    pinIdsAlreadyDistinct: true,
    smallTargetSet: true
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'pp.pin_id',
    umpAlias: 'ump_v',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  return await sql`
    WITH candidate_pins AS MATERIALIZED (
      SELECT ump.pin_id, ump.title, ump.clean_domain, ump.save_count
      FROM universal_master_pins ump
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND (LOWER(COALESCE(ump.title, '')) || ' ' || LOWER(COALESCE(ump.clean_domain, ''))) LIKE ${norm.matchPattern} ESCAPE '\\'
        AND (
          LOWER(COALESCE(ump.title, '')) LIKE ${norm.matchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${norm.matchPattern} ESCAPE '\\'
        )
      UNION
      SELECT ump.pin_id, ump.title, ump.clean_domain, ump.save_count
      FROM universal_master_pins ump
      WHERE ${isNumericQuery} = TRUE
        AND (
          ump.pin_id = ${norm.raw}
          OR (COALESCE(ump.is_repin, FALSE) = FALSE AND ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\')
        )
    ),
    active_kw AS MATERIALIZED (
      SELECT kfi.keyword_id
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.workspace_id = ${wid}
        AND kf.workspace_id = ${wid}
      UNION
      SELECT wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${wid}
        AND wk.is_active = TRUE
    ),
    paged_pins AS MATERIALIZED (
      SELECT
        cp.pin_id,
        ROW_NUMBER() OVER (
          ORDER BY
            CASE
              WHEN cp.pin_id = ${norm.raw} THEN 0
              WHEN cp.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
              WHEN LOWER(COALESCE(cp.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
              WHEN LOWER(COALESCE(cp.clean_domain, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
              ELSE 4
            END,
            cp.save_count DESC NULLS LAST,
            cp.pin_id ASC
        )::int AS _ord
      FROM candidate_pins cp
      WHERE EXISTS (
          SELECT 1 FROM keyword_serp_positions ksp
          WHERE ksp.pin_id = cp.pin_id
            AND ksp.workspace_id = ${wid}
            AND ksp.keyword_id IN (SELECT keyword_id FROM active_kw)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
        )
        OR EXISTS (
          SELECT 1 FROM workspace_newborn_pins wnp
          WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = cp.pin_id AND wnp.stage <> 'discarded'
        )
        OR EXISTS (
          SELECT 1 FROM campaign_tracked_pins ctp
          WHERE ctp.pin_id = cp.pin_id AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        )
        OR EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = cp.pin_id
        )
        OR EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp
          WHERE wctp.pin_id = cp.pin_id AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
        )
        OR EXISTS (
          SELECT 1
          FROM competitor_board_pins cbp
          JOIN competitor_profiles cpr ON cpr.id = cbp.competitor_id
          JOIN workspace_watchlist ww_fs
            ON ww_fs.workspace_id = ${wid}
           AND ww_fs.entity_type = 'creator'
           AND ww_fs.sweep_mode = 'full_sweep'
           AND ww_fs.is_paused = FALSE
           AND LOWER(ww_fs.entity_key) = LOWER(cpr.username)
          WHERE cbp.pin_id = cp.pin_id
        )
        OR EXISTS (
          SELECT 1 FROM keyword_serp_promoted_pins kspp
          WHERE ${isNumericQuery} = TRUE AND kspp.workspace_id = ${wid} AND kspp.pin_id = ${norm.raw} AND kspp.pin_id = cp.pin_id
        )
        OR EXISTS (
          SELECT 1 FROM campaign_pin_graph_seeds cpgs
          WHERE ${isNumericQuery} = TRUE AND cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${norm.raw}
            AND cpgs.seed_pin_id = cp.pin_id AND cpgs.status = 'crawled'
        )
        OR EXISTS (
          SELECT 1 FROM competitor_seed_pins csp
          WHERE ${isNumericQuery} = TRUE AND csp.workspace_id = ${wid} AND csp.pin_id = ${norm.raw} AND csp.pin_id = cp.pin_id
        )
      ORDER BY
        CASE
          WHEN cp.pin_id = ${norm.raw} THEN 0
          WHEN cp.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
          WHEN LOWER(COALESCE(cp.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
          WHEN LOWER(COALESCE(cp.clean_domain, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
          ELSE 4
        END,
        cp.save_count DESC NULLS LAST,
        cp.pin_id ASC
      LIMIT ${lim}
    ),
    ${anchorsCteSql}
    SELECT
      pp.pin_id,
      COALESCE(NULLIF(ump_v.title, ''), '') AS title,
      ump_v.clean_domain,
      COALESCE(ump_v.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump_v.is_hydrated, FALSE) AS is_hydrated,
      COALESCE(NULLIF(ump_v.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump_v.creator_username, ''), '') AS creator_username,
      COALESCE(ump_v.save_count, 0) AS save_count,
      ws_vel.daily_save_velocity AS daily_save_velocity,
      ws_vel.is_tombstoned AS is_deleted,
      CASE WHEN ws_vel.is_tombstoned AND jsonb_typeof(ump_v.metadata) = 'object' THEN ump_v.metadata->>'deleted_status' ELSE NULL END AS deleted_status
    FROM paged_pins pp
    JOIN universal_master_pins ump_v ON ump_v.pin_id = pp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = pp.pin_id
    ${velLateralSql}
    ORDER BY pp._ord ASC;
  `;
}
