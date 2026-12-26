/**
 * Helper SQL lateral fragments, single-pass 3d PK LATERAL, wire sanitizers & KPI mappers
 * for `pulse-single-pass-sql.mjs` (`< 270 LOC`).
 */

import { parseJsonArray } from '../../utils.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeVisualAnnotations } from '../../domain/pin-intelligence-titles.mjs';
import { markWireDecoded, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag } from '../../lib/sql-fragments.mjs';
import {
  DAILY_VELOCITY_CAP,
  MAX_24H_VELOCITY_STALENESS_DAYS,
  PINTEREST_METRIC_CEILING,
  ROLLING_GAINS_3D_MIN_SPAN_DAYS,
  buildDay1AnchorBlockedSql
} from '../../lib/hydration-sql.mjs';
import {
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../workspaces/workspace-velocity-lateral-sql.mjs';

const PULSE_WINDOW_DAYS = Object.freeze({ '24h': 1, '3d': ROLLING_GAINS_3D_MIN_SPAN_DAYS });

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

function buildDay1BlockedExpr(alias, anchorCol) {
  return buildDay1AnchorBlockedSql({
    anchorDateExpr: anchorCol,
    lastScrapedAtExpr: `${alias}.last_scraped_at`,
    firstDiscoveredAtExpr: `${alias}.first_discovered_at`,
    blockNullAnchor: true,
    blockTodayAnchor: false
  });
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
 * Save-only workspace daily velocity lateral delegated to Phase 0 `workspace-velocity-lateral-sql.mjs` (`S1`).
 */
export function buildPulseSaveVelocityLateralFrag(alias = 'lu', anchorCol = 'pa.anchor_date') {
  const frag = buildWorkspaceDailyVelocityLateralSql(null, {
    pinIdExpr: `${alias}.pin_id`,
    umpAlias: alias,
    anchorDateCol: anchorCol,
    lateralAlias: 'ws_vel',
    knownLive: true,
    mode: 'saves_only'
  });
  return sqlFrag([frag.text]);
}

/**
 * Repin 24h delta lateral evaluated strictly on gaining pins (`ws_win_gain > 0`),
 * delegated to Phase 0 `workspace-velocity-lateral-sql.mjs` (`S1`) with `{ curDate, prevDate, createdAt }`.
 */
export function buildPulseRepinDeltaLateralFrag(alias = 'su', anchorCol = 'su.anchor_date') {
  const frag = buildWorkspaceDailyVelocityLateralSql(null, {
    pinIdExpr: `${alias}.pin_id`,
    umpAlias: alias,
    anchorDateCol: anchorCol,
    lateralAlias: 'ws_repin',
    knownLive: true,
    mode: 'repins_only'
  });
  return sqlFrag([frag.text]);
}

/**
 * Single-pass PK `(pin_id, recorded_date)` LATERAL computing 3d save gains, 24h save velocity,
 * and 24h repin delta directly on `FROM live_universe lu` in ONE `pins_daily_metrics` scan
 * (eliminating 3x PDM scans; exact hydration-jump Rules 1-5 with `{ curDate, prevDate, createdAt }`,
 * `10,000,001` ceiling, Day-1 block, and `LEAST(75000, ...)` parity).
 */
export function buildPulse3dGainsLateralFrag() {
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_METRIC_CEILING;
  const win3d = ROLLING_GAINS_3D_MIN_SPAN_DAYS;
  const cap3d = cap * win3d;
  const day1Expr = buildDay1BlockedExpr('lu', 'lu.anchor_date');
  const escExpr = buildNeedsEscalationExpr('lu', 'lu.anchor_date', day1Expr, {
    saveVelCol: 'daily_save_velocity',
    deltaSavesCol: 'delta_saves_24h'
  });
  const endJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 's3.cur_saves', prevSaves: 's3.prev_saves',
    curRepins: 's3.cur_repins', prevRepins: 's3.prev_repins',
    prevIsHydrated: 's3.prev_is_hydrated', curDate: 's3.cur_date',
    prevDate: 's3.prev_date', createdAt: 'lu.created_at_pinterest'
  });
  const stepJumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 't3.save_count', prevSaves: 't3.lag_saves',
    curRepins: 't3.repin_count', prevRepins: 't3.lag_repins',
    prevIsHydrated: 't3.lag_hyd', curDate: 't3.recorded_date',
    prevDate: 't3.lag_date', createdAt: 'lu.created_at_pinterest'
  });
  const save24JumpSql = buildSaveHydrationJumpPredSql({
    curSaves: 's3.s24_cur_saves', prevSaves: 's3.s24_prev_saves',
    curRepins: 's3.s24_cur_repins', prevRepins: 's3.s24_prev_repins',
    prevIsHydrated: 's3.s24_prev_hyd', curDate: 's3.s24_cur_date',
    prevDate: 's3.s24_prev_date', createdAt: 'lu.created_at_pinterest',
    allowNullPrev: true
  });
  const repin24JumpSql = buildRepinHydrationJumpPredSql({
    curRepins: 's3.r24_cur_repins', prevRepins: 's3.r24_prev_repins',
    curSaves: 's3.r24_cur_saves', prevSaves: 's3.r24_prev_saves',
    prevIsHydrated: 's3.r24_prev_hyd', curDate: 's3.r24_cur_date',
    prevDate: 's3.r24_prev_date', createdAt: 'lu.created_at_pinterest',
    allowNullPrev: true
  });
  const staleDays = MAX_24H_VELOCITY_STALENESS_DAYS;
  const save24VelExpr = `CASE
    WHEN (${day1Expr}) THEN NULL::double precision
    WHEN NOT (${escExpr}) THEN
      CASE
        WHEN lu.daily_save_velocity IS NULL THEN NULL::double precision
        WHEN lu.last_scraped_at IS NOT NULL AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date < (dt.d_today - ${staleDays}) THEN NULL::double precision
        WHEN lu.save_count >= ${ceil}
          OR (lu.save_count IS NOT NULL AND (lu.save_count - COALESCE(lu.delta_saves_24h, ROUND(lu.daily_save_velocity::numeric)::bigint, 0)) >= ${ceil})
          THEN 0::double precision
        ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, lu.daily_save_velocity))
      END
    WHEN COALESCE(s3.row_cnt, 0) < 2 OR s3.s24_cur_date IS NULL OR s3.s24_cur_date <= lu.anchor_date THEN NULL::double precision
    WHEN s3.s24_cur_date < (dt.d_today - ${staleDays}) THEN NULL::double precision
    WHEN s3.s24_cur_saves >= ${ceil} OR s3.s24_prev_saves >= ${ceil} OR ${save24JumpSql} THEN 0::double precision
    ELSE LEAST(${cap}::double precision, ROUND(GREATEST(0, s3.s24_cur_saves - s3.s24_prev_saves)::numeric / GREATEST(1, (s3.s24_cur_date - s3.s24_prev_date)), 2)::double precision)
  END`;
  const repin24VelExpr = `CASE
    WHEN (${day1Expr}) THEN NULL::double precision
    WHEN NOT (${escExpr}) THEN
      CASE
        WHEN lu.daily_repin_velocity IS NULL THEN NULL::double precision
        WHEN lu.last_scraped_at IS NOT NULL AND (lu.last_scraped_at AT TIME ZONE 'UTC')::date < (dt.d_today - ${staleDays}) THEN NULL::double precision
        WHEN lu.repin_count >= ${ceil}
          OR (lu.repin_count IS NOT NULL AND (lu.repin_count - COALESCE(lu.delta_repins_24h, ROUND(lu.daily_repin_velocity::numeric)::bigint, 0)) >= ${ceil})
          THEN 0::double precision
        ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, lu.daily_repin_velocity))
      END
    WHEN COALESCE(s3.r_row_cnt, 0) < 2 OR s3.r24_cur_date IS NULL OR s3.r24_cur_date <= lu.anchor_date THEN NULL::double precision
    WHEN s3.r24_cur_date < (dt.d_today - ${staleDays}) THEN NULL::double precision
    WHEN s3.r24_cur_repins >= ${ceil} OR s3.r24_prev_repins >= ${ceil} OR ${repin24JumpSql} THEN 0::double precision
    ELSE LEAST(${cap}::double precision, ROUND(GREATEST(0, s3.r24_cur_repins - s3.r24_prev_repins)::numeric / GREATEST(1, (s3.r24_cur_date - s3.r24_prev_date)), 2)::double precision)
  END`;
  return sqlFrag([`CROSS JOIN LATERAL (
    SELECT
      ev.gains_3d,
      ev.daily_save_velocity,
      CASE WHEN ev.daily_save_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ev.daily_save_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_saves_24h,
      CASE WHEN ev.daily_repin_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ev.daily_repin_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_repins_24h
    FROM (
      SELECT
        -- Breakout Radar 3d intentionally captures cumulative post-anchor breakouts observed inside [d_today - 3, d_today]
        -- (cur_date > prev_date with row_cnt >= 2, incl. 1-2d newborn breakouts) while clamping to cap * 3 and suppressing jumps/ceilings.
        CASE
          WHEN s3.row_cnt < 2 OR s3.cur_date IS NULL OR s3.prev_date IS NULL OR s3.cur_date <= s3.prev_date THEN NULL::bigint
          WHEN COALESCE(lu.save_count, 0) >= ${ceil} OR s3.cur_saves >= ${ceil} OR s3.prev_saves >= ${ceil} OR COALESCE(s3.has_ceil, FALSE) THEN 0::bigint
          WHEN COALESCE(s3.has_step_jump, FALSE) OR ${endJumpSql} THEN 0::bigint
          ELSE LEAST(${cap3d}::bigint, GREATEST(0::bigint, (s3.cur_saves - s3.prev_saves)::bigint))
        END AS gains_3d,
        (${save24VelExpr}) AS daily_save_velocity,
        (${repin24VelExpr}) AS daily_repin_velocity
      FROM (
        SELECT
          COUNT(*) FILTER (WHERE t3.save_count IS NOT NULL)::int AS row_cnt,
          MAX(t3.recorded_date) FILTER (WHERE t3.save_count IS NOT NULL) AS cur_date,
          MIN(t3.recorded_date) FILTER (WHERE t3.save_count IS NOT NULL) AS prev_date,
          MAX(t3.save_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.is_last_s) AS cur_saves,
          MAX(t3.save_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.lag_date IS NULL) AS prev_saves,
          MAX(t3.repin_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.is_last_s) AS cur_repins,
          MAX(t3.repin_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.lag_date IS NULL) AS prev_repins,
          BOOL_OR(t3.is_hydrated) FILTER (WHERE t3.save_count IS NOT NULL AND t3.lag_date IS NULL) AS prev_is_hydrated,
          COALESCE(BOOL_OR(t3.save_count >= ${ceil}) FILTER (WHERE t3.save_count IS NOT NULL), FALSE) AS has_ceil,
          COALESCE(BOOL_OR(
            CASE
              WHEN t3.save_count IS NOT NULL AND t3.lag_date IS NOT NULL AND t3.lag_saves = 0 AND COALESCE(t3.lag_hyd, FALSE) = FALSE THEN TRUE
              WHEN t3.save_count IS NOT NULL AND t3.lag_date IS NOT NULL AND t3.save_count > COALESCE(t3.lag_saves, 0) AND (${stepJumpSql}) THEN TRUE
              ELSE FALSE
            END
          ), FALSE) AS has_step_jump,
          MAX(t3.recorded_date) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 1) AS s24_cur_date,
          MAX(t3.recorded_date) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 2) AS s24_prev_date,
          MAX(t3.save_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 1) AS s24_cur_saves,
          MAX(t3.save_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 2) AS s24_prev_saves,
          MAX(t3.repin_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 1) AS s24_cur_repins,
          MAX(t3.repin_count) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 2) AS s24_prev_repins,
          BOOL_OR(t3.is_hydrated) FILTER (WHERE t3.save_count IS NOT NULL AND t3.rn_s = 2) AS s24_prev_hyd,
          COUNT(*) FILTER (WHERE t3.repin_count IS NOT NULL)::int AS r_row_cnt,
          MAX(t3.recorded_date) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 1) AS r24_cur_date,
          MAX(t3.recorded_date) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 2) AS r24_prev_date,
          MAX(t3.repin_count) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 1) AS r24_cur_repins,
          MAX(t3.repin_count) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 2) AS r24_prev_repins,
          MAX(t3.save_count) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 1) AS r24_cur_saves,
          MAX(t3.save_count) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 2) AS r24_prev_saves,
          BOOL_OR(t3.is_hydrated) FILTER (WHERE t3.repin_count IS NOT NULL AND t3.rn_r = 2) AS r24_prev_hyd
        FROM (
          SELECT
            r3.recorded_date, r3.save_count, r3.repin_count, r3.is_hydrated,
            LAG(r3.recorded_date) OVER w3_s AS lag_date,
            LAG(r3.save_count) OVER w3_s AS lag_saves,
            LAG(r3.repin_count) OVER w3_s AS lag_repins,
            LAG(r3.is_hydrated) OVER w3_s AS lag_hyd,
            (LEAD(r3.recorded_date) OVER w3_s IS NULL) AS is_last_s,
            ROW_NUMBER() OVER (PARTITION BY (r3.save_count IS NOT NULL) ORDER BY r3.recorded_date DESC) AS rn_s,
            ROW_NUMBER() OVER (PARTITION BY (r3.repin_count IS NOT NULL) ORDER BY r3.recorded_date DESC) AS rn_r
          FROM pins_daily_metrics r3
          WHERE lu.is_hydrated = TRUE
            AND COALESCE(lu.save_count, 0) < ${ceil}
            AND NOT (${day1Expr})
            AND r3.pin_id = lu.pin_id
            AND r3.recorded_date >= GREATEST(lu.anchor_date, dt.d_today - ${win3d})
            AND r3.recorded_date <= dt.d_today
            AND (r3.save_count IS NOT NULL OR r3.repin_count IS NOT NULL)
          WINDOW w3_s AS (PARTITION BY (r3.save_count IS NOT NULL) ORDER BY r3.recorded_date ASC)
        ) t3
      ) s3
    ) ev
  ) p3`]);
}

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
