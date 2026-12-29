/**
 * tests/260-pr13-redteam-remediations.test.mjs
 *
 * Comprehensive Behavioral Regression Suite for ALL 25 PR #66 Red-Team Remediations
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  - 260.1 (P0-1, P0-4, P0-5, P0-6, P2-1): Zero-vortex `www` 429 & Pidgets 403 WAF exit, non-breaker backoff +
 *          peer-wait anti-orphaning, non-blocking `batch_no=-1` leader seeding + error release, crash-safe catch
 *          settlement, between-batch wall-clock stamp, and PID-free multi-worker ad-hoc `runKey`.
 *  - 260.2 (P1-1, P1-2, P1-3, P1-4, P1-7): Zero ghost requeueing (`deleted_404` & missing-from-UMP excluded from
 *          `remainingPinIds`), `shouldFailVelocitySliceExit` deleted vs hard-fail split, per-chunk lease heartbeat
 *          fencing, authoritative `consolidate` `queueSummary` reconciliation, `phase1b_seeded` scrub & primary error precedence.
 *  - 260.3 (P0-2, P1-5, P1-6, P2-2, P2-3): Unified 6-surface Due-Pin SQL Kernel (`WS1 === WSN` active-velocity guard
 *          across Stage 0/1B/Pass-2/Flush even when `wid=null & kwIds=[...]`), `cbp` `watchlist_daily_metrics_enabled` +
 *          creator guards, unscoped/targeted `countDueVelocityPins` parity, Tier-1 cap protection & Mode B `keyword_id`.
 *  - 260.4 (P0-3, P1-8, P1-9, P1-10..12, P2-4..7): Real-time `CircuitBreaker.getState(now)` expiry + expired-OPEN
 *          `recordFailure` re-trip, serial `HALF_OPEN` probe gate (`pin-pidgets` & `surface-pidgets-pretriage`),
 *          `Retry-After` vs `600s` breaker reconciliation + single-trip `/latest-pins`, header/input edge guards,
 *          Stage-4 circuit-open deferral + `--plan` profile, and Class-A ephemeral retention module split.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  globalPidgetsCircuitBreaker, globalPinterestCircuitBreaker, resetAllPinterestCircuitBreakers
} from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { extractRetryAfterHeader, isPinterestRateLimitedHeader } from '../src/core/pinterest/client-transport.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { createPidgetsDeadlineSignal, resolveOpenBreakerRetryAfterSec } from '../src/core/pinterest/pin-pidgets-cooldown.mjs';
import { fetchBoardPinsPidgets } from '../src/core/pinterest/creators-pidgets.mjs';
import { pretriageCandidatesWithPidgets } from '../src/modules/newborn/surface-pidgets-pretriage.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { buildPostgresClientOptions } from '../src/db/client-config.mjs';
import * as sharedRetMod from '../src/modules/system/retention-pruner-shared-queries.mjs';
import * as classAEphMod from '../src/modules/system/retention-pruner-class-a-ephemeral-queries.mjs';
import { runMaintenanceRetention } from '../scripts/maintenance-retention.mjs';
import { runWorkerForTest as runCreatorMetricsWorker } from '../scripts/creator-profile-metrics.mjs';
import { computeCreatorMetricsShardCount } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import {
  runPhase1BDynamicQueueWorker, cleanupPhase1BWorkBatchesForRun,
  ensurePhase1BWorkBatchesSeededForTest, renewPhase1BWorkBatchLeaseForTest
} from '../scripts/lib/phase1b-work-batches.mjs';
import { shouldFailVelocitySliceExit } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import {
  buildSerpDueSurfaceSql, buildCreatorTrackedDueSurfaceSql, buildCreatorBoardDueSurfaceSql, countDueVelocityPins
} from '../scripts/lib/keyword-velocity-due-sql.mjs';
import { discoverOrderedDueVelocityPins } from '../scripts/lib/phase1b-due-pins-sql.mjs';
import { hydratePhase1BChunkPins } from '../scripts/lib/keyword-velocity-hydrate.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { buildUnifiedSyncList } from '../scripts/lib/keyword-velocity-records.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const BreakerCtor = globalPidgetsCircuitBreaker.constructor;
const resetTransport = () => { resetAllPinterestCircuitBreakers(); globalPinterestAimdController.reset(); };
const makePin = (pinId, extra = {}) => ({
  pin_id: pinId, keyword_id: 11, rank_position: 1, is_hydrated: true, save_count: 140, repin_count: 20,
  created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
  visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-20T01:00:00.000Z', metadata: {}, ...extra
});

const BASE_CTX = Object.freeze({ is_global_fleet: true, id: null, workspace_id: 1 });
const BASE_RETRY = Object.freeze({ emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 });
const mkSeededQueueSql = (queue, umpRows, requeued, extra = null) => createMockSql((q, vals) => {
  if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return [{ status: 'seeded', lease_expired: false }];
  if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q)) { const n = queue.shift(); return n ? [{ ...n, lease_token: vals[2], attempt_count: n.attempt_count ?? 1 }] : []; }
  if (/FROM universal_master_pins ump/i.test(q)) return typeof umpRows === 'function' ? umpRows(vals) : umpRows;
  if (/SET pin_ids =/i.test(q) && /status = 'pending'/i.test(q)) {
    requeued?.push({ pinIds: vals[0], backoffMs: vals[1], lastError: vals[2], penalized: !/GREATEST\(0, attempt_count - 1\)/i.test(q) });
    return [{ batch_id: vals[3] }];
  }
  return extra ? extra(q, vals) : [];
});

describe('260.1 P0-1 / P0-4 / P0-5 / P0-6 / P2-1 — Queue Vortex, Non-Blocking Seeding, Crash Safety & Wall-Clock', () => {
  it('breaks immediately on www 429 & Pidgets 403 WAF, backs off/abandons 5xx spin, honors peer peek wait & prevents PID ad-hoc drift', async () => {
    resetTransport();
    const [origWarn, origLog, origErr] = [console.warn, console.log, console.error];
    console.warn = console.log = console.error = () => {};
    try {
      // P0-1a: www 429 on deep-fallback pin triggers workerIpBlocked -> backoffMs=0 & immediate exit (0 Queue Vortex)
      const unhydPin = makePin('960000000001', { is_hydrated: false, save_count: null, creation_method: 'unhydrated_stub', visual_annotations: [] });
      const b2Pin = makePin('960000000002');
      const queueA = [
        { batch_id: 11, run_key: 'rk-www', batch_no: 0, priority_tier: 1, pin_ids: [unhydPin.pin_id], requeue_count: 0 },
        { batch_id: 12, run_key: 'rk-www', batch_no: 1, priority_tier: 1, pin_ids: [b2Pin.pin_id], requeue_count: 0 }
      ];
      const requeuedA = [];
      const outWww = await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } }),
        () => runPhase1BDynamicQueueWorker({
          sql: mkSeededQueueSql(queueA, [unhydPin], requeuedA), mode: 'keyword_sweep',
          cfg: { manifestKey: 'rk-www', workerIndex: 0, workerTotal: 4 }, context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY,
          inspectOptions: { batchPidgetsFn: async () => Object.assign(new Map(), { ok: true, rateLimited: false }) }
        })
      );
      assert.deepEqual([outWww.batchesClaimed, queueA.length, requeuedA.length, requeuedA[0].backoffMs], [1, 1, 1, 0]);
      assert.match(requeuedA[0].lastError, /^www_(?:rate_limited|circuit_open)$/);

      // P0-1b: Pidgets 403 WAF + custom injected circuitBreaker -> exits immediately with pidgets_waf_403
      resetTransport();
      const customCb = new BreakerCtor({ host: 'pidgets', failureThreshold: 5, baseCooldownMs: 600_000, maxCooldownMs: 600_000, immediateTripOn429: true });
      let seenInjectedCb = null;
      const queueWaf = [
        { batch_id: 21, run_key: 'rk-waf', batch_no: 0, priority_tier: 1, pin_ids: [b2Pin.pin_id], requeue_count: 0 },
        { batch_id: 22, run_key: 'rk-waf', batch_no: 1, priority_tier: 1, pin_ids: [b2Pin.pin_id], requeue_count: 0 }
      ];
      const requeuedWaf = [];
      await runPhase1BDynamicQueueWorker({
        sql: mkSeededQueueSql(queueWaf, [b2Pin], requeuedWaf), mode: 'keyword_sweep',
        cfg: { manifestKey: 'rk-waf', workerIndex: 0, workerTotal: 4 }, context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY,
        inspectOptions: {
          circuitBreaker: customCb,
          batchPidgetsFn: async (_ids, opts) => {
            seenInjectedCb = opts?.circuitBreaker;
            return Object.assign(new Map([[b2Pin.pin_id, { is_transient_error: true, status: 403, rate_limited: false }]]), { ok: false, rateLimited: false });
          }
        }
      });
      assert.equal(seenInjectedCb, customCb);
      assert.deepEqual([queueWaf.length, requeuedWaf[0].lastError], [1, 'pidgets_waf_403']);
      assert.ok(requeuedWaf[0].backoffMs >= 5_000 && requeuedWaf[0].backoffMs <= 15_000, `Pidgets WAF 403 backoff must be 5_000..15_000ms, got ${requeuedWaf[0].backoffMs}`);

      // P0-1c: Non-breaker 5xx spin guard -> exponential backoff + peer-wait peek + abandonment after 2 zero-progress claims
      resetTransport();
      let [spinClaims, pendingAvailableAt] = [0, 0];
      const backoffs = [];
      const spinSql = createMockSql((q, vals) => {
        if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return [{ status: 'seeded', lease_expired: false }];
        if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q) && /wb\.status = 'pending'/i.test(q)) {
          const excl = Array.isArray(vals[1]) ? vals[1] : [];
          if (excl.includes(31) || Date.now() < pendingAvailableAt) return [];
          spinClaims += 1;
          return [{ batch_id: 31, run_key: vals[0], batch_no: 0, priority_tier: 1, pin_ids: [b2Pin.pin_id], requeue_count: spinClaims - 1, lease_token: Array.isArray(vals[1]) ? vals[3] : vals[2], attempt_count: 1 }];
        }
        if (/SELECT MIN\(available_at\) AS next_at/i.test(q)) return (Array.isArray(vals[1]) ? vals[1] : []).includes(31) ? [{ next_at: null }] : [{ next_at: new Date(pendingAvailableAt).toISOString() }];
        if (/FROM universal_master_pins ump/i.test(q)) return [b2Pin];
        if (/SET pin_ids =/i.test(q) && /status = 'pending'/i.test(q)) { backoffs.push(vals[1]); pendingAvailableAt = Date.now() + vals[1]; return [{ batch_id: vals[3] }]; }
        return [];
      });
      await runPhase1BDynamicQueueWorker({
        sql: spinSql, mode: 'keyword_sweep', cfg: { manifestKey: 'rk-spin', workerIndex: 0, workerTotal: 2, requeueBackoffMs: 15, localPeerGraceMs: 15, maxLocalNoProgressRetries: 2 },
        context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY,
        inspectOptions: { batchPidgetsFn: async () => Object.assign(new Map([[b2Pin.pin_id, { is_transient_error: true, status: 503 }]]), { ok: false, rateLimited: false }) }
      });
      assert.deepEqual([spinClaims, backoffs], [2, [15, 30]]);

      // P0-4: Leader error releases batch_no=-1 sentinel immediately so follower takes over cleanly
      let [failOnce, sentinelState] = [true, null];
      const errSeedSql = createMockSql((q, vals) => {
        if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return sentinelState ? [{ status: sentinelState.status, lease_expired: false }] : [];
        if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) { if (sentinelState) return []; sentinelState = { status: 'seeding', token: vals[5] }; return [{ batch_id: 77, lease_token: vals[5] }]; }
        if (/DELETE FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q)) { sentinelState = null; return []; }
        if (/FROM keyword_serp_positions ksp/i.test(q)) { if (failOnce) { failOnce = false; throw new Error('boom-seed'); } return [{ pin_id: '960000000010', is_displaced: false, best_rank: 1 }]; }
        if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 77 }];
        if (/SET status = 'seeded'/i.test(q)) { sentinelState = { status: 'seeded' }; return []; }
        return [];
      });
      await assert.rejects(() => ensurePhase1BWorkBatchesSeededForTest(errSeedSql, { runKey: 'rk-seed-err', mode: 'keyword_sweep', workspaceId: 1 }), /boom-seed/);
      assert.equal(sentinelState, null);
      const recovered = await ensurePhase1BWorkBatchesSeededForTest(errSeedSql, { runKey: 'rk-seed-err', mode: 'keyword_sweep', workspaceId: 1 });
      assert.deepEqual([recovered.seeded, recovered.pinCount], [true, 1]);

      // P2-NEW-1: Stale leader whose runInTx sees locked.length === 0 re-polls until successor transitions batch_no=-1 to seeded
      let [staleSentinel, lostLockObserved, postLossPolls, batchesReadyAtReturn, staleBatchInserts] = [null, false, 0, false, 0];
      const staleTakeoverSql = createMockSql((q, vals) => {
        if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) {
          if (lostLockObserved) {
            postLossPolls += 1;
            if (postLossPolls === 1) { staleSentinel = { status: 'seeded', token: null }; batchesReadyAtReturn = true; return [{ status: 'seeding', lease_expired: false }]; }
          }
          return staleSentinel ? [{ status: staleSentinel.status, lease_expired: false }] : [];
        }
        if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) { staleSentinel = { status: 'seeding', token: vals[5] }; return [{ batch_id: 88, lease_token: vals[5] }]; }
        if (/FROM keyword_serp_positions ksp/i.test(q)) { staleSentinel = { status: 'seeding', token: 'tok-w2' }; return [{ pin_id: '960000000011', is_displaced: false, best_rank: 1 }]; }
        if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) { lostLockObserved = vals[1] !== staleSentinel?.token; return lostLockObserved ? [] : [{ batch_id: 88 }]; }
        if (/FROM jsonb_to_recordset/i.test(q)) { staleBatchInserts += 1; return []; }
        return [];
      });
      const staleRes = await ensurePhase1BWorkBatchesSeededForTest(staleTakeoverSql, { runKey: 'rk-stale-leader', mode: 'keyword_sweep', workspaceId: 1, seedPollMs: 10 });
      assert.deepEqual([lostLockObserved, postLossPolls, batchesReadyAtReturn, staleBatchInserts], [true, 2, true, 0]);
      assert.deepEqual(staleRes, { seeded: false, alreadySeeded: true, pinCount: 0, batchCount: 0 });

      // P0-5: Mid-batch crash immediately settles batch instead of stranding claimed for 300s
      const crashRequeued = [];
      const crashSql = mkSeededQueueSql(
        [{ batch_id: 55, run_key: 'rk-crash', batch_no: 0, priority_tier: 1, pin_ids: [b2Pin.pin_id], requeue_count: 0, attempt_count: 1 }],
        () => { throw Object.assign(new Error('statement timeout'), { code: '57014' }); },
        crashRequeued
      );
      await assert.rejects(() => runPhase1BDynamicQueueWorker({
        sql: crashSql, mode: 'keyword_sweep', cfg: { manifestKey: 'rk-crash', workerIndex: 0, workerTotal: 2 },
        context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY
      }), /statement timeout/);
      assert.deepEqual([crashRequeued[0].lastError, crashRequeued[0].penalized], ['crash:57014', true]);

      // P0-6 + P2-1: Between-batch wall-clock stamps manifest + multi-worker ad-hoc runKey omits process.pid
      const capturedRunKeys = [];
      const wallSql = createMockSql(async (q, vals) => {
        if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) { capturedRunKeys.push(vals[0]); await new Promise((r) => setTimeout(r, 10)); return [{ status: 'seeded', lease_expired: false }]; }
        if (/BOOL_OR\(batch_no = -1/i.test(q)) return [{ has_seeded_sentinel: true, total_batches: 3, completed_batches: 1, unfinished_batches: 2, unfinished_pins: 40 }];
        return [];
      });
      const wallOut = await runPhase1BDynamicQueueWorker({
        sql: wallSql, mode: 'keyword_sweep', cfg: { manifestKey: 'rk-wall', workerIndex: 0, workerTotal: 2, softWallClockMs: 2 },
        context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY
      });
      assert.deepEqual([wallOut.softWallClockHit, wallOut.remainingCount], [true, 40]);
      assert.ok(wallSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql) && String(c.values[2] || '').includes('soft_wall_clock_hit')));

      const prevGh = process.env.GITHUB_RUN_ID;
      delete process.env.GITHUB_RUN_ID;
      try {
        capturedRunKeys.length = 0;
        await runPhase1BDynamicQueueWorker({
          sql: wallSql, mode: 'keyword_sweep', cfg: { manifestKey: '', workerIndex: 0, workerTotal: 4, targetUtcDate: '2026-12-29', softWallClockMs: 2 },
          context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY
        });
        assert.equal(capturedRunKeys[0], 'adhoc-p1b:keyword_sweep:w1:fall:kall:2026-12-29');
      } finally { if (prevGh !== undefined) process.env.GITHUB_RUN_ID = prevGh; }
    } finally { [console.warn, console.log, console.error] = [origWarn, origLog, origErr]; resetTransport(); }
  });
});

describe('260.2 P1-1 / P1-2 / P1-3 / P1-4 / P1-7 — Ghost Re-Queue, Lease Fencing, Consolidate & Error Precedence', () => {
  it('excludes deleted/missing pins from remainingPinIds, enforces lease fencing, reconciles consolidate queueSummary & preserves primary errors', async () => {
    resetTransport();
    const [origWarn, origLog, origErr] = [console.warn, console.log, console.error];
    console.warn = console.log = console.error = () => {};
    try {
      // P1-1: deleted_404 & missing-from-UMP pins excluded from remainingPinIds; deleted vs hard-fail exit split
      const delPin = makePin('961000000001', { pin_status: 'deleted_404', deleted_at: '2026-12-01T00:00:00.000Z' });
      const livePin = makePin('961000000003');
      const ghostRequeued = [];
      await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600' } }),
        () => runPhase1BDynamicQueueWorker({
          sql: mkSeededQueueSql([{ batch_id: 61, run_key: 'rk-ghost', batch_no: 0, priority_tier: 1, pin_ids: [delPin.pin_id, '961000000002', livePin.pin_id], requeue_count: 0 }], [delPin, livePin], ghostRequeued),
          mode: 'keyword_sweep', cfg: { manifestKey: 'rk-ghost', workerIndex: 0, workerTotal: 2 }, context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY
        })
      );
      assert.deepEqual(ghostRequeued[0].pinIds, [livePin.pin_id]);
      assert.equal(shouldFailVelocitySliceExit({ assignedPinCount: 2, enrichedCount: 0, terminalSkippedCount: 2 }), false);
      assert.equal(shouldFailVelocitySliceExit({ assignedPinCount: 2, enrichedCount: 0, terminalSkippedCount: 0, deadCount: 0 }), true);

      // P1-2: Stolen lease heartbeat returns false -> aborts flush, settlement & telemetry
      resetTransport();
      assert.equal(await renewPhase1BWorkBatchLeaseForTest(createMockSql(() => []), { batchId: 62, leaseToken: 'stale' }), false);
      const leaseSql = mkSeededQueueSql([{ batch_id: 62, run_key: 'rk-lease', batch_no: 0, priority_tier: 1, pin_ids: [livePin.pin_id], requeue_count: 0 }], [livePin], null);
      const leaseOut = await withMockedGlobalFetch(
        async () => okJson({ data: [{ id: livePin.pin_id, aggregated_pin_data: { aggregated_stats: { saves: 222 } } }] }),
        () => runPhase1BDynamicQueueWorker({
          sql: leaseSql, mode: 'keyword_sweep', cfg: { manifestKey: 'rk-lease', workerIndex: 0, workerTotal: 2, alwaysRenewBeforeFlush: true },
          context: BASE_CTX, workspaceId: 1, retryConfig: BASE_RETRY
        })
      );
      assert.deepEqual([leaseOut.batchesClaimed, leaseOut.enrichedCount, leaseOut.unifiedDbSynced], [0, 0, 0]);
      assert.equal(leaseSql.calls.some((c) => /INSERT INTO universal_master_pins|SET status = 'completed'/i.test(c.sql)), false);

      // P1-3 & P1-4: cleanup scrubs legacy phase1b_seeded; consolidate reconciles 100% peer rescue vs unfinished batches
      const scrubSql = createMockSql((q) => (/DELETE FROM public\.phase1b_work_batches/i.test(q) ? [{ batch_id: 1 }] : []));
      assert.equal(await cleanupPhase1BWorkBatchesForRun(scrubSql, 'rk-scrub'), 1);
      assert.ok(scrubSql.calls.some((c) => /payload - 'phase1b_seeded'/i.test(c.sql)));

      const mkConsSql = (manifestPayload, summaryRow, remaining) => createMockSql((q, vals) => {
        if (/FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_manifest') return [{ payload: manifestPayload }];
        if (/BOOL_OR\(batch_no = -1/i.test(q)) return [summaryRow];
        if (/AS remaining/i.test(q)) return [{ remaining }];
        return [];
      });
      const rescued = await runKeywordFleetConsolidate({
        sql: mkConsSql({ transient_deferred_count: 25, soft_wall_clock_hit: true, target_utc_date: '2026-12-29', velocity_keyword_ids: [1] }, { has_seeded_sentinel: true, total_batches: 4, completed_batches: 4, unfinished_batches: 0, unfinished_pins: 0 }, 12),
        env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'rk-rescued', STAGE1B_RESULT: 'success' }
      });
      assert.equal(rescued.resume.needs_resume, false);
      const unfin = await runKeywordFleetConsolidate({
        sql: mkConsSql({ transient_deferred_count: 0, soft_wall_clock_hit: false, target_utc_date: '2026-12-29', velocity_keyword_ids: [1] }, { has_seeded_sentinel: true, total_batches: 4, completed_batches: 2, unfinished_batches: 2, unfinished_pins: 18 }, 18),
        env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'rk-unfin', STAGE1B_RESULT: 'success' }
      });
      assert.equal(unfin.resume.needs_resume, true);

      // P1-7: Primary consolidate error is NEVER masked by secondary fatal PG cleanup error in finally
      const maskSql = createMockSql((q) => {
        if (/DELETE FROM public\.phase1b_work_batches/i.test(q)) throw Object.assign(new Error('secondary cleanup 42P01'), { code: '42P01' });
        if (/FROM tracked_keywords|FROM keyword_serp_positions|FROM pins_daily_metrics/i.test(q)) throw Object.assign(new Error('primary 42703'), { code: '42703' });
        return [];
      });
      await assert.rejects(() => runKeywordFleetConsolidate({ sql: maskSql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'rk-mask' } }), (e) => e?.code === '42703');
    } finally {
      [console.warn, console.log, console.error] = [origWarn, origLog, origErr];
      resetTransport();
    }
  });
});

describe('260.3 P0-2 / P1-5 / P1-6 / P2-2 / P2-3 — Unified Due-Pin SQL Kernel, WS Isolation & Tier-1 Cap', () => {
  it('enforces active-velocity & ignored guards on wid=null+kwIds, fixes cbp/wctp & unscoped countDueVelocityPins, protects Tier-1 cap & Mode B keyword_id', async () => {
    const sql = createMockSql(() => []);
    const serpFrag = buildSerpDueSurfaceSql(sql, { wid: null, kwIds: [11], includeCte: true, includeRankMeta: true });
    assert.match(serpFrag.text, /WITH active_velocity_ws_keywords AS MATERIALIZED/i);
    assert.match(serpFrag.text, /keyword_ignored_pins kip/i);

    const hydSql = createMockSql(() => [{ pin_id: '962000000001' }]);
    await hydratePhase1BChunkPins(hydSql, [{ pin_id: '962000000001' }], { workspaceId: null, includeSerpKeywordIds: true, keywordIds: [11], targetTerms: ['oak desk'] });
    const hydQ = hydSql.calls[0].sql;
    assert.ok(/LOWER\(tk\.keyword\) = ANY/i.test(hydQ) && /keyword_folder_items kfi/i.test(hydQ) && /workspace_keywords wk/i.test(hydQ) && /keyword_ignored_pins kip/i.test(hydQ));

    const flushSql = createMockSql(() => []);
    await flushToUnifiedPostgres(
      [{ pin_id: '962000000001', keyword_id: 11, save_count: 150, repin_count: 20, was_live_scraped: true, from_hydration_cache: false }],
      { is_global_fleet: true, workspace_id: null, id: null }, null, { sql: flushSql, workspaceId: null }
    );
    const kspUpd = flushSql.calls.find((c) => /UPDATE keyword_serp_positions ksp/i.test(c.sql));
    assert.ok(kspUpd && /keyword_ignored_pins kip/i.test(kspUpd.sql) && /keyword_folder_items kfi/i.test(kspUpd.sql));

    const cbpSql = buildCreatorBoardDueSurfaceSql(sql, { wid: null }).text;
    assert.ok(/watchlist_daily_metrics_enabled/i.test(cbpSql) && !/watchlist_full_sweep_enabled/i.test(cbpSql) && /removed_404/i.test(cbpSql));
    assert.match(buildCreatorTrackedDueSurfaceSql(sql, { wid: null }).text, /folder_competitor_items fci_own[\s\S]*workspace_watchlist ww_own/i);

    const cntSql = createMockSql(() => [{ remaining: 5 }]);
    assert.equal(await countDueVelocityPins(cntSql, { workspaceId: null, velocityKeywordIds: [] }), 5);
    assert.match(cntSql.calls[0].sql, /WITH active_velocity_ws_keywords AS MATERIALIZED[\s\S]*FROM keyword_serp_positions ksp/i);
    await countDueVelocityPins(cntSql, { workspaceId: 2, folderId: 9, targetKeyword: 'oak desk', velocityKeywordIds: [] });
    assert.match(cntSql.calls[1].sql, /LOWER\(tk\.keyword\) = ANY/i);

    const folderDiscSql = createMockSql(() => []);
    await discoverOrderedDueVelocityPins(folderDiscSql, { mode: 'folder_pin_partition', workspaceId: 2, folderId: 9, scopedKeywordIds: [], targetTerms: ['oak desk'], includeStandalonePools: false });
    assert.equal(folderDiscSql.calls.length, 1);

    const capSql = createMockSql((q) => (
      /FROM keyword_serp_positions ksp/i.test(q)
        ? [{ pin_id: '962000000004', is_displaced: false, best_rank: 1 }, { pin_id: '962000000005', is_displaced: false, best_rank: 2 }]
        : (/FROM campaign_tracked_pins ctp/i.test(q) ? [{ pin_id: '962000000001' }, { pin_id: '962000000002' }, { pin_id: '962000000003' }] : [])
    ));
    assert.deepEqual((await discoverOrderedDueVelocityPins(capSql, { mode: 'keyword_sweep', workspaceId: 1, maxLimit: 2 })).map((r) => r.pin_id), ['962000000001', '962000000002', '962000000003']);
    assert.equal(buildUnifiedSyncList([{ pin_id: '962000000009', keyword_id: 42 }], new Map([['962000000009', { pin_id: '962000000009', save_count: 100 }]]), { defaultKeywordId: 42 })[0]?.keyword_id, 42);
  });
});

describe('260.4 P0-3 / P1-8 / P1-9 / P2-4 / P2-5 / P2-6 — Breaker Expiry, Serial HALF_OPEN, Retry-After & Retention Split', () => {
  it('computes real-time breaker expiry, gates HALF_OPEN serially, reconciles 600s Retry-After, hardens Stage-4 & splits Class-A retention', async () => {
    resetTransport();
    const [origWarn, origLog] = [console.warn, console.log];
    console.warn = () => {};
    console.log = () => {};
    try {
      // P0-3: Real-time getState(now) transitions expired OPEN -> HALF_OPEN; recordFailure on expired OPEN re-trips; cookie-pool-session honors isOpen(now)
      const t0 = 1_760_000_000_000;
      const cb = new BreakerCtor({ host: 'pidgets', failureThreshold: 5, baseCooldownMs: 600_000, maxCooldownMs: 600_000, maxRetryAfterMs: 600_000, immediateTripOn429: true, jitterRatio: 0 });
      cb.recordFailure(429, t0, '600');
      assert.deepEqual([cb.getState(t0 + 1000).state, cb.getState(t0 + 1000).isOpen], ['OPEN', true]);
      assert.deepEqual([cb.getState(t0 + 601_000).state, cb.getState(t0 + 601_000).isOpen, cb.getState(t0 + 601_000).remainingCooldownMs], ['HALF_OPEN', false, 0]);
      cb.recordFailure(429, t0 + 601_000, '600');
      assert.deepEqual([cb.getState(t0 + 602_000).state, cb.openUntil], ['OPEN', t0 + 1_201_000]);

      const authCb = new BreakerCtor({ host: 'www_auth', failureThreshold: 5, baseCooldownMs: 10_000, maxCooldownMs: 180_000, jitterRatio: 0 });
      authCb.trip('HTTP 429', t0 - 200_000, '10');
      const poolSess = createCookiePoolSession({
        workspaceId: 1, authCircuitBreaker: authCb, checkSharedGuard: false, nowFn: () => t0,
        cookies: [
          { id: 7, label: 'c7', rawCookie: '_pinterest_sess=cookieSevenValidVal; _auth=1', isEnabled: true },
          { id: 8, label: 'c8', rawCookie: '_pinterest_sess=cookieEightValidVal; _auth=1', isEnabled: true }
        ]
      });
      assert.equal(poolSess.notifyCookieSwitch(7, { nowMs: t0 }).switched, true);
      assert.deepEqual([poolSess.notifyCookieSwitch(8, { nowMs: t0 }).switched, poolSess.notifyCookieSwitch(7, { nowMs: t0 + 1000 }).switched], [true, true]);

      // P1-8: Serial HALF_OPEN probe gate in fetchPinsBatchFromPidgets & pretriageCandidatesWithPidgets
      const halfCb = new BreakerCtor({ host: 'pidgets', failureThreshold: 5, baseCooldownMs: 600_000, maxCooldownMs: 600_000, maxRetryAfterMs: 600_000, immediateTripOn429: true, jitterRatio: 0 });
      halfCb.recordFailure(429, Date.now() - 700_000, '600');
      let [inFlight, probePeak, postProbePeak, callNum] = [0, 0, 0, 0];
      const halfOut = await fetchPinsBatchFromPidgets(Array.from({ length: 200 }, (_, i) => String(963000000000 + i)), {
        concurrency: 2, circuitBreaker: halfCb, aimdController: null,
        fetchImpl: async (url) => {
          const idx = ++callNum;
          inFlight += 1;
          if (idx === 1) probePeak = Math.max(probePeak, inFlight);
          else postProbePeak = Math.max(postProbePeak, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          const slice = (new URL(url).searchParams.get('pin_ids') || '').split(',').filter(Boolean);
          return okJson({ data: slice.map((id) => ({ id, aggregated_pin_data: { aggregated_stats: { saves: 80 } } })) });
        }
      });
      assert.deepEqual([halfOut.ok, halfOut.size, probePeak, postProbePeak], [true, 200, 1, 2]);

      const preCb = new BreakerCtor({ host: 'pidgets', failureThreshold: 5, baseCooldownMs: 600_000, maxCooldownMs: 600_000, maxRetryAfterMs: 600_000, immediateTripOn429: true, jitterRatio: 0 });
      preCb.recordFailure(429, Date.now() - 700_000, '600');
      let [preInFlight, preProbePeak, prePostPeak, preCalls] = [0, 0, 0, 0];
      const preRes = await pretriageCandidatesWithPidgets(
        Array.from({ length: 150 }, (_, i) => String(964000000000 + i)),
        {
          pidgetsBreaker: preCb,
          requestJson: async (url) => {
            const idx = ++preCalls;
            preInFlight += 1;
            if (idx === 1) preProbePeak = Math.max(preProbePeak, preInFlight);
            else prePostPeak = Math.max(prePostPeak, preInFlight);
            await new Promise((r) => setTimeout(r, 15));
            preCb.recordSuccess();
            preInFlight -= 1;
            const slice = (new URL(url).searchParams.get('pin_ids') || '').split(',').filter(Boolean);
            return { ok: true, status: 200, data: { data: slice.map((id) => ({ id, aggregated_pin_data: { aggregated_stats: { saves: 50 } } })) } };
          }
        },
        { concurrency: 2 }
      );
      assert.deepEqual([preRes.rateLimited, preRes.size, preProbePeak, prePostPeak], [false, 150, 1, 2]);

      // P1-9: Retry-After 45 honors 45s & 900 clamps to 600s when breaker is open; /latest-pins does NOT double-trip
      for (const [hdrVal, lo, hi] of [['45', 40, 45], ['900', 595, 600]]) {
        resetTransport();
        const bRes = await withMockedGlobalFetch(
          async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': hdrVal } }),
          () => fetchBoardPinsPidgets('chef_demo', 'board_demo', { circuitBreaker: globalPidgetsCircuitBreaker, aimdController: null })
        );
        assert.ok(bRes.rate_limited && bRes.retryAfter >= lo && bRes.retryAfter <= hi, `Retry-After=${hdrVal}: got ${bRes.retryAfter}`);
      }
      resetTransport();
      const routeSql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
        if (/FROM (?:public\.)?competitor_profiles/i.test(q)) return [{ id: 77, username: 'chef_demo', display_name: 'Chef', website_url: 'https://chef.test', metadata: { domain_verified: true }, has_full_sweep: true, owned: true, is_active_in_ws: true }];
        return [];
      });
      const app = makeTestApp({ sql: routeSql, env: {} });
      try {
        await withMockedGlobalFetch(
          async (u) => (String(u).includes('widgets.pinterest.com') ? new Response('429', { status: 429, headers: { 'retry-after': '45' } }) : new Response('<rss></rss>', { status: 200 })),
          async () => {
            const res = await app.inject({ method: 'GET', url: '/api/creators/chef_demo/latest-pins', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
            assert.deepEqual([res.statusCode, res.json().retry_after, globalPidgetsCircuitBreaker.consecutiveTrips], [429, 45, 1]);
          }
        );
      } finally { await app.close(); }

      // P2-4: Header plain-object/Headers parity, Infinity cooldown guard, invalid deadlineMs guard, boolean shard count guard
      assert.deepEqual(
        [
          isPinterestRateLimitedHeader({ headers: { 'X-Pinterest-Rate-Limited': 'true' } }),
          isPinterestRateLimitedHeader({ headers: { 'x-pinterest-rate-limited': '1' } }),
          isPinterestRateLimitedHeader({ headers: { 'x-pinterest-rate-limited': '0' } }),
          isPinterestRateLimitedHeader({ headers: { 'x-pinterest-rate-limited': 'false' } }),
          extractRetryAfterHeader({ headers: { 'X-Retry-After': '600' } }),
          resolveOpenBreakerRetryAfterSec({ isOpen: () => true, getRemainingCooldownMs: () => Number.POSITIVE_INFINITY }),
          computeCreatorMetricsShardCount(true), computeCreatorMetricsShardCount(false)
        ],
        [true, true, false, false, '600', null, 0, 0]
      );
      const badDl = createPidgetsDeadlineSignal(0, null);
      assert.equal(badDl.effectiveSignal ?? null, null);
      badDl.cleanup();

      // P2-5: Stage-4 creator-profile-metrics circuit-open deferral + --plan profile
      resetTransport();
      globalPinterestCircuitBreaker.trip('HTTP 429', Date.now(), '60');
      const cmSql = createMockSql((q) => (/competitor_profiles/i.test(q) ? [{ id: 1, username: 'demo_creator', follower_count: 100 }] : []));
      const cmOut = await runCreatorMetricsWorker(cmSql, { mode: 'due_only', workspaceId: 1, workerIndex: 0, workerTotal: 1, concurrency: 1, manifestKey: '' });
      assert.deepEqual([cmOut.circuitBreakerOpen, cmOut.errors, cmOut.negCached], [true, 0, 0]);
      assert.equal(cmSql.calls.some((c) => /\b(?:INSERT|UPDATE)\b[\s\S]*(?:profile_metrics_attempted_at|creator_profile_neg)/i.test(c.sql)), false);
      const prevGha = process.env.GITHUB_ACTIONS;
      process.env.GITHUB_ACTIONS = 'true';
      try {
        const planProf = buildPostgresClientOptions('postgresql://u:p@127.0.0.1:5432/db', { applicationName: 'creator-profile-metrics-plan', max: 1 }).connection;
        const workerProf = buildPostgresClientOptions('postgresql://u:p@127.0.0.1:5432/db', { applicationName: 'pae-creator-profile-metrics', max: 1 }).connection;
        assert.deepEqual([planProf.work_mem, planProf.max_parallel_workers_per_gather, workerProf.work_mem, workerProf.max_parallel_workers_per_gather], ['64MB', '2', '16MB', '0']);
      } finally { if (prevGha === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = prevGha; }

      // P2-6: Class-A ephemeral retention split & skipped_lock phase1b_work_batches counter
      assert.equal('deleteStalePhase1BWorkBatchesBatch' in sharedRetMod, false);
      assert.equal(typeof classAEphMod.deleteStalePhase1BWorkBatchesBatch, 'function');
      const skippedRes = await runMaintenanceRetention({ sql: createMockSql((q) => (/pg_try_advisory_lock/i.test(q) ? [{ locked: false }] : [])), argv: ['--dry-run'], env: {} });
      assert.deepEqual([skippedRes.skipped_lock, skippedRes.prune.classes.class_a.phase1b_work_batches], [true, 0]);
    } finally { [console.warn, console.log] = [origWarn, origLog]; resetTransport(); }
  });
});
