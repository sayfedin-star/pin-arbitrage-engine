/**
 * scripts/lib/db-ws-tunnel-launcher.mjs
 *
 * Unified 3-Tier PostgreSQL transport resolution, detached WS tunnel daemon runner,
 * deadline-based PG SSL readiness poller, file-existence-gated capsule recover subprocess,
 * and zero-argument parent CLI launcher (0 third-party deps, 0 cycles).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  probePgWireHandshake,
  isLoopbackDatabaseUrl,
  parseDatabaseTarget,
  redactTunnelSecrets,
  createDbWsTunnelServer
} from './db-ws-tunnel-client.mjs';

const DEFAULT_DB_HOSTNAME = 'db.hymum.com';
const DEFAULT_PROBE_ATTEMPTS = 20;
const DEFAULT_PROBE_DELAY_MS = 2_000;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_COOLDOWN_WAIT_SEC = 1_320;
const RECOVER_TIMEOUT_HEADROOM_SEC = 180;
const INLINE_NODE_EVAL_LONG_RE = /^--(?:eval|print)(?:=|$)/;
const INLINE_NODE_EVAL_SHORT_RE = /^-(?:e|p|pe|ep)(?:=|$)/;
const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Detects whether Node was invoked with inline evaluation or print runtime flags
 * (`-e`, `--eval`, `-p`, `--print`, `=` forms, or `-pe`/`-ep`) before any `--` terminator.
 */
export function hasInlineNodeEvalFlag(execArgv = process.execArgv) {
  if (!Array.isArray(execArgv)) return false;
  for (const rawArg of execArgv) {
    const arg = String(rawArg || '');
    if (arg === '--') break;
    if (INLINE_NODE_EVAL_LONG_RE.test(arg) || INLINE_NODE_EVAL_SHORT_RE.test(arg)) return true;
  }
  return false;
}

/**
 * Returns `true` ONLY when `moduleUrl` is executed directly as the main Node script
 * (never when imported from inline `-e`/`--eval`/`-p`/`--print` evaluation).
 */
export function isDirectCliExecution(moduleUrl, { argv = process.argv, execArgv = process.execArgv } = {}) {
  if (!moduleUrl || typeof moduleUrl !== 'string' || hasInlineNodeEvalFlag(execArgv)) return false;
  const entryArg = Array.isArray(argv) ? argv[1] : '';
  if (!entryArg || typeof entryArg !== 'string') return false;
  const urlsMatch = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  try {
    if (urlsMatch(moduleUrl, pathToFileURL(path.resolve(entryArg)).href)) return true;
    return urlsMatch(moduleUrl, pathToFileURL(fs.realpathSync(entryArg)).href);
  } catch (_) {
    return false;
  }
}

/**
 * Computes the default optional capsule CLI path (`scripts/instabox/cli.mjs`) relative to
 * a `scripts/lib/*` module URL without introducing any static or dynamic AST import.
 */
export function resolveCapsuleCliPath(baseModuleUrl = import.meta.url) {
  return path.resolve(path.dirname(fileURLToPath(baseModuleUrl)), '..', 'instabox', 'cli.mjs');
}

function resolvePosInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}
function resolveNonNegInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function setOwnerOnlyPermissions(filePath) {
  if (process.platform !== 'win32') { try { fs.chmodSync(filePath, 0o600); } catch (_) {} }
}
function removeFileSafe(filePath) {
  if (filePath) { try { fs.rmSync(filePath, { force: true }); } catch (_) {} }
}
function terminatePidSafe(pid) {
  if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
}
function prependPathDir(envObj, binDir) {
  const pathKey = Object.prototype.hasOwnProperty.call(envObj, 'Path') && !Object.prototype.hasOwnProperty.call(envObj, 'PATH') ? 'Path' : 'PATH';
  const existing = String(envObj[pathKey] || '');
  envObj[pathKey] = existing ? `${binDir}${path.delimiter}${existing}` : binDir;
}
function readRedactedLogTail(logFile, maxLines = 30) {
  if (!logFile) return '';
  try {
    if (!fs.existsSync(logFile)) return '';
    return redactTunnelSecrets(fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-maxLines).join('\n'));
  } catch (_) {
    return '';
  }
}

/**
 * Resolves the active 3-tier PostgreSQL transport plan:
 * - Tier 1 (`cf_access`), Tier 2 (`ws_bridge`), Fail-Closed (`unconfigured_loopback`), Tier 3 (`direct`).
 */
