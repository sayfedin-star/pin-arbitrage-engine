/**
 * src/modules/pins/dossier-provenance-queries.mjs
 *
 * Fail-closed read-only provenance SQL loaders for `/pin/:id`:
 * - `loadPinCreatorProfileRow`: Single-roundtrip creator summary prioritizing `Saved by`
 *   (`pinner_username`) before `origin_creator_username` (zero `domain_official_user` bleed),
 *   projecting `cp.activity_status` + `origin_creator_profile`, anchored via `workspace-velocity-sql.mjs`,
 *   with `10,000,001` ceiling delta suppression.
 * - `loadPinSerpCampaignsAndNewborn`: Single-CTE loader scanning `keyword_serp_positions` and
 *   `workspace_newborn_pins` ONCE each to yield `serpRows`, `trackedCampaignRows`, and `newbornContextRow`.
 */

import { parseJsonArray, parseJsonObject } from '../../utils.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { creatorHasFullSweepModeSql } from '../creators/creator-velocity-anchor-sql.mjs';

const cleanAt = (expr) => `NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(${expr}, ''), '@', '')), '')`;
const normAt = (expr) => `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${expr}, ''), '@', '')))`;
const ceilingDelta = (col, deltaCol) => `CASE WHEN COALESCE(${col}, 0) = 10000001 OR (COALESCE(${col}, 0) - COALESCE(${deltaCol}, 0)) = 10000001 THEN 0 ELSE ${deltaCol} END`;

const PINNER_PRIORITY1_SQL = `COALESCE(${[
  'pinner_username',
  "metadata->'pinner'->>'username'",
  'origin_creator_username',
  "metadata->'native_creator'->>'username'",
  "metadata->'origin_pinner'->>'username'",
  'creator_username'
].map(cleanAt).join(', ')})`;

const ORIGIN_PRIORITY2_SQL = `COALESCE(${[
  'origin_creator_username',
  "metadata->'native_creator'->>'username'",
  "metadata->'origin_pinner'->>'username'"
].map(cleanAt).join(', ')}, CASE WHEN COALESCE(is_repin, FALSE) = FALSE THEN ${cleanAt('creator_username')} ELSE NULL END)`;

const ORIGIN_PROFILE_HANDLE_SQL = `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(NULLIF(BTRIM(ump_oc.origin_creator_username), ''), NULLIF(BTRIM(ump_oc.metadata->'native_creator'->>'username'), ''), NULLIF(BTRIM(ump_oc.metadata->'origin_pinner'->>'username'), ''), ''), '@', '')))`;

