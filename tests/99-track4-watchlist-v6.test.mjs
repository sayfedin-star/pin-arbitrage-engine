/**
 * tests/99-track4-watchlist-v6.test.mjs
 *
 * Track 4 — Workspace Watchlist V6 Overhaul, Domain Bridge & Sub-Second Zero-Cookie Pulse.
 * Zero `node:fs` reads; zero public IPv4 dials.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-service.mjs';
import { WATCHLIST_GET_200_SCHEMA } from '../src/routes/schemas/hot-responses.mjs';
import { extractHashtagsFromNotes, appendHashtagToNotes, removeHashtagFromNotes, attachHydratedCreatorFields } from '../src/modules/workspaces/watchlist-helpers.mjs';
import { domainIntelligenceCache, creatorIntelligenceCache, foldersListCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { checkPinterestCircuitBreaker, tripPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makePinterestUserRes(data, httpStatus = 200) {
  if (httpStatus === 404) {
    return makeJsonRes({ resource_response: { status: 'failure', http_status: 404, error: { http_status: 404, message: 'User not found' } } }, 404);
  }
  return makeJsonRes({ resource_response: { status: 'success', http_status: 200, data } }, 200);
}

describe('99. Track 4 — Watchlist V6 UI Canvas, 3-Tab Studio, VM & <120 KiB SSR Budget', () => {
  it('restores dark/light canvas, enforces strictly 3 tabs, retires Next Sweep/Sweep Mode/My Accounts, and passes <120 KiB 35-campaign SSR', async () => {
    const html = getWatchlistPageHtml();
    assert.match(html, /<body[^>]*bg-slate-50\s+dark:bg-slate-950\s+text-slate-900\s+dark:text-slate-100/);
    assert.equal(/<body[^>]*pae-surface/.test(html), false, '<body> must NOT carry pae-surface');
    assert.ok(html.includes('Creators') && html.includes('Domains') && html.includes('Pins'));
    assert.equal(/\bMy Accounts\b|\bSweep Mode\b|\bNext Sweep\b/i.test(html), false);
    assert.ok(html.includes('Watched Domains') && html.includes('Metrics (M)') && html.includes('Full Sweep (F)') && html.includes('Paused'));
    assert.ok(html.includes('All Activity') && html.includes('All #Tags') && html.includes('# Full'));
    assert.ok(html.includes('Total audience') && html.includes('Impressions') && html.includes('Total Pins') && html.includes('Boards') && html.includes('Activity'));
    assert.ok(html.includes('formatUtcDateTime(item.creator_last_pin_at)'), 'Watchlist Activity tooltip must use strict UTC date+time');
    assert.equal(/\bx-html\b|\binnerHTML\b|:data-lucide=/.test(html), false);
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, 'Zero raw Unicode emojis');

    const folders35 = Array.from({ length: 35 }, (_, i) => ({ id: i + 1, workspace_id: 1, name: `Campaign ${i + 1}`, color: '#475569', icon: 'folder', keyword_count: 10, pin_count: 25, is_archived: false }));
    const ssrSql = createMockSql((q) => {
      if (q.includes('FROM workspaces')) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 35 }];
      return q.includes('FROM keyword_folders') ? folders35 : [];
    });
    const app = await createPooledTestApp({ sql: ssrSql });
    try {
      const res = await app.inject({ method: 'GET', url: '/watchlist', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(res.statusCode, 200);
      assert.ok(Buffer.byteLength(res.body, 'utf8') < 120 * 1024, '35-campaign /watchlist SSR must stay < 120 KiB');
    } finally { await app.close(); }
  });

  it('drives V6 VM filtering, Zero-DDL #tags, uncapped >10M metrics, Totals footer, sorting, and bulk actions across all 3 tabs', async () => {
    const reqs = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('watchlist').code,
      factoryExpr: 'window.watchlistApp()', pathname: '/watchlist',
      fetchImpl: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        reqs.push({ url: String(url), method, body });
        if (String(url) === '/api/watchlist' && method === 'POST' && Array.isArray(body?.ids)) return makeJsonRes({ success: true, bulk: true, updated_count: body.ids.length, synced_count: body.ids.length, dispatched_count: 0, items: [] });
        if (String(url) === '/api/watchlist' && method === 'DELETE' && Array.isArray(body?.ids)) return makeJsonRes({ success: true, bulk: true, removed_count: body.ids.length });
        if (String(url).startsWith('/api/watchlist/') && method === 'PATCH') return makeJsonRes({ success: true, item: { id: 1, notes: body?.notes || '', tags: ['vip', 'food'] } });
        return makeJsonRes({ success: true, items: [], counts: { all: 0, creator: 0, domain: 0, pin: 0 }, watched_domains: [] });
      }
    });
    const vm = rig.appInstance;
    assertAlpineTemplateBindings({ html: getWatchlistPageHtml(), appInstance: vm, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'watchlist-v6-vm' });

    assert.deepEqual([vm.formatWatchlistMetric(14500000), vm.formatWatchlistMetric(10000001), vm.formatWatchlistDelta(250000, 14500000)], ['14.5M', '10M+', '+250K']);
    assert.equal(vm.formatWatchlistDelta(5000, 10000001), '', 'Must suppress delta on exact 10,000,001 sentinel');
    vm.showExactNumbers = true;
    assert.deepEqual([vm.formatWatchlistMetric(14500000), vm.formatWatchlistMetric(10000001), vm.formatWatchlistDelta(-1200, 500000)], ['14,500,000', '10M+', '-1,200']);
    vm.showExactNumbers = false;

    vm.items = [
      {
        id: 1, entity_type: 'creator', entity_key: 'bakeralpha', creator_display_name: 'Baker Alpha',
        sweep_mode: 'metrics_only', is_paused: false, notes: 'Core rival #Food #VIP', tags: ['food', 'vip'],
        linked_watched_domains: ['alpha-bakes.com'], creator_verified_domain: 'alpha-bakes.com',
        creator_monthly_reach: 14500000, creator_delta_reach_24h: 250000, creator_profile_views: 3200000,
        creator_delta_views_24h: 50000, creator_total_pins: 4200, creator_total_boards: 38,
        creator_activity_days: 2, creator_activity_bucket: 'active_7d', creator_activity_label: '2d ago'
      },
      {
        id: 2, entity_type: 'creator', entity_key: 'craftbeta', creator_display_name: 'Craft Beta',
        sweep_mode: 'full_sweep', is_paused: true, notes: 'DIY #Crafts', tags: ['crafts'],
        linked_watched_domains: [], creator_verified_domain: 'craftbeta.org',
        creator_monthly_reach: 800000, creator_delta_reach_24h: -12000, creator_profile_views: 150000,
        creator_delta_views_24h: -3000, creator_total_pins: 900, creator_total_boards: 14,
        creator_activity_days: 120, creator_activity_bucket: 'dormant', creator_activity_label: '4mo ago'
      },
      { id: 10, entity_type: 'domain', entity_key: 'alpha-bakes.com', domain_total_pins: 50, domain_total_saves: 12000 },
      { id: 20, entity_type: 'pin', entity_key: '1098245059167667976', pin_title: 'Brioche Loaf', pin_domain: 'alpha-bakes.com', has_dossier: true }
    ];

    assert.deepEqual({ ...vm.creatorSegmentCounts }, { all: 2, watched_domains: 1, metrics_only: 1, full_sweep: 1, paused: 1 });
    assert.deepEqual(Array.from(vm.availableCreatorTags, (x) => x.tag), ['crafts', 'food', 'vip']);
    assert.deepEqual([vm.creatorTotals.monthly_reach, vm.creatorTotals.total_pins, vm.creatorTotals.total_boards, vm.creatorTotals.active_7d_count], [15300000, 5100, 52, 1]);

    vm.setCreatorSegment('watched_domains');
    assert.deepEqual(Array.from(vm.filteredCreators, (c) => c.entity_key), ['bakeralpha']);
    vm.resetCreatorFilters();
    vm.searchQuery = 'alpha-bakes.com';
    assert.deepEqual(Array.from(vm.filteredCreators, (c) => c.entity_key), ['bakeralpha']);
    vm.searchQuery = '#crafts';
    assert.deepEqual(Array.from(vm.filteredCreators, (c) => c.entity_key), ['craftbeta']);
    vm.resetCreatorFilters();
    vm.creatorActivityFilter = 'dormant';
    assert.deepEqual(Array.from(vm.filteredCreators, (c) => c.entity_key), ['craftbeta']);
    vm.resetCreatorFilters();
    vm.toggleCreatorSort('total_boards');
    assert.deepEqual(Array.from(vm.filteredCreators, (c) => c.entity_key), ['bakeralpha', 'craftbeta']);
    vm.toggleCreatorSort('total_boards');
    assert.deepEqual(Array.from(vm.filteredCreators, (c) => c.entity_key), ['craftbeta', 'bakeralpha']);

    vm.toggleSelectAllVisible('creator');
    assert.deepEqual(Array.from(vm.selectedCreatorIds), [2, 1]);
    await vm.bulkSetCreatorMode('full_sweep');
    assert.ok(reqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.bulk_action === 'set_mode' && r.body?.sweep_mode === 'full_sweep'));

    vm.selectedCreatorIds = [1];
    vm.bulkTagInput = '#Summer2026';
    await vm.submitBulkAddTag();
    assert.ok(reqs.some((r) => r.url === '/api/watchlist' && r.method === 'POST' && r.body?.bulk_action === 'add_tag' && r.body?.tag === '#Summer2026'));

    const csvExports = [];
    vm.paeExportCsv = (filename, rows) => csvExports.push({ filename, rows });
    vm.items = [
      { id: 10, entity_type: 'domain', entity_key: 'alpha-bakes.com', domain_total_pins: 50, domain_total_saves: 12000 },
      { id: 20, entity_type: 'pin', entity_key: '1098245059167667976', pin_title: 'Brioche Loaf', pin_domain: 'alpha-bakes.com', has_dossier: true }
    ];
    vm.selectedDomainIds = [10];
    vm.exportSelectedWatchlistCsv('domain');
    vm.selectedPinIds = [20];
    vm.exportSelectedWatchlistCsv('pin');
    assert.deepEqual(csvExports.map((e) => e.filename), ['watchlist-domains.csv', 'watchlist-pins.csv']);

    vm.confirmAction = async () => true;
    await vm.bulkRemoveSelected('domain');
    assert.ok(reqs.some((r) => r.url === '/api/watchlist' && r.method === 'DELETE' && Array.isArray(r.body?.ids) && r.body.ids[0] === 10));
  });
});

describe('99. Track 4 — Zero-DDL #Tags, Domain Bridge & Short-Circuited 3-Tier Activity', () => {
  it('parses/appends/removes Zero-DDL #tags safely without colliding on HTML entities', () => {
    assert.deepEqual(extractHashtagsFromNotes('Top Chef&#39;s pick #Food_Blog, #VIP! #food_blog'), ['food_blog', 'vip']);
    assert.equal(appendHashtagToNotes('Core rival #vip', '#Food'), 'Core rival #vip #food');
    assert.equal(appendHashtagToNotes('Core rival #vip', 'VIP'), 'Core rival #vip');
    assert.equal(removeHashtagFromNotes('Core rival #vip #food', '#vip'), 'Core rival #food');
  });

  it('bridges watched domains via verified website + pinned URLs, isolates WS1/WS2, and short-circuits Activity SQL when metadata is fresh', async () => {
    const recentIso = new Date(Date.now() - 2 * 86400_000).toISOString();
    const boardIso = new Date(Date.now() - 18 * 86400_000).toISOString();

    const fastSql = createMockSql((q) => {
      if (q.includes('FROM workspace_watchlist w')) {
        return [
          {
            id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'bakerpro', sweep_mode: 'metrics_only', is_paused: false,
            notes: 'Star #Baking', competitor_id: 77, creator_display_name: 'Baker Pro',
            creator_website_url: 'https://www.bakerpro.com', creator_monthly_reach: 14500000, creator_profile_views: 2100000,
            creator_total_pins: 1800, creator_total_boards: 24,
            creator_last_pin_at: recentIso, creator_metadata: { domain_verified: true }
          },
          { id: 10, workspace_id: 1, entity_type: 'domain', entity_key: 'bakerpro.com' },
          { id: 11, workspace_id: 1, entity_type: 'domain', entity_key: 'pinnedbrand.io' }
        ];
      }
      if (q.includes("entity_type = 'domain'") && q.includes('SELECT LOWER(TRIM(entity_key))')) return [{ domain: 'bakerpro.com' }, { domain: 'pinnedbrand.io' }];
      if (q.includes('FROM universal_master_pins') && q.includes('ANY(')) return [{ creator_key: 'bakerpro', domain: 'pinnedbrand.io' }];
      return [];
    });

    const fastRes = await listWatchlist(fastSql, { workspaceId: 1 });
    assert.deepEqual(fastRes.items[0].tags, ['baking']);
    assert.deepEqual(fastRes.items[0].linked_watched_domains, ['bakerpro.com', 'pinnedbrand.io']);
    assert.equal(fastRes.items[0].linked_watched_domain, 'bakerpro.com');
    assert.equal(fastRes.items[0].creator_activity_bucket, 'active_7d');
    assert.equal(fastRes.items[0].creator_last_pin_source, 'profile');
    assert.equal(fastSql.calls.some((c) => c.sql.includes('FROM competitor_boards') && c.sql.includes('MAX(last_pinned_at)')), false, 'Must short-circuit board Activity query');

    const fallbackSql = createMockSql((q) => {
      if (q.includes('FROM workspace_watchlist w')) {
        return [{
          id: 2, workspace_id: 2, entity_type: 'creator', entity_key: 'bakerpro', sweep_mode: 'metrics_only', is_paused: false,
          competitor_id: 77, creator_website_url: 'https://www.bakerpro.com', creator_metadata: { domain_verified: true }
        }];
      }
      if (q.includes('FROM competitor_boards cb') && q.includes('MAX(cb.last_pinned_at)')) return [{ competitor_id: 77, last_board_pin_at: boardIso }];
      return [];
    });
    const ws2Res = await listWatchlist(fallbackSql, { workspaceId: 2 });
    assert.deepEqual(ws2Res.items[0].linked_watched_domains, [], 'WS2 must never bleed WS1 watched domains');
    assert.equal(ws2Res.items[0].creator_activity_bucket, 'recent_30d');
    assert.equal(ws2Res.items[0].creator_last_pin_source, 'boards');
  });
});

describe('99. Track 4 — Route-Layer Gate-Before-Insert Pulse, <1s M Sync, Bulk & Cross-Studio Cache Bust', () => {
  it('gates M enrollment BEFORE insert: 30d negative cache, live 422 personal/dead & 404 missing (0 orphan rows), live 201 hydrated, and offline test isolation', async () => {
    const postCreator = (app, key, notes = '') => app.inject({
      method: 'POST', url: '/api/watchlist',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { entity_type: 'creator', entity_key: key, sweep_mode: 'metrics_only', notes }
    });
    const hasOrphanInsert = (s) => s.calls.some((c) => /INSERT INTO\s+(competitor_profiles|workspace_watchlist)/i.test(c.sql));

    // 1. Live personal account -> 422 + 30d negative cache + 0 orphan rows
    const personalSql = createMockSql(() => []);
    const personalApp = await createPooledTestApp({ sql: personalSql });
    try {
      await withMockedGlobalFetch(
        async () => makePinterestUserRes({ username: 'myhobby', full_name: 'My Hobby', account_type: 'personal', is_partner: false, profile_reach: 0, profile_views: 0, pin_count: 15 }),
        async () => {
          const res = await postCreator(personalApp, '@myhobby');
          assert.equal(res.statusCode, 422);
          assert.equal(res.json().error, 'PERSONAL_ACCOUNT_NOT_ELIGIBLE');
          assert.equal(res.json().is_personal_account, true);
          assert.equal(hasOrphanInsert(personalSql), false, 'Personal rejection must leave 0 orphan rows');
          assert.ok(personalSql.calls.some((c) => c.sql.includes('INSERT INTO trends_cache') && (c.sql.includes('creator_non_business') || c.values.includes('creator_non_business'))));
        }
      );

      // 2. Live dead shell -> 422 + 0 orphan rows; Live missing -> 404 + 0 orphan rows
      const deadSql = createMockSql(() => []);
      const deadApp = await createPooledTestApp({ sql: deadSql });
      try {
        await withMockedGlobalFetch(
          async () => makePinterestUserRes({ username: 'emptybiz', full_name: 'Empty Biz', account_type: 'business', is_partner: true, profile_reach: 0, profile_views: 0, pin_count: 0 }),
          async () => {
            const res = await postCreator(deadApp, 'emptybiz');
            assert.equal(res.statusCode, 422);
            assert.equal(res.json().error, 'CREATOR_NOT_ELIGIBLE');
            assert.equal(hasOrphanInsert(deadSql), false, 'Dead shell rejection must leave 0 orphan rows');
          }
        );
        await withMockedGlobalFetch(
          async () => makePinterestUserRes(null, 404),
          async () => {
            const res = await postCreator(deadApp, 'ghost_user_404');
            assert.equal(res.statusCode, 404);
            assert.equal(res.json().error, 'CREATOR_NOT_FOUND');
            assert.equal(hasOrphanInsert(deadSql), false, '404 rejection must leave 0 orphan rows');
          }
        );
      } finally { await deadApp.close(); }

      // 3. 30-day negative cache hit short-circuits before fetch
      let fetchCalled = false;
      const negSql = createMockSql((q, vals) => (q.includes('FROM trends_cache') && vals.includes('creator_non_business')
        ? [{ filter_key: 'cached_personal', payload: { classification: 'personal', is_personal_account: true } }]
        : []));
      const negApp = await createPooledTestApp({ sql: negSql });
      try {
        await withMockedGlobalFetch(async () => { fetchCalled = true; return makeJsonRes({}, 500); }, async () => {
          const res = await postCreator(negApp, 'cached_personal');
          assert.equal(res.statusCode, 422);
          assert.equal(fetchCalled, false, '30-day negative cache must short-circuit before fetch');
        });
      } finally { await negApp.close(); }

      // 4. Live valid business creator -> 201 hydrated in <700ms
      const bizSql = createMockSql((q) => {
        if (q.includes('INSERT INTO competitor_profiles')) {
          return [{
            id: 501, username: 'artisanbaking', display_name: 'Artisan Baking',
            website_url: 'https://artisanbaking.com', monthly_reach: 14500000, profile_views: 2400000,
            total_pins: 3100, total_boards: 48, follower_count: 190000, delta_reach_24h: 0, delta_views_24h: 0,
            last_synced_at: new Date().toISOString(), last_pin_at: new Date().toISOString(), metadata: { domain_verified: true }
          }];
        }
        if (q.includes('INSERT INTO workspace_watchlist')) {
          return [{ id: 88, workspace_id: 1, entity_type: 'creator', entity_key: 'artisanbaking', sweep_mode: 'metrics_only', is_paused: false, notes: '#bakery' }];
        }
        return [];
      });
      const bizApp = await createPooledTestApp({ sql: bizSql });
      try {
        await withMockedGlobalFetch(
          async () => makePinterestUserRes({
            username: 'artisanbaking', full_name: 'Artisan Baking', account_type: 'business', is_partner: true,
            website_url: 'https://artisanbaking.com', domain_verified: true,
            profile_reach: 14500000, profile_views: 2400000, pin_count: 3100, board_count: 48, follower_count: 190000,
            last_pin_save_time: new Date().toISOString()
          }),
          async () => {
            const started = Date.now();
            const res = await postCreator(bizApp, 'artisanbaking', '#bakery');
            assert.equal(res.statusCode, 201);
            assert.ok(Date.now() - started < 700, 'Hydrated M enrollment must return in <700ms');
            const body = res.json();
            assert.equal(body.pulse_hydrated, true);
            assert.equal(body.item.creator_monthly_reach, 14500000);
            assert.equal(body.item.creator_total_boards, 48);
            assert.equal(body.item.creator_verified_domain, 'artisanbaking.com');
            assert.equal(body.item.creator_last_pin_source, 'profile');
            assert.deepEqual(body.item.tags, ['bakery']);
          }
        );
      } finally { await bizApp.close(); }
      const offSql = createMockSql((q) => (q.includes('INSERT INTO workspace_watchlist') ? [{ id: 91, workspace_id: 1, entity_type: 'creator', entity_key: 'offline_creator', sweep_mode: 'metrics_only', is_paused: false, notes: '' }] : []));
      const offApp = await createPooledTestApp({ sql: offSql });
      try {
        const res = await postCreator(offApp, 'offline_creator');
        assert.equal(res.statusCode, 201, 'Unmocked NODE_ENV=test enrollment must stay offline and return 201');
      } finally { await offApp.close(); }
    } finally { await personalApp.close(); }
  });

  it('executes <1s inline M sync (200 + 429 breaker + paused preserved) vs F 202 async, bulk mutations, and WS-isolated cross-studio cache busting', async () => {
    const syncSql = createMockSql((q, vals) => {
      if (q.includes('SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused')) {
        if (vals.includes(16)) return [{ id: 16, workspace_id: 1, entity_type: 'creator', entity_key: 'fullsweeper', sweep_mode: 'full_sweep', is_paused: false }];
        return [{ id: 15, workspace_id: 1, entity_type: 'creator', entity_key: 'fastpulse', sweep_mode: 'metrics_only', is_paused: true }];
      }
      if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, execution_mode: 'fleet', updated_at: null }];
      if (q.includes('SELECT id, username, display_name, monthly_reach, profile_views, follower_count, following_count, total_pins, avatar_url, updated_at')) {
        return [{ id: 300, username: 'fastpulse', display_name: 'Fast Pulse', monthly_reach: 14800000, profile_views: 2500000, follower_count: 185000, total_pins: 2200, avatar_url: 'javascript:alert(1)' }];
      }
      if (q.includes('SELECT id FROM competitor_profiles') || q.includes('INSERT INTO competitor_profiles')) {
        return [{
          id: 300, username: 'fastpulse', display_name: 'Fast Pulse', avatar_url: 'javascript:alert(1)',
          monthly_reach: 14800000, profile_views: 2500000, follower_count: 185000, total_pins: 2200, total_boards: 31,
          website_url: 'https://fastpulse.co', last_synced_at: new Date().toISOString()
        }];
      }
      if (q.includes('SELECT username FROM competitor_profiles WHERE id =')) return [{ username: 'fastpulse' }];
      if (q.includes('FROM workspace_watchlist') && q.includes('id = ANY(')) {
        if (Array.isArray(vals[1]) && vals[1].includes(17)) {
          return [
            { id: 15, entity_type: 'creator', entity_key: 'fastpulse', sweep_mode: 'metrics_only', is_paused: false, notes: 'old' },
            { id: 17, entity_type: 'creator', entity_key: 'secondcreator', sweep_mode: 'metrics_only', is_paused: false, notes: '' }
          ];
        }
        return [{ id: 15, entity_type: 'creator', entity_key: 'fastpulse', sweep_mode: 'metrics_only', is_paused: false, notes: 'old' }];
      }
      if (q.includes('UPDATE workspace_watchlist')) return [{ id: 15, workspace_id: 1, entity_type: 'creator', entity_key: 'fastpulse', sweep_mode: 'metrics_only', is_paused: true, notes: 'old #q4' }];
      if (q.includes('DELETE FROM workspace_watchlist')) return [{ id: 15, workspace_id: 1, entity_type: 'creator', entity_key: 'fastpulse' }];
      return [];
    });

    const env = { GITHUB_PAT: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' };
    const app = await createPooledTestApp({ sql: syncSql, env });
    const seedCaches = () => {
      domainIntelligenceCache.set('ws:1:domains:leaderboard', { ok: 1 }); domainIntelligenceCache.set('ws:2:domains:leaderboard', { ok: 2 });
      creatorIntelligenceCache.set('ws:1:creators:list', { ok: 1 }); creatorIntelligenceCache.set('ws:2:creators:list', { ok: 2 });
      foldersListCache.set('ws:1:folders', [{ id: 1 }]); foldersListCache.set('ws:2:folders', [{ id: 2 }]);
      pulseMemoryCache.set('ws:1:pulse:all:default', { ok: 1 }); pulseMemoryCache.set('ws:2:pulse:all:default', { ok: 2 });
    };

    try {
      // 1. Direct <1s inline M sync (200 + paused preserved + WS1 cross-studio cache bust)
      seedCaches();
      await withMockedGlobalFetch(
        async () => makePinterestUserRes({
          username: 'fastpulse', full_name: 'Fast Pulse', account_type: 'business', is_partner: true,
          profile_reach: 14800000, profile_views: 2500000, pin_count: 2200, board_count: 31, follower_count: 185000,
          website_url: 'https://fastpulse.co', domain_verified: true
        }),
        async () => {
          const started = Date.now();
          const res = await app.inject({
            method: 'POST', url: '/api/watchlist/15/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: { manual_sync: true }
          });
          assert.equal(res.statusCode, 200);
          assert.ok(Date.now() - started < 1000);
          const body = res.json();
          assert.equal(body.execution_mode, 'direct');
          assert.equal(body.crawl_mode, 'metrics_only');
          assert.equal(body.is_paused, true);
          assert.equal(body.monthly_reach, 14800000);
          assert.equal(body.profile?.avatar_url, null, 'Sanitized capturedProfile must take priority over unsanitized DB pulse.profile');
          assert.equal(domainIntelligenceCache.get('ws:1:domains:leaderboard'), undefined);
          assert.equal(creatorIntelligenceCache.get('ws:1:creators:list'), undefined);
          assert.deepEqual(domainIntelligenceCache.get('ws:2:domains:leaderboard'), { ok: 2 });
          assert.deepEqual(creatorIntelligenceCache.get('ws:2:creators:list'), { ok: 2 });
        }
      );

      // 2. Full Sweep (F) manual sync stays 202 async dispatch
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const res = await app.inject({
          method: 'POST', url: '/api/watchlist/16/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { manual_sync: true }
        });
        assert.equal(res.statusCode, 202);
        assert.equal(res.json().crawl_mode, 'full_sweep');
        assert.equal(res.json().dispatched, true);
      });

      // 3. Open www breaker blocks inline M sync with 429 + Retry-After + X-Circuit-Breaker: OPEN
      await tripPinterestCircuitBreaker(env, 'test M sync breaker', 75, 'www');
      try {
        const cbRes = await app.inject({
          method: 'POST', url: '/api/watchlist/15/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { manual_sync: true }
        });
        assert.equal(cbRes.statusCode, 429);
        assert.equal(cbRes.headers['x-circuit-breaker'], 'OPEN');
        assert.ok(Number(cbRes.headers['retry-after']) >= 1);
      } finally {
        await resetPinterestCircuitBreakerForTest('www');
      }

      // 4. Bulk POST (add_tag) & Bulk DELETE (ids) bust WS1 Watchlist + Creators + 6h Domains without WS2 bleed
      const ws1Hdr = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
      seedCaches();
      const bulkTagRes = await app.inject({ method: 'POST', url: '/api/watchlist', headers: ws1Hdr, payload: { ids: [15], action: 'add_tag', tag: '#q4' } });
      assert.deepEqual([bulkTagRes.statusCode, bulkTagRes.json().bulk], [200, true]);
      assert.equal(domainIntelligenceCache.get('ws:1:domains:leaderboard'), undefined);
      assert.deepEqual(domainIntelligenceCache.get('ws:2:domains:leaderboard'), { ok: 2 });

      seedCaches();
      const bulkDelRes = await app.inject({ method: 'DELETE', url: '/api/watchlist', headers: ws1Hdr, payload: { ids: [15] } });
      assert.deepEqual([bulkDelRes.statusCode, bulkDelRes.json().bulk, bulkDelRes.json().removed_count], [200, true, 1]);
      assert.equal(creatorIntelligenceCache.get('ws:1:creators:list'), undefined);
      assert.equal(domainIntelligenceCache.get('ws:1:domains:leaderboard'), undefined);
      assert.deepEqual(creatorIntelligenceCache.get('ws:2:creators:list'), { ok: 2 });

      // 5. attachHydratedCreatorFields wire sanitization & ceiling deltas + bulk sync 429 breaker short-circuit
      const s = attachHydratedCreatorFields({ id: 99, entity_type: 'creator', entity_key: 'crafthome' }, {
        id: 42, display_name: 'Craft &amp; Home', avatar_url: 'javascript:alert(1)', website_url: 'javascript:alert(2)',
        monthly_reach: 10000001, delta_reach_24h: 99999, profile_views: 60234500, delta_views_24h: 250000, metadata: { domain_verified: true }
      });
      assert.deepEqual(
        [s.creator_display_name, s.display_label, s.creator_avatar_url, s.creator_website_url, s.creator_verified_domain, s.creator_delta_reach_24h, s.creator_delta_views_24h],
        ['Craft & Home', 'Craft & Home', null, null, null, 0, 250000]
      );

      let bulkFetchCalls = 0;
      await withMockedGlobalFetch(
        async () => { bulkFetchCalls++; return new Response('Too Many Requests', { status: 429 }); },
        async () => {
          const bulkSyncRes = await app.inject({ method: 'POST', url: '/api/watchlist', headers: ws1Hdr, payload: { ids: [15, 17], action: 'sync' } });
          const bs = bulkSyncRes.json();
          assert.deepEqual([bulkSyncRes.statusCode, bulkFetchCalls, bs.results.length, bs.results[0].ok], [200, 1, 2, false]);
          assert.deepEqual([bs.results[1].ok, bs.results[1].error], [false, 'CIRCUIT_BREAKER_OPEN']);
          assert.equal((await checkPinterestCircuitBreaker(env, 'www'))?.active, true);
        }
      );

      // 6. V6 K2 watchlist projections & hot-response schema parity
      const wlProps = WATCHLIST_GET_200_SCHEMA.properties.items.items.properties;
      assert.equal('creator_activity_status' in wlProps, false);
      assert.ok('creator_is_personal' in wlProps && 'has_creator_studio' in wlProps);
      const k2WlSql = createMockSql((q) => (/FROM watched_page w/i.test(q) ? [{ id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'biz', sweep_mode: 'full_sweep', competitor_id: 9, creator_profile_status: 'active', creator_is_personal: false, has_creator_studio: true }] : []));
      const k2Wl = await listWatchlist(k2WlSql, { workspaceId: 1 });
      assert.deepEqual([k2Wl.items[0].creator_is_personal, k2Wl.items[0].has_creator_studio], [false, true]);
      assert.match(k2WlSql.calls[0].sql, /dir\.domain = w\.entity_key[\s\S]*df\.domain = w\.entity_key/i);
    } finally {
      await resetPinterestCircuitBreakerForTest('www');
      await app.close();
    }
  });
});
