/**
 * tests/200-pr43-redteam-remediations.test.mjs
 *
 * Offline Behavioral Regression Suite for PR #43 Red-Team Audit Remediations (`<= 490 NL`, 0 `node:fs`):
 *  - P1-1: 3-distinct-handle (`creator_username`/`origin_creator_username`/`pinner_username`) UI SQL parity
 *  - P1-2: Numeric-safe OWASP CSV cell sanitization (preserves negative deltas, neutralizes formulas)
 *  - P1-3: `reapOrphanedCreatorsAfterUnlink` index-only short-circuit + single batched reap in backfill CLI
 *  - P1-4: `/campaigns/:id/discover` campaign `max_pin_age_days` bootstrap + `/keywords?folder_id=N` preload parity
 *  - P2-1..P2-9: Canonical cache keys, selective domain refresh, async dirty-hook race re-eviction,
 *    >200-row `discovery=false` CSV export, single-keyword 5x3 scoping, backfill `manual_filter` guard
 *    + `markFolderSummaryDirty`, `healCreatorCeilings` 3d deltas, `queryDispatchTelemetryCounts` Stage 2 guard,
 *    multi-word `+`/`%20` preload parity, and `buildFolderCreatorsCacheKey` pagination canonicalization.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { buildFolderPinVelocityAndAggCtesSql } from '../src/modules/keywords/folders-creators-sql.mjs';
import {
  buildCompetitorSurfaceRoleCtesSql,
  createCreatorsCsvReadable
} from '../src/modules/creators/competitors-crud-helpers.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../src/modules/workspaces/entity-lifecycle.mjs';
import { runCampaignCreatorsBackfillAndCleanup } from '../scripts/lib/creator-profile-metrics-backfill.mjs';
import { resolveAndAttachSsrBootstrap } from '../src/routes/ssr-bootstrap.mjs';
import { DISCOVER_INLINE_CAP_BYTES, measureBootstrapBytes } from '../src/routes/ssr-bootstrap-slices.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset, serializeSafeJsonForInlineScript } from '../src/ui/client-assets.mjs';
import { listFolderPromotedPins } from '../src/modules/keywords/serp-promoted-queries.mjs';
import { listFolders } from '../src/modules/keywords/folders-read.mjs';
import { invalidateDomainsLeaderboardScope } from '../src/routes/domains-helpers.mjs';
import { buildCampaignFiveSurfacePinsSql } from '../src/modules/workspaces/campaign-scope-sql.mjs';
import { healCreatorCeilings, queryDispatchTelemetryCounts } from '../scripts/lib/creator-fleet-helpers.mjs';
import { buildFolderCreatorsCacheKey } from '../src/routes/folders-subroutes-helpers.mjs';
import {
  domainIntelligenceCache,
  folderDetailCache,
  folderPromotedAdsCache,
  foldersListCache,
  invalidateFolderCache,
  invalidateWorkspaceCaches
} from '../src/lib/cache-registry.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { requestContextStorage, invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { TWO_WORKSPACES_FIXTURE, TEST_API_KEY, createMockSql, makeTestApp, makeWsHeaders } from './helpers/mock-harness.mjs';
import '../src/modules/keywords/folder-summary-stats.mjs';

const okJson = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function readStreamText(readable) {
  let out = '';
  for await (const chunk of readable) out += String(chunk);
  return out;
}

async function resetCaches() {
  invalidateWorkspaceCaches(null);
  await invalidateEdgeCache();
  _resetCacheEpochsForTest();
}

function bootStudioVm({ studio, factoryExpr, pathname = '/', search = '', ssrBootstrap = null, preloadUrl = null, preloadBody = null, initialFolderId = null, fetchImpl }) {
  const storageMap = new Map();
  const storage = {
    get length() { return storageMap.size; },
    key: (i) => Array.from(storageMap.keys())[i] ?? null,
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  };
  const doc = {
    body: { classList: { add() {}, remove() {}, contains: () => false } },
    documentElement: { classList: { add() {}, remove() {}, contains: () => false } },
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}
  };
  const win = {
    __PAE_PAGE_DATA__: {},
    __PAE_ACTIVE_WORKSPACE_ID__: 1,
    ...(ssrBootstrap ? { __PAE_SSR_BOOTSTRAP__: ssrBootstrap } : {}),
    ...(initialFolderId != null ? { __INITIAL_FOLDER_ID__: String(initialFolderId) } : {}),
    URL, URLSearchParams, Headers, document: doc, localStorage: storage, sessionStorage: storage,
    location: { origin: 'http://localhost:3000', pathname, search, href: `http://localhost:3000${pathname}${search}`, assign: () => {}, reload: () => {} },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {},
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

describe('200.1 — P1-1 (4-Distinct-Handles Unified UI SQL Parity) & P1-2 (Numeric-Safe OWASP CSV)', () => {
  it('P1-1: emits canonical 4-col role-aware LATERAL in BOTH Campaign Creators and Global Creators surface-role CTEs', () => {
    const spy = createMockSql(() => []);
    const campSql = buildFolderPinVelocityAndAggCtesSql(spy, 12, 2, { surface: 'active_serp', includeVelocity: false }).text;
    const globalSql = buildCompetitorSurfaceRoleCtesSql(spy, { wid: 2, fid: null, surface: 'active_serp', role: 'all' }).cteSql.text;

    for (const [label, q] of [['campaign', campSql], ['global', globalSql]]) {
      assert.match(q, /ump\.creator_username[\s\S]*ump\.origin_creator_username[\s\S]*ump\.pinner_username[\s\S]*domain_official_user/i, `${label}: must project all 4 pin creator attributions`);
      assert.match(q, /AS\s+h\(raw_username,\s*is_origin_creator,\s*is_saved_by_pinner,\s*is_domain_owner\)/i, `${label}: must emit canonical 4-col role-aware LATERAL`);
      assert.match(q, /BOOL_OR\((?:afp|h)\.is_origin_creator\)\s+AS\s+is_origin_creator[\s\S]*BOOL_OR\((?:afp|h)\.is_saved_by_pinner\)\s+AS\s+is_saved_by_pinner[\s\S]*BOOL_OR\((?:afp|h)\.is_domain_owner\)\s+AS\s+is_domain_owner/i, `${label}: must aggregate all 3 orthogonal role flags`);
    }
  });

  it('P1-2: preserves negative finite numbers & pure numeric strings without apostrophe while neutralizing all formula vectors', async () => {
    const csv = await readStreamText(createCreatorsCsvReadable({
      firstRows: [
        { username: 'clean_neg', monthly_reach: 12000, delta_reach_24h: -1500, profile_views: 50000, delta_views_24h: -420, total_pins: 88, total_boards: 9, last_pin_at: null, website_url: 'https://good.example.com' },
        { username: 'str_neg', monthly_reach: NaN, delta_reach_24h: '-99.5', profile_views: Infinity, delta_views_24h: '-0', total_pins: 1, total_boards: 1, last_pin_at: null, website_url: null },
        { username: 'formula_1', monthly_reach: 100, delta_reach_24h: '-1+1', profile_views: 100, delta_views_24h: '=SUM(A1)', total_pins: 1, total_boards: 1, last_pin_at: null, website_url: null },
        { username: 'formula_2', monthly_reach: 100, delta_reach_24h: '  -cmd', profile_views: 100, delta_views_24h: '  -1500', total_pins: 1, total_boards: 1, last_pin_at: null, website_url: null },
        { username: 'formula_3', monthly_reach: 100, delta_reach_24h: '@evil', profile_views: 100, delta_views_24h: '\t=cmd', total_pins: 1, total_boards: 1, last_pin_at: null, website_url: null },
        { username: 'formula_4', monthly_reach: 100, delta_reach_24h: '\n=1+1', profile_views: 100, delta_views_24h: '+999', total_pins: 1, total_boards: 1, last_pin_at: null, website_url: null }
      ],
      firstHasMore: false
    }));
    const [, r1, r2, r3, r4, r5, r6] = csv.trim().split('\n');
    assert.equal(csv.includes('\r'), false, 'CSV output must contain 0 CR bytes');
    assert.ok(r1.includes('"-1500"') && r1.includes('"-420"'), `Negative numeric deltas must not get apostrophe: ${r1}`);
    assert.equal(r1.includes("'-1500") || r1.includes("'-420"), false);
    assert.ok(r2.includes('"-99.5"') && r2.includes('"-0"') && r2.includes(',"",'), `Pure numeric strings & non-finite numbers handled cleanly: ${r2}`);
    assert.ok(r3.includes('"\'-1+1"') && r3.includes('"\'=SUM(A1)"'), `Formula arithmetic & = neutralized: ${r3}`);
    assert.ok(r4.includes('"\'  -cmd"') && r4.includes('"\'  -1500"'), `Leading whitespace + minus neutralized: ${r4}`);
    assert.ok(r5.includes('"\'@evil"') && r5.includes('"\'\t=cmd"'), `@ and tab formula neutralized: ${r5}`);
    assert.ok(r6.includes('"\' =1+1"') && r6.includes('"\'+999"'), `Newline-prefixed and leading + neutralized: ${r6}`);
  });
});

describe('200.2 — P1-3 (Orphan Reap Short-Circuit & Batched Reap) & P2-6 (Backfill Guards + Dirty Bump)', () => {
  it('P1-3: short-circuits with 0 UMP/active_surface_pins scan when all candidates remain linked, and narrows to unlinkedIds only', async () => {
    const linkedSql = createMockSql(() => []);
    const res1 = await reapOrphanedCreatorsAfterUnlink(linkedSql, [10, 20], 2);
    assert.deepEqual(res1, []);
    assert.equal(linkedSql.calls.length, 2, 'Must execute only FOR UPDATE + index-only pre-check');
    assert.equal(linkedSql.calls.some((c) => /active_surface_pins|universal_master_pins/i.test(c.sql)), false);

    const partialSql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q) && /NOT EXISTS/i.test(q) && !/active_surface_handles/i.test(q)) return [{ id: 20 }];
      if (/active_surface_handles/i.test(q)) return [{ id: 20 }];
      return [];
    });
    const res2 = await reapOrphanedCreatorsAfterUnlink(partialSql, [10, 20], 2);
    assert.deepEqual(res2, [20]);
    const surfaceCall = partialSql.calls.find((c) => /active_surface_handles/i.test(c.sql));
    assert.ok(surfaceCall && surfaceCall.values.some((v) => Array.isArray(v) && v.length === 1 && v[0] === 20),
      'Active-surface retention check must evaluate strictly narrowed unlinkedIds [20]');
  });

  it('P1-3 + P2-6: batches orphan reaping once across workspaces, guards manual_filter wctp, and marks folder_summary_stats dirty', async () => {
    const sql = createMockSql((q) => {
      if (/SELECT DISTINCT cl\.folder_id, cl\.workspace_id/i.test(q)) return [{ folder_id: 5, workspace_id: 1, competitor_id: 501, username: 'backfill_alpha', custom_label: 'SERP Auto • F5' }];
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ folder_id: 5, workspace_id: 1, competitor_id: 501 }];
      if (/DELETE FROM folder_competitor_items fci/i.test(q)) {
        return [
          { fci_id: 88, folder_id: 5, workspace_id: 1, competitor_id: 601 },
          { fci_id: 89, folder_id: 14, workspace_id: 2, competitor_id: 602 }
        ];
      }
      if (/FROM keyword_folders/i.test(q) && /SELECT id::int AS folder_id/i.test(q)) return [{ folder_id: 5, workspace_id: 1 }];
      if (/FROM competitor_profiles cp/i.test(q) && /NOT EXISTS/i.test(q) && !/active_surface_handles/i.test(q)) return [{ id: 601 }, { id: 602 }];
      if (/active_surface_handles/i.test(q)) return [{ id: 601 }];
      return [];
    });
    const res = await runCampaignCreatorsBackfillAndCleanup(sql, { dryRun: false });
    assert.deepEqual([res.backfill.linked, res.cleanup.deleted, res.cleanup.orphans_reaped], [1, 2, 1]);

    const lockCalls = sql.calls.filter((c) => /FROM competitor_profiles cp[\s\S]*FOR UPDATE/i.test(c.sql));
    assert.equal(lockCalls.length, 1, 'Multi-workspace ghost cleanup must invoke reapOrphanedCreatorsAfterUnlink strictly ONCE');
    assert.deepEqual(lockCalls[0].values[0], [601, 602]);

    const ghostDel = sql.calls.find((c) => /DELETE FROM folder_competitor_items fci/i.test(c.sql));
    assert.match(ghostDel.sql, /workspace_creator_tracked_pins wctp[\s\S]*wctp\.enrollment_source = 'manual_filter'/i, 'Must protect manual_filter wctp creators');

    const dirtyCalls = sql.calls.filter((c) => /INSERT INTO folder_summary_stats/i.test(c.sql) && /dirty_version \+ 1/i.test(c.sql));
    assert.equal(dirtyCalls.length, 2, 'Must call markFolderSummaryDirty once per affected workspace (WS1 & WS2) inside tx');
    assert.ok(dirtyCalls.every((c) => c.inTx === true));
  });
});

describe('200.3 — P1-4 (/discover Age Override & /keywords?folder_id=N Preload) & P2-9(a) (Multi-Word +/%20 Preload)', () => {
  it('P1-4(a): preserves campaign max_pin_age_days=14 in <=7,168 B Discover bootstrap across 40 campaigns with 0 double-fetch', async () => {
    await resetCaches();
    const mockSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 40 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, max_pin_age_days: 30, min_repin_count: 1500, guest_only_discovery: false, extraction_targets: { search: { enabled: true } }, pin_graph_rules: { min_repins: 1500 } }];
      if (/FROM workspace_newborn_pins/i.test(q)) return [{ golden_pins_count: 11, linkless_vacuum_count: 2 }];
      return [];
    });
    const activeDetail = {
      id: 42, name: 'Fast Seasonal', keyword_count: 6, unique_pins_count: 120,
      max_pin_age_days: 14,
      pin_graph_rules: { max_pin_age_days: 0, min_repins: 0 },
      header_counts: { unique_pins_count: 120, promoted_ads_count: 2, keyword_count: 6, taxonomy_terms_count: 30, discovered_creator_count: 5, domain_count: 8, pinned_domain_count: 0, newborn_inbox_count: 11, pin_graph_seeds_count: 2 }
    };
    const selectors40 = [
      activeDetail,
      ...Array.from({ length: 39 }, (_, i) => ({ id: 100 + i, name: `Campaign ${i + 1}`, keyword_count: 3, creator_count: 2 }))
    ];
    const store = { workspaceId: 1, csrfToken: 'tok' };
    let payload;
    await requestContextStorage.run(store, async () => {
      payload = await resolveAndAttachSsrBootstrap({
        sql: mockSql,
        request: { url: '/campaigns/42/discover', headers: { 'x-api-key': TEST_API_KEY }, authMode: 'session' },
        routeKind: 'campaign_discover',
        listFolderSelectorsFn: async () => selectors40,
        getFolderFn: async () => activeDetail
      });
    });
    assert.ok(payload && measureBootstrapBytes(payload) <= DISCOVER_INLINE_CAP_BYTES, `Discover 40-campaign bootstrap must stay <= ${DISCOVER_INLINE_CAP_BYTES} B`);
    const bootActive = payload.slices.folders.folders.find((f) => Number(f.id) === 42);
    assert.equal(bootActive?.max_pin_age_days, 14, 'attachActiveFolderCounts must preserve scalar max_pin_age_days override');
    assert.equal(store.ssrPreloadUrl, '/api/newborn/candidates?limit=10&offset=0&sort=repins&folder_id=42&max_age_days=14');

    const calls = [];
    const rig = bootStudioVm({
      studio: 'newborn', factoryExpr: "newbornStudioApp('42', 'results')", pathname: '/campaigns/42/discover',
      ssrBootstrap: payload, preloadUrl: store.ssrPreloadUrl,
      preloadBody: { success: true, total: 11, candidates: [{ pin_id: '910000000001', title: 'Age14 Pin' }] },
      fetchImpl: async (u) => { calls.push(String(u)); return okJson({ success: true, runs: [], total: 0 }); }
    });
    assert.equal(rig.app.getActiveMaxPinAgeDays(), 14, 'Client must compute campaign age override 14 before mount');
    await rig.app.init();
    assert.deepEqual(calls, ['/api/newborn/runs?folder_id=42&limit=10&offset=0'], 'Client must consume max_age_days=14 preload with 0 duplicate candidate fetch');
    assert.equal(rig.app.candidates.length, 1);
    rig.app.destroy();
  });

  it('P1-4(b) & P2-9(a): hydrates /keywords?folder_id=N cleanly and aligns multi-word + / %20 preload URLs across studios', async () => {
    await resetCaches();
    const mockSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25, max_pin_age_days: 30 }];
      return [];
    });
    const selectors = [{ id: 42, name: 'Boho', keyword_count: 5 }, { id: 43, name: 'Modern', keyword_count: 3 }];

    // 1. /keywords?folder_id=42 -> 1:1 SSR preload + client hydration (0 double-fetch)
    const storeKw = { workspaceId: 1, csrfToken: 'tok' };
    let kwBoot;
    await requestContextStorage.run(storeKw, async () => {
      kwBoot = await resolveAndAttachSsrBootstrap({
        sql: mockSql, request: { url: '/keywords?folder_id=42', headers: { 'x-api-key': TEST_API_KEY }, authMode: 'session' },
        routeKind: 'keywords', listFolderSelectorsFn: async () => selectors, getFolderFn: async () => selectors[0]
      });
    });
    assert.equal(storeKw.ssrPreloadUrl, '/api/keywords?limit=10&offset=0&fields=slim&folder_id=42&sort=total_pins');

    const kwCalls = [];
    const kwRig = bootStudioVm({
      studio: 'keywords', factoryExpr: 'keywordStudio()', pathname: '/keywords', search: '?folder_id=42',
      ssrBootstrap: kwBoot, preloadUrl: storeKw.ssrPreloadUrl,
      preloadBody: { success: true, total: 5, keywords: [{ id: 1, keyword: 'boho rug', total_pins: 25 }] },
      fetchImpl: async (u) => { kwCalls.push(String(u)); return okJson({ success: true, keywords: [], folders: selectors }); }
    });
    kwRig.app.init();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(kwRig.app.dashboardFolderFilter, '42');
    assert.deepEqual(kwCalls, [], '/keywords?folder_id=42 must hit SSR preload with 0 duplicate /api/keywords fetch');
    kwRig.app.destroy();

    // 2. /keywords?folder_id=999 (inaccessible against complete list) stays ALL & skips invalid folder_id preload
    const storeBad = { workspaceId: 1, csrfToken: 'tok' };
    await requestContextStorage.run(storeBad, async () => {
      await resolveAndAttachSsrBootstrap({
        sql: mockSql, request: { url: '/keywords?folder_id=999', headers: { 'x-api-key': TEST_API_KEY }, authMode: 'session' },
        routeKind: 'keywords', listFolderSelectorsFn: async () => selectors, getFolderFn: async () => null
      });
    });
    assert.equal(storeBad.ssrPreloadUrl, '/api/keywords?limit=10&offset=0&fields=slim&sort=total_pins');
    const badRig = bootStudioVm({
      studio: 'keywords', factoryExpr: 'keywordStudio()', pathname: '/keywords', search: '?folder_id=999',
      ssrBootstrap: kwBoot, preloadUrl: storeBad.ssrPreloadUrl,
      preloadBody: { success: true, total: 2, keywords: [] },
      fetchImpl: async () => okJson({ success: true, keywords: [] })
    });
    badRig.app.init();
    assert.equal(badRig.app.dashboardFolderFilter, 'ALL');
    badRig.app.destroy();

    // 3. P2-9(a): Multi-word searches emit valid head preload scripts matching URLSearchParams (+) & buildQueryUrl (%20)
    const multiCases = [
      { routeKind: 'keywords', url: '/keywords?search=boho+rug', expected: '/api/keywords?limit=10&offset=0&fields=slim&q=boho+rug&sort=total_pins' },
      { routeKind: 'domains', url: '/domains?search=boho%20rug', expected: '/api/domains?page=1&limit=10&sort=visibility&pillar=all&search=boho+rug&logic_mode=and' },
      { routeKind: 'discover', url: '/discover/results?search=boho+rug', expected: '/api/newborn/candidates?limit=10&offset=0&sort=repins&max_age_days=30&search=boho+rug' },
      { routeKind: 'campaigns_hub', url: '/campaigns?search=boho+rug', expected: '/api/folders?sort=updated_at&sort_dir=desc&limit=50&page=1&q=boho%20rug' }
    ];
    for (const mc of multiCases) {
      const st = { workspaceId: 1, csrfToken: 'tok' };
      await requestContextStorage.run(st, async () => {
        await resolveAndAttachSsrBootstrap({
          sql: mockSql, request: { url: mc.url, headers: { 'x-api-key': TEST_API_KEY }, authMode: 'session' },
          routeKind: mc.routeKind, listFolderSelectorsFn: async () => selectors, getFolderFn: async () => null
        });
        assert.equal(st.ssrPreloadUrl, mc.expected, `${mc.url} preload mismatch`);
        const head = renderSharedDocumentHead({ title: 'Multi-Word' });
        assert.ok(head.includes('window.__PAE_PRELOAD__') && head.includes(serializeSafeJsonForInlineScript(mc.expected)), `${mc.url} head must emit preload script`);
      });
    }
    // Verify foldersApp builds %20 matching campaigns_hub preload 1:1
    const hubCalls = [];
    const hubRig = bootStudioVm({
      studio: 'folders', factoryExpr: "foldersApp('', 'crossover')", pathname: '/campaigns', search: '?search=boho+rug',
      preloadUrl: '/api/folders?sort=updated_at&sort_dir=desc&limit=50&page=1&q=boho%20rug',
      preloadBody: { success: true, folders: [{ id: 42, name: 'Boho Rug' }], total: 1, limit: 50, page: 1, total_pages: 1 },
      fetchImpl: async (u) => { hubCalls.push(String(u)); return okJson({ success: true, folders: [] }); }
    });
    await hubRig.app.init();
    assert.deepEqual(hubCalls, [], '/campaigns?search=boho+rug must hit %20-encoded SSR preload with 0 duplicate fetch');
  });
});

describe('200.4 — P2-1..P2-5, P2-7, P2-8 & P2-9(b) Cache, Export, Scoping & Fleet Fixes', () => {
  it('P2-1: prevents same-workspace cache key delimiter injection in Promoted Ads & Folders Hub', async () => {
    await resetCaches();
    let promoCalls = 0;
    const promoSql = createMockSql(() => {
      promoCalls += 1;
      return [{ total_filtered: promoCalls, total_unfiltered: promoCalls, effective_page: 1, has_row: false }];
    });
    const vf = { id: 10, workspace_id: 1, name: 'F10' };
    const pA = await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, q: 'foo:d:bar', domain: '', sort: 'evil:q:x', verifiedFolder: vf });
    const pB = await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, q: 'foo', domain: 'bar', sort: 'active', verifiedFolder: vf });
    assert.equal(promoCalls, 2, 'Delimiter-injected q="foo:d:bar" must NOT collide with q="foo", domain="bar"');
    assert.notEqual(pA.total, pB.total);
    // Invalid sort canonicalizes to 'active' -> hits same cache entry as sort='active'
    await listFolderPromotedPins(promoSql, 10, { workspaceId: 1, q: 'foo:d:bar', domain: '', sort: 'active', verifiedFolder: vf });
    assert.equal(promoCalls, 2, 'Invalid sort must canonicalize to active before keying');
    assert.ok(folderPromotedAdsCache.size >= 2);
    invalidateFolderCache(10, 1);
    assert.equal(folderPromotedAdsCache.size, 0, 'Canonical promoted ads keys must preserve ws:1:folder:10: prefix invalidation');

    let hubCalls = 0;
    const hubSql = createMockSql(() => {
      hubCalls += 1;
      return [{ id: 10, workspace_id: 1, name: `Hub ${hubCalls}`, _total_count: 1, _dirty_folder_ids: [], _ws_total_keywords: 1 }];
    });
    const hA = await listFolders(hubSql, { workspaceId: 1, projectId: 'p1:q=foo', q: 'bar', includeMeta: true });
    const hB = await listFolders(hubSql, { workspaceId: 1, projectId: 'p1', q: 'foo:bar', includeMeta: true });
    assert.equal(hubCalls, 2, 'Hub cache key must isolate delimiter-containing projectId & q');
    assert.notEqual(hA.folders[0].name, hB.folders[0].name);
    assert.ok(foldersListCache.size >= 2);
  });

  it('P2-2 & P2-3: preserves sibling Campaign 1 on folder-scoped domain refresh and closes async dirty-hook race window', async () => {
    await resetCaches();
    const kC1 = 'ws:1:folder:1:domains:leaderboard?folderId=1&page=1';
    const kC2 = 'ws:1:folder:2:domains:leaderboard?folderId=2&page=1';
    const kWs1 = 'ws:1:domains:leaderboard?page=1';
    const kWs2 = 'ws:2:folder:2:domains:leaderboard?folderId=2&page=1';
    domainIntelligenceCache.set(kC1, { c: 1 });
    domainIntelligenceCache.set(kC2, { c: 2 });
    domainIntelligenceCache.set(kWs1, { ws: 1 });
    domainIntelligenceCache.set(kWs2, { ws: 2 });

    await invalidateDomainsLeaderboardScope(1, 2);
    assert.equal(domainIntelligenceCache.get(kC2), undefined, 'Refreshed Campaign 2 must evict');
    assert.equal(domainIntelligenceCache.get(kWs1), undefined, 'WS1 unscoped domains must evict');
    assert.deepEqual(domainIntelligenceCache.get(kC1), { c: 1 }, 'Sibling Campaign 1 must NOT be collaterally evicted');
    assert.deepEqual(domainIntelligenceCache.get(kWs2), { ws: 2 }, 'WS2 Campaign 2 must survive');

    // P2-3: Concurrent stale getFolder() slips in BEFORE async markFolderSummaryDirty commits -> post-commit re-eviction clears it
    let releaseDirty;
    const dirtyGate = new Promise((r) => { releaseDirty = r; });
    const waitTasks = [];
    const raceSql = createMockSql(async (q) => {
      if (/INSERT INTO folder_summary_stats/i.test(q)) { await dirtyGate; return [{ folder_id: 10 }]; }
      return [];
    });
    folderDetailCache.set('ws:1:folder:20:sql:1', { id: 20, sibling: true });
    requestContextStorage.run({ sql: raceSql, ctx: { waitUntil: (p) => waitTasks.push(p) } }, () => {
      invalidateFolderCache(10, 1);
    });
    // Simulate concurrent reader repopulating folder 10 BEFORE dirty_version commits
    folderDetailCache.set('ws:1:folder:10:sql:1', { id: 10, stale: true });
    assert.deepEqual(folderDetailCache.get('ws:1:folder:10:sql:1'), { id: 10, stale: true });
    releaseDirty();
    await Promise.all(waitTasks);
    assert.equal(folderDetailCache.get('ws:1:folder:10:sql:1'), undefined, 'Post-commit dirty hook must re-evict racy Folder 10 cache entry');
    assert.deepEqual(folderDetailCache.get('ws:1:folder:20:sql:1'), { id: 20, sibling: true }, 'Sibling Folder 20 must remain cached');
  });

  it('P2-4, P2-5, P2-7, P2-8 & P2-9(b): streams >200 discovery=false CSV rows, scopes single-kw 5x3, heals 3d ceilings, aligns telemetry & canonicalizes creators cache keys', async () => {
    // P2-4: discovery=false CSV > 200 rows (250 linked creators, strictly 1 SQL query)
    let linkedCalls = 0;
    const linked250 = Array.from({ length: 250 }, (_, i) => ({
      id: 1000 + i, competitor_id: 1000 + i, username: `linked_cr_${String(i).padStart(3, '0')}`,
      monthly_reach: 10000 + i, delta_reach_24h: -10 - i, profile_views: 20000, delta_views_24h: 50,
      total_pins: 20, total_boards: 3, last_pin_at: null, website_url: null
    }));
    const csvSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, workspace_id: 2, name: 'Camp 5', metadata: {} }];
      if (/FROM folder_competitor_items fci/i.test(q)) { linkedCalls += 1; return linked250; }
      return [];
    });
    const app = makeTestApp({ sql: csvSql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/folders/5/creators?format=csv&discovery=false', headers: makeWsHeaders(2) });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.trim().split('\n').length, 251, 'discovery=false CSV must export header + all 250 rows across chunks');
      assert.equal(linkedCalls, 1, 'discovery=false CSV must fetch allLinked once and slice chunks in memory');
      assert.ok(res.body.includes('"-10"'), 'discovery=false CSV preserves negative numeric deltas');
    } finally {
      await app.close();
    }

    // P2-5: Single-keyword narrowing filters Branch 3 (direct newborn) & Branch 5 (campaign_tracked_pins)
    const spy = createMockSql(() => []);
    const kwNarrow = buildCampaignFiveSurfacePinsSql(spy, { foldersCteAlias: 'eligible_folders', keywordIds: [33] }).text;
    const campWide = buildCampaignFiveSurfacePinsSql(spy, { foldersCteAlias: 'eligible_folders', keywordIds: null }).text;
    assert.match(kwNarrow, /wnp\.source_keyword_id\s*=\s*ANY\(\$/i, 'Branch 3 must filter direct newborn pins by keywordIds');
    assert.match(kwNarrow, /kfi_ctp\.keyword_id\s*=\s*ANY\(\$[\s\S]*ksp_ctp\.keyword_id\s*=\s*ANY\(\$/i, 'Branch 5 must scope ctp pins to keywordIds');
    assert.equal(/kfi_ctp|ksp_ctp/i.test(campWide), false, 'Campaign-wide mode keeps unscoped 5x3 union');

    // P2-7 & P2-8: healCreatorCeilings 3d deltas + queryDispatchTelemetryCounts Stage 2 eligibility guard
    const fleetSql = createMockSql(() => []);
    await healCreatorCeilings(fleetSql, { includeSnapshots: true });
    assert.match(fleetSql.calls[0].sql, /WITH locked AS[\s\S]*delta_reach_3d\s*<>\s*0[\s\S]*delta_views_3d\s*<>\s*0[\s\S]*ORDER BY username ASC[\s\S]*FOR NO KEY UPDATE[\s\S]*delta_reach_3d\s*=\s*CASE[\s\S]*delta_views_3d\s*=\s*CASE/i);
    assert.match(fleetSql.calls[2].sql, /'delta_reach_3d',\s*cp\.delta_reach_3d[\s\S]*'delta_views_3d',\s*cp\.delta_views_3d/i);

    fleetSql.calls.length = 0;
    await queryDispatchTelemetryCounts(fleetSql, { workspaceId: 2 });
    assert.match(fleetSql.calls[0].sql, /fci_w\.tracking_mode\s*=\s*'full_sweep'/i, 'Telemetry must use stage2TrackedPinEligibilitySql');
    assert.match(fleetSql.calls[0].sql, /wctp\.enrollment_source\s*=\s*'manual_filter'/i);
    assert.match(fleetSql.calls[0].sql, /ww_w\.is_paused\s*=\s*FALSE/i);

    // P2-9(b): buildFolderCreatorsCacheKey pagination & allowlist canonicalization
    const kPage2 = buildFolderCreatorsCacheKey(spy, { workspaceId: 1, folderId: 10, page: 2, limit: 10 });
    const kOff10 = buildFolderCreatorsCacheKey(spy, { workspaceId: 1, folderId: 10, page: 1, limit: 10, offset: 10 });
    const kSkew = buildFolderCreatorsCacheKey(spy, { workspaceId: 1, folderId: 10, page: 99, limit: 10, offset: 10, sort: 'bad_sort', surface: 'bad_surf', role: 'bad_role', filter: 'bad_filt', vaultScope: 'bad' });
    const kOff5 = buildFolderCreatorsCacheKey(spy, { workspaceId: 1, folderId: 10, page: 1, limit: 10, offset: 5 });
    assert.equal(kPage2, kOff10, 'Equivalent page=2&limit=10 and offset=10&limit=10 must share identical cache key');
    assert.equal(kPage2, kSkew, 'Explicit offset + invalid enum values must canonicalize to identical key');
    assert.notEqual(kPage2, kOff5, 'Non-page-aligned offset=5 must remain distinct');
  });
});
