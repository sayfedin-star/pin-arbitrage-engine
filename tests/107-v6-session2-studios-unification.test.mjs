/**
 * tests/107-v6-session2-studios-unification.test.mjs
 *
 * V6 Session 2 — 360-Degree Studios Unification, Global CAMPAIGN_REQUIRED Lock,
 * Settings Zone-A Telemetry & Watchlist Indexed Tombstone Truth (< 445 LOC, 0 node:fs, 0 public-IP dials).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { computeTrendsCurveChanges } from '../src/core/pinterest/trends-client.mjs';
import { clearInterestVolumeCachesForTest } from '../src/modules/keywords/trends-interest.mjs';
import { fetchPinterestBatchVelocity, fetchPinterestTrends } from '../src/modules/keywords/trends-service.mjs';
import { OFFICIAL_L1_INTERESTS } from '../src/modules/newborn/settings-catalogs.mjs';
import { buildTypeaheadExpansionQueries, mergeClusterKeywordEntries } from '../src/modules/newborn/cluster-builder-scoring.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-service.mjs';
import {
  workspacesListCache,
  discoverCountsCache,
  scopedTaxonomyCache,
  crossoverCache,
  pinDossierCache
} from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const AUTH = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const GH_ENV = { GITHUB_TOKEN: 'ghp_session2_test_token_1234', GITHUB_REPOSITORY: 'owner/pae', GITHUB_REF: 'main' };
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('107A. Global CAMPAIGN_REQUIRED Write Lock, Atomic new_folder_name & UI/SQL Cleanup', () => {
  it('rejects all 4 keyword write paths with 400 CAMPAIGN_REQUIRED (0 rows inserted), allows pin-only promote, and atomically creates new_folder_name', async () => {
    const folders = new Map([[7, { id: 7, workspace_id: 1, name: 'Existing Camp', serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} }]]);
    let nextFid = 80;
    let nextKid = 400;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'Default', is_default: true }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
      if (/FROM keyword_folders\b/i.test(q) && /WHERE/i.test(q)) {
        const fid = Number(vals[0]);
        if (Number.isInteger(fid) && folders.has(fid)) return [folders.get(fid)];
        const nameMatch = vals.find((v) => typeof v === 'string' && v.trim() && !/^\d+$/.test(v));
        if (nameMatch) {
          const hit = [...folders.values()].find((f) => f.name.toLowerCase() === nameMatch.trim().toLowerCase());
          return hit ? [hit] : [];
        }
        return [];
      }
      if (/INSERT INTO keyword_folders\b/i.test(q)) {
        const row = { id: nextFid++, workspace_id: 1, name: String(vals[0] || 'New Camp'), serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, serp_top_n: 25, pin_graph_rules: {}, metadata: {} };
        folders.set(row.id, row);
        return [row];
      }
      if (/FROM keyword_expansions\b/i.test(q)) return [{ id: 301, expanded_term: 'cedar bowl', folder_id: null, country: 'US' }];
      if (/FROM workspace_newborn_pins wnp/i.test(q)) {
        return [{ workspace_id: 1, pin_id: '900000000077', stage: 'discovered', seed_query: 'cozy bench', title: 'Cozy Bench', visual_annotations: ['cozy bench'], metadata: {} }];
      }
      if (/INSERT INTO tracked_keywords\b/i.test(q)) {
        const arr = JSON.parse(vals.find((v) => typeof v === 'string' && v.trim().startsWith('[')) || '[]');
        return arr.map((x) => ({ id: nextKid++, keyword: x.keyword, canonical_keyword: x.keyword.replace(/\s+/g, '-'), category: 'General', metadata: {}, was_inserted: true }));
      }
      if (/INSERT INTO newborn_runs\b/i.test(q)) return [{ id: 910, workspace_id: 1, run_type: 'discovery', status: 'queued', execution_mode: 'fleet', shards_total: 20 }];
      return [];
    });

    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      for (const [url, payload] of [
        ['/api/keywords/intake', { keywords: ['oak bench'] }],
        ['/api/keywords/intake', { keyword: 'oak shelf' }],
        ['/api/keywords/expansions/route', { expansion_ids: [301], routing_status: 'tracked_keyword' }],
        ['/api/newborn/promote', { pin_ids: ['900000000077'], promote_top_annotation_as_keyword: true, keyword: 'cozy bench' }]
      ]) {
        const before = sql.calls.length;
        const res = await app.inject({ method: 'POST', url, headers: AUTH(1), payload });
        assert.deepEqual([res.statusCode, res.json().code], [400, 'CAMPAIGN_REQUIRED'], `${url} must reject missing campaign`);
        const writes = sql.calls.slice(before).filter((c) => /INSERT INTO\s+(tracked_keywords|workspace_keywords|keyword_folders|keyword_folder_items|campaign_tracked_pins)/i.test(c.sql));
        assert.equal(writes.length, 0, `${url} must insert 0 rows on CAMPAIGN_REQUIRED`);
      }

      const pinOnly = await app.inject({ method: 'POST', url: '/api/newborn/promote', headers: AUTH(1), payload: { pin_ids: ['900000000077'] } });
      assert.deepEqual([pinOnly.statusCode, pinOnly.json().success], [200, true]);

      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const byNew = await app.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH(1), payload: { keyword: 'linen ottoman', new_folder_name: 'Spring Living' } });
        assert.equal(byNew.statusCode, 200);
        assert.equal(byNew.json().folder_id, 80);
        assert.ok(sql.calls.some((c) => /INSERT INTO keyword_folders/i.test(c.sql)));
        assert.ok(sql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(80)));

        const reuseNew = await app.inject({ method: 'POST', url: '/api/keywords/intake', headers: AUTH(1), payload: { keywords: ['rattan chair'], new_folder_name: 'spring living' } });
        assert.equal(reuseNew.statusCode, 200);
        assert.equal(reuseNew.json().folder_id, 80, 'new_folder_name must reuse matching campaign case-insensitively');
      });
    } finally { await app.close(); }

    const kwHtml = getKeywordsPageHtml();
    const nbHtml = getNewbornPageHtml();
    assert.equal(/UNASSIGNED/.test(kwHtml), false, 'Keywords view must remove UNASSIGNED option');
    assert.equal(/Ungrouped/i.test(nbHtml), false, 'Discovery Studio must remove Ungrouped modal tab');
  });
});

describe('107B. 52-Week Trend Curve Accuracy, Exact prefix_match & 22-L1 Cluster Rules', () => {
  it('anchors trailing-0 unclosed weeks at len-2 while preserving len===2, rejects non-exact prefix_match, and enforces 22-L1 growth/exclusion rules', async () => {
    assert.equal(computeTrendsCurveChanges([2, 31]).weekly_change, 1450);
    const trailingZero = computeTrendsCurveChanges([10, 20, 40, 80, 100, 0]);
    assert.deepEqual([trailingZero.weekly_change, trailingZero.monthly_change, trailingZero.yearly_change], [25, 900, null]);

    const curve52 = Array.from({ length: 50 }, () => 50).concat([100, 0]);
    assert.deepEqual(
      [computeTrendsCurveChanges(curve52).weekly_change, computeTrendsCurveChanges(curve52).yearly_change],
      [100, 100]
    );

    clearInterestVolumeCachesForTest();
    await withMockedGlobalFetch(async (url) => {
      const u = String(url);
      if (u.includes('prefix_match')) return okJson([{ term: 'unrelated match', counts: [10, 90] }]);
      if (u.includes('related_terms')) return okJson([]);
      if (u.includes('demographics')) return okJson({});
      if (u.includes('term_images')) return okJson({});
      return okJson({ resource_response: { data: {} } });
    }, async () => {
      const trend = await fetchPinterestTrends('target query', 'US', true, { skipCacheWrite: true, persistExpansions: false });
      assert.deepEqual(trend.counts_52_weeks, [], 'fetchPinterestTrends must not steal prefix_match data[0]');
      const batch = await fetchPinterestBatchVelocity('seed', ['target query'], 'US');
      assert.equal(batch.has('target query'), false, 'fetchPinterestBatchVelocity must require exact term match');
    });

    const merged = mergeClusterKeywordEntries([
      { keyword: 'velvet sofa', sources: ['trends'], growth_source: 'top_trends_filtered', weekly_change: 42, monthly_change: 185, yearly_change: 310, l1_interest: 'home-decor', seo_breadcrumbs: ['Home Decor'] },
      { keyword: 'velvet sofa', sources: ['typeahead'], growth_source: 'prefix_match', weekly_change: -100, monthly_change: -99, yearly_change: -88, volume: 12000 },
      { keyword: 'velvet cupcake', sources: ['typeahead'], l1_interest: 'food-and-drink', seo_breadcrumbs: ['Food and Drink'], volume: 20000 }
    ], { l1Interest: 'home-decor' });

    assert.deepEqual(merged.map((r) => r.keyword), ['velvet sofa'], 'Conflicting L1 category must be excluded');
    assert.deepEqual([merged[0].weekly_change, merged[0].monthly_change, merged[0].yearly_change], [42, 185, 310]);

    assert.equal(OFFICIAL_L1_INTERESTS.length, 22);
    for (const item of OFFICIAL_L1_INTERESTS) {
      const qs = buildTypeaheadExpansionQueries('velvet', item.slug);
      assert.ok(qs.length >= 2 && qs[0] === 'velvet', `22 L1 modifiers must cover ${item.slug}`);
    }
  });
});

describe('107C. Settings Workspace Guards, zone_a_guard (0 Cookie Bytes) & Copy Alignment', () => {
  it('enforces DELETE /api/workspaces/:id 400/409 guards, leaks 0 cookie bytes in zone_a_guard, and aligns Settings SSR + VM', async () => {
    const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const secretVal = '_pinterest_sess=SUPER_SECRET_COOKIE_XYZ_999';
    const secretVal2 = '_pinterest_sess=SUPER_SECRET_COOKIE_FRESH_888';
    const encCookie = encryptSecret(secretVal, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: encKey } });
    const todayUtc = new Date().toISOString().slice(0, 10);
    let poolRows = [{ id: 1, workspace_id: 2, label: 'Primary', cookie_enc: encCookie, cookie_fingerprint: null, is_enabled: true, cookie_health: 'valid', cookie_checked_at: new Date().toISOString(), cookie_last_error: null, auth_daily_requests: 77, auth_daily_date: todayUtc, auth_cooldown_until: new Date(Date.now() + 600_000).toISOString() }];
    let nextCookieId = 2;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1, created_at: '2026-01-01T00:00:00.000Z' },
          { id: 2, name: 'Brand B', slug: 'brand-b', icon: 'flame', is_default: false, campaign_count: 3, created_at: '2026-02-01T00:00:00.000Z' }
        ];
      }
      if (/FROM workspaces\s+WHERE id =/i.test(q)) {
        const id = Number(vals[0]);
        return id === 1 ? [{ id: 1, name: 'Default', is_default: true }] : (id === 2 ? [{ id: 2, name: 'Brand B', is_default: false }] : []);
      }
      if (/INSERT INTO workspace_cookie_pool\b/i.test(q)) {
        const row = { id: nextCookieId++, workspace_id: 2, label: String(vals[1] || ''), cookie_enc: String(vals[2] || ''), cookie_fingerprint: String(vals[3] || ''), is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_daily_requests: 0, auth_daily_date: todayUtc, auth_cooldown_until: null };
        poolRows.push(row);
        return [{ ...row }];
      }
      if (/DELETE FROM workspace_cookie_pool\b/i.test(q)) { const d = poolRows.map((r) => ({ id: r.id })); poolRows = []; return d; }
      if (/UPDATE workspace_cookie_pool\b/i.test(q)) return poolRows.slice(0, 1).map((r) => ({ ...r, cookie_checked_at: new Date().toISOString() }));
      if (/FROM workspace_cookie_pool\b/i.test(q)) return poolRows.map((r) => ({ ...r }));
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 2, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, pin_graph_rules: { match_mode: 'all' } }];
      return [];
    });

    const app = makeTestApp({ sql, env: { COOKIE_ENCRYPTION_KEY: encKey } });
    try {
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/workspaces/1', headers: AUTH(2) })).statusCode, 400);
      const delActive = await app.inject({ method: 'DELETE', url: '/api/workspaces/2', headers: AUTH(2) });
      assert.deepEqual([delActive.statusCode, delActive.json().code], [409, 'CANNOT_DELETE_ACTIVE_WORKSPACE']);

      const cookieRes = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: AUTH(2) });
      assert.equal(cookieRes.statusCode, 200);
      const cBody = cookieRes.json();
      assert.deepEqual(
        [cBody.success, cBody.workspace_id, cBody.has_cookie, cBody.is_configured, cBody.cookie_health, cBody.preview],
        [true, 2, true, true, 'valid', '[CONFIGURED]']
      );
      assert.deepEqual([cBody.zone_a_guard.daily_requests, cBody.zone_a_guard.parallel_mode, cBody.zone_a_guard.is_cooling_down], [77, true, true]);
      assert.equal('pinterest_cookie_enc' in cBody || cookieRes.body.includes(secretVal) || cookieRes.body.includes(encCookie) || cookieRes.body.includes('enc:v1:'), false);

      const setRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: AUTH(2) });
      assert.equal(setRes.statusCode, 200);
      const sBody = setRes.json();
      assert.deepEqual([sBody.zone_a_guard.daily_requests, sBody.zone_a_guard.parallel_mode, sBody.zone_a_guard.is_cooling_down], [77, true, true]);
      assert.equal('pinterest_cookie_enc' in sBody || 'pinterest_cookie_enc' in (sBody.settings || {}) || setRes.body.includes(secretVal) || setRes.body.includes(encCookie) || setRes.body.includes('enc:v1:'), false);

      // POST /cookies adds a healthy pool cookie (201), POST /cookies/test & DELETE /cookies return fresh zone_a_guard
      const postC = await app.inject({ method: 'POST', url: '/api/workspaces/cookies', headers: AUTH(2), payload: { cookie: secretVal2 } });
      const testC = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: AUTH(2), payload: { execution_mode: 'direct' } });
      const delC = await app.inject({ method: 'DELETE', url: '/api/workspaces/cookies', headers: AUTH(2) });
      assert.deepEqual([postC.statusCode, postC.json().zone_a_guard.is_cooling_down, postC.json().zone_a_guard.parallel_mode, postC.json().zone_a_guard.daily_requests], [201, false, true, 77]);
      assert.deepEqual([delC.statusCode, delC.json().zone_a_guard.is_cooling_down, delC.json().zone_a_guard.parallel_mode], [200, false, true]);
      assert.deepEqual([testC.statusCode, typeof testC.json().zone_a_guard?.daily_requests], [200, 'number']);
      assert.ok(sql.calls.some((c) => /INSERT INTO workspace_cookie_pool/i.test(c.sql)));
      assert.ok(sql.calls.some((c) => /DELETE FROM workspace_cookie_pool/i.test(c.sql)));
    } finally { await app.close(); }

    const settingsHtml = getSettingsPageHtml();
    assert.ok(settingsHtml.includes('Zone-A Guard') && settingsHtml.includes('1 campaign'));
    assert.equal(settingsHtml.includes('id="pg-match-mode-hint"'), false, 'Retired match_mode micro-knob must be absent from /settings UI');
    assert.ok(settingsHtml.includes('formatWorkspaceCreatedAt(ws.created_at)'));
    assert.equal(/Visual Lens/i.test(settingsHtml), false, 'Settings must have 0 Visual Lens mentions');

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('settings').code,
      factoryExpr: 'window.settingsApp()',
      pathname: '/settings'
    });
    const vm = rig.appInstance;
    vm.workspaceId = 2;
    vm.workspaces = [
      { id: 1, name: 'Default', is_default: true, campaign_count: 1, created_at: '2026-01-01T00:00:00.000Z' },
      { id: 2, name: 'ActiveWS', is_default: false, campaign_count: 2, created_at: '2026-02-01T00:00:00.000Z' },
      { id: 3, name: 'OtherWS', is_default: false, campaign_count: 0, created_at: '2026-03-01T00:00:00.000Z' }
    ];
    assert.deepEqual([vm.isWorkspaceDeleteDisabled(vm.workspaces[0]), vm.isWorkspaceDeleteDisabled(vm.workspaces[1]), vm.isWorkspaceDeleteDisabled(vm.workspaces[2])], [true, true, false]);
    assert.equal(vm.workspaceDeleteTooltip(vm.workspaces[0]), 'Default Workspace #1 cannot be deleted');
    assert.equal(vm.workspaceDeleteTooltip(vm.workspaces[1]), 'Switch to another workspace before deleting the active workspace');
    assert.ok(vm.formatWorkspaceCreatedAt('2026-01-01T00:00:00.000Z').startsWith('Created '));
    assert.equal(vm.setDefaultCapsuleMode, undefined, 'Dead setDefaultCapsuleMode method must be retired');
    assert.equal(vm.defaultCapsuleMode, undefined, 'Dead defaultCapsuleMode state must be retired');
    rig.storage.setItem('pae_default_capsule_mode', 'raw_capsule');
    vm.form.default_capsule_mode = 'smart_compound';
    assert.equal(rig.storage.getItem('pae_default_capsule_mode'), 'raw_capsule');
    vm.clearWorkspaceClientCaches();
    assert.equal(rig.storage.getItem('pae_default_capsule_mode'), null);
  });
});

describe('107D. Discover, Standalone Domains & Creators 360-Degree Unification', () => {
  it('wires discover_counts nullish "—" & surfaces, silent 180ms auto-hydration, standalone /domains CSV/Refresh, and [10,25,50] pagination across studios', async () => {
    const app = makeTestApp({
      sql: createMockSql((q) => {
        if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'Default', is_default: true }];
        if (/golden_pins_count/i.test(q)) return [{ golden_pins_count: null, linkless_vacuum_count: 4 }];
        return [];
      })
    });
    let ssrDiscover = '';
    try {
      const res = await app.inject({ method: 'GET', url: '/discover', headers: AUTH(1) });
      assert.equal(res.statusCode, 200);
      ssrDiscover = res.body;
      assert.ok(ssrDiscover.includes('discover_counts') && ssrDiscover.includes('value="serp_dual_capture"'));
      assert.ok(ssrDiscover.includes('All Historical Catches') && ssrDiscover.includes('✓ Claimed') || ssrDiscover.includes('&#10003; Claimed'));
      assert.equal(/<option value="(100|200)"/.test(ssrDiscover), false, '/discover must retire 100 & 200 page sizes');
    } finally { await app.close(); }

    const toasts = [];
    const trendReqs = [];
    const nbRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: "newbornStudioApp('', 'trends')",
      pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        if (u.startsWith('/api/keywords/trends?')) {
          trendReqs.push(u);
          return okJson({ success: true, term: new URLSearchParams(u.split('?')[1]).get('term'), counts_52_weeks: [10, 20, 35], exact_volume: 1500 });
        }
        if (u === '/api/newborn/launchpad' && opts.method === 'POST') {
          return okJson({ success: true, trends: [{ term: 'cozy mug', counts: null }, { term: 'linen rug', counts: null }] });
        }
        return okJson({ success: true, folders: [], candidates: [] });
      }
    });
    nbRig.win.__PAE_SSR_BOOTSTRAP__ = { slices: { discover_counts: { golden_pins_count: null, linkless_vacuum_count: 4 } } };
    const nb = nbRig.appInstance;
    nb.toast = (msg, kind) => toasts.push({ msg, kind });
    assert.deepEqual([nb.formatNullableCount(null), nb.trendsPageSize, nb.clusterPageSize, nb.candidatesPageSize, nb.runsPageSize], ['—', 10, 10, 10, 10]);
    assert.deepEqual(
      [nb.formatSurfaceLabel('serp_dual_capture'), nb.formatSurfaceLabel('growing_trends'), nb.formatSurfaceLabel('zero_query_popular')],
      ['SERP Dual Capture', 'Growing Trends', 'Popular Pins']
    );
    assert.equal(nb.formatCandidateAgeDisplay({ age_days: 45, caught_age_days: 12 }), '45d (Caught at 12d)');

    await nb.refreshTrendsFeed({ silentToast: true });
    await new Promise((r) => setTimeout(r, 230));
    assert.equal(trendReqs.length, 2, '180ms debounced _autoHydrateVisibleTrendsPage must hydrate visible rows');
    assert.equal(toasts.length, 0, 'Silent auto-hydration must emit 0 toasts');

    const domHtml = getDomainsPageHtml();
    assert.ok(domHtml.includes('Export CSV') && domHtml.includes('Refresh') && !domHtml.includes('<template x-if="scopedFolderId">'));
    const domRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('domains').code,
      factoryExpr: 'domainsApp()',
      pathname: '/domains'
    });
    assert.deepEqual([domRig.appInstance.limit, domRig.appInstance.dossierPinsPerPage, domRig.appInstance.dossierArticlesPerPage], [10, 10, 10]);

    const dashHtml = getDashboardHtml();
    assert.equal(dashHtml.includes('<option value="100"'), false);
    const dashRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('dashboard').code,
      factoryExpr: 'dashboardApp()',
      pathname: '/creators'
    });
    assert.deepEqual(
      [dashRig.appInstance.competitorPageSize, dashRig.appInstance.activeCreatorAllPinsLimit, dashRig.appInstance.activeCreatorTrackedPinsLimit, dashRig.appInstance.boardPinsPageSize, dashRig.appInstance.creatorSnapTimeframe],
      [10, 10, 10, 10, '10']
    );
  });
});

describe('107E. Watchlist Dead Velocity Nulling, Removed · 404 Badges, Copy & 3-Tab [10,25,50] Pagination', () => {
  it('nulls live velocities on cp.profile_status=removed_404 & all 3 dead ump.pin_status states while preserving rows and Zero-404 links', async () => {
    const deletedAt = '2026-12-10T00:00:00.000Z';
    const sql = createMockSql((q) => {
      if (/FROM workspace_watchlist w/i.test(q)) {
        return [
          {
            id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'dead_creator',
            competitor_id: 51, creator_profile_status: 'removed_404', creator_deleted_at: deletedAt,
            creator_monthly_reach: 50000, creator_profile_views: 90000,
            creator_delta_reach_24h: 400, creator_delta_views_24h: 900,
            creator_reach_delta_7d: 1200, creator_views_delta_7d: 3000,
            creator_delta_pins_24h: 5, creator_delta_boards_24h: 1
          },
          { id: 2, workspace_id: 1, entity_type: 'pin', entity_key: '111111111111', pin_has_dossier: true, pin_status: 'archived_404', pin_deleted_at: deletedAt, pin_save_count: 800, pin_daily_save_velocity: 22, pin_daily_repin_velocity: 9, pin_delta_saves_24h: 15, pin_delta_repins_24h: 4 },
          { id: 3, workspace_id: 1, entity_type: 'pin', entity_key: '222222222222', pin_has_dossier: true, pin_status: 'deleted_404', pin_deleted_at: deletedAt, pin_save_count: 400, pin_daily_save_velocity: 18, pin_daily_repin_velocity: 6, pin_delta_saves_24h: 12, pin_delta_repins_24h: 3 },
          { id: 4, workspace_id: 1, entity_type: 'pin', entity_key: '333333333333', pin_has_dossier: false, pin_status: 'deleted_410', pin_deleted_at: deletedAt, pin_save_count: 200, pin_daily_save_velocity: 11, pin_daily_repin_velocity: 2, pin_delta_saves_24h: 8, pin_delta_repins_24h: 1 }
        ];
      }
      if (/GROUP BY entity_type/i.test(q)) return [{ entity_type: 'creator', cnt: 1 }, { entity_type: 'pin', cnt: 3 }];
      return [];
    });

    const wlRes = await listWatchlist(sql, { workspaceId: 1 });
    assert.equal(wlRes.items.length, 4, 'Dead 404/410 rows must NEVER be auto-deleted from workspace_watchlist');
    const c = wlRes.items[0];
    assert.equal(c.creator_is_removed_404, true);
    assert.deepEqual(
      [c.creator_delta_reach_24h, c.creator_delta_views_24h, c.creator_reach_delta_7d, c.creator_views_delta_7d, c.creator_delta_pins_24h, c.creator_delta_boards_24h],
      [null, null, null, null, null, null]
    );
    for (const p of wlRes.items.slice(1)) {
      assert.equal(p.pin_is_removed_404, true);
      assert.deepEqual([p.pin_daily_save_velocity, p.pin_daily_repin_velocity, p.pin_delta_saves_24h, p.pin_delta_repins_24h], [null, null, null, null]);
    }

    const wlHtml = getWatchlistPageHtml();
    assert.ok(wlHtml.includes('Total audience') && wlHtml.includes('Impressions') && wlHtml.includes('Removed · 404'));
    assert.ok(wlHtml.includes('isOrganicDomain(item.pin_domain)') && wlHtml.includes('watchlistDomainHref(item.pin_domain)') && wlHtml.includes('Uploaded by user'));
    assert.ok(wlHtml.includes('item.pin_creation_method || item.creation_method') && wlHtml.includes('formatPinCreationMethod('));
    assert.equal(/Monthly Reach|Profile Views/i.test(wlHtml), false);

    const emittedB5 = [];
    const wlRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('watchlist').code,
      factoryExpr: 'window.watchlistApp()',
      pathname: '/watchlist',
      fetchImpl: async () => okJson({ success: true })
    });
    const origEmit = wlRig.win.PAE.emitCampaignCountsUpdated;
    wlRig.win.PAE.emitCampaignCountsUpdated = (detail) => { emittedB5.push(detail); return origEmit(detail); };
    const vm = wlRig.appInstance;
    assert.deepEqual([vm.creatorPageSize, vm.domainPageSize, vm.pinPageSize], [10, 10, 10]);
    assert.equal(vm.savedPinVelocity(wlRes.items[1]), null);
    assert.equal(vm.creatorGrowth24h(wlRes.items[0]), null);
    assert.equal(vm.watchlistCreatorMeta({ entity_key: 'personal_mom', competitor_id: 9, creator_profile_status: 'personal' }).href, 'https://www.pinterest.com/personal_mom/');
    assert.deepEqual(
      [vm.watchlistCreatorMeta({ entity_key: 'pers_flag', competitor_id: 9, creator_is_personal: true, has_creator_studio: true }).isExternal, vm.watchlistCreatorMeta({ entity_key: 'no_studio', competitor_id: 9, has_creator_studio: false }).isExternal],
      [true, true]
    );
    assert.equal(vm.watchlistCreatorMeta({ entity_key: 'studio_pro', competitor_id: 9, creator_profile_status: 'active', has_creator_studio: true }).href, '/creators/@studio_pro');
    assert.equal(vm.watchlistCreatorMeta({ entity_key: 'no_studio_flag', competitor_id: 9, creator_profile_status: 'active' }).href, 'https://www.pinterest.com/no_studio_flag/');
    assert.equal(vm.watchlistCreatorMeta({ entity_key: 'explicit_studio', has_creator_studio: true }).href, '/creators/@explicit_studio');
    assert.deepEqual([vm.isOrganicDomain('Uploaded by user'), vm.isOrganicDomain('alpha-bakes.com'), vm.formatPinCreationMethod('tailwind')], [true, false, 'Tailwind']);
    const pinTarget = { id: 2, entity_type: 'pin', entity_key: '111111111111', campaigns: [] };
    await vm.assignSavedPinToFolder(pinTarget, { id: 7, name: 'Camp 7', color: '#475569' });
    await vm.removeSavedPinFromFolder(pinTarget, { id: 7, name: 'Camp 7', color: '#475569' });
    assert.deepEqual(emittedB5.map((d) => d?.folder_id), [7, 7]);
  });
});

describe('107F. Mutation Route Process-Local & Workspace Cache Invalidations (Section 4.2.3)', () => {
  it('invalidates workspace-scoped caches on workspaces, newborn, keywords, and watchlist-related mutations with 0 WS2 bleed', async () => {
    let runStatus = 'running';
    const sql = createMockSql((q) => {
      if (/FROM workspaces\b/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/INSERT INTO workspaces\b/i.test(q)) return [{ id: 3, name: 'WS3 Cache Test', slug: 'ws3-cache', icon: 'rocket', is_default: false }];
      if (/UPDATE workspaces\b/i.test(q)) return [{ id: 1, name: 'Default Renamed', slug: 'default', icon: 'briefcase', is_default: true }];
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Camp 7', serp_crawl_enabled: true, newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM workspace_settings\b/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', pin_graph_rules: {}, extraction_targets: {} }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/INSERT INTO cluster_seeds\b/i.test(q)) return [{ pin_id: '900000000001' }];
      if (/FROM workspace_watchlist\b/i.test(q)) return [{ entity_key: '900000000001' }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords\b/i.test(q)) return [{ id: 400, keyword: 'oak bench', canonical_keyword: 'oak-bench' }];
      if (/INSERT INTO newborn_keyword_clusters\b/i.test(q)) return [{ id: 81, created_at: '2026-12-01T00:00:00Z' }];
      if (/INSERT INTO newborn_runs\b/i.test(q)) return [{ id: 92, status: 'queued', workspace_id: 1, folder_id: 7 }];
      if (/FROM newborn_runs\b/i.test(q)) return [{ id: 91, workspace_id: 1, folder_id: 7, status: runStatus, pids: [] }];
      if (/UPDATE newborn_runs\b/i.test(q)) { runStatus = 'cancelled'; return [{ id: 91, status: 'cancelled' }]; }
      if (/DELETE FROM newborn_runs\b/i.test(q)) return [{ id: 91 }];
      return [];
    });
    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async () => okJson({ resource_response: { data: { items: [], results: [] } } }, 200), async () => {
        workspacesListCache.set('workspaces:list', { stale: true });
        assert.equal((await app.inject({ method: 'POST', url: '/api/workspaces', headers: AUTH(1), payload: { name: 'WS3 Cache Test' } })).statusCode, 201);
        assert.equal(workspacesListCache.get('workspaces:list'), undefined);

        workspacesListCache.set('workspaces:list', { stale: true });
        assert.equal((await app.inject({ method: 'PATCH', url: '/api/workspaces/1', headers: AUTH(1), payload: { name: 'Default Renamed' } })).statusCode, 200);
        assert.equal(workspacesListCache.get('workspaces:list'), undefined);

        discoverCountsCache.set('ws:1:discover-counts:7:p', { c: 1 });
        discoverCountsCache.set('ws:2:discover-counts:9:p', { c: 2 });
        scopedTaxonomyCache.set('ws:1:folder:7:tax', { t: 1 });
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/build', headers: AUTH(1), payload: { seed_keyword: 'oak bench', folder_id: 7 } })).statusCode, 200);
        assert.equal(discoverCountsCache.get('ws:1:discover-counts:7:p'), undefined);
        assert.equal(scopedTaxonomyCache.get('ws:1:folder:7:tax'), undefined);
        assert.deepEqual(discoverCountsCache.get('ws:2:discover-counts:9:p'), { c: 2 });

        crossoverCache.set('ws:1:folder:7:cx', { ok: 1 });
        crossoverCache.set('ws:2:folder:9:cx', { ok: 2 });
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/runs/91/cancel', headers: AUTH(1) })).statusCode, 200);
        assert.equal(crossoverCache.get('ws:1:folder:7:cx'), undefined);
        assert.deepEqual(crossoverCache.get('ws:2:folder:9:cx'), { ok: 2 });

        discoverCountsCache.set('ws:1:discover-counts:7:p', { c: 1 });
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: AUTH(1), payload: { run_id: 91 } })).statusCode, 200);
        assert.equal(discoverCountsCache.get('ws:1:discover-counts:7:p'), undefined);

        pinDossierCache.set('ws:1:pin:900000000001:dossier', { p: 1 });
        pinDossierCache.set('ws:2:pin:900000000001:dossier', { p: 2 });
        crossoverCache.set('ws:1:folder:7:cx', { f: 1 });
        assert.equal((await app.inject({ method: 'POST', url: '/api/watchlist/pins/scheduled-related/trigger', headers: AUTH(1), payload: { force: true } })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/related-pins/extract', headers: AUTH(1), payload: { pin_ids: ['900000000001'], folder_id: 7, force_recrawl: true } })).statusCode, 202);
        assert.equal(pinDossierCache.get('ws:1:pin:900000000001:dossier'), undefined);
        assert.equal(crossoverCache.get('ws:1:folder:7:cx'), undefined);
        assert.deepEqual(pinDossierCache.get('ws:2:pin:900000000001:dossier'), { p: 2 });

        scopedTaxonomyCache.set('ws:1:kw:400:tax', { k: 1 });
        scopedTaxonomyCache.set('ws:2:kw:400:tax', { k: 2 });
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/400/newborn/extract', headers: AUTH(1), payload: { execution_mode: 'fleet', folder_id: 7 } })).statusCode, 202);
        assert.equal(scopedTaxonomyCache.get('ws:1:kw:400:tax'), undefined);
        assert.deepEqual(scopedTaxonomyCache.get('ws:2:kw:400:tax'), { k: 2 });
      });
    } finally {
      await app.close();
    }
  });
});
