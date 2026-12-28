/**
 * scripts/lib/cluster-intel-ownership-sql.mjs
 *
 * Canonical 8-Surface Tenant-Safe Seed Ownership LATERAL SQL Builder (`<= 120 NL`, 0 SCCs).
 * Shared SSOT for `fetchDueOwnedClusterSeeds`, `fetchRecentlyCrawledOwnedSeeds`, and
 * `fetchOwnedSeedsNeedingEnrichment` in `scripts/lib/cluster-intel-campaign.mjs`.
 *
 * Strictly enforces per-branch workspace predicates when `filterWid` is supplied (ZERO bare
 * `COALESCE($filterWid, ...)` short-circuits) so foreign-workspace and orphaned `cluster_seeds`
 * rows are always excluded fail-closed by `INNER JOIN LATERAL (...) owner_ws ON TRUE`.
 */

import {
  activeCampaignFolderFilterSql,
  assertSafeSqlColumn,
  makeRawSqlFragment as rawSqlRef
} from '../../src/lib/sql-guards.mjs';

/**
 * Emits `INNER JOIN LATERAL (...) owner_ws ON TRUE` resolving the canonical owning `workspace_id`
 * across all 8 workspace ownership surfaces:
 *   1. `campaign_pin_graph_seeds` (`due`: `'crawled'` + active folder; `recent`/`enrich`: `IN ('queued', 'crawled')`)
 *   2. `workspace_watchlist` (`entity_type = 'pin'`)
 *   3. `campaign_tracked_pins` (`is_active = TRUE`, plus active folder in `due` mode)
 *   4. `keyword_serp_positions` (excluding `keyword_ignored_pins`, owned via `wk` or `kfi`)
 *   5. `workspace_newborn_pins` (`stage <> 'discarded'`)
 *   6. `workspace_creator_tracked_pins` (`is_active = TRUE`)
 *   7. `competitor_board_pins` + `folder_competitor_items` (`full_sweep`, `is_active = TRUE`, plus active folder in `due` mode)
 *   8. `competitor_board_pins` + `competitor_profiles` + `workspace_watchlist` (`creator`, `full_sweep`, `is_paused = FALSE`)
 *
 * Emits 0 extra bind parameters when `filterWid === null` so `WHERE` parameter positions stay clean.
 */
