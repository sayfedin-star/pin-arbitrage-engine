/**
 * src/modules/keywords/folders-crossover-window-sql.mjs
 *
 * Extracted workspace-anchored rolling window SQL leaf from `folders-crossover-sql.mjs`
 * (`< 260 LOC`, 0 SCCs) computing 24h velocity & 3d rolling-gain metrics with:
 * - 1-to-1 pin-set parity (`is_repin = FALSE`, `crossover_blueprint ? 'primary_keyword'`, `notDismissed`)
 * - Independent per-metric `[1]`/`[2]` non-null indexing (immune to NULL on latest date)
 * - True pre-window baseline date checks (`base_metric_date <= latest_metric_date - make_interval(days => W)`)
 * - Canonical hydration-jump Rules 1-5, daily gap normalization, 25,000 daily cap,
 *   unconditional `>= 10,000,001` ceiling flags, and tombstone velocity/gain nulling.
 */

import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import {
  buildNewbornRunProvenanceExistsSql,
  buildNotDismissedInFolderSql
} from '../newborn/provenance-sql-helpers.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../workspaces/workspace-velocity-sql.mjs';

const DAILY_CAP = 25000;
const CEIL = 10000001;
const WINDOWS = [3];

function makeRawFrag(sql, text) {
  if (sql && typeof sql.unsafe === 'function') return sql.unsafe(text);
  return { __sqlFrag: true, strings: [text], raw: [text], args: [], toString: () => text };
}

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
    prevIsHydrated: 'pb.prev_repins_is_hydrated'
  });

  const save24Gate = `NOT afp.is_tombstoned AND COALESCE(pb.distinct_save_days, 0) >= 2 AND pb.latest_saves IS NOT NULL AND pb.prev_saves IS NOT NULL AND pb.latest_saves_date > pb.prev_saves_date AND (afp.ws_anchor_date IS NULL OR pb.latest_saves_date > afp.ws_anchor_date)`;
  const repin24Gate = `NOT afp.is_tombstoned AND COALESCE(pb.distinct_repin_days, 0) >= 2 AND pb.latest_repins IS NOT NULL AND pb.prev_repins IS NOT NULL AND pb.latest_repins_date > pb.prev_repins_date AND (afp.ws_anchor_date IS NULL OR pb.latest_repins_date > afp.ws_anchor_date)`;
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
      prevIsHydrated: `pb.base_repins_${w}d_hydrated`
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
        WHEN NOT (${save24Gate}) THEN NULL::bigint
        WHEN ${save24Ceil} OR ${saveHyd24} THEN 0::bigint
        ELSE LEAST(${DAILY_CAP}::bigint, ROUND(GREATEST(0, pb.latest_saves - pb.prev_saves)::numeric / GREATEST(1, (pb.latest_saves_date - pb.prev_saves_date)))::bigint)
      END AS ws_delta_saves_24h,
      CASE
        WHEN NOT (${save24Gate}) THEN NULL::double precision
        WHEN ${save24Ceil} OR ${saveHyd24} THEN 0::double precision
        ELSE LEAST(${DAILY_CAP}::double precision, ROUND((GREATEST(0, pb.latest_saves - pb.prev_saves)::numeric / GREATEST(1, (pb.latest_saves_date - pb.prev_saves_date))), 2)::double precision)
      END AS ws_daily_save_velocity,
      CASE
        WHEN NOT (${repin24Gate}) THEN NULL::bigint
        WHEN ${repin24Ceil} OR ${repinHyd24} THEN 0::bigint
        ELSE LEAST(${DAILY_CAP}::bigint, ROUND(GREATEST(0, pb.latest_repins - pb.prev_repins)::numeric / GREATEST(1, (pb.latest_repins_date - pb.prev_repins_date)))::bigint)
      END AS ws_delta_repins_24h,
      CASE
        WHEN NOT (${repin24Gate}) THEN NULL::double precision
        WHEN ${repin24Ceil} OR ${repinHyd24} THEN 0::double precision
        ELSE LEAST(${DAILY_CAP}::double precision, ROUND((GREATEST(0, pb.latest_repins - pb.prev_repins)::numeric / GREATEST(1, (pb.latest_repins_date - pb.prev_repins_date))), 2)::double precision)
      END AS ws_daily_repin_velocity,${winCols}`;
}

export async function queryAnchoredPinWindowMetrics(sql, fid, wid) {
  const nbProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: sql`fk_q.kw_lower`,
    keywordIdSql: sql`fk_q.keyword_id`,
    useRunAliases: false
  });
  const notDismissedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'folder_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    pinIdsAlreadyDistinct: true
  });
  const isTombstonedFrag = makeRawFrag(sql, `(NOT ${LIVE_MASTER_PIN_PREDICATE_SQL('ump', { hasVelocityColumn: true })})`);
  const baselineIdxLateralFrag = makeRawFrag(sql, buildBaselineIdxLateralSql());
  const baselineWindowUnpackFrag = makeRawFrag(sql, buildBaselineWindowUnpackSql());
  const finalWindowColsFrag = makeRawFrag(sql, buildFinalWindowColsSql());

  return await sql`
    WITH folder_pins AS (
      WITH folder_kws AS MATERIALIZED (
        SELECT kfi_q.keyword_id, LOWER(BTRIM(tk_q.keyword)) AS kw_lower
        FROM keyword_folder_items kfi_q
        JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
        WHERE kfi_q.folder_id = ${fid}
          AND kfi_q.workspace_id = ${wid}
      ),
      raw_folder_pins AS MATERIALIZED (
        SELECT raw_fp.pin_id, (MIN(raw_fp.anchor_ts) AT TIME ZONE 'UTC')::date AS local_anchor_date
        FROM (
          SELECT c.pin_id, c.first_seen_at AS anchor_ts
          FROM folder_kws fk_s
          JOIN keyword_serp_positions c ON c.workspace_id = ${wid} AND c.keyword_id = fk_s.keyword_id
          WHERE (
              (c.is_displaced IS FALSE AND (
                (c.rank_position IS NOT NULL AND c.rank_position >= 1)
                OR (c.guest_rank_position IS NOT NULL AND c.guest_rank_position >= 1)
              ))
              OR c.is_displaced IS TRUE
            )
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
            )
          UNION ALL
          SELECT ctp.pin_id, LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AS anchor_ts
          FROM campaign_tracked_pins ctp
          LEFT JOIN workspace_newborn_pins wnp
            ON wnp.workspace_id = ctp.workspace_id AND wnp.pin_id = ctp.pin_id
          WHERE ctp.folder_id = ${fid}
            AND ctp.workspace_id = ${wid}
            AND ctp.is_active = TRUE
            AND (wnp.pin_id IS NULL OR ${notDismissedSql})
          UNION ALL
          SELECT wnp.pin_id, wnp.first_seen_at AS anchor_ts
          FROM workspace_newborn_pins wnp
          WHERE wnp.workspace_id = ${wid}
            AND COALESCE(wnp.stage, '') <> 'discarded'
            AND ${notDismissedSql}
            AND (
              wnp.folder_id = ${fid}
              OR (
                wnp.folder_id IS NULL
                AND EXISTS (
                  SELECT 1
                  FROM folder_kws fk_q
                  WHERE (
                    (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = fk_q.keyword_id)
                    OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = fk_q.kw_lower)
                    OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = fk_q.kw_lower)
                    OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = fk_q.kw_lower)
                    OR ${nbProvSql}
                  )
                )
              )
            )
        ) raw_fp
        GROUP BY raw_fp.pin_id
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
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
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
    ),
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
