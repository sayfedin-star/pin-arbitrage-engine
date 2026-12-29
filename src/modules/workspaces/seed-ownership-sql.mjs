/**
 * Canonical Workspace Crawled Graph Seed Ownership SQL Helpers
 * (`src/modules/workspaces/seed-ownership-sql.mjs`)
 *
 * Layer-3 SQL module inside `src/modules/workspaces/` (imports ONLY Layer-1/Layer-3 peers
 * `../../lib/sql-guards.mjs`, `../../lib/sql-fragments.mjs`, `./settings-helpers.mjs`,
 * `./campaign-dismissals-sql.mjs`, and `./workspace-discovery-pins-sql.mjs`, 0 SCCs / 0 upward imports).
 * SSOT for 7-path multi-workspace crawled Related Pins graph ownership across:
 *   1. `keyword_serp_positions` (workspace-owned keywords/folders, excluding `keyword_ignored_pins`)
 *   2. `workspace_newborn_pins` (`stage <> 'discarded'`)
 *   3. `campaign_tracked_pins` (`is_active = TRUE`)
 *   4. `campaign_pin_graph_seeds` (`status = 'crawled'` or crawled `cluster_seeds`)
 *   5. `workspace_watchlist` (`entity_type = 'pin'`, `last_swept_at IS NOT NULL` or active `is_paused = FALSE` with crawled `cluster_seeds`)
 *   6. `workspace_creator_tracked_pins` (`is_active = TRUE` with crawled `cluster_seeds`)
 *   7. `competitor_board_pins` (active `full_sweep` `folder_competitor_items` or `workspace_watchlist` creator with crawled `cluster_seeds`)
 */

import { assertSafeSqlColumn, assertSafeTableAlias, makeRawSqlFragment as rawSqlRef } from '../../lib/sql-guards.mjs';
import { buildSqlOrFrag } from '../../lib/sql-fragments.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { buildCampaignNotDismissedPinSql } from './campaign-dismissals-sql.mjs';
import { buildScopedNewbornPinsUnionSql } from './workspace-discovery-pins-sql.mjs';

export function workspaceOwnsCrawledGraphSeedSql(sql, workspaceId, seedPinExpr = 'cgn.seed_pin_id') {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const col = assertSafeSqlColumn(seedPinExpr);
  return buildSqlOrFrag(sql, (t, raw) => {
    const c = raw(col);
    return t`(
      EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${c} AND (cpgs.status = 'crawled' OR cpgs.last_crawled_at IS NOT NULL))
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww_g WHERE ww_g.workspace_id = ${wid} AND ww_g.entity_type = 'pin' AND ww_g.entity_key = ${c} AND ww_g.last_swept_at IS NOT NULL)
      OR (
        EXISTS (SELECT 1 FROM cluster_seeds cs_g WHERE cs_g.pin_id = ${c} AND cs_g.last_crawled_at IS NOT NULL)
        AND (
          EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_g
            WHERE ksp_g.workspace_id = ${wid} AND ksp_g.pin_id = ${c}
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = ${wid} AND kip_g.keyword_id = ksp_g.keyword_id AND kip_g.pin_id = ksp_g.pin_id)
              AND (
                EXISTS (SELECT 1 FROM workspace_keywords wk_g WHERE wk_g.workspace_id = ${wid} AND wk_g.keyword_id = ksp_g.keyword_id)
                OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_g WHERE kfi_g.keyword_id = ksp_g.keyword_id AND kfi_g.workspace_id = ${wid})
              )
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_g WHERE wnp_g.workspace_id = ${wid} AND wnp_g.pin_id = ${c} AND wnp_g.stage <> 'discarded')
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_g WHERE ctp_g.workspace_id = ${wid} AND ctp_g.pin_id = ${c} AND ctp_g.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs_own WHERE cpgs_own.workspace_id = ${wid} AND cpgs_own.seed_pin_id = ${c} AND (cpgs_own.status = 'crawled' OR cpgs_own.last_crawled_at IS NOT NULL))
          OR EXISTS (SELECT 1 FROM workspace_watchlist ww_own WHERE ww_own.workspace_id = ${wid} AND ww_own.entity_type = 'pin' AND ww_own.entity_key = ${c} AND ww_own.is_paused = FALSE)
          OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_g WHERE wctp_g.workspace_id = ${wid} AND wctp_g.pin_id = ${c} AND wctp_g.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_wg JOIN competitor_profiles cp_wg ON cp_wg.id = cbp_wg.competitor_id JOIN workspace_watchlist ww_cg ON ww_cg.workspace_id = ${wid} AND ww_cg.entity_type = 'creator' AND ww_cg.sweep_mode = 'full_sweep' AND ww_cg.is_paused = FALSE AND ww_cg.entity_key = cp_wg.username WHERE cbp_wg.pin_id = ${c})
          OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_fg JOIN folder_competitor_items fci_fg ON fci_fg.competitor_id = cbp_fg.competitor_id AND fci_fg.workspace_id = ${wid} AND fci_fg.tracking_mode = 'full_sweep' AND fci_fg.is_active = TRUE WHERE cbp_fg.pin_id = ${c})
        )
      )
    )`;
  });
}

