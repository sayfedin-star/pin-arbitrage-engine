/**
 * src/modules/pulse/pulse-queries-kpis.mjs
 *
 * Window-aware Executive Pulse KPI query (`queryKPIs`) and shared workspace-anchored
 * velocity/delta SQL builders (`buildPulseWorkspaceAnchorSql`) extracted from
 * `src/modules/pulse/pulse-queries.mjs` to stay well under the `< 485 LOC` budget.
 *
 * Guarantees:
 * - Honors requested `window` (`24h`, `5d`, `7d`, `10d`, `15d`, `30d`) in both recency cutoff & gain metric
 * - Workspace-anchored Dual-SERP & tracked pin velocity via `pins_daily_metrics` (zero Day-1 cross-workspace bleed)
 * - Strict third-party repin exclusion (`COALESCE(ump.is_repin, FALSE) = FALSE`)
 * - Exact domain-count parity (`active_domains_24h`) with `/api/folders/:id` and `/api/domains`
 *   (SERP + active `campaign_tracked_pins` + non-discarded `workspace_newborn_pins` + active `full_sweep` creators,
 *    hydrated linkless `'uploaded by user'`, excluding ONLY Pinterest internal hosts)
 */

import { sqlFrag, execComposedSql } from '../domains/rollup-workspace-scope.mjs';

const PINTEREST_INTERNAL_HOST_REGEX = '(^|\\.)(pinterest\\.[a-z.]+|pinimg\\.[a-z.]+|pin\\.it)$';

const PULSE_WINDOW_DAYS = Object.freeze({
  '24h': 1,
  '5d': 5,
  '7d': 7,
  '10d': 10,
  '15d': 15,
  '30d': 30
});

function normalizePulseWindow(rawWindow = '24h') {
  const key = String(rawWindow || '24h').trim().toLowerCase();
  const win = Object.prototype.hasOwnProperty.call(PULSE_WINDOW_DAYS, key) ? key : '24h';
  return { window: win, days: PULSE_WINDOW_DAYS[win] };
}

/**
 * Builds a single-pass `LEFT JOIN LATERAL` against `pins_daily_metrics` and workspace-anchored
 * velocity/delta/window-gain SQL expressions for `ump` anchored at `anchorExpr`.
 */
