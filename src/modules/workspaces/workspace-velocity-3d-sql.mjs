/**
 * Layer-L3 Workspace Anchored 3-Day Rolling Velocity SQL SSOT
 * (`src/modules/workspaces/workspace-velocity-3d-sql.mjs`)
 *
 * Pure Layer-3 leaf (`<= 220 NL`, 0 SCCs, 0 upward imports) unifying 30-day
 * `pins_daily_metrics` 3d save/repin rolling gains across `folders-crossover-page-sql.mjs`
 * and `folders-crossover-window-sql.mjs` with explicit `save_span_days >= 3` /
 * `repin_span_days >= 3`, `PINTEREST_METRIC_CEILING`, `DAILY_VELOCITY_CAP`,
 * `MAX_24H_VELOCITY_STALENESS_DAYS`, Day-1 anchor isolation, and mid-window
 * ceiling + hydration-jump suppression.
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment } from '../../lib/sql-guards.mjs';
import {
  PINTEREST_METRIC_CEILING,
  DAILY_VELOCITY_CAP,
  MAX_24H_VELOCITY_STALENESS_DAYS,
  MAX_3D_GAINS_STALENESS_DAYS,
  MAX_3D_BASELINE_GAP_DAYS,
  ROLLING_GAINS_3D_MIN_SPAN_DAYS,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../../lib/hydration-sql.mjs';

const WINDOW_3D_DAYS = ROLLING_GAINS_3D_MIN_SPAN_DAYS;
const CEIL = PINTEREST_METRIC_CEILING;
const CAP = DAILY_VELOCITY_CAP;
const STALE_24H_DAYS = MAX_24H_VELOCITY_STALENESS_DAYS;
const STALE_3D_DAYS = MAX_3D_GAINS_STALENESS_DAYS;
const MAX_3D_GAP_DAYS = MAX_3D_BASELINE_GAP_DAYS;

function build3dMetricGainCaseSql({
  latestCol, baseCol, baseDateCol, latestDateCol, spanCol, umpCountCol,
  midCeilCol, midHydCol, hydPredSql, anchorBlockedSql,
  tombstoneExpr = null, outAlias, useMakeInterval = false
}) {
  const dateLimit = useMakeInterval
    ? `(${latestDateCol} - make_interval(days => ${WINDOW_3D_DAYS}))::date`
    : `(${latestDateCol} - ${WINDOW_3D_DAYS})`;
  const tombClause = tombstoneExpr ? `${tombstoneExpr} OR ` : '';
  const stale3dClause = `(${latestDateCol} < ((NOW() AT TIME ZONE 'UTC')::date - ${STALE_3D_DAYS}))`;
  const gap3dClause = `((${latestDateCol} - ${baseDateCol}) > ${MAX_3D_GAP_DAYS})`;
  const ceilPred = `(COALESCE(${umpCountCol}, 0) >= ${CEIL} OR COALESCE(${latestCol}, 0) >= ${CEIL} OR COALESCE(${baseCol}, 0) >= ${CEIL} OR COALESCE(${midCeilCol}, FALSE))`;
  return {
    ceilPred,
    caseSql: `CASE WHEN ${tombClause}${latestCol} IS NULL OR ${baseCol} IS NULL OR ${baseDateCol} IS NULL OR COALESCE(${spanCol}, 0) < ${WINDOW_3D_DAYS} OR ${anchorBlockedSql} OR ${baseDateCol} > ${dateLimit} OR ${stale3dClause} OR ${gap3dClause} THEN NULL::bigint WHEN ${ceilPred} OR COALESCE(${midHydCol}, FALSE) OR ${hydPredSql} THEN 0::bigint ELSE GREATEST(0, ${latestCol} - ${baseCol})::bigint END AS ${outAlias}`
  };
}

function build3dPairGainSpecs({ alias, umpAlias, createdAt, anchorBlocked, tombstoneExpr = null, saveRepinCol, repinSaveCol, midSaveCeil, midRepinCeil, midSaveHyd, midRepinHyd, saveOut, repinOut, useMakeInterval = false }) {
  const save3d = build3dMetricGainCaseSql({
    latestCol: `${alias}.latest_saves`, baseCol: `${alias}.base_saves_3d`, baseDateCol: `${alias}.base_saves_3d_date`,
    latestDateCol: `${alias}.latest_saves_date`, spanCol: `${alias}.save_span_days`, umpCountCol: `${umpAlias}.ump_save_count`,
    midCeilCol: `${alias}.${midSaveCeil}`, midHydCol: `${alias}.${midSaveHyd}`, tombstoneExpr,
    anchorBlockedSql: anchorBlocked('latest_saves_date'),
    hydPredSql: buildSaveHydrationJumpPredSql({
      curSaves: `${alias}.latest_saves`, prevSaves: `${alias}.base_saves_3d`, curRepins: `${alias}.${saveRepinCol}`,
      prevRepins: `${alias}.base_saves_3d_repins`, prevIsHydrated: `${alias}.base_saves_3d_hydrated`,
      curDate: `${alias}.latest_saves_date`, prevDate: `${alias}.base_saves_3d_date`, createdAt
    }),
    outAlias: saveOut, useMakeInterval
  });
  const repin3d = build3dMetricGainCaseSql({
    latestCol: `${alias}.latest_repins`, baseCol: `${alias}.base_repins_3d`, baseDateCol: `${alias}.base_repins_3d_date`,
    latestDateCol: `${alias}.latest_repins_date`, spanCol: `${alias}.repin_span_days`, umpCountCol: `${umpAlias}.ump_repin_count`,
    midCeilCol: `${alias}.${midRepinCeil}`, midHydCol: `${alias}.${midRepinHyd}`, tombstoneExpr,
    anchorBlockedSql: anchorBlocked('latest_repins_date'),
    hydPredSql: buildRepinHydrationJumpPredSql({
      curRepins: `${alias}.latest_repins`, prevRepins: `${alias}.base_repins_3d`, curSaves: `${alias}.${repinSaveCol}`,
      prevSaves: `${alias}.base_repins_3d_saves`, prevIsHydrated: `${alias}.base_repins_3d_hydrated`,
      curDate: `${alias}.latest_repins_date`, prevDate: `${alias}.base_repins_3d_date`, createdAt
    }),
    outAlias: repinOut, useMakeInterval
  });
  return { save3d, repin3d };
}

/**
 * Emits the 30-day `pins_daily_metrics` `JOIN LATERAL (...) <aggAlias> ON TRUE` block
 * with descending save/repin arrays, explicit `save_span_days`/`repin_span_days`, and ceiling flags.
 */
