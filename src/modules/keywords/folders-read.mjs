/**
 * src/modules/keywords/folders-read.mjs
 *
 * Extracted Campaign / Project Folder read queries (`listFoldersLite`, `listFolders`, `getFolder`)
 * and row formatter (`< 485 LOC`). Re-exported via `folders-crud.mjs`.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { foldersListCache, folderDetailCache } from '../../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { parseJsonObject } from '../../utils.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TAXONOMY_REFRESH_DAYS,
  normalizeTaxonomyRefreshDays,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { buildCampaignUnifiedSeedCountsCteSql } from '../workspaces/seed-ownership-sql.mjs';
import { normalizePinGraphRulesObject } from './folders-crud-helpers.mjs';
import {
  queryFoldersListWithCounts,
  querySingleFolderWithCounts
} from './folders-read-sql.mjs';

function resolveFolderTaxonomyFields(r, meta) {
  const rawFolderTax = meta?.taxonomy_refresh_days;
  let folderTaxDays = null;
  if (rawFolderTax !== undefined && rawFolderTax !== null && rawFolderTax !== '' && typeof rawFolderTax !== 'boolean') {
    const n = Number(rawFolderTax);
    if (Number.isInteger(n) && VALID_TAXONOMY_REFRESH_DAYS.includes(n)) folderTaxDays = n;
  }
  const wsExt = parseJsonObject(r?.ws_extraction_targets ?? r?.extraction_targets, { fallback: {}, unwrapDoubleEncoded: true });
  const wsDefaultTaxDays = normalizeTaxonomyRefreshDays(wsExt?.taxonomy_refresh_days, 7);
  const wsIncludeRelated = wsExt?.taxonomy_scope_include_related !== false;
  const rawFolderIncRel = meta?.taxonomy_scope_include_related;
  const folderIncludeRelated = typeof rawFolderIncRel === 'boolean' ? rawFolderIncRel : null;
  const lastSyncedRaw = meta?.taxonomy_last_synced_at;
  const taxonomyLastSyncedAt = (typeof lastSyncedRaw === 'string' && lastSyncedRaw.trim()) ? lastSyncedRaw.trim() : null;
  const rawSqlTax = r?.taxonomy_terms_count;
  const rawTaxTotal = (rawSqlTax !== undefined && rawSqlTax !== null && rawSqlTax !== '' && Number.isFinite(Number(rawSqlTax)))
    ? rawSqlTax
    : meta?.taxonomy_sync_summary?.total;
  const taxonomyTermsCount = (rawTaxTotal !== undefined && rawTaxTotal !== null && rawTaxTotal !== '' && Number.isFinite(Number(rawTaxTotal)))
    ? Math.max(0, Math.round(Number(rawTaxTotal)))
    : null;
  return {
    taxonomy_refresh_days: folderTaxDays,
    effective_taxonomy_refresh_days: folderTaxDays !== null ? folderTaxDays : wsDefaultTaxDays,
    taxonomy_scope_include_related: folderIncludeRelated,
    effective_taxonomy_scope_include_related: folderIncludeRelated !== null ? folderIncludeRelated : wsIncludeRelated,
    taxonomy_last_synced_at: taxonomyLastSyncedAt,
    taxonomy_terms_count: taxonomyTermsCount
  };
}

function buildCanonicalHeaderCounts(row, taxFields, overrides = {}) {
  const uniquePins = Number(overrides.unique_pins_count ?? row?.unique_pins_count ?? row?.pin_count ?? 0);
  const promotedAds = Number(overrides.promoted_ads_count ?? row?.promoted_ads_count ?? 0);
  const keywordCount = Number(overrides.keyword_count ?? row?.keyword_count ?? 0);
  const rawTaxTerms = taxFields?.taxonomy_terms_count ?? row?.taxonomy_terms_count;
  const taxonomyTermsCount = rawTaxTerms !== null && rawTaxTerms !== undefined && Number.isFinite(Number(rawTaxTerms))
    ? Number(rawTaxTerms)
    : null;
  const discoveredCreators = Number(overrides.discovered_creator_count ?? row?.discovered_creator_count ?? 0);
  const domainCount = Number(overrides.domain_count ?? row?.domain_count ?? 0);
  const pinnedDomainCount = Number(overrides.pinned_domain_count ?? row?.pinned_domain_count ?? 0);
  const newbornInboxCount = Number(overrides.newborn_inbox_count ?? row?.newborn_inbox_count ?? 0);
  const pinGraphSeedsCount = Number(overrides.pin_graph_seeds_count ?? row?.pin_graph_seeds_count ?? 0);
  return {
    unique_pins_count: uniquePins,
    promoted_ads_count: promotedAds,
    keyword_count: keywordCount,
    taxonomy_terms_count: taxonomyTermsCount,
    discovered_creator_count: discoveredCreators,
    domain_count: domainCount,
    pinned_domain_count: pinnedDomainCount,
    newborn_inbox_count: newbornInboxCount,
    pin_graph_seeds_count: pinGraphSeedsCount
  };
}

export function formatFolderRow(r, wid) {
  const { ws_extraction_targets: _wsExt, items: _dropItems, ...rest } = (r && typeof r === 'object') ? r : {};
  const rawTopN = rest.serp_top_n !== undefined && rest.serp_top_n !== null ? Number(rest.serp_top_n) : null;
  const effectiveTopN = Number(rest.effective_serp_top_n ?? rawTopN ?? 25);
  const rawSourceClusterId = rest.source_cluster_id !== undefined && rest.source_cluster_id !== null && rest.source_cluster_id !== ''
    ? Number(rest.source_cluster_id)
    : null;
  const sourceClusterId = Number.isInteger(rawSourceClusterId) && rawSourceClusterId > 0 ? rawSourceClusterId : null;
  const rawPreview = Array.isArray(rest.keywords_preview)
    ? rest.keywords_preview.slice(0, 3).map((k) => (k && typeof k === 'object'
      ? { ...k, keyword: k.keyword != null ? decodeHtmlEntities(String(k.keyword)) : k.keyword }
      : k))
    : undefined;
  const meta = normalizeFolderMetadata(rest.metadata);
  const taxFields = resolveFolderTaxonomyFields(r, meta);
  return {
    ...rest,
    ...(rest.name !== undefined ? { name: rest.name != null ? decodeHtmlEntities(String(rest.name)) : '' } : {}),
    ...(rest.description !== undefined ? { description: rest.description != null ? decodeHtmlEntities(String(rest.description)) : '' } : {}),
    ...(rawPreview !== undefined ? { keywords_preview: rawPreview } : {}),
    workspace_id: Number(rest.workspace_id || wid),
    source_cluster_id: sourceClusterId,
    serp_top_n: rawTopN,
    effective_serp_top_n: effectiveTopN,
    serp_crawl_enabled: rest.serp_crawl_enabled !== false,
    newborn_crawl_enabled: rest.newborn_crawl_enabled !== false,
    newborn_cadence_days: rest.newborn_cadence_days !== undefined && rest.newborn_cadence_days !== null ? Number(rest.newborn_cadence_days) : null,
    effective_newborn_cadence_days: Number(rest.effective_newborn_cadence_days ?? rest.newborn_cadence_days ?? 10),
    newborn_last_hunted_at: rest.newborn_last_hunted_at || null,
    newborn_next_hunt_at: rest.newborn_next_hunt_at || null,
    auto_track_serp_creators: rest.auto_track_serp_creators === null || rest.auto_track_serp_creators === undefined ? null : Boolean(rest.auto_track_serp_creators),
    velocity_tracking_enabled: rest.velocity_tracking_enabled !== false,
    pin_graph_rules: normalizePinGraphRulesObject(rest.pin_graph_rules),
    pin_graph_seeds_count: Number(rest.pin_graph_seeds_count || 0),
    ...taxFields,
    metadata: meta
  };
}

function projectSlimFolderSelector(f) {
  if (!f || typeof f !== 'object') return null;
  return {
    id: Number(f.id),
    name: String(f.name || ''),
    color: String(f.color || '#ec4899'),
    icon: String(f.icon || 'folder'),
    keyword_count: Number(f.keyword_count || 0),
    creator_count: Number(f.creator_count || 0),
    effective_serp_top_n: Number(f.effective_serp_top_n ?? f.serp_top_n ?? 25),
    newborn_crawl_enabled: f.newborn_crawl_enabled !== false,
    pin_graph_seeds_count: Number(f.pin_graph_seeds_count || 0)
  };
}

export async function listFoldersLite(sql, { projectId = 'default', workspaceId = DEFAULT_WORKSPACE_ID, bypassCache = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanProject = String(projectId || 'default');
  const cacheKey = `ws:${wid}:sql:${getSqlInstanceTag(sql)}:list:lite:${cleanProject}`;
  const list = await foldersListCache.getOrFetch(cacheKey, async () => {
    const seedCountsCteSql = buildCampaignUnifiedSeedCountsCteSql(sql, wid, {
      foldersCteName: 'scoped_folders',
      cteName: 'seed_counts'
    });
    const rows = await sql`
      WITH scoped_folders AS (
        SELECT id
        FROM keyword_folders
        WHERE project_id = ${cleanProject}
          AND workspace_id = ${wid}
      ),
      kw_counts AS (
        SELECT kfi.folder_id, COUNT(kfi.keyword_id)::int AS keyword_count
        FROM keyword_folder_items kfi
        WHERE kfi.workspace_id = ${wid}
        GROUP BY kfi.folder_id
      ),
      cr_counts AS (
        SELECT fci.folder_id, COUNT(DISTINCT fci.competitor_id)::int AS creator_count
        FROM folder_competitor_items fci
        JOIN scoped_folders sf ON sf.id = fci.folder_id
        WHERE fci.workspace_id = ${wid}
          AND fci.is_active = TRUE
        GROUP BY fci.folder_id
      ),
      ${seedCountsCteSql}
      SELECT
        f.id, f.name, f.description, f.color, f.icon, f.project_id, f.workspace_id, f.source_cluster_id,
        f.serp_top_n,
        ws.extraction_targets AS ws_extraction_targets,
        COALESCE(f.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
        COALESCE(f.serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
        COALESCE(f.newborn_crawl_enabled, TRUE) AS newborn_crawl_enabled,
        f.newborn_cadence_days,
        COALESCE(f.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
        f.newborn_last_hunted_at, f.newborn_next_hunt_at, f.auto_track_serp_creators,
        COALESCE(f.velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
        f.pin_graph_rules, f.metadata, f.created_at, f.updated_at,
        COALESCE(kw.keyword_count, 0) AS keyword_count,
        COALESCE(kw.keyword_count, 0) AS item_count,
        COALESCE(cr.creator_count, 0) AS creator_count,
        COALESCE(pgsc.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count
      FROM keyword_folders f
      LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
      LEFT JOIN kw_counts kw ON kw.folder_id = f.id
      LEFT JOIN cr_counts cr ON cr.folder_id = f.id
      LEFT JOIN seed_counts pgsc ON pgsc.folder_id = f.id
      WHERE f.project_id = ${cleanProject}
        AND f.workspace_id = ${wid}
      ORDER BY f.updated_at DESC, f.created_at DESC;
    `;

    return (rows || []).map((r) => ({
      ...formatFolderRow(r, wid),
      keyword_count: Number(r.keyword_count || 0),
      item_count: Number(r.item_count || r.keyword_count || 0),
      creator_count: Number(r.creator_count || 0),
      pin_graph_seeds_count: Number(r.pin_graph_seeds_count || 0)
    }));
  }, { ttlMs: 30_000, forceRefresh: bypassCache });

  return Array.isArray(list) ? list.map((f) => ({ ...f })) : [];
}

export async function listFolderSelectors(sql, { projectId = 'default', workspaceId = DEFAULT_WORKSPACE_ID, bypassCache = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanProject = String(projectId || 'default');
  const cacheKey = `ws:${wid}:sql:${getSqlInstanceTag(sql)}:list:selector:${cleanProject}`;
  const list = await foldersListCache.getOrFetch(cacheKey, async () => {
    const lite = await listFoldersLite(sql, { projectId: cleanProject, workspaceId: wid, bypassCache });
    return lite.map(projectSlimFolderSelector).filter(Boolean);
  }, { ttlMs: 30_000, forceRefresh: bypassCache });

  return Array.isArray(list) ? list.map((f) => ({ ...f })) : [];
}

export async function listFolders(sql, { projectId = 'default', workspaceId = DEFAULT_WORKSPACE_ID, bypassCache = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanProject = String(projectId || 'default');
  const cacheKey = `ws:${wid}:sql:${getSqlInstanceTag(sql)}:list:full:${cleanProject}`;
  const list = await foldersListCache.getOrFetch(cacheKey, async () => {
    const rows = await queryFoldersListWithCounts(sql, { projectId: cleanProject, wid });
    return (rows || []).map((r) => {
      const formatted = formatFolderRow(r, wid);
      const headerCounts = buildCanonicalHeaderCounts(r, formatted);
      return {
        ...formatted,
        keyword_count: headerCounts.keyword_count,
        creator_count: Number(r.creator_count || 0),
        pinned_domain_count: headerCounts.pinned_domain_count,
        domain_count: headerCounts.domain_count,
        pin_count: Number(r.pin_count || r.unique_pins_count || 0),
        unique_pins_count: headerCounts.unique_pins_count,
        total_unique_pins: Number(r.total_unique_pins || r.pin_count || 0),
        active_pins_count: Number(r.active_pins_count || 0),
        vault_pins_count: Number(r.vault_pins_count || 0),
        discovered_creator_count: headerCounts.discovered_creator_count,
        newborn_inbox_count: headerCounts.newborn_inbox_count,
        promoted_ads_count: headerCounts.promoted_ads_count,
        pin_graph_seeds_count: headerCounts.pin_graph_seeds_count,
        header_counts: headerCounts
      };
    });
  }, { ttlMs: 30_000, forceRefresh: bypassCache });

  return Array.isArray(list) ? list.map((f) => ({ ...f })) : [];
}

const SLIM_KW_MAX_LIMIT = 500;
const escapeSqlLike = (raw) => String(raw || '').replace(/[\\%_]/g, '\\$&');

/**
 * Paginated & searchable slim keyword projection (`GET /api/folders/:id/keywords?fields=slim`).
 * Returns `[{ id, keyword, pin_count }]` by default, or pagination metadata envelope when `includeMeta: true`.
 */
