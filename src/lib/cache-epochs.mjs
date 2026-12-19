/**
 * Monotonic Per-(Workspace, Scope) Cache Epoch Tracker (`src/lib/cache-epochs.mjs`)
 *
 * Pure Layer-1 leaf (imports ONLY `./validators.mjs`; 0 cycles).
 * Tracks strictly monotonic invalidation epochs per `(workspaceId, scope)` with
 * strict multi-workspace isolation and global/wildcard fan-out semantics.
 */

import { parseStrictPositiveInt } from './validators.mjs';

export const CANONICAL_CACHE_SCOPES = Object.freeze([
  'workspaces', 'workspace_settings', 'folders', 'keywords', 'pins', 'domains', 'creators', 'pulse',
  'newborn', 'watchlist', 'taxonomy', 'search', 'trends', 'typeahead', 'url_saves'
]);
const EDGE_SCOPE_PREFIX_ALIASES = Object.freeze({
  creators: Object.freeze(['creators', 'pinarchive']),
  pins: Object.freeze(['pins', 'pin:']),
  workspace_settings: Object.freeze(['workspace_settings', 'workspaces:settings', 'settings'])
});
const SEARCH_ENTITY_SCOPES = Object.freeze(['creators', 'domains', 'keywords', 'folders', 'pins']);
const DIRECT_CANONICAL_DEPENDENTS = Object.freeze({
  creators: Object.freeze(['watchlist', 'pins', 'folders', 'search']),
  domains: Object.freeze(['folders', 'pulse', 'pins', 'search']),
  keywords: Object.freeze(['folders', 'search']),
  folders: Object.freeze(['search']),
  pins: Object.freeze(['folders', 'search']),
  watchlist: Object.freeze(['creators', 'pins', 'folders', 'search']),
  taxonomy: Object.freeze(['folders', 'keywords', 'pins', 'trends', 'search']),
  newborn: Object.freeze(['folders', 'pulse', 'search']),
  settings: Object.freeze(['workspace_settings'])
});

const DYNAMIC_ENTITY_SCOPE_RE = /^(?:folder_f|kw_k|pulse_f)_(.+)$/;

export function isDynamicEntityScope(scope) {
  const clean = String(scope || '').trim().toLowerCase();
  if (!clean) return false;
  const m = DYNAMIC_ENTITY_SCOPE_RE.exec(clean);
  if (!m) return false;
  return m[1] !== 'all';
}

export function getEdgePrefixesForScope(scope) {
  const clean = String(scope || '').trim().toLowerCase();
  if (!clean) return [];
  return EDGE_SCOPE_PREFIX_ALIASES[clean] || [clean];
}

export function expandCanonicalDependentScopes(scopes, { folderScoped = false, keywordScoped = false, pinScoped = false } = {}) {
  const out = new Set();
  if (!scopes) return out;
  const queue = [];
  const enqueue = (scope) => {
    const clean = String(scope || '').trim().toLowerCase();
    if (!clean || out.has(clean)) return;
    out.add(clean);
    queue.push(clean);
  };
  const input = typeof scopes === 'string' ? scopes.split(',') : scopes;
  for (const raw of input) enqueue(raw);
  for (let i = 0; i < queue.length; i += 1) {
    const clean = queue[i];
    const deps = DIRECT_CANONICAL_DEPENDENTS[clean];
    if (deps) {
      for (const d of deps) {
        if (pinScoped && clean === 'watchlist' && d === 'creators') continue;
        enqueue(d);
      }
    }
    if (!folderScoped && !keywordScoped && !pinScoped && (clean === 'keywords' || clean === 'folders')) {
      enqueue('taxonomy');
    }
  }
  for (const entityScope of SEARCH_ENTITY_SCOPES) {
    if (out.has(entityScope)) {
      enqueue('search');
      break;
    }
  }
  return out;
}

const MAX_TRACKED_WORKSPACES = 500;
const MAX_STATIC_SCOPES_PER_BUCKET = 64;
const MAX_DYNAMIC_ENTITY_SCOPES = 512;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function createTwoTierScopeBucket(staticFloor = 0, dynamicFloor = 0) {
  return {
    staticCounts: new Map(),
    staticEvictedFloor: staticFloor,
    dynamicCounts: new Map(),
    dynamicEvictedFloor: dynamicFloor
  };
}

