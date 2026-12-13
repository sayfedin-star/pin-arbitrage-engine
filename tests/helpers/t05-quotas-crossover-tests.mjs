/**
 * tests/helpers/t05-quotas-crossover-tests.mjs
 *
 * Suite 05: Keyword quotas, typeahead/visual-lens cache, Folder 13 crossover parity, and campaign tracking isolation tests.
 */

import assert from 'node:assert/strict';
import {
  clampSerpQuota,
  resolveEffectiveSerpQuota
} from '../../src/modules/keywords/settings.mjs';
import {
  calculateMedian,
  extractPinTitle,
  calculateKeywordIntelligenceSummary
} from '../../src/modules/keywords/analytics.mjs';
import {
  computeVacuumOpportunityScore
} from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { calculateFolderCrossover } from '../../src/modules/keywords/folders-crossover.mjs';
import {
  buildFolderCrossoverMatrix
} from '../../src/modules/keywords/folders-crossover-builders.mjs';
import { invalidateFolderCache } from '../../src/lib/cache-registry.mjs';
import {
  normalizeFolderMetadata,
  cleanExternalDomain,
  isLinklessVacuumDomain,
  extractAuthenticRowGains
} from '../../src/modules/keywords/folders-crossover-helpers.mjs';
import {
  isAliveFolderCreatorRow,
  getPruningCandidates
} from '../../src/modules/keywords/folders-crud.mjs';
import {
  PINTEREST_FANOUT_CONCURRENCY,
  clearInterestVolumeCaches,
  normalizeTrendCountry
} from '../../src/modules/keywords/trends-service.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import {
  setCachedVisualSearchMatches,
  getCachedVisualSearchMatches
} from '../../src/modules/keywords/visual-lens-cache.mjs';
import {
  listCampaignTrackedPins,
  addCampaignTrackedPins,
  addCampaignPinGraphSeeds
} from '../../src/modules/workspaces/tracking.mjs';
import { createMockSql } from './mock-harness.mjs';

export function runKeywordQuotasAndAnalyticsTests() {
  assert.equal(clampSerpQuota(5000), 2000);
  assert.equal(clampSerpQuota(3), 5);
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
}

export async function runTypeaheadAndVisualLensCacheTests() {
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
      const jsonArg = vals.find((v) => typeof v === 'string' && v.trim().startsWith('['));
      savedVisualRow = { matches: JSON.parse(jsonArg || '[]'), created_at: new Date(), expires_at: new Date(Date.now() + 3600_000) };
      return [];
    }
    if (/SELECT matches/i.test(q)) {
      return savedVisualRow ? [savedVisualRow] : [];
    }
    return [];
  });
  const wroteVisual = await setCachedVisualSearchMatches(
    visualSql,
    '888000111222',
    [{ pin_id: '111' }],
    7,
    { workspaceId: 1 },
    { pin_id: '888000111222', title: 'Seed Title' }
  );
  assert.equal(wroteVisual, true);
  const cachedVisual = await getCachedVisualSearchMatches(visualSql, '888000111222', { workspaceId: 1 });
  assert.equal(cachedVisual.matches.length, 1);
  assert.equal(cachedVisual.seed_pin?.title, 'Seed Title');
}

export async function runFolderCrossoverAccountingParityTests() {
  const meta = normalizeFolderMetadata('{"status":"active","pause_crawlers":false}');
  assert.equal(meta.status, 'active');
  assert.equal(cleanExternalDomain('https://www.amazon.com/dp/B0123'), 'amazon.com');
  assert.equal(cleanExternalDomain('https://www.pinterest.com/pin/123'), '');
  assert.equal(isLinklessVacuumDomain('uploaded by user'), true);
  assert.equal(isLinklessVacuumDomain('etsy.com'), false);

  const safeNum = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  const gains = extractAuthenticRowGains({
    delta_saves_24h: 35,
    gains_3d: 95,
    gains_5d: 140,
    gains_7d: 210,
    gains_10d: 260,
    gains_15d: 320
  }, safeNum);
  assert.equal(gains.gains_24h, 35);
  assert.equal(gains.gains_3d, 95);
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

  assert.equal(matrix._crossover_schema_v, 10);
  assert.equal(matrix.tag_pairs, undefined, 'Retired duplicate tag_pairs must be omitted in v10');
  assert.equal(matrix.tag_triplets, undefined, 'Retired duplicate tag_triplets must be omitted in v10');
  assert.equal(matrix.summary.active_pins_count, 20);
  assert.equal(matrix.summary.vault_pins_count, 0);
  assert.equal(matrix.summary.tracked_only_pins_count, 23);
  assert.equal(matrix.summary.scope_counts.active_only, 20);
  assert.equal(matrix.summary.scope_counts.tracked_only, 23);
  assert.equal(matrix.summary.competitor_audience_gains['3d'], null);
  assert.ok(matrix.summary.multi_window_gains['3d']);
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
}

export async function runCampaignTrackingWorkspaceIsolationTests() {
  const sql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    }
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
}
