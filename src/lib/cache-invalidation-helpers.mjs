/**
 * Narrowed Cache Key Matchers & Selective Entity Eviction Helpers
 * (`src/lib/cache-invalidation-helpers.mjs`)
 *
 * Pure Layer-1 leaf (0 imports; 0 cycles) used by `cache-invalidation.mjs`
 * and `cache-registry.mjs` to enforce folder/keyword/pin/domain scope isolation.
 */

export const FOLDER_EXACT_CACHES = new Set([
  'crossoverCache',
  'crossoverSummaryCache',
  'crossoverViewCache',
  'folderForceRefreshCooldown',
  'scopedTaxonomyCache',
  'scopedTaxonomyPinsCache',
  'folderDetailCache',
  'folderCreatorsCache',
  'folderPromotedAdsCache'
]);

const FOLDER_PREFIX_RE = /^ws:\d+:folder:(\d+)(?::|$)/;
const DOMAIN_QUERY_FOLDER_RE = /(?:^|[?&])folderId=(\d+)(?:&|$)/;

export function extractDomainCacheFolderId(key) {
  const raw = String(key || '');
  const prefixMatch = FOLDER_PREFIX_RE.exec(raw);
  if (prefixMatch) return prefixMatch[1];
  const queryMatch = DOMAIN_QUERY_FOLDER_RE.exec(raw);
  return queryMatch ? queryMatch[1] : null;
}

export function evictMatchingKeys(cache, predicate) {
  if (!cache) return;
  if (typeof cache.deleteKeysMatching === 'function') cache.deleteKeysMatching(predicate);
  else if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
    for (const k of Array.from(cache.keys())) {
      if (predicate(k)) cache.delete(k);
    }
  }
}

function keySegmentAfterPrefix(key, prefix) {
  if (typeof key !== 'string' || !key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const colonIdx = rest.indexOf(':');
  return colonIdx === -1 ? rest : rest.slice(0, colonIdx);
}

export function evictScopedSegmentKeys(cache, basePfx, ids, extraSeg = null) {
  const targets = new Set(extraSeg !== null ? [extraSeg] : []);
  for (const id of ids) targets.add(String(id));
  evictMatchingKeys(cache, (k) => {
    const seg = keySegmentAfterPrefix(k, basePfx);
    return seg !== null && targets.has(seg);
  });
}

export function evictFolderOrKeywordCache(cache, wid, fids, kids, includeFolders, includeKeywords) {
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
    if (fidTargets) {
      const fSeg = keySegmentAfterPrefix(k, folderPfx);
      if (fSeg !== null) return fidTargets.has(fSeg);
    }
    if (kidTargets) {
      const k1 = keySegmentAfterPrefix(k, kwPfx);
      if (k1 !== null) return kidTargets.has(k1);
      const k2 = keySegmentAfterPrefix(k, keywordPfx);
      if (k2 !== null) return kidTargets.has(k2);
    }
    return false;
  });
}

export function evictDomainIntelligenceForFolders(cache, wid, fids) {
  const wsPrefix = `ws:${wid}:`;
  const fidTargets = new Set(Array.from(fids, String));
  evictMatchingKeys(cache, (k) => {
    if (typeof k !== 'string' || !k.startsWith(wsPrefix)) return false;
    const fid = extractDomainCacheFolderId(k);
    return fid === null || fidTargets.has(fid);
  });
}

export function evictDomainIntelligenceForFolderGlobal(cache, fid) {
  const target = String(fid);
  evictMatchingKeys(cache, (k) => {
    if (typeof k !== 'string') return false;
    const keyFid = extractDomainCacheFolderId(k);
    return keyFid === null || keyFid === target;
  });
}

export function evictPinScopedCache(cache, wid, pids) {
  const wsPrefix = `ws:${wid}:`;
  const pinPfx = `${wsPrefix}pin:`;
  let hasColonPid = false;
  for (const pid of pids) {
    if (pid.includes(':')) { hasColonPid = true; break; }
  }
  evictMatchingKeys(cache, (k) => {
    if (typeof k !== 'string' || !k.startsWith(wsPrefix)) return false;
    const pinSeg = keySegmentAfterPrefix(k, pinPfx);
    if (pinSeg !== null) {
      if (pids.has(pinSeg)) return true;
      if (!hasColonPid) return false;
    }
    if (!hasColonPid) return k.slice(wsPrefix.length).split(':').some((part) => pids.has(part));
    for (const pid of pids) {
      if (k.endsWith(`:${pid}`) || k.includes(`:${pid}:`)) return true;
    }
    return false;
  });
}
