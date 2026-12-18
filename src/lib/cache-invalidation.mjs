/**
 * Central Workspace Cache Registry Core & Deterministic Invalidation Engine
 * (`src/lib/cache-invalidation.mjs`)
 *
 * Pure Layer-1 leaf (imports ONLY `./validators.mjs`, `./cache-epochs.mjs`; 0 cycles).
 * Holds the process-local registry map, registration/stats helpers, and workspace/entity
 * eviction logic re-exported by `src/lib/cache-registry.mjs`.
 */

import { parseStrictPositiveInt } from './validators.mjs';
import {
  CANONICAL_CACHE_SCOPES,
  getEdgePrefixesForScope,
  expandCanonicalDependentScopes,
  bumpWorkspaceScopeEpoch
} from './cache-epochs.mjs';

const DEFAULT_WS_ID = 1;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function getContextWorkspaceId() {
  return parsePositiveInt(globalThis.__requestContextStorage?.getStore?.()?.workspaceId);
}

const workspaceCacheRegistry = new Map();

function hasEvictionMethod(inst) {
  return Boolean(inst && typeof inst === 'object' && (
    typeof inst.invalidateWorkspace === 'function' || typeof inst.invalidate === 'function' ||
    typeof inst.deleteKeysMatching === 'function' || typeof inst.delete === 'function' || typeof inst.clear === 'function'
  ));
}

const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
const TAXONOMY_CACHE_NAMES = new Set(['scopedtaxonomycache', 'scopedtaxonomypinscache', 'pindossiercache']);
const WATCHLIST_CACHE_NAMES = new Set(['creatorintelligencecache', 'pindossiercache']);
const NEWBORN_CACHE_NAMES = new Set([
  'pulsememorycache', 'pulseforcerefreshcooldown', 'crossovercache',
  'scopedtaxonomycache', 'scopedtaxonomypinscache', 'discovercountscache', 'folderforcerefreshcooldown'
]);
const FOLDER_EXACT_CACHES = new Set([
  'crossoverCache', 'folderForceRefreshCooldown', 'scopedTaxonomyCache', 'scopedTaxonomyPinsCache', 'folderDetailCache'
]);

function deriveEpochScopesForCache(nameLower, scope, explicitScopes) {
  const scopes = new Set();
  if (scope) scopes.add(scope);
  if (Array.isArray(explicitScopes)) {
    for (const s of explicitScopes) {
      const clean = String(s || '').trim().toLowerCase();
      if (clean) scopes.add(clean);
    }
  }
  if (scope === 'trends' || TAXONOMY_CACHE_NAMES.has(nameLower)) scopes.add('taxonomy');
  if (scope === 'pulse' || scope === 'folders' || scope === 'newborn' || NEWBORN_CACHE_NAMES.has(nameLower)) scopes.add('newborn');
  if (scope === 'creators' || scope === 'watchlist' || WATCHLIST_CACHE_NAMES.has(nameLower)) scopes.add('watchlist');
  return Array.from(scopes);
}

export function registerWorkspaceCache(name, cacheInstance, opts = {}) {
  const cleanName = String(name || '').trim();
  if (!cleanName || !hasEvictionMethod(cacheInstance)) return cacheInstance;
  const scope = String(opts.scope || cleanName).trim().toLowerCase();
  const nameLower = cleanName.toLowerCase();
  const epochScopes = deriveEpochScopesForCache(nameLower, scope, opts.epochScopes);
  if (typeof cacheInstance.bindEpochScope === 'function') {
    cacheInstance.bindEpochScope({ scopes: opts.scopeResolver ? null : epochScopes, scopeResolver: opts.scopeResolver || null });
  }
  workspaceCacheRegistry.set(cleanName, {
    name: cleanName, nameLower, cache: cacheInstance, scope, epochScopes,
    workspaceScoped: opts.workspaceScoped !== false,
    folderScoped: Boolean(opts.folderScoped), keywordScoped: Boolean(opts.keywordScoped), pinScoped: Boolean(opts.pinScoped)
  });
  return cacheInstance;
}

