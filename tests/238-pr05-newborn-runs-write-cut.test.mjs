/**
 * tests/238-pr05-newborn-runs-write-cut.test.mjs
 *
 * PR-05 behavioral regression suite (`<= 490 NL`):
 *  1. >95% `newborn_runs` DB write cut, local direct progress mirroring + cleanup, and remote fleet checkpoints.
 *  2. Redundant status / `surfaces_used` / finished-shard guards via `shard-telemetry-sql.mjs` SSOT.
 *  3. L4 read cache + null-workspace bypass + single-query `COUNT(*) OVER()` + ALL 5 service mutator invalidations.
 *  4. UI polling state machine: backoff, `document.hidden`, in-flight `101->202` switch, null-run `303` cleanup, progress/cancel reset.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { finalizeHarvestPipeline, recordHarvestPipelineFailure } from '../src/modules/newborn/harvester-finalize.mjs';
import { enqueueNewbornRun, getNewbornRunById, cancelNewbornRun, createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue.mjs';
import {
  inflightNewbornRuns, inMemoryRunProgressCache, getInMemoryRunProgress,
  buildNewbornDedupeKey, clearNewbornInflightRunsForTest, reapStaleNewbornRuns
} from '../src/modules/newborn/run-queue-state.mjs';
import { getCachedNewbornRun, invalidateNewbornRunCache } from '../src/modules/newborn/run-read-cache.mjs';
import { resumePartialNewbornRun } from '../src/modules/newborn/run-resume-service.mjs';
import { listNewbornRuns, deleteNewbornRun, deleteNewbornRunsBulk, clearFailedAndEmptyNewbornRuns } from '../src/modules/newborn/queries-runs.mjs';
import { normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
import { markChainedNewbornDeferredForOvernight, handoffChainedNewbornRunIfWaiting } from '../src/modules/fanout/chained-newborn-handoff.mjs';
import { markFailedNewbornRun, rollbackSurgicalIntakeBatch } from '../src/modules/keywords/intake-rollback.mjs';
import { runNewbornFleetWorker } from '../scripts/lib/newborn-fleet-worker.mjs';
import { persistShardPartialTimeoutFallback } from '../scripts/lib/newborn-fleet-worker-helpers.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getNewbornClientHuntsJs } from '../src/ui/newborn/newborn-client-hunts.mjs';
import { TEST_API_KEY, createMockSql, createMockFetchRouter, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const AUTH_WS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const makeJsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const makeOverrides = (maxPages, targetPins) => ({
  qualification: { resolve_root_pin: false, max_age_days: 30, min_repin_count: 25, min_save_count: 0 },
  discovery: {
    hydration: { enable_pidgets_pretriage: true, auto_fetch_accounts: false },
    surfaces: {
      pin_serp_capsules: { enabled: true, max_pages: maxPages, page_size: 25, target_pins: targetPins },
      fresh_boards: { enabled: false }, board_feed: { enabled: false }, board_more_ideas: { enabled: false },
      ideas_feeds: { enabled: false }, home_feed: { enabled: false }, growing_trends: { enabled: false }, zero_query_popular: { enabled: false }
    }
  },
  automation: { auto_track_enabled: false }
});

function makeBaseDirectHarvestSql(runId = 701, wid = 1, extra = null) {
  return createMockSql((q, vals) => {
    if (extra) { const out = extra(q, vals); if (out !== undefined) return out; }
    if (/FROM workspaces\b/i.test(q)) return [{ id: wid, name: `WS${wid}`, slug: `ws${wid}`, is_default: wid === 1 }];
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: wid, newborn_settings: {}, pin_graph_rules: {}, updated_at: null }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: runId, workspace_id: wid, status: 'running', started_at: '2026-11-20T12:00:00Z' }];
    return [];
  });
}

function makeDirectHarvestFetch(pagesCount = 6, onSearchPage = null, onStageFetch = null) {
  let pageNum = 0;
  return createMockFetchRouter([
    { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
    {
      match: /BaseSearchResource\/get/i,
      handler: () => {
        pageNum += 1;
        if (typeof onSearchPage === 'function') onSearchPage(pageNum);
        const results = Array.from({ length: 25 }, (_, i) => ({ id: String(910000000000 + pageNum * 100 + i), title: `Cozy Lamp ${pageNum}-${i}`, repin_count: 80 }));
        return makeJsonRes({ resource_response: { data: { results }, bookmark: pageNum < pagesCount ? `bm_${pageNum + 1}` : '-end-' } });
      }
    },
    {
      match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
      handler: (url) => {
        if (typeof onStageFetch === 'function') onStageFetch('pidgets');
        const ids = (new URL(String(url)).searchParams.get('pin_ids') || '').split(',').filter(Boolean);
        return makeJsonRes({ status: 'success', data: ids.map((id) => ({ id, title: `Lamp ${id}`, repin_count: 90, aggregated_pin_data: { aggregated_stats: { saves: 120 } }, pinner: { username: 'creator1', follower_count: 100, pin_count: 10 } })) });
      }
    },
    {
      match: /PinResource\/get/i,
      handler: () => {
        if (typeof onStageFetch === 'function') onStageFetch('pin');
        return makeJsonRes({ resource_response: { data: { id: '910000000100', created_at: 'Wed, 18 Nov 2026 12:00:00 +0000', repin_count: 90, aggregated_pin_data: { aggregated_stats: { saves: 120 } } } } });
      }
    }
  ]);
}

function setupNewbornUiRig(fetchImpl) {
  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
    studioCode: `${getClientJsAsset('catalogs').code}\n${getClientJsAsset('newborn').code}`,
    factoryExpr: "newbornStudioApp('', 'results')", pathname: '/discover', fetchImpl
  });
  const scheduledTimers = [];
  const stats = { nextTimerId: 1, clearedCount: 0, visAdded: 0, visRemoved: 0 };
  const [origAdd, origRemove] = [rig.doc.addEventListener, rig.doc.removeEventListener];
  rig.doc.hidden = false;
  rig.doc.addEventListener = (ev, fn) => { if (ev === 'visibilitychange') stats.visAdded += 1; return origAdd(ev, fn); };
  rig.doc.removeEventListener = (ev, fn) => { if (ev === 'visibilitychange') stats.visRemoved += 1; return origRemove(ev, fn); };
  rig.ctx.setTimeout = (fn, ms) => { const id = stats.nextTimerId++; scheduledTimers.push({ id, fn, ms, cleared: false }); return id; };
  rig.ctx.clearTimeout = (id) => { const e = scheduledTimers.find((t) => t.id === id); if (e && !e.cleared) { e.cleared = true; stats.clearedCount += 1; } };
  const activePollTimer = () => scheduledTimers.find((t) => t.id === rig.appInstance.pollTimerId) || null;
  return { rig, app: rig.appInstance, activePollTimer, stats };
}

describe('238.1 — >95% newborn_runs DB Write Cut, Local Progress Mirroring & Remote Fleet Checkpoints', () => {
  it('cuts direct DB progress writes, mirrors direct-mode progress to memory & clears on finalize/fail, and checkpoints remote fleet runs', async () => {
    clearNewbornInflightRunsForTest();
    invalidateWorkspaceCaches(null);
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    try {
      // A. Short local direct run (<30s) -> 0 intermediate DB UPDATEs, live progress events fire
      let shortClock = nowMs;
      const [shortSql, shortEvents] = [makeBaseDirectHarvestSql(701), []];
      const shortRes = await executeNewbornHarvestPipeline(shortSql, {
        seedQueries: ['cozy lamp'], workspaceId: 1, nowMs, wallClockNow: () => shortClock, rawCookieOverride: '',
        routerOptions: { fetchImpl: makeDirectHarvestFetch(8, () => { shortClock += 3_000; }), dispatcher: null },
        settingsOverrides: makeOverrides(8, 200), onProgress: (ev) => shortEvents.push(ev)
      });
      const shortUpdates = shortSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql));
      assert.deepEqual([shortRes.ok, shortEvents.length >= 6, shortSql.calls.filter((c) => /INSERT INTO newborn_runs/i.test(c.sql)).length, shortUpdates.length], [true, true, 1, 1]);
      assert.match(shortUpdates[0].sql, /completed_at\s*=\s*NOW\(\)/i);

      // B. Long local direct run (70s) -> strictly 1 >=30s stage-change checkpoint + 1 finalize
      let longClock = nowMs;
      const [longSql, longEvents] = [makeBaseDirectHarvestSql(702), []];
      await executeNewbornHarvestPipeline(longSql, {
        seedQueries: ['cozy lamp'], workspaceId: 1, nowMs, wallClockNow: () => longClock, rawCookieOverride: '',
        routerOptions: { fetchImpl: makeDirectHarvestFetch(20, () => { longClock += 3_500; }), dispatcher: null },
        settingsOverrides: makeOverrides(20, 500), onProgress: (ev) => longEvents.push(ev)
      });
      const longUpdates = longSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql));
      const intermediate = longUpdates.filter((c) => !/completed_at\s*=\s*NOW\(\)/i.test(c.sql));
      assert.deepEqual([longEvents.length >= 20, intermediate.length, intermediate[0].values[0], longUpdates.length - intermediate.length], [true, 1, 'pretriaging', 1]);
      assert.match(intermediate[0].sql, /AND status IN \('queued', 'running'\)/i);
      assert.match(intermediate[0].sql, /AND progress_stage IS DISTINCT FROM/i);

      // C. Enqueued direct run keeps inMemoryRunProgressCache terminal status and skips redundant finally DB sweep
      const queueSql = makeBaseDirectHarvestSql(703);
      const enq = await enqueueNewbornRun(queueSql, {
        workspaceId: 1, seedQueries: ['cozy lamp'],
        routerOptions: { fetchImpl: makeDirectHarvestFetch(2), dispatcher: null }, settingsOverrides: makeOverrides(2, 50)
      });
      assert.equal(enq.queued, true);
      for (let i = 0; i < 40 && inMemoryRunProgressCache.get(703)?.status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual([inMemoryRunProgressCache.get(703)?.status, queueSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql)).length], ['completed', 1]);

      // D. Direct-mode run WITHOUT onProgress (e.g. intake-dispatch.mjs:375) mirrors to memory & clears on finalize AND failure
      const observedMidRun = [];
      await executeNewbornHarvestPipeline(makeBaseDirectHarvestSql(704, 2), {
        seedQueries: ['cozy lamp'], workspaceId: 2, leaseMode: 'interactive', nowMs, rawCookieOverride: '',
        routerOptions: { fetchImpl: makeDirectHarvestFetch(3, () => { observedMidRun.push(getInMemoryRunProgress(704)); }), dispatcher: null },
        settingsOverrides: makeOverrides(3, 75)
      });
      assert.ok(observedMidRun.some((m) => m && m.workspace_id === 2 && m.status === 'running' && m.progress_stage === 'harvesting'));
      assert.equal(inMemoryRunProgressCache.has(704), false);

      let seenBeforeFail = null;
      const failDirectSql = makeBaseDirectHarvestSql(705, 2, (q) => (/FROM workspace_newborn_pins/i.test(q) ? (() => { throw Object.assign(new Error('db fatal crash'), { code: '57P01' }); })() : undefined));
      await assert.rejects(() => executeNewbornHarvestPipeline(failDirectSql, {
        seedQueries: ['cozy lamp'], workspaceId: 2, leaseMode: 'interactive', nowMs, rawCookieOverride: '',
        routerOptions: { fetchImpl: makeDirectHarvestFetch(2, () => { seenBeforeFail = getInMemoryRunProgress(705); }), dispatcher: null },
        settingsOverrides: makeOverrides(2, 50)
      }), /db fatal crash/i);
      assert.deepEqual([seenBeforeFail?.status, inMemoryRunProgressCache.has(705)], ['running', false]);

      // E. Remote non-shard fleet run (newborn-fleet-worker mode='discovery', leaseMode='fleet', shardMode=false) writes throttled DB checkpoints incl. persisting
      let fleetClock = nowMs;
      const fleetSql = makeBaseDirectHarvestSql(706, 1);
      const fleetRes = await runNewbornFleetWorker({
        sql: fleetSql,
        parsedArgs: { mode: 'discovery', workspaceId: 1, seedQueries: ['cozy lamp'], seedPinIds: [], seedBoards: [], sliceInputs: false, workerIndex: 0, workerTotal: 1 },
        env: {}, routerOptions: { fetchImpl: makeDirectHarvestFetch(6, () => { fleetClock += 7_000; }, () => { fleetClock += 15_000; }), dispatcher: null },
        nowMs, wallClockNow: () => fleetClock
      });
      const fleetMid = fleetSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql) && !/completed_at\s*=\s*NOW\(\)/i.test(c.sql));
      assert.deepEqual([fleetRes.ok, inMemoryRunProgressCache.has(706)], [true, false]);
      assert.ok(fleetMid.length >= 2, `Remote non-shard fleet run must write throttled DB checkpoints, got ${fleetMid.length}`);
      assert.ok(fleetMid.some((u) => u.values[0] === 'persisting'), 'Remote non-shard fleet run must checkpoint persisting stage');
      assert.match(fleetMid[0].sql, /OR progress_pct IS DISTINCT FROM/i);
    } finally {
      clearNewbornInflightRunsForTest();
      invalidateWorkspaceCaches(null);
    }
  });
});

describe('238.2 — Redundant Status / surfaces_used / Finished-Shard Guards (SSOT)', () => {
  it('guards surfaces_used, status, and finished shards in harvester-finalize and newborn-fleet-worker', async () => {
    const baseCtx = (sql, extra = {}) => ({
      sql, router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) }, settings: normalizeNewbornSettings({}),
      wsSettings: { pin_graph_rules: {} }, folderPinGraphRules: {}, wid: 1, runRowId: 505, numericFolderId: null, numericClusterId: null,
      runType: 'discovery', nowMs: Date.parse('2026-11-20T12:00:00Z'), signal: null, isShardMode: true, numericShardIndex: 2, numericShardTotal: 4,
      cleanSeeds: ['linen lamp'], resolveRootPin: false, maxAge: 30, minRepinsGate: 20, minSavesGate: 0,
      funnel: { scrolled_pins: 12, matched_repins: 4, hydrated_pins: 4, verified_winners: 1, boards_scanned: 0, pages_scrolled: 1 },
      state: { dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0, snowballHopsExecuted: 0, runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null },
      surfacesExecuted: ['pin_serp_capsules'], surfaceDiagnostics: {}, discoveredTrends: [], freshBoardsDiscovered: [], verifiedQualified: [],
      discardedInMemoryCount: 0, autoWatchlistedCount: 0, alreadyPersisted: true, onProgress: null, onAutoPromotePins: null,
      persistedSummary: { qualifiedCount: 1, goldenPinsCount: 1, rookieCreatorsCount: 0, netNewPinsCount: 1, creatorTrackedEnrolledCount: 0, autoWatchlistedCount: 0, autoPromotedCount: 0, keywordsCompleted: 1, keywordsRemaining: 0 },
      ...extra
    });

    const shardSql = createMockSql(() => []);
    await finalizeHarvestPipeline(baseCtx(shardSql));
    const shardUpd = shardSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.match(shardUpd.sql, /status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END/i);
    assert.match(shardUpd.sql, /COALESCE\(surfaces_used, '\[\]'::jsonb\) @>/i);
    assert.match(shardUpd.sql, /AND status IN \('queued', 'running', 'cancelled'\)/i);
    assert.match(shardUpd.sql, /NOT IN \('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled'\)/i);

    const directSql = createMockSql(() => []);
    await finalizeHarvestPipeline(baseCtx(directSql, { isShardMode: false }));
    const directUpd = directSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.match(directUpd.sql, /surfaces_used IS NOT DISTINCT FROM/i);
    assert.match(directUpd.sql, /WHERE status IN \('queued', 'running', 'waiting_for_serp'\)\s+AND id =/i);

    const failSql = createMockSql(() => []);
    await recordHarvestPipelineFailure(new Error('boom'), {
      sql: failSql, wid: 1, runRowId: 505, isShardMode: false, numericShardIndex: 0, numericShardTotal: 1,
      signal: null, surfacesExecuted: ['pin_serp_capsules'], router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) }, funnel: { scrolled_pins: 0 }
    });
    assert.match(failSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql)).sql, /surfaces_used IS NOT DISTINCT FROM/i);

    const fallbackSql = createMockSql(() => []);
    await persistShardPartialTimeoutFallback(fallbackSql, { runRowId: 505, workspaceId: 1, workerIndex: 1, workerTotal: 4, keywordsTotal: 4, keywordsCompleted: 2, keywordsRemaining: 2, nowMs: Date.parse('2026-11-20T12:00:00Z') });
    const fbUpd = fallbackSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.equal(/surfaces_used\s*=/i.test(fbUpd.sql), false);
    assert.match(fbUpd.sql, /status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END/i);
    assert.match(fbUpd.sql, /NOT IN \('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled'\)/i);

    const termSql = createMockSql((q) => (/FROM newborn_runs/i.test(q) ? [{ id: 88, workspace_id: 1, status: 'completed', shards_total: 2, telemetry: {} }] : []));
    const termRes = await runNewbornFleetWorker({ sql: termSql, parsedArgs: { mode: 'db_run', runId: 88, workerIndex: 0, workerTotal: 2 } });
    assert.deepEqual([termRes.skipped, termRes.reason, termSql.calls.some((c) => /UPDATE newborn_runs/i.test(c.sql))], [true, 'run_already_terminal', false]);

    const doneShardSql = createMockSql((q) => (/FROM newborn_runs/i.test(q) ? [{ id: 89, workspace_id: 1, status: 'running', shards_total: 2, telemetry: { shards: { '1': { status: 'completed' } } } }] : []));
    const doneShardRes = await runNewbornFleetWorker({ sql: doneShardSql, parsedArgs: { mode: 'db_run', runId: 89, workerIndex: 1, workerTotal: 2 } });
    assert.deepEqual([doneShardRes.skipped, doneShardRes.reason, doneShardSql.calls.some((c) => /UPDATE newborn_runs/i.test(c.sql))], [true, 'shard_already_finished', false]);
  });
});

describe('238.3 — L4 Cache, Null-Workspace Bypass, Single-Query List & 5-Mutator Invalidation', () => {
  it('enforces L4 cache hit/isolation, null-workspace bypass, enqueue uncached check, and COUNT(*) OVER() list + route invalidation', async () => {
    clearNewbornInflightRunsForTest();
    invalidateWorkspaceCaches(null);
    const statusByRun = { 401: 'running', 402: 'running', 601: 'partial' };
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/COUNT\(\*\)\s+OVER\(\)::int AS _total_count/i.test(q)) {
        return Number(vals[vals.length - 1] || 0) > 0 ? [] : [{ id: 901, workspace_id: 1, run_type: 'discovery', status: 'completed', execution_mode: 'fleet', started_at: '2026-11-20T12:00:00Z', _total_count: 12 }];
      }
      if (/SELECT COUNT\(\*\)::int AS total\s+FROM newborn_runs/i.test(q)) return [{ total: 12 }];
      if (/FROM newborn_runs/i.test(q) && /FOR UPDATE/i.test(q)) return [{ id: 601, workspace_id: 1, folder_id: null, cluster_id: null, run_type: 'discovery', status: statusByRun[601], cancel_requested_at: null, shards_total: 2, shards_completed: 1, shards_failed: 0, progress_stage: 'partial', progress_detail: 'paused', progress_pct: 100, completed_at: '2026-11-20T12:00:00Z', started_at: '2026-11-20T11:00:00Z', telemetry: { resume_attempt: 0 } }];
      if (/FROM newborn_run_work_items/i.test(q)) return [{ pending_count: 2 }];
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'queued'/i.test(q)) { statusByRun[601] = 'queued'; return [{ id: 601, workspace_id: 1, status: 'queued', execution_mode: 'fleet' }]; }
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'cancelled'/i.test(q)) { statusByRun[Number(vals[0])] = 'cancelled'; return []; }
      if (/SELECT id, status(?:, workspace_id)?\s+FROM newborn_runs/i.test(q)) return [{ id: 901, status: 'completed', workspace_id: 1 }];
      if (/SELECT nr\.id\s+FROM newborn_runs nr/i.test(q) || /DELETE FROM newborn_runs/i.test(q)) return [{ id: 901 }];
      if (/FROM newborn_runs/i.test(q)) {
        const [id, wid] = [Number(vals[0]), Number(vals[1] || (Number(vals[0]) === 402 ? 2 : 1))];
        if ((id === 401 && wid !== 1) || (id === 402 && wid !== 2)) return [];
        return [{ id, workspace_id: wid, run_type: 'discovery', status: statusByRun[id] || 'running', execution_mode: 'fleet', progress_pct: 40, started_at: '2026-11-20T12:00:00Z' }];
      }
      return [];
    });

    const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      let nullFetchCount = 0;
      for (let i = 0; i < 3; i++) await getCachedNewbornRun(sql, { runId: 401, workspaceId: null, lite: true }, async () => ({ id: 401, n: ++nullFetchCount }));
      assert.equal(nullFetchCount, 3, 'getCachedNewbornRun must skip caching when workspaceId === null');

      const pre401 = sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length;
      for (let i = 0; i < 6; i++) assert.equal((await getNewbornRunById(sql, 401, { lite: true, workspaceId: 1, allowReadCache: true }))?.status, 'running');
      assert.equal(sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length, pre401 + 1);
      await getNewbornRunById(sql, 402, { lite: true, workspaceId: 2, allowReadCache: true });
      await cancelNewbornRun(sql, 401, { workspaceId: 1 });
      assert.equal((await getNewbornRunById(sql, 401, { lite: true, workspaceId: 1, allowReadCache: true }))?.status, 'cancelled');
      const preWs2 = sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length;
      assert.deepEqual([(await getNewbornRunById(sql, 402, { lite: true, workspaceId: 2, allowReadCache: true }))?.status, sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length], ['running', preWs2]);

      const dedupeKey = buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['cedar bowl'], workerIndex: 0, workerTotal: 1 });
      inflightNewbornRuns.set(dedupeKey, { runId: 808, run: { id: 808, status: 'running' }, pending: false, startedAt: Date.now() });
      let fail808 = false;
      const concSql = createMockSql((q) => {
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, pin_graph_rules: {} }];
        if (/FROM newborn_runs/i.test(q)) { if (fail808) throw Object.assign(new Error('live db failure'), { code: '57P01' }); return [{ id: 808, workspace_id: 1, status: 'running', execution_mode: 'fleet' }]; }
        return [];
      });
      await getNewbornRunById(concSql, 808, { workspaceId: 1, allowReadCache: true });
      fail808 = true;
      await assert.rejects(() => enqueueNewbornRun(concSql, { workspaceId: 1, seedQueries: ['cedar bowl'] }), /live db failure/i);

      for (let i = 0; i < 5; i++) {
        const res = await app.inject({ method: 'GET', url: '/api/newborn/runs?limit=10&offset=0', headers: AUTH_WS(1) });
        assert.deepEqual([res.statusCode, res.json().total, '_total_count' in res.json().runs[0]], [200, 12, false]);
      }
      assert.equal(sql.calls.filter((c) => /COUNT\(\*\)\s+OVER\(\)/i.test(c.sql)).length, 1);
      await app.inject({ method: 'GET', url: '/api/newborn/runs?limit=10&offset=0&refresh=1', headers: AUTH_WS(1) });
      assert.equal(sql.calls.filter((c) => /COUNT\(\*\)\s+OVER\(\)/i.test(c.sql)).length, 2);
      const emptyPage = await listNewbornRuns(sql, { workspaceId: 1, limit: 10, offset: 20, allowReadCache: false });
      assert.deepEqual([emptyPage.runs.length, emptyPage.total], [0, 12]);

      for (const delFn of [
        () => deleteNewbornRun(sql, 901, { workspaceId: 1 }),
        () => deleteNewbornRunsBulk(sql, [901], { workspaceId: 1 }),
        () => clearFailedAndEmptyNewbornRuns(sql, { workspaceId: 1 })
      ]) {
        await listNewbornRuns(sql, { workspaceId: 1, limit: 10, offset: 0, allowReadCache: true });
        const before = sql.calls.filter((c) => /COUNT\(\*\)\s+OVER\(\)/i.test(c.sql)).length;
        await delFn();
        await listNewbornRuns(sql, { workspaceId: 1, limit: 10, offset: 0, allowReadCache: true });
        assert.equal(sql.calls.filter((c) => /COUNT\(\*\)\s+OVER\(\)/i.test(c.sql)).length, before + 1);
      }

      assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/runs/601?lite=1', headers: AUTH_WS(1) })).json().run.status, 'partial');
      const resumeRes = await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), () => app.inject({ method: 'POST', url: '/api/newborn/runs/601/resume', headers: AUTH_WS(1), payload: '{}' }));
      assert.deepEqual([resumeRes.statusCode, (await app.inject({ method: 'GET', url: '/api/newborn/runs/601?lite=1', headers: AUTH_WS(1) })).json().run.status], [202, 'queued']);
    } finally {
      await app.close();
      clearNewbornInflightRunsForTest();
      invalidateWorkspaceCaches(null);
    }
  });

  it('invalidates L4 cache inside ALL 5 service mutators (incl. dispatch-failure rollbacks & post-tx commit)', async () => {
    clearNewbornInflightRunsForTest();
    invalidateWorkspaceCaches(null);
    const ghEnv = { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' };
    const statusMap = { 511: 'queued', 512: 'partial', 513: 'running', 514: 'running', 515: 'waiting_for_serp', 516: 'queued', 517: 'queued' };
    let [failRollbackTx, allowReap513] = [false, false];
    const sql = createMockSql((q, vals) => {
      if (/WITH target_stale AS/i.test(q)) {
        if (!allowReap513) return [];
        statusMap[513] = 'failed';
        return [{ id: 513, prev_status: 'running', workspace_id: 1, folder_id: null, chained_after_intake_batch_id: null }];
      }
      if (/COUNT\(\*\)\s+OVER\(\)/i.test(q)) return [{ id: 511, workspace_id: Number(vals[0] || 1), status: statusMap[511], execution_mode: 'fleet', _total_count: 1 }];
      if (/FROM newborn_runs/i.test(q) && /FOR UPDATE/i.test(q)) return [{ id: 512, workspace_id: 1, folder_id: null, cluster_id: null, run_type: 'discovery', status: statusMap[512], cancel_requested_at: null, shards_total: 2, shards_completed: 1, shards_failed: 0, progress_stage: 'partial', progress_detail: 'p', progress_pct: 80, completed_at: '2026-11-20T12:00:00Z', started_at: '2026-11-20T11:00:00Z', telemetry: { resume_attempt: 0 } }];
      if (/FROM newborn_run_work_items/i.test(q)) return [{ pending_count: 1 }];
      if (/active_fleet_run_count|waiting_for_serp_run_count/i.test(q)) return [{ active_fleet_run_count: 0, waiting_for_serp_run_count: 0 }];
      if (/INSERT INTO newborn_runs/i.test(q)) { statusMap[511] = 'queued'; return [{ id: 511, workspace_id: 1, status: 'queued', execution_mode: 'fleet' }]; }
      if (/UPDATE newborn_runs/i.test(q) && /Overnight Train/i.test(q) && /RETURNING id;/i.test(q)) { statusMap[515] = 'waiting_for_serp_deferred'; return [{ id: 515 }]; }
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'partial'/i.test(q)) { statusMap[512] = 'partial'; return []; }
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'queued'/i.test(q) && /chained_after_intake_batch_id/i.test(q)) { statusMap[515] = 'queued'; return [{ id: 515, workspace_id: 1, folder_id: null, cluster_id: null, shards_total: 1 }]; }
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'queued'/i.test(q)) { statusMap[512] = 'queued'; return [{ id: 512, workspace_id: 1, status: 'queued', execution_mode: 'fleet' }]; }
      if (/UPDATE newborn_runs/i.test(q) && /SET\s+status = 'failed'/i.test(q)) {
        const hitId = vals.find((v) => statusMap[Number(v)] !== undefined);
        if (hitId) statusMap[Number(hitId)] = 'failed';
        return [];
      }
      if (/DELETE FROM newborn_runs/i.test(q)) { if (failRollbackTx) throw new Error('tx abort'); delete statusMap[517]; return []; }
      if (/FROM newborn_runs/i.test(q)) {
        const id = Number(vals[0]);
        return statusMap[id] ? [{ id, workspace_id: id === 514 ? 2 : 1, status: statusMap[id], execution_mode: 'fleet' }] : [];
      }
      return [];
    });

    const readCached = async (id, wid = 1) => (await getNewbornRunById(sql, id, { lite: true, workspaceId: wid, allowReadCache: true }))?.status ?? null;
    try {
      // 1) createFleetBackedNewbornRun: dispatch-failure 'failed' write evicts cached 'queued' even on early return
      await listNewbornRuns(sql, { workspaceId: 1, limit: 10, offset: 0, allowReadCache: true });
      const listBeforeCreate = sql.calls.filter((c) => /COUNT\(\*\)\s+OVER\(\)/i.test(c.sql)).length;
      const failCreate = await withMockedGlobalFetch(
        async () => { assert.equal(await readCached(511, 1), 'queued'); return makeJsonRes({ message: 'gh down' }, 502); },
        () => createFleetBackedNewbornRun(sql, { workspaceId: 1, seedQueries: ['linen'], env: ghEnv, wsSettings: {}, cookiePoolSummary: { total: 0, healthy: 0 } })
      );
      assert.deepEqual([failCreate.ok, await readCached(511, 1)], [false, 'failed']);
      await listNewbornRuns(sql, { workspaceId: 1, limit: 10, offset: 0, allowReadCache: true });
      assert.equal(sql.calls.filter((c) => /COUNT\(\*\)\s+OVER\(\)/i.test(c.sql)).length, listBeforeCreate + 1);

      // 2) resumePartialNewbornRun: dispatch-failure rollback queued -> partial evicts L4 cache
      assert.equal(await readCached(512, 1), 'partial');
      const failResume = await withMockedGlobalFetch(
        async () => { assert.equal(await readCached(512, 1), 'queued'); return makeJsonRes({ message: 'gh 502' }, 502); },
        () => resumePartialNewbornRun(sql, 512, { workspaceId: 1, env: ghEnv })
      );
      assert.deepEqual([failResume.ok, failResume.rolled_back_to_partial, await readCached(512, 1)], [false, true, 'partial']);

      // 3) reapStaleNewbornRuns: evicts reaped ws1 run & leaves ws2 warm
      assert.deepEqual([await readCached(513, 1), await readCached(514, 2)], ['running', 'running']);
      allowReap513 = true;
      assert.equal((await reapStaleNewbornRuns(sql, { workspaceId: 1 })).reapedCount, 1);
      assert.equal(await readCached(513, 1), 'failed');
      const beforeWs2 = sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length;
      assert.deepEqual([await readCached(514, 2), sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length], ['running', beforeWs2]);

      // 4) chained-newborn-handoff: defer mark + handoff claim + dispatch-failure 'failed' write
      assert.equal(await readCached(515, 1), 'waiting_for_serp');
      await markChainedNewbornDeferredForOvernight({ sql, workspaceId: 1, intakeBatchId: 'batch-1' });
      assert.equal(await readCached(515, 1), 'waiting_for_serp_deferred');
      await handoffChainedNewbornRunIfWaiting({
        sql, env: ghEnv, workspaceId: 1, intakeBatchId: 'batch-1',
        dispatchWorkflowFn: async () => { assert.equal(await readCached(515, 1), 'queued'); return { ok: false, status: 502, error: 'dispatch err' }; }
      });
      assert.equal(await readCached(515, 1), 'failed');

      // 5) intake-rollback + intake-rollback-tx (strictly after tx commit!)
      assert.equal(await readCached(516, 1), 'queued');
      await markFailedNewbornRun(sql, { workspaceId: 1, newbornRunId: 516, failureMessage: 'failed dispatch' });
      assert.equal(await readCached(516, 1), 'failed');
      assert.equal(await readCached(517, 1), 'queued');
      failRollbackTx = true;
      assert.equal((await rollbackSurgicalIntakeBatch(sql, { batchDelta: { workspaceId: 1, batchId: 'b1' }, failedNewbornRunId: 517 })).rolled_back, false);
      const readsBeforeAbort = sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length;
      assert.deepEqual([await readCached(517, 1), sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length], ['queued', readsBeforeAbort]);
      failRollbackTx = false;
      assert.equal((await rollbackSurgicalIntakeBatch(sql, { batchDelta: { workspaceId: 1, batchId: 'b1' }, failedNewbornRunId: 517 })).rolled_back, true);
      assert.equal(await readCached(517, 1), null);
    } finally {
      invalidateNewbornRunCache(null, null);
      invalidateWorkspaceCaches(null);
    }
  });
});

describe('238.4 — UI Polling State Machine (Backoff, Visibility, Run-Switch, Null-Run Cleanup, Cancel Reset)', () => {
  it('handles backoff, document.hidden pause/resume, in-flight 101->202 switch, null-run 303 cleanup, and progress/cancel backoff reset', async () => {
    assert.equal(/\b(?:x-html|innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/i.test(getNewbornClientHuntsJs()), false);
    const runState = { id: 77, status: 'running', progress_stage: 'harvesting', progress_pct: 25, shards_completed: 0 };
    let [pollFetchCount, fetch101Signal, resolve101, fetch202Count] = [0, null, null, 0];
    const { rig, app, activePollTimer, stats } = setupNewbornUiRig(async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/api/newborn/runs/77/cancel')) return makeJsonRes({ success: true, status: 'running', cancel_requested_at: '2026-11-20T12:05:00Z' });
      if (u.includes('/api/newborn/runs/77')) { pollFetchCount += 1; return makeJsonRes({ success: true, run: { ...runState } }); }
      if (u.includes('/api/newborn/runs/101')) { fetch101Signal = opts.signal || null; return await new Promise((resolve) => { resolve101 = resolve; }); }
      if (u.includes('/api/newborn/runs/202')) { fetch202Count += 1; return makeJsonRes({ success: true, run: { id: 202, status: 'running', progress_pct: 12 } }); }
      if (u.includes('/api/newborn/runs/303')) return makeJsonRes({ success: true, run: null });
      return makeJsonRes({ success: true, runs: [], total: 0, candidates: [] });
    });

    app.startPollingRun(77);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([pollFetchCount, stats.visAdded, activePollTimer()?.ms], [1, 1, 2500]);
    for (const expectedDelay of [5000, 10000, 10000]) { activePollTimer().fn(); await new Promise((r) => setImmediate(r)); assert.equal(activePollTimer()?.ms, expectedDelay); }

    runState.progress_pct = 55;
    runState.shards_completed = 1;
    activePollTimer().fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(activePollTimer()?.ms, 2500);

    for (const d of [5000, 10000]) { activePollTimer().fn(); await new Promise((r) => setImmediate(r)); assert.equal(activePollTimer()?.ms, d); }
    await app.cancelActiveRun();
    assert.deepEqual([app._pollBackoffStep, activePollTimer()?.ms], [0, 2500]);

    rig.doc.hidden = true;
    rig.doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(app.pollTimerId, null);
    const hiddenBefore = pollFetchCount;
    await app.pollRunOnce(77);
    assert.equal(pollFetchCount, hiddenBefore);
    rig.doc.hidden = false;
    rig.doc.dispatchEvent({ type: 'visibilitychange' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([pollFetchCount, activePollTimer()?.ms], [hiddenBefore + 1, 2500]);

    runState.status = 'completed';
    activePollTimer().fn();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([app.isPollingRun, app.pollTimerId, stats.visRemoved], [false, null, stats.visAdded]);

    // In-flight run-switch 101 -> 202 + stale 101 resolution guard
    app.activeRun = { id: 101, status: 'running', progress_pct: 5 };
    app.startPollingRun(101);
    await new Promise((r) => setImmediate(r));
    assert.ok(fetch101Signal && !fetch101Signal.aborted);
    app.activeRun = { id: 202, status: 'queued', progress_pct: 2 };
    app.startPollingRun(202);
    assert.equal(fetch101Signal.aborted, true);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([fetch202Count, app.activeRun.id, app.isPollingRun], [1, 202, true]);
    resolve101(makeJsonRes({ success: true, run: { id: 101, status: 'completed', progress_pct: 100 } }));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([app.activeRun.id, app.isPollingRun, app._pollTargetRunId], [202, true, 202]);

    // Null-run response (303): cleans up isPollingRun & visibilitychange listener (0 leaks)
    app.startPollingRun(303);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([app.isPollingRun, app._pollTargetRunId, app.pollTimerId, stats.visRemoved], [false, null, null, stats.visAdded]);
  });
});
