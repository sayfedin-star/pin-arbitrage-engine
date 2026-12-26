/**
 * Layer-L3 Workspace Post-Anchor 7-Day Rolling Gains Lateral SQL SSOT
 * (`src/modules/workspaces/workspace-gains-lateral-sql.mjs`)
 *
 * Pure Layer-3 leaf (`<= 120 NL`, 0 SCCs) computing workspace-anchored `gains_7d` ONLY
 * (zero retired multi-window rolling SQL, zero per-column `ARRAY_AGG` sorts) using
 * single-pass `ROW_NUMBER()` pivots over `pins_daily_metrics`, canonical anti-hydration
 * jump rules, and `>= 10,000,001` ceiling suppression.
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import {
  PINTEREST_METRIC_CEILING,
  ROLLING_GAINS_7D_MIN_SPAN_DAYS,
  buildSaveHydrationJumpPredSql
} from '../../lib/hydration-sql.mjs';

/**
 * Emits `LEFT JOIN LATERAL (...) <lateralAlias> ON TRUE` projecting:
 * `(elapsed_days, has_ceiling_7d, ws_gains_7d)` for a single pin row.
 */
export function buildWorkspaceGains7dLateralSql(
  sql,
  {
    pinIdExpr = 'p.pin_id',
    umpAlias = 'p',
    anchorDateCol = 'resolved_anchor.anchor_date',
    isDeletedExpr = 'ws_vel.is_tombstoned',
    lateralAlias = 'ws_span',
    minElapsedDays = ROLLING_GAINS_7D_MIN_SPAN_DAYS,
    clampToUtcNow = false,
    fallbackCurrentSaves = false
  } = {}
) {
  const pinCol = assertSafeSqlColumn(pinIdExpr);
  const ump = assertSafeTableAlias(umpAlias);
  const anchorCol = assertSafeSqlColumn(anchorDateCol);
  const delCol = assertSafeSqlColumn(isDeletedExpr);
  const lat = assertSafeTableAlias(lateralAlias);
  const minDays = Math.max(
    ROLLING_GAINS_7D_MIN_SPAN_DAYS,
    Math.min(30, Math.trunc(Number(minElapsedDays) || ROLLING_GAINS_7D_MIN_SPAN_DAYS))
  );
  const ceil = PINTEREST_METRIC_CEILING;
  const latestSavesExpr = fallbackCurrentSaves ? `COALESCE(s.latest_saves, ${ump}.save_count)` : 's.latest_saves';
  const cutoffExpr = clampToUtcNow
    ? `LEAST((NOW() AT TIME ZONE 'UTC')::date - ${minDays}, pdm_w.latest_date - ${minDays})`
    : `(pdm_w.latest_date - ${minDays})`;

  const hydPred = buildSaveHydrationJumpPredSql({
    curSaves: latestSavesExpr,
    prevSaves: 's.base_saves_7d',
    curRepins: 's.latest_repins',
    prevRepins: 's.base_repins_7d',
    prevIsHydrated: 's.base_hyd_7d',
    curDate: 's.latest_date',
    prevDate: 's.base_date_7d',
    createdAt: `${ump}.created_at_pinterest`
  });

  const ceilPred = `(COALESCE(${ump}.save_count, 0) >= ${ceil} OR COALESCE(${latestSavesExpr}, 0) >= ${ceil} OR COALESCE(s.base_saves_7d, 0) >= ${ceil} OR COALESCE(s.mid_ceil_7d, FALSE))`;

  return makeRawSqlFragment(sql, `LEFT JOIN LATERAL (
      SELECT
        s.elapsed_days,
        ${ceilPred} AS has_ceiling_7d,
        CASE
          WHEN COALESCE(s.elapsed_days, 0) < ${minDays} OR ${latestSavesExpr} IS NULL OR s.base_saves_7d IS NULL OR s.base_date_7d IS NULL THEN NULL::bigint
          WHEN ${ceilPred} OR ${hydPred} THEN 0::bigint
          ELSE GREATEST(0, ${latestSavesExpr} - s.base_saves_7d)::bigint
        END AS ws_gains_7d
      FROM (
        SELECT
          COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days,
          MAX(pdm.recorded_date) AS latest_date,
          MAX(pdm.save_count) FILTER (WHERE pdm.rn_desc = 1) AS latest_saves,
          MAX(pdm.repin_count) FILTER (WHERE pdm.rn_desc = 1) AS latest_repins,
          MAX(pdm.save_count) FILTER (WHERE pdm.rn_base = 1) AS base_saves_7d,
          MAX(pdm.recorded_date) FILTER (WHERE pdm.rn_base = 1) AS base_date_7d,
          MAX(pdm.repin_count) FILTER (WHERE pdm.rn_base = 1) AS base_repins_7d,
          BOOL_OR(pdm.is_hydrated) FILTER (WHERE pdm.rn_base = 1) AS base_hyd_7d,
          COALESCE(BOOL_OR(pdm.save_count >= ${ceil}) FILTER (WHERE pdm.recorded_date >= pdm.cutoff_date), FALSE) AS mid_ceil_7d
        FROM (
          SELECT
            pdm_w.recorded_date,
            pdm_w.save_count,
            pdm_w.repin_count,
            pdm_w.is_hydrated,
            pdm_w.latest_date,
            ${cutoffExpr} AS cutoff_date,
            pdm_w.rn_desc,
            CASE
              WHEN pdm_w.recorded_date <= ${cutoffExpr}
                THEN ROW_NUMBER() OVER (PARTITION BY (pdm_w.recorded_date <= ${cutoffExpr}) ORDER BY pdm_w.recorded_date DESC)
              ELSE NULL
            END AS rn_base
          FROM (
            SELECT
              pdm_in.recorded_date,
              pdm_in.save_count,
              pdm_in.repin_count,
              pdm_in.is_hydrated,
              MAX(pdm_in.recorded_date) OVER () AS latest_date,
              ROW_NUMBER() OVER (ORDER BY pdm_in.recorded_date DESC) AS rn_desc
            FROM pins_daily_metrics pdm_in
            WHERE NOT ${delCol}
              AND ${anchorCol} IS NOT NULL
              AND ${anchorCol} < (NOW() AT TIME ZONE 'UTC')::date
              AND pdm_in.pin_id = ${pinCol}
              AND pdm_in.recorded_date >= ${anchorCol}
              AND pdm_in.save_count IS NOT NULL
          ) pdm_w
        ) pdm
      ) s
    ) ${lat} ON TRUE`);
}

