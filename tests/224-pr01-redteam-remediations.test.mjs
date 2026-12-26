/**
 * tests/224-pr01-redteam-remediations.test.mjs
 *
 * PR-01 Red-Team Remediations Behavioral Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 * - 224.1 [RT-1A]: Non-leader (`workerIndex: 1`) staggered conditional failover when Shard 0 exits early
 * - 224.2 [RT-1E / RT-1F]: Stage 8 `kickoff_tail` preservation vs idle clear, `overnight_tail` worker renewals, & terminal clears
 * - 224.3 [RT-2A]: Deferred `waiting_for_serp` marking before HTTP 202, 480m vs 150m watchdog reap, & Stage 7 tail launch
 * - 224.4 [RT-3A / RT-3B]: Deep-lane transient skip accounting (`deepTransientSkipCount` -> Pass 2) & non-404/410 SSR tightening
 * - 224.5 [RT-4B]: Fail-closed consolidate `57014` output (`remaining_due=''`), zero-task overnight manifest, & Stage-8 reconciliation
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { OVERNIGHT_STATE_CACHE_KIND, writeOvernightStageHeartbeat, readOvernightStageHeartbeat, clearOvernightStageHeartbeat } from '../src/modules/overnight/overnight-state-store.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { POST_CRAWL_FANOUT_PATH, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { reapStaleNewbornRuns, clearNewbornInflightRunsForTest } from '../src/modules/newborn/run-queue-state.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { globalPinterestCircuitBreaker, fetchPinHybrid } from '../src/core/pinterest/index.mjs';
import { runFleetLifecycle } from '../scripts/lib/fleet-runner.mjs';
import { resolveOvernightStageForTaskForTest } from '../scripts/lib/overnight-heartbeat-renewer.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { inspectAndFlushVelocitySlice } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { saveDailyPulseManifestSnapshot, loadDailyPulseManifestSnapshot } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { evaluateAndDispatchDailyPulseResume } from '../scripts/lib/keyword-fleet-resume.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { collectPhase1BTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import { runOvernightDigest, shouldFailClosedOvernightDigest } from '../scripts/overnight-digest.mjs';
import {
  TEST_API_KEY, TWO_WORKSPACES_FIXTURE, createMockSql, createMockFetchRouter,
  makeTestApp, readTempFileText, withMockedGlobalFetch, withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_PAT: 'ghp_rt_remediation_test_tok', GITHUB_REPOSITORY: 'owner/pae' };
const T0 = Date.parse('2026-12-25T02:00:00.000Z');
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const unwrapParam = (v) => {
  const inner = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof inner === 'string' ? JSON.parse(inner) : structuredClone(inner);
};
const parseKvLines = (text) => Object.fromEntries(
  String(text || '').split('\n').map((l) => [l.indexOf('='), l]).filter(([i]) => i > 0).map(([i, l]) => [l.slice(0, i), l.slice(i + 1)])
);

function createStatefulOvernightSql(extraHandler = null) {
  const rows = new Map();
  const keyOf = (k, c, f) => `${k}|${c}|${f}`;
  const state = { conditionalUpdates: 0, conditionalSkips: 0, unconditionalWrites: 0 };
  const sql = createMockSql((q, params) => {
    const norm = q.replace(/\s+/g, ' ').trim();
    if (/INSERT INTO public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk, rawPayload, expIso, updIso] = params;
      const k = keyOf(kind, country, fk);
      const next = { cache_kind: kind, country, filter_key: fk, payload: unwrapParam(rawPayload), expires_at: expIso, updated_at: updIso };
      if (/WHERE public\.trends_cache\.expires_at <=/i.test(norm)) {
        const cur = rows.get(k);
        if (!cur || Date.parse(cur.expires_at) <= Date.parse(params[6])) { rows.set(k, next); state.conditionalUpdates += 1; return [{ filter_key: fk }]; }
        state.conditionalSkips += 1;
        return [];
      }
      rows.set(k, next); state.unconditionalWrites += 1; return [];
    }
    if (/DELETE FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk] = params;
      const cur = rows.get(keyOf(kind, country, fk));
      if (!cur) return [];
      let pIdx = 3;
      if (/payload->>'github_run_id' = \$/i.test(norm)) {
        const [nowIso, runId] = [params[pIdx], params[pIdx + 1]];
        pIdx += 2;
        const storedRun = String(cur.payload?.github_run_id || '').trim();
        if (Date.parse(cur.expires_at) > Date.parse(nowIso) && storedRun && storedRun !== String(runId || '')) return [];
      }
      if (/NOT \(payload->>'stage' = 'kickoff_tail' AND expires_at >/i.test(norm)) {
        if (cur.payload?.stage === 'kickoff_tail' && Date.parse(cur.expires_at) > Date.parse(params[pIdx])) return [];
        pIdx += 1;
      }
      if (/AND payload->>'stage' = \$/i.test(norm) && cur.payload?.stage !== params[pIdx]) return [];
      rows.delete(keyOf(kind, country, fk));
      return [{ filter_key: fk }];
    }
    if (/SELECT .* FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      if (/filter_key LIKE 'digest:%'/i.test(norm)) return [];
      const cur = rows.get(keyOf(params[0], params[1], String(params[2])));
      if (!cur) return [];
      if (/expires_at >/i.test(norm) && params.length >= 4 && Date.parse(cur.expires_at) <= Date.parse(params[3])) return [];
      return [structuredClone(cur)];
    }
    return typeof extraHandler === 'function' ? extraHandler(q, params) : [];
  });
  sql._rows = rows;
  sql._state = state;
  return sql;
}

describe('224.1 [RT-1A] Non-Leader Staggered Conditional Heartbeat Failover', () => {
  it('performs 0 updates while heartbeat has > 4m remaining, takes over at <= 4m remaining, and clears all timers on exit', async () => {
    const sql = createStatefulOvernightSql();
    await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-s0', ttlMs: 600_000, nowMs: T0 });
    const initialExp = (await readOvernightStageHeartbeat(sql, { nowMs: T0 + 1000 }))?.expires_at;
    let clockMs = T0 + 120_000; // 8m remaining (> 4m threshold)
    let phaseAChecked = false;

    await runFleetLifecycle('keyword-velocity', async () => {
      await sleepMs(65);
      assert.ok(sql._state.conditionalSkips >= 1, 'Expected >= 1 fresh-heartbeat conditional skip');
      assert.equal(sql._state.conditionalUpdates, 0, 'Must perform 0 DB updates while > 4m remains');
      assert.equal((await readOvernightStageHeartbeat(sql, { nowMs: clockMs }))?.expires_at, initialExp);
      phaseAChecked = true;

      clockMs = T0 + 380_000; // 3m40s remaining (<= 4m threshold -> failover takeover)
      await sleepMs(60);
    }, {
      sqlClient: sql, worker: { workerIndex: 1, workerTotal: 20 }, registerSignalHandlers: false, skipStartupJitter: true,
      overnightHeartbeat: {
        enabled: true, triggerSource: 'overnight', workspaceScope: 'all', githubRunId: 'ov-s1',
        failoverInitialDelayMs: 10, failoverIntervalMs: 20, failoverThresholdMs: 240_000, nowFn: () => clockMs
      }
    });

    assert.equal(phaseAChecked, true);
    assert.ok(sql._state.conditionalUpdates >= 1, 'Follower must take over via conditional update at <= 4m remaining');
    const renewed = await readOvernightStageHeartbeat(sql, { nowMs: clockMs + 1000 });
    assert.deepEqual([renewed?.stage, renewed?.github_run_id, renewed?.expires_at], ['daily_pulse', 'ov-s1', new Date(clockMs + 600_000).toISOString()]);

    const [updatesAtExit, skipsAtExit] = [sql._state.conditionalUpdates, sql._state.conditionalSkips];
    await sleepMs(55);
    assert.deepEqual([sql._state.conditionalUpdates, sql._state.conditionalSkips], [updatesAtExit, skipsAtExit]);
  });
});

describe('224.2 [RT-1E / RT-1F] Stage-8 kickoff_tail Preservation, Tail Worker Renewals & Terminal Clears', () => {
  it('preserves kickoff_tail when Stage 7 dispatched, clears on idle/cutoff/0-dispatch, and renews on overnight_tail workers only', async () => {
    const beforeCutoffMs = Date.parse('2026-12-25T03:30:00.000Z');
    const afterCutoffMs = Date.parse('2026-12-25T08:15:00.000Z');
    const baseDigestEnv = {
      GITHUB_RUN_ID: 'ov-rt1e', PREFLIGHT_UTC_DATE: '2026-12-25',
      STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'skipped', STAGE1P3_RESULT: 'skipped',
      STAGE2_RESULT: 'success', STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success',
      STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
    };

    // 1. Stage 8 preserves active kickoff_tail when Stage 7 dispatched work; clears when Stage 7 was idle
    const digSql = createStatefulOvernightSql((q) => (/pg_database_size/i.test(q) ? [{ db_size_bytes: 100_000_000 }] : []));
    await writeOvernightStageHeartbeat(digSql, { stage: 'kickoff_tail', githubRunId: null, nowMs: beforeCutoffMs });
    const kept = await runOvernightDigest({
      sql: digSql, nowMs: beforeCutoffMs + 5_000, logger: { log() {}, error() {} },
      env: { ...baseDigestEnv, STAGE7_TAIL_STAGE: 'newborn_rehunt', STAGE7_DISPATCHED_COUNT: '1' }
    });
    assert.deepEqual([kept.cleanup.heartbeat_cleared, (await readOvernightStageHeartbeat(digSql, { nowMs: beforeCutoffMs + 6_000 }))?.stage], [false, 'kickoff_tail']);

    const clearedIdle = await runOvernightDigest({
      sql: digSql, nowMs: beforeCutoffMs + 10_000, logger: { log() {}, error() {} },
      env: { ...baseDigestEnv, STAGE7_TAIL_STAGE: 'idle', STAGE7_DISPATCHED_COUNT: '0' }
    });
    assert.deepEqual([clearedIdle.cleanup.heartbeat_cleared, await readOvernightStageHeartbeat(digSql, { nowMs: beforeCutoffMs + 11_000 })], [true, null]);

    // 2. overnight_tail workers (newborn-fleet / cluster-intelligence) renew kickoff_tail; mismatched triggers write 0
    assert.deepEqual(
      ['newborn-fleet', 'newborn-fleet-shard', 'cluster-intelligence', 'newborn-fleet-consolidate'].map(resolveOvernightStageForTaskForTest),
      ['kickoff_tail', 'kickoff_tail', 'kickoff_tail', null]
    );
    for (const taskName of ['newborn-fleet', 'cluster-intelligence']) {
      const wSql = createStatefulOvernightSql();
      await runFleetLifecycle(taskName, async () => { await sleepMs(35); }, {
        sqlClient: wSql, worker: { workerIndex: 0, workerTotal: 4 }, registerSignalHandlers: false, skipStartupJitter: true,
        overnightHeartbeat: { enabled: true, triggerSource: 'overnight_tail', intervalMs: 15, nowFn: () => beforeCutoffMs + 2000 }
      });
      assert.equal((await readOvernightStageHeartbeat(wSql, { nowMs: beforeCutoffMs + 3000 }))?.stage, 'kickoff_tail', taskName);
    }
    const isoSql = createStatefulOvernightSql();
    for (const [task, trig] of [['newborn-fleet', 'overnight'], ['keyword-velocity', 'overnight_tail']]) {
      await runFleetLifecycle(task, async () => { await sleepMs(25); }, {
        sqlClient: isoSql, worker: { workerIndex: 0, workerTotal: 2 }, registerSignalHandlers: false, skipStartupJitter: true,
        overnightHeartbeat: { enabled: true, triggerSource: trig, intervalMs: 10 }
      });
    }
    assert.equal(isoSql._state.unconditionalWrites, 0);

    // 3. runOvernightTailDrain idle & rehunt_chain cutoff clear kickoff_tail (without touching daily_pulse)
    const tailSql = createStatefulOvernightSql();
    await writeOvernightStageHeartbeat(tailSql, { stage: 'kickoff_tail', nowMs: beforeCutoffMs });
    assert.equal((await runOvernightTailDrain(tailSql, { env: GH_ENV, nowMs: beforeCutoffMs })).stage, 'idle');
    assert.equal(await readOvernightStageHeartbeat(tailSql, { nowMs: beforeCutoffMs + 1000 }), null);

    await writeOvernightStageHeartbeat(tailSql, { stage: 'kickoff_tail', nowMs: afterCutoffMs - 10_000 });
    assert.equal((await runOvernightTailDrain(tailSql, { env: GH_ENV, source: 'rehunt_chain', nowMs: afterCutoffMs })).stage, 'cutoff_reached');
    assert.equal(await readOvernightStageHeartbeat(tailSql, { nowMs: afterCutoffMs + 1000 }), null);

    await writeOvernightStageHeartbeat(tailSql, { stage: 'daily_pulse', nowMs: beforeCutoffMs });
    assert.equal((await runOvernightTailDrain(tailSql, { env: GH_ENV, nowMs: beforeCutoffMs })).stage, 'idle');
    assert.equal((await readOvernightStageHeartbeat(tailSql, { nowMs: beforeCutoffMs + 1000 }))?.stage, 'daily_pulse');

    // 4. watchlist-related-routes overnight_tail with dispatched_count === 0 clears kickoff_tail
    const wlSql = createStatefulOvernightSql((q) => (/FROM workspaces/i.test(q) ? TWO_WORKSPACES_FIXTURE : []));
    await writeOvernightStageHeartbeat(wlSql, { stage: 'kickoff_tail', nowMs: Date.now() });
    const app = makeTestApp({ sql: wlSql, env: GH_ENV });
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/watchlist/pins/scheduled-related/trigger?source=overnight_tail&trigger_source=overnight_tail',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { workspace_id: 'all' }
      });
      assert.deepEqual([res.statusCode, res.json().dispatched_count, await readOvernightStageHeartbeat(wlSql, { nowMs: Date.now() + 1000 })], [200, 0, null]);
    } finally { await app.close(); }
  });
});

describe('224.3 [RT-2A] Overnight-Deferred Chained waiting_for_serp Survival & Stage-7 Launch', () => {
  it('marks waiting_for_serp before HTTP 202, spares it at 200m (reaping normal at 151m and deferred at 481m), and launches via Stage 7', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
    clearNewbornInflightRunsForTest();
    const mkRun = (id, wid, fid, cid, batch, telemetry = {}) => ({
      id, workspace_id: wid, folder_id: fid, cluster_id: cid, shards_total: 4, status: 'waiting_for_serp',
      chained_after_intake_batch_id: batch, started_at: T0, cancel_requested_at: null, telemetry, started_at_reset: false
    });
    const runs = new Map([
      [9101, mkRun(9101, 1, 14, 5, 'intake_ws_1_rt2a')],
      [9102, mkRun(9102, 1, 14, 6, 'intake_ws_1_norm')],
      [9103, mkRun(9103, 2, 22, 8, 'intake_ws_2_old', { serp_completed_deferred_overnight: true })]
    ]);

    const sql = createStatefulOvernightSql((q, params) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/UPDATE newborn_runs[\s\S]*telemetry = COALESCE\(telemetry/i.test(q) && /status = 'waiting_for_serp'/i.test(q) && !/status = 'queued'/i.test(q)) {
        const [patch, wid, batchId] = [unwrapParam(params[0]), Number(params[1]), String(params[2])];
        return [...runs.values()]
          .filter((r) => r.workspace_id === wid && r.chained_after_intake_batch_id === batchId && r.status === 'waiting_for_serp' && !r.cancel_requested_at)
          .map((r) => { r.telemetry = { ...r.telemetry, ...patch }; return { id: r.id }; });
      }
      if (/WITH target_stale AS/i.test(q) && /FROM newborn_runs/i.test(q)) {
        const [nowMs, chainedMin, deferredMin] = [Date.parse(params[8]), Number(params[9]), Number(params[11])];
        const reaped = [];
        for (const r of runs.values()) {
          if (r.status !== 'waiting_for_serp') continue;
          const limitMs = (r.telemetry?.serp_completed_deferred_overnight === true ? deferredMin : chainedMin) * 60_000;
          if (r.started_at < nowMs - limitMs) {
            r.status = 'failed';
            reaped.push({ id: r.id, prev_status: 'waiting_for_serp', workspace_id: r.workspace_id, folder_id: r.folder_id, chained_after_intake_batch_id: r.chained_after_intake_batch_id });
          }
        }
        return reaped;
      }
      if (/SELECT id, workspace_id, folder_id, cluster_id, shards_total, chained_after_intake_batch_id[\s\S]*FROM newborn_runs/i.test(q)) {
        const wid = params[0] === null ? null : Number(params[0]);
        return [...runs.values()].filter((r) => r.status === 'waiting_for_serp' && r.telemetry?.serp_completed_deferred_overnight === true && (wid === null || r.workspace_id === wid));
      }
      if (/UPDATE newborn_runs[\s\S]*status = 'queued'[\s\S]*started_at = NOW\(\)/i.test(q)) {
        const [wid, batchId] = [Number(params[0]), String(params[1])];
        return [...runs.values()]
          .filter((r) => r.workspace_id === wid && r.chained_after_intake_batch_id === batchId && r.status === 'waiting_for_serp')
          .map((r) => {
            r.status = 'queued'; r.started_at_reset = true; delete r.telemetry.serp_completed_deferred_overnight;
            return { id: r.id, workspace_id: r.workspace_id, folder_id: r.folder_id, cluster_id: r.cluster_id, shards_total: r.shards_total };
          });
      }
      return [];
    });

    // 1. Active overnight -> HTTP 202 stamps serp_completed_deferred_overnight on #9101 before returning
    await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-dp-rt2a', nowMs: Date.now() });
    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      const res = await app.inject({
        method: 'POST', url: POST_CRAWL_FANOUT_PATH, headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { workspace_id: 1, folder_id: 14, intake_batch_id: 'intake_ws_1_rt2a', source: 'keyword_intelligence_velocity' }
      });
      assert.equal(res.statusCode, 202, res.body);
      assert.deepEqual([res.json().deferred_overnight_active, res.json().chained_newborn_deferred_ids, runs.get(9101).status, runs.get(9101).telemetry.serp_completed_deferred_overnight], [true, [9101], 'waiting_for_serp', true]);
    } finally { await app.close(); }

    // 2. Watchdog reap: spares deferred #9101/#9103 at 200m while reaping normal #9102 at 151m
    assert.deepEqual((await reapStaleNewbornRuns(sql, { nowMs: T0 + 151 * 60_000 })).reapedIds, [9102]);
    assert.deepEqual([(await reapStaleNewbornRuns(sql, { nowMs: T0 + 200 * 60_000 })).reapedIds, runs.get(9101).status, runs.get(9103).status], [[], 'waiting_for_serp', 'waiting_for_serp']);

    // 3. Stage 7 runOvernightTailDrain launches deferred #9101 -> queued (started_at=NOW(), trigger_source=overnight_tail)
    await clearOvernightStageHeartbeat(sql);
    runs.get(9103).status = 'completed';
    const beforeCutoffMs = Date.parse('2026-12-25T05:20:00.000Z');
    const dispatches = [];
    await withMockedGlobalFetch(async (url, init) => {
      dispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    }, async () => {
      const tailRes = await runOvernightTailDrain(sql, { env: GH_ENV, nowMs: beforeCutoffMs });
      assert.deepEqual(
        [tailRes.stage, tailRes.dispatched_count, tailRes.handoff_to_related_pins, tailRes.newborn?.deferred_chained?.dispatched_count],
        ['newborn_rehunt', 1, false, 1]
      );
      assert.deepEqual([runs.get(9101).status, runs.get(9101).started_at_reset, runs.get(9101).telemetry.serp_completed_deferred_overnight], ['queued', true, undefined]);
      assert.deepEqual([dispatches.length, dispatches[0].body.inputs.run_id, dispatches[0].body.inputs.trigger_source], [1, '9101', 'overnight_tail']);
      assert.equal((await readOvernightStageHeartbeat(sql, { nowMs: beforeCutoffMs + 1000 }))?.stage, 'kickoff_tail');
    });

    // 4. Deferred row still reaped past 480m cap (481m)
    runs.get(9103).status = 'waiting_for_serp';
    assert.deepEqual([(await reapStaleNewbornRuns(sql, { nowMs: T0 + 481 * 60_000 })).reapedIds, runs.get(9103).status], [[9103], 'failed']);
  });
});

describe('224.4 [RT-3A / RT-3B] Deep-Lane Transient Skip Accounting & Tightened Non-404/410 SSR Handling', () => {
  it('counts deep SSR 429/parse_failed/408 into transientDeferredCount to wake Pass 2, preserves live stage1Pin on 404, and stamps clean 200 stub', async () => {
    const todayMs = Date.parse('2026-12-25T04:00:00.000Z');
    const stage1Payload = (id) => ({
      resource_response: { data: { id, title: 'Stage 1 Live', aggregated_pin_data: {}, created_at: 'Mon, 02 Nov 2026 10:00:00 +0000', pinner: { username: 'chef' } } }
    });
    const mkDeepPin = (id) => ({ pin_id: id, keyword_id: 7, rank_position: 1, save_count: null, repin_count: null, is_hydrated: false, last_scraped_at: null, metadata: {} });
    const mkPidgetsPin = (id) => ({
      pin_id: id, keyword_id: 7, title: 'Ready', save_count: 100, repin_count: 20, is_hydrated: true, is_deep_hydrated: true,
      created_at_pinterest: '2026-10-01T00:00:00Z', creation_method: 'pin_resource', visual_annotations: ['Rug'],
      last_scraped_at: '2026-12-23T01:00:00Z', metadata: { deep_dna_checked_at: '2026-12-20T01:00:00Z' }
    });

    try {
      const cases = [
        { label: '200-parse_failed', id: '200000000101', route: { match: /\/pin\/200000000101\/?$/i, contentType: 'text/html', text: '<html><body>Login wall</body></html>' }, ok: false, status: 200, transient: true },
        { label: '408', id: '200000000102', route: { match: /\/pin\/200000000102\/?$/i, status: 408, text: 'Timeout' }, ok: false, status: 408, transient: true },
        { label: '401', id: '200000000103', route: { match: /\/pin\/200000000103\/?$/i, status: 401, text: 'Unauthorized' }, ok: false, status: 401, transient: true },
        { label: '404-live-stage1', id: '200000000104', route: { match: /\/pin\/200000000104\/?$/i, status: 404, text: 'Not Found' }, ok: true, status: 200, transient: false },
        { label: '200-clean-stub', id: '200000000105', route: { match: /\/pin\/200000000105\/?$/i, contentType: 'text/html', text: '<html><head><meta property="og:title" content="Clean Stub"></head><body></body></html>' }, ok: true, status: 200, transient: false }
      ];
      const hybridResults = new Map();
      for (const tc of cases) {
        globalPinterestCircuitBreaker.reset();
        const router = createMockFetchRouter([{ match: /PinResource\/get/i, json: stage1Payload(tc.id) }, tc.route]);
        await withMockedGlobalFetch(router, async () => {
          const r = await fetchPinHybrid(tc.id, { circuitBreaker: globalPinterestCircuitBreaker });
          hybridResults.set(tc.id, r);
          assert.deepEqual([r.ok, r.status, r.is_transient_error, r.confirmed_deleted, Boolean(r.pin)], [tc.ok, tc.status, tc.transient, false, tc.ok], tc.label);
        });
      }
      const cleanStats = {};
      const cleanOut = await inspectPinsConcurrently([mkDeepPin('200000000105')], { id: 7 }, 'RT3B-Stub', {
        nowMs: todayMs, skipJitter: true, statsOut: cleanStats, batchPidgetsFn: async () => new Map(),
        fetchPinHybridFn: async (pid) => hybridResults.get(pid)
      });
      assert.deepEqual([cleanOut.length, cleanOut[0]?.extra_meta?.hydration_attempted_utc, cleanStats.deepTransientSkipCount], [1, '2026-12-25', 0]);

      // Mixed Phase 1B shard (Pidgets ok + deep SSR 429/parse_failed/408) -> manifest transient_deferred_count=3 -> Pass 2 wakes!
      const cache = new Map();
      const mkKey = (k, fk) => `${k}:${fk}`;
      const phase1bSql = createMockSql((q, vals) => {
        if (/AS remaining/i.test(q)) return [{ remaining: 3 }];
        if (/INSERT INTO trends_cache/i.test(q)) {
          const [kind, fk, raw] = vals;
          const incoming = unwrapParam(raw);
          const prev = cache.get(mkKey(kind, fk));
          const next = (/jsonb_build_object\s*\(\s*'transient_deferred_count'/i.test(q) && prev)
            ? { ...prev, ...incoming, transient_deferred_count: Number(prev.transient_deferred_count || 0) + Number(vals[3] || incoming.transient_deferred_count || 0) }
            : incoming;
          cache.set(mkKey(kind, fk), next);
          return [];
        }
        if (/SELECT payload[\s\S]*FROM trends_cache/i.test(q)) {
          const hit = cache.get(mkKey(vals[0], vals[1]));
          return hit ? [{ payload: structuredClone(hit) }] : [];
        }
        return [];
      });
      const mKey = 'daily-pulse:keyword_sweep:all:1700000224:rt3a';
      await saveDailyPulseManifestSnapshot(phase1bSql, { key: mKey, mode: 'keyword_sweep', velocityKeywordIds: [7] });

      const shardPins = [mkPidgetsPin('200000000200'), mkDeepPin('200000000101'), mkDeepPin('200000000102'), mkDeepPin('200000000209')];
      const deepMap = new Map([
        ['200000000101', hybridResults.get('200000000101')],
        ['200000000102', hybridResults.get('200000000102')],
        ['200000000209', { ok: false, status: 429, rate_limited: true, is_transient_error: true, confirmed_deleted: false, pin: null, error: 'HTTP 429' }]
      ]);
      const sliceRes = await inspectAndFlushVelocitySlice({
        sql: phase1bSql, pins: shardPins, context: { id: 7, workspace_id: 1 }, sliceLabel: 'RT3A-Mixed',
        manifestKey: mKey, workerIndex: 3, retryConfig: { emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 },
        inspectOptions: {
          nowMs: todayMs, skipJitter: true,
          batchPidgetsFn: async () => new Map([['200000000200', { pin_id: '200000000200', saves: 120, save_count: 120, repins: 25, repin_count: 25, has_explicit_saves: true, has_explicit_repins: true, is_transient_error: false }]]),
          fetchPinHybridFn: async (pid) => deepMap.get(pid)
        }
      });
      const snap = await loadDailyPulseManifestSnapshot(phase1bSql, mKey);
      assert.deepEqual([sliceRes.enrichedCount, sliceRes.transientDeferredCount, snap.transientDeferredCount], [1, 3, 3]);

      const resumeRes = await evaluateAndDispatchDailyPulseResume(phase1bSql, {
        env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: mKey }, manifestKey: mKey, nowMs: todayMs
      });
      assert.deepEqual([resumeRes.needs_resume, resumeRes.transient_deferred_count, resumeRes.reason], [true, 3, 'in_dag_resume_requested']);
    } finally { globalPinterestCircuitBreaker.reset(); }
  });
});

describe('224.5 [RT-4B] Fail-Closed Consolidate Output, Zero-Task Overnight Dispatch Manifest & Stage-8 Reconciliation', () => {
  it('emits empty remaining_due= on 57014 timeout so Stage 8 fails closed, writes clean zero-task manifest, and reconciles genuine Pass 3', async () => {
    const nowMs = Date.parse('2026-12-25T06:00:00.000Z');
    const unavail = await evaluateAndDispatchDailyPulseResume(null, { env: { STAGE1B_RESULT: 'success' } });
    assert.deepEqual([unavail.reason, unavail.remaining_due], ['db_unavailable', null]);

    await withTempSyntheticRepo('pae-224-rt4b-', { 'out.txt': '' }, async (dir) => {
      const ghOutPath = path.join(dir, 'out.txt');
      const mKey = 'daily-pulse:keyword_sweep:all:1700000300:p2';
      const consSql = createMockSql((q) => {
        if (/SELECT payload[\s\S]*FROM trends_cache/i.test(q)) {
          return [{ payload: { mode: 'keyword_sweep', velocity_keyword_ids: [], soft_wall_clock_hit: false, transient_deferred_count: 300 } }];
        }
        if (/AS remaining/i.test(q)) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        return [];
      });
      const consOut = await runKeywordFleetConsolidate({
        sql: consSql,
        env: { MODE: 'keyword_sweep', WORKSPACE_ID: 'all', TARGET_KEYWORD: 'all', TRIGGER_SOURCE: 'overnight', STAGE1B_RESULT: 'success', MANIFEST_KEY: mKey, GITHUB_OUTPUT: ghOutPath }
      });
      const kv = parseKvLines(await readTempFileText(ghOutPath));
      assert.deepEqual([consOut.resume.reason, consOut.resume.remaining_due, kv.remaining_due, kv.needs_resume], ['remaining_check_failed', null, '', 'false']);

      const makeDigestSql = (manifests, resumeCounter = null) => createStatefulOvernightSql((q) => {
        if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
          return [
            ...manifests.map((p, i) => ({ cache_kind: 'daily_pulse_manifest', filter_key: `m${i}`, payload: p, updated_at: new Date(nowMs - i * 60_000).toISOString() })),
            ...(resumeCounter ? [{ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-25', payload: resumeCounter, updated_at: new Date(nowMs - 30_000).toISOString() }] : [])
          ];
        }
        if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 100_000_000 }];
        return [];
      });
      const p2Manifests = [{ transient_deferred_count: 300 }, { transient_deferred_count: 2733 }];
      const baseEnv = {
        GITHUB_RUN_ID: 'ov-rt4b', PREFLIGHT_UTC_DATE: '2026-12-25',
        STAGE0_RESULT: 'success', STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'true', STAGE1_REMAINING_DUE: '2733',
        STAGE2_RESULT: 'success', STAGE3_RESULT: 'success', STAGE3P2_RESULT: 'skipped', STAGE4_RESULT: 'success', STAGE5_RESULT: 'success', STAGE6_RESULT: 'success', STAGE7_RESULT: 'success'
      };
      const failDigest = await runOvernightDigest({
        sql: makeDigestSql(p2Manifests), nowMs, logger: { log() {}, error() {} },
        env: { ...baseEnv, STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: kv.needs_resume, STAGE1P2_REMAINING_DUE: kv.remaining_due, STAGE1P3_RESULT: 'skipped' }
      });
      assert.deepEqual([failDigest.severity, failDigest.phase1b.pidgets_deferred, shouldFailClosedOvernightDigest(failDigest)], ['critical', 300, true]);

      for (const badEnv of [
        { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: '', STAGE1P2_REMAINING_DUE: '0', STAGE1P3_RESULT: 'skipped' },
        { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'false', STAGE1P2_REMAINING_DUE: false, STAGE1P3_RESULT: 'skipped' },
        { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'false', STAGE1P2_REMAINING_DUE: '0.5', STAGE1P3_RESULT: 'skipped' },
        { STAGE1_RESULT: 'success', STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'false', STAGE1P2_REMAINING_DUE: '0', STAGE1P3_RESULT: 'skipped' }
      ]) {
        const t = await collectPhase1BTelemetry(makeDigestSql(p2Manifests), { utcDate: '2026-12-25', workspaceId: null, warnings: [], env: badEnv });
        assert.equal(t.pidgets_deferred, 300);
      }

      let savedZeroManifest = null;
      const zeroDispSql = createStatefulOvernightSql((q, vals) => {
        if (/AS remaining/i.test(q)) return [{ remaining: 0 }];
        if (/INSERT INTO trends_cache/i.test(q) && vals[0] === 'daily_pulse_manifest') { savedZeroManifest = unwrapParam(vals[2]); return []; }
        return [];
      });
      const zeroDisp = await runKeywordFleetDispatch({
        sql: zeroDispSql, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' }
      });
      assert.deepEqual([zeroDisp.taskCount, Boolean(zeroDisp.manifestKey), savedZeroManifest?.transient_deferred_count, savedZeroManifest?.zero_tasks], [0, true, 0, true]);

      const okDigest = await runOvernightDigest({
        sql: makeDigestSql([savedZeroManifest, ...p2Manifests], { remaining_due: 300, last_remaining_due: 300 }),
        nowMs, logger: { log() {}, error() {} },
        env: { ...baseEnv, STAGE1P2_RESULT: 'success', STAGE1P2_NEEDS_RESUME: 'true', STAGE1P2_REMAINING_DUE: '300', STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '0' }
      });
      assert.deepEqual([okDigest.severity, okDigest.anomalies.length, okDigest.phase1b.pidgets_deferred, okDigest.phase1b.recovered_transient_deferred, shouldFailClosedOvernightDigest(okDigest)], ['ok', 0, 0, 3033, false]);
    });
  });
});
