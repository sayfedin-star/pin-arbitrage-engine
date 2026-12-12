/**
 * src/modules/pulse/pulse-queries-creators.mjs
 *
 * Extracted creator & winner SQL queries for the Rising Pins Pulse engine
 * (`< 485 LOC`, strictly re-exported by `src/modules/pulse/pulse-queries.mjs`).
 */

import { activeCreatorFolderFilterSql } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
import { buildPulseWorkspaceVelocitySql } from './pulse-queries-kpis.mjs';

export { queryWinnersAndDomains } from './pulse-queries-winners.mjs';

const decodePulseText = (v) => (typeof v === 'string' && v ? decodeHtmlEntities(v) : (v ?? ''));
const sanitizePulseDestUrl = (v) => (typeof v === 'string' && v ? (sanitizeDestinationUrl(v) || '') : '');
const sanitizePulseImgUrl = (v) => (typeof v === 'string' && v ? (sanitizeHttpUrl(v, { allowRelative: false }) || '') : '');

/**
 * Query 6: Top 120 Surging Competitor & Creator Pins (active full_sweep creators + workspace tracked creator pins)
 * Strictly enforces repin exclusion (`is_repin = FALSE`), active non-paused campaigns, Wave-1 save-only velocity.
 */
export async function queryViralCreatorPins(sql, folderIdNum, wid = 1, windowParam = '24h') {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const activeKfScope = activeCreatorFolderFilterSql(sql, 'kf_scope');
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid: safeWid,
    pinIdsCteName: 'scoped_creator_pins',
    anchorCteName: 'pa',
    windowParam
  });

  const q = sqlFrag`
    WITH scoped_creator_pins AS MATERIALIZED (
      SELECT pin_id, MIN(competitor_id) AS competitor_id, MIN(entry_ts) AS ws_anchor_ts
      FROM (
        SELECT cbp.pin_id, cbp.competitor_id, COALESCE(ww_fs.created_at, cbp.discovered_at) AS entry_ts
        FROM workspace_watchlist ww_fs
        JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
        WHERE ${folderIdNum}::int IS NULL
          AND ww_fs.workspace_id = ${safeWid}
          AND ww_fs.entity_type = 'creator'
          AND ww_fs.sweep_mode = 'full_sweep'
          AND ww_fs.is_paused = FALSE
        UNION ALL
        SELECT cbp.pin_id, cbp.competitor_id, COALESCE(ww_fs.created_at, fci.added_at, cbp.discovered_at) AS entry_ts
        FROM folder_competitor_items fci
        JOIN keyword_folders kf_scope ON kf_scope.id = fci.folder_id AND kf_scope.workspace_id = ${safeWid}
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        JOIN workspace_watchlist ww_fs
          ON ww_fs.workspace_id = ${safeWid}
         AND ww_fs.entity_type = 'creator'
         AND ww_fs.sweep_mode = 'full_sweep'
         AND ww_fs.is_paused = FALSE
         AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
        WHERE fci.workspace_id = ${safeWid}
          AND fci.is_active = TRUE
          AND ${activeKfScope}
          AND (${folderIdNum}::int IS NULL OR fci.folder_id = ${folderIdNum}::int)
        UNION ALL
        SELECT wctp.pin_id, wctp.competitor_id, wctp.enrolled_at AS entry_ts
        FROM workspace_creator_tracked_pins wctp
        WHERE ${folderIdNum}::int IS NULL
          AND wctp.workspace_id = ${safeWid}
          AND wctp.is_active = TRUE
      ) raw_cp
      GROUP BY pin_id
    ),
    ${vel.anchorsCteSql}
    SELECT
      ump.pin_id,
      COALESCE(NULLIF(ump.title, ''), '') AS title,
      LEFT(COALESCE(NULLIF(ump.description, ''), ''), 120) AS description,
      LEFT(COALESCE(NULLIF(ump.alt_text, ''), ''), 120) AS alt_text,
      COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
      COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
      COALESCE(NULLIF(ump.domain, ''), '') AS domain,
      ump.clean_domain,
      COALESCE(ump.is_linkless, FALSE) AS is_linkless,
      COALESCE(ump.is_repin, FALSE) AS is_repin,
      COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
      COALESCE(cp.username, ump.creator_username, '') AS creator_username,
      ump.save_count,
      ump.repin_count,
      ump.is_hydrated,
      ${vel.selectColumnsSql},
      ump.created_at_pinterest,
      COALESCE(NULLIF(ump.visual_annotations, '[]'::jsonb), '[]'::jsonb) AS visual_annotations,
      ${vel.winGainExpr} AS window_sort_gain
    FROM scoped_creator_pins sc
    JOIN universal_master_pins ump ON ump.pin_id = sc.pin_id
    LEFT JOIN competitor_profiles cp ON cp.id = sc.competitor_id
    ${vel.joinSql}
    WHERE COALESCE(ump.is_repin, FALSE) = FALSE
      AND ${liveMasterPinPredicateSql(sql, 'ump')}
      AND ump.is_hydrated = TRUE
      AND COALESCE(NULLIF(ump.image_url, ''), '') <> ''
      AND ${vel.winGainExpr} > 0
    ORDER BY ${vel.winGainExpr} DESC NULLS LAST, ump.save_count DESC NULLS LAST
    LIMIT 120;
  `;

  const rows = await execComposedSql(sql, q.strings, ...q.values);
  return (Array.isArray(rows) ? rows : []).map((r) => markWireDecoded({
    ...r,
    title: decodePulseText(r.title),
    description: decodePulseText(r.description),
    alt_text: decodePulseText(r.alt_text),
    board_name: decodePulseText(r.board_name),
    destination_url: sanitizePulseDestUrl(r.destination_url),
    image_url: sanitizePulseImgUrl(r.image_url)
  }));
}

