/**
 * Process-Local Cache & Invalidation Registry (`src/lib/cache-registry.mjs`)
 *
 * Layer-1 leaf owning cross-module in-memory caches and workspace-scoped invalidators
 * for Campaign Folders Crossover and Global 24h Pulse.
 * Eliminates cross-feature imports solely for cache invalidation.
 */

import { parseStrictPositiveInt } from './validators.mjs';
import { TtlSingleflightCache } from './ttl-cache.mjs';
import { requestContextStorage } from '../http/security-and-response.mjs';

const DEFAULT_WS_ID = 1;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

// ============================================================================
// 1. Campaign Folders Crossover & Trends Caches
// ============================================================================

export const CROSSOVER_TTL_MS = 10 * 60 * 1000;
const CROSSOVER_CACHE_MAX = 50;
const CROSSOVER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const FOLDER_TRENDS_CACHE_MAX = 100;
const FOLDER_TRENDS_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const FOLDER_FORCE_REFRESH_COOLDOWN_MS = 15 * 1000;
const CAMPAIGN_TAXONOMY_TTL_MS = 5 * 60 * 1000;
const CAMPAIGN_TAXONOMY_CACHE_MAX = 60;
const CAMPAIGN_TAXONOMY_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const CAMPAIGN_TAXONOMY_PINS_CACHE_MAX = 120;
const CAMPAIGN_TAXONOMY_PINS_CACHE_MAX_BYTES = 16 * 1024 * 1024;

export const crossoverCache = new TtlSingleflightCache({
  maxEntries: CROSSOVER_CACHE_MAX,
  maxBytes: CROSSOVER_CACHE_MAX_BYTES,
  defaultTtlMs: CROSSOVER_TTL_MS
});

export const campaignTaxonomyCache = new TtlSingleflightCache({
  maxEntries: CAMPAIGN_TAXONOMY_CACHE_MAX,
  maxBytes: CAMPAIGN_TAXONOMY_CACHE_MAX_BYTES,
  defaultTtlMs: CAMPAIGN_TAXONOMY_TTL_MS
});

export const campaignTaxonomyPinsCache = new TtlSingleflightCache({
  maxEntries: CAMPAIGN_TAXONOMY_PINS_CACHE_MAX,
  maxBytes: CAMPAIGN_TAXONOMY_PINS_CACHE_MAX_BYTES,
  defaultTtlMs: CAMPAIGN_TAXONOMY_TTL_MS
});

export const folderTrendsCache = new TtlSingleflightCache({
  maxEntries: FOLDER_TRENDS_CACHE_MAX,
  maxBytes: FOLDER_TRENDS_CACHE_MAX_BYTES,
  defaultTtlMs: 60 * 60 * 1000
});

export const folderForceRefreshCooldown = new TtlSingleflightCache({
  maxEntries: 200,
  defaultTtlMs: FOLDER_FORCE_REFRESH_COOLDOWN_MS
});

export function cacheFolderTrends(term, data) {
  if (!term || typeof term !== 'string') return;
  const cleanTerm = term.trim().toLowerCase();
  if (cleanTerm) {
    folderTrendsCache.set(cleanTerm, data);
  }
}

export function buildFolderCacheKey(folderId, workspaceId = null) {
  const fid = Number(folderId);
  const storeWs = requestContextStorage?.getStore?.()?.workspaceId;
  const parsedWs = parsePositiveInt(workspaceId ?? storeWs) ?? DEFAULT_WS_ID;
  return `ws:${parsedWs}:folder:${fid}`;
}

/**
 * Invalidate in-memory crossover cache for a folder, workspace, or globally.
 */
