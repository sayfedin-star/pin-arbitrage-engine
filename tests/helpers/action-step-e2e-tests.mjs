/**
 * tests/helpers/action-step-e2e-tests.mjs
 *
 * End-to-end subprocess regression suite (< 300 LOC, zero node:fs imports, zero public-IP dials)
 * executing the ACTUAL Step 1 live wakeup block and Step 2 emergency recovery branch extracted
 * directly from `.github/actions/setup-instabox-db/action.yml`.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { probePgWireHandshake } from '../../scripts/lib/db-ws-tunnel-client.mjs';
import { extractActionStep2Scripts } from '../../scripts/lib/workflow-hygiene-check.mjs';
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

const OS_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR',
  'COMSPEC', 'ComSpec', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'
];

const toPosixPath = (p) => String(p).replace(/\\/g, '/');
const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };

function resolveBashBin() {
  if (process.platform !== 'win32') return 'bash';
  const gitExec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  const ep = String(gitExec.stdout || '').trim();
  return ep ? path.resolve(ep, '..', '..', '..', 'bin', 'bash.exe') : 'bash';
}

function buildMinimalOsEnv() {
  const out = {};
  for (const k of OS_ENV_KEYS) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return out;
}

function runBashScript(bashBin, script, env, { inheritProcessEnv = true } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const finalEnv = inheritProcessEnv ? { ...process.env, ...env } : { ...buildMinimalOsEnv(), ...env };
    const cp = spawn(bashBin, ['-s'], { env: finalEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    cp.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('exit', (code) => resolve({ code, stdout, stderr }));
    cp.stdin.end(script);
  });
}

function makeInstaboxFetchPreloadSource(mockBaseUrl) {
  return [
    'const ORIG = globalThis.fetch;',
    `const MOCK_BASE = ${JSON.stringify(mockBaseUrl)};`,
    'const PROD_PREFIX = "https://api.instabox.sh/v1";',
    'globalThis.fetch = (input, init) => {',
    '  const raw = typeof input === "string" ? input : (input instanceof URL ? input.href : String(input?.url || ""));',
    '  if (raw.startsWith(PROD_PREFIX)) {',
    '    return ORIG(MOCK_BASE + raw.slice(PROD_PREFIX.length), init);',
    '  }',
    '  return ORIG(input, init);',
    '};',
    ''
  ].join('\n');
}

function startHttpJsonMockServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk.toString('utf8'); });
      req.on('end', () => {
        try {
          const out = handler(req.method || 'GET', req.url || '/', body, req.headers);
          const status = Number(out?.status || 200);
          res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify(out?.body ?? {}));
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(err?.message || err) } }));
        }
      });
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

export async function runCompositeActionStep1AndStep2RecoveryTests() {
  const { step1Script, step1Env, step2Script } = extractActionStep2Scripts(process.cwd());

  // Layer 2 contract lock: uniform Step 1 env bindings + zero positional argv[1] coupling in Step 1 & Step 2
  assert.equal(step1Env.APP_PUBLIC_URL, '${{ inputs.app-public-url }}');
  assert.equal(step1Env.API_SECRET_KEY, '${{ inputs.api-secret-key }}');
  assert.equal(step1Env.HEALTH_APP_PUBLIC_URL, '${{ inputs.app-public-url }}');
  assert.equal(step1Env.HEALTH_API_SECRET_KEY, '${{ inputs.api-secret-key }}');
  assert.match(step1Script, /PAE_TUNNEL_MOD_PATH="\$\{TUNNEL_MOD_PATH\}"\s+node\s+--input-type=module\s+-e/);
  assert.match(step2Script, /PAE_TUNNEL_MOD_PATH="\$\{TUNNEL_MOD_PATH\}"\s+node\s+--input-type=module\s+-e/);
  assert.equal(step1Script.includes('process.env.PAE_TUNNEL_MOD_PATH'), true);
  assert.equal(step2Script.includes('process.env.PAE_TUNNEL_MOD_PATH'), true);
  assert.equal(/node --input-type=module -e[\s\S]*?process\.argv\[1\]/.test(step1Script), false);
  assert.equal(/node --input-type=module -e[\s\S]*?process\.argv\[1\]/.test(step2Script), false);

  // Step-boundary lock: extractActionStep2Scripts must NEVER bleed Step 2 env into Step 1 if Step 1 omits env
  await withTempSyntheticRepo('pae-env-boundary-', {
    '.github/actions/setup-instabox-db/action.yml': [
      'runs:', '  steps:',
      '    - name: 1. Missing Env Step', '      run: |', '        echo step1',
      '    - name: 2. Step Two', '      env:', '        APP_PUBLIC_URL: ${{ inputs.app-public-url }}', '      run: |', '        echo step2'
    ].join('\n') + '\n',
    '.github/workflows/crawler-pipeline.yml': '      - if: always()\n        run: |\n          rm -f /tmp/pae-cloudflared.pid\n'
  }, async (tmpDir) => {
    assert.throws(() => extractActionStep2Scripts(tmpDir), /Could not extract action Step 1\/2/);
  });

  const bashBin = resolveBashBin();
  const actionDirPosix = toPosixPath(path.resolve(process.cwd(), '.github', 'actions', 'setup-instabox-db'));
  const workspacePosix = toPosixPath(process.cwd());

  // 1. Real Step 1 subprocess test with DATABASE_URL on closed loopback & ONLY Step 1 inputs exported
  const step1Events = [];
  let step1State = 'suspended';
  const step1IbSrv = await startHttpJsonMockServer((method, url, body) => {
    step1Events.push(`${method} ${url}`);
    if (method === 'GET' && url === '/v1/machines/m_step1_e2e') return { body: { state: step1State } };
    if (method === 'POST' && url === '/v1/machines/m_step1_e2e/start') {
      step1State = 'running';
      return { body: { id: 'op_step1_wake', state: 'pending' } };
    }
    if (method === 'GET' && url.startsWith('/v1/operations/op_step1_wake')) return { body: { id: 'op_step1_wake', state: 'succeeded' } };
    if (method === 'POST' && url === '/v1/machines/m_step1_e2e/exec') {
      const parsed = JSON.parse(body || '{}');
      assert.match((parsed.argv || []).join(' '), /pg_isready[\s\S]*SELECT 1;[\s\S]*127\.0\.0\.1:3000\/api\/health/);
      return { body: { exitCode: 0, stdout: '1\n' } };
    }
    return { status: 404, body: { error: 'unexpected_route' } };
  });

  try {
    const preloadSrc = makeInstaboxFetchPreloadSource(`http://127.0.0.1:${step1IbSrv.port}/v1`);
    await withTempSyntheticRepo('pae-action-step1-', { 'mock-ib-fetch.mjs': preloadSrc }, async (tmpDir) => {
      const closedPort = await getEphemeralClosedPort();
      const step1Pid = path.join(tmpDir, 'step1-should-not-exist.pid');
      const preloadUrl = pathToFileURL(path.join(tmpDir, 'mock-ib-fetch.mjs')).href;

      // (a) Empty APP_PUBLIC_URL / API_SECRET_KEY + unconfigured loopback DATABASE_URL (exact historical crash!)
      const step1Res = await runBashScript(bashBin, step1Script, {
        GITHUB_ACTION_PATH: actionDirPosix,
        GITHUB_WORKSPACE: workspacePosix,
        GITHUB_RUN_ID: '4201',
        NODE_OPTIONS: `--import ${preloadUrl}`,
        DATABASE_URL: `postgresql://pg:step1_pw@127.0.0.1:${closedPort}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: toPosixPath(step1Pid),
        IB_API_KEY: 'ibk_step1_e2e_secret',
        IB_MACHINE_ID: 'm_step1_e2e',
        IB_SKIP_WAKEUP: 'true',
        APP_PUBLIC_URL: '',
        API_SECRET_KEY: '',
        HEALTH_APP_PUBLIC_URL: '',
        HEALTH_API_SECRET_KEY: ''
      }, { inheritProcessEnv: false });

      assert.equal(step1Res.code, 0, `Step 1 failed:\nSTDOUT:\n${step1Res.stdout}\nSTDERR:\n${step1Res.stderr}`);
      assert.match(step1Res.stdout, /InstaBox VM m_step1_e2e verified ready/);
      assert.match(step1Res.stdout, /woke=true/);
      assert.match(step1Res.stdout, /pgReady=true/);
      assert.equal(step1Res.stdout.includes('[db-tunnel-cli]') || step1Res.stderr.includes('[db-tunnel-cli]'), false);
      await assert.rejects(() => readTempFileText(step1Pid), 'Step 1 must NEVER spawn CLI tunnel daemon or write PID file');
      assert.deepEqual(step1Events, [
        'GET /v1/machines/m_step1_e2e',
        'POST /v1/machines/m_step1_e2e/start',
        'GET /v1/operations/op_step1_wake?wait=25s',
        'GET /v1/machines/m_step1_e2e',
        'POST /v1/machines/m_step1_e2e/exec'
      ]);

      // (b) Populated canonical Step 1 inputs when VM is already running -> zero POST /start, zero CLI daemon
      step1Events.length = 0;
      const step1RunningRes = await runBashScript(bashBin, step1Script, {
        GITHUB_ACTION_PATH: actionDirPosix,
        GITHUB_WORKSPACE: workspacePosix,
        GITHUB_RUN_ID: '4202',
        NODE_OPTIONS: `--import ${preloadUrl}`,
        DATABASE_URL: `postgresql://pg:step1_pw@127.0.0.1:${closedPort}/pin_arbitrage`,
        PAE_TUNNEL_PID_FILE: toPosixPath(step1Pid),
        IB_API_KEY: 'ibk_step1_e2e_secret',
        IB_MACHINE_ID: 'm_step1_e2e',
        IB_SKIP_WAKEUP: 'true',
        APP_PUBLIC_URL: 'https://app.hymum.com',
        API_SECRET_KEY: TEST_API_KEY,
        HEALTH_APP_PUBLIC_URL: 'https://app.hymum.com',
        HEALTH_API_SECRET_KEY: TEST_API_KEY
      }, { inheritProcessEnv: false });
      assert.equal(step1RunningRes.code, 0, `Step 1 running check failed:\n${step1RunningRes.stderr}`);
      assert.match(step1RunningRes.stdout, /woke=false/);
      assert.match(step1RunningRes.stdout, /pgReady=true/);
      assert.deepEqual(step1Events, ['GET /v1/machines/m_step1_e2e', 'POST /v1/machines/m_step1_e2e/exec']);
      await assert.rejects(() => readTempFileText(step1Pid));
    });
  } finally {
    await step1IbSrv.close();
  }

  // 2. Real Step 2 emergency recovery subprocess test: initial bridge fails -> inline recovery wakes VM -> retry succeeds
  let bridgeAwake = false;
  let execCalls = 0;
  let wokeViaStep2 = false;
  const step2IbEvents = [];
  const step2IbSrv = await startHttpJsonMockServer((method, url) => {
    step2IbEvents.push(`${method} ${url}`);
    if (method === 'GET' && url === '/v1/machines/m_step2_rec') {
      // Wave 1 (inside initial CLI launch) fails fast via 409 on /exec; Wave 2 (Step 2 bash inline recovery) wakes from suspended -> running
      if (execCalls < 2) return { body: { state: 'running' } };
      return { body: { state: wokeViaStep2 ? 'running' : 'suspended' } };
    }
    if (method === 'POST' && url === '/v1/machines/m_step2_rec/start') {
      wokeViaStep2 = true;
      return { body: { id: 'op_step2_rec', state: 'pending' } };
    }
    if (method === 'GET' && url.startsWith('/v1/operations/op_step2_rec')) return { body: { id: 'op_step2_rec', state: 'succeeded' } };
    if (method === 'POST' && url === '/v1/machines/m_step2_rec/exec') {
      execCalls += 1;
      if (execCalls <= 2) return { status: 409, body: { error: { code: 'MACHINE_SUSPENDING' } } };
      bridgeAwake = true;
      return { body: { exitCode: 0, stdout: '1\n' } };
    }
    return { status: 404, body: { error: 'unexpected_route' } };
  });

  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  let gatedBridge = null;
  let daemonPid = null;

  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    gatedBridge = await startGatedTcpProxy(app.server.address().port, () => bridgeAwake);
    const preloadSrc = makeInstaboxFetchPreloadSource(`http://127.0.0.1:${step2IbSrv.port}/v1`);

    await withTempSyntheticRepo('pae-action-step2-rec-', { 'mock-ib-fetch.mjs': preloadSrc }, async (tmpDir) => {
      try {
        const tunnelPort = await getEphemeralClosedPort();
        const pidFile = path.join(tmpDir, 'step2-rec.pid');
        const logFile = path.join(tmpDir, 'step2-rec.log');
        const preloadUrl = pathToFileURL(path.join(tmpDir, 'mock-ib-fetch.mjs')).href;

        const recRes = await runBashScript(bashBin, step2Script, {
          GITHUB_ACTION_PATH: actionDirPosix,
          GITHUB_WORKSPACE: workspacePosix,
          GITHUB_RUN_ID: '4203',
          RUNNER_TRACKING_ID: 'gha-raw-runner-track-strip',
          GITHUB_RUNNER_TRACKING_ID: 'gha-prefixed-runner-track-strip',
          NODE_OPTIONS: `--import ${preloadUrl}`,
          IB_API_KEY: 'ibk_step2_rec_secret',
          IB_MACHINE_ID: 'm_step2_rec',
          DB_HOSTNAME: '',
          SKIP_TUNNEL: 'false',
          CF_ACCESS_CLIENT_ID: '',
          CF_ACCESS_CLIENT_SECRET: '',
          APP_PUBLIC_URL: `http://127.0.0.1:${gatedBridge.port}`,
          API_SECRET_KEY: TEST_API_KEY,
          DATABASE_URL: `postgresql://pg:step2_rec_pw@127.0.0.1:${tunnelPort}/pin_arbitrage`,
          PAE_TUNNEL_PID_FILE: toPosixPath(pidFile),
          PAE_TUNNEL_LOG_FILE: toPosixPath(logFile),
          PAE_TUNNEL_PROBE_ATTEMPTS: '10',
          PAE_TUNNEL_PROBE_DELAY_MS: '80',
          PAE_TUNNEL_PROBE_TIMEOUT_MS: '400',
          PAE_WS_MAX_RETRIES: '0'
        });

        assert.equal(recRes.code, 0, `Step 2 emergency recovery failed:\nSTDOUT:\n${recRes.stdout}\nSTDERR:\n${recRes.stderr}`);
        assert.match(recRes.stdout, /Initial DB bridge launch failed \(exit=1\)/);
        assert.match(recRes.stdout, /Emergency wake recovery ready \(state=running, wakeAttempts=1, pgProbeAttempts=1\)/);
        assert.match(recRes.stdout, /Retrying 3-tier PostgreSQL DB bridge after emergency InstaBox wake recovery/);
        assert.equal(step2IbEvents.includes('POST /v1/machines/m_step2_rec/start'), true);

        daemonPid = Number((await readTempFileText(pidFile)).trim());
        assert.ok(Number.isInteger(daemonPid) && daemonPid > 0, 'Step 2 retry must write valid detached daemon PID');
        assert.equal(isPidAlive(daemonPid), true, 'Recovered WS daemon must stay alive after Step 2 exits');
        assert.equal(await probePgWireHandshake('127.0.0.1', tunnelPort, 2_000), true, 'Recovered tunnel must answer PG SSL probe');

        const combinedLogs = `${recRes.stdout}\n${recRes.stderr}\n${await readTempFileText(logFile)}`;
        for (const secret of [TEST_API_KEY, 'ibk_step2_rec_secret', 'step2_rec_pw']) {
          assert.equal(combinedLogs.includes(secret), false, `Step 2 logs must never leak ${secret}`);
        }
      } finally {
        if (daemonPid) {
          try { process.kill(daemonPid, 'SIGTERM'); } catch (_) {}
          for (let i = 0; i < 20 && isPidAlive(daemonPid); i++) await new Promise((r) => setTimeout(r, 30));
          daemonPid = null;
        }
      }
    });
  } finally {
    if (daemonPid) { try { process.kill(daemonPid, 'SIGTERM'); } catch (_) {} }
    if (gatedBridge) await gatedBridge.close();
    await app.close();
    await mockPg.close();
    await step2IbSrv.close();
  }
}
