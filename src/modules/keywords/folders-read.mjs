/**
 * src/modules/keywords/folders-read.mjs
 *
 * Extracted Campaign / Project Folder read queries (`listFoldersLite`, `listFolders`, `getFolder`)
 * and row formatter (`< 485 LOC`). Re-exported via `folders-crud.mjs`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { buildCanonicalCacheKey, safeWaitUntil } from '../../http/security-and-response.mjs';
import { foldersListCache, folderDetailCache } from '../../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { querySingleFolderWithCounts } from './folders-read-sql.mjs';
import {
  parseFoldersHubQueryOptions,
  queryFoldersHubSnapshot,
  querySingleFolderSummarySnapshot
} from './folders-read-hub-sql.mjs';
import {
  formatFolderRow,
  projectSlimFolderSelector,
  mapHubFolderRow
} from './folders-read-format.mjs';
import {
  upsertFolderSummaryStatsRow,
  refreshFolderSummaryStats,
  scheduleBackgroundFolderSummaryRefresh
} from './folder-summary-stats.mjs';

export { formatFolderRow };

const INLINE_SELF_HEAL_MAX_DIRTY = 5;
const FOLDER_DETAIL_TTL_MS = 5 * 60 * 1000;
const FOLDER_DETAIL_STALE_MS = 15 * 60 * 1000;
const inFlightFolderDetailRefreshes = new Map();

export async function listFoldersLite(sql, { projectId = 'default', workspaceId = DEFAULT_WORKSPACE_ID, bypassCache = false } = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanProject = String(projectId || 'default');
  const cacheKey = buildCanonicalCacheKey(`ws:${wid}:list:lite`, {
    sql: getSqlInstanceTag(sql),
    project: cleanProject
  });
  const list = await foldersListCache.getOrFetch(cacheKey, async () => {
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
      )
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
        COALESCE(fss.pin_graph_seeds_count, 0)::int AS pin_graph_seeds_count
      FROM keyword_folders f
      LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
      LEFT JOIN kw_counts kw ON kw.folder_id = f.id
      LEFT JOIN cr_counts cr ON cr.folder_id = f.id
      LEFT JOIN folder_summary_stats fss
        ON fss.workspace_id = f.workspace_id AND fss.folder_id = f.id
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
  const cacheKey = buildCanonicalCacheKey(`ws:${wid}:list:selector`, {
    sql: getSqlInstanceTag(sql),
    project: cleanProject
  });
  const list = await foldersListCache.getOrFetch(cacheKey, async () => {
    const lite = await listFoldersLite(sql, { projectId: cleanProject, workspaceId: wid, bypassCache });
    return lite.map(projectSlimFolderSelector).filter(Boolean);
  }, { ttlMs: 30_000, forceRefresh: bypassCache });

  return Array.isArray(list) ? list.map((f) => ({ ...f })) : [];
}

export async function listFolders(sql, {
  projectId = 'default',
  workspaceId = DEFAULT_WORKSPACE_ID,
  bypassCache = false,
  q = '',
  search = '',
  sort = '',
  sortDir = '',
  sort_dir = '',
  dir = '',
  limit = null,
  page = null,
  offset = null,
  includeMeta = false,
  scheduleBackground = true
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanProject = String(projectId || 'default');
  const opts = parseFoldersHubQueryOptions({ q, search, sort, sortDir, sort_dir, dir, limit, page, offset });
  const cacheKey = buildCanonicalCacheKey(`ws:${wid}:list:hub`, {
    sql: getSqlInstanceTag(sql),
    project: cleanProject,
    sort: opts.sort,
    dir: opts.sortDir,
    limit: opts.limit,
    offset: opts.offset,
    q: opts.q.toLowerCase()
  });

  const result = await foldersListCache.getOrFetch(cacheKey, async () => {
    let snap = await queryFoldersHubSnapshot(sql, {
      projectId: cleanProject,
      wid,
      q: opts.q,
      sort: opts.sort,
      sortDir: opts.sortDir,
      limit: opts.limit,
      offset: opts.offset
    });
    let statsRefreshing = false;

    if (snap.dirtyIds.length > 0 && snap.dirtyIds.length <= INLINE_SELF_HEAL_MAX_DIRTY) {
      await refreshFolderSummaryStats(sql, wid, snap.dirtyIds, { chunkSize: 10 });
      snap = await queryFoldersHubSnapshot(sql, {
        projectId: cleanProject,
        wid,
        q: opts.q,
        sort: opts.sort,
        sortDir: opts.sortDir,
        limit: opts.limit,
        offset: opts.offset
      });
    } else if (snap.dirtyIds.length > INLINE_SELF_HEAL_MAX_DIRTY) {
      statsRefreshing = true;
      if (scheduleBackground !== false) {
        scheduleBackgroundFolderSummaryRefresh(sql, wid, snap.dirtyIds, { chunkSize: 10 });
      }
    }

    const folders = snap.rows.map((r) => mapHubFolderRow(r, wid));
    const total = Math.max(folders.length, Number(snap.total || 0));
    const totalPages = Math.max(1, Math.ceil(total / opts.limit));
    const totalKeywordsCount = snap.wsTotalKeywords != null
      ? snap.wsTotalKeywords
      : folders.reduce((acc, f) => acc + Number(f.keyword_count || 0), 0);

    return {
      folders,
      total,
      limit: opts.limit,
      offset: opts.offset,
      page: opts.page,
      total_pages: totalPages,
      has_more: (opts.offset + folders.length) < total,
      sort: opts.sort,
      sort_dir: opts.sortDir,
      q: opts.q,
      stats_refreshing: statsRefreshing,
      total_keywords_count: totalKeywordsCount
    };
  }, {
    ttlMs: 30_000,
    forceRefresh: bypassCache,
    shouldCache: (val) => Boolean(val && val.stats_refreshing !== true)
  });

  const clonedFolders = Array.isArray(result?.folders) ? result.folders.map((f) => ({ ...f })) : [];
  if (!includeMeta) return clonedFolders;
  return { ...result, folders: clonedFolders };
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

function formatFolderDetailObject(row, wid) {
  const resolvedCount = Number(row.keyword_count ?? row.item_count ?? 0);
  return {
    ...mapHubFolderRow(row, wid, { keyword_count: resolvedCount }),
    item_count: resolvedCount
  };
}

function scheduleBackgroundFolderDetailRefresh(sql, wid, fid, cacheKey) {
  if (!sql || typeof sql !== 'function') return false;
  if (typeof sql.savepoint === 'function' && typeof sql.begin !== 'function') return false;
  const flightKey = `${getSqlInstanceTag(sql)}:${wid}:f:${fid}`;
  const existing = inFlightFolderDetailRefreshes.get(flightKey);
  if (existing) {
    existing.rerunPending = true;
    return false;
  }

  const state = { rerunPending: false };
  inFlightFolderDetailRefreshes.set(flightKey, state);

  const runRefresh = async () => {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const epochSnapshot = folderDetailCache.captureEpochSnapshot(cacheKey);
        const folder = await querySingleFolderWithCounts(sql, { fid, wid });
        if (!folder) {
          folderDetailCache.delete(cacheKey);
          break;
        }
        await upsertFolderSummaryStatsRow(sql, wid, folder, folder._snap_dirty_version ?? 1);
        const formatted = formatFolderDetailObject(folder, wid);
        if (folderDetailCache.isEpochSnapshotValid(cacheKey, epochSnapshot)) {
          folderDetailCache.set(cacheKey, formatted, {
            ttlMs: FOLDER_DETAIL_TTL_MS,
            staleMs: FOLDER_DETAIL_STALE_MS,
            epochSnapshot
          });
        } else {
          folderDetailCache.delete(cacheKey);
        }
        foldersListCache.invalidateWorkspace?.(wid, '');
        if (!state.rerunPending) break;
        state.rerunPending = false;
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[folders-read] Background folder detail SWR warning (ws=${wid}, fid=${fid}):`, err?.message || err);
    } finally {
      if (inFlightFolderDetailRefreshes.get(flightKey) === state) {
        inFlightFolderDetailRefreshes.delete(flightKey);
      }
    }
  };

  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;
  safeWaitUntil(storeCtx, runRefresh, `folderDetailSwr:ws${wid}:f${fid}`);
  return true;
}

export async function getFolder(sql, folderId, { workspaceId = DEFAULT_WORKSPACE_ID, bypassCache = false } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) return null;
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cacheKey = `ws:${wid}:folder:${fid}:sql:${getSqlInstanceTag(sql)}`;
  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;

  const cached = await folderDetailCache.getOrFetch(cacheKey, async () => {
    const snap = await querySingleFolderSummarySnapshot(sql, { fid, wid });
    if (!snap) return null;
    const formatted = formatFolderDetailObject(snap.row, wid);
    if (snap.isDirty || !snap.hasSummaryRow) {
      scheduleBackgroundFolderDetailRefresh(sql, wid, fid, cacheKey);
      return { ...formatted, _staleSnapshot: true };
    }
    return formatted;
  }, {
    ttlMs: FOLDER_DETAIL_TTL_MS,
    staleMs: FOLDER_DETAIL_STALE_MS,
    forceRefresh: bypassCache,
    shouldCache: (val) => Boolean(val && val._staleSnapshot !== true),
    onBackgroundPromise: (p) => safeWaitUntil(storeCtx, () => p, `folderDetailCacheSwr:ws${wid}:f${fid}`),
    onSwrError: (err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[folders-read] folderDetailCache SWR warning (ws=${wid}, fid=${fid}):`, err?.message || err);
    }
  });

  if (!cached) return null;
  const cleanFolder = { ...cached };
  delete cleanFolder._staleSnapshot;
  return cleanFolder;
}
