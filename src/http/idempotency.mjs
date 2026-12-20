/**
 * src/http/idempotency.mjs
 *
 * Workspace-scoped, bounded-memory, single-flight HTTP `Idempotency-Key` primitive.
 * Layer-2 leaf (imports ONLY `node:crypto` and `../lib/validators.mjs`; 0 cycles).
 *
 * Designed for shared reuse across mutating fan-out/intake endpoints:
 * - `POST /api/keywords/intake`
 * - `POST /api/newborn/discover` (Wave 3)
 * - `POST /api/newborn/cluster/hunt` (Wave 3)
 */

import crypto from 'node:crypto';
import { parseStrictPositiveInt } from '../lib/validators.mjs';

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_IN_PROGRESS_TTL_MS = 120 * 1000;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 128 * 1024;

const REGISTERED_STORES = new Set();

function extractRawIdempotencyHeader(requestOrHeaders) {
  const hdrs = requestOrHeaders?.headers ?? requestOrHeaders;
  if (!hdrs || typeof hdrs !== 'object') return null;
  if (typeof hdrs.get === 'function') {
    const val = hdrs.get('idempotency-key') ?? hdrs.get('Idempotency-Key');
    return val === null || val === undefined ? null : String(val);
  }
  if (hdrs['idempotency-key'] !== undefined) {
    const raw = hdrs['idempotency-key'];
    return Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '');
  }
  for (const [k, v] of Object.entries(hdrs)) {
    if (k.toLowerCase() === 'idempotency-key' && v !== undefined && v !== null) {
      return Array.isArray(v) ? String(v[0] ?? '') : String(v);
    }
  }
  return null;
}

function parseIdempotencyKeyHeader(requestOrHeaders) {
  const raw = extractRawIdempotencyHeader(requestOrHeaders);
  if (raw === null) return { present: false, valid: true, key: null };
  const trimmed = raw.trim();
  if (!trimmed) return { present: false, valid: true, key: null };
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    return {
      present: true,
      valid: false,
      key: null,
      message: 'Invalid Idempotency-Key header. Use 1-128 characters matching [A-Za-z0-9._:-].'
    };
  }
  return { present: true, valid: true, key: trimmed };
}

function canonicalizeValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (depth > 16) return '[MaxDepth]';
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item, depth + 1));
  if (t !== 'object') return String(value);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalizeValue(value[k], depth + 1);
  }
  return out;
}

function computeRequestFingerprint(body) {
  try {
    const canonical = JSON.stringify(canonicalizeValue(body));
    return crypto.createHash('sha256').update(canonical || '', 'utf8').digest('hex');
  } catch {
    return null;
  }
}

function normalizeHandlerOutcome(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)
      && typeof raw.status === 'number' && Object.prototype.hasOwnProperty.call(raw, 'body')) {
    return {
      status: raw.status,
      body: raw.body,
      headers: (raw.headers && typeof raw.headers === 'object') ? { ...raw.headers } : {}
    };
  }
  return { status: 200, body: raw, headers: {} };
}

function buildConflictResponse(key) {
  return {
    status: 409,
    body: {
      success: false,
      error: 'IDEMPOTENCY_KEY_CONFLICT',
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      message: 'Idempotency-Key was already used with a different request payload.'
    },
    headers: { 'Idempotency-Key': key },
    replayed: false,
    inProgress: false,
    conflict: true,
    idempotencyKey: key
  };
}

function buildInProgressResponse(key) {
  return {
    status: 409,
    body: {
      success: false,
      error: 'IDEMPOTENCY_IN_PROGRESS',
      code: 'IDEMPOTENCY_IN_PROGRESS',
      message: 'A request with this Idempotency-Key is already in progress. Retry shortly with the same key.'
    },
    headers: { 'Retry-After': '2', 'Idempotency-Key': key },
    replayed: false,
    inProgress: true,
    conflict: false,
    idempotencyKey: key
  };
}

