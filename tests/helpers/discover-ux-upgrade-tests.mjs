/**
 * tests/helpers/discover-ux-upgrade-tests.mjs
 *
 * Behavioral Fastify `app.inject()` + Alpine VM Proxy coverage for Discovery Studio (`/discover`):
 * - Rising Trends Feed: max `limit=100`, `include_terms` / `exclude_terms`, auto-refresh on `cache_insufficient`,
 *   client-side filtering, Pills/Table toggle, and Escape popover dismissal.
 * - 4-Source Cluster Builder: `332`-keyword pagination (`25 / 50 / 100`), page reset on filter change,
 *   `Select Page` header toggle, `clusterForm.include_terms` POST wiring, and live Include/Exclude chips.
 * - Sticky Bottom Dock: visible `Clear Basket`, `10`-chip truncation (`+277 more` on `287` items), and
 *   manual `Auto-Run` sending `force: true`.
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './ui-shell-alpine-audit.mjs';

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function buildSyntheticClusterKeywords(count = 332) {
  return Array.from({ length: count }, (_, i) => {
    const idx = i + 1;
    const isChicken = idx % 2 === 0;
    const isVegan = idx % 6 === 0;
    const label = isVegan
      ? `vegan chicken soup recipe ${idx}`
      : (isChicken ? `creamy chicken soup ${idx}` : `autumn squash stew ${idx}`);
    return {
      keyword: label,
      sources: idx % 3 === 0 ? ['trends_growing'] : ['typeahead'],
      has_taxonomy: idx % 4 === 0,
      volume: (count - i) * 100,
      cluster_score: count - i,
      weekly_change: idx % 5 === 0 ? 45 : 10,
      monthly_change: 25,
      yearly_change: 60
    };
  });
}

export async function runDiscoverUxUpgradeTests() {
  // 1. Live Fastify `app.inject()` coverage for `/discover` + `GET/POST /api/newborn/launchpad` (limit=100 + include/exclude)
  const upstreamUrls = [];
  const fakePinterestFetch = async (url) => {
    const u = String(url);
    upstreamUrls.push(u);
    if (u.includes('latest_available_date')) {
      return makeJsonRes({ latest_available_date: '2026-12-01' });
    }
    if (u.includes('top_trends_filtered')) {
      const values = Array.from({ length: 100 }, (_, i) => ({
        term: `chicken soup idea ${i + 1}`,
        wow_change: { value: 0.42 },
        mom_change: { value: 0.85 },
        yoy_change: { value: 1.2 }
      }));
      return makeJsonRes({ values });
    }
    return makeJsonRes({ resource_response: { data: [] } });
  };

  const sql = createMockSql(() => []);
  const app = makeTestApp({ sql, env: { NEWBORN_FETCH_IMPL: fakePinterestFetch } });
  const authHeaders = { 'x-api-key': TEST_API_KEY };

  try {
    const ssrRes = await app.inject({ method: 'GET', url: '/discover', headers: authHeaders });
    assert.equal(ssrRes.statusCode, 200, 'GET /discover must return 200');
    assertPhase4BV5HtmlHygiene([
      ['discover-ssr', ssrRes.body],
      ['discover-campaign-cluster', getNewbornPageHtml('42', 'cluster')]
    ]);
    assert.ok(ssrRes.body.includes('Include keyword'), 'SSR HTML must include Include keyword control');
    assert.ok(ssrRes.body.includes('Exclude keyword'), 'SSR HTML must include Exclude keyword control');
    assert.ok(ssrRes.body.includes('Clear Basket'), 'SSR HTML must include visible Clear Basket button');
    assert.ok(ssrRes.body.includes('50 / page'), 'SSR HTML must include cluster pagination selector');

    const clearIdx = ssrRes.body.indexOf('Clear Basket');
    const basketStripIdx = ssrRes.body.indexOf('getVisibleBasketKeywords()');
    assert.ok(clearIdx > 0 && basketStripIdx > clearIdx, 'Clear Basket must be pinned in dock actions before the basket pills strip');

    const getRes = await app.inject({
      method: 'GET',
      url: '/api/newborn/launchpad?country=US&trend_type=growing&l1_interest=all&limit=100&include_terms=soup&exclude_terms=vegan',
      headers: authHeaders
    });
    assert.equal(getRes.statusCode, 200);
    const getBody = getRes.json();
    assert.equal(getBody.limit, 100, 'GET /api/newborn/launchpad must honor limit=100');
    assert.equal(getBody.cache_insufficient, true, 'Empty cache bucket must report cache_insufficient=true');
    assert.equal(getBody.cached_total, 0);
    assert.equal(getBody.filters.include_terms, 'soup');
    assert.equal(getBody.filters.exclude_terms, 'vegan');

    const postRes = await app.inject({
      method: 'POST',
      url: '/api/newborn/launchpad',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      payload: {
        country: 'US',
        trend_type: 'growing',
        l1_interest: 'all',
        limit: 100,
        include_terms: 'soup',
        exclude_terms: 'vegan'
      }
    });
    assert.equal(postRes.statusCode, 200);
    const postBody = postRes.json();
    assert.equal(postBody.limit, 100);
    assert.equal(postBody.trends.length, 100, 'POST /api/newborn/launchpad must return up to 100 trends');
    assert.equal(postBody.cache_insufficient, false);
    const trendsUpstream = upstreamUrls.find((u) => u.includes('top_trends_filtered'));
    assert.ok(trendsUpstream, 'POST launchpad must query Pinterest top_trends_filtered');
    assert.ok(trendsUpstream.includes('numTermsToReturn=100'), 'Must request max 100 trends from Pinterest');
    assert.ok(trendsUpstream.includes('keywordsToInclude=soup'), 'Must forward keywordsToInclude=soup');
    assert.ok(trendsUpstream.includes('keywordsToExclude=vegan'), 'Must forward keywordsToExclude=vegan');
  } finally {
    await app.close();
  }

  // 2. Alpine VM Behavioral Tests (`newbornStudioApp`)
  const cmdCode = getClientJsAsset('command-palette').code;
  const requests = [];
  const sampleLiveTrends = [
    { term: 'chicken noodle soup', weekly_growth_pct: 80, monthly_growth_pct: 120, yearly_growth_pct: 200 },
    { term: 'vegan lentil soup', weekly_growth_pct: 40, monthly_growth_pct: 60, yearly_growth_pct: 90 },
    { term: 'beef winter stew', weekly_growth_pct: 35, monthly_growth_pct: 50, yearly_growth_pct: 70 }
  ];

  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode,
    studioCode: getClientJsAsset('newborn').code,
    factoryExpr: "newbornStudioApp('', 'trends')",
    pathname: '/discover',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url: u, method, body });

      if (u.startsWith('/api/newborn/launchpad') && method === 'GET') {
        return makeJsonRes({
          success: true,
          limit: 100,
          cached_total: 0,
          cache_insufficient: true,
          trends: []
        });
      }
      if (u === '/api/newborn/launchpad' && method === 'POST') {
        const inc = String(body?.include_terms || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const exc = String(body?.exclude_terms || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const matching = sampleLiveTrends.filter((t) => {
          if (inc.length > 0 && !inc.some((k) => t.term.includes(k))) return false;
          if (exc.length > 0 && exc.some((k) => t.term.includes(k))) return false;
          return true;
        });
        return makeJsonRes({ success: true, limit: 100, cached_total: matching.length, cache_insufficient: false, trends: matching });
      }
      if (u === '/api/newborn/cluster/build' && method === 'POST') {
        return makeJsonRes({
          success: true,
          cluster: {
            id: 99,
            seed_keyword: body?.seed_keyword || 'soup',
            keyword_count: 332,
            keywords: buildSyntheticClusterKeywords(332)
          }
        });
      }
      if (u === '/api/newborn/auto-run' && method === 'POST') {
        return makeJsonRes({ success: true, run_id: 707, run: { id: 707, status: 'completed' } }, 202);
      }
      if (u.startsWith('/api/newborn/runs/707')) {
        return makeJsonRes({ success: true, run: { id: 707, status: 'completed' } });
      }
      return makeJsonRes({ success: true, clusters: [], runs: [], candidates: [] });
    }
  });

  const vmApp = rig.appInstance;
  assertAlpineTemplateBindings({
    html: getNewbornPageHtml('', 'trends'),
    appInstance: vmApp,
    win: rig.win,
    doc: rig.doc,
    storage: rig.storage,
    extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
    label: 'discover-ux-upgrade-trends'
  });
  assertAlpineTemplateBindings({
    html: getNewbornPageHtml('42', 'cluster'),
    appInstance: vmApp,
    win: rig.win,
    doc: rig.doc,
    storage: rig.storage,
    extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
    label: 'discover-ux-upgrade-cluster'
  });

  // 2A. Rising Trends Feed: limit=100, Include/Exclude terms, auto-refresh on cache_insufficient, client-side filtering
  vmApp.trendsIncludeDraft = 'soup, stew';
  await vmApp.addTrendsIncludeTerms();
  assert.deepEqual(Array.from(vmApp.trendsFeedIncludeTerms), ['soup', 'stew']);

  const launchpadGet = requests.find((r) => r.url.startsWith('/api/newborn/launchpad?') && r.method === 'GET');
  assert.ok(launchpadGet, 'addTrendsIncludeTerms must issue GET /api/newborn/launchpad');
  assert.ok(launchpadGet.url.includes('limit=100'), 'GET launchpad must request limit=100');
  assert.ok(launchpadGet.url.includes('include_terms=soup%2Cstew'), 'GET launchpad must pass include_terms');

  const launchpadPost = requests.find((r) => r.url === '/api/newborn/launchpad' && r.method === 'POST');
  assert.ok(launchpadPost, 'cache_insufficient=true must auto-trigger POST /api/newborn/launchpad');
  assert.equal(launchpadPost.body.limit, 100);
  assert.equal(launchpadPost.body.include_terms, 'soup,stew');
  assert.equal(launchpadPost.body.exclude_terms, '');
  assert.equal(vmApp.trendsFeedItems.length, 3);

  vmApp.trendsExcludeDraft = 'vegan';
  await vmApp.addTrendsExcludeTerms();
  assert.deepEqual(Array.from(vmApp.trendsFeedExcludeTerms), ['vegan']);
  assert.deepEqual(
    Array.from(vmApp.getFilteredTrendsFeedItems(), (t) => t.term),
    ['chicken noodle soup', 'beef winter stew'],
    'Include/Exclude filters must filter feed results live'
  );
  const excludePost = requests.filter((r) => r.url === '/api/newborn/launchpad' && r.method === 'POST').pop();
  assert.equal(excludePost.body.exclude_terms, 'vegan');

  vmApp.trendsFilterPopover = 'include';
  vmApp.handleEscapeKey();
  assert.equal(vmApp.trendsFilterPopover, '', 'Escape must close open trends filter popover');

  await vmApp.resetTrendsFeedFilters();
  assert.deepEqual(Array.from(vmApp.trendsFeedIncludeTerms), []);
  assert.deepEqual(Array.from(vmApp.trendsFeedExcludeTerms), []);

  // 2B. Cluster Builder: 332 keywords paginated 50/page, page navigation, filter reset, Select Page, Include/Exclude chips
  vmApp.clusterForm.seed_keyword = 'soup';
  vmApp.clusterForm.include_terms = 'chicken';
  vmApp.clusterForm.exclude_terms = 'keto';
  await vmApp.buildClusterNow();

  const clusterBuildReq = requests.find((r) => r.url === '/api/newborn/cluster/build' && r.method === 'POST');
  assert.ok(clusterBuildReq);
  assert.equal(clusterBuildReq.body.include_terms, 'chicken');
  assert.equal(clusterBuildReq.body.exclude_terms, 'keto');

  assert.equal(vmApp.clusterPage, 1);
  assert.equal(vmApp.clusterPageSize, 50);
  assert.equal(vmApp.getClusterTotalPages(), 7);
  assert.equal(vmApp.getPaginatedClusterKeywords().length, 50);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 1–50 of 332');

  vmApp.nextClusterPage();
  assert.equal(vmApp.clusterPage, 2);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 51–100 of 332');

  vmApp.setClusterPage(7);
  assert.equal(vmApp.getPaginatedClusterKeywords().length, 32);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 301–332 of 332');

  vmApp.setClusterPage(2);
  vmApp.clusterIncludeDraft = 'chicken';
  vmApp.addClusterIncludeTerms();
  assert.equal(vmApp.clusterPage, 1, 'Adding include chip must reset clusterPage to 1');
  assert.equal(vmApp.getFilteredClusterKeywords().length, 166);

  vmApp.clusterExcludeDraft = 'vegan';
  vmApp.addClusterExcludeTerms();
  assert.equal(vmApp.clusterPage, 1, 'Adding exclude chip must reset clusterPage to 1');
  assert.equal(vmApp.getFilteredClusterKeywords().length, 111);
  assert.equal(vmApp.getFilteredClusterKeywords().some((k) => k.keyword.includes('vegan')), false);

  vmApp.resetClusterFilters();
  assert.equal(vmApp.getFilteredClusterKeywords().length, 332);
  assert.equal(vmApp.clusterPage, 1);

  vmApp.setClusterPageSize(25);
  assert.equal(vmApp.clusterPageSize, 25);
  assert.equal(vmApp.getPaginatedClusterKeywords().length, 25);
  assert.equal(vmApp.getClusterPageRangeText(), 'Showing 1–25 of 332');
  vmApp.setClusterPageSize(50);

  // Header Select Page checkbox toggles only the active 50-row page
  vmApp.clearBasket();
  vmApp.toggleSelectCurrentClusterPage();
  assert.equal(vmApp.selectedClusterKeywords.length, 50);
  assert.equal(vmApp.clusterBasket.length, 50);
  assert.equal(vmApp.areAllCurrentPageClusterKeywordsSelected(), true);
  vmApp.nextClusterPage();
  assert.equal(vmApp.areAllCurrentPageClusterKeywordsSelected(), false);
  vmApp.prevClusterPage();
  vmApp.toggleSelectCurrentClusterPage();
  assert.equal(vmApp.selectedClusterKeywords.length, 0);
  assert.equal(vmApp.clusterBasket.length, 0);

  // 2C. Sticky Bottom Dock: 287-keyword basket truncates to 10 chips (+277 more) + 1-click Clear Basket + Auto-Run force:true
  const bulk287 = Array.from({ length: 287 }, (_, i) => `soup keyword ${i + 1}`);
  vmApp.addKeywordsToBasket(bulk287);
  assert.equal(vmApp.clusterBasket.length, 287);
  assert.equal(vmApp.basketExpanded, false);
  assert.equal(vmApp.getVisibleBasketKeywords().length, 10, 'Dock must render at most 10 chips by default');
  assert.equal(vmApp.clusterBasket.length - 10, 277);
  vmApp.basketExpanded = true;
  assert.equal(vmApp.getVisibleBasketKeywords().length, 287);

  await vmApp.runAutoCycleNow();
  vmApp.stopPollingRun();
  const autoRunReq = requests.find((r) => r.url === '/api/newborn/auto-run' && r.method === 'POST');
  assert.ok(autoRunReq, 'runAutoCycleNow must POST /api/newborn/auto-run');
  assert.equal(autoRunReq.body.force, true, 'Manual Auto-Run must pass force: true');

  vmApp.clearBasket();
  assert.equal(vmApp.clusterBasket.length, 0);
  assert.equal(vmApp.selectedClusterKeywords.length, 0);
  assert.equal(vmApp.basketExpanded, false);
}
