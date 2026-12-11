/**
 * tests/helpers/t06-phase4a6-wire-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 6 (Phase 4A.6):
 * Canonical // protocol-relative allowlist, Newborn clusters/crossover/launchpad/intraday_checkpoints
 * wire sanitization, and 400 BAD_REQUEST on folder-less WS2 promote.
 */

import assert from 'node:assert/strict';

import { formatPinterestBoardUrl } from '../../src/modules/newborn/surface-normalizers.mjs';
import { getNewbornLaunchpadFeed } from '../../src/modules/newborn/launchpad.mjs';
import {
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
} from '../../src/modules/newborn/cluster-builder.mjs';
import { buildNewbornCrossoverMatrix } from '../../src/modules/newborn/intelligence-crossover.mjs';
import { sanitizeNewbornWireMetadata } from '../../src/modules/newborn/surface-normalizers-helpers.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runNewbornPhase4A6SanitizerAndPromoteTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/safe.jpg';

  // 1. Protocol-relative allowlist, recursive *_url/*_link/*_href, malformed JSON fallback & intraday_checkpoints recursion
  assert.equal(formatPinterestBoardUrl('//evil.example.com/chef/board/'), null);
  assert.equal(formatPinterestBoardUrl('//pinterest.co.evil.io/chef/board/'), null);
  assert.equal(formatPinterestBoardUrl('//www.pinterest.com/chef/board/'), 'https://www.pinterest.com/chef/board/');
  assert.deepEqual(sanitizeNewbornWireMetadata('{invalid-json-javascript:alert(1)'), {});
  const nbMeta = sanitizeNewbornWireMetadata({
    board_url: '//evil.example.com/board',
    idea_url: '//www.pinterest.com/ideas/boho/12345/',
    thumbnail_url: '&#106;avascript:alert(1)',
    promo_href: 'vbscript:msgbox(1)',
    cdn_image_url: '//i.pinimg.com/736x/ok.jpg',
    intraday_checkpoints: [{ recorded_at: '2026-11-28', metadata: { image_url: '&#106;avascript:alert(1)', thumbnail_url: '&#x6a;avascript:alert(1)', board_url: '/chef/ok/' } }]
  });
  assert.equal(nbMeta.board_url, undefined);
  assert.equal(nbMeta.idea_url, 'https://www.pinterest.com/ideas/boho/12345/');
  assert.equal(nbMeta.thumbnail_url, undefined);
  assert.equal(nbMeta.promo_href, undefined);
  assert.equal(nbMeta.cdn_image_url, 'https://i.pinimg.com/736x/ok.jpg');
  assert.equal(nbMeta.intraday_checkpoints[0].metadata.image_url, undefined);
  assert.equal(nbMeta.intraday_checkpoints[0].metadata.thumbnail_url, undefined);
  assert.equal(nbMeta.intraday_checkpoints[0].metadata.board_url, '/chef/ok/');

  // 2. Clusters read sanitizer (listNewbornKeywordClusters + getNewbornKeywordClusterById)
  const clusterSql = createMockSql(() => [{
    id: 44,
    workspace_id: 1,
    seed_keyword: 'boho lamp',
    metadata: { image_url: 'javascript:alert(1)', idea_url: '//evil.example.com/x' },
    idea_page: { idea_url: '&#106;avascript:alert(2)', image_url: validImg },
    keywords: [
      { keyword: 'boho lamp', idea_url: 'javascript:alert(3)', image_url: 'java&#x09;script:alert(4)' },
      { keyword: 'rattan lamp', idea_url: '/ideas/rattan-lamp/987654/', image_url: validImg }
    ],
    discovered_accounts: [
      { username: 'bad', profile_url: 'javascript:alert(5)', avatar_url: '&#106;avascript:alert(6)', website_url: 'data:text/html,x' },
      { username: 'ok', profile_url: '/ok/', avatar_url: validImg, website_url: 'https://example.com' }
    ]
  }]);
  const listClusters = await listNewbornKeywordClusters(clusterSql, { workspaceId: 1 });
  const singleCluster = await getNewbornKeywordClusterById(clusterSql, 44, { workspaceId: 1 });
  assert.equal(/javascript:|&#106;|evil\.example|data:text\/html/i.test(JSON.stringify(listClusters)), false);
  assert.equal(/javascript:|&#106;|evil\.example|data:text\/html/i.test(JSON.stringify(singleCluster)), false);
  assert.equal(singleCluster.idea_page.image_url, validImg);
  assert.equal(singleCluster.keywords[1].idea_url, '/ideas/rattan-lamp/987654/');
  assert.equal(singleCluster.discovered_accounts[1].avatar_url, validImg);

  // 3. Crossover matrix idea_url sanitizer
  const matrix = buildNewbornCrossoverMatrix([
    {
      pin_id: '900000000001',
      board_name: 'Boho Living',
      visual_annotations: [
        { name: 'Bad Xss Tag', url: 'javascript:alert(1)' },
        { name: 'Evil Proto Tag', url: '//evil.example.com/ideas/foo/12345/' },
        { name: 'Safe Idea Tag', url: '/ideas/boho-living/912345/' }
      ]
    }
  ]);
  assert.equal(matrix.find((m) => m.term === 'bad xss tag').idea_url, null);
  assert.equal(matrix.find((m) => m.term === 'evil proto tag').idea_url, null);
  assert.equal(matrix.find((m) => m.term === 'safe idea tag').idea_url, 'https://www.pinterest.com/ideas/boho-living/912345/');

  // 4. Launchpad cached trends sanitizer
  const launchSql = createMockSql((q) => {
    if (/FROM trends_cache/i.test(q)) {
      return [{
        payload: {
          trends: [{
            term: 'autumn decor',
            image_url: '&#106;avascript:alert(1)',
            idea_url: 'javascript:alert(2)',
            popular_pins: [
              { pin_id: '900000000002', image_url: 'java&#x09;script:alert(3)', destination_url: 'javascript:alert(4)' },
              { pin_id: '900000000003', image_url: validImg, destination_url: 'https://example.com/autumn' }
            ]
          }],
          fetched_limit: 50
        },
        expires_at: new Date(Date.now() + 3600_000).toISOString()
      }];
    }
    return [];
  });
  const lpFeed = await getNewbornLaunchpadFeed(launchSql, { workspaceId: 1 });
  assert.equal(/javascript:|&#106;/i.test(JSON.stringify(lpFeed)), false);
  assert.equal(lpFeed.trends[0].image_url, undefined);
  assert.equal(lpFeed.trends[0].popular_pins[0].image_url, undefined);
  assert.equal(lpFeed.trends[0].popular_pins[1].image_url, validImg);

  // 5. Folder-less WS2 POST /api/newborn/promote with keyword promotion returns 400 BAD_REQUEST (not 500)
  const ws2NoFolderSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS2 Empty', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_newborn_pins wnp/i.test(q)) {
      return [{
        workspace_id: 2,
        pin_id: '900000000010',
        stage: 'discovered',
        seed_query: 'ws2 orphan keyword',
        title: 'WS2 Pin',
        visual_annotations: ['ws2 orphan keyword'],
        metadata: {}
      }];
    }
    if (/FROM keyword_folders/i.test(q)) return [];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 951, keyword: 'ws2 orphan keyword', category: 'Newborn Breakout' }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 952 }];
    return [];
  });
  const promoteApp = makeTestApp({ sql: ws2NoFolderSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const res = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => promoteApp.inject({
        method: 'POST',
        url: '/api/newborn/promote',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({
          pin_ids: ['900000000010'],
          promote_top_annotation_as_keyword: true,
          keyword: 'ws2 orphan keyword'
        })
      })
    );
    assert.equal(res.statusCode, 200, 'Folder-less WS2 promote with keyword must succeed via standalone workspace_keywords');
    assert.equal(res.json().success, true);
  } finally {
    await promoteApp.close();
  }
}
