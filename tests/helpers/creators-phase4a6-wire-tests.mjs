/**
 * tests/helpers/creators-phase4a6-wire-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3G (Phase 4A.6 Wire-JSON URL Sweep):
 * Verifies zero-leak URL sanitization across all 9 creator & workspace serializers.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  getCompetitorDetail,
  listCompetitorAccountPins
} from '../../src/modules/creators/creator-analytics.mjs';
import {
  getCompetitorBoards,
  getOrSyncBoardDetail
} from '../../src/modules/creators/boards-service.mjs';
import { listCreatorTrackedPins } from '../../src/modules/creators/tracked-pins-repo.mjs';
import { listArchivedPins } from '../../src/modules/creators/creator-archived-pins.mjs';
import { getCompetitorSeeds } from '../../src/modules/creators/competitors-seeds.mjs';
import { getCompetitorRelatedIntersections } from '../../src/modules/creators/creator-related-and-sweep.mjs';
import { listCampaignTrackedPins } from '../../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCampaignPinGraphSeeds } from '../../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runPhase4A6WireSweepTests() {
  const xssJs = 'javascript:alert(1)';
  const xssEntity = '&#106;avascript:alert(1)';
  const xssTab = 'java&#x09;script:alert(1)';
  const xssEvilProtoRel = '//evil.example.com/xss.jpg';
  const xssBackslash = '/\\evil.example.com/xss';
  const safePinProtoRel = '//i.pinimg.com/736x/ab/cd.jpg';
  const expectedSafePinUrl = 'https://i.pinimg.com/736x/ab/cd.jpg';
  const dangerousRe = /javascript:|&#106;avascript:|java&#x09;script:|&#01;javascript:|data:text\/html|vbscript:|evil\.example\.com/i;

  const sweepSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 10, workspace_id: 1, name: 'URL Sweep Campaign', metadata: {} }];
    }
    if (q.includes('WITH direct_pins') && q.includes('FROM enriched e')) {
      return [
        {
          pin_id: '100000000000851',
          account_username: 'sweep_chef',
          title: 'Account Pin 1',
          image_url: xssTab,
          destination_url: xssEvilProtoRel,
          saves: 30,
          repins: 5,
          annotations: [
            { name: 'Bad Ann', url: xssTab, link: xssEvilProtoRel, thumbnail_url: '&#01;javascript:alert(1)', utm_link: xssJs },
            { name: 'Good Ann', url: safePinProtoRel, link: 'https://example.com/ann' }
          ]
        },
        {
          pin_id: '100000000000852',
          account_username: 'sweep_chef',
          title: 'Account Pin 2',
          image_url: safePinProtoRel,
          destination_url: 'https://example.com/pin2',
          saves: 40,
          repins: 8,
          annotations: ['Plain Tag']
        }
      ];
    }
    if (q.includes('FROM campaign_tracked_pins ctp') && !q.includes('WITH direct_pins') && !q.includes('FROM universal_master_pins')) {
      return [
        { folder_id: 10, workspace_id: 1, pin_id: '100000000000801', source_type: 'search', title: 'XSS Pin', image_url: xssTab, destination_url: xssJs },
        { folder_id: 10, workspace_id: 1, pin_id: '100000000000802', source_type: 'search', title: 'Evil Proto Pin', image_url: xssEvilProtoRel, destination_url: xssBackslash },
        { folder_id: 10, workspace_id: 1, pin_id: '100000000000803', source_type: 'search', title: 'Safe Pin', image_url: safePinProtoRel, destination_url: 'https://example.com/recipe' }
      ];
    }
    if (q.includes('FROM campaign_pin_graph_seeds s')) {
      return [
        { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000811', title: 'Seed 1', image_url: xssEntity },
        { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000812', title: 'Seed 2', image_url: xssEvilProtoRel },
        { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000813', title: 'Seed 3', image_url: safePinProtoRel }
      ];
    }
    if (q.includes('SELECT COUNT(*)::int AS total') && q.includes('FROM public.workspace_creator_tracked_pins') && !q.includes('WITH direct_pins')) {
      return [{ total: 3 }];
    }
    if (q.includes('FROM public.workspace_creator_tracked_pins t')) {
      return [
        { workspace_id: 1, competitor_id: 333, pin_id: '100000000000821', title: 'Tracked 1', image_url: xssTab, destination_url: xssEntity },
        { workspace_id: 1, competitor_id: 333, pin_id: '100000000000822', title: 'Tracked 2', image_url: xssEvilProtoRel, destination_url: xssBackslash },
        { workspace_id: 1, competitor_id: 333, pin_id: '100000000000823', title: 'Tracked 3', image_url: safePinProtoRel, destination_url: 'https://example.com/tracked' }
      ];
    }
    if (q.includes('FROM competitor_seed_pins csp') && q.includes('LEFT JOIN candidate_graph_nodes')) {
      return [
        { id: 1, workspace_id: 1, competitor_id: 333, pin_id: '100000000000831', title: 'CSeed 1', image_url: xssTab, board_name: 'Dinner' },
        { id: 2, workspace_id: 1, competitor_id: 333, pin_id: '100000000000832', title: 'CSeed 2', image_url: xssEvilProtoRel, board_name: 'Dinner' },
        { id: 3, workspace_id: 1, competitor_id: 333, pin_id: '100000000000833', title: 'CSeed 3', image_url: safePinProtoRel, board_name: 'Dinner' }
      ];
    }
    if (q.includes('WITH scoped_edges AS') && q.includes('SELECT COUNT(*)::int AS total')) {
      return [{ total: 2 }];
    }
    if (q.includes('WITH scoped_edges AS')) {
      return [
        { candidate_pin_id: '100000000000841', title: 'Inter 1', image_url: xssTab, destination_url: xssEvilProtoRel, saves: 10, repins: 2, seed_overlap_count: 2 },
        { candidate_pin_id: '100000000000842', title: 'Inter 2', image_url: safePinProtoRel, destination_url: 'https://example.com/inter', saves: 15, repins: 3, seed_overlap_count: 2 }
      ];
    }
    if (q.includes('FROM competitor_seed_pins csp') && q.includes('total_nodes')) {
      return [{ total_seeds: 2, total_nodes: 2, unique_candidates: 2, self_nodes: 1, rival_nodes: 1 }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{
        id: 333,
        username: 'sweep_chef',
        has_full_sweep: true,
        display_name: 'Sweep Chef',
        avatar_url: xssTab,
        website_url: xssEvilProtoRel,
        monthly_reach: 12000,
        profile_views: 24000,
        total_pins: 50,
        total_boards: 2,
        metadata: {
          website_url: xssJs,
          avatar_url: xssTab,
          image_url: safePinProtoRel,
          profile_url: xssEvilProtoRel,
          url: xssBackslash,
          link: xssEntity,
          destination_url: 'https://example.com/ok',
          utm_link: xssJs,
          tracked_link: '&#01;javascript:alert(1)',
          pinner_avatar_url: xssEvilProtoRel,
          discovery_board_url: xssTab,
          pin_board_url: xssEntity,
          idea_url: xssBackslash,
          canonical_pin_url: xssJs,
          seo_canonical_url: xssEvilProtoRel,
          board_cover_url: xssTab,
          board_thumbnail_url: xssEntity,
          video_url: 'data:text/html,x',
          thumbnail_url: 'vbscript:x',
          pinner: {
            full_name: 'Bad &amp; Chef',
            image_small_url: xssEvilProtoRel,
            image_medium_url: safePinProtoRel
          },
          nested: { website_url: xssTab, avatar_url: safePinProtoRel },
          deep1: { d2: { d3: { d4: { d5: { d6: { d7: { leak_url: xssJs } } } } } } }
        }
      }];
    }
    if (q.includes('FROM competitor_history_snapshots')) {
      return [{
        id: 1,
        competitor_id: 333,
        monthly_reach: 12000,
        profile_views: 24000,
        follower_count: 500,
        total_pins: 50,
        total_boards: 2,
        recorded_date: '2026-12-01',
        metadata: {
          website_url: xssTab,
          avatar_url: xssEvilProtoRel,
          image_url: safePinProtoRel,
          url: xssJs,
          utm_link: '&#01;javascript:alert(1)',
          thumbnail_url: xssEntity,
          pinner: { full_name: 'Snap &amp; Chef', image_small_url: xssTab },
          deep1: { d2: { d3: { d4: { d5: { d6: { d7: { leak_url: xssJs } } } } } } }
        }
      }];
    }
    if (q.includes('FROM competitor_boards')) {
      return [{
        id: 901,
        board_id: 'brd_sweep_1',
        name: 'Dinner Recipes',
        url: '/chef/dinner-recipes/',
        image_cover_url: safePinProtoRel,
        pin_count: 15,
        follower_count: 20,
        board_vase: [
          { text: 'Bad Vase', url: '&#01;javascript:alert(1)', link: xssEvilProtoRel, image_url: xssBackslash, thumbnail_url: xssTab, utm_link: xssEntity },
          { text: 'Good Vase', url: '/ideas/dinner/123/', link: safePinProtoRel, image_url: safePinProtoRel }
        ],
        metadata: { image_cover_url: xssJs }
      }];
    }
    if (q.includes('GROUP BY board_name') && q.includes('FROM direct_pins')) {
      return [{ board_name: 'Dinner Recipes', count: 2 }];
    }
    if (q.includes('FROM classified_cp')) {
      return [{ catalog_total: 2, external_pins_total: 0, qualified_total: 1, ranked_total: 0, active_serp_total: 0, vault_serp_total: 0, high_velocity_total: 0 }];
    }
    if (q.includes('FROM universal_master_pins') && q.includes('SELECT COUNT(*)') && !q.includes('LIMIT')) {
      return [{ total: 2 }];
    }
    if (q.includes('WITH direct_pins') && q.includes('FROM enriched e')) {
      return [
        {
          pin_id: '100000000000851',
          account_username: 'sweep_chef',
          title: 'Account Pin 1',
          image_url: xssTab,
          destination_url: xssEvilProtoRel,
          saves: 30,
          repins: 5,
          annotations: [
            { name: 'Bad Ann', url: xssTab, link: xssEvilProtoRel, thumbnail_url: '&#01;javascript:alert(1)', utm_link: xssJs },
            { name: 'Good Ann', url: safePinProtoRel, link: 'https://example.com/ann' }
          ]
        },
        {
          pin_id: '100000000000852',
          account_username: 'sweep_chef',
          title: 'Account Pin 2',
          image_url: safePinProtoRel,
          destination_url: 'https://example.com/pin2',
          saves: 40,
          repins: 8,
          annotations: ['Plain Tag']
        }
      ];
    }
    if (q.includes('FROM universal_master_pins')) {
      return [
        {
          pin_id: '100000000000851',
          account_username: 'sweep_chef',
          title: 'Archived Pin 1',
          image_url: xssTab,
          link: xssBackslash,
          saves: 30,
          repins: 5,
          annotations: [
            { name: 'Bad Ann', url: xssTab, link: xssEvilProtoRel, thumbnail_url: '&#01;javascript:alert(1)', utm_link: xssJs },
            { name: 'Good Ann', url: safePinProtoRel, link: 'https://example.com/ann' }
          ]
        },
        {
          pin_id: '100000000000852',
          account_username: 'sweep_chef',
          title: 'Archived Pin 2',
          image_url: safePinProtoRel,
          link: 'https://example.com/pin2',
          saves: 40,
          repins: 8,
          annotations: ['Plain Tag']
        }
      ];
    }
    return [];
  });

  const campTracked = await listCampaignTrackedPins(sweepSql, { folderId: 10, workspaceId: 1 });
  assert.equal(campTracked[0].image_url, null);
  assert.equal(campTracked[0].destination_url, null);
  assert.equal(campTracked[1].image_url, null);
  assert.equal(campTracked[1].destination_url, null);
  assert.equal(campTracked[2].image_url, expectedSafePinUrl);
  assert.equal(campTracked[2].destination_url, 'https://example.com/recipe');

  const campSeeds = await listCampaignPinGraphSeeds(sweepSql, { folderId: 10, workspaceId: 1 });
  assert.equal(campSeeds[0].image_url, null);
  assert.equal(campSeeds[1].image_url, null);
  assert.equal(campSeeds[2].image_url, expectedSafePinUrl);

  const creatorTracked = await listCreatorTrackedPins(sweepSql, { workspaceId: 1, competitorId: 333 });
  assert.equal(creatorTracked.items[0].image_url, null);
  assert.equal(creatorTracked.items[0].destination_url, null);
  assert.equal(creatorTracked.items[1].image_url, null);
  assert.equal(creatorTracked.items[1].destination_url, null);
  assert.equal(creatorTracked.items[2].image_url, expectedSafePinUrl);
  assert.equal(creatorTracked.items[2].destination_url, 'https://example.com/tracked');

  const compSeeds = await getCompetitorSeeds(sweepSql, 333, { workspaceId: 1 });
  assert.equal(compSeeds.seeds[0].image_url, null);
  assert.equal(compSeeds.seeds[1].image_url, null);
  assert.equal(compSeeds.seeds[2].image_url, expectedSafePinUrl);

  const intersections = await getCompetitorRelatedIntersections(sweepSql, 333, { workspaceId: 1, min_overlap: 1 });
  assert.equal(intersections.intersections[0].image_url, '');
  assert.equal(intersections.intersections[0].destination_url, '');
  assert.equal(intersections.intersections[1].image_url, expectedSafePinUrl);
  assert.equal(intersections.intersections[1].destination_url, 'https://example.com/inter');

  const allPins = await listCompetitorAccountPins(sweepSql, 333, { workspaceId: 1 });
  assert.equal(allPins.pins.length, 2);
  assert.equal(allPins.pins[0].pin_id, '100000000000851');
  assert.equal(allPins.pins[0].image_url, '');
  assert.equal(allPins.pins[0].destination_url, '');
  assert.equal(allPins.pins[0].annotations[0].url, undefined);
  assert.equal(allPins.pins[0].annotations[0].link, undefined);
  assert.equal(allPins.pins[0].annotations[1].url, expectedSafePinUrl);
  assert.equal(allPins.pins[0].annotations[1].link, 'https://example.com/ann');
  assert.equal(allPins.pins[1].image_url, expectedSafePinUrl);

  const archivedPins = await listArchivedPins(sweepSql, { workspaceId: 1, competitorId: 333 });
  assert.equal(archivedPins.length, 2);
  assert.equal(archivedPins[0].pin_id, '100000000000851');
  assert.equal(archivedPins[0].image_url, '');
  assert.equal(archivedPins[0].link, '');
  assert.equal(archivedPins[0].annotations[0].url, undefined);
  assert.equal(archivedPins[0].annotations[0].link, undefined);
  assert.equal(archivedPins[0].annotations[1].url, expectedSafePinUrl);
  assert.equal(archivedPins[0].annotations[1].link, 'https://example.com/ann');
  assert.equal(archivedPins[1].image_url, expectedSafePinUrl);

  const detail = await getCompetitorDetail(sweepSql, 333);
  assert.equal(detail.profile.avatar_url, null);
  assert.equal(detail.profile.website_url, null);
  assert.equal(detail.profile.metadata.website_url, undefined);
  assert.equal(detail.profile.metadata.avatar_url, undefined);
  assert.equal(detail.profile.metadata.profile_url, undefined);
  assert.equal(detail.profile.metadata.url, undefined);
  assert.equal(detail.profile.metadata.link, undefined);
  assert.equal(detail.profile.metadata.image_url, expectedSafePinUrl);
  assert.equal(detail.profile.metadata.destination_url, 'https://example.com/ok');
  assert.equal(detail.profile.metadata.utm_link, undefined);
  assert.equal(detail.profile.metadata.tracked_link, undefined);
  assert.equal(detail.profile.metadata.thumbnail_url, undefined);
  assert.equal(detail.profile.metadata.video_url, undefined);
  assert.equal(detail.profile.metadata.pinner.full_name, 'Bad & Chef');
  assert.equal(detail.profile.metadata.pinner.image_small_url, undefined);
  assert.equal(detail.profile.metadata.pinner.image_medium_url, expectedSafePinUrl);
  assert.equal(detail.profile.metadata.nested.website_url, undefined);
  assert.equal(detail.profile.metadata.nested.avatar_url, expectedSafePinUrl);
  assert.equal(detail.snapshots[0].metadata.website_url, undefined);
  assert.equal(detail.snapshots[0].metadata.avatar_url, undefined);
  assert.equal(detail.snapshots[0].metadata.url, undefined);
  assert.equal(detail.snapshots[0].metadata.utm_link, undefined);
  assert.equal(detail.snapshots[0].metadata.thumbnail_url, undefined);
  assert.equal(detail.snapshots[0].metadata.pinner.full_name, 'Snap & Chef');
  assert.equal(detail.snapshots[0].metadata.pinner.image_small_url, undefined);
  assert.equal(detail.snapshots[0].metadata.image_url, expectedSafePinUrl);
  assert.equal(detail.boards[0].url, '/chef/dinner-recipes/');
  assert.equal(detail.boards[0].image_cover_url, expectedSafePinUrl);
  assert.equal(detail.boards[0].board_vase[0].url, '');
  assert.equal(detail.boards[0].board_vase[0].link, '');
  assert.equal(detail.boards[0].board_vase[0].image_url, '');
  assert.equal(detail.boards[0].board_vase[0].thumbnail_url, '');
  assert.equal(detail.boards[0].board_vase[0].utm_link, '');
  assert.equal(detail.boards[0].board_vase[1].url, '/ideas/dinner/123/');
  assert.equal(detail.boards[0].board_vase[1].link, expectedSafePinUrl);
  assert.equal(detail.boards[0].board_vase[1].image_url, expectedSafePinUrl);

  const compBoards = await getCompetitorBoards(sweepSql, 333, { username: 'sweep_chef' });
  assert.equal(compBoards[0].url, '/chef/dinner-recipes/');
  assert.equal(compBoards[0].image_cover_url, expectedSafePinUrl);
  assert.equal(compBoards[0].board_vase[0].url, '');
  assert.equal(compBoards[0].board_vase[0].link, '');
  assert.equal(compBoards[0].board_vase[0].image_url, '');
  assert.equal(compBoards[0].board_vase[0].thumbnail_url, '');
  assert.equal(compBoards[0].board_vase[0].utm_link, '');
  assert.equal(compBoards[0].board_vase[1].url, '/ideas/dinner/123/');
  assert.equal(compBoards[0].board_vase[1].link, expectedSafePinUrl);
  assert.equal(compBoards[0].board_vase[1].image_url, expectedSafePinUrl);

  const boardDetail = await getOrSyncBoardDetail(sweepSql, 'sweep_chef', 'Dinner Recipes', { readOnly: true });
  assert.equal(boardDetail.url, '/chef/dinner-recipes/');
  assert.equal(boardDetail.image_cover_url, expectedSafePinUrl);
  assert.equal(boardDetail.board_vase[0].url, '');
  assert.equal(boardDetail.board_vase[0].link, '');
  assert.equal(boardDetail.board_vase[0].image_url, '');
  assert.equal(boardDetail.board_vase[1].url, '/ideas/dinner/123/');
  assert.equal(boardDetail.board_vase[1].link, expectedSafePinUrl);
  assert.equal(boardDetail.board_vase[1].image_url, expectedSafePinUrl);

  const badBoardDetailSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles')) return [{ id: 333, username: 'sweep_chef' }];
    if (q.includes('FROM competitor_boards')) {
      return [{ id: 902, board_id: 'brd_bad', name: 'Bad Board', url: xssBackslash, image_cover_url: xssTab, board_vase: [{ text: 'T', url: xssEvilProtoRel, link: xssTab, image_url: xssJs }] }];
    }
    return [];
  });
  const badBoardDetail = await getOrSyncBoardDetail(badBoardDetailSql, 'sweep_chef', 'Bad Board', { readOnly: true });
  assert.equal(badBoardDetail.url, null);
  assert.equal(badBoardDetail.image_cover_url, null);

  for (const [label, payload] of Object.entries({
    campTracked,
    campSeeds,
    creatorTracked,
    compSeeds,
    intersections,
    allPins,
    archivedPins,
    detail,
    compBoards,
    boardDetail,
    badBoardDetail
  })) {
    assert.equal(dangerousRe.test(JSON.stringify(payload)), false, `${label} must not leak dangerous URL schemes or non-Pinterest protocol-relative hosts`);
  }
}
