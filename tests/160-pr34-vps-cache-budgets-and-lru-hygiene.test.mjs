/**
 * tests/160-pr34-vps-cache-budgets-and-lru-hygiene.test.mjs
 *
 * PR #34 Worker 4 Behavioral Regression Suite (P2-24 — 24/7 VPS Cache Byte Budgets & LRU Hygiene):
 *  1. Strict single-entry `maxBytes` cap in `TtlSingleflightCache` (unconditional `currentBytes <= maxBytes`,
 *     prior key deletion on oversized overwrite, zero collateral eviction, stale-epoch isolation, `getOrFetch` bypass)
 *  2. Finite `maxBytes > 0` across ALL 8 previously unbounded data caches + cooldown caches + registry telemetry & default guard
 *  3. `ANNOTATION_TAG_CACHE` true O(1) LRU eviction & `> 256`-char input length guard
 *  4. `WORD_LEMMA_CACHE` true O(1) LRU eviction & `> 128`-char input length guard
 *  5. `rollup-self-heal` bounded O(1) LRU cooldown map under high-cardinality workspace bursts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import {
  trendsCache,
  relatedInterestsCache,
  typeaheadCache,
  folderForceRefreshCooldown,
  pulseForceRefreshCooldown,
  registerWorkspaceCache,
  getWorkspaceCacheRegistryStats,
  invalidateWorkspaceCaches
} from '../src/lib/cache-registry.mjs';
import { closeSafeExternalFetch } from '../src/lib/net-guard.mjs';
import {
  fetchTrendsTermImages,
  clearTrendsTermImagesCache
} from '../src/core/pinterest/trends-client.mjs';
import '../src/core/pinterest/urls.mjs';
import '../src/http/security-and-response.mjs';
import '../src/modules/keywords/folders-crossover.mjs';
import '../src/modules/keywords/serp-dossier-queries.mjs';
import '../src/routes/watchlist-helpers.mjs';
import { getTrendsCacheEntry } from '../src/modules/keywords/trends-cache.mjs';
import {
  fetchPinterestInterestTaxonomyOutcome,
  clearInterestVolumeCachesForTest
} from '../src/modules/keywords/trends-interest.mjs';
import { fetchPinterestBatchVelocity } from '../src/modules/keywords/trends-service.mjs';
import {
  normalizeAnnotationTag,
  _resetAnnotationTagCacheForTest,
  _getAnnotationTagCacheStatsForTest
} from '../src/domain/pin-intelligence-titles.mjs';
import {
  normalizeWordLemma,
  _resetWordLemmaCacheForTest,
  _getWordLemmaCacheStatsForTest
} from '../src/domain/pin-intelligence-domain.mjs';
import {
  maybeAutoDispatchDomainEnrichment,
  resetRollupSelfHealCooldownForTest,
  _getRollupSelfHealCooldownStatsForTest
} from '../src/modules/domains/rollup-self-heal.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const MB = 1024 * 1024;

describe('160.1 TtlSingleflightCache Strict Single-Entry maxBytes Invariant', () => {
  it('rejects oversized single entries, deletes stale prior key on overwrite, preserves unrelated keys, and holds currentBytes <= maxBytes', async () => {
    const cache = new TtlSingleflightCache({ maxEntries: 2, maxBytes: 512, defaultTtlMs: 60_000 });

    const e1 = cache.set('k1', 'hello');
    const e2 = cache.set('k2', 'world');
    assert.ok(e1 && e2);
    assert.equal(cache.size, 2);
    assert.ok(cache.currentBytes > 0 && cache.currentBytes <= 512);
    assert.equal(cache.oversizedRejections, 0);

    // Oversized new key at maxEntries capacity must NOT evict existing valid keys
    const rejectedNew = cache.set('huge_new', 'x'.repeat(2048));
    assert.equal(rejectedNew, null);
    assert.equal(cache.has('huge_new'), false);
    assert.equal(cache.get('huge_new'), undefined);
    assert.equal(cache.size, 2, 'Oversized rejection must happen before maxEntries eviction');
    assert.equal(cache.get('k1'), 'hello');
    assert.equal(cache.get('k2'), 'world');
    assert.equal(cache.oversizedRejections, 1);
    assert.ok(cache.currentBytes <= 512);

    // Overwriting existing key k1 with an oversized payload deletes stale k1 and decrements currentBytes
    const bytesBeforeOverwrite = cache.currentBytes;
    const rejectedOverwrite = cache.set('k1', 'y'.repeat(2048));
    assert.equal(rejectedOverwrite, null);
    assert.equal(cache.has('k1'), false, 'Stale prior entry for k1 must be removed on oversized overwrite');
    assert.equal(cache.get('k1'), undefined);
    assert.equal(cache.get('k2'), 'world');
    assert.equal(cache.size, 1);
    assert.ok(cache.currentBytes < bytesBeforeOverwrite && cache.currentBytes <= 512);
    assert.equal(cache.oversizedRejections, 2);

    // Stale epoch write carrying an oversized payload must NOT clobber a newer valid entry
    const staleSnap = cache.captureEpochSnapshot('k2');
    cache.delete('k2');
    cache.set('k2', 'fresh_v2');
    const rejectedStale = cache.set('k2', 'z'.repeat(2048), { epochSnapshot: staleSnap });
    assert.equal(rejectedStale, null);
    assert.equal(cache.get('k2'), 'fresh_v2', 'Stale epoch write must exit before deleting newer valid key');
    assert.equal(cache.oversizedRejections, 2);

    // getOrFetch returns oversized fresh value cleanly without caching or exceeding maxBytes
    const bigPayload = 'b'.repeat(2048);
    let fetchCount = 0;
    const fetched1 = await cache.getOrFetch('big_key', async () => {
      fetchCount += 1;
      return bigPayload;
    });
    assert.equal(fetched1, bigPayload);
    assert.equal(cache.has('big_key'), false);
    assert.equal(cache.oversizedRejections, 3);
    assert.ok(cache.currentBytes <= 512);
    const fetched2 = await cache.getOrFetch('big_key', async () => {
      fetchCount += 1;
      return bigPayload;
    });
    assert.equal(fetched2, bigPayload);
    assert.equal(fetchCount, 2, 'Oversized result must bypass cache cleanly');

    // Stress: repeated legal entries maintain currentBytes <= maxBytes unconditionally
    const lru = new TtlSingleflightCache({ maxEntries: 50, maxBytes: 400, defaultTtlMs: 60_000 });
    for (let i = 0; i < 40; i += 1) {
      const stored = lru.set(`item_${i}`, `val_${'a'.repeat(40)}_${i}`);
      assert.ok(stored !== null, `Entry ${i} fits under 400 B budget`);
      assert.ok(lru.currentBytes <= 400, `currentBytes (${lru.currentBytes}) must never exceed maxBytes (400)`);
      assert.ok(lru.size >= 1);
    }
    assert.equal(lru.get('item_39'), `val_${'a'.repeat(40)}_39`);
    assert.equal(lru.get('item_0'), undefined, 'Oldest entries must be evicted under byte pressure');
  });
});

describe('160.2 Finite maxBytes Across All Registered Data Caches & Registry Telemetry', () => {
  it('verifies all 8 previously unbounded caches + cooldown caches have finite maxBytes > 0 and <= 45 MiB combined', async () => {
    const eightDataCaches = [
      'trendsCache',
      'relatedInterestsCache',
      'typeaheadCache',
      'trendsTermImagesCache',
      'trendsDbMemoryCache',
      'interestTaxonomyMemoryCache',
      'interestNegativeCache',
      'trendsVelocityCache'
    ];
    const twoCooldownCaches = [
      'folderForceRefreshCooldown',
      'pulseForceRefreshCooldown'
    ];

    // Touch private & exported caches behaviorally so every cache is exercised cleanly
    clearTrendsTermImagesCache();
    clearInterestVolumeCachesForTest();
    invalidateWorkspaceCaches(null);

    try {
      assert.equal(typeof fetchPinterestBatchVelocity, 'function');
      const imgs = await fetchTrendsTermImages('cozy lamp', 'US', {
        fetchImpl: async () => new Response(JSON.stringify({ 'cozy lamp': ['https://i.pinimg.com/236x/aa/bb/cc/1111.jpg'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      });
      assert.equal(imgs.length, 1);

      const mockTrendsSql = createMockSql(() => [{
        payload: { success: true, term: 'cozy lamp' },
        updated_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString()
      }]);
      const dbHit = await getTrendsCacheEntry(mockTrendsSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'cozy lamp' });
      assert.equal(dbHit.hit, true);

      const mappedOutcome = await fetchPinterestInterestTaxonomyOutcome('minimalist desk', {
        fetchImpl: async () => new Response(JSON.stringify({
          resource_response: {
            status: 'success',
            data: { id: '912345678901', name: 'Minimalist Desk', key: 'minimalist desk', internal_search_count: 42000 }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      });
      assert.equal(mappedOutcome.outcome, 'mapped');

      const unmappedOutcome = await fetchPinterestInterestTaxonomyOutcome('zxqv non existent topic', {
        fetchImpl: async () => new Response(JSON.stringify({ resource_response: { http_status: 404 } }), {
          status: 404,
          headers: { 'content-type': 'application/json' }
        })
      });
      assert.equal(unmappedOutcome.outcome, 'unmapped');

      trendsCache.set('cozy_US', { success: true, term: 'cozy' });
      relatedInterestsCache.set('cozy_both', { success: true, term: 'cozy', all: [] });
      typeaheadCache.set('cozy:12', { success: true, suggestions: ['cozy room'] });
      folderForceRefreshCooldown.set('ws:1:folder:1', Date.now());
      pulseForceRefreshCooldown.set('ws:1:pulse:1:24h:0', Date.now());

      // Oversized payload on a live registered cache is rejected and reflected in registry stats
      const preReject = getWorkspaceCacheRegistryStats().caches.trendsCache.oversized_rejections;
      const hugeRejected = trendsCache.set('huge_trends_entry', 'x'.repeat(9 * MB));
      assert.equal(hugeRejected, null);
      assert.equal(trendsCache.has('huge_trends_entry'), false);

      const stats = getWorkspaceCacheRegistryStats();
      assert.equal(stats.caches.trendsCache.oversized_rejections, preReject + 1);

      let eightSumBytes = 0;
      for (const name of eightDataCaches) {
        const meta = stats.caches[name];
        assert.ok(meta, `Expected registered cache ${name} in registry stats`);
        assert.ok(
          Number.isFinite(meta.max_bytes) && meta.max_bytes > 0,
          `${name} must have finite max_bytes > 0 (got ${meta.max_bytes})`
        );
        assert.ok(meta.max_entries > 0, `${name} must have max_entries > 0`);
        assert.ok(meta.bytes <= meta.max_bytes, `${name} bytes (${meta.bytes}) must stay <= max_bytes (${meta.max_bytes})`);
        eightSumBytes += meta.max_bytes;
      }
      assert.ok(
        eightSumBytes <= 45 * MB,
        `Combined byte budget of the 8 newly capped data caches (${(eightSumBytes / MB).toFixed(1)} MiB) must stay <= 45 MiB`
      );

      for (const name of twoCooldownCaches) {
        const meta = stats.caches[name];
        assert.ok(meta && meta.max_bytes > 0 && meta.max_bytes <= 2 * MB, `${name} cooldown cache must be tightly byte-capped`);
      }

      // Global invariant: 0 registered caches anywhere have max_bytes === 0
      const unboundedCaches = Object.entries(stats.caches)
        .filter(([, meta]) => !Number.isFinite(meta.max_bytes) || meta.max_bytes <= 0)
        .map(([name]) => name);
      assert.deepEqual(unboundedCaches, [], `Found unbounded registered caches: ${unboundedCaches.join(', ')}`);

      const sumAllMax = Object.values(stats.caches).reduce((acc, m) => acc + m.max_bytes, 0);
      assert.equal(stats.total_max_bytes, sumAllMax);
      assert.ok(stats.total_max_bytes > 0 && stats.total_max_bytes <= 512 * MB);

      // registerWorkspaceCache applies a finite default maxBytes when omitted on a TtlSingleflightCache
      const defaultedCache = registerWorkspaceCache(
        'pr34DefaultGuardTestCache',
        new TtlSingleflightCache({ maxEntries: 10 }),
        { scope: 'trends', workspaceScoped: false }
      );
      assert.ok(defaultedCache.maxBytes > 0 && defaultedCache.maxBytes <= 16 * MB);

      // PR #32 net-guard closeSafeExternalFetch idempotency sanity check (read-only verification)
      await closeSafeExternalFetch();
      await closeSafeExternalFetch();
    } finally {
      clearTrendsTermImagesCache();
      clearInterestVolumeCachesForTest();
      invalidateWorkspaceCaches(null);
    }
  });
});

describe('160.3 ANNOTATION_TAG_CACHE True O(1) LRU & >256-Char Guard', () => {
  it('promotes hot keys on read, evicts coldest key at capacity, and skips caching >256-char inputs with identical output', () => {
    _resetAnnotationTagCacheForTest();
    try {
      const { maxEntries, maxInputLength } = _getAnnotationTagCacheStatsForTest();
      assert.equal(maxInputLength, 256);

      const t0 = performance.now();
      assert.equal(normalizeAnnotationTag('Hot Minimalist Lamp'), 'hot minimalist lamp');
      assert.equal(normalizeAnnotationTag('Cold Vintage Rug'), 'cold vintage rug');
      for (let i = 0; i < maxEntries - 2; i += 1) {
        normalizeAnnotationTag(`tag item ${i}`);
      }
      assert.equal(_getAnnotationTagCacheStatsForTest().size, maxEntries);

      // Refresh hot key to MRU tail
      assert.equal(normalizeAnnotationTag('Hot Minimalist Lamp'), 'hot minimalist lamp');
      // Insert 1 new entry -> must evict oldest unrefreshed key ('Cold Vintage Rug')
      assert.equal(normalizeAnnotationTag('Overflow Nordic Chair'), 'overflow nordic chair');
      const elapsedMs = performance.now() - t0;

      assert.equal(_getAnnotationTagCacheStatsForTest().size, maxEntries);
      assert.equal(_getAnnotationTagCacheStatsForTest('0:Hot Minimalist Lamp').hasKey, true, 'Refreshed hot key must remain cached');
      assert.equal(_getAnnotationTagCacheStatsForTest('0:Cold Vintage Rug').hasKey, false, 'Coldest key must be evicted by O(1) LRU');
      assert.equal(_getAnnotationTagCacheStatsForTest('0:Overflow Nordic Chair').hasKey, true, 'Newly inserted key must be cached');
      assert.ok(elapsedMs < 3000, `30k LRU exercise should stay fast (got ${elapsedMs.toFixed(1)}ms)`);

      // Input length boundary: 256 caches, 257+ skips caching while returning exact same output
      _resetAnnotationTagCacheForTest();
      const exact256 = `${' '.repeat(240)}minimalist decor`;
      const over257 = `${' '.repeat(241)}minimalist decor`;
      const overRejected = 'x'.repeat(300);
      const overLemmatized = `${' '.repeat(246)}strawberries`;
      assert.equal(exact256.length, 256);
      assert.equal(over257.length, 257);

      assert.equal(normalizeAnnotationTag(exact256), 'minimalist decor');
      assert.equal(_getAnnotationTagCacheStatsForTest(`0:${exact256}`).hasKey, true);
      assert.equal(_getAnnotationTagCacheStatsForTest().size, 1);

      assert.equal(normalizeAnnotationTag(over257), 'minimalist decor');
      assert.equal(_getAnnotationTagCacheStatsForTest(`0:${over257}`).hasKey, false, '>256-char valid input must not be pinned in cache');
      assert.equal(normalizeAnnotationTag(overRejected), '');
      assert.equal(_getAnnotationTagCacheStatsForTest(`0:${overRejected}`).hasKey, false, '>256-char rejected input must not be pinned in cache');
      assert.equal(normalizeAnnotationTag(overLemmatized, { lemmatize: true }), 'strawberry');
      assert.equal(_getAnnotationTagCacheStatsForTest(`1:${overLemmatized}`).hasKey, false, '>256-char lemmatized input must not be pinned in cache');
      assert.equal(_getAnnotationTagCacheStatsForTest().size, 1);
    } finally {
      _resetAnnotationTagCacheForTest();
    }
  });
});

describe('160.4 WORD_LEMMA_CACHE True O(1) LRU & >128-Char Guard', () => {
  it('promotes hot lemmas on read, evicts coldest key at capacity, and skips caching >128-char inputs with identical output', () => {
    _resetWordLemmaCacheForTest();
    try {
      const { maxEntries, maxInputLength } = _getWordLemmaCacheStatsForTest();
      assert.equal(maxInputLength, 128);

      assert.equal(normalizeWordLemma('strawberries'), 'strawberry');
      assert.equal(normalizeWordLemma('blueberries'), 'blueberry');
      for (let i = 0; i < maxEntries - 2; i += 1) {
        normalizeWordLemma(`word${i}s`);
      }
      assert.equal(_getWordLemmaCacheStatsForTest().size, maxEntries);

      // Refresh hot lemma before triggering eviction
      assert.equal(normalizeWordLemma('strawberries'), 'strawberry');
      assert.equal(normalizeWordLemma('cranberries'), 'cranberry');

      assert.equal(_getWordLemmaCacheStatsForTest().size, maxEntries);
      assert.equal(_getWordLemmaCacheStatsForTest('strawberries').hasKey, true, 'Hot lemma must survive LRU eviction');
      assert.equal(_getWordLemmaCacheStatsForTest('blueberries').hasKey, false, 'Coldest lemma must be evicted by O(1) LRU');
      assert.equal(_getWordLemmaCacheStatsForTest('cranberries').hasKey, true, 'New lemma must be cached');

      // Input length boundary: 128 caches, 129+ bypasses cache while returning identical lemma
      _resetWordLemmaCacheForTest();
      const exact128 = `${' '.repeat(116)}strawberries`;
      const over129 = `${' '.repeat(117)}strawberries`;
      const overPlural = `${'a'.repeat(130)}s`;
      assert.equal(exact128.length, 128);
      assert.equal(over129.length, 129);

      assert.equal(normalizeWordLemma(exact128), 'strawberry');
      assert.equal(_getWordLemmaCacheStatsForTest(exact128).hasKey, true);
      assert.equal(_getWordLemmaCacheStatsForTest().size, 1);

      assert.equal(normalizeWordLemma(over129), 'strawberry');
      assert.equal(_getWordLemmaCacheStatsForTest(over129).hasKey, false, '>128-char input must not enter WORD_LEMMA_CACHE');
      assert.equal(normalizeWordLemma(overPlural), 'a'.repeat(130));
      assert.equal(_getWordLemmaCacheStatsForTest(overPlural).hasKey, false);
      assert.equal(_getWordLemmaCacheStatsForTest().size, 1);
    } finally {
      _resetWordLemmaCacheForTest();
    }
  });
});

describe('160.5 rollup-self-heal.mjs Bounded O(1) LRU Cooldown Burst Cap', () => {
  it('caps burst cooldown tracking at <= maxEntries in O(1), keeps hot cooldown active, and preserves 60s expiry semantics', async () => {
    resetRollupSelfHealCooldownForTest();
    try {
      const { maxEntries } = _getRollupSelfHealCooldownStatsForTest();
      assert.ok(maxEntries >= 256 && maxEntries <= 1000, `Expected sensible cooldown cap, got ${maxEntries}`);

      const dueSql = createMockSql((q) => (q.includes('AS has_due') ? [{ has_due: true }] : []));
      const env = { NODE_ENV: 'test', GITHUB_TOKEN: 'ghp_pr34_cooldown_test', GITHUB_REPOSITORY: 'acme/pae' };
      const okDispatch = async () => ({ ok: true, status: 204 });

      const d1 = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env, nowMs: 10_000, dispatchFn: okDispatch });
      const d2 = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 2, env, nowMs: 10_000, dispatchFn: okDispatch });
      assert.deepEqual([d1.status, d2.status], ['dispatched', 'dispatched']);

      for (let wid = 3; wid <= maxEntries; wid += 1) {
        const res = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: wid, env, nowMs: 10_500, dispatchFn: okDispatch });
        assert.equal(res.status, 'dispatched');
      }
      assert.equal(_getRollupSelfHealCooldownStatsForTest().size, maxEntries);

      // Hot workspace 1 hits cooldown -> refreshes its LRU position
      const hotCool = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env, nowMs: 20_000, dispatchFn: okDispatch });
      assert.equal(hotCool.status, 'cooldown');
      assert.equal(hotCool.cooldown_active, true);

      // Burst 150 more unique workspaces within the same 60s window
      for (let wid = maxEntries + 1; wid <= maxEntries + 150; wid += 1) {
        const res = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: wid, env, nowMs: 25_000, dispatchFn: okDispatch });
        assert.equal(res.status, 'dispatched');
        assert.ok(_getRollupSelfHealCooldownStatsForTest().size <= maxEntries);
      }

      assert.equal(_getRollupSelfHealCooldownStatsForTest().size, maxEntries, 'Burst map must remain strictly capped at maxEntries');
      assert.equal(_getRollupSelfHealCooldownStatsForTest(1).hasWorkspace, true, 'Hot refreshed workspace 1 must survive LRU burst');
      assert.equal(_getRollupSelfHealCooldownStatsForTest(2).hasWorkspace, false, 'Cold workspace 2 must be evicted under burst');

      // Workspace 1 still respects cooldown at 30s, then dispatches cleanly after 60s expiry
      const hotStillCool = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env, nowMs: 30_000, dispatchFn: okDispatch });
      assert.equal(hotStillCool.status, 'cooldown');
      const hotExpired = await maybeAutoDispatchDomainEnrichment(dueSql, { workspaceId: 1, env, nowMs: 75_000, dispatchFn: okDispatch });
      assert.equal(hotExpired.status, 'dispatched');

      // Lazy expiry cleanup on read when credentials are absent
      const expiredNoAuth = await maybeAutoDispatchDomainEnrichment(dueSql, {
        workspaceId: 1, env: { NODE_ENV: 'test' }, nowMs: 140_000, dispatchFn: okDispatch
      });
      assert.equal(expiredNoAuth.status, 'skipped_test_isolated');
      assert.equal(_getRollupSelfHealCooldownStatsForTest(1).hasWorkspace, false, 'Expired entry must be lazily deleted on read');
    } finally {
      resetRollupSelfHealCooldownForTest();
    }
  });
});
