/**
 * tests/171-pr36-pidgets-envoy-pacing-and-429-failfast.test.mjs
 *
 * PR #36 Option A Deterministic Regression Suite (`<= 490 NL`, `0` `node:fs`, `0` real wall-clock waits):
 *  1. `extractRetryAfterHeader` (`retry-after` + `x-retry-after` fallback) & `isPinterestRateLimitedHeader`.
 *  2. `globalPidgetsCircuitBreaker` immediate trip on 1st 429 honoring 600s cooldown (`maxRetryAfterMs: 600_000`),
 *     `failureThreshold: 5` preserved on 5xx/timeout, and `[5s, 180s]` default clamp on `www`/`trends`/`api`.
 *  3. L2 `widgets` pacing (C=1, 1200..1500ms nominal, 0ms idle first call, monotonic RTT-independent slots, deterministic test mode)
 *     + proactive 8-sample `p95 >= 1000ms` latency step-down (widened `1800..2200ms` spacing) + `<800ms` recovery.
 *  4. Open-breaker short-circuit ordering in `pinterestFetch` & `fetchPinsBatchFromPidgets` (`0` pacer slot reservations,
 *     `0` sleeps when already OPEN, and post-pacer sibling-trip recheck before `canExecute()`).
 *  5. End-to-end `retryAfter` propagation through `fetchPinsBatchFromPidgets`, `CircuitBreakerOpenError`,
 *     `related-pin-hydrator.mjs`, `pins-helpers.mjs`, and `surface-pidgets-pretriage.mjs`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractRetryAfterHeader,
  isPinterestRateLimitedHeader,
  parseRetryAfterSeconds
} from '../src/core/pinterest/client-transport.mjs';
import {
  CircuitBreakerOpenError,
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
} from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { pinterestFetch, pinterestRequestJson } from '../src/core/pinterest/client.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { trackRelatedPinCandidatesBatch } from '../src/modules/pins/related-pin-tracker.mjs';
import { resolveLivePinForSync } from '../src/routes/pins-helpers.mjs';
import { pretriageCandidatesWithPidgets } from '../src/modules/newborn/surface-pidgets-pretriage.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { syncCompetitorBoardPins } from '../src/modules/creators/boards-pins-sync.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const PIDGETS_URL = 'https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=910000000001';
const AimdCtor = globalPinterestAimdController.constructor;
const BreakerCtor = globalPidgetsCircuitBreaker.constructor;

function resetAll() {
  globalPinterestCircuitBreaker.reset();
  globalPinterestAuthCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  globalTrendsCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
  globalPinterestAimdController.reset();
}

describe('171.1 Header Extraction SSOT (retry-after, x-retry-after, x-pinterest-rate-limited)', () => {
  it('prefers retry-after, falls back to x-retry-after, and detects x-pinterest-rate-limited on Envoy responses', async () => {
    const rPrimary = new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '420', 'x-retry-after': '600' } });
    const rFallback = new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'TRUE' } });
    const rEmptyPrimary = new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '   ', 'x-retry-after': '540' } });
    const rNone = new Response('OK', { status: 200 });

    assert.equal(extractRetryAfterHeader(rPrimary), '420');
    assert.equal(extractRetryAfterHeader(rFallback), '600');
    assert.equal(extractRetryAfterHeader(rEmptyPrimary), '540');
    assert.equal(extractRetryAfterHeader(rNone), null);
    assert.deepEqual(
      [isPinterestRateLimitedHeader(rPrimary), isPinterestRateLimitedHeader(rFallback), isPinterestRateLimitedHeader(rNone)],
      [false, true, false]
    );
    assert.deepEqual(
      [parseRetryAfterSeconds('600', null), parseRetryAfterSeconds('12.2', null), parseRetryAfterSeconds('bad', null), parseRetryAfterSeconds(null, null)],
      [600, 13, null, null]
    );

    // Envoy x-pinterest-rate-limited: true on HTTP 403 or 200 must NEVER be exempted on widgets.pinterest.com
    resetAll();
    try {
      const res403Rl = await pinterestFetch(PIDGETS_URL, {
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: globalPinterestAimdController,
        fetchImpl: async () => new Response('Rate Limited', {
          status: 403,
          headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' }
        })
      });
      assert.equal(res403Rl.status, 403);
      assert.equal(globalPidgetsCircuitBreaker.getState().state, 'OPEN');
      assert.ok(globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 590_000);

      // pinterestRequestJson also normalizes x-pinterest-rate-limited: true to status 429 + x-retry-after
      resetAll();
      const jsonRl = await pinterestRequestJson(PIDGETS_URL, {
        endpointKey: 'pidgets',
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: globalPinterestAimdController,
        fetchImpl: async () => new Response('{"status":"failure"}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' }
        })
      });
      assert.deepEqual([jsonRl.ok, jsonRl.status, jsonRl.retryAfter, jsonRl.rateLimited], [false, 429, '600', true]);
      assert.equal(globalPidgetsCircuitBreaker.getState().state, 'OPEN');
    } finally {
      resetAll();
    }
  });
});

describe('171.2 Circuit Breaker — Pidgets Immediate 429 600s Cooldown & Host Isolation', () => {
  it('trips globalPidgetsCircuitBreaker immediately on 1st 429 honoring 600s while keeping 5xx threshold=5 and www/trends/api 180s cap', () => {
    resetAll();
    try {
      const t0 = 1_760_000_000_000;
      // 1. Pidgets: 1st 429 trips immediately with consecutiveFailures=1 and full 600s cooldown
      globalPidgetsCircuitBreaker.recordFailure(429, t0, '600');
      assert.deepEqual(
        [globalPidgetsCircuitBreaker.getState(t0).state, globalPidgetsCircuitBreaker.getState(t0).consecutiveFailures, globalPidgetsCircuitBreaker.openUntil],
        ['OPEN', 1, t0 + 600_000]
      );
      assert.equal(globalPidgetsCircuitBreaker.getRemainingCooldownMs(t0 + 10_000), 590_000);

      // 2. Pidgets: 5xx & TimeoutError still strictly require failureThreshold=5
      globalPidgetsCircuitBreaker.reset();
      for (let i = 0; i < 4; i++) {
        globalPidgetsCircuitBreaker.recordFailure(i % 2 === 0 ? 503 : null, i % 2 === 0 ? t0 : { now: t0, error: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) });
        assert.equal(globalPidgetsCircuitBreaker.getState(t0).state, 'CLOSED', `Failure ${i + 1}/5 must stay CLOSED`);
      }
      globalPidgetsCircuitBreaker.recordFailure(502, t0);
      assert.deepEqual([globalPidgetsCircuitBreaker.getState(t0).state, globalPidgetsCircuitBreaker.getState(t0).consecutiveFailures], ['OPEN', 5]);

      // 3. Prod jitter on immediateTripOn429 breaker NEVER shrinks below authoritative Retry-After
      const prodPidgetsCb = new BreakerCtor({
        host: 'pidgets', failureThreshold: 5, baseCooldownMs: 15_000, maxCooldownMs: 600_000,
        maxRetryAfterMs: 600_000, immediateTripOn429: true, jitterRatio: 0.2, randomFn: () => 0.0
      });
      prodPidgetsCb.recordFailure(429, t0, '600');
      assert.equal(prodPidgetsCb.openUntil, t0 + 600_000, 'Jitter must never probe early before authoritative 600s ban');
      prodPidgetsCb.reset();
      prodPidgetsCb.recordFailure(429, t0, '60');
      assert.ok(prodPidgetsCb.openUntil >= t0 + 60_000, 'Jitter must never shrink shorter Retry-After');

      // 4. www / www_auth / trends / api keep default immediateTripOn429=false & [5s, 180s] Retry-After clamp
      for (const cb of [globalPinterestCircuitBreaker, globalPinterestAuthCircuitBreaker, globalTrendsCircuitBreaker, globalPinterestApiCircuitBreaker]) {
        cb.reset();
        cb.recordFailure(429, t0, '600');
        assert.equal(cb.getState().state, 'CLOSED', `${cb.host} must not trip on 1st 429`);
        cb.trip('HTTP 429', t0, '600');
        assert.equal(cb.openUntil, t0 + 180_000, `${cb.host} must preserve 180s Retry-After cap`);
        cb.reset();
      }
    } finally {
      resetAll();
    }
  });
});

describe('171.3 L2 Widgets Pacing (C=1, 1200..1500ms), Sliding-Window Latency Step-Down & Deterministic Test Speed', () => {
  it('spaces widgets monotonically independent of RTT, backs off on p95>=1000ms, recovers <800ms, and adds 0ms real sleep in offline tests', async () => {
    let fakeNow = 100_000;
    const sleeps = [];
    const aimd = new AimdCtor({
      nowFn: () => fakeNow,
      sleepFn: async (ms) => { sleeps.push(ms); fakeNow += ms; },
      randomFn: () => 0.0
    });

    assert.equal(aimd.getLimit('widgets'), 1);
    assert.deepEqual(aimd.getHostPacingRangeMs('widgets'), { minMs: 1200, maxMs: 1500 });

    // 1. First call on idle host incurs 0ms wait; subsequent calls launch every 1200ms regardless of RTT
    const launchTimes = [];
    for (const rtt of [150, 450, 120, 480]) {
      const waitMs = await aimd.paceHostRequest('widgets');
      launchTimes.push({ t: fakeNow, waitMs });
      fakeNow += rtt;
    }
    assert.equal(launchTimes[0].waitMs, 0, 'First idle widgets call must incur 0ms overhead');
    assert.deepEqual(
      launchTimes.map((x) => x.t),
      [100_000, 101_200, 102_400, 103_600],
      'Launch spacing must stay strictly >= 1200ms regardless of 120ms vs 480ms geographic RTT'
    );
    assert.deepEqual(sleeps, [1050, 750, 1080]);

    // After idle gap (>1200ms), next request again incurs 0ms wait
    fakeNow += 5_000;
    assert.equal(await aimd.paceHostRequest('widgets'), 0);

    // 2. Sliding 8-sample window: p95 >= 1000ms widens pacing to 1800..2200ms
    for (let i = 0; i < 8; i++) aimd.recordSuccess('widgets', 250, 200);
    assert.equal(aimd.getLimit('widgets'), 1);
    // 9th sample spikes to 1277ms -> immediately shifts sliding window p95 to 1277ms >= 1000ms
    aimd.recordSuccess('widgets', 1277, 200);
    assert.deepEqual(
      [aimd.getLimit('widgets'), aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, aimd.getHostPacingRangeMs('widgets').minMs],
      [1, true, 1800]
    );

    // Verify degraded pacing interval is >= 1800ms
    const degSleeps = [];
    let degNow = 200_000;
    const wA = await aimd.paceHostRequest('widgets', { nowFn: () => degNow, sleepFn: async (ms) => { degSleeps.push(ms); degNow += ms; }, randomFn: () => 0 });
    const wB = await aimd.paceHostRequest('widgets', { nowFn: () => degNow, sleepFn: async (ms) => { degSleeps.push(ms); degNow += ms; }, randomFn: () => 0 });
    assert.deepEqual([wA, wB, degSleeps], [0, 1800, [1800]]);

    // 3. Hysteresis deadband [800ms, 1000ms): 7x 200ms + 1x 900ms does NOT recover
    for (let i = 0; i < 7; i++) aimd.recordSuccess('widgets', 200, 200);
    aimd.recordSuccess('widgets', 900, 200);
    assert.deepEqual([aimd.getLimit('widgets'), aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded], [1, true]);

    // 4. Clean 8-sample fast window (<800ms) recovers pacingDegraded -> false and returns to 1200..1500ms pacing
    for (let i = 0; i < 7; i++) aimd.recordSuccess('widgets', 220, 200);
    assert.equal(aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, true, '900ms still in sliding window until 8th clean fast sample');
    aimd.recordSuccess('widgets', 220, 200);
    assert.deepEqual(
      [aimd.getLimit('widgets'), aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, aimd.getHostPacingRangeMs('widgets').minMs],
      [1, false, 1200]
    );

    // 5. Default test-mode controller executes full slot math with 0ms real wall-clock delay; explicit enableHostPacing honors AbortSignal
    const testDefaultAimd = new AimdCtor({ nowFn: () => 50_000, randomFn: () => 0 });
    assert.equal(testDefaultAimd.enableHostPacing, false);
    const tStart = Date.now();
    const d0 = await testDefaultAimd.paceHostRequest('widgets');
    const d1 = await testDefaultAimd.paceHostRequest('widgets');
    assert.deepEqual([d0, d1, testDefaultAimd.getSnapshot()['widgets.pinterest.com'].nextSlotMs], [0, 1200, 52_400]);
    assert.ok(Date.now() - tStart < 200, 'Offline test mode must not burn real wall-clock sleep');

    const prodPacedAimd = new AimdCtor({ enableHostPacing: true, nowFn: () => 60_000, randomFn: () => 0 });
    await prodPacedAimd.paceHostRequest('widgets');
    const ac = new AbortController();
    ac.abort(new DOMException('cancelled', 'AbortError'));
    await assert.rejects(() => prodPacedAimd.paceHostRequest('widgets', { signal: ac.signal }), (e) => e?.name === 'AbortError');
  });
});

describe('171.4 Open-Breaker Short-Circuit Ordering (pinterestFetch & fetchPinsBatchFromPidgets)', () => {
  it('never advances pacer slots or sleeps when breaker is OPEN, rechecks after pacer wake, and short-circuits remaining batch chunks in <1ms', async () => {
    resetAll();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      // 1. Breaker already OPEN -> 0 pacer reservations, 0 sleeps, 0 fetches, accurate retryAfterSeconds=600
      const pacerSleeps = [];
      const aimdOpen = new AimdCtor({
        nowFn: () => 500_000,
        sleepFn: async (ms) => { pacerSleeps.push(ms); },
        randomFn: () => 0
      });
      globalPidgetsCircuitBreaker.trip('HTTP 429', Date.now(), '600');
      let fetchCalls = 0;
      await assert.rejects(
        () => pinterestFetch(PIDGETS_URL, {
          circuitBreaker: globalPidgetsCircuitBreaker,
          aimdController: aimdOpen,
          fetchImpl: async () => { fetchCalls += 1; return okJson({ data: [] }); }
        }),
        (err) => err instanceof CircuitBreakerOpenError && err.host === 'pidgets' && err.retryAfterSeconds >= 595 && err.remainingSeconds >= 595
      );
      assert.deepEqual(
        [fetchCalls, pacerSleeps.length, aimdOpen.getSnapshot()['widgets.pinterest.com'].nextSlotMs],
        [0, 0, 0],
        'Already-OPEN breaker must never reserve/advance pacer slots or sleep'
      );

      // 2. Sibling trips breaker WHILE Request 2 is sleeping inside paceHostRequest -> post-pacer recheck blocks Request 2 before canExecute()
      resetAll();
      let wakeReq2 = null;
      let req2SleepStarted = null;
      const req2Waiting = new Promise((r) => { req2SleepStarted = r; });
      const sibAimd = new AimdCtor({
        nowFn: () => 700_000,
        sleepFn: async () => {
          req2SleepStarted();
          await new Promise((r) => { wakeReq2 = r; });
        },
        randomFn: () => 0
      });
      let sibFetchCount = 0;
      let releaseReq1Fetch = null;
      const req1FetchStarted = new Promise((r) => { releaseReq1Fetch = r; });
      let finishReq1 = null;
      const req1Promise = pinterestFetch(PIDGETS_URL, {
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: sibAimd,
        fetchImpl: async () => {
          sibFetchCount += 1;
          releaseReq1Fetch();
          await new Promise((r) => { finishReq1 = r; });
          return new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' } });
        }
      });
      await req1FetchStarted;
      const req2Promise = pinterestFetch(PIDGETS_URL, {
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: sibAimd,
        fetchImpl: async () => { sibFetchCount += 1; return okJson({ data: [] }); }
      });
      await req2Waiting;
      finishReq1();
      const res1 = await req1Promise;
      assert.equal(res1.status, 429);
      assert.equal(globalPidgetsCircuitBreaker.isOpen(), true);
      // Now wake Req 2 from pacer sleep -> must reject with CircuitBreakerOpenError(retryAfterSeconds~600) & 0 extra fetches
      wakeReq2();
      await assert.rejects(
        () => req2Promise,
        (err) => err instanceof CircuitBreakerOpenError && err.host === 'pidgets' && err.retryAfterSeconds >= 595
      );
      assert.equal(sibFetchCount, 1, 'Queued sibling waking after breaker trip must NOT execute HTTP fetch');

      // 3. Queued Request 2 paces pre-acquire (0 AIMD slots held while sleeping), then rejects post-AIMD with 0 HTTP fetches once breaker opens
      resetAll();
      let prePacerCalls = 0;
      let secondFetchCalls = 0;
      const aimdPermit = new AimdCtor({ profiles: { 'widgets.pinterest.com': { start: 1, min: 1, max: 1 } } });
      const origPace = aimdPermit.paceHostRequest.bind(aimdPermit);
      aimdPermit.paceHostRequest = async (...args) => { prePacerCalls += 1; return origPace(...args); };
      let finishFirst = null;
      const firstStarted = new Promise((r) => { finishFirst = r; });
      let resolveFirstResp = null;
      const pFirst = pinterestFetch(PIDGETS_URL, {
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: aimdPermit,
        fetchImpl: async () => {
          finishFirst();
          await new Promise((r) => { resolveFirstResp = r; });
          return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '600' } });
        }
      });
      await firstStarted;
      const pSecond = pinterestFetch(PIDGETS_URL, {
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: aimdPermit,
        fetchImpl: async () => { secondFetchCalls += 1; return okJson({ data: [] }); }
      });
      resolveFirstResp();
      await pFirst;
      await assert.rejects(() => pSecond, (e) => e instanceof CircuitBreakerOpenError && e.retryAfterSeconds >= 595);
      assert.deepEqual([prePacerCalls, secondFetchCalls], [2, 0], 'Pre-acquire pacing runs before AIMD acquire, and post-AIMD breaker recheck blocks fetch');

      // 4. Multi-chunk fetchPinsBatchFromPidgets (250 pins = 5 chunks): Chunk 1 hits 429 -> remaining 4 chunks short-circuit with 0 aimd/fetch calls
      resetAll();
      let batchFetches = 0;
      let aimdRunCalls = 0;
      const trackedAimd = new AimdCtor({ nowFn: () => 800_000, randomFn: () => 0 });
      const origRun = trackedAimd.run.bind(trackedAimd);
      trackedAimd.run = async (...args) => { aimdRunCalls += 1; return origRun(...args); };
      const ids250 = Array.from({ length: 250 }, (_, i) => String(920000000000 + i));
      const retrySleeps = [];
      const batchMap = await withMockedGlobalFetch(async () => {
        batchFetches += 1;
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' }
        });
      }, () => fetchPinsBatchFromPidgets(ids250, {
        concurrency: 1,
        circuitBreaker: globalPidgetsCircuitBreaker,
        aimdController: trackedAimd,
        retrySleepFn: async (ms) => { retrySleeps.push(ms); }
      }));
      assert.deepEqual(
        [batchFetches, aimdRunCalls, retrySleeps.length, batchMap.ok, batchMap.failedChunks, batchMap.rateLimited, batchMap.retryAfter],
        [1, 1, 0, false, 5, true, 600]
      );
      assert.equal(batchMap.size, 250);
      assert.equal(batchMap.get(ids250[0])?.retryAfter, 600);
      assert.ok(batchMap.get(ids250[249])?.retryAfter >= 595 && batchMap.get(ids250[249])?.rate_limited === true);
    } finally {
      console.warn = origWarn;
      resetAll();
    }
  });
});

describe('171.5 Full retryAfter Propagation Across All Downstream Pidgets Callers', () => {
  it('propagates exact Envoy 600s retryAfter through related-pin-hydrator, pins-helpers, and surface-pidgets-pretriage', async () => {
    resetAll();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      // 1. fetchPinsBatchFromPidgets -> resolveLivePinForSync(mode=repins)
      await withMockedGlobalFetch(async () => new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' } }), async () => {
        const repins1 = await resolveLivePinForSync('930000000001', { mode: 'repins' });
        assert.deepEqual([repins1.ok, repins1.status, repins1.rate_limited, repins1.retry_after], [false, 429, true, 600]);
        const repins2 = await resolveLivePinForSync('930000000002', { mode: 'repins' });
        assert.deepEqual([repins2.ok, repins2.status, repins2.rate_limited], [false, 429, true]);
        assert.ok(repins2.retry_after >= 595 && repins2.retry_after <= 600, `Expected ~600s, got ${repins2.retry_after}`);
      });

      // 2. related-pin-tracker.mjs: 100% Zero-VPS-Egress (0 Pidgets calls even when Pidgets breaker is OPEN)
      globalPidgetsCircuitBreaker.trip('HTTP 429', Date.now(), '600');
      const trkSql = createMockSql((q) => {
        if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
        if (/FROM candidate_graph_nodes/i.test(q)) return [{ seed_pin_id: '930000000000', candidate_pin_id: '930000000010', title: 'CGN Pin', saves: 250, repins: 20 }];
        return [];
      });
      await withMockedGlobalFetch(async () => { throw new Error('unexpected_vps_egress'); }, async () => {
        const trk = await trackRelatedPinCandidatesBatch({ sql: trkSql, seedPinId: '930000000000', candidatePinIds: ['930000000010'], watchlistOnly: true, workspaceId: 1 });
        assert.deepEqual([trk.success, trk.tracked_pin_ids], [true, ['930000000010']]);
      });

      // 3. surface-pidgets-pretriage.mjs: HTTP 429, open breaker, unparseable header fallback, thrown CB, default concurrency=2
      resetAll();
      const rt429 = new NewbornCookieRouter({
        rawCookie: '', pidgetsBreaker: globalPidgetsCircuitBreaker, dispatcher: null,
        fetchImpl: async () => new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600' } })
      });
      const pre1 = await pretriageCandidatesWithPidgets(['930000000020'], rt429);
      assert.deepEqual([pre1.rateLimited, pre1.breakerOpen, pre1.lastStatus, pre1.retryAfter], [true, true, 429, 600]);
      const preOpen = await pretriageCandidatesWithPidgets(['930000000021'], rt429);
      assert.ok(preOpen.rateLimited && preOpen.breakerOpen && preOpen.retryAfter >= 595 && preOpen.retryAfter <= 600);

      // P3-4: Unparseable retryAfter string on recorded 429 falls back to open-breaker remaining cooldown
      resetAll();
      const preBadHdr = await pretriageCandidatesWithPidgets(['930000000023'], {
        pidgetsBreaker: globalPidgetsCircuitBreaker,
        requestJson: async () => {
          globalPidgetsCircuitBreaker.trip('HTTP 429', Date.now(), '45');
          return { ok: false, status: 429, retryAfter: 'not-a-number', breakerRecorded: true, data: null };
        }
      });
      assert.ok(preBadHdr.rateLimited && preBadHdr.retryAfter >= 595 && preBadHdr.retryAfter <= 600, `Expected ~600s fallback, got ${preBadHdr.retryAfter}`);

      resetAll();
      const preThrown = await pretriageCandidatesWithPidgets(['930000000022'], {
        pidgetsBreaker: globalPidgetsCircuitBreaker,
        requestJson: async () => { throw new CircuitBreakerOpenError('open', { host: 'pidgets', retryAfterSeconds: 515 }); }
      });
      assert.deepEqual([preThrown.rateLimited, preThrown.breakerOpen, preThrown.retryAfter], [true, true, 515]);

      resetAll();
      let [inFlight, peakInFlight] = [0, 0];
      const ids300 = Array.from({ length: 300 }, (_, i) => String(940000000000 + i));
      await pretriageCandidatesWithPidgets(ids300, {
        pidgetsBreaker: globalPidgetsCircuitBreaker,
        requestJson: async () => {
          inFlight += 1; peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setImmediate(r)); inFlight -= 1;
          return { ok: true, status: 200, data: { data: [] } };
        }
      });
      assert.ok(peakInFlight >= 1 && peakInFlight <= 2, `Expected default pretriage concurrency <= 2, got ${peakInFlight}`);

      // 4. P3-5: Section-only Pidgets 429 surfaces retry_after out of syncCompetitorBoardPins (120s preserved, not overwritten)
      resetAll();
      const secSql = createMockSql((q) => (/FROM competitor_profiles/i.test(q) ? [{ id: 77, username: 'chef_sec' }] : []));
      const secOut = await syncCompetitorBoardPins(secSql, 77, 'chef_sec', { board_id: 'b_sec', name: 'Sec', url: '/chef_sec/sec/', section_count: 1 }, {
        usePidgets: true, useBoardFeed: false,
        fetchBoardPinsPidgetsFn: async () => ({ ok: true, status: 200, pins: [] }),
        fetchBoardRssPubDatesFn: async () => ({ ok: true, status: 200, pubDatesByPinId: new Map() }),
        fetchBoardSectionsFn: async () => ({ ok: true, status: 200, sections: [{ id: 'sec_rl' }] }),
        fetchSectionPinsPidgetsFn: async () => ({ ok: false, status: 429, rate_limited: true, retryAfter: 120, error: 'HTTP 429', pins: [] }),
        fetchPinsBatchFromPidgetsFn: async () => new Map()
      });
      assert.deepEqual([secOut.rate_limited, secOut.rate_limited_host, secOut.retry_after], [true, 'pidgets', 120]);

      // 5. P2-1 & P3-3: HTTP routes forward Retry-After + X-Circuit-Breaker + retry_after on initial 429
      resetAll();
      const routeSql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
        if (/FROM public\.competitor_profiles|FROM competitor_profiles/i.test(q)) {
          return [{ id: 77, username: 'chef_preview', display_name: 'Chef', website_url: 'https://chef.test', metadata: { domain_verified: true }, has_full_sweep: true, owned: true, is_active_in_ws: true }];
        }
        return [];
      });
      const wsHeaders = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
      const app = makeTestApp({ sql: routeSql, env: {} });
      try {
        await withMockedGlobalFetch(async () => new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' } }), async () => {
          const qpRes = await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: wsHeaders, payload: { competitor_id: 77, mode: 'quick_peek_pin', pin_id: '950000000001' } });
          assert.deepEqual([qpRes.statusCode, qpRes.headers['retry-after'], qpRes.headers['x-circuit-breaker'], qpRes.json().retry_after, qpRes.json().host, qpRes.json().code], [429, '600', 'OPEN', 600, 'pidgets', 'PINTEREST_RATE_LIMITED']);
        });
        resetAll();
        await withMockedGlobalFetch(async (u) => (String(u).includes('widgets.pinterest.com') ? new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '540' } }) : new Response('<rss><channel></channel></rss>', { status: 200 })), async () => {
          const lpRes = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/latest-pins', headers: wsHeaders });
          assert.deepEqual([lpRes.statusCode, lpRes.headers['retry-after'], lpRes.headers['x-circuit-breaker'], lpRes.json().retry_after], [429, '600', 'OPEN', 600]);
          assert.equal((await app.inject({ method: 'POST', url: '/api/pins/930000000000/related-pins/hydrate', headers: wsHeaders, payload: {} })).statusCode, 404);
        });
      } finally {
        await app.close();
      }
    } finally {
      console.warn = origWarn;
      resetAll();
    }
  });
});
