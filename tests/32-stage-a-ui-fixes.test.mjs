/**
 * tests/32-stage-a-ui-fixes.test.mjs
 *
 * Stage A Pure Behavioral & SSR Regression Suite for Pillar 1 Forensic UI Fixes (`F-02` UI..`F-09`).
 * Zero `node:fs` reads, zero DB connections, zero network calls.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function createDeferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function evalExpr(expr, scopeObj) {
  const decoded = String(expr || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const proxy = new Proxy(scopeObj, { has: (t, p) => p in t || p in globalThis, get: (t, p) => (p in t ? t[p] : globalThis[p]) });
  return new Function('scope', `with (scope) { return (${decoded}); }`)(proxy);
}

const cmdCode = getClientJsAsset('command-palette').code;
const bundles = { folders: getClientJsAsset('folders').code, newborn: getClientJsAsset('newborn').code, keywords: getClientJsAsset('keywords').code, radar: getClientJsAsset('radar').code };
const makeRig = (key, factoryExpr, pathname, extra = {}) => instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: bundles[key], factoryExpr, pathname, ...extra });

describe('32. Stage A UI Fixes — F-02 Boards Surface & F-03 Unified Campaign Crossover Hygiene', () => {
  it('F-02 UI: sends surface=boards from /discover Results and keeps retired standalone inbox handlers removed from foldersApp', async () => {
    const fApp = makeRig('folders', "foldersApp('42', 'crossover')", '/campaigns/42').appInstance;
    assert.equal(typeof fApp.loadNewbornInbox, 'undefined', 'Retired loadNewbornInbox must stay removed in V6');
    assert.equal(typeof fApp.resolveInboxServerSurfaceParam, 'undefined', 'Retired inbox surface helper must stay removed in V6');

    const discoverHtml = getNewbornPageHtml('', 'results');
    assert.ok(discoverHtml.includes('<option value="boards">Boards</option>'));
    assert.equal(discoverHtml.includes('<option value="board_more_ideas">Boards</option>'), false);

    const discoverUrls = [];
    const nbApp = makeRig('newborn', "newbornStudioApp('', 'results')", '/discover', {
      fetchImpl: async (url) => {
        discoverUrls.push(String(url));
        return okJson({ success: true, total: 1, candidates: [{ pin_id: '201', first_surface: 'board_feed' }] });
      }
    }).appInstance;
    nbApp.filters.surface = 'boards';
    await nbApp.loadCandidates(true);
    assert.ok(discoverUrls.some((u) => u.includes('/api/newborn/candidates?') && u.includes('surface=boards')));
    assert.equal(nbApp.formatSurfaceLabel('boards'), 'Boards');
  });

  it('F-03: drops redundant crossover @input and keeps retired inbox markup absent from Campaign Pins Studio', async () => {
    const crossoverHtml = getCampaignFoldersPageHtml('42', 'crossover');
    assert.equal(crossoverHtml.includes('id="inbox-filter-search"'), false, 'Retired standalone inbox filter must not render');
    assert.equal(crossoverHtml.includes('x-model.debounce.150ms="searchQuery" @input="currentPage = 1"'), false);
    assert.equal(crossoverHtml.includes('newborn-inbox'), false, 'Retired newborn-inbox endpoint must not appear in Campaign SSR');
  });
});

describe('32. Stage A UI Fixes — F-04 Sparklines Batching & F-05 SERP/Dashboard Pagination Clamp', () => {
  it('F-04: hydrates rows 1-10 on click 1, 11-20 on click 2, 21-25 on click 3, then toasts already loaded', async () => {
    const requestedTerms = [];
    const toasts = [];
    const app = makeRig('newborn', "newbornStudioApp('', 'trends')", '/discover', {
      fetchImpl: async (url) => {
        const term = new URLSearchParams(String(url).split('?')[1] || '').get('term') || '';
        requestedTerms.push(term);
        return okJson({ success: true, term, counts_52_weeks: [10, 20, 30, 40], current_index: 40, exact_volume: 1000 });
      }
    }).appInstance;
    app.toast = (msg, type) => toasts.push({ msg, type });
    app.trendsPageSize = 25;
    app.trendsFeedItems = Array.from({ length: 25 }, (_, i) => ({ term: `trend-${i + 1}`, weekly_growth_pct: 10, counts: null }));

    await app.hydrateVisibleTrendSparklines();
    assert.deepEqual(requestedTerms.slice(0, 10), Array.from({ length: 10 }, (_, i) => `trend-${i + 1}`));
    assert.equal(app.getTrendRowCounts(app.trendsFeedItems[10]).length, 0);

    await app.hydrateVisibleTrendSparklines();
    assert.deepEqual(requestedTerms.slice(10, 20), Array.from({ length: 10 }, (_, i) => `trend-${i + 11}`));
    assert.equal(app.getTrendRowCounts(app.trendsFeedItems[15]).length, 4);

    await app.hydrateVisibleTrendSparklines();
    assert.deepEqual(requestedTerms.slice(20, 25), Array.from({ length: 5 }, (_, i) => `trend-${i + 21}`));

    await app.hydrateVisibleTrendSparklines();
    assert.equal(requestedTerms.length, 25);
    assert.ok(toasts.some((t) => /already loaded/i.test(t.msg)));
  });

  it('F-05: clamps effectivePinPage & effectiveDashboardPage across range, indices, and pills, and binds page=1 resets', () => {
    const html = getKeywordsPageHtml();
    for (const needle of [
      'x-model="pinSearch" @input="pinPage = 1"',
      "@click=\"pinSearch = ''; pinPage = 1\"",
      'x-model="formatFilter" @change="pinPage = 1"',
      'x-model="pinSort" @change="pinPage = 1"',
      'x-model="pinPageSize" @change="pinPage = 1"',
      'x-model="dashboardSearch" @input="dashboardPage = 1"',
      'x-model="dashboardPageSize" @change="dashboardPage = 1"'
    ]) {
      assert.ok(html.includes(needle), `Missing reset binding: ${needle}`);
    }

    const kw = makeRig('keywords', 'keywordStudio()', '/keywords').appInstance;
    kw.selectedKeywordDetails = { current_pins: Array.from({ length: 60 }, (_, i) => ({ pin_id: String(1000 + i), rank_position: i + 1, title: i < 5 ? `Target Match ${i + 1}` : `Other Pin ${i + 1}` })) };
    kw.rebuildPinCaches();
    kw.pinPageSize = 25;
    kw.pinPage = 3;
    kw.pinSearch = 'target match';

    assert.equal(kw.filteredPins.length, 5);
    assert.equal(kw.pinTotalPages, 1);
    assert.equal(kw.effectivePinPage, 1);
    assert.equal(kw.paginatedPins.length, 5);
    assert.deepEqual(Array.from(kw.pinPageNumbers), [1]);
    assert.equal(kw.getPinGlobalIndex(0), 0);
    assert.equal(kw.getPinGlobalIndex(4), 4);
    assert.equal(kw.pinRangeStart, 1);
    assert.equal(kw.pinRangeEnd, 5);

    const footerStart = html.match(/<span>Showing <\/span>\s*<span[^>]*x-text="([^"]+)"/);
    const footerEnd = html.match(/<span> - <\/span>\s*<span[^>]*x-text="([^"]+)"/);
    assert.ok(footerStart && footerEnd);
    assert.equal(evalExpr(footerStart[1], kw), 1);
    assert.equal(evalExpr(footerEnd[1], kw), 5);

    kw.keywords = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, keyword: i < 5 ? `autumn lamp ${i + 1}` : `winter chair ${i + 1}`, active_pins_count: 10 }));
    kw.dashboardPageSize = 25;
    kw.dashboardPage = 3;
    kw.dashboardSearch = 'autumn lamp';
    assert.equal(kw.dashboardTotalPages, 1);
    assert.equal(kw.effectiveDashboardPage, 1);
    assert.equal(kw.dashboardRangeStart, 1);
    assert.equal(kw.dashboardRangeEnd, 5);
    assert.deepEqual(Array.from(kw.dashboardPageNumbers), [1]);
  });
});

describe('32. Stage A UI Fixes — F-06 All 7 Gated Async Flows & F-08 Promoted Total Preservation', () => {
  it('F-06: discards stale out-of-order responses across all 7 gated async flows even when fetch ignores AbortSignal', async () => {
    const queue = {};
    const signals = {};
    const defer = (key, signal) => {
      (signals[key] = signals[key] || []).push(signal);
      const d = createDeferred();
      (queue[key] = queue[key] || []).push(d);
      return d.promise;
    };

    const rig = makeRig('keywords', 'keywordStudio()', '/keywords', {
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        if (u.startsWith('/api/keywords/serp-compare')) return defer('serp', opts.signal);
        if (u.startsWith('/api/keywords/trends')) return defer('trends', opts.signal);
        if (u.startsWith('/api/keywords/displaced')) return defer('displaced', opts.signal);
        if (u.startsWith('/api/keywords/promoted')) return defer('promoted', opts.signal);
        if (u.startsWith('/api/keywords/visual-search')) return defer('visualLens', opts.signal);
        if (u.startsWith('/api/pins/')) {
          const isB = u.includes('pinB');
          return okJson({
            success: true,
            creative: { pin_id: isB ? 'pinB' : 'pinA', destination_url: isB ? 'https://b.example' : 'https://a.example', url_global_saves: null },
            domain_summary: { is_linkless: false }
          });
        }
        if (u.startsWith('/api/urls/global-saves')) return defer('globalSaves', opts.signal);
        if (u.startsWith('/api/folders/by-keyword')) return defer('kwFolders', opts.signal);
        return okJson({ success: true });
      }
    });
    const kw = rig.appInstance;

    // 1. selectKeyword
    const selA = kw.selectKeyword({ id: 10, keyword: 'alpha' }, false);
    const selB = kw.selectKeyword({ id: 20, keyword: 'beta' }, false);
    assert.equal(signals.serp[0]?.aborted, true);
    queue.serp[1].resolve(okJson({ keyword: { id: 20, keyword: 'beta' }, current_pins: [{ pin_id: 'B1', rank_position: 1 }] }));
    await selB;
    queue.serp[0].resolve(okJson({ keyword: { id: 10, keyword: 'alpha' }, current_pins: [{ pin_id: 'A1', rank_position: 1 }] }));
    await selA;
    assert.equal(kw.selectedKeyword.id, 20);
    assert.deepEqual(Array.from(kw.selectedKeywordDetails.current_pins, (p) => p.pin_id), ['B1']);

    // 2. fetchTrends
    const tr1 = kw.fetchTrends('old term', false);
    const tr2 = kw.fetchTrends('new term', false);
    queue.trends.at(-1).resolve(okJson({ current_index: 88, term: 'new term' }));
    await tr2;
    queue.trends.at(-2).resolve(okJson({ current_index: 12, term: 'old term' }));
    await tr1;
    assert.equal(kw.trendsData.current_index, 88);

    // 3. fetchDisplacedPins raced across selectKeyword switch
    const dispA = kw.fetchDisplacedPins(20, true);
    const selC = kw.selectKeyword({ id: 30, keyword: 'gamma' }, false);
    assert.equal(signals.displaced[0]?.aborted, true);
    queue.serp[2].resolve(okJson({ keyword: { id: 30, keyword: 'gamma' }, current_pins: [] }));
    await selC;
    queue.displaced[0].resolve(okJson({ pins: [{ pin_id: 'stale-disp-20' }], total: 1 }));
    await dispA;
    assert.deepEqual(Array.from(kw.displacedPins), []);

    // 4. fetchPromotedPins out-of-order
    const pr1 = kw.fetchPromotedPins(true);
    const pr2 = kw.fetchPromotedPins(true);
    assert.equal(signals.promoted[0]?.aborted, true);
    queue.promoted[1].resolve(okJson({ promoted_pins: [{ ad_identity_key: 'new-ad', is_active_latest: true }], total: 1, active_count: 1 }));
    await pr2;
    queue.promoted[0].resolve(okJson({ promoted_pins: [{ ad_identity_key: 'stale-ad', is_active_latest: true }], total: 5, active_count: 5 }));
    await pr1;
    assert.deepEqual(Array.from(kw.promotedPins, (a) => a.ad_identity_key), ['new-ad']);

    // 5. openVisualLens out-of-order (seed_deep_launch_url stays Pin B)
    const vlA = kw.openVisualLens({ pin_id: 'pinA', title: 'Pin A' });
    const vlB = kw.openVisualLens({ pin_id: 'pinB', title: 'Pin B' });
    assert.equal(signals.visualLens[0]?.aborted, true);
    queue.visualLens[1].resolve(okJson({ seed_pin: { pin_id: 'pinB' }, matches: [{ pin_id: 'matchB' }], seed_deep_launch_url: '/api/pins/pinB/related-pins/crawl' }));
    await vlB;
    queue.visualLens[0].resolve(okJson({ seed_pin: { pin_id: 'pinA' }, matches: [{ pin_id: 'matchA' }], seed_deep_launch_url: '/api/pins/pinA/related-pins/crawl' }));
    await vlA;
    assert.equal(kw.visualLensPin.pin_id, 'pinB');
    assert.equal(kw.visualLensMeta.seed_deep_launch_url, '/api/pins/pinB/related-pins/crawl');

    // 6. hydratePinUrlGlobalSaves raced across nextInspectorPin()
    kw.selectedKeywordDetails = { current_pins: [{ pin_id: 'pinA', rank_position: 1 }, { pin_id: 'pinB', rank_position: 2 }] };
    kw.rebuildPinCaches();
    await kw.openPinInspector(kw.filteredPins[0]);
    const gsA = queue.globalSaves[0];
    kw.nextInspectorPin();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(kw.activeInspectorPin.pin_id, 'pinB');
    assert.equal(signals.globalSaves[0]?.aborted, true);
    gsA.resolve(okJson({ success: true, global_saves: 7777 }));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(kw.dossierData.creative.url_global_saves, null);
    assert.equal(kw.activeInspectorPin.url_global_saves, undefined);
    queue.globalSaves[1].resolve(okJson({ success: true, global_saves: 333 }));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(kw.dossierData.creative.url_global_saves, 333);

    // 7. fetchCurrentKeywordFolders out-of-order across keyword switch
    kw.selectedKeyword = { id: 40, keyword: 'delta' };
    const kf1 = kw.fetchCurrentKeywordFolders();
    kw.selectedKeyword = { id: 50, keyword: 'epsilon' };
    const kf2 = kw.fetchCurrentKeywordFolders();
    queue.kwFolders.at(-1).resolve(okJson({ folders: [{ id: 500, name: 'Epsilon' }] }));
    await kf2;
    queue.kwFolders.at(-2).resolve(okJson({ folders: [{ id: 400, name: 'Stale Delta' }] }));
    await kf1;
    assert.deepEqual(Array.from(kw.currentKeywordFolders, (f) => f.id), [500]);
  });

  it('F-08: preserves promotedTotal under Active Only toggle and resets promotedActiveOnly on keyword switch', async () => {
    const tenAds = Array.from({ length: 10 }, (_, i) => ({ ad_identity_key: `ad-${i + 1}`, is_active_latest: i < 2 }));
    const kw = makeRig('keywords', 'keywordStudio()', '/keywords', {
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('/api/keywords/serp-compare')) {
          const is2 = u.includes('keyword_id=12');
          return okJson({
            keyword: { id: is2 ? 12 : 11, keyword: is2 ? 'kw two' : 'kw one' },
            current_pins: [],
            promoted_pins: is2 ? [] : tenAds,
            promoted_count: is2 ? 0 : 10,
            dual_serp_stats: { promoted_active_count: is2 ? 0 : 2, promoted_total_count: is2 ? 0 : 10 }
          });
        }
        if (u.startsWith('/api/keywords/promoted')) {
          const rows = u.includes('active_only=true') ? tenAds.filter((a) => a.is_active_latest) : tenAds;
          return okJson({ success: true, total: rows.length, active_count: 2, promoted_pins: rows });
        }
        return okJson({ success: true, folders: [] });
      }
    }).appInstance;

    await kw.selectKeyword({ id: 11, keyword: 'kw one' }, false);
    await kw.openPromotedTab();
    assert.equal(kw.promotedTotal, 10);
    assert.equal(kw.promotedTabCount, 10);

    kw.promotedActiveOnly = true;
    await kw.fetchPromotedPins(true);
    assert.equal(kw.filteredPromotedPins.length, 2);
    assert.equal(kw.promotedTotal, 10);
    assert.equal(kw.promotedTabCount, 10);
    assert.equal(kw.promotedActiveCount, 2);

    await kw.selectKeyword({ id: 12, keyword: 'kw two' }, false);
    assert.equal(kw.promotedActiveOnly, false);
  });
});

describe('32. Stage A UI Fixes — F-07 Radar Pulse Error Recovery & pulseGate + F-09 Guarded Thumbnails', () => {
  it('F-07: fires strictly 1 /api/pulse/24h call on loadAll, clears pulse errors on retry, and gates concurrent loadPulse requests', async () => {
    let pulseMode = 'fail500';
    const pulseDefs = [];
    const pulseSignals = [];
    const requestedUrls = [];

    const app = makeRig('radar', 'window.radarApp()', '/radar', {
      pageData: { initialTab: 'pulse', folderId: '' },
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        requestedUrls.push(u);
        pulseSignals.push(opts.signal);
        if (pulseMode === 'fail500') return okJson({ success: false, error: 'DB_ERR', message: 'Pulse HTTP 500' }, 500);
        if (pulseMode === 'fail') return okJson({ success: false, message: 'Pulse timed out' });
        if (pulseMode === 'deferred') { const d = createDeferred(); pulseDefs.push(d); return d.promise; }
        return okJson({ success: true, breakout_pins: [{ pin_id: '901', title: 'Fresh Pin' }], kpis: {} });
      }
    }).appInstance;

    await app.loadAll();
    assert.deepEqual(requestedUrls, ['/api/pulse/24h'], 'V6 Rising Pins Studio loadAll must fire strictly 1 /api/pulse/24h call');
    assert.match(app.errors.pulse, /500|Pulse/i);
    assert.equal(app.errorMessage, app.errors.pulse);
    pulseMode = 'fail'; await app.loadPulse(); assert.equal(app.errorMessage, 'Pulse timed out');
    pulseMode = 'ok'; await app.loadPulse(); assert.equal(app.errorMessage, '');
    assert.equal(app.pulsePins.length, 1);

    pulseMode = 'deferred';
    const [p1, p2] = [app.loadPulse(), app.loadPulse()];
    assert.equal(pulseSignals.at(-2)?.aborted, true, 'Superseded loadPulse signal must abort');
    pulseDefs[1].resolve(okJson({ success: true, breakout_pins: [{ pin_id: '902', title: 'Latest' }], kpis: {} }));
    await p2;
    pulseDefs[0].resolve(okJson({ success: true, breakout_pins: [{ pin_id: '999', title: 'Stale' }], kpis: {} }));
    await p1;
    assert.deepEqual(Array.from(app.pulsePins, (p) => p.pin_id), ['902']);
  });

  it('F-09: eliminates all unguarded <img :src="safeUrl(...)"> tags across crossover, taxonomy, keywords & radar and passes Alpine VM template bindings', () => {
    const crossoverHtml = getCampaignFoldersPageHtml('42', 'crossover');
    const taxonomyHtml = getCampaignFoldersPageHtml('42', 'taxonomy');
    const keywordsHtml = getKeywordsPageHtml('boho-lamp', '', '42');
    const radarHtml = getRadarPageHtml('pulse', '42');

    assert.equal(crossoverHtml.includes(':src="safeUrl(sp.image_url'), false);
    assert.ok(crossoverHtml.includes('<template x-if="safeImg(sp.image_url)">'));
    assert.equal(taxonomyHtml.includes(':src="safeUrl('), false);
    assert.ok(taxonomyHtml.includes('<template x-if="taxStudioPinThumb(pin)">'));
    assert.equal(keywordsHtml.includes(':src="safeUrl(hoverPreview.src)'), false);
    assert.ok(keywordsHtml.includes('<template x-if="hoverPreview.open && safeImg(hoverPreview.src)">'));

    const fRig = makeRig('folders', "foldersApp('42', 'crossover')", '/campaigns/42');
    const kRig = makeRig('keywords', 'keywordStudio()', '/campaigns/42/keywords');
    const rRig = makeRig('radar', 'window.radarApp()', '/radar', { pageData: { initialTab: 'pulse', folderId: '42' } });
    for (const app of [fRig.appInstance, kRig.appInstance]) {
      assert.deepEqual([app.safeImg(''), app.safeImg(null), app.safeImg('javascript:alert(1)'), app.safeImg('https://i.pinimg.com/736x/a.jpg')], ['', '', '', 'https://i.pinimg.com/736x/a.jpg']);
    }
    for (const [label, html, rig] of [['stage-a folders crossover', crossoverHtml, fRig], ['stage-a keywords studio', keywordsHtml, kRig], ['stage-a radar', radarHtml, rRig]]) {
      assertAlpineTemplateBindings({ html, appInstance: rig.appInstance, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label });
    }
  });
});
