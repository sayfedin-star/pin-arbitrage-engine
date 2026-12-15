/**
 * tests/102-ws-db-bridge-codec-and-tunnel.test.mjs
 *
 * Comprehensive offline behavioral suite for the zero-dependency RFC 6455 WebSocket-to-PostgreSQL
 * bridge, health telemetry double-lock, 3-tier loopback client tunnel, single-exec cold-boot probe,
 * and zero-argument CLI launcher (< 450 LOC, 0 node:fs imports, 0 public-IP dials).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';

import {
  WS_OPCODE,
  WS_CLOSE_CODE,
  WS_MAX_OUTBOUND_CHUNK_BYTES,
  WS_MAX_INBOUND_FRAME_BYTES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_HEARTBEAT_TIMEOUT_MS,
  computeWebSocketAcceptKey,
  isValidWebSocketKey,
  encodeWsFrame,
  encodeWsCloseFrame,
  writeWsBinaryChunked,
  WsFrameParser,
  createWsHeartbeat
} from '../src/lib/ws-frame-codec.mjs';
import {
  DB_BRIDGE_PATH,
  DEFAULT_MAX_BRIDGE_SOCKETS,
  resolveLocalPgTarget,
  isForbiddenBrowserUpgrade
} from '../src/http/db-ws-bridge.mjs';
import { HEALTH_RESPONSE_200_SCHEMA } from '../src/routes/schemas/hot-responses.mjs';
import {
  PG_SSL_PROBE_PACKET,
  probePgWireHandshake,
  isTransientUpgradeStatus,
  createDbWsTunnelServer
} from '../scripts/lib/db-ws-tunnel-client.mjs';
import {
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  makeTestApp
} from './helpers/mock-harness.mjs';
import {
  getEphemeralClosedPort,
  startMockPgWireServer,
  sendRawUpgradeRequest,
  startWsFrameSizeSpyProxy,
  roundTripTcpBytes
} from './helpers/ws-db-bridge-test-helpers.mjs';
import {
  runBridgeHardeningRegressionTests,
  runTunnelTierColdBootAndCliTests
} from './helpers/ws-db-bridge-cli-tests.mjs';
import { runInlineEvalAndLayer3RegressionTests } from './helpers/ws-db-bridge-inline-eval-tests.mjs';
import { runTaxonomyPlannerAndRetryAfterTests } from './helpers/ws-db-bridge-planner-retry-tests.mjs';
import { runManagedTunnelReadinessAndProvisioningTests } from './helpers/ws-db-bridge-managed-tunnel-tests.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

describe('102A. RFC 6455 Binary Frame Codec, Sticky Cursor Parser & Heartbeat Watchdog', () => {
  it('verifies RFC 6455 accept key vector, key validation, 32 KiB outbound slicing, and reusable scratch masking', () => {
    assert.equal(WS_MAX_OUTBOUND_CHUNK_BYTES, 32 * 1024);
    assert.equal(WS_MAX_INBOUND_FRAME_BYTES, 4 * 1024 * 1024);
    assert.equal(WS_HEARTBEAT_INTERVAL_MS, 25_000);
    assert.equal(WS_HEARTBEAT_TIMEOUT_MS, 45_000);
    assert.equal(computeWebSocketAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
    assert.equal(isValidWebSocketKey('dGhlIHNhbXBsZSBub25jZQ=='), true);
    assert.equal(isValidWebSocketKey('not-valid-base64'), false);
    assert.equal(isValidWebSocketKey('AAAA'), false);

    // Reusable scratch buffer masking round-trip
    const scratch = Buffer.alloc(128);
    const payload = Buffer.from('hello-pg-wire-stream');
    const framedCopy = Buffer.from(encodeWsFrame(WS_OPCODE.BINARY, payload, { mask: true, scratchBuf: scratch }));
    const decoded = [];
    const p = new WsFrameParser({ expectMasked: true, onData: (b) => decoded.push(b) });
    p.feed(framedCopy);
    assert.equal(Buffer.concat(decoded).toString('utf8'), 'hello-pg-wire-stream');

    // 100 KiB chunk slices into 4 standalone FIN=1 0x02 frames: 32768 + 32768 + 32768 + 4096
    const raw100k = randomBytes(100 * 1024);
    const emittedFrames = [];
    const fakeSock = {
      cork() {},
      uncork() {},
      write(frame) { emittedFrames.push(Buffer.from(frame)); return emittedFrames.length < 4; }
    };
    const canContinue = writeWsBinaryChunked(fakeSock, raw100k, { mask: true });
    assert.equal(canContinue, false);
    assert.equal(emittedFrames.length, 4);
    const parsedSlices = [];
    const sliceParser = new WsFrameParser({ expectMasked: true, onData: (b) => parsedSlices.push(b) });
    for (const f of emittedFrames) {
      assert.equal((f[0] & 0x80) !== 0, true, 'Every sliced frame must have FIN=1');
      assert.equal(f[0] & 0x0f, WS_OPCODE.BINARY);
      assert.equal((f[1] & 0x80) !== 0, true, 'Client frame must be masked');
      sliceParser.feed(f);
    }
    assert.deepEqual(parsedSlices.map((b) => b.length), [32768, 32768, 32768, 4096]);
    assert.equal(sha256Hex(Buffer.concat(parsedSlices)), sha256Hex(raw100k));
  });

  it('parses split/coalesced 7-bit, 16-bit & 64-bit frames, continuations + interleaved Ping/Pong/Close, and enforces 1009 & 1002', async () => {
    const p7 = randomBytes(41);
    const p16 = randomBytes(512);
    const p64 = randomBytes(70_000);
    const wire = Buffer.concat([
      encodeWsFrame(WS_OPCODE.BINARY, p7, { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, p16, { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, p64, { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, Buffer.from('frag-A:'), { mask: true, fin: false }),
      encodeWsFrame(WS_OPCODE.PING, Buffer.from('hb-1'), { mask: true, fin: true }),
      encodeWsFrame(WS_OPCODE.CONTINUATION, Buffer.from('frag-B'), { mask: true, fin: true }),
      encodeWsFrame(WS_OPCODE.PONG, Buffer.from('hb-1'), { mask: true, fin: true }),
      encodeWsCloseFrame(WS_CLOSE_CODE.NORMAL, 'bye', { mask: true })
    ]);

    const gotData = [];
    const gotPings = [];
    const gotPongs = [];
    let closedInfo = null;
    const parser = new WsFrameParser({
      expectMasked: true,
      onData: (b) => gotData.push(b),
      onPing: (b) => gotPings.push(b.toString('utf8')),
      onPong: (b) => gotPongs.push(b.toString('utf8')),
      onClose: (code, reason) => { closedInfo = { code, reason }; },
      onProtocolError: (code, r) => { throw new Error(`Unexpected protocol error ${code}: ${r}`); }
    });

    let pos = 0;
    const steps = [1, 1, 2, 3, 5, 7, 13, 61, 4093, 16381, 65536];
    let sIdx = 0;
    while (pos < wire.length) {
      const sz = steps[Math.min(sIdx++, steps.length - 1)];
      parser.feed(wire.subarray(pos, Math.min(wire.length, pos + sz)));
      pos += sz;
    }
    assert.equal(sha256Hex(Buffer.concat(gotData)), sha256Hex(Buffer.concat([p7, p16, p64, Buffer.from('frag-A:frag-B')])));
    assert.deepEqual(gotPings, ['hb-1']);
    assert.deepEqual(gotPongs, ['hb-1']);
    assert.deepEqual(closedInfo, { code: 1000, reason: 'bye' });

    // 4 MiB + 1 header immediately fails with 1009 without buffering payload
    let err1009 = null;
    const bigParser = new WsFrameParser({ expectMasked: true, onProtocolError: (c) => { err1009 = c; } });
    const hdr10 = Buffer.alloc(10);
    hdr10[0] = 0x82;
    hdr10[1] = 0x80 | 127;
    hdr10.writeBigUInt64BE(BigInt(WS_MAX_INBOUND_FRAME_BYTES + 1), 2);
    bigParser.feed(hdr10);
    assert.equal(err1009, WS_CLOSE_CODE.MESSAGE_TOO_BIG);

    // Unmasked client frame & 1-byte close frame immediately fail with 1002
    let err1002 = null;
    new WsFrameParser({ expectMasked: true, onProtocolError: (c) => { err1002 = c; } })
      .feed(encodeWsFrame(WS_OPCODE.BINARY, Buffer.from('x'), { mask: false }));
    assert.equal(err1002, WS_CLOSE_CODE.PROTOCOL_ERROR);

    let badCloseCode = null;
    new WsFrameParser({ expectMasked: false, onProtocolError: (c) => { badCloseCode = c; } })
      .feed(encodeWsFrame(WS_OPCODE.CLOSE, Buffer.from([0x03]), { mask: false }));
    assert.equal(badCloseCode, WS_CLOSE_CODE.PROTOCOL_ERROR);

    // Multi-frame continuation bomb protection: 2 MiB + 2 MiB passes; 2 MiB + 2 MiB + 1 B & 3x2.5 MiB fail fast with 1009
    const twoMiB = Buffer.alloc(2 * 1024 * 1024, 0x41);
    let okFragBytes = 0;
    let okFragErr = null;
    const okFragParser = new WsFrameParser({ expectMasked: true, onData: (b) => { okFragBytes += b.length; }, onProtocolError: (c) => { okFragErr = c; } });
    okFragParser.feed(encodeWsFrame(WS_OPCODE.BINARY, twoMiB, { mask: true, fin: false }));
    okFragParser.feed(encodeWsFrame(WS_OPCODE.CONTINUATION, twoMiB, { mask: true, fin: true }));
    assert.deepEqual([okFragBytes, okFragErr], [4 * 1024 * 1024, null]);

    let over1ByteErr = null;
    const over1Parser = new WsFrameParser({ expectMasked: true, onProtocolError: (c) => { over1ByteErr = c; } });
    over1Parser.feed(encodeWsFrame(WS_OPCODE.BINARY, twoMiB, { mask: true, fin: false }));
    over1Parser.feed(encodeWsFrame(WS_OPCODE.CONTINUATION, twoMiB, { mask: true, fin: false }));
    over1Parser.feed(encodeWsFrame(WS_OPCODE.CONTINUATION, Buffer.from([0x42]), { mask: true, fin: true }));
    assert.equal(over1ByteErr, WS_CLOSE_CODE.MESSAGE_TOO_BIG);

    // 2.5 MiB + header-only 2.5 MiB continuation must fail immediately with 1009 without buffering payload
    let bombErr = null;
    const bombParser = new WsFrameParser({ expectMasked: true, onProtocolError: (c) => { bombErr = c; } });
    bombParser.feed(encodeWsFrame(WS_OPCODE.BINARY, Buffer.alloc(2621440, 0x55), { mask: true, fin: false }));
    const bombHdr = Buffer.alloc(10);
    bombHdr[0] = 0x00;
    bombHdr[1] = 0x80 | 127;
    bombHdr.writeBigUInt64BE(BigInt(2621440), 2);
    bombParser.feed(bombHdr);
    assert.equal(bombErr, WS_CLOSE_CODE.MESSAGE_TOO_BIG);

    let unexpContErr = null;
    new WsFrameParser({ expectMasked: true, onProtocolError: (c) => { unexpContErr = c; } })
      .feed(Buffer.from([0x80, 0x80 | 4]));
    assert.equal(unexpContErr, WS_CLOSE_CODE.PROTOCOL_ERROR);

    // Fast deterministic heartbeat Ping interval + dead-peer watchdog timeout
    let pingsSent = 0;
    let timedOut = false;
    const hb = createWsHeartbeat({
      intervalMs: 20,
      timeoutMs: 65,
      sendPing: () => { pingsSent += 1; },
      onTimeout: () => { timedOut = true; }
    });
    await waitMs(45);
    hb.markActivity();
    assert.equal(timedOut, false, 'markActivity must reset dead-peer watchdog');
    assert.ok(pingsSent >= 1, 'Heartbeat must emit periodic Ping frames');
    await waitMs(95);
    hb.stop();
    assert.equal(timedOut, true, 'Silent peer must trigger dead-peer watchdog timeout');
  });
});

describe('102B. Zero-Trust Server HTTP Upgrade Bridge, 177-Route Lock & Health Double-Lock', () => {
  it('enforces 403 browser/cookie/Origin/Sec-Fetch, 401/503 auth fail-closed, 400 WS headers, 404 normal HTTP & 177 route count', async () => {
    assert.equal(DB_BRIDGE_PATH, '/api/internal/db-bridge');
    assert.equal(DEFAULT_MAX_BRIDGE_SOCKETS, 160);
    assert.deepEqual(resolveLocalPgTarget({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5439/db' }), { host: '127.0.0.1', port: 5439 });
    assert.equal(isForbiddenBrowserUpgrade({ headers: { origin: 'https://app.hymum.com' } }), true);
    assert.equal(HEALTH_RESPONSE_200_SCHEMA.properties.active_db_bridge_sockets.type, 'integer');

    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
    const mountedRoutes = new Set();
    app.addHook('onRoute', (r) => {
      for (const m of (Array.isArray(r.method) ? r.method : [r.method])) {
        if (m !== 'HEAD') mountedRoutes.add(`${m} ${r.url}`);
      }
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appPort = app.server.address().port;
      assert.equal(mountedRoutes.size + 1, 177, 'DB bridge must NOT register a Fastify route (exact 177 routes)');
      assert.equal((await app.inject({ method: 'GET', url: DB_BRIDGE_PATH, headers: { 'x-api-key': TEST_API_KEY } })).statusCode, 404);

      for (const hdrs of [
        { 'x-api-key': TEST_API_KEY, Cookie: 'pae_shield_auth=tok123' },
        { 'x-api-key': TEST_API_KEY, Cookie: 'pae_session=sess123' },
        { 'x-api-key': TEST_API_KEY, 'x-pae-edge-auth': 'cookie' },
        { 'x-api-key': TEST_API_KEY, Origin: 'https://app.hymum.com' },
        { 'x-api-key': TEST_API_KEY, 'Sec-Fetch-Site': 'same-origin' },
        { 'x-api-key': TEST_API_KEY, 'Sec-Fetch-Mode': 'websocket' }
      ]) {
        assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: hdrs })).statusCode, 403);
      }

      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: {} })).statusCode, 401);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': 'wrong-key' } })).statusCode, 401);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: { Authorization: 'Bearer wrong-key' } })).statusCode, 401);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, path: `${DB_BRIDGE_PATH}?api_key=${TEST_API_KEY}`, headers: { 'x-api-key': TEST_API_KEY } })).statusCode, 401);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, path: `${DB_BRIDGE_PATH}?key=${TEST_API_KEY}`, headers: { 'x-api-key': TEST_API_KEY } })).statusCode, 401);

      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY, 'Sec-WebSocket-Version': '8' } })).statusCode, 400);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY, 'Sec-WebSocket-Key': 'bad' } })).statusCode, 400);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY, Upgrade: 'h2c' } })).statusCode, 400);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY, Connection: 'keep-alive' } })).statusCode, 404);
      assert.equal((await sendRawUpgradeRequest({ port: appPort, path: '/api/other-ws', headers: { 'x-api-key': TEST_API_KEY } })).statusCode, 404);
      assert.equal(mockPg.getStats().totalConnections, 0, 'Rejected upgrades must NEVER dial local PG');
    } finally {
      await app.close();
      await mockPg.close();
    }

    const unconfApp = makeTestApp({ env: { API_SECRET_KEY: '', SHIELD_PIN: '' } });
    const miscApp = makeTestApp({ env: { API_SECRET_KEY: TEST_SHIELD_PIN, SHIELD_PIN: TEST_SHIELD_PIN } });
    try {
      await unconfApp.listen({ host: '127.0.0.1', port: 0 });
      await miscApp.listen({ host: '127.0.0.1', port: 0 });
      assert.equal((await sendRawUpgradeRequest({ port: unconfApp.server.address().port, headers: { 'x-api-key': 'any' } })).statusCode, 401);
      assert.equal((await sendRawUpgradeRequest({ port: miscApp.server.address().port, headers: { 'x-api-key': TEST_SHIELD_PIN } })).statusCode, 503);
    } finally {
      await unconfApp.close();
      await miscApp.close();
    }
  });

  it('enforces connect-before-101, concurrency cap, pipelined head preservation, health double-lock & zero-zombie shutdown', async () => {
    const deadPort = await getEphemeralClosedPort();
    const deadPgApp = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(deadPort) } });
    try {
      await deadPgApp.listen({ host: '127.0.0.1', port: 0 });
      const res503 = await sendRawUpgradeRequest({ port: deadPgApp.server.address().port, headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(res503.statusCode, 503, 'Connect-before-101 must return 503 when PG is unreachable');
      const h = (await deadPgApp.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.equal(h.active_db_bridge_sockets, 0, 'Failed connect-before-101 must release reserved slot');
    } finally {
      await deadPgApp.close();
    }

    let clockMs = 1_760_000_000_000;
    const mockPg = await startMockPgWireServer();
    const healthSql = createMockSql((q) => (/SELECT 1 as alive/i.test(q) ? [{ alive: 1 }] : []));
    const app = makeTestApp({
      sql: healthSql,
      env: {
        ACTIVITY_NOW_FN: () => clockMs,
        DB_BRIDGE_PG_HOST: '127.0.0.1',
        DB_BRIDGE_PG_PORT: String(mockPg.port),
        DB_BRIDGE_MAX_SOCKETS: '2'
      }
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appPort = app.server.address().port;

      clockMs += 180_000;
      const idleAuth = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      const idleLoop = (await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1' })).json();
      assert.deepEqual([idleAuth.active_db_bridge_sockets, idleAuth.seconds_since_last_request], [0, 180]);
      assert.deepEqual([idleLoop.active_db_bridge_sockets, idleLoop.seconds_since_last_request], [0, 180]);

      // Pipelined head bytes: send Upgrade + masked PG SSL probe in a SINGLE TCP write
      const pipelinedFrame = encodeWsFrame(WS_OPCODE.BINARY, PG_SSL_PROBE_PACKET, { mask: true });
      const u1 = await sendRawUpgradeRequest({
        port: appPort,
        headers: { Authorization: `Bearer ${TEST_API_KEY}` },
        pipelinedBytes: pipelinedFrame
      });
      assert.equal(u1.statusCode, 101);
      const replyByte = await new Promise((resolve, reject) => {
        const p = new WsFrameParser({ expectMasked: false, onData: (b) => resolve(b[0]), onProtocolError: (c) => reject(new Error(`err ${c}`)) });
        if (u1.trailing.length > 0) p.feed(u1.trailing);
        u1.socket.on('data', (c) => p.feed(c));
        u1.socket.resume();
      });
      assert.equal(replyByte, 0x4e, 'Pipelined head bytes must reach PG without data loss and return SSL N');

      clockMs += 300_000;
      const activeAuth = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      const activeLoop = (await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1' })).json();
      const activeProxied = (await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.5' } })).json();
      assert.deepEqual([activeAuth.active_db_bridge_sockets, activeAuth.seconds_since_last_request], [1, 0]);
      assert.deepEqual([activeLoop.active_db_bridge_sockets, activeLoop.seconds_since_last_request], [1, 0]);
      assert.equal(activeProxied.active_db_bridge_sockets, undefined, 'Proxied unauth /api/health must not leak bridge count');

      const u2 = await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(u2.statusCode, 101);
      const u3 = await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(u3.statusCode, 503, '3rd concurrent bridge socket must be rejected with 503 when cap=2');

      u1.socket.destroy();
      await waitMs(40);
      const u4 = await sendRawUpgradeRequest({ port: appPort, headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(u4.statusCode, 101);
      await app.close();
      u2.socket.destroy();
      u4.socket.destroy();
      await waitMs(50);
      assert.equal(mockPg.getStats().activeConnections, 0, 'All upstream PG sockets must close cleanly on shutdown');
    } finally {
      await mockPg.close();
    }
  });
});

describe('102C. Loopback Client Tunnel, 2 MiB Streaming, 3-Tier Transport, Cold-Boot Probe & Zero-Arg CLI', () => {
  it('streams a 2 MiB binary payload through 32 KiB WS frames with SHA-256 parity, backpressure & transient 503 retry', async () => {
    assert.deepEqual(
      [502, 503, 504, 520, 525, 530, 401, 403, 404].map((s) => isTransientUpgradeStatus(s)),
      [true, true, true, true, true, true, false, false, false]
    );
    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
    let spy = null;
    let tunnel = null;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      spy = await startWsFrameSizeSpyProxy(app.server.address().port);
      tunnel = await createDbWsTunnelServer({
        host: '127.0.0.1',
        port: 0,
        appPublicUrl: `http://127.0.0.1:${spy.port}`,
        apiSecretKey: TEST_API_KEY,
        heartbeatIntervalMs: 60_000,
        heartbeatTimeoutMs: 120_000
      });

      assert.equal(await probePgWireHandshake('127.0.0.1', tunnel.port, 2_000), true);

      // 2 MiB binary payload round-trip verifying <= 32 KiB frame slicing on BOTH directions
      const payload2MiB = randomBytes(2 * 1024 * 1024);
      const echoed2MiB = await roundTripTcpBytes(tunnel.port, payload2MiB, { sendSslProbeFirst: true });
      assert.equal(echoed2MiB.length, payload2MiB.length);
      assert.equal(sha256Hex(echoed2MiB), sha256Hex(payload2MiB));
      const wireStats = spy.getStats();
      assert.ok(wireStats.clientFrameCount >= 64 && wireStats.serverFrameCount >= 64, '2 MiB must slice across >= 64 frames');
      assert.ok(wireStats.maxClientToServerFrame <= 32 * 1024, `Client frame exceeded 32 KiB: ${wireStats.maxClientToServerFrame}`);
      assert.ok(wireStats.maxServerToClientFrame <= 32 * 1024, `Server frame exceeded 32 KiB: ${wireStats.maxServerToClientFrame}`);

      // Backpressure verification under throttled local receiver (512 KiB)
      const payload512k = randomBytes(512 * 1024);
      const echoed512k = await roundTripTcpBytes(tunnel.port, payload512k, { throttlePauseMs: 2, sendSslProbeFirst: true });
      assert.equal(sha256Hex(echoed512k), sha256Hex(payload512k));

      // Transient 503 edge retry: 2 x 503 then forward to real app -> succeeds transparently
      let flakyHits = 0;
      const flakySrv = net.createServer((down) => {
        flakyHits += 1;
        if (flakyHits <= 2) {
          down.once('data', () => down.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
          return;
        }
        const up = net.connect({ host: '127.0.0.1', port: app.server.address().port });
        down.pipe(up);
        up.pipe(down);
        down.on('error', () => up.destroy());
        up.on('error', () => down.destroy());
      });
      await new Promise((r) => flakySrv.listen({ host: '127.0.0.1', port: 0 }, r));
      const retryTunnel = await createDbWsTunnelServer({
        host: '127.0.0.1',
        port: 0,
        appPublicUrl: `http://127.0.0.1:${flakySrv.address().port}`,
        apiSecretKey: TEST_API_KEY,
        maxRetries: 3,
        retryBaseDelayMs: 15
      });
      try {
        assert.equal(await probePgWireHandshake('127.0.0.1', retryTunnel.port, 3_000), true);
        assert.equal(flakyHits, 3);
      } finally {
        await retryTunnel.close();
        await new Promise((r) => flakySrv.close(r));
      }
    } finally {
      if (tunnel) await tunnel.close();
      if (spy) await spy.close();
      await app.close();
      await mockPg.close();
    }
  });

  it('resolves 3-tier transport, enforces fail-closed loopback guard, validates single-exec cold-boot probe & zero-arg CLI daemon lifecycle', async () => {
    await runBridgeHardeningRegressionTests();
    await runTunnelTierColdBootAndCliTests();
  });

  it('hardens direct CLI main detection against inline eval/print flags, strips both runner tracking IDs & short-circuits active local tunnels', async () => {
    await runInlineEvalAndLayer3RegressionTests();
  });

  it('validates provider-neutral taxonomy manifest planner, pure Node-core closure & WS upgrade Retry-After clamping', async () => {
    await runTaxonomyPlannerAndRetryAfterTests();
  });

  it('validates 40s PG SSL readiness polling, file-gated capsule recover subprocess & CI-only SHA-256 cloudflared provisioning', async () => {
    await runManagedTunnelReadinessAndProvisioningTests();
  });
});
