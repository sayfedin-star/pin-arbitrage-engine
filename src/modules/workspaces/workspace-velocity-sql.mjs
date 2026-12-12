/**
 * Single Sub-5ms Workspace-Anchored Daily Velocity Contract
 * (`src/modules/workspaces/workspace-velocity-sql.mjs`)
 *
 * Layer-3 pure leaf inside `src/modules/workspaces/` (`< 240 LOC`, 0 SCCs).
 * Anchors workspace velocity across all studios strictly to the 6 active daily-tracked surfaces:
 *   1. Active SERP + Displaced Vault `keyword_serp_positions` (excluding `keyword_ignored_pins`,
 *      scoped to active `workspace_keywords` or active `keyword_folder_items`)
 *   2. Non-discarded `workspace_newborn_pins` (`COALESCE(stage, '') <> 'discarded'`)
 *   3. Active `campaign_tracked_pins` (`is_active = TRUE`)
 *   4. Personal Watchlist pins (`workspace_watchlist`), active `workspace_creator_tracked_pins`,
 *      and active non-paused `workspace_watchlist` `full_sweep` creator `competitor_board_pins`
 *   5. Active Promoted Ads (`keyword_serp_promoted_pins`, `is_active_latest = TRUE`, scoped to
 *      active `workspace_keywords` or active `keyword_folder_items`)
 *
 * Opt-in flags:
 * - `includeCampaignFullSweepCreators` (default `false`): STRICTLY for Creator-scoped views and
 *   `/pin/:id` — admits `competitor_board_pins` for campaign creators configured with
 *   `folder_competitor_items.tracking_mode = 'full_sweep'` (`is_active = TRUE`) without bleeding
 *   off-topic campaign creator boards into unscoped topic studios (Domains, Pulse, Keywords, Taxonomy).
 * - `includeCrawledGraphSeeds` (default `false`): admits crawled `campaign_pin_graph_seeds` on `/pin/:id`.
 * - `includePassiveDiscoveryFallback` (default `false`): Tier-2 passive-discovery fallback STRICTLY
 *   restricted to `/pin/:id` (`candidate_graph_nodes`, `competitor_seed_pins`, passive creator/SERP rows).
 */

import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import { parsePositiveWorkspaceId } from './settings-helpers.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from './seed-ownership-sql.mjs';
import {
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql,
  rawVelocitySql
} from './workspace-velocity-lateral-sql.mjs';

export {
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql,
  buildRepinHydrationJumpPredSql
};

/**
 * Emits a named CTE (`<anchorCteName>`) returning `(pin_id, anchor_ts, anchor_date)` for all
 * `pin_id`s in `pinIdsCteName` across all 6 active daily-tracked workspace surfaces.
 *
 * Planner options (result-neutral; output is always one row per admitted pin):
 * - `pinIdsAlreadyDistinct`: skips `DISTINCT` in `_tp` when the caller's pin CTE is already unique.
 * - `smallTargetSet`: for paged callers (`<= ~100` pins) drives per-pin `LATERAL` index probes
 *   (`idx_ksp_pin_id`, `workspace_newborn_pins` PK, `idx_ctp_pin_ws`, `idx_wctp_pin_ws`) from `_tp`.
 */