export function workspaceCrawledGraphCandidateLinksSql(sql, workspaceId, cleanPinId, { includeAnchorTs = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const ownsSeedSql = workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id');
  if (!includeAnchorTs) {
    return sql`
      SELECT 1
      FROM candidate_graph_nodes cgn
      WHERE cgn.candidate_pin_id = ${cleanPinId}
        AND ${ownsSeedSql}
    `;
  }
  return sql`
    SELECT GREATEST(
      COALESCE(cgn.extracted_at, NOW()),
      COALESCE((
        SELECT MIN(own_ts.seed_ts)
        FROM (
          SELECT GREATEST(cpgs_ts.created_at, COALESCE(cpgs_ts.last_crawled_at, cpgs_ts.created_at)) AS seed_ts
          FROM campaign_pin_graph_seeds cpgs_ts
          WHERE cpgs_ts.workspace_id = ${wid}
            AND cpgs_ts.seed_pin_id = cgn.seed_pin_id
            AND (cpgs_ts.status = 'crawled' OR cpgs_ts.last_crawled_at IS NOT NULL)
          UNION ALL
          SELECT GREATEST(ww_ts.created_at, COALESCE(ww_ts.last_swept_at, ww_ts.created_at)) AS seed_ts
          FROM workspace_watchlist ww_ts
          WHERE ww_ts.workspace_id = ${wid} AND ww_ts.entity_type = 'pin' AND ww_ts.entity_key = cgn.seed_pin_id
          UNION ALL
          SELECT ksp_ts.first_seen_at AS seed_ts
          FROM keyword_serp_positions ksp_ts
          WHERE ksp_ts.workspace_id = ${wid} AND ksp_ts.pin_id = cgn.seed_pin_id
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_ts WHERE kip_ts.workspace_id = ${wid} AND kip_ts.keyword_id = ksp_ts.keyword_id AND kip_ts.pin_id = ksp_ts.pin_id)
            AND (
              EXISTS (SELECT 1 FROM workspace_keywords wk_ts WHERE wk_ts.workspace_id = ${wid} AND wk_ts.keyword_id = ksp_ts.keyword_id)
              OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_ts WHERE kfi_ts.keyword_id = ksp_ts.keyword_id AND kfi_ts.workspace_id = ${wid})
            )
          UNION ALL
          SELECT wnp_ts.first_seen_at AS seed_ts
          FROM workspace_newborn_pins wnp_ts
          WHERE wnp_ts.workspace_id = ${wid} AND wnp_ts.pin_id = cgn.seed_pin_id AND wnp_ts.stage <> 'discarded'
          UNION ALL
          SELECT ctp_ts.added_at AS seed_ts
          FROM campaign_tracked_pins ctp_ts
          WHERE ctp_ts.workspace_id = ${wid} AND ctp_ts.pin_id = cgn.seed_pin_id AND ctp_ts.is_active = TRUE
          UNION ALL
          SELECT wctp_ts.enrolled_at AS seed_ts
          FROM workspace_creator_tracked_pins wctp_ts
          WHERE wctp_ts.workspace_id = ${wid} AND wctp_ts.pin_id = cgn.seed_pin_id AND wctp_ts.is_active = TRUE
          UNION ALL
          SELECT GREATEST(ww_cts.created_at, COALESCE(cbp_wts.discovered_at, ww_cts.created_at)) AS seed_ts
          FROM competitor_board_pins cbp_wts
          JOIN competitor_profiles cp_wts ON cp_wts.id = cbp_wts.competitor_id
          JOIN workspace_watchlist ww_cts
            ON ww_cts.workspace_id = ${wid} AND ww_cts.entity_type = 'creator' AND ww_cts.sweep_mode = 'full_sweep'
           AND ww_cts.is_paused = FALSE AND ww_cts.entity_key = cp_wts.username
          WHERE cbp_wts.pin_id = cgn.seed_pin_id
          UNION ALL
          SELECT GREATEST(fci_ts.added_at, COALESCE(cbp_fts.discovered_at, fci_ts.added_at)) AS seed_ts
          FROM competitor_board_pins cbp_fts
          JOIN folder_competitor_items fci_ts
            ON fci_ts.competitor_id = cbp_fts.competitor_id AND fci_ts.workspace_id = ${wid}
           AND fci_ts.tracking_mode = 'full_sweep' AND fci_ts.is_active = TRUE
          WHERE cbp_fts.pin_id = cgn.seed_pin_id
        ) own_ts
      ), COALESCE(cgn.extracted_at, NOW()))
    )
    FROM candidate_graph_nodes cgn
    WHERE cgn.candidate_pin_id = ${cleanPinId}
      AND ${ownsSeedSql}
  `;
}

export function workspaceCrawledGraphCandidatePinIdsSql(sql, workspaceId, cleanIds) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  return sql`
    SELECT DISTINCT cgn.candidate_pin_id
    FROM candidate_graph_nodes cgn
    WHERE cgn.candidate_pin_id = ANY(${cleanIds}::text[])
      AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn.seed_pin_id')}
  `;
}

