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
import { parseCrossoverQueryOptions, sliceFolderCrossoverResponse } from '../src/modules/keywords/folders-crossover-query.mjs';
import { buildCrossoverSqlFilterWhere, buildCrossoverSqlOrderBy } from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import { bulkDismissCampaignTrackedPins, removeCampaignTrackedPin } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCampaignPinGraphSeeds } from '../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { crossoverCache, buildFolderCacheKey, invalidateFolderCache } from '../src/lib/cache-registry.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { renderCampaignWorkspaceHeader } from '../src/ui/campaign-workspace-header.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
const WS_HEADERS = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function withApp(sql, fn) { const app = makeTestApp({ sql }); try { return await fn(app); } finally { await app.close(); } }
function bootFoldersStudio(folderId, fetchImpl) {
  return instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code, factoryExpr: `foldersApp('${folderId}', 'crossover')`, pathname: `/campaigns/${folderId}`, fetchImpl });
}

describe('74. Pillar 2C — Server-Paginated Overview v10 (< 65 KiB), Weak ETag 304 & Retired Window 400s', () => {
  it('enforces < 65 KiB default 25-pin payload under 220-pin stress, serves Weak ETag 304, warms switches with 0 DB hits, and returns 400 on retired windows', async () => {
    let baseDbLoads = 0;
    const stressPins = Array.from({ length: 220 }, (_, i) => ({
      pin_id: String(700000000000 + i), title: `High-Protein Crockpot Meal Prep Bowl #${i + 1}`,
      domain: i % 10 === 0 ? '' : `kitchen-${i % 15}.com`, is_linkless: i % 10 === 0,
      image_url: `https://i.pinimg.com/736x/aa/bb/cc/p_${i}.jpg`, creator_username: `chef_${i % 12}`,
      save_count: 500 + (220 - i) * 10, repin_count: 120 + i, daily_save_velocity: (i % 25) + 1,
      delta_saves_24h: (i % 25) + 1, delta_repins_24h: i % 7, gains_3d: ((i % 25) + 1) * 3,
      created_at_pinterest: new Date(Date.now() - ((i % 45) + 1) * 86400000).toISOString(),
      visual_annotations: Array.from({ length: 50 }, (_, t) => `Visual Tag ${t} Cluster ${i % 8}`),
      is_tracked_pin: i >= 160, is_newborn_tracked: i >= 160 && i < 190,
      tracked_sources: i >= 190 ? ['related'] : (i >= 160 ? ['newborn'] : []),
      newborn_seed_query: i >= 160 && i < 190 ? 'protein bowls' : null,
      rankings: i < 160 ? [{ keyword_id: (i % 2) + 1, keyword: i % 2 === 0 ? 'protein bowls' : 'meal prep', rank_position: (i % 40) + 1, is_displaced: i >= 100 }] : []
    }));

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM combined_pins cp/i.test(q)) {
        baseDbLoads += 1;
        const mLimOff = q.match(/LIMIT \$(\d+) OFFSET \$(\d+)/i);
        const lim = mLimOff ? Number(vals[Number(mLimOff[1]) - 1]) : 10;
        const off = mLimOff ? Number(vals[Number(mLimOff[2]) - 1]) : 0;
        const sumRow = {
          total_unique_pins: stressPins.length, unique_creative_pins_count: stressPins.length,
          active_pins_count: 100, vault_pins_count: 60,
          newborn_pins_count: 30, related_pins_count: 30, tracked_pins_count: 60, monopoly_domain_count: 15,
          monopoly_creator_count: 12, saves_24h_total: 2600, saves_24h_cov: 220, repins_24h_total: 660,
          repins_24h_cov: 220, saves_3d_total: 7800, saves_3d_cov: 220, repins_3d_total: 1980, repins_3d_cov: 220,
          total_saves_all: 350000, total_repins_all: 50000
        };
        return stressPins.slice(off, off + lim).map((r) => ({ ...r, _filtered_total: stressPins.length, _sql_summary: sumRow }));
      }
      if (/AS pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 7, promoted_ads_count: 3, pinned_domain_count: 2, creator_count: 5 }];
      if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 1, keyword: 'protein bowls' }, { id: 2, keyword: 'meal prep' }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 74, workspace_id: 1, name: 'Protein Campaign', metadata: { taxonomy_sync_summary: { total: 88 } } }];
      return [];
    });

    invalidateFolderCache(74, 1);
    try {
      await withApp(sql, async (app) => {
        const res1 = await app.inject({ method: 'GET', url: '/api/folders/74/crossover', headers: WS_HEADERS });
        assert.equal(res1.statusCode, 200);
        const wireBytes = Buffer.byteLength(res1.body, 'utf8');
        assert.ok(wireBytes < 65 * 1024, `10-pin page (${wireBytes} B) must stay strictly < 65 KiB`);
        const body1 = res1.json().crossover;
        assert.deepEqual(
          [body1._crossover_schema_v, body1.all_pins.length, body1.pagination.total, body1.pagination.total_pages, body1.summary.pin_graph_seeds_count, body1.folder.pin_graph_seeds_count, baseDbLoads],
          [10, 10, 220, 22, 7, 7, 1]
        );
        for (const retired of ['tag_pairs', 'tag_triplets', 'super_pins']) assert.equal(retired in body1, false);
        assert.equal('items' in body1.folder, false, 'GET /api/folders/:id/crossover must omit folder.items');

        const etag = res1.headers.etag;
        assert.ok(etag && String(etag).startsWith('W/"'), 'Must emit deterministic Weak ETag');
        const res304 = await app.inject({ method: 'GET', url: '/api/folders/74/crossover', headers: { ...WS_HEADERS, 'if-none-match': etag } });
        assert.equal(res304.statusCode, 304, 'Matching Weak ETag must return 304');

        // SQL-paginated page 2 executes 1 SQL fetch for the new viewKey, then warm cache hits serve 0 DB hits (best-of-5 < 150ms)
        const warmPage2Req = { method: 'GET', url: '/api/folders/74/crossover?page=2&page_size=25&window=3d&sort=saves_desc', headers: WS_HEADERS };
        const warmRefRes = await app.inject(warmPage2Req);
        const p2Body = warmRefRes.json().crossover;
        assert.deepEqual([warmRefRes.statusCode, p2Body.pagination.page, p2Body.all_pins.length, p2Body.summary.multi_window_gains['3d'].saves, p2Body.summary.multi_window_gains['3d'].repins, baseDbLoads], [200, 2, 25, 7800, 1980, 2]);
        assert.ok(Buffer.byteLength(warmRefRes.body, 'utf8') < 65 * 1024, '25-pin page must stay strictly < 65 KiB');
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
        assert.deepEqual([resPage2.json().crossover.pagination.page, baseDbLoads], [2, 2]);
        assert.ok(warmMs < 150, `Warm inject switch best-of-5 took ${warmMs.toFixed(1)}ms (ceiling < 150ms)`);

        for (const badWin of ['5d', '7d', '10d', '15d', '30d', 'invalid']) {
          const badRes = await app.inject({ method: 'GET', url: `/api/folders/74/crossover?window=${badWin}`, headers: WS_HEADERS });
          assert.equal(badRes.statusCode, 400, `Retired/invalid window=${badWin} must return HTTP 400`);
        }
      });
    } finally {
      invalidateFolderCache(74, 1);
    }
  });
});