export function buildVelocity3dPdmAggLateralSql({
  pinIdExpr = 'fp.pin_id', anchorDateExpr = 'fp.ws_anchor_date', isDeletedExpr = null,
  pdmAlias = 'm', orderedAlias = 'pdm', aggAlias = 'agg',
  includeDayCounts = false, minRows = 1, lookbackDays = 30
} = {}) {
  const [pinCol, anchorCol] = [assertSafeSqlColumn(pinIdExpr), assertSafeSqlColumn(anchorDateExpr)];
  const delClause = isDeletedExpr ? `NOT ${assertSafeSqlColumn(isDeletedExpr)} AND ` : '';
  const [pdm, ord, agg] = [assertSafeTableAlias(pdmAlias), assertSafeTableAlias(orderedAlias), assertSafeTableAlias(aggAlias)];
  const days = Math.max(WINDOW_3D_DAYS, Math.min(90, Math.trunc(Number(lookbackDays) || 30)));
  const dayCountCols = includeDayCounts
    ? `COUNT(*)::int AS distinct_post_anchor_days, COUNT(*) FILTER (WHERE ${ord}.save_count IS NOT NULL)::int AS distinct_save_days, COUNT(*) FILTER (WHERE ${ord}.repin_count IS NOT NULL)::int AS distinct_repin_days, COALESCE(MAX(${ord}.recorded_date) - MIN(${ord}.recorded_date), 0)::int AS post_anchor_span_days, `
    : '';
  const havingSql = Number(minRows) >= 2 ? 'HAVING COUNT(*) >= 2' : 'HAVING COUNT(*) > 0';

  return `JOIN LATERAL (
        SELECT ${dayCountCols}COALESCE(MAX(${ord}.recorded_date) FILTER (WHERE ${ord}.save_count IS NOT NULL) - MIN(${ord}.recorded_date) FILTER (WHERE ${ord}.save_count IS NOT NULL), 0)::int AS save_span_days,
          COALESCE(MAX(${ord}.recorded_date) FILTER (WHERE ${ord}.repin_count IS NOT NULL) - MIN(${ord}.recorded_date) FILTER (WHERE ${ord}.repin_count IS NOT NULL), 0)::int AS repin_span_days,
          ARRAY_AGG(${ord}.save_count) FILTER (WHERE ${ord}.save_count IS NOT NULL) AS s_vals, ARRAY_AGG(${ord}.recorded_date) FILTER (WHERE ${ord}.save_count IS NOT NULL) AS s_dates,
          ARRAY_AGG(${ord}.repin_count) FILTER (WHERE ${ord}.save_count IS NOT NULL) AS s_repins, ARRAY_AGG(${ord}.is_hydrated) FILTER (WHERE ${ord}.save_count IS NOT NULL) AS s_hyds,
          ARRAY_AGG(${ord}.repin_count) FILTER (WHERE ${ord}.repin_count IS NOT NULL) AS r_vals, ARRAY_AGG(${ord}.recorded_date) FILTER (WHERE ${ord}.repin_count IS NOT NULL) AS r_dates,
          ARRAY_AGG(${ord}.save_count) FILTER (WHERE ${ord}.repin_count IS NOT NULL) AS r_saves, ARRAY_AGG(${ord}.is_hydrated) FILTER (WHERE ${ord}.repin_count IS NOT NULL) AS r_hyds,
          COALESCE(BOOL_OR(${ord}.save_count >= ${CEIL}), FALSE) AS any_save_ceil, COALESCE(BOOL_OR(${ord}.repin_count >= ${CEIL}), FALSE) AS any_repin_ceil
        FROM (
          SELECT ${pdm}.recorded_date, ${pdm}.save_count, ${pdm}.repin_count, ${pdm}.is_hydrated
          FROM pins_daily_metrics ${pdm}
          WHERE ${delClause}${pdm}.pin_id = ${pinCol}
            AND ${pdm}.recorded_date >= GREATEST(((NOW() AT TIME ZONE 'UTC')::date - ${days}), COALESCE(${anchorCol}, DATE '1970-01-01'))
          ORDER BY ${pdm}.recorded_date DESC OFFSET 0
        ) ${ord} ${havingSql}
      ) ${agg} ON TRUE`;
}

