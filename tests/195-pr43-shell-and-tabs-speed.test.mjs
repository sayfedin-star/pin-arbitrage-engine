/**
 * tests/195-pr43-shell-and-tabs-speed.test.mjs
 *
 * PR #43 Wave 1 (`shell-and-tabs`) behavioral test suite (`<= 490 NL`, 0 node:fs, 0 live DB/net):
 * 1. Read-only `getFolder()` backed by `folder_summary_stats` + deduplicated async SWR + fatal PG rethrow.
 * 2. Cache core contracts: `folderCreatorsCache`, `folderPromotedAdsCache`, selective per-folder
 *    `domainIntelligenceCache`, `folderDetailCache` sibling isolation, and `scopedTaxonomyCache` SWR.
 * 3. Tabs 2, 4, 6, 7 backend speed: Promoted Ads meta/page cache, Taxonomy slim projection + dict cache,
 *    and Discover 60s TTL + instant mutation invalidation.
 * 4. SSR bootstrap byte caps, parallel Page-1 preload (`__PAE_PRELOAD__`), zero 0-state flash,
 *    zero mount double-fetches across Folders/Domains/Keywords/Discover, and `[B5]` header reactivity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  folderDetailCache,
  folderCreatorsCache,
  folderPromotedAdsCache,
  domainIntelligenceCache,
  scopedTaxonomyCache,
  scopedTaxonomyPinsCache,
  leanTaxonomyDictCache,
  invalidateWorkspaceCaches,
  invalidateFolderCache
} from '../src/lib/cache-registry.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { requestContextStorage, invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { getFolder } from '../src/modules/keywords/folders-read.mjs';
import { listFolderPromotedPins } from '../src/modules/keywords/serp-promoted-queries.mjs';
import { getLeanInterestTaxonomyCacheEntries, setInterestTaxonomyCacheEntry } from '../src/modules/keywords/trends-cache.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { DEFAULT_INLINE_CAP_BYTES, DISCOVER_INLINE_CAP_BYTES, measureBootstrapBytes } from '../src/routes/ssr-bootstrap-slices.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset, serializeSafeJsonForInlineScript } from '../src/ui/client-assets.mjs';
import { createMockSql, TEST_API_KEY } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function resetAll() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();
  _resetCacheEpochsForTest();
}

function bootStudioVm({ studio, factoryExpr, pathname = '/', search = '', pageData = {}, ssrBootstrap = null, preloadUrl = null, preloadBody = null, initialFolderId = null, fetchImpl }) {
  const storageMap = new Map();
  const storage = { get length() { return storageMap.size; }, key: (i) => Array.from(storageMap.keys())[i] ?? null, getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null), setItem: (k, v) => storageMap.set(k, String(v)), removeItem: (k) => storageMap.delete(k) };
  const listeners = new Map();
  const doc = {
    body: { classList: { add() {}, remove() {}, contains: () => false } },
    documentElement: { classList: { add() {}, remove() {}, contains: () => false } },
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}
  };
  const win = {
    __PAE_PAGE_DATA__: pageData,
    __PAE_ACTIVE_WORKSPACE_ID__: 1,
    ...(ssrBootstrap ? { __PAE_SSR_BOOTSTRAP__: ssrBootstrap } : {}),
    ...(initialFolderId != null ? { __INITIAL_FOLDER_ID__: String(initialFolderId) } : {}),
    URL, URLSearchParams, Headers, document: doc, localStorage: storage, sessionStorage: storage,
    location: { origin: 'http://localhost:3000', pathname, search, href: `http://localhost:3000${pathname}${search}`, assign: () => {}, reload: () => {} },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => { for (const fn of (listeners.get(ev?.type) || [])) fn(ev); },
    fetch: fetchImpl
  };
  win.window = win;
  win.globalThis = win;
  if (preloadUrl) {
    win.__PAE_PRELOAD__ = { url: preloadUrl, wid: 1, at: Date.now(), p: Promise.resolve({ ok: true, status: 200, data: preloadBody }) };
    win.__PAE_CONSUME_PRELOAD__ = (t) => {
      const c = win.__PAE_PRELOAD__;
      if (!c) return null;
      if (c.wid !== Number(win.__PAE_ACTIVE_WORKSPACE_ID__ || 1) || (Date.now() - c.at) > 15000) { win.__PAE_PRELOAD__ = null; return null; }
      if (String(t || '') !== c.url) return null;
      win.__PAE_PRELOAD__ = null;
      return c.p;
    };
  }
  const safeSetTimeout = (fn, ms, ...a) => { const t = setTimeout(fn, ms, ...a); if (t?.unref) t.unref(); return t; };
  const ctx = { window: win, globalThis: win, document: doc, localStorage: storage, sessionStorage: storage, URL, URLSearchParams, Headers, Response, fetch: fetchImpl, setTimeout: safeSetTimeout, clearTimeout, requestAnimationFrame: (fn) => safeSetTimeout(fn, 0), AbortController, AbortSignal, console };
  vm.createContext(ctx);
  vm.runInContext(PAE_SHELL_TEXT, ctx);
  vm.runInContext(getClientJsAsset(studio).code, ctx);
  const app = vm.runInContext(factoryExpr, ctx);
  app.$nextTick = () => {};
  app.$watch = () => {};
  return { win, app };
}

describe('195.1 — Read-Only getFolder() via folder_summary_stats + Deduplicated Async SWR', () => {
  it('reads fresh folder_summary_stats with 0 writes and serves dirty snapshot immediately with single-flight async SWR', async () => {
    await resetAll();
    const freshQueries = [];
    const freshSql = createMockSql((q) => {
      freshQueries.push(q);
      if (/FROM keyword_folders f/i.test(q) && /folder_summary_stats fss/i.test(q)) {
        return [{ id: 10, workspace_id: 1, name: 'Fresh Camp', keyword_count: 14, unique_pins_count: 320, domain_count: 22, taxonomy_terms_count: 85, promoted_ads_count: 9, discovered_creator_count: 7, pinned_domain_count: 3, _fss_present: true, _fss_dirty: false }];
      }
      return [];
    });

    const f1 = await getFolder(freshSql, 10, { workspaceId: 1 });
    assert.equal(f1.name, 'Fresh Camp');
    assert.equal(f1.header_counts.unique_pins_count, 320);
    assert.equal(f1.header_counts.taxonomy_terms_count, 85);
    assert.equal(freshQueries.length, 1, 'Fresh getFolder() must execute strictly 1 PK snapshot SELECT');
    assert.equal(freshQueries.some((q) => /INSERT INTO folder_summary_stats/i.test(q)), false, 'GET must be strictly read-only');

    // Second call hits 5m folderDetailCache with 0 SQL queries
    const f1Cached = await getFolder(freshSql, 10, { workspaceId: 1 });
    assert.equal(f1Cached.header_counts.unique_pins_count, 320);
    assert.equal(freshQueries.length, 1, 'Second getFolder() must hit folderDetailCache');
    assert.equal(folderDetailCache.defaultTtlMs, 5 * 60 * 1000);
    assert.equal(folderDetailCache.defaultStaleMs, 15 * 60 * 1000);

    // Dirty snapshot: serves last-known snapshot immediately (0 sync writes) & runs deduplicated async SWR refresh
    let bgUpserts = 0;
    let bgHeavyCounts = 0;
    const waitTasks = [];
    const dirtySql = createMockSql((q) => {
      if (/INSERT INTO folder_summary_stats/i.test(q)) { bgUpserts += 1; return []; }
      if (/AS _snap_dirty_version/i.test(q)) {
        bgHeavyCounts += 1;
        return [{ id: 11, workspace_id: 1, name: 'Dirty Camp', keyword_count: 15, unique_pins_count: 410, domain_count: 30, _snap_dirty_version: 4 }];
      }
      if (/FROM keyword_folders f/i.test(q) && /folder_summary_stats fss/i.test(q)) {
        return [{ id: 11, workspace_id: 1, name: 'Dirty Camp', keyword_count: 12, unique_pins_count: 200, domain_count: 18, _fss_present: true, _fss_dirty: true }];
      }
      return [];
    });

    await requestContextStorage.run({ ctx: { waitUntil: (p) => waitTasks.push(p) } }, async () => {
      const [rA, rB] = await Promise.all([
        getFolder(dirtySql, 11, { workspaceId: 1 }),
        getFolder(dirtySql, 11, { workspaceId: 1 })
      ]);
      assert.equal(rA.header_counts.unique_pins_count, 200, 'Dirty getFolder() must serve last-known snapshot immediately');
      assert.equal(rB.header_counts.unique_pins_count, 200);
    });
    assert.equal(waitTasks.length, 1, 'Concurrent dirty reads must deduplicate to 1 background refresh');
    await Promise.all(waitTasks);
    assert.equal(bgHeavyCounts, 1, 'Background SWR must run heavy count query once');
    assert.equal(bgUpserts, 1, 'Background SWR must upsert folder_summary_stats asynchronously');

    const afterSwr = await getFolder(dirtySql, 11, { workspaceId: 1 });
    assert.equal(afterSwr.header_counts.unique_pins_count, 410, 'Post-SWR read must serve refreshed cache entry');

    // Fatal PG programming error (42P01) must NEVER be swallowed in background SWR
    const fatalErrors = [];
    const fatalSql = createMockSql((q) => {
      if (/AS _snap_dirty_version/i.test(q)) {
        const e = new Error('relation "missing_table" does not exist');
        e.code = '42P01';
        throw e;
      }
      if (/FROM keyword_folders f/i.test(q) && /folder_summary_stats fss/i.test(q)) {
        return [{ id: 12, workspace_id: 1, name: 'Fatal Camp', keyword_count: 1, unique_pins_count: 5, _fss_present: true, _fss_dirty: true }];
      }
      return [];
    });
    const fatalWait = [];
    await requestContextStorage.run({ ctx: { __supportsThunkWaitUntil: true, waitUntil: (fn) => fatalWait.push(fn) } }, async () => {
      const snap = await getFolder(fatalSql, 12, { workspaceId: 1 });
      assert.equal(snap.name, 'Fatal Camp');
    });
    assert.equal(fatalWait.length, 1);
    const origErr = console.error;
    console.error = (...args) => fatalErrors.push(args.join(' '));
    try { await fatalWait[0](); } finally { console.error = origErr; }
    assert.ok(fatalErrors.some((m) => m.includes('missing_table')), 'Fatal PG error must propagate out of SWR refresh rather than being silently swallowed');
  });

  it('isolates sibling folders in folderDetailCache on folder-scoped creator/watchlist/domain mutations', async () => {
    await resetAll();
    folderDetailCache.set('ws:1:folder:10:sql:1', { id: 10, name: 'Camp 10' });
    folderDetailCache.set('ws:1:folder:20:sql:1', { id: 20, name: 'Camp 20' });
    folderDetailCache.set('ws:2:folder:10:sql:1', { id: 10, name: 'WS2 Camp 10' });

    invalidateWorkspaceCaches(1, { folderId: 10, scopes: ['folders', 'domains', 'creators', 'watchlist', 'pins', 'keywords'] });
    assert.equal(folderDetailCache.get('ws:1:folder:10:sql:1'), undefined, 'Mutated folder 10 must evict');
    assert.deepEqual(folderDetailCache.get('ws:1:folder:20:sql:1'), { id: 20, name: 'Camp 20' }, 'Sibling folder 20 must survive');
    assert.deepEqual(folderDetailCache.get('ws:2:folder:10:sql:1'), { id: 10, name: 'WS2 Camp 10' }, 'WS2 folder 10 must survive');

    // Workspace-wide creator mutation (no folderId) must evict all WS1 folders, preserving WS2
    invalidateWorkspaceCaches(1, { scopes: ['creators', 'watchlist'] });
    assert.equal(folderDetailCache.get('ws:1:folder:20:sql:1'), undefined);
    assert.deepEqual(folderDetailCache.get('ws:2:folder:10:sql:1'), { id: 10, name: 'WS2 Camp 10' });
  });
});

describe('195.2 — Cache Core: folderCreatorsCache, folderPromotedAdsCache, Selective domainIntelligenceCache & Taxonomy SWR', () => {
  it('enforces Wave 2 folderCreatorsCache & folderPromotedAdsCache TTL/SWR and folder-exact invalidation contracts', async () => {
    await resetAll();
    assert.equal(folderCreatorsCache.defaultTtlMs, 3 * 60 * 1000);
    assert.equal(folderCreatorsCache.defaultStaleMs, 9 * 60 * 1000);
    assert.equal(folderPromotedAdsCache.defaultTtlMs, 5 * 60 * 1000);
    assert.equal(folderPromotedAdsCache.defaultStaleMs, 15 * 60 * 1000);
    assert.equal(scopedTaxonomyCache.defaultTtlMs, 10 * 60 * 1000);
    assert.equal(scopedTaxonomyCache.defaultStaleMs, 30 * 60 * 1000);
    assert.equal(scopedTaxonomyPinsCache.defaultTtlMs, 10 * 60 * 1000);
    assert.equal(scopedTaxonomyPinsCache.defaultStaleMs, 30 * 60 * 1000);

    folderCreatorsCache.set('ws:1:folder:10:creators:p1', { creators: ['a'] });
    folderCreatorsCache.set('ws:1:folder:20:creators:p1', { creators: ['b'] });
    folderCreatorsCache.set('ws:2:folder:10:creators:p1', { creators: ['ws2'] });
    folderPromotedAdsCache.set('ws:1:folder:10:promoted:p1', { ads: [1] });
    folderPromotedAdsCache.set('ws:1:folder:20:promoted:p1', { ads: [2] });

    invalidateWorkspaceCaches(1, { folderId: 10, scopes: ['creators', 'folders', 'watchlist'] });
    assert.equal(folderCreatorsCache.get('ws:1:folder:10:creators:p1'), undefined);
    assert.deepEqual(folderCreatorsCache.get('ws:1:folder:20:creators:p1'), { creators: ['b'] }, 'Sibling folder 20 creators must survive');
    assert.deepEqual(folderCreatorsCache.get('ws:2:folder:10:creators:p1'), { creators: ['ws2'] }, 'WS2 creators must survive');

    invalidateFolderCache(20, 1);
    assert.equal(folderCreatorsCache.get('ws:1:folder:20:creators:p1'), undefined, 'invalidateFolderCache(20, 1) must evict folderCreatorsCache');
    assert.equal(folderPromotedAdsCache.get('ws:1:folder:20:promoted:p1'), undefined, 'invalidateFolderCache(20, 1) must evict folderPromotedAdsCache');
    assert.deepEqual(folderCreatorsCache.get('ws:2:folder:10:creators:p1'), { creators: ['ws2'] });
  });

  it('selectively invalidates domainIntelligenceCache per folder without evicting sibling campaigns', async () => {
    await resetAll();
    assert.equal(domainIntelligenceCache.defaultTtlMs, 5 * 60 * 1000);
    assert.equal(domainIntelligenceCache.defaultStaleMs, 15 * 60 * 1000);

    const kF10 = 'ws:1:folder:10:domains:leaderboard?folderId=10&page=1';
    const kF20 = 'ws:1:folder:20:domains:leaderboard?folderId=20&page=1';
    const kWs1 = 'ws:1:domains:leaderboard?page=1';
    const kWs2 = 'ws:2:folder:10:domains:leaderboard?folderId=10&page=1';
    domainIntelligenceCache.set(kF10, { f: 10 });
    domainIntelligenceCache.set(kF20, { f: 20 });
    domainIntelligenceCache.set(kWs1, { ws: 1 });
    domainIntelligenceCache.set(kWs2, { ws: 2 });

    invalidateWorkspaceCaches(1, { folderId: 10, scopes: ['folders', 'domains', 'pins'] });
    assert.equal(domainIntelligenceCache.get(kF10), undefined, 'Campaign 10 domains must evict');
    assert.equal(domainIntelligenceCache.get(kWs1), undefined, 'Workspace-wide unscoped domains must evict');
    assert.deepEqual(domainIntelligenceCache.get(kF20), { f: 20 }, 'Sibling Campaign 20 domains must stay cached');
    assert.deepEqual(domainIntelligenceCache.get(kWs2), { ws: 2 }, 'WS2 Campaign 10 domains must stay cached');
  });
});

describe('195.3 — Tabs 2, 4, 6, 7 Backend Speed (Promoted Ads, Taxonomy, Discover)', () => {
  it('caches Promoted Ads pages + folder filter options (1 SQL cold, slimmed SQL page 2, 0 SQL revisit)', async () => {
    await resetAll();
    const sqlLog = [];
    const promoSql = createMockSql((q) => {
      sqlLog.push(q);
      return [{
        total_unfiltered: 24, total_active: 18, total_advertisers: 6, total_keywords_with_ads: 4, total_filtered: 24,
        domain_options: ['brandA.com', 'brandB.com'], keyword_options: ['boho rug', 'jute rug'],
        effective_page: 1, has_row: true, creative_key: 'ck1', ad_identity_key: 'ad1', pin_id: '555000000001',
        advertiser_name: 'Brand A', domain: 'branda.com', clean_domain: 'branda.com', title: 'Rug Ad',
        is_active_latest: true, ad_seen_count: 5, keyword: 'boho rug', matched_keywords: ['boho rug']
      }];
    });
    const verifiedFolder = { id: 10, workspace_id: 1, name: 'Rugs' };

    const p1 = await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, page: 1, pageSize: 10, sort: 'seen', verifiedFolder });
    assert.equal(sqlLog.length, 1, 'Cold Promoted Ads load must execute strictly 1 SQL pass');
    assert.deepEqual(p1.domain_options, ['branda.com', 'brandb.com']);
    assert.deepEqual(p1.keyword_options, ['boho rug', 'jute rug']);

    const p1Again = await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, page: 1, pageSize: 10, sort: 'seen', verifiedFolder });
    assert.equal(sqlLog.length, 1, 'Warm Promoted Ads page revisit must execute 0 SQL queries');
    assert.equal(p1Again.unfiltered_total, 24);

    const p2 = await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, page: 2, pageSize: 10, sort: 'seen', verifiedFolder });
    assert.equal(sqlLog.length, 2, 'Page 2 cold fetch must execute 1 slimmed SQL pass');
    assert.equal(sqlLog[1].includes('AS domain_options'), false, 'Warm-meta Page 2 SQL must skip domain_options subquery');
    assert.equal(sqlLog[1].includes('AS keyword_options'), false, 'Warm-meta Page 2 SQL must skip keyword_options subquery');
    assert.equal(sqlLog[1].includes('AS total_unfiltered'), false, 'Warm-meta Page 2 SQL must skip total_unfiltered subquery');
    assert.deepEqual(p2.domain_options, ['branda.com', 'brandb.com'], 'Warm-meta Page 2 must preserve cached domain_options');

    invalidateWorkspaceCaches(1, { folderId: 10, scopes: ['keywords', 'folders'] });
    await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, page: 1, pageSize: 10, sort: 'seen', verifiedFolder });
    assert.equal(sqlLog.length, 3, 'Folder invalidation must bust folderPromotedAdsCache');
  });

  it('slims pinterest_interest_taxonomy lean queries and caches dictionary entries in leanTaxonomyDictCache', async () => {
    await resetAll();
    const calls = [];
    const taxSql = createMockSql((q) => {
      calls.push(q);
      if (/SELECT pit\.slug/i.test(q)) {
        return [{ slug: 'boho-rug', mapped: true, interest_id: '7001', name: 'Boho Rug', canonical_url: 'https://www.pinterest.com/ideas/boho-rug/7001/', search_volume: 42000, has_explicit_volume: true, breadcrumbs: ['Home Decor', 'Rugs'], updated_at: '2026-12-20T00:00:00Z' }];
      }
      return [];
    });

    const first = await getLeanInterestTaxonomyCacheEntries(taxSql, ['Boho Rug']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].includes('pit.related_interests'), false);
    assert.equal(calls[0].includes('pit.ideas_pivots'), false);
    assert.equal(calls[0].includes('pit.url_name'), false);
    assert.equal(calls[0].includes('pit.expires_at'), false);
    assert.equal(first.get('boho-rug')?.payload?.search_volume, 42000);

    const second = await getLeanInterestTaxonomyCacheEntries(taxSql, ['Boho Rug']);
    assert.equal(calls.length, 1, 'Repeat lean taxonomy lookup must hit leanTaxonomyDictCache with 0 PG reads');
    assert.equal(second.get('boho-rug')?.payload?.search_volume, 42000);
    assert.ok(leanTaxonomyDictCache.size >= 1);

    await setInterestTaxonomyCacheEntry(taxSql, 'Boho Rug', { mapped: true, interest_id: '7001', name: 'Boho Rug', search_volume: 55000 });
    await getLeanInterestTaxonomyCacheEntries(taxSql, ['Boho Rug']);
    assert.equal(calls.length, 3, 'Write to pinterest_interest_taxonomy must evict affected slug from leanTaxonomyDictCache');
  });

  it('caches Discover candidates/clusters for 60s and invalidates instantly on stage mutation', async () => {
    await resetAll();
    let candQueries = 0;
    let clusterQueries = 0;
    const sql = createMockSql((q) => {
      if (/FROM workspace_newborn_pins/i.test(q) && /SELECT/i.test(q)) {
        candQueries += 1;
        return [{ pin_id: '910000000001', total_count: 1, title: 'Fresh Pin', repin_count: 2000, save_count: 300, stage: 'new', is_golden_pin: true }];
      }
      if (/UPDATE workspace_newborn_pins/i.test(q)) return [{ pin_id: '910000000001' }];
      if (/FROM newborn_keyword_clusters/i.test(q)) { clusterQueries += 1; return [{ id: 5, seed_keyword: 'linen', keyword_count: 20 }]; }
      return [];
    });
    const app = await createPooledTestApp({ sql });
    try {
      const r1 = await app.inject({ method: 'GET', url: '/api/newborn/candidates?limit=10&offset=0&sort=repins', headers: AUTH_HDR });
      const afterR1 = candQueries;
      const r2 = await app.inject({ method: 'GET', url: '/api/newborn/candidates?limit=10&offset=0&sort=repins', headers: AUTH_HDR });
      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200);
      assert.ok(afterR1 >= 1, 'Cold GET /api/newborn/candidates must query DB');
      assert.equal(candQueries, afterR1, 'Second GET /api/newborn/candidates must hit 60s cache with 0 DB hits');

      const c1 = await app.inject({ method: 'GET', url: '/api/newborn/clusters?limit=20', headers: AUTH_HDR });
      const c2 = await app.inject({ method: 'GET', url: '/api/newborn/clusters?limit=20', headers: AUTH_HDR });
      assert.equal(c1.statusCode, 200);
      assert.equal(c2.statusCode, 200);
      assert.equal(clusterQueries, 1, 'Second GET /api/newborn/clusters must hit 60s cache');

      const st = await app.inject({ method: 'POST', url: '/api/newborn/candidates/stage', headers: AUTH_HDR, payload: { pin_ids: ['910000000001'], stage: 'watchlist' } });
      assert.equal(st.statusCode, 200);
      await app.inject({ method: 'GET', url: '/api/newborn/candidates?limit=10&offset=0&sort=repins', headers: AUTH_HDR });
      assert.ok(candQueries > afterR1, 'Stage mutation must instantly invalidate cached Discover candidates');
    } finally {
      await app.close();
      await resetAll();
    }
  });
});

describe('195.4 — SSR Bootstrap Caps, Parallel Page-1 Preload & Zero-Flash / Zero-Double-Fetch Clients', () => {
  it('enforces bootstrap byte caps, emits safe same-origin __PAE_PRELOAD__ head scripts, and leaks 0 secrets', async () => {
    await resetAll();
    const mockSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, max_pin_age_days: 30, min_repin_count: 1500, guest_only_discovery: false, pinterest_cookie_encrypted: 'SUPER_SECRET_COOKIE_XYZ', extraction_targets: { search: { enabled: true } }, pin_graph_rules: { min_repins: 1500 } }];
      if (/FROM workspace_newborn_pins/i.test(q)) return [{ golden_pins_count: 19, linkless_vacuum_count: 4 }];
      return [];
    });
    const activeDetail = { id: 42, name: 'Boho Living', keyword_count: 12, unique_pins_count: 450, domain_count: 34, pinned_domain_count: 0, promoted_ads_count: 8, taxonomy_terms_count: 95, discovered_creator_count: 11, header_counts: { unique_pins_count: 450, promoted_ads_count: 8, keyword_count: 12, taxonomy_terms_count: 95, discovered_creator_count: 11, domain_count: 34, pinned_domain_count: 0, newborn_inbox_count: 6, pin_graph_seeds_count: 3 } };
    const selectors = [activeDetail, { id: 43, name: 'Modern Kitchen', keyword_count: 5 }];
    const cases = [
      { routeKind: 'campaigns_hub', url: '/campaigns', expectPreload: '/api/folders?sort=updated_at&sort_dir=desc&limit=50&page=1', cap: DEFAULT_INLINE_CAP_BYTES },
      { routeKind: 'campaign_detail', url: '/campaigns/42', expectPreload: '/api/folders/42/crossover?page=1&page_size=10&window=24h&scope=all&sort=velocity_desc', cap: DEFAULT_INLINE_CAP_BYTES },
      { routeKind: 'campaign_detail', url: '/campaigns/42/promoted-ads', expectPreload: '/api/folders/42/promoted-ads?page=1&page_size=10&sort=seen', cap: DEFAULT_INLINE_CAP_BYTES },
      { routeKind: 'campaign_detail', url: '/campaigns/42/taxonomy', expectPreload: '/api/folders/42/taxonomy?surface=all&tab=pairs&pairs_mode=pairs&tab_page=1&tab_limit=25&tab_sort=velocity', cap: DEFAULT_INLINE_CAP_BYTES },
      { routeKind: 'domains', url: '/campaigns/42/domains', expectPreload: '/api/domains?page=1&limit=10&sort=visibility&pillar=all&folder_id=42&logic_mode=and', cap: DEFAULT_INLINE_CAP_BYTES },
      { routeKind: 'campaign_keywords', url: '/campaigns/42/keywords', expectPreload: '/api/keywords?limit=10&offset=0&fields=slim&folder_id=42&sort=total_pins', cap: DEFAULT_INLINE_CAP_BYTES },
      { routeKind: 'campaign_discover', url: '/campaigns/42/discover', expectPreload: '/api/newborn/candidates?limit=10&offset=0&sort=repins&folder_id=42&max_age_days=30', cap: DISCOVER_INLINE_CAP_BYTES },
      { routeKind: 'creators', url: '/campaigns/42/creators', expectPreload: null, cap: DEFAULT_INLINE_CAP_BYTES }
    ];

    for (const c of cases) {
      const store = { workspaceId: 1, csrfToken: 'tok' };
      await requestContextStorage.run(store, async () => {
        const req = { url: c.url, headers: { 'x-api-key': TEST_API_KEY }, authMode: 'session' };
        const payload = await resolveAndAttachSsrBootstrap({
          sql: mockSql, request: req, routeKind: c.routeKind,
          listFolderSelectorsFn: async () => selectors,
          getFolderFn: async () => activeDetail
        });
        assert.ok(payload, `${c.url} must produce bootstrap`);
        assert.ok(measureBootstrapBytes(payload) <= c.cap, `${c.url} exceeded bootstrap byte cap (${measureBootstrapBytes(payload)} > ${c.cap})`);
        assert.equal(store.ssrPreloadUrl, c.expectPreload, `${c.url} preload URL mismatch`);
        const head = renderSharedDocumentHead({ title: 'Test' });
        assert.equal(head.includes('SUPER_SECRET_COOKIE_XYZ'), false, `${c.url} must leak 0 secret bytes`);
        if (c.expectPreload) {
          assert.ok(head.includes('window.__PAE_PRELOAD__') && head.includes(serializeSafeJsonForInlineScript(c.expectPreload)), `${c.url} head must emit parallel preload script`);
          assert.ok(head.indexOf('window.__PAE_PRELOAD__') < head.indexOf('/pae-shell.js'), `${c.url} preload must precede /pae-shell.js`);
        } else {
          assert.equal(head.includes('window.__PAE_PRELOAD__'), false, `${c.url} must not emit preload script`);
        }
      });
    }
  });

  it('hydrates synchronously before init (zero 0-state flash), skips redundant mount fetches, consumes preload once, and preserves [B5] header bus', async () => {
    const bootFolder42 = {
      id: 42, name: 'Boho Living', keyword_count: 12, creator_count: 11, pin_graph_seeds_count: 3,
      header_counts: { unique_pins_count: 450, promoted_ads_count: 8, keyword_count: 12, taxonomy_terms_count: 95, discovered_creator_count: 11, domain_count: 34, pinned_domain_count: 0, newborn_inbox_count: 6, pin_graph_seeds_count: 3 }
    };
    const scalarSettings = { success: true, workspace_id: 1, settings: { default_serp_top_n: 30, max_pin_age_days: 21, guest_only_discovery: true, default_capsule_mode: 'raw_capsule' } };
    const partialFolders = { success: true, partial: true, total_folders: 25, folders: [bootFolder42] };

    // 1. Folders Promoted Ads room: zero 0-state flash, 0 GET /api/folders/42, consumes preload with 0 network calls
    const fCalls = [];
    const promoUrl = '/api/folders/42/promoted-ads?page=1&page_size=10&sort=seen';
    const fRig = bootStudioVm({
      studio: 'folders', factoryExpr: "foldersApp('42', 'promoted')", pathname: '/campaigns/42/promoted-ads',
      ssrBootstrap: { v: 1, workspace_id: 1, slices: { folders: partialFolders, workspace_settings: scalarSettings } },
      preloadUrl: promoUrl, preloadBody: { success: true, unfiltered_total: 8, total: 8, active_count: 5, promoted_pins: [{ pin_id: '555000000001', title: 'Ad' }], pagination: { page: 1, page_size: 10, total_items: 8, total_pages: 1 } },
      fetchImpl: async (u) => { fCalls.push(String(u)); return okJson({ success: true }); }
    });
    assert.equal(fRig.app.activeFolder?.header_counts?.promoted_ads_count, 8, 'Folders must hydrate activeFolder before init()');
    await fRig.app.init();
    assert.deepEqual(fCalls, [], 'Folders promoted mount with bootstrap + preload must make 0 redundant network calls');
    assert.equal(fRig.app.promotedAds.length, 1);

    // 2. Domains scoped room: zero 0-state flash, 0 GET /api/folders/42, 0 GET /api/folders?lite=true, 0 GET pinned domains (count=0), consumes preload
    const dCalls = [];
    const domUrl = '/api/domains?page=1&limit=10&sort=visibility&pillar=all&folder_id=42&logic_mode=and';
    const dRig = bootStudioVm({
      studio: 'domains', factoryExpr: "domainsApp('', '42')", pathname: '/campaigns/42/domains',
      ssrBootstrap: { v: 1, workspace_id: 1, slices: { folders: partialFolders } },
      preloadUrl: domUrl, preloadBody: { success: true, total: 34, total_pages: 4, domains: [{ domain: 'boho.example', total_pins: 12 }], overview: { total_domains: 34 } },
      fetchImpl: async (u) => { dCalls.push(String(u)); return okJson({ success: true, items: [], folders: [bootFolder42, { id: 43, name: 'Other' }] }); }
    });
    assert.equal(dRig.app.activeFolder?.header_counts?.domain_count, 34, 'Domains must hydrate activeFolder before init()');
    dRig.app.init();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(dCalls.some((u) => u.includes('/api/folders/42')), false, 'Domains must skip redundant GET /api/folders/42 and /domains when pinned=0');
    assert.equal(dCalls.some((u) => u.includes('/api/folders?lite=true')), false, 'Domains scoped mount must skip eager GET /api/folders?lite=true');
    assert.equal(dCalls.some((u) => u.startsWith('/api/domains?')), false, 'Domains must consume Page-1 preload with 0 duplicate /api/domains fetch');
    assert.equal(dRig.app.domains.length, 1);
    // [B5] Campaign Header Bus reactivity preserved
    assert.equal(dRig.win.PAE.applyCampaignCountsEvent(dRig.app, { folder_id: '42', header_counts: { pinned_domain_count: 2 } }), true);
    assert.equal(dRig.app.activeFolder.header_counts.pinned_domain_count, 2);
    assert.equal(dRig.win.PAE.applyCampaignCountsEvent(dRig.app, { folder_id: '99', header_counts: { pinned_domain_count: 9 } }), false);
    assert.equal(dRig.app.activeFolder.header_counts.pinned_domain_count, 2, 'Cross-folder [B5] event must be ignored');

    // 3. Keywords scoped room: accepts lightweight scalar bootstrap settings (0 GET /api/workspaces/settings on mount), lazy full load on openIntakeModal
    const kCalls = [];
    const kwUrl = '/api/keywords?limit=10&offset=0&fields=slim&folder_id=42&sort=total_pins';
    const kRig = bootStudioVm({
      studio: 'keywords', factoryExpr: 'keywordStudio()', pathname: '/campaigns/42/keywords', initialFolderId: 42,
      ssrBootstrap: { v: 1, workspace_id: 1, slices: { folders: partialFolders, workspace_settings: scalarSettings } },
      preloadUrl: kwUrl, preloadBody: { success: true, total: 12, keywords: [{ id: 1, keyword: 'boho rug', total_pins: 40 }] },
      fetchImpl: async (u) => {
        kCalls.push(String(u));
        if (String(u).includes('/api/workspaces/settings')) return okJson({ success: true, settings: { ...scalarSettings.settings, pin_graph_rules: { min_repins: 1800 }, extraction_targets: { search: { enabled: true }, home_feed: { enabled: true } } } });
        return okJson({ success: true, folders: [bootFolder42, { id: 43, name: 'Other' }] });
      }
    });
    assert.equal(kRig.app.activeFolder?.header_counts?.keyword_count, 12, 'Keywords must hydrate activeFolder before init()');
    assert.equal(kRig.app.appSettings.default_serp_top_n, 30, 'Keywords must hydrate scalar appSettings before init()');
    kRig.app.init();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(kCalls, [], 'Keywords scoped mount must make 0 redundant settings/folders/keywords fetches when bootstrap + preload present');
    assert.equal(kRig.app.keywords.length, 1);
    kRig.app.openIntakeModal();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(kCalls.some((u) => u.includes('/api/workspaces/settings')), 'openIntakeModal must lazily hydrate full settings rules');
    assert.ok(kCalls.some((u) => u.includes('/api/folders?lite=true')), 'openIntakeModal must lazily hydrate partial folders list');
    kRig.app.destroy();

    // 4. Discover scoped room: zero 0-state flash, 0 GET /api/newborn/overview, 0 GET /api/workspaces/settings, 0 GET /api/folders?lite=true, consumes preload
    const nCalls = [];
    const candUrl = '/api/newborn/candidates?limit=10&offset=0&sort=repins&folder_id=42&max_age_days=21';
    const nRig = bootStudioVm({
      studio: 'newborn', factoryExpr: "newbornStudioApp('42', 'results')", pathname: '/campaigns/42/discover',
      ssrBootstrap: { v: 1, workspace_id: 1, slices: { folders: partialFolders, workspace_settings: scalarSettings, discover_counts: { golden_pins_count: 19, linkless_vacuum_count: 4 } } },
      preloadUrl: candUrl, preloadBody: { success: true, total: 19, candidates: [{ pin_id: '910000000001', title: 'Golden' }] },
      fetchImpl: async (u) => { nCalls.push(String(u)); return okJson({ success: true, runs: [], total: 0 }); }
    });
    assert.equal(nRig.app.activeFolder?.header_counts?.unique_pins_count, 450, 'Discover must hydrate activeFolder before init()');
    assert.equal(nRig.app.overview?.counts?.golden_pins_count, 19);
    await nRig.app.init();
    assert.deepEqual(nCalls, ['/api/newborn/runs?folder_id=42&limit=10&offset=0'], 'Discover scoped mount must only fetch runs when bootstrap + preload present');
    assert.equal(nRig.app.candidates.length, 1);
    nRig.app.destroy();
  });
});
