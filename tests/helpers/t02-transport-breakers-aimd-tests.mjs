/**
 * tests/helpers/t02-transport-breakers-aimd-tests.mjs
 *
 * Suite 02: 4-host circuit breaker isolation, Retry-After clamping, and AimdConcurrencyController gating tests.
 */

import assert from 'node:assert/strict';
import {
  resolvePinterestCircuitBreaker,
  resolveDispatcherAndFetch,
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  AimdConcurrencyController,
  globalPinterestAimdController,
  pinterestFetch
} from '../../src/core/pinterest/index.mjs';
import {
  PinterestCircuitBreaker,
  globalPidgetsCircuitBreaker
} from '../../src/core/pinterest/client.mjs';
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

    // Retry-After clamping [5_000, 180_000] ms + HTTP-date + monotonic openUntil extension + ±20% jitter
    const now = 1_760_000_000_000;
    const detBreaker = new PinterestCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 5_000,
      resetTimeoutMs: 5_000,
      jitterRatio: 0
    });

    // Lower clamp: 1s -> 5_000ms
    detBreaker.recordFailure(429, now, '1');
    assert.equal(detBreaker.getState().state, 'OPEN');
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

    // Explicit jitterRatio: 0.2 with deterministic randomFn (0 -> -20%, 1 -> +20%)
    const lowJitterBreaker = new PinterestCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 5_000,
      resetTimeoutMs: 5_000,
      jitterRatio: 0.2,
      randomFn: () => 0
    });
    lowJitterBreaker.trip('HTTP 429', now, '60');
    assert.equal(lowJitterBreaker.openUntil, now + 48_000);

    const highJitterBreaker = new PinterestCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 5_000,
      resetTimeoutMs: 5_000,
      jitterRatio: 0.2,
      randomFn: () => 1
    });
    highJitterBreaker.trip('HTTP 429', now, '60');
    assert.equal(highJitterBreaker.openUntil, now + 72_000);
  } finally {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}

export async function runAimdControllerScalingTests() {
  const aimd = new AimdConcurrencyController();
  assert.ok(globalPinterestAimdController instanceof AimdConcurrencyController);

  // Host resolution & per-host profiles: widgets 4/1/6, www 4/1/8, trends 2/1/4, api 2/1/4
  assert.equal(aimd.resolveHost('https://widgets.pinterest.com/v3/pidgets/pins/info/'), 'widgets.pinterest.com');
  assert.equal(aimd.resolveHost('widgets'), 'widgets.pinterest.com');
  assert.equal(aimd.resolveHost('https://www.pinterest.com/pin/123/'), 'www.pinterest.com');
  assert.equal(aimd.resolveHost('https://trends.pinterest.com/top_trends_filtered/'), 'trends.pinterest.com');
  assert.equal(aimd.resolveHost('https://api.pinterest.com/v3/pins/'), 'api.pinterest.com');

  assert.equal(aimd.getLimit('widgets'), 4);
  assert.equal(aimd.getLimit('www'), 4);
  assert.equal(aimd.getLimit('trends'), 2);
  assert.equal(aimd.getLimit('api'), 2);

  // Additive increase: +1 after 20 consecutive healthy 2xx with p95 < 1500ms, capped at max (widgets max=8)
  for (let i = 0; i < 19; i++) aimd.recordSuccess('widgets', 220, 200);
  assert.equal(aimd.getLimit('widgets'), 4, 'Limit must not increase before 20 consecutive 2xx');
  aimd.recordSuccess('widgets', 220, 200);
  assert.equal(aimd.getLimit('widgets'), 5);
  for (let i = 0; i < 20; i++) aimd.recordSuccess('widgets', 250, 200);
  assert.equal(aimd.getLimit('widgets'), 6);
  for (let i = 0; i < 20; i++) aimd.recordSuccess('widgets', 250, 200);
  assert.equal(aimd.getLimit('widgets'), 7);
  for (let i = 0; i < 20; i++) aimd.recordSuccess('widgets', 250, 200);
  assert.equal(aimd.getLimit('widgets'), 8);
  for (let i = 0; i < 20; i++) aimd.recordSuccess('widgets', 250, 200);
  assert.equal(aimd.getLimit('widgets'), 8, 'widgets concurrency must stay capped at max 8');

  // Slow p95 gate: no +1 when 20-sample p95 >= 1500ms
  for (let i = 0; i < 18; i++) aimd.recordSuccess('www', 200, 200);
  aimd.recordSuccess('www', 1600, 200);
  aimd.recordSuccess('www', 1800, 200);
  assert.equal(aimd.getLimit('www'), 4, 'p95 >= 1500ms must suppress additive increase');

  // Next 20 fast 2xx -> steps up 4 -> 5
  for (let i = 0; i < 20; i++) aimd.recordSuccess('www', 300, 200);
  assert.equal(aimd.getLimit('www'), 5);

  // Multiplicative decrease: Math.max(min, Math.floor(limit * 0.5)) on 429, 503, 403, timeout
  aimd.recordFailure('www', 429);
  assert.equal(aimd.getLimit('www'), 2);
  aimd.recordFailure('www', 503);
  assert.equal(aimd.getLimit('www'), 1);
  aimd.recordFailure('www', 403);
  assert.equal(aimd.getLimit('www'), 1, 'www concurrency must clamp at min 1');

  aimd.recordFailure('widgets', 'TIMEOUT');
  assert.equal(aimd.getLimit('widgets'), 4);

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
  assert.equal(aimd.getLimit('widgets'), 4);
  assert.equal(aimd.getLimit('www'), 4);
  assert.equal(aimd.getLimit('trends'), 2);
  assert.equal(aimd.getLimit('api'), 2);
}

