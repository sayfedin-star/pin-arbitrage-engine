/**
 * tests/helpers/t12-cb-ownership-ast-tests.mjs
 *
 * Extracted behavioral tests for Suite 12 Part 2 (Phase 4A.8 Suites 3 & 4):
 * Option A circuit-breaker scoping, workflow 503 & ref forwarding, Newborn rule_profile,
 * cross-WS ownership & strict scalar IDs, static AST gate hardening,
 * board matcher hardening, and BaseSearchResource scope=boards ZERO_COOKIE routing.
 */

import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import {
  createMockSql,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import { resolveEffectiveZoneForUrl } from '../../src/core/pinterest/client-transport.mjs';
import { tripPinterestCircuitBreaker } from '../../src/http/security-and-response.mjs';
import { resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import { dispatchGitHubWorkflow } from '../../src/http/github-workflow.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import {
  inspectRuntimeRawJsonbHygiene,
  inspectTestFileAstHygiene,
  parseModuleInfo
} from '../../scripts/lib/dag-ast-hygiene.mjs';
import { matchesTargetBoard } from '../../src/domain/board-matcher.mjs';
import { WS_HEADERS, WORKSPACES_FIXTURE } from './t12-lifecycle-wire-tests.mjs';

export async function runPhase4A8CircuitBreakerAndWorkflowTests() {
  const sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH caller_links AS|WITH pin_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '900000000777', title: 'Pin', metadata: {} }];
    if (/FROM competitor_boards/i.test(q)) return [{ id: 1, board_id: 'b1', name: 'Dinner', url: '/chef/dinner/', metadata: {} }];
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 10, username: 'chef_baker', is_active: true, owned: true, other_workspace_count: 0, has_full_sweep: true }];
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/WITH kw_workspaces AS|BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 50, keyword: 'pasta' }];
    if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total_cnt: 1, active_cnt: 1 }];
    if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', metadata: {} }];
    return [];
  });

  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
  try {
    await tripPinterestCircuitBreaker({}, 'test_p2_1_open', 60, 'www');
    await tripPinterestCircuitBreaker({}, 'test_p2_1_open', 60, 'trends');

    // Fleet-default routes with invalid payloads return 400 (NOT 429) even when CB is OPEN
    assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/build', headers: WS_HEADERS(1), payload: '{}' })).statusCode, 400);

    // Pure-DB GET routes with ?refresh=true are NEVER blocked by CB
    const pinGet = await app.inject({ method: 'GET', url: '/api/pins/900000000777?refresh=true', headers: WS_HEADERS(1) });
    assert.notEqual(pinGet.statusCode, 429);
    const bdGet = await app.inject({ method: 'GET', url: '/api/creators/board-detail?username=chef_baker&board_name=Dinner&refresh=true', headers: WS_HEADERS(1) });
    assert.notEqual(bdGet.statusCode, 429);

    // Direct-mode routes return 429 with X-Circuit-Breaker: OPEN AFTER validation
    for (const req of [
      { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ username: 'chef_baker', crawl_mode: 'metrics_only', execution_mode: 'direct' }) },
      { method: 'POST', url: '/api/keywords/sync', payload: JSON.stringify({ keyword_id: 50, execution_mode: 'direct' }) },
      { method: 'POST', url: '/api/pins/900000000777/sync', payload: '{}' },
      { method: 'POST', url: '/api/keywords/trends/refresh', payload: JSON.stringify({ term: 'pasta' }) },
      { method: 'POST', url: '/api/newborn/discover', payload: JSON.stringify({ seed_keyword: 'pasta', execution_mode: 'direct' }) }
    ]) {
      const res = await app.inject({ ...req, headers: WS_HEADERS(1) });
      assert.equal(res.statusCode, 429, `${req.url} in direct mode must return 429 when CB is OPEN`);
      assert.equal(res.headers['x-circuit-breaker'], 'OPEN');
    }

    // P2-2: Missing GitHub token returns 503 GITHUB_TOKEN_MISSING across fleet dispatch routes
    const kwDisp = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: WS_HEADERS(1), payload: JSON.stringify({ folder_id: 10 }) });
    assert.equal(kwDisp.statusCode, 503);
    assert.equal(kwDisp.json().error, 'GITHUB_TOKEN_MISSING');

    const crDisp = await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(1), payload: JSON.stringify({ username: 'chef_baker', crawl_mode: 'metrics_only', execution_mode: 'fleet' }) });
    assert.equal(crDisp.statusCode, 503);
    assert.equal(crDisp.json().error, 'GITHUB_TOKEN_MISSING');

    const nbDisp = await app.inject({ method: 'POST', url: '/api/newborn/fleet-dispatch', headers: WS_HEADERS(1), payload: JSON.stringify({ seed_keyword: 'pasta' }) });
    assert.equal(nbDisp.statusCode, 404);

    // P2-2: dispatchGitHubWorkflow forwards clean ref in JSON body
    let sentBody = null;
    await withMockedGlobalFetch(async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(null, { status: 204 });
    }, async () => {
      const okRes = await dispatchGitHubWorkflow({ GITHUB_TOKEN: 'ghp_test_token_1234567890' }, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        ref: 'feat/v5-clean-slate',
        inputs: { workspace_id: '1' }
      });
      assert.equal(okRes.ok, true);
      assert.equal(sentBody?.ref, 'feat/v5-clean-slate');
    });
  } finally {
    resetPinterestCircuitBreakerForTest();
    await app.close();
  }
}

