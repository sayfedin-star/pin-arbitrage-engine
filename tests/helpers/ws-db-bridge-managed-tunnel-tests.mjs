/**
 * tests/helpers/ws-db-bridge-managed-tunnel-tests.mjs
 *
 * Offline behavioral tests for `scripts/lib/db-managed-tunnel.mjs` & enhanced
 * `scripts/lib/db-ws-tunnel-launcher.mjs`:
 *  - 40-second PG SSL wire-handshake readiness polling (success, timeout & cleanup)
 *  - File-existence-gated optional capsule `recover` subprocess (real child process in os.tmpdir,
 *    exit-0 re-poll, non-zero fail, missing-file graceful skip, missing-creds skip, injected overrides)
 *  - Rootless CI-only SHA-256 verified `cloudflared` binary provisioning, cache reuse,
 *    digest mismatch fail-closed rejection, PATH reuse & non-CI developer-machine no-mutation guard.
 * Zero node:fs imports, zero public-IP dials.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import { probePgWireHandshake } from '../../scripts/lib/db-ws-tunnel-client.mjs';
import {
  resolveCapsuleCliPath,
  runOptionalCapsuleRecover,
  runTunnelCliLauncher
} from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import {
  DEFAULT_WS_READY_TIMEOUT_MS,
  CLOUDFLARED_PINNED_RELEASE,
  pollPgWireReadyWithDeadline,
  ensureCloudflaredBinary,
  withManagedDbTunnel,
  withManagedCloudflaredTunnel
} from '../../scripts/lib/db-managed-tunnel.mjs';
import {
  TEST_API_KEY,
  makeTestApp,
  readTempFileText,
  withTempSyntheticRepo
} from './mock-harness.mjs';
import { getEphemeralClosedPort, startMockPgWireServer } from './ws-db-bridge-test-helpers.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const silentLogger = { log() {}, warn() {}, error() {} };

function runNodeSubprocess(args, extraEnv) {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const cp = spawn(process.execPath, args, {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cp.stdout.on('data', (c) => { out += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { err += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('exit', (code) => resolve({ code, out, err }));
  });
}

export async function runManagedTunnelReadinessAndProvisioningTests() {
  // 1. Default constants, alias identity & capsule CLI path resolution (0 AST imports)
  assert.equal(DEFAULT_WS_READY_TIMEOUT_MS, 40_000);
  assert.equal(withManagedCloudflaredTunnel, withManagedDbTunnel);
  assert.equal(resolveCapsuleCliPath().replace(/\\/g, '/').endsWith('/scripts/instabox/cli.mjs'), true);
  assert.equal(CLOUDFLARED_PINNED_RELEASE.version, '2026.3.0');
  assert.match(CLOUDFLARED_PINNED_RELEASE.assets['linux:x64'].sha256, /^[0-9a-f]{64}$/);
  assert.match(CLOUDFLARED_PINNED_RELEASE.assets['linux:arm64'].sha256, /^[0-9a-f]{64}$/);

  // 2. Direct pollPgWireReadyWithDeadline & 40-second default budget in withManagedDbTunnel (virtual clock)
  let clk = 0;
  let pollCalls = 0;
  const pollOk = await pollPgWireReadyWithDeadline('127.0.0.1', 5432, {
    pollIntervalMs: 500,
    nowFn: () => clk,
    sleepFn: async (ms) => { clk += ms; },
    probeFn: async () => { pollCalls += 1; return clk >= 38_500; }
  });
  assert.deepEqual([pollOk.ready, clk >= 38_500, pollCalls > 10], [true, true, true]);

  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  const managedScriptPath = path.resolve(process.cwd(), 'scripts', 'lib', 'db-managed-tunnel.mjs');

  const fakeCapsuleScript = [
    'import fs from "node:fs";',
    'const marker = process.env.TEST_CAPSULE_MARKER;',
    'if (process.env.TEST_CAPSULE_VERBOSE === "1") process.stdout.write("x".repeat(131072) + "\\n");',
    'if (marker) {',
    '  fs.writeFileSync(marker, JSON.stringify({',
    '    argv: process.argv.slice(2),',
    '    apiKey: process.env.INSTABOX_API_KEY || "",',
    '    machineId: process.env.INSTABOX_MACHINE_ID || ""',
    '  }), "utf8");',
    '}',
    'if (process.env.TEST_CAPSULE_FAIL === "1") {',
    '  process.stderr.write("recover diagnostic secret_token=ibk_redact_me_999\\n");',
    '  process.exit(1);',
    '}',
    'process.exit(0);'
  ].join('\n');

  await withTempSyntheticRepo('pae-managed-tunnel-', {
    'capsule/cli.mjs': fakeCapsuleScript
  }, async (tmpDir) => {
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appUrl = `http://127.0.0.1:${app.server.address().port}`;
      const closedPort = await getEphemeralClosedPort();
      const capsuleCli = path.join(tmpDir, 'capsule', 'cli.mjs');
      const absentCapsuleCli = path.join(tmpDir, 'deleted-instabox', 'cli.mjs');

      // 2a. Default 40,000ms readiness timeout enforced when wsReadyTimeoutMs is omitted
      let vClock = 0;
      let cbInvokedOnTimeout = 0;
      await assert.rejects(
        () => withManagedDbTunnel(async () => { cbInvokedOnTimeout += 1; return 'never'; }, {
          port: 0,
          env: { DATABASE_URL: `postgresql://pg:hide_me@127.0.0.1:${closedPort}/db`, APP_PUBLIC_URL: appUrl, API_SECRET_KEY: TEST_API_KEY },
          pollIntervalMs: 1_000,
          nowFn: () => vClock,
          sleepFn: async (ms) => { vClock += ms; },
          probePortFn: async () => false,
          capsuleCliPath: absentCapsuleCli,
          logger: silentLogger
        }),
        (err) => /40000ms/.test(err.message) && !err.message.includes('hide_me')
      );
      assert.equal(vClock, 40_000, 'Default WS bridge readiness polling must span full 40,000ms budget');
      assert.equal(cbInvokedOnTimeout, 0, 'Workload callback must NEVER run when readiness poll times out');

      // 2b. Live WS bridge readiness poll succeeds before invoking workload callback & closes in finally
      let liveProbes = 0;
      let liveTunnelPort = 0;
      const wsCtx = await withManagedDbTunnel(async (ctx) => {
        liveTunnelPort = ctx.port;
        assert.equal(await probePgWireHandshake('127.0.0.1', ctx.port, 2_000), true);
        return ctx;
      }, {
        port: 0,
        env: { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`, APP_PUBLIC_URL: appUrl, API_SECRET_KEY: TEST_API_KEY },
        wsReadyTimeoutMs: 5_000,
        pollIntervalMs: 10,
        probePortFn: async (h, p, t) => {
          liveProbes += 1;
          if (liveProbes < 3) return false;
          return probePgWireHandshake(h, p, t);
        },
        logger: silentLogger
      });
      assert.equal(wsCtx.tunnelSpawned, true);
      assert.equal(wsCtx.transport, 'ws_bridge');
      assert.equal(liveProbes, 3);
      assert.equal(await probePgWireHandshake('127.0.0.1', liveTunnelPort, 300), false, 'WS tunnel must close cleanly in finally');

      // 2c. Direct pass-through, active loopback reuse & fail-closed unconfigured loopback
      assert.deepEqual(
        await withManagedDbTunnel(async (ctx) => ctx, { env: { DATABASE_URL: 'postgresql://pg:pw@pg.vps.example:5432/db' } }),
        { tunnelSpawned: false, reusedExisting: false, pid: null }
      );
      assert.deepEqual(
        await withManagedDbTunnel(async (ctx) => ctx, { env: { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${mockPg.port}/db` } }),
        { tunnelSpawned: false, reusedExisting: true, pid: null }
      );
      await assert.rejects(
        () => withManagedDbTunnel(async () => 'x', { env: { DATABASE_URL: `postgresql://pg:secret_pw@127.0.0.1:${closedPort}/db` } }),
        (err) => /loopback/i.test(err.message) && !err.message.includes('secret_pw')
      );

      // 3. Optional file-existence-gated capsule `recover` subprocess
      // 3a. Direct unit checks: missing creds -> skip, missing file -> skip (zero ENOENT)
      assert.deepEqual(
        await runOptionalCapsuleRecover({ env: { INSTABOX_API_KEY: 'ibk_only_key' }, capsuleCliPath: capsuleCli, logger: silentLogger }),
        { attempted: false, ok: false, skipped: true, reason: 'missing_credentials', exitCode: null }
      );
      assert.deepEqual(
        await runOptionalCapsuleRecover({ env: { INSTABOX_MACHINE_ID: 'm_only_id' }, capsuleCliPath: capsuleCli, logger: silentLogger }),
        { attempted: false, ok: false, skipped: true, reason: 'missing_credentials', exitCode: null }
      );
      assert.deepEqual(
        await runOptionalCapsuleRecover({
          env: { INSTABOX_API_KEY: 'ibk_test_key', INSTABOX_MACHINE_ID: 'm_test_id' },
          capsuleCliPath: absentCapsuleCli,
          logger: silentLogger
        }),
        { attempted: false, ok: false, skipped: true, reason: 'capsule_cli_absent', exitCode: null }
      );

      // 3b. Real subprocess in withManagedDbTunnel: initial probe fails -> spawns `node cli.mjs recover` -> exit 0 -> re-poll succeeds
      const markerA = path.join(tmpDir, 'marker-managed-ok.json');
      let phaseAProbes = 0;
      const recoveredCtx = await withManagedDbTunnel(async (ctx) => ctx, {
        port: 0,
        wsReadyTimeoutMs: 20,
        recoverReadyTimeoutMs: 2_000,
        pollIntervalMs: 10,
        capsuleCliPath: capsuleCli,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_subproc_ok',
          INSTABOX_MACHINE_ID: 'm_subproc_ok',
          TEST_CAPSULE_MARKER: markerA,
          TEST_CAPSULE_VERBOSE: '1'
        },
        probePortFn: async (h, p, t) => {
          phaseAProbes += 1;
          try { await readTempFileText(markerA); } catch (_) { return false; }
          return probePgWireHandshake(h, p, t);
        },
        logger: silentLogger
      });
      assert.equal(recoveredCtx.tunnelSpawned, true);
      assert.ok(phaseAProbes >= 2);
      const parsedMarkerA = JSON.parse(await readTempFileText(markerA));
      assert.deepEqual(parsedMarkerA, { argv: ['recover'], apiKey: 'ibk_subproc_ok', machineId: 'm_subproc_ok' });

      // 3c. Real subprocess exits 1 -> captures redacted stderr cleanly, skips re-poll & surfaces readiness failure
      const markerFail = path.join(tmpDir, 'marker-managed-fail.json');
      const warnLines = [];
      const captureLogger = { log() {}, warn(m) { warnLines.push(String(m)); }, error() {} };
      let failProbeCount = 0;
      await assert.rejects(
        () => withManagedDbTunnel(async () => 'never', {
          port: 0,
          wsReadyTimeoutMs: 0,
          pollIntervalMs: 10,
          capsuleCliPath: capsuleCli,
          env: {
            DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
            APP_PUBLIC_URL: appUrl,
            API_SECRET_KEY: TEST_API_KEY,
            INSTABOX_API_KEY: 'ibk_subproc_fail',
            INSTABOX_MACHINE_ID: 'm_subproc_fail',
            TEST_CAPSULE_MARKER: markerFail,
            TEST_CAPSULE_FAIL: '1'
          },
          probePortFn: async () => { failProbeCount += 1; return false; },
          logger: captureLogger
        }),
        /readiness timed out/i
      );
      assert.equal(failProbeCount, 1, 'Non-zero capsule recover exit must NOT waste a second readiness poll');
      assert.deepEqual(JSON.parse(await readTempFileText(markerFail)).argv, ['recover']);
      assert.equal(warnLines.some((w) => w.includes('recover diagnostic') && !w.includes('ibk_redact_me_999')), true, 'Subprocess stderr must flush before close and redact secrets');

      // 3d. Injected onColdBootRecover override suppresses subprocess & triggers re-poll
      let overrideCalls = 0;
      const overrideCtx = await withManagedDbTunnel(async (ctx) => ctx, {
        port: 0,
        wsReadyTimeoutMs: 0,
        pollIntervalMs: 10,
        capsuleCliPath: absentCapsuleCli,
        env: { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`, APP_PUBLIC_URL: appUrl, API_SECRET_KEY: TEST_API_KEY },
        onColdBootRecover: async () => { overrideCalls += 1; return true; },
        probePortFn: async () => overrideCalls > 0,
        logger: silentLogger
      });
      assert.deepEqual([overrideCtx.tunnelSpawned, overrideCalls], [true, 1]);

      // 3e. runTunnelCliLauncher: real capsule recover subprocess -> exit 0 -> re-poll succeeds; missing file -> graceful fail
      const markerCli = path.join(tmpDir, 'marker-cli-ok.json');
      const fakeCliChild1 = Object.assign(new EventEmitter(), { pid: 99201, unref() {} });
      const cliRecovered = await runTunnelCliLauncher({
        entryScriptPath: managedScriptPath,
        argv: [],
        capsuleCliPath: capsuleCli,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_cli_rec',
          INSTABOX_MACHINE_ID: 'm_cli_rec',
          TEST_CAPSULE_MARKER: markerCli,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'cli-rec.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'cli-rec.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '1',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => {
          try { await readTempFileText(markerCli); return true; } catch (_) { return false; }
        },
        spawnFn: () => fakeCliChild1,
        sleepFn: async () => {},
        logger: silentLogger
      });
      assert.equal(cliRecovered.exitCode, 0);
      assert.deepEqual(JSON.parse(await readTempFileText(markerCli)), {
        argv: ['recover'], apiKey: 'ibk_cli_rec', machineId: 'm_cli_rec'
      });

      const fakeCliChild2 = Object.assign(new EventEmitter(), { pid: 99202, unref() {} });
      const cliAbsentSkip = await runTunnelCliLauncher({
        entryScriptPath: managedScriptPath,
        argv: [],
        capsuleCliPath: absentCapsuleCli,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_cli_absent',
          INSTABOX_MACHINE_ID: 'm_cli_absent',
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'cli-abs.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'cli-abs.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '1',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => false,
        spawnFn: () => fakeCliChild2,
        sleepFn: async () => {},
        logger: silentLogger
      });
      assert.deepEqual([cliAbsentSkip.exitCode, cliAbsentSkip.mode], [1, 'handshake_failed']);

      // 3f. runTunnelCliLauncher forwards recoverTimeoutMs (kills hung recover child cleanly with 124)
      let recoverKilled = false;
      const fakeCliChild3 = Object.assign(new EventEmitter(), { pid: 99203, unref() {} });
      const hungRecoverChild = Object.assign(new EventEmitter(), { kill() { recoverKilled = true; } });
      const cliTimeout = await runTunnelCliLauncher({
        entryScriptPath: managedScriptPath,
        argv: [],
        capsuleCliPath: capsuleCli,
        recoverTimeoutMs: 25,
        spawnRecoverFn: () => hungRecoverChild,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_cli_to',
          INSTABOX_MACHINE_ID: 'm_cli_to',
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'cli-to.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'cli-to.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '1',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => false,
        spawnFn: () => fakeCliChild3,
        sleepFn: async () => {},
        logger: silentLogger
      });
      assert.deepEqual([cliTimeout.exitCode, recoverKilled], [1, true]);

      // 4. Rootless SHA-256 verified Tier-1 cloudflared provisioning + non-CI no-mutation guard
      let fetchCount = 0;
      const sampleBin = Buffer.from('#!/bin/sh\necho rootless-cloudflared-ok\n', 'utf8');
      const sampleSha = sha256Hex(sampleBin);

      // 4a. Non-CI developer machine: NEVER downloads, NEVER mutates filesystem
      const nonCiRes = await ensureCloudflaredBinary({
        env: { RUNNER_TEMP: tmpDir, PATH: '' },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => { fetchCount += 1; throw new Error('must_not_fetch_outside_ci'); },
        logger: silentLogger
      });
      assert.deepEqual(
        [nonCiRes.skipped, nonCiRes.provisioned, nonCiRes.source, nonCiRes.reason, fetchCount],
        [true, false, 'non_ci_skip', 'non_ci_no_mutation', 0]
      );
      await assert.rejects(() => readTempFileText(path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared')));

      // 4b. CI=true auto-downloads into ${RUNNER_TEMP}/pae-cloudflared-bin (chmod 0o755 post-SHA256) & reuses cache
      const ciRes1 = await ensureCloudflaredBinary({
        env: { CI: 'true', RUNNER_TEMP: tmpDir, PATH: '' },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => { fetchCount += 1; return new Response(sampleBin, { status: 200 }); },
        logger: silentLogger
      });
      assert.deepEqual([ciRes1.provisioned, ciRes1.cached, ciRes1.source, ciRes1.sha256, fetchCount], [true, false, 'downloaded', sampleSha, 1]);
      assert.equal(ciRes1.binaryPath, path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared'));
      assert.equal(await readTempFileText(ciRes1.binaryPath), sampleBin.toString('utf8'));

      const ciRes2 = await ensureCloudflaredBinary({
        env: { CI: 'true', RUNNER_TEMP: tmpDir, PATH: '' },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => { fetchCount += 1; throw new Error('must_use_verified_cache'); },
        logger: silentLogger
      });
      assert.deepEqual([ciRes2.provisioned, ciRes2.cached, ciRes2.source, fetchCount], [false, true, 'cache', 1]);

      // 4c. Real 0o755 binary already on PATH short-circuits with 0 extra fetch calls on both Linux & Windows
      const pathRes = await ensureCloudflaredBinary({
        env: { CI: 'true', PATH: path.join(tmpDir, 'pae-cloudflared-bin') },
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => { fetchCount += 1; throw new Error('must_not_fetch_when_on_path'); },
        logger: silentLogger
      });
      assert.deepEqual([pathRes.source, pathRes.provisioned, fetchCount], ['path', false, 1]);
      assert.equal(pathRes.binaryPath, path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared'));

      // 4d. SHA-256 digest mismatch fails closed, unlinks temp bytes & never writes target binary
      const badDir = path.join(tmpDir, 'bad-sha-bin');
      await assert.rejects(
        () => ensureCloudflaredBinary({
          env: { PATH: '' },
          installDir: badDir,
          platform: 'linux',
          arch: 'x64',
          expectedSha256: 'a'.repeat(64),
          fetchImpl: async () => new Response(Buffer.from('tampered-bytes'), { status: 200 }),
          logger: silentLogger
        }),
        /SHA-256 verification failed/i
      );
      await assert.rejects(() => readTempFileText(path.join(badDir, 'cloudflared')));

      // 4e. End-to-end Tier-1 withManagedDbTunnel with GITHUB_ACTIONS=true provisions binary & prepends PATH
      const ghaDir = path.join(tmpDir, 'gha-runner-temp');
      const isolatedPathDir = path.join(tmpDir, 'empty-path');
      let capturedBin = '';
      let capturedPath = '';
      const fakeCfChild = Object.assign(new EventEmitter(), { pid: 77801, unref() {}, kill() { this.emit('exit', 0); } });
      const tier1Ctx = await withManagedDbTunnel(async (ctx) => ctx, {
        env: {
          GITHUB_ACTIONS: 'true',
          RUNNER_TEMP: ghaDir,
          PATH: isolatedPathDir,
          CF_ACCESS_CLIENT_ID: 'cf_id_1',
          CF_ACCESS_CLIENT_SECRET: 'cf_sec_1',
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`
        },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => new Response(sampleBin, { status: 200 }),
        pidFile: null,
        pollIntervalMs: 5,
        killGraceMs: 20,
        probePortFn: async () => Boolean(capturedBin),
        spawnFn: (bin, _args, sOpts) => {
          capturedBin = bin;
          capturedPath = String(sOpts?.env?.PATH || '');
          return fakeCfChild;
        },
        logger: silentLogger
      });
      const expectedGhaDir = path.join(ghaDir, 'pae-cloudflared-bin');
      assert.deepEqual([tier1Ctx.tunnelSpawned, tier1Ctx.pid], [true, 77801]);
      assert.equal(capturedBin, path.join(expectedGhaDir, 'cloudflared'));
      assert.equal(capturedPath.startsWith(`${expectedGhaDir}${path.delimiter}`), true, 'Provisioned bin dir must be prepended to child PATH');

      // 5. Direct CLI execution of db-managed-tunnel.mjs (SKIP_TUNNEL=true & inline -e guard)
      const skipCli = await runNodeSubprocess([managedScriptPath], { SKIP_TUNNEL: 'true' });
      assert.equal(skipCli.code, 0, `Direct db-managed-tunnel CLI failed: ${skipCli.err}`);
      assert.match(skipCli.out, /SKIP_TUNNEL=true/);
      const inlineCli = await runNodeSubprocess([
        '--input-type=module', '-e',
        'import path from "node:path"; import { pathToFileURL } from "node:url"; ' +
        'const m = await import(pathToFileURL(path.resolve(process.argv[1])).href); ' +
        'console.log("MANAGED_IMPORT:" + typeof m.withManagedDbTunnel);',
        managedScriptPath
      ], { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`, APP_PUBLIC_URL: '', API_SECRET_KEY: '' });
      assert.equal(inlineCli.code, 0, `Inline import of db-managed-tunnel failed: ${inlineCli.err}`);
      assert.match(inlineCli.out, /MANAGED_IMPORT:function/);
    } finally {
      await app.close();
      await mockPg.close();
    }
  });
}
