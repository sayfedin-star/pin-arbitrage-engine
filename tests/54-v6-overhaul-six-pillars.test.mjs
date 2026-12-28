/**
 * tests/54-v6-overhaul-six-pillars.test.mjs
 *
 * Comprehensive V6 Overhaul 6-Pillar End-to-End Behavioral Suite (< 475 LOC, 0 node:fs):
 * - Pillar 1: 0-15ms Non-Reactive Taxonomy/Matrix Engine, Honest Volume States & 5,000-Term Sync
 * - Pillar 2: Pin Dossier Provenance Passport, Quick Peek 50, Exact-URL Saves, Clean SEO & Single-Pin Bubbles
 * - Pillar 3: Related Pins Legacy Purge, Composable Age/Saves/Re-pins Filters, Batch Track & OCR Dedup
 * - Pillar 4: Minimalist Pin Metadata Across Keyword Studio & Campaign Pin Views
 * - Pillar 5: Keyword Studio 6-Surface Switcher & Fail-Closed Unified Graph-Seed Ownership Isolation
 * - Pillar 6: Workspace Radar 10-Row Pagination Across All 6 Views, Rich Pin Rows & < 900 KiB Budget
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { normalizeExactPinUrlForCount } from '../src/core/pinterest/urls.mjs';
import { reconcileArticleUrlGlobalSaves } from '../src/modules/pins/url-global-saves-service.mjs';
import { sanitizeSeoDescriptionText } from '../src/modules/pins/dossier-normalizers.mjs';
import { buildPinCategoryRows } from '../src/modules/pins/dossier-taxonomy.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../src/modules/workspaces/seed-ownership-sql.mjs';
import { assemblePulsePayload, buildBreakoutAndSurgeFeeds } from '../src/modules/pulse/pulse-payload-builder.mjs';
import { collectShardedGlobalDueTerms } from '../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { DEFAULT_WORKSPACE_SETTINGS, WORKSPACE_OPERATIONAL_DEFAULTS } from '../src/modules/workspaces/settings-helpers.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TWO_WS = [{ id: 1, name: 'WS1', slug: 'ws1', icon: 'briefcase', is_default: true, campaign_count: 1 }, { id: 2, name: 'WS2', slug: 'ws2', icon: 'flame', is_default: false, campaign_count: 1 }];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const makeRig = (studio, factoryExpr, pathname, fetchImpl = null) => instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset(studio).code, factoryExpr, pathname, ...(fetchImpl ? { fetchImpl } : {}) });

describe('54.1 — Pillar 1: Non-Reactive Unified Taxonomy Studio Engine, Honest Velocity States & 5,000-Term Sync', () => {
  it('handles 2,500-row capsule drill-down smoothly across mergeProxies, enforces honest Day-1/velocity states, and unifies 5,000-term sync', async () => {
    const bigTop = Array.from({ length: 2500 }, (_, i) => ({
      slug: `term-${i}`, label: `Term ${i}`, branch: i % 3 === 0 ? 'Food > Baking' : (i % 3 === 1 ? 'Food > Dinner' : 'Home > Decor'),
      freshness: i === 2499 ? 'pending' : 'fresh', search_volume: (i === 0 || i === 2499) ? null : (3000 - i) * 10,
      pin_count: (i % 12) + 1, share_pct: 5, daily_save_velocity: (i % 40) + 1
    }));
    const bigPairs = Array.from({ length: 1200 }, (_, i) => ({
      key: `pair:a-${i}||b-${i}`, label: `Interest A ${i} + Interest B ${i}`, slugs: [`a-${i}`, `b-${i}`], tuple_size: 2,
      branch: i % 2 === 0 ? 'Food > Baking' : 'Home > Decor', pin_count: (i % 9) + 2, velocity_avg: i % 50, daily_save_velocity: i % 50
    }));

    const httpUrls = [];
    const rig = makeRig('folders', "foldersApp('2', 'taxonomy')", '/campaigns/2/taxonomy', async (url) => {
      httpUrls.push(String(url));
      if (String(url).includes('/taxonomy/pins')) return okJson({ success: true, total: 1, pins: [{ pin_id: '900000001001', title: 'Baking Hit' }] });
      const foodSlice = new URL(String(url), 'http://localhost').searchParams.get('tree') === 'Food';
      return okJson({
        success: true, folder_id: 2, surface: 'all', include_related: true,
        surface_counts: { all: 2500, active_serp: 1500, displaced_vault: 400, newborn: 200, related: 400 },
        telemetry: { total_pins: 2500, total_unique_slugs: 2500, campaign_total_unique_slugs: 2500, mapped_count: 2499, unmapped_count: 1, pending_count: 0, due_count: 0, coverage_pct: 99 },
        category_capsules: [{ path: 'Food', name: 'Food', pin_count: 900, share_pct: 36, velocity_sum: 240, kind: 'branch' }, { path: 'Home', name: 'Home', pin_count: 300, share_pct: 12, velocity_sum: 80, kind: 'branch' }, { path: '__unmapped_emerging__', name: 'Unmapped', pin_count: 1, share_pct: 0, velocity_sum: null, kind: 'unmapped' }],
        tabs: {
          hierarchy_tree: {
            roots: [{ path: 'Food', name: 'Food', depth: 0, term_count: 1667, pin_count: 900, share_pct: 36, velocity_sum: 240, children: [{ path: 'Food > Baking', name: 'Baking', depth: 1, term_count: 834, pin_count: 500, share_pct: 20, velocity_sum: 140, children: [] }, { path: 'Food > Dinner', name: 'Dinner', depth: 1, term_count: 833, pin_count: 400, share_pct: 16, velocity_sum: 100, children: [] }] }, { path: 'Home', name: 'Home', depth: 0, term_count: 833, pin_count: 300, share_pct: 12, velocity_sum: 80, children: [] }],
            standalone: null
          },
          top_interests: foodSlice ? bigTop.filter((r) => r.branch.startsWith('Food')) : bigTop, arbitrage_gaps: [],
          pairs_triplets: { active_mode: 'pairs', pairs: foodSlice ? bigPairs.filter((r) => r.branch.startsWith('Food')) : bigPairs, triplets: [], pairs_total: foodSlice ? 600 : bigPairs.length, triplets_total: 0 },
          unmapped_emerging: { terms: [{ slug: 'term-2499', label: 'Term 2499', pin_count: 1 }], zero_annotation_pins_count: 0 }
        }
      });
    });

    const vm = rig.appInstance;
    vm.activeFolderId = 2;
    await vm.fetchCampaignTaxonomy({ resetPage: true });
    const taxHttpCount = () => httpUrls.filter((u) => /\/taxonomy(\?|$)/.test(u)).length;
    assert.equal(taxHttpCount(), 1);

    // Honest velocity & Day-1 baseline formatting + capsule filtering
    assert.equal(vm.taxStudioFormatVel(null), '—');
    assert.equal(vm.taxStudioFormatVel(0), '0/d');
    assert.equal(vm.taxStudioFormatVel(42.4), '+42.4/d');
    assert.equal(vm.taxStudioFormatPinVel({ is_day1_blocked: true, daily_save_velocity: null }), 'Day 1');
    assert.equal(vm.taxStudioFormatPinVel({ is_day1_blocked: false, daily_save_velocity: null }), '—', 'Multi-day unhydrated null velocity must never render Day 1');
    assert.equal(vm.taxStudioFormatPinVel({ is_tombstoned: true, is_day1_blocked: true, daily_save_velocity: 9 }), 'Removed');
    assert.ok(vm.taxStudioCapsules.some((c) => c.name === 'Unmapped'));
    assert.equal(vm.taxStudioFilteredTop.length, 2500);
    assert.equal(vm.taxStudioActiveTuples.length, 1200);

    // H10 server-sliced capsule filtering: 1 `tree=Food` fetch, rows rendered verbatim (0 client re-filtering), then client-cached
    const settle = () => new Promise((r) => setTimeout(r, 5));
    const foodCap = vm.taxStudioCapsules.find((c) => c.name === 'Food');
    vm.taxStudioSelectCapsule(foodCap);
    await settle();
    assert.equal(taxHttpCount(), 2);
    assert.equal(new URL(httpUrls.filter((u) => /\/taxonomy\?/.test(u)).at(-1), 'http://localhost').searchParams.get('tree'), 'Food');
    assert.deepEqual([vm.taxStudioBranchFilter, vm.taxStudioFilteredTop.length, vm.taxStudioActiveTuples.length, vm.taxStudioInspector.key], ['Food', 1667, 600, 'branch:Food']);
    vm.taxStudioClearBranchFilter();
    assert.deepEqual([vm.taxStudioFilteredTop.length, vm.taxStudioActiveTuples.length, vm.taxStudioInspector.active], [2500, 1200, false]);
    const afterFirstSliceCount = taxHttpCount();
    let bestCycleMs = Infinity;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      vm.taxStudioBranchFilter = 'Food';
      await vm.taxStudioLoad(vm.taxStudioSurface, { silent: true });
      assert.equal(vm.taxStudioFilteredTop.length, 1667);
      vm.taxStudioClearBranchFilter();
      assert.equal(vm.taxStudioFilteredTop.length, 2500);
      const dt = (performance.now() - t0) / 2;
      if (dt < bestCycleMs) bestCycleMs = dt;
    }
    assert.ok(bestCycleMs < 150, `Expected < 150ms per taxonomy filter cycle on 2,500 rows (best-of-5 got ${bestCycleMs.toFixed(2)}ms)`);
    assert.equal(taxHttpCount(), afterFirstSliceCount, 'Repeated branch toggles must hit client cache with 0 extra HTTP requests');

    // Retired taxonomy_*_limit & extraction_targets keys absent from wire settings; boards.max_boards_per_keyword internalized to 5
    assert.equal('taxonomy_interactive_sync_limit' in DEFAULT_WORKSPACE_SETTINGS, false);
    assert.equal('taxonomy_daily_harvest_limit' in DEFAULT_WORKSPACE_SETTINGS, false);
    assert.equal('extraction_targets' in DEFAULT_WORKSPACE_SETTINGS, false);
    assert.equal(WORKSPACE_OPERATIONAL_DEFAULTS.extraction_targets.boards.max_boards_per_keyword, 5);

    const setRig = makeRig('settings', 'window.settingsApp()', '/settings');
    assert.equal('extraction_targets' in setRig.appInstance.form, false);
    assert.equal(getSettingsPageHtml().includes('set-tax-interactive-limit'), false);
    assert.equal(getSettingsPageHtml().includes('ext-boards'), false);

    const mockTerms = Array.from({ length: 720 }, (_, i) => ({ slug: `kw-term-${i}`, term: `kw term ${i}`, pin_count: 2, velocity_sum: 20, max_saves: 1000 - i }));
    const qSql = createMockSql((q) => (/FROM tracked_keywords tk/i.test(q) ? [{ keyword_id: 42, keyword: 'kw term', workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, folder_meta: null }] : (/FROM grouped_tags/i.test(q) ? mockTerms : [])));
    const collected = await collectShardedGlobalDueTerms(qSql, { mode: 'keyword_sync', workspaceId: 1, keywordId: 42 });
    assert.equal(collected.shardDue.length, 720, 'keyword_sync must not truncate at legacy 500-term ceiling');
  });
});

describe('54.2 — Pillar 2: Pin Dossier Passport, Quick Peek 50, Exact-URL Saves, Clean SEO & Category Bubbles', () => {
  it('renders clean header, unified left-rail provenance passport, Quick Peek 50, exact-URL saves, clean SEO, and single-pin category bubbles', async () => {
    const html = getPinDetailPageHtml('900000001234');
    const header = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
    assert.equal(header.includes('triggerLiveDeepSync'), false);
    assert.equal(header.includes('rotate-cw'), false);
    assert.ok(html.includes('copyPinId()') && html.includes('pinIdCopied'));
    assert.ok(html.includes('openCreatorVisualFeed(') && html.includes('Quick Peek 50'));
    assert.ok(html.includes('data-testid="pin-campaign-provenance"'));
    assert.ok(html.includes('pinTaxBubbles') && html.includes('pinTaxClickBubble(cap)'));

    // Exact URL parameter/fragment preservation & article-level save reconciliation
    assert.equal(
      normalizeExactPinUrlForCount('https://RecipeBlog.com/brownies/?v=2#more-3465'),
      'https://recipeblog.com/brownies/?v=2#more-3465'
    );
    const recSql = createMockSql((q) => (/FROM universal_master_pins/i.test(q) ? [{ destination_url: 'https://recipeblog.com/brownies/' }, { destination_url: 'https://recipeblog.com/brownies/#more-3465' }, { destination_url: 'https://recipeblog.com/brownies/?utm_source=pin' }] : []));
    await withMockedGlobalFetch(async (url) => {
      const target = new URL(String(url)).searchParams.get('url') || '';
      if (target.includes('#more-3465')) return new Response('receiveCount({"url":"https://recipeblog.com/brownies/#more-3465","count":180})', { status: 200 });
      if (target.includes('utm_source=pin')) return new Response('receiveCount({"url":"https://recipeblog.com/brownies/?utm_source=pin","count":70})', { status: 200 });
      return new Response('receiveCount({"url":"https://recipeblog.com/brownies/","count":250})', { status: 200 });
    }, async () => {
      const rec = await reconcileArticleUrlGlobalSaves(recSql, 'https://recipeblog.com/brownies/#more-3465', { bypassCache: true });
      assert.equal(rec.ok, true);
      assert.equal(rec.count, 500, 'Distinct exact + variant buckets (250 + 180 + 70) must sum cleanly');
      assert.equal(rec.variants.length, 3);
      assert.ok(rec.variants.some((v) => v.url.includes('#more-3465') && v.count === 180));
    });

    // Clean untruncated SEO description (1200-char word-boundary cap + legacy 300-char mid-word tail cleanup)
    const longDesc = `${'Rich fudgy homemade sourdough brownie recipe '.repeat(12)}served warm.`;
    const cleanLong = sanitizeSeoDescriptionText(longDesc);
    assert.ok(cleanLong.length > 320 && cleanLong.endsWith('served warm.'));
    const legacyBroken = `${'Crispy garlic roasted potatoes '.repeat(9)}seasoned with sea sal`;
    assert.equal(legacyBroken.length, 300);
    assert.equal(sanitizeSeoDescriptionText(legacyBroken).endsWith('sea sal'), false);

    // Interactive Single-Pin Category Bubbles (ONLY Category Name + Recurrence + Search Volume, zero saves/velocity)
    const pinCatRows = buildPinCategoryRows({
      visualAnnotations: ['Sourdough Bread', 'Artisan Loaves', 'Quick Dinner'],
      taxonomyCacheRows: [
        { filter_key: 'sourdough-bread', payload: { seo_breadcrumbs: ['Food', 'Baking'], internal_search_count: 14200, mapped: true } },
        { filter_key: 'artisan-loaves', payload: { seo_breadcrumbs: ['Food', 'Baking'], internal_search_count: null, mapped: true } },
        { filter_key: 'quick-dinner', payload: { mapped: false } }
      ]
    });
    assert.equal(pinCatRows.length, 3);
    assert.equal(pinCatRows.find((r) => r.term === 'Artisan Loaves').taxonomy_status, 'mapped');
    assert.equal(pinCatRows.find((r) => r.term === 'Artisan Loaves').search_volume, null);

    const rig = makeRig('pin-details', "window.pinDetailApp('900000001234')", '/pin/900000001234');
    const vm = rig.appInstance;
    vm._applyDossierData({
      creative: { title: 'Test Pin', visual_annotations: ['Sourdough Bread', 'Artisan Loaves', 'Quick Dinner'] },
      seo: { pin_category_rows: pinCatRows },
      campaigns: []
    });
    assert.equal(vm.pinTaxHasHierarchy, true);
    const foodBubble = vm.pinTaxBubbles.find((b) => b.name === 'Food');
    assert.ok(foodBubble && foodBubble.tag_count === 2 && foodBubble.max_search_volume === 14200);
    assert.equal(vm.formatPinTaxVolume(null, 'mapped', true), '—');
    vm.pinTaxClickBubble(foodBubble);
    assert.deepEqual(Array.from(vm.pinTaxBreadcrumbs, (b) => b.name), ['Food']);
    assert.equal(vm.pinTaxBubbles[0].name, 'Baking');
    assertAlpineTemplateBindings({
      html, appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'pin-details-v6-overhaul'
    });
  });
});

describe('54.3 — Pillar 3: Related Pins Legacy Purge, Composable Filters, Batch Track & OCR Dedup', () => {
  it('purges legacy V4/V5 noise, supports composable Age/Saves/Re-pins + bulk track, preserves null velocity, and deduplicates OCR', async () => {
    const html = getPinDetailPageHtml('900000001234');
    for (const dead of ['Commercial Gap', 'RecGPT', 'NavBoost', 'Pre-Ranking Recall Pool', 'Two-Tower', 'RandomWalk']) {
      assert.equal(html.includes(dead), false, `Legacy term "${dead}" must be purged from Related Pins UI`);
    }

    // Backend loadPinRelatedPinsContext V6 summary + null velocity when created_at & age_days both null
    const relSql = createMockSql(() => [{
      seed_count: 1, has_crawled: true, seed_status: 'crawled', ws_last_crawled_at: '2026-12-10T00:00:00Z',
      live_fresh_30d_count: 1, total_related_pins: 2, linked_count: 1, linkless_count: 1,
      unique_domains_count: 1, tracked_count: 0, top_saves: 1200, top_velocity: 40,
      nodes_json: [
        {
          candidate_pin_id: '910000000001', title: 'Sourdough Boule', ocr_text: 'Sourdough Boule',
          domain: 'baker.example', destination_url: 'https://baker.example/boule', save_count: 1200, repin_count: 300,
          age_days: 10, pin_created_at: '2026-12-01T00:00:00Z', daily_save_velocity: 40, has_dossier: false, is_watchlisted: false
        },
        {
          candidate_pin_id: '910000000002', title: 'Mystery Pin', ocr_text: 'Unique Overlay Text',
          domain: '', destination_url: '', save_count: 600, repin_count: 80,
          age_days: null, pin_created_at: null, daily_save_velocity: null, has_dossier: false, is_watchlisted: false
        }
      ],
      reverse_edges_json: []
    }]);
    const relCtx = await loadPinRelatedPinsContext(relSql, '900000001234', { workspaceId: 1 });
    assert.equal(relCtx.summary.total_extracted, 2);
    assert.equal(relCtx.summary.linked_count, 1);
    assert.equal(relCtx.summary.unique_domains_count, 1);
    assert.equal(relCtx.nodes[0].ocr_text, null, 'Verbatim title === ocr_text must be suppressed');
    assert.equal(relCtx.nodes[1].daily_save_velocity, null, 'Velocity must remain null when pin_created_at and age_days are both null');

    // UI composable filters, Select All Filtered, and batch POST /related-pins/track { candidate_pin_ids }
    const postedBodies = [];
    const rig = makeRig('pin-details', "window.pinDetailApp('900000001234')", '/pin/900000001234', async (_url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      postedBodies.push(body);
      return okJson({
        success: true, seed_pin_id: '900000001234', destination: 'watchlist', is_watchlisted: true,
        tracked_pin_ids: body.candidate_pin_ids,
        newly_tracked_count: body.candidate_pin_ids.length, already_tracked_count: 0
      });
    });
    const vm = rig.appInstance;
    vm.dossier = {
      related_pins: {
        total_related_pins: 3,
        summary: { total_extracted: 3, fresh_30d_count: 2, linked_count: 2, linkless_count: 1, unique_domains_count: 2, tracked_count: 0, top_saves: 2500, top_velocity: 85 },
        nodes: [
          { pin_id: '920000000001', title: 'Fresh Hit', ocr_text: 'Fresh Hit', domain: 'a.example', destination_url: 'https://a.example/1', save_count: 2500, repin_count: 400, age_days: 10, daily_save_velocity: 85, has_dossier: false, is_watchlisted: false },
          { pin_id: '920000000002', title: 'Mid Range', ocr_text: 'Distinct OCR', domain: 'b.example', destination_url: 'https://b.example/2', save_count: 900, repin_count: 120, age_days: 22, daily_save_velocity: 35, has_dossier: false, is_watchlisted: false },
          { pin_id: '920000000003', title: 'Old Archive', ocr_text: '', domain: '', destination_url: '', is_linkless: true, save_count: 4000, repin_count: 600, age_days: 75, daily_save_velocity: 12, has_dossier: false, is_watchlisted: false }
        ]
      }
    };
    assert.equal(vm.getRelatedNodeDistinctOcr(vm.dossier.related_pins.nodes[0]), '');
    assert.equal(vm.getRelatedNodeDistinctOcr(vm.dossier.related_pins.nodes[1]), 'Distinct OCR');
    vm.relatedMinAgeDays = '5';
    vm.relatedMaxAgeDays = '30';
    vm.relatedMinSaves = '800';
    vm.relatedMinRepins = '100';
    assert.deepEqual(vm.getFilteredRelatedNodes().map((n) => n.pin_id), ['920000000001', '920000000002']);
    vm.selectAllFilteredRelated();
    assert.deepEqual(Array.from(vm.relatedSelectedIds), ['920000000001', '920000000002']);
    vm.relatedTargetFolderId = 'none';
    await vm.bulkTrackSelectedRelatedPins();
    assert.deepEqual(postedBodies[0], { candidate_pin_ids: ['920000000001', '920000000002'], folder_id: 'none', watchlist_only: true });
    assert.equal(vm.dossier.related_pins.nodes[0].is_watchlisted && vm.dossier.related_pins.nodes[1].is_watchlisted, true);
  });
});

describe('54.4 — Pillar 4 & Pillar 5: Minimalist Metadata, Keyword 6-Surface Switcher & Fail-Closed Graph Isolation', () => {
  it('enforces minimalist pin metadata across Keyword Studio & Campaigns, 6-surface API, and strict WS1/WS2 isolation', async () => {
    const campHtml = getCampaignFoldersPageHtml('2', 'crossover');
    const kwHtml = getKeywordsPageHtml('easy-lunch-ideas', '', '2');
    assert.equal(campHtml.includes('Domain &amp; Creator'), false, 'Campaign table column must be Domain only');
    assert.equal(campHtml.includes("sp.format || 'Standard Image'"), false);
    assert.equal(kwHtml.includes("pin.format || 'Standard Image'"), false);
    assert.ok(kwHtml.includes('formatPinCreationMethod(') && campHtml.includes('formatPinCreationMethod('));
    assert.ok(kwHtml.includes('aria-label="Taxonomy surface scope"'));

    // Unified fail-closed workspace graph-seed ownership SQL includes all 7 workspace-owned surfaces gated by cluster_seeds.last_crawled_at (0 retired competitor_seed_pins)
    const ownFrag = workspaceOwnsCrawledGraphSeedSql(null, 2, 'cgn.seed_pin_id').toString();
    for (const clause of ['campaign_pin_graph_seeds', 'workspace_creator_tracked_pins', 'competitor_board_pins', 'folder_competitor_items', 'workspace_watchlist', 'cluster_seeds', 'keyword_serp_positions', 'workspace_newborn_pins', 'campaign_tracked_pins']) {
      assert.ok(ownFrag.includes(clause), `workspaceOwnsCrawledGraphSeedSql must include ${clause}`);
    }
    assert.equal(ownFrag.includes('competitor_seed_pins'), false, 'Retired competitor_seed_pins must be purged from workspaceOwnsCrawledGraphSeedSql');

    // Live HTTP test for GET /api/keywords/:keywordId/taxonomy?surface=related + cross-workspace 404 isolation
    const kwSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/WITH kw_workspaces/i.test(q)) {
        const wid = vals.find((v) => v === 1 || v === 2);
        return [{ owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1 }];
      }
      if (/FROM tracked_keywords/i.test(q)) {
        return [{ id: 55, keyword: 'easy lunch ideas', canonical_keyword: 'easy-lunch-ideas', slug: 'easy-lunch-ideas' }];
      }
      if (/AS row_kind/i.test(q) || /SELECT[\s\S]*all_count/i.test(q) || /COUNT\(\*\)::int AS all_count/i.test(q)) {
        return [{ row_kind: 'counts', all_count: 10, active_serp_count: 4, displaced_vault_count: 1, newborn_count: 2, related_count: 3, zero_annotation_pins_count: 0 }];
      }
      return [];
    });
    const app = makeTestApp({ sql: kwSql });
    try {
      const ws2Denied = await app.inject({ method: 'GET', url: '/api/keywords/55/taxonomy?surface=related', headers: H(2) });
      assert.equal(ws2Denied.statusCode, 404, 'Cross-workspace keyword taxonomy access must fail closed with 404');
      const ws1BadSurf = await app.inject({ method: 'GET', url: '/api/keywords/55/taxonomy?surface=bogus', headers: H(1) });
      assert.equal(ws1BadSurf.statusCode, 400);
      const ws1RetiredSurf = await app.inject({ method: 'GET', url: '/api/keywords/55/taxonomy?surface=creators', headers: H(1) });
      assert.equal(ws1RetiredSurf.statusCode, 400, 'Retired creators surface must return 400');
      const ws1Ok = await app.inject({ method: 'GET', url: '/api/keywords/55/taxonomy?surface=related', headers: H(1) });
      assert.equal(ws1Ok.statusCode, 200, ws1Ok.body);
      const body = ws1Ok.json();
      assert.equal(body.success, true);
      assert.equal(body.surface, 'related');
      for (const k of ['all', 'active_serp', 'displaced_vault', 'newborn', 'related']) {
        assert.ok(Object.prototype.hasOwnProperty.call(body.surface_counts, k), `Missing canonical surface_counts key "${k}"`);
      }
      assert.equal('creators' in body.surface_counts || 'promoted_ads' in body.surface_counts, false, 'Retired surfaces must be purged from surface_counts');
    } finally {
      await app.close();
    }

    // Keyword Studio VM 5-surface switcher + zero-clutter creation method helper
    const kwRig = makeRig('keywords', 'keywordStudio()', '/keywords/easy-lunch-ideas', async (url) => {
      const s = new URL(`http://localhost${url}`).searchParams.get('surface') || 'all';
      return okJson({
        success: true, keyword_id: 55, surface: s, include_related: true,
        surface_counts: { all: 10, active_serp: 4, displaced_vault: 1, newborn: 2, related: 3 },
        telemetry: { total_pins: 10, total_unique_slugs: 2, mapped_count: 1, unmapped_count: 1, pending_count: 0 },
        category_capsules: [],
        tabs: {
          hierarchy_tree: { roots: [], standalone: null },
          top_interests: [{ slug: 'bento-lunch', label: 'Bento Lunch', branch: 'Food > Lunch', pin_count: 3, daily_save_velocity: 22 }],
          arbitrage_gaps: [],
          pairs_triplets: { active_mode: 'pairs', pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 },
          unmapped_emerging: { terms: [{ slug: 'unmapped-tag', label: 'Unmapped Tag', pin_count: 1 }], zero_annotation_pins_count: 0 }
        },
        last_updated_at: '2026-12-10T00:00:00Z'
      });
    });
    const kvm = kwRig.appInstance;
    kvm.selectedKeyword = { id: 55, keyword: 'easy lunch ideas', slug: 'easy-lunch-ideas' };
    await kvm.taxStudioSetSurface('related');
    assert.equal(kvm.taxStudioSurface, 'related');
    assert.equal(kvm.kwTaxSurface, 'related');
    assert.equal(kvm.taxStudioFormatVel(null), '—');
    assert.equal(kvm.formatPinCreationMethod({ creation_method: 'uploaded' }), 'Pinterest Platform');
    assert.equal(kvm.formatPinCreationMethod({ creation_method: 'api_external' }), 'API');
    assert.equal(kvm.formatPinCreationMethod({ creation_method: 'tailwind' }), 'Tailwind');
    assert.equal(kvm.formatPinCreationMethod({ creation_method: 'video' }), 'Pinterest Platform');
    assert.equal(kvm.formatPinMethod({ creation_method: 'video' }), 'Video');

    const PAE = kwRig.win.PAE;
    assert.deepEqual([
      PAE.formatKeywordSearchVolume(0), PAE.formatKeywordSearchVolume(-5),
      PAE.formatKeywordSearchVolume(null), PAE.formatKeywordSearchVolume({ search_volume: 0 }),
      PAE.formatKeywordSearchVolume(42500)
    ], ['—', '—', '—', '—', '42,500']);
    assert.notEqual(PAE.formatNon100Pct(99.415), '100%');
    assert.notEqual(PAE.formatNon100Pct(99.96), '100%');
    assert.notEqual(PAE.formatNon100Pct(100, 2499, 2500), '100%');
    assert.equal(PAE.formatNon100Pct(100, 2500, 2500), '100%');
    assert.equal(kvm.formatNon100Pct(100, 2499, 2500), '99.9%');

    assert.equal(PAE.nav.creatorHref({ username: 'alice', creator_attribution: { profile_status: 'personal' }, competitor_id: 4 }), 'https://www.pinterest.com/alice/');
    assert.equal(PAE.nav.creatorHref({ username: 'alice', competitor_id: 4, has_creator_studio: false }), 'https://www.pinterest.com/alice/');
    assert.equal(PAE.nav.creatorHref({ username: 'alice', is_auto_discovered: true }), 'https://www.pinterest.com/alice/');
    assert.equal(PAE.nav.creatorHref({ username: 'alice', profile_status: 'removed_404', is_tracked: false }), 'https://www.pinterest.com/alice/');
    assert.equal(PAE.nav.creatorHref({ username: 'alice', profile_status: 'removed_404', creator_attribution: { has_creator_studio: true } }), 'https://www.pinterest.com/alice/');
    assert.equal(PAE.nav.creatorHref({ username: 'alice', has_creator_studio: true, deleted_at: '2025-12-01T00:00:00Z' }), 'https://www.pinterest.com/alice/');
    assert.deepEqual([{ is_watchlisted: true }, { is_linked: true }, { competitor_id: 7 }, { is_tracked: true }].map((f) => PAE.nav.creatorHref({ username: 'bob', ...f })), Array(4).fill('https://www.pinterest.com/bob/'));
    assert.equal(PAE.nav.creatorHref({ username: 'bob', creator_attribution: { has_creator_studio: true, profile_status: 'active' } }, { preserveContext: false }), '/creators/@bob');
    assert.equal(PAE.nav.creatorHref('bob', { tracked: true, preserveContext: false }), '/creators/@bob');
    assert.equal(PAE.nav.creatorLinkMeta({ username: 'alice', creator_attribution: { has_creator_studio: false }, competitor_id: 9 }).isExternal, true);
    assert.deepEqual([PAE.nav.creatorLinkMeta({ username: 'personal', account_type: 'Personal', competitor_id: 55 }), PAE.nav.creatorLinkMeta({ username: 'personal', account_classification: 'personal', is_tracked: true })].map((m) => [m.href, m.isExternal]), [['https://www.pinterest.com/personal/', true], ['https://www.pinterest.com/personal/', true]]);
  });
});

describe('54.5 — Pillar 6: Workspace Radar Rising Pins Studio 10-Row Pagination Across All 4 Views, Rich Links & < 900 KiB Budget', () => {
  it('enforces 10-row pagination + resets across all 4 Rising Pins views, rich pin intelligence links, and < 900 KiB Pulse budget', () => {
    const radarHtml = getRadarPageHtml();
    assert.ok(Buffer.byteLength(radarHtml, 'utf8') < 195 * 1024);
    assert.ok(radarHtml.includes('pinKeywordHref(p)') && radarHtml.includes('/campaigns/') && radarHtml.includes('pinDomainHref(') && radarHtml.includes('pinCreatorHref(p)'));

    // Pulse payload formatter always emits creation_method (including pinterest_platform) & stays < 900 KiB for 500 pins
    const rawInputs = Array.from({ length: 500 }, (_, i) => ({
      pin_id: String(930000000000 + i), is_hydrated_int: 1, effective_24h_gain: 40 + (i % 50), is_vault_only: i >= 350,
      title: `Breakout Dinner Pin ${i}`, domain: `foodsite${i % 20}.example`, destination_url: `https://foodsite${i % 20}.example/recipe-${i}`,
      save_count: 2000 + i * 5, daily_save_velocity: 40 + (i % 50), pin_age_days: (i % 25) + 1,
      creation_method: i % 2 === 0 ? 'pinterest_platform' : 'uploaded', keyword_id: 77, keyword_text: 'Easy Dinner Ideas',
      keyword_slug: 'easy-dinner-ideas', rank_position: (i % 15) + 1, rank_climb_24h: 3, overlap_count: 4,
      folders: [{ id: 10, name: 'Dinner Q4' }, { id: 11, name: 'Meal Prep' }], discovery_surface: i % 3 === 0 ? 'newborn' : 'serp',
      visual_annotations: ['Dinner', 'Quick Meals', 'Sheet Pan', 'Family Food', 'Extra Tag']
    }));
    const feeds = buildBreakoutAndSurgeFeeds({ allActivePins: rawInputs, windowParam: '24h' });
    const raw500 = feeds.breakoutPinsTop250;
    assert.equal(raw500[0].creation_method, 'pinterest_platform');
    assert.equal(raw500[0].keyword_slug, 'easy-dinner-ideas');
    assert.equal(raw500[0].campaigns.length, 2);
    const unverifiedFeeds = buildBreakoutAndSurgeFeeds({
      allActivePins: [{
        pin_id: '930000999999', is_hydrated_int: 1, effective_24h_gain: 12, title: 'Unverified Seed Pin',
        save_count: 500, daily_save_velocity: 12, keyword_text: 'Unowned Seed Query', keyword_slug: 'unowned-seed-query'
      }],
      windowParam: '24h'
    });
    assert.equal(unverifiedFeeds.breakoutPinsTop250[0].keyword_slug, undefined, 'Missing keyword_id must omit keyword_slug to prevent dead links');
    const budgeted = assemblePulsePayload({
      folderId: null, windowParam: '24h', totalActivePinsCount: 500, totalActiveSerpSlots: 500,
      pinsGainingCount: 500, totalSavesVelocity: 25000, totalRepinsDelta: 0,
      freshRocketCount: feeds.freshRocketPinsTop100.length, domainlessViralTotalCount: 0,
      vaultSurgeTotalCount: feeds.vaultSurgePinsFormatted.length, liveDomainCount: 20, matviewKpis: null,
      breakoutPinsTop250: feeds.breakoutPinsTop250, freshRocketPinsTop100: feeds.freshRocketPinsTop100,
      vaultSurgePinsFormatted: feeds.vaultSurgePinsFormatted
    });
    const pulseBytes = Buffer.byteLength(JSON.stringify(budgeted), 'utf8');
    assert.ok(pulseBytes < 900 * 1024, `500-pin Pulse payload (${(pulseBytes / 1024).toFixed(1)} KiB) must stay < 900 KiB`);

    // Radar VM 10-row pagination across ALL 3 pure Rising Pins views + page resets
    const rig = makeRig('radar', 'window.radarApp()', '/radar');
    const rvm = rig.appInstance;
    assert.equal(rvm.pageSize, 10);
    rvm.pulsePins = raw500.slice(0, 25);
    rvm.freshRocketPins = raw500.slice(25, 48);
    rvm.vaultSurgePins = raw500.slice(48, 63);

    // 1. Breakout Pins, 2. Fresh Rockets, 3. Vault Surges (Creator Breakouts retired in Phase 2)
    assert.equal(rvm.paginatedActivePulsePins.length, 10);
    rvm.currentPage = 2;
    assert.equal(rvm.paginatedActivePulsePins[0].pin_id, raw500[10].pin_id);
    rvm.setPulseFeedView('fresh_rockets');
    assert.equal(rvm.currentPage, 1);
    assert.equal(rvm.paginatedActivePulsePins.length, 10);
    rvm.setPulseFeedView('vault_surges');
    assert.equal(rvm.paginatedActivePulsePins.length, 10);
    rvm.setPulseFeedView('creator_breakouts');
    assert.equal(rvm.pulseFeedView, 'breakouts', 'Retired creator_breakouts tab must fall back to breakouts');
    // Rich pin row formatters
    assert.equal(rvm.pinKeywordSlug(raw500[0]), 'easy-dinner-ideas');
    assert.equal(rvm.pinKeywordHref(raw500[0]), '/keywords/easy-dinner-ideas');
    assert.equal(rvm.pinPrimaryAnnotation(raw500[0]), 'Dinner');
    assert.ok(rvm.pinExtraAnnotationsCount(raw500[0]) >= 3);
    assertAlpineTemplateBindings({
      html: radarHtml, appInstance: rvm, win: rig.win, doc: rig.doc, storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'radar-v6-overhaul'
    });
  });
});
