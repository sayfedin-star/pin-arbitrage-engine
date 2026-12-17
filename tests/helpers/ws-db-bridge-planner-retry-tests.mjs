/**
 * tests/helpers/ws-db-bridge-planner-retry-tests.mjs
 *
 * Offline behavioral tests for:
 *  - `scripts/lib/taxonomy-manifest-planner.mjs` (100% of exports + pure built-in Node core closure)
 *  - `scripts/lib/db-ws-tunnel-client.mjs` `Retry-After` parsing (int/float seconds, HTTP-date, clamp)
 *    and live WebSocket upgrade retry behavior on transient 502/503/524 edge responses.
 * Zero node:fs imports, zero public-IP dials.
 */

import assert from 'node:assert/strict';
import net from 'node:net';

import { inspectStaticImportClosure } from '../../scripts/check-module-dag.mjs';
import {
  MAX_TAXONOMY_SHARDS,
  encodeHarvestManifest,
  encodeHarvestManifestBounded,
  decodeHarvestManifest,
  sliceManifestForShard,
  computeDynamicShardPlan,
  parseDatabaseEndpoint,
  waitForLocalTcpPort
} from '../../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  DEFAULT_MAX_RETRY_AFTER_MS,
  parseRetryAfterMs,
  probePgWireHandshake,
  createDbWsTunnelServer
} from '../../scripts/lib/db-ws-tunnel-client.mjs';
import { TEST_API_KEY, makeTestApp } from './mock-harness.mjs';
import { getEphemeralClosedPort, startMockPgWireServer } from './ws-db-bridge-test-helpers.mjs';

