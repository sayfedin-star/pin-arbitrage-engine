/**
 * tests/117-v6-wave3-track-d-cache-epochs.test.mjs
 *
 * Wave 3 Track D Offline Behavioral Suite (<= 490 NL, 0 node:fs):
 *  1. Two-Tier Cache Epochs (`R2-S3-P1-01`) in `src/lib/cache-epochs.mjs`:
 *     - `isDynamicEntityScope` classification (`folder_f_*`, `kw_k_*`, `pulse_f_<id>` vs `pulse_f_all` & static scopes)
 *     - Strict Tier 1 (`staticCounts`) vs Tier 2 (`dynamicCounts` bounded LRU <= 512) isolation under 10,000+ dynamic bumps
 *     - True LRU promotion on read hit & increment, monotonic floors on eviction & >500-workspace eviction isolation
 *  2. Dual-ID Narrowing & Batched Set-Backed Eviction in `src/lib/cache-invalidation.mjs` & `cache-registry.mjs`:
 *     - `{ folderId, pinId }`, `{ folderId, keywordId }`, `{ keywordId, pinId }`, and batched `{ folderIds, keywordIds, pinIds }`
 *       with BOTH explicit and omitted `scopes` (zero `*_ws` blast radius, strictly 1x `workspaceAnyBucket` bump)
 *     - Single-pass `O(|cacheKeys|)` `pinDossierCache` eviction + in-flight stale-write protection
 *  3. L3 Batched `workspace-invalidation.mjs` SSOT & Caller Parity (`251x -> 1x` P0-2):
 *     - `related-pin-tracker.mjs` (1 seed + 250 candidates = 251 pins -> 1x bump in Campaign & Watchlist modes)
 *     - `campaign-tracking-dismiss.mjs`, `promotions.mjs`, `related-pin-hydrator.mjs`,
 *       `annotations-recheck.mjs`, `post-crawl-fanout.mjs`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CANONICAL_CACHE_SCOPES, isDynamicEntityScope, bumpWorkspaceScopeEpoch,
  getWorkspaceScopeEpoch, _getCacheEpochTierStatsForTest, _resetCacheEpochsForTest
} from '../src/lib/cache-epochs.mjs';
import {
  crossoverCache, scopedTaxonomyCache, scopedTaxonomyPinsCache, discoverCountsCache,
  folderForceRefreshCooldown, folderDetailCache, foldersListCache, pulseMemoryCache,
  pulseForceRefreshCooldown, pinDossierCache, domainIntelligenceCache, creatorIntelligenceCache,
  searchAutocompleteCache, workspaceSettingsBootstrapCache, invalidateWorkspaceCaches
} from '../src/lib/cache-registry.mjs';
import { getCachedOrFetch, invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import {
  invalidateWorkspaceMutation, invalidatePinBatchMutation, flushWorkspaceFanoutCachesSync
} from '../src/modules/workspaces/workspace-invalidation.mjs';
import { trackRelatedPinCandidatesBatch } from '../src/modules/pins/related-pin-tracker.mjs';
import { hydrateRelatedPinCandidatesPidgets } from '../src/modules/pins/related-pin-hydrator.mjs';
import { recheckPinAnnotationsZeroCookie } from '../src/modules/pins/annotations-recheck.mjs';
import { bulkDismissCampaignTrackedPins } from '../src/modules/workspaces/campaign-tracking-dismiss.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const mkDeferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

async function resetAllCaches() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();
  _resetCacheEpochsForTest();
  _resetFanoutBurstWindowForTest();
}

describe('117.1 Wave 3 Track D — Two-Tier Cache Epochs (R2-S3-P1-01)', () => {
  it('classifies dynamic entity scopes strictly apart from static canonical, *_ws, and pulse_f_all scopes', () => {
    for (const dyn of ['folder_f_1', 'folder_f_9999', 'kw_k_42', 'pulse_f_7', 'FOLDER_F_12', 'KW_K_8', 'PULSE_F_3']) {
      assert.equal(isDynamicEntityScope(dyn), true, `Expected dynamic entity scope: ${dyn}`);
    }
    const statics = [
      ...CANONICAL_CACHE_SCOPES,
      'folders_ws', 'keywords_ws', 'pins_ws', 'pulse_ws', 'newborn_ws', 'taxonomy_ws', 'watchlist_ws',
      'pulse_f_all', 'folder_f_all', 'kw_k_all', 'PULSE_F_ALL', 'scope_0', 'crossovercache', '', null, undefined
    ];
    for (const st of statics) {
      assert.equal(isDynamicEntityScope(st), false, `Expected static scope: ${String(st)}`);
    }
  });

  it('prevents static workspace scope eviction and cache stampede across 10,000+ dynamic entity bumps (per-WS & global)', async () => {
    await resetAllCaches();
    domainIntelligenceCache.set('ws:1:domain:alpha.com', { ok: 'dom' });
    creatorIntelligenceCache.set('ws:1:creator:chef', { ok: 'cr' });
    foldersListCache.set('ws:1:list:default', [{ id: 1 }]);
    workspaceSettingsBootstrapCache.set('ws:1:settings', { mode: 'fleet' });
    searchAutocompleteCache.set('ws:1:search:oak', { items: [1] });
    pinDossierCache.set('ws:1:pin:555000000001', { pin: 1 });
    pulseMemoryCache.set('ws:1:pulse:all:24h:0', { all: true });
    discoverCountsCache.set('ws:1:discover-counts:0:sql:1', { golden: 9 });

    // Seed static scopes in WS1 and global bucket first
    const staticScopesToCheck = [
      'folders', 'folders_ws', 'keywords', 'keywords_ws', 'pins', 'pins_ws',
      'pulse', 'pulse_ws', 'pulse_f_all', 'newborn', 'newborn_ws', 'taxonomy', 'taxonomy_ws',
      'domains', 'creators', 'watchlist', 'search', 'workspace_settings'
    ];
    const preStaticEpochs = Object.fromEntries(staticScopesToCheck.map((s) => [s, getWorkspaceScopeEpoch(1, s)]));

    // Churn 10,500 distinct dynamic entity scopes in WS1 + 1,500 in global bucket
    for (let i = 1; i <= 3500; i += 1) {
      bumpWorkspaceScopeEpoch(1, [`folder_f_${i}`, `kw_k_${i}`, `pulse_f_${i}`]);
    }
    for (let i = 1; i <= 1500; i += 1) {
      bumpWorkspaceScopeEpoch(null, [`folder_f_${i}`]);
    }

    const ws1Stats = _getCacheEpochTierStatsForTest(1);
    const globalStats = _getCacheEpochTierStatsForTest(null);
    assert.equal(ws1Stats.staticEvictedFloor, 0, 'WS1 Tier 1 staticEvictedFloor must remain strictly 0');
    assert.equal(globalStats.staticEvictedFloor, 0, 'Global Tier 1 staticEvictedFloor must remain strictly 0');
    assert.ok(ws1Stats.dynamicCount <= ws1Stats.maxDynamicScopes, `WS1 dynamicCount (${ws1Stats.dynamicCount}) must stay <= ${ws1Stats.maxDynamicScopes}`);
    assert.ok(globalStats.dynamicCount <= globalStats.maxDynamicScopes, `Global dynamicCount (${globalStats.dynamicCount}) must stay <= ${globalStats.maxDynamicScopes}`);
    assert.ok(ws1Stats.dynamicEvictedFloor >= 1 && globalStats.dynamicEvictedFloor >= 1);

    // Every static workspace scope epoch is 100% untouched (0 stampede!)
    for (const s of staticScopesToCheck) {
      assert.equal(getWorkspaceScopeEpoch(1, s), preStaticEpochs[s], `Static scope ${s} must not shift under dynamic entity churn`);
    }
    assert.deepEqual(domainIntelligenceCache.get('ws:1:domain:alpha.com'), { ok: 'dom' });
    assert.deepEqual(creatorIntelligenceCache.get('ws:1:creator:chef'), { ok: 'cr' });
    assert.deepEqual(foldersListCache.get('ws:1:list:default'), [{ id: 1 }]);
    assert.deepEqual(workspaceSettingsBootstrapCache.get('ws:1:settings'), { mode: 'fleet' });
    assert.deepEqual(searchAutocompleteCache.get('ws:1:search:oak'), { items: [1] });
    assert.deepEqual(pinDossierCache.get('ws:1:pin:555000000001'), { pin: 1 });
    assert.deepEqual(pulseMemoryCache.get('ws:1:pulse:all:24h:0'), { all: true });
    assert.deepEqual(discoverCountsCache.get('ws:1:discover-counts:0:sql:1'), { golden: 9 });

    // Evicted dynamic scope remains strictly monotonic
    const evictedEpoch = getWorkspaceScopeEpoch(1, 'folder_f_1');
    assert.ok(evictedEpoch >= 2, 'Evicted dynamic scope must remain >= prior WS + global bump values');
    bumpWorkspaceScopeEpoch(1, ['folder_f_1']);
    assert.ok(getWorkspaceScopeEpoch(1, 'folder_f_1') > evictedEpoch);
    await resetAllCaches();
  });

  it('enforces true Tier 2 LRU on read hits/increments and isolates Tier 1 across >500-workspace eviction', async () => {
    await resetAllCaches();
    bumpWorkspaceScopeEpoch(1, ['folder_f_42']); // hot folder (val=1)
    for (let k = 0; k < 5; k += 1) bumpWorkspaceScopeEpoch(1, ['folder_f_100']); // cold folder (val=5)
    crossoverCache.set('ws:1:folder:42', { hot: true });

    // Bump 650 unrelated dynamic folders while periodically reading hot folder_f_42
    for (let i = 1000; i < 1650; i += 1) {
      bumpWorkspaceScopeEpoch(1, [`folder_f_${i}`]);
      if (i % 100 === 0) {
        assert.equal(getWorkspaceScopeEpoch(1, 'folder_f_42'), 1, 'LRU read hit must keep hot folder_f_42 exact');
      }
    }
    const stats = _getCacheEpochTierStatsForTest(1);
    assert.equal(stats.dynamicEvictedFloor, 5, 'Evicting cold folder_f_100 (val=5) raises dynamicEvictedFloor to 5');
    assert.equal(stats.staticEvictedFloor, 0);
    assert.equal(getWorkspaceScopeEpoch(1, 'folder_f_42'), 1, 'Hot folder_f_42 kept in LRU must NOT suffer floor stampede');
    assert.deepEqual(crossoverCache.get('ws:1:folder:42'), { hot: true }, 'Hot cached folder_f_42 entry must stay warm');
    assert.equal(getWorkspaceScopeEpoch(1, 'folder_f_100'), 5, 'Evicted cold folder_f_100 preserves monotone floor 5');
    bumpWorkspaceScopeEpoch(1, ['folder_f_100']);
    assert.equal(getWorkspaceScopeEpoch(1, 'folder_f_100'), 6, 'Re-bumping evicted dynamic scope advances strictly past floor');

    // Workspace-level eviction (>500 workspaces) must NOT bleed Tier 2 dynamic floor into Tier 1 static floor
    for (let wid = 2; wid <= 506; wid += 1) {
      bumpWorkspaceScopeEpoch(wid, [`folder_f_${wid}`]);
    }
    const postWsEvict = _getCacheEpochTierStatsForTest(1);
    assert.equal(postWsEvict.workspaceStaticScopeEvictedFloor, 0, 'Tier 2 dynamic churn must never raise workspaceStaticScopeEvictedFloor');
    assert.ok(postWsEvict.workspaceDynamicScopeEvictedFloor >= 5);
    assert.equal(getWorkspaceScopeEpoch(1, 'folders_ws'), 0);
    assert.ok(getWorkspaceScopeEpoch(1, 'folder_f_100') >= 5);
    await resetAllCaches();
  });
});

describe('117.2 Wave 3 Track D — Dual-ID Narrowing & Batched Set-Backed Invalidation', () => {
  function seedWorkspaceCaches() {
    // Seed WS1 & WS2 folder caches
    for (const c of [crossoverCache, folderForceRefreshCooldown, folderDetailCache]) {
      for (const [k, v] of [['ws:1:folder:5', { f: 5 }], ['ws:1:folder:6', { f: 6 }], ['ws:1:folder:8', { f: 8 }], ['ws:1:folder:50', { f: 50 }], ['ws:2:folder:5', { ws: 2 }]]) c.set(k, v);
    }
    for (const c of [scopedTaxonomyCache, scopedTaxonomyPinsCache]) {
      for (const [k, v] of [
        ['ws:1:folder:5:tax', { f: 5 }], ['ws:1:folder:6:tax', { f: 6 }], ['ws:1:folder:8:tax', { f: 8 }],
        ['ws:1:kw:9:tax', { k: 9 }], ['ws:1:keyword:9:tax', { k: 9 }], ['ws:1:kw:10:tax', { k: 10 }],
        ['ws:1:kw:12:tax', { k: 12 }], ['ws:1:keyword:90:tax', { k: 90 }], ['ws:2:folder:5:tax', { ws: 2 }], ['ws:2:kw:9:tax', { ws: 2 }]
      ]) c.set(k, v);
    }
    for (const [k, v] of [
      ['ws:1:discover-counts:5:sql:1', { f: 5 }], ['ws:1:discover-counts:6:sql:1', { f: 6 }],
      ['ws:1:discover-counts:8:sql:1', { f: 8 }], ['ws:1:discover-counts:0:sql:1', { all: true }], ['ws:2:discover-counts:5:sql:1', { ws: 2 }]
    ]) discoverCountsCache.set(k, v);
    for (const c of [pulseMemoryCache, pulseForceRefreshCooldown]) {
      for (const [k, v] of [
        ['ws:1:pulse:5:24h:0', { f: 5 }], ['ws:1:pulse:6:24h:0', { f: 6 }],
        ['ws:1:pulse:8:24h:0', { f: 8 }], ['ws:1:pulse:all:24h:0', { all: true }], ['ws:2:pulse:5:24h:0', { ws: 2 }]
      ]) c.set(k, v);
    }
    for (const pid of ['101', '102', '103', '123', '999', '1010']) pinDossierCache.set(`ws:1:pin:${pid}:kw:0:r:all:db:1`, { pin: pid });
    pinDossierCache.set('ws:2:pin:123:kw:0:r:all:db:1', { ws: 2 });
  }

  it('fixes Dual-ID narrowing for {folderId, pinId} and {folderId, keywordId} with both explicit and omitted scopes', async () => {
    // A. { folderId: 5, pinId: '123' } — explicit scopes & omitted scopes
    for (const scopes of [['folders', 'pins', 'pulse', 'newborn', 'taxonomy'], null]) {
      await resetAllCaches();
      seedWorkspaceCaches();
      const preAll = getWorkspaceScopeEpoch(1, 'all');
      invalidateWorkspaceCaches(1, { folderId: 5, pinId: '123', ...(scopes ? { scopes } : {}) });

      assert.equal(getWorkspaceScopeEpoch(1, 'all') - preAll, 1, `Expected 1x all bump (scopes=${scopes})`);
      assert.deepEqual([
        getWorkspaceScopeEpoch(1, 'folder_f_5'), getWorkspaceScopeEpoch(1, 'pulse_f_5'), getWorkspaceScopeEpoch(1, 'pulse_f_all'),
        getWorkspaceScopeEpoch(1, 'folders_ws'), getWorkspaceScopeEpoch(1, 'newborn_ws'),
        getWorkspaceScopeEpoch(1, 'pulse_ws'), getWorkspaceScopeEpoch(1, 'pins_ws'),
        getWorkspaceScopeEpoch(1, 'keywords_ws'), getWorkspaceScopeEpoch(1, 'taxonomy_ws')
      ], [1, 1, 1, 0, 0, 0, 0, 0, 0], `Narrowed epochs failed for folderId+pinId (scopes=${scopes})`);

      assert.equal(crossoverCache.get('ws:1:folder:5'), undefined);
      assert.deepEqual(crossoverCache.get('ws:1:folder:6'), { f: 6 });
      assert.deepEqual(crossoverCache.get('ws:1:folder:50'), { f: 50 });
      assert.equal(folderDetailCache.get('ws:1:folder:5'), undefined);
      assert.deepEqual(folderDetailCache.get('ws:1:folder:6'), { f: 6 });
      assert.equal(scopedTaxonomyCache.get('ws:1:folder:5:tax'), undefined);
      assert.deepEqual(scopedTaxonomyCache.get('ws:1:folder:6:tax'), { f: 6 });
      assert.deepEqual(scopedTaxonomyCache.get('ws:1:kw:9:tax'), { k: 9 });
      assert.equal(discoverCountsCache.get('ws:1:discover-counts:5:sql:1'), undefined);
      assert.equal(discoverCountsCache.get('ws:1:discover-counts:0:sql:1'), undefined);
      assert.deepEqual(discoverCountsCache.get('ws:1:discover-counts:6:sql:1'), { f: 6 });
      assert.equal(pulseMemoryCache.get('ws:1:pulse:5:24h:0'), undefined);
      assert.equal(pulseMemoryCache.get('ws:1:pulse:all:24h:0'), undefined);
      assert.deepEqual(pulseMemoryCache.get('ws:1:pulse:6:24h:0'), { f: 6 });
      assert.equal(pinDossierCache.get('ws:1:pin:123:kw:0:r:all:db:1'), undefined);
      assert.deepEqual(pinDossierCache.get('ws:1:pin:999:kw:0:r:all:db:1'), { pin: '999' });
      assert.deepEqual(pinDossierCache.get('ws:2:pin:123:kw:0:r:all:db:1'), { ws: 2 });
    }

    // B. { folderId: 5, keywordId: 9 } — explicit scopes & omitted scopes
    for (const scopes of [['folders', 'keywords', 'taxonomy'], null]) {
      await resetAllCaches();
      seedWorkspaceCaches();
      const preAll = getWorkspaceScopeEpoch(1, 'all');
      invalidateWorkspaceCaches(1, { folderId: 5, keywordId: 9, ...(scopes ? { scopes } : {}) });

      assert.equal(getWorkspaceScopeEpoch(1, 'all') - preAll, 1);
      assert.deepEqual([
        getWorkspaceScopeEpoch(1, 'folder_f_5'), getWorkspaceScopeEpoch(1, 'kw_k_9'),
        getWorkspaceScopeEpoch(1, 'folders_ws'), getWorkspaceScopeEpoch(1, 'keywords_ws'), getWorkspaceScopeEpoch(1, 'taxonomy_ws')
      ], [1, 1, 0, 0, 0]);
      for (const c of [scopedTaxonomyCache, scopedTaxonomyPinsCache]) {
        assert.equal(c.get('ws:1:folder:5:tax'), undefined);
        assert.equal(c.get('ws:1:kw:9:tax'), undefined);
        assert.equal(c.get('ws:1:keyword:9:tax'), undefined);
        assert.deepEqual(c.get('ws:1:folder:6:tax'), { f: 6 });
        assert.deepEqual(c.get('ws:1:kw:10:tax'), { k: 10 });
        assert.deepEqual(c.get('ws:1:keyword:90:tax'), { k: 90 });
        assert.deepEqual(c.get('ws:2:kw:9:tax'), { ws: 2 });
      }
      assert.deepEqual(crossoverCache.get('ws:1:folder:6'), { f: 6 });
    }

    // C. Batched { folderIds: [5, 8], keywordIds: [9, 12], pinIds: ['101', '102', '103'] }
    await resetAllCaches();
    seedWorkspaceCaches();
    const preAll = getWorkspaceScopeEpoch(1, 'all');
    invalidateWorkspaceCaches(1, {
      folderIds: [5, 8],
      keywordIds: [9, 12],
      pinIds: ['101', '102', '103'],
      scopes: ['folders', 'keywords', 'pins', 'pulse', 'newborn', 'taxonomy']
    });
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preAll, 1, 'Batched triple-ID call must bump workspaceAnyBucket strictly 1x');
    assert.deepEqual([
      getWorkspaceScopeEpoch(1, 'folder_f_5'), getWorkspaceScopeEpoch(1, 'folder_f_8'),
      getWorkspaceScopeEpoch(1, 'kw_k_9'), getWorkspaceScopeEpoch(1, 'kw_k_12'),
      getWorkspaceScopeEpoch(1, 'pulse_f_5'), getWorkspaceScopeEpoch(1, 'pulse_f_8'), getWorkspaceScopeEpoch(1, 'pulse_f_all'),
      getWorkspaceScopeEpoch(1, 'folders_ws'), getWorkspaceScopeEpoch(1, 'keywords_ws'),
      getWorkspaceScopeEpoch(1, 'pins_ws'), getWorkspaceScopeEpoch(1, 'pulse_ws'), getWorkspaceScopeEpoch(1, 'taxonomy_ws')
    ], [1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]);
    assert.deepEqual([
      crossoverCache.get('ws:1:folder:5'), crossoverCache.get('ws:1:folder:8'), crossoverCache.get('ws:1:folder:6'),
      scopedTaxonomyCache.get('ws:1:kw:9:tax'), scopedTaxonomyCache.get('ws:1:kw:12:tax'), scopedTaxonomyCache.get('ws:1:kw:10:tax'),
      pinDossierCache.get('ws:1:pin:101:kw:0:r:all:db:1'), pinDossierCache.get('ws:1:pin:102:kw:0:r:all:db:1'),
      pinDossierCache.get('ws:1:pin:103:kw:0:r:all:db:1'), pinDossierCache.get('ws:1:pin:1010:kw:0:r:all:db:1'),
      pinDossierCache.get('ws:1:pin:999:kw:0:r:all:db:1')
    ], [undefined, undefined, { f: 6 }, undefined, undefined, { k: 10 }, undefined, undefined, undefined, { pin: '1010' }, { pin: '999' }]);

    // D. In-flight stale-write protection on pin-narrowed batch while unrelated pin writes cleanly
    const gateTarget = mkDeferred();
    const gateOther = mkDeferred();
    const pTarget = pinDossierCache.getOrFetch('ws:1:pin:101:kw:0:r:all:db:1', async () => { await gateTarget.promise; return { stale: true }; });
    const pOther = pinDossierCache.getOrFetch('ws:1:pin:777:kw:0:r:all:db:1', async () => { await gateOther.promise; return { fresh: 777 }; });
    invalidatePinBatchMutation(1, { pinIds: ['101', '102'] });
    gateTarget.resolve();
    gateOther.resolve();
    await Promise.all([pTarget, pOther]);
    assert.equal(pinDossierCache.get('ws:1:pin:101:kw:0:r:all:db:1'), undefined, 'Targeted in-flight pin write must be discarded');
    assert.deepEqual(pinDossierCache.get('ws:1:pin:777:kw:0:r:all:db:1'), { fresh: 777 }, 'Unrelated in-flight pin write must cache cleanly');
    await resetAllCaches();
  });
});

describe('117.3 Wave 3 Track D — L3 Batched SSOT & 251x -> 1x Caller Verification', () => {
  it('reduces related-pin-tracker 250-candidate batch from 251x to strictly 1x in Campaign and Watchlist modes', async () => {
    const seedPinId = '990000000000000001';
    const candidateIds = Array.from({ length: 250 }, (_, i) => String(990000000000001001n + BigInt(i)));
    const unrelatedPinId = '999999999999999999';

    const makeTrackerSql = () => createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Camp 7', workspace_id: 1, metadata: {} }];
      if (/AS owned/i.test(q) || /visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/FROM candidate_graph_nodes/i.test(q)) {
        return candidateIds.map((cid) => ({
          seed_pin_id: seedPinId, candidate_pin_id: cid, title: `Cand ${cid}`,
          saves: 120, repins: 10, domain: 'example.com', destination_url: 'https://example.com/p'
        }));
      }
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) return candidateIds.map((pin_id) => ({ pin_id }));
      if (/INSERT INTO workspace_watchlist/i.test(q)) return candidateIds.map((_, idx) => ({ id: idx + 1 }));
      return [];
    });

    // Mode A: Campaign enrollment (folderId: 7) -> 251 pins evicted in 1x pass!
    await resetAllCaches();
    pinDossierCache.set(`ws:1:pin:${seedPinId}:kw:0:r:all:db:1`, { seed: true });
    for (const cid of [candidateIds[0], candidateIds[124], candidateIds[249]]) {
      pinDossierCache.set(`ws:1:pin:${cid}:kw:0:r:all:db:1`, { cand: cid });
    }
    pinDossierCache.set(`ws:1:pin:${unrelatedPinId}:kw:0:r:all:db:1`, { keep: true });
    pinDossierCache.set(`ws:2:pin:${seedPinId}:kw:0:r:all:db:1`, { ws: 2 });
    crossoverCache.set('ws:1:folder:7', { f: 7 });
    crossoverCache.set('ws:1:folder:8', { f: 8 });
    folderDetailCache.set('ws:1:folder:7', { f: 7 });
    folderDetailCache.set('ws:1:folder:8', { f: 8 });
    scopedTaxonomyCache.set('ws:1:folder:7:tax', { f: 7 });
    scopedTaxonomyCache.set('ws:1:folder:8:tax', { f: 8 });
    scopedTaxonomyCache.set('ws:1:kw:42:tax', { kw: 42 });
    discoverCountsCache.set('ws:1:discover-counts:7:sql:1', { f: 7 });
    discoverCountsCache.set('ws:1:discover-counts:8:sql:1', { f: 8 });
    pulseMemoryCache.set('ws:1:pulse:7:24h:0', { f: 7 });
    pulseMemoryCache.set('ws:1:pulse:8:24h:0', { f: 8 });

    const preCampAll = getWorkspaceScopeEpoch(1, 'all');
    const campRes = await trackRelatedPinCandidatesBatch({
      sql: makeTrackerSql(), seedPinId, candidatePinIds: candidateIds,
      folderId: 7, workspaceId: 1, batchHydrateFn: async () => new Map()
    });
    assert.equal(campRes.success, true);
    assert.equal(campRes.tracked_pin_ids.length, 250);
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preCampAll, 1, '251-pin Campaign track must bump WS1 epoch strictly 1x (not 251x)');
    assert.deepEqual([
      getWorkspaceScopeEpoch(1, 'folder_f_7'), getWorkspaceScopeEpoch(1, 'pulse_f_7'), getWorkspaceScopeEpoch(1, 'pulse_f_all'),
      getWorkspaceScopeEpoch(1, 'folders_ws'), getWorkspaceScopeEpoch(1, 'newborn_ws'),
      getWorkspaceScopeEpoch(1, 'pulse_ws'), getWorkspaceScopeEpoch(1, 'pins_ws'), getWorkspaceScopeEpoch(1, 'taxonomy_ws')
    ], [1, 1, 1, 0, 0, 0, 0, 0]);
    assert.deepEqual([
      pinDossierCache.get(`ws:1:pin:${seedPinId}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${candidateIds[0]}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${candidateIds[124]}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${candidateIds[249]}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${unrelatedPinId}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:2:pin:${seedPinId}:kw:0:r:all:db:1`)
    ], [undefined, undefined, undefined, undefined, { keep: true }, { ws: 2 }]);
    assert.deepEqual([
      crossoverCache.get('ws:1:folder:7'), crossoverCache.get('ws:1:folder:8'),
      folderDetailCache.get('ws:1:folder:7'), folderDetailCache.get('ws:1:folder:8'),
      scopedTaxonomyCache.get('ws:1:folder:7:tax'), scopedTaxonomyCache.get('ws:1:folder:8:tax'),
      scopedTaxonomyCache.get('ws:1:kw:42:tax'),
      discoverCountsCache.get('ws:1:discover-counts:7:sql:1'), discoverCountsCache.get('ws:1:discover-counts:8:sql:1'),
      pulseMemoryCache.get('ws:1:pulse:7:24h:0'), pulseMemoryCache.get('ws:1:pulse:8:24h:0')
    ], [undefined, { f: 8 }, undefined, { f: 8 }, undefined, { f: 8 }, { kw: 42 }, undefined, { f: 8 }, undefined, { f: 8 }]);

    // Mode B: Watchlist-only enrollment (no folderId) -> 251 pins evicted in 1x pass!
    await resetAllCaches();
    pinDossierCache.set(`ws:1:pin:${seedPinId}:kw:0:r:all:db:1`, { seed: true });
    pinDossierCache.set(`ws:1:pin:${candidateIds[0]}:kw:0:r:all:db:1`, { cand: 0 });
    pinDossierCache.set(`ws:1:pin:${candidateIds[249]}:kw:0:r:all:db:1`, { cand: 249 });
    pinDossierCache.set(`ws:1:pin:${unrelatedPinId}:kw:0:r:all:db:1`, { keep: true });
    const preWlAll = getWorkspaceScopeEpoch(1, 'all');
    const wlRes = await trackRelatedPinCandidatesBatch({
      sql: makeTrackerSql(), seedPinId, candidatePinIds: candidateIds,
      watchlistOnly: true, workspaceId: 1, batchHydrateFn: async () => new Map()
    });
    assert.equal(wlRes.destination, 'watchlist');
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preWlAll, 1, '251-pin Watchlist track must bump WS1 epoch strictly 1x');
    assert.deepEqual([getWorkspaceScopeEpoch(1, 'pins_ws'), getWorkspaceScopeEpoch(1, 'watchlist_ws')], [0, 0]);
    assert.deepEqual([
      pinDossierCache.get(`ws:1:pin:${seedPinId}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${candidateIds[0]}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${candidateIds[249]}:kw:0:r:all:db:1`),
      pinDossierCache.get(`ws:1:pin:${unrelatedPinId}:kw:0:r:all:db:1`)
    ], [undefined, undefined, undefined, { keep: true }]);
    await resetAllCaches();
  });

  it('routes dismiss, promotions, hydrator, annotations-recheck & post-crawl-fanout through L3 SSOT with 1x narrowed bumps', async () => {
    await resetAllCaches();
    const p1 = '991100000000000001';
    const p2 = '991100000000000002';
    const pKeep = '991100000000000999';

    // 1. campaign-tracking-dismiss.mjs: 3x -> 1x with pinIds + folderId narrowing
    const dismissSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Camp 7', workspace_id: 1, metadata: {} }];
      if (/UPDATE campaign_tracked_pins/i.test(q)) return [{ pin_id: p1, source_type: 'related' }, { pin_id: p2, source_type: 'newborn' }];
      if (/INSERT INTO public\.campaign_dismissed_pins/i.test(q)) return [{ pin_id: p1 }, { pin_id: p2 }];
      return [];
    });
    pinDossierCache.set(`ws:1:pin:${p1}`, { p: 1 });
    pinDossierCache.set(`ws:1:pin:${p2}`, { p: 2 });
    pinDossierCache.set(`ws:1:pin:${pKeep}`, { keep: true });
    crossoverCache.set('ws:1:folder:7', { f: 7 });
    crossoverCache.set('ws:1:folder:8', { f: 8 });
    pulseMemoryCache.set('ws:1:pulse:7:24h:0', { f: 7 });
    pulseMemoryCache.set('ws:1:pulse:8:24h:0', { f: 8 });
    const preDism = getWorkspaceScopeEpoch(1, 'all');
    const dismRes = await bulkDismissCampaignTrackedPins(dismissSql, { folderId: 7, workspaceId: 1, pinIds: [p1, p2] });
    assert.equal(dismRes.dismissed_count, 2);
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preDism, 1, 'bulkDismiss must bump WS1 epoch strictly 1x');
    assert.deepEqual([
      pinDossierCache.get(`ws:1:pin:${p1}`), pinDossierCache.get(`ws:1:pin:${p2}`), pinDossierCache.get(`ws:1:pin:${pKeep}`),
      crossoverCache.get('ws:1:folder:7'), crossoverCache.get('ws:1:folder:8'),
      pulseMemoryCache.get('ws:1:pulse:7:24h:0'), pulseMemoryCache.get('ws:1:pulse:8:24h:0')
    ], [undefined, undefined, { keep: true }, undefined, { f: 8 }, undefined, { f: 8 }]);

    // 2. promotions.mjs: 4x -> 1x with pinIds + folderId + non-canonical api:overview edge prefix
    let overviewHits = 0;
    await getCachedOrFetch('ws:1:api:overview', async () => ({ success: true, v: ++overviewHits }), 60_000, 60_000);
    const promoSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Camp 7', workspace_id: 1, metadata: {} }];
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [{ pin_id: p1, workspace_id: 1, stage: 'discovered', title: 'P1', save_count: 100, repin_count: 10, metadata: {} }];
      }
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) return [{ pin_id: p1 }];
      return [];
    });
    pinDossierCache.set(`ws:1:pin:${p1}`, { p: 1 });
    pinDossierCache.set(`ws:1:pin:${pKeep}`, { keep: true });
    crossoverCache.set('ws:1:folder:7', { f: 7 });
    crossoverCache.set('ws:1:folder:8', { f: 8 });
    const prePromo = getWorkspaceScopeEpoch(1, 'all');
    const promoRes = await promoteNewbornCandidates(promoSql, { pinIds: [p1], workspaceId: 1, destinations: { folder_id: 7 } });
    assert.equal(promoRes.ok, true);
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - prePromo, 1, 'promoteNewbornCandidates must bump WS1 epoch strictly 1x');
    await getCachedOrFetch('ws:1:api:overview', async () => ({ success: true, v: ++overviewHits }), 60_000, 60_000);
    assert.equal(overviewHits, 2, 'promotions must evict non-canonical ws:1:api:overview edge prefix');
    assert.deepEqual([
      pinDossierCache.get(`ws:1:pin:${p1}`), pinDossierCache.get(`ws:1:pin:${pKeep}`),
      crossoverCache.get('ws:1:folder:7'), crossoverCache.get('ws:1:folder:8')
    ], [undefined, { keep: true }, undefined, { f: 8 }]);

    // 3. related-pin-hydrator & annotations-recheck: 1x narrow pin eviction without pins_ws wipe
    pinDossierCache.set(`ws:1:pin:${p1}`, { seed: true });
    pinDossierCache.set(`ws:1:pin:${p2}`, { cand: true });
    pinDossierCache.set(`ws:1:pin:${pKeep}`, { keep: true });
    const preHyd = getWorkspaceScopeEpoch(1, 'all');
    const hydSql = createMockSql((q) => (/SELECT cgn\.candidate_pin_id/i.test(q) ? [{ candidate_pin_id: p2 }] : []));
    const hydRes = await hydrateRelatedPinCandidatesPidgets({
      sql: hydSql, seedPinId: p1, workspaceId: 1,
      fetchPidgetsFn: async () => new Map([[p2, { save_count: 50, repin_count: 5, title: 'Hydrated' }]])
    });
    assert.equal(hydRes.ok, true);
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preHyd, 1);
    assert.deepEqual([
      pinDossierCache.get(`ws:1:pin:${p1}`), pinDossierCache.get(`ws:1:pin:${p2}`), pinDossierCache.get(`ws:1:pin:${pKeep}`)
    ], [undefined, undefined, { keep: true }]);

    pinDossierCache.set(`ws:1:pin:${p1}`, { ann: true });
    const preAnn = getWorkspaceScopeEpoch(1, 'all');
    const annSql = createMockSql((q) => (/SELECT visual_annotations/i.test(q) ? [{ visual_annotations: [], metadata: {} }] : []));
    const annRes = await recheckPinAnnotationsZeroCookie({
      sql: annSql, pinId: p1, workspaceId: 1,
      fetchPinResourceFn: async () => ({ ok: true, status: 200, pin: { id: p1, visual_annotations: ['Cozy Lamp'] } })
    });
    assert.equal(annRes.ok, true);
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preAnn, 1);
    assert.deepEqual([pinDossierCache.get(`ws:1:pin:${p1}`), pinDossierCache.get(`ws:1:pin:${pKeep}`)], [undefined, { keep: true }]);

    // 4. post-crawl-fanout & flushWorkspaceFanoutCachesSync: 1x bump + sibling folder isolation!
    crossoverCache.set('ws:1:folder:7', { f: 7 });
    crossoverCache.set('ws:1:folder:8', { f: 8 });
    scopedTaxonomyCache.set('ws:1:folder:7:tax', { f: 7 });
    scopedTaxonomyCache.set('ws:1:folder:8:tax', { f: 8 });
    const preFan = getWorkspaceScopeEpoch(1, 'all');
    const fanRes = await executePostCrawlFanout({ workspaceId: 1, folderId: 7, scopes: ['folders'], source: 'unit_w3' });
    assert.equal(fanRes.flushed, true);
    assert.equal(getWorkspaceScopeEpoch(1, 'all') - preFan, 1, 'post-crawl-fanout must not double-bump via canonical edge prefix');
    assert.deepEqual([
      crossoverCache.get('ws:1:folder:7'), crossoverCache.get('ws:1:folder:8'),
      scopedTaxonomyCache.get('ws:1:folder:7:tax'), scopedTaxonomyCache.get('ws:1:folder:8:tax')
    ], [undefined, { f: 8 }, undefined, { f: 8 }]);

    // Direct L3 helper sanity check
    const snap = flushWorkspaceFanoutCachesSync({ workspaceId: 1, folderId: 8, scopes: ['folders'] });
    assert.equal(snap.workspace_id, 1);
    assert.equal(crossoverCache.get('ws:1:folder:8'), undefined);
    const mutRes = invalidateWorkspaceMutation(1, { folderIds: [7, 8], pinIds: [p1], scopes: ['folders', 'pins'] });
    assert.equal(mutRes.workspace_id, 1);
    await resetAllCaches();
  });
});
