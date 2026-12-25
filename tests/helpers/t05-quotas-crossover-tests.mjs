/**
 * tests/helpers/t05-quotas-crossover-tests.mjs
 *
 * Suite 05: Shared t05 test helpers, keyword quotas/analytics, typeahead/visual-lens cache,
 * Folder 13 crossover parity, campaign tracking isolation, SERP tombstone guards & cluster seeds.
 */

import assert from 'node:assert/strict';
import { clampSerpQuota, resolveEffectiveSerpQuota } from '../../src/modules/keywords/settings.mjs';
import { extractPinTitle, calculateKeywordIntelligenceSummary } from '../../src/modules/keywords/analytics.mjs';
import { calculateFolderCrossover } from '../../src/modules/keywords/folders-crossover.mjs';
import { buildFolderCrossoverMatrix } from '../../src/modules/keywords/folders-crossover-builders.mjs';
import { invalidateFolderCache } from '../../src/lib/cache-registry.mjs';
import { normalizeFolderMetadata, cleanExternalDomain, isLinklessVacuumDomain, extractAuthenticRowGains } from '../../src/modules/keywords/folders-crossover-helpers.mjs';
import { pruneFolderPins } from '../../src/modules/keywords/folders-crud.mjs';
import { clearInterestVolumeCachesForTest } from '../../src/modules/keywords/trends-interest.mjs';
import { normalizeTrendCountry } from '../../src/modules/keywords/trends-service.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import { fetchLiveRelatedPinsPageOnePreview } from '../../src/modules/related-pins/live-preview.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { runKeywordFleetConsolidate } from '../../scripts/keyword-fleet.mjs';
import { bulkCreateClusterSeedsService } from '../../src/modules/related-pins/seed-writer.mjs';
import { getCampaignTrackedPinsSummary, addCampaignTrackedPins } from '../../src/modules/workspaces/campaign-tracking-service.mjs';
import { addCampaignPinGraphSeeds } from '../../src/modules/workspaces/pin-graph-seeds-service.mjs';
import {
  normalizeAutocompleteQuery,
  searchMultiEntityAutocomplete
} from '../../src/modules/search/autocomplete-service.mjs';
import {
  _resetBatchGlobalSavesRateLimitForTest,
  _getBatchGlobalSavesRateStoreStatsForTest,
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit
} from '../../src/routes/urls-global-saves-guards.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export const TWO_WS = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
export const GH_ENV = { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' };
export const wsHeaders = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
export const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export async function withApp(opts, fn) {
  const app = await createPooledTestApp(opts);
  try { return await fn(app); } finally { await app.close(); }
}

export function runKeywordQuotasAndAnalyticsTests() {
  assert.deepEqual([clampSerpQuota(5000), clampSerpQuota(3), resolveEffectiveSerpQuota({ keywordTargetPins: 100, appSettings: { serp_pin_quota: 50 } })], [50, 5, 50]);
  assert.equal(extractPinTitle({ title: 'Crispy Air Fryer Potatoes' }), 'Crispy Air Fryer Potatoes');

  // NULL save_count must NEVER coerce to 0 and falsely pass low-saves opportunity criteria
  const nullSummary = calculateKeywordIntelligenceSummary([
    { pin_id: '1', rank_position: 1, save_count: null, repin_count: 200, daily_save_velocity: 10, domain: 'blog-a.com' },
    { pin_id: '2', rank_position: 2, save_count: null, repin_count: 100, daily_save_velocity: 5, domain: 'blog-b.com' },
    { pin_id: '3', rank_position: 3, save_count: 500, repin_count: 100, daily_save_velocity: 5, domain: 'blog-c.com' }
  ]);
  assert.deepEqual([nullSummary.unique_domains_count, nullSummary.opportunity.score, nullSummary.opportunity.opportunity_score], [3, 0, 0]);

  // Trend country allowlist prevents query parameter injection
  assert.deepEqual([normalizeTrendCountry('us'), normalizeTrendCountry('US&days=99999'), normalizeTrendCountry('../etc')], ['US', null, null]);

  clearInterestVolumeCachesForTest();
}

export async function runTypeaheadAndVisualLensCacheTests() {
  let typeaheadFetches = 0;
  const fakeFetch = async (url) => {
    typeaheadFetches += 1;
    const requestedCount = decodeURIComponent(String(url)).includes('"count":6') ? 6 : 10;
    const allItems = Array.from({ length: 10 }, (_, i) => ({ query: `pasta dish ${i + 1}`, type: 'query' }));
    return new Response(JSON.stringify({ resource_response: { data: { items: allItems.slice(0, requestedCount) } } }), { status: 200 });
  };
  const r6 = await fetchKeywordTypeahead('wave6typeaheadtest', { count: 6, fetchImpl: fakeFetch });
  const r10 = await fetchKeywordTypeahead('wave6typeaheadtest', { count: 10, fetchImpl: fakeFetch });
  assert.deepEqual([r6.suggestions.length, r10.suggestions.length, typeaheadFetches], [6, 10, 2]);
  r6.suggestions.push({ query: 'mutated' });
  assert.equal((await fetchKeywordTypeahead('wave6typeaheadtest', { count: 6, fetchImpl: fakeFetch })).suggestions.length, 6, 'Typeahead cache must return cloned results');

  const previewSql = createMockSql(() => []);
  const preview = await fetchLiveRelatedPinsPageOnePreview('888000111222', {
    sql: previewSql,
    workspaceId: 1,
    cookie: '',
    engineMode: 'personalized',
    fetchImpl: async () => new Response(JSON.stringify({
      resource_response: { data: [{ id: '111000222333', title: 'Preview Pin', images: { '736x': { url: 'https://i.pinimg.com/736x/a/b/c/111.jpg' } } }] }
    }), { status: 200 })
  });
  assert.deepEqual([preview.ok, preview.matches.length, previewSql.calls.length], [true, 1, 0]);
}

export async function runFolderCrossoverAccountingParityTests() {
  assert.deepEqual([
    normalizeFolderMetadata('{"status":"active","pause_crawlers":false}').status,
    cleanExternalDomain('https://www.amazon.com/dp/B0123'),
    cleanExternalDomain('https://www.pinterest.com/pin/123'),
    isLinklessVacuumDomain('uploaded by user'),
    isLinklessVacuumDomain('etsy.com')
  ], ['active', 'amazon.com', '', true, false]);

  const safeNum = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  const gains = extractAuthenticRowGains({ delta_saves_24h: 35, gains_3d: 95, gains_5d: 140, gains_7d: 210, gains_10d: 260, gains_15d: 320 }, safeNum);
  assert.deepEqual([gains.gains_24h, gains.gains_3d, gains.gains_7d], [35, 95, 210]);
  assert.deepEqual(['gains_5d' in gains, 'gains_10d' in gains, 'gains_15d' in gains], [false, false, false]);

  const emptySql = createMockSql(() => []);
  const pinRows = [
    ...Array.from({ length: 20 }, (_, idx) => ({
      pin_id: String(700000000001 + idx), title: `Active Pin ${idx + 1}`, domain: 'blog-a.com',
      save_count: 101 + idx, repin_count: 41 + idx, delta_saves_24h: 5, daily_save_velocity: 5,
      is_tracked_pin: false, rankings: [{ keyword_id: 1, keyword: 'cranberry sauce', rank_position: idx + 1, is_displaced: false }]
    })),
    ...Array.from({ length: 23 }, (_, idx) => ({
      pin_id: String(710000000001 + idx), title: `Tracked Newborn Pin ${idx + 1}`, domain: 'uploaded by user',
      save_count: 501 + idx, repin_count: 251 + idx, delta_saves_24h: 45, daily_save_velocity: 45,
      is_tracked_pin: true, is_newborn_tracked: true, rankings: []
    }))
  ];
  const matrix = await buildFolderCrossoverMatrix({
    sql: emptySql, folder: { id: 13, workspace_id: 1, name: 'cranberry sauce', created_at: '2026-11-26T00:00:00Z' },
    folderKeywords: [{ keyword_id: 1, keyword: 'cranberry sauce' }], totalKeywords: 1, pinRows,
    displacedRows: [], capsuleRows: [], repinWindowRows: [], workspaceId: 1,
    sqlSummary: { total_unique_pins: 43, unique_creative_pins_count: 43, active_pins_count: 20, vault_pins_count: 0, newborn_pins_count: 23, related_pins_count: 0, tracked_pins_count: 23 },
    pulseAnalyticsPromise: Promise.resolve({ trendsLoaded: 0, trendsResults: [] })
  });
  const s = matrix.summary;
  assert.deepEqual([matrix._crossover_schema_v, matrix.tag_pairs, matrix.tag_triplets, matrix.domain_monopoly], [10, undefined, undefined, undefined]);
  assert.deepEqual([s.active_pins_count, s.vault_pins_count, s.newborn_pins_count, s.scope_counts.active_only, s.scope_counts.newborn_only, s.competitor_audience_gains['3d']], [20, 0, 23, 20, 23, null]);
  assert.equal('tracked_only_pins_count' in s || 'tracked_only' in s.scope_counts, false);
  assert.ok(s.multi_window_gains['3d']);
  assert.equal(s.active_pins_count + s.vault_pins_count + s.newborn_pins_count, s.total_unique_pins);
  await assert.rejects(() => calculateFolderCrossover(emptySql, 13, {}), (err) => err?.status === 400);

  let ws1Fetches = 0; let ws2Fetches = 0;
  const cacheSql = createMockSql((q, vals) => {
    if (q.includes('FROM keyword_folders')) {
      const wid = Number(vals[1]);
      if (wid === 1) ws1Fetches += 1;
      if (wid === 2) ws2Fetches += 1;
      return [{ id: 8813, workspace_id: wid, name: `WS${wid} Folder`, created_at: '2026-11-26T00:00:00Z' }];
    }
    return [];
  });
  invalidateFolderCache(8813, 1); invalidateFolderCache(8813, 2);
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 1 });
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 2 });
  assert.deepEqual([ws1Fetches, ws2Fetches], [1, 1]);
  invalidateFolderCache(null, 2);
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 1 });
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 2 });
  assert.deepEqual([ws1Fetches, ws2Fetches], [1, 2]);
  invalidateFolderCache(8813, 1); invalidateFolderCache(8813, 2);

  const pruneSql = createMockSql((q) => {
    if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'F10', metadata: {} }];
    return [{ keyword_id: 101, kw_ids: [101], pin_id: '999888777666555', daily_save_velocity: 0, is_displaced: true }];
  });
  const dryRes = await pruneFolderPins(pruneSql, 10, {
    dry_run: true, scope: 'displaced', min_days_tracked: 3, max_daily_save_velocity: 0, min_pin_age_days: 30
  }, { workspaceId: 1 });
  assert.deepEqual([dryRes.pins_affected, dryRes.daily_pidgets_calls_saved], [1, 1]);
}

