/**
 * tests/helpers/t05-phase4a4-lifecycle-switch-tests.mjs
 *
 * Suite 05: Phase 4A.4 closure — multi-workspace keyword lifecycle, cross-workspace switch/dispatch
 * isolation, Stage 2 scoped consolidation, and Fleet intake metadata/pause fidelity.
 */

import assert from 'node:assert/strict';
import { batchRegisterKeywords } from '../../src/modules/keywords/settings.mjs';
import { slimSerpPinMetadata, getKeywordDisplacedPins } from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { listKeywords } from '../../src/modules/keywords/serp-dossier-service.mjs';
import { listFolderCreatorsWithDiscovery } from '../../src/modules/keywords/folders-creators.mjs';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import { clearInterestVolumeCachesForTest } from '../../src/modules/keywords/trends-interest.mjs';
import { runKeywordFleetConsolidate } from '../../scripts/keyword-fleet.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { resolveKeywordCampaignSwitches, resolveStage0ExpansionConfig } from '../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { TWO_WS, GH_ENV, wsHeaders, jsonRes, withApp } from './t05-quotas-crossover-tests.mjs';

export async function runPhase4A4WorkspaceLifecycleTests() {
  // 1. WS2 brand-new keyword with explicit folder_id -> links to folder 202; foreign folder_id -> 404 BEFORE any write
  const ws2NewSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
      const [fid, wid] = vals;
      return (Number(fid) === 202 && Number(wid) === 2) ? [{ id: 202, name: 'WS2 Folder', workspace_id: 2, metadata: {} }] : [];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 910, keyword: 'ws2 brand new', category: 'General', target_pin_count: 20, is_active: true }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 911 }];
    return [];
  });
  await withApp({ sql: ws2NewSql, env: GH_ENV }, async (ws2App) => {
    const postIntake = (payload) => ws2App.inject({ method: 'POST', url: '/api/keywords/intake', headers: wsHeaders(2), payload: JSON.stringify(payload) });
    const retiredPost = await ws2App.inject({ method: 'POST', url: '/api/keywords', headers: wsHeaders(2), payload: JSON.stringify({ keyword: 'ws2 brand new', folder_id: 202 }) });
    assert.equal(retiredPost.statusCode, 405, 'Retired POST /api/keywords must return 405');
    const okCreate = await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), () => postIntake({ keywords: ['ws2 brand new'], folder_id: 202, run_expansion: false, run_newborn: false }));
    assert.equal(okCreate.statusCode, 200);
    assert.equal(okCreate.json().keywords[0].id, 910);
    assert.ok(ws2NewSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(202) && c.values.some((v) => Array.isArray(v) ? v.includes(910) : v === 910)));

    const preForeignCount = ws2NewSql.calls.filter((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)).length;
    assert.equal((await postIntake({ keywords: ['should fail foreign'], folder_id: 101 })).statusCode, 404);
    assert.equal(ws2NewSql.calls.filter((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)).length, preForeignCount, 'Foreign folder_id must perform 0 tracked_keywords writes');
    assert.equal((await postIntake({ keywords: ['   '] })).statusCode, 400);
  });

  // 2. Session 2 CAMPAIGN_REQUIRED: POST /api/keywords/intake without folder_id/new_folder_name returns 400 CAMPAIGN_REQUIRED (0 writes); new_folder_name creates & links campaign
  const ws2NoFolderSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 702, name: 'WS2 Auto Camp', workspace_id: 2, metadata: {} }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 502, keyword: 'orphan ws2 kw', canonical_keyword: 'orphan-ws2-kw', category: 'General' }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 503 }];
    return [];
  });
  await withApp({ sql: ws2NoFolderSql, env: GH_ENV }, async (app) => {
    const noCamp400 = await app.inject({ method: 'POST', url: '/api/keywords/intake', headers: wsHeaders(2), payload: JSON.stringify({ keywords: ['orphan ws2 kw'] }) });
    assert.deepEqual([noCamp400.statusCode, noCamp400.json().code], [400, 'CAMPAIGN_REQUIRED']);
    assert.equal(ws2NoFolderSql.calls.filter((c) => /INSERT INTO tracked_keywords|INSERT INTO workspace_keywords/i.test(c.sql)).length, 0);

    const newCamp200 = await withMockedGlobalFetch(
      async () => new Response(null, { status: 204 }),
      () => app.inject({ method: 'POST', url: '/api/keywords/intake', headers: wsHeaders(2), payload: JSON.stringify({ keywords: ['orphan ws2 kw'], new_folder_name: 'WS2 Auto Camp', run_expansion: false, run_newborn: false }) })
    );
    assert.equal(newCamp200.statusCode, 200);
    assert.equal(newCamp200.json().folder_id, 702);
    assert.ok(ws2NoFolderSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(2)));
    assert.ok(ws2NoFolderSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(702)));
  });

  // 3. Existing WS1 keyword registered by WS2 -> 0 tracked_keywords mutations, strips private fields, links workspace_keywords & WS2 folder_items
  const collisionSql = createMockSql((q) => {
    if (/FROM keyword_folders\b/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 205, workspace_id: 2 }];
    if (/FROM tracked_keywords/i.test(q)) {
      return [{
        id: 501, keyword: 'ws1 paused soup', canonical_keyword: 'ws1-paused-soup', category: 'Food',
        target_pin_count: 25, inspection_mode: 'top_pins', is_active: false,
        top_pin_title: 'WS1 Secret Top Pin', top_pin_image: 'https://secret.example/top.jpg', avg_daily_velocity: 88
      }];
    }
    return [];
  });
  const [collided] = await batchRegisterKeywords(collisionSql, {
    keywords: ['WS1 Paused Soup'], folderId: 205, target_pin_count: 60, workspaceId: 2
  });
  assert.deepEqual([collided.id, collided.top_pin_title, collided.top_pin_image, collided.avg_daily_velocity], [501, undefined, undefined, undefined]);
  assert.equal(collisionSql.calls.some((c) => /INSERT INTO tracked_keywords|UPDATE tracked_keywords/i.test(c.sql)), false, 'Cross-tenant collision must perform 0 tracked_keywords writes');
  assert.ok(collisionSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(2)));
  assert.ok(collisionSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(205) && c.values.includes(50)));

  // 4. WS1 ungrouped visibility + XSS wire URL sanitization across listKeywords, getKeywordDisplacedPins, getFolderCreators, status & delete
  const xss = '&#106;avascript:alert(1)';
  const ws1ReadSql = createMockSql((q) => {
    if (/paged_keywords AS/i.test(q)) return [{ id: 77, keyword: 'ws1 ungrouped', top_pin_title: 'Pie &amp; Tart', top_pin_image: xss, folders: [] }];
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
  assert.deepEqual([kwList[0].top_pin_title, kwList[0].top_pin_image], ['Pie & Tart', '']);
  assert.ok(ws1ReadSql.calls.some((c) => /workspace_keywords/i.test(c.sql) && c.values.includes(1)));

  const slimXss = slimSerpPinMetadata({ pinner: { username: 'x', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(1)' } });
  assert.deepEqual([slimXss.pinner.image_small_url, slimXss.pinner.full_name], [undefined, 'Chef & Co']);
  assert.equal(slimSerpPinMetadata({ pinner: { username: 'x', image_small_url: 'https://i.pinimg.com/75x75/avatar.jpg' } }).pinner.image_small_url, 'https://i.pinimg.com/75x75/avatar.jpg');

  const dispXss = await getKeywordDisplacedPins(ws1ReadSql, 77, { workspaceId: 1 });
  assert.deepEqual([dispXss.pins[0].image_url, dispXss.pins[0].metadata?.pinner?.image_small_url], ['', undefined]);

  const fc = await listFolderCreatorsWithDiscovery(ws1ReadSql, 10, { workspaceId: 1 });
  assert.equal('all_creators' in fc, false, 'Contract 12: must drop all_creators');
  assert.deepEqual([fc.creators[0].avatar_url, fc.creators[0].display_name], [null, 'Chef & Co']);

  // Standalone workspace_keywords status toggle & delete succeed cleanly in V6
  const ungroupedSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/SELECT tk\.id FROM tracked_keywords tk/i.test(q) || /SELECT DISTINCT tk\.id/i.test(q)) return [{ id: 77 }];
    if (/INSERT INTO workspace_keywords|UPDATE workspace_keywords/i.test(q)) return [{ keyword_id: 77, is_active: false }];
    if (/FROM tracked_keywords\b/i.test(q)) return [{ id: 77, keyword: 'solo', canonical_keyword: 'solo', category: 'General', is_active: false }];
    return [];
  });
  await withApp({ sql: ungroupedSql }, async (app) => {
    assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: wsHeaders(1), payload: JSON.stringify({ id: 77, is_active: false }) })).statusCode, 200);
    const delRes = await app.inject({ method: 'DELETE', url: '/api/keywords?id=77', headers: wsHeaders(1) });
    assert.equal(delRes.statusCode, 200);
    assert.ok(Array.isArray(delRes.json().purged_ids));
  });
}

