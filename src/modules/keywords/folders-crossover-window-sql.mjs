/**
 * src/modules/keywords/folders-crossover-window-sql.mjs
 *
 * Extracted workspace-anchored rolling window SQL leaf from `folders-crossover-sql.mjs`
 * (`< 260 LOC`, 0 SCCs) computing 24h velocity & 5d..15d rolling-gain metrics with:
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
const WINDOWS = [5, 7, 10, 15];

function makeRawFrag(sql, text) {
  if (sql && typeof sql.unsafe === 'function') return sql.unsafe(text);
  return { __sqlFrag: true, strings: [text], raw: [text], args: [], toString: () => text };
}

function buildBaselineWindowAggsSql() {
  return WINDOWS.map((w) => `
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL AND pdm.latest_saves_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_saves_date_w - make_interval(days => ${w}))::date))[1] AS base_saves_${w}d,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL AND pdm.latest_saves_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_saves_date_w - make_interval(days => ${w}))::date))[1] AS base_saves_${w}d_date,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL AND pdm.latest_saves_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_saves_date_w - make_interval(days => ${w}))::date))[1] AS base_saves_${w}d_repins,
        (ARRAY_AGG(pdm.is_hydrated ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL AND pdm.latest_saves_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_saves_date_w - make_interval(days => ${w}))::date))[1] AS base_saves_${w}d_hydrated,
        COALESCE(BOOL_OR(pdm.save_count >= ${CEIL}) FILTER (WHERE pdm.save_count IS NOT NULL AND pdm.latest_saves_date_w IS NOT NULL AND pdm.recorded_date >= (pdm.latest_saves_date_w - make_interval(days => ${w}))::date), FALSE) AS mid_save_ceiling_${w}d,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL AND pdm.latest_repins_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_repins_date_w - make_interval(days => ${w}))::date))[1] AS base_repins_${w}d,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL AND pdm.latest_repins_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_repins_date_w - make_interval(days => ${w}))::date))[1] AS base_repins_${w}d_date,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL AND pdm.latest_repins_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_repins_date_w - make_interval(days => ${w}))::date))[1] AS base_repins_${w}d_saves,
        (ARRAY_AGG(pdm.is_hydrated ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL AND pdm.latest_repins_date_w IS NOT NULL AND pdm.recorded_date <= (pdm.latest_repins_date_w - make_interval(days => ${w}))::date))[1] AS base_repins_${w}d_hydrated,
        COALESCE(BOOL_OR(pdm.repin_count >= ${CEIL}) FILTER (WHERE pdm.repin_count IS NOT NULL AND pdm.latest_repins_date_w IS NOT NULL AND pdm.recorded_date >= (pdm.latest_repins_date_w - make_interval(days => ${w}))::date), FALSE) AS mid_repin_ceiling_${w}d`).join(',');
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
    lowerKeywordSql: sql`LOWER(BTRIM(tk_q.keyword))`,
    keywordIdSql: sql`kfi_q.keyword_id`,
    useRunAliases: false
  });
  const notDismissedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'folder_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const isTombstonedFrag = makeRawFrag(sql, `(NOT ${LIVE_MASTER_PIN_PREDICATE_SQL('ump')})`);
  const baselineWindowAggsFrag = makeRawFrag(sql, buildBaselineWindowAggsSql());
  const finalWindowColsFrag = makeRawFrag(sql, buildFinalWindowColsSql());

  return await sql`
    WITH folder_pins AS (
      SELECT raw_fp.pin_id, (MIN(raw_fp.anchor_ts) AT TIME ZONE 'UTC')::date AS local_anchor_date
      FROM (
        SELECT c.pin_id, c.first_seen_at AS anchor_ts
        FROM keyword_folder_items i
        JOIN keyword_serp_positions c ON c.workspace_id = ${wid} AND c.keyword_id = i.keyword_id
        WHERE i.folder_id = ${fid}
          AND i.workspace_id = ${wid}
          AND (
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
          ON wnp.pin_id = ctp.pin_id
         AND wnp.workspace_id = ctp.workspace_id
        WHERE ctp.folder_id = ${fid}
          AND ctp.workspace_id = ${wid}
          AND ctp.is_active = TRUE
          AND (wnp.pin_id IS NULL OR ${notDismissedSql})
        UNION ALL
        SELECT wnp.pin_id, wnp.first_seen_at AS anchor_ts
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid}
          AND wnp.stage <> 'discarded'
          AND ${notDismissedSql}
          AND (
            wnp.folder_id = ${fid}
            OR (
              wnp.folder_id IS NULL
              AND EXISTS (
                SELECT 1
                FROM keyword_folder_items kfi_q
                JOIN tracked_keywords tk_q ON tk_q.id = kfi_q.keyword_id
                WHERE kfi_q.folder_id = ${fid}
                  AND kfi_q.workspace_id = ${wid}
                  AND (
                    (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi_q.keyword_id)
                    OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(BTRIM(tk_q.keyword)))
                    OR (wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(BTRIM(tk_q.keyword)))
                    OR (wnp.crossover_blueprint ? 'primary_keyword' AND LOWER(BTRIM(COALESCE(wnp.crossover_blueprint->>'primary_keyword', ''))) = LOWER(BTRIM(tk_q.keyword)))
                    OR ${nbProvSql}
                  )
              )
            )
          )
      ) raw_fp
      JOIN universal_master_pins ump_fp ON ump_fp.pin_id = raw_fp.pin_id
      WHERE COALESCE(ump_fp.is_repin, FALSE) = FALSE
      GROUP BY raw_fp.pin_id
    ),
    ${anchorsCteSql},
    anchored_folder_pins AS (
      SELECT
        fp.pin_id,
        COALESCE(pa.anchor_date, fp.local_anchor_date) AS ws_anchor_date,
        ump.created_at_pinterest,
        ump.save_count AS ump_save_count,
        ump.repin_count AS ump_repin_count,
        ${isTombstonedFrag} AS is_tombstoned
      FROM folder_pins fp
      JOIN universal_master_pins ump ON ump.pin_id = fp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fp.pin_id
    ),
    pin_metrics AS (
      SELECT
        pdm.pin_id,
        pdm.recorded_date,
        pdm.save_count,
        pdm.repin_count,
        pdm.is_hydrated,
        MAX(CASE WHEN pdm.save_count IS NOT NULL THEN pdm.recorded_date END) OVER (PARTITION BY pdm.pin_id) AS latest_saves_date_w,
        MAX(CASE WHEN pdm.repin_count IS NOT NULL THEN pdm.recorded_date END) OVER (PARTITION BY pdm.pin_id) AS latest_repins_date_w
      FROM pins_daily_metrics pdm
      JOIN anchored_folder_pins fp ON fp.pin_id = pdm.pin_id
      WHERE NOT fp.is_tombstoned
        AND pdm.recorded_date >= GREATEST(((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '45 days')::date, COALESCE(fp.ws_anchor_date, DATE '1970-01-01'))
    ),
    pin_baselines AS (
      SELECT
        pdm.pin_id,
        COUNT(DISTINCT pdm.recorded_date)::int AS distinct_post_anchor_days,
        COUNT(DISTINCT pdm.recorded_date) FILTER (WHERE pdm.save_count IS NOT NULL)::int AS distinct_save_days,
        COUNT(DISTINCT pdm.recorded_date) FILTER (WHERE pdm.repin_count IS NOT NULL)::int AS distinct_repin_days,
        COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS post_anchor_span_days,
        COALESCE(MAX(pdm.recorded_date) FILTER (WHERE pdm.save_count IS NOT NULL) - MIN(pdm.recorded_date) FILTER (WHERE pdm.save_count IS NOT NULL), 0)::int AS save_span_days,
        COALESCE(MAX(pdm.recorded_date) FILTER (WHERE pdm.repin_count IS NOT NULL) - MIN(pdm.recorded_date) FILTER (WHERE pdm.repin_count IS NOT NULL), 0)::int AS repin_span_days,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[1] AS latest_saves,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[1] AS latest_saves_date,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[1] AS latest_saves_row_repins,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[2] AS prev_saves,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[2] AS prev_saves_date,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[2] AS prev_saves_row_repins,
        (ARRAY_AGG(pdm.is_hydrated ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.save_count IS NOT NULL))[2] AS prev_saves_is_hydrated,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[1] AS latest_repins,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[1] AS latest_repins_date,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[1] AS latest_repins_row_saves,
        (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[2] AS prev_repins,
        (ARRAY_AGG(pdm.recorded_date ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[2] AS prev_repins_date,
        (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[2] AS prev_repins_row_saves,
        (ARRAY_AGG(pdm.is_hydrated ORDER BY pdm.recorded_date DESC) FILTER (WHERE pdm.repin_count IS NOT NULL))[2] AS prev_repins_is_hydrated,
        ${baselineWindowAggsFrag}
      FROM pin_metrics pdm
      GROUP BY pdm.pin_id
    )
    SELECT
      afp.pin_id,
      ${finalWindowColsFrag}
    FROM anchored_folder_pins afp
    LEFT JOIN pin_baselines pb ON pb.pin_id = afp.pin_id;
  `;
}
