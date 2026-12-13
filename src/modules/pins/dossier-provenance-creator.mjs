/**
 * src/modules/pins/dossier-provenance-creator.mjs
 *
 * Extracted fail-closed creator summary SQL loader for `/pin/:id` (`< 220 LOC`).
 * Re-exported via `src/modules/pins/dossier-provenance-queries.mjs`.
 *
 * Guarantees:
 * - Prioritizes `Saved by` (`pinner_username`) before distinct `origin_creator_username`
 *   and never falls back to `domain_official_user` (eliminating cross-role identity bleed)
 * - Projects `cp.activity_status` and optional workspace-owned distinct `origin_creator_profile`
 *   in the exact same single SQL roundtrip
 * - Recognizes both Personal Watchlist `full_sweep` AND active campaign
 *   `folder_competitor_items.tracking_mode = 'full_sweep'` via `creatorHasFullSweepModeSql`
 * - Anchors creator card pin velocity strictly via `workspace-velocity-sql.mjs`
 *   with `includeCampaignFullSweepCreators: true` and `includeCrawledGraphSeeds: true`
 * - Resolves passive `candidate_graph_nodes` creator handles within the same query (`priority = 4`)
 * - Suppresses `10,000,001` (`10M+`) ceiling deltas on both endpoints for creator reach/views
 */

import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { creatorHasFullSweepModeSql } from '../creators/creator-velocity-anchor-sql.mjs';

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
        cp.activity_status,
        (ww_c.id IS NOT NULL) AS is_watchlisted,
        COALESCE(ww_c.is_paused, FALSE) AS is_paused,
        CASE
          WHEN ww_c.id IS NULL THEN 'not_watched'
          WHEN ww_c.sweep_mode = 'full_sweep' THEN 'full_sweep'
          ELSE 'metrics_only'
        END AS watchlist_status,
        cp.monthly_reach,
        CASE
          WHEN COALESCE(cp.monthly_reach, 0) = 10000001
            OR (COALESCE(cp.monthly_reach, 0) - COALESCE(cp.delta_reach_24h, 0)) = 10000001
            THEN 0
          ELSE cp.delta_reach_24h
        END AS delta_reach_24h,
        cp.profile_views,
        CASE
          WHEN COALESCE(cp.profile_views, 0) = 10000001
            OR (COALESCE(cp.profile_views, 0) - COALESCE(cp.delta_views_24h, 0)) = 10000001
            THEN 0
          ELSE cp.delta_views_24h
        END AS delta_views_24h,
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
        SELECT COALESCE(
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(pinner_username, ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'pinner'->>'username', ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(origin_creator_username, ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'native_creator'->>'username', ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'origin_pinner'->>'username', ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')), '')
        ) AS username, 1 AS priority
        FROM public.universal_master_pins WHERE pin_id = ${cleanPinId}
        UNION ALL
        SELECT COALESCE(
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(origin_creator_username, ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'native_creator'->>'username', ''), '@', '')), ''),
          NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(metadata->'origin_pinner'->>'username', ''), '@', '')), ''),
          CASE WHEN COALESCE(is_repin, FALSE) = FALSE
            THEN NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')), '')
            ELSE NULL
          END
        ) AS username, 2 AS priority
        FROM public.universal_master_pins WHERE pin_id = ${cleanPinId}
        UNION ALL
        SELECT NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(cp_wctp.username, ''), '@', '')), '') AS username, 3 AS priority
        FROM public.workspace_creator_tracked_pins wctp
        JOIN public.competitor_profiles cp_wctp ON cp_wctp.id = wctp.competitor_id
        WHERE wctp.pin_id = ${cleanPinId} AND wctp.is_active = TRUE
          AND (${cleanWid}::int IS NULL OR wctp.workspace_id = ${cleanWid})
        UNION ALL
        SELECT NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(cgn_pc.creator_username, ''), '@', '')), '') AS username, 4 AS priority
        FROM public.candidate_graph_nodes cgn_pc
        WHERE NOT EXISTS (SELECT 1 FROM public.universal_master_pins ump_chk WHERE ump_chk.pin_id = ${cleanPinId})
          AND cgn_pc.candidate_pin_id = ${cleanPinId}
          AND ${ownsPassiveSeedSql}
      ) pc ON LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(pc.username, ''), '@', '')))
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
          ON LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump_c.creator_username, ''), '@', ''))) = LOWER(mc.username)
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
      mc.activity_status,
      mc.is_watchlisted, mc.is_paused, mc.watchlist_status,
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
        'id', cp_oc.id,
        'username', cp_oc.username,
        'display_name', cp_oc.display_name,
        'avatar_url', cp_oc.avatar_url,
        'follower_count', cp_oc.follower_count,
        'activity_status', cp_oc.activity_status,
        'metadata', cp_oc.metadata
      ) AS profile_json
      FROM public.universal_master_pins ump_oc
      JOIN public.competitor_profiles cp_oc
        ON LOWER(cp_oc.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(
          NULLIF(BTRIM(ump_oc.origin_creator_username), ''),
          NULLIF(BTRIM(ump_oc.metadata->'native_creator'->>'username'), ''),
          NULLIF(BTRIM(ump_oc.metadata->'origin_pinner'->>'username'), ''),
          ''
        ), '@', '')))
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
