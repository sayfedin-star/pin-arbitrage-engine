/**
 * Helper SQL lateral fragments, 3d LAG() CTE, wire sanitizers & KPI mappers
 * for `pulse-single-pass-sql.mjs` (`< 270 LOC`).
 */

import { parseJsonArray } from '../../utils.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeVisualAnnotations } from '../../domain/pin-intelligence-titles.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag } from '../domains/rollup-workspace-scope.mjs';
import {
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../workspaces/workspace-velocity-sql.mjs';

const DAILY_VELOCITY_CAP = 25000;
const PINTEREST_CEILING_VALUE = 10000001;
const PULSE_WINDOW_DAYS = Object.freeze({ '24h': 1, '3d': 3 });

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

export function buildDay1BlockedExpr(alias, anchorCol) {
  return `(${anchorCol} IS NULL
    OR (${alias}.last_scraped_at IS NOT NULL AND (${alias}.last_scraped_at AT TIME ZONE 'UTC')::date <= ${anchorCol})
    OR (${alias}.first_discovered_at IS NOT NULL AND ${alias}.last_scraped_at IS NOT NULL AND (${alias}.last_scraped_at AT TIME ZONE 'UTC')::date <= (${alias}.first_discovered_at AT TIME ZONE 'UTC')::date))`;
}

function buildNeedsEscalationExpr(alias, anchorCol, day1Expr, { saveVelCol, deltaSavesCol }) {
  return `(NOT (${day1Expr}) AND (
    ${alias}.first_discovered_at IS NULL
    OR ${alias}.last_scraped_at IS NULL
    OR ${anchorCol} > (${alias}.first_discovered_at AT TIME ZONE 'UTC')::date
    OR (${alias}.${saveVelCol} IS NULL AND ${alias}.daily_repin_velocity IS NULL AND ${alias}.${deltaSavesCol} IS NULL AND ${alias}.delta_repins_24h IS NULL)
  ))`;
}

/**
 * Save-only workspace daily velocity lateral (zero `OFFSET 0` fences, zero repin lateral scan).
 * Preserves PG16 `One-Time Filter: ws_gate.needs_ws_escalation`, `10,000,001` ceiling guard,
 * and canonical multi-stage hydration-jump Rules 1-5.
 */
export function buildPulseSaveVelocityLateralFrag(
  alias = 'lu',
  anchorCol = 'pa.anchor_date',
  { saveVelCol = 'daily_save_velocity', deltaSavesCol = 'delta_saves_24h' } = {}
) {
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_CEILING_VALUE;
  const day1Expr = buildDay1BlockedExpr(alias, anchorCol);
  const escExpr = buildNeedsEscalationExpr(alias, anchorCol, day1Expr, { saveVelCol, deltaSavesCol });
  const saveJumpPred = buildSaveHydrationJumpPredSql({
    curSaves: 'ws_save_lat.cur_saves', prevSaves: 'ws_save_lat.prev_saves',
    curRepins: 'ws_save_lat.cur_repins', prevRepins: 'ws_save_lat.prev_repins',
    prevIsHydrated: 'ws_save_lat.prev_is_hydrated', curDate: 'ws_save_lat.cur_date',
    prevDate: 'ws_save_lat.prev_date', createdAt: 'ws_gate.created_at_pinterest'
  });
  const saveVelExpr = `CASE
    WHEN ws_gate.is_day1_blocked THEN NULL::double precision
    WHEN NOT ws_gate.needs_ws_escalation THEN
      CASE
        WHEN ws_gate.master_save_vel IS NULL THEN NULL::double precision
        WHEN ws_gate.ump_save_count >= ${ceil}
          OR (ws_gate.ump_save_count IS NOT NULL AND (ws_gate.ump_save_count - COALESCE(ws_gate.ump_delta_saves_24h, ROUND(ws_gate.master_save_vel::numeric)::bigint, 0)) >= ${ceil})
          THEN 0::double precision
        ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ws_gate.master_save_vel))
      END
    WHEN COALESCE(ws_save_lat.row_cnt, 0) < 2 OR ws_save_lat.cur_date IS NULL OR ws_save_lat.cur_date <= ws_gate.anchor_date THEN NULL::double precision
    WHEN ws_save_lat.cur_saves >= ${ceil} OR ws_save_lat.prev_saves >= ${ceil} OR ${saveJumpPred} THEN 0::double precision
    ELSE LEAST(${cap}::double precision, ROUND(GREATEST(0, ws_save_lat.cur_saves - ws_save_lat.prev_saves)::numeric / GREATEST(1, (ws_save_lat.cur_date - ws_save_lat.prev_date)), 2)::double precision)
  END`;
  return sqlFrag([`LEFT JOIN LATERAL (
    SELECT
      ws_eval.is_day1_blocked,
      ws_eval.daily_save_velocity,
      CASE WHEN ws_eval.daily_save_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ws_eval.daily_save_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_saves_24h
    FROM (
      SELECT ws_gate.is_day1_blocked, (${saveVelExpr}) AS daily_save_velocity
      FROM (
        SELECT
          ${anchorCol} AS anchor_date, ${alias}.pin_id, ${alias}.save_count AS ump_save_count,
          ${alias}.${deltaSavesCol} AS ump_delta_saves_24h, ${alias}.${saveVelCol} AS master_save_vel,
          ${alias}.created_at_pinterest, ${day1Expr} AS is_day1_blocked, ${escExpr} AS needs_ws_escalation
      ) ws_gate
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS row_cnt,
          (ARRAY_AGG(t_s.recorded_date ORDER BY t_s.recorded_date DESC))[1] AS cur_date,
          (ARRAY_AGG(t_s.recorded_date ORDER BY t_s.recorded_date DESC))[2] AS prev_date,
          (ARRAY_AGG(t_s.save_count ORDER BY t_s.recorded_date DESC))[1] AS cur_saves,
          (ARRAY_AGG(t_s.save_count ORDER BY t_s.recorded_date DESC))[2] AS prev_saves,
          (ARRAY_AGG(t_s.repin_count ORDER BY t_s.recorded_date DESC))[1] AS cur_repins,
          (ARRAY_AGG(t_s.repin_count ORDER BY t_s.recorded_date DESC))[2] AS prev_repins,
          (ARRAY_AGG(t_s.is_hydrated ORDER BY t_s.recorded_date DESC))[2] AS prev_is_hydrated
        FROM (
          SELECT pdm.recorded_date, pdm.save_count, pdm.repin_count, pdm.is_hydrated
          FROM pins_daily_metrics pdm
          WHERE ws_gate.needs_ws_escalation AND pdm.pin_id = ws_gate.pin_id AND pdm.recorded_date >= ws_gate.anchor_date AND pdm.save_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC LIMIT 2
        ) t_s
      ) ws_save_lat ON TRUE
    ) ws_eval
  ) ws_vel ON TRUE`]);
}

/**
 * Repin 24h delta lateral evaluated strictly on gaining pins (`ws_win_gain > 0`),
 * avoiding wasted `pins_daily_metrics` repin probes on the 90%+ non-gaining universe.
 */
export function buildPulseRepinDeltaLateralFrag(
  alias = 'su',
  anchorCol = 'su.anchor_date',
  { saveVelCol = 'ump_daily_save_velocity', deltaSavesCol = 'ump_delta_saves_24h' } = {}
) {
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_CEILING_VALUE;
  const day1Expr = buildDay1BlockedExpr(alias, anchorCol);
  const escExpr = buildNeedsEscalationExpr(alias, anchorCol, day1Expr, { saveVelCol, deltaSavesCol });
  const repinJumpPred = buildRepinHydrationJumpPredSql({
    curRepins: 'ws_repin_lat.cur_repins', prevRepins: 'ws_repin_lat.prev_repins',
    curSaves: 'ws_repin_lat.cur_saves', prevSaves: 'ws_repin_lat.prev_saves',
    prevIsHydrated: 'ws_repin_lat.prev_is_hydrated'
  });
  const repinVelExpr = `CASE
    WHEN ws_r_gate.is_day1_blocked THEN NULL::double precision
    WHEN NOT ws_r_gate.needs_ws_escalation THEN
      CASE
        WHEN ws_r_gate.master_repin_vel IS NULL THEN NULL::double precision
        WHEN ws_r_gate.ump_repin_count >= ${ceil}
          OR (ws_r_gate.ump_repin_count IS NOT NULL AND (ws_r_gate.ump_repin_count - COALESCE(ws_r_gate.ump_delta_repins_24h, ROUND(ws_r_gate.master_repin_vel::numeric)::bigint, 0)) >= ${ceil})
          THEN 0::double precision
        ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ws_r_gate.master_repin_vel))
      END
    WHEN COALESCE(ws_repin_lat.row_cnt, 0) < 2 OR ws_repin_lat.cur_date IS NULL OR ws_repin_lat.cur_date <= ws_r_gate.anchor_date THEN NULL::double precision
    WHEN ws_repin_lat.cur_repins >= ${ceil} OR ws_repin_lat.prev_repins >= ${ceil} OR ${repinJumpPred} THEN 0::double precision
    ELSE LEAST(${cap}::double precision, ROUND(GREATEST(0, ws_repin_lat.cur_repins - ws_repin_lat.prev_repins)::numeric / GREATEST(1, (ws_repin_lat.cur_date - ws_repin_lat.prev_date)), 2)::double precision)
  END`;
  return sqlFrag([`LEFT JOIN LATERAL (
    SELECT CASE WHEN ws_r_eval.daily_repin_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ws_r_eval.daily_repin_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_repins_24h
    FROM (
      SELECT (${repinVelExpr}) AS daily_repin_velocity
      FROM (
        SELECT
          ${anchorCol} AS anchor_date, ${alias}.pin_id, ${alias}.repin_count AS ump_repin_count,
          ${alias}.delta_repins_24h AS ump_delta_repins_24h, ${alias}.daily_repin_velocity AS master_repin_vel,
          ${day1Expr} AS is_day1_blocked, ${escExpr} AS needs_ws_escalation
      ) ws_r_gate
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS row_cnt,
          (ARRAY_AGG(t_r.recorded_date ORDER BY t_r.recorded_date DESC))[1] AS cur_date,
          (ARRAY_AGG(t_r.recorded_date ORDER BY t_r.recorded_date DESC))[2] AS prev_date,
          (ARRAY_AGG(t_r.repin_count ORDER BY t_r.recorded_date DESC))[1] AS cur_repins,
          (ARRAY_AGG(t_r.repin_count ORDER BY t_r.recorded_date DESC))[2] AS prev_repins,
          (ARRAY_AGG(t_r.save_count ORDER BY t_r.recorded_date DESC))[1] AS cur_saves,
          (ARRAY_AGG(t_r.save_count ORDER BY t_r.recorded_date DESC))[2] AS prev_saves,
          (ARRAY_AGG(t_r.is_hydrated ORDER BY t_r.recorded_date DESC))[2] AS prev_is_hydrated
        FROM (
          SELECT pdm.recorded_date, pdm.repin_count, pdm.save_count, pdm.is_hydrated
          FROM pins_daily_metrics pdm
          WHERE ws_r_gate.needs_ws_escalation AND pdm.pin_id = ws_r_gate.pin_id AND pdm.recorded_date >= ws_r_gate.anchor_date AND pdm.repin_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC LIMIT 2
        ) t_r
      ) ws_repin_lat ON TRUE
    ) ws_r_eval
  ) ws_repin ON TRUE`]);
}

function buildRecent3dPdmCteFrag() {
  const endJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 's3.cur_saves', prevSaves: 's3.prev_saves',
    curRepins: 's3.cur_repins', prevRepins: 's3.prev_repins',
    prevIsHydrated: 's3.prev_is_hydrated', curDate: 's3.cur_date',
    prevDate: 's3.prev_date', createdAt: 's3.created_at_pinterest'
  });
  const stepJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 'w3.save_count', prevSaves: 'w3.lag_saves',
    curRepins: 'w3.repin_count', prevRepins: 'w3.lag_repins',
    prevIsHydrated: 'w3.lag_hyd', curDate: 'w3.recorded_date',
    prevDate: 'w3.lag_date', createdAt: 'w3.created_at_pinterest'
  });
  const lsDate = "(a3.last_scraped_at AT TIME ZONE 'UTC')::date";
  return sqlFrag([`,
    pa_recent_pdm_3d AS MATERIALIZED (
      SELECT
        s3.pin_id,
        CASE
          WHEN s3.row_cnt < 2 OR s3.cur_date IS NULL OR s3.prev_date IS NULL OR s3.cur_date <= s3.prev_date THEN NULL::bigint
          WHEN COALESCE(s3.ump_save_count, 0) >= ${PINTEREST_CEILING_VALUE} OR s3.cur_saves >= ${PINTEREST_CEILING_VALUE} OR s3.prev_saves >= ${PINTEREST_CEILING_VALUE} OR COALESCE(s3.has_ceil, FALSE) THEN 0::bigint
          WHEN COALESCE(s3.has_step_jump, FALSE) OR ${endJumpSql} THEN 0::bigint
          ELSE LEAST(75000::bigint, GREATEST(0::bigint, (s3.cur_saves - s3.prev_saves)::bigint))
        END AS gains_3d
      FROM (
        SELECT
          t3.pin_id, MAX(t3.ump_save_count) AS ump_save_count, MAX(t3.created_at_pinterest) AS created_at_pinterest,
          COUNT(*)::int AS row_cnt, MAX(t3.recorded_date) AS cur_date, MIN(t3.recorded_date) AS prev_date,
          MAX(t3.save_count) FILTER (WHERE t3.is_last) AS cur_saves,
          MAX(t3.save_count) FILTER (WHERE t3.lag_date IS NULL) AS prev_saves,
          MAX(t3.repin_count) FILTER (WHERE t3.is_last) AS cur_repins,
          MAX(t3.repin_count) FILTER (WHERE t3.lag_date IS NULL) AS prev_repins,
          BOOL_OR(t3.is_hydrated) FILTER (WHERE t3.lag_date IS NULL) AS prev_is_hydrated,
          COALESCE(BOOL_OR(t3.save_count >= ${PINTEREST_CEILING_VALUE}), FALSE) AS has_ceil,
          COALESCE(BOOL_OR(t3.step_jump), FALSE) AS has_step_jump
        FROM (
          SELECT w3.*,
            CASE
              WHEN w3.lag_date IS NOT NULL AND w3.lag_saves = 0 AND COALESCE(w3.lag_hyd, FALSE) = FALSE THEN TRUE
              WHEN w3.lag_date IS NOT NULL AND w3.save_count > COALESCE(w3.lag_saves, 0) AND (${stepJumpSql}) THEN TRUE
              ELSE FALSE
            END AS step_jump
          FROM (
            SELECT
              g3.pin_id, g3.ump_save_count, g3.created_at_pinterest,
              r3.recorded_date, r3.save_count, r3.repin_count, r3.is_hydrated,
              LAG(r3.recorded_date) OVER w3_win AS lag_date, LAG(r3.save_count) OVER w3_win AS lag_saves,
              LAG(r3.repin_count) OVER w3_win AS lag_repins, LAG(r3.is_hydrated) OVER w3_win AS lag_hyd,
              (LEAD(r3.recorded_date) OVER w3_win IS NULL) AS is_last
            FROM (
              SELECT
                a3.pin_id,
                a3.save_count AS ump_save_count,
                a3.created_at_pinterest,
                GREATEST(a3.anchor_date, dt.d_today - 3) AS min_date,
                dt.d_today AS max_date
              FROM live_universe a3
              CROSS JOIN (SELECT (NOW() AT TIME ZONE 'UTC')::date AS d_today) dt
              JOIN pins_daily_metrics r0
                ON r0.pin_id = a3.pin_id
               AND r0.recorded_date >= GREATEST(a3.anchor_date, dt.d_today - 3)
               AND r0.recorded_date >= dt.d_today - 3
               AND r0.recorded_date <= dt.d_today
               AND r0.save_count IS NOT NULL
              WHERE a3.is_hydrated = TRUE
                AND a3.anchor_date IS NOT NULL
                AND NOT (a3.last_scraped_at IS NOT NULL AND ${lsDate} <= a3.anchor_date)
              GROUP BY a3.pin_id, a3.save_count, a3.created_at_pinterest, a3.anchor_date, dt.d_today
              HAVING COUNT(*) >= 2 AND MAX(r0.save_count) > MIN(r0.save_count)
              OFFSET 0
            ) g3
            JOIN pins_daily_metrics r3
              ON r3.pin_id = g3.pin_id
             AND r3.recorded_date >= g3.min_date
             AND r3.recorded_date <= g3.max_date
             AND r3.save_count IS NOT NULL
            WINDOW w3_win AS (PARTITION BY g3.pin_id ORDER BY r3.recorded_date ASC)
          ) w3
        ) t3
        GROUP BY t3.pin_id
      ) s3
    )`]);
}

