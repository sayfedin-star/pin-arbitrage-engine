/**
 * tests/instabox/wake-shield-worker.test.mjs
 *
 * Relocated Cloudflare Wake-Shield Worker & Free-Tier Lifecycle Compliance Suite:
 * - SHIELD_PIN isolation, AUTH_MISCONFIGURED guard, proxy x-api-key overwrite, cooldownUntil,
 *   cold wake 503 JSON, KV & ShieldRateLimiter DO, HEAD /logout, and renderWakingHtml.
 * - Free-Tier compliance: 60s `edge-wake-<machineId>-<bucket60s>` keys, `paused`/`suspended`
 *   -> `/resume` (with `/start` fallback), `stopped` -> `/start`, transitional-state non-interference,
 *   HTTP 429 Retry-After (header & JSON), and HTTP 409 operation conflict polling & cooldown.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import wakeShieldWorker, {
  _resetWakeShieldState,
  ShieldRateLimiter,
  issueShieldCookieToken,
  renderWakingHtml
} from '../../workers/wake-shield/src/index.mjs';
import {
  buildEdgeWakeIdempotencyKey,
  triggerInstaBoxWake
} from '../../workers/wake-shield/src/origin-proxy.mjs';
import { parseRetryAfterSeconds } from '../../workers/wake-shield/src/crypto-auth.mjs';
import { withMockedGlobalFetch } from '../helpers/mock-harness.mjs';

describe('InstaBox Edge Wake-Shield Worker, ShieldRateLimiter DO & Free-Tier Lifecycle Compliance', () => {
  it('enforces SHIELD_PIN isolation, AUTH_MISCONFIGURED guard, proxy overwrite, cooldownUntil, KV/DO rate limits & HEAD /logout', async () => {
  _resetWakeShieldState();
  const env = {
    SHIELD_PIN: 'pin-only-1234',
    API_SECRET_KEY: 'real-origin-api-secret-xyz',
    INSTABOX_API_KEY: 'ibk_test_key_1234567890',
    INSTABOX_MACHINE_ID: 'm_test_machine'
  };

  // 1. SHIELD_PIN rejected in x-api-key and Authorization: Bearer
  const pinHeaderRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': env.SHIELD_PIN } }),
    env,
    {}
  );
  assert.equal(pinHeaderRes.status, 401);
  assert.equal(pinHeaderRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(pinHeaderRes.headers.get('X-Frame-Options'), 'DENY');

  const pinBearerRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/overview', { headers: { Authorization: `Bearer ${env.SHIELD_PIN}` } }),
    env,
    {}
  );
  assert.equal(pinBearerRes.status, 401);

  // 2. Reject SHIELD_PIN === API_SECRET_KEY fail-closed with 503 AUTH_MISCONFIGURED
  const sameSecretRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': 'identical-secret-value' } }),
    { SHIELD_PIN: 'identical-secret-value', API_SECRET_KEY: 'identical-secret-value' },
    {}
  );
  assert.equal(sameSecretRes.status, 503);
  assert.equal((await sameSecretRes.json()).error, 'AUTH_MISCONFIGURED');

  // 3. Cookie & API-key proxy overwrite x-api-key and x-pae-edge-auth; internal polls stamp shield_probe
  const validCookie = await issueShieldCookieToken(env.SHIELD_PIN);
  let capturedOriginApiKey = null;
  let capturedEdgeAuth = null;
  let capturedHealthEdgeAuth = null;
  let cancelledBodies = 0;

  await withMockedGlobalFetch(async (reqOrUrl) => {
    const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
    if (req.url.includes('/api/overview')) {
      capturedOriginApiKey = req.headers.get('x-api-key');
      capturedEdgeAuth = req.headers.get('x-pae-edge-auth');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }, async () => {
    const proxyRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/overview', {
        headers: {
          Cookie: `pae_shield_auth=${validCookie}`,
          'x-api-key': 'spoofed-wrong-key',
          'x-pae-edge-auth': 'api_key'
        }
      }),
      env,
      {}
    );
    assert.equal(proxyRes.status, 200);
    assert.equal(capturedOriginApiKey, env.API_SECRET_KEY);
    assert.equal(capturedEdgeAuth, 'cookie');

    const machineProxyRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/overview', {
        headers: { 'x-api-key': env.API_SECRET_KEY, 'x-pae-edge-auth': 'cookie' }
      }),
      env,
      {}
    );
    assert.equal(machineProxyRes.status, 200);
    assert.equal(capturedEdgeAuth, 'api_key');
  });

  _resetWakeShieldState();
  await withMockedGlobalFetch(async (reqOrUrl) => {
    const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
    if (req.url.includes('/api/health')) {
      capturedHealthEdgeAuth = req.headers.get('x-pae-edge-auth');
      return { ok: false, status: 502, bodyUsed: false, body: { cancel: async () => { cancelledBodies += 1; } } };
    }
    if (req.url.includes('/v1/machines/m_test_machine') && req.method === 'GET') {
      return new Response(JSON.stringify({
        state: 'running',
        runtime: { ready: true },
        cooldownUntil: '2020-01-01T00:00:00.000Z'
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }, async () => {
    const wakeStatusRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-wake-status?meta=1', { headers: { 'x-api-key': env.API_SECRET_KEY } }),
      env,
      {}
    );
    assert.equal(wakeStatusRes.status, 200);
    const body = await wakeStatusRes.json();
    assert.equal(body.state, 'running');
    assert.equal(body.cooldownUntil, null);
    assert.equal(capturedHealthEdgeAuth, 'shield_probe');
    assert.ok(cancelledBodies >= 1);
  });

  _resetWakeShieldState();
  let discardedTunnelBody = 0;
  let capturedTunnelHealthEdgeAuth = null;
  await withMockedGlobalFetch(async (reqOrUrl) => {
    const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
    if (req.url.includes('/api/health')) {
      capturedTunnelHealthEdgeAuth = req.headers.get('x-pae-edge-auth');
      return { ok: false, status: 502, headers: new Headers(), bodyUsed: false, body: { cancel: async () => { discardedTunnelBody += 1; } } };
    }
    if (req.url.includes('api.instabox.sh')) {
      if (req.method === 'GET') {
        return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 'op_1', state: 'resuming', phase: 'booting' }), { status: 202 });
    }
    return { ok: false, status: 502, headers: new Headers(), bodyUsed: false, body: { cancel: async () => { discardedTunnelBody += 1; } } };
  }, async () => {
    const coldApiRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/keywords', { headers: { 'x-api-key': env.API_SECRET_KEY } }),
      env,
      {}
    );
    assert.equal(coldApiRes.status, 503);
    assert.ok(Number(coldApiRes.headers.get('Retry-After')) >= 1);
    assert.equal(coldApiRes.headers.get('X-Frame-Options'), 'DENY');
    const coldApiBody = await coldApiRes.json();
    assert.equal(coldApiBody.success, false);
    assert.equal(coldApiBody.error, 'INSTANCE_WAKING');
    assert.equal(capturedTunnelHealthEdgeAuth, 'shield_probe');
    assert.ok(discardedTunnelBody >= 1);
  });

  // 4. KV rate-limit lockout after 5 failed PIN attempts
  const kvStore = new Map();
  const kvEnv = {
    ...env,
    SHIELD_RATE_LIMIT_KV: {
      get: async (k) => kvStore.get(k) ?? null,
      put: async (k, v) => { kvStore.set(k, v); },
      delete: async (k) => { kvStore.delete(k); }
    }
  };
  for (let i = 0; i < 5; i++) {
    const r = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ pin: 'wrong-pin' })
      }),
      kvEnv,
      {}
    );
    assert.equal(r.status, 401);
  }
  const lockedKvRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ pin: env.SHIELD_PIN })
    }),
    kvEnv,
    {}
  );
  assert.equal(lockedKvRes.status, 429);
  assert.ok(kvStore.size >= 1);

  // 5. ShieldRateLimiter Durable Object unit & end-to-end Worker integration
  const makeMemoryStorage = () => {
    const map = new Map();
    return {
      get: async (k) => map.get(k),
      put: async (k, v) => { map.set(k, v); },
      delete: async (k) => { map.delete(k); }
    };
  };
  const doInstance = new ShieldRateLimiter({ storage: makeMemoryStorage() }, {});
  const t0 = 1_750_000_000_000;
  const initCheck = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0, windowMs: 60_000, maxFailures: 3 })
  }))).json();
  assert.deepEqual(initCheck, { limited: false, retryAfterSec: 0, count: 0 });
  for (let i = 0; i < 3; i++) {
    await doInstance.fetch(new Request('https://rate-limit.internal/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + (i * 1000), windowMs: 60_000, maxFailures: 3 })
    }));
  }
  const doLocked = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + 5000, windowMs: 60_000, maxFailures: 3 })
  }))).json();
  assert.equal(doLocked.limited, true);
  assert.equal(doLocked.count, 3);
  const afterWindow = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + 65_000, windowMs: 60_000, maxFailures: 3 })
  }))).json();
  assert.equal(afterWindow.limited, false);

  _resetWakeShieldState();
  const doInstances = new Map();
  const doEnv = {
    SHIELD_PIN: 'distinct-pin-4455',
    API_SECRET_KEY: 'distinct-origin-secret-9988',
    SHIELD_RATE_LIMIT_DO: {
      idFromName: (name) => name,
      get: (id) => {
        if (!doInstances.has(id)) doInstances.set(id, new ShieldRateLimiter({ storage: makeMemoryStorage() }, {}));
        return doInstances.get(id);
      }
    }
  };
  for (let i = 0; i < 5; i++) {
    const failRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
        body: JSON.stringify({ pin: 'bad-pin' })
      }),
      doEnv,
      {}
    );
    assert.equal(failRes.status, 401);
  }
  assert.equal((await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
      body: JSON.stringify({ pin: doEnv.SHIELD_PIN })
    }),
    doEnv,
    {}
  )).status, 429);

  await doInstances.get('198.51.100.55').fetch(new Request('https://rate-limit.internal/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.55' })
  }));
  assert.equal((await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
      body: JSON.stringify({ pin: doEnv.SHIELD_PIN })
    }),
    doEnv,
    {}
  )).status, 200);

  // 6. HEAD /logout returns 200 with empty body and no Set-Cookie; renderWakingHtml clears secTimer
  const headLogoutRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/logout', { method: 'HEAD' }),
    doEnv,
    {}
  );
  assert.equal(headLogoutRes.status, 200);
  assert.equal(headLogoutRes.headers.get('Set-Cookie'), null);
  assert.equal(await headLogoutRes.text(), '');

  const wakingHtml = renderWakingHtml({ errorCode: 'machine_cooldown', retryAfterSeconds: 240 });
  assert.ok(wakingHtml.includes('maxPollSec'));
  assert.ok(wakingHtml.includes('clearInterval(secTimer)'));
  _resetWakeShieldState();
  });

  it('enforces Free-Tier 60s edge-wake keys, /resume + /start routing, transitional non-interference, 429 Retry-After & 409 conflict/cooldown', async () => {
    const tBase = 1_760_000_040_000; // bucket = Math.floor(tBase / 60000)
    assert.equal(
      buildEdgeWakeIdempotencyKey('m_edge1', tBase),
      `edge-wake-m_edge1-${Math.floor(tBase / 60000)}`
    );
    assert.equal(buildEdgeWakeIdempotencyKey('m_edge1', tBase), buildEdgeWakeIdempotencyKey('m_edge1', tBase + 15_000));
    assert.notEqual(buildEdgeWakeIdempotencyKey('m_edge1', tBase), buildEdgeWakeIdempotencyKey('m_edge1', tBase + 60_000));

    // parseRetryAfterSeconds covers numeric header, HTTP-date header, JSON fields, and cooldownUntil
    assert.equal(parseRetryAfterSeconds('19', null, tBase), 19);
    assert.equal(parseRetryAfterSeconds(new Date(tBase + 25_000).toUTCString(), null, tBase), 25);
    assert.equal(parseRetryAfterSeconds(null, { error: { retry_after_seconds: 14 } }, tBase), 14);
    assert.equal(parseRetryAfterSeconds(null, { cooldownUntil: new Date(tBase + 90_000).toISOString() }, tBase), 90);

    // 1. All 5 transitional states issue ZERO wake POST calls
    for (const st of ['pausing', 'suspending', 'stopping', 'resuming', 'starting']) {
      _resetWakeShieldState();
      const postUrls = [];
      await withMockedGlobalFetch(async (url, init = {}) => {
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'POST') postUrls.push(String(url));
        return new Response(JSON.stringify({ state: st, operationId: `op_${st}` }), { status: 200 });
      }, async () => {
        const res = await triggerInstaBoxWake('m_trans', 'ibk_test');
        assert.deepEqual([res.triggered, res.state, postUrls.length], [false, st, 0]);
      });
    }

    // 2. paused & suspended use POST /resume; safe fallback to POST /start on 404/405 with SAME idempotency key
    _resetWakeShieldState();
    const resumeCalls = [];
    await withMockedGlobalFetch(async (url, init = {}) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') return new Response(JSON.stringify({ state: 'suspended' }), { status: 200 });
      resumeCalls.push({ url: String(url), key: init?.headers?.['Idempotency-Key'] });
      if (String(url).endsWith('/resume')) return new Response(JSON.stringify({ error: { code: 'not_found' } }), { status: 404 });
      return new Response(JSON.stringify({ id: 'op_fb', state: 'starting' }), { status: 202 });
    }, async () => {
      const res = await triggerInstaBoxWake('m_fb', 'ibk_test');
      assert.equal(res.triggered, true);
      assert.equal(resumeCalls.length, 2);
      assert.ok(resumeCalls[0].url.endsWith('/machines/m_fb/resume'));
      assert.ok(resumeCalls[1].url.endsWith('/machines/m_fb/start'));
      assert.equal(resumeCalls[0].key, resumeCalls[1].key);
      assert.match(resumeCalls[0].key, /^edge-wake-m_fb-\d+$/);
    });

    // 3. stopped uses POST /start directly
    _resetWakeShieldState();
    const stopCalls = [];
    await withMockedGlobalFetch(async (url, init = {}) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') return new Response(JSON.stringify({ state: 'stopped' }), { status: 200 });
      stopCalls.push(String(url));
      return new Response(JSON.stringify({ id: 'op_st', state: 'starting' }), { status: 202 });
    }, async () => {
      const res = await triggerInstaBoxWake('m_stop', 'ibk_test');
      assert.equal(res.triggered, true);
      assert.deepEqual(stopCalls, ['https://api.instabox.sh/v1/machines/m_stop/start']);
    });

    // 4. HTTP 429 honors Retry-After header & JSON retryAfterSeconds and propagates to 503 Retry-After
    _resetWakeShieldState();
    const env = { SHIELD_PIN: 'pin-429-1', API_SECRET_KEY: 'sec-429-2', INSTABOX_API_KEY: 'ibk_429', INSTABOX_MACHINE_ID: 'm_429' };
    await withMockedGlobalFetch(async (reqOrUrl, init = {}) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
      if (req.url.includes('api.instabox.sh')) {
        if (req.method === 'GET') return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
        return new Response(JSON.stringify({ error: { code: 'rate_limited', retryAfterSeconds: 22 } }), {
          status: 429, headers: { 'Retry-After': '17' }
        });
      }
      return new Response('Bad Gateway', { status: 502 });
    }, async () => {
      const res = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/keywords', { headers: { 'x-api-key': env.API_SECRET_KEY } }),
        env, {}
      );
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('Retry-After'), '22');
      assert.equal((await res.json()).retryAfter, 22);
    });

    // 5. HTTP 409 operation conflict polls /v1/operations/{opId}?wait=2s; 409 machine_cooldown returns MACHINE_COOLDOWN
    _resetWakeShieldState();
    const polledOps = [];
    await withMockedGlobalFetch(async (url, init = {}) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET' && String(url).includes('/machines/')) return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
      if (method === 'GET' && String(url).includes('/operations/')) {
        polledOps.push(String(url));
        return new Response(JSON.stringify({ state: 'running', machine: { state: 'resuming', runtime: { ready: false } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: 'operation_in_progress', operationId: 'op_conflict_42' } }), { status: 409 });
    }, async () => {
      const res = await triggerInstaBoxWake('m_conf', 'ibk_test');
      assert.deepEqual([res.httpStatus, res.operationId, polledOps.length], [409, 'op_conflict_42', 1]);
      assert.ok(polledOps[0].includes('/operations/op_conflict_42?wait=2s'));
    });

    _resetWakeShieldState();
    await withMockedGlobalFetch(async (reqOrUrl, init = {}) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
      if (req.url.includes('api.instabox.sh')) {
        if (req.method === 'GET') return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
        return new Response(JSON.stringify({ error: { code: 'machine_cooldown', retryAfterSeconds: 300 } }), { status: 409 });
      }
      return new Response('Bad Gateway', { status: 502 });
    }, async () => {
      const res = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/keywords', { headers: { 'x-api-key': env.API_SECRET_KEY } }),
        env, {}
      );
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('Retry-After'), '300');
      assert.equal((await res.json()).error, 'MACHINE_COOLDOWN');
    });

    _resetWakeShieldState();
  });
});
