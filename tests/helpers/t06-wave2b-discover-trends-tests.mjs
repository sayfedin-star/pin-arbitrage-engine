/**
 * tests/helpers/t06-wave2b-discover-trends-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 5:
 * Phase 4A.5/4A.6 Newborn wire-JSON URL sanitization (candidates, clusters, crossover, launchpad, accounts),
 * folder-less WS2 promote, and Wave 2 Track 2B Discovery Studio (`/discover`) trends & cluster contracts.
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { formatPinterestBoardUrl } from '../../src/domain/wire-sanitizer.mjs';
import {
  extractPinAnnotationsDetailed,
  sanitizeNewbornWireMetadata
} from '../../src/modules/newborn/surface-normalizers-helpers.mjs';
import { formatNewbornWireItem } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import { getNewbornLaunchpadFeed, fetchNewbornCandidateAccounts } from '../../src/modules/newborn/launchpad.mjs';
import {
  buildNewbornKeywordCluster,
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
} from '../../src/modules/newborn/cluster-builder.mjs';
import { buildNewbornCrossoverMatrix } from '../../src/modules/newborn/intelligence-crossover.mjs';
import {
  parseTrendsGrowthPct,
  computeTrendsCurveChanges
} from '../../src/core/pinterest/trends-client.mjs';
const ZERO_BASELINE_GROWTH_SENTINEL = 1000000000;
import { mergeOverlappingTrendRows, resolveIdeaPageIntelligence } from '../../src/modules/newborn/surface-trends.mjs';
import { listNewbornCandidates } from '../../src/modules/newborn/queries-candidates.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getNewbornClientStateJs } from '../../src/ui/newborn/newborn-client-state.mjs';
import { getNewbornClientBasketJs } from '../../src/ui/newborn/newborn-client-basket.mjs';
import { getNewbornClientTrendsJs } from '../../src/ui/newborn/newborn-client-trends.mjs';
import { getNewbornClientFormattersJs } from '../../src/ui/newborn/newborn-client-formatters.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { TWO_WS, GH_ENV, wsHeaders, withApp } from './t06-settings-and-queue-tests.mjs';

const DANGEROUS_SCHEME_RE = /javascript:|&#106;|vbscript:|data:text\/html/i;

export async function runNewbornPhase4A5WireSanitizerTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-newborn.jpg';
  const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/chef.jpg';

  assert.equal(formatPinterestBoardUrl('java&#x09;script:alert(1)'), '');
  assert.equal(formatPinterestBoardUrl('/chef/board/'), 'https://www.pinterest.com/chef/board/');
  const extractedAnns = extractPinAnnotationsDetailed({
    annotations_with_links: [
      { name: 'Bad Tag', url: 'javascript:alert(1)' },
      { name: 'Safe Tag', url: '/ideas/safe-tag/9876543/' }
    ]
  });
  assert.equal(extractedAnns.find((a) => a.name === 'Bad Tag').url, null);
  assert.equal(extractedAnns.find((a) => a.name === 'Safe Tag').url, '/ideas/safe-tag/9876543/');

  const poisonedRow = {
    workspace_id: 1, pin_id: '888111222333444', stage: 'discovered',
    title: 'Poison &amp; Newborn', description: 'Desc &amp; Text', alt_text: 'Cozy &amp; Bright',
    image_url: '&#106;avascript:alert(1)', destination_url: 'java&#x09;script:alert(2)',
    board_url: 'javascript:alert(3)', discovery_board_url: 'java&#x09;script:alert(4)', pin_board_url: '&#106;avascript:alert(5)',
    visual_annotations: [{ name: 'Tag &amp; Bad', url: 'javascript:alert(6)' }, { name: 'Tag Safe', url: '/ideas/tag-safe/123456/' }],
    metadata: {
      image_url: 'javascript:alert(7)', avatar_url: '&#106;avascript:alert(8)', pinner_avatar_url: 'java&#x09;script:alert(9)',
      destination_url: 'javascript:alert(10)', board_url: '&#106;avascript:alert(11)', board_cover_url: 'javascript:alert(12)',
      board_thumbnail_url: '&#106;avascript:alert(13)', video_url: 'java&#x09;script:alert(14)', utm_link: 'javascript:alert(15)',
      tracked_link: '&#106;avascript:alert(16)', canonical_pin_url: 'javascript:alert(17)', seo_canonical_url: '&#106;avascript:alert(18)',
      profile_url: 'javascript:alert(19)', url: 'vbscript:msgbox(1)',
      pinner: { image_small_url: 'javascript:alert(20)' },
      domain_official_user: { avatar_url: '&#106;avascript:alert(21)', profile_url: 'javascript:alert(22)' },
      annotations_with_links: [{ name: 'Meta Ann', url: 'javascript:alert(23)', link: 'vbscript:msgbox(2)' }, { name: 'Good Meta Ann', url: '/ideas/good-meta/555555/' }],
      rich_metadata: { url: 'javascript:alert(24)', favicon_link: '&#106;avascript:alert(25)', image_url: validImg },
      seo_related_interests: [{ name: 'Bad Rel', url: 'javascript:alert(26)', image_url: 'data:text/html,xss' }, { name: 'Good Rel', url: '/ideas/good-rel/666666/', image_url: validImg }],
      canonical_pin: { entity_id: '123456789012', url: 'javascript:alert(27)' }
    }
  };
  const safeRow = {
    workspace_id: 1, pin_id: '888111222333555', stage: 'discovered',
    title: 'Safe Newborn', alt_text: 'Clean Alt', image_url: validImg, destination_url: 'https://example.com/ok',
    board_url: '/chef/dinner-recipes/', discovery_board_url: '/chef/dinner-recipes/', pin_board_url: '/chef/dinner-recipes/',
    visual_annotations: [{ name: 'Safe', url: '/ideas/safe/999999/' }],
    metadata: { image_url: validImg, avatar_url: validAvatar, idea_url: '/ideas/dinner-recipes/12345/', board_url: '/chef/dinner-recipes/', board_cover_url: validImg }
  };

  const candSql = createMockSql((q) => {
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-11-18T00:00:00Z' }];
    if (/FROM universal_master_pins/i.test(q) && /first_discovered_pillar/i.test(q)) return [poisonedRow];
    if (/WITH ws_serp AS/i.test(q)) return [{ serp_json: [], campaigns_json: [], newborn_json: { pin_id: poisonedRow.pin_id, stage: 'discovered' } }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 12, name: 'Inbox Folder', workspace_id: 1, metadata: {} }];
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 2 }];
    if (/FILTER \(WHERE stage = 'discovered'\)/i.test(q)) return [{ discovered: 2, watchlist: 0, promoted: 0, discarded: 0 }];
    if (/FROM workspace_newborn_pins wnp/i.test(q) && /wnp\.pin_id =/i.test(q)) return [poisonedRow];
    if (/FROM workspace_newborn_pins wnp/i.test(q)) return [poisonedRow, safeRow];
    return [];
  });

  await withApp({ sql: candSql }, async (app) => {
    const listRes = await app.inject({ method: 'GET', url: '/api/newborn/candidates', headers: wsHeaders(1) });
    assert.equal(listRes.statusCode, 200);
    const [c0, c1] = listRes.json().candidates;
    assert.equal(DANGEROUS_SCHEME_RE.test(JSON.stringify(listRes.json())), false);
    assert.deepEqual(
      [c0.image_url, c0.alt_text, c0.destination_url, c0.metadata.image_url, c0.metadata.avatar_url, c0.metadata.pinner_avatar_url, c0.metadata.board_url, c0.metadata.board_cover_url, c0.metadata.board_thumbnail_url, c0.metadata.annotations_with_links[0].url, c0.metadata.annotations_with_links[1].url, c0.metadata.rich_metadata.image_url, c0.visual_annotations[0].url, c0.visual_annotations[1].url],
      [null, 'Cozy & Bright', null, undefined, undefined, undefined, undefined, undefined, undefined, undefined, '/ideas/good-meta/555555/', validImg, undefined, '/ideas/tag-safe/123456/']
    );
    assert.deepEqual(
      [c1.image_url, c1.board_url, c1.metadata.idea_url, c1.metadata.board_url, c1.metadata.board_cover_url, c1.metadata.avatar_url],
      [validImg, 'https://www.pinterest.com/chef/dinner-recipes/', '/ideas/dinner-recipes/12345/', undefined, validImg, validAvatar]
    );

    assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/candidates/888111222333444', headers: wsHeaders(1) })).statusCode, 404);
    const unifiedRes = await app.inject({ method: 'GET', url: '/api/pins/888111222333444', headers: wsHeaders(1) });
    assert.equal(unifiedRes.statusCode, 200);
    const ub = unifiedRes.json();
    assert.equal(DANGEROUS_SCHEME_RE.test(JSON.stringify(ub)), false);
    assert.deepEqual([ub.creative.image_url, ub.creative.alt_text], ['', 'Cozy & Bright']);
  });

  const [wirePoison, wireSafe] = [formatNewbornWireItem(poisonedRow), formatNewbornWireItem(safeRow)];
  assert.equal(DANGEROUS_SCHEME_RE.test(JSON.stringify([wirePoison, wireSafe])), false);
  assert.deepEqual([wirePoison.image_url, wirePoison.metadata.board_cover_url, wireSafe.image_url, wireSafe.metadata.idea_url, wireSafe.metadata.board_url], [null, undefined, validImg, '/ideas/dinner-recipes/12345/', undefined]);

  const acctSql = createMockSql((q) => {
    if (/FROM workspace_newborn_pins wnp/i.test(q)) {
      return [{
        workspace_id: 1, pin_id: '888111222333777', stage: 'discovered', is_hydrated: true,
        pinner_username: 'acct_chef', title: 'Acct &amp; Pin', board_name: 'Acct &amp; Board', image_url: validImg,
        visual_annotations: [{ name: 'Bad Ann', url: 'javascript:alert(1)', link: 'vbscript:msgbox(1)' }, { name: 'Good Ann', url: '/ideas/good-ann/777777/' }],
        metadata: {}
      }];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, newborn_settings: {} }];
    return [];
  });
  const acctRes = await fetchNewbornCandidateAccounts(acctSql, ['888111222333777'], {
    workspaceId: 1,
    routerOptions: {
      fetchImpl: async () => new Response(JSON.stringify({
        resource_response: { data: { username: 'acct_chef', full_name: 'Acct &amp; Chef', image_xlarge_url: '&#106;avascript:alert(1)', website_url: 'javascript:alert(2)', follower_count: 1000, monthly_views: 50000, pin_count: 120 } }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
  });
  assert.equal(acctRes.ok, true);
  assert.equal(DANGEROUS_SCHEME_RE.test(JSON.stringify(acctRes)), false);
  assert.deepEqual([acctRes.results[0].avatar_url, acctRes.results[0].website_url, acctRes.results[0].visual_annotations[0].url, acctRes.results[0].visual_annotations[0].link, acctRes.results[0].visual_annotations[1].url], [null, null, undefined, undefined, '/ideas/good-ann/777777/']);
}

export async function runNewbornPhase4A6SanitizerAndPromoteTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/safe.jpg';

  // 1. Protocol-relative allowlist, recursive *_url/*_link/*_href, malformed JSON fallback & intraday_checkpoints recursion
  assert.equal(formatPinterestBoardUrl('//evil.example.com/chef/board/'), '');
  assert.equal(formatPinterestBoardUrl('//pinterest.co.evil.io/chef/board/'), '');
  assert.equal(formatPinterestBoardUrl('//www.pinterest.com/chef/board/'), 'https://www.pinterest.com/chef/board/');
  assert.deepEqual(sanitizeNewbornWireMetadata('{invalid-json-javascript:alert(1)'), {});
  const nbMeta = sanitizeNewbornWireMetadata({
    board_url: '//evil.example.com/board', idea_url: '//www.pinterest.com/ideas/boho/12345/',
    thumbnail_url: '&#106;avascript:alert(1)', promo_href: 'vbscript:msgbox(1)', cdn_image_url: '//i.pinimg.com/736x/ok.jpg',
    intraday_checkpoints: [{ recorded_at: '2026-11-28', metadata: { image_url: '&#106;avascript:alert(1)', thumbnail_url: '&#x6a;avascript:alert(1)', board_url: '/chef/ok/' } }]
  });
  assert.deepEqual(
    [nbMeta.board_url, nbMeta.idea_url, nbMeta.thumbnail_url, nbMeta.promo_href, nbMeta.cdn_image_url, nbMeta.intraday_checkpoints[0].metadata.image_url, nbMeta.intraday_checkpoints[0].metadata.thumbnail_url, nbMeta.intraday_checkpoints[0].metadata.board_url],
    [undefined, 'https://www.pinterest.com/ideas/boho/12345/', undefined, undefined, 'https://i.pinimg.com/736x/ok.jpg', undefined, undefined, '/chef/ok/']
  );

  // 2. Clusters read sanitizer (listNewbornKeywordClusters + getNewbornKeywordClusterById)
  const clusterSql = createMockSql((q) => {
    if (/FROM newborn_cluster_keywords/i.test(q)) {
      if (/COUNT\(\*\)/i.test(q) && !/OVER\s*\(/i.test(q)) return [{ total: 2, enriched_count: 0, failed_count: 0, predicted_count: 0 }];
      return [
        { keyword: 'boho lamp', interest_id: '987653', idea_url: 'javascript:alert(3)', total_count: 2, metadata: { image_url: 'java&#x09;script:alert(4)' } },
        { keyword: 'rattan lamp', interest_id: '987654', idea_url: '/ideas/rattan-lamp/987654/', total_count: 2, metadata: { image_url: validImg } }
      ];
    }
    return [{
      id: 44, workspace_id: 1, seed_keyword: 'boho lamp',
      metadata: { image_url: 'javascript:alert(1)', idea_url: '//evil.example.com/x' },
      idea_page: { idea_url: '&#106;avascript:alert(2)', image_url: validImg },
      discovered_accounts: [
        { username: 'bad', profile_url: 'javascript:alert(5)', avatar_url: '&#106;avascript:alert(6)', website_url: 'data:text/html,x' },
        { username: 'ok', profile_url: '/ok/', avatar_url: validImg, website_url: 'https://example.com' }
      ]
    }];
  });
  const [listClusters, singleCluster] = [await listNewbornKeywordClusters(clusterSql, { workspaceId: 1 }), await getNewbornKeywordClusterById(clusterSql, 44, { workspaceId: 1 })];
  assert.equal(/javascript:|&#106;|evil\.example|data:text\/html/i.test(JSON.stringify([listClusters, singleCluster])), false);
  assert.deepEqual([singleCluster.idea_page.image_url, singleCluster.keywords[1].idea_url, singleCluster.discovered_accounts[1].avatar_url], [validImg, '/ideas/rattan-lamp/987654/', validImg]);

  // 3. Crossover matrix idea_url sanitizer
  const matrix = buildNewbornCrossoverMatrix([{
    pin_id: '900000000001', board_name: 'Boho Living',
    visual_annotations: [
      { name: 'Bad Xss Tag', url: 'javascript:alert(1)' },
      { name: 'Evil Proto Tag', url: '//evil.example.com/ideas/foo/12345/' },
      { name: 'Safe Idea Tag', url: '/ideas/boho-living/912345/' }
    ]
  }]);
  assert.deepEqual(
    ['bad xss tag', 'evil proto tag', 'safe idea tag'].map((t) => matrix.find((m) => m.term === t).idea_url),
    [null, null, 'https://www.pinterest.com/ideas/boho-living/912345/']
  );

  // 4. Launchpad cached trends sanitizer
  const launchSql = createMockSql((q) => (/FROM trends_cache/i.test(q) ? [{
    payload: {
      trends: [{
        term: 'autumn decor', image_url: '&#106;avascript:alert(1)', idea_url: 'javascript:alert(2)',
        popular_pins: [
          { pin_id: '900000000002', image_url: 'java&#x09;script:alert(3)', destination_url: 'javascript:alert(4)' },
          { pin_id: '900000000003', image_url: validImg, destination_url: 'https://example.com/autumn' }
        ]
      }],
      fetched_limit: 50
    },
    expires_at: new Date(Date.now() + 3600_000).toISOString()
  }] : []));
  const lpFeed = await getNewbornLaunchpadFeed(launchSql, { workspaceId: 1 });
  assert.equal(/javascript:|&#106;/i.test(JSON.stringify(lpFeed)), false);
  assert.deepEqual([lpFeed.trends[0].image_url, lpFeed.trends[0].popular_pins[0].image_url, lpFeed.trends[0].popular_pins[1].image_url], [undefined, undefined, validImg]);

  // 5. Folder-less WS2 POST /api/newborn/promote: 400 CAMPAIGN_REQUIRED when keyword promotion lacks campaign; pin-only & new_folder_name succeed
  const ws2NoFolderSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_newborn_pins wnp/i.test(q)) {
      return [{ workspace_id: 2, pin_id: '900000000010', stage: 'discovered', seed_query: 'ws2 orphan keyword', title: 'WS2 Pin', visual_annotations: ['ws2 orphan keyword'], metadata: {} }];
    }
    if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 702, name: 'WS2 Breakout Camp', workspace_id: 2, metadata: {} }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 951, keyword: 'ws2 orphan keyword', category: 'Newborn Breakout' }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 952 }];
    return [];
  });
  await withApp({ sql: ws2NoFolderSql, env: GH_ENV }, async (promoteApp) => {
    const res400 = await promoteApp.inject({
      method: 'POST', url: '/api/newborn/promote', headers: wsHeaders(2),
      payload: JSON.stringify({ pin_ids: ['900000000010'], promote_top_annotation_as_keyword: true, keyword: 'ws2 orphan keyword' })
    });
    assert.deepEqual([res400.statusCode, res400.json().code], [400, 'CAMPAIGN_REQUIRED']);

    const pinOnlyRes = await promoteApp.inject({
      method: 'POST', url: '/api/newborn/promote', headers: wsHeaders(2),
      payload: JSON.stringify({ pin_ids: ['900000000010'] })
    });
    assert.deepEqual([pinOnlyRes.statusCode, pinOnlyRes.json().success], [200, true]);

    const resNewFolder = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => promoteApp.inject({
        method: 'POST', url: '/api/newborn/promote', headers: wsHeaders(2),
        payload: JSON.stringify({ pin_ids: ['900000000010'], promote_top_annotation_as_keyword: true, keyword: 'ws2 orphan keyword', new_folder_name: 'WS2 Breakout Camp' })
      })
    );
    assert.deepEqual([resNewFolder.statusCode, resNewFolder.json().success], [200, true]);
  });
}

export async function runWave2BDiscoverTrendsAndClusterTests() {
  // 1. Uncapped Pinterest Trends math: NEVER clamp positive breakouts; sentinel ONLY on zero baseline
  assert.deepEqual([
    parseTrendsGrowthPct({ value: 284, type: 'INCREASE' }),
    parseTrendsGrowthPct({ value: 24.5, type: 'INCREASE' }),
    parseTrendsGrowthPct({ value: 14.5, type: 'INCREASE' }),
    parseTrendsGrowthPct({ value: 'Infinity', type: 'INCREASE' }),
    parseTrendsGrowthPct({ value: 0.4, type: 'DECREASE' }),
    parseTrendsGrowthPct(null, null)
  ], [28400, 2450, 1450, ZERO_BASELINE_GROWTH_SENTINEL, -40, null]);

  assert.deepEqual([
    computeTrendsCurveChanges([2, 31]).weekly_change,
    computeTrendsCurveChanges([1, 101]).weekly_change,
    computeTrendsCurveChanges([0, 12]).weekly_change,
    computeTrendsCurveChanges([0, 0]).weekly_change
  ], [1450, 10000, ZERO_BASELINE_GROWTH_SENTINEL, 0]);

  // VM behavioral assertion: formatTrendDeltaPct resolves from shared PAE studio base mixin (zero shadow wrapper)
  const trendsSandbox = { window: {} };
  trendsSandbox.globalThis = trendsSandbox.window;
  vm.runInNewContext(PAE_SHELL_TEXT, trendsSandbox);
  const rawTrendsOnly = vm.runInNewContext(`({ ${getNewbornClientTrendsJs()} })`, trendsSandbox);
  assert.equal(rawTrendsOnly.formatTrendDeltaPct, undefined, 'newborn-client-trends must not shadow PAE studio base formatTrendDeltaPct');
  const trendsMethods = vm.runInNewContext(`({ ...window.PAE.createStudioBaseMethods(), ${getNewbornClientTrendsJs()} })`, trendsSandbox);
  assert.deepEqual(
    [28400, 10000, ZERO_BASELINE_GROWTH_SENTINEL, Infinity, -25, null].map((v) => trendsMethods.formatTrendDeltaPct(v)),
    ['+28,400%', '+10,000%', '+10,000%+', '+10,000%+', '-25%', '—']
  );

  // 2. Deterministic merge priority: live breakout NEVER overwritten by stale cached row in either input order
  const staleCached = { term: 'matcha tiramisu', trend_type: 'monthly', weekly_change: 110, monthly_change: 95, counts: [10, 12, 21], from_cache: true };
  const liveBreakout = { term: 'matcha tiramisu', trend_type: 'growing', weekly_change: 1850, monthly_change: 2400, counts: [1, 2, 3, 4, 25], from_cache: false };
  const [mergedLiveFirst, mergedCacheFirst] = [mergeOverlappingTrendRows([liveBreakout, staleCached]), mergeOverlappingTrendRows([staleCached, liveBreakout])];
  assert.deepEqual([mergedLiveFirst.length, mergedCacheFirst.length, mergedLiveFirst[0].weekly_change, mergedCacheFirst[0].weekly_change, mergedCacheFirst[0].monthly_change, mergedCacheFirst[0].from_cache], [1, 1, 1850, 1850, 2400, false]);
  assert.deepEqual(mergedCacheFirst[0].counts, [1, 2, 3, 4, 25]);

  // 3. Zero row-[0] sparkline stealing when prefix_match lacks exact term match
  const mockRouter = {
    async requestJson(url) {
      if (String(url).includes('InterestResource')) return { ok: true, data: { resource_response: { data: { id: '912345678901', key: 'sheet pan chicken', name: 'Sheet Pan Chicken', internal_search_count: 85000 } } } };
      if (String(url).includes('prefix_match')) return { ok: true, data: [{ term: 'sheet pan chicken and potatoes', counts: [1, 50, 99] }] };
      return { ok: false, data: null };
    }
  };
  const ideaRes = await resolveIdeaPageIntelligence('sheet pan chicken', { router: mockRouter, country: 'US' });
  assert.deepEqual([ideaRes.found, ideaRes.weekly_change, ideaRes.monthly_change, ideaRes.yearly_change], [true, null, null, null]);

  // 4. SSR Discovery Studio HTML + client bundle contract checks
  const html = getNewbornPageHtml('', 'discover');
  const clientJs = `${getNewbornClientStateJs()}\n${getNewbornClientBasketJs()}\n${getNewbornClientTrendsJs()}\n${getNewbornClientFormattersJs()}`;
  const [basketIdx, tableIdx] = [html.indexOf('id="discover-cluster-basket-bar"'), html.indexOf('getPaginatedClusterKeywords()')];
  assert.ok(basketIdx > 0 && tableIdx > basketIdx);
  for (const retired of ['id="discover-floating-dock"', 'Background Workflow Dispatch', 'Watchlist-Poll', '/keywords?q=']) {
    assert.equal(html.includes(retired), false);
  }
  assert.ok(PAE_SHELL_TEXT.includes('+10,000%+'));
  assert.equal(getNewbornClientTrendsJs().includes('1000000000'), false);
  assert.ok(clientJs.includes('extractNewbornPins: true') && clientJs.includes('basketClusterProvenance'));
  assert.ok(html.includes('openSingleKeywordCampaignModal') && clientJs.includes('campaignModalFromBasket'));
  assert.ok(html.includes('buildKeywordHref(') && clientJs.includes('window.PAE.keywordHref'));
  assert.equal(getNewbornClientStateJs().includes('pae_default_capsule_mode'), false);

  // 4B. Cluster builder honors explicit per-run capsuleMode ('raw_capsule') while defaulting to internalized 'smart_compound'
  const rawCapsuleSql = createMockSql((q) => {
    if (q.includes('FROM workspace_settings')) return [{ workspace_id: 1, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, updated_at: '2026-12-01T00:00:00.000Z' }];
    if (q.includes('INSERT INTO newborn_keyword_clusters')) return [{ id: 77, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' }];
    return [];
  });
  const rawCluster = await buildNewbornKeywordCluster(rawCapsuleSql, {
    workspaceId: 1, seedKeyword: 'autumn decor', country: 'US', capsuleMode: 'raw_capsule',
    router: { async requestJson(url) { return String(url).includes('BaseSearchResource') ? { ok: true, data: { resource_response: { data: { guides: [{ term: 'cozy', display: 'Cozy' }] } } } } : { ok: false, data: null }; } },
    routerOptions: { fetchImpl: async () => new Response('{}', { status: 200 }) }
  });
  assert.ok(rawCluster.keywords.some((k) => k.keyword === 'cozy' && k.is_search_bubble));

  // 4C. Newborn candidates use canonical Wave-1 workspace-anchored velocity CTEs
  const nbVelSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders')) return [{ id: 9, workspace_id: 2, name: 'Test Folder', metadata: {} }];
    if (q.includes('COUNT(*)::int AS total')) return [{ total: 0 }];
    return [];
  });
  await listNewbornCandidates(nbVelSql, { workspace_id: 2, limit: 20 });
  const candSqlText = nbVelSql.calls.find((c) => c.sql.includes('paged_candidates'))?.sql || '';
  assert.ok(candSqlText.includes('ws_nb_anchors') && candSqlText.includes('ws_vel.daily_save_velocity'));
  assert.equal(candSqlText.includes('COUNT(DISTINCT pdm.recorded_date)'), false);

  // 5. HTTP routes: retired /snowball, /auto-run, & /fleet-dispatch -> 404; 501 keywords -> 400
  await withApp({ sql: createMockSql(() => []), env: { GITHUB_PAT: 'ghp_test_token' } }, async (app) => {
    assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/snowball', headers: wsHeaders(1), payload: { seed_pin_ids: ['123456789012'] } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/auto-run', headers: wsHeaders(1), payload: {} })).statusCode, 404);
    for (const retiredMode of ['auto_cycle', 'snowball', 'watchlist_poll']) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/fleet-dispatch', headers: wsHeaders(1), payload: { mode: retiredMode } })).statusCode, 404);
    }
    const overCapRes = await app.inject({
      method: 'POST', url: '/api/newborn/cluster/hunt', headers: wsHeaders(1),
      payload: { keywords: Array.from({ length: 501 }, (_, i) => `dinner recipe ${i + 1}`) }
    });
    assert.equal(overCapRes.statusCode, 400);
    assert.match(overCapRes.json().message || '', /500/);
  });
}