export const RECENT_3D_PDM_CTE_FRAG = buildRecent3dPdmCteFrag();

function sanitizeFolderList(rawFolders) {
  return parseJsonArray(rawFolders).map((f) => (f && typeof f === 'object'
    ? markWireDecoded({ ...f, folder_name: f.folder_name != null ? decodeHtmlEntities(f.folder_name) : '' })
    : f));
}

export function sanitizeWinningPinRow(row) {
  if (!row || typeof row !== 'object') return row;
  const serpKeywords = parseJsonArray(row.serp_keywords).map((kw) => (kw && typeof kw === 'object'
    ? markWireDecoded({
        ...kw,
        keyword_text: kw.keyword_text != null ? decodeHtmlEntities(kw.keyword_text) : '',
        folders: sanitizeFolderList(kw.folders)
      })
    : kw));
  const trackedFolders = sanitizeFolderList(row.tracked_folders);
  const directFolders = Array.isArray(row.folders) ? sanitizeFolderList(row.folders) : [];
  return markWireDecoded({
    ...row,
    ...(row.keyword_text != null ? { keyword_text: decodeHtmlEntities(row.keyword_text) } : {}),
    ...(row.matched_keyword_text != null ? { matched_keyword_text: decodeHtmlEntities(row.matched_keyword_text) } : {}),
    ...(directFolders.length > 0 ? { folders: directFolders } : {}),
    ...(row.visual_annotations !== undefined
      ? { visual_annotations: sanitizeVisualAnnotations(row.visual_annotations).map((t) => decodeHtmlEntities(t)) }
      : {}),
    serp_keywords: serpKeywords,
    tracked_folders: trackedFolders,
    title: row.title != null ? decodeHtmlEntities(row.title) : '',
    board_name: row.board_name != null ? decodeHtmlEntities(row.board_name) : '',
    ...(row.description != null ? { description: decodeHtmlEntities(row.description) } : {}),
    image_url: sanitizeHttpUrl(toSafePrimitiveString(row.image_url), { allowRelative: false }) || '',
    destination_url: sanitizeDestinationUrl(toSafePrimitiveString(row.destination_url)) || ''
  });
}

