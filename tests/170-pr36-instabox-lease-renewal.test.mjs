/**
 * tests/170-pr36-instabox-lease-renewal.test.mjs
 *
 * PR #36 Track C Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  1. Defaults (30-min = 1_800_000 ms interval, 3600s clamped TTL), unsafe URL rejection,
 *     and PR #35 strict allowlisted child env hygiene in `buildWsDaemonEnv`.
 *  2. Deterministic controller tests (`startDaemonLeaseRenewal`): overlap prevention, bounded
 *     retry/backoff recovery on transient 503 & 429 Retry-After, non-retryable 401 handling,
 *     redacted warnings, `.unref()` timer, and instant `AbortController` teardown (including
 *     aborting a real hung child subprocess & retry backoff sleep).
 *  3. Real subprocess E2E via `.github/actions/setup-db-bridge/{main,post}.mjs` and canonical
 *     `scripts/instabox/cli.mjs` (`lease.mjs` SSOT) for Stage 0 (`skip-wakeup: false`),
 *     worker shards (`skip-wakeup: true` deferred handoff), and 429 fail-open disarming.
 *  4. Bare-Node closure (`0` `scripts/instabox/` AST imports) & full DAG/LOC/LF/BOM gate.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { isBuiltin } from 'node:module';

import {
  buildWsDaemonEnv,
  extractDaemonLeaseRenewalConfig,
  writeLeaseHandoffFile
} from '../scripts/lib/db-tunnel-env-allowlist.mjs';
import { startDaemonLeaseRenewal } from '../scripts/lib/db-tunnel-lease-renewer.mjs';
import { probePgWireHandshake } from '../scripts/lib/db-ws-tunnel-client.mjs';
import { BRIDGE_STATE_KEYS } from '../scripts/lib/setup-db-bridge-helpers.mjs';
import { inspectStaticImportClosure, verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { TEST_API_KEY, makeTestApp, readTempFileText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';
import { isPidAlive, parseGitHubStateToEnv, runNodeScript, waitForPidExit } from './helpers/setup-db-bridge-e2e-tests.mjs';
import { getEphemeralClosedPort, startMockPgWireServer } from './helpers/ws-db-bridge-test-helpers.mjs';

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
const MAIN_SCRIPT = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'main.mjs');
const POST_SCRIPT = path.resolve(process.cwd(), '.github', 'actions', 'setup-db-bridge', 'post.mjs');

const FORBIDDEN_AMBIENT_SECRETS = Object.freeze({
  DATABASE_URL: 'postgresql://pae_admin:TopDbPass99@127.0.0.1:5432/pae',
  IB_API_KEY: 'ibk_legacy_must_not_leak', IB_MACHINE_ID: 'm_legacy_must_not_leak',
  COOKIE_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  COOKIE_ENCRYPTION_KEY_PREV: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  CF_ACCESS_CLIENT_ID: 'cf_id_forbidden', CF_ACCESS_CLIENT_SECRET: 'cf_secret_forbidden',
  GITHUB_TOKEN: 'ghs_forbidden_token_1234567890', GITHUB_PAT: 'github_pat_forbidden_1234567890',
  GH_TOKEN: 'ghp_forbidden_gh_1234567890', SHIELD_PIN: '998877', SESSION_HMAC_SECRET: 'hmac_forbidden_99',
  VPS_SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_BODY\n-----END OPENSSH PRIVATE KEY-----',
  VPS_DEPLOY_HOOK_URL: 'https://deploy.internal.example/hook?token=hook_99',
  PINTEREST_COOKIE: '_pinterest_sess=cookie_forbidden_99', PINTEREST_COOKIE_ENC: 'enc:v1:iv99:tag99:ct99',
  RUNNER_TRACKING_ID: 'track_raw_forbidden', GITHUB_RUNNER_TRACKING_ID: 'track_gh_forbidden',
  GITHUB_STATE: '/tmp/gh-state-forbidden', 'INPUT_INSTABOX-API-KEY': 'ibk_input_forbidden',
  TEST_CAPSULE_MARKER: '/tmp/test-marker-prod-forbidden', TEST_CAPSULE_LOG: '/tmp/test-log-prod-forbidden'
});

function startMockInstaboxLeaseServer() {
  const state = { puts: [], deletes: [], putQueue: [], defaultPutStatus: 200 };
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const method = req.method || 'GET';
        const pathname = String(req.url || '/').split('?')[0];
        const send = (code, payload, headers = {}) => {
          res.writeHead(code, { 'content-type': 'application/json', connection: 'close', ...headers });
          res.end(JSON.stringify(payload));
        };
        if (method === 'GET' && /^\/v1\/machines\/[^/]+$/.test(pathname)) return send(200, { state: 'running' });
        if (method === 'POST' && /^\/v1\/machines\/[^/]+\/exec$/.test(pathname)) return send(200, { exitCode: 0, stdout: '1\n' });
        const m = /^\/v1\/machines\/([^/]+)\/activity-leases\/([^/]+)$/.exec(pathname);
        if (m && method === 'PUT') {
          let parsed = {};
          try { parsed = JSON.parse(body || '{}'); } catch (_) {}
          const next = state.putQueue.length > 0 ? state.putQueue.shift() : { status: state.defaultPutStatus };
          const status = next.status ?? 200;
          state.puts.push({ machineId: decodeURIComponent(m[1]), leaseId: decodeURIComponent(m[2]), body: parsed, status });
          if (status !== 200) return send(status, next.body || { error: next.error || `mock_http_${status}` }, next.headers || {});
          return send(200, { ok: true, leaseId: decodeURIComponent(m[2]), ttlSeconds: parsed.ttlSeconds ?? 3600 });
        }
        if (m && method === 'DELETE') {
          state.deletes.push({ machineId: decodeURIComponent(m[1]), leaseId: decodeURIComponent(m[2]) });
          return send(200, { ok: true, released: true });
        }
        return send(404, { error: 'not_found', pathname });
      });
    });
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => {
      srv.off('error', reject);
      resolve({
        baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
        state,
        reset(defaultPutStatus = 200) { state.puts.length = 0; state.deletes.length = 0; state.putQueue.length = 0; state.defaultPutStatus = defaultPutStatus; },
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

async function waitUntil(pred, timeoutMs = 6_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await waitMs(stepMs);
  }
  return Boolean(await pred());
}

describe('170.1 PR #36 Track C — Defaults, URL Safety & Allowlisted Daemon Env Hygiene', () => {
  it('enforces 30-min default interval, TTL clamping [60,3600], safe URL validation & minimal allowlisted daemon env', () => {
    const baseOpts = { host: '127.0.0.1', port: 5432, appPublicUrl: 'https://app.hymum.com', apiSecretKey: 'ws_sec_99' };

    const inactiveEnv = buildWsDaemonEnv({
      ...FORBIDDEN_AMBIENT_SECRETS, PATH: '/usr/bin', TZ: 'UTC',
      INSTABOX_API_KEY: 'ibk_ambient_must_not_pass', INSTABOX_MACHINE_ID: 'm_ambient',
      INSTABOX_LEASE_ID: 'lease_ambient', INSTABOX_API_BASE_URL: 'https://api.instabox.sh/v1'
    }, baseOpts);
    assert.deepEqual([inactiveEnv.PAE_WS_TUNNEL_DAEMON, inactiveEnv.API_SECRET_KEY, inactiveEnv.TZ], ['1', 'ws_sec_99', 'UTC']);
    for (const k of [...Object.keys(FORBIDDEN_AMBIENT_SECRETS), 'INSTABOX_API_KEY', 'INSTABOX_MACHINE_ID', 'INSTABOX_LEASE_ID', 'INSTABOX_API_BASE_URL', 'PAE_LEASE_RENEW_ENABLED']) {
      assert.equal(Object.prototype.hasOwnProperty.call(inactiveEnv, k), false, `Inactive daemon env leaked ${k}`);
    }
    assert.equal(extractDaemonLeaseRenewalConfig(inactiveEnv), null);

    const activeEnv = buildWsDaemonEnv({
      ...FORBIDDEN_AMBIENT_SECRETS, PATH: '/usr/bin', PAE_LEASE_RENEW_ENABLED: '1',
      INSTABOX_API_KEY: 'ibk_active_daemon_key', INSTABOX_MACHINE_ID: 'm_active_1',
      INSTABOX_LEASE_ID: 'pae-active-lease-1', INSTABOX_API_BASE_URL: 'https://api.instabox.sh/v1',
      INSTABOX_LEASE_TTL_SECONDS: '7200', PAE_WS_MAX_RETRIES: '4'
    }, baseOpts);
    for (const forbidden of Object.keys(FORBIDDEN_AMBIENT_SECRETS)) {
      assert.equal(Object.prototype.hasOwnProperty.call(activeEnv, forbidden), false, `Active daemon env leaked ${forbidden}`);
    }
    assert.deepEqual(
      [activeEnv.PAE_LEASE_RENEW_ENABLED, activeEnv.INSTABOX_API_KEY, activeEnv.INSTABOX_MACHINE_ID, activeEnv.INSTABOX_LEASE_ID, activeEnv.INSTABOX_API_BASE_URL, activeEnv.PAE_WS_MAX_RETRIES],
      ['1', 'ibk_active_daemon_key', 'm_active_1', 'pae-active-lease-1', 'https://api.instabox.sh/v1', '4']
    );

    const cfg = extractDaemonLeaseRenewalConfig(activeEnv);
    assert.deepEqual(
      [cfg.intervalMs, cfg.ttlSeconds, cfg.maxRetries, cfg.retryBaseDelayMs, cfg.maxRetryDelayMs, cfg.timeoutMs, cfg.includeTestHarness],
      [1_800_000, 3_600, 2, 5_000, 60_000, 15_000, false]
    );

    const clampedCfg = extractDaemonLeaseRenewalConfig({
      PAE_LEASE_RENEW_ENABLED: '1', INSTABOX_API_KEY: 'ibk_c', INSTABOX_MACHINE_ID: 'm_c',
      INSTABOX_LEASE_ID: 'l_c', INSTABOX_LEASE_TTL_SECONDS: '15', PAE_LEASE_RENEW_INTERVAL_MS: '999999999999'
    });
    assert.deepEqual([clampedCfg.ttlSeconds, clampedCfg.intervalMs], [60, 2_147_483_647]);

    for (const badUrl of ['http://api.instabox.sh/v1', 'https://u99:UrlPass99@api.instabox.sh/v1']) {
      const warns = [];
      const ctrl = startDaemonLeaseRenewal({
        apiKey: 'ibk_safe_url_secret_99', machineId: 'm_safe', leaseId: 'lease-safe', apiBaseUrl: badUrl,
        logger: { log() {}, warn: (m) => warns.push(m) }
      });
      assert.equal(ctrl, null);
      assert.equal(warns.length, 1);
      assert.equal(warns[0].includes('UrlPass99') || warns[0].includes('ibk_safe_url_secret_99'), false);
    }
  });
});

describe('170.2 PR #36 Track C — Overlap Guard, Transient Retry Recovery, Redaction & Clean Teardown', () => {
  it('prevents overlaps, recovers on 503/429 Retry-After, redacts all secrets, unrefs timer & aborts cleanly on stop()', async () => {
    const warns = [];
    const logger = { log() {}, warn: (m) => warns.push(m) };

    // 1. Overlap prevention + .unref() + clearInterval
    let [unrefCalled, clearedHandle, concurrent, maxConcurrent] = [false, null, 0, 0];
    let releaseSlow = null;
    const fakeHandle = { unref() { unrefCalled = true; } };
    const overlapCtrl = startDaemonLeaseRenewal({
      apiKey: 'ibk_overlap_secret_11', machineId: 'm_ov', leaseId: 'lease-ov-1', ttlSeconds: 3600, intervalMs: 1_800_000,
      setIntervalFn: () => fakeHandle, clearIntervalFn: (h) => { clearedHandle = h; },
      renewFn: async ({ leaseId, ttlSeconds }) => {
        concurrent += 1;
        if (concurrent > maxConcurrent) maxConcurrent = concurrent;
        await new Promise((r) => { releaseSlow = r; });
        concurrent -= 1;
        return { ok: true, active: true, leaseId, ttlSeconds, httpStatus: 200 };
      },
      logger
    });
    assert.deepEqual([overlapCtrl.intervalMs, overlapCtrl.ttlSeconds, unrefCalled], [1_800_000, 3600, true]);
    const p1 = overlapCtrl.runTick();
    assert.equal(overlapCtrl.isInFlight, true);
    assert.deepEqual([(await overlapCtrl.runTick()).reason, (await overlapCtrl.runTick()).reason], ['in_flight', 'in_flight']);
    releaseSlow();
    const r1 = await p1;
    assert.deepEqual([r1.ok, r1.leaseId, maxConcurrent, overlapCtrl.getStats().skippedOverlaps, overlapCtrl.getStats().successes], [true, 'lease-ov-1', 1, 2, 1]);
    overlapCtrl.stop();
    assert.deepEqual([overlapCtrl.isStopped, clearedHandle === fakeHandle, (await overlapCtrl.runTick()).reason], [true, true, 'stopped']);

    // 2. Bounded retry/backoff recovery on transient 503 -> 429 (Retry-After) -> 200
    const retryDelays = [];
    let attemptNum = 0;
    const retryCtrl = startDaemonLeaseRenewal({
      apiKey: 'raw_custom_secret_key_8899', machineId: 'm_ret', leaseId: 'lease-ret-1',
      autoStart: false, maxRetries: 2, retryBaseDelayMs: 10, maxRetryDelayMs: 500,
      sleepFn: async (ms) => { retryDelays.push(ms); },
      renewFn: async ({ leaseId }) => {
        attemptNum += 1;
        if (attemptNum === 1) return { ok: false, active: false, httpStatus: 503, error: 'err ibk_err_leak_1 raw_custom_secret_key_8899' };
        if (attemptNum === 2) return { ok: false, active: false, httpStatus: 429, retryAfterSeconds: 0.25, error: 'rate_limited Bearer jwt_leak_2' };
        return { ok: true, active: true, leaseId, ttlSeconds: 3600, httpStatus: 200 };
      },
      logger
    });
    const retryRes = await retryCtrl.runTick();
    assert.deepEqual([retryRes.ok, retryRes.attempts, retryDelays, retryCtrl.getStats().consecutiveFailures], [true, 3, [10, 250], 0]);
    for (const secret of ['ibk_err_leak_1', 'raw_custom_secret_key_8899', 'jwt_leak_2']) {
      assert.equal(warns.join('\n').includes(secret), false, `Transient retry warning leaked "${secret}"`);
    }

    // 3. Persistent failure & non-retryable 401 never crash; redact URL creds, enc:v1 & raw keys
    const failWarns = [];
    let failCalls = 0;
    const persistCtrl = startDaemonLeaseRenewal({
      apiKey: 'custom_secret_token_7766', machineId: 'm_fail', leaseId: 'lease-fail-1',
      autoStart: false, maxRetries: 2, retryBaseDelayMs: 1, extraSecrets: ['tunnel_api_secret_5544'],
      sleepFn: async () => {},
      renewFn: async () => {
        failCalls += 1;
        if (failCalls <= 3) throw new Error('ECONNRESET https://u:UrlLeak55@api.instabox.sh custom_secret_token_7766 tunnel_api_secret_5544 enc:v1:a:b:c');
        return { ok: false, active: false, httpStatus: 401, error: 'unauthorized custom_secret_token_7766' };
      },
      logger: { log() {}, warn: (m) => failWarns.push(m) }
    });
    assert.deepEqual([(await persistCtrl.runTick()).ok, failCalls, persistCtrl.getStats().failures], [false, 3, 1]);
    assert.deepEqual([(await persistCtrl.runTick()).httpStatus, failCalls, persistCtrl.getStats().consecutiveFailures], [401, 4, 2]);
    for (const secret of ['UrlLeak55', 'custom_secret_token_7766', 'tunnel_api_secret_5544', 'enc:v1:a:b:c']) {
      assert.equal(failWarns.join('\n').includes(secret), false, `Failure warning leaked "${secret}"`);
    }

    // 4. Instant stop() aborts in-flight renewFn, long backoff sleep & real hung capsule child in < 250ms
    let observedSignal = null;
    const abortCtrl1 = startDaemonLeaseRenewal({
      apiKey: 'ibk_ab1', machineId: 'm_ab', leaseId: 'l_ab', autoStart: false,
      renewFn: ({ signal }) => { observedSignal = signal; return new Promise((r) => signal.addEventListener('abort', () => r({ ok: false, active: false, aborted: true }), { once: true })); },
      logger: { log() {}, warn() {} }
    });
    const t0 = Date.now();
    const pAb1 = abortCtrl1.runTick();
    abortCtrl1.stop();
    assert.deepEqual([(await pAb1).aborted, observedSignal?.aborted, Date.now() - t0 < 200], [true, true, true]);

    const abortCtrl2 = startDaemonLeaseRenewal({
      apiKey: 'ibk_ab2', machineId: 'm_ab2', leaseId: 'l_ab2', autoStart: false, maxRetries: 2,
      retryBaseDelayMs: 30_000, maxRetryDelayMs: 30_000,
      renewFn: async () => ({ ok: false, active: false, httpStatus: 503, error: 'slow_retry' }),
      logger: { log() {}, warn() {} }
    });
    const t1 = Date.now();
    const pAb2 = abortCtrl2.runTick();
    await waitMs(25);
    abortCtrl2.stop();
    assert.deepEqual([(await pAb2).aborted, Date.now() - t1 < 250], [true, true]);

    await withTempSyntheticRepo('pae-170-hung-', { 'hung-cli.mjs': 'setInterval(() => {}, 10_000);\n' }, async (tmpDir) => {
      const hungCtrl = startDaemonLeaseRenewal({
        apiKey: 'ibk_ab3', machineId: 'm_ab3', leaseId: 'l_ab3', autoStart: false,
        capsuleCliPath: path.join(tmpDir, 'hung-cli.mjs'), timeoutMs: 30_000, logger: { log() {}, warn() {} }
      });
      const t2 = Date.now();
      const pAb3 = hungCtrl.runTick();
      await waitMs(40);
      hungCtrl.stop();
      assert.deepEqual([(await pAb3).aborted, Date.now() - t2 < 400], [true, true]);
    });
  });
});

describe('170.3 PR #36 Track C — Real Subprocess E2E (Stage 0 + Skip-Wakeup Worker Shards + Real cli.mjs)', () => {
  it('renews the exact single leaseId via real cli.mjs across Stage 0, worker shards & 429 fail-open without dropping PG tunnel', async () => {
    const mockIb = await startMockInstaboxLeaseServer();
    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
    const livePids = new Set();

    await withTempSyntheticRepo('pae-170-e2e-', {}, async (tmpDir) => {
      try {
        await app.listen({ host: '127.0.0.1', port: 0 });
        const appUrl = `http://127.0.0.1:${app.server.address().port}`;
        const makeEnv = (port, tag, extra = {}) => ({
          GITHUB_STATE: path.join(tmpDir, `${tag}.state`),
          INSTABOX_API_BASE_URL: mockIb.baseUrl,
          'INPUT_APP-PUBLIC-URL': appUrl,
          'INPUT_API-SECRET-KEY': TEST_API_KEY,
          DATABASE_URL: `postgresql://pg:${tag}_db_pw@127.0.0.1:${port}/pin_arbitrage`,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, `${tag}.pid`),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, `${tag}.log`),
          PAE_TUNNEL_PROBE_ATTEMPTS: '40', PAE_TUNNEL_PROBE_DELAY_MS: '50',
          PAE_LEASE_RENEW_INTERVAL_MS: '80', PAE_LEASE_RENEW_RETRY_DELAY_MS: '20', PAE_LEASE_RENEW_MAX_RETRY_DELAY_MS: '50',
          CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '',
          ...extra
        });

        // Case A: Stage 0 (`skip-wakeup: false`) with injected transient 503 on first renewal PUT
        mockIb.reset(200);
        mockIb.state.putQueue.push({ status: 200 }, { status: 503, body: { error: 'transient_503 ibk_stage0_renew_secret_99' } });
        const portA = await getEphemeralClosedPort();
        const envA = makeEnv(portA, 'stage0', {
          'INPUT_SKIP-WAKEUP': 'false', 'INPUT_INSTABOX-API-KEY': 'ibk_stage0_renew_secret_99',
          'INPUT_MACHINE-ID': 'm_renew_stage0', 'INPUT_LEASE-LABEL': 'stage0-renew'
        });
        const mainA = await runNodeScript(MAIN_SCRIPT, envA);
        assert.equal(mainA.code, 0, `Stage 0 main.mjs failed:\n${mainA.stdout}\n${mainA.stderr}`);
        const stateTextA = await readTempFileText(envA.GITHUB_STATE);
        const stateEnvA = parseGitHubStateToEnv(stateTextA);
        const [pidValA, leaseIdA] = [Number(stateEnvA[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]), stateEnvA[`STATE_${BRIDGE_STATE_KEYS.leaseId}`]];
        livePids.add(pidValA);
        assert.ok(leaseIdA && Number.isInteger(pidValA) && isPidAlive(pidValA));

        assert.equal(await waitUntil(() => mockIb.state.puts.filter((p) => p.status === 200).length >= 3), true);
        assert.ok(mockIb.state.puts.some((p) => p.status === 503));
        assert.ok(mockIb.state.puts.every((p) => p.leaseId === leaseIdA && p.body.ttlSeconds === 3600));
        assert.equal(await probePgWireHandshake('127.0.0.1', portA, 2_000), true, 'PG WS tunnel must stay healthy across renewal 503 & recovery');

        const daemonLogA = await readTempFileText(envA.PAE_TUNNEL_LOG_FILE);
        for (const s of ['ibk_stage0_renew_secret_99', TEST_API_KEY, 'stage0_db_pw']) {
          assert.equal(daemonLogA.includes(s) || stateTextA.includes(s), false, `Leaked "${s}"`);
        }
        assert.match(daemonLogA, /Transient lease renewal failure/);
        assert.match(daemonLogA, /Renewed InstaBox activity lease/);

        const postA = await runNodeScript(POST_SCRIPT, { ...stateEnvA, 'INPUT_INSTABOX-API-KEY': 'ibk_stage0_renew_secret_99', 'INPUT_MACHINE-ID': 'm_renew_stage0' });
        assert.equal(postA.code, 0, postA.stderr);
        assert.equal(await waitForPidExit(pidValA), true);
        livePids.delete(pidValA);
        const putsAfterPostA = mockIb.state.puts.length;
        await waitMs(180);
        assert.equal(mockIb.state.puts.length, putsAfterPostA, 'Zero renewal PUTs after post.mjs teardown');
        assert.deepEqual(mockIb.state.deletes, [{ machineId: 'm_renew_stage0', leaseId: leaseIdA }]);

        // Case B: Worker shard (`skip-wakeup: true`, 75m-180m fleet flow) deferred secret-free handoff
        mockIb.reset(200);
        const portB = await getEphemeralClosedPort();
        const envB = makeEnv(portB, 'worker', {
          'INPUT_SKIP-WAKEUP': 'true', 'INPUT_SHARD-INDEX': '2', 'INPUT_INSTABOX-API-KEY': 'ibk_worker_renew_secret_88',
          'INPUT_MACHINE-ID': 'm_renew_worker', 'INPUT_LEASE-LABEL': 'worker-shard-180m'
        });
        const mainB = await runNodeScript(MAIN_SCRIPT, envB);
        assert.equal(mainB.code, 0, `Worker main.mjs failed:\n${mainB.stdout}\n${mainB.stderr}`);
        const stateEnvB = parseGitHubStateToEnv(await readTempFileText(envB.GITHUB_STATE));
        const [pidValB, leaseIdB, leaseFileB] = [
          Number(stateEnvB[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]),
          stateEnvB[`STATE_${BRIDGE_STATE_KEYS.leaseId}`],
          stateEnvB[`STATE_${BRIDGE_STATE_KEYS.leaseFile}`]
        ];
        livePids.add(pidValB);
        assert.ok(leaseIdB && leaseFileB);
        const handoffTextB = await readTempFileText(leaseFileB);
        assert.equal(handoffTextB.includes('ibk_worker_renew_secret_88') || handoffTextB.includes(TEST_API_KEY), false);
        assert.equal(JSON.parse(handoffTextB).leaseId, leaseIdB);

        assert.equal(await waitUntil(() => mockIb.state.puts.length >= 3), true);
        assert.ok(mockIb.state.puts.every((p) => p.leaseId === leaseIdB && p.body.ttlSeconds === 3600));
        assert.equal(await probePgWireHandshake('127.0.0.1', portB, 2_000), true);

        const postB = await runNodeScript(POST_SCRIPT, { ...stateEnvB, 'INPUT_INSTABOX-API-KEY': 'ibk_worker_renew_secret_88', 'INPUT_MACHINE-ID': 'm_renew_worker' });
        assert.equal(postB.code, 0, postB.stderr);
        assert.equal(await waitForPidExit(pidValB), true);
        livePids.delete(pidValB);
        await assert.rejects(() => readTempFileText(envB.PAE_TUNNEL_PID_FILE));
        await assert.rejects(() => readTempFileText(leaseFileB));
        assert.deepEqual(mockIb.state.deletes, [{ machineId: 'm_renew_worker', leaseId: leaseIdB }]);

        // Case C: Worker shard HTTP 429 fail-open disarms renewal cleanly (0 extra PUTs, 0 DELETEs)
        mockIb.reset(429);
        const portC = await getEphemeralClosedPort();
        const envC = makeEnv(portC, 'worker429', {
          'INPUT_SKIP-WAKEUP': 'true', 'INPUT_INSTABOX-API-KEY': 'ibk_worker_429_secret',
          'INPUT_MACHINE-ID': 'm_renew_429', PAE_LEASE_RENEW_INTERVAL_MS: '60'
        });
        const mainC = await runNodeScript(MAIN_SCRIPT, envC);
        assert.equal(mainC.code, 0, mainC.stderr);
        const stateEnvC = parseGitHubStateToEnv(await readTempFileText(envC.GITHUB_STATE));
        const [pidValC, leaseFileC] = [Number(stateEnvC[`STATE_${BRIDGE_STATE_KEYS.daemonPid}`]), stateEnvC[`STATE_${BRIDGE_STATE_KEYS.leaseFile}`]];
        livePids.add(pidValC);
        assert.equal(stateEnvC[`STATE_${BRIDGE_STATE_KEYS.leaseId}`], undefined);
        await waitMs(220);
        assert.equal(mockIb.state.puts.length, 1, '429 fail-open must disarm renewal with 0 subsequent PUTs');
        assert.match(await readTempFileText(envC.PAE_TUNNEL_LOG_FILE), /disarming background renewal/);

        const postC = await runNodeScript(POST_SCRIPT, { ...stateEnvC, INSTABOX_API_BASE_URL: mockIb.baseUrl, 'INPUT_INSTABOX-API-KEY': 'ibk_worker_429_secret', 'INPUT_MACHINE-ID': 'm_renew_429' });
        assert.equal(postC.code, 0);
        assert.equal(await waitForPidExit(pidValC), true);
        livePids.delete(pidValC);
        await assert.rejects(() => readTempFileText(leaseFileC));
        assert.equal(mockIb.state.deletes.length, 0);

        const directHandoff = path.join(tmpDir, 'direct-handoff.json');
        assert.equal(writeLeaseHandoffFile(directHandoff, { active: true, leaseId: 'lease-dir-1', machineId: 'm_dir', ttlSeconds: 9999 }), true);
        assert.deepEqual(JSON.parse(await readTempFileText(directHandoff)), { active: true, leaseId: 'lease-dir-1', machineId: 'm_dir', ttlSeconds: 3600 });
      } finally {
        for (const pid of livePids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
        await app.close();
        await mockPg.close();
        await mockIb.close();
      }
    });
  });

  it('preserves bare-Node closure (0 scripts/instabox/ AST imports), 0 dead exports & full DAG/LOC/LF/BOM hygiene', () => {
    for (const entry of ['.github/actions/setup-db-bridge/main.mjs', '.github/actions/setup-db-bridge/post.mjs']) {
      const closure = inspectStaticImportClosure(entry, process.cwd());
      assert.equal(closure.ok, true, `${entry} closure failed: ${JSON.stringify(closure)}`);
      assert.deepEqual([closure.bareThirdPartySpecifiers, closure.dynamicThirdPartySpecifiers, closure.missingRelativeImports], [[], [], []]);
      assert.equal(closure.visitedFiles.some((f) => f.includes('scripts/instabox/')), false);
      assert.ok(closure.builtinSpecifiers.every((s) => s.startsWith('node:') && isBuiltin(s)));
    }
    const dag = verifyAcyclicModuleDag(process.cwd());
    assert.equal(dag.ok, true, `DAG gate failed: ${JSON.stringify({ sccs: dag.sccs, deadExports: dag.deadExports, loc: dag.locViolations, crlf: dag.crlfViolations, bom: dag.bomViolations })}`);
  });
});
