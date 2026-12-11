/**
 * tests/helpers/t05-phase4a5-closure-tests.mjs
 *
 * Suite 05: Phase 4A.5 P1-1 unified keyword lifecycle, P2-5 explicit linking, P3-1 sync pause parity, and P2-2 dossier XSS.
 */

import assert from 'node:assert/strict';
import {
  updateKeywordSettings,
  addKeyword,
  resolveKeywordBySlug
} from '../../src/modules/keywords/settings.mjs';
import { assertKeywordInWorkspace } from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runPhase4A5UnifiedLifecycleTests() {
  // 1. V6 symmetric assertKeywordInWorkspace via workspace_keywords + keyword_folder_items (WS1 === WSN)
  const ws1UngroupedSql = createMockSql((q, vals) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const kid = Number(vals[0]);
      const wid = Number(vals[vals.length - 1]);
      if (kid === 77 && wid === 1) return [{ owned: true, other_workspace_count: 0 }];
      if (kid === 77 && wid === 2) return [{ owned: false, other_workspace_count: 1 }];
      if (kid === 88 && wid === 1) return [{ owned: false, other_workspace_count: 1 }];
      return [{ owned: false, other_workspace_count: 0 }];
    }
    if (/FROM tracked_keywords/i.test(q) && /LIMIT 1/i.test(q)) {
      return Number(vals[0]) === 77 ? [{ id: 77, keyword: 'ws1 ungrouped', canonical_keyword: 'ws1-ungrouped', category: 'General' }] : [];
    }
    return [];
  });
  const ws1Own = await assertKeywordInWorkspace(ws1UngroupedSql, 77, 1);
  assert.deepEqual(ws1Own, { keyword_id: 77, owned: true, otherWorkspaceCount: 0 });
  await assert.rejects(() => assertKeywordInWorkspace(ws1UngroupedSql, 77, 2), (err) => err?.status === 404);
  await assert.rejects(() => assertKeywordInWorkspace(ws1UngroupedSql, 88, 1), (err) => err?.status === 404);

  // updateKeywordSettings succeeds on standalone WS1 keyword via assertKeywordInWorkspace
  const updatedUngrouped = await updateKeywordSettings(ws1UngroupedSql, 77, { target_pin_count: 40 }, { workspaceId: 1 });
  assert.equal(updatedUngrouped.target_pin_count, 40);

  // Folder-less WS1 resolveKeywordBySlug(autoCreate=true) succeeds with targetFolderId=null and links workspace_keywords
  const folderlessWs1Sql = createMockSql((q) => {
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 78, keyword: 'ws1 slug solo', category: 'Organic Search', target_pin_count: 20 }];
    return [];
  });
  const ws1SlugRow = await resolveKeywordBySlug(folderlessWs1Sql, 'ws1-slug-solo', true, { workspaceId: 1 });
  assert.equal(ws1SlugRow.id, 78);
  assert.equal(folderlessWs1Sql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql)), false);
  assert.ok(folderlessWs1Sql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql)));

  // 2. V6 symmetric WS2 co-enrollment links strictly WS2 (workspace_keywords + folder 21) without touching WS1, omitting private fields
  const opOrder = [];
  const preserveSql = createMockSql((q, vals) => {
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      return [{ id: 21, name: 'WS2 Target', workspace_id: 2, metadata: {} }];
    }
    if (/SELECT id, keyword, canonical_keyword, category\s+FROM tracked_keywords/i.test(q)) {
      return [{
        id: 777, keyword: 'ws1 ungrouped gem', canonical_keyword: 'ws1-ungrouped-gem', category: 'Food',
        is_active: true, target_pin_count: 30, inspection_mode: 'full_catalog',
        top_pin_title: 'Private WS1 Title', top_pin_image: 'https://private.example/img.jpg',
        avg_daily_velocity: 145
      }];
    }
    if (/INSERT INTO workspace_keywords/i.test(q)) {
      opOrder.push(`ws_${vals[0]}_kw_${vals[1]}`);
      return [];
    }
    if (/INSERT INTO keyword_folder_items/i.test(q)) {
      opOrder.push(`link_fid_${vals[0]}_kw_${vals[2] ?? vals[1]}`);
      return [];
    }
    return [];
  });
  const ws2CoEnrolled = await addKeyword(preserveSql, {
    keyword: 'ws1 ungrouped gem', workspaceId: 2, folderId: 21
  }, { workspaceId: 2, folderId: 21, autoLinkDefaultFolder: false });
  assert.equal(ws2CoEnrolled.id, 777);
  assert.equal(ws2CoEnrolled.top_pin_title, undefined);
  assert.equal(ws2CoEnrolled.top_pin_image, undefined);
  assert.equal(ws2CoEnrolled.avg_daily_velocity, undefined);
  assert.deepEqual(opOrder, ['ws_2_kw_777', 'link_fid_21_kw_777']);
  assert.equal(preserveSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false);

  // 3. V6 symmetric folder-less shared keyword registers cleanly into caller's workspace_keywords without mutating tracked_keywords or leaking private fields
  const unlinkedSharedSql = createMockSql((q) => {
    if (/SELECT id, keyword, canonical_keyword, category\s+FROM tracked_keywords/i.test(q)) {
      return [{ id: 888, keyword: 'ws2 private term', canonical_keyword: 'ws2-private-term', category: 'General', top_pin_title: 'WS2 Private' }];
    }
    return [];
  });
  const ws1SharedAdd = await addKeyword(unlinkedSharedSql, { keyword: 'ws2 private term', workspaceId: 1 }, { workspaceId: 1 });
  assert.equal(ws1SharedAdd.id, 888);
  assert.equal(ws1SharedAdd.top_pin_title, undefined);
  assert.ok(unlinkedSharedSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(1) && c.values.includes(888)));
  assert.equal(unlinkedSharedSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false);
}

