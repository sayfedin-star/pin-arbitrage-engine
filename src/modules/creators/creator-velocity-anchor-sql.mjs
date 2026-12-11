/**
 * src/modules/creators/creator-velocity-anchor-sql.mjs
 *
 * Layer 3 pure leaf SQL builder for workspace-anchored shared-pin velocity gating
 * on Creator Studio read surfaces (`creator-pins-list`, `creator-detail-domains`,
 * `creator-top-urls`, `creator-top-url-pins`, `boards-read-and-detail`,
 * `creator-pins-totals`, `tracked-pins-service`).
 *
 * Enforces >= 2 distinct post-anchor UTC dates in `pins_daily_metrics` anchored to
 * the caller workspace's earliest pin/creator link timestamp (including active campaign
 * `folder_competitor_items.tracking_mode = 'full_sweep'` inside Creator-scoped views ONLY)
 * and surfaces `10,000,001` (`10M+`) both-endpoint ceiling guards.
 */

import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../workspaces/workspace-velocity-sql.mjs';

const PINTEREST_CEILING_VALUE = 10000001;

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
 * gating velocity/delta metrics for all `pin_id`s present in `pinIdsCteName`.
 * Delegates multi-surface workspace admission anchoring strictly to the canonical
 * `workspace-velocity-sql.mjs` contract (with `includeCampaignFullSweepCreators: true`
 * strictly scoped to Creator views) and enforces >= 2 distinct post-anchor UTC
 * `save_count IS NOT NULL` metric days + both-endpoint `10,000,001` ceiling flags.
 */
export function buildCreatorPinVelocityGateCtesSql(sql, { wid = null, pinIdsCteName = 'direct_pins' } = {}) {
  const safeCte = assertSafeTableAlias(pinIdsCteName);
  const cteRef = typeof sql?.unsafe === 'function' ? sql.unsafe(safeCte) : safeCte;
  const safeWid = parsePositiveWorkspaceId(wid);
  if (safeWid === null) {
    return sql`
      pin_velocity_gate AS (
        SELECT DISTINCT pin_id, FALSE AS has_save_ceiling, FALSE AS has_repin_ceiling
        FROM ${cteRef}
      ),
    `;
  }

  const pinAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid: safeWid,
    pinIdsCteName: safeCte,
    anchorCteName: 'pin_anchors',
    includeCampaignFullSweepCreators: true
  });

  return sql`
    ${pinAnchorsCteSql},
    pin_velocity_gate AS (
      SELECT
        pa.pin_id,
        (
          COALESCE((ARRAY_AGG(pdm_va.save_count ORDER BY pdm_va.recorded_date DESC))[1], 0) >= ${PINTEREST_CEILING_VALUE}
          OR COALESCE((ARRAY_AGG(pdm_va.save_count ORDER BY pdm_va.recorded_date DESC))[2], 0) >= ${PINTEREST_CEILING_VALUE}
        ) AS has_save_ceiling,
        (
          COALESCE((ARRAY_AGG(pdm_va.repin_count ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.repin_count IS NOT NULL))[1], 0) >= ${PINTEREST_CEILING_VALUE}
          OR COALESCE((ARRAY_AGG(pdm_va.repin_count ORDER BY pdm_va.recorded_date DESC) FILTER (WHERE pdm_va.repin_count IS NOT NULL))[2], 0) >= ${PINTEREST_CEILING_VALUE}
        ) AS has_repin_ceiling
      FROM pin_anchors pa
      JOIN pins_daily_metrics pdm_va
        ON pdm_va.pin_id = pa.pin_id
       AND pdm_va.recorded_date >= pa.anchor_date
       AND pdm_va.save_count IS NOT NULL
      GROUP BY pa.pin_id, pa.anchor_date
      HAVING COUNT(DISTINCT pdm_va.recorded_date) >= 2
         AND MAX(pdm_va.recorded_date) > pa.anchor_date
    ),
  `;
}
