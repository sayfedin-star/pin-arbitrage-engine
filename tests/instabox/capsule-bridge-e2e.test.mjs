/**
 * tests/instabox/capsule-bridge-e2e.test.mjs
 *
 * Real Un-Overridden Default-Path Subprocess E2E Proof for the InstaBox Operational Capsule:
 * Proves that `withManagedDbTunnel` / `withManagedCloudflaredTunnel`, `runTunnelCliLauncher`,
 * and `.github/actions/setup-db-bridge/{main,post}.mjs` resolve the REAL default on-disk
 * `scripts/instabox/cli.mjs` path (zero `capsuleCliPath` or `PAE_CAPSULE_CLI_PATH` overrides!)
 * and execute `wake-and-lease`, `release-lease`, and `recover` cleanly against a local
 * `127.0.0.1:0` mock InstaBox HTTP server (`0` `node:fs` imports, `0` public IP dials).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import { probePgWireHandshake } from '../../scripts/lib/db-ws-tunnel-client.mjs';
import { runTunnelCliLauncher } from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import {
  withManagedDbTunnel,
  withManagedCloudflaredTunnel
} from '../../scripts/lib/db-managed-tunnel.mjs';
import { BRIDGE_STATE_KEYS } from '../../scripts/lib/setup-db-bridge-action.mjs';
import {
  TEST_API_KEY,
  makeTestApp,
  readTempFileText,
  withTempSyntheticRepo
} from '../helpers/mock-harness.mjs';
import {
  getEphemeralClosedPort,
  startMockPgWireServer
} from '../helpers/ws-db-bridge-test-helpers.mjs';

const silentLogger = { log() {}, warn() {}, error() {} };
const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
const STRICT_LEASE_ID_RE = /^[a-zA-Z0-9_](?:[a-zA-Z0-9_]|-(?=[a-zA-Z0-9_]))*$/;
const isStrictInstaboxLeaseId = (raw) => typeof raw === 'string' && raw.length >= 1 && raw.length <= 64 && STRICT_LEASE_ID_RE.test(raw);

function parseGitHubStateToEnv(rawText) {
  const out = {};
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) out[`STATE_${line.slice(0, eq)}`] = line.slice(eq + 1);
  }
  return out;
}

function runNodeScript(scriptPath, extraEnv) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const mergedEnv = { ...process.env, ...extraEnv };
    delete mergedEnv.PAE_CAPSULE_CLI_PATH;
    const cp = spawn(process.execPath, [scriptPath], {
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cp.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

function startMockInstaboxServer() {
  const state = {
    machineState: 'paused',
    bridgeOpen: false,
    events: [],
    leases: new Map()
  };

  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const method = req.method || 'GET';
        const url = req.url || '/';
        state.events.push({ method, url, body, auth: req.headers['x-api-key'] || '', idemp: req.headers['idempotency-key'] || '' });
        const send = (code, payload) => {
          res.writeHead(code, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify(payload));
        };

        if (method === 'GET' && /^\/v1\/machines\/[^/]+$/.test(url)) {
          return send(200, { state: state.machineState });
        }
        if (method === 'POST' && /^\/v1\/machines\/[^/]+\/resume$/.test(url)) {
          state.machineState = 'running';
          return send(202, { id: 'op_mock_resume_1', state: 'pending' });
        }
        if (method === 'GET' && url.startsWith('/v1/operations/op_mock_resume_1')) {
          return send(200, { id: 'op_mock_resume_1', state: 'succeeded' });
        }
        if (method === 'POST' && /^\/v1\/machines\/[^/]+\/exec$/.test(url)) {
          state.bridgeOpen = true;
          return send(200, { exitCode: 0, stdout: '1\n' });
        }
        const leaseMatch = /^\/v1\/machines\/([^/]+)\/activity-leases\/(.*)$/.exec(url.split('?')[0]);
        if (leaseMatch && (method === 'PUT' || method === 'DELETE')) {
          let leaseId = '';
          try { leaseId = decodeURIComponent(leaseMatch[2]); } catch (_) { leaseId = ''; }
          if (!isStrictInstaboxLeaseId(leaseId)) {
            return send(400, {
              error: {
                code: 'invalid_lease_id',
                message: `Invalid activity lease identifier (${leaseId.length} chars): must be 1..64 ASCII [a-zA-Z0-9_-] without leading/trailing hyphen or --`
              }
            });
          }
          if (method === 'PUT') {
            let parsed = {};
            try { parsed = JSON.parse(body || '{}'); } catch (_) {}
            state.leases.set(leaseId, { active: true, ...parsed });
            return send(200, { ok: true, leaseId });
          }
          state.leases.set(leaseId, { ...(state.leases.get(leaseId) || {}), active: false, released: true });
          return send(200, { ok: true, released: true, leaseId });
        }
        return send(404, { error: { code: 'not_found', url } });
      });
    });
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => {
      srv.off('error', reject);
      resolve({
        port: srv.address().port,
        baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
        state,
        reset(machineState = 'paused', bridgeOpen = false) {
          state.machineState = machineState;
          state.bridgeOpen = bridgeOpen;
          state.events.length = 0;
          state.leases.clear();
        },
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

function startGatedTcpProxy(targetPort, isOpenFn) {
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

describe('InstaBox Capsule Default-Path Subprocess E2E (withManagedDbTunnel, runTunnelCliLauncher & setup-db-bridge)', () => {
  it('1. resolves real on-disk scripts/instabox/cli.mjs for withManagedDbTunnel & runTunnelCliLauncher cold-boot `recover`', async () => {
    const mockIb = await startMockInstaboxServer();
    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
    const managedEntry = path.resolve(process.cwd(), 'scripts', 'lib', 'db-managed-tunnel.mjs');
    let proxy = null;
    let launcherPid = null;

    await withTempSyntheticRepo('pae-capsule-e2e-tun-', {}, async (tmpDir) => {
      try {
        await app.listen({ host: '127.0.0.1', port: 0 });
        proxy = await startGatedTcpProxy(app.server.address().port, () => mockIb.state.bridgeOpen);

        // (a) withManagedCloudflaredTunnel / withManagedDbTunnel (ZERO capsuleCliPath override!)
        mockIb.reset('paused', false);
        assert.equal(withManagedCloudflaredTunnel, withManagedDbTunnel);
        const closedPort1 = await getEphemeralClosedPort();
        const managedCtx = await withManagedDbTunnel(async (ctx) => {
          assert.equal(await probePgWireHandshake('127.0.0.1', ctx.port, 2_000), true);
          return ctx;
        }, {
          port: 0,
          wsReadyTimeoutMs: 250,
          recoverReadyTimeoutMs: 4_000,
          pollIntervalMs: 40,
          probeTimeoutMs: 200,
          wsTunnelOptions: { maxRetries: 0 },
          env: {
            DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort1}/pin_arbitrage`,
            APP_PUBLIC_URL: `http://127.0.0.1:${proxy.port}`,
            API_SECRET_KEY: TEST_API_KEY,
            INSTABOX_API_KEY: 'ibk_real_default_managed',
            INSTABOX_MACHINE_ID: 'm_real_managed',
            INSTABOX_API_BASE_URL: mockIb.baseUrl
          },
          logger: silentLogger
        });

        assert.deepEqual([managedCtx.tunnelSpawned, managedCtx.transport], [true, 'ws_bridge']);
        assert.ok(mockIb.state.events.some((e) => e.method === 'POST' && e.url === '/v1/machines/m_real_managed/resume'));
        assert.ok(mockIb.state.events.some((e) => e.method === 'POST' && e.url === '/v1/machines/m_real_managed/exec'));
        const resumeEvt1 = mockIb.state.events.find((e) => e.url.endsWith('/resume'));
        assert.match(resumeEvt1.idemp, /^ci-wake-m_real_managed-\d+$/);

        // (b) runTunnelCliLauncher (ZERO capsuleCliPath override!) -> spawns detached daemon -> initial probe fails -> runs real cli.mjs recover -> succeeds
        mockIb.reset('paused', false);
        const closedPort2 = await getEphemeralClosedPort();
        const pidFile = path.join(tmpDir, 'launcher.pid');
        const logFile = path.join(tmpDir, 'launcher.log');
        const cliRes = await runTunnelCliLauncher({
          entryScriptPath: managedEntry,
          argv: [],
          env: {
            DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort2}/pin_arbitrage`,
            APP_PUBLIC_URL: `http://127.0.0.1:${proxy.port}`,
            API_SECRET_KEY: TEST_API_KEY,
            INSTABOX_API_KEY: 'ibk_real_default_cli',
            INSTABOX_MACHINE_ID: 'm_real_cli',
            INSTABOX_API_BASE_URL: mockIb.baseUrl,
            PAE_TUNNEL_PID_FILE: pidFile,
            PAE_TUNNEL_LOG_FILE: logFile,
            PAE_TUNNEL_PROBE_ATTEMPTS: '2',
            PAE_TUNNEL_PROBE_DELAY_MS: '50',
            PAE_TUNNEL_PROBE_TIMEOUT_MS: '250',
            PAE_WS_MAX_RETRIES: '0',
            CF_ACCESS_CLIENT_ID: '',
            CF_ACCESS_CLIENT_SECRET: ''
          },
          logger: silentLogger
        });

        assert.equal(cliRes.exitCode, 0, `runTunnelCliLauncher recovery failed: ${JSON.stringify(cliRes)}`);
        launcherPid = cliRes.pid;
        assert.ok(Number.isInteger(launcherPid) && launcherPid > 0 && isPidAlive(launcherPid));
        assert.equal(await probePgWireHandshake('127.0.0.1', closedPort2, 2_000), true);
        assert.ok(mockIb.state.events.some((e) => e.method === 'POST' && e.url === '/v1/machines/m_real_cli/resume'));
        assert.ok(mockIb.state.events.some((e) => e.method === 'POST' && e.url === '/v1/machines/m_real_cli/exec'));
      } finally {
        if (launcherPid) {
          try { process.kill(launcherPid, 'SIGTERM'); } catch (_) {}
          for (let i = 0; i < 20 && isPidAlive(launcherPid); i++) await new Promise((r) => setTimeout(r, 40));
        }
        if (proxy) await proxy.close();
        await app.close();
        await mockPg.close();
        await mockIb.close();
      }
    });
  });

  it('2. executes real .github/actions/setup-db-bridge/{main,post}.mjs resolving default scripts/instabox/cli.mjs for wake-and-lease, release-lease & skip-wakeup recover', async () => {
    const mainScript = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'main.mjs');
    const postScript = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'post.mjs');
    const mockIb = await startMockInstaboxServer();
    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
    const livePids = new Set();
    let proxy = null;

    await withTempSyntheticRepo('pae-capsule-e2e-act-', {}, async (tmpDir) => {
      try {
        await app.listen({ host: '127.0.0.1', port: 0 });
        proxy = await startGatedTcpProxy(app.server.address().port, () => mockIb.state.bridgeOpen);

        // (a) Stage 0 (`INPUT_SKIP-WAKEUP=false`): real wake-and-lease -> GITHUB_STATE -> WS daemon -> post.mjs kills daemon & runs real release-lease!
        mockIb.reset('paused', false);
        const portStage0 = await getEphemeralClosedPort();
        const stateStage0 = path.join(tmpDir, 'stage0.state');
        const pidStage0 = path.join(tmpDir, 'stage0.pid');
        const mainStage0 = await runNodeScript(mainScript, {
          GITHUB_STATE: stateStage0,
          GITHUB_RUN_ID: '7701',
          INSTABOX_API_BASE_URL: mockIb.baseUrl,
          'INPUT_SKIP-WAKEUP': 'false',
          'INPUT_APP-PUBLIC-URL': `http://127.0.0.1:${proxy.port}`,
          'INPUT_API-SECRET-KEY': TEST_API_KEY,
          'INPUT_INSTABOX-API-KEY': 'ibk_stage0_e2e_secret',
          'INPUT_MACHINE-ID': 'm_stage0_e2e',
          'INPUT_LEASE-LABEL': 'stage0-dispatch',
          DATABASE_URL: `postgresql://pg:stage0_pw@127.0.0.1:${portStage0}/pin_arbitrage`,
          PAE_TUNNEL_PID_FILE: pidStage0,
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'stage0.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '10',
          PAE_TUNNEL_PROBE_DELAY_MS: '60',
          CF_ACCESS_CLIENT_ID: '',
          CF_ACCESS_CLIENT_SECRET: ''
        });
        assert.equal(mainStage0.code, 0, `Stage 0 main.mjs failed:\n${mainStage0.stdout}\n${mainStage0.stderr}`);

        const stateText0 = await readTempFileText(stateStage0);
        assert.equal(stateText0.includes('ibk_stage0_e2e_secret') || stateText0.includes(TEST_API_KEY), false);
        const stateEnv0 = parseGitHubStateToEnv(stateText0);
        const leaseId0 = stateEnv0[`STATE_${BRIDGE_STATE_KEYS.leaseId}`];
        const daemonPid0 = Number(stateEnv0[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
        livePids.add(daemonPid0);

        assert.ok(leaseId0 && isStrictInstaboxLeaseId(leaseId0) && leaseId0.startsWith('pae-stage0-dispatch-r7701-'), `Expected valid 1..64 capsule leaseId, got ${leaseId0}`);
        assert.equal(mockIb.state.leases.get(leaseId0)?.active, true);
        assert.ok(Number.isInteger(daemonPid0) && daemonPid0 > 0 && isPidAlive(daemonPid0));
        assert.equal(await probePgWireHandshake('127.0.0.1', portStage0, 2_000), true);

        const postStage0 = await runNodeScript(postScript, {
          ...stateEnv0,
          'INPUT_INSTABOX-API-KEY': 'ibk_stage0_e2e_secret',
          'INPUT_MACHINE-ID': 'm_stage0_e2e'
        });
        assert.equal(postStage0.code, 0, `Stage 0 post.mjs failed:\n${postStage0.stdout}\n${postStage0.stderr}`);
        for (let i = 0; i < 20 && isPidAlive(daemonPid0); i++) await new Promise((r) => setTimeout(r, 40));
        assert.equal(isPidAlive(daemonPid0), false);
        livePids.delete(daemonPid0);
        await assert.rejects(() => readTempFileText(pidStage0));
        assert.equal(mockIb.state.leases.get(leaseId0)?.released, true, 'post.mjs must invoke real release-lease DELETE endpoint');
        assert.ok(mockIb.state.events.some((e) => e.method === 'DELETE' && e.url.includes(`/activity-leases/${encodeURIComponent(leaseId0)}`)));

        // (b) Worker shard (`INPUT_SKIP-WAKEUP=true`) with bridge ALREADY healthy -> tunnel-first, then strictly 1 `acquire-lease` PUT (`{ ttlSeconds }`, 0 GET/resume/exec) + `post.mjs` `release-lease` DELETE!
        mockIb.reset('running', true);
        const portFast = await getEphemeralClosedPort();
        const stateFast = path.join(tmpDir, 'fast.state');
        const mainFast = await runNodeScript(mainScript, {
          GITHUB_STATE: stateFast,
          INSTABOX_API_BASE_URL: mockIb.baseUrl,
          'INPUT_SKIP-WAKEUP': 'true',
          'INPUT_APP-PUBLIC-URL': `http://127.0.0.1:${proxy.port}`,
          'INPUT_API-SECRET-KEY': TEST_API_KEY,
          'INPUT_INSTABOX-API-KEY': 'ibk_fast_worker',
          'INPUT_MACHINE-ID': 'm_fast_worker',
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${portFast}/pin_arbitrage`,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'fast.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'fast.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '10',
          PAE_TUNNEL_PROBE_DELAY_MS: '60',
          CF_ACCESS_CLIENT_ID: '',
          CF_ACCESS_CLIENT_SECRET: ''
        });
        assert.equal(mainFast.code, 0, `Worker fast path failed: ${mainFast.stderr}`);
        const stateEnvFast = parseGitHubStateToEnv(await readTempFileText(stateFast));
        const pidFast = Number(stateEnvFast[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
        const leaseIdFast = stateEnvFast[`STATE_${BRIDGE_STATE_KEYS.leaseId}`];
        livePids.add(pidFast);
        assert.ok(leaseIdFast && isStrictInstaboxLeaseId(leaseIdFast), `Expected valid 1..64 post-tunnel acquire-lease ID, got ${leaseIdFast}`);
        assert.equal(mockIb.state.events.length, 1, 'Healthy skip-wakeup worker shard must issue strictly 1 post-tunnel acquire-lease PUT (0 GET/resume/exec)');
        assert.deepEqual([mockIb.state.events[0].method, mockIb.state.events[0].url], [
          'PUT',
          `/v1/machines/m_fast_worker/activity-leases/${encodeURIComponent(leaseIdFast)}`
        ]);
        assert.deepEqual(JSON.parse(mockIb.state.events[0].body), { ttlSeconds: 3600 });
        assert.equal(mockIb.state.leases.get(leaseIdFast)?.active, true);
        const postFast = await runNodeScript(postScript, { ...stateEnvFast, 'INPUT_INSTABOX-API-KEY': 'ibk_fast_worker', 'INPUT_MACHINE-ID': 'm_fast_worker' });
        assert.equal(postFast.code, 0);
        for (let i = 0; i < 20 && isPidAlive(pidFast); i++) await new Promise((r) => setTimeout(r, 40));
        assert.equal(isPidAlive(pidFast), false);
        livePids.delete(pidFast);
        assert.equal(mockIb.state.events.length, 2);
        assert.deepEqual([mockIb.state.events[1].method, mockIb.state.events[1].url], [
          'DELETE',
          `/v1/machines/m_fast_worker/activity-leases/${encodeURIComponent(leaseIdFast)}`
        ]);
        assert.equal(mockIb.state.leases.get(leaseIdFast)?.released, true);

        // (c) Worker shard (`INPUT_SKIP-WAKEUP=true`) with bridge sleeping -> falls back to real `cli.mjs recover`!
        mockIb.reset('paused', false);
        const portRec = await getEphemeralClosedPort();
        const stateRec = path.join(tmpDir, 'rec.state');
        const mainRec = await runNodeScript(mainScript, {
          GITHUB_STATE: stateRec,
          INSTABOX_API_BASE_URL: mockIb.baseUrl,
          'INPUT_SKIP-WAKEUP': 'true',
          'INPUT_APP-PUBLIC-URL': `http://127.0.0.1:${proxy.port}`,
          'INPUT_API-SECRET-KEY': TEST_API_KEY,
          'INPUT_INSTABOX-API-KEY': 'ibk_rec_worker',
          'INPUT_MACHINE-ID': 'm_rec_worker',
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${portRec}/pin_arbitrage`,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'rec.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'rec.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '2',
          PAE_TUNNEL_PROBE_DELAY_MS: '50',
          PAE_TUNNEL_PROBE_TIMEOUT_MS: '250',
          PAE_WS_MAX_RETRIES: '0',
          CF_ACCESS_CLIENT_ID: '',
          CF_ACCESS_CLIENT_SECRET: ''
        });
        assert.equal(mainRec.code, 0, `Worker cold-boot recover failed:\n${mainRec.stdout}\n${mainRec.stderr}`);
        const stateEnvRec = parseGitHubStateToEnv(await readTempFileText(stateRec));
        const pidRec = Number(stateEnvRec[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]);
        livePids.add(pidRec);
        assert.ok(mockIb.state.events.some((e) => e.method === 'POST' && e.url === '/v1/machines/m_rec_worker/resume'));
        assert.ok(mockIb.state.events.some((e) => e.method === 'POST' && e.url === '/v1/machines/m_rec_worker/exec'));
        const postRec = await runNodeScript(postScript, { ...stateEnvRec });
        assert.equal(postRec.code, 0);
        for (let i = 0; i < 20 && isPidAlive(pidRec); i++) await new Promise((r) => setTimeout(r, 40));
        assert.equal(isPidAlive(pidRec), false);
        livePids.delete(pidRec);
      } finally {
        for (const pid of livePids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
        if (proxy) await proxy.close();
        await app.close();
        await mockPg.close();
        await mockIb.close();
      }
    });
  });
});
