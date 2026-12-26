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
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../workspaces/workspace-velocity-sql.mjs';
import {
  buildVelocity3dPdmAggLateralSql,
  buildVelocity3dBaselineUnpackSql,
  buildWorkspace3dWindowSelectColsSql
} from '../workspaces/workspace-velocity-3d-sql.mjs';

export async function queryAnchoredPinWindowMetrics(sql, fid, wid, { includeRelated = true, precomputedPins = null } = {}) {
  const pdmAggLateralFrag = makeRawFrag(sql, buildVelocity3dPdmAggLateralSql({
    pinIdExpr: 'fp.pin_id',
    anchorDateExpr: 'fp.ws_anchor_date',
    isDeletedExpr: 'fp.is_tombstoned',
    pdmAlias: 'm',
    orderedAlias: 'pdm',
    aggAlias: 'agg',
    includeDayCounts: true,
    minRows: 1,
    lookbackDays: 30
  }));
  const { idxLateralSql, unpackColsSql } = buildVelocity3dBaselineUnpackSql({
    aggAlias: 'pa',
    idxAlias: 'idx',
    createdAtExpr: 'pa.created_at_pinterest',
    midSaveCeilAlias: 'mid_save_ceiling_3d',
    midRepinCeilAlias: 'mid_repin_ceiling_3d',
    midSaveHydAlias: 'mid_save_hyd_3d',
    midRepinHydAlias: 'mid_repin_hyd_3d',
    useMakeInterval: true
  });
  const baselineIdxLateralFrag = makeRawFrag(sql, idxLateralSql);
  const baselineWindowUnpackFrag = makeRawFrag(sql, unpackColsSql);
  const finalWindowColsFrag = makeRawFrag(sql, buildWorkspace3dWindowSelectColsSql({
    pinAlias: 'afp',
    baseAlias: 'pb',
    blockNullAnchor: true,
    include24hCols: true
  }));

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
        fp.created_at_pinterest,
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
      ${pdmAggLateralFrag}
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
