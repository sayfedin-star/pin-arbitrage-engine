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
import { PINTEREST_METRIC_CEILING } from '../../lib/hydration-sql.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../workspaces/workspace-velocity-sql.mjs';
import { buildWorkspaceDailyVelocityLateralSql } from '../workspaces/workspace-velocity-lateral-sql.mjs';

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
          AND ww_fs.entity_key = ${userCol}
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
  const s1 = ` AND ww_fs.entity_type = 'creator' AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.entity_key = ${a}.username) OR EXISTS (SELECT 1 FROM folder_competitor_items fci_fs JOIN keyword_folders kf_fs ON kf_fs.id = fci_fs.folder_id AND kf_fs.workspace_id = fci_fs.workspace_id WHERE fci_fs.workspace_id = `;
  const s2 = ` AND fci_fs.competitor_id = ${a}.id AND fci_fs.is_active = TRUE AND LOWER(COALESCE(fci_fs.tracking_mode, '')) = 'full_sweep'))`;
  return { __sqlFrag: true, strings: [s0, s1, s2], raw: [s0, s1, s2], args: [wid, wid], toString: () => `${s0}${wid}${s1}${wid}${s2}` };
}

/**
 * Emits CTE fragment (`pin_anchors` + `pin_velocity_gate`, with trailing comma)
 * delegating to Phase 0's `buildWorkspaceDailyVelocityLateralSql` (`S1` — bounded `LIMIT 2`
 * history scans, `{ curDate, prevDate, createdAt }` hydration jump parity, and canonical
 * `PINTEREST_METRIC_CEILING` both-endpoint suppression).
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
  const ceil = PINTEREST_METRIC_CEILING;

  if (safeWid === null) {
    return sql`
      pin_velocity_gate AS (
        SELECT
          src.pin_id,
          (COALESCE(ump_va.save_count, 0) >= ${ceil}) AS has_save_ceiling,
          (COALESCE(ump_va.repin_count, 0) >= ${ceil}) AS has_repin_ceiling,
          (ump_va.daily_save_velocity IS NOT NULL OR ump_va.delta_saves_24h IS NOT NULL) AS has_multi_day_saves,
          (ump_va.daily_repin_velocity IS NOT NULL OR ump_va.delta_repins_24h IS NOT NULL) AS has_multi_day_repins,
          CASE WHEN COALESCE(ump_va.save_count, 0) >= ${ceil} THEN 0::double precision ELSE ump_va.daily_save_velocity END AS ws_daily_save_velocity,
          CASE WHEN COALESCE(ump_va.save_count, 0) >= ${ceil} THEN 0::bigint ELSE ump_va.delta_saves_24h END AS ws_delta_saves_24h,
          CASE WHEN COALESCE(ump_va.repin_count, 0) >= ${ceil} THEN 0::double precision ELSE ump_va.daily_repin_velocity END AS ws_daily_repin_velocity,
          CASE WHEN COALESCE(ump_va.repin_count, 0) >= ${ceil} THEN 0::bigint ELSE ump_va.delta_repins_24h END AS ws_delta_repins_24h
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

  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'pa.pin_id',
    umpAlias: 'pa',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel',
    knownLive: true,
    mode: 'both'
  });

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
        ump_va.daily_repin_velocity, ump_va.delta_repins_24h
      ${pinAnchorsFromSql}
    ),
    pin_velocity_gate AS (
      SELECT
        pa.pin_id,
        (COALESCE(pa.save_count, 0) >= ${ceil}
          OR (pa.save_count IS NOT NULL AND (pa.save_count - COALESCE(pa.delta_saves_24h, 0)) >= ${ceil})) AS has_save_ceiling,
        (COALESCE(pa.repin_count, 0) >= ${ceil}
          OR (pa.repin_count IS NOT NULL AND (pa.repin_count - COALESCE(pa.delta_repins_24h, 0)) >= ${ceil})) AS has_repin_ceiling,
        ws_vel.has_multi_day_saves,
        ws_vel.has_multi_day_repins,
        ws_vel.daily_save_velocity AS ws_daily_save_velocity,
        ws_vel.delta_saves_24h AS ws_delta_saves_24h,
        ws_vel.daily_repin_velocity AS ws_daily_repin_velocity,
        ws_vel.delta_repins_24h AS ws_delta_repins_24h
      FROM pin_anchors pa
      ${velocityLateralSql}
      WHERE NOT ws_vel.is_tombstoned
        AND NOT ws_vel.is_day1_blocked
        AND (ws_vel.has_multi_day_saves OR ws_vel.has_multi_day_repins)
    ),
  `;
}
