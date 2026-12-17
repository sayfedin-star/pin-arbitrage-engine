/**
 * src/modules/creators/creator-velocity-anchor-sql.mjs
 *
 * Layer 3 pure leaf SQL builder for workspace-anchored shared-pin velocity gating
 * on Creator Studio read surfaces (`creator-pins-list`, `creator-detail-domains`,
 * `creator-top-urls`, `creator-top-url-pins`, `boards-read-and-detail`,
 * `creator-pins-totals`, `tracked-pins-service`).
 *
 * Two-Tier architecture (`S8-4` + Owner Override #2 Rule B):
 * - Excludes archived `404`/`410` tombstones (`LIVE_MASTER_PIN_PREDICATE_SQL`) from
 *   `pin_velocity_gate` so tombstoned creator pins stay visible with `NULL` live velocity
 *   and `is_qualified`/`is_winning = FALSE`.
 * - Branch 1 (Tier-1 Zero-Buffer Fast Path): reuses `ump` velocity with `0` `pins_daily_metrics`
 *   reads when workspace admission predates/matches `ump.first_discovered_at` and metrics are below
 *   near-ceiling (`< 9,900,000`).
 * - Branch 2 (Tier-2 Post-Anchor Escalation): computes independent per-metric save AND repin
 *   post-anchor velocities/deltas from `pins_daily_metrics` (`[1]`/`[2]` per metric, canonical
 *   hydration Rules 1-5, `25,000` cap, `>= 10,000,001` both-endpoint ceilings) so shared WS1->WS2
 *   pins never leak pre-anchor velocity and repin-only pins never get clobbered.
 */

import { assertSafeTableAlias, makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { LIVE_MASTER_PIN_PREDICATE_SQL } from '../../lib/live-pin-sql.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
} from '../workspaces/workspace-velocity-sql.mjs';

const PINTEREST_CEILING_VALUE = 10000001;
const DAILY_VELOCITY_CAP = 25000;

/**
 * Parameterized SQL boolean fragment evaluating TRUE iff `workspaceId` has enrolled
 * `cpAlias` in `full_sweep` mode via EITHER Personal Watchlist (`workspace_watchlist`,
 * cleanly decoupled from `is_paused`) OR an active campaign creator link
 * (`folder_competitor_items.tracking_mode = 'full_sweep'`).
 */
export function creatorHasFullSweepModeSql(sql, workspaceId, cpAlias = 'cp') {
  const wid = parsePositiveWorkspaceId(workspaceId) || 1;
  const a = assertSafeTableAlias(cpAlias);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const idCol = sql.unsafe(`${a}.id`);
    const userCol = sql.unsafe(`${a}.username`);
    return sql`(
      EXISTS (
        SELECT 1 FROM workspace_watchlist ww_fs
        WHERE ww_fs.workspace_id = ${wid}
          AND ww_fs.entity_type = 'creator'
          AND ww_fs.sweep_mode = 'full_sweep'
          AND LOWER(ww_fs.entity_key) = LOWER(${userCol})
      )
      OR EXISTS (
        SELECT 1 FROM folder_competitor_items fci_fs
        JOIN keyword_folders kf_fs ON kf_fs.id = fci_fs.folder_id AND kf_fs.workspace_id = fci_fs.workspace_id
        WHERE fci_fs.workspace_id = ${wid}
          AND fci_fs.competitor_id = ${idCol}
          AND fci_fs.is_active = TRUE
          AND LOWER(COALESCE(fci_fs.tracking_mode, '')) = 'full_sweep'
      )
    )`;
  }
  const s0 = `(EXISTS (SELECT 1 FROM workspace_watchlist ww_fs WHERE ww_fs.workspace_id = `;
  const s1 = ` AND ww_fs.entity_type = 'creator' AND ww_fs.sweep_mode = 'full_sweep' AND LOWER(ww_fs.entity_key) = LOWER(${a}.username)) OR EXISTS (SELECT 1 FROM folder_competitor_items fci_fs JOIN keyword_folders kf_fs ON kf_fs.id = fci_fs.folder_id AND kf_fs.workspace_id = fci_fs.workspace_id WHERE fci_fs.workspace_id = `;
  const s2 = ` AND fci_fs.competitor_id = ${a}.id AND fci_fs.is_active = TRUE AND LOWER(COALESCE(fci_fs.tracking_mode, '')) = 'full_sweep'))`;
  return { __sqlFrag: true, strings: [s0, s1, s2], raw: [s0, s1, s2], args: [wid, wid], toString: () => `${s0}${wid}${s1}${wid}${s2}` };
}

