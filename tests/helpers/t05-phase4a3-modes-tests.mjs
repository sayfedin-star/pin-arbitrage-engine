/**
 * tests/helpers/t05-phase4a3-modes-tests.mjs
 *
 * Suite 05: Phase 4A.2 SERP/Displaced/Pulse XSS sanitization, Phase 4A.3 Stage 0 4-source expansion,
 * scoped Mode C dispatch/worker, and Mode B/Mode A velocity partition gating tests.
 */

import assert from 'node:assert/strict';
import { getKeywordDisplacedPins } from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { getKeywordSERPComparison } from '../../src/modules/keywords/serp-dossier-service.mjs';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import { clearInterestVolumeCachesForTest } from '../../src/modules/keywords/trends-interest.mjs';
import { querySinglePassBreakoutRadar } from '../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { sanitizeWinningPinRow } from '../../src/modules/pulse/pulse-single-pass-helpers.mjs';
import { buildBreakoutAndSurgeFeeds, assemblePulsePayload } from '../../src/modules/pulse/pulse-payload-builder.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { runStage1ExpansionSlice } from '../../scripts/lib/keyword-fleet-expansion.mjs';
import { fetchActiveSerpKeywords, fetchActiveVelocityKeywords } from '../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { runGlobalKeywordSweepMode } from '../../scripts/lib/keyword-velocity-mode-a.mjs';
import { runFolderPinPartitionMode, runSingleKeywordPartitionMode } from '../../scripts/lib/keyword-velocity-modes-bc.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { TWO_WS, wsHeaders, jsonRes, withApp } from './t05-quotas-crossover-tests.mjs';

const PAT_ENV = { GITHUB_PAT: 'pat_tok', GITHUB_REPOSITORY: 'owner/repo' };

export async function runPhase4A2SerpDisplacedXssTests() {
  const xssUrl = '&#106;avascript:alert(1)';

  // 1. getKeywordSERPComparison & getKeywordDisplacedPins
  const dossierSql = createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 10, keyword: 'pasta', category: 'Food', is_active: true, last_crawled_at: new Date().toISOString() }];
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
    if (/PERCENTILE_CONT/i.test(q)) return [{ median_saves: 500, domainless_top10: 0 }];
    if (/FROM keyword_serp_positions ksp/i.test(q)) {
      return [{
        pin_id: '950000000001', keyword_id: 10, rank_position: 1, last_known_rank: 2,
        title: 'Pasta &amp; Basil&#174;', board_name: 'Dinner &amp; Bowls', description: 'Warm &amp; Cozy',
        destination_url: xssUrl, domain: 'example.com', save_count: 100, repin_count: 20, daily_save_velocity: 5,
        metadata: { board_name: 'Dinner &amp; Bowls' }
      }];
    }
    return [];
  });
  const compOut = await getKeywordSERPComparison(dossierSql, 10);
  assert.deepEqual([compOut.current_pins[0].destination_url, compOut.current_pins[0].title, compOut.dropped_out_pins[0].destination_url, compOut.dropped_out_pins[0].board_name], ['', 'Pasta & Basil®', '', 'Dinner & Bowls']);

  const dispOut = await getKeywordDisplacedPins(dossierSql, 10);
  assert.deepEqual([dispOut.pins[0].destination_url, dispOut.pins[0].title, dispOut.pins[0].board_name], ['', 'Pasta & Basil®', 'Dinner & Bowls']);

  // 2. pulse-single-pass-sql.mjs
  const pulseQuerySql = createMockSql((q) => (/SET LOCAL jit/i.test(q) ? [] : [{
    winning_pins: [{
      pin_id: '950000000002', title: 'Pulse &amp; Glow&#174;', board_name: 'Home &amp; Kitchen',
      description: 'Quick &amp; Easy', destination_url: xssUrl, domain: 'blog.com', save_count: 250, repin_count: 40, is_hydrated: true
    }]
  }]));
  const radarOut = await querySinglePassBreakoutRadar(pulseQuerySql, { wid: 1, folderIdNum: null, windowParam: '24h' });
  assert.deepEqual([radarOut.winningPins[0].destination_url, radarOut.winningPins[0].title, radarOut.winningPins[0].board_name], ['', 'Pulse & Glow®', 'Home & Kitchen']);

  // 3. pulse-single-pass-helpers.mjs & pulse-payload-builder.mjs
  const mergedPin = sanitizeWinningPinRow({ pin_id: '950000000003', title: 'Creamy &amp; Tangy&#174;', board_name: 'Soups &amp; Stews', description: 'Fast &amp; Fresh', destination_url: xssUrl, domain: 'blog.com', save_count: 300, is_hydrated: true });
  assert.deepEqual([mergedPin.destination_url, mergedPin.title, mergedPin.board_name, mergedPin.description], ['', 'Creamy & Tangy®', 'Soups & Stews', 'Fast & Fresh']);

  const { breakoutPinsTop250 } = buildBreakoutAndSurgeFeeds({
    allActivePins: [{ pin_id: '950000000004', is_hydrated_int: 1, effective_24h_gain: 5, title: 'Herb &amp; Lemon&#174;', board_name: 'Dinner &amp; Sides', domain: 'blog.com', destination_url: xssUrl, save_count: 200 }]
  });
  const summary = breakoutPinsTop250[0];
  assert.deepEqual([summary.destination_url, summary.title, summary.board_name], [undefined, 'Herb & Lemon®', 'Dinner & Sides']);

  const payload = assemblePulsePayload({
    folderId: 'all', windowParam: '24h', totalActivePinsCount: 1, totalActiveSerpSlots: 1, pinsGainingCount: 1,
    totalSavesVelocity: 10, totalRepinsDelta: 5, freshRocketCount: 0, domainlessViralTotalCount: 0, vaultSurgeTotalCount: 0,
    liveDomainCount: 1, breakoutPinsTop250: [summary], freshRocketPinsTop100: [], vaultSurgePinsFormatted: []
  });
  assert.deepEqual([payload.breakout_pins[0].destination_url, payload.breakout_pins[0].title], [undefined, 'Herb & Lemon®']);
  for (const retired of ['creator_breakouts', 'pinarchive_winners', 'guided_capsule_crossovers', 'annotation_crossovers', 'keyword_vacuums_and_bridges', 'hidden_gems_telemetry']) {
    assert.equal(payload[retired], undefined);
  }
}

