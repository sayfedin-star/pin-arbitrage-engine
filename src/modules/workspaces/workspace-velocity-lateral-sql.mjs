/**
 * Two-Tier Sub-5ms Workspace Daily Velocity Lateral SQL Builder
 * (`src/modules/workspaces/workspace-velocity-lateral-sql.mjs`)
 *
 * Layer-3 pure leaf inside `src/modules/workspaces/` (`< 300 LOC`, 0 SCCs).
 * Imports ONLY `../../lib/sql-guards.mjs` and `../../lib/live-pin-sql.mjs`.
 *
 * Guarantees:
 * - Tombstone Nulling (Owner Override #2 Rule B): archived `404`/`410` pins emit `NULL`
 *   for live velocities/deltas with `0` `pins_daily_metrics` reads.
 * - Global Day-1 Short-Circuit (`S8-10`): skips `pins_daily_metrics` ONLY on `anchor_date IS NULL`,
 *   `last_scraped_at::date <= anchor_date`, or single-day global capture; unconsolidated multi-day
 *   pins (`ump` velocity columns NULL) escalate to `pins_daily_metrics` (`LIMIT 2`).
 * - Tier-1 Zero-Buffer Fast Path & Tier-2 `One-Time Filter` Lateral Escalation (`LIMIT 2` per metric).
 * - Canonical multi-stage hydration-jump Rules 1-5 & `10,000,001` (`10M+`) both-endpoint suppression.
 */

