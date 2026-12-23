/**
 * tests/159-pr34-ws-bridge-backpressure-and-async-timers.test.mjs
 *
 * Behavioral regression suite for PR #34 Worker 3 (ws-bridge-and-timers):
 * - P2-23: WsFrameParser nextCap clamp + shrink + 1009, db-ws-bridge & db-ws-tunnel-client
 *   !writable cleanup, onPing/sendPing backpressure + writableLength cap, remote-only watchdog
 * - P2-25: dialer abortable connect/sleep, cluster-intel-http 429 abortable sleep,
 *   cluster-intel-runner lease reentry guard & lease-loss/failure abort, WHOIS socket
 *   pre-destroyed & immediate close settlement, keyword-velocity-flush bounded tx & fatal PG safety.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';

import {
  WS_OPCODE, WS_CLOSE_CODE, WS_MAX_INBOUND_FRAME_BYTES,
  computeWebSocketAcceptKey, encodeWsFrame, WsFrameParser
} from '../src/lib/ws-frame-codec.mjs';
import { attachDbWsBridge } from '../src/http/db-ws-bridge.mjs';
import { createDbWsTunnelServer } from '../scripts/lib/db-ws-tunnel-client.mjs';
import { dialUpstreamWithRetry } from '../scripts/lib/db-ws-tunnel-dialer.mjs';
import { fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { queryWhoisSocket } from '../src/modules/domains/whois-wire-probes.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, createMockSql } from './helpers/mock-harness.mjs';

const DB_BRIDGE_PATH = '/api/internal/db-bridge';
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

function makeFakeDuplex({ writeReturns = true, onWrite = null } = {}) {
  const s = new EventEmitter();
  Object.assign(s, { destroyed: false, writable: true, writableLength: 0, writableNeedDrain: false, pauseCalls: 0, resumeCalls: 0, writes: [] });
  s.setNoDelay = () => s;
  s.setKeepAlive = () => s;
  s.pause = () => { s.pauseCalls += 1; return s; };
  s.resume = () => { s.resumeCalls += 1; return s; };
  s.write = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk));
    s.writes.push(buf);
    return typeof onWrite === 'function' ? onWrite(buf, s) : writeReturns;
  };
  s.end = (chunk, cb) => { if (chunk) s.write(chunk); s.writable = false; cb?.(); };
  s.destroy = () => {
    if (s.destroyed) return s;
    s.destroyed = true;
    s.writable = false;
    s.emit('close');
    return s;
  };
  return s;
}

function makeUpgradeReq() {
  return {
    method: 'GET',
    url: DB_BRIDGE_PATH,
    headers: {
      'x-api-key': TEST_API_KEY, upgrade: 'websocket', connection: 'Upgrade',
      'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
    }
  };
}

async function startMockWsUpstreamServer(onUpgraded) {
  const sockets = new Set();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    sock.once('data', (raw) => {
      const m = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(raw.toString('latin1'));
      const accept = computeWebSocketAcceptKey((m?.[1] || '').trim());
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      onUpgraded?.(sock);
    });
  });
  await new Promise((r) => srv.listen({ host: '127.0.0.1', port: 0 }, r));
  return {
    port: srv.address().port,
    close: () => new Promise((r) => { for (const s of [...sockets]) { try { s.destroy(); } catch (_) {} } srv.close(() => r()); })
  };
}

describe('159.1 [P2-23] WsFrameParser nextCap Clamp, Shrink & 1009 Cap', () => {
  it('clamps _appendChunk growth to <= maxFrameBytes + 64 on a 4 MiB frame, shrinks after completion, and enforces 1009', () => {
    const wireFrame = encodeWsFrame(WS_OPCODE.BINARY, Buffer.alloc(WS_MAX_INBOUND_FRAME_BYTES, 0x5a), { mask: true, fin: true });
    let receivedLen = 0;
    let peakCap = 0;
    let protoErr = null;
    const parser = new WsFrameParser({
      expectMasked: true, maxFrameBytes: WS_MAX_INBOUND_FRAME_BYTES,
      onData: (b) => { receivedLen += b.length; return true; },
      onProtocolError: (c) => { protoErr = c; }
    });
    for (let pos = 0; pos < wireFrame.length; pos += 256 * 1024) {
      parser.feed(wireFrame.subarray(pos, Math.min(wireFrame.length, pos + 256 * 1024)));
      if (parser.buf.length > peakCap) peakCap = parser.buf.length;
    }
    assert.deepEqual([protoErr, receivedLen, parser.buf.length], [null, WS_MAX_INBOUND_FRAME_BYTES, 0]);
    assert.ok(peakCap >= WS_MAX_INBOUND_FRAME_BYTES && peakCap <= WS_MAX_INBOUND_FRAME_BYTES + 64, `Expected clamped cap <= 4 MiB + 64 B, saw ${peakCap}`);

    let overCode = null;
    const overParser = new WsFrameParser({ expectMasked: true, onProtocolError: (c) => { overCode = c; } });
    const overHdr = Buffer.alloc(10);
    overHdr[0] = 0x82;
    overHdr[1] = 0x80 | 127;
    overHdr.writeBigUInt64BE(BigInt(WS_MAX_INBOUND_FRAME_BYTES + 1), 2);
    overParser.feed(overHdr);
    assert.deepEqual([overCode, overParser.buf.length], [WS_CLOSE_CODE.MESSAGE_TOO_BIG, 0]);
  });
});

describe('159.2 [P2-23] WS DB Bridge & Tunnel Client !writable, Ping Backpressure, Cap & Remote-Only Watchdog', () => {
  it('enforces !pgSocket.writable cleanup, onPing/sendPing backpressure & writableLength cap, and remote-only watchdog in db-ws-bridge', async () => {
    const fakeSrv = new EventEmitter();
    const pgSockets = [];
    const bridge = attachDbWsBridge(fakeSrv, {
      env: { API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN },
      maxOutboundBufferBytes: 128, pingIntervalMs: 0, watchdogTimeoutMs: 0,
      connectPgFn: () => { const pg = makeFakeDuplex(); pgSockets.push(pg); queueMicrotask(() => pg.emit('connect')); return pg; }
    });

    try {
      // 1. !pgSocket.writable on inbound frame must pause client socket and trigger cleanup()
      const c1 = makeFakeDuplex();
      fakeSrv.emit('upgrade', makeUpgradeReq(), c1, Buffer.alloc(0));
      await waitMs(15);
      const pg1 = pgSockets.at(-1);
      pg1.writable = false;
      const pauseBefore = c1.pauseCalls;
      c1.emit('data', encodeWsFrame(WS_OPCODE.BINARY, Buffer.from('pg-data'), { mask: true }));
      assert.ok(c1.pauseCalls > pauseBefore);
      assert.deepEqual([c1.destroyed, pg1.destroyed, bridge.getActiveCount()], [true, true, 0]);

      // 2. onPing backpressure pauses & resumes on drain; exceeding writableLength cap closes cleanly
      let pongBackpressure = true;
      const c2 = makeFakeDuplex({ onWrite: (buf) => !(buf[0] === (0x80 | WS_OPCODE.PONG) && pongBackpressure) });
      fakeSrv.emit('upgrade', makeUpgradeReq(), c2, Buffer.alloc(0));
      await waitMs(15);
      const pg2 = pgSockets.at(-1);
      const [pBefore, rBefore] = [c2.pauseCalls, c2.resumeCalls];
      c2.emit('data', encodeWsFrame(WS_OPCODE.PING, Buffer.from('p1'), { mask: true }));
      assert.equal(c2.pauseCalls, pBefore + 1);
      assert.ok(pg2.pauseCalls >= 1);
      pongBackpressure = false;
      c2.emit('drain');
      assert.deepEqual([c2.resumeCalls, c2.destroyed], [rBefore + 1, false]);

      c2.writableLength = 256;
      c2.emit('data', encodeWsFrame(WS_OPCODE.PING, Buffer.from('p2'), { mask: true }));
      assert.deepEqual([c2.destroyed, bridge.getActiveCount()], [true, 0]);
    } finally {
      bridge.detach();
    }

    // 3. sendPing closes stalled peer if writableLength exceeds cap; local pgSocket data does NOT reset watchdog
    const wdSrv = new EventEmitter();
    const wdPgs = [];
    const wdBridge = attachDbWsBridge(wdSrv, {
      env: { API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN },
      maxOutboundBufferBytes: 128, pingIntervalMs: 25, watchdogTimeoutMs: 85,
      connectPgFn: () => { const pg = makeFakeDuplex(); wdPgs.push(pg); queueMicrotask(() => pg.emit('connect')); return pg; }
    });
    const cStalled = makeFakeDuplex();
    const cSilent = makeFakeDuplex();
    let localFloodTimer = null;
    try {
      wdSrv.emit('upgrade', makeUpgradeReq(), cStalled, Buffer.alloc(0));
      await waitMs(15);
      cStalled.writableLength = 256;
      await waitMs(45);
      assert.equal(cStalled.destroyed, true, 'sendPing must close peer when writableLength exceeds cap');

      wdSrv.emit('upgrade', makeUpgradeReq(), cSilent, Buffer.alloc(0));
      await waitMs(15);
      const silentPg = wdPgs.at(-1);
      localFloodTimer = setInterval(() => { if (!silentPg.destroyed) silentPg.emit('data', Buffer.from('pg-notify')); }, 15);
      await waitMs(140);
      assert.deepEqual([cSilent.destroyed, wdBridge.getActiveCount()], [true, 0], 'Local pgSocket data must NOT reset remote watchdog');
    } finally {
      if (localFloodTimer) clearInterval(localFloodTimer);
      wdBridge.detach();
    }
  });

  it('hardens db-ws-tunnel-client against !localSocket.writable, outbound buffer cap, and local-data watchdog drift', async () => {
    const upstreamSockets = [];
    const mockWs = await startMockWsUpstreamServer((sock) => upstreamSockets.push(sock));
    const tunnel = await createDbWsTunnelServer({
      host: '127.0.0.1', port: 0, appPublicUrl: `http://127.0.0.1:${mockWs.port}`, apiSecretKey: TEST_API_KEY,
      maxRetries: 0, maxOutboundBufferBytes: 128, heartbeatIntervalMs: 0, heartbeatTimeoutMs: 80
    });
    let localTimer = null;
    try {
      const fakeLocal1 = makeFakeDuplex();
      tunnel.server.emit('connection', fakeLocal1);
      await waitMs(40);
      assert.equal(tunnel.getActiveConnections(), 1);
      fakeLocal1.writable = false;
      upstreamSockets.at(-1).write(encodeWsFrame(WS_OPCODE.BINARY, Buffer.from('remote-pg'), { mask: false }));
      await waitMs(40);
      assert.deepEqual([fakeLocal1.destroyed, tunnel.getActiveConnections()], [true, 0]);

      const fakeLocal2 = makeFakeDuplex();
      tunnel.server.emit('connection', fakeLocal2);
      await waitMs(40);
      localTimer = setInterval(() => { if (!fakeLocal2.destroyed) fakeLocal2.emit('data', Buffer.from('local-bytes')); }, 15);
      await waitMs(140);
      assert.deepEqual([fakeLocal2.destroyed, tunnel.getActiveConnections()], [true, 0]);
    } finally {
      if (localTimer) clearInterval(localTimer);
      await tunnel.close();
      await mockWs.close();
    }

    // 3. Tunnel client onPing backpressure pause/drain, writableLength cap & sendPing cap via injected fake upstream
    const fakeUpstreams = [];
    let pongBp = true;
    const bpTunnel = await createDbWsTunnelServer({
      host: '127.0.0.1', port: 0, appPublicUrl: 'http://127.0.0.1:9', apiSecretKey: TEST_API_KEY,
      maxRetries: 0, maxOutboundBufferBytes: 128, heartbeatIntervalMs: 25, heartbeatTimeoutMs: 500,
      dialUpstreamFn: async () => {
        const up = makeFakeDuplex({ onWrite: (buf) => !((buf[0] & 0x0f) === WS_OPCODE.PONG && pongBp) });
        fakeUpstreams.push(up);
        return { ok: true, statusCode: 101, upstream: up, trailing: Buffer.alloc(0) };
      }
    });
    try {
      const l1 = makeFakeDuplex();
      bpTunnel.server.emit('connection', l1);
      await waitMs(15);
      const u1 = fakeUpstreams.at(-1);
      const [uP, uR] = [u1.pauseCalls, u1.resumeCalls];
      u1.emit('data', encodeWsFrame(WS_OPCODE.PING, Buffer.from('tp1'), { mask: false }));
      assert.equal(u1.pauseCalls, uP + 1, 'Backpressured tunnel PONG must pause upstream socket');
      pongBp = false;
      u1.emit('drain');
      assert.equal(u1.resumeCalls, uR + 1, 'Tunnel upstream drain must resume upstream socket');
      u1.writableLength = 256;
      u1.emit('data', encodeWsFrame(WS_OPCODE.PING, Buffer.from('tp2'), { mask: false }));
      assert.deepEqual([u1.destroyed, l1.destroyed, bpTunnel.getActiveConnections()], [true, true, 0]);

      const l2 = makeFakeDuplex();
      bpTunnel.server.emit('connection', l2);
      await waitMs(15);
      const u2 = fakeUpstreams.at(-1);
      u2.writableLength = 256;
      await waitMs(45);
      assert.deepEqual([u2.destroyed, l2.destroyed, bpTunnel.getActiveConnections()], [true, true, 0]);
    } finally {
      await bpTunnel.close();
    }
  });
});

describe('159.3 [P2-25] Abortable Dialer, Cluster HTTP 429 Sleep & Lease Heartbeat Reentry/Abort', () => {
  it('aborts in-flight dialUpstreamWithRetry socket and 10s Retry-After sleep in < 250ms', async () => {
    const accepted = [];
    const hangSrv = net.createServer((s) => { accepted.push(s); s.on('error', () => {}); });
    await new Promise((r) => hangSrv.listen({ host: '127.0.0.1', port: 0 }, r));
    const hangTarget = { useTls: false, protocol: 'http:', hostname: '127.0.0.1', port: hangSrv.address().port, hostHeader: `127.0.0.1:${hangSrv.address().port}`, path: DB_BRIDGE_PATH };

    let retryHits = 0;
    const retry503Srv = http.createServer((_req, res) => { retryHits += 1; res.writeHead(503, { 'Retry-After': '10' }); res.end(); });
    await new Promise((r) => retry503Srv.listen(0, '127.0.0.1', r));
    const retryTarget = { useTls: false, protocol: 'http:', hostname: '127.0.0.1', port: retry503Srv.address().port, hostHeader: `127.0.0.1:${retry503Srv.address().port}`, path: DB_BRIDGE_PATH };

    try {
      const ac = new AbortController();
      const t0 = Date.now();
      setTimeout(() => ac.abort(), 25).unref?.();
      const hangRes = await dialUpstreamWithRetry(hangTarget, TEST_API_KEY, { connectTimeoutMs: 10_000, maxRetries: 0, signal: ac.signal });
      assert.deepEqual([hangRes.ok, hangRes.retryable], [false, false]);
      assert.ok(Date.now() - t0 < 250, 'Aborted in-flight dial must settle in < 250ms');

      let isAborted = false;
      const t1 = Date.now();
      setTimeout(() => { isAborted = true; }, 35).unref?.();
      const sleepRes = await dialUpstreamWithRetry(retryTarget, TEST_API_KEY, { maxRetries: 3, maxRetryDelayMs: 10_000 }, () => isAborted);
      assert.deepEqual([sleepRes.ok, retryHits], [false, 1]);
      assert.ok(Date.now() - t1 < 250, 'Aborted Retry-After sleep must settle in < 250ms');
    } finally {
      for (const s of accepted) { try { s.destroy(); } catch (_) {} }
      await new Promise((r) => hangSrv.close(r));
      await new Promise((r) => retry503Srv.close(r));
    }
  });

  it('aborts cluster-intel-http fetchWithRetry 429 backoff sleep immediately (< 250ms) on signal abort', async () => {
    const ac = new AbortController();
    let fetchCalls = 0;
    setTimeout(() => ac.abort(), 30).unref?.();
    const t0 = Date.now();
    await assert.rejects(
      () => fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/', {}, 3, {
        signal: ac.signal, circuitBreaker: null, aimdController: null,
        fetchImpl: async () => { fetchCalls += 1; return new Response('Too Many Requests', { status: 429 }); }
      }),
      (err) => err?.name === 'AbortError'
    );
    assert.equal(fetchCalls, 1);
    assert.ok(Date.now() - t0 < 250, '429 retry sleep must abort in < 250ms');
  });

  it('prevents reentrant lease heartbeat overlap and aborts runner on consecutive failures or lease loss', async () => {
    const runWithLeaseMode = async (mode) => {
      let inFlight = 0;
      let maxConcurrent = 0;
      let renewCalls = 0;
      let observedSignal = null;
      const mockSql = createMockSql(async (q) => {
        if (/SET crawl_lease_token = gen_random_uuid/i.test(q)) return [{ crawl_lease_token: '15915915-9159-4159-8159-159159159159' }];
        if (/SET crawl_lease_until = NOW\(\) \+ INTERVAL '15 minutes'/i.test(q)) {
          renewCalls += 1;
          inFlight += 1;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
          try {
            if (mode === 'slow_ok') { await waitMs(55); return [{ crawl_lease_token: '15915915-9159-4159-8159-159159159159' }]; }
            if (mode === 'fail_twice') throw Object.assign(new Error('transient db blip'), { code: 'ECONNRESET' });
            if (mode === 'lease_lost') return [];
          } finally { inFlight -= 1; }
        }
        return [];
      });
      const t0 = Date.now();
      await withEnv({ TARGET_PIN_ID: '159000000001', WORKSPACE_ID: '1', FORCE_RECRAWL: 'true', SHARD_INDEX: '', SHARD_TOTAL: '' }, () =>
        runClusterIntelligenceMain({
          getSql: () => mockSql, sql: mockSql, noRetrySql: mockSql, sqlWithRetry: (fn) => fn(),
          enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
          buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })),
          jobMode: 'crawl', leaseRenewIntervalMs: 15, maxConsecutiveLeaseFailures: 2,
          crawlSeedFn: async (_sql, _seed, opts) => {
            observedSignal = opts.signal;
            if (mode === 'slow_ok') { await waitMs(95); return { totalCandidates: 0, candidates: [], cleanCompletion: true }; }
            await new Promise((resolve) => {
              if (opts.signal.aborted) return resolve();
              const keepAlive = setTimeout(() => resolve(), 2000);
              opts.signal.addEventListener('abort', () => { clearTimeout(keepAlive); resolve(); }, { once: true });
            });
            return { totalCandidates: 0, candidates: [], aborted: true };
          }
        })
      );
      return { maxConcurrent, renewCalls, observedSignal, elapsedMs: Date.now() - t0 };
    };

    const overlapRes = await runWithLeaseMode('slow_ok');
    assert.equal(overlapRes.maxConcurrent, 1);
    assert.ok(overlapRes.renewCalls >= 1 && !overlapRes.observedSignal.aborted);

    const failRes = await runWithLeaseMode('fail_twice');
    assert.deepEqual([failRes.observedSignal.aborted, failRes.observedSignal.reason?.code, failRes.renewCalls], [true, 'LEASE_LOST', 2]);
    assert.ok(failRes.elapsedMs < 1500);

    const lostRes = await runWithLeaseMode('lease_lost');
    assert.deepEqual([lostRes.observedSignal.aborted, lostRes.renewCalls], [true, 1]);
    assert.ok(lostRes.elapsedMs < 1500);
  });
});

describe('159.4 [P2-25] WHOIS Immediate Close / Pre-Destroyed Settlement & Keyword Velocity Flush Tx Safety', () => {
  it('settles queryWhoisSocket immediately on pre-destroyed socket and on immediate close without waiting 3500ms', async () => {
    const safeLookup = async () => [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }];

    let preWrites = 0;
    const t0 = Date.now();
    const resPre = await queryWhoisSocket('example.com', {
      lookupFn: safeLookup,
      createConnectionFn: () => {
        const s = makeFakeDuplex({ onWrite: () => { preWrites += 1; return true; } });
        queueMicrotask(() => { s.emit('connect'); s.destroyed = true; });
        return s;
      }
    });
    assert.deepEqual([resPre, preWrites], [null, 0]);
    assert.ok(Date.now() - t0 < 250);

    let closeSock = null;
    const t1 = Date.now();
    const resClose = await queryWhoisSocket('example.com', {
      lookupFn: safeLookup,
      createConnectionFn: () => {
        closeSock = makeFakeDuplex({ onWrite: () => { queueMicrotask(() => closeSock.emit('close', false)); return true; } });
        queueMicrotask(() => closeSock.emit('connect'));
        return closeSock;
      }
    });
    assert.deepEqual([resClose, closeSock.listenerCount('close'), closeSock.listenerCount('data')], [null, 0, 0]);
    assert.ok(Date.now() - t1 < 250);

    const t2 = Date.now();
    const resPartial = await queryWhoisSocket('example.com', {
      lookupFn: safeLookup,
      createConnectionFn: () => {
        const s = makeFakeDuplex({
          onWrite: () => {
            queueMicrotask(() => { s.emit('data', Buffer.from('Creation Date: 2021-05-01T00:00:00Z\r\n')); s.emit('close', false); });
            return true;
          }
        });
        queueMicrotask(() => s.emit('connect'));
        return s;
      }
    });
    assert.match(String(resPartial || ''), /Creation Date: 2021-05-01/);
    assert.ok(Date.now() - t2 < 250);
  });

  it('bounds statement_timeout below outer flush guard, prevents timed-out commit/overlap, and preserves fatal PG errors', async () => {
    const samplePin = [{ pin_id: '159000000099', keyword_id: 7, save_count: 100, was_live_scraped: true, is_hydrated: true }];

    const stmtTimeoutsSeen = [];
    const okTxSql = createMockSql((q, vals) => {
      if (/set_config\('statement_timeout'/i.test(q)) stmtTimeoutsSeen.push(Number(vals[0]));
      return [];
    });
    okTxSql.begin = async (fn) => fn(okTxSql);
    await flushToUnifiedPostgres(samplePin, { id: 7, workspace_id: 1 }, null, { sql: okTxSql, chunkTimeoutMs: 1000, workspaceId: 1 });
    assert.equal(stmtTimeoutsSeen.length, 1);
    assert.ok(stmtTimeoutsSeen[0] > 0 && stmtTimeoutsSeen[0] < 1000);

    let [beginCount, committed, rolledBack, hubUpdates] = [0, false, false, 0];
    const slowTxSql = createMockSql(async (q) => {
      if (/INSERT INTO universal_master_pins/i.test(q)) await waitMs(85);
      if (/UPDATE keyword_serp_positions/i.test(q)) hubUpdates += 1;
      return [];
    });
    slowTxSql.begin = async (fn) => {
      beginCount += 1;
      try { const res = await fn(slowTxSql); committed = true; return res; }
      catch (e) { rolledBack = true; throw e; }
    };
    await assert.rejects(
      () => flushToUnifiedPostgres(samplePin, { id: 7, workspace_id: 1 }, null, { sql: slowTxSql, chunkTimeoutMs: 35, workspaceId: 1 }),
      (err) => err?.code === 'FLUSH_CHUNK_TIMEOUT'
    );
    await waitMs(95);
    assert.deepEqual([beginCount, committed, rolledBack, hubUpdates], [1, false, true, 0]);

    // 3. Direct fatal PG SQLSTATE rethrows immediately (0 retries), and post-timeout late fatal error is never swallowed
    let fatalBegins = 0;
    const directFatalSql = createMockSql(async (q) => {
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        throw Object.assign(new Error('duplicate key violation'), { code: '23505', sqlState: '23505' });
      }
      return [];
    });
    directFatalSql.begin = async (fn) => { fatalBegins += 1; return fn(directFatalSql); };
    await assert.rejects(
      () => flushToUnifiedPostgres(samplePin, { id: 7, workspace_id: 1 }, null, { sql: directFatalSql, chunkTimeoutMs: 500, workspaceId: 1 }),
      (err) => err?.code === '23505' && err?.sqlState === '23505'
    );
    assert.equal(fatalBegins, 1);

    let triggerLateFatal = null;
    const lateFatalCaptured = [];
    const lateFatalSql = createMockSql((q) => {
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        return new Promise((_res, rej) => { triggerLateFatal = rej; });
      }
      return [];
    });
    lateFatalSql.begin = async (fn) => fn(lateFatalSql);
    const keepAliveFlush = setTimeout(() => {}, 2000);
    try {
      await assert.rejects(
        () => flushToUnifiedPostgres(samplePin, { id: 7, workspace_id: 1 }, null, {
          sql: lateFatalSql, chunkTimeoutMs: 30, workspaceId: 1, onLateError: (e) => lateFatalCaptured.push(e)
        }),
        (err) => err?.code === 'FLUSH_CHUNK_TIMEOUT'
      );
    } finally { clearTimeout(keepAliveFlush); }
    triggerLateFatal(Object.assign(new Error('missing column'), { code: '42703', sqlState: '42703' }));
    await waitMs(25);
    assert.equal(lateFatalCaptured.length, 1, 'Late fatal PG error after timeout must be surfaced via onLateError, never silently swallowed');
    assert.equal(lateFatalCaptured[0]?.code, '42703');
  });
});
