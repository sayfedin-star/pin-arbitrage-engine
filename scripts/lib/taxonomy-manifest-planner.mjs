/**
 * scripts/lib/taxonomy-manifest-planner.mjs
 *
 * Provider-neutral Stage-0 taxonomy harvest manifest codec, deterministic `trends_cache`
 * snapshot manifest store (eliminating racy `dbFallback` live re-queries), dynamic 1..20
 * shard planner, and modulo shard slicer.
 * Imports ONLY built-in Node core modules + `./fleet-matrix.mjs` + `./fleet-lane-budget.mjs` (0 third-party deps).
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { COMPACT_MATRIX_BYTE_THRESHOLD } from './fleet-matrix.mjs';
import { resolveFleetLaneBudget } from './fleet-lane-budget.mjs';
import { clampPgVarchar, stripPgNulAndLoneSurrogates } from '../../src/domain/pg-payload-guards.mjs';
import { jsonbParam } from '../../src/utils.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';

export const MAX_TAXONOMY_SHARDS = 20;
const TAXONOMY_TERMS_PER_SHARD = 50;
const MANIFEST_CACHE_KIND = 'harvest_manifest';

const normalizeCountry = (raw) => {
  const cc = String(raw || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(cc) ? cc : 'US';
};

function normalizeManifestPairs(dueTerms = []) {
  if (!Array.isArray(dueTerms) || dueTerms.length === 0) return [];
  const pairs = [];
  const seen = new Set();
  for (const item of dueTerms) {
    const rawSlug = Array.isArray(item) ? item[0] : (item?.slug ?? '');
    const rawTerm = Array.isArray(item) ? item[1] : (item?.term ?? rawSlug);
    const slug = stripPgNulAndLoneSurrogates(rawSlug).trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const term = stripPgNulAndLoneSurrogates(rawTerm || slug).trim() || slug;
    pairs.push([slug, term]);
  }
  return pairs;
}

function pairsToManifestItems(pairs = []) {
  if (!Array.isArray(pairs)) return [];
  const items = [];
  for (const entry of pairs) {
    const slug = stripPgNulAndLoneSurrogates(Array.isArray(entry) ? entry[0] : (entry?.slug ?? '')).trim();
    if (!slug) continue;
    const term = stripPgNulAndLoneSurrogates(Array.isArray(entry) ? entry[1] : (entry?.term ?? slug)).trim() || slug;
    items.push({ slug, term });
  }
  return items;
}

/**
 * Encodes due taxonomy terms as a deduplicated gzip+base64 compact manifest string.
 */
function encodeHarvestManifest(dueTerms = []) {
  const pairs = normalizeManifestPairs(dueTerms);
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
  return pairsToManifestItems(parsed);
}

/**
 * Builds a unique deterministic `trends_cache.filter_key` for an oversized Stage-0 manifest snapshot.
 */
export function buildHarvestManifestSnapshotKey({
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null, country = 'US'
} = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'scheduled_due';
  const scopeTag = clusterId ? `c${clusterId}`
    : (folderId ? `f${folderId}`
      : (keywordId ? `k${keywordId}` : (workspaceId ? `w${workspaceId}` : 'all')));
  const cc = normalizeCountry(country);
  const nonce = crypto.randomBytes(6).toString('hex');
  return `manifest:${cleanMode}:${scopeTag}:${cc}:${Date.now()}:${nonce}`.slice(0, 255);
}

/**
 * Persists a deterministic Stage-0 manifest snapshot in `public.trends_cache` (`cache_kind = 'harvest_manifest'`)
 * so all Stage-1 shards & Stage-2 finalize read the exact same ordered item list (zero live re-query races).
 */
export async function saveHarvestManifestSnapshot(sql, {
  key = '', items = [], country = 'US', mode = 'scheduled_due', clusterId = null, ttlSeconds = 21600
} = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  const pairs = normalizeManifestPairs(items);
  if (typeof sql !== 'function' || !cleanKey || pairs.length === 0) return { saved: false, key: cleanKey, count: 0 };
  const cc = normalizeCountry(country);
  const safeTtl = Math.max(300, Math.min(86400, Math.trunc(Number(ttlSeconds) || 21600)));
  const payload = {
    version: 1,
    mode: stripPgNulAndLoneSurrogates(mode || 'scheduled_due').trim().toLowerCase(),
    country: cc,
    ...(clusterId ? { cluster_id: Number(clusterId) } : {}),
    created_at: new Date().toISOString(),
    count: pairs.length,
    items: pairs
  };
  const jsonVal = jsonbParam(sql, payload);
  try {
    await sql`
      INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (${MANIFEST_CACHE_KIND}, ${cc}, ${cleanKey}, ${jsonVal}, NOW() + make_interval(secs => ${safeTtl}::double precision), NOW())
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
    `;
    return { saved: true, key: cleanKey, count: pairs.length };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

/**
 * Loads a Stage-0 manifest snapshot from `public.trends_cache` (`cache_kind = 'harvest_manifest'`).
 */
export async function loadHarvestManifestSnapshot(sql, { key = '', country = 'US' } = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKey) return [];
  const cc = normalizeCountry(country);
  try {
    const rows = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${MANIFEST_CACHE_KIND} AND country = ${cc} AND filter_key = ${cleanKey} AND expires_at > NOW()
      LIMIT 1;
    `;
    const payload = Array.isArray(rows) ? rows[0]?.payload : null;
    if (!payload || typeof payload !== 'object') return [];
    return pairsToManifestItems(payload.items);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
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
 * Builds a deterministic UTC-day `trends_cache.filter_key` for bounded auto-resume chaining
 * (zero extra GitHub Actions workflow inputs required).
 */
export function buildTaxonomyAutoResumeKey({
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null,
  country = 'US', utcDate = new Date().toISOString().slice(0, 10)
} = {}) {
  const cleanMode = String(mode || 'scheduled_due').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'scheduled_due';
  const scopeTag = clusterId ? `c${clusterId}`
    : (folderId ? `f${folderId}`
      : (keywordId ? `k${keywordId}` : (workspaceId ? `w${workspaceId}` : 'all')));
  const cc = normalizeCountry(country);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(utcDate || '')) ? String(utcDate) : new Date().toISOString().slice(0, 10);
  return `resume:${cleanMode}:${scopeTag}:${cc}:${day}`.slice(0, 255);
}

/**
 * Computes a dynamic lane-budgeted shard plan enforcing GitHub Free 20-runner lane caps
 * (`12` cron/interactive, `16` interactive mega-cluster >= 200, `6` fanout).
 */
export function computeDynamicShardPlan(dueCount, {
  maxShards = null,
  triggerSource = '',
  lane = '',
  keywordCount = 0,
  isMegaCluster = undefined,
  env = process.env
} = {}) {
  const budget = resolveFleetLaneBudget({
    workflow: 'taxonomy',
    lane,
    triggerSource,
    keywordCount,
    isMegaCluster,
    requestedMaxShards: maxShards,
    env
  });
  const count = Math.max(0, Math.trunc(Number(dueCount) || 0));
  if (count === 0) return { strategy: 'noop', shardCount: 0, shards: [] };
  const shardCount = Math.min(budget.maxShards, Math.ceil(count / TAXONOMY_TERMS_PER_SHARD));
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx,
    worker_total: shardCount,
    shard_slot: idx + 1
  }));
  return { strategy: 'sharded', shardCount, shards, maxShards: budget.maxShards, lane: budget.lane };
}
