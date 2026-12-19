/**
 * src/modules/domains/workspace-domain-pins-sql.mjs
 *
 * Canonical inverted workspace-admitted pin-ID CTE foundation (`< 90 LOC`).
 * Resolves `ws_owned_keywords`, `ws_owned_creators`, and `ws_admitted_pins` across the 5 indexed
 * discovery-only workspace tables FIRST so workspace owner cache warming joins `universal_master_pins`
 * strictly by PK (`pin_id`) without scanning unowned master catalog rows.
 */

import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';

/**
 * Emits comma-separated CTE definitions (`ws_owned_keywords`, `ws_owned_creators`, `ws_admitted_pins`)
 * without a leading `WITH`, ready to compose inside any `WITH ...` statement.
 */
export function buildWorkspaceAdmittedPinsCtesSql(sql, wid) {
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  const notRemovedSql = creatorNotRemoved404StatusSql(sql, 'cp');
  return sql`
    ws_owned_keywords AS (
      SELECT wk.keyword_id
      FROM workspace_keywords wk
      WHERE wk.workspace_id = ${wid} AND wk.is_active = TRUE
      UNION
      SELECT kfi.keyword_id
      FROM keyword_folder_items kfi
      WHERE kfi.workspace_id = ${wid}
    ),
    ws_owned_creators AS (
      SELECT fci.competitor_id
      FROM folder_competitor_items fci
      WHERE fci.workspace_id = ${wid}
        AND fci.is_active = TRUE
      UNION
      SELECT cp.id AS competitor_id
      FROM workspace_watchlist ww
      JOIN competitor_profiles cp ON cp.username = ww.entity_key
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
        AND ${notPersonalSql}
        AND ${notRemovedSql}
        AND cp.deleted_at IS NULL
    ),
    ws_admitted_pins AS MATERIALIZED (
      SELECT ww_p.entity_key AS pin_id
      FROM workspace_watchlist ww_p
      WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin'
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
      UNION
      SELECT ksp.pin_id
      FROM ws_owned_keywords wok
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = ${wid} AND ksp.keyword_id = wok.keyword_id
      WHERE NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ${wid}
          AND kip.keyword_id = ksp.keyword_id
          AND kip.pin_id = ksp.pin_id
      )
      UNION
      SELECT wnp.pin_id
      FROM workspace_newborn_pins wnp
      WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
      UNION
      SELECT wctp.pin_id
      FROM ws_owned_creators woc
      JOIN workspace_creator_tracked_pins wctp
        ON wctp.workspace_id = ${wid} AND wctp.competitor_id = woc.competitor_id
      WHERE wctp.is_active = TRUE
    )`;
}
