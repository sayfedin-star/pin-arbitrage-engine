/**
 * tests/helpers/t05-phase4a2-egress-switches-tests.mjs
 *
 * Suite 05: Phase 4A.2 P1-1/P1-2 503 GITHUB_TOKEN_MISSING zero-egress and P1-4 single-keyword 3-switch parity tests.
 */

import assert from 'node:assert/strict';
import {
  resolveDynamicFleetWorkerCount,
  serializeFleetMatrixJson
} from '../../scripts/lib/fleet-runner.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { runKeywordFleetConsolidate } from '../../scripts/lib/keyword-fleet-consolidate.mjs';
import { runGlobalKeywordSweepMode } from '../../scripts/lib/keyword-velocity-mode-a.mjs';
import { runSingleKeywordPartitionMode } from '../../scripts/lib/keyword-velocity-modes-bc.mjs';
import {
  evaluateHydrationGuard,
  classifyInspectPinOutcome,
  buildCachedCarryoverRecord,
  buildUnifiedSyncList
} from '../../scripts/lib/keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from '../../scripts/lib/keyword-velocity-inspect.mjs';
import { flushToUnifiedPostgres } from '../../scripts/lib/keyword-velocity-flush.mjs';
import { buildPreparedSerpPins } from '../../src/modules/keywords/serp-crawler-enrich.mjs';
import { enrichSerpPinsDeepDna } from '../../src/modules/keywords/serp-crawler-deep-dna.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runPhase4A2ZeroEgressIntakeSyncTests() {
  const syncSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 33, name: 'Active Folder', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha latte', target_pin_count: 20 }];
    return [];
  });

  // 1. Without GITHUB_TOKEN: /api/keywords/intake & /api/keywords/sync both return 503 GITHUB_TOKEN_MISSING with 0 fetches
  const noTokenApp = makeTestApp({ sql: syncSql, env: {} });
  let outboundCallsNoToken = 0;
  try {
    await withMockedGlobalFetch(
      async () => {
        outboundCallsNoToken += 1;
        return new Response('{}', { status: 200 });
      },
      async () => {
        const intake503 = await noTokenApp.inject({
          method: 'POST',
          url: '/api/keywords/intake',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ keywords: ['matcha latte'], folder_id: 33, run_expansion: true })
        });
        assert.equal(intake503.statusCode, 503);
        assert.equal(intake503.json().error, 'GITHUB_TOKEN_MISSING');

        const sync503 = await noTokenApp.inject({
          method: 'POST',
          url: '/api/keywords/sync',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ keyword_id: 801, folder_id: 33 })
        });
        assert.equal(sync503.statusCode, 503);
        assert.equal(sync503.json().error, 'GITHUB_TOKEN_MISSING');
      }
    );
    assert.equal(outboundCallsNoToken, 0, 'Must perform 0 outbound HTTP calls when GITHUB_TOKEN is missing');
  } finally {
    await noTokenApp.close();
  }

  // 2. With GITHUB_PAT configured: /api/keywords/sync dispatches keyword-intelligence-velocity.yml returning 202 Accepted (0 Pinterest calls)
  const tokenApp = makeTestApp({
    sql: syncSql,
    env: { GITHUB_PAT: 'pat_test_tok', GITHUB_REPOSITORY: 'owner/repo' }
  });
  const dispatched = [];
  try {
    const sync202 = await withMockedGlobalFetch(
      async (url, init) => {
        dispatched.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      },
      () => tokenApp.inject({
        method: 'POST',
        url: '/api/keywords/sync',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ keyword_id: 801, folder_id: 33 })
      })
    );
    assert.equal(sync202.statusCode, 202);
    const body = sync202.json();
    assert.equal(body.accepted, true);
    assert.equal(body.dispatched, true);
    assert.equal(body.execution_mode, 'fleet');
    assert.equal(body.keyword, 'matcha latte');
    assert.equal(dispatched.length, 1);
    assert.ok(dispatched[0].url.includes('keyword-intelligence-velocity.yml'));
    assert.equal(dispatched[0].body.inputs.enable_serp_harvest, 'true');
  } finally {
    await tokenApp.close();
  }

  // 3. /api/keywords/sync returns 409 when folder has serp_crawl_enabled=false
  const serpOffSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 34, name: 'SERP Off', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    return [];
  });
  const serpOffApp = makeTestApp({ sql: serpOffSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const res409 = await serpOffApp.inject({
      method: 'POST',
      url: '/api/keywords/sync',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({ keyword_id: 801, folder_id: 34 })
    });
    assert.equal(res409.statusCode, 409);
    assert.equal(res409.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');
  } finally {
    await serpOffApp.close();
  }
}

export async function runPhase4A2SingleKeywordSwitchParityTests() {
  // 1. POST /api/keywords/dispatch-workflow allows velocity-only folder & velocity-only target_keyword forwarding enable_serp_harvest='false', and returns 409 when BOTH switches false
  const dispatches = [];
  const velOnlySql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 50, name: 'Vel Only', workspace_id: 1, serp_crawl_enabled: false, velocity_tracking_enabled: true, newborn_crawl_enabled: false, metadata: {} }];
    }
    if (/FROM tracked_keywords tk/i.test(q)) {
      return [{ kw: 'vel only kw', metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: true }];
    }
    return [];
  });
  const velApp = makeTestApp({ sql: velOnlySql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(
      async (url, init) => {
        dispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      },
      async () => {
        const rFolder = await velApp.inject({
          method: 'POST',
          url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ folder_id: 50 })
        });
        assert.equal(rFolder.statusCode, 200);
        assert.equal(dispatches[0].body.inputs.enable_serp_harvest, 'false');

        const rKw = await velApp.inject({
          method: 'POST',
          url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: JSON.stringify({ target_keyword: 'vel only kw' })
        });
        assert.equal(rKw.statusCode, 200);
        assert.equal(dispatches[1].body.inputs.enable_serp_harvest, 'false');
      }
    );
  } finally {
    await velApp.close();
  }

  const bothOffSql = createMockSql((q) => {
    if (/FROM tracked_keywords tk/i.test(q)) {
      return [{ kw: 'both off kw', metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: false }];
    }
    return [];
  });
  const bothOffApp = makeTestApp({ sql: bothOffSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const r409 = await bothOffApp.inject({
      method: 'POST',
      url: '/api/keywords/dispatch-workflow',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({ target_keyword: 'both off kw' })
    });
    assert.equal(r409.statusCode, 409);
  } finally {
    await bothOffApp.close();
  }

  // 2. keyword-velocity-mode-a single-keyword Phase 1B filters via activeVelocityCampaignFilterSql
  const singleModeASql = createMockSql(() => []);
  await runGlobalKeywordSweepMode({
    sql: singleModeASql,
    cfg: {
      workerIndex: 0,
      workerTotal: 1,
      hasExplicitKeywordIdsEnv: false,
      hasExplicitAllKeywordIdsEnv: false,
      targetKeyword: 'vel disabled kw',
      keywordIdInput: null,
      keywordIdsInput: [],
      serpKeywordIdsInput: [],
      allKeywordIdsInput: [],
      velocityKeywordIdsInput: [],
      workspaceIdInput: 1,
      crawlScope: 'all_pins',
      cookie: '',
      stepSummaryPath: null,
      explicitMaxSerpPins: null,
      maxCatalogInspect: 0,
      enableSerpHarvest: false
    }
  });
  assert.ok(singleModeASql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Single-keyword Mode A velocity query must apply activeVelocityCampaignFilterSql');
  assert.ok(singleModeASql.calls.some((c) => /FROM workspace_keywords wk/i.test(c.sql) && /NOT EXISTS \(\s*SELECT 1 FROM keyword_folder_items/i.test(c.sql)), 'Standalone workspace_keywords with 0 folder links must remain eligible');

  // 3. keyword-fleet-dispatch separates SERP vs velocity on single-keyword pin_partition & comma keyword_sweep
  const singleSerpOnlySql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 301, keyword: 'serp only kw', category: 'Food', target_pin_count: 20, is_active: true }];
    return [];
  });
  const singleRes = await runKeywordFleetDispatch({ sql: singleSerpOnlySql, env: { TARGET_KEYWORD: 'serp only kw', WORKSPACE_ID: '1', RUN_KEYWORD_EXPANSION: 'false' } });
  assert.equal(singleRes.mode, 'pin_partition');
  assert.equal(singleRes.matrixTasks[0].serp_keyword_ids, '301');
  assert.equal(singleRes.matrixTasks[19].keyword_ids, '301', 'All 20 Mode B tasks must receive keyword_ids when SERP harvest is active');
  assert.equal(singleRes.matrixTasks[0].velocity_keyword_ids, '');
  assert.equal(singleRes.matrixTasks[0].all_keyword_ids, '');
  assert.equal(singleRes.matrixTasks[0].enable_serp_harvest, true);
  assert.ok(singleSerpOnlySql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));

  // 4. Mode B runSingleKeywordPartitionMode skips Phase 1B when velocity_tracking_enabled=false (both explicit ALL_KEYWORD_IDS='' AND direct CLI DB switch check) while allowing standalone/enabled keywords
  const modeBExplicitSkipSql = createMockSql((q) => {
    if (/FROM tracked_keywords\b/i.test(q) && /WHERE\s+(?:tk\.)?id =/i.test(q)) return [{ id: 42, keyword: 'serp only kw', category: 'Food', target_pin_count: 20 }];
    return [];
  });
  await runSingleKeywordPartitionMode({
    sql: modeBExplicitSkipSql,
    cfg: {
      workerIndex: 0, workerTotal: 1, targetKeyword: 'serp only kw', keywordIdInput: 42, workspaceIdInput: 1,
      hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
    }
  });
  assert.equal(modeBExplicitSkipSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false, 'Mode B must skip Phase 1B when explicit ALL_KEYWORD_IDS is empty');

  const modeBDbSkipSql = createMockSql((q) => {
    if (/FROM tracked_keywords\b/i.test(q) && /WHERE\s+(?:tk\.)?id =/i.test(q)) return [{ id: 42, keyword: 'serp only kw', category: 'Food', target_pin_count: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
    return [];
  });
  await runSingleKeywordPartitionMode({
    sql: modeBDbSkipSql,
    cfg: {
      workerIndex: 0, workerTotal: 1, targetKeyword: 'serp only kw', keywordIdInput: 42, workspaceIdInput: 1,
      hasExplicitAllKeywordIdsEnv: false, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
    }
  });
  assert.ok(modeBDbSkipSql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Direct CLI Mode B must check activeVelocityCampaignFilterSql');
  assert.equal(modeBDbSkipSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false, 'Direct CLI Mode B must skip Phase 1B when velocityAllowed is false');

  const modeBStandaloneSql = createMockSql((q) => {
    if (/FROM tracked_keywords\b/i.test(q) && /WHERE\s+(?:tk\.)?id =/i.test(q)) return [{ id: 43, keyword: 'standalone kw', category: 'Food', target_pin_count: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 0, has_active_serp: false, has_active_velocity: false, has_workspace_keyword: true, has_active_workspace_keyword: true }];
    return [];
  });
  await runSingleKeywordPartitionMode({
    sql: modeBStandaloneSql,
    cfg: {
      workerIndex: 0, workerTotal: 1, targetKeyword: 'standalone kw', keywordIdInput: 43, workspaceIdInput: 1,
      hasExplicitAllKeywordIdsEnv: false, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
    }
  });
  assert.ok(modeBStandaloneSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), 'Standalone unfoldered keyword must still proceed to Phase 1B');

  // 5. Phase 1 W1.1: Canonical 1..20 scaling, < 256 KB compact matrix (>40 kw without intake_batch_id) & 0-SERP creator/full_sweep daily snapshots
  assert.equal(resolveDynamicFleetWorkerCount({ itemCount: 1, effectivePinWorkload: 10, env: { DYNAMIC_SHARD_SIZING: 'true' } }), 1);
  assert.equal(resolveDynamicFleetWorkerCount({ itemCount: 1, effectivePinWorkload: 11, env: { DYNAMIC_SHARD_SIZING: 'true' } }), 2);
  assert.equal(resolveDynamicFleetWorkerCount({ itemCount: 20, effectivePinWorkload: 0, env: { DYNAMIC_SHARD_SIZING: 'true' } }), 20);
  assert.equal(resolveDynamicFleetWorkerCount({ itemCount: 1, effectivePinWorkload: 101, env: { DYNAMIC_SHARD_SIZING: 'true' } }), 20);
  assert.throws(() => serializeFleetMatrixJson([{ pad: 'a'.repeat(260 * 1024) }]), /exceeds GitHub Actions output limit/i);

  const manyKwRows = Array.from({ length: 55 }, (_, i) => ({
    id: 1000 + i, keyword: `kw-${i}`, category: 'General', target_pin_count: 20, effective_serp_top_n: 20
  }));
  const compactModeASql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/effective_serp_top_n/i.test(q)) return manyKwRows;
    if (/FROM tracked_keywords tk/i.test(q)) return manyKwRows.map(({ id, keyword, category }) => ({ id, keyword, category }));
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const compactRes = await runKeywordFleetDispatch({
    sql: compactModeASql,
    env: { WORKSPACE_ID: '2', DYNAMIC_SHARD_SIZING: 'true' }
  });
  assert.equal(compactRes.taskCount, 20);
  assert.equal(compactRes.matrixTasks[0].compact_matrix, true);
  assert.equal(compactRes.matrixTasks[0].serp_keyword_ids, '');
  assert.equal(compactRes.matrixTasks[0].velocity_keyword_ids, '');
  assert.ok(Buffer.byteLength(JSON.stringify(compactRes.matrixTasks), 'utf8') < 256 * 1024);

  const zeroSerpCreatorSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM public\.workspace_creator_tracked_pins/i.test(q)) return [{ total: 120 }];
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const zeroSerpRes = await runKeywordFleetDispatch({
    sql: zeroSerpCreatorSql,
    env: { WORKSPACE_ID: '2', DYNAMIC_SHARD_SIZING: 'true' }
  });
  assert.equal(zeroSerpRes.mode, 'keyword_sweep');
  assert.equal(zeroSerpRes.taskCount, 20, '0 SERP keywords with >100 creator tracked pins must still dispatch 20 daily snapshot workers');
  assert.equal(zeroSerpRes.matrixTasks[0].creator_tracked_pins_count, 120);

  // 6. Phase 1 W1.1: Expansion-only Stage-0 dispatch (0 HTTP in Stage 0) when SERP & velocity are disabled across Mode B & Mode C
  const expOnlyModeBSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: false, has_active_velocity: false }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
      return [{ id: 910, keyword: 'expand only kw', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'CA', run_expansion: true } } }];
    }
    return [];
  });
  const expOnlyB = await runKeywordFleetDispatch({
    sql: expOnlyModeBSql,
    env: { TARGET_KEYWORD: 'expand only kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', DYNAMIC_SHARD_SIZING: 'true' }
  });
  assert.equal(expOnlyB.mode, 'pin_partition');
  assert.equal(expOnlyB.taskCount, 1);
  assert.equal(expOnlyB.matrixTasks[0].run_expansion, true);
  assert.equal(expOnlyB.matrixTasks[0].expansion_keyword_ids, '910');
  assert.equal(expOnlyB.matrixTasks[0].expansion_country, 'CA');
  assert.equal(expOnlyB.matrixTasks[0].enable_serp_harvest, false);

  const expOnlyModeCSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM keyword_folders kf/i.test(q)) {
      return [{ id: 77, name: 'Paused SERP Folder', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: false, velocity_tracking_enabled: false, metadata: {}, workspace_default_serp_top_n: 20 }];
    }
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
      return [{ id: 911, keyword: 'folder exp kw', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'FR', run_expansion: true } } }];
    }
    return [];
  });
  const expOnlyC = await runKeywordFleetDispatch({
    sql: expOnlyModeCSql,
    env: { FOLDER_ID: '77', TARGET_KEYWORD: 'folder exp kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', DYNAMIC_SHARD_SIZING: 'true' }
  });
  assert.equal(expOnlyC.mode, 'folder_pin_partition');
  assert.equal(expOnlyC.taskCount, 1);
  assert.equal(expOnlyC.matrixTasks[0].run_expansion, true);
  assert.equal(expOnlyC.matrixTasks[0].expansion_keyword_ids, '911');
  assert.equal(expOnlyC.matrixTasks[0].expansion_country, 'FR');

  // 7. Phase 1 W1.1: Confirmed 404/410 guard (archived_404, 0 daily metric rows, skip already-deleted), 100-tag retention & Stage-2 intake metadata pruning
  assert.equal(classifyInspectPinOutcome({ ok: false, status: 410 }).isConfirmed404, true);
  const alreadyDeletedPin = { pin_id: '991122334455', save_count: 500, is_hydrated: true, metadata: { is_deleted: true, deleted_status: 'archived_404' } };
  assert.equal(evaluateHydrationGuard(alreadyDeletedPin, Date.now(), { forceDeepRefresh: true }).lane, 'deleted');

  const liveTo410Pin = { pin_id: '991122334466', keyword_id: 1, save_count: 420, repin_count: 88, is_hydrated: false, metadata: {} };
  const inspected410 = await inspectPinsConcurrently([alreadyDeletedPin, liveTo410Pin], { id: 1 }, 'Test410', {
    forceDeepRefresh: true,
    skipJitter: true,
    batchPidgetsFn: async () => new Map(),
    fetchPinHybridFn: async () => ({ ok: false, status: 410, confirmed_deleted: true }),
    fetchPinFromPinterestFn: async () => ({ ok: false, status: 410, confirmed_deleted: true })
  });
  assert.equal(inspected410.length, 1, 'Already-deleted pin must be skipped with 0 HTTP calls');
  assert.equal(inspected410[0].is_deleted, true);
  assert.equal(inspected410[0].was_live_scraped, false);
  assert.equal(inspected410[0].save_count, null);
  assert.equal(inspected410[0].repin_count, null);
  assert.equal(inspected410[0].extra_meta.deleted_status, 'archived_404');

  const syncList410 = buildUnifiedSyncList([alreadyDeletedPin, liveTo410Pin], inspected410, 1);
  assert.equal(syncList410.length, 1);
  assert.equal(syncList410[0].save_count, null);
  const flush410Sql = createMockSql(() => []);
  await flushToUnifiedPostgres(syncList410, { id: 1, workspace_id: 2 }, null, { sql: flush410Sql, workspaceId: 2 });
  assert.equal(flush410Sql.calls.some((c) => /INSERT INTO pins_daily_metrics/i.test(c.sql)), false, 'Confirmed 404/410 must write 0 rows to pins_daily_metrics');
  assert.ok(flush410Sql.calls.some((c) => /UPDATE universal_master_pins/i.test(c.sql) && /archived_404/i.test(c.sql)));

  const tags45 = Array.from({ length: 45 }, (_, i) => `Botanical Tag ${i + 1}`);
  const prep45 = buildPreparedSerpPins({
    rawResults: [{ id: '991122334477', type: 'pin', title: 'Many Tags', pin_join: { visual_annotation: tags45 } }],
    keywordText: 'botanical', targetCount: 5, excludeBoardsAndSuggestions: true, excludePromoted: true,
    excludeIgnoredPins: false, ignoredPinSet: new Set(), existingDisplacedMap: new Map(),
    immediateMap: new Map(), baselineMap: new Map(), baselineSnapshotDate: null,
    globalSavesMap: new Map(), globalRepinsMap: new Map()
  });
  assert.equal(prep45.preparedPins[0].visual_annotations.length, 45, 'SERP enrich must retain >15 tags up to 100');
  const carryover45 = buildCachedCarryoverRecord({ pin_id: '991122334477', visual_annotations: tags45, metadata: {} }, null, { save_count: 10, repin_count: 2, comment_count: 0, share_count: 0 });
  assert.equal(carryover45.visual_annotations.length, 45);

  // Deep DNA skips already-deleted cached pins with 0 fetches
  const deepPin = { pin_id: '991122334488', metadata: {} };
  await enrichSerpPinsDeepDna({
    preparedPins: [deepPin], baselineMap: new Map(), baselineSnapshotDate: null,
    masterCacheMap: new Map([['991122334488', { metadata: { is_deleted: true, deleted_status: 'archived_404' } }]]),
    recomputeVelocityAfterEnrich: () => {}
  });
  assert.equal(deepPin.was_live_scraped, undefined);

  // Stage-2 consolidation prunes consumed intake_batches & intake_ws_<wid> metadata
  const pruneBatchSql = createMockSql((q) => {
    if (/UPDATE workspace_keywords wk/i.test(q) && /remaining_batches/i.test(q)) return [{ keyword_id: 910, batches_empty: true }];
    if (/UPDATE tracked_keywords/i.test(q) && /metadata -/i.test(q)) return [{ id: 910 }];
    return [];
  });
  await runKeywordFleetConsolidate({
    sql: pruneBatchSql,
    env: { MODE: 'keyword_sweep', WORKSPACE_ID: '2', INTAKE_BATCH_ID: 'intake_ws_2_testbatch01' }
  });
  assert.ok(pruneBatchSql.calls.some((c) => /UPDATE workspace_keywords wk/i.test(c.sql) && /intake_batches/i.test(c.sql)));
  assert.ok(pruneBatchSql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql) && c.values.includes('intake_ws_2')));
}
