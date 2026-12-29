/**
 * Central Workspace Cache Registry Core & Deterministic Invalidation Engine
 * (`src/lib/cache-invalidation.mjs`)
 *
 * Pure Layer-1 leaf (imports ONLY `./validators.mjs`, `./cache-epochs.mjs`, `./cache-invalidation-helpers.mjs`; 0 cycles).
 * Holds the process-local registry map, registration/stats helpers, and workspace/entity
 * eviction logic re-exported by `src/lib/cache-registry.mjs`.
 */

import { parseStrictPositiveInt } from './validators.mjs';
import {
  CANONICAL_CACHE_SCOPES, isDynamicEntityScope, getEdgePrefixesForScope,
  expandCanonicalDependentScopes, bumpWorkspaceScopeEpoch
} from './cache-epochs.mjs';
import {
  FOLDER_EXACT_CACHES,
  evictMatchingKeys,
  evictScopedSegmentKeys,
  evictFolderOrKeywordCache,
  evictDomainIntelligenceForFolders,
  evictDomainIntelligenceForFolderGlobal,
  evictPinScopedCache
} from './cache-invalidation-helpers.mjs';

const DEFAULT_WS_ID = 1;
const DEFAULT_REGISTERED_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });
const getContextWorkspaceId = () => parsePositiveInt(globalThis.__requestContextStorage?.getStore?.()?.workspaceId);
const workspaceCacheRegistry = new Map();
const FOLDER_STATS_DIRTY_SCOPES = new Set(['folders', 'newborn', 'domains', 'keywords', 'creators', 'watchlist', 'pins', 'taxonomy', 'pulse']);
let folderSummaryDirtyHook = null;

export function setFolderSummaryDirtyHook(fn) { folderSummaryDirtyHook = typeof fn === 'function' ? fn : null; }

function triggerFolderSummaryDirtyHook(wid, fids, sql = null) {
  if (!folderSummaryDirtyHook) return;
  const folderIds = fids && fids.size > 0 ? Array.from(fids) : null;
  folderSummaryDirtyHook({ workspaceId: wid, folderIds, sql });
}

function hasEvictionMethod(inst) {
  return Boolean(inst && typeof inst === 'object' && (
    typeof inst.invalidateWorkspace === 'function' || typeof inst.invalidate === 'function' ||
    typeof inst.deleteKeysMatching === 'function' || typeof inst.delete === 'function' || typeof inst.clear === 'function'
  ));
}

