/**
 * tests/223-pr01-overnight-train-guard-pack.test.mjs
 *
 * PR-01 Overnight Turbo Train #5 Guard Pack Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 * - 223.1 [Fix 1 / C9-P1A]: Continuous leader-only heartbeat renewal (`runFleetLifecycle` + `taxonomy-harvester-shard`
 *   short-SQL mode), transient non-fatal vs fatal PG rethrow, abort/error/finally teardown, zero test-env timer leaks
 * - 223.2 [Fix 1 / C9-P1A]: Stage 7 `runOvernightTailDrain` `kickoff_tail` heartbeat coverage & no-op guards
 * - 223.3 [Fix 2 / C9-P1B]: Overnight collision deferral evaluated BEFORE chained Newborn handoff
 * - 223.4 [Fix 3 / C8-P1A]: `fetchPinHybrid` transient SSR failure non-swallowing & `hydration_attempted_utc` protection
 * - 223.5 [Fix 4 / C7-P2]: Zero-task Phase 1B Pass 2/3 consolidate outputs & Stage 8 digest recovery reconciliation
 * - 223.6 [Fix 5 / P3]: Partial-index predicate `AND h.pin_id IS NOT NULL` in `backfill_daily_history_sig`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  OVERNIGHT_STATE_CACHE_KIND, OVERNIGHT_HEARTBEAT_TTL_MS,
  writeOvernightStageHeartbeat, readOvernightStageHeartbeat, clearOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { executePostCrawlFanout, POST_CRAWL_FANOUT_PATH, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { getWorkspaceScopeEpoch, _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { globalPinterestCircuitBreaker, fetchPinHybrid } from '../src/core/pinterest/index.mjs';
import { enrichSerpPinsDeepDna } from '../src/modules/keywords/serp-crawler-deep-dna.mjs';
import { executeFourTableGuestPromotionSql } from '../src/modules/pins/batch-writer-promotion-sql.mjs';
import { runFleetLifecycle } from '../scripts/lib/fleet-runner.mjs';
import { OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MSForTest, resolveOvernightStageForTaskForTest } from '../scripts/lib/overnight-heartbeat-renewer.mjs';
import { runFromManifestForTest } from '../scripts/taxonomy-harvester.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { collectPhase1BTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import { runOvernightDigest, shouldFailClosedOvernightDigest } from '../scripts/overnight-digest.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { splitWorkflowJobs } from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  TEST_API_KEY, TWO_WORKSPACES_FIXTURE, createMockSql, createMockFetchRouter,
  loadWorkflowText, makeTestApp, withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_PAT: 'ghp_pr01_guard_pack_test_token', GITHUB_REPOSITORY: 'owner/pae' };
const T0 = Date.parse('2026-12-25T02:00:00.000Z');
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createOvernightStateSql(extraHandler = null) {
  const rows = new Map();
  const unwrap = (v) => (v && typeof v === 'object' && 'value' in v ? v.value : (typeof v === 'string' ? JSON.parse(v) : v));
  const keyOf = (k, c, f) => `${k}|${c}|${f}`;
  const sql = createMockSql((q, params) => {
    const norm = q.replace(/\s+/g, ' ').trim();
    if (/INSERT INTO public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk, rawPayload, expIso, updIso] = params;
      rows.set(keyOf(kind, country, fk), {
        cache_kind: kind, country, filter_key: fk,
        payload: structuredClone(unwrap(rawPayload)), expires_at: expIso, updated_at: updIso
      });
      return [];
    }
    if (/DELETE FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk] = params;
      const cur = rows.get(keyOf(kind, country, fk));
      if (!cur) return [];
      if (params.length >= 5) {
        const expired = Date.parse(cur.expires_at) <= Date.parse(params[3]);
        const storedRun = String(cur.payload?.github_run_id || '').trim();
        if (!expired && storedRun && storedRun !== String(params[4] || '')) return [];
      }
      rows.delete(keyOf(kind, country, fk));
      return [{ filter_key: fk }];
    }
    if (/SELECT .* FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const cur = rows.get(keyOf(params[0], params[1], String(params[2])));
      if (!cur) return [];
      if (/expires_at > /i.test(norm) && params.length >= 4 && Date.parse(cur.expires_at) <= Date.parse(params[3])) return [];
      return [structuredClone(cur)];
    }
    return typeof extraHandler === 'function' ? extraHandler(q, params) : [];
  });
  sql._rows = rows;
  return sql;
}

describe('223.1 [Fix 1 / C9-P1A] Continuous Overnight Heartbeat Renewal (DB & Taxonomy Short-SQL)', () => {
  it('renews leader-only heartbeats, covers taxonomy-harvester-shard, handles transient vs fatal PG errors, and clears timers on exit/error', async () => {
    assert.equal(OVERNIGHT_HEARTBEAT_TTL_MS, 600_000);
    assert.ok(OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MSForTest > 0 && OVERNIGHT_HEARTBEAT_RENEW_INTERVAL_MSForTest < OVERNIGHT_HEARTBEAT_TTL_MS);
    assert.deepEqual(
      ['keyword-velocity', 'creator-velocity', 'taxonomy-harvester-shard', 'creator-profile-metrics', 'domain-enrich-all', 'maintenance-retention', 'overnight-digest', 'overnight-preflight'].map(resolveOvernightStageForTaskForTest),
      ['daily_pulse', 'creator_sync', 'taxonomy_harvester', 'creator_profile_metrics', 'domain_intelligence', 'maintenance_retention', null, null]
    );

    // 1. Standard DB leader worker renews periodically and stops unconditionally on exit and error
    let clockMs = T0;
    const writes = [];
    const leaderSql = createOvernightStateSql();
    await runFleetLifecycle('keyword-velocity', async () => { await sleepMs(65); return 'done'; }, {
      sqlClient: leaderSql, worker: { workerIndex: 0, workerTotal: 20 }, registerSignalHandlers: false, skipStartupJitter: true,
      overnightHeartbeat: {
        enabled: true, triggerSource: 'overnight', workspaceScope: 'all', githubRunId: 'ov-hb-1', intervalMs: 20,
        nowFn: () => { clockMs += 60_000; return clockMs; },
        writeHeartbeatFn: async (s, opts) => { writes.push(opts); return writeOvernightStageHeartbeat(s, opts); }
      }
    });
    const writesAtExit = writes.length;
    assert.ok(writesAtExit >= 2, `Expected >= 2 heartbeat renewals, got ${writesAtExit}`);
    assert.deepEqual([writes[0].stage, writes[0].workflow, writes[0].githubRunId], ['daily_pulse', 'keyword-intelligence-velocity.yml', 'ov-hb-1']);
    assert.ok(writes.at(-1).nowMs > writes[0].nowMs);
    assert.equal((await readOvernightStageHeartbeat(leaderSql, { nowMs: clockMs + 1000 }))?.stage, 'daily_pulse');
    await sleepMs(45);
    assert.equal(writes.length, writesAtExit, 'Heartbeat timer must stop unconditionally on normal exit');

    await assert.rejects(() => runFleetLifecycle('keyword-velocity', async () => { await sleepMs(35); throw new Error('boom'); }, {
      sqlClient: leaderSql, worker: { workerIndex: 0, workerTotal: 20 }, registerSignalHandlers: false, skipStartupJitter: true,
      overnightHeartbeat: {
        enabled: true, triggerSource: 'overnight', intervalMs: 15,
        writeHeartbeatFn: async (s, opts) => { writes.push(opts); return writeOvernightStageHeartbeat(s, opts); }
      }
    }), /boom/);
    const writesAtErr = writes.length;
    await sleepMs(45);
    assert.equal(writes.length, writesAtErr, 'Heartbeat timer must stop unconditionally on task error');

    // 2. Non-leader shard (workerIndex=1), non-overnight trigger, and default test-env perform 0 writes
    let skippedWrites = 0;
    const skipWriteFn = async () => { skippedWrites += 1; return { active: true }; };
    await runFleetLifecycle('keyword-velocity', async () => { await sleepMs(30); }, {
      sqlClient: leaderSql, worker: { workerIndex: 1, workerTotal: 20 }, registerSignalHandlers: false, skipStartupJitter: true,
      overnightHeartbeat: { enabled: true, triggerSource: 'overnight', intervalMs: 10, writeHeartbeatFn: skipWriteFn }
    });
    await runFleetLifecycle('keyword-velocity', async () => { await sleepMs(30); }, {
      sqlClient: leaderSql, worker: { workerIndex: 0, workerTotal: 20 }, registerSignalHandlers: false, skipStartupJitter: true,
      overnightHeartbeat: { enabled: true, triggerSource: 'manual', intervalMs: 10, writeHeartbeatFn: skipWriteFn }
    });
    const sqlCallsBeforeDefaultTestEnv = leaderSql.calls.length;
    await runFleetLifecycle('keyword-velocity', async () => { await sleepMs(30); }, {
      sqlClient: leaderSql, worker: { workerIndex: 0, workerTotal: 20 }, registerSignalHandlers: false, skipStartupJitter: true,
      env: { TRIGGER_SOURCE: 'overnight' }
    });
    assert.deepEqual([skippedWrites, leaderSql.calls.length], [0, sqlCallsBeforeDefaultTestEnv]);

    // 3. Transient DB error (08006) is non-fatal and retries cleanly
    let transientAttempt = 0;
    const transientSql = createMockSql(() => {
      transientAttempt += 1;
      if (transientAttempt === 1) throw Object.assign(new Error('connection dropped'), { code: '08006' });
      return [];
    });
    const transientOut = await runFleetLifecycle('creator-velocity', async () => { await sleepMs(55); return 'survived'; }, {
      sqlClient: transientSql, worker: { workerIndex: 0, workerTotal: 4 }, registerSignalHandlers: false, skipStartupJitter: true,
      overnightHeartbeat: { enabled: true, triggerSource: 'overnight', intervalMs: 15 }
    });
    assert.equal(transientOut, 'survived');
    assert.ok(transientAttempt >= 2);

    // 4. Fatal PG SQL error (42P01) aborts worker signal, clears timer, and rejects runFleetLifecycle
    let abortedByFatal = false;
    const fatalSql = createMockSql(() => { throw Object.assign(new Error('relation "public.trends_cache" does not exist'), { code: '42P01' }); });
    await assert.rejects(
      () => runFleetLifecycle('domain-enrich-all', async ({ signal }) => {
        signal.addEventListener('abort', () => { abortedByFatal = true; }, { once: true });
        await sleepMs(50);
      }, {
        sqlClient: fatalSql, worker: { workerIndex: 0, workerTotal: 4 }, registerSignalHandlers: false, skipStartupJitter: true,
        overnightHeartbeat: { enabled: true, triggerSource: 'overnight', intervalMs: 15 }
      }),
      /42P01|does not exist/
    );
    assert.equal(abortedByFatal, true);

    // 5. taxonomy-harvester-shard (`requireDb: false` short-SQL): leader renews via withShortManagedSqlFn, follower writes 0
    const taxSql = createOvernightStateSql();
    const shortSqlApps = [];
    const taxRunOpts = (workerIndex) => ({
      manifestKey: 'tax_manifest_pr01', concurrency: 1, partition: { workerIndex, workerTotal: 4 },
      mode: 'scheduled_due', workspaceId: null, folderId: null, clusterId: null, country: 'US', triggerSource: 'overnight',
      withShortManagedSqlFn: async (appName, cb) => { shortSqlApps.push(appName); return cb(taxSql); },
      loadManifestFn: async () => [{ slug: 'autumn-rug', keyword: 'autumn rug' }],
      harvestFn: async () => {
        await sleepMs(55);
        return {
          shard_due_count: 1, manifest_total: 1, processed: 1, mapped: 1, unmapped: 0, transient_errors: 0,
          cache_written: 1, flushed_batches: 1, predicted_peaks_written: 0, soft_wall_clock_hit: false,
          rate_limited: false, aborted: false, remaining_unprocessed: 0, duration_ms: 55
        };
      },
      appendSummaryFn: () => {},
      overnightHeartbeatOptions: { enabled: true, intervalMs: 15, githubRunId: 'ov-tax-1', nowFn: () => T0 + 1000 }
    });
    await runFromManifestForTest(taxRunOpts(0));
    assert.ok(shortSqlApps.filter((n) => n.startsWith('pae-taxonomy-hb-')).length >= 1);
    const taxHb = await readOvernightStageHeartbeat(taxSql, { nowMs: T0 + 5000 });
    assert.deepEqual([taxHb?.stage, taxHb?.workflow, taxHb?.github_run_id], ['taxonomy_harvester', 'taxonomy-harvester.yml', 'ov-tax-1']);
    const hbBeforeFollower = shortSqlApps.filter((n) => n.startsWith('pae-taxonomy-hb-')).length;
    await runFromManifestForTest(taxRunOpts(1));
    assert.equal(shortSqlApps.filter((n) => n.startsWith('pae-taxonomy-hb-')).length, hbBeforeFollower);
  });
});

describe('223.2 [Fix 1 / C9-P1A] Stage 7 runOvernightTailDrain kickoff_tail Heartbeat Coverage', () => {
  it('writes kickoff_tail heartbeat on active/dispatched overnight_tail work and skips dryRun, cutoff, idle, and non-tail triggers', async () => {
    const beforeCutoffMs = Date.parse('2026-12-25T03:30:00.000Z');
    const afterCutoffMs = Date.parse('2026-12-25T08:15:00.000Z');
    const makeDueNbSql = () => createOvernightStateSql((q) => {
      if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 10, workspace_id: 1, folder_name: 'Camp', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['cozy rug'] }];
      }
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Camp', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, extraction_targets: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 901, workspace_id: 1, status: 'queued', shards_total: 4 }];
      return [];
    });

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      // 1. Newborn dispatched -> writes kickoff_tail heartbeat (clearable by Stage 8 runId)
      const nbSql = makeDueNbSql();
      assert.equal((await runOvernightTailDrain(nbSql, { env: GH_ENV, nowMs: beforeCutoffMs })).stage, 'newborn_rehunt');
      const hbNb = await readOvernightStageHeartbeat(nbSql, { nowMs: beforeCutoffMs + 1000 });
      assert.deepEqual([hbNb?.stage, hbNb?.workflow, hbNb?.workspace_scope, hbNb?.github_run_id], ['kickoff_tail', 'overnight-orchestrator.yml', 'all', null]);
      assert.equal((await clearOvernightStageHeartbeat(nbSql, { githubRunId: 'ov-stage8-run', nowMs: beforeCutoffMs + 2000 })).cleared, true);

      // 2. Newborn active (globalHandoff) -> writes kickoff_tail heartbeat
      const activeSql = createOvernightStateSql((q, params) => (
        /SELECT DISTINCT workspace_id::int AS workspace_id[\s\S]*FROM newborn_runs/i.test(q)
          ? (params.includes(1) ? [] : [{ workspace_id: 2 }]) : []
      ));
      assert.equal((await runOvernightTailDrain(activeSql, { workspaceId: 1, globalHandoff: true, env: GH_ENV, nowMs: beforeCutoffMs })).stage, 'newborn_rehunt_active');
      assert.equal((await readOvernightStageHeartbeat(activeSql, { nowMs: beforeCutoffMs + 1000 }))?.stage, 'kickoff_tail');

      // 3. Related Pins dispatched -> writes kickoff_tail heartbeat
      const rpSql = createOvernightStateSql((q, params) => {
        if (/INSERT INTO cluster_seeds/i.test(q)) return (params.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
        if (/FROM campaign_pin_graph_seeds cpgs/i.test(q)) return [{ workspace_id: 2, pin_id: '777777777777', workspace_pin_graph_rules: { max_pages: 10 } }];
        return [];
      });
      assert.equal((await runOvernightTailDrain(rpSql, { env: GH_ENV, nowMs: beforeCutoffMs })).stage, 'related_pins_drain');
      assert.equal((await readOvernightStageHeartbeat(rpSql, { nowMs: beforeCutoffMs + 1000 }))?.stage, 'kickoff_tail');

      // 4. dryRun, cutoff_reached, idle, and non-overnight_tail triggers NEVER write heartbeat
      const [drySql, cutSql, idleSql, manualSql] = [makeDueNbSql(), createOvernightStateSql(), createOvernightStateSql(), makeDueNbSql()];
      await runOvernightTailDrain(drySql, { env: GH_ENV, dryRun: true, nowMs: beforeCutoffMs });
      assert.equal((await runOvernightTailDrain(cutSql, { env: GH_ENV, nowMs: afterCutoffMs })).stage, 'cutoff_reached');
      assert.equal((await runOvernightTailDrain(idleSql, { env: GH_ENV, nowMs: beforeCutoffMs })).stage, 'idle');
      await runOvernightTailDrain(manualSql, { env: GH_ENV, triggerSource: 'manual', nowMs: beforeCutoffMs });
      assert.deepEqual([
        await readOvernightStageHeartbeat(drySql, { nowMs: beforeCutoffMs + 1000 }),
        await readOvernightStageHeartbeat(cutSql, { nowMs: afterCutoffMs + 1000 }),
        await readOvernightStageHeartbeat(idleSql, { nowMs: beforeCutoffMs + 1000 }),
        await readOvernightStageHeartbeat(manualSql, { nowMs: beforeCutoffMs + 1000 })
      ], [null, null, null, null]);
    });
  });
});

describe('223.3 [Fix 2 / C9-P1B] Overnight Deferral Enforced Before Chained Newborn Handoff', () => {
  it('defers chained Newborn handoff during active overnight (leaving waiting_for_serp untouched) and hands off once overnight clears', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
    let runStatus = 'waiting_for_serp';
    let newbornUpdateCalls = 0;
    const nowMs = Date.now();
    const sql = createOvernightStateSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/UPDATE newborn_runs/i.test(q) && /status = 'queued'/i.test(q)) {
        newbornUpdateCalls += 1;
        if (runStatus !== 'waiting_for_serp') return [];
        runStatus = 'queued';
        return [{ id: 8801, workspace_id: 1, folder_id: 14, cluster_id: 5, shards_total: 12 }];
      }
      return [];
    });
    await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-dp-9', ttlMs: 600_000, nowMs });

    const dispatches = [];
    const beforeEpoch = getWorkspaceScopeEpoch(1, 'all');
    const deferred = await executePostCrawlFanout({
      sql, env: GH_ENV, workspaceId: 1, folderId: 14, intakeBatchId: 'intake_ws_1_chain99', source: 'keyword_intelligence_velocity',
      dispatchWorkflowFn: async (_e, opts) => { dispatches.push(opts); return { ok: true, status: 204 }; },
      nowFn: () => nowMs + 5_000
    });
    assert.deepEqual(
      [deferred.flushed, deferred.deferred_overnight_active, deferred.code, deferred.active_stage, deferred.deferred_for_chained_newborn, newbornUpdateCalls, dispatches.length, runStatus],
      [true, true, 'DEFERRED_OVERNIGHT_ACTIVE', 'daily_pulse', undefined, 0, 0, 'waiting_for_serp']
    );
    assert.notEqual(getWorkspaceScopeEpoch(1, 'all'), beforeEpoch);

    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async () => { dispatches.push({ via: 'http' }); return new Response(null, { status: 204 }); }, async () => {
        const res = await app.inject({
          method: 'POST', url: POST_CRAWL_FANOUT_PATH, headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { workspace_id: 1, folder_id: 14, intake_batch_id: 'intake_ws_1_chain99', source: 'keyword_intelligence_velocity' }
        });
        assert.equal(res.statusCode, 202, res.body);
        assert.ok(Number(res.headers['retry-after']) >= 1);
        assert.deepEqual([res.json().deferred_overnight_active, newbornUpdateCalls, dispatches.length], [true, 0, 0]);
      });
    } finally {
      await app.close();
    }

    await clearOvernightStageHeartbeat(sql);
    const handedOff = await executePostCrawlFanout({
      sql, env: GH_ENV, workspaceId: 1, folderId: 14, intakeBatchId: 'intake_ws_1_chain99', source: 'keyword_intelligence_velocity',
      dispatchWorkflowFn: async (_e, opts) => { dispatches.push(opts); return { ok: true, status: 204 }; },
      nowFn: () => nowMs + 10_000
    });
    assert.deepEqual(
      [handedOff.deferred_for_chained_newborn, handedOff.chained_newborn_run_id, handedOff.chained_newborn_dispatched, newbornUpdateCalls, dispatches.length, runStatus, dispatches[0]?.workflowFile],
      [true, 8801, true, 1, 1, 'queued', 'newborn-hunter.yml']
    );
  });
});

describe('223.4 [Fix 3 / C8-P1A] Transient SSR Fallback Failures Never Stamp hydration_attempted_utc or Tombstone', () => {
  it('propagates transient SSR errors (429/403/503/network/breaker/abort) while still stamping genuinely non-transient 200 SSR stubs', async () => {
    const todayMs = Date.parse('2026-12-25T04:00:00.000Z');
    const stage1NoSaves = {
      resource_response: {
        data: { id: '100000000111', title: 'No Saves Stage 1', aggregated_pin_data: {}, created_at: 'Mon, 02 Nov 2026 10:00:00 +0000', pinner: { username: 'chef' } }
      }
    };
    const mkPin = (id) => ({ pin_id: id, keyword_id: 7, rank_position: 2, save_count: null, repin_count: null, is_hydrated: false, last_scraped_at: null, metadata: {} });
    const transientCases = [
      { label: '429', ssrRoute: { match: /\/pin\/100000000111\/?$/i, status: 429, text: 'Rate Limited' }, wantStatus: 429, wantRateLimited: true },
      { label: '403', ssrRoute: { match: /\/pin\/100000000111\/?$/i, status: 403, text: 'Forbidden' }, wantStatus: 403, wantRateLimited: false },
      { label: '503', ssrRoute: { match: /\/pin\/100000000111\/?$/i, status: 503, text: 'Unavailable' }, wantStatus: 503, wantRateLimited: false },
      { label: 'network', ssrRoute: { match: /\/pin\/100000000111\/?$/i, handler: () => { throw new Error('ETIMEDOUT'); } }, wantStatus: 0, wantRateLimited: false },
      { label: 'breaker', ssrRoute: { match: /\/pin\/100000000111\/?$/i, handler: () => { throw Object.assign(new Error('CIRCUIT_BREAKER_OPEN'), { code: 'CIRCUIT_BREAKER_OPEN' }); } }, wantStatus: 429, wantRateLimited: true }
    ];

    try {
      for (const tc of transientCases) {
        globalPinterestCircuitBreaker.reset();
        const router = createMockFetchRouter([{ match: /PinResource\/get/i, json: stage1NoSaves }, tc.ssrRoute]);
        await withMockedGlobalFetch(router, async () => {
          const res = await fetchPinHybrid('100000000111', { circuitBreaker: globalPinterestCircuitBreaker });
          assert.deepEqual([res.ok, res.status, res.is_transient_error, res.rate_limited, res.confirmed_deleted, res.pin], [false, tc.wantStatus, true, tc.wantRateLimited, false, null], tc.label);

          let extraHtmlCalls = 0;
          const out = await inspectPinsConcurrently([mkPin('100000000111')], { id: 7 }, `SSR-${tc.label}`, {
            nowMs: todayMs, skipJitter: true, batchPidgetsFn: async () => new Map(),
            fetchPinHybridFn: async () => res, fetchPinFromPinterestFn: async () => { extraHtmlCalls += 1; return res; }
          });
          assert.deepEqual([out.length, extraHtmlCalls], [0, 0], tc.label);

          const serpPin = { pin_id: '100000000111', is_deleted: false, is_hydrated: false, metadata: {} };
          await enrichSerpPinsDeepDna({
            preparedPins: [serpPin], baselineMap: new Map(), baselineSnapshotDate: null, masterCacheMap: new Map(),
            recomputeVelocityAfterEnrich: () => {}, fetchPinHybridFn: async () => res
          });
          assert.deepEqual([serpPin.is_deleted, serpPin.metadata.is_deep_hydrated], [false, undefined], tc.label);
        });
      }

      // Caller abort after PinResource / during SSR fallback
      globalPinterestCircuitBreaker.reset();
      const abortCtrl = new AbortController();
      const abortRouter = createMockFetchRouter([
        { match: /PinResource\/get/i, handler: () => { abortCtrl.abort(new Error('shutdown')); return new Response(JSON.stringify(stage1NoSaves), { status: 200, headers: { 'content-type': 'application/json' } }); } }
      ]);
      await withMockedGlobalFetch(abortRouter, async () => {
        const abRes = await fetchPinHybrid('100000000111', { signal: abortCtrl.signal, circuitBreaker: globalPinterestCircuitBreaker });
        assert.deepEqual([abRes.ok, abRes.is_transient_error, abRes.confirmed_deleted], [false, true, false]);
      });

      // Clean 200 SSR HTML with parseable pin markup lacking explicit saves STILL merges and stamps hydration_attempted_utc
      globalPinterestCircuitBreaker.reset();
      const cleanStubRouter = createMockFetchRouter([
        { match: /PinResource\/get/i, json: stage1NoSaves },
        { match: /\/pin\/100000000111\/?$/i, contentType: 'text/html; charset=utf-8', text: '<html><head><meta property="og:title" content="No Saves Stage 1"></head><body>No embedded pin metrics</body></html>' }
      ]);
      await withMockedGlobalFetch(cleanStubRouter, async () => {
        const stubRes = await fetchPinHybrid('100000000111', { circuitBreaker: globalPinterestCircuitBreaker });
        assert.deepEqual([stubRes.ok, stubRes.status, stubRes.is_transient_error, Boolean(stubRes.pin)], [true, 200, false, true]);
        const stamped = await inspectPinsConcurrently([mkPin('100000000111')], { id: 7 }, 'CleanStub', {
          nowMs: todayMs, skipJitter: true, batchPidgetsFn: async () => new Map(), fetchPinHybridFn: async () => stubRes
        });
        assert.deepEqual([stamped.length, stamped[0]?.extra_meta?.hydration_attempted_utc], [1, '2026-12-25']);
      });
    } finally {
      globalPinterestCircuitBreaker.reset();
    }
  });
});

describe('223.5 [Fix 4 / C7-P2] Zero-Task Phase 1B Pass 2/3 Consolidate & Stage-8 Digest Reconciliation', () => {
  it('emits clean zero-task overnight consolidate outputs in workflow YAML and reconciles superseded Pass-1/2 deferrals in Stage 8', async () => {
    const hygiene = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(hygiene.ok, true, `Workflow hygiene failed: ${hygiene.errors.join(' | ')}`);

    const consJob = splitWorkflowJobs(await loadWorkflowText('keyword-intelligence-velocity.yml')).get('consolidate').join('\n');
    assert.match(consJob, /if:\s*always\(\)\s*&&\s*!cancelled\(\)\s*&&\s*\(needs\.dispatch\.outputs\.task_count != '0' \|\| inputs\.trigger_source == 'overnight'\)/);
    assert.match(consJob, /TASK_COUNT:\s*\$\{\{\s*needs\.dispatch\.outputs\.task_count\s*\}\}/);
    for (const outLine of ['echo "needs_resume=false"', 'echo "resume_dispatched=false"', 'echo "remaining_due=0"']) {
      assert.ok(consJob.includes(outLine), `Missing zero-task output line: ${outLine}`);
    }

    const nowMs = Date.parse('2026-12-25T06:00:00.000Z');
    const makeDigestSql = (manifests, resumeCounter) => createOvernightStateSql((q) => {
      if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
        return [
          ...manifests.map((p, i) => ({ cache_kind: 'daily_pulse_manifest', filter_key: `m${i}`, payload: p, updated_at: new Date(nowMs - i * 60_000).toISOString() })),
          ...(resumeCounter ? [{ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-25', payload: resumeCounter, updated_at: new Date(nowMs - 30_000).toISOString() }] : [])
        ];
      }
      if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 100_000_000 }];
      return [];
    });

    // 1. Pass 2 succeeded with 0 remaining & needs_resume=false over stale Pass-1 manifest (54) -> recovered, 0 anomalies
    const p2Sql = makeDigestSql([{ transient_deferred_count: 54, soft_wall_clock_hit: false }], { remaining_due: 54, last_remaining_due: 54 });
    const p2Digest = await runOvernightDigest({
      sql: p2Sql, nowMs, logger: { log() {}, error() {} },
      env: {
        GITHUB_RUN_ID: 'ov-p2-zero', PREFLIGHT_UTC_DATE: '2026-12-25',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'true', STAGE1_REMAINING_DUE: '54',
        STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'false', STAGE1P2_REMAINING_DUE: '0', STAGE1P3_RESULT: 'skipped',
        STAGE2_RESULT: 'success', STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      }
    });
    assert.deepEqual(
      [p2Digest.severity, p2Digest.anomalies.length, p2Digest.phase1b.pidgets_deferred, p2Digest.phase1b.remaining_due, p2Digest.phase1b.recovered_transient_deferred, shouldFailClosedOvernightDigest(p2Digest)],
      ['ok', 0, 0, 0, 54, false]
    );

    // 2. Pass 3 succeeded with 0 remaining over stale Pass-2 (330) + Pass-1 (2733) manifests -> recovered=3063
    const p3Sql = makeDigestSql([{ transient_deferred_count: 330 }, { transient_deferred_count: 2733 }], { remaining_due: 330, last_remaining_due: 330 });
    const p3Tel = await collectPhase1BTelemetry(p3Sql, {
      utcDate: '2026-12-25', workspaceId: null, warnings: [],
      env: {
        STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'true', STAGE1_REMAINING_DUE: '2733',
        STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'true', STAGE1P2_REMAINING_DUE: '330',
        STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '0'
      }
    });
    assert.deepEqual([p3Tel.pidgets_deferred, p3Tel.remaining_due, p3Tel.recovered_transient_deferred], [0, 0, 3063]);

    // 3. Fail-closed preserved when terminal pass failed, still needs resume, remaining_due > 0, or Pass 1 only
    const failedPass = await collectPhase1BTelemetry(p3Sql, { utcDate: '2026-12-25', workspaceId: null, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P3_RESULT: 'failure', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '0' } });
    const needsRes = await collectPhase1BTelemetry(p3Sql, { utcDate: '2026-12-25', workspaceId: null, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'true', STAGE1P3_REMAINING_DUE: '0' } });
    const stillDue = await collectPhase1BTelemetry(p3Sql, { utcDate: '2026-12-25', workspaceId: null, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '12' } });
    const pass1Only = await collectPhase1BTelemetry(p2Sql, { utcDate: '2026-12-25', workspaceId: null, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'false', STAGE1_REMAINING_DUE: '0', STAGE1P2_RESULT: 'skipped', STAGE1P3_RESULT: 'skipped' } });
    assert.deepEqual([failedPass.pidgets_deferred, needsRes.pidgets_deferred, needsRes.terminal_needs_resume, stillDue.pidgets_deferred, stillDue.remaining_due, pass1Only.pidgets_deferred], [330, 330, true, 330, 12, 54]);
  });
});

describe('223.6 [Fix 5 / P3] Partial-Index Predicate on backfill_daily_history_sig', () => {
  it('enforces WHERE h.image_signature IS NULL AND h.pin_id IS NOT NULL matching idx_ksdh_pin_null_sig', async () => {
    const tx = createMockSql(() => []);
    await executeFourTableGuestPromotionSql(tx, { lockedKeys: [], deduped: [], imageSigs: [] });
    assert.equal(tx.calls.length, 1);
    const cteMatch = tx.calls[0].sql.match(/backfill_daily_history_sig AS \(([\s\S]*?)\),\s*backfill_popular_pins AS/);
    assert.ok(cteMatch, 'Expected backfill_daily_history_sig CTE in promotion SQL');
    const cteBody = cteMatch[1];
    assert.match(cteBody, /JOIN\s*\([\s\S]*?\)\s*inc\s+ON\s+h\.pin_id\s*=\s*inc\.pin_id/i);
    assert.match(cteBody, /WHERE\s+h\.image_signature\s+IS\s+NULL\s+AND\s+h\.pin_id\s+IS\s+NOT\s+NULL/i);
    assert.match(cteBody, /FOR\s+UPDATE\s+OF\s+h\s+SKIP\s+LOCKED/i);
  });
});