export function resolveTunnelTransportTier({
  env = process.env, databaseUrl = undefined, appPublicUrl = undefined, apiSecretKey = undefined,
  cfAccessClientId = undefined, cfAccessClientSecret = undefined, dbHostname = undefined,
  host = undefined, port = undefined
} = {}) {
  const srcEnv = env && typeof env === 'object' ? env : {};
  const dsn = String(databaseUrl ?? srcEnv.DATABASE_URL ?? '').trim();
  const isLoopback = isLoopbackDatabaseUrl(dsn);
  const parsed = parseDatabaseTarget(dsn, '127.0.0.1', 5432);
  const explicitPort = port === 0 || port === '0' ? 0 : resolvePosInt(port, parsed.port || 5432);
  const target = { host: String(host ?? '').trim() || parsed.host || '127.0.0.1', port: explicitPort };
  const cfClientId = String(cfAccessClientId ?? srcEnv.CF_ACCESS_CLIENT_ID ?? '').trim();
  const cfClientSecret = String(cfAccessClientSecret ?? srcEnv.CF_ACCESS_CLIENT_SECRET ?? '').trim();
  const resolvedDbHostname = String(dbHostname ?? srcEnv.DB_HOSTNAME ?? '').trim() || DEFAULT_DB_HOSTNAME;
  const resolvedAppPublicUrl = String(appPublicUrl ?? srcEnv.APP_PUBLIC_URL ?? '').trim();
  const resolvedApiSecretKey = String(apiSecretKey ?? srcEnv.API_SECRET_KEY ?? '').trim();

  if (cfClientId && cfClientSecret) {
    return { tier: 'cf_access', isLoopback, target, dbHostname: resolvedDbHostname, cfClientId, cfClientSecret };
  }
  if (isLoopback && resolvedAppPublicUrl && resolvedApiSecretKey) {
    return { tier: 'ws_bridge', isLoopback: true, target, appPublicUrl: resolvedAppPublicUrl, apiSecretKey: resolvedApiSecretKey };
  }
  if (isLoopback) {
    return {
      tier: 'unconfigured_loopback', isLoopback: true, target,
      reason: `DATABASE_URL targets local loopback ${target.host}:${target.port}, but neither Cloudflare Access credentials nor APP_PUBLIC_URL + API_SECRET_KEY are configured.`
    };
  }
  return { tier: 'direct', isLoopback: false, target };
}

function resolveRecoverTimeoutMs(explicitTimeoutMs, env) {
  const fallbackMs = (DEFAULT_MAX_COOLDOWN_WAIT_SEC + RECOVER_TIMEOUT_HEADROOM_SEC) * 1000;
  if (explicitTimeoutMs !== undefined && explicitTimeoutMs !== null && explicitTimeoutMs !== '') return resolvePosInt(explicitTimeoutMs, fallbackMs);
  const maxCooldownSec = resolveNonNegInt(env?.INSTABOX_MAX_COOLDOWN_WAIT_SEC, DEFAULT_MAX_COOLDOWN_WAIT_SEC);
  return Math.max(RECOVER_TIMEOUT_HEADROOM_SEC * 1000, (maxCooldownSec + RECOVER_TIMEOUT_HEADROOM_SEC) * 1000);
}

/**
 * Optional file-existence-gated capsule `recover` subprocess (`0` AST imports into `scripts/instabox/`).
 * Spawns `node <cliPath> recover` ONLY when BOTH `fs.existsSync(cliPath)` AND API credentials exist.
 */
