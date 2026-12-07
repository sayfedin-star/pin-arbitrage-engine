/**
 * src/modules/keywords/folders-read-sql.mjs
 *
 * Shared folder-level pin & domain summary CTE queries (`queryFoldersSummaryRows`)
 * extracted from `folders-read.mjs` to enforce `< 485 LOC` discipline and
 * exact domain-count parity across `/api/folders/:id`, `/api/domains?folder_id=`, and `/api/pulse/24h`.
 *
 * Parity rules:
 * - Excludes third-party repins (`COALESCE(ump.is_repin, FALSE) = FALSE`)
 * - Includes folder SERP + active `campaign_tracked_pins` + non-discarded `workspace_newborn_pins`
 *   + official catalog pins of folder creators with active unpaused `full_sweep` watchlist enrollment
 * - Counts external non-Pinterest domains + hydrated linkless `'uploaded by user'` (`clean_domain IS NULL AND is_linkless = TRUE AND is_hydrated = TRUE`)
 * - Excludes ONLY Pinterest internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`)
 */

import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';

export async function queryFoldersListWithCounts(sql, { projectId, wid }) {
  return await sql`
    WITH scoped_folders AS (
      SELECT id
      FROM keyword_folders
      WHERE project_id = ${projectId}
        AND workspace_id = ${wid}
    ),
    kw_counts AS (
      SELECT kfi.folder_id, COUNT(kfi.keyword_id)::int AS keyword_count
      FROM keyword_folder_items kfi
      JOIN scoped_folders sf ON sf.id = kfi.folder_id
      WHERE kfi.workspace_id = ${wid}
      GROUP BY kfi.folder_id
    ),
    creator_counts AS (
      SELECT fci.folder_id, COUNT(fci.competitor_id)::int AS creator_count
      FROM folder_competitor_items fci
      JOIN scoped_folders sf ON sf.id = fci.folder_id
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.workspace_id = ${wid}
        AND (
          cp.last_synced_at IS NULL
          OR (
            (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
            AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
          )
        )
      GROUP BY fci.folder_id
    ),
    pinned_counts AS (
      SELECT fpd.folder_id, COUNT(fpd.id)::int AS pinned_domain_count
      FROM folder_pinned_domains fpd
      JOIN scoped_folders sf ON sf.id = fpd.folder_id
      WHERE fpd.workspace_id = ${wid}
      GROUP BY fpd.folder_id
    ),
    folder_pins AS (
      SELECT
        kfi.folder_id, ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM keyword_folder_items kfi
      JOIN scoped_folders sf ON sf.id = kfi.folder_id
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.workspace_id = ${wid}
        AND COALESCE(ump.is_repin, FALSE) = FALSE
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT
        ctp.folder_id, ctp.pin_id, 'tracked' AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM campaign_tracked_pins ctp
      JOIN scoped_folders sf ON sf.id = ctp.folder_id
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE AND ctp.workspace_id = ${wid}
        AND COALESCE(ump.is_repin, FALSE) = FALSE
      UNION ALL
      SELECT
        wnp.folder_id, wnp.pin_id, 'tracked' AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM workspace_newborn_pins wnp
      JOIN scoped_folders sf ON sf.id = wnp.folder_id
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${wid} AND wnp.folder_id IS NOT NULL AND wnp.stage <> 'discarded'
        AND COALESCE(ump.is_repin, FALSE) = FALSE
      UNION ALL
      SELECT
        fci.folder_id, cbp.pin_id, 'catalog' AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM folder_competitor_items fci
      JOIN scoped_folders sf ON sf.id = fci.folder_id
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      JOIN workspace_watchlist ww_fs
        ON ww_fs.workspace_id = fci.workspace_id
       AND ww_fs.entity_type = 'creator'
       AND ww_fs.sweep_mode = 'full_sweep'
       AND ww_fs.is_paused = FALSE
       AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
      JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE fci.workspace_id = ${wid}
        AND COALESCE(ump.is_repin, FALSE) = FALSE
    ),
    dead_owned_creator_handles AS (
      SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
      FROM competitor_profiles cp
      WHERE cp.username IS NOT NULL AND BTRIM(cp.username) <> ''
        AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
        AND (
          LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) IN (SELECT creator_key FROM folder_pins WHERE creator_key <> '')
          OR cp.id IN (SELECT fci.competitor_id FROM folder_competitor_items fci WHERE fci.workspace_id = ${wid})
        )
        AND cp.last_synced_at IS NOT NULL
        AND (
          (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
          OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
        )
    ),
    pin_status AS (
      SELECT folder_id, pin_id,
        BOOL_OR(item_source = 'active') AS has_active,
        BOOL_OR(item_source = 'vault') AS has_vault,
        BOOL_OR(item_source = 'tracked') AS has_tracked
      FROM folder_pins
      WHERE item_source IN ('active', 'vault', 'tracked')
      GROUP BY folder_id, pin_id
    ),
    pin_counts AS (
      SELECT folder_id,
        COUNT(*)::int AS unique_pins_count,
        COUNT(*) FILTER (WHERE has_active)::int AS active_pins_count,
        COUNT(*) FILTER (WHERE NOT has_active AND has_vault)::int AS vault_pins_count,
        COUNT(*) FILTER (WHERE NOT has_active AND NOT has_vault AND has_tracked)::int AS tracked_only_pins_count
      FROM pin_status GROUP BY folder_id
    ),
    entity_counts AS (
      SELECT
        comb.folder_id,
        COUNT(DISTINCT comb.resolved_domain) FILTER (
          WHERE comb.resolved_domain IS NOT NULL
            AND comb.resolved_domain <> ''
            AND (
              comb.resolved_domain = 'uploaded by user'
              OR (
                POSITION('.' IN comb.resolved_domain) > 0
                AND NOT (REGEXP_REPLACE(LOWER(comb.resolved_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
              )
            )
        )::int AS domain_count,
        COUNT(DISTINCT comb.clean_username) FILTER (
          WHERE comb.clean_username IS NOT NULL AND comb.clean_username <> ''
            AND comb.clean_username NOT IN ('uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous')
            AND dch.clean_username IS NULL
        )::int AS discovered_creator_count
      FROM (
        SELECT folder_id, resolved_domain, creator_key AS clean_username FROM folder_pins
        UNION ALL
        SELECT fci.folder_id, NULL AS resolved_domain, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.workspace_id = ${wid} AND cp.username IS NOT NULL AND cp.username <> ''
      ) comb
      LEFT JOIN dead_owned_creator_handles dch ON dch.clean_username = comb.clean_username
      GROUP BY comb.folder_id
    ),
    combined_summary AS (
      SELECT
        COALESCE(pc.folder_id, ec.folder_id) AS folder_id,
        COALESCE(pc.unique_pins_count, 0)::int AS unique_pins_count,
        COALESCE(pc.active_pins_count, 0)::int AS active_pins_count,
        COALESCE(pc.vault_pins_count, 0)::int AS vault_pins_count,
        COALESCE(pc.tracked_only_pins_count, 0)::int AS tracked_only_pins_count,
        COALESCE(ec.domain_count, 0)::int AS domain_count,
        COALESCE(ec.discovered_creator_count, 0)::int AS discovered_creator_count
      FROM pin_counts pc
      FULL OUTER JOIN entity_counts ec ON ec.folder_id = pc.folder_id
    )
    SELECT
      f.id, f.name, f.description, f.color, f.icon, f.project_id, f.workspace_id,
      f.serp_top_n,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
      COALESCE(f.newborn_crawl_enabled, TRUE) AS newborn_crawl_enabled,
      f.newborn_cadence_days,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      f.newborn_last_hunted_at, f.newborn_next_hunt_at, f.auto_track_serp_creators,
      COALESCE(f.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
      f.pin_graph_rules, f.metadata, f.created_at, f.updated_at,
      COALESCE(kw.keyword_count, 0) AS keyword_count,
      COALESCE(cr.creator_count, 0) AS creator_count,
      COALESCE(pd.pinned_domain_count, 0) AS pinned_domain_count,
      COALESCE(cs.domain_count, 0) AS domain_count,
      COALESCE(cs.unique_pins_count, 0) AS pin_count,
      COALESCE(cs.unique_pins_count, 0) AS unique_pins_count,
      COALESCE(cs.unique_pins_count, 0) AS total_unique_pins,
      COALESCE(cs.active_pins_count, 0) AS active_pins_count,
      COALESCE(cs.vault_pins_count, 0) AS vault_pins_count,
      COALESCE(cs.tracked_only_pins_count, 0) AS tracked_only_pins_count,
      COALESCE(cs.discovered_creator_count, 0) AS discovered_creator_count,
      COALESCE((
        SELECT json_agg(json_build_object('id', tk.id, 'keyword', tk.keyword))
        FROM keyword_folder_items kfi
        JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        WHERE kfi.folder_id = f.id
          AND kfi.workspace_id = ${wid}
      ), '[]'::json) AS keywords_preview
    FROM keyword_folders f
    LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
    LEFT JOIN kw_counts kw ON kw.folder_id = f.id
    LEFT JOIN creator_counts cr ON cr.folder_id = f.id
    LEFT JOIN pinned_counts pd ON pd.folder_id = f.id
    LEFT JOIN combined_summary cs ON cs.folder_id = f.id
    WHERE f.project_id = ${projectId} AND f.workspace_id = ${wid}
    ORDER BY f.updated_at DESC, f.created_at DESC;
  `;
}

