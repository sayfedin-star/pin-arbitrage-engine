/**
 * src/modules/keywords/folders-crossover-window-sql.mjs
 *
 * Extracted workspace-anchored rolling window SQL leaf from `folders-crossover-sql.mjs`
 * (`< 280 LOC`, 0 SCCs) computing 24h velocity & 3d rolling-gain metrics with:
 * - Kernel 1 5-surface parity (`buildCampaignPinMembershipUnionSql`, Global Repin Liberation)
 * - Independent per-metric `[1]`/`[2]` non-null indexing (immune to NULL on latest date)
 * - True pre-window baseline date checks (`base_metric_date <= latest_metric_date - make_interval(days => W)`)
 * - Canonical hydration-jump Rules 1-5, daily gap normalization, 25,000 daily cap,
 *   unconditional `>= 10,000,001` ceiling flags, and Kernel 2 `pin_status = 'live'` tombstone checks.
 */

import { jsonbParam } from '../../db/client.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import { MAX_24H_VELOCITY_STALENESS_DAYS } from '../../lib/hydration-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../workspaces/workspace-velocity-sql.mjs';
import {
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../workspaces/workspace-velocity-lateral-sql.mjs';

const DAILY_CAP = 25000;
const CEIL = 10000001;
const WINDOWS = [3];

function buildBaselineIdxLateralSql() {
  const cols = WINDOWS.map((w) => `
          (SELECT MIN(i) FROM generate_subscripts(pa.s_dates, 1) AS i WHERE pa.s_dates[i] <= (pa.s_dates[1] - make_interval(days => ${w}))::date) AS si_${w},
          (SELECT MIN(i) FROM generate_subscripts(pa.r_dates, 1) AS i WHERE pa.r_dates[i] <= (pa.r_dates[1] - make_interval(days => ${w}))::date) AS ri_${w}`).join(',');
  // Protective OFFSET 0 fence: prevents PostgreSQL from duplicating scalar generate_subscripts subqueries across array-subscript unpack expressions.
  return `LEFT JOIN LATERAL (SELECT${cols} OFFSET 0) idx ON TRUE`;
}

function buildBaselineWindowUnpackSql() {
  return WINDOWS.map((w) => `
        pa.s_vals[idx.si_${w}] AS base_saves_${w}d,
        pa.s_dates[idx.si_${w}] AS base_saves_${w}d_date,
        pa.s_repins[idx.si_${w}] AS base_saves_${w}d_repins,
        pa.s_hyds[idx.si_${w}] AS base_saves_${w}d_hydrated,
        CASE
          WHEN NOT pa.any_save_ceil OR pa.s_dates[1] IS NULL THEN FALSE
          ELSE EXISTS (
            SELECT 1 FROM generate_subscripts(pa.s_dates, 1) AS i
            WHERE pa.s_dates[i] >= (pa.s_dates[1] - make_interval(days => ${w}))::date
              AND pa.s_vals[i] >= ${CEIL}
          )
        END AS mid_save_ceiling_${w}d,
        pa.r_vals[idx.ri_${w}] AS base_repins_${w}d,
        pa.r_dates[idx.ri_${w}] AS base_repins_${w}d_date,
        pa.r_saves[idx.ri_${w}] AS base_repins_${w}d_saves,
        pa.r_hyds[idx.ri_${w}] AS base_repins_${w}d_hydrated,
        CASE
          WHEN NOT pa.any_repin_ceil OR pa.r_dates[1] IS NULL THEN FALSE
          ELSE EXISTS (
            SELECT 1 FROM generate_subscripts(pa.r_dates, 1) AS i
            WHERE pa.r_dates[i] >= (pa.r_dates[1] - make_interval(days => ${w}))::date
              AND pa.r_vals[i] >= ${CEIL}
          )
        END AS mid_repin_ceiling_${w}d`).join(',');
}

function buildFinalWindowColsSql() {
  const saveHyd24 = buildSaveHydrationJumpPredSql({
    curSaves: 'pb.latest_saves',
    prevSaves: 'pb.prev_saves',
    curRepins: 'pb.latest_saves_row_repins',
    prevRepins: 'pb.prev_saves_row_repins',
    prevIsHydrated: 'pb.prev_saves_is_hydrated',
    curDate: 'pb.latest_saves_date',
    prevDate: 'pb.prev_saves_date',
    createdAt: 'afp.created_at_pinterest'
  });
  const repinHyd24 = buildRepinHydrationJumpPredSql({
    curRepins: 'pb.latest_repins',
    prevRepins: 'pb.prev_repins',
    curSaves: 'pb.latest_repins_row_saves',
    prevSaves: 'pb.prev_repins_row_saves',
    prevIsHydrated: 'pb.prev_repins_is_hydrated',
    curDate: 'pb.latest_repins_date',
    prevDate: 'pb.prev_repins_date',
    createdAt: 'afp.created_at_pinterest'
  });

  const save24Gate = `NOT afp.is_tombstoned AND COALESCE(pb.distinct_save_days, 0) >= 2 AND pb.latest_saves IS NOT NULL AND pb.prev_saves IS NOT NULL AND pb.latest_saves_date > pb.prev_saves_date AND (afp.ws_anchor_date IS NULL OR pb.latest_saves_date > afp.ws_anchor_date)`;
  const repin24Gate = `NOT afp.is_tombstoned AND COALESCE(pb.distinct_repin_days, 0) >= 2 AND pb.latest_repins IS NOT NULL AND pb.prev_repins IS NOT NULL AND pb.latest_repins_date > pb.prev_repins_date AND (afp.ws_anchor_date IS NULL OR pb.latest_repins_date > afp.ws_anchor_date)`;
  const save24Stale = `(pb.latest_saves_date < ((NOW() AT TIME ZONE 'UTC')::date - ${MAX_24H_VELOCITY_STALENESS_DAYS}))`;
  const repin24Stale = `(pb.latest_repins_date < ((NOW() AT TIME ZONE 'UTC')::date - ${MAX_24H_VELOCITY_STALENESS_DAYS}))`;
  const save24Ceil = `(COALESCE(afp.ump_save_count, 0) >= ${CEIL} OR pb.latest_saves >= ${CEIL} OR pb.prev_saves >= ${CEIL})`;
  const repin24Ceil = `(COALESCE(afp.ump_repin_count, 0) >= ${CEIL} OR pb.latest_repins >= ${CEIL} OR pb.prev_repins >= ${CEIL})`;

  const winCols = WINDOWS.map((w) => {
    const saveHydW = buildSaveHydrationJumpPredSql({
      curSaves: 'pb.latest_saves',
      prevSaves: `pb.base_saves_${w}d`,
      curRepins: 'pb.latest_saves_row_repins',
      prevRepins: `pb.base_saves_${w}d_repins`,
      prevIsHydrated: `pb.base_saves_${w}d_hydrated`,
      curDate: 'pb.latest_saves_date',
      prevDate: `pb.base_saves_${w}d_date`,
      createdAt: 'afp.created_at_pinterest'
    });
    const repinHydW = buildRepinHydrationJumpPredSql({
      curRepins: 'pb.latest_repins',
      prevRepins: `pb.base_repins_${w}d`,
      curSaves: 'pb.latest_repins_row_saves',
      prevSaves: `pb.base_repins_${w}d_saves`,
      prevIsHydrated: `pb.base_repins_${w}d_hydrated`,
      curDate: 'pb.latest_repins_date',
      prevDate: `pb.base_repins_${w}d_date`,
      createdAt: 'afp.created_at_pinterest'
    });
    const saveCeilW = `(COALESCE(afp.ump_save_count, 0) >= ${CEIL} OR COALESCE(pb.latest_saves, 0) >= ${CEIL} OR COALESCE(pb.base_saves_${w}d, 0) >= ${CEIL} OR COALESCE(pb.mid_save_ceiling_${w}d, FALSE))`;
    const repinCeilW = `(COALESCE(afp.ump_repin_count, 0) >= ${CEIL} OR COALESCE(pb.latest_repins, 0) >= ${CEIL} OR COALESCE(pb.base_repins_${w}d, 0) >= ${CEIL} OR COALESCE(pb.mid_repin_ceiling_${w}d, FALSE))`;
    const saveGateW = `NOT afp.is_tombstoned AND COALESCE(pb.save_span_days, 0) >= ${w} AND pb.latest_saves IS NOT NULL AND pb.base_saves_${w}d IS NOT NULL AND pb.base_saves_${w}d_date IS NOT NULL AND pb.base_saves_${w}d_date <= (pb.latest_saves_date - make_interval(days => ${w}))::date AND (afp.ws_anchor_date IS NULL OR pb.latest_saves_date > afp.ws_anchor_date)`;
    const repinGateW = `NOT afp.is_tombstoned AND COALESCE(pb.repin_span_days, 0) >= ${w} AND pb.latest_repins IS NOT NULL AND pb.base_repins_${w}d IS NOT NULL AND pb.base_repins_${w}d_date IS NOT NULL AND pb.base_repins_${w}d_date <= (pb.latest_repins_date - make_interval(days => ${w}))::date AND (afp.ws_anchor_date IS NULL OR pb.latest_repins_date > afp.ws_anchor_date)`;
    return `
      ${saveCeilW} AS has_save_ceiling_${w}d,
      ${repinCeilW} AS has_repin_ceiling_${w}d,
      CASE
        WHEN NOT (${saveGateW}) THEN NULL::bigint
        WHEN ${saveCeilW} OR ${saveHydW} THEN 0::bigint
        ELSE GREATEST(0, pb.latest_saves - pb.base_saves_${w}d)::bigint
      END AS ws_gains_${w}d,
      CASE
        WHEN NOT (${repinGateW}) THEN NULL::bigint
        WHEN ${repinCeilW} OR ${repinHydW} THEN 0::bigint
        ELSE GREATEST(0, pb.latest_repins - pb.base_repins_${w}d)::bigint
      END AS repins_${w}d`;
  }).join(',');

  return `
      afp.is_tombstoned,
      COALESCE(pb.distinct_post_anchor_days, 0)::int AS distinct_post_anchor_days,
      COALESCE(pb.distinct_save_days, 0)::int AS distinct_save_days,
      COALESCE(pb.distinct_repin_days, 0)::int AS distinct_repin_days,
      COALESCE(pb.post_anchor_span_days, 0)::int AS post_anchor_span_days,
      COALESCE(pb.save_span_days, 0)::int AS save_span_days,
      COALESCE(pb.repin_span_days, 0)::int AS repin_span_days,
      ${save24Ceil} AS has_save_ceiling_24h,
      ${repin24Ceil} AS has_repin_ceiling_24h,
      CASE
        WHEN NOT (${save24Gate}) OR (${save24Stale}) THEN NULL::bigint
        WHEN ${save24Ceil} OR ${saveHyd24} THEN 0::bigint
        ELSE LEAST(${DAILY_CAP}::bigint, ROUND(GREATEST(0, pb.latest_saves - pb.prev_saves)::numeric / GREATEST(1, (pb.latest_saves_date - pb.prev_saves_date)))::bigint)
      END AS ws_delta_saves_24h,
      CASE
        WHEN NOT (${save24Gate}) OR (${save24Stale}) THEN NULL::double precision
        WHEN ${save24Ceil} OR ${saveHyd24} THEN 0::double precision
        ELSE LEAST(${DAILY_CAP}::double precision, ROUND((GREATEST(0, pb.latest_saves - pb.prev_saves)::numeric / GREATEST(1, (pb.latest_saves_date - pb.prev_saves_date))), 2)::double precision)
      END AS ws_daily_save_velocity,
      CASE
        WHEN NOT (${repin24Gate}) OR (${repin24Stale}) THEN NULL::bigint
        WHEN ${repin24Ceil} OR ${repinHyd24} THEN 0::bigint
        ELSE LEAST(${DAILY_CAP}::bigint, ROUND(GREATEST(0, pb.latest_repins - pb.prev_repins)::numeric / GREATEST(1, (pb.latest_repins_date - pb.prev_repins_date)))::bigint)
      END AS ws_delta_repins_24h,
      CASE
        WHEN NOT (${repin24Gate}) OR (${repin24Stale}) THEN NULL::double precision
        WHEN ${repin24Ceil} OR ${repinHyd24} THEN 0::double precision
        ELSE LEAST(${DAILY_CAP}::double precision, ROUND((GREATEST(0, pb.latest_repins - pb.prev_repins)::numeric / GREATEST(1, (pb.latest_repins_date - pb.prev_repins_date))), 2)::double precision)
      END AS ws_daily_repin_velocity,${winCols}`;
}

export async function queryAnchoredPinWindowMetrics(sql, fid, wid, { includeRelated = true, precomputedPins = null } = {}) {
  const baselineIdxLateralFrag = makeRawFrag(sql, buildBaselineIdxLateralSql());
  const baselineWindowUnpackFrag = makeRawFrag(sql, buildBaselineWindowUnpackSql());
  const finalWindowColsFrag = makeRawFrag(sql, buildFinalWindowColsSql());

  const hasPrecomputed = Array.isArray(precomputedPins) && precomputedPins.length > 0;
  let anchoredPinsCteSql;
  if (hasPrecomputed) {
    const dedup = new Map();
    for (const r of precomputedPins) {
      const pid = String(r?.pin_id || '').trim();
      if (!pid || dedup.has(pid)) continue;
      const anchorRaw = r.ws_anchor_date ?? null;
      const anchorIso = anchorRaw instanceof Date
        ? anchorRaw.toISOString().slice(0, 10)
        : (anchorRaw ? String(anchorRaw).slice(0, 10) : null);
      const createdRaw = r.created_at_pinterest ?? null;
      const createdIso = createdRaw instanceof Date
        ? createdRaw.toISOString()
        : (createdRaw ? String(createdRaw) : null);
      dedup.set(pid, {
        pin_id: pid,
        ws_anchor_date: anchorIso,
        created_at_pinterest: createdIso,
        ump_save_count: r.save_count != null ? Number(r.save_count) : null,
        ump_repin_count: r.repin_count != null ? Number(r.repin_count) : null,
        is_tombstoned: Boolean(r.is_deleted || (r.pin_status && r.pin_status !== 'live') || r.deleted_at)
      });
    }
    const payload = Array.from(dedup.values()).sort((a, b) => a.pin_id.localeCompare(b.pin_id));
    if (payload.length === 0) return [];
    anchoredPinsCteSql = sql`anchored_folder_pins AS MATERIALIZED (
        SELECT
          x.pin_id,
          x.ws_anchor_date,
          x.created_at_pinterest,
          x.ump_save_count,
          x.ump_repin_count,
          x.is_tombstoned
        FROM jsonb_to_recordset(${jsonbParam(sql, payload)}) AS x(
          pin_id varchar(64),
          ws_anchor_date date,
          created_at_pinterest timestamptz,
          ump_save_count bigint,
          ump_repin_count bigint,
          is_tombstoned boolean
        )
      )`;
  } else {
    const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
      fid,
      wid,
      surface: 'all',
      includeRelated
    });
    const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
      wid,
      pinIdsCteName: 'folder_pins',
      pinIdColumn: 'pin_id',
      anchorCteName: 'ws_pin_anchors',
      pinIdsAlreadyDistinct: true
    });
    const isTombstonedFrag = makeRawFrag(sql, `(NOT ${LIVE_MASTER_PIN_PREDICATE_SQL('ump')})`);
    anchoredPinsCteSql = sql`folder_pins AS (
        WITH raw_folder_pins AS MATERIALIZED (
          SELECT u.pin_id, (MIN(u.anchor_ts) AT TIME ZONE 'UTC')::date AS local_anchor_date
          FROM (${membershipUnionSql}) u
          WHERE u.pin_id IS NOT NULL
          GROUP BY u.pin_id
        )
        SELECT
          raw_fp.pin_id,
          raw_fp.local_anchor_date,
          ump.created_at_pinterest,
          ump.save_count AS ump_save_count,
          ump.repin_count AS ump_repin_count,
          ${isTombstonedFrag} AS is_tombstoned
        FROM raw_folder_pins raw_fp
        JOIN universal_master_pins ump ON ump.pin_id = raw_fp.pin_id
        ORDER BY raw_fp.pin_id ASC
      ),
      ${anchorsCteSql},
      anchored_folder_pins AS MATERIALIZED (
        SELECT
          fp.pin_id,
          COALESCE(pa.anchor_date, fp.local_anchor_date) AS ws_anchor_date,
          fp.created_at_pinterest,
          fp.ump_save_count,
          fp.ump_repin_count,
          fp.is_tombstoned
        FROM folder_pins fp
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fp.pin_id
      )`;
  }

  return await sql`
    WITH ${anchoredPinsCteSql},
    pin_agg AS MATERIALIZED (
      SELECT
        fp.pin_id,
        agg.distinct_post_anchor_days,
        agg.distinct_save_days,
        agg.distinct_repin_days,
        agg.post_anchor_span_days,
        agg.save_span_days,
        agg.repin_span_days,
        agg.s_vals,
        agg.s_dates,
        agg.s_repins,
        agg.s_hyds,
        agg.r_vals,
        agg.r_dates,
        agg.r_saves,
        agg.r_hyds,
        agg.any_save_ceil,
        agg.any_repin_ceil
      FROM anchored_folder_pins fp
      JOIN LATERAL (
        SELECT
          COUNT(*)::int AS distinct_post_anchor_days,
          COUNT(*) FILTER (WHERE pdm.save_count IS NOT NULL)::int AS distinct_save_days,
          COUNT(*) FILTER (WHERE pdm.repin_count IS NOT NULL)::int AS distinct_repin_days,
          COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS post_anchor_span_days,
          COALESCE(MAX(pdm.recorded_date) FILTER (WHERE pdm.save_count IS NOT NULL) - MIN(pdm.recorded_date) FILTER (WHERE pdm.save_count IS NOT NULL), 0)::int AS save_span_days,
          COALESCE(MAX(pdm.recorded_date) FILTER (WHERE pdm.repin_count IS NOT NULL) - MIN(pdm.recorded_date) FILTER (WHERE pdm.repin_count IS NOT NULL), 0)::int AS repin_span_days,
          ARRAY_AGG(pdm.save_count) FILTER (WHERE pdm.save_count IS NOT NULL) AS s_vals,
          ARRAY_AGG(pdm.recorded_date) FILTER (WHERE pdm.save_count IS NOT NULL) AS s_dates,
          ARRAY_AGG(pdm.repin_count) FILTER (WHERE pdm.save_count IS NOT NULL) AS s_repins,
          ARRAY_AGG(pdm.is_hydrated) FILTER (WHERE pdm.save_count IS NOT NULL) AS s_hyds,
          ARRAY_AGG(pdm.repin_count) FILTER (WHERE pdm.repin_count IS NOT NULL) AS r_vals,
          ARRAY_AGG(pdm.recorded_date) FILTER (WHERE pdm.repin_count IS NOT NULL) AS r_dates,
          ARRAY_AGG(pdm.save_count) FILTER (WHERE pdm.repin_count IS NOT NULL) AS r_saves,
          ARRAY_AGG(pdm.is_hydrated) FILTER (WHERE pdm.repin_count IS NOT NULL) AS r_hyds,
          COALESCE(BOOL_OR(pdm.save_count >= ${CEIL}), FALSE) AS any_save_ceil,
          COALESCE(BOOL_OR(pdm.repin_count >= ${CEIL}), FALSE) AS any_repin_ceil
        FROM (
          SELECT m.recorded_date, m.save_count, m.repin_count, m.is_hydrated
          FROM pins_daily_metrics m
          WHERE NOT fp.is_tombstoned
            AND m.pin_id = fp.pin_id
            AND m.recorded_date >= GREATEST(((NOW() AT TIME ZONE 'UTC')::date - 30), COALESCE(fp.ws_anchor_date, DATE '1970-01-01'))
          ORDER BY m.recorded_date DESC
        ) pdm
        HAVING COUNT(*) > 0
      ) agg ON TRUE
    ),
    pin_baselines AS MATERIALIZED (
      SELECT
        pa.pin_id,
        pa.distinct_post_anchor_days,
        pa.distinct_save_days,
        pa.distinct_repin_days,
        pa.post_anchor_span_days,
        pa.save_span_days,
        pa.repin_span_days,
        pa.s_vals[1] AS latest_saves,
        pa.s_dates[1] AS latest_saves_date,
        pa.s_repins[1] AS latest_saves_row_repins,
        pa.s_vals[2] AS prev_saves,
        pa.s_dates[2] AS prev_saves_date,
        pa.s_repins[2] AS prev_saves_row_repins,
        pa.s_hyds[2] AS prev_saves_is_hydrated,
        pa.r_vals[1] AS latest_repins,
        pa.r_dates[1] AS latest_repins_date,
        pa.r_saves[1] AS latest_repins_row_saves,
        pa.r_vals[2] AS prev_repins,
        pa.r_dates[2] AS prev_repins_date,
        pa.r_saves[2] AS prev_repins_row_saves,
        pa.r_hyds[2] AS prev_repins_is_hydrated,
        ${baselineWindowUnpackFrag}
      FROM pin_agg pa
      ${baselineIdxLateralFrag}
    )
    SELECT
      afp.pin_id,
      ${finalWindowColsFrag}
    FROM anchored_folder_pins afp
    LEFT JOIN pin_baselines pb ON pb.pin_id = afp.pin_id;
  `;
}
