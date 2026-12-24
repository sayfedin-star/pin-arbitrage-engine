/**
 * scripts/lib/retention-pruner-pdm-queries.mjs
 *
 * Layer-6a Pure-SQL Class C1 (`pins_daily_metrics`) Keyset-Cursor Pruner Helper (`<= 215 NL`, 0 SCCs).
 * Called exclusively by `scripts/lib/retention-pruner.mjs`.
 *
 * Fixes P0 permanent anchor-ceiling stall:
 * - Forward ascending scan (`ORDER BY pdm.recorded_date ASC, pdm.pin_id ASC`) on `idx_pdm_recorded_date`
 *   with monotonic `(cursorDate, cursorPinId)` keyset cursor across batches.
 * - Preserves global `MIN(recorded_date)` AND every owning workspace's Day-1 anchor forever (`WS1 === WSN`).
 * - Global sweep: eligible iff every owning workspace has `retention_enabled = TRUE` AND
 *   `recorded_date < UTC today - MAX(owner.retention_days)`.
 * - Workspace manual mode: eligible iff exclusively owned by `workspaceId` (`owner_count = 1`).
 */

function buildPinOwnershipRowsSql(sql, workspaceId = null) {
  if (workspaceId !== null) {
    return sql`
      SELECT ksp.pin_id::text AS pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT wnp.pin_id::text AS pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT ctp.pin_id::text AS pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT ww.entity_key::text AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${workspaceId} AND ww.entity_type = 'pin'
      UNION ALL
      SELECT wctp.pin_id::text AS pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT kspp.pin_id::text AS pin_id FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${workspaceId} AND kspp.pin_id IS NOT NULL
      UNION ALL
      SELECT cpgs.seed_pin_id::text AS pin_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${workspaceId}
      UNION ALL
      SELECT csp.pin_id::text AS pin_id FROM competitor_seed_pins csp WHERE csp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT cbp_f.pin_id::text AS pin_id
      FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id
      WHERE fci.workspace_id = ${workspaceId} AND fci.is_active = TRUE AND fci.tracking_mode = 'full_sweep'
      UNION ALL
      SELECT cbp_w.pin_id::text AS pin_id
      FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
      JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.entity_key = cp_w.username
      WHERE ww_c.workspace_id = ${workspaceId}
    `;
  }
  return sql`
    SELECT ksp.workspace_id, ksp.first_seen_at AS adm_ts, ksp.pin_id::text AS pin_id FROM keyword_serp_positions ksp WHERE ksp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT wnp.workspace_id, wnp.first_seen_at AS adm_ts, wnp.pin_id::text AS pin_id FROM workspace_newborn_pins wnp WHERE wnp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT ctp.workspace_id, ctp.added_at AS adm_ts, ctp.pin_id::text AS pin_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT ww.workspace_id, ww.created_at AS adm_ts, ww.entity_key::text AS pin_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT wctp.workspace_id, wctp.enrolled_at AS adm_ts, wctp.pin_id::text AS pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT kspp.workspace_id, kspp.first_seen_at AS adm_ts, kspp.pin_id::text AS pin_id FROM keyword_serp_promoted_pins kspp WHERE kspp.pin_id IS NOT NULL AND kspp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT cpgs.workspace_id, cpgs.created_at AS adm_ts, cpgs.seed_pin_id::text AS pin_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT csp.workspace_id, csp.created_at AS adm_ts, csp.pin_id::text AS pin_id FROM competitor_seed_pins csp WHERE csp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT fci.workspace_id, GREATEST(fci.added_at, COALESCE(cbp_f.discovered_at, fci.added_at)) AS adm_ts, cbp_f.pin_id::text AS pin_id
    FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id
    WHERE cbp_f.pin_id IN (SELECT pin_id FROM candidate_pins) AND fci.is_active = TRUE AND fci.tracking_mode = 'full_sweep'
    UNION ALL
    SELECT ww_c.workspace_id, GREATEST(ww_c.created_at, COALESCE(cbp_w.discovered_at, ww_c.created_at)) AS adm_ts, cbp_w.pin_id::text AS pin_id
    FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
    JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.entity_key = cp_w.username
    WHERE cbp_w.pin_id IN (SELECT pin_id FROM candidate_pins)
  `;
}