const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
const TAXONOMY_CACHE_NAMES = new Set(['scopedtaxonomycache', 'scopedtaxonomypinscache', 'pindossiercache']);
const WATCHLIST_CACHE_NAMES = new Set(['creatorintelligencecache', 'foldercreatorscache', 'pindossiercache']);
const NEWBORN_CACHE_NAMES = new Set([
  'pulsememorycache', 'pulseforcerefreshcooldown', 'crossovercache', 'crossoversummarycache', 'crossoverviewcache',
  'scopedtaxonomycache', 'scopedtaxonomypinscache', 'discovercountscache', 'folderforcerefreshcooldown'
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
  if (typeof cacheInstance.maxBytes === 'number' && cacheInstance.maxBytes <= 0 && opts.allowUnboundedBytes !== true) cacheInstance.maxBytes = DEFAULT_REGISTERED_CACHE_MAX_BYTES;
  workspaceCacheRegistry.set(cleanName, {
    name: cleanName, nameLower, cache: cacheInstance, scope, epochScopes,
    workspaceScoped: opts.workspaceScoped !== false,
    folderScoped: Boolean(opts.folderScoped), keywordScoped: Boolean(opts.keywordScoped), pinScoped: Boolean(opts.pinScoped)
  });
  return cacheInstance;
}

export function getWorkspaceCacheRegistryStats() {
  const caches = {};
  let [totalEntries, totalBytes, totalMaxBytes, totalOversized] = [0, 0, 0, 0];
  for (const [name, entry] of workspaceCacheRegistry.entries()) {
    const c = entry.cache;
    const [size, bytes, maxBytes, maxEntries, oversized] = [Number(c?.size || 0), Number(c?.currentBytes || 0), Number(c?.maxBytes || 0), Number(c?.maxEntries || 0), Number(c?.oversizedRejections || 0)];
    totalEntries += size; totalBytes += bytes; totalMaxBytes += maxBytes; totalOversized += oversized;
    caches[name] = { scope: entry.scope, workspace_scoped: entry.workspaceScoped, entries: size, max_entries: maxEntries, bytes, max_bytes: maxBytes, oversized_rejections: oversized };
  }
  return { registered_count: workspaceCacheRegistry.size, total_entries: totalEntries, total_bytes: totalBytes, total_max_bytes: totalMaxBytes, total_oversized_rejections: totalOversized, caches };
}

function normalizeScopeSet(scopes) {
  if (!scopes) return null;
  const rawList = Array.isArray(scopes) || scopes instanceof Set ? Array.from(scopes) : (typeof scopes === 'string' ? scopes.split(',') : []);
  const norm = new Set(rawList.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
  return (norm.size === 0 || norm.has('all') || norm.has('global') || norm.has('*')) ? null : norm;
}

function collectNormalizedSet(single, list, parseFn) {
  const out = new Set();
  const add = (raw) => { const v = parseFn(raw); if (v !== null) out.add(v); };
  if (single !== undefined && single !== null) add(single);
  if (Array.isArray(list) || list instanceof Set) for (const item of list) add(item);
  return out;
}

const parseTrimmedPin = (raw) => (raw === null || raw === undefined || (typeof raw !== 'string' && typeof raw !== 'number') ? null : (String(raw).trim() || null));

function evictEntireCache(cache) {
  if (!cache) return;
  if (typeof cache.invalidate === 'function') cache.invalidate('');
  else if (typeof cache.clear === 'function') cache.clear();
}

function evictWorkspacePrefix(cache, wid) {
  if (!cache) return;
  const wsPrefix = `ws:${wid}:`;
  if (typeof cache.invalidateWorkspace === 'function') cache.invalidateWorkspace(wid, '');
  else if (typeof cache.invalidate === 'function') cache.invalidate(wsPrefix);
  else if (typeof cache.deleteKeysMatching === 'function') cache.deleteKeysMatching((k) => typeof k === 'string' && k.startsWith(wsPrefix));
  else if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
    for (const k of Array.from(cache.keys())) { if (typeof k === 'string' && k.startsWith(wsPrefix)) cache.delete(k); }
  }
}

function evictWorkspaceEntry(entry, { wid, fids, kids, pids }) {
  const { cache, name, scope } = entry;
  const [hasFids, hasKids, hasPids] = [fids.size > 0, kids.size > 0, pids.size > 0];
  if (FOLDER_EXACT_CACHES.has(name)) {
    if (hasFids || (entry.keywordScoped && hasKids)) {
      evictFolderOrKeywordCache(cache, wid, fids, kids, hasFids, Boolean(entry.keywordScoped && hasKids));
      return;
    }
  } else if (name === 'domainIntelligenceCache' && hasFids) {
    evictDomainIntelligenceForFolders(cache, wid, fids);
    return;
  } else if (name === 'discoverCountsCache' && hasFids) { evictScopedSegmentKeys(cache, `ws:${wid}:discover-counts:`, fids, '0'); return; }
  else if (scope === 'pulse' && hasFids) { evictScopedSegmentKeys(cache, `ws:${wid}:pulse:`, fids, 'all'); return; }
  if (hasKids && entry.keywordScoped) { evictFolderOrKeywordCache(cache, wid, fids, kids, false, true); return; }
  if (hasPids && entry.pinScoped) { evictPinScopedCache(cache, wid, pids); return; }
  evictWorkspacePrefix(cache, wid);
}

function entryMatchesScopeSet(entry, scopeSet, hasEntityFilter = false) {
  if (!scopeSet) return entry.workspaceScoped || !hasEntityFilter;
  if (scopeSet.has(entry.scope) || scopeSet.has(entry.nameLower)) return true;
  if (hasEntityFilter && !entry.workspaceScoped) return false;
  if (Array.isArray(entry.epochScopes) && entry.epochScopes.some((s) => scopeSet.has(s))) return true;
  if (scopeSet.has('taxonomy') && (entry.scope === 'trends' || TAXONOMY_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('newborn') && (entry.scope === 'pulse' || entry.scope === 'folders' || NEWBORN_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('watchlist') && (entry.scope === 'creators' || WATCHLIST_CACHE_NAMES.has(entry.nameLower))) return true;
  return scopeSet.has('settings') && entry.scope === 'workspace_settings';
}

function evictMatchedRegistryEntry(entry, { wid, fids, kids, pids, scopeSet, globalEvictedScopes, evicted, epochScopes }) {
  if (wid === null || !entry.workspaceScoped) {
    evictEntireCache(entry.cache);
    if (wid !== null && !entry.workspaceScoped && entry.scope) globalEvictedScopes.add(entry.scope);
  } else {
    evictWorkspaceEntry(entry, { wid, fids, kids, pids });
  }
  evicted.push(entry.name);
  if (epochScopes && entry.scope && scopeSet?.has(entry.nameLower)) epochScopes.add(entry.scope);
}

function deriveImplicitNarrowedScopes({ hasFids, hasKids, hasPids }) {
  const out = new Set(['search']);
  if (hasFids) { out.add('folders'); out.add('newborn'); out.add('pulse'); out.add('taxonomy'); }
  if (hasKids) { out.add('keywords'); out.add('folders'); out.add('taxonomy'); }
  if (hasPids) { out.add('pins'); out.add('folders'); }
  return out;
}

function applyNarrowedEpochScopes(epochScopes, scopeSet, { fids, kids, pids }) {
  const [hasFids, hasKids, hasPids] = [fids.size > 0, kids.size > 0, pids.size > 0];
  const noEntityFilter = !hasFids && !hasKids && !hasPids;
  if (epochScopes.has('pulse')) {
    if (hasFids) { for (const fid of fids) epochScopes.add(`pulse_f_${fid}`); epochScopes.add('pulse_f_all'); }
    else if (noEntityFilter || scopeSet?.has('pulse')) epochScopes.add('pulse_ws');
  }
  if (epochScopes.has('folders') || epochScopes.has('newborn')) {
    if (hasFids) { for (const fid of fids) epochScopes.add(`folder_f_${fid}`); }
    else {
      if (epochScopes.has('folders') && (noEntityFilter || scopeSet?.has('folders') || hasPids)) epochScopes.add('folders_ws');
      if (epochScopes.has('newborn') && (noEntityFilter || scopeSet?.has('newborn'))) epochScopes.add('newborn_ws');
    }
  }
  if (epochScopes.has('pins') && noEntityFilter) epochScopes.add('pins_ws');
  if (epochScopes.has('domains') && noEntityFilter) epochScopes.add('domains_ws');
  if (epochScopes.has('creators') && noEntityFilter) epochScopes.add('creators_ws');
  if (epochScopes.has('watchlist') && noEntityFilter) epochScopes.add('watchlist_ws');
  if (epochScopes.has('keywords')) {
    if (hasKids) { for (const kid of kids) epochScopes.add(`kw_k_${kid}`); }
    else if (noEntityFilter) epochScopes.add('keywords_ws');
  }
  if (epochScopes.has('taxonomy')) {
    if (hasFids || hasKids) {
      for (const fid of fids) epochScopes.add(`folder_f_${fid}`);
      for (const kid of kids) epochScopes.add(`kw_k_${kid}`);
    } else if (noEntityFilter) epochScopes.add('taxonomy_ws');
  }
}

/**
 * Deterministically evicts all matching process-local + HTTP edge caches for `workspaceId`
 * (`ws:${wid}:*`) with Dual-ID narrowing, batched Set-backed pin/folder/keyword eviction,
 * zero cross-workspace collateral eviction, and strictly 1x monotonic epoch advancement.
 */
export function invalidateWorkspaceCaches(
  workspaceId = null,
  { folderId = null, folderIds = null, keywordId = null, keywordIds = null, pinId = null, pinIds = null, scopes = null, sql = null, skipFolderDirty = false } = {}
) {
  const wid = parsePositiveInt(workspaceId);
  const fids = collectNormalizedSet(folderId, folderIds, parsePositiveInt);
  const kids = collectNormalizedSet(keywordId, keywordIds, parsePositiveInt);
  const pids = collectNormalizedSet(pinId, pinIds, parseTrimmedPin);
  const [hasFids, hasKids, hasPids] = [fids.size > 0, kids.size > 0, pids.size > 0];
  const hasEntityFilter = wid !== null && (hasFids || hasKids || hasPids);
  const scopeSet = normalizeScopeSet(scopes);
  const hasCanonicalRequestedScope = Boolean(scopeSet && Array.from(scopeSet).some((s) => CANONICAL_SCOPE_SET.has(s) || s === 'settings'));
  const epochScopes = scopeSet
    ? new Set(scopeSet)
    : (hasEntityFilter ? deriveImplicitNarrowedScopes({ hasFids, hasKids, hasPids }) : null);
  const globalEvictedScopes = new Set();
  const evicted = [];
  const unmatchedEntries = [];
  let deferredEdgeEntry = null;

  for (const entry of workspaceCacheRegistry.values()) {
    if (scopeSet && entry.name === 'edgeCache' && !scopeSet.has('edge') && !scopeSet.has('edgecache')) { deferredEdgeEntry = entry; continue; }
    if (!entryMatchesScopeSet(entry, scopeSet, hasEntityFilter)) { unmatchedEntries.push(entry); continue; }
    evictMatchedRegistryEntry(entry, { wid, fids, kids, pids, scopeSet, globalEvictedScopes, evicted, epochScopes });
  }

  if (hasCanonicalRequestedScope && epochScopes) {
    for (const dep of expandCanonicalDependentScopes(epochScopes, { folderScoped: hasFids, keywordScoped: hasKids, pinScoped: hasPids })) {
      epochScopes.add(dep);
    }
    if (epochScopes.has('search') && unmatchedEntries.length > 0) {
      for (let i = unmatchedEntries.length - 1; i >= 0; i -= 1) {
        if (unmatchedEntries[i].scope === 'search') {
          const [depEntry] = unmatchedEntries.splice(i, 1);
          evictMatchedRegistryEntry(depEntry, { wid, fids, kids, pids, scopeSet, globalEvictedScopes, evicted, epochScopes });
        }
      }
    }
  }

  if (deferredEdgeEntry && epochScopes) {
    const expandedEdgeScopes = hasCanonicalRequestedScope
      ? Array.from(epochScopes).filter((s) => !isDynamicEntityScope(s) && CANONICAL_SCOPE_SET.has(s))
      : [];
    if (expandedEdgeScopes.length > 0) {
      const seenPrefixes = new Set();
      for (const s of expandedEdgeScopes) {
        for (const pfx of getEdgePrefixesForScope(s)) {
          if (pfx) seenPrefixes.add(pfx);
        }
      }
      if (seenPrefixes.size > 0) {
        if (wid === null) deferredEdgeEntry.cache.invalidate?.(seenPrefixes);
        else deferredEdgeEntry.cache.invalidateWorkspace?.(wid, seenPrefixes);
        evicted.push(deferredEdgeEntry.name);
      }
    }
  }

  if (epochScopes) applyNarrowedEpochScopes(epochScopes, scopeSet, { fids, kids, pids });

  bumpWorkspaceScopeEpoch(wid, epochScopes);
  if (scopeSet && epochScopes && !hasCanonicalRequestedScope && unmatchedEntries.length > 0) {
    const foldedScopes = Array.from(epochScopes).filter((s) => !scopeSet.has(s));
    if (foldedScopes.length > 0) for (const entry of unmatchedEntries) entry.cache.syncReadEpochs?.(wid, foldedScopes);
  }
  if (wid !== null && globalEvictedScopes.size > 0) bumpWorkspaceScopeEpoch(null, globalEvictedScopes);
  if (!skipFolderDirty && (!scopeSet || evicted.includes('foldersListCache') || (epochScopes && Array.from(epochScopes).some((s) => FOLDER_STATS_DIRTY_SCOPES.has(s))))) {
    triggerFolderSummaryDirtyHook(wid, hasFids ? fids : null, sql);
  }

  return { workspace_id: wid, global: wid === null, evicted_caches: evicted, expanded_scopes: epochScopes ? Array.from(epochScopes) : [] };
}

export function buildFolderCacheKey(folderId, workspaceId = null) {
  const parsedWs = parsePositiveInt(workspaceId ?? getContextWorkspaceId()) ?? DEFAULT_WS_ID;
  return `ws:${parsedWs}:folder:${Number(folderId)}`;
}

export function invalidateWorkspaceSettingsBootstrapCache(workspaceId = null) {
  return invalidateWorkspaceCaches(workspaceId, { scopes: ['workspace_settings'] });
}

function evictScopedFolderCaches(folderExactCaches, discoverCache, domainCache, fid, wid) {
  const scopedKey = buildFolderCacheKey(fid, wid);
  for (const c of folderExactCaches) { c.delete?.(scopedKey); c.invalidate?.(`${scopedKey}:`); }
  if (discoverCache) evictScopedSegmentKeys(discoverCache, `ws:${wid}:discover-counts:`, [fid], '0');
  if (domainCache) evictDomainIntelligenceForFolders(domainCache, wid, new Set([fid]));
}

export function invalidateFolderCache(folderId = null, workspaceId = null) {
  const parsedWs = parsePositiveInt(workspaceId);
  const getCache = (name) => workspaceCacheRegistry.get(name)?.cache;
  const folderExactCaches = Array.from(FOLDER_EXACT_CACHES).map(getCache).filter(Boolean);
  const [discoverCache, domainCache, foldersList, searchCache] = [
    getCache('discoverCountsCache'), getCache('domainIntelligenceCache'), getCache('foldersListCache'), getCache('searchAutocompleteCache')
  ];

  if (folderId) {
    const fid = Number(folderId);
    if (parsedWs !== null) {
      evictScopedFolderCaches(folderExactCaches, discoverCache, domainCache, fid, parsedWs);
      evictWorkspacePrefix(foldersList, parsedWs);
      evictWorkspacePrefix(searchCache, parsedWs);
      bumpWorkspaceScopeEpoch(parsedWs, ['folders', `folder_f_${fid}`, 'search']);
    } else {
      const storeWs = getContextWorkspaceId();
      if (storeWs !== null) evictScopedFolderCaches(folderExactCaches, discoverCache, domainCache, fid, storeWs);
      const [suffix, taxMid] = [`:folder:${fid}`, `:folder:${fid}:`];
      const matchesFolder = (k) => k === String(fid) || (typeof k === 'string' && (k.endsWith(suffix) || k.includes(taxMid)));
      const matchesTaxFolder = (k) => typeof k === 'string' && k.includes(taxMid);
      for (const name of ['crossoverCache', 'folderForceRefreshCooldown', 'folderDetailCache', 'folderCreatorsCache', 'folderPromotedAdsCache']) {
        getCache(name)?.deleteKeysMatching?.(matchesFolder);
      }
      for (const name of ['crossoverSummaryCache', 'crossoverViewCache', 'scopedTaxonomyCache', 'scopedTaxonomyPinsCache']) getCache(name)?.deleteKeysMatching?.(matchesTaxFolder);
      if (discoverCache) evictMatchingKeys(discoverCache, (k) => typeof k === 'string' && (k.includes(`:discover-counts:${fid}:`) || k.includes(':discover-counts:0:')));
      if (domainCache) evictDomainIntelligenceForFolderGlobal(domainCache, fid);
      if (storeWs !== null) { evictWorkspacePrefix(foldersList, storeWs); evictWorkspacePrefix(searchCache, storeWs); }
      else { foldersList?.invalidate?.(); searchCache?.invalidate?.(); }
      bumpWorkspaceScopeEpoch(null, ['folders', `folder_f_${fid}`, 'search']);
    }
  } else if (parsedWs !== null) {
    for (const c of folderExactCaches) c.invalidate?.(`ws:${parsedWs}:folder:`);
    discoverCache?.invalidate?.(`ws:${parsedWs}:discover-counts:`);
    evictWorkspacePrefix(domainCache, parsedWs);
    evictWorkspacePrefix(foldersList, parsedWs);
    evictWorkspacePrefix(searchCache, parsedWs);
    bumpWorkspaceScopeEpoch(parsedWs, ['folders', 'folders_ws', 'search']);
  } else {
    for (const c of [...folderExactCaches, discoverCache, domainCache, foldersList, searchCache]) c?.invalidate?.();
    bumpWorkspaceScopeEpoch(null, ['folders', 'folders_ws', 'search']);
  }
  const dirtyFidSet = folderId ? new Set([Number(folderId)]) : null;
  triggerFolderSummaryDirtyHook(parsedWs ?? getContextWorkspaceId(), dirtyFidSet, null);
}

export async function invalidateGlobalPulseCache(workspaceId = null, folderId = null) {
  const wid = parsePositiveInt(workspaceId);
  const fid = parsePositiveInt(folderId);
  const pulseMem = workspaceCacheRegistry.get('pulseMemoryCache')?.cache;
  const pulseCd = workspaceCacheRegistry.get('pulseForceRefreshCooldown')?.cache;
  if (wid !== null && fid !== null) {
    evictScopedSegmentKeys(pulseMem, `ws:${wid}:pulse:`, [fid], 'all');
    evictScopedSegmentKeys(pulseCd, `ws:${wid}:pulse:`, [fid], 'all');
    bumpWorkspaceScopeEpoch(wid, ['pulse', `pulse_f_${fid}`, 'pulse_f_all']);
  } else if (wid !== null) {
    const matcher = (k) => typeof k === 'string' && k.startsWith(`ws:${wid}:pulse:`);
    pulseMem?.deleteKeysMatching?.(matcher);
    pulseCd?.deleteKeysMatching?.(matcher);
    bumpWorkspaceScopeEpoch(wid, ['pulse', 'pulse_ws']);
  } else {
    pulseMem?.invalidate?.();
    pulseCd?.invalidate?.();
    bumpWorkspaceScopeEpoch(null, ['pulse', 'pulse_ws']);
  }
}