let globalAllEpoch = 0;
let globalAnyEpoch = 0;
let workspaceStaticScopeEvictedFloor = 0;
let workspaceDynamicScopeEvictedFloor = 0;
const globalScopeBucket = createTwoTierScopeBucket();
const workspaceAllBucket = { counts: new Map(), evictedFloor: 0 };
const workspaceAnyBucket = { counts: new Map(), evictedFloor: 0 };
const workspaceScopeBuckets = new Map();

function normalizeSingleScope(raw) {
  const clean = String(raw || '').trim().toLowerCase().slice(0, 64);
  if (!clean || clean === 'all' || clean === 'global' || clean === '*') return null;
  return clean;
}

function parseScopeList(scopes) {
  if (!scopes) return null;
  const rawList = Array.isArray(scopes) || scopes instanceof Set
    ? Array.from(scopes)
    : (typeof scopes === 'string' ? scopes.split(',') : []);
  const norm = new Set();
  for (const raw of rawList) {
    const clean = String(raw || '').trim().toLowerCase().slice(0, 64);
    if (!clean) continue;
    if (clean === 'all' || clean === 'global' || clean === '*') return null;
    norm.add(clean);
    const colonIdx = clean.indexOf(':');
    if (colonIdx > 0) norm.add(clean.slice(0, colonIdx));
  }
  return norm.size > 0 ? norm : null;
}

function readWorkspaceBucketCounter(bucket, wid) {
  const val = bucket.counts.get(wid);
  return val !== undefined ? val : bucket.evictedFloor;
}

function incrementWorkspaceBucketCounter(bucket, wid) {
  const existing = bucket.counts.get(wid);
  if (existing !== undefined) {
    const next = existing + 1;
    bucket.counts.delete(wid);
    bucket.counts.set(wid, next);
    return next;
  }
  if (bucket.counts.size >= MAX_TRACKED_WORKSPACES) {
    const oldestKey = bucket.counts.keys().next().value;
    const oldestVal = bucket.counts.get(oldestKey) || 0;
    if (oldestVal > bucket.evictedFloor) bucket.evictedFloor = oldestVal;
    bucket.counts.delete(oldestKey);
  }
  const next = bucket.evictedFloor + 1;
  bucket.counts.set(wid, next);
  return next;
}

function readTieredScopeCounter(bucket, scope, { externalStaticFloor = 0, externalDynamicFloor = 0, touchLru = true } = {}) {
  const isDynamic = isDynamicEntityScope(scope);
  if (!bucket) return isDynamic ? externalDynamicFloor : externalStaticFloor;
  if (isDynamic) {
    const val = bucket.dynamicCounts.get(scope);
    if (val !== undefined) {
      if (touchLru) {
        bucket.dynamicCounts.delete(scope);
        bucket.dynamicCounts.set(scope, val);
      }
      return val;
    }
    return bucket.dynamicEvictedFloor;
  }
  const val = bucket.staticCounts.get(scope);
  return val !== undefined ? val : bucket.staticEvictedFloor;
}

function incrementTieredScopeCounter(bucket, scope) {
  if (isDynamicEntityScope(scope)) {
    const existing = bucket.dynamicCounts.get(scope);
    if (existing !== undefined) {
      const next = existing + 1;
      bucket.dynamicCounts.delete(scope);
      bucket.dynamicCounts.set(scope, next);
      return next;
    }
    if (bucket.dynamicCounts.size >= MAX_DYNAMIC_ENTITY_SCOPES) {
      const oldestKey = bucket.dynamicCounts.keys().next().value;
      const oldestVal = bucket.dynamicCounts.get(oldestKey) || 0;
      if (oldestVal > bucket.dynamicEvictedFloor) bucket.dynamicEvictedFloor = oldestVal;
      bucket.dynamicCounts.delete(oldestKey);
    }
    const next = bucket.dynamicEvictedFloor + 1;
    bucket.dynamicCounts.set(scope, next);
    return next;
  }
  const existing = bucket.staticCounts.get(scope);
  if (existing !== undefined) {
    const next = existing + 1;
    bucket.staticCounts.delete(scope);
    bucket.staticCounts.set(scope, next);
    return next;
  }
  if (bucket.staticCounts.size >= MAX_STATIC_SCOPES_PER_BUCKET) {
    const oldestKey = bucket.staticCounts.keys().next().value;
    const oldestVal = bucket.staticCounts.get(oldestKey) || 0;
    if (oldestVal > bucket.staticEvictedFloor) bucket.staticEvictedFloor = oldestVal;
    bucket.staticCounts.delete(oldestKey);
  }
  const next = bucket.staticEvictedFloor + 1;
  bucket.staticCounts.set(scope, next);
  return next;
}

