/**
 * tests/helpers/t11-wire-board-tests.mjs
 *
 * Extracted behavioral tests for Suite 11 Part 3 (Phase 4A.7):
 * Canonical L0 wire-URL & recursive metadata sanitizer SSOT, outbound endpoint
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
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { WS_HEADERS } from './t11-ownership-guards-tests.mjs';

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
  const app = makeTestApp({ sql: createMockSql(() => []) });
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
  const runs = await listNewbornRuns(runsSql, { workspaceId: 1 });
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
    if (/SELECT \* FROM newborn_keyword_clusters/i.test(q)) {
      return [{
        id: 90, workspace_id: 1, seed_keyword: 'soup', country: 'US', l1_interest: 'all',
        keywords: [{ term: 'soup', volume_enriched: true, volume_label: '10k' }],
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
    metadata: { bad_url: 'javascript:alert(1)', has_link: true, updated_at: new Date('2026-05-01T00:00:00Z') }
  }, 1);
  assert.equal(folderRow.metadata.bad_url, undefined);
  assert.equal(folderRow.metadata.has_link, true);
  assert.equal(folderRow.metadata.updated_at, '2026-05-01T00:00:00.000Z');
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
