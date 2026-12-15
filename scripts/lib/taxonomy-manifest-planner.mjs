/**
 * scripts/lib/taxonomy-manifest-planner.mjs
 *
 * Provider-neutral Stage-0 taxonomy harvest manifest codec, dynamic 1..20 shard planner,
 * modulo shard slicer, and pure Node-core database endpoint / TCP readiness helpers.
 * Imports ONLY built-in Node core modules + `./fleet-matrix.mjs` (0 third-party deps).
 */

import net from 'node:net';
import zlib from 'node:zlib';
import { COMPACT_MATRIX_BYTE_THRESHOLD, resolveDynamicFleetWorkerCount } from './fleet-matrix.mjs';

export const MAX_TAXONOMY_SHARDS = 20;

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5432;
const DEFAULT_TCP_TIMEOUT_MS = 5_000;
const DEFAULT_TCP_POLL_INTERVAL_MS = 100;
const DEFAULT_TCP_ATTEMPT_TIMEOUT_MS = 400;

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopbackEndpointHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1') return true;
  return net.isIPv4(h) && h.startsWith('127.');
}

function probeTcpConnectOnce(host, port, timeoutMs = DEFAULT_TCP_ATTEMPT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const sock = net.connect({ host, port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock.destroy(); } catch (_) {}
      resolve(ok);
    };
    timer = setTimeout(() => done(false), Math.max(50, Number(timeoutMs) || DEFAULT_TCP_ATTEMPT_TIMEOUT_MS));
    timer.unref?.();
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('close', () => done(false));
  });
}

/**
 * Encodes due taxonomy terms as a deduplicated gzip+base64 compact manifest string.
 */
export function encodeHarvestManifest(dueTerms = []) {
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

/**
 * Parses a PostgreSQL `DATABASE_URL` into `{ host, port, isLoopback, database }` with safe fallbacks.
 */
export function parseDatabaseEndpoint(databaseUrl, fallbackOrOpts = undefined, fallbackPortArg = undefined) {
  const isObj = fallbackOrOpts && typeof fallbackOrOpts === 'object';
  const fallbackHost = String(isObj ? (fallbackOrOpts.fallbackHost ?? DEFAULT_HOST) : (fallbackOrOpts ?? DEFAULT_HOST)).trim() || DEFAULT_HOST;
  const rawFallbackPort = isObj ? fallbackOrOpts.fallbackPort : fallbackPortArg;
  const fallbackPort = Number.isInteger(Number(rawFallbackPort)) && Number(rawFallbackPort) >= 1 && Number(rawFallbackPort) <= 65535
    ? Number(rawFallbackPort)
    : DEFAULT_PORT;

  const clean = String(databaseUrl || '').trim();
  let host = fallbackHost;
  let port = fallbackPort;
  let database = '';
  if (clean) {
    try {
      const parsed = new URL(clean);
      if (parsed.hostname) host = parsed.hostname.replace(/^\[|\]$/g, '');
      if (parsed.port) {
        const p = Number(parsed.port);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      }
      if (parsed.pathname) database = parsed.pathname.replace(/^\/+/, '').trim();
    } catch (_) {}
  }
  const finalHost = host || fallbackHost;
  return {
    host: finalHost,
    port,
    isLoopback: isLoopbackEndpointHost(finalHost),
    database
  };
}

/**
 * Polls a local TCP endpoint until it accepts connections or `timeoutMs` expires.
 */
export async function waitForLocalTcpPort(host = DEFAULT_HOST, port = DEFAULT_PORT, {
  timeoutMs = DEFAULT_TCP_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_TCP_POLL_INTERVAL_MS,
  attemptTimeoutMs = DEFAULT_TCP_ATTEMPT_TIMEOUT_MS,
  probeFn = null,
  sleepFn = null,
  nowFn = Date.now
} = {}) {
  const targetHost = String(host || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const targetPort = Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535 ? Number(port) : DEFAULT_PORT;
  const budgetMs = Math.max(0, Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : DEFAULT_TCP_TIMEOUT_MS);
  const intervalMs = Math.max(0, Number.isFinite(Number(pollIntervalMs)) ? Number(pollIntervalMs) : DEFAULT_TCP_POLL_INTERVAL_MS);
  const perAttemptMs = Math.max(50, Number.isFinite(Number(attemptTimeoutMs)) ? Number(attemptTimeoutMs) : DEFAULT_TCP_ATTEMPT_TIMEOUT_MS);
  const probe = typeof probeFn === 'function' ? probeFn : probeTcpConnectOnce;
  const sleep = typeof sleepFn === 'function' ? sleepFn : waitMs;
  const deadline = nowFn() + budgetMs;

  let attempts = 0;
  while (true) {
    attempts += 1;
    const remBefore = deadline - nowFn();
    const effectiveAttemptMs = budgetMs > 0 ? Math.max(50, Math.min(perAttemptMs, Math.max(50, remBefore))) : perAttemptMs;
    if (await probe(targetHost, targetPort, effectiveAttemptMs)) return true;
    const remaining = deadline - nowFn();
    if (remaining <= 0) return false;
    const waitDur = Math.min(intervalMs, remaining);
    if (waitDur > 0) await sleep(waitDur);
    else if (attempts >= 1000) return false;
  }
}
