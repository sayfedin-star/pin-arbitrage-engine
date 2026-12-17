/**
 * tests/helpers/t05-phase4a5-closure-tests.mjs
 *
 * Suite 05: Shared-keyword V6 isolation/prune guards and Phase 4A.5 unified keyword lifecycle,
 * explicit folder linking, sync pause parity, and SERP dossier XSS sanitization tests.
 */

import assert from 'node:assert/strict';
import {
  updateKeywordSettings,
  batchRegisterKeywords,
  resolveKeywordBySlug
} from '../../src/modules/keywords/settings.mjs';
import {
  assertKeywordInWorkspace,
  ignoreAndRemoveSerpPin
} from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { pruneFolderPins } from '../../src/modules/keywords/folders-crud.mjs';
import { fetchUniversalPinDossier } from '../../src/modules/pins/dossier-reader.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { TWO_WS, GH_ENV, wsHeaders, withApp } from './t05-quotas-crossover-tests.mjs';

export async function runSharedKeyword409AndPruneTests() {
  // B1: resolveKeywordBySlug(autoCreate=true) scopes SELECT by workspace & links strictly workspace_keywords (0 oldest-folder auto-link)
  const b1Sql = createMockSql((q, vals) => {
    if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
      return Number(vals[vals.length - 1]) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
    }
    if (q.includes('SELECT id') && q.includes('FROM keyword_folders') && q.includes('WHERE workspace_id =')) {
      return Number(vals[0]) === 2 ? [{ id: 202 }] : [];
    }
    if (q.includes('INSERT INTO tracked_keywords')) return [{ id: 101, keyword: 'ws1 soup' }];
    return [];
  });
  const ws2Resolved = await resolveKeywordBySlug(b1Sql, 'ws1-soup', true, { workspaceId: 2 });
  assert.equal(ws2Resolved.id, 101);
  assert.ok(b1Sql.calls.some((c) => c.sql.includes('FROM tracked_keywords tk') && c.sql.includes('kf.workspace_id =') && c.values.includes(2)));
  assert.ok(b1Sql.calls.some((c) => c.sql.includes('INSERT INTO workspace_keywords') && c.values.includes(2) && c.values.includes(101)));
  assert.equal(b1Sql.calls.some((c) => c.sql.includes('INSERT INTO keyword_folder_items')), false);

  // POST /api/keywords/sync with unknown WS2 slug: 400 CAMPAIGN_REQUIRED without campaign, 503 GITHUB_TOKEN_MISSING with valid WS2 folder
  const noFolderSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) return TWO_WS;
    if (q.includes('FROM keyword_folders')) {
      return Number(vals[0]) === 202 && Number(vals[1]) === 2 ? [{ id: 202, workspace_id: 2, name: 'WS2 Camp', metadata: {} }] : [];
    }
    if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
      return Number(vals[vals.length - 1]) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
    }
    if (q.includes('INSERT INTO tracked_keywords')) return [{ id: 101, keyword: 'ws1 soup', canonical_keyword: 'ws1-soup', category: 'Organic Search' }];
    return [];
  });
  await withApp({ sql: noFolderSql }, async (app) => {
    const syncNoCamp = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(2), payload: { slug: 'ws1-soup' } });
    assert.deepEqual([syncNoCamp.statusCode, syncNoCamp.json().error], [400, 'CAMPAIGN_REQUIRED']);
    const syncWs2Res = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(2), payload: { slug: 'ws1-soup', folder_id: 202 } });
    assert.deepEqual([syncWs2Res.statusCode, syncWs2Res.json().error], [503, 'GITHUB_TOKEN_MISSING']);
  });

  // B2: V6 updateKeywordSettings scopes mutations strictly to workspace_id on keyword_folder_items & keyword_serp_positions
  const b2Sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return TWO_WS;
    if (q.includes('FROM workspace_settings')) return [];
    if (q.includes('other_workspace_count')) return [{ owned: true, other_workspace_count: 1 }];
    if (q.includes('FROM tracked_keywords') && q.includes('LIMIT 1')) return [{ id: 101, keyword: 'shared kw', canonical_keyword: 'shared-kw', category: 'General' }];
    if (q.includes('FROM keyword_serp_positions')) return [{ pin_id: '123456789012' }];
    return [];
  });
  const updatedSharedKw = await updateKeywordSettings(b2Sql, 101, { target_pin_count: 50 }, { workspaceId: 1 });
  assert.equal(updatedSharedKw.target_pin_count, 50);
  const updateKfi = b2Sql.calls.find((c) => c.sql.includes('UPDATE keyword_folder_items'));
  const updateKsp = b2Sql.calls.find((c) => c.sql.includes('UPDATE keyword_serp_positions'));
  assert.ok(updateKfi && updateKfi.sql.includes('WHERE workspace_id =') && updateKfi.values.includes(1));
  assert.ok(updateKsp && updateKsp.sql.includes('WHERE ksp.workspace_id =') && updateKsp.values.includes(1));
  assert.equal(b2Sql.calls.some((c) => c.sql.includes('UPDATE tracked_keywords')), false);

  await withApp({ sql: b2Sql }, async (b2App) => {
    const retiredToggleRes = await b2App.inject({ method: 'POST', url: '/api/keywords/toggle', headers: wsHeaders(1), payload: { id: 101, is_active: false } });
    assert.equal(retiredToggleRes.statusCode, 404);

    const statusSharedRes = await b2App.inject({ method: 'POST', url: '/api/keywords/status', headers: wsHeaders(1), payload: { id: 101, is_active: false } });
    assert.equal(statusSharedRes.statusCode, 200);
    assert.equal(b2Sql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql)), false);

    // V6 SERP tombstones are strictly per-workspace (workspace_id, keyword_id, pin_id)
    const ignRes = await ignoreAndRemoveSerpPin(b2Sql, { keywordId: 101, pinId: '1098245059167667976', workspaceId: 1 });
    assert.equal(ignRes.pairs.length, 1);
    const delSerpCall = b2Sql.calls.find((c) => /DELETE FROM keyword_serp_positions/i.test(c.sql));
    assert.ok(delSerpCall && delSerpCall.sql.includes('WHERE workspace_id =') && delSerpCall.values.includes(1));

    const delSerpRes = await b2App.inject({ method: 'DELETE', url: '/api/keywords/44/pins/123456789012', headers: wsHeaders(2) });
    assert.equal(delSerpRes.statusCode, 200);
  });

  // pruneFolderPins forwards workspaceId=3 into assertKeywordInWorkspace
  const kwWorkspaceChecks = [];
  const pruneForwardSql = createMockSql((q, vals) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      kwWorkspaceChecks.push({ workspaceId: Number(vals[vals.length - 1]), keywordId: Number(vals[0]) });
      return [{ owned: true, other_workspace_count: 0 }];
    }
    if (/FROM keyword_folders\b/i.test(q)) return [{ id: 12, workspace_id: 3, name: 'WS3 Folder' }];
    if (/WITH membership_union AS/i.test(q)) return [{ keyword_id: 99, kw_ids: [99], pin_id: '555000111222', daily_save_velocity: 0, is_displaced: true }];
    if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ keyword_id: 99, pin_id: '555000111222' }];
    return [];
  });
  const pruneOut = await pruneFolderPins(pruneForwardSql, 12, {
    dry_run: 'false', scope: 'displaced', min_days_tracked: 3, max_daily_save_velocity: 0, min_pin_age_days: 30
  }, { workspaceId: 3 });
  assert.equal(pruneOut.pruned_count, 1);
  assert.ok(kwWorkspaceChecks.some((c) => c.keywordId === 99 && c.workspaceId === 3));
  assert.ok(pruneForwardSql.calls.some((c) => /INSERT INTO public\.campaign_dismissed_pins/i.test(c.sql)));

  // V6 POST /api/folders/7/prune-pins tombstones & deletes strictly within caller workspace_id=2 (4-control contract)
  const sharedFolderPruneSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return TWO_WS;
    if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Shared Folder', workspace_id: 2, metadata: {} }];
    if (/WITH membership_union AS/i.test(q)) return [{ keyword_id: 10, kw_ids: [10], pin_id: '900100200300', daily_save_velocity: 0 }];
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
    if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ keyword_id: 10, pin_id: '900100200300' }];
    return [];
  });
  await withApp({ sql: sharedFolderPruneSql }, async (folderPruneApp) => {
    const badScopeActive = await folderPruneApp.inject({ method: 'POST', url: '/api/folders/7/prune-pins', headers: wsHeaders(2), payload: { scope: 'active', dry_run: true } });
    assert.equal(badScopeActive.statusCode, 400);
    const badScopeAll = await folderPruneApp.inject({ method: 'POST', url: '/api/folders/7/prune-pins', headers: wsHeaders(2), payload: { scope: 'all', dry_run: true } });
    assert.equal(badScopeAll.statusCode, 400);
    const badMinAge = await folderPruneApp.inject({ method: 'POST', url: '/api/folders/7/prune-pins', headers: wsHeaders(2), payload: { scope: 'displaced', min_pin_age_days: 10, dry_run: true } });
    assert.equal(badMinAge.statusCode, 400);

    const res = await folderPruneApp.inject({
      method: 'POST', url: '/api/folders/7/prune-pins', headers: wsHeaders(2),
      payload: { dry_run: false, scope: 'all_non_active', min_days_tracked: 3, max_daily_save_velocity: 0, min_pin_age_days: 30 }
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().daily_pidgets_calls_saved, 1);
    const delKsp = sharedFolderPruneSql.calls.find((c) => /DELETE FROM keyword_serp_positions/i.test(c.sql));
    assert.ok(delKsp && delKsp.sql.includes('WHERE workspace_id =') && delKsp.values.includes(2));
  });
}