export function getWorkspaceCacheRegistryStats() {
  const caches = {};
  let totalEntries = 0;
  let totalBytes = 0;
  for (const [name, entry] of workspaceCacheRegistry.entries()) {
    const size = Number(entry.cache?.size || 0);
    const bytes = Number(entry.cache?.currentBytes || 0);
    totalEntries += size;
    totalBytes += bytes;
    caches[name] = { scope: entry.scope, workspace_scoped: entry.workspaceScoped, entries: size, bytes };
  }
  return { registered_count: workspaceCacheRegistry.size, total_entries: totalEntries, total_bytes: totalBytes, caches };
}

function normalizeScopeSet(scopes) {
  if (!scopes) return null;
  const rawList = Array.isArray(scopes) || scopes instanceof Set
    ? Array.from(scopes)
    : (typeof scopes === 'string' ? scopes.split(',') : []);
  const norm = new Set(rawList.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
  if (norm.size === 0 || norm.has('all') || norm.has('global') || norm.has('*')) return null;
  return norm;
}

function evictEntireCache(cache) {
  if (!cache) return;
  if (typeof cache.invalidate === 'function') cache.invalidate('');
  else if (typeof cache.clear === 'function') cache.clear();
}

function evictWorkspacePrefix(cache, wid) {
  if (!cache) return;
  const wsPrefix = `ws:${wid}:`;
  if (typeof cache.invalidateWorkspace === 'function') {
    cache.invalidateWorkspace(wid, '');
  } else if (typeof cache.invalidate === 'function') {
    cache.invalidate(wsPrefix);
  } else if (typeof cache.deleteKeysMatching === 'function') {
    cache.deleteKeysMatching((k) => typeof k === 'string' && k.startsWith(wsPrefix));
  } else if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
    for (const k of Array.from(cache.keys())) {
      if (typeof k === 'string' && k.startsWith(wsPrefix)) cache.delete(k);
    }
  }
}

function evictMatchingKeys(cache, predicate) {
  if (!cache) return;
  if (typeof cache.deleteKeysMatching === 'function') {
    cache.deleteKeysMatching(predicate);
  } else if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
    for (const k of Array.from(cache.keys())) {
      if (predicate(k)) cache.delete(k);
    }
  }
}

function evictDiscoverCountsForFolder(cache, wid, fid) {
  const wsPrefix = `ws:${wid}:`;
  const folderPfx = `${wsPrefix}discover-counts:${fid}:`;
  const allPfx = `${wsPrefix}discover-counts:0:`;
  evictMatchingKeys(cache, (k) => typeof k === 'string' && (k.startsWith(folderPfx) || k.startsWith(allPfx)));
}

function evictWorkspaceEntry(entry, { wid, fid, kid, pid }) {
  const { cache, name, scope } = entry;
  const wsPrefix = `ws:${wid}:`;

  if (fid !== null && kid === null && pid === null) {
    if (FOLDER_EXACT_CACHES.has(name)) {
      const exactKey = `${wsPrefix}folder:${fid}`;
      cache.delete?.(exactKey);
      cache.invalidate?.(`${exactKey}:`);
      return;
    }
    if (name === 'discoverCountsCache') {
      evictDiscoverCountsForFolder(cache, wid, fid);
      return;
    }
    if (scope === 'pulse') {
      const folderPfx = `${wsPrefix}pulse:${fid}:`;
      const allPfx = `${wsPrefix}pulse:all:`;
      evictMatchingKeys(cache, (k) => typeof k === 'string' && (k.startsWith(folderPfx) || k.startsWith(allPfx)));
      return;
    }
  }

  if (kid !== null && fid === null && pid === null && entry.keywordScoped) {
    const kwPfx1 = `${wsPrefix}kw:${kid}:`;
    const kwPfx2 = `${wsPrefix}keyword:${kid}:`;
    const kwExact1 = `${wsPrefix}kw:${kid}`;
    const kwExact2 = `${wsPrefix}keyword:${kid}`;
    evictMatchingKeys(cache, (k) =>
      typeof k === 'string' && (k === kwExact1 || k === kwExact2 || k.startsWith(kwPfx1) || k.startsWith(kwPfx2))
    );
    return;
  }

  if (pid !== null && fid === null && kid === null && entry.pinScoped) {
    const pinMid = `:${pid}:`;
    const pinTail = `:${pid}`;
    evictMatchingKeys(cache, (k) =>
      typeof k === 'string' && k.startsWith(wsPrefix) && (k.endsWith(pinTail) || k.includes(pinMid))
    );
    return;
  }

  evictWorkspacePrefix(cache, wid);
}

