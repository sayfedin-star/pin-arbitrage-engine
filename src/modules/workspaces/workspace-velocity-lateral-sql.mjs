/**
 * Two-Tier Sub-5ms Workspace Daily Velocity Lateral SQL Builder
 * (`src/modules/workspaces/workspace-velocity-lateral-sql.mjs`)
 *
 * Layer-3 pure leaf inside `src/modules/workspaces/` (`< 260 NL`, 0 SCCs).
 * Imports ONLY `../../lib/sql-guards.mjs`, `../../lib/live-pin-sql.mjs`, and `../../lib/hydration-sql.mjs`.
 *
 * Guarantees:
 * - Tombstone Nulling (Owner Override #2 Rule B): archived `404`/`410` pins emit `NULL`
 *   for live velocities/deltas with `0` `pins_daily_metrics` reads.
 * - Global Day-1 Short-Circuit (`S8-10`): skips `pins_daily_metrics` ONLY on `anchor_date IS NULL`,
 *   `last_scraped_at::date <= anchor_date`, or single-day global capture; unconsolidated multi-day
 *   pins (`ump` velocity columns NULL) escalate to `pins_daily_metrics` (`LIMIT 2`).
 * - Tier-1 Zero-Buffer Fast Path & Tier-2 `One-Time Filter` Lateral Escalation (`ROW_NUMBER()` `rn = 1/2`
 *   pivots, zero per-column `ARRAY_AGG` sorts, `mode: 'both' | 'saves_only' | 'repins_only'`).
 * - Canonical multi-stage hydration-jump Rules 1-5 & `10,000,001` (`10M+`) both-endpoint suppression.
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment as rawVelocitySql } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import {
  DAILY_VELOCITY_CAP,
  PINTEREST_CEILING_VALUE,
  MAX_24H_VELOCITY_STALENESS_DAYS,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql,
  buildDay1AnchorBlockedSql,
  buildFastUmpVelocityExprSql
} from '../../lib/hydration-sql.mjs';

export {
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
};

const VALID_VELOCITY_MODES = new Set(['both', 'saves_only', 'repins_only']);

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
    knownLive = false,
    mode = 'both'
  } = {}
) {
  const pinCol = assertSafeSqlColumn(pinIdExpr);
  const ump = assertSafeTableAlias(umpAlias);
  const anchorCol = assertSafeSqlColumn(anchorDateCol);
  const lat = assertSafeTableAlias(lateralAlias);
  const effMode = VALID_VELOCITY_MODES.has(mode) ? mode : 'both';
  const needSaves = effMode === 'both' || effMode === 'saves_only';
  const needRepins = effMode === 'both' || effMode === 'repins_only';
  const cap = DAILY_VELOCITY_CAP;
  const ceil = PINTEREST_CEILING_VALUE;
  const staleDays = MAX_24H_VELOCITY_STALENESS_DAYS;
  const isTombstonedSql = knownLive
    ? 'FALSE'
    : `(NOT ${LIVE_MASTER_PIN_PREDICATE_SQL(ump)})`;

  const saveHydrationPred = needSaves
    ? buildSaveHydrationJumpPredSql({
        curSaves: 'ws_save_lat.cur_saves',
        prevSaves: 'ws_save_lat.prev_saves',
        curRepins: 'ws_save_lat.cur_repins',
        prevRepins: 'ws_save_lat.prev_repins',
        prevIsHydrated: 'ws_save_lat.prev_is_hydrated',
        curDate: 'ws_save_lat.cur_date',
        prevDate: 'ws_save_lat.prev_date',
        createdAt: 'ws_gate.created_at_pinterest',
        allowNullPrev: true
      })
    : 'FALSE';

  const repinHydrationPred = needRepins
    ? buildRepinHydrationJumpPredSql({
        curRepins: 'ws_repin_lat.cur_repins',
        prevRepins: 'ws_repin_lat.prev_repins',
        curSaves: 'ws_repin_lat.cur_saves',
        prevSaves: 'ws_repin_lat.prev_saves',
        prevIsHydrated: 'ws_repin_lat.prev_is_hydrated',
        curDate: 'ws_repin_lat.cur_date',
        prevDate: 'ws_repin_lat.prev_date',
        createdAt: 'ws_gate.created_at_pinterest',
        allowNullPrev: true
      })
    : 'FALSE';

  const tier1SaveVelExpr = needSaves
    ? buildFastUmpVelocityExprSql({
        countExpr: 'ws_gate.ump_save_count',
        velExpr: 'ws_gate.master_save_vel',
        deltaExpr: 'ws_gate.ump_delta_saves_24h',
        lastScrapedAtExpr: 'ws_gate.last_scraped_at',
        outputType: 'double precision'
      })
    : 'NULL::double precision';

  const tier1RepinVelExpr = needRepins
    ? buildFastUmpVelocityExprSql({
        countExpr: 'ws_gate.ump_repin_count',
        velExpr: 'ws_gate.master_repin_vel',
        deltaExpr: 'ws_gate.ump_delta_repins_24h',
        lastScrapedAtExpr: 'ws_gate.last_scraped_at',
        outputType: 'double precision'
      })
    : 'NULL::double precision';

  const saveVelExpr = needSaves
    ? `CASE
        WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN NULL::double precision
        WHEN NOT ws_gate.needs_ws_escalation THEN
          ${tier1SaveVelExpr}
        WHEN COALESCE(ws_save_lat.row_cnt, 0) < 2
          OR ws_save_lat.cur_date IS NULL
          OR ws_save_lat.cur_date <= ws_gate.anchor_date
          THEN NULL::double precision
        WHEN ws_save_lat.cur_date < ((NOW() AT TIME ZONE 'UTC')::date - ${staleDays})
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
      END`
    : 'NULL::double precision';

  const repinVelExpr = needRepins
    ? `CASE
        WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN NULL::double precision
        WHEN NOT ws_gate.needs_ws_escalation THEN
          ${tier1RepinVelExpr}
        WHEN COALESCE(ws_repin_lat.row_cnt, 0) < 2
          OR ws_repin_lat.cur_date IS NULL
          OR ws_repin_lat.cur_date <= ws_gate.anchor_date
          THEN NULL::double precision
        WHEN ws_repin_lat.cur_date < ((NOW() AT TIME ZONE 'UTC')::date - ${staleDays})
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
      END`
    : 'NULL::double precision';

  const hasSavesExpr = needSaves
    ? `CASE
          WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_save_vel IS NOT NULL)
          ELSE (COALESCE(ws_save_lat.row_cnt, 0) >= 2 AND ws_save_lat.cur_date > ws_gate.anchor_date)
        END`
    : 'FALSE';

  const hasRepinsExpr = needRepins
    ? `CASE
          WHEN ws_gate.is_tombstoned OR ws_gate.is_day1_blocked THEN FALSE
          WHEN NOT ws_gate.needs_ws_escalation THEN (ws_gate.master_repin_vel IS NOT NULL)
          ELSE (COALESCE(ws_repin_lat.row_cnt, 0) >= 2 AND ws_repin_lat.cur_date > ws_gate.anchor_date)
        END`
    : 'FALSE';

  const unconsolidatedPred = effMode === 'saves_only'
    ? `(${ump}.daily_save_velocity IS NULL AND ${ump}.delta_saves_24h IS NULL)`
    : (effMode === 'repins_only'
      ? `(${ump}.daily_repin_velocity IS NULL AND ${ump}.delta_repins_24h IS NULL)`
      : `(${ump}.daily_save_velocity IS NULL AND ${ump}.daily_repin_velocity IS NULL AND ${ump}.delta_saves_24h IS NULL AND ${ump}.delta_repins_24h IS NULL)`);

  const saveLateralJoin = needSaves
    ? `
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS row_cnt,
          MAX(t_s.recorded_date) FILTER (WHERE t_s.rn = 1) AS cur_date,
          MAX(t_s.recorded_date) FILTER (WHERE t_s.rn = 2) AS prev_date,
          MAX(t_s.save_count) FILTER (WHERE t_s.rn = 1) AS cur_saves,
          MAX(t_s.save_count) FILTER (WHERE t_s.rn = 2) AS prev_saves,
          MAX(t_s.repin_count) FILTER (WHERE t_s.rn = 1) AS cur_repins,
          MAX(t_s.repin_count) FILTER (WHERE t_s.rn = 2) AS prev_repins,
          BOOL_OR(t_s.is_hydrated) FILTER (WHERE t_s.rn = 2) AS prev_is_hydrated
        FROM (
          SELECT
            pdm.recorded_date, pdm.save_count, pdm.repin_count, pdm.is_hydrated,
            ROW_NUMBER() OVER (ORDER BY pdm.recorded_date DESC) AS rn
          FROM pins_daily_metrics pdm
          WHERE ws_gate.needs_ws_escalation
            AND pdm.pin_id = ws_gate.pin_id
            AND pdm.recorded_date >= ws_gate.anchor_date
            AND pdm.save_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC
          LIMIT 2
        ) t_s
      ) ws_save_lat ON TRUE`
    : '';

  const repinLateralJoin = needRepins
    ? `
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*)::int AS row_cnt,
          MAX(t_r.recorded_date) FILTER (WHERE t_r.rn = 1) AS cur_date,
          MAX(t_r.recorded_date) FILTER (WHERE t_r.rn = 2) AS prev_date,
          MAX(t_r.repin_count) FILTER (WHERE t_r.rn = 1) AS cur_repins,
          MAX(t_r.repin_count) FILTER (WHERE t_r.rn = 2) AS prev_repins,
          MAX(t_r.save_count) FILTER (WHERE t_r.rn = 1) AS cur_saves,
          MAX(t_r.save_count) FILTER (WHERE t_r.rn = 2) AS prev_saves,
          BOOL_OR(t_r.is_hydrated) FILTER (WHERE t_r.rn = 2) AS prev_is_hydrated
        FROM (
          SELECT
            pdm.recorded_date, pdm.repin_count, pdm.save_count, pdm.is_hydrated,
            ROW_NUMBER() OVER (ORDER BY pdm.recorded_date DESC) AS rn
          FROM pins_daily_metrics pdm
          WHERE ws_gate.needs_ws_escalation
            AND pdm.pin_id = ws_gate.pin_id
            AND pdm.recorded_date >= ws_gate.anchor_date
            AND pdm.repin_count IS NOT NULL
          ORDER BY pdm.recorded_date DESC
          LIMIT 2
        ) t_r
      ) ws_repin_lat ON TRUE`
    : '';

  const day1ShortCircuitSql = buildDay1AnchorBlockedSql({
    anchorDateExpr: anchorCol,
    lastScrapedAtExpr: `${ump}.last_scraped_at`,
    firstDiscoveredAtExpr: `${ump}.first_discovered_at`,
    blockNullAnchor: true,
    blockTodayAnchor: false
  });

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
        ${hasSavesExpr} AS has_multi_day_saves,
        ${hasRepinsExpr} AS has_multi_day_repins,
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
          ${ump}.last_scraped_at AS last_scraped_at,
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
              OR ${unconsolidatedPred}
            )
          ) AS needs_ws_escalation
      ) ws_gate${saveLateralJoin}${repinLateralJoin}
    ) ws_eval
  ) ${lat} ON TRUE`;

  return rawVelocitySql(sql, fragment);
}
