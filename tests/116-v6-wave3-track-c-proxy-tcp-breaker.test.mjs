/**
 * tests/116-v6-wave3-track-c-proxy-tcp-breaker.test.mjs
 *
 * Wave 3 Track C Behavioral Suite (<= 490 NL, 0 node:fs, 0 live network):
 *  1. Zero-Footgun Cloudflare Proxy Trust (`isTrustedProxyPeerIp`, `getTrustedClientIp`,
 *     and `pruneAndEvictLoginStore` locked-out IP spray-eviction defense).
 *  2. `verifyCookieCsrf` (`CF-Visitor` JSON scheme <= 256B, trusted `x-forwarded-proto`
 *     fallback, Host `:443` normalization, scheme downgrade rejection).
 *  3. Deploy & live read-only verifier Cloudflare loopback `CF-Ray` vs `TRUST_CLOUDFLARE_HEADER=1`
 *     evaluators & end-to-end checks (`deploy-preflight`, `deploy-and-verify`,
 *     `verify-live-evaluators`, `verify-live-readonly`).
 *  4. TCP lifecycle accuracy (`R2-S4-P1-7`) over real HTTP/1.1 keep-alive slow responses
 *     & client aborts, plus `src/server.mjs` -> `src/http/server-lifecycle.mjs` split identity.
 *  5. `'www_auth'` Circuit Breaker isolation (`R2-S2-P1-1`) across `circuit-breaker.mjs`,
 *     `circuit-breaker-hosts.mjs`, `client.mjs`, and `circuit-breaker-guard.mjs`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  LOGIN_MAX_FAILURES, isTrustedProxyPeerIp, getTrustedClientIp,
  checkLoginRateLimit, recordLoginFailure, _resetLoginRateLimiterForTest
} from '../src/http/client-ip.mjs';
import { CSRF_HEADER_NAME, issueSessionCookie, verifyCookieCsrf } from '../src/http/auth-gate.mjs';
import {
  AsyncTaskQueue as ServerAsyncTaskQueue,
  resolveDefaultListenHost as serverResolveDefaultListenHost,
  startServer
} from '../src/server.mjs';
import {
  AsyncTaskQueue as LifecycleAsyncTaskQueue,
  resolveDefaultListenHost as lifecycleResolveDefaultListenHost
} from '../src/http/server-lifecycle.mjs';
import {
  CircuitBreakerOpenError, globalPinterestCircuitBreaker, globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker, globalTrendsCircuitBreaker, globalPinterestApiCircuitBreaker,
  getPinterestCircuitBreaker, resetAllPinterestCircuitBreakers
} from '../src/lib/circuit-breaker.mjs';
import {
  globalPinterestAuthCircuitBreaker as hostAuthBreaker,
  resolvePinterestCircuitBreaker
} from '../src/core/pinterest/circuit-breaker-hosts.mjs';
import { pinterestFetch, pinterestRequestJson } from '../src/core/pinterest/client.mjs';
import {
  checkPinterestCircuitBreaker, tripPinterestCircuitBreaker,
  buildCircuitBreakerErrorPayload, resetPinterestCircuitBreakerForTest
} from '../src/http/circuit-breaker-guard.mjs';
import { evaluateLoopbackCfProxyTrust, buildRemoteDeployScript } from '../scripts/instabox/deploy-preflight.mjs';
import { deployToInstaBox, verifyInstaBoxLiveReadOnly } from '../scripts/instabox/deploy-and-verify.mjs';
import { evaluateCloudflareProxyTrustConfig } from '../scripts/lib/verify-live-evaluators.mjs';
import {
  evaluateCloudflareProxyTrustConfig as verifierEvalCfProxyTrust,
  runLiveReadOnlyVerification
} from '../scripts/verify-live-readonly.mjs';
import {
  TEST_API_KEY, TEST_SHIELD_PIN, TEST_ENCRYPTION_KEY_HEX,
  createMockSql, makeTestApp, loginTestSession, withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const RAW_AUTH_COOKIE = '_pinterest_sess=wave3TrackCSessionToken_778899; _auth=1';
const jsonRes = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers }
});

function mkDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function httpAgentRequest(agent, { port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: reqPath, agent,
      headers: { Connection: 'keep-alive', ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

describe('116. Wave 3 Track C — Cloudflare Proxy Trust, Login Eviction & CSRF Hardening', () => {
  it('1. enforces Zero-Footgun Cloudflare proxy trust and defends locked-out IPs from LRU spray eviction', () => {
    for (const [ip, env, exp] of [
      ['127.0.0.1', {}, true], ['::1', {}, true], ['[::1]', {}, true], ['::ffff:127.0.0.1', {}, true],
      ['198.51.100.9', {}, false], ['not-an-ip', {}, false], ['', {}, false], [null, {}, false],
      ['10.42.5.9', { TRUSTED_PROXY_CIDRS: '10.42.0.0/16' }, true],
      ['::ffff:10.42.5.9', { TRUSTED_PROXY_CIDRS: '10.42.0.0/16' }, true],
      ['127.0.0.1', { TRUSTED_PROXY_CIDRS: '10.42.0.0/16' }, false]
    ]) {
      assert.equal(isTrustedProxyPeerIp(ip, env), exp, `isTrustedProxyPeerIp(${String(ip)})`);
    }

    const mkReq = (remoteAddress, headers = {}) => ({
      ip: remoteAddress, socket: { remoteAddress }, raw: { socket: { remoteAddress } }, headers
    });
    for (const env of [{}, { TRUST_CLOUDFLARE_HEADER: '' }, { TRUST_CLOUDFLARE_HEADER: '0' }, { TRUST_CLOUDFLARE_HEADER: 'true' }]) {
      assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-ray': '8abc-CDG', 'cf-connecting-ip': '203.0.113.55' }), env), '127.0.0.1');
    }
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55' }), { TRUST_CLOUDFLARE_HEADER: '1' }), '203.0.113.55');
    assert.equal(getTrustedClientIp(mkReq('198.51.100.9', { 'cf-ray': '8abc-CDG', 'cf-connecting-ip': '203.0.113.55' }), { TRUST_CLOUDFLARE_HEADER: '1' }), '198.51.100.9');

    // Spray-eviction defense: locked-out IPs survive 2,500 non-locked-out spray keys; 100% locked-out still bounds memory
    _resetLoginRateLimiterForTest();
    try {
      const t0 = 1_765_000_000_000;
      const lockedTargets = ['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.4', '203.0.113.5'];
      for (const ip of lockedTargets) {
        for (let f = 0; f < LOGIN_MAX_FAILURES; f++) recordLoginFailure(ip, t0 + f);
        assert.equal(checkLoginRateLimit(ip, t0 + 100).limited, true);
      }
      for (let i = 0; i < 2500; i++) recordLoginFailure(`spray-${i}`, t0 + 500);
      for (const ip of lockedTargets) {
        assert.equal(checkLoginRateLimit(ip, t0 + 1000).limited, true, `Locked-out IP ${ip} must NOT be evicted by spray`);
      }

      _resetLoginRateLimiterForTest();
      for (let i = 0; i < 2001; i++) {
        for (let f = 0; f < LOGIN_MAX_FAILURES; f++) recordLoginFailure(`locked-${i}`, t0 + i);
      }
      assert.equal(checkLoginRateLimit('locked-0', t0 + 5000).limited, false, 'Oldest locked-out key evicts only when 100% locked out');
      assert.equal(checkLoginRateLimit('locked-1', t0 + 5000).limited, true);
      assert.equal(checkLoginRateLimit('locked-2000', t0 + 5000).limited, true);
    } finally {
      _resetLoginRateLimiterForTest();
    }
  });

  it('2. validates CF-Visitor JSON scheme (<=256B), Host :443 normalization & scheme downgrade rejection in verifyCookieCsrf', async () => {
    const authEnv = { NODE_ENV: 'production', ENVIRONMENT: 'production', API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN };
    const cfEnv = { ...authEnv, TRUST_CLOUDFLARE_HEADER: '1' };
    const issued = issueSessionCookie(authEnv);
    assert.ok(issued?.csrfToken);

    const mkReq = ({ remoteAddress = '127.0.0.1', protocol = 'http', headers = {} } = {}) => ({
      protocol, csrfToken: issued.csrfToken,
      socket: { remoteAddress }, raw: { socket: { remoteAddress } },
      headers: { [CSRF_HEADER_NAME]: issued.csrfToken, 'sec-fetch-site': 'same-origin', ...headers }
    });

    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com', origin: 'https://app.hymum.com', 'cf-visitor': '{"scheme":"https"}' } }), cfEnv).ok, true);
    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com:443', origin: 'https://app.hymum.com', 'cf-visitor': '{"scheme":"https"}' } }), cfEnv).ok, true);

    const downgrade = verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com', origin: 'http://app.hymum.com', 'cf-visitor': '{"scheme":"https"}' } }), cfEnv);
    assert.deepEqual([downgrade.ok, downgrade.status, downgrade.error], [false, 403, 'CSRF_REJECTED']);
    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com', origin: 'http://app.hymum.com', 'cf-visitor': '{"scheme":"https"}' } }), { ...cfEnv, ALLOWED_ORIGINS: 'http://app.hymum.com' }).ok, true);

    // Unset TRUST_CLOUDFLARE_HEADER, untrusted peer, oversized (>256B) & malformed CF-Visitor fail closed; trusted xfp falls back
    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com:443', origin: 'https://app.hymum.com', 'cf-visitor': '{"scheme":"https"}' } }), authEnv).ok, false);
    assert.equal(verifyCookieCsrf(mkReq({ remoteAddress: '198.51.100.9', headers: { host: 'app.hymum.com:443', origin: 'https://app.hymum.com', 'cf-visitor': '{"scheme":"https"}', 'x-forwarded-proto': 'https' } }), cfEnv).ok, false);

    const hugeVisitor = JSON.stringify({ scheme: 'https', pad: 'x'.repeat(280) });
    assert.ok(hugeVisitor.length > 256);
    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com:443', origin: 'https://app.hymum.com', 'cf-visitor': hugeVisitor } }), cfEnv).ok, false);
    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: 'app.hymum.com:443', origin: 'https://app.hymum.com', 'cf-visitor': '{malformed', 'x-forwarded-proto': 'https' } }), cfEnv).ok, true);
    assert.equal(verifyCookieCsrf(mkReq({ headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }), authEnv).ok, true);

    const sql = createMockSql((q) => (/FROM workspaces/i.test(q) ? [{ id: 1, name: 'WS1', slug: 'default', is_default: true }, { id: 2, name: 'WS2', slug: 'ws2', is_default: false }] : []));
    const app = makeTestApp({ sql, env: { TRUST_CLOUDFLARE_HEADER: '1' } });
    _resetLoginRateLimiterForTest();
    try {
      const session = await loginTestSession(app, { pin: TEST_SHIELD_PIN, remoteAddress: '127.0.0.1' });
      const baseHdrs = { 'cf-visitor': '{"scheme":"https"}', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', cookie: session.cookie, [CSRF_HEADER_NAME]: session.csrfToken };
      const okRes = await app.inject({ method: 'POST', url: '/api/workspaces/switch', remoteAddress: '127.0.0.1', headers: { ...baseHdrs, host: 'app.hymum.com:443', origin: 'https://app.hymum.com' }, payload: { workspace_id: 2 } });
      assert.equal(okRes.statusCode, 200);
      const badRes = await app.inject({ method: 'POST', url: '/api/workspaces/switch', remoteAddress: '127.0.0.1', headers: { ...baseHdrs, host: 'app.hymum.com', origin: 'http://app.hymum.com' }, payload: { workspace_id: 2 } });
      assert.deepEqual([badRes.statusCode, badRes.json().error], [403, 'CSRF_REJECTED']);
    } finally {
      _resetLoginRateLimiterForTest();
      await app.close();
    }
  });

  it('3. fails loudly in deploy-preflight, deploy-and-verify & verify-live-readonly when loopback receives CF-Ray without TRUST_CLOUDFLARE_HEADER=1', async () => {
    assert.equal(evaluateLoopbackCfProxyTrust({ cfRayReceived: false, trustCloudflareHeader: '' }).pass, true);
    assert.equal(evaluateLoopbackCfProxyTrust({ cfRayReceived: true, cfRayHeader: '8abc-CDG', trustCloudflareHeader: '1' }).pass, true);
    for (const badVal of ['', '0', 'true', undefined]) {
      const ev = evaluateLoopbackCfProxyTrust({ cfRayReceived: true, cfRayHeader: '8abc-CDG', trustCloudflareHeader: badVal });
      assert.deepEqual([ev.pass, ev.reason], [false, 'LOOPBACK_CF_RAY_WITHOUT_TRUST_CLOUDFLARE_HEADER']);
    }

    const fullScript = buildRemoteDeployScript({ appDir: '/data/app' });
    const marker = "\nnode -e '\n";
    const startIdx = fullScript.indexOf(marker);
    const endIdx = fullScript.indexOf("\n'\ngit ", startIdx);
    assert.ok(startIdx >= 0 && endIdx > startIdx);
    const rawPreFlight = fullScript.slice(startIdx + marker.length, endIdx);

    await withTempSyntheticRepo('pae-w3c-cf-pf-bad-', { '.env': `PORT=3000\nCOOKIE_ENCRYPTION_KEY=${TEST_ENCRYPTION_KEY_HEX}\n` }, async (tmpRoot) => {
      const js = rawPreFlight.replace(JSON.stringify('/data/app/.env'), JSON.stringify(path.join(tmpRoot, '.env')));
      const res = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', env: { ...process.env, CF_RAY_OBSERVED: '1', COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /TRUST_CLOUDFLARE_HEADER/i);
    });
    await withTempSyntheticRepo('pae-w3c-cf-pf-ok-', { '.env': `PORT=3000\nTRUST_CLOUDFLARE_HEADER=1\nCOOKIE_ENCRYPTION_KEY=${TEST_ENCRYPTION_KEY_HEX}\n` }, async (tmpRoot) => {
      const js = rawPreFlight.replace(JSON.stringify('/data/app/.env'), JSON.stringify(path.join(tmpRoot, '.env')));
      const res = spawnSync(process.execPath, ['-e', js], { encoding: 'utf8', env: { ...process.env, CF_RAY_OBSERVED: '1', COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
      assert.equal(res.status, 0, res.stderr);
    });

    await assert.rejects(() => deployToInstaBox({
      apiKey: 'ibk_w3c', machineId: 'm_w3c', appPublicUrl: 'https://edge.test', trustCloudflareHeader: '',
      sleepFn: async () => {}, logger: { log() {} },
      fetchImpl: async () => jsonRes({ status: 'healthy' }, 200, { 'cf-ray': '8abc-IAD' })
    }), /TRUST_CLOUDFLARE_HEADER/i);

    const baseOut = 'HEAD=abcdef1\nSERVICE=active\nERR_500=0\nERR_PG_APP=0\nERR_PG_SVC=0\nPG_RO={"unencrypted_cookies":0,"anchors_dropped":true,"rule_profiles_dropped":true}';
    const failVm = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_w3c', machineId: 'm_w3c', expectedCommitSha: 'abcdef1',
      fetchImpl: async () => jsonRes({ exitCode: 0, stdout: `${baseOut}\nCF_RAY_LOOPBACK=3\nTRUST_CLOUDFLARE_HEADER=\n` })
    });
    assert.deepEqual([failVm.ok, failVm.cfProxyTrust.pass], [false, false]);

    const okVm = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_w3c', machineId: 'm_w3c', expectedCommitSha: 'abcdef1',
      fetchImpl: async () => jsonRes({ exitCode: 0, stdout: `${baseOut}\nCF_RAY_LOOPBACK=3\nTRUST_CLOUDFLARE_HEADER=1\n` })
    });
    assert.deepEqual([okVm.ok, okVm.cfProxyTrust.pass], [true, true]);

    assert.equal(verifierEvalCfProxyTrust, evaluateCloudflareProxyTrustConfig);
    assert.equal(evaluateCloudflareProxyTrustConfig({ targetUrl: 'http://127.0.0.1:3000', cfRayHeader: '8abc-CDG', trustCloudflareHeader: '' }).pass, false);
    assert.equal(evaluateCloudflareProxyTrustConfig({ targetUrl: 'http://localhost:3000', cfRayHeader: '8abc-CDG', trustCloudflareHeader: '0' }).pass, false);
    assert.equal(evaluateCloudflareProxyTrustConfig({ targetUrl: 'http://[::1]:3000', cfRayHeader: '8abc-CDG', trustCloudflareHeader: '1' }).pass, true);
    assert.equal(evaluateCloudflareProxyTrustConfig({ targetUrl: 'http://127.0.0.1:3000', cfRayHeader: '', trustCloudflareHeader: '' }).pass, true);
    assert.equal(evaluateCloudflareProxyTrustConfig({ targetUrl: 'https://app.hymum.com', cfRayHeader: '8abc-CDG', trustCloudflareHeader: '' }).pass, true);
    assert.equal(evaluateCloudflareProxyTrustConfig({ targetUrl: 'https://app.hymum.com', cfRayHeader: '8abc-CDG', trustCloudflareHeader: '0' }).pass, false);

    const stubFetch = (cfRay) => async (url) => {
      const u = String(url);
      if (u.endsWith('/api/health')) return jsonRes({ status: 'healthy', commit: 'abcdef1' }, 200, cfRay ? { 'cf-ray': cfRay } : {});
      if (u.includes('/vendor/')) return new Response('/* asset */', { status: 200, headers: { 'content-type': u.endsWith('.css') ? 'text/css' : 'application/javascript' } });
      return jsonRes({ success: true, workspaces: [{ id: 1, name: 'WS1', is_default: true }] }, 200);
    };
    const cfFail = await runLiveReadOnlyVerification({ APP_PUBLIC_URL: 'http://127.0.0.1:3999', API_SECRET_KEY: TEST_API_KEY, EXPECTED_SHA: 'abcdef1', TRUST_CLOUDFLARE_HEADER: '' }, { fetchImpl: stubFetch('8abc-LB') });
    assert.equal(cfFail.allPassed, false);
    assert.ok(cfFail.checks.some((c) => c.name.includes('Cloudflare Loopback Proxy Trust') && !c.pass));
    const cfOk = await runLiveReadOnlyVerification({ APP_PUBLIC_URL: 'http://127.0.0.1:3999', API_SECRET_KEY: TEST_API_KEY, EXPECTED_SHA: 'abcdef1', TRUST_CLOUDFLARE_HEADER: '1' }, { fetchImpl: stubFetch('8abc-LB') });
    assert.ok(cfOk.checks.some((c) => c.name.includes('Cloudflare Loopback Proxy Trust') && c.pass));
  });
});

