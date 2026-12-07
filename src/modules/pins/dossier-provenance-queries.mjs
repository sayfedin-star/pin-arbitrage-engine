/**
 * src/modules/pins/dossier-provenance-queries.mjs
 *
 * Extracted read-only provenance SQL loaders for Pin Dossiers (`< 260 LOC`):
 * - Creator profile attribution (`competitor_profiles`)
 * - Campaign membership (`campaign_tracked_pins` + `workspace_newborn_pins` + Dual-SERP `keyword_serp_positions`)
 * - Newborn context overlay (`workspace_newborn_pins`)
 * - Active creator-tracked pin links (`workspace_creator_tracked_pins`)
 */

import { workspaceOwnsCreatorSql, workspaceHasFullSweepCreatorSql } from '../workspaces/ownership-sql.mjs';

export async function loadPinCreatorProfileRow(sql, cleanPinId, cleanWid, effectiveWatchlistWid) {
  const fullSweepSql = cleanWid !== null ? workspaceHasFullSweepCreatorSql(sql, cleanWid, 'cp') : sql`TRUE`;
  const ownsCreatorSql = cleanWid !== null ? workspaceOwnsCreatorSql(sql, cleanWid, 'cp') : sql`TRUE`;
  const rows = await sql`
    SELECT
      cp.id,
      cp.username,
      cp.display_name,
      cp.avatar_url,
      COALESCE(
        (SELECT ww_tm.sweep_mode FROM workspace_watchlist ww_tm WHERE ww_tm.workspace_id = ${effectiveWatchlistWid} AND ww_tm.entity_type = 'creator' AND LOWER(ww_tm.entity_key) = LOWER(cp.username) LIMIT 1),
        'metrics_only'
      ) AS tracking_mode,
      COALESCE(
        (SELECT NOT ww_ac.is_paused FROM workspace_watchlist ww_ac WHERE ww_ac.workspace_id = ${effectiveWatchlistWid} AND ww_ac.entity_type = 'creator' AND LOWER(ww_ac.entity_key) = LOWER(cp.username) LIMIT 1),
        TRUE
      ) AS is_active,
      cp.monthly_reach, cp.delta_reach_24h, cp.reach_delta_7d,
      cp.profile_views, cp.delta_views_24h, cp.views_delta_7d,
      cp.total_pins, cp.delta_pins_24h, cp.pins_delta_7d,
      CASE WHEN ${fullSweepSql} THEN cp.total_boards ELSE NULL END AS total_boards,
      CASE WHEN ${fullSweepSql} THEN cp.delta_boards_24h ELSE NULL END AS delta_boards_24h,
      CASE WHEN ${fullSweepSql} THEN cp.boards_delta_7d ELSE NULL END AS boards_delta_7d,
      cp.follower_count, cp.following_count, cp.activity_status, cp.last_synced_at, cp.metadata
    FROM competitor_profiles cp
    JOIN (
      SELECT NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')), '') AS username, 1 AS priority
      FROM public.universal_master_pins
      WHERE pin_id = ${cleanPinId} AND creator_username IS NOT NULL AND btrim(creator_username) <> ''
      UNION ALL
      SELECT COALESCE(
        NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(origin_creator_username, ''), '@', '')), ''),
        NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(pinner_username, ''), '@', '')), ''),
        NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'pinner'->>'username', ''), '@', '')), ''),
        NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'origin_pinner'->>'username', ''), '@', '')), ''),
        NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'domain_official_user'->>'username', ''), '@', '')), '')
      ) AS username, 2 AS priority
      FROM public.universal_master_pins
      WHERE pin_id = ${cleanPinId}
      UNION ALL
      SELECT NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(cp_wctp.username, ''), '@', '')), '') AS username, 3 AS priority
      FROM public.workspace_creator_tracked_pins wctp
      JOIN public.competitor_profiles cp_wctp ON cp_wctp.id = wctp.competitor_id
      WHERE wctp.pin_id = ${cleanPinId}
        AND wctp.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
    ) pc ON LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(pc.username, ''), '@', '')))
    WHERE pc.username IS NOT NULL AND btrim(pc.username) <> ''
      AND ${ownsCreatorSql}
    ORDER BY pc.priority ASC, cp.last_synced_at DESC NULLS LAST, cp.id ASC
    LIMIT 1;
  `.catch((err) => {
    console.warn(`[dossier-reader] Creator profile enrichment query warning for pin ${cleanPinId}:`, err?.message || err);
    return [];
  });
  return rows?.[0] || null;
}

