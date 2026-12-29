/**
 * src/lib/ttl-cache-epochs.mjs — Workspace-Partitioned Monotonic Epoch Fencing (`L0` leaf).
 *
 * Extracted from `src/lib/ttl-cache.mjs` so pruning `prefixEpochs` or `keyEpochs` past cap
 * elevates ONLY the evicted `ws:<wid>:` workspace's partition floor (`wsMinEvictedEpochs`),
 * never collateral sibling workspaces or `globalMinEvictedEpoch`.
 */

const WS_PARTITION_RE = /^ws:(\d+):/;
const DEFAULT_MAX_WS_PARTITIONS = 4096;

function extractWsPartition(keyOrPrefix) {
  const m = WS_PARTITION_RE.exec(keyOrPrefix);
  return m ? `ws:${m[1]}` : null;
}

export class EpochFenceBook {
  constructor({
    maxPrefixEpochs = 512,
    maxKeyEpochs = 1024,
    maxWsPartitions = DEFAULT_MAX_WS_PARTITIONS
  } = {}) {
    this.maxPrefixEpochs = Math.max(1, Number(maxPrefixEpochs) || 512);
    this.maxKeyEpochs = Math.max(1, Number(maxKeyEpochs) || 1024);
    this.maxWsPartitions = Math.max(1, Number(maxWsPartitions) || DEFAULT_MAX_WS_PARTITIONS);

    this.epoch = 0;
    this.globalClearEpoch = 0;
    this.globalMinEvictedEpoch = 0;
    this.unscopedWsOverflowEpoch = 0;
    this.wsMinEvictedEpochs = new Map();
    this.prefixEpochs = new Map();
    this.keyEpochs = new Map();
  }

  matchesPrefix(key, pfx) {
    if (key.startsWith(pfx)) return true;
    if (!pfx.startsWith('ws:')) {
      const stripped = key.replace(WS_PARTITION_RE, '');
      if (stripped !== key && stripped.startsWith(pfx)) return true;
    }
    return false;
  }

  matchesAnyPrefix(key, pfxs) {
    let stripped = null;
    for (let i = 0; i < pfxs.length; i += 1) {
      const pfx = pfxs[i];
      if (key.startsWith(pfx)) return true;
      if (!pfx.startsWith('ws:')) {
        if (stripped === null) stripped = key.replace(WS_PARTITION_RE, '');
        if (stripped !== key && stripped.startsWith(pfx)) return true;
      }
    }
    return false;
  }

  _recordEvictedEpoch(evictedKey, evictedEpoch) {
    if (evictedEpoch <= 0) return;
    const wsPart = extractWsPartition(evictedKey);
    if (wsPart === null) {
      if (evictedEpoch > this.globalMinEvictedEpoch) {
        this.globalMinEvictedEpoch = evictedEpoch;
      }
      return;
    }
    const prev = this.wsMinEvictedEpochs.get(wsPart) || 0;
    const nextEpoch = evictedEpoch > prev ? evictedEpoch : prev;
    this.wsMinEvictedEpochs.delete(wsPart);
    this.wsMinEvictedEpochs.set(wsPart, nextEpoch);
    while (this.wsMinEvictedEpochs.size > this.maxWsPartitions) {
      const oldestWs = this.wsMinEvictedEpochs.keys().next().value;
      if (oldestWs === undefined) break;
      const overflowEp = this.wsMinEvictedEpochs.get(oldestWs) || 0;
      if (overflowEp > this.unscopedWsOverflowEpoch) {
        this.unscopedWsOverflowEpoch = overflowEp;
      }
      this.wsMinEvictedEpochs.delete(oldestWs);
    }
  }

  _pruneEpochMap(map, limit) {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      const evictedEpoch = map.get(oldest) || 0;
      this._recordEvictedEpoch(oldest, evictedEpoch);
      map.delete(oldest);
    }
  }

  pruneIfNeeded() {
    this._pruneEpochMap(this.prefixEpochs, this.maxPrefixEpochs);
    this._pruneEpochMap(this.keyEpochs, this.maxKeyEpochs);
  }

  recordKeyInvalidation(key) {
    const nextEpoch = ++this.epoch;
    this.keyEpochs.delete(key);
    this.keyEpochs.set(key, nextEpoch);
    this.pruneIfNeeded();
    return nextEpoch;
  }

  recordPrefixInvalidations(prefixes) {
    const nextEpoch = ++this.epoch;
    for (let i = 0; i < prefixes.length; i += 1) {
      const pfx = prefixes[i];
      this.prefixEpochs.delete(pfx);
      this.prefixEpochs.set(pfx, nextEpoch);
    }
    this.pruneIfNeeded();
    return nextEpoch;
  }

  recordGlobalClear() {
    const nextEpoch = ++this.epoch;
    this.globalClearEpoch = nextEpoch;
    this.globalMinEvictedEpoch = 0;
    this.unscopedWsOverflowEpoch = 0;
    this.wsMinEvictedEpochs.clear();
    this.prefixEpochs.clear();
    this.keyEpochs.clear();
    return nextEpoch;
  }

  isWriteValid(key, startEpoch) {
    if (this.globalClearEpoch > startEpoch) return false;
    if (this.globalMinEvictedEpoch > startEpoch) return false;

    const wsPart = extractWsPartition(key);
    if (wsPart !== null) {
      if (this.unscopedWsOverflowEpoch > startEpoch) return false;
      const wsEp = this.wsMinEvictedEpochs.get(wsPart);
      if (wsEp !== undefined) {
        this.wsMinEvictedEpochs.delete(wsPart);
        this.wsMinEvictedEpochs.set(wsPart, wsEp);
        if (wsEp > startEpoch) return false;
      }
    }

    const keyEp = this.keyEpochs.get(key);
    if (keyEp !== undefined) {
      this.keyEpochs.delete(key);
      this.keyEpochs.set(key, keyEp);
      if (keyEp > startEpoch) return false;
    }

    let matchedPrefix = null;
    let matchedPrefixEpoch = 0;
    let invalidated = false;
    for (const [pfx, ep] of this.prefixEpochs.entries()) {
      if (this.matchesPrefix(key, pfx)) {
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
}
