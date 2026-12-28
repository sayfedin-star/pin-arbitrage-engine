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
 *   8. `newborn-helpers` boundary guards
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { CSRF_HEADER_NAME } from '../src/http/auth-gate.mjs';
import { _resetLoginRateLimiterForTest, getTrustedClientIp } from '../src/http/client-ip.mjs';
import { getCachedOrFetch } from '../src/http/security-and-response.mjs';
import { crossoverCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { SsrfBlockedError, safeExternalFetch, closeSafeExternalFetch, validateSafeExternalUrl } from '../src/lib/net-guard.mjs';
import { fetchUrlGlobalSaves } from '../src/core/pinterest/urls.mjs';
import { buildHuntOverridesFromBody } from '../src/routes/newborn-helpers.mjs';
import {
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  loginTestSession
} from './helpers/mock-harness.mjs';
import { createPooledTestApp, withTestApp } from './helpers/test-app-lifecycle.mjs';

const WORKSPACES_MOCK = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
];

describe('Phase 3 Objective 4.2 — Pure Application-Code Security & Boundary Hardening', () => {
  it('1. trusts CF-Connecting-IP strictly behind trusted proxy + TRUST_CLOUDFLARE_HEADER=1, isolates login lockouts, and caps login at 16 KiB', async () => {
    const mkReq = (remoteAddress, headers = {}, ip = remoteAddress) => ({
      ip, socket: { remoteAddress }, raw: { socket: { remoteAddress } }, headers
    });
    const cfOn = { TRUST_CLOUDFLARE_HEADER: '1' };
    // Zero-Footgun default: unset TRUST_CLOUDFLARE_HEADER + spoofed cf-ray on loopback MUST reject CF-Connecting-IP
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), {}), '127.0.0.1');
    assert.equal(getTrustedClientIp(mkReq('::1', { 'cf-connecting-ip': '203.0.113.56', 'cf-ray': '8abc-CDG' }), {}), '::1');
    assert.equal(getTrustedClientIp(mkReq('::ffff:127.0.0.1', { 'cf-connecting-ip': '2001:db8::42', 'cf-ray': '8abc-CDG' }), {}), '::ffff:127.0.0.1');
    // Explicit TRUST_CLOUDFLARE_HEADER='1' + trusted proxy peer trusts valid CF-Connecting-IP
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), cfOn), '203.0.113.55');
    assert.equal(getTrustedClientIp(mkReq('::1', { 'cf-connecting-ip': '203.0.113.56', 'cf-ray': '8abc-CDG' }), cfOn), '203.0.113.56');
    assert.equal(getTrustedClientIp(mkReq('::ffff:127.0.0.1', { 'cf-connecting-ip': '2001:db8::42', 'cf-ray': '8abc-CDG' }), cfOn), '2001:db8::42');
    assert.equal(getTrustedClientIp(mkReq('203.0.113.55', { 'cf-connecting-ip': '198.51.100.2', 'cf-ray': '8abc-CDG' }), cfOn), '203.0.113.55');
    assert.equal(getTrustedClientIp(mkReq('10.20.1.5', { 'cf-connecting-ip': '203.0.113.77', 'cf-ray': '8abc-CDG' }), { TRUSTED_PROXY_CIDRS: '10.20.0.0/16', TRUST_CLOUDFLARE_HEADER: '1' }), '203.0.113.77');
    assert.equal(getTrustedClientIp(mkReq('::ffff:10.20.1.5', { 'cf-connecting-ip': '203.0.113.78', 'cf-ray': '8abc-CDG' }), { TRUSTED_PROXY_CIDRS: '10.20.0.0/16', TRUST_CLOUDFLARE_HEADER: '1' }), '203.0.113.78');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.79', 'cf-ray': '8abc-CDG' }), { TRUSTED_PROXY_CIDRS: '10.20.0.0/16', TRUST_CLOUDFLARE_HEADER: '1' }), '127.0.0.1');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55' }), {}), '127.0.0.1');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55' }), cfOn), '203.0.113.55');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), { TRUST_CLOUDFLARE_HEADER: '0' }), '127.0.0.1');
    assert.equal(getTrustedClientIp(mkReq('198.51.100.9', { 'cf-connecting-ip': '203.0.113.55', 'cf-ray': '8abc-CDG' }), cfOn), '198.51.100.9');
    assert.equal(getTrustedClientIp(mkReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.55, 198.51.100.1', 'cf-ray': '8abc-CDG' }), cfOn), '127.0.0.1');

    const app = await createPooledTestApp({ sql: createMockSql(() => [{ alive: 1 }]), env: { TRUST_CLOUDFLARE_HEADER: '1' } });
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

    // Without TRUST_CLOUDFLARE_HEADER=1, spoofed cf-ray + cf-connecting-ip on loopback buckets onto 127.0.0.1
    const defaultApp = await createPooledTestApp({ sql: createMockSql(() => [{ alive: 1 }]) });
    _resetLoginRateLimiterForTest();
    try {
      for (let i = 0; i < 5; i++) {
        const r = await defaultApp.inject({
          method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
          headers: { 'content-type': 'application/json', 'cf-ray': 'spoof-ray', 'cf-connecting-ip': `203.0.113.${10 + i}` },
          payload: { pin: '000000' }
        });
        assert.equal(r.statusCode, 401);
      }
      const blockedOnLoopback = await defaultApp.inject({
        method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
        headers: { 'content-type': 'application/json', 'cf-ray': 'spoof-ray', 'cf-connecting-ip': '198.51.100.99' },
        payload: { pin: TEST_SHIELD_PIN }
      });
      assert.equal(blockedOnLoopback.statusCode, 429, 'Unset TRUST_CLOUDFLARE_HEADER must fall back to 127.0.0.1 even with cf-ray');
    } finally {
      _resetLoginRateLimiterForTest();
      await defaultApp.close();
    }
  });

  it('2. hides unauth /api/health commit when proxy headers exist while keeping local loopback & auth diagnostics', async () => {
    const app = await createPooledTestApp({ sql: createMockSql((q) => (q.includes('SELECT 1') ? [{ alive: 1 }] : [])) });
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
    const app = await createPooledTestApp({ sql: createMockSql((q) => (q.includes('FROM workspaces') ? WORKSPACES_MOCK : [])) });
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
    const expectedPerm = 'camera=(), microphone=(), geolocation=(), payment=()';
    await withTestApp({ sql: createMockSql(() => [{ alive: 1 }]) }, async (devApp) => {
      const devHttp = await devApp.inject({ method: 'GET', url: '/api/health' });
      assert.equal(devHttp.headers['permissions-policy'], expectedPerm);
      assert.equal(devHttp.headers['strict-transport-security'], undefined);

      const devHttps = await devApp.inject({ method: 'GET', url: '/api/health', headers: { 'x-forwarded-proto': 'https' } });
      assert.equal(devHttps.headers['permissions-policy'], expectedPerm);
      assert.equal(devHttps.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      const oversized = await devApp.inject({
        method: 'POST', url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: JSON.stringify({ scope: 'workspace', pad: 'a'.repeat(1024 * 1024 + 512) })
      });
      assert.equal(oversized.statusCode, 413);
      assert.equal(oversized.json().error, 'PAYLOAD_TOO_LARGE');
    });

    await withTestApp({
      raw: true,
      env: {
        NODE_ENV: 'production', ENVIRONMENT: 'production',
        API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN,
        DATABASE_URL: '', SQL_CLIENT: createMockSql(() => [{ alive: 1 }])
      }
    }, async (prodApp) => {
      const prodHttp = await prodApp.inject({ method: 'GET', url: '/api/health' });
      assert.equal(prodHttp.headers['permissions-policy'], expectedPerm);
      assert.equal(prodHttp.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
    });
  });

  it('5. executes live SSRF pre-check on POST /api/domains/enrich (400 SSRF_BLOCKED with 0 enrichment DB queries)', async () => {
    const sql = createMockSql((q) => (q.includes('FROM workspaces') ? WORKSPACES_MOCK : []));
    const app = await createPooledTestApp({ sql });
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

  it('6. enforces SSRF blocking via safeExternalFetch and validateSafeExternalUrl across loopback/redirect/metadata targets', async () => {
    await closeSafeExternalFetch();
    assert.equal(validateSafeExternalUrl('https://169.254.169.254/latest/meta-data/').safe, false);
    assert.equal(validateSafeExternalUrl('https://example.com/ads.txt').safe, true);
    await assert.rejects(() => safeExternalFetch('http://127.0.0.1/ssrf-check'), SsrfBlockedError);
    await assert.rejects(() => safeExternalFetch('http://169.254.169.254/latest/meta-data/'), SsrfBlockedError);
    const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const port = srv.address().port;
      await assert.rejects(() => safeExternalFetch(`http://127.0.0.1:${port}/ads.txt`), SsrfBlockedError);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await closeSafeExternalFetch();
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

  it('8. enforces newborn createHttpError boundary validation order and drops dead hydration/board/related_engine_mode aliases', () => {
    assert.throws(
      () => buildHuntOverridesFromBody({ guest_only_discovery: 'yes' }),
      (err) => err.status === 400 && err.statusCode === 400 && err.code === 'BAD_REQUEST' && err.message === 'guest_only_discovery must be a boolean.'
    );
    assert.throws(
      () => buildHuntOverridesFromBody({ capsule_mode: 'bogus' }),
      (err) => err.status === 400 && err.statusCode === 400 && err.code === 'BAD_REQUEST' && /Invalid capsule_mode/i.test(err.message)
    );
    const sanitized = buildHuntOverridesFromBody({
      related_engine_mode: 'personalized',
      max_pin_hydrations_per_run: 100,
      hydration: { max_pin_hydrations_per_run: 200 },
      paths: { boards: { enabled: true, max_boards_per_keyword: 99, max_boards: 2, target_pins_per_board: 100 } }
    });
    assert.equal('related_engine_mode' in sanitized.discovery, false);
    assert.equal(sanitized.discovery.hydration, undefined);
    assert.equal(sanitized.discovery.surfaces.fresh_boards.max_boards_per_keyword, 50);
    assert.equal('max_boards' in sanitized.discovery.surfaces.fresh_boards, false);
  });
});
