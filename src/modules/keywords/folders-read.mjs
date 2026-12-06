/**
 * src/modules/keywords/folders-read.mjs
 *
 * Extracted Campaign / Project Folder read queries (`listFoldersLite`, `listFolders`, `getFolder`)
 * and row formatter (`< 500 LOC`). Re-exported via `folders-crud.mjs`.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { normalizePinGraphRulesObject } from './folders-crud-helpers.mjs';

export function formatFolderRow(r, wid) {
  const rawTopN = r.serp_top_n !== undefined && r.serp_top_n !== null ? Number(r.serp_top_n) : null;
  const effectiveTopN = Number(r.effective_serp_top_n ?? rawTopN ?? 25);
  const rawPreview = Array.isArray(r.keywords_preview)
    ? r.keywords_preview.map((k) => (k && typeof k === 'object'
      ? { ...k, keyword: k.keyword != null ? decodeHtmlEntities(String(k.keyword)) : k.keyword }
      : k))
    : undefined;
  return {
    ...r,
    ...(r.name !== undefined ? { name: r.name != null ? decodeHtmlEntities(String(r.name)) : '' } : {}),
    ...(r.description !== undefined ? { description: r.description != null ? decodeHtmlEntities(String(r.description)) : '' } : {}),
    ...(rawPreview !== undefined ? { keywords_preview: rawPreview } : {}),
    workspace_id: Number(r.workspace_id || wid),
    serp_top_n: rawTopN,
    effective_serp_top_n: effectiveTopN,
    serp_crawl_enabled: r.serp_crawl_enabled !== false,
    newborn_crawl_enabled: r.newborn_crawl_enabled !== false,
    newborn_cadence_days: r.newborn_cadence_days !== undefined && r.newborn_cadence_days !== null ? Number(r.newborn_cadence_days) : null,
    effective_newborn_cadence_days: Number(r.effective_newborn_cadence_days ?? r.newborn_cadence_days ?? 10),
    newborn_last_hunted_at: r.newborn_last_hunted_at || null,
    newborn_next_hunt_at: r.newborn_next_hunt_at || null,
    auto_track_serp_creators: r.auto_track_serp_creators === null || r.auto_track_serp_creators === undefined ? null : Boolean(r.auto_track_serp_creators),
    velocity_tracking_enabled: r.velocity_tracking_enabled !== false,
    pin_graph_rules: normalizePinGraphRulesObject(r.pin_graph_rules),
    metadata: normalizeFolderMetadata(r.metadata)
  };
}

export async function listFoldersLite(sql, { projectId = 'default', workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rows = await sql`
    WITH kw_counts AS (
      SELECT folder_id, COUNT(keyword_id)::int AS keyword_count
      FROM keyword_folder_items
      GROUP BY folder_id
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
      COALESCE(kw.keyword_count, 0) AS item_count
    FROM keyword_folders f
    LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
    LEFT JOIN kw_counts kw ON kw.folder_id = f.id
    WHERE f.project_id = ${projectId}
      AND f.workspace_id = ${wid}
    ORDER BY f.updated_at DESC, f.created_at DESC;
  `;

  return (rows || []).map((r) => ({
    ...formatFolderRow(r, wid),
    keyword_count: Number(r.keyword_count || 0),
    item_count: Number(r.item_count || r.keyword_count || 0)
  }));
}

export async function listFolders(sql, { projectId = 'default', workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const rows = await sql`
    WITH kw_counts AS (
      SELECT folder_id, COUNT(keyword_id)::int AS keyword_count
      FROM keyword_folder_items GROUP BY folder_id
    ),
    creator_counts AS (
      SELECT fci.folder_id, COUNT(fci.competitor_id)::int AS creator_count
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.workspace_id = ${wid}
        AND (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
        AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
      GROUP BY fci.folder_id
    ),
    pinned_counts AS (
      SELECT folder_id, COUNT(id)::int AS pinned_domain_count
      FROM folder_pinned_domains WHERE workspace_id = ${wid} GROUP BY folder_id
    ),
    alive_creator_handles AS (
      SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(username, ''), '@', ''))) AS clean_username
      FROM competitor_profiles
      WHERE username IS NOT NULL AND BTRIM(username) <> ''
        AND (COALESCE(monthly_reach, 0) > 0 OR COALESCE(profile_views, 0) > 0)
        AND NOT (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
    ),
    folder_pins AS (
      SELECT
        kfi.folder_id, ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source,
        COALESCE(ump.clean_domain, '') AS clean_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT
        ctp.folder_id, ctp.pin_id, 'tracked' AS item_source,
        COALESCE(ump.clean_domain, '') AS clean_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE AND ctp.workspace_id = ${wid}
    ),
    pin_status AS (
      SELECT folder_id, pin_id,
        BOOL_OR(item_source = 'active') AS has_active,
        BOOL_OR(item_source = 'vault') AS has_vault,
        BOOL_OR(item_source = 'tracked') AS has_tracked
      FROM folder_pins GROUP BY folder_id, pin_id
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
        COUNT(DISTINCT comb.clean_domain) FILTER (
          WHERE comb.clean_domain IS NOT NULL AND comb.clean_domain <> ''
            AND comb.clean_domain NOT IN ('uploaded by user', 'uploaded-by-user', 'organic', 'pin.it')
            AND comb.clean_domain !~ '(^|\\.)pinterest\\.[a-z.]+$'
            AND comb.clean_domain !~ '(^|\\.)pinimg\\.[a-z.]+$'
            AND POSITION('.' IN comb.clean_domain) > 0
        )::int AS domain_count,
        COUNT(DISTINCT comb.clean_username) FILTER (
          WHERE comb.clean_username IS NOT NULL AND comb.clean_username <> ''
            AND comb.clean_username NOT IN ('uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous')
            AND ach.clean_username IS NOT NULL
        )::int AS discovered_creator_count
      FROM (
        SELECT folder_id, clean_domain, clean_username FROM folder_pins
        UNION ALL
        SELECT fci.folder_id, NULL AS clean_domain, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.workspace_id = ${wid} AND cp.username IS NOT NULL AND cp.username <> ''
      ) comb
      LEFT JOIN alive_creator_handles ach ON ach.clean_username = comb.clean_username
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

  return (rows || []).map((r) => ({
    ...formatFolderRow(r, wid),
    keyword_count: Number(r.keyword_count || 0),
    creator_count: Number(r.creator_count || 0),
    pinned_domain_count: Number(r.pinned_domain_count || 0),
    domain_count: Number(r.domain_count || 0),
    pin_count: Number(r.pin_count || r.unique_pins_count || 0),
    unique_pins_count: Number(r.unique_pins_count || r.pin_count || 0),
    total_unique_pins: Number(r.total_unique_pins || r.pin_count || 0),
    active_pins_count: Number(r.active_pins_count || 0),
    vault_pins_count: Number(r.vault_pins_count || 0),
    tracked_only_pins_count: Number(r.tracked_only_pins_count || 0),
    discovered_creator_count: Number(r.discovered_creator_count || 0)
  }));
}

export async function getFolder(sql, folderId, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) return null;
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const [folder] = await sql`
    WITH kw_counts AS (
      SELECT folder_id, COUNT(keyword_id)::int AS keyword_count
      FROM keyword_folder_items WHERE folder_id = ${fid} GROUP BY folder_id
    ),
    creator_counts AS (
      SELECT fci.folder_id, COUNT(fci.competitor_id)::int AS creator_count
      FROM folder_competitor_items fci
      JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
        AND (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
        AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
      GROUP BY fci.folder_id
    ),
    pinned_counts AS (
      SELECT folder_id, COUNT(id)::int AS pinned_domain_count
      FROM folder_pinned_domains WHERE folder_id = ${fid} AND workspace_id = ${wid} GROUP BY folder_id
    ),
    alive_creator_handles AS (
      SELECT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(username, ''), '@', ''))) AS clean_username
      FROM competitor_profiles
      WHERE username IS NOT NULL AND BTRIM(username) <> ''
        AND (COALESCE(monthly_reach, 0) > 0 OR COALESCE(profile_views, 0) > 0)
        AND NOT (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
    ),
    folder_pins AS (
      SELECT
        kfi.folder_id, ksp.pin_id,
        CASE
          WHEN ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) THEN 'active'
          WHEN ksp.is_displaced = TRUE THEN 'vault'
          ELSE 'other'
        END AS item_source,
        COALESCE(ump.clean_domain, '') AS clean_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username
      FROM keyword_folder_items kfi
      JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid}
        AND ((ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)) OR ksp.is_displaced = TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      UNION ALL
      SELECT
        ctp.folder_id, ctp.pin_id, 'tracked' AS item_source,
        COALESCE(ump.clean_domain, '') AS clean_domain,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
    ),
    pin_status AS (
      SELECT folder_id, pin_id,
        BOOL_OR(item_source = 'active') AS has_active,
        BOOL_OR(item_source = 'vault') AS has_vault,
        BOOL_OR(item_source = 'tracked') AS has_tracked
      FROM folder_pins GROUP BY folder_id, pin_id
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
        COUNT(DISTINCT comb.clean_domain) FILTER (
          WHERE comb.clean_domain IS NOT NULL AND comb.clean_domain <> ''
            AND comb.clean_domain NOT IN ('uploaded by user', 'uploaded-by-user', 'organic', 'pin.it')
            AND comb.clean_domain !~ '(^|\\.)pinterest\\.[a-z.]+$'
            AND comb.clean_domain !~ '(^|\\.)pinimg\\.[a-z.]+$'
            AND POSITION('.' IN comb.clean_domain) > 0
        )::int AS domain_count,
        COUNT(DISTINCT comb.clean_username) FILTER (
          WHERE comb.clean_username IS NOT NULL AND comb.clean_username <> ''
            AND comb.clean_username NOT IN ('uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous')
            AND ach.clean_username IS NOT NULL
        )::int AS discovered_creator_count
      FROM (
        SELECT folder_id, clean_domain, clean_username FROM folder_pins
        UNION ALL
        SELECT fci.folder_id, NULL AS clean_domain, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) AS clean_username
        FROM folder_competitor_items fci
        JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND cp.username IS NOT NULL AND cp.username <> ''
      ) comb
      LEFT JOIN alive_creator_handles ach ON ach.clean_username = comb.clean_username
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

  if (!folder) return null;

  const items = await sql`
    SELECT
      i.id AS folder_item_id, i.folder_id, i.keyword_id, i.notes, i.added_at,
      i.newborn_last_hunted_at, i.newborn_next_hunt_at, i.newborn_empty_cycles, i.newborn_cadence_override_days,
      tk.keyword, tk.search_volume, tk.interest_id, COALESCE(NULLIF(i.category, ''), tk.category) AS category,
      COALESCE(i.serp_top_n, kf_item.serp_top_n, ws_item.default_serp_top_n, 25)::int AS target_pin_count,
      wk.top_pin_id, wk.top_pin_title, wk.top_pin_image, wk.last_crawled_at, wk.last_auth_crawled_at, wk.last_guest_crawled_at, i.is_active,
      COALESCE(ksc.cnt, 0)::int AS pin_count
    FROM keyword_folder_items i
    JOIN keyword_folders kf_item ON kf_item.id = i.folder_id
    LEFT JOIN workspace_settings ws_item ON ws_item.workspace_id = kf_item.workspace_id
    JOIN tracked_keywords tk ON tk.id = i.keyword_id
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
    LEFT JOIN (
      SELECT ksp.keyword_id, COUNT(*)::int AS cnt
      FROM keyword_serp_positions ksp
      WHERE ksp.workspace_id = ${wid}
        AND ksp.is_displaced = FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
        AND ksp.keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fid})
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ) ksc ON ksc.keyword_id = tk.id
    WHERE i.folder_id = ${fid}
    ORDER BY i.added_at DESC;
  `;

  const safeItems = Array.isArray(items)
    ? items.map((item) => ({
        ...item,
        keyword: item?.keyword != null ? decodeHtmlEntities(String(item.keyword)) : item?.keyword,
        category: item?.category != null ? decodeHtmlEntities(String(item.category)) : item?.category,
        notes: item?.notes != null ? decodeHtmlEntities(String(item.notes)) : item?.notes,
        top_pin_title: item?.top_pin_title != null ? decodeHtmlEntities(String(item.top_pin_title)) : item?.top_pin_title,
        top_pin_image: item?.top_pin_image ? (sanitizeHttpUrl(String(item.top_pin_image)) || '') : item?.top_pin_image
      }))
    : [];
  const resolvedCount = Array.isArray(items) ? safeItems.length : Number(folder.keyword_count ?? folder.item_count ?? 0);
  return {
    ...formatFolderRow(folder, wid),
    keyword_count: resolvedCount,
    creator_count: Number(folder.creator_count || 0),
    pinned_domain_count: Number(folder.pinned_domain_count || 0),
    domain_count: Number(folder.domain_count || 0),
    pin_count: Number(folder.pin_count || folder.unique_pins_count || 0),
    unique_pins_count: Number(folder.unique_pins_count || folder.pin_count || 0),
    total_unique_pins: Number(folder.total_unique_pins || folder.pin_count || 0),
    active_pins_count: Number(folder.active_pins_count || 0),
    vault_pins_count: Number(folder.vault_pins_count || 0),
    tracked_only_pins_count: Number(folder.tracked_only_pins_count || 0),
    discovered_creator_count: Number(folder.discovered_creator_count || 0),
    newborn_inbox_count: Number(folder.newborn_inbox_count || 0),
    promoted_ads_count: Number(folder.promoted_ads_count || 0),
    item_count: resolvedCount,
    items: safeItems
  };
}
