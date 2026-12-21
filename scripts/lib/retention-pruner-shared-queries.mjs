/**
 * scripts/lib/retention-pruner-shared-queries.mjs
 *
 * Layer-6a Pure-SQL Class C2 (`keyword_popular_pins_history`) & Class C3 (`competitor_history_snapshots`)
 * Keyset-Cursor Pruner Helpers (`<= 355 NL`, 0 SCCs).
 * Called exclusively by `scripts/lib/retention-pruner.mjs` (Class C1 lives in `./retention-pruner-pdm-queries.mjs`).
 */

function buildKeywordOwnershipRowsSql(sql, workspaceId = null) {
  if (workspaceId !== null) {
    return sql`
      SELECT wk.keyword_id FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceId}
      UNION ALL
      SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${workspaceId}
      UNION ALL
      SELECT ksp.keyword_id FROM keyword_serp_positions ksp WHERE ksp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT ksgu.keyword_id FROM keyword_serp_guest_unresolved ksgu WHERE ksgu.workspace_id = ${workspaceId}
      UNION ALL
      SELECT kspp.keyword_id FROM keyword_serp_promoted_pins kspp WHERE kspp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT wnp.source_keyword_id AS keyword_id FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${workspaceId} AND wnp.source_keyword_id IS NOT NULL
      UNION ALL
      SELECT ke.tracked_keyword_id AS keyword_id FROM keyword_expansions ke WHERE ke.workspace_id = ${workspaceId} AND ke.tracked_keyword_id IS NOT NULL
      UNION ALL
      SELECT ke.seed_keyword_id AS keyword_id FROM keyword_expansions ke WHERE ke.workspace_id = ${workspaceId} AND ke.seed_keyword_id IS NOT NULL
    `;
  }
  return sql`
    SELECT wk.workspace_id, wk.first_tracked_at AS adm_ts, wk.keyword_id FROM workspace_keywords wk WHERE wk.keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT kfi.workspace_id, kfi.added_at AS adm_ts, kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT ksp.workspace_id, ksp.first_seen_at AS adm_ts, ksp.keyword_id FROM keyword_serp_positions ksp WHERE ksp.keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT ksgu.workspace_id, ksgu.first_seen_at AS adm_ts, ksgu.keyword_id FROM keyword_serp_guest_unresolved ksgu WHERE ksgu.keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT kspp.workspace_id, kspp.first_seen_at AS adm_ts, kspp.keyword_id FROM keyword_serp_promoted_pins kspp WHERE kspp.keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT wnp.workspace_id, wnp.first_seen_at AS adm_ts, wnp.source_keyword_id AS keyword_id FROM workspace_newborn_pins wnp WHERE wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT ke.workspace_id, ke.discovered_at AS adm_ts, ke.tracked_keyword_id AS keyword_id FROM keyword_expansions ke WHERE ke.tracked_keyword_id IS NOT NULL AND ke.tracked_keyword_id IN (SELECT keyword_id FROM candidate_keywords)
    UNION ALL
    SELECT ke.workspace_id, ke.discovered_at AS adm_ts, ke.seed_keyword_id AS keyword_id FROM keyword_expansions ke WHERE ke.seed_keyword_id IS NOT NULL AND ke.seed_keyword_id IN (SELECT keyword_id FROM candidate_keywords)
  `;
}

function buildCompetitorOwnershipRowsSql(sql, workspaceId = null) {
  if (workspaceId !== null) {
    return sql`
      SELECT fci.competitor_id FROM folder_competitor_items fci WHERE fci.workspace_id = ${workspaceId}
      UNION ALL
      SELECT cp.id AS competitor_id FROM competitor_profiles cp
      JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
      WHERE ww.workspace_id = ${workspaceId}
      UNION ALL
      SELECT wctp.competitor_id FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${workspaceId}
      UNION ALL
      SELECT csp.competitor_id FROM competitor_seed_pins csp WHERE csp.workspace_id = ${workspaceId}
    `;
  }
  return sql`
    SELECT fci.workspace_id, fci.added_at AS adm_ts, fci.competitor_id FROM folder_competitor_items fci WHERE fci.competitor_id IN (SELECT competitor_id FROM candidate_competitors)
    UNION ALL
    SELECT ww.workspace_id, ww.created_at AS adm_ts, cp.id AS competitor_id FROM competitor_profiles cp
    JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
    WHERE cp.id IN (SELECT competitor_id FROM candidate_competitors)
    UNION ALL
    SELECT wctp.workspace_id, wctp.enrolled_at AS adm_ts, wctp.competitor_id FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id IN (SELECT competitor_id FROM candidate_competitors)
    UNION ALL
    SELECT csp.workspace_id, csp.created_at AS adm_ts, csp.competitor_id FROM competitor_seed_pins csp WHERE csp.competitor_id IN (SELECT competitor_id FROM candidate_competitors)
  `;
}