/**
 * Emits `{ idxLateralSql, unpackColsSql }` for 3d baseline subscript lookup (`OFFSET 0` fence),
 * endpoint unpacking, mid-window ceiling checks, and mid-window step hydration-jump predicates.
 */
export function buildVelocity3dBaselineUnpackSql({
  aggAlias = 'pa', idxAlias = 'idx', createdAtExpr = null,
  midSaveCeilAlias = 'mid_save_ceiling_3d', midRepinCeilAlias = 'mid_repin_ceiling_3d',
  midSaveHydAlias = 'mid_save_hyd_3d', midRepinHydAlias = 'mid_repin_hyd_3d',
  useMakeInterval = false
} = {}) {
  const [agg, idx] = [assertSafeTableAlias(aggAlias), assertSafeTableAlias(idxAlias)];
  const createdAt = createdAtExpr ? assertSafeSqlColumn(createdAtExpr) : null;
  const [sCeil, rCeil, sHyd, rHyd] = [midSaveCeilAlias, midRepinCeilAlias, midSaveHydAlias, midRepinHydAlias].map(assertSafeTableAlias);
  const cut = (arr) => (useMakeInterval ? `(${agg}.${arr}[1] - make_interval(days => ${WINDOW_3D_DAYS}))::date` : `(${agg}.${arr}[1] - ${WINDOW_3D_DAYS})`);
  const stepSaveHyd = buildSaveHydrationJumpPredSql({
    curSaves: `(${agg}.s_vals[i])`, prevSaves: `(${agg}.s_vals[i + 1])`, curRepins: `(${agg}.s_repins[i])`,
    prevRepins: `(${agg}.s_repins[i + 1])`, prevIsHydrated: `(${agg}.s_hyds[i + 1])`,
    curDate: `(${agg}.s_dates[i])`, prevDate: `(${agg}.s_dates[i + 1])`, createdAt
  });
  const stepRepinHyd = buildRepinHydrationJumpPredSql({
    curRepins: `(${agg}.r_vals[i])`, prevRepins: `(${agg}.r_vals[i + 1])`, curSaves: `(${agg}.r_saves[i])`,
    prevSaves: `(${agg}.r_saves[i + 1])`, prevIsHydrated: `(${agg}.r_hyds[i + 1])`,
    curDate: `(${agg}.r_dates[i])`, prevDate: `(${agg}.r_dates[i + 1])`, createdAt
  });
  const idxLateralSql = `LEFT JOIN LATERAL (SELECT (SELECT MIN(i) FROM generate_subscripts(${agg}.s_dates, 1) AS i WHERE ${agg}.s_dates[i] <= ${cut('s_dates')}) AS si_3, (SELECT MIN(i) FROM generate_subscripts(${agg}.r_dates, 1) AS i WHERE ${agg}.r_dates[i] <= ${cut('r_dates')}) AS ri_3 OFFSET 0) ${idx} ON TRUE`;
  const unpackColsSql = `${agg}.s_vals[${idx}.si_3] AS base_saves_3d, ${agg}.s_dates[${idx}.si_3] AS base_saves_3d_date, ${agg}.s_repins[${idx}.si_3] AS base_saves_3d_repins, ${agg}.s_hyds[${idx}.si_3] AS base_saves_3d_hydrated,
        CASE WHEN NOT ${agg}.any_save_ceil OR ${agg}.s_dates[1] IS NULL THEN FALSE WHEN ${idx}.si_3 IS NOT NULL THEN EXISTS (SELECT 1 FROM generate_subscripts(${agg}.s_dates, 1) AS i WHERE i <= ${idx}.si_3 AND ${agg}.s_vals[i] >= ${CEIL}) ELSE EXISTS (SELECT 1 FROM generate_subscripts(${agg}.s_dates, 1) AS i WHERE ${agg}.s_dates[i] >= ${cut('s_dates')} AND ${agg}.s_vals[i] >= ${CEIL}) END AS ${sCeil},
        CASE WHEN ${idx}.si_3 IS NULL OR ${idx}.si_3 <= 2 THEN FALSE ELSE EXISTS (SELECT 1 FROM generate_subscripts(${agg}.s_dates, 1) AS i WHERE i < ${idx}.si_3 AND ${stepSaveHyd}) END AS ${sHyd},
        ${agg}.r_vals[${idx}.ri_3] AS base_repins_3d, ${agg}.r_dates[${idx}.ri_3] AS base_repins_3d_date, ${agg}.r_saves[${idx}.ri_3] AS base_repins_3d_saves, ${agg}.r_hyds[${idx}.ri_3] AS base_repins_3d_hydrated,
        CASE WHEN NOT ${agg}.any_repin_ceil OR ${agg}.r_dates[1] IS NULL THEN FALSE WHEN ${idx}.ri_3 IS NOT NULL THEN EXISTS (SELECT 1 FROM generate_subscripts(${agg}.r_dates, 1) AS i WHERE i <= ${idx}.ri_3 AND ${agg}.r_vals[i] >= ${CEIL}) ELSE EXISTS (SELECT 1 FROM generate_subscripts(${agg}.r_dates, 1) AS i WHERE ${agg}.r_dates[i] >= ${cut('r_dates')} AND ${agg}.r_vals[i] >= ${CEIL}) END AS ${rCeil},
        CASE WHEN ${idx}.ri_3 IS NULL OR ${idx}.ri_3 <= 2 THEN FALSE ELSE EXISTS (SELECT 1 FROM generate_subscripts(${agg}.r_dates, 1) AS i WHERE i < ${idx}.ri_3 AND ${stepRepinHyd}) END AS ${rHyd}`;
  return { idxLateralSql, unpackColsSql };
}

