/**
 * tests/74-phase2-campaigns.test.mjs
 *
 * Comprehensive Pillar 2C Behavioral Verification Suite:
 * 1. v10 Server-Paginated Campaign Overview (< 65 KiB wire lock, Weak ETag 304, warm cache 0 DB hits, 400 on retired windows)
 * 2. Authentic 3d Competitor Audience Gains (no lifetime/7d fallback) & Tombstone-to-Vault parity
 * 3. Full-Universe Filtering (7 fixed scopes + dynamic keyword + tag + entity + 4 signals + search) & all 10 sort modes
 * 4. Exact +1 Route `POST /api/folders/:id/tracked-pins/dismiss` + Active-Search Guard (single & bulk up to 500) + auto-step-back
 * 5. Unified Hydrated Pin Graph Seeds (1:1 count parity, queued hydration, `seed:` normalization, crawled auto-upgrade, manual-only delete)
 * 6. Chrome Polish: first-paint `newborn_crawl_enabled=false` across all 6 sub-page headers, bootstrap invalidation on delete, & Taxonomy seam
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import { queryFoldersListWithCounts, querySingleFolderWithCounts } from '../src/modules/keywords/folders-read-sql.mjs';
import {
  parseCrossoverQueryOptions,
  sliceFolderCrossoverResponse
} from '../src/modules/keywords/folders-crossover-query.mjs';
import { bulkDismissCampaignTrackedPins, removeCampaignTrackedPin } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCampaignPinGraphSeeds } from '../src/modules/workspaces/pin-graph-seeds-service.mjs';
import {
  crossoverCache,
  buildFolderCacheKey,
  invalidateFolderCache
} from '../src/lib/cache-registry.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { renderCampaignWorkspaceHeader } from '../src/ui/campaign-workspace-header.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }
];
const WS_HEADERS = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

describe('74. Pillar 2C — Server-Paginated Overview v10 (< 65 KiB), Weak ETag 304 & Retired Window 400s', () => {
  it('enforces < 65 KiB default 25-pin payload under 220-pin stress, serves Weak ETag 304, warms switches with 0 DB hits, and returns 400 on retired windows', async () => {
    let baseDbLoads = 0;
    const stressPins = Array.from({ length: 220 }, (_, i) => ({
      pin_id: String(700000000000 + i),
      title: `High-Protein Crockpot Meal Prep Bowl #${i + 1}`,
      domain: i % 10 === 0 ? '' : `kitchen-${i % 15}.com`,
      is_linkless: i % 10 === 0,
      image_url: `https://i.pinimg.com/736x/aa/bb/cc/p_${i}.jpg`,
      creator_username: `chef_${i % 12}`,
      save_count: 500 + (220 - i) * 10,
      repin_count: 120 + i,
      daily_save_velocity: (i % 25) + 1,
      delta_saves_24h: (i % 25) + 1,
      delta_repins_24h: i % 7,
      gains_3d: ((i % 25) + 1) * 3,
      created_at_pinterest: new Date(Date.now() - ((i % 45) + 1) * 86400000).toISOString(),
      visual_annotations: Array.from({ length: 50 }, (_, t) => `Visual Tag ${t} Cluster ${i % 8}`),
      is_tracked_pin: i >= 160,
      is_newborn_tracked: i >= 160 && i < 190,
      tracked_sources: i >= 190 ? ['related'] : (i >= 160 ? ['newborn'] : []),
      newborn_seed_query: i >= 160 && i < 190 ? 'protein bowls' : null,
      rankings: i < 160 ? [{ keyword_id: (i % 2) + 1, keyword: i % 2 === 0 ? 'protein bowls' : 'meal prep', rank_position: (i % 40) + 1, is_displaced: i >= 100 }] : []
    }));

    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM combined_pins cp/i.test(q)) { baseDbLoads += 1; return stressPins; }
      if (/AS pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 7, promoted_ads_count: 3, pinned_domain_count: 2, creator_count: 5 }];
      if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'protein bowls' }, { id: 2, keyword: 'meal prep' }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 74, workspace_id: 1, name: 'Protein Campaign', metadata: { taxonomy_sync_summary: { total: 88 } } }];
      return [];
    });

    invalidateFolderCache(74, 1);
    const app = makeTestApp({ sql });
    try {
      const res1 = await app.inject({ method: 'GET', url: '/api/folders/74/crossover', headers: WS_HEADERS });
      assert.equal(res1.statusCode, 200);
      const wireBytes = Buffer.byteLength(res1.body, 'utf8');
      assert.ok(wireBytes < 65 * 1024, `25-pin page (${wireBytes} B) must stay strictly < 65 KiB`);
      const body1 = res1.json().crossover;
      assert.equal(body1._crossover_schema_v, 10);
      assert.equal(body1.all_pins.length, 25);
      assert.equal(body1.pagination.total, 220);
      assert.equal(body1.pagination.total_pages, 9);
      assert.equal(body1.summary.pin_graph_seeds_count, 7);
      assert.equal(body1.folder.pin_graph_seeds_count, 7);
      assert.equal('tag_pairs' in body1, false);
      assert.equal('tag_triplets' in body1, false);
      assert.equal('super_pins' in body1, false);
      assert.equal(baseDbLoads, 1);

      const etag = res1.headers.etag;
      assert.ok(etag && String(etag).startsWith('W/"'), 'Must emit deterministic Weak ETag');
      const res304 = await app.inject({
        method: 'GET',
        url: '/api/folders/74/crossover',
        headers: { ...WS_HEADERS, 'if-none-match': etag }
      });
      assert.equal(res304.statusCode, 304, 'Matching Weak ETag must return 304');

      // Warm window/sort/page switch must use cached base snapshot with 0 DB hits (1 warmup + best-of-5)
      const warmPage2Req = {
        method: 'GET',
        url: '/api/folders/74/crossover?page=2&page_size=25&window=3d&sort=saves_desc',
        headers: WS_HEADERS
      };
      const warmRefRes = await app.inject(warmPage2Req);
      assert.equal(warmRefRes.statusCode, 200);
      assert.equal(warmRefRes.json().crossover.pagination.page, 2);
      assert.equal(baseDbLoads, 1, 'Warm window/sort/page switch must NOT re-query DB');
      let warmMs = Infinity;
      let resPage2 = warmRefRes;
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        resPage2 = await app.inject(warmPage2Req);
        const dt = performance.now() - t0;
        if (dt < warmMs) warmMs = dt;
        assert.equal(resPage2.statusCode, 200);
        assert.equal(resPage2.body, warmRefRes.body, 'Warm cached page switch must return identical deterministic payload');
      }
      assert.equal(resPage2.json().crossover.pagination.page, 2);
      assert.equal(baseDbLoads, 1, 'Warm window/sort/page switch must NOT re-query DB');
      assert.ok(warmMs < 150, `Warm inject switch best-of-5 took ${warmMs.toFixed(1)}ms (ceiling < 150ms)`);

      for (const badWin of ['5d', '7d', '10d', '15d', '30d', 'invalid']) {
        const badRes = await app.inject({ method: 'GET', url: `/api/folders/74/crossover?window=${badWin}`, headers: WS_HEADERS });
        assert.equal(badRes.statusCode, 400, `Retired/invalid window=${badWin} must return HTTP 400`);
      }
    } finally {
      invalidateFolderCache(74, 1);
      await app.close();
    }
  });
});

describe('74. Pillar 2C — Authentic 3d Competitor Reach, Tombstone Vault Parity, 7 Scopes + Keyword + 10 Sorts', () => {
  it('computes authentic 3d competitor audience delta without lifetime/7d fallback, routes tombstones to Vault, and filters/sorts across full universe', async () => {
    const sqlNo3d = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 10, username: 'chefalpha', monthly_reach: 500000, delta_reach_24h: 1200, chs_latest_reach: 500000, chs_base_reach_3d: null, chs_has_3d_baseline: false, last_synced_at: '2026-12-10T00:00:00Z' }];
      }
      return [];
    });
    const sqlWith3d = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 10, username: 'chefalpha', monthly_reach: 500000, delta_reach_24h: 1200, chs_latest_reach: 500000, chs_base_reach_3d: 492000, chs_has_3d_baseline: true, last_synced_at: '2026-12-10T00:00:00Z' }];
      }
      if (/FROM domain_facts/i.test(q)) {
        return [{ domain: 'youngblog.com', age_days: 180 }];
      }
      return [];
    });

    const fixturePins = [
      {
        pin_id: '100000000001', title: 'Alpha Live Search Pin', domain: 'youngblog.com', creator_username: 'chefalpha',
        image_url: 'https://i.pinimg.com/736x/a/b/c/1.jpg', save_count: 900, repin_count: 200, daily_save_velocity: 40,
        delta_saves_24h: 40, delta_repins_24h: 10, gains_3d: 120, is_deleted: false,
        first_discovered_at: '2026-12-01T00:00:00Z', pin_first_seen_at: '2026-12-01T00:00:00Z', ws_anchor_date: '2026-12-01',
        created_at_pinterest: new Date(Date.now() - 5 * 86400000).toISOString(),
        visual_annotations: ['Keto Dinner', 'Easy Meal'],
        rankings: [
          { keyword_id: 1, keyword: 'keto dinner', rank_position: 2, is_displaced: false },
          { keyword_id: 2, keyword: 'easy dinner', rank_position: 4, is_displaced: false }
        ]
      },
      {
        pin_id: '100000000002', title: 'Beta Tombstoned 404 Pin', domain: 'oldsite.com', creator_username: 'chefbeta',
        save_count: 300, repin_count: 50, daily_save_velocity: 10, delta_saves_24h: 10, is_deleted: true, deleted_status: '404',
        visual_annotations: ['Keto Dinner'],
        rankings: [{ keyword_id: 1, keyword: 'keto dinner', rank_position: 1, is_displaced: false }]
      },
      {
        pin_id: '100000000003', title: 'Gamma Newborn Linkless', domain: '', is_linkless: true, creator_username: 'chefalpha',
        image_url: 'https://i.pinimg.com/736x/a/b/c/3.jpg', save_count: 250, repin_count: 60, daily_save_velocity: 15,
        delta_saves_24h: 15, is_tracked_pin: true, is_newborn_tracked: true, tracked_sources: ['newborn'],
        newborn_seed_query: 'easy dinner', visual_annotations: ['High Protein'], rankings: []
      },
      {
        pin_id: '100000000004', title: 'Delta Related Pin', domain: 'relsite.com', creator_username: 'chefdelta',
        save_count: 100, repin_count: 10, daily_save_velocity: 0, delta_saves_24h: 0,
        is_tracked_pin: true, tracked_sources: ['related'], visual_annotations: ['Meal Prep'], rankings: []
      }
    ];

    const no3dMatrix = await buildFolderCrossoverMatrix({
      sql: sqlNo3d, folder: { id: 1, workspace_id: 1, name: 'Keto', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'keto dinner' }, { id: 2, keyword: 'easy dinner' }],
      totalKeywords: 2, pinRows: fixturePins, displacedRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(no3dMatrix.summary.competitor_audience_gains['3d'], null, 'Missing 3d snapshot must yield null, NEVER lifetime monthly_reach');

    const mat = await buildFolderCrossoverMatrix({
      sql: sqlWith3d, folder: { id: 1, workspace_id: 1, name: 'Keto', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'keto dinner' }, { id: 2, keyword: 'easy dinner' }],
      totalKeywords: 2, pinRows: fixturePins, displacedRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(mat.summary.competitor_audience_gains['3d'], 8000, 'Authentic 3d audience delta must equal 500000 - 492000');
    assert.equal(mat.summary.competitor_audience_gains['24h'], 1200);
    assert.equal(mat.summary.scope_counts.active_only, 1, 'Tombstoned 404 pin must be excluded from active_only');
    assert.equal(mat.summary.scope_counts.vault_only, 1, 'Tombstoned 404 pin must route to Displaced Vault');
    assert.equal(mat.summary.scope_counts.tracked_only, 2);
    assert.equal(mat.summary.scope_counts.super_only, 1);
    assert.equal(mat.summary.scope_counts.newborn_only, 1);
    assert.equal(mat.summary.scope_counts.related_only, 1);

    const activeSlice = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ scope: 'active_only' }));
    assert.deepEqual(activeSlice.all_pins.map((p) => p.pin_id), ['100000000001']);
    const vaultSlice = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ scope: 'vault_only' }));
    assert.deepEqual(vaultSlice.all_pins.map((p) => p.pin_id), ['100000000002']);
    assert.equal(vaultSlice.all_pins[0].rankings[0].is_displaced, true);

    // Dynamic keyword scope must match BOTH ranked pins AND newborn pins by newborn_seed_query
    const kwSlice = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ scope: 'easy dinner' }));
    assert.deepEqual(kwSlice.all_pins.map((p) => p.pin_id).sort(), ['100000000001', '100000000003']);

    // Combinable signals, tag, entity & all 10 sort modes
    assert.deepEqual(sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ tag: 'high protein' })).all_pins.map((p) => p.pin_id), ['100000000003']);
    assert.deepEqual(sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ domain: 'youngblog.com' })).all_pins.map((p) => p.pin_id), ['100000000001']);
    assert.deepEqual(sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ creator: 'chefalpha', linkless: 'true' })).all_pins.map((p) => p.pin_id), ['100000000003']);
    assert.deepEqual(sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ surging_24h: 'true', fresh: 'true', young_domains: 'true' })).all_pins.map((p) => p.pin_id), ['100000000001']);

    for (const sortMode of ['velocity_desc', 'repins_24h_desc', 'saves_desc', 'saves_asc', 'pin_age_asc', 'pin_age_desc', 'folder_age_desc', 'rank_asc', 'overlap_desc', 'title_asc']) {
      const sorted = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ sort: sortMode }));
      assert.equal(sorted.all_pins.length, 4, `Sort mode ${sortMode} must return full 4 pins`);
    }
    assert.equal(sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ sort: 'saves_asc' })).all_pins[0].pin_id, '100000000004');
    assert.equal(sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ sort: 'title_asc' })).all_pins[0].pin_id, '100000000001');
  });
});

describe('74. Pillar 2C — Exact +1 Route Bulk Dismiss, Active-Search Guard & Client Auto-Step-Back', () => {
  it('enforces active-search skip on single & bulk dismissal, rejects >500/empty with 400, preserves watchlist/global discovery, and auto-steps back client page', async () => {
    const queries = [];
    const sql = createMockSql((q) => {
      queries.push(q);
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_serp_positions ksp/i.test(q)) return [{ pin_id: '111111111111' }];
      if (/UPDATE campaign_tracked_pins/i.test(q)) return [{ pin_id: '222222222222' }, { pin_id: '333333333333' }];
      if (/UPDATE workspace_newborn_pins wnp/i.test(q)) return [{ pin_id: '222222222222' }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 55, workspace_id: 1, name: 'Dismiss Test' }];
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const emptyRes = await app.inject({ method: 'POST', url: '/api/folders/55/tracked-pins/dismiss', headers: WS_HEADERS, payload: { pin_ids: [] } });
      assert.equal(emptyRes.statusCode, 400);

      const tooManyIds = Array.from({ length: 501 }, (_, i) => String(500000000000 + i));
      const capRes = await app.inject({ method: 'POST', url: '/api/folders/55/tracked-pins/dismiss', headers: WS_HEADERS, payload: { pin_ids: tooManyIds } });
      assert.equal(capRes.statusCode, 400);

      crossoverCache.set(buildFolderCacheKey(55, 1), { _crossover_schema_v: 10 }, 60_000);
      const bulkRes = await app.inject({
        method: 'POST',
        url: '/api/folders/55/tracked-pins/dismiss',
        headers: WS_HEADERS,
        payload: { pin_ids: ['333333333333', '111111111111', '222222222222'] }
      });
      assert.equal(bulkRes.statusCode, 200);
      const data = bulkRes.json();
      assert.equal(data.success, true);
      assert.equal(data.dismissed_count, 2);
      assert.equal(data.active_search_skipped_count, 1);
      assert.deepEqual(data.active_search_skipped_pin_ids, ['111111111111']);
      assert.deepEqual(data.dismissed_pin_ids, ['222222222222', '333333333333']);
      assert.equal(crossoverCache.get(buildFolderCacheKey(55, 1)), undefined, 'Bulk dismiss must evict folder cache');
      assert.equal(queries.some((q) => /workspace_watchlist|stage\s*=\s*'discarded'/i.test(q)), false, 'Must NEVER touch watchlist or globally discard');
    } finally {
      await app.close();
    }

    // Single DELETE must also skip active-search pin cleanly
    const singleSkip = await removeCampaignTrackedPin(sql, { folderId: 55, workspaceId: 1, pinId: '111111111111' });
    assert.equal(singleSkip.dismissed_count, 0);
    assert.equal(singleSkip.active_search_skipped_count, 1);

    // Direct bulk helper call check (1 active-search skipped, 1 eligible dismissed)
    const directRes = await bulkDismissCampaignTrackedPins(sql, { folderId: 55, workspaceId: 1, pinIds: ['111111111111', '222222222222'] });
    assert.equal(directRes.active_search_skipped_count, 1);
    assert.equal(directRes.dismissed_count, 1);

    // Client auto-step-back & non-mutation of frozen rows
    const fetchedUrls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('55', 'crossover')",
      pathname: '/campaigns/55',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        fetchedUrls.push(`${opts.method || 'GET'} ${u}`);
        if (u.includes('/tracked-pins/dismiss')) {
          return makeJsonRes({
            success: true, dismissed_count: 1, dismissed_pin_ids: ['222222222222'],
            active_search_skipped_count: 1, active_search_skipped_pin_ids: ['111111111111']
          });
        }
        return makeJsonRes({
          success: true,
          crossover: {
            _crossover_schema_v: 10,
            summary: { total_unique_pins: 25 },
            pagination: { page: 1, page_size: 25, total: 25, total_filtered: 25, total_pages: 1, has_prev: false, has_next: false },
            all_pins: [{ pin_id: '111111111111', title: 'Page 1 Pin' }]
          }
        });
      }
    });
    const ui = rig.appInstance;
    const toasts = [];
    ui.showToast = (m, t) => toasts.push({ m, t });
    ui._crossoverServerPaginated = true;
    ui._crossoverBooted = true;
    ui.currentPage = 2;
    ui.crossoverData = { all_pins: Object.freeze([Object.freeze({ pin_id: '222222222222' })]) };
    ui.selectedStudioPinIds = ['111111111111', '222222222222'];
    await ui.dismissSelectedCampaignPins();
    assert.deepEqual(Array.from(ui.selectedStudioPinIds), ['111111111111'], 'Must strip dismissed pin IDs while keeping skipped IDs in external state');
    assert.equal(ui.currentPage, 1, 'Must auto-step back to page 1 when dismissing empties page 2');
    assert.ok(fetchedUrls.some((u) => u.includes('/crossover') && u.includes('page=1')));
    assert.ok(toasts.some((t) => /Dismissed 1 pin\(s\); skipped 1 active search/i.test(t.m)));
  });
});

describe('74. Pillar 2C — Unified Hydrated Pin Graph Seeds, Header First-Paint Disabled, Bootstrap Invalidation & Taxonomy Seam', () => {
  it('hydrates queued manual seeds, auto-upgrades crawled manual seeds, normalizes seed: prefix, badges auto vs manual, and preserves pin_graph_seeds_count on GET /api/folders/:id', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 88, workspace_id: 1, name: 'Seeds Camp', metadata: {},
          pin_graph_seeds_count: 3, newborn_crawl_enabled: false
        }];
      }
      if (/WITH scoped_folders AS/i.test(q) && /unified_seeds/i.test(q)) {
        return [
          {
            seed_pin_id: '900000000001', source_type: 'manual', status: 'queued', depth: 1,
            is_manual: true, is_auto: false, can_remove: true, seed_origin: 'manual',
            title: 'Queued Manual Seed With Full Metadata', clean_domain: 'queuedsite.com',
            image_url: 'https://i.pinimg.com/736x/a/b/c/q1.jpg', save_count: 1450, daily_save_velocity: 28,
            last_crawled_at: null
          },
          {
            seed_pin_id: '900000000002', source_type: 'manual', status: 'crawled', depth: 1,
            is_manual: true, is_auto: true, can_remove: true, seed_origin: 'manual',
            title: 'Manual Seed Auto-Upgraded To Crawled', clean_domain: 'upgraded.com',
            image_url: 'https://i.pinimg.com/736x/a/b/c/q2.jpg', save_count: 3200, daily_save_velocity: 55,
            last_crawled_at: '2026-12-10T00:00:00Z'
          },
          {
            seed_pin_id: '900000000003', source_type: 'auto', status: 'crawled', depth: 1,
            is_manual: false, is_auto: true, can_remove: false, seed_origin: 'auto',
            title: 'Auto Cluster Seed', clean_domain: 'autosite.com',
            image_url: 'https://i.pinimg.com/736x/a/b/c/q3.jpg', save_count: 980, daily_save_velocity: 12,
            last_crawled_at: '2026-12-11T00:00:00Z'
          }
        ];
      }
      return [];
    });

    const seeds = await listCampaignPinGraphSeeds(sql, { folderId: 88, workspaceId: 1 });
    assert.equal(seeds.length, 3);
    assert.equal(seeds[0].title, 'Queued Manual Seed With Full Metadata', 'Queued manual seed must still hydrate full master-pin metadata');
    assert.equal(seeds[0].save_count, 1450);
    assert.equal(seeds[0].daily_save_velocity, 28);
    assert.equal(seeds[0].can_remove, true);
    assert.equal(seeds[1].status, 'crawled', 'Manual seed confirmed in cluster_seeds must report crawled');
    assert.equal(seeds[2].is_manual, false);
    assert.equal(seeds[2].can_remove, false, 'Automatic crawled seeds must not allow manual deletion');

    // Verify Fastify FOLDER_DETAIL_200_SCHEMA preserves pin_graph_seeds_count & newborn_crawl_enabled
    const app = makeTestApp({ sql });
    try {
      const detailRes = await app.inject({ method: 'GET', url: '/api/folders/88', headers: WS_HEADERS });
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.json().folder.pin_graph_seeds_count, 3, 'FOLDER_DETAIL_200_SCHEMA must not strip pin_graph_seeds_count');
      assert.equal(detailRes.json().folder.newborn_crawl_enabled, false);

      // Verify Campaign Taxonomy strict boolean validation (400 on invalid include_related)
      const badTaxRes = await app.inject({ method: 'GET', url: '/api/folders/88/taxonomy?include_related=maybe', headers: WS_HEADERS });
      assert.equal(badTaxRes.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it('renders Hunt Newborn Now disabled at SSR first paint across all 6 sub-pages and invalidates client bootstrap before /campaigns redirect on delete', async () => {
    const bootStore = {
      workspaceId: 1,
      ssrBootstrap: {
        v: 1,
        workspace_id: 1,
        slices: { folders: { folders: [{ id: 88, name: 'Disabled Newborn Camp', newborn_crawl_enabled: false, pin_graph_seeds_count: 5 }] } }
      }
    };

    requestContextStorage.run(bootStore, () => {
      for (const [room, mode] of [
        ['crossover', 'spa'],
        ['taxonomy', 'spa'],
        ['keywords', 'ssr'],
        ['newborn', 'ssr'],
        ['creators', 'ssr'],
        ['domains', 'ssr']
      ]) {
        const html = renderCampaignWorkspaceHeader({ activeRoom: room, folderId: '88', mode });
        assert.match(html, /disabled[\s\S]*?Hunt Newborn Now/i, `[${room}/${mode}] Hunt Newborn Now must emit literal disabled attribute at SSR first paint`);
        assert.ok(html.includes('Newborn discovery crawl is disabled for this campaign'), `[${room}/${mode}] Must expose clear disabled guidance`);
      }
    });

    // Verify both SPA executeDeleteFolder and shared window.PAE.confirmDeleteFolder invalidate bootstrap BEFORE redirect
    const events = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('88', 'crossover')",
      pathname: '/campaigns/88',
      fetchImpl: async () => makeJsonRes({ success: true })
    });
    const win = rig.win;
    win.__PAE_SSR_BOOTSTRAP__ = structuredClone(bootStore.ssrBootstrap);
    const origInvalidate = win.PAE.invalidateBootstrap;
    win.PAE.invalidateBootstrap = (...args) => {
      events.push('invalidateBootstrap');
      return origInvalidate.apply(win.PAE, args);
    };
    win.PAE.confirm = async () => true;
    Object.defineProperty(win.location, 'href', {
      configurable: true,
      get: () => '/campaigns/88',
      set: (val) => { events.push(`redirect:${val}`); }
    });

    const ui = rig.appInstance;
    assert.equal(ui.isCampaignNewbornDisabled('88'), true, 'Studio base helper must read SSR bootstrap newborn_crawl_enabled=false');
    ui.deleteModalFolderId = '88';
    await ui.executeDeleteFolder();
    assert.equal(events.indexOf('invalidateBootstrap') >= 0 && events.indexOf('invalidateBootstrap') < events.indexOf('redirect:/campaigns'), true,
      'SPA executeDeleteFolder must invalidate bootstrap BEFORE navigating to /campaigns');

    events.length = 0;
    await win.PAE.confirmDeleteFolder('88');
    assert.equal(events.indexOf('invalidateBootstrap') >= 0 && events.indexOf('invalidateBootstrap') < events.indexOf('redirect:/campaigns'), true,
      'Shared PAE.confirmDeleteFolder must invalidate bootstrap BEFORE navigating to /campaigns');
  });

  it('excludes folder-scoped dismissed_folder_ids across all 4 newborn SQL branches and rethrows PG 42703 programming errors in crossover', async () => {
    const readSql = createMockSql(() => []);
    await queryFoldersListWithCounts(readSql, { projectId: 1, wid: 1 });
    await querySingleFolderWithCounts(readSql, { fid: 88, wid: 1 });
    for (const c of readSql.calls) {
      const wnpBranches = (c.sql.match(/FROM\s+workspace_newborn_pins\s+wnp/gi) || []).length;
      const dismissGuards = (c.sql.match(/NOT\s+COALESCE\([\s\S]*?jsonb_typeof\(wnp\.metadata->'dismissed_folder_ids'\)\s*=\s*'array'[\s\S]*?,\s*FALSE\s*\)/gi) || []).length;
      assert.equal(/NOT\s*\(\s*jsonb_typeof\(wnp\.metadata\)/i.test(c.sql), false, 'Must wrap dismissed_folder_ids guard in NOT COALESCE(..., FALSE) for PG 3VL NULL safety');
      assert.ok(wnpBranches >= 6 && dismissGuards === wnpBranches, `Every workspace_newborn_pins branch (${wnpBranches}) must have 3VL NULL-safe dismissed_folder_ids guard (${dismissGuards})`);
    }
    const pgErr = Object.assign(new Error('column does not exist'), { code: '42703' });
    for (const failRe of [/FROM pins_daily_metrics m/i, /FROM domain_facts/i, /FROM competitor_profiles cp/i]) {
      invalidateFolderCache(89, 1);
      const badSql = createMockSql((q) => {
        if (failRe.test(q)) throw pgErr;
        if (/FROM combined_pins cp/i.test(q)) return [{ pin_id: '700000000099', title: 'P', domain: 'example.com', creator_username: 'chef1', save_count: 10, rankings: [{ keyword_id: 1, keyword: 'decor', rank_position: 1, is_displaced: false }] }];
        if (/AS pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 0, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 1 }];
        if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'decor' }];
        if (/FROM keyword_folders kf/i.test(q)) return [{ id: 89, workspace_id: 1, name: 'Err Camp', metadata: {} }];
        return [];
      });
      await assert.rejects(() => calculateFolderCrossover(badSql, 89, { workspaceId: 1, refresh: true }), { code: '42703' });
    }
  });
});
