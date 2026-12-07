/**
 * tests/helpers/t05-phase4a6-wire-sweep-tests.mjs
 *
 * Suite 05: Phase 4A.6 P2-3/P2-4/P2-5/P3-3 canonical protocol-relative & control-char wire-JSON URL sanitization sweep.
 */

import assert from 'node:assert/strict';
import { listKeywordExpansions } from '../../src/modules/keywords/expansion-engine.mjs';
import {
  sanitizeKeywordWireUrl,
  getKeywordDisplacedPins
} from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import {
  listKeywords,
  getKeywordPins,
  getKeywordSERPComparison,
  fetchVisualSearchLens
} from '../../src/modules/keywords/serp-dossier-service.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import {
  buildFolderCrossoverMatrix
} from '../../src/modules/keywords/folders-crossover-builders.mjs';
import { getFolder, pruneFolderPins } from '../../src/modules/keywords/folders-crud.mjs';
import {
  clearInterestVolumeCaches,
  fetchPinterestTrendsPopularPins,
  fetchPinterestTrends,
  fetchKeywordRelatedInterests
} from '../../src/modules/keywords/trends-service.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runPhase4A6WireUrlSweepTests() {
  // 1. Canonical sanitizeKeywordWireUrl rules
  assert.equal(sanitizeKeywordWireUrl('//i.pinimg.com/736x/a.jpg'), 'https://i.pinimg.com/736x/a.jpg');
  assert.equal(sanitizeKeywordWireUrl('//www.pinterest.co.uk/chef/board/', { allowRelative: true }), 'https://www.pinterest.co.uk/chef/board/');
  assert.equal(sanitizeKeywordWireUrl('//evil.example.com/xss.jpg'), '');
  assert.equal(sanitizeKeywordWireUrl('//pinterest.co.evil.io/x'), '');
  assert.equal(sanitizeKeywordWireUrl('/\\evil.example.com/x', { allowRelative: true }), '');
  assert.equal(sanitizeKeywordWireUrl('java&#x09;script:alert(1)'), '');
  assert.equal(sanitizeKeywordWireUrl('https://example.com/"onclick=alert(1)'), '');
  assert.equal(sanitizeKeywordWireUrl('/ideas/matcha/123/', { allowRelative: true }), '/ideas/matcha/123/');

  const xssCtrl = 'java&#x09;script:alert(1)';
  const evilProto = '//evil.example.com/xss.png';
  const goodCdn = '//i.pinimg.com/736x/good.jpg';

  // 2. serp-dossier-service + displaced-and-tombstones: strips control-char URLs and unsafe visual_annotations object url/link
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
  const pinsOut = await getKeywordPins(serpXssSql, 77, { workspaceId: 1 });
  assert.equal(pinsOut[0].image_url, 'https://i.pinimg.com/736x/good.jpg');
  assert.equal(pinsOut[0].destination_url, '');
  assert.equal(pinsOut[0].visual_annotations[0].url, undefined);
  assert.equal(pinsOut[0].visual_annotations[0].link, '/ideas/ok/1/');
  assert.equal(pinsOut[0].metadata.pinner.image_small_url, undefined);

  const dispOut = await getKeywordDisplacedPins(serpXssSql, 77, { workspaceId: 1 });
  assert.equal(dispOut.pins[0].image_url, 'https://i.pinimg.com/736x/good.jpg');
  assert.equal(dispOut.pins[0].annotations[0].url, undefined);
  assert.equal(dispOut.pins[0].annotations[0].link, '/ideas/ok/2/');

  // 3. folders-crossover-pins (via buildFolderCrossoverMatrix): sanitizes image_url, destination_url & visual_annotations[]
  const crossoverOut = await buildFolderCrossoverMatrix({
    sql: createMockSql(() => []),
    folder: { id: 10, name: 'Test', workspace_id: 1, created_at: new Date().toISOString() },
    folderKeywords: [{ id: 1, keyword: 'matcha' }],
    totalKeywords: 1,
    pinRows: [{
      pin_id: '900000000102', title: 'Pin &amp; Co', image_url: evilProto, destination_url: xssCtrl,
      domain: 'example.com', save_count: 200, daily_save_velocity: 10,
      rankings: [{ keyword_id: 1, keyword: 'matcha', rank_position: 1, is_displaced: false }],
      visual_annotations: [{ name: 'Matcha', url: xssCtrl, link: '/ideas/matcha/1/' }]
    }],
    displacedRows: [],
    capsuleRows: [],
    repinWindowRows: []
  });
  assert.equal(crossoverOut.all_pins[0].image_url, '');
  assert.equal(crossoverOut.all_pins[0].destination_url, '');
  assert.equal(crossoverOut.all_pins[0].visual_annotations[0].url, undefined);
  assert.equal(crossoverOut.all_pins[0].visual_annotations[0].link, '/ideas/matcha/1/');

  // 4. folders-read (getFolder) & folders-pruning (pruneFolderPins dry-run)
  const folderReadSql = createMockSql((q) => {
    if (/FROM keyword_folders f/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
    if (/top_pin_image/i.test(q)) {
      return [{ folder_item_id: 1, folder_id: 10, keyword_id: 5, keyword: 'tea &amp; cake', top_pin_title: 'Top &amp; Tea', top_pin_image: evilProto }];
    }
    if (/FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
    if (/FROM keyword_folder_items i/i.test(q)) {
      return [{ keyword_id: 5, pin_id: '900000000103', title: 'Prune &amp; Pin', image_url: xssCtrl, save_count: 0, repin_count: 0, daily_save_velocity: 0 }];
    }
    return [];
  });
  const folderDetail = await getFolder(folderReadSql, 10, { workspaceId: 1 });
  assert.equal(folderDetail.items[0].keyword, 'tea & cake');
  assert.equal(folderDetail.items[0].top_pin_title, 'Top & Tea');
  assert.equal(folderDetail.items[0].top_pin_image, '');

  const pruneDry = await pruneFolderPins(folderReadSql, 10, { dry_run: true, max_saves: 10 }, { workspaceId: 1 });
  assert.equal(pruneDry.sample_pins[0].title, 'Prune & Pin');
  assert.equal(pruneDry.sample_pins[0].image_url, '');

  // 5. serp-visual-lens (fetchVisualSearchLens): sanitizes DB cache hit AND subsequent L1 cache hit
  const lensSql = createMockSql((q) => {
    if (/FROM pin_visual_search_cache/i.test(q)) {
      return [{
        matches: [{ pin_id: '900000000104', title: 'Lens &amp; Match', image_url: evilProto, destination_url: xssCtrl }],
        updated_at: new Date().toISOString()
      }];
    }
    if (/FROM universal_master_pins/i.test(q)) {
      return [{ pin_id: '900000000199', title: 'Seed &amp; Pin', image_url: xssCtrl, domain: 'example.com', save_count: 50 }];
    }
    return [];
  });
  const lensDbHit = await fetchVisualSearchLens(lensSql, '900000000199', null, null);
  assert.equal(lensDbHit.seed_pin.title, 'Seed & Pin');
  assert.equal(lensDbHit.seed_pin.image_url, null);
  assert.equal(lensDbHit.matches[0].title, 'Lens & Match');
  assert.equal(lensDbHit.matches[0].image_url, '');
  assert.equal(lensDbHit.matches[0].destination_url, '');
  const lensL1Hit = await fetchVisualSearchLens(lensSql, '900000000199', null, null);
  assert.equal(lensL1Hit.seed_pin.image_url, null);
  assert.equal(lensL1Hit.matches[0].image_url, '');

  // 6. expansion-engine (listKeywordExpansions): sanitizes idea_url, image_url & metadata URL keys
  const expReadSql = createMockSql(() => [{
    id: 1, display_label: 'Iced &amp; Matcha', idea_url: evilProto, image_url: goodCdn,
    metadata: { board_url: '/ideas/matcha/1/', url: '/rel/not-allowed', link: xssCtrl, idea_url: '/\\evil', image_url: evilProto, thumbnail_url: goodCdn }
  }, {
    id: 2, display_label: 'Hot Matcha', idea_url: '/ideas/hot-matcha/2/', image_url: xssCtrl, metadata: {}
  }]);
  const expRows = await listKeywordExpansions(expReadSql, { workspaceId: 1 });
  assert.equal(expRows[0].display_label, 'Iced & Matcha');
  assert.equal(expRows[0].idea_url, null);
  assert.equal(expRows[0].image_url, 'https://i.pinimg.com/736x/good.jpg');
  assert.equal(expRows[0].metadata.board_url, '/ideas/matcha/1/');
  assert.equal(expRows[0].metadata.url, undefined);
  assert.equal(expRows[0].metadata.link, undefined);
  assert.equal(expRows[0].metadata.idea_url, undefined);
  assert.equal(expRows[0].metadata.image_url, undefined);
  assert.equal(expRows[0].metadata.thumbnail_url, 'https://i.pinimg.com/736x/good.jpg');
  assert.equal(expRows[1].idea_url, '/ideas/hot-matcha/2/');
  assert.equal(expRows[1].image_url, null);

  // 7. unified pin dossier (fetchUniversalPinDossier): rejects //evil.example.com/board/ & preserves https://i.pinimg.com/... and //www.pinterest.com/chef/board/
  const makeProtoDossierSql = (boardUrlVal) => createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/FROM universal_master_pins/i.test(q)) {
      return [{ pin_id: '900111222444', title: 'Proto Test', image_url: 'https://i.pinimg.com/736x/good.jpg', destination_url: evilProto, creator_username: '', metadata: { board_url: boardUrlVal } }];
    }
    return [];
  });
  const dProtoEvil = await fetchUniversalPinDossier({ sql: makeProtoDossierSql(evilProto), pinId: '900111222444', workspaceId: 1, focusedKeywordId: 77 });
  assert.equal(dProtoEvil.creative.image_url, 'https://i.pinimg.com/736x/good.jpg');
  assert.equal(dProtoEvil.creative.destination_url, '');
  assert.equal(dProtoEvil.creative.board_url, null);
  const dProtoOk = await fetchUniversalPinDossier({ sql: makeProtoDossierSql('//www.pinterest.com/chef/board/'), pinId: '900111222444', workspaceId: 1, focusedKeywordId: 77 });
  assert.equal(dProtoOk.creative.board_url, 'https://www.pinterest.com/chef/board/');

  // 8. #82 Regression: listKeywords & getKeywordSERPComparison sanitize keyword.metadata, top_pin_image, top_pin_title & popular_pins
  const kwMetaXssSql = createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH paged_keywords/i.test(q)) {
      return [{
        id: 91, keyword: 'autumn recipes', top_pin_title: 'Pie &amp; Cider', top_pin_image: evilProto,
        metadata: { image_url: xssCtrl, url: evilProto, thumbnail_url: 'javascript:alert(1)', safe_img: 'ok' }
      }];
    }
    return [];
  });
  const listSan = await listKeywords(kwMetaXssSql, { workspaceId: 1 });
  assert.equal(listSan[0].top_pin_title, 'Pie & Cider');
  assert.equal(listSan[0].top_pin_image, '');
  assert.equal(listSan[0].metadata.image_url, undefined);
  assert.equal(listSan[0].metadata.url, undefined);
  assert.equal(listSan[0].metadata.thumbnail_url, undefined);

  const cmpSan = await getKeywordSERPComparison(kwMetaXssSql, 91, {
    id: 91, keyword: 'autumn recipes', top_pin_title: 'Soup &amp; Bread', top_pin_image: xssCtrl,
    popular_pins: [{ title: 'Pop &amp; Soup', image_url: xssCtrl, link: 'javascript:alert(1)' }],
    metadata: { image_url: xssCtrl, url: evilProto, last_dropped_pins: [{ image_url: evilProto, destination_url: xssCtrl }] }
  }, { workspaceId: 1 });
  const cmpJson = JSON.stringify(cmpSan);
  assert.equal(/javascript:|evil\.example\.com/i.test(cmpJson), false, `SERP comparison must emit 0 dangerous URLs, got: ${cmpJson}`);
  assert.equal(cmpSan.keyword.top_pin_title, 'Soup & Bread');
  assert.equal(cmpSan.keyword.top_pin_image, '');

  // 9. #82 Regression: trends_cache.payload, ideas_pivots.url/id, related-interests link, collage_images & popular_pins (cached + live)
  clearInterestVolumeCaches();
  const cachedTrendsSql = createMockSql((q) => {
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
    if (/SELECT id, popular_pins FROM tracked_keywords/i.test(q)) {
      return [{ id: 91, popular_pins: [{ pin_id: '123456789012', title: 'Cached &amp; Pin', image_url: xssCtrl, link: 'javascript:alert(1)' }] }];
    }
    return [];
  });
  const trCached = await fetchPinterestTrends('xss trend', 'US', false, { sql: cachedTrendsSql });
  assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(trCached)), false);
  assert.equal(trCached.ideas_pivots[0].url, '');
  assert.equal(trCached.ideas_pivots[0].id, '');
  assert.deepEqual(trCached.collage_images, ['https://i.pinimg.com/736x/good.jpg']);

  const popCached = await withMockedGlobalFetch(
    async () => new Response(JSON.stringify({ 'xss trend': [xssCtrl, goodCdn] }), { status: 200, headers: { 'content-type': 'application/json' } }),
    () => fetchPinterestTrendsPopularPins(cachedTrendsSql, 'xss trend', 'US', false)
  );
  assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(popCached)), false);
  assert.equal(popCached.popular_pins[0].image_url, '');
  assert.deepEqual(popCached.collage_images, ['https://i.pinimg.com/736x/good.jpg']);

  const popLive = await withMockedGlobalFetch(
    async (url) => {
      if (String(url).includes('BaseSearchResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: {
              results: [
                { type: 'pin', id: '999000111222', title: 'Bad Img', images: { '736x': { url: xssCtrl } }, link: 'https://example.com' },
                { type: 'pin', id: '999000111223', title: 'Good Img', images: { '736x': { url: goodCdn } }, link: xssCtrl }
              ]
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ 'live xss': [evilProto, goodCdn] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => fetchPinterestTrendsPopularPins(null, 'live xss', 'US', true)
  );
  assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(popLive)), false);
  assert.equal(popLive.popular_pins.length, 1);
  assert.equal(popLive.popular_pins[0].image_url, 'https://i.pinimg.com/736x/good.jpg');

  clearInterestVolumeCaches();
  const relIntOut = await withMockedGlobalFetch(
    async () => new Response(JSON.stringify({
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
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
    () => fetchKeywordRelatedInterests('matcha', 'both', { force: true })
  );
  assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(relIntOut)), false);
  const goodAdd = relIntOut.additions.find((a) => a.annotation === 'Iced Matcha');
  assert.equal(goodAdd?.link, 'https://www.pinterest.com/ideas/iced-matcha/779/');
}