/**
 * Query 4: Breakout Creators with Historical Delta Fallbacks and Top 3 Workspace-Owned Driver Pins
 */
export async function queryBreakoutCreators(sql, folderIdNum, wid = 1) {
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const activeKfWs = activeCreatorFolderFilterSql(sql, 'kf_ws');
  const activeKfScope = activeCreatorFolderFilterSql(sql, 'kf_scope');
  const activeKfDriver = activeCreatorFolderFilterSql(sql, 'kf_drv');
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid: safeWid,
    pinIdsCteName: 'scoped_driver_pins',
    anchorCteName: 'pa',
    windowParam: '24h'
  });

  const q = sqlFrag`
    WITH snap_prev1d AS (
      SELECT competitor_id, monthly_reach AS prev_reach_1d, profile_views AS prev_views_1d
      FROM competitor_history_snapshots
      WHERE recorded_date = (NOW() AT TIME ZONE 'UTC')::date - 1
    ),
    snap_prev7d AS (
      SELECT competitor_id, monthly_reach AS prev_reach_7d, profile_views AS prev_views_7d
      FROM competitor_history_snapshots
      WHERE recorded_date = (NOW() AT TIME ZONE 'UTC')::date - 7
    ),
    active_creators AS (
      SELECT
        cprof.id,
        cprof.username,
        cprof.display_name,
        cprof.avatar_url,
        cprof.bio,
        cprof.website_url,
        COALESCE(cprof.monthly_reach, 0) AS monthly_reach,
        COALESCE(cprof.profile_views, 0) AS profile_views,
        COALESCE(cprof.total_pins, 0) AS total_pins,
        COALESCE(cprof.total_boards, 0) AS total_boards,
        COALESCE(cprof.follower_count, 0) AS follower_count,
        CASE
          WHEN COALESCE(cprof.monthly_reach, 0) >= 10000001 OR (COALESCE(cprof.monthly_reach, 0) - COALESCE(cprof.delta_reach_24h, 0)) >= 10000001 THEN 0
          ELSE COALESCE(cprof.delta_reach_24h, 0)
        END AS delta_reach_24h,
        CASE
          WHEN COALESCE(cprof.profile_views, 0) >= 10000001 OR (COALESCE(cprof.profile_views, 0) - COALESCE(cprof.delta_views_24h, 0)) >= 10000001 THEN 0
          ELSE COALESCE(cprof.delta_views_24h, 0)
        END AS delta_views_24h,
        CASE
          WHEN COALESCE(cprof.monthly_reach, 0) >= 10000001 OR (COALESCE(cprof.monthly_reach, 0) - COALESCE(cprof.reach_delta_7d, 0)) >= 10000001 THEN 0
          ELSE COALESCE(cprof.reach_delta_7d, 0)
        END AS reach_delta_7d,
        CASE
          WHEN COALESCE(cprof.profile_views, 0) >= 10000001 OR (COALESCE(cprof.profile_views, 0) - COALESCE(cprof.views_delta_7d, 0)) >= 10000001 THEN 0
          ELSE COALESCE(cprof.views_delta_7d, 0)
        END AS views_delta_7d,
        COALESCE(cprof.delta_pins_24h, 0) AS delta_pins_24h,
        cprof.last_synced_at,
        CASE
          WHEN COALESCE(cprof.monthly_reach, 0) >= 10000001 THEN 0
          WHEN COALESCE(cprof.delta_reach_24h, 0) <> 0 THEN
            CASE WHEN (COALESCE(cprof.monthly_reach, 0) - cprof.delta_reach_24h) >= 10000001 THEN 0 ELSE cprof.delta_reach_24h END
          WHEN COALESCE(cprof.monthly_reach, 0) > 0 AND sp1.prev_reach_1d IS NOT NULL AND sp1.prev_reach_1d > 0 AND sp1.prev_reach_1d < 10000001 THEN (COALESCE(cprof.monthly_reach, 0) - sp1.prev_reach_1d)
          ELSE 0
        END AS effective_delta_reach_24h,
        CASE
          WHEN COALESCE(cprof.profile_views, 0) >= 10000001 THEN 0
          WHEN COALESCE(cprof.delta_views_24h, 0) <> 0 THEN
            CASE WHEN (COALESCE(cprof.profile_views, 0) - cprof.delta_views_24h) >= 10000001 THEN 0 ELSE cprof.delta_views_24h END
          WHEN COALESCE(cprof.profile_views, 0) > 0 AND sp1.prev_views_1d IS NOT NULL AND sp1.prev_views_1d > 0 AND sp1.prev_views_1d < 10000001 THEN (COALESCE(cprof.profile_views, 0) - sp1.prev_views_1d)
          ELSE 0
        END AS effective_delta_views_24h,
        CASE
          WHEN COALESCE(cprof.monthly_reach, 0) >= 10000001 THEN 0
          WHEN COALESCE(cprof.reach_delta_7d, 0) <> 0 THEN
            CASE WHEN (COALESCE(cprof.monthly_reach, 0) - cprof.reach_delta_7d) >= 10000001 THEN 0 ELSE cprof.reach_delta_7d END
          WHEN COALESCE(cprof.monthly_reach, 0) > 0 AND sp7.prev_reach_7d IS NOT NULL AND sp7.prev_reach_7d > 0 AND sp7.prev_reach_7d < 10000001 THEN (COALESCE(cprof.monthly_reach, 0) - sp7.prev_reach_7d)
          ELSE 0
        END AS effective_reach_delta_7d,
        CASE
          WHEN COALESCE(cprof.profile_views, 0) >= 10000001 THEN 0
          WHEN COALESCE(cprof.views_delta_7d, 0) <> 0 THEN
            CASE WHEN (COALESCE(cprof.profile_views, 0) - cprof.views_delta_7d) >= 10000001 THEN 0 ELSE cprof.views_delta_7d END
          WHEN COALESCE(cprof.profile_views, 0) > 0 AND sp7.prev_views_7d IS NOT NULL AND sp7.prev_views_7d > 0 AND sp7.prev_views_7d < 10000001 THEN (COALESCE(cprof.profile_views, 0) - sp7.prev_views_7d)
          ELSE 0
        END AS effective_views_delta_7d
      FROM competitor_profiles cprof
      LEFT JOIN snap_prev1d sp1 ON sp1.competitor_id = cprof.id
      LEFT JOIN snap_prev7d sp7 ON sp7.competitor_id = cprof.id
      WHERE (COALESCE(cprof.monthly_reach, 0) > 0 OR COALESCE(cprof.profile_views, 0) > 0)
        AND NOT (COALESCE(cprof.monthly_reach, 0) = 1 AND COALESCE(cprof.profile_views, 0) = 1)
        AND (
          (${folderIdNum}::int IS NULL AND (
            EXISTS (
              SELECT 1 FROM folder_competitor_items fci_ws
              JOIN keyword_folders kf_ws ON kf_ws.id = fci_ws.folder_id AND kf_ws.workspace_id = fci_ws.workspace_id
              WHERE fci_ws.competitor_id = cprof.id
                AND kf_ws.workspace_id = ${safeWid}
                AND fci_ws.is_active = TRUE
                AND ${activeKfWs}
            )
            OR EXISTS (
              SELECT 1 FROM workspace_watchlist ww_ws
              WHERE ww_ws.workspace_id = ${safeWid} AND ww_ws.entity_type = 'creator' AND ww_ws.is_paused = FALSE AND LOWER(ww_ws.entity_key) = LOWER(cprof.username)
            )
            OR EXISTS (
              SELECT 1 FROM workspace_creator_tracked_pins wctp_ws
              WHERE wctp_ws.workspace_id = ${safeWid} AND wctp_ws.competitor_id = cprof.id AND wctp_ws.is_active = TRUE
            )
          ))
          OR EXISTS (
            SELECT 1 FROM folder_competitor_items fci
            JOIN keyword_folders kf_scope ON kf_scope.id = fci.folder_id AND kf_scope.workspace_id = fci.workspace_id
            WHERE fci.competitor_id = cprof.id
              AND fci.folder_id = ${folderIdNum}::int
              AND kf_scope.workspace_id = ${safeWid}
              AND fci.is_active = TRUE
              AND ${activeKfScope}
          )
        )
    ),
    top_creators AS (
      SELECT *
      FROM active_creators
      WHERE (effective_delta_reach_24h > 0 OR effective_reach_delta_7d > 0 OR monthly_reach > 0)
        AND NOT (monthly_reach = 1 AND profile_views = 1)
      ORDER BY
        effective_delta_reach_24h DESC NULLS LAST,
        effective_reach_delta_7d DESC NULLS LAST,
        monthly_reach DESC NULLS LAST
      LIMIT 60
    ),
    scoped_driver_pins AS MATERIALIZED (
      SELECT competitor_id, pin_id, MIN(entry_ts) AS ws_anchor_ts
      FROM (
        SELECT tc.id AS competitor_id, cbp.pin_id, COALESCE(ww_fs.created_at, cbp.discovered_at) AS entry_ts
        FROM top_creators tc
        JOIN workspace_watchlist ww_fs
          ON ww_fs.workspace_id = ${safeWid}
         AND ww_fs.entity_type = 'creator'
         AND ww_fs.sweep_mode = 'full_sweep'
         AND ww_fs.is_paused = FALSE
         AND LOWER(ww_fs.entity_key) = LOWER(tc.username)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = tc.id
        WHERE ${folderIdNum}::int IS NULL

        UNION ALL

        SELECT tc.id AS competitor_id, cbp.pin_id, COALESCE(ww_fs.created_at, fci.added_at, cbp.discovered_at) AS entry_ts
        FROM top_creators tc
        JOIN folder_competitor_items fci
          ON fci.competitor_id = tc.id
         AND fci.workspace_id = ${safeWid}
         AND fci.is_active = TRUE
         AND (${folderIdNum}::int IS NULL OR fci.folder_id = ${folderIdNum}::int)
        JOIN keyword_folders kf_drv
          ON kf_drv.id = fci.folder_id
         AND kf_drv.workspace_id = ${safeWid}
        JOIN workspace_watchlist ww_fs
          ON ww_fs.workspace_id = ${safeWid}
         AND ww_fs.entity_type = 'creator'
         AND ww_fs.sweep_mode = 'full_sweep'
         AND ww_fs.is_paused = FALSE
         AND LOWER(ww_fs.entity_key) = LOWER(tc.username)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = tc.id
        WHERE ${activeKfDriver}

        UNION ALL

        SELECT wctp.competitor_id, wctp.pin_id, wctp.enrolled_at AS entry_ts
        FROM workspace_creator_tracked_pins wctp
        JOIN top_creators tc ON tc.id = wctp.competitor_id
        WHERE ${folderIdNum}::int IS NULL
          AND wctp.workspace_id = ${safeWid}
          AND wctp.is_active = TRUE
      ) raw_dp
      GROUP BY competitor_id, pin_id
    ),
    ${vel.anchorsCteSql},
    deduped_creator_pins AS (
      SELECT
        sdp.competitor_id,
        ump.pin_id,
        COALESCE(NULLIF(ump.title, ''), '') AS title,
        COALESCE(NULLIF(ump.image_url, ''), '') AS image_url,
        COALESCE(NULLIF(ump.board_name, ''), '') AS board_name,
        COALESCE(NULLIF(ump.domain, ''), '') AS link_domain,
        COALESCE(NULLIF(ump.destination_url, ''), '') AS destination_url,
        ump.save_count,
        ump.repin_count,
        ${vel.deltaSaves24hExpr}::numeric AS delta_saves_24h,
        ${vel.velocityExpr}::numeric AS daily_save_velocity,
        ump.created_at_pinterest
      FROM scoped_driver_pins sdp
      JOIN universal_master_pins ump ON ump.pin_id = sdp.pin_id
      ${vel.joinSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND COALESCE(NULLIF(ump.image_url, ''), '') <> ''
    ),
    ranked_pins AS (
      SELECT
        dcp.*,
        ROW_NUMBER() OVER (
          PARTITION BY dcp.competitor_id
          ORDER BY (CASE WHEN COALESCE(dcp.daily_save_velocity, dcp.delta_saves_24h, 0) > 0 THEN 1 ELSE 0 END) DESC,
                   dcp.daily_save_velocity DESC NULLS LAST,
                   dcp.save_count DESC NULLS LAST
        ) AS rn
      FROM deduped_creator_pins dcp
      WHERE dcp.daily_save_velocity > 0 OR dcp.delta_saves_24h > 0 OR dcp.save_count > 0
    ),
    driver_pins_agg AS (
      SELECT
        rp.competitor_id,
        jsonb_agg(
          jsonb_build_object(
            'pin_id', rp.pin_id,
            'title', rp.title,
            'image_url', rp.image_url,
            'board_name', rp.board_name,
            'link_domain', rp.link_domain,
            'destination_url', rp.destination_url,
            'save_count', rp.save_count,
            'repin_count', rp.repin_count,
            'delta_saves_24h', rp.delta_saves_24h,
            'daily_save_velocity', rp.daily_save_velocity,
            'created_at_pinterest', rp.created_at_pinterest
          )
          ORDER BY rp.rn ASC
        ) AS driver_pins
      FROM ranked_pins rp
      WHERE rp.rn <= 3
      GROUP BY rp.competitor_id
    )
    SELECT
      tc.id, tc.username, tc.display_name, tc.avatar_url, tc.bio, tc.website_url,
      tc.monthly_reach, tc.profile_views, tc.total_pins, tc.total_boards, tc.follower_count,
      tc.delta_reach_24h, tc.delta_views_24h, tc.reach_delta_7d, tc.views_delta_7d,
      tc.delta_pins_24h, tc.last_synced_at,
      tc.effective_delta_reach_24h, tc.effective_delta_views_24h,
      tc.effective_reach_delta_7d, tc.effective_views_delta_7d,
      COALESCE(dpa.driver_pins, '[]'::jsonb) AS driver_pins
    FROM top_creators tc
    LEFT JOIN driver_pins_agg dpa ON dpa.competitor_id = tc.id
    ORDER BY
      GREATEST(tc.effective_delta_reach_24h, tc.effective_delta_views_24h) DESC NULLS LAST,
      tc.monthly_reach DESC NULLS LAST;
  `;
  const rows = await execComposedSql(sql, q.strings, ...q.values);
  return (Array.isArray(rows) ? rows : []).map((r) => markWireDecoded({
    ...r,
    display_name: decodePulseText(r.display_name),
    bio: decodePulseText(r.bio),
    website_url: sanitizePulseDestUrl(r.website_url),
    avatar_url: sanitizePulseImgUrl(r.avatar_url),
    driver_pins: (Array.isArray(r.driver_pins) ? r.driver_pins : []).map((dp) => (
      dp && typeof dp === 'object'
        ? markWireDecoded({
            ...dp,
            title: decodePulseText(dp.title),
            board_name: decodePulseText(dp.board_name),
            destination_url: sanitizePulseDestUrl(dp.destination_url),
            image_url: sanitizePulseImgUrl(dp.image_url)
          })
        : dp
    ))
  }));
}
