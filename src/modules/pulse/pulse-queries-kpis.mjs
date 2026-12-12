/**
 * src/modules/pulse/pulse-queries-kpis.mjs
 *
 * Strict 24h / 3d Pulse KPI query (`queryKPIs`) and Wave-1 workspace-anchored
 * save-only velocity/window SQL builders (`buildPulseWorkspaceVelocitySql`).
 *
 * Guarantees:
 * - Strictly accepts ONLY `'24h'` and `'3d'` windows (throws HTTP 400 on `5d`/`7d`/`10d`/`15d`/`30d`/other)
 * - Uses Wave-1 `buildWorkspacePinAdmissionAnchorsCteSql` + `buildWorkspaceDailyVelocityLateralSql`
 *   (NULL on Day 1 or < 2 post-anchor daily snapshots; zero Day-1 cross-workspace bleed)
 * - Save-only gains (NEVER mixes repin deltas into save gain counts or sort keys)
 * - Includes ONLY active `keyword_folder_items` (`is_active = TRUE`) from active (non-paused) `keyword_folders`
 * - Strict third-party repin exclusion (`COALESCE(ump.is_repin, FALSE) = FALSE`)
 */

import {
  activeCampaignFolderFilterSql,
  assertSafeTableAlias
} from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql, LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';

const PULSE_WINDOW_DAYS = Object.freeze({
  '24h': 1,
  '3d': 3
});

/**
 * Strictly validates a Pulse window parameter (`'24h'` or `'3d'`).
 * Throws an Error with `status = 400` for any unsupported window (`5d`, `7d`, `10d`, `15d`, `30d`, etc.).
 */
export function parseStrictPulseWindow(rawWindow) {
  if (rawWindow === undefined || rawWindow === null || String(rawWindow).trim() === '') {
    return { window: '24h', days: 1 };
  }
  const key = String(rawWindow).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PULSE_WINDOW_DAYS, key)) {
    const err = new Error("Unsupported pulse window. Supported windows are '24h' and '3d'.");
    err.status = 400;
    err.code = 'BAD_REQUEST';
    throw err;
  }
  return { window: key, days: PULSE_WINDOW_DAYS[key] };
}

/**
 * Composes Wave-1 workspace-anchored daily velocity CTE + LATERAL joins (`ws_vel`), plus for `3d` ONE
 * set-based `<anchor>_recent_pdm_3d` CTE (latest <= 4 post-anchor non-NULL-save snapshots per live
 * non-Day-1 pin, per-step `LAG` hydration-jump Rules 1-5 + `>= 10,000,001` ceilings) joined as `ws_3d`.
 * Returns strictly save-only `winGainExpr` preserving `NULL` on Day 1 / < 2 post-anchor snapshots.
 */
