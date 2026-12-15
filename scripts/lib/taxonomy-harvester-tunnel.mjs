/**
 * scripts/lib/taxonomy-harvester-tunnel.mjs
 *
 * Stage-0 gzip+base64 manifest codec, dynamic 1..20 shard planner across all triggers,
 * bulletproof InstaBox VM wakeup + PG16 readiness state machine, and deterministic
 * Node-managed `cloudflared access tcp` lifecycle wrapper (0 orphan PIDs, < 450 LOC).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import zlib from 'node:zlib';
import { COMPACT_MATRIX_BYTE_THRESHOLD, parseBoolFlag, resolveDynamicFleetWorkerCount } from './fleet-matrix.mjs';

export const MAX_TAXONOMY_SHARDS = 20;
export const INSTABOX_WAKE_DEFAULTS = Object.freeze({
  defaultMachineId: 'm_agq2t32m5xv5joj67rqoze5h4u',
  apiBaseUrl: 'https://api.instabox.sh/v1',
  maxWakeAttempts: 3,
  wakeWaitSeconds: 25,
  suspendPollMax: 30,
  suspendPollIntervalMs: 2000,
  wakeRetryDelayMs: 1500,
  pgReadyMaxAttempts: 10,
  pgReadyRetryDelayMs: 2000,
  maxCooldownWaitSec: 360,
  pgContainerName: 'pae-postgres',
  pgUser: 'postgres',
  pgDatabase: 'pin_arbitrage'
});

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5432;
const DEFAULT_DB_HOSTNAME = 'db.hymum.com';
const DEFAULT_PID_FILE = '/tmp/pae-cloudflared.pid';
const SAFE_SHELL_TOKEN_RE = /^[a-zA-Z0-9_-]{1,64}$/;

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
  return bytes >= maxBytes ? { manifestGzB64: '', bytes, dbFallback: true } : { manifestGzB64, bytes, dbFallback: false };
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
    items.push({ slug, term: String(Array.isArray(entry) ? entry[1] : (entry?.term ?? slug)).trim() || slug });
  }
  return items;
}

export function sliceManifestForShard(items = [], workerIndex = 0, workerTotal = 1) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  return safeTotal === 1 ? items.slice() : items.filter((_, idx) => (idx % safeTotal) === safeIndex);
}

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
    worker_index: idx, worker_total: shardCount, shard_slot: idx + 1
  }));
  return { strategy: 'sharded', shardCount, shards };
}

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const resolveNonNegMs = (raw, fallback) => (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : fallback);
const resolvePosInt = (raw, fallback) => (raw !== undefined && raw !== null && Number.isFinite(Math.trunc(Number(raw))) && Math.trunc(Number(raw)) >= 1 ? Math.trunc(Number(raw)) : fallback);
const sanitizeShellToken = (raw, fallback) => { const c = String(raw ?? fallback).trim(); return SAFE_SHELL_TOKEN_RE.test(c) ? c : fallback; };
const isSuspendingState = (st) => st === 'suspending' || st === 'stopping';

async function fetchInstaBoxJson(fetchImpl, url, { method = 'GET', headers = {}, body = undefined, timeoutMs = 15_000 } = {}) {
  try {
    const init = { method, headers: { ...headers }, ...(body !== undefined ? { body } : {}) };
    if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(url, init);
    const raw = typeof res?.text === 'function' ? await res.text().catch(() => '') : '';
    let data = {};
    if (raw) {
      try { const p = JSON.parse(raw); if (p && typeof p === 'object') data = p; } catch (_) {}
    }
    return { ok: Boolean(res?.ok), status: Number(res?.status || 0), data, raw, error: '' };
  } catch (err) {
    return { ok: false, status: 0, data: {}, raw: '', error: String(err?.message || err || 'fetch_error') };
  }
}

/**
 * Mandatory in-container PostgreSQL 16 readiness probe (`pg_isready` + `SELECT 1`)
 * inside the InstaBox VM via `POST /v1/machines/{id}/exec` with brief startup retries.
 */