describe('74. Pillar 2C — O(1) 3d Competitor Reach, Tombstone Vault Parity, 5 Scopes + Keyword + Linkless & 12 Sorts', () => {
  it('computes authentic O(1) 3d competitor audience delta without lifetime/7d fallback, routes tombstones to Vault, and filters/sorts across full universe', async () => {
    const sqlNo3d = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 10, username: 'chefalpha', monthly_reach: 500000, delta_reach_24h: 1200, delta_reach_3d: null, created_at: new Date().toISOString(), last_synced_at: '2026-12-10T00:00:00Z' }];
      }
      return [];
    });
    const sqlWith3d = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [{ id: 10, username: 'chefalpha', monthly_reach: 500000, delta_reach_24h: 1200, delta_reach_3d: 8000, created_at: '2026-10-01T00:00:00Z', last_synced_at: '2026-12-10T00:00:00Z' }];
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

    const baseMatArgs = {
      folder: { id: 1, workspace_id: 1, name: 'Keto', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'keto dinner' }, { id: 2, keyword: 'easy dinner' }],
      totalKeywords: 2, pinRows: fixturePins, displacedRows: [], repinWindowRows: [], workspaceId: 1,
      sqlSummary: { total_unique_pins: 4, unique_creative_pins_count: 4, active_pins_count: 1, vault_pins_count: 1, newborn_pins_count: 1, related_pins_count: 1, tracked_pins_count: 2 }
    };
    const no3dMatrix = await buildFolderCrossoverMatrix({ sql: sqlNo3d, ...baseMatArgs });
    assert.equal(no3dMatrix.summary.competitor_audience_gains['3d'], null, 'Missing 3d snapshot must yield null, NEVER lifetime monthly_reach');

    const mat = await buildFolderCrossoverMatrix({ sql: sqlWith3d, ...baseMatArgs });
    assert.deepEqual([mat.summary.competitor_audience_gains['3d'], mat.summary.competitor_audience_gains['24h']], [8000, 1200]);
    const sc = mat.summary.scope_counts;
    assert.deepEqual([sc.active_only, sc.vault_only, sc.newborn_only, sc.related_only], [1, 1, 1, 1]);
    assert.equal('tracked_only' in sc || 'super_only' in sc, false);

    const wireView = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ page: 1, page_size: 25 }));
    assert.equal(wireView.all_pins.length, 4);
    assert.equal(wireView.all_pins.find((p) => p.pin_id === '100000000002')?.rankings[0]?.is_displaced, true);

    // SQL Filter & Sort pushdown contract across 5 scopes, dynamic keyword, entity/tag/linkless/search & all 12 sorts
    const captureFilter = async (raw) => {
      const m = createMockSql(() => []);
      await m`SELECT 1 FROM base_pins bp WHERE ${buildCrossoverSqlFilterWhere(m, parseCrossoverQueryOptions(raw))}`;
      return m.calls[0];
    };
    const captureOrder = async (sort, win = '24h') => {
      const m = createMockSql(() => []);
      await m`SELECT 1 FROM base_pins bp ORDER BY ${buildCrossoverSqlOrderBy(m, sort, win)}`;
      return m.calls[0].sql;
    };
    assert.match((await captureFilter({ scope: 'active_only' })).sql, /bp\.has_active_rank = TRUE AND bp\.is_deleted = FALSE/i);
    assert.match((await captureFilter({ scope: 'vault_only' })).sql, /bp\.has_active_rank = FALSE AND bp\.has_vault_rank = TRUE/i);
    assert.match((await captureFilter({ scope: 'newborn_only' })).sql, /bp\.is_newborn_tracked = TRUE/i);
    assert.match((await captureFilter({ scope: 'related_only' })).sql, /'related' = ANY\(bp\.tracked_sources\)/i);
    const dynKw = await captureFilter({ scope: 'easy dinner' });
    assert.match(dynKw.sql, /= ANY\(bp\.kw_lower_arr\) OR LOWER\(COALESCE\(bp\.newborn_seed_query/i);
    assert.ok(dynKw.values.includes('easy dinner'));
    const filt = await captureFilter({ tag: 'high protein', domain: '__linkless__', creator: 'chefalpha', q: 'keto' });
    assert.match(filt.sql, /bp\.is_linkless = TRUE OR LOWER\(BTRIM\(COALESCE\(bp\.domain, ''\)\)\) IN \('', 'uploaded by user', 'uploaded by pinner', 'uploaded-by-user', 'organic', 'unknown', 'n\/a', 'none', 'null', 'undefined', 'localhost'\)[\s\S]*jsonb_array_elements\(bp\.visual_annotations\)/i);
    assert.match(await captureOrder('velocity_desc', '3d'), /bp\.fast_gains_3d DESC NULLS LAST,\s*bp\.fast_vel_24h DESC NULLS LAST/i);
    assert.match(await captureOrder('repins_24h_desc', '3d'), /bp\.fast_repins_3d DESC NULLS LAST,\s*bp\.fast_repins_24h DESC NULLS LAST/i);
    assert.match(await captureOrder('linkless_first', '24h'), /CASE WHEN \(bp\.is_linkless = TRUE[\s\S]*THEN 0 ELSE 1 END ASC,\s*bp\.fast_vel_24h DESC NULLS LAST/i);
    assert.match(await captureOrder('saves_asc'), /bp\.save_count ASC NULLS LAST/i);
    assert.match(await captureOrder('title_asc'), /LOWER\(COALESCE\(bp\.title, ''\)\) ASC/i);
    for (const sortMode of ['velocity_desc', 'repins_24h_desc', 'saves_desc', 'saves_asc', 'linkless_first', 'pin_age_asc', 'pin_age_desc', 'folder_age_desc', 'folder_age_asc', 'rank_asc', 'overlap_desc', 'title_asc']) {
      assert.match(await captureOrder(sortMode, '24h'), /bp\.pin_id ASC/i, `Sort mode ${sortMode} must keep deterministic pin_id tiebreak`);
    }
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

    await withApp(sql, async (app) => {
      const postDismiss = (pin_ids) => app.inject({ method: 'POST', url: '/api/folders/55/tracked-pins/dismiss', headers: WS_HEADERS, payload: { pin_ids } });
      assert.equal((await postDismiss([])).statusCode, 400);
      assert.equal((await postDismiss(Array.from({ length: 501 }, (_, i) => String(500000000000 + i)))).statusCode, 400);

      crossoverCache.set(buildFolderCacheKey(55, 1), { _crossover_schema_v: 10 }, 60_000);
      const bulkRes = await postDismiss(['333333333333', '111111111111', '222222222222']);
      assert.equal(bulkRes.statusCode, 200);
      const data = bulkRes.json();
      assert.deepEqual([data.success, data.dismissed_count, data.active_search_skipped_count], [true, 2, 1]);
      assert.deepEqual(data.active_search_skipped_pin_ids, ['111111111111']);
      assert.deepEqual(data.dismissed_pin_ids, ['222222222222', '333333333333']);
      assert.equal(crossoverCache.get(buildFolderCacheKey(55, 1)), undefined, 'Bulk dismiss must evict folder cache');
      assert.equal(queries.some((q) => /workspace_watchlist|stage\s*=\s*'discarded'/i.test(q)), false, 'Must NEVER touch watchlist or globally discard');
    });

    // Single DELETE must also skip active-search pin cleanly
    const singleSkip = await removeCampaignTrackedPin(sql, { folderId: 55, workspaceId: 1, pinId: '111111111111' });
    assert.deepEqual([singleSkip.dismissed_count, singleSkip.active_search_skipped_count], [0, 1]);

    // Direct bulk helper call check (1 active-search skipped, 1 eligible dismissed)
    const directRes = await bulkDismissCampaignTrackedPins(sql, { folderId: 55, workspaceId: 1, pinIds: ['111111111111', '222222222222'] });
    assert.deepEqual([directRes.active_search_skipped_count, directRes.dismissed_count], [1, 1]);

    // Client auto-step-back, [B5] reactive bus emission & non-mutation of frozen rows
    const fetchedUrls = [];
    const dismissBusEvents = [];
    const rig = bootFoldersStudio('55', async (url, opts = {}) => {
      const u = String(url);
      fetchedUrls.push(`${opts.method || 'GET'} ${u}`);
      if (u.includes('/tracked-pins/dismiss')) {
        return makeJsonRes({ success: true, dismissed_count: 1, dismissed_pin_ids: ['222222222222'], active_search_skipped_count: 1, active_search_skipped_pin_ids: ['111111111111'] });
      }
      return makeJsonRes({
        success: true,
        crossover: {
          _crossover_schema_v: 10, summary: { total_unique_pins: 24 },
          pagination: { page: 1, page_size: 10, total: 24, total_filtered: 24, total_pages: 3, has_prev: false, has_next: true },
          all_pins: [{ pin_id: '111111111111', title: 'Page 1 Pin' }]
        }
      });
    });
    rig.win.dispatchEvent = (ev) => dismissBusEvents.push(ev);
    const ui = rig.appInstance;
    const toasts = [];
    ui.showToast = (m, t) => toasts.push({ m, t });
    ui._crossoverBooted = true;
    ui.currentPage = 2;
    ui.crossoverData = { all_pins: Object.freeze([Object.freeze({ pin_id: '222222222222' })]) };
    ui.selectedStudioPinIds = ['111111111111', '222222222222'];
    await ui.dismissSelectedCampaignPins();
    assert.deepEqual(Array.from(ui.selectedStudioPinIds), ['111111111111'], 'Must strip dismissed pin IDs while keeping skipped IDs in external state');
    assert.equal(ui.currentPage, 1, 'Must auto-step back to page 1 when dismissing empties page 2');
    assert.ok(fetchedUrls.some((u) => u.includes('/crossover') && u.includes('page=1')));
    assert.ok(toasts.some((t) => /Dismissed 1 pin\(s\); skipped 1 active search/i.test(t.m)));
    assert.ok(dismissBusEvents.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '55'), 'dismissSelectedCampaignPins must emit pae:campaign-counts-updated');
  });
});