describe('116. Wave 3 Track C — TCP Lifecycle Accounting (R2-S4-P1-7) & server-lifecycle Split', () => {
  it('4. preserves server.mjs re-exports and tracks active_http_requests across real HTTP/1.1 keep-alive slow responses & client aborts', async () => {
    assert.strictEqual(ServerAsyncTaskQueue, LifecycleAsyncTaskQueue);
    assert.strictEqual(serverResolveDefaultListenHost, lifecycleResolveDefaultListenHost);

    let gate = mkDeferred();
    let entered = mkDeferred();
    const slowSql = createMockSql((q) => {
      if (/SELECT 1 as alive/i.test(q)) return [{ alive: 1 }];
      if (/FROM workspaces/i.test(q)) {
        entered.resolve();
        return gate.promise.then(() => [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }]);
      }
      return [];
    });

    const srv = await startServer(0, '127.0.0.1', {
      NODE_ENV: 'test', ENVIRONMENT: 'test', API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN, DATABASE_URL: '', SQL_CLIENT: slowSql
    });
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const healthAgent = new http.Agent({ keepAlive: false });
    try {
      const port = srv.address().port;
      const readHealth = async () => (await httpAgentRequest(healthAgent, { port, path: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json;
      assert.equal((await readHealth()).active_http_requests, 0);

      // Slow GET over HTTP/1.1 keep-alive: active_http_requests stays 1 after request.raw 'end'/'close'
      const req1 = httpAgentRequest(keepAliveAgent, { port, path: '/api/workspaces?refresh=true', headers: { 'x-api-key': TEST_API_KEY } });
      await entered.promise;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((await readHealth()).active_http_requests, 1, 'active_http_requests must stay 1 while response is pending');
      gate.resolve();
      assert.equal((await req1).statusCode, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await readHealth()).active_http_requests, 0, 'Must decrement strictly once on reply finish');

      // Slow POST with JSON body reusing keep-alive socket: body end must not drop active_http_requests
      gate = mkDeferred();
      entered = mkDeferred();
      const postBody = JSON.stringify({ workspace_id: 1 });
      const req2 = httpAgentRequest(keepAliveAgent, {
        port, method: 'POST', path: '/api/workspaces/switch',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(postBody)) },
        body: postBody
      });
      await entered.promise;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal((await readHealth()).active_http_requests, 1, 'POST body end must not drop active_http_requests');
      gate.resolve();
      assert.equal((await req2).statusCode, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await readHealth()).active_http_requests, 0);

      // Raw TCP client abort mid-flight before response -> decrements strictly once to 0
      gate = mkDeferred();
      entered = mkDeferred();
      const abortSock = net.connect(port, '127.0.0.1', () => {
        abortSock.write(`GET /api/workspaces?refresh=true HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-api-key: ${TEST_API_KEY}\r\nConnection: keep-alive\r\n\r\n`);
      });
      await entered.promise;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal((await readHealth()).active_http_requests, 1);
      abortSock.destroy();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal((await readHealth()).active_http_requests, 0);
      gate.resolve();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal((await readHealth()).active_http_requests, 0);
    } finally {
      keepAliveAgent.destroy();
      healthAgent.destroy();
      await srv.fastify.close();
    }
  });
});

