/**
 * tests/125-w2a-taxonomy-keywords-folders.test.mjs
 *
 * Wave 2 Track W2-A behavioral lockstep suite:
 * 1. Shared Taxonomy Studio ([P1-1] folder_id resolution & VPS UI sync, [P2-4] Unmapped capsule reload, S9).
 * 2. Keywords Studio ([P1-9] Popular Pins keyword_id + no placeholder overwrite, [P1-10] Intake +New campaign,
 *    [P1-S2] capsule_mode reset, [P1-S3] execution_mode honor, [P2-7] dismissNewbornPin header sync).
 * 3. Server-Backed Pagination ([P1-11] GET /api/keywords >50 rows + header badge total).
 * 4. Displaced Vault Server Filters/Sort/Pagination ([P1-12] GET /api/keywords/:id/displaced & UI).
 * 5. w1-redteam P2 Cache Hardening (serp-dossier-service invalid wid gate & mid-flight epochSnapshot).
 * 6. Campaigns/Folders Studio ([#14] init() waterfall collapse, [P1-S6] reset precedence & step="1",
 *    [P2-1] crossover header_counts sync, [P2-3] Promoted Ads 0-row filter empty state & Reset Filters).
 *
 * Zero node:fs reads, zero live DB/network calls.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml, getCampaignSettingsPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { listKeywords } from '../src/modules/keywords/serp-dossier-list.mjs';
import { serpDossierCache } from '../src/modules/keywords/serp-dossier-queries.mjs';
import { getKeywordDisplacedPins } from '../src/modules/keywords/displaced-and-tombstones.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { createMockSql, TEST_API_KEY } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const AUTH_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' };
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function createDeferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const cmdCode = getClientJsAsset('command-palette').code;
const bundles = {
  folders: getClientJsAsset('folders').code,
  keywords: getClientJsAsset('keywords').code
};
const makeRig = (key, factoryExpr, pathname, extra = {}) =>
  instantiateStudioWithShell({ shellCode: PAE_SHELL_TEXT, cmdCode, studioCode: bundles[key], factoryExpr, pathname, ...extra });

describe('125.1 — Shared Taxonomy Studio ([P1-1] VPS UI sync & [P2-4] Unmapped capsule reload)', () => {
  it('resolves taxStudioTargetFolderId on standalone /keywords/:slug, invalidates bootstrap & emits counts, syncs include_related, and reloads tabs on Unmapped capsule', async () => {
    const calls = [];
    const invalidated = [];
    const emitted = [];
    const rig = makeRig('keywords', 'keywordStudio()', '/keywords/boho-rug', {
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ url: u, method, body });
        if (u.startsWith('/api/keywords/intake')) return okJson({ success: true, folder: { id: 14, header_counts: { keyword_count: 19 } } });
        if (u.startsWith('/api/folders/14')) return okJson({ success: true, folder: { id: 14, taxonomy_scope_include_related: false } });
        if (u.startsWith('/api/workspaces/settings')) return okJson({ success: true, settings: { taxonomy_scope_include_related: false } });
        if (u.includes('/taxonomy/pins')) return okJson({ success: true, pins: [], total: 0 });
        if (u.includes('/taxonomy')) {
          const isBranch = u.includes('tree=Home+Decor') || u.includes('tree=Home%20Decor');
          return okJson({
            success: true, surface: 'all', include_related: true,
            category_capsules: [{ path: 'Home Decor', name: 'Home Decor', pin_count: 10 }, { path: '__unmapped_emerging__', name: 'Unmapped & Emerging', kind: 'unmapped', pin_count: 3 }],
            tabs: {
              pairs_triplets: { pairs: [], triplets: [], pairs_total: 0, triplets_total: 0 },
              top_interests: [{ slug: isBranch ? 'home-decor-only' : 'all-global-tag', label: isBranch ? 'Home Decor Only' : 'All Global Tag', pin_count: 5 }],
              hierarchy_tree: { roots: [] }
            }
          });
        }
        return okJson({ success: true, keywords: [], total: 0, folders: [{ id: 14, name: 'Living Room' }] });
      }
    });
    const kw = rig.appInstance;
    rig.win.PAE.invalidateBootstrap = (slice) => invalidated.push(slice || 'all');
    rig.win.PAE.emitCampaignCountsUpdated = (detail) => { emitted.push(detail); return true; };

    kw.activeFolderId = null;
    kw.selectedKeyword = { id: 55, keyword: 'boho rug' };
    kw.taxStudioTargetFolderId = '14';
    await kw.taxStudioTrackTerm('jute rug');
    const intakeTrack = calls.find((c) => c.url === '/api/keywords/intake' && c.method === 'POST');
    assert.deepEqual(intakeTrack?.body, { keywords: ['jute rug'], folder_id: 14 });
    assert.ok(invalidated.includes('folders'));
    assert.equal(emitted.at(-1)?.folder_id, 14);

    // [P1-1] taxStudioToggleIncludeRelated invalidates workspace_settings when standalone (no fid)
    invalidated.length = 0;
    await kw.taxStudioToggleIncludeRelated();
    assert.ok(invalidated.includes('workspace_settings'));

    // [P2-4] Clicking Unmapped & Emerging after a branch capsule clears filter AND reloads left tabs
    await kw.taxStudioLoad('all', { refresh: true });
    assert.equal(kw.taxStudioTopInterests[0]?.slug, 'all-global-tag');
    kw.taxStudioSelectCapsule({ path: 'Home Decor', name: 'Home Decor' });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual([kw.taxStudioBranchFilter, kw.taxStudioTopInterests[0]?.slug], ['Home Decor', 'home-decor-only']);
    kw.taxStudioSelectCapsule({ path: '__unmapped_emerging__', name: 'Unmapped & Emerging', kind: 'unmapped' });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual([kw.taxStudioBranchFilter, kw.taxStudioTopInterests[0]?.slug], ['', 'all-global-tag']);
  });

  it('syncs activeFolder + folderSettings and invalidates folders slice on campaign taxStudioToggleIncludeRelated', async () => {
    const invalidated = [];
    const rig = makeRig('folders', "foldersApp('14', 'taxonomy')", '/campaigns/14/taxonomy', {
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === '/api/folders/14' && init.method === 'PATCH') {
          return okJson({ success: true, folder: { id: 14, name: 'Living', taxonomy_scope_include_related: false } });
        }
        return okJson({ success: true, surface: 'all', include_related: false, tabs: {} });
      }
    });
    const fApp = rig.appInstance;
    rig.win.PAE.invalidateBootstrap = (slice) => invalidated.push(slice || 'all');
    fApp.activeFolder = { id: 14, name: 'Living', taxonomy_scope_include_related: true };
    fApp.syncFolderSettingsFromActive();
    assert.equal(fApp.folderSettings.taxonomy_scope_include_related_mode, 'on');

    await fApp.taxStudioToggleIncludeRelated();
    assert.equal(fApp.activeFolder.taxonomy_scope_include_related, false);
    assert.equal(fApp.folderSettings.taxonomy_scope_include_related_mode, 'off');
    assert.ok(invalidated.includes('folders'));
  });
});

describe('125.2 — Keywords Studio ([P1-9], [P1-10], [P1-S2], [P1-S3], [P2-7])', () => {
  it('passes keyword_id on trends GET, preserves /pin/:id popular_pins, invalidates folders on +New campaign, resets capsule_mode, honors execution_mode & emits counts on dismissNewbornPin', async () => {
    const calls = [];
    const emitted = [];
    let bootFolders = [{ id: 1, name: 'Existing' }];
    const rig = makeRig('keywords', 'keywordStudio()', '/keywords', {
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ url: u, method, body });
        if (u === '/api/folders' && method === 'POST') return okJson({ success: true, folder: { id: 88, name: 'Fresh Niche' } });
        if (u.startsWith('/api/folders?lite=true')) return okJson({ success: true, folders: [{ id: 1, name: 'Existing' }, { id: 88, name: 'Fresh Niche' }] });
        if (u.startsWith('/api/keywords/trends?')) {
          return okJson({
            success: true, term: 'ceramic mug',
            popular_pins: [{ image_url: 'https://i.pinimg.com/236x/a/b/c.jpg', title: 'Placeholder' }]
          });
        }
        if (u.startsWith('/api/keywords/sync')) return okJson({ success: true, dispatched_count: 1 }, 202);
        if (u.startsWith('/api/newborn/candidates/stage')) return okJson({ success: true });
        return okJson({ success: true, keywords: [], total: 0 });
      }
    });
    const kw = rig.appInstance;
    rig.win.PAE.getBootstrapSlice = (slice) => (slice === 'folders' ? bootFolders : null);
    rig.win.PAE.invalidateBootstrap = (slice) => { if (!slice || slice === 'folders') bootFolders = null; };
    rig.win.PAE.emitCampaignCountsUpdated = (detail) => { emitted.push(detail); return true; };

    // [P1-9] fetchTrends passes keyword_id and effectivePopularPins never overwrites real /pin/:id cards with placeholders
    kw.selectedKeyword = { id: 77, keyword: 'ceramic mug' };
    kw.selectedKeywordDetails = {
      popular_pins: [{
        resolved_pin_id: '900111222333', has_dossier: true,
        image_url: 'https://i.pinimg.com/736x/1/2/3.jpg', title: 'Real Ceramic Mug'
      }]
    };
    await kw.fetchTrends('ceramic mug', false);
    const trendsCall = calls.find((c) => c.url.startsWith('/api/keywords/trends?'));
    assert.ok(trendsCall?.url.includes('keyword_id=77'), `Expected keyword_id=77 in ${trendsCall?.url}`);
    const popCards = kw.effectivePopularPins;
    assert.equal(popCards[0]?.pin_id, '900111222333');
    assert.equal(popCards[0]?.pinterest_url, '/pin/900111222333');

    // [P1-10] saveNewCampaignFolder invalidates stale SSR bootstrap before fetchFolders
    kw.isIntakeModalOpen = true;
    kw.newFolder = { name: 'Fresh Niche', description: '', color: '#334155' };
    await kw.saveNewCampaignFolder();
    assert.equal(kw.folders.some((f) => Number(f.id) === 88), true);
    assert.equal(kw.intakeForm.folder_id, '88');

    // [P1-S2] openIntakeModal resets capsule_mode from workspace default_capsule_mode
    kw.appSettings = { ...kw.appSettings, default_capsule_mode: 'raw_capsule', execution_mode: 'direct' };
    kw.intakeForm.capsule_mode = 'smart_compound';
    kw.openIntakeModal('linen sofa');
    assert.equal(kw.intakeForm.capsule_mode, 'raw_capsule');

    // [P1-S3] bulkSyncKeywords honors workspace execution_mode instead of hardcoding 'fleet'
    kw.selectedKeywordIds = [77];
    await kw.bulkSyncKeywords();
    const syncCall = calls.find((c) => c.url === '/api/keywords/sync');
    assert.equal(syncCall?.body?.execution_mode, 'direct');

    // [P2-7] dismissNewbornPin emits pae:campaign-counts-updated
    kw.activeFolderId = 88;
    kw.newbornPins = [{ pin_id: '900999888777', title: 'Baby Pin' }];
    kw.newbornTotal = 1;
    await kw.dismissNewbornPin({ pin_id: '900999888777' });
    assert.equal(emitted.some((e) => Number(e.folder_id) === 88 && e.action === 'newborn_dismissed'), true);
  });
});

describe('125.3 — Server-Backed Pagination [P1-11] & Displaced Vault Server Filters [P1-12]', () => {
  it('GET /api/keywords returns { keywords, total, limit, offset, has_more } for >50 rows and client emits server-authoritative total', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    const page2Rows = Array.from({ length: 25 }, (_, i) => ({
      id: 51 + i, keyword: `kw-${51 + i}`, canonical_keyword: `kw-${51 + i}`,
      active_pins_count: 10, displaced_pins_count: 2, total_pins_count: 12,
      is_active: true, folders: [], _total_count: 75, _active_count: 60, _paused_count: 15
    }));
    const sql = createMockSql((q) => {
      if (/WITH paged_keywords AS/i.test(q)) return page2Rows;
      return [];
    });
    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/keywords?limit=50&offset=50&fields=slim&sort=total_pins', headers: AUTH_HDR });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.deepEqual([body.total, body.limit, body.offset, body.has_more, body.keywords.length, body.active_count, body.paused_count], [75, 50, 50, false, 25, 60, 15]);
      assert.equal('_total_count' in body.keywords[0], false);
    } finally {
      await app.close();
    }

    // Client-side pagination + header badge emits authoritative total (74, not page length 10)
    const emitted = [];
    const requestedUrls = [];
    let currentTotal = 75;
    const rig = makeRig('keywords', 'keywordStudio()', '/campaigns/9/keywords', {
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.startsWith('/api/keywords?') && (!init.method || init.method === 'GET')) {
          return okJson({
            success: true, total: currentTotal, active_count: currentTotal, paused_count: 0, limit: 10, offset: 0, has_more: true,
            keywords: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, keyword: `kw-${i + 1}`, is_active: true }))
          });
        }
        if (u === '/api/keywords' && init.method === 'DELETE') {
          currentTotal = 74;
          return okJson({ success: true, deleted_ids: [1] });
        }
        if (u.startsWith('/api/folders/9/items') && init.method === 'POST') {
          currentTotal = 75;
          return okJson({ success: true });
        }
        if (u.startsWith('/api/folders/by-keyword')) return okJson({ success: true, folders: [] });
        return okJson({ success: true, folders: [{ id: 9, name: 'Big Camp', keyword_count: currentTotal }] });
      }
    });
    const kw = rig.appInstance;
    rig.win.PAE.emitCampaignCountsUpdated = (detail) => { emitted.push(detail); return true; };
    kw.activeFolderId = 9;
    await kw.fetchKeywords(false);
    assert.deepEqual([kw.keywordsServerPaginated, kw.effectiveDashboardTotalCount, kw.dashboardTotalPages], [true, 75, 8]);
    kw.setDashboardPage(6);
    assert.ok(requestedUrls.some((u) => u.includes('offset=50') && u.includes('limit=10')));

    kw.selectedKeywordIds = [1];
    kw.confirmAction = async () => true;
    await kw.bulkDeleteKeywords();
    assert.equal(emitted.at(-1)?.header_counts?.keyword_count, 74, 'Must emit server-authoritative total 74, never page length 10');

    kw.selectedKeyword = { id: 99, keyword: 'new-kw' };
    kw.currentKeywordFolders = [];
    await kw.toggleCurrentKeywordFolder(9);
    assert.equal(emitted.at(-1)?.header_counts?.keyword_count, 75);
  });

  it('forwards q/format/sort/tag/domain/creator/limit/offset on GET /api/keywords/:id/displaced & client resets cleanly on 0 rows', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    const sql = createMockSql((q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1, resolved_total: 1, unresolved_total: 0 }];
      if (/'resolved'::text AS vault_kind/i.test(q)) {
        return [{ keyword_id: 12, pin_id: '900123456789', title: 'Oak Table Video', domain: 'woodcraft.com', is_video: true, save_count: 500, last_known_rank: 4, metadata: {} }];
      }
      return [];
    });
    const app = await createPooledTestApp({ sql });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/keywords/12/displaced?q=oak&format=VIDEO%20PIN&sort=saves&tag=rustic&domain=woodcraft.com&creator=woodmaker&limit=10&offset=0',
        headers: AUTH_HDR
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.deepEqual([body.total, body.limit, body.offset, body.pins.length], [1, 10, 0, 1]);
      const resolvedQuery = sql.calls.map((c) => c.sql).find((s) => /'resolved'::text AS vault_kind/i.test(s)) || '';
      assert.match(resolvedQuery, /ump\.is_video = TRUE/);
      assert.match(resolvedQuery, /ORDER BY ump\.save_count DESC NULLS LAST/);
    } finally {
      await app.close();
    }

    // Verify getKeywordDisplacedPins direct call with velocity sort
    const velSql = createMockSql((q) => {
      if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 0, resolved_total: 0, unresolved_total: 0 }];
      return [];
    });
    const velOut = await getKeywordDisplacedPins(velSql, 12, { sort: 'velocity', q: 'missing', limit: 10, offset: 0 });
    assert.deepEqual([velOut.total, velOut.pins.length], [0, 0]);

    // Client Displaced Vault queries server with toolbar filters and never traps on 0 rows
    const dispUrls = [];
    const rig = makeRig('keywords', 'keywordStudio()', '/keywords/oak-table', {
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('/api/keywords/displaced?')) {
          dispUrls.push(u);
          if (u.includes('q=nomatch')) return okJson({ success: true, pins: [], total: 0, all_total: 0, resolved_total: 0, unresolved_total: 0 });
          return okJson({ success: true, pins: [{ pin_id: '900123456789', title: 'Oak Table', is_displaced: true }], total: 1, all_total: 1, resolved_total: 1, unresolved_total: 0 });
        }
        return okJson({ success: true });
      }
    });
    const kw = rig.appInstance;
    kw.selectedKeyword = { id: 12, keyword: 'oak table' };
    kw.serpScope = 'displaced';
    kw.pinSearch = 'nomatch';
    kw.formatFilter = 'VIDEO PIN';
    kw.pinSort = 'saves';
    kw.activeDomainFilter = 'woodcraft.com';
    kw.pinPage = 3;
    await kw.fetchDisplacedPins(12, { page: 3 });
    assert.ok(dispUrls[0].includes('q=nomatch') && dispUrls[0].includes('format=VIDEO+PIN') && dispUrls[0].includes('sort=saves') && dispUrls[0].includes('domain=woodcraft.com'));
    assert.deepEqual([kw.filteredPins.length, kw.effectivePinTotalCount, kw.pinPage, kw.hasActiveSerpMatrixFilters()], [0, 0, 1, true]);

    kw.resetSerpMatrixFilters();
    assert.deepEqual([kw.pinSearch, kw.formatFilter, kw.activeDomainFilter], ['', 'ALL', '']);
    assert.ok(getKeywordsPageHtml().includes('resetSerpMatrixFilters()'));
  });
});

describe('125.4 — w1-redteam P2 Cache Hardening (serp-dossier-service)', () => {
  it('blocks invalid/0 workspaceId from hitting WS1 warm cache and drops stale writes on mid-flight epoch bump', async () => {
    serpDossierCache.clear();
    let readCount = 0;
    const midFlight = createDeferred();
    const sql = createMockSql(async (q) => {
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) {
        readCount += 1;
        if (readCount === 2) await midFlight.promise;
        return [{ id: 42, keyword: `v${readCount} ceramic`, last_crawled_at: null, metadata: {} }];
      }
      return [];
    });

    // 1. Warm WS1 cache
    const first = await getKeywordSERPComparison(sql, 42, null, { workspaceId: 1 });
    assert.equal(first.keyword.keyword, 'v1 ceramic');
    assert.equal(readCount, 1);

    // 2. Invalid/0 workspaceId must NOT hit WS1 warm cache — must fail closed (400)
    for (const badWid of [0, -1, 'abc']) {
      await assert.rejects(
        () => getKeywordSERPComparison(sql, 42, null, { workspaceId: badWid }),
        (err) => err?.status === 400
      );
    }

    // 3. Mid-flight invalidation rejects stale cache.set via epochSnapshot
    invalidateWorkspaceCaches(1, { keywordId: 42, scopes: ['keywords'] });
    const inflightPromise = getKeywordSERPComparison(sql, 42, null, { workspaceId: 1 });
    await new Promise((r) => setTimeout(r, 10));
    invalidateWorkspaceCaches(1, { keywordId: 42, scopes: ['keywords'] });
    midFlight.resolve();
    const staleResp = await inflightPromise;
    assert.equal(staleResp.keyword.keyword, 'v2 ceramic');

    const freshAfter = await getKeywordSERPComparison(sql, 42, null, { workspaceId: 1 });
    assert.equal(freshAfter.keyword.keyword, 'v3 ceramic', 'Mid-flight stale write must be rejected by epochSnapshot');
  });
});

describe('125.5 — Campaigns/Folders Studio ([#14] TTI waterfall, [P1-S6] Reset & Slider, [P2-1], [P2-3])', () => {
  it('kicks off promoted-ads and taxonomy loads in parallel with GET /api/folders/:id during init()', async () => {
    for (const [room, expectedPath] of [['promoted', '/api/folders/42/promoted-ads'], ['taxonomy', '/api/folders/42/taxonomy']]) {
      const folderGate = createDeferred();
      const started = [];
      const rig = makeRig('folders', `foldersApp('42', '${room}')`, `/campaigns/42/${room === 'promoted' ? 'promoted-ads' : 'taxonomy'}`, {
        fetchImpl: async (url) => {
          const u = String(url);
          started.push(u);
          if (u === '/api/folders/42') return folderGate.promise;
          return okJson({ success: true, promoted_pins: [], total: 0, surface: 'all', tabs: {} });
        }
      });
      rig.appInstance.$watch = () => {};
      const initPromise = rig.appInstance.init();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(started.some((u) => u === '/api/folders/42'), `${room}: expected folder metadata request`);
      assert.ok(started.some((u) => u.startsWith(expectedPath)), `${room}: expected ${expectedPath} to fire BEFORE /api/folders/42 resolves`);
      folderGate.resolve(okJson({ success: true, folder: { id: 42, name: 'Parallel Camp' } }));
      await initPromise;
    }
  });

  it('fixes [P1-S6] settings Reset precedence + step="1" slider, [P2-1] crossover header_counts sync, and [P2-3] Promoted Ads 0-row filter empty state', async () => {
    const settingsHtml = getCampaignSettingsPageHtml('42');
    assert.ok(settingsHtml.includes('id="room5-serp-top-n" type="range" min="5" max="50" step="1"'));
    const promotedHtml = getCampaignFoldersPageHtml('42', 'promoted');
    assert.ok(promotedHtml.includes('hasActivePromotedFilters()'));

    const rig = makeRig('folders', "foldersApp('42', 'settings')", '/campaigns/42/settings', {
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/crossover?')) {
          return okJson({
            success: true,
            folder: { id: 42, name: 'Camp 42' },
            summary: { total_unique_pins: 188, total_keywords: 14, pin_graph_seeds_count: 6 },
            all_pins: [], pagination: { page: 1, page_size: 10, total: 188, total_filtered: 188, total_pages: 19 }
          });
        }
        if (u.includes('/promoted-ads?')) {
          return okJson({
            success: true, promoted_pins: [], total: 0, unfiltered_total: 12, active_count: 4,
            pagination: { page: 1, page_size: 10, total_items: 0, total_pages: 1 }
          });
        }
        return okJson({ success: true });
      }
    });
    const fApp = rig.appInstance;

    // [P1-S6] Reset reads workspaceSettingsDefaults BEFORE stale activeFolder.effective_*
    fApp.workspaceSettingsDefaults = { ...fApp.workspaceSettingsDefaults, default_serp_top_n: 20, default_taxonomy_refresh_days: 14 };
    fApp.activeFolder = { id: 42, name: 'Camp 42', serp_top_n: 45, effective_serp_top_n: 45, taxonomy_refresh_days: 30, effective_taxonomy_refresh_days: 30, header_counts: { unique_pins_count: 10, keyword_count: 2 } };
    fApp.syncFolderSettingsFromActive();
    assert.deepEqual([fApp.getEffectiveSerpTopN(), fApp.getEffectiveTaxonomyRefreshDays()], [45, 30]);
    fApp.resetSerpTopNToWorkspace();
    fApp.resetTaxonomyRefreshToWorkspace();
    assert.deepEqual([fApp.getEffectiveSerpTopN(), fApp.getEffectiveTaxonomyRefreshDays()], [20, 14]);

    // [P2-1] fetchCrossoverPage updates activeFolder.header_counts
    await fApp.fetchCrossoverPage({ refresh: true });
    assert.deepEqual(
      [fApp.activeFolder.header_counts.unique_pins_count, fApp.activeFolder.header_counts.keyword_count, fApp.activeFolder.header_counts.pin_graph_seeds_count],
      [188, 14, 6]
    );

    // [P2-3] Server-paginated Promoted Ads 0-row filtered response keeps hasActivePromotedFilters() true & preserves total
    fApp.promotedAdsFilter.q = 'nonexistent-brand';
    await fApp.loadPromotedAds(true);
    assert.deepEqual([fApp.promotedAds.length, fApp.hasActivePromotedFilters(), fApp.promotedAdsTotal], [0, true, 12]);
  });

  it('applies statusFilter and folder-name LIKE branch in listKeywords empty-page fallback COUNT(*) when offset > 0', async () => {
    const queries = [];
    const sql = createMockSql((q) => {
      queries.push(q);
      if (/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+fk\.eff_is_active/i.test(q)) return [{ total: 3, active_count: 5, paused_count: 3 }];
      return [];
    });
    const res = await listKeywords(sql, { search: 'decor', status: 'PAUSED', limit: 10, offset: 20, workspaceId: 1, includeMeta: true });
    assert.equal(queries.length, 2);
    assert.match(queries[1], /fk\.eff_is_active = FALSE/i, 'Empty-page fallback COUNT must apply statusFilter');
    assert.match(queries[1], /LOWER\(kf_s\.name\) LIKE/i, 'Empty-page fallback COUNT must include folder-name LIKE search');
    assert.deepEqual([res.total, res.active_count, res.paused_count, res.has_more], [3, 5, 3, false]);
  });
});