function getOrCreateWorkspaceScopeBucket(wid) {
  let bucket = workspaceScopeBuckets.get(wid);
  if (bucket) {
    workspaceScopeBuckets.delete(wid);
    workspaceScopeBuckets.set(wid, bucket);
    return bucket;
  }
  if (workspaceScopeBuckets.size >= MAX_TRACKED_WORKSPACES) {
    const oldestWid = workspaceScopeBuckets.keys().next().value;
    const oldestBucket = workspaceScopeBuckets.get(oldestWid);
    if (oldestBucket) {
      let maxStatic = oldestBucket.staticEvictedFloor || 0;
      for (const val of oldestBucket.staticCounts.values()) {
        if (val > maxStatic) maxStatic = val;
      }
      if (maxStatic > workspaceStaticScopeEvictedFloor) workspaceStaticScopeEvictedFloor = maxStatic;
      let maxDynamic = oldestBucket.dynamicEvictedFloor || 0;
      for (const val of oldestBucket.dynamicCounts.values()) {
        if (val > maxDynamic) maxDynamic = val;
      }
      if (maxDynamic > workspaceDynamicScopeEvictedFloor) workspaceDynamicScopeEvictedFloor = maxDynamic;
    }
    workspaceScopeBuckets.delete(oldestWid);
  }
  bucket = createTwoTierScopeBucket(workspaceStaticScopeEvictedFloor, workspaceDynamicScopeEvictedFloor);
  workspaceScopeBuckets.set(wid, bucket);
  return bucket;
}

export function bumpWorkspaceScopeEpoch(workspaceId = null, scopes = null) {
  const wid = parsePositiveInt(workspaceId);
  const scopeSet = parseScopeList(scopes);

  if (wid === null) {
    globalAnyEpoch += 1;
    if (scopeSet === null) globalAllEpoch += 1;
    else for (const scope of scopeSet) incrementTieredScopeCounter(globalScopeBucket, scope);
  } else {
    incrementWorkspaceBucketCounter(workspaceAnyBucket, wid);
    if (scopeSet === null) incrementWorkspaceBucketCounter(workspaceAllBucket, wid);
    else {
      const scopeBucket = getOrCreateWorkspaceScopeBucket(wid);
      for (const scope of scopeSet) incrementTieredScopeCounter(scopeBucket, scope);
    }
  }

  return getCacheEpochSnapshot(wid);
}

export function getWorkspaceScopeEpoch(workspaceId = null, scope = 'all') {
  const wid = parsePositiveInt(workspaceId);
  const cleanScope = normalizeSingleScope(scope);
  if (cleanScope === null) {
    return (wid !== null ? readWorkspaceBucketCounter(workspaceAnyBucket, wid) : 0) + globalAnyEpoch;
  }
  const wsPart = wid !== null
    ? readTieredScopeCounter(workspaceScopeBuckets.get(wid), cleanScope, {
        externalStaticFloor: workspaceStaticScopeEvictedFloor,
        externalDynamicFloor: workspaceDynamicScopeEvictedFloor
      }) + readWorkspaceBucketCounter(workspaceAllBucket, wid)
    : 0;
  return wsPart + readTieredScopeCounter(globalScopeBucket, cleanScope) + globalAllEpoch;
}

export function isStaleAgainstEpoch(workspaceId = null, scope = 'all', capturedEpoch = 0) {
  if (capturedEpoch && typeof capturedEpoch === 'object') {
    const wid = workspaceId ?? capturedEpoch.workspace_id ?? null;
    const cleanScope = normalizeSingleScope(scope);
    const baseline = cleanScope === null
      ? Number(capturedEpoch.all)
      : Number(capturedEpoch.scopes?.[cleanScope] ?? capturedEpoch.all);
    if (!Number.isFinite(baseline) || baseline < 0) return false;
    return getWorkspaceScopeEpoch(wid, cleanScope ?? 'all') > baseline;
  }
  const expected = Number(capturedEpoch);
  if (!Number.isFinite(expected) || expected < 0) return false;
  return getWorkspaceScopeEpoch(workspaceId, scope) > expected;
}