export function pruneKeywordPopularPinsHistoryBatch(sql, {
  minCutoffDays = 95,
  workspaceId = null,
  retentionDays = 95,
  lim = 5000,
  cursorDate = null,
  cursorKeywordId = null,
  cursorCountry = null,
  cursorSlotRank = null,
  dryRun = false
}) {
  const cutoffDays = workspaceId !== null ? retentionDays : minCutoffDays;
  const hasCursor = Boolean(cursorDate && cursorKeywordId !== null && cursorCountry && cursorSlotRank !== null);
  const cursorPredSql = hasCursor
    ? sql`AND (kpph.recorded_date, kpph.keyword_id, kpph.country, kpph.slot_rank) > (${cursorDate}::date, ${cursorKeywordId}::int, ${cursorCountry}::char(2), ${cursorSlotRank}::smallint)`
    : sql``;
  const candidateCteSql = workspaceId !== null
    ? sql`
      ws_target_keywords AS MATERIALIZED (
        SELECT DISTINCT keyword_id FROM (${buildKeywordOwnershipRowsSql(sql, workspaceId)}) t
      ),
      candidate_kpph AS MATERIALIZED (
        SELECT kpph.keyword_id, kpph.country, kpph.recorded_date, kpph.slot_rank
        FROM keyword_popular_pins_history kpph
        JOIN ws_target_keywords tk ON tk.keyword_id = kpph.keyword_id
        WHERE kpph.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${cutoffDays}::int)
          ${cursorPredSql}
        ORDER BY kpph.recorded_date ASC, kpph.keyword_id ASC, kpph.country ASC, kpph.slot_rank ASC
        LIMIT ${lim}
      )
    `
    : sql`
      candidate_kpph AS MATERIALIZED (
        SELECT kpph.keyword_id, kpph.country, kpph.recorded_date, kpph.slot_rank
        FROM keyword_popular_pins_history kpph
        WHERE kpph.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${cutoffDays}::int)
          ${cursorPredSql}
        ORDER BY kpph.recorded_date ASC, kpph.keyword_id ASC, kpph.country ASC, kpph.slot_rank ASC
        LIMIT ${lim}
      )
    `;
  const policyCteSql = workspaceId !== null
    ? sql`
      kw_policy AS MATERIALIZED (
        SELECT wa.keyword_id, COUNT(*)::int AS owner_count, BOOL_AND(wa.workspace_id = ${workspaceId}) AS exclusive_to_target
        FROM ws_anchors wa
        GROUP BY wa.keyword_id
      )
    `
    : sql`
      kw_policy AS MATERIALIZED (
        SELECT
          wa.keyword_id,
          COUNT(*)::int AS owner_count,
          BOOL_AND(COALESCE(ws.retention_enabled, FALSE)) AS all_retention_enabled,
          MAX(GREATEST(30, COALESCE(ws.retention_days, 95)))::int AS effective_retention_days
        FROM ws_anchors wa
        LEFT JOIN workspace_settings ws ON ws.workspace_id = wa.workspace_id
        GROUP BY wa.keyword_id
      )
    `;
  const eligibilitySql = workspaceId !== null
    ? sql`kp.owner_count = 1 AND kp.exclusive_to_target = TRUE AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${retentionDays}::int)`
    : sql`kp.owner_count > 0 AND kp.all_retention_enabled = TRUE AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - kp.effective_retention_days)`;
  const finalSql = dryRun
    ? sql`
      SELECT
        (SELECT COUNT(*)::int FROM doomed) AS affected_count,
        (SELECT COUNT(*)::int FROM candidate_kpph) AS scanned_count,
        (SELECT to_char(recorded_date, 'YYYY-MM-DD') FROM cursor_tail) AS last_recorded_date,
        (SELECT keyword_id FROM cursor_tail) AS last_keyword_id,
        (SELECT BTRIM(country) FROM cursor_tail) AS last_country,
        (SELECT slot_rank FROM cursor_tail) AS last_slot_rank;
    `
    : sql`
      , deleted AS (
        DELETE FROM keyword_popular_pins_history target
        USING doomed d
        WHERE target.keyword_id = d.keyword_id
          AND target.country = d.country
          AND target.recorded_date = d.recorded_date
          AND target.slot_rank = d.slot_rank
        RETURNING target.keyword_id
      )
      SELECT
        (SELECT COUNT(*)::int FROM deleted) AS affected_count,
        (SELECT COUNT(*)::int FROM candidate_kpph) AS scanned_count,
        (SELECT to_char(recorded_date, 'YYYY-MM-DD') FROM cursor_tail) AS last_recorded_date,
        (SELECT keyword_id FROM cursor_tail) AS last_keyword_id,
        (SELECT BTRIM(country) FROM cursor_tail) AS last_country,
        (SELECT slot_rank FROM cursor_tail) AS last_slot_rank;
    `;

  return sql`
    WITH ${candidateCteSql},
    cursor_tail AS (
      SELECT c.recorded_date, c.keyword_id, c.country, c.slot_rank
      FROM candidate_kpph c
      ORDER BY c.recorded_date DESC, c.keyword_id DESC, c.country DESC, c.slot_rank DESC
      LIMIT 1
    ),
    candidate_keywords AS MATERIALIZED (
      SELECT DISTINCT keyword_id FROM candidate_kpph
    ),
    candidate_kw_countries AS MATERIALIZED (
      SELECT DISTINCT keyword_id, country FROM candidate_kpph
    ),
    global_bounds AS MATERIALIZED (
      SELECT k2.keyword_id, k2.country, MIN(k2.recorded_date) AS min_date, MAX(k2.recorded_date) AS max_date
      FROM keyword_popular_pins_history k2
      JOIN candidate_kw_countries ckc ON ckc.keyword_id = k2.keyword_id AND ckc.country = k2.country
      GROUP BY k2.keyword_id, k2.country
    ),
    ws_anchors AS MATERIALIZED (
      SELECT ws_adm.workspace_id, ws_adm.keyword_id, (MIN(ws_adm.adm_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (${buildKeywordOwnershipRowsSql(sql, null)}) ws_adm
      GROUP BY ws_adm.workspace_id, ws_adm.keyword_id
    ),
    ${policyCteSql},
    protected_rows AS (
      SELECT DISTINCT wa.keyword_id, ckc.country, k_anchor.recorded_date
      FROM ws_anchors wa
      JOIN candidate_kw_countries ckc ON ckc.keyword_id = wa.keyword_id
      JOIN LATERAL (
        SELECT k3.recorded_date FROM keyword_popular_pins_history k3
        WHERE k3.keyword_id = wa.keyword_id AND k3.country = ckc.country AND k3.recorded_date >= wa.anchor_date
        ORDER BY k3.recorded_date ASC LIMIT 1
      ) k_anchor ON TRUE
    ),
    doomed AS (
      SELECT c.keyword_id, c.country, c.recorded_date, c.slot_rank
      FROM candidate_kpph c
      JOIN global_bounds gb ON gb.keyword_id = c.keyword_id AND gb.country = c.country
      JOIN kw_policy kp ON kp.keyword_id = c.keyword_id
      WHERE c.recorded_date > gb.min_date
        AND c.recorded_date < gb.max_date
        AND ${eligibilitySql}
        AND NOT EXISTS (
          SELECT 1 FROM protected_rows pr
          WHERE pr.keyword_id = c.keyword_id AND pr.country = c.country AND pr.recorded_date = c.recorded_date
        )
    )
    ${finalSql}
  `;
}

