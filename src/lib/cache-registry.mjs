/**
 * Unified Process-Local Workspace-Scoped Cache & Invalidation Registry
 * (`src/lib/cache-registry.mjs`)
 *
 * Pure Layer-1 leaf (imports ONLY `./validators.mjs`, `./ttl-cache.mjs`, `./cache-epochs.mjs`; 0 cycles).
 * Centrally registers and manages ALL process-local caches with strict workspace prefix
 * isolation (`ws:${wid}:`), monotonic per-(workspace, scope) epochs, and zero cross-workspace bleed.
 */

import { parseStrictPositiveInt } from './validators.mjs';
import { TtlSingleflightCache } from './ttl-cache.mjs';
import {
  CANONICAL_CACHE_SCOPES,
  bumpWorkspaceScopeEpoch,
  getWorkspaceScopeEpoch,
  isStaleAgainstEpoch,
  getCacheEpochSnapshot,
  _resetCacheEpochsForTest
} from './cache-epochs.mjs';

export {
  bumpWorkspaceScopeEpoch,
  getWorkspaceScopeEpoch,
  isStaleAgainstEpoch,
  getCacheEpochSnapshot,
  _resetCacheEpochsForTest
};

const DEFAULT_WS_ID = 1;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function getContextWorkspaceId() {
  return parsePositiveInt(globalThis.__requestContextStorage?.getStore?.()?.workspaceId);
}

// ============================================================================
// 1. Central Workspace Cache Registry
// ============================================================================

const workspaceCacheRegistry = new Map();

function hasEvictionMethod(instance) {
  return Boolean(
    instance &&
    typeof instance === 'object' &&
    (
      typeof instance.invalidateWorkspace === 'function' ||
      typeof instance.invalidate === 'function' ||
      typeof instance.deleteKeysMatching === 'function' ||
      typeof instance.delete === 'function' ||
      typeof instance.clear === 'function'
    )
  );
}

