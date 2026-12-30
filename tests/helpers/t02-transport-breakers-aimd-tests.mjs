/**
 * tests/helpers/t02-transport-breakers-aimd-tests.mjs
 *
 * Suite 02: 4-host circuit breaker isolation, Retry-After clamping, and AimdConcurrencyController gating tests.
 */

import assert from 'node:assert/strict';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController,
  pinterestFetch
} from '../../src/core/pinterest/index.mjs';
import { globalPidgetsCircuitBreaker } from '../../src/core/pinterest/client.mjs';
import { resolvePinterestCircuitBreaker } from '../../src/core/pinterest/circuit-breaker-hosts.mjs';
import { withMockedGlobalFetch } from './mock-harness.mjs';

export async function runHostCircuitBreakerIsolationTests() {
  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    assert.equal(
      resolvePinterestCircuitBreaker('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=1'),
      globalPidgetsCircuitBreaker
    );
    assert.equal(
      resolvePinterestCircuitBreaker('https://www.pinterest.com/resource/PinResource/get/'),
      globalPinterestCircuitBreaker
    );
    assert.equal(
      resolvePinterestCircuitBreaker('https://trends.pinterest.com/top_trends_filtered/'),
      globalTrendsCircuitBreaker
    );
    assert.equal(
      resolvePinterestCircuitBreaker('https://api.pinterest.com/v3/pins/'),
      globalPinterestApiCircuitBreaker
    );
    assert.equal(
      new Set([
        globalPidgetsCircuitBreaker,
        globalPinterestCircuitBreaker,
        globalTrendsCircuitBreaker,
        globalPinterestApiCircuitBreaker
      ]).size,
      4,
      'All 4 Pinterest host circuit breakers must be distinct instances'
    );

    // Trends 429 trips ONLY globalTrendsCircuitBreaker; Pidgets & www stay CLOSED and operational
    await withMockedGlobalFetch(async (url) => {
      if (String(url).includes('trends.pinterest.com')) {
        return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '45' } });
      }
      return new Response('{"ok":true}', { status: 200 });
    }, async () => {
      for (let i = 0; i < 6 && globalTrendsCircuitBreaker.getState().state !== 'OPEN'; i++) {
        const res = await pinterestFetch('https://trends.pinterest.com/top_trends_filtered/');
        assert.equal(res.status, 429);
      }
      assert.equal(globalTrendsCircuitBreaker.getState().state, 'OPEN');
      assert.equal(globalPidgetsCircuitBreaker.getState().state, 'CLOSED');
      assert.equal(globalPinterestCircuitBreaker.getState().state, 'CLOSED');
      assert.equal(globalPinterestApiCircuitBreaker.getState().state, 'CLOSED');

      const pidgetsOk = await pinterestFetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=1');
      const wwwOk = await pinterestFetch('https://www.pinterest.com/pin/123456789012/');
      assert.equal(pidgetsOk.status, 200);
      assert.equal(wwwOk.status, 200);
    });

    // Retry-After clamping [5_000, 180_000] ms + HTTP-date + monotonic openUntil extension
    const now = 1_760_000_000_000;
    const detBreaker = new globalPinterestCircuitBreaker.constructor({ baseCooldownMs: 1_000, maxCooldownMs: 300_000, jitterRatio: 0 });

    // Lower clamp: 1s -> 5_000ms
    detBreaker.trip('HTTP 429', now, '1');
    assert.equal(detBreaker.getState(now).state, 'OPEN');
    assert.equal(detBreaker.openUntil, now + 5_000);

    // Upper clamp: 600s -> 180_000ms
    detBreaker.reset();
    detBreaker.trip('HTTP 429', now, '600');
    assert.equal(detBreaker.openUntil, now + 180_000);

    // HTTP-date parsing: now + 60s -> now + 60_000ms
    detBreaker.reset();
    const httpDate60s = new Date(now + 60_000).toUTCString();
    detBreaker.trip('HTTP 429', now, httpDate60s);
    assert.equal(detBreaker.openUntil, now + 60_000);

    // Monotonic openUntil while OPEN: shorter Retry-After never shrinks; longer extends
    detBreaker.recordFailure(429, now, '10');
    assert.equal(detBreaker.openUntil, now + 60_000, 'Shorter Retry-After must never shrink openUntil');
    detBreaker.recordFailure(429, now, '120');
    assert.equal(detBreaker.openUntil, now + 120_000, 'Longer Retry-After while OPEN must extend openUntil');
    detBreaker.reset();

    // Pidgets maxRetryAfterMs isolation (600s) + immediateTripOn429 while www/trends/api keep 180s clamp & threshold
    globalPidgetsCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.recordFailure(429, now, '600');
    assert.deepEqual(
      [globalPidgetsCircuitBreaker.getState(now).state, globalPidgetsCircuitBreaker.getState(now).consecutiveFailures, globalPidgetsCircuitBreaker.openUntil],
      ['OPEN', 1, now + 600_000],
      'Pidgets breaker must trip immediately on 1st 429 honoring 600s Retry-After'
    );
    globalPidgetsCircuitBreaker.reset();
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}