/**
 * Emits the complete `pin_3d_metrics AS (...)` CTE fragment for Campaign Crossover pagination/summary.
 */
export function buildWorkspacePin3dMetricsCteSql(
  sql,
  { cteName = 'pin_3d_metrics', sourceCte = 'base_raw', sourceAlias = 'br', saveGainAlias = 'fast_gains_3d', repinGainAlias = 'fast_repins_3d' } = {}
) {
  const [cte, srcCte, br] = [cteName, sourceCte, sourceAlias].map(assertSafeTableAlias);
  const aggLat = buildVelocity3dPdmAggLateralSql({
    pinIdExpr: `${br}.pin_id`, anchorDateExpr: `${br}.ws_anchor_date`,
    pdmAlias: 'pdm', orderedAlias: 'm', aggAlias: 'agg3', minRows: 2
  });
  const { idxLateralSql, unpackColsSql } = buildVelocity3dBaselineUnpackSql({
    aggAlias: 'pa3', idxAlias: 'idx3', createdAtExpr: 'pa3.created_at_pinterest',
    midSaveCeilAlias: 'mid_save_ceil', midRepinCeilAlias: 'mid_repin_ceil',
    midSaveHydAlias: 'mid_save_hyd', midRepinHydAlias: 'mid_repin_hyd'
  });
  const { save3d, repin3d } = build3dPairGainSpecs({
    alias: 'p3', umpAlias: 'p3', createdAt: 'p3.created_at_pinterest',
    anchorBlocked: (c) => `p3.ws_anchor_date IS NULL OR p3.${c} <= p3.ws_anchor_date`,
    saveRepinCol: 'latest_saves_repins', repinSaveCol: 'latest_repins_saves',
    midSaveCeil: 'mid_save_ceil', midRepinCeil: 'mid_repin_ceil',
    midSaveHyd: 'mid_save_hyd', midRepinHyd: 'mid_repin_hyd',
    saveOut: assertSafeTableAlias(saveGainAlias), repinOut: assertSafeTableAlias(repinGainAlias)
  });
  return makeRawSqlFragment(sql, `${cte} AS (
      SELECT p3.pin_id, ${save3d.caseSql}, ${repin3d.caseSql}
      FROM (
        SELECT pa3.pin_id, pa3.ws_anchor_date, pa3.created_at_pinterest, pa3.ump_save_count, pa3.ump_repin_count, pa3.save_span_days, pa3.repin_span_days,
          pa3.s_vals[1] AS latest_saves, pa3.s_dates[1] AS latest_saves_date, pa3.s_repins[1] AS latest_saves_repins,
          pa3.r_vals[1] AS latest_repins, pa3.r_dates[1] AS latest_repins_date, pa3.r_saves[1] AS latest_repins_saves,
          ${unpackColsSql}
        FROM (
          SELECT ${br}.pin_id, ${br}.ws_anchor_date, ${br}.created_at_pinterest, COALESCE(${br}.save_count, 0) AS ump_save_count, COALESCE(${br}.repin_count, 0) AS ump_repin_count,
            agg3.save_span_days, agg3.repin_span_days, agg3.s_vals, agg3.s_dates, agg3.s_repins, agg3.s_hyds, agg3.r_vals, agg3.r_dates, agg3.r_saves, agg3.r_hyds, agg3.any_save_ceil, agg3.any_repin_ceil
          FROM ${srcCte} ${br}
          ${aggLat}
          WHERE NOT ${br}.is_deleted
            AND ${br}.ws_anchor_date IS NOT NULL AND ${br}.ws_anchor_date < (NOW() AT TIME ZONE 'UTC')::date
        ) pa3
        ${idxLateralSql}
      ) p3
    )`);
}