export function pruneCompetitorHistorySnapshotsBatch(sql, {
  minCutoffDays = 95,
  workspaceId = null,
  retentionDays = 95,
  lim = 5000,
  cursorDate = null,
  cursorId = null,
  dryRun = false
}) {
  const cutoffDays = workspaceId !== null ? retentionDays : minCutoffDays;
  const cursorPredSql = (cursorDate && cursorId !== null)
    ? sql`AND (chs.recorded_date, chs.id) > (${cursorDate}::date, ${cursorId}::bigint)`
    : sql``;
  const candidateCteSql = workspaceId !== null
    ? sql`
      ws_target_competitors AS MATERIALIZED (
        SELECT DISTINCT competitor_id FROM (${buildCompetitorOwnershipRowsSql(sql, workspaceId)}) t
      ),
      candidate_chs AS MATERIALIZED (
        SELECT chs.id, chs.competitor_id, chs.recorded_date
        FROM competitor_history_snapshots chs
        JOIN ws_target_competitors tc ON tc.competitor_id = chs.competitor_id
        WHERE chs.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${cutoffDays}::int)
          ${cursorPredSql}
        ORDER BY chs.recorded_date ASC, chs.id ASC
        LIMIT ${lim}
      )
    `
    : sql`
      candidate_chs AS MATERIALIZED (
        SELECT chs.id, chs.competitor_id, chs.recorded_date
        FROM competitor_history_snapshots chs
        WHERE chs.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${cutoffDays}::int)
          ${cursorPredSql}
        ORDER BY chs.recorded_date ASC, chs.id ASC
        LIMIT ${lim}
      )
    `;
  const policyCteSql = workspaceId !== null
    ? sql`
      comp_policy AS MATERIALIZED (
        SELECT wa.competitor_id, COUNT(*)::int AS owner_count, BOOL_AND(wa.workspace_id = ${workspaceId}) AS exclusive_to_target
        FROM ws_anchors wa
        GROUP BY wa.competitor_id
      )
    `
    : sql`
      comp_policy AS MATERIALIZED (
        SELECT
          wa.competitor_id,
          COUNT(*)::int AS owner_count,
          BOOL_AND(COALESCE(ws.retention_enabled, FALSE)) AS all_retention_enabled,
          MAX(GREATEST(30, COALESCE(ws.retention_days, 95)))::int AS effective_retention_days
        FROM ws_anchors wa
        LEFT JOIN workspace_settings ws ON ws.workspace_id = wa.workspace_id
        GROUP BY wa.competitor_id
      )
    `;
  const eligibilitySql = workspaceId !== null
    ? sql`cp.owner_count = 1 AND cp.exclusive_to_target = TRUE AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - ${retentionDays}::int)`
    : sql`cp.owner_count > 0 AND cp.all_retention_enabled = TRUE AND c.recorded_date < ((NOW() AT TIME ZONE 'UTC')::date - cp.effective_retention_days)`;
  const finalSql = dryRun
    ? sql`
      SELECT
        (SELECT COUNT(*)::int FROM doomed) AS affected_count,
        (SELECT COUNT(*)::int FROM candidate_chs) AS scanned_count,
        (SELECT to_char(recorded_date, 'YYYY-MM-DD') FROM cursor_tail) AS last_recorded_date,
        (SELECT id FROM cursor_tail) AS last_id;
    `
    : sql`
      , deleted AS (
        DELETE FROM competitor_history_snapshots target
        USING doomed d
        WHERE target.id = d.id
        RETURNING target.id
      )
      SELECT
        (SELECT COUNT(*)::int FROM deleted) AS affected_count,
        (SELECT COUNT(*)::int FROM candidate_chs) AS scanned_count,
        (SELECT to_char(recorded_date, 'YYYY-MM-DD') FROM cursor_tail) AS last_recorded_date,
        (SELECT id FROM cursor_tail) AS last_id;
    `;

  return sql`
    WITH ${candidateCteSql},
    cursor_tail AS (
      SELECT c.recorded_date, c.id
      FROM candidate_chs c
      ORDER BY c.recorded_date DESC, c.id DESC
      LIMIT 1
    ),
    candidate_competitors AS MATERIALIZED (
      SELECT DISTINCT competitor_id FROM candidate_chs
    ),
    global_min AS MATERIALIZED (
      SELECT c2.competitor_id, MIN(c2.recorded_date) AS min_date
      FROM competitor_history_snapshots c2
      WHERE c2.competitor_id IN (SELECT competitor_id FROM candidate_competitors)
      GROUP BY c2.competitor_id
    ),
    ws_anchors AS MATERIALIZED (
      SELECT ws_adm.workspace_id, ws_adm.competitor_id, (MIN(ws_adm.adm_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (${buildCompetitorOwnershipRowsSql(sql, null)}) ws_adm
      GROUP BY ws_adm.workspace_id, ws_adm.competitor_id
    ),
    ${policyCteSql},
    protected_rows AS (
      SELECT DISTINCT wa.competitor_id, c_anchor.recorded_date
      FROM ws_anchors wa
      JOIN LATERAL (
        SELECT c3.recorded_date FROM competitor_history_snapshots c3
        WHERE c3.competitor_id = wa.competitor_id AND c3.recorded_date >= wa.anchor_date
        ORDER BY c3.recorded_date ASC LIMIT 1
      ) c_anchor ON TRUE
    ),
    doomed AS (
      SELECT c.id
      FROM candidate_chs c
      JOIN global_min gm ON gm.competitor_id = c.competitor_id
      JOIN comp_policy cp ON cp.competitor_id = c.competitor_id
      WHERE c.recorded_date > gm.min_date
        AND ${eligibilitySql}
        AND NOT EXISTS (
          SELECT 1 FROM protected_rows pr
          WHERE pr.competitor_id = c.competitor_id AND pr.recorded_date = c.recorded_date
        )
    )
    ${finalSql}
  `;
}
