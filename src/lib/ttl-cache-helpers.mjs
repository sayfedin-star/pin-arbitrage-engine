/**
 * src/lib/ttl-cache-helpers.mjs
 *
 * Pure key/scope normalization, external epoch-vector verification, and approximate
 * byte-size estimation helpers for `src/lib/ttl-cache.mjs` (Layer-1 leaf; 0 cycles).
 */

import { getWorkspaceScopeEpoch, isStaleAgainstEpoch, isEpochVectorStale } from './cache-epochs.mjs';

const WS_KEY_PREFIX_RE = /^ws:([1-9]\d*):/;

export function normalizeEpochScopeList(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) || raw instanceof Set ? Array.from(raw) : [raw];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '').trim().toLowerCase();
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

export function extractWorkspaceIdFromKey(key, explicitWs) {
  if (explicitWs !== undefined && explicitWs !== null && explicitWs !== '') {
    const n = Number(explicitWs);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  const m = WS_KEY_PREFIX_RE.exec(String(key || ''));
  return m ? Number(m[1]) : null;
}

export function verifyExternalEpochSpec(cache, k, spec, opts) {
  if (spec === undefined || spec === null) return { valid: true, vector: null };
  if (typeof spec === 'object') {
    if (Array.isArray(spec.snapshots)) {
      if (spec.localEpoch !== undefined && spec.localEpoch !== null && !cache.isWriteValid(k, spec.localEpoch)) {
        return { valid: false, vector: null };
      }
      if (isEpochVectorStale(spec)) return { valid: false, vector: null };
      return { valid: true, vector: { workspaceId: spec.workspaceId ?? null, snapshots: spec.snapshots } };
    }
    const target = cache._resolveEpochTarget(k, opts);
    const wid = target.workspaceId ?? spec.workspace_id ?? spec.workspaceId ?? null;
    const scopeMap = (spec.scopes && typeof spec.scopes === 'object') ? spec.scopes : spec;
    const checkScopes = target.scopes.length > 0
      ? target.scopes
      : Object.keys(scopeMap).filter((s) => s !== 'workspace_id' && s !== 'workspaceId' && s !== 'global_epoch' && s !== 'all');
    const snapshots = [];
    for (const s of checkScopes) {
      const baseline = scopeMap[s] !== undefined ? Number(scopeMap[s]) : Number(spec.all);
      if (Number.isFinite(baseline) && baseline >= 0) {
        if (isStaleAgainstEpoch(wid, s, baseline)) return { valid: false, vector: null };
        snapshots.push([s, baseline]);
      }
    }
    return { valid: true, vector: snapshots.length > 0 ? { workspaceId: wid, snapshots } : null };
  }
  const target = cache._resolveEpochTarget(k, opts);
  const explicitSingle = normalizeEpochScopeList(opts.scopes ?? opts.scope);
  const checkScopes = explicitSingle.length > 0
    ? explicitSingle
    : (target.scopes.length > 0 ? [target.scopes[0]] : ['all']);
  if (checkScopes.some((s) => isStaleAgainstEpoch(target.workspaceId, s, spec))) {
    return { valid: false, vector: null };
  }
  return { valid: true, vector: null };
}

export function syncStoredReadEpochs(store, workspaceId, scopes) {
  const scopeSet = new Set(normalizeEpochScopeList(scopes));
  if (scopeSet.size === 0 || !store || store.size === 0) return;
  const targetWid = workspaceId === null || workspaceId === undefined ? null : Number(workspaceId);
  for (const entry of store.values()) {
    const ext = entry?.externalEpochs;
    if (!ext || !Array.isArray(ext.snapshots) || ext.snapshots.length === 0) continue;
    if (targetWid !== null && ext.workspaceId !== targetWid) continue;
    for (let i = 0; i < ext.snapshots.length; i++) {
      const [scope] = ext.snapshots[i];
      if (scopeSet.has(scope)) {
        ext.snapshots[i] = [scope, getWorkspaceScopeEpoch(ext.workspaceId, scope)];
      }
    }
  }
}

export function estimateApproxBytes(key, value) {
  let bytes = Buffer.byteLength(String(key || ''), 'utf8') + 64;
  if (value === null || value === undefined) return bytes;
  const seen = new WeakSet();
  const stack = [value];
  for (let visited = 0; stack.length > 0 && visited < 4096; visited++) {
    const cur = stack.pop();
    if (cur === null || cur === undefined) { bytes += 4; continue; }
    const t = typeof cur;
    if (t === 'string') { bytes += Buffer.byteLength(cur, 'utf8'); continue; }
    if (t === 'number' || t === 'boolean' || t === 'bigint') { bytes += 8; continue; }
    if (t !== 'object') { bytes += 16; continue; }
    if (ArrayBuffer.isView(cur)) { bytes += cur.byteLength; continue; }
    if (cur instanceof Date) { bytes += 32; continue; }
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      bytes += 32 + cur.length * 8;
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
    } else {
      bytes += 48;
      for (const [k, v] of Object.entries(cur)) { bytes += k.length + 16; stack.push(v); }
    }
  }
  return bytes + stack.length * 64;
}
