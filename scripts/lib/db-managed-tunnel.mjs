/**
 * scripts/lib/db-managed-tunnel.mjs
 *
 * Provider-neutral managed in-process PostgreSQL tunnel orchestration:
 * - Tier 1 (`cf_access`): Rootless SHA-256 verified `cloudflared` provisioning (CI-only
 *   auto-download, zero developer-machine mutation) + zero-orphan child lifecycle.
 * - Tier 2 (`ws_bridge`): Zero-secret RFC 6455 WS bridge with 40-second 8-byte PG SSL
 *   wire-handshake readiness polling before invoking the workload callback.
 * - Optional file-existence-gated capsule `recover` subprocess (`0` AST imports into `scripts/instabox/`).
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isLoopbackHost,
  probePgWireHandshake,
  createDbWsTunnelServer,
  redactTunnelSecrets
} from './db-ws-tunnel-client.mjs';
import {
  isDirectCliExecution,
  resolveTunnelTransportTier,
  runOptionalCapsuleRecover,
  runWsTunnelDaemonFromEnv,
  runTunnelCliLauncher,
  runManagedCloudflaredChild
} from './db-ws-tunnel-launcher.mjs';

export const DEFAULT_WS_READY_TIMEOUT_MS = 40_000;
export const CLOUDFLARED_PINNED_RELEASE = Object.freeze({
  version: '2026.3.0',
  assets: Object.freeze({
    'linux:x64': Object.freeze({
      filename: 'cloudflared-linux-amd64',
      sha256: '4a9e50e6d6d798e90fcd01933151a90bf7edd99a0a55c28ad18f2e16263a5c30'
    }),
    'linux:arm64': Object.freeze({
      filename: 'cloudflared-linux-arm64',
      sha256: '0755ba4cbab59980e6148367fcf53a8f3ec85a97deefd63c2420cf7850769bee'
    })
  })
});

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 5432;
const DEFAULT_PID_FILE = '/tmp/pae-cloudflared.pid';
const DEFAULT_WS_POLL_INTERVAL_MS = 500;
const DEFAULT_WS_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls the 8-byte PostgreSQL SSL wire handshake until ready, dead, or `timeoutMs` (40s default) expires.
 */
export async function pollPgWireReadyWithDeadline(host, port, {
  timeoutMs = DEFAULT_WS_READY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_WS_POLL_INTERVAL_MS,
  probeTimeoutMs = DEFAULT_WS_PROBE_TIMEOUT_MS,
  probeFn = probePgWireHandshake,
  sleepFn = waitMs,
  nowFn = Date.now,
  isDeadFn = null
} = {}) {
  const budgetMs = Math.max(0, Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : DEFAULT_WS_READY_TIMEOUT_MS);
  const intervalMs = Math.max(0, Number.isFinite(Number(pollIntervalMs)) ? Number(pollIntervalMs) : DEFAULT_WS_POLL_INTERVAL_MS);
  const singleProbeMs = Math.max(50, Number.isFinite(Number(probeTimeoutMs)) ? Number(probeTimeoutMs) : DEFAULT_WS_PROBE_TIMEOUT_MS);
  const deadline = nowFn() + budgetMs;
  let attempts = 0;
  while (true) {
    if (isDeadFn?.()) return { ready: false, attempts, childDied: true };
    attempts += 1;
    const remBefore = deadline - nowFn();
    const effectiveTimeout = budgetMs > 0 ? Math.max(50, Math.min(singleProbeMs, Math.max(50, remBefore))) : singleProbeMs;
    if (await probeFn(host, port, effectiveTimeout)) return { ready: true, attempts, childDied: false };
    if (isDeadFn?.()) return { ready: false, attempts, childDied: true };
    const remaining = deadline - nowFn();
    if (remaining <= 0) break;
    const waitDur = Math.min(intervalMs, remaining);
    if (waitDur > 0) await sleepFn(waitDur);
    else if (attempts >= 1000) break;
  }
  return { ready: false, attempts, childDied: Boolean(isDeadFn?.()) };
}

function isCiEnvironment(env) {
  if (!env || typeof env !== 'object') return false;
  const ci = String(env.CI || '').trim().toLowerCase();
  const gha = String(env.GITHUB_ACTIONS || '').trim().toLowerCase();
  return ci === 'true' || gha === 'true';
}