export async function loadPinCampaignProvenanceRows(sql, cleanPinId, cleanWid) {
  const rows = await sql`
    WITH explicit_tracked AS (
      SELECT
        ctp.folder_id, ctp.workspace_id AS workspace_id,
        kf.name AS folder_name, kf.color AS folder_color,
        ctp.source_type, ctp.source_ref, ctp.seed_query, ctp.added_at,
        NULL::text AS notes, 'tracked'::text AS membership_type, TRUE AS can_remove
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      WHERE ctp.pin_id = ${cleanPinId}
        AND ctp.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR ctp.workspace_id = ${cleanWid})
    ),
    newborn_promoted AS (
      SELECT DISTINCT ON (nb.folder_id)
        nb.folder_id, kf.workspace_id AS workspace_id,
        kf.name AS folder_name, kf.color AS folder_color,
        'newborn'::text AS source_type, 'discover_promote'::text AS source_ref,
        nb.seed_query, nb.added_at, nb.notes,
        'newborn_promoted'::text AS membership_type, TRUE AS can_remove
      FROM (
        SELECT
          COALESCE(wnp.folder_id, kf_fallback.id) AS folder_id,
          wnp.workspace_id, wnp.seed_query,
          COALESCE(wnp.promoted_at, wnp.updated_at, wnp.first_seen_at) AS added_at,
          NULL::text AS notes, 0 AS priority
        FROM workspace_newborn_pins wnp
        LEFT JOIN keyword_folders kf_fallback
          ON wnp.folder_id IS NULL
          AND kf_fallback.workspace_id = wnp.workspace_id
          AND wnp.seed_query IS NOT NULL
          AND BTRIM(wnp.seed_query) <> ''
          AND LOWER(BTRIM(kf_fallback.name)) = LOWER(BTRIM(wnp.seed_query))
        WHERE wnp.pin_id = ${cleanPinId}
          AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
          AND COALESCE(wnp.folder_id, kf_fallback.id) IS NOT NULL
          AND (wnp.stage = 'promoted' OR wnp.promoted_at IS NOT NULL)
      ) nb
      JOIN keyword_folders kf ON kf.id = nb.folder_id AND kf.workspace_id = nb.workspace_id
      WHERE (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
        AND NOT EXISTS (SELECT 1 FROM explicit_tracked et_ex WHERE et_ex.folder_id = nb.folder_id)
      ORDER BY nb.folder_id ASC, nb.priority ASC, nb.added_at DESC NULLS LAST
    ),
    serp_cluster_folders AS (
      SELECT
        kf.id AS folder_id, kf.workspace_id AS workspace_id,
        kf.name AS folder_name, kf.color AS folder_color,
        CASE
          WHEN BOOL_OR(ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) THEN 'serp'
          ELSE 'vault'
        END AS source_type,
        COUNT(DISTINCT ksp.keyword_id)::int AS keyword_count,
        MIN(COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank))::int AS best_rank,
        MAX(COALESCE(ksp.crawled_at, ksp.updated_at, ksp.first_seen_at)) AS latest_seen_at
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      WHERE ksp.pin_id = ${cleanPinId}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND (${cleanWid}::int IS NULL OR ksp.workspace_id = ${cleanWid})
      GROUP BY kf.id, kf.workspace_id, kf.name, kf.color
    )
    SELECT
      et.folder_id, et.workspace_id, et.folder_name, et.folder_color,
      et.source_type, et.source_ref, et.seed_query, et.added_at, et.notes,
      et.membership_type, et.can_remove,
      COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank
    FROM explicit_tracked et
    LEFT JOIN serp_cluster_folders scf ON scf.folder_id = et.folder_id
    UNION ALL
    SELECT
      np.folder_id, np.workspace_id, np.folder_name, np.folder_color,
      np.source_type, np.source_ref, np.seed_query, np.added_at, np.notes,
      np.membership_type, np.can_remove,
      COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank
    FROM newborn_promoted np
    LEFT JOIN serp_cluster_folders scf ON scf.folder_id = np.folder_id
    UNION ALL
    SELECT
      scf.folder_id, scf.workspace_id, scf.folder_name, scf.folder_color,
      scf.source_type, NULL::text AS source_ref, NULL::text AS seed_query,
      scf.latest_seen_at AS added_at, NULL::text AS notes,
      'cluster_serp'::text AS membership_type, FALSE AS can_remove,
      scf.keyword_count, scf.best_rank
    FROM serp_cluster_folders scf
    WHERE NOT EXISTS (SELECT 1 FROM explicit_tracked et2 WHERE et2.folder_id = scf.folder_id)
      AND NOT EXISTS (SELECT 1 FROM newborn_promoted np2 WHERE np2.folder_id = scf.folder_id)
    ORDER BY can_remove DESC, added_at DESC NULLS LAST, folder_id ASC;
  `.catch((err) => {
    console.warn(`[dossier-reader] Campaign provenance query warning for pin ${cleanPinId}:`, err?.message || err);
    return [];
  });
  return Array.isArray(rows) ? rows : [];
}