export async function runLiveAimdFetchGatingTests() {
  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    // 1. resolveDispatcherAndFetch priority rules (custom fetchImpl > mocked globalThis.fetch > dispatcher.fetch)
    const fakePoolFetch = async () => new Response('pool', { status: 200 });
    const fakePool = { fetch: fakePoolFetch };
    const fakeMultiOrigin = {
      getDispatcherForOrigin: () => fakePool,
      fetch: fakePoolFetch
    };
    const customFetch = async () => new Response('custom', { status: 200 });

    const customRes = resolveDispatcherAndFetch('https://www.pinterest.com/pin/1/', {
      dispatcher: fakeMultiOrigin,
      fetchImpl: customFetch
    });
    assert.equal(customRes.fetchFn, customFetch);
    assert.equal(customRes.effectiveDispatcher, fakePool);

    const livePoolRes = resolveDispatcherAndFetch('https://www.pinterest.com/pin/1/', {
      dispatcher: fakeMultiOrigin
    });
    assert.equal(livePoolRes.fetchFn, fakePoolFetch);
    assert.equal(livePoolRes.effectiveDispatcher, fakePool);

    await withMockedGlobalFetch(async () => new Response('mocked', { status: 200 }), async () => {
      const mockedRes = resolveDispatcherAndFetch('https://www.pinterest.com/pin/1/', {
        dispatcher: fakeMultiOrigin
      });
      assert.equal(mockedRes.fetchFn, globalThis.fetch);
      assert.equal(mockedRes.effectiveDispatcher, null, 'Mocked globalThis.fetch must not receive undici Pool dispatcher');
    });

    // 2. Live AIMD concurrency gating on pinterestFetch (halved limit=2 caps 6 concurrent calls at peakInFlight <= 2)
    const gatedAimd = new AimdConcurrencyController();
    gatedAimd.recordFailure('www.pinterest.com', 429);
    assert.equal(gatedAimd.getLimit('www'), 2);

    let inFlight = 0;
    let peakInFlight = 0;
    const gatedBreaker = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 });
    await withMockedGlobalFetch(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return new Response('{"ok":true}', { status: 200 });
    }, async () => {
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, i) => pinterestFetch(`https://www.pinterest.com/pin/1000000000${i}/`, {
          circuitBreaker: gatedBreaker,
          aimdController: gatedAimd
        }))
      );
      assert.equal(responses.every((r) => r.status === 200), true);
    });
    assert.ok(peakInFlight >= 1 && peakInFlight <= 2, `Expected peakInFlight <= 2 under halved AIMD limit, got ${peakInFlight}`);
    assert.equal(gatedAimd.getSnapshot()['www.pinterest.com'].inFlight, 0, 'AIMD inFlight must drain back to 0');

    // 3. Queued acquire(host, signal) aborts cleanly on AbortController.abort() without leaking inFlight
    const abortAimd = new AimdConcurrencyController();
    abortAimd.recordFailure('trends', 429);
    assert.equal(abortAimd.getLimit('trends'), 1);

    const releaseHeld = await abortAimd.acquire('trends');
    const abortCtrl = new AbortController();
    const queuedAcq = abortAimd.acquire('trends', abortCtrl.signal);
    abortCtrl.abort(new DOMException('Queued acquire cancelled', 'AbortError'));
    await assert.rejects(queuedAcq, (err) => err?.name === 'AbortError');
    await assert.rejects(abortAimd.acquire('trends', abortCtrl.signal), (err) => err?.name === 'AbortError');
    releaseHeld();
    assert.equal(abortAimd.getSnapshot()['trends.pinterest.com'].inFlight, 0, 'Aborted queued acquire must never leak inFlight');
    const releaseAfter = await abortAimd.acquire('trends');
    releaseAfter();
    assert.equal(abortAimd.getSnapshot()['trends.pinterest.com'].inFlight, 0);

    // 4. CircuitBreaker probeTimeoutMs auto-reclaim recovery + non-mutating isOpen()
    const t0 = 1_760_000_000_000;
    const probeBreaker = new PinterestCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 10_000,
      probeTimeoutMs: 5_000,
      jitterRatio: 0
    });
    probeBreaker.trip('HTTP 429', t0);
    assert.equal(probeBreaker.isOpen(t0 + 4_000), true);
    assert.equal(probeBreaker.state, 'OPEN');
    assert.equal(probeBreaker.probeInFlight, false);

    // Past cooldown deadline: isOpen() returns false WITHOUT mutating state or probeInFlight
    assert.equal(probeBreaker.isOpen(t0 + 10_001), false);
    assert.equal(probeBreaker.state, 'OPEN', 'isOpen() must remain strictly non-mutating');
    assert.equal(probeBreaker.probeInFlight, false, 'isOpen() must not acquire probeInFlight');

    // First canExecute() acquires HALF_OPEN probe; second is blocked until probeTimeoutMs elapses, then auto-reclaims
    assert.equal(probeBreaker.canExecute(t0 + 10_001), true);
    assert.equal(probeBreaker.state, 'HALF_OPEN');
    assert.equal(probeBreaker.probeInFlight, true);
    assert.equal(probeBreaker.canExecute(t0 + 12_000), false, 'Concurrent probe must be rejected before probeTimeoutMs');
    assert.equal(probeBreaker.canExecute(t0 + 15_001), true, 'Stale probe past probeTimeoutMs must auto-reclaim cleanly');
    assert.equal(probeBreaker.state, 'HALF_OPEN');
    assert.equal(probeBreaker.probeInFlight, true);
    probeBreaker.recordSuccess(t0 + 15_100);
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
