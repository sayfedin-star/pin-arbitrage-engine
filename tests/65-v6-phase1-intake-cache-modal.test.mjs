/**
 * tests/65-v6-phase1-intake-cache-modal.test.mjs
 *
 * Offline Behavioral Regression Locks for Phase 1 Track 2 (`intake-cache`, < 430 LOC, 0 node:fs):
 *  1. Seam 1 (`S1-1..S1-5`, `S5-5`, `S6-4` bool): 9-FK `reapUnreferencedTrackedKeywordsTx`,
 *     `FOR UPDATE`/`FOR KEY SHARE`, `racedExistingWkIds`, partial-dispatch flush + structured
 *     telemetry on all 4 intake routes, secret redaction & fatal PG SQLSTATE rethrow.
 *  2. Seam 7 (`S7-1..S7-6`): Deterministic 35/35 async cache-epoch race & invalidation matrix.
 *  3. Seam 6 (`S6-1..S6-4`): Real `node:vm` hoisted intake modal & SERP navigation guards.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { reapUnreferencedTrackedKeywordsTx } from '../src/modules/workspaces/tracked-keyword-reaper.mjs';
import { reapOrphanedKeywordsAfterUnlink } from '../src/modules/workspaces/entity-lifecycle.mjs';
import { batchRegisterKeywords } from '../src/modules/keywords/keyword-batch-registration.mjs';
import { rollbackSurgicalIntakeBatch, rollbackIntakeBatchMetadata, markFailedNewbornRun } from '../src/modules/keywords/intake-rollback.mjs';
import { executeIntakeSerpAndFleetDispatch, executeIntakeNewbornDispatch } from '../src/modules/keywords/intake-dispatch.mjs';
import { runModularKeywordIntake } from '../src/modules/keywords/intake-orchestrator.mjs';
import { resolveActiveWorkspaceId, invalidateWorkspaceCache } from '../src/modules/workspaces/context.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import {
  getWorkspaceScopeEpoch, getCacheEpochSnapshot, _resetCacheEpochsForTest
} from '../src/lib/cache-epochs.mjs';
import {
  crossoverCache, scopedTaxonomyCache, scopedTaxonomyPinsCache, discoverCountsCache,
  folderForceRefreshCooldown, trendsCache, relatedInterestsCache, typeaheadCache,
  pulseMemoryCache, pulseForceRefreshCooldown, pinDossierCache, domainIntelligenceCache,
  creatorIntelligenceCache, searchAutocompleteCache, foldersListCache, workspacesListCache,
  invalidateWorkspaceCaches, bumpWorkspaceScopeEpoch, getWorkspaceCacheRegistryStats
} from '../src/lib/cache-registry.mjs';
import { buildCanonicalCacheKey, getCachedOrFetch } from '../src/http/security-and-response.mjs';
import { bustDomainCaches } from '../src/routes/domains-helpers.mjs';
import { getTrendsCacheEntry, setTrendsCacheEntry } from '../src/modules/keywords/trends-cache.mjs';
import { fetchTrendsTermImages, clearTrendsTermImagesCache } from '../src/core/pinterest/trends-client.mjs';
import { fetchPinterestInterestTaxonomyOutcome, clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import { fetchPinterestBatchVelocity } from '../src/modules/keywords/trends-service.mjs';
import { fetchUrlGlobalSaves } from '../src/core/pinterest/urls.mjs';
import { getGlobal24hPulseService } from '../src/modules/pulse/service.mjs';
import { getKeywordsClientIntakeMembers } from '../src/ui/keywords/keywords-client-intake.mjs';
import { getKeywordsClientSerpMembers } from '../src/ui/keywords/keywords-client-serp.mjs';
import { getKeywordsIntakeModalHtml } from '../src/ui/keywords/keywords-intake-modal.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getNewbornClientBasketJs } from '../src/ui/newborn/newborn-client-basket.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch, createMockFetchRouter } from './helpers/mock-harness.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const GH_ENV = { GITHUB_TOKEN: 'ghp_track2_test_token_1234567890', GITHUB_REPOSITORY: 'owner/pae', GITHUB_REF: 'main' };
const mkDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

describe('65. V6 Phase 1 Track 2 — Seam 1 Intake Rollback, Seam 7 35/35 Cache Epochs & Seam 6 Modal Hardening', () => {
  it('1. Seam 1: locks 9-FK FOR UPDATE reaper, racedExistingWkIds, partial-dispatch telemetry+flush, fatal PG rethrow & bool parsing', async () => {
    _resetCacheEpochsForTest();

    // S1-1 & S1-3: reapUnreferencedTrackedKeywordsTx locks FOR UPDATE first and guards ALL 9 FK references
    const reapSql = createMockSql((q) => (/DELETE FROM tracked_keywords/i.test(q) ? [{ id: 19 }] : []));
    assert.deepEqual(await reapUnreferencedTrackedKeywordsTx(reapSql, [21, 19, 19]), [19]);
    assert.match(reapSql.calls[0].sql, /SELECT tk\.id[\s\S]*FROM tracked_keywords tk[\s\S]*ORDER BY tk\.id ASC[\s\S]*FOR UPDATE/i);
    assert.deepEqual(reapSql.calls[0].values[0], [19, 21]);
    for (const fk of [
      'workspace_keywords', 'keyword_folder_items', 'keyword_serp_positions', 'keyword_serp_guest_unresolved',
      'keyword_serp_promoted_pins', 'keyword_ignored_pins', 'workspace_newborn_pins',
      'ke.seed_keyword_id = tk.id', 'ke.tracked_keyword_id = tk.id'
    ]) assert.ok(reapSql.calls[1].sql.includes(fk), `9-FK reaper DELETE must guard ${fk}`);

    // S1-1 in entity-lifecycle: FOR UPDATE precedes child reads/deletes
    const lcSql = createMockSql((q) => (/SELECT tk\.id[\s\S]*FROM tracked_keywords tk/i.test(q) ? [{ id: 44 }] : []));
    await reapOrphanedKeywordsAfterUnlink(lcSql, [44], 1);
    assert.match(lcSql.calls[0].sql, /FOR UPDATE/i);

    // S1-4: batchRegisterKeywords acquires FOR KEY SHARE and captures racedExistingWkIds in priorWorkspaceKeywords
    const raceSql = createMockSql((q) => {
      if (/SELECT id, keyword, canonical_keyword/i.test(q)) return [{ id: 88, keyword: 'linen lamp', canonical_keyword: 'linen-lamp', category: 'General', metadata: {} }];
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ keyword_id: 88, was_inserted: false }];
      return [];
    });
    const reg = await batchRegisterKeywords(raceSql, { keywords: ['linen lamp'], workspaceId: 1, intakeBatchId: 'batch_race_2' });
    assert.match(raceSql.calls[0].sql, /FOR KEY SHARE/i);
    assert.deepEqual(reg.batchDelta.newlyInsertedWorkspaceKeywordIds, []);
    assert.deepEqual(reg.batchDelta.priorWorkspaceKeywords.map((r) => [r.keyword_id, r.raced, r.is_active]), [[88, true, true]]);

    // S5-5: Fatal PG SQLSTATE errors rethrow across rollback & intake-dispatch
    const fatalSql = createMockSql(() => { throw Object.assign(new Error('column "bogus" does not exist'), { code: '42703' }); });
    const is42703 = (e) => e.code === '42703';
    await assert.rejects(() => markFailedNewbornRun(fatalSql, { workspaceId: 1, newbornRunId: 5 }), is42703);
    await assert.rejects(() => rollbackSurgicalIntakeBatch(fatalSql, { batchDelta: reg.batchDelta }), is42703);
    await assert.rejects(() => rollbackIntakeBatchMetadata(fatalSql, { workspaceId: 1, keywordIds: [88], intakeBatchId: 'b1' }), is42703);
    await assert.rejects(() => executeIntakeSerpAndFleetDispatch(fatalSql, { useFleetDispatch: false, runExpansion: false, runSerp: true, registeredKeywords: [{ id: 88, keyword: 'linen lamp' }], folderRow: null, folderId: null, wid: 1, effectiveSerpTopN: 25, intakeBatchId: null, workspaceSettings: {}, settingsBundle: { resolvedCookie: {} }, relatedPinsStatus: { enabled: false }, capsuleMode: 'smart_compound', options: {}, expansionSummary: {} }), is42703);
    await assert.rejects(() => executeIntakeNewbornDispatch(fatalSql, { runNewborn: true, registeredKeywords: [{ id: 88, keyword: 'linen lamp' }], folderRow: null, folderId: null, wid: 1, cleanKeywords: ['linen lamp'], mergedPinGraphRules: {}, relatedPinsStatus: { enabled: false }, intakeBatchId: null, useFleetDispatch: false, workspaceSettings: {}, settingsBundle: { resolvedCookie: {}, newbornSettings: {} }, options: {} }), is42703);

    // S1-5: Partial multi-workflow dispatch preserves structured fields + invalidates caches across all 4 intake routes
    let nextKwId = 500;
    const partSql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'Default' }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
      if (/FROM newborn_settings\b/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Camp 7', serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return JSON.parse(vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')) || '[]').map((x) => ({ id: nextKwId++, keyword: x.keyword, canonical_keyword: x.keyword.replace(/\s+/g, '-'), category: 'General', metadata: {}, was_inserted: true }));
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 955, workspace_id: 1, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 20 }];
      if (/FROM keyword_expansions\b/i.test(q)) return [{ id: 301, expanded_term: 'cedar lamp', folder_id: 7, country: 'US' }];
      return [];
    });
    const partFetch = createMockFetchRouter([
      { match: /keyword-intelligence-velocity\.yml\/dispatches/, handler: () => new Response(null, { status: 204 }) },
      { match: /newborn-hunter\.yml\/dispatches/, handler: () => new Response('upstream err ghp_secret12345678901234567890', { status: 503 }) }
    ]);
    const app = makeTestApp({ sql: partSql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(partFetch, async () => {
        for (const [url, payload] of [
          ['/api/keywords/intake', { keywords: ['oak bench'] }],
          ['/api/keywords/expansions/route', { expansion_ids: [301], routing_status: 'tracked_keyword' }]
        ]) {
          const r400 = await app.inject({ method: 'POST', url, headers: AUTH_HDR, payload });
          assert.deepEqual([r400.statusCode, r400.json().code], [400, 'CAMPAIGN_REQUIRED']);
        }
        for (const [url, payload] of [
          ['/api/keywords/intake', { keywords: ['oak bench'], folder_id: 7, run_serp: false, run_expansion: true, extract_newborn_pins: true }],
          ['/api/folders/7/items', { keywords: ['oak mirror'], run_serp: false, run_expansion: true, extract_newborn_pins: true }],
          ['/api/keywords/expansions/route', { expansion_ids: [301], routing_status: 'tracked_keyword', folder_id: 7, run_serp: false, run_expansion: true, extract_newborn_pins: true }]
        ]) {
          crossoverCache.set('ws:1:folder:7', { stale: true });
          const preEp = getWorkspaceScopeEpoch(1, 'keywords');
          const res = await app.inject({ method: 'POST', url, headers: AUTH_HDR, payload });
          const body = res.json();
          assert.deepEqual([res.statusCode, body.partial_dispatch, body.failed_pipeline, body.failed_newborn_run_id], [503, true, 'newborn_fleet', 955]);
          assert.deepEqual(body.dispatched_pipelines, ['keyword_fleet']);
          assert.ok(typeof body.intake_batch_id === 'string' && body.intake_batch_id.startsWith('intake_ws_1_'));
          assert.doesNotMatch(body.message, /ghp_secret/);
          assert.equal(crossoverCache.get('ws:1:folder:7'), undefined);
          assert.ok(getWorkspaceScopeEpoch(1, 'keywords') > preEp);
        }
      });
    } finally { await app.close(); }

    // S6-4: intake-orchestrator parses '0'/'false'/'FALSE' booleans cleanly
    const zeroDispatchSql = createMockSql((q, vals) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Camp 7', metadata: {} }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return JSON.parse(vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')) || '[]').map((x) => ({ id: 701, keyword: x.keyword, canonical_keyword: 'bool-check', category: 'General', metadata: {}, was_inserted: true }));
      return [];
    });
    const boolRes = await runModularKeywordIntake(zeroDispatchSql, { workspaceId: 1, folderId: 7, keywords: ['bool check'], run_expansion: '0', run_serp: 'FALSE', extract_newborn_pins: ' false ', env: {} });
    assert.deepEqual([boolRes.expansions_summary.enabled, boolRes.serp_results.length, boolRes.newborn_run], [false, 0, null]);
  });

  it('2. Seam 7: runs deterministic 35/35 async cache-epoch race & multi-scope invalidation matrix (S7-1..S7-6)', async () => {
    _resetCacheEpochsForTest();
    invalidateWorkspaceCaches(null);
    let passed = 0;
    const pass = (ok, label) => { assert.ok(ok, label); passed += 1; };

    // #1..#14: 4-step deterministic async races across all core registered caches (18-cache consolidated registry)
    for (const [cache, key, scope] of [
      [crossoverCache, 'ws:1:folder:5', 'folders'], [scopedTaxonomyCache, 'ws:1:folder:5:tax', 'taxonomy'],
      [scopedTaxonomyPinsCache, 'ws:1:folder:5:pins', 'taxonomy'], [scopedTaxonomyCache, 'ws:1:kw:9:tax', 'taxonomy'],
      [scopedTaxonomyPinsCache, 'ws:1:kw:9:pins', 'taxonomy'], [discoverCountsCache, 'ws:1:discover-counts:5:sql:1', 'newborn'],
      [folderForceRefreshCooldown, 'ws:1:folder:5', 'folders'], [trendsCache, 'oak_US', 'trends'],
      [relatedInterestsCache, 'oak_related', 'trends'], [typeaheadCache, 'oak_ta', 'typeahead'],
      [pulseMemoryCache, 'ws:1:pulse:all:24h:0', 'pulse'], [pulseForceRefreshCooldown, 'ws:1:pulse:all:24h:0', 'pulse'],
      [pinDossierCache, 'ws:1:pin:1001', 'pins'], [domainIntelligenceCache, 'ws:1:domain:a.com', 'domains'],
      [creatorIntelligenceCache, 'ws:1:creator:chef', 'creators'], [searchAutocompleteCache, 'ws:1:search:oak', 'search']
    ]) {
      const gate = mkDeferred();
      const staleP = cache.getOrFetch(key, async () => { await gate.promise; return { v: 'stale' }; });
      invalidateWorkspaceCaches(1, { scopes: [scope] });
      const freshVal = await cache.getOrFetch(key, async () => ({ v: 'fresh' }));
      gate.resolve();
      await staleP;
      pass(freshVal.v === 'fresh' && cache.get(key)?.v === 'fresh', `Race failed for scope=${scope}`);
    }

    // #18: S7-1 Workspace routing pre-await generation guard
    let wsRows = [{ id: 1, name: 'WS1' }];
    const wsGate = mkDeferred();
    let wsCalls = 0;
    const wsSql = createMockSql(() => { wsCalls += 1; return wsCalls === 1 ? wsGate.promise.then(() => wsRows) : wsRows; });
    const reqA = resolveActiveWorkspaceId(wsSql, { headers: { 'x-workspace-id': '1' } });
    wsRows = [{ id: 1, name: 'WS1' }, { id: 2, name: 'WS2' }];
    invalidateWorkspaceCache(wsSql);
    wsGate.resolve();
    await reqA;
    pass((await resolveActiveWorkspaceId(wsSql, { headers: { 'x-workspace-id': '2' } })) === 2 && wsCalls === 2, 'S7-1 workspace gen race');

    // #19 & #20: S7-2 foldersListCache & workspacesListCache isolation + 18-cache registry check
    foldersListCache.set('ws:1:list:default', [{ id: 1 }]);
    foldersListCache.set('ws:2:list:default', [{ id: 2 }]);
    invalidateWorkspaceCaches(1, { scopes: ['folders'] });
    pass(foldersListCache.get('ws:1:list:default') === undefined && foldersListCache.get('ws:2:list:default')?.[0]?.id === 2, 'S7-2a foldersListCache');

    workspacesListCache.set('all', [{ id: 1 }, { id: 2 }]);
    invalidateWorkspaceCaches(1, { scopes: ['workspaces'] });
    const regCaches = getWorkspaceCacheRegistryStats().caches;
    const core18 = [
      'crossoverCache', 'scopedTaxonomyCache', 'scopedTaxonomyPinsCache', 'discoverCountsCache',
      'folderForceRefreshCooldown', 'trendsCache', 'relatedInterestsCache', 'typeaheadCache',
      'pulseMemoryCache', 'pulseForceRefreshCooldown', 'pinDossierCache', 'domainIntelligenceCache', 'creatorIntelligenceCache',
      'searchAutocompleteCache', 'workspacesListCache', 'workspaceSettingsBootstrapCache', 'foldersListCache', 'folderDetailCache'
    ];
    pass(
      workspacesListCache.get('all') === undefined &&
      core18.every((k) => k in regCaches) &&
      !('folderTrendsCache' in regCaches) &&
      !('campaignTaxonomyCache' in regCaches) &&
      !('keywordTaxonomyCache' in regCaches),
      'S7-2b 18-cache registry'
    );

    // #21 & #22: S7-3 6h edgeCache keywords:hub evicted on 'taxonomy' & read-hit external epoch verification
    const edgeKey1 = buildCanonicalCacheKey('keywords:hub', { workspace_id: 1 });
    const edgeKey2 = buildCanonicalCacheKey('keywords:hub', { workspace_id: 2 });
    await getCachedOrFetch(edgeKey1, async () => ({ success: true, v: 'old_ws1' }), 21600000, 3600000);
    await getCachedOrFetch(edgeKey2, async () => ({ success: true, v: 'ws2_ok' }), 21600000, 3600000);
    invalidateWorkspaceCaches(1, { scopes: ['taxonomy'] });
    const edge1 = await getCachedOrFetch(edgeKey1, async () => ({ success: true, v: 'new_ws1' }), 21600000, 3600000);
    const edge2 = await getCachedOrFetch(edgeKey2, async () => ({ success: true, v: 'ws2_miss' }), 21600000, 3600000);
    pass(edge1.v === 'new_ws1' && edge2.v === 'ws2_ok', 'S7-3a edgeCache taxonomy expansion');

    const readHitCache = new TtlSingleflightCache({ maxEntries: 16, scopes: ['keywords', 'taxonomy'] });
    readHitCache.set('ws:1:kw:1', { v: 1 });
    bumpWorkspaceScopeEpoch(1, ['taxonomy']);
    pass(readHitCache.has('ws:1:kw:1') === false && readHitCache.get('ws:1:kw:1') === undefined, 'S7-3b read-hit epoch check');

    // #23 & #24: S7-4 trendsDbMemoryCache race + full-workspace flush evicts global caches & bumps global epochs
    const trGate = mkDeferred();
    let trCalls = 0;
    const trSql = createMockSql((q) => {
      if (/INSERT INTO trends_cache/i.test(q)) return [];
      trCalls += 1;
      const r = (v) => [{ payload: { v }, expires_at: new Date(Date.now() + 60000).toISOString() }];
      return trCalls === 1 ? trGate.promise.then(() => r('stale_tr')) : r('fresh_tr');
    });
    const trStaleP = getTrendsCacheEntry(trSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'cedar' });
    await setTrendsCacheEntry(trSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'cedar', payload: { v: 'fresh_tr' } });
    const trFresh = await getTrendsCacheEntry(trSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'cedar' });
    trGate.resolve();
    await trStaleP;
    const trFinal = await getTrendsCacheEntry(trSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'cedar' });
    pass(trFresh.payload.v === 'fresh_tr' && trFinal.payload.v === 'fresh_tr', 'S7-4a trendsDbMemoryCache race');

    trendsCache.set('g_term', { g: 1 });
    typeaheadCache.set('g_ta', { g: 1 });
    crossoverCache.set('ws:2:folder:9', { ws: 2 });
    const [preGTr, preGUrl, preW2F] = [getWorkspaceScopeEpoch(null, 'trends'), getWorkspaceScopeEpoch(null, 'url_saves'), getWorkspaceScopeEpoch(2, 'folders')];
    invalidateWorkspaceCaches(1);
    pass(
      trendsCache.get('g_term') === undefined && typeaheadCache.get('g_ta') === undefined &&
      getWorkspaceScopeEpoch(null, 'trends') > preGTr && getWorkspaceScopeEpoch(null, 'url_saves') > preGUrl &&
      crossoverCache.get('ws:2:folder:9')?.ws === 2 && getWorkspaceScopeEpoch(2, 'folders') === preW2F,
      'S7-4b full-workspace flush global caches + WS2 isolation'
    );

    // #25..#28: S7-5 bustDomainCaches cross-studio & sibling-WS invalidation + creators -> pinDossier
    pinDossierCache.set('ws:1:pin:777', { d: 'old' });
    crossoverCache.set('ws:1:folder:11', { d: 'old' });
    pulseMemoryCache.set('ws:1:pulse:all:24h:0', { d: 'old' });
    domainIntelligenceCache.set('ws:2:domain:shared.com', { d: 'old_ws2' });
    const ws2DomEdge = buildCanonicalCacheKey('domains:leaderboard', { workspace_id: 2 });
    await getCachedOrFetch(ws2DomEdge, async () => ({ success: true, v: 'old_ws2_edge' }), 21600000, 0);
    await bustDomainCaches(1);
    pass(pinDossierCache.get('ws:1:pin:777') === undefined, 'S7-5a pinDossier');
    pass(crossoverCache.get('ws:1:folder:11') === undefined && pulseMemoryCache.get('ws:1:pulse:all:24h:0') === undefined, 'S7-5b crossover+pulse');
    pass(domainIntelligenceCache.get('ws:2:domain:shared.com') === undefined && (await getCachedOrFetch(ws2DomEdge, async () => ({ success: true, v: 'fresh_ws2_edge' }), 21600000, 0)).v === 'fresh_ws2_edge', 'S7-5c WS2 domains+edge');
    pinDossierCache.set('ws:1:pin:888', { c: 'old' });
    invalidateWorkspaceCaches(1, { scopes: ['creators'] });
    pass(pinDossierCache.get('ws:1:pin:888') === undefined, 'S7-5d creators->pinDossier');

    // #29..#35: S7-6 multi-scope epoch vectors + trends-client + trends-interest + trends-service + urlSaves + pulseCooldown
    const vecCache = new TtlSingleflightCache({ maxEntries: 16, scopes: ['pins', 'domains'] });
    bumpWorkspaceScopeEpoch(1, ['domains']);
    bumpWorkspaceScopeEpoch(1, ['domains']);
    pass(vecCache.set('ws:1:pin:55', { ok: 1 }, { epochSnapshot: vecCache.captureEpochSnapshot('ws:1:pin:55') }) !== null, 'S7-6a vector valid write');
    const [snapPre, snapObj] = [vecCache.captureEpochSnapshot('ws:1:pin:56'), getCacheEpochSnapshot(1)];
    bumpWorkspaceScopeEpoch(1, ['pins']);
    pass(vecCache.set('ws:1:pin:56', { bad: 1 }, { epochSnapshot: snapPre }) === null && vecCache.set('ws:1:pin:56', { bad: 2 }, { expectedEpoch: snapObj }) === null, 'S7-6b vector stale rejection');

    clearTrendsTermImagesCache();
    const tiGate = mkDeferred();
    let tiCalls = 0;
    const tiStaleP = fetchTrendsTermImages('oak vase', 'US', { readCache: async () => (++tiCalls === 1 ? tiGate.promise.then(() => ['https://i.pinimg.com/736x/old.jpg']) : ['https://i.pinimg.com/736x/new.jpg']) });
    invalidateWorkspaceCaches(1, { scopes: ['trends'] });
    const tiFresh = await fetchTrendsTermImages('oak vase', 'US', { readCache: async () => ['https://i.pinimg.com/736x/new.jpg'] });
    tiGate.resolve();
    await tiStaleP;
    const tiCheck = await fetchTrendsTermImages('oak vase', 'US', { readCache: async () => ['https://i.pinimg.com/736x/miss.jpg'] });
    pass(tiFresh[0].endsWith('new.jpg') && tiCheck[0].endsWith('new.jpg'), 'S7-6c trends-client readCache race');

    clearInterestVolumeCachesForTest();
    const intGate = mkDeferred();
    const intJson = (name) => new Response(JSON.stringify({ resource_response: { data: { id: '9001', name, internal_search_count: 500 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    const intStaleP = fetchPinterestInterestTaxonomyOutcome('cedar mug', { fetchImpl: async () => { await intGate.promise; return intJson('STALE_INT'); } });
    invalidateWorkspaceCaches(1, { scopes: ['taxonomy'] });
    const intFresh = await fetchPinterestInterestTaxonomyOutcome('cedar mug', { fetchImpl: async () => intJson('FRESH_INT') });
    intGate.resolve();
    await intStaleP;
    const intCheck = await fetchPinterestInterestTaxonomyOutcome('cedar mug', { fetchImpl: async () => { throw new Error('must hit cache'); } });
    pass(intFresh.data?.name === 'FRESH_INT' && intCheck.data?.name === 'FRESH_INT', 'S7-6d trends-interest race');

    const velGate = mkDeferred();
    let velReq = 0;
    await withMockedGlobalFetch(async () => {
      velReq += 1;
      if (velReq === 1) { await velGate.promise; return new Response(JSON.stringify([{ term: 'rattan lamp', counts: [10, 10, 10, 10, 10] }]), { status: 200, headers: { 'content-type': 'application/json' } }); }
      return new Response(JSON.stringify([{ term: 'rattan lamp', counts: [10, 20, 30, 40, 80] }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }, async () => {
      const vStaleP = fetchPinterestBatchVelocity('rattan lamp', ['rattan lamp'], 'US');
      invalidateWorkspaceCaches(1, { scopes: ['trends'] });
      const vFresh = await fetchPinterestBatchVelocity('rattan lamp', ['rattan lamp'], 'US');
      velGate.resolve();
      await vStaleP;
      const vAfter = await fetchPinterestBatchVelocity('rattan lamp', ['rattan lamp'], 'US');
      pass(vFresh.get('rattan lamp')?.counts.at(-1) === 80 && vAfter.get('rattan lamp')?.counts.at(-1) === 80, 'S7-6e trends-service batch velocity race');
    });

    const urlGate = mkDeferred();
    let urlReq = 0;
    await withMockedGlobalFetch(async () => {
      urlReq += 1;
      if (urlReq === 1) { await urlGate.promise; return new Response('receiveCount({"url":"https://example.com/a","count":11})', { status: 200 }); }
      return new Response('receiveCount({"url":"https://example.com/a","count":99})', { status: 200 });
    }, async () => {
      const ac = new AbortController();
      const uStaleP = fetchUrlGlobalSaves('https://example.com/a', { signal: ac.signal });
      invalidateWorkspaceCaches(1);
      const uFresh = await fetchUrlGlobalSaves('https://example.com/a', { signal: ac.signal });
      urlGate.resolve();
      await uStaleP;
      const uAfter = await fetchUrlGlobalSaves('https://example.com/a', { signal: ac.signal });
      pass(Boolean(getWorkspaceCacheRegistryStats().caches.urlSavesMemoryCache) && uFresh.count === 99 && uAfter.count === 99, 'S7-6f urlSavesMemoryCache race');
    });

    const pGate = mkDeferred();
    let pCalls = 0;
    const pSql = createMockSql(() => (++pCalls === 1 ? pGate.promise.then(() => []) : []));
    const pStaleP = getGlobal24hPulseService(pSql, { ENFORCE_COOLDOWN: '1' }, { workspaceId: 1, folderId: 'all', window: '24h', refresh: true });
    bumpWorkspaceScopeEpoch(1, ['domains']);
    pGate.resolve();
    await pStaleP;
    pass(pulseForceRefreshCooldown.has('ws:1:pulse:all:24h:0') === false, 'S7-6g pulseForceRefreshCooldown external epoch');

    assert.equal(passed, 34, `Expected deterministic 34/34 cache-epoch suite pass, got ${passed}/34`);
    _resetCacheEpochsForTest();
  });

  it('3. Seam 6: verifies hoisted intake modal & SERP navigation guards in real node:vm (S6-1..S6-4)', async () => {
    assert.match(getKeywordsIntakeModalHtml(), /:disabled="intakeSubmitting"/);
    assert.match(getKeywordsPageHtml(), /isCreateFolderModalOpen[\s\S]*z-\[60\][\s\S]*stopImmediatePropagation\(\)/);

    const posted = [];
    const expGates = [];
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('/api/keywords/intake')) { posted.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ success: true, keywords: [{ id: 301, keyword: 'rustic vase' }] }) }; }
      if (u.startsWith('/api/keywords/typeahead')) {
        const g = mkDeferred();
        expGates.push({ signal: init.signal, gate: g });
        const term = new URL('http://x' + u).searchParams.get('q');
        await g.promise;
        return { ok: true, status: 200, json: async () => ({ suggestions: [term + ' idea'] }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) };
    };

    let abortGatesCalls = 0;
    const selectedHistory = [];
    const ctx = vm.runInNewContext(`({
      activeFolderId: 12, defaultSerpTopN: 25, isIntakeModalOpen: false, isCreateFolderModalOpen: false,
      intakeSubmitting: false, intakeExpansionLoading: false, intakeExpansionCandidates: [{ key: 'old', term: 'stale' }],
      intakeExpansionSourceTab: 'trends', viewModeLevel: 'serp_studio', activeKeywordQuery: 'oak table',
      isDetailsLoading: false, keywords: [{ id: 10, keyword: 'oak table' }],
      selectedKeyword: { id: 10, keyword: 'oak table' }, selectedKeywordDetails: { current_pins: [] },
      appSettings: {
        default_serp_top_n: 40, pin_graph_rules: { auto_trigger_enabled: true },
        extraction_targets: { search: { enabled: false }, boards: { enabled: true }, idea_page: { enabled: true }, related_pins: { enabled: true }, home_feed: { enabled: true } }
      },
      intakeForm: { keywordsText: 'in-flight', folder_id: '12', country: 'US', serp_top_n: 25, trackingMode: 'newborn_and_serp', run_expansion: true, extract_newborn_pins: true, enable_related_pins: false, surfaces: {} },
      _reqGates: {},
      _getReqGate(name) { if (!this._reqGates[name]) this._reqGates[name] = { seq: 0, next() { const s = ++this.seq; return { isCurrent: () => this.seq === s, signal: null }; } }; return this._reqGates[name]; },
      _abortKeywordScopedGates() {}, _recomputePinScopes() {},
      getApiUrl: (p) => p, showToast: () => {}, fetchKeywords: async () => {}, fetchFolders: async () => {},
      ${getKeywordsClientIntakeMembers()},
      ${getKeywordsClientSerpMembers()}
    })`, { window: { apiFetch: mockFetch, history: { pushState() {} } }, fetch: mockFetch, URLSearchParams, AbortController });
    ctx._abortKeywordScopedGates = () => { abortGatesCalls += 1; };

    // S6-1a: purged trackNewKeyword + submitKeywordIntake blocked mid-submit without mutating intakeForm
    assert.equal(ctx.trackNewKeyword, undefined);
    ctx.intakeSubmitting = true;
    await ctx.submitKeywordIntake();
    assert.deepEqual([ctx.intakeForm.keywordsText, posted.length], ['in-flight', 0]);

    // S6-2: closeIntakeModal blocked mid-submit OR while Create Campaign child modal is open
    ctx.isIntakeModalOpen = true;
    ctx.closeIntakeModal(); assert.equal(ctx.isIntakeModalOpen, true);
    ctx.intakeSubmitting = false; ctx.isCreateFolderModalOpen = true;
    ctx.closeIntakeModal(); assert.equal(ctx.isIntakeModalOpen, true);
    ctx.isCreateFolderModalOpen = false;
    ctx.closeIntakeModal(); assert.equal(ctx.isIntakeModalOpen, false);

    // S6-1b & S6-4: openIntakeModal resets candidates/tab & applies workspace settings
    ctx.openIntakeModal('first');
    assert.deepEqual([ctx.intakeExpansionCandidates.length, ctx.intakeExpansionSourceTab], [0, 'all']);
    const modalSnap = { serp_top_n: ctx.intakeForm.serp_top_n, enable_related_pins: ctx.intakeForm.enable_related_pins, surfaces: { ...ctx.intakeForm.surfaces } };
    assert.deepEqual(modalSnap, { serp_top_n: 40, enable_related_pins: true, surfaces: { search: false, idea_page: true, boards: true, related_pins: true, home_feed: true } });

    // S6-3a: 404 untracked trend click preserves activeKeywordQuery & defers gate aborts
    ctx.activeKeywordQuery = 'oak table'; ctx.isIntakeModalOpen = false;
    await ctx.loadKeywordBySlugOrText('untracked-trend', true, true);
    assert.deepEqual([ctx.activeKeywordQuery, abortGatesCalls, ctx.isIntakeModalOpen, ctx.intakeForm.keywordsText], ['oak table', 0, true, 'untracked trend']);

    // S6-3b: Tracking untracked /keywords/:slug via submitKeywordIntake rehydrates selectedKeyword
    ctx.selectedKeyword = { id: null, keyword: 'rustic vase' };
    ctx.selectKeyword = async (kw) => { selectedHistory.push(kw); ctx.selectedKeyword = kw; };
    ctx.intakeForm.keywordsText = 'rustic vase';
    await ctx.submitKeywordIntake();
    assert.deepEqual([ctx.selectedKeyword.id, selectedHistory.at(-1)?.id], [301, 301]);

    // S6-4: Overlapping previewIntakeExpansions aborts stale AbortController & discards late results
    ctx.intakeForm.keywordsText = 'slow seed'; const pSlow = ctx.previewIntakeExpansions();
    ctx.intakeForm.keywordsText = 'fast seed'; const pFast = ctx.previewIntakeExpansions();
    assert.equal(expGates[0].signal.aborted, true);
    expGates[1].gate.resolve(); await pFast;
    assert.deepEqual(Array.from(ctx.intakeExpansionCandidates, (c) => c.term), ['fast seed idea']);
    expGates[0].gate.resolve(); await pSlow;
    assert.deepEqual(Array.from(ctx.intakeExpansionCandidates, (c) => c.term), ['fast seed idea']);
  });

  it('4. Track B Decision 4A: atomic create_folder + source_cluster_id, 0-orphan rollback, chained waiting_for_serp & 1-POST basket', async () => {
    const mkAtomicSql = (fid, runId, kwId) => createMockSql((q, vals) => {
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
      if (/FROM newborn_settings\b/i.test(q)) return [{ workspace_id: 2, settings_json: {} }];
      if (/FROM newborn_keyword_clusters\b/i.test(q)) return [{ id: 88, workspace_id: 2, seed_keyword: 'linen chair' }];
      if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: fid, workspace_id: 2, name: 'Cluster Camp', serp_top_n: 30, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, source_cluster_id: 88, pin_graph_rules: {}, metadata: {} }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return JSON.parse(vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')) || '[]').map((x, i) => ({ id: kwId + i, keyword: x.keyword, canonical_keyword: x.keyword.replace(/\s+/g, '-'), category: 'General', metadata: {}, was_inserted: true }));
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: runId, workspace_id: 2, run_type: 'discovery', status: 'waiting_for_serp', execution_mode: 'fleet', shards_total: 20 }];
      return [];
    });
    const ghUrls = [];
    const atomicSql = mkAtomicSql(404, 977, 600);
    const chainedRes = await withMockedGlobalFetch(async (url) => { ghUrls.push(String(url)); return new Response(null, { status: 204 }); }, () => runModularKeywordIntake(atomicSql, {
      workspaceId: 2, create_folder: { name: 'Cluster Camp', serp_top_n: 30 }, source_cluster_id: 88,
      keywords: ['linen chair'], execution_mode: 'fleet', run_serp: true, run_expansion: false, extract_newborn_pins: true, env: GH_ENV
    }));
    assert.deepEqual([chainedRes.folder_id, chainedRes.folder_created, chainedRes.source_cluster_id, chainedRes.newborn_run.status, chainedRes.newborn_run.chained], [404, true, 88, 'waiting_for_serp', true]);
    assert.equal(ghUrls.length, 1);
    assert.match(ghUrls[0], /keyword-intelligence-velocity\.yml/);
    assert.ok(atomicSql.calls.some((c) => /INSERT INTO keyword_folders[\s\S]*source_cluster_id/i.test(c.sql) && c.values.includes(88)));
    assert.ok(atomicSql.calls.some((c) => /FROM newborn_cluster_keywords/i.test(c.sql) && c.values.includes(88)), 'batchRegisterKeywords must thread clusterId into newborn_cluster_keywords inheritance');
    assert.ok(atomicSql.calls.some((c) => /UPDATE keyword_expansions/i.test(c.sql) && /IS DISTINCT FROM/i.test(c.sql)));
    assert.ok(atomicSql.calls.some((c) => /INSERT INTO newborn_runs[\s\S]*chained_after_intake_batch_id/i.test(c.sql) && c.values.includes('waiting_for_serp')));

    const failSql = mkAtomicSql(405, 978, 610);
    await assert.rejects(() => withMockedGlobalFetch(
      async () => new Response('dispatch down', { status: 503 }),
      () => runModularKeywordIntake(failSql, { workspaceId: 2, create_folder: { name: 'Orphan Guard' }, keywords: ['orphan kw'], execution_mode: 'fleet', run_serp: true, extract_newborn_pins: true, env: GH_ENV })
    ), (e) => e?.status === 503);
    assert.ok(failSql.calls.some((c) => /DELETE FROM keyword_folders/i.test(c.sql) && c.values.includes(405)));
    assert.ok(failSql.calls.some((c) => /DELETE FROM newborn_runs[\s\S]*waiting_for_serp/i.test(c.sql) && c.values.includes(978)));

    const basketReqs = [];
    const basketCtx = vm.runInNewContext(`({
      clusterBasket: ['linen chair'], selectedClusterKeywords: [], campaignModalKeywords: ['linen chair'],
      campaignModalFromBasket: true, isSubmittingBasketCampaign: false, basketCampaignModalOpen: true,
      selectedCountry: 'US', capsuleMode: 'smart_compound', relatedAutoTriggerEnabled: false,
      activeCluster: { id: 88, seed_keyword: 'linen chair', keywords: [{ keyword: 'linen chair' }] },
      workspaceSettings: { default_serp_top_n: 25, execution_mode: 'fleet' },
      basketCampaignForm: { mode: 'new', newName: 'Atomic Basket', existingFolderId: '', serpTopN: 30, trackTopNDaily: true, extractNewbornPins: true, surfaces: { search: true, idea_page: true, boards: true, related_pins: false, home_feed: false } },
      decodeText: (s) => String(s || ''), toast: () => {}, loadFoldersList: async () => {},
      apiJson: async (url, init) => { basketReqs.push({ url, body: JSON.parse(init.body) }); return { data: { success: true, folder_id: 501, folder_created: true } }; },
      ${getNewbornClientBasketJs()}
    })`, { basketReqs, window: { PAE: { emitCampaignCountsUpdated() {} } } });
    await basketCtx.submitBasketToCampaign();
    assert.deepEqual([basketReqs.length, basketReqs[0].url, basketReqs[0].body.create_folder?.name, basketReqs[0].body.source_cluster_id, basketReqs[0].body.run_expansion], [1, '/api/keywords/intake', 'Atomic Basket', 88, false]);
  });
});
