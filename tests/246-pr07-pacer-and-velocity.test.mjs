/**
 * tests/246-pr07-pacer-and-velocity.test.mjs
 *
 * PR-07 Wave 1 Track 1 Behavioral & Child-Process Invariant Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. P0-1: `cookie-fleet-pacer.mjs` keeps cooldown timer ref'd in standalone Node child process
 *     with 0 other open handles (never silently exits code 0) while preserving `< 50ms` AbortSignal exit.
 *  2. P0-2: `keyword-velocity-mode-a.mjs` exits 0 when 100% of pins are cleanly Pidgets-429-deferred,
 *     while preserving `process.exitCode = 1` on genuine hard 0-enrichment failures and `phase1aTotalFailureA`.
 *  3. P1-1: Split-lane hydrated `missing_structural_dna` pins pre-fetch live Pidgets saves and merge them
 *     when Deep returns DNA without saves, let Deep live saves win when present, keep Pidgets purity on 429,
 *     never fabricate saves, and keep unhydrated stubs out of Pidgets while stamping `hydration_attempted_utc`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCooldownWaitCoordinator } from '../src/modules/workspaces/cookie-fleet-pacer.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { shouldFailVelocitySliceExit } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import {
  evaluateHydrationGuard,
  isSplitLaneDeepPidgetsCandidate,
  buildUnifiedSyncList
} from '../scripts/lib/keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const PACER_MODULE_URL = pathToFileURL(path.resolve(REPO_ROOT, 'src/modules/workspaces/cookie-fleet-pacer.mjs')).href;

const resetTransport = () => {
  resetAllPinterestCircuitBreakers();
  globalPinterestAimdController.reset();
};

const makeHydratedMissingDnaPin = (pinId, extra = {}) => ({
  pin_id: pinId,
  keyword_id: 11,
  rank_position: 1,
  is_hydrated: true,
  save_count: 200,
  repin_count: 30,
  created_at_pinterest: '2026-10-01T00:00:00.000Z',
  creation_method: 'pin_resource',
  visual_annotations: [],
  last_scraped_at: '2026-12-24T01:00:00.000Z',
  metadata: {},
  ...extra
});

const makeCompletePidgetsPin = (pinId, extra = {}) => ({
  pin_id: pinId,
  keyword_id: 11,
  rank_position: 2,
  is_hydrated: true,
  save_count: 150,
  repin_count: 20,
  created_at_pinterest: '2026-10-01T00:00:00.000Z',
  creation_method: 'pin_resource',
  visual_annotations: ['Oak Desk'],
  last_scraped_at: '2026-12-24T01:00:00.000Z',
  metadata: { deep_dna_checked_at: '2026-12-20T00:00:00.000Z' },
  ...extra
});

const makeUnhydratedStubPin = (pinId, extra = {}) => ({
  pin_id: pinId,
  keyword_id: 11,
  rank_position: 3,
  is_hydrated: false,
  save_count: null,
  repin_count: null,
  created_at_pinterest: null,
  creation_method: 'unhydrated_stub',
  visual_annotations: [],
  last_scraped_at: null,
  metadata: {},
  ...extra
});

describe('246.1 [P0-1] Cooldown Timer Stays Refd (No Silent Early Exit) & Clean <50ms AbortSignal Exit', () => {
  it('keeps a standalone Node process alive with 0 other open handles until cooldown finishes and exits cleanly on abort', async () => {
    const completeScript = `
      import { createCooldownWaitCoordinator } from ${JSON.stringify(PACER_MODULE_URL)};
      const coord = createCooldownWaitCoordinator({ maxCumulativeWaitMs: 600000 });
      const t0 = performance.now();
      const res = await coord.waitForCooldown({ waitMs: 220, requestedCapMs: 5000, targetUntilMs: Date.now() + 220 });
      console.log('COMPLETED:' + res.ok + ':' + res.waitedMs + ':' + Math.round(performance.now() - t0));
    `;
    const tSpawn0 = performance.now();
    const completedProc = spawnSync(process.execPath, ['--input-type=module', '-e', completeScript], {
      encoding: 'utf8',
      timeout: 5000
    });
    const completedWallMs = performance.now() - tSpawn0;
    assert.equal(completedProc.error, undefined);
    assert.equal(completedProc.status, 0, `stderr: ${completedProc.stderr}`);
    const matchComplete = completedProc.stdout.trim().match(/^COMPLETED:true:220:(\d+)$/);
    assert.ok(matchComplete, `Expected COMPLETED marker, got stdout=${JSON.stringify(completedProc.stdout)} stderr=${JSON.stringify(completedProc.stderr)}`);
    assert.ok(Number(matchComplete[1]) >= 180, `Child waited only ${matchComplete[1]}ms (expected >=180ms)`);
    assert.ok(completedWallMs >= 180, `Wall elapsed too short (${completedWallMs}ms), indicating silent early exit`);

    // Spawned AbortSignal child: cancels a 10s ref'd timer in <50ms and exits cleanly without hanging Node
    const abortScript = `
      import { createCooldownWaitCoordinator } from ${JSON.stringify(PACER_MODULE_URL)};
      const coord = createCooldownWaitCoordinator({ maxCumulativeWaitMs: 600000 });
      const ac = new AbortController();
      let tAbort = 0;
      setTimeout(() => { tAbort = performance.now(); ac.abort(new Error('cancel_cooldown')); }, 25);
      const res = await coord.waitForCooldown({ waitMs: 10000, requestedCapMs: 20000, targetUntilMs: Date.now() + 10000, signal: ac.signal });
      console.log('ABORTED:' + res.aborted + ':' + res.ok + ':' + Math.round(performance.now() - tAbort));
    `;
    const tAbortSpawn0 = performance.now();
    const abortedProc = spawnSync(process.execPath, ['--input-type=module', '-e', abortScript], {
      encoding: 'utf8',
      timeout: 5000
    });
    const abortWallMs = performance.now() - tAbortSpawn0;
    assert.equal(abortedProc.error, undefined);
    assert.equal(abortedProc.status, 0, `stderr: ${abortedProc.stderr}`);
    const matchAbort = abortedProc.stdout.trim().match(/^ABORTED:true:false:(\d+)$/);
    assert.ok(matchAbort, `Expected ABORTED marker, got stdout=${JSON.stringify(abortedProc.stdout)} stderr=${JSON.stringify(abortedProc.stderr)}`);
    assert.ok(Number(matchAbort[1]) < 50, `Expected <50ms abort latency inside child, got ${matchAbort[1]}ms`);
    assert.ok(abortWallMs < 3000, `Child hung instead of clearing ref'd 10s timer (took ${abortWallMs}ms)`);

    // In-process coalesced abort: cancelling waiter A keeps waiter B alive; cancelling both settles <50ms
    const coord = createCooldownWaitCoordinator({ maxCumulativeWaitMs: 600_000 });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const targetUntil = Date.now() + 5000;
    const p1 = coord.waitForCooldown({ waitMs: 5000, requestedCapMs: 10000, targetUntilMs: targetUntil, signal: ac1.signal });
    const p2 = coord.waitForCooldown({ waitMs: 5000, requestedCapMs: 10000, targetUntilMs: targetUntil, signal: ac2.signal });
    const t1 = performance.now();
    ac1.abort();
    const r1 = await p1;
    assert.ok(performance.now() - t1 < 50);
    assert.deepEqual([r1.ok, r1.aborted], [false, true]);
    const t2 = performance.now();
    ac2.abort();
    const r2 = await p2;
    assert.ok(performance.now() - t2 < 50);
    assert.deepEqual([r2.ok, r2.aborted, coord.cumulativeWaitMs], [false, true, 0]);
  });
});

describe('246.2 [P0-2] Mode A Exit Code — 100% Pidgets 429 Deferral vs Hard 0-Enrichment & Phase 1A Failure', () => {
  it('exits 0 on 100% Pidgets 429 deferral, sets exitCode=1 on genuine hard 0-enrichment, and preserves exitCode=1 on phase1aTotalFailureA', async () => {
    const prevExitCode = process.exitCode;
    const origWarn = console.warn;
    const origErr = console.error;
    const origLog = console.log;
    try {
      console.warn = () => {};
      console.error = () => {};

      const makeQueueMockSql = (pins, extraHandler = () => []) => {
        let seededRows = [];
        let seededDone = false;
        let claimedOnce = false;
        const byId = new Map(pins.map((p) => [p.pin_id, p]));
        return createMockSql((q, vals) => {
          if (/FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return seededDone ? [{ status: 'seeded', lease_expired: false }] : [];
          if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) return [{ batch_id: 999, lease_token: vals[5] }];
          if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 999 }];
          if (/INSERT INTO public\.phase1b_work_batches[\s\S]*jsonb_to_recordset/i.test(q)) {
            const raw = vals[4]?.value ?? vals[4];
            seededRows = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
            return [];
          }
          if (/SET status = 'seeded'/i.test(q)) { seededDone = true; return []; }
          if (/UPDATE public\.phase1b_work_batches\s+SET\s+(?:status = '(?:completed|failed)'|pin_ids =|lease_until =)/i.test(q)) return [{ batch_id: 1 }];
          if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q)) {
            if (claimedOnce || seededRows.length === 0) return [];
            claimedOnce = true;
            const allSeededPinIds = seededRows.flatMap((r) => (Array.isArray(r.pin_ids) ? r.pin_ids : []));
            return [{ batch_id: 1, run_key: vals[0], batch_no: 0, priority_tier: seededRows[0].priority_tier, pin_ids: allSeededPinIds, lease_token: vals[2], attempt_count: 1, requeue_count: 0 }];
          }
          if (/FROM universal_master_pins ump/i.test(q) && /WHERE ump\.pin_id = ANY/i.test(q)) {
            const ids = vals.find(Array.isArray) || [];
            return ids.map((id) => byId.get(id)).filter(Boolean);
          }
          if (/FROM keyword_serp_positions ksp/i.test(q)) return pins;
          return extraHandler(q, vals);
        });
      };

      // Case A: 100% Pidgets 429 deferral -> enrichedList.length === 0, transientDeferredCount === 3 -> exitCode MUST stay 0
      resetTransport();
      process.exitCode = 0;
      const deferredPins = [
        makeCompletePidgetsPin('971000000001'),
        makeCompletePidgetsPin('971000000002'),
        makeCompletePidgetsPin('971000000003')
      ];
      const deferSql = makeQueueMockSql(deferredPins);
      const logsA = [];
      console.log = (...a) => logsA.push(a.join(' '));
      await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600' } }),
        () => runGlobalKeywordSweepMode({
          sql: deferSql,
          cfg: {
            fleetPhase: 'phase1b',
            workerIndex: 0,
            workerTotal: 1,
            hasExplicitAllKeywordIdsEnv: true,
            velocityKeywordIdsInput: [11],
            workspaceIdInput: 2,
            enableSerpHarvest: false,
            maxCatalogInspect: 0,
            manifestKey: 'daily-pulse:keyword_sweep:all:1700000246:p02'
          }
        })
      );
      assert.equal(process.exitCode, 0, '100% Pidgets-429-deferred shard must exit 0 for clean bounded resume');
      assert.ok(logsA.some((l) => /\[pidgets-deferred:\s*3\]/.test(l)), 'Expected [pidgets-deferred: 3] in Mode A summary');
      assert.ok(
        deferSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql) && /transient_deferred_count/i.test(c.sql)),
        'Expected transient_deferred_count manifest stamp on 100% Pidgets deferral'
      );

      // Case B: Genuine hard 0-enrichment failure (0 deferrals, non-transient invalid_pin_id 400) -> exitCode MUST be 1
      resetTransport();
      process.exitCode = 0;
      const hardFailSql = makeQueueMockSql([makeUnhydratedStubPin('bad')]);
      const logsB = [];
      console.log = (...a) => logsB.push(a.join(' '));
      await withMockedGlobalFetch(
        async () => new Response('Bad Request', { status: 400 }),
        () => runGlobalKeywordSweepMode({
          sql: hardFailSql,
          cfg: {
            fleetPhase: 'phase1b',
            workerIndex: 0,
            workerTotal: 1,
            hasExplicitAllKeywordIdsEnv: true,
            velocityKeywordIdsInput: [11],
            workspaceIdInput: 2,
            enableSerpHarvest: false,
            maxCatalogInspect: 0,
            manifestKey: 'daily-pulse:keyword_sweep:all:1700000246:p02b'
          }
        })
      );
      assert.equal(process.exitCode, 1, 'Genuine 0-enrichment with 0 transient deferrals must still set process.exitCode = 1');
      assert.equal(logsB.some((l) => /\[pidgets-deferred:/i.test(l)), false, 'Hard 0-enrichment must have 0 transient deferrals');
      assert.equal(
        hardFailSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql) && /transient_deferred_count/i.test(c.sql)),
        false,
        'Hard 0-enrichment must NOT stamp transient_deferred_count'
      );

      // Case C: phase1aTotalFailureA === true MUST still set process.exitCode = 1 even if Phase 1B defers 100% via Pidgets 429
      resetTransport();
      process.exitCode = 0;
      const phase1aFailSql = makeQueueMockSql([makeCompletePidgetsPin('973000000001')], (q, vals) => {
        if (/FROM tracked_keywords tk/i.test(q) && /tk\.id = ANY/i.test(q)) {
          return vals[vals.length - 1].map((id) => ({ id, keyword: `kw_${id}`, target_pin_count: 5, metadata: {} }));
        }
        if (/crawl_lease_token/i.test(q) && /RETURNING/i.test(q)) return [{ id: Number(vals[1]) }];
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 5, extraction_targets: {} }];
        return [];
      });
      await withMockedGlobalFetch(async (url) => {
        const s = String(url);
        if (s.includes('widgets.pinterest.com')) {
          return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600' } });
        }
        return okJson({ resource_response: { bookmark: '-end-', data: { results: [] } } });
      }, () => runGlobalKeywordSweepMode({
        sql: phase1aFailSql,
        cfg: {
          fleetPhase: 'all',
          workerIndex: 0,
          workerTotal: 1,
          hasExplicitKeywordIdsEnv: true,
          serpKeywordIdsInput: [701],
          hasExplicitAllKeywordIdsEnv: true,
          velocityKeywordIdsInput: [701],
          workspaceIdInput: 2,
          enableSerpHarvest: true,
          maxCatalogInspect: 0
        }
      }));
      assert.equal(process.exitCode, 1, 'phase1aTotalFailureA must still set process.exitCode = 1 even when Phase 1B defers cleanly');
    } finally {
      console.warn = origWarn;
      console.error = origErr;
      console.log = origLog;
      process.exitCode = prevExitCode;
      resetTransport();
    }
  });
});

describe('246.3 [P1-1] Split-Lane Deep-DNA Pins Merge Live Pidgets Saves Without Blocking DNA or Stubs', () => {
  it('merges live Pidgets saves into Deep DNA records when Deep omits saves, lets Deep saves win when present, and flushes daily metrics', async () => {
    const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
    const pinMerge = makeHydratedMissingDnaPin('981000000001');
    const pinDeepWins = makeHydratedMissingDnaPin('981000000002', { save_count: 250, repin_count: 40 });
    const pinStub = makeUnhydratedStubPin('981000000003');

    const guardMerge = evaluateHydrationGuard(pinMerge, nowMs);
    const guardStub = evaluateHydrationGuard(pinStub, nowMs);
    assert.deepEqual([guardMerge.lane, guardMerge.reason, isSplitLaneDeepPidgetsCandidate(pinMerge, guardMerge)], ['deep', 'missing_structural_dna', true]);
    assert.deepEqual([guardStub.lane, guardStub.reason, isSplitLaneDeepPidgetsCandidate(pinStub, guardStub)], ['deep', 'unhydrated_stub', false]);

    const seenPidgetsIds = [];
    const statsOut = {};
    const out = await inspectPinsConcurrently([pinMerge, pinDeepWins, pinStub], { id: 11, workspace_id: 2 }, 'SplitLane', {
      nowMs,
      targetUtcDate: '2026-12-26',
      skipJitter: true,
      statsOut,
      batchPidgetsFn: async (ids) => {
        seenPidgetsIds.push(...ids);
        return new Map([
          ['981000000001', {
            pin_id: '981000000001', saves: 315, save_count: 315, has_explicit_saves: true,
            repins: 44, repin_count: 44, has_explicit_repins: true, is_missing: false, is_transient_error: false
          }],
          ['981000000002', {
            pin_id: '981000000002', saves: 290, save_count: 290, has_explicit_saves: true,
            repins: 48, repin_count: 48, has_explicit_repins: true, is_missing: false, is_transient_error: false
          }]
        ]);
      },
      fetchPinHybridFn: async (pid) => {
        if (pid === '981000000001') {
          return {
            ok: true, status: 200, pinResourceChecked: true,
            pin: { pin_id: pid, title: 'DNA No Saves', annotations: ['Oak Desk', 'Warm Minimal'], created_at_pinterest: '2026-10-01T00:00:00.000Z' }
          };
        }
        if (pid === '981000000002') {
          return {
            ok: true, status: 200, pinResourceChecked: true,
            pin: {
              pin_id: pid, title: 'DNA With Saves', saves: 340, save_count: 340, has_explicit_saves: true,
              repins: 55, repin_count: 55, has_explicit_repins: true, annotations: ['Walnut Chair'], created_at_pinterest: '2026-10-01T00:00:00.000Z'
            }
          };
        }
        return { ok: true, status: 200, pinResourceChecked: true, pin: { pin_id: pid, title: 'Unhydratable Stub' } };
      }
    });

    assert.deepEqual(seenPidgetsIds.sort(), ['981000000001', '981000000002'], 'Hydrated missing_structural_dna pins must enter Pidgets; unhydrated stubs must NOT');

    const recMerge = out.find((r) => r.pin_id === '981000000001');
    assert.deepEqual(
      [recMerge.was_live_scraped, recMerge.save_count, recMerge.has_explicit_saves, recMerge.repin_count, recMerge.has_explicit_repins, recMerge.is_hydrated, recMerge.enrichment_lane],
      [true, 315, true, 44, true, true, 'deep']
    );
    assert.deepEqual(recMerge.visual_annotations, ['Oak Desk', 'Warm Minimal']);
    assert.ok(recMerge.extra_meta?.deep_dna_checked_at && Number.isFinite(Date.parse(recMerge.extra_meta.deep_dna_checked_at)));
    assert.equal(recMerge.extra_meta?.hydration_attempted_utc, undefined);

    const recDeepWins = out.find((r) => r.pin_id === '981000000002');
    assert.deepEqual(
      [recDeepWins.was_live_scraped, recDeepWins.save_count, recDeepWins.repin_count, recDeepWins.is_hydrated],
      [true, 340, 55, true]
    );
    assert.deepEqual(recDeepWins.visual_annotations, ['Walnut Chair']);
    assert.ok(recDeepWins.extra_meta?.deep_dna_checked_at);

    const recStub = out.find((r) => r.pin_id === '981000000003');
    assert.deepEqual(
      [recStub.was_live_scraped, recStub.save_count, recStub.scrape_failed, recStub.extra_meta?.hydration_attempted_utc, statsOut.stampedStubCount],
      [false, null, true, '2026-12-26', 1]
    );

    // Downstream flush verification: split-lane merged record carries was_live_scraped=true into ingestPinsBatch & hub update
    const syncList = buildUnifiedSyncList([pinMerge], [recMerge], 11);
    assert.deepEqual([syncList[0].was_live_scraped, syncList[0].save_count, syncList[0].has_explicit_saves, syncList[0].is_hydrated], [true, 315, true, true]);
    const flushSql = createMockSql(() => []);
    await flushToUnifiedPostgres(syncList, { id: 11, workspace_id: 2 }, null, { sql: flushSql, workspaceId: 2 });
    assert.ok(flushSql.calls.some((c) => /INSERT INTO pins_daily_metrics/i.test(c.sql)));
    assert.ok(flushSql.calls.some((c) => /UPDATE keyword_serp_positions ksp/i.test(c.sql)));
  });

  it('preserves strict Pidgets purity on 429, never blocks Deep DNA, never fabricates saves, and keeps 404 tombstones authoritative', async () => {
    const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
    const pinPurePidgets = makeCompletePidgetsPin('982000000001');
    const pinSplit429 = makeHydratedMissingDnaPin('982000000002', { save_count: 200, repin_count: 30 });
    const deepVisited = [];
    const stats429 = {};
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const out429 = await inspectPinsConcurrently([pinPurePidgets, pinSplit429], { id: 11 }, 'Purity429', {
        nowMs,
        skipJitter: true,
        statsOut: stats429,
        batchPidgetsFn: async () => { throw Object.assign(new Error('HTTP 429'), { status: 429 }); },
        fetchPinHybridFn: async (pid) => {
          deepVisited.push(pid);
          return { ok: true, status: 200, pinResourceChecked: true, pin: { pin_id: pid, title: 'DNA Only', annotations: ['Linen'] } };
        }
      });
      assert.deepEqual(deepVisited, ['982000000002'], 'Pure Pidgets pin must NOT fall back to Deep on 429; split-lane pin MUST still run Deep DNA');
      assert.equal(stats429.pidgetsTransientSkipCount, 1);
      assert.equal(out429.length, 1);
      assert.deepEqual(
        [out429[0].pin_id, out429[0].was_live_scraped, out429[0].has_explicit_saves, out429[0].save_count],
        ['982000000002', false, false, 200],
        'Must never fabricate saves when Pidgets fails transiently and Deep omits saves'
      );
      assert.ok(out429[0].extra_meta?.deep_dna_checked_at);
    } finally {
      console.warn = origWarn;
    }

    // Collapsed Pidgets saves rejected cleanly; Deep confirmed 404 tombstone overrides valid Pidgets
    const pinCollapse = makeHydratedMissingDnaPin('982000000003', { save_count: 500, repin_count: 60 });
    const pinDead = makeHydratedMissingDnaPin('982000000004', { save_count: 500, repin_count: 60 });
    const outGuards = await inspectPinsConcurrently([pinCollapse, pinDead], { id: 11 }, 'GuardCheck', {
      nowMs,
      skipJitter: true,
      batchPidgetsFn: async () => new Map([
        ['982000000003', { pin_id: '982000000003', saves: 50, save_count: 50, has_explicit_saves: true, repins: 62, repin_count: 62, has_explicit_repins: true, is_missing: false, is_transient_error: false }],
        ['982000000004', { pin_id: '982000000004', saves: 520, save_count: 520, has_explicit_saves: true, repins: 65, repin_count: 65, has_explicit_repins: true, is_missing: false, is_transient_error: false }]
      ]),
      fetchPinHybridFn: async (pid) => (pid === '982000000003'
        ? { ok: true, status: 200, pinResourceChecked: true, pin: { pin_id: pid, title: 'DNA', annotations: ['Brass'] } }
        : { ok: false, status: 404, confirmed_deleted: true, pin: null })
    });
    const recCollapse = outGuards.find((r) => r.pin_id === '982000000003');
    const recDead = outGuards.find((r) => r.pin_id === '982000000004');
    assert.deepEqual([recCollapse.was_live_scraped, recCollapse.save_count, recCollapse.repin_count], [false, 500, 62]);
    assert.deepEqual([recDead.is_deleted, recDead.was_live_scraped, recDead.save_count, recDead.is_hydrated, recDead.enrichment_lane], [true, false, null, false, 'deleted']);
  });

  it('unifies Mode A/B/C shard exit-code SSOT via shouldFailVelocitySliceExit', () => {
    assert.equal(shouldFailVelocitySliceExit({ assignedPinCount: 120, enrichedCount: 0, transientDeferredCount: 120 }), false);
    assert.equal(shouldFailVelocitySliceExit({ assignedPinCount: 120, enrichedCount: 0, softWallClockHit: true }), false);
    assert.equal(shouldFailVelocitySliceExit({ assignedPinCount: 120, enrichedCount: 0, transientDeferredCount: 0 }), true);
    assert.equal(shouldFailVelocitySliceExit({ phase1aFailed: true, assignedPinCount: 0, enrichedCount: 0 }), true);
    assert.equal(shouldFailVelocitySliceExit({ phase1aFailed: true, aborted: true }), false);
  });
});