export async function runPhase4A5UnifiedLifecycleTests() {
  // 1. V6 symmetric assertKeywordInWorkspace via workspace_keywords + keyword_folder_items (WS1 === WSN)
  const ws1UngroupedSql = createMockSql((q, vals) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const [kid, wid] = [Number(vals[0]), Number(vals[vals.length - 1])];
      if (kid === 77 && wid === 1) return [{ owned: true, other_workspace_count: 0 }];
      if ((kid === 77 && wid === 2) || (kid === 88 && wid === 1)) return [{ owned: false, other_workspace_count: 1 }];
      return [{ owned: false, other_workspace_count: 0 }];
    }
    if (/FROM tracked_keywords/i.test(q) && /LIMIT 1/i.test(q)) {
      return Number(vals[0]) === 77 ? [{ id: 77, keyword: 'ws1 ungrouped', canonical_keyword: 'ws1-ungrouped', category: 'General' }] : [];
    }
    return [];
  });
  assert.deepEqual(await assertKeywordInWorkspace(ws1UngroupedSql, 77, 1), { keyword_id: 77, owned: true, otherWorkspaceCount: 0 });
  await assert.rejects(() => assertKeywordInWorkspace(ws1UngroupedSql, 77, 2), (err) => err?.status === 404);
  await assert.rejects(() => assertKeywordInWorkspace(ws1UngroupedSql, 88, 1), (err) => err?.status === 404);

  const updatedUngrouped = await updateKeywordSettings(ws1UngroupedSql, 77, { target_pin_count: 40 }, { workspaceId: 1 });
  assert.equal(updatedUngrouped.target_pin_count, 40);

  // Folder-less WS1 resolveKeywordBySlug(autoCreate=true) links workspace_keywords without folder items
  const folderlessWs1Sql = createMockSql((q) => (
    /INSERT INTO tracked_keywords/i.test(q) ? [{ id: 78, keyword: 'ws1 slug solo', category: 'Organic Search', target_pin_count: 20 }] : []
  ));
  const ws1SlugRow = await resolveKeywordBySlug(folderlessWs1Sql, 'ws1-slug-solo', true, { workspaceId: 1 });
  assert.equal(ws1SlugRow.id, 78);
  assert.equal(folderlessWs1Sql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql)), false);
  assert.ok(folderlessWs1Sql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql)));

  // 2. V6 symmetric WS2 co-enrollment links strictly WS2 (workspace_keywords + folder 21) without touching WS1, omitting private fields
  const opOrder = [];
  const preserveSql = createMockSql((q, vals) => {
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 21, name: 'WS2 Target', workspace_id: 2, metadata: {} }];
    if (/FROM tracked_keywords/i.test(q)) {
      return [{
        id: 777, keyword: 'ws1 ungrouped gem', canonical_keyword: 'ws1-ungrouped-gem', category: 'Food',
        is_active: true, target_pin_count: 30, inspection_mode: 'full_catalog',
        top_pin_title: 'Private WS1 Title', top_pin_image: 'https://private.example/img.jpg', avg_daily_velocity: 145
      }];
    }
    if (/INSERT INTO workspace_keywords/i.test(q)) { opOrder.push(`ws_${vals[0]}_kw_${vals[1]}`); return []; }
    if (/INSERT INTO keyword_folder_items/i.test(q)) { opOrder.push(`link_fid_${vals[0]}_kw_${vals[2] ?? vals[1]}`); return []; }
    return [];
  });
  const [ws2CoEnrolled] = await batchRegisterKeywords(preserveSql, {
    keywords: ['ws1 ungrouped gem'], workspaceId: 2, folderId: 21
  });
  assert.deepEqual([ws2CoEnrolled.id, ws2CoEnrolled.top_pin_title, ws2CoEnrolled.top_pin_image, ws2CoEnrolled.avg_daily_velocity], [777, undefined, undefined, undefined]);
  assert.deepEqual(opOrder, ['ws_2_kw_777', 'link_fid_21_kw_777']);
  assert.equal(preserveSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false);

  // 3. V6 symmetric folder-less shared keyword registers cleanly into caller's workspace_keywords
  const unlinkedSharedSql = createMockSql((q) => (
    /FROM tracked_keywords/i.test(q)
      ? [{ id: 888, keyword: 'ws2 private term', canonical_keyword: 'ws2-private-term', category: 'General', top_pin_title: 'WS2 Private' }]
      : []
  ));
  const [ws1SharedAdd] = await batchRegisterKeywords(unlinkedSharedSql, { keywords: ['ws2 private term'], workspaceId: 1 });
  assert.deepEqual([ws1SharedAdd.id, ws1SharedAdd.top_pin_title], [888, undefined]);
  assert.ok(unlinkedSharedSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(1)));
  assert.equal(unlinkedSharedSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false);
}