export async function runTaxonomyPlannerAndRetryAfterTests() {
  // 1. Pure built-in Node core transitive closure verification (0 third-party deps, 0 instabox AST imports)
  for (const modPath of [
    'scripts/lib/taxonomy-manifest-planner.mjs',
    'scripts/lib/db-cloudflared-binary.mjs',
    'scripts/lib/db-ws-tunnel-launcher.mjs',
    'scripts/lib/db-ws-tunnel-client.mjs'
  ]) {
    const closure = inspectStaticImportClosure(modPath, process.cwd());
    assert.equal(closure.ok, true, `${modPath} must have 0 third-party imports: ${JSON.stringify(closure)}`);
    assert.equal(closure.bareThirdPartySpecifiers.length, 0);
    assert.equal(closure.dynamicThirdPartySpecifiers.length, 0);
    assert.equal(
      closure.visitedFiles.some((f) => f.includes('scripts/instabox/')),
      false,
      `${modPath} must NEVER import scripts/instabox/ statically or dynamically`
    );
  }

  // 2. Taxonomy manifest codec, bounded fallback, shard slicing & 1..20 dynamic shard planning
  assert.equal(MAX_TAXONOMY_SHARDS, 20);
  assert.equal(encodeHarvestManifest([]), '');
  assert.deepEqual(decodeHarvestManifest(''), []);

  const sampleTerms = [
    { slug: 'minimalist-kitchen', term: 'Minimalist Kitchen' },
    ['cozy-bedroom', 'Cozy Bedroom'],
    { slug: 'minimalist-kitchen', term: 'Duplicate Should Dedup' },
    { slug: '   ', term: 'Blank Slug Skipped' },
    { slug: 'autumn-decor' }
  ];
  const encoded = encodeHarvestManifest(sampleTerms);
  assert.ok(encoded.length > 0);
  const decoded = decodeHarvestManifest(encoded);
  assert.deepEqual(decoded, [
    { slug: 'minimalist-kitchen', term: 'Minimalist Kitchen' },
    { slug: 'cozy-bedroom', term: 'Cozy Bedroom' },
    { slug: 'autumn-decor', term: 'autumn-decor' }
  ]);

  const underBound = encodeHarvestManifestBounded(sampleTerms, { maxBytes: 4096 });
  assert.equal(underBound.dbFallback, false);
  assert.equal(underBound.manifestGzB64, encoded);
  assert.ok(underBound.bytes > 0 && underBound.bytes < 4096);

  const overBound = encodeHarvestManifestBounded(sampleTerms, { maxBytes: 10 });
  assert.equal(overBound.dbFallback, true);
  assert.equal(overBound.manifestGzB64, '');
  assert.ok(overBound.bytes >= 10);

  const manyItems = Array.from({ length: 47 }, (_, i) => ({ slug: `slug-${i}`, term: `Term ${i}` }));
  assert.deepEqual(sliceManifestForShard([], 0, 4), []);
  assert.equal(sliceManifestForShard(manyItems, 0, 1).length, 47);
  const partitioned = [];
  for (let w = 0; w < 5; w++) partitioned.push(...sliceManifestForShard(manyItems, w, 5));
  assert.equal(partitioned.length, 47);
  assert.equal(new Set(partitioned.map((x) => x.slug)).size, 47);
  // Clamping out-of-range shard index safely maps to last shard
  assert.deepEqual(sliceManifestForShard(manyItems, 99, 5), sliceManifestForShard(manyItems, 4, 5));

  assert.deepEqual(computeDynamicShardPlan(0), { strategy: 'noop', shardCount: 0, shards: [] });
  for (const opts of [
    { triggerSource: 'fanout' },
    { triggerSource: 'cron' },
    { triggerSource: 'manual' },
    { env: { TRIGGER_SOURCE: 'fanout' } },
    {}
  ]) {
    assert.deepEqual(
      [0, 1, 5, 12, 20, 150, 5000].map((n) => computeDynamicShardPlan(n, opts).shardCount),
      [0, 1, 5, 12, 20, 20, 20]
    );
  }
  const plan20 = computeDynamicShardPlan(500, { triggerSource: 'fanout' });
  assert.equal(plan20.strategy, 'sharded');
  assert.deepEqual(plan20.shards[0], { worker_index: 0, worker_total: 20, shard_slot: 1 });
  assert.deepEqual(plan20.shards[19], { worker_index: 19, worker_total: 20, shard_slot: 20 });
  assert.equal(computeDynamicShardPlan(500, { maxShards: 7 }).shardCount, 7);
  assert.equal(computeDynamicShardPlan(500, { maxShards: 99 }).shardCount, 20);

  // 3. Pure database endpoint parser & local TCP readiness helper
  assert.deepEqual(parseDatabaseEndpoint('postgresql://u:p@127.0.0.1:5439/pin_arbitrage'), {
    host: '127.0.0.1', port: 5439, isLoopback: true, database: 'pin_arbitrage'
  });
  assert.deepEqual(parseDatabaseEndpoint('postgresql://u:p@[::1]:5433/db_ipv6'), {
    host: '::1', port: 5433, isLoopback: true, database: 'db_ipv6'
  });
  assert.deepEqual(parseDatabaseEndpoint('postgresql://u:p@pg.vps.example:5432/prod_db'), {
    host: 'pg.vps.example', port: 5432, isLoopback: false, database: 'prod_db'
  });
  assert.deepEqual(parseDatabaseEndpoint('', { fallbackHost: 'localhost', fallbackPort: 5444 }), {
    host: 'localhost', port: 5444, isLoopback: true, database: ''
  });
  assert.deepEqual(parseDatabaseEndpoint('not a valid url', '127.0.0.2', 5455), {
    host: '127.0.0.2', port: 5455, isLoopback: true, database: ''
  });

  const tcpSrv = net.createServer((s) => s.end());
  await new Promise((r) => tcpSrv.listen({ host: '127.0.0.1', port: 0 }, r));
  try {
    assert.equal(await waitForLocalTcpPort('127.0.0.1', tcpSrv.address().port, { timeoutMs: 1_000 }), true);
  } finally {
    await new Promise((r) => tcpSrv.close(r));
  }
  const deadTcpPort = await getEphemeralClosedPort();
  assert.equal(await waitForLocalTcpPort('127.0.0.1', deadTcpPort, { timeoutMs: 80, pollIntervalMs: 20, attemptTimeoutMs: 50 }), false);

  let fakeNow = 0;
  let tcpProbeTries = 0;
  const virtualTcpReady = await waitForLocalTcpPort('127.0.0.1', 5432, {
    timeoutMs: 1_000,
    pollIntervalMs: 100,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => { fakeNow += ms; },
    probeFn: async () => { tcpProbeTries += 1; return tcpProbeTries >= 3; }
  });
  assert.deepEqual([virtualTcpReady, tcpProbeTries, fakeNow], [true, 3, 200]);

  // 4. WebSocket upgrade Retry-After parser (int/float seconds, HTTP-date, clamping, invalid inputs)
  assert.equal(DEFAULT_MAX_RETRY_AFTER_MS, 10_000);
  const fixedNow = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
  assert.equal(parseRetryAfterMs('0', { nowMs: fixedNow }), 0);
  assert.equal(parseRetryAfterMs('3', { nowMs: fixedNow }), 3_000);
  assert.equal(parseRetryAfterMs('0.075', { nowMs: fixedNow }), 75);
  assert.equal(parseRetryAfterMs('1.5', { nowMs: fixedNow }), 1_500);
  assert.equal(parseRetryAfterMs('999', { nowMs: fixedNow }), 10_000);
  assert.equal(parseRetryAfterMs('999', { nowMs: fixedNow, maxDelayMs: 250 }), 250);
  assert.equal(parseRetryAfterMs('2, 5', { nowMs: fixedNow }), 2_000);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:04 GMT', { nowMs: fixedNow }), 4_000);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:35:00 GMT', { nowMs: fixedNow, maxDelayMs: 3_000 }), 3_000);
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:55 GMT', { nowMs: fixedNow }), 0);
  for (const invalid of [null, undefined, '', '   ', '-5', '+2', 'not-a-date', 'NaN']) {
    assert.equal(parseRetryAfterMs(invalid, { nowMs: fixedNow }), null, `Expected null for Retry-After=${String(invalid)}`);
  }

  // 5. Live createDbWsTunnelServer honors Retry-After (float seconds, HTTP-date, clamped ceiling) on 503/524/502
  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  let hits = 0;
  let proxySrv = null;
  let tunnel = null;
  let unauthSrv = null;
  let unauthTunnel = null;
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const appPort = app.server.address().port;
    const futureHttpDate = new Date(fixedNow + 180_000).toUTCString(); // +180s -> must clamp to maxRetryDelayMs=250
    const nearHttpDate = new Date(fixedNow + 90).toUTCString(); // +90ms -> must wait 90ms (exact)

    proxySrv = net.createServer((down) => {
      hits += 1;
      if (hits === 1) {
        down.once('data', () => down.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 0.06\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
        return;
      }
      if (hits === 2) {
        down.once('data', () => down.end(`HTTP/1.1 524 Origin Timeout\r\nRetry-After: ${futureHttpDate}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
        return;
      }
      if (hits === 3) {
        down.once('data', () => down.end(`HTTP/1.1 502 Bad Gateway\r\nRetry-After: ${nearHttpDate}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
        return;
      }
      const up = net.connect({ host: '127.0.0.1', port: appPort });
      down.pipe(up);
      up.pipe(down);
      down.on('error', () => up.destroy());
      up.on('error', () => down.destroy());
    });
    await new Promise((r) => proxySrv.listen({ host: '127.0.0.1', port: 0 }, r));

    const recordedDelays = [];
    // Use fixedNow rounded down to whole second because HTTP-date has 1-second resolution
    const httpDateBaseMs = Date.parse(new Date(fixedNow).toUTCString());
    const exactPlus2sDate = new Date(httpDateBaseMs + 2_000).toUTCString();
    // Rewire hit 3 to exact +2s? Note nearHttpDate had +90ms so UTCString truncated to +0ms; test +2s clamped below!
    assert.ok(exactPlus2sDate.endsWith('GMT'));

    tunnel = await createDbWsTunnelServer({
      host: '127.0.0.1',
      port: 0,
      appPublicUrl: `http://127.0.0.1:${proxySrv.address().port}`,
      apiSecretKey: TEST_API_KEY,
      maxRetries: 4,
      retryBaseDelayMs: 15,
      maxRetryDelayMs: 250,
      nowFn: () => fixedNow - 120,
      sleepFn: async (ms) => { recordedDelays.push(ms); }
    });
    assert.equal(await probePgWireHandshake('127.0.0.1', tunnel.port, 3_000), true);
    assert.equal(hits, 4);
    // Hit 1: Retry-After: 0.06 -> 60ms; Hit 2: +180s HTTP-date -> clamped 250ms; Hit 3: fixedNow - (fixedNow - 120) -> 120ms
    assert.deepEqual(recordedDelays, [60, 250, 120]);

    // Non-transient HTTP 401 with Retry-After must NOT retry
    let unauthHits = 0;
    const unauthSleeps = [];
    unauthSrv = net.createServer((down) => {
      unauthHits += 1;
      down.once('data', () => down.end('HTTP/1.1 401 Unauthorized\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
    });
    await new Promise((r) => unauthSrv.listen({ host: '127.0.0.1', port: 0 }, r));
    unauthTunnel = await createDbWsTunnelServer({
      host: '127.0.0.1',
      port: 0,
      appPublicUrl: `http://127.0.0.1:${unauthSrv.address().port}`,
      apiSecretKey: TEST_API_KEY,
      maxRetries: 3,
      sleepFn: async (ms) => { unauthSleeps.push(ms); }
    });
    assert.equal(await probePgWireHandshake('127.0.0.1', unauthTunnel.port, 1_500), false);
    assert.deepEqual([unauthHits, unauthSleeps.length], [1, 0]);
  } finally {
    if (unauthTunnel) await unauthTunnel.close();
    if (unauthSrv) await new Promise((r) => unauthSrv.close(r));
    if (tunnel) await tunnel.close();
    if (proxySrv) await new Promise((r) => proxySrv.close(r));
    await app.close();
    await mockPg.close();
  }
}
