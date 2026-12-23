/**
 * tests/instabox/103-wake-shield-ws-upgrade.test.mjs
 *
 * Offline Behavioral Regression Suite for Cloudflare Edge Wake-Shield WebSocket Upgrade Hardening:
 *   1. Case-insensitive WebSocket upgrade detection, full upgrade header passthrough,
 *      anti-spoofing `x-pae-edge-auth` provenance stamping, and exact status-101 passthrough.
 *   2. Explicit handshake `AbortController` timer (15,000ms full timeout, never 5,000ms browser nav
 *      timeout) unconditionally cleared in `finally` on 101 resolution and fetch error, while still
 *      aborting hung origin handshakes cleanly.
 *   3. Zero duplicate in-worker safe-GET retries on transient cold-boot 502 / 530 responses:
 *      immediately triggers idempotent InstaBox wake and returns HTTP 503 (`Retry-After: 3`) JSON.
 *   4. Fail-closed HTTP 401 JSON rejection without valid credentials (0 origin fetches, 0 wakes).
 *   5. Exact 6-module `workers/wake-shield/src/` topology & strict `< 400` LOC / 0-CRLF / acyclic DAG lock.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import wakeShieldDefault, { _resetWakeShieldState, issueShieldCookieToken } from '../../workers/wake-shield/src/index.mjs';
import { isWebSocketUpgradeRequest } from '../../workers/wake-shield/src/origin-proxy.mjs';
import { inspectRepositoryFileHygiene } from '../../scripts/lib/dag-file-hygiene.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import { withMockedGlobalFetch } from '../helpers/mock-harness.mjs';

const WORKER_ENV = {
  SHIELD_PIN: 'ws-shield-browser-pin-8842',
  API_SECRET_KEY: 'ws-origin-machine-secret-4419',
  INSTABOX_API_KEY: 'ibk_ws_edge_test_token',
  INSTABOX_MACHINE_ID: 'm_ws_edge_vm'
};

function makeWsRequest(url, headers = {}) {
  return new Request(url, {
    method: 'GET',
    headers: {
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      ...headers
    }
  });
}

function make101Stub(onCancel) {
  return {
    status: 101,
    ok: false,
    headers: new Headers({
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-accept': 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
    }),
    webSocket: { readyState: 1, tag: 'cf-ws-pair' },
    bodyUsed: false,
    body: { cancel: async () => { if (typeof onCancel === 'function') onCancel(); } }
  };
}

function makeDownStub(status, onCancel) {
  return {
    status,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    bodyUsed: false,
    body: { cancel: async () => { if (typeof onCancel === 'function') onCancel(); } }
  };
}

async function withSpiedTimers({ mapDelay = null } = {}, fn) {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  const cleared = [];

  globalThis.setTimeout = (callback, delayMs, ...args) => {
    const effectiveDelay = typeof mapDelay === 'function' ? mapDelay(delayMs) : delayMs;
    const entry = { requestedDelayMs: delayMs, effectiveDelayMs: effectiveDelay, fired: false, cleared: false, handle: null };
    const handle = origSetTimeout(() => { entry.fired = true; callback(...args); }, effectiveDelay);
    entry.handle = handle;
    scheduled.push(entry);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    cleared.push(handle);
    const match = scheduled.find((e) => e.handle === handle);
    if (match) match.cleared = true;
    return origClearTimeout(handle);
  };

  try {
    return await fn({ scheduled, cleared, origSetTimeout });
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
}

describe('103. Wake-Shield Edge Worker — Long-Lived WebSocket Upgrade Hardening', () => {
  it('1. forwards WebSocket upgrade headers case-insensitively with anti-spoofing provenance and exact 101 passthrough', async () => {
    assert.equal(isWebSocketUpgradeRequest(new Request('https://app.hymum.com/ws', { headers: { Upgrade: 'websocket' } })), true);
    assert.equal(isWebSocketUpgradeRequest(new Request('https://app.hymum.com/ws', { headers: { Upgrade: 'WebSocket' } })), true);
    assert.equal(isWebSocketUpgradeRequest(new Request('https://app.hymum.com/ws', { headers: { Upgrade: '  WEBSOCKET  ' } })), true);
    assert.equal(isWebSocketUpgradeRequest(new Request('https://app.hymum.com/ws', { headers: { Upgrade: 'h2c' } })), false);
    assert.equal(isWebSocketUpgradeRequest(new Request('https://app.hymum.com/ws')), false);

    _resetWakeShieldState();
    const validCookie = await issueShieldCookieToken(WORKER_ENV.SHIELD_PIN);
    const captured = [];
    let cancelCalls = 0;
    let activeStub = null;

    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      captured.push({
        url: req.url,
        method: req.method,
        upgrade: req.headers.get('upgrade'),
        connection: req.headers.get('connection'),
        wsKey: req.headers.get('sec-websocket-key'),
        wsVersion: req.headers.get('sec-websocket-version'),
        wsProtocol: req.headers.get('sec-websocket-protocol'),
        edgeAuth: req.headers.get('x-pae-edge-auth'),
        apiKey: req.headers.get('x-api-key')
      });
      return activeStub;
    }, async () => {
      // (a) Lowercase Upgrade: websocket with x-api-key & forged x-pae-edge-auth: cookie
      activeStub = make101Stub(() => { cancelCalls += 1; });
      const apiKeyRes = await wakeShieldDefault.fetch(
        makeWsRequest('https://app.hymum.com/api/tunnel/ws', {
          Upgrade: 'websocket',
          'Sec-WebSocket-Protocol': 'pae-pg-v1',
          'x-api-key': WORKER_ENV.API_SECRET_KEY,
          'x-pae-edge-auth': 'cookie'
        }),
        WORKER_ENV,
        {}
      );
      assert.strictEqual(apiKeyRes, activeStub, 'Worker must pass through exact status-101 response object');
      assert.equal(apiKeyRes.status, 101);
      assert.equal(apiKeyRes.webSocket.tag, 'cf-ws-pair');
      assert.deepEqual(captured.at(-1), {
        url: 'https://app.hymum.com/api/tunnel/ws',
        method: 'GET',
        upgrade: 'websocket',
        connection: 'Upgrade',
        wsKey: 'dGhlIHNhbXBsZSBub25jZQ==',
        wsVersion: '13',
        wsProtocol: 'pae-pg-v1',
        edgeAuth: 'api_key',
        apiKey: WORKER_ENV.API_SECRET_KEY
      });

      // (b) Mixed-case Upgrade: WebSocket with Authorization: Bearer & forged shield_probe
      activeStub = make101Stub(() => { cancelCalls += 1; });
      const bearerRes = await wakeShieldDefault.fetch(
        makeWsRequest('https://app.hymum.com/pg-ws', {
          Upgrade: 'WebSocket',
          Authorization: `Bearer ${WORKER_ENV.API_SECRET_KEY}`,
          'x-pae-edge-auth': 'shield_probe'
        }),
        WORKER_ENV,
        {}
      );
      assert.strictEqual(bearerRes, activeStub);
      assert.deepEqual(
        [captured.at(-1).upgrade, captured.at(-1).edgeAuth, captured.at(-1).apiKey],
        ['WebSocket', 'api_key', WORKER_ENV.API_SECRET_KEY]
      );

      // (c) Browser cookie auth with forged x-pae-edge-auth: api_key -> overwritten to cookie
      activeStub = make101Stub(() => { cancelCalls += 1; });
      const cookieRes = await wakeShieldDefault.fetch(
        makeWsRequest('https://app.hymum.com/api/live/ws', {
          Upgrade: 'WEBSOCKET',
          Cookie: `pae_shield_auth=${validCookie}`,
          'x-pae-edge-auth': 'api_key'
        }),
        WORKER_ENV,
        {}
      );
      assert.strictEqual(cookieRes, activeStub);
      assert.deepEqual([captured.at(-1).edgeAuth, captured.at(-1).apiKey], ['cookie', WORKER_ENV.API_SECRET_KEY]);
    });

    assert.equal(cancelCalls, 0, 'cancelBodySafely must NEVER be called on a 101 Switching Protocols response');
  });

  it('2. clears handshake AbortController timer immediately in finally on 101 & rejection, uses 15000ms timeout, and aborts hung handshakes', async () => {
    _resetWakeShieldState();

    // (a) Immediate clearance on 101 resolution — signal stays non-aborted well past shortened deadline
    await withSpiedTimers({ mapDelay: (ms) => (ms === 15000 ? 25 : ms) }, async ({ scheduled, cleared, origSetTimeout }) => {
      let capturedSignal = null;
      const stub101 = make101Stub();

      await withMockedGlobalFetch(async (reqOrUrl) => {
        const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
        capturedSignal = req.signal;
        assert.equal(capturedSignal.aborted, false);
        await new Promise((r) => origSetTimeout(r, 5));
        return stub101;
      }, async () => {
        // Non-/api/ path without Accept: application/json proves WS is NOT misclassified as 5000ms browser nav
        const res = await wakeShieldDefault.fetch(
          makeWsRequest('https://app.hymum.com/tunnel-stream', {
            Upgrade: 'WebSocket',
            'x-api-key': WORKER_ENV.API_SECRET_KEY
          }),
          WORKER_ENV,
          {}
        );
        assert.strictEqual(res, stub101);
      });

      assert.equal(scheduled.length, 1);
      assert.deepEqual([scheduled[0].requestedDelayMs, scheduled[0].cleared, scheduled[0].fired], [15000, true, false]);
      assert.ok(cleared.includes(scheduled[0].handle));
      assert.equal(capturedSignal.aborted, false);

      // Wait well past the 25ms mapped handshake deadline to prove upgraded stream is never aborted
      await new Promise((r) => origSetTimeout(r, 60));
      assert.deepEqual([capturedSignal.aborted, scheduled[0].fired], [false, false]);
    });

    // (b) Immediate timer clearance on fetch rejection (origin unreachable -> wake + 503 JSON)
    _resetWakeShieldState();
    await withSpiedTimers({}, async ({ scheduled, cleared }) => {
      let wakeCalls = 0;
      await withMockedGlobalFetch(async (reqOrUrl, init) => {
        const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
        if (req.url.includes('api.instabox.sh')) {
          if (req.method === 'GET') {
            return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
          }
          wakeCalls += 1;
          return new Response(JSON.stringify({ id: 'op_err', state: 'resuming', phase: 'booting' }), { status: 202 });
        }
        throw new Error('ECONNRESET');
      }, async () => {
        const res = await wakeShieldDefault.fetch(
          makeWsRequest('https://app.hymum.com/api/tunnel/ws', { 'x-api-key': WORKER_ENV.API_SECRET_KEY }),
          WORKER_ENV,
          {}
        );
        assert.deepEqual([res.status, res.headers.get('Retry-After')], [503, '3']);
        const body = await res.json();
        assert.deepEqual([body.success, body.error], [false, 'INSTANCE_WAKING']);
      });

      assert.deepEqual([wakeCalls, scheduled.length, scheduled[0].requestedDelayMs, scheduled[0].cleared], [1, 1, 15000, true]);
      assert.ok(cleared.includes(scheduled[0].handle));
    });

    // (c) Hung origin handshake triggers handshakeAc.abort() at timeout and fails over to wake + 503 JSON
    _resetWakeShieldState();
    await withSpiedTimers({ mapDelay: (ms) => (ms === 15000 ? 20 : ms) }, async ({ scheduled }) => {
      let hungSignal = null;
      let originCalls = 0;
      let wakeCalls = 0;

      await withMockedGlobalFetch(async (reqOrUrl, init) => {
        const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
        if (req.url.includes('api.instabox.sh')) {
          if (req.method === 'GET') {
            return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
          }
          wakeCalls += 1;
          return new Response(JSON.stringify({ id: 'op_hung', state: 'resuming', phase: 'booting' }), { status: 202 });
        }
        originCalls += 1;
        hungSignal = req.signal;
        return await new Promise((_resolve, reject) => {
          if (req.signal.aborted) { reject(new Error('Aborted')); return; }
          req.signal.addEventListener('abort', () => reject(new Error('Handshake timed out')), { once: true });
        });
      }, async () => {
        const res = await wakeShieldDefault.fetch(
          makeWsRequest('https://app.hymum.com/api/tunnel/ws', { 'x-api-key': WORKER_ENV.API_SECRET_KEY }),
          WORKER_ENV,
          {}
        );
        assert.deepEqual([res.status, res.headers.get('Retry-After')], [503, '3']);
        const body = await res.json();
        assert.deepEqual([body.success, body.error, body.retryAfter], [false, 'INSTANCE_WAKING', 3]);
      });

      assert.deepEqual([originCalls, wakeCalls, scheduled[0].requestedDelayMs, scheduled[0].fired, hungSignal?.aborted], [1, 1, 15000, true, true]);
    });
  });

  it('3. excludes WebSocket upgrades from duplicate safe-GET retry on 502/530 and immediately wakes with 503 Retry-After JSON', async () => {
    // (a) Cold-boot 502 with no waitUntil -> exactly 1 origin fetch, 0 health probes, 1 idempotent wake, 503 JSON
    _resetWakeShieldState();
    let originCalls502 = 0;
    let healthCalls502 = 0;
    let cancelled502 = 0;
    const wakeReqs502 = [];

    await withMockedGlobalFetch(async (reqOrUrl, init) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
      if (req.url.includes('api.instabox.sh')) {
        if (req.method === 'GET') {
          return new Response(JSON.stringify({ state: 'paused' }), { status: 200 });
        }
        wakeReqs502.push({
          url: req.url,
          method: req.method,
          idempotencyKey: req.headers.get('idempotency-key'),
          auth: req.headers.get('authorization'),
          body: await req.text()
        });
        return new Response(JSON.stringify({ id: 'op_502', state: 'resuming', phase: 'booting' }), { status: 202 });
      }
      if (req.url.endsWith('/api/health')) {
        healthCalls502 += 1;
        return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
      }
      originCalls502 += 1;
      return makeDownStub(502, () => { cancelled502 += 1; });
    }, async () => {
      const res = await wakeShieldDefault.fetch(
        makeWsRequest('https://app.hymum.com/api/tunnel/ws', {
          Upgrade: 'websocket',
          'x-api-key': WORKER_ENV.API_SECRET_KEY
        }),
        WORKER_ENV,
        {}
      );
      assert.deepEqual([res.status, res.headers.get('Retry-After'), res.headers.get('X-Frame-Options')], [503, '3', 'DENY']);
      assert.match(res.headers.get('Content-Type') || '', /application\/json/i);
      const body = await res.json();
      assert.deepEqual(
        [body.success, body.error, body.status, body.phase, body.retryAfter],
        [false, 'INSTANCE_WAKING', 'resuming', 'booting', 3]
      );
    });

    assert.deepEqual([originCalls502, healthCalls502, cancelled502, wakeReqs502.length], [1, 0, 1, 1]);
    assert.equal(wakeReqs502[0].url, `https://api.instabox.sh/v1/machines/${WORKER_ENV.INSTABOX_MACHINE_ID}/resume`);
    assert.equal(wakeReqs502[0].method, 'POST');
    assert.match(wakeReqs502[0].idempotencyKey || '', new RegExp(`^edge-wake-${WORKER_ENV.INSTABOX_MACHINE_ID}-\\d+$`));
    assert.deepEqual([wakeReqs502[0].auth, wakeReqs502[0].body], [`Bearer ${WORKER_ENV.INSTABOX_API_KEY}`, '{}']);

    // (b) Cold-boot 530 on non-/api/ path with ctx.waitUntil + rapid second reconnect idempotency
    _resetWakeShieldState();
    let originCalls530 = 0;
    let healthCalls530 = 0;
    let wakeCalls530 = 0;
    const waitUntilPromises = [];
    const ctx = { waitUntil(p) { waitUntilPromises.push(p); } };

    await withMockedGlobalFetch(async (reqOrUrl, init) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl, init);
      if (req.url.includes('api.instabox.sh')) {
        if (req.method === 'GET') {
          return new Response(JSON.stringify({ state: 'stopped' }), { status: 200 });
        }
        wakeCalls530 += 1;
        return new Response(JSON.stringify({ id: 'op_530', state: 'resuming', phase: 'booting' }), { status: 202 });
      }
      if (req.url.endsWith('/api/health')) {
        healthCalls530 += 1;
        return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
      }
      originCalls530 += 1;
      return makeDownStub(530);
    }, async () => {
      const firstRes = await wakeShieldDefault.fetch(
        makeWsRequest('https://app.hymum.com/pg-bridge', { Upgrade: 'WebSocket', 'x-api-key': WORKER_ENV.API_SECRET_KEY }),
        WORKER_ENV,
        ctx
      );
      assert.deepEqual([firstRes.status, firstRes.headers.get('Retry-After')], [503, '3']);
      const firstBody = await firstRes.json();
      assert.deepEqual([firstBody.success, firstBody.error, firstBody.retryAfter], [false, 'INSTANCE_WAKING', 3]);
      await Promise.all(waitUntilPromises);

      const secondRes = await wakeShieldDefault.fetch(
        makeWsRequest('https://app.hymum.com/pg-bridge', { Upgrade: 'websocket', 'x-api-key': WORKER_ENV.API_SECRET_KEY }),
        WORKER_ENV,
        ctx
      );
      assert.deepEqual([secondRes.status, secondRes.headers.get('Retry-After')], [503, '3']);
      await Promise.all(waitUntilPromises);
    });

    assert.deepEqual([originCalls530, healthCalls530, wakeCalls530], [2, 0, 1]);
  });

  it('4. rejects unauthenticated WebSocket upgrades with HTTP 401 JSON and zero origin or wake fetches', async () => {
    _resetWakeShieldState();
    let outboundCalls = 0;

    await withMockedGlobalFetch(async () => {
      outboundCalls += 1;
      return make101Stub();
    }, async () => {
      const unauthorizedCases = [
        makeWsRequest('https://app.hymum.com/api/tunnel/ws'),
        makeWsRequest('https://app.hymum.com/pg-ws', { Upgrade: 'WebSocket' }),
        makeWsRequest('https://app.hymum.com/api/tunnel/ws', { 'x-api-key': WORKER_ENV.SHIELD_PIN }),
        makeWsRequest('https://app.hymum.com/api/tunnel/ws', { Authorization: 'Bearer wrong-token' }),
        makeWsRequest('https://app.hymum.com/pg-ws', { 'x-pae-edge-auth': 'api_key' })
      ];

      for (const req of unauthorizedCases) {
        const res = await wakeShieldDefault.fetch(req, WORKER_ENV, {});
        assert.equal(res.status, 401, `Expected 401 for ${req.url}`);
        assert.match(res.headers.get('Content-Type') || '', /application\/json/i);
        assert.match(res.headers.get('Cache-Control') || '', /no-store/i);
        const body = await res.json();
        assert.deepEqual([body.success, body.error], [false, 'UNAUTHORIZED']);
      }
    });

    assert.equal(outboundCalls, 0, 'Unauthenticated WS upgrade must never contact origin or InstaBox wake API');
  });

  it('5. preserves exact 6-module workers/wake-shield/src topology, < 400 LOC lock, 0 CRLF/BOM, and acyclic DAG', () => {
    const hygiene = inspectRepositoryFileHygiene(process.cwd());
    const workerModules = Object.keys(hygiene.firstPartyLineCounts)
      .filter((rel) => rel.startsWith('workers/wake-shield/src/'))
      .sort();

    assert.deepEqual(workerModules, [
      'workers/wake-shield/src/crypto-auth.mjs',
      'workers/wake-shield/src/index.mjs',
      'workers/wake-shield/src/origin-proxy.mjs',
      'workers/wake-shield/src/rate-limiter.mjs',
      'workers/wake-shield/src/scheduled-cron.mjs',
      'workers/wake-shield/src/templates.mjs'
    ]);

    for (const mod of workerModules) {
      const counts = hygiene.firstPartyLineCounts[mod];
      assert.ok(counts.newlines < 400 && counts.splitLines < 400, `${mod} must stay < 400 lines (${JSON.stringify(counts)})`);
      assert.equal(hygiene.crlfViolations.includes(mod), false);
      assert.equal(hygiene.bomViolations.includes(mod), false);
    }

    const thisTest = 'tests/instabox/103-wake-shield-ws-upgrade.test.mjs';
    const testCounts = hygiene.firstPartyLineCounts[thisTest];
    assert.ok(testCounts && testCounts.newlines <= 485 && testCounts.splitLines <= 485);
    assert.equal(hygiene.crlfViolations.includes(thisTest), false);
    assert.equal(hygiene.bomViolations.includes(thisTest), false);

    const dagReport = verifyAcyclicModuleDag(process.cwd());
    assert.deepEqual([dagReport.ok, dagReport.sccs.length, dagReport.totalDeadExportCount], [true, 0, 0]);
  });
});