export function buildPulseWorkspaceVelocitySql(
  sql,
  {
    wid,
    pinIdsCteName,
    pinIdColumn = 'pin_id',
    anchorCteName = 'pa',
    windowParam = '24h',
    knownLive = false,
    pinIdsAlreadyDistinct = false
  }
) {
  const { window: win, days } = parseStrictPulseWindow(windowParam);
  const safeAnchor = assertSafeTableAlias(anchorCteName);
  const anchorsOnlyCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName,
    pinIdColumn,
    anchorCteName: safeAnchor,
    pinIdsAlreadyDistinct
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: `${safeAnchor}.anchor_date`,
    lateralAlias: 'ws_vel',
    knownLive
  });

  const anchorRef = sql && typeof sql.unsafe === 'function' ? sql.unsafe(safeAnchor) : safeAnchor;
  const anchorJoinSql = sqlFrag`LEFT JOIN ${anchorRef} ON ${anchorRef}.pin_id = ump.pin_id`;

  const makeUnsafe = (txt) => (sql && typeof sql.unsafe === 'function' ? sql.unsafe(txt) : { __sqlFrag: true, strings: [txt], raw: [txt], args: [], toString: () => txt });
  const endJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 's3.cur_saves',
    prevSaves: 's3.prev_saves',
    curRepins: 's3.cur_repins',
    prevRepins: 's3.prev_repins',
    prevIsHydrated: 's3.prev_is_hydrated',
    curDate: 's3.cur_date',
    prevDate: 's3.prev_date',
    createdAt: 's3.created_at_pinterest'
  });
  const stepJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 'w3.save_count',
    prevSaves: 'w3.lag_saves',
    curRepins: 'w3.repin_count',
    prevRepins: 'w3.lag_repins',
    prevIsHydrated: 'w3.lag_hyd',
    curDate: 'w3.recorded_date',
    prevDate: 'w3.lag_date',
    createdAt: 'w3.created_at_pinterest'
  });
  const recent3dCte = `${safeAnchor}_recent_pdm_3d`;
  const liveUmp3Sql = knownLive ? 'TRUE' : LIVE_MASTER_PIN_PREDICATE_SQL('ump3', { hasVelocityColumn: true });
  const today = "(NOW() AT TIME ZONE 'UTC')::date";
  const lsDate = "(ump3.last_scraped_at AT TIME ZONE 'UTC')::date";
  const recent3dCteSql = makeUnsafe(`${recent3dCte} AS MATERIALIZED (
      SELECT
        s3.pin_id,
        CASE
          WHEN s3.row_cnt < 2 OR s3.cur_date IS NULL OR s3.prev_date IS NULL OR s3.cur_date <= s3.prev_date
            THEN NULL::bigint
          WHEN COALESCE(s3.ump_save_count, 0) >= 10000001
            OR s3.cur_saves >= 10000001
            OR s3.prev_saves >= 10000001
            OR COALESCE(s3.has_ceil, FALSE)
            THEN 0::bigint
          WHEN COALESCE(s3.has_step_jump, FALSE) OR ${endJumpSql}
            THEN 0::bigint
          ELSE LEAST(75000::bigint, GREATEST(0::bigint, (s3.cur_saves - s3.prev_saves)::bigint))
        END AS gains_3d
      FROM (
        SELECT
          t3.pin_id,
          MAX(t3.ump_save_count) AS ump_save_count,
          MAX(t3.created_at_pinterest) AS created_at_pinterest,
          COUNT(*)::int AS row_cnt,
          MAX(t3.recorded_date) AS cur_date,
          MIN(t3.recorded_date) AS prev_date,
          (ARRAY_AGG(t3.save_count ORDER BY t3.recorded_date DESC))[1] AS cur_saves,
          (ARRAY_AGG(t3.save_count ORDER BY t3.recorded_date ASC))[1] AS prev_saves,
          (ARRAY_AGG(t3.repin_count ORDER BY t3.recorded_date DESC))[1] AS cur_repins,
          (ARRAY_AGG(t3.repin_count ORDER BY t3.recorded_date ASC))[1] AS prev_repins,
          (ARRAY_AGG(t3.is_hydrated ORDER BY t3.recorded_date ASC))[1] AS prev_is_hydrated,
          COALESCE(BOOL_OR(t3.save_count >= 10000001), FALSE) AS has_ceil,
          COALESCE(BOOL_OR(t3.step_jump), FALSE) AS has_step_jump
        FROM (
          SELECT
            w3.*,
            CASE WHEN w3.lag_date IS NOT NULL AND (${stepJumpSql}) THEN TRUE ELSE FALSE END AS step_jump
          FROM (
            SELECT
              r3.pin_id,
              r3.ump_save_count,
              r3.created_at_pinterest,
              r3.recorded_date,
              r3.save_count,
              r3.repin_count,
              r3.is_hydrated,
              LAG(r3.recorded_date) OVER w3_win AS lag_date,
              LAG(r3.save_count) OVER w3_win AS lag_saves,
              LAG(r3.repin_count) OVER w3_win AS lag_repins,
              LAG(r3.is_hydrated) OVER w3_win AS lag_hyd
            FROM (
              SELECT
                pdm3.pin_id,
                ump3.save_count AS ump_save_count,
                ump3.created_at_pinterest,
                pdm3.recorded_date,
                pdm3.save_count,
                pdm3.repin_count,
                pdm3.is_hydrated,
                ROW_NUMBER() OVER (PARTITION BY pdm3.pin_id ORDER BY pdm3.recorded_date DESC) AS rn3
              FROM ${safeAnchor} a3
              JOIN universal_master_pins ump3 ON ump3.pin_id = a3.pin_id
              JOIN pins_daily_metrics pdm3
                ON pdm3.pin_id = a3.pin_id
               AND pdm3.recorded_date >= GREATEST(a3.anchor_date, ${today} - 3)
               AND pdm3.recorded_date >= ${today} - 3
               AND pdm3.save_count IS NOT NULL
              WHERE a3.anchor_date IS NOT NULL
                AND NOT (ump3.last_scraped_at IS NOT NULL AND ${lsDate} <= a3.anchor_date)
                AND NOT (ump3.first_discovered_at IS NOT NULL AND ump3.last_scraped_at IS NOT NULL
                  AND ${lsDate} <= (ump3.first_discovered_at AT TIME ZONE 'UTC')::date)
                AND ${liveUmp3Sql}
            ) r3
            WHERE r3.rn3 <= 4
            WINDOW w3_win AS (PARTITION BY r3.pin_id ORDER BY r3.recorded_date ASC)
          ) w3
        ) t3
        GROUP BY t3.pin_id
      ) s3
    )`);
  const anchorsCteSql = win === '3d'
    ? sqlFrag`${anchorsOnlyCteSql},
    ${recent3dCteSql}`
    : anchorsOnlyCteSql;

  const gain3dLateralSql = win === '3d'
    ? sqlFrag`
        LEFT JOIN ${makeUnsafe(recent3dCte)} ws_3d ON ws_3d.pin_id = ump.pin_id
      `
    : sqlFrag``;

  const joinSql = sqlFrag`
    ${anchorJoinSql}
    ${velocityLateralSql}
    ${gain3dLateralSql}
  `;

  const gains3dExpr = win === '3d'
    ? sqlFrag`CASE WHEN ws_vel.is_day1_blocked OR ws_vel.is_tombstoned THEN NULL::bigint ELSE ws_3d.gains_3d END`
    : sqlFrag`NULL::bigint`;

  const winGainExpr = win === '3d'
    ? sqlFrag`CASE
        WHEN ws_vel.is_day1_blocked OR ws_vel.is_tombstoned THEN NULL::double precision
        ELSE ws_3d.gains_3d::double precision
      END`
    : sqlFrag`ws_vel.daily_save_velocity`;

  const selectColumnsSql = sqlFrag`
    ws_vel.daily_save_velocity AS daily_save_velocity,
    ws_vel.delta_saves_24h AS delta_saves_24h,
    ws_vel.daily_repin_velocity AS daily_repin_velocity,
    ws_vel.delta_repins_24h AS delta_repins_24h,
    ws_vel.is_day1_blocked AS is_day1_blocked,
    ${gains3dExpr} AS gains_3d
  `;

  return {
    window: win,
    days,
    anchorsCteSql,
    joinSql,
    velocityExpr: sqlFrag`ws_vel.daily_save_velocity`,
    deltaSaves24hExpr: sqlFrag`ws_vel.delta_saves_24h`,
    winGainExpr,
    selectColumnsSql
  };
}

