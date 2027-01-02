/**
 * tests/259-pr13-mig017-pidgets-ssot-and-phase1b-queue.test.mjs
 *
 * PR-13 Migration 017 Offline Behavioral Verification Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  - 259.1: `017_phase1b_work_batches.sql` LF/BOM/validator/parity/double-tx `applyMigration` replay
 *  - 259.2: L8 Single-SSOT AIMD pacing (`C=1`), `0` `allowCooldownProbe`, `600s` fail-fast on bare & `<600s` 429,
 *           canonical 6-export `pin-pidgets-cooldown.mjs` surface & header sanitization
 *  - 259.3: L9 Lazy seeding, adaptive batch sizing, `SKIP LOCKED` priority claiming, `attempt_count < 3` & `requeue_count < 10`,
 *           cross-IP 429 tail requeue + immediate banned-shard exit, unconditional `consolidate` cleanup & Class A 24h retention
 *  - 259.4: L10 `CREATOR_METRICS_PER_SHARD = 200` (`5,757 -> 20/20`, `4,000 -> 20/20`, `fanout -> 6/6`)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  applyMigration,
  getMigrationFiles,
  validateMigrationContent
} from '../scripts/migrate.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import {
  globalPidgetsCircuitBreaker,
  resetAllPinterestCircuitBreakers
} from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import * as pidgetsCooldownMod from '../src/core/pinterest/pin-pidgets-cooldown.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import {
  runPhase1BDynamicQueueWorker,
  cleanupPhase1BWorkBatchesForRun,
  ensurePhase1BWorkBatchesSeededForTest,
  claimNextPhase1BWorkBatchForTest,
  completePhase1BWorkBatchForTest,
  requeuePhase1BWorkBatchForTest,
  failPhase1BWorkBatchForTest,
  resolveAdaptivePhase1BBatchSizeForTest
} from '../scripts/lib/phase1b-work-batches.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { acquireKeywordCrawlLease, loadKeywordCrawlContext } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { deleteStalePhase1BWorkBatchesBatch } from '../src/modules/system/retention-pruner-class-a-ephemeral-queries.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS,
  computeCreatorMetricsShardCount
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import {
  EXPECTED_CANONICAL_MIGRATIONS,
  createMockSql,
  loadMigrationBytes,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const unwrapJson = (v) => {
  const inner = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
};

const resetTransport = () => {
  resetAllPinterestCircuitBreakers();
  globalPinterestAimdController.reset();
};

const makeCompletePin = (pinId) => ({
  pin_id: pinId, keyword_id: 11, rank_position: 1, is_hydrated: true, save_count: 140, repin_count: 20,
  created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
  visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-20T01:00:00.000Z', metadata: {}
});

describe('259.1 Migration 017 Integrity — LF, 0-BOM, Validator, Parity & Double-Tx Replay', () => {
  it('validates 017_phase1b_work_batches.sql bytes, directory parity, 5 split indexes, zero transactional DROP INDEX, and double-tx applyMigration', async () => {
    const raw = await loadMigrationBytes('017_phase1b_work_batches.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '017_phase1b_work_batches.sql must have 0 CR bytes');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '017_phase1b_work_batches.sql must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const mig017 = getMigrationFiles().find((f) => f.version === '017');
    assert.ok(mig017 && mig017.name === 'phase1b_work_batches');
    const val = validateMigrationContent(mig017, text);
    assert.deepEqual([val.valid, val.skippedStrict], [true, false]);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true);
    assert.equal(parity.migrations.length, EXPECTED_CANONICAL_MIGRATIONS.length);
    assert.equal(parity.migrations[16], '017_phase1b_work_batches.sql');

    for (const token of [
      'CREATE TABLE IF NOT EXISTS public.phase1b_work_batches',
      'fillfactor = 85',
      'COMPRESSION lz4',
      'available_at',
      'batch_no >= -1',
      'chk_p1b_wb_state_coherence',
      'fk_p1b_wb_folder_ws',
      'ON DELETE SET NULL (folder_id)',
      'toast.autovacuum_vacuum_scale_factor = 0.05',
      'idx_p1b_wb_workspace_created',
      'idx_p1b_wb_folder_ws',
      'idx_p1b_wb_pending',
      'idx_p1b_wb_claimed_lease',
      'idx_p1b_wb_created_at'
    ]) {
      assert.ok(text.includes(token), `017 SQL must define ${token}`);
    }
    assert.equal(text.includes('idx_p1b_wb_workspace_id'), false, '017 must replace idx_p1b_wb_workspace_id with idx_p1b_wb_workspace_created');
    assert.equal(text.includes('idx_p1b_wb_claimable'), false, '017 must replace combined idx_p1b_wb_claimable with split pending + claimed_lease indexes');
    assert.equal(/\bDROP\s+INDEX\b/i.test(text), false, '017 must have 0 transactional DROP INDEX statements (moved to non-blocking CONCURRENTLY hygiene)');

    let txEntered = 0;
    const txStmtsPerPass = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('017 must execute strictly inside sql.begin(tx)'); },
      begin: async (cb) => {
        txEntered += 1;
        const stmts = [];
        const tx = Object.assign(async () => [], { unsafe: async (s) => { stmts.push(s); return []; } });
        await cb(tx);
        txStmtsPerPass.push(stmts);
      }
    });
    const r1 = await applyMigration(mockTxSql, mig017);
    const r2 = await applyMigration(mockTxSql, mig017);
    assert.deepEqual([r1.success, r2.success, txEntered], [true, true, 2]);
    assert.ok(txStmtsPerPass[0].length >= 8 && txStmtsPerPass[0].length === txStmtsPerPass[1].length);
  });
});

describe('259.2 L8 Single-SSOT AIMD Pacing (C=1) & 600s Pidgets Fail-Fast', () => {
  it('locks 6 canonical cooldown exports, C=1 default concurrency, 0 allowCooldownProbe, and 600s fail-fast on bare & <600s 429', async () => {
    resetTransport();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(
        Object.keys(pidgetsCooldownMod).sort(),
        [
          'classifyPidgetsOpenBreaker',
          'createPidgetsDeadlineSignal',
          'extractSanitizedPidgets429Telemetry',
          'formatPidgets429TelemetrySuffix',
          'needsSerialRecoveryProbe',
          'resolveOpenBreakerRetryAfterSec'
        ]
      );
      assert.deepEqual(
        [
          'allowCooldownProbe' in globalPidgetsCircuitBreaker,
          globalPidgetsCircuitBreaker.baseCooldownMs,
          globalPidgetsCircuitBreaker.maxCooldownMs,
          globalPidgetsCircuitBreaker.maxRetryAfterMs,
          globalPidgetsCircuitBreaker.immediateTripOn429
        ],
        [false, 600_000, 600_000, 600_000, true]
      );

      // Default C=1 concurrency across 4 chunks (200 pins) + inspectPinsConcurrently passes concurrency: 1
      const ids200 = Array.from({ length: 200 }, (_, i) => String(951000000000 + i));
      let [inFlight, peakInFlight] = [0, 0];
      const okMap = await fetchPinsBatchFromPidgets(ids200, {
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: null,
        fetchImpl: async (url) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          const slice = (new URL(url).searchParams.get('pin_ids') || '').split(',').filter(Boolean);
          return okJson({ data: slice.map((id) => ({ id, aggregated_pin_data: { aggregated_stats: { saves: 50 } } })) });
        }
      });
      assert.deepEqual([okMap.ok, okMap.size, peakInFlight], [true, 200, 1]);

      let seenInspectConc = null;
      await inspectPinsConcurrently([makeCompletePin('951000000501')], 'desk', 'W1', {
        skipJitter: true,
        batchPidgetsFn: async (_ids, opts) => { seenInspectConc = opts?.concurrency; return new Map([['951000000501', { pin_id: '951000000501', saves: 150, repins: 20, has_explicit_saves: true }]]); }
      });
      assert.equal(seenInspectConc, 1);

      // Bare 429, short Retry-After (45s) & authoritative Retry-After (600s) fail fast with 600s cooldown, 1 fetch & 0 sleeps
      const ids150 = Array.from({ length: 150 }, (_, i) => String(952000000000 + i));
      for (const [label, hdrs] of [['bare-429', {}], ['short-retry-after-45', { 'retry-after': '45' }], ['long-retry-after-600', { 'retry-after': '600' }]]) {
        resetTransport();
        let fetches = 0;
        const sleeps = [];
        const out = await fetchPinsBatchFromPidgets(ids150, {
          concurrency: 1,
          circuitBreaker: globalPidgetsCircuitBreaker,
          aimdController: null,
          sleepFn: async (ms) => { sleeps.push(ms); },
          retrySleepFn: async (ms) => { sleeps.push(ms); },
          fetchImpl: async () => {
            fetches += 1;
            return new Response('Too Many Requests', { status: 429, headers: hdrs });
          }
        });
        const remSec = pidgetsCooldownMod.resolveOpenBreakerRetryAfterSec(globalPidgetsCircuitBreaker);
        const cls = pidgetsCooldownMod.classifyPidgetsOpenBreaker(globalPidgetsCircuitBreaker);
        assert.deepEqual([out.ok, out.rateLimited, out.failedChunks, fetches, sleeps.length], [false, true, 3, 1, 0], label);
        assert.ok(remSec >= 595 && remSec <= 600, `${label}: expected 595..600s, got ${remSec}`);
        assert.ok(out.retryAfter >= 595 && out.retryAfter <= 600, `${label}: expected out.retryAfter 595..600s`);
        assert.deepEqual([cls.isRateLimited, cls.status, cls.retryAfter >= 595], [true, 429, true], label);
      }

      // Pure telemetry & deadline helpers preserve allowlisted headers only (never cookie/set-cookie)
      const tel = pidgetsCooldownMod.extractSanitizedPidgets429Telemetry(
        new Response('429', {
          status: 429,
          headers: {
            'retry-after': '600',
            'x-pinterest-rate-limited': 'true',
            'x-envoy-upstream-service-time': '92',
            'set-cookie': '_pinterest_sess=SECRET_256'
          }
        }),
        { chunkIdx: 2, chunkTotal: 5, elapsedMs: 120 }
      );
      const suffix = pidgetsCooldownMod.formatPidgets429TelemetrySuffix(tel);
      assert.match(suffix, /chunk=2\/5, elapsedMs=120, retryAfterHdr=600, xPinterestRateLimited=true, xEnvoyUpstreamMs=92/);
      assert.equal(suffix.includes('SECRET_256'), false);

      const dl = pidgetsCooldownMod.createPidgetsDeadlineSignal(Date.now() - 10, null, Date.now);
      assert.equal(dl.effectiveSignal.aborted, true);
      dl.cleanup();
    } finally {
      console.warn = origWarn;
      resetTransport();
    }
  });
});

describe('259.3 L9 Dynamic Phase-1B Queue, Unconditional Consolidate Cleanup & Class A 24h Retention', () => {
  it('enforces adaptive 50..250 batch sizing, non-blocking batch_no=-1 seeding, split-index SKIP LOCKED claiming, 429 tail requeue & banned-shard exit', async () => {
    resetTransport();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      // Adaptive 50..250 batch size bounds (smooth cliff-free floor=50 when total >= workers*50, else 1)
      assert.deepEqual(
        [
          resolveAdaptivePhase1BBatchSizeForTest(0, 1),
          resolveAdaptivePhase1BBatchSizeForTest(1, 1),
          resolveAdaptivePhase1BBatchSizeForTest(45, 2),
          resolveAdaptivePhase1BBatchSizeForTest(100, 1),
          resolveAdaptivePhase1BBatchSizeForTest(200, 1),
          resolveAdaptivePhase1BBatchSizeForTest(500, 20),
          resolveAdaptivePhase1BBatchSizeForTest(1000, 20),
          resolveAdaptivePhase1BBatchSizeForTest(6000, 20),
          resolveAdaptivePhase1BBatchSizeForTest(25000, 20),
          resolveAdaptivePhase1BBatchSizeForTest(50000, 1)
        ],
        [0, 1, 12, 50, 100, 13, 50, 150, 250, 250]
      );

      // Non-blocking batch_no=-1 seeding: 1st call acquires sentinel + discovers outside tx + commits batches in short tx; 2nd call skips with 0 tx
      let seeded = false;
      let txCount = 0;
      const seedSql = createMockSql((q, vals) => {
        if (/FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q) && /lease_expired/i.test(q)) {
          return seeded ? [{ status: 'seeded', lease_expired: false }] : [];
        }
        if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) return [{ batch_id: 99, lease_token: vals[5] }];
        if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 99 }];
        if (/SET status = 'seeded'/i.test(q)) { seeded = true; return []; }
        if (/FROM keyword_serp_positions ksp/i.test(q)) {
          return [
            { pin_id: '953000000002', is_displaced: false, best_rank: 5 },
            { pin_id: '953000000003', is_displaced: true, best_rank: 1 }
          ];
        }
        if (/FROM campaign_tracked_pins ctp/i.test(q)) return [{ pin_id: '953000000001' }];
        return [];
      });
      const origBegin = seedSql.begin.bind(seedSql);
      seedSql.begin = async (...a) => { txCount += 1; return origBegin(...a); };

      const s1 = await ensurePhase1BWorkBatchesSeededForTest(seedSql, {
        runKey: 'daily-pulse:keyword_sweep:all:259:seed', hasManifestKey: true, mode: 'keyword_sweep', workspaceId: 1, workerTotal: 1
      });
      const s2 = await ensurePhase1BWorkBatchesSeededForTest(seedSql, {
        runKey: 'daily-pulse:keyword_sweep:all:259:seed', hasManifestKey: true, mode: 'keyword_sweep', workspaceId: 1, workerTotal: 1
      });
      assert.deepEqual([s1.seeded, s1.pinCount, s1.batchCount, s2.seeded, s2.alreadySeeded, txCount], [true, 3, 2, false, true, 1]);
      assert.equal(seedSql.calls.some((c) => /pg_advisory_xact_lock/i.test(c.sql)), false, 'Non-blocking batch_no=-1 seeding must NEVER use pg_advisory_xact_lock');
      const serpCall = seedSql.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
      assert.equal(serpCall.inTx, false, '6-pool discovery must execute OUTSIDE runInTx');
      const insCall = seedSql.calls.find((c) => /INSERT INTO public\.phase1b_work_batches[\s\S]*jsonb_to_recordset/i.test(c.sql));
      assert.deepEqual(unwrapJson(insCall.values[4]), [
        { batch_no: 0, priority_tier: 1, pin_ids: ['953000000001', '953000000002'] },
        { batch_no: 1, priority_tier: 3, pin_ids: ['953000000003'] }
      ]);
      const tcCall = seedSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql));
      assert.ok(tcCall && !('phase1b_seeded' in unwrapJson(tcCall.values[2])) && unwrapJson(tcCall.values[2]).phase1b_pin_count === 3);

      // Split-index claim / complete / requeue / fail SQL contract verification
      const opSql = createMockSql((q) => (/RETURNING/i.test(q) ? [{ batch_id: 9 }] : []));
      await claimNextPhase1BWorkBatchForTest(opSql, { runKey: 'rk-259', claimedBy: 'w1/2', leaseToken: 'tok-9', leaseSeconds: 300 });
      assert.match(opSql.calls[0].sql, /wb\.status = 'pending' AND wb\.batch_no >= 0 AND wb\.available_at <= NOW\(\)[\s\S]*wb\.attempt_count < 3 AND wb\.requeue_count < 10[\s\S]*ORDER BY wb\.priority_tier ASC, wb\.batch_no ASC[\s\S]*FOR UPDATE OF wb SKIP LOCKED/i);

      assert.equal(await completePhase1BWorkBatchForTest(opSql, { batchId: 9, leaseToken: 'tok-9' }), true);
      assert.equal(await requeuePhase1BWorkBatchForTest(opSql, { batchId: 9, leaseToken: 'tok-9', remainingPinIds: ['953000000002'], lastError: 'pidgets_circuit_open', backoffMs: 500 }), true);
      assert.match(opSql.calls[2].sql, /requeue_count = requeue_count \+ 1[\s\S]*attempt_count = GREATEST\(0, attempt_count - 1\)[\s\S]*available_at = NOW\(\) \+/i);
      assert.equal(await failPhase1BWorkBatchForTest(opSql, { batchId: 9, leaseToken: 'tok-9', remainingPinIds: ['953000000002'], lastError: 'max_requeues_exceeded' }), true);
      assert.match(opSql.calls[3].sql, /SET pin_ids = \$1::text\[\], status = 'failed', claimed_by = NULL/i);
      assert.equal(/requeue_count = requeue_count \+ 1/i.test(opSql.calls[3].sql), false, 'Terminal fail must not falsely increment requeue_count');

      // End-to-end worker: batch #0 hits 429 -> requeues remaining tail & exits loop immediately without claiming batch #1
      const pinA = makeCompletePin('954000000001');
      const pinB = makeCompletePin('954000000002');
      const pinC = makeCompletePin('954000000003');
      const pinById = new Map([[pinA.pin_id, pinA], [pinB.pin_id, pinB], [pinC.pin_id, pinC]]);
      const queue = [
        { batch_id: 101, run_key: 'daily-pulse:test:259:q', batch_no: 0, priority_tier: 1, pin_ids: [pinA.pin_id, pinB.pin_id], requeue_count: 0 },
        { batch_id: 102, run_key: 'daily-pulse:test:259:q', batch_no: 1, priority_tier: 2, pin_ids: [pinC.pin_id], requeue_count: 0 }
      ];
      const requeued = [];
      const failed = [];
      const workerSql = createMockSql((q, vals) => {
        if (/FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q) && /lease_expired/i.test(q)) {
          return [{ status: 'seeded', lease_expired: false }];
        }
        if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q)) {
          const next = queue.shift();
          return next ? [{ ...next, lease_token: vals[2], attempt_count: 1 }] : [];
        }
        if (/FROM universal_master_pins ump/i.test(q) && /WHERE ump\.pin_id = ANY/i.test(q)) {
          return (vals.find(Array.isArray) || []).map((id) => pinById.get(id)).filter(Boolean);
        }
        if (/SET pin_ids =/i.test(q) && /status = 'pending'/i.test(q)) {
          requeued.push({ pinIds: vals[0], backoffMs: vals[1], lastError: vals[2], batchId: vals[3] });
          return [{ batch_id: vals[3] }];
        }
        if (/status = 'failed'/i.test(q)) {
          const hasPins = /SET pin_ids =/i.test(q);
          failed.push({ lastError: hasPins ? vals[1] : vals[0], batchId: hasPins ? vals[2] : vals[1] });
          return [{ batch_id: hasPins ? vals[2] : vals[1] }];
        }
        return [];
      });

      const workerOut = await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600' } }),
        () => runPhase1BDynamicQueueWorker({
          sql: workerSql, mode: 'keyword_sweep',
          cfg: { manifestKey: 'daily-pulse:test:259:q', workerIndex: 0, workerTotal: 4 },
          context: { is_global_fleet: true, id: null, workspace_id: 1 },
          workspaceId: 1, retryConfig: { emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 }
        })
      );
      assert.deepEqual([workerOut.batchesClaimed, workerOut.transientDeferredCount, queue.length, requeued.length], [1, 2, 1, 1]);
      assert.deepEqual([requeued[0].pinIds, requeued[0].lastError, requeued[0].batchId], [[pinA.pin_id, pinB.pin_id], 'pidgets_circuit_open', 101]);
      assert.ok(requeued[0].backoffMs >= 5_000 && requeued[0].backoffMs <= 15_000, `Pidgets 429 requeue backoff must be 5_000..15_000ms, got ${requeued[0].backoffMs}`);
      assert.equal(workerSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.sql)), false, 'Manifest worker must defer cleanup to consolidate');

      // Overnight Phase-1B pass2 (<=10) / pass3 (<=5) shard cap when same-day manifest recorded transient_deferred_count > 0
      const todayIso = new Date().toISOString().slice(0, 10);
      const mkOvDispSql = (deferredCnt, resumeCnt) => createMockSql((q) => {
        if (/FROM tracked_keywords tk/i.test(q) && !/effective_serp_top_n/i.test(q)) return [{ id: 1 }, { id: 2 }];
        if (/AS remaining/i.test(q)) return [{ remaining: 5000 }];
        if (/SELECT cache_kind, payload FROM trends_cache/i.test(q)) {
          return [
            { cache_kind: 'daily_pulse_manifest', payload: { target_utc_date: todayIso, workspace_id: null, trigger_source: 'overnight', scope_key: 'wall:global', transient_deferred_count: deferredCnt } },
            { cache_kind: 'daily_pulse_resume_count', payload: { resume_count: resumeCnt, resume_count_by_scope: { 'wall:global': resumeCnt } } }
          ];
        }
        return [];
      });
      const [p2Cap, p3Cap, p2Clean] = await Promise.all([
        runKeywordFleetDispatch({ sql: mkOvDispSql(42, 1), env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' } }),
        runKeywordFleetDispatch({ sql: mkOvDispSql(42, 2), env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' } }),
        runKeywordFleetDispatch({ sql: mkOvDispSql(0, 1), env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' } })
      ]);
      assert.deepEqual([p2Cap.phase1bTaskCount, p3Cap.phase1bTaskCount, p2Clean.phase1bTaskCount], [10, 5, 12]);

      // serp-crawler-dual: activeNewbornCampaignFilterSql SSOT + withDbRetry transient recovery & fatal PG rethrow
      let leaseTries = 0;
      const leaseRetrySql = createMockSql(() => (++leaseTries === 1 ? Promise.reject(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })) : [{ id: 7 }]));
      const leaseTok = '33333333-3333-4333-8333-333333333333';
      assert.equal(await acquireKeywordCrawlLease(leaseRetrySql, { workspaceId: 1, keywordId: 7, callerLeaseToken: leaseTok, effectiveToken: leaseTok }), true);
      assert.equal(leaseTries, 2);
      const leaseFatalSql = createMockSql(() => { throw Object.assign(new Error('missing col'), { code: '42703' }); });
      await assert.rejects(() => acquireKeywordCrawlLease(leaseFatalSql, { workspaceId: 1, keywordId: 7, callerLeaseToken: null, effectiveToken: leaseTok }), (e) => e?.code === '42703');
      const ctxSql = createMockSql(() => [{ id: 7, keyword: 'desk' }]);
      await loadKeywordCrawlContext(ctxSql, { workspaceId: 1, keywordId: 7, explicitFolderId: null });
      assert.match(ctxSql.calls[0].sql, /COALESCE\(kf_n\.newborn_crawl_enabled,\s*TRUE\)\s*=\s*TRUE/i);

      // requeue_count === 9 (reaches cap 10) transitions to terminal failed instead of requeue, and ad-hoc single worker cleans up in finally
      resetTransport();
      queue.length = 0;
      queue.push({ batch_id: 103, run_key: 'adhoc', batch_no: 0, priority_tier: 1, pin_ids: [pinA.pin_id], requeue_count: 9 });
      await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600' } }),
        () => runPhase1BDynamicQueueWorker({
          sql: workerSql, mode: 'keyword_sweep',
          cfg: { manifestKey: '', workerIndex: 0, workerTotal: 1 },
          context: { is_global_fleet: true, id: null, workspace_id: 1 },
          workspaceId: 1, retryConfig: { emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 }
        })
      );
      assert.deepEqual(failed, [{ lastError: 'max_requeues_exceeded', batchId: 103 }]);
      assert.ok(workerSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches WHERE run_key =/i.test(c.sql)), 'Ad-hoc single worker must clean up its own run_key in finally');
    } finally {
      console.warn = origWarn;
      resetTransport();
    }
  });

  it('unconditionally cleans up phase1b_work_batches in consolidate across success, failure & deferred_to_phase1a_resume + enforces Class A 24h retention', async () => {
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    try {
      const mKey = 'daily-pulse:keyword_sweep:all:1700000256:cleanup';
      assert.equal(await cleanupPhase1BWorkBatchesForRun(null, mKey), 0);
      assert.equal(await cleanupPhase1BWorkBatchesForRun(createMockSql(() => []), ''), 0);

      // Outcome 1: success
      const okSql = createMockSql((q) => (/DELETE FROM public\.phase1b_work_batches/i.test(q) ? [{ batch_id: 1 }, { batch_id: 2 }] : []));
      const okRes = await runKeywordFleetConsolidate({ sql: okSql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', MANIFEST_KEY: mKey } });
      assert.equal(okRes.skipped, false);
      const okDel = okSql.calls.find((c) => /DELETE FROM public\.phase1b_work_batches WHERE run_key =/i.test(c.sql));
      assert.ok(okDel && okDel.values[0] === mKey, 'Success consolidate must delete phase1b_work_batches for MANIFEST_KEY');

      // Outcome 2: mid-consolidate failure retains phase1b_work_batches for forensics (shouldRetainPhase1BWorkBatches)
      const failSql = createMockSql((q) => {
        if (/DELETE FROM public\.phase1b_work_batches/i.test(q)) return [{ batch_id: 1 }];
        if (/FROM tracked_keywords|FROM keyword_serp_positions|FROM pins_daily_metrics/i.test(q)) {
          throw Object.assign(new Error('column missing'), { code: '42703' });
        }
        return [];
      });
      await assert.rejects(() => runKeywordFleetConsolidate({ sql: failSql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', MANIFEST_KEY: mKey } }), (e) => e?.code === '42703');
      assert.equal(failSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches WHERE run_key =/i.test(c.sql) && c.values[0] === mKey), false, 'Failed consolidate must retain phase1b_work_batches for forensics');

      // Outcome 3: deferred_to_phase1a_resume still runs cleanup in finally
      const p1aSql = createMockSql((q, vals) => {
        if (/FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_manifest') {
          return [{ payload: { phase1a_soft_wall_clock_hit: true, target_utc_date: '2026-12-28', velocity_keyword_ids: [1] } }];
        }
        if (/AS phase1a_due_count/i.test(q)) return [{ phase1a_due_count: 5 }];
        if (/DELETE FROM public\.phase1b_work_batches/i.test(q)) return [{ batch_id: 1 }];
        return [];
      });
      const p1aRes = await runKeywordFleetConsolidate({ sql: p1aSql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', TRIGGER_SOURCE: 'overnight', STAGE1A_RESULT: 'success', MANIFEST_KEY: mKey } });
      assert.equal(p1aRes.resume.reason, 'deferred_to_phase1a_resume');
      assert.ok(p1aSql.calls.some((c) => /DELETE FROM public\.phase1b_work_batches WHERE run_key =/i.test(c.sql) && c.values[0] === mKey), 'deferred_to_phase1a_resume must still clean up phase1b_work_batches');

      // Class A 24h retention: deleteStalePhase1BWorkBatchesBatch + runTelemetryRetentionPruner parity
      const retSql = createMockSql(() => [{ cnt: 4 }]);
      await deleteStalePhase1BWorkBatchesBatch(retSql, { workspaceId: null, ttlHours: 24, lim: 500, dryRun: true });
      await deleteStalePhase1BWorkBatchesBatch(retSql, { workspaceId: 2, ttlHours: 24, lim: 500, dryRun: false });
      assert.match(retSql.calls[0].sql, /SELECT COUNT\(\*\)::int AS cnt[\s\S]*FROM public\.phase1b_work_batches wb[\s\S]*WHERE wb\.created_at < NOW\(\) - \(\$1::int \* INTERVAL '1 hour'\)/i);
      assert.equal(retSql.calls[0].values[0], 24);
      assert.match(retSql.calls[1].sql, /WHERE wb\.workspace_id = \$1[\s\S]*ORDER BY wb\.created_at ASC[\s\S]*LIMIT \$3[\s\S]*FOR UPDATE OF wb SKIP LOCKED[\s\S]*DELETE FROM public\.phase1b_work_batches target[\s\S]*USING doomed d[\s\S]*AND target\.workspace_id = \$4[\s\S]*AND target\.created_at < NOW\(\) - \(\$5::int \* INTERVAL '1 hour'\)/i);
      assert.deepEqual(retSql.calls[1].values, [2, 24, 500, 2, 24]);

      for (const badWid of [0, -2, 'abc']) {
        assert.throws(() => deleteStalePhase1BWorkBatchesBatch(retSql, { workspaceId: badWid }), (e) => e?.status === 400 && e?.code === 'BAD_REQUEST');
      }

      const prunerDrySql = createMockSql((q) => (/phase1b_work_batches/i.test(q) ? [{ cnt: 7 }] : []));
      const prunerLiveSql = createMockSql((q) => (/phase1b_work_batches/i.test(q) ? Array.from({ length: 7 }, (_, i) => ({ batch_id: i + 1 })) : []));
      const dryOut = await runTelemetryRetentionPruner(prunerDrySql, { workspaceId: 2, dryRun: true, requireOptIn: true, concurrency: 1 });
      const liveOut = await runTelemetryRetentionPruner(prunerLiveSql, { workspaceId: 2, dryRun: false, requireOptIn: true, concurrency: 1 });
      assert.deepEqual([dryOut.classes.class_a.phase1b_work_batches, liveOut.classes.class_a.phase1b_work_batches], [7, 7]);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }
  });
});

describe('259.4 L10 Creator Profile Metrics Shard Sizing (CREATOR_METRICS_PER_SHARD = 200)', () => {
  it('saturates all 20/20 shards at >= 4,000 creators (incl. 5,757) while preserving fanout 6/6 cap', () => {
    assert.equal(MAX_CREATOR_METRICS_SHARDS, 20);
    assert.deepEqual(
      [0, -1, Number.NaN, 1, 200, 201, 400, 3800, 3801, 4000, 5757, 10000].map((n) => computeCreatorMetricsShardCount(n)),
      [0, 0, 0, 1, 1, 2, 2, 19, 20, 20, 20, 20]
    );
    assert.deepEqual(
      [1, 200, 1200, 4000, 5757].map((n) => computeCreatorMetricsShardCount(n, { triggerSource: 'fanout' })),
      [1, 1, 6, 6, 6]
    );
  });
});
