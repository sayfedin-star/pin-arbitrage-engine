/**
 * tests/helpers/setup-db-bridge-e2e-tests.mjs
 *
 * Direct behavioral + real child-subprocess E2E tests for the provider-neutral Node 24
 * `.github/actions/setup-db-bridge/{main,post}.mjs` action and `scripts/lib/setup-db-bridge-action.mjs`.
 * Covers all 3 transport tiers (Tier 1 `cloudflared`, Tier 2 WS bridge, Tier 3 direct DSN),
 * hyphenated `INPUT_*` resolution, `GITHUB_STATE` -> `STATE_*` handoff, daemon termination,
 * PID cleanup, `skip-wakeup` fast path, and BOTH capsule-present and capsule-absent modes.
 * Passes 100% even when `scripts/instabox/` is deleted from disk (0 `node:fs` imports).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';

import { probePgWireHandshake } from '../../scripts/lib/db-ws-tunnel-client.mjs';
import {
  runSetupDbBridgeMain,
  runSetupDbBridgePost
} from '../../scripts/lib/setup-db-bridge-action.mjs';

const BRIDGE_STATE_KEYS = Object.freeze({
  daemonPid: 'PAE_BRIDGE_DAEMON_PID',
  pidFile: 'PAE_BRIDGE_PID_FILE',
  leaseId: 'PAE_BRIDGE_LEASE_ID',
  machineId: 'PAE_BRIDGE_MACHINE_ID',
  apiBaseUrl: 'PAE_BRIDGE_API_BASE_URL'
});
import {
  TEST_API_KEY,
  makeTestApp,
  readTempFileText,
  withTempSyntheticRepo
} from './mock-harness.mjs';
import {
  getEphemeralClosedPort,
  startMockPgWireServer
} from './ws-db-bridge-test-helpers.mjs';

const silentLogger = { log() {}, warn() {}, error() {} };
export const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

export async function waitForPidExit(pid, attempts = 25, delayMs = 40) {
  for (let i = 0; i < attempts && isPidAlive(pid); i++) await new Promise((r) => setTimeout(r, delayMs));
  return !isPidAlive(pid);
}

export function parseGitHubStateToEnv(rawText) {
  const out = {};
  const lines = String(rawText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const heredoc = /^([A-Za-z0-9_]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const [, key, delim] = heredoc;
      const body = [];
      for (i += 1; i < lines.length && lines[i] !== delim; i++) body.push(lines[i]);
      out[`STATE_${key}`] = body.join('\n');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) out[`STATE_${line.slice(0, eq)}`] = line.slice(eq + 1);
  }
  return out;
}

export function runNodeScript(scriptPath, extraEnv, extraArgs = []) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const cp = spawn(process.execPath, [scriptPath, ...extraArgs], {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cp.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

export function startGatedTcpProxy(targetPort, isOpenFn) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((down) => {
      down.on('error', () => { try { down.destroy(); } catch (_) {} });
      if (!isOpenFn()) {
        down.once('data', () => {
          down.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        });
        return;
      }
      const up = net.connect({ host: '127.0.0.1', port: targetPort });
      down.pipe(up);
      up.pipe(down);
      down.on('error', () => up.destroy());
      up.on('error', () => down.destroy());
    });
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => {
      srv.off('error', reject);
      resolve({
        port: srv.address().port,
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

function makeFakeCapsuleCliSource() {
  return [
    'import fs from "node:fs";',
    'const sub = process.argv[2] || "";',
    'const args = process.argv.slice(3);',
    'const logFile = process.env.TEST_CAPSULE_LOG;',
    'const openFlag = process.env.TEST_BRIDGE_OPEN_FILE;',
    'const leaseArg = args.find((a) => a.startsWith("--lease-id=")) || "";',
    'const labelArg = args.find((a) => a.startsWith("--label=")) || "";',
    'const shardArg = args.find((a) => a.startsWith("--shard-index=")) || "";',
    'const pidFile = process.env.PAE_TUNNEL_PID_FILE || "";',
    'const rec = {',
    '  sub,',
    '  leaseId: leaseArg ? leaseArg.slice("--lease-id=".length) : null,',
    '  label: labelArg ? labelArg.slice("--label=".length) : null,',
    '  shardIndex: shardArg ? shardArg.slice("--shard-index=".length) : null,',
    '  pidFileExists: Boolean(pidFile && fs.existsSync(pidFile)),',
    '  apiKey: process.env.INSTABOX_API_KEY || "",',
    '  machineId: process.env.INSTABOX_MACHINE_ID || "",',
    '  apiBaseUrl: process.env.INSTABOX_API_BASE_URL || ""',
    '};',
    'if (logFile) fs.appendFileSync(logFile, JSON.stringify(rec) + "\\n", "utf8");',
    'if (sub === "wake-and-lease") {',
    '  process.stdout.write(JSON.stringify({ ok: true, subcommand: "wake-and-lease", machineId: rec.machineId, state: "running", leaseId: "pae-fake-lease-42" }) + "\\n");',
    '  process.exit(0);',
    '}',
    'if (sub === "acquire-lease") {',
    '  process.stdout.write(JSON.stringify({ ok: true, subcommand: "acquire-lease", active: true, skipped: false, machineId: rec.machineId, state: null, leaseId: "pae-fake-worker-lease-7", ttlSeconds: 3600, httpStatus: 200, leaseAcquired: true, leaseError: null }) + "\\n");',
    '  process.exit(0);',
    '}',
    'if (sub === "release-lease") {',
    '  process.stdout.write(JSON.stringify({ ok: true, subcommand: "release-lease", released: true, leaseId: rec.leaseId }) + "\\n");',
    '  process.exit(0);',
    '}',
    'if (sub === "recover") {',
    '  if (openFlag) fs.writeFileSync(openFlag, "open", "utf8");',
    '  process.stdout.write(JSON.stringify({ ok: true, subcommand: "recover", machineId: rec.machineId, state: "running", pgReady: true }) + "\\n");',
    '  process.exit(0);',
    '}',
    'process.exit(2);'
  ].join('\n');
}

export async function runSetupDbBridgeBehavioralTests() {
  // 1. Runner uppercase hyphenated INPUT_* precedence -> underscore INPUT_* -> standard env via runSetupDbBridgeMain
  const hyphenMain = await runSetupDbBridgeMain({
    env: {
      'INPUT_SKIP-WAKEUP': 'true',
      INPUT_SKIP_WAKEUP: 'false',
      SKIP_WAKEUP: 'false',
      'INPUT_SKIP-TUNNEL': 'true',
      INPUT_SKIP_TUNNEL: 'false',
      'INPUT_APP-PUBLIC-URL': 'https://hyphen.example.test',
      INPUT_APP_PUBLIC_URL: 'https://underscore.example.test',
      APP_PUBLIC_URL: 'https://env.example.test',
      'INPUT_API-SECRET-KEY': 'sec-hyphen',
      INPUT_API_SECRET_KEY: 'sec-underscore',
      'INPUT_DB-HOSTNAME': 'db-hyphen.example.test',
      INPUT_DB_HOSTNAME: 'db-underscore.example.test',
      DB_TUNNEL_HOSTNAME: 'db-tunnel-env.example.test',
      'INPUT_CF-ACCESS-CLIENT-ID': 'cf-id-hyphen',
      'INPUT_CF-ACCESS-CLIENT-SECRET': 'cf-sec-hyphen',
      'INPUT_INSTABOX-API-KEY': 'ibk-hyphen',
      'INPUT_MACHINE-ID': 'm-hyphen',
      'INPUT_LEASE-LABEL': 'stage0-hyphen',
      'INPUT_SHARD-INDEX': '0',
      INPUT_SHARD_INDEX: '5',
      SHARD_INDEX: '9',
      DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5432/db'
    },
    ensureBinaryFn: async () => ({}),
    logger: silentLogger
  });
  assert.deepEqual(hyphenMain.inputs, {
    skipWakeup: true,
    skipTunnel: true,
    appPublicUrl: 'https://hyphen.example.test',
    apiSecretKey: 'sec-hyphen',
    databaseUrl: 'postgresql://pg:pw@127.0.0.1:5432/db',
    dbHostname: 'db-hyphen.example.test',
    cfAccessClientId: 'cf-id-hyphen',
    cfAccessClientSecret: 'cf-sec-hyphen',
    instaboxApiKey: 'ibk-hyphen',
    machineId: 'm-hyphen',
    leaseLabel: 'stage0-hyphen',
    shardIndex: '0',
    apiBaseUrl: ''
  });

  const underscoreFallback = (await runSetupDbBridgeMain({
    env: {
      'INPUT_DB-HOSTNAME': '',
      INPUT_DB_HOSTNAME: 'db-under.example.test',
      DB_TUNNEL_HOSTNAME: 'db-env.example.test',
      'INPUT_SKIP-TUNNEL': 'true',
      INPUT_SKIP_WAKEUP: 'true',
      'INPUT_SHARD-INDEX': '',
      INPUT_SHARD_INDEX: '7',
      INPUT_APP_PUBLIC_URL: 'https://under.example.test'
    },
    ensureBinaryFn: async () => ({}),
    logger: silentLogger
  })).inputs;
  assert.deepEqual([underscoreFallback.dbHostname, underscoreFallback.skipWakeup, underscoreFallback.appPublicUrl, underscoreFallback.shardIndex], [
    'db-under.example.test', true, 'https://under.example.test', '7'
  ]);

  const envFallback = (await runSetupDbBridgeMain({
    env: {
      'INPUT_SKIP-TUNNEL': 'true',
      'INPUT_SKIP-WAKEUP': 'true',
      DB_TUNNEL_HOSTNAME: 'db-tun-env.example.test',
      APP_PUBLIC_URL: 'https://env-only.example.test',
      API_SECRET_KEY: 'env-key',
      CF_ACCESS_CLIENT_ID: 'env-cf-id',
      CF_ACCESS_CLIENT_SECRET: 'env-cf-sec',
      INSTABOX_API_KEY: 'env-ib-key',
      INSTABOX_MACHINE_ID: 'm-env-only',
      SHARD_INDEX: '12',
      GITHUB_WORKFLOW: 'Daily Pulse',
      GITHUB_JOB: 'dispatch'
    },
    ensureBinaryFn: async () => ({}),
    logger: silentLogger
  })).inputs;
  assert.deepEqual(
    [envFallback.dbHostname, envFallback.appPublicUrl, envFallback.apiSecretKey, envFallback.cfAccessClientId, envFallback.instaboxApiKey, envFallback.machineId, envFallback.leaseLabel, envFallback.shardIndex],
    ['db-tun-env.example.test', 'https://env-only.example.test', 'env-key', 'env-cf-id', 'env-ib-key', 'm-env-only', 'Daily-Pulse-dispatch', '12']
  );

  // 2. Direct Tier 1 (cloudflared via ensureCloudflaredBinary + GITHUB_PATH) & post cleanup (already-exited PID safe)
  await withTempSyntheticRepo('pae-bridge-tier1-', {}, async (tmpDir) => {
    const ghPathFile = path.join(tmpDir, 'github.path');
    const pidFile = path.join(tmpDir, 't1.pid');
    const logFile = path.join(tmpDir, 't1.log');
    const sampleBin = Buffer.from('#!/bin/sh\necho cf-ok\n', 'utf8');
    const sampleSha = sha256Hex(sampleBin);

    const t1StateFile = path.join(tmpDir, 'tier1.state');
    let spawnedCmd = '';
    let spawnedArgs = null;
    let spawnedEnv = null;
    const fakeCf = Object.assign(new EventEmitter(), { pid: 81234, unref() {} });
    let probes = 0;

    const t1Res = await runSetupDbBridgeMain({
      env: {
        CI: 'true',
        RUNNER_TEMP: tmpDir,
        PATH: path.join(tmpDir, 'empty-path'),
        GITHUB_STATE: t1StateFile,
        GITHUB_PATH: ghPathFile,
        RUNNER_TRACKING_ID: 'track-strip-raw',
        GITHUB_RUNNER_TRACKING_ID: 'track-strip-gh',
        'INPUT_SKIP-WAKEUP': 'true',
        'INPUT_CF-ACCESS-CLIENT-ID': 'cf_t1_id',
        'INPUT_CF-ACCESS-CLIENT-SECRET': 'cf_t1_secret_never_leak',
        'INPUT_DB-HOSTNAME': 'db-t1.example.test',
        DATABASE_URL: 'postgresql://pg:t1_pw@127.0.0.1:5439/pin_arbitrage',
        PAE_TUNNEL_PID_FILE: pidFile,
        PAE_TUNNEL_LOG_FILE: logFile,
        PAE_TUNNEL_PROBE_ATTEMPTS: '3',
        PAE_TUNNEL_PROBE_DELAY_MS: '0',
        CLOUDFLARED_SHA256: sampleSha
      },
      ensureBinaryFn: (opts) => ({
        binaryPath: path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared'),
        provisioned: true,
        cached: false,
        skipped: false,
        source: 'downloaded',
        sha256: opts.env.CLOUDFLARED_SHA256
      }),
      probeFn: async () => { probes += 1; return probes >= 2; },
      spawnFn: (cmd, args, opts) => {
        spawnedCmd = cmd;
        spawnedArgs = args;
        spawnedEnv = opts.env;
        return fakeCf;
      },
      sleepFn: async () => {},
      logger: silentLogger
    });

    assert.deepEqual([t1Res.ok, t1Res.exitCode, t1Res.mode, t1Res.pid], [true, 0, 'cf_access', 81234]);
    assert.equal(spawnedCmd, path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared'));
    assert.deepEqual(spawnedArgs, ['access', 'tcp', '--hostname', 'db-t1.example.test', '--url', '127.0.0.1:5439']);
    assert.equal(spawnedEnv.TUNNEL_SERVICE_TOKEN_ID, 'cf_t1_id');
    assert.equal(spawnedEnv.TUNNEL_SERVICE_TOKEN_SECRET, 'cf_t1_secret_never_leak');
    assert.equal('RUNNER_TRACKING_ID' in spawnedEnv, false);
    assert.equal('GITHUB_RUNNER_TRACKING_ID' in spawnedEnv, false);
    assert.ok((await readTempFileText(ghPathFile)).includes(path.join(tmpDir, 'pae-cloudflared-bin')));

    const t1StateText = await readTempFileText(t1StateFile);
    assert.equal(t1StateText.includes('cf_t1_secret_never_leak') || t1StateText.includes('t1_pw'), false, 'GITHUB_STATE must never store secrets');
    const t1StateEnv = parseGitHubStateToEnv(t1StateText);
    assert.equal(t1StateEnv[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`], '81234');
    assert.equal(t1StateEnv[`STATE_${BRIDGE_STATE_KEYS.pidFile}`], pidFile);

    // Post cleanup kills PID safely (even if ESRCH / already exited) and removes PID file
    const signals = [];
    const postRes = await runSetupDbBridgePost({
      env: t1StateEnv,
      killFn: (pid, sig) => {
        signals.push([pid, sig]);
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      },
      isAliveFn: () => false,
      logger: silentLogger
    });
    assert.deepEqual([postRes.ok, postRes.exitCode, postRes.pidFileRemoved, postRes.terminatedPids], [true, 0, true, [81234]]);
    assert.deepEqual(signals, [[81234, 'SIGTERM']]);
    await assert.rejects(() => readTempFileText(pidFile), 'post cleanup must remove PID file');
  });
}

export async function runSetupDbBridgeSubprocessE2eTests() {
  const mainScript = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'main.mjs');
  const postScript = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'post.mjs');
  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  const livePids = new Set();
  let gatedProxy = null;

  await withTempSyntheticRepo('pae-bridge-subproc-', {
    'fake-capsule/cli.mjs': makeFakeCapsuleCliSource()
  }, async (tmpDir) => {
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appUrl = `http://127.0.0.1:${app.server.address().port}`;
      const fakeCapsulePath = path.join(tmpDir, 'fake-capsule', 'cli.mjs');
      const absentCapsulePath = path.join(tmpDir, 'deleted-instabox', 'cli.mjs');
      const baseWsEnv = { 'INPUT_API-SECRET-KEY': TEST_API_KEY, CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' };
      const readCapEvents = async (f) => (await readTempFileText(f)).trim().split(/\r?\n/).map((l) => JSON.parse(l));

      // Case A: Stage 0 (`INPUT_SKIP-WAKEUP=false`) WITH capsule CLI -> wake-and-lease -> GITHUB_STATE -> WS daemon -> post.mjs kills daemon, cleans PID & calls release-lease!
      const [portA, stateA, pidA, capLogA] = [await getEphemeralClosedPort(), path.join(tmpDir, 'case-a.state'), path.join(tmpDir, 'case-a.pid'), path.join(tmpDir, 'case-a-capsule.jsonl')];
      const mainA = await runNodeScript(mainScript, {
        ...baseWsEnv, GITHUB_STATE: stateA, PAE_CAPSULE_CLI_PATH: fakeCapsulePath, TEST_CAPSULE_LOG: capLogA,
        'INPUT_SKIP-WAKEUP': 'false', 'INPUT_SKIP-TUNNEL': 'false', 'INPUT_APP-PUBLIC-URL': appUrl,
        'INPUT_INSTABOX-API-KEY': 'ibk_case_a_secret', 'INPUT_MACHINE-ID': 'm_case_a', 'INPUT_LEASE-LABEL': 'stage0-e2e',
        DATABASE_URL: `postgresql://pg:case_a_pw@127.0.0.1:${portA}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: pidA, PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'case-a.log'),
        PAE_TUNNEL_PROBE_ATTEMPTS: '40', PAE_TUNNEL_PROBE_DELAY_MS: '100'
      });
      assert.equal(mainA.code, 0, `Case A main.mjs failed:\n${mainA.stdout}\n${mainA.stderr}`);
      const stateTextA = await readTempFileText(stateA);
      assert.equal(stateTextA.includes('ibk_case_a_secret') || stateTextA.includes(TEST_API_KEY) || stateTextA.includes('case_a_pw'), false, 'GITHUB_STATE must contain 0 secrets');
      const stateEnvA = parseGitHubStateToEnv(stateTextA);
      const daemonPidA = Number(stateEnvA[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
      livePids.add(daemonPidA);
      assert.ok(Number.isInteger(daemonPidA) && daemonPidA > 0 && isPidAlive(daemonPidA), 'Case A daemon must stay alive');
      assert.equal(stateEnvA[`STATE_${BRIDGE_STATE_KEYS.leaseId}`], 'pae-fake-lease-42');
      assert.equal(await probePgWireHandshake('127.0.0.1', portA, 2_000), true, 'Case A WS tunnel must answer PG SSL probe');

      const postA = await runNodeScript(postScript, {
        ...stateEnvA, PAE_CAPSULE_CLI_PATH: fakeCapsulePath, TEST_CAPSULE_LOG: capLogA,
        'INPUT_INSTABOX-API-KEY': 'ibk_case_a_secret', 'INPUT_MACHINE-ID': 'm_case_a'
      });
      assert.equal(postA.code, 0, `Case A post.mjs failed:\n${postA.stdout}\n${postA.stderr}`);
      assert.equal(await waitForPidExit(daemonPidA), true, 'post.mjs must terminate detached daemon');
      livePids.delete(daemonPidA);
      await assert.rejects(() => readTempFileText(pidA), 'post.mjs must remove PID file');
      assert.deepEqual((await readCapEvents(capLogA)).map((e) => [e.sub, e.leaseId, e.label]), [
        ['wake-and-lease', null, 'stage0-e2e'], ['release-lease', 'pae-fake-lease-42', null]
      ]);

      // Case B1: Worker shard (`INPUT_SKIP-WAKEUP=true`) tunnel-first -> post-tunnel `acquire-lease` -> `post.mjs` `release-lease`
      const [portB1, stateB1, pidB1, capLogB1] = [await getEphemeralClosedPort(), path.join(tmpDir, 'case-b1.state'), path.join(tmpDir, 'case-b1.pid'), path.join(tmpDir, 'case-b1-capsule.jsonl')];
      const mainB1 = await runNodeScript(mainScript, {
        ...baseWsEnv, GITHUB_STATE: stateB1, PAE_CAPSULE_CLI_PATH: fakeCapsulePath, TEST_CAPSULE_LOG: capLogB1,
        'INPUT_SKIP-WAKEUP': 'true', 'INPUT_SHARD-INDEX': '3', 'INPUT_LEASE-LABEL': 'worker-fast', 'INPUT_APP-PUBLIC-URL': appUrl,
        'INPUT_INSTABOX-API-KEY': 'ibk_worker_fast', 'INPUT_MACHINE-ID': 'm_worker_fast',
        DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${portB1}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: pidB1, PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'case-b1.log'),
        PAE_TUNNEL_PROBE_ATTEMPTS: '40', PAE_TUNNEL_PROBE_DELAY_MS: '100'
      });
      assert.equal(mainB1.code, 0, `Case B1 failed: ${mainB1.stderr}`);
      const stateEnvB1 = parseGitHubStateToEnv(await readTempFileText(stateB1));
      const pidValB1 = Number(stateEnvB1[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
      livePids.add(pidValB1);
      assert.equal(stateEnvB1[`STATE_${BRIDGE_STATE_KEYS.leaseId}`], 'pae-fake-worker-lease-7');
      const postB1 = await runNodeScript(postScript, {
        ...stateEnvB1, PAE_CAPSULE_CLI_PATH: fakeCapsulePath, TEST_CAPSULE_LOG: capLogB1,
        'INPUT_INSTABOX-API-KEY': 'ibk_worker_fast', 'INPUT_MACHINE-ID': 'm_worker_fast'
      });
      assert.equal(postB1.code, 0);
      assert.equal(await waitForPidExit(pidValB1), true);
      livePids.delete(pidValB1);
      assert.deepEqual((await readCapEvents(capLogB1)).map((e) => [e.sub, e.leaseId, e.label, e.pidFileExists]), [
        ['acquire-lease', null, 'worker-fast', true], ['release-lease', 'pae-fake-worker-lease-7', null, false]
      ]);

      // Case B2: Gated 503 proxy -> `recover --shard-index=4` opens bridge -> tunnel succeeds -> `acquire-lease` -> `post.mjs` `release-lease`
      const openFlagFile = path.join(tmpDir, 'bridge-open.flag');
      let bridgeOpen = false;
      gatedProxy = await startGatedTcpProxy(app.server.address().port, () => bridgeOpen);
      const pollOpenTimer = setInterval(async () => {
        try { await readTempFileText(openFlagFile); bridgeOpen = true; } catch (_) {}
      }, 25);
      pollOpenTimer.unref?.();
      try {
        const [portB2, stateB2, capLogB2] = [await getEphemeralClosedPort(), path.join(tmpDir, 'case-b2.state'), path.join(tmpDir, 'case-b2-capsule.jsonl')];
        const mainB2 = await runNodeScript(mainScript, {
          ...baseWsEnv, GITHUB_STATE: stateB2, PAE_CAPSULE_CLI_PATH: fakeCapsulePath, TEST_CAPSULE_LOG: capLogB2,
          TEST_BRIDGE_OPEN_FILE: openFlagFile, 'INPUT_SKIP-WAKEUP': 'true', 'INPUT_SHARD-INDEX': '4', 'INPUT_LEASE-LABEL': 'worker-rec',
          'INPUT_APP-PUBLIC-URL': `http://127.0.0.1:${gatedProxy.port}`, 'INPUT_INSTABOX-API-KEY': 'ibk_worker_rec', 'INPUT_MACHINE-ID': 'm_worker_rec',
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${portB2}/pin_arbitrage`,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'case-b2.pid'), PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'case-b2.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '2', PAE_TUNNEL_PROBE_DELAY_MS: '60', PAE_TUNNEL_PROBE_TIMEOUT_MS: '250', PAE_WS_MAX_RETRIES: '0'
        });
        assert.equal(mainB2.code, 0, `Case B2 recovery failed:\n${mainB2.stdout}\n${mainB2.stderr}`);
        const stateEnvB2 = parseGitHubStateToEnv(await readTempFileText(stateB2));
        const pidValB2 = Number(stateEnvB2[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
        livePids.add(pidValB2);
        assert.equal(stateEnvB2[`STATE_${BRIDGE_STATE_KEYS.leaseId}`], 'pae-fake-worker-lease-7');
        const postB2 = await runNodeScript(postScript, {
          ...stateEnvB2, PAE_CAPSULE_CLI_PATH: fakeCapsulePath, TEST_CAPSULE_LOG: capLogB2,
          'INPUT_INSTABOX-API-KEY': 'ibk_worker_rec', 'INPUT_MACHINE-ID': 'm_worker_rec'
        });
        assert.equal(postB2.code, 0);
        assert.equal(await waitForPidExit(pidValB2), true);
        livePids.delete(pidValB2);
        assert.deepEqual((await readCapEvents(capLogB2)).map((e) => [e.sub, e.shardIndex, e.leaseId]), [
          ['recover', '4', null], ['acquire-lease', null, null], ['release-lease', null, 'pae-fake-worker-lease-7']
        ]);
      } finally {
        clearInterval(pollOpenTimer);
      }

      // Case C: WITHOUT capsule CLI on disk + Tier 3 direct DSN & skip-tunnel -> 100% 24/7 VPS no-op (exit 0)
      const mainDirect = await runNodeScript(mainScript, {
        GITHUB_STATE: path.join(tmpDir, 'case-c.state'), PAE_CAPSULE_CLI_PATH: absentCapsulePath,
        'INPUT_SKIP-WAKEUP': 'false', 'INPUT_INSTABOX-API-KEY': 'ibk_ignored_when_absent', 'INPUT_MACHINE-ID': 'm_ignored_when_absent',
        DATABASE_URL: 'postgresql://pg:pw@pg.vps.example:5432/pin_arbitrage', CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: ''
      });
      assert.equal(mainDirect.code, 0, `Absent-capsule Tier 3 direct DSN failed: ${mainDirect.stderr}`);
      assert.equal((await runNodeScript(postScript, { PAE_CAPSULE_CLI_PATH: absentCapsulePath })).code, 0);
      const mainSkip = await runNodeScript(mainScript, {
        PAE_CAPSULE_CLI_PATH: absentCapsulePath, 'INPUT_SKIP-WAKEUP': 'false', 'INPUT_SKIP-TUNNEL': 'true',
        DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5432/pin_arbitrage', CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: ''
      });
      assert.equal(mainSkip.code, 0, `skip-tunnel=true failed: ${mainSkip.stderr}`);
    } finally {
      for (const pid of livePids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
      if (gatedProxy) await gatedProxy.close();
      await app.close();
      await mockPg.close();
    }
  });
}
