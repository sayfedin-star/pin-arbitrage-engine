/**
 * src/http/edge-cache.mjs
 *
 * Extracted In-Memory SWR Edge Cache & Workspace-Scoped Invalidation Primitives (`< 140 LOC`).
 * Re-exported via `src/http/security-and-response.mjs` to keep modules cleanly `< 485 LOC`.
 */

import { TtlSingleflightCache } from '../lib/ttl-cache.mjs';

const MAX_CACHE_ENTRIES = 512;
const MAX_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB hard LRU byte cap

const CASE_INSENSITIVE_CACHE_KEYS = new Set([
  'domain',
  'clean_domain',
  'keyword',
  'canonical_keyword',
  'slug',
  'q',
  'query',
  'search',
  'username',
  'creator',
  'account',
  'sort',
  'order',
  'status',
  'stage',
  'types',
  'sweep_mode',
  'topic'
]);

const isEdgePayloadCacheable = (fresh) => Boolean(
  fresh &&
  fresh.success !== false &&
  !fresh.degraded &&
  !fresh._degraded &&
  !fresh.is_degraded
);

export function createEdgeCachePrimitives({ requestContextStorage, redactSecrets, safeWaitUntil }) {
  const edgeCache = new TtlSingleflightCache({
    maxEntries: MAX_CACHE_ENTRIES,
    maxBytes: MAX_CACHE_BYTES,
    defaultTtlMs: 15_000,
    defaultStaleMs: 60_000
  });

  function buildCanonicalCacheKey(prefix, params = {}) {
    const normalizedParams = (params instanceof URLSearchParams || (params && typeof params.entries === 'function' && typeof params.get === 'function'))
      ? Object.fromEntries(params.entries())
      : (params && typeof params === 'object' ? params : {});
    const storeWsId = requestContextStorage?.getStore?.()?.workspaceId;
    const rawWsId = normalizedParams.workspaceId ?? normalizedParams.workspace_id ?? storeWsId;
    const parsedWsId = Number(rawWsId);
    const effectivePrefix = (
      Number.isInteger(parsedWsId) &&
      parsedWsId > 0 &&
      !String(prefix || '').startsWith('ws:')
    )
      ? `ws:${parsedWsId}:${prefix}`
      : prefix;

    const sortedEntries = Object.entries(normalizedParams)
      .filter(([_, v]) => v !== undefined && v !== null && v !== '')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => {
        const trimmed = String(v).trim();
        const normalizedVal = CASE_INSENSITIVE_CACHE_KEYS.has(String(k).toLowerCase())
          ? trimmed.toLowerCase()
          : trimmed;
        return `${encodeURIComponent(k)}=${encodeURIComponent(normalizedVal)}`;
      });
    return sortedEntries.length > 0 ? `${effectivePrefix}?${sortedEntries.join('&')}` : effectivePrefix;
  }

  async function getCachedOrFetch(key, fetcher, ttlMs = 15000, staleMs = 60000, { forceRefresh = false, timeoutMs = 18000 } = {}) {
    return await edgeCache.getOrFetch(key, fetcher, {
      ttlMs,
      staleMs,
      forceRefresh,
      timeoutMs,
      shouldCache: isEdgePayloadCacheable,
      onSwrError: (swrErr, k) => {
        console.warn(
          `[getCachedOrFetch] Background SWR revalidation failed for "${k}":`,
          redactSecrets(swrErr?.message || String(swrErr))
        );
      },
      onBackgroundPromise: (revalPromise, k) => {
        const store = requestContextStorage?.getStore?.();
        const ctx = store?.ctx;
        if (ctx && typeof ctx.waitUntil === 'function') {
          safeWaitUntil(ctx, revalPromise, `swr_revalidate_${k}`);
        }
      }
    });
  }

  async function invalidateWorkspaceEdgeCache(workspaceId, ...prefixes) {
    const wid = Number(workspaceId);
    if (!Number.isInteger(wid) || wid <= 0) {
      return invalidateEdgeCache(...prefixes);
    }
    if (!prefixes || prefixes.length === 0) {
      edgeCache.invalidateWorkspace(wid, '');
      return Promise.resolve();
    }
    for (const prefix of prefixes) {
      edgeCache.invalidateWorkspace(wid, typeof prefix === 'string' ? prefix : '');
    }
    return Promise.resolve();
  }

  async function invalidateEdgeCache(...prefixes) {
    if (!prefixes || prefixes.length === 0) {
      edgeCache.invalidate('');
      return Promise.resolve();
    }
    const storeWsId = Number(requestContextStorage?.getStore?.()?.workspaceId);
    const hasActiveWorkspace = Number.isInteger(storeWsId) && storeWsId > 0;
    for (const prefix of prefixes) {
      if (prefix === undefined || prefix === null || prefix === '') {
        edgeCache.invalidate('');
        continue;
      }
      const str = String(prefix);
      if (hasActiveWorkspace && !str.startsWith('ws:')) {
        edgeCache.invalidateWorkspace(storeWsId, str);
      } else {
        edgeCache.invalidate(str);
      }
    }
    return Promise.resolve();
  }

  return {
    buildCanonicalCacheKey,
    getCachedOrFetch,
    invalidateWorkspaceEdgeCache,
    invalidateEdgeCache
  };
}