export function otherWorkspaceCrawledGraphCandidateLinksSql(sql, excludeWorkspaceId, cleanPinId) {
  const wid = parsePositiveWorkspaceId(excludeWorkspaceId) || DEFAULT_WORKSPACE_ID;
  const lowerPinId = String(cleanPinId || '').trim().toLowerCase();
  return sql`
    SELECT cpgs.workspace_id FROM candidate_graph_nodes cgn
    JOIN campaign_pin_graph_seeds cpgs ON cpgs.seed_pin_id = cgn.seed_pin_id
    WHERE cgn.candidate_pin_id = ${cleanPinId} AND cpgs.workspace_id <> ${wid}
      AND (cpgs.status = 'crawled' OR cpgs.last_crawled_at IS NOT NULL)
    UNION
    SELECT ww_g.workspace_id FROM candidate_graph_nodes cgn_w
    JOIN workspace_watchlist ww_g ON ww_g.entity_key = cgn_w.seed_pin_id
    WHERE cgn_w.candidate_pin_id = ${cleanPinId} AND ww_g.workspace_id <> ${wid} AND ww_g.entity_type = 'pin' AND ww_g.last_swept_at IS NOT NULL
    UNION
    SELECT ww_cs.workspace_id FROM candidate_graph_nodes cgn_cs3
    JOIN cluster_seeds cs_3 ON cs_3.pin_id = cgn_cs3.seed_pin_id AND cs_3.last_crawled_at IS NOT NULL
    JOIN workspace_watchlist ww_cs ON ww_cs.entity_type = 'pin' AND ww_cs.entity_key = cgn_cs3.seed_pin_id
    WHERE cgn_cs3.candidate_pin_id = ${cleanPinId} AND ww_cs.workspace_id <> ${wid}
    UNION
    SELECT ksp_cs.workspace_id FROM candidate_graph_nodes cgn_cs4
    JOIN cluster_seeds cs_4 ON cs_4.pin_id = cgn_cs4.seed_pin_id AND cs_4.last_crawled_at IS NOT NULL
    JOIN keyword_serp_positions ksp_cs ON ksp_cs.pin_id = cgn_cs4.seed_pin_id
    WHERE cgn_cs4.candidate_pin_id = ${cleanPinId} AND ksp_cs.workspace_id <> ${wid}
    UNION
    SELECT wnp_cs.workspace_id FROM candidate_graph_nodes cgn_cs5
    JOIN cluster_seeds cs_5 ON cs_5.pin_id = cgn_cs5.seed_pin_id AND cs_5.last_crawled_at IS NOT NULL
    JOIN workspace_newborn_pins wnp_cs ON wnp_cs.pin_id = cgn_cs5.seed_pin_id
    WHERE cgn_cs5.candidate_pin_id = ${cleanPinId} AND wnp_cs.workspace_id <> ${wid}
    UNION
    SELECT ctp_cs.workspace_id FROM candidate_graph_nodes cgn_cs6
    JOIN cluster_seeds cs_6 ON cs_6.pin_id = cgn_cs6.seed_pin_id AND cs_6.last_crawled_at IS NOT NULL
    JOIN campaign_tracked_pins ctp_cs ON ctp_cs.pin_id = cgn_cs6.seed_pin_id
    WHERE cgn_cs6.candidate_pin_id = ${cleanPinId} AND ctp_cs.workspace_id <> ${wid}
    UNION
    SELECT wctp_cs.workspace_id FROM candidate_graph_nodes cgn_cs7
    JOIN cluster_seeds cs_7 ON cs_7.pin_id = cgn_cs7.seed_pin_id AND cs_7.last_crawled_at IS NOT NULL
    JOIN workspace_creator_tracked_pins wctp_cs ON wctp_cs.pin_id = cgn_cs7.seed_pin_id
    WHERE cgn_cs7.candidate_pin_id = ${cleanPinId} AND wctp_cs.workspace_id <> ${wid}
    UNION
    SELECT ww_ccs.workspace_id FROM candidate_graph_nodes cgn_cs8
    JOIN cluster_seeds cs_8 ON cs_8.pin_id = cgn_cs8.seed_pin_id AND cs_8.last_crawled_at IS NOT NULL
    JOIN competitor_board_pins cbp_wcs ON cbp_wcs.pin_id = cgn_cs8.seed_pin_id
    JOIN competitor_profiles cp_wcs ON cp_wcs.id = cbp_wcs.competitor_id
    JOIN workspace_watchlist ww_ccs ON ww_ccs.entity_type = 'creator' AND ww_ccs.entity_key = cp_wcs.username
    WHERE cgn_cs8.candidate_pin_id = ${cleanPinId} AND ww_ccs.workspace_id <> ${wid}
    UNION
    SELECT fci_cs.workspace_id FROM candidate_graph_nodes cgn_cs9
    JOIN cluster_seeds cs_9 ON cs_9.pin_id = cgn_cs9.seed_pin_id AND cs_9.last_crawled_at IS NOT NULL
    JOIN competitor_board_pins cbp_fcs ON cbp_fcs.pin_id = cgn_cs9.seed_pin_id
    JOIN folder_competitor_items fci_cs ON fci_cs.competitor_id = cbp_fcs.competitor_id
    WHERE cgn_cs9.candidate_pin_id = ${cleanPinId} AND fci_cs.workspace_id <> ${wid}
    UNION
    SELECT cpgs_s.workspace_id FROM candidate_graph_nodes cgn_s
    JOIN campaign_pin_graph_seeds cpgs_s ON cpgs_s.seed_pin_id = cgn_s.seed_pin_id
    WHERE cgn_s.seed_pin_id = ${cleanPinId} AND cpgs_s.workspace_id <> ${wid}
    UNION
    SELECT cs_own.workspace_id FROM cluster_seeds cs_self
    JOIN (
      SELECT cpgs_cs0.workspace_id, cpgs_cs0.seed_pin_id AS pin_id FROM campaign_pin_graph_seeds cpgs_cs0 WHERE cpgs_cs0.seed_pin_id = ${cleanPinId} AND cpgs_cs0.workspace_id <> ${wid}
      UNION ALL SELECT ww_cs0.workspace_id, ww_cs0.entity_key AS pin_id FROM workspace_watchlist ww_cs0 WHERE ww_cs0.entity_type = 'pin' AND ww_cs0.entity_key = ${lowerPinId} AND ww_cs0.workspace_id <> ${wid}
      UNION ALL SELECT ksp_cs0.workspace_id, ksp_cs0.pin_id FROM keyword_serp_positions ksp_cs0 WHERE ksp_cs0.pin_id = ${cleanPinId} AND ksp_cs0.workspace_id <> ${wid}
      UNION ALL SELECT wnp_cs0.workspace_id, wnp_cs0.pin_id FROM workspace_newborn_pins wnp_cs0 WHERE wnp_cs0.pin_id = ${cleanPinId} AND wnp_cs0.workspace_id <> ${wid}
      UNION ALL SELECT ctp_cs0.workspace_id, ctp_cs0.pin_id FROM campaign_tracked_pins ctp_cs0 WHERE ctp_cs0.pin_id = ${cleanPinId} AND ctp_cs0.workspace_id <> ${wid}
      UNION ALL SELECT wctp_cs0.workspace_id, wctp_cs0.pin_id FROM workspace_creator_tracked_pins wctp_cs0 WHERE wctp_cs0.pin_id = ${cleanPinId} AND wctp_cs0.workspace_id <> ${wid}
      UNION ALL SELECT ww_cw0.workspace_id, cbp_w0.pin_id FROM competitor_board_pins cbp_w0 JOIN competitor_profiles cp_w0 ON cp_w0.id = cbp_w0.competitor_id JOIN workspace_watchlist ww_cw0 ON ww_cw0.entity_type = 'creator' AND ww_cw0.entity_key = cp_w0.username WHERE cbp_w0.pin_id = ${cleanPinId} AND ww_cw0.workspace_id <> ${wid}
      UNION ALL SELECT fci_cf0.workspace_id, cbp_f0.pin_id FROM competitor_board_pins cbp_f0 JOIN folder_competitor_items fci_cf0 ON fci_cf0.competitor_id = cbp_f0.competitor_id WHERE cbp_f0.pin_id = ${cleanPinId} AND fci_cf0.workspace_id <> ${wid}
    ) cs_own ON cs_own.pin_id = cs_self.pin_id
    WHERE cs_self.pin_id = ${cleanPinId}
  `;
}

