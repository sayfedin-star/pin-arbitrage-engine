/**
 * tests/26-stage1-dossier-viewb-matrix.test.mjs
 *
 * Stage 1 Regression Suite (Pin Dossier Trajectory/Sanitization, Creator Studio View B UX & Matrix):
 * - P1-1.3a: Single-pass trajectory sanitization (States 1, 2, 3) & zero non-schema key leakage
 * - P1-1.1c: Pre-anchor trajectory isolation when snapshotMap.size === 0
 * - P1-1.3b + P2-1.2a: Relative Pinterest URL normalization (`board_url`, `canonical_url`, ideas) & breadcrumb normalization
 * - P1-1.3c: Quick Peek 50 / Board Peek 50 Pinterest pin link (never external `p.link`)
 * - P1-1.3d: View B Boards `"Sync Boards"` `metrics_only` -> `full_sweep` upgrade confirmation flow
 * - P1-1.3e: Watchlist mode switcher & removal View B cache invalidation + live re-fetch
 * - P2-1.3a..e: Back button label parity, zero velocity `'0/d'`, single-pass drawer decode, `Saves >=` filter/debounce, clone-tag matrix parity
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import { extractCanonicalUmpFields } from '../src/modules/pins/ingest-normalizer.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getKeywordDrawersAndModalsHtml } from '../src/ui/keywords-drawers.mjs';
import { renderCreatorVisualFeedModal } from '../src/ui/shared/creator-visual-feed-modal.mjs';
import { renderCreatorsProfilePins } from '../src/ui/dashboard/creators-profile-pins.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeStudioRig(assetName, factoryExpr, pathname, fetchImpl) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset(assetName).code,
    factoryExpr,
    pathname,
    ...(fetchImpl ? { fetchImpl } : {})
  });
}

describe('26. Stage 1 — Pin Dossier Trajectory Math (States 1/2/3), Pre-Anchor Isolation & URL/Breadcrumb Normalization', () => {
  it('computes State 1, State 2, and State 3 accurately in ONE sanitization pass with zero non-schema key leakage', () => {
    const state1 = buildUnifiedDossier({
      cleanPinId: '910000000001',
      pin: { pin_id: '910000000001', title: 'Unhydrated Baseline', save_count: 15, repin_count: 4, daily_save_velocity: 5, delta_saves_24h: 5, is_hydrated: true, updated_at: '2026-12-06T12:00:00.000Z' },
      trajectoryRows: [
        { pin_id: '910000000001', snapshot_date: '2026-12-05', save_count: 10, repin_count: 2, is_hydrated: false },
        { pin_id: '910000000001', snapshot_date: '2026-12-06', save_count: 15, repin_count: 4, is_hydrated: true }
      ]
    });
    assert.equal(state1.trajectory.daily_rows.length, 2);
    assert.equal(state1.trajectory.daily_rows[0].is_hydration_jump, true, 'State 1 must flag unhydrated baseline transition as jump');
    assert.equal(state1.trajectory.daily_rows[0].daily_save_velocity, 0);
    assert.equal(state1.trajectory.daily_rows[0].window_24h_delta, 0);
    assert.equal(state1.trajectory.daily_rows[0].window_24h_velocity, 0);
    assert.equal(state1.trajectory.daily_rows[0].daily_repin_velocity, 0);
    assert.equal(state1.creative.daily_save_velocity, 0);
    assert.equal(state1.creative.daily_repin_velocity, 0);
    assert.equal(state1.creative.delta_saves_24h, 0);

    const state2 = buildUnifiedDossier({
      cleanPinId: '910000000002',
      pin: { pin_id: '910000000002', title: 'Organic Newborn', save_count: 10, repin_count: 2, daily_save_velocity: 10, delta_saves_24h: 10, is_hydrated: true, created_at_pinterest: '2026-12-04T00:00:00.000Z', updated_at: '2026-12-06T12:00:00.000Z' },
      trajectoryRows: [
        { pin_id: '910000000002', snapshot_date: '2026-12-05', save_count: 0, repin_count: 0, is_hydrated: true },
        { pin_id: '910000000002', snapshot_date: '2026-12-06', save_count: 10, repin_count: 2, is_hydrated: true }
      ]
    });
    assert.equal(state2.trajectory.daily_rows[0].is_hydration_jump, false, 'State 2 hydrated 0 -> 10 newborn growth must NOT be flagged as jump');
    assert.equal(state2.trajectory.daily_rows[0].daily_save_velocity, 10);
    assert.equal(state2.trajectory.daily_rows[0].window_24h_delta, 10);
    assert.equal(state2.trajectory.daily_rows[0].window_24h_velocity, 10);
    assert.equal(state2.trajectory.daily_rows[0].daily_repin_velocity, 2);
    assert.equal(state2.creative.daily_save_velocity, 10);
    assert.equal(state2.creative.daily_repin_velocity, 2);

    const state3 = buildUnifiedDossier({
      cleanPinId: '910000000003',
      pin: { pin_id: '910000000003', title: 'Delayed Backfill', save_count: 500, repin_count: 45, daily_save_velocity: 500, delta_saves_24h: 500, is_hydrated: true, updated_at: '2026-12-06T12:00:00.000Z' },
      trajectoryRows: [
        { pin_id: '910000000003', snapshot_date: '2026-12-05', save_count: 0, repin_count: 0, is_hydrated: true },
        { pin_id: '910000000003', snapshot_date: '2026-12-06', save_count: 500, repin_count: 45, is_hydrated: true }
      ]
    });
    assert.equal(state3.trajectory.daily_rows[0].is_hydration_jump, true, 'State 3 delayed backfill spike must be flagged as jump');
    assert.equal(state3.trajectory.daily_rows[0].daily_save_velocity, 0);
    assert.equal(state3.trajectory.daily_rows[0].window_24h_delta, 0);
    assert.equal(state3.trajectory.daily_rows[0].window_24h_velocity, 0);
    assert.equal(state3.creative.daily_save_velocity, 0);

    for (const d of [state1, state2, state3]) {
      for (const row of d.trajectory.daily_rows) {
        assert.equal('is_hydrated' in row, false, 'daily_rows[] must not leak is_hydrated');
        assert.equal('velocity_mode' in row, false, 'daily_rows[] must not leak velocity_mode');
        assert.equal('step_save_delta' in row, false, 'daily_rows[] must not leak step_save_delta');
      }
    }

    const pinApp = makeStudioRig('pin-details', "window.pinDetailApp('910000000001')", '/pin/910000000001').appInstance;
    pinApp.dossier = state1;
    assert.equal(pinApp.format24hSaveDelta(), 'Hydrated baseline');
    assert.equal(pinApp.formatLive24hVelocity(), '—');
    pinApp.dossier = state2;
    assert.equal(pinApp.format24hSaveDelta(), '+10 24h');
    assert.equal(pinApp.formatLive24hVelocity(), '+10/d');
  });

  it('prevents P1-1.1c pre-anchor synthetic row leak when snapshotMap.size === 0 and masterCrawlIso < anchorIso', () => {
    const isolated = buildUnifiedDossier({
      cleanPinId: '910000000010',
      wsAnchorDate: '2026-12-05',
      pin: { pin_id: '910000000010', title: 'WS1 Earlier Pin', save_count: 900, repin_count: 120, daily_save_velocity: 45, daily_repin_velocity: 9, is_hydrated: true, last_scraped_at: '2026-11-20T08:00:00.000Z', updated_at: '2026-11-20T08:00:00.000Z' },
      trajectoryRows: [{ pin_id: '910000000010', snapshot_date: '2026-11-20', save_count: 900, repin_count: 120, is_hydrated: true }]
    });
    assert.equal(isolated.trajectory.daily_rows.length, 0, 'Pre-anchor masterCrawlIso must never synthesize a trajectory row < anchorIso');
    assert.equal(isolated.trajectory.is_day1_baseline, true);
    assert.equal(isolated.creative.daily_save_velocity, null);
    assert.equal(isolated.creative.daily_repin_velocity, null);

    const postAnchor = buildUnifiedDossier({
      cleanPinId: '910000000011',
      wsAnchorDate: '2026-12-05',
      pin: { pin_id: '910000000011', title: 'Post-Anchor Pin', save_count: 250, repin_count: 40, daily_save_velocity: 12, is_hydrated: true, last_scraped_at: '2026-12-06T08:00:00.000Z', updated_at: '2026-12-06T08:00:00.000Z' },
      trajectoryRows: []
    });
    assert.equal(postAnchor.trajectory.daily_rows.length, 1);
    assert.equal(postAnchor.trajectory.daily_rows[0].snapshot_date, '2026-12-06');
    assert.equal(postAnchor.trajectory.daily_rows[0].is_baseline, true);
    assert.equal(postAnchor.trajectory.daily_rows[0].daily_save_velocity, null);
  });

  it('normalizes relative Pinterest URLs (board_url, canonical_url, linked annotations, ingest) and object category_breadcrumbs over HTTP', async () => {
    assert.equal(extractCanonicalUmpFields({ board_url: '/marthastewart/fall-recipes/' }).board_url, 'https://www.pinterest.com/marthastewart/fall-recipes/');
    assert.equal(extractCanonicalUmpFields({ board_url: 'javascript:alert(1)' }).board_url, null);

    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH pin_row AS/i.test(q)) {
        return [{
          pin_id: '910000000020', title: 'Autumn Soup', board_name: 'Fall Recipes', board_url: '/marthastewart/fall-recipes/',
          creator_username: 'marthastewart', save_count: 300, repin_count: 40, is_hydrated: true, visual_annotations: ['Fall Recipes'],
          metadata: {
            seo_canonical_url: '/pin/910000000020/',
            category_breadcrumbs: [{ name: 'Food &amp; Drink', url: '/ideas/food-and-drink/918530398158/' }, 'Dinner Recipes'],
            annotations_with_links: [{ name: 'Fall Recipes', url: '/ideas/fall-recipes/987654321/', idea_id: '987654321' }]
          }
        }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/910000000020', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.body.includes('[object Object]'), false, 'Serialized response must never contain [object Object]');
      const body = res.json();
      assert.equal(body.creative.board_url, 'https://www.pinterest.com/marthastewart/fall-recipes/');
      assert.equal(body.seo.canonical_url, 'https://www.pinterest.com/pin/910000000020/');
      assert.deepEqual(body.seo.category_breadcrumbs, ['Food & Drink', 'Dinner Recipes']);
      assert.equal(body.creative.visual_annotations_detailed[0].url, 'https://www.pinterest.com/ideas/fall-recipes/987654321/');
    } finally {
      await app.close();
    }
  });

  it('blocks uncrawled queued campaign_pin_graph_seeds from leaking reverse edges, outgoing nodes, cluster meta, or arbitrage meta (P0-1.1b)', async () => {
    const queries = [];
    const sql = createMockSql((q) => {
      queries.push(q);
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH ws_seeds AS/i.test(q)) {
        return [{
          seed_count: 1, has_crawled: false, ws_last_crawled_at: null,
          seed_status: 'queued', cluster_last_crawled_at: null,
          total_related_pins: 0, nodes_json: [], reverse_edges_json: [], arbitrage_json: null
        }];
      }
      return [];
    });

    const rel = await loadPinRelatedPinsContext(sql, '910000000050', { workspaceId: 2, offset: 10 });
    assert.equal(rel.seed_status, 'queued');
    assert.equal(rel.last_crawled_at, null);
    assert.equal(rel.total_related_pins, 0);
    assert.deepEqual(rel.nodes, []);
    assert.deepEqual(rel.reverse_edges, []);
    assert.equal(rel.arbitrage_summary, null);

    const cte = queries.find((q) => /WITH ws_seeds AS/i.test(q));
    assert.ok(cte, 'Expected related-pins CTE SQL');
    const wsSeedsBlock = cte.slice(cte.indexOf('WITH ws_seeds AS'), cte.indexOf('seed_summary AS'));
    assert.match(wsSeedsBlock, /\(cpgs\.status = 'crawled'\)\s+AS is_crawled/i);
    assert.doesNotMatch(wsSeedsBlock, /cpgs\.status = 'crawled'\s+OR\s+cpgs\.last_crawled_at/i);
    assert.match(wsSeedsBlock, /CASE WHEN cpgs\.status = 'crawled' THEN cpgs\.last_crawled_at ELSE NULL END AS last_crawled_at/i);
    assert.match(wsSeedsBlock, /\(cs_u\.last_crawled_at IS NOT NULL\)\s+AS is_crawled/i);
    assert.match(wsSeedsBlock, /cs_u\.crawl_lease_until > NOW\(\)/i);
    assert.match(wsSeedsBlock, /FROM workspace_watchlist ww[\s\S]*ww\.entity_type = 'pin'[\s\S]*ww\.last_swept_at IS NOT NULL/i);
    assert.doesNotMatch(cte, /competitor_seed_pins/i, 'PR-12: retired competitor_seed_pins must be completely purged');

    assert.doesNotMatch(cte, /csp_created_at/i, 'V6: leaky csp_created_at bypass must be completely deleted');
    assert.doesNotMatch(cte, /extracted_at\s*>=\s*(?:ss|wrs|csp|cpgs)\./i, 'V6: leaky extracted_at >= created_at bypasses must be completely deleted');
    assert.match(cte, /JOIN candidate_graph_nodes cgn[\s\S]*ss\.seed_count > 0[\s\S]*ss\.has_crawled = TRUE/i);
    assert.match(cte, /JOIN cluster_seeds cs[\s\S]*ss\.seed_count > 0[\s\S]*ss\.has_crawled = TRUE/i);

    const revBlock = cte.slice(cte.indexOf('reverse_nodes AS'), cte.indexOf('cluster_meta AS'));
    assert.match(revBlock, /FROM campaign_pin_graph_seeds cpgs[\s\S]*cpgs\.workspace_id = \$\d+[\s\S]*cpgs\.status = 'crawled'/i);
    assert.match(revBlock, /FROM workspace_creator_tracked_pins wctp_g[\s\S]*wctp_g\.workspace_id = \$\d+/i);
    assert.match(revBlock, /FROM workspace_watchlist ww_g[\s\S]*ww_g\.entity_type = 'pin'[\s\S]*ww_g\.last_swept_at IS NOT NULL/i);
    assert.doesNotMatch(revBlock, /cgn_r\.extracted_at\s*>=/i);

    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/910000000050/related-pins?offset=0', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.seed_status, 'queued');
      assert.equal(body.last_crawled_at, null);
      assert.deepEqual(body.nodes, []);
      assert.deepEqual(body.reverse_edges, []);
      assert.equal(body.arbitrage_summary, null);
    } finally {
      await app.close();
    }
  });
});

describe('26. Stage 1 — Quick Peek 50, View B Sync Boards Upgrade & Watchlist Cache Sync', () => {
  it('binds Quick Peek 50 & Board Peek 50 Pinterest links strictly to pinterest.com/pin/<id>/ (never external p.link)', () => {
    for (const variant of ['dashboard', 'folders']) {
      const html = renderCreatorVisualFeedModal({ variant });
      assert.equal(html.includes('p.link'), false, `[${variant}] modal must never route Pinterest anchor to external p.link`);
      assert.ok(html.includes("safeUrl('https://www.pinterest.com/pin/' + encodeURIComponent(p.id || p.pin_id) + '/')"));
    }
  });

  it('routes Boards Sync Boards button directly through zero-cookie POST /api/creators/boards/sync-metadata without hitting 403', async () => {
    const requests = [];
    let failSync = true;
    const rig = makeStudioRig('dashboard', 'dashboardApp()', '/@pulse_creator', async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });
      if (u === '/api/creators/boards/sync-metadata' && method === 'POST') {
        if (failSync) return makeJsonRes({ success: false, error: 'SYNC_FAILED', message: 'Temporary failure' }, 502);
        return makeJsonRes({ success: true, synced_count: 1, boards: [{ board_id: 'b_1', name: 'Board One' }] }, 200);
      }
      if (u.startsWith('/api/creators/boards')) return makeJsonRes({ success: true, boards: [{ board_id: 'b_1', name: 'Board One' }] });
      return makeJsonRes({ success: true });
    });
    const app = rig.appInstance;
    app.activeCreator = { id: 51, username: 'pulse_creator', total_boards: 0 };
    app.activeCreatorDetail = { has_full_sweep: false, watchlist_mode: 'metrics_only', domains: [] };
    app._clientCache.boards.set('51:pulse_creator:pins_desc', []);

    assert.equal(await app.syncCompetitorBoardsAction(app.activeCreator), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/creators/boards/sync-metadata');

    failSync = false;
    assert.equal(await app.syncCompetitorBoardsAction(app.activeCreator), true);
    const syncReq = requests[1];
    assert.equal(syncReq.url, '/api/creators/boards/sync-metadata');
    assert.equal(syncReq.body.competitor_id, 51);
    assert.equal(syncReq.body.username, 'pulse_creator');
    assert.equal(app._clientCache.boards.size, 0, 'Board cache must be cleared after sync-metadata');
    assert.equal(app.activeCreatorBoards.length, 1);
    assert.equal(app.activeCreator.total_boards, 1);
  });

  it('invalidates _clientCache and re-fetches View B detail/pins/boards/top-urls on watchlist removal & full-sweep upgrade', async () => {
    let isFull = true;
    let wlMode = 'full_sweep';
    const requests = [];
    const rig = makeStudioRig('dashboard', 'dashboardApp()', '/@artisan_baker', async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });
      if (u === '/api/creators/dispatch-crawl' && method === 'POST') {
        isFull = body.crawl_mode === 'full_sweep';
        return makeJsonRes({ success: true, execution_mode: 'direct' }, 200);
      }
      if (u.startsWith('/api/watchlist') && method === 'POST') {
        wlMode = body.sweep_mode || 'metrics_only';
        if (wlMode === 'full_sweep') isFull = true;
        return makeJsonRes({ success: true, item: { id: 77, sweep_mode: wlMode, is_paused: false } });
      }
      if (u.startsWith('/api/watchlist') && method === 'DELETE') {
        wlMode = 'not_watched';
        isFull = false;
        return makeJsonRes({ success: true });
      }
      if (u.startsWith('/api/creators/detail')) {
        return makeJsonRes({
          success: true, has_full_sweep: isFull, watchlist_mode: wlMode,
          profile: { id: 12, username: 'artisan_baker', display_name: 'Artisan Baker' },
          domains: isFull ? [{ domain: 'bakingpro.com', pin_count: 15 }] : [],
          boards: isFull ? [{ board_id: 'b_1', name: 'Sourdough' }] : [],
          snapshots: [], top_urls_count: isFull ? 4 : 0
        });
      }
      if (u.startsWith('/api/creators/all-pins')) {
        return makeJsonRes({
          success: true, total: isFull ? 15 : 1, catalog_total: isFull ? 15 : 1, page: 1, total_pages: 1,
          pins: isFull ? [{ pin_id: '101', save_count: 500 }, { pin_id: '102', save_count: 20 }] : [{ pin_id: '101', save_count: 500 }]
        });
      }
      if (u.startsWith('/api/creators/tracked-pins')) return makeJsonRes({ success: true, total: 1, items: [{ pin_id: '101' }] });
      if (u.startsWith('/api/creators/boards')) return makeJsonRes({ success: true, boards: isFull ? [{ board_id: 'b_1', name: 'Sourdough' }] : [] });
      if (u.startsWith('/api/creators/top-urls')) return makeJsonRes({ success: true, total: isFull ? 4 : 0, page: 1, total_pages: 1, urls: isFull ? [{ clean_slug: '/a' }] : [] });
      return makeJsonRes({ success: true });
    });

    const app = rig.appInstance;
    assert.equal(app.setActiveCreatorWatchlistMode, undefined, 'Dead setActiveCreatorWatchlistMode must be purged');
    app.activeCreator = { id: 12, username: 'artisan_baker', has_full_sweep: true };
    app.activeCreatorTab = 'top_urls';
    app.activeCreatorDetail = { has_full_sweep: true, watchlist_mode: 'full_sweep', domains: [{ domain: 'bakingpro.com', pin_count: 15 }], top_urls_count: 4 };
    app.activeCreatorBoards = [{ board_id: 'b_1', name: 'Sourdough' }];
    app.activeCreatorTopUrls = [{ clean_slug: '/a' }];
    app.creatorTopUrlsTotal = 4;
    app.watchlistedCreators = { artisan_baker: { id: 77, sweep_mode: 'full_sweep', is_paused: false } };
    app._clientCache.creators.set('artisan_baker', { detail: app.activeCreatorDetail, cachedAt: Date.now() });
    app._clientCache.boards.set('12:artisan_baker:pins_desc', app.activeCreatorBoards);
    app._clientCache.topUrls.set('12:artisan_baker', app.activeCreatorTopUrls);

    await app.toggleCreatorWatchlist(app.activeCreator);
    assert.equal(app.isCreatorWatchlisted('artisan_baker'), false);
    assert.equal(app.activeCreatorDetail.has_full_sweep, false);
    assert.equal(app.activeCreatorDetail.watchlist_mode, 'not_watched');
    assert.equal(app.activeCreatorDetail.domains.length, 0);
    assert.equal(app.activeCreatorBoards.length, 0);
    assert.equal(app.activeCreatorAllPinsTotal, 1);
    assert.equal(app.activeCreatorTopUrls.length, 0);
    assert.equal(app.activeCreatorTab, 'top_urls', 'Phase 3A 4-tab parity keeps Website Links tab active with empty state when externalUrlsCount === 0');
    assert.equal(app._clientCache.topUrls.size, 0);
    assert.equal(app._clientCache.creators.get('artisan_baker')?.detail?.has_full_sweep, false);
    for (const ep of ['/api/creators/detail?', '/api/creators/all-pins?', '/api/creators/boards?', '/api/creators/top-urls?']) {
      assert.ok(requests.some((r) => r.url.startsWith(ep)), `Expected re-fetch to ${ep}`);
    }

    requests.length = 0;
    app.confirmAction = async () => true;
    await app.dispatchCreatorCrawlScope('full_sweep');
    assert.equal(app.activeCreatorDetail.has_full_sweep, true);
    assert.equal(app.activeCreatorDetail.domains.length, 1);
    assert.equal(app.activeCreatorBoards.length, 1);
    assert.equal(app.activeCreatorAllPinsTotal, 15);
    assert.equal(app.creatorTopUrlsTotal, 4);

    requests.length = 0;
    await app.toggleCreatorWatchlist(app.activeCreator);
    assert.equal(app.isCreatorWatchlisted('artisan_baker'), true);
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/detail?')));
    assert.ok(requests.some((r) => r.url.startsWith('/api/creators/boards?')));
  });
});

describe('26. Stage 1 — P2-1.3a..e UX & Crossover Matrix Polish', () => {
  it('verifies direct /pin/:id back button parity, 0/d related velocity, single-pass drawer decode, Saves >= filter/debounce, and clone-tag matrix parity', async () => {
    const pinApp = makeStudioRig('pin-details', "window.pinDetailApp('910000000099')", '/pin/910000000099').appInstance;
    assert.equal(pinApp.getBackUrl(), '/keywords');
    assert.equal(pinApp.getBackButtonLabel(), 'Keywords');
    assert.equal(pinApp.getBackButtonTitle(), 'Back to Keywords');

    const pinHtml = getPinDetailPageHtml('910000000099');
    assert.equal(pinHtml.includes("('+' + formatNumber(node.daily_save_velocity) + '/d')"), false);
    assert.ok(pinHtml.includes('formatRelatedVelocity(getRelatedNodeVelocity(node))'));
    assert.deepEqual([pinApp.formatRelatedVelocity(0), pinApp.formatRelatedVelocity(12), pinApp.formatRelatedVelocity(-4)], ['0/d', '+12/d', '-4/d']);

    const drawersHtml = getKeywordDrawersAndModalsHtml();
    assert.equal(drawersHtml.includes('decodeHtmlEntities(decodeText('), false, 'Drawer must not double-decode via decodeHtmlEntities(decodeText(...))');
    assert.ok(drawersHtml.includes('window.PAE.decodeHtmlEntities(dossierData?.creative?.alt_text'));
    assert.ok(drawersHtml.includes('window.PAE.decodeHtmlEntities(dossierData?.creative?.description'));

    const pinsHtml = renderCreatorsProfilePins();
    assert.ok(pinsHtml.includes('x-model="pinFilterMinSaves"') && pinsHtml.includes('@input.debounce.350ms="creatorAllPinMinSaves = Number(pinFilterMinSaves || 0)'));
    const dApp = makeStudioRig('dashboard', 'dashboardApp()', '/@artisan_baker').appInstance;
    dApp.activeCreatorAllPins = [
      { pin_id: 'p1', save_count: 40, repin_count: 5 },
      { pin_id: 'p2', save_count: 150, repin_count: 12 },
      { pin_id: 'p3', saves: 320, repin_count: 20 }
    ];
    dApp.pinFilterMinSaves = '100';
    assert.deepEqual(Array.from(dApp.filteredAccountPins, (p) => p.pin_id), ['p2', 'p3']);

    const matrix = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 55, workspace_id: 1, name: 'Garlic Parmesan', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'garlic pasta' }],
      totalKeywords: 1,
      pinRows: [
        { pin_id: '9501', title: 'Clone Creative A', domain: 'food-a.com', image_url: 'https://i.pinimg.com/736x/11/22/33/samehash1234.jpg', save_count: 600, daily_save_velocity: 30, visual_annotations: ['Garlic'], rankings: [{ keyword_id: 1, keyword: 'garlic pasta', rank_position: 1, is_displaced: false }] },
        { pin_id: '9502', title: 'Clone Creative B', domain: 'food-a.com', image_url: 'https://i.pinimg.com/736x/11/22/33/samehash1234.jpg', save_count: 250, daily_save_velocity: 10, visual_annotations: ['Parmesan'], rankings: [{ keyword_id: 1, keyword: 'garlic pasta', rank_position: 2, is_displaced: false }] },
        { pin_id: '9503', title: 'Distinct Creative C', domain: 'food-b.com', image_url: 'https://i.pinimg.com/736x/44/55/66/otherhash999.jpg', save_count: 500, daily_save_velocity: 25, visual_annotations: ['Garlic', 'Parmesan'], rankings: [{ keyword_id: 1, keyword: 'garlic pasta', rank_position: 3, is_displaced: false }] }
      ],
      displacedRows: [],
      capsuleRows: [],
      repinWindowRows: [],
      workspaceId: 1
    });

    assert.equal(matrix.tag_pairs, undefined, 'Campaign Overview v10 retires duplicate tag_pairs N-gram mining in favor of Taxonomy Pairs & Triplets');
    for (const pid of ['9501', '9502', '9503']) {
      const row = matrix.all_pins.find((p) => p.pin_id === pid);
      assert.equal('canonical_tags' in row, false, 'Deflated crossover v10 wire pins must omit canonical_tags');
      const lowerVas = (row.visual_annotations || []).map((v) => String(v).toLowerCase());
      assert.ok(lowerVas.includes('garlic') && lowerVas.includes('parmesan'), `Pin ${pid} must inherit cluster-merged visual_annotations`);
    }

    const fApp = makeStudioRig('folders', "foldersApp('55', 'crossover')", '/campaigns/55').appInstance;
    fApp.crossoverData = matrix;
    assert.equal(matrix.dominant_colors, undefined, 'dominant_colors must remain purged from crossover matrix');
    assert.equal(fApp.filteredPinsList, undefined, 'Dead browser fallback filteredPinsList must be deleted');
    assert.equal(fApp.pinMatchesMatrixItem, undefined, 'Dead browser fallback pinMatchesMatrixItem must be deleted');
    fApp.applyMatrixFilter({ tags: ['garlic', 'parmesan'], label: 'Garlic + Parmesan' }, 'pairs');
    assert.equal(fApp.paginatedPins().length, 3, 'Server-paginated paginatedPins() must return all 3 clone-propagated matching rows');
    assert.match(fApp.buildCrossoverQueryString(), /tags=garlic%2Cparmesan/i);
  });
});