export async function runCampaignTrackingWorkspaceIsolationTests() {
  const sql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 10, workspace_id: 2, name: 'WS2 Folder' }];
    if (q.includes('INSERT INTO campaign_tracked_pins')) return [{ pin_id: '123456789012345' }];
    if (q.includes('FROM campaign_tracked_pins ctp')) return [{ pin_id: '123456789012345', folder_id: 10, workspace_id: 2, source_type: 'newborn' }];
    if (q.includes('INSERT INTO campaign_pin_graph_seeds')) return [{ seed_pin_id: '123456789012345', source_type: 'manual', status: 'queued' }];
    return [];
  });
  assert.equal((await addCampaignTrackedPins(sql, { folderId: 10, workspaceId: 2, pinIds: ['123456789012345'], sourceType: 'newborn' })).added, 1);
  assert.equal((await getCampaignTrackedPinsSummary(sql, { folderId: 10, workspaceId: 2 })).items.length, 1);
  assert.equal((await addCampaignPinGraphSeeds(sql, { folderId: 10, workspaceId: 2, pinIds: ['123456789012345'] })).added, 1);
  const seedInsert = sql.calls.find((c) => c.sql.includes('INSERT INTO campaign_pin_graph_seeds'));
  assert.ok(seedInsert && seedInsert.values.includes(10) && seedInsert.values.includes(2), 'Must bind folderId=10 and workspaceId=2');
}

