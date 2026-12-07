/**
 * tests/helpers/t13-ws-ast-parity-tests.mjs
 *
 * Extracted behavioral tests for Suite 13 Part 3 (Phase 4A.9 Suites 3 & 4):
 * Multi-workspace symmetries, targeted run deletion, strict validation,
 * WS1 503 fail-closed, AST gate hardening, board matcher, transport priority & SQL parity.
 */

import assert from 'node:assert/strict';
import * as acorn from 'acorn';

import {
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './mock-harness.mjs';
import { isBaseSearchBoardsUrl, resolveEffectiveZoneForUrl } from '../../src/core/pinterest/client-transport.mjs';
import { COOKIE_ZONES, resolveUrlCookieZone } from '../../src/modules/newborn/cookie-router.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../../src/modules/creators/tracked-pins-repo.mjs';
import { pollNewbornWatchlist } from '../../src/modules/newborn/orchestrator.mjs';
import { activeRunAbortControllers, newbornBackgroundQueue } from '../../src/modules/newborn/run-queue-state.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import { inspectRuntimeRawJsonbHygiene, inspectTestFileAstHygiene } from '../../scripts/lib/dag-ast-hygiene.mjs';
import { matchesTargetBoard } from '../../scripts/lib/creator-board-matcher.mjs';
import { WS_HEADERS, WORKSPACES_FIXTURE } from './t13-cb-and-wire-tests.mjs';

export async function runPhase4A9Ws1UnownedSymmetryTests() {
  const enrollSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-01-01T00:00:00.000Z' }];
    if (/WITH visible_pins/i.test(q)) return [{ pin_id: '900000000801' }];
    if (/SELECT DISTINCT ump\.pin_id/i.test(q)) return [{ pin_id: '900000000801' }];
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{ id: 101, username: 'legacy_ws1', owned: true, other_workspace_count: 0, has_full_sweep: true }];
    }
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM (?:public\.)?competitor_profiles\b/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 101, username: 'legacy_ws1', source_folder_id: null }];
    if (/SELECT cp\.id, LOWER\(cp\.username/i.test(q)) return [{ id: 101, username_lower: 'legacy_ws1' }];
    if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) return [{ competitor_id: 101, pin_id: '900000000801' }];
    return [];
  });

  const batchRes = await autoEnrollCreatorTrackedPinsBatch(enrollSql, {
    workspaceId: 1,
    items: [{ pin_id: '900000000801', creator_username: 'legacy_ws1' }]
  });
  assert.equal(batchRes.enrolled_count, 1);
  const selectCall = enrollSql.calls.find((c) => /SELECT cp\.id, LOWER\(cp\.username/i.test(c.sql));
  const insertCall = enrollSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql));
  assert.ok(selectCall && /folder_competitor_items/i.test(selectCall.sql) && /workspace_watchlist/i.test(selectCall.sql), 'Handle lookup must use symmetric SSOT workspaceOwnsCreatorSql');
  assert.ok(selectCall && !/workspace_id <> 1/i.test(selectCall.sql), 'V6 WS1 === WSN must not include legacy unowned WS1 exemption');
  assert.ok(insertCall && /folder_competitor_items/i.test(insertCall.sql) && /workspace_watchlist/i.test(insertCall.sql), 'Batch insert must use symmetric SSOT workspaceOwnsCreatorSql');

  const app = makeTestApp({ sql: enrollSql });
  try {
    const bulkRes = await app.inject({
      method: 'POST',
      url: '/api/creators/tracked-pins/bulk',
      headers: WS_HEADERS(1),
      payload: JSON.stringify({ competitor_id: 101, mode: 'ids', pin_ids: ['900000000801'] })
    });
    assert.equal(bulkRes.statusCode, 200);
    assert.equal(bulkRes.json().enrolled_count, 1);
    const idInsertCall = enrollSql.calls.filter((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql)).pop();
    assert.ok(idInsertCall && /folder_competitor_items/i.test(idInsertCall.sql) && /workspace_watchlist/i.test(idInsertCall.sql), 'enrollCreatorTrackedPinsByIds must enforce symmetric SSOT ownership');
  } finally {
    await app.close();
  }
}

