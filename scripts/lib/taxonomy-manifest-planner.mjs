/**
 * scripts/lib/taxonomy-manifest-planner.mjs
 *
 * Provider-neutral Stage-0 taxonomy harvest manifest codec, dynamic 1..20 shard planner,
 * modulo shard slicer, and pure Node-core database endpoint / TCP readiness helpers.
 * Imports ONLY built-in Node core modules + `./fleet-matrix.mjs` (0 third-party deps).
 */

import zlib from 'node:zlib';
import { COMPACT_MATRIX_BYTE_THRESHOLD, resolveDynamicFleetWorkerCount } from './fleet-matrix.mjs';

export const MAX_TAXONOMY_SHARDS = 20;

/**
 * Encodes due taxonomy terms as a deduplicated gzip+base64 compact manifest string.
 */
function encodeHarvestManifest(dueTerms = []) {
  if (!Array.isArray(dueTerms) || dueTerms.length === 0) return '';
  const pairs = [];
  const seen = new Set();
  for (const item of dueTerms) {
    const rawSlug = Array.isArray(item) ? item[0] : (item?.slug ?? '');
    const rawTerm = Array.isArray(item) ? item[1] : (item?.term ?? rawSlug);
    const slug = String(rawSlug || '').trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    pairs.push([slug, String(rawTerm || slug).trim() || slug]);
  }
  if (pairs.length === 0) return '';
  return zlib.gzipSync(Buffer.from(JSON.stringify(pairs), 'utf8'), { level: 9 }).toString('base64');
}

/**
 * Encodes a taxonomy manifest bounded below the GitHub Actions `$GITHUB_OUTPUT` byte ceiling.
 */
export function encodeHarvestManifestBounded(dueTerms = [], { maxBytes = COMPACT_MATRIX_BYTE_THRESHOLD } = {}) {
  const manifestGzB64 = encodeHarvestManifest(dueTerms);
  const bytes = Buffer.byteLength(manifestGzB64, 'utf8');
  return bytes >= maxBytes
    ? { manifestGzB64: '', bytes, dbFallback: true }
    : { manifestGzB64, bytes, dbFallback: false };
}

/**
 * Decodes a gzip+base64 taxonomy manifest back into normalized `{ slug, term }` records.
 */
export function decodeHarvestManifest(b64 = '') {
  const clean = String(b64 || '').trim();
  if (!clean) return [];
  const parsed = JSON.parse(zlib.gunzipSync(Buffer.from(clean, 'base64')).toString('utf8'));
  if (!Array.isArray(parsed)) return [];
  const items = [];
  for (const entry of parsed) {
    const slug = String(Array.isArray(entry) ? entry[0] : (entry?.slug ?? '')).trim();
    if (!slug) continue;
    items.push({ slug, term: String(Array.isArray(entry) ? entry[1] : (entry?.term ?? slug)).trim() || slug });
  }
  return items;
}

/**
 * Deterministically slices manifest items onto a `(workerIndex, workerTotal)` modulo partition.
 */
export function sliceManifestForShard(items = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  return safeTotal === 1 ? items.slice() : items.filter((_, idx) => (idx % safeTotal) === safeIndex);
}

/**
 * Computes a dynamic 1..20 shard plan across fanout, cron, manual, and standalone triggers.
 */
export function computeDynamicShardPlan(dueCount, { maxShards = null, env = process.env } = {}) {
  const count = Math.max(0, Math.trunc(Number(dueCount) || 0));
  if (count === 0) return { strategy: 'noop', shardCount: 0, shards: [] };
  const effectiveMax = maxShards !== null && maxShards !== undefined
    ? Math.max(1, Math.min(MAX_TAXONOMY_SHARDS, Math.trunc(Number(maxShards) || MAX_TAXONOMY_SHARDS)))
    : MAX_TAXONOMY_SHARDS;
  const shardCount = resolveDynamicFleetWorkerCount({
    itemCount: count,
    effectivePinWorkload: count,
    minWorkers: 1,
    maxWorkers: effectiveMax,
    env: { ...(env && typeof env === 'object' ? env : {}), DYNAMIC_SHARD_SIZING: 'true' }
  });
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx,
    worker_total: shardCount,
    shard_slot: idx + 1
  }));
  return { strategy: 'sharded', shardCount, shards };
}
