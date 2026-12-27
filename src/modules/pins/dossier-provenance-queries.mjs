/**
 * src/modules/pins/dossier-provenance-queries.mjs
 *
 * Fail-closed read-only provenance SQL loaders for `/pin/:id` (`< 220 LOC`):
 * - `loadPinCreatorProfileRow`: Single-roundtrip creator summary prioritizing `Saved by`
 *   (`pinner_username`) before `origin_creator_username` (zero `domain_official_user` bleed),
 *   projecting `cp.profile_status` + `origin_creator_profile`, anchored via `workspace-velocity-sql.mjs`,
 *   with `10,000,001` ceiling delta suppression and K2 `liveMasterPinPredicateSql`.
 * - `loadPinSerpCampaignsAndNewborn`: Single-CTE loader using K1 `buildPinCampaignMembershipsSql`
 *   and 2-branch SARGable `UNION` history queries (`dossier-serp-history-sql.mjs`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { parseJsonArray, parseJsonObject } from '../../utils.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { creatorHasFullSweepModeSql } from '../creators/creator-velocity-anchor-sql.mjs';
import { buildPinSerpCampaignsAndNewbornSql } from './dossier-serp-history-sql.mjs';

const cleanAt = (expr) => `NULLIF(TRIM(BOTH FROM REPLACE(COALESCE(${expr}, ''), '@', '')), '')`;
const normAt = (expr) => `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(${expr}, ''), '@', '')))`;
const ceilingDelta = (col, deltaCol) => `CASE WHEN COALESCE(${col}, 0) IN (10000000, 10000001) OR (COALESCE(${col}, 0) - COALESCE(${deltaCol}, 0)) IN (10000000, 10000001) THEN NULL::bigint ELSE ${deltaCol} END`;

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
        cp.profile_status, cp.deleted_at,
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
            WHEN COUNT(*) < 2
              OR COALESCE(cp.follower_count, 0) IN (10000000, 10000001)
              OR (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[1] IN (10000000, 10000001)
              OR (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[2] IN (10000000, 10000001)
            THEN NULL::bigint
            ELSE (
              (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[1]::bigint
              - (ARRAY_AGG(chs.follower_count ORDER BY chs.recorded_date DESC))[2]::bigint
            )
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
        SELECT cp_wctp.username AS username, 3 AS priority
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
      ) pc ON cp.username = ${sql.unsafe(normAt('pc.username'))}
      LEFT JOIN workspace_watchlist ww_c
        ON ww_c.workspace_id = ${effectiveWatchlistWid} AND ww_c.entity_type = 'creator' AND ww_c.entity_key = cp.username
      WHERE pc.username IS NOT NULL AND btrim(pc.username) <> ''
        AND COALESCE(cp.profile_status, 'active') <> 'removed_404'
        AND cp.deleted_at IS NULL
        AND ${ownsCreatorSql}
      ORDER BY pc.priority ASC, cp.last_synced_at DESC NULLS LAST, cp.id ASC
      LIMIT 1
    ),
    newborn_reach_fallback AS (
      SELECT
        0::int AS id,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(
          NULLIF(BTRIM(wnp.metadata->>'effective_creator_username'), ''),
          (SELECT ${sql.unsafe(PINNER_PRIORITY1_SQL)} FROM public.universal_master_pins WHERE pin_id = ${cleanPinId} LIMIT 1),
          ''
        ), '@', ''))) AS username,
        NULL::text AS display_name, NULL::text AS avatar_url, NULL::text AS website_url, NULL::text AS bio,
        'active'::text AS profile_status, NULL::timestamptz AS deleted_at,
        FALSE AS is_watchlisted, FALSE AS is_paused, 'not_watched'::text AS watchlist_status,
        CASE WHEN (wnp.metadata->>'creator_monthly_reach') ~ '^\d+(\.\d+)?$' THEN ROUND((wnp.metadata->>'creator_monthly_reach')::numeric)::bigint ELSE NULL::bigint END AS monthly_reach,
        NULL::bigint AS delta_reach_24h,
        CASE WHEN (wnp.metadata->>'creator_profile_views') ~ '^\d+(\.\d+)?$' THEN ROUND((wnp.metadata->>'creator_profile_views')::numeric)::bigint ELSE NULL::bigint END AS profile_views,
        NULL::bigint AS delta_views_24h,
        CASE WHEN COALESCE(wnp.metadata->>'creator_pin_count', wnp.metadata->>'pinner_pin_count') ~ '^\d+(\.\d+)?$' THEN LEAST(2147483647, ROUND(COALESCE(wnp.metadata->>'creator_pin_count', wnp.metadata->>'pinner_pin_count')::numeric))::integer ELSE NULL::integer END AS total_pins,
        NULL::integer AS delta_pins_24h, NULL::integer AS total_boards, NULL::integer AS delta_boards_24h,
        CASE WHEN COALESCE(wnp.metadata->>'effective_creator_followers', wnp.metadata->>'pinner_followers') ~ '^\d+(\.\d+)?$' THEN LEAST(2147483647, ROUND(COALESCE(wnp.metadata->>'effective_creator_followers', wnp.metadata->>'pinner_followers')::numeric))::integer ELSE NULL::integer END AS follower_count,
        NULL::integer AS following_count, NULL::bigint AS delta_followers_24h,
        0::int AS workspace_tracked_pins, FALSE AS is_creator_tracked_pin, FALSE AS _has_full_sweep,
        wnp.updated_at AS last_synced_at, COALESCE(wnp.metadata, '{}'::jsonb) AS metadata
      FROM public.workspace_newborn_pins wnp
      WHERE wnp.pin_id = ${cleanPinId}
        AND wnp.workspace_id = COALESCE(${cleanWid}::int, ${effectiveWatchlistWid}::int)
        AND (
          NULLIF(BTRIM(wnp.metadata->>'creator_monthly_reach'), '') IS NOT NULL
          OR NULLIF(BTRIM(wnp.metadata->>'creator_profile_views'), '') IS NOT NULL
          OR NULLIF(BTRIM(COALESCE(wnp.metadata->>'effective_creator_followers', wnp.metadata->>'pinner_followers')), '') IS NOT NULL
        )
      ORDER BY wnp.updated_at DESC NULLS LAST
      LIMIT 1
    ),
    effective_creator AS (
      SELECT
        mc.id, mc.username, mc.display_name, mc.avatar_url, mc.website_url, mc.bio,
        mc.profile_status, mc.deleted_at, mc.is_watchlisted, mc.is_paused, mc.watchlist_status,
        CASE WHEN mc.monthly_reach IS NULL OR (mc.monthly_reach = 0 AND mc.last_synced_at IS NULL) THEN COALESCE(nrf.monthly_reach, mc.monthly_reach) ELSE mc.monthly_reach END AS monthly_reach,
        mc.delta_reach_24h,
        CASE WHEN mc.profile_views IS NULL OR (mc.profile_views = 0 AND mc.last_synced_at IS NULL) THEN COALESCE(nrf.profile_views, mc.profile_views) ELSE mc.profile_views END AS profile_views,
        mc.delta_views_24h,
        COALESCE(NULLIF(mc.total_pins, 0), nrf.total_pins, mc.total_pins) AS total_pins,
        mc.delta_pins_24h, mc.total_boards, mc.delta_boards_24h,
        CASE WHEN mc.follower_count IS NULL OR (mc.follower_count = 0 AND mc.last_synced_at IS NULL) THEN COALESCE(nrf.follower_count, mc.follower_count) ELSE mc.follower_count END AS follower_count,
        mc.following_count, mc.delta_followers_24h,
        mc.workspace_tracked_pins, mc.is_creator_tracked_pin, mc._has_full_sweep,
        COALESCE(mc.last_synced_at, nrf.last_synced_at) AS last_synced_at, mc.metadata
      FROM matched_creator mc
      LEFT JOIN newborn_reach_fallback nrf ON nrf.username = mc.username
      UNION ALL
      SELECT nrf.*
      FROM newborn_reach_fallback nrf
      WHERE NOT EXISTS (SELECT 1 FROM matched_creator)
        AND NULLIF(BTRIM(nrf.username), '') IS NOT NULL
    ),
    creator_pins AS (
      SELECT DISTINCT pin_id FROM (
        SELECT cbp_c.pin_id
        FROM effective_creator mc
        JOIN competitor_board_pins cbp_c ON mc.id > 0 AND mc._has_full_sweep = TRUE AND cbp_c.competitor_id = mc.id
        UNION ALL
        SELECT ump_c.pin_id
        FROM effective_creator mc
        JOIN universal_master_pins ump_c
          ON mc.id > 0
         AND ${sql.unsafe(normAt('ump_c.creator_username'))} = mc.username
         AND ${liveMasterPinPredicateSql(sql, 'ump_c')}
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
      mc.profile_status, mc.deleted_at, mc.is_watchlisted, mc.is_paused, mc.watchlist_status,
      mc.monthly_reach, mc.delta_reach_24h, mc.profile_views, mc.delta_views_24h,
      mc.total_pins, mc.delta_pins_24h, mc.total_boards, mc.delta_boards_24h,
      mc.follower_count, mc.following_count, mc.delta_followers_24h,
      mc.workspace_tracked_pins, mc.is_creator_tracked_pin,
      COALESCE(wcp.workspace_held_pins, 0)::int AS workspace_held_pins,
      COALESCE(wcp.pin_saves_velocity_24h, 0)::double precision AS pin_saves_velocity_24h,
      COALESCE(wcp.pin_saves_gained_24h, 0)::bigint AS pin_saves_gained_24h,
      mc.last_synced_at, mc.metadata,
      ocp.profile_json AS origin_creator_profile
    FROM effective_creator mc
    LEFT JOIN ws_creator_pins wcp ON mc.id > 0
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object(
        'id', cp_oc.id, 'username', cp_oc.username, 'display_name', cp_oc.display_name,
        'avatar_url', cp_oc.avatar_url, 'follower_count', cp_oc.follower_count,
        'profile_status', cp_oc.profile_status,
        'deleted_at', cp_oc.deleted_at, 'metadata', cp_oc.metadata
      ) AS profile_json
      FROM public.universal_master_pins ump_oc
      JOIN public.competitor_profiles cp_oc ON cp_oc.username = ${sql.unsafe(ORIGIN_PROFILE_HANDLE_SQL)}
      WHERE ump_oc.pin_id = ${cleanPinId}
        AND cp_oc.username <> mc.username
        AND ${ownsOriginCreatorSql}
      LIMIT 1
    ) ocp ON TRUE;
  `.catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
    if (typeof captureDbErr === 'function') captureDbErr(err);
    return [];
  });

  return rows?.[0] || null;
}

/**
 * Single-CTE fail-closed loader combining Dual-SERP rankings, K1 campaign provenance,
 * 2-branch SARGable history, and `workspace_newborn_pins` overlay context.
 */
export async function loadPinSerpCampaignsAndNewborn(sql, cleanPinId, cleanWid, captureDbErr = null) {
  const rows = await buildPinSerpCampaignsAndNewbornSql(sql, cleanPinId, cleanWid).catch((err) => {
    if (isFatalPgSqlError(err)) throw err;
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
