/**
 * tests/27-stage2-keywords-studio-ui.test.mjs
 *
 * Stage 2 Behavioral, SSR Byte-Budget & Alpine VM Verification Suite for Keyword SERP Studio (`/keywords`).
 * Covers all 9 V5.1 UI deliverables with 0 filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import {
  runKeywordsV6ShrinkageAndOverlayAssertions,
  runKeywordsV6RatioAndPopularPinsTests,
  runKeywordsV6NewbornTabTests,
  runKeywordsV6IntelBentoTests
} from './helpers/t27-keywords-v6-bento-tests.mjs';

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function createKeywordsVmRig({ fetchImpl = null, pathname = '/keywords' } = {}) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('keywords').code,
    factoryExpr: 'keywordStudio()',
    pathname,
    fetchImpl
  });
}

describe('27. Stage 2 Keyword SERP Studio (/keywords) — SSR Hygiene, Byte Budget & All 9 V5.1 Capabilities', () => {
  it('enforces SSR byte budget (< 278 KiB), hides Direct URL & retired KPI/velocity copy, and passes Alpine VM Proxy + AST audits', () => {
    const rootHtml = getKeywordsPageHtml();
    const folderHtml = getKeywordsPageHtml('boho-lamp', '', '42');

    const rootBytes = Buffer.byteLength(rootHtml, 'utf8');
    const folderBytes = Buffer.byteLength(folderHtml, 'utf8');
    assert.ok(rootBytes < 278 * 1024, `keywords-ui SSR HTML (${(rootBytes / 1024).toFixed(2)} KiB) must stay < 278 KiB`);
    assert.ok(folderBytes < 278 * 1024, `keywords-ui (folder) SSR HTML (${(folderBytes / 1024).toFixed(2)} KiB) must stay < 278 KiB`);

    assertPhase4BV5HtmlHygiene([
      ['keywords-ui (stage2)', rootHtml],
      ['keywords-ui (stage2 folder)', folderHtml]
    ]);

    for (const [label, html] of [['root', rootHtml], ['folder', folderHtml]]) {
      assert.equal(html.includes('Direct URL'), false, `[${label}] must hide Direct URL readout`);
      assert.equal(html.includes('Save Velocity Pulse'), false, `[${label}] must remove KPI 2 Save Velocity Pulse`);
      assert.equal(html.includes('Arbitrage Verdict'), false, `[${label}] must remove KPI 3 Arbitrage Verdict`);
      assert.equal(html.includes('Semantic Modifiers'), false, `[${label}] must remove KPI 4 Semantic Modifiers`);
      assert.equal(html.includes('Avg Daily Velocity'), false, `[${label}] must retire Avg Daily Velocity dashboard KPI`);
      assert.equal(/\bavg_daily_velocity\b/.test(html), false, `[${label}] must contain 0 avg_daily_velocity bindings`);
      assert.ok(html.includes('SERP Movement'), `[${label}] must render inline SERP Movement bar`);
      assert.ok(html.includes('Promoted Ads'), `[${label}] must render Promoted Ads tab`);
      assert.ok(html.includes('Guest Gems'), `[${label}] must render Guest Gems filter`);
    }

    const kwAsset = getClientJsAsset('keywords');
    const astAudit = inspectBundleAstHygiene(kwAsset.code, 'keywords-stage2');
    assert.deepEqual(astAudit.duplicateKeys, [], 'keywords bundle must have 0 duplicate keys');
    assert.deepEqual(astAudit.eatenRegexes, [], 'keywords bundle must have 0 eaten regexes');
    assert.equal(/\bavg_daily_velocity\b/.test(kwAsset.code), false, 'keywords bundle must not read retired avg_daily_velocity');
    assert.equal(kwAsset.code.includes("localStorage.setItem('theme'"), false, 'keywords bundle must persist pa_theme instead of legacy theme');

    const rig = createKeywordsVmRig({ pathname: '/campaigns/42/keywords' });
    for (const [label, html] of [['keywords-ui (stage2 root)', rootHtml], ['keywords-ui (stage2 folder)', folderHtml]]) {
      assertAlpineTemplateBindings({
        html, appInstance: rig.appInstance, win: rig.win, doc: rig.doc, storage: rig.storage,
        extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label
      });
    }
  });

  it('builds untruncated clickable /ideas/<slug>/<id>/ taxonomy breadcrumbs and renders leaf Search Volume with strict null -> — vs 0 -> 0 semantics', async () => {
    const rig = createKeywordsVmRig({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('/api/keywords/serp-compare')) {
          return makeJsonResponse({
            success: true,
            keyword: { id: 7, keyword: 'boho lamp', interest_id: '925056443165', search_volume: null, target_pin_count: 25 },
            taxonomy_chain: [
              { name: 'Home &amp; Decor', url: 'https://www.pinterest.com/ideas/home-decor/935249274030/', id: '935249274030' },
              { name: 'Lighting', url: '/ideas/lighting/901234567890/', id: '901234567890' },
              { name: 'Bad Link', url: 'javascript:alert(1)', id: null },
              { name: 'Boho Lamp', url: '', id: '925056443165' }
            ],
            current_pins: Array.from({ length: 25 }, (_, i) => ({
              pin_id: String(100000000000 + i), rank_position: i + 1, guest_rank_position: i < 15 ? i + 1 : null, title: `Pin ${i + 1}`, daily_save_velocity: null
            })),
            dropped_out_pins: [], unresolved_guest_pins: [], promoted_pins: [],
            stats: { total: 25, climbed: 6, dropped: 3, stable: 14, new_entries: 2, dropped_out: 0 },
            dual_serp_stats: { dual_count: 15, auth_only_count: 10, guest_only_count: 0, guest_unresolved_total: 0, promoted_active_count: 1, promoted_total_count: 2 }
          });
        }
        if (u.startsWith('/api/keywords/trends')) return makeJsonResponse({ success: true, data: {} });
        return makeJsonResponse({ success: true, folders: [] });
      }
    });

    const kw = rig.appInstance;
    assert.equal(kw.appSettings.default_serp_top_n, 25);
    assert.equal(kw.intakeForm.serp_top_n, 25);
    assert.equal(kw.fleetDispatchMaxPins, 25);
    assert.equal('enable_related_pins' in kw.intakeForm, false);
    assert.equal('related_pins' in kw.intakeForm.surfaces, false);

    await kw.selectKeyword({ id: 7, keyword: 'boho lamp' }, false);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const crumbs = kw.taxonomyBreadcrumbs;
    assert.equal(crumbs.length, 4);
    assert.equal(crumbs[0].name, 'Home & Decor');
    assert.equal(crumbs[0].url, 'https://www.pinterest.com/ideas/home-decor/935249274030/');
    assert.equal(crumbs[1].url, 'https://www.pinterest.com/ideas/lighting/901234567890/');
    assert.equal(crumbs[2].url, '', 'javascript: taxonomy URL must be stripped');
    assert.equal(crumbs[3].url, 'https://www.pinterest.com/ideas/boho-lamp/925056443165/');

    // Strict null/0 -> em-dash, positive integer -> formatted number
    assert.equal(kw.leafSearchVolume, null);
    assert.equal(kw.formattedLeafSearchVolume, '\u2014');

    kw.selectedKeywordDetails.keyword.search_volume = 0;
    assert.equal(kw.leafSearchVolume, null);
    assert.equal(kw.formattedLeafSearchVolume, '\u2014');

    kw.selectedKeywordDetails.keyword.search_volume = 42500;
    assert.equal(kw.leafSearchVolume, 42500);
    assert.equal(kw.formattedLeafSearchVolume, '42,500');

    // Compact inline SERP Movement ratio 25/25 & Dual-SERP stats
    assert.equal(kw.effectiveSerpTopN, 25);
    assert.equal(kw.serpMovementRatioLabel, '25/25');
    assert.equal(kw.dualSerpSummary.dual, 15);
    assert.equal(kw.dualSerpSummary.authOnly, 10);
    assert.equal(kw.dualSerpSummary.promotedTotal, 2);
  });

  it('supports Dual-SERP Auth/Guest badges, guest_rank_position sort fallback, Guest Gems + unresolved_guest_pins, and Promoted Ads tab fetch', async () => {
    const calls = [];
    const rig = createKeywordsVmRig({
      fetchImpl: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.startsWith('/api/keywords/serp-compare')) {
          return makeJsonResponse({
            success: true,
            keyword: { id: 9, keyword: 'autumn wreath', search_volume: 12000 },
            current_pins: [
              { pin_id: '101', rank_position: 1, guest_rank_position: 3, serp_presence: 'dual', title: 'Dual Pin', daily_save_velocity: 12 },
              { pin_id: '102', rank_position: 4, guest_rank_position: null, last_known_guest_rank: 8, serp_presence: 'auth_only', title: 'Auth Pin', daily_save_velocity: 0 },
              { pin_id: '103', rank_position: null, guest_rank_position: 2, guest_seen_count: 5, serp_presence: 'guest_only', title: 'Guest Gem Pin', daily_save_velocity: null }
            ],
            unresolved_guest_pins: [{
              image_signature: 'abcdef0123456789abcdef0123456789', guest_rank_position: 6, guest_seen_count: 3,
              title: 'Rustic Fall &amp; Wreath', clean_domain: 'craftblog.example',
              image_url: 'https://i.pinimg.com/236x/11/22/33.jpg', destination_url: 'https://craftblog.example/wreath', serp_presence: 'guest_unresolved'
            }],
            dropped_out_pins: [
              { pin_id: '104', rank_position: null, last_known_rank: null, last_known_guest_rank: 9, is_displaced: true, displaced_origin: 'guest_only', title: 'Vault Guest Pin' }
            ],
            promoted_pins: [{ ad_identity_key: 'ad-1', is_active_latest: true }],
            promoted_count: 2
          });
        }
        if (u.startsWith('/api/keywords/promoted')) {
          const activeOnly = u.includes('active_only=true');
          const allAds = [
            {
              ad_identity_key: '900111222333', pin_id: '900111222333', last_auth_slot: 1, last_guest_slot: 2, best_slot: 1,
              ad_seen_count: 4, is_active_latest: true, advertiser_name: 'Autumn Decor Co', clean_domain: 'autumndecor.example',
              title: 'Sponsored Fall Wreath', destination_url: 'https://autumndecor.example/shop', image_url: 'https://i.pinimg.com/236x/aa/bb/cc.jpg', last_seen_at: '2026-12-06T00:00:00Z'
            },
            {
              ad_identity_key: 'sig:11112222333344445555666677778888', pin_id: null, last_auth_slot: null, last_guest_slot: 5, best_slot: 5,
              ad_seen_count: 2, is_active_latest: false, advertiser_name: 'Old Season Ads', clean_domain: 'oldseason.example',
              title: 'Archived Ad Creative', destination_url: 'https://oldseason.example/ad', image_url: 'https://i.pinimg.com/236x/dd/ee/ff.jpg', last_seen_at: '2026-11-20T00:00:00Z'
            }
          ];
          const rows = activeOnly ? allAds.filter((a) => a.is_active_latest) : allAds;
          return makeJsonResponse({ success: true, keyword_id: 9, total: rows.length, active_count: 1, promoted_pins: rows });
        }
        if (u.startsWith('/api/keywords/trends')) return makeJsonResponse({ success: true, data: {} });
        return makeJsonResponse({ success: true, folders: [] });
      }
    });

    const kw = rig.appInstance;
    await kw.selectKeyword({ id: 9, keyword: 'autumn wreath' }, false);

    // Never renders #null on guest_only or displaced rows
    const activePins = kw.selectedKeywordDetails.current_pins;
    assert.equal(kw.getPrimaryRankLabel(activePins[0]), 'Auth #1');
    assert.equal(kw.getPrimaryRankLabel(activePins[1]), 'Auth #4');
    assert.equal(kw.getPrimaryRankLabel(activePins[2]), 'Guest #2');
    assert.equal(kw.getPrimaryRankLabel(kw.displacedVaultPins[0]), 'Vault · Guest · Was Guest #9');

    // Rank sorting falls back cleanly to guest_rank_position (101:#1 -> 103:Guest#2 -> 102:#4 -> unresolved:Guest#6 -> 104:Vault)
    kw.serpScope = 'all';
    kw.pinSort = 'rank';
    assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id || p.image_signature), ['101', '103', '102', 'abcdef0123456789abcdef0123456789', '104']);

    // Velocity sorting keeps Day-1 null (pin 103) below hydrated 0/d (pin 102)
    kw.pinSort = 'velocity';
    assert.deepEqual(Array.from(kw.filteredPins.slice(0, 3), (p) => p.pin_id), ['101', '102', '103']);
    kw.serpScope = 'active';
    assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id || p.image_signature), ['101', '102', '103', 'abcdef0123456789abcdef0123456789']);

    // Unified Guest Gems scope merges unresolved_guest_pins directly into filteredPins
    kw.serpScope = 'guest_gems';
    kw.pinSort = 'rank';
    assert.equal(kw.guestGemPinsCount, 2);
    assert.equal(kw.filteredUnresolvedGuestPins, undefined);
    assert.deepEqual(Array.from(kw.filteredPins, (p) => p.pin_id || p.image_signature), ['103', 'abcdef0123456789abcdef0123456789']);
    // Select-all filters out falsy pin_id on unresolved guest rows (never pushes '')
    kw.toggleSelectAllPins();
    assert.deepEqual(Array.from(kw.selectedPinIds), ['103']);
    assert.equal(kw.isPinSelected(''), false);
    kw.toggleSelectAllPins();
    assert.deepEqual(Array.from(kw.selectedPinIds), []);
    kw.pinSearch = 'craftblog';
    assert.deepEqual(Array.from(kw.filteredPins, (p) => p.image_signature), ['abcdef0123456789abcdef0123456789']);
    kw.pinSearch = 'no-match-xyz';
    assert.equal(kw.filteredPins.length, 0);
    kw.pinSearch = '';

    // Promoted Ads tab fetches GET /api/keywords/promoted?keyword_id=9 with client-side [10,25,50] pagination
    assert.equal(kw.promotedTabCount, 2);
    await kw.openPromotedTab();
    assert.equal(kw.activeTab, 'promoted');
    assert.ok(calls.some((u) => u.startsWith('/api/keywords/promoted?keyword_id=9')));
    assert.equal(kw.effectivePromotedPageSize, 10);
    assert.equal(kw.paginatedPromotedPins.length, 2);
    assert.equal(kw.filteredPromotedPins.length, 2);
    kw.promotedSearch = 'autumndecor';
    assert.equal(kw.filteredPromotedPins.length, 1);
    assert.equal(kw.filteredPromotedPins[0].advertiser_name, 'Autumn Decor Co');
    kw.promotedSearch = '';

    kw.promotedActiveOnly = true;
    await kw.fetchPromotedPins(true);
    assert.ok(calls.some((u) => u.includes('/api/keywords/promoted?keyword_id=9') && u.includes('active_only=true')));
    assert.equal(kw.filteredPromotedPins.length, 1);
  });

  it('defaults SERP Columns picker to board:false & comments:false, persists in localStorage, powers hover full-image preview & 1-pill +N annotation popover', async () => {
    const rig = createKeywordsVmRig();
    const kw = rig.appInstance;

    // 5. Columns picker defaults & persistence
    assert.equal(kw.serpVisibleColumns.board, false);
    assert.equal(kw.serpVisibleColumns.comments, false);
    assert.equal(kw.serpVisibleColumns.dual_rank, true);
    assert.equal(kw.serpVisibleColumns.annotations, true);
    assert.equal(kw.serpVisibleColumns.domain, true);
    assert.equal(kw.serpVisibleColumns.velocity, true);
    assert.equal(kw.hiddenSerpColumnCount, 2);

    kw.toggleSerpColumn('board');
    assert.equal(kw.serpVisibleColumns.board, true);
    assert.equal(kw.hiddenSerpColumnCount, 1);
    const savedRaw = rig.storage.getItem('pae_serp_visible_cols_v6');
    assert.ok(savedRaw && JSON.parse(savedRaw).board === true);

    kw.resetSerpColumns();
    assert.equal(kw.serpVisibleColumns.board, false);
    assert.equal(kw.serpVisibleColumns.comments, false);
    assert.equal(rig.storage.getItem('pae_serp_visible_cols_v6'), null);

    // 6. Hover full-image preview (safeUrl enforced + 736x upgrade + viewport clamping)
    const fakeEvt = { currentTarget: { getBoundingClientRect: () => ({ left: 80, right: 120, top: 140, bottom: 196 }) } };
    kw.openHoverPreview('https://i.pinimg.com/236x/aa/bb/cc.jpg', 'Boho &amp; Lamp', 'Auth #1', fakeEvt);
    assert.equal(kw.hoverPreview.open, true);
    assert.equal(kw.hoverPreview.src, 'https://i.pinimg.com/736x/aa/bb/cc.jpg');
    assert.equal(kw.hoverPreview.title, 'Boho & Lamp');
    assert.equal(kw.hoverPreview.meta, 'Auth #1');
    kw.closeHoverPreview();
    assert.equal(kw.hoverPreview.open, false);

    kw.openHoverPreview('javascript:alert(1)', 'Malicious', 'Auth #1', fakeEvt);
    assert.equal(kw.hoverPreview.open, false, 'Hover preview must reject javascript: URLs');

    // 7. 1 #Annotation pill + interactive +N overflow popover
    kw.selectedKeywordDetails = {
      current_pins: [
        {
          pin_id: '555000111222',
          rank_position: 1,
          title: 'Multi-tag Pin',
          visual_annotations: ['Boho', 'Lamp', 'Rattan', 'Bedroom', 'Warm Glow']
        }
      ]
    };
    kw._recomputePinScopes();
    const cachedPin = kw.allCombinedPins[0];
    assert.deepEqual(Array.from(cachedPin._cachedVisualTagsSlice), ['Boho']);
    assert.equal(cachedPin._extraTagsCount, 4);

    kw.openAnnotationPopover(cachedPin, fakeEvt);
    assert.equal(kw.annotationPopover.open, true);
    assert.equal(kw.annotationPopover.pinId, '555000111222');
    assert.deepEqual(Array.from(kw.annotationPopover.tags), ['Lamp', 'Rattan', 'Bedroom', 'Warm Glow']);

    kw.filterByVisualTag('Rattan');
    kw.closeAnnotationPopover();
    assert.equal(kw.activeVisualTagFilter, 'rattan');
    assert.equal(kw.annotationPopover.open, false);

    // 8. Unresolved sig:* guest rows: drawer Prev/Next skips empty pin_id rows & annotation popovers avoid '' key collisions
    const pinFetches = [];
    const guestRig = createKeywordsVmRig({
      fetchImpl: async (url) => {
        pinFetches.push(String(url));
        return makeJsonResponse({ success: true, creative: { title: 'Resolved', url_global_saves: 10 }, trajectory: { daily_rows: [] } });
      }
    });
    const gkw = guestRig.appInstance;
    gkw.selectedKeyword = { id: 99, keyword: 'guest nav' };
    gkw.selectedKeywordDetails = {
      current_pins: [
        { pin_id: '555000000101', rank_position: 2, title: 'First Resolved' },
        { pin_id: '555000000102', rank_position: 5, title: 'Second Resolved' }
      ],
      unresolved_guest_pins: [
        { image_signature: 'sig_head_00', guest_rank_position: 1, title: 'Head Guest', visual_annotations: ['Lead', 'ExtraA'] },
        { image_signature: 'sig_mid_01', guest_rank_position: 3, title: 'Mid Guest 1', visual_annotations: ['Craft', 'Beads', 'Boho'] },
        { image_signature: 'sig_mid_02', guest_rank_position: 4, title: 'Mid Guest 2', visual_annotations: ['Decor', 'Rattan', 'Cozy'] },
        { image_signature: 'sig_tail_03', guest_rank_position: 6, title: 'Tail Guest' }
      ]
    };
    gkw._recomputePinScopes();
    gkw.serpScope = 'all';
    gkw.pinSort = 'rank';
    assert.deepEqual(Array.from(gkw.filteredPins, (p) => gkw.getPinRowKey(p)), ['sig:sig_head_00', '555000000101', 'sig:sig_mid_01', 'sig:sig_mid_02', '555000000102', 'sig:sig_tail_03']);

    await gkw.openPinInspector(gkw.filteredPins[1]);
    assert.deepEqual([gkw.activeInspectorPin.pin_id, gkw.hasPrevInspectorPin, gkw.hasNextInspectorPin], ['555000000101', false, true]);
    gkw.prevInspectorPin();
    assert.equal(gkw.activeInspectorPin.pin_id, '555000000101', 'prevInspectorPin must not stall or navigate onto leading unresolved guest row');
    gkw.nextInspectorPin();
    assert.deepEqual([gkw.activeInspectorPin.pin_id, gkw.hasPrevInspectorPin, gkw.hasNextInspectorPin], ['555000000102', true, false]);
    gkw.nextInspectorPin();
    assert.equal(gkw.activeInspectorPin.pin_id, '555000000102', 'nextInspectorPin must not navigate onto trailing unresolved guest row');
    gkw.prevInspectorPin();
    assert.equal(gkw.activeInspectorPin.pin_id, '555000000101', 'prevInspectorPin must skip intermediate unresolved guest rows back to first resolved pin');
    assert.equal(pinFetches.some((u) => /\/api\/pins\/(\?|$)/.test(u)), false, 'Must NEVER fetch /api/pins/ with empty pin_id');

    const guestRow1 = gkw.filteredPins[2];
    const guestRow2 = gkw.filteredPins[3];
    gkw.openAnnotationPopover(guestRow1, fakeEvt);
    assert.deepEqual([gkw.annotationPopover.open, gkw.annotationPopover.pinId, Array.from(gkw.annotationPopover.tags)], [true, 'sig:sig_mid_01', ['Beads', 'Boho']]);
    gkw.openAnnotationPopover(guestRow2, fakeEvt);
    assert.deepEqual([gkw.annotationPopover.open, gkw.annotationPopover.pinId, Array.from(gkw.annotationPopover.tags)], [true, 'sig:sig_mid_02', ['Rattan', 'Cozy']]);
    gkw.openAnnotationPopover(guestRow2, fakeEvt);
    assert.equal(gkw.annotationPopover.open, false, 'Clicking same unresolved guest row toggles annotation popover closed');
  });

  it('retires avg_daily_velocity, preserves Day-1 —, and persists pa_theme', async () => {
    const rig = createKeywordsVmRig();
    const kw = rig.appInstance;

    // Retired avg_daily_velocity, Search Volume replacement, Day-1 — velocity & pa_theme persistence
    assert.equal(kw.averageFleetVelocity, undefined);
    assert.equal(kw.getKeywordVelocity, undefined);

    kw.keywords = [{ id: 1, search_volume: null }, { id: 2, search_volume: null }];
    assert.equal(kw.campaignSearchVolumeTotal, null);
    assert.equal(kw.knownVolumeKeywordsCount, 0);
    assert.equal(kw.formatKeywordSearchVolume({ search_volume: null }), '\u2014');

    kw.keywords = [{ id: 1, search_volume: 1500 }, { id: 2, search_volume: 0 }, { id: 3, search_volume: null }];
    assert.equal(kw.campaignSearchVolumeTotal, 1500);
    assert.equal(kw.knownVolumeKeywordsCount, 1);
    assert.equal(kw.formatKeywordSearchVolume({ search_volume: 0 }), '\u2014');
    assert.equal(kw.formatKeywordSearchVolume({ search_volume: 1500 }), '1,500');

    assert.equal(kw.formatVelocitySafe(null), '\u2014');
    assert.equal(kw.formatVelocitySafe(undefined), '\u2014');
    assert.equal(kw.formatVelocitySafe(''), '\u2014');
    assert.equal(kw.formatVelocitySafe(0), '0/d');
    assert.equal(kw.formatVelocitySafe(18), '+18/d');

    assert.equal(kw.applyTheme, undefined);
    rig.win.PAE.toggleTheme(true);
    assert.equal(rig.storage.getItem('pa_theme'), 'dark');
    assert.equal(rig.storage.getItem('theme'), null);
    rig.win.PAE.toggleTheme(false);
    assert.equal(rig.storage.getItem('pa_theme'), 'light');
  });

  it('verifies V6 SSR shrinkage (< 250 KiB), 3-tab Order A consolidation, Auth ratio with guest_only, Clean-Slate Popular Pins, integrated Newborn scope, and Benchmarks/Dominance', async () => {
    runKeywordsV6ShrinkageAndOverlayAssertions();
    await runKeywordsV6RatioAndPopularPinsTests(createKeywordsVmRig);
    await runKeywordsV6NewbornTabTests(createKeywordsVmRig);
    runKeywordsV6IntelBentoTests(createKeywordsVmRig);
  });
});