export async function runPhase4A4CrossWorkspaceSwitchTests() {
  let dispatches = 0;
  const crossSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM tracked_keywords tk/i.test(q) && /LOWER\(tk\.keyword\) = ANY/i.test(q)) {
      if (vals.includes(2)) return [];
      return [{ kw: 'ws1 ff secret', workspace_id: 1, metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: false }];
    }
    if (/linked_count/i.test(q)) return [{ linked_count: 0, total_linked_count: 1, has_active_serp: false, has_active_velocity: false }];
    return [];
  });

  await withApp({ sql: crossSql, env: GH_ENV }, async (app) => {
    const r404 = await withMockedGlobalFetch(
      async () => { dispatches += 1; return new Response(null, { status: 204 }); },
      () => app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: wsHeaders(2), payload: JSON.stringify({ target_keyword: 'ws1 ff secret' }) })
    );
    assert.deepEqual([r404.statusCode, r404.json().error, dispatches], [404, 'NOT_FOUND', 0]);
  });

  assert.deepEqual(await resolveKeywordCampaignSwitches(crossSql, 'ws1 ff secret', 2), { serpAllowed: false, velocityAllowed: false, blocked: true, foreignBlocked: true });

  const stage0Blocked = await runKeywordFleetDispatch({ sql: crossSql, env: { TARGET_KEYWORD: 'ws1 ff secret', WORKSPACE_ID: '2' } });
  assert.deepEqual([stage0Blocked.taskCount, stage0Blocked.blocked, stage0Blocked.foreignBlocked, stage0Blocked.expansionSummary], [0, true, true, null]);
  assert.equal(crossSql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql) || /INSERT INTO tracked_keywords/i.test(c.sql)), false, 'WS2 must perform 0 tracked_keywords reactivations on foreign keyword');

  // Mode C emits clean serp_keyword_ids without duplicate all_serp_keyword_ids / keyword_ids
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
  assert.deepEqual([modeCOut.taskCount, modeCOut.phase1aMatrixTasks[0].serp_keyword_ids, 'all_serp_keyword_ids' in modeCOut.phase1aMatrixTasks[0], modeCOut.matrixTasks.length], [1, '701,702', false, 1]);
}

