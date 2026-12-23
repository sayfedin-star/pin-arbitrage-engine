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
  CANONICAL_CACHE_SCOPES, isDynamicEntityScope, getEdgePrefixesForScope,
  expandCanonicalDependentScopes, bumpWorkspaceScopeEpoch
} from './cache-epochs.mjs';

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
const WATCHLIST_CACHE_NAMES = new Set(['creatorintelligencecache', 'pindossiercache']);
const NEWBORN_CACHE_NAMES = new Set([
  'pulsememorycache', 'pulseforcerefreshcooldown', 'crossovercache', 'crossoverviewcache',
  'scopedtaxonomycache', 'scopedtaxonomypinscache', 'discovercountscache', 'folderforcerefreshcooldown'
]);
const FOLDER_EXACT_CACHES = new Set([
  'crossoverCache', 'crossoverViewCache', 'folderForceRefreshCooldown', 'scopedTaxonomyCache', 'scopedTaxonomyPinsCache', 'folderDetailCache'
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

function evictMatchingKeys(cache, predicate) {
  if (!cache) return;
  if (typeof cache.deleteKeysMatching === 'function') cache.deleteKeysMatching(predicate);
  else if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
    for (const k of Array.from(cache.keys())) { if (predicate(k)) cache.delete(k); }
  }
}

function keySegmentAfterPrefix(key, prefix) {
  if (typeof key !== 'string' || !key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const colonIdx = rest.indexOf(':');
  return colonIdx === -1 ? rest : rest.slice(0, colonIdx);
}

function evictScopedSegmentKeys(cache, basePfx, ids, extraSeg = null) {
  const targets = new Set(extraSeg !== null ? [extraSeg] : []);
  for (const id of ids) targets.add(String(id));
  evictMatchingKeys(cache, (k) => { const seg = keySegmentAfterPrefix(k, basePfx); return seg !== null && targets.has(seg); });
}

function evictFolderOrKeywordCache(cache, wid, fids, kids, includeFolders, includeKeywords) {
  if (includeFolders && !includeKeywords && fids.size === 1) {
    const [fid] = fids;
    const exactKey = `ws:${wid}:folder:${fid}`;
    cache.delete?.(exactKey);
    cache.invalidate?.(`${exactKey}:`);
    return;
  }
  const [folderPfx, kwPfx, keywordPfx] = [`ws:${wid}:folder:`, `ws:${wid}:kw:`, `ws:${wid}:keyword:`];
  const fidTargets = includeFolders && fids.size > 0 ? new Set(Array.from(fids, String)) : null;
  const kidTargets = includeKeywords && kids.size > 0 ? new Set(Array.from(kids, String)) : null;
  evictMatchingKeys(cache, (k) => {
    if (fidTargets) { const fSeg = keySegmentAfterPrefix(k, folderPfx); if (fSeg !== null) return fidTargets.has(fSeg); }
    if (kidTargets) {
      const k1 = keySegmentAfterPrefix(k, kwPfx);
      if (k1 !== null) return kidTargets.has(k1);
      const k2 = keySegmentAfterPrefix(k, keywordPfx);
      if (k2 !== null) return kidTargets.has(k2);
    }
    return false;
  });
}

function evictPinScopedCache(cache, wid, pids) {
  const wsPrefix = `ws:${wid}:`;
  const pinPfx = `${wsPrefix}pin:`;
  let hasColonPid = false;
  for (const pid of pids) { if (pid.includes(':')) { hasColonPid = true; break; } }
  evictMatchingKeys(cache, (k) => {
    if (typeof k !== 'string' || !k.startsWith(wsPrefix)) return false;
    const pinSeg = keySegmentAfterPrefix(k, pinPfx);
    if (pinSeg !== null) { if (pids.has(pinSeg)) return true; if (!hasColonPid) return false; }
    if (!hasColonPid) return k.slice(wsPrefix.length).split(':').some((part) => pids.has(part));
    for (const pid of pids) { if (k.endsWith(`:${pid}`) || k.includes(`:${pid}:`)) return true; }
    return false;
  });
}

function evictWorkspaceEntry(entry, { wid, fids, kids, pids }) {
  const { cache, name, scope } = entry;
  const [hasFids, hasKids, hasPids] = [fids.size > 0, kids.size > 0, pids.size > 0];
  if (FOLDER_EXACT_CACHES.has(name)) {
    if (hasFids || (entry.keywordScoped && hasKids)) {
      evictFolderOrKeywordCache(cache, wid, fids, kids, hasFids, Boolean(entry.keywordScoped && hasKids));
      return;
    }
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
      if (epochScopes.has('folders') && (noEntityFilter || scopeSet?.has('folders'))) epochScopes.add('folders_ws');
      if (epochScopes.has('newborn') && (noEntityFilter || scopeSet?.has('newborn'))) epochScopes.add('newborn_ws');
    }
  }
  if (epochScopes.has('pins') && noEntityFilter) epochScopes.add('pins_ws');
  if (epochScopes.has('domains') && noEntityFilter) epochScopes.add('domains_ws');
  if (epochScopes.has('watchlist') && !hasPids) epochScopes.add('watchlist_ws');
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
          if (seenPrefixes.has(pfx)) continue;
          seenPrefixes.add(pfx);
          if (wid === null) deferredEdgeEntry.cache.invalidate?.(pfx);
          else deferredEdgeEntry.cache.invalidateWorkspace?.(wid, pfx);
        }
      }
      evicted.push(deferredEdgeEntry.name);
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