export async function runPhase4A9TargetedRunDeleteTests() {
  let clearEmptyCalled = 0;
  const deletedBulkArgs = [];
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/DELETE FROM newborn_runs[\s\S]*status IN \('failed'/i.test(q) || /total_discovered\s*=\s*0/i.test(q)) {
      clearEmptyCalled++;
      return [];
    }
    if (/SELECT id, status[\s\S]*FROM newborn_runs[\s\S]*ANY/i.test(q)) {
      const ids = Array.isArray(vals[0]) ? vals[0].map(Number) : [];
      deletedBulkArgs.push(ids);
      return ids.map((id) => ({ id, status: 'completed' }));
    }
    if (/DELETE FROM newborn_runs[\s\S]*ANY/i.test(q)) {
      return [{ id: 101 }];
    }
    return [];
  });

  const app = makeTestApp({ sql });
  try {
    for (const badReq of [
      { url: '/api/newborn/runs?run_ids=-5' },
      { url: '/api/newborn/runs?run_ids=' },
      { url: '/api/newborn/runs?ids=101,bad' },
      { url: '/api/newborn/runs?run_id=' },
      { url: '/api/newborn/runs?id=' },
      { url: '/api/newborn/runs?folder_id=' },
      { url: '/api/newborn/runs', payload: JSON.stringify({ run_id: '' }) },
      { url: '/api/newborn/runs', payload: JSON.stringify({ run_ids: [] }) },
      { url: '/api/newborn/runs', payload: JSON.stringify({ folder_id: '' }) }
    ]) {
      const res = await app.inject({ method: 'DELETE', headers: WS_HEADERS(2), ...badReq });
      assert.equal(res.statusCode, 400, `Expected 400 for ${badReq.url} ${badReq.payload || ''}`);
    }
    assert.equal(clearEmptyCalled, 0, 'Malformed/empty targeted DELETE /api/newborn/runs must NEVER fall through to workspace-wide clear');

    const qBulk = await app.inject({ method: 'DELETE', url: '/api/newborn/runs?run_ids=101,102', headers: WS_HEADERS(2) });
    assert.equal(qBulk.statusCode, 200);
    assert.deepEqual(deletedBulkArgs[0], [101, 102]);
    assert.equal(clearEmptyCalled, 0, 'Targeted query ?run_ids=101,102 must NOT invoke clearFailedAndEmptyNewbornRuns');
  } finally {
    await app.close();
  }
}