export async function runOptionalCapsuleRecover({
  env = process.env, capsuleCliPath = undefined, spawnRecoverFn = spawn, timeoutMs = undefined, logger = console
} = {}) {
  const srcEnv = env && typeof env === 'object' ? env : {};
  const apiKey = String(srcEnv.INSTABOX_API_KEY || srcEnv.IB_API_KEY || '').trim();
  const machineId = String(srcEnv.INSTABOX_MACHINE_ID || srcEnv.IB_MACHINE_ID || '').trim();
  if (!apiKey || !machineId) return { attempted: false, ok: false, skipped: true, reason: 'missing_credentials', exitCode: null };
  const cliPath = capsuleCliPath ? path.resolve(String(capsuleCliPath)) : resolveCapsuleCliPath(import.meta.url);
  if (!fs.existsSync(cliPath)) return { attempted: false, ok: false, skipped: true, reason: 'capsule_cli_absent', exitCode: null };
  const rawShard = [srcEnv.SHARD_INDEX, srcEnv.WORKER_INDEX].map((v) => String(v ?? '').trim()).find((v) => /^\d+$/.test(v));
  const recoverArgs = rawShard !== undefined ? [cliPath, 'recover', `--shard-index=${rawShard}`] : [cliPath, 'recover'];
  logger?.log?.('[db-tunnel] Initial PG readiness failed; running optional capsule recover subprocess...');
  return await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let stderrTail = '';
    const done = (result) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(result); } };
    let cp;
    try {
      cp = spawnRecoverFn(process.execPath, recoverArgs, {
        env: { ...srcEnv, INSTABOX_API_KEY: apiKey, INSTABOX_MACHINE_ID: machineId }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true
      });
    } catch (err) {
      const msg = redactTunnelSecrets(err?.message || String(err));
      logger?.warn?.(`[db-tunnel] Optional capsule recover spawn threw: ${msg}`);
      return done({ attempted: true, ok: false, skipped: false, reason: msg, exitCode: 1 });
    }
    if (!cp || typeof cp.once !== 'function') return done({ attempted: true, ok: false, skipped: false, reason: 'invalid_recover_child', exitCode: 1 });
    cp.stdout?.resume?.();
    const safeTimeout = resolveRecoverTimeoutMs(timeoutMs, srcEnv);
    timer = setTimeout(() => {
      try { cp.kill?.('SIGTERM'); } catch (_) {}
      logger?.warn?.(`[db-tunnel] Optional capsule recover timed out after ${safeTimeout}ms.`);
      done({ attempted: true, ok: false, skipped: false, reason: 'timeout', exitCode: 124 });
    }, safeTimeout);
    timer.unref?.();
    cp.once('error', (err) => {
      const msg = redactTunnelSecrets(err?.message || String(err));
      logger?.warn?.(`[db-tunnel] Optional capsule recover spawn error: ${msg}`);
      done({ attempted: true, ok: false, skipped: false, reason: msg, exitCode: 1 });
    });
    const onFinish = (code) => {
      const exitCode = typeof code === 'number' ? code : 1;
      if (exitCode !== 0 && stderrTail.trim()) logger?.warn?.(`[db-tunnel] Optional capsule recover exited ${exitCode}: ${redactTunnelSecrets(stderrTail.trim())}`);
      done({ attempted: true, ok: exitCode === 0, skipped: false, reason: exitCode === 0 ? 'recovered' : `exit_${exitCode}`, exitCode });
    };
    if (cp.stderr) {
      cp.stderr.on('data', (c) => { stderrTail = `${stderrTail}${c.toString('utf8')}`.slice(-2048); });
      cp.once('close', onFinish);
    } else {
      cp.once('close', onFinish);
      cp.once('exit', onFinish);
    }
  });
}

/**
 * Detached background daemon entrypoint (`PAE_WS_TUNNEL_DAEMON=1`).
 * Captures `API_SECRET_KEY` into a local constant and immediately scrubs `process.env.API_SECRET_KEY`.
 */
export async function runWsTunnelDaemonFromEnv({ env = process.env, logger = console } = {}) {
  const apiSecretKey = String(env.API_SECRET_KEY || '').trim();
  if (env === process.env && Object.prototype.hasOwnProperty.call(process.env, 'API_SECRET_KEY')) {
    delete process.env.API_SECRET_KEY;
  }
  const appPublicUrl = String(env.APP_PUBLIC_URL || '').trim();
  const parsed = parseDatabaseTarget(env.DATABASE_URL, '127.0.0.1', 5432);
  const host = String(env.PAE_TUNNEL_LISTEN_HOST || '').trim() || parsed.host || '127.0.0.1';
  const port = resolvePosInt(env.PAE_TUNNEL_LISTEN_PORT, parsed.port || 5432);
  const heartbeatIntervalMs = resolvePosInt(env.PAE_WS_HEARTBEAT_INTERVAL_MS, 25_000);
  const heartbeatTimeoutMs = resolvePosInt(env.PAE_WS_HEARTBEAT_TIMEOUT_MS, 45_000);
  const maxRetries = resolveNonNegInt(env.PAE_WS_MAX_RETRIES, 3);
  const retryBaseDelayMs = resolveNonNegInt(env.PAE_WS_RETRY_DELAY_MS, 150);

  if (!apiSecretKey || !appPublicUrl) {
    logger.error('[db-ws-tunnel:daemon] Fatal: APP_PUBLIC_URL and API_SECRET_KEY are required.');
    process.exit(1);
    return null;
  }
  const tunnel = await createDbWsTunnelServer({
    host, port, appPublicUrl, apiSecretKey, heartbeatIntervalMs, heartbeatTimeoutMs, maxRetries, retryBaseDelayMs, logger
  });
  logger.log(`[db-ws-tunnel:daemon] Listening on ${tunnel.host}:${tunnel.port} -> ${redactTunnelSecrets(appPublicUrl)}/api/internal/db-bridge`);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log(`[db-ws-tunnel:daemon] Received ${signal}; closing tunnel cleanly...`);
    try { await tunnel.close(); } catch (_) {}
    process.exit(0);
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return tunnel;
}

