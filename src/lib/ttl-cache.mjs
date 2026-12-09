/**
 * src/lib/ttl-cache.mjs
 *
 * Canonical Bounded LRU + Epoch-Invalidatable Singleflight & SWR Cache.
 *
 * Guarantees:
 * 1. Bounded `maxEntries` capacity with true LRU recency eviction.
 * 2. Monotonic invalidation epochs (global, prefix, and exact-key) so pre-invalidation
 *    in-flight fetches or background SWR revalidations NEVER write stale data back.
 * 3. Singleflight request coalescing for concurrent foreground cache misses.
 * 4. Optional Stale-While-Revalidate (SWR) with isolated `swrInflight` promises so
 *    background SWR errors NEVER reject or resolve foreground `forceRefresh` callers to `undefined`.
 */

function estimateApproxBytes(key, value) {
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

export class TtlSingleflightCache {
  /**
   * @param {object} [options]
   * @param {number} [options.maxEntries=512]
   * @param {number} [options.maxBytes=0]
   * @param {number} [options.defaultTtlMs=60000]
   * @param {number} [options.defaultStaleMs=0]
   */
  constructor({
    maxEntries = 512,
    maxBytes = 0,
    defaultTtlMs = 60_000,
    defaultStaleMs = 0,
    defaultSwrMs,
    maxPrefixEpochs = 512,
    maxKeyEpochs = 1024,
    nowFn = Date.now
  } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 512);
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.defaultTtlMs = Math.max(1, Number(defaultTtlMs) || 60_000);
    this.defaultStaleMs = Math.max(0, Number(defaultSwrMs ?? defaultStaleMs) || 0);
    this.maxPrefixEpochs = Math.max(1, Number(maxPrefixEpochs) || 512);
    this.maxKeyEpochs = Math.max(1, Number(maxKeyEpochs) || 1024);
    this.nowFn = typeof nowFn === 'function' ? nowFn : Date.now;

    this.store = new Map();
    this._currentBytes = 0;
    this.inflight = new Map();
    this.swrInflight = new Map();

    this.epoch = 0;
    this.globalClearEpoch = 0;
    this.minEvictedEpoch = 0;
    this.prefixEpochs = new Map();
    this.keyEpochs = new Map();
  }

  _normKey(key) { return String(key); }
  get size() { return this.store.size; }
  get currentBytes() { return this._currentBytes; }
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
      // Refresh LRU recency for active exact-key tombstones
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
        if (ep > startEpoch) {
          invalidated = true;
          break;
        }
      }
    }
    if (matchedPrefix !== null) {
      // Refresh LRU recency outside iteration so hot prefixes are not evicted by cold keys
      this.prefixEpochs.delete(matchedPrefix);
      this.prefixEpochs.set(matchedPrefix, matchedPrefixEpoch);
    }
    return !invalidated;
  }

  _pruneEpochMapsIfNeeded() {
    while (this.prefixEpochs.size > this.maxPrefixEpochs) {
      const oldest = this.prefixEpochs.keys().next().value;
      if (oldest === undefined) break;
      const evictedEpoch = this.prefixEpochs.get(oldest) || 0;
      if (evictedEpoch > this.minEvictedEpoch) {
        this.minEvictedEpoch = evictedEpoch;
      }
      this.prefixEpochs.delete(oldest);
    }
    while (this.keyEpochs.size > this.maxKeyEpochs) {
      const oldest = this.keyEpochs.keys().next().value;
      if (oldest === undefined) break;
      const evictedEpoch = this.keyEpochs.get(oldest) || 0;
      if (evictedEpoch > this.minEvictedEpoch) {
        this.minEvictedEpoch = evictedEpoch;
      }
      this.keyEpochs.delete(oldest);
    }
  }

  has(key, now = this.nowFn()) {
    const k = this._normKey(key);
    const entry = this.store.get(k);
    if (!entry) return false;
    if (now >= entry.expiresAt) {
      if (now >= entry.staleUntil) this._deleteStoredEntry(k);
      return false;
    }
    return true;
  }

  get(key, now = this.nowFn()) {
    const k = this._normKey(key);
    const entry = this.store.get(k);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      if (now >= entry.staleUntil) this._deleteStoredEntry(k);
      return undefined;
    }
    // Refresh LRU order on fresh hit
    this.store.delete(k);
    this.store.set(k, entry);
    return entry.value;
  }

  set(key, value, { ttlMs = this.defaultTtlMs, staleMs, swrMs, now = this.nowFn() } = {}) {
    const k = this._normKey(key);
    const effTtl = Math.max(1, Number(ttlMs) || this.defaultTtlMs);
    const effStale = Math.max(0, Number(staleMs ?? swrMs ?? this.defaultStaleMs) || 0);

    if (this.store.has(k)) {
      this._deleteStoredEntry(k);
    } else {
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this._deleteStoredEntry(oldestKey);
      }
    }

    const approxBytes = estimateApproxBytes(k, value);
    const entry = { value, data: value, timestamp: now, expiresAt: now + effTtl, staleUntil: now + effTtl + effStale, approxBytes };
    this.store.set(k, entry);
    this._currentBytes += approxBytes;

    if (this.maxBytes > 0) {
      while (this._currentBytes > this.maxBytes && this.store.size > 1) {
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
    this.swrInflight.delete(k);
    return this._deleteStoredEntry(k);
  }

  clear() { this.invalidate(''); }

  /**
   * Deletes all keys across `store`, `inflight`, and `swrInflight` matching `predicate`,
   * recording exact-key epoch tombstones so pre-invalidation in-flight fetches cannot write back.
   */
  deleteKeysMatching(predicate) {
    if (typeof predicate !== 'function') return 0;
    const matched = new Set();
    for (const k of this.store.keys()) { if (predicate(k)) matched.add(k); }
    for (const k of this.inflight.keys()) { if (predicate(k)) matched.add(k); }
    for (const k of this.swrInflight.keys()) { if (predicate(k)) matched.add(k); }
    for (const k of matched) this.delete(k);
    return matched.size;
  }

  /**
   * Strictly invalidates entries scoped to `workspaceId` (`ws:<id>:<prefix>`) without
   * evicting cached entries belonging to other workspaces.
   */
  invalidateWorkspace(workspaceId, prefix = '') {
    const wid = Number(workspaceId);
    if (!Number.isInteger(wid) || wid <= 0) {
      this.invalidate(prefix);
      return;
    }
    const cleanPfx = String(prefix || '').replace(/^ws:\d+:/, '');
    this.invalidate(`ws:${wid}:${cleanPfx}`);
  }

  /**
   * Invalidates either the entire cache (`prefix === ''`) or all entries matching `prefix`.
   * Advances invalidation epoch so any pre-invalidation in-flight work cannot write stale values.
   */
  invalidate(prefix = '') {
    const nextEpoch = ++this.epoch;
    if (!prefix) {
      this.globalClearEpoch = nextEpoch;
      this.minEvictedEpoch = 0;
      this.prefixEpochs.clear();
      this.keyEpochs.clear();
      this.store.clear();
      this._currentBytes = 0;
      this.inflight.clear();
      this.swrInflight.clear();
      return;
    }

    const pfx = String(prefix);
    this.prefixEpochs.delete(pfx);
    this.prefixEpochs.set(pfx, nextEpoch);
    this._pruneEpochMapsIfNeeded();
    for (const k of this.store.keys()) { if (this._matchesPrefix(k, pfx)) this._deleteStoredEntry(k); }
    for (const k of this.inflight.keys()) { if (this._matchesPrefix(k, pfx)) this.inflight.delete(k); }
    for (const k of this.swrInflight.keys()) { if (this._matchesPrefix(k, pfx)) this.swrInflight.delete(k); }
  }

  async _runWithOptionalTimeout(key, fetcher, timeoutMs) {
    const effTimeout = Number(timeoutMs) || 0;
    if (effTimeout <= 0) {
      return await fetcher();
    }
    let timerId = null;
    const fetchTask = Promise.resolve().then(() => fetcher());
    fetchTask.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error(`Timeout fetching ${key}`)), effTimeout);
      timerId?.unref?.();
    });
    return await Promise.race([fetchTask, timeoutPromise]).finally(() => {
      if (timerId) clearTimeout(timerId);
    });
  }

  /**
   * Coalesces concurrent async operations by key without storing results directly.
   * Useful for multi-key batch loaders that populate individual keys inside `fn`.
   */
  async runSingleflight(key, fn) {
    const k = this._normKey(key);
    if (this.inflight.has(k)) {
      return await this.inflight.get(k);
    }
    const promise = Promise.resolve()
      .then(() => fn())
      .finally(() => {
        if (this.inflight.get(k) === promise) {
          this.inflight.delete(k);
        }
      });
    this.inflight.set(k, promise);
    return await promise;
  }

  /**
   * Fetches from cache or executes `fetcher` with singleflight coalescing, optional SWR,
   * and epoch-guarded write-back. Returns `{ value, cached }`.
   */
  async getOrFetchWithMeta(
    key,
    fetcher,
    {
      ttlMs = this.defaultTtlMs,
      staleMs,
      swrMs,
      forceRefresh = false,
      timeoutMs = 0,
      shouldCache = (val) => val !== undefined && val !== null,
      onSwrError = null,
      onBackgroundPromise = null
    } = {}
  ) {
    const k = this._normKey(key);
    const effTtlMs = Math.max(1, Number(ttlMs) || this.defaultTtlMs);
    const effStaleMs = Math.max(0, Number(staleMs ?? swrMs ?? this.defaultStaleMs) || 0);
    const now = this.nowFn();
    const entry = this.store.get(k);

    if (!forceRefresh && entry) {
      if (now < entry.expiresAt) {
        this.store.delete(k);
        this.store.set(k, entry);
        return { value: entry.value, cached: true, stale: false };
      }

      if (effStaleMs > 0 && now < entry.staleUntil) {
        if (!this.swrInflight.has(k) && !this.inflight.has(k)) {
          const revalEpoch = this.epoch;
          const swrPromise = (async () => {
            try {
              const fresh = await this._runWithOptionalTimeout(k, fetcher, timeoutMs);
              if (shouldCache(fresh) && this.isWriteValid(k, revalEpoch)) {
                this.set(k, fresh, { ttlMs: effTtlMs, staleMs: effStaleMs });
              }
              return fresh;
            } catch (swrErr) {
              if (typeof onSwrError === 'function') {
                onSwrError(swrErr, k);
              }
            } finally {
              if (this.swrInflight.get(k) === swrPromise) {
                this.swrInflight.delete(k);
              }
            }
          })();
          this.swrInflight.set(k, swrPromise);
          if (typeof onBackgroundPromise === 'function') {
            onBackgroundPromise(swrPromise, k);
          }
        }
        return { value: entry.value, cached: true, stale: true };
      }

      this._deleteStoredEntry(k);
    }

    if (!forceRefresh && this.inflight.has(k)) {
      const coalesced = await this.inflight.get(k);
      return { value: coalesced, cached: false, stale: false };
    }

    if (forceRefresh) {
      this.epoch += 1;
      this.keyEpochs.delete(k);
      this.keyEpochs.set(k, this.epoch);
      this._pruneEpochMapsIfNeeded();
      this.inflight.delete(k);
      this.swrInflight.delete(k);
    }

    const fetchEpoch = this.epoch;
    const promise = (async () => {
      try {
        const fresh = await this._runWithOptionalTimeout(k, fetcher, timeoutMs);
        if (shouldCache(fresh) && this.isWriteValid(k, fetchEpoch)) {
          this.set(k, fresh, { ttlMs: effTtlMs, staleMs: effStaleMs });
        }
        return fresh;
      } finally {
        if (this.inflight.get(k) === promise) {
          this.inflight.delete(k);
        }
      }
    })();

    this.inflight.set(k, promise);
    const freshValue = await promise;
    return { value: freshValue, cached: false, stale: false };
  }

  async getOrFetch(key, fetcher, options = {}) {
    const { value } = await this.getOrFetchWithMeta(key, fetcher, options);
    return value;
  }
}