function isExecutableFile(candidatePath, platform) {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform === 'win32' || process.platform === 'win32') return true;
    return (st.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

function findExecutableOnPath(binName, env, platform) {
  if (!binName || binName.includes('/') || binName.includes('\\')) return null;
  const rawPath = String(env?.PATH ?? env?.Path ?? '');
  if (!rawPath) return null;
  const dirs = rawPath.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const candidates = platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(binName)
    ? [binName, `${binName}.exe`, `${binName}.cmd`]
    : [binName];
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (isExecutableFile(full, platform)) return full;
    }
  }
  return null;
}

function sha256BufferHex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function prependDirToPathEnv(env, binDir) {
  const pathKey = Object.prototype.hasOwnProperty.call(env, 'Path') && !Object.prototype.hasOwnProperty.call(env, 'PATH') ? 'Path' : 'PATH';
  const existing = String(env[pathKey] || '');
  return { ...env, [pathKey]: existing ? `${binDir}${path.delimiter}${existing}` : binDir };
}

/**
 * Resolves or rootlessly provisions a SHA-256 verified `cloudflared` binary into a user-writable
 * directory (`${RUNNER_TEMP || os.tmpdir()}/pae-cloudflared-bin` by default).
 * Strictly gated so developer machines outside CI are NEVER mutated unless `installDir` or
 * `allowAutoDownload: true` is explicitly injected.
 */