describe('116. Wave 3 Track C — www_auth Circuit Breaker Isolation (R2-S2-P1-1)', () => {
  it('5. isolates www_auth from www across circuit-breaker, client pinterestFetch/pinterestRequestJson fallback, and HTTP guard', async () => {
    resetAllPinterestCircuitBreakers();
    try {
      assert.strictEqual(hostAuthBreaker, globalPinterestAuthCircuitBreaker);
      assert.deepEqual(
        [globalPinterestAuthCircuitBreaker.name, globalPinterestAuthCircuitBreaker.host, globalPinterestAuthCircuitBreaker.failureThreshold, globalPinterestAuthCircuitBreaker.baseCooldownMs, globalPinterestAuthCircuitBreaker.maxCooldownMs],
        ['pinterest-www-auth', 'www_auth', 3, 30_000, 300_000]
      );
      assert.strictEqual(getPinterestCircuitBreaker('www_auth'), globalPinterestAuthCircuitBreaker);
      assert.strictEqual(getPinterestCircuitBreaker('www'), globalPinterestCircuitBreaker);
      assert.equal(new Set([globalPinterestCircuitBreaker, globalPinterestAuthCircuitBreaker, globalPidgetsCircuitBreaker, globalTrendsCircuitBreaker, globalPinterestApiCircuitBreaker]).size, 5);

      assert.strictEqual(resolvePinterestCircuitBreaker('https://www.pinterest.com/resource/BaseSearchResource/get/', { isAuth: true }), globalPinterestAuthCircuitBreaker);
      assert.strictEqual(resolvePinterestCircuitBreaker('https://www.pinterest.com/resource/BaseSearchResource/get/', { isAuth: false }), globalPinterestCircuitBreaker);
      assert.strictEqual(resolvePinterestCircuitBreaker('https://www.pinterest.com/resource/BaseSearchResource/get/'), globalPinterestCircuitBreaker);
      assert.strictEqual(resolvePinterestCircuitBreaker('https://widgets.pinterest.com/v3/pidgets/pins/info/', { isAuth: true }), globalPidgetsCircuitBreaker);
      assert.strictEqual(resolvePinterestCircuitBreaker('https://trends.pinterest.com/top_trends_filtered/', { isAuth: true }), globalTrendsCircuitBreaker);
      assert.strictEqual(resolvePinterestCircuitBreaker('https://api.pinterest.com/v3/pins/', { isAuth: true }), globalPinterestApiCircuitBreaker);

      const authUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%7D';
      for (let i = 0; i < 3; i++) {
        const r = await pinterestFetch(authUrl, { zone: 'AUTH_COOKIE', cookie: RAW_AUTH_COOKIE, aimdController: null, fetchImpl: async () => new Response('429', { status: 429, headers: { 'retry-after': '60' } }) });
        assert.equal(r.status, 429);
      }
      assert.deepEqual([globalPinterestAuthCircuitBreaker.getState().state, globalPinterestCircuitBreaker.getState().state, globalPinterestCircuitBreaker.getState().consecutiveFailures], ['OPEN', 'CLOSED', 0]);

      await assert.rejects(
        () => pinterestFetch(authUrl, { zone: 'AUTH_COOKIE', cookie: RAW_AUTH_COOKIE, aimdController: null, fetchImpl: async () => jsonRes({ ok: true }) }),
        (err) => err instanceof CircuitBreakerOpenError && err.host === 'www_auth'
      );

      // Guest www & strict-zero-cookie PinResource still route to CLOSED www
      assert.equal((await pinterestFetch(authUrl, { zone: 'ZERO_COOKIE', aimdController: null, fetchImpl: async () => jsonRes({ guest: true }) })).status, 200);
      assert.equal((await pinterestFetch('https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D', { zone: 'AUTH_COOKIE', cookie: RAW_AUTH_COOKIE, aimdController: null, fetchImpl: async () => jsonRes({ pin: true }) })).status, 200);

      // pinterestRequestJson falls back to execGuest on www when www_auth is OPEN and allowGuestRetry=true
      const seenCookies = [];
      const fallbackOut = await pinterestRequestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', {
        endpointKey: 'related_modules', cookie: RAW_AUTH_COOKIE, allowGuestRetry: true, aimdController: null,
        fetchImpl: async (_u, init) => { seenCookies.push(init?.headers?.Cookie || init?.headers?.cookie || ''); return jsonRes({ resource_response: { data: [{ id: '123456789012' }] } }); }
      });
      assert.deepEqual([fallbackOut.ok, fallbackOut.usedAuthCookie, fallbackOut.fallbackFromAuth, fallbackOut.usedGuestFallback], [true, false, true, true]);
      assert.deepEqual(seenCookies, ['']);

      await assert.rejects(
        () => pinterestRequestJson(authUrl, { endpointKey: 'search_pins', cookie: RAW_AUTH_COOKIE, allowGuestRetry: false, aimdController: null, fetchImpl: async () => jsonRes({ ok: true }) }),
        (err) => err instanceof CircuitBreakerOpenError && err.host === 'www_auth'
      );

      resetAllPinterestCircuitBreakers();
      assert.deepEqual([globalPinterestAuthCircuitBreaker.getState().state, await checkPinterestCircuitBreaker({}, 'www_auth'), await checkPinterestCircuitBreaker({}, 'www')], ['CLOSED', null, null]);

      await tripPinterestCircuitBreaker({}, 'auth_burst_429', 90, 'www_auth');
      const authCb = await checkPinterestCircuitBreaker({}, 'www_auth');
      assert.deepEqual([authCb?.active, authCb?.host, await checkPinterestCircuitBreaker({}, 'www')], [true, 'www_auth', null]);
      const errPayload = buildCircuitBreakerErrorPayload(authCb);
      assert.deepEqual([errPayload.body.host, errPayload.headers['X-Circuit-Breaker']], ['www_auth', 'OPEN']);

      resetPinterestCircuitBreakerForTest('www_auth');
      assert.equal(await checkPinterestCircuitBreaker({}, 'www_auth'), null);
      await tripPinterestCircuitBreaker({}, 'guest_burst_429', 90, 'www');
      assert.deepEqual([(await checkPinterestCircuitBreaker({}, 'www'))?.host, await checkPinterestCircuitBreaker({}, 'www_auth')], ['www', null]);
    } finally {
      resetAllPinterestCircuitBreakers();
    }
  });
});