describe('74. Pillar 2C — Unified Hydrated Pin Graph Seeds, Header First-Paint Disabled, Bootstrap Invalidation & Taxonomy Seam', () => {
  it('hydrates queued manual seeds, auto-upgrades crawled manual seeds, normalizes seed: prefix, badges auto vs manual, and preserves pin_graph_seeds_count on GET /api/folders/:id', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 88, workspace_id: 1, source_cluster_id: 512, name: 'Seeds Camp', metadata: {}, pin_graph_seeds_count: 3, newborn_crawl_enabled: false }];
      if (/WITH scoped_folders AS/i.test(q) && /unified_seeds/i.test(q)) {
        return [
          { seed_pin_id: '900000000001', source_type: 'manual', status: 'queued', depth: 1, is_manual: true, is_auto: false, can_remove: true, seed_origin: 'manual', title: 'Queued Manual Seed With Full Metadata', clean_domain: 'queuedsite.com', image_url: 'https://i.pinimg.com/736x/a/b/c/q1.jpg', save_count: 1450, daily_save_velocity: 28, last_crawled_at: null },
          { seed_pin_id: '900000000002', source_type: 'manual', status: 'crawled', depth: 1, is_manual: true, is_auto: true, can_remove: true, seed_origin: 'manual', title: 'Manual Seed Auto-Upgraded To Crawled', clean_domain: 'upgraded.com', image_url: 'https://i.pinimg.com/736x/a/b/c/q2.jpg', save_count: 3200, daily_save_velocity: 55, last_crawled_at: '2026-12-10T00:00:00Z' },
          { seed_pin_id: '900000000003', source_type: 'auto', status: 'crawled', depth: 1, is_manual: false, is_auto: true, can_remove: false, seed_origin: 'auto', title: 'Auto Cluster Seed', clean_domain: 'autosite.com', image_url: 'https://i.pinimg.com/736x/a/b/c/q3.jpg', save_count: 980, daily_save_velocity: 12, last_crawled_at: '2026-12-11T00:00:00Z' }
        ];
      }
      return [];
    });

    const seeds = await listCampaignPinGraphSeeds(sql, { folderId: 88, workspaceId: 1 });
    assert.deepEqual([seeds.length, seeds[0].title, seeds[0].save_count, seeds[0].daily_save_velocity, seeds[0].can_remove], [3, 'Queued Manual Seed With Full Metadata', 1450, 28, true]);
    assert.deepEqual([seeds[1].status, seeds[2].is_manual, seeds[2].can_remove], ['crawled', false, false]);

    // Verify Fastify FOLDER_DETAIL_200_SCHEMA preserves pin_graph_seeds_count & newborn_crawl_enabled
    await withApp(sql, async (app) => {
      const detailRes = await app.inject({ method: 'GET', url: '/api/folders/88', headers: WS_HEADERS });
      assert.equal(detailRes.statusCode, 200);
      assert.deepEqual([detailRes.json().folder.pin_graph_seeds_count, detailRes.json().folder.newborn_crawl_enabled, detailRes.json().folder.source_cluster_id], [3, false, 512]);
      assert.equal('items' in detailRes.json().folder, false, 'GET /api/folders/:id must omit folder.items');
      // Verify Campaign Taxonomy strict boolean validation (400 on invalid include_related)
      assert.equal((await app.inject({ method: 'GET', url: '/api/folders/88/taxonomy?include_related=maybe', headers: WS_HEADERS })).statusCode, 400);
    });
  });

  it('renders Hunt Newborn Now disabled at SSR first paint across all 6 sub-pages and invalidates client bootstrap before /campaigns redirect on delete', async () => {
    const bootStore = {
      workspaceId: 1,
      ssrBootstrap: {
        v: 1, workspace_id: 1,
        slices: { folders: { folders: [{ id: 88, name: 'Disabled Newborn Camp', newborn_crawl_enabled: false, pin_graph_seeds_count: 5 }] } }
      }
    };

    requestContextStorage.run(bootStore, () => {
      for (const [room, mode] of [['crossover', 'spa'], ['taxonomy', 'spa'], ['keywords', 'ssr'], ['newborn', 'ssr'], ['creators', 'ssr'], ['domains', 'ssr']]) {
        const html = renderCampaignWorkspaceHeader({ activeRoom: room, folderId: '88', mode });
        assert.match(html, /disabled[\s\S]*?Hunt Newborn Now/i, `[${room}/${mode}] Hunt Newborn Now must emit literal disabled attribute at SSR first paint`);
        assert.ok(html.includes('Newborn discovery crawl is disabled for this campaign'), `[${room}/${mode}] Must expose clear disabled guidance`);
      }
    });

    // Verify both SPA executeDeleteFolder and shared window.PAE.confirmDeleteFolder invalidate bootstrap BEFORE redirect
    const events = [];
    const rig = bootFoldersStudio('88', async () => makeJsonRes({ success: true }));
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

  it('uses Kernel 1 5-surface membership with campaign_dismissed_pins, Kernel 2 pin_status = live, no is_repin exclusion, and rethrows PG 42703 in crossover', async () => {
    const readSql = createMockSql(() => []);
    await queryFoldersListWithCounts(readSql, { projectId: 1, wid: 1 });
    await querySingleFolderWithCounts(readSql, { fid: 88, wid: 1 });
    for (const c of readSql.calls) {
      assert.match(c.sql, /campaign_dismissed_pins\s+cdp/i, 'Must filter dismissed pins via campaign_dismissed_pins');
      assert.equal(/COALESCE\(ump\.is_repin,\s*FALSE\)\s*=\s*FALSE/i.test(c.sql), false, 'Kernel 1 Global Repin Liberation must omit is_repin exclusion');
      assert.match(c.sql, /FROM\s+workspace_newborn_pins\s+wnp/i);
      assert.match(c.sql, /JOIN\s+keyword_serp_positions\s+ksp/i);
      assert.match(c.sql, /FROM\s+campaign_tracked_pins\s+ctp/i);
      assert.match(c.sql, /ump\.pin_status\s*=\s*'live'/i, 'Must enforce Kernel 2 live-pin predicate');
    }
    assert.match(readSql.calls[0].sql, /LIMIT\s+3[\s\S]*AS\s+keywords_preview/i, 'keywords_preview SQL must cap to LIMIT 3');
    const pgErr = Object.assign(new Error('column does not exist'), { code: '42703' });
    for (const failRe of [/FROM pins_daily_metrics m/i, /FROM competitor_profiles cp/i, /creator_attribution/i]) {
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

  it('[B5] binds @pae:campaign-counts-updated.window, prefers activeFolder.header_counts, locks cross-campaign bleed, and emits counts on keyword mutations', async () => {
    const hdrHtml = renderCampaignWorkspaceHeader({ activeRoom: 'keywords', folderId: '42' });
    assert.ok(hdrHtml.includes('@pae:campaign-counts-updated.window='), 'Campaign header must listen for pae:campaign-counts-updated');
    assert.ok(hdrHtml.includes('activeFolder?.header_counts?.keyword_count'), 'Campaign header must prefer canonical activeFolder.header_counts');

    const dispatched = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/campaigns/42/keywords',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        if (u.startsWith('/api/keywords/intake') && method === 'POST') return makeJsonRes({ success: true, keywords: [{ id: 101, keyword: 'new kw' }] });
        if (u.startsWith('/api/folders/42/items') && method === 'DELETE') return makeJsonRes({ success: true });
        if (u.startsWith('/api/folders/99/items') && method === 'POST') return makeJsonRes({ success: true });
        if (u.startsWith('/api/keywords') && method === 'GET') return makeJsonRes({ success: true, keywords: [{ id: 101, keyword: 'new kw' }, { id: 102, keyword: 'second kw' }] });
        if (u.startsWith('/api/folders?lite=true')) return makeJsonRes({ success: true, folders: [{ id: 42, name: 'Camp 42', header_counts: { keyword_count: 2 } }, { id: 99, name: 'Camp 99', header_counts: { keyword_count: 8 } }] });
        return makeJsonRes({ success: true });
      }
    });
    rig.win.dispatchEvent = (ev) => dispatched.push(ev);
    rig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
    rig.win.__PAE_SSR_BOOTSTRAP__ = { v: 1, workspace_id: 1, slices: { folders: { folders: [{ id: 42, keyword_count: 1 }] } } };

    const kwApp = rig.appInstance;
    kwApp.activeFolderId = 42;
    kwApp.folders = [{ id: 42, name: 'Camp 42', keyword_count: 1, header_counts: { keyword_count: 1 } }];
    kwApp.confirmAction = async () => true;
    kwApp.intakeForm.folder_id = '42';
    kwApp.intakeForm.keywordsText = 'new kw';
    await kwApp.submitKeywordIntake();
    assert.equal(rig.win.PAE.getBootstrapSlice('folders'), null, 'Intake must invalidate folders bootstrap slice');
    assert.ok(dispatched.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '42'), 'Intake must emit pae:campaign-counts-updated');

    // Cross-campaign lock on Campaign Header (folder 42 rejects folder 99 events, accepts folder 42)
    const camp42Ctx = { activeFolderId: 42, activeFolder: { id: 42, keyword_count: 2, header_counts: { keyword_count: 2 } }, foldersList: [{ id: 42, keyword_count: 2 }] };
    assert.equal(rig.win.PAE.applyCampaignCountsEvent(camp42Ctx, { folder_id: 99, header_counts: { keyword_count: 999 } }), false);
    assert.equal(camp42Ctx.activeFolder.header_counts.keyword_count, 2, 'Mismatched folder_id must NEVER bleed into active campaign header');
    assert.equal(rig.win.PAE.applyCampaignCountsEvent(camp42Ctx, { folder_id: 42, header_counts: { keyword_count: 5 } }), true);
    assert.equal(camp42Ctx.activeFolder.header_counts.keyword_count, 5);
    assert.equal(camp42Ctx.foldersList[0].keyword_count, 5);

    dispatched.length = 0;
    kwApp.selectedKeywordIds = [101];
    await kwApp.bulkRemoveFromActiveFolder();
    assert.ok(dispatched.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '42'), 'Bulk folder item delete must emit event');

    dispatched.length = 0;
    kwApp.selectedKeywordIds = [102];
    kwApp.bulkTargetFolderId = '99';
    await kwApp.commitBulkFolder();
    assert.ok(dispatched.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '99'), 'Bulk folder assignment must emit event for target folder');

    const pruneBus = [];
    const pruneRig = bootFoldersStudio('42', async (url) => {
      if (String(url).includes('/prune-pins')) return makeJsonRes({ success: true, pruned_count: 3 });
      return makeJsonRes({ success: true, folder: { id: 42, header_counts: { unique_pins_count: 15 } } });
    });
    pruneRig.win.dispatchEvent = (ev) => pruneBus.push(ev);
    pruneRig.appInstance.confirmAction = async () => true;
    pruneRig.appInstance.prunePreviewResult = { candidates_count: 3 };
    await pruneRig.appInstance.executePrune();
    assert.ok(pruneBus.some((e) => e.type === 'pae:campaign-counts-updated' && String(e.detail?.folder_id) === '42'), 'executePrune must emit pae:campaign-counts-updated');
  });
});