function resolveDefaultFilePath(overrideVal, posixDefault, winFilename) {
  const cleanOverride = String(overrideVal || '').trim();
  return cleanOverride || (process.platform === 'win32' ? path.join(os.tmpdir(), winFilename) : posixDefault);
}

async function pollPgWireReady(host, port, { attempts, delayMs, timeoutMs, probeFn, sleepFn, isDeadFn }) {
  for (let i = 1; i <= attempts; i++) {
    if (isDeadFn?.()) return { ready: false, attempts: i, childDied: true };
    if (await probeFn(host, port, timeoutMs)) return { ready: true, attempts: i, childDied: false };
    if (i < attempts && delayMs > 0) await sleepFn(delayMs);
  }
  return { ready: false, attempts, childDied: Boolean(isDeadFn?.()) };
}

/**
 * Deterministic zero-argument CLI parent launcher for CI & local operators.
 * Launches Tier 1 (`cloudflared`) or Tier 2 (Node WS bridge) daemon detached, strips runner tracking IDs,
 * and enforces an 8-byte PG SSL postcondition with optional injected or file-gated capsule recovery.
 */
export async function runTunnelCliLauncher({
  entryScriptPath, argv = [], env = process.env, ensureInstaBoxReadyFn = null, ensureReadyFn = null,
  onColdBootRecover = null, ensureBinaryFn = null, capsuleCliPath = undefined, spawnRecoverFn = spawn,
  recoverTimeoutMs = undefined, probeFn = probePgWireHandshake, spawnFn = spawn, sleepFn = waitMs, logger = console
} = {}) {
  if (Array.isArray(argv) && argv.length > 0) {
    logger.error('[db-tunnel-cli] Unexpected CLI arguments; configure tunnel strictly via environment variables.');
    return { exitCode: 2, mode: 'invalid_args' };
  }
  if (String(env.SKIP_TUNNEL || '').trim().toLowerCase() === 'true') {
    logger.log('[db-tunnel-cli] SKIP_TUNNEL=true — skipping persistent background tunnel.');
    return { exitCode: 0, mode: 'skipped' };
  }

  const plan = resolveTunnelTransportTier({ env });
  const { host, port } = plan.target;
  const pidFile = resolveDefaultFilePath(env.PAE_TUNNEL_PID_FILE, '/tmp/pae-cloudflared.pid', 'pae-cloudflared.pid');
  const logFile = resolveDefaultFilePath(
    env.PAE_TUNNEL_LOG_FILE,
    plan.tier === 'cf_access' ? '/tmp/cloudflared.log' : '/tmp/pae-db-tunnel.log',
    plan.tier === 'cf_access' ? 'cloudflared.log' : 'pae-db-tunnel.log'
  );

  if ((plan.isLoopback || plan.tier === 'cf_access') && await probeFn(host, port, 400)) {
    logger.log(`[db-tunnel-cli] Existing PostgreSQL listener verified on ${host}:${port} — reusing without spawning daemon.`);
    return { exitCode: 0, mode: 'reused', host, port };
  }
  if (plan.tier === 'direct') {
    logger.log('[db-tunnel-cli] Direct non-loopback PostgreSQL mode — passing DATABASE_URL straight through.');
    return { exitCode: 0, mode: 'direct', host, port };
  }
  if (plan.tier === 'unconfigured_loopback') {
    logger.error(`[db-tunnel-cli] FATAL: ${redactTunnelSecrets(plan.reason)}`);
    return { exitCode: 1, mode: 'fail_closed_loopback', host, port };
  }

  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, '', { mode: 0o600 });
  setOwnerOnlyPermissions(logFile);
  const logFd = fs.openSync(logFile, 'a', 0o600);

  const childEnv = { ...env };
  delete childEnv.RUNNER_TRACKING_ID;
  delete childEnv.GITHUB_RUNNER_TRACKING_ID;

  let cmd;
  let cmdArgs;
  if (plan.tier === 'cf_access') {
    childEnv.TUNNEL_SERVICE_TOKEN_ID = plan.cfClientId;
    childEnv.TUNNEL_SERVICE_TOKEN_SECRET = plan.cfClientSecret;
    cmd = String(env.CLOUDFLARED_BIN || 'cloudflared');
    if (typeof ensureBinaryFn === 'function') {
      const ensured = await ensureBinaryFn({ env, binary: env.CLOUDFLARED_BIN, logger });
      if (ensured?.binaryPath) {
        cmd = ensured.binaryPath;
        if (ensured.provisioned || ensured.cached) prependPathDir(childEnv, path.dirname(ensured.binaryPath));
      }
    }
    cmdArgs = ['access', 'tcp', '--hostname', plan.dbHostname, '--url', `${host}:${port}`];
  } else {
    childEnv.PAE_WS_TUNNEL_DAEMON = '1';
    childEnv.PAE_TUNNEL_LISTEN_HOST = host;
    childEnv.PAE_TUNNEL_LISTEN_PORT = String(port);
    childEnv.APP_PUBLIC_URL = plan.appPublicUrl;
    childEnv.API_SECRET_KEY = plan.apiSecretKey;
    cmd = process.execPath;
    cmdArgs = [path.resolve(entryScriptPath)];
  }

  let child;
  try {
    child = spawnFn(cmd, cmdArgs, { env: childEnv, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd] });
  } finally {
    try { fs.closeSync(logFd); } catch (_) {}
  }

  let childExited = false;
  let childExitCode = null;
  let spawnErr = null;
  child.once('exit', (code) => { childExited = true; childExitCode = code; });
  child.once('error', (err) => { childExited = true; spawnErr = err; });
  child.unref?.();

  if (child.pid) {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });
    setOwnerOnlyPermissions(pidFile);
  }

  const probeOpts = {
    attempts: resolvePosInt(env.PAE_TUNNEL_PROBE_ATTEMPTS, DEFAULT_PROBE_ATTEMPTS),
    delayMs: resolveNonNegInt(env.PAE_TUNNEL_PROBE_DELAY_MS, DEFAULT_PROBE_DELAY_MS),
    timeoutMs: resolvePosInt(env.PAE_TUNNEL_PROBE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS),
    probeFn, sleepFn, isDeadFn: () => childExited
  };
  const startupWaitMs = Math.min(200, probeOpts.delayMs);
  if (startupWaitMs > 0) await sleepFn(startupWaitMs);

  let check = await pollPgWireReady(host, port, probeOpts);
  if (!check.ready && !check.childDied) {
    const injectedRecover = typeof ensureReadyFn === 'function' ? ensureReadyFn : (typeof onColdBootRecover === 'function' ? onColdBootRecover : null);
    let shouldRepoll = false;
    if (injectedRecover) {
      logger.log('[db-tunnel-cli] Initial PG wire handshake probe failed; running injected cold-boot recovery...');
      try { shouldRepoll = (await injectedRecover({ env, host, port, tier: plan.tier, logger })) !== false; } catch (err) {
        logger.error(`[db-tunnel-cli] Cold-boot recovery error: ${redactTunnelSecrets(err?.message || String(err))}`);
      }
    } else if (typeof ensureInstaBoxReadyFn === 'function') {
      const ibApiKey = String(env.INSTABOX_API_KEY || env.IB_API_KEY || '').trim();
      if (ibApiKey) {
        logger.log('[db-tunnel-cli] Initial PG wire handshake probe failed; running emergency InstaBox wakeup recovery...');
        try { await ensureInstaBoxReadyFn({ env, apiKey: ibApiKey, skipWakeup: false, logger }); } catch (wakeErr) {
          logger.error(`[db-tunnel-cli] Emergency InstaBox wakeup note: ${redactTunnelSecrets(wakeErr?.message || String(wakeErr))}`);
        }
        shouldRepoll = true;
      }
    } else {
      const rec = await runOptionalCapsuleRecover({ env, capsuleCliPath, spawnRecoverFn, timeoutMs: recoverTimeoutMs, logger });
      shouldRepoll = Boolean(rec.attempted && rec.ok);
    }
    if (shouldRepoll) check = await pollPgWireReady(host, port, probeOpts);
  }

  child.removeAllListeners?.();
  if (check.ready) {
    logger.log(`[db-tunnel-cli] Verified end-to-end PostgreSQL wire handshake on ${host}:${port} via ${plan.tier} (pid=${child.pid}, attempts=${check.attempts}).`);
    return { exitCode: 0, mode: plan.tier, pid: child.pid ?? null, host, port, pidFile, logFile };
  }

  terminatePidSafe(child.pid);
  removeFileSafe(pidFile);
  const logTail = readRedactedLogTail(logFile, 30);
  const spawnNote = spawnErr ? ` spawnError=${redactTunnelSecrets(spawnErr.message)}` : '';
  const exitNote = childExited ? ` daemonExitCode=${childExitCode}` : '';
  logger.error(`[db-tunnel-cli] FATAL: PostgreSQL SSL wire handshake failed on ${host}:${port} via ${plan.tier} after ${check.attempts} attempt(s).${spawnNote}${exitNote}`);
  if (logTail) logger.error(`[db-tunnel-cli] Redacted daemon log tail:\n${logTail}`);
  return { exitCode: 1, mode: 'handshake_failed', pid: null, host, port, pidFile, logFile };
}

