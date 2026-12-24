/**
 * src/modules/keywords/folder-summary-stats.mjs
 *
 * Canonical Materialized Summary Stats Engine (`public.folder_summary_stats`) for the
 * globally sorted, zero-drift `/campaigns` Hub (< 250 ms at 50–500 campaigns):
 * - Linearizable `dirty_version` / `synced_version` MVCC concurrency guard (immune to PG16
 *   `NOW()` transaction-start inversion and slow-reader ABA stale overwrites)
 * - 100% PG16 HOT updates on PK `(workspace_id, folder_id)` (0 secondary indexes, fillfactor=80)
 * - Deterministic `ORDER BY folder_id ASC` lock ordering & mandatory `jsonbParam(sql, val)` OID 3802
 * - Single-flight per-workspace bounded background chunked refresh (`chunkSize = 10`)
 */

import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { safeWaitUntil } from '../../http/security-and-response.mjs';
import { setFolderSummaryDirtyHook } from '../../lib/cache-invalidation.mjs';
import { bumpWorkspaceScopeEpoch } from '../../lib/cache-epochs.mjs';
import { foldersListCache, folderDetailCache } from '../../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { queryFoldersListWithCounts } from './folders-read-sql.mjs';

const DEFAULT_CHUNK_SIZE = 10;
const MAX_CHUNK_SIZE = 50;
function evictFolderSummaryMemoryCaches(wid, folderIds, { bumpEpoch = false } = {}) {
  const cleanWid = wid === null || wid === undefined ? null : parsePositiveWorkspaceId(wid);
  const cleanFids = normalizeFolderIdList(folderIds);
  if (cleanWid !== null) {
    if (cleanFids && cleanFids.length > 0) {
      for (const fid of cleanFids) {
        const pfx = `ws:${cleanWid}:folder:${fid}`;
        folderDetailCache.delete?.(pfx);
        folderDetailCache.invalidate?.(`${pfx}:`);
      }
      if (bumpEpoch) bumpWorkspaceScopeEpoch(cleanWid, cleanFids.map((fid) => `folder_f_${fid}`));
    } else {
      folderDetailCache.invalidate?.(`ws:${cleanWid}:folder:`);
      if (bumpEpoch) bumpWorkspaceScopeEpoch(cleanWid, ['folders_ws']);
    }
    foldersListCache.invalidateWorkspace?.(cleanWid, '');
  } else {
    folderDetailCache.invalidate?.('');
    foldersListCache.invalidate?.('');
    if (bumpEpoch) bumpWorkspaceScopeEpoch(null, ['folders', 'folders_ws']);
  }
}

const inFlightWorkspaceRefreshes = new Map();