export async function querySingleFolderWithCounts(sql, { fid, wid }) {
  const [folder] = await sql`
    WITH kw_counts AS (
      SELECT folder_id, COUNT(keyword_id)::int AS keyword_count
      FROM keyword_folder_items WHERE folder_id = ${fid} AND workspace_id = ${wid} GROUP BY folder_id
    ),
    creator_counts AS (
      SELECT fci.folder_id, COUNT(fci.competitor_id)::int AS creator_count
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
        AND (
          cp.last_synced_at IS NULL
          OR (
            (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
            AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
          )
        )
      GROUP BY fci.folder_id
    ),
    pinned_counts AS (
      SELECT folder_id, COUNT(id)::int AS pinned_domain_count
      FROM folder_pinned_domains WHERE folder_id = ${fid} AND workspace_id = ${wid} GROUP BY folder_id
    ),
    folder_pins AS (
      SELECT
        kfi.folder_id, ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${wid}
        AND COALESCE(ump.is_repin, FALSE) = FALSE
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT
        ctp.folder_id, ctp.pin_id, 'tracked' AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        AND COALESCE(ump.is_repin, FALSE) = FALSE
      UNION ALL
      SELECT
        wnp.folder_id, wnp.pin_id, 'tracked' AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.folder_id = ${fid} AND wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
        AND COALESCE(ump.is_repin, FALSE) = FALSE
      UNION ALL
      SELECT
        fci.folder_id, cbp.pin_id, 'catalog' AS item_source,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      JOIN workspace_watchlist ww_fs
        ON ww_fs.workspace_id = fci.workspace_id
       AND ww_fs.entity_type = 'creator'
       AND ww_fs.sweep_mode = 'full_sweep'
       AND ww_fs.is_paused = FALSE
       AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
      JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
        AND COALESCE(ump.is_repin, FALSE) = FALSE
    ),
    dead_owned_creator_handles AS (
      SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
      FROM competitor_profiles cp
      WHERE cp.username IS NOT NULL AND BTRIM(cp.username) <> ''
        AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
        AND (
          LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) IN (SELECT creator_key FROM folder_pins WHERE creator_key <> '')
          OR cp.id IN (SELECT fci.competitor_id FROM folder_competitor_items fci WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid})
        )
        AND cp.last_synced_at IS NOT NULL
        AND (
          (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
          OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
        )
    ),
    pin_status AS (
      SELECT folder_id, pin_id,
        BOOL_OR(item_source = 'active') AS has_active,
        BOOL_OR(item_source = 'vault') AS has_vault,
        BOOL_OR(item_source = 'tracked') AS has_tracked
      FROM folder_pins
      WHERE item_source IN ('active', 'vault', 'tracked')
      GROUP BY folder_id, pin_id
    ),
    pin_counts AS (
      SELECT folder_id,
        COUNT(*)::int AS unique_pins_count,
        COUNT(*) FILTER (WHERE has_active)::int AS active_pins_count,
        COUNT(*) FILTER (WHERE NOT has_active AND has_vault)::int AS vault_pins_count,
        COUNT(*) FILTER (WHERE NOT has_active AND NOT has_vault AND has_tracked)::int AS tracked_only_pins_count
      FROM pin_status GROUP BY folder_id
    ),
    entity_counts AS (
      SELECT
        comb.folder_id,
        COUNT(DISTINCT comb.resolved_domain) FILTER (
          WHERE comb.resolved_domain IS NOT NULL
            AND comb.resolved_domain <> ''
            AND (
              comb.resolved_domain = 'uploaded by user'
              OR (
                POSITION('.' IN comb.resolved_domain) > 0
                AND NOT (REGEXP_REPLACE(LOWER(comb.resolved_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
              )
            )
        )::int AS domain_count,
        COUNT(DISTINCT comb.clean_username) FILTER (
          WHERE comb.clean_username IS NOT NULL AND comb.clean_username <> ''
            AND comb.clean_username NOT IN ('uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous')
            AND dch.clean_username IS NULL
        )::int AS discovered_creator_count
      FROM (
        SELECT folder_id, resolved_domain, creator_key AS clean_username FROM folder_pins
        UNION ALL
        SELECT fci.folder_id, NULL AS resolved_domain, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND cp.username IS NOT NULL AND cp.username <> ''
      ) comb
      LEFT JOIN dead_owned_creator_handles dch ON dch.clean_username = comb.clean_username
      GROUP BY comb.folder_id
    ),
    combined_summary AS (
      SELECT
        COALESCE(pc.folder_id, ec.folder_id) AS folder_id,
        COALESCE(pc.unique_pins_count, 0)::int AS unique_pins_count,
        COALESCE(pc.active_pins_count, 0)::int AS active_pins_count,
        COALESCE(pc.vault_pins_count, 0)::int AS vault_pins_count,
        COALESCE(pc.tracked_only_pins_count, 0)::int AS tracked_only_pins_count,
        COALESCE(ec.domain_count, 0)::int AS domain_count,
        COALESCE(ec.discovered_creator_count, 0)::int AS discovered_creator_count
      FROM pin_counts pc
      FULL OUTER JOIN entity_counts ec ON ec.folder_id = pc.folder_id
    ),
    inbox_counts AS (
      SELECT folder_id, COUNT(*)::int AS newborn_inbox_count
      FROM workspace_newborn_pins
      WHERE workspace_id = ${wid} AND folder_id = ${fid} AND stage = 'discovered'
      GROUP BY folder_id
    ),
    promoted_counts AS (
      SELECT kfi.folder_id, COUNT(*)::int AS promoted_ads_count
      FROM keyword_folder_items kfi
      JOIN keyword_serp_promoted_pins kspp
        ON kspp.workspace_id = kfi.workspace_id
       AND kspp.keyword_id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      GROUP BY kfi.folder_id
    )
    SELECT
      f.*,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      COALESCE(kw.keyword_count, 0) AS keyword_count,
      COALESCE(cr.creator_count, 0) AS creator_count,
      COALESCE(pd.pinned_domain_count, 0) AS pinned_domain_count,
      COALESCE(cs.domain_count, 0) AS domain_count,
      COALESCE(cs.unique_pins_count, 0) AS pin_count,
      COALESCE(cs.unique_pins_count, 0) AS unique_pins_count,
      COALESCE(cs.unique_pins_count, 0) AS total_unique_pins,
      COALESCE(cs.active_pins_count, 0) AS active_pins_count,
      COALESCE(cs.vault_pins_count, 0) AS vault_pins_count,
      COALESCE(cs.tracked_only_pins_count, 0) AS tracked_only_pins_count,
      COALESCE(cs.discovered_creator_count, 0) AS discovered_creator_count,
      COALESCE(ic.newborn_inbox_count, 0)::int AS newborn_inbox_count,
      COALESCE(pc_ads.promoted_ads_count, 0)::int AS promoted_ads_count
    FROM keyword_folders f
    LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
    LEFT JOIN kw_counts kw ON kw.folder_id = f.id
    LEFT JOIN creator_counts cr ON cr.folder_id = f.id
    LEFT JOIN pinned_counts pd ON pd.folder_id = f.id
    LEFT JOIN combined_summary cs ON cs.folder_id = f.id
    LEFT JOIN inbox_counts ic ON ic.folder_id = f.id
    LEFT JOIN promoted_counts pc_ads ON pc_ads.folder_id = f.id
    WHERE f.id = ${fid} AND f.workspace_id = ${wid}
    LIMIT 1;
  `;
  return folder || null;
}