export function buildWorkspacePinAdmissionAnchorsCteSql(
  sql,
  {
    wid,
    pinIdsCteName = 'target_pins',
    pinIdColumn = 'pin_id',
    anchorCteName = 'ws_pin_anchors',
    includeWatchlistFullSweepCreators = true,
    includeCrawledGraphSeeds = false,
    includeCampaignFullSweepCreators = false,
    includePassiveDiscoveryFallback = false,
    pinIdsAlreadyDistinct = false,
    smallTargetSet = false
  } = {}
) {
  const safeWid = parsePositiveWorkspaceId(wid);
  const safePinCte = assertSafeTableAlias(pinIdsCteName);
  const safePinCol = assertSafeTableAlias(pinIdColumn);
  const safeAnchorCte = assertSafeTableAlias(anchorCteName);
  const pinCteRef = rawVelocitySql(sql, safePinCte);
  const pinColRef = rawVelocitySql(sql, safePinCol);
  const anchorCteRef = rawVelocitySql(sql, safeAnchorCte);

  if (safeWid === null) {
    return sql`
      ${anchorCteRef} AS (
        SELECT DISTINCT ${pinColRef} AS pin_id, NULL::timestamptz AS anchor_ts, NULL::date AS anchor_date
        FROM ${pinCteRef}
      )
    `;
  }

  // MIN(created_at) per competitor is exact: GREATEST(a, COALESCE(d, a)) is non-decreasing in `a`.
  const wlFullSweepCteSql = includeWatchlistFullSweepCreators
    ? sql`,
      _wl_fs AS MATERIALIZED (
        SELECT cp_va.id AS competitor_id, MIN(ww_cva.created_at) AS created_at
        FROM public.workspace_watchlist ww_cva
        JOIN competitor_profiles cp_va
          ON LOWER(cp_va.username) = LOWER(ww_cva.entity_key)
        WHERE ww_cva.workspace_id = ${safeWid}
          AND ww_cva.entity_type = 'creator'
          AND ww_cva.sweep_mode = 'full_sweep'
          AND ww_cva.is_paused = FALSE
        GROUP BY cp_va.id
      )`
    : rawVelocitySql(sql, '');

  const watchlistFullSweepBranchSql = includeWatchlistFullSweepCreators
    ? sql`
        UNION ALL
        SELECT
          cbp_va.pin_id,
          GREATEST(wl_cva.created_at, COALESCE(cbp_va.discovered_at, wl_cva.created_at)) AS anchor_ts
        FROM _tp tp_cva
        JOIN LATERAL (
          SELECT cbp_va.pin_id, cbp_va.competitor_id, cbp_va.discovered_at
          FROM competitor_board_pins cbp_va
          WHERE cbp_va.pin_id = tp_cva.pin_id
          OFFSET 0
        ) cbp_va ON TRUE
        JOIN _wl_fs wl_cva ON wl_cva.competitor_id = cbp_va.competitor_id
        WHERE EXISTS (SELECT 1 FROM _wl_fs)
      `
    : rawVelocitySql(sql, '');

  const campaignFullSweepBranchSql = includeCampaignFullSweepCreators
    ? sql`
        UNION ALL
        SELECT
          cbp_fci.pin_id,
          GREATEST(fs_fci.added_at, COALESCE(cbp_fci.discovered_at, fs_fci.added_at)) AS anchor_ts
        FROM _tp tp_fci
        JOIN LATERAL (
          SELECT cbp_fci.pin_id, cbp_fci.competitor_id, cbp_fci.discovered_at
          FROM competitor_board_pins cbp_fci
          WHERE cbp_fci.pin_id = tp_fci.pin_id
          OFFSET 0
        ) cbp_fci ON TRUE
        JOIN _fci_fs fs_fci ON fs_fci.competitor_id = cbp_fci.competitor_id
        WHERE EXISTS (SELECT 1 FROM _fci_fs)
      `
    : rawVelocitySql(sql, '');

  // MIN(added_at) per competitor is exact: GREATEST(a, COALESCE(d, a)) is non-decreasing in `a`.
  const fciFullSweepCteSql = includeCampaignFullSweepCreators
    ? sql`,
      _fci_fs AS MATERIALIZED (
        SELECT fci_va.competitor_id, MIN(fci_va.added_at) AS added_at
        FROM public.folder_competitor_items fci_va
        JOIN keyword_folders kf_fci
          ON kf_fci.id = fci_va.folder_id
         AND kf_fci.workspace_id = ${safeWid}
        WHERE fci_va.workspace_id = ${safeWid}
          AND fci_va.is_active = TRUE
          AND LOWER(COALESCE(fci_va.tracking_mode, '')) = 'full_sweep'
        GROUP BY fci_va.competitor_id
      )`
    : rawVelocitySql(sql, '');

  const tpDistinctSql = rawVelocitySql(sql, pinIdsAlreadyDistinct ? '' : 'DISTINCT ');
  const coreSurfacesSql = smallTargetSet
    ? sql`
        SELECT tp_k.pin_id, ksp_l.anchor_ts
        FROM _tp tp_k
        JOIN LATERAL (
          SELECT ksp_va.first_seen_at AS anchor_ts
          FROM public.keyword_serp_positions ksp_va
          WHERE ksp_va.pin_id = tp_k.pin_id
            AND ksp_va.workspace_id = ${safeWid}
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip_va
              WHERE kip_va.workspace_id = ${safeWid}
                AND kip_va.keyword_id = ksp_va.keyword_id
                AND kip_va.pin_id = ksp_va.pin_id
            )
            AND ksp_va.keyword_id IN (SELECT keyword_id FROM _active_kw)
        ) ksp_l ON TRUE
        WHERE EXISTS (SELECT 1 FROM _active_kw)
        UNION ALL
        SELECT tp_n.pin_id, wnp_l.anchor_ts
        FROM _tp tp_n
        JOIN LATERAL (
          SELECT wnp_va.first_seen_at AS anchor_ts
          FROM workspace_newborn_pins wnp_va
          WHERE wnp_va.workspace_id = ${safeWid}
            AND wnp_va.pin_id = tp_n.pin_id
            AND COALESCE(wnp_va.stage, '') <> 'discarded'
        ) wnp_l ON TRUE
        UNION ALL
        SELECT tp_c.pin_id, ct_l.anchor_ts
        FROM _tp tp_c
        JOIN LATERAL (
          SELECT ct_va.added_at AS anchor_ts
          FROM campaign_tracked_pins ct_va
          WHERE ct_va.pin_id = tp_c.pin_id
            AND ct_va.workspace_id = ${safeWid}
            AND ct_va.is_active = TRUE
        ) ct_l ON TRUE
        UNION ALL
        SELECT tp_ww.pin_id, ww_va.created_at AS anchor_ts
        FROM _tp tp_ww
        JOIN workspace_watchlist ww_va
          ON ww_va.workspace_id = ${safeWid}
         AND ww_va.entity_type = 'pin'
         AND LOWER(ww_va.entity_key) = LOWER(tp_ww.pin_id)
        UNION ALL
        SELECT tp_t.pin_id, wctp_l.anchor_ts
        FROM _tp tp_t
        JOIN LATERAL (
          SELECT wctp_va.enrolled_at AS anchor_ts
          FROM workspace_creator_tracked_pins wctp_va
          WHERE wctp_va.pin_id = tp_t.pin_id
            AND wctp_va.workspace_id = ${safeWid}
            AND wctp_va.is_active = TRUE
        ) wctp_l ON TRUE`
    : sql`
        SELECT ksp_va.pin_id, ksp_va.first_seen_at AS anchor_ts
        FROM public.keyword_serp_positions ksp_va
        WHERE ksp_va.workspace_id = ${safeWid}
          AND ksp_va.pin_id IN (SELECT pin_id FROM _tp)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_va
            WHERE kip_va.workspace_id = ${safeWid}
              AND kip_va.keyword_id = ksp_va.keyword_id
              AND kip_va.pin_id = ksp_va.pin_id
          )
          AND ksp_va.keyword_id IN (SELECT keyword_id FROM _active_kw)
        UNION ALL
        SELECT wnp_va.pin_id, wnp_va.first_seen_at AS anchor_ts
        FROM workspace_newborn_pins wnp_va
        WHERE wnp_va.workspace_id = ${safeWid}
          AND COALESCE(wnp_va.stage, '') <> 'discarded'
          AND wnp_va.pin_id IN (SELECT pin_id FROM _tp)
        UNION ALL
        SELECT ct_va.pin_id, ct_va.added_at AS anchor_ts
        FROM campaign_tracked_pins ct_va
        WHERE ct_va.workspace_id = ${safeWid}
          AND ct_va.is_active = TRUE
          AND ct_va.pin_id IN (SELECT pin_id FROM _tp)
        UNION ALL
        SELECT tp_ww.pin_id, ww_va.created_at AS anchor_ts
        FROM _tp tp_ww
        JOIN workspace_watchlist ww_va
          ON ww_va.workspace_id = ${safeWid}
         AND ww_va.entity_type = 'pin'
         AND LOWER(ww_va.entity_key) = LOWER(tp_ww.pin_id)
        UNION ALL
        SELECT wctp_va.pin_id, wctp_va.enrolled_at AS anchor_ts
        FROM workspace_creator_tracked_pins wctp_va
        WHERE wctp_va.workspace_id = ${safeWid}
          AND wctp_va.is_active = TRUE
          AND wctp_va.pin_id IN (SELECT pin_id FROM _tp)`;

  const crawledSeedBranchSql = (includeCrawledGraphSeeds || includePassiveDiscoveryFallback)
    ? sql`
        UNION ALL
        SELECT
          cpgs_va.seed_pin_id AS pin_id,
          GREATEST(cpgs_va.created_at, COALESCE(cpgs_va.last_crawled_at, cpgs_va.created_at)) AS anchor_ts
        FROM campaign_pin_graph_seeds cpgs_va
        WHERE cpgs_va.workspace_id = ${safeWid}
          AND cpgs_va.status = 'crawled'
          AND cpgs_va.seed_pin_id IN (SELECT pin_id FROM _tp)
      `
    : rawVelocitySql(sql, '');

  const passiveFallbackBranchSql = includePassiveDiscoveryFallback
    ? sql`
        UNION ALL
        SELECT csp_va.pin_id, csp_va.created_at AS anchor_ts
        FROM public.competitor_seed_pins csp_va
        WHERE csp_va.workspace_id = ${safeWid}
          AND csp_va.pin_id IN (SELECT pin_id FROM _tp)
        UNION ALL
        SELECT
          cgn_va.candidate_pin_id AS pin_id,
          COALESCE(cgn_va.extracted_at, NOW()) AS anchor_ts
        FROM candidate_graph_nodes cgn_va
        WHERE cgn_va.candidate_pin_id IN (SELECT pin_id FROM _tp)
          AND ${workspaceOwnsCrawledGraphSeedSql(sql, safeWid, 'cgn_va.seed_pin_id')}
        UNION ALL
        SELECT
          cbp_pas.pin_id,
          GREATEST(fci_pas.added_at, COALESCE(cbp_pas.discovered_at, fci_pas.added_at)) AS anchor_ts
        FROM competitor_board_pins cbp_pas
        JOIN folder_competitor_items fci_pas
          ON fci_pas.competitor_id = cbp_pas.competitor_id
         AND fci_pas.workspace_id = ${safeWid}
         AND fci_pas.is_active = TRUE
        WHERE cbp_pas.pin_id IN (SELECT pin_id FROM _tp)
        UNION ALL
        SELECT ksp_pas.pin_id, ksp_pas.first_seen_at AS anchor_ts
        FROM public.keyword_serp_positions ksp_pas
        WHERE ksp_pas.workspace_id = ${safeWid}
          AND ksp_pas.pin_id IN (SELECT pin_id FROM _tp)
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip_pas
            WHERE kip_pas.workspace_id = ${safeWid}
              AND kip_pas.keyword_id = ksp_pas.keyword_id
              AND kip_pas.pin_id = ksp_pas.pin_id
          )
          AND (
            EXISTS (
              SELECT 1 FROM workspace_keywords wk_pas
              WHERE wk_pas.workspace_id = ${safeWid}
                AND wk_pas.keyword_id = ksp_pas.keyword_id
            )
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_pas
              JOIN keyword_folders kf_pas ON kf_pas.id = kfi_pas.folder_id
              WHERE kfi_pas.keyword_id = ksp_pas.keyword_id
                AND kfi_pas.workspace_id = ${safeWid}
                AND kf_pas.workspace_id = ${safeWid}
            )
          )
      `
    : rawVelocitySql(sql, '');

  return sql`
    ${anchorCteRef} AS (
      WITH _tp AS MATERIALIZED (
        SELECT ${tpDistinctSql}${pinColRef} AS pin_id
        FROM ${pinCteRef}
        WHERE ${pinColRef} IS NOT NULL
      ),
      _active_kw AS MATERIALIZED (
        SELECT wk_va.keyword_id
        FROM workspace_keywords wk_va
        WHERE wk_va.workspace_id = ${safeWid}
          AND wk_va.is_active = TRUE
        UNION
        SELECT kfi_va.keyword_id
        FROM keyword_folder_items kfi_va
        JOIN keyword_folders kf_va ON kf_va.id = kfi_va.folder_id
        WHERE kfi_va.workspace_id = ${safeWid}
          AND kfi_va.is_active = TRUE
          AND kf_va.workspace_id = ${safeWid}
      )${wlFullSweepCteSql}${fciFullSweepCteSql}
      SELECT
        a.pin_id,
        MIN(a.anchor_ts) AS anchor_ts,
        (MIN(a.anchor_ts) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM (
        ${coreSurfacesSql}
        ${watchlistFullSweepBranchSql}
        UNION ALL
        SELECT kspp_va.pin_id, kspp_va.first_seen_at AS anchor_ts
        FROM keyword_serp_promoted_pins kspp_va
        WHERE kspp_va.workspace_id = ${safeWid}
          AND kspp_va.is_active_latest = TRUE
          AND kspp_va.pin_id IS NOT NULL
          AND kspp_va.pin_id IN (SELECT pin_id FROM _tp)
          AND kspp_va.keyword_id IN (SELECT keyword_id FROM _active_kw)
        ${campaignFullSweepBranchSql}
        ${crawledSeedBranchSql}
        ${passiveFallbackBranchSql}
      ) a
      GROUP BY a.pin_id
    )
  `;
}
