/**
 * tests/helpers/t01-http-host-parser-queue-tests.mjs
 *
 * Suite 01: Host header confusion, #%2F parser differentials, compression, and AsyncTaskQueue tests.
 */

import assert from 'node:assert/strict';
import net from 'node:net';
import Fastify from 'fastify';
import {
  normalizePath,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  registerDrainableQueue,
  drainRegisteredQueues
} from '../../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import {
  isCompressibleContentType,
  precompressStaticBuffer,
  registerCompressionHook
} from '../../src/http/compression.mjs';
import {
  sanitizeRequestHost,
  isLoopbackIp,
  hasMalformedRequestTarget,
  normalizeRawUrlPathForRouter
} from '../../src/lib/validators.mjs';
import { AsyncTaskQueue, createFastifyApp, startServer } from '../../src/server.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runHostHeaderAndLoopbackTests(t) {
  // Item 1: sanitizeRequestHost accepts underscore hostnames (e.g. InstaBox) and rejects injection characters
  assert.deepEqual(
    sanitizeRequestHost('m_agq2t32m5xv5joj67rqoze5h4u.instabox.sh'),
    { valid: true, host: 'm_agq2t32m5xv5joj67rqoze5h4u.instabox.sh', provided: true }
  );
  assert.deepEqual(
    sanitizeRequestHost('m_agq2t32m5xv5joj67rqoze5h4u.instabox.sh:443'),
    { valid: true, host: 'm_agq2t32m5xv5joj67rqoze5h4u.instabox.sh:443', provided: true }
  );
  for (const badHost of [
    '127.0.0.1/login',
    '127.0.0.1\\login',
    '127.0.0.1?x=1',
    '127.0.0.1#frag',
    'user@127.0.0.1',
    'example.com bad',
    'example.com\x07'
  ]) {
    assert.deepEqual(
      sanitizeRequestHost(badHost),
      { valid: false, host: null, provided: true },
      `sanitizeRequestHost must reject malformed Host '${badHost}'`
    );
  }

  // Item 3: isLoopbackIp unit assertions
  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackIp('10.0.0.42'), false);
  assert.equal(isLoopbackIp('198.51.100.25'), false);
  assert.equal(isLoopbackIp(''), false);
  assert.equal(isLoopbackIp(null), false);

  // P0-2 direct normalizePath assertions for raw & percent-encoded backslashes
  assert.equal(normalizePath('/domains/sub\\..\\..\\login'), '/login');
  assert.equal(normalizePath('/domains/sub%5C..%5C..%5Clogin'), '/login');

  const mockSql = createMockSql(() => []);
  const app = await createPooledTestApp({
    raw: true,
    env: {
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
      DATABASE_URL: '',
      SQL_CLIENT: mockSql
    }
  });
  t.after(async () => {
    await app.close();
  });

  // Item 1: InstaBox underscore Host header succeeds on /api/health (200, not 400 INVALID_HOST)
  const instaboxHealthRes = await app.inject({
    method: 'GET',
    url: '/api/health',
    remoteAddress: '10.0.0.42',
    headers: { host: 'm_agq2t32m5xv5joj67rqoze5h4u.instabox.sh' }
  });
  assert.equal(instaboxHealthRes.statusCode, 200);

  // P0-1 & Item 1: Malformed Host headers attempting path-confusion / special-char injection -> 400 INVALID_HOST
  for (const [method, url, host] of [
    ['GET', '/api/workspaces/settings', '127.0.0.1/login?'],
    ['GET', '/settings', '127.0.0.1/login?'],
    ['POST', '/api/cache/invalidate', '127.0.0.1/api/auth/logout?'],
    ['GET', '/api/health', '127.0.0.1\\login'],
    ['GET', '/api/health', '127.0.0.1?x=1'],
    ['GET', '/api/health', '127.0.0.1#frag'],
    ['GET', '/api/health', 'user@127.0.0.1'],
    ['GET', '/api/health', 'example.com bad']
  ]) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: '10.0.0.42',
      headers: { host }
    });
    assert.equal(res.statusCode, 400, `Malformed Host '${host}' on ${method} ${url} must return 400`);
    assert.equal(res.json().error, 'INVALID_HOST');
  }

  // P0-2: Backslash (%5C / \) parser-differential traversal -> 400 BAD_REQUEST
  for (const url of [
    '/domains/sub.example.co.uk%5C..%5C..%5Clogin',
    '/api/creators/test%5C..%5C..%5C..%5Cassets%5Cjs/latest-pins'
  ]) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 400, `Backslash traversal GET ${url} must return 400`);
    assert.equal(res.json().error, 'BAD_REQUEST');
  }

  // P2-1: Explicit DATABASE_URL: '' must never fall back to process.env.DATABASE_URL
  const hasPrevDbUrl = Object.prototype.hasOwnProperty.call(process.env, 'DATABASE_URL');
  const prevDbUrl = process.env.DATABASE_URL;
  let isolatedDbApp = null;
  try {
    process.env.DATABASE_URL = 'postgres://user:pass@127.0.0.1:5432/should_not_connect';
    isolatedDbApp = createFastifyApp({
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: '918273',
      DATABASE_URL: ''
    });
    const cacheRes = await isolatedDbApp.inject({
      method: 'POST',
      url: '/api/cache/invalidate',
      headers: { 'x-api-key': TEST_API_KEY }
    });
    assert.equal(cacheRes.statusCode, 200);
  } finally {
    if (isolatedDbApp) await isolatedDbApp.close();
    if (hasPrevDbUrl) {
      process.env.DATABASE_URL = prevDbUrl;
    } else {
      delete process.env.DATABASE_URL;
    }
  }
}

