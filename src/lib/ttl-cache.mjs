/**
 * src/lib/ttl-cache.mjs — Bounded LRU + Multi-Scope Epoch-Vector Singleflight & SWR Cache.
 */

import {
  captureCacheEpochVector,
  isEpochVectorStale
} from './cache-epochs.mjs';
import {
  normalizeEpochScopeList,
  extractWorkspaceIdFromKey,
  verifyExternalEpochSpec,
  syncStoredReadEpochs,
  estimateApproxBytes
} from './ttl-cache-helpers.mjs';

export class TtlSingleflightCache {
  constructor({
    maxEntries = 512, maxBytes = 0, defaultTtlMs = 60_000, defaultStaleMs = 0,
    defaultSwrMs, maxPrefixEpochs = 512, maxKeyEpochs = 1024, nowFn = Date.now,
    scope = null, scopes = null, scopeResolver = null
  } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 512);
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.defaultTtlMs = Math.max(1, Number(defaultTtlMs) || 60_000);
    this.defaultStaleMs = Math.max(0, Number(defaultSwrMs ?? defaultStaleMs) || 0);
    this.maxPrefixEpochs = Math.max(1, Number(maxPrefixEpochs) || 512);
    this.maxKeyEpochs = Math.max(1, Number(maxKeyEpochs) || 1024);
    this.nowFn = typeof nowFn === 'function' ? nowFn : Date.now;
    this.epochScopes = normalizeEpochScopeList(scopes ?? scope);
    this.scopeResolver = typeof scopeResolver === 'function' ? scopeResolver : null;

    this.store = new Map();
    this._currentBytes = 0; this._oversizedRejections = 0;
    this.inflight = new Map();
    this.inflightEpochs = new Map();
    this.swrInflight = new Map();

