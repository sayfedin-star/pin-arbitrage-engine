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

/**
 * Emits CTE fragment (`pin_anchors` + `pin_velocity_gate`, with trailing comma)
 * gating velocity/delta metrics for all `pin_id`s present in `pinIdsCteName`.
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

  return sql`
    pin_anchors AS (
      SELECT a.pin_id, MIN(a.anchor_ts) AS anchor_ts
      FROM (
        SELECT ctp_va.pin_id, ctp_va.added_at AS anchor_ts
        FROM campaign_tracked_pins ctp_va
        WHERE ctp_va.workspace_id = ${safeWid}
          AND ctp_va.is_active = TRUE
          AND ctp_va.pin_id IN (SELECT pin_id FROM ${cteRef})
        UNION ALL
        SELECT ww_pva.entity_key AS pin_id, ww_pva.created_at AS anchor_ts
        FROM workspace_watchlist ww_pva
        WHERE ww_pva.workspace_id = ${safeWid}
          AND ww_pva.entity_type = 'pin'
          AND LOWER(ww_pva.entity_key) IN (SELECT LOWER(pin_id) FROM ${cteRef})
        UNION ALL
        SELECT wnp_va.pin_id, wnp_va.first_seen_at AS anchor_ts
        FROM workspace_newborn_pins wnp_va
        WHERE wnp_va.workspace_id = ${safeWid}
          AND wnp_va.pin_id IN (SELECT pin_id FROM ${cteRef})
        UNION ALL
        SELECT wctp_va.pin_id, wctp_va.enrolled_at AS anchor_ts
        FROM workspace_creator_tracked_pins wctp_va
        WHERE wctp_va.workspace_id = ${safeWid}
          AND wctp_va.is_active = TRUE
          AND wctp_va.pin_id IN (SELECT pin_id FROM ${cteRef})
        UNION ALL
        SELECT ksp_va.pin_id, ksp_va.first_seen_at AS anchor_ts
        FROM keyword_serp_positions ksp_va
        WHERE ksp_va.workspace_id = ${safeWid}
          AND ksp_va.pin_id IN (SELECT pin_id FROM ${cteRef})
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_va
            WHERE kip_va.workspace_id = ${safeWid}
              AND kip_va.keyword_id = ksp_va.keyword_id
              AND kip_va.pin_id = ksp_va.pin_id
          )
          AND (
            EXISTS (
              SELECT 1 FROM workspace_keywords wk_va
              WHERE wk_va.workspace_id = ${safeWid} AND wk_va.keyword_id = ksp_va.keyword_id
            )
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_va
              JOIN keyword_folders kf_va ON kf_va.id = kfi_va.folder_id
              WHERE kfi_va.keyword_id = ksp_va.keyword_id
                AND kfi_va.workspace_id = ${safeWid}
                AND kf_va.workspace_id = ${safeWid}
            )
          )
        UNION ALL
        SELECT cbp_cva.pin_id, GREATEST(ww_cva.created_at, COALESCE(cbp_cva.discovered_at, ww_cva.created_at)) AS anchor_ts
        FROM competitor_board_pins cbp_cva
        JOIN competitor_profiles cp_cva ON cp_cva.id = cbp_cva.competitor_id
        JOIN workspace_watchlist ww_cva
          ON ww_cva.workspace_id = ${safeWid}
         AND ww_cva.entity_type = 'creator'
         AND ww_cva.sweep_mode = 'full_sweep'
         AND ww_cva.is_paused = FALSE
         AND LOWER(ww_cva.entity_key) = LOWER(cp_cva.username)
        WHERE cbp_cva.pin_id IN (SELECT pin_id FROM ${cteRef})
      ) a
      GROUP BY a.pin_id
    ),
    pin_velocity_gate AS (
      SELECT pdm_va.pin_id
      FROM pin_anchors pa
      JOIN pins_daily_metrics pdm_va
        ON pdm_va.pin_id = pa.pin_id
       AND pdm_va.recorded_date >= (pa.anchor_ts AT TIME ZONE 'UTC')::date
      GROUP BY pdm_va.pin_id
      HAVING COUNT(DISTINCT pdm_va.recorded_date) >= 2
    ),
  `;
}
