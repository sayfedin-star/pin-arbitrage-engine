/**
 * tests/166-pr35-redteam-newborn-intake-and-cooldown.test.mjs
 *
 * PR #35 Red-Team Remediation Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public-IP dials):
 * - 166.1 [P1-1]: Newborn GHA `<= 2` per-lane cap (`manual` vs `rehunt`, hard clamp `2`) & separate `waiting_for_serp` cap
 * - 166.2 [P1-3]: Dedup-before-cap ordering inside tx (idempotent retry at 2/2) + Overnight Stage 7 cap deferral
 * - 166.3 [P1-2]: End-to-end `429 NEWBORN_ACTIVE_RUN_CAP_REACHED` preservation & zero `502` chained intake rollbacks
 * - 166.4 [P2-1]: Canonical `folder_id` cooldown (`10`/`"010"`/`" 10 "`) & SHA-256 overflow key non-collision
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet-create.mjs';
import { triggerDueNewbornRehunts } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { buildGitHubDispatchFailureError } from '../src/modules/keywords/intake-rollback.mjs';
import {
  acquireFleetDispatchCooldown,
  _resetFleetDispatchCooldownForTest
} from '../src/routes/fleet-dispatch-cooldown.mjs';
import {
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_TOKEN: 'ghp_pr35_redteam_test_token', GITHUB_REPOSITORY: 'owner/pae' };

function makeIntakeSql({
  activeManual = 0,
  waitingForSerp = 0,
  expansions = [],
  recordDeletes = null
} = {}) {
  let nextKwId = 400;
  let nextRunId = 800;
  const insertedKws = [];
  return createMockSql((q, vals) => {
    if (recordDeletes && /DELETE\s+FROM\s+(tracked_keywords|workspace_keywords|keyword_folder_items|newborn_runs)/i.test(q)) {
      recordDeletes.push(q);
    }
    if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: 1, execution_mode: 'fleet', default_serp_top_n: 25, extraction_targets: {}, pin_graph_rules: {}, newborn_settings: {} }];
    }
    if (/FROM keyword_folders/i.test(q)) {
      return [{
        id: 10, workspace_id: 1, name: 'Camp 10', serp_top_n: 25,
        serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true,
        metadata: {}, pin_graph_rules: {}
      }];
    }
    if (/FROM keyword_expansions/i.test(q) && /SELECT id, expanded_term/i.test(q)) return expansions;
    if (/INSERT INTO tracked_keywords/i.test(q)) {
      const rawParam = vals[0]?.value ?? vals[0];
      const parsed = typeof rawParam === 'string' ? JSON.parse(rawParam) : rawParam;
      const items = Array.isArray(parsed) ? parsed : [{ keyword: 'cozy lamp' }];
      const rows = items.map((p) => {
        const kw = typeof p === 'string' ? p : String(p?.keyword || 'cozy lamp');
        return { id: ++nextKwId, keyword: kw, canonical_keyword: kw, category: 'general', was_inserted: true };
      });
      insertedKws.push(...rows);
      return rows;
    }
    if (/SELECT id, keyword, canonical_keyword/i.test(q) && insertedKws.length > 0) {
      return [insertedKws[insertedKws.length - 1]];
    }
    if (/waiting_for_serp_run_count/i.test(q)) return [{ waiting_for_serp_run_count: waitingForSerp }];
    if (/active_fleet_run_count/i.test(q)) return [{ active_fleet_run_count: activeManual }];
    if (/INSERT INTO newborn_runs/i.test(q)) {
      const st = vals.includes('waiting_for_serp') ? 'waiting_for_serp' : 'queued';
      return [{ id: ++nextRunId, workspace_id: 1, folder_id: 10, status: st, execution_mode: 'fleet', shards_total: 4 }];
    }
    return [];
  });
}

describe('166.1 [P1-1] Newborn GHA <= 2 Per-Lane Cap & Separate waiting_for_serp Staging Cap', () => {
  it('hard-clamps dispatched runs to <= 2 per (workspace, lane), isolates manual vs rehunt, and separates waiting_for_serp', async () => {
    const state = { manualActive: 2, rehuntActive: 0, waitingCount: 0, inserts: 0 };
    const capQueries = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, extraction_targets: {}, pin_graph_rules: {} }];
      if (/waiting_for_serp_run_count/i.test(q)) {
        capQueries.push({ kind: 'waiting', sql: q, vals });
        return [{ waiting_for_serp_run_count: state.waitingCount }];
      }
      if (/active_fleet_run_count/i.test(q)) {
        const isRehunt = vals.includes(true);
        capQueries.push({ kind: isRehunt ? 'rehunt' : 'manual', sql: q, vals });
        return [{ active_fleet_run_count: isRehunt ? state.rehuntActive : state.manualActive }];
      }
      if (/INSERT INTO newborn_runs/i.test(q)) {
        state.inserts += 1;
        const st = vals.includes('waiting_for_serp') ? 'waiting_for_serp' : 'queued';
        return [{ id: 700 + state.inserts, workspace_id: 1, status: st, execution_mode: 'fleet', shards_total: 2 }];
      }
      return [];
    });

    const ghDispatches = [];
    await withMockedGlobalFetch(async (_url, init) => {
      ghDispatches.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, async () => {
      // 1. Hard upper clamp: even when env & option request 10/99, manual cap is clamped strictly to 2
      const manualBlocked = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, folderId: null, seedQueries: ['boho lamp'], force: true,
        maxActiveWorkspaceRuns: 99,
        env: { ...GH_ENV, MAX_ACTIVE_NEWBORN_RUNS_PER_WORKSPACE: '10' }
      });
      assert.deepEqual(
        [manualBlocked.ok, manualBlocked.status, manualBlocked.error, manualBlocked.max_active_runs, manualBlocked.lane],
        [false, 429, 'NEWBORN_ACTIVE_RUN_CAP_REACHED', 2, 'manual']
      );
      assert.equal(state.inserts, 0);
      assert.equal(ghDispatches.length, 0);
      assert.doesNotMatch(capQueries[0].sql, /waiting_for_serp/i, 'Dispatched lane cap SQL must exclude waiting_for_serp');
      assert.match(capQueries[0].sql, /status IN \('queued', 'running'\)/i);

      // 2. Rehunt lane is isolated from manual lane: 2/2 manual runs does NOT block scheduled_rehunt (0/2)
      const rehuntOk = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, runType: 'scheduled_rehunt', seedQueries: ['linen rug'], env: GH_ENV
      });
      assert.deepEqual([rehuntOk.ok, rehuntOk.queued, ghDispatches.length], [true, true, 1]);
      assert.equal(ghDispatches[0].concurrency_scope, 'scheduled_rehunt');

      // 3. waiting_for_serp staging excludes GHA queued/running cap (2/2 manual does NOT block waiting_for_serp at 0/10)
      const stagedOk = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, seedQueries: ['ceramic vase'],
        chainedAfterIntakeBatchId: 'intake_ws1_chain_01', env: GH_ENV
      });
      assert.deepEqual([stagedOk.ok, stagedOk.chained, stagedOk.status, ghDispatches.length], [true, true, 'waiting_for_serp', 1]);
      assert.equal(capQueries.at(-1).kind, 'waiting');
      assert.match(capQueries.at(-1).sql, /nr\.status = 'waiting_for_serp'/i);

      // 4. waiting_for_serp enforces its own bounded cap (default 10, hard upper clamp 20)
      state.waitingCount = 10;
      const waitingDefaultCap = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, seedQueries: ['ceramic vase'],
        chainedAfterIntakeBatchId: 'intake_ws1_chain_02', env: GH_ENV
      });
      assert.deepEqual(
        [waitingDefaultCap.ok, waitingDefaultCap.status, waitingDefaultCap.error, waitingDefaultCap.max_active_runs, waitingDefaultCap.lane],
        [false, 429, 'NEWBORN_ACTIVE_RUN_CAP_REACHED', 10, 'waiting_for_serp']
      );

      state.waitingCount = 20;
      const waitingClampedCap = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, seedQueries: ['ceramic vase'],
        chainedAfterIntakeBatchId: 'intake_ws1_chain_03',
        env: { ...GH_ENV, MAX_WAITING_FOR_SERP_NEWBORN_RUNS_PER_WORKSPACE: '99' }
      });
      assert.deepEqual(
        [waitingClampedCap.ok, waitingClampedCap.status, waitingClampedCap.max_active_runs, waitingClampedCap.lane],
        [false, 429, 20, 'waiting_for_serp']
      );
    });
  });
});

describe('166.2 [P1-3] Dedup-Before-Cap Ordering & Overnight Stage 7 Cap Deferral', () => {
  it('runs dedup strictly ahead of cap at 2/2 so idempotent retries skip cleanly instead of 429', async () => {
    const querySeq = [];
    const activeFolders = new Set([10]);
    let hasActiveFolderless = true;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, extraction_targets: {}, pin_graph_rules: {} }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: Number(vals[0]), workspace_id: 1, name: `F${vals[0]}`, newborn_crawl_enabled: true, metadata: {} }];
      if (/dedup_active_run_id/i.test(q)) {
        querySeq.push('dedup');
        const fid = vals[1];
        if (fid !== null && activeFolders.has(Number(fid))) return [{ dedup_active_run_id: 501 }];
        if (fid === null && hasActiveFolderless) return [{ dedup_active_run_id: 502 }];
        return [];
      }
      if (/active_fleet_run_count/i.test(q)) {
        querySeq.push('cap');
        return [{ active_fleet_run_count: 2 }]; // Workspace manual lane is FULL (2/2)
      }
      return [];
    });

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      // 1. Retry for active folder 10 at 2/2 -> dedup wins BEFORE cap -> skipped (NOT 429)
      const folderRetry = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, folderId: 10, seedQueries: ['cozy rug'],
        dedupActiveFolderWindowHours: 6, env: GH_ENV
      });
      assert.deepEqual(
        [folderRetry.ok, folderRetry.skipped, folderRetry.already_queued, folderRetry.reason],
        [true, true, true, 'already_queued_or_running']
      );
      assert.deepEqual(querySeq, ['dedup'], 'Cap query must not even reject when dedup matches first');

      // 2. Retry for active folder-less scope at 2/2 -> dedup wins BEFORE cap -> skipped (NOT 429)
      const folderlessRetry = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, folderId: null, seedQueries: ['cozy rug'],
        dedupActiveFolderWindowHours: 6, env: GH_ENV
      });
      assert.deepEqual(
        [folderlessRetry.ok, folderlessRetry.skipped, folderlessRetry.already_queued, folderlessRetry.reason],
        [true, true, true, 'folderless_run_active']
      );

      // 3. Brand-new folder 99 at 2/2 -> dedup finds nothing -> cap query runs next -> 429
      querySeq.length = 0;
      hasActiveFolderless = false;
      const newFolderCap = await createFleetBackedNewbornRun(sql, {
        workspaceId: 1, folderId: 99, seedQueries: ['cozy rug'],
        dedupActiveFolderWindowHours: 6, env: GH_ENV
      });
      assert.deepEqual(querySeq, ['dedup', 'cap']);
      assert.deepEqual([newFolderCap.ok, newFolderCap.status, newFolderCap.error], [false, 429, 'NEWBORN_ACTIVE_RUN_CAP_REACHED']);
    });
  });

  it('defers Overnight Stage 7 Related Pins handoff cleanly when rehunt lane hits NEWBORN_ACTIVE_RUN_CAP_REACHED', async () => {
    const nowMs = Date.UTC(2026, 11, 22, 3, 0, 0); // 03:00 UTC (before 08:00 cutoff)
    const sql = createMockSql((q) => {
      if (/SELECT DISTINCT workspace_id::int AS workspace_id/i.test(q)) return [];
      if (/COUNT\(\*\)::int AS runs_today/i.test(q)) return [];
      if (/WITH ws_daily_rehunt AS/i.test(q)) {
        return [{
          folder_id: 10, workspace_id: 1, folder_name: 'Winter Decor', newborn_crawl_enabled: true,
          newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5,
          metadata: {}, due_keywords: ['cozy blanket']
        }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 10, workspace_id: 1, name: 'Winter Decor', newborn_crawl_enabled: true, metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, guest_only_discovery: true, extraction_targets: {}, pin_graph_rules: {}, newborn_settings: {} }];
      }
      if (/active_fleet_run_count/i.test(q)) return [{ active_fleet_run_count: 2 }]; // Rehunt lane full (2/2)
      return [];
    });

    let ghCalls = 0;
    await withMockedGlobalFetch(async () => { ghCalls += 1; return new Response(null, { status: 204 }); }, async () => {
      const rehuntRes = await triggerDueNewbornRehunts(sql, {
        workspaceId: 1, source: 'overnight_tail', triggerSource: 'overnight_tail', env: GH_ENV, nowMs
      });
      assert.deepEqual([rehuntRes.ok, rehuntRes.error_count, rehuntRes.errors.length], [true, 0, 0]);
      assert.deepEqual(rehuntRes.active_rehunt_workspaces, [1]);
      assert.ok(rehuntRes.skipped.some((s) => s.workspace_id === 1 && s.folder_id === 10 && s.reason === 'newborn_active_run_cap_reached'));

      const tailRes = await runOvernightTailDrain(sql, {
        workspaceId: 1, source: 'overnight_tail', triggerSource: 'overnight_tail', env: GH_ENV, nowMs
      });
      assert.deepEqual(
        [tailRes.ok, tailRes.stage, tailRes.reason, tailRes.dispatched_count, tailRes.error_count, ghCalls],
        [true, 'newborn_rehunt_active', 'newborn_rehunt_active', 0, 0, 0]
      );
    });
  });
});

describe('166.3 [P1-2] End-to-End 429 NEWBORN_ACTIVE_RUN_CAP_REACHED Preservation & Chained Intake Safety', () => {
  it('preserves 429 codes in buildGitHubDispatchFailureError and prevents 502/500 across intake, expansions/route, and sync', async () => {
    // 1. Unit: buildGitHubDispatchFailureError preserves 429 + exact error code (never clobbers to 502)
    const capErr = buildGitHubDispatchFailureError(
      { ok: false, status: 429, error: 'NEWBORN_ACTIVE_RUN_CAP_REACHED', message: 'Cap hit', active_runs: 2, max_active_runs: 2 },
      'newborn-hunter.yml'
    );
    assert.deepEqual([capErr.status, capErr.statusCode, capErr.code], [429, 429, 'NEWBORN_ACTIVE_RUN_CAP_REACHED']);

    const coolErr = buildGitHubDispatchFailureError(
      { ok: false, status: 429, code: 'FLEET_DISPATCH_COOLDOWN', message: 'Cooling down', retry_after_seconds: 5 },
      'keyword-intelligence-velocity.yml'
    );
    assert.deepEqual([coolErr.status, coolErr.code, coolErr.retryAfter], [429, 'FLEET_DISPATCH_COOLDOWN', 5]);

    const tokErr = buildGitHubDispatchFailureError({ ok: false, status: 503, missingToken: true }, 'newborn-hunter.yml');
    assert.deepEqual([tokErr.status, tokErr.code], [503, 'GITHUB_TOKEN_MISSING']);

    const badGwErr = buildGitHubDispatchFailureError({ ok: false, status: 502, error: 'upstream 502' }, 'newborn-hunter.yml');
    assert.deepEqual([badGwErr.status, badGwErr.code], [502, 'GITHUB_DISPATCH_FAILED']);

    // 2. Chained POST /api/keywords/intake (run_serp: true && run_newborn: true) hitting waiting_for_serp cap -> HTTP 200, SERP dispatched, 0 rollbacks
    const chainedDeletes = [];
    const chainedSql = makeIntakeSql({ waitingForSerp: 10, recordDeletes: chainedDeletes });
    const chainedApp = makeTestApp({ sql: chainedSql, env: { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    const dispatchedUrls = [];
    try {
      await withMockedGlobalFetch(async (url) => {
        dispatchedUrls.push(String(url));
        return new Response(null, { status: 204 });
      }, async () => {
        const rChained = await chainedApp.inject({
          method: 'POST', url: '/api/keywords/intake', headers: makeWsHeaders(1),
          payload: { keywords: ['cozy lamp'], folder_id: 10, run_serp: true, run_newborn: true, run_expansion: false }
        });
        assert.equal(rChained.statusCode, 200, `Chained intake must succeed without 502 rollback: ${rChained.body}`);
        const body = rChained.json();
        assert.equal(body.success, true);
        assert.deepEqual(
          [body.newborn_run?.skipped, body.newborn_run?.reason, body.newborn_run?.status],
          [true, 'newborn_active_run_cap_reached', 429]
        );
        assert.equal(chainedDeletes.length, 0, 'Chained intake must perform 0 rollback DELETEs');
        assert.equal(dispatchedUrls.length, 1);
        assert.match(dispatchedUrls[0], /keyword-intelligence-velocity\.yml\/dispatches$/);
      });
    } finally {
      await chainedApp.close();
    }

    // 3. Standalone POST /api/keywords/intake (run_serp: false, run_newborn: true) & POST /api/keywords/expansions/route -> HTTP 429 NEWBORN_ACTIVE_RUN_CAP_REACHED
    const standaloneSql = makeIntakeSql({
      activeManual: 2,
      expansions: [{ id: 55, expanded_term: 'cozy lamp', folder_id: 10, country: 'US' }]
    });
    const standaloneApp = makeTestApp({ sql: standaloneSql, env: { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    try {
      let ghCalls = 0;
      await withMockedGlobalFetch(async () => { ghCalls += 1; return new Response(null, { status: 204 }); }, async () => {
        const rStandalone = await standaloneApp.inject({
          method: 'POST', url: '/api/keywords/intake', headers: makeWsHeaders(1),
          payload: { keywords: ['cozy lamp'], folder_id: 10, run_serp: false, run_expansion: false, run_newborn: true }
        });
        assert.equal(rStandalone.statusCode, 429, `Standalone intake must preserve 429: ${rStandalone.body}`);
        assert.equal(rStandalone.json().error, 'NEWBORN_ACTIVE_RUN_CAP_REACHED');
        assert.equal(rStandalone.json().code, 'NEWBORN_ACTIVE_RUN_CAP_REACHED');

        const rExpRoute = await standaloneApp.inject({
          method: 'POST', url: '/api/keywords/expansions/route', headers: makeWsHeaders(1),
          payload: {
            expansion_ids: [55], folder_id: 10, action: 'tracked_keyword',
            run_serp: false, run_expansion: false, run_newborn: true
          }
        });
        assert.equal(rExpRoute.statusCode, 429, `expansions/route must preserve 429: ${rExpRoute.body}`);
        assert.equal(rExpRoute.json().error, 'NEWBORN_ACTIVE_RUN_CAP_REACHED');
        assert.equal(ghCalls, 0);
      });

      // 4. POST /api/keywords/sync unknown-slug fallback hitting 429 upstream -> preserves HTTP 429 (never 500/502)
      await withMockedGlobalFetch(async () => new Response('rate limited', { status: 429 }), async () => {
        const rSync429 = await standaloneApp.inject({
          method: 'POST', url: '/api/keywords/sync', headers: makeWsHeaders(1),
          payload: { slug: 'brand-new-term', folder_id: 10 }
        });
        assert.equal(rSync429.statusCode, 429, `keywords/sync unknown-slug must preserve 429: ${rSync429.body}`);
      });
    } finally {
      await standaloneApp.close();
    }
  });
});

describe('166.4 [P2-1] Canonical folder_id Cooldown Scope & SHA-256 Overflow Key Non-Collision', () => {
  it('canonicalizes folder_id 10/"010"/" 10 ", rejects invalid folder_id before cooldown, and hashes >256-char scopes with SHA-256', async () => {
    _resetFleetDispatchCooldownForTest();
    let clockMs = 1_980_000_000_000;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: 'fleet', pin_graph_rules: { max_pages: 10 } }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: Number(vals[0] || 10), workspace_id: 1, name: `Camp ${vals[0]}` }];
      if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '900000000001', title: 'Seed Pin' }];
      if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '900000000001' }];
      return [];
    });

    const env = { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '5000', PAE_FLEET_DISPATCH_NOW_FN: () => clockMs };
    const app = makeTestApp({ sql, env });
    let ghCalls = 0;
    try {
      await withMockedGlobalFetch(async () => { ghCalls += 1; return new Response(null, { status: 204 }); }, async () => {
        // 1. Invalid folder_id variants -> HTTP 400 BEFORE cooldown (0 GH calls)
        for (const badFolder of ['abc', 0, -5, 1.5, true, '   ', '10\n2']) {
          const rBad = await app.inject({
            method: 'POST', url: '/api/related-pins/extract',
            headers: makeWsHeaders(1), payload: { pin_ids: ['900000000001'], folder_id: badFolder }
          });
          assert.equal(rBad.statusCode, 400, `Invalid folder_id ${JSON.stringify(badFolder)} must return 400: ${rBad.body}`);
        }
        assert.equal(ghCalls, 0);

        // 2. Canonical folder_id: 10 -> 202; immediate "010" and " 10 " -> 429 FLEET_DISPATCH_COOLDOWN (0 extra GH calls)
        const r1 = await app.inject({
          method: 'POST', url: '/api/related-pins/extract',
          headers: makeWsHeaders(1), payload: { pin_ids: ['900000000001'], folder_id: 10 }
        });
        assert.equal(r1.statusCode, 202, r1.body);
        assert.equal(ghCalls, 1);

        for (const equivFolder of ['010', ' 10 ', '0010']) {
          const rDup = await app.inject({
            method: 'POST', url: '/api/related-pins/extract',
            headers: makeWsHeaders(1), payload: { pin_ids: ['900000000001'], folder_id: equivFolder }
          });
          assert.equal(rDup.statusCode, 429, `Equivalent folder_id ${JSON.stringify(equivFolder)} must hit canonical cooldown 429`);
          assert.equal(rDup.json().error, 'FLEET_DISPATCH_COOLDOWN');
        }
        assert.equal(ghCalls, 1, 'Canonical folder_id duplicates must fire 0 extra GH calls');

        // 3. Distinct folder_id 11 -> 202 (not blocked by folder 10)
        const rOther = await app.inject({
          method: 'POST', url: '/api/related-pins/extract',
          headers: makeWsHeaders(1), payload: { pin_ids: ['900000000001'], folder_id: 11 }
        });
        assert.equal(rOther.statusCode, 202, rOther.body);
        assert.equal(ghCalls, 2);
      });

      // 4. SHA-256 overflow key: two >256-char batches with identical 300-char prefix NEVER collide
      const sharedPrefix = `batch:10:${Array.from({ length: 80 }, (_, i) => String(1000 + i)).join(',')}`;
      assert.ok(sharedPrefix.length > 300);
      const scopeA = `${sharedPrefix},9001`;
      const scopeB = `${sharedPrefix},9002`;

      const slotA1 = acquireFleetDispatchCooldown(app, {
        env, workspaceId: 1, workflow: 'keyword-intelligence-velocity.yml', route: 'keywords_sync_batch', scopeKey: scopeA
      });
      assert.equal(slotA1.ok, true);
      slotA1.commit();

      const slotB1 = acquireFleetDispatchCooldown(app, {
        env, workspaceId: 1, workflow: 'keyword-intelligence-velocity.yml', route: 'keywords_sync_batch', scopeKey: scopeB
      });
      assert.equal(slotB1.ok, true, 'Distinct >256-char scope sharing 300-char prefix must NOT collide');
      slotB1.commit();

      const slotA2 = acquireFleetDispatchCooldown(app, {
        env, workspaceId: 1, workflow: 'keyword-intelligence-velocity.yml', route: 'keywords_sync_batch', scopeKey: scopeA
      });
      const slotB2 = acquireFleetDispatchCooldown(app, {
        env, workspaceId: 1, workflow: 'keyword-intelligence-velocity.yml', route: 'keywords_sync_batch', scopeKey: scopeB
      });
      assert.deepEqual([slotA2.ok, slotB2.ok], [false, false], 'Exact >256-char repeats must still be blocked');
    } finally {
      await app.close();
      _resetFleetDispatchCooldownForTest();
    }
  });
});
