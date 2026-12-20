/**
 * tests/helpers/t05-phase4a6-idor-sync-tests.mjs
 *
 * Suite 05: Phase 4A.6 closure — folder items IDOR, WS1 adoption/slug match, implicit sync pause,
 * expansion siblings, and canonical protocol-relative & control-char wire-JSON URL sanitization sweep.
 */

import assert from 'node:assert/strict';
import { batchRegisterKeywords } from '../../src/modules/keywords/settings.mjs';
import { ensureFolderKeywordsLinkedTx } from '../../src/modules/keywords/campaign-enrollment.mjs';
import { listKeywordExpansions } from '../../src/modules/keywords/expansion-engine.mjs';
import { sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import { getKeywordDisplacedPins } from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { listKeywords, getKeywordSERPComparison } from '../../src/modules/keywords/serp-dossier-service.mjs';
import { fetchLiveRelatedPinsPageOnePreview } from '../../src/modules/related-pins/live-preview.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import { buildFolderCrossoverMatrix } from '../../src/modules/keywords/folders-crossover-builders.mjs';
import { getFolder, pruneFolderPins } from '../../src/modules/keywords/folders-crud.mjs';
import { listFolderKeywordsSlim } from '../../src/modules/keywords/folders-read.mjs';
import { clearInterestVolumeCachesForTest } from '../../src/modules/keywords/trends-interest.mjs';
import {
  fetchPinterestTrendsPopularPins,
  fetchPinterestTrends,
  fetchKeywordRelatedInterests
} from '../../src/modules/keywords/trends-service.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { TWO_WS, wsHeaders, jsonRes, withApp } from './t05-quotas-crossover-tests.mjs';

export async function runPhase4A6FolderItemsIdorTests() {
  let kfiInsertCount = 0;
  const idorSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM keyword_folders/i.test(q)) return [{ id: 21, name: 'WS2 Folder', workspace_id: 2, metadata: {} }];
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return Number(vals[0]) === 502 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    }
    if (/INSERT INTO keyword_folder_items/i.test(q)) {
      kfiInsertCount += 1;
      return [{ folder_id: 21, keyword_id: 502 }];
    }
    return [];
  });
  await withApp({ sql: idorSql }, async (app) => {
    const post = (url, payload) => app.inject({ method: 'POST', url, headers: wsHeaders(2), payload: JSON.stringify(payload) });
    // Retired POST /api/folders/items (404), foreign single/mixed IDs (404), invalid IDs (400)
    assert.equal((await post('/api/folders/items', { folder_id: 21, keyword_id: 501 })).statusCode, 404);
    assert.equal((await post('/api/folders/21/items', { keyword_id: 501 })).statusCode, 404);
    assert.equal((await post('/api/folders/21/items', { keyword_ids: [502, 501] })).statusCode, 404);
    assert.equal((await post('/api/folders/21/items', { keyword_id: -5 })).statusCode, 400);
    assert.equal((await post('/api/folders/21/items', { keyword_ids: ['abc'] })).statusCode, 400);
    assert.equal(kfiInsertCount, 0, 'Rejected IDOR/invalid requests must perform 0 keyword_folder_items writes');

    // Owned keyword_id & keyword_ids -> 200
    assert.equal((await post('/api/folders/21/items', { keyword_id: 502 })).statusCode, 200);
    assert.equal((await post('/api/folders/21/items', { keyword_ids: [502] })).statusCode, 200);
    assert.equal(kfiInsertCount, 2);
  });
}