export async function runPhase4A8RuleProfileAndOwnershipTests() {
  let insertedKeywords = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/INSERT INTO tracked_keywords/i.test(q)) { insertedKeywords++; return [{ id: 999 }]; }
    if (/FROM tracked_keywords/i.test(q)) return [];
    if (/WITH visible_links/i.test(q)) return [];
    if (/WITH caller_links AS|WITH pin_workspaces AS/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'actual_chef', owned: false, other_workspace_count: 1, has_full_sweep: false }];
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'actual_chef' }];
    if (/FROM keyword_expansions/i.test(q)) return [];
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1]);
      return (fid === 20 && wid === 2) ? [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }] : [];
    }
    if (/FROM newborn_runs/i.test(q)) {
      return [{ id: 42, status: 'completed', workspace_id: 2 }];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql });
  try {
    // P2-3: Named rule profiles retired (404) in V6; malformed folder_id / settings rejected upfront (400) on discover & settings
    assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/rules', headers: WS_HEADERS(2) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_queries: ['pasta'], folder_id: 'bad' }) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_queries: ['pasta'], folder_id: 999 }) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ settings: [1] }) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PATCH', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ settings: [1] }) })).statusCode, 404);

    // P2-4: Foreign pin sync (404), foreign creator ID on POST /api/creators (404), missing campaign on expansions/route (400), foreign expansion route (404)
    assert.equal((await app.inject({ method: 'POST', url: '/api/pins/900000000111/sync', headers: WS_HEADERS(2), payload: '{}' })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ creator_id: 77, username: 'actual_chef' }) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: WS_HEADERS(2), payload: JSON.stringify({ expansion_ids: [55] }) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: WS_HEADERS(2), payload: JSON.stringify({ expansion_ids: [55], folder_id: 20 }) })).statusCode, 404);

    // P2-6: Targeted DELETE /api/newborn/runs supports run_id / run_ids / folder_id and rejects bad IDs (400) / foreign folder (404)
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs?run_id=bad', headers: WS_HEADERS(2) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs?folder_id=10', headers: WS_HEADERS(2) })).statusCode, 404);
    const delRun = await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: WS_HEADERS(2), payload: JSON.stringify({ run_ids: [42] }) });
    assert.equal(delRun.statusCode, 200);

    // P2-7: GET /api/keywords/serp-compare with unknown keyword returns 404 and NEVER inserts into tracked_keywords
    const serpRes = await app.inject({ method: 'GET', url: '/api/keywords/serp-compare?keyword=nonexistent_kw_xyz', headers: WS_HEADERS(2) });
    assert.equal(serpRes.statusCode, 404);
    assert.equal(insertedKeywords, 0, 'Read-only GET /api/keywords/serp-compare must NEVER auto-create tracked_keywords');

    // P3-1: Strict non-empty scalar IDs rejected with 400
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/bad', headers: WS_HEADERS(2) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: WS_HEADERS(2), payload: JSON.stringify({ expansion_ids: [1], folder_id: ['20'] }) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: '/api/pulse/24h?folder_id=abc', headers: WS_HEADERS(2) })).statusCode, 400);
  } finally {
    await app.close();
  }
}

