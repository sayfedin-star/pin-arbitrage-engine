/**
 * tests/50-phase4-s2b-campaign-taxonomy-6surface.test.mjs
 *
 * PAE V6 Campaign Taxonomy Speed, Lean PG16 Projection, Server TTL Caching,
 * Micro-Leaf Rollup, Single-Load Non-Reactive 12-Col Capsule Rail & Paginated Branch Pins
 * (< 430 LOC, 0 node:fs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { buildUnifiedCategoryTrees, matchesTaxonomyBranch, resolveRowTaxonomyBranch } from '../src/domain/taxonomy-tree.mjs';
import { buildTaxonomyEntrySummary } from '../src/modules/keywords/campaign-taxonomy-sql.mjs';
import { sliceCampaignExplorerRows } from '../src/modules/keywords/campaign-taxonomy-helpers.mjs';
import { campaignTaxonomyCache, campaignTaxonomyPinsCache, invalidateFolderCache } from '../src/lib/cache-registry.mjs';
import { getLeanInterestTaxonomyCacheEntries } from '../src/modules/keywords/trends-cache.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { buildKeywordVisualIntelligenceAndTaxonomy, getCampaignTaxonomyIntelligence, getCampaignTaxonomyPins } from '../src/modules/keywords/campaign-taxonomy-service.mjs';
import { createFolder } from '../src/modules/keywords/folders-crud.mjs';
import { resetPinterestCircuitBreaker, tripPinterestCircuitBreaker } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TWO_WS = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

describe('50A. 12-Col Horizontal Capsule Rail, SSR Budget, Micro-Leaf Rollup & Lean Projection', () => {
  it('purges dominant_colors & 4-col sidebar, serves 12-col capsule rail < 215 KiB, passes Alpine audit & rolls up micro-leaves', async () => {
    const crossover = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 12, workspace_id: 1, name: 'Dinner Ops', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'easy dinner' }], totalKeywords: 1,
      pinRows: [{ pin_id: '900000000101', title: 'Quick Skillet', domain: 'food.example', dominant_color: '#ff0000', save_count: 500, daily_save_velocity: 20, visual_annotations: ['Quick Dinner'], rankings: [{ keyword_id: 1, keyword: 'easy dinner', rank_position: 1, is_displaced: false }] }],
      displacedRows: [], capsuleRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(crossover.dominant_colors, undefined);

    const overviewHtml = getCampaignFoldersPageHtml('12', 'crossover');
    const taxonomyHtml = getCampaignFoldersPageHtml('12', 'taxonomy');
    const taxBytes = Buffer.byteLength(taxonomyHtml, 'utf8');
    assert.ok(taxBytes < 215 * 1024, `/campaigns/:id/taxonomy HTML (${(taxBytes / 1024).toFixed(2)} KiB) must stay < 215 KiB`);
    assert.equal(overviewHtml.includes('dominant_colors') || taxonomyHtml.includes('dominant_colors'), false);
    for (const tok of ['id="campaign-taxonomy-visual-matrix"', ':key="row.key || row.slug"', 'Taxonomy &amp; Intelligence', "switchRoom('taxonomy')", 'Category hierarchy breadcrumb', 'Taxonomy status filter', 'campTaxCapsules', 'campTaxSetBranchPinsSort']) {
      assert.ok(taxonomyHtml.includes(tok), `Expected SSR HTML to contain ${tok}`);
    }
    assert.equal(taxonomyHtml.includes('campTaxTreeMode') || taxonomyHtml.includes('campTaxFlatTreeNodes'), false, '4-col vertical tree sidebar must be removed');

    const app = makeTestApp({ sql: createMockSql((q) => (/FROM workspaces w/i.test(q) ? TWO_WS : [])) });
    try {
      const ssr = await app.inject({ method: 'GET', url: '/campaigns/12/taxonomy', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(ssr.statusCode, 200);
      assert.match(String(ssr.headers['content-type'] || ''), /text\/html/i);
      assert.ok(ssr.body.includes('campaign-taxonomy-visual-matrix'));
    } finally { await app.close(); }

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code, factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy'
    });
    for (const dead of ['campTaxTreeMode', 'campTaxExpandedBranches', 'campTaxFlatTreeNodes', 'taxIsExpanded', 'taxFlattenHierarchy']) {
      assert.equal(dead in rig.appInstance, false, `Dead vertical-tree member ${dead} must be deleted`);
    }
    assertAlpineTemplateBindings({ html: taxonomyHtml, appInstance: rig.appInstance, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'campaign-taxonomy-s2b' });

    // Recursive 1 term · 1 pin micro-leaf rollup + lean dictionaryEntries omission of related_interests / ideas_pivots
    const pinMetrics = new Map([[1, { saves: 500, vel: 25 }], [2, { saves: 600, vel: 15 }], [3, { saves: 300, vel: 8 }], [4, { saves: 400, vel: 10 }], [5, { saves: 200, vel: 4 }]]);
    const built = buildUnifiedCategoryTrees([
      { slug: 'choc-chip', label: 'Choc Chip', taxonomy_status: 'mapped', category_tree: 'Food > Baking > Cookies > Choc Chip', pin_keys: [1, 2], search_volume: 150000 },
      { slug: 'oatmeal', label: 'Oatmeal', taxonomy_status: 'mapped', category_tree: 'Food > Baking > Cookies > Oatmeal', pin_keys: [2, 3], search_volume: 90000 },
      { slug: 'hot-single', label: 'Hot Single', taxonomy_status: 'mapped', category_tree: 'Food > Viral > Hot Single', pin_keys: [1, 2, 3, 4], search_volume: 110000 },
      { slug: 'tiny-leaf', label: 'Tiny Leaf', taxonomy_status: 'mapped', category_tree: 'Food > Obscure > MicroSub > Tiny Leaf', pin_keys: [5], search_volume: 1000 }
    ], { pinMetricsByKey: pinMetrics });
    const food = built.taxonomy_hierarchy.roots.find((r) => r.name === 'Food');
    assert.deepEqual([food.annotation_count, food.pin_count], [4, 5]);
    assert.deepEqual(food.children.map((c) => c.name).sort(), ['Baking', 'Viral']);
    assert.equal(built.taxonomy_hierarchy.top_niches.some((n) => n.name === 'Obscure' || n.name === 'MicroSub'), false);

    const leanCaptured = [];
    const leanSql = createMockSql((q) => {
      leanCaptured.push(q);
      return [{ filter_key: 'choc-chip', payload: { mapped: true, interest_id: '9001', name: 'Choc Chip', search_volume: 150000, seo_breadcrumbs: ['Food', 'Cookies'] }, updated_at: '2026-12-09T02:00:00Z' }];
    });
    const leanMap = await getLeanInterestTaxonomyCacheEntries(leanSql, ['Choc Chip']);
    assert.ok(leanCaptured[0].includes('jsonb_build_object') && !leanCaptured[0].includes('related_interests') && !leanCaptured[0].includes('ideas_pivots'));
    const kwTax = buildKeywordVisualIntelligenceAndTaxonomy({ keyword: { keyword: 'cookies' }, currentPins: [{ pin_id: '101', save_count: 100, daily_save_velocity: 10, visual_annotations: ['Choc Chip'] }], taxonomyMap: leanMap });
    const dict = kwTax.taxonomy_explorer.dictionary_entries['choc-chip'];
    assert.deepEqual([dict.search_volume, 'related_interests' in dict, 'ideas_pivots' in dict], [150000, false, false]);
  });
});

describe('50B. Lean SQL, Server TTL Cache, O(1) Paginated Branch Pins & Zero-Round-Trip Client Store', () => {
  it('enforces lean SQL + pre-deduped regex, caches base & pins state, paginates uncapped counts & runs 0 /taxonomy HTTP calls on drill-down', async () => {
    invalidateFolderCache();
    const capturedSql = [];
    let aggQueries = 0;
    const taxSql = createMockSql((q, vals) => {
      capturedSql.push({ sql: q, vals });
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/FROM keyword_folders/i.test(q)) {
        return (Number(vals[0]) === 12 && Number(vals[1]) === 1)
          ? [{ id: 12, workspace_id: 1, name: 'WS1 Dinner', metadata: { taxonomy_refresh_days: 14, taxonomy_last_synced_at: '2026-12-09T03:00:00Z' } }]
          : [];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS active_serp_count/i.test(q)) return [{ all_count: 18, active_serp_count: 10, vault_count: 3, newborn_count: 4, related_count: 5, keywords_pivots_count: 6 }];
      if (/FROM agg_tags ag/i.test(q)) {
        aggQueries += 1;
        return [
          { slug: 'sheet-pan-dinner', sample_tag: 'Sheet Pan Dinner', pin_count: 8, kw_count: 3, total_saves: 8000, avg_saves: 1000, velocity_sum: 95.5, velocity_avg: 11.9, taxonomy_payload: { mapped: true, interest_id: '9001', search_volume: 210000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] }, taxonomy_updated_at: '2026-12-09T02:00:00Z' },
          { slug: 'bento-lunch', sample_tag: 'Bento Lunch', pin_count: 5, kw_count: 2, total_saves: 4500, avg_saves: 900, velocity_sum: 42.0, velocity_avg: 8.4, taxonomy_payload: { mapped: true, interest_id: '9002', search_volume: 450000, seo_breadcrumbs: ['Food', 'Lunch', 'Bento'] }, taxonomy_updated_at: '2026-12-09T02:00:00Z' },
          { slug: 'unmapped-niche', sample_tag: 'Unmapped Niche', pin_count: 2, kw_count: 1, total_saves: 600, avg_saves: 300, velocity_sum: 12.0, velocity_avg: 6.0, taxonomy_payload: { mapped: false, reason: 'http_404' }, taxonomy_updated_at: '2026-12-09T02:00:00Z' }
        ];
      }
      if (/JOIN capped_pt c/i.test(q)) return [];
      if (/JOIN capped_pt b/i.test(q)) return [{ slug_a: 'bento-lunch', slug_b: 'sheet-pan-dinner', tag_a: 'Bento Lunch', tag_b: 'Sheet Pan Dinner', fa: 5, fb: 8, total_n: 18, pin_count: 4, total_saves: 4000, avg_saves: 1000, velocity_sum: 64.5, velocity_avg: 16.1 }];
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: 180000, interest_id: '9010', taxonomy_payload: { mapped: true, interest_id: '9010', search_volume: 180000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] }, taxonomy_updated_at: '2026-12-09T02:00:00Z' }];
      if (/FROM keyword_expansions ke/i.test(q)) return [{ id: 91, seed_keyword_id: 71, seed_term: 'easy sheet pan dinner', term: 'healthy sheet pan dinner', display_label: 'Healthy Sheet Pan Dinner', source_type: 'ideas_pivot', search_volume: 95000, interest_id: '9011', slug: 'healthy-sheet-pan-dinner', taxonomy_payload: { mapped: true, interest_id: '9011', search_volume: 95000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] }, taxonomy_updated_at: '2026-12-09T02:00:00Z' }];
      if (/SELECT sp\.pin_id, sp\.best_rank AS rank_position/i.test(q)) {
        return [
          { pin_id: '910000000123', rank_position: 2, surfaces: ['active_serp', 'newborn'], title: 'Sheet Pan &amp; Chicken', image_url: 'https://i.pinimg.com/736x/11/22/33.jpg', domain: 'dinner.example', destination_url: 'https://dinner.example/chicken', save_count: 1400, repin_count: 180, daily_save_velocity: 31.5, created_at_pinterest: '2026-12-01T00:00:00Z', visual_annotations: ['Sheet Pan Dinner', 'Bento Lunch'], total_matching: 77 },
          { pin_id: '910000000124', rank_position: 5, surfaces: ['active_serp'], title: 'Sheet Pan Veggies', image_url: 'https://i.pinimg.com/736x/11/22/34.jpg', domain: 'veggies.example', destination_url: 'https://veggies.example/pan', save_count: 2200, repin_count: 210, daily_save_velocity: 18.0, created_at_pinterest: '2026-12-05T00:00:00Z', visual_annotations: ['Sheet Pan Dinner'], total_matching: 77 }
        ];
      }
      return [];
    });

    const app = makeTestApp({ sql: taxSql });
    let outboundCalls = 0;
    try {
      await withMockedGlobalFetch(async () => { outboundCalls++; return okJson({}); }, async () => {
        for (const [m, u] of [['GET', '/api/folders/12/taxonomy'], ['GET', '/api/folders/12/taxonomy/pins?tags=sheet-pan'], ['POST', '/api/folders/12/taxonomy/sync']]) {
          const r404 = await app.inject({ method: m, url: u, headers: H(2), ...(m === 'POST' ? { payload: '{}' } : {}) });
          assert.equal(r404.statusCode, 404, `WS2 must get 404 on ${m} ${u}`);
        }
        assert.equal((await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=invalid_xyz', headers: H(1) })).statusCode, 400);

        for (const surf of ['all', 'active_serp', 'vault', 'newborn', 'related', 'keywords_pivots']) {
          const r = await app.inject({ method: 'GET', url: `/api/folders/12/taxonomy?surface=${surf}`, headers: H(1) });
          assert.equal(r.statusCode, 200, `Surface ${surf} failed: ${r.body}`);
          const j = r.json();
          assert.deepEqual([j.surface, j.dominant_colors, Array.isArray(j.explorer.all_rows)], [surf, undefined, true]);
        }

        const allSqlText = capturedSql.map((c) => c.sql).join('\n');
        assert.ok(allSqlText.includes('SELECT DISTINCT raw_tag FROM raw_pin_tags'), 'Must pre-deduplicate raw_tag BEFORE regex');
        assert.ok(allSqlText.includes('jsonb_build_object'), 'Must project lean taxonomy JSONB');
        assert.equal(/tc\.payload\s+AS\s+taxonomy_payload/i.test(allSqlText), false, 'Must never SELECT raw tc.payload');
        assert.ok(allSqlText.includes('wnp.folder_id IS NULL') && allSqlText.includes('campaign_pin_graph_seeds') && allSqlText.includes('pins_daily_metrics pdm'));

        // Warm cache slicing & include_all=false (0 agg_tags queries)
        const aggWarm = aggQueries;
        const jSorted = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&sort=volume&limit=1&page=1&include_all=false', headers: H(1) })).json();
        assert.deepEqual([aggQueries, jSorted.explorer.total, jSorted.explorer.rows[0].slug, jSorted.explorer.all_rows], [aggWarm, 3, 'bento-lunch', undefined]);
        const jTree = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&tree=Food%20%3E%20Dinner', headers: H(1) })).json();
        assert.deepEqual([aggQueries, jTree.explorer.total, jTree.explorer.rows[0].slug], [aggWarm, 1, 'sheet-pan-dinner']);

        // O(1) tree slug resolution from warm campaignTaxonomyCache + uncapped COUNT(*) OVER() pagination + sort=age
        const jBp = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?surface=all&tree=Food%20%3E%20Dinner&page=2&limit=2&sort=age', headers: H(1) })).json();
        assert.deepEqual([aggQueries, jBp.mode, jBp.total, jBp.page, jBp.limit, jBp.total_pages, jBp.pins.length, jBp.pins[0].title, jBp.pins[0].internal_pin_href], [aggWarm, 'tree', 77, 2, 2, 39, 2, 'Sheet Pan & Chicken', '/pin/910000000123?folder_id=12']);
        const pinSqlLast = capturedSql.filter((c) => /SELECT sp\.pin_id, sp\.best_rank AS rank_position/i.test(c.sql)).pop();
        assert.ok(pinSqlLast.sql.includes('COUNT(*) OVER()::int AS total_matching') && pinSqlLast.sql.includes('ump.created_at_pinterest DESC NULLS LAST') && pinSqlLast.sql.includes('OFFSET'));

        // Warm campaignTaxonomyPinsCache hit + WS1-only folder invalidation + ?refresh=true reload
        campaignTaxonomyCache.set('ws:2:folder:99:tax:all', { ws: 2 });
        campaignTaxonomyPinsCache.set('ws:2:folder:99:taxpins:all:tree:food:s:velocity:p:1:l:48', { ws: 2 });
        const sqlBeforeHit = capturedSql.length;
        const jHit = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?surface=all&tree=Food%20%3E%20Dinner&page=2&limit=2&sort=age', headers: H(1) })).json();
        assert.equal(jHit.total, 77);
        assert.equal(capturedSql.slice(sqlBeforeHit).filter((c) => /SELECT sp\.pin_id/.test(c.sql)).length, 0);

        invalidateFolderCache(12, 1);
        assert.equal(campaignTaxonomyCache.get('ws:1:folder:12:tax:all'), undefined);
        assert.ok(campaignTaxonomyCache.get('ws:2:folder:99:tax:all') && campaignTaxonomyPinsCache.get('ws:2:folder:99:taxpins:all:tree:food:s:velocity:p:1:l:48'));
        const aggBeforeRef = aggQueries;
        await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&refresh=true', headers: H(1) });
        assert.equal(aggQueries, aggBeforeRef + 1);
      });
      assert.equal(outboundCalls, 0);
    } finally { invalidateFolderCache(); await app.close(); }

    // UI VM: single-load WeakMap store, 0 /taxonomy HTTP calls on drill-down/filter/sort/page & uncapped paginated Branch Pins
    const uiCalls = [];
    const manyRows = Array.from({ length: 62 }, (_, i) => ({
      key: `ann:term-${i}`, slug: `term-${i}`, label: i === 0 ? 'Cookie Dough' : (i === 1 ? 'Solo Hack' : (i === 2 ? 'Pending Term' : `Dinner Term ${i}`)),
      source_type: 'annotation', pin_count: 62 - i, kw_count: i % 4, keyword_overlap_count: i % 4,
      daily_save_velocity: i === 0 ? 120 : (62 - i), search_volume: i === 0 ? 500000 : (i === 2 ? null : (i + 1) * 1000),
      taxonomy_status: i === 2 ? 'pending' : 'mapped', is_standalone: i === 1,
      category_tree: i === 1 || i === 2 ? '' : (i % 2 === 0 ? 'Food > Baking > Cookie Recipes' : 'Food > Dinner > Sheet Pan'),
      parent_branch: i === 1 || i === 2 ? '' : (i % 2 === 0 ? 'Food > Baking > Cookie Recipes' : 'Food > Dinner > Sheet Pan')
    }));
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy',
      fetchImpl: async (url) => {
        const u = String(url); uiCalls.push(u);
        if (u.includes('/api/folders/12/taxonomy/pins')) {
          const p = Number(new URL('http://localhost' + u).searchParams.get('page') || 1);
          return okJson({ success: true, total: 77, page: p, limit: 48, total_pages: 2, pins: [{ pin_id: `91000000012${p}`, title: `Cookie Pin P${p}`, save_count: 1400, daily_save_velocity: 31.5, domain: 'cookies.example', destination_url: 'https://cookies.example/p', has_dossier: true }] });
        }
        return okJson({
          success: true, folder_id: 12, surface: 'newborn',
          surface_counts: { all: 18, active_serp: 10, vault: 3, newborn: 4, related: 5, keywords_pivots: 6 },
          telemetry: { total_unique_slugs: 62, mapped_count: 61, unmapped_count: 0, pending_count: 1, standalone_count: 1, taxonomy_refresh_days: 14, effective_taxonomy_refresh_days: 14 },
          taxonomy_hierarchy: {
            roots: [{ path: 'Food', name: 'Food', depth: 0, annotation_count: 60, pin_count: 191, velocity_sum: 420, children: [{ path: 'Food > Baking', name: 'Baking', depth: 1, annotation_count: 30, pin_count: 77, velocity_sum: 210, children: [] }, { path: 'Food > Dinner', name: 'Dinner', depth: 1, annotation_count: 30, pin_count: 114, velocity_sum: 210, children: [] }] }],
            standalone: { key: '__standalone__', annotation_count: 1, pin_count: 5, velocity_sum: 12 }
          },
          category_trees: [], explorer: { total: 62, page: 1, limit: 50, rows: manyRows.slice(0, 50), all_rows: manyRows },
          matrix: { last_updated_at: '2026-12-09T03:00:00Z', pairs: [{ key: 'pair:a||b', label: 'Bento + Sheet Pan', tags: ['Bento', 'Sheet Pan'], pin_count: 4, daily_save_velocity: 64.5, needsRemotePins: true }], triplets: [], bridges: [], modifiers: [] }
        });
      }
    });
    const vm = rig.appInstance;
    vm.activeFolderId = 12;
    vm.campTaxSetSurface('newborn');
    await new Promise((r) => setTimeout(r, 25));
    const countTaxHttp = () => uiCalls.filter((u) => /\/api\/folders\/12\/taxonomy(\?|$)/.test(u)).length;
    assert.equal(countTaxHttp(), 1);
    assert.ok(vm.campTaxExplorerRows[0]._crumbs.length > 0);
    assert.ok(vm.campTaxCapsules.some((c) => c.name === 'Food') && vm.campTaxCapsules.some((c) => c.name === 'Standalone') && vm.campTaxCapsules.some((c) => c.name === 'Pending / Unmapped'));

    const foodCap = vm.campTaxCapsules.find((c) => c.name === 'Food');
    const xForScopeProxy = new Proxy(Object.create(vm), {});
    vm.campTaxClickCapsule.call(xForScopeProxy, foodCap);
    assert.deepEqual(
      [Array.from(xForScopeProxy.campTaxCapsules, (c) => c.name), xForScopeProxy.campTaxExplorerTotal, xForScopeProxy.campTaxBranchPinsBadgeCount()],
      [['Baking', 'Dinner'], 60, 191],
      'Alpine 3 x-for mergeProxies this-rebinding must retain per-instance non-reactive taxonomy store'
    );

    vm.campTaxSelectTree('Food');
    assert.deepEqual([Array.from(vm.campTaxCapsules, (c) => c.name), vm.campTaxBranchPinsBadgeCount()], [['Baking', 'Dinner'], 191]);
    vm.campTaxSelectTree('Food > Baking');
    assert.deepEqual([vm.campTaxBranchPinsBadgeCount(), Array.from(vm.campTaxBreadcrumbs, (b) => b.name)], [77, ['Food', 'Baking']]);
    vm.campTaxJumpToTree('');
    vm.campTaxSetStatusFilter('pending'); assert.equal(vm.campTaxExplorerTotal, 1);
    vm.campTaxSetStatusFilter('all');
    vm.campTaxSearch = 'cookie dough'; vm.campTaxOnSearchInput(); assert.equal(vm.campTaxExplorerTotal, 1);
    vm.campTaxSearch = ''; vm.campTaxOnSearchInput();
    vm.campTaxSort = 'volume'; vm.campTaxOnSortChange(); assert.equal(vm.campTaxExplorerRows[0].slug, 'term-0');
    vm.campTaxSetPage(2); assert.deepEqual([vm.campTaxPage, vm.campTaxExplorerRows.length, countTaxHttp()], [2, 12, 1]);

    vm.campTaxInspectBranchPins('Food > Baking');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([vm.campTaxBranchPinsTotal, vm.campTaxBranchPinsTotalPages, vm.campTaxBranchPins[0].pin_id], [77, 2, '910000000121']);
    vm.campTaxSetBranchPinsPage(2);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([vm.campTaxBranchPinsPage, vm.campTaxBranchPins[0].pin_id], [2, '910000000122']);
    const pinsBeforeBack = uiCalls.filter((u) => u.includes('/taxonomy/pins') && u.includes('tree=')).length;
    vm.campTaxSetBranchPinsPage(1);
    assert.deepEqual([uiCalls.filter((u) => u.includes('/taxonomy/pins') && u.includes('tree=')).length, countTaxHttp()], [pinsBeforeBack, 1]);
  });
});

describe('50C. Per-Campaign taxonomy_refresh_days Cadence & Fleet/Direct Sync Endpoints', () => {
  it('persists taxonomy_refresh_days (null|0|7|14|30) + reset_taxonomy_refresh_days and rejects invalid values with 400', async () => {
    let folderMeta = {};
    const cadSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/UPDATE keyword_folders/i.test(q)) {
        const strip = vals[vals.length - 4] === true;
        const rawPatch = vals[vals.length - 3]?.value ?? vals[vals.length - 3] ?? {};
        const next = { ...folderMeta }; if (strip) delete next.taxonomy_refresh_days;
        folderMeta = { ...next, ...(typeof rawPatch === 'string' ? JSON.parse(rawPatch) : rawPatch) };
        return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: folderMeta, ws_extraction_targets: { taxonomy_refresh_days: 7 } }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: folderMeta, ws_extraction_targets: { taxonomy_refresh_days: 7 } }];
      return [];
    });
    const app = makeTestApp({ sql: cadSql });
    try {
      for (const days of [0, 7, 14, 30]) {
        const r = await app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify({ taxonomy_refresh_days: days }) });
        assert.deepEqual([r.statusCode, r.json().folder.taxonomy_refresh_days, r.json().folder.effective_taxonomy_refresh_days], [200, days, days]);
      }
      const rReset = await app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify({ reset_taxonomy_refresh_days: true }) });
      assert.deepEqual([rReset.statusCode, rReset.json().folder.taxonomy_refresh_days, rReset.json().folder.effective_taxonomy_refresh_days], [200, null, 7]);
      for (const bad of [5, -1, 99, 'daily', true]) {
        assert.equal((await app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify({ taxonomy_refresh_days: bad }) })).statusCode, 400);
      }
    } finally { await app.close(); }
  });

  it('routes POST /api/folders/:id/taxonomy/sync & /api/keywords/:id/taxonomy/sync across fleet (202/503) and direct (200/429)', async () => {
    let wsMode = 'fleet';
    const syncSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: wsMode, extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, id: 71, keyword: 'sheet pan dinner', term: 'sheet pan dinner', workspace_id: 1 }];
      return [];
    });

    const appNoTok = makeTestApp({ sql: syncSql, env: {} });
    let outbound = 0;
    try {
      await withMockedGlobalFetch(async () => { outbound++; return okJson({}); }, async () => {
        for (const url of ['/api/folders/12/taxonomy/sync', '/api/keywords/71/taxonomy/sync']) {
          const r = await appNoTok.inject({ method: 'POST', url, headers: H(1), payload: JSON.stringify({ force_refresh: false }) });
          assert.deepEqual([r.statusCode, r.json().error], [503, 'FLEET_DISPATCH_UNCONFIGURED']);
        }
      });
      assert.equal(outbound, 0);
    } finally { await appNoTok.close(); }

    const ghDispatches = [];
    const appFleet = makeTestApp({ sql: syncSql, env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async (url, init) => {
        const u = String(url); assert.equal(u.includes('pinterest.com'), false);
        ghDispatches.push({ url: u, body: JSON.parse(init.body) }); return new Response(null, { status: 204 });
      }, async () => {
        const rf = await appFleet.inject({ method: 'POST', url: '/api/folders/12/taxonomy/sync', headers: H(1), payload: JSON.stringify({ force_refresh: true, max_terms: 120 }) });
        assert.deepEqual([rf.statusCode, rf.json().workflow, rf.json().mode], [202, 'taxonomy-harvester.yml', 'campaign_sync']);
        const rk = await appFleet.inject({ method: 'POST', url: '/api/keywords/71/taxonomy/sync', headers: H(1), payload: JSON.stringify({ force_refresh: false }) });
        assert.deepEqual([rk.statusCode, rk.json().workflow, rk.json().mode], [202, 'taxonomy-harvester.yml', 'keyword_sync']);
      });
      assert.deepEqual([ghDispatches.length, ghDispatches[0].body.inputs.folder_id, ghDispatches[0].body.inputs.force_refresh, ghDispatches[1].body.inputs.keyword_id], [2, '12', 'true', '71']);
    } finally { await appFleet.close(); }

    wsMode = 'direct';
    const appDirect = makeTestApp({ sql: syncSql, env: {} });
    try {
      resetPinterestCircuitBreaker();
      await tripPinterestCircuitBreaker({}, 'test_rl', 60, 'www');
      const r429f = await appDirect.inject({ method: 'POST', url: '/api/folders/12/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct' }) });
      const r429k = await appDirect.inject({ method: 'POST', url: '/api/keywords/71/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct' }) });
      assert.deepEqual([r429f.statusCode, r429k.statusCode], [429, 429]);
      resetPinterestCircuitBreaker();
      await withMockedGlobalFetch(
        async () => okJson({ resource_response: { data: { id: '9010', name: 'Sheet Pan Dinner', internal_search_count: 180000, seo_breadcrumbs: [{ name: 'Food' }] } } }),
        async () => {
          const r200f = await appDirect.inject({ method: 'POST', url: '/api/folders/12/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct', max_terms: 5 }) });
          const r200k = await appDirect.inject({ method: 'POST', url: '/api/keywords/71/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct', max_terms: 5 }) });
          assert.deepEqual([r200f.statusCode, r200f.json().execution_mode, r200k.statusCode, r200k.json().execution_mode], [200, 'direct', 200, 'direct']);
        }
      );
    } finally { resetPinterestCircuitBreaker(); await appDirect.close(); }
  });

  it('deduplicates overlapping keywords_pivots slugs, badges tracked pins, rethrows 42P01, and defaults taxonomy refresh to 7d', async () => {
    invalidateFolderCache();
    const dedupSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS active_serp_count/i.test(q)) return [{ all_count: 3, active_serp_count: 2, vault_count: 0, newborn_count: 0, related_count: 0, keywords_pivots_count: 2 }];
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: null, interest_id: null }];
      if (/FROM keyword_expansions ke/i.test(q)) {
        return [
          { id: 91, term: 'easy sheet pan dinner', display_label: 'Easy Sheet Pan Dinner', source_type: 'ideas_pivot', slug: 'easy-sheet-pan-dinner', search_volume: 180000, interest_id: '9010', idea_url: 'https://www.pinterest.com/ideas/easy-sheet-pan-dinner/9010/' },
          { id: 92, term: 'healthy sheet pan', display_label: 'Healthy Sheet Pan', source_type: 'ideas_pivot', slug: 'healthy-sheet-pan', search_volume: null, interest_id: null },
          { id: 93, term: 'healthy sheet pan', display_label: 'Healthy Sheet Pan', source_type: 'seo_related_interest', slug: 'healthy-sheet-pan', search_volume: 95000, interest_id: '9011', idea_url: 'https://www.pinterest.com/ideas/healthy-sheet-pan/9011/' }
        ];
      }
      if (/SELECT sp\.pin_id, sp\.best_rank AS rank_position/i.test(q)) return [{ pin_id: '910000000777', rank_position: null, surfaces: ['tracked'], title: 'Tracked Pin', save_count: 200, daily_save_velocity: 10, visual_annotations: ['Dinner'] }];
      return [];
    });

    const kp = await getCampaignTaxonomyIntelligence(dedupSql, 12, { workspaceId: 1, surface: 'keywords_pivots' });
    assert.deepEqual([kp.explorer.total, kp.surface_counts.keywords_pivots], [2, 2]);
    const kwRow = kp.explorer.rows.find((r) => r.slug === 'easy-sheet-pan-dinner');
    const expRow = kp.explorer.rows.find((r) => r.slug === 'healthy-sheet-pan');
    assert.deepEqual([kwRow.key, kwRow.source_type, kwRow.is_tracked_keyword, kwRow.search_volume, kwRow.interest_id], ['kwp:easy-sheet-pan-dinner', 'tracked_keyword', true, 180000, '9010']);
    assert.deepEqual([expRow.key, expRow.search_volume, expRow.interest_id], ['kwp:healthy-sheet-pan', 95000, '9011']);
    assert.equal((await getCampaignTaxonomyPins(dedupSql, 12, { workspaceId: 1, surface: 'all', tags: ['Dinner'] })).pins[0].surface_badge, 'Tracked');

    invalidateFolderCache();
    const pg42Sql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 13, workspace_id: 1, name: 'New Camp', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) throw Object.assign(new Error('missing workspace_settings'), { code: '42P01' });
      return [];
    });
    await assert.rejects(() => getCampaignTaxonomyIntelligence(pg42Sql, 12, { workspaceId: 1 }), { code: '42P01' });
    await assert.rejects(() => createFolder(pg42Sql, { name: 'New Camp', workspaceId: 1, newborn_crawl_enabled: false }), { code: '42P01' });

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy',
      fetchImpl: async () => okJson({ settings: { extraction_targets: { taxonomy_refresh_days: 14 } } })
    });
    const vm = rig.appInstance;
    assert.deepEqual([vm.workspaceSettingsDefaults.default_taxonomy_refresh_days, vm.campTaxTelemetry.effective_taxonomy_refresh_days, vm.getEffectiveTaxonomyRefreshDays(), vm.formatTaxonomyRefreshLabel(null), vm.formatTaxonomyRefreshLabel(0)], [7, 7, 7, 'Every 7d', 'Manual']);
    await vm.fetchWorkspaceSettingsDefaults();
    assert.equal(vm.workspaceSettingsDefaults.default_taxonomy_refresh_days, 14);

    // P1-2: buildTaxonomyEntrySummary honors has_explicit_volume for 0 vs null
    assert.equal(buildTaxonomyEntrySummary('unverified-zero', { mapped: true, interest_id: '701', search_volume: 0, internal_search_count: 0 }).search_volume, null);
    assert.equal(buildTaxonomyEntrySummary('explicit-zero', { mapped: true, interest_id: '702', search_volume: 0, has_explicit_volume: true }).search_volume, 0);

    // P2-1: 1:1 parity across hierarchy capsules, Matching Terms & Branch Pins (self-leaf folding + root-anchored L1)
    assert.equal(matchesTaxonomyBranch('Vehicles > Home Decor > Car Trim', 'Home Decor'), false);
    assert.equal(matchesTaxonomyBranch('Home Decor > Lighting', 'Home Decor'), true);
    assert.equal(vm.taxMatchesBranch('Vehicles > Home Decor > Car Trim', 'Home Decor', false), false);
    const parityRows = [
      { slug: 'lighting', label: 'Lighting', category_tree: 'Home Decor > Lighting', parent_branch: 'Home Decor', taxonomy_status: 'mapped', pin_count: 2, pin_keys: ['p1', 'p2'] },
      { slug: 'pendant-light', label: 'Pendant Light', category_tree: 'Home Decor > Lighting > Pendant Light', parent_branch: 'Home Decor > Lighting', taxonomy_status: 'mapped', pin_count: 2, pin_keys: ['p1', 'p3'] },
      { slug: 'car-trim', label: 'Car Trim', category_tree: 'Vehicles > Home Decor > Car Trim', parent_branch: 'Vehicles > Home Decor', taxonomy_status: 'mapped', pin_count: 2, pin_keys: ['p4', 'p5'] }
    ];
    const parityTree = buildUnifiedCategoryTrees(parityRows);
    const hdNode = parityTree.taxonomy_hierarchy.roots.find((r) => r.path === 'Home Decor');
    const hdSliced = sliceCampaignExplorerRows(parityRows, { tree: 'Home Decor' });
    assert.equal(hdNode.annotation_count, 2);
    assert.equal(hdSliced.total, hdNode.annotation_count, 'L1 Home Decor capsule & Matching Terms must have exact 1:1 count parity (excluding Vehicles > Home Decor)');
    assert.equal(resolveRowTaxonomyBranch({ slug: 'lighting', label: 'Lighting', category_tree: 'Home Decor > Lighting' }), 'Home Decor');
    const lightSliced = sliceCampaignExplorerRows(parityRows, { tree: 'Home Decor > Lighting' });
    assert.deepEqual(lightSliced.rows.map((r) => r.slug), ['pendant-light'], 'Self-leaf Lighting must belong strictly to Home Decor, matching Home Decor > Lighting capsule');

    // P3-2: A11y & microcopy polish on Campaign Taxonomy view
    const taxHtml = getCampaignFoldersPageHtml({ activeTab: 'taxonomy', campaignId: 12 });
    assert.ok(taxHtml.includes(':aria-pressed="cap.is_needs_sync'), 'Capsule buttons must expose :aria-pressed');
    assert.ok(taxHtml.includes('Filter annotations or terms…') && taxHtml.includes('Loading campaign taxonomy…') && taxHtml.includes("'Syncing…'"));
  });
});