export function clusterSeedHasAnyOwnerSql(sql, csAlias = 'cs', pinCol = 'pin_id') {
  const a = assertSafeTableAlias(csAlias);
  const col = assertSafeSqlColumn(`${a}.${assertSafeTableAlias(pinCol)}`);
  const raw = `(EXISTS (SELECT 1 FROM campaign_pin_graph_seeds cpgs WHERE cpgs.seed_pin_id = ${col})
    OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ${col} AND ctp.is_active = TRUE)
    OR EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.pin_id = ${col}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ksp.workspace_id AND wk.keyword_id = ksp.keyword_id)
        OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ksp.workspace_id)))
    OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = ${col} AND wnp.stage <> 'discarded')
    OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.pin_id = ${col} AND wctp.is_active = TRUE)
    OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_w JOIN competitor_profiles cp_w ON cp_w.id = cbp_w.competitor_id JOIN workspace_watchlist ww_c ON ww_c.entity_type = 'creator' AND ww_c.sweep_mode = 'full_sweep' AND ww_c.is_paused = FALSE AND ww_c.entity_key = cp_w.username WHERE cbp_w.pin_id = ${col})
    OR EXISTS (SELECT 1 FROM competitor_board_pins cbp_f JOIN folder_competitor_items fci_f ON fci_f.competitor_id = cbp_f.competitor_id AND fci_f.tracking_mode = 'full_sweep' AND fci_f.is_active = TRUE WHERE cbp_f.pin_id = ${col})
    OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'pin' AND ww.entity_key = ${col} AND ww.last_swept_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM workspace_watchlist ww_a WHERE ww_a.entity_type = 'pin' AND ww_a.entity_key = ${col} AND (ww_a.is_paused = FALSE OR ww_a.last_swept_at IS NOT NULL)))`;
  return rawSqlRef(sql, raw);
}

