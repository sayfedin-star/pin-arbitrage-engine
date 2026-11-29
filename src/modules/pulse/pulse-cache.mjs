/**
 * Global 24-Hour Algorithmic Pulse Cache & Stampede Guard Singletons
 * Extracted from src/modules/pulse/service.mjs
 *
 * Pure leaf module: instantiates `pulseMemoryCache`, `pulseForceRefreshCooldown`,
 * and `inflightPulse` ONCE as process-local singletons.
 */

import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';

// Bounded Process-Local LRU Cache (max 25 entries, 120s TTL) with Epoch Invalidation
export const PULSE_MEMORY_CACHE_MAX = 25;
export const PULSE_MEMORY_TTL_MS = 120_000;
export const PULSE_MAX_PAYLOAD_BYTES = 900 * 1024; // 900 KB hard wire payload ceiling
export const pulseMemoryCache = new TtlSingleflightCache({
  maxEntries: PULSE_MEMORY_CACHE_MAX,
  defaultTtlMs: PULSE_MEMORY_TTL_MS
});

// Per-key force-refresh cooldown (15s cooldown)
export const PULSE_FORCE_REFRESH_COOLDOWN_MS = 15_000;
export const pulseForceRefreshCooldown = new TtlSingleflightCache({
  maxEntries: 200,
  defaultTtlMs: PULSE_FORCE_REFRESH_COOLDOWN_MS
});

// In-flight deduplication map backed by pulseMemoryCache
export const inflightPulse = pulseMemoryCache.inflight;

function parsePositiveInt(val) {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val > 0 ? val : null;
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * Invalidate in-memory pulse caches.
 * When workspaceId (and optionally folderId) are positive integers, performs
 * workspace/folder-scoped invalidation without evicting other tenants.
 * When called with no arguments (or legacy non-numeric env/ctx args), advances the global epoch.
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
