/**
 * tests/helpers/phase4c-dashboard-behavioral-tests.mjs
 *
 * Phase 4C behavioral & Alpine VM Proxy coverage for Calm Creators Radar
 * & Account Studio (`dashboardApp`, `src/ui/dashboard/**`):
 * - Calm Creators Radar: 3 filters only, default sort `24h Audience Gain ↓`,
 *   0 legacy `My Accounts`/`GHA 20-Runner`/`/api/creators/rules` calls
 * - Account Studio Power Filter: `mode: 'filter'` + `mode: 'ids'` to
 *   `POST /api/creators/tracked-pins/bulk`, conditional `Website Links`,
 *   `Boards Intelligence`, and `—` on `NULL` velocity (`0/d` on zero)
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getDashboardHtml } from '../../src/ui/dashboard/index.mjs';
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

export async function runPhase4CDashboardBehavioralTests() {
  const cmdCode = getClientJsAsset('command-palette').code;
  const dashCode = getClientJsAsset('dashboard').code;
  const dashHtml = getDashboardHtml();
  const dashFolderHtml = getDashboardHtml('42');

  // 1. Calm Creators Radar HTML + bundle hygiene (no legacy My Accounts / GHA 20-Runner / retired /api/creators/rules / legacy wrappers)
  const combinedDash = dashHtml + '\n' + dashCode;
  assert.equal(/\/api\/creators\/(?:rules|settings|re-evaluate)\b/i.test(combinedDash), false, 'dashboard must not call retired /api/creators/{rules,settings,re-evaluate}');
  assert.equal(/\bMy Accounts\b/i.test(combinedDash), false, 'dashboard must purge legacy My Accounts filter');
  assert.equal(/GHA 20-Runner/i.test(combinedDash), false, 'dashboard must purge legacy GHA 20-Runner modal');
  for (const legacyTok of ['all_creators', 'linked_creators', 'discovered_creators', 'setActiveCreatorWatchlistMode']) {
    assert.equal(combinedDash.includes(legacyTok), false, `dashboard must purge legacy token ${legacyTok}`);
  }
  assert.ok(dashHtml.includes('All Creators') && dashHtml.includes('24h Surges') && dashHtml.includes('Watchlisted'), 'Calm Creators Radar must render all 3 monochrome filters');
  assert.ok(dashFolderHtml.includes('All Roles') && dashFolderHtml.includes('All Surfaces') && dashFolderHtml.includes('Saved By'), 'Campaign Creators must expose role and 5-surface filters');
  assert.ok(dashHtml.includes('id="creator-tab-top_urls"') && dashHtml.includes('externalUrlsCount'), 'Account Studio must always render Website Links tab with externalUrlsCount badge');
  assert.equal(dashHtml.includes('x-show="externalUrlsCount > 0"'), false, 'Phase 3A: Website Links tab must never hide via x-show="externalUrlsCount > 0"');

  // 2. Live VM instantiation & Alpine Proxy binding audit
  const requests = [];
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: dashCode,
    factoryExpr: 'dashboardApp()',
    pathname: '/creators',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });

      if (u.startsWith('/api/creators/tracked-pins/bulk') && method === 'POST') {
        return makeJsonRes({ success: true, enrolled_count: body?.mode === 'filter' ? 14 : (body?.pin_ids?.length || 0) });
      }
      if (u.startsWith('/api/creators/tracked-pins') && method === 'GET') {
        return makeJsonRes({ success: true, total: 14, items: [{ pin_id: '100000000000001', title: 'Tracked Pin' }] });
      }
      if (u.startsWith('/api/creators/all-pins') && method === 'GET') {
        return makeJsonRes({
          success: true,
          total: 25,
          catalog_total: 25,
          page: 1,
          total_pages: 1,
          pins: [
            { pin_id: '100000000000001', title: 'Sourdough', save_count: 300, repin_count: 50, velocity: 12 },
            { pin_id: '100000000000002', title: 'Brioche', save_count: 120, repin_count: 20, velocity: null }
          ]
        });
      }
      if (u.startsWith('/api/creators/top-urls/pins') && method === 'GET') {
        return makeJsonRes({ success: true, pins: [{ pin_id: '100000000000001', title: 'Sourdough' }] });
      }
      if (u.startsWith('/api/creators/top-urls') && method === 'GET') {
        return makeJsonRes({
          success: true,
          total: 1,
          page: 1,
          total_pages: 1,
          urls: [{ clean_slug: '/best-bread', domain: 'bakerypro.com', pin_count: 6, total_saves: 1500, velocity_24h: 18 }]
        });
      }
      if (u.startsWith('/api/creators/boards') && method === 'GET') {
        return makeJsonRes({
          success: true,
          boards: [{ board_id: 'b_901', name: 'Artisan Breads', pin_count: 42, section_count: 2, total_saves: 9000, saves_gain_last_sweep: 450 }]
        });
      }
      if (u === '/api/creators/dispatch-crawl' && method === 'POST') {
        return makeJsonRes({ success: true, accepted: true, queued: true }, 202);
      }
      if (u.startsWith('/api/folders/10/creators') && method === 'GET' && u.includes('format=csv')) {
        return new Response('Creator,Total audience,24h Gain,Impressions,24h Delta,Total Pins,Total Boards,Last Pin (UTC),Domain\n@auto_pin,0,0,0,0,—,—,—,\n', {
          status: 200,
          headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="campaign_10_creators_2026-12-24.csv"' }
        });
      }
      if (u.startsWith('/api/folders/10/creators') && method === 'GET') {
        return makeJsonRes({
          success: true, folder_id: 10, auto_track_serp_creators: false, vault_scope: 'high_signal',
          creators: [
            { id: 'serp_auto_pin', competitor_id: null, username: 'auto_pin', campaign_pins_count: 4, is_origin_creator: true, is_saved_by_pinner: false, is_linked: false, auto_discovered: true, total_pins: null, total_boards: null }
          ],
          pagination: { page: 1, limit: 10, total: 1, total_pages: 1 },
          totals: { total_creators: 1, combined_audience: 0, combined_impressions: 0, combined_pins: 0, avg_pinning_cadence: 0 }
        });
      }
      if (u === '/api/folders/10/creators' && method === 'POST') {
        return makeJsonRes({ success: true, is_tracked: false, auto_discovered: true });
      }
      if (u.startsWith('/api/watchlist') && method === 'POST') {
        return makeJsonRes({ success: true, item: { id: 88, entity_key: body?.entity_key, sweep_mode: body?.sweep_mode || 'metrics_only', is_paused: false } });
      }
      if (u.startsWith('/api/watchlist/88') && method === 'PATCH') {
        return makeJsonRes({ success: true, item: { id: 88, sweep_mode: body?.sweep_mode || 'full_sweep', is_paused: false } });
      }
      if (u.startsWith('/api/watchlist') && method === 'DELETE') {
        return makeJsonRes({ success: true });
      }
      return makeJsonRes({ success: true, items: [] });
    }
  });

  const app = rig.appInstance;

  // 3. Calm Creators Radar: default sort 24h Audience Gain ↓ + 3 filters only (verified BEFORE Alpine handler evaluation)
  assert.equal(app.competitorSort, 'gain_24h_desc', 'Default Creators Radar sort must be gain_24h_desc (24h Audience Gain ↓)');
  assert.equal(app.competitorFilter, 'all');

  assertAlpineTemplateBindings({
    html: dashHtml,
    appInstance: app,
    win: rig.win,
    doc: rig.doc,
    storage: rig.storage,
    extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
    label: 'dashboard-ui (phase4c)'
  });
  assertAlpineTemplateBindings({
    html: dashFolderHtml,
    appInstance: app,
    win: rig.win,
    doc: rig.doc,
    storage: rig.storage,
    extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
    label: 'dashboard-ui (folder-scoped phase4c)'
  });

  assert.equal('filteredCompetitors' in app, false, 'PR #43: client-side filteredCompetitors must be replaced by server SQL pagination');
  requests.length = 0;
  await app.setCompetitorSort('gain_24h_desc');
  await app.setCompetitorFilter('surges');
  await app.setCompetitorFilter('watchlisted');
  await app.setCompetitorFilter('all');
  const creatorReqs = requests.filter((r) => r.url.startsWith('/api/creators?'));
  assert.ok(creatorReqs.some((r) => r.url.includes('sort=gain_24h_desc')), 'setCompetitorSort must query /api/creators with sort=gain_24h_desc');
  assert.ok(creatorReqs.some((r) => r.url.includes('filter=surges')), 'setCompetitorFilter(surges) must forward filter=surges to /api/creators');
  assert.ok(creatorReqs.some((r) => r.url.includes('filter=watchlisted')), 'setCompetitorFilter(watchlisted) must forward filter=watchlisted to /api/creators');

  // 4. Honest NULL velocity, fractional-zero rounding, whitespace & safeImg checks
  assert.equal(app.formatVelocity(null), '—', 'NULL velocity must render em-dash');
  assert.equal(app.formatVelocity(undefined), '—', 'undefined velocity must render em-dash');
  assert.equal(app.formatVelocity('   '), '—', 'whitespace velocity must render em-dash');
  assert.equal(app.formatVelocity(0), '0/d', 'Hydrated zero velocity must render 0/d, never +0/d');
  assert.equal(app.formatVelocity(0.04), '0/d', 'Sub-0.05 velocity must render 0/d, never +0.0/d');
  assert.equal(app.formatVelocity(14), '+14/d');
  assert.equal(app.formatDelta(null), '—', 'NULL delta must render em-dash');
  assert.equal(app.formatDelta('   '), '—', 'whitespace delta must render em-dash');
  assert.equal(app.formatDelta(0), '0');
  assert.equal(app.formatDelta(0.4), '0', 'Sub-0.5 delta must render 0, never +0');
  assert.equal(app.formatDelta(250), '+250');
  assert.equal(app.safeImg('javascript:alert(1)'), '', 'safeImg must reject javascript: URLs');
  assert.equal(app.safeImg('data:text/html,<script>alert(1)</script>'), '', 'safeImg must reject data:text/html URLs');
  assert.equal(app.safeImg('//evil.com/x.jpg'), '', 'safeImg must reject protocol-relative URLs');
  assert.equal(app.safeImg('https://i.pinimg.com/236x/a.jpg'), 'https://i.pinimg.com/236x/a.jpg');
  assert.equal(rig.win.PAE.formatNumber(-0), '0', 'PAE.formatNumber(-0) must render 0, never -0');
  assert.equal(rig.win.PAE.formatVelocity(0.04), '0/d', 'PAE.formatVelocity(0.04) must render 0/d');
  assert.equal(rig.win.PAE.formatVelocity('   '), '—', 'PAE.formatVelocity whitespace must render em-dash');

  // 5. Account Studio: Watchlist toggle + mode switch, Boards Intelligence, always-visible Website Links, Power Filter bulk tracking (filter + ids)
  app.activeCreator = { id: 2, username: 'rocket_baker', total_boards: 0 };
  app.activeCreatorDetail = { top_urls_count: 0 };
  assert.equal(app.externalUrlsCount, 0, 'Website Links badge reports 0 when externalUrlsCount === 0 while tab remains visible');

  assert.equal(app.setActiveCreatorWatchlistMode, undefined, 'Dead setActiveCreatorWatchlistMode must be purged');
  await app.toggleCreatorWatchlist('rocket_baker');
  assert.equal(app.isCreatorWatchlisted('rocket_baker'), true);
  app.confirmAction = async () => true;
  await app.dispatchCreatorCrawlScope('full_sweep', { upgrade_to_full_sweep: true });
  assert.ok(requests.some((r) => r.url === '/api/creators/dispatch-crawl' && r.method === 'POST' && r.body?.crawl_mode === 'full_sweep'));

  // Campaign Creators: clean wire, role/surface filters, honest null -> em-dash CSV, dismissal & bus event
  const busEvents = [];
  rig.win.dispatchEvent = (ev) => { if (ev?.type === 'pae:campaign-counts-updated') busEvents.push(ev.detail); };
  app.scopedFolderId = '10';
  await app.setCampaignCreatorFilter('role', 'origin');
  await app.setCampaignCreatorFilter('surface', 'newborn');
  assert.ok(requests.some((r) => r.url.includes('/api/folders/10/creators?') && r.url.includes('role=origin') && r.url.includes('surface=newborn')));
  assert.equal(app.folderAutoDiscoverCreators, false);
  const exportedOk = await app.exportCompetitorsCsv();
  assert.equal(exportedOk, true, 'Campaign CSV export must stream from server endpoint');
  assert.ok(requests.some((r) => r.url.includes('/api/folders/10/creators?') && r.url.includes('format=csv') && r.url.includes('role=origin') && r.url.includes('surface=newborn')),
    'Campaign CSV export must pass active role/surface filters to server ?format=csv');
  await app.deleteCompetitor(app.competitors[0]);
  assert.ok(requests.some((r) => r.url === '/api/folders/10/creators' && r.method === 'POST' && r.body?.username === 'auto_pin' && r.body?.tracked === false));
  assert.ok(busEvents.some((e) => String(e.folder_id) === '10'), 'Campaign creator dismissal must emit pae:campaign-counts-updated');
  app.scopedFolderId = '';

  await app.fetchCreatorBoards(app.activeCreator, true);
  assert.equal(app.activeCreatorBoards.length, 1);
  assert.equal(app.activeCreatorBoards[0].board_id, 'b_901');

  await app.fetchCreatorTopUrls();
  assert.equal(app.externalUrlsCount, 1, 'Website Links tab must surface once externalUrlsCount > 0');
  await app.toggleUrlPinsPreview(app.activeCreatorTopUrls[0]);
  assert.ok(requests.some((r) => r.url.startsWith('/api/creators/top-urls/pins') && r.url.includes('slug=%2Fbest-bread')));
  assert.equal(app.expandedUrlPins.length, 1);

  // Power Filter mode: 'filter' + server-side all-pins query forwarding
  app.pinFilterMinSaves = '50';
  app.pinFilterMinRepins = '10';
  app.pinFilterMinVelocity = '2.5';
  app.pinFilterLinkState = 'linked';
  app.creatorAllPinBoard = 'Artisan Breads';
  app.creatorAllPinSearch = 'sourdough';
  app.applyPinAgePreset(30);
  await app.fetchCreatorAllPins();
  const allPinsReq = [...requests].reverse().find((r) => r.url.startsWith('/api/creators/all-pins?'));
  assert.ok(allPinsReq, 'fetchCreatorAllPins must request /api/creators/all-pins');
  assert.ok(allPinsReq.url.includes('max_age_days=30'), 'all-pins must forward max_age_days');
  assert.ok(allPinsReq.url.includes('min_saves=50'), 'all-pins must forward min_saves');
  assert.ok(allPinsReq.url.includes('min_repins=10'), 'all-pins must forward min_repins');
  assert.ok(allPinsReq.url.includes('min_velocity=2.5'), 'all-pins must forward min_velocity');
  assert.ok(allPinsReq.url.includes('link_filter=linked'), 'all-pins must forward link_filter');
  assert.ok(allPinsReq.url.includes('board_id=b_901'), 'all-pins must forward board_id');
  app.selectAllFilteredPins();
  await app.bulkTrackCreatorPins();

  const filterBulkReq = requests.find((r) => r.url === '/api/creators/tracked-pins/bulk' && r.body?.mode === 'filter');
  assert.ok(filterBulkReq, 'bulkTrackCreatorPins in Select All Filtered mode must POST mode: filter');
  assert.equal(filterBulkReq.body.competitor_id, 2);
  assert.equal(filterBulkReq.body.filters.max_age_days, 30);
  assert.equal(filterBulkReq.body.filters.min_saves, 50);
  assert.equal(filterBulkReq.body.filters.min_repins, 10);
  assert.equal(filterBulkReq.body.filters.min_velocity_24h, 2.5);
  assert.equal(filterBulkReq.body.filters.link_state, 'linked');
  assert.equal(filterBulkReq.body.filters.board_id, 'b_901');
  assert.equal(filterBulkReq.body.filters.board, 'Artisan Breads');
  assert.equal(filterBulkReq.body.filters.q, 'sourdough');

  // Power Filter mode: 'ids'
  app.togglePinSelection('100000000000001');
  app.togglePinSelection('100000000000002');
  await app.bulkTrackCreatorPins();
  const idsBulkReq = requests.find((r) => r.url === '/api/creators/tracked-pins/bulk' && r.body?.mode === 'ids');
  assert.ok(idsBulkReq, 'bulkTrackCreatorPins with explicit selection must POST mode: ids');
  assert.deepEqual(idsBulkReq.body.pin_ids, ['100000000000001', '100000000000002']);
}