/**
 * Creates a bounded TTL, workspace-scoped single-flight idempotency store.
 * Enforces strict `maxEntries` + `maxBytes` LRU eviction and zero background timers.
 */
export function createIdempotencyStore({
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxBytes = DEFAULT_MAX_BYTES,
  maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES,
  ttlMs = DEFAULT_TTL_MS,
  inProgressTtlMs = DEFAULT_IN_PROGRESS_TTL_MS,
  nowFn = Date.now,
  registerForReset = true
} = {}) {
  const capEntries = Math.max(1, Math.trunc(Number(maxEntries) || DEFAULT_MAX_ENTRIES));
  const capBytes = Math.max(4096, Math.trunc(Number(maxBytes) || DEFAULT_MAX_BYTES));
  const capEntryBytes = Math.max(1024, Math.trunc(Number(maxEntryBytes) || DEFAULT_MAX_ENTRY_BYTES));
  const defaultTtl = Math.max(100, Math.trunc(Number(ttlMs) || DEFAULT_TTL_MS));
  const activeTtl = Math.max(100, Math.trunc(Number(inProgressTtlMs) || DEFAULT_IN_PROGRESS_TTL_MS));
  const clock = typeof nowFn === 'function' ? nowFn : Date.now;

  const store = new Map();
  const inflight = new Map();
  let currentBytes = 0;

  function deleteStored(compositeKey) {
    const existing = store.get(compositeKey);
    if (!existing) return false;
    store.delete(compositeKey);
    currentBytes = Math.max(0, currentBytes - existing.bytes);
    return true;
  }

  function sweepExpired(now) {
    for (const [k, entry] of store.entries()) {
      if (now >= entry.expiresAt) deleteStored(k);
    }
    for (const [k, active] of inflight.entries()) {
      if (now >= active.expiresAt) inflight.delete(k);
    }
  }

  function evictForWrite(incomingBytes) {
    while (store.size > 0 && (store.size >= capEntries || (currentBytes + incomingBytes) > capBytes)) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      deleteStored(oldestKey);
    }
  }

  async function execute({
    workspaceId,
    scope,
    key,
    fingerprint = null,
    onInProgress = 'conflict',
    ttlMs: overrideTtlMs = undefined,
    shouldCache = undefined
  }, handler) {
    const wid = parseStrictPositiveInt(workspaceId) ?? 0;
    const cleanScope = String(scope || 'default').trim();
    const compositeKey = `ws:${wid}:${cleanScope}:${key}`;
    const now = clock();

    const cached = store.get(compositeKey);
    if (cached) {
      if (now >= cached.expiresAt) {
        deleteStored(compositeKey);
      } else {
        store.delete(compositeKey);
        store.set(compositeKey, cached);
        if (fingerprint && cached.fingerprint && fingerprint !== cached.fingerprint) {
          return buildConflictResponse(key);
        }
        return {
          status: cached.status,
          body: structuredClone(cached.body),
          headers: { ...cached.headers, 'X-Idempotent-Replay': 'true', 'Idempotency-Key': key },
          replayed: true,
          inProgress: false,
          conflict: false,
          idempotencyKey: key
        };
      }
    }

    const active = inflight.get(compositeKey);
    if (active) {
      if (now >= active.expiresAt) {
        inflight.delete(compositeKey);
      } else {
        if (fingerprint && active.fingerprint && fingerprint !== active.fingerprint) {
          return buildConflictResponse(key);
        }
        if (onInProgress === 'coalesce') {
          const settled = await active.settledPromise;
          if (!settled.ok) throw settled.error;
          return {
            status: settled.outcome.status,
            body: structuredClone(settled.outcome.body),
            headers: { ...settled.outcome.headers, 'X-Idempotent-Replay': 'true', 'Idempotency-Key': key },
            replayed: true,
            inProgress: false,
            conflict: false,
            idempotencyKey: key
          };
        }
        return buildInProgressResponse(key);
      }
    }

    const effTtl = overrideTtlMs !== undefined && Number(overrideTtlMs) > 0
      ? Math.trunc(Number(overrideTtlMs))
      : defaultTtl;

    let resolveSettled;
    const settledPromise = new Promise((resolve) => { resolveSettled = resolve; });
    const inflightEntry = { fingerprint, expiresAt: now + activeTtl, settledPromise };
    inflight.set(compositeKey, inflightEntry);

    try {
      const outcome = normalizeHandlerOutcome(await handler());
      const isCacheable = typeof shouldCache === 'function'
        ? Boolean(shouldCache(outcome))
        : (outcome.status >= 200 && outcome.status < 300);

      if (isCacheable) {
        const doneAt = clock();
        sweepExpired(doneAt);
        const clonedBody = structuredClone(outcome.body);
        const entryBytes = Buffer.byteLength(JSON.stringify(clonedBody ?? null), 'utf8')
          + Buffer.byteLength(compositeKey, 'utf8') + 128;
        if (entryBytes <= capEntryBytes) {
          deleteStored(compositeKey);
          evictForWrite(entryBytes);
          store.set(compositeKey, {
            status: outcome.status,
            body: clonedBody,
            headers: { ...outcome.headers },
            fingerprint,
            expiresAt: doneAt + effTtl,
            bytes: entryBytes
          });
          currentBytes += entryBytes;
        }
      }

      resolveSettled({ ok: true, outcome });
      return {
        status: outcome.status,
        body: outcome.body,
        headers: { ...outcome.headers, 'Idempotency-Key': key },
        replayed: false,
        inProgress: false,
        conflict: false,
        idempotencyKey: key
      };
    } catch (err) {
      resolveSettled({ ok: false, error: err });
      throw err;
    } finally {
      if (inflight.get(compositeKey) === inflightEntry) {
        inflight.delete(compositeKey);
      }
    }
  }

  const instance = {
    execute,
    getStats() {
      sweepExpired(clock());
      return {
        entries: store.size,
        inflight: inflight.size,
        currentBytes,
        maxEntries: capEntries,
        maxBytes: capBytes
      };
    },
    clear() {
      store.clear();
      inflight.clear();
      currentBytes = 0;
    }
  };

  if (registerForReset) REGISTERED_STORES.add(instance);
  return instance;
}

