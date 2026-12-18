/**
 * tests/helpers/setup-db-bridge-capsule-subprocess-e2e-tests.mjs
 *
 * Companion E2E & behavioral suite for tunnel-first per-job lease acquisition and
 * REAL on-disk `scripts/instabox/cli.mjs` child-subprocess execution (`acquire-lease`,
 * `release-lease`, `recover --shard-index`, fail-open HTTP 429):
 *   - 0 static or dynamic imports into `scripts/instabox/*` (pure child-process invocation).
 *   - 0 `node:fs` imports (uses `hasOptionalCapsuleCli` from `setup-db-bridge-action.mjs`).
 *   - Runs all real capsule subprocess assertions unconditionally when `scripts/instabox/cli.mjs`
 *     exists on disk, and passes 100% cleanly when `scripts/instabox`, `workers`, and
 *     `tests/instabox` are deleted in a one-command VPS cutover.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import path from 'node:path';

import { probePgWireHandshake } from '../../scripts/lib/db-ws-tunnel-client.mjs';
import { resolveCapsuleCliPath } from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import { runSetupDbBridgeMain } from '../../scripts/lib/setup-db-bridge-action.mjs';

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
  isPidAlive,
  parseGitHubStateToEnv,
  runNodeScript,
  startGatedTcpProxy,
  waitForPidExit
} from './setup-db-bridge-e2e-tests.mjs';
import {
  getEphemeralClosedPort,
  startMockPgWireServer
} from './ws-db-bridge-test-helpers.mjs';

const silentLogger = { log() {}, warn() {}, error() {} };

function createMockSpawnChild(stdoutJson, exitCode = 0) {
  const cp = new EventEmitter();
  cp.stdout = new EventEmitter();
  cp.stderr = new EventEmitter();
  cp.kill = () => {};
  queueMicrotask(() => {
    if (stdoutJson !== null) cp.stdout.emit('data', Buffer.from(`${JSON.stringify(stdoutJson)}\n`, 'utf8'));
    cp.emit('close', exitCode);
  });
  return cp;
}

function startMockInstaBoxApiServer(state) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        try { if (rawBody) jsonBody = JSON.parse(rawBody); } catch (_) {}
        const urlObj = new URL(req.url, 'http://127.0.0.1');
        const pathname = urlObj.pathname;
        const rec = {
          method: req.method,
          pathname,
          headers: { ...req.headers },
          body: jsonBody
        };
        state.requests.push(rec);
        state.timeline.push(`api:${req.method}:${pathname}`);

        const send = (status, bodyObj, extraHeaders = {}) => {
          res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
          res.end(JSON.stringify(bodyObj));
        };

        const leaseMatch = pathname.match(/^\/v1\/machines\/([^/]+)\/activity-leases\/([^/]+)$/);
        if (leaseMatch && req.method === 'PUT') {
          if (state.leasePutStatus === 429) {
            return send(429, { error: { code: 'rate_limited', retryAfterSeconds: 30 } }, { 'retry-after': '30' });
          }
          return send(200, { ok: true, machineId: decodeURIComponent(leaseMatch[1]), leaseId: decodeURIComponent(leaseMatch[2]), ttlSeconds: jsonBody?.ttlSeconds ?? 3600 });
        }
        if (leaseMatch && req.method === 'DELETE') {
          return send(200, { ok: true, released: true });
        }

        const machineMatch = pathname.match(/^\/v1\/machines\/([^/]+)$/);
        if (machineMatch && req.method === 'GET') {
          return send(200, { id: decodeURIComponent(machineMatch[1]), state: state.machineState });
        }

        const wakeMatch = pathname.match(/^\/v1\/machines\/([^/]+)\/(resume|start)$/);
        if (wakeMatch && req.method === 'POST') {
          state.machineState = 'running';
          if (typeof state.onWake === 'function') state.onWake(wakeMatch[2], rec);
          return send(200, { id: 'op_real_wake_1', state: 'succeeded' });
        }

        return send(404, { error: 'unmatched_mock_route', pathname });
      });
    });
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => {
      srv.off('error', reject);
      resolve({
        baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

async function runTunnelFirstStrictLeaseBehavioralChecks() {
  await withTempSyntheticRepo('pae-bridge-lease-guard-', {
    'dummy-capsule/cli.mjs': 'process.exit(0);\n'
  }, async (tmpDir) => {
    const dummyCli = path.join(tmpDir, 'dummy-capsule', 'cli.mjs');
    const absentCli = path.join(tmpDir, 'missing-capsule', 'cli.mjs');
    const absentMain = await runSetupDbBridgeMain({
      capsuleCliPath: absentCli,
      env: { 'INPUT_SKIP-WAKEUP': 'false', 'INPUT_SKIP-TUNNEL': 'true', 'INPUT_INSTABOX-API-KEY': 'ibk', 'INPUT_MACHINE-ID': 'm1' },
      ensureBinaryFn: async () => ({}),
      logger: silentLogger
    });
    assert.deepEqual([absentMain.ok, absentMain.wakeResult.skipped, absentMain.wakeResult.reason], [true, true, 'capsule_cli_absent']);

    // 1. Tunnel failure with skip-wakeup=true MUST NOT invoke acquire-lease
    const failStateFile = path.join(tmpDir, 'fail.state');
    const failSpawnCalls = [];
    const failRes = await runSetupDbBridgeMain({
      capsuleCliPath: dummyCli,
      env: {
        GITHUB_STATE: failStateFile,
        'INPUT_SKIP-WAKEUP': 'true',
        'INPUT_SHARD-INDEX': '2',
        'INPUT_INSTABOX-API-KEY': 'ibk_guard_fail',
        'INPUT_MACHINE-ID': 'm_guard_fail',
        'INPUT_APP-PUBLIC-URL': 'http://127.0.0.1:9999',
        'INPUT_API-SECRET-KEY': TEST_API_KEY,
        DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5499/db'
      },
      launchTunnelFn: async ({ env: launchEnv }) => {
        assert.equal(launchEnv.SHARD_INDEX, '2');
        return { exitCode: 1, mode: 'handshake_failed', pid: null, pidFile: null };
      },
      spawnCapsuleFn: (_bin, args) => {
        failSpawnCalls.push(args);
        return createMockSpawnChild({ ok: true, active: true, leaseId: 'must-never-run' });
      },
      logger: silentLogger
    });
    assert.deepEqual([failRes.ok, failRes.stage, failSpawnCalls.length, failRes.leaseId], [false, 'tunnel_launch', 0, null]);

    // 2. Tunnel-first strict ordering + GITHUB_STATE persists leaseId STRICTLY when active===true && non-empty string
    const cases = [
      { name: 'inactive-429', payload: { ok: true, subcommand: 'acquire-lease', active: false, leaseId: 'bogus-if-inactive', httpStatus: 429 }, expectedLease: null },
      { name: 'active-blank', payload: { ok: true, subcommand: 'acquire-lease', active: true, leaseId: '   ', httpStatus: 200 }, expectedLease: null },
      { name: 'active-nonstring', payload: { ok: true, subcommand: 'acquire-lease', active: true, leaseId: 12345, httpStatus: 200 }, expectedLease: null },
      { name: 'active-valid', payload: { ok: true, subcommand: 'acquire-lease', active: true, leaseId: 'pae-valid-lease-99', machineId: 'm_guard_ok', httpStatus: 200 }, expectedLease: 'pae-valid-lease-99' }
    ];
    for (const tc of cases) {
      const order = [];
      const stFile = path.join(tmpDir, `${tc.name}.state`);
      const res = await runSetupDbBridgeMain({
        capsuleCliPath: dummyCli,
        env: {
          GITHUB_STATE: stFile,
          'INPUT_SKIP-WAKEUP': 'true',
          'INPUT_SHARD-INDEX': '0',
          'INPUT_LEASE-LABEL': `lbl-${tc.name}`,
          'INPUT_INSTABOX-API-KEY': 'ibk_guard_ok',
          'INPUT_MACHINE-ID': 'm_guard_ok',
          'INPUT_APP-PUBLIC-URL': 'http://127.0.0.1:9999',
          'INPUT_API-SECRET-KEY': TEST_API_KEY,
          DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5499/db'
        },
        launchTunnelFn: async ({ env: launchEnv }) => {
          order.push(`tunnel:shard=${launchEnv.SHARD_INDEX}`);
          return { exitCode: 0, mode: 'ws_bridge', pid: 90123, pidFile: path.join(tmpDir, `${tc.name}.pid`) };
        },
        spawnCapsuleFn: (_bin, args) => {
          order.push(`capsule:${args[1]}`);
          return createMockSpawnChild(tc.payload, 0);
        },
        logger: silentLogger
      });
      assert.deepEqual(order, ['tunnel:shard=0', 'capsule:acquire-lease'], `${tc.name}: tunnel must complete before acquire-lease`);
      assert.deepEqual([res.ok, res.leaseId], [true, tc.expectedLease], `${tc.name}: unexpected leaseId`);
      const stateEnv = parseGitHubStateToEnv(await readTempFileText(stFile));
      assert.equal(stateEnv[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`], '90123');
      assert.equal(stateEnv[`STATE_${BRIDGE_STATE_KEYS.leaseId}`] ?? null, tc.expectedLease);
    }
  });
}

export async function runSetupDbBridgeCapsuleSubprocessE2eTests() {
  await runTunnelFirstStrictLeaseBehavioralChecks();

  // Capsule-deletion safety lock: run real on-disk CLI subprocess assertions unconditionally when
  // `scripts/instabox/cli.mjs` exists, and return cleanly if the 3 capsule dirs were deleted.
  const realCapsuleCliPath = resolveCapsuleCliPath();
  try { await readTempFileText(realCapsuleCliPath); } catch (_) { return; }
  const mainScript = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'main.mjs');
  const postScript = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'post.mjs');
  const mockPg = await startMockPgWireServer();
  const apiState = { requests: [], timeline: [], leasePutStatus: 200, machineState: 'running', onWake: null };
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  app.server.on('upgrade', (req) => {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname.startsWith('/api/internal/db-bridge')) apiState.timeline.push(`app:UPGRADE:${pathname}`);
  });
  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/api/health')) {
      apiState.timeline.push(`app:${req.method}:${req.url.split('?')[0]}`);
    }
  });

  const mockApi = await startMockInstaBoxApiServer(apiState);
  const livePids = new Set();
  let gatedProxy = null;

  await withTempSyntheticRepo('pae-real-capsule-e2e-', {}, async (tmpDir) => {
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appUrl = `http://127.0.0.1:${app.server.address().port}`;
      const resetState = (overrides = {}) => {
        apiState.requests.length = 0;
        apiState.timeline.length = 0;
        apiState.leasePutStatus = overrides.leasePutStatus ?? 200;
        apiState.machineState = overrides.machineState ?? 'running';
        apiState.onWake = overrides.onWake ?? null;
      };

      // Case 1: Real on-disk capsule `acquire-lease` (HTTP 200) strictly AFTER tunnel handshake + `post.mjs` `release-lease`
      resetState();
      const [port1, state1, pid1] = [await getEphemeralClosedPort(), path.join(tmpDir, 'real-1.state'), path.join(tmpDir, 'real-1.pid')];
      const main1 = await runNodeScript(mainScript, {
        GITHUB_STATE: state1,
        INSTABOX_API_BASE_URL: mockApi.baseUrl,
        'INPUT_SKIP-WAKEUP': 'true',
        'INPUT_SHARD-INDEX': '0',
        'INPUT_LEASE-LABEL': 'real-worker-ok',
        'INPUT_APP-PUBLIC-URL': appUrl,
        'INPUT_API-SECRET-KEY': TEST_API_KEY,
        'INPUT_INSTABOX-API-KEY': 'ibk_real_e2e_secret_1',
        'INPUT_MACHINE-ID': 'm_real_ok',
        DATABASE_URL: `postgresql://pg:real_pw_1@127.0.0.1:${port1}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: pid1,
        PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'real-1.log'),
        PAE_TUNNEL_PROBE_ATTEMPTS: '40',
        PAE_TUNNEL_PROBE_DELAY_MS: '100',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: ''
      });
      assert.equal(main1.code, 0, `Real Case 1 main.mjs failed:\n${main1.stdout}\n${main1.stderr}`);
      const stateText1 = await readTempFileText(state1);
      assert.equal(stateText1.includes('ibk_real_e2e_secret_1') || stateText1.includes(TEST_API_KEY) || stateText1.includes('real_pw_1'), false);
      const stateEnv1 = parseGitHubStateToEnv(stateText1);
      const daemonPid1 = Number(stateEnv1[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
      const leaseId1 = stateEnv1[`STATE_${BRIDGE_STATE_KEYS.leaseId}`];
      livePids.add(daemonPid1);
      assert.ok(Number.isInteger(daemonPid1) && isPidAlive(daemonPid1));
      assert.match(leaseId1, /^[a-zA-Z0-9_-]{1,64}$/);
      assert.equal(await probePgWireHandshake('127.0.0.1', port1, 2_000), true);

      const bridgeIdx1 = apiState.timeline.findIndex((t) => t === 'app:UPGRADE:/api/internal/db-bridge');
      const putIdx1 = apiState.timeline.findIndex((t) => t.startsWith('api:PUT:/v1/machines/m_real_ok/activity-leases/'));
      assert.ok(bridgeIdx1 !== -1 && putIdx1 > bridgeIdx1, `Tunnel handshake must precede acquire-lease PUT: ${JSON.stringify(apiState.timeline)}`);
      assert.equal(apiState.requests.length, 1, 'Healthy skip-wakeup shard must issue strictly 1 PUT (0 GET/exec)');
      assert.deepEqual(apiState.requests[0].body, { ttlSeconds: 3600 });

      const post1 = await runNodeScript(postScript, {
        ...stateEnv1,
        'INPUT_INSTABOX-API-KEY': 'ibk_real_e2e_secret_1',
        'INPUT_MACHINE-ID': 'm_real_ok'
      });
      assert.equal(post1.code, 0, `Real Case 1 post.mjs failed:\n${post1.stderr}`);
      assert.equal(await waitForPidExit(daemonPid1), true);
      livePids.delete(daemonPid1);
      await assert.rejects(() => readTempFileText(pid1));
      assert.equal(apiState.requests.length, 2);
      assert.deepEqual([apiState.requests[1].method, apiState.requests[1].pathname], [
        'DELETE',
        `/v1/machines/m_real_ok/activity-leases/${encodeURIComponent(leaseId1)}`
      ]);

      // Case 2: Real fail-open HTTP 429 on `acquire-lease` -> exit 0, 1 PUT only, NO lease persisted, 0 DELETEs in post.mjs
      resetState({ leasePutStatus: 429 });
      const [port2, state2, pid2] = [await getEphemeralClosedPort(), path.join(tmpDir, 'real-2.state'), path.join(tmpDir, 'real-2.pid')];
      const main2 = await runNodeScript(mainScript, {
        GITHUB_STATE: state2,
        INSTABOX_API_BASE_URL: mockApi.baseUrl,
        'INPUT_SKIP-WAKEUP': 'true',
        'INPUT_SHARD-INDEX': '2',
        'INPUT_LEASE-LABEL': 'real-worker-429',
        'INPUT_APP-PUBLIC-URL': appUrl,
        'INPUT_API-SECRET-KEY': TEST_API_KEY,
        'INPUT_INSTABOX-API-KEY': 'ibk_real_e2e_429',
        'INPUT_MACHINE-ID': 'm_real_429',
        DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${port2}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: pid2,
        PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'real-2.log'),
        PAE_TUNNEL_PROBE_ATTEMPTS: '40',
        PAE_TUNNEL_PROBE_DELAY_MS: '100',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: ''
      });
      assert.equal(main2.code, 0, `Real Case 2 fail-open 429 failed:\n${main2.stderr}`);
      const stateEnv2 = parseGitHubStateToEnv(await readTempFileText(state2));
      const daemonPid2 = Number(stateEnv2[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
      livePids.add(daemonPid2);
      assert.equal(stateEnv2[`STATE_${BRIDGE_STATE_KEYS.leaseId}`], undefined, '429 fail-open must NOT persist leaseId to GITHUB_STATE');
      assert.equal(apiState.requests.length, 1, 'acquire-lease must issue strictly 1 PUT with retryOn429=false');
      const post2 = await runNodeScript(postScript, {
        ...stateEnv2,
        INSTABOX_API_BASE_URL: mockApi.baseUrl,
        'INPUT_INSTABOX-API-KEY': 'ibk_real_e2e_429',
        'INPUT_MACHINE-ID': 'm_real_429'
      });
      assert.equal(post2.code, 0);
      assert.equal(await waitForPidExit(daemonPid2), true);
      livePids.delete(daemonPid2);
      assert.equal(apiState.requests.length, 1, 'post.mjs must make 0 DELETE calls when acquire-lease was not active');

      // Case 3: Real cold-boot `recover --shard-index=0` via gated 503 proxy -> resume wakes proxy -> tunnel ready -> real `acquire-lease` -> `post.mjs` `release-lease`
      let bridgeOpen = false;
      resetState({ machineState: 'suspended', onWake: () => { bridgeOpen = true; } });
      gatedProxy = await startGatedTcpProxy(app.server.address().port, () => bridgeOpen);
      const [port3, state3, pid3] = [await getEphemeralClosedPort(), path.join(tmpDir, 'real-3.state'), path.join(tmpDir, 'real-3.pid')];
      const main3 = await runNodeScript(mainScript, {
        GITHUB_STATE: state3,
        INSTABOX_API_BASE_URL: mockApi.baseUrl,
        'INPUT_SKIP-WAKEUP': 'true',
        'INPUT_SHARD-INDEX': '0',
        'INPUT_LEASE-LABEL': 'real-leader-rec',
        'INPUT_APP-PUBLIC-URL': `http://127.0.0.1:${gatedProxy.port}`,
        'INPUT_API-SECRET-KEY': TEST_API_KEY,
        'INPUT_INSTABOX-API-KEY': 'ibk_real_e2e_rec',
        'INPUT_MACHINE-ID': 'm_real_rec',
        DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${port3}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: pid3,
        PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'real-3.log'),
        PAE_TUNNEL_PROBE_ATTEMPTS: '2',
        PAE_TUNNEL_PROBE_DELAY_MS: '50',
        PAE_TUNNEL_PROBE_TIMEOUT_MS: '250',
        PAE_WS_MAX_RETRIES: '0',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: ''
      });
      assert.equal(main3.code, 0, `Real Case 3 recover failed:\n${main3.stdout}\n${main3.stderr}`);
      const stateEnv3 = parseGitHubStateToEnv(await readTempFileText(state3));
      const daemonPid3 = Number(stateEnv3[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
      const leaseId3 = stateEnv3[`STATE_${BRIDGE_STATE_KEYS.leaseId}`];
      livePids.add(daemonPid3);
      assert.match(leaseId3, /^[a-zA-Z0-9_-]{1,64}$/);
      assert.equal(bridgeOpen, true);
      const reqTags3 = apiState.requests.map((r) => `${r.method}:${r.pathname.replace(/\/activity-leases\/[^/]+$/, '/activity-leases/:id')}`);
      assert.deepEqual(reqTags3, [
        'GET:/v1/machines/m_real_rec',
        'POST:/v1/machines/m_real_rec/resume',
        'GET:/v1/machines/m_real_rec',
        'PUT:/v1/machines/m_real_rec/activity-leases/:id',
        'PUT:/v1/machines/m_real_rec/activity-leases/:id'
      ]);
      const post3 = await runNodeScript(postScript, {
        ...stateEnv3,
        'INPUT_INSTABOX-API-KEY': 'ibk_real_e2e_rec',
        'INPUT_MACHINE-ID': 'm_real_rec'
      });
      assert.equal(post3.code, 0);
      assert.equal(await waitForPidExit(daemonPid3), true);
      livePids.delete(daemonPid3);
      assert.deepEqual([apiState.requests.at(-1).method, apiState.requests.at(-1).pathname], [
        'DELETE',
        `/v1/machines/m_real_rec/activity-leases/${encodeURIComponent(leaseId3)}`
      ]);

      // Case 4: Real child subprocess `node scripts/instabox/cli.mjs recover --shard-index=1 --json` follower short-circuit (0 API calls)
      resetState();
      const recFollower = await runNodeScript(realCapsuleCliPath, {
        INSTABOX_API_BASE_URL: mockApi.baseUrl,
        INSTABOX_API_KEY: 'ibk_real_follower',
        INSTABOX_MACHINE_ID: 'm_real_follower',
        APP_PUBLIC_URL: appUrl,
        API_SECRET_KEY: TEST_API_KEY
      }, ['recover', '--shard-index=1', '--json']);
      assert.equal(recFollower.code, 0, `Real follower recover failed:\n${recFollower.stdout}\n${recFollower.stderr}`);
      const recJson = JSON.parse(recFollower.stdout.trim());
      assert.deepEqual([recJson.ok, recJson.shardIndex, recJson.originPrecheckHealthy, recJson.liveProbeCount, recJson.leaseId, recJson.leaseAcquired], [
        true, 1, true, 0, null, false
      ]);
      assert.equal(recJson.staggerSleepsMs.length, 1);
      assert.ok(recJson.staggerSleepsMs[0] >= 2000 && recJson.staggerSleepsMs[0] <= 2900);
      assert.equal(apiState.requests.length, 0, 'Healthy follower shard recover must make 0 InstaBox API calls');
    } finally {
      for (const pid of livePids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
      if (gatedProxy) await gatedProxy.close();
      await mockApi.close();
      await app.close();
      await mockPg.close();
    }
  });
}
