/**
 * scripts/lib/setup-db-bridge-action.mjs
 *
 * Provider-neutral Node 24 GitHub Action runtime (`main` + `post`) for `.github/actions/setup-db-bridge`:
 * - Resolves GitHub runner uppercase inputs preserving hyphens FIRST (`INPUT_SKIP-WAKEUP`, etc.),
 *   then underscore `INPUT_*` fallback, then standard env vars.
 * - Persists daemon PID, PID file path, and optional lease metadata via `GITHUB_STATE` (`STATE_*` in `post`).
 * - Executes optional `scripts/instabox/cli.mjs` (`wake-and-lease`, `acquire-lease`, `release-lease`, `recover`)
 *   strictly as file-existence + credential-gated child subprocesses (`0` AST imports into `scripts/instabox/`).
 * - Establishes and verifies the 3-tier PostgreSQL DB bridge (Tier 1 `cloudflared`, Tier 2 WS bridge,
 *   Tier 3 direct DSN) with automatic `post` daemon termination, PID cleanup, and lease release.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactTunnelSecrets } from './db-ws-tunnel-client.mjs';
import { resolveCapsuleCliPath, resolveTunnelTransportTier, runTunnelCliLauncher } from './db-ws-tunnel-launcher.mjs';
import { ensureCloudflaredBinary } from './db-cloudflared-binary.mjs';

export const BRIDGE_STATE_KEYS = Object.freeze({
  daemonPid: 'PAE_BRIDGE_DAEMON_PID',
  pidFile: 'PAE_BRIDGE_PID_FILE',
  leaseId: 'PAE_BRIDGE_LEASE_ID',
  machineId: 'PAE_BRIDGE_MACHINE_ID',
  apiBaseUrl: 'PAE_BRIDGE_API_BASE_URL'
});

const DEFAULT_MAX_COOLDOWN_WAIT_SEC = 1_320;
const SUBPROCESS_TIMEOUT_HEADROOM_SEC = 180;
const DEFAULT_RELEASE_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 500;
const KILL_POLL_INTERVAL_MS = 25;
const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function appendGitHubPath(githubPathFile, dirPath) {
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

function resolveEffectiveCapsuleCliPath(explicitPath, env) {
  if (explicitPath) return path.resolve(String(explicitPath));
  const envOverride = String(env?.PAE_CAPSULE_CLI_PATH || '').trim();
  return envOverride ? path.resolve(envOverride) : resolveCapsuleCliPath(import.meta.url);
}

/**
 * Checks on-disk presence of the optional InstaBox capsule CLI without any AST import.
 */
export function hasOptionalCapsuleCli({ capsuleCliPath = undefined, env = process.env } = {}) {
  return fs.existsSync(resolveEffectiveCapsuleCliPath(capsuleCliPath, env));
}

