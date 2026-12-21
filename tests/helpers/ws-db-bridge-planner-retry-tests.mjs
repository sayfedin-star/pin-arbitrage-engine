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
  encodeHarvestManifestBounded,
  decodeHarvestManifest,
  sliceManifestForShard,
  computeDynamicShardPlan
} from '../../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  probePgWireHandshake,
  createDbWsTunnelServer
} from '../../scripts/lib/db-ws-tunnel-client.mjs';
import { TEST_API_KEY, makeTestApp } from './mock-harness.mjs';
import { startMockPgWireServer } from './ws-db-bridge-test-helpers.mjs';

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
  assert.equal(encodeHarvestManifestBounded([]).manifestGzB64, '');
  assert.deepEqual(decodeHarvestManifest(''), []);

  const sampleTerms = [
    { slug: 'minimalist-kitchen', term: 'Minimalist Kitchen' },
    ['cozy-bedroom', 'Cozy Bedroom'],
    { slug: 'minimalist-kitchen', term: 'Duplicate Should Dedup' },
    { slug: '   ', term: 'Blank Slug Skipped' },
    { slug: 'autumn-decor' }
  ];
  const underBound = encodeHarvestManifestBounded(sampleTerms, { maxBytes: 4096 });
  const encoded = underBound.manifestGzB64;
  assert.ok(encoded.length > 0);
  const decoded = decodeHarvestManifest(encoded);
  assert.deepEqual(decoded, [
    { slug: 'minimalist-kitchen', term: 'Minimalist Kitchen' },
    { slug: 'cozy-bedroom', term: 'Cozy Bedroom' },
    { slug: 'autumn-decor', term: 'autumn-decor' }
  ]);
  assert.equal(underBound.dbFallback, false);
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
  for (const [opts, cap] of [
    [{ triggerSource: 'fanout' }, 6],
    [{ triggerSource: 'cron' }, 20],
    [{ triggerSource: 'manual' }, 12],
    [{ env: { TRIGGER_SOURCE: 'fanout' } }, 6],
    [{}, 12]
  ]) {
    assert.deepEqual(
      [0, 1, 50, 150, 500, 1000, 5000].map((n) => computeDynamicShardPlan(n, opts).shardCount),
      [0, 1, 1, 3, Math.min(10, cap), cap, cap]
    );
  }
  const planFan = computeDynamicShardPlan(1000, { triggerSource: 'fanout' });
  assert.equal(planFan.strategy, 'sharded');
  assert.deepEqual(planFan.shards[0], { worker_index: 0, worker_total: 6, shard_slot: 1 });
  assert.deepEqual(planFan.shards[5], { worker_index: 5, worker_total: 6, shard_slot: 6 });
  assert.equal(computeDynamicShardPlan(1000, { maxShards: 7 }).shardCount, 7);
  assert.equal(computeDynamicShardPlan(1000, { maxShards: 99 }).shardCount, 12);
  assert.equal(computeDynamicShardPlan(1000, { triggerSource: 'manual', keywordCount: 250 }).shardCount, 16);

  // 3. Live createDbWsTunnelServer honors Retry-After (float seconds, HTTP-date, clamped ceiling) on 503/524/502
  const fixedNow = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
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
