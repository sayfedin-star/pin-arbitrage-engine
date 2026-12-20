/**
 * tests/108-v6-session-b-remediation-invariants.test.mjs
 *
 * Deterministic behavioral regression proofs for Post-Session-B root-cause remediations:
 *   1. SSR Bootstrap 3-slice retention guarantee (<= 3,584 B standard / <= 7,168 B discover)
 *      across multi-workspace 15-35+ campaign accounts, zero active-folder counter bloat,
 *      and zero-regression client hydration on `partial: true` slices.
 *   2. True per-folder and per-keyword scoped taxonomy isolation (`kw:` & `keyword:` prefixes)
 *      with zero sibling bleed on `.get()` and full workspace-wide expiry.
 *   3. Complete process-local & edge cache coherence across all mutating keyword & folder routes.
 *   4. Strict `< 65 * 1024` wire-cap parity across live V6 evaluators.
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getCachedOrFetch, invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import {
  invalidateWorkspaceCaches, scopedTaxonomyCache, scopedTaxonomyPinsCache,
  domainIntelligenceCache, creatorIntelligenceCache, pinDossierCache,
  discoverCountsCache, crossoverCache, folderDetailCache, pulseMemoryCache
} from '../src/lib/cache-registry.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { serializeSafeJsonForInlineScript, getClientJsAsset } from '../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { evaluateTaxonomyV6Contract, V6_BUDGETS } from '../scripts/lib/verify-live-v6-evaluators.mjs';
import { evaluateWirePayloadCap } from '../scripts/lib/verify-live-v6-parity.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const SCRIPT_OVERHEAD = Buffer.byteLength('\n  <script>window.__PAE_SSR_BOOTSTRAP__=;</script>', 'utf8');
const measureInlineBytes = (p) => SCRIPT_OVERHEAD + Buffer.byteLength(serializeSafeJsonForInlineScript(p), 'utf8');
const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const REDUNDANT_TOP_KEYS = ['unique_pins_count', 'promoted_ads_count', 'taxonomy_terms_count', 'discovered_creator_count', 'domain_count', 'pinned_domain_count', 'newborn_inbox_count'];

function makeMultiWsMockSql(wsCount) {
  return createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return Array.from({ length: wsCount }, (_, i) => ({
        id: i + 1, name: `Workspace Portfolio ${i + 1}`, slug: `ws-${i + 1}`,
        icon: 'briefcase', is_default: i === 0, campaign_count: 30, created_at: '2026-01-01T00:00:00.000Z'
      }));
    }
    if (/FROM workspace_settings\b/i.test(q)) {
      return [{
        workspace_id: 1, default_serp_top_n: 25, min_repin_count: 1500, min_save_count: 0,
        max_pin_age_days: 30, extraction_targets: { boards: { max_boards_per_keyword: 5 } }, pin_graph_rules: { min_saves: 50 },
        has_cookie: true, cookie_health: 'valid'
      }];
    }
    if (/golden_pins_count/i.test(q)) return [{ golden_pins_count: 14, linkless_vacuum_count: 7 }];
    return [];
  });
}

function makeFolders(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1, workspace_id: 1, name: `Campaign Niche Portfolio ${String(i + 1).padStart(2, '0')}`,
    color: '#334155', icon: 'folder', keyword_count: 10 + i, creator_count: 3,
    pin_graph_seeds_count: 2, effective_serp_top_n: 25, newborn_crawl_enabled: true
  }));
}

function makeActiveDetail(id) {
  return {
    id, workspace_id: 1, name: `Campaign Niche Portfolio ${String(id).padStart(2, '0')}`,
    color: '#334155', icon: 'folder', keyword_count: 24, creator_count: 8,
    pin_graph_seeds_count: 6, effective_serp_top_n: 25, newborn_crawl_enabled: true,
    header_counts: {
      unique_pins_count: 420, promoted_ads_count: 12, keyword_count: 24, taxonomy_terms_count: 67,
      discovered_creator_count: 8, domain_count: 19, pinned_domain_count: 4, newborn_inbox_count: 9, pin_graph_seeds_count: 6
    }
  };
}

describe('108. Post-Session-B Root-Cause Remediation Invariants', () => {
  it('1. guarantees 3-slice SSR bootstrap retention <= 3,584 B (<= 7,168 B discover) across 15-35+ campaigns and hydrates partial slices cleanly in browser studios', async () => {
    const scenarios = [
      { wsCount: 2, folderCount: 10, activeId: 7, routeKind: 'campaign_detail', url: '/campaigns/7', cap: 3584, expectPartial: false },
      { wsCount: 3, folderCount: 15, activeId: 12, routeKind: 'campaign_keywords', url: '/campaigns/12/keywords', cap: 3584, expectPartial: true },
      { wsCount: 5, folderCount: 30, activeId: 15, routeKind: 'campaign_detail', url: '/campaigns/15', cap: 3584, expectPartial: true },
      { wsCount: 5, folderCount: 30, activeId: 15, routeKind: 'campaign_keywords', url: '/campaigns/15/keywords', cap: 3584, expectPartial: true },
      { wsCount: 18, folderCount: 35, activeId: 28, routeKind: 'campaign_detail', url: '/campaigns/28', cap: 3584, expectPartial: true },
      { wsCount: 5, folderCount: 30, activeId: 15, routeKind: 'campaign_discover', url: '/campaigns/15/discover', cap: 7168, expectPartial: true },
      { wsCount: 5, folderCount: 30, activeId: null, routeKind: 'discover', url: '/discover', cap: 7168, expectPartial: true }
    ];

    for (const sc of scenarios) {
      invalidateWorkspaceCaches(null);
      const folders = makeFolders(sc.folderCount);
      const payload = await resolveAndAttachSsrBootstrap({
        sql: makeMultiWsMockSql(sc.wsCount),
        request: {
          url: sc.url,
          params: sc.activeId ? { folderId: String(sc.activeId) } : {},
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' },
          authMode: 'api_key'
        },
        routeKind: sc.routeKind,
        listFolderSelectorsFn: async () => folders,
        getFolderFn: async () => (sc.activeId ? makeActiveDetail(sc.activeId) : null)
      });
      assert.ok(payload, `Expected non-null bootstrap for ${sc.routeKind} (${sc.wsCount}ws/${sc.folderCount}f)`);
      const bytes = measureInlineBytes(payload);
      assert.ok(bytes <= sc.cap, `${sc.routeKind} (${sc.wsCount}ws/${sc.folderCount}f) exceeded cap: ${bytes} B > ${sc.cap} B`);
      assert.ok(payload.slices.workspaces, `${sc.routeKind} must retain workspaces slice`);
      assert.ok(payload.slices.folders, `${sc.routeKind} must retain folders slice`);
      assert.ok(payload.slices.workspace_settings, `${sc.routeKind} must retain workspace_settings slice`);
      if (sc.cap === 7168) {
        assert.deepEqual(payload.slices.discover_counts, { golden_pins_count: 14, linkless_vacuum_count: 7 });
      }
      if (sc.expectPartial) {
        assert.equal(payload.slices.folders.partial, true);
        assert.equal(payload.slices.folders.total_folders, sc.folderCount);
      } else {
        assert.equal(payload.slices.folders.partial, undefined);
        assert.equal(payload.slices.folders.folders.length, sc.folderCount);
      }
      if (sc.activeId) {
        const activeEntry = payload.slices.folders.folders.find((f) => f.id === sc.activeId);
        assert.ok(activeEntry, `${sc.routeKind} must include active folder ${sc.activeId}`);
        assert.equal(activeEntry.header_counts.taxonomy_terms_count, 67);
        assert.equal(activeEntry.header_counts.unique_pins_count, 420);
        for (const dupKey of REDUNDANT_TOP_KEYS) {
          assert.equal(dupKey in activeEntry, false, `Active folder bootstrap must not duplicate ${dupKey} at top level`);
        }
      }
    }

    // Browser studio hydration with `partial: true` folders slice: zero-flash activeFolder + full list fetch
    const fullFolders30 = makeFolders(30);
    const partialBoot = {
      v: 1, workspace_id: 1,
      slices: {
        workspaces: { success: true, active_workspace_id: 1, workspaces: [{ id: 1, name: 'WS1', is_default: true }] },
        folders: {
          success: true, partial: true, total_folders: 30,
          folders: [{
            id: 15, name: 'Camp 15', color: '#334155', icon: 'folder', keyword_count: 24, creator_count: 8, pin_graph_seeds_count: 6,
            header_counts: makeActiveDetail(15).header_counts
          }]
        }
      }
    };
    const jsonFoldersRes = () => new Response(JSON.stringify({ success: true, folders: fullFolders30 }), { status: 200, headers: { 'content-type': 'application/json' } });
    const cmdCode = getClientJsAsset('command-palette').code;
    const folderUrls = [];
    const folderRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('15', 'crossover')", pathname: '/campaigns/15',
      fetchImpl: async (url) => { folderUrls.push(String(url)); return jsonFoldersRes(); }
    });
    folderRig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
    folderRig.win.__PAE_SSR_BOOTSTRAP__ = structuredClone(partialBoot);
    folderRig.appInstance._hydrateFromBootstrapSync();
    assert.equal(folderRig.appInstance.activeFolder?.header_counts?.taxonomy_terms_count, 67);
    assert.equal(folderRig.appInstance._foldersListPartial, true);
    await folderRig.appInstance.loadFolders(false);
    assert.equal(folderRig.appInstance.foldersList.length, 30, 'loadFolders must fetch full campaign list when bootstrap is partial');
    assert.equal(folderRig.appInstance._foldersListPartial, false);
    assert.equal(folderRig.appInstance.activeFolder?.header_counts?.taxonomy_terms_count, 67, 'Full list fetch must preserve activeFolder header_counts');
    assert.ok(folderUrls.some((u) => u.includes('/api/folders?lite=true')));

    const kwUrls = [];
    const kwRig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: getClientJsAsset('keywords').code,
      factoryExpr: 'keywordStudio()', pathname: '/campaigns/15/keywords',
      fetchImpl: async (url) => { kwUrls.push(String(url)); return jsonFoldersRes(); }
    });
    kwRig.win.__PAE_ACTIVE_WORKSPACE_ID__ = 1;
    kwRig.win.__PAE_SSR_BOOTSTRAP__ = structuredClone(partialBoot);
    await kwRig.appInstance.fetchFolders();
    assert.equal(kwRig.appInstance.folders.length, 30, 'Keywords fetchFolders must hydrate complete list when bootstrap is partial');
    assert.ok(kwUrls.some((u) => u.includes('/api/folders?lite=true')));
    invalidateWorkspaceCaches(null);
  });

  it('2. isolates per-folder and per-keyword (`kw:` & `keyword:`) scoped taxonomy entries without sibling epoch bleed while preserving workspace-wide expiry', () => {
    _resetCacheEpochsForTest();
    invalidateWorkspaceCaches(null);

    const seedScoped = () => {
      for (const cache of [scopedTaxonomyCache, scopedTaxonomyPinsCache]) {
        cache.set('ws:1:folder:10:tax:all:rel:1', { scope: 'f10' });
        cache.set('ws:1:folder:20:tax:all:rel:1', { scope: 'f20' });
        cache.set('ws:1:kw:42:tax:all:rel:1', { scope: 'kw42' });
        cache.set('ws:1:keyword:42:tax:all:rel:1', { scope: 'keyword42' });
        cache.set('ws:1:kw:99:tax:all:rel:1', { scope: 'kw99' });
        cache.set('ws:1:keyword:99:tax:all:rel:1', { scope: 'keyword99' });
        cache.set('ws:2:folder:10:tax:all:rel:1', { scope: 'ws2_f10' });
        cache.set('ws:2:kw:42:tax:all:rel:1', { scope: 'ws2_kw42' });
        cache.set('ws:2:keyword:42:tax:all:rel:1', { scope: 'ws2_keyword42' });
      }
    };

    // A. Keyword-scoped invalidation (`keywords` & `taxonomy`) evicts BOTH kw:42 and keyword:42; preserves kw:99, keyword:99, folders, and WS2
    for (const scopes of [['keywords'], ['taxonomy']]) {
      seedScoped();
      invalidateWorkspaceCaches(1, { keywordId: 42, scopes });
      for (const cache of [scopedTaxonomyCache, scopedTaxonomyPinsCache]) {
        assert.equal(cache.get('ws:1:kw:42:tax:all:rel:1'), undefined, `${scopes}: kw:42 must evict`);
        assert.equal(cache.get('ws:1:keyword:42:tax:all:rel:1'), undefined, `${scopes}: keyword:42 must evict`);
        assert.deepEqual(cache.get('ws:1:kw:99:tax:all:rel:1'), { scope: 'kw99' }, `${scopes}: sibling kw:99 must survive`);
        assert.deepEqual(cache.get('ws:1:keyword:99:tax:all:rel:1'), { scope: 'keyword99' }, `${scopes}: sibling keyword:99 must survive`);
        assert.deepEqual(cache.get('ws:1:folder:10:tax:all:rel:1'), { scope: 'f10' }, `${scopes}: folder:10 must survive`);
        assert.deepEqual(cache.get('ws:2:kw:42:tax:all:rel:1'), { scope: 'ws2_kw42' }, `${scopes}: WS2 kw:42 must survive`);
        assert.deepEqual(cache.get('ws:2:keyword:42:tax:all:rel:1'), { scope: 'ws2_keyword42' }, `${scopes}: WS2 keyword:42 must survive`);
      }
    }

    // B. Folder-scoped invalidation (`folders` & `trends,taxonomy`) evicts ONLY folder:10; preserves folder:20, kw:42, keyword:42, and WS2
    for (const scopes of [['folders'], ['trends', 'taxonomy']]) {
      seedScoped();
      invalidateWorkspaceCaches(1, { folderId: 10, scopes });
      for (const cache of [scopedTaxonomyCache, scopedTaxonomyPinsCache]) {
        assert.equal(cache.get('ws:1:folder:10:tax:all:rel:1'), undefined, `${scopes}: folder:10 must evict`);
        assert.deepEqual(cache.get('ws:1:folder:20:tax:all:rel:1'), { scope: 'f20' }, `${scopes}: sibling folder:20 must survive`);
        assert.deepEqual(cache.get('ws:1:kw:42:tax:all:rel:1'), { scope: 'kw42' }, `${scopes}: kw:42 must survive`);
        assert.deepEqual(cache.get('ws:1:keyword:42:tax:all:rel:1'), { scope: 'keyword42' }, `${scopes}: keyword:42 must survive`);
        assert.deepEqual(cache.get('ws:2:folder:10:tax:all:rel:1'), { scope: 'ws2_f10' }, `${scopes}: WS2 folder:10 must survive`);
      }
    }

    // C. Workspace-wide invalidations expire ALL WS1 folder, kw, and keyword keys while preserving WS2
    for (const opts of [{ scopes: ['taxonomy'] }, { scopes: ['keywords'] }, { scopes: ['folders'] }, {}]) {
      seedScoped();
      invalidateWorkspaceCaches(1, opts);
      for (const cache of [scopedTaxonomyCache, scopedTaxonomyPinsCache]) {
        assert.equal(cache.get('ws:1:folder:10:tax:all:rel:1'), undefined);
        assert.equal(cache.get('ws:1:folder:20:tax:all:rel:1'), undefined);
        assert.equal(cache.get('ws:1:kw:42:tax:all:rel:1'), undefined);
        assert.equal(cache.get('ws:1:keyword:42:tax:all:rel:1'), undefined);
        assert.equal(cache.get('ws:1:kw:99:tax:all:rel:1'), undefined);
        assert.equal(cache.get('ws:1:keyword:99:tax:all:rel:1'), undefined);
        assert.deepEqual(cache.get('ws:2:folder:10:tax:all:rel:1'), { scope: 'ws2_f10' });
        assert.deepEqual(cache.get('ws:2:kw:42:tax:all:rel:1'), { scope: 'ws2_kw42' });
        assert.deepEqual(cache.get('ws:2:keyword:42:tax:all:rel:1'), { scope: 'ws2_keyword42' });
      }
    }
    invalidateWorkspaceCaches(null);
    _resetCacheEpochsForTest();
  });

  it('3. enforces complete process-local and edge cache coherence across mutating keyword and folder HTTP routes', async () => {
    _resetCacheEpochsForTest();
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) {
        return [
          { id: 1, name: 'WS1', slug: 'ws-1', icon: 'briefcase', is_default: true, campaign_count: 2 },
          { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
        ];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, execution_mode: 'fleet', default_serp_top_n: 25, extraction_targets: {}, pin_graph_rules: {} }];
      }
      if (/WITH target AS \(SELECT cp\.\* FROM competitor_profiles/i.test(q)) {
        return [{ id: 77, username: 'alicecraft', workspace_id: 1, owned: true, other_workspace_count: 0 }];
      }
      if (/WITH kw_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT DISTINCT kfi\.keyword_id[\s\S]*kfi\.keyword_id = ANY/i.test(q)) {
        const ids = Array.isArray(vals[1]) ? vals[1] : [];
        return ids.map((keyword_id) => ({ keyword_id }));
      }
      if (/FROM keyword_folders/i.test(q) && !/LOWER\(BTRIM\(name\)\)/i.test(q)) {
        const fid = Number(vals.find((v) => v === 10 || v === 20)) || 10;
        return [{ id: fid, name: `Camp ${fid}`, workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }];
      }
      if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 30, name: 'New Camp', workspace_id: 1, metadata: {} }];
      if (/UPDATE keyword_folders/i.test(q)) return [{ id: 10, name: 'Renamed Camp', workspace_id: 1, metadata: {} }];
      if (/DELETE FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'Deleted Camp', workspace_id: 1 }];
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 42, keyword: 'boho lamp', canonical_keyword: 'boho lamp', is_active: true }];
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 42, keyword: 'boho lamp', canonical_keyword: 'boho lamp', is_active: true }];
      if (/INSERT INTO workspace_keywords/i.test(q)) return [{ id: 42, is_active: false }, { id: 43, is_active: false }];
      if (/FROM keyword_expansions/i.test(q)) return [{ id: 501, workspace_id: 1, seed_term: 'boho', expanded_term: 'boho lamp', routing_status: 'new' }];
      if (/UPDATE keyword_expansions/i.test(q)) return [{ id: 501, routing_status: 'dismissed' }];
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'alicecraft', workspace_id: 1 }];
      if (/INSERT INTO folder_competitor_items|DELETE FROM folder_competitor_items/i.test(q)) return [{ folder_id: 10, competitor_id: 77 }];
      if (/INSERT INTO folder_pinned_domains|DELETE FROM folder_pinned_domains/i.test(q)) return [{ folder_id: 10, domain: 'craftblog.com' }];
      if (/INSERT INTO keyword_folder_items|DELETE FROM keyword_folder_items/i.test(q)) return [{ folder_id: 10, keyword_id: 42 }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 901, workspace_id: 1, folder_id: 10, status: 'queued', execution_mode: 'fleet', shards_total: 7 }];
      return [];
    });

    const app = makeTestApp({ sql, env: { GITHUB_PAT: 'ghp_test_token', GITHUB_OWNER: 'owner', GITHUB_REPO: 'repo' } });
    const edgeCounts = { ws1Tax: 0, ws1Dom: 0, ws1Cr: 0, ws1Kw: 0, ws2Dom: 0 };
    const touchEdge = async (key, field) => getCachedOrFetch(key, async () => ({ n: ++edgeCounts[field] }), 60_000, 60_000);
    const seedAll = async () => {
      scopedTaxonomyCache.set('ws:1:folder:10:tax:all:rel:1', { v: 1 });
      scopedTaxonomyCache.set('ws:1:folder:20:tax:all:rel:1', { v: 20 });
      scopedTaxonomyCache.set('ws:1:kw:42:tax:all:rel:1', { v: 42 });
      scopedTaxonomyPinsCache.set('ws:1:folder:10:taxpins:1', { v: 1 });
      scopedTaxonomyPinsCache.set('ws:1:folder:20:taxpins:1', { v: 20 });
      scopedTaxonomyPinsCache.set('ws:1:kw:42:taxpins:1', { v: 42 });
      domainIntelligenceCache.set('ws:1:domains:leaderboard', { v: 1 });
      creatorIntelligenceCache.set('ws:1:creators:list', { v: 1 });
      pinDossierCache.set('ws:1:pin:9001', { v: 1 });
      discoverCountsCache.set('ws:1:discover-counts:10:sql:1', { v: 1 });
      discoverCountsCache.set('ws:1:discover-counts:20:sql:1', { v: 20 });
      crossoverCache.set('ws:1:folder:10:cross', { v: 1 });
      folderDetailCache.set('ws:1:folder:10', { v: 1 });
      pulseMemoryCache.set('ws:1:pulse:10:24h', { v: 1 });
      scopedTaxonomyCache.set('ws:2:folder:10:tax:all:rel:1', { ws: 2 });
      domainIntelligenceCache.set('ws:2:domains:leaderboard', { ws: 2 });
      creatorIntelligenceCache.set('ws:2:creators:list', { ws: 2 });
      pinDossierCache.set('ws:2:pin:9001', { ws: 2 });
      await Promise.all([
        touchEdge('ws:1:taxonomy:probe', 'ws1Tax'), touchEdge('ws:1:domains:leaderboard:probe', 'ws1Dom'),
        touchEdge('ws:1:creators:probe', 'ws1Cr'), touchEdge('ws:1:keywords:probe', 'ws1Kw'), touchEdge('ws:2:domains:leaderboard:probe', 'ws2Dom')
      ]);
    };

    try {
      const kwRoutes = [
        { label: 'POST /api/keywords/intake', method: 'POST', url: '/api/keywords/intake', payload: { keywords: ['boho lamp'], folder_id: 10, execution_mode: 'fleet', run_serp: false } },
        { label: 'POST /api/keywords/status (batch)', method: 'POST', url: '/api/keywords/status', payload: { ids: [42, 43], is_active: false } },
        { label: 'POST /api/keywords/status (single)', method: 'POST', url: '/api/keywords/status', payload: { id: 42, is_active: true } },
        { label: 'DELETE /api/keywords', method: 'DELETE', url: '/api/keywords?id=42' },
        { label: 'POST /api/keywords/expansions/route', method: 'POST', url: '/api/keywords/expansions/route', payload: { expansion_ids: [501], routing_status: 'dismissed' } },
        { label: 'POST /api/keywords/sync (fleet)', method: 'POST', url: '/api/keywords/sync', payload: { keyword_id: 42, execution_mode: 'fleet' } }
      ];

      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        for (const rt of kwRoutes) {
          await seedAll();
          const pre = { ...edgeCounts };
          const res = await app.inject({ method: rt.method, url: rt.url, headers: WS_HEADERS(1), ...(rt.payload ? { payload: rt.payload } : {}) });
          assert.ok(res.statusCode >= 200 && res.statusCode < 300, `${rt.label} failed: ${res.statusCode} ${res.body}`);
          assert.equal(scopedTaxonomyCache.get('ws:1:kw:42:tax:all:rel:1'), undefined, `${rt.label} must evict scopedTaxonomyCache`);
          assert.equal(scopedTaxonomyPinsCache.get('ws:1:kw:42:taxpins:1'), undefined, `${rt.label} must evict scopedTaxonomyPinsCache`);
          assert.equal(domainIntelligenceCache.get('ws:1:domains:leaderboard'), undefined, `${rt.label} must evict domainIntelligenceCache`);
          assert.equal(creatorIntelligenceCache.get('ws:1:creators:list'), undefined, `${rt.label} must evict creatorIntelligenceCache`);
          assert.equal(pinDossierCache.get('ws:1:pin:9001'), undefined, `${rt.label} must evict pinDossierCache`);
          assert.equal(discoverCountsCache.get('ws:1:discover-counts:10:sql:1'), undefined, `${rt.label} must evict discoverCountsCache`);
          assert.equal(pulseMemoryCache.get('ws:1:pulse:10:24h'), undefined, `${rt.label} must evict pulseMemoryCache`);
          assert.deepEqual(scopedTaxonomyCache.get('ws:2:folder:10:tax:all:rel:1'), { ws: 2 }, `${rt.label} must preserve WS2 taxonomy`);
          assert.deepEqual(domainIntelligenceCache.get('ws:2:domains:leaderboard'), { ws: 2 }, `${rt.label} must preserve WS2 domains`);
          await Promise.all([
            touchEdge('ws:1:taxonomy:probe', 'ws1Tax'), touchEdge('ws:1:domains:leaderboard:probe', 'ws1Dom'),
            touchEdge('ws:1:creators:probe', 'ws1Cr'), touchEdge('ws:2:domains:leaderboard:probe', 'ws2Dom')
          ]);
          assert.deepEqual([edgeCounts.ws1Tax, edgeCounts.ws1Dom, edgeCounts.ws1Cr, edgeCounts.ws2Dom], [pre.ws1Tax + 1, pre.ws1Dom + 1, pre.ws1Cr + 1, pre.ws2Dom], `${rt.label} edge coherence`);
        }
      });

      const folderRoutes = [
        { label: 'POST /api/folders/:id/domains', method: 'POST', url: '/api/folders/10/domains', payload: { domain: 'craftblog.com' } },
        { label: 'DELETE /api/folders/:id/domains/:domain', method: 'DELETE', url: '/api/folders/10/domains/craftblog.com' },
        { label: 'POST /api/folders/:id/creators', method: 'POST', url: '/api/folders/10/creators', payload: { competitor_id: 77 } },
        { label: 'DELETE /api/folders/:id/creators/:cid', method: 'DELETE', url: '/api/folders/10/creators/77' },
        { label: 'POST /api/folders/:id/items', method: 'POST', url: '/api/folders/10/items', payload: { keyword_id: 42 } },
        { label: 'DELETE /api/folders/:id/items/:keywordId', method: 'DELETE', url: '/api/folders/10/items/42' },
        { label: 'POST /api/folders/:id/prune-pins', method: 'POST', url: '/api/folders/10/prune-pins', payload: { dry_run: false } },
        { label: 'POST /api/folders', method: 'POST', url: '/api/folders', payload: { name: 'New Camp' }, createdOnly: true },
        { label: 'PATCH /api/folders/:id', method: 'PATCH', url: '/api/folders/10', payload: { name: 'Renamed Camp' } },
        { label: 'DELETE /api/folders/:id', method: 'DELETE', url: '/api/folders/10' }
      ];

      for (const rt of folderRoutes) {
        await seedAll();
        const pre = { ...edgeCounts };
        const res = await app.inject({ method: rt.method, url: rt.url, headers: WS_HEADERS(1), ...(rt.payload ? { payload: rt.payload } : {}) });
        assert.ok(res.statusCode >= 200 && res.statusCode < 300, `${rt.label} failed: ${res.statusCode} ${res.body}`);
        if (!rt.createdOnly) {
          assert.equal(scopedTaxonomyCache.get('ws:1:folder:10:tax:all:rel:1'), undefined, `${rt.label} must evict folder 10 taxonomy`);
          assert.equal(scopedTaxonomyPinsCache.get('ws:1:folder:10:taxpins:1'), undefined, `${rt.label} must evict folder 10 taxonomy pins`);
          assert.equal(discoverCountsCache.get('ws:1:discover-counts:10:sql:1'), undefined, `${rt.label} must evict folder 10 discoverCountsCache`);
          assert.equal(crossoverCache.get('ws:1:folder:10:cross'), undefined, `${rt.label} must evict folder 10 crossoverCache`);
          assert.equal(folderDetailCache.get('ws:1:folder:10'), undefined, `${rt.label} must evict folder 10 folderDetailCache`);
          assert.equal(pulseMemoryCache.get('ws:1:pulse:10:24h'), undefined, `${rt.label} must evict folder 10 pulseMemoryCache`);
        }
        assert.equal(domainIntelligenceCache.get('ws:1:domains:leaderboard'), undefined, `${rt.label} must evict domainIntelligenceCache`);
        assert.equal(creatorIntelligenceCache.get('ws:1:creators:list'), undefined, `${rt.label} must evict creatorIntelligenceCache`);
        assert.equal(pinDossierCache.get('ws:1:pin:9001'), undefined, `${rt.label} must evict pinDossierCache`);
        assert.deepEqual(scopedTaxonomyCache.get('ws:1:folder:20:tax:all:rel:1'), { v: 20 }, `${rt.label} must isolate sibling folder 20 taxonomy`);
        assert.deepEqual(discoverCountsCache.get('ws:1:discover-counts:20:sql:1'), { v: 20 }, `${rt.label} must isolate sibling folder 20 discover counts`);
        assert.deepEqual(domainIntelligenceCache.get('ws:2:domains:leaderboard'), { ws: 2 }, `${rt.label} must preserve WS2 domains`);
        assert.deepEqual(creatorIntelligenceCache.get('ws:2:creators:list'), { ws: 2 }, `${rt.label} must preserve WS2 creators`);
        await Promise.all([
          touchEdge('ws:1:domains:leaderboard:probe', 'ws1Dom'), touchEdge('ws:1:creators:probe', 'ws1Cr'), touchEdge('ws:2:domains:leaderboard:probe', 'ws2Dom')
        ]);
        assert.deepEqual([edgeCounts.ws1Dom, edgeCounts.ws1Cr, edgeCounts.ws2Dom], [pre.ws1Dom + 1, pre.ws1Cr + 1, pre.ws2Dom], `${rt.label} edge coherence`);
      }
    } finally {
      invalidateWorkspaceCaches(null);
      await invalidateEdgeCache();
      _resetCacheEpochsForTest();
      await app.close();
    }
  });

  it('4. enforces identical strict < 65 * 1024 byte wire-cap boundary across live V6 evaluators', () => {
    const cap = V6_BUDGETS.taxonomyWireMaxBytes;
    assert.equal(cap, 65 * 1024);
    assert.equal(evaluateWirePayloadCap(0).maxBytes, cap);
    const sample = {
      success: true, workspace_id: 1, surface: 'all',
      surface_counts: { all: 1, active_serp: 1, displaced_vault: 0, related: 0, newborn: 0 },
      tabs: { pairs_triplets: { pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 } }
    };
    assert.equal(evaluateTaxonomyV6Contract(sample, cap - 1).pass, true);
    assert.equal(evaluateWirePayloadCap(cap - 1).pass, true);
    assert.equal(evaluateTaxonomyV6Contract(sample, cap).pass, false);
    assert.equal(evaluateWirePayloadCap(cap).pass, false);
  });
});
