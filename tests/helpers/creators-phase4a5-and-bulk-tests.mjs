/**
 * tests/helpers/creators-phase4a5-and-bulk-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3F (V6 symmetric workspace ownership + bulk/autoDiscover):
 * Symmetric 3-table creator isolation (`WS1 === WSN`) on GET /api/creators/pins, atomic DELETE/unlink
 * orphan reaping without retired `cp.source_folder_id`, strictly scoped WS2 enrollment (never mutating WS1),
 * bulk-remove orphan reaping, and autoDiscover + listFolderCreators avatar_url sanitization.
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
import { upsertWatchlistItem } from '../../src/modules/workspaces/tracking.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';

export async function runPhase4A5GuardsTests() {
  const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
  const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

  // 1. V6 Symmetric Isolation: retired GET /api/creators/pins returns 404; canonical GET /api/creators/all-pins uses symmetric V6 ownership with zero cp.source_folder_id or WS1 asymmetry
  const p23Sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return [{ id: 701, username: 'ws1_folder_creator', owned: true, other_workspace_count: 0, has_full_sweep: true }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 701, username: 'ws1_folder_creator', has_full_sweep: true }];
    }
    if (q.includes('FROM universal_master_pins')) {
      return q.includes('SELECT COUNT(*)') ? [{ total: 1 }] : [{ pin_id: '100000000000701', creator_username: 'ws1_folder_creator', title: 'Folder Pin', save_count: 20, repin_count: 5, full_count: 1, total_count: 1 }];
    }
    return [];
  });
  const p23App = makeTestApp({ sql: p23Sql });
  try {
    const retiredRes = await p23App.inject({ method: 'GET', url: '/api/creators/pins?limit=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.equal(retiredRes.statusCode, 404);
    assert.equal(retiredRes.json().success, false);
    assert.equal(retiredRes.json().ok, undefined);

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

  // 2. V6 Atomic Unlink & Orphan Reap: DELETE /api/creators on shared creator unlinks ONLY WS1 and reaps atomically without cp.source_folder_id
  const delSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return [{ id: 77, username: 'shared_creator_v6', owned: true, other_workspace_count: 1 }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 77, username: 'shared_creator_v6' }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 11, workspace_id: 1, name: 'WS1 Folder' }];
    }
    if (q.includes('DELETE FROM folder_competitor_items')) return [{ id: 901 }];
    if (/SELECT cp\.id\s+FROM competitor_profiles cp/i.test(q)) return [];
    return [];
  });
  const delApp = makeTestApp({ sql: delSql });
  try {
    const delRes = await delApp.inject({ method: 'DELETE', url: '/api/creators?id=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().unlinked_only, true);
    assert.equal(delRes.json().purged, false);
    assert.equal(delSql.calls.some((c) => /source_folder_id/i.test(c.sql)), false, 'V6 deleteCompetitor must never touch retired cp.source_folder_id');
    assert.ok(delSql.calls.some((c) => /SELECT cp\.id\s+FROM competitor_profiles cp/i.test(c.sql)), 'deleteCompetitor must invoke atomic reapOrphanedCreatorsAfterUnlink');
    assert.equal(delSql.calls.some((c) => /DELETE FROM competitor_profiles\b/i.test(c.sql)), false, 'shared creator must not be purged while another workspace still owns it');

    await unlinkCreatorFromFolder(delSql, 11, 77, { workspaceId: 1 });
    assert.equal(delSql.calls.some((c) => /source_folder_id/i.test(c.sql)), false, 'unlinkCreatorFromFolder must never touch retired cp.source_folder_id');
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
    const coRes = await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'shared_api_creator' } });
    assert.equal(coRes.statusCode, 200);
    assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'shared_api_creator'));
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'shared_api_creator'), false, 'WS2 POST /api/creators must never auto-enroll WS1');

    const ws3CoRes = await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'ws3_private_creator' } });
    assert.equal(ws3CoRes.statusCode, 200);
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false);
    assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'ws3_private_creator'));

    await linkCreatorToFolder(coSql, 22, 67, { workspaceId: 2 });
    assert.ok(fci.some((f) => f.workspace_id === 2 && f.competitor_id === 67));
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'shared_folder_creator'), false);

    await bulkPulseTrackFolderCreators(coSql, 22, { usernames: ['shared_bulk_creator'], sync_now: false }, { workspaceId: 2 });
    assert.ok(fci.some((f) => f.workspace_id === 2 && f.competitor_id === 68));
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'shared_bulk_creator'), false);

    await upsertWatchlistItem(coSql, { workspaceId: 2, entityType: 'creator', entityKey: 'shared_wl_creator' });
    assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'shared_wl_creator'));
    assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'shared_wl_creator'), false);

    await trackCompetitor(coSql, { username: 'shared_track_creator', workspaceId: 2 });
    assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'shared_track_creator'));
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

  // 1. V6 Bulk Remove: POST /api/folders/:id/creators/bulk-remove deletes folder links and reaps orphaned creators atomically without cp.source_folder_id
  const bulkRemSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 14, workspace_id: 1, name: 'Bulk Remove Campaign', metadata: {} }];
    }
    if (/creator_workspaces/i.test(q)) return [{ id: 77, username: 'c77', owned: true, other_workspace_count: 0 }];
    if (/SELECT cp\.id\s+FROM competitor_profiles cp/i.test(q)) return [{ id: 77 }, { id: 78 }];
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
    const orphanCheckIdx = bulkRemSql.calls.findIndex((c) => /SELECT cp\.id\s+FROM competitor_profiles cp/i.test(c.sql));
    const reapIdx = bulkRemSql.calls.findIndex((c) => /DELETE FROM competitor_profiles WHERE id = ANY/i.test(c.sql));
    assert.ok(delIdx >= 0 && orphanCheckIdx > delIdx && reapIdx > orphanCheckIdx, 'bulk-remove must check and reap orphaned creators after DELETE from folder_competitor_items');
    assert.equal(bulkRemSql.calls.some((c) => /source_folder_id/i.test(c.sql)), false, 'bulk-remove must never touch retired cp.source_folder_id');
  } finally {
    await bulkRemApp.close();
  }

  // 2. V6 AutoDiscover & avatar_url control-char strip: autoDiscoverFolderCreatorsForKeyword + listFolderCreators
  const folderCreatorsSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folder_items kfi') && q.includes('JOIN keyword_folders f')) {
      return [{ id: 22, name: 'WS2 Auto Campaign', metadata: {}, workspace_id: 2, auto_track_serp_creators: true }];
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
  assert.equal(autoInsertCall.sql.includes('source_folder_id'), false, 'autoDiscover must never reference retired cp.source_folder_id');
  assert.equal(autoInsertCall.sql.includes('preserved_ws1'), false, 'autoDiscover must be symmetric with zero WS1 preservation hacks');
  assert.ok(autoInsertCall.sql.includes('enrolled_watchlist AS ('), 'autoDiscover must symmetrically enroll creator into workspace_watchlist');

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