export async function listFolderKeywordsSlim(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  q = '',
  limit = null,
  offset = null,
  page = null,
  includeMeta = false
} = {}) {
  const fid = parseStrictPositiveInt(folderId);
  const cleanQ = String(q || '').trim();
  const hasLim = limit !== null && limit !== undefined && limit !== '';
  const pLim = hasLim ? Number.parseInt(String(limit), 10) : NaN;
  const safeLimit = Number.isInteger(pLim) && pLim >= 1 ? Math.min(SLIM_KW_MAX_LIMIT, pLim) : SLIM_KW_MAX_LIMIT;
  const pPage = page !== null && page !== undefined && page !== '' ? Number.parseInt(String(page), 10) : NaN;
  const safePage = Number.isInteger(pPage) && pPage >= 1 ? pPage : 1;
  const pOff = offset !== null && offset !== undefined && offset !== '' ? Number.parseInt(String(offset), 10) : NaN;
  const safeOffset = Number.isInteger(pOff) && pOff >= 0 ? pOff : (safePage - 1) * safeLimit;
  const applyPage = Boolean(includeMeta || hasLim || safeOffset > 0 || safePage > 1);
  if (!fid) return includeMeta ? { keywords: [], total: 0, limit: safeLimit, offset: safeOffset, page: safePage, total_pages: 1, has_more: false } : [];

  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const searchSql = cleanQ ? sql`AND tk.keyword ILIKE ${`%${escapeSqlLike(cleanQ)}%`} ESCAPE '\\'` : sql``;
  const pageSql = applyPage ? sql`LIMIT ${safeLimit} OFFSET ${safeOffset}` : sql``;

  const rows = await sql`
    SELECT tk.id::int AS id, tk.keyword, COALESCE(ksc.cnt, 0)::int AS pin_count, COUNT(*) OVER()::int AS total_count
    FROM keyword_folder_items i
    JOIN keyword_folders kf ON kf.id = i.folder_id
    JOIN tracked_keywords tk ON tk.id = i.keyword_id
    LEFT JOIN (
      SELECT ksp.keyword_id, COUNT(*)::int AS cnt
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${wid} AND ksp.is_displaced = FALSE
        AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1) AND ${livePinSql}
        AND ksp.keyword_id IN (
          SELECT kfi.keyword_id FROM keyword_folder_items kfi
          WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
      GROUP BY ksp.keyword_id
    ) ksc ON ksc.keyword_id = tk.id
    WHERE i.folder_id = ${fid} AND i.workspace_id = ${wid} AND kf.workspace_id = ${wid}
      ${searchSql}
    ORDER BY tk.keyword ASC, tk.id ASC
    ${pageSql};
  `;
  const rawRows = Array.isArray(rows) ? rows : [];
  const hasSqlTotal = rawRows.length > 0 && rawRows[0]?.total_count != null;
  let list = rawRows
    .map((r) => ({ id: Number(r?.id ?? r?.keyword_id ?? 0), keyword: r?.keyword != null ? decodeHtmlEntities(String(r.keyword)) : '', pin_count: Number(r?.pin_count || 0) }))
    .filter((r) => Number.isInteger(r.id) && r.id > 0);

  let total = hasSqlTotal ? Math.max(list.length, Number(rawRows[0].total_count || 0)) : list.length;
  if (includeMeta && rawRows.length === 0 && safeOffset > 0) {
    const cntRows = await sql`
      SELECT COUNT(*)::int AS total
      FROM keyword_folder_items i
      JOIN keyword_folders kf ON kf.id = i.folder_id
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      WHERE i.folder_id = ${fid} AND i.workspace_id = ${wid} AND kf.workspace_id = ${wid}
        ${searchSql};
    `;
    total = Number(cntRows?.[0]?.total || 0);
  } else if (!hasSqlTotal) {
    if (cleanQ) { const qLow = cleanQ.toLowerCase(); list = list.filter((r) => r.keyword.toLowerCase().includes(qLow)); }
    total = list.length;
    if (applyPage) list = list.slice(safeOffset, safeOffset + safeLimit);
  }

  if (!includeMeta) return list;
  const effPage = Math.floor(safeOffset / safeLimit) + 1;
  return {
    keywords: list, total, limit: safeLimit, offset: safeOffset, page: effPage,
    total_pages: Math.max(1, Math.ceil(total / safeLimit)), has_more: (safeOffset + list.length) < total
  };
}

