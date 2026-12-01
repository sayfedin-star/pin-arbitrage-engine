/**
 * tests/05-keywords-campaigns-crossover.test.mjs
 *
 * Pure behavioral suite for keyword settings/quotas, SERP analytics & null-safe
 * opportunity scoring, shared-keyword & shared-SERP-tombstone 409 guards,
 * campaign folders CRUD, pruning & crossover accounting parity, workspace-scoped
 * cache eviction, cluster seed IDORs + Snowflake validation + ascending UNNEST,
 * campaign tracked pins / graph seeds isolation, typeahead & visual lens caching,
 * batch global saves rate limiting (cf-connecting-ip / socket fallback), and
 * multi-entity autocomplete.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  clampSerpQuota,
  computePagesForQuota,
  resolveEffectiveSerpQuota,
  updateAppSettings,
  updateKeywordSettings,
  resolveKeywordBySlug
} from '../src/modules/keywords/settings.mjs';
import {
  calculateMedian,
  extractPinTitle,
  calculateKeywordIntelligenceSummary
} from '../src/modules/keywords/analytics.mjs';
import {
  computeVacuumOpportunityScore,
  ignoreAndRemoveSerpPin
} from '../src/modules/keywords/displaced-and-tombstones.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { runKeywordFleetConsolidate } from '../scripts/keyword-fleet.mjs';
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
  getPruningCandidates,
  pruneFolderPins
} from '../src/modules/keywords/folders-crud.mjs';
import {
  PINTEREST_FANOUT_CONCURRENCY,
  clearInterestVolumeCaches,
  normalizeTrendCountry
} from '../src/modules/keywords/trends-service.mjs';
import { fetchKeywordTypeahead } from '../src/modules/keywords/typeahead.mjs';
import {
  getOrFetchVisualSearchMatches,
  getCachedVisualSearchMatches
} from '../src/modules/keywords/visual-lens-cache.mjs';
import { handleKeywordsRoutes } from '../src/routes/keywords.mjs';
import { handleFoldersRoutes } from '../src/routes/folders.mjs';
import { handleClusterRoutes } from '../src/routes/cluster.mjs';
import {
  createClusterSeedService,
  bulkCreateClusterSeedsService,
  bulkDeleteClusterSeedsService
} from '../src/modules/cluster/service.mjs';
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
import { buildCanonicalCacheKey } from '../src/http/security-and-response.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

function makeJsonResponse(payload, status = 200) {
  return { status, payload };
}

function makeMethodNotAllowed(allowed = 'GET, OPTIONS') {
  return { status: 405, payload: { error: 'METHOD_NOT_ALLOWED', allowed } };
}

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
      if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
        return Number(vals[vals.length - 1]) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
      }
      return [];
    });
    const syncWs2Res = await handleKeywordsRoutes({
      pathname: '/api/keywords/sync',
      method: 'POST',
      request: { headers: new Headers(), json: async () => ({ slug: 'ws1-soup' }) },
      searchParams: new URLSearchParams(),
      env: {},
      ctx: null,
      sql: noFolderSql,
      workspaceId: 2,
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      clampLimit: (v, d) => Number(v) || d,
      buildCanonicalCacheKey,
      getCachedOrFetch: async (_k, fn) => fn(),
      invalidateEdgeCache: async () => {},
      safeWaitUntil: () => {},
      isValidPinId: () => true,
      tripPinterestCircuitBreaker: () => {},
      redactSecrets: (s) => s
    });
    assert.equal(syncWs2Res.status, 400);

    // B2: apply_to_all excludes shared keywords; updateKeywordSettings & /api/keywords/toggle return 409 KEYWORD_SHARED
    const b2Sql = createMockSql((q) => {
      if (q.includes('FROM app_settings') || q.includes('FROM workspace_settings')) return [];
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

    const toggleSharedRes = await handleKeywordsRoutes({
      pathname: '/api/keywords/toggle',
      method: 'POST',
      request: { headers: new Headers(), json: async () => ({ id: 101, is_active: false }) },
      searchParams: new URLSearchParams(),
      env: {},
      ctx: null,
      sql: b2Sql,
      workspaceId: 1,
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      clampLimit: (v, d) => Number(v) || d,
      buildCanonicalCacheKey,
      getCachedOrFetch: async (_k, fn) => fn(),
      invalidateEdgeCache: async () => {},
      safeWaitUntil: () => {},
      isValidPinId: () => true,
      tripPinterestCircuitBreaker: () => {},
      redactSecrets: (s) => s
    });
    assert.equal(toggleSharedRes.status, 409);
    assert.equal(toggleSharedRes.payload.error, 'KEYWORD_SHARED');

    // SERP tombstone 409 on direct service, DELETE /api/keywords/:id/pins/:pinId, and POST /api/folders/:id/prune-pins
    await assert.rejects(
      () => ignoreAndRemoveSerpPin(b2Sql, { keywordId: 101, pinId: '1098245059167667976', workspaceId: 1 }),
      (err) => err?.status === 409 && err?.code === 'SERP_TOMBSTONE_SHARED'
    );

    const delSerp409 = await handleKeywordsRoutes({
      pathname: '/api/keywords/44/pins/123456789012',
      method: 'DELETE',
      request: { json: async () => ({}) },
      searchParams: new URLSearchParams(),
      env: {},
      ctx: {},
      sql: b2Sql,
      workspaceId: 2,
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      invalidateEdgeCache: async () => {},
      buildCanonicalCacheKey: () => 'k',
      getCachedOrFetch: async (_k, fn) => fn(),
      clampLimit: (v, d) => Number(v) || d,
      isValidPinId: (id) => /^\d{10,30}$/.test(String(id || '')),
      safeWaitUntil: () => {},
      redactSecrets: (s) => s
    });
    assert.equal(delSerp409.status, 409);
    assert.equal(delSerp409.payload.error, 'SERP_TOMBSTONE_SHARED');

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
      if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Shared Folder', workspace_id: 2, metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) return [{ keyword_id: 10, pin_id: '900100200300' }];
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      return [];
    });
    const folderPruneConflict = await handleFoldersRoutes({
      pathname: '/api/folders/7/prune-pins',
      method: 'POST',
      request: { json: async () => ({ dry_run: false, max_saves: 0 }) },
      searchParams: new URLSearchParams(),
      env: {},
      ctx: null,
      sql: sharedFolderPruneSql,
      workspaceId: 2,
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      invalidateEdgeCache: async () => {}
    });
    assert.equal(folderPruneConflict.status, 409);
    assert.equal(folderPruneConflict.payload.error, 'SERP_TOMBSTONE_SHARED');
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
      if (q.includes('SELECT id, name, description FROM keyword_folders')) {
        return [{ id: 14, name: 'WS2 Cluster', description: 'Workspace 2 folder' }];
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

  it('enforces B4/B5 cluster seed IDORs, fail-closed bulk delete, Snowflake validation, UMP stub ordering, and ascending-sorted UNNEST', async () => {
    const b4Sql = createMockSql((q, vals) => {
      if (q.includes('FROM campaign_pin_graph_seeds') && q.includes('BOOL_OR(workspace_id =')) {
        const wid = Number(vals[0]);
        return wid === 1
          ? [{ owned: true, other_workspace_count: 0 }]
          : [{ owned: false, other_workspace_count: 1 }];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        const [fid, wid] = vals;
        return Number(fid) === 13 && Number(wid) === 1 ? [{ id: 13, workspace_id: 1, name: 'WS1 Folder' }] : [];
      }
      if (q.includes('INSERT INTO cluster_seeds')) {
        return [{ pin_id: '555000000001', label: 'WS1 Seed', is_competitor: true, last_crawled_at: null }];
      }
      return [];
    });
    const makeClusterCtx = (pathname, body, workspaceId) => ({
      pathname,
      method: 'POST',
      request: { headers: new Headers(), json: async () => body },
      searchParams: new URLSearchParams(),
      env: {},
      ctx: null,
      sql: b4Sql,
      workspaceId,
      jsonResponse: makeJsonResponse,
      methodNotAllowedResponse: makeMethodNotAllowed,
      clampLimit: (v, d) => Number(v) || d,
      buildCanonicalCacheKey,
      getCachedOrFetch: async (_k, fn) => fn(),
      invalidateEdgeCache: async () => {},
      safeWaitUntil: () => {},
      isValidPinId: (id) => /^\d{6,30}$/.test(String(id || ''))
    });

    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/candidates/delete', { candidate_pin_ids: ['1234567890'] }, 2))).status, 400);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/candidates/delete', { seed_pin_id: '555000000001', candidate_pin_ids: ['1234567890'] }, 2))).status, 404);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/candidates/delete', { seed_pin_id: '555000000001', candidate_pin_ids: ['1234567890'] }, 1))).status, 200);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds/import-raw-json', { seed_pin_id: '555000000001', raw_json: {} }, 2))).status, 404);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/workflow/trigger', {}, 1))).status, 400);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/workflow/trigger', { seed_pin_id: '555000000001' }, 2))).status, 404);

    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '555000000001', label: 'A' }, 1))).status, 400);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '123', folder_id: 13 }, 1))).status, 400);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '555000000001', label: 'A', folder_id: 13 }, 2))).status, 404);
    const createdSeedRes = await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '555000000001', label: 'WS1 Seed', folder_id: 13 }, 1));
    assert.equal(createdSeedRes.status, 201);
    assert.ok(b4Sql.calls.some((c) => c.sql.includes('INSERT INTO cluster_seeds') && c.sql.includes('WHERE NOT EXISTS') && c.sql.includes('cpgs.workspace_id <>')));
    assert.ok(b4Sql.calls.some((c) => c.sql.includes('INSERT INTO campaign_pin_graph_seeds') && c.values.includes(13) && c.values.includes(1)));
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds/bulk', { pin_ids: ['555000000001'] }, 1))).status, 400);
    assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds/bulk', { pin_ids: ['123', 'abc'], folder_id: 13 }, 1))).status, 400);

    // B5: bulkDeleteClusterSeedsService fails closed on DB error before DELETE FROM cluster_seeds
    const b5ErrSql = createMockSql((q) => {
      if (q.includes('SELECT DISTINCT seed_pin_id') && q.includes('WHERE workspace_id =')) {
        return [{ seed_pin_id: '555000000001' }];
      }
      if (q.includes('SELECT DISTINCT seed_pin_id') && !q.includes('WHERE workspace_id =')) {
        throw new Error('SIMULATED_PG_CONNECTION_DROP');
      }
      return [];
    });
    await assert.rejects(
      () => bulkDeleteClusterSeedsService(b5ErrSql, { pinIds: ['555000000001'], purgeDatabase: true, workspaceId: 1 }),
      /SIMULATED_PG_CONNECTION_DROP/
    );
    assert.equal(b5ErrSql.calls.some((c) => c.sql.includes('DELETE FROM cluster_seeds')), false);

    // UMP stub inserted before campaign_pin_graph_seeds + ascending deduplicated UNNEST pin_ids
    const seedOps = [];
    const seedSql = createMockSql((q, vals) => {
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1 }];
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        seedOps.push({ table: 'universal_master_pins', vals });
        return [{ pin_id: vals[0] }];
      }
      if (/INSERT INTO campaign_pin_graph_seeds/i.test(q)) {
        seedOps.push({ table: 'campaign_pin_graph_seeds', vals });
        return [{ id: 1, folder_id: 7, seed_pin_id: '987654321012', crawl_depth: 1 }];
      }
      return [];
    });
    await createClusterSeedService(seedSql, {
      pinId: '987654321012',
      label: 'Seed A',
      isCompetitor: false,
      folderId: 7,
      workspaceId: 1
    });
    assert.equal(seedOps[0].table, 'universal_master_pins');
    assert.equal(seedOps[1].table, 'campaign_pin_graph_seeds');

    seedOps.length = 0;
    await bulkCreateClusterSeedsService(
      seedSql,
      [
        { pin_id: '999999999999', label: 'Z', is_competitor: false },
        { pin_id: '111111111111', label: 'A', is_competitor: false },
        { pin_id: '555555555555', label: 'M', is_competitor: false },
        { pin_id: '111111111111', label: 'A-dup', is_competitor: false }
      ],
      { folderId: 7, workspaceId: 1 }
    );
    assert.equal(seedOps[0].table, 'universal_master_pins');
    assert.equal(seedOps[1].table, 'campaign_pin_graph_seeds');
    assert.deepEqual(seedOps[0].vals[0], ['111111111111', '555555555555', '999999999999']);
    assert.deepEqual(seedOps[1].vals[2], ['111111111111', '555555555555', '999999999999']);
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

  it('rejects forged API keys and buckets batch-global-saves rate limits on cf-connecting-ip / socket.remoteAddress ignoring spoofed X-Forwarded-For', () => {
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

    const now = 1_700_000_000_000;
    for (let i = 0; i < 3; i++) {
      const res = enforceBatchGlobalSavesRateLimit(
        {
          ip: `10.0.0.${i}`,
          socket: { remoteAddress: '127.0.0.1' },
          headers: new Headers({
            'cf-connecting-ip': '203.0.113.5',
            'x-forwarded-for': `198.51.100.${i}, 192.0.2.${i}`
          })
        },
        now + i,
        3,
        50
      );
      assert.equal(res.limited, false);
    }
    const spoofedXff = enforceBatchGlobalSavesRateLimit(
      {
        ip: '10.0.0.99',
        socket: { remoteAddress: '127.0.0.1' },
        headers: new Headers({
          'cf-connecting-ip': '203.0.113.5',
          'x-forwarded-for': '198.51.100.99'
        })
      },
      now + 10,
      3,
      50
    );
    assert.equal(spoofedXff.limited, true, 'Same cf-connecting-ip with spoofed X-Forwarded-For must share one bucket');

    // Socket remoteAddress fallback ignores spoofed X-Forwarded-For and Fastify request.ip
    for (let i = 0; i < 3; i++) {
      enforceBatchGlobalSavesRateLimit(
        {
          ip: `198.51.100.${i}`,
          socket: { remoteAddress: '192.0.2.42' },
          headers: new Headers({ 'x-forwarded-for': `198.51.100.${i}` })
        },
        now + 20 + i,
        3,
        50
      );
    }
    const socketBlocked = enforceBatchGlobalSavesRateLimit(
      {
        ip: '198.51.100.250',
        socket: { remoteAddress: '192.0.2.42' },
        headers: new Headers({ 'x-forwarded-for': '198.51.100.250' })
      },
      now + 30,
      3,
      50
    );
    assert.equal(socketBlocked.limited, true, 'Socket remoteAddress fallback must ignore spoofed X-Forwarded-For');
    assert.ok(_getBatchGlobalSavesRateStoreStats().size >= 2);
    _resetBatchGlobalSavesRateLimit();
  });
});
