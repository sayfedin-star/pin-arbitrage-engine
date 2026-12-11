/**
 * tests/helpers/t06-paused-and-phase4a5-tests.mjs
 *
 * Extracted behavioral tests for Suite 06 Part 5:
 * Metadata-paused Newborn folder 409 FOLDER_CRAWLING_PAUSED enforcement,
 * and Phase 4A.5 P2-2 Newborn wire-JSON URL sanitization across candidates,
 * inbox, and fetchNewbornCandidateAccounts.
 */

import assert from 'node:assert/strict';

import {
  extractPinAnnotationsDetailed,
  formatPinterestBoardUrl
} from '../../src/modules/newborn/surface-normalizers.mjs';
import {
  ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL,
  isCampaignFolderMetadataPaused,
  isNewbornFolderPaused
} from '../../src/lib/sql-guards.mjs';
import { fetchNewbornCandidateAccounts } from '../../src/modules/newborn/launchpad.mjs';
import {
  enqueueNewbornRun,
  createFleetBackedNewbornRun
} from '../../src/modules/newborn/run-queue.mjs';
import { formatNewbornWireItem } from '../../src/modules/newborn/provenance-sql-helpers.mjs';
import { assertNewbornFolderEnabled } from '../../src/routes/newborn-helpers.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runNewbornMetadataPausedFolderTests() {
  const filterSql = ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL('kf');
  assert.match(filterSql, /pause_newborn/i);
  assert.match(filterSql, /pause_crawlers/i);
  assert.match(filterSql, /block_fleet/i);
  assert.match(filterSql, /newborn_crawl_enabled/i);

  assert.equal(isCampaignFolderMetadataPaused({ status: 'active' }), false);
  assert.equal(isCampaignFolderMetadataPaused('{"pause_crawlers":true}'), true);
  assert.equal(isCampaignFolderMetadataPaused({ pause_newborn: true }), false);
  assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: '{"pause_newborn":true}' }), true);
  assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: { status: 'active' } }), false);
  assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: false, metadata: {} }), true);

  const pausedMetadatas = [
    { status: 'paused' },
    { status: 'archived' },
    { pause_crawlers: true },
    { block_fleet: true },
    { pause_newborn: true }
  ];

  for (const meta of pausedMetadatas) {
    assert.equal(
      isCampaignFolderMetadataPaused(meta),
      !meta.pause_newborn,
      `Unexpected campaign-wide metadata pause result for ${JSON.stringify(meta)}`
    );
    assert.equal(isNewbornFolderPaused({ newborn_crawl_enabled: true, metadata: meta }), true);

    const pausedSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 61,
          name: 'Paused Meta Folder',
          workspace_id: 2,
          serp_top_n: 20,
          serp_crawl_enabled: true,
          newborn_crawl_enabled: true,
          velocity_tracking_enabled: true,
          pin_graph_rules: {},
          metadata: meta
        }];
      }
      return [];
    });

    await assert.rejects(
      () => assertNewbornFolderEnabled(pausedSql, 61, 2),
      (err) => err?.status === 409 && err?.code === 'FOLDER_CRAWLING_PAUSED'
    );
    await assert.rejects(
      () => enqueueNewbornRun(pausedSql, { workspaceId: 2, folderId: 61, seedQueries: ['boho lamp'] }),
      (err) => err?.status === 409 && err?.code === 'FOLDER_CRAWLING_PAUSED'
    );

    let dials = 0;
    await withMockedGlobalFetch(
      async () => {
        dials++;
        return new Response(null, { status: 204 });
      },
      async () => {
        await assert.rejects(
          () => createFleetBackedNewbornRun(pausedSql, {
            workspaceId: 2,
            folderId: 61,
            seedQueries: ['boho lamp'],
            env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
          }),
          (err) => err?.status === 409 && err?.code === 'FOLDER_CRAWLING_PAUSED'
        );
      }
    );
    assert.equal(dials, 0, 'Metadata-paused fleet run must make 0 outbound HTTP dials');
    assert.equal(
      pausedSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)),
      false,
      `Metadata-paused folder (${JSON.stringify(meta)}) must insert 0 newborn_runs rows`
    );
  }

  // Route-level 409 verification across Newborn HTTP endpoints for metadata pause_newborn: true
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'fleet', newborn_settings: {}, pin_graph_rules: {} }];
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{ id: 88, workspace_id: 2, folder_id: 61, seed_keyword: 'boho lamp', keywords: [{ keyword: 'boho lamp' }] }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return [{
        id: 61,
        name: 'Paused Newborn',
        workspace_id: 2,
        serp_top_n: 20,
        serp_crawl_enabled: true,
        newborn_crawl_enabled: true,
        velocity_tracking_enabled: true,
        pin_graph_rules: {},
        metadata: { pause_newborn: true }
      }];
    }
    return [];
  });

  const app = makeTestApp({ sql: routeSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    let routeDials = 0;
    await withMockedGlobalFetch(
      async () => {
        routeDials++;
        return new Response(null, { status: 204 });
      },
      async () => {
        const headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };
        const cases = [
          ['/api/newborn/discover', { folder_id: 61, seed_queries: ['boho lamp'] }],
          ['/api/newborn/cluster/hunt', { cluster_id: 88 }],
          ['/api/newborn/fleet-dispatch', { folder_id: 61, mode: 'discovery' }]
        ];
        for (const [url, body] of cases) {
          const res = await app.inject({ method: 'POST', url, headers, payload: JSON.stringify(body) });
          assert.equal(res.statusCode, 409, `${url} must return 409 when folder metadata has pause_newborn: true`);
        }
        for (const retiredUrl of ['/api/newborn/snowball', '/api/newborn/auto-run']) {
          const retiredRes = await app.inject({ method: 'POST', url: retiredUrl, headers, payload: JSON.stringify({ folder_id: 61 }) });
          assert.equal(retiredRes.statusCode, 404, `Retired ${retiredUrl} must return 404`);
        }
      }
    );
    assert.equal(routeDials, 0, 'Metadata-paused routes must make 0 outbound HTTP calls');
    assert.equal(routeSql.calls.some((c) => /INSERT INTO newborn_runs/i.test(c.sql)), false);
  } finally {
    await app.close();
  }
}

