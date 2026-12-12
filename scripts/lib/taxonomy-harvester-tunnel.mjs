/**
 * scripts/lib/taxonomy-harvester-tunnel.mjs
 *
 * Stage-0 gzip+base64 manifest codec, dynamic 1..20 shard planner, and deterministic
 * Node-managed `cloudflared access tcp` lifecycle wrapper (0 orphan PIDs, < 180 LOC).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import zlib from 'node:zlib';
import {
  COMPACT_MATRIX_BYTE_THRESHOLD,
  resolveDynamicFleetWorkerCount
} from './fleet-matrix.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5432;
const DEFAULT_DB_HOSTNAME = 'db.hymum.com';
const DEFAULT_PID_FILE = '/tmp/pae-cloudflared.pid';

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

export function encodeHarvestManifestBounded(dueTerms = [], { maxBytes = COMPACT_MATRIX_BYTE_THRESHOLD } = {}) {
  const manifestGzB64 = encodeHarvestManifest(dueTerms);
  const bytes = Buffer.byteLength(manifestGzB64, 'utf8');
  if (bytes >= maxBytes) {
    return { manifestGzB64: '', bytes, dbFallback: true };
  }
  return { manifestGzB64, bytes, dbFallback: false };
}

export function decodeHarvestManifest(b64 = '') {
  const clean = String(b64 || '').trim();
  if (!clean) return [];
  const parsed = JSON.parse(zlib.gunzipSync(Buffer.from(clean, 'base64')).toString('utf8'));
  if (!Array.isArray(parsed)) return [];
  const items = [];
  for (const entry of parsed) {
    const slug = String(Array.isArray(entry) ? entry[0] : (entry?.slug ?? '')).trim();
    if (!slug) continue;
    const term = String(Array.isArray(entry) ? entry[1] : (entry?.term ?? slug)).trim() || slug;
    items.push({ slug, term });
  }
  return items;
}

export function sliceManifestForShard(items = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  if (safeTotal === 1) return items.slice();
  return items.filter((_, idx) => (idx % safeTotal) === safeIndex);
}

export function computeDynamicShardPlan(dueCount, { triggerSource = '', maxShards = null, env = process.env } = {}) {
  const count = Math.max(0, Math.trunc(Number(dueCount) || 0));
  if (count === 0) return { strategy: 'noop', shardCount: 0, shards: [] };
  const normalizedTrigger = String(triggerSource || env?.TRIGGER_SOURCE || '').trim().toLowerCase();
  const isFanout = normalizedTrigger === 'fanout';
  const defaultCap = isFanout ? 6 : 20;
  const effectiveMax = maxShards !== null && maxShards !== undefined
    ? Math.max(1, Math.min(defaultCap, Math.trunc(Number(maxShards) || defaultCap)))
    : defaultCap;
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

function probeTcpPort(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.connect({ host, port, timeout: timeoutMs });
    const done = (ok) => { if (!settled) { settled = true; sock.destroy(); resolve(ok); } };
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removePidFileSafe(pidFile) {
  if (!pidFile) return;
  try { fs.rmSync(pidFile, { force: true }); } catch (_) {}
}

export async function withManagedCloudflaredTunnel(fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('withManagedCloudflaredTunnel requires a callback function.');
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const cfClientId = String(opts.cfAccessClientId ?? env.CF_ACCESS_CLIENT_ID ?? '').trim();
  const cfClientSecret = String(opts.cfAccessClientSecret ?? env.CF_ACCESS_CLIENT_SECRET ?? '').trim();
  const explicitDbHost = String(opts.dbHostname ?? env.DB_HOSTNAME ?? '').trim();
  if (!cfClientId || !cfClientSecret) return await fn({ tunnelSpawned: false, reusedExisting: false, pid: null });

  const host = String(opts.host ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  const port = Number(opts.port ?? DEFAULT_PORT) || DEFAULT_PORT;
  const dbHostname = explicitDbHost || DEFAULT_DB_HOSTNAME;
  const probeFn = typeof opts.probePortFn === 'function' ? opts.probePortFn : probeTcpPort;
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const readyTimeoutMs = Math.max(200, Number(opts.readyTimeoutMs ?? 20_000) || 20_000);
  const pollIntervalMs = Math.max(10, Number(opts.pollIntervalMs ?? 150) || 150);
  const killGraceMs = Math.max(20, Number(opts.killGraceMs ?? 500) || 500);
  const pidFile = opts.pidFile !== undefined ? opts.pidFile : (process.platform === 'win32' ? null : DEFAULT_PID_FILE);

  if (await probeFn(host, port, 400)) {
    return await fn({ tunnelSpawned: false, reusedExisting: true, pid: null });
  }

  const childEnv = { ...env };
  if (cfClientId) childEnv.TUNNEL_SERVICE_TOKEN_ID = cfClientId;
  if (cfClientSecret) childEnv.TUNNEL_SERVICE_TOKEN_SECRET = cfClientSecret;
  const args = ['access', 'tcp', '--hostname', dbHostname, '--url', `${host}:${port}`];
  const child = spawnFn(String(opts.binary || 'cloudflared'), args, { env: childEnv, stdio: 'ignore' });
  child.unref?.();

  let exited = false;
  let spawnErr = null;
  let exitCode = null;
  child.once('exit', (code) => { exited = true; exitCode = code; });
  child.once('error', (err) => { exited = true; spawnErr = err; });
  if (pidFile && child.pid) {
    try { fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 }); } catch (_) {}
  }

  const syncForceKill = () => {
    if (!exited) {
      try { child.kill('SIGKILL'); } catch (_) {}
    }
    removePidFileSafe(pidFile);
  };
  let tornDown = false;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    process.off('exit', syncForceKill);
    process.off('SIGTERM', syncForceKill);
    process.off('SIGINT', syncForceKill);
    if (!exited) {
      let graceTimer = null;
      const exitPromise = new Promise((resolve) => child.once('exit', resolve));
      const gracePromise = new Promise((resolve) => { graceTimer = setTimeout(resolve, killGraceMs); });
      try { child.kill('SIGTERM'); } catch (_) {}
      if (!exited) await Promise.race([exitPromise, gracePromise]);
      clearTimeout(graceTimer);
      if (!exited) {
        try { child.kill('SIGKILL'); } catch (_) {}
      }
    }
    removePidFileSafe(pidFile);
  };
  process.once('exit', syncForceKill);
  process.once('SIGTERM', syncForceKill);
  process.once('SIGINT', syncForceKill);

  try {
    const deadline = Date.now() + readyTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (spawnErr) throw new Error(`cloudflared spawn failed: ${spawnErr.message}`);
      if (exited) throw new Error(`cloudflared exited before TCP ${host}:${port} became ready (code=${exitCode}).`);
      if (await probeFn(host, port, 400)) { ready = true; break; }
      await waitMs(pollIntervalMs);
    }
    if (!ready) throw new Error(`Timed out after ${readyTimeoutMs}ms waiting for cloudflared on ${host}:${port}.`);
    return await fn({ tunnelSpawned: true, reusedExisting: false, pid: child.pid ?? null });
  } finally {
    await teardown();
  }
}
