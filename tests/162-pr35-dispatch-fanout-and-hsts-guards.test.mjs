/**
 * tests/162-pr35-dispatch-fanout-and-hsts-guards.test.mjs
 *
 * PR #35 Worker 2 (`dispatch-and-fanout`) Behavioral & Adversarial Regression Suite (`<= 490 NL`, 0 `node:fs`):
 * - 162.1 [P2-03]: DB-resolved `targetKw` lock in `POST /api/keywords/sync` + CR/LF/NUL rejection in `github-workflow.mjs`
 * - 162.2 [P3-09]: `overnight-orchestrator.yml` schema allowlist, fail-closed unknown workflows, & `max_serp_pins`/`max_catalog_inspect` clamps
 * - 162.3 [P2-04a]: Newborn folder-less active-run dedup (`folder_id IS NULL`) & hard per-workspace active-run concurrency cap
 * - 162.4 [P2-04b]: `taxonomy_auto_resume` singleflight in-flight dedup, burst coalesce window, PG persistence & post-window resume
 * - 162.5 [P2-04c]: Per-app-instance LRU per-workspace+scope fleet dispatch cooldowns across all 5 fleet dispatch routes
 * - 162.6 [P3-05]: Trusted-proxy-gated `x-forwarded-proto` HSTS enforcement in `server-lifecycle.mjs`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  dispatchGitHubWorkflow,
  validateWorkflowChoiceInputs
} from '../src/http/github-workflow.mjs';
import { createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet-create.mjs';
import { resolveNewbornDedupWindowHours } from '../src/routes/newborn-helpers.mjs';
import {
  executePostCrawlFanout,
  _resetFanoutBurstWindowForTest
} from '../src/modules/fanout/post-crawl-fanout.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import {
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_TOKEN: 'ghp_pr35_worker2_test_token', GITHUB_REPOSITORY: 'owner/pae' };
const mkDeferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

describe('162.1 [P2-03] Keywords Sync DB-Resolved Keyword Lock & Workflow Control-Char Rejection', () => {
  it('ignores attacker body.target_keyword/body.keyword when keyword_id resolves from DB in POST /api/keywords/sync', async () => {
    const dispatched = [];
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 77, keyword: 'autumn lamp', target_pin_count: 25 }];
      return [];
    });

    const app = makeTestApp({ sql, env: { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatched.push(JSON.parse(String(init?.body || '{}')).inputs);
        return new Response(null, { status: 204 });
      }, async () => {
        for (const payload of [
          { keyword_id: 77, target_keyword: 'all', keyword: '*' },
          { keyword_id: 77, target_keyword: 'cron' },
          { keyword_id: 77, keyword: 'foreign workspace secret kw' }
        ]) {
          const res = await app.inject({
            method: 'POST', url: '/api/keywords/sync', headers: makeWsHeaders(1), payload
          });
          assert.equal(res.statusCode, 202, res.body);
          assert.equal(res.json().keyword, 'autumn lamp');
        }
      });
      assert.equal(dispatched.length, 3);
      assert.ok(dispatched.every((inp) => inp.target_keyword === 'autumn lamp'), 'Every dispatch must use strictly DB-resolved keyword');
    } finally {
      await app.close();
    }
  });

  it('rejects CR, LF, and NUL control characters in workflow dispatch & choice inputs with 400 and 0 fetches', async () => {
    assert.equal(validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: 'db_run\n' }).ok, false);
    assert.equal(validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: 'refresh\r' }).ok, false);
    assert.equal(validateWorkflowChoiceInputs('taxonomy-harvester.yml', { mode: 'workspace_sync\0' }).ok, false);

    let fetches = 0;
    await withMockedGlobalFetch(async () => { fetches += 1; return new Response(null, { status: 204 }); }, async () => {
      const poisonCases = [
        ['keyword-intelligence-velocity.yml', { target_keyword: 'cozy\n::stop-commands::end', workspace_id: '1' }],
        ['keyword-intelligence-velocity.yml', { target_keyword: 'cozy\r::add-mask::x', workspace_id: '1' }],
        ['keyword-intelligence-velocity.yml', { target_keyword: 'cozy\0lamp', workspace_id: '1' }],
        ['crawler-pipeline.yml', { target_account: 'chef\nbad', crawl_mode: 'refresh', workspace_id: '1' }],
        ['newborn-hunter.yml', { mode: 'db_run\n', workspace_id: '1' }],
        ['overnight-orchestrator.yml', { workspace_id: '1\n2' }]
      ];
      for (const [workflowFile, inputs] of poisonCases) {
        const res = await dispatchGitHubWorkflow(GH_ENV, { workflowFile, inputs });
        assert.deepEqual([res.ok, res.status, res.code], [false, 400, 'BAD_REQUEST'], `Must reject control chars in ${workflowFile}`);
      }
      const badRef = await dispatchGitHubWorkflow(GH_ENV, { workflowFile: 'ci.yml', ref: 'main\0bad', inputs: { mode: 'verify_only' } });
      assert.deepEqual([badRef.ok, badRef.status], [false, 400]);
    });
    assert.equal(fetches, 0, 'Control-char rejections must fire 0 outbound fetches');
  });
});

describe('162.2 [P3-09] overnight-orchestrator.yml Schema, Fail-Closed Unknown Workflows & Route Input Clamps', () => {
  it('allows overnight-orchestrator.yml with declared inputs and fails closed on unknown workflows', async () => {
    assert.deepEqual(validateWorkflowChoiceInputs('overnight-orchestrator.yml', { workspace_id: 'all' }), { ok: true });
    for (const badWf of ['rogue-workflow.yml', 'custom-unknown.yml', 'toString', 'constructor', '']) {
      const check = validateWorkflowChoiceInputs(badWf, { mode: 'anything' });
      assert.deepEqual([check.ok, check.status, check.code], [false, 400, 'BAD_REQUEST'], `Unknown workflow "${badWf}" must fail closed`);
    }

    const posted = [];
    await withMockedGlobalFetch(async (url, init) => {
      posted.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    }, async () => {
      const okOv = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'overnight-orchestrator.yml',
        inputs: { workspace_id: '2' }
      });
      assert.deepEqual([okOv.ok, okOv.status], [true, 204]);

      const badOvInput = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'overnight-orchestrator.yml',
        inputs: { workspace_id: '2', rogue_input: 'x' }
      });
      assert.deepEqual([badOvInput.ok, badOvInput.status], [false, 400]);

      const unknownDisp = await dispatchGitHubWorkflow(GH_ENV, {
        workflowFile: 'totally-undeclared.yml',
        inputs: { workspace_id: '1' }
      });
      assert.deepEqual([unknownDisp.ok, unknownDisp.status, unknownDisp.code], [false, 400, 'BAD_REQUEST']);
    });
    assert.equal(posted.length, 1);
    assert.match(posted[0].url, /\/workflows\/overnight-orchestrator\.yml\/dispatches$/);
    assert.deepEqual(posted[0].body.inputs, { workspace_id: '2' });
  });

  it('strictly validates and clamps max_serp_pins [5,50] and max_catalog_inspect [0,100000] on dispatch-audit and dispatch-workflow', async () => {
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp 10', serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }];
      if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total_cnt: 3, active_cnt: 3 }];
      return [];
    });
    const dispatched = [];
    const app = makeTestApp({ sql, env: { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        dispatched.push(JSON.parse(String(init?.body || '{}')).inputs);
        return new Response(null, { status: 204 });
      }, async () => {
        const badPayloads = [
          { max_serp_pins: 0 }, { max_serp_pins: -5 }, { max_serp_pins: 'abc' },
          { max_serp_pins: '25\n::stop' }, { max_serp_pins: 1.5 }, { max_serp_pins: true },
          { max_catalog_inspect: -1 }, { max_catalog_inspect: 'bad' }, { max_catalog_inspect: '10\nfoo' },
          { max_catalog_inspect: 2.5 }, { max_catalog_inspect: false }
        ];
        for (const bad of badPayloads) {
          const rAudit = await app.inject({ method: 'POST', url: '/api/folders/10/dispatch-audit', headers: makeWsHeaders(1), payload: bad });
          assert.equal(rAudit.statusCode, 400, `dispatch-audit must reject ${JSON.stringify(bad)}`);
          const rWf = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: { folder_id: 10, ...bad } });
          assert.equal(rWf.statusCode, 400, `dispatch-workflow must reject ${JSON.stringify(bad)}`);
        }
        assert.equal(dispatched.length, 0, 'Invalid numeric dispatch inputs must fire 0 GitHub API calls');

        const okAuditHi = await app.inject({ method: 'POST', url: '/api/folders/10/dispatch-audit', headers: makeWsHeaders(1), payload: { max_serp_pins: 9999, max_catalog_inspect: 999999999 } });
        const okAuditLo = await app.inject({ method: 'POST', url: '/api/folders/10/dispatch-audit', headers: makeWsHeaders(1), payload: { max_serp_pins: 2, max_catalog_inspect: 0 } });
        const okWfClamp = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: { folder_id: 10, max_serp_pins: '500', max_catalog_inspect: '250000' } });
        assert.deepEqual([okAuditHi.statusCode, okAuditLo.statusCode, okWfClamp.statusCode], [200, 200, 200]);
        assert.deepEqual(dispatched.map((d) => [d.max_serp_pins, d.max_catalog_inspect]), [
          ['50', '100000'],
          ['5', '0'],
          ['50', '100000']
        ]);
      });
    } finally {
      await app.close();
    }
  });
});

describe('162.3 [P2-04a] Newborn Folder-less Dedup & Hard Per-Workspace Active-Run Concurrency Cap', () => {
  it('dedups active folder-less runs, enforces workspace active-run cap even on force:true/window=0, and allows single forced relaunch under cap', async () => {
    assert.deepEqual([
      resolveNewbornDedupWindowHours({}),
      resolveNewbornDedupWindowHours({ dedup_active_folder_window_hours: 'abc' }),
      resolveNewbornDedupWindowHours({ dedup_active_folder_window_hours: -3 }),
      resolveNewbornDedupWindowHours({ dedup_active_folder_window_hours: true }),
      resolveNewbornDedupWindowHours({ dedup_active_folder_window_hours: 0 }),
      resolveNewbornDedupWindowHours({ dedup_active_folder_window_hours: '0' }),
      resolveNewbornDedupWindowHours({ force: true }),
      resolveNewbornDedupWindowHours({ dedup_active_folder_window_hours: 12 })
    ], [6, 6, 6, 6, null, null, null, 12]);

    // 1. Folder-less dedup (folderId: null) skips duplicate when active folder_id IS NULL run exists
    let folderlessInsertSql = '';
    const dedupSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, extraction_targets: {}, pin_graph_rules: {} }];
      if (/active_fleet_run_count/i.test(q)) return [{ active_fleet_run_count: 1 }];
      if (/INSERT INTO newborn_runs/i.test(q)) {
        folderlessInsertSql = q;
        return []; // Simulates WHERE NOT EXISTS finding active folder_id IS NULL row
      }
      return [];
    });
    let ghCalls = 0;
    await withMockedGlobalFetch(async () => { ghCalls += 1; return new Response(null, { status: 204 }); }, async () => {
      const skipped = await createFleetBackedNewbornRun(dedupSql, {
        workspaceId: 1, folderId: null, seedQueries: ['boho mirror'],
        dedupActiveFolderWindowHours: 6, env: GH_ENV
      });
      assert.deepEqual(
        [skipped.ok, skipped.skipped, skipped.already_queued, skipped.reason, skipped.folder_id, ghCalls],
        [true, true, true, 'folderless_run_active', null, 0]
      );
      assert.match(folderlessInsertSql, /IS NULL AND nr\.folder_id IS NULL/i);

      // 2. Hard workspace concurrency cap (<= 2 per lane) rejects even with force: true or dedup_active_folder_window_hours: 0 (0 INSERT, 0 GH)
      let activeCount = 2;
      let insertCount = 0;
      const capSql = createMockSql((q) => {
        if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {} }];
        if (/active_fleet_run_count/i.test(q)) return [{ active_fleet_run_count: activeCount }];
        if (/INSERT INTO newborn_runs/i.test(q)) {
          insertCount += 1;
          return [{ id: 900 + insertCount, workspace_id: 1, status: 'queued', shards_total: 4 }];
        }
        return [];
      });

      const app = makeTestApp({ sql: capSql, env: GH_ENV });
      try {
        for (const payload of [
          { keywords: ['cozy rug'], force: true },
          { keywords: ['cozy rug'], dedup_active_folder_window_hours: 0 }
        ]) {
          const rCap = await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: makeWsHeaders(1), payload });
          assert.equal(rCap.statusCode, 429, `Expected 429 when active runs at cap: ${rCap.body}`);
          assert.equal(rCap.json().error, 'NEWBORN_ACTIVE_RUN_CAP_REACHED');
        }
        assert.deepEqual([insertCount, ghCalls], [0, 0], 'Cap rejection must perform 0 INSERTs and 0 GitHub dispatches');

        // 3. Under cap (activeCount=1): legitimate single force: true relaunch succeeds with 202
        activeCount = 1;
        const rForcedOk = await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: makeWsHeaders(1), payload: { keywords: ['cozy rug'], force: true } });
        assert.equal(rForcedOk.statusCode, 202, rForcedOk.body);
        assert.deepEqual([insertCount, ghCalls], [1, 1]);
      } finally {
        await app.close();
      }
    });
  });
});

describe('162.4 [P2-04b] taxonomy_auto_resume Coalescing, In-Flight Singleflight & Post-Window Resume', () => {
  it('singleflights concurrent taxonomy_auto_resume POSTs, coalesces retries + PG cold restarts, stays retryable on 503, and resumes after window', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();

    let clockMs = 1_960_000_000_000;
    const persisted = new Map();
    const sql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q) && vals.includes('fanout_coalesce')) {
        const key = String(vals[1] || '');
        const raw = vals[2] && typeof vals[2] === 'object' && 'value' in vals[2] ? vals[2].value : vals[2];
        persisted.set(key, typeof raw === 'string' ? JSON.parse(raw) : raw);
        return [];
      }
      if (/FROM trends_cache/i.test(q) && vals.includes('fanout_coalesce')) {
        const keys = vals.find(Array.isArray) || [];
        return keys.filter((k) => persisted.has(k)).map((k) => ({ filter_key: k, payload: persisted.get(k) }));
      }
      return [];
    });

    const gate = mkDeferred();
    let dispatches = 0;
    const slowDispatch = async () => {
      dispatches += 1;
      gate.resolve();
      await gate.promise;
      clockMs += 2_000;
      return { ok: true, status: 204 };
    };

    try {
      // 1. 5 concurrent taxonomy_auto_resume calls -> strictly 1 dispatch, 4 coalesced followers
      const burst = await Promise.all(Array.from({ length: 5 }, () => executePostCrawlFanout({
        sql, env: GH_ENV, workspaceId: 1, source: 'taxonomy_auto_resume',
        event: 'mode=workspace_sync&trigger=cron&country=US',
        nowFn: () => clockMs, coalesceWindowMs: 60_000, dispatchWorkflowFn: slowDispatch
      })));
      assert.equal(dispatches, 1, '5 concurrent taxonomy_auto_resume calls must coalesce to 1 dispatch');
      assert.equal(burst.filter((r) => r.dispatched.taxonomy.dispatched).length, 1);
      assert.equal(burst.filter((r) => r.dispatched.taxonomy.coalesced).length, 4);

      // 2. Immediate retry + narrower folder scope + cold in-memory reset (PG persisted) all coalesce
      clockMs += 10_000;
      const retryWithin = await executePostCrawlFanout({
        sql, env: GH_ENV, workspaceId: 1, source: 'taxonomy_auto_resume',
        event: 'mode=workspace_sync&trigger=cron&country=US',
        nowFn: () => clockMs, coalesceWindowMs: 60_000, dispatchWorkflowFn: slowDispatch
      });
      assert.deepEqual([retryWithin.dispatched.taxonomy.dispatched, retryWithin.dispatched.taxonomy.coalesced, retryWithin.dispatched.taxonomy.retry_after_ms], [false, true, 50_000]);

      _resetFanoutBurstWindowForTest(); // Simulate VPS cold restart
      const afterRestart = await executePostCrawlFanout({
        sql, env: GH_ENV, workspaceId: 1, folderId: 9, source: 'taxonomy_auto_resume',
        event: 'mode=workspace_sync&trigger=cron&country=US',
        nowFn: () => clockMs, coalesceWindowMs: 60_000, dispatchWorkflowFn: slowDispatch
      });
      assert.deepEqual([afterRestart.dispatched.taxonomy.dispatched, afterRestart.dispatched.taxonomy.coalesced, dispatches], [false, true, 1]);

      // 3. Different workspace (WS2) dispatches independently; transient 503 failure stays retryable
      let ws2Attempts = 0;
      const ws2Fail = await executePostCrawlFanout({
        sql, env: GH_ENV, workspaceId: 2, source: 'taxonomy_auto_resume',
        event: 'mode=workspace_sync&trigger=cron&country=US',
        nowFn: () => clockMs, coalesceWindowMs: 60_000,
        dispatchWorkflowFn: async () => { ws2Attempts += 1; return { ok: false, status: 503, error: 'gh_503' }; }
      });
      assert.deepEqual([ws2Fail.dispatched.taxonomy.dispatched, ws2Attempts], [false, 1]);
      const ws2Retry = await executePostCrawlFanout({
        sql, env: GH_ENV, workspaceId: 2, source: 'taxonomy_auto_resume',
        event: 'mode=workspace_sync&trigger=cron&country=US',
        nowFn: () => clockMs, coalesceWindowMs: 60_000,
        dispatchWorkflowFn: async () => { ws2Attempts += 1; return { ok: true, status: 204 }; }
      });
      assert.deepEqual([ws2Retry.dispatched.taxonomy.dispatched, ws2Attempts], [true, 2]);

      // 4. After coalesce window elapses, WS1 sequential tail-drain handoff dispatches cleanly
      clockMs += 55_000;
      const nextTail = await executePostCrawlFanout({
        sql, env: GH_ENV, workspaceId: 1, source: 'taxonomy_auto_resume',
        event: 'mode=workspace_sync&trigger=cron&country=US',
        nowFn: () => clockMs, coalesceWindowMs: 60_000,
        dispatchWorkflowFn: async () => { dispatches += 1; return { ok: true, status: 204 }; }
      });
      assert.deepEqual([nextTail.dispatched.taxonomy.dispatched, dispatches], [true, 2]);
    } finally {
      _resetFanoutBurstWindowForTest();
      _resetCacheEpochsForTest();
    }
  });
});

describe('162.5 [P2-04c] Per-App LRU Workspace+Scope Fleet Dispatch Cooldown Across All 5 Routes', () => {
  it('enforces HTTP 429 + Retry-After on rapid repeats across all 5 fleet dispatch routes, isolates workspaces/apps, releases on 502, and clears after window', async () => {
    let clockMs = 1_970_000_000_000;
    const makeFleetSql = () => createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: Number(vals[0] || 1), execution_mode: 'fleet', default_serp_top_n: 25, pin_graph_rules: { max_pages: 10 }, extraction_targets: {} }];
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0] || 10);
        const wid = Number(vals[1] || 1);
        return [{ id: fid, workspace_id: wid, name: `Camp ${fid}`, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }];
      }
      if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total_cnt: 2, active_cnt: 2 }];
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/SELECT DISTINCT kfi\.keyword_id/i.test(q)) return [{ keyword_id: 11 }, { keyword_id: 12 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 11, keyword: 'linen chair', target_pin_count: 25 }, { id: 12, keyword: 'oak table', target_pin_count: 25 }];
      if (/creator_workspaces AS/i.test(q)) return [{ id: 201, username: 'chef_alpha', owned: true, other_workspace_count: 0, watchlist_mode: 'full_sweep', has_full_sweep: true }];
      if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '900000000001', title: 'Seed Pin' }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '900000000001' }];
      return [];
    });

    const env = { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '5000', PAE_FLEET_DISPATCH_NOW_FN: () => clockMs };
    const app1 = makeTestApp({ sql: makeFleetSql(), env });
    const app2 = makeTestApp({ sql: makeFleetSql(), env });
    let ghCalls = 0;
    let ghStatus = 204;
    try {
      await withMockedGlobalFetch(async () => {
        ghCalls += 1;
        return new Response(ghStatus >= 400 ? 'upstream error' : null, { status: ghStatus });
      }, async () => {
        const routes = [
          { name: 'keywords-sync-single', url: '/api/keywords/sync', payload: { keyword_id: 11 }, okStatus: 202 },
          { name: 'keywords-sync-batch', url: '/api/keywords/sync', payload: { keyword_ids: [11, 12] }, okStatus: 202 },
          { name: 'folders-dispatch-audit', url: '/api/folders/10/dispatch-audit', payload: {}, okStatus: 200 },
          { name: 'keywords-dispatch-workflow', url: '/api/keywords/dispatch-workflow', payload: { folder_id: 10 }, okStatus: 200 },
          { name: 'creators-dispatch-crawl', url: '/api/creators/dispatch-crawl', payload: { username: 'chef_alpha', crawl_mode: 'metrics_only' }, okStatus: 202 },
          { name: 'related-pins-extract', url: '/api/related-pins/extract', payload: { pin_ids: ['900000000001'], folder_id: 10 }, okStatus: 202 }
        ];

        for (const rt of routes) {
          const before = ghCalls;
          const r1 = await app1.inject({ method: 'POST', url: rt.url, headers: makeWsHeaders(1), payload: rt.payload });
          assert.equal(r1.statusCode, rt.okStatus, `${rt.name} first call failed: ${r1.body}`);
          assert.equal(ghCalls, before + 1);

          // Immediate repeat on same workspace + scope -> 429 FLEET_DISPATCH_COOLDOWN + Retry-After + 0 extra GH calls
          const r2 = await app1.inject({ method: 'POST', url: rt.url, headers: makeWsHeaders(1), payload: rt.payload });
          assert.equal(r2.statusCode, 429, `${rt.name} repeat must return 429, got ${r2.statusCode}: ${r2.body}`);
          assert.equal(r2.json().error, 'FLEET_DISPATCH_COOLDOWN');
          assert.ok(Number(r2.headers['retry-after']) >= 1, `${rt.name} 429 must include Retry-After header`);
          assert.equal(ghCalls, before + 1, `${rt.name} cooldown hit must fire 0 GitHub API calls`);

          // Independent workspace (WS2) on same app1 -> NOT blocked
          const rWs2 = await app1.inject({ method: 'POST', url: rt.url, headers: makeWsHeaders(2), payload: rt.payload });
          assert.equal(rWs2.statusCode, rt.okStatus, `${rt.name} WS2 must not be blocked by WS1 cooldown`);

          // Independent Fastify instance (app2) on WS1 -> NOT blocked (WeakMap isolation)
          const rApp2 = await app2.inject({ method: 'POST', url: rt.url, headers: makeWsHeaders(1), payload: rt.payload });
          assert.equal(rApp2.statusCode, rt.okStatus, `${rt.name} fresh app2 instance must not share app1 cooldown state`);
        }

        // Advance clock past 5000ms -> WS1 same scope allowed again; failed 502 releases slot for immediate retry
        clockMs += 5_100;
        ghStatus = 502;
        const rFail = await app1.inject({ method: 'POST', url: '/api/folders/10/dispatch-audit', headers: makeWsHeaders(1), payload: {} });
        assert.equal(rFail.statusCode, 502);

        ghStatus = 204;
        const rRetryOk = await app1.inject({ method: 'POST', url: '/api/folders/10/dispatch-audit', headers: makeWsHeaders(1), payload: {} });
        assert.equal(rRetryOk.statusCode, 200, 'Failed 502 dispatch must release cooldown slot for immediate retry');
      });
    } finally {
      await Promise.all([app1.close(), app2.close()]);
    }
  });
});

describe('162.6 [P3-05] Trusted-Proxy-Gated HSTS Enforcement on x-forwarded-proto', () => {
  it('ignores spoofed x-forwarded-proto from untrusted peers while honoring trusted proxies and production mode', async () => {
    const healthSql = createMockSql(() => [{ alive: 1 }]);
    const devDefaultApp = makeTestApp({ sql: healthSql });
    const devCustomProxyApp = makeTestApp({ sql: healthSql, env: { TRUSTED_PROXY_CIDRS: '10.42.0.0/16' } });
    const prodApp = makeTestApp({
      raw: true,
      env: {
        NODE_ENV: 'production', ENVIRONMENT: 'production',
        API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: TEST_SHIELD_PIN,
        DATABASE_URL: '', SQL_CLIENT: healthSql
      }
    });

    try {
      // 1. Default loopback trust: untrusted peer spoof -> NO HSTS; loopback trusted proxy -> HSTS emitted
      const untrustedSpoof = await devDefaultApp.inject({
        method: 'GET', url: '/api/health', remoteAddress: '198.51.100.9',
        headers: { 'x-forwarded-proto': 'https' }
      });
      assert.equal(untrustedSpoof.headers['strict-transport-security'], undefined, 'Untrusted peer x-forwarded-proto must NOT emit HSTS');

      const loopbackProxy = await devDefaultApp.inject({
        method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-proto': 'https' }
      });
      assert.equal(loopbackProxy.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      // 2. Custom TRUSTED_PROXY_CIDRS='10.42.0.0/16': 10.42.1.5 trusted -> HSTS; 127.0.0.1 & 198.51.100.9 untrusted -> NO HSTS
      const customTrusted = await devCustomProxyApp.inject({
        method: 'GET', url: '/api/health', remoteAddress: '10.42.1.5',
        headers: { 'x-forwarded-proto': 'https' }
      });
      assert.equal(customTrusted.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      for (const peer of ['127.0.0.1', '198.51.100.9']) {
        const spoofed = await devCustomProxyApp.inject({
          method: 'GET', url: '/api/health', remoteAddress: peer,
          headers: { 'x-forwarded-proto': 'https' }
        });
        assert.equal(spoofed.headers['strict-transport-security'], undefined, `Peer ${peer} outside TRUSTED_PROXY_CIDRS must NOT emit HSTS`);
      }

      // 3. Production mode ALWAYS emits HSTS even from non-proxy peer without x-forwarded-proto
      const prodRes = await prodApp.inject({ method: 'GET', url: '/api/health', remoteAddress: '198.51.100.9' });
      assert.equal(prodRes.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
    } finally {
      await Promise.all([devDefaultApp.close(), devCustomProxyApp.close(), prodApp.close()]);
    }
  });
});
