/**
 * tests/169-pr36-pidgets-retry-and-phase1b-resume.test.mjs
 *
 * PR #36 Track B Offline Behavioral & Adversarial Regression Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 *  1. `fetchPinsBatchFromPidgets`: 1 jittered retry (500–1500ms) on transient 5xx/408/network/timeout,
 *     0 inline retries + immediate fail-fast on HTTP 429, structured warnings with zero secrets,
 *     and non-retryable guards (open/tripped breaker, 4xx, abort, deadline).
 *  2. `inspectPinsConcurrently` & `inspectAndFlushVelocitySlice`: `pidgetsTransientSkipCount` propagation,
 *     atomic PG16 `transient_deferred_count` accumulation + same-shard `soft_wall_clock_hit` preservation,
 *     redacted non-fatal warning, and fatal PG rethrow via `isFatalPgSqlError`.
 *  3. Standalone-pin-only Daily Pulse manifest fix (`keyword-fleet-dispatch.mjs`) for Global & Folder modes vs 0-work.
 *  4. Stage 2 Pass 2 resume gating (`keyword-fleet-resume.mjs` & `keyword-fleet-consolidate.mjs`) for Run #1
 *     `PidgetsDeferred` repro, manual vs overnight modes, zero false positives, accurate log, cap=2, and `no_progress`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { globalPidgetsCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { inspectAndFlushVelocitySlice } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import {
  saveDailyPulseManifestSnapshot,
  loadDailyPulseManifestSnapshot,
  recordDailyPulseSoftWallClockHit,
  recordDailyPulseTransientDeferrals,
  evaluateAndDispatchDailyPulseResume
} from '../scripts/lib/keyword-fleet-manifest.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

function unwrapJsonb(val) {
  const inner = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
}

function makeTrendsCacheStoreSql({ remainingFn = () => 0, extraHandler = null } = {}) {
  const cache = new Map();
  const mkKey = (kind, fk) => `${kind}:${fk}`;
  const sql = createMockSql(async (q, vals) => {
    if (typeof extraHandler === 'function') {
      const handled = await extraHandler(q, vals, cache);
      if (handled !== undefined) return handled;
    }
    if (/AS remaining/i.test(q)) return [{ remaining: remainingFn() }];
    if (/INSERT INTO trends_cache/i.test(q)) {
      const [kind, fk, rawPayload] = vals;
      const incoming = unwrapJsonb(rawPayload);
      const k = mkKey(kind, fk);
      const existing = cache.get(k);
      if (/ON CONFLICT/i.test(q) && /trends_cache\.payload/i.test(q) && existing) {
        const merged = { ...existing, ...incoming };
        if (/jsonb_build_object\s*\(\s*'transient_deferred_count'/i.test(q)) {
          const delta = Number(vals[3] || 0);
          const prevRaw = existing.transient_deferred_count;
          const prev = /^\d{1,9}$/.test(String(prevRaw ?? '')) ? Number(prevRaw) : 0;
          merged.transient_deferred_count = Math.min(999999999, prev + delta);
        }
        cache.set(k, merged);
      } else {
        cache.set(k, incoming);
      }
      return [];
    }
    if (/UPDATE trends_cache SET payload =/i.test(q)) {
      const [rawPayload, kind, fk] = vals;
      cache.set(mkKey(kind, fk), unwrapJsonb(rawPayload));
      return [];
    }
    if (/SELECT payload[\s\S]*FROM trends_cache/i.test(q)) {
      const [kind, fk] = vals;
      const hit = cache.get(mkKey(kind, fk));
      return hit ? [{ payload: hit }] : [];
    }
    return [];
  });
  return { sql, cache, mkKey };
}

const makeCompletePin = (pinId, extra = {}) => ({
  pin_id: pinId, keyword_id: 11, rank_position: 1, is_hydrated: true, save_count: 100, repin_count: 10,
  created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
  visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-20T01:00:00.000Z', metadata: {}, ...extra
});

describe('169.1 fetchPinsBatchFromPidgets — 1 Jittered Retry, 429 Fail-Fast & Non-Retryable Guards', () => {
  it('retries once with 500–1500ms jitter on transient 5xx, 408, timeout, and network reset and recovers cleanly', async () => {
    const cases = [
      { label: 'http-503', rand: 0.0, expectedDelay: 500, fail: () => new Response('Service Unavailable', { status: 503 }) },
      { label: 'http-408', rand: 0.5, expectedDelay: 1000, fail: () => new Response('Request Timeout', { status: 408 }) },
      {
        label: 'econnreset', rand: 0.999999, expectedDelay: 1500,
        fail: () => { const e = new TypeError('fetch failed'); e.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); throw e; }
      },
      { label: 'timeout', rand: 0.25, expectedDelay: 750, fail: () => { throw new DOMException('The operation timed out.', 'TimeoutError'); } }
    ];
    const origWarn = console.warn;
    try {
      for (const tc of cases) {
        globalPidgetsCircuitBreaker.reset();
        globalPinterestAimdController.reset();
        const [warns, delays] = [[], []];
        let calls = 0;
        console.warn = (...a) => warns.push(a.join(' '));
        const res = await withMockedGlobalFetch(async () => {
          calls += 1;
          if (calls === 1) return tc.fail();
          return okJson({ data: [{ id: '910000000001', aggregated_pin_data: { aggregated_stats: { saves: 420 } } }] });
        }, () => fetchPinsBatchFromPidgets(['910000000001'], {
          circuitBreaker: globalPidgetsCircuitBreaker,
          headers: { Cookie: '_pinterest_sess=SECRET_SHOULD_NEVER_LOG' },
          randomFn: () => tc.rand,
          retrySleepFn: async (ms) => { delays.push(ms); }
        }));
        assert.deepEqual([calls, delays, res.ok, res.failedChunks, res.rateLimited, res.get('910000000001')?.saves],
          [2, [tc.expectedDelay], true, 0, false, 420], tc.label);
        assert.equal(warns.length, 1, `${tc.label}: 1 retry warning, 0 deferred warnings`);
        assert.match(warns[0], /batchSize=1.*attempt=1\/2/);
        assert.equal(warns.some((w) => /SECRET_SHOULD_NEVER_LOG|PidgetsDeferred/.test(w)), false);
      }
    } finally {
      console.warn = origWarn;
      globalPidgetsCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('defers with PidgetsDeferred after retry exhaustion and never retries open/tripped breaker, 4xx, abort, or deadline', async () => {
    const origWarn = console.warn;
    try {
      // 1. Retry exhaustion (503 -> 502) + Undici response body cancel
      globalPidgetsCircuitBreaker.reset();
      globalPinterestAimdController.reset();
      const [warns1, delays1] = [[], []];
      let [cancelledBodies, calls1] = [0, 0];
      console.warn = (...a) => warns1.push(a.join(' '));
      const mkErrResp = (status) => new Response(new ReadableStream({
        pull(ctrl) { ctrl.enqueue(new Uint8Array([120])); },
        cancel() { cancelledBodies += 1; }
      }), { status });
      const exhausted = await withMockedGlobalFetch(async () => {
        calls1 += 1;
        return mkErrResp(calls1 === 1 ? 503 : 502);
      }, () => fetchPinsBatchFromPidgets(['910000000010', '910000000011'], {
        circuitBreaker: globalPidgetsCircuitBreaker, randomFn: () => 0.4, retrySleepFn: async (ms) => { delays1.push(ms); }
      }));
      assert.deepEqual([calls1, delays1.length, cancelledBodies, exhausted.ok, exhausted.failedChunks], [2, 1, 2, false, 1]);
      assert.ok(delays1[0] >= 500 && delays1[0] <= 1500);
      assert.deepEqual([exhausted.get('910000000010')?.is_transient_error, exhausted.get('910000000010')?.is_missing], [true, false]);
      assert.match(warns1[1], /PidgetsDeferred.*batchSize=2.*attempts=2.*status=502.*reason=retry_exhausted/);

      // 2. Permanent non-retryable 4xx (400, 403, 404) -> 1 fetch, 0 sleeps, never tombstoned
      for (const status of [400, 403, 404]) {
        globalPidgetsCircuitBreaker.reset();
        const [warns4xx, delays4xx] = [[], []];
        let calls4xx = 0;
        console.warn = (...a) => warns4xx.push(a.join(' '));
        const res4xx = await withMockedGlobalFetch(async () => { calls4xx += 1; return new Response('Client Error', { status }); },
          () => fetchPinsBatchFromPidgets(['910000000020'], { circuitBreaker: globalPidgetsCircuitBreaker, retrySleepFn: async (ms) => { delays4xx.push(ms); } }));
        assert.deepEqual([calls4xx, delays4xx.length, res4xx.ok, res4xx.get('910000000020')?.is_transient_error, res4xx.get('910000000020')?.is_missing],
          [1, 0, false, true, false], `HTTP ${status}`);
        assert.match(warns4xx[0], /PidgetsDeferred.*attempts=1.*reason=non_retryable_http_4xx/);
      }

      // 2b. Authoritative HTTP 429 -> 0 inline retries, immediate fail-fast + breaker OPEN + retryAfter propagation (defers to Pass 2)
      globalPidgetsCircuitBreaker.reset();
      globalPinterestAimdController.reset();
      const [warns429, delays429] = [[], []];
      let calls429 = 0;
      console.warn = (...a) => warns429.push(a.join(' '));
      const ids100 = Array.from({ length: 100 }, (_, i) => String(910000001000 + i));
      const res429 = await withMockedGlobalFetch(
        async () => { calls429 += 1; return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600', 'x-pinterest-rate-limited': 'true' } }); },
        () => fetchPinsBatchFromPidgets(ids100, { concurrency: 1, circuitBreaker: globalPidgetsCircuitBreaker, retrySleepFn: async (ms) => { delays429.push(ms); } })
      );
      assert.deepEqual(
        [calls429, delays429.length, res429.ok, res429.failedChunks, res429.rateLimited, res429.retryAfter, globalPidgetsCircuitBreaker.getState().state, res429.get(ids100[0])?.retryAfter, res429.get(ids100[99])?.is_transient_error],
        [1, 0, false, 2, true, 600, 'OPEN', 600, true]
      );
      assert.match(warns429[0], /PidgetsDeferred.*attempts=1.*status=429.*reason=circuit_breaker_open/);

      // 3. Circuit breaker already OPEN (0 fetches) & breaker tripping on Attempt 1 (1 fetch, 0 sleeps)
      globalPidgetsCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.trip('test-open');
      const [warnsOpen, delaysOpen] = [[], []];
      let callsOpen = 0;
      console.warn = (...a) => warnsOpen.push(a.join(' '));
      const resOpen = await withMockedGlobalFetch(async () => { callsOpen += 1; return okJson({ data: [] }); },
        () => fetchPinsBatchFromPidgets(['910000000030'], { circuitBreaker: globalPidgetsCircuitBreaker, retrySleepFn: async (ms) => { delaysOpen.push(ms); } }));
      assert.deepEqual([callsOpen, delaysOpen.length, resOpen.ok, resOpen.rateLimited], [0, 0, false, true]);
      assert.match(warnsOpen[0], /PidgetsDeferred.*code=CIRCUIT_BREAKER_OPEN.*reason=circuit_breaker_open/);

      globalPidgetsCircuitBreaker.reset();
      for (let i = 0; i < 4; i++) globalPidgetsCircuitBreaker.recordFailure(503);
      const [warnsTrip, delaysTrip] = [[], []];
      let callsTrip = 0;
      console.warn = (...a) => warnsTrip.push(a.join(' '));
      const resTrip = await withMockedGlobalFetch(async () => { callsTrip += 1; return new Response('Unavailable', { status: 503 }); },
        () => fetchPinsBatchFromPidgets(['910000000031'], { circuitBreaker: globalPidgetsCircuitBreaker, retrySleepFn: async (ms) => { delaysTrip.push(ms); } }));
      assert.deepEqual([callsTrip, delaysTrip.length, resTrip.ok], [1, 0, false]);
      assert.match(warnsTrip[0], /PidgetsDeferred.*reason=circuit_breaker_open/);

      // 4. Deadline expired before retry (1 fetch, 0 sleeps) & before chunk start (0 fetches)
      globalPidgetsCircuitBreaker.reset();
      const [warnsDl, delaysDl] = [[], []];
      let callsDl = 0;
      console.warn = (...a) => warnsDl.push(a.join(' '));
      const resDl = await withMockedGlobalFetch(async () => { callsDl += 1; return new Response('Bad Gateway', { status: 502 }); },
        () => fetchPinsBatchFromPidgets(['910000000040'], {
          circuitBreaker: globalPidgetsCircuitBreaker, deadlineMs: 10_400, nowFn: () => 10_000, retryDelayMs: 500, retrySleepFn: async (ms) => { delaysDl.push(ms); }
        }));
      assert.deepEqual([callsDl, delaysDl.length, resDl.ok], [1, 0, false]);
      assert.match(warnsDl[0], /PidgetsDeferred.*reason=deadline_exceeded/);

      const warnsPreDl = [];
      let callsPreDl = 0;
      console.warn = (...a) => warnsPreDl.push(a.join(' '));
      const resPreDl = await withMockedGlobalFetch(async () => { callsPreDl += 1; return okJson({ data: [] }); },
        () => fetchPinsBatchFromPidgets(['910000000041'], { circuitBreaker: globalPidgetsCircuitBreaker, deadlineMs: 9_000, nowFn: () => 10_000 }));
      assert.deepEqual([callsPreDl, resPreDl.ok, resPreDl.get('910000000041')?.is_transient_error], [0, false, true]);
      assert.match(warnsPreDl[0], /PidgetsDeferred.*attempts=0.*reason=deadline_exceeded/);

      // 5. Abort firing during retry sleep cancels retry immediately
      globalPidgetsCircuitBreaker.reset();
      const ac = new AbortController();
      const warnsAb = [];
      let callsAb = 0;
      console.warn = (...a) => warnsAb.push(a.join(' '));
      const resAb = await withMockedGlobalFetch(async () => { callsAb += 1; return new Response('Unavailable', { status: 503 }); },
        () => fetchPinsBatchFromPidgets(['910000000050'], {
          circuitBreaker: globalPidgetsCircuitBreaker, signal: ac.signal, retryDelayMs: 600, retrySleepFn: async () => { ac.abort(); }
        }));
      assert.deepEqual([callsAb, resAb.ok], [1, false]);
      assert.match(warnsAb[warnsAb.length - 1], /PidgetsDeferred.*reason=aborted/);
    } finally {
      console.warn = origWarn;
      globalPidgetsCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });
});

describe('169.2 Phase 1B pidgetsTransientSkipCount Propagation & Atomic Concurrent Manifest Persistence', () => {
  it('exports pidgetsTransientSkipCount, preserves soft_wall_clock_hit + sibling counts atomically, and rethrows fatal PG errors', async () => {
    const todayMs = Date.parse('2026-12-22T06:00:00.000Z');
    const pins = [makeCompletePin('920000000001'), makeCompletePin('920000000002'), makeCompletePin('920000000003')];

    // 1. inspectPinsConcurrently exports exact pidgetsTransientSkipCount and forwards deadlineMs
    let seenPidgetsOpts = null;
    const futureDeadlineMs = Date.now() + 60_000;
    const statsOut = {};
    const out = await inspectPinsConcurrently(pins, { id: 11 }, 'Shard16', {
      nowMs: todayMs, deadlineMs: futureDeadlineMs, skipJitter: true, statsOut,
      batchPidgetsFn: async (_ids, opts) => {
        seenPidgetsOpts = opts;
        return new Map([
          ['920000000001', { pin_id: '920000000001', saves: 250, save_count: 250, repins: 20, repin_count: 20, has_explicit_saves: true, has_explicit_repins: true, is_transient_error: false }],
          ['920000000002', { pin_id: '920000000002', is_transient_error: true, is_missing: false }],
          ['920000000003', { pin_id: '920000000003', is_transient_error: true, is_missing: false }]
        ]);
      }
    });
    assert.deepEqual([out.length, statsOut.pidgetsTransientSkipCount, statsOut.deadlineSkipped, statsOut.deadlineHit, seenPidgetsOpts?.deadlineMs],
      [1, 2, 0, false, futureDeadlineMs]);

    const emptyStats = { pidgetsTransientSkipCount: 9, deadlineSkipped: 4, deadlineHit: true };
    await inspectPinsConcurrently([], { id: 11 }, 'Empty', { statsOut: emptyStats });
    assert.deepEqual(emptyStats, {
      deadlineSkipped: 0, deadlineHit: false, pidgetsTransientSkipCount: 0, deepTransientSkipCount: 0,
      sameDayAttemptSkippedCount: 0, stampedStubCount: 0
    });

    // 2. Atomic concurrent accumulation across sibling shards + soft_wall_clock_hit preservation
    const { sql } = makeTrendsCacheStoreSql();
    const manifestKey = 'daily-pulse:keyword_sweep:all:1700000000:shardmix';
    await saveDailyPulseManifestSnapshot(sql, { key: manifestKey, mode: 'keyword_sweep', velocityKeywordIds: [11, 12] });
    assert.deepEqual([(await loadDailyPulseManifestSnapshot(sql, manifestKey)).softWallClockHit, (await loadDailyPulseManifestSnapshot(sql, manifestKey)).transientDeferredCount], [false, 0]);
    assert.equal(await recordDailyPulseTransientDeferrals(sql, { manifestKey, workerIndex: 1, deferredCount: 0 }), false);
    assert.equal(await recordDailyPulseSoftWallClockHit(sql, { manifestKey, workerIndex: 3, remainingCount: 200, nowMs: todayMs }), true);
    assert.equal(await recordDailyPulseTransientDeferrals(sql, { manifestKey, workerIndex: 16, deferredCount: 50, nowMs: todayMs + 1000 }), true);
    assert.equal(await recordDailyPulseTransientDeferrals(sql, { manifestKey, workerIndex: 19, deferredCount: 30, nowMs: todayMs + 2000 }), true);
    assert.equal(await recordDailyPulseSoftWallClockHit(sql, { manifestKey, workerIndex: 7, remainingCount: 150, nowMs: todayMs + 3000 }), true);

    const finalSnap = await loadDailyPulseManifestSnapshot(sql, manifestKey);
    assert.deepEqual([finalSnap.softWallClockHit, finalSnap.transientDeferredCount, finalSnap.velocityKeywordIds], [true, 80, [11, 12]]);
    const defCall = sql.calls.find((c) => /jsonb_build_object\s*\(\s*'transient_deferred_count'/i.test(c.sql));
    assert.ok(defCall && !defCall.sql.includes('#>>'));

    // 3. Same shard hitting BOTH transient_deferred_count > 0 AND soft_wall_clock_hit preserves BOTH atomically
    let sleptFlush = false;
    let seqDeadline = 0;
    const { sql: seqSql } = makeTrendsCacheStoreSql({
      extraHandler: async (q) => {
        if (!sleptFlush && /universal_master_pins/i.test(q)) {
          sleptFlush = true;
          await new Promise((r) => setTimeout(r, Math.max(20, (seqDeadline - Date.now()) + 40)));
        }
        return undefined;
      }
    });
    const seqKey = 'daily-pulse:keyword_sweep:all:1700000002:seqboth';
    await saveDailyPulseManifestSnapshot(seqSql, { key: seqKey, mode: 'keyword_sweep', velocityKeywordIds: [11] });
    const seqPins = Array.from({ length: 252 }, (_, i) => makeCompletePin(String(920000002000 + i)));
    seqDeadline = Date.now() + 400;
    const seqRes = await inspectAndFlushVelocitySlice({
      sql: seqSql, pins: seqPins, context: { id: 11, workspace_id: 2 }, sliceLabel: 'SeqBoth',
      streamBatchSize: 250, deadlineMs: seqDeadline, manifestKey: seqKey, workerIndex: 16,
      inspectOptions: {
        nowMs: todayMs, skipJitter: true,
        batchPidgetsFn: async (ids) => new Map(ids.map((id, idx) => [id, idx < 2
          ? { pin_id: id, is_transient_error: true, is_missing: false }
          : { pin_id: id, saves: 200, save_count: 200, repins: 15, repin_count: 15, has_explicit_saves: true, has_explicit_repins: true, is_transient_error: false }]))
      }
    });
    const seqSnap = await loadDailyPulseManifestSnapshot(seqSql, seqKey);
    assert.deepEqual([seqRes.softWallClockHit, seqRes.transientDeferredCount, seqSnap.softWallClockHit, seqSnap.transientDeferredCount],
      [true, 2, true, 2]);

    // 4. Fatal PG error rethrows; non-fatal error warns redacted without crashing
    const fatalSql = createMockSql((q) => {
      if (/INSERT INTO trends_cache/i.test(q)) { const err = new Error('column "payload" does not exist'); err.code = '42703'; throw err; }
      return [];
    });
    await assert.rejects(() => inspectAndFlushVelocitySlice({
      sql: fatalSql, pins: [makeCompletePin('920000000201')], context: { id: 11 }, sliceLabel: 'FatalPg', manifestKey: seqKey, workerIndex: 2,
      inspectOptions: { nowMs: todayMs, skipJitter: true, batchPidgetsFn: async () => new Map([['920000000201', { pin_id: '920000000201', is_transient_error: true, is_missing: false }]]) }
    }), (err) => err?.code === '42703');

    const warnSql = createMockSql((q) => {
      if (/INSERT INTO trends_cache/i.test(q)) throw new Error('postgres://user:SUPER_SECRET_PW@db.local/app connection reset');
      return [];
    });
    const origWarn = console.warn;
    const warnLines = [];
    console.warn = (...a) => warnLines.push(a.join(' '));
    try {
      const nonFatalRes = await inspectAndFlushVelocitySlice({
        sql: warnSql, pins: [makeCompletePin('920000000202')], context: { id: 11 }, sliceLabel: 'WarnPg', manifestKey: seqKey, workerIndex: 2,
        inspectOptions: { nowMs: todayMs, skipJitter: true, batchPidgetsFn: async () => new Map([['920000000202', { pin_id: '920000000202', is_transient_error: true, is_missing: false }]]) }
      });
      assert.equal(nonFatalRes.transientDeferredCount, 1);
      assert.equal(warnLines.some((w) => w.includes('SUPER_SECRET_PW')), false);
    } finally {
      console.warn = origWarn;
    }
  });
});

describe('169.3 Standalone-Pin-Only Daily Pulse Manifest Fix (keyword-fleet-dispatch.mjs)', () => {
  it('persists and emits manifest_key for standalone-only Global & Folder runs while skipping manifest on 0-work runs', async () => {
    const { sql: standaloneDispatchSql, cache } = makeTrendsCacheStoreSql({
      extraHandler: (q) => {
        if (/FROM workspace_watchlist/i.test(q) && /COUNT\(/i.test(q)) return [{ total: 45 }];
        if (/FROM workspace_newborn_pins/i.test(q) && /COUNT\(/i.test(q)) return [{ total: 20 }];
        if (/COUNT\(/i.test(q)) return [{ total: 0 }];
        return undefined;
      }
    });

    const out = await runKeywordFleetDispatch({
      sql: standaloneDispatchSql,
      env: { TARGET_KEYWORD: 'all', WORKSPACE_ID: 'all', DYNAMIC_SHARD_SIZING: 'true' }
    });
    assert.equal(out.phase1aTaskCount, 0);
    assert.ok(out.phase1bTaskCount >= 1);
    assert.match(out.manifestKey, /^daily-pulse:keyword_sweep:all:/);

    const loaded = await loadDailyPulseManifestSnapshot(standaloneDispatchSql, out.manifestKey);
    assert.deepEqual([loaded.serpKeywordIds, loaded.velocityKeywordIds, loaded.expansionKeywordIds, loaded.softWallClockHit, loaded.transientDeferredCount],
      [[], [], [], false, 0]);
    await recordDailyPulseTransientDeferrals(standaloneDispatchSql, { manifestKey: out.manifestKey, workerIndex: 0, deferredCount: 25 });
    await recordDailyPulseSoftWallClockHit(standaloneDispatchSql, { manifestKey: out.manifestKey, workerIndex: 0, remainingCount: 15 });
    const afterStamp = await loadDailyPulseManifestSnapshot(standaloneDispatchSql, out.manifestKey);
    assert.deepEqual([afterStamp.softWallClockHit, afterStamp.transientDeferredCount], [true, 25]);

    // Folder-scoped standalone-only run (0 keywords in folder, 12 existing campaign_tracked_pins)
    const folderOnlySql = createMockSql((q, vals) => {
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ id: 88, name: 'Tracked Only', description: '', metadata: {}, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, workspace_id: 3, workspace_default_serp_top_n: 25 }];
      }
      if (/COUNT\(DISTINCT pool_pins\.pin_id\)/i.test(q)) return [{ remaining: 12 }];
      if (/INSERT INTO trends_cache/i.test(q)) { cache.set(`${vals[0]}:${vals[1]}`, unwrapJsonb(vals[2])); return []; }
      return [];
    });
    const folderOut = await runKeywordFleetDispatch({
      sql: folderOnlySql,
      env: { FOLDER_ID: '88', WORKSPACE_ID: '3', DYNAMIC_SHARD_SIZING: 'true', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.equal(folderOut.phase1aTaskCount, 0);
    assert.ok(folderOut.phase1bTaskCount >= 1);
    assert.match(folderOut.manifestKey, /^daily-pulse:folder_pin_partition:f88:/);

    // 0 keywords AND 0 standalone pins -> manifestKey MUST remain empty with 0 trends_cache writes
    const emptySql = createMockSql((q) => (/COUNT\(/i.test(q) ? [{ total: 0 }] : []));
    const emptyOut = await runKeywordFleetDispatch({
      sql: emptySql, env: { TARGET_KEYWORD: 'all', WORKSPACE_ID: 'all', DYNAMIC_SHARD_SIZING: 'true' }
    });
    assert.deepEqual([emptyOut.taskCount, emptyOut.manifestKey], [0, '']);
    assert.equal(emptySql.calls.some((c) => /trends_cache/i.test(c.sql)), false);
  });
});

describe('169.4 Stage 2 Pass 2 Resume Gating — Run #1 PidgetsDeferred Repro & Zero False Positives', () => {
  it('triggers Pass 2 on transient_deferred_count > 0 across overnight & manual runs, keeps clean zero false positives, and enforces cap & no_progress', async () => {
    let remainingInDb = 50;
    const { sql } = makeTrendsCacheStoreSql({ remainingFn: () => remainingInDb });
    const fixedNow = Date.parse('2026-12-22T05:00:00.000Z');
    const manifestKey = 'daily-pulse:keyword_sweep:all:1700000099:run1repro';
    await saveDailyPulseManifestSnapshot(sql, { key: manifestKey, mode: 'keyword_sweep', velocityKeywordIds: [] });

    // 1. Clean completion (0 wall-clock, 0 transient deferrals) -> NO spurious Pass 2 & zero false "unhydratable" label
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    let cleanRes;
    try {
      cleanRes = await evaluateAndDispatchDailyPulseResume(sql, {
        env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: manifestKey }, manifestKey, nowMs: fixedNow
      });
    } finally {
      console.log = origLog;
    }
    assert.deepEqual([cleanRes.needs_resume, cleanRes.resume_dispatched, cleanRes.remaining_due, cleanRes.transient_deferred_count, cleanRes.reason],
      [false, false, 50, 0, 'phase1b_clean_no_wall_clock_hit']);
    assert.equal(logs.some((l) => /unhydratable/i.test(l)), false);

    // 2. Run #1 repro: Shard 16 records 50 PidgetsDeferred (STAGE1B_RESULT=success, softWallClockHit=false) -> Pass 2 triggered!
    await recordDailyPulseTransientDeferrals(sql, { manifestKey, workerIndex: 16, deferredCount: 50, nowMs: fixedNow });
    const run1Res = await evaluateAndDispatchDailyPulseResume(sql, {
      env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: manifestKey }, manifestKey, nowMs: fixedNow + 5_000
    });
    assert.deepEqual([run1Res.needs_resume, run1Res.resume_dispatched, run1Res.resume_count, run1Res.remaining_due, run1Res.transient_deferred_count, run1Res.reason],
      [true, false, 1, 50, 50, 'in_dag_resume_requested']);

    // 3. Monotonic no_progress halts when remaining stays 50; progress (50 -> 10) resumes #2; #3 hits MAX=2 cap
    const stalled = await evaluateAndDispatchDailyPulseResume(sql, {
      env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: manifestKey }, manifestKey, nowMs: fixedNow + 10_000
    });
    assert.deepEqual([stalled.needs_resume, stalled.reason, stalled.prev_remaining_due], [false, 'no_progress', 50]);

    remainingInDb = 10;
    const r2 = await evaluateAndDispatchDailyPulseResume(sql, {
      env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: manifestKey }, manifestKey, nowMs: fixedNow + 15_000
    });
    assert.deepEqual([r2.needs_resume, r2.resume_count, r2.remaining_due], [true, 2, 10]);

    remainingInDb = 5;
    const capped = await evaluateAndDispatchDailyPulseResume(sql, {
      env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: manifestKey }, manifestKey, nowMs: fixedNow + 20_000
    });
    assert.deepEqual([capped.needs_resume, capped.capped, capped.reason], [false, true, 'max_resumes_reached']);

    // 4. remaining_due === 0 completes cleanly even if transient_deferred_count > 0; manual mode dispatches HTTP self-resume
    remainingInDb = 0;
    const doneRes = await evaluateAndDispatchDailyPulseResume(sql, {
      env: { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight', MANIFEST_KEY: manifestKey }, manifestKey, nowMs: fixedNow + 25_000
    });
    assert.deepEqual([doneRes.needs_resume, doneRes.reason], [false, 'complete']);

    remainingInDb = 25;
    const dispatches = [];
    const manualRes = await evaluateAndDispatchDailyPulseResume(sql, {
      env: { APP_PUBLIC_URL: 'https://app.example.test', API_SECRET_KEY: 'sk_pr36', STAGE1B_RESULT: 'success', MANIFEST_KEY: manifestKey },
      manifestKey, workspaceId: 9, nowMs: fixedNow + 30_000,
      fetchImpl: async (u, init) => { dispatches.push({ u: String(u), body: JSON.parse(String(init.body)) }); return okJson({ ok: true }, 202); },
      sleepImpl: async () => {}
    });
    assert.deepEqual([manualRes.needs_resume, manualRes.resume_dispatched, manualRes.transient_deferred_count, dispatches.length, dispatches[0].body.enable_serp_harvest],
      [true, true, 50, 1, false]);

    // 5. Full Stage 2 runKeywordFleetConsolidate propagates manifest.transientDeferredCount end-to-end (standalone-only, overnight)
    const { sql: consSql, cache: consCache, mkKey: consMk } = makeTrendsCacheStoreSql({ remainingFn: () => 50 });
    const consKey = 'daily-pulse:keyword_sweep:w7:1700000100:cons';
    consCache.set(consMk('daily_pulse_manifest', consKey), {
      mode: 'keyword_sweep', workspace_id: 7, serp_keyword_ids: [], velocity_keyword_ids: [], expansion_keyword_ids: [],
      soft_wall_clock_hit: false, transient_deferred_count: 50
    });
    const consOut = await runKeywordFleetConsolidate({
      sql: consSql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: '7', TARGET_KEYWORD: 'all', TRIGGER_SOURCE: 'overnight', STAGE1B_RESULT: 'success', MANIFEST_KEY: consKey }
    });
    assert.deepEqual([consOut.needs_resume, consOut.resume_dispatched, consOut.resume.transient_deferred_count, consOut.resume.reason],
      [true, false, 50, 'in_dag_resume_requested']);
  });
});