export async function runPhase4A4Stage2ConsolidationTests() {
  // 1. Global broadcast scoped to WS2 with comma TARGET_KEYWORD & keyword_ignored_pins exclusion
  const globalSql = createMockSql((q) => {
    if (/SELECT tk\.id AS keyword_id, ump\.daily_save_velocity/i.test(q)) return [{ keyword_id: 21, daily_save_velocity: 14 }];
    if (/COUNT\(DISTINCT ksp\.pin_id\)::int as total_inspected_pins/i.test(q)) {
      return [{ id: 21, keyword: 'ws2 matcha', category: 'Food', target_pin_count: 20, avg_daily_velocity: 14, total_inspected_pins: 10 }];
    }
    return [];
  });
  const gOut = await runKeywordFleetConsolidate({ sql: globalSql, env: { MODE: 'keyword_sweep', WORKSPACE_ID: '2', TARGET_KEYWORD: 'ws2 matcha, ws2 tea' } });
  assert.equal(gOut.skipped, false);
  const velQ = globalSql.calls.find((c) => /SELECT tk\.id AS keyword_id, ump\.daily_save_velocity/i.test(c.sql));
  const sumQ = globalSql.calls.find((c) => /COUNT\(DISTINCT ksp\.pin_id\)::int AS total_inspected_pins/i.test(c.sql));
  assert.ok(sumQ && /ksp\.workspace_id =/i.test(sumQ.sql) && /keyword_ignored_pins/i.test(sumQ.sql) && /LOWER\(tk\.keyword\) = ANY/i.test(sumQ.sql) && sumQ.values.includes(2));
  if (velQ) assert.ok(/ksp\.workspace_id =/i.test(velQ.sql) && /keyword_ignored_pins/i.test(velQ.sql) && velQ.values.includes(2));

  // 2. Single-keyword pin_partition scoped to WS2 & excludes keyword_ignored_pins across all 4 pin queries
  const singleSql = createMockSql((q) => {
    if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 22, keyword: 'ws2 single', category: 'Food', target_pin_count: 20 }];
    if (/total_active_saves/i.test(q)) return [{ active_count: 1, total_active_saves: 400, total_active_repins: 50 }];
    if (/SELECT ump\.daily_save_velocity/i.test(q)) return [{ daily_save_velocity: 10 }];
    if (/displaced_vault/i.test(q)) return [{ displaced_vault: 0 }];
    if (/ORDER BY ksp\.rank_position/i.test(q)) return [{ pin_id: '810000000009', title: 'WS2 Pin', save_count: 400, daily_save_velocity: 10, visual_annotations: [] }];
    return [];
  });
  const sOut = await runKeywordFleetConsolidate({ sql: singleSql, env: { MODE: 'pin_partition', TARGET_KEYWORD: 'ws2 single', WORKSPACE_ID: '2' } });
  assert.equal(sOut.skipped, false);
  const singleKwLookup = singleSql.calls.find((c) => /FROM tracked_keywords tk/i.test(c.sql));
  assert.ok(singleKwLookup && /workspace_keywords|keyword_folder_items/i.test(singleKwLookup.sql) && singleKwLookup.values.includes(2));
  assert.equal(singleSql.calls.filter((c) => /keyword_ignored_pins/i.test(c.sql) && c.values.includes(2)).length, 7);

  // 3. Folder cluster skips when folder belongs to WS1 while WORKSPACE_ID='2'
  const foreignFolderSql = createMockSql((q) => (/FROM keyword_folders WHERE id =/i.test(q) ? [{ id: 14, name: 'WS1 Folder', description: '', workspace_id: 1 }] : []));
  const fOut = await runKeywordFleetConsolidate({ sql: foreignFolderSql, env: { MODE: 'folder_pin_partition', FOLDER_ID: '14', WORKSPACE_ID: '2' } });
  assert.equal(fOut.skipped, true);
  assert.equal(foreignFolderSql.calls.some((c) => /UPDATE tracked_keywords|UPDATE keyword_folders/i.test(c.sql)), false);
}