function resolveWakeTimeoutMs(explicitMs, env) {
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

async function runOptionalCapsuleSubprocess({
  subcommand, extraArgs = [], apiKey, machineId, apiBaseUrl = '', env = process.env,
  capsuleCliPath = undefined, spawnCapsuleFn = spawn, timeoutMs = DEFAULT_RELEASE_TIMEOUT_MS, logger = console
}) {
  if (!apiKey || !machineId) return { attempted: false, ok: true, skipped: true, reason: 'missing_credentials', exitCode: 0, parsed: null };
  const cliPath = resolveEffectiveCapsuleCliPath(capsuleCliPath, env);
  if (!fs.existsSync(cliPath)) return { attempted: false, ok: true, skipped: true, reason: 'capsule_cli_absent', exitCode: 0, parsed: null };

  const childEnv = { ...env, INSTABOX_API_KEY: apiKey, INSTABOX_MACHINE_ID: machineId };
  if (apiBaseUrl) childEnv.INSTABOX_API_BASE_URL = apiBaseUrl;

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

function buildBridgeLauncherEnv(baseEnv, inputs) {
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
  if (inputs.shardIndex !== '') next.SHARD_INDEX = inputs.shardIndex;
  else delete next.SHARD_INDEX;
  if (inputs.apiBaseUrl) next.INSTABOX_API_BASE_URL = inputs.apiBaseUrl;
  return next;
}

/**
 * Node 24 Action `main` entrypoint:
 * 1. When `skip-wakeup` is `false`, runs optional file-existence + credential-gated
 *    `node scripts/instabox/cli.mjs wake-and-lease --json` and persists `leaseId` to `GITHUB_STATE`.
 * 2. Establishes/verifies the 3-tier PostgreSQL DB bridge (Tier 1 `cloudflared`, Tier 2 WS bridge,
 *    Tier 3 direct DSN; respects `skip-tunnel`) and persists daemon PID + PID file path to `GITHUB_STATE`.
 * 3. On `skip-wakeup: true` worker shards, verifies PG wire readiness FIRST (invoking leader-staggered
 *    capsule `recover --shard-index` ONLY if initial bridge readiness fails), and ONLY AFTER the tunnel
 *    handshake succeeds invokes optional fail-open `acquire-lease --json`, persisting `leaseId` strictly
 *    when `active === true` and `leaseId` is non-empty.
 */
export async function runSetupDbBridgeMain({
  env = process.env, capsuleCliPath = undefined, spawnCapsuleFn = spawn,
  ensureBinaryFn = ensureCloudflaredBinary, launchTunnelFn = runTunnelCliLauncher,
  probeFn = undefined, spawnFn = undefined, spawnRecoverFn = undefined, sleepFn = undefined,
  wakeTimeoutMs = undefined, recoverTimeoutMs = undefined, acquireTimeoutMs = DEFAULT_RELEASE_TIMEOUT_MS, logger = console
} = {}) {
  const inputs = resolveBridgeActionInputs(env);
  const stateFile = String(env?.GITHUB_STATE || '').trim();
  const hasOverride = Boolean(capsuleCliPath || String(env?.PAE_CAPSULE_CLI_PATH || '').trim());
  const effectiveCliPath = hasOverride ? resolveEffectiveCapsuleCliPath(capsuleCliPath, env) : undefined;

  let wakeResult = { attempted: false, ok: true, skipped: true, reason: inputs.skipWakeup ? 'skip_wakeup' : 'not_applicable', exitCode: 0, parsed: null };
  let leaseResult = { attempted: false, ok: true, skipped: true, reason: inputs.skipWakeup ? 'not_run' : 'wake_handled', exitCode: 0, parsed: null };
  let leaseId = '';
  let leaseMachineId = inputs.machineId;

  if (!inputs.skipWakeup) {
    wakeResult = await runOptionalCapsuleSubprocess({
      subcommand: 'wake-and-lease',
      extraArgs: inputs.leaseLabel ? [`--label=${inputs.leaseLabel}`] : [],
      apiKey: inputs.instaboxApiKey,
      machineId: inputs.machineId,
      apiBaseUrl: inputs.apiBaseUrl,
      env,
      capsuleCliPath: effectiveCliPath,
      spawnCapsuleFn,
      timeoutMs: resolveWakeTimeoutMs(wakeTimeoutMs, env),
      logger
    });
    if (!wakeResult.ok) {
      return { ok: false, exitCode: wakeResult.exitCode || 1, stage: 'wake_and_lease', mode: 'wake_failed', inputs, wakeResult, leaseResult, leaseId: null, pid: null, pidFile: null };
    }
    if (wakeResult.attempted && wakeResult.parsed) {
      leaseId = String(wakeResult.parsed.leaseId || '').trim();
      leaseMachineId = String(wakeResult.parsed.machineId || inputs.machineId).trim();
      if (leaseId) {
        writeGitHubState(stateFile, {
          [BRIDGE_STATE_KEYS.leaseId]: leaseId,
          [BRIDGE_STATE_KEYS.machineId]: leaseMachineId,
          ...(inputs.apiBaseUrl ? { [BRIDGE_STATE_KEYS.apiBaseUrl]: inputs.apiBaseUrl } : {})
        });
      }
      logger?.log?.(`[setup-db-bridge] Capsule wake-and-lease ready (machine=${leaseMachineId || 'none'}, state=${wakeResult.parsed.state || 'unknown'}${leaseId ? `, leaseId=${leaseId}` : ''}).`);
    } else if (wakeResult.skipped) {
      logger?.log?.(`[setup-db-bridge] Optional wake-and-lease skipped (${wakeResult.reason}) — continuing in provider-neutral mode.`);
    }
  } else {
    logger?.log?.('[setup-db-bridge] skip-wakeup=true — launching and verifying DB bridge first before optional per-job lease.');
  }

  const bridgeEnv = buildBridgeLauncherEnv(env, inputs);
  const plan = resolveTunnelTransportTier({ env: bridgeEnv });
  const wrappedEnsureBinary = async (binOpts) => {
    const res = await ensureBinaryFn(binOpts);
    if (res?.binaryPath && (res.provisioned || res.cached) && env?.GITHUB_PATH) {
      appendGitHubPath(env.GITHUB_PATH, path.dirname(res.binaryPath));
    }
    return res;
  };

  if (inputs.skipTunnel) {
    if (plan.tier === 'cf_access') await wrappedEnsureBinary({ env: bridgeEnv, binary: bridgeEnv.CLOUDFLARED_BIN, logger });
    logger?.log?.('[setup-db-bridge] skip-tunnel=true — skipping persistent background bridge daemon.');
    return { ok: true, exitCode: 0, stage: 'complete', mode: 'skipped', tier: plan.tier, inputs, wakeResult, leaseResult, leaseId: leaseId || null, pid: null, pidFile: null };
  }

  const launcherEntryScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'db-ws-tunnel-launcher.mjs');
  const launchRes = await launchTunnelFn({
    entryScriptPath: launcherEntryScript,
    argv: [],
    env: bridgeEnv,
    ensureBinaryFn: wrappedEnsureBinary,
    ...(effectiveCliPath ? { capsuleCliPath: effectiveCliPath } : {}),
    ...(typeof probeFn === 'function' ? { probeFn } : {}),
    ...(typeof spawnFn === 'function' ? { spawnFn } : {}),
    ...(typeof spawnRecoverFn === 'function' ? { spawnRecoverFn } : {}),
    ...(typeof sleepFn === 'function' ? { sleepFn } : {}),
    ...(recoverTimeoutMs !== undefined ? { recoverTimeoutMs } : {}),
    logger
  });

  if (launchRes?.exitCode === 0 && (launchRes.pid || launchRes.pidFile)) {
    writeGitHubState(stateFile, {
      ...(launchRes.pid ? { [BRIDGE_STATE_KEYS.daemonPid]: String(launchRes.pid) } : {}),
      ...(launchRes.pidFile ? { [BRIDGE_STATE_KEYS.pidFile]: String(launchRes.pidFile) } : {})
    });
  }

  const ok = launchRes?.exitCode === 0;
  if (ok && inputs.skipWakeup) {
    leaseResult = await runOptionalCapsuleSubprocess({
      subcommand: 'acquire-lease',
      extraArgs: inputs.leaseLabel ? [`--label=${inputs.leaseLabel}`] : [],
      apiKey: inputs.instaboxApiKey,
      machineId: inputs.machineId,
      apiBaseUrl: inputs.apiBaseUrl,
      env,
      capsuleCliPath: effectiveCliPath,
      spawnCapsuleFn,
      timeoutMs: acquireTimeoutMs,
      logger
    });
    if (leaseResult.attempted && leaseResult.ok && leaseResult.parsed && leaseResult.parsed.active === true) {
      const acquiredId = typeof leaseResult.parsed.leaseId === 'string' ? leaseResult.parsed.leaseId.trim() : '';
      if (acquiredId) {
        leaseId = acquiredId;
        leaseMachineId = String(leaseResult.parsed.machineId || inputs.machineId).trim();
        writeGitHubState(stateFile, {
          [BRIDGE_STATE_KEYS.leaseId]: leaseId,
          [BRIDGE_STATE_KEYS.machineId]: leaseMachineId,
          ...(inputs.apiBaseUrl ? { [BRIDGE_STATE_KEYS.apiBaseUrl]: inputs.apiBaseUrl } : {})
        });
        logger?.log?.(`[setup-db-bridge] Acquired per-job activity lease (machine=${leaseMachineId || 'none'}, leaseId=${leaseId}).`);
      }
    } else if (leaseResult.attempted) {
      logger?.warn?.(`[setup-db-bridge] Optional acquire-lease not active (reason=${leaseResult.reason}, http=${leaseResult.parsed?.httpStatus ?? 0}) — continuing fail-open.`);
    }
  }

  return {
    ok,
    exitCode: ok ? 0 : (launchRes?.exitCode || 1),
    stage: ok ? 'complete' : 'tunnel_launch',
    mode: launchRes?.mode || (ok ? plan.tier : 'failed'),
    tier: plan.tier,
    inputs,
    wakeResult,
    leaseResult,
    leaseId: leaseId || null,
    pid: launchRes?.pid ?? null,
    pidFile: launchRes?.pidFile ?? null,
    host: launchRes?.host ?? plan.target.host,
    port: launchRes?.port ?? plan.target.port
  };
}

function parsePositivePid(raw) {
  const n = Number(String(raw ?? '').trim());
  return Number.isInteger(n) && n > 0 && n !== process.pid ? n : null;
}

function defaultIsPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

async function terminateProcessSafe(pid, { killFn, isAliveFn, killGraceMs, sleepFn }) {
  try { killFn(pid, 'SIGTERM'); } catch (err) { if (err?.code === 'ESRCH') return true; }
  const deadline = Date.now() + Math.max(0, killGraceMs);
  while (Date.now() < deadline && isAliveFn(pid)) await sleepFn(KILL_POLL_INTERVAL_MS);
  if (isAliveFn(pid)) { try { killFn(pid, 'SIGKILL'); } catch (_) {} }
  return true;
}

/**
 * Node 24 Action `post` (`post-if: always()`) entrypoint:
 * Safely terminates recorded background tunnel daemon PID, removes PID file, and executes
 * optional file-existence + credential-gated `release-lease --lease-id=... --json`.
 */
export async function runSetupDbBridgePost({
  env = process.env, capsuleCliPath = undefined, spawnCapsuleFn = spawn,
  killFn = (pid, sig) => process.kill(pid, sig), isAliveFn = defaultIsPidAlive,
  killGraceMs = DEFAULT_KILL_GRACE_MS, sleepFn = waitMs, releaseTimeoutMs = DEFAULT_RELEASE_TIMEOUT_MS, logger = console
} = {}) {
  const inputs = resolveBridgeActionInputs(env);
  const statePid = parsePositivePid(env?.[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
  const statePidFile = String(env?.[`STATE_${BRIDGE_STATE_KEYS.pidFile}`] || '').trim();
  const stateLeaseId = String(env?.[`STATE_${BRIDGE_STATE_KEYS.leaseId}`] || '').trim();
  const stateMachineId = String(env?.[`STATE_${BRIDGE_STATE_KEYS.machineId}`] || '').trim() || inputs.machineId;
  const stateApiBaseUrl = String(env?.[`STATE_${BRIDGE_STATE_KEYS.apiBaseUrl}`] || '').trim() || inputs.apiBaseUrl;

  const pidsToKill = new Set();
  if (statePid) pidsToKill.add(statePid);
  if (statePidFile) {
    try {
      if (fs.existsSync(statePidFile)) {
        const filePid = parsePositivePid(fs.readFileSync(statePidFile, 'utf8'));
        if (filePid) pidsToKill.add(filePid);
      }
    } catch (_) {}
  }

  const terminatedPids = [];
  for (const pid of pidsToKill) {
    await terminateProcessSafe(pid, { killFn, isAliveFn, killGraceMs, sleepFn });
    terminatedPids.push(pid);
    logger?.log?.(`[setup-db-bridge:post] Terminated background DB bridge daemon (pid=${pid}).`);
  }

  let pidFileRemoved = false;
  if (statePidFile) {
    try {
      if (fs.existsSync(statePidFile)) { fs.rmSync(statePidFile, { force: true }); pidFileRemoved = true; }
    } catch (_) {}
  }

  let leaseAttempted = false;
  let leaseReleased = false;
  let leaseSkippedReason = null;

  if (!stateLeaseId) {
    leaseSkippedReason = 'no_lease_id';
  } else {
    const hasOverride = Boolean(capsuleCliPath || String(env?.PAE_CAPSULE_CLI_PATH || '').trim());
    const effectiveCliPath = hasOverride ? resolveEffectiveCapsuleCliPath(capsuleCliPath, env) : undefined;
    const relRes = await runOptionalCapsuleSubprocess({
      subcommand: 'release-lease',
      extraArgs: [`--lease-id=${stateLeaseId}`],
      apiKey: inputs.instaboxApiKey,
      machineId: stateMachineId,
      apiBaseUrl: stateApiBaseUrl,
      env,
      capsuleCliPath: effectiveCliPath,
      spawnCapsuleFn,
      timeoutMs: releaseTimeoutMs,
      logger
    });
    leaseAttempted = relRes.attempted;
    leaseReleased = Boolean(relRes.attempted && relRes.ok);
    if (relRes.skipped) leaseSkippedReason = relRes.reason;
    if (leaseReleased) logger?.log?.(`[setup-db-bridge:post] Released job activity lease (leaseId=${stateLeaseId}).`);
  }

  return { ok: true, exitCode: 0, terminatedPids, pidFileRemoved, leaseId: stateLeaseId || null, leaseAttempted, leaseReleased, leaseSkippedReason };
}
