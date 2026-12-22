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
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTunnelTransportTier, runTunnelCliLauncher } from './db-ws-tunnel-launcher.mjs';
import { writeLeaseHandoffFile } from './db-tunnel-env-allowlist.mjs';
import { ensureCloudflaredBinary } from './db-cloudflared-binary.mjs';
import {
  BRIDGE_STATE_KEYS,
  DEFAULT_RELEASE_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  waitMs,
  resolveBridgeActionInputs,
  writeGitHubState,
  appendGitHubPath,
  resolveEffectiveCapsuleCliPath,
  resolveWakeTimeoutMs,
  runOptionalCapsuleSubprocess,
  buildBridgeLauncherEnv,
  parsePositivePid,
  defaultIsPidAlive,
  terminateProcessSafe
} from './setup-db-bridge-helpers.mjs';

function resolveLeaseHandoffPath(env, stateFile) {
  const explicit = String(env?.PAE_LEASE_RENEW_FILE || '').trim();
  if (explicit) return explicit;
  const pidFile = String(env?.PAE_TUNNEL_PID_FILE || '').trim();
  if (pidFile) return `${pidFile}.lease.json`;
  if (stateFile) return `${stateFile}.lease.json`;
  const dir = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  return path.join(dir, `pae-bridge-lease-${process.pid}-${randomBytes(4).toString('hex')}.json`);
}

function removeFileIfExists(filePath) {
  const target = String(filePath || '').trim();
  if (!target) return false;
  try {
    if (fs.existsSync(target)) { fs.rmSync(target, { force: true }); return true; }
  } catch (_) {}
  return false;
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
  const resolvedCliPath = resolveEffectiveCapsuleCliPath(capsuleCliPath, env);
  const capsuleCliPresent = fs.existsSync(resolvedCliPath);

  let wakeResult = { attempted: false, ok: true, skipped: true, reason: inputs.skipWakeup ? 'skip_wakeup' : 'not_applicable', exitCode: 0, parsed: null };
  let leaseResult = { attempted: false, ok: true, skipped: true, reason: inputs.skipWakeup ? 'not_run' : 'wake_handled', exitCode: 0, parsed: null };
  let leaseId = '';
  let leaseMachineId = inputs.machineId;
  let leaseTtlSeconds = null;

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
      if (Number.isFinite(Number(wakeResult.parsed.ttlSeconds)) && Number(wakeResult.parsed.ttlSeconds) > 0) {
        leaseTtlSeconds = Math.trunc(Number(wakeResult.parsed.ttlSeconds));
      }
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

  const baseBridgeEnv = buildBridgeLauncherEnv(env, inputs);
  const plan = resolveTunnelTransportTier({ env: baseBridgeEnv });
  const canArmDaemonRenewal = Boolean(
    !inputs.skipTunnel &&
    plan.tier === 'ws_bridge' &&
    capsuleCliPresent &&
    inputs.instaboxApiKey &&
    (leaseMachineId || inputs.machineId)
  );
  let deferredLeaseFile = '';
  let leaseRenewalCfg = null;
  if (canArmDaemonRenewal && !inputs.skipWakeup && leaseId) {
    leaseRenewalCfg = {
      enabled: true,
      leaseId,
      machineId: leaseMachineId || inputs.machineId,
      ttlSeconds: leaseTtlSeconds,
      capsuleCliPath: effectiveCliPath
    };
  } else if (canArmDaemonRenewal && inputs.skipWakeup) {
    deferredLeaseFile = resolveLeaseHandoffPath(env, stateFile);
    removeFileIfExists(deferredLeaseFile);
    leaseRenewalCfg = {
      enabled: true,
      leaseStateFile: deferredLeaseFile,
      machineId: inputs.machineId,
      capsuleCliPath: effectiveCliPath
    };
  }
  const bridgeEnv = leaseRenewalCfg ? buildBridgeLauncherEnv(env, inputs, leaseRenewalCfg) : baseBridgeEnv;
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
  const spawnedWsDaemon = Boolean(ok && launchRes?.pid && launchRes?.mode === 'ws_bridge');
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
        const acquiredTtl = Number.isFinite(Number(leaseResult.parsed.ttlSeconds)) && Number(leaseResult.parsed.ttlSeconds) > 0
          ? Math.trunc(Number(leaseResult.parsed.ttlSeconds))
          : undefined;
        if (deferredLeaseFile && spawnedWsDaemon) {
          try { writeLeaseHandoffFile(deferredLeaseFile, { active: true, leaseId, machineId: leaseMachineId, ttlSeconds: acquiredTtl }); } catch (err) {
            logger?.warn?.(`[setup-db-bridge] Could not write deferred lease handoff file: ${err?.message || String(err)}`);
          }
        }
        writeGitHubState(stateFile, {
          [BRIDGE_STATE_KEYS.leaseId]: leaseId,
          [BRIDGE_STATE_KEYS.machineId]: leaseMachineId,
          ...(deferredLeaseFile && spawnedWsDaemon ? { [BRIDGE_STATE_KEYS.leaseFile]: deferredLeaseFile } : {}),
          ...(inputs.apiBaseUrl ? { [BRIDGE_STATE_KEYS.apiBaseUrl]: inputs.apiBaseUrl } : {})
        });
        logger?.log?.(`[setup-db-bridge] Acquired per-job activity lease (machine=${leaseMachineId || 'none'}, leaseId=${leaseId}).`);
      }
    } else if (leaseResult.attempted) {
      logger?.warn?.(`[setup-db-bridge] Optional acquire-lease not active (reason=${leaseResult.reason}, http=${leaseResult.parsed?.httpStatus ?? 0}) — continuing fail-open.`);
    }
    if (deferredLeaseFile && spawnedWsDaemon && !leaseId) {
      try { writeLeaseHandoffFile(deferredLeaseFile, { active: false }); } catch (_) {}
      writeGitHubState(stateFile, { [BRIDGE_STATE_KEYS.leaseFile]: deferredLeaseFile });
    }
  } else if (!ok && deferredLeaseFile) {
    removeFileIfExists(deferredLeaseFile);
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
  const stateLeaseFile = String(env?.[`STATE_${BRIDGE_STATE_KEYS.leaseFile}`] || '').trim();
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
  if (statePidFile) pidFileRemoved = removeFileIfExists(statePidFile);
  if (stateLeaseFile) removeFileIfExists(stateLeaseFile);
  else if (statePidFile) removeFileIfExists(`${statePidFile}.lease.json`);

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