export async function runPhase4A5ExplicitFolderLinkTests() {
  const linkedFids = [];
  const folderItemsSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      return Number(vals[0]) === 21 ? [{ id: 21, name: 'WS2 Second Folder', workspace_id: 2, metadata: {} }] : [];
    }
    if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 20 }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 921, keyword: 'folder21 keyword', category: 'General', target_pin_count: 20 }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 923 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) { linkedFids.push(Number(vals[0])); return [{ keyword_id: 921 }]; }
    return [];
  });

  await withApp({ sql: folderItemsSql, env: GH_ENV }, async (app) => {
    const res = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => app.inject({ method: 'POST', url: '/api/folders/21/items', headers: wsHeaders(2), payload: JSON.stringify({ keywords: ['folder21 keyword'] }) })
    );
    assert.equal(res.statusCode, 200);
    assert.equal(linkedFids.includes(20), false, 'Must NEVER link to WS2 oldest folder #20');
    assert.equal(linkedFids.every((fid) => fid === 21), true, 'Must link strictly to target folder #21');
    assert.equal(folderItemsSql.calls.some((c) => /ORDER BY id ASC LIMIT 1/i.test(c.sql)), false);
  });

  const directSql = createMockSql((q) => {
    if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 20 }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 922, keyword: 'campaign helper kw', category: 'General', target_pin_count: 20 }];
    return [];
  });
  const [directRow] = await batchRegisterKeywords(directSql, { keywords: ['campaign helper kw'], workspaceId: 2 });
  assert.equal(directRow.id, 922);
  assert.equal(directSql.calls.some((c) => /ORDER BY id ASC LIMIT 1/i.test(c.sql)), false);
  assert.equal(directSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql)), false);
}