export async function runAimdControllerScalingTests() {
  const aimd = globalPinterestAimdController;
  aimd.reset();
  try {
    assert.ok(aimd && typeof aimd.acquire === 'function');

    // Host resolution & per-host profiles: widgets 1/1/1, www 4/1/8, trends 2/1/4, api 2/1/4
    assert.equal(aimd.resolveHost('https://widgets.pinterest.com/v3/pidgets/pins/info/'), 'widgets.pinterest.com');
    assert.equal(aimd.resolveHost('widgets'), 'widgets.pinterest.com');
    assert.equal(aimd.resolveHost('https://www.pinterest.com/pin/123/'), 'www.pinterest.com');
    assert.equal(aimd.resolveHost('https://trends.pinterest.com/top_trends_filtered/'), 'trends.pinterest.com');
    assert.equal(aimd.resolveHost('https://api.pinterest.com/v3/pins/'), 'api.pinterest.com');

    assert.equal(aimd.getLimit('widgets'), 1);
    assert.equal(aimd.getLimit('www'), 4);
    assert.equal(aimd.getLimit('trends'), 2);
    assert.equal(aimd.getLimit('api'), 2);

    // widgets profile stays strictly capped at max 1 even after 100 fast 2xx responses
    for (let i = 0; i < 100; i++) aimd.recordSuccess('widgets', 220, 200);
    assert.equal(aimd.getLimit('widgets'), 1, 'widgets concurrency must remain capped at max 1');

    // widgets proactive latency step-down (8-sample p95 >= 1000ms -> degraded 1800..2200ms pacing) & <800ms recovery
    for (let i = 0; i < 7; i++) aimd.recordSuccess('widgets', 220, 200);
    aimd.recordSuccess('widgets', 1100, 200);
    assert.equal(aimd.getLimit('widgets'), 1, 'widgets concurrency stays at 1 on p95 >= 1000ms');
    assert.equal(aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, true);
    assert.ok(aimd.getHostPacingRangeMs('widgets').minMs >= 1800);
    for (let i = 0; i < 8; i++) aimd.recordSuccess('widgets', 250, 200);
    assert.equal(aimd.getLimit('widgets'), 1, 'widgets clean 8-sample window < 800ms stays at C=1 and clears degraded pacing');
    assert.equal(aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, false);
    assert.equal(aimd.getHostPacingRangeMs('widgets').minMs, 1200);

    // Deterministic widgets pacing: 0ms on first idle call, 1200..1500ms on immediate second call
    const pacingSleeps = [];
    let fakeNow = 10_000;
    const w0 = await aimd.paceHostRequest('widgets', { nowFn: () => fakeNow, sleepFn: async (ms) => { pacingSleeps.push(ms); }, randomFn: () => 0 });
    const w1 = await aimd.paceHostRequest('widgets', { nowFn: () => fakeNow, sleepFn: async (ms) => { pacingSleeps.push(ms); }, randomFn: () => 0 });
    assert.deepEqual([w0, w1, pacingSleeps], [0, 1200, [1200]]);

    // Slow p95 gate on www: no +1 when 20-sample p95 >= 1500ms
    for (let i = 0; i < 18; i++) aimd.recordSuccess('www', 200, 200);
    aimd.recordSuccess('www', 1600, 200);
    aimd.recordSuccess('www', 1800, 200);
    assert.equal(aimd.getLimit('www'), 4, 'p95 >= 1500ms must suppress additive increase');

    // RT-NEW-15: www_auth gates additive 1 -> 2 increase on p95 < 3500ms (no ramp during 7500ms brownout)
    for (let i = 0; i < 40; i++) aimd.recordSuccess('www_auth', 7500, 200);
    assert.equal(aimd.getLimit('www_auth'), 1, 'www_auth must NOT ramp 1 -> 2 during 7500ms brownout');
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www_auth', 3500, 200);
    assert.equal(aimd.getLimit('www_auth'), 1, 'www_auth must NOT ramp 1 -> 2 at p95 === 3500ms ceiling');
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www_auth', 2200, 200);
    assert.equal(aimd.getLimit('www_auth'), 2, 'www_auth must ramp 1 -> 2 when p95 < 3500ms');
    aimd.reset('www_auth');

    // Additive increase on www: +1 after 20 consecutive healthy 2xx with p95 < 1500ms, capped at max 8
    for (let i = 0; i < 19; i++) aimd.recordSuccess('www', 220, 200);
    assert.equal(aimd.getLimit('www'), 4, 'Limit must not increase before 20 consecutive 2xx');
    aimd.recordSuccess('www', 220, 200);
    assert.equal(aimd.getLimit('www'), 5);
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 250, 200);
    assert.equal(aimd.getLimit('www'), 6);
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 250, 200);
    assert.equal(aimd.getLimit('www'), 7);
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 250, 200);
    assert.equal(aimd.getLimit('www'), 8);
    for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 250, 200);
    assert.equal(aimd.getLimit('www'), 8, 'www concurrency must stay capped at max 8');

    // Multiplicative decrease: Math.max(min, Math.floor(limit * 0.5)) on 429, 503, 403, timeout
    aimd.recordFailure('www', 429);
    assert.equal(aimd.getLimit('www'), 4);
    aimd.recordFailure('www', 503);
    assert.equal(aimd.getLimit('www'), 2);
    aimd.recordFailure('www', 403);
    assert.equal(aimd.getLimit('www'), 1);
    aimd.recordFailure('www', 403);
    assert.equal(aimd.getLimit('www'), 1, 'www concurrency must clamp at min 1');

    aimd.recordFailure('widgets', 'TIMEOUT');
    assert.equal(aimd.getLimit('widgets'), 1);

    // Non-throttle statuses (401, 412, 404) MUST NOT reduce concurrency
    aimd.recordFailure('trends', 401);
    aimd.recordFailure('trends', 412);
    aimd.recordFailure('trends', 404);
    assert.equal(aimd.getLimit('trends'), 2, '401/412/404 must leave concurrency unchanged');

    // acquire(), run(), getSnapshot(), reset()
    const release = await aimd.acquire('api');
    assert.equal(typeof release, 'function');
    release();
    const runOut = await aimd.run('api', async () => 'aimd-ok');
    assert.equal(runOut, 'aimd-ok');
    const snap = aimd.getSnapshot();
    assert.ok(snap && snap['widgets.pinterest.com'] && snap['www.pinterest.com'] && snap['trends.pinterest.com'] && snap['api.pinterest.com']);
    aimd.reset();
    assert.equal(aimd.getLimit('widgets'), 1);
    assert.equal(aimd.getLimit('www'), 4);
    assert.equal(aimd.getLimit('trends'), 2);
    assert.equal(aimd.getLimit('api'), 2);
  } finally {
    aimd.reset();
  }
}