/**
 * Emits a SQL CTE unifying explicit manual `campaign_pin_graph_seeds` rows with automatic
 * crawled `cluster_seeds` rows linked to pins in `foldersCteName`, using pure numeric
 * `10..30`-digit Snowflake `pin_id`s and auto-upgrading manual status to `'crawled'` when `cluster_seeds.last_crawled_at` exists.
 * Columns: `(folder_id, seed_pin_id, is_manual, seed_origin, source_type, status, last_crawled_at, created_at)`.
 */
export function buildCampaignUnifiedSeedsCteSql(
  sql,
  workspaceId,
  { foldersCteName = 'scoped_folders', cteName = 'campaign_unified_seeds' } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const safeFoldersCte = assertSafeTableAlias(foldersCteName);
  const fCteRef = rawSqlRef(sql, safeFoldersCte);
  const outCteRef = rawSqlRef(sql, assertSafeTableAlias(cteName));
  const serpNotDismissedSql = buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderIdExpr: 'kfi.folder_id', pinIdExpr: 'ksp.pin_id' });
  const trackedNotDismissedSql = buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderIdExpr: 'ct.folder_id', pinIdExpr: 'ct.pin_id' });
  const scopedNewbornSql = buildScopedNewbornPinsUnionSql(sql, { wid, scopedFoldersCte: safeFoldersCte });

  return sql`
    ${outCteRef} AS (
      WITH _crawled_cs AS MATERIALIZED (
        SELECT
          cs.pin_id AS norm_pin_id,
          cs.last_crawled_at,
          cs.created_at
        FROM cluster_seeds cs
        WHERE cs.last_crawled_at IS NOT NULL
      ),
      _auto_seeds AS (
        SELECT
          linked.folder_id,
          ccs.norm_pin_id AS seed_pin_id,
          FALSE AS is_manual,
          'automatic'::text AS seed_origin,
          'auto'::text AS source_type,
          'crawled'::text AS status,
          ccs.last_crawled_at,
          ccs.created_at
        FROM _crawled_cs ccs
        JOIN (
          SELECT kfi.folder_id, ksp.pin_id
          FROM keyword_folder_items kfi
          JOIN ${fCteRef} sf ON sf.id = kfi.folder_id
          JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
          WHERE kfi.workspace_id = ${wid}
            AND ksp.is_displaced IN (FALSE, TRUE)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
            AND (ksp.is_displaced = FALSE OR ${serpNotDismissedSql})
          UNION
          SELECT ct.folder_id, ct.pin_id
          FROM campaign_tracked_pins ct
          JOIN ${fCteRef} sf ON sf.id = ct.folder_id
          WHERE ct.workspace_id = ${wid}
            AND ct.is_active = TRUE
            AND ${trackedNotDismissedSql}
          UNION
          SELECT nb.folder_id, nb.pin_id
          FROM (${scopedNewbornSql}) nb
        ) linked ON linked.pin_id = ccs.norm_pin_id
      ),
      _manual_seeds AS (
        SELECT
          s.folder_id,
          s.seed_pin_id,
          TRUE AS is_manual,
          'manual'::text AS seed_origin,
          s.source_type,
          CASE WHEN s.status = 'crawled' OR (s.status = 'queued' AND s.last_crawled_at IS NULL AND a.last_crawled_at IS NOT NULL) THEN 'crawled' ELSE s.status END AS status,
          COALESCE(GREATEST(s.last_crawled_at, ccs.last_crawled_at, a.last_crawled_at), s.last_crawled_at, ccs.last_crawled_at, a.last_crawled_at) AS last_crawled_at,
          s.created_at
        FROM campaign_pin_graph_seeds s
        JOIN ${fCteRef} sf ON sf.id = s.folder_id
        LEFT JOIN _auto_seeds a ON a.folder_id = s.folder_id AND a.seed_pin_id = s.seed_pin_id
        LEFT JOIN _crawled_cs ccs ON ccs.norm_pin_id = s.seed_pin_id AND (s.status = 'crawled' OR s.last_crawled_at IS NOT NULL)
        WHERE s.workspace_id = ${wid}
      )
      SELECT DISTINCT ON (u.folder_id, u.seed_pin_id)
        u.folder_id, u.seed_pin_id, u.is_manual, u.seed_origin, u.source_type, u.status, u.last_crawled_at, u.created_at
      FROM (SELECT * FROM _manual_seeds UNION ALL SELECT * FROM _auto_seeds) u
      WHERE u.seed_pin_id <> ''
      ORDER BY u.folder_id, u.seed_pin_id, u.is_manual DESC, u.last_crawled_at DESC NULLS LAST, u.created_at DESC NULLS LAST
    )
  `;
}

