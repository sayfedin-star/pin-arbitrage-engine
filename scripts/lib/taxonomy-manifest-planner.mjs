/**
 * scripts/lib/taxonomy-manifest-planner.mjs
 *
 * Provider-neutral Stage-0 taxonomy harvest manifest store (`trends_cache` `harvest_manifest`
 * snapshot SSOT — zero `MANIFEST_GZ_B64` env vars, zero Linux `E2BIG` risk, zero racy live
 * re-queries), lock-free per-shard signal rows (`harvest_manifest_sig` `:s0..:s19`, bounded 2h TTL),
 * dynamic 1..20 shard planner, and modulo slicer.
 * Imports ONLY built-in Node core modules + `../../src/lib/fleet-lane-budget.mjs` +
 * `./trends-cache-manifest-ssot.mjs` + L0/L1 pure helpers (0 third-party deps, `<= 220 NL`).
 */

import { resolveOptionAShardCount } from './fleet-matrix.mjs';
import { resolveFleetLaneBudget } from '../../src/lib/fleet-lane-budget.mjs';
import {
  TRANSIENT_MANIFEST_TTL_SECONDS,
  buildTrendsCacheManifestKey,
  saveTrendsCacheManifestSnapshot,
  loadTrendsCacheManifestSnapshot,
  deleteTrendsCacheManifestSnapshot
} from './trends-cache-manifest-ssot.mjs';
import { clampPgVarchar, stripPgNulAndLoneSurrogates } from '../../src/domain/pg-payload-guards.mjs';
import { normalizeCountryCode as normalizeCountry } from '../../src/domain/normalizers.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';

export const MAX_TAXONOMY_SHARDS = 20;
const TAXONOMY_TERMS_PER_SHARD = 100;
const MANIFEST_CACHE_KIND = 'harvest_manifest';
const MANIFEST_SIGNAL_CACHE_KIND = 'harvest_manifest_sig';
const MAX_SHARD_SIGNAL_DELTA = 100_000_000;
const MAX_AGGREGATED_SIGNAL = 999_999_999;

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

function clampShardIndex(workerIndex) {
  const n = Math.trunc(Number(workerIndex));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_TAXONOMY_SHARDS - 1, n);
}

function buildHarvestSignalKey(cleanKey, shardIdx) {
  return `${cleanKey.slice(0, 245)}:s${shardIdx}`;
}

function buildAllHarvestSignalKeys(cleanKey) {
  const prefix = cleanKey.slice(0, 245);
  return Array.from({ length: MAX_TAXONOMY_SHARDS }, (_, i) => `${prefix}:s${i}`);
}

/**
 * Builds a unique deterministic `trends_cache.filter_key` for a Stage-0 manifest snapshot.
 */
export function buildHarvestManifestSnapshotKey({
  mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null, country = 'US'
} = {}) {
  const scopeTag = clusterId ? `c${clusterId}`
    : (folderId ? `f${folderId}`
      : (keywordId ? `k${keywordId}` : (workspaceId ? `w${workspaceId}` : 'all')));
  return buildTrendsCacheManifestKey({
    prefix: 'manifest',
    mode: mode || 'scheduled_due',
    scopeTag,
    country: normalizeCountry(country)
  });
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
  const payload = {
    version: 1,
    mode: stripPgNulAndLoneSurrogates(mode || 'scheduled_due').trim().toLowerCase(),
    country: cc,
    ...(clusterId ? { cluster_id: Number(clusterId) } : {}),
    created_at: new Date().toISOString(),
    count: pairs.length,
    items: pairs
  };
  const saved = await saveTrendsCacheManifestSnapshot(sql, {
    cacheKind: MANIFEST_CACHE_KIND,
    country: cc,
    key: cleanKey,
    payload,
    ttlSeconds
  });
  return { saved, key: cleanKey, count: saved ? pairs.length : 0 };
}

/**
 * Records Stage-1 shard interruption telemetry (`soft_wall_clock_hit`, `rate_limited`,
 * `aborted`, `transient_errors`, `remaining_unprocessed`) in a dedicated per-shard row
 * (`cache_kind = 'harvest_manifest_sig'`, `filter_key = "${cleanKey.slice(0, 245)}:s${safeShardIdx}"`,
 * `ttlSeconds = 7200`) — eliminating concurrent TOAST-rewriting `UPDATE` storms on `harvest_manifest`.
 */