export async function loadPinCreatorProfileRow(sql, cleanPinId, cleanWid, effectiveWatchlistWid, captureDbErr = null) {
  const fullSweepSql = cleanWid !== null ? creatorHasFullSweepModeSql(sql, cleanWid, 'cp') : sql`TRUE`;
  const ownsCreatorSql = cleanWid !== null ? workspaceOwnsCreatorSql(sql, cleanWid, 'cp') : sql`TRUE`;
  const ownsOriginCreatorSql = cleanWid !== null ? workspaceOwnsCreatorSql(sql, cleanWid, 'cp_oc') : sql`TRUE`;
  const scopePinFilterSql = cleanWid !== null ? workspaceOwnsVisiblePinSql(sql, cleanWid, 'ump_c') : sql`TRUE`;
  const ownsPassiveSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, effectiveWatchlistWid, 'cgn_pc.seed_pin_id');

  const rows = await sql`
    WITH matched_creator AS (
      SELECT
        cp.id, cp.username, cp.display_name, cp.avatar_url, cp.website_url, cp.bio,
        cp.profile_status, cp.activity_status, cp.deleted_at,
        (ww_c.id IS NOT NULL) AS is_watchlisted,
        COALESCE(ww_c.is_paused, FALSE) AS is_paused,
        CASE
          WHEN ww_c.id IS NULL THEN 'not_watched'
          WHEN ww_c.sweep_mode = 'full_sweep' THEN 'full_sweep'
          ELSE 'metrics_only'
        END AS watchlist_status,
        cp.monthly_reach,
        ${sql.unsafe(ceilingDelta('cp.monthly_reach', 'cp.delta_reach_24h'))} AS delta_reach_24h,
        cp.profile_views,
        ${sql.unsafe(ceilingDelta('cp.profile_views', 'cp.delta_views_24h'))} AS delta_views_24h,
        cp.total_pins, cp.delta_pins_24h, cp.total_boards, cp.delta_boards_24h,
        cp.follower_count, cp.following_count,
        (
          SELECT CASE
            WHEN COUNT(*) >= 2
            THEN (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[1]
               - (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[2]
            ELSE NULL
          END
          FROM (
            SELECT recorded_date, follower_count FROM competitor_history_snapshots
            WHERE competitor_id = cp.id AND follower_count IS NOT NULL
            ORDER BY recorded_date DESC LIMIT 2
          ) chs
        ) AS delta_followers_24h,
        (
          SELECT COUNT(DISTINCT wctp_cnt.pin_id)::int
          FROM workspace_creator_tracked_pins wctp_cnt
          WHERE wctp_cnt.competitor_id = cp.id AND wctp_cnt.is_active = TRUE
            AND (${cleanWid}::int IS NULL OR wctp_cnt.workspace_id = ${cleanWid})
        ) AS workspace_tracked_pins,
        EXISTS (
          SELECT 1 FROM workspace_creator_tracked_pins wctp_pin
          WHERE wctp_pin.competitor_id = cp.id AND wctp_pin.pin_id = ${cleanPinId} AND wctp_pin.is_active = TRUE
            AND (${cleanWid}::int IS NULL OR wctp_pin.workspace_id = ${cleanWid})
        ) AS is_creator_tracked_pin,
        (${fullSweepSql}) AS _has_full_sweep,
        cp.last_synced_at, cp.metadata
      FROM competitor_profiles cp
      JOIN (
        SELECT ${sql.unsafe(PINNER_PRIORITY1_SQL)} AS username, 1 AS priority
        FROM public.universal_master_pins WHERE pin_id = ${cleanPinId}
        UNION ALL
        SELECT ${sql.unsafe(ORIGIN_PRIORITY2_SQL)} AS username, 2 AS priority
        FROM public.universal_master_pins WHERE pin_id = ${cleanPinId}
        UNION ALL
        SELECT ${sql.unsafe(cleanAt('cp_wctp.username'))} AS username, 3 AS priority
        FROM public.workspace_creator_tracked_pins wctp
        JOIN public.competitor_profiles cp_wctp ON cp_wctp.id = wctp.competitor_id
        WHERE wctp.pin_id = ${cleanPinId} AND wctp.is_active = TRUE
          AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
        UNION ALL
        SELECT ${sql.unsafe(cleanAt('cgn_pc.creator_username'))} AS username, 4 AS priority
        FROM public.candidate_graph_nodes cgn_pc
        WHERE NOT EXISTS (SELECT 1 FROM public.universal_master_pins ump_chk WHERE ump_chk.pin_id = ${cleanPinId})
          AND cgn_pc.candidate_pin_id = ${cleanPinId}
          AND ${ownsPassiveSeedSql}
      ) pc ON ${sql.unsafe(normAt('cp.username'))} = ${sql.unsafe(normAt('pc.username'))}
      LEFT JOIN workspace_watchlist ww_c
        ON ww_c.workspace_id = ${effectiveWatchlistWid} AND ww_c.entity_type = 'creator' AND LOWER(ww_c.entity_key) = LOWER(cp.username)
      WHERE pc.username IS NOT NULL AND btrim(pc.username) <> ''
        AND ${ownsCreatorSql}
      ORDER BY pc.priority ASC, cp.last_synced_at DESC NULLS LAST, cp.id ASC
      LIMIT 1
    ),
    creator_pins AS (
      SELECT DISTINCT pin_id FROM (
        SELECT cbp_c.pin_id
        FROM matched_creator mc
        JOIN competitor_board_pins cbp_c ON mc._has_full_sweep = TRUE AND cbp_c.competitor_id = mc.id
        UNION ALL
        SELECT ump_c.pin_id
        FROM matched_creator mc
        JOIN universal_master_pins ump_c
          ON ${sql.unsafe(normAt('ump_c.creator_username'))} = LOWER(mc.username)
         AND ${scopePinFilterSql}
      ) c_pins
    ),
    ${buildWorkspacePinAdmissionAnchorsCteSql(sql, {
      wid: cleanWid,
      pinIdsCteName: 'creator_pins',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_creator_anchors',
      includeCrawledGraphSeeds: true,
      includeCampaignFullSweepCreators: true
    })},
    ws_creator_pins AS (
      SELECT
        COUNT(*)::int AS workspace_held_pins,
        ROUND(COALESCE(SUM(CASE WHEN COALESCE(ws_vel.daily_save_velocity, 0) > 0 THEN ws_vel.daily_save_velocity ELSE 0 END), 0)::numeric, 2)::double precision AS pin_saves_velocity_24h,
        COALESCE(SUM(COALESCE(ws_vel.delta_saves_24h, 0)), 0)::bigint AS pin_saves_gained_24h
      FROM creator_pins cp_p
      JOIN universal_master_pins ump_cp ON ump_cp.pin_id = cp_p.pin_id
      LEFT JOIN ws_creator_anchors wca ON wca.pin_id = cp_p.pin_id
      ${buildWorkspaceDailyVelocityLateralSql(sql, {
        pinIdExpr: 'cp_p.pin_id',
        umpAlias: 'ump_cp',
        anchorDateCol: 'wca.anchor_date',
        lateralAlias: 'ws_vel'
      })}
    )
    SELECT
      mc.id, mc.username, mc.display_name, mc.avatar_url, mc.website_url, mc.bio,
      mc.profile_status, mc.activity_status, mc.deleted_at, mc.is_watchlisted, mc.is_paused, mc.watchlist_status,
      mc.monthly_reach, mc.delta_reach_24h, mc.profile_views, mc.delta_views_24h,
      mc.total_pins, mc.delta_pins_24h, mc.total_boards, mc.delta_boards_24h,
      mc.follower_count, mc.following_count, mc.delta_followers_24h,
      mc.workspace_tracked_pins, mc.is_creator_tracked_pin,
      COALESCE(wcp.workspace_held_pins, 0)::int AS workspace_held_pins,
      COALESCE(wcp.pin_saves_velocity_24h, 0)::double precision AS pin_saves_velocity_24h,
      COALESCE(wcp.pin_saves_gained_24h, 0)::bigint AS pin_saves_gained_24h,
      mc.last_synced_at, mc.metadata,
      ocp.profile_json AS origin_creator_profile
    FROM matched_creator mc
    LEFT JOIN ws_creator_pins wcp ON TRUE
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object(
        'id', cp_oc.id, 'username', cp_oc.username, 'display_name', cp_oc.display_name,
        'avatar_url', cp_oc.avatar_url, 'follower_count', cp_oc.follower_count,
        'profile_status', cp_oc.profile_status, 'activity_status', cp_oc.activity_status,
        'deleted_at', cp_oc.deleted_at, 'metadata', cp_oc.metadata
      ) AS profile_json
      FROM public.universal_master_pins ump_oc
      JOIN public.competitor_profiles cp_oc ON LOWER(cp_oc.username) = ${sql.unsafe(ORIGIN_PROFILE_HANDLE_SQL)}
      WHERE ump_oc.pin_id = ${cleanPinId}
        AND LOWER(cp_oc.username) <> LOWER(mc.username)
        AND ${ownsOriginCreatorSql}
      LIMIT 1
    ) ocp ON TRUE;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  return rows?.[0] || null;
}

/**
 * Single-CTE fail-closed loader combining Dual-SERP rankings (`ksp.first_seen_at` included),
 * campaign provenance (`campaign_tracked_pins` + `workspace_newborn_pins` + SERP folders),
 * and `workspace_newborn_pins` overlay context.
 */
export async function loadPinSerpCampaignsAndNewborn(sql, cleanPinId, cleanWid, captureDbErr = null) {
  const rows = await sql`
    WITH ws_serp AS MATERIALIZED (
      SELECT
        ksp.keyword_id, tk.keyword AS keyword_name,
        ksp.rank_position, ksp.prev_rank_position,
        ksp.guest_rank_position, ksp.prev_guest_rank_position, ksp.last_known_guest_rank,
        ksp.serp_presence, ksp.guest_seen_count, ksp.is_displaced,
        ksp.last_known_rank, ksp.displaced_date, ksp.vacuum_opportunity_score,
        ksp.best_auth_rank, ksp.best_auth_rank_at, ksp.best_guest_rank, ksp.best_guest_rank_at,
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
    ${buildWorkspacePinAdmissionAnchorsCteSql(sql, {
      wid: cleanWid,
      pinIdsCteName: 'target_pin',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_pin_anchors',
      includeCrawledGraphSeeds: true,
      includeCampaignFullSweepCreators: true
    })},
    explicit_tracked AS (
      SELECT
        ctp.folder_id, ctp.workspace_id, kf.name AS folder_name, kf.color AS folder_color,
        ctp.source_type, ctp.source_ref, ctp.seed_query, ctp.added_at,
        NULL::text AS notes, 'tracked'::text AS membership_type, TRUE AS can_remove
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      WHERE ctp.pin_id = ${cleanPinId} AND ctp.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR ctp.workspace_id = ${cleanWid})
    ),
    wnp_live AS (
      SELECT
        wnp.folder_id, wnp.workspace_id, wnp.source_keyword_id, wnp.seed_query, wnp.stage, wnp.promoted_at,
        wnp.first_surface AS discovery_surface,
        COALESCE(wnp.promoted_at, wnp.updated_at, wnp.first_seen_at) AS added_at,
        wnp.metadata
      FROM workspace_newborn_pins wnp
      WHERE wnp.pin_id = ${cleanPinId} AND wnp.stage <> 'discarded'
        AND (${cleanWid}::int IS NULL OR wnp.workspace_id = ${cleanWid})
    ),
    newborn_campaigns AS (
      SELECT DISTINCT ON (nb.folder_id)
        nb.folder_id, kf.workspace_id, kf.name AS folder_name, kf.color AS folder_color,
        'newborn'::text AS source_type,
        COALESCE(NULLIF(BTRIM(nb.discovery_surface), ''), 'discover')::text AS source_ref,
        nb.seed_query, nb.added_at, NULL::text AS notes,
        CASE WHEN (nb.stage = 'promoted' OR nb.promoted_at IS NOT NULL) THEN 'newborn_promoted'::text ELSE 'newborn'::text END AS membership_type,
        TRUE AS can_remove, nb.discovery_surface, nb.stage
      FROM (
        SELECT w.folder_id, w.workspace_id, w.seed_query, w.stage, w.promoted_at, w.discovery_surface, w.added_at,
          CASE WHEN (w.stage = 'promoted' OR w.promoted_at IS NOT NULL) THEN 0 ELSE 1 END AS priority
        FROM wnp_live w WHERE w.folder_id IS NOT NULL
        UNION ALL
        SELECT kfi_nb.folder_id, w.workspace_id, w.seed_query, w.stage, w.promoted_at, w.discovery_surface, w.added_at, 2 AS priority
        FROM wnp_live w
        JOIN keyword_folder_items kfi_nb ON kfi_nb.workspace_id = w.workspace_id AND kfi_nb.keyword_id = w.source_keyword_id
        WHERE w.folder_id IS NULL AND w.source_keyword_id IS NOT NULL
        UNION ALL
        SELECT kfi_tk.folder_id, w.workspace_id, w.seed_query, w.stage, w.promoted_at, w.discovery_surface, w.added_at, 3 AS priority
        FROM wnp_live w
        JOIN tracked_keywords tk_nb ON LOWER(BTRIM(tk_nb.keyword)) IN (
          NULLIF(LOWER(BTRIM(COALESCE(w.seed_query, ''))), ''),
          NULLIF(LOWER(BTRIM(COALESCE(w.metadata->>'root_seed_query', ''))), '')
        )
        JOIN keyword_folder_items kfi_tk ON kfi_tk.workspace_id = w.workspace_id AND kfi_tk.keyword_id = tk_nb.id
        WHERE w.folder_id IS NULL AND w.source_keyword_id IS NULL
        UNION ALL
        SELECT kf_fb.id AS folder_id, w.workspace_id, w.seed_query, w.stage, w.promoted_at, w.discovery_surface, w.added_at, 4 AS priority
        FROM wnp_live w
        JOIN keyword_folders kf_fb
          ON kf_fb.workspace_id = w.workspace_id AND w.seed_query IS NOT NULL AND BTRIM(w.seed_query) <> ''
         AND LOWER(BTRIM(kf_fb.name)) = LOWER(BTRIM(w.seed_query))
        WHERE w.folder_id IS NULL
      ) nb
      JOIN keyword_folders kf ON kf.id = nb.folder_id AND kf.workspace_id = nb.workspace_id
      WHERE (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
      ORDER BY nb.folder_id ASC, nb.priority ASC, nb.added_at DESC NULLS LAST
    ),
    related_seed_campaigns AS (
      SELECT DISTINCT ON (rs.folder_id)
        rs.folder_id, kf.workspace_id, kf.name AS folder_name, kf.color AS folder_color,
        'related'::text AS source_type, COALESCE(rs.parent_seed_pin_id, 'pin_graph_seed')::text AS source_ref,
        NULL::text AS seed_query, rs.added_at, NULL::text AS notes,
        CASE WHEN rs.parent_seed_pin_id IS NOT NULL THEN 'related_child'::text ELSE 'related_seed'::text END AS membership_type,
        FALSE AS can_remove, rs.parent_seed_pin_id
      FROM (
        SELECT cpgs.folder_id, cpgs.workspace_id, NULL::text AS parent_seed_pin_id,
          COALESCE(cpgs.last_crawled_at, cpgs.created_at) AS added_at, 0 AS priority
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.seed_pin_id = ${cleanPinId}
          AND (${cleanWid}::int IS NULL OR cpgs.workspace_id = ${cleanWid})
        UNION ALL
        SELECT cpgs.folder_id, cpgs.workspace_id,
          cgn_p.seed_pin_id AS parent_seed_pin_id,
          COALESCE(cgn_p.extracted_at, cpgs.last_crawled_at, cpgs.created_at) AS added_at, 1 AS priority
        FROM candidate_graph_nodes cgn_p
        JOIN campaign_pin_graph_seeds cpgs
          ON cpgs.seed_pin_id = cgn_p.seed_pin_id
          AND (${cleanWid}::int IS NULL OR cpgs.workspace_id = ${cleanWid})
        WHERE cgn_p.candidate_pin_id = ${cleanPinId}
          AND cgn_p.seed_pin_id <> ${cleanPinId}
      ) rs
      JOIN keyword_folders kf ON kf.id = rs.folder_id AND kf.workspace_id = rs.workspace_id
      WHERE (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
      ORDER BY rs.folder_id ASC, rs.priority ASC, rs.added_at DESC NULLS LAST
    ),
    serp_cluster_folders AS (
      SELECT
        kf.id AS folder_id, kf.workspace_id, kf.name AS folder_name, kf.color AS folder_color,
        CASE WHEN BOOL_OR(ws.is_displaced = FALSE AND (ws.rank_position >= 1 OR ws.guest_rank_position >= 1)) THEN 'serp' ELSE 'vault' END AS source_type,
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
      SELECT et.folder_id, et.workspace_id, et.folder_name, et.folder_color, et.source_type, et.source_ref, et.seed_query, et.added_at, et.notes,
        et.membership_type, et.can_remove, COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank, nc.discovery_surface,
        COALESCE(rsc.parent_seed_pin_id, CASE WHEN et.source_type = 'related' AND et.source_ref ~ '^[0-9]{10,30}$' THEN et.source_ref ELSE NULL END) AS parent_seed_pin_id,
        nc.stage
      FROM explicit_tracked et
      LEFT JOIN serp_cluster_folders scf ON scf.folder_id = et.folder_id
      LEFT JOIN newborn_campaigns nc ON nc.folder_id = et.folder_id
      LEFT JOIN related_seed_campaigns rsc ON rsc.folder_id = et.folder_id
      UNION ALL
      SELECT np.folder_id, np.workspace_id, np.folder_name, np.folder_color, np.source_type, np.source_ref, np.seed_query, np.added_at, np.notes,
        np.membership_type, np.can_remove, COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank,
        np.discovery_surface, rsc.parent_seed_pin_id, np.stage
      FROM newborn_campaigns np
      LEFT JOIN serp_cluster_folders scf ON scf.folder_id = np.folder_id
      LEFT JOIN related_seed_campaigns rsc ON rsc.folder_id = np.folder_id
      WHERE NOT EXISTS (SELECT 1 FROM explicit_tracked et_ex WHERE et_ex.folder_id = np.folder_id)
      UNION ALL
      SELECT rsc.folder_id, rsc.workspace_id, rsc.folder_name, rsc.folder_color, rsc.source_type, rsc.source_ref, rsc.seed_query, rsc.added_at, rsc.notes,
        rsc.membership_type, rsc.can_remove, COALESCE(scf.keyword_count, 0)::int AS keyword_count, scf.best_rank,
        NULL::text AS discovery_surface, rsc.parent_seed_pin_id, NULL::text AS stage
      FROM related_seed_campaigns rsc
      LEFT JOIN serp_cluster_folders scf ON scf.folder_id = rsc.folder_id
      WHERE NOT EXISTS (SELECT 1 FROM explicit_tracked et_ex2 WHERE et_ex2.folder_id = rsc.folder_id)
        AND NOT EXISTS (SELECT 1 FROM newborn_campaigns nc_ex2 WHERE nc_ex2.folder_id = rsc.folder_id)
      UNION ALL
      SELECT scf.folder_id, scf.workspace_id, scf.folder_name, scf.folder_color, scf.source_type, NULL::text AS source_ref, NULL::text AS seed_query,
        scf.latest_seen_at AS added_at, NULL::text AS notes, 'cluster_serp'::text AS membership_type, FALSE AS can_remove,
        scf.keyword_count, scf.best_rank, NULL::text AS discovery_surface, NULL::text AS parent_seed_pin_id, NULL::text AS stage
      FROM serp_cluster_folders scf
      WHERE NOT EXISTS (SELECT 1 FROM explicit_tracked et2 WHERE et2.folder_id = scf.folder_id)
        AND NOT EXISTS (SELECT 1 FROM newborn_campaigns np2 WHERE np2.folder_id = scf.folder_id)
        AND NOT EXISTS (SELECT 1 FROM related_seed_campaigns rsc2 WHERE rsc2.folder_id = scf.folder_id)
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
        ksdh.keyword_id, tk_d.keyword AS keyword_name, ksdh.recorded_date::text AS recorded_date,
        ksdh.auth_rank, ksdh.guest_rank, ksdh.pin_id, ksdh.image_signature, ksdh.recorded_at
      FROM keyword_serp_daily_history ksdh
      LEFT JOIN tracked_keywords tk_d ON tk_d.id = ksdh.keyword_id
      LEFT JOIN universal_master_pins ump_dh ON ump_dh.pin_id = ${cleanPinId}
      WHERE (${cleanWid}::int IS NULL OR ksdh.workspace_id = ${cleanWid})
        AND (
          ksdh.pin_id = ${cleanPinId}
          OR (ump_dh.image_signature IS NOT NULL AND ksdh.image_signature = ump_dh.image_signature)
        )
      ORDER BY ksdh.recorded_date DESC, COALESCE(ksdh.auth_rank, ksdh.guest_rank) ASC NULLS LAST
      LIMIT 120
    ),
    popular_pins_hist AS (
      SELECT
        kpph.keyword_id, tk_p.keyword AS keyword_name, kpph.country, kpph.recorded_date::text AS recorded_date,
        kpph.slot_rank, kpph.image_signature, kpph.resolved_pin_id, kpph.recorded_at
      FROM keyword_popular_pins_history kpph
      LEFT JOIN tracked_keywords tk_p ON tk_p.id = kpph.keyword_id
      LEFT JOIN universal_master_pins ump_ph ON ump_ph.pin_id = ${cleanPinId}
      WHERE (
          kpph.resolved_pin_id = ${cleanPinId}
          OR (ump_ph.image_signature IS NOT NULL AND kpph.image_signature = ump_ph.image_signature)
        )
        AND (${cleanWid}::int IS NULL OR EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_p JOIN keyword_folders kf_p ON kf_p.id = kfi_p.folder_id
          WHERE kfi_p.keyword_id = kpph.keyword_id AND kfi_p.workspace_id = ${cleanWid} AND kf_p.workspace_id = ${cleanWid}
        ) OR EXISTS (
          SELECT 1 FROM workspace_keywords wk_p WHERE wk_p.workspace_id = ${cleanWid} AND wk_p.keyword_id = kpph.keyword_id
        ))
      ORDER BY kpph.recorded_date DESC, kpph.slot_rank ASC
      LIMIT 120
    )
    SELECT
      COALESCE((SELECT jsonb_agg(to_jsonb(ws) ORDER BY ws.is_displaced ASC, COALESCE(ws.rank_position, ws.guest_rank_position) ASC NULLS LAST, ws.keyword_id ASC) FROM ws_serp ws), '[]'::jsonb) AS serp_json,
      COALESCE((SELECT jsonb_agg(to_jsonb(ac) ORDER BY ac.can_remove DESC, ac.added_at DESC NULLS LAST, ac.folder_id ASC) FROM all_campaigns ac), '[]'::jsonb) AS campaigns_json,
      (SELECT to_jsonb(nc) FROM newborn_ctx nc LIMIT 1) AS newborn_json,
      COALESCE((SELECT jsonb_agg(to_jsonb(dsh) ORDER BY dsh.recorded_date DESC, COALESCE(dsh.auth_rank, dsh.guest_rank) ASC NULLS LAST) FROM daily_serp_hist dsh), '[]'::jsonb) AS daily_serp_history_json,
      COALESCE((SELECT jsonb_agg(to_jsonb(pph) ORDER BY pph.recorded_date DESC, pph.slot_rank ASC) FROM popular_pins_hist pph), '[]'::jsonb) AS popular_pins_history_json;
  `.catch((err) => {
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  if (!row) {
    return {
      serpRows: [],
      trackedCampaignRows: [],
      newbornContextRow: null,
      dailySerpHistoryRows: [],
      popularPinsHistoryRows: []
    };
  }
  return {
    serpRows: parseJsonArray(row.serp_json),
    trackedCampaignRows: parseJsonArray(row.campaigns_json),
    newbornContextRow: parseJsonObject(row.newborn_json),
    dailySerpHistoryRows: parseJsonArray(row.daily_serp_history_json),
    popularPinsHistoryRows: parseJsonArray(row.popular_pins_history_json)
  };
}
