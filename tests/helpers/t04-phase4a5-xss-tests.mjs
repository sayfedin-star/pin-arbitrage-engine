/**
 * tests/helpers/t04-phase4a5-xss-tests.mjs
 *
 * Suite 04: POST /api/pins/:pin_id/sync PinResource/get PRIMARY + SSR fallback,
 * and Phase 4A.5 P2-2 XSS URL sanitization across pin dossier and related-pin boundaries.
 */

import assert from 'node:assert/strict';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { formatPin, sanitizeDestinationUrl } from '../../src/core/pinterest/pins.mjs';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import { globalPidgetsCircuitBreaker } from '../../src/core/pinterest/client.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import {
  decodeSafeOptionalUrl,
  sanitizeWireUrlOrRelativePath,
  sanitizeDossierSnapMeta
} from '../../src/modules/pins/dossier-normalizers.mjs';
import { assertPinVisibleWithAnchor } from '../../src/modules/workspaces/ownership-sql.mjs';
import { buildPinCategoryRows } from '../../src/modules/pins/dossier-taxonomy.mjs';
import {
  TEST_API_KEY,
  loadFixtureText,
  createMockSql,
  createMockFetchRouter,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

function resetAllPinBreakers() {
  globalPinterestCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  globalTrendsCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
  globalPinterestAimdController.reset();
}

export async function runPinSyncPrimaryResourceTests() {
  const htmlFixture = await loadFixtureText('pin-ssr-page.html');
  const makeSyncSql = (pinId) => createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    if (q.includes('INSERT INTO universal_master_pins')) return [{ pin_id: pinId, is_inserted: false }];
    if (q.includes('FROM universal_master_pins')) {
      return [{ pin_id: pinId, title: 'Synced Pin', save_count: 410, repin_count: 64, is_hydrated: true, visual_annotations: ['Garlic Pasta'], metadata: {} }];
    }
    return [];
  });

  try {
    resetAllPinBreakers();

    // Case 1: PinResource/get returns explicit metrics -> 1 request only, SSR HTML skipped completely
    const appPrimary = await createPooledTestApp({ sql: makeSyncSql('123456789012345678') });
    try {
      const mockPrimaryFetch = createMockFetchRouter([{
        match: /PinResource\/get/i,
        json: {
          resource_response: {
            data: {
              id: '123456789012345678',
              title: 'Primary PinResource Pasta',
              repin_count: 64,
              created_at: 'Mon, 02 Nov 2026 12:00:00 +0000',
              aggregated_pin_data: { aggregated_stats: { saves: 410 } },
              pinner: { username: 'pastachef' },
              pin_join: { visual_annotation: ['Garlic Pasta'] }
            }
          }
        }
      }]);
      await withMockedGlobalFetch(mockPrimaryFetch, async () => {
        const syncRes = await appPrimary.inject({
          method: 'POST', url: '/api/pins/123456789012345678/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
        });
        assert.equal(syncRes.statusCode, 200);
        assert.equal(syncRes.json().synced, true);
      });
      assert.ok(mockPrimaryFetch.requests.some((r) => /PinResource\/get/i.test(r.url)), 'POST /api/pins/:id/sync must call PinResource/get');
      assert.ok(mockPrimaryFetch.requests.some((r) => /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i.test(r.url)), 'POST /api/pins/:id/sync must run Pidgets in parallel');
      assert.equal(
        mockPrimaryFetch.requests.some((r) => /\/pin\/123456789012345678\/?$/i.test(r.url)),
        false,
        'SSR HTML must be skipped when PinResource/get already returns explicit metrics'
      );
    } finally {
      await appPrimary.close();
    }

    // Case 2: PinResource/get lacks explicit metrics -> PinResource runs FIRST, SSR HTML runs strictly as fallback
    const appFallback = await createPooledTestApp({ sql: makeSyncSql('223456789012345678') });
    try {
      const mockFallbackFetch = createMockFetchRouter([
        {
          match: /PinResource\/get/i,
          json: {
            resource_response: {
              data: {
                id: '223456789012345678',
                title: 'Structural Only Pin',
                aggregated_pin_data: {},
                pinner: { username: 'structchef' },
                pin_join: { annotations_with_links: { 'Garlic Pasta': '/ideas/garlic-pasta/912345678/' } }
              }
            }
          }
        },
        {
          match: /\/pin\/223456789012345678\/?$/i,
          contentType: 'text/html; charset=utf-8',
          text: htmlFixture.replaceAll('70437491132581', '223456789012345678')
        }
      ]);
      await withMockedGlobalFetch(mockFallbackFetch, async () => {
        const syncRes = await appFallback.inject({
          method: 'POST', url: '/api/pins/223456789012345678/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
        });
        assert.equal(syncRes.statusCode, 200);
        assert.equal(syncRes.json().synced, true);
      });
      assert.ok(mockFallbackFetch.requests.length >= 2, 'Missing explicit metrics must trigger SSR HTML fallback');
      const pinResIdx = mockFallbackFetch.requests.findIndex((r) => /PinResource\/get/i.test(r.url));
      const ssrIdx = mockFallbackFetch.requests.findIndex((r) => /\/pin\/223456789012345678\/?$/i.test(r.url));
      assert.ok(pinResIdx >= 0, 'PinResource/get must execute');
      assert.ok(ssrIdx > pinResIdx, 'SSR HTML must execute AFTER PinResource/get as fallback');
    } finally {
      await appFallback.close();
    }

    // Phase 4A.1 P0-2 & P2-2: ingest-normalizer URL sanitization, urls-global-saves decode-first, and idx_ump_creator_clean alignment
    const xssIngestSql = createMockSql(() => []);
    await ingestPinsBatch(xssIngestSql, [
      { pin_id: '555666777888991', title: 'Safe Entity URL', destination_url: 'https://example.com/recipe?a=1&amp;b=2', save_count: 10 },
      { pin_id: '555666777888992', title: 'Encoded XSS URL', destination_url: '&#106;avascript:alert(1)', save_count: 10 }
    ], { pillar: 'creator' });
    const xssUmpCall = xssIngestSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    const xssRows = JSON.parse(String(xssUmpCall.values[0]));
    assert.equal(xssRows.find((r) => r.pin_id === '555666777888991').destination_url, 'https://example.com/recipe?a=1&b=2');
    assert.equal(xssRows.find((r) => r.pin_id === '555666777888992').destination_url, null, 'Encoded javascript: URI must be rejected as null by ingest-normalizer');

    const urlSavesApp = await createPooledTestApp({ sql: createMockSql(() => []) });
    try {
      const badGet = await urlSavesApp.inject({
        method: 'GET',
        url: '/api/urls/global-saves?url=' + encodeURIComponent('&#106;avascript:alert(1)'),
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(badGet.statusCode, 400, 'GET /api/urls/global-saves must reject entity-encoded javascript: URI');

      const badBatch = await urlSavesApp.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { urls: ['&#106;avascript:alert(1)'] }
      });
      assert.equal(badBatch.statusCode, 200);
      assert.equal(badBatch.json().total, 0, 'POST /api/urls/batch-global-saves must drop entity-encoded javascript: URIs');
    } finally {
      await urlSavesApp.close();
    }

    // P2-2: dossier-reader.mjs creator lookup uses REPLACE(COALESCE(creator_username, ''), '@', '')
    const dossierSql = createMockSql((q) => {
      if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
        return [{ pin_id: '555666777888991', title: 'Test', creator_username: '@chef_clean', save_count: 10 }];
      }
      return [];
    });
    await fetchUniversalPinDossier({ sql: dossierSql, pinId: '555666777888991', workspaceId: 1 });
    const creatorJoinCall = dossierSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'));
    assert.ok(
      creatorJoinCall?.sql.includes("TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', ''))"),
      'dossier-reader.mjs must use idx_ump_creator_clean expression'
    );
  } finally {
    resetAllPinBreakers();
  }
}