export async function runLiveAimdFetchGatingTests() {
  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    // 1. Transport dispatch priority via pinterestFetch (custom fetchImpl > mocked globalThis.fetch > dispatcher.fetch)
    const dispatchCalls = [];
    const fakePool = { fetch: async () => { dispatchCalls.push('pool'); return new Response('pool', { status: 200 }); } };
    const fakeMultiOrigin = { getDispatcherForOrigin: () => fakePool, fetch: fakePool.fetch };

    const rCustom = await pinterestFetch('https://www.pinterest.com/pin/1/', {
      dispatcher: fakeMultiOrigin,
      fetchImpl: async () => { dispatchCalls.push('custom'); return new Response('custom', { status: 200 }); },
      circuitBreaker: globalPinterestCircuitBreaker
    });
    assert.equal(await rCustom.text(), 'custom');

    let mockedDispatcherSeen = 'unset';
    await withMockedGlobalFetch(async (_url, init) => {
      dispatchCalls.push('mocked');
      mockedDispatcherSeen = init?.dispatcher ?? null;
      return new Response('mocked', { status: 200 });
    }, async () => {
      const rMocked = await pinterestFetch('https://www.pinterest.com/pin/1/', {
        dispatcher: fakeMultiOrigin,
        circuitBreaker: globalPinterestCircuitBreaker
      });
      assert.equal(await rMocked.text(), 'mocked');
    });
    assert.equal(mockedDispatcherSeen, null, 'Mocked globalThis.fetch must not receive undici Pool dispatcher');
    assert.deepEqual(dispatchCalls, ['custom', 'mocked']);

    // 2. Live AIMD concurrency gating on pinterestFetch (halved limit=2 caps 6 concurrent calls at peakInFlight <= 2)
    globalPinterestAimdController.reset();
    globalPinterestAimdController.recordFailure('www.pinterest.com', 429);
    assert.equal(globalPinterestAimdController.getLimit('www'), 2);

    let inFlight = 0;
    let peakInFlight = 0;
    await withMockedGlobalFetch(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return new Response('{"ok":true}', { status: 200 });
    }, async () => {
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, i) => pinterestFetch(`https://www.pinterest.com/pin/1000000000${i}/`, {
          circuitBreaker: globalPinterestCircuitBreaker,
          aimdController: globalPinterestAimdController
        }))
      );
      assert.equal(responses.every((r) => r.status === 200), true);
    });
    assert.ok(peakInFlight >= 1 && peakInFlight <= 2, `Expected peakInFlight <= 2 under halved AIMD limit, got ${peakInFlight}`);
    assert.equal(globalPinterestAimdController.getSnapshot()['www.pinterest.com'].inFlight, 0, 'AIMD inFlight must drain back to 0');

    // 3. Queued acquire(host, signal) aborts cleanly on AbortController.abort() without leaking inFlight
    globalPinterestAimdController.reset();
    globalPinterestAimdController.recordFailure('trends', 429);
    assert.equal(globalPinterestAimdController.getLimit('trends'), 1);

    const releaseHeld = await globalPinterestAimdController.acquire('trends');
    const abortCtrl = new AbortController();
    const queuedAcq = globalPinterestAimdController.acquire('trends', abortCtrl.signal);
    abortCtrl.abort(new DOMException('Queued acquire cancelled', 'AbortError'));
    await assert.rejects(queuedAcq, (err) => err?.name === 'AbortError');
    await assert.rejects(globalPinterestAimdController.acquire('trends', abortCtrl.signal), (err) => err?.name === 'AbortError');
    releaseHeld();
    assert.equal(globalPinterestAimdController.getSnapshot()['trends.pinterest.com'].inFlight, 0, 'Aborted queued acquire must never leak inFlight');
    const releaseAfter = await globalPinterestAimdController.acquire('trends');
    releaseAfter();
    assert.equal(globalPinterestAimdController.getSnapshot()['trends.pinterest.com'].inFlight, 0);

    // 4. CircuitBreaker probeTimeoutMs auto-reclaim recovery + non-mutating isOpen()
    const t0 = 1_760_000_000_000;
    const probeBreaker = globalPinterestCircuitBreaker;
    probeBreaker.reset();
    probeBreaker.trip('HTTP 429', t0);
    const cdMs = probeBreaker.activeCooldownMs || probeBreaker.baseCooldownMs;
    const ptMs = probeBreaker.probeTimeoutMs;
    assert.equal(probeBreaker.isOpen(t0 + Math.floor(cdMs / 2)), true);
    assert.equal(probeBreaker.state, 'OPEN');
    assert.equal(probeBreaker.probeInFlight, false);

    // Past cooldown deadline: isOpen() returns false WITHOUT mutating state or probeInFlight
    assert.equal(probeBreaker.isOpen(t0 + cdMs + 1), false);
    assert.equal(probeBreaker.state, 'OPEN', 'isOpen() must remain strictly non-mutating');
    assert.equal(probeBreaker.probeInFlight, false, 'isOpen() must not acquire probeInFlight');

    // First canExecute() acquires HALF_OPEN probe; second is blocked until probeTimeoutMs elapses, then auto-reclaims
    assert.equal(probeBreaker.canExecute(t0 + cdMs + 1), true);
    assert.equal(probeBreaker.state, 'HALF_OPEN');
    assert.equal(probeBreaker.probeInFlight, true);
    assert.equal(probeBreaker.canExecute(t0 + cdMs + Math.floor(ptMs / 2)), false, 'Concurrent probe must be rejected before probeTimeoutMs');
    assert.equal(probeBreaker.canExecute(t0 + cdMs + ptMs + 2), true, 'Stale probe past probeTimeoutMs must auto-reclaim cleanly');
    assert.equal(probeBreaker.state, 'HALF_OPEN');
    assert.equal(probeBreaker.probeInFlight, true);
    probeBreaker.recordSuccess(t0 + cdMs + ptMs + 100);
    assert.equal(probeBreaker.state, 'CLOSED');
    assert.equal(probeBreaker.probeInFlight, false);
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}
