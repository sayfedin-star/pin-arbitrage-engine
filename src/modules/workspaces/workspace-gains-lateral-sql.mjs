/**
 * Layer-L3 Workspace Post-Anchor 7-Day Rolling Gains Lateral SQL SSOT
 * (`src/modules/workspaces/workspace-gains-lateral-sql.mjs`)
 *
 * Pure Layer-3 leaf (`<= 210 NL`, 0 SCCs) computing workspace-anchored `gains_7d` ONLY
 * (zero retired multi-window rolling SQL, zero per-column `ARRAY_AGG` sorts) using
 * single-pass `ROW_NUMBER()` + `LEAD()` descending PK scans over `pins_daily_metrics`,
 * consecutive-step mid-window anti-hydration jump checks, staleness + gap bounds,
 * and `>= 10,000,001` ceiling suppression.
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import {
  MAX_7D_BASELINE_GAP_DAYS,
  MAX_7D_GAINS_STALENESS_DAYS,
  PINTEREST_METRIC_CEILING,
  ROLLING_GAINS_7D_MIN_SPAN_DAYS,
  buildSaveHydrationJumpPredSql
} from '../../lib/hydration-sql.mjs';

/**
 * Emits `LEFT JOIN LATERAL (...) <lateralAlias> ON TRUE` projecting:
 * `(elapsed_days, has_ceiling_7d, is_stale_7d, has_gap_exceeded_7d, ws_gains_7d)` for a single pin row.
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
  const staleDays = minDays === ROLLING_GAINS_7D_MIN_SPAN_DAYS
    ? MAX_7D_GAINS_STALENESS_DAYS
    : Math.max(MAX_7D_GAINS_STALENESS_DAYS, Math.ceil(minDays * 0.4));
  const maxGapDays = minDays === ROLLING_GAINS_7D_MIN_SPAN_DAYS
    ? MAX_7D_BASELINE_GAP_DAYS
    : Math.max(MAX_7D_BASELINE_GAP_DAYS, minDays + Math.ceil(minDays * 0.4));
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

  const stepHydPred = buildSaveHydrationJumpPredSql({
    curSaves: 'pdm.save_count',
    prevSaves: 'pdm.prev_saves',
    curRepins: 'pdm.repin_count',
    prevRepins: 'pdm.prev_repins',
    prevIsHydrated: 'pdm.prev_hyd',
    curDate: 'pdm.recorded_date',
    prevDate: 'pdm.prev_date',
    createdAt: `${ump}.created_at_pinterest`
  });

  const ceilPred = `(COALESCE(${ump}.save_count, 0) >= ${ceil} OR COALESCE(${latestSavesExpr}, 0) >= ${ceil} OR COALESCE(s.base_saves_7d, 0) >= ${ceil} OR COALESCE(s.mid_ceil_7d, FALSE))`;
  const stalePred = `(s.latest_date IS NULL OR s.latest_date < ((NOW() AT TIME ZONE 'UTC')::date - ${staleDays}))`;
  const gapPred = `(s.latest_date IS NOT NULL AND s.base_date_7d IS NOT NULL AND (s.latest_date - s.base_date_7d) > ${maxGapDays})`;

  return makeRawSqlFragment(sql, `LEFT JOIN LATERAL (
      SELECT
        s.elapsed_days,
        ${ceilPred} AS has_ceiling_7d,
        ${stalePred} AS is_stale_7d,
        ${gapPred} AS has_gap_exceeded_7d,
        CASE
          WHEN COALESCE(s.elapsed_days, 0) < ${minDays} OR ${latestSavesExpr} IS NULL OR s.base_saves_7d IS NULL OR s.base_date_7d IS NULL OR ${stalePred} OR ${gapPred} THEN NULL::bigint
          WHEN ${ceilPred} OR COALESCE(s.mid_hyd_7d, FALSE) OR ${hydPred} THEN 0::bigint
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
          COALESCE(BOOL_OR(pdm.save_count >= ${ceil}) FILTER (WHERE pdm.recorded_date >= COALESCE(pdm.base_date_7d_w, pdm.cutoff_date)), FALSE) AS mid_ceil_7d,
          COALESCE(BOOL_OR(${stepHydPred}) FILTER (WHERE pdm.base_date_7d_w IS NOT NULL AND pdm.prev_date IS NOT NULL AND pdm.prev_date >= pdm.base_date_7d_w), FALSE) AS mid_hyd_7d
        FROM (
          SELECT
            pdm_w.recorded_date,
            pdm_w.save_count,
            pdm_w.repin_count,
            pdm_w.is_hydrated,
            pdm_w.prev_date,
            pdm_w.prev_saves,
            pdm_w.prev_repins,
            pdm_w.prev_hyd,
            pdm_w.latest_date,
            ${cutoffExpr} AS cutoff_date,
            MAX(CASE WHEN pdm_w.recorded_date <= ${cutoffExpr} THEN pdm_w.recorded_date END) OVER () AS base_date_7d_w,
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
              FIRST_VALUE(pdm_in.recorded_date) OVER w_desc AS latest_date,
              ROW_NUMBER() OVER w_desc AS rn_desc,
              LEAD(pdm_in.recorded_date) OVER w_desc AS prev_date,
              LEAD(pdm_in.save_count) OVER w_desc AS prev_saves,
              LEAD(pdm_in.repin_count) OVER w_desc AS prev_repins,
              LEAD(pdm_in.is_hydrated) OVER w_desc AS prev_hyd
            FROM pins_daily_metrics pdm_in
            WHERE NOT ${delCol}
              AND ${anchorCol} IS NOT NULL
              AND ${anchorCol} < (NOW() AT TIME ZONE 'UTC')::date
              AND pdm_in.pin_id = ${pinCol}
              AND pdm_in.recorded_date >= ${anchorCol}
              AND pdm_in.save_count IS NOT NULL
            WINDOW w_desc AS (ORDER BY pdm_in.recorded_date DESC)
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
        WHEN ${delCol} OR COALESCE(${lat}.elapsed_days, 0) < ${minDays} OR COALESCE(${lat}.is_stale_7d, FALSE) OR COALESCE(${lat}.has_gap_exceeded_7d, FALSE) THEN NULL::bigint
        WHEN COALESCE(${ump}.save_count, 0) >= ${ceil} OR COALESCE(${lat}.has_ceiling_7d, FALSE) THEN 0::bigint
        WHEN ${isSharedSql} THEN ${lat}.ws_gains_7d
        WHEN ${lat}.ws_gains_7d IS NOT NULL THEN ${lat}.ws_gains_7d
        WHEN ${ump}.${masterCol} IS NULL THEN NULL::bigint
        WHEN ${ump}.${masterCol} >= ${ceil} OR (${ump}.save_count IS NOT NULL AND (${ump}.save_count - ${ump}.${masterCol}) >= ${ceil}) THEN 0::bigint
        ELSE ${ump}.${masterCol}
      END AS ${outCol}`);
}