export async function probeInstaBoxPostgresReady(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_WAKE_DEFAULTS.defaultMachineId;
  if (!apiKey) return { ready: false, skipped: true, attempts: 0, lastStatus: 0, lastExitCode: -1, vmNotRunning: false };

  const apiBaseUrl = String(opts.apiBaseUrl ?? INSTABOX_WAKE_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const maxAttempts = resolvePosInt(opts.pgReadyMaxAttempts, INSTABOX_WAKE_DEFAULTS.pgReadyMaxAttempts);
  const retryDelayMs = resolveNonNegMs(opts.pgReadyRetryDelayMs, INSTABOX_WAKE_DEFAULTS.pgReadyRetryDelayMs);
  const timeoutMs = resolvePosInt(opts.requestTimeoutMs, 20_000);
  const pgContainer = sanitizeShellToken(opts.pgContainerName, INSTABOX_WAKE_DEFAULTS.pgContainerName);
  const pgUser = sanitizeShellToken(opts.pgUser, INSTABOX_WAKE_DEFAULTS.pgUser);
  const pgDatabase = sanitizeShellToken(opts.pgDatabase, INSTABOX_WAKE_DEFAULTS.pgDatabase);

  const probeCmd =
    `docker exec ${pgContainer} pg_isready -U ${pgUser} -d ${pgDatabase} >/dev/null 2>&1 ` +
    `&& docker exec ${pgContainer} psql -U ${pgUser} -d ${pgDatabase} -tAc "SELECT 1;" 2>/dev/null | grep -qx "1"`;
  const payload = JSON.stringify({ argv: ['bash', '-lc', probeCmd], noHistory: true, timeoutSeconds: 15 });
  const execUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}/exec`;
  const headers = { Authorization: `Bearer ${apiKey}`, 'X-API-Key': apiKey, 'Content-Type': 'application/json' };

  let lastStatus = 0;
  let lastExitCode = -1;
  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetchInstaBoxJson(fetchImpl, execUrl, { method: 'POST', headers, body: payload, timeoutMs });
    lastStatus = res.status;
    const exitCode = typeof res.data?.exitCode === 'number'
      ? res.data.exitCode
      : (typeof res.data?.exit_code === 'number' ? res.data.exit_code : -1);
    const timedOut = Boolean(res.data?.timedOut || res.data?.timed_out);
    lastExitCode = exitCode;
    if (res.ok && res.status === 200 && exitCode === 0 && !timedOut) {
      return { ready: true, skipped: false, attempts: attempt, lastStatus: res.status, lastExitCode: 0, vmNotRunning: false };
    }
    const errSummary = String(res.data?.error?.code || res.data?.error?.message || res.error || '').trim();
    lastError = errSummary;
    const vmNotRunning = res.status === 409 || res.status === 422 ||
      /\b(?:suspend(?:ing|ed)?|stopped|not[_\s-]?running)\b/i.test(`${errSummary} ${res.raw}`);
    if (vmNotRunning) {
      return { ready: false, skipped: false, attempts: attempt, lastStatus, lastExitCode, vmNotRunning: true, lastError };
    }
    if (attempt < maxAttempts && retryDelayMs > 0) await sleepFn(retryDelayMs);
  }
  return { ready: false, skipped: false, attempts: maxAttempts, lastStatus, lastExitCode, vmNotRunning: false, lastError };
}

/**
 * Bulletproof pre-crawl & mid-crawl InstaBox readiness guarantee:
 * - Clean zero-call pass-through when `INSTABOX_API_KEY` is absent (24/7 VPS mode).
 * - Always probes live state (`GET /v1/machines/{id}`) even when `skipWakeup` is true,
 *   skipping `POST /start` ONLY when verified `"running"` right now.
 * - Waits out transitional `"suspending"` / `"stopping"` states & active cooldown windows.
 * - Retries wake across up to `3 x 25s` windows until `"running"` is confirmed.
 * - Runs mandatory in-container PG16 readiness probe (`pg_isready` + `SELECT 1`) with retries.
 */
export async function ensureInstaBoxMachineReady(opts = {}) {
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const apiKey = String(opts.apiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  const skipWakeupHint = parseBoolFlag(opts.skipWakeup ?? env.SKIP_WAKEUP ?? env.IB_SKIP_WAKEUP, false);
  if (!apiKey) {
    return {
      skipped: true, reason: 'no_api_key', machineId: null, initialState: null, finalState: null,
      probedLive: false, liveProbeCount: 0, skipWakeupHint, waitedSuspendingPolls: 0,
      wakeAttempts: 0, wokeMachine: false, pgReady: false, pgProbeAttempts: 0
    };
  }

  const machineId = String(opts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID ?? '').trim() || INSTABOX_WAKE_DEFAULTS.defaultMachineId;
  const apiBaseUrl = String(opts.apiBaseUrl ?? INSTABOX_WAKE_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : waitMs;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const logger = opts.logger && typeof opts.logger.log === 'function' ? opts.logger : console;
  const githubRunId = String(opts.githubRunId ?? env.GITHUB_RUN_ID ?? '0').replace(/[^a-zA-Z0-9_-]/g, '') || '0';

  const maxWakeAttempts = resolvePosInt(opts.maxWakeAttempts, INSTABOX_WAKE_DEFAULTS.maxWakeAttempts);
  const wakeWaitSeconds = resolvePosInt(opts.wakeWaitSeconds, INSTABOX_WAKE_DEFAULTS.wakeWaitSeconds);
  const suspendPollMax = resolvePosInt(opts.suspendPollMax, INSTABOX_WAKE_DEFAULTS.suspendPollMax);
  const suspendPollIntervalMs = resolveNonNegMs(opts.suspendPollIntervalMs, INSTABOX_WAKE_DEFAULTS.suspendPollIntervalMs);
  const wakeRetryDelayMs = resolveNonNegMs(opts.wakeRetryDelayMs, INSTABOX_WAKE_DEFAULTS.wakeRetryDelayMs);
  const maxCooldownWaitSec = resolveNonNegMs(opts.maxCooldownWaitSec, INSTABOX_WAKE_DEFAULTS.maxCooldownWaitSec);
  const requestTimeoutMs = resolvePosInt(opts.requestTimeoutMs, 15_000);
  const opWaitTimeoutMs = resolvePosInt(opts.opWaitTimeoutMs, (wakeWaitSeconds + 10) * 1000);
  const authHeaders = { Authorization: `Bearer ${apiKey}`, 'X-API-Key': apiKey };
  const machineUrl = `${apiBaseUrl}/machines/${encodeURIComponent(machineId)}`;

  let liveProbeCount = 0;
  let waitedSuspendingPolls = 0;
  let wakeAttempts = 0;
  let wokeMachine = false;

  const probeLiveState = async () => {
    liveProbeCount += 1;
    const res = await fetchInstaBoxJson(fetchImpl, machineUrl, { method: 'GET', headers: authHeaders, timeoutMs: requestTimeoutMs });
    return {
      ok: res.ok,
      status: res.status,
      state: String(res.data?.state || 'unknown').trim().toLowerCase() || 'unknown',
      cooldownUntil: String(res.data?.cooldownUntil || '').trim()
    };
  };

  const waitOutSuspendingAndCooldown = async (startMeta) => {
    let cur = startMeta;
    for (let guard = 0; guard < 2; guard++) {
      if (isSuspendingState(cur.state)) {
        logger.log(`[instabox-wake] Machine ${machineId} is "${cur.state}" — waiting for suspend transition to settle...`);
        for (let poll = 1; poll <= suspendPollMax; poll++) {
          if (suspendPollIntervalMs > 0) await sleepFn(suspendPollIntervalMs);
          waitedSuspendingPolls += 1;
          cur = await probeLiveState();
          if (!isSuspendingState(cur.state)) break;
        }
        if (isSuspendingState(cur.state)) {
          throw new Error(`InstaBox machine ${machineId} stayed in transitional "${cur.state}" state after ${suspendPollMax} polls.`);
        }
      }
      if (cur.cooldownUntil) {
        const cdMs = Date.parse(cur.cooldownUntil);
        const nowMs = nowFn();
        const waitSec = Number.isFinite(cdMs) && cdMs > nowMs ? Math.ceil((cdMs - nowMs) / 1000) : 0;
        if (waitSec > 0 && waitSec <= maxCooldownWaitSec) {
          logger.log(`[instabox-wake] Waiting ${waitSec}s for InstaBox cooldown on ${machineId}...`);
          await sleepFn(waitSec * 1000);
          cur = await probeLiveState();
          continue;
        }
      }
      break;
    }
    return cur;
  };

  const ensureRunning = async (startMeta) => {
    let cur = await waitOutSuspendingAndCooldown(startMeta);
    if (cur.state === 'running') {
      logger.log(`[instabox-wake] Verified live state="running" for ${machineId} — skipping POST /start.`);
      return cur;
    }
    if (skipWakeupHint) {
      logger.log(`[instabox-wake] Overriding skip_wakeup hint: live state for ${machineId} is "${cur.state}"; waking VM...`);
    }
    for (let attempt = 1; attempt <= maxWakeAttempts; attempt++) {
      if (isSuspendingState(cur.state)) {
        cur = await waitOutSuspendingAndCooldown(cur);
        if (cur.state === 'running') { wokeMachine = true; return cur; }
      }
      wakeAttempts += 1;
      const idempKey = `gha-wake-${machineId}-${githubRunId}-a${attempt}-${nowFn()}`;
      logger.log(`[instabox-wake] Wake window ${attempt}/${maxWakeAttempts} (${wakeWaitSeconds}s) for ${machineId} (state=${cur.state})...`);
      const startRes = await fetchInstaBoxJson(fetchImpl, `${machineUrl}/start`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json', 'Idempotency-Key': idempKey },
        body: '{}',
        timeoutMs: requestTimeoutMs
      });
      const opId = String(startRes.data?.id || startRes.data?.error?.operationId || '').trim();
      const opState = String(startRes.data?.state || '').trim().toLowerCase();
      if (opId && opState !== 'succeeded') {
        await fetchInstaBoxJson(fetchImpl, `${apiBaseUrl}/operations/${encodeURIComponent(opId)}?wait=${wakeWaitSeconds}s`, {
          method: 'GET', headers: authHeaders, timeoutMs: opWaitTimeoutMs
        });
      }
      cur = await probeLiveState();
      if (cur.state === 'running') { wokeMachine = true; return cur; }
      if (isSuspendingState(cur.state)) {
        cur = await waitOutSuspendingAndCooldown(cur);
        if (cur.state === 'running') { wokeMachine = true; return cur; }
      }
      if (attempt < maxWakeAttempts && wakeRetryDelayMs > 0) await sleepFn(wakeRetryDelayMs);
    }
    throw new Error(
      `InstaBox machine ${machineId} failed to confirm "running" state after ${maxWakeAttempts}x${wakeWaitSeconds}s windows (last state="${cur.state}").`
    );
  };

  const initialMeta = await probeLiveState();
  let meta = await ensureRunning(initialMeta);
  const pgProbeOpts = {
    env, apiKey, machineId, apiBaseUrl, fetchImpl, sleepFn,
    pgReadyMaxAttempts: opts.pgReadyMaxAttempts, pgReadyRetryDelayMs: opts.pgReadyRetryDelayMs,
    requestTimeoutMs: Math.max(requestTimeoutMs, 20_000),
    pgContainerName: opts.pgContainerName, pgUser: opts.pgUser, pgDatabase: opts.pgDatabase
  };
  let pgProbe = await probeInstaBoxPostgresReady(pgProbeOpts);
  let totalPgProbeAttempts = pgProbe.attempts;
  if (!pgProbe.ready && pgProbe.vmNotRunning) {
    logger.log(`[instabox-wake] PG16 probe detected mid-transition VM state (http=${pgProbe.lastStatus}); re-waking ${machineId}...`);
    meta = await ensureRunning(await probeLiveState());
    pgProbe = await probeInstaBoxPostgresReady(pgProbeOpts);
    totalPgProbeAttempts += pgProbe.attempts;
  }
  if (!pgProbe.ready) {
    throw new Error(
      `PostgreSQL 16 readiness probe failed inside InstaBox machine ${machineId} after ${totalPgProbeAttempts} attempt(s) (http=${pgProbe.lastStatus}, exit=${pgProbe.lastExitCode}).`
    );
  }
  return {
    skipped: false, reason: 'ready', machineId, initialState: initialMeta.state, finalState: meta.state,
    probedLive: true, liveProbeCount, skipWakeupHint, waitedSuspendingPolls,
    wakeAttempts, wokeMachine, pgReady: true, pgProbeAttempts: totalPgProbeAttempts
  };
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

function removePidFileSafe(pidFile) {
  if (!pidFile) return;
  try { fs.rmSync(pidFile, { force: true }); } catch (_) {}
}

export async function withManagedCloudflaredTunnel(fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('withManagedCloudflaredTunnel requires a callback function.');
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const instaboxApiKey = String(opts.instaboxApiKey ?? env.INSTABOX_API_KEY ?? env.IB_API_KEY ?? '').trim();
  if (instaboxApiKey) {
    const wakeOpts = opts.wakeOptions && typeof opts.wakeOptions === 'object' ? opts.wakeOptions : {};
    await ensureInstaBoxMachineReady({
      ...wakeOpts,
      env,
      apiKey: instaboxApiKey,
      machineId: opts.instaboxMachineId ?? wakeOpts.machineId ?? env.INSTABOX_MACHINE_ID ?? env.IB_MACHINE_ID,
      skipWakeup: opts.skipWakeup ?? wakeOpts.skipWakeup ?? env.SKIP_WAKEUP ?? env.IB_SKIP_WAKEUP,
      ...(typeof opts.fetchImpl === 'function' ? { fetchImpl: opts.fetchImpl } : {}),
      ...(typeof opts.sleepFn === 'function' ? { sleepFn: opts.sleepFn } : {}),
      ...(typeof opts.nowFn === 'function' ? { nowFn: opts.nowFn } : {}),
      ...(opts.logger ? { logger: opts.logger } : {})
    });
  }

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
  if (await probeFn(host, port, 400)) return await fn({ tunnelSpawned: false, reusedExisting: true, pid: null });

  const childEnv = { ...env, TUNNEL_SERVICE_TOKEN_ID: cfClientId, TUNNEL_SERVICE_TOKEN_SECRET: cfClientSecret };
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
    if (!exited) { try { child.kill('SIGKILL'); } catch (_) {} }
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
      if (!exited) { try { child.kill('SIGKILL'); } catch (_) {} }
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