export async function runSerpIgnoredTombstoneGuardTests() {
  const kid = 4242;
  const waitPromises = [];
  const serpSql = createMockSql((q) => {
    if (/INSERT INTO workspace_keywords/i.test(q) && /RETURNING keyword_id/i.test(q)) return [{ id: kid }];
    if (/FROM tracked_keywords/i.test(q) && /WHERE tk\.id =/i.test(q)) {
      return [{ id: kid, keyword: 'autumn soup recipes', target_pin_count: 10, is_active: true, metadata: {}, top_pin_id: null, top_pin_title: null, top_pin_image: null, avg_daily_velocity: 0, last_crawled_at: null }];
    }
    return [];
  });
  const mockSearchResults = Array.from({ length: 10 }, (_, idx) => ({
    id: String(810000000001 + idx), type: 'pin', title: `Autumn Soup Pin ${idx + 1}`, description: 'Hearty seasonal soup recipe',
    link: `https://soupblog${idx + 1}.example.com/recipe-${idx + 1}`, domain: `soupblog${idx + 1}.example.com`,
    aggregated_pin_data: { aggregated_stats: { saves: 250 + idx * 10, done: 5 } }, repin_count: 50 + idx,
    images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${idx + 1}.jpg`, width: 1000, height: 1500 } }, pinner: { username: `chef_${idx + 1}` }
  }));

  const crawlResult = await withMockedGlobalFetch(
    async () => jsonRes({ resource_response: { bookmark: '-end-', data: { results: mockSearchResults, rankedGuides: [] } } }),
    () => crawlKeywordSERP(serpSql, kid, {
      workspaceId: 2, max_serp_pins: 10, crawl_pages: 1, skip_top_enrich: true, disableGlobalCookieFallback: true,
      cookie: '_pinterest_sess=test_ws2_session_cookie_value', enable_serp_harvest: true,
      ctx: { waitUntil: (p) => waitPromises.push(p) }
    })
  );
  await Promise.allSettled(waitPromises);
  assert.deepEqual([crawlResult.success, crawlResult.crawled_pins], [true, 10]);

  const prefetchCall = serpSql.calls.find((c) => c.sql.includes('FROM keyword_ignored_pins') && c.sql.includes('workspace_id ='));
  assert.ok(prefetchCall && prefetchCall.values.includes(2) && prefetchCall.values.includes(kid));
  const insertSerpCall = serpSql.calls.find((c) => c.sql.includes('INSERT INTO keyword_serp_positions'));
  assert.ok(insertSerpCall && insertSerpCall.sql.includes('keyword_ignored_pins') && insertSerpCall.values.includes(2));
  const displaceSerpCall = serpSql.calls.find((c) => c.sql.includes('UPDATE keyword_serp_positions SET') && c.sql.includes('is_displaced = TRUE'));
  if (displaceSerpCall) assert.ok(displaceSerpCall.values.includes(2));

  const fleetSql = createMockSql((q) => {
    if (q.includes('SELECT id, name, description') && q.includes('FROM keyword_folders')) return [{ id: 14, name: 'WS2 Cluster', description: 'Workspace 2 folder', workspace_id: 2 }];
    if (q.includes('SELECT kfi.keyword_id, ump.daily_save_velocity')) return [{ keyword_id: 501, daily_save_velocity: 22 }];
    if (q.includes('COUNT(DISTINCT ksp.pin_id)::int as pin_count')) return [{ id: 501, keyword: 'autumn soup', category: 'Food', avg_daily_velocity: 22, last_crawled_at: '2026-11-30T00:00:00Z', pin_count: 10 }];
    if (q.includes('AS total_unique_pins')) return [{ total_unique_pins: 10, active_pins: 8, displaced_vault: 1, tracked_only_pins: 1, dead_pins: 0, total_catalog_saves: 1500 }];
    if (q.includes('WITH folder_active_pool')) return [{ pin_id: '810000000001', title: 'Soup Pin', image_url: null, daily_save_velocity: 22, save_count: 500, domain: 'soupblog.example.com' }];
    return [];
  });
  const consolidateOut = await runKeywordFleetConsolidate({ sql: fleetSql, env: { MODE: 'folder_pin_partition', FOLDER_ID: '14' } });
  assert.deepEqual([consolidateOut.mode, consolidateOut.skipped], ['folder_pin_partition', false]);
  const kipFleetCalls = fleetSql.calls.filter((c) => c.sql.includes('keyword_ignored_pins'));
  assert.equal(kipFleetCalls.length, 8, 'Folder consolidation must execute all 8 keyword_ignored_pins-guarded queries (5 core + Page-1 Newborn catch + Hub warmup + resume probe)');
  const coreKipCalls = kipFleetCalls.filter((c) => c.sql.includes('kip.workspace_id = kfi.workspace_id'));
  assert.ok(coreKipCalls.length >= 5, 'Core consolidation + auto-link queries must enforce kip.workspace_id = kfi.workspace_id');
  for (const call of kipFleetCalls) {
    assert.match(call.sql, /kip\.workspace_id\s*=\s*(?:kfi\.workspace_id|ksp\.workspace_id|\$\d+)/i);
    assert.match(call.sql, /kip\.keyword_id\s*=\s*ksp\.keyword_id\s+AND\s+kip\.pin_id\s*=\s*ksp\.pin_id/i);
  }
}

export async function runClusterSeedWorkspaceIsolationTests() {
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
    if (/INSERT INTO universal_master_pins/i.test(q)) { seedOps.push({ table: 'universal_master_pins', sql: q, vals }); return []; }
    if (/INSERT INTO campaign_pin_graph_seeds/i.test(q)) { seedOps.push({ table: 'campaign_pin_graph_seeds', sql: q, vals }); return []; }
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
  assert.deepEqual([created.length, seedOps[0].table, seedOps[1].table, seedOps[2].table], [3, 'cluster_seeds', 'universal_master_pins', 'campaign_pin_graph_seeds']);
  assert.ok(seedOps[0].sql.includes('WHERE NOT EXISTS') && seedOps[0].sql.includes('cpgs.workspace_id <>'));
  assert.ok(seedOps[1].sql.includes('first_discovered_pillar') && seedOps[1].sql.includes('first_discovered_at') && seedOps[1].sql.includes('last_scraped_at'));
  assert.deepEqual(seedOps[1].vals[0], ['111111111111', '555555555555', '999999999999']);
  assert.deepEqual(seedOps[2].vals[2], ['111111111111', '555555555555', '999999999999']);
  assert.deepEqual([seedOps[2].vals[0], seedOps[2].vals[1]], [7, 1]);

  // 2. When a seed already belongs to another workspace, falls back to SELECT existing rows
  const sharedSeedSql = createMockSql((q) => {
    if (/INSERT INTO cluster_seeds/i.test(q)) return [];
    if (/SELECT pin_id, label, is_competitor, last_crawled_at/i.test(q) && /FROM cluster_seeds/i.test(q)) {
      return [{ pin_id: '555000000001', label: 'WS1 Existing Seed', is_competitor: true, last_crawled_at: null }];
    }
    return [];
  });
  const sharedOut = await bulkCreateClusterSeedsService(sharedSeedSql, [{ pin_id: '555000000001', label: 'WS2 Attempted Overwrite', is_competitor: false }], { folderId: 13, workspaceId: 2 });
  assert.deepEqual([sharedOut.length, sharedOut[0].label], [1, 'WS1 Existing Seed']);
  assert.ok(sharedSeedSql.calls.some((c) => c.sql.includes('INSERT INTO campaign_pin_graph_seeds') && c.values.includes(13) && c.values.includes(2)));
}

export async function runMultiEntityAutocompleteTests() {
  assert.equal(normalizeAutocompleteQuery('  Chicken Dinner  ').lower, 'chicken dinner');
  assert.ok(normalizeAutocompleteQuery('x'.repeat(200)).raw.length >= 64);

  const sql = createMockSql((q) => {
    if (q.includes('FROM tracked_keywords tk')) {
      return [{ id: 9, keyword: 'chicken dinner', search_volume: 1000, folder_id: 5 }];
    }
    if (q.includes('FROM competitor_profiles')) {
      return [{ id: 3, username: '@chef_test', display_name: 'Chef Test', monthly_reach: 1000, follower_count: 100 }];
    }
    return q.includes('FROM keyword_folders kf')
      ? [{ id: 5, name: 'Chicken Dinner', color: '#E11D48', icon: 'folder', keyword_count: 3 }]
      : [];
  });
  const out = await searchMultiEntityAutocomplete(sql, { query: 'chicken', types: 'keywords,folders,creators', workspaceId: 1 });
  assert.match(out.entities.keywords[0]?.url || '', /\/keywords\/chicken-dinner/);
  assert.match(out.entities.creators[0]?.url || '', /chef_test/);
  assert.deepEqual([out.entities.folders.length, out.entities.folders[0].type, out.counts.folders, out.results], [1, 'folder', 1, undefined]);
}

export function runBatchGlobalSavesRateLimitTests() {
  assert.ok(_getBatchGlobalSavesRateStoreStatsForTest().maxKeys >= 20);
  _resetBatchGlobalSavesRateLimitForTest();

  const apiUrl = 'https://app.hymum.com/api/urls/batch-global-saves';
  assert.equal(verifySameOriginBrowserOrApiRequest({ url: apiUrl, headers: new Headers({ 'x-api-key': 'forged-key' }) }, { API_SECRET_KEY: 'real-secret' }).allowed, false);
  assert.equal(verifySameOriginBrowserOrApiRequest({ url: apiUrl, headers: new Headers({ 'x-api-key': 'real-secret' }) }, { API_SECRET_KEY: 'real-secret' }).allowed, true);
  assert.equal(verifySameOriginBrowserOrApiRequest({ authMode: 'session', url: '/api/urls/batch-global-saves', headers: new Headers() }, { NODE_ENV: 'production', API_SECRET_KEY: 'real-secret' }).allowed, true);
  assert.equal(verifySameOriginBrowserOrApiRequest({
    headers: { host: 'app.hymum.com', origin: 'https://app.hymum.com', 'sec-fetch-site': 'same-origin' },
    fullUrl: apiUrl,
    url: '/api/urls/batch-global-saves'
  }, { NODE_ENV: 'production', API_SECRET_KEY: 'secret-key-123' }).allowed, true);

  // Trusted request.ip & socket.remoteAddress fallback bucket cleanly ignoring spoofed cf-connecting-ip & X-Forwarded-For
  const now = 1_700_000_000_000;
  const spoofHeaders = (cf, xff) => new Headers({ 'cf-connecting-ip': cf, 'x-forwarded-for': xff });
  for (let i = 0; i < 3; i++) {
    const r = enforceBatchGlobalSavesRateLimit(
      { ip: '203.0.113.5', socket: { remoteAddress: '127.0.0.1' }, headers: spoofHeaders(`198.51.100.${i + 1}`, `192.0.2.${i + 1}`) },
      now + i, 3, 50
    );
    assert.equal(r.limited, false);
  }
  const spoofedCf = enforceBatchGlobalSavesRateLimit(
    { ip: '203.0.113.5', socket: { remoteAddress: '127.0.0.1' }, headers: spoofHeaders('198.51.100.99', '192.0.2.99') },
    now + 10, 3, 50
  );
  assert.equal(spoofedCf.limited, true, 'Same trusted request.ip must share one bucket ignoring spoofed headers');

  for (let i = 0; i < 3; i++) {
    enforceBatchGlobalSavesRateLimit(
      { socket: { remoteAddress: '192.0.2.42' }, headers: spoofHeaders(`198.51.100.${20 + i}`, `198.51.100.${20 + i}`) },
      now + 20 + i, 3, 50
    );
  }
  const socketBlocked = enforceBatchGlobalSavesRateLimit(
    { socket: { remoteAddress: '192.0.2.42' }, headers: spoofHeaders('198.51.100.250', '198.51.100.250') },
    now + 30, 3, 50
  );
  assert.equal(socketBlocked.limited, true, 'Socket remoteAddress fallback must ignore spoofed headers');
  assert.ok(_getBatchGlobalSavesRateStoreStatsForTest().size >= 2);
  _resetBatchGlobalSavesRateLimitForTest();
}
