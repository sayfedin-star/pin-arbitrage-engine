/**
 * tests/helpers/creators-phase4a5-and-bulk-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Parts 3F–3G (Phase 4A.5 & 4A.6):
 * - Symmetric 3-table creator isolation (`WS1 === WSN`), atomic DELETE/unlink orphan reaping,
 *   and strictly scoped WS2 enrollment (never mutating WS1)
 * - Retired folder bulk endpoints (405), autoDiscover + listFolderCreators avatar_url sanitization,
 *   and zero-leak Wire-JSON URL sanitization sweep across all 9 creator & workspace serializers
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { trackCompetitor } from '../../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { getCompetitorBoards, getOrSyncBoardDetail } from '../../src/modules/creators/boards-service.mjs';
import { listCreatorTrackedPins } from '../../src/modules/creators/tracked-pins-repo.mjs';
import {
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from '../../src/modules/keywords/folders-creators.mjs';
import { upsertWatchlistItem } from '../../src/modules/workspaces/watchlist-service.mjs';
import { getCampaignTrackedPinsSummary } from '../../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCampaignPinGraphSeeds } from '../../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const WS1_ONLY = [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
const WS_1_TO_3 = [
  ...WS1_ONLY,
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 },
  { id: 3, name: 'Workspace 3', slug: 'ws-3', icon: 'star', is_default: false, campaign_count: 0 }
];
const XSS = {
  js: 'javascript:alert(1)',
  entity: '&#106;avascript:alert(1)',
  tab: 'java&#x09;script:alert(1)',
  evilProtoRel: '//evil.example.com/xss.jpg',
  backslash: '/\\evil.example.com/xss',
  safePinProtoRel: '//i.pinimg.com/736x/ab/cd.jpg',
  expectedSafePinUrl: 'https://i.pinimg.com/736x/ab/cd.jpg',
  dangerousRe: /javascript:|&#106;avascript:|java&#x09;script:|&#01;javascript:|data:text\/html|vbscript:|evil\.example\.com/i
};

export async function runPhase4A5GuardsTests() {
  const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
  const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

  // 1. V6 Symmetric Isolation: retired GET /api/creators/pins returns 404; canonical all-pins uses symmetric V6 ownership
  const p23Sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return WS1_ONLY;
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ id: 701, username: 'ws1_folder_creator', owned: true, other_workspace_count: 0, has_full_sweep: true }];
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) return [{ id: 701, username: 'ws1_folder_creator', has_full_sweep: true }];
    if (q.includes('FROM universal_master_pins')) {
      return q.includes('SELECT COUNT(*)') ? [{ total: 1 }] : [{ pin_id: '100000000000701', creator_username: 'ws1_folder_creator', title: 'Folder Pin', save_count: 20, repin_count: 5, full_count: 1, total_count: 1 }];
    }
    return [];
  });
  const p23App = await createPooledTestApp({ sql: p23Sql });
  try {
    const retiredRes = await p23App.inject({ method: 'GET', url: '/api/creators/pins?limit=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.deepEqual([retiredRes.statusCode, retiredRes.json().success, retiredRes.json().ok], [404, false, undefined]);

    const res = await p23App.inject({ method: 'GET', url: '/api/creators/all-pins?username=ws1_folder_creator&limit=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.equal(res.statusCode, 200);
    const allQueries = p23Sql.calls.filter((c) => c.sql.includes('FROM universal_master_pins') || c.sql.includes('workspace_watchlist'));
    assert.ok(allQueries.length >= 2, 'Ownership and pin catalog queries must execute');
    for (const qObj of allQueries) {
      assert.equal(qObj.sql.includes('source_folder_id'), false, 'V6 queries must never reference retired cp.source_folder_id');
      assert.equal(qObj.sql.includes('<> 1'), false, 'V6 queries must be symmetric (WS1 === WSN)');
    }
  } finally {
    await p23App.close();
  }

  // 2. V6 Atomic Unlink & Orphan Reap: DELETE /api/creators on shared creator unlinks ONLY WS1 and reaps atomically
  const delSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return WS1_ONLY;
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ id: 77, username: 'shared_creator_v6', owned: true, other_workspace_count: 1 }];
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) return [{ id: 77, username: 'shared_creator_v6' }];
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 11, workspace_id: 1, name: 'WS1 Folder' }];
    if (q.includes('DELETE FROM folder_competitor_items')) return [{ id: 901 }];
    return [];
  });
  const delApp = await createPooledTestApp({ sql: delSql });
  try {
    const delRes = await delApp.inject({ method: 'DELETE', url: '/api/creators?id=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.deepEqual([delRes.statusCode, delRes.json().unlinked_only, delRes.json().purged], [200, true, false]);
    assert.equal(delSql.calls.some((c) => /source_folder_id/i.test(c.sql)), false);
    assert.ok(delSql.calls.some((c) => /SELECT cp\.id\s+FROM competitor_profiles cp/i.test(c.sql)), 'deleteCompetitor must invoke atomic reapOrphanedCreatorsAfterUnlink');
    assert.equal(delSql.calls.some((c) => /DELETE FROM competitor_profiles\b/i.test(c.sql)), false);

    await unlinkCreatorFromFolder(delSql, 11, 77, { workspaceId: 1 });
    assert.equal(delSql.calls.some((c) => /source_folder_id/i.test(c.sql)), false);
  } finally {
    await delApp.close();
  }

  // 3. V6 Symmetric Enrollment: WS2 enrollment enrolls ONLY WS2 across all entry points and NEVER silently mutates WS1
  const profiles = [
    { id: 66, username: 'shared_api_creator', display_name: 'API Creator' },
    { id: 67, username: 'shared_folder_creator', display_name: 'Folder Creator' },
    { id: 68, username: 'shared_bulk_creator', display_name: 'Bulk Creator' },
    { id: 69, username: 'shared_wl_creator', display_name: 'WL Creator' },
    { id: 70, username: 'shared_track_creator', display_name: 'Track Creator' },
    { id: 88, username: 'ws3_private_creator', display_name: 'WS3 Private' }
  ];
  const watchlist = [{ workspace_id: 3, entity_type: 'creator', entity_key: 'ws3_private_creator' }];
  const fci = [];
  const folders = [{ id: 22, workspace_id: 2, name: 'WS2 Folder', metadata: {} }];

  const coSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) return WS_1_TO_3;
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return folders.filter((f) => f.id === Number(vals[0]) && f.workspace_id === Number(vals[1]));
    }
    if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const targetId = vals[0] !== null ? Number(vals[0]) : null;
      const targetUser = String(vals[2] || '').toLowerCase();
      const wid = Number(vals[vals.length - 1]);
      const prof = profiles.find((p) => (targetId && p.id === targetId) || (targetUser && p.username === targetUser));
      const uname = prof?.username || targetUser;
      const ownerWids = new Set([
        ...watchlist.filter((w) => w.entity_key === uname).map((w) => w.workspace_id),
        ...fci.filter((f) => prof && f.competitor_id === prof.id).map((f) => f.workspace_id)
      ]);
      return [{ owned: ownerWids.has(wid), other_workspace_count: [...ownerWids].filter((w) => w !== wid).length }];
    }
    if (/INSERT INTO workspace_watchlist/i.test(q)) {
      const wid = Number(vals[0]);
      const key = String(vals[1] === 'creator' ? vals[2] : vals[1]).toLowerCase();
      if (!watchlist.some((w) => w.workspace_id === wid && w.entity_key === key)) watchlist.push({ workspace_id: wid, entity_type: 'creator', entity_key: key });
      return [{ id: watchlist.length, workspace_id: wid, entity_type: 'creator', entity_key: key, sweep_mode: 'metrics_only', is_paused: false }];
    }
    if (/INSERT INTO folder_competitor_items/i.test(q)) {
      if (q.includes('WITH target_handles')) {
        return (Array.isArray(vals[0]) ? vals[0] : []).map((u) => {
          const p = profiles.find((x) => x.username === u);
          if (p && !fci.some((f) => f.folder_id === 22 && f.competitor_id === p.id)) fci.push({ folder_id: 22, workspace_id: 2, competitor_id: p.id });
          return { folder_id: 22, competitor_id: p?.id || 0 };
        });
      }
      const [fid, wid, cid] = [Number(vals[0]), Number(vals[1]), Number(vals[2])];
      if (!fci.some((f) => f.folder_id === fid && f.competitor_id === cid)) fci.push({ folder_id: fid, workspace_id: wid, competitor_id: cid });
      return [{ folder_id: fid, workspace_id: wid, competitor_id: cid }];
    }
    if (/INSERT INTO competitor_profiles/i.test(q)) {
      const uname = String(vals[0]).toLowerCase();
      return [profiles.find((p) => p.username === uname) || { id: 999, username: uname }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return profiles.filter((p) => p.id === Number(vals[0]) || p.username === String(vals[0] || '').toLowerCase());
    }
    return [];
  });

  const coApp = await createPooledTestApp({ sql: coSql });
  try {
    const hasWl = (wid, key) => watchlist.some((w) => w.workspace_id === wid && w.entity_key === key);
    assert.equal((await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'shared_api_creator', add_to_watchlist: true } })).statusCode, 200);
    assert.deepEqual([hasWl(2, 'shared_api_creator'), hasWl(1, 'shared_api_creator')], [true, false]);

    assert.equal((await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'ws3_private_creator', add_to_watchlist: true } })).statusCode, 200);
    assert.deepEqual([hasWl(2, 'ws3_private_creator'), hasWl(1, 'ws3_private_creator')], [true, false]);

    await linkCreatorToFolder(coSql, 22, 67, { workspaceId: 2 });
    assert.equal(fci.some((f) => f.workspace_id === 2 && f.competitor_id === 67), true);
    assert.equal(hasWl(1, 'shared_folder_creator'), false);

    await upsertWatchlistItem(coSql, { workspaceId: 2, entityType: 'creator', entityKey: 'shared_wl_creator' });
    assert.deepEqual([hasWl(2, 'shared_wl_creator'), hasWl(1, 'shared_wl_creator')], [true, false]);

    await trackCompetitor(coSql, { username: 'shared_track_creator', workspaceId: 2 });
    assert.equal(hasWl(2, 'shared_track_creator'), false, 'Lock 2: trackCompetitor must default addToWatchlist=false');
    await trackCompetitor(coSql, { username: 'shared_track_creator', workspaceId: 2, addToWatchlist: true });
    assert.equal(hasWl(2, 'shared_track_creator'), true);
  } finally {
    await coApp.close();
  }
}

export async function runPhase4A6BulkAndAutoDiscoverTests() {
  const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };

  // 1. V6 Retired folder creator bulk endpoints return 405
  const bulkRemApp = await createPooledTestApp({ sql: createMockSql((q) => (q.includes('FROM workspaces w') ? WS1_ONLY : [])) });
  try {
    const resRem = await bulkRemApp.inject({ method: 'POST', url: '/api/folders/14/creators/bulk-remove', headers: ws1Headers, remoteAddress: '127.0.0.16', payload: { competitor_ids: [77, 78] } });
    const resPulse = await bulkRemApp.inject({ method: 'POST', url: '/api/folders/14/creators/bulk-pulse-track', headers: ws1Headers, remoteAddress: '127.0.0.16', payload: { usernames: ['c77'], sync_now: false } });
    assert.deepEqual([resRem.statusCode, resPulse.statusCode], [405, 405]);
  } finally {
    await bulkRemApp.close();
  }

  // 2. V6 AutoDiscover & avatar_url control-char strip
  const folderCreatorsSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folder_items kfi') && q.includes('JOIN keyword_folders f')) {
      return [{ id: 22, name: 'WS2 Auto Campaign', metadata: {}, workspace_id: 2, auto_track_serp_creators: true }];
    }
    if (q.includes('INSERT INTO folder_competitor_items')) return [{ id: 501 }];
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 22, workspace_id: 2, name: 'WS2 Auto Campaign', metadata: {} }];
    if (q.includes('FROM folder_competitor_items fci') && q.includes('ORDER BY fci.added_at DESC')) {
      return [
        { competitor_id: 101, username: 'tab_xss_creator', display_name: 'Tab XSS', avatar_url: XSS.tab, monthly_reach: 5000, profile_views: 10000 },
        { competitor_id: 102, username: 'evil_proto_creator', display_name: 'Evil Proto', avatar_url: XSS.evilProtoRel, monthly_reach: 5000, profile_views: 10000 },
        { competitor_id: 103, username: 'safe_pin_creator', display_name: 'Safe Pin', avatar_url: XSS.safePinProtoRel, monthly_reach: 5000, profile_views: 10000 }
      ];
    }
    if (q.includes('WITH all_folder_pins AS') && q.includes('FROM folder_creators_serp fcs')) {
      return [
        { id: '101', competitor_id: 101, username: 'tab_xss_creator', display_name: 'Tab XSS', avatar_url: XSS.tab, monthly_reach: 5000, profile_views: 10000, is_linked: true, pin_count: 3, campaign_pins_count: 3, is_origin_creator: true, is_saved_by_pinner: true },
        { id: '103', competitor_id: 103, username: 'safe_pin_creator', display_name: 'Safe Pin', avatar_url: XSS.safePinProtoRel, monthly_reach: 5000, profile_views: 10000, is_linked: true, pin_count: 2, campaign_pins_count: 2, is_origin_creator: false, is_saved_by_pinner: true }
      ];
    }
    return [];
  });
  assert.equal((await autoDiscoverFolderCreatorsForKeyword(folderCreatorsSql, 900)).discovered, 1);
  const autoInsertCall = folderCreatorsSql.calls.find((c) => c.sql.includes('INSERT INTO folder_competitor_items'));
  assert.ok(autoInsertCall);
  for (const forbidden of ['source_folder_id', 'preserved_ws1', 'enrolled_watchlist', 'INSERT INTO workspace_watchlist']) {
    assert.equal(autoInsertCall.sql.includes(forbidden), false, `autoDiscover must never include ${forbidden}`);
  }
  assert.ok(autoInsertCall.sql.includes("'serp_auto'") && (autoInsertCall.sql.includes('preview_') || autoInsertCall.values.some((v) => typeof v === 'string' && v.includes('preview_'))));
  assert.ok(autoInsertCall.values.some((v) => Array.isArray(v) && v.includes('pinterest') && v.includes('anonymous') && v.includes('community_curator')));

  const listedCreators = await listFolderCreators(folderCreatorsSql, 22, { workspaceId: 2 });
  const listCreatorsQuery = folderCreatorsSql.calls.find((c) => c.sql.includes('FROM folder_competitor_items fci') && c.sql.includes('ORDER BY fci.added_at DESC'));
  assert.ok(listCreatorsQuery && /creator_non_business/i.test(listCreatorsQuery.sql) && /profile_status/i.test(listCreatorsQuery.sql));
  assert.equal(/activity_status/i.test(listCreatorsQuery.sql), false);
  assert.deepEqual(listedCreators.map((c) => c.avatar_url), [null, null, XSS.expectedSafePinUrl]);

  const discoveredCreators = await listFolderCreatorsWithDiscovery(folderCreatorsSql, 22, { workspaceId: 2 });
  assert.equal('all_creators' in discoveredCreators, false, 'Contract 12: must drop all_creators');
  assert.deepEqual(discoveredCreators.creators.map((c) => c.avatar_url), [null, XSS.expectedSafePinUrl]);
  assert.equal(XSS.dangerousRe.test(JSON.stringify(listedCreators)), false);
  assert.equal(XSS.dangerousRe.test(JSON.stringify(discoveredCreators)), false);
}

function assertSanitizedBoardVase(board, { checkAllFive = true } = {}) {
  assert.equal(board.url, '/chef/dinner-recipes/');
  assert.equal(board.image_cover_url, XSS.expectedSafePinUrl);
  assert.deepEqual([board.board_vase[0].url, board.board_vase[0].link, board.board_vase[0].image_url], ['', '', '']);
  if (checkAllFive) assert.deepEqual([board.board_vase[0].thumbnail_url, board.board_vase[0].utm_link], ['', '']);
  assert.deepEqual([board.board_vase[1].url, board.board_vase[1].link, board.board_vase[1].image_url], ['/ideas/dinner/123/', XSS.expectedSafePinUrl, XSS.expectedSafePinUrl]);
}

export async function runPhase4A6WireSweepTests() {
  const sampleAnns = [
    { name: 'Bad Ann', url: XSS.tab, link: XSS.evilProtoRel, thumbnail_url: '&#01;javascript:alert(1)', utm_link: XSS.js },
    { name: 'Good Ann', url: XSS.safePinProtoRel, link: 'https://example.com/ann' }
  ];
  const sweepSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) return [{ id: 10, workspace_id: 1, name: 'URL Sweep Campaign', metadata: {} }];
    if (q.includes('WITH direct_pins') && q.includes('FROM enriched e')) {
      return [
        { pin_id: '100000000000851', account_username: 'sweep_chef', title: 'Account Pin 1', image_url: XSS.tab, destination_url: XSS.evilProtoRel, saves: 30, repins: 5, annotations: sampleAnns },
        { pin_id: '100000000000852', account_username: 'sweep_chef', title: 'Account Pin 2', image_url: XSS.safePinProtoRel, destination_url: 'https://example.com/pin2', saves: 40, repins: 8, annotations: ['Plain Tag'] }
      ];
    }
    if (q.includes('FROM campaign_tracked_pins ctp') && !q.includes('WITH direct_pins') && !q.includes('FROM universal_master_pins')) {
      return [
        { folder_id: 10, workspace_id: 1, pin_id: '100000000000801', source_type: 'search', title: 'XSS Pin', image_url: XSS.tab, destination_url: XSS.js },
        { folder_id: 10, workspace_id: 1, pin_id: '100000000000802', source_type: 'search', title: 'Evil Proto Pin', image_url: XSS.evilProtoRel, destination_url: XSS.backslash },
        { folder_id: 10, workspace_id: 1, pin_id: '100000000000803', source_type: 'search', title: 'Safe Pin', image_url: XSS.safePinProtoRel, destination_url: 'https://example.com/recipe' }
      ];
    }
    if (q.includes('FROM campaign_pin_graph_seeds s')) {
      return [
        { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000811', status: 'crawled', title: 'Seed 1', image_url: XSS.entity },
        { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000812', status: 'crawled', title: 'Seed 2', image_url: XSS.evilProtoRel },
        { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000813', status: 'crawled', title: 'Seed 3', image_url: XSS.safePinProtoRel }
      ];
    }
    if (q.includes('SELECT COUNT(*)::int AS total') && q.includes('FROM public.workspace_creator_tracked_pins') && !q.includes('WITH direct_pins')) return [{ total: 3 }];
    if (q.includes('FROM public.workspace_creator_tracked_pins t')) {
      return [
        { workspace_id: 1, competitor_id: 333, pin_id: '100000000000821', title: 'Tracked 1', image_url: XSS.tab, destination_url: XSS.entity },
        { workspace_id: 1, competitor_id: 333, pin_id: '100000000000822', title: 'Tracked 2', image_url: XSS.evilProtoRel, destination_url: XSS.backslash },
        { workspace_id: 1, competitor_id: 333, pin_id: '100000000000823', title: 'Tracked 3', image_url: XSS.safePinProtoRel, destination_url: 'https://example.com/tracked' }
      ];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{
        id: 333, username: 'sweep_chef', has_full_sweep: true, display_name: 'Sweep Chef',
        avatar_url: XSS.tab, website_url: XSS.evilProtoRel, monthly_reach: 12000, profile_views: 24000, total_pins: 50, total_boards: 2,
        metadata: {
          website_url: XSS.js, avatar_url: XSS.tab, image_url: XSS.safePinProtoRel, profile_url: XSS.evilProtoRel,
          url: XSS.backslash, link: XSS.entity, destination_url: 'https://example.com/ok', utm_link: XSS.js,
          tracked_link: '&#01;javascript:alert(1)', pinner_avatar_url: XSS.evilProtoRel, discovery_board_url: XSS.tab,
          pin_board_url: XSS.entity, idea_url: XSS.backslash, canonical_pin_url: XSS.js, seo_canonical_url: XSS.evilProtoRel,
          board_cover_url: XSS.tab, board_thumbnail_url: XSS.entity, video_url: 'data:text/html,x', thumbnail_url: 'vbscript:x',
          pinner: { full_name: 'Bad &amp; Chef', image_small_url: XSS.evilProtoRel, image_medium_url: XSS.safePinProtoRel },
          nested: { website_url: XSS.tab, avatar_url: XSS.safePinProtoRel },
          deep1: { d2: { d3: { d4: { d5: { d6: { d7: { leak_url: XSS.js } } } } } } }
        }
      }];
    }
    if (q.includes('FROM competitor_history_snapshots')) {
      return [{
        id: 1, competitor_id: 333, monthly_reach: 12000, profile_views: 24000, follower_count: 500, total_pins: 50, total_boards: 2, recorded_date: '2026-12-01',
        metadata: {
          website_url: XSS.tab, avatar_url: XSS.evilProtoRel, image_url: XSS.safePinProtoRel, url: XSS.js,
          utm_link: '&#01;javascript:alert(1)', thumbnail_url: XSS.entity,
          pinner: { full_name: 'Snap &amp; Chef', image_small_url: XSS.tab },
          deep1: { d2: { d3: { d4: { d5: { d6: { d7: { leak_url: XSS.js } } } } } } }
        }
      }];
    }
    if (q.includes('FROM competitor_boards')) {
      return [{
        id: 901, board_id: 'brd_sweep_1', name: 'Dinner Recipes', url: '/chef/dinner-recipes/',
        image_cover_url: XSS.safePinProtoRel, pin_count: 15, follower_count: 20,
        board_vase: [
          { text: 'Bad Vase', url: '&#01;javascript:alert(1)', link: XSS.evilProtoRel, image_url: XSS.backslash, thumbnail_url: XSS.tab, utm_link: XSS.entity },
          { text: 'Good Vase', url: '/ideas/dinner/123/', link: XSS.safePinProtoRel, image_url: XSS.safePinProtoRel }
        ],
        metadata: { image_cover_url: XSS.js }
      }];
    }
    if (q.includes('GROUP BY board_name') && q.includes('FROM direct_pins')) return [{ board_name: 'Dinner Recipes', count: 2 }];
    if (q.includes('FROM classified_cp')) return [{ catalog_total: 2, external_pins_total: 0, qualified_total: 1, ranked_total: 0, active_serp_total: 0, vault_serp_total: 0, high_velocity_total: 0 }];
    if (q.includes('FROM universal_master_pins') && q.includes('SELECT COUNT(*)') && !q.includes('LIMIT')) return [{ total: 2 }];
    if (q.includes('FROM universal_master_pins')) {
      return [
        { pin_id: '100000000000851', account_username: 'sweep_chef', title: 'Archived Pin 1', image_url: XSS.tab, link: XSS.backslash, saves: 30, repins: 5, annotations: sampleAnns },
        { pin_id: '100000000000852', account_username: 'sweep_chef', title: 'Archived Pin 2', image_url: XSS.safePinProtoRel, link: 'https://example.com/pin2', saves: 40, repins: 8, annotations: ['Plain Tag'] }
      ];
    }
    return [];
  });

  const campTracked = (await getCampaignTrackedPinsSummary(sweepSql, { folderId: 10, workspaceId: 1 })).items;
  assert.deepEqual(campTracked.map((r) => [r.image_url, r.destination_url]), [[null, null], [null, null], [XSS.expectedSafePinUrl, 'https://example.com/recipe']]);

  const campSeeds = await listCampaignPinGraphSeeds(sweepSql, { folderId: 10, workspaceId: 1 });
  assert.deepEqual(campSeeds.map((r) => r.image_url), [null, null, XSS.expectedSafePinUrl]);

  const creatorTracked = await listCreatorTrackedPins(sweepSql, { workspaceId: 1, competitorId: 333 });
  assert.deepEqual(creatorTracked.items.map((r) => [r.image_url, r.destination_url]), [[null, null], [null, null], [XSS.expectedSafePinUrl, 'https://example.com/tracked']]);

  const allPins = await listCompetitorAccountPins(sweepSql, 333, { workspaceId: 1 });
  assert.equal(allPins.pins.length, 2);
  assert.deepEqual([allPins.pins[0].pin_id, allPins.pins[0].image_url, allPins.pins[0].destination_url, allPins.pins[1].image_url], ['100000000000851', '', '', XSS.expectedSafePinUrl]);
  assert.deepEqual([allPins.pins[0].annotations[0].url, allPins.pins[0].annotations[0].link, allPins.pins[0].annotations[1].url, allPins.pins[0].annotations[1].link], [undefined, undefined, XSS.expectedSafePinUrl, 'https://example.com/ann']);

  const detail = await getCompetitorDetail(sweepSql, 333);
  assert.deepEqual([detail.profile.avatar_url, detail.profile.website_url], [null, null]);
  for (const k of ['website_url', 'avatar_url', 'profile_url', 'url', 'link', 'utm_link', 'tracked_link', 'thumbnail_url', 'video_url']) {
    assert.equal(detail.profile.metadata[k], undefined, `profile.metadata.${k} must be stripped`);
  }
  assert.deepEqual(
    [detail.profile.metadata.image_url, detail.profile.metadata.destination_url, detail.profile.metadata.pinner.full_name, detail.profile.metadata.pinner.image_small_url, detail.profile.metadata.pinner.image_medium_url, detail.profile.metadata.nested.website_url, detail.profile.metadata.nested.avatar_url],
    [XSS.expectedSafePinUrl, 'https://example.com/ok', 'Bad & Chef', undefined, XSS.expectedSafePinUrl, undefined, XSS.expectedSafePinUrl]
  );
  for (const k of ['website_url', 'avatar_url', 'url', 'utm_link', 'thumbnail_url']) {
    assert.equal(detail.snapshots[0].metadata[k], undefined, `snapshot.metadata.${k} must be stripped`);
  }
  assert.deepEqual([detail.snapshots[0].metadata.pinner.full_name, detail.snapshots[0].metadata.pinner.image_small_url, detail.snapshots[0].metadata.image_url], ['Snap & Chef', undefined, XSS.expectedSafePinUrl]);
  assertSanitizedBoardVase(detail.boards[0]);

  const compBoards = await getCompetitorBoards(sweepSql, 333, { username: 'sweep_chef' });
  assertSanitizedBoardVase(compBoards[0]);

  const boardDetail = await getOrSyncBoardDetail(sweepSql, 'sweep_chef', 'Dinner Recipes', { readOnly: true });
  assertSanitizedBoardVase(boardDetail, { checkAllFive: false });

  const badBoardDetailSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles')) return [{ id: 333, username: 'sweep_chef' }];
    if (q.includes('FROM competitor_boards')) {
      return [{ id: 902, board_id: 'brd_bad', name: 'Bad Board', url: XSS.backslash, image_cover_url: XSS.tab, board_vase: [{ text: 'T', url: XSS.evilProtoRel, link: XSS.tab, image_url: XSS.js }] }];
    }
    return [];
  });
  const badBoardDetail = await getOrSyncBoardDetail(badBoardDetailSql, 'sweep_chef', 'Bad Board', { readOnly: true });
  assert.deepEqual([badBoardDetail.url, badBoardDetail.image_cover_url], [null, null]);

  for (const [label, payload] of Object.entries({ campTracked, campSeeds, creatorTracked, allPins, detail, compBoards, boardDetail, badBoardDetail })) {
    assert.equal(XSS.dangerousRe.test(JSON.stringify(payload)), false, `${label} must not leak dangerous URL schemes or non-Pinterest protocol-relative hosts`);
  }
}