export function mapSinglePassKpis(r, win, windowDays) {
  const totalWindowGain = r.total_window_saves_gain !== undefined
    ? Number(r.total_window_saves_gain || 0)
    : Number(r.total_delta_saves_24h || 0);
  const total24hVel = r.total_24h_saves_velocity !== undefined
    ? Number(r.total_24h_saves_velocity || 0)
    : totalWindowGain;
  return {
    window: win,
    window_days: windowDays,
    total_active_serp_pins: Number(r.total_active_serp_pins || 0),
    total_active_serp_slots: Number(r.total_active_serp_slots || 0),
    active_pins_24h: Number(r.active_pins_24h || 0),
    pins_gaining_in_window: Number(r.pins_gaining_in_window || 0),
    total_window_saves_gain: totalWindowGain,
    total_24h_saves_velocity: total24hVel,
    total_24h_repins_delta: Number(r.total_24h_repins_delta || 0),
    fresh_rocket_pins_30d_count: Number(r.fresh_rocket_pins_30d_count || 0),
    fresh_rocket_pins_14d_count: Number(r.fresh_rocket_pins_14d_count || 0),
    vault_surge_pins_count: Number(r.vault_surge_pins_count || 0),
    domainless_viral_pins_count: Number(r.domainless_viral_pins_count || 0),
    active_domains_24h: Number(r.active_domains_24h || 0),
    active_creators_24h: Number(r.active_creators_24h || 0),
    avg_velocity_24h: Number(r.avg_velocity_24h || 0),
    max_velocity_24h: Number(r.max_velocity_24h || 0),
    total_delta_saves_24h: Number(r.total_delta_saves_24h || 0)
  };
}
