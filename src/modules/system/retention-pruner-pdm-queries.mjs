/**
 * src/modules/system/retention-pruner-pdm-queries.mjs
 *
 * Layer-4 Pure-SQL Class C1 (`pins_daily_metrics`) Keyset-Cursor Pruner Helper (`<= 418 NL`, 0 SCCs).
 * Called exclusively by `src/modules/system/retention-pruner.mjs`.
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
      SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT ww.entity_key::varchar(64) AS pin_id FROM workspace_watchlist ww WHERE ww.workspace_id = ${workspaceId} AND ww.entity_type = 'pin'
      UNION ALL
      SELECT wctp.pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT cpgs.seed_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${workspaceId}
      UNION ALL
      SELECT csp.pin_id FROM competitor_seed_pins csp WHERE csp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT cbp_f.pin_id
      FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id
      WHERE fci.workspace_id = ${workspaceId} AND fci.is_active = TRUE AND fci.tracking_mode = 'full_sweep'
      UNION ALL
      SELECT cbp_w.pin_id
      FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
      JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.entity_key = cp_w.username
      WHERE ww_c.workspace_id = ${workspaceId}
    `;
  }
  return sql`
    SELECT ksp.workspace_id, ksp.first_seen_at AS adm_ts, ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT wnp.workspace_id, wnp.first_seen_at AS adm_ts, wnp.pin_id FROM workspace_newborn_pins wnp WHERE wnp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT ctp.workspace_id, ctp.added_at AS adm_ts, ctp.pin_id FROM campaign_tracked_pins ctp WHERE ctp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT ww.workspace_id, ww.created_at AS adm_ts, ww.entity_key::varchar(64) AS pin_id FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT wctp.workspace_id, wctp.enrolled_at AS adm_ts, wctp.pin_id FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT cpgs.workspace_id, cpgs.created_at AS adm_ts, cpgs.seed_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT csp.workspace_id, csp.created_at AS adm_ts, csp.pin_id FROM competitor_seed_pins csp WHERE csp.pin_id IN (SELECT pin_id FROM candidate_pins)
    UNION ALL
    SELECT fci.workspace_id, GREATEST(fci.added_at, COALESCE(cbp_f.discovered_at, fci.added_at)) AS adm_ts, cbp_f.pin_id
    FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id
    WHERE cbp_f.pin_id IN (SELECT pin_id FROM candidate_pins) AND fci.is_active = TRUE AND fci.tracking_mode = 'full_sweep'
    UNION ALL
    SELECT ww_c.workspace_id, GREATEST(ww_c.created_at, COALESCE(cbp_w.discovered_at, ww_c.created_at)) AS adm_ts, cbp_w.pin_id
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
        SELECT cand.pin_id, cand.recorded_date
        FROM (
          SELECT pdm.pin_id, pdm.recorded_date
          FROM pins_daily_metrics pdm
          WHERE pdm.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${candidateCutoffDays}::int)
            ${cursorPredSql}
          ORDER BY pdm.recorded_date ASC, pdm.pin_id ASC
          OFFSET 0
        ) cand
        WHERE ((SELECT jsonb_object_agg(tp.pin_id, true) FROM ws_target_pins tp WHERE tp.pin_id IS NOT NULL) -> cand.pin_id) IS NOT NULL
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
  const pinEvalCteSql = workspaceId !== null
    ? sql`
      pin_eval AS MATERIALIZED (
        SELECT
          cp.pin_id,
          gm.min_date,
          COUNT(wa.workspace_id)::int AS owner_count,
          BOOL_AND(wa.workspace_id = ${workspaceId}) AS exclusive_to_target,
          COALESCE(
            ARRAY_AGG(DISTINCT p_anchor.recorded_date) FILTER (WHERE p_anchor.recorded_date IS NOT NULL),
            ARRAY[]::date[]
          ) AS protected_dates
        FROM candidate_pins cp
        JOIN global_min gm ON gm.pin_id = cp.pin_id
        LEFT JOIN ws_anchors wa ON wa.pin_id = cp.pin_id
        LEFT JOIN LATERAL (
          SELECT p3.recorded_date FROM pins_daily_metrics p3
          WHERE p3.pin_id = wa.pin_id AND p3.recorded_date >= wa.anchor_date
          ORDER BY p3.recorded_date ASC LIMIT 1
        ) p_anchor ON TRUE
        GROUP BY cp.pin_id, gm.min_date
      )
    `
    : sql`
      pin_eval AS MATERIALIZED (
        SELECT
          cp.pin_id,
          gm.min_date,
          COUNT(wa.workspace_id)::int AS owner_count,
          BOOL_AND(COALESCE(ws.retention_enabled, FALSE)) AS all_retention_enabled,
          MAX(GREATEST(30, COALESCE(ws.retention_days, 95)))::int AS effective_retention_days,
          COALESCE(
            ARRAY_AGG(DISTINCT p_anchor.recorded_date) FILTER (WHERE p_anchor.recorded_date IS NOT NULL),
            ARRAY[]::date[]
          ) AS protected_dates
        FROM candidate_pins cp
        JOIN global_min gm ON gm.pin_id = cp.pin_id
        LEFT JOIN ws_anchors wa ON wa.pin_id = cp.pin_id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = wa.workspace_id
        LEFT JOIN LATERAL (
          SELECT p3.recorded_date FROM pins_daily_metrics p3
          WHERE p3.pin_id = wa.pin_id AND p3.recorded_date >= wa.anchor_date
          ORDER BY p3.recorded_date ASC LIMIT 1
        ) p_anchor ON TRUE
        GROUP BY cp.pin_id, gm.min_date
      )
    `;
  const eligibilitySql = workspaceId !== null
    ? sql`pe.owner_count = 1 AND pe.exclusive_to_target = TRUE AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${retentionDays}::int)`
    : sql`(
        (pe.owner_count > 0 AND pe.all_retention_enabled = TRUE
          AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - pe.effective_retention_days))
        OR
        (pe.owner_count = 0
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
    ${pinEvalCteSql},
    doomed AS (
      SELECT c.pin_id, c.recorded_date
      FROM candidate_pdm c
      JOIN pin_eval pe ON pe.pin_id = c.pin_id
      WHERE c.recorded_date > pe.min_date
        AND ${eligibilitySql}
        AND NOT (c.recorded_date = ANY(pe.protected_dates))
    )
    ${finalSql}
  `;
}