/**
 * Emits the canonical `CASE ... END AS <outputAlias>` expression selecting workspace-isolated `gains_7d`.
 */
export function buildWorkspaceGains7dSelectSql(
  sql,
  {
    umpAlias = 'p',
    anchorDateCol = 'resolved_anchor.anchor_date',
    isDeletedExpr = 'ws_vel.is_tombstoned',
    lateralAlias = 'ws_span',
    masterGainsCol = 'gains_7d',
    minElapsedDays = ROLLING_GAINS_7D_MIN_SPAN_DAYS,
    outputAlias = 'gains_7d'
  } = {}
) {
  const ump = assertSafeTableAlias(umpAlias);
  const anchorCol = assertSafeSqlColumn(anchorDateCol);
  const delCol = assertSafeSqlColumn(isDeletedExpr);
  const lat = assertSafeTableAlias(lateralAlias);
  const masterCol = assertSafeTableAlias(masterGainsCol);
  const outCol = assertSafeTableAlias(outputAlias);
  const minDays = Math.max(
    ROLLING_GAINS_7D_MIN_SPAN_DAYS,
    Math.min(30, Math.trunc(Number(minElapsedDays) || ROLLING_GAINS_7D_MIN_SPAN_DAYS))
  );
  const ceil = PINTEREST_METRIC_CEILING;
  const isSharedSql = `(${ump}.first_discovered_at IS NULL OR ${anchorCol} > (${ump}.first_discovered_at AT TIME ZONE 'UTC')::date)`;

  return makeRawSqlFragment(sql, `CASE
        WHEN ${delCol} OR COALESCE(${lat}.elapsed_days, 0) < ${minDays} THEN NULL::bigint
        WHEN COALESCE(${ump}.save_count, 0) >= ${ceil} OR COALESCE(${lat}.has_ceiling_7d, FALSE) THEN 0::bigint
        WHEN ${isSharedSql} THEN ${lat}.ws_gains_7d
        WHEN ${lat}.ws_gains_7d IS NOT NULL THEN ${lat}.ws_gains_7d
        WHEN ${ump}.${masterCol} IS NULL THEN NULL::bigint
        WHEN ${ump}.${masterCol} >= ${ceil} OR (${ump}.save_count IS NOT NULL AND (${ump}.save_count - ${ump}.${masterCol}) >= ${ceil}) THEN 0::bigint
        ELSE ${ump}.${masterCol}
      END AS ${outCol}`);
}
