/**
 * tests/23-phase-e2-creator-studio-ux.test.mjs
 *
 * Phase E2 Behavioral & UX Verification Suite (`< 485 LOC`, zero `node:fs` reads):
 * - View B `Show 50 Pins` (`GET /api/creators/:username/latest-pins` `{ success: true }`) &
 *   Board `Peek 50` (`GET /api/creators/:username/boards/:boardId/latest-pins`, Full Sweep only)
 * - Inline Official Website & Multi-Domain Breakdown (`domains[]` + `linkless_summary`) +
 *   honest `metrics_only` state (`hasOfficialDomainInStudio() === false` -> ZERO 404 Domain Studio links)
 * - `filterCreatorPinsByDomain(domain)` switching to Account Pins pre-filtered by domain search
 * - Unified `[Crawl]` 4-scope selector (`metrics_only`, `full_sweep` w/ `upgrade_to_full_sweep: true`
 *   confirmation, `single_board`, `selected_boards`) + multi-board checkboxes -> `POST /api/creators/dispatch-crawl`
 * - Track Daily mode clarity & disabled `Select All Filtered` (`mode: 'filter'`) when `has_full_sweep === false`
 * - Unified `creator-visual-feed-modal.mjs` & deduplicated `folders-modals.mjs` (`in_workspace_db === true` gate, `:alt`, board header)
 * - WAI-ARIA `tablist`/`tab`/`tabpanel` + Arrow/Home/End roving keyboard nav
 * - Zero literal `'✓'`, zero banned `grid-cols-3` metric blocks, zero duplicate mixin keys, exact 10 bundles
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { CLIENT_JS_ASSET_NAMES, getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getFoldersModalsHtml } from '../src/ui/folders/folders-modals.mjs';
import { renderCreatorVisualFeedModal } from '../src/ui/shared/creator-visual-feed-modal.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeDashboardRig({ fetchImpl, pathname = '/@artisan_baker' } = {}) {
  const requests = [];
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('dashboard').code,
    factoryExpr: 'dashboardApp()',
    pathname,
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });
      if (fetchImpl) return fetchImpl(u, method, body);
      return makeJsonRes({ success: true });
    }
  });
  return { rig, app: rig.appInstance, requests };
}

describe('Phase E2: Self-Sufficient Creator Studio View B, Unified Modal & Hygiene', () => {
  it('1. Renders View B Show 50 Pins, 4-scope [Crawl] menu, WAI-ARIA tablist, inline domains card & zero literal checkmarks', () => {
    assert.equal(CLIENT_JS_ASSET_NAMES.length, 10, 'Client asset registry must remain strictly 10 bundles');

    const dashHtml = getDashboardHtml();
    const dashFolderHtml = getDashboardHtml('77');
    const dashCode = getClientJsAsset('dashboard').code;

    // Zero duplicate mixin keys & zero eaten regexes in dashboard bundle
    const astCheck = inspectBundleAstHygiene(dashCode, 'dashboard-phase-e2');
    assert.deepEqual(astCheck.duplicateKeys, [], 'dashboard bundle must have 0 duplicate mixin keys');
    assert.deepEqual(astCheck.eatenRegexes, [], 'dashboard bundle must have 0 eaten regexes');

    // Zero literal checkmarks anywhere in Dashboard HTML or JS bundle
    assert.equal(dashHtml.includes('\u2713'), false, 'Dashboard SSR HTML must contain 0 literal checkmark glyphs');
    assert.equal(dashFolderHtml.includes('\u2713'), false, 'Folder-scoped Dashboard SSR HTML must contain 0 literal checkmark glyphs');
    assert.equal(dashCode.includes('\u2713'), false, 'Dashboard client bundle must contain 0 literal checkmark glyphs');

    // Zero banned bare symmetric 3-card metric rows in View B headers/ribbons
    assert.equal(/(?<![:-])\bgrid-cols-3\b/.test(dashHtml), false, 'Dashboard SSR must not use banned bare grid-cols-3 symmetric metric rows');

    // Top Action Bar: Quick Peek 50 + streamlined Sync/Upgrade 4-scope crawl menu replacing blind Sync Now
    assert.ok(dashHtml.includes('Quick Peek 50'), 'View B action bar must render Quick Peek 50 button');
    assert.ok(dashHtml.includes('openCreatorVisualFeed(activeCreator.username)'), 'Quick Peek 50 must invoke openCreatorVisualFeed');
    assert.ok(dashHtml.includes('Metrics Only (Pulse)'), '[Crawl] menu must expose Metrics Only (Pulse)');
    assert.ok(dashHtml.includes('Full Sweep (All Pins)'), '[Crawl] menu must expose Full Sweep (All Pins)');
    assert.ok(dashHtml.includes('Single Board'), '[Crawl] menu must expose Single Board');
    assert.ok(dashHtml.includes('Selected Boards'), '[Crawl] menu must expose Selected Boards');
    assert.equal(dashHtml.includes('syncActiveCreatorNow()'), false, 'View B top bar must replace blind Sync Now button with 4-scope [Crawl]');
    assert.equal(dashCode.includes('syncActiveCreatorNow'), false, 'Dashboard client bundle must not retain dead syncActiveCreatorNow helper');

    // Full WAI-ARIA tablist / tab / tabpanel / arrow-key nav / focus-visible ring
    assert.ok(dashHtml.includes('role="tablist"'), 'View B tab strip must declare role="tablist"');
    for (const tabKey of ['overview', 'all_pins', 'top_urls', 'boards']) {
      assert.ok(dashHtml.includes(`id="creator-tab-${tabKey}"`), `Tab ${tabKey} must have stable id`);
      assert.ok(dashHtml.includes(`aria-controls="creator-panel-${tabKey}"`), `Tab ${tabKey} must wire aria-controls`);
      assert.ok(dashHtml.includes(`id="creator-panel-${tabKey}"`), `Panel ${tabKey} must have matching id`);
      assert.ok(dashHtml.includes(`aria-labelledby="creator-tab-${tabKey}"`), `Panel ${tabKey} must wire aria-labelledby`);
      assert.ok(dashHtml.includes(`onCreatorTabKeydown($event, '${tabKey}')`), `Tab ${tabKey} must bind roving keyboard nav`);
    }
    assert.ok(dashHtml.includes('focus-visible:ring-2'), 'View B tabs must include WCAG focus-visible ring');

    // Inline Domains Card & Honest Metrics Only & Track Daily clarity copy
    assert.ok(dashHtml.includes('Linked Websites &amp; Outbound Domains'), 'Overview must render Linked Websites & Outbound Domains card');
    assert.ok(dashHtml.includes('Uploaded by user (Linkless)'), 'Domains card must include Linkless summary footer');
    assert.ok(dashHtml.includes('Run Full Sweep to inspect this domain in Domain Studio'), 'Zero-404 caption must render when official domain has 0 indexed pins');
    assert.ok(dashHtml.includes('Daily Velocity Pool:'), 'Account Pins header must render workspace Daily Velocity Pool badge');
    assert.ok(dashHtml.includes('Metrics Only — SERP/Manual Pins Only'), 'Account Pins must show honest Metrics Only mode pill');
    assert.ok(dashHtml.includes('Crawl Selected Boards'), 'Boards tab must render Crawl Selected Boards selection bar');
    assert.ok(dashHtml.includes('Peek 50'), 'Boards tab & Board detail must render Peek 50 action');
    assert.ok(dashHtml.includes('Crawl Board'), 'Boards tab & Board detail must render Crawl Board action');

    // Verify Alpine VM Proxy binding integrity on both dashboard and folders SSR views
    const { rig, app } = makeDashboardRig();
    assertAlpineTemplateBindings({
      html: dashHtml,
      appInstance: app,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'dashboard-ui (phase-e2)'
    });
    assertAlpineTemplateBindings({
      html: dashFolderHtml,
      appInstance: app,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'dashboard-ui (folder phase-e2)'
    });
  });

  it('2. Deduplicates folders-modals.mjs onto shared creator-visual-feed-modal.mjs with in_workspace_db === true gate & Alpine parity', () => {
    const foldersModalsHtml = getFoldersModalsHtml();
    const sharedFoldersHtml = renderCreatorVisualFeedModal({ variant: 'folders' });
    const sharedDashHtml = renderCreatorVisualFeedModal({ variant: 'dashboard' });

    assert.ok(foldersModalsHtml.includes(sharedFoldersHtml.trim()), 'folders-modals.mjs must compose renderCreatorVisualFeedModal({ variant: "folders" })');
    for (const [label, html] of [['dashboard', sharedDashHtml], ['folders', sharedFoldersHtml]]) {
      assert.ok(html.includes('x-if="p.in_workspace_db === true"'), `[${label}] must gate /pin/:id on p.in_workspace_db === true`);
      assert.ok(html.includes('x-if="p.in_workspace_db !== true"'), `[${label}] must render Live Preview + Pinterest link when not in workspace DB`);
      assert.ok(html.includes(':alt="decodeText(p.title || \'Pin\')"'), `[${label}] must set accessible :alt on pin images`);
      assert.ok(html.includes('Board Peek 50'), `[${label}] must display Board Peek 50 label when boardFeedModalTitle is set`);
      // Confirm no unguarded internal /pin/:id link exists outside the in_workspace_db === true template
      const internalPinLinks = html.match(/:href="'\/pin\/'\s*\+/g) || [];
      assert.equal(internalPinLinks.length, 1, `[${label}] must render strictly 1 gated internal /pin/:id link`);
    }

    // Live Alpine VM Proxy binding check on full Campaign Folders SSR page
    const foldersRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('42')",
      pathname: '/campaigns/42'
    });
    assertAlpineTemplateBindings({
      html: getCampaignFoldersPageHtml('42'),
      appInstance: foldersRig.appInstance,
      win: foldersRig.win,
      doc: foldersRig.doc,
      storage: foldersRig.storage,
      extraScopes: [foldersRig.wsSwitcherApp, foldersRig.cmdPaletteApp],
      label: 'folders-ui (phase-e2 unified modal)'
    });
  });

  it('3. View B Show 50 Pins & Board Peek 50 work in zero-cookie metrics_only mode, enforce data.success envelope, and reset boardFeedModalTitle', async () => {
    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url) => {
        if (url === '/api/creators/artisan_baker/latest-pins') {
          return makeJsonRes({
            success: true,
            user: { username: 'artisan_baker', full_name: 'Artisan Baker', follower_count: 18400 },
            pins: [
              { id: '111000000000001', title: 'Live Pin', save_count: 85, in_workspace_db: false },
              { id: '111000000000002', title: 'Owned Pin', save_count: 340, in_workspace_db: true }
            ]
          });
        }
        if (url.startsWith('/api/creators/artisan_baker/boards/b_501/latest-pins')) {
          return makeJsonRes({
            success: true,
            board: { board_id: 'b_501', name: 'Sourdough Starters' },
            pins: [
              { id: '111000000000003', title: 'Board Pin', save_count: 210, in_workspace_db: true }
            ]
          });
        }
        return makeJsonRes({ success: true });
      }
    });

    app.activeCreator = { id: 12, username: 'artisan_baker', display_name: 'Artisan Baker' };
    app.activeCreatorDetail = { has_full_sweep: false, domains: [], profile: { website_domain: 'bakingpro.com' } };

    // V6: Board Peek 50 is unlocked in zero-cookie metrics_only mode (zero Full Sweep wall)
    await app.openBoardVisualFeed({ board_id: 'b_501', name: 'Sourdough Starters' });
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/artisan_baker/boards/b_501/latest-pins')), 'openBoardVisualFeed must fetch board latest-pins even when has_full_sweep === false');
    assert.equal(app.isVisualFeedModalOpen, true);
    assert.equal(app.boardFeedModalTitle, 'Sourdough Starters');
    assert.equal(app.visualFeedPins.length, 1);
    assert.equal(app.visualFeedPins[0].id, '111000000000003');

    // Creator Show 50 Pins clears stale boardFeedModalTitle and preserves in_workspace_db gating
    await app.openCreatorVisualFeed('artisan_baker');
    assert.equal(app.isVisualFeedModalOpen, true);
    assert.equal(app.boardFeedModalTitle, '', 'Creator Show 50 Pins must clear boardFeedModalTitle');
    assert.equal(app.visualFeedPins.length, 2);
    assert.equal(app.visualFeedPins[0].in_workspace_db, false);
    assert.equal(app.visualFeedPins[1].in_workspace_db, true);

    // Board Peek 50 continues to work when has_full_sweep === true
    app.activeCreatorDetail = { has_full_sweep: true, domains: [], profile: { website_domain: 'bakingpro.com' } };
    await app.openBoardVisualFeed({ board_id: 'b_501', name: 'Sourdough Starters' });
    assert.equal(app.boardFeedModalTitle, 'Sourdough Starters');
    assert.equal(app.visualFeedPins.length, 1);

    // Re-opening Creator Show 50 Pins clears stale boardFeedModalTitle
    await app.openCreatorVisualFeed('artisan_baker');
    assert.equal(app.boardFeedModalTitle, '', 'Re-opening creator visual feed must clear previous boardFeedModalTitle');
  });

  it('4. Inline domains card zero-404 Domain Studio gate, + Watchlist sync & filterCreatorPinsByDomain', async () => {
    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url, method, body) => {
        if (url === '/api/watchlist' && method === 'POST') {
          return makeJsonRes({ success: true, item: { id: 90, entity_type: body.entity_type, entity_key: body.entity_key } });
        }
        if (url.startsWith('/api/creators/all-pins')) {
          return makeJsonRes({ success: true, total: 3, catalog_total: 12, page: 1, total_pages: 1, pins: [] });
        }
        return makeJsonRes({ success: true });
      }
    });

    app.activeCreator = { id: 12, username: 'artisan_baker' };

    // Metrics Only (0 indexed pins): Domain Studio link MUST stay false (zero 404s)
    app.activeCreatorDetail = {
      has_full_sweep: false,
      profile: { website_domain: 'bakingpro.com', website_url: 'https://bakingpro.com', verified_domain: true },
      domains: [],
      linkless_summary: { pin_count: 0, share_pct: 0 }
    };
    assert.equal(app.hasOfficialDomainInStudio(), false, '0-pin metrics_only official website must NOT unlock /domains/:domain link');

    // + Watchlist Domain works in metrics_only mode
    await app.toggleDomainWatchlist('bakingpro.com');
    assert.equal(app.isDomainWatchlisted('bakingpro.com'), true);
    assert.ok(requests.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.entity_type === 'domain' && r.body?.entity_key === 'bakingpro.com'));

    // Full Sweep with indexed domain pins (pin_count > 0): unlocks Domain Studio link
    const domainRow = { domain: 'amazon.com', is_primary: false, pin_count: 4, share_pct: 25, daily_saves_velocity: 14.5, is_watchlisted: false };
    app.activeCreatorDetail = {
      has_full_sweep: true,
      profile: { website_domain: 'bakingpro.com', website_url: 'https://bakingpro.com', verified_domain: true },
      domains: [
        { domain: 'bakingpro.com', is_primary: true, pin_count: 10, share_pct: 62.5, daily_saves_velocity: 42, is_watchlisted: true },
        domainRow
      ],
      linkless_summary: { pin_count: 2, share_pct: 12.5 }
    };
    assert.equal(app.hasOfficialDomainInStudio(), true, 'Indexed official website (pin_count > 0) must unlock Domain Studio link');

    // Watchlisting a domain row syncs both watchlistedDomains map and row.is_watchlisted
    await app.toggleDomainWatchlist(domainRow);
    assert.equal(app.isDomainWatchlisted('amazon.com'), true);
    assert.equal(domainRow.is_watchlisted, true);

    // Filter Pins switches to Account Pins tab pre-filtered by domain search
    app.filterCreatorPinsByDomain('www.amazon.com');
    assert.equal(app.activeCreatorTab, 'all_pins');
    assert.equal(app.creatorPinsViewMode, 'all');
    assert.equal(app.creatorAllPinSearch, 'amazon.com');
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/all-pins?') && r.url.includes('search=amazon.com')));
  });

  it('5. Multi-board checkboxes, 4-scope dispatchCreatorCrawlScope & upgrade_to_full_sweep confirmation flow', async () => {
    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url, method) => {
        if (url === '/api/creators/dispatch-crawl' && method === 'POST') {
          return makeJsonRes({ success: true, accepted: true, queued: true, dispatched: true }, 202);
        }
        return makeJsonRes({ success: true });
      }
    });

    app.activeCreator = { id: 22, username: 'keto_studio' };
    app.activeCreatorDetail = { has_full_sweep: false, watchlist_mode: 'metrics_only', domains: [] };
    app.activeCreatorBoards = [
      { board_id: 'b_101', name: 'Keto Dinners, Easy' },
      { board_id: 'b_102', name: 'Low Carb Snacks' },
      { board_id: 'b_103', name: 'Meal Prep' }
    ];

    // 5a. metrics_only scope dispatches without confirmation or upgrade_to_full_sweep
    let confirmCalls = 0;
    let confirmResult = false;
    app.confirmAction = async () => { confirmCalls++; return confirmResult; };

    const pulseOk = await app.dispatchCreatorCrawlScope('metrics_only');
    assert.equal(pulseOk, true);
    assert.equal(confirmCalls, 0);
    const pulseReq = requests.find((r) => r.url === '/api/creators/dispatch-crawl' && r.body?.crawl_mode === 'metrics_only');
    assert.ok(pulseReq);
    assert.equal(pulseReq.body.upgrade_to_full_sweep, undefined);

    // 5b. full_sweep on metrics_only creator asks confirmation; declining aborts dispatch
    const declined = await app.dispatchCreatorCrawlScope('full_sweep');
    assert.equal(declined, false);
    assert.equal(confirmCalls, 1);
    assert.equal(requests.filter((r) => r.body?.crawl_mode === 'full_sweep').length, 0);

    // 5c. full_sweep confirmation accepted -> sends upgrade_to_full_sweep: true and flips local mode
    confirmResult = true;
    const upgraded = await app.dispatchCreatorCrawlScope('full_sweep');
    assert.equal(upgraded, true);
    assert.equal(confirmCalls, 2);
    const fullReq = requests.find((r) => r.body?.crawl_mode === 'full_sweep');
    assert.ok(fullReq);
    assert.equal(fullReq.body.upgrade_to_full_sweep, true);
    assert.equal(app.activeCreatorDetail.has_full_sweep, true);
    assert.equal(app.watchlistedCreators.keto_studio?.sweep_mode, 'full_sweep');

    // 5d. single_board dispatches board_ids + personal_boards_only: false
    const singleOk = await app.dispatchCreatorCrawlScope('single_board', { boardIds: ['b_101'], boardName: 'Keto Dinners, Easy' });
    assert.equal(singleOk, true);
    const singleReq = requests.find((r) => r.body?.crawl_mode === 'single_board');
    assert.deepEqual(singleReq.body.board_ids, ['b_101']);
    assert.equal(singleReq.body.personal_boards_only, false);

    // 5e. Multi-board selection helpers + selected_boards dispatch + clear on success
    app.toggleBoardSelection('b_101');
    app.toggleBoardSelection('b_102');
    assert.deepEqual(Array.from(app.selectedBoardIds), ['b_101', 'b_102']);
    app.toggleBoardSelection('b_101');
    assert.deepEqual(Array.from(app.selectedBoardIds), ['b_102']);
    app.toggleSelectAllPageBoards(true);
    assert.deepEqual(Array.from(app.selectedBoardIds), ['b_102', 'b_101', 'b_103']);
    assert.equal(app.areAllPageBoardsSelected(), true);
    app.toggleSelectAllPageBoards(false);
    assert.deepEqual(Array.from(app.selectedBoardIds), []);

    app.toggleBoardSelection('b_101');
    app.toggleBoardSelection('b_103');
    const multiOk = await app.dispatchCreatorCrawlScope('selected_boards');
    assert.equal(multiOk, true);
    const multiReq = requests.find((r) => r.body?.crawl_mode === 'selected_boards');
    assert.deepEqual(multiReq.body.board_ids, ['b_101', 'b_103']);
    assert.equal(multiReq.body.personal_boards_only, false);
    assert.deepEqual(Array.from(app.selectedBoardIds), [], 'Successful selected_boards crawl must clear selectedBoardIds');
  });

  it('6. Track Daily disables Select All Filtered when has_full_sweep === false and WAI-ARIA tab keyboard nav traverses all 4 tabs unconditionally', async () => {
    const { app, requests } = makeDashboardRig({
      fetchImpl: async (url, method) => {
        if (url === '/api/creators/tracked-pins/bulk' && method === 'POST') {
          return makeJsonRes({ success: true, enrolled_count: 1 });
        }
        return makeJsonRes({ success: true, pins: [], items: [], boards: [] });
      }
    });

    app.activeCreator = { id: 30, username: 'pulse_only_creator' };
    app.activeCreatorDetail = { has_full_sweep: false, top_urls_count: 0 };
    app.activeCreatorAllPins = [{ pin_id: '555000000000001', title: 'SERP Pin' }];

    // Select All Filtered (mode: 'filter') is blocked cleanly when has_full_sweep === false
    app.selectAllFilteredPins();
    assert.equal(app.selectAllFilteredMode, false, 'selectAllFilteredPins must refuse filter mode when has_full_sweep === false');
    app.selectAllFilteredMode = true;
    await app.bulkTrackCreatorPins();
    assert.equal(requests.some((r) => r.url === '/api/creators/tracked-pins/bulk' && r.body?.mode === 'filter'), false, 'bulkTrackCreatorPins must never POST mode: filter when has_full_sweep === false');

    // Explicit mode: 'ids' remains allowed for workspace-owned SERP/manual pins
    app.selectedCreatorPinIds = ['555000000000001'];
    await app.bulkTrackCreatorPins();
    assert.ok(requests.some((r) => r.url === '/api/creators/tracked-pins/bulk' && r.body?.mode === 'ids'));

    // WAI-ARIA ArrowRight/ArrowLeft/Home/End roving keyboard nav visits all 4 tabs even when externalUrlsCount === 0
    app.creatorTopUrlsTotal = 0;
    app.activeCreatorTab = 'overview';
    let prevented = false;
    const mkEvt = (key) => ({ key, preventDefault: () => { prevented = true; } });
    app.onCreatorTabKeydown(mkEvt('ArrowRight'), 'overview');
    assert.equal(prevented, true);
    assert.equal(app.activeCreatorTab, 'all_pins');
    app.onCreatorTabKeydown(mkEvt('ArrowRight'), 'all_pins');
    assert.equal(app.activeCreatorTab, 'top_urls', 'ArrowRight from all_pins must keep Website Links (top_urls) visible even when externalUrlsCount === 0');
    app.onCreatorTabKeydown(mkEvt('ArrowRight'), 'top_urls');
    assert.equal(app.activeCreatorTab, 'boards');
    app.onCreatorTabKeydown(mkEvt('Home'), 'boards');
    assert.equal(app.activeCreatorTab, 'overview');
    app.onCreatorTabKeydown(mkEvt('End'), 'overview');
    assert.equal(app.activeCreatorTab, 'boards');

    // When externalUrlsCount > 0, ArrowRight still lands cleanly on top_urls
    app.creatorTopUrlsTotal = 5;
    app.activeCreatorTab = 'all_pins';
    app.onCreatorTabKeydown(mkEvt('ArrowRight'), 'all_pins');
    assert.equal(app.activeCreatorTab, 'top_urls', 'ArrowRight from all_pins must include top_urls when externalUrlsCount > 0');
  });
});
