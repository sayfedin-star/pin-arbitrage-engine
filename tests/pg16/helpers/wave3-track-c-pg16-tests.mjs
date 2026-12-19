/**
 * tests/pg16/helpers/wave3-track-c-pg16-tests.mjs
 *
 * Dedicated Wave 3 Track C Real PostgreSQL 16 Integration Suite (<= 490 NL, 0 node:fs):
 *  1. Zero-Footgun Cloudflare Proxy Trust & CSRF `CF-Visitor` HTTPS / downgrade enforcement
 *     against real PG16-backed Fastify `/api/auth/login` and `/api/workspaces/switch`.
 *  2. Real TCP HTTP/1.1 Keep-Alive slow-query `active_http_requests` accounting (`R2-S4-P1-7`)
 *     over ephemeral `127.0.0.1:0` with live PG16 `/api/health` (`SELECT 1 as alive`) & abort cleanup.
 *  3. `'www_auth'` Circuit Breaker isolation (`R2-S2-P1-1`) with live PG16 workspace reads and
 *     Guest `pinterestRequestJson` fallback while `'www_auth'` is OPEN.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

import {
  CSRF_HEADER_NAME
} from '../../../src/http/auth-gate.mjs';
import {
  _resetLoginRateLimiterForTest
} from '../../../src/http/client-ip.mjs';
import {
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  resetAllPinterestCircuitBreakers
} from '../../../src/lib/circuit-breaker.mjs';
import {
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker
} from '../../../src/http/circuit-breaker-guard.mjs';
import { pinterestRequestJson } from '../../../src/core/pinterest/client.mjs';
import { createFastifyApp, startServer } from '../../../src/server.mjs';

const PG16_API_KEY = 'wave3-track-c-pg16-api-key-9911';
const PG16_SHIELD_PIN = 'wave3-track-c-pg16-pin-4422';
const RAW_AUTH_COOKIE = '_pinterest_sess=wave3TrackCPg16Sess_112233; _auth=1';

function mkDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function sendKeepAliveRequest(agent, { port, method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      agent,
      headers: { Connection: 'keep-alive', ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ statusCode: res.statusCode, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function makeNonClosingSql(sql) {
  return new Proxy(sql, {
    get(target, prop, receiver) {
      if (prop === 'end') return async () => {};
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
}

async function verifyCfProxyAndCsrfOnPg16(sql) {
  _resetLoginRateLimiterForTest();
  const app = createFastifyApp({
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    API_SECRET_KEY: PG16_API_KEY,
    SHIELD_PIN: PG16_SHIELD_PIN,
    TRUST_CLOUDFLARE_HEADER: '1',
    DATABASE_URL: '',
    SQL_CLIENT: makeNonClosingSql(sql)
  });
  try {
    // 1. Lock out attacker CF-Connecting-IP while isolating a distinct operator IP over loopback
    const attackerHdrs = {
      'content-type': 'application/json',
      'cf-ray': '8pg16-CDG',
      'cf-connecting-ip': '203.0.113.101'
    };
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({
        method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
        headers: attackerHdrs, payload: { pin: '000000' }
      });
      assert.equal(r.statusCode, 401);
    }
    const locked = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
      headers: attackerHdrs, payload: { pin: PG16_SHIELD_PIN }
    });
    assert.equal(locked.statusCode, 429);

    const loginRes = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1',
      headers: { 'content-type': 'application/json', 'cf-ray': '8pg16-CDG', 'cf-connecting-ip': '198.51.100.102' },
      payload: { pin: PG16_SHIELD_PIN }
    });
    assert.equal(loginRes.statusCode, 200);
    const csrfToken = loginRes.json().csrf_token;
    const setCookie = Array.isArray(loginRes.headers['set-cookie'])
      ? loginRes.headers['set-cookie'][0]
      : String(loginRes.headers['set-cookie'] || '');
    const sessionCookie = setCookie.split(';')[0];

    // 2. Behind cloudflared (CF-Visitor: {"scheme":"https"} + Host :443): valid https Origin succeeds against real PG16
    const okSwitch = await app.inject({
      method: 'POST', url: '/api/workspaces/switch', remoteAddress: '127.0.0.1',
      headers: {
        host: 'app.hymum.com:443',
        origin: 'https://app.hymum.com',
        'cf-visitor': '{"scheme":"https"}',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        cookie: sessionCookie,
        [CSRF_HEADER_NAME]: csrfToken
      },
      payload: { workspace_id: 1 }
    });
    assert.equal(okSwitch.statusCode, 200);
    assert.equal(Number(okSwitch.json().active_workspace_id), 1);

    // 3. Scheme downgrade (http: Origin when CF-Visitor is https) is rejected with 403 CSRF_REJECTED
    const downgradeSwitch = await app.inject({
      method: 'POST', url: '/api/workspaces/switch', remoteAddress: '127.0.0.1',
      headers: {
        host: 'app.hymum.com',
        origin: 'http://app.hymum.com',
        'cf-visitor': '{"scheme":"https"}',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        cookie: sessionCookie,
        [CSRF_HEADER_NAME]: csrfToken
      },
      payload: { workspace_id: 1 }
    });
    assert.deepEqual([downgradeSwitch.statusCode, downgradeSwitch.json().error], [403, 'CSRF_REJECTED']);
  } finally {
    _resetLoginRateLimiterForTest();
    await app.close();
  }
}

async function verifyTcpActivityAccountingOnPg16(sql) {
  let gate = null;
  let entered = null;
  const wrappedSql = new Proxy(sql, {
    get(target, prop, receiver) {
      if (prop === 'end') return async () => {};
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
    apply(target, thisArg, args) {
      const q = Array.isArray(args[0]) ? args[0].join(' ? ') : '';
      if (gate && /FROM workspaces/i.test(q)) {
        const currentGate = gate;
        const currentEntered = entered;
        gate = null;
        entered = null;
        if (currentEntered) currentEntered.resolve();
        return currentGate.promise.then(() => Reflect.apply(target, thisArg, args));
      }
      return Reflect.apply(target, thisArg, args);
    }
  });

  const srv = await startServer(0, '127.0.0.1', {
    NODE_ENV: 'test',
    ENVIRONMENT: 'test',
    API_SECRET_KEY: PG16_API_KEY,
    SHIELD_PIN: PG16_SHIELD_PIN,
    DATABASE_URL: '',
    SQL_CLIENT: wrappedSql
  });
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const healthAgent = new http.Agent({ keepAlive: false });
  try {
    const port = srv.address().port;
    const probeHealth = async () => (await sendKeepAliveRequest(healthAgent, {
      port, method: 'GET', path: '/api/health', headers: { 'x-api-key': PG16_API_KEY }
    })).json;

    const h0 = await probeHealth();
    assert.deepEqual([h0.status, h0.database, h0.active_http_requests], ['healthy', 'connected', 0]);

    // Real PG16 slow query over HTTP/1.1 keep-alive stays active_http_requests === 1 until reply finishes
    const gate1 = mkDeferred();
    const entered1 = mkDeferred();
    gate = gate1;
    entered = entered1;
    const req1 = sendKeepAliveRequest(keepAliveAgent, {
      port, method: 'GET', path: '/api/workspaces?refresh=true', headers: { 'x-api-key': PG16_API_KEY }
    });
    await entered1.promise;
    await new Promise((r) => setTimeout(r, 40));
    const hDuring = await probeHealth();
    assert.deepEqual([hDuring.status, hDuring.database, hDuring.active_http_requests], ['healthy', 'connected', 1]);

    gate1.resolve();
    const res1 = await req1;
    assert.equal(res1.statusCode, 200);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal((await probeHealth()).active_http_requests, 0);

    // Mid-flight client TCP abort releases active_http_requests strictly once to 0
    const gate2 = mkDeferred();
    const entered2 = mkDeferred();
    gate = gate2;
    entered = entered2;
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write([
        'GET /api/workspaces?refresh=true HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        `x-api-key: ${PG16_API_KEY}`,
        'Connection: keep-alive',
        '',
        ''
      ].join('\r\n'));
    });
    await entered2.promise;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await probeHealth()).active_http_requests, 1);
    sock.destroy();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await probeHealth()).active_http_requests, 0);
    gate2.resolve();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await probeHealth()).active_http_requests, 0);
  } finally {
    keepAliveAgent.destroy();
    healthAgent.destroy();
    await srv.fastify.close();
  }
}

async function verifyWwwAuthBreakerIsolationOnPg16(sql) {
  resetAllPinterestCircuitBreakers();
  try {
    await tripPinterestCircuitBreaker({}, 'pg16_auth_429', 90, 'www_auth');
    assert.equal((await checkPinterestCircuitBreaker({}, 'www_auth'))?.host, 'www_auth');
    assert.equal(await checkPinterestCircuitBreaker({}, 'www'), null);
    assert.equal(globalPinterestAuthCircuitBreaker.getState().state, 'OPEN');
    assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');

    // Guest fallback succeeds on www while www_auth is OPEN, and real PG16 remains healthy
    const fb = await pinterestRequestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', {
      endpointKey: 'related_modules',
      cookie: RAW_AUTH_COOKIE,
      allowGuestRetry: true,
      aimdController: null,
      fetchImpl: async (_u, init) => {
        assert.equal(init?.headers?.Cookie || init?.headers?.cookie || '', '');
        return new Response(JSON.stringify({ resource_response: { data: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });
    assert.deepEqual([fb.ok, fb.usedAuthCookie, fb.usedGuestFallback], [true, false, true]);

    const [wsRow] = await sql`SELECT id FROM public.workspaces WHERE id = 1 LIMIT 1;`;
    assert.equal(Number(wsRow?.id), 1);
  } finally {
    resetAllPinterestCircuitBreakers();
  }
}

export async function runWave3TrackCPg16Tests(sql) {
  await verifyCfProxyAndCsrfOnPg16(sql);
  await verifyTcpActivityAccountingOnPg16(sql);
  await verifyWwwAuthBreakerIsolationOnPg16(sql);
}
