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
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function createDeferred() {
  let resolve;
  let reject;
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

describe('32. Stage A UI Fixes — F-02 Boards Surface & F-03 Inbox Debounce + Request Gate', () => {
  it('F-02 UI: sends surface=boards from Campaign Inbox and /discover Results and keeps board_feed + board_more_ideas pins', async () => {
    const inboxUrls = [];
    const fApp = makeRig('folders', "foldersApp('42', 'inbox')", '/campaigns/42/inbox', {
      fetchImpl: async (url) => {
        inboxUrls.push(String(url));
        return okJson({
          success: true,
          total: 2,
          counts: { discovered: 2, watchlist: 0, promoted: 0, discarded: 0 },
          items: [
            { pin_id: '101', first_surface: 'board_feed', discovered_surfaces: ['board_feed'], title: 'Board Feed' },
            { pin_id: '102', first_surface: 'board_more_ideas', discovered_surfaces: ['board_more_ideas'], title: 'Board Ideas' }
          ]
        });
      }
    }).appInstance;

    assert.equal(fApp.resolveInboxServerSurfaceParam('boards'), 'boards');
    fApp.inboxFilters.surface = 'boards';
    assert.equal(fApp.buildInboxFilterPayload().surface, 'boards');

    await fApp.loadNewbornInbox(true);
    assert.ok(inboxUrls.some((u) => u.includes('surface=boards')));
    assert.equal(inboxUrls.some((u) => u.includes('surface=fresh_boards')), false);
    assert.deepEqual(Array.from(fApp.getVisibleInboxItems(), (i) => i.pin_id), ['101', '102']);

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

  it('F-03: fixes Inbox search debounce binding, drops redundant crossover @input, and discards stale loadNewbornInbox responses', async () => {
    const inboxHtml = getCampaignFoldersPageHtml('42', 'inbox');
    assert.ok(inboxHtml.includes('id="inbox-filter-search" type="search" x-model="inboxFilters.q" @input.debounce.250ms="loadNewbornInbox(true)"'));
    assert.equal(inboxHtml.includes('x-model.debounce.250ms="inboxFilters.q"'), false);
    assert.equal(getCampaignFoldersPageHtml('42', 'crossover').includes('x-model.debounce.150ms="searchQuery" @input="currentPage = 1"'), false);

    const [d1, d2] = [createDeferred(), createDeferred()];
    const signals = [];
    let n = 0;
    const app = makeRig('folders', "foldersApp('42', 'inbox')", '/campaigns/42/inbox', {
      fetchImpl: async (_url, opts = {}) => { signals.push(opts.signal); n += 1; return n === 1 ? d1.promise : d2.promise; }
    }).appInstance;

    app.inboxFilters.q = 'pasta';
    const p1 = app.loadNewbornInbox(true);
    app.inboxFilters.q = 'salad';
    const p2 = app.loadNewbornInbox(true);

    assert.equal(signals[0]?.aborted, true, 'Superseded inbox fetch signal must abort');
    assert.equal(signals[1]?.aborted, false);

    // Stale req 1 resolves while req 2 is pending -> must NOT clear inboxLoading or write stale rows
    d1.resolve(okJson({ success: true, total: 99, counts: { discovered: 99, watchlist: 0, promoted: 0, discarded: 0 }, items: [{ pin_id: 'stale-1' }] }));
    await p1;
    assert.equal(app.inboxLoading, true);
    assert.deepEqual(Array.from(app.inboxItems), []);

    d2.resolve(okJson({ success: true, total: 1, counts: { discovered: 1, watchlist: 0, promoted: 0, discarded: 0 }, items: [{ pin_id: 'fresh-2' }] }));
    await p2;
    assert.equal(app.inboxLoading, false);
    assert.equal(app.inboxTotal, 1);
    assert.equal(app.inboxCounts.discovered, 1);
    assert.deepEqual(Array.from(app.inboxItems, (i) => i.pin_id), ['fresh-2']);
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

describe('32. Stage A UI Fixes — F-07 Radar Per-Source Errors & domainsGate + F-09 Guarded Thumbnails', () => {
  it('F-07: preserves domains error across concurrent loadPulse success, clears pulse error on retry, handles creators success:false, and gates loadDomains', async () => {
    const pulseDef = createDeferred();
    let pulseMode = 'deferred';
    let domainsMode = 'fail500';
    let creatorsMode = 'ok';
    const domainDefs = [];
    const domainSignals = [];

    const app = makeRig('radar', 'window.radarApp()', '/radar', {
      pageData: { initialTab: 'pulse', folderId: '' },
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        if (u.startsWith('/api/pulse/24h')) {
          if (pulseMode === 'deferred') return pulseDef.promise;
          if (pulseMode === 'fail') return okJson({ success: false, message: 'Pulse timed out' });
          return okJson({ success: true, breakout_pins: [{ pin_id: '901' }], kpis: {} });
        }
        if (u.startsWith('/api/creators')) {
          return creatorsMode === 'fail' ? okJson({ success: false, message: 'Creators unavailable' }) : okJson({ success: true, creators: [], overview: {} });
        }
        if (u.startsWith('/api/domains')) {
          domainSignals.push(opts.signal);
          if (domainsMode === 'fail500') return okJson({ success: false, error: 'DB_ERR' }, 500);
          if (domainsMode === 'deferred') { const d = createDeferred(); domainDefs.push(d); return d.promise; }
          return okJson({ success: true, domains: [{ domain: 'clean.example', total_pins: 5 }], overview: { total_domains: 1, total_pins: 5 } });
        }
        return okJson({ success: true, items: [] });
      }
    }).appInstance;

    const allP = app.loadAll();
    await new Promise((r) => setTimeout(r, 15));
    assert.match(app.errors.domains, /HTTP 500/);
    pulseDef.resolve(okJson({ success: true, breakout_pins: [], kpis: {} }));
    await allP;
    assert.equal(app.errors.pulse, '');
    assert.equal(app.errorMessage, app.errors.domains, 'loadPulse success must preserve domains error');

    domainsMode = 'ok';
    await app.loadDomains();
    assert.equal(app.errorMessage, '');

    pulseMode = 'fail';
    await app.loadPulse();
    assert.equal(app.errorMessage, 'Pulse timed out');
    pulseMode = 'ok';
    await app.loadPulse();
    assert.equal(app.errorMessage, '');

    creatorsMode = 'fail';
    await app.loadCreators();
    assert.equal(app.errors.creators, 'Creators unavailable');
    assert.equal(app.errorMessage, 'Creators unavailable');
    creatorsMode = 'ok';
    await app.loadCreators();
    assert.equal(app.errorMessage, '');

    domainsMode = 'deferred';
    const d1 = app.loadDomains();
    const d2 = app.loadDomains();
    assert.equal(domainSignals.at(-2)?.aborted, true);
    domainDefs[1].resolve(okJson({ success: true, domains: [{ domain: 'fresh.example', total_pins: 8 }], overview: { total_domains: 1, total_pins: 8 } }));
    await d2;
    domainDefs[0].resolve(okJson({ success: true, domains: [{ domain: 'stale.example', total_pins: 99 }], overview: { total_domains: 9, total_pins: 99 } }));
    await d1;
    assert.deepEqual(Array.from(app.domains, (d) => d.domain), ['fresh.example']);
  });

  it('F-09: eliminates all 4 unguarded <img :src="safeUrl(...)"> tags and passes Alpine VM template bindings', () => {
    const inboxHtml = getCampaignFoldersPageHtml('42', 'inbox');
    const crossoverHtml = getCampaignFoldersPageHtml('42', 'crossover');
    const keywordsHtml = getKeywordsPageHtml('boho-lamp', '', '42');
    const radarHtml = getRadarPageHtml('pulse', '42');

    assert.equal(inboxHtml.includes(':src="safeUrl(item.image_url'), false);
    assert.ok(inboxHtml.includes('<template x-if="safeImg(item.image_url)">'));
    assert.equal(crossoverHtml.includes(':src="safeUrl(sp.image_url'), false);
    assert.ok(crossoverHtml.includes('<template x-if="safeImg(sp.image_url)">'));
    assert.equal(crossoverHtml.includes(':src="safeUrl(mp.image_url'), false);
    assert.ok(crossoverHtml.includes('<template x-if="safeImg(mp.image_url)">'));
    assert.equal(keywordsHtml.includes(':src="safeUrl(hoverPreview.src)'), false);
    assert.ok(keywordsHtml.includes('<template x-if="hoverPreview.open && safeImg(hoverPreview.src)">'));

    const fRig = makeRig('folders', "foldersApp('42', 'crossover')", '/campaigns/42');
    const kRig = makeRig('keywords', 'keywordStudio()', '/campaigns/42/keywords');
    const rRig = makeRig('radar', 'window.radarApp()', '/radar', { pageData: { initialTab: 'pulse', folderId: '42' } });

    for (const app of [fRig.appInstance, kRig.appInstance]) {
      assert.equal(app.safeImg(''), '');
      assert.equal(app.safeImg(null), '');
      assert.equal(app.safeImg('javascript:alert(1)'), '');
      assert.equal(app.safeImg('https://i.pinimg.com/736x/a.jpg'), 'https://i.pinimg.com/736x/a.jpg');
    }

    for (const [label, html, rig] of [
      ['stage-a folders crossover', crossoverHtml, fRig],
      ['stage-a folders inbox', inboxHtml, fRig],
      ['stage-a keywords studio', keywordsHtml, kRig],
      ['stage-a radar', radarHtml, rRig]
    ]) {
      assertAlpineTemplateBindings({
        html, appInstance: rig.appInstance, win: rig.win, doc: rig.doc, storage: rig.storage,
        extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label
      });
    }
  });
});