export async function runPhase4A8AstGateTests() {
  const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

  // 1. Raw ::json / ::jsonb / CAST() variants caught, static '{}'::jsonb allowed
  const badSqlCode = [
    'const q1 = sql`SELECT (${x})::jsonb`;',
    'const q2 = sql`SELECT ${x}::json`;',
    'const q3 = sql`SELECT CAST(${x} AS jsonb)`;',
    'const q4 = sql`SELECT CAST((${x}) AS json)`;',
    "const q5 = sql`SELECT ((meta #>> '{}'))::json`;",
    "const ok = sql`SELECT '{}'::jsonb, ${jsonbParam(sql, x)}`;"
  ].join('\n');
  const viols = inspectRuntimeRawJsonbHygiene(parse(badSqlCode), badSqlCode, 'src/sample.mjs');
  assert.equal(viols.length, 5, `Expected exactly 5 violations, got: ${viols.join('; ')}`);

  // 2. Test AST hygiene catches createRequire & process.getBuiltinModule fs bypasses
  const bypass1 = "import { createRequire } from 'node:module'; const r = createRequire(import.meta.url); r('node:fs');";
  const bypass2 = "import { createRequire as mkReq } from 'module'; mkReq(import.meta.url)('fs/promises');";
  const bypass3 = "const m = process.getBuiltinModule('node:fs');";
  const safeTest = "import { mkdtemp, writeFile, rm } from 'node:fs/promises'; export const ok = [mkdtemp, writeFile, rm];";
  assert.equal(inspectTestFileAstHygiene(parse(bypass1), bypass1).hasFsReadViolation, true);
  assert.equal(inspectTestFileAstHygiene(parse(bypass2), bypass2).hasFsReadViolation, true);
  assert.equal(inspectTestFileAstHygiene(parse(bypass3), bypass3).hasFsReadViolation, true);
  assert.equal(inspectTestFileAstHygiene(parse(safeTest), safeTest).hasFsReadViolation, false);

  // 3. Temp synthetic repo: nested destructuring exports + export * barrel dead-export propagation + workers/ raw ::jsonb
  await withTempSyntheticRepo('pae-4a8-dag-', {
    'src/leaf.mjs': 'export const { a: [nestedB, ...nestedC], d = 1, ...restObj } = { a: [1, 2], d: 3, e: 4 }; export const deadOne = 99;\n',
    'src/barrel.mjs': "export * from './leaf.mjs';\n",
    'src/entry.mjs': "import { nestedB, nestedC, d, restObj } from './barrel.mjs'; console.log(nestedB, nestedC, d, restObj);\n",
    'workers/bad-worker.mjs': 'export function run(sql, x) { return sql`SELECT ${x}::json`; }\n'
  }, (rootDir) => {
    const info = parseModuleInfo(`${rootDir}/src/leaf.mjs`);
    assert.ok(info.declaredExports.has('nestedB'));
    assert.ok(info.declaredExports.has('nestedC'));
    assert.ok(info.declaredExports.has('d'));
    assert.ok(info.declaredExports.has('restObj'));
    assert.ok(info.declaredExports.has('deadOne'));

    const report = verifyAcyclicModuleDag(rootDir);
    assert.equal(report.ok, false);
    const leafDead = report.deadExports.find((e) => e.file === 'src/leaf.mjs');
    assert.ok(leafDead && leafDead.exports.includes('deadOne'), 'export * barrel must NOT hide deadOne in src/leaf.mjs');
    assert.equal(leafDead.exports.includes('nestedB'), false, 'Imported destructured export nestedB must be marked used via barrel');
    assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('workers/bad-worker.mjs:')), 'workers/ must be scanned for raw ::json/::jsonb casts');
  });
}

export function runPhase4A8BoardMatcherAndTransportTests() {
  const board = { board_id: '777', name: 'Dinner: Quick Meals', url: '/chef/dinner-recipes/', username: 'chef' };

  // Valid matches (multi-segment section URL + colon board name + explicit owner)
  assert.equal(matchesTargetBoard(board, ['https://www.pinterest.com/chef/dinner-recipes/weeknight/']), true);
  assert.equal(matchesTargetBoard(board, ['Dinner: Quick Meals']), true);
  assert.equal(matchesTargetBoard({ board_id: '778', name: 'Pasta', url: '', username: 'other_chef' }, ['/chef/pasta/']), false);

  // Adversarial non-board & non-Pinterest tokens MUST all be rejected
  const badTokens = [
    'ftp://pinterest.com/chef/dinner-recipes/',
    'javascript:alert(1)',
    'file:///chef/dinner-recipes/',
    '127.0.0.1/chef/dinner-recipes/',
    'localhost:3000/chef/dinner-recipes/',
    'localhost/chef/dinner-recipes/',
    'evil:8080/chef/dinner-recipes/',
    'bad_sub.evil.com/chef/dinner-recipes/',
    'https://www.pinterest.com/chef%2fother/dinner-recipes/',
    'https://www.pinterest.com/chef%5cother/dinner-recipes/',
    'https://www.pinterest.com/pin/777/',
    'https://www.pinterest.com/search/pins/?q=dinner',
    'https://www.pinterest.com/ideas/dinner-recipes/777/',
    '/_/_/dinner-recipes/',
    '/chef/_saved/'
  ];
  for (const tok of badTokens) {
    assert.equal(matchesTargetBoard(board, [tok]), false, `Adversarial token must be rejected: ${tok}`);
  }

  // P3-4: BaseSearchResource scope=boards routes strictly to ZERO_COOKIE
  assert.equal(
    resolveEffectiveZoneForUrl('https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%22options%22%3A%7B%22scope%22%3A%22boards%22%7D%7D', 'AUTH_COOKIE'),
    'ZERO_COOKIE'
  );
  assert.equal(
    resolveEffectiveZoneForUrl('https://www.pinterest.com/resource/BaseSearchResource/get/?scope=boards&q=pasta', 'AUTH_COOKIE'),
    'ZERO_COOKIE'
  );
  assert.equal(
    resolveEffectiveZoneForUrl('https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%22options%22%3A%7B%22scope%22%3A%22pins%22%7D%7D', 'AUTH_COOKIE'),
    'AUTH_COOKIE'
  );
}
