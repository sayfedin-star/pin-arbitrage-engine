/**
 * Two-Tier Sub-5ms Workspace Daily Velocity Lateral SQL Builder
 * (`src/modules/workspaces/workspace-velocity-lateral-sql.mjs`)
 *
 * Layer-3 pure leaf inside `src/modules/workspaces/` (`< 240 LOC`, 0 SCCs).
 * Imports ONLY `../../lib/sql-guards.mjs`.
 *
 * Guarantees:
 * - Global Day-1 Short-Circuit: skips `pins_daily_metrics` when `anchor_date IS NULL`,
 *   `last_scraped_at::date <= anchor_date`, single-day global capture
 *   (`last_scraped_at::date <= first_discovered_at::date`), or `ump` has no velocity/delta yet.
 * - Tier-1 Zero-Buffer Fast Path: when pin admission predates/matches `first_discovered_at`,
 *   reuses `ump.daily_save_velocity`/`ump.daily_repin_velocity` with `0` extra buffer hits.
 * - Tier-2 `One-Time Filter` Lateral Escalation: ONLY when `needs_ws_escalation = TRUE`,
 *   reads indexed `pins_daily_metrics (pin_id, recorded_date DESC) LIMIT 2` independently for
 *   non-null saves and non-null repins.
 * - `10,000,001` (`10M+`) Ceiling Suppression on BOTH latest AND baseline endpoints across
 *   Tier-1 and Tier-2 (saves & repins).
 */

import { assertSafeSqlColumn, assertSafeTableAlias } from '../../lib/sql-guards.mjs';

const DAILY_VELOCITY_CAP = 25000;
const PINTEREST_CEILING_VALUE = 10000001;

export function rawVelocitySql(sql, text) {
  if (sql && typeof sql.unsafe === 'function') {
    return sql.unsafe(text);
  }
  return {
    __sqlFrag: true,
    strings: [text],
    raw: [text],
    args: [],
    toString: () => text
  };
}

/**
 * Emits a `LEFT JOIN LATERAL (...) <lateralAlias> ON TRUE` fragment computing workspace-anchored
 * `daily_save_velocity`, `daily_repin_velocity`, `delta_saves_24h`, `delta_repins_24h`,
 * `has_multi_day_saves`, `has_multi_day_repins`, `is_day1_blocked`, and `needs_ws_escalation`.
 */
