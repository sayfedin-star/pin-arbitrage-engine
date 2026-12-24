/**
 * tests/125-wave2c-ui-studios-tti-parity.test.mjs
 *
 * Wave 2 Track W2-C client UI VM behavioral tests (real PAE_SHELL_TEXT + compiled studio bundles):
 * - Creators Dashboard (`dashboardApp`):
 *   - [P1-13] Campaign creators pagination (>25 across pages) + Assign modal `linked_ids` (#26+ marked Linked)
 *   - [P1-15] Dedicated Board Detail server pagination (>100, never limit=1000, server `board_kpis`) +
 *             `Select All Filtered` forwarding `include_curators:true` & `scope:'ecosystem'`
 *   - [#14]   Direct `/creators/@handle` boot skips `/api/creators` + `/api/watchlist` until returning to Hub;
 *             `/creators/@handle/boards` reuses embedded `freshDetail.boards` (no duplicate boards fetch)
 *   - [S9]    Watchlist toggle uses `PAE.createWatchlistToggleMixin` (handles 422 personal rejection)
 * - Domains Studio (`domainsApp`):
 *   - [P1-16] CSV export sends `export=csv&for_export=true&limit=10000`; pinning emits nested
 *             `header_counts: { pinned_domain_count }` consumed by `PAE.applyCampaignCountsEvent`;
 *             `fetchPinnedDomains` paginates >25 pinned domains
 *   - [#14]   Direct `/domains/:domain` boot skips `/api/domains` leaderboard + `/api/watchlist?limit=500`,
 *             loading them lazily in `closeDossier()`
 * - Pin Details Studio (`pinDetailApp`):
 *   - [P1-17] Single & bulk related-pin tracking increments `tracked_count` accurately across pages
 *             (never overwrites total with current page count); `selectAllFilteredRelated` fetches across
 *             pages when multi-page; `_applyDossierData` clears `_relatedServerPaged` & re-fetches active filter
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';

const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function bootStudioVm(assetName, { pathname = '/', search = '', fetchHandler } = {}) {
  const requests = [];
  const dispatched = [];
  const toasts = [];
  const createdDownloads = [];
  const doc = {
    title: '',
    body: {
      hasAttribute: () => false,
      removeAttribute: () => {},
      appendChild: (n) => n,
      removeChild: () => {}
    },
    head: { appendChild: () => {} },
    documentElement: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
    addEventListener: () => {},
    querySelectorAll: () => [],
    getElementById: () => null,
    querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => 'csrf-w2c' } : null),
    createElement: (tag) => {
      const el = {
        tagName: String(tag).toUpperCase(),
        style: {},
        setAttribute: (k, v) => { el[k] = v; },
        appendChild: () => {},
        addEventListener: () => {},
        click: () => { createdDownloads.push(el); }
      };
      return el;
    }
  };
  const fetchFn = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url || input);
    const method = String(init?.method || 'GET').toUpperCase();
    const rec = { url, method, body: init?.body ? String(init.body) : '' };
    requests.push(rec);
    if (fetchHandler) return await fetchHandler(url, rec);
    return jsonRes({ success: true });
  };
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); }
  };
  const win = {
    URL: Object.assign(URL, { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} }),
    URLSearchParams, Headers, Response, Blob, CustomEvent, AbortController, AbortSignal,
    __PAE_ACTIVE_WORKSPACE_ID__: 1,
    document: doc,
    navigator: {},
    localStorage: storage,
    sessionStorage: storage,
    history: {
      pushState: (_s, _t, u) => { win.location.pathname = String(u || '/').split('?')[0]; },
      replaceState: (_s, _t, u) => { win.location.pathname = String(u || '/').split('?')[0]; }
    },
    scrollTo: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (ev) => { dispatched.push(ev); return true; },
    location: {
      origin: 'http://localhost:3000',
      pathname,
      search,
      href: `http://localhost:3000${pathname}${search}`
    },
    fetch: fetchFn
  };
  win.window = win;
  win.globalThis = win;
  const ctx = {
    window: win, globalThis: win, document: doc, navigator: win.navigator,
    localStorage: storage, sessionStorage: storage, history: win.history, location: win.location,
    URL: win.URL, URLSearchParams, Headers, Response, Blob, CustomEvent, AbortController, AbortSignal,
    fetch: fetchFn, setTimeout, clearTimeout, queueMicrotask, console
  };
  vm.createContext(ctx);
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  win.PAE.toast = (msg, kind) => toasts.push({ msg: String(msg), kind: String(kind || 'info') });
  vm.runInContext(getClientJsAsset(assetName).code, ctx);
  return { ctx, win, requests, dispatched, toasts, createdDownloads };
}

describe('125.6 Creators Dashboard UI ([P1-13], [P1-15], [#14], S9)', () => {
  it('paginates >25 campaign creators and marks linked creators #26+ via linked_ids in Assign modal', async () => {
    const makePage = (start, count) => Array.from({ length: count }, (_, i) => ({
      id: start + i,
      competitor_id: start + i,
      username: `c_${start + i}`,
      display_name: `Creator ${start + i}`,
      is_linked: true,
      is_tracked: true
    }));
    const { ctx, requests } = bootStudioVm('dashboard', {
      pathname: '/creators',
      fetchHandler: async (url) => {
        if (url.includes('/api/folders/5/creators') && url.includes('linked_ids=true')) {
          return jsonRes({
            success: true,
            folder_id: 5,
            total: 60,
            linked_ids: Array.from({ length: 60 }, (_, i) => 101 + i)
          });
        }
        if (url.includes('/api/folders/5/creators')) {
          const u = new URL(url, 'http://localhost:3000');
          const limit = Number(u.searchParams.get('limit') || 10);
          const page = Number(u.searchParams.get('page') || 1);
          const offset = (page - 1) * limit;
          const batch = makePage(101 + offset, Math.min(limit, Math.max(0, 60 - offset)));
          return jsonRes({
            success: true,
            folder_id: 5,
            creators: batch,
            total: 60,
            limit,
            offset,
            has_more: (offset + batch.length) < 60,
            pagination: { page, limit, offset, total: 60, total_pages: Math.ceil(60 / limit), has_more: (offset + batch.length) < 60 }
          });
        }
        return jsonRes({ success: true, competitors: [], items: [] });
      }
    });
    const app = ctx.dashboardApp();
    app.scopedFolderId = 5;
    await app.loadFolderCreators(5);
    assert.equal(requests.filter((r) => r.url.includes('/api/folders/5/creators')).length, 1, 'PR #43: loadFolderCreators must make strictly 1 paginated request');
    assert.deepEqual([app.competitors.length, app.competitorTotal, app.totalCompetitorPages], [10, 60, 6]);
    assert.equal(app.folderCreatorMap[5].size, 10, 'Page-1 load records linked IDs from active page without serial 20-page waterfall');

    // Reset map and verify Assign Existing modal hydrates all 60 linked IDs via linked_ids=true
    app.folderCreatorMap = {};
    app._competitorsLoaded = true;
    app.openAssignExistingCreatorModal();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(requests.some((r) => r.url.includes('linked_ids=true')), 'Assign modal must fetch linked_ids=true');
    assert.equal(app.folderCreatorMap[5].size, 60);
    assert.equal(app.folderCreatorMap[5].has(142), true);
  });

  it('uses server pagination (never limit=1000) + board_kpis on Board Detail & forwards curator scope in bulk filter', async () => {
    const { ctx, requests } = bootStudioVm('dashboard', {
      pathname: '/creators',
      fetchHandler: async (url) => {
        if (url.startsWith('/api/creators/all-pins')) {
          const u = new URL(url, 'http://localhost:3000');
          const offset = Number(u.searchParams.get('offset') || 0);
          const limit = Number(u.searchParams.get('limit') || 50);
          return jsonRes({
            success: true,
            total: 140,
            limit,
            offset,
            has_more: offset + 40 < 140,
            board_kpis: { total_pins: 140, indexed_pins: 140, total_saves: 54200, winning_pins_count: 29, product_pins_count: 17 },
            pins: Array.from({ length: 40 }, (_, i) => ({
              pin_id: String(300000000000000 + offset + i),
              title: `Pin ${offset + i + 1}`,
              save_count: 200 + i
            }))
          });
        }
        if (url.startsWith('/api/creators/tracked-pins/bulk')) {
          return jsonRes({ success: true, enrolled_count: 55, total_tracked: 55 });
        }
        return jsonRes({ success: true, items: [], pins: [], total: 0 });
      }
    });
    const app = ctx.dashboardApp();
    app.activeCreator = { id: 77, username: 'alpha_creator', is_tracked: true, has_full_sweep: true, watchlist_mode: 'full_sweep' };
    app.activeBoardCreator = app.activeCreator;
    app.activeBoard = { board_id: '987654321012345', name: 'Dinner Recipes', pin_count: 140 };
    app.activeBoardName = 'Dinner Recipes';
    app.boardPinsPageSize = 50;
    app.boardPinsPage = 3;
    await app.fetchBoardPinsPage({ force: true });

    const allPinsReq = requests.find((r) => r.url.startsWith('/api/creators/all-pins'));
    assert.ok(allPinsReq, 'Expected /api/creators/all-pins request');
    assert.ok(!allPinsReq.url.includes('limit=1000'), 'Must never request limit=1000');
    assert.ok(allPinsReq.url.includes('limit=50'), 'Must request page size limit=50');
    assert.ok(allPinsReq.url.includes('offset=100'), 'Page 3 with size 50 must request offset=100');
    assert.ok(allPinsReq.url.includes('include_board_kpis=true'), 'Must request include_board_kpis=true');
    assert.equal(app.boardPinsTotal, 140);
    assert.equal(app.boardPinsKpis.total_saves, 54200);
    assert.equal(app.boardPinsKpis.winning_pins_count, 29);

    // Curator scope forwarding in Select All Filtered bulk track
    app.includeCurators = true;
    app.selectAllFilteredMode = true;
    const filterPayload = app.buildPinFilterPayload();
    assert.equal(filterPayload.include_curators, true);
    assert.equal(filterPayload.scope, 'ecosystem');
    await app.bulkTrackCreatorPins();
    const bulkReq = requests.find((r) => r.url === '/api/creators/tracked-pins/bulk');
    assert.ok(bulkReq, 'Expected POST /api/creators/tracked-pins/bulk');
    const parsed = JSON.parse(bulkReq.body);
    assert.equal(parsed.include_curators, true);
    assert.equal(parsed.scope, 'ecosystem');
  });

  it('[#14] skips /api/creators & /api/watchlist on direct /creators/@alpha/boards and avoids duplicate boards fetch + S9 422 guard', async () => {
    const { ctx, requests } = bootStudioVm('dashboard', {
      pathname: '/creators/@alpha/boards',
      fetchHandler: async (url, rec) => {
        if (url.startsWith('/api/creators/detail')) {
          return jsonRes({
            success: true,
            profile: { id: 77, username: 'alpha', display_name: 'Alpha', total_boards: 2 },
            boards: [
              { board_id: '111', name: 'Board A', pin_count: 80 },
              { board_id: '222', name: 'Board B', pin_count: 40 }
            ]
          });
        }
        if (url === '/api/watchlist' && rec?.method === 'POST') {
          return jsonRes({ success: false, error: 'PERSONAL_ACCOUNT_NOT_SUPPORTED', message: 'Personal accounts cannot be tracked.' }, 422);
        }
        if (url === '/api/watchlist' || url.startsWith('/api/watchlist?')) {
          return jsonRes({ success: true, items: [] });
        }
        if (url === '/api/creators' || url.startsWith('/api/creators?')) {
          return jsonRes({ success: true, competitors: [{ id: 77, username: 'alpha' }, { id: 99, username: 'personal_user' }] });
        }
        return jsonRes({ success: true, items: [], folders: [], boards: [], pins: [], urls: [] });
      }
    });
    const app = ctx.dashboardApp();
    app.$watch = () => {};
    app.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
    await app.initDashboard();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(requests.some((r) => r.url === '/api/creators' || r.url.startsWith('/api/creators?')), false, 'Direct creator boot must skip /api/creators hub list');
    assert.equal(requests.some((r) => r.url.startsWith('/api/watchlist')), false, 'Direct creator boot must skip /api/watchlist');
    assert.equal(requests.some((r) => r.url.startsWith('/api/creators/boards')), false, 'Direct /boards tab must reuse freshDetail.boards without duplicate fetch');
    assert.equal(app.activeCreatorBoards.length, 2);

    // Navigating back to Hub lazily loads /api/creators
    app.closeCreatorProfile();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.some((r) => r.url.startsWith('/api/creators?') || r.url === '/api/creators'), true, 'Returning to Hub must lazily load /api/creators');

    // S9: 422 personal rejection via shared createWatchlistToggleMixin marks creator personal
    const personalTarget = { id: 99, username: 'personal_user' };
    await app.toggleCreatorWatchlist(personalTarget);
    const patched = (app.competitors || []).find((c) => c.username === 'personal_user');
    assert.equal(patched?.is_personal_account, true, '422 personal account rejection must mark creator personal');
  });
});

describe('125.7 Domains Studio UI ([P1-16], [#14])', () => {
  it('sends export=csv&for_export=true, emits nested header_counts, and paginates >25 pinned domains', async () => {
    const { ctx, win, requests, dispatched } = bootStudioVm('domains', {
      pathname: '/domains',
      fetchHandler: async (url) => {
        if (url.startsWith('/api/domains?') && url.includes('for_export=true')) {
          return jsonRes({
            success: true,
            domains: Array.from({ length: 120 }, (_, i) => ({
              domain: `d${i + 1}.example.com`, total_pins: 10, total_saves: 500, avg_daily_velocity: 3.1
            }))
          });
        }
        if (url.startsWith('/api/folders/5/domains')) {
          if (url.includes('offset=50')) {
            return jsonRes({
              success: true,
              domains: Array.from({ length: 10 }, (_, i) => ({ domain: `p${51 + i}.example.com` })),
              total: 60, limit: 50, offset: 50, has_more: false, pinned_domain_count: 60
            });
          }
          return jsonRes({
            success: true,
            domains: Array.from({ length: 50 }, (_, i) => ({ domain: `p${i + 1}.example.com` })),
            total: 60, limit: 50, offset: 0, has_more: true, pinned_domain_count: 60
          });
        }
        return jsonRes({ success: true });
      }
    });
    const app = ctx.domainsApp('', '5');
    app.$watch = () => {};
    app.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
    app.scopedFolderId = '5';
    await app.fetchPinnedDomains('5');
    assert.equal(app.pinnedDomains.size, 60, 'fetchPinnedDomains must paginate across all 60 pinned domains');
    assert.equal(app.pinnedDomains.has('p60.example.com'), true);

    await app.togglePinDomain('newsite.example.com');
    const busEv = dispatched.find((ev) => ev?.type === 'pae:campaign-counts-updated');
    assert.ok(busEv, 'togglePinDomain must emit pae:campaign-counts-updated');
    assert.equal(String(busEv.detail.folder_id), '5');
    assert.equal(busEv.detail.header_counts.pinned_domain_count, 61, 'Must emit nested header_counts.pinned_domain_count');
    // Verify Phase 0 PAE.applyCampaignCountsEvent consumes it cleanly
    const mockHeader = { scopedFolderId: 5, activeFolder: { id: 5, header_counts: { pinned_domain_count: 60 } } };
    win.PAE.applyCampaignCountsEvent(mockHeader, busEv.detail);
    assert.equal(mockHeader.activeFolder.header_counts.pinned_domain_count, 61);

    app.totalDomains = 120;
    await app.downloadDomainsCsv();
    const csvReq = requests.find((r) => r.url.startsWith('/api/domains?') && r.url.includes('limit=10000'));
    assert.ok(csvReq, 'CSV export must request limit=10000');
    assert.ok(csvReq.url.includes('export=csv'), 'CSV export must include export=csv');
    assert.ok(csvReq.url.includes('for_export=true'), 'CSV export must include for_export=true');
  });

  it('[#14] skips /api/domains leaderboard & /api/watchlist on direct /domains/:domain boot and loads lazily on closeDossier', async () => {
    const { ctx, requests } = bootStudioVm('domains', {
      pathname: '/domains/recipes.example',
      fetchHandler: async (url) => {
        if (url.startsWith('/api/domains/dossier')) {
          return jsonRes({
            success: true,
            domain: 'recipes.example',
            is_watchlisted: true,
            metrics: { total_pins: 12, total_saves: 4000 },
            articles: [],
            creators: []
          });
        }
        if (url.startsWith('/api/domains?')) return jsonRes({ success: true, domains: [], total: 0 });
        if (url.startsWith('/api/watchlist')) return jsonRes({ success: true, items: [] });
        return jsonRes({ success: true, folders: [], domains: [] });
      }
    });
    const app = ctx.domainsApp('recipes.example', '');
    app.$watch = () => {};
    app.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
    await app.init();

    assert.equal(requests.some((r) => r.url.startsWith('/api/domains/dossier')), true, 'Must hydrate requested dossier immediately');
    assert.equal(requests.some((r) => r.url.startsWith('/api/domains?')), false, 'Direct /domains/:domain must skip /api/domains leaderboard on boot');
    assert.equal(requests.some((r) => r.url.startsWith('/api/watchlist')), false, 'Direct /domains/:domain must skip /api/watchlist?limit=500 on boot');

    app.closeDossier();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(requests.some((r) => r.url.startsWith('/api/domains?')), true, 'closeDossier must lazily load /api/domains leaderboard');
    assert.equal(requests.some((r) => r.url.startsWith('/api/watchlist')), true, 'closeDossier must lazily load /api/watchlist');
  });
});

describe('125.8 Pin Details Studio UI ([P1-17])', () => {
  it('tracks incremental tracked_count across pages, selects all filtered across pages, and resets server cache on Sync', async () => {
    const makeNodes = (start, count) => Array.from({ length: count }, (_, i) => ({
      pin_id: String(500000000000000 + start + i),
      title: `Rel ${start + i}`,
      save_count: 100 + i,
      daily_save_velocity: 10 - i * 0.1,
      is_tracked: false,
      is_linkless: false,
      domain: 'blog.example'
    }));
    const { ctx, requests } = bootStudioVm('pin-details', {
      pathname: '/pin/123456789012345',
      fetchHandler: async (url, rec) => {
        if (url.startsWith('/api/pins/123456789012345/related-pins?')) {
          const u = new URL(url, 'http://localhost:3000');
          const offset = Number(u.searchParams.get('offset') || 0);
          const limit = Number(u.searchParams.get('limit') || 10);
          if (limit >= 500) {
            return jsonRes({
              success: true,
              filtered_total: 25,
              total_related_pins: 50,
              nodes: offset === 0 ? makeNodes(1, 25) : []
            });
          }
          return jsonRes({
            success: true,
            filtered_total: 25,
            total_related_pins: 50,
            summary: { total_extracted: 50, tracked_count: 25 },
            nodes: makeNodes(offset + 1, 10)
          });
        }
        if (url === '/api/pins/123456789012345/related-pins/track') {
          const parsed = rec?.body ? JSON.parse(rec.body) : {};
          const ids = Array.isArray(parsed.candidate_pin_ids)
            ? parsed.candidate_pin_ids
            : (parsed.candidate_pin_id ? [parsed.candidate_pin_id] : []);
          return jsonRes({
            success: true,
            is_tracked: true,
            is_watchlisted: true,
            destination: 'watchlist',
            tracked_ids: ids,
            newly_tracked_count: ids.length
          });
        }
        return jsonRes({ success: true });
      }
    });

    const app = ctx.pinDetailApp('123456789012345');
    app.$watch = () => {};
    app.$nextTick = (fn) => { if (typeof fn === 'function') fn(); };
    app.relatedTargetFolderId = 'watchlist';
    app.dossier = {
      pin_id: '123456789012345',
      creative: { title: 'Seed Pin', clean_domain: 'seed.example' },
      metrics: { save_count: 900 },
      related_pins: {
        seed_status: 'crawled',
        total_related_pins: 50,
        filtered_total: 25,
        summary: { total_extracted: 50, tracked_count: 25 },
        nodes: makeNodes(1, 10)
      }
    };
    app.relatedServerNodes = makeNodes(11, 10);
    app._relatedServerPaged = true;
    app.relatedServerFilteredTotal = 25;

    // 1. Single track increments total from 25 -> 26 (NOT overwritten with page count 1!)
    await app.trackRelatedPin(app.relatedServerNodes[0]);
    assert.equal(app.dossier.related_pins.summary.tracked_count, 26, 'Single track must increment total tracked_count from 25 to 26');

    // 2. Bulk track increments total from 26 -> 28 (NOT overwritten with page count 3!)
    app.relatedSelectedIds = [app.relatedServerNodes[1].pin_id, app.relatedServerNodes[2].pin_id];
    await app.bulkTrackSelectedRelatedPins();
    assert.equal(app.dossier.related_pins.summary.tracked_count, 28, 'Bulk track must increment total tracked_count from 26 to 28');

    // 3. Select All Filtered across multi-page fetches all 25 filtered pin IDs
    app.relatedSelectedIds = [];
    await app.selectAllFilteredRelated();
    assert.equal(app.relatedSelectedIds.length, 25, 'selectAllFilteredRelated must select all 25 multi-page filtered pins');

    // 4. Sync / _applyDossierData clears _relatedServerPaged and re-fetches active filtered page
    app.relatedLinkFilter = 'linked';
    const beforeCount = requests.filter((r) => r.url.includes('/related-pins?')).length;
    app._applyDossierData({
      pin_id: '123456789012345',
      creative: { title: 'Synced Pin', clean_domain: 'seed.example' },
      metrics: { save_count: 950 },
      related_pins: {
        seed_status: 'crawled',
        total_related_pins: 50,
        filtered_total: 50,
        summary: { total_extracted: 50, tracked_count: 28 },
        nodes: makeNodes(1, 10)
      }
    });
    await new Promise((r) => setTimeout(r, 15));
    const afterReqs = requests.filter((r) => r.url.includes('/related-pins?'));
    assert.ok(afterReqs.length > beforeCount, '_applyDossierData must re-fetch active filtered related-pins page on Sync');
    assert.ok(afterReqs[afterReqs.length - 1].url.includes('link_filter=linked'), 'Re-fetched page must preserve active link_filter=linked');
  });
});
