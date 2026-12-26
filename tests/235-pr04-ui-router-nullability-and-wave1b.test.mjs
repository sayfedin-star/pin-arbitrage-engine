/**
 * tests/235-pr04-ui-router-nullability-and-wave1b.test.mjs
 *
 * PR-04 UI, Router, Nullability & Wave 1B Comprehensive Behavioral Suite
 * (`<= 450 NL`, zero `node:fs` reads):
 * 1. V-09: `/index.html`, `/home`, static `.html` (Fastify `app.inject()` + real `dashboard.js` VM + 70-slug parity)
 * 2. V-10 & V-11 + Wave 1B: Pin Dossier saves chart null-gap SVG splitting, `formatViralityRatio`, `isHydrationJump`
 * 3. V-14 & P2 #5: Shell SSOT formatters, Domain Dossier UI sibling strings, Leaderboard Row, Creator Modals
 * 4. V-16 & Wave 1B: Dashboard `fetchCreatorAllPins` `min_saves=0` parity + `filteredAccountPins` / `boardTotalSaves`
 * 5. V-17: Pin Related Pins `minSaves=0`/`minRepins=0`, `getRelatedSummary`, `view-related-pins.mjs`
 * 6. V-18, V-19, P2 #5/#6/#7 + Wave 1B: Watchlist `NULLS LAST`, Taxonomy payload/UI, Radar KPI,
 *    Command Palette (`0.2 -> '+0.2/d'`), Newborn/Keywords sorts, Keywords Intel & `pae-dates.js` 364.6->1.0y.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

import { RESERVED_KEYWORD_ROUTE_SEGMENTS } from '../src/domain/keyword-slug.mjs';
import { pagesRoutesPlugin } from '../src/routes/pages.mjs';
import { buildMasterDetailTaxonomyStudioPayload, sliceMasterDetailTaxonomyStudioTabs } from '../src/modules/keywords/campaign-taxonomy-studio-payload.mjs';
import { computeScopedTaxonomyBaseState } from '../src/modules/keywords/scoped-taxonomy-compute.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { renderTaxonomyStudioHtml } from '../src/ui/shared/taxonomy-studio-view.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { assertRigAlpineBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { makePinDossierRig } from './helpers/phase4-pin-dossier-ui-tests.mjs';

const CMD_CODE = getClientJsAsset('command-palette').code;
const DASH_CODE = getClientJsAsset('dashboard').code;
const DOM_CODE = getClientJsAsset('domains').code;
const WL_CODE = getClientJsAsset('watchlist').code;
const RADAR_CODE = getClientJsAsset('radar').code;
const NB_CODE = getClientJsAsset('newborn').code;
const KW_CODE = getClientJsAsset('keywords').code;
const plain = (v) => JSON.parse(JSON.stringify(v));

function makeRig(studioCode, factoryExpr, opts = {}) {
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: CMD_CODE,
    studioCode,
    factoryExpr,
    ...opts
  });
  rig.appInstance.$watch = () => {};
  rig.appInstance.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
  return rig;
}

describe('235.1 V-09 — /index.html, /home, Static .html Routing & 70-Slug Parity', () => {
  it('redirects /index.html & /home, returns 404 on static .html & /home/:board, and never invokes openCreatorByHandle in dashboard VM', async () => {
    const app = Fastify({ logger: false });
    await app.register(pagesRoutesPlugin, { env: { DATABASE_URL: '' } });
    await app.ready();
    try {
      const idxRes = await app.inject({ method: 'GET', url: '/index.html' });
      assert.equal(idxRes.statusCode, 302);
      assert.equal(idxRes.headers.location, '/');

      const homeRes = await app.inject({ method: 'GET', url: '/home' });
      assert.equal(homeRes.statusCode, 302);
      assert.equal(homeRes.headers.location, '/');

      for (const badPath of ['/other.html', '/index.htm', '/creators/index.html', '/discover/test.html', '/home/my-board', '/foo/bar.html']) {
        const res = await app.inject({ method: 'GET', url: badPath });
        assert.equal(res.statusCode, 404, `${badPath} must return 404 (got ${res.statusCode})`);
      }

      const atHome = await app.inject({ method: 'GET', url: '/@home' });
      assert.equal(atHome.statusCode, 200, 'Explicit /@home handle stays routable');
      const creatorRes = await app.inject({ method: 'GET', url: '/baker_alpha' });
      assert.equal(creatorRes.statusCode, 200, 'Valid creator handle stays routable');
    } finally {
      await app.close();
    }

    const rig = makeRig(DASH_CODE, 'dashboardApp()', { pathname: '/index.html' });
    const dash = rig.appInstance;
    const opened = [];
    dash.openCreatorByHandle = async (handle, tab) => { opened.push({ handle, tab }); };

    for (const p of ['/index.html', '/index.htm', '/home', '/home/anything', '/foo.html', '/robots.txt']) {
      assert.equal(dash._hydrateRouteFromLocation(p), false, `${p} must NOT open a creator detail`);
    }
    assert.deepEqual(opened, [], 'openCreatorByHandle must NEVER be called for /index.html, /home, or static .html');

    assert.equal(dash._hydrateRouteFromLocation('/@home'), true);
    assert.equal(dash._hydrateRouteFromLocation('/baker_alpha'), true);
    assert.deepEqual(opened, [{ handle: 'home', tab: 'overview' }, { handle: 'baker_alpha', tab: 'overview' }]);

    // Exact 70-slug parity between backend RESERVED_KEYWORD_ROUTE_SEGMENTS and client window.PAE
    assert.equal(RESERVED_KEYWORD_ROUTE_SEGMENTS.size, 70);
    for (const seg of RESERVED_KEYWORD_ROUTE_SEGMENTS) {
      assert.equal(rig.win.PAE.isReservedKeywordRouteSegment(seg), true, `Missing reserved slug in shell: ${seg}`);
    }
    assert.equal(rig.win.PAE.isReservedKeywordRouteSegment('home'), false, 'home stays outside 70-slug keyword set');
    assert.equal(rig.win.PAE.isReservedKeywordRouteSegment('index.html'), false, 'index.html stays outside 70-slug keyword set');
  });
});

describe('235.2 V-10, V-11 & Wave 1B — Pin Dossier Saves Chart Null-Gaps, formatViralityRatio & Telemetry', () => {
  it('marks save_count: null honestly as unmeasured with null-gap SVG splitting while preserving hydrated 0', () => {
    const rig = makePinDossierRig('235000000001');
    const app = rig.appInstance;
    app.chartMetric = 'saves';
    app.chartTimeframe = 'all';

    const setSavesRows = (rows) => app._applyDossierData({ success: true, pin_id: '235000000001', trajectory: { daily_rows: rows } });

    // 1. All-null -> empty [] (no fake flat-0)
    setSavesRows([{ snapshot_date: '2026-12-02', save_count: null }, { snapshot_date: '2026-12-01', save_count: null }]);
    assert.deepEqual(plain(app.computeChartPoints()), []);
    assert.equal(app.buildSvgLinePath(), '');

    // 2. [100, null, 120] -> null gap marked isUnmeasured: true, value: null (no crash-to-0 cliff!)
    setSavesRows([{ snapshot_date: '2026-12-03', save_count: 120 }, { snapshot_date: '2026-12-02', save_count: null }, { snapshot_date: '2026-12-01', save_count: 100 }]);
    const cliffPts = app.computeChartPoints();
    assert.equal(cliffPts.length, 3);
    assert.deepEqual(plain(cliffPts.map((p) => [p.value, p.isUnmeasured])), [[100, false], [null, true], [120, false]]);
    assert.equal(app.buildSvgLinePath(), '', 'Single-point runs across gap must not bridge or dip to 0');
    assert.equal(app.formatChartPointVelocityTooltip(cliffPts[1]), 'Saves unmeasured');

    // 3. [100, 110, null, 120, 140] -> 2 measured SVG line segments + 2 closed area regions
    setSavesRows([
      { snapshot_date: '2026-12-05', save_count: 140 }, { snapshot_date: '2026-12-04', save_count: 120 },
      { snapshot_date: '2026-12-03', save_count: null }, { snapshot_date: '2026-12-02', save_count: 110 },
      { snapshot_date: '2026-12-01', save_count: 100 }
    ]);
    assert.equal((app.buildSvgLinePath().match(/\bM /g) || []).length, 2);
    assert.equal((app.buildSvgAreaPath().match(/\bZ\b/g) || []).length, 2);

    // 4. [null, 42] -> no fake climb from 0
    setSavesRows([{ snapshot_date: '2026-12-02', save_count: 42 }, { snapshot_date: '2026-12-01', save_count: null }]);
    const leadPts = app.computeChartPoints();
    assert.deepEqual(plain(leadPts.map((p) => [p.value, p.isUnmeasured])), [[null, true], [42, false]]);
    assert.equal(leadPts[1].y, 90);
    assert.equal(app.buildSvgLinePath(), '');

    // 5. Hydrated zeros [0, 0] and [0, 42] plot honestly at 0
    setSavesRows([{ snapshot_date: '2026-12-02', save_count: 0, is_hydrated: true }, { snapshot_date: '2026-12-01', save_count: 0, is_hydrated: true }]);
    assert.deepEqual(plain(app.computeChartPoints().map((p) => [p.value, p.isUnmeasured, p.y])), [[0, false, 90], [0, false, 90]]);
    assert.equal((app.buildSvgLinePath().match(/\bM /g) || []).length, 1);

    setSavesRows([{ snapshot_date: '2026-12-02', save_count: 42, is_hydrated: true }, { snapshot_date: '2026-12-01', save_count: 0, is_hydrated: true }]);
    assert.deepEqual(plain(app.computeChartPoints().map((p) => [p.value, p.isUnmeasured, p.y])), [[0, false, 150], [42, false, 30]]);

    // 6. V-11 formatViralityRatio: never '— repin ratio' or '0% repin ratio' on nulls
    for (const [creative, expected] of [
      [{ save_count: null, repin_count: null }, '—'],
      [{ save_count: null, repin_count: 12 }, '—'],
      [{ save_count: 100, repin_count: null }, '—'],
      [{ save_count: 0, repin_count: 12 }, '—'],
      [{ save_count: 0, repin_count: 0 }, '0% repin ratio'],
      [{ save_count: 100, repin_count: 0 }, '0% repin ratio'],
      [{ save_count: 100, repin_count: 25 }, '25% repin ratio']
    ]) {
      app._applyDossierData({ success: true, pin_id: '235000000001', creative });
      assert.equal(app.formatViralityRatio(), expected);
    }

    // 7. Wave 1B isHydrationJump boolean/null repin guard + 365d lifetime caption
    assert.equal(app.isHydrationJump({ save_count: 10, repin_count: null, snapshot_date: '2026-12-02' }, { save_count: 0, repin_count: null, snapshot_date: '2026-12-01' }), false);
    assert.equal(app.isHydrationJump({ save_count: false, snapshot_date: '2026-12-02' }, { save_count: 10, snapshot_date: '2026-12-01' }), false);
    const created365d = new Date(Date.now() - (365 * 86400000)).toISOString();
    app._applyDossierData({ success: true, pin_id: '235000000001', creative: { save_count: 365, created_at_pinterest: created365d } });
    assert.ok(app.formatLifetimeVelocityCaption().includes('(1.0y)'));
  });
});

describe('235.3 V-14 & P2 #5 — Shell SSOT Formatters, Domain Dossier UI, Leaderboard Row & Creator Modals', () => {
  it('verifies PAE nullable SSOT primitives and guards all Domain/Dashboard UI sibling strings cleanly', () => {
    const domRig = makeRig(DOM_CODE, 'domainsApp()', { pathname: '/domains' });
    const P = domRig.win.PAE;

    assert.deepEqual([P.parseOptionalFiniteNumber(null), P.parseOptionalFiniteNumber(''), P.parseOptionalFiniteNumber(false), P.parseOptionalFiniteNumber('0'), P.parseOptionalFiniteNumber(42)], [null, null, null, 0, 42]);
    assert.equal(P.formatNullableMetric(null, ' saves'), '—');
    assert.equal(P.formatNullableMetric(0, ' saves'), '0 saves');
    assert.equal(P.formatNullableMetric(10000001, ' audience', { ceiling: true }), '10M+ audience');
    assert.equal(P.formatNullableParts([[null, ' repins'], [null, ' sh']]), '—');
    assert.equal(P.formatNullableParts([[0, ' repins'], [0, ' sh']]), '0 repins · 0 sh');
    assert.equal(P.formatNullableParts([[12, ' repins'], [null, ' sh']]), '12 repins');
    assert.equal(P.formatNullableParts([[null, ' sh'], [3, ' cm'], [0, ' rx']]), '3 cm · 0 rx');
    assert.equal(P.formatNullableParts([[null, ' audience', { ceiling: true }], [null, ' pins']]), '—');
    assert.equal(P.formatNullableParts([[10000001, ' audience', { ceiling: true }], [420, ' pins']]), '10M+ audience · 420 pins');

    const domHtml = getDomainsPageHtml('example.com');
    assertRigAlpineBindings(domRig, domHtml, 'domains-v14');
    for (const forbidden of [
      "formatNumber(art.total_shares || 0) + ' sh'",
      "formatNumber(p.shares || 0) + ' sh",
      "formatNumber(dossierData?.summary?.total_saves || 0)",
      "formatNumber(dossierData?.summary?.total_repins || 0)",
      "'+ (slot.repins != null ? formatNumber(slot.repins) : '—') + 'r'",
      "'Avg #' + (d.avg_rank || '—')"
    ]) {
      assert.equal(domHtml.includes(forbidden), false, `Forbidden null-coercion template string found: ${forbidden}`);
    }
    assert.ok(domHtml.includes("window.PAE.formatNullableParts([[art.total_repins, ' repins'], [art.total_shares, ' sh']])"));
    assert.ok(domHtml.includes("window.PAE.formatNullableParts([[dossierData?.summary?.total_repins, ' Repins'], [dossierData?.summary?.total_shares, ' Shares']])"));
    assert.ok(domHtml.includes('d.avg_rank != null && Number(d.avg_rank) > 0'));
    assert.ok(domHtml.includes('<template x-if="d.total_saves != null"><span class="pae-muted text-[10px]">saves</span></template>'));

    const dashRig = makeRig(DASH_CODE, 'dashboardApp()', { pathname: '/creators' });
    const dashHtml = getDashboardHtml();
    assertRigAlpineBindings(dashRig, dashHtml, 'dashboard-p2-modals');
    assert.equal(dashHtml.includes("formatCeilingMetric(c.monthly_reach) + ' audience'"), false);
    assert.ok(dashHtml.includes("window.PAE.formatNullableParts([[c.monthly_reach, ' audience', { ceiling: true }], [c.total_pins, ' pins']])"));
  });
});

describe('235.4 V-16 & Wave 1B — Dashboard fetchCreatorAllPins min_saves=0 & Computed Filters', () => {
  it('sends min_saves=0/min_repins=0/min_velocity=0 in sync with buildPinFilterPayload and filteredAccountPins', async () => {
    const reqUrls = [];
    const rig = makeRig(DASH_CODE, 'dashboardApp()', {
      pathname: '/creators',
      fetchImpl: async (url) => {
        reqUrls.push(String(url));
        return new Response(JSON.stringify({ pins: [], total: 0, page: 1, total_pages: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    const app = rig.appInstance;
    app.activeCreator = { id: 55, username: 'alpha_chef', has_full_sweep: true };
    app.activeCreatorDetail = { has_full_sweep: true };

    // Default blank filter omits min_saves
    await app.fetchCreatorAllPins();
    assert.equal(reqUrls[0].includes('min_saves='), false);
    assert.equal(app.buildPinFilterPayload().min_saves, undefined);

    // Explicit '0' sends min_saves=0, min_repins=0, min_velocity=0 and excludes nulls client-side
    app.pinFilterMinSaves = '0';
    app.pinFilterMinRepins = '0';
    app.pinFilterMinVelocity = '0';
    await app.fetchCreatorAllPins();
    const qs = new URLSearchParams(reqUrls[1].split('?')[1]);
    assert.deepEqual([qs.get('min_saves'), qs.get('min_repins'), qs.get('min_velocity')], ['0', '0', '0']);
    assert.deepEqual(plain(app.buildPinFilterPayload()), { min_saves: 0, min_repins: 0, min_velocity_24h: 0 });

    app.activeCreatorAllPins = [
      { pin_id: 'p_null', saves: null, repins: null, delta_saves_24h: null },
      { pin_id: 'p_zero', saves: 0, repins: 0, delta_saves_24h: 0 },
      { pin_id: 'p_pos', saves: 50, repins: 5, delta_saves_24h: 2 }
    ];
    assert.deepEqual(Array.from(app.filteredAccountPins, (p) => p.pin_id), ['p_zero', 'p_pos']);

    // Wave 1B _optFiniteNum, boardPinsSort NULLS LAST & boardTotalSaves null honesty
    assert.deepEqual([app._optFiniteNum(null), app._optFiniteNum(''), app._optFiniteNum(true), app._optFiniteNum('0')], [null, null, null, 0]);
    app.boardPins = [{ pin_id: 'b1', saves: null }, { pin_id: 'b2', saves: 0 }, { pin_id: 'b3', saves: 20 }];
    app.boardPinsSort = 'saves_desc';
    assert.deepEqual(Array.from(app.filteredBoardPins, (p) => p.pin_id), ['b3', 'b2', 'b1']);
    app.boardPins = [{ pin_id: 'b1', saves: null }];
    assert.equal(app.boardTotalSaves, null);
    app.boardPins = [{ pin_id: 'b2', saves: 0 }];
    assert.equal(app.boardTotalSaves, 0);
  });
});

describe('235.5 V-17 — Pin Related Pins minSaves=0/minRepins=0, getRelatedSummary & View Guard', () => {
  it('excludes null on minSaves=0/minRepins=0, keeps top_saves null on unhydrated sets, and guards view-related-pins', () => {
    const rig = makePinDossierRig('235000000002');
    const app = rig.appInstance;
    app._applyDossierData({
      success: true, pin_id: '235000000002',
      related_pins: {
        summary: { total_extracted: 3, top_saves: null, top_velocity: null },
        nodes: [
          { pin_id: '101', save_count: null, repin_count: null, daily_save_velocity: null },
          { pin_id: '102', save_count: null, repin_count: null, daily_save_velocity: null }
        ]
      }
    });
    assert.deepEqual([app.getRelatedSummary().top_saves, app.getRelatedSummary().top_velocity], [null, null]);

    // Hydrated-0 & negative top_velocity preserved honestly
    app._applyDossierData({
      success: true, pin_id: '235000000002',
      related_pins: {
        summary: { total_extracted: 3, top_saves: 0, top_velocity: 0 },
        nodes: [
          { pin_id: '201', save_count: null, repin_count: null, daily_save_velocity: null },
          { pin_id: '202', save_count: 0, repin_count: 0, daily_save_velocity: 0 },
          { pin_id: '203', save_count: 25, repin_count: 4, daily_save_velocity: -2 }
        ]
      }
    });
    assert.deepEqual([app.getRelatedSummary().top_saves, app.getRelatedSummary().top_velocity], [25, 0]);

    app.relatedMinSaves = '0';
    assert.deepEqual(Array.from(app.getFilteredRelatedNodes(), (n) => n.pin_id), ['202', '203']);
    app.relatedMinSaves = '';
    app.relatedMinRepins = '0';
    assert.deepEqual(Array.from(app.getFilteredRelatedNodes(), (n) => n.pin_id), ['202', '203']);

    app._applyDossierData({
      success: true, pin_id: '235000000002',
      related_pins: { summary: { total_extracted: 1, top_saves: 0, top_velocity: -5 }, nodes: [{ pin_id: '301', save_count: 0, daily_save_velocity: null }] }
    });
    assert.deepEqual([app.getRelatedSummary().top_saves, app.getRelatedSummary().top_velocity], [0, -5]);

    const pinHtml = getPinDetailPageHtml('235000000002');
    assertRigAlpineBindings(rig, pinHtml, 'pin-details-v17');
    assert.equal(pinHtml.includes("formatNumber(getRelatedSummary().top_saves) + ' top saves'"), false);
    assert.ok(pinHtml.includes("window.PAE.formatNullableMetric(getRelatedSummary().top_saves, ' top saves')"));
  });
});

describe('235.6 V-18, V-19, P2 #5/#6/#7 & Wave 1B — Watchlist, Taxonomy, Radar, Cmd+K, Newborn, Keywords & Dates', () => {
  it('enforces NULLS LAST in Watchlist ASC/DESC, preserves nullable Taxonomy/Radar/Cmd+K/Newborn/Keywords, and fixes pae-dates 364.6->1.0y', async () => {
    // 1. V-18 Watchlist NULLS LAST in BOTH asc & desc
    const wlRig = makeRig(WL_CODE, 'window.watchlistApp()', { pathname: '/watchlist' });
    const wl = wlRig.appInstance;
    wl.items = [
      { id: 1, entity_type: 'creator', entity_key: 'a_null', creator_monthly_reach: null, creator_total_pins: null, creator_activity_days: null },
      { id: 2, entity_type: 'creator', entity_key: 'b_low', creator_monthly_reach: 0, creator_total_pins: 0, creator_activity_days: 2 },
      { id: 3, entity_type: 'creator', entity_key: 'c_high', creator_monthly_reach: 500000, creator_total_pins: 300, creator_activity_days: 90 }
    ];
    for (const [col, dir, expected] of [
      ['monthly_reach', 'asc', ['b_low', 'c_high', 'a_null']],
      ['monthly_reach', 'desc', ['c_high', 'b_low', 'a_null']],
      ['total_pins', 'asc', ['b_low', 'c_high', 'a_null']],
      ['activity', 'asc', ['b_low', 'c_high', 'a_null']],
      ['activity', 'desc', ['c_high', 'b_low', 'a_null']]
    ]) {
      wl.creatorSortBy = col; wl.creatorSortDir = dir;
      assert.deepEqual(Array.from(wl.filteredCreators, (c) => c.entity_key), expected, `watchlist ${col} ${dir}`);
    }

    // 2. V-19 Taxonomy payload null preservation + UI guards
    const taxPayload = buildMasterDetailTaxonomyStudioPayload({
      pairs: [
        { key: 'pair:unhyd', label: 'A + B', slugs: ['a', 'b'], pin_count: 3, total_saves: 0, avg_saves: null, lift: 1.5 },
        { key: 'pair:zero', label: 'C + D', slugs: ['c', 'd'], pin_count: 2, total_saves: 0, avg_saves: 0, lift: 1.2 },
        { key: 'pair:pos', label: 'E + F', slugs: ['e', 'f'], pin_count: 2, total_saves: 400, avg_saves: 200, lift: 1.1 }
      ],
      totalScopedPins: 5
    });
    const bySaves = sliceMasterDetailTaxonomyStudioTabs(taxPayload.studioFull, { tab: 'pairs', tabSort: 'saves' }).pairs_triplets.pairs;
    assert.deepEqual(bySaves.map((r) => [r.key, r.total_saves]), [['pair:pos', 400], ['pair:zero', 0], ['pair:unhyd', null]]);

    const taxSql = createMockSql((q) => {
      if (/FROM\s+pin_visual_annotations|visual_annotations/i.test(q)) {
        return [
          { pin_id: '1', save_count: null, daily_save_velocity: null, visual_annotations: ['Linen', 'Ceramic'], surfaces: ['active_serp'] },
          { pin_id: '2', save_count: null, daily_save_velocity: null, visual_annotations: ['Linen', 'Ceramic'], surfaces: ['active_serp'] }
        ];
      }
      return [];
    });
    const baseState = await computeScopedTaxonomyBaseState(taxSql, {
      scope: 'campaign', fid: 7, wid: 1, cleanSurface: 'active_serp', includeRelated: false,
      scopeCfg: { rawTargets: {}, targets: {}, includeRelated: false, includeRelatedSource: 'query', executionMode: 'fleet', refreshDays: 7, unmappedRetryDays: 30 }
    });
    assert.equal(baseState.studioFull.fullPairs.length, 1);
    assert.equal(baseState.studioFull.fullPairs[0].total_saves, null, 'All-unhydrated mined pair must emit total_saves: null');

    const taxHtml = renderTaxonomyStudioHtml({ context: 'campaign' });
    assert.equal(taxHtml.includes('formatNumber(row.total_saves || 0)'), false);
    assert.equal(taxHtml.includes("formatNumber(pin.save_count) + ' saves'"), false);
    assert.ok(taxHtml.includes("window.PAE.formatNullableMetric(pin.save_count, ' saves')"));

    // 3. V-19 Radar KPI guard
    const radarRig = makeRig(RADAR_CODE, 'window.radarApp()', { pathname: '/radar' });
    const radarHtml = getRadarPageHtml('pulse', '');
    assertRigAlpineBindings(radarRig, radarHtml, 'radar-v19');
    assert.equal(radarHtml.includes("x-text=\"fmtSigned(pulseSummary.total_gain) + ' saves ('"), false);
    assert.ok(radarHtml.includes("x-text=\"pulseSummary.total_gain != null ? (fmtSigned(pulseSummary.total_gain) + ' saves (' + timeframe + ')') : '—'\""));

    // 4. P2 #5 + Wave 1B Command Palette velocity & paeCompactMetric
    const pal = wlRig.cmdPaletteApp;
    pal.cmdQuery = 'decor';
    pal.cmdResults = {
      keywords: [], creators: [], folders: [],
      domains: [
        { domain: 'null.com', total_pins: 2, total_saves: null, url: '/domains/null.com' },
        { domain: 'zero.com', total_pins: 2, total_saves: 0, url: '/domains/zero.com' }
      ],
      pins: [
        { pin_id: '1000000001', title: 'Low Vel', daily_save_velocity: 0.2, save_count: 100, url: '/pin/1000000001' },
        { pin_id: '1000000002', title: 'Tiny Vel', daily_save_velocity: 0.04, save_count: 100, url: '/pin/1000000002' },
        { pin_id: '1000000003', title: 'Zero Vel', daily_save_velocity: 0, save_count: 100, url: '/pin/1000000003' },
        { pin_id: '1000000004', title: 'Null Both', daily_save_velocity: null, save_count: null, url: '/pin/1000000004' },
        { pin_id: '1000000005', title: 'Null Vel Zero Saves', daily_save_velocity: null, save_count: 0, url: '/pin/1000000005' }
      ]
    };
    const domMetrics = Array.from(pal.groupedCmdSections.find((s) => s.key === 'domains').items, (i) => i.metric);
    const pinMetrics = Array.from(pal.groupedCmdSections.find((s) => s.key === 'pins').items, (i) => i.metric);
    assert.deepEqual(domMetrics, ['—', '0 saves']);
    assert.deepEqual(pinMetrics, ['+0.2/d', '0/d', '0/d', '—', '0 saves']);

    // 5. P2 #6 Newborn Cluster score ASC NULLS LAST + Keywords Dashboard created_asc NULLS LAST + Intel totalSaves null
    const nbRig = makeRig(NB_CODE, "newbornStudioApp('', '')", { pathname: '/discover' });
    const nb = nbRig.appInstance;
    nb._isClusterServerMode = () => false;
    nb.activeCluster = { keywords: [
      { keyword: 'null-vol', volume: null, score: 10, last_enriched_at: null },
      { keyword: 'high-vol', volume: 9000, score: 80, last_enriched_at: '2026-12-10T00:00:00Z' },
      { keyword: 'low-vol', volume: 1000, score: 50, last_enriched_at: '2026-12-01T00:00:00Z' }
    ] };
    nb.clusterFilters.sort = 'score'; nb.clusterFilters.sortDir = 'asc';
    assert.deepEqual(Array.from(nb.getFilteredClusterKeywords(), (k) => k.keyword), ['low-vol', 'high-vol', 'null-vol']);
    nb.clusterFilters.sort = 'last_enriched'; nb.clusterFilters.sortDir = 'asc';
    assert.deepEqual(Array.from(nb.getFilteredClusterKeywords(), (k) => k.keyword), ['low-vol', 'high-vol', 'null-vol']);

    const kwRig = makeRig(KW_CODE, 'keywordStudio()', { pathname: '/keywords' });
    const kw = kwRig.appInstance;
    kw.keywordsServerPaginated = false;
    kw.keywords = [
      { id: 1, keyword: 'null-date', created_at: null, last_crawled_at: null },
      { id: 2, keyword: 'older', created_at: '2026-01-01T00:00:00Z', last_crawled_at: '2026-01-05T00:00:00Z' },
      { id: 3, keyword: 'newer', created_at: '2026-02-01T00:00:00Z', last_crawled_at: '2026-02-05T00:00:00Z' }
    ];
    kw.dashboardSort = 'created_asc';
    assert.deepEqual(Array.from(kw.filteredDashboardKeywords, (k) => k.keyword), ['older', 'newer', 'null-date']);
    kw.dashboardSort = 'created_desc';
    assert.deepEqual(Array.from(kw.filteredDashboardKeywords, (k) => k.keyword), ['newer', 'older', 'null-date']);

    kw.intelScope = 'active';
    kw.selectedKeywordDetails = { current_pins: [
      { pin_id: '1', clean_domain: 'unhyd.com', creator_username: 'u_null', save_count: null, rank_position: 1 },
      { pin_id: '2', clean_domain: 'zero.com', creator_username: 'u_zero', save_count: 0, rank_position: 2 }
    ], dropped_out_pins: [] };
    const intel = kw._computeSerpIntelV6();
    assert.deepEqual(Array.from(intel.dominance.allDomains, (d) => [d.domain, d.totalSaves]), [['zero.com', 0], ['unhyd.com', null]]);
    assert.deepEqual(Array.from(intel.dominance.allCreators, (c) => [c.key, c.avgSaves]), [['u_zero', 0], ['u_null', null]]);

    // 6. P2 #7 + Wave 1B pae-dates.js rounding boundary 364.6 -> '1.0y' (never '365d')
    const F = wlRig.win.PAE;
    assert.deepEqual(
      [F.formatUniversalAge(364.4), F.formatUniversalAge(364.6), F.formatUniversalAge(365), F.formatUniversalAge(730.5), F.formatRootAge(364.4), F.formatRootAge(364.6), F.formatRootAge(365), F.formatRootAge(0.5)],
      ['364d', '1.0y', '1.0y', '2.0y', '364d', '1.0y', '1.0y', '12h']
    );
  });
});