export async function runPhase4A5PinXssSanitizationTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-pin.jpg';
  const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/chef.jpg';
  const validBoard = '/chef/board/';
  const validIdea = '/ideas/safe-tag/9876543/';

  // Direct helper coverage
  for (const bad of ['javascript:alert(1)', '&#106;avascript:alert(1)', 'java&#x09;script:alert(1)']) {
    assert.equal(decodeSafeOptionalUrl(bad), null);
  }
  assert.equal(decodeSafeOptionalUrl(validImg), validImg);
  for (const bad of ['java&#x09;script:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:msgbox(1)', '/\\evil.com/x']) {
    assert.equal(sanitizeWireUrlOrRelativePath(bad), null);
  }
  assert.equal(sanitizeWireUrlOrRelativePath('//i.pinimg.com/736x/proto.jpg'), 'https://i.pinimg.com/736x/proto.jpg');
  assert.equal(sanitizeWireUrlOrRelativePath(validBoard), validBoard);
  assert.equal(sanitizeWireUrlOrRelativePath(validIdea), validIdea);

  const cleanedMeta = sanitizeDossierSnapMeta({
    pinner: { username: 'chef', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(1)', profile_url: '/chef/' },
    board_url: '&#106;avascript:alert(2)',
    board_cover_url: validImg
  });
  assert.deepEqual(
    [cleanedMeta.pinner.full_name, cleanedMeta.pinner.image_small_url, cleanedMeta.pinner.profile_url, cleanedMeta.board_url, cleanedMeta.board_cover_url],
    ['Chef & Co', undefined, '/chef/', undefined, validImg]
  );

  // End-to-end GET /api/pins/:pin_id with poisoned wire columns + metadata
  const xssDossierSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '777888999000111', title: 'Poisoned &amp; Pin',
        image_url: '&#106;avascript:alert(1)', destination_url: 'java&#x09;script:alert(2)',
        creator_username: 'chef', board_name: 'Chef &amp; Board', save_count: 120, repin_count: 30,
        visual_annotations: ['Boho &amp; Chic', 'Safe Tag'],
        metadata: {
          pinner: { username: 'chef', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(3)', avatar_url: '&#106;avascript:alert(4)', profile_url: 'javascript:alert(5)' },
          origin_pinner: { image_large_url: 'data:text/html,xss' },
          board_url: '&#106;avascript:alert(6)', board_cover_url: 'javascript:alert(7)', board_thumbnail_url: 'java&#x09;script:alert(8)',
          canonical_pin_url: 'javascript:alert(9)', seo_canonical_url: '&#106;avascript:alert(10)',
          video_url: 'javascript:alert(11)', utm_link: 'javascript:alert(12)', tracked_link: '&#106;avascript:alert(13)',
          annotations_with_links: [
            { name: 'Boho &amp; Chic', url: 'javascript:alert(14)', idea_id: '12345' },
            { name: 'Safe Tag', url: validIdea, idea_id: '9876543' }
          ]
        }
      }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{ id: 91, username: 'chef', display_name: 'Chef &amp; Co', avatar_url: '&#106;avascript:alert(15)', website_url: 'javascript:alert(16)', is_active: true, metadata: { website_url: 'javascript:alert(16)', image_url: validImg } }];
    }
    if (q.includes('WITH ws_serp AS')) {
      return [{ serp_json: [{ keyword_id: 5, keyword_name: 'boho decor', rank_position: 3, crawled_at: '2026-11-28T10:00:00Z' }], campaigns_json: [], newborn_json: null }];
    }
    if (q.includes('FROM pins_daily_metrics')) {
      return [{ snapshot_date: '2026-11-28', save_count: 120, repin_count: 30, metadata: { image_url: 'javascript:alert(18)' } }];
    }
    return [];
  });

  const xssApp = await createPooledTestApp({ sql: xssDossierSql });
  try {
    const res = await xssApp.inject({ method: 'GET', url: '/api/pins/777888999000111', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(body)), false, 'Pin dossier wire JSON must contain 0 dangerous URL schemes');
    assert.equal(body.creative.image_url, '');
    assert.equal(body.creative.destination_url, '');
    assert.equal(body.creative.tracked_link, null);
    assert.equal(body.creative.board_url, 'https://www.pinterest.com/chef/chef-board/', 'Poisoned board_url must be stripped and safely fall back to canonical Pinterest board URL');
    assert.equal(body.creative.metadata, undefined, 'Raw metadata must be stripped from canonical dossier wire payload');
    assert.equal(body.creator_summary.avatar_url, null);
    assert.equal(body.creator_summary.website_url, null);
    const bohoAnn = body.creative.visual_annotations_detailed.find((a) => a.name === 'Boho & Chic');
    const safeAnn = body.creative.visual_annotations_detailed.find((a) => a.name === 'Safe Tag');
    assert.equal(bohoAnn.url, undefined);
    assert.equal(safeAnn.url, 'https://www.pinterest.com/ideas/safe-tag/9876543/');
  } finally {
    await xssApp.close();
  }

  // Safe URLs remain intact end-to-end
  const safeDossierSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{
        pin_id: '777888999000222', title: 'Safe Pin', image_url: validImg, destination_url: 'https://example.com/recipe',
        creator_username: 'chef', board_name: 'Board', save_count: 50,
        metadata: { pinner: { username: 'chef', image_small_url: validAvatar, profile_url: '/chef/' }, board_url: validBoard, board_cover_url: validImg, board_thumbnail_url: validImg }
      }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{ id: 92, username: 'chef', display_name: 'Chef', avatar_url: validAvatar, website_url: 'https://chef.example.com', is_active: true }];
    }
    return [];
  });
  const safeApp = await createPooledTestApp({ sql: safeDossierSql });
  try {
    const res = await safeApp.inject({ method: 'GET', url: '/api/pins/777888999000222', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.creative.image_url, validImg);
    assert.equal(body.creative.board_url, 'https://www.pinterest.com/chef/board/');
    assert.equal(body.creator_summary.avatar_url, validAvatar);
    assert.equal(body.creator_summary.website_url, 'https://chef.example.com');
    assert.equal(body.creator_summary.website_domain, 'chef.example.com');
  } finally {
    await safeApp.close();
  }

  // Phase 4A.6 + 4A.8 P2-8: destination_url rejects /relative paths while sanitizeWireUrlOrRelativePath preserves safe /chef/board/
  for (const [input, expectedDest, expectedWire] of [
    ['/chef/board/', '', '/chef/board/'],
    ['/chef\\evil.com', '', null],
    ['foo.bar:payload', '', null],
    ['//i.pinimg.com/736x/ok.jpg', 'https://i.pinimg.com/736x/ok.jpg', 'https://i.pinimg.com/736x/ok.jpg'],
    ['//evil.example.com/xss', '', null],
    ['//pinterest.co.evil.io/x', '', null]
  ]) {
    assert.equal(sanitizeDestinationUrl(input), expectedDest);
    assert.equal(sanitizeWireUrlOrRelativePath(input), expectedWire);
  }

  assert.equal(formatPin({ id: '777888999000333', image_url: '//i.pinimg.com/736x/ok.jpg' }).image_url, 'https://i.pinimg.com/736x/ok.jpg');
  assert.equal(formatPin({ id: '777888999000334', image_url: '//evil.example.com/xss.jpg' }).image_url, '');
  assert.equal(formatPin({ id: '777888999000335', image_url: '//pinterest.co.evil.io/xss.jpg' }).image_url, '');

  const metaWithCheckpoints = sanitizeDossierSnapMeta({
    discovery_board_url: '//evil.example.com/board',
    pin_board_url: '/chef/dinner/',
    idea_url: 'javascript:alert(1)',
    thumbnail_url: '&#106;avascript:alert(1)',
    custom_href: 'vbscript:msgbox(1)',
    intraday_checkpoints: [
      { recorded_at: '2026-11-28T10:00:00Z', metadata: { image_url: '&#106;avascript:alert(1)', thumbnail_url: '&#x6a;avascript:alert(1)', board_url: '/chef/ok/' } }
    ]
  });
  for (const k of ['discovery_board_url', 'idea_url', 'thumbnail_url', 'custom_href']) {
    assert.equal(metaWithCheckpoints[k], undefined);
  }
  assert.equal(metaWithCheckpoints.pin_board_url, '/chef/dinner/');
  assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.image_url, undefined);
  assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.thumbnail_url, undefined);
  assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.board_url, '/chef/ok/');

  const catRows = buildPinCategoryRows({
    visualAnnotations: ['boho decor', 'boho'],
    detailedAnnotations: [
      { name: 'boho decor', url: '&#106;avascript:alert(1)' },
      { name: 'boho', url: '/ideas/boho\\evil/' }
    ]
  });
  assert.equal(/javascript:|\\/i.test(JSON.stringify(catRows)), false);
  assert.equal(catRows.find((r) => r.term === 'boho decor')?.idea_url, 'https://www.pinterest.com/ideas/boho-decor/');

  // V6 symmetric ownership branches in ownership-sql.mjs & dossier-reader.mjs
  const ws1DossierSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
      return [{ pin_id: '777888999000444', title: 'WS1 Ungrouped Pin', save_count: 10 }];
    }
    return [];
  });
  await assertPinVisibleWithAnchor(ws1DossierSql, '777888999000444', 1);
  const pinWsCte = ws1DossierSql.calls.find((c) => c.sql.includes('WITH visible_links'))?.sql || '';
  for (const pat of [/FROM keyword_serp_positions ksp/i, /workspace_watchlist ww_c/i, /FROM candidate_graph_nodes cgn/i]) {
    assert.match(pinWsCte, pat);
  }
  assert.equal(/keyword_serp_promoted_pins/i.test(pinWsCte), false, 'Promoted ads must be decoupled from pin dossier ownership');

  await fetchUniversalPinDossier({ sql: ws1DossierSql, pinId: '777888999000444', workspaceId: 1 });
  const serpQuery = ws1DossierSql.calls.find((c) => c.sql.includes('FROM keyword_serp_positions ksp') && c.sql.includes('vacuum_opportunity_score'))?.sql || '';
  const cpQuery = ws1DossierSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'))?.sql || '';
  assert.match(serpQuery, /FROM workspace_keywords wk_ws/i);
  assert.match(cpQuery, /folder_competitor_items/i);
}
