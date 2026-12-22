/**
 * scripts/lib/setup-db-bridge-helpers.mjs
 *
 * Bare-Node input resolution, GitHub Actions state/path writers, optional capsule subprocess runner,
 * and safe daemon PID termination helpers for `scripts/lib/setup-db-bridge-action.mjs`
 * (0 third-party deps, 0 AST imports into `scripts/instabox/`).
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactTunnelSecrets } from './db-ws-tunnel-client.mjs';
import { buildCapsuleChildEnv, resolveCapsuleCliPath } from './db-ws-tunnel-launcher.mjs';

export const BRIDGE_STATE_KEYS = Object.freeze({
  daemonPid: 'PAE_BRIDGE_DAEMON_PID',
  pidFile: 'PAE_BRIDGE_PID_FILE',
  leaseId: 'PAE_BRIDGE_LEASE_ID',
  leaseFile: 'PAE_BRIDGE_LEASE_FILE',
  machineId: 'PAE_BRIDGE_MACHINE_ID',
  apiBaseUrl: 'PAE_BRIDGE_API_BASE_URL'
});

const DEFAULT_MAX_COOLDOWN_WAIT_SEC = 1_320;
const SUBPROCESS_TIMEOUT_HEADROOM_SEC = 180;
export const DEFAULT_RELEASE_TIMEOUT_MS = 30_000;
export const DEFAULT_KILL_GRACE_MS = 500;
const KILL_POLL_INTERVAL_MS = 25;
export const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readActionInput(env, hyphenName, envFallbacks = [], defaultVal = '') {
  const src = env && typeof env === 'object' ? env : {};
  const upperHyphen = `INPUT_${hyphenName.toUpperCase()}`;
  const upperUnderscore = `INPUT_${hyphenName.toUpperCase().replace(/-/g, '_')}`;
  const keys = upperHyphen === upperUnderscore ? [upperHyphen, ...envFallbacks] : [upperHyphen, upperUnderscore, ...envFallbacks];
  for (const key of keys) {
    const raw = src[key];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') return String(raw).trim();
  }
  return defaultVal;
}

function parseBoolInput(raw, fallback = false) {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!clean) return fallback;
  if (clean === 'true' || clean === '1' || clean === 'yes') return true;
  if (clean === 'false' || clean === '0' || clean === 'no') return false;
  return fallback;
}

function parseOptionalShardIndexInput(raw) {
  const clean = String(raw ?? '').trim();
  return /^\d+$/.test(clean) ? clean : '';
}

function resolveDefaultLeaseLabel(env) {
  const raw = [String(env?.GITHUB_WORKFLOW || '').trim(), String(env?.GITHUB_JOB || '').trim()].filter(Boolean).join('-') || 'setup-db-bridge';
  return raw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'setup-db-bridge';
}

/**
 * Resolves action inputs with strict GitHub Actions precedence:
 * 1. `INPUT_<UPPER-HYPHEN>` (exact GitHub runner format preserving hyphens)
 * 2. `INPUT_<UPPER_UNDERSCORE>` fallback
 * 3. Standard environment variables (`APP_PUBLIC_URL`, `API_SECRET_KEY`, `DATABASE_URL`, etc.)
 */
export function resolveBridgeActionInputs(env = process.env) {
  const src = env && typeof env === 'object' ? env : {};
  return {
    skipWakeup: parseBoolInput(readActionInput(src, 'skip-wakeup', ['SKIP_WAKEUP', 'IB_SKIP_WAKEUP'], 'false'), false),
    skipTunnel: parseBoolInput(readActionInput(src, 'skip-tunnel', ['SKIP_TUNNEL'], 'false'), false),
    appPublicUrl: readActionInput(src, 'app-public-url', ['APP_PUBLIC_URL'], ''),
    apiSecretKey: readActionInput(src, 'api-secret-key', ['API_SECRET_KEY'], ''),
    databaseUrl: readActionInput(src, 'database-url', ['DATABASE_URL'], ''),
    dbHostname: readActionInput(src, 'db-hostname', ['DB_TUNNEL_HOSTNAME', 'DB_HOSTNAME'], ''),
    cfAccessClientId: readActionInput(src, 'cf-access-client-id', ['CF_ACCESS_CLIENT_ID'], ''),
    cfAccessClientSecret: readActionInput(src, 'cf-access-client-secret', ['CF_ACCESS_CLIENT_SECRET'], ''),
    instaboxApiKey: readActionInput(src, 'instabox-api-key', ['INSTABOX_API_KEY', 'IB_API_KEY'], ''),
    machineId: readActionInput(src, 'machine-id', ['INSTABOX_MACHINE_ID', 'IB_MACHINE_ID'], ''),
    leaseLabel: readActionInput(src, 'lease-label', ['INSTABOX_LEASE_LABEL'], '') || resolveDefaultLeaseLabel(src),
    shardIndex: parseOptionalShardIndexInput(readActionInput(src, 'shard-index', ['SHARD_INDEX', 'WORKER_INDEX'], '')),
    apiBaseUrl: String(src.INSTABOX_API_BASE_URL || '').trim()
  };
}