function entryMatchesScopeSet(entry, scopeSet) {
  if (!scopeSet) return true;
  if (scopeSet.has(entry.scope) || scopeSet.has(entry.nameLower)) return true;
  if (Array.isArray(entry.epochScopes) && entry.epochScopes.some((s) => scopeSet.has(s))) return true;
  if (scopeSet.has('taxonomy') && (entry.scope === 'trends' || TAXONOMY_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('newborn') && (entry.scope === 'pulse' || entry.scope === 'folders' || NEWBORN_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('watchlist') && (entry.scope === 'creators' || WATCHLIST_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('settings') && entry.scope === 'workspace_settings') return true;
  return false;
}

function evictMatchedRegistryEntry(entry, { wid, fid, kid, pid, scopeSet, globalEvictedScopes, evicted, epochScopes }) {
  if (wid === null || !entry.workspaceScoped) {
    evictEntireCache(entry.cache);
    if (wid !== null && !entry.workspaceScoped && entry.scope) globalEvictedScopes.add(entry.scope);
  } else {
    evictWorkspaceEntry(entry, { wid, fid, kid, pid });
  }
  evicted.push(entry.name);
  if (epochScopes && entry.scope && scopeSet?.has(entry.nameLower)) {
    epochScopes.add(entry.scope);
  }
}

/**
 * Deterministically evicts all matching process-local + HTTP edge caches for `workspaceId`
 * (`ws:${wid}:*`) with zero cross-workspace collateral eviction and bumps monotonic epochs.
 */
export function invalidateWorkspaceCaches(
  workspaceId = null,
  { folderId = null, keywordId = null, pinId = null, scopes = null } = {}
) {
  const wid = parsePositiveInt(workspaceId);
  const fid = parsePositiveInt(folderId);
  const kid = parsePositiveInt(keywordId);
  const pid = pinId !== null && pinId !== undefined && String(pinId).trim() ? String(pinId).trim() : null;
  const scopeSet = normalizeScopeSet(scopes);
  const hasCanonicalRequestedScope = Boolean(
    scopeSet && Array.from(scopeSet).some((s) => CANONICAL_SCOPE_SET.has(s) || s === 'settings')
  );
  const isFolderScoped = fid !== null && kid === null && pid === null;
  const isKeywordScoped = kid !== null && fid === null && pid === null;
  const epochScopes = scopeSet ? new Set(scopeSet) : null;
  const globalEvictedScopes = new Set();
  const evicted = [];
  const unmatchedEntries = [];
  let deferredEdgeEntry = null;

  for (const entry of workspaceCacheRegistry.values()) {
    if (scopeSet && entry.name === 'edgeCache' && !scopeSet.has('edge') && !scopeSet.has('edgecache')) {
      deferredEdgeEntry = entry;
      continue;
    }
    if (scopeSet && !entryMatchesScopeSet(entry, scopeSet)) {
      unmatchedEntries.push(entry);
      continue;
    }
    evictMatchedRegistryEntry(entry, { wid, fid, kid, pid, scopeSet, globalEvictedScopes, evicted, epochScopes });
  }

  if (hasCanonicalRequestedScope && epochScopes) {
    for (const dep of expandCanonicalDependentScopes(epochScopes, { folderScoped: isFolderScoped, keywordScoped: isKeywordScoped })) {
      epochScopes.add(dep);
    }
    if (epochScopes.has('search') && unmatchedEntries.length > 0) {
      for (let i = unmatchedEntries.length - 1; i >= 0; i -= 1) {
        if (unmatchedEntries[i].scope === 'search') {
          const [depEntry] = unmatchedEntries.splice(i, 1);
          evictMatchedRegistryEntry(depEntry, { wid, fid, kid, pid, scopeSet, globalEvictedScopes, evicted, epochScopes });
        }
      }
    }
  }

  if (deferredEdgeEntry && epochScopes) {
    const expandedEdgeScopes = hasCanonicalRequestedScope
      ? Array.from(epochScopes).filter((s) => CANONICAL_SCOPE_SET.has(s))
      : [];
    if (expandedEdgeScopes.length > 0) {
      const seenPrefixes = new Set();
      for (const s of expandedEdgeScopes) {
        for (const pfx of getEdgePrefixesForScope(s)) {
          if (seenPrefixes.has(pfx)) continue;
          seenPrefixes.add(pfx);
          if (wid === null) deferredEdgeEntry.cache.invalidate?.(pfx);
          else deferredEdgeEntry.cache.invalidateWorkspace?.(wid, pfx);
        }
      }
      evicted.push(deferredEdgeEntry.name);
    }
  }

  if (epochScopes && epochScopes.has('pulse')) {
    if (isFolderScoped) {
      epochScopes.add(`pulse_f_${fid}`);
      epochScopes.add('pulse_f_all');
    } else {
      epochScopes.add('pulse_ws');
    }
  }
  if (epochScopes && (epochScopes.has('folders') || epochScopes.has('newborn'))) {
    if (isFolderScoped) epochScopes.add(`folder_f_${fid}`);
    else {
      if (epochScopes.has('folders') && (!isKeywordScoped || scopeSet?.has('folders'))) epochScopes.add('folders_ws');
      if (epochScopes.has('newborn') && (!isKeywordScoped || scopeSet?.has('newborn'))) epochScopes.add('newborn_ws');
    }
  }
  if (epochScopes && epochScopes.has('pins') && !isFolderScoped && !isKeywordScoped) epochScopes.add('pins_ws');
  if (epochScopes && epochScopes.has('keywords')) {
    if (isKeywordScoped) epochScopes.add(`kw_k_${kid}`);
    else if (!isFolderScoped) epochScopes.add('keywords_ws');
  }
  if (epochScopes && epochScopes.has('taxonomy')) {
    if (isFolderScoped) epochScopes.add(`folder_f_${fid}`);
    else if (isKeywordScoped) epochScopes.add(`kw_k_${kid}`);
    else epochScopes.add('taxonomy_ws');
  }

  bumpWorkspaceScopeEpoch(wid, epochScopes);
  if (scopeSet && epochScopes && !hasCanonicalRequestedScope && unmatchedEntries.length > 0) {
    const foldedScopes = Array.from(epochScopes).filter((s) => !scopeSet.has(s));
    if (foldedScopes.length > 0) {
      for (const entry of unmatchedEntries) entry.cache.syncReadEpochs?.(wid, foldedScopes);
    }
  }
  if (wid !== null && globalEvictedScopes.size > 0) {
    bumpWorkspaceScopeEpoch(null, globalEvictedScopes);
  }

  return {
    workspace_id: wid,
    global: wid === null,
    evicted_caches: evicted,
    expanded_scopes: epochScopes ? Array.from(epochScopes) : []
  };
}

export function buildFolderCacheKey(folderId, workspaceId = null) {
  const fid = Number(folderId);
  const parsedWs = parsePositiveInt(workspaceId ?? getContextWorkspaceId()) ?? DEFAULT_WS_ID;
  return `ws:${parsedWs}:folder:${fid}`;
}

export function invalidateWorkspaceSettingsBootstrapCache(workspaceId = null) {
  return invalidateWorkspaceCaches(workspaceId, { scopes: ['workspace_settings'] });
}

function evictScopedFolderCaches(folderExactCaches, discoverCache, fid, wid) {
  const scopedKey = buildFolderCacheKey(fid, wid);
  const taxPrefix = `${scopedKey}:`;
  for (const c of folderExactCaches) { c.delete?.(scopedKey); c.invalidate?.(taxPrefix); }
  if (discoverCache) evictDiscoverCountsForFolder(discoverCache, wid, fid);
}

export function invalidateFolderCache(folderId = null, workspaceId = null) {
  const parsedWs = parsePositiveInt(workspaceId);
  const getCache = (name) => workspaceCacheRegistry.get(name)?.cache;
  const folderExactCaches = Array.from(FOLDER_EXACT_CACHES).map(getCache).filter(Boolean);
  const [discoverCache, foldersList, searchCache] = [getCache('discoverCountsCache'), getCache('foldersListCache'), getCache('searchAutocompleteCache')];

  if (folderId) {
    const fid = Number(folderId);
    if (parsedWs !== null) {
      evictScopedFolderCaches(folderExactCaches, discoverCache, fid, parsedWs);
      evictWorkspacePrefix(foldersList, parsedWs);
      evictWorkspacePrefix(searchCache, parsedWs);
      bumpWorkspaceScopeEpoch(parsedWs, ['folders', `folder_f_${fid}`, 'search']);
    } else {
      const storeWs = getContextWorkspaceId();
      if (storeWs !== null) evictScopedFolderCaches(folderExactCaches, discoverCache, fid, storeWs);
      const suffix = `:folder:${fid}`;
      const taxMid = `:folder:${fid}:`;
      const matchesFolder = (k) => k === String(fid) || (typeof k === 'string' && (k.endsWith(suffix) || k.includes(taxMid)));
      const matchesTaxFolder = (k) => typeof k === 'string' && k.includes(taxMid);
      getCache('crossoverCache')?.deleteKeysMatching?.(matchesFolder);
      getCache('folderForceRefreshCooldown')?.deleteKeysMatching?.(matchesFolder);
      for (const name of ['scopedTaxonomyCache', 'scopedTaxonomyPinsCache', 'folderDetailCache']) getCache(name)?.deleteKeysMatching?.(matchesTaxFolder);
      if (discoverCache) {
        evictMatchingKeys(discoverCache, (k) => typeof k === 'string' && (k.includes(`:discover-counts:${fid}:`) || k.includes(':discover-counts:0:')));
      }
      if (storeWs !== null) {
        evictWorkspacePrefix(foldersList, storeWs);
        evictWorkspacePrefix(searchCache, storeWs);
      } else {
        foldersList?.invalidate?.();
        searchCache?.invalidate?.();
      }
      bumpWorkspaceScopeEpoch(null, ['folders', `folder_f_${fid}`, 'search']);
    }
  } else if (parsedWs !== null) {
    const wsPrefix = `ws:${parsedWs}:folder:`;
    for (const c of folderExactCaches) c.invalidate?.(wsPrefix);
    discoverCache?.invalidate?.(`ws:${parsedWs}:discover-counts:`);
    evictWorkspacePrefix(foldersList, parsedWs);
    evictWorkspacePrefix(searchCache, parsedWs);
    bumpWorkspaceScopeEpoch(parsedWs, ['folders', 'folders_ws', 'search']);
  } else {
    for (const c of [...folderExactCaches, discoverCache, foldersList, searchCache]) c?.invalidate?.();
    bumpWorkspaceScopeEpoch(null, ['folders', 'folders_ws', 'search']);
  }
}

export async function invalidateGlobalPulseCache(workspaceId = null, folderId = null) {
  const wid = parsePositiveInt(workspaceId);
  const fid = parsePositiveInt(folderId);
  const pulseMem = workspaceCacheRegistry.get('pulseMemoryCache')?.cache;
  const pulseCd = workspaceCacheRegistry.get('pulseForceRefreshCooldown')?.cache;
  if (wid !== null && fid !== null) {
    const folderPrefix = `ws:${wid}:pulse:${fid}:`;
    const allPrefix = `ws:${wid}:pulse:all:`;
    const matcher = (k) => typeof k === 'string' && (k.startsWith(folderPrefix) || k.startsWith(allPrefix));
    pulseMem?.deleteKeysMatching?.(matcher);
    pulseCd?.deleteKeysMatching?.(matcher);
    bumpWorkspaceScopeEpoch(wid, ['pulse', `pulse_f_${fid}`, 'pulse_f_all']);
  } else if (wid !== null) {
    const wsPrefix = `ws:${wid}:pulse:`;
    const matcher = (k) => typeof k === 'string' && k.startsWith(wsPrefix);
    pulseMem?.deleteKeysMatching?.(matcher);
    pulseCd?.deleteKeysMatching?.(matcher);
    bumpWorkspaceScopeEpoch(wid, ['pulse', 'pulse_ws']);
  } else {
    pulseMem?.invalidate?.();
    pulseCd?.invalidate?.();
    bumpWorkspaceScopeEpoch(null, ['pulse', 'pulse_ws']);
  }
}