export async function runParserDifferentialTcpTests(t) {
  // 1. Direct unit assertions on hasMalformedRequestTarget & normalizeRawUrlPathForRouter
  assert.equal(hasMalformedRequestTarget('/api/workspaces#%2F..%2F..%2Flogin'), true);
  assert.equal(hasMalformedRequestTarget('/api/workspaces?x=1#frag'), true);
  assert.equal(hasMalformedRequestTarget('/domains/x%2F..%2F..%2Flogin'), true);
  assert.equal(hasMalformedRequestTarget('/login?next=%2Fradar'), false);
  assert.equal(hasMalformedRequestTarget('/keywords/50%25%20off'), false);
  assert.equal(
    normalizeRawUrlPathForRouter('/domains/x%2F..%2F..%2Flogin'),
    '/domains/x%2F..%2F..%2Flogin'
  );

  // 2. Fastify app.inject assertions
  const app = await createPooledTestApp({
    raw: true,
    env: {
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
      DATABASE_URL: '',
      SQL_CLIENT: createMockSql(() => [])
    }
  });
  t.after(async () => {
    await app.close();
  });

  for (const badUrl of [
    '/domains/x%2F..%2F..%2Flogin',
    '/api/creators/test%2F..%2F..%2F..%2Fassets%2Fjs/latest-pins'
  ]) {
    const res = await app.inject({ method: 'GET', url: badUrl });
    assert.equal(res.statusCode, 400, `Unauthenticated GET ${badUrl} must return 400`);
    assert.equal(res.json().error, 'BAD_REQUEST');
  }

  for (const pubUrl of ['/assets/js/radar.js', '/login', '/pae-shell.js', '/api/health']) {
    const res = await app.inject({ method: 'GET', url: pubUrl });
    assert.equal(res.statusCode, 200, `Legitimate unauthenticated GET ${pubUrl} must return 200`);
  }

  // 3. Raw TCP HTTP/1.1 regression checks over ephemeral loopback server
  const sendRawHttp = (port, rawRequest) => new Promise((resolve, reject) => {
    const chunks = [];
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(rawRequest);
    });
    socket.setTimeout(5000, () => {
      socket.destroy(new Error('Raw TCP HTTP request timed out'));
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const head = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
      const body = sepIdx === -1 ? '' : raw.slice(sepIdx + 4);
      const statusMatch = head.match(/^HTTP\/1\.[01]\s+(\d{3})\b/);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      let json = null;
      try {
        json = JSON.parse(body);
      } catch (_) {
        const lines = body.split('\r\n');
        if (lines.length >= 2) {
          try {
            json = JSON.parse(lines[1]);
          } catch (_) {}
        }
      }
      resolve({ statusCode, head, body, json });
    });
  });

  const srv = await startServer(0, '127.0.0.1', {
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    INSTABOX_MACHINE_ID: '',
    API_SECRET_KEY: TEST_API_KEY,
    SHIELD_PIN: TEST_SHIELD_PIN,
    DATABASE_URL: '',
    SQL_CLIENT: createMockSql(() => [])
  });
  try {
    const port = srv.address()?.port;
    assert.ok(port > 0, 'Ephemeral loopback TCP server must bind a positive port');

    const buildRawGet = (target) => [
      `GET ${target} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Accept-Encoding: identity',
      'Connection: close',
      '',
      ''
    ].join('\r\n');

    for (const badTarget of [
      '/api/workspaces#%2F..%2F..%2Flogin',
      '/domains/x%2F..%2F..%2Flogin',
      '/api/creators/test%2F..%2F..%2F..%2Fassets%2Fjs/latest-pins'
    ]) {
      const res = await sendRawHttp(port, buildRawGet(badTarget));
      assert.equal(res.statusCode, 400, `Raw TCP GET ${badTarget} must return HTTP 400`);
      assert.equal(res.json?.error, 'BAD_REQUEST', `Raw TCP GET ${badTarget} must return JSON error BAD_REQUEST`);
    }

    const rawPostBad = [
      'POST /api/cache/invalidate#%2F..%2F..%2F..%2Fapi%2Fauth%2Flogout HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Content-Type: application/json',
      'Content-Length: 2',
      'Accept-Encoding: identity',
      'Connection: close',
      '',
      '{}'
    ].join('\r\n');
    const postBadRes = await sendRawHttp(port, rawPostBad);
    assert.equal(postBadRes.statusCode, 400, 'Raw TCP POST /api/cache/invalidate#%2F... must return HTTP 400');
    assert.equal(postBadRes.json?.error, 'BAD_REQUEST');

    for (const okTarget of ['/assets/js/radar.js', '/login', '/pae-shell.js', '/api/health']) {
      const res = await sendRawHttp(port, buildRawGet(okTarget));
      assert.equal(res.statusCode, 200, `Raw TCP GET ${okTarget} must return HTTP 200`);
    }
  } finally {
    await srv.fastify.close();
  }
}

export async function runCompressionAndTaskQueueTests() {
  assert.equal(isCompressibleContentType('application/json; charset=utf-8'), true);
  assert.equal(isCompressibleContentType('image/png'), false);

  const rawBuf = Buffer.from('{"hello":"world"}'.repeat(200), 'utf8');
  const pre = precompressStaticBuffer(rawBuf);
  assert.ok(pre.br && pre.br.length < rawBuf.length);
  assert.ok(pre.gzip && pre.gzip.length < rawBuf.length);

  const compApp = Fastify({ logger: false });
  registerCompressionHook(compApp);
  compApp.get('/static-json', async (_req, reply) => {
    reply.header('content-type', 'application/json; charset=utf-8');
    return rawBuf;
  });
  compApp.get('/tiny-json', async (_req, reply) => {
    reply.header('content-type', 'application/json; charset=utf-8');
    return '{"ok":true}';
  });
  try {
    const brRes = await compApp.inject({ method: 'GET', url: '/static-json', headers: { 'accept-encoding': 'gzip, deflate, br' } });
    assert.equal(brRes.headers['content-encoding'], 'br');
    assert.match(String(brRes.headers.vary || ''), /Accept-Encoding/i);
    const gzRes = await compApp.inject({ method: 'GET', url: '/static-json', headers: { 'accept-encoding': 'gzip' } });
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    const tinyRes = await compApp.inject({ method: 'GET', url: '/tiny-json', headers: { 'accept-encoding': 'gzip, br' } });
    assert.equal(tinyRes.headers['content-encoding'], undefined);
  } finally {
    await compApp.close();
  }

  resetPinterestCircuitBreakerForTest();
  assert.equal(await checkPinterestCircuitBreaker({}), null);
  await tripPinterestCircuitBreaker({}, 'test_429', 60);
  const trippedState = await checkPinterestCircuitBreaker({});
  assert.ok(trippedState);
  assert.equal(trippedState.active, true);
  assert.ok(trippedState.remaining_seconds > 0);
  resetPinterestCircuitBreakerForTest();

  const q = new AsyncTaskQueue(1, 5);
  let maxConcurrent = 0;
  let activeNow = 0;
  const runWork = async (val) => {
    activeNow++;
    if (activeNow > maxConcurrent) maxConcurrent = activeNow;
    await new Promise((r) => setTimeout(r, 10));
    activeNow--;
    return val * 2;
  };
  const [r1, r2] = await Promise.all([q.add(() => runWork(10)), q.add(() => runWork(21))]);
  assert.equal(r1, 20);
  assert.equal(r2, 42);
  assert.equal(maxConcurrent, 1, 'AsyncTaskQueue(1) must serialize concurrent tasks');

  let drained = false;
  registerDrainableQueue({ drain: async () => { drained = true; } });
  await drainRegisteredQueues(500);
  assert.equal(drained, true);
}