export async function runPhase4A9StrictIdsAndFailClosedTests() {
  let globalProfileLookupByUsername = 0;
  let folderUpdatedAtWrites = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
      return [];
    }
    if (/UPDATE keyword_folders SET updated_at/i.test(q)) { folderUpdatedAtWrites++; return []; }
    if (/SELECT id FROM competitor_profiles WHERE LOWER\(username\)/i.test(q)) {
      globalProfileLookupByUsername++;
      return [{ id: 501 }];
    }
    if (/FROM folder_competitor_items fci[\s\S]*JOIN competitor_profiles cp/i.test(q)) return [];
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
    if (/FROM newborn_rule_profiles/i.test(q)) {
      const key = String(vals[0]);
      if (key === '5' || key === 'aggressive-v2') {
        return [{ id: 5, workspace_id: 2, slug: 'aggressive-v2', name: 'Aggressive V2', is_default: false, is_active: true, folder_id: null }];
      }
      if (key === '6' || key === 'conservative') {
        return [{ id: 6, workspace_id: 2, slug: 'conservative', name: 'Conservative', is_default: false, is_active: true, folder_id: null }];
      }
      return [];
    }
    return [];
  });

  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    // NEW-P2-4: GET /api/folders?folder_id= bad values -> 400
    for (const qStr of ['?folder_id=abc', '?folder_id=-5', '?folder_id=0', '?folder_id=01', '?folder_id=', '?id=abc']) {
      const r = await app.inject({ method: 'GET', url: `/api/folders${qStr}`, headers: WS_HEADERS(2) });
      assert.equal(r.statusCode, 400, `GET /api/folders${qStr} must return 400`);
    }

    // NEW-P2-4: Creator routes reject non-numeric competitor_id & empty/bad competitor_ids with 400 (never 404 or username fallback)
    for (const req of [
      { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: 'abc' }) },
      { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_id: 'abc', username: 'chef' }) },
      { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_ids: [], username: 'chef' }) },
      { method: 'POST', url: '/api/creators/fast-refresh', payload: JSON.stringify({ competitor_ids: [201, 'bad'], username: 'chef' }) },
      { method: 'POST', url: '/api/creators/audit-sweep', payload: JSON.stringify({ competitor_ids: [] }) },
      { method: 'POST', url: '/api/creators/dispatch-crawl', payload: JSON.stringify({ competitor_id: 'abc' }) },
      { method: 'POST', url: '/api/creators/status', payload: JSON.stringify({ competitor_id: 'abc', is_active: false }) },
      { method: 'GET', url: '/api/creators/boards?competitor_id=abc' },
      { method: 'GET', url: '/api/creators/detail?id=abc' },
      { method: 'GET', url: '/api/creators/pins?competitor_id=abc' },
      { method: 'POST', url: '/api/creators/tracked-pins/bulk', payload: JSON.stringify({ competitor_id: 'abc', pin_ids: ['900000000101'] }) }
    ]) {
      const r = await app.inject({ ...req, headers: WS_HEADERS(2) });
      assert.equal(r.statusCode, 400, `${req.method} ${req.url} must return 400 on malformed ID`);
    }

    // NEW-P3-2: Invalid fleet-dispatch mode/folder mismatch -> 400; valid fleet-dispatch forwards workspace_id
    const badMode = await app.inject({
      method: 'POST',
      url: '/api/newborn/fleet-dispatch',
      headers: WS_HEADERS(2),
      payload: JSON.stringify({ mode: 'bogus_invalid_mode' })
    });
    assert.equal(badMode.statusCode, 400);

    let forwardedInputs = null;
    await withMockedGlobalFetch(async (_url, init) => {
      forwardedInputs = JSON.parse(init.body).inputs;
      return new Response(null, { status: 204 });
    }, async () => {
      const okDispatch = await app.inject({
        method: 'POST',
        url: '/api/newborn/fleet-dispatch',
        headers: WS_HEADERS(2),
        payload: JSON.stringify({ mode: 'auto_cycle', folder_id: 20 })
      });
      assert.equal(okDispatch.statusCode, 200);
      assert.equal(forwardedInputs?.workspace_id, '2');
    });

    // NEW-P3-4: DELETE /api/folders/20/creators with foreign username returns byte-identical skipped response & 0 global lookups/writes; foreign cid -> 404
    const foreignUser = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators?username=ws1_secret_handle', headers: WS_HEADERS(2) });
    const unknownUser = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators?username=totally_nonexistent_999', headers: WS_HEADERS(2) });
    assert.equal(foreignUser.statusCode, 200);
    assert.equal(foreignUser.body, unknownUser.body, 'Foreign and nonexistent usernames must return byte-identical responses');
    assert.equal(globalProfileLookupByUsername, 0);
    assert.equal(folderUpdatedAtWrites, 0);

    const foreignCid = await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/501', headers: WS_HEADERS(2) });
    assert.equal(foreignCid.statusCode, 404);
  } finally {
    await app.close();
  }

  // NEW-P3-10: WS1 GET /api/creators fails closed (503) when scoped DB query rejects (never leaks WS2 rows)
  const failingWs1Sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM competitor_profiles cp/i.test(q) && /COUNT\(\*\)::int AS total_profiles/i.test(q)) {
      return Promise.reject(new Error('transient_pg_error'));
    }
    if (/FROM competitor_profiles cp/i.test(q)) {
      return [{ id: 999, username: 'ws2_secret_creator', display_name: 'WS2 Secret', is_active: true, monthly_reach: 1000, profile_views: 2000 }];
    }
    return [];
  });
  const ws1App = makeTestApp({ sql: failingWs1Sql });
  try {
    const r503 = await ws1App.inject({ method: 'GET', url: '/api/creators?search=ws1_fail_503&refresh=true', headers: WS_HEADERS(1) });
    assert.equal(r503.statusCode, 503, 'WS1 GET /api/creators must fail closed with 503 when auxiliary scope queries error');
    assert.equal(r503.body.includes('ws2_secret_creator'), false, 'Failed WS1 scope query must NEVER leak WS2-exclusive creators');
  } finally {
    await ws1App.close();
  }
}

