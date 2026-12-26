/**
 * tests/helpers/t11-wire-board-tests.mjs
 *
 * Extracted behavioral tests for Suite 11 (Phase 4A.7):
 * Multi-workspace upfront 400/404 ownership guards & side-effect ordering,
 * canonical L0 wire-URL & recursive metadata sanitizer SSOT, outbound endpoint
 * sweeps, and canonical Pinterest board-section slug matching.
 */

import assert from 'node:assert/strict';

import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  formatPinterestBoardUrl,
  sanitizeWireMetadata,
  sanitizeWireAnnotations,
  decodeWireBoardVase
} from '../../src/domain/wire-sanitizer.mjs';
import { formatFolderRow } from '../../src/modules/keywords/folders-read.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import { listNewbornRuns } from '../../src/modules/newborn/queries-runs.mjs';
import { listNewbornCandidates } from '../../src/modules/newborn/queries-candidates.mjs';
import { enrichClusterRemainingVolumes } from '../../src/modules/newborn/cluster-builder.mjs';
import { matchesTargetBoard } from '../../scripts/lib/creator-fleet-helpers.mjs';
import {
  createMockSql,
  makeWsHeaders as WS_HEADERS,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export function runPhase4A7WireSanitizerInvariantsTests() {
  // 1. L0 URL primitives
  assert.equal(sanitizeDestinationUrl('https://shop.com/item?a=1&amp;b=2'), 'https://shop.com/item?a=1&b=2');
  assert.equal(sanitizeHttpUrl('https://shop.com/item?a=1&amp;b=2'), 'https://shop.com/item?a=1&b=2');
  assert.equal(sanitizeHttpUrl('//i.pinimg.com/736x/a.jpg'), 'https://i.pinimg.com/736x/a.jpg');
  assert.equal(sanitizeHttpUrl('//evil.example.com/a.jpg'), '');
  assert.equal(sanitizeHttpUrl('java&#x09;script:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('&amp;#106;avascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('/chef/ok-board/', { allowRelative: true }), '/chef/ok-board/');
  assert.equal(sanitizeHttpUrl('/bad:path/', { allowRelative: true }), '');
  assert.equal(formatPinterestBoardUrl('&#106;avascript:alert(1)'), '');
  assert.equal(formatPinterestBoardUrl('foo:bar'), '');
  assert.equal(formatPinterestBoardUrl('evil.example.com/chef/dinner-recipes/'), '');
  assert.equal(formatPinterestBoardUrl('chef/dinner-recipes'), 'https://www.pinterest.com/chef/dinner-recipes/');

  // 2. Recursive metadata invariants
  const ts = new Date('2026-05-01T12:00:00.000Z');
  const out = sanitizeWireMetadata({
    created_at: ts,
    has_link: true,
    outbound_links: 5,
    is_linkless: false,
    null_url: null,
    links: [
      { url: 'https://shop.com/p?a=1&amp;b=2', label: 'Shop &amp; Save', bad_link: 'javascript:alert(1)', has_link: true },
      'javascript:alert(2)',
      'https://ok.example.com/q?x=1&amp;y=2'
    ],
    sample_image_urls: ['//i.pinimg.com/736x/ok.jpg', 'javascript:alert(1)', '//evil.example.com/x.png'],
    collage_images: ['https://i.pinimg.com/236x/c1.jpg', 'data:text/html,<svg>'],
    board_vase: [{ text: 'Pasta &amp; Wine', link: 'javascript:alert(1)', has_link: true, count: 3 }],
    visual_annotations: [{ name: 'Dinner &amp; Bowls', url: 'javascript:alert(1)', link: '/ideas/dinner/1/', count: 4 }]
  });

  assert.equal(out.created_at, '2026-05-01T12:00:00.000Z');
  assert.equal(out.has_link, true);
  assert.equal(out.outbound_links, 5);
  assert.equal(out.is_linkless, false);
  assert.equal(out.null_url, null);
  assert.equal(out.links.length, 2);
  assert.equal(out.links[0].url, 'https://shop.com/p?a=1&b=2');
  assert.equal(out.links[0].label, 'Shop & Save');
  assert.equal(out.links[0].bad_link, undefined);
  assert.equal(out.links[0].has_link, true);
  assert.equal(out.links[1], 'https://ok.example.com/q?x=1&y=2');
  assert.deepEqual(out.sample_image_urls, ['https://i.pinimg.com/736x/ok.jpg']);
  assert.deepEqual(out.collage_images, ['https://i.pinimg.com/236x/c1.jpg']);
  assert.equal(out.board_vase[0].text, 'Pasta & Wine');
  assert.equal(out.board_vase[0].link, '');
  assert.equal(out.board_vase[0].has_link, true);
  assert.equal(out.visual_annotations[0].name, 'Dinner & Bowls');
  assert.equal(out.visual_annotations[0].url, undefined);
  assert.equal(out.visual_annotations[0].link, '/ideas/dinner/1/');
  assert.equal(sanitizeWireAnnotations([{ name: 'A &amp; B', has_link: true, url: 'vbscript:1' }])[0].has_link, true);
  assert.equal(decodeWireBoardVase([{ text: 'B &amp; C', link: 'javascript:1', has_link: true }])[0].has_link, true);

  // 3. P2-B & P2-C regressions: nested visual_annotations respects depth >= 6 cap & size-qualified image_*_url strips relative paths
  let deepAnn = { url: 'https://deep.example.com/leaf' };
  for (let i = 0; i < 10; i++) deepAnn = { visual_annotations: [deepAnn] };
  assert.equal(JSON.stringify(sanitizeWireMetadata(deepAnn)).includes('deep.example.com'), false);
  const sizedImgs = sanitizeWireMetadata({
    image_small_url: '/relative/avatar.jpg',
    image_medium_url: '/relative/med.jpg',
    image_large_url: 'https://i.pinimg.com/736x/ok.jpg'
  });
  assert.equal(sizedImgs.image_small_url, undefined);
  assert.equal(sizedImgs.image_medium_url, undefined);
  assert.equal(sizedImgs.image_large_url, 'https://i.pinimg.com/736x/ok.jpg');
}

export async function runPhase4A7OutboundWireSweepTests() {
  // 1. GET /api/pins/resolve-shortlink
  const app = await createPooledTestApp({ sql: createMockSql(() => []) });
  try {
    await withMockedGlobalFetch(
      async () => new Response('', {
        status: 302,
        headers: { location: 'https://www.pinterest.com/pin/123456789012345/?a=1&amp;b=2' }
      }),
      async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/pins/resolve-shortlink?url=https://pin.it/AbCdEfG',
          headers: WS_HEADERS(1)
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.json().pin_id, '123456789012345');
        assert.equal(res.json().resolved_url.includes('&amp;'), false);
      }
    );
  } finally {
    await app.close();
  }

  // 2. fetchKeywordTypeahead sanitizes accounts[].image_url and decodes HTML entities
  const ta = await fetchKeywordTypeahead('autumn', {
    bypassCache: true,
    fetchImpl: async () => new Response(JSON.stringify({
      resource_response: {
        data: {
          items: [
            { query: 'autumn &amp; soup' },
            { type: 'user', username: 'chef_ta', full_name: 'Chef &amp; Co', image_medium_url: 'java&#x09;script:alert(1)' },
            { type: 'user', username: 'chef_ok', full_name: 'Chef Ok', image_medium_url: '//i.pinimg.com/75x75/ok.jpg' }
          ]
        }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  });
  assert.deepEqual(ta.suggestions, ['autumn & soup']);
  assert.equal(ta.accounts[0].full_name, 'Chef & Co');
  assert.equal(ta.accounts[0].image_url, null);
  assert.equal(ta.accounts[1].image_url, 'https://i.pinimg.com/75x75/ok.jpg');

  // 3. listNewbornRuns, listNewbornCandidates (crossover_blueprint), enrichClusterRemainingVolumes & formatFolderRow
  const runsSql = createMockSql(() => [{
    id: 55, workspace_id: 1, status: 'completed',
    github_run_url: 'javascript:alert(1)',
    telemetry: { has_link: true, outbound_links: 5, bad_url: '&#106;avascript:alert(1)', created_at: new Date('2026-05-01T00:00:00Z') }
  }]);
  const { runs, total } = await listNewbornRuns(runsSql, { workspaceId: 1 });
  assert.equal(total, 1);
  assert.equal(runs[0].github_run_url, null);
  assert.equal(runs[0].telemetry.has_link, true);
  assert.equal(runs[0].telemetry.outbound_links, 5);
  assert.equal(runs[0].telemetry.bad_url, undefined);
  assert.equal(runs[0].telemetry.created_at, '2026-05-01T00:00:00.000Z');

  const candSql = createMockSql((q) => {
    if (/^\s*SELECT COUNT\(\*\)/i.test(q)) return [{ total: 1 }];
    return [{
      pin_id: '900000000111', title: 'Soup &amp; Bread',
      image_url: '//i.pinimg.com/736x/s.jpg', destination_url: 'javascript:alert(1)',
      crossover_blueprint: { bad_url: 'javascript:alert(1)', has_link: true, sample_image_urls: ['//evil.example.com/a.jpg', 'https://i.pinimg.com/ok.jpg'] },
      metadata: { outbound_links: 5, links: [{ url: 'https://shop.com/?a=1&amp;b=2', label: 'A &amp; B' }] }
    }];
  });
  const cands = await listNewbornCandidates(candSql, { workspaceId: 1 });
  assert.equal(cands.candidates[0].crossover_blueprint.bad_url, undefined);
  assert.equal(cands.candidates[0].crossover_blueprint.has_link, true);
  assert.deepEqual(cands.candidates[0].crossover_blueprint.sample_image_urls, ['https://i.pinimg.com/ok.jpg']);
  assert.equal(cands.candidates[0].metadata.outbound_links, 5);
  assert.equal(cands.candidates[0].metadata.links[0].url, 'https://shop.com/?a=1&b=2');

  const enrichSql = createMockSql((q) => {
    if (/FROM newborn_cluster_keywords/i.test(q)) {
      if (/COUNT\(\*\)/i.test(q)) return [{ total: 1, enriched_count: 1, failed_count: 0, predicted_count: 0 }];
      return [{ keyword: 'soup', volume_enriched: true, search_volume: 10000, metadata: { volume_label: '10k', volume_rechecked_v2: true } }];
    }
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return [{
        id: 90, workspace_id: 1, seed_keyword: 'soup', country: 'US', l1_interest: 'all',
        idea_page: { idea_url: 'javascript:alert(1)', sample_image_urls: ['//evil.example.com/x.jpg', '//i.pinimg.com/ok.jpg'] },
        discovered_accounts: [{ username: 'chef_x', full_name: 'Chef &amp; X', image_url: 'javascript:alert(1)', profile_url: '//evil.example.com/x' }],
        metadata: { has_link: true, bad_url: 'javascript:alert(1)' },
        created_at: new Date('2026-05-01T00:00:00Z')
      }];
    }
    return [];
  });
  const enriched = await enrichClusterRemainingVolumes(enrichSql, 90, { workspaceId: 1 });
  assert.equal(enriched.discovered_accounts[0].image_url, undefined);
  assert.equal(enriched.discovered_accounts[0].profile_url, undefined);
  assert.equal(enriched.discovered_accounts[0].full_name, 'Chef & X');
  assert.equal(enriched.metadata.has_link, true);
  assert.equal(enriched.metadata.bad_url, undefined);
  assert.deepEqual(enriched.idea_page.sample_image_urls, ['https://i.pinimg.com/ok.jpg']);

  const folderRow = formatFolderRow({
    id: 10, workspace_id: 1,
    metadata: {
      bad_url: 'javascript:alert(1)',
      dismissed_creators: ['legacy_bad'],
      taxonomy_sync_summary: { bad_url: 'javascript:alert(1)', has_link: true },
      taxonomy_last_synced_at: new Date('2026-05-01T00:00:00Z')
    }
  }, 1);
  assert.equal(folderRow.metadata.bad_url, undefined);
  assert.equal(folderRow.metadata.dismissed_creators, undefined);
  assert.equal(folderRow.metadata.taxonomy_sync_summary.bad_url, undefined);
  assert.equal(folderRow.metadata.taxonomy_sync_summary.has_link, true);
  assert.equal(folderRow.metadata.taxonomy_last_synced_at, '2026-05-01T00:00:00.000Z');
}

export function runPhase4A7BoardMatcherTests() {
  const dinnerBoard = { board_id: '1001', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' };
  const subBoard = { board_id: '1002', name: 'Sub', url: '/chef/sub/' };
  const poisonedBoard = { board_id: '1003', name: 'Other', url: 'evil.example.com/chef/dinner-recipes/' };

  // Section URLs resolve segments[1] ('dinner-recipes'), never trailing 'sub'
  assert.equal(matchesTargetBoard(dinnerBoard, ['/chef/dinner-recipes/sub/']), true);
  assert.equal(matchesTargetBoard(dinnerBoard, ['https://www.pinterest.com/chef/dinner-recipes/quick-meals/']), true);
  assert.equal(matchesTargetBoard(subBoard, ['/chef/dinner-recipes/sub/']), false);

  // Schemeless non-Pinterest host rejected
  assert.equal(matchesTargetBoard(dinnerBoard, ['evil.example.com/chef/dinner-recipes/']), false);
  assert.equal(matchesTargetBoard(poisonedBoard, ['/chef/dinner-recipes/']), false);
}

export async function runPhase4A7OwnershipGuardsTests() {
  const wsRows = [
    { id: 1, name: 'WS1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 2 }
  ];
  let keywordInsertCount = 0;
  let keywordUpdateCount = 0;
  let keywordDeleteCount = 0;
  let fciInsertCount = 0;
  let outboundFetchCount = 0;

  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (fid === 10 && wid === 1) return [{ id: 10, name: 'WS1 F', workspace_id: 1, serp_crawl_enabled: true, metadata: {} }];
      if (fid === 20 && wid === 2) return [{ id: 20, name: 'WS2 F', workspace_id: 2, serp_crawl_enabled: true, metadata: {} }];
      if (fid === 21 && wid === 2) return [{ id: 21, name: 'WS2 Paused', workspace_id: 2, serp_crawl_enabled: false, metadata: {} }];
      return [];
    }
    if (/WITH kw_workspaces AS/i.test(q)) {
      const kid = Number(vals[0]);
      const wid = Number(vals[vals.length - 1]);
      // #501 WS1-only, #502 WS2-only, #503 shared WS1+WS2
      if (kid === 501) return [{ owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1 }];
      if (kid === 502) return [{ owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1 }];
      if (kid === 503) return [{ owned: true, other_workspace_count: 1 }];
      return [{ owned: false, other_workspace_count: 0 }];
    }
    if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q) || (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q))) {
      const targetId = vals[0] !== null ? Number(vals[0]) : null;
      const wid = Number(vals[vals.length - 1]);
      // Creator #701 belongs to WS1 only; #702 belongs to WS2 only
      if (targetId === 701) return [{ id: 701, username: 'c701', owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1, has_full_sweep: true }];
      if (targetId === 702) return [{ id: 702, username: 'c702', owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1, has_full_sweep: true }];
      return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
    }
    if (/INSERT INTO workspace_keywords/i.test(q)) {
      const ids = Array.isArray(vals[2]) ? vals[2] : [vals[1]];
      return ids.map((id) => ({ id: Number(id), keyword_id: Number(id), is_active: false }));
    }
    if (/SELECT DISTINCT tk\.id FROM tracked_keywords tk/i.test(q)) return [{ id: 502 }];
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      return (Number(vals[0]) === 90 && Number(vals[1]) === 2)
        ? [{ id: 90, workspace_id: 2, seed_keyword: 'soup', keywords: [], metadata: {} }] : [];
    }
    if (/FROM newborn_runs/i.test(q) && /WHERE id = ANY/i.test(q)) return [{ id: 801, status: 'completed' }];
    if (/INSERT INTO tracked_keywords/i.test(q)) { keywordInsertCount++; return [{ id: 999, keyword: 'leaked' }]; }
    if (/UPDATE tracked_keywords/i.test(q)) { keywordUpdateCount++; return [{ id: 502 }]; }
    if (/DELETE FROM tracked_keywords|DELETE FROM keyword_folder_items/i.test(q)) { keywordDeleteCount++; return []; }
    if (/INSERT INTO folder_competitor_items/i.test(q)) { fciInsertCount++; return [{ id: 1 }]; }
    return [];
  });

  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(
      async () => { outboundFetchCount += 1; return new Response(JSON.stringify({}), { status: 200 }); },
      async () => {
        const h2 = WS_HEADERS(2);
        const req = (method, url, body) => app.inject({
          method, url, headers: h2, ...(body !== undefined ? { payload: JSON.stringify(body) } : {})
        });

        // 1. POST /api/folders/:id/creators — foreign creator_id/competitor_id -> 404; invalid -> 400
        assert.equal((await req('POST', '/api/folders/20/creators', { competitor_id: 701 })).statusCode, 404);
        assert.equal((await req('POST', '/api/folders/20/creators', { creator_id: 701 })).statusCode, 404);
        assert.equal((await req('POST', '/api/folders/20/creators', { creator_id: -5 })).statusCode, 400);
        assert.equal((await req('POST', '/api/folders/20/creators', { competitor_id: 'abc' })).statusCode, 400);
        assert.equal((await req('POST', '/api/folders/20/creators', { username: 'bad handle!!' })).statusCode, 400);
        assert.equal(fciInsertCount, 0);

        // 2. POST /api/keywords/trends/refresh — foreign folder_id -> 404, invalid -> 400 (retired POST /api/keywords/trends -> 405)
        assert.equal((await req('POST', '/api/keywords/trends', { term: 'autumn', folder_id: 10 })).statusCode, 405);
        assert.equal((await req('POST', '/api/keywords/trends/refresh', { term: 'autumn', folder_id: 10 })).statusCode, 404);
        assert.equal((await req('POST', '/api/keywords/trends/refresh', { term: 'autumn', folder_id: 'bad' })).statusCode, 400);
        assert.equal((await req('POST', '/api/keywords/trends/refresh', { term: 'autumn', folder_id: 0 })).statusCode, 400);

        // 3. POST /api/newborn/launchpad — foreign folder_id -> 404, invalid -> 400
        assert.equal((await req('POST', '/api/newborn/launchpad', { folder_id: 10 })).statusCode, 404);
        assert.equal((await req('POST', '/api/newborn/launchpad', { folder_id: -3 })).statusCode, 400);

        // 4. POST /api/keywords/sync — 0 auto-created rows before foreign folder (404), invalid folder (400), or paused folder (409)
        assert.equal((await req('POST', '/api/keywords/sync', { keyword: 'brand new kw', folder_id: 10 })).statusCode, 404);
        assert.equal((await req('POST', '/api/keywords/sync', { keyword: 'brand new kw', folder_id: 'bad' })).statusCode, 400);
        const syncPaused = await req('POST', '/api/keywords/sync', { keyword: 'brand new kw', folder_id: 21 });
        assert.equal(syncPaused.statusCode, 409);
        assert.equal(syncPaused.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');
        assert.equal(keywordInsertCount, 0, 'POST /api/keywords/sync must NOT auto-create tracked_keywords before folder validation / 409 pause check');

        // 5. POST /api/keywords/status — ids validation (400), foreign (404), shared (workspace-scoped 200, 0 tracked_keywords writes)
        assert.equal((await req('POST', '/api/keywords/status', { ids: [] })).statusCode, 400);
        assert.equal((await req('POST', '/api/keywords/status', { ids: ['abc'] })).statusCode, 400);
        assert.equal((await req('POST', '/api/keywords/status', { ids: [502, 501], is_active: false })).statusCode, 404);
        assert.equal((await req('POST', '/api/keywords/status', { ids: [503], is_active: false })).statusCode, 200);
        assert.equal(keywordUpdateCount, 0);

        // 6. DELETE /api/keywords — mixed [own, foreign] -> 404, invalid ids -> 400, 0 deletes
        assert.equal((await req('DELETE', '/api/keywords', { ids: [502, 501] })).statusCode, 404);
        assert.equal((await req('DELETE', '/api/keywords', { ids: [502, 'bad'] })).statusCode, 400);
        assert.equal((await req('DELETE', '/api/keywords?id=-5')).statusCode, 400);
        assert.equal(keywordDeleteCount, 0);

        // 7. GET /api/creators?folder_id= & GET /api/folders/by-keyword & GET /api/keywords/expansions
        assert.equal((await req('GET', '/api/creators?folder_id=10')).statusCode, 404);
        assert.equal((await req('GET', '/api/creators?folder_id=abc')).statusCode, 400);
        assert.equal((await req('GET', '/api/folders/by-keyword?keyword_id=501')).statusCode, 404);
        assert.equal((await req('GET', '/api/folders/by-keyword?keyword_id=-2')).statusCode, 400);
        assert.equal((await req('GET', '/api/keywords/expansions?folder_id=10')).statusCode, 404);
        assert.equal((await req('GET', '/api/keywords/expansions?seed_keyword_id=501')).statusCode, 404);
        assert.equal((await req('GET', '/api/keywords/expansions?seed_keyword_id=bad')).statusCode, 400);

        // 8. Newborn cluster/enrich, cluster/hunt, DELETE /api/newborn/runs & watchlist/:id=0
        assert.equal((await req('POST', '/api/newborn/cluster/enrich', { cluster_id: 'abc' })).statusCode, 400);
        assert.equal((await req('POST', '/api/newborn/cluster/enrich', { cluster_id: 999 })).statusCode, 404);
        assert.equal((await req('POST', '/api/newborn/cluster/hunt', { cluster_id: 'abc', folder_id: 20 })).statusCode, 400);
        assert.equal((await req('POST', '/api/newborn/cluster/hunt', { cluster_id: 999, folder_id: 20 })).statusCode, 404);
        assert.equal((await req('DELETE', '/api/newborn/runs', { run_ids: [801, 802] })).statusCode, 404);
        assert.equal((await req('DELETE', '/api/newborn/runs', { run_ids: [801, 'bad'] })).statusCode, 400);
        assert.equal((await req('PATCH', '/api/watchlist/0', { is_paused: true })).statusCode, 400);
        assert.equal((await req('DELETE', '/api/watchlist/0')).statusCode, 400);

        assert.equal(outboundFetchCount, 0, 'All rejected requests must perform 0 outbound fetches');
      }
    );
  } finally {
    await app.close();
  }
}