export async function recordHarvestManifestShardSignal(sql, {
  key = '', country = 'US', workerIndex = 0, softWallClockHit = false, rateLimited = false, aborted = false,
  transientErrors = 0, remainingUnprocessed = 0, nowMs = Date.now()
} = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKey) return false;
  const cc = normalizeCountry(country);
  const safeShardIdx = clampShardIndex(workerIndex);
  const sigKey = buildHarvestSignalKey(cleanKey, safeShardIdx);
  const safeTransient = Math.min(MAX_SHARD_SIGNAL_DELTA, Math.max(0, Math.trunc(Number(transientErrors) || 0)));
  const safeRemaining = Math.min(MAX_SHARD_SIGNAL_DELTA, Math.max(0, Math.trunc(Number(remainingUnprocessed) || 0)));
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const payload = {
    worker_index: safeShardIdx,
    soft_wall_clock_hit: Boolean(softWallClockHit),
    rate_limited: Boolean(rateLimited),
    aborted: Boolean(aborted),
    transient_errors: safeTransient,
    remaining_unprocessed: safeRemaining,
    last_signal_at: new Date(safeNowMs).toISOString()
  };
  return saveTrendsCacheManifestSnapshot(sql, {
    cacheKind: MANIFEST_SIGNAL_CACHE_KIND,
    country: cc,
    key: sigKey,
    payload,
    ttlSeconds: TRANSIENT_MANIFEST_TTL_SECONDS
  });
}

function aggregateShardSignals(signalPayloads, fallbackPayload = null) {
  if (signalPayloads.length > 0) {
    let softWallClockHit = false;
    let rateLimited = false;
    let aborted = false;
    let transientErrors = 0;
    let remainingUnprocessed = 0;
    for (const p of signalPayloads) {
      if (p.soft_wall_clock_hit === true) softWallClockHit = true;
      if (p.rate_limited === true) rateLimited = true;
      if (p.aborted === true) aborted = true;
      transientErrors = Math.min(MAX_AGGREGATED_SIGNAL, transientErrors + Math.max(0, Math.trunc(Number(p.transient_errors || 0))));
      remainingUnprocessed = Math.min(MAX_AGGREGATED_SIGNAL, remainingUnprocessed + Math.max(0, Math.trunc(Number(p.remaining_unprocessed || 0))));
    }
    return { softWallClockHit, rateLimited, aborted, transientErrors, remainingUnprocessed };
  }
  return {
    softWallClockHit: Boolean(fallbackPayload?.soft_wall_clock_hit === true),
    rateLimited: Boolean(fallbackPayload?.rate_limited === true),
    aborted: Boolean(fallbackPayload?.aborted === true),
    transientErrors: Math.min(MAX_AGGREGATED_SIGNAL, Math.max(0, Math.trunc(Number(fallbackPayload?.transient_errors || 0)))),
    remainingUnprocessed: Math.min(MAX_AGGREGATED_SIGNAL, Math.max(0, Math.trunc(Number(fallbackPayload?.remaining_unprocessed || 0))))
  };
}

/**
 * Loads a Stage-0 manifest snapshot from `public.trends_cache` (`cache_kind = 'harvest_manifest'`).
 * When `includeMeta: true`, aggregates per-shard signal rows (`harvest_manifest_sig`, `:s0..:s19`)
 * via exact `trends_cache_pkey` `filter_key = ANY(...)` lookup.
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
    const payload = await loadTrendsCacheManifestSnapshot(sql, {
      cacheKind: MANIFEST_CACHE_KIND,
      country: cc,
      key: cleanKey
    });
    const items = payload && typeof payload === 'object' ? pairsToManifestItems(payload.items) : [];
    if (required && items.length === 0) {
      throw new Error(`Taxonomy harvest manifest snapshot "${cleanKey}" (${cc}) is missing, expired, or empty in trends_cache.`);
    }
    if (!includeMeta) return items;
    const sigKeys = buildAllHarvestSignalKeys(cleanKey);
    const sigRows = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = ${MANIFEST_SIGNAL_CACHE_KIND}
        AND country = ${cc}
        AND filter_key = ANY(${sigKeys}::text[])
        AND expires_at > NOW();
    `;
    const sigPayloads = (Array.isArray(sigRows) ? sigRows : [])
      .map((r) => r?.payload)
      .filter((p) => p && typeof p === 'object' && !Array.isArray(p.items));
    return { items, signals: aggregateShardSignals(sigPayloads, payload) };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    throw err;
  }
}

/**
 * Deletes a transient Stage-0 `harvest_manifest` row plus all `:s0..:s19` `harvest_manifest_sig`
 * rows from `public.trends_cache` upon Stage-2 finalization.
 */
export async function deleteHarvestManifestSnapshot(sql, { key = '', country = 'US' } = {}) {
  const cleanKey = clampPgVarchar(key, 255, { trim: true });
  if (typeof sql !== 'function' || !cleanKey) return 0;
  return deleteTrendsCacheManifestSnapshot(sql, {
    cacheKind: MANIFEST_CACHE_KIND,
    country: normalizeCountry(country),
    key: cleanKey,
    extraCacheKind: MANIFEST_SIGNAL_CACHE_KIND,
    extraKeys: buildAllHarvestSignalKeys(cleanKey)
  });
}

/**
 * Computes a dynamic lane-budgeted shard plan enforcing GitHub Free 20-runner lane caps
 * (`20` overnight/interactive, `6` fanout).
 */
export function computeDynamicShardPlan(dueCount, {
  maxShards = null,
  triggerSource = '',
  lane = '',
  keywordCount = 0,
  env = process.env
} = {}) {
  const budget = resolveFleetLaneBudget({
    workflow: 'taxonomy',
    lane,
    triggerSource,
    keywordCount,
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