const defaultIdempotencyStore = createIdempotencyStore();

/**
 * Executes a route handler guarded by the request's optional `Idempotency-Key` header.
 *
 * Handler contract:
 * - Return `{ status, body, headers? }` (or a plain body object, defaulted to `status: 200`).
 * - Throw errors normally (in-flight lock is released immediately and non-2xx errors are not cached).
 *
 * Returns `{ status, body, headers, replayed, inProgress, conflict, idempotencyKey }`.
 */
export async function runWithIdempotency(
  request,
  {
    workspaceId,
    scope,
    body = undefined,
    onInProgress = 'conflict',
    ttlMs = undefined,
    shouldCache = undefined,
    store = defaultIdempotencyStore
  } = {},
  handler
) {
  const parsed = parseIdempotencyKeyHeader(request);
  if (!parsed.present) {
    const outcome = normalizeHandlerOutcome(await handler());
    return {
      status: outcome.status,
      body: outcome.body,
      headers: outcome.headers,
      replayed: false,
      inProgress: false,
      conflict: false,
      idempotencyKey: null
    };
  }
  if (!parsed.valid) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'INVALID_IDEMPOTENCY_KEY',
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: parsed.message
      },
      headers: {},
      replayed: false,
      inProgress: false,
      conflict: false,
      idempotencyKey: null
    };
  }

  const targetStore = store || defaultIdempotencyStore;
  const fingerprint = body !== undefined ? computeRequestFingerprint(body) : null;
  return await targetStore.execute(
    { workspaceId, scope, key: parsed.key, fingerprint, onInProgress, ttlMs, shouldCache },
    handler
  );
}

export function _resetIdempotencyStoresForTest() {
  for (const st of REGISTERED_STORES) st.clear();
}
