/**
 * Layer-3 Batched Workspace Cache Invalidation SSOT
 * (`src/modules/workspaces/workspace-invalidation.mjs`)
 *
 * Pure Layer-3 leaf (imports ONLY downward from L1/L2: `validators.mjs`,
 * `cache-registry.mjs`, `security-and-response.mjs`; 0 Tarjan SCCs, 0 dead exports).
 * Consolidates module-level invalidation into single-pass batched calls (`pinIds[]`,
 * `folderIds[]`, `keywordIds[]`) with Dual-ID narrowing and 1x epoch advancement.
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  CANONICAL_CACHE_SCOPES,
  invalidateWorkspaceCaches,
  getCacheEpochSnapshot
} from '../../lib/cache-registry.mjs';
import { invalidateWorkspaceEdgeCache } from '../../http/security-and-response.mjs';

const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
const parsePosInt = (val) => parseStrictPositiveInt(val, { allowLeadingZeros: true });

function normalizePositiveIds(single, list) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const n = parsePosInt(raw);
    if (n !== null && !seen.has(n)) { seen.add(n); out.push(n); }
  };
  if (single !== undefined && single !== null) push(single);
  if (Array.isArray(list) || list instanceof Set) for (const item of list) push(item);
  return out;
}

function normalizePinIds(single, list) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (raw === null || raw === undefined || (typeof raw !== 'string' && typeof raw !== 'number')) return;
    const clean = String(raw).trim();
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
  };
  if (single !== undefined && single !== null) push(single);
  if (Array.isArray(list) || list instanceof Set) for (const item of list) push(item);
  return out;
}

function normalizeScopes(scopes) {
  if (!scopes) return null;
  const rawList = Array.isArray(scopes) || scopes instanceof Set
    ? Array.from(scopes)
    : (typeof scopes === 'string' ? scopes.split(',') : []);
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === 'all' || clean === 'global' || clean === '*') return null;
    if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out.length > 0 ? out : null;
}

function extractNonCanonicalEdgePrefixes(rawPrefixes) {
  if (!rawPrefixes) return [];
  const list = Array.isArray(rawPrefixes) || rawPrefixes instanceof Set
    ? Array.from(rawPrefixes)
    : (typeof rawPrefixes === 'string' ? rawPrefixes.split(',') : []);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (CANONICAL_SCOPE_SET.has(lower) || lower === 'settings' || lower === 'all' || lower === 'global' || lower === '*') {
      continue;
    }
    if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

/**
 * Single-pass L3 workspace mutation invalidation (`1x` epoch bump, Dual-ID narrowed).
 * Canonical scopes automatically evict matching `edgeCache` prefixes inside
 * `invalidateWorkspaceCaches`; only custom non-canonical `edgePrefixes` (e.g.
 * `'api:overview'`, `'api:seeds'`) are forwarded to `invalidateWorkspaceEdgeCache`
 * so narrowed folder/keyword/pin epochs are NEVER widened by a redundant second call.
 */
export function invalidateWorkspaceMutation(
  workspaceId = null,
  {
    folderId = null,
    folderIds = null,
    keywordId = null,
    keywordIds = null,
    pinId = null,
    pinIds = null,
    scopes = null,
    edgePrefixes = null,
    skipFolderDirty = false
  } = {}
) {
  const wid = parsePosInt(workspaceId);
  const fids = normalizePositiveIds(folderId, folderIds);
  const kids = normalizePositiveIds(keywordId, keywordIds);
  const pids = normalizePinIds(pinId, pinIds);
  const normScopes = normalizeScopes(scopes);

  const result = invalidateWorkspaceCaches(wid, {
    ...(fids.length === 1 ? { folderId: fids[0] } : fids.length > 1 ? { folderIds: fids } : {}),
    ...(kids.length === 1 ? { keywordId: kids[0] } : kids.length > 1 ? { keywordIds: kids } : {}),
    ...(pids.length === 1 ? { pinId: pids[0] } : pids.length > 1 ? { pinIds: pids } : {}),
    ...(normScopes ? { scopes: normScopes } : {}),
    ...(skipFolderDirty ? { skipFolderDirty: true } : {})
  });

  const extraEdge = extractNonCanonicalEdgePrefixes(edgePrefixes);
  if (extraEdge.length > 0) {
    Promise.resolve(invalidateWorkspaceEdgeCache(wid, ...extraEdge)).catch(() => {});
  }
  return result;
}

/**
 * Batched L3 pin-entity mutation invalidation (`251x -> 1x` single Set-backed pass).
 * Combines `pinId` and `pinIds` into one batched invalidation alongside optional
 * `folderId`/`folderIds` and explicit `scopes` (defaulting strictly to `['pins']`).
 */
export function invalidatePinBatchMutation(
  workspaceId = null,
  {
    pinId = null,
    pinIds = null,
    folderId = null,
    folderIds = null,
    scopes = ['pins'],
    edgePrefixes = null
  } = {}
) {
  const pids = normalizePinIds(pinId, pinIds);
  return invalidateWorkspaceMutation(workspaceId, {
    pinIds: pids,
    folderId,
    folderIds,
    scopes,
    edgePrefixes
  });
}

/**
 * Synchronous post-crawl fan-out cache flush returning the fresh epoch snapshot.
 * Strictly avoids double-invoking `invalidateWorkspaceCaches` on canonical scopes.
 */
export function flushWorkspaceFanoutCachesSync({
  workspaceId = null,
  folderId = null,
  folderIds = null,
  keywordId = null,
  keywordIds = null,
  scopes = null
} = {}) {
  const wid = parsePosInt(workspaceId);
  const normScopes = normalizeScopes(scopes);
  const extraEdge = extractNonCanonicalEdgePrefixes(normScopes);
  invalidateWorkspaceMutation(wid, {
    folderId,
    folderIds,
    keywordId,
    keywordIds,
    scopes: normScopes,
    edgePrefixes: extraEdge
  });
  return getCacheEpochSnapshot(wid);
}