/**
 * Appends key/value entries to the GitHub Actions `GITHUB_STATE` file safely.
 */
export function writeGitHubState(stateFilePath, entries = {}) {
  const target = String(stateFilePath || '').trim();
  if (!target || !entries || typeof entries !== 'object') return false;
  const chunks = [];
  for (const [key, rawVal] of Object.entries(entries)) {
    if (!key || rawVal === undefined || rawVal === null) continue;
    const val = String(rawVal);
    if (!val) continue;
    if (val.includes('\n') || val.includes('\r')) {
      const delim = `PAE_STATE_${randomBytes(8).toString('hex')}`;
      chunks.push(`${key}<<${delim}\n${val}\n${delim}\n`);
    } else {
      chunks.push(`${key}=${val}\n`);
    }
  }
  if (chunks.length === 0) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.appendFileSync(target, chunks.join(''), 'utf8');
  return true;
}

export function appendGitHubPath(githubPathFile, dirPath) {
  const target = String(githubPathFile || '').trim();
  const dir = String(dirPath || '').trim();
  if (!target || !dir) return false;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${dir}\n`, 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

export function resolveEffectiveCapsuleCliPath(explicitPath, env) {
  if (explicitPath) return path.resolve(String(explicitPath));
  const envOverride = String(env?.PAE_CAPSULE_CLI_PATH || '').trim();
  return envOverride ? path.resolve(envOverride) : resolveCapsuleCliPath(import.meta.url);
}

export function resolveWakeTimeoutMs(explicitMs, env) {
  if (explicitMs !== undefined && explicitMs !== null && Number.isFinite(Number(explicitMs)) && Number(explicitMs) > 0) {
    return Math.trunc(Number(explicitMs));
  }
  const rawCooldown = Number(env?.INSTABOX_MAX_COOLDOWN_WAIT_SEC);
  const cooldownSec = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? Math.trunc(rawCooldown) : DEFAULT_MAX_COOLDOWN_WAIT_SEC;
  return (cooldownSec + SUBPROCESS_TIMEOUT_HEADROOM_SEC) * 1000;
}

function parseJsonStdout(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) {}
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try { return JSON.parse(lines[i]); } catch (_) {}
    }
  }
  return null;
}

export async function runOptionalCapsuleSubprocess({
  subcommand, extraArgs = [], apiKey, machineId, apiBaseUrl = '', env = process.env,
  capsuleCliPath = undefined, spawnCapsuleFn = spawn, timeoutMs = DEFAULT_RELEASE_TIMEOUT_MS, logger = console
}) {
  if (!apiKey || !machineId) return { attempted: false, ok: true, skipped: true, reason: 'missing_credentials', exitCode: 0, parsed: null };
  const cliPath = resolveEffectiveCapsuleCliPath(capsuleCliPath, env);
  if (!fs.existsSync(cliPath)) return { attempted: false, ok: true, skipped: true, reason: 'capsule_cli_absent', exitCode: 0, parsed: null };

  const isCustomCliOverride = Boolean(capsuleCliPath || String(env?.PAE_CAPSULE_CLI_PATH || '').trim());
  const childEnv = buildCapsuleChildEnv(env, {
    subcommand, apiKey, machineId, apiBaseUrl, includeTestHarness: isCustomCliOverride
  });

  const args = [cliPath, subcommand, ...extraArgs, '--json'];
  return await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    const finish = (out) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(out); } };

    let cp;
    try {
      cp = spawnCapsuleFn(process.execPath, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      const msg = redactTunnelSecrets(err?.message || String(err));
      logger?.error?.(`[setup-db-bridge] Failed to spawn capsule ${subcommand}: ${msg}`);
      return finish({ attempted: true, ok: false, skipped: false, reason: msg, exitCode: 1, parsed: null });
    }
    if (!cp || typeof cp.once !== 'function') {
      return finish({ attempted: true, ok: false, skipped: false, reason: 'invalid_capsule_child', exitCode: 1, parsed: null });
    }

    const safeTimeout = Math.max(100, Number(timeoutMs) || DEFAULT_RELEASE_TIMEOUT_MS);
    timer = setTimeout(() => {
      try { cp.kill?.('SIGTERM'); } catch (_) {}
      logger?.error?.(`[setup-db-bridge] Capsule ${subcommand} timed out after ${safeTimeout}ms.`);
      finish({ attempted: true, ok: false, skipped: false, reason: 'timeout', exitCode: 124, parsed: null });
    }, safeTimeout);
    timer.unref?.();

    cp.stdout?.on('data', (c) => { stdoutBuf = `${stdoutBuf}${c.toString('utf8')}`.slice(-65_536); });
    cp.stderr?.on('data', (c) => { stderrBuf = `${stderrBuf}${c.toString('utf8')}`.slice(-8_192); });
    cp.once('error', (err) => {
      const msg = redactTunnelSecrets(err?.message || String(err));
      logger?.error?.(`[setup-db-bridge] Capsule ${subcommand} spawn error: ${msg}`);
      finish({ attempted: true, ok: false, skipped: false, reason: msg, exitCode: 1, parsed: null });
    });
    const onDone = (code) => {
      const exitCode = typeof code === 'number' ? code : 1;
      const parsed = parseJsonStdout(stdoutBuf);
      const ok = exitCode === 0 && (parsed === null || parsed.ok !== false);
      if (!ok) {
        const detail = redactTunnelSecrets(parsed?.error || stderrBuf.trim() || `exit_${exitCode}`);
        logger?.warn?.(`[setup-db-bridge] Capsule ${subcommand} failed (exit=${exitCode}): ${detail}`);
      }
      finish({ attempted: true, ok, skipped: false, reason: ok ? 'ok' : `exit_${exitCode}`, exitCode, parsed });
    };
    if (cp.stdout || cp.stderr) cp.once('close', onDone);
    else { cp.once('close', onDone); cp.once('exit', onDone); }
  });
}

export function buildBridgeLauncherEnv(baseEnv, inputs, leaseRenewal = null) {
  const next = {
    ...baseEnv,
    SKIP_TUNNEL: inputs.skipTunnel ? 'true' : 'false',
    DATABASE_URL: inputs.databaseUrl,
    APP_PUBLIC_URL: inputs.appPublicUrl,
    API_SECRET_KEY: inputs.apiSecretKey,
    DB_HOSTNAME: inputs.dbHostname,
    CF_ACCESS_CLIENT_ID: inputs.cfAccessClientId,
    CF_ACCESS_CLIENT_SECRET: inputs.cfAccessClientSecret,
    INSTABOX_API_KEY: inputs.instaboxApiKey,
    INSTABOX_MACHINE_ID: inputs.machineId
  };
  delete next.IB_API_KEY;
  delete next.IB_MACHINE_ID;
  delete next.PAE_LEASE_RENEW_ENABLED;
  delete next.PAE_LEASE_RENEW_FILE;
  delete next.INSTABOX_LEASE_ID;
  if (inputs.shardIndex !== '') next.SHARD_INDEX = inputs.shardIndex;
  else delete next.SHARD_INDEX;
  if (inputs.apiBaseUrl) next.INSTABOX_API_BASE_URL = inputs.apiBaseUrl;
  if (leaseRenewal && leaseRenewal.enabled) {
    next.PAE_LEASE_RENEW_ENABLED = '1';
    if (leaseRenewal.machineId) next.INSTABOX_MACHINE_ID = leaseRenewal.machineId;
    if (leaseRenewal.leaseId) next.INSTABOX_LEASE_ID = leaseRenewal.leaseId;
    if (leaseRenewal.leaseStateFile) next.PAE_LEASE_RENEW_FILE = leaseRenewal.leaseStateFile;
    if (leaseRenewal.ttlSeconds) next.INSTABOX_LEASE_TTL_SECONDS = String(leaseRenewal.ttlSeconds);
    if (leaseRenewal.capsuleCliPath) next.PAE_CAPSULE_CLI_PATH = leaseRenewal.capsuleCliPath;
  }
  return next;
}

export function parsePositivePid(raw) {
  const n = Number(String(raw ?? '').trim());
  return Number.isInteger(n) && n > 0 && n !== process.pid ? n : null;
}

export function defaultIsPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

export async function terminateProcessSafe(pid, { killFn, isAliveFn, killGraceMs, sleepFn }) {
  try { killFn(pid, 'SIGTERM'); } catch (err) { if (err?.code === 'ESRCH') return true; }
  const deadline = Date.now() + Math.max(0, killGraceMs);
  while (Date.now() < deadline && isAliveFn(pid)) await sleepFn(KILL_POLL_INTERVAL_MS);
  if (isAliveFn(pid)) { try { killFn(pid, 'SIGKILL'); } catch (_) {} }
  return true;
}