/**
 * Spawns and tears down a short-lived Tier 1 `cloudflared access tcp` child process with zero orphan PIDs.
 */
export async function runManagedCloudflaredChild(fn, {
  env, host, port, dbHostname, cfClientId, cfClientSecret, probeFn,
  spawnFn = spawn, binary = 'cloudflared', onReadyTimeout = null, sleepFn = waitMs, nowFn = Date.now,
  readyTimeoutMs = 20_000, pollIntervalMs = 150, killGraceMs = 500, pidFile = null
}) {
  const childEnv = { ...env, TUNNEL_SERVICE_TOKEN_ID: cfClientId, TUNNEL_SERVICE_TOKEN_SECRET: cfClientSecret };
  const args = ['access', 'tcp', '--hostname', dbHostname, '--url', `${host}:${port}`];
  const child = spawnFn(String(binary || 'cloudflared'), args, { env: childEnv, stdio: 'ignore' });
  child.unref?.();

  let exited = false;
  let spawnErr = null;
  let exitCode = null;
  child.once('exit', (code) => { exited = true; exitCode = code; });
  child.once('error', (err) => { exited = true; spawnErr = err; });
  if (pidFile && child.pid) { try { fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 }); } catch (_) {} }

  const syncForceKill = () => { if (!exited) { try { child.kill('SIGKILL'); } catch (_) {} } removeFileSafe(pidFile); };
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
    removeFileSafe(pidFile);
  };
  process.once('exit', syncForceKill);
  process.once('SIGTERM', syncForceKill);
  process.once('SIGINT', syncForceKill);

  const pollUntilReady = async () => {
    const deadline = nowFn() + readyTimeoutMs;
    while (nowFn() < deadline) {
      if (spawnErr) throw new Error(`cloudflared spawn failed: ${spawnErr.message}`);
      if (exited) throw new Error(`cloudflared exited before TCP ${host}:${port} became ready (code=${exitCode}).`);
      if (await probeFn(host, port, 400)) return true;
      await sleepFn(pollIntervalMs);
    }
    return false;
  };

  try {
    let ready = await pollUntilReady();
    if (!ready && !exited && !spawnErr && typeof onReadyTimeout === 'function') {
      if (await onReadyTimeout({ host, port, env: childEnv })) ready = await pollUntilReady();
    }
    if (!ready) throw new Error(`Timed out after ${readyTimeoutMs}ms waiting for cloudflared on ${host}:${port}.`);
    return await fn({ tunnelSpawned: true, reusedExisting: false, pid: child.pid ?? null });
  } finally {
    await teardown();
  }
}

if (isDirectCliExecution(import.meta.url)) {
  if (process.env.PAE_WS_TUNNEL_DAEMON === '1') {
    runWsTunnelDaemonFromEnv().catch((err) => { console.error('[db-ws-tunnel:daemon] Fatal error:', redactTunnelSecrets(err?.message || String(err))); process.exit(1); });
  } else {
    runTunnelCliLauncher({ entryScriptPath: fileURLToPath(import.meta.url), argv: process.argv.slice(2), env: process.env })
      .then((res) => { process.exit(res?.exitCode ?? 1); })
      .catch((err) => { console.error('[db-tunnel-cli] Fatal error:', redactTunnelSecrets(err?.message || String(err))); process.exit(1); });
  }
}
