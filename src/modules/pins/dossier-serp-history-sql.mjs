/**
 * src/modules/pins/dossier-serp-history-sql.mjs
 *
 * Extracted Pin Dossier K1 Campaign Provenance + 2-Branch SARGable UNION
 * Dual-SERP & Popular Pins History SQL Query (`< 200 LOC`, 0 SCCs).
 */

import { buildPinCampaignMembershipsSql } from '../workspaces/campaign-scope-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

export function buildPinSerpCampaignsAndNewbornSql(sql, cleanPinId, cleanWid) {
  const effectiveCampaignWid = cleanWid || 1;
  const k1CampaignsSql = buildPinCampaignMembershipsSql(sql, { wid: effectiveCampaignWid, pinId: cleanPinId });

  return sql`
    WITH ws_serp AS MATERIALIZED (
      SELECT
        ksp.keyword_id, tk.keyword AS keyword_name,
        ksp.rank_position, ksp.prev_rank_position,
        ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
        ksp.serp_presence, ksp.guest_seen_count, ksp.is_displaced,
        ksp.last_known_rank, ksp.displaced_date, ksp.vacuum_opportunity_score,
        ksp.best_auth_rank, ksp.best_auth_rank_at, ksp.best_guest_rank, ksp.best_guest_rank_at,
        ksp.auth_last_seen_at, ksp.guest_last_seen_at,
        ksp.first_seen_at, COALESCE(ksp.crawled_at, ksp.updated_at) AS crawled_at,
        ksp.updated_at, ksp.workspace_id
      FROM keyword_serp_positions ksp
      LEFT JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
        AND (${cleanWid}::int IS NULL OR EXISTS (
          SELECT 1 FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${cleanWid} AND kf.workspace_id = ${cleanWid}
        ) OR EXISTS (
          SELECT 1 FROM workspace_keywords wk_ws
          WHERE wk_ws.workspace_id = ${cleanWid} AND wk_ws.keyword_id = ksp.keyword_id
        ))
    ),
    target_pin AS (SELECT ${cleanPinId}::text AS pin_id),
    target_sig AS (
      SELECT LOWER(BTRIM(image_signature)) AS image_signature
      FROM universal_master_pins
      WHERE pin_id = ${cleanPinId}
        AND image_signature IS NOT NULL
        AND image_signature ~ '^[0-9a-f]{32}$'
      LIMIT 1
    ),
    ${buildWorkspacePinAdmissionAnchorsCteSql(sql, {
      wid: cleanWid,
      pinIdsCteName: 'target_pin',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_pin_anchors',
      includeCrawledGraphSeeds: true,
      includeCampaignFullSweepCreators: true
    })},
    wnp_live AS (
      SELECT
        wnp.folder_id, wnp.workspace_id, wnp.source_keyword_id, wnp.seed_query, wnp.stage, wnp.promoted_at,
        wnp.first_surface AS discovery_surface,
        COALESCE(wnp.promoted_at, wnp.updated_at, wnp.first_seen_at) AS added_at
      FROM workspace_newborn_pins wnp
      WHERE wnp.pin_id = ${cleanPinId} AND wnp.stage <> 'discarded'
        AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
    ),
    serp_cluster_folders AS (
      SELECT
        kf.id AS folder_id,
        COUNT(DISTINCT ws.keyword_id)::int AS keyword_count,
        (MIN(LEAST(ws.rank_position, ws.guest_rank_position)) FILTER (WHERE ws.is_displaced = FALSE))::int AS best_rank
      FROM ws_serp ws
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ws.workspace_id AND kfi.keyword_id = ws.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      WHERE (ws.is_displaced = FALSE AND (ws.rank_position >= 1 OR ws.guest_rank_position >= 1)) OR ws.is_displaced = TRUE
      GROUP BY kf.id
    ),
    k1_campaigns AS (
      ${k1CampaignsSql}
    ),
    all_campaigns AS (
      SELECT
        kc.folder_id,
        kf.workspace_id,
        kc.folder_name,
        kf.color AS folder_color,
        kc.surface_type,
        kc.source_type,
        kc.source_ref,
        COALESCE(NULLIF(BTRIM(kc.keyword), ''), NULLIF(BTRIM(wcm.seed_query), '')) AS seed_query,
        kc.added_at,
        NULL::text AS notes,
        CASE
          WHEN kc.surface_type IN ('active_serp', 'displaced_vault') THEN 'cluster_serp'
          WHEN kc.surface_type = 'newborn' THEN CASE WHEN wcm.stage = 'promoted' THEN 'newborn_promoted' ELSE 'newborn' END
          WHEN kc.surface_type = 'related' THEN CASE WHEN COALESCE(kc.seed_pin_id, CASE WHEN kc.source_ref ~ '^[0-9]{10,30}$' THEN kc.source_ref ELSE NULL END) IS NOT NULL THEN 'related_child' ELSE 'related_seed' END
          ELSE 'tracked'
        END::text AS membership_type,
        kc.can_remove,
        COALESCE(scf.keyword_count, 0)::int AS keyword_count,
        scf.best_rank,
        COALESCE(wcm.discovery_surface, CASE WHEN kc.surface_type = 'newborn' THEN NULLIF(BTRIM(kc.source_ref), '') ELSE NULL END) AS discovery_surface,
        COALESCE(kc.seed_pin_id, CASE WHEN kc.source_type = 'related' AND kc.source_ref ~ '^[0-9]{10,30}$' THEN kc.source_ref ELSE NULL END) AS parent_seed_pin_id,
        wcm.stage
      FROM k1_campaigns kc
      JOIN keyword_folders kf ON kf.id = kc.folder_id AND kf.workspace_id = ${effectiveCampaignWid}
      LEFT JOIN serp_cluster_folders scf ON scf.folder_id = kc.folder_id
      LEFT JOIN LATERAL (
        SELECT w.discovery_surface, w.stage, w.seed_query
        FROM wnp_live w
        ORDER BY (w.folder_id = kc.folder_id) DESC NULLS LAST, (w.stage = 'promoted' OR w.promoted_at IS NOT NULL) DESC, w.added_at DESC NULLS LAST
        LIMIT 1
      ) wcm ON kc.surface_type = 'newborn'
    ),
    newborn_ctx AS (
      SELECT
        wnp.pin_id, wnp.seed_query, wnp.stage, wnp.qualified,
        wnp.first_surface AS discovery_surface, wnp.discovered_surfaces,
        wnp.folder_id, wnp.source_keyword_id, wnp.first_run_id, wnp.last_run_id,
        wnp.snowball_parent_pin_id, wnp.snowball_hop,
        wnp.discovery_board_name, wnp.discovery_board_url,
        wnp.golden_score, wnp.is_golden_pin, wnp.is_rookie_outlier, wnp.outlier_ratio,
        wnp.consecutive_qualifying_days, wnp.last_qualified_date,
        wnp.crossover_blueprint, wnp.promoted_destinations,
        wnp.watchlist_added_at, wnp.promoted_at, wnp.last_polled_at,
        wnp.first_seen_at, wnp.last_seen_at, wnp.updated_at,
        COALESCE(wnp.metadata, '{}'::jsonb) AS metadata,
        nb_ump.title, nb_ump.description, nb_ump.alt_text, nb_ump.image_url, nb_ump.image_signature,
        nb_ump.dominant_color, nb_ump.destination_url, nb_ump.clean_domain, nb_ump.is_linkless,
        nb_ump.pinner_username, nb_ump.origin_creator_username,
        nb_ump.creator_username AS effective_creator_username,
        nb_ump.is_repin, nb_ump.board_id, nb_ump.board_name, nb_ump.board_url, nb_ump.board_order_modified_at,
        nb_ump.upload_provenance, nb_ump.creation_method AS raw_creation_method,
        nb_ump.has_ai_disclosure, nb_ump.is_video, nb_ump.is_carousel, nb_ump.is_product,
        nb_ump.created_at_pinterest, nb_ump.save_count, nb_ump.repin_count,
        nb_ump.comment_count, nb_ump.share_count, nb_ump.reaction_count, nb_ump.is_hydrated,
        ws_vel.daily_repin_velocity AS repin_per_day, ws_vel.daily_save_velocity AS save_per_day,
        ws_vel.delta_repins_24h AS daily_repin_delta, ws_vel.delta_saves_24h AS daily_save_delta,
        nb_ump.visual_annotations, nb_ump.save_count AS anchor_baseline_saves,
        nkf.name AS folder_name, nkf.color AS folder_color
      FROM workspace_newborn_pins wnp
      LEFT JOIN universal_master_pins nb_ump ON nb_ump.pin_id = wnp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = wnp.pin_id
      ${buildWorkspaceDailyVelocityLateralSql(sql, {
        pinIdExpr: 'wnp.pin_id',
        umpAlias: 'nb_ump',
        anchorDateCol: 'pa.anchor_date',
        lateralAlias: 'ws_vel'
      })}
      LEFT JOIN keyword_folders nkf ON nkf.id = wnp.folder_id AND nkf.workspace_id = wnp.workspace_id
      WHERE wnp.pin_id = ${cleanPinId} AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
      ORDER BY wnp.promoted_at DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST
      LIMIT 1
    ),
    daily_serp_hist AS (
      SELECT
        dsh_u.keyword_id, MAX(dsh_u.keyword_name) AS keyword_name, MIN(dsh_u.folder_id) AS folder_id,
        dsh_u.recorded_date, MIN(dsh_u.auth_rank) AS auth_rank, MIN(dsh_u.guest_rank) AS guest_rank,
        MAX(dsh_u.recorded_at) AS recorded_at
      FROM (
        SELECT
          ksdh.keyword_id, tk_d.keyword AS keyword_name,
          (SELECT kfi_d.folder_id FROM keyword_folder_items kfi_d WHERE kfi_d.workspace_id = ksdh.workspace_id AND kfi_d.keyword_id = ksdh.keyword_id ORDER BY kfi_d.folder_id ASC LIMIT 1) AS folder_id,
          ksdh.recorded_date::text AS recorded_date,
          ksdh.auth_rank, ksdh.guest_rank, ksdh.recorded_at
        FROM keyword_serp_daily_history ksdh
        LEFT JOIN tracked_keywords tk_d ON tk_d.id = ksdh.keyword_id
        WHERE (${cleanWid}::int IS NULL OR ksdh.workspace_id = ${cleanWid})
          AND ksdh.pin_id = ${cleanPinId}
        UNION ALL
        SELECT
          ksdh.keyword_id, tk_d.keyword AS keyword_name,
          (SELECT kfi_d.folder_id FROM keyword_folder_items kfi_d WHERE kfi_d.workspace_id = ksdh.workspace_id AND kfi_d.keyword_id = ksdh.keyword_id ORDER BY kfi_d.folder_id ASC LIMIT 1) AS folder_id,
          ksdh.recorded_date::text AS recorded_date,
          ksdh.auth_rank, ksdh.guest_rank, ksdh.recorded_at
        FROM target_sig ts
        JOIN keyword_serp_daily_history ksdh
          ON (${cleanWid}::int IS NULL OR ksdh.workspace_id = ${cleanWid})
         AND ksdh.image_signature = ts.image_signature
         AND ksdh.pin_id IS NULL
        LEFT JOIN tracked_keywords tk_d ON tk_d.id = ksdh.keyword_id
        WHERE ts.image_signature IS NOT NULL
      ) dsh_u
      GROUP BY dsh_u.keyword_id, dsh_u.recorded_date
      ORDER BY dsh_u.recorded_date DESC, MIN(dsh_u.auth_rank) ASC NULLS LAST, MIN(dsh_u.guest_rank) ASC NULLS LAST
      LIMIT 120
    ),
    popular_pins_hist AS (
      SELECT * FROM (
        SELECT
          kpph.keyword_id, tk_p.keyword AS keyword_name,
          (SELECT kfi_p2.folder_id FROM keyword_folder_items kfi_p2 WHERE (${cleanWid}::int IS NULL OR kfi_p2.workspace_id = ${cleanWid}) AND kfi_p2.keyword_id = kpph.keyword_id ORDER BY kfi_p2.folder_id ASC LIMIT 1) AS folder_id,
          kpph.country, kpph.recorded_date::text AS recorded_date,
          kpph.slot_rank, kpph.image_signature, kpph.resolved_pin_id, kpph.recorded_at
        FROM keyword_popular_pins_history kpph
        LEFT JOIN tracked_keywords tk_p ON tk_p.id = kpph.keyword_id
        WHERE kpph.resolved_pin_id = ${cleanPinId}
          AND (${cleanWid}::int IS NULL OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_p JOIN keyword_folders kf_p ON kf_p.id = kfi_p.folder_id
            WHERE kfi_p.keyword_id = kpph.keyword_id AND kfi_p.workspace_id = ${cleanWid} AND kf_p.workspace_id = ${cleanWid}
          ) OR EXISTS (
            SELECT 1 FROM workspace_keywords wk_p WHERE wk_p.workspace_id = ${cleanWid} AND wk_p.keyword_id = kpph.keyword_id
          ))
        UNION
        SELECT
          kpph.keyword_id, tk_p.keyword AS keyword_name,
          (SELECT kfi_p2.folder_id FROM keyword_folder_items kfi_p2 WHERE (${cleanWid}::int IS NULL OR kfi_p2.workspace_id = ${cleanWid}) AND kfi_p2.keyword_id = kpph.keyword_id ORDER BY kfi_p2.folder_id ASC LIMIT 1) AS folder_id,
          kpph.country, kpph.recorded_date::text AS recorded_date,
          kpph.slot_rank, kpph.image_signature, kpph.resolved_pin_id, kpph.recorded_at
        FROM target_sig ts
        JOIN keyword_popular_pins_history kpph ON kpph.image_signature = ts.image_signature
        LEFT JOIN tracked_keywords tk_p ON tk_p.id = kpph.keyword_id
        WHERE ts.image_signature IS NOT NULL
          AND (${cleanWid}::int IS NULL OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_p JOIN keyword_folders kf_p ON kf_p.id = kfi_p.folder_id
            WHERE kfi_p.keyword_id = kpph.keyword_id AND kfi_p.workspace_id = ${cleanWid} AND kf_p.workspace_id = ${cleanWid}
          ) OR EXISTS (
            SELECT 1 FROM workspace_keywords wk_p WHERE wk_p.workspace_id = ${cleanWid} AND wk_p.keyword_id = kpph.keyword_id
          ))
      ) pph_u
      ORDER BY pph_u.recorded_date DESC, pph_u.slot_rank ASC
      LIMIT 120
    )
    SELECT
      COALESCE((SELECT jsonb_agg(to_jsonb(ws) ORDER BY ws.is_displaced ASC, COALESCE(ws.rank_position, ws.guest_rank_position) ASC NULLS LAST, ws.keyword_id ASC) FROM ws_serp ws), '[]'::jsonb) AS serp_json,
      COALESCE((SELECT jsonb_agg(to_jsonb(ac) ORDER BY ac.can_remove DESC, ac.added_at DESC NULLS LAST, ac.folder_id ASC) FROM all_campaigns ac), '[]'::jsonb) AS campaigns_json,
      (SELECT to_jsonb(nc) FROM newborn_ctx nc LIMIT 1) AS newborn_json,
      COALESCE((SELECT jsonb_agg(to_jsonb(dsh) ORDER BY dsh.recorded_date DESC, dsh.auth_rank ASC NULLS LAST, dsh.guest_rank ASC NULLS LAST) FROM daily_serp_hist dsh), '[]'::jsonb) AS daily_serp_history_json,
      COALESCE((SELECT jsonb_agg(to_jsonb(pph) ORDER BY pph.recorded_date DESC, pph.slot_rank ASC) FROM popular_pins_hist pph), '[]'::jsonb) AS popular_pins_history_json;
  `;
}
