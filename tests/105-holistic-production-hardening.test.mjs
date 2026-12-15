/**
 * tests/105-holistic-production-hardening.test.mjs
 *
 * Offline behavioral suite for Wave 1 holistic production hardening (< 430 LOC, 0 node:fs):
 *   1. Mid-chunk WebSocket frame backpressure pause/resume & 64 KiB buffer shrinking.
 *   2. Server-side 25s RFC 6455 Ping heartbeat & 45s dead-peer watchdog reaping.
 *   3. Non-loopback PostgreSQL TLS enforcement & expanded shared secret redaction + bare-Node closure.
 *   4. Unified global all-workspace post-crawl fanout coalescing & Taxonomy `scheduled_due` mode.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { WS_OPCODE, WS_CLOSE_CODE, WS_PARSER_SHRINK_THRESHOLD_BYTES, WsFrameParser as DirectWsFrameParser } from '../src/lib/ws-frame-parser.mjs';
import { WS_HEARTBEAT_INTERVAL_MS, WS_HEARTBEAT_TIMEOUT_MS, encodeWsFrame, encodeWsCloseFrame, WsFrameParser } from '../src/lib/ws-frame-codec.mjs';
import { DEFAULT_SERVER_PING_INTERVAL_MS, DEFAULT_SERVER_WATCHDOG_MS } from '../src/http/db-ws-bridge.mjs';
import { createDbWsTunnelServer, redactTunnelSecrets } from '../scripts/lib/db-ws-tunnel-client.mjs';
import { createSqlClient, resolveSqlSslOption } from '../src/db/client.mjs';
import { redactCredentialSecrets, redactText } from '../src/lib/ci-redaction.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { validateWorkflowChoiceInputs } from '../src/http/github-workflow.mjs';
import { FANOUT_COALESCE_WINDOW_MS, executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-registry.mjs';
import { inspectStaticImportClosure } from '../scripts/lib/dag-file-hygiene.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { startMockPgWireServer, sendRawUpgradeRequest, roundTripTcpBytes } from './helpers/ws-db-bridge-test-helpers.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
const mkDeferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

describe('105A. Mid-Chunk WebSocket Backpressure Pause/Resume & 64 KiB Buffer Shrinking', () => {
  it('pauses mid-chunk on onData()===false without dropping or double-unmasking frames and resumes FIFO on drain', () => {
    assert.equal(WsFrameParser, DirectWsFrameParser);
    assert.equal(WS_PARSER_SHRINK_THRESHOLD_BYTES, 65_536);

    const payloads = Array.from({ length: 6 }, (_, i) => randomBytes(1024 + i * 257));
    const chunkA = Buffer.concat([
      encodeWsFrame(WS_OPCODE.BINARY, payloads[0], { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, payloads[1], { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, payloads[2], { mask: true }),
      encodeWsFrame(WS_OPCODE.PING, Buffer.from('mid-ping'), { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, payloads[3], { mask: true }),
      encodeWsFrame(WS_OPCODE.BINARY, payloads[4], { mask: true })
    ]);
    const chunkB = Buffer.concat([
      encodeWsFrame(WS_OPCODE.BINARY, payloads[5], { mask: true }),
      encodeWsCloseFrame(WS_CLOSE_CODE.NORMAL, 'done', { mask: true })
    ]);

    const received = [];
    const pings = [];
    let closeEv = null;
    const parser = new WsFrameParser({
      expectMasked: true,
      onData(buf) { received.push(Buffer.from(buf)); return !(received.length === 1 || received.length === 3); },
      onPing(buf) { pings.push(buf.toString('utf8')); },
      onClose(code, reason) { closeEv = { code, reason }; },
      onProtocolError(code, reason) { throw new Error(`Unexpected protocol error ${code}: ${reason}`); }
    });

    assert.equal(parser.feed(chunkA), false);
    assert.deepEqual([parser.paused, received.length, pings.length, parser.length > parser.offset], [true, 1, 0, true]);

    // Additional chunk arriving while paused buffers strictly in FIFO order without firing onData
    assert.equal(parser.feed(chunkB), false);
    assert.deepEqual([parser.paused, received.length], [true, 1]);

    // First resume(): delivers Frames 2..3 then pauses mid-buffer again before queued Ping
    assert.equal(parser.resume(), false);
    assert.deepEqual([parser.paused, received.length, pings.length], [true, 3, 0]);

    // Second resume(): drains Ping, Frames 4..6, and Close cleanly
    parser.resume();
    assert.deepEqual([received.length, pings, closeEv, parser.closed, parser.buf.length], [
      6, ['mid-ping'], { code: WS_CLOSE_CODE.NORMAL, reason: 'done' }, true, 0
    ]);
    for (let i = 0; i < payloads.length; i += 1) {
      assert.equal(sha256Hex(received[i]), sha256Hex(payloads[i]), `Frame ${i} must match 1-to-1`);
    }
  });

  it('shrinks internal parser buffer back to empty above 64 KiB and holds byte parity under live bridge+tunnel backpressure', async () => {
    const bigPayload = randomBytes(72 * 1024);
    const bigFrame = encodeWsFrame(WS_OPCODE.BINARY, bigPayload, { mask: true });
    const out = [];
    const parser = new WsFrameParser({ expectMasked: true, onData: (b) => { out.push(b); } });

    parser.feed(bigFrame.subarray(0, 70_000));
    assert.ok(parser.buf.length > WS_PARSER_SHRINK_THRESHOLD_BYTES);
    parser.feed(bigFrame.subarray(70_000));
    assert.deepEqual([out.length, sha256Hex(out[0]), parser.buf.length], [1, sha256Hex(bigPayload), 0]);

    // Paused > 64 KiB remainder also shrinks back to 0 once resume() completes the frames
    const [p1, p2, p3] = [randomBytes(1024), randomBytes(40 * 1024), randomBytes(40 * 1024)];
    const coalesced = Buffer.concat([
      encodeWsFrame(WS_OPCODE.BINARY, p1, { mask: false }),
      encodeWsFrame(WS_OPCODE.BINARY, p2, { mask: false }),
      encodeWsFrame(WS_OPCODE.BINARY, p3, { mask: false })
    ]);
    const resumedOut = [];
    const pausedParser = new WsFrameParser({
      expectMasked: false,
      onData(b) { resumedOut.push(b); return resumedOut.length > 1; }
    });
    assert.equal(pausedParser.feed(coalesced), false);
    assert.ok(pausedParser.buf.length > WS_PARSER_SHRINK_THRESHOLD_BYTES);
    assert.equal(pausedParser.resume(), true);
    assert.deepEqual([resumedOut.length, sha256Hex(Buffer.concat(resumedOut)), pausedParser.buf.length], [
      3, sha256Hex(Buffer.concat([p1, p2, p3])), 0
    ]);

    // Live TCP backpressure round-trip across BOTH db-ws-bridge and db-ws-tunnel-client
    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({
      env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port), DB_BRIDGE_MAX_CHUNK_BYTES: '4096' }
    });
    let tunnel = null;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      tunnel = await createDbWsTunnelServer({
        host: '127.0.0.1', port: 0, appPublicUrl: `http://127.0.0.1:${app.server.address().port}`,
        apiSecretKey: TEST_API_KEY, maxChunkBytes: 4096, heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 120_000
      });
      const payload = randomBytes(768 * 1024);
      const echoed = await roundTripTcpBytes(tunnel.port, payload, { throttlePauseMs: 3, sendSslProbeFirst: true });
      assert.deepEqual([echoed.length, sha256Hex(echoed)], [payload.length, sha256Hex(payload)]);
    } finally {
      if (tunnel) await tunnel.close();
      await app.close();
      await mockPg.close();
    }
  });
});

describe('105B. Server-Side 25s RFC 6455 Ping Heartbeat & 45s Dead-Peer Reaping', () => {
  it('defaults to 25s Ping + 45s watchdog, keeps Pong-responding idle tunnels alive, and reaps dead peers promptly', async () => {
    assert.deepEqual(
      [DEFAULT_SERVER_PING_INTERVAL_MS, DEFAULT_SERVER_WATCHDOG_MS, WS_HEARTBEAT_INTERVAL_MS, WS_HEARTBEAT_TIMEOUT_MS],
      [25_000, 45_000, 25_000, 45_000]
    );

    const mockPg = await startMockPgWireServer();
    const app = makeTestApp({
      env: {
        DB_BRIDGE_PG_HOST: '127.0.0.1',
        DB_BRIDGE_PG_PORT: String(mockPg.port),
        DB_BRIDGE_PING_INTERVAL_MS: '35',
        DB_BRIDGE_WATCHDOG_TIMEOUT_MS: '120'
      }
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const u = await sendRawUpgradeRequest({ port: app.server.address().port, headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(u.statusCode, 101);

      let respondToPings = true;
      const pingSeqs = [];
      let closeInfo = null;
      const socketClosed = mkDeferred();
      const clientParser = new WsFrameParser({
        expectMasked: false,
        onPing(payload) {
          assert.equal(payload.length, 4);
          pingSeqs.push(payload.readUInt32BE(0));
          if (respondToPings && !u.socket.destroyed && u.socket.writable) {
            u.socket.write(encodeWsFrame(WS_OPCODE.PONG, payload, { mask: true, fin: true }));
          }
        },
        onClose(code, reason) { closeInfo = { code, reason }; }
      });

      u.socket.on('data', (c) => clientParser.feed(c));
      u.socket.on('close', () => socketClosed.resolve());
      if (u.trailing.length > 0) clientParser.feed(u.trailing);
      u.socket.resume();

      // Phase 1: Healthy idle tunnel replying Pong stays open past 120ms watchdog
      await waitMs(210);
      assert.ok(pingSeqs.length >= 3 && pingSeqs[0] === 1 && pingSeqs[1] > pingSeqs[0]);
      assert.deepEqual([closeInfo, mockPg.getStats().activeConnections], [null, 1]);
      assert.equal((await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json().active_db_bridge_sockets, 1);

      // Phase 2: Peer stops replying -> reaped promptly with 1001 & local PG socket released
      respondToPings = false;
      await Promise.race([socketClosed.promise, waitMs(500)]);
      await waitMs(30);
      assert.deepEqual([u.socket.destroyed, closeInfo?.code, mockPg.getStats().activeConnections], [true, WS_CLOSE_CODE.GOING_AWAY, 0]);
      assert.equal((await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json().active_db_bridge_sockets, 0);
    } finally {
      await app.close();
      await mockPg.close();
    }
  });
});

describe('105C. Non-Loopback PostgreSQL TLS Guard & Comprehensive Secret Redaction', () => {
  it('enforces TLS require on non-loopback PostgreSQL hosts while honoring sslmode=disable, explicit SSL, and loopback exemption', async () => {
    assert.deepEqual([
      resolveSqlSslOption('postgres://u:p@db.internal.example:5432/pae'),
      resolveSqlSslOption('postgres://u:p@10.0.0.5:5432/pae'),
      resolveSqlSslOption('postgres://u:p@[2001:db8::1]:5432/pae'),
      resolveSqlSslOption('postgres://u:p@127.0.0.1:5432,db.internal.example:5432/pae'),
      resolveSqlSslOption('postgres://u:p@db.internal.example:5432/pae?sslmode=disable'),
      resolveSqlSslOption('postgres://u:p@db.internal.example:5432/pae?SSLMODE=DISABLE'),
      resolveSqlSslOption('postgres://u:p@db.internal.example:5432/pae?ssl=false'),
      resolveSqlSslOption('postgres://u:p@db.internal.example:5432/pae', { ssl: false }),
      resolveSqlSslOption('postgres://u:p@db.internal.example:5432/pae', { ssl: 'verify-full' }),
      resolveSqlSslOption('postgres://u:p@127.0.0.1:5432/pae'),
      resolveSqlSslOption('postgres://u:p@127.10.20.30:5432/pae'),
      resolveSqlSslOption('postgres://u:p@localhost:5432/pae'),
      resolveSqlSslOption('postgres://u:p@[::1]:5432/pae'),
      resolveSqlSslOption('postgres://u:p@[::ffff:127.0.0.1]:5432/pae')
    ], [
      'require', 'require', 'require', 'require',
      false, false, false, false, 'verify-full',
      undefined, undefined, undefined, undefined, undefined
    ]);

    const clients = [
      createSqlClient('postgres://u:p@db.internal.example:5432/pae', { max: 1 }),
      createSqlClient('postgres://u:p@10.0.0.5:5432/pae', { max: 1 }),
      createSqlClient('postgres://u:p@db.internal.example:5432/pae?sslmode=disable', { max: 1 }),
      createSqlClient('postgres://u:p@db.internal.example:5432/pae?sslmode=verify-full', { max: 1 }),
      createSqlClient('postgres://u:p@db.internal.example:5432/pae', { max: 1, ssl: false }),
      createSqlClient('postgres://u:p@db.internal.example:5432/pae', { max: 1, ssl: { rejectUnauthorized: true } }),
      createSqlClient('postgres://u:p@127.0.0.1:5432/pae', { max: 1 }),
      createSqlClient('postgres://u:p@localhost:5432/pae', { max: 1 }),
      createSqlClient('postgres://u:p@[::1]:5432/pae', { max: 1 })
    ];
    try {
      assert.deepEqual(
        clients.map((c) => c.options.ssl),
        ['require', 'require', false, 'verify-full', false, { rejectUnauthorized: true }, false, false, false]
      );
    } finally {
      await Promise.all(clients.map((c) => c.end({ timeout: 1 }).catch(() => {})));
    }
  });

  it('redacts all 12 secret classes identically across HTTP, CI, and bare-Node tunnel redactors with 0 third-party action deps', () => {
    const sampleSecrets = [
      'pg_pass_9911', 'ibk_short4', 'ibk_live_instabox9988', 'ib_raw_key_1',
      'api_key_hdr_2', 'api_secret_prev_3', 'cf_client_id_4', 'cf_client_sec_5',
      'edge_auth_hdr_6', 'arb_secret_7', 'cookie_enc_key_8', 'cookie_enc_prev_9',
      'shield_pin_10', 'hmac_secret_11', 'tunnel_svc_id_12', 'tunnel_svc_sec_13',
      'ghp_1234567890abcdef', 'github_pat_11AAbbCCddEEff', 'pint_sess_cookie_14',
      'ab12', 'shortTok'
    ];
    const dirty = [
      'postgres://admin:pg_pass_9911@db.internal.example:5432/pae',
      'ibk_short4 ibk_live_instabox9988 INSTABOX_API_KEY=ib_raw_key_1',
      'x-api-key: api_key_hdr_2 API_SECRET_KEY_PREV=api_secret_prev_3',
      'CF-Access-Client-Id: cf_client_id_4 CF-Access-Client-Secret: cf_client_sec_5',
      'X-PAE-Edge-Auth: edge_auth_hdr_6 PIN_ARBITRAGE_SECRET=arb_secret_7',
      'COOKIE_ENCRYPTION_KEY="cookie_enc_key_8" COOKIE_ENCRYPTION_KEY_PREV=cookie_enc_prev_9',
      'SHIELD_PIN=shield_pin_10 SESSION_HMAC_SECRET=hmac_secret_11',
      'TUNNEL_SERVICE_TOKEN_ID=tunnel_svc_id_12 TUNNEL_SERVICE_TOKEN_SECRET=tunnel_svc_sec_13',
      'ghp_1234567890abcdef github_pat_11AAbbCCddEEff',
      '_pinterest_sess="pint_sess_cookie_14"',
      'Authorization: Bearer ab12 Bearer shortTok'
    ].join(' | ');

    const prose = 'Missing authentication credentials (Bearer token or x-api-key header required).';
    for (const [label, fn] of [
      ['redactCredentialSecrets', redactCredentialSecrets],
      ['redactSecrets', redactSecrets],
      ['redactTunnelSecrets', redactTunnelSecrets]
    ]) {
      const clean = fn(dirty);
      for (const secret of sampleSecrets) {
        assert.equal(clean.includes(secret), false, `${label} leaked "${secret}"`);
      }
      for (const marker of ['[REDACTED_DATABASE_URL]', '[REDACTED_INSTABOX_KEY]', '[REDACTED_GH_TOKEN]', '[REDACTED_GH_PAT]', '[REDACTED_COOKIE]', 'Bearer [REDACTED_TOKEN]']) {
        assert.ok(clean.includes(marker), `${label} missing ${marker}`);
      }
      assert.equal(fn(clean), clean, `${label} must be idempotent`);
      assert.equal(fn(prose), prose, `${label} must preserve auth guidance prose`);
    }

    const ciScrubbed = redactText('Fail Bearer ab12 PIN_ARBITRAGE_SECRET=arb_secret_7 on myblog.com', { force: true });
    assert.equal(ciScrubbed.includes('ab12') || ciScrubbed.includes('arb_secret_7') || ciScrubbed.includes('myblog.com'), false);

    for (const entry of ['.github/actions/setup-db-bridge/main.mjs', '.github/actions/setup-db-bridge/post.mjs']) {
      const closure = inspectStaticImportClosure(entry, process.cwd());
      assert.deepEqual([closure.ok, closure.bareThirdPartySpecifiers, closure.dynamicThirdPartySpecifiers], [true, [], []]);
    }
  });
});

describe('105D. Unified Global All-Workspace Post-Crawl Fanout Coalescing', () => {
  it('short-circuits sequential probes, dispatches <= 1 global run per due prong with Taxonomy scheduled_due, and coalesces 20s bursts & in-flight calls', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();

    // 1. Fatal PostgreSQL error propagation during active-workspace discovery is preserved
    const fatalErr = Object.assign(new Error('relation "workspaces" does not exist'), { code: '42P01' });
    await assert.rejects(
      () => executePostCrawlFanout({ sql: async () => { throw fatalErr; }, workspaceId: null, folderId: null, keywordId: null }),
      (e) => e === fatalErr
    );

    // 2. Sequential per-prong probing stops immediately at first due workspace & dispatches <= 1 global run per due prong
    let clockMs = 1_900_000_000_000;
    const probeOrder = { creators: [], domains: [], taxonomy: [] };
    const dispatches = [];
    const activeWsSql = createMockSql((q) => (/SELECT id FROM workspaces/i.test(q) ? [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] : []));
    const ghEnv = { GITHUB_TOKEN: 'ghp_1234567890abcdef' };

    const globalRes = await executePostCrawlFanout({
      sql: activeWsSql, env: ghEnv, workspaceId: null, folderId: null, keywordId: null,
      source: 'keyword_fleet', nowFn: () => clockMs, coalesceWindowMs: FANOUT_COALESCE_WINDOW_MS,
      dispatchWorkflowFn: async (_env, opts) => { dispatches.push(opts); return { ok: true, status: 204 }; },
      probes: {
        creators: async (_sql, { workspaceId }) => {
          probeOrder.creators.push(workspaceId);
          return workspaceId === 2 ? { due: 4, has_due: true, reason: 'creators_due' } : { due: 0, has_due: false, reason: 'fresh' };
        },
        domains: async (_sql, { workspaceId }) => { probeOrder.domains.push(workspaceId); return { due: 0, has_due: false, reason: 'fresh' }; },
        taxonomy: async (_sql, { workspaceId }) => {
          probeOrder.taxonomy.push(workspaceId);
          return workspaceId === 1 ? { due: 2, has_due: true, reason: 'tracked_keywords_due' } : { due: 0, has_due: false, reason: 'fresh' };
        }
      }
    });

    assert.deepEqual([globalRes.workspace_id, globalRes.workspace_ids, dispatches.length], [null, [1, 2, 3, 4], 2]);
    assert.deepEqual([probeOrder.creators, probeOrder.domains, probeOrder.taxonomy], [[1, 2], [1, 2, 3, 4], [1]]);
    const byWf = Object.fromEntries(dispatches.map((d) => [d.workflowFile, d.inputs]));
    assert.deepEqual(byWf['creator-profile-metrics.yml'], { mode: 'due_only', workspace_id: 'all', trigger_source: 'fanout' });
    assert.deepEqual(byWf['taxonomy-harvester.yml'], { mode: 'scheduled_due', workspace_id: 'all', trigger_source: 'fanout' });
    assert.equal(validateWorkflowChoiceInputs('creator-profile-metrics.yml', byWf['creator-profile-metrics.yml']).ok, true);
    assert.equal(validateWorkflowChoiceInputs('taxonomy-harvester.yml', byWf['taxonomy-harvester.yml']).ok, true);
    assert.deepEqual([globalRes.dispatched.creators.dispatched, globalRes.dispatched.domains.dispatched, globalRes.dispatched.taxonomy.dispatched], [true, false, true]);

    // 3. Single-workspace burst arriving within 20s window is coalesced for globally stamped prongs
    clockMs += 5_000;
    let blockedProbes = 0;
    const burstRes = await executePostCrawlFanout({
      sql: activeWsSql, env: ghEnv, workspaceId: 3, folderId: 19, source: 'keyword_fleet', nowFn: () => clockMs,
      dispatchWorkflowFn: async (_env, opts) => { dispatches.push(opts); return { ok: true, status: 204 }; },
      probes: {
        creators: async () => { blockedProbes += 1; return { due: 1 }; },
        domains: async () => ({ due: 1, has_due: true, reason: 'domains_due' }),
        taxonomy: async () => { blockedProbes += 1; return { due: 1 }; }
      }
    });
    assert.equal(blockedProbes, 0);
    assert.deepEqual(
      [burstRes.dispatched.creators.coalesced, burstRes.dispatched.creators.retry_after_ms, burstRes.dispatched.taxonomy.coalesced, burstRes.dispatched.domains.dispatched],
      [true, 15_000, true, true]
    );
    assert.deepEqual(dispatches.at(-1).inputs, { mode: 'full', workspace_id: '3', folder_id: '19', trigger_source: 'fanout' });

    // 4. After 20s window expires, single-workspace dispatch uses Taxonomy `workspace_sync` mode
    clockMs += 16_000;
    const singleAfter = await executePostCrawlFanout({
      sql: activeWsSql, env: ghEnv, workspaceId: 3, source: 'keyword_fleet', nowFn: () => clockMs,
      dispatchWorkflowFn: async (_env, opts) => { dispatches.push(opts); return { ok: true, status: 204 }; },
      probes: { creators: async () => ({ due: 0 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 2, has_due: true }) }
    });
    assert.equal(singleAfter.dispatched.taxonomy.dispatched, true);
    assert.deepEqual(dispatches.at(-1).inputs, { mode: 'workspace_sync', workspace_id: '3', trigger_source: 'fanout' });

    // 5. In-flight global dispatch coalesces concurrent single-workspace & folder bursts without duplicate runs
    _resetFanoutBurstWindowForTest();
    const inFlightGate = mkDeferred();
    const inFlightDispatches = [];
    const concurrentGlobal = executePostCrawlFanout({
      sql: activeWsSql, env: ghEnv, workspaceId: null, source: 'keyword_fleet', nowFn: () => clockMs,
      dispatchWorkflowFn: async (_env, opts) => { inFlightDispatches.push(opts); await inFlightGate.promise; return { ok: true, status: 204 }; },
      probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 1 }), taxonomy: async () => ({ due: 1 }) }
    });

    await waitMs(10);
    assert.equal(inFlightDispatches.length, 3);
    const forbidProbe = { creators: async () => { throw new Error('must coalesce'); }, domains: async () => { throw new Error('must coalesce'); }, taxonomy: async () => { throw new Error('must coalesce'); } };
    const wsFollower1 = executePostCrawlFanout({ sql: activeWsSql, env: ghEnv, workspaceId: 2, source: 'keyword_fleet', nowFn: () => clockMs, dispatchWorkflowFn: async (_e, o) => { inFlightDispatches.push(o); return { ok: true, status: 204 }; }, probes: forbidProbe });
    const wsFollower2 = executePostCrawlFanout({ sql: activeWsSql, env: ghEnv, workspaceId: 4, folderId: 8, source: 'keyword_fleet', nowFn: () => clockMs, dispatchWorkflowFn: async (_e, o) => { inFlightDispatches.push(o); return { ok: true, status: 204 }; }, probes: forbidProbe });

    inFlightGate.resolve();
    const [gOut, f1Out, f2Out] = await Promise.all([concurrentGlobal, wsFollower1, wsFollower2]);
    assert.equal(inFlightDispatches.length, 3);
    assert.deepEqual([gOut.dispatched.creators.dispatched, gOut.dispatched.domains.dispatched, gOut.dispatched.taxonomy.dispatched], [true, true, true]);
    assert.deepEqual([f1Out.dispatched.creators.coalesced, f1Out.dispatched.domains.coalesced, f1Out.dispatched.taxonomy.coalesced], [true, true, true]);
    assert.deepEqual([f2Out.dispatched.creators.coalesced, f2Out.dispatched.domains.coalesced, f2Out.dispatched.taxonomy.coalesced], [true, true, true]);

    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });
});
