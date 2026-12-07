/**
 * tests/helpers/t05-phase4a1-switches-egress-tests.mjs
 *
 * Suite 05: Phase 4A.1 P1-2/P1-3 legacy source_type coercion, 3-switch gates, and Zero-VPS-Egress tests.
 */

import assert from 'node:assert/strict';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { runGlobalKeywordSweepMode } from '../../scripts/lib/keyword-velocity-mode-a.mjs';
import {
  clearInterestVolumeCaches,
  fetchPinterestTrends
} from '../../src/modules/keywords/trends-service.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runPhase4A1SwitchesAndEgressTests() {
  // 1. Route tests: POST /api/folders/:id/tracked-pins (creator -> search), dispatch-audit 3-switch gate, dispatch-workflow fail-closed
  const dispatchedPayloads = [];
  const routeSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) {
      return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      if (q.includes('WHERE id =')) {
        return [{
          id: 42, name: 'Vel Only Campaign', workspace_id: 1,
          serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
          pin_graph_rules: {}, metadata: {}
        }];
      }
      return [{
        id: 42, name: 'Vel Only Campaign', workspace_id: 1,
        serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
        pin_graph_rules: {}, metadata: {}
      }];
    }
    if (/INSERT INTO campaign_tracked_pins/i.test(q)) {
      return [{ pin_id: '930000000001', source_type: 'search' }];
    }
    return [];
  });

  const app = makeTestApp({
    sql: routeSql,
    env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' }
  });
  try {
    // P1-2: legacy source_type: 'creator' coerced to 'search' at HTTP route boundary
    const tpRes = await app.inject({
      method: 'POST',
      url: '/api/folders/42/tracked-pins',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({ pin_ids: ['930000000001'], source_type: 'creator' })
    });
    assert.equal(tpRes.statusCode, 200, `Expected 200 for legacy creator coercion, got ${tpRes.statusCode}: ${tpRes.body}`);
    const ctpInsert = routeSql.calls.find((c) => /INSERT INTO campaign_tracked_pins/i.test(c.sql));
    assert.ok(ctpInsert && ctpInsert.values.includes('search'), 'Legacy creator source_type must coerce to canonical search');

    // P1-3: dispatch-audit allows serp_crawl_enabled=false when velocity_tracking_enabled=true and forces enable_serp_harvest='false'
    const auditRes = await withMockedGlobalFetch(
      async (url, init) => {
        dispatchedPayloads.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      },
      () => app.inject({
        method: 'POST',
        url: '/api/folders/42/dispatch-audit',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({})
      })
    );
    assert.equal(auditRes.statusCode, 200, `Velocity-only campaign must allow dispatch-audit, got ${auditRes.statusCode}: ${auditRes.body}`);
    assert.equal(dispatchedPayloads[0]?.body?.inputs?.enable_serp_harvest, 'false', 'SERP-disabled campaign must forward enable_serp_harvest="false"');
  } finally {
    await app.close();
  }

  // dispatch-audit returns 409 when BOTH serp_crawl_enabled=false AND velocity_tracking_enabled=false
  const bothDisabledSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{
        id: 43, name: 'Disabled Campaign', workspace_id: 1,
        serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false,
        pin_graph_rules: {}, metadata: {}
      }];
    }
    return [];
  });
  const appDisabled = makeTestApp({ sql: bothDisabledSql, env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    const blockedAudit = await appDisabled.inject({
      method: 'POST',
      url: '/api/folders/43/dispatch-audit',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({})
    });
    assert.equal(blockedAudit.statusCode, 409);

    // dispatch-workflow fails closed (500) on SQL error instead of silently swallowing with .catch(() => [])
    const failingSql = createMockSql((q) => {
      if (/FROM tracked_keywords/i.test(q)) throw new Error('simulated DB disconnect');
      return [];
    });
    const appFailClosed = makeTestApp({ sql: failingSql, env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const failRes = await appFailClosed.inject({
        method: 'POST',
        url: '/api/keywords/dispatch-workflow',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ target_keyword: 'fail closed test' })
      });
      assert.equal(failRes.statusCode, 500, 'dispatch-workflow must fail closed on DB error instead of dispatching unfiltered');
    } finally {
      await appFailClosed.close();
    }
  } finally {
    await appDisabled.close();
  }

  // 2. keyword-fleet-dispatch emits distinct serp_keyword_ids vs velocity_keyword_ids in keyword_sweep
  const fleetSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
    if (/effective_serp_top_n/i.test(q) && /FROM tracked_keywords/i.test(q)) {
      return [{ id: 101, keyword: 'serp active kw', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
    }
    if (/FROM tracked_keywords tk/i.test(q) && !/effective_serp_top_n/i.test(q)) {
      return [
        { id: 101, keyword: 'serp active kw', category: 'Food', target_pin_count: 20 },
        { id: 202, keyword: 'velocity only kw', category: 'Food', target_pin_count: 20 }
      ];
    }
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const fleetRes = await runKeywordFleetDispatch({ sql: fleetSql, env: { WORKSPACE_ID: '1' } });
  assert.equal(fleetRes.mode, 'keyword_sweep');
  assert.ok(fleetRes.matrixTasks.length > 0);
  assert.ok(fleetSql.calls.some((c) => /serp_crawl_enabled/i.test(c.sql)), 'Dispatcher must invoke activeSerpCampaignFilterSql');
  assert.ok(fleetSql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Dispatcher must invoke activeVelocityCampaignFilterSql');
  const allSerpAssigned = fleetRes.matrixTasks.flatMap((t) => String(t.serp_keyword_ids || '').split(',').filter(Boolean));
  assert.deepEqual(allSerpAssigned, ['101'], 'Only SERP-active keywords may appear in serp_keyword_ids');
  assert.equal(fleetRes.matrixTasks[0].velocity_keyword_ids, '101,202', 'Velocity-active keywords (including SERP-disabled) must appear in velocity_keyword_ids');
  assert.equal(fleetRes.matrixTasks[0].all_keyword_ids, '101,202');

  // 3. keyword-velocity-mode-a queries activeSerpCampaignFilterSql for SERP and activeVelocityCampaignFilterSql for velocity independently
  const modeASql = createMockSql(() => []);
  await runGlobalKeywordSweepMode({
    sql: modeASql,
    cfg: {
      workerIndex: 0,
      workerTotal: 1,
      hasExplicitKeywordIdsEnv: false,
      hasExplicitAllKeywordIdsEnv: false,
      targetKeyword: '',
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
      enableSerpHarvest: true
    }
  });
  assert.ok(modeASql.calls.some((c) => /serp_crawl_enabled/i.test(c.sql)), 'Phase 1A must gate on activeSerpCampaignFilterSql');
  assert.ok(modeASql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)), 'Phase 1B must gate on activeVelocityCampaignFilterSql');

  // 4. Zero-VPS-Egress + P2-4: runModularKeywordIntake dispatches GHA fleet when GITHUB_TOKEN is set (zero direct Pinterest SERP calls) and counts trends_upserted + seo_related_objects
  const intakeSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 33, name: 'Fleet Campaign', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: 1, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    }
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha bowl', category: 'Food', target_pin_count: 20 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 801 }];
    if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'matcha bowl recipe' }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 905 }];
    return [];
  });
  const fetchUrls = [];
  clearInterestVolumeCaches();
  const intakeFleetOut = await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      fetchUrls.push(u);
      if (u.includes('api.github.com/repos/owner/repo/actions/workflows/')) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => runModularKeywordIntake(intakeSql, {
      workspaceId: 1,
      folderId: 33,
      keywords: ['matcha bowl'],
      run_expansion: { typeahead: false, interest: true, trends: true },
      run_serp: true,
      run_newborn: true,
      env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' }
    })
  );
  assert.equal(intakeFleetOut.execution_mode, 'fleet');
  assert.equal(intakeFleetOut.expansions_summary.dispatched, true, 'Fleet intake must dispatch expansion via GHA');
  assert.equal(intakeFleetOut.serp_results[0]?.dispatched, true, 'SERP intake must dispatch GHA workflow instead of scraping from VPS');
  assert.equal(intakeFleetOut.newborn_run?.ok, true, 'Newborn intake must dispatch GHA workflow instead of scraping from VPS');
  assert.equal(intakeFleetOut.newborn_run?.execution_mode, 'fleet');
  assert.equal(intakeFleetOut.newborn_run?.workflow, 'newborn-hunter.yml');
  assert.equal(fetchUrls.length > 0 && fetchUrls.every((u) => u.includes('api.github.com')), true, `Zero VPS-to-Pinterest HTTP calls allowed in fleet mode, got: ${fetchUrls.join(', ')}`);

  // Explicit execution_mode: 'direct' executes in-process expansion & counts interest + trends upserts
  clearInterestVolumeCaches();
  const intakeDirectOut = await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('InterestResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: {
              id: '555',
              name: 'Matcha Bowl',
              internal_search_count: 20000,
              seo_related_interests: [{ name: 'Matcha Bowl Ceramic', url_name: 'matcha-bowl-ceramic', id: '556' }],
              ideas_klp_pivots: []
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('trends.pinterest.com')) {
        return new Response(JSON.stringify([
          { term: 'matcha bowl', counts: [65, 80], hasPrediction: false },
          { term: 'iced matcha bowl', counts: [70, 92], hasPrediction: true }
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ resource_response: { data: { items: [] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => runModularKeywordIntake(intakeSql, {
      workspaceId: 1,
      folderId: 33,
      keywords: ['matcha bowl'],
      execution_mode: 'direct',
      run_expansion: { typeahead: false, interest: true, trends: true },
      run_serp: false,
      run_newborn: false
    })
  );
  assert.equal(intakeDirectOut.execution_mode, 'direct');
  assert.ok(intakeDirectOut.expansions_summary.interest_upserted >= 1, 'Interest seo_related_objects must be persisted in direct mode');
  assert.ok(intakeDirectOut.expansions_summary.trends_upserted >= 1, 'Trends related expansions must be counted in direct mode');
  assert.equal(
    intakeDirectOut.expansions_summary.total_upserted,
    intakeDirectOut.expansions_summary.typeahead_upserted +
      intakeDirectOut.expansions_summary.interest_upserted +
      intakeDirectOut.expansions_summary.trends_upserted
  );

  // Direct fetchPinterestTrends return contract includes numeric expansions_upserted
  const trDirect = await withMockedGlobalFetch(
    async (url) => {
      if (String(url).includes('trends.pinterest.com')) {
        return new Response(JSON.stringify([
          { term: 'sourdough loaf', counts: [60, 70], hasPrediction: false },
          { term: 'sourdough boule', counts: [75, 85], hasPrediction: true }
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ resource_response: { data: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => fetchPinterestTrends('sourdough loaf', 'US', true, { sql: intakeSql, workspaceId: 1 })
  );
  assert.equal(trDirect.success, true);
  assert.ok(Number.isInteger(trDirect.expansions_upserted) && trDirect.expansions_upserted >= 1);
}
