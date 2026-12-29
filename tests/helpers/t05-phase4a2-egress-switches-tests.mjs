/**
 * tests/helpers/t05-phase4a2-egress-switches-tests.mjs
 *
 * Suite 05: Phase 4A.2 P1-1/P1-2 503 GITHUB_TOKEN_MISSING zero-egress and P1-4 single-keyword 3-switch parity tests.
 */

import assert from 'node:assert/strict';
import { resolveOptionAShardCount } from '../../scripts/lib/fleet-matrix.mjs';
import { serializeFleetMatrixJson } from '../../scripts/lib/fleet-runner.mjs';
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
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { GH_ENV, wsHeaders, withApp } from './t05-quotas-crossover-tests.mjs';

const makeModeBCfg = (overrides) => ({
  workerIndex: 0, workerTotal: 1, targetKeyword: 'serp only kw', keywordIdInput: 42, workspaceIdInput: 1,
  hasExplicitAllKeywordIdsEnv: false, allKeywordIdsInput: [], velocityKeywordIdsInput: [],
  crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null,
  maxCatalogInspect: 0, enableSerpHarvest: false, ...overrides
});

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
  let outboundCallsNoToken = 0;
  await withApp({ sql: syncSql, env: {} }, async (noTokenApp) => {
    await withMockedGlobalFetch(
      async () => { outboundCallsNoToken += 1; return new Response('{}', { status: 200 }); },
      async () => {
        const intake503 = await noTokenApp.inject({ method: 'POST', url: '/api/keywords/intake', headers: wsHeaders(1), payload: JSON.stringify({ keywords: ['matcha latte'], folder_id: 33, run_expansion: true }) });
        assert.deepEqual([intake503.statusCode, intake503.json().error], [503, 'GITHUB_TOKEN_MISSING']);
        const sync503 = await noTokenApp.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(1), payload: JSON.stringify({ keyword_id: 801, folder_id: 33 }) });
        assert.deepEqual([sync503.statusCode, sync503.json().error], [503, 'GITHUB_TOKEN_MISSING']);
      }
    );
    assert.equal(outboundCallsNoToken, 0);
  });

  // 2. With GITHUB_PAT configured: /api/keywords/sync dispatches keyword-intelligence-velocity.yml returning 202 Accepted
  const dispatched = [];
  await withApp({ sql: syncSql, env: { GITHUB_PAT: 'pat_test_tok', GITHUB_REPOSITORY: 'owner/repo' } }, async (tokenApp) => {
    const sync202 = await withMockedGlobalFetch(
      async (url, init) => { dispatched.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) }); return new Response(null, { status: 204 }); },
      () => tokenApp.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(1), payload: JSON.stringify({ keyword_id: 801, folder_id: 33 }) })
    );
    assert.equal(sync202.statusCode, 202);
    const body = sync202.json();
    assert.deepEqual([body.accepted, body.dispatched, body.execution_mode, body.keyword, dispatched.length], [true, true, 'fleet', 'matcha latte', 1]);
    assert.ok(dispatched[0].url.includes('keyword-intelligence-velocity.yml'));
    assert.equal(dispatched[0].body.inputs.enable_serp_harvest, 'true');
  });

  // 3. /api/keywords/sync returns 409 when folder has serp_crawl_enabled=false
  const serpOffSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 34, name: 'SERP Off', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    return [];
  });
  await withApp({ sql: serpOffSql, env: GH_ENV }, async (serpOffApp) => {
    const res409 = await serpOffApp.inject({ method: 'POST', url: '/api/keywords/sync', headers: wsHeaders(1), payload: JSON.stringify({ keyword_id: 801, folder_id: 34 }) });
    assert.deepEqual([res409.statusCode, res409.json().error], [409, 'CAMPAIGN_SERP_CRAWL_DISABLED']);
  });
}

