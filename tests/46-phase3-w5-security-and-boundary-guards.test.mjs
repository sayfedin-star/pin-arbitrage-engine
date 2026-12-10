/**
 * tests/46-phase3-w5-security-and-boundary-guards.test.mjs
 *
 * Behavioral security & boundary guard regressions for Objective 4.2 (w5):
 *   1. `client-ip.mjs` + `auth-gate.mjs` trusted proxy & `CF-Connecting-IP` lockout + 16 KiB login limit
 *   2. Unauth `/api/health` `commit` proxy-header gate
 *   3. Browser-scoped `POST /api/cache/invalidate` vs machine `x-api-key` global flush
 *   4. `Permissions-Policy`, conditional HSTS, & `1 MiB` global `bodyLimit`
 *   5. Live SSRF pre-check (`if (!ssrfCheck.safe)`) on `POST /api/domains/enrich`
 *   6. `net-guard.mjs` tuple headers redirect stripping & `15_000` ms default timeout
 *   7. `urls.mjs` `2 MiB` bounded stream read & `.text()` mock fallback
 *   8. `creators-route-helpers`, `account-related-helpers`, & `newborn-helpers` guards
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CSRF_HEADER_NAME,
  _resetLoginRateLimiterForTest,
  isTrustedProxyPeerIp,
  getTrustedClientIp
} from '../src/http/auth-gate.mjs';
import { getCachedOrFetch } from '../src/http/security-and-response.mjs';
import { crossoverCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { createPinnedSafeFetch, stripCrossOriginRedirectHeaders } from '../src/lib/net-guard.mjs';
import { fetchUrlGlobalSaves } from '../src/core/pinterest/urls.mjs';
import { buildHuntOverridesFromBody } from '../src/routes/newborn-helpers.mjs';
import { resolveAndEnsureSeedPins } from '../scripts/lib/account-related-helpers.mjs';
import { createFastifyApp } from '../src/server.mjs';
import {
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  makeTestApp,
  loginTestSession
} from './helpers/mock-harness.mjs';

const WORKSPACES_MOCK = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
];

describe('Phase 3 Objective 4.2 — Pure Application-Code Security & Boundary Hardening', () => {
  it('1. trusts CF-Connecting-IP strictly behind trusted proxy + CF signal, isolates login lockouts, and caps login at 16 KiB', async () => {
    assert.equal(isTrustedProxyPeerIp('127.0.0.1', {}), true);
    assert.equal(isTrustedProxyPeerIp('::1', {}), true);
    assert.equal(isTrustedProxyPeerIp('::ffff:127.0.0.1', {}), true);
    assert.equal(isTrustedProxyPeerIp('203.0.113.55', {}), false);
    assert.equal(isTrustedProxyPeerIp('not-an-ip', {}), false);
    assert.equal(isTrustedProxyPeerIp('10.20.1.5', { TRUSTED_PROXY_CIDRS: '10.20.0.0/16' }), true);
    assert.equal(isTrustedProxyPeerIp('::ffff:10.20.1.5', { TRUSTED_PROXY_CIDRS: '10.20.0.0/16' }), true);
    assert.equal(isTrustedProxyPeerIp('127.0.0.1', { TRUSTED_PROXY_CIDRS: '10.20.0.0/16' }), false);

    const mkReq = (remoteAddress, headers = {}, ip = remoteAddress) => ({
      ip, socket: { remoteAddress }, raw: { socket: { remoteAddress } }, headers
    });
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), {}), '203.0.113.55');
    assert.equal(getTrustedClientIp(mkReq('::ffff:127.0.0.1', { 'cf-connecting-ip': '2001:db8::42', 'cf-ray': '8abc-CDG' }), {}), '2001:db8::42');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55' }), {}), '127.0.0.1');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55' }), { TRUST_CLOUDFLARE_HEADER: '1' }), '203.0.113.55');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), { TRUST_CLOUDFLARE_HEADER: '0' }), '127.0.0.1');
    assert.equal(getTrustedClientIp(mkReq('198.51.100.9', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), { TRUST_CLOUDFLARE_HEADER: '1' }), '198.51.100.9');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55, 198.51.100.1', 'cf-ray': '8abc-CDG' }), {}), '127.0.0.1');

    const app = makeTestApp({ sql: createMockSql(() => [{ alive: 1 }]) });
    _resetLoginRateLimiterForTest();
    try {
      const attackerHdrs = { 'content-type': 'application/json', 'cf-ray': '8abc-CDG', 'cf-connecting-ip': '203.0.113.77' };
      for (let i = 0; i < 5; i++) {
        const r = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1', headers: attackerHdrs, payload: { pin: '000000' } });
        assert.equal(r.statusCode, 401);
      }
      const locked = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1', headers: attackerHdrs, payload: { pin: TEST_SHIELD_PIN } });
      assert.equal(locked.statusCode, 429);

      const distinctUser = await app.inject({
        method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
        headers: { 'content-type': 'application/json', 'cf-ray': '8abc-CDG', 'cf-connecting-ip': '198.51.100.88' },
        payload: { pin: TEST_SHIELD_PIN }
      });
      assert.equal(distinctUser.statusCode, 200, 'Distinct CF-Connecting-IP must not inherit attacker lockout');

      const hugeLogin = await app.inject({
        method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ pin: TEST_SHIELD_PIN, pad: 'x'.repeat(20 * 1024) })
      });
      assert.equal(hugeLogin.statusCode, 413);
      assert.equal(hugeLogin.json().error, 'PAYLOAD_TOO_LARGE');
    } finally {
      _resetLoginRateLimiterForTest();
      await app.close();
    }
  });

  it('2. hides unauth /api/health commit when proxy headers exist while keeping local loopback & auth diagnostics', async () => {
    const app = makeTestApp({ sql: createMockSql((q) => (q.includes('SELECT 1') ? [{ alive: 1 }] : [])) });
    try {
      const localDirect = await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1' });
      assert.equal(localDirect.statusCode, 200);
      assert.ok(typeof localDirect.json().commit === 'string' && localDirect.json().commit.length > 0);

      for (const headers of [
        { 'cf-ray': '8abc-IAD' },
        { 'cf-connecting-ip': '203.0.113.10' },
        { 'x-forwarded-for': '127.0.0.1' },
        { 'cf-ray': '8abc-IAD', 'cf-connecting-ip': '203.0.113.10' }
      ]) {
        const proxied = await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1', headers });
        assert.equal(proxied.statusCode, 200);
        assert.equal(proxied.json().commit, undefined, `Unauth /api/health must omit commit for ${JSON.stringify(headers)}`);
      }

      const authProxied = await app.inject({
        method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1',
        headers: { 'x-api-key': TEST_API_KEY, 'cf-ray': '8abc-IAD', 'cf-connecting-ip': '203.0.113.10' }
      });
      assert.equal(authProxied.statusCode, 200);
      assert.ok(typeof authProxied.json().commit === 'string' && authProxied.json().commit.length > 0);
    } finally {
      await app.close();
    }
  });

  it('3. scopes POST /api/cache/invalidate for browser callers while keeping direct machine x-api-key global flush', async () => {
    const app = makeTestApp({ sql: createMockSql((q) => (q.includes('FROM workspaces') ? WORKSPACES_MOCK : [])) });
    _resetLoginRateLimiterForTest();
    try {
      const session = await loginTestSession(app, { pin: TEST_SHIELD_PIN, remoteAddress: '198.51.100.31' });
      assert.equal(session.res.statusCode, 200);

      let ws2EdgeFetches = 0;
      const seedCaches = async () => {
        crossoverCache.set('ws:1:folder:10', { v: 1 });
        crossoverCache.set('ws:2:folder:20', { v: 2 });
        pulseMemoryCache.set('ws:1:pulse:all:24h', { v: 1 });
        pulseMemoryCache.set('ws:2:pulse:all:24h', { v: 2 });
        await getCachedOrFetch('ws:1:domains:w5', async () => ({ v: 1 }), 60000, 60000);
        await getCachedOrFetch('ws:2:domains:w5', async () => ({ v: ++ws2EdgeFetches }), 60000, 60000);
      };

      const browserVariants = [
        {
          label: 'pae_session',
          headers: {
            host: 'app.hymum.com', origin: 'https://app.hymum.com', 'sec-fetch-site': 'same-origin',
            'content-type': 'application/json', 'x-workspace-id': '1',
            cookie: session.cookie, [CSRF_HEADER_NAME]: session.csrfToken
          }
        },
        {
          label: 'wake_shield_cookie',
          headers: {
            'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json',
            cookie: 'pae_shield_auth=signed_edge_token; pae_workspace_id=1'
          }
        },
        {
          label: 'edge_auth_cookie_header',
          headers: {
            'x-api-key': TEST_API_KEY, 'x-workspace-id': '1',
            'x-pae-edge-auth': 'cookie', 'content-type': 'application/json'
          }
        }
      ];

      for (const variant of browserVariants) {
        await seedCaches();
        const foreignRes = await app.inject({
          method: 'POST', url: '/api/cache/invalidate', headers: variant.headers,
          payload: { workspace_id: 2, scope: 'workspace' }
        });
        assert.equal(foreignRes.statusCode, 403, `${variant.label} foreign workspace_id must return 403`);
        assert.equal(foreignRes.json().error, 'CROSS_WORKSPACE_CACHE_FLUSH_FORBIDDEN');
        assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { v: 2 });

        const beforeEdge = ws2EdgeFetches;
        const globalAttempt = await app.inject({
          method: 'POST', url: '/api/cache/invalidate', headers: variant.headers, payload: { scope: 'global' }
        });
        assert.equal(globalAttempt.statusCode, 200);
        assert.equal(globalAttempt.json().invalidated_all_workspaces, false, `${variant.label} must force isGlobal=false`);
        assert.equal(globalAttempt.json().workspace_id, 1);
        assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
        assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { v: 2 });
        assert.deepEqual(pulseMemoryCache.get('ws:2:pulse:all:24h'), { v: 2 });
        await getCachedOrFetch('ws:2:domains:w5', async () => ({ v: ++ws2EdgeFetches }), 60000, 60000);
        assert.equal(ws2EdgeFetches, beforeEdge);
      }

      await seedCaches();
      const beforeMachine = ws2EdgeFetches;
      const machineRes = await app.inject({
        method: 'POST', url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { scope: 'global', event: 'gha_consolidate' }
      });
      assert.equal(machineRes.statusCode, 200);
      assert.equal(machineRes.json().invalidated_all_workspaces, true);
      assert.equal(crossoverCache.get('ws:2:folder:20'), undefined);
      await getCachedOrFetch('ws:2:domains:w5', async () => ({ v: ++ws2EdgeFetches }), 60000, 60000);
      assert.equal(ws2EdgeFetches, beforeMachine + 1);
    } finally {
      _resetLoginRateLimiterForTest();
      await app.close();
    }
  });

  it('4. enforces Permissions-Policy, conditional HSTS, and 1 MiB global bodyLimit on Fastify server', async () => {
    const devApp = makeTestApp({ sql: createMockSql(() => [{ alive: 1 }]) });
    const prodApp = createFastifyApp({
      NODE_ENV: 'production', ENVIRONMENT: 'production',
      API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN,
      DATABASE_URL: '', SQL_CLIENT: createMockSql(() => [{ alive: 1 }])
    });
    try {
      const expectedPerm = 'camera=(), microphone=(), geolocation=(), payment=()';
      const devHttp = await devApp.inject({ method: 'GET', url: '/api/health' });
      assert.equal(devHttp.headers['permissions-policy'], expectedPerm);
      assert.equal(devHttp.headers['strict-transport-security'], undefined);

      const devHttps = await devApp.inject({ method: 'GET', url: '/api/health', headers: { 'x-forwarded-proto': 'https' } });
      assert.equal(devHttps.headers['permissions-policy'], expectedPerm);
      assert.equal(devHttps.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      const prodHttp = await prodApp.inject({ method: 'GET', url: '/api/health' });
      assert.equal(prodHttp.headers['permissions-policy'], expectedPerm);
      assert.equal(prodHttp.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      const oversized = await devApp.inject({
        method: 'POST', url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: JSON.stringify({ scope: 'workspace', pad: 'a'.repeat(1024 * 1024 + 512) })
      });
      assert.equal(oversized.statusCode, 413);
      assert.equal(oversized.json().error, 'PAYLOAD_TOO_LARGE');
    } finally {
      await devApp.close();
      await prodApp.close();
    }
  });

  it('5. executes live SSRF pre-check on POST /api/domains/enrich (400 SSRF_BLOCKED with 0 enrichment DB queries)', async () => {
    const sql = createMockSql((q) => (q.includes('FROM workspaces') ? WORKSPACES_MOCK : []));
    const app = makeTestApp({ sql });
    try {
      const before = sql.calls.length;
      const res = await app.inject({
        method: 'POST', url: '/api/domains/enrich',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { domain: 'localhost.localdomain' }
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error, 'SSRF_BLOCKED');
      assert.equal(sql.calls.slice(before).filter((c) => !c.sql.includes('FROM workspaces')).length, 0);
    } finally {
      await app.close();
    }
  });

  it('6. handles tuple headers across cross-origin redirects and applies default 15_000 ms timeout in net-guard', async () => {
    const tuples = [
      ['Authorization', 'Bearer secret'], ['Cookie', 'sid=1'], ['Proxy-Authorization', 'Basic x'],
      ['x-api-key', 'k'], ['Accept', 'text/plain'], ['X-Custom', 'keep']
    ];
    assert.deepEqual(stripCrossOriginRedirectHeaders(tuples, 'https://a.example.org', 'https://a.example.org'), tuples);
    assert.deepEqual(
      stripCrossOriginRedirectHeaders(tuples, 'https://a.example.org', 'https://b.example.org'),
      [['Accept', 'text/plain'], ['X-Custom', 'keep']]
    );

    const seen = [];
    const safeFetch = createPinnedSafeFetch({
      lookupFn: async () => [{ address: '1.1.1.1', family: 4 }],
      fetchFn: async (url, init) => {
        seen.push({ url, headers: init.headers, signal: init.signal });
        if (url.startsWith('https://origin-a.example.org')) {
          return new Response(null, { status: 302, headers: { location: 'https://origin-b.example.org/final' } });
        }
        return new Response('ok', { status: 200 });
      }
    });
    try {
      const res = await safeFetch('https://origin-a.example.org/start', { headers: [['Authorization', 'Bearer sec'], ['X-Keep', 'yes']] });
      assert.equal(res.status, 200);
      assert.equal(seen.length, 2);
      assert.ok(seen[0].signal instanceof AbortSignal);
      assert.deepEqual(seen[1].headers, [['X-Keep', 'yes']]);

      seen.length = 0;
      await safeFetch('https://origin-b.example.org/zero-timeout', { timeoutMs: 0 });
      assert.ok(seen[0].signal instanceof AbortSignal);

      seen.length = 0;
      await safeFetch('https://origin-b.example.org/no-timeout', { disableTimeout: true });
      assert.equal(seen[0].signal, undefined);
    } finally {
      await safeFetch.close();
    }
  });

  it('7. bounds fetchUrlGlobalSaves to 2 MiB stream reads with cancellation and supports minimal .text() mocks', async () => {
    const origFetch = globalThis.fetch;
    try {
      let cancelled = false;
      let pulls = 0;
      globalThis.fetch = async () => new Response(new ReadableStream({
        pull(ctrl) { pulls += 1; ctrl.enqueue(new Uint8Array(512 * 1024).fill(65)); },
        cancel() { cancelled = true; }
      }), { status: 200 });
      const streamRes = await fetchUrlGlobalSaves('https://publisher.example.org/article');
      assert.equal(streamRes.ok, false);
      assert.equal(streamRes.error, 'response_too_large');
      assert.equal(cancelled, true);
      assert.ok(pulls <= 6);

      globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => 'receiveCount({"count": 321})' });
      const mockRes = await fetchUrlGlobalSaves('https://publisher.example.org/article');
      assert.equal(mockRes.ok, true);
      assert.equal(mockRes.count, 321);

      globalThis.fetch = async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => 'x'.repeat(2 * 1024 * 1024 + 16) });
      const hugeMock = await fetchUrlGlobalSaves('https://publisher.example.org/article-oversized');
      assert.equal(hugeMock.ok, false);
      assert.equal(hugeMock.error, 'response_too_large');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('8. enforces creators related pin_ids validation/admission, account-related full_sweep guard, and newborn createHttpError order', async () => {
    assert.throws(
      () => buildHuntOverridesFromBody({ guest_only_discovery: 'yes' }),
      (err) => err.status === 400 && err.statusCode === 400 && err.code === 'BAD_REQUEST' && err.message === 'guest_only_discovery must be a boolean.'
    );
    assert.throws(
      () => buildHuntOverridesFromBody({ related_engine_mode: 'bogus' }),
      (err) => err.status === 400 && err.statusCode === 400 && err.code === 'BAD_REQUEST' && /Invalid related_engine_mode/i.test(err.message)
    );

    const seedSql = createMockSql(() => []);
    assert.deepEqual(await resolveAndEnsureSeedPins(seedSql, {
      workspaceId: 2, competitorId: 77, username: 'chef_ws2', targetPinIdsArg: 'abc100000000000001def, 12345, not_numeric'
    }), []);
    assert.equal(seedSql.calls.length, 0);

    assert.deepEqual(await resolveAndEnsureSeedPins(seedSql, {
      workspaceId: 2, competitorId: 77, username: 'chef_ws2', targetPinIdsArg: 'foo100000000000001bar, 12345, 200000000000002'
    }), ['200000000000002']);
    const metaQ = seedSql.calls.find((c) => c.sql.includes('FROM competitor_board_pins cbp'));
    assert.ok(metaQ);
    assert.match(metaQ.sql, /JOIN competitor_profiles cp ON cp\.id = cbp\.competitor_id/i);
    assert.match(metaQ.sql, /workspace_watchlist ww_fs[\s\S]*sweep_mode = 'full_sweep'/i);

    const origFetch = globalThis.fetch;
    const prevGhToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ghp_test_w5_token';
    let ghDispatches = 0;
    globalThis.fetch = async () => { ghDispatches += 1; return new Response(null, { status: 204 }); };
    const relSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces')) return WORKSPACES_MOCK;
      if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ id: 77, username: 'ws1_creator', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (q.includes('WITH visible_pins')) return (vals.find((v) => Array.isArray(v)) || []).filter((id) => id === '100000000000077').map((pin_id) => ({ pin_id }));
      return [];
    });
    const relApp = makeTestApp({ sql: relSql });
    try {
      const headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
      const postRel = (payload) => relApp.inject({ method: 'POST', url: '/api/creators/related-pins/dispatch-workflow', headers, payload });

      assert.equal((await postRel({ competitor_id: 77, pin_ids: ['100000000000077', 'bad_pin'] })).statusCode, 400);
      assert.equal((await postRel({ competitor_id: 77, pin_ids: '12345' })).statusCode, 400);
      const fiftyOne = Array.from({ length: 51 }, (_, i) => String(100000000000000n + BigInt(i)));
      assert.equal((await postRel({ competitor_id: 77, pin_ids: fiftyOne })).statusCode, 400);
      assert.equal((await postRel({ competitor_id: 77, pin_ids: ['999999999999999'] })).statusCode, 404);
      assert.equal(ghDispatches, 0);

      assert.equal((await postRel({ competitor_id: 77, pin_ids: ['100000000000077'] })).statusCode, 200);
      assert.equal(ghDispatches, 1);
    } finally {
      await relApp.close();
      globalThis.fetch = origFetch;
      if (prevGhToken !== undefined) process.env.GITHUB_TOKEN = prevGhToken;
      else delete process.env.GITHUB_TOKEN;
    }
  });
});
