/**
 * src/modules/keywords/folders-read.mjs
 *
 * Extracted Campaign / Project Folder read queries (`listFoldersLite`, `listFolders`, `getFolder`)
 * and row formatter (`< 485 LOC`). Re-exported via `folders-crud.mjs`.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { normalizePinGraphRulesObject } from './folders-crud-helpers.mjs';
import {
  queryFoldersListWithCounts,
  querySingleFolderWithCounts
} from './folders-read-sql.mjs';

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
      SELECT kfi.folder_id, COUNT(kfi.keyword_id)::int AS keyword_count
      FROM keyword_folder_items kfi
      WHERE kfi.workspace_id = ${wid}
      GROUP BY kfi.folder_id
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
  const rows = await queryFoldersListWithCounts(sql, { projectId, wid });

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

async function queryFolderItems(sql, { fid, wid }) {
  return await sql`
    SELECT
      i.id AS folder_item_id, i.folder_id, i.keyword_id, i.notes, i.added_at,
      i.newborn_last_hunted_at, i.newborn_next_hunt_at, i.newborn_empty_cycles, i.newborn_cadence_override_days,
      tk.keyword, tk.search_volume, tk.interest_id, tk.category,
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
        AND ksp.keyword_id IN (SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid})
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ) ksc ON ksc.keyword_id = tk.id
    WHERE i.folder_id = ${fid}
      AND i.workspace_id = ${wid}
      AND kf_item.workspace_id = ${wid}
    ORDER BY i.added_at DESC;
  `;
}

export async function getFolder(sql, folderId, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) return null;
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const [folder, items] = await Promise.all([
    querySingleFolderWithCounts(sql, { fid, wid }),
    queryFolderItems(sql, { fid, wid })
  ]);
  if (!folder) return null;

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
