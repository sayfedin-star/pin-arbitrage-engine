/**
 * src/modules/keywords/folders-read-sql.mjs
 *
 * Shared folder-level pin & domain summary CTE core (`queryFoldersSummaryCore`)
 * backing both `queryFoldersListWithCounts` and `querySingleFolderWithCounts` with
 * exact domain-count parity across `/api/folders/:id`, `/api/domains?folder_id=`, and `/api/pulse/24h`.
 */

import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { buildNewbornRunProvenanceExistsSql } from '../newborn/provenance-sql-helpers.mjs';

async function queryFoldersSummaryCore(sql, { wid, projectId = null, fid = null }) {
  const isSingle = fid !== null && fid !== undefined;
  const scopedWhereSql = isSingle
    ? sql`id = ${fid} AND workspace_id = ${wid}`
    : sql`project_id = ${projectId} AND workspace_id = ${wid}`;

  const inboxProvSql = buildNewbornRunProvenanceExistsSql(sql, wid, {
    lowerKeywordSql: sql`LOWER(BTRIM(tk.keyword))`,
    keywordIdSql: sql`kfi.keyword_id`,
    useRunAliases: false
  });
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const notDismissedForFolderSql = sql`
    NOT COALESCE(
      wnp.metadata IS NOT NULL
      AND pg_column_size(wnp.metadata) > 16
      AND wnp.metadata ? 'dismissed_folder_ids'
      AND jsonb_typeof(wnp.metadata) = 'object'
      AND jsonb_typeof(wnp.metadata->'dismissed_folder_ids') = 'array'
      AND (
        (wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(sf.id)
        OR (wnp.metadata->'dismissed_folder_ids') @> jsonb_build_array(sf.id::text)
      ),
      FALSE
    )
  `;

  const selectHeadSql = isSingle
    ? sql`f.*,
      ws.extraction_targets AS ws_extraction_targets,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days`
    : sql`f.id, f.name, f.description, f.color, f.icon, f.project_id, f.workspace_id, f.serp_top_n,
      ws.extraction_targets AS ws_extraction_targets,
      COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(f.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
      COALESCE(f.newborn_crawl_enabled, TRUE) AS newborn_crawl_enabled, f.newborn_cadence_days,
      COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      f.newborn_last_hunted_at, f.newborn_next_hunt_at, f.auto_track_serp_creators,
      COALESCE(f.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
      f.pin_graph_rules, f.metadata, f.created_at, f.updated_at`;

  const selectTailSql = isSingle
    ? sql`COALESCE(ic.newborn_inbox_count, 0)::int AS newborn_inbox_count,
      COALESCE(pc_ads.promoted_ads_count, 0)::int AS promoted_ads_count,
      COALESCE(pgsc.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count`
    : sql`COALESCE(ic.newborn_inbox_count, 0)::int AS newborn_inbox_count,
      COALESCE(pc_ads.promoted_ads_count, 0)::int AS promoted_ads_count,
      COALESCE(pgsc.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count,
      COALESCE((
        SELECT json_agg(json_build_object('id', tk.id, 'keyword', tk.keyword))
        FROM keyword_folder_items kfi JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        WHERE kfi.folder_id = f.id AND kfi.workspace_id = ${wid}
      ), '[]'::json) AS keywords_preview`;

  const outerClauseSql = isSingle
    ? sql`WHERE f.id = ${fid} AND f.workspace_id = ${wid} LIMIT 1`
    : sql`WHERE f.project_id = ${projectId} AND f.workspace_id = ${wid} ORDER BY f.updated_at DESC, f.created_at DESC`;

  return await sql`
    WITH scoped_folders AS (
      SELECT id FROM keyword_folders WHERE ${scopedWhereSql}
    ),
    kw_counts AS (
      SELECT kfi.folder_id, COUNT(kfi.keyword_id)::int AS keyword_count
      FROM keyword_folder_items kfi JOIN scoped_folders sf ON sf.id = kfi.folder_id
      WHERE ${isSingle ? sql`kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}` : sql`kfi.workspace_id = ${wid}`}
      GROUP BY kfi.folder_id
    ),
    creator_counts AS (
      SELECT fci.folder_id, COUNT(fci.competitor_id)::int AS creator_count
      FROM folder_competitor_items fci
      JOIN scoped_folders sf ON sf.id = fci.folder_id
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE ${isSingle ? sql`fci.folder_id = ${fid} AND fci.workspace_id = ${wid}` : sql`fci.workspace_id = ${wid}`}
        AND fci.is_active = TRUE
        AND (cp.last_synced_at IS NULL OR COALESCE(cp.activity_status, '') = 'removed_404' OR ((COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0) AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)))
      GROUP BY fci.folder_id
    ),
    pinned_counts AS (
      SELECT fpd.folder_id, COUNT(fpd.id)::int AS pinned_domain_count
      FROM folder_pinned_domains fpd JOIN scoped_folders sf ON sf.id = fpd.folder_id
      WHERE ${isSingle ? sql`fpd.folder_id = ${fid} AND fpd.workspace_id = ${wid}` : sql`fpd.workspace_id = ${wid}`}
      GROUP BY fpd.folder_id
    ),
    -- Single-pass pin-source scan reused across pin/entity counts, newborn inbox counts, and auto pin-graph seed counts
    folder_pin_sources AS (
      SELECT kfi.folder_id, ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source,
        FALSE AS is_inbox,
        TRUE AS is_seed_eligible
      FROM keyword_folder_items kfi
      JOIN scoped_folders sf ON sf.id = kfi.folder_id
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      WHERE ${isSingle ? sql`kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}` : sql`kfi.workspace_id = ${wid}`}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT ctp.folder_id, ctp.pin_id, 'tracked' AS item_source, FALSE AS is_inbox, TRUE AS is_seed_eligible
      FROM campaign_tracked_pins ctp JOIN scoped_folders sf ON sf.id = ctp.folder_id
      WHERE ${isSingle ? sql`ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid}` : sql`ctp.workspace_id = ${wid}`}
        AND ctp.is_active = TRUE
      UNION ALL
      SELECT kfi.folder_id, wnp.pin_id, 'tracked' AS item_source,
        (wnp.stage = 'discovered') AS is_inbox,
        (
          (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi.keyword_id)
          OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(BTRIM(tk.keyword)))
          OR (pg_column_size(wnp.metadata) > 16 AND wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(BTRIM(tk.keyword)))
        ) AS is_seed_eligible
      FROM workspace_newborn_pins wnp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = wnp.workspace_id
      JOIN scoped_folders sf ON sf.id = kfi.folder_id
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE wnp.workspace_id = ${wid}
        AND wnp.folder_id IS NULL
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND ${isSingle ? sql`kfi.folder_id = ${fid} AND ` : sql``}${notDismissedForFolderSql}
        AND (
          (wnp.source_keyword_id IS NOT NULL AND wnp.source_keyword_id = kfi.keyword_id)
          OR (wnp.seed_query IS NOT NULL AND LOWER(BTRIM(wnp.seed_query)) = LOWER(BTRIM(tk.keyword)))
          OR (pg_column_size(wnp.metadata) > 16 AND wnp.metadata ? 'root_seed_query' AND LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) = LOWER(BTRIM(tk.keyword)))
          OR ${inboxProvSql}
        )
      UNION ALL
      SELECT wnp.folder_id, wnp.pin_id, 'tracked' AS item_source,
        (wnp.stage = 'discovered') AS is_inbox,
        TRUE AS is_seed_eligible
      FROM workspace_newborn_pins wnp JOIN scoped_folders sf ON sf.id = wnp.folder_id
      WHERE ${isSingle ? sql`wnp.folder_id = ${fid} AND wnp.workspace_id = ${wid}` : sql`wnp.workspace_id = ${wid} AND wnp.folder_id IS NOT NULL`}
        AND COALESCE(wnp.stage, '') <> 'discarded'
        AND ${notDismissedForFolderSql}
    ),
    dedup_folder_pins AS (
      SELECT
        fps.folder_id,
        fps.pin_id,
        BOOL_OR(fps.item_source = 'active') AS has_active,
        BOOL_OR(fps.item_source = 'vault') AS has_vault,
        BOOL_OR(fps.item_source = 'tracked') AS has_tracked,
        BOOL_OR(fps.is_inbox) AS is_inbox,
        BOOL_OR(fps.is_seed_eligible) AS is_seed_eligible
      FROM folder_pin_sources fps
      GROUP BY fps.folder_id, fps.pin_id
    ),
    folder_pins AS MATERIALIZED (
      SELECT
        dfp.folder_id,
        dfp.pin_id,
        dfp.has_active AS raw_has_active,
        dfp.has_vault AS raw_has_vault,
        CASE
          WHEN NOT dfp.has_active THEN FALSE
          WHEN pg_column_size(ump.metadata) > 1024 AND (
            ump.daily_save_velocity IS NOT NULL
            OR ump.daily_repin_velocity IS NOT NULL
            OR ump.delta_saves_24h IS NOT NULL
            OR ump.delta_repins_24h IS NOT NULL
            OR ump.gains_5d IS NOT NULL
            OR ump.gains_7d IS NOT NULL
            OR ump.gains_10d IS NOT NULL
            OR ump.gains_15d IS NOT NULL
          ) THEN TRUE
          ELSE (${livePinSql})
        END AS has_active,
        dfp.has_tracked,
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS resolved_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS creator_key
      FROM dedup_folder_pins dfp
      JOIN universal_master_pins ump ON ump.pin_id = dfp.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
    ),
    dead_owned_creator_handles AS (
      SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
      FROM competitor_profiles cp
      WHERE cp.username IS NOT NULL AND BTRIM(cp.username) <> ''
        AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
        AND COALESCE(cp.activity_status, 'active') <> 'removed_404'
        AND (
          LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) IN (SELECT creator_key FROM folder_pins WHERE creator_key <> '')
          OR cp.id IN (SELECT fci.competitor_id FROM folder_competitor_items fci JOIN scoped_folders sf ON sf.id = fci.folder_id WHERE ${isSingle ? sql`fci.folder_id = ${fid} AND fci.workspace_id = ${wid}` : sql`fci.workspace_id = ${wid}`} AND fci.is_active = TRUE)
        )
        AND cp.last_synced_at IS NOT NULL
        AND ((COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0) OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1))
    ),
    pin_counts AS (
      SELECT folder_id,
        COUNT(*)::int AS unique_pins_count,
        COUNT(*) FILTER (WHERE has_active)::int AS active_pins_count,
        COUNT(*) FILTER (WHERE NOT has_active AND (raw_has_vault OR raw_has_active))::int AS vault_pins_count,
        COUNT(*) FILTER (WHERE NOT raw_has_active AND NOT raw_has_vault AND has_tracked)::int AS tracked_only_pins_count
      FROM folder_pins
      WHERE raw_has_active OR raw_has_vault OR has_tracked
      GROUP BY folder_id
    ),
    entity_counts AS (
      SELECT
        comb.folder_id,
        COUNT(DISTINCT comb.resolved_domain) FILTER (
          WHERE comb.resolved_domain IS NOT NULL AND comb.resolved_domain <> ''
            AND (
              comb.resolved_domain = 'uploaded by user'
              OR (
                POSITION('.' IN comb.resolved_domain) > 0
                AND (
                  POSITION('pin' IN comb.resolved_domain) = 0
                  OR NOT (REGEXP_REPLACE(LOWER(comb.resolved_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
                )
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
        JOIN scoped_folders sf ON sf.id = fci.folder_id
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE ${isSingle ? sql`fci.folder_id = ${fid} AND fci.workspace_id = ${wid}` : sql`fci.workspace_id = ${wid}`}
          AND fci.is_active = TRUE AND cp.username IS NOT NULL AND cp.username <> ''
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
      FROM pin_counts pc FULL OUTER JOIN entity_counts ec ON ec.folder_id = pc.folder_id
    ),
    inbox_counts AS (
      SELECT folder_id, COUNT(DISTINCT pin_id)::int AS newborn_inbox_count
      FROM dedup_folder_pins
      WHERE is_inbox
      GROUP BY folder_id
    ),
    promoted_counts AS (
      SELECT kfi.folder_id, COUNT(*)::int AS promoted_ads_count
      FROM keyword_folder_items kfi
      JOIN scoped_folders sf ON sf.id = kfi.folder_id
      JOIN keyword_serp_promoted_pins kspp
        ON kspp.workspace_id = kfi.workspace_id
       AND kspp.keyword_id = kfi.keyword_id
      WHERE ${isSingle ? sql`kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}` : sql`kfi.workspace_id = ${wid}`}
      GROUP BY kfi.folder_id
    ),
    seed_counts AS (
      SELECT u.folder_id, COUNT(DISTINCT u.seed_pin_id)::int AS pin_graph_seeds_count
      FROM (
        SELECT
          s.folder_id,
          REGEXP_REPLACE(COALESCE(s.seed_pin_id, ''), '^seed:', '', 'i') AS seed_pin_id
        FROM campaign_pin_graph_seeds s
        JOIN scoped_folders sf ON sf.id = s.folder_id
        WHERE ${isSingle ? sql`s.folder_id = ${fid} AND s.workspace_id = ${wid}` : sql`s.workspace_id = ${wid}`}
        UNION ALL
        SELECT
          dfp.folder_id,
          dfp.pin_id AS seed_pin_id
        FROM dedup_folder_pins dfp
        WHERE dfp.is_seed_eligible
          AND EXISTS (
            SELECT 1
            FROM cluster_seeds cs
            WHERE cs.last_crawled_at IS NOT NULL
              AND cs.pin_id IN (dfp.pin_id, 'seed:' || dfp.pin_id, 'SEED:' || dfp.pin_id)
          )
      ) u
      WHERE u.seed_pin_id <> ''
      GROUP BY u.folder_id
    )
    SELECT
      ${selectHeadSql},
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
      ${selectTailSql}
    FROM keyword_folders f
    LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
    LEFT JOIN kw_counts kw ON kw.folder_id = f.id
    LEFT JOIN creator_counts cr ON cr.folder_id = f.id
    LEFT JOIN pinned_counts pd ON pd.folder_id = f.id
    LEFT JOIN combined_summary cs ON cs.folder_id = f.id
    LEFT JOIN inbox_counts ic ON ic.folder_id = f.id
    LEFT JOIN promoted_counts pc_ads ON pc_ads.folder_id = f.id
    LEFT JOIN seed_counts pgsc ON pgsc.folder_id = f.id
    ${outerClauseSql};
  `;
}

export async function queryFoldersListWithCounts(sql, { projectId, wid }) {
  return await queryFoldersSummaryCore(sql, { projectId, wid });
}

export async function querySingleFolderWithCounts(sql, { fid, wid }) {
  const [folder] = await queryFoldersSummaryCore(sql, { fid, wid });
  return folder || null;
}
