/**
 * src/http/edge-cache.mjs
 *
 * Extracted In-Memory SWR Edge Cache & Workspace-Scoped Invalidation Primitives (`< 140 LOC`).
 * Re-exported via `src/http/security-and-response.mjs` to keep modules cleanly `< 485 LOC`.
 */

import { TtlSingleflightCache } from '../lib/ttl-cache.mjs';
import { registerWorkspaceCache, invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';

const MAX_CACHE_ENTRIES = 512;
const MAX_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB hard LRU byte cap
const WS_PREFIX_RE = /^ws:([1-9]\d*):(.*)$/;

export function mapEdgePrefixToRegistryScopes(prefix) {
  const clean = String(prefix || '').replace(/^ws:\d+:/, '').trim().toLowerCase();
  if (!clean) return null;
  if (clean.startsWith('workspaces:settings')) return ['workspace_settings'];
  if (clean.startsWith('workspaces')) return ['workspaces', 'workspace_settings'];
  if (clean.startsWith('domains')) return ['domains'];
  if (clean.startsWith('creators') || clean.startsWith('pinarchive')) return ['creators'];
  if (clean.startsWith('search:autocomplete') || clean.startsWith('search')) return ['search'];
  if (clean.startsWith('pins') || clean.startsWith('pin:')) return ['pins', 'visual_lens'];
  if (clean.startsWith('visual')) return ['visual_lens'];
  if (clean.startsWith('keywords')) return ['keywords'];
  if (clean.startsWith('folders')) return ['folders'];
  if (clean.startsWith('pulse')) return ['pulse'];
  if (clean.startsWith('newborn')) return ['newborn'];
  if (clean.startsWith('watchlist')) return ['watchlist'];
  if (clean.startsWith('taxonomy')) return ['taxonomy'];
  if (clean.startsWith('trends')) return ['trends'];
  return [];
}

function resolveEdgeKeyEpochScopes(key) {
  const mapped = mapEdgePrefixToRegistryScopes(key);
  if (!Array.isArray(mapped) || mapped.length === 0) return ['edge'];
  const scopes = new Set(mapped);
  if (scopes.has('keywords')) scopes.add('taxonomy');
  if (scopes.has('folders')) { scopes.add('taxonomy'); scopes.add('newborn'); scopes.add('domains'); }
  if (scopes.has('pins')) { scopes.add('taxonomy'); scopes.add('watchlist'); scopes.add('domains'); scopes.add('creators'); }
  if (scopes.has('creators')) scopes.add('watchlist');
  if (scopes.has('pulse')) { scopes.add('newborn'); scopes.add('domains'); }
  if (scopes.has('newborn')) { scopes.add('workspace_settings'); scopes.add('folders'); }
  if (scopes.has('trends')) scopes.add('taxonomy');
  return Array.from(scopes);
}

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
  const edgeCache = registerWorkspaceCache(
    'edgeCache',
    new TtlSingleflightCache({
      maxEntries: MAX_CACHE_ENTRIES,
      maxBytes: MAX_CACHE_BYTES,
      defaultTtlMs: 15_000,
      defaultStaleMs: 60_000
    }),
    {
      scope: 'edge',
      workspaceScoped: true,
      scopeResolver: (key) => resolveEdgeKeyEpochScopes(key)
    }
  );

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
      invalidateWorkspaceCaches(wid);
      return Promise.resolve();
    }
    const scopes = new Set();
    let fullWorkspace = false;
    for (const prefix of prefixes) {
      const str = typeof prefix === 'string' ? prefix : '';
      const wsMatch = WS_PREFIX_RE.exec(str);
      if (!str || (wsMatch && !wsMatch[2])) {
        fullWorkspace = true;
        continue;
      }
      edgeCache.invalidateWorkspace(wid, str);
      const mapped = mapEdgePrefixToRegistryScopes(str);
      if (mapped === null) {
        fullWorkspace = true;
      } else {
        for (const s of mapped) scopes.add(s);
      }
    }
    if (fullWorkspace) {
      invalidateWorkspaceCaches(wid);
    } else if (scopes.size > 0) {
      invalidateWorkspaceCaches(wid, { scopes });
    }
    return Promise.resolve();
  }

  async function invalidateEdgeCache(...prefixes) {
    if (!prefixes || prefixes.length === 0) {
      invalidateWorkspaceCaches(null);
      return Promise.resolve();
    }
    const storeWsId = Number(requestContextStorage?.getStore?.()?.workspaceId);
    const hasActiveWorkspace = Number.isInteger(storeWsId) && storeWsId > 0;
    for (const prefix of prefixes) {
      if (prefix === undefined || prefix === null || prefix === '') {
        invalidateWorkspaceCaches(null);
        continue;
      }
      const str = String(prefix);
      const wsMatch = WS_PREFIX_RE.exec(str);
      if (wsMatch) {
        const parsedWid = Number(wsMatch[1]);
        const tail = wsMatch[2];
        if (!tail) {
          invalidateWorkspaceCaches(parsedWid);
        } else {
          edgeCache.invalidateWorkspace(parsedWid, tail);
          const mapped = mapEdgePrefixToRegistryScopes(tail);
          if (mapped === null) {
            invalidateWorkspaceCaches(parsedWid);
          } else if (Array.isArray(mapped) && mapped.length > 0) {
            invalidateWorkspaceCaches(parsedWid, { scopes: mapped });
          }
        }
        continue;
      }
      if (hasActiveWorkspace && !str.startsWith('ws:')) {
        edgeCache.invalidateWorkspace(storeWsId, str);
        const mapped = mapEdgePrefixToRegistryScopes(str);
        if (Array.isArray(mapped) && mapped.length > 0) {
          invalidateWorkspaceCaches(storeWsId, { scopes: mapped });
        }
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