export function prunePinsDailyMetricsBatch(sql, {
  minCutoffDays = 95,
  orphanCutoffDays = 95,
  workspaceId = null,
  retentionDays = 95,
  lim = 5000,
  cursorDate = null,
  cursorPinId = null,
  dryRun = false
}) {
  const effOrphanCutoffDays = Math.max(95, Math.trunc(Number(orphanCutoffDays) || 95));
  const candidateCutoffDays = workspaceId !== null
    ? retentionDays
    : Math.min(minCutoffDays, effOrphanCutoffDays);
  const cursorPredSql = (cursorDate && cursorPinId)
    ? sql`AND (pdm.recorded_date, pdm.pin_id) > (${cursorDate}::date, ${cursorPinId}::varchar)`
    : sql``;
  const candidateCteSql = workspaceId !== null
    ? sql`
      ws_target_pins AS MATERIALIZED (
        SELECT DISTINCT pin_id FROM (${buildPinOwnershipRowsSql(sql, workspaceId)}) t
      ),
      candidate_pdm AS MATERIALIZED (
        SELECT pdm.pin_id, pdm.recorded_date
        FROM pins_daily_metrics pdm
        JOIN ws_target_pins tp ON tp.pin_id = pdm.pin_id
        WHERE pdm.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${candidateCutoffDays}::int)
          ${cursorPredSql}
        ORDER BY pdm.recorded_date ASC, pdm.pin_id ASC
        LIMIT ${lim}
      )
    `
    : sql`
      candidate_pdm AS MATERIALIZED (
        SELECT pdm.pin_id, pdm.recorded_date
        FROM pins_daily_metrics pdm
        WHERE pdm.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${candidateCutoffDays}::int)
          ${cursorPredSql}
        ORDER BY pdm.recorded_date ASC, pdm.pin_id ASC
        LIMIT ${lim}
      )
    `;
  const policyCteSql = workspaceId !== null
    ? sql`
      pin_policy AS MATERIALIZED (
        SELECT
          wa.pin_id,
          COUNT(*)::int AS owner_count,
          BOOL_AND(wa.workspace_id = ${workspaceId}) AS exclusive_to_target
        FROM ws_anchors wa
        GROUP BY wa.pin_id
      )
    `
    : sql`
      pin_policy AS MATERIALIZED (
        SELECT
          wa.pin_id,
          COUNT(*)::int AS owner_count,
          BOOL_AND(COALESCE(ws.retention_enabled, FALSE)) AS all_retention_enabled,
          MAX(GREATEST(30, COALESCE(ws.retention_days, 95)))::int AS effective_retention_days
        FROM ws_anchors wa
        LEFT JOIN workspace_settings ws ON ws.workspace_id = wa.workspace_id
        GROUP BY wa.pin_id
      )
    `;
  const eligibilitySql = workspaceId !== null
    ? sql`pp.owner_count = 1 AND pp.exclusive_to_target = TRUE AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${retentionDays}::int)`
    : sql`(
        (pp.pin_id IS NOT NULL AND pp.owner_count > 0 AND pp.all_retention_enabled = TRUE
          AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - pp.effective_retention_days))
        OR
        (pp.pin_id IS NULL
          AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${effOrphanCutoffDays}::int))
      )`;
  const finalSql = dryRun
    ? sql`
      SELECT
        (SELECT COUNT(*)::int FROM doomed) AS affected_count,
        (SELECT COUNT(*)::int FROM candidate_pdm) AS scanned_count,
        (SELECT to_char(recorded_date, 'YYYY-MM-DD') FROM cursor_tail) AS last_recorded_date,
        (SELECT pin_id FROM cursor_tail) AS last_pin_id;
    `
    : sql`
      , deleted AS (
        DELETE FROM pins_daily_metrics target
        USING doomed d
        WHERE target.pin_id = d.pin_id AND target.recorded_date = d.recorded_date
        RETURNING target.pin_id
      )
      SELECT
        (SELECT COUNT(*)::int FROM deleted) AS affected_count,
        (SELECT COUNT(*)::int FROM candidate_pdm) AS scanned_count,
        (SELECT to_char(recorded_date, 'YYYY-MM-DD') FROM cursor_tail) AS last_recorded_date,
        (SELECT pin_id FROM cursor_tail) AS last_pin_id;
    `;

  return sql`
    WITH ${candidateCteSql},
    cursor_tail AS (
      SELECT c.recorded_date, c.pin_id
      FROM candidate_pdm c
      ORDER BY c.recorded_date DESC, c.pin_id DESC
      LIMIT 1
    ),
    candidate_pins AS MATERIALIZED (
      SELECT DISTINCT pin_id FROM candidate_pdm
    ),
    global_min AS MATERIALIZED (
      SELECT p2.pin_id, MIN(p2.recorded_date) AS min_date
      FROM pins_daily_metrics p2
      WHERE p2.pin_id IN (SELECT pin_id FROM candidate_pins)
      GROUP BY p2.pin_id
    ),
    ws_anchors AS MATERIALIZED (
      SELECT ws_adm.workspace_id, ws_adm.pin_id, (MIN(ws_adm.adm_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (${buildPinOwnershipRowsSql(sql, null)}) ws_adm
      GROUP BY ws_adm.workspace_id, ws_adm.pin_id
    ),
    ${policyCteSql},
    protected_rows AS (
      SELECT DISTINCT wa.pin_id, p_anchor.recorded_date
      FROM ws_anchors wa
      JOIN LATERAL (
        SELECT p3.recorded_date FROM pins_daily_metrics p3
        WHERE p3.pin_id = wa.pin_id AND p3.recorded_date >= wa.anchor_date
        ORDER BY p3.recorded_date ASC LIMIT 1
      ) p_anchor ON TRUE
    ),
    doomed AS (
      SELECT c.pin_id, c.recorded_date
      FROM candidate_pdm c
      JOIN global_min gm ON gm.pin_id = c.pin_id
      LEFT JOIN pin_policy pp ON pp.pin_id = c.pin_id
      WHERE c.recorded_date > gm.min_date
        AND ${eligibilitySql}
        AND NOT EXISTS (
          SELECT 1 FROM protected_rows pr
          WHERE pr.pin_id = c.pin_id AND pr.recorded_date = c.recorded_date
        )
    )
    ${finalSql}
  `;
}
