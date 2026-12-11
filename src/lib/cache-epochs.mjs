/**
 * Monotonic Per-(Workspace, Scope) Cache Epoch Tracker (`src/lib/cache-epochs.mjs`)
 *
 * Pure Layer-1 leaf (imports ONLY `./validators.mjs`; 0 cycles).
 * Tracks strictly monotonic invalidation epochs per `(workspaceId, scope)` with
 * strict multi-workspace isolation and global/wildcard fan-out semantics.
 */

import { parseStrictPositiveInt } from './validators.mjs';

const CANONICAL_CACHE_SCOPES = Object.freeze([
  'folders', 'keywords', 'pins', 'domains', 'creators', 'pulse',
  'newborn', 'watchlist', 'search', 'trends', 'typeahead', 'visual_lens'
]);
const MAX_TRACKED_WORKSPACES = 500;
const MAX_SCOPES_PER_BUCKET = 64;
const parsePositiveInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

let globalAllEpoch = 0;
let globalAnyEpoch = 0;
const globalScopeEpochs = new Map();
const workspaceAllEpochs = new Map();
const workspaceAnyEpochs = new Map();
const workspaceScopeEpochs = new Map();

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

function incrementCounter(map, key, maxEntries) {
  if (!map.has(key) && map.size >= maxEntries) map.delete(map.keys().next().value);
  const next = (map.get(key) || 0) + 1;
  map.set(key, next);
  return next;
}

function getOrCreateWorkspaceScopeMap(wid) {
  let map = workspaceScopeEpochs.get(wid);
  if (!map) {
    if (workspaceScopeEpochs.size >= MAX_TRACKED_WORKSPACES) {
      workspaceScopeEpochs.delete(workspaceScopeEpochs.keys().next().value);
    }
    map = new Map();
    workspaceScopeEpochs.set(wid, map);
  }
  return map;
}

export function bumpWorkspaceScopeEpoch(workspaceId = null, scopes = null) {
  const wid = parsePositiveInt(workspaceId);
  const scopeSet = parseScopeList(scopes);

  if (wid === null) {
    globalAnyEpoch += 1;
    if (scopeSet === null) globalAllEpoch += 1;
    else for (const scope of scopeSet) incrementCounter(globalScopeEpochs, scope, MAX_SCOPES_PER_BUCKET);
  } else {
    incrementCounter(workspaceAnyEpochs, wid, MAX_TRACKED_WORKSPACES);
    if (scopeSet === null) incrementCounter(workspaceAllEpochs, wid, MAX_TRACKED_WORKSPACES);
    else {
      const scopeMap = getOrCreateWorkspaceScopeMap(wid);
      for (const scope of scopeSet) incrementCounter(scopeMap, scope, MAX_SCOPES_PER_BUCKET);
    }
  }

  return getCacheEpochSnapshot(wid);
}

export function getWorkspaceScopeEpoch(workspaceId = null, scope = 'all') {
  const wid = parsePositiveInt(workspaceId);
  const cleanScope = normalizeSingleScope(scope);
  if (cleanScope === null) {
    return (wid !== null ? (workspaceAnyEpochs.get(wid) || 0) : 0) + globalAnyEpoch;
  }
  const wsPart = wid !== null
    ? (workspaceScopeEpochs.get(wid)?.get(cleanScope) || 0) + (workspaceAllEpochs.get(wid) || 0)
    : 0;
  return wsPart + (globalScopeEpochs.get(cleanScope) || 0) + globalAllEpoch;
}

export function getCacheEpochSnapshot(workspaceId = null) {
  const wid = parsePositiveInt(workspaceId);
  const scopeNames = new Set(CANONICAL_CACHE_SCOPES);
  for (const s of globalScopeEpochs.keys()) scopeNames.add(s);
  const wsMap = wid !== null ? workspaceScopeEpochs.get(wid) : null;
  if (wsMap) for (const s of wsMap.keys()) scopeNames.add(s);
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
  globalScopeEpochs.clear();
  workspaceAllEpochs.clear();
  workspaceAnyEpochs.clear();
  workspaceScopeEpochs.clear();
}
