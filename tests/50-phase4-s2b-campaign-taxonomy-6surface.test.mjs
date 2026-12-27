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
import { buildTaxonomyEntrySummary } from '../src/modules/keywords/taxonomy-sql-shared.mjs';
import { scopedTaxonomyCache, scopedTaxonomyPinsCache, invalidateFolderCache, invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { getLeanInterestTaxonomyCacheEntries } from '../src/modules/keywords/trends-cache.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { calculateFolderCrossover } from '../src/modules/keywords/folders-crossover.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from '../src/modules/keywords/scoped-taxonomy-engine.mjs';
import { buildMasterDetailTaxonomyStudioPayload } from '../src/modules/keywords/campaign-taxonomy-studio-payload.mjs';
import { createFolder } from '../src/modules/keywords/folders-crud.mjs';
import { resetPinterestCircuitBreakerForTest, tripPinterestCircuitBreaker } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, TWO_WORKSPACES_FIXTURE as TWO_WS, createMockSql, makeWsHeaders as H, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertRigAlpineBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const makeFoldersRig = (fetchImpl) => instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code, factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy', ...(fetchImpl ? { fetchImpl } : {}) });
const makeBaseTaxSql = (handler) => createMockSql((q, vals) => {
  if (/FROM workspaces w/i.test(q)) return TWO_WS;
  const custom = handler?.(q, vals);
  if (custom !== undefined) return custom;
  if (/FROM keyword_folders/i.test(q) && !/LOWER\(BTRIM\(name\)\)/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
  if (/FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
  return [];
});
const postJson = (app, url, body) => app.inject({ method: 'POST', url, headers: H(1), payload: JSON.stringify(body) });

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
    for (const tok of ['id="campaign-taxonomy-studio"', 'Taxonomy Studio', 'Include Related Pins in Scope', 'Sync Now', 'Category Capsules', "taxStudioActiveTab === 'tree'", "taxStudioActiveTab === 'top'", "taxStudioActiveTab === 'pairs'", '0-tag live pins', 'Sticky Taxonomy Pin Inspector']) {
      assert.ok(taxonomyHtml.includes(tok), `Expected SSR HTML to contain ${tok}`);
    }
    const foldersBundle = getClientJsAsset('folders').code;
    for (const lbl of ['Hierarchy Tree', 'Top Interests', 'Pairs & Triplets', 'Active Search Results', 'Displaced Vault', 'Related Pins']) {
      assert.ok(foldersBundle.includes(lbl), `Expected folders client bundle to include ${lbl}`);
    }
    assert.equal(taxonomyHtml.includes('campTaxTreeMode') || taxonomyHtml.includes('campTaxFlatTreeNodes'), false, '4-col vertical tree sidebar must be removed');
    assert.equal(taxonomyHtml.includes('id="campaign-taxonomy-visual-matrix"'), false, 'Duplicate stacked Explorer + Matrix must be merged into one Master-Detail studio');

    const app = await createPooledTestApp({ sql: makeBaseTaxSql() });
    try {
      const ssr = await app.inject({ method: 'GET', url: '/campaigns/12/taxonomy', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(ssr.statusCode, 200);
      assert.match(String(ssr.headers['content-type'] || ''), /text\/html/i);
      assert.ok(ssr.body.includes('campaign-taxonomy-studio'));
    } finally { await app.close(); }
    const rig = makeFoldersRig();
    for (const dead of ['campTaxTreeMode', 'campTaxExpandedBranches', 'campTaxFlatTreeNodes', 'taxIsExpanded', 'taxFlattenHierarchy']) assert.equal(dead in rig.appInstance, false, `Dead vertical-tree member ${dead} must be deleted`);
    assertRigAlpineBindings(rig, taxonomyHtml, 'campaign-taxonomy-s2b');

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
      return [{ slug: 'choc-chip', mapped: true, interest_id: '9001', name: 'Choc Chip', search_volume: 150000, has_explicit_volume: true, breadcrumbs: ['Food', 'Cookies'], updated_at: '2026-12-09T02:00:00Z' }];
    });
    const leanMap = await getLeanInterestTaxonomyCacheEntries(leanSql, ['Choc Chip']);
    assert.ok(leanCaptured[0].includes('FROM pinterest_interest_taxonomy pit') && !leanCaptured[0].includes('pit.related_interests') && !leanCaptured[0].includes('pit.ideas_pivots'));
    const dict = buildTaxonomyEntrySummary('choc-chip', leanMap.get('choc-chip')?.payload, leanMap.get('choc-chip')?.updated_at);
    assert.deepEqual([dict.search_volume, 'related_interests' in dict, 'ideas_pivots' in dict], [150000, false, false]);
  });
});