export function invalidateFolderCache(folderId = null, workspaceId = null) {
  const parsedWs = parsePositiveInt(workspaceId);
  if (folderId) {
    const fid = Number(folderId);
    if (parsedWs !== null) {
      const scopedKey = buildFolderCacheKey(fid, parsedWs);
      const scopedTaxPrefix = `${scopedKey}:`;
      crossoverCache.delete(scopedKey);
      folderForceRefreshCooldown.delete(scopedKey);
      campaignTaxonomyCache.invalidate(scopedTaxPrefix);
      campaignTaxonomyPinsCache.invalidate(scopedTaxPrefix);
    } else {
      const storeWs = parsePositiveInt(requestContextStorage?.getStore?.()?.workspaceId);
      if (storeWs !== null) {
        const ctxKey = buildFolderCacheKey(fid, storeWs);
        const ctxTaxPrefix = `${ctxKey}:`;
        crossoverCache.delete(ctxKey);
        folderForceRefreshCooldown.delete(ctxKey);
        campaignTaxonomyCache.invalidate(ctxTaxPrefix);
        campaignTaxonomyPinsCache.invalidate(ctxTaxPrefix);
      }
      const suffix = `:folder:${fid}`;
      const taxMid = `:folder:${fid}:`;
      const matchesFolder = (k) => k === String(fid) || (typeof k === 'string' && k.endsWith(suffix));
      const matchesTaxFolder = (k) => typeof k === 'string' && k.includes(taxMid);
      crossoverCache.deleteKeysMatching(matchesFolder);
      folderForceRefreshCooldown.deleteKeysMatching(matchesFolder);
      campaignTaxonomyCache.deleteKeysMatching(matchesTaxFolder);
      campaignTaxonomyPinsCache.deleteKeysMatching(matchesTaxFolder);
    }
  } else if (parsedWs !== null) {
    const wsPrefix = `ws:${parsedWs}:folder:`;
    const matchesWs = (k) => typeof k === 'string' && k.startsWith(wsPrefix);
    crossoverCache.deleteKeysMatching(matchesWs);
    folderForceRefreshCooldown.deleteKeysMatching(matchesWs);
    campaignTaxonomyCache.invalidate(wsPrefix);
    campaignTaxonomyPinsCache.invalidate(wsPrefix);
  } else {
    crossoverCache.invalidate();
    folderForceRefreshCooldown.invalidate();
    folderTrendsCache.invalidate();
    campaignTaxonomyCache.invalidate();
    campaignTaxonomyPinsCache.invalidate();
  }
}

// ============================================================================
// 2. Global 24h Pulse Caches & Stampede Guards
// ============================================================================

const PULSE_MEMORY_CACHE_MAX = 25;
const PULSE_MEMORY_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const PULSE_MEMORY_TTL_MS = 120_000;
const PULSE_FORCE_REFRESH_COOLDOWN_MS = 15_000;
export const PULSE_MAX_PAYLOAD_BYTES = 900 * 1024; // 900 KB hard wire payload ceiling

export const pulseMemoryCache = new TtlSingleflightCache({
  maxEntries: PULSE_MEMORY_CACHE_MAX,
  maxBytes: PULSE_MEMORY_CACHE_MAX_BYTES,
  defaultTtlMs: PULSE_MEMORY_TTL_MS
});

export const pulseForceRefreshCooldown = new TtlSingleflightCache({
  maxEntries: 200,
  defaultTtlMs: PULSE_FORCE_REFRESH_COOLDOWN_MS
});

/**
 * Invalidate in-memory pulse caches.
 * When workspaceId (and optionally folderId) are positive integers, performs
 * workspace/folder-scoped invalidation without evicting other tenants.
 */
export async function invalidateGlobalPulseCache(workspaceId = null, folderId = null) {
  const wid = parsePositiveInt(workspaceId);
  const fid = parsePositiveInt(folderId);

  if (wid !== null && fid !== null) {
    const folderPrefix = `ws:${wid}:pulse:${fid}:`;
    const allPrefix = `ws:${wid}:pulse:all:`;
    const matcher = (k) => typeof k === 'string' && (k.startsWith(folderPrefix) || k.startsWith(allPrefix));
    pulseMemoryCache.deleteKeysMatching(matcher);
    pulseForceRefreshCooldown.deleteKeysMatching(matcher);
    return;
  }

  if (wid !== null) {
    const wsPrefix = `ws:${wid}:pulse:`;
    const matcher = (k) => typeof k === 'string' && k.startsWith(wsPrefix);
    pulseMemoryCache.deleteKeysMatching(matcher);
    pulseForceRefreshCooldown.deleteKeysMatching(matcher);
    return;
  }

  pulseMemoryCache.invalidate();
  pulseForceRefreshCooldown.invalidate();
}
