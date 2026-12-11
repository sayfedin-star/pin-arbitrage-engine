/**
 * tests/helpers/t05-phase4a4-lifecycle-switch-tests.mjs
 *
 * Suite 05: Phase 4A.4 P1-2/P2-4 multi-workspace keyword isolation and P2-1a cross-workspace target_keyword closure.
 */

import assert from 'node:assert/strict';
import { addKeyword } from '../../src/modules/keywords/service.mjs';
import {
  slimSerpPinMetadata,
  getKeywordDisplacedPins
} from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { listKeywords } from '../../src/modules/keywords/serp-dossier-service.mjs';
import { listFolderCreatorsWithDiscovery } from '../../src/modules/keywords/folders-creators.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import {
  resolveKeywordCampaignSwitches
} from '../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runPhase4A4WorkspaceLifecycleTests() {
  const wsRows = [
    { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
  ];

  // 1. WS2 brand-new keyword with explicit folder_id -> links to folder 202; foreign folder_id -> 404 BEFORE any write
  const ws2NewSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      const [fid, wid] = vals;
      return (Number(fid) === 202 && Number(wid) === 2) ? [{ id: 202, name: 'WS2 Folder', workspace_id: 2, metadata: {} }] : [];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 910, keyword: 'ws2 brand new', category: 'General', target_pin_count: 20, is_active: true }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 911 }];
    return [];
  });
  const ws2App = makeTestApp({ sql: ws2NewSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const okCreate = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => ws2App.inject({
        method: 'POST', url: '/api/keywords',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword: 'ws2 brand new', folder_id: 202 })
      })
    );
    assert.equal(okCreate.statusCode, 200);
    assert.equal(okCreate.json().keyword.id, 910);
    assert.ok(ws2NewSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(202) && c.values.some((v) => Array.isArray(v) ? v.includes(910) : v === 910)));

    const preForeignCount = ws2NewSql.calls.filter((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)).length;
    const foreign404 = await ws2App.inject({
      method: 'POST', url: '/api/keywords',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
      payload: JSON.stringify({ keyword: 'should fail foreign', folder_id: 101 })
    });
    assert.equal(foreign404.statusCode, 404);
    assert.equal(ws2NewSql.calls.filter((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)).length, preForeignCount, 'Foreign folder_id must perform 0 tracked_keywords writes');

    const empty400 = await ws2App.inject({
      method: 'POST', url: '/api/keywords',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
      payload: JSON.stringify({ keyword: '   ' })
    });
    assert.equal(empty400.statusCode, 400);
  } finally {
    await ws2App.close();
  }

  // 2. V6 symmetric workspace_keywords: WS2 with 0 folders succeeds on POST /api/keywords by registering into workspace_keywords
  const ws2NoFolderSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 502, keyword: 'orphan ws2 kw', canonical_keyword: 'orphan-ws2-kw', category: 'General' }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 503 }];
    return [];
  });
  const ws2NoFolderApp = makeTestApp({ sql: ws2NoFolderSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const noFolder200 = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => ws2NoFolderApp.inject({
        method: 'POST', url: '/api/keywords',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword: 'orphan ws2 kw' })
      })
    );
    assert.equal(noFolder200.statusCode, 200);
    assert.equal(noFolder200.json().folder_id, null, 'POST /api/keywords without folder_id must stay ungrouped (0 oldest-folder auto-link)');
    assert.ok(ws2NoFolderSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(2)));
  } finally {
    await ws2NoFolderApp.close();
  }

  // 3. Existing WS1 keyword added by WS2 -> 0 tracked_keywords mutations, strips private fields, links workspace_keywords & WS2 folder_items
  const collisionSql = createMockSql((q) => {
    if (/FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 205 }];
    if (/SELECT id, keyword, canonical_keyword, category\s+FROM tracked_keywords/i.test(q)) {
      return [{
        id: 501, keyword: 'ws1 paused soup', canonical_keyword: 'ws1-paused-soup', category: 'Food',
        target_pin_count: 25, inspection_mode: 'top_pins',
        is_active: false, top_pin_title: 'WS1 Secret Top Pin', top_pin_image: 'https://secret.example/top.jpg',
        avg_daily_velocity: 88
      }];
    }
    return [];
  });
  const collided = await addKeyword(collisionSql, {
    keyword: 'WS1 Paused Soup',
    target_pin_count: 60,
    inspection_mode: 'full_catalog',
    workspaceId: 2
  }, { workspaceId: 2, requireWorkspaceOwnership: true, autoLinkDefaultFolder: true });
  assert.equal(collided.id, 501);
  assert.equal(collided.top_pin_title, undefined, 'Shared keyword response must omit private top_pin_title');
  assert.equal(collided.top_pin_image, undefined, 'Shared keyword response must omit private top_pin_image');
  assert.equal(collided.avg_daily_velocity, undefined, 'Shared keyword response must omit private avg_daily_velocity');
  assert.equal(collisionSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false, 'Cross-tenant collision must perform 0 tracked_keywords writes');
  assert.ok(collisionSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(2) && c.values.includes(501)));
  assert.ok(collisionSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(205) && c.values.includes(501) && c.values.includes(60)));

  // 4. WS1 ungrouped visibility + XSS wire URL sanitization across listKeywords, getKeywordDisplacedPins, getFolderCreators, status & delete
  const xss = '&#106;avascript:alert(1)';
  const ws1ReadSql = createMockSql((q) => {
    if (/WITH paged_keywords/i.test(q)) {
      return [{ id: 77, keyword: 'ws1 ungrouped', top_pin_title: 'Pie &amp; Tart', top_pin_image: xss, folders: [] }];
    }
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM keyword_serp_positions ksp/i.test(q)) {
      return [{
        pin_id: '900000000001', title: 'Soup &amp; Co', destination_url: xss, image_url: xss, board_name: 'Boards &amp; More',
        metadata: { pinner: { username: 'x', full_name: 'Chef &amp; Co', image_small_url: xss }, leaked_raw: 'javascript:alert(1)' }
      }];
    }
    if (/FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'F1', workspace_id: 1, metadata: {} }];
    if (/FROM folder_competitor_items/i.test(q)) {
      return [{ username: 'chef_xss', display_name: 'Chef &amp; Co', avatar_url: xss, monthly_reach: 1000, profile_views: 2000, is_linked: true, is_tracked: true }];
    }
    return [];
  });
  const kwList = await listKeywords(ws1ReadSql, { workspaceId: 1 });
  assert.equal(kwList[0].top_pin_title, 'Pie & Tart');
  assert.equal(kwList[0].top_pin_image, '');
  assert.ok(ws1ReadSql.calls.some((c) => /workspace_keywords/i.test(c.sql) && c.values.includes(1)));

  const slimXss = slimSerpPinMetadata({ pinner: { username: 'x', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(1)' } });
  assert.equal(slimXss.pinner.image_small_url, undefined);
  assert.equal(slimXss.pinner.full_name, 'Chef & Co');
  const slimSafe = slimSerpPinMetadata({ pinner: { username: 'x', image_small_url: 'https://i.pinimg.com/75x75/avatar.jpg' } });
  assert.equal(slimSafe.pinner.image_small_url, 'https://i.pinimg.com/75x75/avatar.jpg');

  const dispXss = await getKeywordDisplacedPins(ws1ReadSql, 77, { workspaceId: 1 });
  assert.equal(dispXss.pins[0].image_url, '');
  assert.equal(dispXss.pins[0].metadata?.pinner?.image_small_url, undefined);

  const fc = await listFolderCreatorsWithDiscovery(ws1ReadSql, 10, { workspaceId: 1 });
  assert.equal(fc.all_creators[0].avatar_url, null);
  assert.equal(fc.all_creators[0].display_name, 'Chef & Co');

  // Standalone workspace_keywords status toggle & delete succeed cleanly in V6
  const ungroupedSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/SELECT tk\.id FROM tracked_keywords tk/i.test(q) || /SELECT DISTINCT tk\.id/i.test(q)) return [{ id: 77 }];
    if (/INSERT INTO workspace_keywords|UPDATE workspace_keywords/i.test(q)) return [{ keyword_id: 77, is_active: false }];
    if (/FROM tracked_keywords\b/i.test(q)) return [{ id: 77, keyword: 'solo', canonical_keyword: 'solo', category: 'General', is_active: false }];
    return [];
  });
  const ungroupedApp = makeTestApp({ sql: ungroupedSql });
  try {
    const stRes = await ungroupedApp.inject({
      method: 'POST', url: '/api/keywords/status',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({ id: 77, is_active: false })
    });
    assert.equal(stRes.statusCode, 200);
    const delRes = await ungroupedApp.inject({
      method: 'DELETE', url: '/api/keywords?id=77',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(delRes.statusCode, 200);
    assert.ok(Array.isArray(delRes.json().purged_ids));
  } finally {
    await ungroupedApp.close();
  }
}

export async function runPhase4A4CrossWorkspaceSwitchTests() {
  const wsRows = [
    { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
  ];
  let dispatches = 0;
  const crossSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM tracked_keywords tk/i.test(q) && /LOWER\(tk\.keyword\) = ANY/i.test(q)) {
      if (vals.includes(2)) return [];
      return [{ kw: 'ws1 ff secret', workspace_id: 1, metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: false }];
    }
    if (/linked_count/i.test(q)) {
      return [{ linked_count: 0, total_linked_count: 1, has_active_serp: false, has_active_velocity: false }];
    }
    return [];
  });

  const app = makeTestApp({ sql: crossSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const r404 = await withMockedGlobalFetch(
      async () => {
        dispatches += 1;
        return new Response(null, { status: 204 });
      },
      () => app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ target_keyword: 'ws1 ff secret' })
      })
    );
    assert.equal(r404.statusCode, 404);
    assert.equal(r404.json().error, 'NOT_FOUND');
    assert.equal(dispatches, 0);
  } finally {
    await app.close();
  }

  const sw = await resolveKeywordCampaignSwitches(crossSql, 'ws1 ff secret', 2);
  assert.deepEqual(sw, { serpAllowed: false, velocityAllowed: false, blocked: true, foreignBlocked: true });

  const stage0Blocked = await runKeywordFleetDispatch({
    sql: crossSql,
    env: { TARGET_KEYWORD: 'ws1 ff secret', WORKSPACE_ID: '2' }
  });
  assert.equal(stage0Blocked.taskCount, 0);
  assert.equal(stage0Blocked.blocked, true);
  assert.equal(stage0Blocked.foreignBlocked, true);
  assert.equal(stage0Blocked.expansionSummary, null);
  assert.equal(crossSql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql) || /INSERT INTO tracked_keywords/i.test(c.sql)), false, 'WS2 must perform 0 tracked_keywords reactivations on foreign keyword');

  // Mode C emits all_serp_keyword_ids across all 20 matrix tasks
  const modeCSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM keyword_folders kf/i.test(q)) {
      return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 20 }];
    }
    if (/effective_serp_top_n/i.test(q)) {
      return [
        { id: 701, keyword: 'matcha a', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 },
        { id: 702, keyword: 'matcha b', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }
      ];
    }
    if (/FROM keyword_folder_items kfi/i.test(q)) return [{ id: 701 }, { id: 702 }];
    return [];
  });
  const modeCOut = await runKeywordFleetDispatch({ sql: modeCSql, env: { FOLDER_ID: '13', WORKSPACE_ID: '2', RUN_KEYWORD_EXPANSION: 'false' } });
  assert.equal(modeCOut.taskCount, 20);
  assert.equal(modeCOut.matrixTasks[0].all_serp_keyword_ids, '701,702');
  assert.equal(modeCOut.matrixTasks[19].all_serp_keyword_ids, '701,702');
}