function evictScopedFolderCaches(folderExactCaches, discoverCache, fid, wid) {
  const scopedKey = buildFolderCacheKey(fid, wid);
  for (const c of folderExactCaches) { c.delete?.(scopedKey); c.invalidate?.(`${scopedKey}:`); }
  if (discoverCache) evictScopedSegmentKeys(discoverCache, `ws:${wid}:discover-counts:`, [fid], '0');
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
      const [suffix, taxMid] = [`:folder:${fid}`, `:folder:${fid}:`];
      const matchesFolder = (k) => k === String(fid) || (typeof k === 'string' && (k.endsWith(suffix) || k.includes(taxMid)));
      const matchesTaxFolder = (k) => typeof k === 'string' && k.includes(taxMid);
      getCache('crossoverCache')?.deleteKeysMatching?.(matchesFolder);
      getCache('folderForceRefreshCooldown')?.deleteKeysMatching?.(matchesFolder);
      for (const name of ['crossoverViewCache', 'scopedTaxonomyCache', 'scopedTaxonomyPinsCache', 'folderDetailCache']) getCache(name)?.deleteKeysMatching?.(matchesTaxFolder);
      if (discoverCache) evictMatchingKeys(discoverCache, (k) => typeof k === 'string' && (k.includes(`:discover-counts:${fid}:`) || k.includes(':discover-counts:0:')));
      if (storeWs !== null) { evictWorkspacePrefix(foldersList, storeWs); evictWorkspacePrefix(searchCache, storeWs); }
      else { foldersList?.invalidate?.(); searchCache?.invalidate?.(); }
      bumpWorkspaceScopeEpoch(null, ['folders', `folder_f_${fid}`, 'search']);
    }
  } else if (parsedWs !== null) {
    for (const c of folderExactCaches) c.invalidate?.(`ws:${parsedWs}:folder:`);
    discoverCache?.invalidate?.(`ws:${parsedWs}:discover-counts:`);
    evictWorkspacePrefix(foldersList, parsedWs);
    evictWorkspacePrefix(searchCache, parsedWs);
    bumpWorkspaceScopeEpoch(parsedWs, ['folders', 'folders_ws', 'search']);
  } else {
    for (const c of [...folderExactCaches, discoverCache, foldersList, searchCache]) c?.invalidate?.();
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
