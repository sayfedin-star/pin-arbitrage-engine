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
import { campaignTaxonomyCache, campaignTaxonomyPinsCache, keywordTaxonomyCache, invalidateFolderCache, invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { getLeanInterestTaxonomyCacheEntries } from '../src/modules/keywords/trends-cache.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { getCampaignTaxonomyIntelligence, getCampaignTaxonomyPins } from '../src/modules/keywords/campaign-taxonomy-service.mjs';
import { getKeywordTaxonomyIntelligence } from '../src/modules/keywords/keyword-taxonomy-service.mjs';
import { buildMasterDetailTaxonomyStudioPayload } from '../src/modules/keywords/campaign-taxonomy-studio-payload.mjs';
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
      displacedRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(crossover._crossover_schema_v, 10);
    assert.equal(crossover.dominant_colors, undefined);
    assert.deepEqual([crossover.tag_bridges, crossover.guided_pivots, crossover.topic_cluster_blueprint, crossover.pulse_analytics], [undefined, undefined, undefined, undefined]);
    assert.deepEqual(['canonical_tags' in crossover.all_pins[0], 'bridge_tags' in crossover.all_pins[0], 'raw_title' in crossover.all_pins[0]], [false, false, false]);

    const overviewHtml = getCampaignFoldersPageHtml('12', 'crossover');
    const taxonomyHtml = getCampaignFoldersPageHtml('12', 'taxonomy');
    const taxBytes = Buffer.byteLength(taxonomyHtml, 'utf8');
    assert.ok(taxBytes < 215 * 1024, `/campaigns/:id/taxonomy HTML (${(taxBytes / 1024).toFixed(2)} KiB) must stay < 215 KiB`);
    assert.equal(overviewHtml.includes('dominant_colors') || taxonomyHtml.includes('dominant_colors'), false);
    for (const tok of ['id="campaign-taxonomy-studio"', 'Taxonomy Studio', 'Include Related Pins in Scope', 'Sync Now', 'Category Capsules', "taxStudioActiveTab === 'tree'", "taxStudioActiveTab === 'top'", "taxStudioActiveTab === 'gaps'", "taxStudioActiveTab === 'pairs'", "taxStudioActiveTab === 'unmapped'", '0-Annotation Pins', 'Sticky Taxonomy Pin Inspector']) {
      assert.ok(taxonomyHtml.includes(tok), `Expected SSR HTML to contain ${tok}`);
    }
    const foldersBundle = getClientJsAsset('folders').code;
    for (const lbl of ['Hierarchy Tree', 'Top Interests', 'Arbitrage Gaps', 'Pairs & Triplets', 'Unmapped & Emerging', 'Active Search Results', 'Displaced Vault', 'Related Pins']) {
      assert.ok(foldersBundle.includes(lbl), `Expected folders client bundle to include ${lbl}`);
    }
    assert.equal(taxonomyHtml.includes('campTaxTreeMode') || taxonomyHtml.includes('campTaxFlatTreeNodes'), false, '4-col vertical tree sidebar must be removed');
    assert.equal(taxonomyHtml.includes('id="campaign-taxonomy-visual-matrix"'), false, 'Duplicate stacked Explorer + Matrix must be merged into one Master-Detail studio');

    const app = makeTestApp({ sql: createMockSql((q) => (/FROM workspaces w/i.test(q) ? TWO_WS : [])) });
    try {
      const ssr = await app.inject({ method: 'GET', url: '/campaigns/12/taxonomy', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(ssr.statusCode, 200);
      assert.match(String(ssr.headers['content-type'] || ''), /text\/html/i);
      assert.ok(ssr.body.includes('campaign-taxonomy-studio'));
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
    const dict = buildTaxonomyEntrySummary('choc-chip', leanMap.get('choc-chip')?.payload, leanMap.get('choc-chip')?.updated_at);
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
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7, taxonomy_interactive_sync_limit: 800 } }];
      if (/AS row_kind/i.test(q)) {
        aggQueries += 1;
        return [
          { row_kind: 'counts', all_count: 18, active_serp_count: 10, displaced_vault_count: 3, newborn_count: 4, related_count: 3, zero_annotation_pins_count: 2, tombstoned_annotated_pins_count: 1 },
          { row_kind: 'pin', pin_id: '910000000123', kw_ids: [71], surfaces: ['active_serp', 'newborn'], is_tombstoned: false, rank_position: 2, title: 'Sheet Pan &amp; Chicken', image_url: 'https://i.pinimg.com/736x/11/22/33.jpg', domain: 'dinner.example', destination_url: 'https://dinner.example/chicken', save_count: 1400, repin_count: 180, daily_save_velocity: 31.5, created_at_pinterest: '2026-12-01T00:00:00Z', last_scraped_at: '2026-12-09T02:00:00Z', creation_method: 'api', visual_annotations: ['Sheet Pan Dinner', 'Bento Lunch'] },
          { row_kind: 'pin', pin_id: '910000000124', kw_ids: [71], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 5, title: 'Sheet Pan Veggies', image_url: 'https://i.pinimg.com/736x/11/22/34.jpg', domain: 'veggies.example', destination_url: 'https://veggies.example/pan', save_count: 2200, repin_count: 210, daily_save_velocity: 18.0, created_at_pinterest: '2026-12-05T00:00:00Z', last_scraped_at: '2026-12-09T02:00:00Z', creation_method: 'web', visual_annotations: ['Sheet Pan Dinner', 'Bento Lunch'] },
          { row_kind: 'pin', pin_id: '910000000125', kw_ids: [71], surfaces: ['displaced_vault'], is_tombstoned: true, displaced_rank: 4, title: 'Archived Niche Pin', domain: 'niche.example', save_count: 600, daily_save_velocity: null, deleted_status: 'archived_404', deleted_at: '2026-12-08T00:00:00Z', visual_annotations: ['Unmapped Niche'] },
          { row_kind: 'pin', pin_id: '910000000126', kw_ids: [71], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 8, title: 'No Tags Yet', domain: 'plain.example', save_count: 50, daily_save_velocity: 2.0, visual_annotations: [] },
          { row_kind: 'pin', pin_id: '910000000127', kw_ids: [71], surfaces: ['newborn'], is_tombstoned: false, title: 'No Tags Two', domain: 'plain2.example', save_count: 40, daily_save_velocity: 1.0, visual_annotations: [] }
        ];
      }
      if (/FROM trends_cache/i.test(q)) {
        return [
          { filter_key: 'sheet-pan-dinner', payload: { mapped: true, interest_id: '9001', search_volume: 210000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] }, updated_at: '2026-12-09T02:00:00Z' },
          { filter_key: 'bento-lunch', payload: { mapped: true, interest_id: '9002', search_volume: 450000, seo_breadcrumbs: ['Food', 'Lunch', 'Bento'] }, updated_at: '2026-12-09T02:00:00Z' },
          { filter_key: 'unmapped-niche', payload: { mapped: false, reason: 'http_404' }, updated_at: '2026-12-09T02:00:00Z' }
        ];
      }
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
        for (const retired of ['invalid_xyz', 'organic_serp', 'creators', 'promoted_ads']) {
          assert.equal((await app.inject({ method: 'GET', url: `/api/folders/12/taxonomy?surface=${retired}`, headers: H(1) })).statusCode, 400);
        }

        for (const surf of ['all', 'active_serp', 'displaced_vault', 'newborn', 'related']) {
          const r = await app.inject({ method: 'GET', url: `/api/folders/12/taxonomy?surface=${surf}`, headers: H(1) });
          assert.equal(r.statusCode, 200, `Surface ${surf} failed: ${r.body}`);
          const j = r.json();
          assert.deepEqual([j.surface, j.dominant_colors, j.explorer.all_rows, Array.isArray(j.category_capsules), Boolean(j.tabs?.hierarchy_tree && j.tabs?.top_interests && j.tabs?.arbitrage_gaps && j.tabs?.pairs_triplets && j.tabs?.unmapped_emerging)], [surf, undefined, undefined, true, true]);
          assert.equal(j.tabs.unmapped_emerging.zero_annotation_pins_count, 2);
        }

        // include_related=false must omit related branch from SQL and isolate cache key (:rel:0)
        const sqlIdxBeforeNoRel = capturedSql.length;
        const rNoRel = await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&include_related=false', headers: H(1) });
        assert.equal(rNoRel.statusCode, 200);
        assert.equal(rNoRel.json().include_related, false);
        const noRelSql = capturedSql.slice(sqlIdxBeforeNoRel).map((c) => c.sql).join('\n');
        assert.equal(noRelSql.includes("'related'::text AS surface_name"), false, 'include_related=false must omit related surface branch');

        const allSqlText = capturedSql.map((c) => c.sql).join('\n');
        const rawUnionsText = capturedSql.filter((c) => /WITH\s+raw_union AS/i.test(c.sql)).map((c) => c.sql.split(/pin_raw AS/i)[0]).join('\n');
        assert.equal(allSqlText.includes("'tracked'::text AS surface_name"), false, 'Phantom tracked bucket must be completely eliminated');
        assert.equal(rawUnionsText.includes('folder_competitor_items') || rawUnionsText.includes('keyword_serp_promoted_pins') || rawUnionsText.includes('workspace_watchlist'), false, 'Creators, Promoted Ads & Watchlist must be purged from taxonomy pin universe');
        assert.ok(allSqlText.includes('jsonb_build_object'), 'Must project lean taxonomy JSONB');
        assert.equal(/tc\.payload\s+AS\s+taxonomy_payload/i.test(allSqlText), false, 'Must never SELECT raw tc.payload');
        assert.ok(allSqlText.includes('wnp.folder_id IS NULL') && allSqlText.includes('campaign_pin_graph_seeds') && allSqlText.includes('pins_daily_metrics pdm'));

        // Warm cache slicing (0 universe queries) + warm zero_annotations & tree pins parity (0 SQL queries!)
        const aggWarm = aggQueries;
        const jSorted = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&sort=volume&limit=1&page=1', headers: H(1) })).json();
        assert.deepEqual([aggQueries, jSorted.explorer.total, jSorted.explorer.rows[0].slug, jSorted.explorer.all_rows], [aggWarm, 3, 'bento-lunch', undefined]);
        const jZero = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?surface=all&mode=zero_annotations', headers: H(1) })).json();
        assert.deepEqual([jZero.mode, jZero.total, jZero.pins.length], ['zero_annotations', 2, 2]);

        const jBp = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?surface=all&tree=Food%20%3E%20Dinner&page=1&limit=2&sort=age', headers: H(1) })).json();
        assert.deepEqual([aggQueries, jBp.mode, jBp.total, jBp.page, jBp.limit, jBp.total_pages, jBp.pins.length, jBp.pins[0].title, jBp.pins[0].internal_pin_href], [aggWarm, 'tree', 2, 1, 2, 1, 2, 'Sheet Pan Veggies', '/pin/910000000124?folder_id=12']);

        // Warm campaignTaxonomyPinsCache hit + WS1-only folder invalidation + ?refresh=true reload
        campaignTaxonomyCache.set('ws:2:folder:99:tax:all:rel:1', { ws: 2 });
        campaignTaxonomyPinsCache.set('ws:2:folder:99:taxpins:all:rel:1:tree:food:s:velocity:p:1:l:48', { ws: 2 });
        const sqlBeforeHit = capturedSql.length;
        const jHit = (await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?surface=all&tree=Food%20%3E%20Dinner&page=1&limit=2&sort=age', headers: H(1) })).json();
        assert.equal(jHit.total, 2);
        assert.equal(capturedSql.slice(sqlBeforeHit).filter((c) => /SELECT sp\.pin_id/.test(c.sql)).length, 0);

        invalidateFolderCache(12, 1);
        assert.equal(campaignTaxonomyCache.get('ws:1:folder:12:tax:all:rel:1'), undefined);
        assert.ok(campaignTaxonomyCache.get('ws:2:folder:99:tax:all:rel:1') && campaignTaxonomyPinsCache.get('ws:2:folder:99:taxpins:all:rel:1:tree:food:s:velocity:p:1:l:48'));
        const aggBeforeRef = aggQueries;
        await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&refresh=true', headers: H(1) });
        assert.equal(aggQueries, aggBeforeRef + 1);
      });
      assert.equal(outboundCalls, 0);
    } finally { invalidateFolderCache(); await app.close(); }

    // Keyword Taxonomy SQL: 0 Watchlist notes leak + central keywordTaxonomyCache invalidation
    const kwSqlCalls = [];
    const kwTaxSql = createMockSql((q) => {
      kwSqlCalls.push(q);
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_scope_include_related: true } }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy dinner', slug: 'easy-dinner' }];
      return [];
    });
    await getKeywordTaxonomyIntelligence(kwTaxSql, 71, { workspaceId: 1, surface: 'all', refresh: true });
    const kwAllSql = kwSqlCalls.join('\n');
    assert.equal(kwAllSql.includes('ww.notes'), false, 'Keyword Taxonomy SQL must NEVER leak Watchlist notes text');
    assert.ok(keywordTaxonomyCache.get('ws:1:kw:71:tax:all:rel:1'), 'Keyword Taxonomy must use central registered keywordTaxonomyCache');
    invalidateWorkspaceCaches(1);
    assert.equal(keywordTaxonomyCache.get('ws:1:kw:71:tax:all:rel:1'), undefined, 'invalidateWorkspaceCaches(1) must clear central keywordTaxonomyCache');

    // Hard < 125 KiB wire payload cap verified programmatically on a 2,000-term synthetic dataset
    const stressRows = Array.from({ length: 2000 }, (_, i) => ({
      slug: `niche-term-${i}`, label: `Niche Term ${i}`, pin_count: 2 + (i % 30), search_volume: i < 1500 ? (1000 + i * 50) : null,
      daily_save_velocity: (i % 25) * 1.2, taxonomy_status: i < 1500 ? 'mapped' : 'pending',
      parent_branch: i < 1500 ? `Cat ${i % 10} > Sub ${i % 4}` : '', is_standalone: false
    }));
    const stressTree = buildUnifiedCategoryTrees(stressRows, { totalScopedPins: 500, maxRoots: 60 });
    const stressBuilt = buildMasterDetailTaxonomyStudioPayload({ baseRows: stressRows, taxonomyHierarchy: stressTree.taxonomy_hierarchy, totalScopedPins: 500, zeroAnnotationPinsCount: 15 });
    const wireStress = { category_capsules: stressBuilt.category_capsules, tabs: stressBuilt.tabs };
    const payloadBytes = Buffer.byteLength(JSON.stringify(wireStress), 'utf8');
    assert.ok(payloadBytes < 125 * 1024, `2,000-term Master-Detail wire payload (${(payloadBytes / 1024).toFixed(1)} KiB) must stay strictly < 125 KiB`);

    // UI VM: Master-Detail Taxonomy Studio WeakMap caching, include_related toggle & lazy Sticky Inspector
    const uiCalls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy',
      fetchImpl: async (url) => {
        const u = String(url); uiCalls.push(u);
        if (u.includes('/api/folders/12/taxonomy/pins')) {
          const p = Number(new URL('http://localhost' + u).searchParams.get('page') || 1);
          return okJson({ success: true, total: 77, page: p, limit: 24, total_pages: 4, pins: [{ pin_id: `91000000012${p}`, title: `Cookie Pin P${p}`, save_count: 1400, daily_save_velocity: 31.5, domain: 'cookies.example', surface_badge: '#1' }] });
        }
        const incRel = !u.includes('include_related=false');
        return okJson({
          success: true, folder_id: 12, surface: 'newborn', include_related: incRel,
          surface_counts: { all: incRel ? 18 : 13, active_serp: 8, displaced_vault: 2, newborn: 4, related: incRel ? 5 : 0 },
          telemetry: { total_pins: 4, total_unique_slugs: 62, mapped_count: 61, unmapped_count: 0, pending_count: 1, due_count: 1, coverage_pct: 98, zero_annotation_pins_count: 3, effective_taxonomy_refresh_days: 14 },
          category_capsules: [{ path: 'Food', name: 'Food', kind: 'branch', term_count: 60, mapped_count: 60, coverage_pct: 100, pin_count: 191, share_pct: 95, velocity_sum: 420 }],
          tabs: {
            hierarchy_tree: { roots: [{ path: 'Food', name: 'Food', depth: 0, term_count: 60, mapped_count: 60, coverage_pct: 100, pin_count: 191, share_pct: 95, velocity_sum: 420, children: [{ path: 'Food > Baking', name: 'Baking', depth: 1, term_count: 30, mapped_count: 30, coverage_pct: 100, pin_count: 77, share_pct: 40, velocity_sum: 210 }] }], standalone: null },
            top_interests: [{ slug: 'cookie-dough', label: 'Cookie Dough', search_volume: 500000, pin_count: 62, share_pct: 32, daily_save_velocity: 120, branch: 'Food > Baking', freshness: 'fresh' }],
            arbitrage_gaps: [{ slug: 'cookie-dough', label: 'Cookie Dough', search_volume: 500000, pin_count: 2, opportunity_score: 94, gap_reason: 'Untracked · Low Saturation', branch: 'Food > Baking' }],
            pairs_triplets: { active_mode: 'pairs', pairs: [{ key: 'pair:bento||sheet-pan', tuple_size: 2, label: 'Bento + Sheet Pan', slugs: ['bento', 'sheet-pan'], tags: ['Bento', 'Sheet Pan'], pin_count: 4, share_pct: 22.2, daily_save_velocity: 64.5, total_saves: 4000, avg_saves: 1000, domain_count: 2, lift: 2.1, anchor_volume: 500000, anchor_volume_source: 'constituent', anchor_volume_label: 'Bento' }], pairs_total: 1, triplets: [], triplets_total: 0 },
            unmapped_emerging: { zero_annotation_pins_count: 3, unmapped_count: 0, pending_count: 1, terms: [{ slug: 'pending-term', label: 'Pending Term', pin_count: 5, daily_save_velocity: 10, taxonomy_status: 'pending' }] }
          }
        });
      }
    });
    const vm = rig.appInstance;
    vm.activeFolderId = 12;
    await vm.taxStudioSetSurface('newborn');
    assert.equal(vm.taxStudioCapsules[0].name, 'Food');
    assert.equal(vm.taxStudioZeroAnnotationCount, 3);
    vm.taxStudioInspectBranch({ path: 'Food > Baking', name: 'Baking' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([vm.taxStudioPinsTotal, vm.taxStudioPins[0].pin_id], [77, '910000000121']);
    await vm.taxStudioToggleIncludeRelated();
    assert.equal(vm.taxStudioIncludeRelated, false);
    assert.equal(vm.taxStudioSurfaceCounts.related, 0);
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

  it('honors canonical surface provenance, rethrows 42P01, defaults taxonomy refresh to 7d, and passes branch parity & a11y checks', async () => {
    invalidateFolderCache();
    const dedupSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS row_kind/i.test(q)) {
        return [
          { row_kind: 'counts', all_count: 3, active_serp_count: 2, displaced_vault_count: 0, newborn_count: 1, related_count: 0, zero_annotation_pins_count: 0 },
          { row_kind: 'pin', pin_id: '910000000777', surfaces: ['newborn'], title: 'Newborn Pin', save_count: 200, daily_save_velocity: 10, visual_annotations: ['Dinner'] }
        ];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: 180000, interest_id: '9010' }];
      if (/FROM keyword_expansions ke/i.test(q)) {
        return [{ id: 91, term: 'healthy sheet pan', display_label: 'Healthy Sheet Pan', source_type: 'ideas_pivot', slug: 'healthy-sheet-pan', search_volume: 95000, interest_id: '9011', idea_url: 'https://www.pinterest.com/ideas/healthy-sheet-pan/9011/' }];
      }
      return [];
    });

    const kp = await getCampaignTaxonomyIntelligence(dedupSql, 12, { workspaceId: 1, surface: 'all' });
    assert.equal(kp.surface_counts.active_serp, 2);
    assert.ok(kp.tabs.arbitrage_gaps.some((g) => g.slug === 'healthy-sheet-pan'));
    assert.equal((await getCampaignTaxonomyPins(dedupSql, 12, { workspaceId: 1, surface: 'all', tags: ['Dinner'] })).pins[0].surface_badge, 'Newborn');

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
    assert.deepEqual([vm.workspaceSettingsDefaults.default_taxonomy_refresh_days, vm.getEffectiveTaxonomyRefreshDays(), vm.formatTaxonomyRefreshLabel(null), vm.formatTaxonomyRefreshLabel(0)], [7, 7, 'Every 7d', 'Manual']);
    await vm.fetchWorkspaceSettingsDefaults();
    assert.equal(vm.workspaceSettingsDefaults.default_taxonomy_refresh_days, 14);

    // P1-2: buildTaxonomyEntrySummary honors has_explicit_volume for 0 vs null
    assert.equal(buildTaxonomyEntrySummary('unverified-zero', { mapped: true, interest_id: '701', search_volume: 0, internal_search_count: 0 }).search_volume, null);
    assert.equal(buildTaxonomyEntrySummary('explicit-zero', { mapped: true, interest_id: '702', search_volume: 0, has_explicit_volume: true }).search_volume, 0);

    // P2-1: 1:1 parity across hierarchy capsules, Matching Terms & Branch Pins (self-leaf folding + root-anchored L1)
    assert.equal(matchesTaxonomyBranch('Vehicles > Home Decor > Car Trim', 'Home Decor'), false);
    assert.equal(matchesTaxonomyBranch('Home Decor > Lighting', 'Home Decor'), true);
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

    // P3-2: A11y & microcopy polish on unified Master-Detail Campaign Taxonomy view
    const taxHtml = getCampaignFoldersPageHtml({ activeTab: 'taxonomy', campaignId: 12 });
    assert.ok(taxHtml.includes('role="switch"') && taxHtml.includes(':aria-pressed="taxStudioBranchFilter === cap.path'), 'Switch & capsule buttons must expose ARIA state');
    assert.ok(taxHtml.includes('Filter terms…') && taxHtml.includes("'Syncing…'"));
  });

  it('strips ^seed: prefixes in Campaign & Keyword Taxonomy SQL and propagates linkedQueries + primary_keyword in Keyword Taxonomy', async () => {
    invalidateWorkspaceCaches(1);
    const campSqlLog = [];
    const campSql = createMockSql((q) => {
      campSqlLog.push(q);
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', all_count: 1, active_serp_count: 0, displaced_vault_count: 0, newborn_count: 0, related_count: 1, zero_annotation_pins_count: 0 }];
      return [];
    });
    await getCampaignTaxonomyIntelligence(campSql, 12, { workspaceId: 1, surface: 'related', includeRelated: true });
    const campRelQ = campSqlLog.find((q) => /FROM campaign_pin_graph_seeds cpgs/i.test(q)) || '';
    assert.ok(campRelQ.includes("REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')"));
    assert.ok(campRelQ.includes("REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '')"));
    assert.ok(campRelQ.includes("REGEXP_REPLACE(COALESCE(ctp.source_ref, ''), '^seed:', '')"));

    const kwSqlLog = [];
    const kwParamsLog = [];
    const kwSql = createMockSql((q, params) => {
      kwSqlLog.push(q);
      kwParamsLog.push(params);
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', canonical_keyword: 'sheet pan dinner', slug: 'easy-sheet-pan-dinner' }];
      if (/FROM keyword_expansions ke/i.test(q)) return [{ id: 91, seed_keyword_id: 71, seed_term: 'easy sheet pan dinner', term: 'quick sheet pan meals', expanded_term: 'quick sheet pan meals', slug: 'quick-sheet-pan-meals' }];
      if (/FROM workspace_settings/i.test(q)) return [{ execution_mode: 'fleet', extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', all_count: 2, active_serp_count: 0, displaced_vault_count: 0, newborn_count: 1, related_count: 1, zero_annotation_pins_count: 0 }];
      return [];
    });
    await getKeywordTaxonomyIntelligence(kwSql, 71, { workspaceId: 1, surface: 'all', includeRelated: true });
    const kwRelIdx = kwSqlLog.findIndex((q) => /FROM campaign_pin_graph_seeds cpgs/i.test(q));
    assert.ok(kwRelIdx >= 0, 'Expected Keyword Taxonomy SQL to include campaign_pin_graph_seeds');
    const kwRelQ = kwSqlLog[kwRelIdx];
    assert.ok(kwRelQ.includes("REGEXP_REPLACE(COALESCE(cpgs.seed_pin_id, ''), '^seed:', '')"));
    assert.ok(kwRelQ.includes("REGEXP_REPLACE(COALESCE(cgn.seed_pin_id, ''), '^seed:', '')"));
    assert.ok(kwRelQ.includes("REGEXP_REPLACE(COALESCE(ctp.source_ref, ''), '^seed:', '')"));
    assert.ok(kwRelQ.includes("wnp.crossover_blueprint->>'primary_keyword'"), 'Keyword Taxonomy Newborn SQL must match crossover_blueprint primary_keyword');
    const flatArrParams = kwParamsLog[kwRelIdx].filter((p) => Array.isArray(p)).flat();
    assert.ok(flatArrParams.includes('easy sheet pan dinner') && flatArrParams.includes('sheet pan dinner') && flatArrParams.includes('quick sheet pan meals'), 'Keyword Taxonomy SQL must bind seed, canonical_keyword, and linked expansions');
  });
});