export async function loadPinNewbornContextRow(sql, cleanPinId, cleanWid, captureDbErr) {
  const rows = await sql`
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
      ump.title, ump.description, ump.alt_text, ump.image_url, ump.image_signature,
      ump.dominant_color, ump.destination_url, ump.clean_domain, ump.is_linkless,
      ump.pinner_username, ump.origin_creator_username,
      ump.creator_username AS effective_creator_username,
      ump.is_repin, ump.board_id, ump.board_name, ump.board_url, ump.board_order_modified_at,
      ump.upload_provenance, ump.creation_method AS raw_creation_method,
      ump.has_ai_disclosure, ump.is_video, ump.is_carousel, ump.is_product,
      ump.created_at_pinterest, ump.save_count, ump.repin_count,
      ump.comment_count, ump.share_count, ump.reaction_count, ump.is_hydrated,
      CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.daily_repin_velocity ELSE NULL END AS repin_per_day,
      CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.daily_save_velocity ELSE NULL END AS save_per_day,
      CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.delta_repins_24h ELSE NULL END AS daily_repin_delta,
      CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.delta_saves_24h ELSE NULL END AS daily_save_delta,
      ump.visual_annotations, ump.save_count AS anchor_baseline_saves,
      NULL::boolean AS anchor_active, NULL::timestamptz AS anchor_last_crawled_at,
      NULL::text AS anchor_notes, nkf.name AS folder_name, nkf.color AS folder_color
    FROM workspace_newborn_pins wnp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
    LEFT JOIN LATERAL (
      SELECT (COUNT(DISTINCT pdm.recorded_date) >= 2) AS has_ws_vel
      FROM pins_daily_metrics pdm
      WHERE pdm.pin_id = wnp.pin_id
        AND pdm.recorded_date >= (wnp.first_seen_at AT TIME ZONE 'UTC')::date
    ) ws_pdm ON TRUE
    LEFT JOIN keyword_folders nkf ON nkf.id = wnp.folder_id AND nkf.workspace_id = wnp.workspace_id
    WHERE wnp.pin_id = ${cleanPinId}
      AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
    ORDER BY wnp.promoted_at DESC NULLS LAST, wnp.first_seen_at DESC NULLS LAST
    LIMIT 1;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    console.warn(`[dossier-reader] Newborn provenance query warning for pin ${cleanPinId}:`, err?.message || err);
    return [];
  });
  return rows?.[0] || null;
}

export async function loadPinCreatorTrackedRows(sql, cleanPinId, cleanWid) {
  const rows = await sql`
    SELECT
      wctp.workspace_id, wctp.competitor_id, wctp.pin_id, wctp.enrollment_source,
      wctp.source_folder_id, wctp.is_active, wctp.enrolled_at, wctp.updated_at,
      cp.username AS creator_username, cp.display_name AS creator_display_name,
      kf.name AS source_folder_name
    FROM workspace_creator_tracked_pins wctp
    JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
    LEFT JOIN keyword_folders kf ON kf.id = wctp.source_folder_id AND kf.workspace_id = wctp.workspace_id
    WHERE wctp.pin_id = ${cleanPinId}
      AND wctp.is_active = TRUE
      AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
    ORDER BY wctp.enrolled_at DESC, wctp.competitor_id ASC;
  `.catch((err) => {
    console.warn(`[dossier-reader] Creator tracked pins query warning for pin ${cleanPinId}:`, err?.message || err);
    return [];
  });
  return Array.isArray(rows) ? rows : [];
}