export async function runNewbornPhase4A5WireSanitizerTests() {
  const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-newborn.jpg';
  const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/chef.jpg';

  assert.equal(formatPinterestBoardUrl('java&#x09;script:alert(1)'), null);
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
    workspace_id: 1,
    pin_id: '888111222333444',
    stage: 'discovered',
    title: 'Poison &amp; Newborn',
    description: 'Desc &amp; Text',
    alt_text: 'Cozy &amp; Bright',
    image_url: '&#106;avascript:alert(1)',
    destination_url: 'java&#x09;script:alert(2)',
    board_url: 'javascript:alert(3)',
    discovery_board_url: 'java&#x09;script:alert(4)',
    pin_board_url: '&#106;avascript:alert(5)',
    visual_annotations: [
      { name: 'Tag &amp; Bad', url: 'javascript:alert(6)' },
      { name: 'Tag Safe', url: '/ideas/tag-safe/123456/' }
    ],
    metadata: {
      image_url: 'javascript:alert(7)',
      avatar_url: '&#106;avascript:alert(8)',
      pinner_avatar_url: 'java&#x09;script:alert(9)',
      destination_url: 'javascript:alert(10)',
      board_url: '&#106;avascript:alert(11)',
      board_cover_url: 'javascript:alert(12)',
      board_thumbnail_url: '&#106;avascript:alert(13)',
      video_url: 'java&#x09;script:alert(14)',
      utm_link: 'javascript:alert(15)',
      tracked_link: '&#106;avascript:alert(16)',
      canonical_pin_url: 'javascript:alert(17)',
      seo_canonical_url: '&#106;avascript:alert(18)',
      profile_url: 'javascript:alert(19)',
      url: 'vbscript:msgbox(1)',
      pinner: { image_small_url: 'javascript:alert(20)' },
      domain_official_user: { avatar_url: '&#106;avascript:alert(21)', profile_url: 'javascript:alert(22)' },
      annotations_with_links: [
        { name: 'Meta Ann', url: 'javascript:alert(23)', link: 'vbscript:msgbox(2)' },
        { name: 'Good Meta Ann', url: '/ideas/good-meta/555555/' }
      ],
      rich_metadata: { url: 'javascript:alert(24)', favicon_link: '&#106;avascript:alert(25)', image_url: validImg },
      seo_related_interests: [
        { name: 'Bad Rel', url: 'javascript:alert(26)', image_url: 'data:text/html,xss' },
        { name: 'Good Rel', url: '/ideas/good-rel/666666/', image_url: validImg }
      ],
      canonical_pin: { entity_id: '123456789012', url: 'javascript:alert(27)' }
    }
  };
  const safeRow = {
    workspace_id: 1,
    pin_id: '888111222333555',
    stage: 'discovered',
    title: 'Safe Newborn',
    alt_text: 'Clean Alt',
    image_url: validImg,
    destination_url: 'https://example.com/ok',
    board_url: '/chef/dinner-recipes/',
    discovery_board_url: '/chef/dinner-recipes/',
    pin_board_url: '/chef/dinner-recipes/',
    visual_annotations: [{ name: 'Safe', url: '/ideas/safe/999999/' }],
    metadata: {
      image_url: validImg,
      avatar_url: validAvatar,
      board_url: '/chef/dinner-recipes/',
      board_cover_url: validImg
    }
  };

  const candSql = createMockSql((q) => {
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-11-18T00:00:00Z' }];
    if (/FROM universal_master_pins/i.test(q) && /first_discovered_pillar/i.test(q)) return [poisonedRow];
    if (/WITH ws_serp AS/i.test(q)) {
      return [{ serp_json: [], campaigns_json: [], newborn_json: { pin_id: poisonedRow.pin_id, stage: 'discovered' } }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 12, name: 'Inbox Folder', workspace_id: 1, metadata: {} }];
    }
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 2 }];
    if (/FILTER \(WHERE stage = 'discovered'\)/i.test(q)) {
      return [{ discovered: 2, watchlist: 0, promoted: 0, discarded: 0 }];
    }
    if (/FROM workspace_newborn_pins wnp/i.test(q) && /wnp\.pin_id =/i.test(q)) {
      return [poisonedRow];
    }
    if (/FROM workspace_newborn_pins wnp/i.test(q)) {
      return [poisonedRow, safeRow];
    }
    return [];
  });

  const app = makeTestApp({ sql: candSql });
  try {
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/newborn/candidates',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(listRes.statusCode, 200);
    const listBody = listRes.json();
    assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(listBody)), false, 'GET /api/newborn/candidates must contain 0 dangerous URL schemes');
    assert.equal(listBody.candidates[0].image_url, null);
    assert.equal(listBody.candidates[0].alt_text, 'Cozy & Bright');
    assert.equal(listBody.candidates[0].destination_url, null);
    assert.equal(listBody.candidates[0].metadata.image_url, undefined);
    assert.equal(listBody.candidates[0].metadata.avatar_url, undefined);
    assert.equal(listBody.candidates[0].metadata.pinner_avatar_url, undefined);
    assert.equal(listBody.candidates[0].metadata.board_url, undefined);
    assert.equal(listBody.candidates[0].metadata.board_cover_url, undefined);
    assert.equal(listBody.candidates[0].metadata.board_thumbnail_url, undefined);
    assert.equal(listBody.candidates[0].metadata.annotations_with_links[0].url, undefined);
    assert.equal(listBody.candidates[0].metadata.annotations_with_links[1].url, '/ideas/good-meta/555555/');
    assert.equal(listBody.candidates[0].metadata.rich_metadata.image_url, validImg);
    assert.equal(listBody.candidates[0].visual_annotations[0].url, undefined);
    assert.equal(listBody.candidates[0].visual_annotations[1].url, '/ideas/tag-safe/123456/');
    assert.equal(listBody.candidates[1].image_url, validImg);
    assert.equal(listBody.candidates[1].board_url, 'https://www.pinterest.com/chef/dinner-recipes/');
    assert.equal(listBody.candidates[1].metadata.board_url, '/chef/dinner-recipes/');
    assert.equal(listBody.candidates[1].metadata.board_cover_url, validImg);
    assert.equal(listBody.candidates[1].metadata.avatar_url, validAvatar);

    const retiredDetailRes = await app.inject({
      method: 'GET',
      url: '/api/newborn/candidates/888111222333444',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(retiredDetailRes.statusCode, 405, 'Retired GET /api/newborn/candidates/:pin_id must return 405');

    const unifiedDetailRes = await app.inject({
      method: 'GET',
      url: '/api/pins/888111222333444',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(unifiedDetailRes.statusCode, 200);
    const unifiedBody = unifiedDetailRes.json();
    assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(unifiedBody)), false, 'Unified GET /api/pins/:pin_id must contain 0 dangerous URL schemes');
    assert.equal(unifiedBody.creative.image_url, '');
    assert.equal(unifiedBody.creative.alt_text, 'Cozy & Bright');
  } finally {
    await app.close();
  }

  const wirePoison = formatNewbornWireItem(poisonedRow);
  const wireSafe = formatNewbornWireItem(safeRow);
  assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify([wirePoison, wireSafe])), false, 'formatNewbornWireItem must contain 0 dangerous URL schemes');
  assert.equal(wirePoison.image_url, null);
  assert.equal(wirePoison.metadata.board_cover_url, undefined);
  assert.equal(wireSafe.image_url, validImg);
  assert.equal(wireSafe.metadata.board_url, '/chef/dinner-recipes/');

  // fetchNewbornCandidateAccounts sanitizes visual_annotations, avatar_url, and website_url
  const acctSql = createMockSql((q) => {
    if (/FROM workspace_newborn_pins wnp/i.test(q)) {
      return [{
        workspace_id: 1,
        pin_id: '888111222333777',
        stage: 'discovered',
        is_hydrated: true,
        pinner_username: 'acct_chef',
        title: 'Acct &amp; Pin',
        board_name: 'Acct &amp; Board',
        image_url: validImg,
        visual_annotations: [
          { name: 'Bad Ann', url: 'javascript:alert(1)', link: 'vbscript:msgbox(1)' },
          { name: 'Good Ann', url: '/ideas/good-ann/777777/' }
        ],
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
        resource_response: {
          data: {
            username: 'acct_chef',
            full_name: 'Acct &amp; Chef',
            image_xlarge_url: '&#106;avascript:alert(1)',
            website_url: 'javascript:alert(2)',
            follower_count: 1000,
            monthly_views: 50000,
            pin_count: 120
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
  });
  assert.equal(acctRes.ok, true);
  assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(JSON.stringify(acctRes)), false, 'fetchNewbornCandidateAccounts must contain 0 dangerous URL schemes');
  assert.equal(acctRes.results[0].avatar_url, null);
  assert.equal(acctRes.results[0].website_url, null);
  assert.equal(acctRes.results[0].visual_annotations[0].url, undefined);
  assert.equal(acctRes.results[0].visual_annotations[0].link, undefined);
  assert.equal(acctRes.results[0].visual_annotations[1].url, '/ideas/good-ann/777777/');
}