export async function ensureCloudflaredBinary({
  env = process.env,
  binary = undefined,
  installDir = undefined,
  allowAutoDownload = false,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  downloadUrl = undefined,
  expectedSha256 = undefined,
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  logger = console
} = {}) {
  const srcEnv = env && typeof env === 'object' ? env : {};
  const rawBin = String(binary ?? srcEnv.CLOUDFLARED_BIN ?? 'cloudflared').trim() || 'cloudflared';

  if (path.isAbsolute(rawBin) || rawBin.includes('/') || rawBin.includes('\\')) {
    if (isExecutableFile(rawBin, platform)) {
      return { binaryPath: rawBin, provisioned: false, cached: false, skipped: false, source: 'explicit' };
    }
  }

  const foundOnPath = findExecutableOnPath(rawBin, srcEnv, platform);
  if (foundOnPath) {
    return { binaryPath: foundOnPath, provisioned: false, cached: false, skipped: false, source: 'path' };
  }

  const isCi = isCiEnvironment(srcEnv);
  const hasExplicitOverride = Boolean(installDir) || allowAutoDownload === true;
  if (!isCi && !hasExplicitOverride) {
    return {
      binaryPath: rawBin,
      provisioned: false,
      cached: false,
      skipped: true,
      source: 'non_ci_skip',
      reason: 'non_ci_no_mutation'
    };
  }

  const asset = CLOUDFLARED_PINNED_RELEASE.assets[`${platform}:${arch}`] || null;
  const resolvedSha = String(expectedSha256 ?? srcEnv.CLOUDFLARED_SHA256 ?? asset?.sha256 ?? '').trim().toLowerCase();
  const resolvedUrl = String(
    downloadUrl ??
    srcEnv.CLOUDFLARED_DOWNLOAD_URL ??
    (asset ? `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_PINNED_RELEASE.version}/${asset.filename}` : '')
  ).trim();

  if (!resolvedUrl || !SHA256_HEX_RE.test(resolvedSha)) {
    throw new Error(
      `Unsupported platform/arch (${platform}/${arch}) or missing pinned SHA-256 digest for rootless cloudflared provisioning.`
    );
  }

  const targetDir = installDir
    ? path.resolve(String(installDir))
    : path.join(String(srcEnv.RUNNER_TEMP || os.tmpdir()), 'pae-cloudflared-bin');
  const binFilename = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const targetPath = path.join(targetDir, binFilename);

  if (fs.existsSync(targetPath)) {
    try {
      const existingSha = sha256BufferHex(fs.readFileSync(targetPath));
      if (existingSha === resolvedSha) {
        if (platform !== 'win32') fs.chmodSync(targetPath, 0o755);
        return {
          binaryPath: targetPath,
          provisioned: false,
          cached: true,
          skipped: false,
          source: 'cache',
          sha256: existingSha,
          installDir: targetDir
        };
      }
    } catch (_) {}
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is required for rootless cloudflared binary provisioning.');
  }

  logger?.log?.(`[db-tunnel] Provisioning SHA-256 verified cloudflared into ${targetDir}...`);
  const init = { redirect: 'follow' };
  if (typeof AbortSignal?.timeout === 'function' && timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
  const res = await fetchImpl(resolvedUrl, init);
  if (!res || !res.ok) {
    throw new Error(`Failed to download cloudflared binary (HTTP ${res?.status || 0}).`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(targetDir, `.cloudflared.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);

  try {
    fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });
    const actualSha = sha256BufferHex(bytes);
    if (actualSha !== resolvedSha) {
      throw new Error(`cloudflared SHA-256 verification failed: expected ${resolvedSha}, got ${actualSha}.`);
    }
    if (platform !== 'win32') fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, targetPath);
    return {
      binaryPath: targetPath,
      provisioned: true,
      cached: false,
      skipped: false,
      source: 'downloaded',
      sha256: actualSha,
      installDir: targetDir
    };
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (_) {}
    throw err;
  }
}

async function runColdBootRecovery({ env, host, port, tier, opts, logger }) {
  const overrideFn = typeof opts.ensureReadyFn === 'function'
    ? opts.ensureReadyFn
    : (typeof opts.onColdBootRecover === 'function' ? opts.onColdBootRecover : null);
  if (overrideFn) {
    const outcome = await overrideFn({ env, host, port, tier, logger });
    return outcome !== false;
  }
  const rec = await runOptionalCapsuleRecover({
    env,
    capsuleCliPath: opts.capsuleCliPath,
    spawnRecoverFn: opts.spawnRecoverFn,
    timeoutMs: opts.recoverTimeoutMs,
    logger
  });
  return Boolean(rec.attempted && rec.ok);
}

/**
 * Provider-neutral managed in-process PostgreSQL tunnel lifecycle wrapper.
 */
export async function withManagedDbTunnel(fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('withManagedDbTunnel requires a callback function.');
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const logger = opts.logger && typeof opts.logger.log === 'function' ? opts.logger : console;
  const plan = resolveTunnelTransportTier({
    env,
    databaseUrl: opts.databaseUrl,
    appPublicUrl: opts.appPublicUrl,
    apiSecretKey: opts.apiSecretKey,
    cfAccessClientId: opts.cfAccessClientId,
    cfAccessClientSecret: opts.cfAccessClientSecret,
    dbHostname: opts.dbHostname,
    host: opts.host,
    port: opts.port
  });
  const host = plan.target.host || DEFAULT_HOST;
  const port = plan.target.port === 0 ? 0 : (plan.target.port || DEFAULT_PORT);
  const probeFn = typeof opts.probePortFn === 'function' ? opts.probePortFn : probePgWireHandshake;

  if ((plan.isLoopback || plan.tier === 'cf_access') && isLoopbackHost(host) && port > 0 && await probeFn(host, port, 400)) {
    return await fn({ tunnelSpawned: false, reusedExisting: true, pid: null });
  }
  if (plan.tier === 'direct') {
    return await fn({ tunnelSpawned: false, reusedExisting: false, pid: null });
  }
  if (plan.tier === 'unconfigured_loopback') {
    const isImplicitTestMockEnv = opts.env === undefined && env === process.env && (
      String(process.env.NODE_ENV || '').trim().toLowerCase() === 'test' ||
      String(process.env.ENVIRONMENT || '').trim().toLowerCase() === 'test'
    );
    if (isImplicitTestMockEnv) return await fn({ tunnelSpawned: false, reusedExisting: false, pid: null });
    throw new Error(redactTunnelSecrets(plan.reason));
  }

  if (plan.tier === 'ws_bridge') {
    const tunnel = await createDbWsTunnelServer({
      host,
      port,
      appPublicUrl: plan.appPublicUrl,
      apiSecretKey: plan.apiSecretKey,
      ...(opts.wsTunnelOptions && typeof opts.wsTunnelOptions === 'object' ? opts.wsTunnelOptions : {})
    });
    try {
      const readyTimeoutMs = opts.wsReadyTimeoutMs !== undefined
        ? Math.max(0, Number(opts.wsReadyTimeoutMs))
        : (opts.readyTimeoutMs !== undefined ? Math.max(0, Number(opts.readyTimeoutMs)) : DEFAULT_WS_READY_TIMEOUT_MS);
      const pollOpts = {
        timeoutMs: Number.isFinite(readyTimeoutMs) ? readyTimeoutMs : DEFAULT_WS_READY_TIMEOUT_MS,
        pollIntervalMs: opts.pollIntervalMs !== undefined ? Math.max(0, Number(opts.pollIntervalMs)) : DEFAULT_WS_POLL_INTERVAL_MS,
        probeTimeoutMs: opts.probeTimeoutMs !== undefined ? Math.max(50, Number(opts.probeTimeoutMs)) : DEFAULT_WS_PROBE_TIMEOUT_MS,
        probeFn,
        ...(typeof opts.sleepFn === 'function' ? { sleepFn: opts.sleepFn } : {}),
        ...(typeof opts.nowFn === 'function' ? { nowFn: opts.nowFn } : {})
      };
      let check = await pollPgWireReadyWithDeadline(tunnel.host, tunnel.port, pollOpts);
      if (!check.ready) {
        const shouldRepoll = await runColdBootRecovery({
          env, host: tunnel.host, port: tunnel.port, tier: 'ws_bridge', opts, logger
        });
        if (shouldRepoll) {
          const repollTimeout = opts.recoverReadyTimeoutMs !== undefined
            ? Math.max(0, Number(opts.recoverReadyTimeoutMs))
            : pollOpts.timeoutMs;
          check = await pollPgWireReadyWithDeadline(tunnel.host, tunnel.port, { ...pollOpts, timeoutMs: repollTimeout });
        }
      }
      if (!check.ready) {
        throw new Error(redactTunnelSecrets(
          `PostgreSQL SSL wire readiness timed out after ${pollOpts.timeoutMs}ms over ws_bridge on ${tunnel.host}:${tunnel.port} (attempts=${check.attempts}).`
        ));
      }
      return await fn({
        tunnelSpawned: true,
        reusedExisting: false,
        pid: null,
        transport: 'ws_bridge',
        host: tunnel.host,
        port: tunnel.port
      });
    } finally {
      await tunnel.close();
    }
  }

  // Tier 1: Cloudflare Access TCP tunnel with rootless CI-only SHA-256 verified binary provisioning
  const shouldAutoProvision =
    opts.autoProvisionBinary !== false &&
    (!opts.spawnFn || typeof opts.fetchImpl === 'function' || Boolean(opts.installDir) || typeof opts.ensureBinaryFn === 'function');
  let effectiveBinary = opts.binary || env.CLOUDFLARED_BIN || 'cloudflared';
  let effectiveEnv = env;
  if (shouldAutoProvision) {
    const ensureFn = typeof opts.ensureBinaryFn === 'function' ? opts.ensureBinaryFn : ensureCloudflaredBinary;
    const ensured = await ensureFn({
      env,
      binary: opts.binary,
      installDir: opts.installDir,
      platform: opts.platform,
      arch: opts.arch,
      fetchImpl: opts.fetchImpl,
      downloadUrl: opts.downloadUrl,
      expectedSha256: opts.expectedSha256,
      logger
    });
    if (ensured?.binaryPath) {
      effectiveBinary = ensured.binaryPath;
      if (ensured.provisioned || ensured.cached) {
        effectiveEnv = prependDirToPathEnv(env, path.dirname(ensured.binaryPath));
      }
    }
  }

  return await runManagedCloudflaredChild(fn, {
    env: effectiveEnv,
    host,
    port,
    dbHostname: plan.dbHostname,
    cfClientId: plan.cfClientId,
    cfClientSecret: plan.cfClientSecret,
    probeFn,
    ...(typeof opts.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
    ...(typeof opts.sleepFn === 'function' ? { sleepFn: opts.sleepFn } : {}),
    ...(typeof opts.nowFn === 'function' ? { nowFn: opts.nowFn } : {}),
    onReadyTimeout: () => runColdBootRecovery({ env: effectiveEnv, host, port, tier: 'cf_access', opts, logger }),
    binary: effectiveBinary,
    readyTimeoutMs: Math.max(20, Number(opts.readyTimeoutMs ?? 20_000) || 20_000),
    pollIntervalMs: Math.max(5, Number(opts.pollIntervalMs ?? 150) || 150),
    killGraceMs: Math.max(20, Number(opts.killGraceMs ?? 500) || 500),
    pidFile: opts.pidFile !== undefined ? opts.pidFile : (process.platform === 'win32' ? null : DEFAULT_PID_FILE)
  });
}

export const withManagedCloudflaredTunnel = withManagedDbTunnel;

if (isDirectCliExecution(import.meta.url)) {
  if (process.env.PAE_WS_TUNNEL_DAEMON === '1') {
    runWsTunnelDaemonFromEnv().catch((err) => {
      console.error('[db-ws-tunnel:daemon] Fatal error:', redactTunnelSecrets(err?.message || String(err)));
      process.exit(1);
    });
  } else {
    runTunnelCliLauncher({
      entryScriptPath: fileURLToPath(import.meta.url),
      argv: process.argv.slice(2),
      env: process.env,
      ensureBinaryFn: ensureCloudflaredBinary
    })
      .then((res) => { process.exit(res?.exitCode ?? 1); })
      .catch((err) => {
        console.error('[db-tunnel-cli] Fatal error:', redactTunnelSecrets(err?.message || String(err)));
        process.exit(1);
      });
  }
}