export function buildWorkspaceDailyVelocityLateralSql(
  sql,
  {
    pinIdExpr = 'ump.pin_id',
    umpAlias = 'ump',
    anchorDateCol = 'pa.anchor_date',
    lateralAlias = 'ws_vel'
  } = {}
) {
  const pinCol = assertSafeSqlColumn(pinIdExpr);
  const ump = assertSafeTableAlias(umpAlias);
  const anchorCol = assertSafeSqlColumn(anchorDateCol);
  const lat = assertSafeTableAlias(lateralAlias);
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_CEILING_VALUE;

  const saveVelExpr = `CASE
        WHEN ws_gate.is_day1_blocked THEN NULL::double precision
        WHEN NOT ws_gate.needs_ws_escalation THEN
          CASE
            WHEN ws_gate.master_save_vel IS NULL THEN NULL::double precision
            WHEN ws_gate.ump_save_count >= ${ceil}
              OR (ws_gate.ump_save_count IS NOT NULL
                AND (ws_gate.ump_save_count - COALESCE(ws_gate.ump_delta_saves_24h, ROUND(ws_gate.master_save_vel::numeric)::bigint, 0)) >= ${ceil})
              THEN 0::double precision
            ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ws_gate.master_save_vel))
          END
        WHEN COALESCE(ws_save_lat.row_cnt, 0) < 2
          OR ws_save_lat.cur_date IS NULL
          OR ws_save_lat.cur_date <= ws_gate.anchor_date
          THEN NULL::double precision
        WHEN ws_save_lat.cur_saves >= ${ceil}
          OR ws_save_lat.prev_saves >= ${ceil}
          THEN 0::double precision
        WHEN ws_save_lat.prev_saves IS NULL
          OR ws_save_lat.prev_saves < 0
          OR (ws_save_lat.prev_saves = 0 AND COALESCE(ws_save_lat.prev_is_hydrated, FALSE) = FALSE)
          OR (ws_save_lat.prev_saves = 0 AND ws_save_lat.cur_saves >= 100)
          OR (ws_save_lat.prev_saves = 0 AND ws_save_lat.cur_saves > 0 AND NOT (
            (ws_save_lat.cur_date - ws_save_lat.prev_date) >= 1
            AND COALESCE(ws_save_lat.cur_repins, 0) < 25
            AND (ws_save_lat.cur_saves < 25 OR (
              ws_gate.created_at_pinterest IS NOT NULL
              AND EXTRACT(EPOCH FROM (NOW() - ws_gate.created_at_pinterest)) >= 0
              AND EXTRACT(EPOCH FROM (NOW() - ws_gate.created_at_pinterest)) / 86400.0 <= 14
              AND ws_save_lat.cur_saves < 50
            ))
          ))
          OR (COALESCE(ws_save_lat.prev_repins, 0) > 0 AND ws_save_lat.prev_saves = ws_save_lat.prev_repins
              AND ws_save_lat.cur_saves > COALESCE(NULLIF(ws_save_lat.cur_repins, 0), ws_save_lat.prev_repins) * 1.35)
          OR (COALESCE(ws_save_lat.prev_repins, 0) = 0 AND COALESCE(ws_save_lat.cur_repins, 0) >= 25
              AND ws_save_lat.cur_saves >= ws_save_lat.prev_saves * 2.5)
          OR (ws_save_lat.prev_saves > 0 AND ws_save_lat.cur_saves >= ws_save_lat.prev_saves * 4
              AND (ws_save_lat.cur_saves - ws_save_lat.prev_saves) >= 2500)
          OR (ws_save_lat.prev_saves < 500 AND (ws_save_lat.cur_saves - ws_save_lat.prev_saves) > 2000
              AND (ws_save_lat.cur_saves::numeric / GREATEST(1, ws_save_lat.prev_saves)) > 20)
          THEN 0::double precision
        ELSE LEAST(
          ${cap}::double precision,
          ROUND(
            GREATEST(0, ws_save_lat.cur_saves - ws_save_lat.prev_saves)::numeric
            / GREATEST(1, (ws_save_lat.cur_date - ws_save_lat.prev_date)),
            2
          )::double precision
        )
      END`;

  const repinVelExpr = `CASE
        WHEN ws_gate.is_day1_blocked THEN NULL::double precision
        WHEN NOT ws_gate.needs_ws_escalation THEN
          CASE
            WHEN ws_gate.master_repin_vel IS NULL THEN NULL::double precision
            WHEN ws_gate.ump_repin_count >= ${ceil}
              OR (ws_gate.ump_repin_count IS NOT NULL
                AND (ws_gate.ump_repin_count - COALESCE(ws_gate.ump_delta_repins_24h, ROUND(ws_gate.master_repin_vel::numeric)::bigint, 0)) >= ${ceil})
              THEN 0::double precision
            ELSE LEAST(${cap}::double precision, GREATEST(0::double precision, ws_gate.master_repin_vel))
          END
        WHEN COALESCE(ws_repin_lat.row_cnt, 0) < 2
          OR ws_repin_lat.cur_date IS NULL
          OR ws_repin_lat.cur_date <= ws_gate.anchor_date
          THEN NULL::double precision
        WHEN ws_repin_lat.cur_repins >= ${ceil}
          OR ws_repin_lat.prev_repins >= ${ceil}
          THEN 0::double precision
        WHEN ws_repin_lat.prev_repins IS NULL
          OR ws_repin_lat.prev_repins < 0
          OR (ws_repin_lat.prev_repins = 0 AND COALESCE(ws_repin_lat.prev_is_hydrated, FALSE) = FALSE)
          OR (ws_repin_lat.prev_repins = 0 AND ws_repin_lat.cur_repins >= 25)
          OR (ws_repin_lat.prev_repins > 0 AND ws_repin_lat.prev_repins < 100 AND ws_repin_lat.cur_repins >= 500
              AND (ws_repin_lat.cur_saves IS NULL OR ws_repin_lat.prev_saves IS NULL
                OR GREATEST(0, ws_repin_lat.cur_saves - ws_repin_lat.prev_saves) < (ws_repin_lat.cur_repins - ws_repin_lat.prev_repins) * 0.25))
          OR (ws_repin_lat.prev_repins > 0 AND ws_repin_lat.cur_repins >= ws_repin_lat.prev_repins * 4
              AND (ws_repin_lat.cur_repins - ws_repin_lat.prev_repins) >= 200
              AND (ws_repin_lat.cur_saves IS NULL OR ws_repin_lat.prev_saves IS NULL
                OR GREATEST(0, ws_repin_lat.cur_saves - ws_repin_lat.prev_saves) < (ws_repin_lat.cur_repins - ws_repin_lat.prev_repins) * 0.15))
          THEN 0::double precision
        ELSE LEAST(
          ${cap}::double precision,
          ROUND(
            GREATEST(0, ws_repin_lat.cur_repins - ws_repin_lat.prev_repins)::numeric
            / GREATEST(1, (ws_repin_lat.cur_date - ws_repin_lat.prev_date)),
            2
          )::double precision
        )
      END`;

  const day1ShortCircuitSql = `(
            (${anchorCol})::date IS NULL
            OR (${ump}.last_scraped_at IS NOT NULL AND (${ump}.last_scraped_at AT TIME ZONE 'UTC')::date <= (${anchorCol})::date)
            OR (${ump}.first_discovered_at IS NOT NULL AND ${ump}.last_scraped_at IS NOT NULL AND (${ump}.last_scraped_at AT TIME ZONE 'UTC')::date <= (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date)
            OR (${ump}.daily_save_velocity IS NULL AND ${ump}.daily_repin_velocity IS NULL AND ${ump}.delta_saves_24h IS NULL AND ${ump}.delta_repins_24h IS NULL)
          )`;

  const fragment = `LEFT JOIN LATERAL (
    SELECT
      ws_eval.anchor_date,
      ws_eval.is_day1_blocked,
      ws_eval.needs_ws_escalation,
      ws_eval.has_multi_day_saves,
      ws_eval.has_multi_day_repins,
      ws_eval.daily_save_velocity,
      ws_eval.daily_repin_velocity,
      CASE WHEN ws_eval.daily_save_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ws_eval.daily_save_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_saves_24h,
      CASE WHEN ws_eval.daily_repin_velocity IS NOT NULL THEN LEAST(${cap}::bigint, ROUND(ws_eval.daily_repin_velocity::numeric)::bigint) ELSE NULL::bigint END AS delta_repins_24h
    FROM (
      SELECT
        ws_gate.anchor_date,
        ws_gate.is_day1_blocked,
        ws_gate.needs_ws_escalation,
        CASE
          WHEN ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_save_vel IS NOT NULL)
          ELSE (COALESCE(ws_save_lat.row_cnt, 0) >= 2 AND ws_save_lat.cur_date > ws_gate.anchor_date)
        END AS has_multi_day_saves,
        CASE
          WHEN ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_repin_vel IS NOT NULL)
          ELSE (COALESCE(ws_repin_lat.row_cnt, 0) >= 2 AND ws_repin_lat.cur_date > ws_gate.anchor_date)
        END AS has_multi_day_repins,
        (${saveVelExpr}) AS daily_save_velocity,
        (${repinVelExpr}) AS daily_repin_velocity
      FROM (
        SELECT
          (${anchorCol})::date AS anchor_date,
          ${pinCol} AS pin_id,
          ${ump}.save_count AS ump_save_count,
          ${ump}.repin_count AS ump_repin_count,
          ${ump}.delta_saves_24h AS ump_delta_saves_24h,
          ${ump}.delta_repins_24h AS ump_delta_repins_24h,
          ${ump}.daily_save_velocity AS master_save_vel,
          ${ump}.daily_repin_velocity AS master_repin_vel,
          ${ump}.created_at_pinterest AS created_at_pinterest,
          ${day1ShortCircuitSql} AS is_day1_blocked,
          (
            NOT ${day1ShortCircuitSql}
            AND (
              ${ump}.first_discovered_at IS NULL
              OR ${ump}.last_scraped_at IS NULL
              OR (${anchorCol})::date > (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date
            )
          ) AS needs_ws_escalation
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
          WHERE ws_gate.needs_ws_escalation
            AND pdm.pin_id = ws_gate.pin_id
            AND pdm.recorded_date >= ws_gate.anchor_date
            AND pdm.save_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC
          LIMIT 2
        ) t_s
      ) ws_save_lat ON TRUE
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
          WHERE ws_gate.needs_ws_escalation
            AND pdm.pin_id = ws_gate.pin_id
            AND pdm.recorded_date >= ws_gate.anchor_date
            AND pdm.repin_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC
          LIMIT 2
        ) t_r
      ) ws_repin_lat ON TRUE
    ) ws_eval
  ) ${lat} ON TRUE`;

  return rawVelocitySql(sql, fragment);
}
