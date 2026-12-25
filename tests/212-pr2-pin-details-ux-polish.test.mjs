/**
 * tests/212-pr2-pin-details-ux-polish.test.mjs
 *
 * PR-2 Zero-DDL UI/UX Polish for `/pin/:id` Offline Behavioral & Static Verification Suite
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getPinDetailsLeftRailHtml } from '../src/ui/pin-details/view-left-rail.mjs';
import { getPinDetailsOverviewHtml } from '../src/ui/pin-details/view-overview.mjs';
import { getPinDetailsIntelligenceHtml } from '../src/ui/pin-details/view-intelligence.mjs';
import { getPinDetailsLedgerAndRankingsHtml } from '../src/ui/pin-details/view-ledger-rankings.mjs';
import { getPinDetailsRankingsHtml } from '../src/ui/pin-details/view-rankings.mjs';
import { getPinDetailsRelatedPinsHtml } from '../src/ui/pin-details/view-related-pins.mjs';
import { getPinDetailsClientRankingsMembers } from '../src/ui/pin-details/client-rankings.mjs';
import { assertPhase4BV5HtmlHygiene, assertRigAlpineBindings } from './helpers/ui-shell-alpine-audit.mjs';
import { makePinDossierRig } from './helpers/phase4-pin-dossier-ui-tests.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

describe('212.1 — Bare Byte Ceiling (<= 172,000 B), Modular Splits, Semantic CSS & Zero Banned Copy', () => {
  it('enforces bare HTML <= 172,000 B, composed splits, semantic CSS classes, zero banned copy & valid Alpine bindings', () => {
    for (const [lbl, pid] of [['12-digit', '900000001234'], ['18-digit', '123456789012345678'], ['30-digit', '123456789012345678901234567890']]) {
      const pHtml = getPinDetailPageHtml(pid);
      const pBytes = Buffer.byteLength(pHtml, 'utf8');
      assert.ok(pBytes <= 172000, `Bare Pin Dossier HTML (${lbl}: ${pBytes} B) must stay strictly <= 172,000 B`);
      assert.ok(pBytes + 3584 < 175 * 1024, `Hydrated Pin Dossier HTML (${lbl}: ${pBytes + 3584} B) must stay < 175 KiB`);
    }
    const html = getPinDetailPageHtml('900000001234');

    assertPhase4BV5HtmlHygiene([['pr2-pin-details', html]]);
    assertRigAlpineBindings(makePinDossierRig('900000001234'), html, 'pr2-pin-details');

    for (const cls of ['.pd-neg{', '.pd-neg-pill{', '.pd-pos-pill{', '.pd-hold{']) {
      assert.ok(html.includes(cls), `Missing semantic CSS class ${cls}`);
    }
    for (const banned of ['Monthly Reach', 'Profile Views', 'Visual Lens', 'Ungrouped', 'UNASSIGNED', 'tracked_only_pins_count', '_isSh', 'SSOT']) {
      assert.equal(html.includes(banned), false, `Forbidden legacy UI copy "${banned}" leaked into /pin/:id HTML`);
    }

    const rankingsHtml = getPinDetailsRankingsHtml();
    const combinedHtml = getPinDetailsLedgerAndRankingsHtml();
    assert.ok(rankingsHtml.includes('id="pin-panel-rankings"'));
    assert.ok(combinedHtml.includes(rankingsHtml), 'view-ledger-rankings.mjs must compose getPinDetailsRankingsHtml()');
    assert.ok(getPinDetailsClientRankingsMembers().includes('jumpToSerpRankingsTab('));
  });
});

describe('212.2 — Collapsible Winning Tag Pairs & Triplets + Decision 1-A Category Filter Wiring', () => {
  it('defaults collapsed, resets on pin switch, wires Any-Tag Match across slugs & tags, and guards empty branch sets', () => {
    const overviewHtml = getPinDetailsOverviewHtml();
    assert.ok(overviewHtml.includes('data-testid="pin-winning-tag-combos"'));
    assert.ok(overviewHtml.indexOf('data-testid="pin-winning-tag-combos"') < overviewHtml.indexOf('id="annotations-intel-panel"'));
    assert.ok(overviewHtml.includes('pinTaxResetFilter()') && overviewHtml.includes('formatWinningCombosSummary()'));

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    assert.equal(app.winningCombosOpen, false, 'Winning tag combos must be collapsed by default');

    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: {
        title: 'Rustic Kitchen',
        visual_annotations: ['Oak Cabinet', 'Brass Pull', 'Linen Rug', 'Wool Throw']
      },
      seo: {
        pin_category_rows: [
          { term: 'Oak Cabinet', taxonomy_status: 'mapped', search_volume: 5000, breadcrumbs: ['Home', 'Kitchen'] },
          { term: 'Brass Pull', taxonomy_status: 'mapped', search_volume: 3000, breadcrumbs: ['Home', 'Kitchen'] },
          { term: 'Linen Rug', taxonomy_status: 'mapped', search_volume: 4000, breadcrumbs: ['Home', 'Living'] },
          { term: 'Wool Throw', taxonomy_status: 'mapped', search_volume: 2000, breadcrumbs: ['Home', 'Living'] }
        ],
        winning_tag_pairs: [
          { tags: ['Oak Cabinet', 'Brass Pull'], slugs: ['oak-cabinet', 'brass-pull'], support: 14 },
          { tags: ['Oak Cabinet', 'Linen Rug'], slugs: ['oak-cabinet', 'linen-rug'], support: 8 },
          { tags: ['Linen Rug', 'Wool Throw'], slugs: [], support: 5 }
        ],
        winning_tag_triplets: [
          { tags: ['Oak Cabinet', 'Brass Pull', 'Copper Sink'], slugs: ['oak-cabinet', 'brass-pull', 'copper-sink'], support: 4 },
          { tags: ['Velvet Sofa', 'Marble Lamp', 'Teak Table'], slugs: ['velvet-sofa', 'marble-lamp', 'teak-table'], support: 3 }
        ]
      }
    });

    assert.equal(app.filteredWinningTagPairs().length, 3);
    assert.equal(app.filteredWinningTagTriplets().length, 2);
    assert.equal(app.isWinningCombosFiltered(), false);
    assert.equal(app.formatWinningCombosSummary(), '3 pairs · 2 triplets');

    // Drill into Home > Kitchen (Any-Tag Match matches Oak Cabinet + Brass Pull, Oak Cabinet + Linen Rug, and triplet with Oak Cabinet)
    app.pinTaxJumpToBreadcrumb('Home > Kitchen');
    assert.equal(app.filteredWinningTagPairs().length, 2);
    assert.equal(app.filteredWinningTagTriplets().length, 1);
    assert.equal(app.isWinningCombosFiltered(), true);
    assert.equal(app.formatWinningCombosSummary(), '3 / 5 · 2 pairs · 1 triplet');

    // Drill into Home > Living (matches pair with empty slugs[] via tags[] lowercased & slugified)
    app.pinTaxJumpToBreadcrumb('Home > Living');
    assert.equal(app.filteredWinningTagPairs().length, 2);
    assert.equal(app.filteredWinningTagTriplets().length, 0);

    // Branch with empty activeTermKeys/activeTermSlugs must NOT falsely hide combos
    app.pinTaxJumpToBreadcrumb('Nonexistent > EmptyBranch');
    assert.equal(app.filteredWinningTagPairs().length, 3);
    assert.equal(app.filteredWinningTagTriplets().length, 2);

    // 0-match case + unnormalized slugs[] normalization fallback (_pinTaxSlug)
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: { visual_annotations: ['Orphan Tag', "Women's Fashion"] },
      seo: {
        pin_category_rows: [
          { term: 'Orphan Tag', taxonomy_status: 'mapped', search_volume: 100, breadcrumbs: ['Garden', 'Patio'] },
          { term: "Women's Fashion", taxonomy_status: 'mapped', search_volume: 900, breadcrumbs: ['Style', 'Apparel'] }
        ],
        winning_tag_pairs: [
          { tags: ['Oak Cabinet', 'Brass Pull'], slugs: ['oak-cabinet', 'brass-pull'], support: 6 },
          { tags: [], slugs: [" Women's Fashion ", 'other-tag'], support: 4 }
        ],
        winning_tag_triplets: []
      }
    });
    app.pinTaxJumpToBreadcrumb('Garden > Patio');
    assert.equal(app.filteredWinningTagPairs().length, 0);
    assert.equal(app.isWinningCombosFiltered(), true);
    assert.equal(app.formatWinningCombosSummary(), '0 / 2');
    app.pinTaxJumpToBreadcrumb('Style > Apparel');
    assert.equal(app.filteredWinningTagPairs().length, 1, 'Unnormalized slugs[] must match via _pinTaxSlug() fallback');
    app.pinTaxResetFilter();
    assert.equal(app.filteredWinningTagPairs().length, 2);

    // Resets winningCombosOpen on pin switch
    app.winningCombosOpen = true;
    app._applyDossierData({ success: true, pin_id: '900000009999', creative: {}, seo: {} });
    assert.equal(app.winningCombosOpen, false);
  });
});

describe('212.3 — Bounded Scrollable Left Sidebar Keywords, Grace .pd-hold & Jump to Tab 3', () => {
  it('bounds expanded keywords, styles grace keywords with .pd-hold, avoids truncate in provenance, and jumps smoothly', () => {
    const leftHtml = getPinDetailsLeftRailHtml();
    const provBlock = leftHtml.slice(leftHtml.indexOf('data-testid="pin-campaign-provenance"'));
    assert.equal(provBlock.includes('truncate'), false, 'pin-campaign-provenance must never include truncate');
    assert.ok(provBlock.includes('max-h-56 overflow-y-auto overscroll-contain pr-1'));
    assert.ok(provBlock.includes("isKeywordInGrace(kw) ? 'pd-hold' : 'pd-btn-m'"));
    assert.ok(provBlock.includes('jumpToSerpRankingsTab()') && provBlock.includes('Open full SERP table'));

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    let scrolledOpts = null;
    const tabBtn = rig.doc.createElement('button');
    tabBtn.id = 'pin-tab-rankings';
    tabBtn.scrollIntoView = (opts) => { scrolledOpts = opts; };
    rig.doc.body.appendChild(tabBtn);
    app.$nextTick = (fn) => fn();

    app.activeTab = 'intelligence';
    app.jumpToSerpRankingsTab();
    assert.equal(app.activeTab, 'rankings');
    assert.deepEqual(plain(scrolledOpts), { behavior: 'smooth', block: 'start' });
  });
});

describe('212.4 — Consistent Red Negative Styling Across All Views & Refinement 1 Symmetric Rank Copy', () => {
  it('styles negative metrics red everywhere and renders Displaced / Re-entered instead of -0 / +0 spots', () => {
    const intelHtml = getPinDetailsIntelligenceHtml();
    const overviewHtml = getPinDetailsOverviewHtml();
    const ledgerHtml = getPinDetailsLedgerAndRankingsHtml();
    const relatedHtml = getPinDetailsRelatedPinsHtml();

    assert.ok(intelHtml.includes('getSignedTextClass(dossier?.creator_summary?.delta_reach_24h'));
    assert.ok(intelHtml.includes('getSignedTextClass(dossier?.creator_summary?.delta_views_24h'));
    assert.ok(intelHtml.includes('getSignedTextClass(dossier?.creator_summary?.delta_followers_24h'));
    assert.ok(intelHtml.includes('getSignedTextClass(dossier?.creator_summary?.delta_pins_24h'));
    assert.ok(intelHtml.includes('getSignedTextClass(dossier.creator_summary.pin_saves_velocity_24h'));
    assert.ok(overviewHtml.includes('isNegative24hGain()') && overviewHtml.includes('getLive24hVelocitySign() < 0') && overviewHtml.includes('pd-neg-pill'));
    assert.ok(ledgerHtml.includes('getDayDeltaClass(day)') && ledgerHtml.includes('getRowVelocityClass(day)') && ledgerHtml.includes('getRowRepinVelocityClass(day)'));
    assert.ok(ledgerHtml.includes('pd-neg-pill') && ledgerHtml.includes('formatRankMoveDown(') && ledgerHtml.includes('formatRankMoveUp('));
    assert.ok(relatedHtml.includes('getSignedTextClass(getRelatedSummary().top_velocity') && relatedHtml.includes('getSignedPillClass(getRelatedNodeVelocity(node))'));

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: { save_count: 100, daily_save_velocity: -12 },
      trajectory: {
        is_day1_baseline: false,
        daily_rows: [
          {
            snapshot_date: '2026-12-10', save_count: 100, daily_save_velocity: -12, daily_repin_velocity: -4,
            ranking_keywords: [
              { keyword_id: 1, keyword: 'drop kw', rank_position: 9, is_displaced: false },
              { keyword_id: 2, keyword: 'vaulted kw', rank_position: null, last_known_rank: 5, is_displaced: true },
              { keyword_id: 3, keyword: 'reentered kw', rank_position: 4, is_displaced: false },
              { keyword_id: 4, keyword: 'climbed kw', rank_position: 2, is_displaced: false }
            ]
          },
          {
            snapshot_date: '2026-12-09', save_count: 112, daily_save_velocity: 5, daily_repin_velocity: 2,
            ranking_keywords: [
              { keyword_id: 1, keyword: 'drop kw', rank_position: 5, is_displaced: false },
              { keyword_id: 2, keyword: 'vaulted kw', rank_position: 5, is_displaced: false },
              { keyword_id: 3, keyword: 'reentered kw', rank_position: null, last_known_rank: 8, is_displaced: true },
              { keyword_id: 4, keyword: 'climbed kw', rank_position: 6, is_displaced: false }
            ]
          }
        ]
      }
    });

    assert.equal(app.isNegative24hGain(), true);
    assert.equal(app.getLive24hVelocityNum(), -12);
    assert.equal(app.getLive24hVelocitySign(), -1);
    assert.deepEqual([app.getSignedTextClass(-5, 'pd-m'), app.getSignedPillClass(-5, 'pd-m')], ['pd-neg', 'pd-neg-pill']);
    // Sub-0.05 fractional velocities & booleans must never format as -0.0/+0.0 or colored 0/d pills
    for (const tiny of [-0.04, 0.04]) {
      const tinyDay = { is_baseline: false, daily_save_velocity: tiny, daily_repin_velocity: tiny };
      assert.deepEqual([app.formatRowVelocity(tinyDay), app.getRowVelocityClass(tinyDay), app.isNegativeRowVelocity(tinyDay), app.isPositiveRowVelocity(tinyDay)], ['0/d', 'pd-m', false, false]);
      assert.deepEqual([app.formatLive24hVelocity(tiny), app.getSignedPillClass(tiny, 'pd-m'), app.getSignedTextClass(tiny, 'pd-i')], ['0/d', 'pd-m', 'pd-i']);
    }
    assert.deepEqual([app.formatLive24hVelocity(true), app.getSignedPillClass(true, 'pd-m'), app.getSignedPillClass(false, 'pd-m'), app.getSignedTextClass(-0.05, 'pd-i'), app.getSignedPillClass(0.05, 'pd-m')], ['—', 'pd-m', 'pd-m', 'pd-neg', 'pd-pos-pill']);
    assert.deepEqual([app.isNegativeMetric(-0.3, 0), app.isNegativeMetric(-1, 0)], [false, true]);

    const day0 = app.dossier.trajectory.daily_rows[0];
    const k0 = app.getDayRowKey(day0);
    assert.deepEqual([app.isNegativeDayDelta(day0), app.isNegativeRowVelocity(day0), app.isNegativeRowRepinVelocity(day0)], [true, true, true]);
    assert.ok(app.getDayDeltaClass(day0).includes('pd-neg-pill') && app.getRowVelocityClass(day0).includes('pd-neg-pill') && app.getRowRepinVelocityClass(day0).includes('pd-neg-pill'));
    // Refinement 1: keywordRankMovement contract preserved + honest Displaced/Re-entered copy
    assert.deepEqual(plain(app.keywordRankMovement(k0, day0.ranking_keywords[1])), { delta: 0, status: 'down' });
    assert.deepEqual(plain(app.keywordRankMovement(k0, day0.ranking_keywords[2])), { delta: 0, status: 'up' });
    assert.deepEqual([app.formatRankMoveDown(k0, day0.ranking_keywords[0]), app.formatRankMoveDown(k0, day0.ranking_keywords[1]), app.formatRankMoveUp(k0, day0.ranking_keywords[2]), app.formatRankMoveUp(k0, day0.ranking_keywords[3])], ['-4 spots', 'Displaced', 'Re-entered', '+4 spots']);
    app.dossier.trajectory.daily_rows = [{ ...day0, window_24h_velocity: -0.04 }, app.dossier.trajectory.daily_rows[1]];
    assert.equal(app.getLive24hVelocitySign(), 0);
  });
});

describe('212.5 — Honest Day-1 null Velocity Chart (No null->0 Coercion, Gaps, Zero Line & Edge Cases)', () => {
  it('handles 0 measured, 1 measured (y=90), unmeasured gap breaks, baseline tooltips & negative 0/d reference line', () => {
    const overviewHtml = getPinDetailsOverviewHtml();
    assert.ok(overviewHtml.includes('No measured velocity points yet'));
    assert.ok(overviewHtml.includes('getChartZeroLineY()'));
    assert.ok(overviewHtml.includes('formatChartPointVelocityTooltip(hoveredChartPoint)'));
    assert.ok(overviewHtml.includes('isChartPointNegativeVelocity(hoveredChartPoint)'));

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    app.chartMetric = 'velocity';
    app.chartTimeframe = 'all';

    // 1. 0 measured points (null, '', is_baseline) + boolean guard -> empty state, never coerced to 0
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      trajectory: { daily_rows: [
        { snapshot_date: '2026-12-03', save_count: 100, daily_save_velocity: '', is_baseline: false },
        { snapshot_date: '2026-12-02', save_count: 100, daily_save_velocity: null, is_baseline: false },
        { snapshot_date: '2026-12-01', save_count: 100, daily_save_velocity: 999, is_baseline: true }
      ] }
    });
    assert.deepEqual([app._parseChartVelocity({ is_baseline: false, daily_save_velocity: true }), app._parseChartVelocity({ is_baseline: false, daily_save_velocity: false }), app.buildSvgLinePath(), app.getChartZeroLineY()], [null, null, '', null]);
    assert.deepEqual(plain(app.computeChartPoints()), []);

    // 2. 1 measured point (Day 1 baseline + Day 2 +16/d) -> valid single-point render at y = 90, 0 NaN, 0 fake line
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      trajectory: { daily_rows: [
        { snapshot_date: '2026-12-02', save_count: 116, daily_save_velocity: 16, is_baseline: false },
        { snapshot_date: '2026-12-01', save_count: 100, daily_save_velocity: null, is_baseline: true }
      ] }
    });
    const pts1 = app.computeChartPoints();
    assert.equal(pts1.length, 2);
    assert.deepEqual([pts1[0].isUnmeasured, pts1[0].value, pts1[1].isUnmeasured, pts1[1].value, pts1[1].y], [true, null, false, 16, 90]);
    assert.ok(pts1.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)) && app.buildSvgLinePath() === '' && app.buildSvgAreaPath() === '');
    assert.equal(app.formatChartPointVelocityTooltip(pts1[0]), 'Baseline — velocity unmeasured');
    assert.ok(app.getChartMarkerStyle(pts1[0]).includes('dashed'));

    // 3. Unmeasured mid-series gap breaks SVG line and area cleanly across two runs
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      trajectory: {
        daily_rows: [
          { snapshot_date: '2026-12-05', save_count: 185, daily_save_velocity: 30, is_baseline: false },
          { snapshot_date: '2026-12-04', save_count: 155, daily_save_velocity: 15, is_baseline: false },
          { snapshot_date: '2026-12-03', save_count: 140, daily_save_velocity: null, is_baseline: false },
          { snapshot_date: '2026-12-02', save_count: 130, daily_save_velocity: 20, is_baseline: false },
          { snapshot_date: '2026-12-01', save_count: 110, daily_save_velocity: 10, is_baseline: false }
        ]
      }
    });
    const ptsGap = app.computeChartPoints();
    assert.equal(ptsGap[2].isUnmeasured, true);
    assert.equal(app.formatChartPointVelocityTooltip(ptsGap[2]), 'Velocity unmeasured');
    assert.equal((app.buildSvgLinePath().match(/\bM /g) || []).length, 2, 'Line path must split into 2 segments across unmeasured gap');
    assert.equal((app.buildSvgAreaPath().match(/\bZ\b/g) || []).length, 2, 'Area path must split into 2 closed regions across gap');

    // 4. Negative velocity includes 0 in Y-axis scaling, renders 0/d line, anchors area to zeroY, and styles tooltip .pd-neg
    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      trajectory: {
        daily_rows: [
          { snapshot_date: '2026-12-03', save_count: 110, daily_save_velocity: -10, is_baseline: false },
          { snapshot_date: '2026-12-02', save_count: 120, daily_save_velocity: 20, is_baseline: false },
          { snapshot_date: '2026-12-01', save_count: 100, daily_save_velocity: null, is_baseline: true }
        ]
      }
    });
    const ptsNeg = app.computeChartPoints();
    const zeroY = app.getChartZeroLineY();
    assert.equal(zeroY, 110);
    assert.ok(zeroY >= 30 && zeroY <= 150);
    assert.equal(ptsNeg[1].y, 30);
    assert.equal(ptsNeg[2].y, 150);
    assert.ok(app.buildSvgAreaPath().includes('110.0'), 'Area fill must anchor to clamped zeroY');
    assert.equal(app.isChartPointNegativeVelocity(ptsNeg[2]), true);
    assert.equal(app.isChartPointNegativeVelocity(ptsNeg[0]), false);
  });
});

describe('212.6 — Tab 3 SERP & Trend Rankings Ergonomics, Mutually Exclusive Footprint & Collapsible Daily History', () => {
  it('computes zero-double-count footprint, elevates Popular Pins, filters/paginates keywords & daily history cleanly', () => {
    const rankHtml = getPinDetailsRankingsHtml();
    assert.ok(rankHtml.indexOf('data-testid="popular-pins-trend-card"') < rankHtml.indexOf('data-testid="serp-presence-filter-chips"'));
    assert.ok(rankHtml.includes('data-testid="popular-pins-keywords-summary"') && rankHtml.includes('buildKeywordHref(pk.keyword)'));
    assert.ok(rankHtml.includes('data-testid="popular-pins-empty-notice"'));
    assert.ok(rankHtml.includes('data-testid="daily-serp-history-card"'));
    assert.ok(rankHtml.includes('x-for="ch in serpPresenceChips"'));

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    assert.equal(app.dailySerpHistoryOpen, false, 'Daily Dual-SERP Rank History must be collapsed by default');
    assert.equal(app.serpKeywordsPageSize, 25);

    // 30 keywords: 16 active, 4 grace (holding), 10 displaced (vault) -> backend active_count=20 includes grace!
    const rankingKeywords = [
      ...Array.from({ length: 16 }, (_, i) => ({ keyword_id: i + 1, keyword: `active term ${i + 1}`, rank_position: i + 1, is_displaced: false })),
      ...Array.from({ length: 4 }, (_, i) => ({ keyword_id: 100 + i, keyword: `grace term ${i + 1}`, serp_presence: 'grace', is_displaced: false, rank_position: null, guest_rank_position: null, last_known_rank: i + 2 })),
      ...Array.from({ length: 10 }, (_, i) => ({ keyword_id: 200 + i, keyword: `vault term ${i + 1}`, is_displaced: true, rank_position: null, guest_rank_position: null, last_known_rank: null, best_auth_rank: i + 3 }))
    ];
    const dailyHistory = [
      ...Array.from({ length: 28 }, (_, i) => ({ recorded_date: '2026-12-24', keyword_id: i + 1, keyword: `kw ${i + 1}`, auth_rank: i + 1, guest_rank: null })),
      ...Array.from({ length: 5 }, (_, i) => ({ recorded_date: '2026-12-22', keyword_id: 50 + i, keyword: `old ${i + 1}`, auth_rank: i + 2, guest_rank: 4 }))
    ];

    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      dual_serp: {
        active_count: 20, // intentionally includes 4 grace rows per dossier-builder.mjs:213
        displaced_count: 10,
        ranking_keywords: rankingKeywords,
        daily_serp_history: dailyHistory
      }
    });

    // Mutually exclusive footprint counts (no double-counting!)
    assert.deepEqual(plain(app.getSerpPresenceCounts()), { all: 30, active: 16, holding: 4, displaced: 10 });
    assert.equal(app.getSerpFootprintSummary(), 'Active: 16 · Holding: 4 · Displaced: 10');
    assert.deepEqual(
      ['all', 'active', 'holding', 'vault'].map((k) => app.getSerpPresenceChipCount(k)),
      [30, 16, 4, 10]
    );

    // displaced_origin fallback on best_auth_rank when last_known_* is null + rankless guard + [P1] unresolved guest grace parity
    assert.equal(app.formatSerpPresenceLabel(rankingKeywords[20]), 'Vault · Auth');
    assert.equal(app.isKeywordInGrace({ keyword: 'rankless', is_displaced: false, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null }), false);
    for (const unres of [
      { keyword_id: 301, keyword: 'boho kitchen', is_displaced: false, serp_presence: 'guest_unresolved', is_unresolved_guest: true, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null },
      { keyword_id: 302, keyword: 'boho pantry', is_displaced: false, is_unresolved_guest: true, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null }
    ]) {
      assert.deepEqual([rig.win.PAE.isPinInGrace(unres), app.isKeywordInGrace(unres), app.isKeywordDisplacedOrUnranked(unres)], [true, true, false]);
      assert.deepEqual([app.formatSerpPresenceLabel(unres), app.formatKeywordRankBadge(unres), app.formatAuthRankCell(unres), app.formatGuestRankCell(unres), app.getKeywordTierLabel(unres)], ['Holding', 'Holding', '—', 'Holding', 'Holding']);
      assert.ok(app.getSerpPresenceClass(unres).includes('pd-hold') && app.getKeywordTierClass(unres).includes('pd-hold'));
    }
    const malformedActiveGrace = { keyword_id: 303, keyword: 'active wins', serp_presence: 'grace', is_displaced: false, rank_position: 5, guest_rank_position: null };
    assert.deepEqual([rig.win.PAE.isPinInGrace(malformedActiveGrace), app.isKeywordInGrace(malformedActiveGrace), app.formatAuthRankCell(malformedActiveGrace), app.getKeywordTierLabel(malformedActiveGrace), app.formatSerpPresenceLabel(malformedActiveGrace), app.getKeywordTierClass(malformedActiveGrace).includes('pd-hold')], [false, false, '#5', 'Top 10', 'Auth', false]);

    // Pagination defaults to 25/page, clamps out-of-range page, switches to 50/All, resets on filter/search
    assert.equal(app.getSerpKeywordsTotalPages(), 2);
    assert.equal(app.getPaginatedKeywordsPortfolio().length, 25);
    app.nextSerpKeywordsPage();
    assert.equal(app.serpKeywordsPage, 2);
    assert.equal(app.getPaginatedKeywordsPortfolio().length, 5);
    app.serpKeywordsPage = 99;
    assert.equal(app.getSerpKeywordsSafePage(), 2);
    app.setSerpPresenceFilter('holding');
    assert.equal(app.serpKeywordsPage, 1);
    assert.equal(app.getPaginatedKeywordsPortfolio().length, 4);
    app.setSerpPresenceFilter('all');
    app.serpKeywordsPage = 2;
    app.searchKeywordInput = 'active term 1';
    app.onSerpSearchInput();
    assert.equal(app.serpKeywordsPage, 1);
    app.searchKeywordInput = '';
    app.serpKeywordsPageSize = 'all';
    assert.equal(app.getPaginatedKeywordsPortfolio().length, 30);

    // Daily Dual-SERP Rank History summary, descending dates, date filter & 25/page pagination
    assert.equal(app.formatDailySerpSummary(), '33 entries · 2 dates · Latest 2026-12-24');
    assert.deepEqual(plain(app.getDailySerpDateOptions()), [{ date: '2026-12-24', count: 28 }, { date: '2026-12-22', count: 5 }]);
    assert.equal(app.getDailySerpTotalPages(), 2);
    assert.equal(app.getPaginatedDailySerpHistory().length, 25);
    app.nextDailySerpPage();
    assert.equal(app.dailySerpHistoryPage, 2);
    assert.equal(app.getPaginatedDailySerpHistory().length, 8);
    app.dailySerpDateFilter = '2026-12-22';
    app.onDailySerpDateFilterChange();
    assert.equal(app.dailySerpHistoryPage, 1);
    assert.equal(app.getPaginatedDailySerpHistory().length, 5);

    // Pin switch resets dailySerpHistoryOpen, date filter, presence filter & pagination; unresolved guest counts in holding; 0-grace omits Holding
    app.dailySerpHistoryOpen = true;
    const unresSnap = { keyword_id: 7, keyword: 'boho kitchen', is_displaced: false, serp_presence: 'guest_unresolved', is_unresolved_guest: true, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null };
    app._applyDossierData({
      success: true, pin_id: '900000005555',
      dual_serp: { active_count: 3, displaced_count: 1, ranking_keywords: [
        { keyword_id: 1, keyword: 'a', rank_position: 1, is_displaced: false },
        { keyword_id: 2, keyword: 'b', rank_position: 3, is_displaced: false },
        unresSnap,
        { keyword_id: 3, keyword: 'c', rank_position: null, last_known_rank: 7, is_displaced: true }
      ] },
      trajectory: { daily_rows: [
        { snapshot_date: '2026-12-24', save_count: 110, ranking_keywords: [unresSnap] },
        { snapshot_date: '2026-12-23', save_count: 100, ranking_keywords: [{ keyword_id: 7, keyword: 'boho kitchen', is_displaced: false, rank_position: null, guest_rank_position: 5 }] }
      ] }
    });
    assert.deepEqual(plain(app.getSerpPresenceCounts()), { all: 4, active: 2, holding: 1, displaced: 1 });
    assert.deepEqual(plain(app.keywordRankMovement(app.getDayRowKey(app.dossier.trajectory.daily_rows[0]), app.dossier.trajectory.daily_rows[0].ranking_keywords[0])), { delta: 0, status: 'steady' });
    assert.deepEqual([app.dailySerpHistoryOpen, app.dailySerpDateFilter, app.serpPresenceFilter, app.serpKeywordsPage], [false, 'ALL', 'all', 1]);
    app._applyDossierData({ success: true, pin_id: '900000005556', dual_serp: { active_count: 2, displaced_count: 1, ranking_keywords: [{ keyword_id: 1, keyword: 'a', rank_position: 1, is_displaced: false }, { keyword_id: 2, keyword: 'b', rank_position: 3, is_displaced: false }, { keyword_id: 3, keyword: 'c', rank_position: null, last_known_rank: 7, is_displaced: true }] } });
    assert.equal(app.getSerpFootprintSummary(), 'Active: 2 · Displaced: 1');
  });
});

describe('212.7 — Above-the-Fold Polish: Smart Alt-Text Collapse, Duplicate Share Pill Removal & Domain Card', () => {
  it('smart-collapses verbatim matching alt-text, keeps distinct alt-text open, removes duplicate Share pill & keeps single Enrich', () => {
    const overviewHtml = getPinDetailsOverviewHtml();
    const intelHtml = getPinDetailsIntelligenceHtml();

    assert.ok(overviewHtml.includes('data-testid="pin-alt-text-panel"'));
    assert.ok(overviewHtml.includes('Matches description') && overviewHtml.includes('Custom alt-text'));
    assert.equal(intelHtml.includes('Share of Article Saves'), true, 'Authoritative Pin Share of Article Saves well must remain');
    assert.equal((intelHtml.match(/Share of Article Saves/g) || []).length, 1, 'Duplicate header Share of Article Saves pill must be removed');
    assert.equal((intelHtml.match(/enrichPinDomain\(/g) || []).length, 1);

    const rig = makePinDossierRig('900000001234');
    const app = rig.appInstance;
    assert.equal(app.altTextPreviewOpen, false);

    app._applyDossierData({
      success: true,
      pin_id: '900000001234',
      creative: { description: 'Cozy &amp; Warm   Kitchen Decor ', alt_text: '  cozy & warm kitchen decor' }
    });
    assert.equal(app.isAltTextMatchingDescription(), true);

    app.altTextPreviewOpen = true;
    app._applyDossierData({
      success: true,
      pin_id: '900000007777',
      creative: { description: 'Cozy kitchen guide', alt_text: 'Close-up photo of walnut cabinets with brass hardware' }
    });
    assert.equal(app.altTextPreviewOpen, false, 'altTextPreviewOpen must reset on pin switch');
    assert.equal(app.isAltTextMatchingDescription(), false);
  });
});