export async function runPhase4A2SingleKeywordSwitchParityTests() {
  // 1. POST /api/keywords/dispatch-workflow allows velocity-only folder & target_keyword forwarding enable_serp_harvest='false', 409 when BOTH false
  const dispatches = [];
  const velOnlySql = createMockSql((q) => {
    if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total_cnt: 1, active_cnt: 1 }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 50, name: 'Vel Only', workspace_id: 1, serp_crawl_enabled: false, velocity_tracking_enabled: true, newborn_crawl_enabled: false, metadata: {} }];
    if (/FROM tracked_keywords tk/i.test(q)) return [{ kw: 'vel only kw', metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: true }];
    return [];
  });
  await withApp({ sql: velOnlySql, env: GH_ENV }, async (velApp) => {
    await withMockedGlobalFetch(
      async (url, init) => { dispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) }); return new Response(null, { status: 204 }); },
      async () => {
        const rFolder = await velApp.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: wsHeaders(1), payload: JSON.stringify({ folder_id: 50 }) });
        assert.deepEqual([rFolder.statusCode, dispatches[0].body.inputs.enable_serp_harvest], [200, 'false']);
        const rKw = await velApp.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: wsHeaders(1), payload: JSON.stringify({ target_keyword: 'vel only kw' }) });
        assert.deepEqual([rKw.statusCode, dispatches[1].body.inputs.enable_serp_harvest], [200, 'false']);
      }
    );
  });

  const bothOffSql = createMockSql((q) => (
    /FROM tracked_keywords tk/i.test(q) ? [{ kw: 'both off kw', metadata: {}, serp_crawl_enabled: false, velocity_tracking_enabled: false }] : []
  ));
  await withApp({ sql: bothOffSql, env: GH_ENV }, async (bothOffApp) => {
    const r409 = await bothOffApp.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: wsHeaders(1), payload: JSON.stringify({ target_keyword: 'both off kw' }) });
    assert.equal(r409.statusCode, 409);
  });

  // 2. keyword-velocity-mode-a single-keyword Phase 1B filters via activeVelocityCampaignFilterSql
  const singleModeASql = createMockSql(() => []);
  await runGlobalKeywordSweepMode({
    sql: singleModeASql,
    cfg: {
      ...makeModeBCfg({ targetKeyword: 'vel disabled kw', keywordIdInput: null }),
      hasExplicitKeywordIdsEnv: false, keywordIdsInput: [], serpKeywordIdsInput: []
    }
  });
  assert.ok(singleModeASql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));
  assert.ok(singleModeASql.calls.some((c) => /FROM workspace_keywords wk/i.test(c.sql) && /NOT EXISTS \(\s*SELECT 1 FROM keyword_folder_items/i.test(c.sql)));

  // 3. keyword-fleet-dispatch separates SERP vs velocity on single-keyword pin_partition
  const singleSerpOnlySql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 301, keyword: 'serp only kw', category: 'Food', target_pin_count: 20, is_active: true }];
    return [];
  });
  const singleRes = await runKeywordFleetDispatch({ sql: singleSerpOnlySql, env: { TARGET_KEYWORD: 'serp only kw', WORKSPACE_ID: '1', RUN_KEYWORD_EXPANSION: 'false' } });
  assert.deepEqual(
    [singleRes.mode, singleRes.phase1aMatrixTasks[0].serp_keyword_ids, 'keyword_ids' in singleRes.phase1aMatrixTasks[0], singleRes.matrixTasks.length, singleRes.phase1aMatrixTasks[0].velocity_keyword_ids, singleRes.phase1aMatrixTasks[0].enable_serp_harvest],
    ['pin_partition', '301', false, 0, '', true]
  );
  assert.ok(singleSerpOnlySql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));

  // 4. Mode B runSingleKeywordPartitionMode skips Phase 1B when velocity disabled while allowing standalone keywords
  const kwRowById = (id, kw) => (q) => (/FROM tracked_keywords\b/i.test(q) && /WHERE\s+(?:tk\.)?id =/i.test(q) ? [{ id, keyword: kw, category: 'Food', target_pin_count: 20 }] : []);
  const modeBExplicitSkipSql = createMockSql(kwRowById(42, 'serp only kw'));
  await runSingleKeywordPartitionMode({ sql: modeBExplicitSkipSql, cfg: makeModeBCfg({ hasExplicitAllKeywordIdsEnv: true }) });
  assert.equal(modeBExplicitSkipSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false);

  const modeBDbSkipSql = createMockSql((q) => {
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
    return kwRowById(42, 'serp only kw')(q);
  });
  await runSingleKeywordPartitionMode({ sql: modeBDbSkipSql, cfg: makeModeBCfg({}) });
  assert.ok(modeBDbSkipSql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));
  assert.equal(modeBDbSkipSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false);

  const modeBStandaloneSql = createMockSql((q) => {
    if (/linked_count/i.test(q)) return [{ linked_count: 0, has_active_serp: false, has_active_velocity: false, has_workspace_keyword: true, has_active_workspace_keyword: true }];
    return kwRowById(43, 'standalone kw')(q);
  });
  await runSingleKeywordPartitionMode({ sql: modeBStandaloneSql, cfg: makeModeBCfg({ targetKeyword: 'standalone kw', keywordIdInput: 43 }) });
  assert.ok(modeBStandaloneSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)));

  // 5. Option A+ unified scaling, < 256 KB compact matrix & 0-SERP creator daily snapshots
  const dynEnv = { DYNAMIC_SHARD_SIZING: 'true' };
  assert.deepEqual([
    resolveOptionAShardCount({ workload: 999, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
    resolveOptionAShardCount({ workload: 1000, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
    resolveOptionAShardCount({ workload: 55000, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }),
    resolveOptionAShardCount({ workload: 55000, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 12, snapToDivisorsOf20: true })
  ], [1, 2, 20, 10]);
  assert.throws(() => serializeFleetMatrixJson([{ pad: 'a'.repeat(260 * 1024) }]), /exceeds GitHub Actions output limit/i);

  const manyKwRows = Array.from({ length: 55 }, (_, i) => ({ id: 1000 + i, keyword: `kw-${i}`, category: 'General', target_pin_count: 20, effective_serp_top_n: 20 }));
  const compactModeASql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/effective_serp_top_n/i.test(q)) return manyKwRows;
    if (/FROM tracked_keywords tk/i.test(q)) return manyKwRows.map(({ id, keyword, category }) => ({ id, keyword, category }));
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const compactRes = await runKeywordFleetDispatch({ sql: compactModeASql, env: { WORKSPACE_ID: '2', ...dynEnv } });
  // PR-13 linear Phase-1B sizing: 55 keywords * 20 * 1.5 = 1650 pins -> ceil(1650/150) = 11 shards (no divisor-of-20 snap)
  assert.deepEqual([compactRes.phase1aTaskCount, compactRes.phase1bTaskCount, compactRes.matrixTasks[0].compact_matrix, compactRes.matrixTasks[0].serp_keyword_ids, compactRes.matrixTasks[0].velocity_keyword_ids], [3, 11, true, '', '']);
  assert.ok(Buffer.byteLength(JSON.stringify(compactRes.matrixTasks), 'utf8') < 256 * 1024);

  const zeroSerpCreatorSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM public\.workspace_creator_tracked_pins/i.test(q)) return [{ remaining: 120 }];
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const zeroSerpRes = await runKeywordFleetDispatch({ sql: zeroSerpCreatorSql, env: { WORKSPACE_ID: '2', ...dynEnv } });
  assert.deepEqual([zeroSerpRes.mode, zeroSerpRes.taskCount, zeroSerpRes.matrixTasks[0].due_velocity_pins_count], ['keyword_sweep', 2, 120]);

  // 6. Expansion-only Stage-0 dispatch when SERP & velocity disabled across Mode B & Mode C
  const expOnlyModeBSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: false, has_active_velocity: false }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 910, keyword: 'expand only kw', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'CA', run_expansion: true } } }];
    return [];
  });
  const expOnlyB = await runKeywordFleetDispatch({ sql: expOnlyModeBSql, env: { TARGET_KEYWORD: 'expand only kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', ...dynEnv } });
  assert.deepEqual([expOnlyB.mode, expOnlyB.phase1aTaskCount, expOnlyB.matrixTasks.length, expOnlyB.phase1aMatrixTasks[0].run_expansion, expOnlyB.phase1aMatrixTasks[0].expansion_keyword_ids, expOnlyB.phase1aMatrixTasks[0].expansion_country, expOnlyB.phase1aMatrixTasks[0].enable_serp_harvest], ['pin_partition', 1, 0, true, '910', 'CA', false]);

  const expOnlyModeCSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM keyword_folders kf/i.test(q)) return [{ id: 77, name: 'Paused SERP Folder', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: false, velocity_tracking_enabled: false, metadata: {}, workspace_default_serp_top_n: 20 }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 911, keyword: 'folder exp kw', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'FR', run_expansion: true } } }];
    return [];
  });
  const expOnlyC = await runKeywordFleetDispatch({ sql: expOnlyModeCSql, env: { FOLDER_ID: '77', TARGET_KEYWORD: 'folder exp kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', ...dynEnv } });
  assert.deepEqual([expOnlyC.mode, expOnlyC.phase1aTaskCount, expOnlyC.matrixTasks.length, expOnlyC.phase1aMatrixTasks[0].run_expansion, expOnlyC.phase1aMatrixTasks[0].expansion_keyword_ids, expOnlyC.phase1aMatrixTasks[0].expansion_country], ['folder_pin_partition', 1, 0, true, '911', 'FR']);

  // 7. Confirmed 404/410 guard (archived_404, 0 daily metric rows, skip already-deleted), 100-tag retention & Stage-2 intake pruning
  assert.equal(classifyInspectPinOutcome({ ok: false, status: 410 }).isConfirmed404, true);
  const alreadyDeletedPin = { pin_id: '991122334455', save_count: 500, is_hydrated: true, metadata: { is_deleted: true, deleted_status: 'archived_404' } };
  assert.equal(evaluateHydrationGuard(alreadyDeletedPin, Date.now(), { forceDeepRefresh: true }).lane, 'deleted');

  const liveTo410Pin = { pin_id: '991122334466', keyword_id: 1, save_count: 420, repin_count: 88, is_hydrated: false, metadata: {} };
  const inspected410 = await inspectPinsConcurrently([alreadyDeletedPin, liveTo410Pin], { id: 1 }, 'Test410', {
    forceDeepRefresh: true, skipJitter: true, batchPidgetsFn: async () => new Map(),
    fetchPinHybridFn: async () => ({ ok: false, status: 410, confirmed_deleted: true }),
    fetchPinFromPinterestFn: async () => ({ ok: false, status: 410, confirmed_deleted: true })
  });
  assert.deepEqual([inspected410.length, inspected410[0].is_deleted, inspected410[0].was_live_scraped, inspected410[0].save_count, inspected410[0].repin_count, inspected410[0].extra_meta.deleted_status], [1, true, false, null, null, 'archived_404']);

  const syncList410 = buildUnifiedSyncList([alreadyDeletedPin, liveTo410Pin], inspected410, 1);
  assert.deepEqual([syncList410.length, syncList410[0].save_count], [1, null]);
  const flush410Sql = createMockSql(() => []);
  await flushToUnifiedPostgres(syncList410, { id: 1, workspace_id: 2 }, null, { sql: flush410Sql, workspaceId: 2 });
  assert.equal(flush410Sql.calls.some((c) => /INSERT INTO pins_daily_metrics/i.test(c.sql)), false);
  assert.ok(flush410Sql.calls.some((c) => /UPDATE universal_master_pins/i.test(c.sql) && /archived_404/i.test(`${c.sql} ${JSON.stringify(c.values)}`)));

  const tags45 = Array.from({ length: 45 }, (_, i) => `Botanical Tag ${i + 1}`);
  const prep45 = buildPreparedSerpPins({
    rawResults: [{ id: '991122334477', type: 'pin', title: 'Many Tags', pin_join: { visual_annotation: tags45 } }],
    keywordText: 'botanical', targetCount: 5, excludeBoardsAndSuggestions: true, excludePromoted: true,
    excludeIgnoredPins: false, ignoredPinSet: new Set(), existingDisplacedMap: new Map(),
    immediateMap: new Map(), baselineMap: new Map(), baselineSnapshotDate: null,
    globalSavesMap: new Map(), globalRepinsMap: new Map()
  });
  assert.equal(prep45.preparedPins[0].visual_annotations.length, 9);
  assert.equal(buildCachedCarryoverRecord({ pin_id: '991122334477', visual_annotations: tags45, metadata: {} }, null, { save_count: 10, repin_count: 2, comment_count: 0, share_count: 0 }).visual_annotations.length, 9);

  const deepPin = { pin_id: '991122334488', metadata: {} };
  await enrichSerpPinsDeepDna({
    preparedPins: [deepPin], baselineMap: new Map(), baselineSnapshotDate: null,
    masterCacheMap: new Map([['991122334488', { metadata: { is_deleted: true, deleted_status: 'archived_404' } }]]),
    recomputeVelocityAfterEnrich: () => {}
  });
  assert.equal(deepPin.was_live_scraped, undefined);

  const pruneBatchSql = createMockSql((q) => {
    if (/UPDATE workspace_keywords wk/i.test(q) && /remaining_batches/i.test(q)) return [{ keyword_id: 910, batches_empty: true }];
    if (/UPDATE tracked_keywords/i.test(q) && /metadata -/i.test(q)) return [{ id: 910 }];
    return [];
  });
  await runKeywordFleetConsolidate({ sql: pruneBatchSql, env: { MODE: 'keyword_sweep', WORKSPACE_ID: '2', INTAKE_BATCH_ID: 'intake_ws_2_testbatch01' } });
  assert.ok(pruneBatchSql.calls.some((c) => /UPDATE workspace_keywords wk/i.test(c.sql) && /intake_batches/i.test(c.sql)));
  assert.ok(pruneBatchSql.calls.some((c) => /UPDATE tracked_keywords/i.test(c.sql) && c.values.includes('intake_ws_2')));
}