/**
 * Emits a SQL CTE `(folder_id, pin_graph_seeds_count)` computing the exact deduplicated count
 * matching `buildCampaignUnifiedSeedsCteSql` 1:1.
 *
 * When `folderPinsCteName` is provided, emits a lean 3-branch `COUNT(DISTINCT seed_pin_id)`
 * union reusing `folderPinsCteName` (`WHERE fp.has_non_related = TRUE`) joined directly to
 * `cluster_seeds` (`last_crawled_at IS NOT NULL`), avoiding a second `keyword_serp_positions`
 * scan and avoiding `_crawled_cs AS MATERIALIZED` overhead. Optional `cpgsWhereSql` (alias `s`)
 * and `ctpWhereSql` (alias `ct`) let callers add folder predicates to hit `(workspace_id, folder_id)`
 * indexes directly while `workspace_id = ${wid}` is always unconditionally enforced fail-closed.
 */
export function buildCampaignUnifiedSeedCountsCteSql(
  sql,
  workspaceId,
  {
    foldersCteName = 'scoped_folders',
    cteName = 'pin_graph_seed_counts',
    folderPinsCteName = null,
    cpgsWhereSql = null,
    ctpWhereSql = null
  } = {}
) {
  const outCte = assertSafeTableAlias(cteName);

  if (folderPinsCteName !== null && folderPinsCteName !== undefined) {
    const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
    const fCteRef = rawSqlRef(sql, assertSafeTableAlias(foldersCteName));
    const fpCteRef = rawSqlRef(sql, assertSafeTableAlias(folderPinsCteName));
    const effCpgsWhereSql = cpgsWhereSql ? sql`s.workspace_id = ${wid} AND (${cpgsWhereSql})` : sql`s.workspace_id = ${wid}`;
    const effCtpWhereSql = ctpWhereSql ? sql`ct.workspace_id = ${wid} AND (${ctpWhereSql})` : sql`ct.workspace_id = ${wid}`;
    const ctNotDismissedSql = buildCampaignNotDismissedPinSql(sql, { workspaceId: wid, folderIdExpr: 'ct.folder_id', pinIdExpr: 'ct.pin_id' });

    return sql`
      ${rawSqlRef(sql, outCte)} AS (
        SELECT u.folder_id, COUNT(DISTINCT u.seed_pin_id)::int AS pin_graph_seeds_count
        FROM (
          SELECT s.folder_id, s.seed_pin_id
          FROM campaign_pin_graph_seeds s
          JOIN ${fCteRef} sf ON sf.id = s.folder_id
          WHERE ${effCpgsWhereSql}
            AND s.seed_pin_id <> ''
          UNION ALL
          SELECT fp.folder_id, fp.pin_id AS seed_pin_id
          FROM ${fpCteRef} fp
          JOIN cluster_seeds cs ON cs.pin_id = fp.pin_id AND cs.last_crawled_at IS NOT NULL
          WHERE fp.has_non_related = TRUE
            AND fp.pin_id <> ''
          UNION ALL
          SELECT ct.folder_id, ct.pin_id AS seed_pin_id
          FROM campaign_tracked_pins ct
          JOIN ${fCteRef} sf ON sf.id = ct.folder_id
          JOIN cluster_seeds cs ON cs.pin_id = ct.pin_id AND cs.last_crawled_at IS NOT NULL
          WHERE ${effCtpWhereSql}
            AND ct.is_active = TRUE
            AND ${ctNotDismissedSql}
            AND ct.pin_id <> ''
        ) u
        GROUP BY u.folder_id
      )
    `;
  }

  const rawEntriesCte = `${outCte}_entries`;
  const entriesSql = buildCampaignUnifiedSeedsCteSql(sql, workspaceId, {
    foldersCteName,
    cteName: rawEntriesCte
  });

  return sql`
    ${entriesSql},
    ${rawSqlRef(sql, outCte)} AS (
      SELECT folder_id, COUNT(*)::int AS pin_graph_seeds_count
      FROM ${rawSqlRef(sql, rawEntriesCte)}
      GROUP BY folder_id
    )
  `;
}