export function captureCacheEpochVector(workspaceId = null, scopes = []) {
  const wid = parsePositiveInt(workspaceId);
  const rawList = Array.isArray(scopes) || scopes instanceof Set ? Array.from(scopes) : [scopes];
  const seen = new Set();
  const snapshots = [];
  for (const item of rawList) {
    const clean = normalizeSingleScope(item);
    const key = clean ?? 'all';
    if (!seen.has(key)) {
      seen.add(key);
      snapshots.push([key, getWorkspaceScopeEpoch(wid, key)]);
    }
  }
  return { workspaceId: wid, snapshots };
}

export function isEpochVectorStale(vector) {
  if (!vector || !Array.isArray(vector.snapshots) || vector.snapshots.length === 0) return false;
  for (const [scope, baseline] of vector.snapshots) {
    if (isStaleAgainstEpoch(vector.workspaceId, scope, baseline)) return true;
  }
  return false;
}

export function getCacheEpochSnapshot(workspaceId = null) {
  const wid = parsePositiveInt(workspaceId);
  const scopeNames = new Set(CANONICAL_CACHE_SCOPES);
  for (const s of globalScopeBucket.staticCounts.keys()) scopeNames.add(s);
  const wsBucket = wid !== null ? workspaceScopeBuckets.get(wid) : null;
  if (wsBucket) for (const s of wsBucket.staticCounts.keys()) scopeNames.add(s);
  const scopes = {};
  for (const s of scopeNames) {
    const wsPart = wid !== null
      ? readTieredScopeCounter(wsBucket, s, {
          externalStaticFloor: workspaceStaticScopeEvictedFloor,
          externalDynamicFloor: workspaceDynamicScopeEvictedFloor,
          touchLru: false
        }) + readWorkspaceBucketCounter(workspaceAllBucket, wid)
      : 0;
    scopes[s] = wsPart + readTieredScopeCounter(globalScopeBucket, s, { touchLru: false }) + globalAllEpoch;
  }
  return {
    workspace_id: wid,
    all: getWorkspaceScopeEpoch(wid, 'all'),
    global_epoch: globalAllEpoch,
    scopes
  };
}

export function _getCacheEpochTierStatsForTest(workspaceId = null) {
  const wid = parsePositiveInt(workspaceId);
  const bucket = wid !== null ? workspaceScopeBuckets.get(wid) : globalScopeBucket;
  return {
    workspace_id: wid,
    staticCount: bucket ? bucket.staticCounts.size : 0,
    staticEvictedFloor: bucket ? bucket.staticEvictedFloor : workspaceStaticScopeEvictedFloor,
    dynamicCount: bucket ? bucket.dynamicCounts.size : 0,
    dynamicEvictedFloor: bucket ? bucket.dynamicEvictedFloor : workspaceDynamicScopeEvictedFloor,
    maxStaticScopes: MAX_STATIC_SCOPES_PER_BUCKET,
    maxDynamicScopes: MAX_DYNAMIC_ENTITY_SCOPES,
    workspaceStaticScopeEvictedFloor,
    workspaceDynamicScopeEvictedFloor
  };
}

export function _resetCacheEpochsForTest() {
  globalAllEpoch = 0;
  globalAnyEpoch = 0;
  workspaceStaticScopeEvictedFloor = 0;
  workspaceDynamicScopeEvictedFloor = 0;
  globalScopeBucket.staticCounts.clear();
  globalScopeBucket.staticEvictedFloor = 0;
  globalScopeBucket.dynamicCounts.clear();
  globalScopeBucket.dynamicEvictedFloor = 0;
  workspaceAllBucket.counts.clear();
  workspaceAllBucket.evictedFloor = 0;
  workspaceAnyBucket.counts.clear();
  workspaceAnyBucket.evictedFloor = 0;
  workspaceScopeBuckets.clear();
}
