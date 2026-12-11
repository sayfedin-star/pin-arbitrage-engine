/**
 * src/modules/creators/creator-velocity-anchor-sql.mjs
 *
 * Layer 3 pure leaf SQL builder for workspace-anchored shared-pin velocity gating
 * on Creator Studio read surfaces (`creator-pins-list`, `creator-detail-domains`,
 * `creator-top-urls`, `creator-top-url-pins`).
 *
 * Enforces >= 2 distinct post-anchor UTC dates in `pins_daily_metrics` anchored to
 * the caller workspace's earliest pin/creator link timestamp so WS2 never observes
 * WS1's pre-anchor multi-day velocity or 24h deltas on Day 1.
 */

import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/settings-helpers.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql } from '../workspaces/workspace-velocity-sql.mjs';

/**
 * Emits CTE fragment (`pin_anchors` + `pin_velocity_gate`, with trailing comma)
 * gating velocity/delta metrics for all `pin_id`s present in `pinIdsCteName`.
 * Delegates multi-surface workspace admission anchoring strictly to the canonical
 * `workspace-velocity-sql.mjs` contract and enforces >= 2 distinct post-anchor UTC
 * `save_count IS NOT NULL` metric days (with strict Day-1 guard `MAX(recorded_date) > anchor_date`)
 * without emitting any pre-LIMIT LATERAL join inside paginated Creator Studio CTE blocks.
 * When `wid` is null/absent (unscoped internal calls), passes all `pin_id`s through.
 */
export function buildCreatorPinVelocityGateCtesSql(sql, { wid = null, pinIdsCteName = 'direct_pins' } = {}) {
  const safeCte = assertSafeTableAlias(pinIdsCteName);
  const cteRef = typeof sql?.unsafe === 'function' ? sql.unsafe(safeCte) : safeCte;
  const safeWid = parsePositiveWorkspaceId(wid);
  if (safeWid === null) {
    return sql`
      pin_velocity_gate AS (
        SELECT DISTINCT pin_id FROM ${cteRef}
      ),
    `;
  }

  const pinAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid: safeWid,
    pinIdsCteName: safeCte,
    anchorCteName: 'pin_anchors'
  });

  return sql`
    ${pinAnchorsCteSql},
    pin_velocity_gate AS (
      SELECT pa.pin_id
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