/**
 * Emits final 24h + 3d SELECT projection columns for anchored pin window queries (`folders-crossover-window-sql.mjs`).
 */
export function buildWorkspace3dWindowSelectColsSql({ pinAlias = 'afp', baseAlias = 'pb', blockNullAnchor = true, include24hCols = true } = {}) {
  const [afp, pb] = [assertSafeTableAlias(pinAlias), assertSafeTableAlias(baseAlias)];
  const anchorBlocked = (c) => (blockNullAnchor ? `(${afp}.ws_anchor_date IS NULL OR ${pb}.${c} <= ${afp}.ws_anchor_date)` : `(${afp}.ws_anchor_date IS NOT NULL AND ${pb}.${c} <= ${afp}.ws_anchor_date)`);
  const anchorOk = (c) => (blockNullAnchor ? `(${afp}.ws_anchor_date IS NOT NULL AND ${pb}.${c} > ${afp}.ws_anchor_date)` : `(${afp}.ws_anchor_date IS NULL OR ${pb}.${c} > ${afp}.ws_anchor_date)`);
  const { save3d, repin3d } = build3dPairGainSpecs({
    alias: pb, umpAlias: afp, createdAt: `${afp}.created_at_pinterest`, anchorBlocked, tombstoneExpr: `${afp}.is_tombstoned`,
    saveRepinCol: 'latest_saves_row_repins', repinSaveCol: 'latest_repins_row_saves',
    midSaveCeil: 'mid_save_ceiling_3d', midRepinCeil: 'mid_repin_ceiling_3d',
    midSaveHyd: 'mid_save_hyd_3d', midRepinHyd: 'mid_repin_hyd_3d',
    saveOut: 'ws_gains_3d', repinOut: 'repins_3d', useMakeInterval: true
  });
  let cols24h = '';
  if (include24hCols) {
    const sHyd24 = buildSaveHydrationJumpPredSql({ curSaves: `${pb}.latest_saves`, prevSaves: `${pb}.prev_saves`, curRepins: `${pb}.latest_saves_row_repins`, prevRepins: `${pb}.prev_saves_row_repins`, prevIsHydrated: `${pb}.prev_saves_is_hydrated`, curDate: `${pb}.latest_saves_date`, prevDate: `${pb}.prev_saves_date`, createdAt: `${afp}.created_at_pinterest` });
    const rHyd24 = buildRepinHydrationJumpPredSql({ curRepins: `${pb}.latest_repins`, prevRepins: `${pb}.prev_repins`, curSaves: `${pb}.latest_repins_row_saves`, prevSaves: `${pb}.prev_repins_row_saves`, prevIsHydrated: `${pb}.prev_repins_is_hydrated`, curDate: `${pb}.latest_repins_date`, prevDate: `${pb}.prev_repins_date`, createdAt: `${afp}.created_at_pinterest` });
    const sGate = `NOT ${afp}.is_tombstoned AND COALESCE(${pb}.distinct_save_days, 0) >= 2 AND ${pb}.latest_saves IS NOT NULL AND ${pb}.prev_saves IS NOT NULL AND ${pb}.latest_saves_date > ${pb}.prev_saves_date AND ${anchorOk('latest_saves_date')}`;
    const rGate = `NOT ${afp}.is_tombstoned AND COALESCE(${pb}.distinct_repin_days, 0) >= 2 AND ${pb}.latest_repins IS NOT NULL AND ${pb}.prev_repins IS NOT NULL AND ${pb}.latest_repins_date > ${pb}.prev_repins_date AND ${anchorOk('latest_repins_date')}`;
    const sStale = `(${pb}.latest_saves_date < ((NOW() AT TIME ZONE 'UTC')::date - ${STALE_24H_DAYS}))`;
    const rStale = `(${pb}.latest_repins_date < ((NOW() AT TIME ZONE 'UTC')::date - ${STALE_24H_DAYS}))`;
    const sCeil24 = `(COALESCE(${afp}.ump_save_count, 0) >= ${CEIL} OR COALESCE(${pb}.latest_saves, 0) >= ${CEIL} OR COALESCE(${pb}.prev_saves, 0) >= ${CEIL})`;
    const rCeil24 = `(COALESCE(${afp}.ump_repin_count, 0) >= ${CEIL} OR COALESCE(${pb}.latest_repins, 0) >= ${CEIL} OR COALESCE(${pb}.prev_repins, 0) >= ${CEIL})`;
    cols24h = `${sCeil24} AS has_save_ceiling_24h, ${rCeil24} AS has_repin_ceiling_24h,
      CASE WHEN NOT (${sGate}) OR (${sStale}) THEN NULL::bigint WHEN ${sCeil24} OR ${sHyd24} THEN 0::bigint ELSE LEAST(${CAP}::bigint, ROUND(GREATEST(0, ${pb}.latest_saves - ${pb}.prev_saves)::numeric / GREATEST(1, (${pb}.latest_saves_date - ${pb}.prev_saves_date)))::bigint) END AS ws_delta_saves_24h,
      CASE WHEN NOT (${sGate}) OR (${sStale}) THEN NULL::double precision WHEN ${sCeil24} OR ${sHyd24} THEN 0::double precision ELSE LEAST(${CAP}::double precision, ROUND((GREATEST(0, ${pb}.latest_saves - ${pb}.prev_saves)::numeric / GREATEST(1, (${pb}.latest_saves_date - ${pb}.prev_saves_date))), 2)::double precision) END AS ws_daily_save_velocity,
      CASE WHEN NOT (${rGate}) OR (${rStale}) THEN NULL::bigint WHEN ${rCeil24} OR ${rHyd24} THEN 0::bigint ELSE LEAST(${CAP}::bigint, ROUND(GREATEST(0, ${pb}.latest_repins - ${pb}.prev_repins)::numeric / GREATEST(1, (${pb}.latest_repins_date - ${pb}.prev_repins_date)))::bigint) END AS ws_delta_repins_24h,
      CASE WHEN NOT (${rGate}) OR (${rStale}) THEN NULL::double precision WHEN ${rCeil24} OR ${rHyd24} THEN 0::double precision ELSE LEAST(${CAP}::double precision, ROUND((GREATEST(0, ${pb}.latest_repins - ${pb}.prev_repins)::numeric / GREATEST(1, (${pb}.latest_repins_date - ${pb}.prev_repins_date))), 2)::double precision) END AS ws_daily_repin_velocity,`;
  }
  return `${afp}.is_tombstoned, COALESCE(${pb}.distinct_post_anchor_days, 0)::int AS distinct_post_anchor_days, COALESCE(${pb}.distinct_save_days, 0)::int AS distinct_save_days, COALESCE(${pb}.distinct_repin_days, 0)::int AS distinct_repin_days, COALESCE(${pb}.post_anchor_span_days, 0)::int AS post_anchor_span_days, COALESCE(${pb}.save_span_days, 0)::int AS save_span_days, COALESCE(${pb}.repin_span_days, 0)::int AS repin_span_days, ${cols24h} ${save3d.ceilPred} AS has_save_ceiling_3d, ${repin3d.ceilPred} AS has_repin_ceiling_3d, ${save3d.caseSql}, ${repin3d.caseSql}`;
}