export function buildPulseWorkspaceAnchorSql(anchorExpr) {
  const joinLateralSql = sqlFrag`
    LEFT JOIN LATERAL (
      SELECT pdm_a.save_count, pdm_a.recorded_date
      FROM pins_daily_metrics pdm_a
      WHERE pdm_a.pin_id = ump.pin_id
        AND ${anchorExpr} IS NOT NULL
        AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
        AND ump.first_discovered_at IS NOT NULL
        AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date
        AND pdm_a.recorded_date >= ((${anchorExpr}) AT TIME ZONE 'UTC')::date
        AND pdm_a.save_count IS NOT NULL
      ORDER BY pdm_a.recorded_date ASC
      LIMIT 1
    ) ws_snap ON TRUE
  `;

  const gainSinceAnchor = sqlFrag`GREATEST(0, COALESCE(ump.save_count, 0) - ws_snap.save_count)`;
  const isDay1 = sqlFrag`(${anchorExpr} IS NOT NULL AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date)`;
  const isPostDiscovery = sqlFrag`(${anchorExpr} IS NOT NULL AND ump.first_discovered_at IS NOT NULL AND ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (ump.first_discovered_at AT TIME ZONE 'UTC')::date)`;

  const velocityExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::double precision
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ws_snap.save_count IS NOT NULL THEN
            ROUND(
              ${gainSinceAnchor}::numeric
              / GREATEST(1, EXTRACT(EPOCH FROM (COALESCE(ump.last_scraped_at, NOW()) - (ws_snap.recorded_date::timestamp AT TIME ZONE 'UTC'))) / 86400.0),
              2
            )::double precision
          ELSE 0::double precision
        END
      ELSE COALESCE(ump.daily_save_velocity, 0)::double precision
    END
  `;

  const deltaSaves24hExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::bigint
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ws_snap.save_count IS NOT NULL THEN LEAST(GREATEST(0, COALESCE(ump.delta_saves_24h, 0)), ${gainSinceAnchor})::bigint
          ELSE 0::bigint
        END
      ELSE GREATEST(0, COALESCE(ump.delta_saves_24h, 0))::bigint
    END
  `;

  const deltaRepins24hExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::bigint
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ws_snap.recorded_date IS NOT NULL AND ws_snap.recorded_date < (NOW() AT TIME ZONE 'UTC')::date
            THEN GREATEST(0, COALESCE(ump.delta_repins_24h, 0))::bigint
          ELSE 0::bigint
        END
      ELSE GREATEST(0, COALESCE(ump.delta_repins_24h, 0))::bigint
    END
  `;

  const gains5dExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::bigint
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (NOW() AT TIME ZONE 'UTC')::date - 5 THEN
            CASE WHEN ws_snap.save_count IS NOT NULL THEN ${gainSinceAnchor}::bigint ELSE 0::bigint END
          ELSE GREATEST(0, COALESCE(ump.gains_5d, 0))::bigint
        END
      ELSE GREATEST(0, COALESCE(ump.gains_5d, 0))::bigint
    END
  `;

  const gains7dExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::bigint
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (NOW() AT TIME ZONE 'UTC')::date - 7 THEN
            CASE WHEN ws_snap.save_count IS NOT NULL THEN ${gainSinceAnchor}::bigint ELSE 0::bigint END
          ELSE GREATEST(0, COALESCE(ump.gains_7d, 0))::bigint
        END
      ELSE GREATEST(0, COALESCE(ump.gains_7d, 0))::bigint
    END
  `;

  const gains10dExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::bigint
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (NOW() AT TIME ZONE 'UTC')::date - 10 THEN
            CASE WHEN ws_snap.save_count IS NOT NULL THEN ${gainSinceAnchor}::bigint ELSE 0::bigint END
          ELSE GREATEST(0, COALESCE(ump.gains_10d, 0))::bigint
        END
      ELSE GREATEST(0, COALESCE(ump.gains_10d, 0))::bigint
    END
  `;

  const gains15dExpr = sqlFrag`
    CASE
      WHEN ${isDay1} THEN 0::bigint
      WHEN ${isPostDiscovery} THEN
        CASE
          WHEN ((${anchorExpr}) AT TIME ZONE 'UTC')::date > (NOW() AT TIME ZONE 'UTC')::date - 15 THEN
            CASE WHEN ws_snap.save_count IS NOT NULL THEN ${gainSinceAnchor}::bigint ELSE 0::bigint END
          ELSE GREATEST(0, COALESCE(ump.gains_15d, 0))::bigint
        END
      ELSE GREATEST(0, COALESCE(ump.gains_15d, 0))::bigint
    END
  `;

  const selectColumnsSql = sqlFrag`
    ${velocityExpr} AS daily_save_velocity,
    ${deltaSaves24hExpr} AS delta_saves_24h,
    ${deltaRepins24hExpr} AS delta_repins_24h,
    ${gains5dExpr} AS gains_5d,
    ${gains7dExpr} AS gains_7d,
    ${gains10dExpr} AS gains_10d,
    ${gains15dExpr} AS gains_15d
  `;

  const getWindowGainExpr = (windowParam) => {
    const { window: win } = normalizePulseWindow(windowParam);
    if (win === '5d') return sqlFrag`GREATEST(${gains5dExpr}::numeric, ${deltaSaves24hExpr}::numeric, ${velocityExpr}::numeric)`;
    if (win === '7d') return sqlFrag`GREATEST(${gains7dExpr}::numeric, ${deltaSaves24hExpr}::numeric, ${velocityExpr}::numeric)`;
    if (win === '10d') return sqlFrag`GREATEST(${gains10dExpr}::numeric, ${deltaSaves24hExpr}::numeric, ${velocityExpr}::numeric)`;
    if (win === '15d' || win === '30d') return sqlFrag`GREATEST(${gains15dExpr}::numeric, ${deltaSaves24hExpr}::numeric, ${velocityExpr}::numeric)`;
    return sqlFrag`GREATEST(${deltaSaves24hExpr}::numeric, ${velocityExpr}::numeric)`;
  };

  return {
    joinLateralSql,
    velocityExpr,
    deltaSaves24hExpr,
    deltaRepins24hExpr,
    selectColumnsSql,
    getWindowGainExpr
  };
}

/**
 * Query 7: Executive Pulse KPI Telemetry (Strictly Workspace, Folder & Window Scoped).
 */