export async function runPhase4A5ExplicitFolderLinkTests() {
  const wsRows = [
    { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 2 }
  ];
  const linkedFids = [];
  const folderItemsSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      const fid = Number(vals[0]);
      return fid === 21 ? [{ id: 21, name: 'WS2 Second Folder', workspace_id: 2, metadata: {} }] : [];
    }
    if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) {
      return [{ id: 20 }];
    }
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 921, keyword: 'folder21 keyword', category: 'General', target_pin_count: 20 }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 923 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) {
      linkedFids.push(Number(vals[0]));
      return [{ keyword_id: 921 }];
    }
    return [];
  });

  const app = makeTestApp({ sql: folderItemsSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const res = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => app.inject({
        method: 'POST',
        url: '/api/folders/21/items',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
        payload: JSON.stringify({ keywords: ['folder21 keyword'] })
      })
    );
    assert.equal(res.statusCode, 200);
    assert.equal(linkedFids.includes(20), false, 'Must NEVER link to WS2 oldest folder #20');
    assert.equal(linkedFids.every((fid) => fid === 21), true, 'Must link strictly to target folder #21');
    assert.equal(folderItemsSql.calls.some((c) => /ORDER BY id ASC LIMIT 1/i.test(c.sql)), false);
  } finally {
    await app.close();
  }

  // Direct addKeyword without autoLinkDefaultFolder skips oldest-folder lookup for WS2
  const directSql = createMockSql((q) => {
    if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 20 }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 922, keyword: 'campaign helper kw', category: 'General', target_pin_count: 20 }];
    return [];
  });
  const directRow = await addKeyword(directSql, { keyword: 'campaign helper kw', workspaceId: 2 });
  assert.equal(directRow.id, 922);
  assert.equal(directSql.calls.some((c) => /ORDER BY id ASC LIMIT 1/i.test(c.sql)), false);
  assert.equal(directSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql)), false);
}

