/**
 * tests/238-pr05-newborn-runs-write-cut.test.mjs
 *
 * PR-05 behavioral regression suite for:
 *  1. >95% `newborn_runs` DB write cut: live `inMemoryRunProgressCache` updates with zero 2.5s
 *     DB writes; strictly run-start INSERT, optional >= 30s stage-change checkpoint, and finalize.
 *  2. Redundant status / `surfaces_used` / finished-shard guards in `harvester-finalize.mjs`
 *     and `scripts/lib/newborn-fleet-worker.mjs`.
 *  3. >80% `newborn_runs` poll read cut: L4 read-cache on `getNewbornRunById` (`allowReadCache: true`)
 *     with strict `allowReadCache: false` in `enqueueNewbornRun`, single `COUNT(*) OVER()` query
 *     + L4 cache in `listNewbornRuns`, and UI `document.hidden` pause/resume + `2.5s->5s->10s` backoff.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { finalizeHarvestPipeline, recordHarvestPipelineFailure } from '../src/modules/newborn/harvester-finalize.mjs';
import { enqueueNewbornRun, getNewbornRunById, cancelNewbornRun } from '../src/modules/newborn/run-queue.mjs';
import {
  inflightNewbornRuns,
  inMemoryRunProgressCache,
  buildNewbornDedupeKey,
  clearNewbornInflightRunsForTest
} from '../src/modules/newborn/run-queue-state.mjs';
import { invalidateNewbornRunCache } from '../src/modules/newborn/run-read-cache.mjs';
import {
  listNewbornRuns,
  deleteNewbornRun,
  deleteNewbornRunsBulk,
  clearFailedAndEmptyNewbornRuns
} from '../src/modules/newborn/queries-runs.mjs';
import { normalizeNewbornSettings } from '../src/modules/newborn/settings-defaults.mjs';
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

function makeBaseDirectHarvestSql(runId = 701) {
  return createMockSql((q) => {
    if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, newborn_settings: {}, pin_graph_rules: {}, updated_at: null }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: runId, workspace_id: 1, status: 'running', started_at: '2026-11-20T12:00:00Z' }];
    return [];
  });
}

function makeDirectHarvestFetch(pagesCount = 6, onSearchPage = null) {
  let pageNum = 0;
  return createMockFetchRouter([
    { match: /InterestResource\/get/i, json: { resource_response: { data: null } } },
    {
      match: /BaseSearchResource\/get/i,
      handler: () => {
        pageNum += 1;
        if (typeof onSearchPage === 'function') onSearchPage(pageNum);
        const results = Array.from({ length: 25 }, (_, i) => ({
          id: String(910000000000 + pageNum * 100 + i), title: `Cozy Lamp ${pageNum}-${i}`, repin_count: 80
        }));
        return makeJsonRes({ resource_response: { data: { results }, bookmark: pageNum < pagesCount ? `bm_${pageNum + 1}` : '-end-' } });
      }
    },
    {
      match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
      handler: (url) => {
        const ids = (new URL(String(url)).searchParams.get('pin_ids') || '').split(',').filter(Boolean);
        return makeJsonRes({
          status: 'success',
          data: ids.map((id) => ({ id, title: `Lamp ${id}`, repin_count: 90, aggregated_pin_data: { aggregated_stats: { saves: 120 } }, pinner: { username: 'creator1', follower_count: 100, pin_count: 10 } }))
        });
      }
    },
    {
      match: /PinResource\/get/i,
      json: { resource_response: { data: { id: '910000000100', created_at: 'Wed, 18 Nov 2026 12:00:00 +0000', repin_count: 90, aggregated_pin_data: { aggregated_stats: { saves: 120 } } } } }
    }
  ]);
}

describe('238.1 — >95% newborn_runs DB Write Cut & Live inMemoryRunProgressCache', () => {
  it('eliminates 2.5s DB progress writes on direct runs, keeps inMemoryRunProgressCache live, and persists only on >=30s stage change + finalize', async () => {
    clearNewbornInflightRunsForTest();
    invalidateWorkspaceCaches(null);
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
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

    try {
      // A. Short run (<30s, 8 pages = 24s) -> 0 intermediate DB UPDATEs, live progress events fire
      let shortClock = nowMs;
      const shortSql = makeBaseDirectHarvestSql(701);
      const shortEvents = [];
      const shortRes = await executeNewbornHarvestPipeline(shortSql, {
        seedQueries: ['cozy lamp'], workspaceId: 1, nowMs, wallClockNow: () => shortClock, rawCookieOverride: '',
        routerOptions: { fetchImpl: makeDirectHarvestFetch(8, () => { shortClock += 3_000; }), dispatcher: null },
        settingsOverrides: makeOverrides(8, 200), onProgress: (ev) => shortEvents.push(ev)
      });
      assert.equal(shortRes.ok, true);
      assert.ok(shortEvents.length >= 6);
      assert.equal(shortSql.calls.filter((c) => /INSERT INTO newborn_runs/i.test(c.sql)).length, 1);
      const shortUpdates = shortSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql));
      assert.equal(shortUpdates.length, 1, `Short run (<30s) must perform ONLY 1 terminal UPDATE, got ${shortUpdates.length}`);
      assert.match(shortUpdates[0].sql, /completed_at\s*=\s*NOW\(\)/i);

      // B. Long run (20 same-stage pages over 70s, then pretriaging at >=30s) -> 0 same-stage writes, 1 stage-change checkpoint + 1 finalize
      let longClock = nowMs;
      const longSql = makeBaseDirectHarvestSql(702);
      const longEvents = [];
      await executeNewbornHarvestPipeline(longSql, {
        seedQueries: ['cozy lamp'], workspaceId: 1, nowMs, wallClockNow: () => longClock, rawCookieOverride: '',
        routerOptions: { fetchImpl: makeDirectHarvestFetch(20, () => { longClock += 3_500; }), dispatcher: null },
        settingsOverrides: makeOverrides(20, 500), onProgress: (ev) => longEvents.push(ev)
      });
      const longUpdates = longSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql));
      const intermediate = longUpdates.filter((c) => !/completed_at\s*=\s*NOW\(\)/i.test(c.sql));
      const terminal = longUpdates.filter((c) => /completed_at\s*=\s*NOW\(\)/i.test(c.sql));
      assert.ok(longEvents.length >= 20);
      assert.equal(intermediate.length, 1, `Expected strictly 1 >=30s stage-change checkpoint across 20+ ticks, got ${intermediate.length}`);
      assert.match(intermediate[0].sql, /AND status IN \('queued', 'running'\)/i);
      assert.match(intermediate[0].sql, /AND progress_stage IS DISTINCT FROM/i);
      assert.equal(intermediate[0].values[0], 'pretriaging');
      assert.equal(terminal.length, 1);

      // C. Enqueued direct run keeps inMemoryRunProgressCache live and skips redundant finally DB sweep
      const queueSql = makeBaseDirectHarvestSql(703);
      const enq = await enqueueNewbornRun(queueSql, {
        workspaceId: 1, seedQueries: ['cozy lamp'],
        routerOptions: { fetchImpl: makeDirectHarvestFetch(2), dispatcher: null },
        settingsOverrides: makeOverrides(2, 50)
      });
      assert.equal(enq.queued, true);
      for (let i = 0; i < 40; i++) {
        if (inMemoryRunProgressCache.get(703)?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(inMemoryRunProgressCache.get(703)?.status, 'completed');
      const queueUpdates = queueSql.calls.filter((c) => /UPDATE newborn_runs/i.test(c.sql));
      assert.equal(queueUpdates.length, 1, `Enqueued direct run must skip redundant finally sweep, got ${queueUpdates.length}`);
    } finally {
      clearNewbornInflightRunsForTest();
      invalidateWorkspaceCaches(null);
    }
  });
});

describe('238.2 — Redundant Status / surfaces_used / Finished-Shard Guards', () => {
  it('guards surfaces_used, status, and finished shards in harvester-finalize and newborn-fleet-worker', async () => {
    const baseCtx = (sql, extra = {}) => ({
      sql, router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) },
      settings: normalizeNewbornSettings({}), wsSettings: { pin_graph_rules: {} }, folderPinGraphRules: {},
      wid: 1, runRowId: 505, numericFolderId: null, numericClusterId: null, runType: 'discovery',
      nowMs: Date.parse('2026-11-20T12:00:00Z'), signal: null, isShardMode: true, numericShardIndex: 2, numericShardTotal: 4,
      cleanSeeds: ['linen lamp'], resolveRootPin: false, maxAge: 30, minRepinsGate: 20, minSavesGate: 0,
      funnel: { scrolled_pins: 12, matched_repins: 4, hydrated_pins: 4, verified_winners: 1, boards_scanned: 0, pages_scrolled: 1 },
      state: { dbPreHydratedCount: 0, dismissedSkippedCount: 0, alreadyKnownSkippedCount: 0, snowballHopsExecuted: 0, runIdeaPage: null, cancelledTriggered: false, salvageTriggered: false, stopReason: null },
      surfacesExecuted: ['pin_serp_capsules'], surfaceDiagnostics: {}, discoveredTrends: [], freshBoardsDiscovered: [],
      verifiedQualified: [], discardedInMemoryCount: 0, autoWatchlistedCount: 0, alreadyPersisted: true,
      persistedSummary: { qualifiedCount: 1, goldenPinsCount: 1, rookieCreatorsCount: 0, netNewPinsCount: 1, creatorTrackedEnrolledCount: 0, autoWatchlistedCount: 0, autoPromotedCount: 0, keywordsCompleted: 1, keywordsRemaining: 0 },
      onProgress: null, onAutoPromotePins: null, ...extra
    });

    const shardSql = createMockSql(() => []);
    await finalizeHarvestPipeline(baseCtx(shardSql));
    const shardUpd = shardSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.ok(shardUpd);
    assert.match(shardUpd.sql, /status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END/i);
    assert.match(shardUpd.sql, /COALESCE\(surfaces_used, '\[\]'::jsonb\) @>/i);
    assert.match(shardUpd.sql, /AND status IN \('queued', 'running', 'cancelled'\)/i);
    assert.match(shardUpd.sql, /NOT IN \('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled'\)/i);

    const directSql = createMockSql(() => []);
    await finalizeHarvestPipeline(baseCtx(directSql, { isShardMode: false }));
    const directUpd = directSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.ok(directUpd);
    assert.match(directUpd.sql, /surfaces_used IS NOT DISTINCT FROM/i);
    assert.match(directUpd.sql, /WHERE status IN \('queued', 'running', 'waiting_for_serp'\)\s+AND id =/i);

    const failSql = createMockSql(() => []);
    await recordHarvestPipelineFailure(new Error('boom'), {
      sql: failSql, wid: 1, runRowId: 505, isShardMode: false, numericShardIndex: 0, numericShardTotal: 1,
      signal: null, surfacesExecuted: ['pin_serp_capsules'],
      router: { effectiveMode: 'guest', getRedactedTelemetry: () => ({}) }, funnel: { scrolled_pins: 0 }
    });
    const failUpd = failSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.ok(failUpd);
    assert.match(failUpd.sql, /surfaces_used IS NOT DISTINCT FROM/i);
    assert.match(failUpd.sql, /WHERE status IN \('queued', 'running', 'waiting_for_serp'\)\s+AND id =/i);

    const fallbackSql = createMockSql(() => []);
    await persistShardPartialTimeoutFallback(fallbackSql, {
      runRowId: 505, workspaceId: 1, workerIndex: 1, workerTotal: 4,
      keywordsTotal: 4, keywordsCompleted: 2, keywordsRemaining: 2, nowMs: Date.parse('2026-11-20T12:00:00Z')
    });
    const fbUpd = fallbackSql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql));
    assert.ok(fbUpd);
    assert.equal(/surfaces_used\s*=/i.test(fbUpd.sql), false);
    assert.match(fbUpd.sql, /status = CASE WHEN status = 'queued' AND cancel_requested_at IS NULL THEN 'running' ELSE status END/i);
    assert.match(fbUpd.sql, /AND status IN \('queued', 'running', 'cancelled'\)/i);
    assert.match(fbUpd.sql, /NOT IN \('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled'\)/i);

    const termSql = createMockSql((q) => (/FROM newborn_runs/i.test(q) ? [{ id: 88, workspace_id: 1, status: 'completed', shards_total: 2, telemetry: {} }] : []));
    const termRes = await runNewbornFleetWorker({ sql: termSql, parsedArgs: { mode: 'db_run', runId: 88, workerIndex: 0, workerTotal: 2 } });
    assert.deepEqual([termRes.skipped, termRes.reason], [true, 'run_already_terminal']);
    assert.equal(termSql.calls.some((c) => /UPDATE newborn_runs/i.test(c.sql)), false);

    const doneShardSql = createMockSql((q) => (/FROM newborn_runs/i.test(q)
      ? [{ id: 89, workspace_id: 1, status: 'running', shards_total: 2, telemetry: { shards: { '1': { status: 'completed' } } } }]
      : []));
    const doneShardRes = await runNewbornFleetWorker({ sql: doneShardSql, parsedArgs: { mode: 'db_run', runId: 89, workerIndex: 1, workerTotal: 2 } });
    assert.deepEqual([doneShardRes.skipped, doneShardRes.reason], [true, 'shard_already_finished']);
    assert.equal(doneShardSql.calls.some((c) => /UPDATE newborn_runs/i.test(c.sql)), false);
  });
});

describe('238.3 — >80% newborn_runs Poll Read Cut (L4 Cache, Single-Query COUNT(*) OVER(), Strict Write Bypass)', () => {
  it('caches getNewbornRunById when allowReadCache=true, keeps enqueueNewbornRun uncached, and invalidates on writes', async () => {
    clearNewbornInflightRunsForTest();
    invalidateWorkspaceCaches(null);
    const statusByRun = { 401: 'running', 402: 'running' };
    const sql = createMockSql((q, vals) => {
      if (/FROM newborn_runs/i.test(q) && /SELECT\s+id,\s*workspace_id,\s*run_type,\s*status,\s*execution_mode/i.test(q)) {
        const id = Number(vals[0]);
        const wid = Number(vals[1] || (id === 402 ? 2 : 1));
        if ((id === 401 && wid !== 1) || (id === 402 && wid !== 2)) return [];
        return [{ id, workspace_id: wid, run_type: 'discovery', status: statusByRun[id], execution_mode: 'fleet', progress_pct: 40, started_at: '2026-11-20T12:00:00Z' }];
      }
      if (/SELECT \* FROM newborn_runs/i.test(q)) {
        const id = Number(vals[0]);
        return [{ id, workspace_id: id === 402 ? 2 : 1, run_type: 'discovery', status: statusByRun[id], execution_mode: 'fleet' }];
      }
      if (/UPDATE newborn_runs/i.test(q) && /status = 'cancelled'/i.test(q)) { statusByRun[Number(vals[0])] = 'cancelled'; return []; }
      return [];
    });

    try {
      for (let i = 0; i < 10; i++) {
        assert.equal((await getNewbornRunById(sql, 401, { lite: true, workspaceId: 1, allowReadCache: true }))?.status, 'running');
      }
      assert.equal(sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length, 1);

      // Default allowReadCache=false bypasses L4 cache
      statusByRun[401] = 'completed';
      assert.equal((await getNewbornRunById(sql, 401, { lite: true, workspaceId: 1 }))?.status, 'completed');
      assert.equal(sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length, 2);

      // Multi-workspace isolation + cancelNewbornRun invalidation
      statusByRun[401] = 'running';
      invalidateNewbornRunCache(401, 1);
      await getNewbornRunById(sql, 401, { lite: true, workspaceId: 1, allowReadCache: true });
      await getNewbornRunById(sql, 402, { lite: true, workspaceId: 2, allowReadCache: true });
      await cancelNewbornRun(sql, 401, { workspaceId: 1 });
      assert.equal((await getNewbornRunById(sql, 401, { lite: true, workspaceId: 1, allowReadCache: true }))?.status, 'cancelled');
      const preWs2Reads = sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length;
      assert.equal((await getNewbornRunById(sql, 402, { lite: true, workspaceId: 2, allowReadCache: true }))?.status, 'running');
      assert.equal(sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length, preWs2Reads);

      // Strict concurrency invariant (tests/36): enqueueNewbornRun ignores warm L4 cache (allowReadCache: false)
      const dedupeKey = buildNewbornDedupeKey('discovery', { workspaceId: 1, seedQueries: ['cedar bowl'], workerIndex: 0, workerTotal: 1 });
      inflightNewbornRuns.set(dedupeKey, { runId: 808, run: { id: 808, status: 'running' }, pending: false, startedAt: Date.now() });
      let fail808 = false;
      const concSql = createMockSql((q) => {
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, pin_graph_rules: {} }];
        if (/FROM newborn_runs/i.test(q)) {
          if (fail808) throw Object.assign(new Error('live db failure'), { code: '57P01' });
          return [{ id: 808, workspace_id: 1, status: 'running', execution_mode: 'fleet' }];
        }
        return [];
      });
      await getNewbornRunById(concSql, 808, { allowReadCache: true });
      fail808 = true;
      await assert.rejects(() => enqueueNewbornRun(concSql, { workspaceId: 1, seedQueries: ['cedar bowl'] }), /live db failure/i);
    } finally {
      clearNewbornInflightRunsForTest();
      invalidateWorkspaceCaches(null);
    }
  });

  it('merges listNewbornRuns + count into 1 COUNT(*) OVER() query with L4 cache, offset>0 fallback & route invalidation', async () => {
    invalidateWorkspaceCaches(null);
    let runStatus = 'partial';
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }];
      if (/COUNT\(\*\)\s+OVER\(\)::int AS _total_count/i.test(q)) {
        const off = Number(vals[vals.length - 1] || 0);
        return off > 0 ? [] : [{ id: 901, workspace_id: 1, run_type: 'discovery', status: 'completed', execution_mode: 'fleet', started_at: '2026-11-20T12:00:00Z', _total_count: 12 }];
      }
      if (/SELECT COUNT\(\*\)::int AS total\s+FROM newborn_runs/i.test(q)) return [{ total: 12 }];
      if (/FROM newborn_runs/i.test(q) && /FOR UPDATE/i.test(q)) {
        return [{ id: 601, workspace_id: 1, folder_id: null, cluster_id: null, run_type: 'discovery', status: runStatus, cancel_requested_at: null, shards_total: 2, shards_completed: 1, shards_failed: 0, progress_stage: 'partial', progress_detail: 'paused', progress_pct: 100, completed_at: '2026-11-20T12:00:00Z', started_at: '2026-11-20T11:00:00Z', telemetry: { resume_attempt: 0 } }];
      }
      if (/FROM newborn_run_work_items/i.test(q)) return [{ pending_count: 2 }];
      if (/UPDATE newborn_runs/i.test(q) && /status = 'queued'/i.test(q)) { runStatus = 'queued'; return [{ id: 601, workspace_id: 1, status: 'queued', execution_mode: 'fleet' }]; }
      if (/SELECT id, status, workspace_id\s+FROM newborn_runs/i.test(q)) return [{ id: 901, status: 'completed', workspace_id: 1 }];
      if (/SELECT id, status\s+FROM newborn_runs/i.test(q)) return [{ id: 901, status: 'completed' }];
      if (/SELECT nr\.id\s+FROM newborn_runs nr/i.test(q)) return [{ id: 901 }];
      if (/DELETE FROM newborn_runs/i.test(q)) return [{ id: 901 }];
      if (/FROM newborn_runs/i.test(q)) return [{ id: 601, workspace_id: 1, run_type: 'discovery', status: runStatus, execution_mode: 'fleet', progress_pct: runStatus === 'queued' ? 5 : 100 }];
      return [];
    });

    const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await app.inject({ method: 'GET', url: '/api/newborn/runs?limit=10&offset=0', headers: AUTH_WS(1) });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.deepEqual([body.total, body.runs.length, '_total_count' in body.runs[0]], [12, 1, false]);
      }
      assert.equal(sql.calls.filter((c) => /FROM newborn_runs/i.test(c.sql)).length, 1);

      assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/runs?limit=10&offset=0&refresh=1', headers: AUTH_WS(1) })).statusCode, 200);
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

      // GET /api/newborn/runs/:id?lite=1 L4 cache + POST /resume immediate eviction
      const preRunReads = sql.calls.filter((c) => /WHERE id =/i.test(c.sql) && /FROM newborn_runs/i.test(c.sql)).length;
      for (let i = 0; i < 6; i++) {
        const r = await app.inject({ method: 'GET', url: '/api/newborn/runs/601?lite=1', headers: AUTH_WS(1) });
        assert.deepEqual([r.statusCode, r.json().run.status], [200, 'partial']);
      }
      assert.equal(sql.calls.filter((c) => /WHERE id =/i.test(c.sql) && /FROM newborn_runs/i.test(c.sql)).length, preRunReads + 1);
      const resumeRes = await withMockedGlobalFetch(
        async () => new Response(null, { status: 204 }),
        () => app.inject({ method: 'POST', url: '/api/newborn/runs/601/resume', headers: AUTH_WS(1), payload: '{}' })
      );
      assert.equal(resumeRes.statusCode, 202);
      const postResume = await app.inject({ method: 'GET', url: '/api/newborn/runs/601?lite=1', headers: AUTH_WS(1) });
      assert.deepEqual([postResume.statusCode, postResume.json().run.status], [200, 'queued']);
    } finally {
      await app.close();
      invalidateWorkspaceCaches(null);
    }
  });
});

describe('238.4 — UI document.hidden Pause/Resume & 2.5s -> 5s -> 10s Polling Backoff', () => {
  it('backs off 2500 -> 5000 -> 10000ms, pauses when document.hidden=true, resumes on visibilitychange, and leaks 0 listeners', async () => {
    assert.equal(/\b(?:x-html|innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/i.test(getNewbornClientHuntsJs()), false);
    let pollFetchCount = 0;
    let currentRunStatus = 'running';
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: `${getClientJsAsset('catalogs').code}\n${getClientJsAsset('newborn').code}`,
      factoryExpr: "newbornStudioApp('', 'results')",
      pathname: '/discover',
      fetchImpl: async (url) => {
        if (String(url).includes('/api/newborn/runs/77')) {
          pollFetchCount += 1;
          return makeJsonRes({ success: true, run: { id: 77, status: currentRunStatus, progress_pct: 25 } });
        }
        return makeJsonRes({ success: true, runs: [], total: 0, candidates: [] });
      }
    });

    const scheduledTimers = [];
    let [nextTimerId, clearedCount, visAdded, visRemoved] = [1, 0, 0, 0];
    const [origAdd, origRemove] = [rig.doc.addEventListener, rig.doc.removeEventListener];
    rig.doc.hidden = false;
    rig.doc.addEventListener = (ev, fn) => { if (ev === 'visibilitychange') visAdded += 1; return origAdd(ev, fn); };
    rig.doc.removeEventListener = (ev, fn) => { if (ev === 'visibilitychange') visRemoved += 1; return origRemove(ev, fn); };
    rig.ctx.setTimeout = (fn, ms) => { const id = nextTimerId++; scheduledTimers.push({ id, fn, ms, cleared: false }); return id; };
    rig.ctx.clearTimeout = (id) => { const e = scheduledTimers.find((t) => t.id === id); if (e && !e.cleared) { e.cleared = true; clearedCount += 1; } };

    const app = rig.appInstance;
    app.startPollingRun(77);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([pollFetchCount, visAdded, scheduledTimers[scheduledTimers.length - 1].ms], [1, 1, 2500]);

    for (const expectedDelay of [5000, 10000, 10000]) {
      scheduledTimers[scheduledTimers.length - 1].fn();
      await new Promise((r) => setImmediate(r));
      assert.equal(scheduledTimers[scheduledTimers.length - 1].ms, expectedDelay);
    }
    assert.equal(pollFetchCount, 4);

    // Hide tab -> timer cleared, 0 fetches while hidden
    rig.doc.hidden = true;
    rig.doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(app.pollTimerId, null);
    assert.ok(clearedCount >= 1);
    const hiddenBefore = pollFetchCount;
    await app.pollRunOnce(77);
    assert.equal(pollFetchCount, hiddenBefore);

    // Visible again -> resumes immediately & resets backoff to 2500ms
    rig.doc.hidden = false;
    rig.doc.dispatchEvent({ type: 'visibilitychange' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([pollFetchCount, scheduledTimers[scheduledTimers.length - 1].ms], [hiddenBefore + 1, 2500]);

    // Terminal status detaches listener cleanly (0 leaks)
    currentRunStatus = 'completed';
    scheduledTimers[scheduledTimers.length - 1].fn();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual([app.isPollingRun, app.pollTimerId, visRemoved], [false, null, visAdded]);

    // startPollingRun while hidden fires 0 fetches & stopPollingRun detaches listener
    rig.doc.hidden = true;
    const preHiddenStart = pollFetchCount;
    currentRunStatus = 'running';
    app.startPollingRun(77);
    assert.deepEqual([pollFetchCount, app.pollTimerId], [preHiddenStart, null]);
    app.stopPollingRun();
    assert.equal(visRemoved, visAdded);
  });
});
