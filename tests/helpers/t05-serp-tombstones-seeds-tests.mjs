/**
 * tests/helpers/t05-serp-tombstones-seeds-tests.mjs
 *
 * Suite 05: SERP keyword_ignored_pins tombstone guards and cluster seed workspace isolation tests.
 */

import assert from 'node:assert/strict';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { runKeywordFleetConsolidate } from '../../scripts/keyword-fleet.mjs';
import { bulkCreateClusterSeedsService } from '../../src/modules/related-pins/seed-writer.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runSerpIgnoredTombstoneGuardTests() {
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
}
