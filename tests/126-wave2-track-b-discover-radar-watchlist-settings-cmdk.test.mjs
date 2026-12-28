/**
 * tests/126-wave2-track-b-discover-radar-watchlist-settings-cmdk.test.mjs
 * Wave 2 Track W2-B Lockstep Behavioral Verification (`<= 490 NL`, zero `node:fs`):
 * Discover ([P1-2..4,6,7]), Dossier reach ([P1-5]), Radar ([P1-8],[P2]), Watchlist, Settings ([#14]), Cmd+K ([P1-18]).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { loadPinCreatorProfileRow } from '../src/modules/pins/dossier-provenance-queries.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { buildBreakoutAndSurgeFeeds } from '../src/modules/pulse/pulse-payload-sections.mjs';
import { querySinglePassBreakoutRadar } from '../src/modules/pulse/pulse-single-pass-sql.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => payload,
  text: async () => JSON.stringify(payload)
});

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeStudioRig(assetKey, factoryExpr, pathname, opts = {}) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset(assetKey).code,
    factoryExpr,
    pathname,
    ...opts
  });
}

describe('126.1 — Discover / Newborn ([P1-2], [P1-3], [P1-4], [P1-6], [P1-7])', () => {
  it('aborts in-flight cluster enrichment cleanly on Stop without error toast ([P1-2])', async () => {
    const toasts = [];
    let capturedSignal = null;
    const inflight = makeDeferred();

    const rig = makeStudioRig('newborn', "newbornStudioApp('cluster', '')", '/discover/cluster', {
      fetchImpl: async (url, opts = {}) => {
        if (String(url).includes('/api/newborn/cluster/enrich')) {
          capturedSignal = opts.signal;
          return new Promise((resolve, reject) => {
            if (opts.signal) {
              opts.signal.addEventListener('abort', () => {
                const err = new Error('The operation was aborted.');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            }
            inflight.promise.then(resolve, reject);
          });
        }
        return okJson({ success: true });
      }
    });
    const nb = rig.appInstance;
    rig.win.PAE.toast = (msg, kind) => toasts.push({ msg, kind });
    nb.activeCluster = {
      id: 77, seed_keyword: 'linen curtains', keyword_count: 5, enriched_count: 0,
      remaining_unenriched_count: 5,
      keywords: [{ keyword: 'linen curtains', volume_enriched: false }]
    };

    const runPromise = nb.enrichClusterVolumesNow('direct');
    await Promise.resolve();
    assert.equal(nb.isEnrichingCluster, true);
    assert.ok(capturedSignal, 'Enrich POST must receive an AbortSignal');
    assert.equal(capturedSignal.aborted, false);

    nb.stopEnrichingCluster();
    assert.equal(capturedSignal.aborted, true, 'Stop must abort the in-flight cluster enrich request');
    await runPromise;

    assert.equal(nb.isEnrichingCluster, false);
    assert.equal(nb.enrichStopRequested, false);
    assert.equal(toasts.some((t) => t.kind === 'error'), false, 'AbortError must not trigger an error toast');
  });

  it('merges direct enrichment rows into loaded pages 51+ and forwards active filters/sort on Load More ([P1-3])', async () => {
    const requestedUrls = [];
    const rig = makeStudioRig('newborn', "newbornStudioApp('cluster', '')", '/discover/cluster', {
      fetchImpl: async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.includes('/api/newborn/cluster/enrich')) {
          return okJson({
            success: true,
            cluster: {
              id: 88, seed_keyword: 'ceramic vase', keyword_count: 120, enriched_count: 2,
              remaining_unenriched_count: 118,
              keywords: [
                { keyword: 'kw-1', volume: 19500, volume_enriched: true },
                { keyword: 'kw-2', volume: 8200, volume_enriched: true }
              ],
              pagination: { page: 1, limit: 50, total: 120, total_pages: 3, has_more: true }
            }
          });
        }
        if (u.includes('/api/newborn/clusters/88/keywords')) {
          return okJson({
            success: true, page: 3, limit: 50, total: 120, total_pages: 3, has_more: false,
            keywords: [{ keyword: 'kw-61', volume: 5400, volume_enriched: true }]
          });
        }
        return okJson({ success: true });
      }
    });
    const nb = rig.appInstance;
    const loaded60 = Array.from({ length: 60 }, (_, i) => ({
      keyword: `kw-${i + 1}`, volume: null, volume_enriched: false
    }));
    nb._setActiveCluster({
      id: 88, seed_keyword: 'ceramic vase', keyword_count: 120, enriched_count: 0,
      remaining_unenriched_count: 120, keywords: loaded60,
      pagination: { page: 2, limit: 50, total: 120, total_pages: 3, has_more: true }
    });

    nb.clusterPage = 2;
    await nb.retryClusterVolume('kw-1');
    assert.equal(nb.activeCluster.keywords.length, 60, 'Direct enrich merge must preserve rows 51..60');
    assert.equal(nb.activeCluster.keywords[0].volume, 19500, 'Row 1 must receive updated volume');
    assert.equal(nb.activeCluster.keywords[59].keyword, 'kw-60', 'Row 60 must survive merge');
    assert.equal(nb.clusterPage, 2, 'clusterPage must stay at page 2');
    assert.equal(nb.activeCluster.pagination.has_more, true);

    Object.assign(nb.clusterFilters, { q: 'vase', source: 'trends', taxonomyOnly: true, minVolume: 1000, sort: 'volume', sortDir: 'asc' });
    await nb.fetchClusterKeywordsPage(3);
    const moreUrl = requestedUrls.find((u) => u.includes('/api/newborn/clusters/88/keywords'));
    assert.ok(moreUrl, 'fetchClusterKeywordsPage must call /keywords endpoint');
    const qp = new URLSearchParams(moreUrl.split('?')[1]);
    assert.deepEqual(
      [qp.get('page'), qp.get('q'), qp.get('source'), qp.get('taxonomy_only'), qp.get('min_volume'), qp.get('sort'), qp.get('sort_dir')],
      ['3', 'vase', 'trends', 'true', '1000', 'volume', 'asc']
    );
  });

  it('clears deleted activeRunId on bulk delete & clearFailedAndEmptyRuns and prunes selectedRunIds ([P1-4])', async () => {
    const candidateCalls = [];
    const rig = makeStudioRig('newborn', "newbornStudioApp('history', '')", '/discover/history', {
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const m = String(opts.method || 'GET').toUpperCase();
        if (u.startsWith('/api/newborn/candidates')) {
          candidateCalls.push(u);
          return okJson({ success: true, candidates: [], total: 0 });
        }
        if (u === '/api/newborn/runs' && m === 'DELETE') {
          const parsed = JSON.parse(opts.body || '{}');
          return okJson({ success: true, deleted_run_ids: parsed.run_ids || [12, 14] });
        }
        if (u.startsWith('/api/newborn/runs')) return okJson({ success: true, runs: [], total: 0 });
        if (u.startsWith('/api/newborn/overview')) return okJson({ success: true, counts: {} });
        return okJson({ success: true });
      }
    });
    const nb = rig.appInstance;
    nb.confirmAction = async () => true;

    nb.activeRunId = 10;
    nb.activeRun = { id: 10, status: 'completed' };
    nb.selectedRunIds = [10, 11];
    await nb.deleteSelectedRuns();
    assert.equal(nb.activeRunId, null);
    assert.equal(nb.activeRun, null);
    assert.equal(candidateCalls.at(-1).includes('run_id='), false, 'Must not query deleted activeRunId');

    nb.activeRunId = 12;
    nb.activeRun = { id: 12, status: 'failed' };
    nb.selectedRunIds = [12, 15];
    nb.runs = [{ id: 12, status: 'failed' }, { id: 14, status: 'completed', candidates_qualified: 0 }, { id: 15, status: 'completed', candidates_qualified: 5 }];
    await nb.clearFailedAndEmptyRuns();
    assert.equal(nb.activeRunId, null);
    assert.deepEqual(Array.from(nb.selectedRunIds), [15], 'Must prune cleared run IDs from selectedRunIds');
    assert.equal(candidateCalls.length, 2, 'clearFailedAndEmptyRuns must reload candidates cleanly');
    assert.equal(candidateCalls.at(-1).includes('run_id='), false);
  });

  it('resolves data.pins.folder_id on Promote + Create New Campaign ([P1-6]) and handles Basket modal overrides ([P1-7])', async () => {
    const busEvents = [];
    const invalidated = [];
    const intakeBodies = [];
    const rig = makeStudioRig('newborn', "newbornStudioApp('results', '')", '/discover', {
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        if (u === '/api/newborn/promote') return okJson({ success: true, pins: { promoted: 1, folder_id: 303 } });
        if (u === '/api/keywords/intake') {
          intakeBodies.push(JSON.parse(opts.body || '{}'));
          return okJson({ success: true, folder_id: 404, folder_created: true });
        }
        if (u.startsWith('/api/folders')) return okJson({ success: true, folders: [{ id: 303, name: 'Brand New' }] });
        if (u.startsWith('/api/newborn/candidates')) return okJson({ success: true, candidates: [], total: 0 });
        return okJson({ success: true });
      }
    });
    const nb = rig.appInstance;
    rig.win.PAE.emitCampaignCountsUpdated = (detail) => busEvents.push(detail);
    rig.win.PAE.invalidateBootstrap = (slice) => invalidated.push(slice);

    nb.promotePinIds = ['900000001111'];
    nb.promoteForm.folderId = '__create_new__';
    nb.promoteForm.newFolderName = 'Brand New';
    await nb.submitPromotePins();
    assert.ok(invalidated.includes('folders'), 'Must invalidate folders bootstrap slice');
    assert.equal(busEvents.at(-1)?.folder_id, 303, 'Must resolve folder_id from data.pins.folder_id');

    nb.workspaceSettings = { default_serp_top_n: 25, execution_mode: 'fleet', extraction_targets: {} };
    nb.addKeywordsToBasket(['minimalist desk']);
    nb.openBasketCampaignModal();
    nb.basketCampaignForm.mode = 'new';
    nb.basketCampaignForm.newName = 'Desk Setup';
    nb.toggleBasketSurface('home_feed');
    await nb.submitBasketToCampaign();
    assert.equal(intakeBodies[0].surfaces.home_feed, true);
    assert.equal('enable_related_pins' in intakeBodies[0], false);
    assert.equal(intakeBodies[0].create_folder.serp_top_n, null, 'Must leave create_folder.serp_top_n null when inheriting workspace default');

    nb.addKeywordsToBasket(['oak desk']);
    nb.openBasketCampaignModal();
    nb.basketCampaignForm.mode = 'new';
    nb.basketCampaignForm.newName = 'Oak Override';
    nb.basketCampaignForm.serpTopN = 40;
    await nb.submitBasketToCampaign();
    assert.equal('related_pins' in intakeBodies[1].surfaces, false);
    assert.equal(intakeBodies[1].create_folder.serp_top_n, 40, 'Explicit serpTopN override must be forwarded');
  });
});

describe('126.2 — Untracked Creator Reach Fallback ([P1-5])', () => {
  it('falls back to workspace-scoped workspace_newborn_pins.metadata in SQL and populates creator_summary.total_audience', async () => {
    const queries = [];
    const mockSql = createMockSql((q) => {
      queries.push(q);
      return [{
        id: 0, username: 'untracked_craft', display_name: null, avatar_url: null, website_url: null, bio: null,
        profile_status: 'active', deleted_at: null, is_watchlisted: false, is_paused: false, watchlist_status: 'not_watched',
        monthly_reach: '420000', delta_reach_24h: null, profile_views: '185000', delta_views_24h: null,
        total_pins: 310, delta_pins_24h: null, total_boards: null, delta_boards_24h: null,
        follower_count: 9400, following_count: null, delta_followers_24h: null,
        workspace_tracked_pins: 0, is_creator_tracked_pin: false, workspace_held_pins: 0,
        pin_saves_velocity_24h: 0, pin_saves_gained_24h: 0, last_synced_at: '2026-12-19T10:00:00.000Z',
        metadata: { effective_creator_username: 'untracked_craft', creator_monthly_reach: 420000 },
        origin_creator_profile: null
      }];
    });

    const prof = await loadPinCreatorProfileRow(mockSql, '900000005555', 3, 3);
    assert.equal(queries.length, 1, 'Must remain a single SQL CTE roundtrip');
    assert.match(queries[0], /newborn_reach_fallback AS/i);
    assert.match(queries[0], /FROM public\.workspace_newborn_pins wnp/i);
    assert.match(queries[0], /wnp\.workspace_id = COALESCE/i, 'Fallback must be workspace-scoped');
    assert.match(queries[0], /creator_monthly_reach/i);

    const dossier = buildUnifiedDossier({
      cleanPinId: '900000005555',
      workspaceId: 3,
      pin: {
        pin_id: '900000005555', title: 'Handmade Ceramic Mug', creator_username: 'untracked_craft',
        pinner_username: 'untracked_craft', save_count: 350, repin_count: 90, is_hydrated: true,
        metadata: { pinner: { username: 'untracked_craft', full_name: 'Untracked Craft' } }
      },
      creatorProfile: prof,
      serpRows: [],
      trajectoryRows: []
    });
    const cs = dossier.creator_summary;
    assert.deepEqual(
      [cs.username, cs.total_audience, cs.impressions, cs.follower_count, cs.total_pins, cs.last_synced_at],
      ['untracked_craft', 420000, 185000, 9400, 310, '2026-12-19T10:00:00.000Z']
    );
    assert.deepEqual(
      [cs.competitor_id, cs.is_owned, cs.saved_by_is_tracked, cs.saved_by_has_creator_studio, cs.has_creator_studio],
      [null, false, false, false, false],
      'Untracked id=0 newborn_reach_fallback must NEVER mark creator owned/tracked or link to /creators/@handle (404)'
    );
  });
});

describe('126.3 — Pulse / Radar Watchlist Hydration & Polish ([P1-8], [P2])', () => {
  it('emits is_watchlisted from pulse SQL/sections, hydrates watchlistKeys on load without extra boot fetch, toggles via DELETE, clamps page, and passes forceRefresh on Retry', async () => {
    const sqlSpy = createMockSql(() => []);
    await querySinglePassBreakoutRadar(sqlSpy, { wid: 2, folderIdNum: null, windowParam: '24h' });
    const sqlText = sqlSpy.calls[0]?.sql || '';
    const afterCreatorAttr = sqlText.slice(sqlText.indexOf('winning_creator_attr'));
    assert.match(afterCreatorAttr, /AS is_watchlisted/i);

    const feeds = buildBreakoutAndSurgeFeeds({
      allActivePins: [
        { pin_id: '8001', title: 'Watched Pin', is_hydrated_int: 1, daily_save_velocity: 40, save_count: 200, is_watchlisted: true },
        { pin_id: '8002', title: 'Unwatched Pin', is_hydrated_int: 1, daily_save_velocity: 30, save_count: 150, is_watchlisted: false }
      ],
      windowParam: '24h'
    });
    assert.equal(feeds.breakoutPinsTop250[0].is_watchlisted, true);
    assert.equal(feeds.breakoutPinsTop250[1].is_watchlisted, false);

    const html = getRadarPageHtml('pulse', '');
    assert.ok(html.includes('@click="loadPulse(true)"'), 'Degraded Retry button must pass forceRefresh=true');

    const calls = [];
    let pinCount = 15;
    const rig = makeStudioRig('radar', 'window.radarApp()', '/radar', {
      pageData: { initialTab: 'pulse', folderId: '' },
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const m = String(opts.method || 'GET').toUpperCase();
        calls.push({ url: u, method: m });
        if (u.startsWith('/api/pulse/')) {
          const breakoutPins = Array.from({ length: pinCount }, (_, i) => ({
            pin_id: String(8001 + i), title: `Pin ${i + 1}`, save_count: 100 + i,
            daily_save_velocity: 20, is_watchlisted: i === 0
          }));
          return okJson({ success: true, breakout_pins: breakoutPins, fresh_rocket_pins: [], vault_surge_pins: [], kpis: {} });
        }
        if (u.startsWith('/api/watchlist') && m === 'DELETE') return okJson({ success: true });
        return okJson({ success: true });
      }
    });
    const app = rig.appInstance;
    await app.init();
    assert.deepEqual(calls.map((c) => c.url), ['/api/pulse/24h'], 'Init must fire strictly 1 /api/pulse/24h call');
    assert.equal(app.isWatched('pin', '8001'), true, 'Already-watched pin must render Watchlisted immediately');
    assert.equal(app.isWatched('pin', '8002'), false);

    await app.toggleWatchlist('pin', '8001', 'Pin 1');
    assert.equal(calls.at(-1).method, 'DELETE', 'Clicking already-watched pin must toggle via DELETE on 1 click');
    assert.equal(app.isWatched('pin', '8001'), false);

    app.currentPage = 2;
    pinCount = 3;
    await app.loadPulse(true);
    assert.equal(app.currentPage, 1, 'currentPage must clamp via PAE.paeClampPage when refresh shrinks list');
    assert.equal(app.isLoading, false);
  });
});

describe('126.4 — Watchlist Sync, Settings Boot TTI ([#14]) & Cmd+K / Switcher ([P1-18])', () => {
  it('clamps Watchlist pages after deletion shrinks list and routes Extract Selected to POST /api/related-pins/extract', async () => {
    const extractCalls = [];
    let itemCount = 12;
    const rig = makeStudioRig('watchlist', 'window.watchlistApp()', '/watchlist', {
      pageData: { initialTab: 'creator' },
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const m = String(opts.method || 'GET').toUpperCase();
        if (u.startsWith('/api/watchlist')) {
          const items = [
            ...Array.from({ length: itemCount }, (_, i) => ({ id: i + 1, entity_type: 'creator', entity_key: `creator_${i + 1}` })),
            ...Array.from({ length: itemCount }, (_, i) => ({ id: 100 + i, entity_type: 'domain', entity_key: `site${i + 1}.example` })),
            ...Array.from({ length: itemCount }, (_, i) => ({ id: 200 + i, entity_type: 'pin', entity_key: String(900000000000 + i) }))
          ];
          return okJson({ success: true, items, counts: { all: items.length, creator: itemCount, domain: itemCount, pin: itemCount } });
        }
        if (u === '/api/related-pins/extract' && m === 'POST') {
          const body = JSON.parse(opts.body || '{}');
          extractCalls.push(body);
          return okJson({ success: true, dispatched: true, seed_count: (body.pin_ids || []).length }, 202);
        }
        return okJson({ success: true });
      }
    });
    const wl = rig.appInstance;
    await wl.loadWatchlist();
    wl.creatorPage = 2;
    wl.domainPage = 2;
    wl.pinPage = 2;

    itemCount = 4;
    await wl.loadWatchlist();
    assert.deepEqual([wl.creatorPage, wl.domainPage, wl.pinPage], [1, 1, 1], 'All Watchlist pages must clamp from Page 2 / 1 back to 1');

    assert.equal(typeof wl.toggleWatchlistPinsAutoRelated, 'undefined', 'Retired Daily Auto-Extract toggle must be removed');
    wl.selectedPinIds = [200, 201];
    await wl.extractSelectedWatchlistPinsRelated();
    assert.deepEqual(extractCalls, [{ pin_ids: ['900000000000', '900000000001'] }]);
    assert.equal(wl.selectedPinIds.length, 0, 'Extract Selected must clear pin selection after 202 dispatch');
  });

  it('hydrates from SSR bootstrap without calling retired /api/workspaces/cookie and refetches live on forceRefresh ([#14])', async () => {
    const urls = [];
    const bootState = {
      workspace_settings: {
        success: true, workspace_id: 2,
        settings: {
          max_pin_age_days: 30, min_repin_count: 1500, default_serp_top_n: 25,
          retention_enabled: false, retention_days: 95, capture_promoted_ads: false,
          pin_graph_rules: { min_repins: 100 },
          taxonomy_refresh_days: 7, taxonomy_scope_include_related: true
        },
        cookie_status: { has_cookie: true, cookie_health: 'valid', zone_routing_mode: 'two_zone_auth_plus_zero_cookie' }
      },
      workspaces: { success: true, active_workspace_id: 2, workspaces: [{ id: 1, name: 'Default', is_default: true }, { id: 2, name: 'Growth', is_default: false }] }
    };
    const rig = makeStudioRig('settings', 'window.settingsApp()', '/settings', {
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        urls.push(`${String(opts.method || 'GET').toUpperCase()} ${u}`);
        if (u === '/api/workspaces/cookies') return okJson({ success: true, cookies: [{ id: 1, workspace_id: 2, label: 'Primary', is_enabled: true, cookie_health: 'valid' }], pool_size: 1, enabled_count: 1, healthy_count: 1, cooling_count: 0, expired_count: 0, has_cookie: true, cookie_health: 'valid', zone_routing_mode: 'two_zone_auth_plus_zero_cookie' });
        if (u === '/api/workspaces/storage') return okJson({ success: true, workspace_id: 2, disk: { available: false, mount_path: null, alert_level: 'unknown' } });
        if (u === '/api/workspaces/settings') return okJson(bootState.workspace_settings);
        if (u === '/api/workspaces') return okJson(bootState.workspaces);
        return okJson({ success: true });
      }
    });
    const app = rig.appInstance;
    rig.win.PAE.getBootstrapSlice = (k) => bootState[k] || null;
    rig.win.PAE.invalidateBootstrap = (k) => { if (k) delete bootState[k]; else { delete bootState.workspace_settings; delete bootState.workspaces; } };

    await app.loadAll(false);
    assert.deepEqual([urls.includes('GET /api/workspaces/cookie'), urls.includes('GET /api/workspaces/settings'), urls.includes('GET /api/workspaces/cookies'), urls.includes('GET /api/workspaces/storage')], [false, false, true, true]);
    assert.deepEqual([app.cookieHealth, app.poolSummary.healthy_count], ['valid', 1]);

    urls.length = 0;
    await app.loadAll(true);
    assert.deepEqual([urls.includes('GET /api/workspaces/cookie'), urls.includes('GET /api/workspaces/settings'), urls.includes('GET /api/workspaces/cookies'), urls.includes('GET /api/workspaces/storage')], [false, true, true, true]);
  });

  it('redirects /discover/cluster/:id to /discover on workspace switch, clears breadcrumb ctx in both storages, and renders honest zero-volume in Cmd+K ([P1-18])', async () => {
    let assignedUrl = null;
    const sessMap = new Map([['pae_pin_breadcrumb_ctx', '{"from":"ws1"}'], ['pae_ws_cache', '1']]);
    const localMap = new Map([['pae_pin_breadcrumb_ctx', '{"from":"ws1"}'], ['pae_ws_pref', '1'], ['keep_me', 'yes']]);
    const makeStore = (m) => ({
      get length() { return m.size; },
      key: (i) => Array.from(m.keys())[i] ?? null,
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k)
    });
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: 'window.__w2bNoop = () => ({});',
      factoryExpr: 'window.__w2bNoop()',
      pathname: '/discover/cluster/42',
      fetchImpl: async (url) => {
        if (String(url).startsWith('/api/search/autocomplete')) {
          return okJson({
            success: true,
            entities: {
              keywords: [
                { id: 1, keyword: 'zero vol term', category: 'Home', search_volume: 0, active_pin_count: 4 },
                { id: 2, keyword: 'null vol term', category: 'Home', search_volume: null, active_pin_count: 2 },
                { id: 3, keyword: 'real vol term', category: 'Food', search_volume: 18500, active_pin_count: 9 }
              ],
              creators: [], folders: [], domains: [], pins: []
            }
          });
        }
        return okJson({ success: true });
      }
    });
    rig.win.sessionStorage = makeStore(sessMap);
    rig.win.localStorage = makeStore(localMap);
    rig.ctx.sessionStorage = rig.win.sessionStorage;
    rig.ctx.localStorage = rig.win.localStorage;
    rig.win.location.assign = (u) => { assignedUrl = u; };

    const sw = rig.wsSwitcherApp;
    sw.activeWorkspaceId = 1;
    await sw.switchWorkspace(2);
    assert.equal(assignedUrl, '/discover', 'Cross-workspace /discover/cluster/:id must redirect safely to /discover');
    assert.equal(sessMap.has('pae_pin_breadcrumb_ctx'), false, 'Must clear pae_pin_breadcrumb_ctx from sessionStorage');
    assert.equal(localMap.has('pae_pin_breadcrumb_ctx'), false, 'Must clear pae_pin_breadcrumb_ctx from localStorage');
    assert.equal(localMap.get('keep_me'), 'yes');

    const pal = rig.cmdPaletteApp;
    pal.cmdQuery = 'vol term';
    pal._cmdSeq = 1;
    await pal.fetchCmdSuggestions('vol term', 1);
    const kwItems = pal.groupedCmdSections.find((s) => s.key === 'keywords')?.items || [];
    assert.equal(kwItems[0].subtitle, 'Home · —', 'Zero volume must emit honest —, never 0 vol');
    assert.equal(kwItems[1].subtitle, 'Home · —', 'Null volume must emit honest —');
    assert.equal(kwItems[2].subtitle, 'Food · 18.5K vol', 'Positive volume must retain compact vol label');
  });
});