export function buildSeedOwnerWorkspaceLateralSql(
  dbSql,
  { pinColExpr = 'cs.pin_id', filterWid = null, mode = 'recent' } = {}
) {
  const pinRef = rawSqlRef(dbSql, assertSafeSqlColumn(pinColExpr));
  const wid = Number.isInteger(Number(filterWid)) && Number(filterWid) > 0 ? Number(filterWid) : null;
  const isDueMode = mode === 'due';
  const wsEq = (alias) => (wid !== null ? dbSql`AND ${rawSqlRef(dbSql, assertSafeSqlColumn(`${alias}.workspace_id`))} = ${wid}::int` : dbSql``);

  const cpgsBranchSql = isDueMode
    ? dbSql`
        SELECT cpgs.workspace_id, 1 AS pri, cpgs.created_at
        FROM campaign_pin_graph_seeds cpgs
        JOIN keyword_folders kf ON kf.id = cpgs.folder_id AND kf.workspace_id = cpgs.workspace_id
        WHERE cpgs.seed_pin_id = ${pinRef} AND cpgs.status = 'crawled' AND ${activeCampaignFolderFilterSql(dbSql, 'kf')} ${wsEq('cpgs')}`
    : dbSql`
        SELECT cpgs.workspace_id, 1 AS pri, cpgs.created_at
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.seed_pin_id = ${pinRef} AND cpgs.status IN ('queued', 'crawled') ${wsEq('cpgs')}`;

  const wwPinBranchSql = isDueMode
    ? dbSql`
        SELECT ww.workspace_id, 2 AS pri, ww.created_at FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' AND ww.entity_key = ${pinRef} AND ww.last_swept_at IS NOT NULL AND ww.is_paused = FALSE ${wsEq('ww')}`
    : dbSql`
        SELECT ww.workspace_id, 2 AS pri, ww.created_at FROM workspace_watchlist ww
        WHERE ww.entity_type = 'pin' AND ww.entity_key = ${pinRef} AND (ww.is_paused = FALSE OR ww.last_swept_at IS NOT NULL) ${wsEq('ww')}`;

  const ctpBranchSql = isDueMode
    ? dbSql`
        SELECT ctp.workspace_id, 3 AS pri, ctp.added_at AS created_at
        FROM campaign_tracked_pins ctp
        JOIN keyword_folders kf_ctp ON kf_ctp.id = ctp.folder_id AND kf_ctp.workspace_id = ctp.workspace_id
        WHERE ctp.pin_id = ${pinRef} AND ctp.is_active = TRUE AND ${activeCampaignFolderFilterSql(dbSql, 'kf_ctp')} ${wsEq('ctp')}`
    : dbSql`
        SELECT ctp.workspace_id, 3 AS pri, ctp.added_at AS created_at
        FROM campaign_tracked_pins ctp
        WHERE ctp.pin_id = ${pinRef} AND ctp.is_active = TRUE ${wsEq('ctp')}`;

  const fciBranchSql = isDueMode
    ? dbSql`
        SELECT fci.workspace_id, 7 AS pri, fci.added_at AS created_at FROM competitor_board_pins cbp_f
        JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id AND fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE
        JOIN keyword_folders kf_fci ON kf_fci.id = fci.folder_id AND kf_fci.workspace_id = fci.workspace_id
        WHERE cbp_f.pin_id = ${pinRef} AND ${activeCampaignFolderFilterSql(dbSql, 'kf_fci')} ${wsEq('fci')}`
    : dbSql`
        SELECT fci.workspace_id, 7 AS pri, fci.added_at AS created_at FROM competitor_board_pins cbp_f
        JOIN folder_competitor_items fci ON fci.competitor_id = cbp_f.competitor_id AND fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE
        WHERE cbp_f.pin_id = ${pinRef} ${wsEq('fci')}`;

  return dbSql`
    INNER JOIN LATERAL (
      SELECT workspace_id
      FROM (
        ${cpgsBranchSql}
        UNION ALL
        ${wwPinBranchSql}
        UNION ALL
        ${ctpBranchSql}
        UNION ALL
        SELECT ksp.workspace_id, 4 AS pri, ksp.first_seen_at AS created_at
        FROM keyword_serp_positions ksp
        WHERE ksp.pin_id = ${pinRef} ${wsEq('ksp')}
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id))
        UNION ALL
        SELECT wnp.workspace_id, 5 AS pri, wnp.first_seen_at AS created_at
        FROM workspace_newborn_pins wnp
        WHERE wnp.pin_id = ${pinRef} AND wnp.stage <> 'discarded' ${wsEq('wnp')}
        UNION ALL
        SELECT wctp.workspace_id, 6 AS pri, wctp.enrolled_at AS created_at
        FROM workspace_creator_tracked_pins wctp
        WHERE wctp.pin_id = ${pinRef} AND wctp.is_active = TRUE ${wsEq('wctp')}
        UNION ALL
        ${fciBranchSql}
        UNION ALL
        SELECT ww_c.workspace_id, 8 AS pri, ww_c.created_at FROM competitor_board_pins cbp_w
        JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id
        JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep' AND ww_c.is_paused = FALSE AND ww_c.entity_key = cp_w.username
        WHERE cbp_w.pin_id = ${pinRef} ${wsEq('ww_c')}
      ) ws_links
      ORDER BY pri ASC, created_at ASC, workspace_id ASC
      LIMIT 1
    ) owner_ws ON TRUE
  `;
}