function normalizeFolderIdList(folderIds) {
  if (folderIds === null || folderIds === undefined) return null;
  const raw = Array.isArray(folderIds) || folderIds instanceof Set ? Array.from(folderIds) : [folderIds];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = parseStrictPositiveInt(item);
    if (id !== null && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.sort((a, b) => a - b);
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function normalizeKeywordsPreview(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (_) { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = parseStrictPositiveInt(item.id);
    const keyword = typeof item.keyword === 'string' ? item.keyword : String(item.keyword || '');
    if (!keyword && !id) continue;
    out.push({ ...(id ? { id } : {}), keyword });
    if (out.length >= 3) break;
  }
  return out;
}

function normalizeSummaryRecord(row, snapVer) {
  const fid = parseStrictPositiveInt(row?.id ?? row?.folder_id);
  if (!fid) return null;
  const parsedSnap = Number(snapVer ?? row?._snap_dirty_version);
  const safeSnapVer = Number.isSafeInteger(parsedSnap) && parsedSnap >= 1 ? parsedSnap : 1;
  return {
    folder_id: fid,
    keyword_count: toNonNegInt(row?.keyword_count ?? row?.item_count),
    creator_count: toNonNegInt(row?.creator_count),
    pinned_domain_count: toNonNegInt(row?.pinned_domain_count),
    unique_pins_count: toNonNegInt(row?.unique_pins_count ?? row?.pin_count ?? row?.total_unique_pins),
    active_pins_count: toNonNegInt(row?.active_pins_count),
    vault_pins_count: toNonNegInt(row?.vault_pins_count),
    newborn_inbox_count: toNonNegInt(row?.newborn_inbox_count),
    domain_count: toNonNegInt(row?.domain_count),
    discovered_creator_count: toNonNegInt(row?.discovered_creator_count),
    taxonomy_terms_count: toNonNegInt(row?.taxonomy_terms_count),
    promoted_ads_count: toNonNegInt(row?.promoted_ads_count),
    pin_graph_seeds_count: toNonNegInt(row?.pin_graph_seeds_count),
    keywords_preview: normalizeKeywordsPreview(row?.keywords_preview),
    snap_ver: safeSnapVer
  };
}

/**
 * Post-commit dirty-version bump on `public.folder_summary_stats` (100% PG16 HOT on PK).
 * Inserts `dirty_version = 2, synced_version = 0` for folders not yet materialized so an
 * in-flight first refresh with `snap_ver = 1` remains strictly dirty (`1 < 2`).
 */
export async function markFolderSummaryDirty(sql, wid = null, folderIds = null) {
  if (!sql || typeof sql !== 'function') return { marked: 0 };
  const cleanWid = wid === null || wid === undefined ? null : parsePositiveWorkspaceId(wid);
  if (wid !== null && wid !== undefined && cleanWid === null) return { marked: 0 };
  const cleanFids = normalizeFolderIdList(folderIds);
  if (Array.isArray(cleanFids) && cleanFids.length === 0) return { marked: 0 };

  const rows = cleanWid !== null && cleanFids !== null
    ? await sql`
        INSERT INTO folder_summary_stats (workspace_id, folder_id, dirty_version, synced_version, refreshed_at)
        SELECT kf.workspace_id, kf.id, 2::bigint, 0::bigint, NOW()
        FROM keyword_folders kf
        WHERE kf.workspace_id = ${cleanWid}
          AND kf.id = ANY(${cleanFids}::int[])
        ORDER BY kf.workspace_id ASC, kf.id ASC
        ON CONFLICT (workspace_id, folder_id) DO UPDATE SET
          dirty_version = folder_summary_stats.dirty_version + 1
        RETURNING folder_id;
      `
    : cleanWid !== null
      ? await sql`
          INSERT INTO folder_summary_stats (workspace_id, folder_id, dirty_version, synced_version, refreshed_at)
          SELECT kf.workspace_id, kf.id, 2::bigint, 0::bigint, NOW()
          FROM keyword_folders kf
          WHERE kf.workspace_id = ${cleanWid}
          ORDER BY kf.workspace_id ASC, kf.id ASC
          ON CONFLICT (workspace_id, folder_id) DO UPDATE SET
            dirty_version = folder_summary_stats.dirty_version + 1
          RETURNING folder_id;
        `
      : await sql`
          INSERT INTO folder_summary_stats (workspace_id, folder_id, dirty_version, synced_version, refreshed_at)
          SELECT kf.workspace_id, kf.id, 2::bigint, 0::bigint, NOW()
          FROM keyword_folders kf
          ORDER BY kf.workspace_id ASC, kf.id ASC
          ON CONFLICT (workspace_id, folder_id) DO UPDATE SET
            dirty_version = folder_summary_stats.dirty_version + 1
          RETURNING folder_id;
        `;

  return { marked: Array.isArray(rows) ? rows.length : 0 };
}

/**
 * Write-through single-folder upsert into `public.folder_summary_stats` using the linearizable
 * `snap_ver` guard (`GET /api/folders/:id` <-> `/campaigns` Hub 100% parity).
 */
export async function upsertFolderSummaryStatsRow(sql, wid, row, snapVer = null) {
  if (!sql || typeof sql !== 'function') return false;
  const cleanWid = parsePositiveWorkspaceId(wid);
  const rec = normalizeSummaryRecord(row, snapVer);
  if (cleanWid === null || !rec) return false;

  await sql`
    INSERT INTO folder_summary_stats (
      workspace_id, folder_id,
      keyword_count, creator_count, pinned_domain_count,
      unique_pins_count, active_pins_count, vault_pins_count, newborn_inbox_count,
      domain_count, discovered_creator_count, taxonomy_terms_count,
      promoted_ads_count, pin_graph_seeds_count, keywords_preview,
      dirty_version, synced_version, refreshed_at
    )
    SELECT
      kf.workspace_id, kf.id,
      ${rec.keyword_count}::int, ${rec.creator_count}::int, ${rec.pinned_domain_count}::int,
      ${rec.unique_pins_count}::int, ${rec.active_pins_count}::int, ${rec.vault_pins_count}::int, ${rec.newborn_inbox_count}::int,
      ${rec.domain_count}::int, ${rec.discovered_creator_count}::int, ${rec.taxonomy_terms_count}::int,
      ${rec.promoted_ads_count}::int, ${rec.pin_graph_seeds_count}::int, ${jsonbParam(sql, rec.keywords_preview)},
      ${rec.snap_ver}::bigint, ${rec.snap_ver}::bigint, NOW()
    FROM keyword_folders kf
    WHERE kf.workspace_id = ${cleanWid}
      AND kf.id = ${rec.folder_id}
    ON CONFLICT (workspace_id, folder_id) DO UPDATE SET
      keyword_count = EXCLUDED.keyword_count, creator_count = EXCLUDED.creator_count,
      pinned_domain_count = EXCLUDED.pinned_domain_count, unique_pins_count = EXCLUDED.unique_pins_count,
      active_pins_count = EXCLUDED.active_pins_count, vault_pins_count = EXCLUDED.vault_pins_count,
      newborn_inbox_count = EXCLUDED.newborn_inbox_count, domain_count = EXCLUDED.domain_count,
      discovered_creator_count = EXCLUDED.discovered_creator_count, taxonomy_terms_count = EXCLUDED.taxonomy_terms_count,
      promoted_ads_count = EXCLUDED.promoted_ads_count, pin_graph_seeds_count = EXCLUDED.pin_graph_seeds_count,
      keywords_preview = EXCLUDED.keywords_preview,
      synced_version = GREATEST(folder_summary_stats.synced_version, EXCLUDED.synced_version),
      refreshed_at = NOW()
    WHERE EXCLUDED.synced_version >= folder_summary_stats.synced_version;
  `;
  return true;
}

async function upsertFolderSummaryStatsBatch(sql, cleanWid, records) {
  if (!Array.isArray(records) || records.length === 0) return 0;
  const sorted = [...records].sort((a, b) => a.folder_id - b.folder_id);
  const rows = await sql`
    WITH incoming AS (
      SELECT *
      FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS r(
        folder_id int, keyword_count int, creator_count int, pinned_domain_count int,
        unique_pins_count int, active_pins_count int, vault_pins_count int, newborn_inbox_count int,
        domain_count int, discovered_creator_count int, taxonomy_terms_count int,
        promoted_ads_count int, pin_graph_seeds_count int, keywords_preview jsonb, snap_ver bigint
      )
    )
    INSERT INTO folder_summary_stats (
      workspace_id, folder_id,
      keyword_count, creator_count, pinned_domain_count,
      unique_pins_count, active_pins_count, vault_pins_count, newborn_inbox_count,
      domain_count, discovered_creator_count, taxonomy_terms_count,
      promoted_ads_count, pin_graph_seeds_count, keywords_preview,
      dirty_version, synced_version, refreshed_at
    )
    SELECT
      kf.workspace_id, kf.id,
      inc.keyword_count, inc.creator_count, inc.pinned_domain_count,
      inc.unique_pins_count, inc.active_pins_count, inc.vault_pins_count, inc.newborn_inbox_count,
      inc.domain_count, inc.discovered_creator_count, inc.taxonomy_terms_count,
      inc.promoted_ads_count, inc.pin_graph_seeds_count,
      CASE WHEN jsonb_typeof(inc.keywords_preview) = 'array' THEN inc.keywords_preview ELSE '[]'::jsonb END,
      inc.snap_ver, inc.snap_ver, NOW()
    FROM incoming inc
    JOIN keyword_folders kf
      ON kf.workspace_id = ${cleanWid}
     AND kf.id = inc.folder_id
    ORDER BY kf.id ASC
    ON CONFLICT (workspace_id, folder_id) DO UPDATE SET
      keyword_count = EXCLUDED.keyword_count, creator_count = EXCLUDED.creator_count,
      pinned_domain_count = EXCLUDED.pinned_domain_count, unique_pins_count = EXCLUDED.unique_pins_count,
      active_pins_count = EXCLUDED.active_pins_count, vault_pins_count = EXCLUDED.vault_pins_count,
      newborn_inbox_count = EXCLUDED.newborn_inbox_count, domain_count = EXCLUDED.domain_count,
      discovered_creator_count = EXCLUDED.discovered_creator_count, taxonomy_terms_count = EXCLUDED.taxonomy_terms_count,
      promoted_ads_count = EXCLUDED.promoted_ads_count, pin_graph_seeds_count = EXCLUDED.pin_graph_seeds_count,
      keywords_preview = EXCLUDED.keywords_preview,
      synced_version = GREATEST(folder_summary_stats.synced_version, EXCLUDED.synced_version),
      refreshed_at = NOW()
    WHERE EXCLUDED.synced_version >= folder_summary_stats.synced_version
    RETURNING folder_id;
  `;
  return Array.isArray(rows) ? rows.length : sorted.length;
}

/**
 * Canonical chunked refresher reusing `queryFoldersSummaryCore` via `queryFoldersListWithCounts`.
 * Captures `snap_ver = dirty_version` BEFORE computing each chunk and upserts with linearizable
 * `synced_version = GREATEST(synced_version, EXCLUDED.synced_version)` + ABA guard.
 */
export async function refreshFolderSummaryStats(sql, wid, folderIds = null, { chunkSize = DEFAULT_CHUNK_SIZE, onlyDirty = false } = {}) {
  if (!sql || typeof sql !== 'function') {
    throw new TypeError('refreshFolderSummaryStats requires a valid SQL client.');
  }
  const cleanWid = parsePositiveWorkspaceId(wid);
  if (cleanWid === null) {
    throw Object.assign(new Error('Valid positive integer workspaceId is required for refreshFolderSummaryStats.'), { status: 400 });
  }
  const safeChunkSize = Math.max(1, Math.min(MAX_CHUNK_SIZE, Math.trunc(Number(chunkSize) || DEFAULT_CHUNK_SIZE)));

  let targetIds = normalizeFolderIdList(folderIds);
  if (targetIds === null) {
    const scopeRows = onlyDirty
      ? await sql`
          SELECT f.id::int AS id
          FROM keyword_folders f
          LEFT JOIN folder_summary_stats fss
            ON fss.workspace_id = f.workspace_id AND fss.folder_id = f.id
          WHERE f.workspace_id = ${cleanWid}
            AND (fss.folder_id IS NULL OR fss.synced_version < fss.dirty_version)
          ORDER BY f.id ASC;
        `
      : await sql`
          SELECT f.id::int AS id
          FROM keyword_folders f
          WHERE f.workspace_id = ${cleanWid}
          ORDER BY f.id ASC;
        `;
    targetIds = normalizeFolderIdList((Array.isArray(scopeRows) ? scopeRows : []).map((r) => r?.id)) || [];
  }

  if (targetIds.length === 0) {
    return { workspace_id: cleanWid, refreshed: 0, chunks: 0, folder_ids: [] };
  }

  let refreshed = 0;
  let chunks = 0;
  const refreshedIds = [];

  for (let i = 0; i < targetIds.length; i += safeChunkSize) {
    const chunkIds = targetIds.slice(i, i + safeChunkSize);
    chunks += 1;
    const verRows = await sql`
      SELECT fss.folder_id::int AS folder_id, fss.dirty_version::bigint AS dirty_version
      FROM folder_summary_stats fss
      WHERE fss.workspace_id = ${cleanWid}
        AND fss.folder_id = ANY(${chunkIds}::int[]);
    `;
    const snapVerByFolder = new Map();
    for (const vr of (Array.isArray(verRows) ? verRows : [])) {
      const fid = parseStrictPositiveInt(vr?.folder_id);
      const dv = Number(vr?.dirty_version);
      if (fid && Number.isSafeInteger(dv) && dv >= 1) snapVerByFolder.set(fid, dv);
    }

    const summaryRows = await queryFoldersListWithCounts(sql, { wid: cleanWid, folderIds: chunkIds });
    const records = (Array.isArray(summaryRows) ? summaryRows : [])
      .map((r) => normalizeSummaryRecord(r, snapVerByFolder.get(Number(r?.id)) ?? 1))
      .filter(Boolean);
    if (records.length > 0) {
      await upsertFolderSummaryStatsBatch(sql, cleanWid, records);
      refreshed += records.length;
      for (const rec of records) refreshedIds.push(rec.folder_id);
    }
  }

  return {
    workspace_id: cleanWid,
    refreshed,
    chunks,
    folder_ids: refreshedIds
  };
}

/**
 * Single-flight bounded background chunked refresh per `(sqlInstance, workspaceId)`.
 * Never spawns duplicate concurrent refreshes for the same workspace and never leaks unhandled rejections.
 */
export function scheduleBackgroundFolderSummaryRefresh(sql, wid, dirtyFolderIds = null, { chunkSize = DEFAULT_CHUNK_SIZE } = {}) {
  const cleanWid = parsePositiveWorkspaceId(wid);
  if (!sql || typeof sql !== 'function' || cleanWid === null) return false;
  // Never spawn an un-awaited background refresh on a reserved transaction handle (`tx` has `.savepoint`, no `.begin`)
  if (typeof sql.savepoint === 'function' && typeof sql.begin !== 'function') return false;
  const flightKey = `${getSqlInstanceTag(sql)}:${cleanWid}`;
  const existing = inFlightWorkspaceRefreshes.get(flightKey);
  if (existing) {
    existing.rerunPending = true;
    return false;
  }

  const state = { rerunPending: false };
  inFlightWorkspaceRefreshes.set(flightKey, state);
  const initialIds = normalizeFolderIdList(dirtyFolderIds);

  const runRefresh = async () => {
    try {
      const refreshedSet = new Set();
      const firstRes = await refreshFolderSummaryStats(sql, cleanWid, initialIds && initialIds.length > 0 ? initialIds : null, {
        chunkSize,
        onlyDirty: !(initialIds && initialIds.length > 0)
      });
      for (const fid of (firstRes?.folder_ids || [])) refreshedSet.add(fid);
      if (state.rerunPending) {
        state.rerunPending = false;
        const secondRes = await refreshFolderSummaryStats(sql, cleanWid, null, { chunkSize, onlyDirty: true });
        for (const fid of (secondRes?.folder_ids || [])) refreshedSet.add(fid);
      }
      if (refreshedSet.size > 0) evictFolderSummaryMemoryCaches(cleanWid, refreshedSet);
      else foldersListCache.invalidateWorkspace?.(cleanWid, '');
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[folder-summary-stats] Background refresh warning (ws=${cleanWid}):`, err?.message || err);
    } finally {
      if (inFlightWorkspaceRefreshes.get(flightKey) === state) {
        inFlightWorkspaceRefreshes.delete(flightKey);
      }
    }
  };

  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;
  safeWaitUntil(storeCtx, runRefresh, `folderSummaryRefresh:ws${cleanWid}`);
  return true;
}

// Register single cache-invalidation chokepoint hook (Layer 4 -> Layer 1 downward; 0 SCC cycles)
setFolderSummaryDirtyHook(({ workspaceId, folderIds, sql: explicitSql }) => {
  const store = globalThis.__requestContextStorage?.getStore?.();
  const dbSql = (explicitSql && typeof explicitSql === 'function')
    ? explicitSql
    : (store?.sql && typeof store.sql === 'function' ? store.sql : null);
  if (!dbSql) return;
  const runDirty = async () => {
    try {
      await markFolderSummaryDirty(dbSql, workspaceId ?? null, folderIds ?? null);
      evictFolderSummaryMemoryCaches(workspaceId ?? null, folderIds ?? null, { bumpEpoch: true });
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[folder-summary-stats] Cache-invalidation dirty hook warning:', err?.message || err);
    }
  };
  safeWaitUntil(store?.ctx || null, runDirty, 'folderSummaryDirtyHook');
});
