/**
 * tests/helpers/ws-db-bridge-inline-eval-tests.mjs
 *
 * Modular offline regression suite (< 300 LOC, zero node:fs imports, zero public-IP dials) for:
 *   - Layer 1: Direct CLI main-script detection against inline Node eval/print flags
 *     (`-e`, `--eval`, `--eval=...`, `-p`, `--print`, `--print=...`, `-e=...`, `-p=...`, `-pe`, `--`).
 *   - Layer 3A: Stripping BOTH `RUNNER_TRACKING_ID` and `GITHUB_RUNNER_TRACKING_ID` on detached daemons.
 *   - Layer 3B: Managed tunnel wrapper short-circuiting active loopback PG listeners (400 ms probe)
 *     BEFORE issuing redundant remote InstaBox VM readiness calls.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { probePgWireHandshake } from '../../scripts/lib/db-ws-tunnel-client.mjs';
import {
  hasInlineNodeEvalFlag,
  isDirectCliExecution,
  runTunnelCliLauncher
} from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import { withManagedCloudflaredTunnel } from '../../scripts/lib/taxonomy-harvester-tunnel.mjs';
import { TEST_API_KEY, makeTestApp, readTempFileText, withTempSyntheticRepo } from './mock-harness.mjs';
import { getEphemeralClosedPort, startMockPgWireServer } from './ws-db-bridge-test-helpers.mjs';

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

export async function runInlineEvalAndLayer3RegressionTests() {
  const launcherPath = path.resolve(process.cwd(), 'scripts', 'lib', 'db-ws-tunnel-launcher.mjs');
  const tunnelPath = path.resolve(process.cwd(), 'scripts', 'lib', 'taxonomy-harvester-tunnel.mjs');
  const launcherUrl = pathToFileURL(launcherPath).href;

  // 1. Layer 1: hasInlineNodeEvalFlag & isDirectCliExecution across all inline eval/print & `--` terminator forms
  for (const evalExecArgv of [
    ['-e', '1'],
    ['--eval', '1'],
    ['--eval=1'],
    ['-p', '1'],
    ['--print', '1'],
    ['--print=1'],
    ['-e=1'],
    ['-p=1'],
    ['-pe', '1'],
    ['-ep', '1'],
    ['-pe=1'],
    ['--input-type=module', '-e', 'await import(x)'],
    ['--no-warnings', '--print=process.version'],
    ['-e', '1', '--', 'ignored']
  ]) {
    assert.equal(hasInlineNodeEvalFlag(evalExecArgv), true, `Expected eval flag detection for ${JSON.stringify(evalExecArgv)}`);
    assert.equal(
      isDirectCliExecution(launcherUrl, { argv: [process.execPath, launcherPath], execArgv: evalExecArgv }),
      false,
      `Inline eval/print must suppress isDirectCliExecution even when argv[1] === modulePath (${JSON.stringify(evalExecArgv)})`
    );
  }

  for (const directExecArgv of [
    [],
    ['--no-warnings', '--use-system-ca'],
    ['--import', 'data:text/javascript,1'],
    ['--enable-source-maps', '--preserve-symlinks'],
    ['-r', './preload.mjs'],
    ['-C', 'development'],
    ['--eval-custom'],
    ['--printer'],
    ['--', '-e', '1'],
    ['--', '--eval=1'],
    ['--', '-pe', '1'],
    ['-']
  ]) {
    assert.equal(hasInlineNodeEvalFlag(directExecArgv), false, `False positive on ${JSON.stringify(directExecArgv)}`);
    assert.equal(
      isDirectCliExecution(launcherUrl, { argv: [process.execPath, launcherPath], execArgv: directExecArgv }),
      true,
      `Direct script execution must remain enabled for ${JSON.stringify(directExecArgv)}`
    );
  }
  assert.equal(isDirectCliExecution(launcherUrl, { argv: [process.execPath], execArgv: [] }), false);
  assert.equal(isDirectCliExecution(launcherUrl, { argv: [process.execPath, tunnelPath], execArgv: [] }), false);

  // 2. Layer 1 real Node subprocess proof: inline -e / --eval=... / -p dynamic import NEVER triggers CLI launcher
  const closedPort = await getEphemeralClosedPort();
  const closedLoopbackEnv = {
    DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/pin_arbitrage`,
    APP_PUBLIC_URL: '',
    API_SECRET_KEY: '',
    CF_ACCESS_CLIENT_ID: '',
    CF_ACCESS_CLIENT_SECRET: '',
    INSTABOX_API_KEY: '',
    IB_API_KEY: ''
  };
  const inlineImportCode =
    'import path from "node:path"; import { pathToFileURL } from "node:url"; ' +
    'const m = await import(pathToFileURL(path.resolve(process.argv[1])).href); ' +
    'console.log("IMPORT_OK:" + typeof (m.ensureInstaBoxMachineReady || m.runTunnelCliLauncher));';

  for (const targetPath of [tunnelPath, launcherPath]) {
    for (const args of [
      ['--input-type=module', '-e', inlineImportCode, targetPath],
      ['--input-type=module', `--eval=${inlineImportCode}`, targetPath]
    ]) {
      const r = await runNodeSubprocess(args, closedLoopbackEnv);
      assert.equal(r.code, 0, `Inline eval import failed (${path.basename(targetPath)}): ${r.err}`);
      assert.match(r.out, /IMPORT_OK:function/);
      assert.equal(r.out.includes('[db-tunnel-cli]') || r.err.includes('[db-tunnel-cli]'), false);
    }
    const pRes = await runNodeSubprocess([
      '-p',
      'const u = require("node:url").pathToFileURL(require("node:path").resolve(process.argv[1])).href; ' +
      'import(u).then((m) => console.log("PRINT_IMPORT_OK:" + typeof (m.ensureInstaBoxMachineReady || m.runTunnelCliLauncher))); "DONE"',
      targetPath
    ], closedLoopbackEnv);
    assert.equal(pRes.code, 0, `Inline -p import failed (${path.basename(targetPath)}): ${pRes.err}`);
    assert.match(pRes.out, /PRINT_IMPORT_OK:function/);
    assert.equal(pRes.out.includes('[db-tunnel-cli]') || pRes.err.includes('[db-tunnel-cli]'), false);
  }

  // 3. Direct `node scripts/lib/db-ws-tunnel-launcher.mjs` + Layer 3 tracking-ID strip + active-tunnel short-circuit
  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  let directDaemonPid = null;
  await withTempSyntheticRepo('pae-layer13-', {}, async (tmpDir) => {
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appUrl = `http://127.0.0.1:${app.server.address().port}`;

      // Direct `node scripts/lib/db-ws-tunnel-launcher.mjs` triggers parent launcher -> spawns detached daemon
      const directPort = await getEphemeralClosedPort();
      const directPidFile = path.join(tmpDir, 'direct-launcher.pid');
      const directLogFile = path.join(tmpDir, 'direct-launcher.log');
      const directRes = await runNodeSubprocess([launcherPath], {
        DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${directPort}/db`,
        APP_PUBLIC_URL: appUrl,
        API_SECRET_KEY: TEST_API_KEY,
        RUNNER_TRACKING_ID: 'gha-direct-raw-strip',
        GITHUB_RUNNER_TRACKING_ID: 'gha-direct-prefixed-strip',
        PAE_TUNNEL_PID_FILE: directPidFile,
        PAE_TUNNEL_LOG_FILE: directLogFile,
        PAE_TUNNEL_PROBE_ATTEMPTS: '10',
        PAE_TUNNEL_PROBE_DELAY_MS: '80',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: '',
        INSTABOX_API_KEY: '',
        IB_API_KEY: ''
      });
      assert.equal(directRes.code, 0, `Direct launcher CLI failed: ${directRes.err}\n${directRes.out}`);
      directDaemonPid = Number((await readTempFileText(directPidFile)).trim());
      assert.ok(Number.isInteger(directDaemonPid) && directDaemonPid > 0);
      assert.equal(await probePgWireHandshake('127.0.0.1', directPort, 2_000), true);
      try { process.kill(directDaemonPid, 'SIGTERM'); } catch (_) {}
      directDaemonPid = null;

      // Layer 3A: Both RUNNER_TRACKING_ID and GITHUB_RUNNER_TRACKING_ID stripped on Tier 2 (ws_bridge) & Tier 1 (cf_access)
      const silentLogger = { log() {}, error() {} };
      for (const tierEnv of [
        { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`, APP_PUBLIC_URL: appUrl, API_SECRET_KEY: TEST_API_KEY },
        { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`, CF_ACCESS_CLIENT_ID: 'cf_id_strip', CF_ACCESS_CLIENT_SECRET: 'cf_sec_strip' }
      ]) {
        let capturedEnv = null;
        let probeIdx = 0;
        const fakeChild = Object.assign(new EventEmitter(), { pid: 88101, unref() {} });
        const stripRes = await runTunnelCliLauncher({
          entryScriptPath: launcherPath,
          argv: [],
          env: {
            ...tierEnv,
            RUNNER_TRACKING_ID: 'runner-track-must-be-stripped',
            GITHUB_RUNNER_TRACKING_ID: 'gh-runner-track-must-be-stripped',
            PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'strip-check.pid'),
            PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'strip-check.log'),
            PAE_TUNNEL_PROBE_ATTEMPTS: '2',
            PAE_TUNNEL_PROBE_DELAY_MS: '0'
          },
          probeFn: async () => { probeIdx += 1; return probeIdx >= 2; },
          spawnFn: (_cmd, _args, opts) => { capturedEnv = opts.env; return fakeChild; },
          sleepFn: async () => {},
          logger: silentLogger
        });
        assert.equal(stripRes.exitCode, 0);
        assert.equal(Object.prototype.hasOwnProperty.call(capturedEnv, 'RUNNER_TRACKING_ID'), false, 'RUNNER_TRACKING_ID must be stripped');
        assert.equal(Object.prototype.hasOwnProperty.call(capturedEnv, 'GITHUB_RUNNER_TRACKING_ID'), false, 'GITHUB_RUNNER_TRACKING_ID must be stripped');
      }

      // Layer 3B (active listener): short-circuits BEFORE redundant remote InstaBox VM wakeup (400 ms PG SSL probe)
      let activeWakeCalls = 0;
      const recordedProbes = [];
      const shortCircuitCtx = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${mockPg.port}/db`,
          INSTABOX_API_KEY: 'ibk_must_not_be_called_when_active',
          INSTABOX_MACHINE_ID: 'm_active_reuse'
        },
        probePortFn: async (h, p, t) => { recordedProbes.push([h, p, t]); return probePgWireHandshake(h, p, t); },
        fetchImpl: async () => { activeWakeCalls += 1; throw new Error('must_not_call_instabox_when_tunnel_active'); }
      });
      assert.deepEqual(shortCircuitCtx, { tunnelSpawned: false, reusedExisting: true, pid: null });
      assert.equal(activeWakeCalls, 0, 'Active local loopback listener must skip redundant remote VM wakeup');
      assert.deepEqual(recordedProbes, [['127.0.0.1', mockPg.port, 400]]);

      // Layer 3B (closed port & port=0): full live-state wakeup + PG16 probe runs intact before opening in-process tunnel
      for (const caseOpts of [
        { port: undefined, machineId: 'm_closed_wake' },
        { port: 0, machineId: 'm_ephem_wake' }
      ]) {
        const wakeUrls = [];
        let probeCalled = 0;
        const wakeCtx = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
          port: caseOpts.port,
          env: {
            DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
            APP_PUBLIC_URL: appUrl,
            API_SECRET_KEY: TEST_API_KEY,
            INSTABOX_API_KEY: 'ibk_must_wake_when_inactive',
            INSTABOX_MACHINE_ID: caseOpts.machineId
          },
          probePortFn: async (h, p, t) => { probeCalled += 1; return probePgWireHandshake(h, p, t); },
          logger: silentLogger,
          sleepFn: async () => {},
          fetchImpl: async (u) => {
            wakeUrls.push(String(u));
            if (String(u).endsWith(`/machines/${caseOpts.machineId}`)) {
              return new Response(JSON.stringify({ state: 'running' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (String(u).endsWith(`/machines/${caseOpts.machineId}/exec`)) {
              return new Response(JSON.stringify({ exitCode: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            throw new Error(`Unexpected wake URL: ${u}`);
          }
        });
        assert.equal(wakeCtx.tunnelSpawned, true);
        assert.equal(wakeCtx.transport, 'ws_bridge');
        assert.equal(probeCalled, caseOpts.port === 0 ? 0 : 1);
        assert.equal(wakeUrls.some((u) => u.endsWith(`/machines/${caseOpts.machineId}`)), true);
        assert.equal(wakeUrls.some((u) => u.endsWith(`/machines/${caseOpts.machineId}/exec`)), true);
      }
    } finally {
      if (directDaemonPid) { try { process.kill(directDaemonPid, 'SIGTERM'); } catch (_) {} }
      await app.close();
      await mockPg.close();
    }
  });
}
