/**
 * src/http/edge-cache.mjs
 *
 * Extracted In-Memory SWR Edge Cache & Workspace-Scoped Invalidation Primitives (`< 140 LOC`).
 * Re-exported via `src/http/security-and-response.mjs` to keep modules cleanly `< 485 LOC`.
 */

import { TtlSingleflightCache } from '../lib/ttl-cache.mjs';
import { getEdgePrefixesForScope } from '../lib/cache-epochs.mjs';
import { registerWorkspaceCache, invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';

const MAX_CACHE_ENTRIES = 2048;
const MAX_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB hard LRU byte cap
const WS_PREFIX_RE = /^ws:([1-9]\d*):(.*)$/;

function mapEdgePrefixToRegistryScopes(prefix) {
  const clean = String(prefix || '').replace(/^ws:\d+:/, '').trim().toLowerCase();
  if (!clean) return null;
  if (clean.startsWith('workspaces:settings') || clean === 'workspace_settings' || clean.startsWith('workspace_settings:') || clean === 'settings' || clean.startsWith('settings:')) {
    return ['workspace_settings'];
  }
  if (clean.startsWith('workspaces')) return ['workspaces'];
  if (clean.startsWith('domains')) return ['domains'];
  if (clean.startsWith('creators') || clean.startsWith('pinarchive')) return ['creators'];
  if (clean.startsWith('search:autocomplete') || clean.startsWith('search')) return ['search'];
  if (clean.startsWith('pins') || clean.startsWith('pin:')) return ['pins'];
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
  if (scopes.has('search')) {
    scopes.add('creators');
    scopes.add('domains');
    scopes.add('keywords');
    scopes.add('folders');
    scopes.add('pins');
  }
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
      maxKeyEpochs: MAX_CACHE_ENTRIES,
      maxPrefixEpochs: MAX_CACHE_ENTRIES * 2,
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

  function flattenPrefixArgs(args) {
    const out = [];
    for (const item of args) {
      if (Array.isArray(item) || item instanceof Set) {
        for (const sub of item) out.push(sub);
      } else {
        out.push(item);
      }
    }
    return out;
  }

  async function invalidateWorkspaceEdgeCache(workspaceId, ...prefixes) {
    const isAllSentinel = typeof workspaceId === 'string' && workspaceId.trim().toLowerCase() === 'all';
    const wid = isAllSentinel ? NaN : Number(workspaceId);
    if (!Number.isInteger(wid) || wid <= 0) {
      return invalidateEdgeCache(...prefixes);
    }
    if (!prefixes || prefixes.length === 0) {
      invalidateWorkspaceCaches(wid);
      return Promise.resolve();
    }
    const flatPrefixes = flattenPrefixArgs(prefixes);
    if (flatPrefixes.length === 0) return Promise.resolve();
    const scopes = new Set();
    const wsEdgePrefixes = new Set();
    let fullWorkspace = false;
    for (const prefix of flatPrefixes) {
      const str = typeof prefix === 'string' ? prefix : '';
      const wsMatch = WS_PREFIX_RE.exec(str);
      if (!str || (wsMatch && !wsMatch[2])) {
        fullWorkspace = true;
        continue;
      }
      wsEdgePrefixes.add(str);
      const mapped = mapEdgePrefixToRegistryScopes(str);
      if (mapped === null) {
        fullWorkspace = true;
      } else {
        for (const s of mapped) {
          scopes.add(s);
          for (const alias of getEdgePrefixesForScope(s)) wsEdgePrefixes.add(alias);
        }
      }
    }
    if (fullWorkspace) {
      invalidateWorkspaceCaches(wid);
    } else {
      if (wsEdgePrefixes.size > 0) edgeCache.invalidateWorkspace(wid, wsEdgePrefixes);
      if (scopes.size > 0) invalidateWorkspaceCaches(wid, { scopes });
    }
    return Promise.resolve();
  }

  async function invalidateEdgeCache(...prefixes) {
    if (!prefixes || prefixes.length === 0) {
      invalidateWorkspaceCaches(null);
      return Promise.resolve();
    }
    const flatPrefixes = flattenPrefixArgs(prefixes);
    if (flatPrefixes.length === 0) return Promise.resolve();
    const globalScopes = new Set();
    const globalEdgePrefixes = new Set();
    let fullGlobal = false;
    const wsBuckets = new Map();
    const wsEdgePrefixes = new Map();
    const wsFullSet = new Set();

    for (const prefix of flatPrefixes) {
      if (prefix === undefined || prefix === null || prefix === '') {
        fullGlobal = true;
        continue;
      }
      const str = String(prefix);
      const wsMatch = WS_PREFIX_RE.exec(str);
      if (wsMatch) {
        const parsedWid = Number(wsMatch[1]);
        const tail = wsMatch[2];
        if (!tail) {
          wsFullSet.add(parsedWid);
        } else {
          if (!wsEdgePrefixes.has(parsedWid)) wsEdgePrefixes.set(parsedWid, new Set());
          const pfxSet = wsEdgePrefixes.get(parsedWid);
          pfxSet.add(tail);
          const mapped = mapEdgePrefixToRegistryScopes(tail);
          if (mapped === null) {
            wsFullSet.add(parsedWid);
          } else if (Array.isArray(mapped) && mapped.length > 0) {
            if (!wsBuckets.has(parsedWid)) wsBuckets.set(parsedWid, new Set());
            for (const s of mapped) {
              wsBuckets.get(parsedWid).add(s);
              for (const alias of getEdgePrefixesForScope(s)) pfxSet.add(alias);
            }
          }
        }
        continue;
      }
      const lowerTrimmed = str.trim().toLowerCase();
      if (lowerTrimmed === 'all' || lowerTrimmed === 'global' || lowerTrimmed === '*') {
        fullGlobal = true;
        continue;
      }
      const clean = str.replace(/^ws:\d+:/, '').trim();
      if (!clean) {
        fullGlobal = true;
        continue;
      }
      globalEdgePrefixes.add(clean);
      const mapped = mapEdgePrefixToRegistryScopes(clean);
      if (mapped === null) {
        fullGlobal = true;
      } else if (Array.isArray(mapped) && mapped.length > 0) {
        for (const s of mapped) {
          globalScopes.add(s);
          for (const alias of getEdgePrefixesForScope(s)) globalEdgePrefixes.add(alias);
        }
      }
    }

    if (fullGlobal) {
      invalidateWorkspaceCaches(null);
      return Promise.resolve();
    }
    if (globalEdgePrefixes.size > 0) {
      edgeCache.invalidate(globalEdgePrefixes);
    }
    if (globalScopes.size > 0) {
      invalidateWorkspaceCaches(null, { scopes: globalScopes });
    }
    for (const wid of wsFullSet) {
      invalidateWorkspaceCaches(wid);
    }
    for (const [wid, pfxSet] of wsEdgePrefixes.entries()) {
      if (!wsFullSet.has(wid) && pfxSet.size > 0) {
        edgeCache.invalidateWorkspace(wid, pfxSet);
      }
    }
    for (const [wid, scopes] of wsBuckets.entries()) {
      if (!wsFullSet.has(wid) && scopes.size > 0) {
        invalidateWorkspaceCaches(wid, { scopes });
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