export async function getFolder(sql, folderId, { workspaceId = DEFAULT_WORKSPACE_ID, bypassCache = false } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) return null;
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cacheKey = `ws:${wid}:folder:${fid}:sql:${getSqlInstanceTag(sql)}`;

  const cached = await folderDetailCache.getOrFetch(cacheKey, async () => {
    const folder = await querySingleFolderWithCounts(sql, { fid, wid });
    if (!folder) return null;

    const resolvedCount = Number(folder.keyword_count ?? folder.item_count ?? 0);
    const formatted = formatFolderRow(folder, wid);
    const headerCounts = buildCanonicalHeaderCounts(folder, formatted, { keyword_count: resolvedCount });
    return {
      ...formatted,
      keyword_count: resolvedCount,
      creator_count: Number(folder.creator_count || 0),
      pinned_domain_count: headerCounts.pinned_domain_count,
      domain_count: headerCounts.domain_count,
      pin_count: Number(folder.pin_count || folder.unique_pins_count || 0),
      unique_pins_count: headerCounts.unique_pins_count,
      total_unique_pins: Number(folder.total_unique_pins || folder.pin_count || 0),
      active_pins_count: Number(folder.active_pins_count || 0),
      vault_pins_count: Number(folder.vault_pins_count || 0),
      discovered_creator_count: headerCounts.discovered_creator_count,
      newborn_inbox_count: headerCounts.newborn_inbox_count,
      promoted_ads_count: headerCounts.promoted_ads_count,
      pin_graph_seeds_count: headerCounts.pin_graph_seeds_count,
      header_counts: headerCounts,
      item_count: resolvedCount
    };
  }, { ttlMs: 20_000, forceRefresh: bypassCache, shouldCache: (val) => Boolean(val) });

  if (!cached) return null;
  return { ...cached };
}
