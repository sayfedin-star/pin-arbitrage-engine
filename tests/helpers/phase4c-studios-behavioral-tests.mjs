/**
 * tests/helpers/phase4c-studios-behavioral-tests.mjs
 *
 * Phase 4C behavioral & Alpine VM Proxy coverage for:
 * - Watchlist V6 3-tab controls (`Creators`/`Domains`/`Pins`, `Monthly Reach`, `Pause/Resume`, `Sync Now`, no `Next Sweep`/`My Accounts`/Catalog Explorer)
 * - Domains 1-click `+ Watchlist` (domain & creator) + `External Domains` vs `Linkless` filter (100% external platforms preserved)
 * - Pin Dossier Calm Slate Monochrome + 1-click `+ Watchlist` (pin, creator, domain)
 * - Radar Alpine VM Proxy audit
 * - `app-sidebar.mjs` distinct 8-route `activeNav` highlighting + `<a href="#main-content">` skip-to-content link
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getWatchlistPageHtml } from '../../src/ui/watchlist/index.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';
import { getRadarPageHtml } from '../../src/ui/radar/index.mjs';
import { getPinDetailPageHtml } from '../../src/ui/pin-details/index.mjs';
import { renderAppSidebar } from '../../src/ui/app-sidebar.mjs';
import { renderCreatorVisualFeedModal } from '../../src/ui/shared/creator-visual-feed-modal.mjs';
import { listWatchlist } from '../../src/modules/workspaces/watchlist-service.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { getTrackedPinsForCreator } from '../../src/modules/creators/tracked-pins-service.mjs';
import { getTopDestinationUrlPins } from '../../src/modules/creators/creator-top-urls.mjs';
import { searchMultiEntityAutocomplete } from '../../src/modules/search/autocomplete-service.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './ui-shell-alpine-audit.mjs';

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

export async function runPhase4CStudiosBehavioralTests() {
  const cmdCode = getClientJsAsset('command-palette').code;

  // 1. Watchlist V6: 3-tab controls, Total audience + Impressions + Activity (Next Sweep / Sweep Mode / My Accounts retired), Pause/Resume, Sync Now (202 & 503), Alpine VM Proxy
  const wlHtml = getWatchlistPageHtml();
  assert.ok(wlHtml.includes('Creators') && wlHtml.includes('Domains') && wlHtml.includes('Pins'), 'Watchlist must render 3-tab directory');
  assert.ok(wlHtml.includes('Total audience') && wlHtml.includes('Impressions') && wlHtml.includes('Total Pins') && wlHtml.includes('Boards') && wlHtml.includes('Activity'), 'Watchlist must render V6 creator table columns');
  assert.equal(/\bNext Sweep\b/i.test(wlHtml), false, 'Watchlist must retire dedicated Next Sweep column');
  assert.equal(/\bSweep Mode\b/i.test(wlHtml), false, 'Watchlist must retire dedicated Sweep Mode column');
  assert.equal(/\bMy Accounts\b/i.test(wlHtml), false, 'Watchlist must not include My Accounts sub-tab');
  assert.equal(/Catalog Explorer/i.test(wlHtml), false, 'Watchlist must delete legacy inline Catalog Explorer');

  const wlReqs = [];
  let wlSyncStatus = 202;
  const wlRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('watchlist').code,
    factoryExpr: 'window.watchlistApp()',
    pathname: '/watchlist',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      wlReqs.push({ url: u, method, body });
      if (u.startsWith('/api/watchlist/') && method === 'PATCH') {
        return makeJsonRes({ success: true, item: { id: 10, is_paused: Boolean(body?.is_paused), next_sweep_at: null } });
      }
      if ((u === '/api/watchlist/10/sync' || u === '/api/creators/dispatch-crawl') && method === 'POST') {
        if (wlSyncStatus === 503) return makeJsonRes({ success: false, error: 'GITHUB_TOKEN_MISSING' }, 503);
        return makeJsonRes({ success: true, queued: true, dispatched: true }, 202);
      }
      return makeJsonRes({ success: true, items: [], counts: { all: 0, creator: 0, domain: 0, pin: 0 } });
    }
  });
  const wlApp = wlRig.appInstance;
  assertAlpineTemplateBindings({
    html: wlHtml,
    appInstance: wlApp,
    win: wlRig.win,
    doc: wlRig.doc,
    storage: wlRig.storage,
    extraScopes: [wlRig.wsSwitcherApp, wlRig.cmdPaletteApp],
    label: 'watchlist-ui (phase4c)'
  });

  assert.equal(wlApp.formatNextSweep({ sweep_mode: 'metrics_only', is_paused: false, next_sweep_at: '2026-12-10T00:00:00Z' }), '—');
  assert.equal(wlApp.formatNextSweep({ sweep_mode: 'full_sweep', is_paused: true, next_sweep_at: '2026-12-10T00:00:00Z' }), '—');
  assert.equal(wlApp.formatNextSweep({ sweep_mode: 'full_sweep', is_paused: false, next_sweep_at: '2026-12-10T00:00:00Z' }), '2026-12-10');
  assert.equal(wlApp.formatVelocityPill(null), '—');
  assert.equal(wlApp.formatVelocityPill(0), '0/d');

  const wlItem = { id: 10, entity_type: 'creator', entity_key: 'bakerypro', sweep_mode: 'full_sweep', is_paused: false };
  await wlApp.togglePauseCreator(wlItem);
  assert.equal(wlItem.is_paused, true);
  assert.ok(wlReqs.some((r) => r.url === '/api/watchlist/10' && r.method === 'PATCH' && r.body?.is_paused === true));
  await wlApp.togglePauseCreator(wlItem);
  assert.equal(wlItem.is_paused, false);

  await wlApp.syncCreatorFullCatalog(wlItem);
  assert.ok(wlReqs.some((r) => r.url === '/api/watchlist/10/sync' && r.body?.username === 'bakerypro' && r.body?.crawl_mode === 'full_sweep'));
  assert.equal(wlApp.syncingCreatorKeys.bakerypro, false);
  wlSyncStatus = 503;
  await wlApp.syncCreatorFullCatalog(wlItem);
  assert.equal(wlApp.syncingCreatorKeys.bakerypro, false, '503 GITHUB_TOKEN_MISSING must clear syncingCreatorKeys cleanly');

  // 2. Domains Studio: Alpine VM Proxy + 1-click + Watchlist + External Domains vs Linkless filter (preserving youtube/amazon/etsy/tiktok)
  const domHtml = getDomainsPageHtml();
  const domDetailHtml = getDomainsPageHtml('example.com');
  assert.ok(domHtml.includes('External Domains') && domHtml.includes('Linkless'), 'Domains Studio must expose External Domains & Linkless filters');

  const domReqs = [];
  const domRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('domains').code,
    factoryExpr: 'domainsApp()',
    pathname: '/domains',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      domReqs.push({ url: u, method, body });
      return makeJsonRes({ success: true, domains: [], items: [] });
    }
  });
  const domApp = domRig.appInstance;
  assertAlpineTemplateBindings({
    html: domHtml,
    appInstance: domApp,
    win: domRig.win,
    doc: domRig.doc,
    storage: domRig.storage,
    extraScopes: [domRig.wsSwitcherApp, domRig.cmdPaletteApp],
    label: 'domains-ui (phase4c)'
  });
  assertAlpineTemplateBindings({
    html: domDetailHtml,
    appInstance: domApp,
    win: domRig.win,
    doc: domRig.doc,
    storage: domRig.storage,
    extraScopes: [domRig.wsSwitcherApp, domRig.cmdPaletteApp],
    label: 'domains-ui (dossier phase4c)'
  });

  domApp.domains = [
    { domain: 'youtube.com' },
    { domain: 'amazon.com' },
    { domain: 'etsy.com' },
    { domain: 'tiktok.com' },
    { domain: 'Uploaded by user' }
  ];
  domApp.domainTypeFilter = 'external';
  assert.deepEqual(
    Array.from(domApp.visibleDomains(), (d) => d.domain),
    ['youtube.com', 'amazon.com', 'etsy.com', 'tiktok.com'],
    'External Domains filter must preserve 100% of external platforms while hiding linkless organic pins'
  );
  domApp.domainTypeFilter = 'linkless';
  assert.deepEqual(Array.from(domApp.visibleDomains(), (d) => d.domain), ['Uploaded by user']);

  domApp.watchlistDomains = new Set();
  await domApp.toggleWatchlistDomain('Uploaded by user');
  assert.equal(domReqs.some((r) => r.url.startsWith('/api/watchlist') && r.method === 'POST'), false, 'Organic placeholder must never be watchlisted');

  await domApp.toggleWatchlistDomain('etsy.com');
  assert.equal(domApp.isDomainWatchlisted('etsy.com'), true);
  assert.ok(domReqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.entity_type === 'domain' && r.body?.entity_key === 'etsy.com'));
  await domApp.toggleWatchlistDomain('etsy.com');
  assert.equal(domApp.isDomainWatchlisted('etsy.com'), false);
  assert.ok(domReqs.some((r) => r.url === '/api/watchlist?entity_type=domain&entity_key=etsy.com' && r.method === 'DELETE'));

  await domApp.toggleWatchlistCreator('@TopCreator');
  assert.equal(domApp.isCreatorWatchlisted('topcreator'), true);
  assert.ok(domReqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.entity_type === 'creator' && r.body?.entity_key === 'topcreator' && r.body?.sweep_mode === 'metrics_only'));

  // 3. Pin Dossier: Calm Slate Monochrome + Alpine VM Proxy + 1-click + Watchlist (pin, creator, domain)
  const pinHtml = getPinDetailPageHtml('1098245059167667976');
  assert.equal(/Live Deep Sync/i.test(pinHtml), false, 'Pin Dossier must remove legacy red Live Deep Sync CTA');
  assert.equal(/Native VPS PostgreSQL SSOT/i.test(pinHtml), false, 'Pin Dossier must remove internal infra jargon');

  const pinReqs = [];
  const pinRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('pin-details').code,
    factoryExpr: "window.pinDetailApp('1098245059167667976')",
    pathname: '/pin/1098245059167667976',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      pinReqs.push({ url: u, method, body });
      if (u.startsWith('/api/pins/1098245059167667976')) {
        return makeJsonRes({
          success: true,
          pin_id: '1098245059167667976',
          focused_keyword_id: null,
          watchlist: { is_watchlisted: true, item_id: 55 },
          creative: {
            title: 'Artisan Bread',
            destination_url: 'https://bakerypro.com/bread',
            clean_domain: 'bakerypro.com',
            is_linkless: false,
            url_global_saves: 420,
            save_count: 140,
            repin_count: 30
          },
          seo: {},
          creator_summary: {
            username: 'artisan_baker',
            is_owned: true,
            is_watchlisted: true,
            watchlist_status: 'full_sweep'
          },
          domain_summary: {
            domain: 'bakerypro.com',
            display_label: 'bakerypro.com',
            is_linkless: false,
            is_watchlisted: true
          },
          dual_serp: { ranking_keywords: [] },
          trajectory: { order: 'desc', is_day1_baseline: false, anchor_date: '2026-12-01', daily_rows: [] },
          related_pins: { seed_status: 'not_seeded', nodes: [], reverse_edges: [] },
          campaigns: [],
          newborn_context: null
        });
      }
      return makeJsonRes({ success: true, item: { id: 55 } });
    }
  });
  const pinApp = pinRig.appInstance;
  assertAlpineTemplateBindings({
    html: pinHtml,
    appInstance: pinApp,
    win: pinRig.win,
    doc: pinRig.doc,
    storage: pinRig.storage,
    extraScopes: [pinRig.wsSwitcherApp, pinRig.cmdPaletteApp],
    label: 'pin-details-ui (phase4c)'
  });

  pinApp.isWatchlisted = false;
  pinApp.watchlistItemId = null;
  await pinApp.savePinToWatchlist();
  assert.equal(pinApp.isWatchlisted, true);
  assert.ok(pinReqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.entity_type === 'pin' && r.body?.entity_key === '1098245059167667976'));

  pinApp.isCreatorWatchlisted = false;
  await pinApp.toggleCreatorWatchlist('@artisan_baker');
  assert.equal(pinApp.isCreatorWatchlisted, true);
  assert.ok(pinReqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.entity_type === 'creator' && r.body?.entity_key === 'artisan_baker'));

  pinApp.isDomainWatchlisted = false;
  await pinApp.toggleDomainWatchlist('bakerypro.com');
  assert.equal(pinApp.isDomainWatchlisted, true);
  assert.ok(pinReqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.entity_type === 'domain' && r.body?.entity_key === 'bakerypro.com'));

  pinReqs.length = 0;
  pinApp.isWatchlisted = false;
  pinApp.isCreatorWatchlisted = false;
  pinApp.isDomainWatchlisted = false;
  await pinApp.loadDossier();
  assert.equal(pinApp.isWatchlisted, true, 'loadDossier must hydrate pin watchlist state from unified payload');
  assert.equal(pinApp.isCreatorWatchlisted, true, 'loadDossier must hydrate creator watchlist state from unified payload');
  assert.equal(pinApp.isDomainWatchlisted, true, 'loadDossier must hydrate domain watchlist state from unified payload');
  assert.equal(pinApp.dossier?.creative?.url_global_saves, 420, 'loadDossier must hydrate DB-backed url_global_saves directly');
  assert.equal(pinReqs.some((r) => r.url.startsWith('/api/watchlist')), false, 'Pin Dossier must NOT fire /api/watchlist?limit=500 waterfall');
  assert.equal(pinReqs.some((r) => r.url.startsWith('/api/urls/global-saves')), false, 'Pin Dossier must skip /api/urls/global-saves when DB url_global_saves is present');

  // 4. Radar Alpine VM Proxy audit + pinGain repin-only breakout + organic domain guard
  const radarHtml = getRadarPageHtml('pulse', '42');
  const radarRig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('radar').code,
    factoryExpr: 'window.radarApp()',
    pathname: '/radar',
    pageData: { initialTab: 'pulse', folderId: '42' }
  });
  const radarApp = radarRig.appInstance;
  assert.equal(radarApp.pinGain({ daily_save_velocity: 0, delta_repins_24h: 25, effective_24h_gain: 25 }), 25, 'Radar pinGain must surface repin-only effective_24h_gain');
  assert.equal(radarApp.fmtSigned(0.4), '0', 'Radar fmtSigned(0.4) must render 0, never +0');
  assert.equal(radarApp.isOrganicDomain('uploaded by user'), true, 'Radar must guard organic placeholder domains from watchlist');
  assert.equal(radarApp.isOrganicDomain('damndelicious.net'), false);
  assert.equal(wlApp.formatVelocityPill(0.4), '0/d', 'Watchlist formatVelocityPill(0.4) must render 0/d, never +0/d');
  assertAlpineTemplateBindings({
    html: radarHtml,
    appInstance: radarApp,
    win: radarRig.win,
    doc: radarRig.doc,
    storage: radarRig.storage,
    extraScopes: [radarRig.wsSwitcherApp, radarRig.cmdPaletteApp],
    label: 'radar-ui (phase4c)'
  });

  // 5. App Sidebar: distinct activeNav highlighting across all 8 primary nav items + skip-to-content link
  const primaryNavKeys = ['radar', 'discover', 'campaigns', 'watchlist', 'creators', 'keywords', 'domains', 'settings'];
  for (const key of primaryNavKeys) {
    const sidebarHtml = renderAppSidebar({ activeNav: key });
    assert.ok(sidebarHtml.includes('href="#main-content"'), `Sidebar (${key}) must include skip-to-content link to #main-content`);
    const currentMatches = [...sidebarHtml.matchAll(/data-nav-key="([a-z-]+)"\s+aria-current="page"/g)].map((m) => m[1]);
    assert.ok(currentMatches.length >= 1, `Sidebar (${key}) must mark active nav with aria-current="page"`);
    assert.ok(currentMatches.every((k) => k === key), `Sidebar (${key}) must ONLY highlight "${key}", saw [${currentMatches.join(', ')}]`);
  }

  // 6. Stage 2 & Phase E2 Closure Regressions: /creators/@handle SSR 200, Unified Quick Peek modal guards, Watchlist 24h growth,
  //    NULL velocity preservation on tracked-pins & all-pins, Power Filter SQL parity, & top-urls/pins ecosystem scope
  const qpfDash = renderCreatorVisualFeedModal({ variant: 'dashboard' });
  const qpfFold = renderCreatorVisualFeedModal({ variant: 'folders' });
  assert.ok(qpfDash.includes('image_small_url') && qpfDash.includes('safeImg('), 'Quick Peek must fallback to image_small_url and guard :src with safeImg');
  assert.ok(qpfFold.includes('safeImg(') && qpfFold.includes('created_at_pinterest || p.created_at'), 'Quick Peek folders variant must guard :src and fallback pin dates');
  for (const [vName, html] of [['dashboard', qpfDash], ['folders', qpfFold]]) {
    assert.ok(html.includes('x-if="p.in_workspace_db === true"'), `Quick Peek (${vName}) must gate /pin/:id Dossier link on p.in_workspace_db === true`);
    assert.ok(html.includes('Live Preview'), `Quick Peek (${vName}) must render muted Live Preview fallback when pin is not in workspace DB`);
    assert.ok(html.includes(':alt="decodeText(p.title || \'Pin\')"'), `Quick Peek (${vName}) must render accessible :alt on pin images`);
    assert.ok(html.includes('boardFeedModalTitle'), `Quick Peek (${vName}) must support optional board title header`);
  }

  const routeApp = makeTestApp({ sql: createMockSql(() => []) });
  try {
    for (const u of ['/creators/@damndelicious', '/creators/damndelicious', '/creators/@damndelicious/pins']) {
      const r = await routeApp.inject({ method: 'GET', url: u, headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(r.statusCode, 200, `GET ${u} must return 200 OK`);
      assert.ok(/data-nav-key="creators"\s+aria-current="page"/.test(r.body), `GET ${u} must highlight Creators nav`);
    }
  } finally {
    await routeApp.close();
  }

  const wlSql = createMockSql((q) => {
    if (q.includes('FROM workspace_watchlist w') && q.includes('delta_reach_24h')) {
      return [{ id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'damndelicious', sweep_mode: 'full_sweep', is_paused: false, creator_delta_reach_24h: 12500, creator_delta_views_24h: 4000 }];
    }
    return [];
  });
  const wlRes = await listWatchlist(wlSql, { workspaceId: 1 });
  assert.equal(wlRes.items[0]?.creator_delta_reach_24h, 12500, 'listWatchlist must select and return creator_delta_reach_24h');

  const nullTrackedSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') || q.includes('FROM public.competitor_profiles')) return [{ id: 2, username: 'damndelicious' }];
    if (q.includes('COUNT(*)::int AS total')) return [{ total: 1 }];
    if (q.includes('FROM public.workspace_creator_tracked_pins t')) {
      return [{ pin_id: '100000000000099', daily_save_velocity: 12, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null }];
    }
    return [];
  });
  const trackedRes = await getTrackedPinsForCreator(nullTrackedSql, { workspaceId: 1, competitorId: 2 });
  assert.equal(trackedRes.items[0]?.delta_saves_24h, null, 'tracked-pins must preserve NULL delta_saves_24h so daily_save_velocity is not clobbered');
  assert.equal(trackedRes.items[0]?.daily_save_velocity, 12);

  const allPinsSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('id =')) return [{ id: 2, username: 'damndelicious', website_url: 'https://damndelicious.net', has_full_sweep: true }];
    if (q.includes('WITH direct_pins AS')) {
      return [{ pin_id: '100000000000100', title: 'Sourdough', velocity: null, delta_saves_24h: null, is_linkless: false, full_count: 1 }];
    }
    return [];
  });
  const allPinsRes = await listCompetitorAccountPins(allPinsSql, 2, {
    workspaceId: 1, min_age_days: 7, max_age_days: 30, min_repins: 5, min_velocity: 2, link_filter: 'linked', board: 'Bread', board_id: 'b_1', q: 'sourdough'
  });
  assert.equal(allPinsRes.pins[0]?.velocity, null, 'all-pins must preserve NULL velocity for unhydrated pins');
  const mainAllPinsCall = allPinsSql.calls.find((c) => c.sql.includes('AS full_count') && c.sql.includes('FROM filtered'));
  assert.ok(mainAllPinsCall && mainAllPinsCall.sql.includes('make_interval') && mainAllPinsCall.sql.includes('e.is_linkless') && mainAllPinsCall.sql.includes('LOWER(TRIM(e.board_name))'), 'all-pins SQL must apply Power Filters and board_name fallback');

  const topUrlPinsSql = createMockSql((q) => {
    if (q.includes('SELECT id FROM competitor_profiles')) return [{ id: 2 }];
    if (q.includes('SELECT username, website_url FROM competitor_profiles')) return [{ username: 'damndelicious', website_url: 'https://damndelicious.net' }];
    return [];
  });
  await getTopDestinationUrlPins(topUrlPinsSql, 2, { workspaceId: 1, slug: '/best-bread', scope: 'ecosystem' });
  const drillCall = topUrlPinsSql.calls.find((c) => c.sql.includes('WITH matched AS'));
  assert.ok(drillCall && drillCall.sql.includes("IN ('ecosystem', 'curators')"), 'top-urls/pins must honor ecosystem/curators scope');

  const acSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles')) {
      return [{ id: 2, username: 'radar', display_name: 'Radar Creator', monthly_reach: 12000, follower_count: 800 }];
    }
    return q.includes('FROM keyword_folders kf')
      ? [{ id: 5, name: 'Chicken Dinner', color: '#475569', icon: 'folder', keyword_count: 3 }]
      : [];
  });
  const acOut = await searchMultiEntityAutocomplete(acSql, { query: 'radar', types: 'folders,creators', workspaceId: 1 });
  assert.equal(acOut.entities.folders[0]?.url, '/campaigns/5', 'Autocomplete campaigns must link to /campaigns/:id');
  assert.equal(acOut.entities.creators[0]?.url, '/creators/@radar', 'Autocomplete creators must link to /creators/@username');
}
