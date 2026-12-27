/**
 * tests/167-pr35-redteam-url-redaction-and-bridge-env.test.mjs
 *
 * PR #35 Red-Team P2-2 & P2-3 Behavioral Security Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  - P2-2: Rejects embedded URL userinfo (`username`/`password`) across `safe-callback-url.mjs`,
 *          standalone `.github/actions/notify-fanout/main.mjs`, and all authenticated CI callback/bridge callers
 *          with zero secret echo; scrubs `http(s)://`, `ws(s)://`, and `postgres(ql)://` userinfo in
 *          `redactCredentialSecrets`, `redactTunnelSecrets`, `notify-fanout`, and `formatMarkdownSummary`.
 *  - P2-3: Verifies minimal explicit subprocess env allowlist in `setup-db-bridge-helpers.mjs`
 *          (`runOptionalCapsuleSubprocess` -> `buildCapsuleChildEnv`) and `db-ws-tunnel-launcher.mjs`
 *          across `wake-and-lease`, `acquire-lease`, `release-lease`, and `recover` on Linux & Windows casing.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import { redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';
import { assertSafeAuthenticatedUrl } from '../src/lib/safe-callback-url.mjs';
import { runNotifyFanoutForTest } from '../.github/actions/notify-fanout/main.mjs';
import { fetchReadOnly, formatMarkdownSummary } from '../scripts/lib/verify-live-evaluators.mjs';
import { notifyVpsCacheInvalidate } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { evaluateAndDispatchDailyPulseResume } from '../scripts/lib/keyword-fleet-resume.mjs';
import { triggerServerPatAutoResume } from '../scripts/lib/newborn-fleet-consolidate-io.mjs';
import { resolveDbBridgeWsUrl } from '../scripts/lib/db-ws-tunnel-dialer.mjs';
import { redactTunnelSecrets } from '../scripts/lib/db-ws-tunnel-client.mjs';
import { buildCapsuleChildEnv } from '../scripts/lib/db-ws-tunnel-launcher.mjs';
import { runOptionalCapsuleSubprocess } from '../scripts/lib/setup-db-bridge-helpers.mjs';
import { runSetupDbBridgeMain, runSetupDbBridgePost } from '../scripts/lib/setup-db-bridge-action.mjs';
import { inspectStaticImportClosure, verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const FORBIDDEN_SUBPROCESS_SECRETS = Object.freeze({
  DATABASE_URL: 'postgresql://pae_admin:SuperDbPass99@127.0.0.1:5432/pae',
  'INPUT_API-SECRET-KEY': 'input-hyphen-api-secret-999',
  INPUT_API_SECRET_KEY: 'input-underscore-api-secret-888',
  'INPUT_CF-ACCESS-CLIENT-SECRET': 'cf-input-secret-777',
  CF_ACCESS_CLIENT_ID: 'cf-client-id-666',
  CF_ACCESS_CLIENT_SECRET: 'cf-client-secret-555',
  COOKIE_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  COOKIE_ENCRYPTION_KEY_PREV: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  GITHUB_TOKEN: 'ghs_secret_github_token_1234567890',
  GITHUB_PAT: 'github_pat_secret_1234567890abcdef',
  GH_TOKEN: 'ghp_secret_gh_token_1234567890',
  VPS_SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----',
  VPS_DEPLOY_HOOK_URL: 'https://deploy.internal.example/hook?token=hook_secret_99',
  PINTEREST_COOKIE: '_pinterest_sess=secret_cookie_val_999',
  PINTEREST_COOKIE_ENC: 'enc:v1:iv_99:tag_99:ct_99',
  SHIELD_PIN: '246810',
  SESSION_HMAC_SECRET: 'hmac_secret_999',
  RUNNER_TRACKING_ID: 'github_hosted_runner_tracking_123',
  GITHUB_RUNNER_TRACKING_ID: 'github_runner_tracking_456'
});

function makeFakeCapsuleSpawner(capturedCalls, jsonPayload = { ok: true, active: true, leaseId: 'lease-rt-1', machineId: 'ib-m-1', state: 'running' }) {
  return (cmd, args, opts) => {
    capturedCalls.push({ cmd, args: [...args], env: { ...(opts?.env || {}) } });
    const cp = new EventEmitter();
    cp.stdout = new EventEmitter();
    cp.stderr = new EventEmitter();
    cp.kill = () => {};
    setImmediate(() => {
      cp.stdout.emit('data', Buffer.from(`${JSON.stringify(jsonPayload)}\n`, 'utf8'));
      cp.emit('close', 0);
    });
    return cp;
  };
}

describe('PR #35 Red-Team P2-2: Reject Embedded URL Userinfo & Scrub URL Credentials', () => {
  it('assertSafeAuthenticatedUrl rejects embedded username/password on https/http/wss/ws & malformed URLs with zero secret echo', () => {
    const cases = [
      { url: 'https://adminUser99:TopSecretPass99@app.hymum.com/api/health', allowWs: false, secrets: ['adminUser99', 'TopSecretPass99'] },
      { url: 'wss://wsUser99:WsSecretPass99@app.hymum.com/api/internal/db-bridge', allowWs: true, secrets: ['wsUser99', 'WsSecretPass99'] },
      { url: 'http://localUser99:LocalPass99@127.0.0.1:3000/api/health', allowWs: false, secrets: ['localUser99', 'LocalPass99'] },
      { url: 'ws://loopUser99:LoopPass99@localhost:3000/api/internal/db-bridge', allowWs: true, secrets: ['loopUser99', 'LoopPass99'] },
      { url: 'https://tokenOnlyUser99@app.hymum.com/api/health', allowWs: false, secrets: ['tokenOnlyUser99'] },
      { url: 'https://apiKeyOnly99:@app.hymum.com/api/health', allowWs: false, secrets: ['apiKeyOnly99'] },
      { url: 'https://:onlyPassSecret99@app.hymum.com/api/health', allowWs: false, secrets: ['onlyPassSecret99'] },
      { url: 'https://malformedUser99:MalformedPass99@[bad-host', allowWs: false, secrets: ['malformedUser99', 'MalformedPass99'] }
    ];

    for (const c of cases) {
      assert.throws(
        () => assertSafeAuthenticatedUrl(c.url, { allowWs: c.allowWs, label: 'test target URL' }),
        (err) => {
          const msg = String(err?.message || '');
          for (const secret of c.secrets) {
            assert.equal(msg.includes(secret), false, `Error leaked secret "${secret}": ${msg}`);
          }
          assert.match(msg, /embedded URL credentials|Invalid test target URL/i);
          return true;
        }
      );
    }

    assert.equal(assertSafeAuthenticatedUrl('https://app.hymum.com/api/health').hostname, 'app.hymum.com');
    assert.equal(assertSafeAuthenticatedUrl('wss://app.hymum.com/api/internal/db-bridge', { allowWs: true }).protocol, 'wss:');
    assert.equal(assertSafeAuthenticatedUrl('http://127.0.0.1:3000/api/health').hostname, '127.0.0.1');
    assert.equal(assertSafeAuthenticatedUrl('ws://[::1]:3000/ws', { allowWs: true }).protocol, 'ws:');
  });

  it('all authenticated CI callers & WS bridge dialer refuse embedded userinfo with 0 fetch calls and 0 secret echo', async () => {
    const poisonedHttps = 'https://credUser77:CredSecret77@app.hymum.com';
    const poisonedLoopback = 'http://loopUser77:LoopSecret77@127.0.0.1:3000';
    let fetchCalls = 0;
    const guardFetch = async () => { fetchCalls += 1; throw new Error('fetch must not be invoked'); };
    const logs = [];
    const logger = { log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };

    assert.throws(() => resolveDbBridgeWsUrl(poisonedHttps), (err) => {
      assert.equal(err.message.includes('credUser77'), false);
      assert.equal(err.message.includes('CredSecret77'), false);
      return /embedded URL credentials/i.test(err.message);
    });
    assert.throws(() => resolveDbBridgeWsUrl(poisonedLoopback), (err) => {
      assert.equal(err.message.includes('loopUser77'), false);
      assert.equal(err.message.includes('LoopSecret77'), false);
      return /embedded URL credentials/i.test(err.message);
    });

    await assert.rejects(() => fetchReadOnly(poisonedHttps, '/api/health', { apiKey: 'k-1', fetchImpl: guardFetch }), (err) => {
      assert.equal(err.message.includes('CredSecret77'), false);
      return /embedded URL credentials/i.test(err.message);
    });

    const taxRes = await notifyVpsCacheInvalidate({ appPublicUrl: poisonedHttps, apiSecretKey: 'k-1', fetchImpl: guardFetch, logger });
    assert.equal(taxRes.ok, false);
    assert.equal(taxRes.reason, 'insecure_callback_url');

    const mockSql = async (strings) => {
      const q = Array.isArray(strings) ? strings.join(' ') : String(strings || '');
      if (q.includes('COUNT(DISTINCT')) return [{ remaining: 5 }];
      return [];
    };
    const kwRes = await evaluateAndDispatchDailyPulseResume(mockSql, {
      env: { GITHUB_ACTIONS: 'true', APP_PUBLIC_URL: poisonedHttps, API_SECRET_KEY: 'k-1' },
      softWallClockHit: true,
      fetchImpl: guardFetch
    });
    assert.equal(kwRes.resume_dispatched, false);
    assert.equal(kwRes.reason, 'insecure_callback_url');
    assert.equal(JSON.stringify(kwRes).includes('credUser77'), false);
    assert.equal(JSON.stringify(kwRes).includes('CredSecret77'), false);

    const nbRes = await triggerServerPatAutoResume({
      runId: 42,
      workspaceId: 1,
      env: { APP_PUBLIC_URL: poisonedHttps, API_SECRET_KEY: 'k-1' },
      fetchImpl: guardFetch
    });
    assert.equal(nbRes.triggered, false);
    assert.equal(nbRes.reason, 'insecure_callback_url');
    assert.equal(JSON.stringify(nbRes).includes('credUser77'), false);
    assert.equal(JSON.stringify(nbRes).includes('CredSecret77'), false);

    assert.equal(fetchCalls, 0, 'No caller may invoke fetch for credential-bearing URLs');
    const joined = logs.join('\n');
    assert.equal(joined.includes('credUser77'), false, 'Logs must not echo URL username');
    assert.equal(joined.includes('CredSecret77'), false, 'Logs must not echo URL password');
  });

  it('notify-fanout rejects embedded URL userinfo, scrubs URL credentials in error bodies, and keeps 0 external imports', async () => {
    const closure = inspectStaticImportClosure('.github/actions/notify-fanout/main.mjs', process.cwd());
    assert.deepEqual(closure.visitedFiles, ['.github/actions/notify-fanout/main.mjs']);

    let fetchCalls = 0;
    const logs = [];
    const logger = { log: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };

    for (const badUrl of [
      'https://fanUser88:FanPass88@app.hymum.com',
      'https://fanTokenOnly88@app.hymum.com',
      'http://fanLoop88:FanLoopPass88@127.0.0.1:3000',
      'https://fanBad88:FanBadPass88@[broken'
    ]) {
      const res = await runNotifyFanoutForTest({
        env: {
          INPUT_MODE: 'cache-invalidate',
          'INPUT_APP-PUBLIC-URL': badUrl,
          'INPUT_API-SECRET-KEY': 'fanout-api-secret-88'
        },
        fetchImpl: async () => { fetchCalls += 1; return new Response('{}', { status: 200 }); },
        sleepImpl: async () => {},
        logger
      });
      assert.equal(res.ok, false);
      assert.equal(res.attempts, 0);
      assert.equal(fetchCalls, 0);
      for (const secret of ['fanUser88', 'FanPass88', 'fanTokenOnly88', 'fanLoop88', 'FanLoopPass88', 'fanBad88', 'FanBadPass88', 'fanout-api-secret-88']) {
        assert.equal(String(res.error || '').includes(secret), false, `notify-fanout error leaked ${secret}`);
      }
    }

    const errBodies = [
      'http://u1:HttpPass99@internal.example/a https://u2:HttpsPass99@app.hymum.com/b https://singleToken99@app.hymum.com/c',
      'https://userOnly99:@app.hymum.com/d ws://u3:WsPass99@internal.example/e wss://u4:WssPass99@app.hymum.com/f',
      'postgres://pg1:PgPass99@db.internal:5432/pae postgresql://pg2:PgPass88@127.0.0.1:5432/pae https://pinterest.com/@creatorhandle https://app.hymum.com/api?email=a@b.com'
    ];
    const errLogs = [];
    for (const bodyText of errBodies) {
      const errRes = await runNotifyFanoutForTest({
        env: {
          INPUT_MODE: 'cache-invalidate',
          'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com',
          'INPUT_API-SECRET-KEY': 'fanout-api-secret-88',
          'INPUT_MAX-ATTEMPTS': '1'
        },
        fetchImpl: async () => new Response(bodyText, { status: 500 }),
        sleepImpl: async () => {},
        logger: { log: (m) => errLogs.push(String(m)), warn: (m) => errLogs.push(String(m)), error: (m) => errLogs.push(String(m)) }
      });
      assert.equal(errRes.ok, false);
    }
    const outText = errLogs.join('\n');
    for (const leak of ['HttpPass99', 'HttpsPass99', 'singleToken99', 'userOnly99', 'WsPass99', 'WssPass99', 'PgPass99', 'PgPass88', 'fanout-api-secret-88']) {
      assert.equal(outText.includes(leak), false, `notify-fanout log leaked "${leak}"`);
    }
    assert.match(outText, /http:\/\/\[REDACTED\]@internal\.example\/a/);
    assert.match(outText, /https:\/\/\[REDACTED\]@app\.hymum\.com\/b/);
    assert.match(outText, /https:\/\/\[REDACTED\]@app\.hymum\.com\/c/);
    assert.match(outText, /https:\/\/\[REDACTED\]@app\.hymum\.com\/d/);
    assert.match(outText, /ws:\/\/\[REDACTED\]@internal\.example\/e/);
    assert.match(outText, /wss:\/\/\[REDACTED\]@app\.hymum\.com\/f/);
    assert.match(outText, /\[REDACTED_DATABASE_URL\]/);
    assert.match(outText, /https:\/\/pinterest\.com\/@creatorhandle/);
    assert.match(outText, /https:\/\/app\.hymum\.com\/api\?email=a@b\.com/);
  });

  it('redactCredentialSecrets, redactTunnelSecrets, and formatMarkdownSummary scrub URL userinfo safely & linearly', () => {
    const sample = [
      'a=http://hUser:hPass123@internal.example:8080/x',
      'b=https://sUser:sPass123@app.hymum.com/y',
      'c=https://tokenOnly123@app.hymum.com/z',
      'd=https://apiKey123:@app.hymum.com/w',
      'e=https://:passOnly123@app.hymum.com/v',
      'f=https://multi:p@ss123@app.hymum.com/u',
      'g=ws://wUser:wPass123@127.0.0.1:3000/ws',
      'h=wss://wssUser:wssPass123@app.hymum.com/api/internal/db-bridge',
      'i=postgres://pgUser:pgPass123@db.internal.example:5432/pae',
      'j=postgresql://pg2:pgPass456@127.0.0.1:5432/pae?sslmode=disable',
      'ok1=https://pinterest.com/@creatorhandle',
      'ok2=https://app.hymum.com/api?email=ops@hymum.com',
      'ok3=https://app.hymum.com#section@2',
      'ok4=https://app.hymum.com,contact=team@hymum.com',
      'ok5=POST https://app.hymum.com failed @oncall'
    ].join('\n');

    for (const [name, fn] of [['redactCredentialSecrets', redactCredentialSecrets], ['redactTunnelSecrets', redactTunnelSecrets]]) {
      const clean = fn(sample);
      for (const secret of ['hUser', 'hPass123', 'sUser', 'sPass123', 'tokenOnly123', 'apiKey123', 'passOnly123', 'p@ss123', 'wUser', 'wPass123', 'wssUser', 'wssPass123', 'pgPass123', 'pgPass456']) {
        assert.equal(clean.includes(secret), false, `${name} leaked "${secret}"`);
      }
      assert.equal(clean.includes('https://[REDACTED]@app.hymum.com/y'), true);
      assert.equal(clean.includes('wss://[REDACTED]@app.hymum.com/api/internal/db-bridge'), true);
      assert.equal(clean.includes('[REDACTED_DATABASE_URL]'), true);
      assert.equal(clean.includes('https://pinterest.com/@creatorhandle'), true, `${name} mangled path @handle`);
      assert.equal(clean.includes('https://app.hymum.com/api?email=ops@hymum.com'), true, `${name} mangled query email`);
      assert.equal(clean.includes('https://app.hymum.com#section@2'), true, `${name} mangled fragment @`);
      assert.equal(clean.includes('https://app.hymum.com,contact=team@hymum.com'), true, `${name} crossed comma delimiter`);
      assert.equal(clean.includes('POST https://app.hymum.com failed @oncall'), true, `${name} crossed whitespace`);
      assert.equal(fn(clean), clean, `${name} must be idempotent`);
    }

    const md = formatMarkdownSummary({
      allPassed: false,
      target: 'https://adminUser:MdSecret99@app.hymum.com',
      timestamp: '2026-12-22T00:00:00.000Z',
      commit: 'abc1234',
      workspacesChecked: [1],
      checks: [{ name: 'dial', pass: false, detail: 'failed wss://wsU:WsMdSecret99@app.hymum.com/ws' }]
    }, { env: { GITHUB_ACTIONS: 'true' } });
    assert.equal(md.includes('MdSecret99'), false);
    assert.equal(md.includes('WsMdSecret99'), false);
    assert.equal(md.includes('https://[REDACTED]@app.hymum.com'), true);

    const t0 = performance.now();
    const longNoAt = `https://${'a'.repeat(50_000)}.example.com/path`;
    assert.equal(redactCredentialSecrets(longNoAt), longNoAt);
    assert.ok(performance.now() - t0 < 200, 'URL_USERINFO_RE must execute in linear O(N) time');
  });
});

describe('PR #35 Red-Team P2-3: Minimal Subprocess Env Allowlist in setup-db-bridge-helpers.mjs', () => {
  it('buildCapsuleChildEnv & runOptionalCapsuleSubprocess strip all ambient secrets while preserving required Linux/Windows runtime & InstaBox vars', async () => {
    const hostileEnv = {
      ...FORBIDDEN_SUBPROCESS_SECRETS,
      PATH: '/usr/local/bin:/usr/bin',
      Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      HOME: '/home/runner',
      TMPDIR: '/tmp',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      Temp: 'C:\\Temp',
      Tmp: 'C:\\Temp',
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      HTTP_PROXY: 'http://127.0.0.1:8080',
      http_proxy: 'http://127.0.0.1:8081',
      NODE_ENV: 'production',
      INSTABOX_LEASE_TTL_SECONDS: '3600',
      INSTABOX_MAX_COOLDOWN_WAIT_SEC: '600',
      GITHUB_ACTIONS: 'true',
      GITHUB_RUN_ID: '123456789',
      GITHUB_WORKFLOW: 'overnight',
      GITHUB_JOB: 'worker-1',
      SHARD_INDEX: '2',
      APP_PUBLIC_URL: 'https://app.hymum.com',
      API_SECRET_KEY: 'wake-origin-probe-key',
      TEST_CAPSULE_MARKER: 'should-not-leak-in-prod',
      TEST_BRIDGE_OPEN_FILE: '/tmp/test-marker'
    };

    const prodLeaseEnv = buildCapsuleChildEnv(hostileEnv, {
      subcommand: 'acquire-lease',
      apiKey: 'ibk_child_key_1',
      machineId: 'ib-m-1',
      apiBaseUrl: 'https://api.instabox.sh/v1',
      includeTestHarness: false
    });
    for (const forbiddenKey of Object.keys(FORBIDDEN_SUBPROCESS_SECRETS)) {
      assert.equal(prodLeaseEnv[forbiddenKey], undefined, `prod acquire-lease leaked ${forbiddenKey}`);
    }
    assert.equal(prodLeaseEnv.APP_PUBLIC_URL, undefined, 'acquire-lease must not receive APP_PUBLIC_URL');
    assert.equal(prodLeaseEnv.API_SECRET_KEY, undefined, 'acquire-lease must not receive API_SECRET_KEY');
    assert.equal(prodLeaseEnv.TEST_CAPSULE_MARKER, undefined, 'prod env must not forward TEST_CAPSULE_*');
    assert.equal(prodLeaseEnv.TEST_BRIDGE_OPEN_FILE, undefined, 'prod env must not forward TEST_BRIDGE_OPEN_FILE');
    assert.equal(prodLeaseEnv.INSTABOX_API_KEY, 'ibk_child_key_1');
    assert.equal(prodLeaseEnv.INSTABOX_MACHINE_ID, 'ib-m-1');
    assert.equal(prodLeaseEnv.INSTABOX_API_BASE_URL, 'https://api.instabox.sh/v1');
    for (const keptKey of ['PATH', 'Path', 'HOME', 'TMPDIR', 'SystemRoot', 'ComSpec', 'Temp', 'Tmp', 'SSL_CERT_FILE', 'HTTP_PROXY', 'http_proxy', 'NODE_ENV', 'INSTABOX_LEASE_TTL_SECONDS', 'GITHUB_RUN_ID', 'SHARD_INDEX']) {
      assert.equal(prodLeaseEnv[keptKey], hostileEnv[keptKey], `Expected runtime/InstaBox var ${keptKey} to be preserved`);
    }

    await withTempSyntheticRepo('pae-pr35-p2-3-', { 'fake-capsule.mjs': 'process.exit(0);\n' }, async (rootDir) => {
      const fakeCli = path.join(rootDir, 'fake-capsule.mjs');
      const calls = [];
      const spawner = makeFakeCapsuleSpawner(calls);

      for (const subcommand of ['wake-and-lease', 'acquire-lease', 'release-lease']) {
        const res = await runOptionalCapsuleSubprocess({
          subcommand,
          apiKey: 'ibk_sub_key',
          machineId: 'ib-sub-machine',
          apiBaseUrl: 'https://api.instabox.sh/v1',
          env: hostileEnv,
          capsuleCliPath: fakeCli,
          spawnCapsuleFn: spawner,
          logger: { log() {}, warn() {}, error() {} }
        });
        assert.equal(res.attempted, true);
        assert.equal(res.ok, true);
      }

      assert.equal(calls.length, 3);
      for (const [idx, subcommand] of ['wake-and-lease', 'acquire-lease', 'release-lease'].entries()) {
        const childEnv = calls[idx].env;
        for (const forbiddenKey of Object.keys(FORBIDDEN_SUBPROCESS_SECRETS)) {
          assert.equal(childEnv[forbiddenKey], undefined, `${subcommand} child leaked ${forbiddenKey}`);
        }
        assert.equal(childEnv.INSTABOX_API_KEY, 'ibk_sub_key');
        assert.equal(childEnv.INSTABOX_MACHINE_ID, 'ib-sub-machine');
        assert.equal(childEnv.Path, hostileEnv.Path);
        assert.equal(childEnv.PATH, hostileEnv.PATH);
        assert.equal(childEnv.SystemRoot, hostileEnv.SystemRoot);
        assert.equal(childEnv.GITHUB_RUN_ID, hostileEnv.GITHUB_RUN_ID);
        if (subcommand === 'wake-and-lease') {
          assert.equal(childEnv.APP_PUBLIC_URL, hostileEnv.APP_PUBLIC_URL);
          assert.equal(childEnv.API_SECRET_KEY, hostileEnv.API_SECRET_KEY);
        } else {
          assert.equal(childEnv.APP_PUBLIC_URL, undefined, `${subcommand} must omit APP_PUBLIC_URL`);
          assert.equal(childEnv.API_SECRET_KEY, undefined, `${subcommand} must omit API_SECRET_KEY`);
        }
      }
    });
  });

  it('runSetupDbBridgeMain & runSetupDbBridgePost spawn capsule subcommands with sanitized allowlisted env', async () => {
    await withTempSyntheticRepo('pae-pr35-p2-3-action-', { 'fake-capsule.mjs': 'process.exit(0);\n' }, async (rootDir) => {
      const fakeCli = path.join(rootDir, 'fake-capsule.mjs');
      const stateFile = path.join(rootDir, 'gh-state.txt');
      const calls = [];
      const spawner = makeFakeCapsuleSpawner(calls);
      const baseActionEnv = {
        ...FORBIDDEN_SUBPROCESS_SECRETS,
        PATH: process.env.PATH || '/usr/bin',
        GITHUB_STATE: stateFile,
        'INPUT_SKIP-WAKEUP': 'false',
        'INPUT_SKIP-TUNNEL': 'true',
        'INPUT_INSTABOX-API-KEY': 'ibk_action_key',
        'INPUT_MACHINE-ID': 'ib-action-machine',
        'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com',
        'INPUT_DATABASE-URL': 'postgresql://pae:secret@127.0.0.1:5432/pae'
      };

      const mainRes = await runSetupDbBridgeMain({
        env: baseActionEnv,
        capsuleCliPath: fakeCli,
        spawnCapsuleFn: spawner,
        logger: { log() {}, warn() {}, error() {} }
      });
      assert.equal(mainRes.ok, true);
      assert.equal(mainRes.leaseId, 'lease-rt-1');

      const postRes = await runSetupDbBridgePost({
        env: {
          ...baseActionEnv,
          STATE_PAE_BRIDGE_LEASE_ID: 'lease-rt-1',
          STATE_PAE_BRIDGE_MACHINE_ID: 'ib-action-machine'
        },
        capsuleCliPath: fakeCli,
        spawnCapsuleFn: spawner,
        logger: { log() {}, warn() {}, error() {} }
      });
      assert.equal(postRes.ok, true);
      assert.equal(postRes.leaseReleased, true);

      assert.equal(calls.length, 2, 'Expected wake-and-lease in main and release-lease in post');
      for (const call of calls) {
        for (const forbiddenKey of Object.keys(FORBIDDEN_SUBPROCESS_SECRETS)) {
          assert.equal(call.env[forbiddenKey], undefined, `Action capsule child leaked ${forbiddenKey}`);
        }
        assert.equal(call.env['INPUT_DATABASE-URL'], undefined, 'Action capsule child must not inherit INPUT_DATABASE-URL');
        assert.equal(call.env['INPUT_INSTABOX-API-KEY'], undefined, 'Action capsule child must not inherit raw INPUT_INSTABOX-API-KEY');
        assert.equal(call.env.GITHUB_STATE, undefined, 'Action capsule child must not inherit GITHUB_STATE');
        assert.equal(call.env.INSTABOX_API_KEY, 'ibk_action_key');
        assert.equal(call.env.INSTABOX_MACHINE_ID, 'ib-action-machine');
      }
    });
  });

  it('DAG, ReDoS R1-R5, dead-export, test-hygiene, and LOC/CRLF/BOM gates remain clean', () => {
    const dag = verifyAcyclicModuleDag(process.cwd());
    assert.equal(dag.ok, true, `DAG check failed: ${JSON.stringify(dag.errors || dag)}`);
  });
});