export async function runPhase4A3Stage0ExpansionTests() {
  const expSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 401, keyword: 'stage0 matcha', category: 'Food', target_pin_count: 20, is_active: true }];
    if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'stage0 matcha latte' }];
    return [];
  });

  clearInterestVolumeCachesForTest();
  const seenAuthHeaders = [];
  const directExp = await withMockedGlobalFetch(
    async (url, init = {}) => {
      const u = String(url);
      const hdrs = init?.headers || {};
      const cookieEntry = Object.entries(hdrs).find(([k]) => k.toLowerCase() === 'cookie');
      const csrfEntry = Object.entries(hdrs).find(([k]) => k.toLowerCase() === 'x-csrftoken');
      seenAuthHeaders.push({ url: u, hasCookie: Boolean(cookieEntry), cookie: cookieEntry ? String(cookieEntry[1]) : '', csrf: csrfEntry ? String(csrfEntry[1]) : '' });
      if (u.includes('AdvancedTypeaheadResource')) return jsonRes({ resource_response: { data: { items: [{ query: 'stage0 matcha latte' }] } } });
      if (u.includes('InterestResource')) {
        return jsonRes({
          resource_response: {
            data: {
              id: '888', name: 'Stage0 Matcha', internal_search_count: 10000,
              seo_related_interests: [{ name: 'Stage0 Matcha Whisk', url_name: 'stage0-matcha-whisk', id: '889' }],
              ideas_klp_pivots: [{ pivot_display_text: 'Iced', pivot_full_name: 'Iced Stage0 Matcha', pivot_url: '/ideas/iced-stage0-matcha/890/' }]
            }
          }
        });
      }
      if (u.includes('trends.pinterest.com/term_images')) return jsonRes({ 'stage0 matcha': ['https://i.pinimg.com/236x/aa/bb/cc/stage0.jpg'] });
      if (u.includes('trends.pinterest.com')) {
        return jsonRes([
          { term: 'stage0 matcha', counts: [50, 75], hasPrediction: false },
          { term: 'stage0 matcha cake', counts: [60, 90], hasPrediction: true }
        ]);
      }
      return jsonRes({});
    },
    () => runStage1ExpansionSlice(expSql, { workspaceId: 2, folderId: 13, expansionKeywords: [{ id: 401, keyword: 'stage0 matcha' }], country: 'US', force: true })
  );
  assert.equal(directExp.enabled, true);
  assert.ok(directExp.typeahead_upserted >= 1 && directExp.interest_upserted >= 1 && directExp.trends_fetched >= 1 && directExp.trends_upserted >= 1);
  assert.equal(directExp.total_upserted, directExp.typeahead_upserted + directExp.interest_upserted + directExp.trends_upserted);
  assert.equal(seenAuthHeaders.some((h) => /_pinterest_sess|_auth/i.test(h.cookie)), false, 'Stage 0 expansion must never send Vault/user cookies');
  assert.equal(seenAuthHeaders.filter((h) => !h.url.includes('trends.pinterest.com/term_images')).some((h) => h.hasCookie), false);
  const termImgCall = seenAuthHeaders.find((h) => h.url.includes('trends.pinterest.com/term_images'));
  assert.ok(termImgCall);
  assert.match(termImgCall.csrf, /^[a-f0-9]{32}$/);
  assert.equal(termImgCall.cookie, `csrftoken=${termImgCall.csrf}`);
  assert.ok(expSql.calls.some((c) => /INSERT INTO keyword_expansions/i.test(c.sql)));
  assert.ok(expSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)));

  clearInterestVolumeCachesForTest();
  const dispatchWithExp = await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('AdvancedTypeaheadResource')) return jsonRes({ resource_response: { data: { items: [{ query: 'stage0 matcha ice' }] } } });
      if (u.includes('trends.pinterest.com')) return jsonRes([{ term: 'stage0 matcha', counts: [50, 75], hasPrediction: false }]);
      return jsonRes({ resource_response: { data: null } });
    },
    () => runKeywordFleetDispatch({ sql: expSql, env: { TARGET_KEYWORD: 'stage0 matcha', WORKSPACE_ID: '2' } })
  );
  assert.ok(dispatchWithExp.expansionSummary && dispatchWithExp.expansionSummary.enabled === true);
  assert.equal(dispatchWithExp.matrixTasks[0].workspace_id, '2');
}

