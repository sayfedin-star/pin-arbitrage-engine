/**
 * tests/helpers/ws-db-bridge-cli-tests.mjs
 *
 * Modular offline behavioral tests for 3-tier transport resolution, single-exec cold-boot
 * PG16 + :3000/api/health probe, in-process WS bridge, and zero-arg CLI daemon lifecycle.
 * Zero node:fs imports, zero public-IP dials.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';

import { computeWebSocketAcceptKey } from '../../src/lib/ws-frame-codec.mjs';
import {
  DB_BRIDGE_PATH,
  isForbiddenBrowserUpgrade,
  attachDbWsBridge
} from '../../src/http/db-ws-bridge.mjs';
import {
  probePgWireHandshake,
  createDbWsTunnelServer,
  isLoopbackHost,
  isLoopbackDatabaseUrl,
  parseDatabaseTarget,
  resolveDbBridgeWsUrl,
  redactTunnelSecrets
} from '../../scripts/lib/db-ws-tunnel-client.mjs';
import { resolveTunnelTransportTier } from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import {
  probeInstaBoxPostgresReady,
  withManagedCloudflaredTunnel
} from '../../scripts/lib/taxonomy-harvester-tunnel.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, makeTestApp, readTempFileText, withTempSyntheticRepo } from './mock-harness.mjs';
import { getEphemeralClosedPort, startMockPgWireServer } from './ws-db-bridge-test-helpers.mjs';

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

function runZeroArgCli(scriptPath, extraEnv) {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const cp = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cp.stdout.on('data', (c) => { out += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { err += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('exit', (code) => resolve({ code, out, err }));
  });
}

export async function runBridgeHardeningRegressionTests() {
  // Mixed-case Origin / Sec-Fetch guard parity
  assert.equal(isForbiddenBrowserUpgrade({ headers: { origin: 'https://a.test' } }), true);
  assert.equal(isForbiddenBrowserUpgrade({ headers: { Origin: 'https://evil.example' } }), true);
  assert.equal(isForbiddenBrowserUpgrade({ headers: { ORIGIN: 'https://evil.example' } }), true);
  assert.equal(isForbiddenBrowserUpgrade({ headers: { 'Sec-Fetch-Mode': 'websocket' } }), true);
  assert.equal(isForbiddenBrowserUpgrade({ headers: { 'x-api-key': TEST_API_KEY } }), false);

  // Socket error-listener regression: early rejectUpgrade & failPreUpgrade EPIPE must never throw uncaught error
  const fakeSrv = new EventEmitter();
  const deadErrPort = await getEphemeralClosedPort();
  const bridgeCtrl = attachDbWsBridge(fakeSrv, {
    env: { API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN },
    pgHost: '127.0.0.1',
    pgPort: deadErrPort
  });
  const makeFakeSock = () => {
    const s = new EventEmitter();
    s.destroyed = false;
    s.writable = true;
    s.pause = () => s;
    s.destroy = () => { s.destroyed = true; s.emit('close'); };
    s.end = (_d, cb) => { s.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' })); cb?.(); };
    return s;
  };
  const sEarly = makeFakeSock();
  assert.doesNotThrow(() => fakeSrv.emit('upgrade', { method: 'GET', url: DB_BRIDGE_PATH, headers: {} }, sEarly, Buffer.alloc(0)));
  assert.ok(sEarly.listenerCount('error') >= 1);
  const sPre503 = makeFakeSock();
  fakeSrv.emit('upgrade', {
    method: 'GET',
    url: DB_BRIDGE_PATH,
    headers: { 'x-api-key': TEST_API_KEY, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }
  }, sPre503, Buffer.alloc(0));
  await waitMs(80);
  assert.ok(sPre503.listenerCount('error') >= 1 && sPre503.destroyed);
  assert.equal(bridgeCtrl.getActiveCount(), 0);
  bridgeCtrl.detach();

  // Immediate EOF after HTTP 101 & TLS IP-literal dial (zero DEP0123 IP-SNI warnings)
  const eof101Srv = net.createServer((down) => {
    down.once('data', (raw) => {
      const km = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(raw.toString('latin1'));
      const acc = computeWebSocketAcceptKey((km?.[1] || '').trim());
      down.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
    });
  });
  await new Promise((r) => eof101Srv.listen({ host: '127.0.0.1', port: 0 }, r));
  const eofTunnel = await createDbWsTunnelServer({
    host: '127.0.0.1', port: 0, appPublicUrl: `http://127.0.0.1:${eof101Srv.address().port}`, apiSecretKey: TEST_API_KEY, maxRetries: 0
  });
  const warnings = [];
  const onWarn = (w) => warnings.push(String(w?.code || w?.message || w));
  process.on('warning', onWarn);
  const deadTlsPort = await getEphemeralClosedPort();
  const tlsIpTunnel = await createDbWsTunnelServer({
    host: '127.0.0.1', port: 0, appPublicUrl: `https://127.0.0.1:${deadTlsPort}`, apiSecretKey: TEST_API_KEY, maxRetries: 0, connectTimeoutMs: 250, rejectUnauthorized: false
  });
  try {
    assert.equal(await probePgWireHandshake('127.0.0.1', eofTunnel.port, 1_000), false);
    await waitMs(40);
    assert.equal(eofTunnel.getActiveConnections(), 0);
    assert.equal(await probePgWireHandshake('127.0.0.1', tlsIpTunnel.port, 500), false);
    assert.equal(warnings.some((w) => w.includes('DEP0123')), false, 'IP-literal TLS dial must NOT emit DEP0123 SNI warning');
  } finally {
    process.off('warning', onWarn);
    await tlsIpTunnel.close();
    await eofTunnel.close();
    await new Promise((r) => eof101Srv.close(r));
  }
}

export async function runTunnelTierColdBootAndCliTests() {
  assert.deepEqual(
    ['127.0.0.1', '127.10.20.30', 'localhost', '::1', '[::1]', 'db.example.com'].map((h) => isLoopbackHost(h)),
    [true, true, true, true, true, false]
  );
  assert.equal(isLoopbackDatabaseUrl('postgresql://u:p@127.0.0.1:5432/db'), true);
  assert.equal(isLoopbackDatabaseUrl('postgresql://u:p@[::1]:5432/db'), true);
  assert.equal(isLoopbackDatabaseUrl('postgresql://u:p@db.internal.example:5432/db'), false);
  assert.equal(isLoopbackDatabaseUrl(''), false);
  assert.deepEqual(parseDatabaseTarget('postgresql://u:p@127.0.0.1:5544/db'), { host: '127.0.0.1', port: 5544 });
  assert.equal(resolveDbBridgeWsUrl('https://app.hymum.com').useTls, true);
  assert.equal(redactTunnelSecrets('err postgresql://pg:supersecret@127.0.0.1:5432/db x-api-key=tok_999').includes('supersecret'), false);

  assert.equal(resolveTunnelTransportTier({ env: { CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'sec' } }).tier, 'cf_access');
  assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/d', APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'k' } }).tier, 'ws_bridge');
  assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/d' } }).tier, 'unconfigured_loopback');
  assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgresql://u:p@pg.vps.example:5432/d' } }).tier, 'direct');
  assert.equal(resolveTunnelTransportTier({ env: {} }).tier, 'direct');

  // Single-exec cold-boot probe checks PG16 + local :3000/api/health 200 loop inside 1 /exec call
  let execPayload = null;
  let execCalls = 0;
  const probeRes = await probeInstaBoxPostgresReady({
    apiKey: 'ib_cold_boot_key',
    machineId: 'm_cold_boot',
    fetchImpl: async (_u, init) => {
      execCalls += 1;
      execPayload = JSON.parse(String(init.body || '{}'));
      return new Response(JSON.stringify({ exitCode: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  assert.deepEqual([probeRes.ready, execCalls], [true, 1]);
  const cmd = execPayload.argv.join(' ');
  assert.match(cmd, /docker exec pae-postgres pg_isready -U postgres -d pin_arbitrage/);
  assert.match(cmd, /SELECT 1;/);
  assert.match(cmd, /http:\/\/127\.0\.0\.1:3000\/api\/health/);
  assert.match(cmd, /200/);

  // withManagedCloudflaredTunnel: Tier 2 in-process WS bridge + fail-closed loopback + pre-check reuse
  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  let daemonPid = null;
  await withTempSyntheticRepo('pae-ws-cli-', {}, async (tmpDir) => {
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appUrl = `http://127.0.0.1:${app.server.address().port}`;

      const closedPort = await getEphemeralClosedPort();
      await assert.rejects(
        () => withManagedCloudflaredTunnel(async () => 'nope', {
          env: { DATABASE_URL: `postgresql://pg:hide_this_pw@127.0.0.1:${closedPort}/db` }
        }),
        (err) => /loopback/i.test(err.message) && !err.message.includes('hide_this_pw')
      );

      const reused = await withManagedCloudflaredTunnel(async (ctx) => ctx, {
        env: { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${mockPg.port}/db` }
      });
      assert.deepEqual(reused, { tunnelSpawned: false, reusedExisting: true, pid: null });

      let inProcPort = 0;
      const tier2Ctx = await withManagedCloudflaredTunnel(async (ctx) => {
        inProcPort = ctx.port;
        assert.equal(await probePgWireHandshake('127.0.0.1', ctx.port, 2_000), true);
        return ctx;
      }, {
        port: 0,
        env: {
          DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5432/db',
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY
        }
      });
      assert.equal(tier2Ctx.tunnelSpawned, true);
      assert.equal(tier2Ctx.transport, 'ws_bridge');
      assert.equal(await probePgWireHandshake('127.0.0.1', inProcPort, 300), false, 'In-process WS bridge must close in finally');

      // Zero-arg CLI launcher spawns detached daemon, verifies PG SSL handshake & writes PID file
      const cliPort = await getEphemeralClosedPort();
      const pidFile = path.join(tmpDir, 'tunnel.pid');
      const logFile = path.join(tmpDir, 'tunnel.log');
      const scriptPath = path.resolve(process.cwd(), 'scripts', 'lib', 'taxonomy-harvester-tunnel.mjs');

      const cliOk = await runZeroArgCli(scriptPath, {
        DATABASE_URL: `postgresql://pg:cli_secret_pw@127.0.0.1:${cliPort}/db`,
        APP_PUBLIC_URL: appUrl,
        API_SECRET_KEY: TEST_API_KEY,
        RUNNER_TRACKING_ID: 'gha-raw-track-strip-me',
        GITHUB_RUNNER_TRACKING_ID: 'gha-track-strip-me',
        PAE_TUNNEL_PID_FILE: pidFile,
        PAE_TUNNEL_LOG_FILE: logFile,
        PAE_TUNNEL_PROBE_ATTEMPTS: '10',
        PAE_TUNNEL_PROBE_DELAY_MS: '100',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: '',
        INSTABOX_API_KEY: '',
        IB_API_KEY: ''
      });
      assert.equal(cliOk.code, 0, `Zero-arg CLI failed: ${cliOk.err}\n${cliOk.out}`);
      daemonPid = Number((await readTempFileText(pidFile)).trim());
      assert.ok(Number.isInteger(daemonPid) && daemonPid > 0, 'PID file must contain detached daemon PID');
      assert.equal(await probePgWireHandshake('127.0.0.1', cliPort, 2_000), true, 'Detached CLI daemon must serve PG SSL handshake');
      const daemonLog = await readTempFileText(logFile);
      assert.equal(daemonLog.includes(TEST_API_KEY), false, 'Daemon log must NEVER leak API_SECRET_KEY');

      // Terminate detached daemon and verify fail-closed exit 1 + PID cleanup when bridge unreachable
      try { process.kill(daemonPid, 'SIGTERM'); } catch (_) {}
      daemonPid = null;
      await waitMs(100);

      const badPort = await getEphemeralClosedPort();
      const badBridgePort = await getEphemeralClosedPort();
      const failPidFile = path.join(tmpDir, 'fail.pid');
      const failLogFile = path.join(tmpDir, 'fail.log');
      const cliFail = await runZeroArgCli(scriptPath, {
        DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${badPort}/db`,
        APP_PUBLIC_URL: `http://127.0.0.1:${badBridgePort}`,
        API_SECRET_KEY: TEST_API_KEY,
        PAE_TUNNEL_PID_FILE: failPidFile,
        PAE_TUNNEL_LOG_FILE: failLogFile,
        PAE_TUNNEL_PROBE_ATTEMPTS: '2',
        PAE_TUNNEL_PROBE_DELAY_MS: '40',
        PAE_TUNNEL_PROBE_TIMEOUT_MS: '150',
        PAE_WS_MAX_RETRIES: '0',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: '',
        INSTABOX_API_KEY: '',
        IB_API_KEY: ''
      });
      assert.equal(cliFail.code, 1, 'Unreachable bridge must fail closed with exit 1');
      await assert.rejects(() => readTempFileText(failPidFile), 'Failed CLI launch must remove PID file');
    } finally {
      if (daemonPid) { try { process.kill(daemonPid, 'SIGTERM'); } catch (_) {} }
      await app.close();
      await mockPg.close();
    }
  });
}
