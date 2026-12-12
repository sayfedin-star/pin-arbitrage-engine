/**
 * src/modules/search/autocomplete-pins-query.mjs
 *
 * Extracted workspace-scoped Cmd+K Pin search query (`< 160 LOC`, 0 SCCs):
 * - Probes `idx_ump_search_trgm` + numeric `pin_id` branch first
 * - Keeps cataloged historical `404` pins searchable (`is_deleted: true`, `velocity: null`)
 * - Evaluates workspace-anchored velocity (`buildWorkspacePinAdmissionAnchorsCteSql` +
 *   `buildWorkspaceDailyVelocityLateralSql`) strictly AFTER `LIMIT` (<= 10 rows) with
 *   `>= 10,000,001` ceiling suppression and ZERO `NULL -> 0` coercion (`S8-7`).
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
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
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'pp.pin_id',
    umpAlias: 'ump_v',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });
  const liveUmpVSql = liveMasterPinPredicateSql(sql, 'ump_v');

  return await sql`
    WITH candidate_pins AS (
      SELECT
        ump.pin_id,
        ump.title,
        ump.clean_domain,
        ump.is_linkless,
        ump.is_hydrated,
        ump.image_url,
        ump.creator_username,
        ump.save_count
      FROM universal_master_pins ump
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND (LOWER(COALESCE(ump.title, '')) || ' ' || LOWER(COALESCE(ump.clean_domain, ''))) LIKE ${norm.matchPattern} ESCAPE '\\'
        AND (
          LOWER(COALESCE(ump.title, '')) LIKE ${norm.matchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.clean_domain, '')) LIKE ${norm.matchPattern} ESCAPE '\\'
        )
      UNION
      SELECT
        ump.pin_id,
        ump.title,
        ump.clean_domain,
        ump.is_linkless,
        ump.is_hydrated,
        ump.image_url,
        ump.creator_username,
        ump.save_count
      FROM universal_master_pins ump
      WHERE ${isNumericQuery} = TRUE
        AND (
          ump.pin_id = ${norm.raw}
          OR (COALESCE(ump.is_repin, FALSE) = FALSE AND ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\')
        )
    ),
    paged_pins AS MATERIALIZED (
      SELECT
        ump.pin_id,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        ump.clean_domain,
        COALESCE(ump.is_linkless, FALSE) AS is_linkless,
        COALESCE(ump.is_hydrated, FALSE) AS is_hydrated,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.creator_username, ''), '') AS creator_username,
        COALESCE(ump.save_count, 0) AS save_count,
        ROW_NUMBER() OVER (
          ORDER BY
            CASE
              WHEN ump.pin_id = ${norm.raw} THEN 0
              WHEN ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
              WHEN LOWER(COALESCE(ump.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
              WHEN LOWER(COALESCE(ump.clean_domain, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
              ELSE 4
            END,
            ump.save_count DESC NULLS LAST,
            ump.pin_id ASC
        )::int AS _ord
      FROM candidate_pins ump
      WHERE (
        EXISTS (
          SELECT 1
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${wid}
            AND ksp.pin_id = ump.pin_id
            AND (
              EXISTS (
                SELECT 1 FROM keyword_folder_items kfi
                JOIN keyword_folders kf ON kf.id = kfi.folder_id
                WHERE kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id
              )
              OR EXISTS (
                SELECT 1 FROM workspace_keywords wk
                WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
        )
        OR EXISTS (
          SELECT 1 FROM campaign_tracked_pins ctp
          WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ctp.pin_id = ump.pin_id
        )
        OR EXISTS (
          SELECT 1 FROM workspace_newborn_pins wnp
          WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded' AND wnp.pin_id = ump.pin_id
        )
        OR EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
        )
        OR EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp
          WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND wctp.pin_id = ump.pin_id
        )
        OR EXISTS (
          SELECT 1
          FROM competitor_board_pins cbp
          JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
          JOIN workspace_watchlist ww_fs
            ON ww_fs.workspace_id = ${wid}
           AND ww_fs.entity_type = 'creator'
           AND ww_fs.sweep_mode = 'full_sweep'
           AND ww_fs.is_paused = FALSE
           AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
          WHERE cbp.pin_id = ump.pin_id
        )
        OR (
          ${isNumericQuery} = TRUE AND ump.pin_id = ${norm.raw} AND (
            EXISTS (SELECT 1 FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${wid} AND kspp.pin_id = ump.pin_id)
            OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ump.pin_id AND cpgs.status = 'crawled')
            OR EXISTS (SELECT 1 FROM competitor_seed_pins csp WHERE csp.workspace_id = ${wid} AND csp.pin_id = ump.pin_id)
          )
        )
      )
      ORDER BY
        CASE
          WHEN ump.pin_id = ${norm.raw} THEN 0
          WHEN ump.pin_id LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 1
          WHEN LOWER(COALESCE(ump.title, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 2
          WHEN LOWER(COALESCE(ump.clean_domain, '')) LIKE ${norm.prefixPattern} ESCAPE '\\' THEN 3
          ELSE 4
        END,
        ump.save_count DESC NULLS LAST,
        ump.pin_id ASC
      LIMIT ${lim}
    ),
    ${anchorsCteSql}
    SELECT
      pp.pin_id,
      pp.title,
      pp.clean_domain,
      pp.is_linkless,
      pp.is_hydrated,
      pp.image_url,
      pp.creator_username,
      pp.save_count,
      ws_vel.daily_save_velocity AS daily_save_velocity,
      (NOT ${liveUmpVSql}) AS is_deleted,
      CASE WHEN jsonb_typeof(ump_v.metadata) = 'object' THEN ump_v.metadata->>'deleted_status' ELSE NULL END AS deleted_status
    FROM paged_pins pp
    JOIN universal_master_pins ump_v ON ump_v.pin_id = pp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = pp.pin_id
    ${velLateralSql}
    ORDER BY pp._ord ASC;
  `;
}