export async function queryKPIs(sql, folderIdNum = null, wid = 1, windowParam = '24h') {
  if (!sql) return null;
  const safeWid = Number(wid) > 0 ? Number(wid) : 1;
  const safeFid = (folderIdNum !== null && folderIdNum !== undefined && Number.isInteger(Number(folderIdNum)) && Number(folderIdNum) > 0)
    ? Number(folderIdNum)
    : null;
  const { window: win, days: windowDays } = normalizePulseWindow(windowParam);
  const anchor = buildPulseWorkspaceAnchorSql(sqlFrag`sp.ws_anchor_ts`);
  const winGainExpr = anchor.getWindowGainExpr(win);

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
    refreshed_at: null,
    from_matview: false
  });

  const q = sqlFrag`
    WITH active_pulse_raw AS (
      SELECT ksp.pin_id, ksp.first_seen_at AS entry_ts
      FROM keyword_folders kf
      JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kf.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE kf.workspace_id = ${safeWid}
        AND ksp.is_displaced = FALSE
        AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND (${safeFid}::int IS NULL OR kfi.folder_id = ${safeFid}::int)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kf.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ksp.pin_id, ksp.first_seen_at AS entry_ts
      FROM workspace_keywords wk
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = wk.workspace_id AND ksp.keyword_id = wk.keyword_id
      WHERE ${safeFid}::int IS NULL
        AND wk.workspace_id = ${safeWid}
        AND wk.is_active = TRUE
        AND ksp.is_displaced = FALSE
        AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = wk.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.pin_id, ctp.added_at AS entry_ts
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${safeWid}
      WHERE ctp.workspace_id = ${safeWid}
        AND ctp.is_active = TRUE
        AND (${safeFid}::int IS NULL OR ctp.folder_id = ${safeFid}::int)
    ),
    scoped_pins AS (
      SELECT pin_id, MIN(entry_ts) AS ws_anchor_ts
      FROM active_pulse_raw
      GROUP BY pin_id
    ),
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
        ${winGainExpr} AS ws_win_gain,
        ${anchor.deltaRepins24hExpr} AS ws_delta_repins
      FROM scoped_pins sp
      JOIN universal_master_pins ump ON ump.pin_id = sp.pin_id
      ${anchor.joinLateralSql}
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    ),
    domain_pin_universe AS (
      SELECT ksp.pin_id
      FROM keyword_folders kf
      JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kf.workspace_id AND ksp.keyword_id = kfi.keyword_id
      WHERE kf.workspace_id = ${safeWid}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND (${safeFid}::int IS NULL OR kfi.folder_id = ${safeFid}::int)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = kf.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT ksp.pin_id
      FROM workspace_keywords wk
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = wk.workspace_id AND ksp.keyword_id = wk.keyword_id
      WHERE ${safeFid}::int IS NULL
        AND wk.workspace_id = ${safeWid}
        AND wk.is_active = TRUE
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = wk.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ${safeWid}
      WHERE ctp.workspace_id = ${safeWid}
        AND ctp.is_active = TRUE
        AND (${safeFid}::int IS NULL OR ctp.folder_id = ${safeFid}::int)
      UNION
      SELECT wnp.pin_id
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${safeWid}
        AND wnp.stage <> 'discarded'
        AND (${safeFid}::int IS NULL OR wnp.folder_id = ${safeFid}::int)
      UNION
      SELECT ww.entity_key AS pin_id
      FROM workspace_watchlist ww
      WHERE ${safeFid}::int IS NULL
        AND ww.workspace_id = ${safeWid}
        AND ww.entity_type = 'pin'
      UNION
      SELECT wctp.pin_id
      FROM workspace_creator_tracked_pins wctp
      WHERE ${safeFid}::int IS NULL
        AND wctp.workspace_id = ${safeWid}
        AND wctp.is_active = TRUE
      UNION
      SELECT cbp.pin_id
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      JOIN workspace_watchlist ww_fs
        ON ww_fs.workspace_id = fci.workspace_id
       AND ww_fs.entity_type = 'creator'
       AND ww_fs.sweep_mode = 'full_sweep'
       AND ww_fs.is_paused = FALSE
       AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
      JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
      WHERE fci.workspace_id = ${safeWid}
        AND fci.is_active = TRUE
        AND (${safeFid}::int IS NULL OR fci.folder_id = ${safeFid}::int)
      UNION
      SELECT cbp.pin_id
      FROM workspace_watchlist ww_fs
      JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
      JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
      WHERE ${safeFid}::int IS NULL
        AND ww_fs.workspace_id = ${safeWid}
        AND ww_fs.entity_type = 'creator'
        AND ww_fs.sweep_mode = 'full_sweep'
        AND ww_fs.is_paused = FALSE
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
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    )
    SELECT
      COUNT(DISTINCT ws.pin_id)::bigint AS total_active_serp_pins,
      COUNT(DISTINCT ws.pin_id) FILTER (WHERE ws.in_window)::bigint AS active_pins_24h,
      COUNT(DISTINCT ws.pin_id) FILTER (WHERE ws.is_hydrated = TRUE AND (ws.ws_win_gain > 0 OR ws.ws_delta_repins > 0))::bigint AS pins_gaining_in_window,
      (
        SELECT COUNT(*)::bigint
        FROM canonical_domains cd
        WHERE cd.resolved_domain IS NOT NULL
          AND (cd.resolved_domain = 'uploaded by user' OR cd.resolved_domain !~* ${PINTEREST_INTERNAL_HOST_REGEX})
      ) AS active_domains_24h,
      COUNT(DISTINCT ws.creator_username) FILTER (WHERE ws.in_window)::bigint AS active_creators_24h,
      COALESCE(ROUND(AVG(ws.ws_win_gain) FILTER (WHERE ws.in_window)::numeric, 2), 0)::numeric(12,2) AS avg_velocity_24h,
      COALESCE(MAX(ws.ws_win_gain) FILTER (WHERE ws.in_window), 0)::numeric(12,2) AS max_velocity_24h,
      COALESCE(ROUND(SUM(ws.ws_win_gain) FILTER (WHERE ws.is_hydrated = TRUE AND ws.ws_win_gain > 0))::bigint, 0)::bigint AS total_delta_saves_24h
    FROM window_scored ws;
  `;

  const rows = await execComposedSql(sql, q.strings, ...q.values);
  if (rows && rows.length > 0) {
    return mapKpiRow(rows[0]);
  }
  return null;
}