/**
 * Emits CTE fragment (`pin_anchors` + `pin_velocity_gate`, with trailing comma)
 * computing workspace-anchored save & repin velocities/deltas + both-endpoint `10,000,001`
 * ceiling flags for all `pin_id`s present in `pinIdsCteName`.
 * `pin_anchors` joins `universal_master_pins` ONCE (live + anchored rows, precomputed Tier-1 flag)
 * so Tier-2 only probes `pins_daily_metrics` for `NOT is_tier1` rows. Post-LIMIT `paged` callers
 * are 1-row-per-pin page slices, so they default to `pinIdsAlreadyDistinct`/`smallTargetSet`.
 */
export function buildCreatorPinVelocityGateCtesSql(sql, {
  wid = null,
  pinIdsCteName = 'direct_pins',
  pinIdsAlreadyDistinct = pinIdsCteName === 'paged',
  smallTargetSet = pinIdsCteName === 'paged'
} = {}) {
  const safeCte = assertSafeTableAlias(pinIdsCteName);
  const cteRef = makeRawFrag(sql, safeCte);
  const safeWid = parsePositiveWorkspaceId(wid);
  const liveUmpVaFrag = makeRawFrag(sql, LIVE_MASTER_PIN_PREDICATE_SQL('ump_va'));

  if (safeWid === null) {
    return sql`
      pin_velocity_gate AS (
        SELECT
          src.pin_id,
          (COALESCE(ump_va.save_count, 0) >= ${PINTEREST_CEILING_VALUE}) AS has_save_ceiling,
          (COALESCE(ump_va.repin_count, 0) >= ${PINTEREST_CEILING_VALUE}) AS has_repin_ceiling,
          (ump_va.daily_save_velocity IS NOT NULL OR ump_va.delta_saves_24h IS NOT NULL) AS has_multi_day_saves,
          (ump_va.daily_repin_velocity IS NOT NULL OR ump_va.delta_repins_24h IS NOT NULL) AS has_multi_day_repins,
          CASE WHEN COALESCE(ump_va.save_count, 0) >= ${PINTEREST_CEILING_VALUE} THEN 0::double precision ELSE ump_va.daily_save_velocity END AS ws_daily_save_velocity,
          CASE WHEN COALESCE(ump_va.save_count, 0) >= ${PINTEREST_CEILING_VALUE} THEN 0::bigint ELSE ump_va.delta_saves_24h END AS ws_delta_saves_24h,
          CASE WHEN COALESCE(ump_va.repin_count, 0) >= ${PINTEREST_CEILING_VALUE} THEN 0::double precision ELSE ump_va.daily_repin_velocity END AS ws_daily_repin_velocity,
          CASE WHEN COALESCE(ump_va.repin_count, 0) >= ${PINTEREST_CEILING_VALUE} THEN 0::bigint ELSE ump_va.delta_repins_24h END AS ws_delta_repins_24h
        FROM (SELECT DISTINCT pin_id FROM ${cteRef}) src
        JOIN universal_master_pins ump_va ON ump_va.pin_id = src.pin_id
        WHERE ${liveUmpVaFrag}
      ),
    `;
  }

  const pinAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid: safeWid,
    pinIdsCteName: safeCte,
    anchorCteName: 'pin_admission_anchors',
    includeCampaignFullSweepCreators: true,
    pinIdsAlreadyDistinct: Boolean(pinIdsAlreadyDistinct),
    smallTargetSet: Boolean(smallTargetSet)
  });

  const saveHydPred = makeRawFrag(sql, buildSaveHydrationJumpPredSql({
    curSaves: 'agg2.cur_saves',
    prevSaves: 'agg2.prev_saves',
    curRepins: 'agg2.cur_s_repins',
    prevRepins: 'agg2.prev_s_repins',
    prevIsHydrated: 'agg2.prev_s_hyd',
    curDate: 'agg2.cur_s_date',
    prevDate: 'agg2.prev_s_date',
    createdAt: 'agg2.created_at_pinterest'
  }));
  const repinHydPred = makeRawFrag(sql, buildRepinHydrationJumpPredSql({
    curRepins: 'agg2.cur_repins',
    prevRepins: 'agg2.prev_repins',
    curSaves: 'agg2.cur_r_saves',
    prevSaves: 'agg2.prev_r_saves',
    prevIsHydrated: 'agg2.prev_r_hyd'
  }));

  const tier1PredFrag = makeRawFrag(sql, `(
    ump_va.first_discovered_at IS NOT NULL
    AND ump_va.last_scraped_at IS NOT NULL
    AND (ump_va.last_scraped_at AT TIME ZONE 'UTC')::date > pa.anchor_date
    AND (ump_va.last_scraped_at AT TIME ZONE 'UTC')::date > (ump_va.first_discovered_at AT TIME ZONE 'UTC')::date
    AND pa.anchor_date <= (ump_va.first_discovered_at AT TIME ZONE 'UTC')::date
    AND COALESCE(ump_va.save_count, 0) < 9900000
    AND COALESCE(ump_va.repin_count, 0) < 9900000
    AND NOT (ump_va.daily_save_velocity IS NULL AND ump_va.daily_repin_velocity IS NULL AND ump_va.delta_saves_24h IS NULL AND ump_va.delta_repins_24h IS NULL)
  )`);

  const pinAnchorsFromSql = smallTargetSet
    ? sql`
      FROM pin_admission_anchors pa
      JOIN LATERAL (
        SELECT
          ump_va.first_discovered_at, ump_va.last_scraped_at, ump_va.created_at_pinterest,
          ump_va.save_count, ump_va.repin_count,
          ump_va.daily_save_velocity, ump_va.delta_saves_24h,
          ump_va.daily_repin_velocity, ump_va.delta_repins_24h
        FROM universal_master_pins ump_va
        WHERE ump_va.pin_id = pa.pin_id
          AND ${liveUmpVaFrag}
        LIMIT 1
      ) ump_va ON TRUE
      WHERE pa.anchor_date IS NOT NULL`
    : sql`
      FROM pin_admission_anchors pa
      JOIN universal_master_pins ump_va ON ump_va.pin_id = pa.pin_id
      WHERE ${liveUmpVaFrag}
        AND pa.anchor_date IS NOT NULL`;

  return sql`
    ${pinAnchorsCteSql},
    pin_anchors AS MATERIALIZED (
      SELECT
        pa.pin_id, pa.anchor_date,
        ump_va.first_discovered_at, ump_va.last_scraped_at, ump_va.created_at_pinterest,
        ump_va.save_count, ump_va.repin_count,
        ump_va.daily_save_velocity, ump_va.delta_saves_24h,
        ump_va.daily_repin_velocity, ump_va.delta_repins_24h,
        ${tier1PredFrag} AS is_tier1
      ${pinAnchorsFromSql}
    ),
    pin_velocity_gate AS (
      SELECT
        ump_va.pin_id,
        FALSE AS has_save_ceiling,
        FALSE AS has_repin_ceiling,
        (ump_va.daily_save_velocity IS NOT NULL OR ump_va.delta_saves_24h IS NOT NULL) AS has_multi_day_saves,
        (ump_va.daily_repin_velocity IS NOT NULL OR ump_va.delta_repins_24h IS NOT NULL) AS has_multi_day_repins,
        CASE
          WHEN ump_va.daily_save_velocity IS NULL AND ump_va.delta_saves_24h IS NULL THEN NULL::double precision
          ELSE LEAST(${DAILY_VELOCITY_CAP}::double precision, GREATEST(0::double precision, COALESCE(ump_va.daily_save_velocity, ump_va.delta_saves_24h::double precision)))
        END AS ws_daily_save_velocity,
        CASE
          WHEN ump_va.daily_save_velocity IS NULL AND ump_va.delta_saves_24h IS NULL THEN NULL::bigint
          ELSE LEAST(${DAILY_VELOCITY_CAP}::bigint, GREATEST(0::bigint, COALESCE(ump_va.delta_saves_24h, ROUND(ump_va.daily_save_velocity::numeric)::bigint)))
        END AS ws_delta_saves_24h,
        CASE
          WHEN ump_va.daily_repin_velocity IS NULL AND ump_va.delta_repins_24h IS NULL THEN NULL::double precision
          ELSE LEAST(${DAILY_VELOCITY_CAP}::double precision, GREATEST(0::double precision, COALESCE(ump_va.daily_repin_velocity, ump_va.delta_repins_24h::double precision)))
        END AS ws_daily_repin_velocity,
        CASE
          WHEN ump_va.daily_repin_velocity IS NULL AND ump_va.delta_repins_24h IS NULL THEN NULL::bigint
          ELSE LEAST(${DAILY_VELOCITY_CAP}::bigint, GREATEST(0::bigint, COALESCE(ump_va.delta_repins_24h, ROUND(ump_va.daily_repin_velocity::numeric)::bigint)))
        END AS ws_delta_repins_24h
      FROM pin_anchors ump_va
      WHERE ump_va.is_tier1
      UNION ALL
      SELECT
        agg2.pin_id,
        agg2.has_save_ceiling,
        agg2.has_repin_ceiling,
        agg2.has_multi_day_saves,
        agg2.has_multi_day_repins,
        CASE
          WHEN NOT agg2.has_multi_day_saves THEN NULL::double precision
          WHEN agg2.has_save_ceiling OR ${saveHydPred} THEN 0::double precision
          ELSE LEAST(${DAILY_VELOCITY_CAP}::double precision, ROUND(GREATEST(0, agg2.cur_saves - agg2.prev_saves)::numeric / GREATEST(1, (agg2.cur_s_date - agg2.prev_s_date)), 2)::double precision)
        END AS ws_daily_save_velocity,
        CASE
          WHEN NOT agg2.has_multi_day_saves THEN NULL::bigint
          WHEN agg2.has_save_ceiling OR ${saveHydPred} THEN 0::bigint
          ELSE LEAST(${DAILY_VELOCITY_CAP}::bigint, ROUND(GREATEST(0, agg2.cur_saves - agg2.prev_saves)::numeric / GREATEST(1, (agg2.cur_s_date - agg2.prev_s_date)))::bigint)
        END AS ws_delta_saves_24h,
        CASE
          WHEN NOT agg2.has_multi_day_repins THEN NULL::double precision
          WHEN agg2.has_repin_ceiling OR ${repinHydPred} THEN 0::double precision
          ELSE LEAST(${DAILY_VELOCITY_CAP}::double precision, ROUND(GREATEST(0, agg2.cur_repins - agg2.prev_repins)::numeric / GREATEST(1, (agg2.cur_r_date - agg2.prev_r_date)), 2)::double precision)
        END AS ws_daily_repin_velocity,
        CASE
          WHEN NOT agg2.has_multi_day_repins THEN NULL::bigint
          WHEN agg2.has_repin_ceiling OR ${repinHydPred} THEN 0::bigint
          ELSE LEAST(${DAILY_VELOCITY_CAP}::bigint, ROUND(GREATEST(0, agg2.cur_repins - agg2.prev_repins)::numeric / GREATEST(1, (agg2.cur_r_date - agg2.prev_r_date)))::bigint)
        END AS ws_delta_repins_24h
      FROM (
        SELECT
          raw.pin_id,
          raw.created_at_pinterest,
          (COALESCE(raw.s_arr[1], 0) >= ${PINTEREST_CEILING_VALUE} OR COALESCE(raw.s_arr[2], 0) >= ${PINTEREST_CEILING_VALUE} OR COALESCE(raw.ump_save_count, 0) >= ${PINTEREST_CEILING_VALUE}) AS has_save_ceiling,
          (COALESCE(raw.r_arr[1], 0) >= ${PINTEREST_CEILING_VALUE} OR COALESCE(raw.r_arr[2], 0) >= ${PINTEREST_CEILING_VALUE} OR COALESCE(raw.ump_repin_count, 0) >= ${PINTEREST_CEILING_VALUE}) AS has_repin_ceiling,
          raw.has_multi_day_saves,
          raw.has_multi_day_repins,
          raw.s_arr[1] AS cur_saves, raw.s_arr[2] AS prev_saves,
          raw.sd_arr[1] AS cur_s_date, raw.sd_arr[2] AS prev_s_date,
          raw.sr_arr[1] AS cur_s_repins, raw.sr_arr[2] AS prev_s_repins,
          raw.sh_arr[2] AS prev_s_hyd,
          raw.r_arr[1] AS cur_repins, raw.r_arr[2] AS prev_repins,
          raw.rd_arr[1] AS cur_r_date, raw.rd_arr[2] AS prev_r_date,
          raw.rs_arr[1] AS cur_r_saves, raw.rs_arr[2] AS prev_r_saves,
          raw.rh_arr[2] AS prev_r_hyd
        FROM (
          SELECT
            pa.pin_id,
            pa.created_at_pinterest,
            pa.save_count AS ump_save_count,
            pa.repin_count AS ump_repin_count,
            (COUNT(DISTINCT pdm_va.recorded_date) FILTER (WHERE pdm_va.save_count IS NOT NULL) >= 2 AND MAX(pdm_va.recorded_date) FILTER (WHERE pdm_va.save_count IS NOT NULL) > pa.anchor_date) AS has_multi_day_saves,
            (COUNT(DISTINCT pdm_va.recorded_date) FILTER (WHERE pdm_va.repin_count IS NOT NULL) >= 2 AND MAX(pdm_va.recorded_date) FILTER (WHERE pdm_va.repin_count IS NOT NULL) > pa.anchor_date) AS has_multi_day_repins,
            ARRAY_AGG(pdm_va.save_count ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.save_count IS NOT NULL) AS s_arr,
            ARRAY_AGG(pdm_va.recorded_date ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.save_count IS NOT NULL) AS sd_arr,
            ARRAY_AGG(pdm_va.repin_count ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.save_count IS NOT NULL) AS sr_arr,
            ARRAY_AGG(pdm_va.is_hydrated ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.save_count IS NOT NULL) AS sh_arr,
            ARRAY_AGG(pdm_va.repin_count ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.repin_count IS NOT NULL) AS r_arr,
            ARRAY_AGG(pdm_va.recorded_date ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.repin_count IS NOT NULL) AS rd_arr,
            ARRAY_AGG(pdm_va.save_count ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.repin_count IS NOT NULL) AS rs_arr,
            ARRAY_AGG(pdm_va.is_hydrated ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.repin_count IS NOT NULL) AS rh_arr
          FROM pin_anchors pa
          JOIN pins_daily_metrics pdm_va
            ON pdm_va.pin_id = pa.pin_id
           AND pdm_va.recorded_date >= pa.anchor_date
           AND (pdm_va.save_count IS NOT NULL OR pdm_va.repin_count IS NOT NULL)
          WHERE NOT pa.is_tier1
            AND (pa.last_scraped_at IS NULL OR (pa.last_scraped_at AT TIME ZONE 'UTC')::date > pa.anchor_date)
          GROUP BY pa.pin_id, pa.anchor_date, pa.created_at_pinterest, pa.save_count, pa.repin_count
          HAVING COUNT(DISTINCT pdm_va.recorded_date) >= 2
             AND MAX(pdm_va.recorded_date) > pa.anchor_date
        ) raw
      ) agg2
    ),
  `;
}
