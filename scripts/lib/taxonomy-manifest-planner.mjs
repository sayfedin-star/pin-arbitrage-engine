/**
 * scripts/lib/taxonomy-manifest-planner.mjs
 *
 * Provider-neutral Stage-0 taxonomy harvest manifest store (`trends_cache` `harvest_manifest`
 * snapshot SSOT — zero `MANIFEST_GZ_B64` env vars, zero Linux `E2BIG` risk, zero racy live
 * re-queries), atomic shard interruption telemetry, dynamic 1..20 shard planner, and modulo slicer.
 * Imports ONLY built-in Node core modules + `./fleet-lane-budget.mjs` + L0/L1 pure helpers (0 third-party deps).
 */

import crypto from 'node:crypto';
import { resolveOptionAShardCount } from './fleet-matrix.mjs';
import { resolveFleetLaneBudget } from './fleet-lane-budget.mjs';
import { clampPgVarchar, stripPgNulAndLoneSurrogates } from '../../src/domain/pg-payload-guards.mjs';
import { jsonbParam } from '../../src/utils.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';

export const MAX_TAXONOMY_SHARDS = 20;
const TAXONOMY_TERMS_PER_SHARD = 100;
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
 * Builds a unique deterministic `trends_cache.filter_key` for a Stage-0 manifest snapshot.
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

const MAX_SHARD_SIGNAL_DELTA = 100_000_000;

/**
 * Atomically records Stage-1 shard interruption telemetry (`soft_wall_clock_hit`, `rate_limited`,
 * `aborted`, `transient_errors`, `remaining_unprocessed`) on the `harvest_manifest` snapshot row
 * without clobbering concurrent sibling shards (explicit PG16 casts prevent `42P18` / `22P02` / `22003`).
 */
export async function recordHarvestManifestShardSignal(sql, {
  key = '', country = 'US', softWallClockHit = false, rateLimited = false, aborted = false,
  transientErrors = 0, remainingUnprocessed = 0, nowMs = Date.now()
} = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKey) return false;
  const cc = normalizeCountry(country);
  const safeTransient = Math.min(MAX_SHARD_SIGNAL_DELTA, Math.max(0, Math.trunc(Number(transientErrors) || 0)));
  const safeRemaining = Math.min(MAX_SHARD_SIGNAL_DELTA, Math.max(0, Math.trunc(Number(remainingUnprocessed) || 0)));
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const nowIso = new Date(safeNowMs).toISOString();
  try {
    await sql`
      UPDATE trends_cache
      SET payload = (CASE WHEN jsonb_typeof(payload) = 'object' THEN payload ELSE '{}'::jsonb END)
        || jsonb_build_object(
          'soft_wall_clock_hit', (CASE WHEN jsonb_typeof(payload->'soft_wall_clock_hit') = 'boolean' THEN (payload->>'soft_wall_clock_hit')::boolean ELSE FALSE END) OR ${Boolean(softWallClockHit)}::boolean,
          'rate_limited', (CASE WHEN jsonb_typeof(payload->'rate_limited') = 'boolean' THEN (payload->>'rate_limited')::boolean ELSE FALSE END) OR ${Boolean(rateLimited)}::boolean,
          'aborted', (CASE WHEN jsonb_typeof(payload->'aborted') = 'boolean' THEN (payload->>'aborted')::boolean ELSE FALSE END) OR ${Boolean(aborted)}::boolean,
          'transient_errors', LEAST(999999999::bigint, (CASE WHEN (payload->>'transient_errors') ~ '^[0-9]{1,9}$' THEN (payload->>'transient_errors')::bigint ELSE 0::bigint END) + ${safeTransient}::bigint)::int,
          'remaining_unprocessed', LEAST(999999999::bigint, (CASE WHEN (payload->>'remaining_unprocessed') ~ '^[0-9]{1,9}$' THEN (payload->>'remaining_unprocessed')::bigint ELSE 0::bigint END) + ${safeRemaining}::bigint)::int,
          'last_signal_at', ${nowIso}::text
        ),
        updated_at = NOW()
      WHERE cache_kind = ${MANIFEST_CACHE_KIND} AND country = ${cc} AND filter_key = ${cleanKey} AND expires_at > NOW();
    `;
    return true;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

/**
 * Loads a Stage-0 manifest snapshot from `public.trends_cache` (`cache_kind = 'harvest_manifest'`).
 * When `required: true`, fails closed with an Error if the key is missing, expired, or resolves to 0 items.
 */
export async function loadHarvestManifestSnapshot(sql, { key = '', country = 'US', required = false, includeMeta = false } = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  const cc = normalizeCountry(country);
  const emptySignals = { softWallClockHit: false, rateLimited: false, aborted: false, transientErrors: 0, remainingUnprocessed: 0 };
  if (typeof sql !== 'function' || !cleanKey) {
    if (required) {
      throw new Error(!cleanKey
        ? 'MANIFEST_KEY is required to load taxonomy harvest manifest snapshot.'
        : 'SQL client is required to load taxonomy harvest manifest snapshot.');
    }
    return includeMeta ? { items: [], signals: emptySignals } : [];
  }
  try {
    const rows = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${MANIFEST_CACHE_KIND} AND country = ${cc} AND filter_key = ${cleanKey} AND expires_at > NOW()
      LIMIT 1;
    `;
    const payload = Array.isArray(rows) ? rows[0]?.payload : null;
    const items = payload && typeof payload === 'object' ? pairsToManifestItems(payload.items) : [];
    if (required && items.length === 0) {
      throw new Error(`Taxonomy harvest manifest snapshot "${cleanKey}" (${cc}) is missing, expired, or empty in trends_cache.`);
    }
    if (!includeMeta) return items;
    const signals = {
      softWallClockHit: Boolean(payload?.soft_wall_clock_hit === true),
      rateLimited: Boolean(payload?.rate_limited === true),
      aborted: Boolean(payload?.aborted === true),
      transientErrors: Math.max(0, Math.trunc(Number(payload?.transient_errors || 0))),
      remainingUnprocessed: Math.max(0, Math.trunc(Number(payload?.remaining_unprocessed || 0)))
    };
    return { items, signals };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

/**
 * Deletes a transient Stage-0 `harvest_manifest` row from `public.trends_cache` upon Stage-2 finalization.
 */
export async function deleteHarvestManifestSnapshot(sql, { key = '', country = 'US' } = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKey) return 0;
  const cc = normalizeCountry(country);
  const deleted = await sql`
    DELETE FROM trends_cache
    WHERE cache_kind = ${MANIFEST_CACHE_KIND}
      AND country = ${cc}
      AND filter_key = ${cleanKey}
    RETURNING filter_key;
  `;
  return Array.isArray(deleted) ? deleted.length : 0;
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
  const shardCount = resolveOptionAShardCount({
    workload: count,
    itemsPerShard: TAXONOMY_TERMS_PER_SHARD,
    minShards: 1,
    maxShards: budget.maxShards
  });
  if (shardCount === 0) return { strategy: 'noop', shardCount: 0, shards: [] };
  const shards = Array.from({ length: shardCount }, (_, idx) => ({
    worker_index: idx,
    worker_total: shardCount,
    shard_slot: idx + 1
  }));
  return { strategy: 'sharded', shardCount, shards, maxShards: budget.maxShards, lane: budget.lane };
}