export async function runPhase4A4FleetIntakeFidelityTests() {
  // 1. Fleet intake with country='GB', run_expansion=false, run_serp=true stamps intake_ws_2 into tracked_keywords.metadata
  let stampedMetadata = null;
  const intakeSql = createMockSql((q, vals) => {
    if (/FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 202 }];
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 202, name: 'WS2 UK', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 851 }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 910, workspace_id: 2, folder_id: 202, status: 'waiting_for_serp', execution_mode: 'fleet', shards_total: 7 }];
    if (/UPDATE tracked_keywords/i.test(q) && /jsonb_typeof\(metadata\)/i.test(q)) {
      const rawVal = vals[0]?.__jsonb ? vals[0].value : vals[0];
      stampedMetadata = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal;
    }
    return [];
  });
  await assert.rejects(
    () => runModularKeywordIntake(intakeSql, { workspaceId: 2, keywords: ['uk tea set'], country: 'GB', run_expansion: false, run_serp: true, env: GH_ENV }),
    (err) => err?.status === 400 && err?.code === 'CAMPAIGN_REQUIRED'
  );
  const intakeOut = await withMockedGlobalFetch(
    async () => new Response(null, { status: 204 }),
    () => runModularKeywordIntake(intakeSql, { workspaceId: 2, folderId: 202, keywords: ['uk tea set'], country: 'GB', run_expansion: false, run_serp: true, env: GH_ENV })
  );
  assert.equal(intakeOut.folder_id, 202, 'runModularKeywordIntake links explicitly supplied campaign folderId');
  assert.deepEqual(stampedMetadata, { intake_ws_2: { country: 'GB', run_expansion: false } });

  // 2. Stage 0 reads intake_ws_2 -> skips expansion when run_expansion=false; runs with country='GB' when run_expansion=true
  const expRowFalse = { metadata: { intake_ws_2: { country: 'GB', run_expansion: false } } };
  const expRowTrue = { metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } };
  assert.deepEqual(resolveStage0ExpansionConfig({}, [expRowFalse], 2), { shouldRun: false, country: 'GB', eligibleRows: [] });
  assert.deepEqual(resolveStage0ExpansionConfig({}, [expRowTrue], 2), { shouldRun: true, country: 'GB', eligibleRows: [expRowTrue] });

  const makeStage0Sql = (runExpansion) => createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
      return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'GB', run_expansion: runExpansion } } }];
    }
    return [];
  });
  const stage0SkipOut = await runKeywordFleetDispatch({ sql: makeStage0Sql(false), env: { TARGET_KEYWORD: 'uk tea set', WORKSPACE_ID: '2' } });
  assert.equal(stage0SkipOut.expansionSummary, null, 'Stage 0 must skip expansion when intake_ws_2.run_expansion === false');

  const seenStage0HttpUrls = [];
  const seenTrendsUrls = [];
  const stage0GbSql = makeStage0Sql(true);
  clearInterestVolumeCachesForTest();
  const stage0GbOut = await withMockedGlobalFetch(
    async (url) => { seenStage0HttpUrls.push(String(url)); return jsonRes({ resource_response: { data: { items: [] } } }); },
    () => runKeywordFleetDispatch({ sql: stage0GbSql, env: { TARGET_KEYWORD: 'uk tea set', WORKSPACE_ID: '2' } })
  );
  assert.equal(seenStage0HttpUrls.length, 0, `Stage 0 must perform 0 Pinterest HTTP calls, got: ${seenStage0HttpUrls.join(', ')}`);
  assert.deepEqual(
    [stage0GbOut.expansionSummary?.enabled, stage0GbOut.expansionSummary?.deferred_to_stage1, stage0GbOut.phase1aMatrixTasks[0]?.run_expansion, stage0GbOut.phase1aMatrixTasks[0]?.expansion_country, stage0GbOut.phase1aMatrixTasks[0]?.expansion_keyword_ids],
    [true, true, true, 'GB', '851']
  );

  const { runStage1ExpansionSlice } = await import('../../scripts/lib/keyword-fleet-expansion.mjs');
  await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('trends.pinterest.com')) {
        seenTrendsUrls.push(u);
        return jsonRes([{ term: 'uk tea set', counts: [40, 80], hasPrediction: false }]);
      }
      return jsonRes({ resource_response: { data: { items: [] } } });
    },
    () => runStage1ExpansionSlice(stage0GbSql, {
      expansionKeywords: [{ id: 851, keyword: 'uk tea set', metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } }],
      workspaceId: 2,
      country: stage0GbOut.phase1aMatrixTasks[0].expansion_country
    })
  );
  assert.ok(seenTrendsUrls.some((u) => /country=GB/i.test(u)), `Stage 1 Trends must forward GB country from intake_ws_2, got: ${seenTrendsUrls.join(', ')}`);

  // 3. All-switches-disabled folder skips fleet dispatch cleanly across expansion, SERP & Newborn (0 GHA calls)
  let pausedDispatches = 0;
  const pausedIntakeSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 203, name: 'WS2 Paused', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false, pin_graph_rules: {}, metadata: {} }];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 852, keyword: 'paused matcha', category: 'General', target_pin_count: 20 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 852 }];
    return [];
  });
  const pausedOut = await withMockedGlobalFetch(
    async () => { pausedDispatches += 1; return new Response(null, { status: 204 }); },
    () => runModularKeywordIntake(pausedIntakeSql, { workspaceId: 2, folderId: 203, keywords: ['paused matcha'], run_expansion: true, run_serp: true, run_newborn: true, env: GH_ENV })
  );
  assert.equal(pausedDispatches, 0, 'All-switches-disabled folder must emit 0 GHA dispatches');
  assert.deepEqual(
    [pausedOut.expansions_summary.dispatched, pausedOut.expansions_summary.skipped, pausedOut.expansions_summary.reason, pausedOut.serp_results[0]?.skipped, pausedOut.serp_results[0]?.reason, pausedOut.newborn_run?.skipped, pausedOut.newborn_run?.reason],
    [false, true, 'FOLDER_CRAWLING_PAUSED', true, 'CAMPAIGN_SERP_CRAWL_DISABLED', true, 'CAMPAIGN_NEWBORN_CRAWL_DISABLED']
  );
}
