/**
 * tests/helpers/creators-phase4a5-and-bulk-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3F (Phase 4A.5 + Phase 4A.6 bulk/autoDiscover):
 * WS1 folder-linked creator protection on GET /api/creators/pins, stale source_folder_id cleanup,
 * unowned default WS1 preservation on wid>1 co-enrollment, bulk-remove source_folder_id cleanup,
 * and autoDiscover WS1 preservation + listFolderCreators avatar_url sanitization.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { trackCompetitor } from '../../src/modules/creators/competitors-crud.mjs';
import { bulkPulseTrackFolderCreators } from '../../src/modules/keywords/folders-crud.mjs';
import {
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from '../../src/modules/keywords/folders-creators.mjs';
import { preserveUnownedWs1CreatorIfNeeded } from '../../src/modules/creators/competitors-seeds-and-admin.mjs';
import { upsertWatchlistItem } from '../../src/modules/workspaces/tracking.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';

export async function runPhase4A5GuardsTests() {
  const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
  const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

  // 1. P2-3: GET /api/creators/pins (WS1) protects WS1 folder-linked / source_folder_id / tracked-pin creators from standalone WS2 watchlist exclusion
  const p23Sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (q.includes('FROM universal_master_pins ump')) {
      return q.includes('SELECT COUNT(*)') ? [{ total: 1 }] : [{ pin_id: '100000000000701', account_username: 'ws1_folder_creator', title: 'Folder Pin', saves: 20, repins: 5 }];
    }
    return [];
  });
  const p23App = makeTestApp({ sql: p23Sql });
  try {
    const res = await p23App.inject({ method: 'GET', url: '/api/creators/pins?limit=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.equal(res.statusCode, 200);
    const umpQueries = p23Sql.calls.filter((c) => c.sql.includes('FROM universal_master_pins ump'));
    assert.equal(umpQueries.length, 2, 'Both SELECT and COUNT(*) queries must execute');
    for (const qObj of umpQueries) {
      assert.ok(qObj.sql.includes('AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.pin_id = ump.pin_id)'));
      assert.ok(qObj.sql.includes('SELECT 1 FROM competitor_profiles cp_ws1'));
      assert.ok(qObj.sql.includes('fci.competitor_id = cp_ws1.id AND kf.workspace_id = 1'));
      assert.ok(qObj.sql.includes('kf.id = cp_ws1.source_folder_id AND kf.workspace_id = 1'));
      assert.ok(qObj.sql.includes('wctp.workspace_id = 1 AND wctp.competitor_id = cp_ws1.id'));
    }
  } finally {
    await p23App.close();
  }

  // 2. P2-4(A): WS1 DELETE /api/creators on shared creator AND unlinkCreatorFromFolder clear stale source_folder_id
  const delSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return [{ owned: true, other_workspace_count: 1 }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 77, username: 'shared_with_source_folder' }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 11, workspace_id: 1, name: 'WS1 Folder' }];
    }
    if (q.includes('DELETE FROM folder_competitor_items')) return [{ id: 901 }];
    return [];
  });
  const delApp = makeTestApp({ sql: delSql });
  try {
    const delRes = await delApp.inject({ method: 'DELETE', url: '/api/creators?id=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().unlinked_only, true);
    assert.equal(delRes.json().purged, false);
    const clearSourceCall = delSql.calls.find((c) => /UPDATE competitor_profiles cp[\s\S]*SET source_folder_id = NULL/i.test(c.sql));
    assert.ok(clearSourceCall, 'deleteCompetitor must clear cp.source_folder_id = NULL when owned by deleted workspace or dangling');
    assert.ok(clearSourceCall.values.includes(77) && clearSourceCall.values.includes(1));

    await unlinkCreatorFromFolder(delSql, 11, 77, { workspaceId: 1 });
    const unlinkClearCall = delSql.calls.find((c) => /UPDATE competitor_profiles SET source_folder_id = NULL/i.test(c.sql));
    assert.ok(unlinkClearCall, 'unlinkCreatorFromFolder must clear source_folder_id = NULL when matching unlinked folder');
    assert.deepEqual(unlinkClearCall.values, [77, 11]);
  } finally {
    await delApp.close();
  }

  // 3. P2-4(B): WS2 co-enrollment of unowned default WS1 creator preserves WS1 across ALL 4 entry points,
  //    while WS2 co-enrollment of WS3-private creator NEVER enrolls WS1
  const profiles = [
    { id: 66, username: 'unowned_default_api', display_name: 'Unowned API', is_active: true, source_folder_id: null },
    { id: 67, username: 'unowned_default_folder', display_name: 'Unowned Folder', is_active: true, source_folder_id: null },
    { id: 68, username: 'unowned_default_bulk', display_name: 'Unowned Bulk', is_active: true, source_folder_id: null },
    { id: 69, username: 'unowned_default_wl', display_name: 'Unowned WL', is_active: true, source_folder_id: null },
    { id: 70, username: 'unowned_default_track', display_name: 'Unowned Track', is_active: true, source_folder_id: null },
    { id: 88, username: 'ws3_private_creator', display_name: 'WS3 Private', is_active: true, source_folder_id: null }
  ];
  const watchlist = [{ workspace_id: 3, entity_type: 'creator', entity_key: 'ws3_private_creator' }];
  const fci = [];
  const folders = [{ id: 22, workspace_id: 2, name: 'WS2 Folder', metadata: {} }];

  const coSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 },
        { id: 3, name: 'Workspace 3', slug: 'ws-3', icon: 'star', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return folders.filter((f) => f.id === Number(vals[0]) && f.workspace_id === Number(vals[1]));
    }
    if (q.includes('FROM competitor_profiles cp') && q.includes('AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)')) {
      const cid = vals[0] !== null ? Number(vals[0]) : null;
      const uname = String(vals[2] || '').toLowerCase();
      const match = profiles.find((p) => (cid && p.id === cid) || (uname && p.username === uname));
      if (!match) return [];
      const hasAnyOwner = watchlist.some((w) => w.entity_key === match.username) || fci.some((f) => f.competitor_id === match.id) || Boolean(match.source_folder_id);
      return hasAnyOwner ? [] : [{ id: match.id, username: match.username }];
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
      const isHardcodedWs1 = q.includes("VALUES (1, 'creator'");
      const wid = isHardcodedWs1 ? 1 : Number(vals[0]);
      const key = isHardcodedWs1 ? String(vals[0]).toLowerCase() : String(vals[2] || vals[1]).toLowerCase();
      if (!watchlist.some((w) => w.workspace_id === wid && w.entity_key === key)) {
        watchlist.push({ workspace_id: wid, entity_type: 'creator', entity_key: key });
      }
      return [{ id: watchlist.length, workspace_id: wid, entity_type: 'creator', entity_key: key, sweep_mode: 'metrics_only', is_paused: false }];
    }
    if (/INSERT INTO folder_competitor_items/i.test(q)) {
      if (q.includes('WITH target_handles')) {
        const names = Array.isArray(vals[0]) ? vals[0] : [];
        return names.map((u) => {
          const p = profiles.find((x) => x.username === u);
          if (p && !fci.some((f) => f.folder_id === 22 && f.competitor_id === p.id)) {
            fci.push({ folder_id: 22, workspace_id: 2, competitor_id: p.id });
          }
          return { folder_id: 22, competitor_id: p?.id || 0 };
        });
      }
      const [fid, wid, cid] = [Number(vals[0]), Number(vals[1]), Number(vals[2])];
      if (!fci.some((f) => f.folder_id === fid && f.competitor_id === cid)) {
        fci.push({ folder_id: fid, workspace_id: wid, competitor_id: cid });
      }
      return [{ folder_id: fid, workspace_id: wid, competitor_id: cid }];
    }
    if (/INSERT INTO competitor_profiles/i.test(q)) {
      const uname = String(vals[0]).toLowerCase();
      const found = profiles.find((p) => p.username === uname);
      return [found || { id: 999, username: uname }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      const arg = vals[0];
      return profiles.filter((p) => p.id === Number(arg) || p.username === String(arg || '').toLowerCase());
    }
    return [];
  });

  const coApp = makeTestApp({ sql: coSql });
  try {
    const coRes = await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'unowned_default_api' } });
    assert.equal(coRes.statusCode, 200);
    assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_api'), 'WS1 must be preserved when WS2 co-enrolls unowned default creator via POST /api/creators');
    assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'unowned_default_api'));
    assert.equal(coSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

    const ws3CoRes = await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'ws3_private_creator' } });
    assert.equal(ws3CoRes.statusCode, 200);
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false, 'WS2 co-enrolling WS3-private creator must NEVER enroll WS1');
    assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'ws3_private_creator'));

    await linkCreatorToFolder(coSql, 22, 67, { workspaceId: 2 });
    assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_folder'), 'linkCreatorToFolder must preserve unowned WS1 creator');
    await linkCreatorToFolder(coSql, 22, 88, { workspaceId: 2 });
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false);

    await bulkPulseTrackFolderCreators(coSql, 22, { usernames: ['unowned_default_bulk'], sync_now: false }, { workspaceId: 2 });
    assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_bulk'), 'bulkPulseTrackFolderCreators must preserve unowned WS1 creator');

    await upsertWatchlistItem(coSql, { workspaceId: 2, entityType: 'creator', entityKey: 'unowned_default_wl' });
    assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_wl'), 'upsertWatchlistItem must preserve unowned WS1 creator');
    await upsertWatchlistItem(coSql, { workspaceId: 2, entityType: 'creator', entityKey: 'ws3_private_creator' });
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false);

    await trackCompetitor(coSql, { username: 'unowned_default_track', workspaceId: 2 });
    assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_track'), 'trackCompetitor must preserve unowned WS1 creator');

    const dummySql = createMockSql(() => [{}]);
    const dummyRes = await preserveUnownedWs1CreatorIfNeeded(dummySql, { workspaceId: 2, username: 'any_handle' });
    assert.equal(dummyRes.preservedWs1, false);
    assert.equal(dummySql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), false);
  } finally {
    await coApp.close();
  }
}

export async function runPhase4A6BulkAndAutoDiscoverTests() {
  const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
  const xssTab = 'java&#x09;script:alert(1)';
  const xssEvilProtoRel = '//evil.example.com/xss.jpg';
  const safePinProtoRel = '//i.pinimg.com/736x/ab/cd.jpg';
  const expectedSafePinUrl = 'https://i.pinimg.com/736x/ab/cd.jpg';
  const dangerousRe = /javascript:|&#106;avascript:|java&#x09;script:|&#01;javascript:|data:text\/html|vbscript:|evil\.example\.com/i;

  // 1. P2-1(A): POST /api/folders/:id/creators/bulk-remove clears stale competitor_profiles.source_folder_id = NULL
  const bulkRemSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 14, workspace_id: 1, name: 'Bulk Remove Campaign', metadata: {} }];
    }
    if (q.includes('WITH creator_workspaces')) return [{ owned: true, other_workspace_count: 0 }];
    if (q.includes('FROM competitor_profiles')) return [{ id: 77, username: 'c77' }];
    if (q.includes('DELETE FROM folder_competitor_items')) return [{ competitor_id: 77 }, { competitor_id: 78 }];
    return [];
  });
  const bulkRemApp = makeTestApp({ sql: bulkRemSql });
  try {
    const res = await bulkRemApp.inject({
      method: 'POST',
      url: '/api/folders/14/creators/bulk-remove',
      headers: ws1Headers,
      remoteAddress: '127.0.0.16',
      payload: { competitor_ids: [77, 78] }
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().removed_count, 2);
    const delIdx = bulkRemSql.calls.findIndex((c) => /DELETE FROM folder_competitor_items/i.test(c.sql));
    const clrIdx = bulkRemSql.calls.findIndex((c) => /UPDATE competitor_profiles SET source_folder_id = NULL/i.test(c.sql));
    assert.ok(delIdx >= 0 && clrIdx > delIdx, 'bulk-remove must clear competitor_profiles.source_folder_id = NULL after DELETE');
    assert.deepEqual(bulkRemSql.calls[clrIdx].values, [[77, 78], 14]);
  } finally {
    await bulkRemApp.close();
  }

  // 2. P2-1(B) & avatar_url control-char strip: autoDiscoverFolderCreatorsForKeyword + listFolderCreators
  const folderCreatorsSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folder_items kfi JOIN keyword_folders f')) {
      return [{ id: 22, name: 'WS2 Auto Campaign', metadata: {}, workspace_id: 2 }];
    }
    if (q.includes('INSERT INTO folder_competitor_items')) return [{ id: 501 }];
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 22, workspace_id: 2, name: 'WS2 Auto Campaign', metadata: {} }];
    }
    if (q.includes('FROM folder_competitor_items fci') && q.includes('ORDER BY fci.added_at DESC')) {
      return [
        { competitor_id: 101, username: 'tab_xss_creator', display_name: 'Tab XSS', avatar_url: xssTab, monthly_reach: 5000, profile_views: 10000 },
        { competitor_id: 102, username: 'evil_proto_creator', display_name: 'Evil Proto', avatar_url: xssEvilProtoRel, monthly_reach: 5000, profile_views: 10000 },
        { competitor_id: 103, username: 'safe_pin_creator', display_name: 'Safe Pin', avatar_url: safePinProtoRel, monthly_reach: 5000, profile_views: 10000 }
      ];
    }
    if (q.includes('WITH all_folder_pins AS') && q.includes('FROM folder_creators_serp fcs')) {
      return [
        { id: '101', competitor_id: 101, username: 'tab_xss_creator', display_name: 'Tab XSS', avatar_url: xssTab, monthly_reach: 5000, profile_views: 10000, is_linked: true, pin_count: 3 },
        { id: '103', competitor_id: 103, username: 'safe_pin_creator', display_name: 'Safe Pin', avatar_url: safePinProtoRel, monthly_reach: 5000, profile_views: 10000, is_linked: true, pin_count: 2 }
      ];
    }
    return [];
  });
  const autoRes = await autoDiscoverFolderCreatorsForKeyword(folderCreatorsSql, 900);
  assert.equal(autoRes.discovered, 1);
  const autoInsertCall = folderCreatorsSql.calls.find((c) => c.sql.includes('INSERT INTO folder_competitor_items'));
  assert.ok(autoInsertCall, 'autoDiscoverFolderCreatorsForKeyword must execute folder_competitor_items CTE');
  assert.ok(autoInsertCall.sql.includes('cp.source_folder_id'), 'alive_target_profiles must select cp.source_folder_id');
  assert.ok(autoInsertCall.sql.includes('preserved_ws1 AS (') && autoInsertCall.sql.includes("SELECT 1, 'creator'"), 'autoDiscover must include preserved_ws1 CTE');
  assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = atp.id)'));
  assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww'));
  assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = atp.source_folder_id)'));
  assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = atp.id)'));

  const listedCreators = await listFolderCreators(folderCreatorsSql, 22, { workspaceId: 2 });
  assert.equal(listedCreators[0].avatar_url, null, 'listFolderCreators must strip tab-obfuscated javascript: avatar_url');
  assert.equal(listedCreators[1].avatar_url, null, 'listFolderCreators must reject non-Pinterest protocol-relative avatar_url');
  assert.equal(listedCreators[2].avatar_url, expectedSafePinUrl, 'listFolderCreators must promote Pinterest CDN protocol-relative avatar_url');

  const discoveredCreators = await listFolderCreatorsWithDiscovery(folderCreatorsSql, 22, { workspaceId: 2 });
  assert.equal(discoveredCreators.all_creators[0].avatar_url, null);
  assert.equal(discoveredCreators.all_creators[1].avatar_url, expectedSafePinUrl);

  assert.equal(dangerousRe.test(JSON.stringify(listedCreators)), false);
  assert.equal(dangerousRe.test(JSON.stringify(discoveredCreators)), false);
}
