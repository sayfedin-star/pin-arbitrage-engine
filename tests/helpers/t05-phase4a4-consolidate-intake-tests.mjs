/**
 * tests/helpers/t05-phase4a4-consolidate-intake-tests.mjs
 *
 * Suite 05: Phase 4A.4 P2-1b Stage 2 scoped consolidation and P3-1 Fleet intake metadata/pause fidelity tests.
 */

import assert from 'node:assert/strict';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import { runKeywordFleetConsolidate } from '../../scripts/keyword-fleet.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { resolveStage0ExpansionConfig } from '../../scripts/lib/keyword-fleet-dispatch-queries.mjs';
import { clearInterestVolumeCaches } from '../../src/modules/keywords/trends-service.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runPhase4A4Stage2ConsolidationTests() {
  // 1. Global broadcast scoped to WS2 with comma TARGET_KEYWORD & keyword_ignored_pins exclusion
  const globalSql = createMockSql((q) => {
    if (/SELECT tk\.id AS keyword_id, ump\.daily_save_velocity/i.test(q)) return [{ keyword_id: 21, daily_save_velocity: 14 }];
    if (/COUNT\(DISTINCT ksp\.pin_id\)::int as total_inspected_pins/i.test(q)) {
      return [{ id: 21, keyword: 'ws2 matcha', category: 'Food', target_pin_count: 20, avg_daily_velocity: 14, total_inspected_pins: 10 }];
    }
    return [];
  });
  const gOut = await runKeywordFleetConsolidate({
    sql: globalSql,
    env: { MODE: 'keyword_sweep', WORKSPACE_ID: '2', TARGET_KEYWORD: 'ws2 matcha, ws2 tea' }
  });
  assert.equal(gOut.skipped, false);
  const velQ = globalSql.calls.find((c) => /SELECT tk\.id AS keyword_id, ump\.daily_save_velocity/i.test(c.sql));
  const sumQ = globalSql.calls.find((c) => /COUNT\(DISTINCT ksp\.pin_id\)::int AS total_inspected_pins/i.test(c.sql));
  assert.ok(sumQ && /ksp\.workspace_id =/i.test(sumQ.sql) && /keyword_ignored_pins/i.test(sumQ.sql) && /LOWER\(tk\.keyword\) = ANY/i.test(sumQ.sql));
  assert.ok(sumQ.values.includes(2));
  if (velQ) {
    assert.ok(/ksp\.workspace_id =/i.test(velQ.sql) && /keyword_ignored_pins/i.test(velQ.sql) && velQ.values.includes(2));
  }

  // 2. Single-keyword pin_partition scoped to WS2 & excludes keyword_ignored_pins across all 4 pin queries
  const singleSql = createMockSql((q) => {
    if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 22, keyword: 'ws2 single', category: 'Food', target_pin_count: 20 }];
    if (/total_active_saves/i.test(q)) return [{ active_count: 1, total_active_saves: 400, total_active_repins: 50 }];
    if (/SELECT ump\.daily_save_velocity/i.test(q)) return [{ daily_save_velocity: 10 }];
    if (/displaced_vault/i.test(q)) return [{ displaced_vault: 0 }];
    if (/ORDER BY ksp\.rank_position/i.test(q)) return [{ pin_id: '810000000009', title: 'WS2 Pin', save_count: 400, daily_save_velocity: 10, visual_annotations: [] }];
    return [];
  });
  const sOut = await runKeywordFleetConsolidate({
    sql: singleSql,
    env: { MODE: 'pin_partition', TARGET_KEYWORD: 'ws2 single', WORKSPACE_ID: '2' }
  });
  assert.equal(sOut.skipped, false);
  const singleKwLookup = singleSql.calls.find((c) => /FROM tracked_keywords tk/i.test(c.sql));
  assert.ok(singleKwLookup && /workspace_keywords|keyword_folder_items/i.test(singleKwLookup.sql) && singleKwLookup.values.includes(2));
  assert.equal(singleSql.calls.filter((c) => /keyword_ignored_pins/i.test(c.sql) && c.values.includes(2)).length, 4);

  // 3. Folder cluster skips when folder belongs to WS1 while WORKSPACE_ID='2'
  const foreignFolderSql = createMockSql((q) => {
    if (/FROM keyword_folders WHERE id =/i.test(q)) return [{ id: 14, name: 'WS1 Folder', description: '', workspace_id: 1 }];
    return [];
  });
  const fOut = await runKeywordFleetConsolidate({
    sql: foreignFolderSql,
    env: { MODE: 'folder_pin_partition', FOLDER_ID: '14', WORKSPACE_ID: '2' }
  });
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
    if (/UPDATE tracked_keywords/i.test(q) && /jsonb_typeof\(metadata\)/i.test(q)) {
      const rawVal = vals[0]?.__jsonb ? vals[0].value : vals[0];
      stampedMetadata = typeof rawVal === 'string' ? JSON.parse(rawVal) : rawVal;
    }
    return [];
  });
  const intakeOut = await withMockedGlobalFetch(
    async () => new Response(null, { status: 204 }),
    () => runModularKeywordIntake(intakeSql, {
      workspaceId: 2,
      keywords: ['uk tea set'],
      country: 'GB',
      run_expansion: false,
      run_serp: true,
      env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
    })
  );
  assert.equal(intakeOut.folder_id, null, 'V6 WS2 intake without folder_id keeps standalone workspace_keywords without auto-attaching random folder');
  assert.deepEqual(stampedMetadata, { intake_ws_2: { country: 'GB', run_expansion: false } });

  // 2. Stage 0 reads intake_ws_2 -> skips expansion when run_expansion=false; runs with country='GB' when run_expansion=true
  assert.deepEqual(resolveStage0ExpansionConfig({}, [{ metadata: { intake_ws_2: { country: 'GB', run_expansion: false } } }], 2), { shouldRun: false, country: 'GB' });
  assert.deepEqual(resolveStage0ExpansionConfig({}, [{ metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } }], 2), { shouldRun: true, country: 'GB' });

  const stage0SkipSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
      return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'GB', run_expansion: false } } }];
    }
    return [];
  });
  const stage0SkipOut = await runKeywordFleetDispatch({ sql: stage0SkipSql, env: { TARGET_KEYWORD: 'uk tea set', WORKSPACE_ID: '2' } });
  assert.equal(stage0SkipOut.expansionSummary, null, 'Stage 0 must skip expansion when intake_ws_2.run_expansion === false');

  const seenStage0HttpUrls = [];
  const seenTrendsUrls = [];
  const stage0GbSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) {
      return [{ id: 851, keyword: 'uk tea set', category: 'General', target_pin_count: 20, is_active: true, metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } }];
    }
    return [];
  });
  clearInterestVolumeCaches();
  const stage0GbOut = await withMockedGlobalFetch(
    async (url) => {
      seenStage0HttpUrls.push(String(url));
      return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => runKeywordFleetDispatch({ sql: stage0GbSql, env: { TARGET_KEYWORD: 'uk tea set', WORKSPACE_ID: '2' } })
  );
  assert.equal(seenStage0HttpUrls.length, 0, `Stage 0 must perform 0 Pinterest HTTP calls, got: ${seenStage0HttpUrls.join(', ')}`);
  assert.equal(stage0GbOut.expansionSummary?.enabled, true);
  assert.equal(stage0GbOut.expansionSummary?.deferred_to_stage1, true);
  assert.equal(stage0GbOut.matrixTasks[0]?.run_expansion, true);
  assert.equal(stage0GbOut.matrixTasks[0]?.expansion_country, 'GB');
  assert.equal(stage0GbOut.matrixTasks[0]?.expansion_keyword_ids, '851');

  const { runStage1ExpansionSlice } = await import('../../scripts/lib/keyword-fleet-expansion.mjs');
  await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('trends.pinterest.com')) {
        seenTrendsUrls.push(u);
        return new Response(JSON.stringify([{ term: 'uk tea set', counts: [40, 80], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => runStage1ExpansionSlice(stage0GbSql, {
      expansionKeywords: [{ id: 851, keyword: 'uk tea set', metadata: { intake_ws_2: { country: 'GB', run_expansion: true } } }],
      workspaceId: 2,
      country: stage0GbOut.matrixTasks[0].expansion_country
    })
  );
  assert.ok(seenTrendsUrls.some((u) => /country=GB/i.test(u)), `Stage 1 Trends must forward GB country from intake_ws_2, got: ${seenTrendsUrls.join(', ')}`);

  // 3. Metadata-paused folder skips fleet dispatch cleanly across expansion, SERP & Newborn (0 GHA calls)
  let pausedDispatches = 0;
  const pausedIntakeSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 203, name: 'WS2 Paused', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: { pause_crawlers: true } }];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 852, keyword: 'paused matcha', category: 'General', target_pin_count: 20 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 852 }];
    return [];
  });
  const pausedOut = await withMockedGlobalFetch(
    async () => {
      pausedDispatches += 1;
      return new Response(null, { status: 204 });
    },
    () => runModularKeywordIntake(pausedIntakeSql, {
      workspaceId: 2,
      folderId: 203,
      keywords: ['paused matcha'],
      run_expansion: true,
      run_serp: true,
      run_newborn: true,
      env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
    })
  );
  assert.equal(pausedDispatches, 0, 'Metadata-paused folder must emit 0 GHA dispatches');
  assert.equal(pausedOut.expansions_summary.dispatched, false);
  assert.equal(pausedOut.expansions_summary.skipped, true);
  assert.equal(pausedOut.expansions_summary.reason, 'FOLDER_CRAWLING_PAUSED');
  assert.equal(pausedOut.serp_results[0]?.skipped, true);
  assert.equal(pausedOut.serp_results[0]?.reason, 'FOLDER_CRAWLING_PAUSED');
  assert.equal(pausedOut.newborn_run?.skipped, true);
  assert.equal(pausedOut.newborn_run?.reason, 'FOLDER_CRAWLING_PAUSED');
}