export async function runPhase4A5SyncPauseParityTests() {
  const pauseSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return [TWO_WS[0]];
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      if (fid === 31) return [{ id: 31, name: 'SERP Off', workspace_id: 1, serp_crawl_enabled: false, metadata: {} }];
      if (fid === 32) return [{ id: 32, name: 'Meta Paused', workspace_id: 1, serp_crawl_enabled: true, metadata: { status: 'paused' } }];
    }
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'sync test kw', target_pin_count: 20 }];
    return [];
  });

  let outboundCalls = 0;
  await withApp({ sql: pauseSql, env: GH_ENV }, async (app) => {
    await withMockedGlobalFetch(
      async () => { outboundCalls += 1; return new Response(null, { status: 204 }); },
      async () => {
        for (const execution_mode of ['fleet', 'direct']) {
          const rDisabled = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(1), payload: JSON.stringify({ keyword_id: 801, folder_id: 31, execution_mode }) });
          assert.deepEqual([rDisabled.statusCode, rDisabled.json().error], [409, 'CAMPAIGN_SERP_CRAWL_DISABLED']);

          const rMetaPaused = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(1), payload: JSON.stringify({ keyword_id: 801, folder_id: 32, execution_mode }) });
          assert.deepEqual([rMetaPaused.statusCode, rMetaPaused.json().error], [409, 'FOLDER_CRAWLING_PAUSED']);
        }
        assert.equal(outboundCalls, 0, 'Paused syncs must perform 0 outbound calls');

        const rForced = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(1), payload: JSON.stringify({ keyword_id: 801, folder_id: 32, execution_mode: 'fleet', force: true }) });
        assert.deepEqual([rForced.statusCode, outboundCalls], [202, 1]);
      }
    );
  });
}