import { assertSafeSqlColumn, assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';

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
 * Canonical PostgreSQL boolean predicate for save multi-stage hydration jumps (Rules 1-5).
 */
export function buildSaveHydrationJumpPredSql({
  curSaves,
  prevSaves,
  curRepins,
  prevRepins,
  prevIsHydrated,
  curDate,
  prevDate,
  createdAt
}) {
  return `(${prevSaves} IS NULL
          OR ${prevSaves} < 0
          OR (${prevSaves} = 0 AND COALESCE(${prevIsHydrated}, FALSE) = FALSE)
          OR (${prevSaves} = 0 AND ${curSaves} >= 100)
          OR (${prevSaves} = 0 AND ${curSaves} > 0 AND NOT (
            (${curDate} - ${prevDate}) >= 1
            AND COALESCE(${curRepins}, 0) < 25
            AND (${curSaves} < 25 OR (
              ${createdAt} IS NOT NULL
              AND EXTRACT(EPOCH FROM (NOW() - ${createdAt})) >= 0
              AND EXTRACT(EPOCH FROM (NOW() - ${createdAt})) / 86400.0 <= 14
              AND ${curSaves} < 50
            ))
          ))
          OR (COALESCE(${prevRepins}, 0) > 0 AND ${prevSaves} = ${prevRepins}
              AND ${curSaves} > COALESCE(NULLIF(${curRepins}, 0), ${prevRepins}) * 1.35)
          OR (COALESCE(${prevRepins}, 0) = 0 AND COALESCE(${curRepins}, 0) >= 25
              AND ${curSaves} >= ${prevSaves} * 2.5)
          OR (${prevSaves} > 0 AND ${curSaves} >= ${prevSaves} * 4
              AND (${curSaves} - ${prevSaves}) >= 2500)
          OR (${prevSaves} < 500 AND (${curSaves} - ${prevSaves}) > 2000
              AND (${curSaves}::numeric / GREATEST(1, ${prevSaves})) > 20))`;
}

/**
 * Canonical PostgreSQL boolean predicate for repin multi-stage hydration jumps.
 */
export function buildRepinHydrationJumpPredSql({
  curRepins,
  prevRepins,
  curSaves,
  prevSaves,
  prevIsHydrated
}) {
  return `(${prevRepins} IS NULL
          OR ${prevRepins} < 0
          OR (${prevIsHydrated} IS FALSE)
          OR (${prevRepins} = 0 AND COALESCE(${prevIsHydrated}, FALSE) = FALSE)
          OR (${prevRepins} = 0 AND ${curRepins} >= 25)
          OR (${prevSaves} IS NOT NULL AND ${curSaves} IS NOT NULL AND (
            (${prevSaves} = 0 AND ${curSaves} >= 100)
            OR (${prevSaves} > 0 AND ${curSaves} >= ${prevSaves} * 4 AND (${curSaves} - ${prevSaves}) >= 2500)
            OR (${prevSaves} < 500 AND (${curSaves} - ${prevSaves}) > 2000 AND (${curSaves}::numeric / GREATEST(1, ${prevSaves})) > 20)
          ))
          OR (${prevRepins} > 0 AND ${prevRepins} < 100 AND ${curRepins} >= 500
              AND (${curSaves} IS NULL OR ${prevSaves} IS NULL
                OR GREATEST(0, ${curSaves} - ${prevSaves}) < (${curRepins} - ${prevRepins}) * 0.25))
          OR (${prevRepins} > 0 AND ${curRepins} >= ${prevRepins} * 4
              AND (${curRepins} - ${prevRepins}) >= 200
              AND (${curSaves} IS NULL OR ${prevSaves} IS NULL
                OR GREATEST(0, ${curSaves} - ${prevSaves}) < (${curRepins} - ${prevRepins}) * 0.15)))`;
}

/**
 * Emits a `LEFT JOIN LATERAL (...) <lateralAlias> ON TRUE` fragment computing workspace-anchored
 * `daily_save_velocity`, `daily_repin_velocity`, `delta_saves_24h`, `delta_repins_24h`,
 * `has_multi_day_saves`, `has_multi_day_repins`, `is_day1_blocked`, `is_tombstoned`, and
 * `needs_ws_escalation`.
 */
export function buildWorkspaceDailyVelocityLateralSql(
  sql,
  {
    pinIdExpr = 'ump.pin_id',
    umpAlias = 'ump',
    anchorDateCol = 'pa.anchor_date',
    lateralAlias = 'ws_vel',
    knownLive = false
  } = {}
) {
  const pinCol = assertSafeSqlColumn(pinIdExpr);
  const ump = assertSafeTableAlias(umpAlias);
  const anchorCol = assertSafeSqlColumn(anchorDateCol);
  const lat = assertSafeTableAlias(lateralAlias);
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_CEILING_VALUE;
  const isTombstonedSql = knownLive
    ? 'FALSE'
    : `(NOT ${LIVE_MASTER_PIN_PREDICATE_SQL(ump, { hasVelocityColumn: true })})`;

  const saveHydrationPred = buildSaveHydrationJumpPredSql({
    curSaves: 'ws_save_lat.cur_saves',
    prevSaves: 'ws_save_lat.prev_saves',
    curRepins: 'ws_save_lat.cur_repins',
    prevRepins: 'ws_save_lat.prev_repins',
    prevIsHydrated: 'ws_save_lat.prev_is_hydrated',
    curDate: 'ws_save_lat.cur_date',
    prevDate: 'ws_save_lat.prev_date',
    createdAt: 'ws_gate.created_at_pinterest'
  });

  const repinHydrationPred = buildRepinHydrationJumpPredSql({
    curRepins: 'ws_repin_lat.cur_repins',
    prevRepins: 'ws_repin_lat.prev_repins',
    curSaves: 'ws_repin_lat.cur_saves',
    prevSaves: 'ws_repin_lat.prev_saves',
    prevIsHydrated: 'ws_repin_lat.prev_is_hydrated'
  });

  const saveVelExpr = `CASE
        WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN NULL::double precision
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
        WHEN ${saveHydrationPred}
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
        WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN NULL::double precision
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
        WHEN ${repinHydrationPred}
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
          )`;

  const fragment = `LEFT JOIN LATERAL (
    SELECT
      ws_eval.anchor_date,
      ws_eval.is_tombstoned,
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
        ws_gate.is_tombstoned,
        ws_gate.is_day1_blocked,
        ws_gate.needs_ws_escalation,
        CASE
          WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_save_vel IS NOT NULL)
          ELSE (COALESCE(ws_save_lat.row_cnt, 0) >= 2 AND ws_save_lat.cur_date > ws_gate.anchor_date)
        END AS has_multi_day_saves,
        CASE
          WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN FALSE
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
          ${isTombstonedSql} AS is_tombstoned,
          ${day1ShortCircuitSql} AS is_day1_blocked,
          (
            NOT ${isTombstonedSql}
            AND NOT ${day1ShortCircuitSql}
            AND (
              ${ump}.first_discovered_at IS NULL
              OR ${ump}.last_scraped_at IS NULL
              OR (${anchorCol})::date > (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date
              OR (${ump}.daily_save_velocity IS NULL AND ${ump}.daily_repin_velocity IS NULL AND ${ump}.delta_saves_24h IS NULL AND ${ump}.delta_repins_24h IS NULL)
            )
          ) AS needs_ws_escalation
        OFFSET 0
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
        OFFSET 0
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
        OFFSET 0
      ) ws_repin_lat ON TRUE
      OFFSET 0
    ) ws_eval
  ) ${lat} ON TRUE`;

  return rawVelocitySql(sql, fragment);
}
