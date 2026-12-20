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

const MAX_BYTE_ESTIMATE_VISITS = 4096;
const CONTAINER_SAMPLE_SIZE = 32;
const MAX_ESTIMATE_DEPTH = 24;

function buildSampleIndices(length, maxSamples) {
  const out = [];
  if (length <= maxSamples) {
    for (let i = 0; i < length; i++) out.push(i);
    return out;
  }
  const step = (length - 1) / (maxSamples - 1);
  let prev = -1;
  for (let i = 0; i < maxSamples; i++) {
    const idx = Math.min(length - 1, Math.round(i * step));
    if (idx !== prev) { out.push(idx); prev = idx; }
  }
  return out;
}

function estimateRemainingNodeBytes(val, state) {
  if (val === null || val === undefined) return 4;
  const t = typeof val;
  if (t === 'string') return Buffer.byteLength(val, 'utf8');
  if (t === 'number' || t === 'boolean' || t === 'bigint') return 8;
  if (t !== 'object') return 16;
  if (ArrayBuffer.isView(val)) return val.byteLength;
  if (val instanceof Date) return 32;
  const avgObj = state.objSamples > 0 ? Math.round(state.objBytesSum / state.objSamples) : 0;
  const avgPrim = state.primSamples > 0 ? Math.round(state.primBytesSum / state.primSamples) : 32;
  const fallbackElem = avgObj > 0 ? avgObj : Math.max(64, avgPrim);
  if (Array.isArray(val)) return 32 + val.length * (8 + fallbackElem);
  if (val instanceof Map || val instanceof Set) return 48 + val.size * (16 + fallbackElem);
  if (avgObj > 0) return avgObj;
  return 48 + Object.keys(val).length * Math.max(32, avgPrim + 16);
}

function measureValueBytes(val, state, depth) {
  state.visits += 1;
  if (val === null || val === undefined) { state.primSamples += 1; state.primBytesSum += 4; return 4; }
  const t = typeof val;
  if (t === 'string') {
    const b = Buffer.byteLength(val, 'utf8');
    state.primSamples += 1;
    state.primBytesSum += b;
    return b;
  }
  if (t === 'number' || t === 'boolean' || t === 'bigint') { state.primSamples += 1; state.primBytesSum += 8; return 8; }
  if (t !== 'object') { state.primSamples += 1; state.primBytesSum += 16; return 16; }
  if (ArrayBuffer.isView(val)) return val.byteLength;
  if (val instanceof Date) return 32;
  if (state.seen.has(val)) return 0;
  if (state.visits >= MAX_BYTE_ESTIMATE_VISITS || depth >= MAX_ESTIMATE_DEPTH) {
    return estimateRemainingNodeBytes(val, state);
  }
  state.seen.add(val);

  if (Array.isArray(val)) {
    const len = val.length;
    let total = 32 + len * 8;
    if (len === 0) return total;
    if (len > CONTAINER_SAMPLE_SIZE) {
      const indices = buildSampleIndices(len, CONTAINER_SAMPLE_SIZE);
      let sampleBytes = 0;
      let sampled = 0;
      for (let i = 0; i < indices.length; i++) {
        if (state.visits >= MAX_BYTE_ESTIMATE_VISITS && sampled > 0) break;
        sampleBytes += measureValueBytes(val[indices[i]], state, depth + 1);
        sampled += 1;
      }
      if (sampled > 0) total += Math.round((sampleBytes / sampled) * len);
      return total;
    }
    let measuredBytes = 0;
    let measured = 0;
    for (let i = 0; i < len; i++) {
      if (state.visits >= MAX_BYTE_ESTIMATE_VISITS && measured > 0) {
        measuredBytes += Math.round((measuredBytes / measured) * (len - i));
        break;
      }
      measuredBytes += measureValueBytes(val[i], state, depth + 1);
      measured += 1;
    }
    return total + measuredBytes;
  }

  if (val instanceof Map || val instanceof Set) {
    const size = val.size;
    let total = 48 + size * 16;
    if (size === 0) return total;
    const stride = size > CONTAINER_SAMPLE_SIZE ? Math.max(1, Math.floor(size / CONTAINER_SAMPLE_SIZE)) : 1;
    let sampleBytes = 0;
    let sampled = 0;
    let idx = 0;
    for (const entry of val) {
      if (idx % stride === 0) {
        if (state.visits >= MAX_BYTE_ESTIMATE_VISITS && sampled > 0) break;
        sampleBytes += val instanceof Map
          ? (measureValueBytes(entry[0], state, depth + 1) + measureValueBytes(entry[1], state, depth + 1))
          : measureValueBytes(entry, state, depth + 1);
        sampled += 1;
        if (sampled >= CONTAINER_SAMPLE_SIZE && size > CONTAINER_SAMPLE_SIZE) break;
      }
      idx += 1;
    }
    if (sampled > 0) total += Math.round((sampleBytes / sampled) * size);
    return total;
  }

  const keys = Object.keys(val);
  const kLen = keys.length;
  let total = 48;
  if (kLen > CONTAINER_SAMPLE_SIZE) {
    const indices = buildSampleIndices(kLen, CONTAINER_SAMPLE_SIZE);
    let sampleBytes = 0;
    let sampled = 0;
    for (let i = 0; i < indices.length; i++) {
      if (state.visits >= MAX_BYTE_ESTIMATE_VISITS && sampled > 0) break;
      const k = keys[indices[i]];
      sampleBytes += k.length + 16 + measureValueBytes(val[k], state, depth + 1);
      sampled += 1;
    }
    if (sampled > 0) total += Math.round((sampleBytes / sampled) * kLen);
  } else {
    let measuredBytes = 0;
    let measured = 0;
    for (let i = 0; i < kLen; i++) {
      if (state.visits >= MAX_BYTE_ESTIMATE_VISITS && measured > 0) {
        measuredBytes += Math.round((measuredBytes / measured) * (kLen - i));
        break;
      }
      const k = keys[i];
      measuredBytes += k.length + 16 + measureValueBytes(val[k], state, depth + 1);
      measured += 1;
    }
    total += measuredBytes;
  }

  if (depth >= 1 && kLen > 0) {
    state.objSamples += 1;
    state.objBytesSum += total;
  }
  return total;
}

export function estimateApproxBytes(key, value) {
  const keyBytes = Buffer.byteLength(String(key || ''), 'utf8') + 64;
  if (value === null || value === undefined) return keyBytes;
  const state = {
    visits: 0,
    seen: new WeakSet(),
    objSamples: 0,
    objBytesSum: 0,
    primSamples: 0,
    primBytesSum: 0
  };
  return keyBytes + measureValueBytes(value, state, 0);
}
