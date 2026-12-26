/**
 * src/modules/newborn/run-read-cache.mjs
 *
 * Layer-4 Short-TTL Singleflight Read Cache for `newborn_runs` Single-Run Polls
 * and Paginated Run Listings (`<= 100 NL`, 0 Tarjan SCCs, strict workspace isolation).
 * Registered with `scope: 'newborn'` so workspace/edge invalidation evicts automatically.
 */

import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { registerWorkspaceCache } from '../../lib/cache-registry.mjs';
import { getSqlInstanceTag } from '../../lib/sql-guards.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';

const MB = 1024 * 1024;
const NEWBORN_RUN_READ_TTL_MS = 4_000;
const NEWBORN_RUNS_LIST_TTL_MS = 5_000;

const newbornRunReadCache = registerWorkspaceCache(
  'newbornRunReadCache',
  new TtlSingleflightCache({
    maxEntries: 256,
    maxBytes: 2 * MB,
    defaultTtlMs: NEWBORN_RUN_READ_TTL_MS
  }),
  {
    scope: 'newborn',
    epochScopes: ['newborn'],
    workspaceScoped: true
  }
);

const newbornRunsListCache = registerWorkspaceCache(
  'newbornRunsListCache',
  new TtlSingleflightCache({
    maxEntries: 256,
    maxBytes: 4 * MB,
    defaultTtlMs: NEWBORN_RUNS_LIST_TTL_MS
  }),
  {
    scope: 'newborn',
    epochScopes: ['newborn'],
    workspaceScoped: true
  }
);

export async function getCachedNewbornRun(sql, { runId, workspaceId = null, lite = false }, fetcher) {
  const rid = parseStrictPositiveInt(runId);
  const wid = parseStrictPositiveInt(workspaceId);
  if (rid === null || wid === null) return await fetcher();
  const key = `ws:${wid}:run:${rid}:lite:${lite ? 1 : 0}:sql:${getSqlInstanceTag(sql)}`;
  return await newbornRunReadCache.getOrFetch(key, fetcher, {
    ttlMs: NEWBORN_RUN_READ_TTL_MS,
    workspaceId: wid,
    shouldCache: (val) => val !== undefined && val !== null
  });
}

export async function getCachedNewbornRunsList(sql, { workspaceId, folderId = null, limit, offset }, fetcher) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (wid === null) return await fetcher();
  const fid = parseStrictPositiveInt(folderId);
  const key = `ws:${wid}:runs:list:f:${fid ?? 'all'}:l:${limit}:o:${offset}:sql:${getSqlInstanceTag(sql)}`;
  return await newbornRunsListCache.getOrFetch(key, fetcher, {
    ttlMs: NEWBORN_RUNS_LIST_TTL_MS,
    workspaceId: wid,
    shouldCache: (val) => Boolean(val && Array.isArray(val.runs))
  });
}

/**
 * Invalidates cached `newborn_runs` detail entries (matching `runIdOrIds` across any
 * workspace key) and workspace run-list pages immediately on write/cancel/finalize/delete.
 */
export function invalidateNewbornRunCache(runIdOrIds = null, workspaceId = null) {
  const wid = parseStrictPositiveInt(workspaceId);
  const ids = Array.isArray(runIdOrIds)
    ? runIdOrIds.map((id) => parseStrictPositiveInt(id)).filter((n) => n !== null)
    : (() => {
        const single = parseStrictPositiveInt(runIdOrIds);
        return single !== null ? [single] : [];
      })();

  if (ids.length > 0) {
    const markers = ids.map((id) => `:run:${id}:`);
    newbornRunReadCache.deleteKeysMatching((k) => markers.some((m) => k.includes(m)));
  } else if (wid !== null) {
    newbornRunReadCache.invalidateWorkspace(wid, '');
  } else {
    newbornRunReadCache.invalidate('');
  }

  if (wid !== null) newbornRunsListCache.invalidateWorkspace(wid, '');
  else newbornRunsListCache.invalidate('');
}
