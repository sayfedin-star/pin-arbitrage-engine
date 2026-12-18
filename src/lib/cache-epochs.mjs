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

export function getEdgePrefixesForScope(scope) {
  const clean = String(scope || '').trim().toLowerCase();
  if (!clean) return [];
  return EDGE_SCOPE_PREFIX_ALIASES[clean] || [clean];
}

export function expandCanonicalDependentScopes(scopes, { folderScoped = false, keywordScoped = false } = {}) {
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
      for (const d of deps) enqueue(d);
    }
    if (!folderScoped && !keywordScoped && (clean === 'keywords' || clean === 'folders')) {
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
const MAX_SCOPES_PER_BUCKET = 64;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

let globalAllEpoch = 0;
let globalAnyEpoch = 0;
let workspaceScopeEvictedFloor = 0;
const globalScopeBucket = { counts: new Map(), evictedFloor: 0 };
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

function readCounter(bucket, key, externalFloor = 0) {
  const baseFloor = bucket ? Math.max(bucket.evictedFloor, externalFloor) : externalFloor;
  if (!bucket) return baseFloor;
  return Math.max(bucket.counts.get(key) || 0, baseFloor);
}

function incrementCounter(bucket, key, maxEntries, externalFloor = 0) {
  if (!bucket.counts.has(key) && bucket.counts.size >= maxEntries) {
    const oldestKey = bucket.counts.keys().next().value;
    const oldestVal = bucket.counts.get(oldestKey) || 0;
    if (oldestVal > bucket.evictedFloor) bucket.evictedFloor = oldestVal;
    bucket.counts.delete(oldestKey);
  }
  const baseFloor = Math.max(bucket.evictedFloor, externalFloor);
  const next = Math.max(bucket.counts.get(key) || 0, baseFloor) + 1;
  bucket.counts.set(key, next);
  return next;
}

function getOrCreateWorkspaceScopeBucket(wid) {
  let bucket = workspaceScopeBuckets.get(wid);
  if (!bucket) {
    if (workspaceScopeBuckets.size >= MAX_TRACKED_WORKSPACES) {
      const oldestWid = workspaceScopeBuckets.keys().next().value;
      const oldestBucket = workspaceScopeBuckets.get(oldestWid);
      let maxVal = oldestBucket?.evictedFloor || 0;
      if (oldestBucket) {
        for (const val of oldestBucket.counts.values()) {
          if (val > maxVal) maxVal = val;
        }
      }
      if (maxVal > workspaceScopeEvictedFloor) workspaceScopeEvictedFloor = maxVal;
      workspaceScopeBuckets.delete(oldestWid);
    }
    bucket = { counts: new Map(), evictedFloor: workspaceScopeEvictedFloor };
    workspaceScopeBuckets.set(wid, bucket);
  }
  return bucket;
}

export function bumpWorkspaceScopeEpoch(workspaceId = null, scopes = null) {
  const wid = parsePositiveInt(workspaceId);
  const scopeSet = parseScopeList(scopes);

  if (wid === null) {
    globalAnyEpoch += 1;
    if (scopeSet === null) globalAllEpoch += 1;
    else for (const scope of scopeSet) incrementCounter(globalScopeBucket, scope, MAX_SCOPES_PER_BUCKET);
  } else {
    incrementCounter(workspaceAnyBucket, wid, MAX_TRACKED_WORKSPACES);
    if (scopeSet === null) incrementCounter(workspaceAllBucket, wid, MAX_TRACKED_WORKSPACES);
    else {
      const scopeBucket = getOrCreateWorkspaceScopeBucket(wid);
      for (const scope of scopeSet) {
        incrementCounter(scopeBucket, scope, MAX_SCOPES_PER_BUCKET, workspaceScopeEvictedFloor);
      }
    }
  }

  return getCacheEpochSnapshot(wid);
}

export function getWorkspaceScopeEpoch(workspaceId = null, scope = 'all') {
  const wid = parsePositiveInt(workspaceId);
  const cleanScope = normalizeSingleScope(scope);
  if (cleanScope === null) {
    return (wid !== null ? readCounter(workspaceAnyBucket, wid) : 0) + globalAnyEpoch;
  }
  const wsPart = wid !== null
    ? readCounter(workspaceScopeBuckets.get(wid), cleanScope, workspaceScopeEvictedFloor)
      + readCounter(workspaceAllBucket, wid)
    : 0;
  return wsPart + readCounter(globalScopeBucket, cleanScope) + globalAllEpoch;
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
  for (const s of globalScopeBucket.counts.keys()) scopeNames.add(s);
  const wsBucket = wid !== null ? workspaceScopeBuckets.get(wid) : null;
  if (wsBucket) for (const s of wsBucket.counts.keys()) scopeNames.add(s);
  const scopes = {};
  for (const s of scopeNames) scopes[s] = getWorkspaceScopeEpoch(wid, s);
  return {
    workspace_id: wid,
    all: getWorkspaceScopeEpoch(wid, 'all'),
    global_epoch: globalAllEpoch,
    scopes
  };
}

export function _resetCacheEpochsForTest() {
  globalAllEpoch = 0;
  globalAnyEpoch = 0;
  workspaceScopeEvictedFloor = 0;
  globalScopeBucket.counts.clear();
  globalScopeBucket.evictedFloor = 0;
  workspaceAllBucket.counts.clear();
  workspaceAllBucket.evictedFloor = 0;
  workspaceAnyBucket.counts.clear();
  workspaceAnyBucket.evictedFloor = 0;
  workspaceScopeBuckets.clear();
}
