/**
 * tests/helpers/t05-phase4a3-modes-tests.mjs
 *
 * Suite 05: Phase 4A.3 scoped Mode C dispatch/worker and Mode B/Mode A velocity partition gating tests.
 */

import assert from 'node:assert/strict';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import {
  fetchActiveSerpKeywords,
  fetchActiveVelocityKeywords
} from '../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { runGlobalKeywordSweepMode } from '../../scripts/lib/keyword-velocity-mode-a.mjs';
import {
  runFolderPinPartitionMode,
  runSingleKeywordPartitionMode
} from '../../scripts/lib/keyword-velocity-modes-bc.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runPhase4A3ScopedModeCTests() {
  // 1. Mode C dispatch with folder_id + target_keyword filters SQL by LOWER(tk.keyword) = ANY(...) and emits target_keyword, all_keyword_ids & workspace_id
  const scopedModeCSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM keyword_folders kf/i.test(q)) {
      return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 20 }];
    }
    if (/effective_serp_top_n/i.test(q)) return [{ id: 701, keyword: 'matcha cake', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
    if (/FROM keyword_folder_items kfi/i.test(q)) return [{ id: 701 }];
    return [];
  });
  const modeCRes = await runKeywordFleetDispatch({
    sql: scopedModeCSql,
    env: { FOLDER_ID: '13', TARGET_KEYWORD: 'matcha cake', WORKSPACE_ID: '2', RUN_KEYWORD_EXPANSION: 'false' }
  });
  assert.equal(modeCRes.mode, 'folder_pin_partition');
  assert.equal(modeCRes.taskCount, 20);
  assert.equal(modeCRes.matrixTasks[0].target_keyword, 'matcha cake');
  assert.equal(modeCRes.matrixTasks[0].all_keyword_ids, '701');
  assert.equal(modeCRes.matrixTasks[0].workspace_id, '2');
  assert.ok(scopedModeCSql.calls.some((c) => /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));

  // 2. Mode C worker enforces workspace mismatch guard AND scopes barrier + Phase 1B SQL (skipping full-folder pools) when rawTargetKeyword is set
  const wsMismatchSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS1 Folder', workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true }];
    return [];
  });
  const prevExitCode = process.exitCode;
  await runFolderPinPartitionMode({
    sql: wsMismatchSql,
    cfg: {
      workerIndex: 0, workerTotal: 1, folderIdInput: 13, workspaceIdInput: 2,
      rawTargetKeyword: 'matcha cake', keywordIdsInput: [], allKeywordIdsInput: [701],
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
    }
  });
  assert.equal(process.exitCode, 1);
  process.exitCode = prevExitCode;
  assert.equal(wsMismatchSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false);

  const scopedWorkerSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_crawl_enabled: true, velocity_tracking_enabled: true }];
    if (/COUNT\(\*\)::int as pending/i.test(q)) return [{ pending: 0 }];
    return [];
  });
  await runFolderPinPartitionMode({
    sql: scopedWorkerSql,
    cfg: {
      workerIndex: 1, workerTotal: 2, folderIdInput: 13, workspaceIdInput: 2,
      rawTargetKeyword: 'matcha cake', keywordIdsInput: [], allKeywordIdsInput: [701],
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
    }
  });
  assert.ok(scopedWorkerSql.calls.some((c) => /COUNT\(\*\)::int as pending/i.test(c.sql) && /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));
  assert.ok(scopedWorkerSql.calls.some((c) => /FROM keyword_serp_positions ksp/i.test(c.sql) && /JOIN tracked_keywords tk/i.test(c.sql) && /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));
  assert.equal(scopedWorkerSql.calls.some((c) => /FROM campaign_tracked_pins/i.test(c.sql)), false, 'Scoped Mode C must skip full-folder campaign_tracked_pins pool');

  // 3. P2-2: TF (serp=true, vel=false) + enable_serp_harvest=false returns 409 on routes and 0 tasks on Stage 0 Mode C / Mode A / Mode B
  const tfRouteSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 60, name: 'TF Campaign', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: false, newborn_crawl_enabled: false, metadata: {} }];
    }
    if (/FROM tracked_keywords tk/i.test(q)) {
      return [{ kw: 'tf kw', metadata: {}, serp_crawl_enabled: true, velocity_tracking_enabled: false }];
    }
    return [];
  });
  const tfApp = makeTestApp({ sql: tfRouteSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  let tfDispatches = 0;
  try {
    await withMockedGlobalFetch(
      async () => {
        tfDispatches += 1;
        return new Response(null, { status: 204 });
      },
      async () => {
        const rAudit409 = await tfApp.inject({
          method: 'POST', url: '/api/folders/60/dispatch-audit',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ enable_serp_harvest: false })
        });
        assert.equal(rAudit409.statusCode, 409);

        const rDwFolder409 = await tfApp.inject({
          method: 'POST', url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 60, enable_serp_harvest: false })
        });
        assert.equal(rDwFolder409.statusCode, 409);

        const rDwKw409 = await tfApp.inject({
          method: 'POST', url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ target_keyword: 'tf kw', enable_serp_harvest: 'false' })
        });
        assert.equal(rDwKw409.statusCode, 409);
      }
    );
    assert.equal(tfDispatches, 0, 'TF + enable_serp_harvest=false must emit 0 GHA dispatches');
  } finally {
    await tfApp.close();
  }

  // Stage 0 Mode C TF + ENABLE_SERP_HARVEST=false -> 0 tasks
  const modeCTf = await runKeywordFleetDispatch({
    sql: tfRouteSql,
    env: { FOLDER_ID: '60', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' }
  });
  assert.equal(modeCTf.taskCount, 0);
  assert.equal(modeCTf.paused, true);

  // Stage 0 Mode A TF + ENABLE_SERP_HARVEST=false -> 0 tasks
  const modeATfSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/effective_serp_top_n/i.test(q)) return [{ id: 801, keyword: 'tf sweep kw', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const modeATf = await runKeywordFleetDispatch({
    sql: modeATfSql,
    env: { WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false' }
  });
  assert.equal(modeATf.taskCount, 0);

  // Stage 0 Mode B TF + ENABLE_SERP_HARVEST=false -> 0 tasks
  const modeBTfSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
    return [];
  });
  const modeBTf = await runKeywordFleetDispatch({
    sql: modeBTfSql,
    env: { TARGET_KEYWORD: 'tf kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' }
  });
  assert.equal(modeBTf.taskCount, 0);
  assert.equal(modeBTf.paused, true);
}