export async function runPhase4A3ScopedModeCTests() {
  // 1. Mode C dispatch with folder_id + target_keyword filters SQL by LOWER(tk.keyword) = ANY(...)
  const scopedModeCSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/FROM keyword_folders kf/i.test(q)) {
      return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 20 }];
    }
    if (/effective_serp_top_n/i.test(q)) return [{ id: 701, keyword: 'matcha cake', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
    if (/FROM keyword_folder_items kfi/i.test(q)) return [{ id: 701 }];
    return [];
  });
  const modeCRes = await runKeywordFleetDispatch({ sql: scopedModeCSql, env: { FOLDER_ID: '13', TARGET_KEYWORD: 'matcha cake', WORKSPACE_ID: '2', RUN_KEYWORD_EXPANSION: 'false' } });
  assert.deepEqual([modeCRes.mode, modeCRes.taskCount, modeCRes.matrixTasks[0].target_keyword, modeCRes.matrixTasks[0].velocity_keyword_ids, 'all_keyword_ids' in modeCRes.matrixTasks[0], modeCRes.matrixTasks[0].workspace_id], ['folder_pin_partition', 1, 'matcha cake', '701', false, '2']);
  assert.ok(scopedModeCSql.calls.some((c) => /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));

  // 2. Mode C worker enforces workspace mismatch guard AND scopes barrier + Phase 1B SQL when rawTargetKeyword is set
  const wsMismatchSql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 13, name: 'WS1 Folder', workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true }] : []));
  const baseWorkerCfg = {
    folderIdInput: 13, workspaceIdInput: 2, rawTargetKeyword: 'matcha cake', keywordIdsInput: [], allKeywordIdsInput: [701],
    crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0
  };
  const prevExitCode = process.exitCode;
  await runFolderPinPartitionMode({ sql: wsMismatchSql, cfg: { ...baseWorkerCfg, workerIndex: 0, workerTotal: 1, enableSerpHarvest: false } });
  assert.equal(process.exitCode, 1);
  process.exitCode = prevExitCode;
  assert.equal(wsMismatchSql.calls.some((c) => /FROM keyword_serp_positions/i.test(c.sql)), false);

  const scopedWorkerSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS2 Matcha', workspace_id: 2, serp_crawl_enabled: true, velocity_tracking_enabled: true }];
    if (/COUNT\(\*\)::int as pending/i.test(q)) return [{ pending: 0 }];
    return [];
  });
  await runFolderPinPartitionMode({ sql: scopedWorkerSql, cfg: { ...baseWorkerCfg, workerIndex: 1, workerTotal: 2, enableSerpHarvest: false } });
  assert.equal(scopedWorkerSql.calls.some((c) => /COUNT\(\*\)::int as pending/i.test(c.sql)), false, 'Two-job architecture eliminates obsolete Phase 1A barrier polling');
  assert.ok(scopedWorkerSql.calls.some((c) => /FROM keyword_serp_positions ksp/i.test(c.sql) && /JOIN tracked_keywords tk/i.test(c.sql) && /LOWER\(tk\.keyword\)\s*=\s*ANY\(/i.test(c.sql)));
  assert.equal(scopedWorkerSql.calls.some((c) => /FROM campaign_tracked_pins/i.test(c.sql)), false, 'Scoped Mode C must skip full-folder campaign_tracked_pins pool');

  // 3. P2-2: TF (serp=true, vel=false) + enable_serp_harvest=false returns 409 on routes and 0 tasks on Stage 0 Mode C / A / B
  const tfRouteSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) return [{ id: 60, name: 'TF Campaign', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: false, newborn_crawl_enabled: false, metadata: {} }];
    if (/FROM tracked_keywords tk/i.test(q)) return [{ kw: 'tf kw', metadata: {}, serp_crawl_enabled: true, velocity_tracking_enabled: false }];
    return [];
  });
  let tfDispatches = 0;
  await withApp({ sql: tfRouteSql, env: PAT_ENV }, async (tfApp) => {
    await withMockedGlobalFetch(
      async () => { tfDispatches += 1; return new Response(null, { status: 204 }); },
      async () => {
        for (const [url, payload] of [
          ['/api/folders/60/dispatch-audit', { enable_serp_harvest: false }],
          ['/api/keywords/dispatch-workflow', { folder_id: 60, enable_serp_harvest: false }],
          ['/api/keywords/dispatch-workflow', { target_keyword: 'tf kw', enable_serp_harvest: 'false' }]
        ]) {
          assert.equal((await tfApp.inject({ method: 'POST', url, headers: wsHeaders(2), payload: JSON.stringify(payload) })).statusCode, 409);
        }
      }
    );
    assert.equal(tfDispatches, 0, 'TF + enable_serp_harvest=false must emit 0 GHA dispatches');
  });

  const modeCTf = await runKeywordFleetDispatch({ sql: tfRouteSql, env: { FOLDER_ID: '60', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' } });
  assert.deepEqual([modeCTf.taskCount, modeCTf.paused], [0, true]);

  const modeATfSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/effective_serp_top_n/i.test(q)) return [{ id: 801, keyword: 'tf sweep kw', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  assert.equal((await runKeywordFleetDispatch({ sql: modeATfSql, env: { WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false' } })).taskCount, 0);

  const modeBTfSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: false }];
    return [];
  });
  const modeBTf = await runKeywordFleetDispatch({ sql: modeBTfSql, env: { TARGET_KEYWORD: 'tf kw', WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', RUN_KEYWORD_EXPANSION: 'false' } });
  assert.deepEqual([modeBTf.taskCount, modeBTf.paused], [0, true]);
}

export async function runPhase4A3ModesABGatingTests() {
  // 1. P1-5: Mode B FF returns BEFORE Phase 1A
  const modeBFfSql = createMockSql((q) => {
    if (/FROM tracked_keywords\b[\s\S]*WHERE (?:tk\.)?id =/i.test(q)) return [{ id: 99, keyword: 'ff kw', category: 'Food', target_pin_count: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, has_active_serp: false, has_active_velocity: false }];
    return [];
  });
  await runSingleKeywordPartitionMode({
    sql: modeBFfSql,
    cfg: {
      workerIndex: 0, workerTotal: 1, targetKeyword: 'ff kw', keywordIdInput: 99, workspaceIdInput: 2,
      hasExplicitKeywordIdsEnv: false, hasExplicitAllKeywordIdsEnv: false, crawlScope: 'all_pins',
      cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
    }
  });
  assert.equal(modeBFfSql.calls.some((c) => /phase1a_completed_token|FROM keyword_serp_positions/i.test(c.sql)), false);

  // 2. P1-6c: V6 symmetric workspace_keywords scoping for WS1 and WS2
  const qSql = createMockSql(() => []);
  await fetchActiveSerpKeywords(qSql, { workspaceId: 1 });
  await fetchActiveVelocityKeywords(qSql, { workspaceId: 2 });
  assert.ok(qSql.calls.some((c) => /workspace_keywords wk/i.test(c.sql) && c.values.includes(1)));
  assert.ok(qSql.calls.some((c) => /workspace_keywords wk/i.test(c.sql) && c.values.includes(2)));

  // 3. P1-6b: Mode A multi-worker comma dispatch runs zero-barrier Phase 1B strictly scoped without blowing out to unscoped pools
  const commaModeASql = createMockSql(() => []);
  await runGlobalKeywordSweepMode({
    sql: commaModeASql,
    cfg: {
      workerIndex: 1, workerTotal: 2, hasExplicitKeywordIdsEnv: true, keywordIdsInput: [], serpKeywordIdsInput: [],
      hasExplicitAllKeywordIdsEnv: true, allKeywordIdsInput: [701, 702], velocityKeywordIdsInput: [701, 702],
      hasExplicitAllSerpKeywordIdsEnv: true, allSerpKeywordIdsInput: [701],
      rawTargetKeyword: 'kw a,kw b', targetKeyword: '', keywordIdInput: null, workspaceIdInput: 2,
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null, explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: false
    }
  });
  assert.equal(commaModeASql.calls.some((c) => /COUNT\(\*\)::int AS pending/i.test(c.sql)), false, 'Two-job architecture must execute 0 barrier polls');
  assert.ok(commaModeASql.calls.some((c) => /FROM keyword_serp_positions ksp/i.test(c.sql)));
  assert.equal(commaModeASql.calls.some((c) => /FROM campaign_tracked_pins|FROM workspace_watchlist|FROM workspace_newborn_pins/i.test(c.sql)), false);

  // 4. Intake 500-keyword cap, intake_batch_id workspace guard & workflow dispatch parity
  const scopeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return TWO_WS;
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total_cnt: 1, active_cnt: 1 }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 13, name: 'WS2 Active', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true, pin_graph_rules: {}, metadata: {} }];
    if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha latte', target_pin_count: 20 }];
    return [];
  });
  await assert.rejects(() => runModularKeywordIntake(scopeSql, { workspaceId: 2, keywords: Array.from({ length: 501 }, (_, i) => `matcha term ${i}`), run_expansion: false }), (err) => err?.status === 400 && err?.code === 'BAD_REQUEST');
  await assert.rejects(() => runKeywordFleetDispatch({ sql: scopeSql, env: { WORKSPACE_ID: '2', INTAKE_BATCH_ID: 'intake_ws_1_wrongws' } }), /intake_batch_id|workspace/i);

  const capturedInputs = [];
  await withApp({ sql: scopeSql, env: PAT_ENV }, async (scopeApp) => {
    const post2 = (url, payload) => scopeApp.inject({ method: 'POST', url, headers: wsHeaders(2), payload: JSON.stringify(payload) });
    assert.equal((await post2('/api/keywords/sync', { keyword_ids: Array.from({ length: 501 }, (_, i) => i + 1) })).statusCode, 400);
    assert.equal((await post2('/api/keywords/dispatch-workflow', { folder_id: 13, intake_batch_id: 'intake_ws_1_foreign' })).statusCode, 400);

    await withMockedGlobalFetch(
      async (_url, init) => { capturedInputs.push(JSON.parse(String(init?.body || '{}')).inputs); return new Response(null, { status: 204 }); },
      async () => {
        assert.equal((await post2('/api/keywords/sync', { keyword_id: 801 })).statusCode, 202);
        assert.equal((await post2('/api/keywords/dispatch-workflow', { folder_id: 13, intake_batch_id: 'intake_ws_2_valid01' })).statusCode, 200);
        assert.equal((await post2('/api/folders/13/dispatch-audit', {})).statusCode, 200);
      }
    );
    assert.equal(capturedInputs.length, 3);
    assert.equal(capturedInputs.every((inp) => inp.workspace_id === '2' && !('crawl_scope' in inp) && typeof inp.intake_batch_id === 'string'), true);
    assert.equal(capturedInputs[1].intake_batch_id, 'intake_ws_2_valid01');
  });
}
