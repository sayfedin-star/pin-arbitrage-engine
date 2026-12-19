/**
 * tests/49-phase4-s2b-keywords-order-a-and-popular-pins.test.mjs
 *
 * PAE V6 Phase 4 Session 2B — Keyword Studio 3-Tab Order A, Eager Newborn,
 * Clean-Slate Zero-Cookie Popular Pins & Symmetric Promoted Ads Telemetry (< 445 LOC, 0 node:fs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { fetchPinterestTrends, fetchPinterestTrendsPopularPins } from '../src/modules/keywords/trends-service.mjs';
import { clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import { sanitizePopularPinsList } from '../src/modules/keywords/trends-popular-pins.mjs';
import { listKeywordPromotedPins, listFolderPromotedPins } from '../src/modules/keywords/serp-promoted-store.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { runStage1ExpansionSlice } from '../scripts/lib/keyword-fleet-expansion.mjs';
import { createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function createKwRig(overrides = {}) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('keywords').code,
    factoryExpr: 'keywordStudio()', pathname: overrides.pathname || '/keywords/easy-lunch-ideas',
    fetchImpl: overrides.fetchImpl || (async () => okJson({ success: true, folders: [], keywords: [] }))
  });
}

describe('49A. Keyword Studio 3-Tab Order A SSR Structure, Legacy Deep-Links & Scope Purity', () => {
  it('enforces 3-tab structure, locked 5-row Order A DOM sequence, < 250 KiB budget, and removes retired blocks', () => {
    const rootHtml = getKeywordsPageHtml();
    const folderHtml = getKeywordsPageHtml('easy-lunch-ideas', '', '2');
    assert.ok(Buffer.byteLength(rootHtml, 'utf8') < 245 * 1024);
    assert.ok(Buffer.byteLength(folderHtml, 'utf8') < 245 * 1024);

    for (const html of [rootHtml, folderHtml]) {
      assert.ok(html.includes('SERP &amp; Newborn Matrix') && html.includes('Promoted Ads') && html.includes('Taxonomy &amp; Trend Intelligence'));
      assert.equal(html.includes('Guided Keywords:'), false, 'Duplicated Guided Keywords header strip must be deleted');
      assert.equal(html.includes('Semantic Visual Signals'), false, 'Retired Signals Bento must be deleted');
      assert.equal(html.includes('Co-Occurring Visual Power Pairs'), false, 'Retired separate Power Pairs wall must be deleted');
      assert.equal(html.includes("setSerpScope('breakout')") || html.includes("setSerpScope('velocity')"), false, 'Breakouts & High Velocity scopes must be deleted');
      assert.equal(html.includes('dominant_colors'), false, 'Zero dominant_colors in Keyword Studio');
      assert.equal(html.includes('growthPaceFilter'), false, 'Redundant PACE (24h / All) sub-toggle must be deleted');
      assert.equal(html.includes('copyPinBlueprint'), false, 'Blueprint action must be deleted');
      assert.equal(html.includes('Category Tree Frequency'), false, '4-col Category Tree Frequency sidebar must be deleted');
      assert.equal(html.includes('Top Niches') || html.includes('kwTaxTreeMode'), false, 'Hierarchy | Top Niches toggle must be deleted');
      assert.ok(html.includes('id="keyword-taxonomy-studio"') && html.includes('Include Related Pins in Scope'), 'Tab 3 must render unified Master-Detail Taxonomy Studio');
      assert.ok(html.includes('Switch Keyword') && html.includes('extractSelectedPinsRelated()'), 'Must render Switch Keyword selector and bulk Extract Related Pins toolbar');

      // Locked 4-block vertical sequence inside Tab 3:
      // 1. Taxonomy Studio -> 2. Freshness + Dominance -> 3. Trends + Audience -> 4. Popular Pins
      const idxStudio = html.indexOf('id="keyword-taxonomy-studio"');
      const idxFresh = html.indexOf('Page-1 Freshness &amp; Saves Benchmarks');
      const idxDom = html.indexOf('Domain &amp; Creator Dominance');
      const idxR1 = html.indexOf('52-Week Interest Over Time');
      const idxR1Aud = html.indexOf('Audience Age &amp; Gender');
      const idxPop = html.indexOf('>Popular Pins<');
      assert.ok(
        idxStudio > 0 && idxStudio < idxFresh && idxFresh < idxDom && idxDom < idxR1 && idxR1 < idxR1Aud && idxR1Aud < idxPop,
        'Tab 3 must render in locked 4-block order: Taxonomy Studio -> Benchmarks+Dominance -> Trends+Audience -> Popular Pins'
      );
    }

    const rig = createKwRig();
    const kw = rig.appInstance;
    kw.setStudioTab('newborn');
    assert.deepEqual([kw.activeTab, kw.serpScope], ['serp', 'newborn']);
    kw.setStudioTab('trends');
    assert.equal(kw.activeTab, 'intelligence');
    kw.setSerpScope('breakout');
    assert.equal(kw.serpScope, 'all', 'Retired breakout scope must normalize to all');
    kw.setSerpScope('velocity');
    assert.equal(kw.serpScope, 'all', 'Retired velocity scope must normalize to all');
    kw.setSerpScope('guest_gems');
    assert.equal(kw.serpScope, 'guest_only');
    assertAlpineTemplateBindings({ html: folderHtml, appInstance: kw, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'keywords-order-a-s2b' });
  });

  it('hydrates eager newborn_pins + deduplicates dual-captured SERP/Newborn without skewing organic serpIntelV6 or 25/25 ratio', async () => {
    const now = Date.now();
    const daysAgo = (d) => new Date(now - (d * 86_400_000)).toISOString();
    const active25 = Array.from({ length: 25 }, (_, i) => ({
      pin_id: String(100000000001 + i), rank_position: i + 1, guest_rank_position: i < 15 ? i + 1 : null,
      serp_presence: i < 15 ? 'dual' : 'auth_only', title: `Organic Lunch Pin ${i + 1}`, save_count: 1000 + i * 10,
      repin_count: 50, daily_save_velocity: 10 + i, created_at_pinterest: daysAgo(120), domain: 'lunchblog.example',
      destination_url: `https://lunchblog.example/p${i + 1}`, visual_annotations: ['Easy Lunch', 'Bento Box']
    }));
    const newborn2 = [
      { pin_id: '100000000001', title: 'Organic Lunch Pin 1', save_count: 1000, pin_age_days: 5, daily_save_velocity: 10, stage: 'discovered', created_at_pinterest: daysAgo(5) },
      { pin_id: '999000000002', title: 'Brand New Newborn Winner', save_count: 12, pin_age_days: 3, daily_save_velocity: 88, stage: 'watchlist', created_at_pinterest: daysAgo(3) }
    ];

    const calls = [];
    const rig = createKwRig({
      fetchImpl: async (url) => {
        const u = String(url); calls.push(u);
        if (u.startsWith('/api/keywords/serp-compare')) {
          return okJson({
            success: true, keyword: { id: 55, keyword: 'easy lunch ideas', target_pin_count: 25, search_volume: 432400 },
            current_pins: active25, dropped_out_pins: [], newborn_count: 2,
            newborn_stage_counts: { discovered: 1, watchlist: 1, promoted: 0, discarded: 0 }, newborn_pins: newborn2,
            expansions: [], taxonomy_updated_at: '2026-12-09T03:00:00Z', core_anchors: []
          });
        }
        if (u.startsWith('/api/keywords/trends')) {
          return okJson({ success: true, term: 'easy lunch ideas', exact_volume: 429912, estimated_volume: 429912, weekly_change: 14, monthly_change: -6, yearly_change: 0, collage_images: ['https://i.pinimg.com/736x/aa/bb/cc/lunch1.jpg'] });
        }
        return okJson({ success: true, folders: [] });
      }
    });
    const kw = rig.appInstance;
    await kw.selectKeyword({ id: 55, keyword: 'easy lunch ideas', target_pin_count: 25, search_volume: 432400 }, false);
    await new Promise((r) => setTimeout(r, 15));

    // Eager Newborn hydration (0 extra /newborn fetch when payload supplies newborn_pins)
    assert.equal(kw.newbornScopedCount, 2, 'Initial load must show Newborn 2 immediately (0 lag)');
    assert.equal(calls.some((u) => u.includes('/api/keywords/55/newborn')), false);

    // Header fresh Trends volume wins over stale DB snapshot (429,912 vs 432,400) + signed 7d/30d/1y badges
    assert.equal(kw.leafSearchVolume, 429912, 'Fresh Trends exact_volume 429,912 must beat stale snapshot 432,400');
    assert.equal(kw.formatSignedPct(kw.trendsData.weekly_change), '+14%');
    assert.equal(kw.formatSignedPct(kw.trendsData.monthly_change), '-6%');
    assert.equal(kw.formatSignedPct(kw.trendsData.yearly_change), '0%');

    // Deduplicated All Pins union = 25 organic + 1 unique non-SERP newborn = 26 (NOT 27!)
    kw.setSerpScope('all');
    assert.equal(kw.filteredPins.length, 26, 'Dual-captured SERP+Newborn pin must deduplicate to 26 total rows');
    const dualRow = kw.filteredPins.find((p) => p.pin_id === '100000000001');
    assert.equal(Boolean(dualRow?.is_newborn_pin || dualRow?.newborn_stage), true, 'Dual-captured row must retain newborn badge');

    // Organic SERP purity: 25/25 ratio & Page-1 Floor=1000 & 0% <=30d (NOT skewed by 3-day / 12-save Newborn pin!)
    assert.equal(kw.serpMovementRatioLabel, '25/25');
    assert.equal(kw.serpIntelV6.total, 25);
    assert.equal(kw.serpIntelV6.benchmarks.p1Floor, 1000, 'Non-SERP Newborn saves=12 must NOT lower organic Page-1 Floor');
    assert.equal(kw.serpIntelV6.freshness.fresh30Count, 0, 'Non-SERP Newborn 3d age must NOT skew organic Freshness');

    // Parallel fallback when server omits newborn_pins
    const fbCalls = [];
    const fbRig = createKwRig({
      fetchImpl: async (url) => {
        const u = String(url);
        fbCalls.push(u);
        if (u.startsWith('/api/keywords/serp-compare')) {
          return okJson({ success: true, keyword: { id: 77, keyword: 'quick salad' }, current_pins: [], dropped_out_pins: [] });
        }
        if (u.startsWith('/api/keywords/77/newborn')) {
          return okJson({ success: true, total: 1, pins: [{ pin_id: '888000000001', title: 'Salad Newborn', stage: 'discovered' }] });
        }
        return okJson({ success: true, folders: [] });
      }
    });
    await fbRig.appInstance.selectKeyword({ id: 77, keyword: 'quick salad' }, false);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(fbCalls.some((u) => u.startsWith('/api/keywords/77/newborn')), 'Must eagerly fetch /newborn in parallel when serp-compare omits newborn_pins');
    assert.equal(fbRig.appInstance.newbornScopedCount, 1);
  });
});

describe('49B. Unified Master-Detail Keyword Taxonomy Studio, Bulk Related Extraction & Popular Pins', () => {
  it('loads unified 6-surface Master-Detail studio, honors include_related toggle, runs Track/Campaign/Sync & bulk Related Pins dispatch', async () => {
    const reqs = [];
    const rig = createKwRig({
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const body = opts.body ? JSON.parse(opts.body) : null;
        reqs.push({ url: u, method: String(opts.method || 'GET').toUpperCase(), body });
        if (u.startsWith('/api/keywords/55/taxonomy/pins')) {
          return okJson({ success: true, total: 2, pins: [{ pin_id: '501', title: 'High Protein Lunch Bowl', save_count: 900, daily_save_velocity: 40, surface_badge: '#1' }] });
        }
        if (u.startsWith('/api/keywords/55/taxonomy?')) {
          const incRel = !u.includes('include_related=false');
          return okJson({
            success: true, keyword_id: 55, surface: 'all', include_related: incRel,
            surface_counts: { all: incRel ? 15 : 10, organic_serp: 8, newborn: 2, related: incRel ? 5 : 0, creators: 0, promoted_ads: 0 },
            telemetry: { total_pins: incRel ? 15 : 10, total_unique_slugs: 3, mapped_count: 2, due_count: 1, coverage_pct: 67, zero_annotation_pins_count: 1, execution_mode: 'fleet', interactive_sync_limit: 5000 },
            category_capsules: [
              { path: 'Food', name: 'Food', kind: 'branch', term_count: 2, mapped_count: 2, coverage_pct: 100, pin_count: 3, share_pct: 100, velocity_sum: 65 },
              { path: '__unmapped_emerging__', name: 'Unmapped & Emerging', kind: 'unmapped', term_count: 1, mapped_count: 0, coverage_pct: 0, pin_count: 1, share_pct: 33 }
            ],
            tabs: {
              hierarchy_tree: { roots: [{ path: 'Food', name: 'Food', depth: 0, term_count: 2, mapped_count: 2, coverage_pct: 100, pin_count: 3, share_pct: 100, velocity_sum: 65, children: [{ path: 'Food > Lunch', name: 'Lunch', depth: 1, term_count: 2, mapped_count: 2, coverage_pct: 100, pin_count: 3, share_pct: 100 }] }], standalone: null },
              top_interests: [{ slug: 'bento-box', label: 'Bento Box', search_volume: 310000, pin_count: 2, share_pct: 67, daily_save_velocity: 65, branch: 'Food > Lunch', freshness: 'fresh' }],
              arbitrage_gaps: [{ slug: 'easy-lunch-ideas-for-work', label: 'Easy Lunch Ideas For Work', search_volume: 145000, pin_count: 1, opportunity_score: 88, gap_reason: 'Untracked · Low Saturation', branch: 'Food > Lunch' }],
              cross_surface_matrix: { rows: [{ slug: 'bento-box', label: 'Bento Box', surfaces: { organic_serp: 2, newborn: 1, related: incRel ? 2 : 0, creators: 0, promoted_ads: 0 }, surface_count: incRel ? 3 : 2, pin_count: 2, daily_save_velocity: 65 }], pairs: [{ key: 'pair:bento-box||meal-prep', label: 'Bento Box + Meal Prep', slugs: ['bento-box', 'meal-prep'], pin_count: 2, daily_save_velocity: 65 }] },
              unmapped_emerging: { zero_annotation_pins_count: 1, unmapped_count: 1, pending_count: 0, terms: [{ slug: 'pasta-salad', label: 'Pasta Salad', pin_count: 1, daily_save_velocity: 5, taxonomy_status: 'unmapped' }] }
            }
          });
        }
        if (u === '/api/keywords/55/taxonomy/sync') return okJson({ success: true, queued: true, execution_mode: 'fleet' }, 202);
        if (u === '/api/keywords/55/related-pins/crawl' || u === '/api/folders/9/pin-graph-seeds') return okJson({ success: true, queued_count: 2, skipped_recent_count: 0, mode: 'fleet' }, 202);
        return okJson({ success: true, keywords: [{ id: 55, keyword: 'easy lunch ideas', slug: 'easy-lunch-ideas' }, { id: 56, keyword: 'high protein dinner', slug: 'high-protein-dinner' }], folders: [{ id: 9, name: 'Lunch Ops' }] });
      }
    });
    const kw = rig.appInstance;
    kw.activeFolderId = 9;
    kw.selectedKeyword = { id: 55, keyword: 'easy lunch ideas' };
    kw.keywords = [
      { id: 55, keyword: 'easy lunch ideas', slug: 'easy-lunch-ideas' },
      { id: 56, keyword: 'high protein dinner', slug: 'high-protein-dinner' }
    ];
    kw.trendsData = { term: 'easy lunch ideas', collage_images: Array.from({ length: 11 }, (_, i) => `https://i.pinimg.com/236x/aa/bb/cc/img${i}.jpg`) };

    await kw.taxStudioLoad('all');
    assert.equal(kw.taxStudioArbitrageGaps, undefined);
    assert.deepEqual([kw.taxStudioSurfaceCounts.all, kw.taxStudioCapsules.length, kw.taxStudioTopInterests.length, kw.taxStudioZeroAnnotationCount], [15, 2, 1, 1]);

    // Toggle Include Related Pins in Scope OFF end-to-end
    await kw.taxStudioToggleIncludeRelated();
    assert.equal(kw.taxStudioIncludeRelated, false);
    assert.equal(kw.taxStudioSurfaceCounts.related, 0);
    assert.ok(reqs.some((r) => r.url.includes('/api/keywords/55/taxonomy?') && r.url.includes('include_related=false')));

    // Sticky Right-Pane Inspector lazy loads pins & 0-Annotation Pins separation
    kw.taxStudioInspectZeroAnnotations();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(reqs.some((r) => r.url.includes('/api/keywords/55/taxonomy/pins') && r.url.includes('mode=zero_annotations')));

    // 1-Click Track Keyword, Add to Campaign & Sync Now
    await kw.taxStudioTrackTerm('Easy Lunch Ideas For Work');
    assert.ok(reqs.some((r) => r.url === '/api/keywords/intake' && r.body.keywords.includes('Easy Lunch Ideas For Work')));
    await kw.taxStudioAddToCampaign('Easy Lunch Ideas For Work');
    assert.ok(reqs.filter((r) => r.url === '/api/keywords/intake' && r.body.folder_id === 9 && r.body.keywords.includes('Easy Lunch Ideas For Work') && r.body.run_serp !== false).length >= 2);
    assert.equal(kw.triggerKeywordTaxonomySync, undefined);
    await kw.taxStudioTriggerSync(false);
    assert.ok(reqs.some((r) => r.url === '/api/keywords/55/taxonomy/sync' && r.method === 'POST'));

    // Top bulk toolbar [Extract Related Pins] + [Clear] -> Wave-1 SSOT (campaign route when activeFolderId set, keyword route when standalone)
    kw.selectedPinIds = ['501000000001', '502000000002'];
    await kw.extractSelectedPinsRelated();
    assert.ok(reqs.some((r) => r.url === '/api/folders/9/pin-graph-seeds' && r.body.pin_ids.length === 2));
    assert.equal(kw.selectedPinIds.length, 0);
    kw.activeFolderId = null;
    kw.selectedPinIds = ['503000000003', '504000000004'];
    await kw.extractSelectedPinsRelated();
    assert.ok(reqs.some((r) => r.url === '/api/keywords/55/related-pins/crawl' && r.body.pin_ids.length === 2));
    assert.equal(kw.selectedPinIds.length, 0);

    // Searchable Switch Keyword lists ALL keywords with canonical /keywords/:slug href
    assert.equal(kw.switchKeywordMatches.length, 2);
    assert.equal(kw.getCanonicalKeywordHref({ keyword: 'high protein dinner' }), '/keywords/high-protein-dinner');

    // Official 9-Pin Popular Pins: default 'collage', 'full' toggle, <=9 /736x/, 0 nested <a>, image_signature dedup + times_seen + entry.link
    assert.equal(kw.popularPinsView, 'collage');
    assert.equal(kw.effectivePopularPins.length, 9);
    assert.ok(kw.effectivePopularPins.every((p) => p.pin_id === '' && p.hd_url.includes('/736x/') && !p.pinterest_url.includes('/pin/')));
    kw.trendsData = {
      term: 'easy lunch ideas',
      popular_pins: [
        { image_url: 'https://i.pinimg.com/236x/11/22/33/a.jpg', image_signature: 'sig-dup', times_seen: 4, link: 'https://www.pinterest.com/search/pins/?q=lunch+custom' },
        { image_url: 'https://i.pinimg.com/474x/11/22/33/a-dup.jpg', meta: { image_signature: 'sig-dup' }, times_seen: 2 },
        { image_url: 'https://i.pinimg.com/236x/44/55/66/b.jpg', image_signature: 'sig-b', resolved_pin_id: '900111222333', has_dossier: false, times_seen: 3 },
        { image_url: 'https://i.pinimg.com/236x/77/88/99/c.jpg', image_signature: 'sig-c', resolved_pin_id: '900444555666', has_dossier: true, times_seen: 5 }
      ]
    };
    assert.equal(kw.effectivePopularPins.length, 3);
    assert.deepEqual([kw.effectivePopularPins[0].key, kw.effectivePopularPins[0].times_seen, kw.effectivePopularPins[0].pinterest_url], ['sig:sig-dup', 4, 'https://www.pinterest.com/search/pins/?q=lunch+custom']);
    assert.deepEqual([kw.effectivePopularPins[1].key, kw.effectivePopularPins[1].pin_id, kw.effectivePopularPins[1].has_dossier, kw.effectivePopularPins[1].pinterest_url], ['sig:sig-b', '900111222333', false, 'https://www.pinterest.com/pin/900111222333/']);
    assert.deepEqual([kw.effectivePopularPins[2].pin_id, kw.effectivePopularPins[2].has_dossier, kw.effectivePopularPins[2].pinterest_url], ['900444555666', true, '/pin/900444555666']);
    kw.setPopularPinsView('full');
    assert.equal(kw.popularPinsView, 'full');
  });

  it('enforces single-fetch /keywords/:slug boot, non-reactive dictionary store, formatFilter linkless veto & Day-1 velocity formatting', async () => {
    const serpCalls = [];
    const pins10 = Array.from({ length: 10 }, (_, i) => ({
      pin_id: String(200000000001 + i), rank_position: i + 1, title: `Bento Pin ${i + 1}`,
      save_count: 100 + i * 10, daily_save_velocity: i === 0 ? null : i + 1, is_day1_blocked: i === 0,
      created_at_pinterest: new Date(Date.now() - i * 86_400_000).toISOString(),
      domain: i === 0 ? 'lunchblog.example' : (i === 1 ? '' : 'recipes.example'),
      destination_url: i === 1 ? '' : `https://recipes.example/p${i}`, is_linkless: i === 1,
      format: i <= 1 ? 'IDEA PIN' : 'STANDARD IMAGE',
      visual_annotations: ['Bento Box']
    }));
    const rig = createKwRig({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('/api/keywords/serp-compare')) {
          serpCalls.push(u);
          return okJson({
            success: true, keyword: { id: 88, keyword: 'bento lunch ideas' }, current_pins: pins10, dropped_out_pins: [], newborn_pins: [], expansions: [],
            taxonomy_updated_at: '2026-12-10T01:00:00Z', core_anchors: [{ tag: 'bento box', count: 10 }]
          });
        }
        return okJson({ success: true, folders: [], keywords: [] });
      }
    });
    const kw = rig.appInstance;
    await kw.loadKeywordBySlugOrText('bento-lunch-ideas', false, false);
    assert.equal(serpCalls.length, 1, 'Initial slug boot must fetch /api/keywords/serp-compare at most ONCE');
    assert.ok(serpCalls[0].includes('slug=bento-lunch-ideas'));
    assert.equal(kw.selectedKeywordDetails?.taxonomy_updated_at, '2026-12-10T01:00:00Z');
    assert.equal('taxonomy_explorer' in (kw.selectedKeywordDetails || {}), false);
    assert.equal('visual_intelligence' in (kw.selectedKeywordDetails || {}), false);
    assert.equal(kw.formatVelocitySafe(null, { is_day1_blocked: true }), 'Day 1');
    kw.formatFilter = 'IDEA PIN';
    assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id), ['200000000002']);
    kw.formatFilter = 'STANDARD IMAGE';
    assert.equal(kw.filteredPins.some((p) => p.pin_id === '200000000001'), true);
  });
});

describe('49C. Popular Pins Cache Healing, Fleet includeCollage:true & Promoted Ads has_dossier Symmetry', () => {
  it('heals empty cached collage_images via Zero-Cookie term_images, back-syncs fresh volume, and enables includeCollage in fleet', async () => {
    clearInterestVolumeCachesForTest();
    const writes = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM trends_cache/i.test(q) && vals[0] === 'term_trends') {
        return [{
          payload: { success: true, term: 'easy lunch ideas', country: 'US', counts_52_weeks: [40, 80], collage_images: [] },
          updated_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 600_000).toISOString()
        }];
      }
      if (/INSERT INTO trends_cache/i.test(q)) {
        writes.push({ kind: vals[0], key: vals[2], payload: vals[3]?.value ?? vals[3] });
        return [];
      }
      if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1 }];
      return [];
    });

    const termImgReqs = [];
    const healed = await withMockedGlobalFetch(
      async (url, init = {}) => {
        const u = String(url);
        if (u.includes('trends.pinterest.com/term_images/')) {
          termImgReqs.push({ url: u, method: init.method, cookie: init.headers?.Cookie || '' });
          return okJson({ 'easy lunch ideas': ['https://i.pinimg.com/236x/aa/bb/cc/healed1.jpg', 'https://i.pinimg.com/474x/aa/bb/cc/healed2.jpg'] });
        }
        return okJson({});
      },
      () => fetchPinterestTrends('easy lunch ideas', 'US', false, { sql })
    );

    assert.equal(healed.cached, true);
    assert.equal(termImgReqs.length, 1);
    assert.equal(termImgReqs[0].method, 'POST');
    assert.equal(termImgReqs[0].cookie.includes('_pinterest_sess'), false);
    assert.deepEqual(healed.collage_images, ['https://i.pinimg.com/736x/aa/bb/cc/healed1.jpg', 'https://i.pinimg.com/736x/aa/bb/cc/healed2.jpg']);
    assert.equal(healed.popular_pins.length, 2);
    assert.ok(healed.popular_pins.every((p) => p.pin_id === '' && p.source === 'trends_collage' && p.link === 'https://www.pinterest.com/search/pins/?q=easy%20lunch%20ideas'));
    assert.ok(writes.some((w) => w.kind === 'term_trends'), 'Healed collage_images must persist back to trends_cache (term_trends)');

    // Stage 0 fleet expansion must pass includeCollage: true (calling term_images/)
    const fleetUrls = [];
    await withMockedGlobalFetch(async (url) => {
      fleetUrls.push(String(url));
      if (String(url).includes('term_images')) return okJson({ 'fleet lunch': ['https://i.pinimg.com/236x/11/22/33/f.jpg'] });
      if (String(url).includes('trends.pinterest.com')) return okJson([{ term: 'fleet lunch', counts: [50, 75] }]);
      return okJson({ resource_response: { data: {} } });
    }, () => runStage1ExpansionSlice(sql, { expansionKeywords: [{ id: 1, keyword: 'fleet lunch' }], workspaceId: 1, force: true }));
    assert.ok(fleetUrls.some((u) => u.includes('trends.pinterest.com/term_images/')), 'Fleet Stage-0 must fetch term_images (includeCollage: true)');

    const popDirect = await fetchPinterestTrendsPopularPins(null, 'fleet lunch', 'US', true, {
      fetchImpl: async () => okJson({ 'fleet lunch': ['https://i.pinimg.com/236x/11/22/33/f.jpg'] })
    });
    assert.equal(popDirect.source, 'trends_collage');
    assert.equal(popDirect.popular_pins[0].pin_id, '');

    const withSeen = sanitizePopularPinsList([
      { image_url: 'https://i.pinimg.com/236x/11/22/33/f.jpg', times_seen: 4, resolved_pin_id: '900111222333', has_dossier: false },
      { image_url: 'https://i.pinimg.com/236x/44/55/66/g.jpg', times_seen: 2, resolved_pin_id: '900222333444', has_dossier: true }
    ], 'fleet lunch');
    assert.deepEqual([withSeen[0].times_seen, withSeen[0].has_dossier, withSeen[0].link], [4, false, 'https://www.pinterest.com/pin/900111222333/']);
    assert.deepEqual([withSeen[1].has_dossier, withSeen[1].link], [true, '/pin/900222333444']);
  });

  it('enforces symmetric has_dossier telemetry & Zero-404 links across Keyword and Folder Promoted Ads API + UI', async () => {
    const promotedSql = createMockSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 9, workspace_id: 1, name: 'Lunch Ops', metadata: {} }];
      if (/unfiltered_total/i.test(q)) {
        return [{ unfiltered_total: 2, active_count: 1, unique_advertisers: 2, keywords_with_ads: 2, filtered_total: 2, domain_options: ['bentoco.com', 'extad.com'], keyword_options: ['easy lunch ideas'] }];
      }
      if (/FROM resolved_promoted kspp/i.test(q) || (/FROM keyword_serp_promoted_pins kspp/i.test(q) && !/scoped_raw/i.test(q))) {
        assert.ok(q.includes('LEFT JOIN universal_master_pins ump'), 'Must LEFT JOIN universal_master_pins for dossier telemetry');
        assert.ok(q.includes('ump_sig'), 'Must include ump_sig live image_signature lateral resolution');
        assert.match(q, /GROUP BY sr\.creative_key/i, 'Must deduplicate promoted ads by creative_key');
        assert.ok(q.includes('advertiser_attr') && q.includes('has_domain_dossier'), 'Promoted SQL must compute inline K2 advertiser & domain dossier flags in single pass');
        return [
          { workspace_id: 1, keyword_id: 55, keyword: 'easy lunch ideas', matched_keywords: ['easy lunch ideas', 'bento prep'], creative_key: 'pin:900111222333', ad_identity_key: '900111222333', pin_id: '900111222333', is_active_latest: true, best_slot: 1, ad_seen_count: 5, advertiser_name: 'Bento Co', promoter_username: 'bento_studio', advertiser_attr: { has_creator_studio: true, profile_status: 'active' }, domain: 'bentoco.com', clean_domain: 'bentoco.com', has_domain_dossier: true, title: 'Pro Bento Box', destination_url: 'https://bentoco.com/box', has_dossier: true, save_count: 1420, repin_count: 230, daily_save_velocity: 38 },
          { workspace_id: 1, keyword_id: 55, keyword: 'easy lunch ideas', matched_keywords: ['easy lunch ideas'], creative_key: 'sig:11112222333344445555666677778888', ad_identity_key: 'sig:11112222333344445555666677778888', pin_id: null, is_active_latest: true, best_slot: 4, ad_seen_count: 2, advertiser_name: 'Unresolved Ad', promoter_username: 'unowned_adv', advertiser_attr: { has_creator_studio: false, profile_status: 'active' }, domain: 'extad.com', clean_domain: 'extad.com', has_domain_dossier: false, title: 'External Only Ad', destination_url: 'https://extad.com/deal', has_dossier: false, save_count: 999, repin_count: 888, daily_save_velocity: 77 }
        ];
      }
      return [];
    });

    const kwAds = await listKeywordPromotedPins(promotedSql, 55, { workspaceId: 1 });
    const folderAds = await listFolderPromotedPins(promotedSql, 9, { workspaceId: 1 });

    for (const res of [kwAds, folderAds]) {
      assert.equal(res.promoted_pins.length, 2);
      const [withDossier, noDossier] = res.promoted_pins;
      assert.deepEqual([withDossier.has_dossier, withDossier.save_count, withDossier.repin_count, withDossier.daily_save_velocity, withDossier.internal_pin_href], [true, 1420, 230, 38, '/pin/900111222333']);
      assert.deepEqual([noDossier.has_dossier, noDossier.save_count, noDossier.repin_count, noDossier.daily_save_velocity, noDossier.internal_pin_href, noDossier.external_href], [false, null, null, null, null, 'https://extad.com/deal']);
    }

    const kw = createKwRig().appInstance;
    kw.activeFolderId = 9;
    assert.deepEqual([kw.promotedAdHasDossier(kwAds.promoted_pins[0]), kw.promotedAdPrimaryHref(kwAds.promoted_pins[0]), kw.promotedAdAdvertiserHref(kwAds.promoted_pins[0]), kw.promotedAdDomainHref(kwAds.promoted_pins[0])], [true, '/pin/900111222333?folder_id=9', '/creators/@bento_studio?folder_id=9', '/domains/bentoco.com?folder_id=9']);
    assert.deepEqual([kw.promotedAdHasDossier(kwAds.promoted_pins[1]), kw.promotedAdPrimaryHref(kwAds.promoted_pins[1]), kw.promotedAdAdvertiserHref(kwAds.promoted_pins[1]), kw.promotedAdDomainHref(kwAds.promoted_pins[1]), kw.promotedAdSiteHref(kwAds.promoted_pins[1])], [false, 'https://extad.com/deal', 'https://www.pinterest.com/unowned_adv/', '', 'https://extad.com/deal']);
  });

  it('enforces Row 5 Zero-404 Domain Dominance gating (owned -> <a>, repin-only -> <span>, internal/non-dot excluded)', async () => {
    const html = getKeywordsPageHtml('easy-lunch-ideas', '', '2');
    assert.ok(html.includes('<template x-if="dom.hasDomainDossier">') && html.includes('<template x-if="!dom.hasDomainDossier">') && html.includes('<span class="font-semibold kw-i truncate" x-text="dom.domain"></span>'));

    let failDossier = false;
    const serpSql = createMockSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords\b/i.test(q)) return [{ id: 55, keyword: 'easy lunch ideas', last_crawled_at: '2026-12-09T01:00:00Z' }];
      if (/FROM keyword_serp_positions ksp/i.test(q) && /is_displaced = FALSE/i.test(q)) {
        return [
          { pin_id: '101', rank_position: 1, title: 'Owned', domain: 'owned-blog.com', save_count: 800, destination_url: 'https://owned-blog.com/a' },
          { pin_id: '102', rank_position: 2, title: 'Repin', domain: 'repin-only.com', save_count: 500, destination_url: 'https://repin-only.com/b' },
          { pin_id: '103', rank_position: 3, title: 'Short', domain: 'pin.it', save_count: 300, destination_url: 'https://pin.it/abc' },
          { pin_id: '104', rank_position: 4, title: 'Linkless', domain: 'uploaded by user', save_count: 200, destination_url: '' }
        ];
      }
      if (/FROM keyword_serp_positions ksp/i.test(q) && /is_displaced = TRUE/i.test(q)) return [{ pin_id: '105', last_known_rank: 9, title: 'Displaced', domain: 'repin-only.com', is_displaced: true }];
      if (/WITH paged_wnp AS/i.test(q)) return [{ pin_id: '109', title: 'Newborn', clean_domain: 'owned-blog.com', domain: 'owned-blog.com', stage: 'discovered' }];
      if (/WITH candidates AS/i.test(q)) {
        if (failDossier) throw Object.assign(new Error('missing rel'), { code: '42P01' });
        return [{ domain: 'owned-blog.com' }];
      }
      return [];
    });

    const comp = await getKeywordSERPComparison(serpSql, 55, null, { workspaceId: 1 });
    assert.deepEqual(comp.current_pins.map((p) => [p.pin_id, p.has_domain_dossier]), [['101', true], ['102', false], ['103', false], ['104', false]]);
    assert.deepEqual([comp.dropped_out_pins[0].has_domain_dossier, comp.newborn_pins[0]?.has_domain_dossier], [false, true]);
    for (const removedField of ['visual_intelligence', 'taxonomy_explorer', 'tag_frequencies']) {
      assert.equal(removedField in comp, false, `getKeywordSERPComparison must omit ${removedField}`);
    }
    for (const keptField of ['taxonomy_updated_at', 'current_pins', 'promoted_pins', 'newborn_pins', 'expansions', 'guides', 'core_anchors', 'intelligence', 'stats']) {
      assert.equal(keptField in comp, true, `getKeywordSERPComparison must preserve ${keptField}`);
    }

    failDossier = true;
    await assert.rejects(() => getKeywordSERPComparison(serpSql, 55, null, { workspaceId: 1 }), { code: '42P01' });

    const kw = createKwRig().appInstance;
    kw.selectedKeywordDetails = {
      keyword: { id: 55, keyword: 'easy lunch ideas' }, dropped_out_pins: [],
      current_pins: [
        ...comp.current_pins,
        { pin_id: '106', rank_position: 5, domain: 'www.pinterest.co.uk', save_count: 100, has_domain_dossier: false },
        { pin_id: '107', rank_position: 6, domain: 'i.pinimg.com', save_count: 100, has_domain_dossier: false },
        { pin_id: '108', rank_position: 7, domain: 'nodotlabel', save_count: 100, has_domain_dossier: false }
      ]
    };
    kw._recomputePinScopes();
    assert.deepEqual(Array.from(kw.serpIntelV6.dominance.topDomains, (d) => [d.domain, d.hasDomainDossier]), [['owned-blog.com', true], ['repin-only.com', false]]);
  });

  it('preserves native new-tab modifier clicks on canonical /keywords/:slug links in Switch Keyword and retires omnibar', () => {
    const html = getKeywordsPageHtml('easy-lunch-ideas', '', '2');
    assert.ok(html.includes('@click="onKeywordLinkClick($event, kw)"'));
    assert.equal(html.includes('omnibarQuery'), false, 'Retired center omnibar must be removed from SERP Studio header');
    assert.equal(html.includes('@click.prevent="navigateToKeyword'), false, 'Must not hijack Cmd/Ctrl/Shift/Alt/middle-click on canonical /keywords/:slug links');
    const kw = createKwRig().appInstance;
    const navigated = [];
    kw.navigateToKeyword = (target) => navigated.push(target.id);
    kw.isKeywordSwitcherOpen = true;
    kw.keywordSwitcherQuery = 'soup';
    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      let prevented = false;
      kw.onKeywordLinkClick({ ...mod, preventDefault: () => { prevented = true; } }, { id: 55, keyword: 'cozy soup' });
      assert.equal(prevented, false, `Modifier click ${JSON.stringify(mod)} must not call preventDefault`);
    }
    assert.equal(navigated.length, 0);
    assert.deepEqual([kw.isKeywordSwitcherOpen, kw.keywordSwitcherQuery], [true, 'soup']);
    let leftPrevented = false;
    kw.onKeywordLinkClick({ button: 0, preventDefault: () => { leftPrevented = true; } }, { id: 55, keyword: 'cozy soup' });
    assert.deepEqual([leftPrevented, navigated, kw.isKeywordSwitcherOpen, kw.keywordSwitcherQuery], [true, [55], false, '']);
  });
});