export async function runPhase4A9AstGateTests() {
  const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });

  const sqlCases = [
    'const a = sql`SELECT ${x}::pg_catalog.jsonb`;',
    'const b = sql`SELECT ${x}::"jsonb"`;',
    "const c = sql`SELECT COALESCE(${x}, '{}')::jsonb`;",
    "const d = sql`SELECT CAST(COALESCE(${x}, '{}') AS pg_catalog.jsonb)`;",
    "const ok = sql`SELECT '{}'::jsonb, ${jsonbParam(sql, x)}`;"
  ].join('\n');
  const viols = inspectRuntimeRawJsonbHygiene(parse(sqlCases), sqlCases, 'src/demo.mjs');
  assert.equal(viols.length, 4, `Expected 4 raw JSONB violations, got: ${viols.join('; ')}`);

  const bypasses = [
    "process[`getBuiltinModule`]('node:fs');",
    "const { getBuiltinModule: gbm } = process; gbm('node:fs');",
    "const p = process; p.getBuiltinModule('fs/promises');",
    "import { createRequire } from 'node:module'; let r; r = createRequire(import.meta.url); r('node:fs');",
    "const { createRequire: cr } = await import('node:module'); cr(import.meta.url)('node:fs');",
    "export * from 'node:fs';",
    "export { readFile } from 'node:fs';"
  ];
  for (const snippet of bypasses) {
    assert.equal(inspectTestFileAstHygiene(parse(snippet), snippet).hasFsReadViolation, true, `Must catch fs bypass: ${snippet}`);
  }

  // Barrel `export *` must NOT report leaf export as dead on barrel when imported directly from leaf
  await withTempSyntheticRepo('pae-4a9-barrel-', {
    'src/leaf.mjs': 'export const usedDirect = 1;\nexport const usedViaBarrel = 2;\n',
    'src/barrel.mjs': "export * from './leaf.mjs';\n",
    'src/consumer.mjs': "import { usedDirect } from './leaf.mjs';\nimport { usedViaBarrel } from './barrel.mjs';\nconsole.log(usedDirect, usedViaBarrel);\n"
  }, (rootDir) => {
    const report = verifyAcyclicModuleDag(rootDir);
    assert.equal(report.ok, true, `Direct leaf import must NOT cause false dead-export on barrel: ${JSON.stringify(report.deadExports)}`);
  });
}

export function runPhase4A9BoardMatcherAndTransportTests() {
  const board = { board_id: '888', name: 'About: Kitchen Ideas', url: '/chef/about-kitchen/', username: 'chef' };
  assert.equal(matchesTargetBoard(board, ['About: Kitchen Ideas']), true);
  assert.equal(matchesTargetBoard({ board_id: '889', name: 'Data: Charts & Tables', url: '/chef/data-charts/', username: 'chef' }, ['Data: Charts & Tables']), true);
  assert.equal(matchesTargetBoard({ board_id: '890', name: 'File: Home Organization', url: '/chef/file-org/', username: 'chef' }, ['File: Home Organization']), true);

  for (const bad of [
    'https://www.pinterest.com/chef%252fother/about-kitchen/',
    'https://www.pinterest.com/chef%255cother/about-kitchen/',
    'https://www.pinterest.com/chef/../about-kitchen/',
    '[::1]/chef/about-kitchen/',
    'tel:+123456789',
    'urn:isbn:0451450523',
    'about:blank',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd'
  ]) {
    assert.equal(matchesTargetBoard(board, [bad]), false, `Must reject hostile token: ${bad}`);
  }

  // NEW-P3-7: malformed percent escape + scope=boards + conflicting endpointHint='search_pins'
  const malformedBoardsUrl = 'https://www.pinterest.com/resource/BaseSearchResource/get/?bad=%E0%A4%A&data=%7B%22options%22%3A%7B%22scope%22%3A%22boards%22%7D%7D';
  assert.equal(isBaseSearchBoardsUrl(malformedBoardsUrl), true);
  assert.equal(resolveEffectiveZoneForUrl(malformedBoardsUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
  assert.equal(resolveUrlCookieZone(malformedBoardsUrl, 'search_pins').zone, COOKIE_ZONES.ZERO_COOKIE);
}

export async function runPhase4A9ShardAndDrainTests() {
  const wlSql = createMockSql(() => []);
  await pollNewbornWatchlist(wlSql, {
    workspaceId: 1,
    workerIndex: 3,
    workerTotal: 20,
    runId: null,
    settingsOverride: { discovery: {}, qualification: {}, automation: {} }
  }).catch(() => {});
  const wlQuery = wlSql.calls.find((c) => /FROM workspace_newborn_pins wnp/i.test(c.sql));
  assert.ok(wlQuery && /%\s*20\)\s*=/.test(wlQuery.sql), 'Watchlist cycle must use shardModSql literal % 20 for expression index hits');

  // NEW-P3-9: drain({ abortOnShutdown: true, sql }) updates cancelled runs with ::bigint[]
  const drainSql = createMockSql(() => []);
  const ac = new AbortController();
  activeRunAbortControllers.set(9000001, ac);
  try {
    await newbornBackgroundQueue.drain(50, { abortOnShutdown: true, sql: drainSql });
  } finally {
    activeRunAbortControllers.delete(9000001);
  }
  const cancelCall = drainSql.calls.find((c) => /UPDATE newborn_runs[\s\S]*status = 'cancelled'/i.test(c.sql));
  assert.ok(cancelCall, 'Shutdown drain must issue UPDATE newborn_runs cancellation SQL');
  assert.match(cancelCall.sql, /::bigint\[\]/i, 'Shutdown drain must cast run IDs as ::bigint[]');
  assert.doesNotMatch(cancelCall.sql, /::int\[\]/i);
}