describe('50B. Lean SQL, Server TTL Cache, O(1) Paginated Branch Pins & Zero-Round-Trip Client Store', () => {
  it('enforces lean SQL + pre-deduped regex, caches base & pins state, paginates uncapped counts & runs 0 /taxonomy HTTP calls on drill-down', async () => {
    invalidateFolderCache();
    const capturedSql = [];
    let aggQueries = 0;
    const taxSql = makeBaseTaxSql((q, vals) => {
      capturedSql.push({ sql: q, vals });
      if (/FROM keyword_folders/i.test(q)) {
        return (Number(vals[0]) === 12 && Number(vals[1]) === 1)
          ? [{ id: 12, workspace_id: 1, name: 'WS1 Dinner', metadata: { taxonomy_refresh_days: 14, taxonomy_last_synced_at: '2026-12-09T03:00:00Z' } }] : [];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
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
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [
          { slug: 'sheet-pan-dinner', mapped: true, interest_id: '9001', search_volume: 210000, has_explicit_volume: true, breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'], updated_at: '2026-12-09T02:00:00Z' },
          { slug: 'bento-lunch', mapped: true, interest_id: '9002', search_volume: 450000, has_explicit_volume: true, breadcrumbs: ['Food', 'Lunch', 'Bento'], updated_at: '2026-12-09T02:00:00Z' },
          { slug: 'unmapped-niche', mapped: false, updated_at: '2026-12-09T02:00:00Z' }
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
    });

    const app = await createPooledTestApp({ sql: taxSql });
    const get = (u, wid = 1) => app.inject({ method: 'GET', url: u, headers: H(wid) });
    let outboundCalls = 0;
    try {
      await withMockedGlobalFetch(async () => { outboundCalls++; return okJson({}); }, async () => {
        for (const [m, u] of [['GET', '/api/folders/12/taxonomy'], ['GET', '/api/folders/12/taxonomy/pins?tags=sheet-pan'], ['POST', '/api/folders/12/taxonomy/sync']]) {
          const r404 = await app.inject({ method: m, url: u, headers: H(2), ...(m === 'POST' ? { payload: '{}' } : {}) });
          assert.equal(r404.statusCode, 404, `WS2 must get 404 on ${m} ${u}`);
        }
        for (const retired of ['invalid_xyz', 'organic_serp', 'creators', 'promoted_ads']) assert.equal((await get(`/api/folders/12/taxonomy?surface=${retired}`)).statusCode, 400);

        for (const surf of ['all', 'active_serp', 'displaced_vault', 'newborn', 'related']) {
          const r = await get(`/api/folders/12/taxonomy?surface=${surf}`);
          assert.equal(r.statusCode, 200, `Surface ${surf} failed: ${r.body}`);
          const j = r.json();
          assert.deepEqual([j.surface, j.dominant_colors, j.explorer, j.category_trees, j.tabs?.arbitrage_gaps, j.tabs?.unmapped_emerging, Array.isArray(j.category_capsules), Boolean(j.tabs?.hierarchy_tree && j.tabs?.top_interests && j.tabs?.pairs_triplets), j.telemetry?.zero_annotation_pins_count], [surf, undefined, undefined, undefined, undefined, undefined, true, true, 2]);
        }

        // include_related=false must omit related branch from SQL and isolate cache key (:rel:0)
        const sqlIdxBeforeNoRel = capturedSql.length;
        const rNoRel = await get('/api/folders/12/taxonomy?surface=all&include_related=false');
        assert.deepEqual([rNoRel.statusCode, rNoRel.json().include_related], [200, false]);
        assert.equal(capturedSql.slice(sqlIdxBeforeNoRel).map((c) => c.sql).join('\n').includes("'related'::text AS surface_name"), false, 'include_related=false must omit related surface branch');

        const allSqlText = capturedSql.map((c) => c.sql).join('\n');
        const rawUnionsText = capturedSql.filter((c) => /WITH\s+raw_union AS/i.test(c.sql)).map((c) => c.sql.split(/pin_raw AS/i)[0]).join('\n');
        assert.equal(allSqlText.includes("'tracked'::text AS surface_name"), false, 'Phantom tracked bucket must be completely eliminated');
        assert.equal(rawUnionsText.includes('folder_competitor_items') || rawUnionsText.includes('keyword_serp_promoted_pins') || rawUnionsText.includes('workspace_watchlist'), false, 'Creators, Promoted Ads & Watchlist must be purged from taxonomy pin universe');
        const expSqlText = capturedSql.filter((c) => /FROM keyword_expansions ke/i.test(c.sql)).map((c) => c.sql).join('\n');
        const kwSqlText = capturedSql.filter((c) => /FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(c.sql)).map((c) => c.sql).join('\n');
        assert.ok(expSqlText.includes('UNION ALL') && /ke\.folder_id IS NULL OR ke\.folder_id <>/i.test(expSqlText), 'Campaign expansions must use a disjoint 2-branch UNION ALL');
        assert.equal(/pinterest_interest_taxonomy|jsonb_build_object/i.test(expSqlText + kwSqlText), false, 'Pivot SQL must not join pinterest_interest_taxonomy (I3 lean dictionary hydration)');
        assert.equal(/tc\.payload\s+AS\s+taxonomy_payload/i.test(allSqlText), false, 'Must never SELECT raw tc.payload');
        assert.ok(allSqlText.includes('wnp.folder_id IS NULL') && allSqlText.includes('campaign_pin_graph_seeds') && allSqlText.includes('pins_daily_metrics pdm'));
        assert.equal(/\bLIMIT\s+400\b/i.test(allSqlText), false, 'scoped-taxonomy-sql must not truncate keyword/expansion pivots at LIMIT 400');

        // Warm cache slicing (0 universe queries) + Campaign surface=all kwPivotRows retention + warm zero_annotations & tree pins parity
        const aggWarm = aggQueries;
        const jSorted = (await get('/api/folders/12/taxonomy?surface=all&tab=top&tab_sort=volume&tab_limit=10&tab_page=1')).json();
        assert.deepEqual([aggQueries, jSorted.telemetry?.total_unique_slugs, jSorted.tabs.top_interests[0].slug, jSorted.explorer, jSorted.category_trees], [aggWarm, 5, 'bento-lunch', undefined, undefined]);
        const allTopSlugs = jSorted.tabs.top_interests.map((r) => r.slug);
        assert.ok(allTopSlugs.includes('easy-sheet-pan-dinner') && allTopSlugs.includes('healthy-sheet-pan-dinner'), 'Campaign surface=all must retain kwPivotRows');
        const jZero = (await get('/api/folders/12/taxonomy/pins?surface=all&mode=zero_annotations')).json();
        assert.deepEqual([jZero.mode, jZero.total, jZero.pins.length], ['zero_annotations', 2, 2]);
        const jBp = (await get('/api/folders/12/taxonomy/pins?surface=all&tree=Food%20%3E%20Dinner&page=1&limit=2&sort=age')).json();
        assert.deepEqual([aggQueries, jBp.mode, jBp.total, jBp.page, jBp.limit, jBp.total_pages, jBp.pins.length, jBp.pins[0].title, jBp.pins[0].internal_pin_href], [aggWarm, 'tree', 2, 1, 2, 1, 2, 'Sheet Pan Veggies', '/pin/910000000124?folder_id=12']);

        // Warm scopedTaxonomyPinsCache hit + WS1-only folder invalidation + ?refresh=true reload
        scopedTaxonomyCache.set('ws:2:folder:99:tax:all:rel:1', { ws: 2 });
        scopedTaxonomyPinsCache.set('ws:2:folder:99:taxpins:all:rel:1:tree:food:s:velocity:p:1:l:48', { ws: 2 });
        const sqlBeforeHit = capturedSql.length;
        assert.equal((await get('/api/folders/12/taxonomy/pins?surface=all&tree=Food%20%3E%20Dinner&page=1&limit=2&sort=age')).json().total, 2);
        assert.equal(capturedSql.slice(sqlBeforeHit).filter((c) => /SELECT sp\.pin_id/.test(c.sql)).length, 0);

        invalidateFolderCache(12, 1);
        assert.equal(scopedTaxonomyCache.get('ws:1:folder:12:tax:all:rel:1'), undefined);
        assert.ok(scopedTaxonomyCache.get('ws:2:folder:99:tax:all:rel:1') && scopedTaxonomyPinsCache.get('ws:2:folder:99:taxpins:all:rel:1:tree:food:s:velocity:p:1:l:48'));
        const aggBeforeRef = aggQueries;
        await get('/api/folders/12/taxonomy?surface=all&refresh=true');
        assert.equal(aggQueries, aggBeforeRef + 1);
      });
      assert.equal(outboundCalls, 0);
    } finally { invalidateFolderCache(); await app.close(); }

    // Keyword Taxonomy SQL: 0 Watchlist notes leak + central scopedTaxonomyCache invalidation
    const kwSqlCalls = [];
    const kwTaxSql = makeBaseTaxSql((q) => {
      kwSqlCalls.push(q);
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy dinner', slug: 'easy-dinner' }];
    });
    await getScopedTaxonomyIntelligence(kwTaxSql, { scope: 'keyword', keywordId: 71, workspaceId: 1, surface: 'all', refresh: true });
    assert.equal(kwSqlCalls.join('\n').includes('ww.notes'), false, 'Keyword Taxonomy SQL must NEVER leak Watchlist notes text');
    assert.ok(scopedTaxonomyCache.get('ws:1:kw:71:tax:all:rel:1'), 'Keyword Taxonomy must use central registered scopedTaxonomyCache');
    invalidateWorkspaceCaches(1);
    assert.equal(scopedTaxonomyCache.get('ws:1:kw:71:tax:all:rel:1'), undefined, 'invalidateWorkspaceCaches(1) must clear central scopedTaxonomyCache');

    // Hard < 65 KiB wire payload cap verified programmatically on a 2,000-term synthetic dataset
    const stressRows = Array.from({ length: 2000 }, (_, i) => ({
      slug: `niche-term-${i}`, label: `Niche Term ${i}`, pin_count: 2 + (i % 30), search_volume: i < 1500 ? (1000 + i * 50) : null,
      daily_save_velocity: (i % 25) * 1.2, taxonomy_status: i < 1500 ? 'mapped' : 'pending',
      parent_branch: i < 1500 ? `Cat ${i % 10} > Sub ${i % 4}` : '', is_standalone: false
    }));
    const stressTree = buildUnifiedCategoryTrees(stressRows, { totalScopedPins: 500, maxRoots: 60 });
    const stressBuilt = buildMasterDetailTaxonomyStudioPayload({ baseRows: stressRows, taxonomyHierarchy: stressTree.taxonomy_hierarchy, totalScopedPins: 500, zeroAnnotationPinsCount: 15 });
    const payloadBytes = Buffer.byteLength(JSON.stringify({ category_capsules: stressBuilt.category_capsules, tabs: stressBuilt.tabs }), 'utf8');
    assert.ok(payloadBytes < 65 * 1024, `2,000-term Master-Detail wire payload (${(payloadBytes / 1024).toFixed(1)} KiB) must stay strictly < 65 KiB`);

    // UI VM: Master-Detail Taxonomy Studio WeakMap caching, include_related toggle & lazy Sticky Inspector
    const vm = makeFoldersRig(async (url) => {
      const u = String(url);
      if (u.includes('/api/folders/12/taxonomy/pins')) {
        const p = Number(new URL('http://localhost' + u).searchParams.get('page') || 1);
        return okJson({ success: true, total: 77, page: p, limit: 24, total_pages: 4, pins: [{ pin_id: `91000000012${p}`, title: `Cookie Pin P${p}`, save_count: 1400, daily_save_velocity: 31.5, domain: 'cookies.example', surface_badge: '#1' }] });
      }
      const incRel = !u.includes('include_related=false');
      return okJson({
        success: true, folder_id: 12, surface: 'newborn', include_related: incRel,
        surface_counts: { all: incRel ? 18 : 13, active_serp: 8, displaced_vault: 2, newborn: 4, related: incRel ? 5 : 0 },
        telemetry: { total_pins: 2500, total_unique_slugs: 2500, mapped_count: 2499, unmapped_count: 1, pending_count: 0, due_count: 1, coverage_pct: 100, zero_annotation_pins_count: 3, effective_taxonomy_refresh_days: 14 },
        category_capsules: [
          { path: 'Food', name: 'Food', kind: 'branch', term_count: 60, mapped_count: 60, coverage_pct: 100, pin_count: 2499, share_pct: 100, velocity_sum: 420 },
          { path: '__standalone__', name: 'Standalone', kind: 'standalone', term_count: 5, pin_count: 5, share_pct: 1 },
          ...Array.from({ length: 8 }, (_, idx) => ({ path: `Cat${idx}`, name: `Cat${idx}`, kind: 'branch', term_count: 2, pin_count: 10 + idx, share_pct: 1 }))
        ],
        tabs: {
          hierarchy_tree: {
            roots: [{ path: 'Food', name: 'Food', depth: 0, term_count: 2500, mapped_count: 2499, coverage_pct: 100, pin_count: 2499, share_pct: 100, velocity_sum: 420, children: [{ path: 'Food > Baking', name: 'Baking', depth: 1, term_count: 30, mapped_count: 30, coverage_pct: 100, pin_count: 77, share_pct: 40, velocity_sum: 210 }] }],
            standalone: { key: '__standalone__', label: 'Standalone Interests', term_count: 5, pin_count: 5, share_pct: 1 }
          },
          top_interests: [{ slug: 'cookie-dough', label: 'Cookie Dough', search_volume: 500000, pin_count: 62, share_pct: 32, daily_save_velocity: 120, branch: 'Food > Baking', freshness: 'fresh' }],
          pairs_triplets: { active_mode: 'pairs', pairs: [{ key: 'pair:bento||sheet-pan', tuple_size: 2, label: 'Bento + Sheet Pan', slugs: ['bento', 'sheet-pan'], tags: ['Bento', 'Sheet Pan'], pin_count: 4, share_pct: 22.2, daily_save_velocity: 64.5, total_saves: 4000, avg_saves: 1000, domain_count: 2, lift: 2.1, anchor_volume: 500000, anchor_volume_source: 'constituent', anchor_volume_label: 'Bento' }], pairs_total: 1, triplets: [], triplets_total: 0 }
        }
      });
    }).appInstance;
    vm.activeFolderId = 12;
    assert.deepEqual([vm.taxStudioActiveTab, ...vm.taxStudioTabs.map((t) => t.key)], ['pairs', 'pairs', 'top', 'tree']);
    await vm.taxStudioSetSurface('newborn');
    assert.deepEqual([vm.taxStudioCapsules[0].name, vm.taxStudioZeroAnnotationCount], ['Food', 3]);
    assert.equal(vm.taxStudioCapsules.some((c) => c.path === '__standalone__' || c.kind === 'standalone'), false);
    assert.equal(vm.taxStudioFilteredTreeRows.some((n) => n.path === '__standalone__'), false);
    assert.deepEqual([vm.taxStudioVisibleCapsules.length, vm.taxStudioHasMinorCapsules, vm.taxStudioMinorCapsulesCount], [6, true, 3]);
    vm.taxStudioToggleCapsulesExpanded();
    assert.equal(vm.taxStudioVisibleCapsules.length, 9);
    assert.equal(vm.taxStudioHeaderMappedText().includes('100%'), false, '2499 / 2500 must never round to 100%');
    assert.ok(vm.taxStudioHeaderMappedText().includes('99.9%'));
    assert.equal(vm.taxStudioNodeCovText(vm.taxStudioTreeRoots[0]).includes('100%'), false);
    assert.equal(vm.taxStudioArbitrageGaps, undefined);
    assert.equal(vm.taxStudioUnmappedTerms, undefined);
    assert.equal(vm.taxStudioInspectPair, undefined);
    assert.equal(vm.loadCampaignTaxonomy, undefined);
    assert.equal(vm.triggerKeywordTaxonomySync, undefined);
    vm.taxStudioInspectBranch({ path: 'Food > Baking', name: 'Baking' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([vm.taxStudioPinsTotal, vm.taxStudioPins[0].pin_id], [77, '910000000121']);
    await vm.taxStudioToggleIncludeRelated();
    assert.deepEqual([vm.taxStudioIncludeRelated, vm.taxStudioSurfaceCounts.related], [false, 0]);
  });
});

describe('50C. Per-Campaign taxonomy_refresh_days Cadence & Fleet/Direct Sync Endpoints', () => {
  it('persists taxonomy_refresh_days (null|0|7|14|30) + reset_taxonomy_refresh_days and rejects invalid values with 400', async () => {
    let folderMeta = {};
    const folderRow = () => [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: folderMeta, ws_taxonomy_refresh_days: 7, ws_taxonomy_scope_include_related: true }];
    const cadSql = makeBaseTaxSql((q, vals) => {
      if (/UPDATE keyword_folders/i.test(q)) {
        const strip = vals[vals.length - 4] === true;
        const rawPatch = vals[vals.length - 3]?.value ?? vals[vals.length - 3] ?? {};
        const next = { ...folderMeta }; if (strip) delete next.taxonomy_refresh_days;
        folderMeta = { ...next, ...(typeof rawPatch === 'string' ? JSON.parse(rawPatch) : rawPatch) };
        return folderRow();
      }
      if (/FROM keyword_folders/i.test(q)) return folderRow();
    });
    const app = await createPooledTestApp({ sql: cadSql });
    const patchFolder = (body) => app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify(body) });
    try {
      for (const days of [0, 7, 14, 30]) {
        const r = await patchFolder({ taxonomy_refresh_days: days });
        assert.deepEqual([r.statusCode, r.json().folder.taxonomy_refresh_days, r.json().folder.effective_taxonomy_refresh_days], [200, days, days]);
      }
      const rReset = await patchFolder({ reset_taxonomy_refresh_days: true });
      assert.deepEqual([rReset.statusCode, rReset.json().folder.taxonomy_refresh_days, rReset.json().folder.effective_taxonomy_refresh_days], [200, null, 7]);
      for (const bad of [5, -1, 99, 'daily', true]) assert.equal((await patchFolder({ taxonomy_refresh_days: bad })).statusCode, 400);
    } finally { await app.close(); }
  });

  it('routes POST /api/folders/:id/taxonomy/sync & /api/keywords/:id/taxonomy/sync across fleet (202/503) and direct (200/429)', async () => {
    let wsMode = 'fleet';
    const syncSql = makeBaseTaxSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: wsMode, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, id: 71, keyword: 'sheet pan dinner', term: 'sheet pan dinner', workspace_id: 1 }];
    });

    const SYNC_URLS = ['/api/folders/12/taxonomy/sync', '/api/keywords/71/taxonomy/sync'];
    const withSyncApp = async (env, fn) => { const a = await createPooledTestApp({ sql: syncSql, env }); try { return await fn(a); } finally { await a.close(); } };
    let outbound = 0;
    await withSyncApp({}, async (a) => {
      await withMockedGlobalFetch(async () => { outbound++; return okJson({}); }, async () => {
        for (const u of SYNC_URLS) {
          const r = await postJson(a, u, { force_refresh: false });
          assert.deepEqual([r.statusCode, r.json().error], [503, 'FLEET_DISPATCH_UNCONFIGURED']);
        }
      });
      assert.equal(outbound, 0);
    });
    const ghDispatches = [];
    await withSyncApp({ GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' }, async (a) => {
      await withMockedGlobalFetch(async (url, init) => {
        const u = String(url); assert.equal(u.includes('pinterest.com'), false);
        ghDispatches.push({ url: u, body: JSON.parse(init.body) }); return new Response(null, { status: 204 });
      }, async () => {
        const rf = await postJson(a, SYNC_URLS[0], { force_refresh: true });
        const rk = await postJson(a, SYNC_URLS[1], { force_refresh: false });
        assert.deepEqual([rf.statusCode, rf.json().workflow, rf.json().mode, rk.statusCode, rk.json().workflow, rk.json().mode], [202, 'taxonomy-harvester.yml', 'campaign_sync', 202, 'taxonomy-harvester.yml', 'keyword_sync']);
      });
      assert.deepEqual([ghDispatches.length, ghDispatches[0].body.inputs.folder_id, ghDispatches[0].body.inputs.force_refresh, ghDispatches[1].body.inputs.keyword_id], [2, '12', 'true', '71']);
    });
    wsMode = 'direct';
    try {
      await withSyncApp({}, async (a) => {
        resetPinterestCircuitBreakerForTest();
        await tripPinterestCircuitBreaker({}, 'test_rl', 60, 'www');
        assert.deepEqual([(await postJson(a, SYNC_URLS[0], { execution_mode: 'direct' })).statusCode, (await postJson(a, SYNC_URLS[1], { execution_mode: 'direct' })).statusCode], [429, 429]);
        resetPinterestCircuitBreakerForTest();
        await withMockedGlobalFetch(async () => okJson({ resource_response: { data: { id: '9010', name: 'Sheet Pan Dinner', internal_search_count: 180000, seo_breadcrumbs: [{ name: 'Food' }] } } }), async () => {
          const r200f = await postJson(a, SYNC_URLS[0], { execution_mode: 'direct' });
          const r200k = await postJson(a, SYNC_URLS[1], { execution_mode: 'direct' });
          assert.deepEqual([r200f.statusCode, r200f.json().execution_mode, r200k.statusCode, r200k.json().execution_mode], [200, 'direct', 200, 'direct']);
        });
      });
    } finally { resetPinterestCircuitBreakerForTest(); }
  });

  it('honors canonical surface provenance, rethrows 42P01, defaults taxonomy refresh to 7d, and passes branch parity & a11y checks', async () => {
    invalidateFolderCache();
    const dedupSql = makeBaseTaxSql((q) => {
      if (/AS row_kind/i.test(q)) {
        return [
          { row_kind: 'counts', all_count: 3, active_serp_count: 2, displaced_vault_count: 0, newborn_count: 1, related_count: 0, zero_annotation_pins_count: 0 },
          { row_kind: 'pin', pin_id: '910000000777', surfaces: ['newborn'], title: 'Newborn Pin', save_count: 200, daily_save_velocity: 10, visual_annotations: ['Dinner'] }
        ];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: 180000, interest_id: '9010' }];
      if (/FROM keyword_expansions ke/i.test(q)) return [{ id: 91, term: 'healthy sheet pan', display_label: 'Healthy Sheet Pan', source_type: 'ideas_pivot', slug: 'healthy-sheet-pan', search_volume: 95000, interest_id: '9011', idea_url: 'https://www.pinterest.com/ideas/healthy-sheet-pan/9011/' }];
    });

    const kp = await getScopedTaxonomyIntelligence(dedupSql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all' });
    assert.equal(kp.surface_counts.active_serp, 2);
    assert.equal(kp.tabs.arbitrage_gaps, undefined);
    assert.equal((await getScopedTaxonomyPins(dedupSql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all', tags: ['Dinner'] })).pins[0].surface_badge, 'Newborn');

    invalidateFolderCache();
    const pg42Sql = makeBaseTaxSql((q) => {
      if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 13, workspace_id: 1, name: 'New Camp', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) throw Object.assign(new Error('missing workspace_settings'), { code: '42P01' });
    });
    await assert.rejects(() => getScopedTaxonomyIntelligence(pg42Sql, { scope: 'campaign', folderId: 12, workspaceId: 1 }), { code: '42P01' });
    await assert.rejects(() => createFolder(pg42Sql, { name: 'New Camp', workspaceId: 1, newborn_crawl_enabled: false }), { code: '42P01' });

    const vm = makeFoldersRig(async () => okJson({ settings: { taxonomy_refresh_days: 14 } })).appInstance;
    assert.deepEqual([vm.workspaceSettingsDefaults.taxonomy_refresh_days, vm.formatTaxonomyRefreshLabel(null), vm.formatTaxonomyRefreshLabel(0)], [7, 'Every 7d', 'Manual']);
    await vm.fetchWorkspaceSettingsDefaults();
    assert.equal(vm.workspaceSettingsDefaults.taxonomy_refresh_days, 14);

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
    const hdMatching = parityRows.filter((row) => matchesTaxonomyBranch(resolveRowTaxonomyBranch(row), 'Home Decor', { isStandalone: row.is_standalone }));
    assert.equal(hdNode.annotation_count, 2);
    assert.equal(hdMatching.length, hdNode.annotation_count, 'L1 Home Decor capsule & Matching Terms must have exact 1:1 count parity (excluding Vehicles > Home Decor)');
    assert.equal(resolveRowTaxonomyBranch({ slug: 'lighting', label: 'Lighting', category_tree: 'Home Decor > Lighting' }), 'Home Decor');
    const lightMatching = parityRows.filter((row) => matchesTaxonomyBranch(resolveRowTaxonomyBranch(row), 'Home Decor > Lighting', { isStandalone: row.is_standalone }));
    assert.deepEqual(lightMatching.map((r) => r.slug), ['pendant-light'], 'Self-leaf Lighting must belong strictly to Home Decor, matching Home Decor > Lighting capsule');

    // P3-2: A11y & microcopy polish on unified Master-Detail Campaign Taxonomy view
    const taxHtml = getCampaignFoldersPageHtml({ activeTab: 'taxonomy', campaignId: 12 });
    assert.ok(taxHtml.includes('role="switch"') && taxHtml.includes(':aria-pressed="taxStudioBranchFilter === cap.path'), 'Switch & capsule buttons must expose ARIA state');
    assert.ok(taxHtml.includes('Filter terms…') && taxHtml.includes('x-text="taxStudioSyncBtnText()"'));
    vm.taxStudioSyncing = true;
    const syncingTxt = vm.taxStudioSyncBtnText();
    Object.assign(vm, { taxStudioSyncing: false, taxStudioSyncCooldownSec: 12 });
    assert.deepEqual([syncingTxt, vm.taxStudioSyncBtnText()], ['Syncing…', 'Queued (12s)'], 'H14 Sync button copy moved into taxStudioSyncBtnText()');
  });

  it('joins campaign_pin_graph_seeds directly without ^seed: wrappers and propagates linkedQueries + primary_keyword in Keyword Taxonomy', async () => {
    invalidateWorkspaceCaches(1);
    const campSqlLog = [];
    const campSql = makeBaseTaxSql((q) => {
      campSqlLog.push(q);
      if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', all_count: 1, active_serp_count: 0, displaced_vault_count: 0, newborn_count: 0, related_count: 1, zero_annotation_pins_count: 0 }];
    });
    await getScopedTaxonomyIntelligence(campSql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'related', includeRelated: true });
    const campRelQ = campSqlLog.find((q) => /FROM campaign_pin_graph_seeds cpgs/i.test(q)) || '';
    assert.ok(campRelQ.includes('cpgs.seed_pin_id'), 'Campaign Taxonomy must join campaign_pin_graph_seeds directly');
    assert.equal(campRelQ.includes("'^seed:'"), false, 'Kernel 1 removes legacy ^seed: regex wrappers');

    const kwSqlLog = [];
    const kwParamsLog = [];
    const kwSql = makeBaseTaxSql((q, params) => {
      kwSqlLog.push(q);
      kwParamsLog.push(params);
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', canonical_keyword: 'sheet pan dinner', slug: 'easy-sheet-pan-dinner' }];
      if (/FROM keyword_expansions ke/i.test(q)) return [{ id: 91, seed_keyword_id: 71, seed_term: 'easy sheet pan dinner', term: 'quick sheet pan meals', expanded_term: 'quick sheet pan meals', slug: 'quick-sheet-pan-meals' }];
      if (/AS row_kind/i.test(q)) return [{ row_kind: 'counts', all_count: 2, active_serp_count: 0, displaced_vault_count: 0, newborn_count: 1, related_count: 1, zero_annotation_pins_count: 0 }];
    });
    await getScopedTaxonomyIntelligence(kwSql, { scope: 'keyword', keywordId: 71, workspaceId: 1, surface: 'all', includeRelated: true });
    const kwRelIdx = kwSqlLog.findIndex((q) => /FROM campaign_pin_graph_seeds cpgs/i.test(q));
    assert.ok(kwRelIdx >= 0, 'Expected Keyword Taxonomy SQL to include campaign_pin_graph_seeds');
    const kwRelQ = kwSqlLog[kwRelIdx];
    assert.ok(kwRelQ.includes('cpgs.seed_pin_id'));
    assert.equal(kwRelQ.includes("'^seed:'"), false);
    assert.ok(kwRelQ.includes("wnp.crossover_blueprint->>'primary_keyword'"), 'Keyword Taxonomy Newborn SQL must match crossover_blueprint primary_keyword');
    const flatArrParams = kwParamsLog[kwRelIdx].filter((p) => Array.isArray(p)).flat();
    assert.ok(flatArrParams.includes('easy sheet pan dinner') && flatArrParams.includes('sheet pan dinner') && flatArrParams.includes('quick sheet pan meals'), 'Keyword Taxonomy SQL must bind seed, canonical_keyword, and linked expansions');
  });

  it('[G2] keeps Campaign Overview Related pins intact when taxonomy_scope_include_related = false', async () => {
    invalidateWorkspaceCaches(1);
    const overviewQueries = [];
    const sql = createMockSql((q) => {
      overviewQueries.push(q);
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ id: 12, workspace_id: 1, name: 'Test Camp', metadata: { taxonomy_scope_include_related: false }, ws_taxonomy_refresh_days: 7, ws_taxonomy_scope_include_related: true }];
      }
      if (/FROM keyword_folder_items i/i.test(q)) return [];
      if (/pin_graph_seeds_count/i.test(q)) return [{ pin_graph_seeds_count: 1, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 0 }];
      if (/WITH membership_union AS/i.test(q)) {
        return [{
          pin_id: '800100200300', title: 'Related Overview Pin', domain: 'blog.example',
          save_count: 120, pin_status: 'live', is_deleted: false,
          surfaces: ['related'], is_tracked_pin: true, tracked_sources: ['related'],
          has_active_rank: false, has_vault_rank: false, rankings: [], matched_keywords: [],
          _filtered_total: 1, _sql_summary: { total_unique_pins: 1, unique_creative_pins_count: 1, related_pins_count: 1, tracked_pins_count: 1 }
        }];
      }
      if (/FROM\s*\(\s*SELECT DISTINCT/i.test(q) || /AS cnt\b/i.test(q)) return [{ cnt: 1 }];
      return [];
    });
    const ov = await calculateFolderCrossover(sql, 12, { workspaceId: 1 });
    assert.ok(overviewQueries.some((q) => /FROM campaign_pin_graph_seeds/i.test(q)), 'Overview membership SQL must still include campaign_pin_graph_seeds');
    assert.equal(ov.summary.related_pins_count, 1);
    assert.equal(ov.summary.scope_counts.related_only, 1);
  });
});
