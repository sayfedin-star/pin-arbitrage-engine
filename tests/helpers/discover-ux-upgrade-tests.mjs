/**
 * tests/helpers/discover-ux-upgrade-tests.mjs
 *
 * Behavioral Fastify `app.inject()` + Alpine VM Proxy coverage for Discovery Studio (`/discover`):
 * - Top `Surfaces:` bar + `Pin Targets` depth edits + SSR markers & `< 225 KiB` budget
 * - Compact `Idea Page` strip (`ideaPageCompact: true`, `Pivots & Related`, `Show top 10`)
 * - Rising Trends Feed: `limit=100`, `counts` + `vol_index` preservation, default `Table` view,
 *   `10 / page` numbered pagination (`Showing 1–10 of 100` across 10 pages), clickable column sorting,
 *   lazy sparkline hydration, `Enrich Page Vol`, and `Include`/`Exclude` chips
 * - Delegates Tab 2 Cluster Builder & Auto-Hiding Basket Dock assertions to `discover-cluster-dock-tests.mjs`
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import {
  assertAlpineTemplateBindings,
  assertPhase4BV5HtmlHygiene,
  instantiateStudioWithShell
} from './ui-shell-alpine-audit.mjs';
import { runDiscoverClusterAndDockTests } from './discover-cluster-dock-tests.mjs';

function makeJsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function buildSyntheticLiveTrends(count = 100) {
  return Array.from({ length: count }, (_, i) => {
    const idx = i + 1;
    const prefix = idx % 3 === 0 ? 'vegan soup' : (idx % 2 === 0 ? 'chicken soup' : 'autumn stew');
    return {
      term: `${prefix} idea ${String(idx).padStart(3, '0')}`,
      weekly_growth_pct: (count - i) * 2,
      monthly_growth_pct: idx * 3,
      yearly_growth_pct: (idx % 17) * 15,
      vol_index: Math.max(5, Math.min(100, idx)),
      exact_volume: idx <= 3 ? idx * 10000 : null,
      counts: idx <= 5 ? [20, 35, 50, 65, 80] : null,
      has_prediction: idx === 1
    };
  });
}

export async function runDiscoverUxUpgradeTests() {
  // 1. Live Fastify `app.inject()` coverage for `/discover`, `/campaigns/42/discover`, and `/api/newborn/launchpad`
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
        yoy_change: { value: 1.2 },
        normalizedCount: 78,
        counts: [15, 28, 44, 62, 78]
      }));
      return makeJsonRes({ values });
    }
    return makeJsonRes({ resource_response: { data: [] } });
  };

  const sql = createMockSql(() => []);
  const app = await createPooledTestApp({ sql, env: { NEWBORN_FETCH_IMPL: fakePinterestFetch } });
  const authHeaders = { 'x-api-key': TEST_API_KEY };

  try {
    const ssrRes = await app.inject({ method: 'GET', url: '/discover', headers: authHeaders });
    assert.equal(ssrRes.statusCode, 200, 'GET /discover must return 200');
    const scopedHtml = getNewbornPageHtml('42', 'cluster');
    assertPhase4BV5HtmlHygiene([
      ['discover-ssr', ssrRes.body],
      ['discover-campaign-cluster', scopedHtml]
    ]);

    const discoverBytes = Buffer.byteLength(ssrRes.body, 'utf8');
    assert.ok(discoverBytes < 225 * 1024, `GET /discover HTML must be < 225 KiB (got ${discoverBytes} B)`);
    assert.ok(ssrRes.body.includes('Workspace Defaults'), 'SSR HTML must preserve Workspace Defaults marker');
    assert.ok(scopedHtml.includes('Open in Discovery Studio'), 'Campaign discover HTML must preserve Open in Discovery Studio marker');
    assert.equal(ssrRes.body.includes('settingsDrawerOpen'), false, 'Dead symbol settingsDrawerOpen must remain absent');
    assert.equal(ssrRes.body.includes('startRunPolling'), false, 'Dead symbol startRunPolling must remain absent');
    assert.equal(ssrRes.body.includes('max_queries_per_run'), false, 'Dead max_queries_per_run control must be absent from /discover HTML');
    assert.equal(ssrRes.body.includes('max_pin_hydrations_per_run'), false, 'Dead max_pin_hydrations_per_run control must be absent from /discover HTML');
    assert.equal(ssrRes.body.includes('max_boards_to_expand'), false, 'Legacy max_boards_to_expand must be absent from /discover HTML');
    assert.ok(ssrRes.body.includes('huntPaths.boards.max_boards_per_keyword'), 'Pin Targets popover must bind SSOT huntPaths.boards.max_boards_per_keyword');

    assert.ok(ssrRes.body.includes('Surfaces:'), 'Top Omnibar must render Surfaces: bar');
    assert.ok(ssrRes.body.includes('Pin Targets'), 'Top Omnibar must render Pin Targets popover');
    assert.ok(ssrRes.body.includes('Applies to this hunt only'), 'Pin Targets popover must communicate per-run scope');
    assert.equal(ssrRes.body.includes('savePinTargetsToWorkspaceSettings'), false, 'Dead Save Defaults PATCH button must be retired from Pin Targets popover');
    assert.ok(ssrRes.body.includes('Active Surfaces:'), 'Tab bar must render Active Surfaces counter');
    assert.ok(ssrRes.body.includes('Include keyword'), 'SSR HTML must include Include keyword control');
    assert.ok(ssrRes.body.includes('Exclude keyword'), 'SSR HTML must include Exclude keyword control');
    assert.ok(ssrRes.body.includes('Enrich Page Vol'), 'SSR HTML must include Enrich Page Vol button');
    assert.ok(ssrRes.body.includes('10 / page'), 'SSR HTML must include 10 / page pagination selector');
    assert.ok(ssrRes.body.includes('52w Trend'), 'SSR HTML must include 52w Trend sparkline column');
    assert.ok(ssrRes.body.includes('Search Volume'), 'SSR HTML must include Search Volume column');
    assert.ok(ssrRes.body.includes('formatKeywordSearchVolume(getTrendRowExactVolume(tr))'), 'Trends feed must format exact volume with formatKeywordSearchVolume');
    assert.ok(ssrRes.body.includes('formatPinCreationMethod(dossierData?.creative)'), 'Dossier slide-over must use canonical formatPinCreationMethod');
    assert.equal(ssrRes.body.includes('Auto-Cycle (Watchlist + Hunt)'), false, 'Retired Auto-Cycle Modes tab must be absent');
    assert.equal(ssrRes.body.includes('Background Workflow Dispatch'), false, 'Retired Background Workflow Dispatch must be absent');
    assert.equal(ssrRes.body.includes('id="discover-launch-dock"'), false, 'Duplicate bottom floating dock must be retired');
    assert.ok(ssrRes.body.includes('id="discover-cluster-basket-bar"'), 'Unified sticky top Basket & Intake bar must appear above Cluster Builder table');
    assert.ok(ssrRes.body.indexOf('id="discover-cluster-basket-bar"') < ssrRes.body.indexOf('getPaginatedClusterKeywords()'), 'Top Basket bar must sit directly above Cluster Builder results table');

    const feedIdx = ssrRes.body.indexOf('Rising Trends Feed');
    const curveIdx = ssrRes.body.indexOf('52-Week Trend Curve Inspector');
    assert.ok(feedIdx > 0 && curveIdx > feedIdx, 'Rising Trends Feed must appear ABOVE 52-Week Trend Curve Inspector');

    const clearIdx = ssrRes.body.indexOf('Clear Basket');
    const basketStripIdx = ssrRes.body.indexOf('getVisibleBasketKeywords()');
    assert.ok(clearIdx > 0 && basketStripIdx > clearIdx, 'Clear Basket must be pinned in top basket bar actions before the basket pills tray');

    const getRes = await app.inject({
      method: 'GET',
      url: '/api/newborn/launchpad?country=US&trend_type=growing&l1_interest=all&limit=100&include_terms=soup&exclude_terms=vegan',
      headers: authHeaders
    });
    assert.equal(getRes.statusCode, 200);
    const getBody = getRes.json();
    assert.equal(getBody.limit, 100, 'GET /api/newborn/launchpad must honor limit=100');
    assert.equal(getBody.cache_insufficient, true, 'Empty cache bucket must report cache_insufficient=true');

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
    assert.deepEqual(postBody.trends[0].counts, [15, 28, 44, 62, 78], 'Backend must preserve historical counts series');
    assert.equal(postBody.trends[0].vol_index, 78, 'Backend must normalize vol_index 0-100');
    const trendsUpstream = upstreamUrls.find((u) => u.includes('top_trends_filtered'));
    assert.ok(trendsUpstream && trendsUpstream.includes('numTermsToReturn=100'));
    assert.ok(trendsUpstream.includes('keywordsToInclude=soup'));
    assert.ok(trendsUpstream.includes('keywordsToExclude=vegan'));
  } finally {
    await app.close();
  }

  // 2. Alpine VM Behavioral Tests: Top Surfaces, Pin Targets, Idea Page Strip, Rising Trends Feed
  const cmdCode = getClientJsAsset('command-palette').code;
  const requests = [];
  const sample100 = buildSyntheticLiveTrends(100);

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
        return makeJsonRes({ success: true, limit: 100, cached_total: 0, cache_insufficient: true, trends: [] });
      }
      if (u === '/api/newborn/launchpad' && method === 'POST') {
        const inc = String(body?.include_terms || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const exc = String(body?.exclude_terms || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const matching = sample100.filter((t) => {
          if (inc.length > 0 && !inc.some((k) => t.term.includes(k))) return false;
          if (exc.length > 0 && exc.some((k) => t.term.includes(k))) return false;
          return true;
        });
        return makeJsonRes({ success: true, limit: 100, cached_total: matching.length, cache_insufficient: false, trends: matching });
      }
      if (u.startsWith('/api/keywords/trends?')) {
        const qp = new URLSearchParams(u.split('?')[1] || '');
        const term = qp.get('term') || 'soup';
        return makeJsonRes({
          success: true,
          term,
          counts_52_weeks: [10, 22, 34, 55, 79, 92],
          current_index: 92,
          exact_volume: 64500
        });
      }
      if (u.startsWith('/api/newborn/idea-intelligence?')) {
        const qp = new URLSearchParams(u.split('?')[1] || '');
        const q = qp.get('q') || 'soup';
        return makeJsonRes({
          success: true,
          found: true,
          term: q,
          idea_url: `https://www.pinterest.com/ideas/${q.replace(/\s+/g, '-')}/999001/`,
          internal_search_count: 88200,
          ideas_pivots: [{ id: '1', full_name: 'easy soup' }],
          related_interests: Array.from({ length: 14 }, (_, i) => ({ name: `related soup ${i + 1}` }))
        });
      }
      return makeJsonRes({ success: true, clusters: [], runs: [], candidates: [] });
    }
  });

  const vmApp = rig.appInstance;

  // 2A. Top Surfaces pill toggles + Pin Targets overrides + Compact Idea Page strip
  assert.equal(vmApp.getActiveSurfacesCount(), 3, 'V6 default enabled surfaces must be 3 / 4 (Search, Idea Page, Boards ON; Home OFF)');
  assert.equal('related' in vmApp.huntPaths, false, 'Retired related discovery surface must be absent from huntPaths');
  assert.equal(vmApp.huntPaths.home_feed.enabled, false, 'Home Feed surface must default OFF');
  vmApp.huntPaths.home_feed.enabled = true;
  assert.equal(vmApp.getActiveSurfacesCount(), 4);
  assert.equal(vmApp.huntPaths.boards.max_boards_per_keyword, 5, 'SSOT default max_boards_per_keyword must be 5');
  assert.equal('max_boards' in vmApp.huntPaths.boards, false, 'Legacy max_boards alias must be absent from huntPaths.boards');
  assert.equal('max_boards_to_expand' in vmApp.huntPaths.boards, false, 'Legacy max_boards_to_expand alias must be absent from huntPaths.boards');
  vmApp.huntPaths.search.target_pins = 750;
  vmApp.huntPaths.boards.max_boards_per_keyword = 15;
  const overrides = vmApp.buildSurfaceOverrides();
  assert.equal(overrides.paths.search.target_pins, 750);
  assert.equal(overrides.paths.boards.max_boards_per_keyword, 15);
  assert.equal('max_boards' in overrides.paths.boards, false);
  assert.equal(overrides.paths.home_feed.enabled, true);

  vmApp.pinTargetsPopoverOpen = true;
  vmApp.handleEscapeKey();
  assert.equal(vmApp.pinTargetsPopoverOpen, false, 'Escape must close Pin Targets popover');

  assert.equal(vmApp.ideaPageCompact, true, 'Idea Page strip must default to compact 1-line mode');
  await vmApp.lookupIdeaPage('soup');
  assert.equal(vmApp.getIdeaPageTotalPivotsCount(), 15);
  assert.equal(vmApp.getVisibleIdeaRelatedInterests().length, 10, 'Related Interests must show top 10 by default');
  vmApp.ideaPageShowAllRelated = true;
  assert.equal(vmApp.getVisibleIdeaRelatedInterests().length, 14);

  // 2B. Rising Trends Feed: strictly on-demand Fetch Feed / Refresh Live Trends, Table view, 10/page pagination, column sorting, explicit sparklines & Enrich Page Vol
  assert.equal(vmApp.trendsFeedViewMode, 'table', 'Rising Trends Feed must default to Table view');
  assert.equal(vmApp.trendsPageSize, 10, 'Rising Trends Feed must default to 10 / page');
  assert.equal(vmApp.trendsFeedLoaded, false, 'Rising Trends Feed must not auto-fetch on load');

  await vmApp.loadTrendsFeed();
  assert.equal(vmApp.trendsFeedLoaded, true);
  assert.equal(vmApp.trendsFeedCacheInsufficient, true, 'Cache miss on Fetch Feed must surface Refresh Live Trends CTA instead of auto-POSTing');
  assert.equal(requests.some((r) => r.url === '/api/newborn/launchpad' && r.method === 'POST'), false, 'loadTrendsFeed must never silently auto-POST live refresh');

  await vmApp.refreshTrendsFeed();
  assert.equal(vmApp.trendsFeedItems.length, 100);
  assert.equal(vmApp.getTrendsTotalPages(), 10);
  assert.equal(vmApp.getPaginatedTrendsFeedItems().length, 10);
  assert.equal(vmApp.getTrendsPageRangeText(), 'Showing 1–10 of 100');

  vmApp.nextTrendsPage();
  assert.equal(vmApp.trendsPage, 2);
  assert.equal(vmApp.getTrendsPageRangeText(), 'Showing 11–20 of 100');
  vmApp.setTrendsPage(1);

  // Clickable column sorting across Keyword, Search Volume, 7d, 30d, 1y
  vmApp.toggleTrendsSort('keyword');
  assert.equal(vmApp.trendsSortDir, 'asc');
  assert.ok(vmApp.getSortedTrendsFeedItems()[0].term.startsWith('autumn stew'));
  vmApp.toggleTrendsSort('keyword');
  assert.equal(vmApp.trendsSortDir, 'desc');
  assert.ok(vmApp.getSortedTrendsFeedItems()[0].term.startsWith('vegan soup'));

  vmApp.toggleTrendsSort('volume');
  assert.equal(vmApp.trendsSortDir, 'desc');
  assert.equal(vmApp.getTrendRowExactVolume(vmApp.getSortedTrendsFeedItems()[0]), 30000);
  vmApp.toggleTrendsSort('weekly');
  assert.equal(vmApp.getSortedTrendsFeedItems()[0].weekly_growth_pct, 200);
  vmApp.toggleTrendsSort('monthly');
  assert.equal(vmApp.getSortedTrendsFeedItems()[0].monthly_growth_pct, 300);
  vmApp.toggleTrendsSort('yearly');
  assert.equal(vmApp.getSortedTrendsFeedItems()[0].yearly_growth_pct, 240);

  // Reset to default rank & test sparkline hydration + Enrich Page Vol
  vmApp.setTrendsSortBy('default');
  assert.equal(vmApp.getTrendRowCounts(vmApp.getPaginatedTrendsFeedItems()[0]).length, 5);
  assert.equal(vmApp.getTrendRowCounts(vmApp.getPaginatedTrendsFeedItems()[6]).length, 0);
  await vmApp.hydrateVisibleTrendSparklines();
  assert.equal(vmApp.getTrendRowCounts(vmApp.getPaginatedTrendsFeedItems()[6]).length, 6, 'Hydration must populate counts for rows lacking sparkline');
  assert.equal(vmApp.getTrendRowExactVolume(vmApp.getPaginatedTrendsFeedItems()[6]), 64500);

  // Move to page 2 (rows 11..20 lack exact_volume) and run Enrich Page Vol
  vmApp.setTrendsPage(2);
  assert.equal(vmApp.getTrendRowExactVolume(vmApp.getPaginatedTrendsFeedItems()[0]), null);
  await vmApp.enrichCurrentTrendsPageVolumes();
  assert.equal(vmApp.getTrendRowExactVolume(vmApp.getPaginatedTrendsFeedItems()[0]), 88200, 'Enrich Page Vol must resolve exact volume via /api/newborn/idea-intelligence');

  // Include / Exclude keyword chips + reset page to 1
  vmApp.trendsIncludeDraft = 'soup';
  await vmApp.addTrendsIncludeTerms();
  assert.equal(vmApp.trendsPage, 1);
  assert.deepEqual(Array.from(vmApp.trendsFeedIncludeTerms), ['soup']);
  vmApp.trendsExcludeDraft = 'vegan';
  await vmApp.addTrendsExcludeTerms();
  assert.equal(vmApp.getFilteredTrendsFeedItems().every((t) => t.term.includes('soup') && !t.term.includes('vegan')), true);

  vmApp.trendsFilterPopover = 'include';
  vmApp.handleEscapeKey();
  assert.equal(vmApp.trendsFilterPopover, '');
  await vmApp.resetTrendsFeedFilters();
  assert.deepEqual(Array.from(vmApp.trendsFeedIncludeTerms), []);
  assert.deepEqual(Array.from(vmApp.trendsFeedExcludeTerms), []);

  // 2C. Alpine Template Binding Audit across trends + campaign-scoped cluster HTML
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

  // 3. Delegate Tab 2 Cluster Builder & Auto-Hiding Basket Dock behavioral tests
  await runDiscoverClusterAndDockTests();
}