/**
 * Query 7: Executive Pulse KPI Telemetry (Strictly Workspace, Active-Campaign, Save-Only & Window Scoped).
 */
export async function queryKPIs(sql, folderIdNum = null, wid = 1, windowParam = '24h') {
  if (!sql) return null;
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;
  const { window: win, days: windowDays } = parseStrictPulseWindow(windowParam);

  const activeFolderKf = activeCampaignFolderFilterSql(sql, 'kf');
  const activeFolderKfCtp = activeCampaignFolderFilterSql(sql, 'kf_ctp');
  const activeFolderKfWnp = activeCampaignFolderFilterSql(sql, 'kf_wnp');
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const vel = buildPulseWorkspaceVelocitySql(sql, {
    wid: safeWid,
    pinIdsCteName: 'scoped_pins',
    anchorCteName: 'pa',
    windowParam: win,
    knownLive: true,
    pinIdsAlreadyDistinct: true
  });

  const mapKpiRow = (r) => ({
    window: win,
    window_days: windowDays,
    total_active_serp_pins: Number(r.total_active_serp_pins || 0),
    active_pins_24h: Number(r.active_pins_24h || 0),
    pins_gaining_in_window: Number(r.pins_gaining_in_window || 0),
    active_domains_24h: Number(r.active_domains_24h || 0),
    active_creators_24h: Number(r.active_creators_24h || 0),
    avg_velocity_24h: Number(r.avg_velocity_24h || 0),
    max_velocity_24h: Number(r.max_velocity_24h || 0),
    total_delta_saves_24h: Number(r.total_delta_saves_24h || 0),
    refreshed_at: r.rollup_refreshed_at || r.refreshed_at || null
  });

  const q = sqlFrag`
    WITH rollup_ready AS (
      SELECT (
        ${safeFid}::int IS NULL
        AND EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE workspace_id = ${safeWid} LIMIT 1)
      ) AS ready
    ),
    base_serp_and_tracked AS MATERIALIZED (
      SELECT
        ksp.pin_id,
        ksp.first_seen_at AS entry_ts,
        (ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) AS is_active_pulse
      FROM keyword_folders kf
      JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id
       AND kfi.workspace_id = kf.workspace_id
       AND kfi.is_active = TRUE
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kf.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE kf.workspace_id = ${safeWid}
        AND ${activeFolderKf}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND (${safeFid}::int IS NULL OR kfi.folder_id = ${safeFid}::int)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kf.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, ctp.added_at AS entry_ts, TRUE AS is_active_pulse
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf_ctp ON kf_ctp.id = ctp.folder_id AND kf_ctp.workspace_id = ${safeWid}
      WHERE ctp.workspace_id = ${safeWid}
        AND ctp.is_active = TRUE
        AND ${activeFolderKfCtp}
        AND (${safeFid}::int IS NULL OR ctp.folder_id = ${safeFid}::int)
    ),
    scoped_pins AS (
      SELECT pin_id, MIN(entry_ts) AS ws_anchor_ts
      FROM base_serp_and_tracked
      WHERE is_active_pulse = TRUE
      GROUP BY pin_id
      ORDER BY pin_id
    ),
    ${vel.anchorsCteSql},
    window_scored AS (
      SELECT
        ump.pin_id,
        ump.is_hydrated,
        NULLIF(BTRIM(ump.creator_username), '') AS creator_username,
        (
          ump.is_hydrated = TRUE
          AND (
            ump.last_scraped_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
            OR ump.updated_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
            OR sp.ws_anchor_ts >= NOW() - (${windowDays}::int * INTERVAL '1 day')
          )
        ) AS in_window,
        ${vel.velocityExpr} AS daily_save_velocity,
        ${vel.winGainExpr} AS ws_win_gain
      FROM scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${vel.joinSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ${liveUmpSql}
    ),
    domain_pin_universe AS (
      SELECT pin_id FROM base_serp_and_tracked
      WHERE NOT (SELECT ready FROM rollup_ready)
      UNION
      SELECT wnp.pin_id
      FROM workspace_newborn_pins wnp
      LEFT JOIN keyword_folders kf_wnp ON kf_wnp.id = wnp.folder_id AND kf_wnp.workspace_id = ${safeWid}
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND wnp.workspace_id = ${safeWid}
        AND wnp.stage <> 'discarded'
        AND (wnp.folder_id IS NULL OR (kf_wnp.id IS NOT NULL AND ${activeFolderKfWnp}))
        AND (${safeFid}::int IS NULL OR wnp.folder_id = ${safeFid}::int)
      UNION
      SELECT ww.entity_key AS pin_id
      FROM workspace_watchlist ww
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND ${safeFid}::int IS NULL
        AND ww.workspace_id = ${safeWid}
        AND ww.entity_type = 'pin'
      UNION
      SELECT wctp.pin_id
      FROM workspace_creator_tracked_pins wctp
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND ${safeFid}::int IS NULL
        AND wctp.workspace_id = ${safeWid}
        AND wctp.is_active = TRUE
    ),
    canonical_domains AS (
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(BTRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain
      FROM domain_pin_universe dpu
      JOIN universal_master_pins ump ON ump.pin_id = dpu.pin_id
      WHERE NOT (SELECT ready FROM rollup_ready)
        AND COALESCE(ump.is_repin, FALSE) = FALSE
        AND ${liveUmpSql}
    )
    SELECT
      COUNT(*)::bigint AS total_active_serp_pins,
      COUNT(*) FILTER (WHERE ws.in_window)::bigint AS active_pins_24h,
      COUNT(*) FILTER (WHERE ws.is_hydrated = TRUE AND ws.ws_win_gain > 0)::bigint AS pins_gaining_in_window,
      CASE
        WHEN (SELECT ready FROM rollup_ready) THEN (
          SELECT COUNT(*)::bigint
          FROM domain_intelligence_rollup dir
          WHERE dir.workspace_id = ${safeWid}
            AND dir.total_pins > 0
            AND (dir.domain = 'uploaded by user' OR NOT (POSITION('pin' IN LOWER(dir.domain)) > 0 AND dir.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))
        )
        ELSE (
          SELECT COUNT(*)::bigint
          FROM canonical_domains cd
          WHERE cd.resolved_domain IS NOT NULL
            AND (cd.resolved_domain = 'uploaded by user' OR NOT (POSITION('pin' IN LOWER(cd.resolved_domain)) > 0 AND cd.resolved_domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))
        )
      END AS active_domains_24h,
      COUNT(DISTINCT ws.creator_username) FILTER (WHERE ws.in_window)::bigint AS active_creators_24h,
      COALESCE(ROUND(AVG(ws.ws_win_gain) FILTER (WHERE ws.in_window AND ws.ws_win_gain IS NOT NULL)::numeric, 2), 0)::numeric(12,2) AS avg_velocity_24h,
      COALESCE(MAX(ws.ws_win_gain) FILTER (WHERE ws.in_window), 0)::numeric(12,2) AS max_velocity_24h,
      COALESCE(ROUND(SUM(ws.ws_win_gain) FILTER (WHERE ws.is_hydrated = TRUE AND ws.ws_win_gain > 0))::bigint, 0)::bigint AS total_delta_saves_24h,
      (SELECT MAX(dir.refreshed_at) FROM domain_intelligence_rollup dir WHERE dir.workspace_id = ${safeWid}) AS rollup_refreshed_at
    FROM window_scored ws;
  `;

  const rows = await execComposedSql(sql, q.strings, ...q.values);
  if (rows && rows.length > 0) {
    return mapKpiRow(rows[0]);
  }
  return null;
}