export async function runPhase4A5SerpDossierXssTests() {
  const [xssJs, xssEntity, xssCtrl] = ['javascript:alert(1)', '&#106;avascript:alert(2)', 'java&#x09;script:alert(3)'];
  const safeAvatar = 'https://i.pinimg.com/75x75/safe-avatar.jpg';

  const makeDossierSql = (boardUrlVal, avatarOverride) => createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return [TWO_WS[0]];
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/FROM universal_master_pins/i.test(q)) {
      return [{
        pin_id: '900111222333', title: 'Dossier &amp; Safe', description: 'Desc &amp; Clean',
        destination_url: xssEntity, image_url: xssCtrl, clean_domain: 'example.com',
        creator_username: 'chef_safe', board_name: 'Dinner &amp; Bowls',
        save_count: 120, repin_count: 45, daily_save_velocity: 8,
        metadata: { board_url: boardUrlVal, pinner: { username: 'chef_safe', full_name: 'Chef &amp; Co', image_small_url: safeAvatar } }
      }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 50, username: 'chef_safe', display_name: 'Chef &amp; Co', avatar_url: avatarOverride, follower_count: 5000 }];
    }
    return [];
  });

  // 1. Poisoned competitor_profile.avatar_url falls back to valid pinner.image_small_url; relative board_url preserved
  const d1 = await fetchUniversalPinDossier({
    sql: makeDossierSql('/chef_safe/dinner-recipes/', xssJs),
    pinId: '900111222333', workspaceId: 1, focusedKeywordId: 77
  });
  assert.deepEqual(
    [d1.success, d1.focused_keyword_id, d1.creative.image_url, d1.creative.destination_url, d1.creator_summary.avatar_url, d1.creative.board_url, d1.creator_summary.profile_url],
    [true, 77, '', '', safeAvatar, 'https://www.pinterest.com/chef_safe/dinner-recipes/', 'https://www.pinterest.com/chef_safe/']
  );

  // 2. Unified wire route GET /api/pins/:pin_id?keyword_id=77 strips poisoned URLs; retired routes return 404
  await withApp({ sql: makeDossierSql(xssEntity, xssCtrl) }, async (routeApp) => {
    const res = await routeApp.inject({ method: 'GET', url: '/api/pins/900111222333?keyword_id=77', headers: wsHeaders(1) });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual([body.focused_keyword_id, body.creative.image_url, body.creative.destination_url, body.creator_summary.avatar_url, body.creator_summary.profile_url], [77, '', '', safeAvatar, 'https://www.pinterest.com/chef_safe/']);
    assert.ok(!String(body.creative.board_url || '').toLowerCase().includes('javascript:'));

    const retiredDossier = await routeApp.inject({ method: 'GET', url: '/api/keywords/pins/dossier?pin_id=900111222333&keyword_id=77', headers: wsHeaders(1) });
    assert.equal(retiredDossier.statusCode, 404);
    const retiredTraj = await routeApp.inject({ method: 'GET', url: '/api/keywords/pins/trajectory?pin_id=900111222333', headers: wsHeaders(1) });
    assert.equal(retiredTraj.statusCode, 404);
  });
}