export async function runPhase4A5SyncPauseParityTests() {
  const wsRows = [
    { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 }
  ];
  const pauseSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      if (fid === 31) return [{ id: 31, name: 'SERP Off', workspace_id: 1, serp_crawl_enabled: false, metadata: {} }];
      if (fid === 32) return [{ id: 32, name: 'Meta Paused', workspace_id: 1, serp_crawl_enabled: true, metadata: { status: 'paused' } }];
    }
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'sync test kw', target_pin_count: 20 }];
    return [];
  });

  const app = makeTestApp({ sql: pauseSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  let outboundCalls = 0;
  try {
    await withMockedGlobalFetch(
      async () => {
        outboundCalls += 1;
        return new Response(null, { status: 204 });
      },
      async () => {
        for (const execution_mode of ['fleet', 'direct']) {
          const rDisabled = await app.inject({
            method: 'POST', url: '/api/keywords/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ keyword_id: 801, folder_id: 31, execution_mode })
          });
          assert.equal(rDisabled.statusCode, 409, `${execution_mode} must return 409 when serp_crawl_enabled=false`);
          assert.equal(rDisabled.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');

          const rMetaPaused = await app.inject({
            method: 'POST', url: '/api/keywords/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
            payload: JSON.stringify({ keyword_id: 801, folder_id: 32, execution_mode })
          });
          assert.equal(rMetaPaused.statusCode, 409, `${execution_mode} must return 409 when folder metadata is paused`);
          assert.equal(rMetaPaused.json().error, 'FOLDER_CRAWLING_PAUSED');
        }
        assert.equal(outboundCalls, 0, 'Paused syncs must perform 0 outbound calls');

        // force: true bypasses pause guard in fleet mode
        const rForced = await app.inject({
          method: 'POST', url: '/api/keywords/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ keyword_id: 801, folder_id: 32, execution_mode: 'fleet', force: true })
        });
        assert.equal(rForced.statusCode, 202);
        assert.equal(outboundCalls, 1);
      }
    );
  } finally {
    await app.close();
  }
}

export async function runPhase4A5SerpDossierXssTests() {
  const xssJs = 'javascript:alert(1)';
  const xssEntity = '&#106;avascript:alert(2)';
  const xssCtrl = 'java&#x09;script:alert(3)';
  const safeAvatar = 'https://i.pinimg.com/75x75/safe-avatar.jpg';
  const wsRows = [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];

  const makeDossierSql = (boardUrlVal, avatarOverride) => createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/FROM universal_master_pins/i.test(q)) {
      return [{
        pin_id: '900111222333',
        title: 'Dossier &amp; Safe',
        description: 'Desc &amp; Clean',
        destination_url: xssEntity,
        image_url: xssCtrl,
        clean_domain: 'example.com',
        creator_username: 'chef_safe',
        board_name: 'Dinner &amp; Bowls',
        save_count: 120,
        repin_count: 45,
        daily_save_velocity: 8,
        metadata: {
          board_url: boardUrlVal,
          pinner: { username: 'chef_safe', full_name: 'Chef &amp; Co', image_small_url: safeAvatar }
        }
      }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{
        id: 50,
        username: 'chef_safe',
        display_name: 'Chef &amp; Co',
        avatar_url: avatarOverride,
        follower_count: 5000
      }];
    }
    return [];
  });

  // 1. Poisoned competitor_profile.avatar_url falls back to valid pinner.image_small_url; relative board_url preserved; XSS image_url/destination_url stripped
  const dossier1 = await fetchUniversalPinDossier({
    sql: makeDossierSql('/chef_safe/dinner-recipes/', xssJs),
    pinId: '900111222333',
    workspaceId: 1,
    focusedKeywordId: 77
  });
  assert.equal(dossier1.success, true);
  assert.equal(dossier1.focused_keyword_id, 77);
  assert.equal(dossier1.creative.image_url, '');
  assert.equal(dossier1.creative.destination_url, '');
  assert.equal(dossier1.creator_summary.avatar_url, safeAvatar, 'Poisoned competitor avatar must fall back to safe pinner.image_small_url');
  assert.equal(dossier1.creative.board_url, 'https://www.pinterest.com/chef_safe/dinner-recipes/', 'Relative board_url must resolve against pinterest.com');
  assert.equal(dossier1.creator_summary.profile_url, 'https://www.pinterest.com/chef_safe/');

  // 2. Unified wire route GET /api/pins/:pin_id?keyword_id=77 strips poisoned board_url & image_url with 0 javascript: leaks, while retired keyword dossier/trajectory routes return 404
  const routeApp = makeTestApp({ sql: makeDossierSql(xssEntity, xssCtrl) });
  try {
    const res = await routeApp.inject({
      method: 'GET',
      url: '/api/pins/900111222333?keyword_id=77',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.focused_keyword_id, 77);
    assert.equal(body.creative.image_url, '');
    assert.equal(body.creative.destination_url, '');
    assert.equal(body.creator_summary.avatar_url, safeAvatar);
    assert.ok(!String(body.creative.board_url || '').toLowerCase().includes('javascript:'), 'Poisoned board_url must never leak javascript:');
    assert.equal(body.creator_summary.profile_url, 'https://www.pinterest.com/chef_safe/');

    const retiredDossier = await routeApp.inject({
      method: 'GET',
      url: '/api/keywords/pins/dossier?pin_id=900111222333&keyword_id=77',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(retiredDossier.statusCode, 404);
    const retiredTraj = await routeApp.inject({
      method: 'GET',
      url: '/api/keywords/pins/trajectory?pin_id=900111222333',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(retiredTraj.statusCode, 404);
  } finally {
    await routeApp.close();
  }
}
