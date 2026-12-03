/**
 * tests/05-keywords-campaigns-crossover.test.mjs
 *
 * Pure behavioral suite for keyword settings/quotas, SERP analytics & null-safe
 * opportunity scoring, shared-keyword & shared-SERP-tombstone 409 guards,
 * campaign folders CRUD, pruning & crossover accounting parity, workspace-scoped
 * cache eviction, cluster seed IDORs + Snowflake validation + ascending UNNEST,
 * campaign tracked pins / graph seeds isolation, typeahead & visual lens caching,
 * batch global saves rate limiting (trusted request.ip / socket fallback), and
 * multi-entity autocomplete.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  clampSerpQuota,
  clampSerpTopN,
  computePagesForQuota,
  resolveEffectiveSerpQuota,
  updateAppSettings,
  updateKeywordSettings,
  addKeyword,
  resolveKeywordBySlug
} from '../src/modules/keywords/settings.mjs';
import {
  VALID_EXPANSION_SOURCE_TYPES,
  formatCapsuleTerm,
  extractRankedGuidesFromSearchResponse,
  persistSearchRankedGuides,
  persistInterestExpansions,
  persistTypeaheadExpansions,
  persistTrendsExpansions,
  listKeywordExpansions,
  routeKeywordExpansions
} from '../src/modules/keywords/expansion-engine.mjs';
import {
  getTrendsCacheEntry,
  setTrendsCacheEntry,
  purgeExpiredTrendsCache
} from '../src/modules/keywords/trends-cache.mjs';
import { runModularKeywordIntake } from '../src/modules/keywords/intake-orchestrator.mjs';
import {
  resolvePinVerifiedAgeDays,
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  planSeedDedupAndReuse,
  autoSeedQualifyingPinsForGraph
} from '../src/modules/related-pins/rule-evaluator.mjs';
import {
  normalizeHeadersToPlainObject,
  stripAllCookiesFromHeaders,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone
} from '../src/modules/newborn/cookie-router.mjs';
import {
  calculateMedian,
  extractPinTitle,
  calculateKeywordIntelligenceSummary
} from '../src/modules/keywords/analytics.mjs';
import {
  assertKeywordInWorkspace,
  computeVacuumOpportunityScore,
  slimSerpPinMetadata,
  sanitizeKeywordWireUrl,
  getKeywordDisplacedPins,
  ignoreAndRemoveSerpPin
} from '../src/modules/keywords/displaced-and-tombstones.mjs';
import {
  listKeywords,
  getKeywordPins,
  getKeywordSERPComparison,
  getPinDeepDossier,
  fetchVisualSearchLens
} from '../src/modules/keywords/serp-dossier-service.mjs';
import { ensureFolderKeywordsLinkedTx } from '../src/modules/keywords/campaign-enrollment.mjs';
import { listFolderCreatorsWithDiscovery } from '../src/modules/keywords/folders-creators.mjs';
import {
  queryActiveSerp,
  queryCampaignTrackedPins,
  queryVaultAndVacuum
} from '../src/modules/pulse/pulse-queries.mjs';
import { mergePinIntoMap } from '../src/modules/pulse/pulse-normalizers.mjs';
import {
  formatPinSummary,
  buildCreatorBreakouts,
  assemblePulsePayload
} from '../src/modules/pulse/pulse-payload-builder.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { buildPreparedSerpPins } from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { stageSerpNewbornDualCapture } from '../src/modules/keywords/serp-crawler-post.mjs';
import { runKeywordFleetConsolidate } from '../scripts/keyword-fleet.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { runStage0KeywordExpansions } from '../scripts/lib/keyword-fleet-expansion.mjs';
import {
  resolveKeywordCampaignSwitches,
  resolveStage0ExpansionConfig,
  fetchActiveSerpKeywords,
  fetchActiveVelocityKeywords
} from '../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import {
  runFolderPinPartitionMode,
  runSingleKeywordPartitionMode
} from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { markCampaignPinGraphSeedStatus } from '../scripts/lib/cluster-intel-campaign.mjs';
import { detectEngineProvenance } from '../scripts/lib/cluster-intel-scoring.mjs';
import {
  extractCreatorAndLinkMeta,
  normalizeCandidateGraphEdge,
  upsertCandidateGraphEdges
} from '../src/modules/related-pins/graph-writer.mjs';
import {
  calculateFolderCrossover
} from '../src/modules/keywords/folders-crossover.mjs';
import {
  buildFolderCrossoverMatrix
} from '../src/modules/keywords/folders-crossover-builders.mjs';
import { invalidateFolderCache } from '../src/lib/cache-registry.mjs';
import {
  normalizeFolderMetadata,
  cleanExternalDomain,
  isLinklessVacuumDomain,
  extractAuthenticRowGains
} from '../src/modules/keywords/folders-crossover-helpers.mjs';
import {
  isAliveFolderCreatorRow,
  getFolder,
  createFolder,
  updateFolder,
  getPruningCandidates,
  pruneFolderPins
} from '../src/modules/keywords/folders-crud.mjs';
import {
  PINTEREST_FANOUT_CONCURRENCY,
  clearInterestVolumeCaches,
  normalizeTrendCountry,
  fetchPinterestInterestVolume,
  fetchPinterestTrendsPopularPins,
  fetchPinterestTrends,
  fetchKeywordRelatedInterests
} from '../src/modules/keywords/trends-service.mjs';
import { fetchKeywordTypeahead } from '../src/modules/keywords/typeahead.mjs';
import {
  getOrFetchVisualSearchMatches,
  getCachedVisualSearchMatches
} from '../src/modules/keywords/visual-lens-cache.mjs';
import { bulkCreateClusterSeedsService } from '../src/modules/related-pins/seed-writer.mjs';
import {
  listCampaignTrackedPins,
  addCampaignTrackedPins,
  addCampaignPinGraphSeeds
} from '../src/modules/workspaces/tracking.mjs';
import {
  AUTOCOMPLETE_MIN_CHARS,
  AUTOCOMPLETE_MAX_QUERY_LEN,
  normalizeAutocompleteQuery,
  resolveKeywordUrl,
  resolveCreatorUrl,
  parseRequestedTypes,
  searchMultiEntityAutocomplete
} from '../src/modules/search/autocomplete-service.mjs';
import {
  BATCH_GLOBAL_SAVES_MAX_KEYS,
  _resetBatchGlobalSavesRateLimit,
  _getBatchGlobalSavesRateStoreStats,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit
} from '../src/routes/urls-global-saves.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

describe('05. Keyword Quotas, SERP Analytics, Typeahead & Visual Lens Cache', () => {
  it('computes SERP quotas, median velocity, null-safe opportunity score, country allowlist, and vacuum scores', () => {
    assert.equal(clampSerpQuota(5000), 2000);
    assert.equal(clampSerpQuota(3), 10);
    assert.equal(computePagesForQuota(125), 5);
    assert.equal(resolveEffectiveSerpQuota({ keywordTargetPins: 100, appSettings: { serp_pin_quota: 50 } }), 100);

    assert.equal(calculateMedian([10, 40, 20]), 20);
    assert.equal(extractPinTitle({ title: 'Crispy Air Fryer Potatoes' }), 'Crispy Air Fryer Potatoes');

    // NULL save_count must NEVER coerce to 0 and falsely pass low-saves opportunity criteria
    const nullSummary = calculateKeywordIntelligenceSummary([
      { pin_id: '1', rank_position: 1, save_count: null, repin_count: 200, daily_save_velocity: 10, domain: 'blog-a.com' },
      { pin_id: '2', rank_position: 2, save_count: null, repin_count: 100, daily_save_velocity: 5, domain: 'blog-b.com' },
      { pin_id: '3', rank_position: 3, save_count: 500, repin_count: 100, daily_save_velocity: 5, domain: 'blog-c.com' }
    ]);
    assert.equal(nullSummary.unique_domains_count, 3);
    assert.equal(nullSummary.opportunity.score, 0, 'NULL save_count must never coerce to 0');
    assert.equal(nullSummary.opportunity.opportunity_score, 0);

    // Trend country allowlist prevents query parameter injection
    assert.equal(normalizeTrendCountry('us'), 'US');
    assert.equal(normalizeTrendCountry('US&days=99999'), null);
    assert.equal(normalizeTrendCountry('../etc'), null);

    const vacScore = computeVacuumOpportunityScore({
      displaced_count: 6,
      displaced_top10_count: 3,
      avg_velocity: 18,
      linkless_ratio: 0.5
    });
    assert.ok(Number.isFinite(vacScore) && vacScore >= 0);
    assert.ok(PINTEREST_FANOUT_CONCURRENCY >= 1);
    clearInterestVolumeCaches();
  });

  it('caches typeahead by term+count with cloned arrays and evicts visual-lens inflight on sync throw while retaining seed_pin', async () => {
    let typeaheadFetches = 0;
    const fakeFetch = async (url) => {
      typeaheadFetches += 1;
      const decoded = decodeURIComponent(String(url));
      const requestedCount = decoded.includes('"count":6') ? 6 : 10;
      const allItems = Array.from({ length: 10 }, (_, i) => ({ query: `pasta dish ${i + 1}`, type: 'query' }));
      return new Response(JSON.stringify({
        resource_response: {
          data: { items: allItems.slice(0, requestedCount) }
        }
      }), { status: 200 });
    };
    const r6 = await fetchKeywordTypeahead('wave6typeaheadtest', { count: 6, fetchImpl: fakeFetch });
    const r10 = await fetchKeywordTypeahead('wave6typeaheadtest', { count: 10, fetchImpl: fakeFetch });
    assert.equal(r6.suggestions.length, 6);
    assert.equal(r10.suggestions.length, 10);
    assert.equal(typeaheadFetches, 2, 'Distinct count values must not collide in typeahead cache');
    r6.suggestions.push({ query: 'mutated' });
    const r6Again = await fetchKeywordTypeahead('wave6typeaheadtest', { count: 6, fetchImpl: fakeFetch });
    assert.equal(r6Again.suggestions.length, 6, 'Typeahead cache must return cloned results');

    let savedVisualRow = null;
    const visualSql = createMockSql((q, vals) => {
      if (/INSERT INTO pin_visual_search_cache/i.test(q)) {
        savedVisualRow = { matches: JSON.parse(vals[1]), created_at: new Date(), expires_at: new Date(Date.now() + 3600_000) };
        return [];
      }
      if (/SELECT matches/i.test(q)) {
        return savedVisualRow ? [savedVisualRow] : [];
      }
      return [];
    });
    await assert.rejects(
      () => getOrFetchVisualSearchMatches(visualSql, '888000111222', () => { throw new Error('sync_boom'); }),
      /sync_boom/
    );
    const okVisual = await getOrFetchVisualSearchMatches(visualSql, '888000111222', async () => ({
      success: true,
      matches: [{ pin_id: '111' }],
      seed_pin: { pin_id: '888000111222', title: 'Seed Title' }
    }));
    assert.equal(okVisual.matches.length, 1);
    const cachedVisual = await getCachedVisualSearchMatches(visualSql, '888000111222');
    assert.equal(cachedVisual.seed_pin?.title, 'Seed Title');
  });
});

describe('05. Campaign Folder Crossover Accounting Parity, Cache Isolation & Tracking Isolation', () => {
  it('preserves Folder 13 accounting parity (active + vault + tracked_only === total_unique_pins), rejects missing workspaceId with 400, and isolates folder cache eviction per workspace', async () => {
    const meta = normalizeFolderMetadata('{"status":"active","pause_crawlers":false}');
    assert.equal(meta.status, 'active');
    assert.equal(cleanExternalDomain('https://www.amazon.com/dp/B0123'), 'amazon.com');
    assert.equal(cleanExternalDomain('https://www.pinterest.com/pin/123'), '');
    assert.equal(isLinklessVacuumDomain('uploaded by user'), true);
    assert.equal(isLinklessVacuumDomain('etsy.com'), false);

    const safeNum = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
    const gains = extractAuthenticRowGains({
      delta_saves_24h: 35,
      gains_5d: 140,
      gains_7d: 210,
      gains_10d: 260,
      gains_15d: 320
    }, safeNum);
    assert.equal(gains.gains_24h, 35);
    assert.equal(gains.gains_7d, 210);

    assert.equal(isAliveFolderCreatorRow({ monthly_reach: 12000, profile_views: 50000 }), true);
    assert.equal(isAliveFolderCreatorRow({ monthly_reach: 0, profile_views: 0, is_synced: true }), false);

    const emptySql = createMockSql(() => []);
    const pinRows = [];
    for (let i = 1; i <= 20; i++) {
      pinRows.push({
        pin_id: String(700000000000 + i),
        title: `Active Pin ${i}`,
        domain: 'blog-a.com',
        save_count: 100 + i,
        repin_count: 40 + i,
        delta_saves_24h: 5,
        daily_save_velocity: 5,
        is_tracked_pin: false,
        rankings: [{ keyword_id: 1, keyword: 'cranberry sauce', rank_position: i, is_displaced: false }]
      });
    }
    for (let i = 1; i <= 23; i++) {
      pinRows.push({
        pin_id: String(710000000000 + i),
        title: `Tracked Newborn Pin ${i}`,
        domain: 'uploaded by user',
        save_count: 500 + i,
        repin_count: 250 + i,
        delta_saves_24h: 45,
        daily_save_velocity: 45,
        is_tracked_pin: true,
        is_newborn_tracked: true,
        rankings: []
      });
    }

    const matrix = await buildFolderCrossoverMatrix({
      sql: emptySql,
      folder: { id: 13, workspace_id: 1, name: 'cranberry sauce', created_at: '2026-11-26T00:00:00Z' },
      folderKeywords: [{ keyword_id: 1, keyword: 'cranberry sauce' }],
      totalKeywords: 1,
      pinRows,
      displacedRows: [],
      capsuleRows: [],
      repinWindowRows: [],
      workspaceId: 1,
      pulseAnalyticsPromise: Promise.resolve({ trendsLoaded: 0, trendsResults: [] })
    });

    assert.equal(matrix._crossover_schema_v, 7);
    assert.equal(matrix.summary.active_pins_count, 20);
    assert.equal(matrix.summary.vault_pins_count, 0);
    assert.equal(matrix.summary.tracked_only_pins_count, 23);
    assert.equal(
      matrix.summary.active_pins_count + matrix.summary.vault_pins_count + matrix.summary.tracked_only_pins_count,
      matrix.summary.total_unique_pins
    );
    assert.equal(matrix.domain_monopoly, undefined, 'Dead domain_monopoly array must remain deleted');

    await assert.rejects(
      () => calculateFolderCrossover(emptySql, 13, {}),
      (err) => err?.status === 400
    );

    let ws1Fetches = 0;
    let ws2Fetches = 0;
    const cacheSql = createMockSql((q, vals) => {
      if (q.includes('FROM keyword_folders')) {
        const wid = Number(vals[1]);
        if (wid === 1) ws1Fetches += 1;
        if (wid === 2) ws2Fetches += 1;
        return [{ id: 8813, workspace_id: wid, name: `WS${wid} Folder`, created_at: '2026-11-26T00:00:00Z' }];
      }
      return [];
    });

    invalidateFolderCache(8813, 1);
    invalidateFolderCache(8813, 2);
    await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 1 });
    await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 2 });
    assert.equal(ws1Fetches, 1);
    assert.equal(ws2Fetches, 1);

    invalidateFolderCache(null, 2);
    await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 1 });
    await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 2 });
    assert.equal(ws1Fetches, 1, 'Workspace 1 folder cache entry must remain warm when invalidating Workspace 2');
    assert.equal(ws2Fetches, 2, 'Workspace 2 folder cache entry must be evicted');
    invalidateFolderCache(8813, 1);
    invalidateFolderCache(8813, 2);

    const pruneSql = createMockSql(() => [
      { keyword_id: 101, pin_id: '999888777666555', save_count: 1, is_displaced: true }
    ]);
    const candidates = await getPruningCandidates(pruneSql, 10, { scope: 'displaced', maxSaves: 5 });
    assert.equal(candidates.length, 1);
  });

  it('enforces workspace isolation for campaign_tracked_pins and campaign_pin_graph_seeds (with real pinIds insert)', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 10, workspace_id: 2, name: 'WS2 Folder' }];
      }
      if (q.includes('INSERT INTO campaign_tracked_pins')) {
        return [{ pin_id: '123456789012345' }];
      }
      if (q.includes('FROM campaign_tracked_pins ctp')) {
        return [{ pin_id: '123456789012345', folder_id: 10, workspace_id: 2, source_type: 'newborn' }];
      }
      if (q.includes('INSERT INTO campaign_pin_graph_seeds')) {
        return [{ seed_pin_id: '123456789012345', source_type: 'manual', status: 'queued' }];
      }
      return [];
    });

    const added = await addCampaignTrackedPins(sql, {
      folderId: 10,
      workspaceId: 2,
      pinIds: ['123456789012345'],
      sourceType: 'newborn'
    });
    assert.equal(added.added, 1);

    const listed = await listCampaignTrackedPins(sql, { folderId: 10, workspaceId: 2 });
    assert.equal(listed.length, 1);

    const seeds = await addCampaignPinGraphSeeds(sql, {
      folderId: 10,
      workspaceId: 2,
      pinIds: ['123456789012345']
    });
    assert.equal(seeds.added, 1);
    const seedInsert = sql.calls.find((c) => c.sql.includes('INSERT INTO campaign_pin_graph_seeds'));
    assert.ok(seedInsert, 'addCampaignPinGraphSeeds must execute INSERT INTO campaign_pin_graph_seeds');
    assert.ok(seedInsert.values.includes(10) && seedInsert.values.includes(2), 'Must bind folderId=10 and workspaceId=2');
  });
});

describe('05. Shared-Keyword / SERP-Tombstone 409 Guards & Cluster Seed Tenant Isolation', () => {
  it('enforces B1 workspace-scoped resolveKeywordBySlug, B2 apply_to_all/409 KEYWORD_SHARED, pruneFolderPins workspaceId forwarding, and 409 SERP_TOMBSTONE_SHARED', async () => {
    // B1: resolveKeywordBySlug(autoCreate=true) scopes SELECT by workspace & links folder atomically
    const b1Sql = createMockSql((q, vals) => {
      if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
        const wid = vals[vals.length - 1];
        return Number(wid) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
      }
      if (q.includes('SELECT id') && q.includes('FROM keyword_folders') && q.includes('WHERE workspace_id =')) {
        return Number(vals[0]) === 2 ? [{ id: 202 }] : [];
      }
      if (q.includes('INSERT INTO tracked_keywords')) {
        return [{ id: 101, keyword: 'ws1 soup' }];
      }
      return [];
    });
    const ws2Resolved = await resolveKeywordBySlug(b1Sql, 'ws1-soup', true, { workspaceId: 2 });
    assert.equal(ws2Resolved.id, 101);
    assert.ok(
      b1Sql.calls.some((c) => c.sql.includes('FROM tracked_keywords tk') && c.sql.includes('kf.workspace_id =') && c.values.includes(2))
    );
    assert.ok(
      b1Sql.calls.some((c) => c.sql.includes('INSERT INTO keyword_folder_items') && c.values.includes(202) && c.values.includes(101))
    );

    // POST /api/keywords/sync with WS2 lacking a folder -> 400
    const noFolderSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
        return Number(vals[vals.length - 1]) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
      }
      return [];
    });
    const noFolderApp = makeTestApp({ sql: noFolderSql });
    try {
      const syncWs2Res = await noFolderApp.inject({
        method: 'POST',
        url: '/api/keywords/sync',
        headers: {
          'x-api-key': TEST_API_KEY,
          'x-workspace-id': '2',
          'content-type': 'application/json'
        },
        payload: { slug: 'ws1-soup' }
      });
      assert.equal(syncWs2Res.statusCode, 400);
    } finally {
      await noFolderApp.close();
    }

    // B2: apply_to_all excludes shared keywords; updateKeywordSettings & /api/keywords/status return 409 KEYWORD_SHARED (while retired /api/keywords/toggle returns 404)
    const b2Sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('FROM workspace_settings')) return [];
      if (q.includes('other_workspace_count')) return [{ owned: true, other_workspace_count: 1 }];
      if (q.includes('FROM keyword_serp_positions')) return [{ pin_id: '123456789012' }];
      return [];
    });
    await updateAppSettings(b2Sql, { max_serp_pins: 100, apply_to_all: true }, { workspaceId: 1 });
    const updateKw = b2Sql.calls.find((c) => c.sql.includes('UPDATE tracked_keywords'));
    const updateKsp = b2Sql.calls.find((c) => c.sql.includes('UPDATE keyword_serp_positions'));
    assert.ok(updateKw.sql.includes('kf.workspace_id =') && updateKw.sql.includes('kf2.workspace_id <>'));
    assert.ok(updateKsp.sql.includes('kf.workspace_id =') && updateKsp.sql.includes('kf2.workspace_id <>'));

    await assert.rejects(
      () => updateKeywordSettings(b2Sql, 101, { target_pin_count: 50 }, { workspaceId: 1 }),
      (err) => err?.status === 409 && err?.code === 'KEYWORD_SHARED'
    );

    const b2App = makeTestApp({ sql: b2Sql });
    try {
      const retiredToggleRes = await b2App.inject({
        method: 'POST',
        url: '/api/keywords/toggle',
        headers: {
          'x-api-key': TEST_API_KEY,
          'x-workspace-id': '1',
          'content-type': 'application/json'
        },
        payload: { id: 101, is_active: false }
      });
      assert.equal(retiredToggleRes.statusCode, 404, 'Retired POST /api/keywords/toggle must return 404');

      const statusSharedRes = await b2App.inject({
        method: 'POST',
        url: '/api/keywords/status',
        headers: {
          'x-api-key': TEST_API_KEY,
          'x-workspace-id': '1',
          'content-type': 'application/json'
        },
        payload: { id: 101, is_active: false }
      });
      assert.equal(statusSharedRes.statusCode, 409);
      assert.equal(statusSharedRes.json().error, 'KEYWORD_SHARED');

      // SERP tombstone 409 on direct service, DELETE /api/keywords/:id/pins/:pinId, and POST /api/folders/:id/prune-pins
      await assert.rejects(
        () => ignoreAndRemoveSerpPin(b2Sql, { keywordId: 101, pinId: '1098245059167667976', workspaceId: 1 }),
        (err) => err?.status === 409 && err?.code === 'SERP_TOMBSTONE_SHARED'
      );

      const delSerp409 = await b2App.inject({
        method: 'DELETE',
        url: '/api/keywords/44/pins/123456789012',
        headers: {
          'x-api-key': TEST_API_KEY,
          'x-workspace-id': '2'
        }
      });
      assert.equal(delSerp409.statusCode, 409);
      assert.equal(delSerp409.json().error, 'SERP_TOMBSTONE_SHARED');
    } finally {
      await b2App.close();
    }

    // pruneFolderPins forwards workspaceId=3 into assertKeywordInWorkspace
    const kwWorkspaceChecks = [];
    const pruneForwardSql = createMockSql((q, vals) => {
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
        kwWorkspaceChecks.push({ workspaceId: Number(vals[0]), keywordId: Number(vals[2]) });
        return [{ owned: true, other_workspace_count: 0 }];
      }
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 12, workspace_id: 3, name: 'WS3 Folder' }];
      if (/FROM keyword_folder_items i/i.test(q)) {
        return [{ keyword_id: 99, pin_id: '555000111222', save_count: 0, repin_count: 0, daily_save_velocity: 0 }];
      }
      if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ keyword_id: 99, pin_id: '555000111222' }];
      return [];
    });
    const pruneOut = await pruneFolderPins(pruneForwardSql, 12, { dry_run: 'false', max_saves: 1 }, { workspaceId: 3 });
    assert.equal(pruneOut.pruned_count, 1);
    assert.ok(kwWorkspaceChecks.some((c) => c.keywordId === 99 && c.workspaceId === 3));

    // POST /api/folders/7/prune-pins surfaces 409 SERP_TOMBSTONE_SHARED
    const sharedFolderPruneSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Shared Folder', workspace_id: 2, metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) return [{ keyword_id: 10, pin_id: '900100200300' }];
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      return [];
    });
    const folderPruneApp = makeTestApp({ sql: sharedFolderPruneSql });
    try {
      const folderPruneConflict = await folderPruneApp.inject({
        method: 'POST',
        url: '/api/folders/7/prune-pins',
        headers: {
          'x-api-key': TEST_API_KEY,
          'x-workspace-id': '2',
          'content-type': 'application/json'
        },
        payload: { dry_run: false, max_saves: 0 }
      });
      assert.equal(folderPruneConflict.statusCode, 409);
      assert.equal(folderPruneConflict.json().error, 'SERP_TOMBSTONE_SHARED');
    } finally {
      await folderPruneApp.close();
    }
  });

  it('scopes keyword_ignored_pins with all-workspaces tombstone guard in crawlKeywordSERP and kip.workspace_id = kfi.workspace_id across all 4 folder consolidation queries in keyword-fleet (P1-2)', async () => {
    const kid = 4242;
    const waitPromises = [];
    const serpSql = createMockSql((q) => {
      if (/UPDATE tracked_keywords/i.test(q) && /RETURNING id/i.test(q)) {
        return [{ id: kid }];
      }
      if (/SELECT id, keyword, target_pin_count/i.test(q) && /FROM tracked_keywords/i.test(q)) {
        return [{
          id: kid,
          keyword: 'autumn soup recipes',
          target_pin_count: 10,
          crawl_pages_limit: 1,
          is_active: true,
          metadata: {},
          top_pin_id: null,
          top_pin_title: null,
          top_pin_image: null,
          avg_daily_velocity: 0,
          last_crawled_at: null
        }];
      }
      return [];
    });

    const mockSearchResults = Array.from({ length: 10 }, (_, idx) => ({
      id: String(810000000001 + idx),
      type: 'pin',
      title: `Autumn Soup Pin ${idx + 1}`,
      description: 'Hearty seasonal soup recipe',
      link: `https://soupblog${idx + 1}.example.com/recipe-${idx + 1}`,
      domain: `soupblog${idx + 1}.example.com`,
      aggregated_pin_data: { aggregated_stats: { saves: 250 + idx * 10, done: 5 } },
      repin_count: 50 + idx,
      images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${idx + 1}.jpg`, width: 1000, height: 1500 } },
      pinner: { username: `chef_${idx + 1}` }
    }));

    const crawlResult = await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({
        resource_response: {
          bookmark: '-end-',
          data: {
            results: mockSearchResults,
            rankedGuides: []
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      () => crawlKeywordSERP(serpSql, kid, {
        workspaceId: 2,
        max_serp_pins: 10,
        crawl_pages: 1,
        skip_top_enrich: true,
        disableGlobalCookieFallback: true,
        cookie: '_pinterest_sess=test_ws2_session_cookie_value',
        enable_serp_harvest: true,
        ctx: { waitUntil: (p) => waitPromises.push(p) }
      })
    );
    await Promise.allSettled(waitPromises);
    assert.equal(crawlResult.success, true);
    assert.equal(crawlResult.crawled_pins, 10);

    const prefetchCall = serpSql.calls.find(
      (c) => c.sql.includes('SELECT DISTINCT kip.pin_id') && c.sql.includes('FROM keyword_ignored_pins kip')
    );
    assert.ok(prefetchCall, 'crawlKeywordSERP must execute workspace-aware ignoredPinRows pre-fetch');
    const prefetchWsMatch = prefetchCall.sql.match(/kip\.workspace_id = \$(\d+)/);
    assert.ok(prefetchWsMatch, 'Pre-fetch must scope orphan-keyword tombstones by kip.workspace_id');
    assert.equal(prefetchCall.values[Number(prefetchWsMatch[1]) - 1], 2);
    assert.ok(
      prefetchCall.sql.includes('JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id') &&
      prefetchCall.sql.includes('kip_a.workspace_id = kf_a.workspace_id') &&
      prefetchCall.sql.includes('kip_a.pin_id = kip.pin_id'),
      'Pre-fetch must enforce all-tracking-workspaces tombstone guard via kip_a.workspace_id = kf_a.workspace_id'
    );

    const insertSerpCall = serpSql.calls.find((c) => c.sql.includes('INSERT INTO keyword_serp_positions'));
    assert.ok(insertSerpCall, 'crawlKeywordSERP must execute INSERT INTO keyword_serp_positions');
    const insertWsMatch = insertSerpCall.sql.match(/kip\.workspace_id = \$(\d+)/);
    assert.ok(insertWsMatch, 'INSERT INTO keyword_serp_positions must bind effectiveWorkspaceId on kip.workspace_id');
    assert.equal(insertSerpCall.values[Number(insertWsMatch[1]) - 1], 2);
    assert.ok(
      insertSerpCall.sql.includes('JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id') &&
      insertSerpCall.sql.includes('kip_a.workspace_id = kf_a.workspace_id') &&
      insertSerpCall.sql.includes('kip_a.pin_id = u.pin_id'),
      'INSERT INTO keyword_serp_positions must enforce all-tracking-workspaces tombstone guard on u.pin_id'
    );

    const displaceSerpCall = serpSql.calls.find(
      (c) => c.sql.includes('UPDATE keyword_serp_positions SET') && c.sql.includes('is_displaced = TRUE')
    );
    assert.ok(displaceSerpCall, 'crawlKeywordSERP must execute displacement UPDATE keyword_serp_positions');
    const displaceWsMatch = displaceSerpCall.sql.match(/kip\.workspace_id = \$(\d+)/);
    assert.ok(displaceWsMatch, 'Displacement UPDATE must bind effectiveWorkspaceId on kip.workspace_id');
    assert.equal(displaceSerpCall.values[Number(displaceWsMatch[1]) - 1], 2);
    assert.ok(
      displaceSerpCall.sql.includes('JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id') &&
      displaceSerpCall.sql.includes('kip_a.workspace_id = kf_a.workspace_id') &&
      displaceSerpCall.sql.includes('kip_a.pin_id = keyword_serp_positions.pin_id'),
      'Displacement UPDATE must enforce all-tracking-workspaces tombstone guard on keyword_serp_positions.pin_id'
    );

    const fleetSql = createMockSql((q) => {
      if (q.includes('SELECT id, name, description') && q.includes('FROM keyword_folders')) {
        return [{ id: 14, name: 'WS2 Cluster', description: 'Workspace 2 folder', workspace_id: 2 }];
      }
      if (q.includes('SELECT kfi.keyword_id, ump.daily_save_velocity')) {
        return [{ keyword_id: 501, daily_save_velocity: 22 }];
      }
      if (q.includes('COUNT(DISTINCT ksp.pin_id)::int as pin_count')) {
        return [{
          id: 501,
          keyword: 'autumn soup',
          category: 'Food',
          avg_daily_velocity: 22,
          last_crawled_at: '2026-11-30T00:00:00Z',
          pin_count: 10
        }];
      }
      if (q.includes('AS total_unique_pins')) {
        return [{
          total_unique_pins: 10,
          active_pins: 8,
          displaced_vault: 1,
          tracked_only_pins: 1,
          dead_pins: 0,
          total_catalog_saves: 1500
        }];
      }
      if (q.includes('WITH folder_active_pool')) {
        return [{
          pin_id: '810000000001',
          title: 'Soup Pin',
          image_url: null,
          daily_save_velocity: 22,
          save_count: 500,
          domain: 'soupblog.example.com'
        }];
      }
      return [];
    });

    const consolidateOut = await runKeywordFleetConsolidate({
      sql: fleetSql,
      env: { MODE: 'folder_pin_partition', FOLDER_ID: '14' }
    });
    assert.equal(consolidateOut.mode, 'folder_pin_partition');
    assert.equal(consolidateOut.skipped, false);

    const kipFleetCalls = fleetSql.calls.filter((c) => c.sql.includes('keyword_ignored_pins'));
    assert.equal(kipFleetCalls.length, 4, 'Folder consolidation must execute all 4 keyword_ignored_pins-guarded queries');
    for (const call of kipFleetCalls) {
      assert.ok(
        call.sql.includes('kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id'),
        `Every folder consolidation query must scope keyword_ignored_pins by kip.workspace_id = kfi.workspace_id: ${call.sql.slice(0, 120)}`
      );
      assert.ok(call.values.includes(14), 'Every folder consolidation query must bind folderId=14');
    }
  });

  it('enforces bulkCreateClusterSeedsService workspace ownership guard, UMP stub ordering before campaign_pin_graph_seeds, and ascending-sorted deduplicated UNNEST', async () => {
    // 1. UMP stub inserted before campaign_pin_graph_seeds + ascending deduplicated UNNEST + WHERE NOT EXISTS cross-workspace guard
    const seedOps = [];
    const seedSql = createMockSql((q, vals) => {
      if (/INSERT INTO cluster_seeds/i.test(q)) {
        seedOps.push({ table: 'cluster_seeds', sql: q, vals });
        return [
          { pin_id: '111111111111', label: 'A', is_competitor: false, last_crawled_at: null },
          { pin_id: '555555555555', label: 'M', is_competitor: false, last_crawled_at: null },
          { pin_id: '999999999999', label: 'Z', is_competitor: false, last_crawled_at: null }
        ];
      }
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        seedOps.push({ table: 'universal_master_pins', sql: q, vals });
        return [];
      }
      if (/INSERT INTO campaign_pin_graph_seeds/i.test(q)) {
        seedOps.push({ table: 'campaign_pin_graph_seeds', sql: q, vals });
        return [];
      }
      return [];
    });

    const created = await bulkCreateClusterSeedsService(
      seedSql,
      [
        { pin_id: '999999999999', label: 'Z', is_competitor: false },
        { pin_id: '111111111111', label: 'A', is_competitor: false },
        { pin_id: '555555555555', label: 'M', is_competitor: false },
        { pin_id: '111111111111', label: 'A-dup', is_competitor: false }
      ],
      { folderId: 7, workspaceId: 1 }
    );
    assert.equal(created.length, 3);
    assert.equal(seedOps[0].table, 'cluster_seeds');
    assert.ok(
      seedOps[0].sql.includes('WHERE NOT EXISTS') && seedOps[0].sql.includes('cpgs.workspace_id <>'),
      'cluster_seeds upsert must preserve cross-workspace WHERE NOT EXISTS ownership guard'
    );
    assert.equal(seedOps[1].table, 'universal_master_pins');
    assert.ok(
      seedOps[1].sql.includes('first_discovered_pillar') &&
      seedOps[1].sql.includes('first_discovered_at') &&
      seedOps[1].sql.includes('last_scraped_at'),
      'universal_master_pins stub must use valid columns'
    );
    assert.equal(seedOps[2].table, 'campaign_pin_graph_seeds');
    assert.deepEqual(seedOps[1].vals[0], ['111111111111', '555555555555', '999999999999']);
    assert.deepEqual(seedOps[2].vals[2], ['111111111111', '555555555555', '999999999999']);
    assert.equal(seedOps[2].vals[0], 7);
    assert.equal(seedOps[2].vals[1], 1);

    // 2. When a seed already belongs to another workspace (0 rows returned by guarded upsert), falls back to SELECT existing rows
    const sharedSeedSql = createMockSql((q) => {
      if (/INSERT INTO cluster_seeds/i.test(q)) return [];
      if (/SELECT pin_id, label, is_competitor, last_crawled_at/i.test(q) && /FROM cluster_seeds/i.test(q)) {
        return [{ pin_id: '555000000001', label: 'WS1 Existing Seed', is_competitor: true, last_crawled_at: null }];
      }
      return [];
    });
    const sharedOut = await bulkCreateClusterSeedsService(
      sharedSeedSql,
      [{ pin_id: '555000000001', label: 'WS2 Attempted Overwrite', is_competitor: false }],
      { folderId: 13, workspaceId: 2 }
    );
    assert.equal(sharedOut.length, 1);
    assert.equal(sharedOut[0].label, 'WS1 Existing Seed');
    assert.ok(
      sharedSeedSql.calls.some((c) => c.sql.includes('INSERT INTO campaign_pin_graph_seeds') && c.values.includes(13) && c.values.includes(2)),
      'Must still link campaign_pin_graph_seeds for caller workspace/folder'
    );
  });
});

describe('05. Multi-Entity Autocomplete & Batch Global Saves Rate Limiter', () => {
  it('validates autocomplete query parsing, URL resolvers, and workspace-scoped folder search', async () => {
    assert.ok(AUTOCOMPLETE_MIN_CHARS >= 1);
    assert.ok(AUTOCOMPLETE_MAX_QUERY_LEN >= 64);
    const norm = normalizeAutocompleteQuery('  Chicken Dinner  ');
    assert.equal(norm.lower, 'chicken dinner');
    assert.match(resolveKeywordUrl({ keyword: 'chicken dinner' }), /\/keywords\/chicken-dinner/);
    assert.match(resolveCreatorUrl('@chef_test'), /chef_test/);
    assert.ok(parseRequestedTypes('keywords,folders').has('folders'));

    const sql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders kf')) {
        return [{ id: 5, name: 'Chicken Dinner', color: '#E11D48', icon: 'folder', keyword_count: 3 }];
      }
      return [];
    });
    const out = await searchMultiEntityAutocomplete(sql, { query: 'chicken', types: 'folders', workspaceId: 1 });
    assert.equal(out.entities.folders.length, 1);
    assert.equal(out.entities.folders[0].type, 'folder');
    assert.equal(out.counts.folders, 1);
  });

  it('rejects forged API keys and buckets batch-global-saves rate limits on trusted request.ip / socket.remoteAddress ignoring spoofed cf-connecting-ip & X-Forwarded-For', () => {
    assert.ok(BATCH_GLOBAL_SAVES_MAX_KEYS >= 20);
    _resetBatchGlobalSavesRateLimit();

    const forgedCheck = verifySameOriginBrowserOrApiRequest(
      { url: 'https://app.hymum.com/api/urls/batch-global-saves', headers: new Headers({ 'x-api-key': 'forged-key' }) },
      { API_SECRET_KEY: 'real-secret' }
    );
    assert.equal(forgedCheck.allowed, false);

    const validKeyCheck = verifySameOriginBrowserOrApiRequest(
      { url: 'https://app.hymum.com/api/urls/batch-global-saves', headers: new Headers({ 'x-api-key': 'real-secret' }) },
      { API_SECRET_KEY: 'real-secret' }
    );
    assert.equal(validKeyCheck.allowed, true);

    const sessionModeCheck = verifySameOriginBrowserOrApiRequest(
      { authMode: 'session', url: '/api/urls/batch-global-saves', headers: new Headers() },
      { NODE_ENV: 'production', API_SECRET_KEY: 'real-secret' }
    );
    assert.equal(sessionModeCheck.allowed, true);

    const sameOriginOk = verifySameOriginBrowserOrApiRequest(
      {
        headers: {
          host: 'app.hymum.com',
          origin: 'https://app.hymum.com',
          'sec-fetch-site': 'same-origin'
        },
        fullUrl: 'https://app.hymum.com/api/urls/batch-global-saves',
        url: '/api/urls/batch-global-saves'
      },
      { NODE_ENV: 'production', API_SECRET_KEY: 'secret-key-123' }
    );
    assert.equal(sameOriginOk.allowed, true);

    // Trusted request.ip buckets cleanly and ignores spoofed cf-connecting-ip and X-Forwarded-For headers
    const now = 1_700_000_000_000;
    for (let i = 0; i < 3; i++) {
      const res = enforceBatchGlobalSavesRateLimit(
        {
          ip: '203.0.113.5',
          socket: { remoteAddress: '127.0.0.1' },
          headers: new Headers({
            'cf-connecting-ip': `198.51.100.${i + 1}`,
            'x-forwarded-for': `192.0.2.${i + 1}`
          })
        },
        now + i,
        3,
        50
      );
      assert.equal(res.limited, false);
    }
    const spoofedCfHeader = enforceBatchGlobalSavesRateLimit(
      {
        ip: '203.0.113.5',
        socket: { remoteAddress: '127.0.0.1' },
        headers: new Headers({
          'cf-connecting-ip': '198.51.100.99',
          'x-forwarded-for': '192.0.2.99'
        })
      },
      now + 10,
      3,
      50
    );
    assert.equal(spoofedCfHeader.limited, true, 'Same trusted request.ip must share one bucket ignoring spoofed cf-connecting-ip & X-Forwarded-For');

    // Socket remoteAddress fallback when request.ip is absent ignores spoofed cf-connecting-ip & X-Forwarded-For
    for (let i = 0; i < 3; i++) {
      enforceBatchGlobalSavesRateLimit(
        {
          socket: { remoteAddress: '192.0.2.42' },
          headers: new Headers({
            'cf-connecting-ip': `198.51.100.${20 + i}`,
            'x-forwarded-for': `198.51.100.${20 + i}`
          })
        },
        now + 20 + i,
        3,
        50
      );
    }
    const socketBlocked = enforceBatchGlobalSavesRateLimit(
      {
        socket: { remoteAddress: '192.0.2.42' },
        headers: new Headers({
          'cf-connecting-ip': '198.51.100.250',
          'x-forwarded-for': '198.51.100.250'
        })
      },
      now + 30,
      3,
      50
    );
    assert.equal(socketBlocked.limited, true, 'Socket remoteAddress fallback must ignore spoofed cf-connecting-ip & X-Forwarded-For');
    assert.ok(_getBatchGlobalSavesRateStoreStats().size >= 2);
    _resetBatchGlobalSavesRateLimit();
  });
});

describe('05. Phase 4A Zero-Cookie Expansion, Intake Orchestrator, Smart Pin-Graph Rules & Campaign Controls', () => {
  it('formats guided search capsules deterministically, persists all 4 expansion sources, caches trends, enforces ZERO_COOKIE typeahead & uncapped ideas_pivots', async () => {
    assert.ok(VALID_EXPANSION_SOURCE_TYPES.includes('serp_capsule'));
    assert.ok(VALID_EXPANSION_SOURCE_TYPES.includes('pin_graph_capsule'));
    assert.equal(formatCapsuleTerm('air fryer chicken', { display: 'chicken recipes' }, 'smart_compound'), 'air fryer chicken recipes');
    assert.equal(formatCapsuleTerm('high protein', { display: 'quick dinner' }, 'smart_compound'), 'high protein quick dinner');
    assert.equal(formatCapsuleTerm('air fryer chicken', { display: 'chicken recipes' }, 'raw_capsule'), 'chicken recipes');

    const extracted = extractRankedGuidesFromSearchResponse({
      data: {
        rankedGuides: [
          { term: 'crispy', display: 'Crispy', score: 0.9, dominant_color: '#112233' },
          { term: 'garlic', display: 'Garlic', score: 0.8 }
        ]
      }
    });
    assert.equal(extracted.length, 2);
    assert.equal(extracted[0].term, 'crispy');

    const expSql = createMockSql((q) => {
      if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'air fryer crispy' }];
      if (/FROM keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'air fryer crispy', source_type: 'serp_capsule', routing_status: 'suggested' }];
      if (/UPDATE keyword_expansions/i.test(q)) return [{ id: 1 }];
      if (/FROM trends_cache/i.test(q)) return [{ payload: { success: true, term: 'pasta' }, updated_at: new Date(), expires_at: new Date(Date.now() + 60000) }];
      if (/DELETE FROM trends_cache/i.test(q)) return [{ cache_kind: 'term_trends' }];
      return [];
    });

    const gRes = await persistSearchRankedGuides(expSql, { workspaceId: 1, folderId: 5, seedKeywordId: 10, seedTerm: 'air fryer', guides: extracted });
    assert.equal(gRes.upserted_count, 1);
    const iRes = await persistInterestExpansions(expSql, { workspaceId: 1, seedTerm: 'air fryer', relatedInterests: [{ name: 'air fryer salmon' }], ideasPivots: [{ name: 'air fryer veggies' }] });
    assert.equal(iRes.upserted_count, 1);
    const tRes = await persistTypeaheadExpansions(expSql, { workspaceId: 1, seedTerm: 'air fryer', suggestions: [{ query: 'air fryer potatoes' }] });
    assert.equal(tRes.upserted_count, 1);
    const trRes = await persistTrendsExpansions(expSql, { workspaceId: 1, seedTerm: 'air fryer', items: [{ term: 'air fryer wings', expansion_score: 88 }] });
    assert.equal(trRes.upserted_count, 1);

    const listedExp = await listKeywordExpansions(expSql, { workspaceId: 1, sourceType: 'serp_capsule' });
    assert.equal(listedExp.length, 1);
    const routedExp = await routeKeywordExpansions(expSql, { workspaceId: 1, folderId: 5, expansionIds: [1], routingStatus: 'dismissed' });
    assert.equal(routedExp.updated_count, 1);

    await setTrendsCacheEntry(expSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'pasta', payload: { success: true, term: 'pasta' } });
    const tcHit = await getTrendsCacheEntry(expSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'pasta' });
    assert.equal(tcHit.hit, true);
    const purgedCount = await purgeExpiredTrendsCache(expSql);
    assert.equal(purgedCount, 1);

    // Typeahead must send pin_types: ['pins'] and ZERO cookie/x-csrftoken headers
    let capturedTaUrl = '';
    let capturedTaHeaders = {};
    const taOut = await fetchKeywordTypeahead('airfryerphase4a', {
      fetchImpl: async (url, init) => {
        capturedTaUrl = decodeURIComponent(String(url));
        capturedTaHeaders = init?.headers || {};
        return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'air fryer chicken' }] } } }), { status: 200 });
      }
    });
    assert.equal(taOut.success, true);
    assert.ok(capturedTaUrl.includes('"pin_types":["pins"]'), 'Typeahead must request pin_types: ["pins"]');
    const lowerHeaderKeys = Object.keys(capturedTaHeaders).map((k) => k.toLowerCase());
    assert.ok(!lowerHeaderKeys.includes('cookie') && !lowerHeaderKeys.includes('x-csrftoken'), 'Typeahead must be strict ZERO_COOKIE');

    // InterestResource ideas_pivots must NOT be capped at 8 or 12
    const eighteenRelated = Array.from({ length: 18 }, (_, i) => ({
      name: `Pasta Variation ${i + 1}`,
      url_name: `pasta-variation-${i + 1}`,
      id: String(9000 + i)
    }));
    const eighteenPivots = Array.from({ length: 18 }, (_, i) => ({
      pivot_display_text: `Style ${i + 1}`,
      pivot_full_name: `Pasta Style ${i + 1}`,
      pivot_url: `/ideas/pasta-style-${i + 1}/${8000 + i}/`
    }));
    clearInterestVolumeCaches();
    const interestOut = await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({
        resource_response: {
          data: {
            id: '777',
            name: 'Uncapped Pasta Test',
            internal_search_count: 50000,
            seo_related_interests: eighteenRelated,
            ideas_klp_pivots: eighteenPivots
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      () => fetchPinterestInterestVolume('uncapped pasta test')
    );
    assert.equal(interestOut.seo_related_interests.length, 18, 'seo_related_interests must not be capped at 12');
    assert.equal(interestOut.ideas_pivots.length, 18, 'ideas_pivots must not be capped at 8');
  });

  it('enforces cookie-router ZERO_COOKIE hygiene (strips cookie + x-csrftoken) and maps all 5 zero-cookie endpoints', () => {
    const cleaned = stripAllCookiesFromHeaders({
      Cookie: '_pinterest_sess=secret',
      'X-CSRFToken': 'deadbeef1234',
      'x-csrftoken': 'lower1234',
      Accept: 'application/json'
    });
    assert.equal(cleaned.Cookie, undefined);
    assert.equal(cleaned['X-CSRFToken'], undefined);
    assert.equal(cleaned['x-csrftoken'], undefined);
    assert.equal(cleaned.Accept, 'application/json');

    for (const [hint, url] of [
      ['user_activity_pins', 'https://www.pinterest.com/resource/UserActivityPinsResource/get/'],
      ['boards_resource', 'https://www.pinterest.com/resource/BoardsResource/get/'],
      ['board_feed', 'https://www.pinterest.com/resource/BoardFeedResource/get/'],
      ['board_sections', 'https://www.pinterest.com/resource/BoardSectionsResource/get/'],
      ['advanced_typeahead', 'https://www.pinterest.com/resource/AdvancedTypeaheadResource/get/']
    ]) {
      assert.equal(ENDPOINT_BOUNDARY_RULES[hint]?.zone, 'zero_cookie', `${hint} boundary rule must be zero_cookie`);
      assert.equal(ENDPOINT_BOUNDARY_RULES[hint]?.strictZeroCookie, true, `${hint} must enforce strictZeroCookie`);
      const resolved = resolveUrlCookieZone(url, hint);
      assert.equal(resolved?.zone, 'zero_cookie', `${url} must route as zero_cookie`);
      assert.equal(resolved?.strictZeroCookie, true, `${url} must enforce strictZeroCookie`);
    }
  });

  it('evaluates Smart Related Pins rules (age + saves + repins + match_mode + linkless) and reuses fresh seeds within 14d skipping HTTP', async () => {
    const recentIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const oldIso = new Date(Date.now() - 60 * 86_400_000).toISOString();
    assert.ok(resolvePinVerifiedAgeDays({ created_at_pinterest: recentIso }) <= 6);

    const rules = mergeCampaignPinGraphRules(
      { auto_trigger_enabled: true, min_saves: 100, min_repins: 200, max_pin_age_days: 30, match_mode: 'any', linkless_only: false, seed_dedup_days: 14 },
      { min_saves: 150 }
    );
    assert.equal(rules.min_saves, 150);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111222', save_count: 160, repin_count: 10, created_at_pinterest: recentIso }, rules), true);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111223', save_count: 160, repin_count: 10, created_at_pinterest: oldIso }, rules), false);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111224', save_count: 160, repin_count: 10, created_at_pinterest: recentIso }, { ...rules, match_mode: 'all' }), false);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111225', save_count: 160, repin_count: 250, created_at_pinterest: recentIso, domain: 'blog.com' }, { ...rules, linkless_only: true }), false);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111226', save_count: 160, repin_count: 250, created_at_pinterest: recentIso, domain: 'uploaded by user' }, { ...rules, linkless_only: true }), true);

    const dedupSql = createMockSql((q) => {
      if (/WITH seed_history/i.test(q)) {
        return [{ pin_id: '111111111111', last_crawled_at: new Date().toISOString() }];
      }
      if (/FROM candidate_graph_nodes/i.test(q)) {
        return [
          { candidate_pin_id: '900000000001', seed_pin_id: '111111111111', saves: 320, repins: 240, pin_created_at: recentIso, domain: 'uploaded by user', is_linkless: true },
          { candidate_pin_id: '900000000002', seed_pin_id: '111111111111', saves: 5, repins: 2, pin_created_at: recentIso, domain: 'blog.com', is_linkless: false }
        ];
      }
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) return [{ pin_id: '900000000001' }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '222222222222', label: 'Pin 222222222222', is_competitor: false, last_crawled_at: null }];
      return [];
    });

    const plan = await planSeedDedupAndReuse(dedupSql, {
      workspaceId: 1,
      folderId: 7,
      seedPins: [{ pin_id: '111111111111' }, { pin_id: '222222222222' }],
      rules
    });
    assert.deepEqual(plan.fresh_seeds_to_reuse.map((s) => s.pin_id), ['111111111111']);
    assert.deepEqual(plan.seeds_to_crawl.map((s) => s.pin_id), ['222222222222']);
    assert.deepEqual(plan.qualified_reused_pin_ids, ['900000000001']);
    assert.equal(plan.linked_campaign_count, 1);

    const skippedRes = await autoSeedQualifyingPinsForGraph(dedupSql, {
      workspaceId: 1, folderId: 7,
      pins: [{ pin_id: '222222222222', save_count: 400, repin_count: 300, created_at_pinterest: recentIso }],
      workspaceRules: { auto_trigger_enabled: false },
      forceTrigger: false
    });
    assert.equal(skippedRes.triggered, false);

    const triggeredRes = await autoSeedQualifyingPinsForGraph(dedupSql, {
      workspaceId: 1, folderId: 7,
      pins: [{ pin_id: '222222222222', save_count: 400, repin_count: 300, created_at_pinterest: recentIso }],
      workspaceRules: { auto_trigger_enabled: false },
      forceTrigger: true
    });
    assert.equal(triggeredRes.triggered, true);
    assert.equal(triggeredRes.related_pins_status.enabled, true);
  });

  it('supports nullable serp_top_n inheritance, campaign switches, and modular POST /api/keywords/intake with related_pins_status', async () => {
    assert.equal(clampSerpTopN(null, 20, { allowNull: true }), null);
    assert.equal(clampSerpTopN(250, 20), 100);
    assert.equal(clampSerpTopN(2, 20), 5);

    const folderSql = createMockSql((q) => {
      if (/INSERT INTO keyword_folders/i.test(q)) {
        return [{ id: 33, name: 'Test Campaign', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: false, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/UPDATE keyword_folders/i.test(q)) {
        return [{ id: 33, name: 'Test Campaign', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      return [];
    });
    const createdFolder = await createFolder(folderSql, { name: 'Test Campaign', workspaceId: 1, serp_top_n: null, newborn_crawl_enabled: false });
    assert.equal(createdFolder.serp_top_n, null);
    assert.equal(createdFolder.newborn_crawl_enabled, false);
    const updatedFolder = await updateFolder(folderSql, 33, { workspaceId: 1, serp_top_n: null, serp_crawl_enabled: false });
    assert.equal(updatedFolder.serp_crawl_enabled, false);

    const intakeSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 33, name: 'Test Campaign', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: { min_saves: 120 }, metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, default_serp_top_n: 25, pin_graph_rules: { auto_trigger_enabled: false, min_saves: 100, min_repins: 200, max_pin_age_days: 30, match_mode: 'any', linkless_only: false, max_pages: 20, seed_dedup_days: 14 } }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 701, keyword: 'matcha pancakes', category: 'Food', target_pin_count: 25 }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 701 }];
      return [];
    });

    const intakeOut = await runModularKeywordIntake(intakeSql, {
      workspaceId: 1,
      folderId: 33,
      keywords: ['Matcha Pancakes'],
      category: 'Food',
      run_expansion: false,
      run_serp: false,
      run_newborn: false,
      enable_related_pins: true
    });
    assert.equal(intakeOut.success, true);
    assert.equal(intakeOut.effective_serp_top_n, 25);
    assert.equal(intakeOut.keywords.length, 1);
    assert.equal(intakeOut.related_pins_status.enabled, true);
    assert.equal(intakeOut.related_pins_status.min_saves, 120);

    // Post-SERP Newborn Dual Capture stages qualifying fresh Top-N SERP pins with outlier_ratio
    const dualCaptureCalls = [];
    const dualSql = createMockSql((q, vals) => {
      dualCaptureCalls.push({ sql: q, vals });
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) return [{ pin_id: '777000000001' }];
      return [];
    });
    const dualRes = await stageSerpNewbornDualCapture(dualSql, {
      workspaceId: 1,
      folderId: 33,
      keywordId: 701,
      keywordText: 'matcha pancakes',
      pins: [
        {
          pin_id: '777000000001',
          save_count: 250,
          repin_count: 80,
          created_at_pinterest: new Date(Date.now() - 4 * 86_400_000).toISOString(),
          metadata: { pinner: { follower_count: 100 } }
        },
        {
          pin_id: '777000000002',
          save_count: 500,
          repin_count: 100,
          created_at_pinterest: new Date(Date.now() - 120 * 86_400_000).toISOString(),
          metadata: { pinner: { follower_count: 100 } }
        }
      ],
      appSettings: { max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0 }
    });
    assert.equal(dualRes.staged_count, 1);
    const newbornInsert = dualCaptureCalls.find((c) => c.sql.includes('INSERT INTO workspace_newborn_pins'));
    assert.ok(newbornInsert, 'Post-SERP Dual Capture must upsert into workspace_newborn_pins');
  });
});

describe('05. Phase 4A.1 Forensic Remediation (XSS URLs, 3-Switch Gates, Fleet Intake, Null Age, Cookie Hygiene, Capsules)', () => {
  it('P0-2 & P2-6: rejects entity-encoded javascript: URLs post-decode across SERP, graph-writer, trends, crossover; preserves null follower_count and clamps golden_score', async () => {
    const xssUrl = '&#106;avascript:alert(1)';
    const xssMixed = '&#x6A;avascript:alert(2)';

    // 1. serp-crawler-enrich: post-decode XSS link rejected, pinner.full_name decoded, omitted follower_count stays null
    const serpPrepared = buildPreparedSerpPins({
      rawResults: [
        {
          id: '920000000001',
          type: 'pin',
          title: 'Tom &amp; Jerry Pasta&#174;',
          link: xssUrl,
          domain: 'example.com',
          repin_count: 85,
          aggregated_pin_data: { aggregated_stats: { saves: 420 } },
          pinner: { username: 'chef_alpha', full_name: 'Chef &amp; Co&#174;' }
        }
      ],
      keywordText: 'pasta',
      targetCount: 10,
      excludeBoardsAndSuggestions: true,
      excludePromoted: true,
      excludeIgnoredPins: true,
      ignoredPinSet: new Set(),
      existingDisplacedMap: new Map(),
      immediateMap: new Map(),
      baselineMap: new Map(),
      baselineSnapshotDate: null,
      globalSavesMap: new Map(),
      globalRepinsMap: new Map()
    });
    assert.equal(serpPrepared.preparedPins.length, 1);
    assert.equal(serpPrepared.preparedPins[0].destination_url, '', 'SERP enrich must strip entity-encoded javascript: URL post-decode');
    assert.equal(serpPrepared.preparedPins[0].metadata.pinner.full_name, 'Chef & Co®');
    assert.equal(serpPrepared.preparedPins[0].metadata.pinner.follower_count, null, 'Omitted pinner.follower_count must remain null, not 0');

    // 2. serp-crawler-post: omitted follower_count -> outlier_ratio = null and golden_score clamped 0..100
    const postCalls = [];
    const postSql = createMockSql((q, vals) => {
      postCalls.push({ sql: q, vals });
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) return [{ pin_id: '920000000001' }];
      return [];
    });
    const postRes = await stageSerpNewbornDualCapture(postSql, {
      workspaceId: 1,
      folderId: 33,
      keywordId: 701,
      keywordText: 'pasta',
      pins: [
        {
          pin_id: '920000000001',
          save_count: 999999,
          repin_count: 50000,
          created_at_pinterest: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          metadata: { pinner: { follower_count: null } }
        }
      ],
      appSettings: { max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0 }
    });
    assert.equal(postRes.staged_count, 1);
    const wnpCall = postCalls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
    assert.ok(wnpCall, 'Expected workspace_newborn_pins upsert');
    const serializedRows = wnpCall.vals.find((v) => typeof v === 'string' && v.includes('920000000001')) ||
      JSON.stringify(wnpCall.vals);
    const parsedPayload = (() => {
      for (const v of wnpCall.vals) {
        if (Array.isArray(v) && v[0]?.pin_id === '920000000001') return v[0];
        if (v && typeof v === 'object' && Array.isArray(v.value) && v.value[0]?.pin_id === '920000000001') return v.value[0];
        if (typeof v === 'string' && v.includes('920000000001')) {
          try { const arr = JSON.parse(v); if (Array.isArray(arr) && arr[0]?.pin_id === '920000000001') return arr[0]; } catch (_) {}
        }
      }
      return null;
    })();
    assert.ok(parsedPayload || serializedRows.includes('920000000001'));
    if (parsedPayload) {
      assert.equal(parsedPayload.outlier_ratio, null, 'Null follower_count must yield outlier_ratio = null');
      assert.ok(parsedPayload.golden_score >= 0 && parsedPayload.golden_score <= 100, `golden_score must clamp 0..100, got ${parsedPayload.golden_score}`);
    }

    // 3. related-pins/graph-writer: post-decode XSS rejection + decoded text + NULL age_days (P1-6)
    const meta = extractCreatorAndLinkMeta({
      link: xssUrl,
      pinner: { username: '@TestChef', full_name: 'Baker &amp; Sons&#174;' }
    });
    assert.equal(meta.destination_url, '', 'extractCreatorAndLinkMeta must reject entity-encoded javascript: URL');
    assert.equal(meta.creator_name, 'Baker & Sons®');

    const normEdge = normalizeCandidateGraphEdge({
      seed_pin_id: '910000000001',
      candidate_pin_id: '920000000002',
      title: 'Pasta &amp; Basil&#174;',
      creator_name: 'Chef &amp; Co',
      ocr_text: 'Fresh &amp; Fast',
      destination_url: xssMixed,
      age_days: null
    });
    assert.equal(normEdge.destination_url, '', 'normalizeCandidateGraphEdge must reject entity-encoded javascript: URL');
    assert.equal(normEdge.title, 'Pasta & Basil®');
    assert.equal(normEdge.creator_name, 'Chef & Co');
    assert.equal(normEdge.ocr_text, 'Fresh & Fast');
    assert.equal(normEdge.age_days, null);

    const gwSql = createMockSql(() => []);
    await upsertCandidateGraphEdges(gwSql, [normEdge], { mode: 'deep' });
    const gwInsert = gwSql.calls.find((c) => /INSERT INTO candidate_graph_nodes/i.test(c.sql));
    assert.ok(gwInsert, 'Expected candidate_graph_nodes upsert');
    assert.equal(/COALESCE\(\s*x\.age_days\s*,\s*180\s*\)/i.test(gwInsert.sql), false, 'P1-6: must NEVER coerce NULL age_days to 180');

    // 4. trends-service popular pins: post-decode XSS fallback & title decode
    const popularOut = await withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('BaseSearchResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                results: [
                  {
                    id: '920000000009',
                    type: 'pin',
                    title: 'Crispy &amp; Creamy&#174;',
                    link: xssUrl,
                    images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/p1.jpg' } }
                  }
                ]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => fetchPinterestTrendsPopularPins(null, 'creamy pasta', 'US', true)
    );
    assert.equal(popularOut.success, true);
    assert.equal(popularOut.popular_pins.length, 1);
    assert.equal(popularOut.popular_pins[0].title, 'Crispy & Creamy®');
    assert.equal(popularOut.popular_pins[0].link, 'https://www.pinterest.com/pin/920000000009/', 'XSS link must fall back to canonical Pinterest pin URL');

    // 5. folders-crossover-pins: post-decode XSS rejection on BOTH initial insert and merge branch
    const matrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 1, name: 'XSS Test', workspace_id: 1 },
      folderKeywords: [{ id: 10, keyword: 'pasta' }, { id: 11, keyword: 'noodles' }],
      totalKeywords: 2,
      pinRows: [
        {
          pin_id: '920000000010',
          keyword_id: 10,
          keyword_text: 'pasta',
          rank_position: 1,
          title: 'Safe &amp; Clean',
          destination_url: xssUrl,
          save_count: 100,
          repin_count: 20
        },
        {
          pin_id: '920000000010',
          keyword_id: 11,
          keyword_text: 'noodles',
          rank_position: 2,
          title: 'Safe &amp; Clean',
          destination_url: xssMixed,
          save_count: 110,
          repin_count: 25
        }
      ],
      displacedRows: [],
      capsuleRows: [],
      repinWindowRows: [],
      workspaceId: 1
    });
    const superPin = matrix.super_pins.find((p) => p.pin_id === '920000000010');
    assert.ok(superPin);
    assert.equal(superPin.destination_url, '', 'Crossover pin builder must reject entity-encoded XSS URL in both initial and merge branches');
  });

  it('P1-2, P1-3 & Zero-VPS-Egress: coerces legacy source_type=creator, enforces 3-switch gates across routes/fleet/velocity crawler, and dispatches fleet from intake-orchestrator', async () => {
    // 1. Route tests: POST /api/folders/:id/tracked-pins (creator -> search), dispatch-audit 3-switch gate, dispatch-workflow fail-closed
    const dispatchedPayloads = [];
    const routeSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        if (q.includes('WHERE id =')) {
          return [{
            id: 42, name: 'Vel Only Campaign', workspace_id: 1,
            serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
            pin_graph_rules: {}, metadata: {}
          }];
        }
        return [{
          id: 42, name: 'Vel Only Campaign', workspace_id: 1,
          serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
          pin_graph_rules: {}, metadata: {}
        }];
      }
      if (/INSERT INTO campaign_tracked_pins/i.test(q)) {
        return [{ pin_id: '930000000001', source_type: 'search' }];
      }
      return [];
    });

    const app = makeTestApp({
      sql: routeSql,
      env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' }
    });
    try {
      // P1-2: legacy source_type: 'creator' coerced to 'search' at HTTP route boundary
      const tpRes = await app.inject({
        method: 'POST',
        url: '/api/folders/42/tracked-pins',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ pin_ids: ['930000000001'], source_type: 'creator' })
      });
      assert.equal(tpRes.statusCode, 200, `Expected 200 for legacy creator coercion, got ${tpRes.statusCode}: ${tpRes.body}`);
      const ctpInsert = routeSql.calls.find((c) => /INSERT INTO campaign_tracked_pins/i.test(c.sql));
      assert.ok(ctpInsert && ctpInsert.values.includes('search'), 'Legacy creator source_type must coerce to canonical search');

      // P1-3: dispatch-audit allows serp_crawl_enabled=false when velocity_tracking_enabled=true and forces enable_serp_harvest='false'
      const auditRes = await withMockedGlobalFetch(
        async (url, init) => {
          dispatchedPayloads.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
          return new Response(null, { status: 204 });
        },
        () => app.inject({
          method: 'POST',
          url: '/api/folders/42/dispatch-audit',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({})
        })
      );
      assert.equal(auditRes.statusCode, 200, `Velocity-only campaign must allow dispatch-audit, got ${auditRes.statusCode}: ${auditRes.body}`);
      assert.equal(dispatchedPayloads[0]?.body?.inputs?.enable_serp_harvest, 'false', 'SERP-disabled campaign must forward enable_serp_harvest="false"');
    } finally {
      await app.close();
    }

    // dispatch-audit returns 409 when BOTH serp_crawl_enabled=false AND velocity_tracking_enabled=false
    const bothDisabledSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 43, name: 'Disabled Campaign', workspace_id: 1,
          serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false,
          pin_graph_rules: {}, metadata: {}
        }];
      }
      return [];
    });
    const appDisabled = makeTestApp({ sql: bothDisabledSql, env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const blockedAudit = await appDisabled.inject({
        method: 'POST',
        url: '/api/folders/43/dispatch-audit',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({})
      });
      assert.equal(blockedAudit.statusCode, 409);

      // dispatch-workflow fails closed (500) on SQL error instead of silently swallowing with .catch(() => [])
      const failingSql = createMockSql((q) => {
        if (/FROM tracked_keywords/i.test(q)) throw new Error('simulated DB disconnect');
        return [];
      });
      const appFailClosed = makeTestApp({ sql: failingSql, env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' } });
      try {
        const failRes = await appFailClosed.inject({
          method: 'POST',
          url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ target_keyword: 'fail closed test' })
        });
        assert.equal(failRes.statusCode, 500, 'dispatch-workflow must fail closed on DB error instead of dispatching unfiltered');
      } finally {
        await appFailClosed.close();
      }
    } finally {
      await appDisabled.close();
    }

    // 2. keyword-fleet-dispatch emits distinct serp_keyword_ids vs velocity_keyword_ids in keyword_sweep
    const fleetSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
      if (/effective_serp_top_n/i.test(q) && /FROM tracked_keywords/i.test(q)) {
        return [{ id: 101, keyword: 'serp active kw', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
      }
      if (/FROM tracked_keywords tk/i.test(q) && !/effective_serp_top_n/i.test(q)) {
        return [
          { id: 101, keyword: 'serp active kw', category: 'Food', target_pin_count: 20 },
          { id: 202, keyword: 'velocity only kw', category: 'Food', target_pin_count: 20 }
        ];
      }
      if (/COUNT\(/i.test(q)) return [{ total: 0 }];
      return [];
    });
    const fleetRes = await runKeywordFleetDispatch({ sql: fleetSql, env: { WORKSPACE_ID: '1' } });
    assert.equal(fleetRes.mode, 'keyword_sweep');
    assert.ok(fleetRes.matrixTasks.length > 0);
    assert.ok(fleetSql.calls.some((c) => /serp_crawl_enabled/i.test(c.sql)), 'Dispatcher must invoke activeSerpCampaignFilterSql');
    assert.ok(fleetSql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Dispatcher must invoke activeVelocityCampaignFilterSql');
    const allSerpAssigned = fleetRes.matrixTasks.flatMap((t) => String(t.serp_keyword_ids || '').split(',').filter(Boolean));
    assert.deepEqual(allSerpAssigned, ['101'], 'Only SERP-active keywords may appear in serp_keyword_ids');
    assert.equal(fleetRes.matrixTasks[0].velocity_keyword_ids, '101,202', 'Velocity-active keywords (including SERP-disabled) must appear in velocity_keyword_ids');
    assert.equal(fleetRes.matrixTasks[0].all_keyword_ids, '101,202');

    // 3. keyword-velocity-mode-a queries activeSerpCampaignFilterSql for SERP and activeVelocityCampaignFilterSql for velocity independently
    const modeASql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: modeASql,
      cfg: {
        workerIndex: 0,
        workerTotal: 1,
        hasExplicitKeywordIdsEnv: false,
        hasExplicitAllKeywordIdsEnv: false,
        targetKeyword: '',
        keywordIdInput: null,
        keywordIdsInput: [],
        serpKeywordIdsInput: [],
        allKeywordIdsInput: [],
        velocityKeywordIdsInput: [],
        workspaceIdInput: 1,
        crawlScope: 'all_pins',
        cookie: '',
        stepSummaryPath: null,
        explicitMaxSerpPins: null,
        maxCatalogInspect: 0,
        enableSerpHarvest: true
      }
    });
    assert.ok(modeASql.calls.some((c) => /serp_crawl_enabled/i.test(c.sql)), 'Phase 1A must gate on activeSerpCampaignFilterSql');
    assert.ok(modeASql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Phase 1B must gate on activeVelocityCampaignFilterSql');

    // 4. Zero-VPS-Egress + P2-4: runModularKeywordIntake dispatches GHA fleet when GITHUB_TOKEN is set (zero direct Pinterest SERP calls) and counts trends_upserted + seo_related_objects
    const intakeSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 33, name: 'Fleet Campaign', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha bowl', category: 'Food', target_pin_count: 20 }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 801 }];
      if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'matcha bowl recipe' }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 905 }];
      return [];
    });
    const fetchUrls = [];
    clearInterestVolumeCaches();
    const intakeFleetOut = await withMockedGlobalFetch(
      async (url) => {
        const u = String(url);
        fetchUrls.push(u);
        if (u.includes('api.github.com/repos/owner/repo/actions/workflows/')) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => runModularKeywordIntake(intakeSql, {
        workspaceId: 1,
        folderId: 33,
        keywords: ['matcha bowl'],
        run_expansion: { typeahead: false, interest: true, trends: true },
        run_serp: true,
        run_newborn: true,
        env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' }
      })
    );
    assert.equal(intakeFleetOut.execution_mode, 'fleet');
    assert.equal(intakeFleetOut.expansions_summary.dispatched, true, 'Fleet intake must dispatch expansion via GHA');
    assert.equal(intakeFleetOut.serp_results[0]?.dispatched, true, 'SERP intake must dispatch GHA workflow instead of scraping from VPS');
    assert.equal(intakeFleetOut.newborn_run?.ok, true, 'Newborn intake must dispatch GHA workflow instead of scraping from VPS');
    assert.equal(intakeFleetOut.newborn_run?.execution_mode, 'fleet');
    assert.equal(intakeFleetOut.newborn_run?.workflow, 'newborn-hunter.yml');
    assert.equal(fetchUrls.length > 0 && fetchUrls.every((u) => u.includes('api.github.com')), true, `Zero VPS-to-Pinterest HTTP calls allowed in fleet mode, got: ${fetchUrls.join(', ')}`);

    // Explicit execution_mode: 'direct' executes in-process expansion & counts interest + trends upserts
    clearInterestVolumeCaches();
    const intakeDirectOut = await withMockedGlobalFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('InterestResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                id: '555',
                name: 'Matcha Bowl',
                internal_search_count: 20000,
                seo_related_interests: [{ name: 'Matcha Bowl Ceramic', url_name: 'matcha-bowl-ceramic', id: '556' }],
                ideas_klp_pivots: []
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('trends.pinterest.com')) {
          return new Response(JSON.stringify([
            { term: 'matcha bowl', counts: [65, 80], hasPrediction: false },
            { term: 'iced matcha bowl', counts: [70, 92], hasPrediction: true }
          ]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => runModularKeywordIntake(intakeSql, {
        workspaceId: 1,
        folderId: 33,
        keywords: ['matcha bowl'],
        execution_mode: 'direct',
        run_expansion: { typeahead: false, interest: true, trends: true },
        run_serp: false,
        run_newborn: false
      })
    );
    assert.equal(intakeDirectOut.execution_mode, 'direct');
    assert.ok(intakeDirectOut.expansions_summary.interest_upserted >= 1, 'Interest seo_related_objects must be persisted in direct mode');
    assert.ok(intakeDirectOut.expansions_summary.trends_upserted >= 1, 'Trends related expansions must be counted in direct mode');
    assert.equal(
      intakeDirectOut.expansions_summary.total_upserted,
      intakeDirectOut.expansions_summary.typeahead_upserted +
        intakeDirectOut.expansions_summary.interest_upserted +
        intakeDirectOut.expansions_summary.trends_upserted
    );

    // Direct fetchPinterestTrends return contract includes numeric expansions_upserted
    const trDirect = await withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('trends.pinterest.com')) {
          return new Response(JSON.stringify([
            { term: 'sourdough loaf', counts: [60, 70], hasPrediction: false },
            { term: 'sourdough boule', counts: [75, 85], hasPrediction: true }
          ]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ resource_response: { data: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => fetchPinterestTrends('sourdough loaf', 'US', true, { sql: intakeSql, workspaceId: 1 })
    );
    assert.equal(trDirect.success, true);
    assert.ok(Number.isInteger(trDirect.expansions_upserted) && trDirect.expansions_upserted >= 1);
  });

  it('P1-6, P2-1, P2-4 & P2-5: enforces NULL age_days guards, Headers normalization & strict ZERO_COOKIE URL routing, word-boundary/Unicode capsules, and 14d seed timestamp preservation', async () => {
    // P1-6: planSeedDedupAndReuse SQL guards age_days on verified pin_created_at / created_at_pinterest, and detectEngineProvenance defaults ageDays to null
    const reuseSql = createMockSql((q) => {
      if (/WITH seed_history/i.test(q)) return [{ pin_id: '111111111111', last_crawled_at: '2026-11-10T00:00:00.000Z' }];
      if (/FROM candidate_graph_nodes/i.test(q)) {
        return [{ candidate_pin_id: '900000000010', seed_pin_id: '111111111111', saves: 500, repins: 300, pin_created_at: null, age_days: null, domain: 'blog.com', is_linkless: false }];
      }
      return [];
    });
    const reusePlan = await planSeedDedupAndReuse(reuseSql, {
      workspaceId: 1,
      folderId: 7,
      seedPins: [{ pin_id: '111111111111' }],
      rules: { max_pin_age_days: 30, min_saves: 100, min_repins: 100, match_mode: 'any', seed_dedup_days: 14 }
    });
    const cgnSelect = reuseSql.calls.find((c) => /FROM candidate_graph_nodes/i.test(c.sql));
    assert.ok(cgnSelect && /CASE\s+WHEN\s+COALESCE\(ump\.created_at_pinterest,\s*cgn\.pin_created_at\)\s+IS\s+NOT\s+NULL\s+THEN\s+cgn\.age_days\s+ELSE\s+NULL\s+END/i.test(cgnSelect.sql));
    assert.equal(reusePlan.qualified_reused_pin_ids.length, 0, 'Unverified NULL-age candidate must NOT pass max_pin_age_days > 0');
    assert.equal(detectEngineProvenance({}, null, 100, 0, 0), 'P2P_TWO_TOWER', 'Default null ageDays must not trigger FRESH_COLD_START');

    // P2-1: Headers instance normalization + stripAllCookiesFromHeaders + strict ZERO_COOKIE URL routing
    const hObj = normalizeHeadersToPlainObject(new Headers({ 'X-Custom': 'yes', Cookie: 'a=b', 'X-CSRFToken': 'tok' }));
    assert.equal(hObj['x-custom'], 'yes');
    assert.equal(hObj.cookie, 'a=b');
    const strippedHeaders = stripAllCookiesFromHeaders(new Headers({ 'X-Custom': 'keep', Cookie: '_pinterest_sess=x', 'X-CSRFToken': 'csrf1' }));
    assert.equal(strippedHeaders['x-custom'], 'keep');
    assert.equal(strippedHeaders.cookie, undefined);
    assert.equal(strippedHeaders['x-csrftoken'], undefined);

    for (const [url, hint] of [
      ['https://www.pinterest.com/resource/BoardFeedResource/get/?data=%7B%22options%22%3A%7B%22add_vase%22%3Atrue%7D%7D', 'board_more_ideas'],
      ['https://www.pinterest.com/resource/InterestResource/get/?data=%7B%7D', 'related_modules'],
      ['https://trends.pinterest.com/metrics/?terms=pasta', 'related_modules'],
      ['https://www.pinterest.com/pin/123456789012/', 'related_modules']
    ]) {
      const resolved = resolveUrlCookieZone(url, hint);
      assert.equal(resolved.zone, 'zero_cookie', `${url} (hint=${hint}) must route unconditionally to zero_cookie`);
      assert.equal(resolved.strictZeroCookie, true);
    }

    // P2-4: Whole-word boundary deduplication + Unicode preservation in formatCapsuleTerm
    assert.equal(formatCapsuleTerm('spring', { display: 'ring' }, 'smart_compound'), 'spring ring');
    assert.equal(formatCapsuleTerm('men', { display: 'apartment' }, 'smart_compound'), 'men apartment');
    assert.equal(formatCapsuleTerm('café', { display: 'latte' }, 'smart_compound'), 'café latte');

    // P2-5: markCampaignPinGraphSeedStatus preserves original last_crawled_at on <14d reuse
    const tsSql = createMockSql(() => []);
    await markCampaignPinGraphSeedStatus(tsSql, {
      folderId: 7,
      seedPinId: '111111111111',
      status: 'crawled',
      lastCrawledAt: '2026-11-10T00:00:00.000Z',
      preserveExistingTimestamp: true
    });
    const tsUpdate = tsSql.calls.find((c) => /UPDATE campaign_pin_graph_seeds/i.test(c.sql));
    assert.ok(tsUpdate && /COALESCE\(/i.test(tsUpdate.sql) && tsUpdate.values.includes('2026-11-10T00:00:00.000Z'));
  });
});

describe('05. Phase 4A.2 Surgical Closure (Zero-Egress Intake/Sync, Single-Keyword 3-Switch Parity, SERP/Displaced/Pulse XSS Read Mappers)', () => {
  it('P1-1 & P1-2: enforces 503 GITHUB_TOKEN_MISSING with 0 Pinterest calls on /api/keywords/intake & /api/keywords/sync, and dispatches fleet 202 on sync', async () => {
    const syncSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 33, name: 'Active Folder', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha latte', target_pin_count: 20 }];
      return [];
    });

    // 1. Without GITHUB_TOKEN: /api/keywords/intake & /api/keywords/sync both return 503 GITHUB_TOKEN_MISSING with 0 fetches
    const noTokenApp = makeTestApp({ sql: syncSql, env: {} });
    let outboundCallsNoToken = 0;
    try {
      await withMockedGlobalFetch(
        async () => {
          outboundCallsNoToken += 1;
          return new Response('{}', { status: 200 });
        },
        async () => {
          const intake503 = await noTokenApp.inject({
            method: 'POST',
            url: '/api/keywords/intake',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ keywords: ['matcha latte'], folder_id: 33, run_expansion: true })
          });
          assert.equal(intake503.statusCode, 503);
          assert.equal(intake503.json().error, 'GITHUB_TOKEN_MISSING');

          const sync503 = await noTokenApp.inject({
            method: 'POST',
            url: '/api/keywords/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ keyword_id: 801, folder_id: 33 })
          });
          assert.equal(sync503.statusCode, 503);
          assert.equal(sync503.json().error, 'GITHUB_TOKEN_MISSING');
        }
      );
      assert.equal(outboundCallsNoToken, 0, 'Must perform 0 outbound HTTP calls when GITHUB_TOKEN is missing');
    } finally {
      await noTokenApp.close();
    }

    // 2. With GITHUB_PAT configured: /api/keywords/sync dispatches keyword-intelligence-velocity.yml returning 202 Accepted (0 Pinterest calls)
    const tokenApp = makeTestApp({
      sql: syncSql,
      env: { GITHUB_PAT: 'pat_test_tok', GITHUB_REPOSITORY: 'owner/repo' }
    });
    const dispatched = [];
    try {
      const sync202 = await withMockedGlobalFetch(
        async (url, init) => {
          dispatched.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
          return new Response(null, { status: 204 });
        },
        () => tokenApp.inject({
          method: 'POST',
          url: '/api/keywords/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ keyword_id: 801, folder_id: 33 })
        })
      );
      assert.equal(sync202.statusCode, 202);
      const body = sync202.json();
      assert.equal(body.accepted, true);
      assert.equal(body.dispatched, true);
      assert.equal(body.execution_mode, 'fleet');
      assert.equal(body.keyword, 'matcha latte');
      assert.equal(dispatched.length, 1);
      assert.ok(dispatched[0].url.includes('keyword-intelligence-velocity.yml'));
      assert.equal(dispatched[0].body.inputs.enable_serp_harvest, 'true');
    } finally {
      await tokenApp.close();
    }

    // 3. /api/keywords/sync returns 409 when folder has serp_crawl_enabled=false
    const serpOffSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 34, name: 'SERP Off', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      return [];
    });
    const serpOffApp = makeTestApp({ sql: serpOffSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const res409 = await serpOffApp.inject({
        method: 'POST',
        url: '/api/keywords/sync',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword_id: 801, folder_id: 34 })
      });
      assert.equal(res409.statusCode, 409);
      assert.equal(res409.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');
    } finally {
      await serpOffApp.close();
    }
  });

  it('P1-4: enforces single-keyword 3-switch parity across dispatch-workflow, keyword-velocity-mode-a, and keyword-fleet-dispatch', async () => {
    // 1. POST /api/keywords/dispatch-workflow allows velocity-only folder & velocity-only target_keyword forwarding enable_serp_harvest='false', and returns 409 when BOTH switches false
    const dispatches = [];
    const velOnlySql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 50, name: 'Vel Only', workspace_id: 1, serp_crawl_enabled: false, velocity_tracking_enabled: true, newborn_crawl_enabled: false, metadata: {} }];
      }
      if (/FROM tracked_keywords tk/i.test(q)) {
        return [{ kw: 'vel only kw', metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: true }];
      }
      return [];
    });
    const velApp = makeTestApp({ sql: velOnlySql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(
        async (url, init) => {
          dispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
          return new Response(null, { status: 204 });
        },
        async () => {
          const rFolder = await velApp.inject({
            method: 'POST',
            url: '/api/keywords/dispatch-workflow',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 50 })
          });
          assert.equal(rFolder.statusCode, 200);
          assert.equal(dispatches[0].body.inputs.enable_serp_harvest, 'false');

          const rKw = await velApp.inject({
            method: 'POST',
            url: '/api/keywords/dispatch-workflow',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ target_keyword: 'vel only kw' })
          });
          assert.equal(rKw.statusCode, 200);
          assert.equal(dispatches[1].body.inputs.enable_serp_harvest, 'false');
        }
      );
    } finally {
      await velApp.close();
    }

    const bothOffSql = createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) {
        return [{ kw: 'both off kw', metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: false }];
      }
      return [];
    });
    const bothOffApp = makeTestApp({ sql: bothOffSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const r409 = await bothOffApp.inject({
        method: 'POST',
        url: '/api/keywords/dispatch-workflow',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ target_keyword: 'both off kw' })
      });
      assert.equal(r409.statusCode, 409);
    } finally {
      await bothOffApp.close();
    }

    // 2. keyword-velocity-mode-a single-keyword Phase 1B filters via activeVelocityCampaignFilterSql
    const singleModeASql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: singleModeASql,
      cfg: {
        workerIndex: 0,
        workerTotal: 1,
        hasExplicitKeywordIdsEnv: false,
        hasExplicitAllKeywordIdsEnv: false,
        targetKeyword: 'vel disabled kw',
        keywordIdInput: null,
        keywordIdsInput: [],
        serpKeywordIdsInput: [],
        allKeywordIdsInput: [],
        velocityKeywordIdsInput: [],
        workspaceIdInput: 1,
        crawlScope: 'all_pins',
        cookie: '',
        stepSummaryPath: null,
        explicitMaxSerpPins: null,
        maxCatalogInspect: 0,
        enableSerpHarvest: false
      }
    });
    assert.ok(singleModeASql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Single-keyword Mode A velocity query must apply activeVelocityCampaignFilterSql');
    assert.ok(singleModeASql.calls.some((c) => /NOT EXISTS \(SELECT 1 FROM keyword_folder_items/i.test(c.sql)), 'Standalone keywords with 0 folder links must remain eligible');

    // 3. keyword-fleet-dispatch separates SERP vs velocity on single-keyword pin_partition & comma keyword_sweep
    const singleSerpOnlySql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
      if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 301, keyword: 'serp only kw', category: 'Food', target_pin_count: 20, is_active: true }];
      return [];
    });
    const singleRes = await runKeywordFleetDispatch({ sql: singleSerpOnlySql, env: { TARGET_KEYWORD: 'serp only kw', WORKSPACE_ID: '1', RUN_KEYWORD_EXPANSION: 'false' } });
    assert.equal(singleRes.mode, 'pin_partition');
    assert.equal(singleRes.matrixTasks[0].serp_keyword_ids, '301');
    assert.equal(singleRes.matrixTasks[19].keyword_ids, '301', 'All 20 Mode B tasks must receive keyword_ids when SERP harvest is active');
    assert.equal(singleRes.matrixTasks[0].velocity_keyword_ids, '');
    assert.equal(singleRes.matrixTasks[0].all_keyword_ids, '');
    assert.equal(singleRes.matrixTasks[0].enable_serp_harvest, true);
    assert.ok(singleSerpOnlySql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));

    // 4. Mode B runSingleKeywordPartitionMode skips Phase 1B when velocity_tracking_enabled=false (both explicit ALL_KEYWORD_IDS='' AND direct CLI DB switch check) while allowing standalone/enabled keywords
    const modeBExplicitSkipSql = createMockSql((q) => {
      if (/FROM tracked_keywords WHERE id =/i.test(q)) return [{ id: 42, keyword: 'serp only kw', category: 'Food', target_pin_count: 20 }];
      return [];
    });
    await runSingleKeywordPartitionMode({
      sql: modeBExplicitSkipSql,
      cfg: {
        workerIndex: 0, workerTotal: 1, targetKeyword: 'serp only kw', keywordIdInput: 42, workspaceIdInput: 1,
        hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
      }
    });
    assert.equal(modeBExplicitSkipSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false, 'Mode B must skip Phase 1B when explicit ALL_KEYWORD_IDS is empty');

    const modeBDbSkipSql = createMockSql((q) => {
      if (/FROM tracked_keywords WHERE id =/i.test(q)) return [{ id: 42, keyword: 'serp only kw', category: 'Food', target_pin_count: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
      return [];
    });
    await runSingleKeywordPartitionMode({
      sql: modeBDbSkipSql,
      cfg: {
        workerIndex: 0, workerTotal: 1, targetKeyword: 'serp only kw', keywordIdInput: 42, workspaceIdInput: 1,
        hasExplicitAllKeywordIdsEnv: false, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
      }
    });
    assert.ok(modeBDbSkipSql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Direct CLI Mode B must check activeVelocityCampaignFilterSql');
    assert.equal(modeBDbSkipSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false, 'Direct CLI Mode B must skip Phase 1B when velocityAllowed is false');

    const modeBStandaloneSql = createMockSql((q) => {
      if (/FROM tracked_keywords WHERE id =/i.test(q)) return [{ id: 43, keyword: 'standalone kw', category: 'Food', target_pin_count: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 0, has_active_serp: false, has_active_velocity: false }];
      return [];
    });
    await runSingleKeywordPartitionMode({
      sql: modeBStandaloneSql,
      cfg: {
        workerIndex: 0, workerTotal: 1, targetKeyword: 'standalone kw', keywordIdInput: 43, workspaceIdInput: 1,
        hasExplicitAllKeywordIdsEnv: false, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
      }
    });
    assert.ok(modeBStandaloneSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), 'Standalone unfoldered keyword must still proceed to Phase 1B');
  });

  it('P2-1: sanitizes entity-encoded XSS destination URLs and decodes HTML text across serp-dossier-service, displaced-and-tombstones, pulse-queries, pulse-normalizers, and pulse-payload-builder', async () => {
    const xssUrl = '&#106;avascript:alert(1)';

    // 1. getKeywordPins & getKeywordSERPComparison (serp-dossier-service.mjs)
    const dossierSql = createMockSql((q) => {
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 10, keyword: 'pasta', category: 'Food', is_active: true, last_crawled_at: new Date().toISOString() }];
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
      if (/PERCENTILE_CONT/i.test(q)) return [{ median_saves: 500, domainless_top10: 0 }];
      if (/FROM keyword_expansions/i.test(q)) return [];
      if (/FROM keyword_serp_positions ksp/i.test(q)) {
        return [{
          pin_id: '950000000001',
          keyword_id: 10,
          rank_position: 1,
          last_known_rank: 2,
          title: 'Pasta &amp; Basil&#174;',
          board_name: 'Dinner &amp; Bowls',
          description: 'Warm &amp; Cozy',
          destination_url: xssUrl,
          domain: 'example.com',
          save_count: 100,
          repin_count: 20,
          daily_save_velocity: 5,
          metadata: { board_name: 'Dinner &amp; Bowls' }
        }];
      }
      return [];
    });

    const pinsOut = await getKeywordPins(dossierSql, 10);
    assert.equal(pinsOut[0].destination_url, '', 'getKeywordPins must reject post-decode XSS destination_url');
    assert.equal(pinsOut[0].title, 'Pasta & Basil®');
    assert.equal(pinsOut[0].board_name, 'Dinner & Bowls');

    const compOut = await getKeywordSERPComparison(dossierSql, 10);
    assert.equal(compOut.current_pins[0].destination_url, '');
    assert.equal(compOut.current_pins[0].title, 'Pasta & Basil®');
    assert.equal(compOut.dropped_out_pins[0].destination_url, '');
    assert.equal(compOut.dropped_out_pins[0].board_name, 'Dinner & Bowls');

    // 2. getKeywordDisplacedPins (displaced-and-tombstones.mjs)
    const dispOut = await getKeywordDisplacedPins(dossierSql, 10);
    assert.equal(dispOut.pins[0].destination_url, '', 'getKeywordDisplacedPins must reject post-decode XSS destination_url');
    assert.equal(dispOut.pins[0].title, 'Pasta & Basil®');
    assert.equal(dispOut.pins[0].board_name, 'Dinner & Bowls');

    // 3. pulse-queries.mjs (queryActiveSerp, queryCampaignTrackedPins, queryVaultAndVacuum)
    const pulseQuerySql = createMockSql(() => [{
      pin_id: '950000000002',
      title: 'Pulse &amp; Glow&#174;',
      board_name: 'Home &amp; Kitchen',
      description: 'Quick &amp; Easy',
      destination_url: xssUrl,
      domain: 'blog.com',
      save_count: 250,
      repin_count: 40,
      is_hydrated: true
    }]);
    const activeQ = await queryActiveSerp(pulseQuerySql, null, 1);
    assert.equal(activeQ[0].destination_url, '');
    assert.equal(activeQ[0].title, 'Pulse & Glow®');
    assert.equal(activeQ[0].board_name, 'Home & Kitchen');
    assert.equal(activeQ[0].description, 'Quick & Easy');

    const trackedQ = await queryCampaignTrackedPins(pulseQuerySql, null, 1);
    assert.equal(trackedQ[0].destination_url, '');

    const vaultQ = await queryVaultAndVacuum(pulseQuerySql, null, null, 1);
    assert.equal(vaultQ.vaultPins[0].destination_url, '');

    // 4. pulse-normalizers.mjs (mergePinIntoMap) & pulse-payload-builder.mjs (formatPinSummary, buildCreatorBreakouts, assemblePulsePayload)
    const pm = new Map();
    mergePinIntoMap(pm, {
      pin_id: '950000000003',
      title: 'Creamy &amp; Tangy&#174;',
      board_name: 'Soups &amp; Stews',
      description: 'Fast &amp; Fresh',
      destination_url: xssUrl,
      domain: 'blog.com',
      save_count: 300
    }, 'active_serp');
    const mergedPin = pm.get('950000000003');
    assert.equal(mergedPin.destination_url, '');
    assert.equal(mergedPin.title, 'Creamy & Tangy®');
    assert.equal(mergedPin.board_name, 'Soups & Stews');
    assert.equal(mergedPin.description, 'Fast & Fresh');

    const summary = formatPinSummary({
      pin_id: '950000000004',
      title: 'Herb &amp; Lemon&#174;',
      board_name: 'Dinner &amp; Sides',
      domain: 'blog.com',
      destination_url: xssUrl,
      save_count: 200
    });
    assert.equal(summary.destination_url, undefined, 'XSS destination_url must be dropped from formatPinSummary');
    assert.equal(summary.title, 'Herb & Lemon®');
    assert.equal(summary.board_name, 'Dinner & Sides');

    const cbOut = buildCreatorBreakouts({
      creatorBreakoutRows: [{
        id: 1,
        username: 'chef_x',
        display_name: 'Chef &amp; Sons&#174;',
        bio: 'Easy &amp; Tasty',
        website_url: xssUrl,
        monthly_reach: 100000,
        profile_views: 200000,
        effective_delta_reach_24h: 5000,
        effective_delta_views_24h: 8000,
        driver_pins: []
      }],
      minAudience: 0,
      nowMs: Date.now()
    });
    assert.equal(cbOut.creatorBreakouts[0].website_url, '');
    assert.equal(cbOut.creatorBreakouts[0].display_name, 'Chef & Sons®');
    assert.equal(cbOut.creatorBreakouts[0].bio, 'Easy & Tasty');

    const payload = assemblePulsePayload({
      folderId: 'all', windowParam: '24h', minAudience: 0,
      totalActivePinsCount: 0, totalActiveSerpSlots: 0, pinsGainingCount: 0,
      totalSavesVelocity: 0, totalRepinsDelta: 0, freshRocketCount: 0,
      breakoutCreatorsCount: 0, bridgePinsCount: 0, sharedCapsulesCount: 0,
      totalVacuumTop10_24h: 0, domainlessViralTotalCount: 0, vaultSurgeTotalCount: 0,
      liveDomainCount: 0, matviewKpis: null,
      breakoutPinsTop250: [], freshRocketPinsTop100: [], vaultSurgePinsFormatted: [],
      paWinners: [{ pin_id: '950000000005', title: 'Win &amp; Go', link: xssUrl, board_name: 'Top &amp; Best', saves: 100 }],
      singleAnnotations: [], pairCrossovers: [], tripletCrossovers: [],
      guidedCapsuleCrossovers: [], creatorBreakouts: [], bridgePins: [],
      keywordVacuumOpportunities: [], winningBoards: [], vacuumHijackPins: [],
      domainlessViralPins: [], creationMethodBreakdown: [], dominantColorPalette: [], topArbitrageDomains: []
    });
    assert.equal(payload.pinarchive_winners[0].link, '');
    assert.equal(payload.pinarchive_winners[0].title, 'Win & Go');
    assert.equal(payload.pinarchive_winners[0].board_name, 'Top & Best');
  });
});

describe('05. Phase 4A.3 Closure (Stage 0 4-Source Expansion, Scoped Mode C, TT/TF/FT/FF + enable_serp_harvest=false, Mode A/B Barriers, workspace_id & crawl_scope 400)', () => {
  it('P1-4a: runs Stage 0 zero-cookie 4-source keyword expansion persisting keyword_expansions & trends_cache via runStage0KeywordExpansions and runKeywordFleetDispatch', async () => {
    const expSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
      if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 401, keyword: 'stage0 matcha', category: 'Food', target_pin_count: 20, is_active: true }];
      if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'stage0 matcha latte' }];
      return [];
    });

    clearInterestVolumeCaches();
    const seenAuthHeaders = [];
    const directExp = await withMockedGlobalFetch(
      async (url, init = {}) => {
        const u = String(url);
        const hdrs = init?.headers || {};
        seenAuthHeaders.push({ url: u, hasCookie: Object.keys(hdrs).some((k) => k.toLowerCase() === 'cookie') });
        if (u.includes('AdvancedTypeaheadResource')) {
          return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'stage0 matcha latte' }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('InterestResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                id: '888', name: 'Stage0 Matcha', internal_search_count: 10000,
                seo_related_interests: [{ name: 'Stage0 Matcha Whisk', url_name: 'stage0-matcha-whisk', id: '889' }],
                ideas_klp_pivots: [{ pivot_display_text: 'Iced', pivot_full_name: 'Iced Stage0 Matcha', pivot_url: '/ideas/iced-stage0-matcha/890/' }]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('trends.pinterest.com')) {
          return new Response(JSON.stringify([
            { term: 'stage0 matcha', counts: [50, 75], hasPrediction: false },
            { term: 'stage0 matcha cake', counts: [60, 90], hasPrediction: true }
          ]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => runStage0KeywordExpansions(expSql, {
        keywords: [{ id: 401, keyword: 'stage0 matcha' }],
        workspaceId: 2,
        folderId: 13,
        country: 'US',
        force: true
      })
    );
    assert.equal(directExp.enabled, true);
    assert.ok(directExp.typeahead_upserted >= 1);
    assert.ok(directExp.interest_upserted >= 1);
    assert.ok(directExp.trends_fetched >= 1 && directExp.trends_upserted >= 1);
    assert.equal(directExp.total_upserted, directExp.typeahead_upserted + directExp.interest_upserted + directExp.trends_upserted);
    assert.equal(seenAuthHeaders.some((h) => h.hasCookie), false, 'Stage 0 expansion must remain strictly zero-cookie');
    assert.ok(expSql.calls.some((c) => /INSERT INTO keyword_expansions/i.test(c.sql)));
    assert.ok(expSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)));

    // Stage 0 dispatcher runs expansion automatically when TARGET_KEYWORD is targeted and RUN_KEYWORD_EXPANSION !== 'false'
    clearInterestVolumeCaches();
    const dispatchWithExp = await withMockedGlobalFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('AdvancedTypeaheadResource')) {
          return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'stage0 matcha ice' }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('trends.pinterest.com')) {
          return new Response(JSON.stringify([{ term: 'stage0 matcha', counts: [50, 75], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ resource_response: { data: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => runKeywordFleetDispatch({ sql: expSql, env: { TARGET_KEYWORD: 'stage0 matcha', WORKSPACE_ID: '2' } })
    );
    assert.ok(dispatchWithExp.expansionSummary && dispatchWithExp.expansionSummary.enabled === true);
    assert.equal(dispatchWithExp.matrixTasks[0].workspace_id, '2');
  });

  it('P1-4b & P2-2: scopes folder_id + target_keyword across Mode C dispatch & worker, and blocks TF + enable_serp_harvest=false across routes, Stage 0, Mode A & Mode B', async () => {
    // 1. Mode C dispatch with folder_id + target_keyword filters SQL by LOWER(tk.keyword) = ANY(...) and emits target_keyword, all_keyword_ids & workspace_id
    const scopedModeCSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 20 }];
      }
      if (/effective_serp_top_n/i.test(q)) return [{ id: 701, keyword: 'matcha cake', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
      if (/FROM keyword_folder_items kfi/i.test(q)) return [{ id: 701 }];
      return [];
    });
    const modeCRes = await runKeywordFleetDispatch({
      sql: scopedModeCSql,
      env: { FOLDER_ID: '13', TARGET_KEYWORD: 'matcha cake', WORKSPACE_ID: '2', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.equal(modeCRes.mode, 'folder_pin_partition');
    assert.equal(modeCRes.taskCount, 20);
    assert.equal(modeCRes.matrixTasks[0].target_keyword, 'matcha cake');
    assert.equal(modeCRes.matrixTasks[0].all_keyword_ids, '701');
    assert.equal(modeCRes.matrixTasks[0].workspace_id, '2');
    assert.ok(scopedModeCSql.calls.some((c) => /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));

    // 2. Mode C worker enforces workspace mismatch guard AND scopes barrier + Phase 1B SQL (skipping full-folder pools) when rawTargetKeyword is set
    const wsMismatchSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS1 Folder', workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true }];
      return [];
    });
    const prevExitCode = process.exitCode;
    await runFolderPinPartitionMode({
      sql: wsMismatchSql,
      cfg: {
        workerIndex: 0, workerTotal: 1, folderIdInput: 13, workspaceIdInput: 2,
        rawTargetKeyword: 'matcha cake', keywordIdsInput: [], allKeywordIdsInput: [701],
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
      }
    });
    assert.equal(process.exitCode, 1);
    process.exitCode = prevExitCode;
    assert.equal(wsMismatchSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false);

    const scopedWorkerSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_crawl_enabled: true, velocity_tracking_enabled: true }];
      if (/COUNT\(\*\)::int as pending/i.test(q)) return [{ pending: 0 }];
      return [];
    });
    await runFolderPinPartitionMode({
      sql: scopedWorkerSql,
      cfg: {
        workerIndex: 1, workerTotal: 2, folderIdInput: 13, workspaceIdInput: 2,
        rawTargetKeyword: 'matcha cake', keywordIdsInput: [], allKeywordIdsInput: [701],
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
      }
    });
    assert.ok(scopedWorkerSql.calls.some((c) => /COUNT\(\*\)::int as pending/i.test(c.sql) && /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));
    assert.ok(scopedWorkerSql.calls.some((c) => /FROM keyword_serp_positions ksp/i.test(c.sql) && /JOIN tracked_keywords tk/i.test(c.sql) && /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));
    assert.equal(scopedWorkerSql.calls.some((c) => /FROM campaign_tracked_pins/i.test(c.sql)), false, 'Scoped Mode C must skip full-folder campaign_tracked_pins pool');

    // 3. P2-2: TF (serp=true, vel=false) + enable_serp_harvest=false returns 409 on routes and 0 tasks on Stage 0 Mode C / Mode A / Mode B
    const tfRouteSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 60, name: 'TF Campaign', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: false, newborn_crawl_enabled: false, metadata: {} }];
      }
      if (/FROM tracked_keywords tk/i.test(q)) {
        return [{ kw: 'tf kw', metadata: {}, serp_crawl_enabled: true, velocity_tracking_enabled: false }];
      }
      return [];
    });
    const tfApp = makeTestApp({ sql: tfRouteSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    let tfDispatches = 0;
    try {
      await withMockedGlobalFetch(
        async () => {
          tfDispatches += 1;
          return new Response(null, { status: 204 });
        },
        async () => {
          const rAudit409 = await tfApp.inject({
            method: 'POST', url: '/api/folders/60/dispatch-audit',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ enable_serp_harvest: false })
          });
          assert.equal(rAudit409.statusCode, 409);

          const rDwFolder409 = await tfApp.inject({
            method: 'POST', url: '/api/keywords/dispatch-workflow',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 60, enable_serp_harvest: false })
          });
          assert.equal(rDwFolder409.statusCode, 409);

          const rDwKw409 = await tfApp.inject({
            method: 'POST', url: '/api/keywords/dispatch-workflow',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ target_keyword: 'tf kw', enable_serp_harvest: 'false' })
          });
          assert.equal(rDwKw409.statusCode, 409);
        }
      );
      assert.equal(tfDispatches, 0, 'TF + enable_serp_harvest=false must emit 0 GHA dispatches');
    } finally {
      await tfApp.close();
    }

    // Stage 0 Mode C TF + ENABLE_SERP_HARVEST=false -> 0 tasks
    const modeCTf = await runKeywordFleetDispatch({
      sql: tfRouteSql,
      env: { FOLDER_ID: '60', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.equal(modeCTf.taskCount, 0);
    assert.equal(modeCTf.paused, true);

    // Stage 0 Mode A TF + ENABLE_SERP_HARVEST=false -> 0 tasks
    const modeATfSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/effective_serp_top_n/i.test(q)) return [{ id: 801, keyword: 'tf sweep kw', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
      if (/COUNT\(/i.test(q)) return [{ total: 0 }];
      return [];
    });
    const modeATf = await runKeywordFleetDispatch({
      sql: modeATfSql,
      env: { WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false' }
    });
    assert.equal(modeATf.taskCount, 0);

    // Stage 0 Mode B TF + ENABLE_SERP_HARVEST=false -> 0 tasks
    const modeBTfSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
      return [];
    });
    const modeBTf = await runKeywordFleetDispatch({
      sql: modeBTfSql,
      env: { TARGET_KEYWORD: 'tf kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.equal(modeBTf.taskCount, 0);
    assert.equal(modeBTf.paused, true);
  });

  it('P1-5, P1-6, P1-3 & P2-3: enforces Mode B pre-Phase1A gating, Mode A WS1 ungrouped / WS2 FF / comma-dispatch 0s barrier, workspace_id forwarding & crawl_scope 400 validation', async () => {
    // 1. P1-5: Mode B FF (serpAllowed=false, velocityAllowed=false) returns BEFORE Phase 1A (0 SERP harvests, 0 Phase 1B queries)
    const modeBFfSql = createMockSql((q) => {
      if (/FROM tracked_keywords WHERE id =/i.test(q)) return [{ id: 99, keyword: 'ff kw', category: 'Food', target_pin_count: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: false, has_active_velocity: false }];
      return [];
    });
    await runSingleKeywordPartitionMode({
      sql: modeBFfSql,
      cfg: {
        workerIndex: 0, workerTotal: 1, targetKeyword: 'ff kw', keywordIdInput: 99, workspaceIdInput: 2,
        hasExplicitKeywordIdsEnv: false, hasExplicitAllKeywordIdsEnv: false,
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
      }
    });
    assert.equal(modeBFfSql.calls.some((c) => /phase1a_completed_token|FROM keyword_serp_positions/i.test(c.sql)), false, 'Mode B FF must exit before Phase 1A and Phase 1B');

    // 2. P1-6c: fetchActiveSerpKeywords & fetchActiveVelocityKeywords preserve ungrouped for WS1 and restrict WS2+
    const qSql = createMockSql(() => []);
    await fetchActiveSerpKeywords(qSql, { workspaceId: 1 });
    await fetchActiveVelocityKeywords(qSql, { workspaceId: 2 });
    assert.ok(qSql.calls.some((c) => /\$[0-9]+::int = 1 AND NOT EXISTS \(SELECT 1 FROM keyword_folder_items/i.test(c.sql)));

    // 3. P1-6b: Mode A multi-worker comma dispatch uses explicit allSerpKeywordIdsInput (0 global DB query, 0s barrier, skips standalone pools)
    const commaModeASql = createMockSql((q) => {
      if (/COUNT\(\*\)::int AS pending/i.test(q)) return [{ pending: 0 }];
      return [];
    });
    await runGlobalKeywordSweepMode({
      sql: commaModeASql,
      cfg: {
        workerIndex: 1, workerTotal: 2,
        hasExplicitKeywordIdsEnv: true, keywordIdsInput: [], serpKeywordIdsInput: [],
        hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [701, 702], velocityKeywordIdsInput: [701, 702],
        hasExplicitAllSerpKeywordIdsEnv: true, allSerpKeywordIdsInput: [701],
        rawTargetKeyword: 'kw a,kw b', targetKeyword: '', keywordIdInput: null, workspaceIdInput: 2,
        crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
      }
    });
    const barrierCall = commaModeASql.calls.find((c) => /COUNT\(\*\)::int AS pending/i.test(c.sql));
    assert.ok(barrierCall && Array.isArray(barrierCall.values[0]) && barrierCall.values[0].length === 1 && barrierCall.values[0][0] === 701);
    assert.equal(commaModeASql.calls.some((c) => /FROM campaign_tracked_pins|FROM workspace_watchlist|FROM workspace_newborn_pins/i.test(c.sql)), false, 'Targeted comma Mode A must skip standalone pools');

    // 4. P1-3 & P2-3: Invalid crawl_scope returns 400 BAD_REQUEST across intake, sync, dispatch-workflow, dispatch-audit & Stage 0; valid dispatches include workspace_id
    const scopeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS2 Active', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, pin_graph_rules: {}, metadata: {} }];
      if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha latte', target_pin_count: 20 }];
      return [];
    });
    await assert.rejects(
      () => runModularKeywordIntake(scopeSql, { workspaceId: 2, keywords: ['matcha latte'], crawl_scope: 'bogus_scope', run_expansion: false }),
      (err) => err?.status === 400 && err?.code === 'BAD_REQUEST'
    );
    await assert.rejects(
      () => runKeywordFleetDispatch({ sql: scopeSql, env: { WORKSPACE_ID: '2', CRAWL_SCOPE: 'bogus_scope' } }),
      /Invalid crawl_scope/i
    );

    const scopeApp = makeTestApp({ sql: scopeSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    const capturedInputs = [];
    try {
      const badSync = await scopeApp.inject({
        method: 'POST', url: '/api/keywords/sync',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword_id: 801, crawl_scope: 'bogus_scope' })
      });
      assert.equal(badSync.statusCode, 400);

      const badDw = await scopeApp.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ folder_id: 13, crawl_scope: 'bogus_scope' })
      });
      assert.equal(badDw.statusCode, 400);

      const badAudit = await scopeApp.inject({
        method: 'POST', url: '/api/folders/13/dispatch-audit',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ crawl_scope: 'bogus_scope' })
      });
      assert.equal(badAudit.statusCode, 400);

      await withMockedGlobalFetch(
        async (_url, init) => {
          capturedInputs.push(JSON.parse(String(init?.body || '{}')).inputs);
          return new Response(null, { status: 204 });
        },
        async () => {
          const okSync = await scopeApp.inject({
            method: 'POST', url: '/api/keywords/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ keyword_id: 801, crawl_scope: 'active_serp' })
          });
          assert.equal(okSync.statusCode, 202);

          const okDw = await scopeApp.inject({
            method: 'POST', url: '/api/keywords/dispatch-workflow',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ folder_id: 13, crawl_scope: 'active_serp' })
          });
          assert.equal(okDw.statusCode, 200);

          const okAudit = await scopeApp.inject({
            method: 'POST', url: '/api/folders/13/dispatch-audit',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
            payload: JSON.stringify({ crawl_scope: 'active_serp' })
          });
          assert.equal(okAudit.statusCode, 200);
        }
      );
      assert.equal(capturedInputs.length, 3);
      assert.equal(capturedInputs.every((inp) => inp.workspace_id === '2' && inp.crawl_scope === 'active_serp'), true, 'All 3 routes must forward workspace_id="2" and crawl_scope="active_serp"');
    } finally {
      await scopeApp.close();
    }
  });
});

describe('05. Phase 4A.4 Closure (Multi-Workspace Keyword Lifecycle & Conflict Isolation, Cross-Workspace Switch/Dispatch Closure, Stage 2 Scoped Consolidation & Fleet Intake Fidelity)', () => {
  it('P1-2 & P2-4: isolates POST /api/keywords & addKeyword across WS2 folders/400/404, preserves foreign paused tracked_keywords with 0 overwrites, keeps WS1 ungrouped parity, and sanitizes wire URLs', async () => {
    const wsRows = [
      { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
      { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
    ];

    // 1. WS2 brand-new keyword with explicit folder_id -> links to folder 202; foreign folder_id -> 404 BEFORE any write
    const ws2NewSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
        const [fid, wid] = vals;
        return (Number(fid) === 202 && Number(wid) === 2) ? [{ id: 202, name: 'WS2 Folder', workspace_id: 2, metadata: {} }] : [];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 910, keyword: 'ws2 brand new', category: 'General', target_pin_count: 20, is_active: true }];
      return [];
    });
    const ws2App = makeTestApp({ sql: ws2NewSql });
    try {
      const okCreate = await ws2App.inject({
        method: 'POST', url: '/api/keywords',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword: 'ws2 brand new', folder_id: 202 })
      });
      assert.equal(okCreate.statusCode, 200);
      assert.equal(okCreate.json().keyword.id, 910);
      assert.ok(ws2NewSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(202) && c.values.includes(910)));

      const preForeignCount = ws2NewSql.calls.filter((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)).length;
      const foreign404 = await ws2App.inject({
        method: 'POST', url: '/api/keywords',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword: 'should fail foreign', folder_id: 101 })
      });
      assert.equal(foreign404.statusCode, 404);
      assert.equal(ws2NewSql.calls.filter((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)).length, preForeignCount, 'Foreign folder_id must perform 0 tracked_keywords writes');

      const empty400 = await ws2App.inject({
        method: 'POST', url: '/api/keywords',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword: '   ' })
      });
      assert.equal(empty400.statusCode, 400);
    } finally {
      await ws2App.close();
    }

    // 2. WS2 with 0 folders -> 400 BAD_REQUEST on POST /api/keywords; WS2 with default folder auto-links when folder_id omitted
    const ws2NoFolderSql = createMockSql((q) => (/FROM workspaces w/i.test(q) ? wsRows : []));
    const ws2NoFolderApp = makeTestApp({ sql: ws2NoFolderSql });
    try {
      const noFolder400 = await ws2NoFolderApp.inject({
        method: 'POST', url: '/api/keywords',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword: 'orphan ws2 kw' })
      });
      assert.equal(noFolder400.statusCode, 400);
      assert.equal(ws2NoFolderSql.calls.some((c) => /INSERT INTO tracked_keywords/i.test(c.sql)), false);
    } finally {
      await ws2NoFolderApp.close();
    }

    // 3. Existing WS1 paused keyword (is_active=false, target_pin_count=25, inspection_mode='top_pins') added by WS2 -> 0 tracked_keywords writes, links WS2 folder_items with serp_top_n
    const collisionSql = createMockSql((q) => {
      if (/FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 205 }];
      if (/owned_by_caller/i.test(q)) {
        return [{
          id: 501, keyword: 'ws1 paused soup', category: 'Food',
          target_pin_count: 25, crawl_pages_limit: 1, inspection_mode: 'top_pins',
          is_active: false, top_pin_title: 'WS1 Secret Top Pin', top_pin_image: 'https://secret.example/top.jpg',
          avg_daily_velocity: 88, owned_by_caller: false, other_workspace_count: 1
        }];
      }
      return [];
    });
    const collided = await addKeyword(collisionSql, {
      keyword: 'WS1 Paused Soup',
      target_pin_count: 60,
      inspection_mode: 'full_catalog',
      workspaceId: 2
    }, { workspaceId: 2, requireWorkspaceOwnership: true, autoLinkDefaultFolder: true });
    assert.equal(collided.id, 501);
    assert.equal(collided.is_active, false, 'Foreign paused keyword must retain is_active=false');
    assert.equal(collided.target_pin_count, 25, 'Foreign keyword target_pin_count must remain untouched');
    assert.equal(collided.inspection_mode, 'top_pins', 'Foreign keyword inspection_mode must remain untouched');
    assert.equal(collided.top_pin_title, undefined, 'Shared keyword response must omit private top_pin_title');
    assert.equal(collided.top_pin_image, undefined, 'Shared keyword response must omit private top_pin_image');
    assert.equal(collided.avg_daily_velocity, undefined, 'Shared keyword response must omit private avg_daily_velocity');
    assert.equal(collisionSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false, 'Cross-tenant collision must perform 0 tracked_keywords writes');
    assert.ok(collisionSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(205) && c.values.includes(501) && c.values.includes(60)));

    // 4. WS1 ungrouped visibility + XSS wire URL sanitization across listKeywords, getKeywordPins, getFolderCreators, status & delete
    const xss = '&#106;avascript:alert(1)';
    const ws1ReadSql = createMockSql((q) => {
      if (/WITH paged_keywords/i.test(q)) {
        return [{ id: 77, keyword: 'ws1 ungrouped', top_pin_title: 'Pie &amp; Tart', top_pin_image: xss, folders: [] }];
      }
      if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_serp_positions ksp/i.test(q)) {
        return [{
          pin_id: '900000000001', title: 'Soup &amp; Co', destination_url: xss, image_url: xss, board_name: 'Boards &amp; More',
          metadata: { pinner: { username: 'x', full_name: 'Chef &amp; Co', image_small_url: xss }, leaked_raw: 'javascript:alert(1)' }
        }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
      if (/FROM folder_competitor_items/i.test(q)) {
        return [{ username: 'chef_xss', display_name: 'Chef &amp; Co', avatar_url: xss, monthly_reach: 1000, profile_views: 2000, is_linked: true, is_tracked: true }];
      }
      return [];
    });
    const kwList = await listKeywords(ws1ReadSql, { workspaceId: 1 });
    assert.equal(kwList[0].top_pin_title, 'Pie & Tart');
    assert.equal(kwList[0].top_pin_image, '');
    assert.ok(ws1ReadSql.calls.some((c) => /\$[0-9]+::int = 1 AND \$[0-9]+::int IS NULL AND NOT EXISTS \(/i.test(c.sql)));

    const kwPins = await getKeywordPins(ws1ReadSql, 77, { workspaceId: 1 });
    assert.equal(kwPins[0].destination_url, '');
    assert.equal(kwPins[0].image_url, '');
    assert.equal(kwPins[0].metadata?.pinner?.image_small_url, undefined, 'getKeywordPins must strip malicious metadata.pinner.image_small_url');
    assert.equal(kwPins[0].metadata?.pinner?.full_name, 'Chef & Co');
    assert.equal(kwPins[0].metadata?.leaked_raw, undefined, 'getKeywordPins must slim metadata allowlist');

    const slimXss = slimSerpPinMetadata({ pinner: { username: 'x', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(1)' } });
    assert.equal(slimXss.pinner.image_small_url, undefined);
    assert.equal(slimXss.pinner.full_name, 'Chef & Co');
    const slimSafe = slimSerpPinMetadata({ pinner: { username: 'x', image_small_url: 'https://i.pinimg.com/75x75/avatar.jpg' } });
    assert.equal(slimSafe.pinner.image_small_url, 'https://i.pinimg.com/75x75/avatar.jpg');

    const dispXss = await getKeywordDisplacedPins(ws1ReadSql, 77, { workspaceId: 1 });
    assert.equal(dispXss.pins[0].image_url, '');
    assert.equal(dispXss.pins[0].metadata?.pinner?.image_small_url, undefined);

    const fc = await listFolderCreatorsWithDiscovery(ws1ReadSql, 10, { workspaceId: 1 });
    assert.equal(fc.all_creators[0].avatar_url, null);
    assert.equal(fc.all_creators[0].display_name, 'Chef & Co');

    // WS1 ungrouped keyword status toggle & delete succeed while WS2 remains folder-scoped
    const ungroupedSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/other_workspace_count/i.test(q)) return [{ owned: false, other_workspace_count: 0 }];
      if (/SELECT tk\.id FROM tracked_keywords tk/i.test(q) || /SELECT DISTINCT tk\.id/i.test(q)) return [{ id: 77 }];
      if (/UPDATE tracked_keywords tk SET is_active/i.test(q)) return [{ id: 77, is_active: false }];
      return [];
    });
    const ungroupedApp = makeTestApp({ sql: ungroupedSql });
    try {
      const stRes = await ungroupedApp.inject({
        method: 'POST', url: '/api/keywords/status',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ id: 77, is_active: false })
      });
      assert.equal(stRes.statusCode, 200);
      const delRes = await ungroupedApp.inject({
        method: 'DELETE', url: '/api/keywords?id=77',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(delRes.statusCode, 200);
      assert.deepEqual(delRes.json().purged_ids, [77]);
    } finally {
      await ungroupedApp.close();
    }
  });

  it('P2-1a: closes WS2 -> WS1 FF cross-workspace target_keyword across dispatch-workflow (404), resolveKeywordCampaignSwitches, Stage 0 dispatch (0 tasks, 0 reactivations) & Mode C all_serp_keyword_ids', async () => {
    const wsRows = [
      { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
      { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
    ];
    let dispatches = 0;
    const crossSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/FROM tracked_keywords tk/i.test(q) && /LOWER\(tk\.keyword\) = ANY/i.test(q)) {
        return [{ kw: 'ws1 ff secret', workspace_id: 1, metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: false }];
      }
      if (/linked_count/i.test(q)) {
        return [{ linked_count: 0, total_linked_count: 1, has_active_serp: false, has_active_velocity: false }];
      }
      return [];
    });

    const app = makeTestApp({ sql: crossSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const r404 = await withMockedGlobalFetch(
        async () => {
          dispatches += 1;
          return new Response(null, { status: 204 });
        },
        () => app.inject({
          method: 'POST', url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ target_keyword: 'ws1 ff secret' })
        })
      );
      assert.equal(r404.statusCode, 404);
      assert.equal(r404.json().error, 'NOT_FOUND');
      assert.equal(dispatches, 0);
    } finally {
      await app.close();
    }

    const sw = await resolveKeywordCampaignSwitches(crossSql, 'ws1 ff secret', 2);
    assert.deepEqual(sw, { serpAllowed: false, velocityAllowed: false, blocked: true, foreignBlocked: true });

    const stage0Blocked = await runKeywordFleetDispatch({
      sql: crossSql,
      env: { TARGET_KEYWORD: 'ws1 ff secret', WORKSPACE_ID: '2' }
    });
    assert.equal(stage0Blocked.taskCount, 0);
    assert.equal(stage0Blocked.blocked, true);
    assert.equal(stage0Blocked.foreignBlocked, true);
    assert.equal(stage0Blocked.expansionSummary, null);
    assert.equal(crossSql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql) || /INSERT INTO tracked_keywords/i.test(c.sql)), false, 'WS2 must perform 0 tracked_keywords reactivations on foreign keyword');

    // Mode C emits all_serp_keyword_ids across all 20 matrix tasks
    const modeCSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 20 }];
      }
      if (/effective_serp_top_n/i.test(q)) {
        return [
          { id: 701, keyword: 'matcha a', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 },
          { id: 702, keyword: 'matcha b', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }
        ];
      }
      if (/FROM keyword_folder_items kfi/i.test(q)) return [{ id: 701 }, { id: 702 }];
      return [];
    });
    const modeCOut = await runKeywordFleetDispatch({ sql: modeCSql, env: { FOLDER_ID: '13', WORKSPACE_ID: '2', RUN_KEYWORD_EXPANSION: 'false' } });
    assert.equal(modeCOut.taskCount, 20);
    assert.equal(modeCOut.matrixTasks[0].all_serp_keyword_ids, '701,702');
    assert.equal(modeCOut.matrixTasks[19].all_serp_keyword_ids, '701,702');
  });

  it('P2-1b: scopes Stage 2 runKeywordFleetConsolidate to WORKSPACE_ID across global broadcast, single keyword & folder cluster and excludes keyword_ignored_pins', async () => {
    // 1. Global broadcast scoped to WS2 with comma TARGET_KEYWORD & keyword_ignored_pins exclusion
    const globalSql = createMockSql((q) => {
      if (/SELECT tk\.id AS keyword_id, ump\.daily_save_velocity/i.test(q)) return [{ keyword_id: 21, daily_save_velocity: 14 }];
      if (/COUNT\(DISTINCT ksp\.pin_id\)::int as total_inspected_pins/i.test(q)) {
        return [{ id: 21, keyword: 'ws2 matcha', category: 'Food', target_pin_count: 20, avg_daily_velocity: 14, total_inspected_pins: 10 }];
      }
      return [];
    });
    const gOut = await runKeywordFleetConsolidate({
      sql: globalSql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: '2', TARGET_KEYWORD: 'ws2 matcha, ws2 tea' }
    });
    assert.equal(gOut.skipped, false);
    const velQ = globalSql.calls.find((c) => /SELECT tk\.id AS keyword_id, ump\.daily_save_velocity/i.test(c.sql));
    const sumQ = globalSql.calls.find((c) => /COUNT\(DISTINCT ksp\.pin_id\)::int as total_inspected_pins/i.test(c.sql));
    assert.ok(velQ && /COALESCE\(kf\.workspace_id, 1\) =/i.test(velQ.sql) && /keyword_ignored_pins/i.test(velQ.sql) && /LOWER\(tk\.keyword\) = ANY/i.test(velQ.sql));
    assert.ok(sumQ && /COALESCE\(kf\.workspace_id, 1\) =/i.test(sumQ.sql) && /keyword_ignored_pins/i.test(sumQ.sql) && /LOWER\(tk\.keyword\) = ANY/i.test(sumQ.sql));
    assert.ok(velQ.values.includes(2) && sumQ.values.includes(2));

    // 2. Single-keyword pin_partition scoped to WS2 & excludes keyword_ignored_pins across all 4 pin queries
    const singleSql = createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 22, keyword: 'ws2 single', category: 'Food', target_pin_count: 20 }];
      if (/total_active_saves/i.test(q)) return [{ active_count: 1, total_active_saves: 400, total_active_repins: 50 }];
      if (/SELECT ump\.daily_save_velocity/i.test(q)) return [{ daily_save_velocity: 10 }];
      if (/displaced_vault/i.test(q)) return [{ displaced_vault: 0 }];
      if (/ORDER BY ksp\.rank_position/i.test(q)) return [{ pin_id: '810000000009', title: 'WS2 Pin', save_count: 400, daily_save_velocity: 10, visual_annotations: [] }];
      return [];
    });
    const sOut = await runKeywordFleetConsolidate({
      sql: singleSql,
      env: { MODE: 'pin_partition', TARGET_KEYWORD: 'ws2 single', WORKSPACE_ID: '2' }
    });
    assert.equal(sOut.skipped, false);
    const singleKwLookup = singleSql.calls.find((c) => /FROM tracked_keywords tk/i.test(c.sql));
    assert.ok(singleKwLookup && /COALESCE\(kf\.workspace_id, 1\) =/i.test(singleKwLookup.sql) && singleKwLookup.values.includes(2));
    assert.equal(singleSql.calls.filter((c) => /keyword_ignored_pins/i.test(c.sql) && c.values.includes(2)).length, 4);

    // 3. Folder cluster skips when folder belongs to WS1 while WORKSPACE_ID='2'
    const foreignFolderSql = createMockSql((q) => {
      if (/FROM keyword_folders WHERE id =/i.test(q)) return [{ id: 14, name: 'WS1 Folder', description: '', workspace_id: 1 }];
      return [];
    });
    const fOut = await runKeywordFleetConsolidate({
      sql: foreignFolderSql,
      env: { MODE: 'folder_pin_partition', FOLDER_ID: '14', WORKSPACE_ID: '2' }
    });
    assert.equal(fOut.skipped, true);
    assert.equal(foreignFolderSql.calls.some((c) => /UPDATE tracked_keywords|UPDATE keyword_folders/i.test(c.sql)), false);
  });

  it('P3-1: preserves Fleet /intake country & run_expansion via intake_ws_${wid} metadata and gates metadata-paused folders cleanly', async () => {
    // 1. Fleet intake with country='GB', run_expansion=false, run_serp=true stamps intake_ws_2 into tracked_keywords.metadata
    let stampedMetadata = null;
    const intakeSql = createMockSql((q, vals) => {
      if (/FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 202 }];
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 202, name: 'WS2 UK', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20 }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 851 }];
      if (/UPDATE tracked_keywords/i.test(q) && /jsonb_typeof\(metadata\)/i.test(q)) {
        const rawVal = vals[0]?.__jsonb ? vals[0].value : vals[0];
        stampedMetadata = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal;
      }
      return [];
    });
    const intakeOut = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => runModularKeywordIntake(intakeSql, {
        workspaceId: 2,
        keywords: ['uk tea set'],
        country: 'GB',
        run_expansion: false,
        run_serp: true,
        env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
      })
    );
    assert.equal(intakeOut.folder_id, 202, 'WS2 intake without folder_id must auto-resolve WS2 default folder');
    assert.deepEqual(stampedMetadata, { intake_ws_2: { country: 'GB', run_expansion: false } });

    // 2. Stage 0 reads intake_ws_2 -> skips expansion when run_expansion=false; runs with country='GB' when run_expansion=true
    assert.deepEqual(resolveStage0ExpansionConfig({}, [{ metadata: { intake_ws_2: { country: 'GB', run_expansion: false } } }], 2), { shouldRun: false, country: 'GB' });
    assert.deepEqual(resolveStage0ExpansionConfig({}, [{ metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } }], 2), { shouldRun: true, country: 'GB' });

    const stage0SkipSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
      if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
        return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'GB', run_expansion: false } } }];
      }
      return [];
    });
    const stage0SkipOut = await runKeywordFleetDispatch({ sql: stage0SkipSql, env: { TARGET_KEYWORD: 'uk tea set', WORKSPACE_ID: '2' } });
    assert.equal(stage0SkipOut.expansionSummary, null, 'Stage 0 must skip expansion when intake_ws_2.run_expansion === false');

    const seenTrendsUrls = [];
    const stage0GbSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
      if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
      if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
        return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } }];
      }
      return [];
    });
    clearInterestVolumeCaches();
    const stage0GbOut = await withMockedGlobalFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('trends.pinterest.com')) {
          seenTrendsUrls.push(u);
          return new Response(JSON.stringify([{ term: 'uk tea set', counts: [40, 80], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => runKeywordFleetDispatch({ sql: stage0GbSql, env: { TARGET_KEYWORD: 'uk tea set', WORKSPACE_ID: '2' } })
    );
    assert.equal(stage0GbOut.expansionSummary?.enabled, true);
    assert.ok(seenTrendsUrls.some((u) => /country=GB/i.test(u)), `Stage 0 Trends must forward GB country from intake_ws_2, got: ${seenTrendsUrls.join(', ')}`);

    // 3. Metadata-paused folder skips fleet dispatch cleanly across expansion, SERP & Newborn (0 GHA calls)
    let pausedDispatches = 0;
    const pausedIntakeSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 203, name: 'WS2 Paused', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: { pause_crawlers: true } }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 852, keyword: 'paused matcha', category: 'General', target_pin_count: 20 }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 852 }];
      return [];
    });
    const pausedOut = await withMockedGlobalFetch(
      async () => {
        pausedDispatches += 1;
        return new Response(null, { status: 204 });
      },
      () => runModularKeywordIntake(pausedIntakeSql, {
        workspaceId: 2,
        folderId: 203,
        keywords: ['paused matcha'],
        run_expansion: true,
        run_serp: true,
        run_newborn: true,
        env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
      })
    );
    assert.equal(pausedDispatches, 0, 'Metadata-paused folder must emit 0 GHA dispatches');
    assert.equal(pausedOut.expansions_summary.dispatched, false);
    assert.equal(pausedOut.expansions_summary.skipped, true);
    assert.equal(pausedOut.expansions_summary.reason, 'FOLDER_CRAWLING_PAUSED');
    assert.equal(pausedOut.serp_results[0]?.skipped, true);
    assert.equal(pausedOut.serp_results[0]?.reason, 'FOLDER_CRAWLING_PAUSED');
    assert.equal(pausedOut.newborn_run?.skipped, true);
    assert.equal(pausedOut.newborn_run?.reason, 'FOLDER_CRAWLING_PAUSED');
  });
});

describe('05. Phase 4A.5 Closure (P1-1 Unified Keyword Lifecycle, P2-5 Folder Items Explicit Linking, P3-1 Sync Pause Parity & P2-2 SERP Pin Dossier XSS Sanitization)', () => {
  it('P1-1(A/B/C): unlocks ungrouped WS1 keywords in assertKeywordInWorkspace/updateKeywordSettings/resolveKeywordBySlug, preserves WS1 ownership on WS2 co-enrollment, rejects unlinked shared keywords, and omits private fields', async () => {
    // 1. assertKeywordInWorkspace accepts ungrouped WS1 keyword (kid=77), rejects WS2 (404) and rejects foreign WS2-owned keyword in WS1 (404)
    const ws1UngroupedSql = createMockSql((q, vals) => {
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
        const kid = Number(vals[2]);
        if (kid === 77) return [{ owned: false, other_workspace_count: 0 }];
        if (kid === 88) return [{ owned: false, other_workspace_count: 1 }];
        return [{ owned: false, other_workspace_count: 0 }];
      }
      if (/SELECT tk\.id FROM tracked_keywords tk/i.test(q)) {
        return Number(vals[0]) === 77 ? [{ id: 77 }] : [];
      }
      if (/UPDATE tracked_keywords tk/i.test(q)) {
        return [{ id: 77, keyword: 'ws1 ungrouped', category: 'General', target_pin_count: 40, crawl_pages_limit: 2, inspection_mode: 'full_catalog' }];
      }
      return [];
    });
    const ws1Own = await assertKeywordInWorkspace(ws1UngroupedSql, 77, 1);
    assert.deepEqual(ws1Own, { keyword_id: 77, owned: true, otherWorkspaceCount: 0 });
    await assert.rejects(() => assertKeywordInWorkspace(ws1UngroupedSql, 77, 2), (err) => err?.status === 404);
    await assert.rejects(() => assertKeywordInWorkspace(ws1UngroupedSql, 88, 1), (err) => err?.status === 404);

    // updateKeywordSettings succeeds on ungrouped WS1 keyword via assertKeywordInWorkspace
    const updatedUngrouped = await updateKeywordSettings(ws1UngroupedSql, 77, { target_pin_count: 40 }, { workspaceId: 1 });
    assert.equal(updatedUngrouped.target_pin_count, 40);

    // Folder-less WS1 resolveKeywordBySlug(autoCreate=true) succeeds with targetFolderId=null
    const folderlessWs1Sql = createMockSql((q) => {
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 78, keyword: 'ws1 slug solo', category: 'Organic Search', target_pin_count: 20 }];
      return [];
    });
    const ws1SlugRow = await resolveKeywordBySlug(folderlessWs1Sql, 'ws1-slug-solo', true, { workspaceId: 1 });
    assert.equal(ws1SlugRow.id, 78);
    assert.equal(folderlessWs1Sql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql)), false);

    // 2. P1-1(B): WS2 co-enrolling an ungrouped WS1 keyword creates/uses WS1 'General' folder and links WS1 BEFORE linking WS2, omitting private fields
    const opOrder = [];
    const preserveSql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 21, name: 'WS2 Target', workspace_id: 2, metadata: {} }];
      }
      if (/owned_by_caller/i.test(q)) {
        return [{
          id: 777, keyword: 'ws1 ungrouped gem', category: 'Food',
          is_active: true, target_pin_count: 30, crawl_pages_limit: 2, inspection_mode: 'full_catalog',
          top_pin_title: 'Private WS1 Title', top_pin_image: 'https://private.example/img.jpg',
          avg_daily_velocity: 145, owned_by_caller: false, other_workspace_count: 0
        }];
      }
      if (/SELECT id FROM keyword_folders WHERE workspace_id = 1/i.test(q)) return [];
      if (/INSERT INTO keyword_folders/i.test(q)) {
        opOrder.push('create_ws1_general_folder');
        return [{ id: 100 }];
      }
      if (/INSERT INTO keyword_folder_items/i.test(q)) {
        opOrder.push(`link_fid_${vals[0]}_kw_${vals[2] ?? vals[1]}`);
        return [];
      }
      return [];
    });
    const ws2CoEnrolled = await addKeyword(preserveSql, {
      keyword: 'ws1 ungrouped gem', workspaceId: 2, folderId: 21
    }, { workspaceId: 2, folderId: 21, autoLinkDefaultFolder: false });
    assert.equal(ws2CoEnrolled.id, 777);
    assert.equal(ws2CoEnrolled.top_pin_title, undefined);
    assert.equal(ws2CoEnrolled.top_pin_image, undefined);
    assert.equal(ws2CoEnrolled.avg_daily_velocity, undefined);
    assert.deepEqual(opOrder, ['create_ws1_general_folder', 'link_fid_100_kw_777', 'link_fid_21_kw_777']);
    assert.equal(preserveSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false);

    // 3. P1-1(C): Unlinked shared keyword (targetFolderId=null, isForeignOrShared=true) throws 400 with 0 DB writes
    const unlinkedSharedSql = createMockSql((q) => {
      if (/owned_by_caller/i.test(q)) {
        return [{ id: 888, keyword: 'ws2 private term', is_active: true, owned_by_caller: false, other_workspace_count: 1 }];
      }
      return [];
    });
    await assert.rejects(
      () => addKeyword(unlinkedSharedSql, { keyword: 'ws2 private term', workspaceId: 1 }, { workspaceId: 1 }),
      (err) => err?.status === 400 && /shared keyword/i.test(err.message)
    );
    await assert.rejects(
      () => resolveKeywordBySlug(unlinkedSharedSql, 'ws2-private-term', true, { workspaceId: 1 }),
      (err) => err?.status === 400 && /shared keyword/i.test(err.message)
    );
    assert.equal(unlinkedSharedSql.calls.some((c) => /INSERT INTO|UPDATE /i.test(c.sql)), false);
  });

  it('P2-5: prevents POST /api/folders/:id/items & direct addKeyword(autoLinkDefaultFolder=false) from polluting oldest WS2 folder #20', async () => {
    const wsRows = [
      { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
      { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 2 }
    ];
    const linkedFids = [];
    const folderItemsSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
        const fid = Number(vals[0]);
        return fid === 21 ? [{ id: 21, name: 'WS2 Second Folder', workspace_id: 2, metadata: {} }] : [];
      }
      if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) {
        return [{ id: 20 }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 921, keyword: 'folder21 keyword', category: 'General', target_pin_count: 20 }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) {
        linkedFids.push(Number(vals[0]));
        return [{ keyword_id: 921 }];
      }
      return [];
    });

    const app = makeTestApp({ sql: folderItemsSql });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/folders/21/items',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keywords: ['folder21 keyword'] })
      });
      assert.equal(res.statusCode, 200);
      assert.equal(linkedFids.includes(20), false, 'Must NEVER link to WS2 oldest folder #20');
      assert.equal(linkedFids.every((fid) => fid === 21), true, 'Must link strictly to target folder #21');
      assert.equal(folderItemsSql.calls.some((c) => /ORDER BY id ASC LIMIT 1/i.test(c.sql)), false);
    } finally {
      await app.close();
    }

    // Direct addKeyword without autoLinkDefaultFolder skips oldest-folder lookup for WS2
    const directSql = createMockSql((q) => {
      if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 20 }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 922, keyword: 'campaign helper kw', category: 'General', target_pin_count: 20 }];
      return [];
    });
    const directRow = await addKeyword(directSql, { keyword: 'campaign helper kw', workspaceId: 2 });
    assert.equal(directRow.id, 922);
    assert.equal(directSql.calls.some((c) => /ORDER BY id ASC LIMIT 1/i.test(c.sql)), false);
    assert.equal(directSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql)), false);
  });

  it('P3-1: enforces POST /api/keywords/sync 409 pause parity across BOTH fleet & direct modes while permitting force=true', async () => {
    const wsRows = [
      { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 }
    ];
    const pauseSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        if (fid === 31) return [{ id: 31, name: 'SERP Off', workspace_id: 1, serp_crawl_enabled: false, metadata: {} }];
        if (fid === 32) return [{ id: 32, name: 'Meta Paused', workspace_id: 1, serp_crawl_enabled: true, metadata: { status: 'paused' } }];
      }
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'sync test kw', target_pin_count: 20 }];
      return [];
    });

    const app = makeTestApp({ sql: pauseSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    let outboundCalls = 0;
    try {
      await withMockedGlobalFetch(
        async () => {
          outboundCalls += 1;
          return new Response(null, { status: 204 });
        },
        async () => {
          for (const execution_mode of ['fleet', 'direct']) {
            const rDisabled = await app.inject({
              method: 'POST', url: '/api/keywords/sync',
              headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
              payload: JSON.stringify({ keyword_id: 801, folder_id: 31, execution_mode })
            });
            assert.equal(rDisabled.statusCode, 409, `${execution_mode} must return 409 when serp_crawl_enabled=false`);
            assert.equal(rDisabled.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');

            const rMetaPaused = await app.inject({
              method: 'POST', url: '/api/keywords/sync',
              headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
              payload: JSON.stringify({ keyword_id: 801, folder_id: 32, execution_mode })
            });
            assert.equal(rMetaPaused.statusCode, 409, `${execution_mode} must return 409 when folder metadata is paused`);
            assert.equal(rMetaPaused.json().error, 'FOLDER_CRAWLING_PAUSED');
          }
          assert.equal(outboundCalls, 0, 'Paused syncs must perform 0 outbound calls');

          // force: true bypasses pause guard in fleet mode
          const rForced = await app.inject({
            method: 'POST', url: '/api/keywords/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ keyword_id: 801, folder_id: 32, execution_mode: 'fleet', force: true })
          });
          assert.equal(rForced.statusCode, 202);
          assert.equal(outboundCalls, 1);
        }
      );
    } finally {
      await app.close();
    }
  });

  it('P2-2: sanitizes image_url, destination_url, creator_avatar_url (per-candidate fallback), board_url & creator_url on GET /api/keywords/pins/dossier & getPinDeepDossier', async () => {
    const xssJs = 'javascript:alert(1)';
    const xssEntity = '&#106;avascript:alert(2)';
    const xssCtrl = 'java&#x09;script:alert(3)';
    const safeAvatar = 'https://i.pinimg.com/75x75/safe-avatar.jpg';
    const wsRows = [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];

    const makeDossierSql = (boardUrlVal, avatarOverride) => createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM universal_master_pins/i.test(q)) {
        return [{
          pin_id: '900111222333',
          title: 'Dossier &amp; Safe',
          description: 'Desc &amp; Clean',
          destination_url: xssEntity,
          image_url: xssCtrl,
          clean_domain: 'example.com',
          creator_username: 'chef_safe',
          board_name: 'Dinner &amp; Bowls',
          save_count: 120,
          repin_count: 45,
          daily_save_velocity: 8,
          metadata: {
            board_url: boardUrlVal,
            pinner: { username: 'chef_safe', full_name: 'Chef &amp; Co', image_small_url: safeAvatar }
          }
        }];
      }
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 50,
          username: 'chef_safe',
          display_name: 'Chef &amp; Co',
          avatar_url: avatarOverride,
          follower_count: 5000
        }];
      }
      return [];
    });

    // 1. Poisoned competitor_profile.avatar_url falls back to valid pinner.image_small_url; relative board_url preserved; XSS image_url/destination_url stripped
    const dossier1 = await getPinDeepDossier(makeDossierSql('/chef_safe/dinner-recipes/', xssJs), '900111222333', 77, { workspaceId: 1, forceRefresh: true });
    assert.equal(dossier1.success, true);
    assert.equal(dossier1.image_url, '');
    assert.equal(dossier1.destination_url, '');
    assert.equal(dossier1.creator_avatar_url, safeAvatar, 'Poisoned competitor avatar must fall back to safe pinner.image_small_url');
    assert.equal(dossier1.board_url, '/chef_safe/dinner-recipes/', 'Safe relative board_url must be preserved');
    assert.equal(dossier1.creator_url, 'https://www.pinterest.com/chef_safe/');

    // 2. Wire route GET /api/keywords/pins/dossier strips poisoned board_url & image_url with 0 javascript: leaks
    const routeApp = makeTestApp({ sql: makeDossierSql(xssEntity, xssCtrl) });
    try {
      const res = await routeApp.inject({
        method: 'GET',
        url: '/api/keywords/pins/dossier?pin_id=900111222333&keyword_id=77&refresh=true',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.image_url, '');
      assert.equal(body.destination_url, '');
      assert.equal(body.creator_avatar_url, safeAvatar);
      assert.ok(!String(body.board_url || '').toLowerCase().includes('javascript:'), 'Poisoned board_url must never leak javascript:');
      assert.equal(body.creator_url, 'https://www.pinterest.com/chef_safe/');
    } finally {
      await routeApp.close();
    }
  });
});

describe('05. Phase 4A.6 Exhaustive Closure (P1-1 Folder Items IDOR, P1-2 Enrollment/Slug/WS1 Adoption, P3-1 Implicit Sync Pause, Expansion Route Siblings & Canonical Wire-JSON URL Sweep)', () => {
  it('P1-1: rejects cross-tenant & invalid keyword_id/keyword_ids on POST /api/folders/items and POST /api/folders/:id/items while allowing owned IDs', async () => {
    const wsRows = [
      { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
      { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
    ];
    let kfiInsertCount = 0;
    const idorSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 21, name: 'WS2 Folder', workspace_id: 2, metadata: {} }];
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
        const kid = Number(vals[2]);
        // kid=501 owned by WS1 only; kid=502 owned by WS2
        return kid === 502 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
      }
      if (/INSERT INTO keyword_folder_items/i.test(q)) {
        kfiInsertCount += 1;
        return [{ folder_id: 21, keyword_id: 502 }];
      }
      return [];
    });
    const app = makeTestApp({ sql: idorSql });
    try {
      const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };
      // Foreign single keyword_id -> 404 on both endpoints
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/items', headers: ws2Headers, payload: JSON.stringify({ folder_id: 21, keyword_id: 501 }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_id: 501 }) })).statusCode, 404);
      // Mixed batch containing 1 foreign ID -> 404 on both endpoints
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/items', headers: ws2Headers, payload: JSON.stringify({ folder_id: 21, keyword_ids: [502, 501] }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_ids: [502, 501] }) })).statusCode, 404);
      // Invalid non-positive keyword_id -> 400
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/items', headers: ws2Headers, payload: JSON.stringify({ folder_id: 21, keyword_id: -5 }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_ids: ['abc'] }) })).statusCode, 400);
      assert.equal(kfiInsertCount, 0, 'Rejected IDOR/invalid requests must perform 0 keyword_folder_items writes');

      // Owned keyword_id & keyword_ids -> 200
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/items', headers: ws2Headers, payload: JSON.stringify({ folder_id: 21, keyword_id: 502 }) })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_ids: [502] }) })).statusCode, 200);
      assert.equal(kfiInsertCount, 2);
    } finally {
      await app.close();
    }
  });

  it('P1-2: preserves ungrouped WS1 keywords in ensureFolderKeywordsLinkedTx, matches canonical_keyword slug in findKeywordOwnership, and adopts WS1 default folder on shared keyword', async () => {
    // 1. ensureFolderKeywordsLinkedTx in WS2 preserves ungrouped WS1 keyword BEFORE inserting WS2 link
    const ops = [];
    const enrollSql = createMockSql((q, vals) => {
      if (/SELECT id, keyword\s+FROM tracked_keywords/i.test(q)) return [{ id: 601, keyword: 'autumn pie' }];
      if (/SELECT tk\.id FROM tracked_keywords tk/i.test(q) && /NOT EXISTS/i.test(q)) return [{ id: 601 }];
      if (/SELECT id FROM keyword_folders WHERE workspace_id = 1/i.test(q)) return [{ id: 10 }];
      if (/INSERT INTO keyword_folder_items/i.test(q)) {
        const kid = vals.length >= 3 ? vals[2] : vals[1];
        ops.push(`link_fid_${vals[0]}_kw_${kid}`);
        return [];
      }
      return [];
    });
    const linked = await ensureFolderKeywordsLinkedTx(enrollSql, { folderId: 21, workspaceId: 2, keywords: ['autumn pie'] });
    assert.equal(linked.length, 1);
    assert.deepEqual(ops, ['link_fid_10_kw_601', 'link_fid_21_kw_601']);

    // 2. Folder-backed WS1 omitting folder_id on WS2-owned keyword (matched via canonical_keyword) adopts WS1 folder #10 and strips private fields
    const ws1AdoptSql = createMockSql((q) => {
      if (/owned_by_caller/i.test(q)) {
        return [{
          id: 602, keyword: 'ws2 secret cake', category: 'Food', is_active: true,
          target_pin_count: 25, crawl_pages_limit: 1, inspection_mode: 'top_pins',
          top_pin_title: 'WS2 Private Top', avg_daily_velocity: 77,
          owned_by_caller: false, other_workspace_count: 1
        }];
      }
      if (/SELECT id FROM keyword_folders WHERE workspace_id = 1/i.test(q)) return [{ id: 10 }];
      return [];
    });
    const adopted = await addKeyword(ws1AdoptSql, { keyword: 'ws2-secret-cake', workspaceId: 1 }, { workspaceId: 1 });
    assert.equal(adopted.id, 602);
    assert.equal(adopted.top_pin_title, undefined);
    assert.equal(adopted.avg_daily_velocity, undefined);
    assert.ok(ws1AdoptSql.calls.some((c) => /tk\.canonical_keyword =/i.test(c.sql)));
    assert.ok(ws1AdoptSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(10) && c.values.includes(602)));
  });

  it('P3-1 & Expansion Siblings: gates implicit-folder POST /api/keywords/sync (fleet & direct), guards tracked_keyword_id on /expansions/route, and sanitizes cached trends popular_pins', async () => {
    const wsRows = [
      { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 },
      { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
    ];
    let linkedFoldersResponse = [{ id: 31, serp_crawl_enabled: false, metadata: {} }];
    const syncImplicitSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return wsRows;
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
        return Number(vals[2]) === 801 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
      }
      if (/SELECT kf\.id, kf\.serp_crawl_enabled, kf\.metadata/i.test(q)) return linkedFoldersResponse;
      if (/FROM tracked_keywords/i.test(q) && /popular_pins/i.test(q)) {
        return [{
          popular_pins: [{
            title: 'Pop &amp; Trend',
            image_url: 'java&#x09;script:alert(1)',
            destination_url: '//evil.example.com/x',
            board_url: '/chef/ok-board/',
            url: '/api/admin',
            link: '&#106;avascript:alert(2)'
          }]
        }];
      }
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'implicit paused kw', target_pin_count: 20 }];
      return [];
    });

    const app = makeTestApp({ sql: syncImplicitSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    let outbound = 0;
    try {
      await withMockedGlobalFetch(
        async (url) => {
          const u = String(url);
          if (u.includes('trends.pinterest.com')) {
            return new Response(JSON.stringify([{ term: 'autumn', counts: [50, 80], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          outbound += 1;
          return new Response(null, { status: 204 });
        },
        async () => {
          const h1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
          // Implicit folder with serp_crawl_enabled=false -> 409 in both fleet & direct
          for (const execution_mode of ['fleet', 'direct']) {
            const r = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h1, payload: JSON.stringify({ keyword_id: 801, execution_mode }) });
            assert.equal(r.statusCode, 409);
            assert.equal(r.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');
          }
          // Implicit folder with metadata pause -> 409 FOLDER_CRAWLING_PAUSED
          linkedFoldersResponse = [{ id: 32, serp_crawl_enabled: true, metadata: { pause_crawlers: true } }];
          const rMeta = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h1, payload: JSON.stringify({ keyword_id: 801, execution_mode: 'fleet' }) });
          assert.equal(rMeta.statusCode, 409);
          assert.equal(rMeta.json().error, 'FOLDER_CRAWLING_PAUSED');
          assert.equal(outbound, 0);

          // force: true bypasses -> 202
          const rForce = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h1, payload: JSON.stringify({ keyword_id: 801, execution_mode: 'fleet', force: true }) });
          assert.equal(rForce.statusCode, 202);
          assert.equal(outbound, 1);

          // POST /api/keywords/expansions/route rejects foreign tracked_keyword_id (404) and invalid (400)
          const rExp404 = await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: h1, payload: JSON.stringify({ expansion_ids: [1], tracked_keyword_id: 999 }) });
          assert.equal(rExp404.statusCode, 404);
          const rExp400 = await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: h1, payload: JSON.stringify({ expansion_ids: [1], tracked_keyword_id: 'bad' }) });
          assert.equal(rExp400.statusCode, 400);

          // GET /api/keywords/trends sanitizes cached kw.popular_pins
          const rTrends = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=autumn', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
          assert.equal(rTrends.statusCode, 200);
          const pop = rTrends.json().popular_pins?.[0];
          assert.ok(pop);
          assert.equal(pop.title, 'Pop & Trend');
          assert.equal(pop.image_url, '');
          assert.equal(pop.destination_url, '');
          assert.equal(pop.board_url, '/chef/ok-board/');
          assert.equal(pop.url, '');
          assert.equal(pop.link, '');
        }
      );
    } finally {
      await app.close();
    }
  });

  it('P2-3/P2-4/P2-5/P3-3: enforces canonical protocol-relative & control-char URL sanitization across all 8 keyword/folder serializers', async () => {
    // 1. Canonical sanitizeKeywordWireUrl rules
    assert.equal(sanitizeKeywordWireUrl('//i.pinimg.com/736x/a.jpg'), 'https://i.pinimg.com/736x/a.jpg');
    assert.equal(sanitizeKeywordWireUrl('//www.pinterest.co.uk/chef/board/', { allowRelative: true }), 'https://www.pinterest.co.uk/chef/board/');
    assert.equal(sanitizeKeywordWireUrl('//evil.example.com/xss.jpg'), '');
    assert.equal(sanitizeKeywordWireUrl('//pinterest.co.evil.io/x'), '');
    assert.equal(sanitizeKeywordWireUrl('/\\evil.example.com/x', { allowRelative: true }), '');
    assert.equal(sanitizeKeywordWireUrl('java&#x09;script:alert(1)'), '');
    assert.equal(sanitizeKeywordWireUrl('https://example.com/"onclick=alert(1)'), '');
    assert.equal(sanitizeKeywordWireUrl('/ideas/matcha/123/', { allowRelative: true }), '/ideas/matcha/123/');

    const xssCtrl = 'java&#x09;script:alert(1)';
    const evilProto = '//evil.example.com/xss.png';
    const goodCdn = '//i.pinimg.com/736x/good.jpg';

    // 2. serp-dossier-service + displaced-and-tombstones: strips control-char URLs and unsafe visual_annotations object url/link
    const serpXssSql = createMockSql((q) => {
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_serp_positions ksp/i.test(q)) {
        return [{
          pin_id: '900000000101', title: 'A &amp; B', destination_url: evilProto, image_url: goodCdn,
          visual_annotations: [{ name: 'Tag &amp; 1', url: xssCtrl, link: '/ideas/ok/1/' }],
          annotations: [{ name: 'Disp &amp; 1', url: evilProto, link: '/ideas/ok/2/' }],
          metadata: { pinner: { username: 'u', image_small_url: xssCtrl } }
        }];
      }
      return [];
    });
    const pinsOut = await getKeywordPins(serpXssSql, 77, { workspaceId: 1 });
    assert.equal(pinsOut[0].image_url, 'https://i.pinimg.com/736x/good.jpg');
    assert.equal(pinsOut[0].destination_url, '');
    assert.equal(pinsOut[0].visual_annotations[0].url, undefined);
    assert.equal(pinsOut[0].visual_annotations[0].link, '/ideas/ok/1/');
    assert.equal(pinsOut[0].metadata.pinner.image_small_url, undefined);

    const dispOut = await getKeywordDisplacedPins(serpXssSql, 77, { workspaceId: 1 });
    assert.equal(dispOut.pins[0].image_url, 'https://i.pinimg.com/736x/good.jpg');
    assert.equal(dispOut.pins[0].annotations[0].url, undefined);
    assert.equal(dispOut.pins[0].annotations[0].link, '/ideas/ok/2/');

    // 3. folders-crossover-pins (via buildFolderCrossoverMatrix): sanitizes image_url, destination_url & visual_annotations[]
    const crossoverOut = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 10, name: 'Test', workspace_id: 1, created_at: new Date().toISOString() },
      folderKeywords: [{ id: 1, keyword: 'matcha' }],
      totalKeywords: 1,
      pinRows: [{
        pin_id: '900000000102', title: 'Pin &amp; Co', image_url: evilProto, destination_url: xssCtrl,
        domain: 'example.com', save_count: 200, daily_save_velocity: 10,
        rankings: [{ keyword_id: 1, keyword: 'matcha', rank_position: 1, is_displaced: false }],
        visual_annotations: [{ name: 'Matcha', url: xssCtrl, link: '/ideas/matcha/1/' }]
      }],
      displacedRows: [],
      capsuleRows: [],
      repinWindowRows: []
    });
    assert.equal(crossoverOut.all_pins[0].image_url, '');
    assert.equal(crossoverOut.all_pins[0].destination_url, '');
    assert.equal(crossoverOut.all_pins[0].visual_annotations[0].url, undefined);
    assert.equal(crossoverOut.all_pins[0].visual_annotations[0].link, '/ideas/matcha/1/');

    // 4. folders-read (getFolder) & folders-pruning (pruneFolderPins dry-run)
    const folderReadSql = createMockSql((q) => {
      if (/FROM keyword_folders f/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
      if (/top_pin_image/i.test(q)) {
        return [{ folder_item_id: 1, folder_id: 10, keyword_id: 5, keyword: 'tea &amp; cake', top_pin_title: 'Top &amp; Tea', top_pin_image: evilProto }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) {
        return [{ keyword_id: 5, pin_id: '900000000103', title: 'Prune &amp; Pin', image_url: xssCtrl, save_count: 0, repin_count: 0, daily_save_velocity: 0 }];
      }
      return [];
    });
    const folderDetail = await getFolder(folderReadSql, 10, { workspaceId: 1 });
    assert.equal(folderDetail.items[0].keyword, 'tea & cake');
    assert.equal(folderDetail.items[0].top_pin_title, 'Top & Tea');
    assert.equal(folderDetail.items[0].top_pin_image, '');

    const pruneDry = await pruneFolderPins(folderReadSql, 10, { dry_run: true, max_saves: 10 }, { workspaceId: 1 });
    assert.equal(pruneDry.sample_pins[0].title, 'Prune & Pin');
    assert.equal(pruneDry.sample_pins[0].image_url, '');

    // 5. serp-visual-lens (fetchVisualSearchLens): sanitizes DB cache hit AND subsequent L1 cache hit
    const lensSql = createMockSql((q) => {
      if (/FROM pin_visual_search_cache/i.test(q)) {
        return [{
          matches: [{ pin_id: '900000000104', title: 'Lens &amp; Match', image_url: evilProto, destination_url: xssCtrl }],
          updated_at: new Date().toISOString()
        }];
      }
      if (/FROM universal_master_pins/i.test(q)) {
        return [{ pin_id: '900000000199', title: 'Seed &amp; Pin', image_url: xssCtrl, domain: 'example.com', save_count: 50 }];
      }
      return [];
    });
    const lensDbHit = await fetchVisualSearchLens(lensSql, '900000000199', null, null);
    assert.equal(lensDbHit.seed_pin.title, 'Seed & Pin');
    assert.equal(lensDbHit.seed_pin.image_url, null);
    assert.equal(lensDbHit.matches[0].title, 'Lens & Match');
    assert.equal(lensDbHit.matches[0].image_url, '');
    assert.equal(lensDbHit.matches[0].destination_url, '');
    const lensL1Hit = await fetchVisualSearchLens(lensSql, '900000000199', null, null);
    assert.equal(lensL1Hit.seed_pin.image_url, null);
    assert.equal(lensL1Hit.matches[0].image_url, '');

    // 6. expansion-engine (listKeywordExpansions): sanitizes idea_url, image_url & metadata URL keys
    const expReadSql = createMockSql(() => [{
      id: 1, display_label: 'Iced &amp; Matcha', idea_url: evilProto, image_url: goodCdn,
      metadata: { board_url: '/ideas/matcha/1/', url: '/rel/not-allowed', link: xssCtrl, idea_url: '/\\evil', image_url: evilProto, thumbnail_url: goodCdn }
    }, {
      id: 2, display_label: 'Hot Matcha', idea_url: '/ideas/hot-matcha/2/', image_url: xssCtrl, metadata: {}
    }]);
    const expRows = await listKeywordExpansions(expReadSql, { workspaceId: 1 });
    assert.equal(expRows[0].display_label, 'Iced & Matcha');
    assert.equal(expRows[0].idea_url, null);
    assert.equal(expRows[0].image_url, 'https://i.pinimg.com/736x/good.jpg');
    assert.equal(expRows[0].metadata.board_url, '/ideas/matcha/1/');
    assert.equal(expRows[0].metadata.url, undefined);
    assert.equal(expRows[0].metadata.link, undefined);
    assert.equal(expRows[0].metadata.idea_url, undefined);
    assert.equal(expRows[0].metadata.image_url, undefined);
    assert.equal(expRows[0].metadata.thumbnail_url, 'https://i.pinimg.com/736x/good.jpg');
    assert.equal(expRows[1].idea_url, '/ideas/hot-matcha/2/');
    assert.equal(expRows[1].image_url, null);

    // 7. serp-pin-dossier (getPinDeepDossier): rejects //evil.example.com/board/ & preserves https://i.pinimg.com/... and //www.pinterest.com/chef/board/
    const makeProtoDossierSql = (boardUrlVal) => createMockSql((q) => {
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM universal_master_pins/i.test(q)) {
        return [{ pin_id: '900111222444', title: 'Proto Test', image_url: 'https://i.pinimg.com/736x/good.jpg', destination_url: evilProto, creator_username: '', metadata: { board_url: boardUrlVal } }];
      }
      return [];
    });
    const dProtoEvil = await getPinDeepDossier(makeProtoDossierSql(evilProto), '900111222444', 77, { workspaceId: 1, forceRefresh: true });
    assert.equal(dProtoEvil.image_url, 'https://i.pinimg.com/736x/good.jpg');
    assert.equal(dProtoEvil.destination_url, '');
    assert.equal(dProtoEvil.board_url, null);
    const dProtoOk = await getPinDeepDossier(makeProtoDossierSql('//www.pinterest.com/chef/board/'), '900111222444', 77, { workspaceId: 1, forceRefresh: true });
    assert.equal(dProtoOk.board_url, 'https://www.pinterest.com/chef/board/');

    // 8. #82 Regression: listKeywords & getKeywordSERPComparison sanitize keyword.metadata, top_pin_image, top_pin_title & popular_pins
    const kwMetaXssSql = createMockSql((q) => {
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/WITH paged_keywords/i.test(q)) {
        return [{
          id: 91, keyword: 'autumn recipes', top_pin_title: 'Pie &amp; Cider', top_pin_image: evilProto,
          metadata: { image_url: xssCtrl, url: evilProto, thumbnail_url: 'javascript:alert(1)', safe_img: 'ok' }
        }];
      }
      return [];
    });
    const listSan = await listKeywords(kwMetaXssSql, { workspaceId: 1 });
    assert.equal(listSan[0].top_pin_title, 'Pie & Cider');
    assert.equal(listSan[0].top_pin_image, '');
    assert.equal(listSan[0].metadata.image_url, undefined);
    assert.equal(listSan[0].metadata.url, undefined);
    assert.equal(listSan[0].metadata.thumbnail_url, undefined);

    const cmpSan = await getKeywordSERPComparison(kwMetaXssSql, 91, {
      id: 91, keyword: 'autumn recipes', top_pin_title: 'Soup &amp; Bread', top_pin_image: xssCtrl,
      popular_pins: [{ title: 'Pop &amp; Soup', image_url: xssCtrl, link: 'javascript:alert(1)' }],
      metadata: { image_url: xssCtrl, url: evilProto, last_dropped_pins: [{ image_url: evilProto, destination_url: xssCtrl }] }
    }, { workspaceId: 1 });
    const cmpJson = JSON.stringify(cmpSan);
    assert.equal(/javascript:|evil\.example\.com/i.test(cmpJson), false, `SERP comparison must emit 0 dangerous URLs, got: ${cmpJson}`);
    assert.equal(cmpSan.keyword.top_pin_title, 'Soup & Bread');
    assert.equal(cmpSan.keyword.top_pin_image, '');

    // 9. #82 Regression: trends_cache.payload, ideas_pivots.url/id, related-interests link, collage_images & popular_pins (cached + live)
    clearInterestVolumeCaches();
    const cachedTrendsSql = createMockSql((q) => {
      if (/FROM trends_cache/i.test(q)) {
        return [{
          payload: {
            success: true, term: 'xss trend',
            ideas_pivots: [{ label: 'Bad &amp; Pivot', full_name: 'Bad Pivot', url: 'javascript:alert(1)', id: 'javascript:alert(1)' }],
            collage_images: [xssCtrl, evilProto, goodCdn],
            popular_pins: [{ pin_id: '123456789012', title: 'Bad &amp; Pin', image_url: xssCtrl, link: evilProto }]
          },
          expires_at: new Date(Date.now() + 600_000).toISOString()
        }];
      }
      if (/SELECT id, popular_pins FROM tracked_keywords/i.test(q)) {
        return [{ id: 91, popular_pins: [{ pin_id: '123456789012', title: 'Cached &amp; Pin', image_url: xssCtrl, link: 'javascript:alert(1)' }] }];
      }
      return [];
    });
    const trCached = await fetchPinterestTrends('xss trend', 'US', false, { sql: cachedTrendsSql });
    assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(trCached)), false);
    assert.equal(trCached.ideas_pivots[0].url, '');
    assert.equal(trCached.ideas_pivots[0].id, '');
    assert.deepEqual(trCached.collage_images, ['https://i.pinimg.com/736x/good.jpg']);

    const popCached = await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({ 'xss trend': [xssCtrl, goodCdn] }), { status: 200, headers: { 'content-type': 'application/json' } }),
      () => fetchPinterestTrendsPopularPins(cachedTrendsSql, 'xss trend', 'US', false)
    );
    assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(popCached)), false);
    assert.equal(popCached.popular_pins[0].image_url, '');
    assert.deepEqual(popCached.collage_images, ['https://i.pinimg.com/736x/good.jpg']);

    const popLive = await withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('BaseSearchResource')) {
          return new Response(JSON.stringify({
            resource_response: {
              data: {
                results: [
                  { type: 'pin', id: '999000111222', title: 'Bad Img', images: { '736x': { url: xssCtrl } }, link: 'https://example.com' },
                  { type: 'pin', id: '999000111223', title: 'Good Img', images: { '736x': { url: goodCdn } }, link: xssCtrl }
                ]
              }
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ 'live xss': [evilProto, goodCdn] }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      () => fetchPinterestTrendsPopularPins(null, 'live xss', 'US', true)
    );
    assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(popLive)), false);
    assert.equal(popLive.popular_pins.length, 1);
    assert.equal(popLive.popular_pins[0].image_url, 'https://i.pinimg.com/736x/good.jpg');

    clearInterestVolumeCaches();
    const relIntOut = await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({
        resource_response: {
          data: {
            id: '777', key: 'matcha', url_name: 'matcha', internal_search_count: 5000,
            seo_breadcrumbs: [{ name: 'Food' }],
            seo_related_interests: [{ name: 'Tea', key: 'tea', id: '778', url: 'javascript:alert(1)' }],
            ideas_klp_pivots: [
              { pivot_display_text: 'Bad', pivot_full_name: 'Bad Pivot', pivot_url: 'javascript:alert(1)' },
              { pivot_display_text: 'Good', pivot_full_name: 'Iced Matcha', pivot_url: '/ideas/iced-matcha/779/' }
            ]
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      () => fetchKeywordRelatedInterests('matcha', 'both', { force: true })
    );
    assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(relIntOut)), false);
    const goodAdd = relIntOut.additions.find((a) => a.annotation === 'Iced Matcha');
    assert.equal(goodAdd?.link, 'https://www.pinterest.com/ideas/iced-matcha/779/');
  });
});
