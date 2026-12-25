/**
 * tests/21-phase-d-campaign-matrix.test.mjs
 *
 * Pure behavioral regression & contract test suite for Campaign Overview Matrix (v10):
 * 1. Clone dedup, retired duplicate N-gram omission, server-side query slicing (< 65 KiB wire lock) & 3d window validation
 * 2. Fail-closed Day-1, shared-pin, degraded, `wnp.first_seen_at`, non-shared elapsed window, zero `?? 1` & scoped `folderTrendsCache`
 * 3. `_crossover_schema_v === 10`, deflated crossover contract, canonical `'Standard Image'`/`'Uploaded by user'` hygiene & 4-file SERP Studio sync
 * 4. Client-server clickable visual-tag chip filtering, Taxonomy Pairs & Triplets callout, WAI-ARIA tablist & `cooldown_cached` via Alpine VM
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import {
  parseCrossoverQueryOptions,
  sliceFolderCrossoverResponse
} from '../src/modules/keywords/folders-crossover-query.mjs';
import {
  queryAggregatedFolderPins,
  queryAnchoredPinWindowMetrics
} from '../src/modules/keywords/folders-crossover-sql.mjs';
import { buildCrossoverSqlFilterWhere } from '../src/modules/keywords/folders-crossover-page-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import { resolveTaxonomyPinProvenance } from '../src/modules/keywords/campaign-taxonomy-helpers.mjs';
import { buildPreparedSerpPins } from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { calculateKeywordIntelligenceSummary } from '../src/modules/keywords/analytics.mjs';
import {
  trendsCache,
  invalidateFolderCache,
  crossoverCache,
  buildFolderCacheKey
} from '../src/lib/cache-registry.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

describe('21. Phase D — Deflated v10 Overview Matrix, Clone Dedup & Server Query Slicing', () => {
  it('deduplicates creative clones, omits retired tag_pairs/tag_triplets, enforces strict 24h/3d/all windows, and stays < 65 KiB on 200-pin slices', async () => {
    const cloneMatrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 1, workspace_id: 1, name: 'Casseroles', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'casserole' }],
      totalKeywords: 1,
      pinRows: [
        { pin_id: '9001', title: "Dolly Parton's 5-Ingredient Casserole", domain: 'theferventmama.com', image_url: 'https://i.pinimg.com/736x/aa/bb/cc/clone_aaa11111.jpg', image_signature: 'sig_clone_a', save_count: 800, daily_save_velocity: 70, visual_annotations: ['Crockpot Dish', 'Bake Casserole', 'Potluck Supper'], rankings: [{ keyword_id: 1, keyword: 'casserole', rank_position: 1, is_displaced: false }] },
        { pin_id: '9002', title: "Dolly Parton's 5-Ingredient Casserole", domain: 'theferventmama.com', image_url: 'https://i.pinimg.com/736x/dd/ee/ff/clone_bbb22222.jpg', image_signature: 'sig_clone_b', save_count: 734, daily_save_velocity: 64, visual_annotations: ['Crockpot Dish', 'Bake Casserole', 'Potluck Supper'], rankings: [{ keyword_id: 1, keyword: 'casserole', rank_position: 2, is_displaced: false }] },
        { pin_id: '9003', title: 'Same Image Clone Casserole', domain: 'otherblog.com', image_url: 'https://i.pinimg.com/736x/aa/bb/cc/clone_aaa11111.jpg', image_signature: 'sig_clone_a', save_count: 200, daily_save_velocity: 10, visual_annotations: ['Crockpot Dish'], rankings: [{ keyword_id: 1, keyword: 'casserole', rank_position: 3, is_displaced: false }] }
      ],
      displacedRows: [], repinWindowRows: [], workspaceId: 1, sqlSummary: { total_unique_pins: 3, unique_creative_pins_count: 2, active_pins_count: 3, vault_pins_count: 0 }
    });
    assert.equal(cloneMatrix._crossover_schema_v, 10);
    assert.equal(cloneMatrix.summary.unique_creative_pins_count, 2);
    assert.equal('tag_pairs' in cloneMatrix, false, 'v10 matrix must omit retired tag_pairs');
    assert.equal('tag_triplets' in cloneMatrix, false, 'v10 matrix must omit retired tag_triplets');

    for (const retired of ['5d', '7d', '10d', '15d', '30d']) {
      assert.throws(() => parseCrossoverQueryOptions({ window: retired }), (err) => err?.status === 400);
    }

    const scalePinRows = Array.from({ length: 25 }, (_, i) => ({
      pin_id: String(800000000000 + i), title: `Casserole Idea ${i + 1}`, domain: `site-${i % 10}.com`,
      image_url: `https://i.pinimg.com/736x/aa/bb/cc/scale_${i}.jpg`, save_count: 100 + i * 5,
      daily_save_velocity: i % 40, gains_3d: (i % 40) * 3,
      visual_annotations: Array.from({ length: 30 }, (_, t) => `Tag Annotation ${t} Topic ${i % 5}`),
      rankings: [{ keyword_id: 1, keyword: 'casserole', rank_position: (i % 50) + 1, is_displaced: i >= 15 }]
    }));
    const fullSnapshot = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []), folder: { id: 1, workspace_id: 1, name: 'Casseroles', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'casserole' }], totalKeywords: 1,
      pinRows: scalePinRows, displacedRows: [], repinWindowRows: [], workspaceId: 1, sqlFilteredTotal: 200,
      sqlSummary: { total_unique_pins: 200, unique_creative_pins_count: 200, active_pins_count: 120, vault_pins_count: 80, saves_3d_total: 11700, saves_3d_cov: 200, repins_3d_total: 1450, repins_3d_cov: 180, total_saves_all: 119500, total_repins_all: 0 }
    });
    const sliceOpts = parseCrossoverQueryOptions({ page: 1, page_size: 25, window: '3d', sort: 'velocity_desc' });
    const warmRef = sliceFolderCrossoverResponse(fullSnapshot, sliceOpts);
    let sliceMs = Infinity;
    let page1 = warmRef;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      page1 = sliceFolderCrossoverResponse(fullSnapshot, sliceOpts);
      const dt = performance.now() - t0;
      if (dt < sliceMs) sliceMs = dt;
      assert.deepEqual(page1, warmRef);
    }
    const wireBytes = Buffer.byteLength(JSON.stringify({ success: true, crossover: page1 }), 'utf8');
    assert.deepEqual([page1.all_pins.length, page1.pagination.total, page1.pagination.total_pages, page1.summary.multi_window_gains['3d'].saves, page1.summary.multi_window_gains['3d'].repins], [25, 200, 8, 11700, 1450]);
    assert.ok(wireBytes < 65 * 1024, `Default 25-pin v10 slice (${wireBytes} B) must stay strictly < 65 KiB`);
    assert.ok(sliceMs < 150, `Warm slice best-of-5 must stay fast (took ${sliceMs.toFixed(2)}ms, ceiling < 150ms)`);
  });
});

describe('21. Phase D — Fail-Closed Anchoring, Isolation & Cache Registry Scope', () => {
  it('enforces Day-1 NULL, shared-pin post-anchor substitution, fail-closed degraded guard, non-shared elapsed window, zero ?? 1 fallback, and scoped folderTrendsCache', async () => {
    const today = '2026-12-07';
    const basePins = [
      {
        pin_id: '5001', title: 'Shared Day-1 Pin', domain: 'blog-a.com', save_count: 5000, repin_count: 600,
        first_discovered_at: '2026-11-22T00:00:00Z', pin_first_seen_at: '2026-12-07T01:00:00Z', ws_anchor_date: '2026-12-07',
        daily_save_velocity: 300, daily_repin_velocity: 40, delta_saves_24h: 310, delta_repins_24h: 45,
        gains_3d: 600,
        rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 1, is_displaced: false }]
      },
      {
        pin_id: '5002', title: 'Shared Day-3 Pin', domain: 'blog-b.com', save_count: 4200, repin_count: 400,
        first_discovered_at: '2026-11-22T00:00:00Z', pin_first_seen_at: '2026-12-05T02:00:00Z', ws_anchor_date: '2026-12-05',
        daily_save_velocity: 300, daily_repin_velocity: 50, delta_saves_24h: 300, delta_repins_24h: 50,
        gains_3d: 550,
        rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 2, is_displaced: false }]
      },
      {
        pin_id: '5003', title: 'Non-Shared Day-4 Pin', domain: 'blog-c.com', save_count: 800, repin_count: 90,
        first_discovered_at: '2026-12-04T00:00:00Z', pin_first_seen_at: '2026-12-04T00:00:00Z', ws_anchor_date: '2026-12-04',
        daily_save_velocity: 22, daily_repin_velocity: 4, delta_saves_24h: 22, delta_repins_24h: 4,
        gains_3d: 75,
        rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 3, is_displaced: false }]
      }
    ];
    const anchoredMetrics = [
      { pin_id: '5001', distinct_post_anchor_days: 1, post_anchor_span_days: 0, ws_daily_save_velocity: null, ws_delta_saves_24h: null, repins_3d: 50 },
      { pin_id: '5002', distinct_post_anchor_days: 2, post_anchor_span_days: 2, ws_daily_save_velocity: 14.5, ws_delta_saves_24h: 15, ws_daily_repin_velocity: 3, ws_delta_repins_24h: 3, ws_gains_3d: 999, repins_3d: 88 },
      { pin_id: '5003', distinct_post_anchor_days: 4, post_anchor_span_days: 3, ws_gains_3d: 75, repins_3d: 18 }
    ];

    const okMatrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 9, workspace_id: 2, name: 'WS2 Pasta', created_at: '2026-12-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'pasta' }],
      totalKeywords: 1,
      pinRows: basePins, displacedRows: [], repinWindowRows: anchoredMetrics,
      repinWindowDegraded: false, todayUtcDate: today, workspaceId: 2
    });
    const p1 = okMatrix.all_pins.find((p) => p.pin_id === '5001');
    const p2 = okMatrix.all_pins.find((p) => p.pin_id === '5002');
    const p3 = okMatrix.all_pins.find((p) => p.pin_id === '5003');
    for (const f of ['daily_save_velocity', 'effective_velocity', 'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h', 'gains_3d', 'repins_gains_3d']) {
      assert.equal(p1[f], null, `Day-1 shared pin field ${f} must be strictly null`);
    }
    assert.equal(p2.daily_save_velocity, 14.5);
    assert.equal(p2.delta_saves_24h, 15);
    assert.equal(p2.gains_3d, null, 'Day-3 shared pin with span=2 (< 3) must keep gains_3d null');
    assert.equal(p2.repins_gains_3d, null);
    assert.equal(p3.daily_save_velocity, 22);
    assert.equal(p3.gains_3d, 75);
    assert.equal(p3.repins_gains_3d, 18);

    // Degraded query on shared pin must fail closed (NULL), NEVER raw ump=300
    const degMatrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 9, workspace_id: 2, name: 'WS2 Pasta', created_at: '2026-12-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'pasta' }],
      totalKeywords: 1,
      pinRows: [basePins[1]], displacedRows: [], repinWindowRows: [],
      repinWindowDegraded: true, todayUtcDate: today, workspaceId: 2
    });
    assert.equal(degMatrix.degraded, true);
    assert.equal(degMatrix.all_pins[0].daily_save_velocity, null);
    assert.equal(degMatrix.all_pins[0].gains_3d, null);

    // Zero ?? 1 WS1 fallback
    await assert.rejects(
      () => buildFolderCrossoverMatrix({ sql: createMockSql(() => []), folder: { id: 9, name: 'No WS' }, folderKeywords: [], totalKeywords: 0, pinRows: [], displacedRows: [], repinWindowRows: [] }),
      (err) => err?.status === 400
    );

    // Tracked-only (0 keywords) marks degraded on competitor_profiles enrichment error (never cached) and runs 0 domain_facts queries
    const calls = [];
    const trackedOnlySql = createMockSql((q) => {
      calls.push(q);
      if (/FROM combined_pins cp/i.test(q)) {
        return [{ pin_id: '6001', title: 'Tracked Pin', domain: 'freshblog.com', save_count: 50, is_tracked_pin: true, tracked_sources: ['newborn'], is_newborn_tracked: true, rankings: [] }];
      }
      if (/FROM competitor_profiles/i.test(q)) return Promise.reject(new Error('competitor_profiles_down'));
      if (/FROM keyword_folders/i.test(q)) return [{ id: 33, workspace_id: 2, name: 'Tracked Only', metadata: {} }];
      if (/SELECT COUNT\(\*\)::int AS cnt/i.test(q)) return [{ cnt: 1 }];
      return [];
    });
    invalidateFolderCache(33, 2);
    const trackedRes = await calculateFolderCrossover(trackedOnlySql, 33, { workspaceId: 2, refresh: true });
    assert.equal(trackedRes._crossover_schema_v, 10);
    assert.equal(trackedRes.degraded, true, 'DB enrichment error must mark payload degraded=true');
    assert.equal(crossoverCache.get(buildFolderCacheKey(33, 2)), undefined, 'Degraded payload must NEVER be cached');
    assert.equal(calls.some((q) => /FROM domain_facts/i.test(q)), false, 'Must omit dead domain_facts SQL query');
    assert.equal(calls.some((q) => /FROM keyword_expansions ke/i.test(q)), false, 'Must omit dead queryFolderCapsules SQL query');
    assert.ok(calls.some((q) => /ump\.is_video,\s*ump\.is_carousel,\s*ump\.is_product,\s*ump\.is_linkless/i.test(q)));

    // Canonical trendsCache survives folder-scoped invalidation (seasonality wave retired from crossover wire)
    trendsCache.set('crockpot dinner_US', { counts_52_weeks: Array.from({ length: 52 }, (_, i) => 10 + i) });
    invalidateFolderCache(33, 2);
    assert.ok(trendsCache.get('crockpot dinner_US'));
    invalidateFolderCache(null, 2);
    assert.ok(trendsCache.get('crockpot dinner_US'));
    assert.equal('seasonality' in trackedRes, false, 'Retired seasonality must be omitted from crossover response');
    assert.equal('keyword_counts' in (trackedRes.summary || {}), false, 'Decoupled keyword_counts must be omitted from crossover summary');
    trendsCache.delete('crockpot dinner_US');
    assert.equal(trendsCache.get('crockpot dinner_US'), undefined);
  });
});

describe('21. Phase D — VM Client-Server Parity, Format/Linkless Hygiene & SERP Studio Sync', () => {
  it('verifies v10 schema contract, Taxonomy Pairs callout, Alpine bindings, WAI-ARIA tablist, clickable visual-tag filtering, and cooldown_cached toast', async () => {
    const matrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 42, workspace_id: 1, name: 'Dinner Ideas', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'crockpot dinner' }],
      totalKeywords: 1,
      pinRows: [
        { pin_id: '8001', title: 'Creamy Garlic Potatoes Bake', domain: 'site-a.com', image_url: 'https://i.pinimg.com/736x/11/22/33/img_alpha1111.jpg', save_count: 900, daily_save_velocity: 45, creation_method: 'pin_scheduling', format: 'ORGANIC PIN', visual_annotations: ['Easy Crockpot Potatoes For Dinner', 'Chocolate Chip Cookies', 'Garlic Chives Sauce', 'Garlic Potatoes'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 1, is_displaced: false }] },
        { pin_id: '8002', title: 'Slow Cooker Garlic Potatoes', domain: 'site-b.com', image_url: 'https://i.pinimg.com/736x/44/55/66/img_beta22222.jpg', save_count: 850, daily_save_velocity: 38, is_video: true, visual_annotations: ['Easy Crockpot Potatoes For Dinner', 'Chocolate Chip Cookies', 'Garlic Chives Sauce', 'Garlic Potatoes'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 2, is_displaced: false }] },
        { pin_id: '8003', title: 'Creamy Garlic Potatoes Bake', domain: 'site-a.com', image_url: 'https://i.pinimg.com/736x/77/88/99/img_clone3333.jpg', save_count: 400, daily_save_velocity: 12, is_linkless: false, visual_annotations: ['Easy Crockpot Potatoes For Dinner', 'Chocolate Chip Cookies', 'Garlic Chives Sauce', 'Garlic Potatoes'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 3, is_displaced: false }] },
        { pin_id: '8004', title: 'Uploaded Linkless Dinner', domain: '', is_linkless: true, image_url: 'https://i.pinimg.com/736x/aa/bb/cc/img_linkless44.jpg', save_count: 250, daily_save_velocity: 5, creation_method: 'PIN_SCHEDULING', format: 'ORGANIC PIN', visual_annotations: ['Crockpot Meals'], rankings: [{ keyword_id: 1, keyword: 'crockpot dinner', rank_position: 4, is_displaced: false }] }
      ],
      displacedRows: [],
      repinWindowRows: [],
      workspaceId: 1
    });

    assert.equal(matrix._crossover_schema_v, 10);
    assert.equal(matrix.dominant_colors, undefined, 'dominant_colors must be purged from crossover payload');
    for (const removedKey of ['tag_pairs', 'tag_triplets', 'tag_bridges', 'guided_pivots', 'topic_cluster_blueprint', 'pulse_analytics', 'seasonality']) {
      assert.equal(removedKey in matrix, false, `Deflated crossover v10 must omit ${removedKey}`);
    }
    assert.equal('keyword_counts' in matrix.summary, false, 'Crossover v10 summary must omit decoupled keyword_counts');
    for (const keptKey of ['folder', 'summary', 'all_pins', 'top_creators']) {
      assert.equal(keptKey in matrix, true, `Crossover v10 must preserve ${keptKey}`);
    }
    for (const pin of matrix.all_pins) {
      for (const removedPinKey of ['raw_title', 'canonical_tags', 'bridge_tags', '_raw_title', '_canonical_tags', 'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d']) {
        assert.equal(removedPinKey in pin, false, `Crossover v10 wire pin must omit ${removedPinKey}`);
      }
    }
    assert.equal(matrix.all_pins.find((p) => p.pin_id === '8001').format, 'Standard Image');
    assert.equal(matrix.all_pins.find((p) => p.pin_id === '8002').format, 'Video Pin');
    assert.equal(matrix.all_pins.find((p) => p.pin_id === '8004').format, 'Standard Image');
    assert.equal(/ORGANIC PIN|PIN_SCHEDULING/i.test(JSON.stringify(matrix.all_pins.map((p) => p.format))), false);

    const html = getCampaignFoldersPageHtml('42', 'crossover');
    assert.ok(html.includes('role="tablist"') && html.includes('role="tab"') && html.includes(':aria-selected') && html.includes('focus-visible:ring-2'));
    assert.ok(html.includes("onHeaderTabClick($event, 'taxonomy')") && html.includes('formatPinCreationMethod('));
    assert.equal(html.includes('/taxonomy?tab=pairs'), false, 'Campaign Overview omits retired middle Winning Tag Pairs promo banner');
    assert.ok(html.includes('24h &amp; 3d windows'), 'Stale 7d copy must be updated to 24h & 3d windows');
    assert.equal(html.includes('24h &amp; 7d'), false, 'Stale 24h & 7d copy must be absent');
    assert.equal(html.includes("sp.format || 'Standard Image'"), false, 'Campaign pin row must omit Standard Image pill clutter');
    assert.equal(html.includes('sp.aspect_ratio'), false, 'Campaign pin row must omit aspect_ratio pill clutter');
    assert.equal(html.includes('dominant_colors'), false);
    assert.equal(html.includes("|| 'direct'"), false);

    const toasts = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('42', 'crossover')",
      pathname: '/campaigns/42',
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/crossover')) {
          const qs = u.includes('?') ? new URLSearchParams(u.slice(u.indexOf('?') + 1)) : new URLSearchParams();
          const opts = parseCrossoverQueryOptions(qs);
          const matched = opts.tags.length > 0 ? matrix.all_pins.filter((p) => (p.visual_annotations || []).some((v) => String(v).toLowerCase() === opts.tags[0].toLowerCase())) : matrix.all_pins;
          const sliced = sliceFolderCrossoverResponse({ ...matrix, all_pins: matched, _sql_filtered_total: matched.length }, opts);
          return new Response(JSON.stringify({ success: true, crossover: { ...sliced, cooldown_cached: qs.get('refresh') === 'true' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ success: true, folder: matrix.folder, items: [], seeds: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const app = rig.appInstance;
    app.showToast = (msg, type) => toasts.push({ msg, type });

    await app.loadActiveFolder(true);
    assert.ok(toasts.some((t) => /cooldown/i.test(t.msg)), 'loadActiveFolder(true) must detect cdata.crossover.cooldown_cached');

    // Dead client-side pinMatchesMatrixItem fallback is retired; server tag chip filter pushes down into SQL
    assert.equal(app.pinMatchesMatrixItem, undefined, 'Dead client-side pinMatchesMatrixItem fallback must be deleted');
    assert.equal(app.filteredPinsList, undefined, 'Dead client-side filteredPinsList fallback must be deleted');

    const tagWhereSql = createMockSql(() => []);
    await tagWhereSql`SELECT 1 FROM base_pins bp WHERE ${buildCrossoverSqlFilterWhere(tagWhereSql, parseCrossoverQueryOptions({ tag: 'Easy Crockpot Potatoes For Dinner', tag_mode: 'anchors' }))}`;
    assert.match(tagWhereSql.calls[0].sql, /jsonb_array_elements\(bp\.visual_annotations\)/i, 'Anchor tag filter must push down into SQL');

    app.applyMatrixFilter({ tag: 'Easy Crockpot Potatoes For Dinner', raw_tag: 'Easy Crockpot Potatoes For Dinner' }, 'anchors');
    await app.fetchCrossoverPage({ resetPage: true });
    assert.equal(app.totalFilteredPins(), 3);
    app.clearMatrixFilter();
    await app.fetchCrossoverPage({ resetPage: true });
    assert.equal(app.totalFilteredPins(), 4);

    assertAlpineTemplateBindings({
      html,
      appInstance: app,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'campaign-folders-phase-d'
    });
  });

  it('verifies canonical /crossover vs retired 404 /raw-visual-crossover and 4-file SERP Studio STANDARD IMAGE sync', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner', metadata: {} }];
      if (/FROM keyword_folder_items i/i.test(q)) return [];
      if (/SELECT COUNT\(\*\)::int AS cnt/i.test(q)) return [{ cnt: 0 }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const okRes = await app.inject({ method: 'GET', url: '/api/folders/12/crossover?refresh=true', headers: WS_HEADERS(1) });
      assert.equal(okRes.statusCode, 200);
      const emptyCross = okRes.json().crossover;
      assert.equal(emptyCross._crossover_schema_v, 10);
      assert.ok(emptyCross.pagination && emptyCross.pagination.page === 1 && emptyCross.pagination.page_size === 10);
      for (const removedKey of ['tag_pairs', 'tag_triplets', 'tag_bridges', 'guided_pivots', 'topic_cluster_blueprint', 'pulse_analytics']) {
        assert.equal(removedKey in emptyCross, false, `Empty-folder crossover v10 must omit ${removedKey}`);
      }

      const retiredRes = await app.inject({ method: 'GET', url: '/api/folders/12/raw-visual-crossover', headers: WS_HEADERS(1) });
      assert.equal(retiredRes.statusCode, 404);
      assert.equal(retiredRes.json().success, false);
    } finally {
      await app.close();
    }

    const serp = buildPreparedSerpPins({
      rawResults: [{ id: '991000000001', type: 'pin', title: 'Simple Pasta', domain: 'blog.com', save_count: 100 }],
      keywordText: 'pasta', targetCount: 10, excludeBoardsAndSuggestions: true, excludePromoted: true, excludeIgnoredPins: true,
      ignoredPinSet: new Set(), existingDisplacedMap: new Map(), immediateMap: new Map(), baselineMap: new Map(),
      baselineSnapshotDate: null, globalSavesMap: new Map(), globalRepinsMap: new Map()
    });
    assert.equal(serp.preparedPins[0].metadata.format, 'STANDARD IMAGE');

    const summary = calculateKeywordIntelligenceSummary([
      { pin_id: '1', rank_position: 1, save_count: 50, metadata: { format: 'STANDARD IMAGE' } },
      { pin_id: '2', rank_position: 2, save_count: 50, metadata: { format: 'ORGANIC PIN' } },
      { pin_id: '3', rank_position: 3, save_count: 50, metadata: { format: 'VIDEO PIN' } }
    ]);
    assert.equal(summary.formats.organic_pct, 67);
    assert.equal(summary.formats.video_pct, 33);

    const kwHtml = getKeywordsPageHtml();
    assert.ok(kwHtml.includes('<option value="STANDARD IMAGE">Standard Image</option>'));
    assert.equal(kwHtml.includes('value="ORGANIC PIN"'), false);

    const kwRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()',
      pathname: '/keywords'
    });
    const kwApp = kwRig.appInstance;
    kwApp.selectedKeywordDetails = {
      current_pins: [
        { pin_id: '1', rank_position: 1, metadata: { format: 'STANDARD IMAGE' } },
        { pin_id: '2', rank_position: 2, metadata: {} },
        { pin_id: '3', rank_position: 3, metadata: { format: 'VIDEO PIN' } },
        { pin_id: '4', rank_position: 4, metadata: { format: 'ORGANIC PIN' } }
      ]
    };
    assert.equal(kwApp.rebuildPinCaches, undefined);
    kwApp._recomputePinScopes();
    kwApp.formatFilter = 'STANDARD IMAGE';
    assert.deepEqual(Array.from(kwApp.filteredPins, (p) => p.pin_id), ['1', '2'], 'STANDARD IMAGE filter must match canonical STANDARD IMAGE and unset default without legacy ORGANIC PIN alias');
  });

  it('aligns queryAnchoredPinWindowMetrics unfoldered Newborn provenance with buildCampaignNewbornMatchCteSql', async () => {
    let captured = '';
    const sql = createMockSql((q) => { captured = q; return []; });
    await queryAnchoredPinWindowMetrics(sql, 12, 1);
    assert.ok(/^\s*WITH folder_pins AS\s*\(/i.test(captured), 'Must start with WITH folder_pins AS');
    assert.ok(captured.includes("wnp.metadata ? 'root_seed_query'"), 'Must match metadata root_seed_query');
    assert.ok(captured.includes("wnp.crossover_blueprint ? 'primary_keyword'"), 'Must match crossover_blueprint primary_keyword');
    assert.ok(captured.includes('FROM newborn_run_candidates nrc_cs'), 'Must include newborn_run_candidates provenance');
  });

  it('locks K2 batched UNNEST creator_attribution parity, Dual-SERP Crossover provenance, and Taxonomy resolveTaxonomyPinProvenance', async () => {
    const k1Queries = [];
    const k1Sql = createMockSql((q) => { k1Queries.push(q); return []; });
    await k1Sql`SELECT * FROM (${buildCampaignPinMembershipUnionSql(k1Sql, { fid: 42, wid: 1 })}) u`;
    assert.match(k1Queries[0], /NULLIF\(ksp\.last_known_rank,\s*0\)\s+AS displaced_rank/i);
    assert.match(k1Queries[0], /NULLIF\(ksp\.last_known_guest_rank,\s*0\)\s+AS displaced_guest_rank/i);
    assert.doesNotMatch(k1Queries[0], /COALESCE\s*\(\s*NULLIF\(ksp\.last_known_rank,\s*0\)\s*,\s*NULLIF\(ksp\.last_known_guest_rank/i);
    assert.match(k1Queries[0], /ksp\.auth_last_seen_at/i);
    assert.match(k1Queries[0], /ksp\.guest_last_seen_at/i);

    const aggQueries = [];
    const aggSql = createMockSql((q) => { aggQueries.push(q); return []; });
    await queryAggregatedFolderPins(aggSql, 42, 1);
    assert.match(aggQueries[0], /'last_known_rank',\s*fp\.last_known_rank/i);
    assert.match(aggQueries[0], /'last_known_guest_rank',\s*fp\.last_known_guest_rank/i);
    assert.match(aggQueries[0], /'auth_last_seen_at',\s*fp\.auth_last_seen_at/i);
    assert.match(aggQueries[0], /'guest_last_seen_at',\s*fp\.guest_last_seen_at/i);
    assert.doesNotMatch(aggQueries[0], /COALESCE\(mu\.active_rank_position,\s*mu\.active_guest_rank_position\)/i);

    const unnestCalls = [];
    const attrSql = createMockSql((q, vals) => {
      if (/FROM UNNEST\(/i.test(q)) {
        unnestCalls.push({ q, vals });
        return [
          { username: 'active_owner', creator_attribution: { has_creator_studio: true, profile_status: 'active' } },
          { username: 'personal_user', creator_attribution: { has_creator_studio: false, profile_status: 'personal' } },
          { username: 'gone_404', creator_attribution: { has_creator_studio: false, profile_status: 'removed_404' } },
          { username: 'unowned_biz', creator_attribution: { has_creator_studio: false, profile_status: 'active' } }
        ];
      }
      return [];
    });
    const mat = await buildFolderCrossoverMatrix({
      sql: attrSql,
      folder: { id: 42, workspace_id: 1, name: 'Dual Provenance', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'pasta' }],
      totalKeywords: 1,
      pinRows: [
        { pin_id: '9101', title: 'Active Owned Auth', domain: 'a.com', creator_username: 'active_owner', save_count: 400, daily_save_velocity: 20, rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: 2, guest_rank_position: 6, is_displaced: false }] },
        { pin_id: '9102', title: 'Active Guest Only', domain: 'b.com', creator_username: 'personal_user', save_count: 300, daily_save_velocity: 15, rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: null, guest_rank_position: 5, is_displaced: false }] },
        { pin_id: '9103', title: 'Vault Guest Only', domain: 'c.com', creator_username: 'gone_404', save_count: 200, daily_save_velocity: 5, rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: 9, guest_last_seen_at: '2026-12-01T00:00:00Z', is_displaced: true }] },
        { pin_id: '9104', title: 'Vault Dual Ranks', domain: 'd.com', creator_username: 'unowned_biz', save_count: 150, daily_save_velocity: 4, rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: null, guest_rank_position: null, last_known_rank: 4, last_known_guest_rank: 11, auth_last_seen_at: '2026-12-01T00:00:00Z', guest_last_seen_at: '2026-12-02T00:00:00Z', is_displaced: true }] },
        { pin_id: '9105', title: 'Vault Timestamp Dual', domain: '', is_linkless: true, creator_username: '', save_count: 120, daily_save_velocity: 1, rankings: [{ keyword_id: 1, keyword: 'pasta', rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null, auth_last_seen_at: '2026-12-01T00:00:00Z', guest_last_seen_at: '2026-12-02T00:00:00Z', is_displaced: true }] }
      ],
      displacedRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(unnestCalls.length, 1, 'Must issue exactly ONE batched K2 UNNEST query (zero N+1)');
    assert.match(unnestCalls[0].q, /competitor_profiles cp_lu/i);
    assert.doesNotMatch(unnestCalls[0].q, /cp_lu\.metadata/i);

    const matById = Object.fromEntries(mat.all_pins.map((p) => [p.pin_id, p]));
    assert.deepEqual(matById['9101'].creator_attribution, { has_creator_studio: true, profile_status: 'active' });
    assert.deepEqual(matById['9102'].creator_attribution, { has_creator_studio: false, profile_status: 'personal' });
    assert.deepEqual(matById['9103'].creator_attribution, { has_creator_studio: false, profile_status: 'removed_404' });
    assert.deepEqual(matById['9104'].creator_attribution, { has_creator_studio: false, profile_status: 'active' });
    assert.deepEqual(matById['9105'].creator_attribution, { has_creator_studio: false, profile_status: null });

    const sliced = sliceFolderCrossoverResponse(mat, parseCrossoverQueryOptions({ page: 1, page_size: 25 }));
    const byId = Object.fromEntries(sliced.all_pins.map((p) => [p.pin_id, p]));
    assert.deepEqual(byId['9101'].creator_attribution, { has_creator_studio: true });
    assert.deepEqual(byId['9102'].creator_attribution, { has_creator_studio: false, profile_status: 'personal' });
    assert.deepEqual(byId['9103'].creator_attribution, { has_creator_studio: false, profile_status: 'removed_404' });
    assert.equal(byId['9104'].creator_attribution, undefined);
    assert.equal(byId['9105'].creator_attribution, undefined);

    assert.deepEqual([byId['9102'].rankings[0].rank_position ?? null, byId['9102'].rankings[0].guest_rank_position, Boolean(byId['9102'].rankings[0].is_displaced)], [null, 5, false]);
    assert.deepEqual([byId['9103'].rankings[0].rank_position ?? null, byId['9103'].rankings[0].last_known_rank ?? null, byId['9103'].rankings[0].last_known_guest_rank, byId['9103'].rankings[0].displaced_origin], [null, null, 9, 'guest_only']);
    assert.deepEqual([byId['9104'].rankings[0].last_known_rank, byId['9104'].rankings[0].last_known_guest_rank, byId['9104'].rankings[0].displaced_origin], [4, 11, 'dual']);
    assert.deepEqual([byId['9105'].rankings[0].last_known_rank ?? null, byId['9105'].rankings[0].last_known_guest_rank ?? null, byId['9105'].rankings[0].displaced_origin], [null, null, 'dual']);

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code, factoryExpr: "foldersApp('42', 'crossover')", pathname: '/campaigns/42'
    });
    const vm = rig.appInstance;
    assert.equal(vm.creatorHref(byId['9101']), '/creators/@active_owner?folder_id=42');
    assert.equal(vm.isExternalHref(vm.creatorHref(byId['9101'])), false);
    for (const extId of ['9102', '9103', '9104']) {
      const expected = `https://www.pinterest.com/${byId[extId].creator_username}/`;
      assert.equal(vm.creatorHref(byId[extId]), expected);
      assert.equal(vm.isExternalHref(vm.creatorHref(byId[extId])), true);
    }

    const tableHtml = getCampaignFoldersPageHtml('42', 'crossover');
    assert.ok(tableHtml.includes('window.PAE.formatVaultRankSummary(rk, { fallbackToOrigin: true })'));
    assert.deepEqual(
      [{ last_known_rank: 9, is_displaced: true }, byId['9103'].rankings[0], byId['9104'].rankings[0], byId['9105'].rankings[0]].map((rk) => rig.win.PAE.formatVaultRankSummary(rk, { fallbackToOrigin: true })),
      ['Was Auth #9', 'Was Guest #9', 'Was Auth #4 · Guest #11', 'Vault · Dual']
    );
    assert.equal(tableHtml.includes('(Vault)'), false);

    assert.deepEqual(
      [
        resolveTaxonomyPinProvenance({ surfaces: ['vault'], displaced_rank: 9 }).surface_badge,
        resolveTaxonomyPinProvenance({ surfaces: ['displaced_vault'], last_known_guest_rank: 7 }).surface_badge,
        resolveTaxonomyPinProvenance({ surfaces: ['displaced_vault'], last_known_rank: 4, last_known_guest_rank: 9 }).surface_badge,
        resolveTaxonomyPinProvenance({ surfaces: ['displaced_vault'], auth_last_seen_at: '2026-12-01T00:00:00Z', guest_last_seen_at: '2026-12-02T00:00:00Z' }).surface_badge,
        resolveTaxonomyPinProvenance({ surfaces: ['displaced_vault'], last_known_guest_rank: 7 }).displaced_origin
      ],
      ['Vault · Was Auth #9', 'Vault · Was Guest #7', 'Vault · Was Auth #4 · Guest #9', 'Vault · Dual', 'guest_only']
    );
  });
});