export async function runPhase4A3ModesABGatingTests() {
  // 1. P1-5: Mode B FF (serpAllowed=false, velocityAllowed=false) returns BEFORE Phase 1A (0 SERP harvests, 0 Phase 1B queries)
  const modeBFfSql = createMockSql((q) => {
    if (/FROM tracked_keywords\b[\s\S]*WHERE (?:tk\.)?id =/i.test(q)) return [{ id: 99, keyword: 'ff kw', category: 'Food', target_pin_count: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: false, has_active_velocity: false }];
    return [];
  });
  await runSingleKeywordPartitionMode({
    sql: modeBFfSql,
    cfg: {
      workerIndex: 0, workerTotal: 1, targetKeyword: 'ff kw', keywordIdInput: 99, workspaceIdInput: 2,
      hasExplicitKeywordIdsEnv: false, hasExplicitAllKeywordIdsEnv: false,
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
    }
  });
  assert.equal(modeBFfSql.calls.some((c) => /phase1a_completed_token|FROM keyword_serp_positions/i.test(c.sql)), false, 'Mode B FF must exit before Phase 1A and Phase 1B');

  // 2. P1-6c: V6 symmetric workspace_keywords scoping for WS1 and WS2
  const qSql = createMockSql(() => []);
  await fetchActiveSerpKeywords(qSql, { workspaceId: 1 });
  await fetchActiveVelocityKeywords(qSql, { workspaceId: 2 });
  assert.ok(qSql.calls.some((c) => /workspace_keywords wk/i.test(c.sql) && c.values.includes(1)));
  assert.ok(qSql.calls.some((c) => /workspace_keywords wk/i.test(c.sql) && c.values.includes(2)));

  // 3. P1-6b: Mode A multi-worker comma dispatch uses explicit allSerpKeywordIdsInput (0 global DB query, 0s barrier, skips standalone pools)
  const commaModeASql = createMockSql((q) => {
    if (/COUNT\(\*\)::int AS pending/i.test(q)) return [{ pending: 0 }];
    return [];
  });
  await runGlobalKeywordSweepMode({
    sql: commaModeASql,
    cfg: {
      workerIndex: 1, workerTotal: 2,
      hasExplicitKeywordIdsEnv: true, keywordIdsInput: [], serpKeywordIdsInput: [],
      hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [701, 702], velocityKeywordIdsInput: [701, 702],
      hasExplicitAllSerpKeywordIdsEnv: true, allSerpKeywordIdsInput: [701],
      rawTargetKeyword: 'kw a,kw b', targetKeyword: '', keywordIdInput: null, workspaceIdInput: 2,
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
    }
  });
  const barrierCall = commaModeASql.calls.find((c) => /COUNT\(\*\)::int AS pending/i.test(c.sql));
  assert.ok(barrierCall && Array.isArray(barrierCall.values[0]) && barrierCall.values[0].length === 1 && barrierCall.values[0][0] === 701);
  assert.equal(commaModeASql.calls.some((c) => /FROM campaign_tracked_pins|FROM workspace_watchlist|FROM workspace_newborn_pins/i.test(c.sql)), false, 'Targeted comma Mode A must skip standalone pools');

  // 4. P1-3 & P2-3: Invalid crawl_scope returns 400 BAD_REQUEST across intake, sync, dispatch-workflow, dispatch-audit & Stage 0; valid dispatches include workspace_id
  const scopeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) {
      return [
        { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS2 Active', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, pin_graph_rules: {}, metadata: {} }];
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha latte', target_pin_count: 20 }];
    return [];
  });
  await assert.rejects(
    () => runModularKeywordIntake(scopeSql, { workspaceId: 2, keywords: ['matcha latte'], crawl_scope: 'bogus_scope', run_expansion: false }),
    (err) => err?.status === 400 && err?.code === 'BAD_REQUEST'
  );
  await assert.rejects(
    () => runKeywordFleetDispatch({ sql: scopeSql, env: { WORKSPACE_ID: '2', CRAWL_SCOPE: 'bogus_scope' } }),
    /Invalid crawl_scope/i
  );

  const scopeApp = makeTestApp({ sql: scopeSql, env: { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  const capturedInputs = [];
  try {
    const badSync = await scopeApp.inject({
      method: 'POST', url: '/api/keywords/sync',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
      payload: JSON.stringify({ keyword_id: 801, crawl_scope: 'bogus_scope' })
    });
    assert.equal(badSync.statusCode, 400);

    const badDw = await scopeApp.inject({
      method: 'POST', url: '/api/keywords/dispatch-workflow',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
      payload: JSON.stringify({ folder_id: 13, crawl_scope: 'bogus_scope' })
    });
    assert.equal(badDw.statusCode, 400);

    const badAudit = await scopeApp.inject({
      method: 'POST', url: '/api/folders/13/dispatch-audit',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
      payload: JSON.stringify({ crawl_scope: 'bogus_scope' })
    });
    assert.equal(badAudit.statusCode, 400);

    await withMockedGlobalFetch(
      async (_url, init) => {
        capturedInputs.push(JSON.parse(String(init?.body || '{}')).inputs);
        return new Response(null, { status: 204 });
      },
      async () => {
        const okSync = await scopeApp.inject({
          method: 'POST', url: '/api/keywords/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ keyword_id: 801, crawl_scope: 'active_serp' })
        });
        assert.equal(okSync.statusCode, 202);

        const okDw = await scopeApp.inject({
          method: 'POST', url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 13, crawl_scope: 'active_serp' })
        });
        assert.equal(okDw.statusCode, 200);

        const okAudit = await scopeApp.inject({
          method: 'POST', url: '/api/folders/13/dispatch-audit',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: JSON.stringify({ crawl_scope: 'active_serp' })
        });
        assert.equal(okAudit.statusCode, 200);
      }
    );
    assert.equal(capturedInputs.length, 3);
    assert.equal(capturedInputs.every((inp) => inp.workspace_id === '2' && inp.crawl_scope === 'active_serp'), true, 'All 3 routes must forward workspace_id="2" and crawl_scope="active_serp"');
  } finally {
    await scopeApp.close();
  }
}
