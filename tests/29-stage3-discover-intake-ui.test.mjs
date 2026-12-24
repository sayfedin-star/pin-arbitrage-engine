/**
 * tests/29-stage3-discover-intake-ui.test.mjs
 *
 * Stage 3 Behavioral, SSR Byte-Budget & Alpine VM Verification Suite for:
 * 1. Discovery Studio (`/discover`) strictly on-demand Rising Trends Feed & zero auto-sparklines
 * 2. Extract Newborn Pins = ON default toggle + workspace default surfaces (Search/Idea Page/Boards ON; Related/Home OFF) + Top-25 fallback
 * 3. Cluster Builder 4th Search Bubbles source filter, badges, and counter
 * 4. Complete absence of retired Named Rule Profiles UI & strict SSR byte budgets
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

const createNewbornRig = ({ fetchImpl = null, pathname = '/discover', factoryExpr = "newbornStudioApp('', 'trends')" } = {}) =>
  instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('newborn').code,
    factoryExpr,
    pathname,
    fetchImpl
  });

const createKeywordsRig = ({ fetchImpl = null, pathname = '/keywords' } = {}) =>
  instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('keywords').code,
    factoryExpr: 'keywordStudio()',
    pathname,
    fetchImpl
  });

describe('29. Stage 3 Discovery Studio (/discover) & Keyword/Cluster Intake V5.1 UI', () => {
  it('enforces all 4 newborn-ui (< 225 KiB) & 2 keywords-ui (< 278 KiB) SSR byte budgets, 0 Named Rule Profiles, AST hygiene, and Alpine VM bindings', () => {
    const newbornVariants = [
      ['/discover', getNewbornPageHtml('', '')],
      ['/campaigns/42/discover', getNewbornPageHtml('42', '')],
      ['/campaigns/test_folder_123/discover', getNewbornPageHtml('test_folder_123', '')],
      ['/discover/settings', getNewbornPageHtml('', 'settings')]
    ];
    for (const [label, html] of newbornVariants) {
      const bytes = Buffer.byteLength(html, 'utf8');
      assert.ok(bytes < 225 * 1024, `newborn-ui ${label} (${(bytes / 1024).toFixed(2)} KiB) must stay < 225 KiB`);
      assert.ok(html.includes('Extract Newborn Pins'), `[${label}] must render Extract Newborn Pins toggle`);
      assert.ok(html.includes('Fetch Feed'), `[${label}] must render explicit Fetch Feed action`);
      assert.ok(html.includes('Refresh Live Trends'), `[${label}] must render Refresh Live Trends CTA`);
      assert.ok(html.includes('Load Sparklines'), `[${label}] must render explicit Load Sparklines button`);
      assert.ok(html.includes('value="search_bubbles"'), `[${label}] must render Search Bubbles source option`);
      assert.ok(html.includes('Search Bubbles'), `[${label}] must render Search Bubbles label`);
      assert.equal(/rule[_ -]?profile|profile_id|\/api\/newborn\/rules/i.test(html), false, `[${label}] must contain 0 Named Rule Profiles refs`);
    }

    const keywordsRootHtml = getKeywordsPageHtml();
    const keywordsFolderHtml = getKeywordsPageHtml('boho-lamp', '', '42');
    for (const [label, html] of [['/keywords', keywordsRootHtml], ['/campaigns/42/keywords', keywordsFolderHtml]]) {
      const bytes = Buffer.byteLength(html, 'utf8');
      assert.ok(bytes < 278 * 1024, `keywords-ui ${label} (${(bytes / 1024).toFixed(2)} KiB) must stay < 278 KiB (< 280 KiB ceiling)`);
      assert.ok(html.includes('Extract Newborn Pins'), `[${label}] must render Extract Newborn Pins toggle`);
      assert.ok(html.includes('Discovery Surfaces'), `[${label}] must render Discovery Surfaces selector`);
      assert.equal(/rule[_ -]?profile|profile_id|\/api\/newborn\/rules/i.test(html), false, `[${label}] must contain 0 Named Rule Profiles refs`);
    }

    assertPhase4BV5HtmlHygiene([
      ...newbornVariants,
      ['keywords-root', keywordsRootHtml],
      ['keywords-folder', keywordsFolderHtml]
    ]);

    const nbBundle = getClientJsAsset('newborn').code;
    const kwBundle = getClientJsAsset('keywords').code;
    assert.deepEqual(inspectBundleAstHygiene(nbBundle, 'newborn-stage3').duplicateKeys, []);
    assert.deepEqual(inspectBundleAstHygiene(nbBundle, 'newborn-stage3').eatenRegexes, []);
    assert.deepEqual(inspectBundleAstHygiene(kwBundle, 'keywords-stage3').duplicateKeys, []);
    assert.deepEqual(inspectBundleAstHygiene(kwBundle, 'keywords-stage3').eatenRegexes, []);
    assert.equal(/rule[_ -]?profile|\/api\/newborn\/rules/i.test(nbBundle + kwBundle), false, 'Client bundles must contain 0 Named Rule Profiles refs');
    assert.equal(nbBundle.includes('default_serp_top_n ?? 20'), false, 'newborn bundle must not retain legacy Top-20 fallback');
    assert.equal(nbBundle.includes('serpTopN: 20'), false, 'newborn bundle must default basket serpTopN to 25');
    assert.equal(/\bSSOT\b/.test(nbBundle), false, 'newborn bundle must contain 0 uppercase SSOT occurrences');
    assert.equal(nbBundle.includes('Math.min(100, Math.max(5'), false, 'newborn bundle must clamp serp_top_n to [5, 50]');

    const nbRig = createNewbornRig();
    assert.equal(nbRig.appInstance.getPinCanonicalFormat, undefined, 'dead getPinCanonicalFormat must be purged');
    assert.equal(nbRig.appInstance.formatCreationMethodLabel, undefined, 'duplicate formatCreationMethodLabel must be purged');
    assert.equal(nbRig.appInstance.formatKeywordSearchVolume(0), '—', '0 search volume must render as em-dash');
    assert.equal(nbRig.appInstance.formatKeywordSearchVolume(42500), '42,500', 'positive search volume must format cleanly');
    for (const [label, html] of [
      ['newborn-ui (stage3 trends)', getNewbornPageHtml('', 'trends')],
      ['newborn-ui (stage3 cluster)', getNewbornPageHtml('42', 'cluster')]
    ]) {
      assertAlpineTemplateBindings({
        html,
        appInstance: nbRig.appInstance,
        win: nbRig.win,
        doc: nbRig.doc,
        storage: nbRig.storage,
        extraScopes: [nbRig.wsSwitcherApp, nbRig.cmdPaletteApp],
        label
      });
    }

    const kwRig = createKeywordsRig({ pathname: '/campaigns/42/keywords' });
    for (const [label, html] of [
      ['keywords-ui (stage3 root)', keywordsRootHtml],
      ['keywords-ui (stage3 folder)', keywordsFolderHtml]
    ]) {
      assertAlpineTemplateBindings({
        html,
        appInstance: kwRig.appInstance,
        win: kwRig.win,
        doc: kwRig.doc,
        storage: kwRig.storage,
        extraScopes: [kwRig.wsSwitcherApp, kwRig.cmdPaletteApp],
        label
      });
    }
  });

  it('keeps Rising Trends Feed & sparklines strictly on-demand: 0 launchpad/trends fetches on init, tab switch, filter change, sort, or paginate; fetches only on explicit actions', async () => {
    const requests = [];
    const sampleTrends = Array.from({ length: 12 }, (_, idx) => ({
      term: `autumn soup ${idx + 1}`,
      weekly_growth_pct: (12 - idx) * 5,
      monthly_growth_pct: (idx + 1) * 8,
      yearly_growth_pct: 40,
      vol_index: 50 + idx,
      counts: idx < 2 ? [10, 20, 35, 50] : null
    }));

    const rig = createNewbornRig({
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        requests.push({ url: u, method, body });

        if (u.startsWith('/api/workspaces/settings')) {
          return makeJsonRes({
            success: true,
            cookie_status: { has_cookie: true },
            settings: {
              default_serp_top_n: 25,
              execution_mode: 'fleet',
              extraction_targets: {
                search: { enabled: true, target_pins: 500 },
                boards: { enabled: true, max_boards_per_keyword: 5, target_pins_per_board: 100 },
                idea_page: { enabled: true, target_pins: 250 },
                home_feed: { enabled: false, target_pins: 250 },
                related_pins: { target_pins: 300 }
              }
            }
          });
        }
        if (u.startsWith('/api/newborn/launchpad') && method === 'GET') {
          return makeJsonRes({ success: true, limit: 100, cached_total: 0, cache_insufficient: true, trends: [] });
        }
        if (u === '/api/newborn/launchpad' && method === 'POST') {
          return makeJsonRes({ success: true, limit: 100, cached_total: sampleTrends.length, cache_insufficient: false, trends: sampleTrends });
        }
        if (u.startsWith('/api/keywords/trends?')) {
          const qp = new URLSearchParams(u.split('?')[1] || '');
          return makeJsonRes({
            success: true,
            term: qp.get('term') || 'autumn soup',
            counts_52_weeks: [12, 24, 38, 55, 71, 88],
            current_index: 88,
            exact_volume: 51200
          });
        }
        return makeJsonRes({ success: true, folders: [], runs: [], candidates: [], clusters: [] });
      }
    });

    const vmApp = rig.appInstance;

    await vmApp.init();
    assert.equal(vmApp.activeView, 'trends');
    assert.equal(vmApp.trendsFeedLoaded, false);
    assert.equal(vmApp.trendsFeedItems.length, 0);
    assert.equal(requests.filter((r) => r.url.includes('/api/newborn/launchpad')).length, 0, 'init() must execute 0 /api/newborn/launchpad calls');
    assert.equal(requests.filter((r) => r.url.includes('/api/keywords/trends')).length, 0, 'init() must execute 0 /api/keywords/trends calls');

    await vmApp.switchView('cluster');
    await vmApp.switchView('trends');
    vmApp.selectedCountry = 'GB';
    vmApp.onCountryChanged();
    vmApp.trendsIncludeDraft = 'soup';
    await vmApp.addTrendsIncludeTerms();
    vmApp.trendsExcludeDraft = 'keto';
    await vmApp.addTrendsExcludeTerms();
    await vmApp.removeTrendsIncludeTerm('soup');
    await vmApp.removeTrendsExcludeTerm('keto');
    await vmApp.resetTrendsFeedFilters();

    assert.equal(requests.filter((r) => r.url.includes('/api/newborn/launchpad')).length, 0, 'Tab switch, country, and filter edits must execute 0 launchpad calls');
    assert.equal(requests.filter((r) => r.url.includes('/api/keywords/trends')).length, 0, 'Tab switch and filter edits must execute 0 sparkline calls');

    // Explicit Fetch Feed (GET): cache_insufficient=true must NOT chain POST /api/newborn/launchpad
    await vmApp.loadTrendsFeed();
    assert.equal(requests.filter((r) => r.url.startsWith('/api/newborn/launchpad?') && r.method === 'GET').length, 1);
    assert.equal(requests.filter((r) => r.url === '/api/newborn/launchpad' && r.method === 'POST').length, 0, 'Fetch Feed must never silently auto-POST on cache miss');
    assert.equal(vmApp.trendsFeedLoaded, true);
    assert.equal(vmApp.trendsFeedCacheInsufficient, true);
    assert.equal(requests.filter((r) => r.url.includes('/api/keywords/trends')).length, 0);

    // Explicit Refresh Live Trends (POST): loads 12 trends with 0 auto-sparkline burst
    await vmApp.refreshTrendsFeed();
    assert.equal(requests.filter((r) => r.url === '/api/newborn/launchpad' && r.method === 'POST').length, 1);
    assert.equal(vmApp.trendsFeedItems.length, 12);
    assert.equal(vmApp.trendsFeedCacheInsufficient, false);
    assert.equal(requests.filter((r) => r.url.includes('/api/keywords/trends')).length, 0, 'Refresh Live Trends must not auto-hydrate sparklines');

    vmApp.toggleTrendsSort('weekly');
    vmApp.setTrendsSortBy('default');
    vmApp.nextTrendsPage();
    vmApp.setTrendsPage(1);
    vmApp.setTrendsPageSize(10);
    assert.equal(requests.filter((r) => r.url.includes('/api/keywords/trends')).length, 0, 'Sorting and pagination must execute 0 auto-sparkline calls');
    assert.equal(vmApp.getTrendRowCounts(vmApp.getPaginatedTrendsFeedItems()[3]).length, 0);

    // Explicit Load Sparklines button triggers /api/keywords/trends on demand
    await vmApp.hydrateVisibleTrendSparklines();
    assert.equal(requests.filter((r) => r.url.startsWith('/api/keywords/trends?')).length, 8);
    assert.equal(vmApp.getTrendRowCounts(vmApp.getPaginatedTrendsFeedItems()[3]).length, 6);
    assert.equal(vmApp.getTrendRowExactVolume(vmApp.getPaginatedTrendsFeedItems()[3]), 51200);

    // Per-row click hydrates that single row on demand
    vmApp.setTrendsPage(2);
    const page2Row = vmApp.getPaginatedTrendsFeedItems()[0];
    assert.equal(vmApp.getTrendRowCounts(page2Row).length, 0);
    await vmApp.inspectTrendRow(page2Row.term);
    assert.equal(vmApp.getTrendRowCounts(page2Row).length, 6, 'Per-row click must hydrate inline sparkline on demand');
  });

  it('defaults Extract Newborn Pins = ON, surfaces Search/Idea Page/Boards ON and Related/Home OFF, and Top-25 fallback in Discover Basket & Keyword Intake modals', async () => {
    const nbReqs = [];
    let wsTargetsPayload = {};
    let wsPinGraphRules = {};
    let wsTopN = undefined;
    const nbRig = createNewbornRig({
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        nbReqs.push({ url: u, method, body });
        if (u === '/api/workspaces/settings') {
          return makeJsonRes({ success: true, settings: { ...(wsTopN !== undefined ? { default_serp_top_n: wsTopN } : {}), execution_mode: 'fleet', extraction_targets: wsTargetsPayload, pin_graph_rules: wsPinGraphRules } });
        }
        if (u === '/api/folders' && method === 'POST') return makeJsonRes({ success: true, folder: { id: 88, name: body?.name || 'Fall' } });
        if (u.startsWith('/api/folders') && method === 'GET') {
          return makeJsonRes({ success: true, folders: [{ id: 42, name: 'Existing Campaign' }, { id: 88, name: 'Fall' }] });
        }
        if (u === '/api/keywords/intake' && method === 'POST') return makeJsonRes({ success: true, folder_id: body?.folder_id || (body?.create_folder ? 88 : null), keywords: body?.keywords || [] });
        if (u === '/api/newborn/promote' && method === 'POST') return makeJsonRes({ success: true, folder_id: body?.folder_id || 91 });
        return makeJsonRes({ success: true });
      }
    });
    const busEvents = [];
    nbRig.win.dispatchEvent = (ev) => {
      if (ev?.type === 'pae:campaign-counts-updated') busEvents.push(ev.detail);
    };

    const nb = nbRig.appInstance;
    assert.equal(nb.huntPaths.search.enabled, true);
    assert.equal(nb.huntPaths.idea_page.enabled, true);
    assert.equal(nb.huntPaths.boards.enabled, true);
    assert.equal('related' in nb.huntPaths, false, 'retired huntPaths.related must be absent');
    assert.equal(nb.huntPaths.home_feed.enabled, false, 'huntPaths.home_feed must default OFF');
    assert.equal(nb.getActiveSurfacesCount(), 3);
    assert.equal(nb.basketCampaignForm.serpTopN, 25);
    assert.equal(nb.basketCampaignForm.extractNewbornPins, true);
    assert.deepEqual(JSON.parse(JSON.stringify(nb.basketCampaignForm.surfaces)), {
      search: true, idea_page: true, boards: true, home_feed: false
    });
    assert.ok(nb.settingsDefaultsReadout().includes('Top 25'), 'settingsDefaultsReadout must fall back to Top 25');

    // Partial workspace settings (missing home_feed/default_serp_top_n) -> fail-closed OFF & Top 25
    await nb.loadSettingsAndCatalogs();
    assert.equal('related' in nb.huntPaths, false);
    assert.equal(nb.huntPaths.home_feed.enabled, false);
    assert.equal(nb.basketCampaignForm.serpTopN, 25);
    assert.equal('related_pins' in nb.basketCampaignForm.surfaces, false);
    assert.equal(nb.basketCampaignForm.surfaces.home_feed, false);

    nb.addKeywordsToBasket(['cozy soup', 'autumn pasta']);
    nb.openBasketCampaignModal();
    nb.basketCampaignForm.mode = 'new';
    nb.basketCampaignForm.newName = 'Autumn Kitchen';
    await nb.submitBasketToCampaign();

    const basketIntake1 = nbReqs.find((r) => r.url === '/api/keywords/intake' && r.method === 'POST');
    assert.ok(basketIntake1, 'Basket modal must submit to POST /api/keywords/intake');
    assert.equal(nbReqs.some((r) => r.url === '/api/folders' && r.method === 'POST'), false, 'Atomic basket intake must NOT pre-create orphan folder via POST /api/folders');
    assert.deepEqual(basketIntake1.body.keywords, ['cozy soup', 'autumn pasta']);
    assert.equal(basketIntake1.body.create_folder?.name, 'Autumn Kitchen');
    assert.equal(basketIntake1.body.serp_top_n, undefined);
    assert.equal(basketIntake1.body.run_serp, true);
    assert.equal(basketIntake1.body.extract_newborn_pins, true);
    assert.equal(basketIntake1.body.run_newborn, true);
    assert.deepEqual(basketIntake1.body.surfaces, { search: true, idea_page: true, boards: true, home_feed: false });

    nb.addKeywordsToBasket(['winter chili']);
    nb.openBasketCampaignModal();
    nb.basketCampaignForm.mode = 'existing';
    nb.basketCampaignForm.existingFolderId = '42';
    nb.basketCampaignForm.extractNewbornPins = false;
    nb.basketCampaignForm.trackTopNDaily = false;
    nb.toggleBasketSurface('home_feed');
    await nb.submitBasketToCampaign();

    const basketIntake2 = nbReqs.filter((r) => r.url === '/api/keywords/intake' && r.method === 'POST')[1];
    assert.equal(basketIntake2.body.folder_id, 42);
    assert.equal(basketIntake2.body.extract_newborn_pins, false);
    assert.equal(basketIntake2.body.run_newborn, false);
    assert.equal(basketIntake2.body.run_serp, false);
    assert.equal(basketIntake2.body.surfaces.home_feed, true);
    assert.equal('related_pins' in basketIntake2.body.surfaces, false);

    wsTargetsPayload = { search: { enabled: true }, idea_page: { enabled: false }, boards: { enabled: true }, related_pins: { target_pins: 300 }, home_feed: { enabled: true } };
    wsPinGraphRules = { min_repins: 200 };
    wsTopN = 100;
    await nb.loadSettingsAndCatalogs();
    assert.equal('related' in nb.huntPaths, false);
    assert.equal(nb.huntPaths.home_feed.enabled, false, 'huntPaths defaults come from internalized operational SSOT (not retired workspace extraction_targets)');
    assert.equal(nb.huntPaths.idea_page.enabled, true);
    assert.equal(nb.basketCampaignForm.serpTopN, 50, 'hydrated serpTopN must clamp to 50');
    assert.ok(nb.settingsDefaultsReadout().includes('Top 50'), 'settingsDefaultsReadout must clamp Top N to 50');

    nb.addKeywordsToBasket(['clamped low']);
    nb.openBasketCampaignModal();
    nb.basketCampaignForm.mode = 'existing';
    nb.basketCampaignForm.existingFolderId = '42';
    nb.basketCampaignForm.serpTopN = 2;
    await nb.submitBasketToCampaign();
    nb.addKeywordsToBasket(['clamped high']);
    nb.openBasketCampaignModal();
    nb.basketCampaignForm.mode = 'existing';
    nb.basketCampaignForm.existingFolderId = '42';
    nb.basketCampaignForm.serpTopN = 100;
    await nb.submitBasketToCampaign();
    const intakePayloads = nbReqs.filter((r) => r.url === '/api/keywords/intake' && r.method === 'POST');
    assert.deepEqual([intakePayloads[2].body.serp_top_n, intakePayloads[3].body.serp_top_n], [5, undefined], 'submitBasketToCampaign clamps explicit override [5,50] and omits inherited default');

    // [B5] campaign-counts-updated bus emitted on basket intake, promote (new folder), and bulk send
    nb.promotePinIds = ['900000000001'];
    nb.promoteForm.folderId = '__create_new__';
    nb.promoteForm.newFolderName = 'Fresh Promo';
    await nb.submitPromotePins();
    nb.targetCampaignFolderId = '42';
    nb.selectedPinIds = ['900000000002'];
    await nb.sendSelectedNewbornPinsToCampaign();
    assert.deepEqual(busEvents.map((e) => String(e.folder_id)), ['88', '42', '42', '42', '91', '42']);

    // Regression: stagePins must clear selectedPinIds, reload candidates, emit success toast, and not throw ReferenceError
    const stageToasts = [];
    let stageReloads = 0;
    const origLoadCandidates = nb.loadCandidates.bind(nb);
    nb.toast = (msg, kind) => stageToasts.push({ msg, kind });
    nb.loadCandidates = async (reset) => { stageReloads++; return origLoadCandidates(reset); };
    nb.selectedPinIds = ['111'];
    await nb.stagePins(['111'], 'dismissed');
    assert.deepEqual(Array.from(nb.selectedPinIds), []);
    assert.equal(stageReloads, 1);
    assert.deepEqual(stageToasts.at(-1), { msg: 'Updated 1 pin(s)', kind: 'success' });
    assert.equal(busEvents.length, 6);

    // Keyword Intake Modal (`keywordStudio`) defaults, fail-closed hydration & Extract Newborn Pins toggle
    const kwReqs = [];
    const kwRig = createKeywordsRig({
      pathname: '/campaigns/42/keywords',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        kwReqs.push({ url: u, method, body });
        if (u === '/api/workspaces/settings') {
          return makeJsonRes({
            success: true,
            settings: {
              default_serp_top_n: 25,
              extraction_targets: { search: { enabled: true }, idea_page: { enabled: true }, boards: { enabled: true } },
              pin_graph_rules: { min_repins: 200, max_pages: 20 }
            }
          });
        }
        if (u === '/api/keywords/intake' && method === 'POST') return makeJsonRes({ success: true, keywords: body?.keywords || [] });
        return makeJsonRes({ success: true, keywords: [], folders: [] });
      }
    });

    const kw = kwRig.appInstance;
    assert.equal(kw.intakeForm.extract_newborn_pins, true);
    assert.equal(kw.intakeForm.serp_top_n, 25);
    assert.equal('enable_related_pins' in kw.intakeForm, false);
    assert.deepEqual(JSON.parse(JSON.stringify(kw.intakeForm.surfaces)), {
      search: true, idea_page: true, boards: true, home_feed: false
    });

    await kw.fetchSettings();
    assert.equal('enable_related_pins' in kw.intakeForm, false);
    assert.equal('related_pins' in kw.intakeForm.surfaces, false);
    assert.equal(kw.intakeForm.surfaces.home_feed, false);

    kw.openIntakeModal('rustic lantern');
    kw.intakeForm.folder_id = '42';
    await kw.submitKeywordIntake();
    const kwIntake1 = kwReqs.find((r) => r.url === '/api/keywords/intake' && r.method === 'POST');
    assert.equal(kwIntake1.body.extract_newborn_pins, true);
    assert.equal(kwIntake1.body.run_newborn, true);
    assert.equal(kwIntake1.body.run_serp, true);
    assert.equal(kwIntake1.body.serp_top_n, undefined);
    assert.deepEqual(kwIntake1.body.surfaces, { search: true, idea_page: true, boards: true, home_feed: false });

    kw.openIntakeModal('rustic candle');
    kw.intakeForm.folder_id = '42';
    kw.intakeForm.extract_newborn_pins = false;
    kw.toggleIntakeSerpTracking(true);
    await kw.submitKeywordIntake();
    const kwIntake2 = kwReqs.filter((r) => r.url === '/api/keywords/intake' && r.method === 'POST')[1];
    assert.equal(kwIntake2.body.extract_newborn_pins, false);
    assert.equal(kwIntake2.body.run_newborn, false);
    assert.equal(kwIntake2.body.run_serp, true);
  });

  it('supports the 4th Search Bubbles source filter, badges, and counter across search_bubble, serp_capsule, pin_graph_capsule, and is_search_bubble', () => {
    const rig = createNewbornRig({ factoryExpr: "newbornStudioApp('', 'cluster')" });
    const vmApp = rig.appInstance;

    vmApp.activeCluster = { id: 10, seed_keyword: 'soup', metadata: { search_bubbles_found: 9 }, keywords: [] };
    assert.equal(vmApp.countClusterBySource('search_bubbles'), 9);

    const rows = [
      { keyword: 'soup trends term', sources: ['trends_growing'], cluster_score: 90 },
      { keyword: 'soup typeahead term', sources: ['typeahead'], cluster_score: 80 },
      { keyword: 'soup idea term', sources: ['related_interest', 'idea_pivot'], cluster_score: 75 },
      { keyword: 'soup live bubble', source: 'search_bubble', cluster_score: 70 },
      { keyword: 'soup serp capsule', sources: ['search_bubble', 'serp_capsule'], is_search_bubble: true, cluster_score: 68 },
      { keyword: 'soup graph capsule', sources: ['pin_graph_capsule'], cluster_score: 64 },
      { keyword: 'soup hybrid bubble', sources: ['trends'], is_search_bubble: true, cluster_score: 60 }
    ];
    vmApp.activeCluster = { id: 11, seed_keyword: 'soup', keyword_count: rows.length, metadata: { sources_used: ['trends', 'typeahead', 'idea_page', 'search_bubbles'], search_bubbles_found: 4 }, keywords: rows };
    assert.deepEqual([vmApp.countClusterBySource('trends'), vmApp.countClusterBySource('typeahead'), vmApp.countClusterBySource('idea_page'), vmApp.countClusterBySource('search_bubbles')], [2, 1, 1, 4]);
    assert.deepEqual(Array.from(vmApp.getClusterRowSourceBadges(rows[3])), ['Search Bubbles']);
    assert.deepEqual(Array.from(vmApp.getClusterRowSourceBadges(rows[4])), ['Search Bubbles']);
    assert.deepEqual(Array.from(vmApp.getClusterRowSourceBadges(rows[5])), ['Search Bubbles']);
    assert.deepEqual(Array.from(vmApp.getClusterRowSourceBadges(rows[6])), ['Trends', 'Search Bubbles']);
    vmApp.clusterFilters.source = 'search_bubbles';
    assert.deepEqual(Array.from(vmApp.getFilteredClusterKeywords(), (k) => k.keyword), ['soup live bubble', 'soup serp capsule', 'soup graph capsule', 'soup hybrid bubble']);
    vmApp.resetClusterFilters();
    assert.equal(vmApp.clusterFilters.source, 'all');
    assert.equal(vmApp.getFilteredClusterKeywords().length, 7);
  });
});