    this.epoch = 0;
    this.globalClearEpoch = 0;
    this.minEvictedEpoch = 0;
    this.prefixEpochs = new Map();
    this.keyEpochs = new Map();
  }

  bindEpochScope({ scope = null, scopes = null, scopeResolver = null } = {}) {
    const nextScopes = normalizeEpochScopeList(scopes ?? scope);
    if (nextScopes.length > 0) this.epochScopes = nextScopes;
    if (typeof scopeResolver === 'function') this.scopeResolver = scopeResolver;
    return this;
  }

  syncReadEpochs(workspaceId, scopes) {
    syncStoredReadEpochs(this.store, workspaceId, scopes);
  }

  _resolveEpochTarget(key, opts = {}) {
    const wid = extractWorkspaceIdFromKey(key, opts.workspaceId);
    const explicit = normalizeEpochScopeList(opts.scopes ?? opts.scope);
    if (explicit.length > 0) return { workspaceId: wid, scopes: explicit };
    if (typeof this.scopeResolver === 'function') {
      const resolved = normalizeEpochScopeList(this.scopeResolver(key));
      if (resolved.length > 0) return { workspaceId: wid, scopes: resolved };
    }
    return { workspaceId: wid, scopes: this.epochScopes };
  }

  _captureExternalEpochs(key, opts = {}) {
    const { workspaceId, scopes } = this._resolveEpochTarget(key, opts);
    if (!scopes || scopes.length === 0) return null;
    return captureCacheEpochVector(workspaceId, scopes);
  }

  _isExternalEpochStale(captured) {
    return isEpochVectorStale(captured);
  }

  // Captures a full pre-fetch local + multi-scope external epoch vector for `key`.
  captureEpochSnapshot(key, opts = {}) {
    const k = this._normKey(key);
    const ext = this._captureExternalEpochs(k, opts);
    return { workspaceId: ext ? ext.workspaceId : extractWorkspaceIdFromKey(k, opts.workspaceId), snapshots: ext ? ext.snapshots : [], localEpoch: this.epoch };
  }

  isEpochSnapshotValid(key, snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return true;
    const k = this._normKey(key);
    if (snapshot.localEpoch !== undefined && snapshot.localEpoch !== null && !this.isWriteValid(k, snapshot.localEpoch)) return false;
    return !(Array.isArray(snapshot.snapshots) && snapshot.snapshots.length > 0 && this._isExternalEpochStale(snapshot));
  }

  _verifyExternalExpectedSpec(k, spec, opts) { return verifyExternalEpochSpec(this, k, spec, opts); }

  _normKey(key) { return String(key); }
  get size() { return this.store.size; }
  get currentBytes() { return this._currentBytes; }
  get oversizedRejections() { return this._oversizedRejections; }
  keys() { return this.store.keys(); }
  entries() { return this.store.entries(); }
  values() { return this.store.values(); }

  _deleteStoredEntry(k) {
    const existing = this.store.get(k);
    if (!existing) return false;
    this.store.delete(k);
    this._currentBytes = Math.max(0, this._currentBytes - (existing.approxBytes || 0));
    return true;
  }

  _matchesPrefix(key, pfx) {
    if (key.startsWith(pfx)) return true;
    if (!pfx.startsWith('ws:')) {
      const stripped = key.replace(/^ws:\d+:/, '');
      if (stripped !== key && stripped.startsWith(pfx)) return true;
    }
    return false;
  }

  isWriteValid(key, startEpoch) {
    const k = this._normKey(key);
    if (this.globalClearEpoch > startEpoch) return false;
    if (this.minEvictedEpoch > startEpoch) return false;
    const keyEp = this.keyEpochs.get(k);
    if (keyEp !== undefined) {
      this.keyEpochs.delete(k);
      this.keyEpochs.set(k, keyEp);
      if (keyEp > startEpoch) return false;
    }
    let matchedPrefix = null;
    let matchedPrefixEpoch = 0;
    let invalidated = false;
    for (const [pfx, ep] of this.prefixEpochs.entries()) {
      if (this._matchesPrefix(k, pfx)) {
        matchedPrefix = pfx;
        matchedPrefixEpoch = ep;
        if (ep > startEpoch) { invalidated = true; break; }
      }
    }
    if (matchedPrefix !== null) {
      this.prefixEpochs.delete(matchedPrefix);
      this.prefixEpochs.set(matchedPrefix, matchedPrefixEpoch);
    }
    return !invalidated;
  }

  _pruneEpochMap(map, limit) {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      const evictedEpoch = map.get(oldest) || 0;
      if (evictedEpoch > this.minEvictedEpoch) this.minEvictedEpoch = evictedEpoch;
      map.delete(oldest);
    }
  }

  _pruneEpochMapsIfNeeded() {
    this._pruneEpochMap(this.prefixEpochs, this.maxPrefixEpochs);
    this._pruneEpochMap(this.keyEpochs, this.maxKeyEpochs);
  }

  has(key, now = this.nowFn()) {
    const k = this._normKey(key);
    const entry = this.store.get(k);
    if (!entry) return false;
    if (entry.externalEpochs && this._isExternalEpochStale(entry.externalEpochs)) { this._deleteStoredEntry(k); return false; }
    if (now >= entry.expiresAt) { if (now >= entry.staleUntil) this._deleteStoredEntry(k); return false; }
    return true;
  }

  get(key, now = this.nowFn()) {
    const k = this._normKey(key);
    const entry = this.store.get(k);
    if (!entry) return undefined;
    if (entry.externalEpochs && this._isExternalEpochStale(entry.externalEpochs)) { this._deleteStoredEntry(k); return undefined; }
    if (now >= entry.expiresAt) { if (now >= entry.staleUntil) this._deleteStoredEntry(k); return undefined; }
    this.store.delete(k);
    this.store.set(k, entry);
    return entry.value;
  }

  set(key, value, {
    ttlMs = this.defaultTtlMs, staleMs, swrMs, now = this.nowFn(),
    workspaceId, scope, scopes, expectedEpoch, epochSnapshot = null
  } = {}) {
    const k = this._normKey(key);
    const epochOpts = { workspaceId, scope, scopes };
    let storedExternal = null;
    if (epochSnapshot !== undefined && epochSnapshot !== null) {
      const snapCheck = this._verifyExternalExpectedSpec(k, epochSnapshot, epochOpts);
      if (!snapCheck.valid) return null;
      storedExternal = snapCheck.vector;
    }
    if (expectedEpoch !== undefined && expectedEpoch !== null) {
      const expCheck = this._verifyExternalExpectedSpec(k, expectedEpoch, epochOpts);
      if (!expCheck.valid) return null;
      if (!storedExternal && expCheck.vector) storedExternal = expCheck.vector;
    }
    if (!storedExternal) {
      storedExternal = this._captureExternalEpochs(k, epochOpts);
    }
    const effTtl = Math.max(1, Number(ttlMs) || this.defaultTtlMs);
    const effStale = Math.max(0, Number(staleMs ?? swrMs ?? this.defaultStaleMs) || 0);
    const approxBytes = estimateApproxBytes(k, value);
    if (this.maxBytes > 0 && approxBytes > this.maxBytes) { this._deleteStoredEntry(k); this._oversizedRejections += 1; return null; }

    if (this.store.has(k)) {
      this._deleteStoredEntry(k);
    } else {
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this._deleteStoredEntry(oldestKey);
      }
    }

    const entry = {
      value, data: value, timestamp: now,
      expiresAt: now + effTtl, staleUntil: now + effTtl + effStale,
      approxBytes, externalEpochs: storedExternal
    };
    this.store.set(k, entry);
    this._currentBytes += approxBytes;

    if (this.maxBytes > 0) {
      while (this._currentBytes > this.maxBytes && this.store.size > 0) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined || oldestKey === k) break;
        this._deleteStoredEntry(oldestKey);
      }
    }
    return entry;
  }

  delete(key) {
    const k = this._normKey(key);
    const nextEpoch = ++this.epoch;
    this.keyEpochs.delete(k);
    this.keyEpochs.set(k, nextEpoch);
    this._pruneEpochMapsIfNeeded();
    this.inflight.delete(k);
    this.inflightEpochs.delete(k);
    this.swrInflight.delete(k);
    return this._deleteStoredEntry(k);
  }

  clear() { this.invalidate(''); }

  deleteKeysMatching(predicate) {
    if (typeof predicate !== 'function') return 0;
    const matched = new Set();
    for (const k of this.store.keys()) { if (predicate(k)) matched.add(k); }
    for (const k of this.inflight.keys()) { if (predicate(k)) matched.add(k); }
    for (const k of this.swrInflight.keys()) { if (predicate(k)) matched.add(k); }
    for (const k of matched) this.delete(k);
    return matched.size;
  }

  invalidateWorkspace(workspaceId, prefix = '') {
    const wid = Number(workspaceId);
    if (!Number.isInteger(wid) || wid <= 0) { this.invalidate(prefix); return; }
    const fmt = (p) => `ws:${wid}:${String(p || '').replace(/^ws:\d+:/, '')}`;
    if (Array.isArray(prefix) || prefix instanceof Set) { const list = Array.from(prefix, fmt); if (list.length > 0) this.invalidate(list); }
    else this.invalidate(fmt(prefix));
  }

  invalidate(prefix = '') {
    const isMulti = Array.isArray(prefix) || prefix instanceof Set;
    const rawList = isMulti ? Array.from(prefix) : [prefix];
    if (isMulti && rawList.length === 0) return;
    if (rawList.some((p) => !p)) {
      this.globalClearEpoch = ++this.epoch; this.minEvictedEpoch = 0;
      this.prefixEpochs.clear(); this.keyEpochs.clear(); this.store.clear(); this._currentBytes = 0;
      this.inflight.clear(); this.inflightEpochs.clear(); this.swrInflight.clear();
      return;
    }
    const pfxs = Array.from(new Set(rawList.map(String)));
    const nextEpoch = ++this.epoch;
    for (const pfx of pfxs) { this.prefixEpochs.delete(pfx); this.prefixEpochs.set(pfx, nextEpoch); }
    this._pruneEpochMapsIfNeeded();
    const matchesAny = (k) => {
      let stripped = null;
      for (const pfx of pfxs) {
        if (k.startsWith(pfx)) return true;
        if (!pfx.startsWith('ws:')) {
          if (stripped === null) stripped = k.replace(/^ws:\d+:/, '');
          if (stripped !== k && stripped.startsWith(pfx)) return true;
        }
      }
      return false;
    };
    for (const k of this.store.keys()) { if (matchesAny(k)) this._deleteStoredEntry(k); }
    for (const k of this.inflight.keys()) { if (matchesAny(k)) { this.inflight.delete(k); this.inflightEpochs.delete(k); } }
    for (const k of this.swrInflight.keys()) { if (matchesAny(k)) this.swrInflight.delete(k); }
  }

  async _runWithOptionalTimeout(key, fetcher, timeoutMs) {
    const effTimeout = Number(timeoutMs) || 0;
    if (effTimeout <= 0) return await fetcher();
    let timerId = null;
    const fetchTask = Promise.resolve().then(() => fetcher());
    fetchTask.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error(`Timeout fetching ${key}`)), effTimeout);
      timerId?.unref?.();
    });
    return await Promise.race([fetchTask, timeoutPromise]).finally(() => { if (timerId) clearTimeout(timerId); });
  }

  async runSingleflight(key, fn) {
    const k = this._normKey(key);
    if (this.inflight.has(k)) return await this.inflight.get(k);
    const promise = Promise.resolve().then(() => fn()).finally(() => {
      if (this.inflight.get(k) === promise) this.inflight.delete(k);
    });
    this.inflight.set(k, promise);
    return await promise;
  }

  async getOrFetchWithMeta(
    key,
    fetcher,
    {
      ttlMs = this.defaultTtlMs, staleMs, swrMs, forceRefresh = false, timeoutMs = 0,
      shouldCache = (val) => val !== undefined && val !== null,
      onSwrError = null, onBackgroundPromise = null, workspaceId, scope, scopes
    } = {}
  ) {
    const k = this._normKey(key);
    const effTtlMs = Math.max(1, Number(ttlMs) || this.defaultTtlMs);
    const effStaleMs = Math.max(0, Number(staleMs ?? swrMs ?? this.defaultStaleMs) || 0);
    const now = this.nowFn();
    const entry = this.store.get(k);
    const epochOpts = { workspaceId, scope, scopes };

    if (!forceRefresh && entry) {
      if (entry.externalEpochs && this._isExternalEpochStale(entry.externalEpochs)) {
        this._deleteStoredEntry(k);
      } else if (now < entry.expiresAt) {
        this.store.delete(k);
        this.store.set(k, entry);
        return { value: entry.value, cached: true, stale: false };
      } else if (effStaleMs > 0 && now < entry.staleUntil) {
        if (!this.swrInflight.has(k) && !this.inflight.has(k)) {
          const revalEpoch = this.epoch;
          const revalExternal = this._captureExternalEpochs(k, epochOpts);
          const swrPromise = (async () => {
            try {
              const fresh = await this._runWithOptionalTimeout(k, fetcher, timeoutMs);
              if (shouldCache(fresh) && this.isWriteValid(k, revalEpoch) && !this._isExternalEpochStale(revalExternal)) {
                this.set(k, fresh, { ttlMs: effTtlMs, staleMs: effStaleMs, epochSnapshot: revalExternal, ...epochOpts });
              }
              return fresh;
            } catch (swrErr) {
              if (typeof onSwrError === 'function') onSwrError(swrErr, k);
            } finally {
              if (this.swrInflight.get(k) === swrPromise) this.swrInflight.delete(k);
            }
          })();
          this.swrInflight.set(k, swrPromise);
          if (typeof onBackgroundPromise === 'function') onBackgroundPromise(swrPromise, k);
        }
        return { value: entry.value, cached: true, stale: true };
      } else {
        this._deleteStoredEntry(k);
      }
    }

    if (!forceRefresh && this.inflight.has(k)) {
      if (!this._isExternalEpochStale(this.inflightEpochs.get(k))) {
        const coalesced = await this.inflight.get(k);
        return { value: coalesced, cached: false, stale: false };
      }
      this.inflight.delete(k);
      this.inflightEpochs.delete(k);
    }

    if (forceRefresh) {
      this.epoch += 1;
      this.keyEpochs.delete(k);
      this.keyEpochs.set(k, this.epoch);
      this._pruneEpochMapsIfNeeded();
      this.inflight.delete(k);
      this.inflightEpochs.delete(k);
      this.swrInflight.delete(k);
    }

    const fetchEpoch = this.epoch;
    const fetchExternal = this._captureExternalEpochs(k, epochOpts);
    const promise = (async () => {
      try {
        const fresh = await this._runWithOptionalTimeout(k, fetcher, timeoutMs);
        if (shouldCache(fresh) && this.isWriteValid(k, fetchEpoch) && !this._isExternalEpochStale(fetchExternal)) {
          this.set(k, fresh, { ttlMs: effTtlMs, staleMs: effStaleMs, epochSnapshot: fetchExternal, ...epochOpts });
        }
        return fresh;
      } finally {
        if (this.inflight.get(k) === promise) {
          this.inflight.delete(k);
          this.inflightEpochs.delete(k);
        }
      }
    })();

    this.inflight.set(k, promise);
    if (fetchExternal) this.inflightEpochs.set(k, fetchExternal);
    const freshValue = await promise;
    return { value: freshValue, cached: false, stale: false };
  }

  async getOrFetch(key, fetcher, options = {}) {
    const { value } = await this.getOrFetchWithMeta(key, fetcher, options);
    return value;
  }

  async getOrLoad(key, loader, options = {}) { return await this.getOrFetch(key, loader, options); }
}
