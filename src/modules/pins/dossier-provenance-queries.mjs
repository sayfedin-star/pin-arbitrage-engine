/**
 * src/modules/pins/dossier-provenance-queries.mjs
 *
 * Fail-closed read-only provenance SQL loaders for Pin Dossiers (`< 260 LOC`):
 * - `loadPinCreatorProfileRow`: Creator summary telemetry (`competitor_profiles` +
 *   `workspace_watchlist` + 2-row indexed `competitor_history_snapshots` `delta_followers_24h` +
 *   `workspace_creator_tracked_pins` + caller-workspace creator pin velocity/held counts)
 *   strictly gated by SSOT `workspaceOwnsCreatorSql`, `workspaceHasFullSweepCreatorSql`,
 *   and `workspaceOwnsVisiblePinSql`.
 * - `loadPinSerpCampaignsAndNewborn`: Single-CTE loader scanning `keyword_serp_positions` ONCE
 *   to yield `serpRows`, `trackedCampaignRows`, and `newbornContextRow`.
 */

import { workspaceOwnsCreatorSql, workspaceHasFullSweepCreatorSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function parseJsonObject(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

export async function loadPinCreatorProfileRow(sql, cleanPinId, cleanWid, effectiveWatchlistWid, captureDbErr = null) {
  const fullSweepSql = cleanWid !== null ? workspaceHasFullSweepCreatorSql(sql, cleanWid, 'cp') : sql`TRUE`;
  const ownsCreatorSql = cleanWid !== null ? workspaceOwnsCreatorSql(sql, cleanWid, 'cp') : sql`TRUE`;
  const scopePinFilterSql = cleanWid !== null ? workspaceOwnsVisiblePinSql(sql, cleanWid, 'ump_c') : sql`TRUE`;

  const rows = await sql`
    SELECT
      cp.id,
      cp.username,
      cp.display_name,
      cp.avatar_url,
      cp.website_url,
      cp.bio,
      (ww_c.id IS NOT NULL) AS is_watchlisted,
      COALESCE(ww_c.is_paused, FALSE) AS is_paused,
      CASE
        WHEN ww_c.id IS NULL THEN 'not_watched'
        WHEN ww_c.sweep_mode = 'full_sweep' THEN 'full_sweep'
        ELSE 'metrics_only'
      END AS watchlist_status,
      cp.monthly_reach,
      cp.delta_reach_24h,
      cp.profile_views,
      cp.delta_views_24h,
      cp.total_pins,
      cp.delta_pins_24h,
      CASE WHEN ${fullSweepSql} THEN cp.total_boards ELSE NULL END AS total_boards,
      CASE WHEN ${fullSweepSql} THEN cp.delta_boards_24h ELSE NULL END AS delta_boards_24h,
      cp.follower_count,
      cp.following_count,
      (
        SELECT CASE
          WHEN COUNT(*) >= 2
          THEN (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[1]
             - (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[2]
          ELSE NULL
        END
        FROM (
          SELECT recorded_date, follower_count
          FROM competitor_history_snapshots
          WHERE competitor_id = cp.id
            AND follower_count IS NOT NULL
          ORDER BY recorded_date DESC
          LIMIT 2
        ) chs
      ) AS delta_followers_24h,
      (
        SELECT COUNT(DISTINCT wctp_cnt.pin_id)::int
        FROM workspace_creator_tracked_pins wctp_cnt
        WHERE wctp_cnt.competitor_id = cp.id
          AND wctp_cnt.is_active = TRUE
          AND (${cleanWid}::int IS NULL OR wctp_cnt.workspace_id = ${cleanWid})
      ) AS workspace_tracked_pins,
      EXISTS (
        SELECT 1
        FROM workspace_creator_tracked_pins wctp_pin
        WHERE wctp_pin.competitor_id = cp.id
          AND wctp_pin.pin_id = ${cleanPinId}
          AND wctp_pin.is_active = TRUE
          AND (${cleanWid}::int IS NULL OR wctp_pin.workspace_id = ${cleanWid})
      ) AS is_creator_tracked_pin,
      ws_creator_pins.workspace_held_pins,
      ws_creator_pins.pin_saves_velocity_24h,
      ws_creator_pins.pin_saves_gained_24h,
      cp.last_synced_at,
      cp.metadata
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
    LEFT JOIN workspace_watchlist ww_c
      ON ww_c.workspace_id = ${effectiveWatchlistWid}
     AND ww_c.entity_type = 'creator'
     AND LOWER(ww_c.entity_key) = LOWER(cp.username)
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS workspace_held_pins,
        ROUND(COALESCE(SUM(CASE WHEN COALESCE(ws_p.daily_save_velocity, 0) > 0 THEN ws_p.daily_save_velocity ELSE 0 END), 0)::numeric, 2)::double precision AS pin_saves_velocity_24h,
        COALESCE(SUM(COALESCE(ws_p.delta_saves_24h, 0)), 0)::bigint AS pin_saves_gained_24h
      FROM (
        SELECT DISTINCT ON (pin_id) pin_id, daily_save_velocity, delta_saves_24h
        FROM (
          SELECT cbp_c.pin_id, ump_c.daily_save_velocity, ump_c.delta_saves_24h, 0 AS pri
          FROM competitor_board_pins cbp_c
          JOIN universal_master_pins ump_c ON ump_c.pin_id = cbp_c.pin_id
          WHERE ${fullSweepSql}
            AND cbp_c.competitor_id = cp.id
          UNION ALL
          SELECT ump_c.pin_id, ump_c.daily_save_velocity, ump_c.delta_saves_24h, 1 AS pri
          FROM universal_master_pins ump_c
          WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump_c.creator_username, ''), '@', ''))) = LOWER(cp.username)
            AND ${scopePinFilterSql}
        ) c_pins
        ORDER BY pin_id, pri ASC
      ) ws_p
    ) ws_creator_pins ON TRUE
    WHERE pc.username IS NOT NULL AND btrim(pc.username) <> ''
      AND ${ownsCreatorSql}
    ORDER BY pc.priority ASC, cp.last_synced_at DESC NULLS LAST, cp.id ASC
    LIMIT 1;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  return rows?.[0] || null;
}

/**
 * Single-CTE fail-closed loader combining Dual-SERP rankings (`ksp.first_seen_at` included),
 * campaign provenance (`campaign_tracked_pins` + `workspace_newborn_pins` promoted + SERP folders),
 * and `workspace_newborn_pins` overlay context without scanning `keyword_serp_positions` twice.
 */
export async function loadPinSerpCampaignsAndNewborn(sql, cleanPinId, cleanWid, captureDbErr = null) {
  const rows = await sql`
    WITH ws_serp AS MATERIALIZED (
      SELECT
        ksp.keyword_id,
        tk.keyword AS keyword_name,
        ksp.rank_position,
        ksp.prev_rank_position,
        ksp.guest_rank_position,
        ksp.prev_guest_rank_position,
        ksp.last_known_guest_rank,
        ksp.serp_presence,
        ksp.guest_seen_count,
        ksp.is_displaced,
        ksp.last_known_rank,
        ksp.displaced_date,
        ksp.vacuum_opportunity_score,
        ksp.first_seen_at,
        COALESCE(ksp.crawled_at, ksp.updated_at) AS crawled_at,
        ksp.updated_at,
        ksp.workspace_id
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
    explicit_tracked AS (
      SELECT
        ctp.folder_id, ctp.workspace_id,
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
        nb.folder_id, kf.workspace_id,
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
        kf.id AS folder_id, kf.workspace_id,
        kf.name AS folder_name, kf.color AS folder_color,
        CASE
          WHEN BOOL_OR(ws.is_displaced = FALSE AND (ws.rank_position >= 1 OR ws.guest_rank_position >= 1)) THEN 'serp'
          ELSE 'vault'
        END AS source_type,
        COUNT(DISTINCT ws.keyword_id)::int AS keyword_count,
        MIN(COALESCE(ws.rank_position, ws.guest_rank_position, ws.last_known_rank, ws.last_known_guest_rank))::int AS best_rank,
        MAX(COALESCE(ws.crawled_at, ws.updated_at, ws.first_seen_at)) AS latest_seen_at
      FROM ws_serp ws
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ws.workspace_id AND kfi.keyword_id = ws.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      WHERE (ws.is_displaced = FALSE AND (ws.rank_position >= 1 OR ws.guest_rank_position >= 1)) OR ws.is_displaced = TRUE
      GROUP BY kf.id, kf.workspace_id, kf.name, kf.color
    ),
    all_campaigns AS (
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
        nkf.name AS folder_name, nkf.color AS folder_color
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
      LIMIT 1
    )
    SELECT
      COALESCE(
        (SELECT jsonb_agg(to_jsonb(ws) ORDER BY ws.is_displaced ASC, COALESCE(ws.rank_position, ws.guest_rank_position) ASC NULLS LAST, ws.keyword_id ASC) FROM ws_serp ws),
        '[]'::jsonb
      ) AS serp_json,
      COALESCE(
        (SELECT jsonb_agg(to_jsonb(ac) ORDER BY ac.can_remove DESC, ac.added_at DESC NULLS LAST, ac.folder_id ASC) FROM all_campaigns ac),
        '[]'::jsonb
      ) AS campaigns_json,
      (SELECT to_jsonb(nc) FROM newborn_ctx nc LIMIT 1) AS newborn_json;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  if (!row) return { serpRows: [], trackedCampaignRows: [], newbornContextRow: null };
  return {
    serpRows: parseJsonArray(row.serp_json),
    trackedCampaignRows: parseJsonArray(row.campaigns_json),
    newbornContextRow: parseJsonObject(row.newborn_json)
  };
}
