/**
 * tests/138-batch2-ws-codec-and-retention-scale.test.mjs
 *
 * PAE V6 Batch 2 Offline Behavioral Suite — Part 3 (`<= 440 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  1. `ws-frame-codec.mjs` zero-copy unmasked framing (`mask: false` cork + 2 writes + uncork vs `mask: true` 1 write)
 *  2. `createWsHeartbeat` 0-timer-per-frame (`markActivity()`), `sendPing: null, intervalMs: 0` timestamp watchdog,
 *     and live `attachDbWsBridge` `pgSocket.on('data')` activity marking
 *  3. `DEFAULT_MAX_BRIDGE_SOCKETS = 160` capacity (>64 simultaneous sockets) & dialer `DEFAULT_MAX_RETRIES = 6`
 *     equal-jitter `[0.5, 1.0]` backoff with `Retry-After` precedence
 *  4. Retention pruner 3-class isolation & monotonic keyset cursor loop advancing smoothly past `> 5,500` protected anchors.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';

import {
  WsFrameParser,
  writeWsBinaryChunked,
  createWsHeartbeat
} from '../src/lib/ws-frame-codec.mjs';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  dialUpstreamWithRetry
} from '../scripts/lib/db-ws-tunnel-dialer.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { startMockPgWireServer, sendRawUpgradeRequest } from './helpers/ws-db-bridge-test-helpers.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

describe('138.1 Zero-Copy Unmasked WS Framing & 0-Timer-Per-Frame Heartbeat Watchdog', () => {
  it('uses cork + 2 zero-copy writes + uncork for mask=false vs 1 write for mask=true and round-trips bit-identically', () => {
    const payload = randomBytes(1200);
    const unmaskedOps = [];
    const unmaskedSocket = {
      cork() { unmaskedOps.push({ op: 'cork' }); },
      uncork() { unmaskedOps.push({ op: 'uncork' }); },
      write(chunk) { unmaskedOps.push({ op: 'write', chunk }); return true; }
    };
    const okUnmasked = writeWsBinaryChunked(unmaskedSocket, payload, { mask: false, maxChunkBytes: 4096 });
    assert.equal(okUnmasked, true);
    assert.deepEqual(unmaskedOps.map((x) => x.op), ['cork', 'write', 'write', 'uncork']);
    assert.equal(unmaskedOps[1].chunk.length, 4, '1200-byte unmasked frame header must be 4 bytes');
    assert.equal(unmaskedOps[2].chunk.buffer, payload.buffer, 'Unmasked payload slice must be zero-copy subarray of source buffer');

    // Parse the 2 concatenated unmasked chunks through WsFrameParser
    const decoded = [];
    const parser = new WsFrameParser({ expectMasked: false, onData: (b) => { decoded.push(Buffer.from(b)); } });
    parser.feed(Buffer.concat([unmaskedOps[1].chunk, unmaskedOps[2].chunk]));
    assert.deepEqual([decoded.length, sha256(decoded[0])], [1, sha256(payload)]);

    // Masked single-chunk frame uses single write with 0 cork calls
    const maskedOps = [];
    const maskedSocket = {
      cork() { maskedOps.push({ op: 'cork' }); },
      uncork() { maskedOps.push({ op: 'uncork' }); },
      write(chunk) { maskedOps.push({ op: 'write', chunk }); return true; }
    };
    assert.equal(writeWsBinaryChunked(maskedSocket, payload, { mask: true, maxChunkBytes: 4096 }), true);
    assert.deepEqual(maskedOps.map((x) => x.op), ['write']);
    assert.equal(maskedOps[0].chunk.length, 4 + 4 + 1200, 'Masked frame = 4B header + 4B mask + 1200B payload');
    const maskedOut = [];
    const mParser = new WsFrameParser({ expectMasked: true, onData: (b) => { maskedOut.push(Buffer.from(b)); } });
    mParser.feed(maskedOps[0].chunk);
    assert.deepEqual([maskedOut.length, sha256(maskedOut[0])], [1, sha256(payload)]);
  });

  it('performs 0 timer syscalls per markActivity() call and fires accurately under sendPing=null, intervalMs=0 watchdog', async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let setTimeoutCalls = 0;
    let clearTimeoutCalls = 0;
    globalThis.setTimeout = (...args) => { setTimeoutCalls += 1; return origSetTimeout(...args); };
    globalThis.clearTimeout = (...args) => { clearTimeoutCalls += 1; return origClearTimeout(...args); };
    try {
      let timedOut = 0;
      const hb = createWsHeartbeat({ sendPing: null, intervalMs: 0, timeoutMs: 70, onTimeout: () => { timedOut += 1; } });
      assert.equal(setTimeoutCalls, 1, 'Initial watchdog schedules strictly 1 setTimeout');

      // Calling markActivity 5,000 times must allocate 0 timers and call clearTimeout 0 times
      for (let i = 0; i < 5000; i++) hb.markActivity();
      assert.deepEqual([setTimeoutCalls, clearTimeoutCalls, timedOut], [1, 0, 0]);

      // Keep refreshing activity across 110ms -> watchdog self-reschedules without firing onTimeout
      await new Promise((r) => origSetTimeout(r, 40));
      hb.markActivity();
      await new Promise((r) => origSetTimeout(r, 45));
      assert.equal(timedOut, 0, 'Active timestamp must prevent premature timeout');

      // Stop refreshing -> watchdog fires cleanly after timeoutMs
      await new Promise((r) => origSetTimeout(r, 95));
      assert.equal(timedOut, 1, 'Idle sendPing=null, intervalMs=0 watchdog must fire onTimeout cleanly');
      hb.stop();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

describe('138.2 Bridge Default 160-Socket Cap & Dialer 6-Retry Equal-Jitter Backoff', () => {
  it('supports >64 simultaneous DB bridge sockets under DEFAULT_MAX_BRIDGE_SOCKETS=160 and cleans up cleanly', async () => {
    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({
      env: {
        DB_BRIDGE_PG_HOST: '127.0.0.1',
        DB_BRIDGE_PG_PORT: String(mockPg.port),
        DB_BRIDGE_PING_INTERVAL_MS: '0',
        DB_BRIDGE_WATCHDOG_TIMEOUT_MS: '60000'
      }
    });
    const opened = [];
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const port = app.server.address().port;
      // Open 72 simultaneous sockets (> legacy 64 cap) using default DB_BRIDGE_MAX_SOCKETS (= 160)
      const batch = await Promise.all(
        Array.from({ length: 72 }, () => sendRawUpgradeRequest({ port, headers: { 'x-api-key': TEST_API_KEY } }))
      );
      for (const u of batch) {
        assert.equal(u.statusCode, 101, 'All 72 concurrent sockets must succeed under DEFAULT_MAX_BRIDGE_SOCKETS=160');
        opened.push(u.socket);
      }
      const health = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.equal(health.active_db_bridge_sockets, 72);
    } finally {
      for (const s of opened) { try { s.destroy(); } catch (_) {} }
      await app.close();
      await mockPg.close();
    }
  });

  it('defaults dialer to 6 retries with equal-jitter [0.5, 1.0] exponential backoff and honors Retry-After precedence', async () => {
    assert.deepEqual([DEFAULT_MAX_RETRIES, DEFAULT_RETRY_BASE_DELAY_MS], [6, 150]);

    let mode = '503_no_retry_after';
    let hits = 0;
    const srv = http.createServer((_req, res) => {
      hits += 1;
      if (mode === '503_retry_after') {
        res.writeHead(503, { 'Retry-After': '2' });
      } else {
        res.writeHead(503);
      }
      res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const target = { useTls: false, protocol: 'http:', hostname: '127.0.0.1', port: srv.address().port, hostHeader: `127.0.0.1:${srv.address().port}`, path: '/api/internal/db-bridge' };

      // 1. randomFn = 0 -> 0.5x floor across all 6 retries: [75, 150, 300, 600, 1200, 2400]
      const sleepsMin = [];
      hits = 0;
      const resMin = await dialUpstreamWithRetry(target, TEST_API_KEY, {
        randomFn: () => 0, sleepFn: async (ms) => { sleepsMin.push(ms); }
      }, () => false);
      assert.deepEqual([resMin.ok, resMin.statusCode, hits], [false, 503, 7], 'Default 6 retries = 7 total dial attempts');
      assert.deepEqual(sleepsMin, [75, 150, 300, 600, 1200, 2400]);

      // 2. randomFn = 1 -> 1.0x ceiling across all 6 retries: [150, 300, 600, 1200, 2400, 4800]
      const sleepsMax = [];
      const resMax = await dialUpstreamWithRetry(target, TEST_API_KEY, {
        randomFn: () => 1, sleepFn: async (ms) => { sleepsMax.push(ms); }
      }, () => false);
      assert.equal(resMax.ok, false);
      assert.deepEqual(sleepsMax, [150, 300, 600, 1200, 2400, 4800]);

      // 3. Retry-After header takes strict precedence over jittered exponential backoff
      mode = '503_retry_after';
      const sleepsRa = [];
      await dialUpstreamWithRetry(target, TEST_API_KEY, {
        maxRetries: 2, randomFn: () => 0, sleepFn: async (ms) => { sleepsRa.push(ms); }
      }, () => false);
      assert.deepEqual(sleepsRa, [2000, 2000], 'HTTP Retry-After must override equal-jitter backoff');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

describe('138.3 Retention Pruner Zero-Stall Keyset Cursor Over > 5,500 Protected Anchors', () => {
  it('advances keyset cursor smoothly past 6,000 protected anchors (0 affected) to prune eligible rows in batch 7 without stalling', async () => {
    const pdmBatchesSeen = [];
    const seenCursors = [];
    let batchIdx = 0;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_settings[\s\S]*retention_enabled\s*=\s*TRUE/i.test(q)) {
        return [{ workspace_id: 1, retention_days: 95 }, { workspace_id: 2, retention_days: 120 }];
      }
      if (/DELETE FROM pins_daily_metrics/i.test(q)) {
        batchIdx += 1;
        pdmBatchesSeen.push({ batch: batchIdx, sql: q, vals });
        if (batchIdx > 1) {
          assert.match(q, /\(pdm\.recorded_date,\s*pdm\.pin_id\)\s*>\s*\(\$\d+::date,\s*\$\d+::varchar\)/i, 'Batch >1 must apply monotonic keyset cursor predicate');
          seenCursors.push([vals[1], vals[2]]);
        }
        // Batches 1..6: 1,000 protected Day-1 anchors each -> affected=0, scanned=1000 (must NOT break early!)
        if (batchIdx <= 6) {
          return [{
            affected_count: 0,
            scanned_count: 1000,
            last_recorded_date: `2025-01-0${batchIdx}`,
            last_pin_id: String(100000000000 + (batchIdx * 1000))
          }];
        }
        // Batch 7: 250 prunable rows beyond the 6,000 protected anchors -> scanned=250 < batchSize(1000) -> clean stop!
        return [{
          affected_count: 250,
          scanned_count: 250,
          last_recorded_date: '2025-02-01',
          last_pin_id: '100000006250'
        }];
      }
      return [];
    });

    const res = await runTelemetryRetentionPruner(sql, { batchSize: 1000, maxBatchesPerTable: 20, concurrency: 1 });
    assert.equal(pdmBatchesSeen.length, 7, 'Must scan past all 6,000 protected anchors and execute batch 7');
    assert.equal(res.pins_daily_metrics, 250, 'Must delete all 250 eligible rows located past 6,000 protected anchors');
    assert.equal(res.enabled_workspace_count, 2);
    assert.equal(seenCursors.length, 6);
    assert.deepEqual(seenCursors[0], ['2025-01-01', '100000001000']);
    assert.deepEqual(seenCursors[5], ['2025-01-06', '100000006000']);
    // Greatest-Retention multi-workspace isolation check in PDM SQL
    assert.match(pdmBatchesSeen[0].sql, /BOOL_AND\(COALESCE\(ws\.retention_enabled,\s*FALSE\)\)\s+AS\s+all_retention_enabled/i);
    assert.match(pdmBatchesSeen[0].sql, /MAX\(GREATEST\(30,\s*COALESCE\(ws\.retention_days,\s*95\)\)\)::int\s+AS\s+effective_retention_days/i);
    assert.match(pdmBatchesSeen[0].sql, /ORDER BY pdm\.recorded_date ASC, pdm\.pin_id ASC/i);
  });
});
