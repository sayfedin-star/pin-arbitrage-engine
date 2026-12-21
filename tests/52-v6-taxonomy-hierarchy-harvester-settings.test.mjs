/**
 * tests/52-v6-taxonomy-hierarchy-harvester-settings.test.mjs
 *
 * V6 Taxonomy Hierarchy (Choice 1A/2A), Zero-Cookie Harvester (Choice 3A/4A/5B),
 * Pin Dossier Branch Dominance & /settings Overhaul Behavioral Suite (< 445 LOC, 0 node:fs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { STANDALONE_TREE_KEY, classifyInterestHierarchy, matchesTaxonomyBranch, buildUnifiedCategoryTrees } from '../src/domain/taxonomy-tree.mjs';
import { buildCanonicalTaxonomyChain } from '../src/modules/keywords/taxonomy-service.mjs';
import { getScopedTaxonomyIntelligence } from '../src/modules/keywords/scoped-taxonomy-engine.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { isInterestTaxonomyFresh, setInterestTaxonomyCacheEntry, setInterestTaxonomyCacheBatch } from '../src/modules/keywords/trends-cache.mjs';
import { clearInterestVolumeCachesForTest, fetchPinterestInterestTaxonomyOutcome } from '../src/modules/keywords/trends-interest.mjs';
import { collectShardedGlobalDueTerms } from '../scripts/lib/taxonomy-harvester-queries.mjs';
import { harvestTaxonomyForScope } from '../scripts/lib/taxonomy-harvester-core.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TWO_WS = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const LOCKED_DOSSIER_KEYS = [
  'campaigns', 'creative', 'creator_summary', 'domain_summary', 'dual_serp', 'focused_keyword_id',
  'newborn_context', 'pin_id', 'related_pins', 'seo', 'success', 'trajectory', 'watchlist'
];

describe('52A. Choice 1A Standalone Isolation & Choice 2A Self-Leaf Folding / Set-Dedup / Strict Boundaries', () => {
  it('enforces Choice 1A standalone isolation, buildCanonicalTaxonomyChain empty/self-only guard, and strict branch boundaries', () => {
    const st = classifyInterestHierarchy({ slug: 'air-fryer-hacks', label: 'Air Fryer Hacks', interestId: '9123456', mapped: true, links: [{ name: 'Air Fryer Hacks', url: 'https://www.pinterest.com/ideas/air-fryer-hacks/9123456/', id: '9123456' }] });
    assert.deepEqual([st.is_standalone, st.category_tree, st.parent_branch, st.display_links.length, st.standalone_url], [true, '', '', 0, 'https://www.pinterest.com/ideas/air-fryer-hacks/9123456/']);
    const hier = classifyInterestHierarchy({
      slug: 'wrap-recipes', label: 'Wrap Recipes', interestId: '92001', mapped: true,
      links: [{ name: 'Food', id: '9001' }, { name: 'Meal Planning', id: '9002' }, { name: 'Lunch', id: '9003' }, { name: 'Wrap Recipes', id: '92001' }]
    });
    assert.deepEqual([hier.is_standalone, hier.parent_branch], [false, 'Food > Meal Planning > Lunch']);
    assert.deepEqual(hier.display_links.map((l) => l.branch_path), ['Food', 'Food > Meal Planning', 'Food > Meal Planning > Lunch']);
    const spoof = classifyInterestHierarchy({ slug: 'phish-test', label: 'Phish Test', interestId: '91234', mapped: true, canonicalUrl: 'https://evil.com/pinterest.com/ideas/phish/', links: [{ name: 'Phish Test', url: 'https://evil.com/login' }] });
    assert.equal(spoof.standalone_url, 'https://www.pinterest.com/ideas/phish-test/91234/');
    const safeChain = buildCanonicalTaxonomyChain([{ name: 'Food', url: 'https://evil.com/pinterest.com/ideas/food/' }, { name: 'Lunch', url: 'https://evil.com/login' }], { keyword: 'Wrap Recipes', interestId: '92001' });
    assert.ok(safeChain.every((c) => /^https:\/\/www\.pinterest\.com\/ideas\//.test(c.url)), 'Spoofed non-Pinterest /ideas/ hosts must be rejected');

    assert.deepEqual(buildCanonicalTaxonomyChain([], { keyword: 'Wrap Recipes', interestId: '92001' }), []);
    assert.deepEqual(buildCanonicalTaxonomyChain([{ name: 'Wrap Recipes' }], { keyword: 'Wrap Recipes', interestId: '92001' }), []);
    const realChain = buildCanonicalTaxonomyChain(['Food', 'Lunch'], { keyword: 'Wrap Recipes', interestId: '92001', searchVolume: 45000 });
    assert.deepEqual(realChain.map((c) => c.name), ['Food', 'Lunch', 'Wrap Recipes']);
    assert.equal(realChain[2].search_volume, 45000);

    // Strict segment-boundary matching: Food > Meat MUST NOT match Food > Meatless
    assert.equal(matchesTaxonomyBranch('Food > Meatless > Tofu', 'Food > Meat'), false);
    assert.equal(matchesTaxonomyBranch('Food > Meatballs', 'Food > Meat'), false);
    assert.equal(matchesTaxonomyBranch('Food > Meat > Beef', 'Food > Meat'), true);
    assert.equal(matchesTaxonomyBranch('', STANDALONE_TREE_KEY, { isStandalone: true }), true);
    assert.equal(matchesTaxonomyBranch('Food > Meat', STANDALONE_TREE_KEY, { isStandalone: false }), false);

    // Self-leaf folding + set-deduplicated pin_count + honest Day-1 null velocity + 0 fake L1s
    const pinMetrics = new Map([[1, { saves: 500, vel: null }], [2, { saves: 900, vel: null }], [3, { saves: 300, vel: 14.2 }]]);
    const unified = buildUnifiedCategoryTrees([
      { slug: 'wrap-recipes', label: 'Wrap Recipes', taxonomy_status: 'mapped', category_tree: 'Food > Meal Planning > Lunch > Wrap Recipes', pin_keys: [1], search_volume: 120000 },
      { slug: 'chicken-wraps', label: 'Chicken Wraps', taxonomy_status: 'mapped', category_tree: 'Food > Meal Planning > Lunch > Chicken Wraps', pin_keys: [1, 2], search_volume: 95000 },
      { slug: 'air-fryer-hacks', label: 'Air Fryer Hacks', taxonomy_status: 'mapped', is_standalone: true, pin_keys: [3], search_volume: 88000 }
    ], { pinMetricsByKey: pinMetrics });
    assert.equal(unified.category_trees.length, 1, 'Self-leaves must unify under Food > Meal Planning > Lunch with 0 fake L1s');
    assert.deepEqual([unified.category_trees[0].category_tree, unified.category_trees[0].pin_count, unified.category_trees[0].velocity_sum], ['Food > Meal Planning > Lunch', 2, null]);
    assert.deepEqual([unified.taxonomy_hierarchy.roots.length, unified.taxonomy_hierarchy.roots[0].name], [1, 'Food']);
    assert.deepEqual(
      [unified.taxonomy_hierarchy.standalone.key, unified.taxonomy_hierarchy.standalone.annotation_count, unified.taxonomy_hierarchy.standalone.pin_count, unified.taxonomy_hierarchy.standalone.velocity_sum],
      [STANDALONE_TREE_KEY, 1, 1, 14.2]
    );
  });

  it('verifies GET /api/folders/:id/taxonomy/pins?tree=, unmapped freshness seam, Keyword discovery union & Pin Dossier branch dominance', async () => {
    const fifteenDaysAgo = new Date(Date.now() - (15 * 86_400_000)).toISOString();
    const campSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Lunch Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ extraction_targets: { taxonomy_refresh_days: 7, taxonomy_unmapped_retry_days: 30 } }];
      if (/AS row_kind/i.test(q)) {
        return [
          { row_kind: 'counts', all_count: 2, active_serp_count: 2, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 },
          { row_kind: 'pin', pin_id: '910000000801', kw_ids: [1], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 1, title: 'High Protein Chicken Wrap', image_url: 'https://i.pinimg.com/736x/aa/bb/cc.jpg', domain: 'wraps.example', destination_url: 'https://wraps.example/1', save_count: 400, repin_count: 50, daily_save_velocity: null, visual_annotations: ['Wrap Recipes', 'Chicken Wraps', 'Unmapped Retry Ok'] },
          { row_kind: 'pin', pin_id: '910000000802', kw_ids: [1], surfaces: ['active_serp'], is_tombstoned: false, rank_position: 2, title: 'Solo Idea Wrap', image_url: 'https://i.pinimg.com/736x/aa/bb/cd.jpg', domain: 'solo.example', destination_url: 'https://solo.example/2', save_count: 700, repin_count: 80, daily_save_velocity: 18.5, visual_annotations: ['Solo Idea'] }
        ];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q)) {
        return [
          { slug: 'wrap-recipes', mapped: true, interest_id: '92001', search_volume: 120000, has_explicit_volume: true, breadcrumbs: ['Food', 'Meal Planning', 'Lunch', 'Wrap Recipes'], updated_at: new Date().toISOString() },
          { slug: 'chicken-wraps', mapped: true, interest_id: '92002', search_volume: 95000, has_explicit_volume: true, breadcrumbs: ['Food', 'Meal Planning', 'Lunch', 'Chicken Wraps'], updated_at: new Date().toISOString() },
          { slug: 'solo-idea', mapped: true, interest_id: '92099', search_volume: 65000, has_explicit_volume: true, breadcrumbs: ['Solo Idea'], updated_at: new Date().toISOString() },
          { slug: 'unmapped-retry-ok', mapped: false, updated_at: fifteenDaysAgo }
        ];
      }
      return [];
    });

    const intel = await getScopedTaxonomyIntelligence(campSql, { scope: 'campaign', folderId: 12, workspaceId: 1, surface: 'all' });
    assert.deepEqual([intel.telemetry.fresh_count, intel.telemetry.standalone_count], [4, 1]);
    assert.equal('category_trees' in intel, false);
    assert.equal('explorer' in intel, false);
    assert.equal(intel.tabs.hierarchy_tree.roots[0].name, 'Food');

    const app = await createPooledTestApp({ sql: campSql });
    try {
      const rTree = await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?tree=Food%20%3E%20Meal%20Planning', headers: H(1) });
      assert.deepEqual([rTree.statusCode, rTree.json().mode, rTree.json().pins[0].daily_save_velocity], [200, 'tree', null]);
      assert.deepEqual(rTree.json().pins[0].matching_tags, ['Wrap Recipes', 'Chicken Wraps']);
      const rSt = await app.inject({ method: 'GET', url: `/api/folders/12/taxonomy/pins?tree=${STANDALONE_TREE_KEY}`, headers: H(1) });
      assert.deepEqual([rSt.statusCode, rSt.json().pins[0].matching_tags], [200, ['Solo Idea']]);
      const rMiss = await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?tree=Food%20%3E%20Meat', headers: H(1) });
      assert.deepEqual([rMiss.statusCode, rMiss.json().total], [200, 0]);
    } finally { await app.close(); }

    // Keyword Studio full discovery pin union (Active + Vault + non-repin Newborn), Row 5 serpIntelV6 strictly organic
    const kwSql = createMockSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords\b/i.test(q)) return [{ id: 55, keyword: 'chicken wraps', last_crawled_at: '2026-12-09T01:00:00Z' }];
      if (/FROM keyword_serp_positions ksp/i.test(q) && /is_displaced = FALSE/i.test(q)) {
        return [
          { pin_id: '701', rank_position: 1, title: 'Active Wrap 1', domain: 'a.example', save_count: 1000, daily_save_velocity: null, visual_annotations: ['Wrap Recipes'] },
          { pin_id: '711', rank_position: 2, title: 'Active Wrap 2', domain: 'a.example', save_count: 900, daily_save_velocity: null, visual_annotations: ['Wrap Recipes'] },
          { pin_id: '712', rank_position: 3, title: 'Active Wrap 3', domain: 'a.example', save_count: 800, daily_save_velocity: null, visual_annotations: ['Wrap Recipes'] }
        ];
      }
      if (/FROM keyword_serp_positions ksp/i.test(q) && /is_displaced = TRUE/i.test(q)) return [{ pin_id: '702', last_known_rank: 9, title: 'Vault Wrap', domain: 'v.example', save_count: 500, daily_save_velocity: 12, is_displaced: true, visual_annotations: ['Vault Tag'] }];
      if (/WITH paged_wnp AS/i.test(q)) {
        return [
          { pin_id: '703', title: 'Newborn Wrap', domain: 'n.example', save_count: 20, daily_save_velocity: 50, stage: 'discovered', is_repin: false, visual_annotations: ['Newborn Tag'] },
          { pin_id: '704', title: 'Newborn Repin', domain: 'r.example', save_count: 90, daily_save_velocity: 90, stage: 'discovered', is_repin: true, visual_annotations: ['Repin Excluded Tag'] }
        ];
      }
      if (/FROM pinterest_interest_taxonomy/i.test(q)) return [{ slug: 'chicken-wraps', updated_at: '2026-12-10T02:00:00.000Z', mapped: true, interest_id: '92001', search_volume: 120000, has_explicit_volume: true, breadcrumbs: ['Food', 'Lunch', 'Wrap Recipes'] }];
      return [];
    });
    const comp = await getKeywordSERPComparison(kwSql, 55, null, { workspaceId: 1 });
    assert.equal('visual_intelligence' in comp, false);
    assert.equal('taxonomy_explorer' in comp, false);
    assert.equal('tag_frequencies' in comp, false);
    assert.equal(comp.taxonomy_updated_at, '2026-12-10T02:00:00.000Z');
    assert.deepEqual(comp.core_anchors, [{ tag: 'wrap recipes', count: 3 }]);

    // Keyword UI VM: segment-clickable breadcrumbs, honest Day-1 '—', organic serpIntelV6 purity & Branch Pins sort
    const kwRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()', pathname: '/keywords/chicken-wraps'
    });
    const kw = kwRig.appInstance;
    kw.selectedKeyword = { id: 55, keyword: 'chicken wraps' };
    kw.displacedPins = [{ pin_id: '702', last_known_rank: 9, title: 'Vault Wrap', save_count: 500, daily_save_velocity: null, is_displaced: true, visual_annotations: ['Chicken Wraps'] }];
    kw.newbornPins = [
      { pin_id: '703', title: 'Newborn Wrap', save_count: 20, daily_save_velocity: 30, stage: 'discovered', is_repin: false, visual_annotations: ['Wrap Recipes'] },
      { pin_id: '704', title: 'Newborn Repin', save_count: 90, daily_save_velocity: 99, stage: 'discovered', is_repin: true, visual_annotations: ['Wrap Recipes'] }
    ];
    kw.selectedKeywordDetails = {
      keyword: { id: 55, keyword: 'chicken wraps' },
      current_pins: [{ pin_id: '701', rank_position: 1, title: 'Active Wrap', save_count: 1000, daily_save_velocity: null, visual_annotations: ['Wrap Recipes'] }],
      dropped_out_pins: kw.displacedPins,
      newborn_pins: kw.newbornPins,
      taxonomy_updated_at: '2026-12-10T02:00:00.000Z',
      core_anchors: [{ tag: 'wrap recipes', count: 1 }]
    };
    kw._recomputePinScopes();
    assert.deepEqual([kw.serpIntelV6.total, kw.serpIntelV6.benchmarks.p1Floor, kw.taxStudioFormatVel(null), kw.taxStudioFormatPinVel({ is_day1_blocked: true })], [1, 1000, '—', 'Day 1']);
    kw.taxStudioApplyPayload({
      surface: 'all', include_related: true,
      surface_counts: { all: 3, active_serp: 2, displaced_vault: 0, newborn: 1, related: 0 },
      telemetry: { total_pins: 3, total_unique_slugs: 2, mapped_count: 2, due_count: 0, coverage_pct: 100 },
      category_capsules: [{ path: 'Food', name: 'Food', kind: 'branch', term_count: 2, mapped_count: 2, coverage_pct: 100, pin_count: 3, share_pct: 100, velocity_sum: 30 }],
      tabs: { hierarchy_tree: { roots: [{ path: 'Food', name: 'Food', depth: 0, term_count: 2, mapped_count: 2, coverage_pct: 100, pin_count: 3, share_pct: 100, children: [{ path: 'Food > Lunch', name: 'Lunch', depth: 1, term_count: 2, mapped_count: 2, coverage_pct: 100, pin_count: 3, share_pct: 100 }] }], standalone: null }, top_interests: [], arbitrage_gaps: [], pairs_triplets: { active_mode: 'pairs', pairs: [], pairs_total: 0, triplets: [], triplets_total: 0 }, unmapped_emerging: { zero_annotation_pins_count: 0, unmapped_count: 0, pending_count: 0, terms: [] } }
    });
    assert.equal(kw.taxStudioCapsules[0].name, 'Food');
    kw.taxStudioInspectBranch({ path: 'Food > Lunch', name: 'Lunch' });
    assert.deepEqual([kw.taxStudioInspector.active, kw.taxStudioInspector.tree], [true, 'Food > Lunch']);

    // Pin Dossier exact 6 DB queries & 13 locked keys (legacy dominant_category_trees purged)
    const pinSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH pin_row AS/i.test(q)) {
        return [{
          pin_id: '900000005555', title: 'Chicken Wrap', clean_domain: 'wraps.example', destination_url: 'https://wraps.example/a',
          is_linkless: false, is_repin: false, has_domain_dossier: true, domain_is_watchlisted: false, dir_total_pins: 1,
          visual_annotations: ['Wrap Recipes', 'Chicken Wraps'],
          taxonomy_cache_rows: [
            { filter_key: 'wrap-recipes', payload: { mapped: true, seo_breadcrumbs: ['Food', 'Meal Planning', 'Lunch', 'Wrap Recipes'], internal_search_count: 120000 } },
            { filter_key: 'chicken-wraps', payload: { mapped: true, seo_breadcrumbs: ['Food', 'Meal Planning', 'Lunch', 'Chicken Wraps'], internal_search_count: 95000 } }
          ],
          save_count: 450, repin_count: 60, is_hydrated: true, metadata: {}
        }];
      }
      return [];
    });
    const pinApp = await createPooledTestApp({ sql: pinSql });
    try {
      const rPin = await pinApp.inject({ method: 'GET', url: '/api/pins/900000005555', headers: H(1) });
      assert.equal(rPin.statusCode, 200);
      assert.deepEqual(Object.keys(rPin.json()).sort(), LOCKED_DOSSIER_KEYS);
      assert.equal('dominant_category_trees' in rPin.json().seo, false);
      assert.equal(rPin.json().seo.pin_category_rows.length, 2);
      assert.equal(pinSql.calls.filter((c) => !/FROM workspaces w/i.test(c.sql)).length, 6);
    } finally { await pinApp.close(); }
  });
});

describe('52B. Choice 3A/4A/5B Zero-Cookie Harvester, HOT Cache, Anti-Poisoning, Sharding & DB Lifecycle', () => {
  it('enforces pre-LIMIT freshness SQL, PG16 HOT updates, strict anti-poisoning, graduated unmapped jitter, disjoint shards & Phase-2 DB disconnect', async () => {
    clearInterestVolumeCachesForTest();

    // 1. Single set-based pre-LIMIT SQL freshness join (terms #1501+ not starved) + scheduled minAnnotationPins
    const preLimitSql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q) && !/FROM candidate_totals ct/i.test(q)) {
        return [{ id: 12, folder_id: 12, workspace_id: 1, name: 'PL', metadata: {}, ws_targets: { taxonomy_refresh_days: 7, taxonomy_unmapped_retry_days: 30, taxonomy_min_annotation_pins: 2 } }];
      }
      if (/FROM candidate_totals ct/i.test(q)) {
        return [{
          total_candidates: 1, slug: 'deep-term-1501', term: 'Deep Term 1501', tier: 3,
          workspace_id: 1, folder_ids: [12], keyword_id: null, refresh_days: 7, ann_mapped_days: 60,
          annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 2, velocity_sum: 10, max_saves: 100,
          pit_mapped: null, pit_updated_at: null
        }];
      }
      return [];
    });
    const plRes = await collectShardedGlobalDueTerms(preLimitSql, {
      mode: 'campaign_sync', workspaceId: 1, folderId: 12, triggerSource: 'fanout', forceRefresh: false
    });
    const annQ = preLimitSql.calls.find((c) => /FROM candidate_totals ct/i.test(c.sql));
    assert.ok(annQ && annQ.sql.includes('LEFT JOIN pinterest_interest_taxonomy pit') && annQ.sql.includes('pit.slug IS NULL'));
    assert.equal(/FROM candidate_totals ct[\s\S]*\bLIMIT\s+\d+/i.test(annQ.sql), false, 'Set-based harvest query must be uncapped (no LIMIT 1500/5000)');
    assert.match(annQ.sql, /HAVING COUNT\(DISTINCT pt\.pin_id\) >= ss\.min_annotation_pins/i);
    assert.deepEqual(plRes.shardDue.map((d) => d.slug), ['deep-term-1501']);

    // 2. PG16 HOT-update SQL check on single & batch writes
    const hotSql = createMockSql(() => []);
    await setInterestTaxonomyCacheEntry(hotSql, 'wrap-recipes', { mapped: true });
    await setInterestTaxonomyCacheBatch(hotSql, [{ slug: 'wrap-recipes', payload: { mapped: true } }]);
    assert.equal(hotSql.calls.length, 2);
    for (const c of hotSql.calls) assert.match(c.sql, /pinterest_interest_taxonomy\.expires_at\s*>\s*NOW\(\)\s*\+\s*INTERVAL\s*'50 years'/i);

    // 3. Anti-poisoning: /login/ & /challenge/ redirects, HTTP 200 failure/error envelopes & CircuitBreakerOpenError
    const poisonWrites = [];
    const poisonSql = createMockSql((q) => { if (/INSERT INTO pinterest_interest_taxonomy/i.test(q)) poisonWrites.push(q); return []; });
    const cases = [
      { slug: 't-login', fn: async () => new Response(null, { status: 302, headers: { location: 'https://www.pinterest.com/login/?next=/ideas/t-login/' } }), expReason: 'soft_block_redirect', expStatus: 403 },
      { slug: 't-chal', fn: async () => ({ status: 200, ok: true, redirected: true, url: 'https://www.pinterest.com/challenge/', headers: new Headers(), json: async () => ({}) }), expReason: 'soft_block_redirect', expStatus: 403 },
      { slug: 't-fail', fn: async () => okJson({ resource_response: { status: 'failure', error: { message: 'rate limited', http_status: 429 } } }), expReason: 'resource_failure_envelope', expStatus: 429 },
      { slug: 't-err', fn: async () => okJson({ resource_response: { status: 'success', error: { code: 'ERR_UPSTREAM' }, data: null } }), expReason: 'resource_failure_envelope', expStatus: 429 },
      { slug: 't-cb', fn: async () => { throw Object.assign(new Error('CB open'), { name: 'CircuitBreakerOpenError', code: 'CIRCUIT_BREAKER_OPEN' }); }, expReason: 'circuit_breaker_open', expStatus: 429 }
    ];
    for (const tc of cases) {
      const out = await fetchPinterestInterestTaxonomyOutcome(tc.slug, { sql: poisonSql, force: true, fetchImpl: tc.fn });
      assert.deepEqual([out.outcome, out.transient_error, out.reason, out.http_status], ['transient_error', true, tc.expReason, tc.expStatus]);
    }
    assert.equal(poisonWrites.length, 0);
    const cleanNonIdea = await fetchPinterestInterestTaxonomyOutcome('t-search-redir', {
      sql: poisonSql, force: true, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://www.pinterest.com/search/pins/?q=foo' } })
    });
    assert.deepEqual([cleanNonIdea.outcome, cleanNonIdea.reason, poisonWrites.length], ['unmapped', 'redirect_non_idea', 1]);
    const blockIdea = await fetchPinterestInterestTaxonomyOutcome('block-printing', {
      sql: poisonSql, force: true,
      fetchImpl: async () => ({
        status: 200, ok: true, redirected: true, url: 'https://www.pinterest.com/ideas/block-printing/912345/',
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ resource_response: { data: { id: '912345', name: 'Block Printing', internal_search_count: 42000, seo_breadcrumbs: ['Art', 'Printmaking'] } } })
      })
    });
    assert.deepEqual([blockIdea.outcome, blockIdea.data?.interest_id], ['mapped', '912345']);

    // 4. Graduated unmapped retry days + deterministic ±10% jitter
    const nowMs = Date.parse('2026-12-10T00:00:00Z');
    const d15 = new Date(nowMs - (15 * 86_400_000)).toISOString();
    const d35 = new Date(nowMs - (35 * 86_400_000)).toISOString();
    assert.deepEqual([
      isInterestTaxonomyFresh(d15, 7, { nowMs, mapped: true, unmappedRefreshDays: 30 }),
      isInterestTaxonomyFresh(d15, 7, { nowMs, mapped: false, unmappedRefreshDays: 30 }),
      isInterestTaxonomyFresh(d35, 7, { nowMs, mapped: false, unmappedRefreshDays: 30 })
    ], [false, true, false]);
    const j1 = isInterestTaxonomyFresh(new Date(nowMs - (6.6 * 86_400_000)).toISOString(), 7, { nowMs, jitterSlug: 'steady-slug' });
    const j2 = isInterestTaxonomyFresh(new Date(nowMs - (6.6 * 86_400_000)).toISOString(), 7, { nowMs, jitterSlug: 'steady-slug' });
    assert.equal(j1, j2);

    // 5. Disjoint Wi ∩ Wj = ∅ modulo sharding + Choice 5B min-active refreshDays
    const shardSql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q) && !/FROM candidate_totals ct/i.test(q)) {
        return [
          { folder_id: 1, workspace_id: 1, name: 'C30', metadata: { taxonomy_refresh_days: 30 }, ws_targets: { taxonomy_refresh_days: 30 } },
          { folder_id: 2, workspace_id: 2, name: 'C7', metadata: { taxonomy_refresh_days: 7 }, ws_targets: { taxonomy_refresh_days: 30 } }
        ];
      }
      if (/FROM candidate_totals ct/i.test(q)) {
        const rows = Array.from({ length: 12 }, (_, i) => ({
          total_candidates: 13, slug: `shared-term-${i}`, term: `Shared Term ${i}`, tier: 1,
          workspace_id: i === 0 ? null : 1, folder_ids: i === 0 ? [1, 2] : [1], keyword_id: i + 1,
          refresh_days: i === 0 ? 7 : 30, ann_mapped_days: 60, annotation_cooldown_days: 60, unmapped_retry_days: 30,
          pin_count: 0, velocity_sum: 0, max_saves: 0, pit_mapped: null, pit_updated_at: null
        }));
        rows.push({
          total_candidates: 13, slug: 'fast-only-term', term: 'Fast Only Term', tier: 1,
          workspace_id: 2, folder_ids: [2], keyword_id: 99, refresh_days: 7, ann_mapped_days: 60,
          annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0,
          pit_mapped: null, pit_updated_at: null
        });
        return rows;
      }
      return [];
    });
    const all0 = await collectShardedGlobalDueTerms(shardSql, { mode: 'scheduled_due', workerIndex: 0, workerTotal: 1 });
    const mergedShared = all0.shardDue.find((x) => x.slug === 'shared-term-0');
    assert.deepEqual([mergedShared?.refreshDays, mergedShared?.workspaceId], [7, null], 'Cross-workspace shared slug must use min refreshDays=7 & workspaceId=null');
    assert.equal(all0.shardDue.find((x) => x.slug === 'fast-only-term')?.workspaceId, 2);
    const union = new Set();
    for (let wi = 0; wi < 4; wi++) {
      const part = await collectShardedGlobalDueTerms(shardSql, { mode: 'scheduled_due', workerIndex: wi, workerTotal: 4 });
      for (const s of part.shardDue.map((x) => x.slug)) {
        assert.equal(union.has(s), false, `Shard collision on ${s}: Wi ∩ Wj must be empty`);
        union.add(s);
      }
    }
    assert.equal(union.size, all0.globalDueCount);

    // 6. Phase-2 DB disconnect & Phase-3 reconnect lifecycle
    const events = [];
    const phase1Sql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q) && !/FROM candidate_totals ct/i.test(q)) return [{ folder_id: 12, workspace_id: 1, name: 'LC', metadata: {}, ws_targets: {} }];
      if (/FROM candidate_totals ct/i.test(q)) {
        return [{
          total_candidates: 1, slug: 'lifecycle-wrap', term: 'Lifecycle Wrap', tier: 1,
          workspace_id: 1, folder_ids: [12], keyword_id: 1, refresh_days: 7, ann_mapped_days: 60,
          annotation_cooldown_days: 60, unmapped_retry_days: 30, pin_count: 0, velocity_sum: 0, max_saves: 0,
          pit_mapped: null, pit_updated_at: null
        }];
      }
      return [];
    });
    phase1Sql.end = async () => { events.push('p1_end'); };
    const phase3Sql = createMockSql((q) => { if (/INSERT INTO pinterest_interest_taxonomy/i.test(q)) events.push('p3_write'); return []; });
    phase3Sql.end = async () => { events.push('p3_end'); };
    await harvestTaxonomyForScope(phase1Sql, {
      mode: 'campaign_sync', workspaceId: 1, folderId: 12, forceRefresh: true, concurrency: 1, jitterMinMs: 0, jitterMaxMs: 0,
      reconnectSqlFn: async () => { events.push('p3_open'); return phase3Sql; },
      fetchOutcomeFn: async () => {
        events.push('p2_http');
        return { outcome: 'mapped', found: true, transient_error: false, http_status: 200, data: { id: '7771', name: 'Lifecycle Wrap', internal_search_count: 1000, seo_breadcrumbs: ['Food', 'Lunch'] } };
      }
    });
    assert.deepEqual(events, ['p1_end', 'p2_http', 'p3_open', 'p3_write', 'p3_end', 'p3_open', 'p3_end']);
  });
});

describe('52C. /settings Overhaul Round-Trip, Strict 400 Validation, Locked 5-Key Targets, Reset & SSR/Alpine Audits', () => {
  it('round-trips all 6 taxonomy + watchlist auto-related settings, rejects invalid payloads with 400, locks 5 extraction_targets keys & passes Reset/SSR/Alpine gates', async () => {
    let storedRow = null;
    const settingsSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/INSERT INTO workspace_settings/i.test(q)) {
        const extRaw = vals[11]?.value ?? vals[11];
        const pgRaw = vals[12]?.value ?? vals[12];
        storedRow = {
          workspace_id: vals[0], max_pin_age_days: vals[1], min_repin_count: vals[2], min_save_count: vals[3],
          default_serp_top_n: vals[4], auto_track_serp_creators: vals[5], default_newborn_cadence_days: vals[6],
          watchlist_daily_metrics_enabled: vals[7], watchlist_full_sweep_enabled: vals[8], watchlist_sweep_interval_days: vals[9],
          execution_mode: vals[10], extraction_targets: typeof extRaw === 'string' ? JSON.parse(extRaw) : extRaw,
          pin_graph_rules: typeof pgRaw === 'string' ? JSON.parse(pgRaw) : pgRaw, guest_only_discovery: vals[13],
          watchlist_pins_auto_related_enabled: vals[14], watchlist_pins_related_limit: vals[15],
          has_cookie: false, cookie_health: 'missing', cookie_checked_at: null, cookie_last_error: null
        };
        return [storedRow];
      }
      if (/FROM workspace_settings/i.test(q)) return storedRow ? [storedRow] : [];
      return [];
    });

    const app = await createPooledTestApp({ sql: settingsSql });
    try {
      const g0 = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: H(1) });
      assert.equal(g0.statusCode, 200);
      assert.equal(g0.json().taxonomy_annotation_cooldown_days, 60);
      assert.deepEqual(g0.json().valid_taxonomy_annotation_cooldown_days, [14, 30, 60, 90]);
      assert.deepEqual(Object.keys(g0.json().settings.extraction_targets).sort(), ['boards', 'home_feed', 'idea_page', 'search']);

      const patchBody = {
        default_taxonomy_refresh_days: 14, taxonomy_annotation_cooldown_days: 90, taxonomy_unmapped_retry_days: 60,
        taxonomy_min_annotation_pins: 3, taxonomy_scope_include_related: false,
        watchlist_pins_auto_related_enabled: true, watchlist_pins_related_limit: 42
      };
      const p1 = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: H(1), payload: JSON.stringify(patchBody) });
      assert.equal(p1.statusCode, 200, p1.body);
      assert.equal(p1.json().taxonomy_annotation_cooldown_days, 90);
      assert.deepEqual(p1.json().valid_taxonomy_annotation_cooldown_days, [14, 30, 60, 90]);
      const g1 = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: H(1) });
      assert.equal(g1.statusCode, 200);
      for (const [k, v] of Object.entries(patchBody)) {
        assert.equal(g1.json()[k], v, `Top-level ${k} must round-trip`);
        assert.equal(g1.json().settings[k], v, `settings.${k} must round-trip`);
      }
      assert.deepEqual(Object.keys(g1.json().settings.extraction_targets).sort(), ['boards', 'home_feed', 'idea_page', 'search']);
      assert.equal(storedRow.extraction_targets.taxonomy_annotation_cooldown_days, 90, 'Zero-DDL DB storage inside extraction_targets');
      assert.equal(g1.json().settings.extraction_targets.search.target_pins, 500, 'Saving taxonomy settings must preserve all 4 surface keys');

      const badPayloads = [
        { default_taxonomy_refresh_days: 5 }, { default_taxonomy_refresh_days: true },
        { taxonomy_annotation_cooldown_days: 7 }, { taxonomy_annotation_cooldown_days: 45 }, { taxonomy_annotation_cooldown_days: true },
        { taxonomy_unmapped_retry_days: 7 }, { taxonomy_unmapped_retry_days: false },
        { taxonomy_min_annotation_pins: 4 }, { taxonomy_scope_include_related: 'yes' },
        { watchlist_pins_auto_related_enabled: 'true' }, { watchlist_pins_related_limit: true }, { watchlist_pins_related_limit: 0 }
      ];
      for (const bad of badPayloads) {
        const rb = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: H(1), payload: JSON.stringify(bad) });
        assert.equal(rb.statusCode, 400, `Expected 400 for ${JSON.stringify(bad)}, got ${rb.statusCode}`);
      }

      for (const [route, maxKiB] of [['/settings', 120], ['/campaigns/2/taxonomy', 215], ['/keywords/easy-lunch-ideas', 250], ['/discover', 225]]) {
        const sr = await app.inject({ method: 'GET', url: route, headers: { 'x-api-key': TEST_API_KEY } });
        assert.equal(sr.statusCode, 200, `${route} SSR failed`);
        const bytes = Buffer.byteLength(sr.body, 'utf8');
        assert.ok(bytes < maxKiB * 1024, `${route} (${(bytes / 1024).toFixed(2)} KiB) must stay < ${maxKiB} KiB`);
      }
    } finally { await app.close(); }

    // Settings UI Reset Defaults + Alpine template binding audits across Settings, Campaign Taxonomy & Keyword Studio
    const makeRig = (studio, factoryExpr, pathname) => instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset(studio).code, factoryExpr, pathname });
    const setRig = makeRig('settings', 'window.settingsApp()', '/settings');
    const sv = setRig.appInstance;
    Object.assign(sv.form, { default_taxonomy_refresh_days: 30, taxonomy_annotation_cooldown_days: 90, taxonomy_unmapped_retry_days: 90, taxonomy_min_annotation_pins: 5, taxonomy_scope_include_related: false, watchlist_pins_auto_related_enabled: true, watchlist_pins_related_limit: 45 });
    sv.resetDefaults();
    assert.deepEqual([sv.form.default_taxonomy_refresh_days, sv.form.taxonomy_annotation_cooldown_days, sv.form.taxonomy_unmapped_retry_days, sv.form.taxonomy_min_annotation_pins, sv.form.taxonomy_scope_include_related, sv.form.watchlist_pins_auto_related_enabled, sv.form.watchlist_pins_related_limit], [7, 60, 30, 1, true, false, 30]);
    assertAlpineTemplateBindings({ html: getSettingsPageHtml(), appInstance: sv, win: setRig.win, doc: setRig.doc, storage: setRig.storage, extraScopes: [setRig.wsSwitcherApp, setRig.cmdPaletteApp], label: 'settings-v6' });

    const fRig = makeRig('folders', "foldersApp('2', 'taxonomy')", '/campaigns/2/taxonomy');
    const fv = fRig.appInstance;
    fv.taxStudioInspector = { active: true, key: 'branch:Food > Lunch', title: 'Lunch', breadcrumbs: ['Taxonomy', 'Food', 'Lunch'], trackTerm: 'Lunch', mode: 'tree', tags: [], tree: 'Food > Lunch' };
    fv.taxStudioPins = [{ pin_id: '1' }]; fv.taxStudioPinsTotal = 7;
    fv.taxStudioClearInspector();
    assert.deepEqual([fv.taxStudioPins.length, fv.taxStudioPinsTotal, fv.taxStudioInspector.active], [0, 0, false]);
    assertAlpineTemplateBindings({ html: getCampaignFoldersPageHtml('2', 'taxonomy'), appInstance: fv, win: fRig.win, doc: fRig.doc, storage: fRig.storage, extraScopes: [fRig.wsSwitcherApp, fRig.cmdPaletteApp], label: 'campaign-taxonomy-v6' });

    const kRig = makeRig('keywords', 'keywordStudio()', '/keywords/easy-lunch-ideas');
    assertAlpineTemplateBindings({ html: getKeywordsPageHtml('easy-lunch-ideas', '', '2'), appInstance: kRig.appInstance, win: kRig.win, doc: kRig.doc, storage: kRig.storage, extraScopes: [kRig.wsSwitcherApp, kRig.cmdPaletteApp], label: 'keywords-v6' });

    const nbHtml = getNewbornPageHtml();
    assert.ok(nbHtml.includes('90d Peak') && nbHtml.includes('Last Enriched (UTC)') && nbHtml.includes("enrichClusterVolumesNow('fleet')") && nbHtml.includes("enrichClusterVolumesNow('direct')"), 'Discover cluster UI must expose 90d Peak, Last Enriched (UTC), and Fleet vs VPS Now');
    const nbRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: `${getClientJsAsset('catalogs').code}\n${getClientJsAsset('newborn').code}`,
      factoryExpr: "newbornStudioApp('', 'cluster')", pathname: '/discover'
    });
    assertAlpineTemplateBindings({ html: nbHtml, appInstance: nbRig.appInstance, win: nbRig.win, doc: nbRig.doc, storage: nbRig.storage, extraScopes: [nbRig.wsSwitcherApp, nbRig.cmdPaletteApp], label: 'discover-cluster-v6' });
  });
});