export async function runPhase4A6Ws1AdoptionSlugTests() {
  // 1. V6 symmetric ensureFolderKeywordsLinkedTx in WS2 links strictly WS2 (workspace_keywords + folder 21) without touching WS1
  const ops = [];
  const enrollSql = createMockSql((q, vals) => {
    if (/SELECT id, keyword(?:,\s*canonical_keyword)?\s+FROM tracked_keywords/i.test(q)) return [{ id: 601, keyword: 'autumn pie', canonical_keyword: 'autumn-pie' }];
    if (/INSERT INTO workspace_keywords/i.test(q)) { ops.push(`ws_${vals[0]}_kw_${vals[1]}`); return []; }
    if (/INSERT INTO keyword_folder_items/i.test(q)) { ops.push(`link_fid_${vals[0]}_kw_${vals.length >= 3 ? vals[2] : vals[1]}`); return []; }
    return [];
  });
  const linked = await ensureFolderKeywordsLinkedTx(enrollSql, { folderId: 21, workspaceId: 2, keywords: ['autumn pie'] });
  assert.equal(linked.length, 1);
  assert.deepEqual(ops, ['ws_2_kw_601', 'link_fid_21_kw_601']);

  // 2. Shared keyword matched by exact LOWER(keyword) enrolls into WS1 workspace_keywords (no slug hijack) and strips private fields
  const ws1AdoptSql = createMockSql((q) => {
    if (/FROM keyword_folders\b/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 10, workspace_id: 1 }];
    if (/FROM tracked_keywords/i.test(q)) {
      return [{
        id: 602, keyword: 'ws2 secret cake', canonical_keyword: 'ws2-secret-cake', category: 'Food', is_active: true,
        target_pin_count: 25, inspection_mode: 'top_pins', top_pin_title: 'WS2 Private Top', avg_daily_velocity: 77
      }];
    }
    return [];
  });
  const [adopted] = await batchRegisterKeywords(ws1AdoptSql, { keywords: ['WS2 Secret Cake'], workspaceId: 1, folderId: 10 });
  assert.deepEqual([adopted.id, adopted.top_pin_title, adopted.avg_daily_velocity], [602, undefined, undefined]);
  assert.equal(ws1AdoptSql.calls.some((c) => /canonical_keyword\s*=\s*ANY/i.test(c.sql)), false);
  assert.ok(ws1AdoptSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(1)));
  assert.ok(ws1AdoptSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(10)));
}

export async function runPhase4A6ImplicitSyncAndExpansionTests() {
  let linkedFoldersResponse = [{ id: 31, serp_crawl_enabled: false, metadata: {} }];
  const syncImplicitSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return Number(vals[0]) === 801 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    }
    if (/SELECT kf\.id, kf\.serp_crawl_enabled, kf\.metadata/i.test(q)) return linkedFoldersResponse;
    if (/popular_pins/i.test(q)) {
      return [{
        popular_pins: [{
          title: 'Pop &amp; Trend', image_url: 'java&#x09;script:alert(1)', destination_url: '//evil.example.com/x',
          board_url: '/chef/ok-board/', url: '/api/admin', link: '&#106;avascript:alert(2)'
        }]
      }];
    }
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'implicit paused kw', target_pin_count: 20 }];
    return [];
  });

  let outbound = 0;
  await withApp({ sql: syncImplicitSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } }, async (app) => {
    await withMockedGlobalFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('trends.pinterest.com/term_images')) {
          return jsonRes({ autumn: ['java&#x09;script:alert(1)', '//evil.example.com/x', '&#106;avascript:alert(2)', '//i.pinimg.com/236x/ok/autumn.jpg'] });
        }
        if (u.includes('trends.pinterest.com')) return jsonRes([{ term: 'autumn', counts: [50, 80], hasPrediction: false }]);
        outbound += 1;
        return new Response(null, { status: 204 });
      },
      async () => {
        const post1 = (url, payload) => app.inject({ method: 'POST', url, headers: wsHeaders(1), payload: JSON.stringify(payload) });
        // Implicit folder with serp_crawl_enabled=false -> 409 in both fleet & direct
        for (const execution_mode of ['fleet', 'direct']) {
          const r = await post1('/api/keywords/sync', { keyword_id: 801, execution_mode });
          assert.deepEqual([r.statusCode, r.json().error], [409, 'CAMPAIGN_SERP_CRAWL_DISABLED']);
        }
        // Implicit folder with metadata pause -> 409 FOLDER_CRAWLING_PAUSED; force: true -> 202
        linkedFoldersResponse = [{ id: 32, serp_crawl_enabled: true, metadata: { pause_crawlers: true } }];
        const rMeta = await post1('/api/keywords/sync', { keyword_id: 801, execution_mode: 'fleet' });
        assert.deepEqual([rMeta.statusCode, rMeta.json().error, outbound], [409, 'FOLDER_CRAWLING_PAUSED', 0]);
        assert.equal((await post1('/api/keywords/sync', { keyword_id: 801, execution_mode: 'fleet', force: true })).statusCode, 202);
        assert.equal(outbound, 1);

        // POST /api/keywords/expansions/route rejects foreign tracked_keyword_id (404) and invalid (400)
        assert.equal((await post1('/api/keywords/expansions/route', { expansion_ids: [1], tracked_keyword_id: 999 })).statusCode, 404);
        assert.equal((await post1('/api/keywords/expansions/route', { expansion_ids: [1], tracked_keyword_id: 'bad' })).statusCode, 400);

        // GET /api/keywords/trends sanitizes term_images collage into 736x i.pinimg.com popular_pins & never reads wk.popular_pins
        const rTrends = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=autumn', headers: wsHeaders(1) });
        assert.equal(rTrends.statusCode, 200);
        const trendsBody = rTrends.json();
        assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(trendsBody)), false);
        const pop = trendsBody.popular_pins?.[0];
        assert.ok(pop);
        assert.deepEqual([pop.pin_id, pop.source, pop.image_url, pop.link], ['', 'trends_collage', 'https://i.pinimg.com/736x/ok/autumn.jpg', 'https://www.pinterest.com/search/pins/?q=autumn']);
        assert.equal(syncImplicitSql.calls.some((c) => /workspace_keywords\.popular_pins|FROM\s+workspace_keywords[\s\S]*\bpopular_pins\b/i.test(c.sql)), false, 'Trends route must not read legacy workspace_keywords.popular_pins');
      }
    );
  });
}