const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
const TAXONOMY_CACHE_NAMES = new Set([
  'campaigntaxonomycache', 'campaigntaxonomypinscache',
  'keywordtaxonomycache', 'keywordtaxonomypinscache', 'pindossiercache'
]);
const WATCHLIST_CACHE_NAMES = new Set(['creatorintelligencecache', 'pindossiercache']);
const NEWBORN_CACHE_NAMES = new Set([
  'pulsememorycache', 'pulseforcerefreshcooldown',
  'crossovercache', 'campaigntaxonomycache', 'campaigntaxonomypinscache', 'folderforcerefreshcooldown'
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
    cacheInstance.bindEpochScope({
      scopes: opts.scopeResolver ? null : epochScopes,
      scopeResolver: opts.scopeResolver || null
    });
  }
  workspaceCacheRegistry.set(cleanName, {
    name: cleanName,
    nameLower,
    cache: cacheInstance,
    scope,
    epochScopes,
    workspaceScoped: opts.workspaceScoped !== false,
    folderScoped: Boolean(opts.folderScoped),
    keywordScoped: Boolean(opts.keywordScoped),
    pinScoped: Boolean(opts.pinScoped)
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

// ============================================================================
// 2. Canonical Registered Process-Local Caches (17 Named Caches + Cooldowns)
// ============================================================================

export const CROSSOVER_TTL_MS = 10 * 60 * 1000;
export const PULSE_MAX_PAYLOAD_BYTES = 900 * 1024; // 900 KB hard wire payload ceiling

const CAMPAIGN_TAXONOMY_TTL_MS = 5 * 60 * 1000;
const KEYWORD_TAXONOMY_TTL_MS = 3 * 60 * 1000;
const FOLDER_FORCE_REFRESH_COOLDOWN_MS = 15 * 1000;
const PULSE_MEMORY_TTL_MS = 120_000;
const PULSE_FORCE_REFRESH_COOLDOWN_MS = 15_000;
const MB = 1024 * 1024;

const reg = (name, cfg, opts) => registerWorkspaceCache(name, new TtlSingleflightCache(cfg), opts);

export const crossoverCache = reg('crossoverCache', { maxEntries: 50, maxBytes: 32 * MB, defaultTtlMs: CROSSOVER_TTL_MS }, { scope: 'folders', workspaceScoped: true, folderScoped: true });
export const campaignTaxonomyCache = reg('campaignTaxonomyCache', { maxEntries: 60, maxBytes: 24 * MB, defaultTtlMs: CAMPAIGN_TAXONOMY_TTL_MS }, { scope: 'folders', workspaceScoped: true, folderScoped: true });
export const campaignTaxonomyPinsCache = reg('campaignTaxonomyPinsCache', { maxEntries: 120, maxBytes: 16 * MB, defaultTtlMs: CAMPAIGN_TAXONOMY_TTL_MS }, { scope: 'folders', workspaceScoped: true, folderScoped: true });
export const keywordTaxonomyCache = reg('keywordTaxonomyCache', { maxEntries: 60, maxBytes: 16 * MB, defaultTtlMs: KEYWORD_TAXONOMY_TTL_MS }, { scope: 'keywords', workspaceScoped: true, keywordScoped: true });
export const keywordTaxonomyPinsCache = reg('keywordTaxonomyPinsCache', { maxEntries: 120, maxBytes: 12 * MB, defaultTtlMs: KEYWORD_TAXONOMY_TTL_MS }, { scope: 'keywords', workspaceScoped: true, keywordScoped: true });
export const folderTrendsCache = reg('folderTrendsCache', { maxEntries: 100, maxBytes: 16 * MB, defaultTtlMs: 60 * 60 * 1000 }, { scope: 'trends', workspaceScoped: false });
export const folderForceRefreshCooldown = reg('folderForceRefreshCooldown', { maxEntries: 200, defaultTtlMs: FOLDER_FORCE_REFRESH_COOLDOWN_MS }, { scope: 'folders', workspaceScoped: true, folderScoped: true });
export const trendsCache = reg('trendsCache', { maxEntries: 300, defaultTtlMs: 60 * 60 * 1000 }, { scope: 'trends', workspaceScoped: false });
export const relatedInterestsCache = reg('relatedInterestsCache', { maxEntries: 200, defaultTtlMs: 2 * 60 * 60 * 1000 }, { scope: 'trends', workspaceScoped: false });
export const typeaheadCache = reg('typeaheadCache', { maxEntries: 500, defaultTtlMs: 15 * 60 * 1000 }, { scope: 'typeahead', workspaceScoped: false });
export const visualLensCache = reg('visualLensCache', { maxEntries: 500, defaultTtlMs: 15 * 60 * 1000 }, { scope: 'visual_lens', workspaceScoped: true, pinScoped: true });
export const pulseMemoryCache = reg('pulseMemoryCache', { maxEntries: 25, maxBytes: 24 * MB, defaultTtlMs: PULSE_MEMORY_TTL_MS }, { scope: 'pulse', workspaceScoped: true, folderScoped: true });
export const pulseForceRefreshCooldown = reg('pulseForceRefreshCooldown', { maxEntries: 200, defaultTtlMs: PULSE_FORCE_REFRESH_COOLDOWN_MS }, { scope: 'pulse', workspaceScoped: true, folderScoped: true });
export const pinDossierCache = reg('pinDossierCache', { maxEntries: 250, maxBytes: 16 * MB, defaultTtlMs: 60 * 1000 }, { scope: 'pins', workspaceScoped: true, pinScoped: true });
export const domainIntelligenceCache = reg('domainIntelligenceCache', { maxEntries: 200, maxBytes: 16 * MB, defaultTtlMs: 60 * 1000 }, { scope: 'domains', workspaceScoped: true, folderScoped: true });
export const creatorIntelligenceCache = reg('creatorIntelligenceCache', { maxEntries: 200, maxBytes: 16 * MB, defaultTtlMs: 60 * 1000 }, { scope: 'creators', workspaceScoped: true, folderScoped: true });
export const searchAutocompleteCache = reg('searchAutocompleteCache', { maxEntries: 250, maxBytes: 8 * MB, defaultTtlMs: 15 * 1000, defaultStaleMs: 45 * 1000 }, { scope: 'search', workspaceScoped: true });

// ============================================================================
// 3. Deterministic Workspace-Scoped & Entity-Scoped Invalidation
// ============================================================================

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
  if (typeof cache.invalidate === 'function') cache.invalidate('');
  else if (typeof cache.clear === 'function') cache.clear();
}

function evictWorkspacePrefix(cache, wid) {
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
  if (typeof cache.deleteKeysMatching === 'function') {
    cache.deleteKeysMatching(predicate);
  } else if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
    for (const k of Array.from(cache.keys())) {
      if (predicate(k)) cache.delete(k);
    }
  }
}

function evictWorkspaceEntry(entry, { wid, fid, kid, pid }) {
  const { cache, name, scope } = entry;
  const wsPrefix = `ws:${wid}:`;

  if (fid !== null && kid === null && pid === null) {
    if (name === 'crossoverCache' || name === 'folderForceRefreshCooldown') {
      cache.delete?.(`${wsPrefix}folder:${fid}`);
      return;
    }
    if (name === 'campaignTaxonomyCache' || name === 'campaignTaxonomyPinsCache') {
      cache.invalidate?.(`${wsPrefix}folder:${fid}:`);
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
  if (scopeSet.has('taxonomy') && (entry.scope === 'trends' || TAXONOMY_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('newborn') && (entry.scope === 'pulse' || entry.scope === 'folders' || NEWBORN_CACHE_NAMES.has(entry.nameLower))) return true;
  if (scopeSet.has('watchlist') && (entry.scope === 'creators' || WATCHLIST_CACHE_NAMES.has(entry.nameLower))) return true;
  return false;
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
  const epochScopes = scopeSet ? new Set(scopeSet) : null;
  const canonicalRequestedScopes = scopeSet
    ? Array.from(scopeSet).filter((s) => CANONICAL_SCOPE_SET.has(s))
    : [];
  const evicted = [];

  for (const entry of workspaceCacheRegistry.values()) {
    if (scopeSet && entry.name === 'edgeCache' && !scopeSet.has('edge') && !scopeSet.has('edgecache')) {
      if (canonicalRequestedScopes.length > 0) {
        for (const s of canonicalRequestedScopes) {
          if (wid === null) entry.cache.invalidate?.(s);
          else entry.cache.invalidateWorkspace?.(wid, s);
        }
        evicted.push(entry.name);
      }
      continue;
    }
    if (scopeSet && !entryMatchesScopeSet(entry, scopeSet)) continue;
    if (wid === null) {
      evictEntireCache(entry.cache);
    } else if (scopeSet && !entry.workspaceScoped) {
      evictEntireCache(entry.cache);
    } else {
      evictWorkspaceEntry(entry, { wid, fid, kid, pid });
    }
    evicted.push(entry.name);
    if (epochScopes && entry.scope) epochScopes.add(entry.scope);
  }

  bumpWorkspaceScopeEpoch(wid, epochScopes);

  return { workspace_id: wid, global: wid === null, evicted_caches: evicted };
}

// ============================================================================
// 4. Backwards-Compatible Folder & Pulse Cache Helpers
// ============================================================================

export function cacheFolderTrends(term, data, workspaceId = null) {
  if (!term || typeof term !== 'string') return;
  const cleanTerm = term.trim().toLowerCase();
  if (!cleanTerm) return;
  const wid = parsePositiveInt(workspaceId);
  folderTrendsCache.set(wid !== null ? `ws:${wid}:${cleanTerm}` : cleanTerm, data);
}

export function buildFolderCacheKey(folderId, workspaceId = null) {
  const fid = Number(folderId);
  const parsedWs = parsePositiveInt(workspaceId ?? getContextWorkspaceId()) ?? DEFAULT_WS_ID;
  return `ws:${parsedWs}:folder:${fid}`;
}

function evictScopedFolderKey(scopedKey) {
  const taxPrefix = `${scopedKey}:`;
  crossoverCache.delete(scopedKey);
  folderForceRefreshCooldown.delete(scopedKey);
  campaignTaxonomyCache.invalidate(taxPrefix);
  campaignTaxonomyPinsCache.invalidate(taxPrefix);
}

export function invalidateFolderCache(folderId = null, workspaceId = null) {
  const parsedWs = parsePositiveInt(workspaceId);
  if (folderId) {
    const fid = Number(folderId);
    if (parsedWs !== null) {
      evictScopedFolderKey(buildFolderCacheKey(fid, parsedWs));
      bumpWorkspaceScopeEpoch(parsedWs, ['folders']);
    } else {
      const storeWs = getContextWorkspaceId();
      if (storeWs !== null) evictScopedFolderKey(buildFolderCacheKey(fid, storeWs));
      const suffix = `:folder:${fid}`;
      const taxMid = `:folder:${fid}:`;
      const matchesFolder = (k) => k === String(fid) || (typeof k === 'string' && k.endsWith(suffix));
      const matchesTaxFolder = (k) => typeof k === 'string' && k.includes(taxMid);
      crossoverCache.deleteKeysMatching(matchesFolder);
      folderForceRefreshCooldown.deleteKeysMatching(matchesFolder);
      campaignTaxonomyCache.deleteKeysMatching(matchesTaxFolder);
      campaignTaxonomyPinsCache.deleteKeysMatching(matchesTaxFolder);
      bumpWorkspaceScopeEpoch(null, ['folders']);
    }
  } else if (parsedWs !== null) {
    const wsPrefix = `ws:${parsedWs}:folder:`;
    const matchesWs = (k) => typeof k === 'string' && k.startsWith(wsPrefix);
    crossoverCache.deleteKeysMatching(matchesWs);
    folderForceRefreshCooldown.deleteKeysMatching(matchesWs);
    campaignTaxonomyCache.invalidate(wsPrefix);
    campaignTaxonomyPinsCache.invalidate(wsPrefix);
    bumpWorkspaceScopeEpoch(parsedWs, ['folders']);
  } else {
    crossoverCache.invalidate();
    folderForceRefreshCooldown.invalidate();
    folderTrendsCache.invalidate();
    campaignTaxonomyCache.invalidate();
    campaignTaxonomyPinsCache.invalidate();
    bumpWorkspaceScopeEpoch(null, ['folders', 'trends']);
  }
}

export async function invalidateGlobalPulseCache(workspaceId = null, folderId = null) {
  const wid = parsePositiveInt(workspaceId);
  const fid = parsePositiveInt(folderId);

  if (wid !== null && fid !== null) {
    const folderPrefix = `ws:${wid}:pulse:${fid}:`;
    const allPrefix = `ws:${wid}:pulse:all:`;
    const matcher = (k) => typeof k === 'string' && (k.startsWith(folderPrefix) || k.startsWith(allPrefix));
    pulseMemoryCache.deleteKeysMatching(matcher);
    pulseForceRefreshCooldown.deleteKeysMatching(matcher);
    bumpWorkspaceScopeEpoch(wid, ['pulse']);
    return;
  }

  if (wid !== null) {
    const wsPrefix = `ws:${wid}:pulse:`;
    const matcher = (k) => typeof k === 'string' && k.startsWith(wsPrefix);
    pulseMemoryCache.deleteKeysMatching(matcher);
    pulseForceRefreshCooldown.deleteKeysMatching(matcher);
    bumpWorkspaceScopeEpoch(wid, ['pulse']);
    return;
  }

  pulseMemoryCache.invalidate();
  pulseForceRefreshCooldown.invalidate();
  bumpWorkspaceScopeEpoch(null, ['pulse']);
}
