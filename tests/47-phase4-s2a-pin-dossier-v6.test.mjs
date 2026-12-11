/**
 * tests/47-phase4-s2a-pin-dossier-v6.test.mjs
 *
 * PAE V6 Phase 4 Session 2A — Pin Dossier Clean-Slate Overhaul Verification Suite (`< 445 LOC`):
 * - Header uniformity, corner Download HD + Technical Specs popover, 50/50 sync row, deduplication
 * - Exact UTC Published timestamp, emerald/rose chips, Zero-404 canonical & discovery-only domain links
 * - Dominant Category Tree via zero-extra-query `trends_cache` lateral join (exact 6 DB stmts & 13 top keys)
 * - Sync strict mode validation (`quick|repins|deep`, 400 invalid), honest 429 + `retry_after`, zero redundant re-fetches
 * - Related Pins 250-node load / 500 cap, Extracted Pins vs Recall Pool, Sort/Filter/Pagination & Zero-IDOR `+ Track`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { slugifyInterestTerm } from '../src/domain/interest-slug.mjs';
import { buildDominantCategoryTrees } from '../src/modules/pins/dossier-taxonomy.mjs';
import { trackRelatedPinCandidate } from '../src/modules/pins/related-pin-tracker.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import {
  globalPinterestCircuitBreaker, globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker, globalPinterestAimdController
} from '../src/core/pinterest/index.mjs';
import { globalPidgetsCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { resetPinterestCircuitBreaker } from '../src/http/security-and-response.mjs';
import { renderAppSidebar } from '../src/ui/app-sidebar.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch, makeTestApp } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const LOCKED_TOP_KEYS = [
  'campaigns', 'creative', 'creator_summary', 'domain_summary', 'dual_serp',
  'focused_keyword_id', 'newborn_context', 'pin_id', 'related_pins', 'seo', 'success', 'trajectory', 'watchlist'
];

function resetAllBreakers() {
  resetPinterestCircuitBreaker();
  globalPinterestCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  globalTrendsCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
  globalPinterestAimdController.reset();
}

function makePinRig(pinId = '900000001234', fetchImpl = null) {
  return instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('pin-details').code,
    factoryExpr: `window.pinDetailApp('${pinId}')`,
    pathname: `/pin/${pinId}`,
    ...(fetchImpl ? { fetchImpl } : {})
  });
}

describe('47. Phase 4 S2A — Header Uniformity, Corner Controls, Deduplication, UTC Timestamp & Semantic Chips', () => {
  it('enforces sidebar h-9 w-9 + optional refresh omission, zero duplicate header Sync/refresh, corner controls, 50/50 row, dedup locks & Alpine bindings', () => {
    const defaultSidebar = renderAppSidebar({ activeNav: 'keywords' });
    assert.ok(defaultSidebar.includes('h-9 w-9') && defaultSidebar.includes('rotate-cw'));
    assert.equal(renderAppSidebar({ activeNav: 'keywords', refreshHandler: '' }).includes('rotate-cw'), false);

    const pinHtml = getPinDetailPageHtml('900000001234');
    const headerHtml = pinHtml.match(/<header\b[\s\S]*?<\/header>/i)?.[0] || '';
    assert.ok(headerHtml.length > 0, 'Pin Dossier must render top <header>');
    assert.equal(headerHtml.includes('triggerLiveDeepSync'), false, 'Top header must omit duplicate Sync Pin button');
    assert.equal(headerHtml.includes('rotate-cw'), false, 'Pin Dossier header must omit duplicate refresh button');
    assert.ok(headerHtml.includes('h-9') && headerHtml.includes('rounded-xl'), 'Header controls must share h-9 rounded-xl tokens');

    assert.ok(pinHtml.includes('aria-label="Download HD image"'));
    assert.ok(pinHtml.includes('id="pin-tech-specs-popover"') && pinHtml.includes(':aria-expanded="techSpecsOpen'));
    assert.ok(pinHtml.includes('grid grid-cols-2 gap-2') && pinHtml.includes('triggerRefreshRepins()') && pinHtml.includes('triggerLiveDeepSync()'));

    assert.equal((pinHtml.match(/data-testid="creator-db-metrics"/g) || []).length, 1);
    assert.equal((pinHtml.match(/data-testid="pin-campaign-provenance"/g) || []).length, 1);
    assert.equal((pinHtml.match(/launchRelatedFleet\(\)/g) || []).length, 1);
    assert.equal(pinHtml.includes('Origin Pinner'), false);
    assert.equal(pinHtml.includes('Sync Repins'), false);

    assert.ok(pinHtml.includes('bg-emerald-50 text-emerald-700') && pinHtml.includes('chip-rose'));
    assert.ok(pinHtml.includes('data-testid="dominant-category-tree"'));
    assert.ok(pinHtml.includes('Extracted Pins') && pinHtml.includes('Fresh Pins') && !pinHtml.includes('Pre-Ranking Recall Pool') && !pinHtml.includes('Commercial Gap'));

    const rig = makePinRig('900000001234');
    assertAlpineTemplateBindings({
      html: pinHtml, appInstance: rig.appInstance, win: rig.win, doc: rig.doc,
      storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'pin-details-ui (phase4-s2a)'
    });
  });

  it('verifies Technical Specs popover lifecycle, exact UTC Published timestamp, Zero-404 canonical/domain links, and single-reload sync actions', async () => {
    const syncReqs = [];
    let returnInlineDossier = true;
    let syncStatus = 200;
    const rig = makePinRig('900000001234', async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      syncReqs.push({ url: u, method, body });
      if (u.endsWith('/sync') && method === 'POST') {
        if (syncStatus === 429) {
          return new Response(JSON.stringify({ success: false, error: 'PINTEREST_RATE_LIMITED', retry_after: 45 }), { status: 429, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          success: true, synced: true, mode: body?.mode || 'deep',
          ...(returnInlineDossier ? {
            dossier: {
              success: true, pin_id: '900000001234', watchlist: { is_watchlisted: true, item_id: 9 },
              creative: { title: 'Synced Loaf', save_count: 500, repin_count: 99, created_at_pinterest: '2026-11-25T14:05:33.000Z' },
              seo: { dominant_category_trees: [] }, creator_summary: { is_watchlisted: false },
              domain_summary: { is_linkless: false, clean_domain: 'bakingpro.com', has_domain_dossier: true, is_watchlisted: true },
              dual_serp: { ranking_keywords: [] }, trajectory: { daily_rows: [] }, related_pins: { nodes: [], reverse_edges: [] }, campaigns: []
            }
          } : {})
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        success: true, pin_id: '900000001234', watchlist: { is_watchlisted: false, item_id: null },
        creative: { title: 'Reloaded Loaf', save_count: 510, repin_count: 101 },
        seo: {}, creator_summary: {}, domain_summary: { is_linkless: true, has_domain_dossier: false },
        dual_serp: { ranking_keywords: [] }, trajectory: { daily_rows: [] }, related_pins: { nodes: [], reverse_edges: [] }, campaigns: []
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const app = rig.appInstance;
    assert.equal(app.techSpecsOpen, false);
    app.openTechSpecsPopover();
    assert.equal(app.techSpecsOpen, true);
    app.closeTechSpecsPopoverIfNotPinned();
    assert.equal(app.techSpecsOpen, false);
    app.toggleTechSpecsPopover();
    assert.equal(app.techSpecsOpen, true);
    app.closeTechSpecsPopoverIfNotPinned();
    assert.equal(app.techSpecsOpen, true);
    app.closeTechSpecsPopover();
    assert.equal(app.techSpecsOpen, false);

    assert.equal(app.formatPublishedUtc('2026-11-25T14:05:33.000Z'), '2026-11-25 14:05 UTC');
    assert.equal(app.formatPublishedUtc('2026-01-03T00:09:00-05:00'), '2026-01-03 05:09 UTC');
    assert.equal(app.formatPublishedUtc(null), '—');

    app.dossier = {
      creative: { canonical_pin_id: '777777777777', is_canonical_root: false, canonical_has_dossier: false, destination_url: 'https://newblog.example/post' },
      domain_summary: { is_linkless: false, clean_domain: 'newblog.example', has_domain_dossier: false }
    };
    assert.equal(app.getCanonicalPinHref(), 'https://www.pinterest.com/pin/777777777777/');
    assert.equal(app.getDomainProfileUrl(), 'https://newblog.example/post');
    assert.equal(app.getDomainHrefFor('newblog.example'), 'https://newblog.example/post');
    assert.equal(app.getDomainHrefFor('other.example'), 'https://other.example');

    app.dossier.creative.canonical_has_dossier = true;
    app.dossier.domain_summary.has_domain_dossier = true;
    assert.equal(app.getCanonicalPinHref(), '/pin/777777777777');
    assert.equal(app.getDomainProfileUrl(), '/domains/newblog.example');
    assert.equal(app.getDomainHrefFor('newblog.example'), '/domains/newblog.example');

    await app.triggerLiveDeepSync();
    assert.equal(syncReqs.length, 1, 'Inline dossier response must fire 0 redundant GET re-fetches');
    assert.equal(syncReqs[0].body.mode, 'deep');
    assert.equal(app.dossier.creative.save_count, 500);

    syncReqs.length = 0;
    returnInlineDossier = false;
    await app.triggerRefreshRepins();
    assert.equal(syncReqs[0].body.mode, 'repins');
    assert.equal(syncReqs.filter((r) => r.method === 'GET' && r.url.startsWith('/api/pins/900000001234')).length, 1);

    syncReqs.length = 0;
    syncStatus = 429;
    await app.triggerLiveDeepSync();
    assert.equal(syncReqs.length, 1);

    // P1-5: un-watchlisting a 0-pin domain on Pin Dossier immediately clears has_domain_dossier
    app.dossier = { domain_summary: { is_linkless: false, clean_domain: 'zero-pin.example', is_watchlisted: true, has_domain_dossier: true, total_pins: 0 } };
    app.isDomainWatchlisted = true;
    await app.toggleDomainWatchlist('zero-pin.example');
    assert.equal(app.isDomainWatchlisted, false);
    assert.equal(app.dossier.domain_summary.has_domain_dossier, false);
  });
});

describe('47. Phase 4 S2A — Dominant Category Tree (Zero Extra Queries), Sync Mode Validation & 429 Propagation', () => {
  it('slugifies accented/apostrophe terms, ranks Dominant Category Trees, preserves exact 6 DB statements & 13 LOCKED_TOP_KEYS, and excludes competitor_board_pins from has_domain_dossier', async () => {
    assert.equal(slugifyInterestTerm("Crème Brûlée's Recipe!"), 'creme-brulees-recipe');
    assert.equal(slugifyInterestTerm('Women’s Fall Outfits — 2026'), 'womens-fall-outfits-2026');
    assert.equal(slugifyInterestTerm('Men´s Éclair'), 'mens-eclair');

    const grouped = buildDominantCategoryTrees({
      visualAnnotations: ['Sourdough Bread', 'Artisan Loaf', 'Kitchen Decor'],
      taxonomyCacheRows: [
        { filter_key: 'sourdough-bread', payload: { seo_breadcrumbs: ['Food and Drink', 'Recipes', 'Bread'], internal_search_count: 180000 } },
        { filter_key: 'artisan-loaf', payload: { seo_breadcrumbs: ['Food and Drink', 'Recipes', 'Bread'], internal_search_count: 90000 } },
        { filter_key: 'kitchen-decor', payload: { seo_breadcrumbs: ['Home Decor', 'Kitchen'], internal_search_count: 450000 } }
      ]
    });
    assert.equal(grouped[0].root, 'Food and Drink');
    assert.equal(grouped[0].hit_count, 2);
    assert.equal(grouped[0].max_search_volume, 180000);
    assert.deepEqual(grouped[0].matched_annotations, ['Sourdough Bread', 'Artisan Loaf']);

    const fallback = buildDominantCategoryTrees({ taxonomyCacheRows: [], fallbackBreadcrumbs: ['DIY', 'Woodworking'] });
    assert.equal(fallback[0].path_text, 'DIY > Woodworking');

    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/WITH pin_row AS/i.test(q)) {
        return [{
          pin_id: '900000001234', title: 'Sourdough', clean_domain: 'bakingpro.com', destination_url: 'https://bakingpro.com/sourdough',
          is_linkless: false, is_repin: true, canonical_pin_id: '888888888888', canonical_has_dossier: false,
          has_domain_dossier: false, domain_is_watchlisted: false, dir_total_pins: 0,
          visual_annotations: ['Sourdough Bread', 'Artisan Loaf'],
          taxonomy_cache_rows: [
            { filter_key: 'sourdough-bread', payload: { seo_breadcrumbs: ['Food and Drink', 'Recipes', 'Bread'], internal_search_count: 250000 } },
            { filter_key: 'artisan-loaf', payload: { seo_breadcrumbs: ['Food and Drink', 'Recipes', 'Bread'], internal_search_count: 110000 } }
          ],
          save_count: 300, repin_count: 40, is_hydrated: true, metadata: {}
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/pins/900000001234', headers: WS_HEADERS(2) });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.deepEqual(Object.keys(body).sort(), LOCKED_TOP_KEYS);
      assert.equal(body.creative.canonical_has_dossier, false);
      assert.equal(body.domain_summary.has_domain_dossier, false);
      assert.equal(body.seo.dominant_category_trees[0].path_text, 'Food and Drink > Recipes > Bread');
      assert.equal(body.seo.dominant_category_trees[0].hit_count, 2);

      const nonWsCalls = sql.calls.filter((c) => !/FROM workspaces w/i.test(c.sql));
      assert.equal(nonWsCalls.length, 6, `Expected EXACT 6 DB queries, got ${nonWsCalls.length}`);

      const masterCall = nonWsCalls.find((c) => /WITH pin_row AS/i.test(c.sql));
      assert.ok(masterCall.sql.includes("tc.cache_kind = 'interest_taxonomy'") && masterCall.sql.includes('NFKD'));
      const domainDossierSql = masterCall.sql.slice(masterCall.sql.indexOf('AS domain_is_watchlisted'), masterCall.sql.indexOf('AS has_domain_dossier'));
      assert.equal(/competitor_board_pins/i.test(domainDossierSql), false, 'has_domain_dossier must exclude competitor_board_pins');

      const relCall = nonWsCalls.find((c) => /WITH ws_seeds AS/i.test(c.sql));
      assert.ok(relCall && relCall.values.includes(250), 'dossier-reader must load up to 250 related pin nodes');
    } finally { await app.close(); }
  });

  it('strictly validates POST /api/pins/:pin_id/sync mode (400 invalid) and propagates upstream 429 & retry_after across deep, quick, and repins', async () => {
    resetAllBreakers();
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      for (const badMode of ['bogus', 'pidgets', 123, ['deep']]) {
        const r = await app.inject({
          method: 'POST', url: '/api/pins/900000001234/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ mode: badMode })
        });
        assert.equal(r.statusCode, 400);
        assert.equal(r.json().error, 'BAD_REQUEST');
      }

      for (const [mode, expectedRetry] of [['deep', 42], ['quick', 30], ['repins', 25]]) {
        resetAllBreakers();
        await withMockedGlobalFetch(
          async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': String(expectedRetry) } }),
          async () => {
            const res429 = await app.inject({
              method: 'POST', url: '/api/pins/900000001234/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ mode })
            });
            assert.equal(res429.statusCode, 429, `Mode "${mode}" must propagate 429`);
            assert.equal(res429.json().error, 'PINTEREST_RATE_LIMITED');
            assert.ok(res429.json().retry_after >= 1, `Mode "${mode}" must emit retry_after`);
            assert.ok(Number(res429.headers['retry-after']) >= 1);
          }
        );
      }
    } finally {
      resetAllBreakers();
      await app.close();
    }
  });
});

describe('47. Phase 4 S2A — Related Pins Controls (Sort/Filter/Pagination), Zero-404 & Zero-IDOR 1-Click + Track', () => {
  it('supports Related Pins 500 max cap, sort/link/engine/search filters, 25-per-page pagination, and in-place + Track state flip', async () => {
    const capSql = createMockSql(() => []);
    await loadPinRelatedPinsContext(capSql, '900000001234', { workspaceId: 2, limit: 999 });
    const limitCall = capSql.calls.find((c) => /WITH ws_seeds AS/i.test(c.sql));
    assert.ok(limitCall && limitCall.values.includes(500));
    assert.ok(/\(ump\.pin_id IS NOT NULL AND \([\s\S]+?\)\) AS has_dossier/i.test(limitCall.sql), 'outgoing has_dossier must be strictly workspace-scoped');
    assert.ok(limitCall.sql.includes('(ww_cand.id IS NOT NULL) AS is_watchlisted'));
    assert.ok(/\(ump_s\.pin_id IS NOT NULL AND \([\s\S]+?\)\) AS has_dossier/i.test(limitCall.sql), 'reverse_nodes has_dossier must be strictly workspace-scoped');

    const trackCalls = [];
    const rig = makePinRig('900000001234', async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      trackCalls.push({ url: String(url), method: opts.method, body });
      return new Response(JSON.stringify({
        success: true, seed_pin_id: '900000001234', pin_id: body?.candidate_pin_id,
        has_dossier: true, is_watchlisted: true, dossier_url: `/pin/${body?.candidate_pin_id}`
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const app = rig.appInstance;

    const nodes = Array.from({ length: 30 }, (_, i) => ({
      pin_id: String(910000000000 + i),
      title: i % 2 === 0 ? `Direct Recipe ${i}` : `Linkless Inspiration ${i}`,
      domain: i % 2 === 0 ? 'recipes.example' : '',
      destination_url: i % 2 === 0 ? `https://recipes.example/${i}` : '',
      is_linkless: i % 2 !== 0,
      save_count: (i + 1) * 10,
      repin_count: (30 - i) * 5,
      age_days: i === 0 ? 2 : (i + 10),
      daily_save_velocity: i === 5 ? 95 : i,
      provenance_engine: i % 4 === 0 ? 'RECGPT_NEXT_ACTION' : (i % 4 === 1 ? 'NAVBOOST_CO_VISITOR' : (i % 4 === 2 ? 'P2P_TWO_TOWER' : 'RANDOM_WALK')),
      has_dossier: i === 0,
      is_watchlisted: false
    }));
    app.dossier = { related_pins: { total_related_pins: 30, nodes, reverse_edges: [] } };

    assert.equal(app.getRelatedTotalPages(), 2);
    assert.equal(app.getPaginatedRelatedNodes().length, 25);
    assert.equal(app.getRelatedPageSummary(), 'Showing 1–25 of 30 extracted pins');
    app.nextRelatedPage();
    assert.equal(app.getPaginatedRelatedNodes().length, 5);
    app.prevRelatedPage();
    assert.equal(app.relatedPage, 1);

    app.relatedSortBy = 'saves';
    assert.equal(app.getFilteredRelatedNodes()[0].pin_id, String(910000000029));
    app.relatedSortBy = 'repins';
    assert.equal(app.getFilteredRelatedNodes()[0].pin_id, String(910000000000));
    app.relatedSortBy = 'age';
    assert.equal(app.getFilteredRelatedNodes()[0].pin_id, String(910000000000));
    app.relatedSortBy = 'velocity';
    assert.equal(app.getFilteredRelatedNodes()[0].pin_id, String(910000000005));

    app.relatedLinkFilter = 'direct';
    assert.equal(app.getFilteredRelatedNodes().every((n) => !n.is_linkless), true);
    app.relatedLinkFilter = 'linkless';
    assert.equal(app.getFilteredRelatedNodes().every((n) => n.is_linkless), true);
    app.resetRelatedFilters();
    app.applyRelatedAgePreset('lte30');
    assert.ok(app.getFilteredRelatedNodes().length > 0 && app.getFilteredRelatedNodes().every((n) => n.age_days <= 30));
    app.applyRelatedAgePreset('gt30');
    assert.ok(app.getFilteredRelatedNodes().length > 0 && app.getFilteredRelatedNodes().every((n) => n.age_days > 30));
    app.resetRelatedFilters();
    app.relatedMinSaves = '100';
    app.relatedMinRepins = '80';
    assert.ok(app.getFilteredRelatedNodes().length > 0 && app.getFilteredRelatedNodes().every((n) => n.save_count >= 100 && n.repin_count >= 80));
    app.resetRelatedFilters();
    app.relatedSearchQuery = 'Direct Recipe 4';
    assert.equal(app.getFilteredRelatedNodes().length, 1);

    const targetNode = nodes[1];
    assert.equal(targetNode.has_dossier, false);
    app.relatedTargetFolderId = 'none';
    await app.trackRelatedPin(targetNode);
    assert.deepEqual([trackCalls[0].url, trackCalls[0].body.watchlist_only, targetNode.has_dossier, targetNode.is_watchlisted], ['/api/pins/900000001234/related-pins/track', true, true, true]);

    // P2-1: auto-hydrate remaining related pins when total_related_pins > initial 250 nodes (and 0 extra fetches when complete)
    const relPageUrls = [];
    const relRig = makePinRig('900000001234', async (url) => {
      relPageUrls.push(String(url));
      return new Response(JSON.stringify({ success: true, nodes: [{ pin_id: '910000000000' }, { pin_id: '910000000250' }, { pin_id: '910000000251' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const relApp = relRig.appInstance;
    relApp._applyDossierData({ related_pins: { total_related_pins: 2, nodes: [{ pin_id: '910000000000' }, { pin_id: '910000000001' }] } });
    assert.equal(relPageUrls.length, 0, 'Complete related_pins payload must trigger 0 extra requests');
    const first250 = Array.from({ length: 250 }, (_, idx) => ({ pin_id: String(910000000000 + idx) }));
    relApp._applyDossierData({ related_pins: { total_related_pins: 252, nodes: first250 } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(relPageUrls.length, 1);
    assert.ok(relPageUrls[0].includes('/api/pins/900000001234/related-pins?limit=500&offset=250'));
    assert.equal(relApp.dossier.related_pins.nodes.length, 252, 'Must deduplicate overlapping pin_id and append rows 251..252');
  });

  it('enforces Zero-IDOR ownership, 400 validation, safe hydration fallback, and atomic UMP+metrics+watchlist persistence on POST /api/pins/:pin_id/related-pins/track', async () => {
    resetAllBreakers();
    let seedOwned = true;
    let edgeExists = true;
    const sql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return seedOwned ? [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }] : [{ owned: false, anchor_ts: null }];
      if (/FROM candidate_graph_nodes cgn/i.test(q)) {
        return edgeExists ? [{
          seed_pin_id: '900000001234', candidate_pin_id: '900000009999', title: 'Rye Boule',
          image_url: 'https://i.pinimg.com/736x/rye.jpg', dominant_color: '#8c6239', saves: 320, repins: 48,
          domain: 'bakingpro.com', destination_url: 'https://bakingpro.com/rye', is_product: false, is_video: false,
          creator_username: 'artisan_baker', pin_created_at: '2026-11-20T00:00:00.000Z', ocr_text: 'EASY RYE'
        }] : [];
      }
      if (/INSERT INTO universal_master_pins/i.test(q)) return [{ pin_id: '900000009999', is_insert: true }];
      if (/INSERT INTO workspace_watchlist/i.test(q)) return [{ id: 501 }];
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      assert.equal((await app.inject({ method: 'POST', url: '/api/pins/not-a-pin/related-pins/track', headers: WS_HEADERS(2), payload: JSON.stringify({ candidate_pin_id: '900000009999', watchlist_only: true }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/pins/900000001234/related-pins/track', headers: WS_HEADERS(2), payload: JSON.stringify({ candidate_pin_id: 'bad', watchlist_only: true }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/pins/900000001234/related-pins/track', headers: WS_HEADERS(2), payload: JSON.stringify({ candidate_pin_id: '900000009999' }) })).statusCode, 400);

      seedOwned = false;
      const foreignSeedRes = await app.inject({ method: 'POST', url: '/api/pins/900000001234/related-pins/track', headers: WS_HEADERS(2), payload: JSON.stringify({ candidate_pin_id: '900000009999', watchlist_only: true }) });
      assert.equal(foreignSeedRes.statusCode, 404);
      assert.equal(foreignSeedRes.json().error, 'NOT_FOUND');

      seedOwned = true;
      edgeExists = false;
      const missingEdgeRes = await app.inject({ method: 'POST', url: '/api/pins/900000001234/related-pins/track', headers: WS_HEADERS(2), payload: JSON.stringify({ candidate_pin_id: '900000009999', watchlist_only: true }) });
      assert.equal(missingEdgeRes.statusCode, 404);
      assert.equal(missingEdgeRes.json().error, 'NOT_FOUND');

      edgeExists = true;
      sql.calls.length = 0;
      await withMockedGlobalFetch(async () => new Response('upstream unavailable', { status: 503 }), async () => {
        const okRes = await app.inject({ method: 'POST', url: '/api/pins/900000001234/related-pins/track', headers: WS_HEADERS(2), payload: JSON.stringify({ candidate_pin_id: '900000009999', watchlist_only: true }) });
        assert.equal(okRes.statusCode, 200, okRes.body);
        assert.deepEqual(okRes.json(), {
          success: true, seed_pin_id: '900000001234', destination: 'watchlist',
          tracked_pin_ids: ['900000009999'], newly_tracked_count: 1, already_tracked_count: 0,
          folder_id: null, folder_name: null, enrolled_campaigns: [],
          pin_id: '900000009999', has_dossier: true, is_watchlisted: true, hydrated: false, dossier_url: '/pin/900000009999'
        });
      });
      assert.ok(sql.calls.some((c) => /INSERT INTO universal_master_pins/i.test(c.sql) && /pins_daily_metrics/i.test(c.sql)));
      assert.ok(sql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)));

      const liveTrack = await trackRelatedPinCandidate({
        sql, seedPinId: '900000001234', candidatePinId: '900000009999', workspaceId: 2, watchlistOnly: true,
        hydratePinFn: async () => ({ ok: true, pin: { pin_id: '900000009999', title: 'Live Hydrated Rye', save_count: 410, repin_count: 62 } })
      });
      assert.equal(liveTrack.hydrated && liveTrack.has_dossier && liveTrack.is_watchlisted, true);
    } finally {
      resetAllBreakers();
      await app.close();
    }
  });
});