export async function runPhase4A6WireUrlSweepTests() {
  // 1. Canonical sanitizeHttpUrl rules
  assert.equal(sanitizeHttpUrl('//i.pinimg.com/736x/a.jpg'), 'https://i.pinimg.com/736x/a.jpg');
  assert.equal(sanitizeHttpUrl('//www.pinterest.co.uk/chef/board/', { allowRelative: true }), 'https://www.pinterest.co.uk/chef/board/');
  for (const [u, opts] of [
    ['//evil.example.com/xss.jpg'], ['//pinterest.co.evil.io/x'], ['/\\evil.example.com/x', { allowRelative: true }],
    ['java&#x09;script:alert(1)'], ['https://example.com/"onclick=alert(1)']
  ]) {
    assert.equal(sanitizeHttpUrl(u, opts), '');
  }
  assert.equal(sanitizeHttpUrl('/ideas/matcha/123/', { allowRelative: true }), '/ideas/matcha/123/');

  const xssCtrl = 'java&#x09;script:alert(1)';
  const evilProto = '//evil.example.com/xss.png';
  const goodCdn = '//i.pinimg.com/736x/good.jpg';
  const goodCdnHttps = 'https://i.pinimg.com/736x/good.jpg';
  const assertNoDanger = (obj, msg) => assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(obj)), false, msg);

  // 2. serp-dossier-service + displaced-and-tombstones
  const serpXssSql = createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/FROM keyword_serp_positions ksp/i.test(q)) {
      return [{
        pin_id: '900000000101', title: 'A &amp; B', destination_url: evilProto, image_url: goodCdn,
        visual_annotations: [{ name: 'Tag &amp; 1', url: xssCtrl, link: '/ideas/ok/1/' }],
        annotations: [{ name: 'Disp &amp; 1', url: evilProto, link: '/ideas/ok/2/' }],
        metadata: { pinner: { username: 'u', image_small_url: xssCtrl } }
      }];
    }
    return [];
  });
  const dispOut = await getKeywordDisplacedPins(serpXssSql, 77, { workspaceId: 1 });
  assert.deepEqual([dispOut.pins[0].image_url, dispOut.pins[0].annotations[0].url, dispOut.pins[0].annotations[0].link], [goodCdnHttps, undefined, '/ideas/ok/2/']);

  // 3. folders-crossover-pins (via buildFolderCrossoverMatrix)
  const crossoverOut = await buildFolderCrossoverMatrix({
    sql: createMockSql(() => []), folder: { id: 10, name: 'Test', workspace_id: 1, created_at: new Date().toISOString() },
    folderKeywords: [{ id: 1, keyword: 'matcha' }], totalKeywords: 1,
    pinRows: [{
      pin_id: '900000000102', title: 'Pin &amp; Co', image_url: evilProto, destination_url: xssCtrl,
      domain: 'example.com', save_count: 200, daily_save_velocity: 10,
      rankings: [{ keyword_id: 1, keyword: 'matcha', rank_position: 1, is_displaced: false }],
      visual_annotations: [{ name: 'Matcha', url: xssCtrl, link: '/ideas/matcha/1/' }]
    }],
    displacedRows: [], capsuleRows: [], repinWindowRows: []
  });
  const cp0 = crossoverOut.all_pins[0];
  assert.deepEqual([cp0.image_url, cp0.destination_url, cp0.visual_annotations[0].url, cp0.visual_annotations[0].link], ['', '', undefined, '/ideas/matcha/1/']);

  // 4. folders-read (getFolder + listFolderKeywordsSlim) & folders-pruning (pruneFolderPins dry-run)
  const folderReadSql = createMockSql((q) => {
    if (/FROM keyword_folder_items i/i.test(q)) return [{ id: 5, keyword: 'tea &amp; cake', pin_count: 3 }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
    if (/WITH membership_union AS/i.test(q)) {
      return [{ keyword_id: 5, kw_ids: [5], pin_id: '900000000103', title: 'Prune &amp; Pin', image_url: xssCtrl, save_count: 0, repin_count: 0, daily_save_velocity: 0 }];
    }
    return [];
  });
  const folderDetail = await getFolder(folderReadSql, 10, { workspaceId: 1 });
  assert.equal('items' in folderDetail, false, 'getFolder must omit folder.items per Decision 2A');
  const slimKws = await listFolderKeywordsSlim(folderReadSql, 10, { workspaceId: 1 });
  assert.deepEqual([slimKws[0].id, slimKws[0].keyword, slimKws[0].pin_count], [5, 'tea & cake', 3]);
  const pruneDry = await pruneFolderPins(folderReadSql, 10, {
    dry_run: true, scope: 'displaced', min_days_tracked: 3, max_daily_save_velocity: 0, min_pin_age_days: 30
  }, { workspaceId: 1 });
  assert.deepEqual([pruneDry.sample_pins[0].title, pruneDry.sample_pins[0].image_url], ['Prune & Pin', '']);

  // 5. live-preview (fetchLiveRelatedPinsPageOnePreview): SQL-free & sanitizes XSS URLs + decodes HTML entities
  const previewSql = createMockSql(() => []);
  const previewOut = await fetchLiveRelatedPinsPageOnePreview('900000000199', {
    sql: previewSql,
    workspaceId: 1,
    cookie: '',
    engineMode: 'personalized',
    fetchImpl: async () => jsonRes({
      resource_response: {
        data: [{
          id: '900000000104',
          title: 'Preview &amp; Match',
          images: { '736x': { url: goodCdn } },
          link: xssCtrl
        }, {
          id: '900000000105',
          title: 'Bad Image',
          images: { '736x': { url: evilProto } },
          link: 'https://example.com/safe'
        }]
      }
    })
  });
  assertNoDanger(previewOut.matches, 'fetchLiveRelatedPinsPageOnePreview.matches must emit 0 dangerous URLs');
  assert.deepEqual(
    [previewOut.matches.length, previewOut.matches[0].title, previewOut.matches[0].image_url, previewOut.matches[0].destination_url, previewSql.calls.length],
    [1, 'Preview & Match', goodCdnHttps, '', 0]
  );

  // 6. expansion-engine (listKeywordExpansions)
  const expReadSql = createMockSql(() => [
    { id: 1, display_label: 'Iced &amp; Matcha', idea_url: evilProto, image_url: goodCdn, metadata: { board_url: '/ideas/matcha/1/', url: '/rel/not-allowed', link: xssCtrl, idea_url: '/\\evil', image_url: evilProto, thumbnail_url: goodCdn } },
    { id: 2, display_label: 'Hot Matcha', idea_url: '/ideas/hot-matcha/2/', image_url: xssCtrl, metadata: {} }
  ]);
  const expRows = await listKeywordExpansions(expReadSql, { workspaceId: 1 });
  assert.deepEqual(
    [expRows[0].display_label, expRows[0].idea_url, expRows[0].image_url, expRows[0].metadata.board_url, expRows[0].metadata.url, expRows[0].metadata.link, expRows[0].metadata.idea_url, expRows[0].metadata.image_url, expRows[0].metadata.thumbnail_url, expRows[1].idea_url, expRows[1].image_url],
    ['Iced & Matcha', null, goodCdnHttps, '/ideas/matcha/1/', undefined, undefined, undefined, undefined, goodCdnHttps, '/ideas/hot-matcha/2/', null]
  );

  // 7. unified pin dossier (fetchUniversalPinDossier)
  const makeProtoDossierSql = (boardUrlVal) => createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/FROM universal_master_pins/i.test(q)) {
      return [{ pin_id: '900111222444', title: 'Proto Test', image_url: goodCdnHttps, destination_url: evilProto, creator_username: '', metadata: { board_url: boardUrlVal } }];
    }
    return [];
  });
  const dProtoEvil = await fetchUniversalPinDossier({ sql: makeProtoDossierSql(evilProto), pinId: '900111222444', workspaceId: 1, focusedKeywordId: 77 });
  assert.deepEqual([dProtoEvil.creative.image_url, dProtoEvil.creative.destination_url, dProtoEvil.creative.board_url], [goodCdnHttps, '', null]);
  const dProtoOk = await fetchUniversalPinDossier({ sql: makeProtoDossierSql('//www.pinterest.com/chef/board/'), pinId: '900111222444', workspaceId: 1, focusedKeywordId: 77 });
  assert.equal(dProtoOk.creative.board_url, 'https://www.pinterest.com/chef/board/');

  // 8. #82 Regression: listKeywords & getKeywordSERPComparison
  const kwMetaXssSql = createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/paged_keywords AS/i.test(q)) {
      return [{ id: 91, keyword: 'autumn recipes', top_pin_title: 'Pie &amp; Cider', top_pin_image: evilProto, metadata: { image_url: xssCtrl, url: evilProto, thumbnail_url: 'javascript:alert(1)', safe_img: 'ok' } }];
    }
    return [];
  });
  const listSan = await listKeywords(kwMetaXssSql, { workspaceId: 1 });
  assert.deepEqual([listSan[0].top_pin_title, listSan[0].top_pin_image, listSan[0].metadata.image_url, listSan[0].metadata.url, listSan[0].metadata.thumbnail_url], ['Pie & Cider', '', undefined, undefined, undefined]);

  const cmpSan = await getKeywordSERPComparison(kwMetaXssSql, 91, {
    id: 91, keyword: 'autumn recipes', top_pin_title: 'Soup &amp; Bread', top_pin_image: xssCtrl,
    popular_pins: [{ title: 'Pop &amp; Soup', image_url: xssCtrl, link: 'javascript:alert(1)' }],
    metadata: { image_url: xssCtrl, url: evilProto, last_dropped_pins: [{ image_url: evilProto, destination_url: xssCtrl }] }
  }, { workspaceId: 1 });
  assertNoDanger(cmpSan, `SERP comparison must emit 0 dangerous URLs, got: ${JSON.stringify(cmpSan)}`);
  assert.deepEqual([cmpSan.keyword.top_pin_title, cmpSan.keyword.top_pin_image], ['Soup & Bread', '']);

  // 9. #82 Regression: trends_cache.payload, ideas_pivots, related-interests, collage_images & popular_pins
  clearInterestVolumeCachesForTest();
  const cachedTrendsSql = createMockSql((q) => {
    if (/FROM trends_cache/i.test(q) && /cache_kind\s*=\s*'term_images'/i.test(q)) {
      return [{ payload: { images: [xssCtrl, evilProto, goodCdn] }, expires_at: new Date(Date.now() + 600_000).toISOString() }];
    }
    if (/FROM trends_cache/i.test(q)) {
      return [{
        payload: {
          success: true, term: 'xss trend',
          ideas_pivots: [{ label: 'Bad &amp; Pivot', full_name: 'Bad Pivot', url: 'javascript:alert(1)', id: 'javascript:alert(1)' }],
          collage_images: [xssCtrl, evilProto, goodCdn],
          popular_pins: [{ pin_id: '123456789012', title: 'Bad &amp; Pin', image_url: xssCtrl, link: evilProto }]
        },
        expires_at: new Date(Date.now() + 600_000).toISOString()
      }];
    }
    return [];
  });
  const trCached = await fetchPinterestTrends('xss trend', 'US', false, { sql: cachedTrendsSql });
  assertNoDanger(trCached);
  assert.deepEqual([trCached.ideas_pivots[0].url, trCached.ideas_pivots[0].id, trCached.collage_images], ['', '', [goodCdnHttps]]);

  const popCached = await fetchPinterestTrendsPopularPins(cachedTrendsSql, 'xss trend', 'US', false);
  assertNoDanger(popCached);
  assert.deepEqual([popCached.cached, popCached.source, popCached.popular_pins.length, popCached.popular_pins[0].pin_id, popCached.popular_pins[0].image_url, popCached.popular_pins[0].link, popCached.collage_images], [true, 'trends_collage', 1, '', goodCdnHttps, 'https://www.pinterest.com/search/pins/?q=xss%20trend', [goodCdnHttps]]);

  const popLive = await withMockedGlobalFetch(
    async () => jsonRes({ 'live xss': [xssCtrl, evilProto, goodCdn] }),
    () => fetchPinterestTrendsPopularPins(null, 'live xss', 'US', true)
  );
  assertNoDanger(popLive);
  assert.deepEqual([popLive.source, popLive.popular_pins.length, popLive.popular_pins[0].pin_id, popLive.popular_pins[0].image_url, popLive.popular_pins[0].link], ['trends_collage', 1, '', goodCdnHttps, 'https://www.pinterest.com/search/pins/?q=live%20xss']);

  clearInterestVolumeCachesForTest();
  const relIntOut = await withMockedGlobalFetch(
    async () => jsonRes({
      resource_response: {
        data: {
          id: '777', key: 'matcha', url_name: 'matcha', internal_search_count: 5000,
          seo_breadcrumbs: [{ name: 'Food' }],
          seo_related_interests: [{ name: 'Tea', key: 'tea', id: '778', url: 'javascript:alert(1)' }],
          ideas_klp_pivots: [
            { pivot_display_text: 'Bad', pivot_full_name: 'Bad Pivot', pivot_url: 'javascript:alert(1)' },
            { pivot_display_text: 'Good', pivot_full_name: 'Iced Matcha', pivot_url: '/ideas/iced-matcha/779/' }
          ]
        }
      }
    }),
    () => fetchKeywordRelatedInterests('matcha', 'both', { force: true })
  );
  assertNoDanger(relIntOut);
  assert.equal(relIntOut.additions.find((a) => a.annotation === 'Iced Matcha')?.link, 'https://www.pinterest.com/ideas/iced-matcha/779/');
}
