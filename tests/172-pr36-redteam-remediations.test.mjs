/**
 * tests/172-pr36-redteam-remediations.test.mjs
 *
 * PR #36 Independent Red-Team Remediation Regression Suite (`<= 490 NL`, `0` `node:fs`, `0` CRLF, `0` BOM):
 *  1. [P1-1] Strict `deadlineMs` enforcement in `fetchPinsBatchFromPidgets` (abort during `paceHostRequest` AND
 *     in-flight `pinterestFetch` with `0` breaker trips / `0` AIMD throttles, `explicitSleepMs` pre-sleep guard)
 *     + `inspectPinsConcurrently` zero-network emission after `isPastDeadline()` with strict mutual exclusion.
 *  2. [P1-2] Headerless-429 & `x-pinterest-rate-limited: true` fallback across all 3 `creators-pidgets.mjs` fetchers
 *     + `sendPidgetsFetchResult` consistent `Retry-After`, `X-Circuit-Breaker: OPEN`, and `retry_after` (incl. 600s TTL).
 *  3. [P2-1] `/api/creators/:username/latest-pins` & `/boards/:boardId/latest-pins` 429 short-circuit (`0` UserResource probes).
 *  4. [P2-3] `keyword-fleet-manifest.mjs` invalid `nowMs` fallback (zero `RangeError`) & Mode B/C `transientDeferredCount` logs.
 *  5. [P2-4] `AimdConcurrencyController` custom `min === max === 1` profile stays on nominal pacing.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  globalPidgetsCircuitBreaker,
  globalPinterestCircuitBreaker,
  globalPinterestAuthCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker
} from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import {
  fetchCreatorLatestPinsPidgets,
  fetchBoardPinsPidgets,
  fetchSectionPinsPidgets
} from '../src/core/pinterest/creators-pidgets.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import {
  saveDailyPulseManifestSnapshot,
  recordDailyPulseSoftWallClockHit,
  recordDailyPulseTransientDeferrals
} from '../scripts/lib/keyword-fleet-manifest.mjs';
import { runSingleKeywordPartitionMode } from '../scripts/lib/keyword-velocity-mode-b.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const AimdCtor = globalPinterestAimdController.constructor;
const WS_HEADERS = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };

function resetAll() {
  globalPinterestCircuitBreaker.reset();
  globalPinterestAuthCircuitBreaker.reset();
  globalPidgetsCircuitBreaker.reset();
  globalTrendsCircuitBreaker.reset();
  globalPinterestApiCircuitBreaker.reset();
  globalPinterestAimdController.reset();
}

const makeCompletePin = (pinId, extra = {}) => ({
  pin_id: pinId, keyword_id: 11, rank_position: 1, is_hydrated: true, save_count: 100, repin_count: 10,
  created_at_pinterest: '2026-10-01T00:00:00.000Z', creation_method: 'pin_resource',
  visual_annotations: ['Oak Desk'], last_scraped_at: '2026-12-20T01:00:00.000Z', metadata: {}, ...extra
});

const unwrapJsonb = (val) => {
  const inner = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
};

const makeAbortAwareNeverFetch = (onCall = null) => async (url, init) => {
  if (typeof onCall === 'function') onCall(url, init);
  return await new Promise((_, reject) => {
    const sig = init?.signal;
    let keepAlive = null;
    const fail = () => {
      if (keepAlive !== null) { clearTimeout(keepAlive); keepAlive = null; }
      reject(sig?.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (sig?.aborted) { fail(); return; }
    // Keep Node 24 event loop ref'd like a live TCP socket until abort fires (deadlineTimer & AbortSignal.timeout are unref'd).
    keepAlive = setTimeout(fail, 30_000);
    sig?.addEventListener('abort', fail, { once: true });
  });
};

describe('172.1 [P1-1] Strict deadlineMs Enforcement & Zero Discard of Already-Fetched Pidgets Pins', () => {
  it('aborts paceHostRequest and in-flight pinterestFetch immediately at deadlineMs with 0 breaker/AIMD trips, guards explicitSleepMs, and isolates external signal', async () => {
    resetAll();
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      const ids100 = Array.from({ length: 100 }, (_, i) => String(960000000000 + i));

      // 1a. Deadline fires while waiting inside aimdController.paceHostRequest (1200ms slot vs 45ms deadline)
      const pacedAimd = new AimdCtor({ enableHostPacing: true, nowFn: () => 10_000, randomFn: () => 0 });
      await pacedAimd.paceHostRequest('widgets');
      let pacerFetchCalls = 0;
      const tPacerStart = Date.now();
      const pacerRes = await fetchPinsBatchFromPidgets(ids100, {
        concurrency: 1, deadlineMs: tPacerStart + 45,
        circuitBreaker: globalPidgetsCircuitBreaker, aimdController: pacedAimd,
        fetchImpl: async () => { pacerFetchCalls += 1; return okJson({ data: [] }); }
      });
      assert.ok(Date.now() - tPacerStart < 550, 'Expected immediate deadline abort during paceHostRequest (<550ms)');
      assert.deepEqual([pacerFetchCalls, pacerRes.ok, pacerRes.failedChunks, pacerRes.rateLimited, pacerRes.size], [0, false, 2, false, 100]);
      assert.deepEqual([pacerRes.get(ids100[0])?.is_transient_error, pacerRes.get(ids100[0])?.is_missing, pacerRes.get(ids100[0])?.status], [true, false, 0]);
      assert.deepEqual([pacerRes.get(ids100[99])?.is_transient_error, pacerRes.get(ids100[99])?.is_missing, pacerRes.get(ids100[99])?.status], [true, false, 0]);
      assert.deepEqual([globalPidgetsCircuitBreaker.getState().state, globalPidgetsCircuitBreaker.getState().consecutiveFailures, globalPidgetsCircuitBreaker.getState().totalTrips], ['CLOSED', 0, 0]);
      assert.deepEqual([pacedAimd.getSnapshot()['widgets.pinterest.com'].totalThrottles, pacedAimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, pacedAimd.getLimit('widgets')], [0, false, 1]);

      // 1b. Deadline fires mid-flight inside pinterestFetch (<500ms deadline composed with unaborted external signal)
      resetAll();
      const extAc = new AbortController();
      const inflightAimd = new AimdCtor({ randomFn: () => 0 });
      let inflightCalls = 0;
      const tFetchStart = Date.now();
      const inflightRes = await fetchPinsBatchFromPidgets(ids100, {
        concurrency: 1, timeoutMs: 12000, deadlineMs: tFetchStart + 50, signal: extAc.signal,
        circuitBreaker: globalPidgetsCircuitBreaker, aimdController: inflightAimd,
        fetchImpl: makeAbortAwareNeverFetch(() => { inflightCalls += 1; })
      });
      assert.ok(Date.now() - tFetchStart < 1000, 'Expected immediate deadline abort during in-flight fetch (<1000ms)');
      assert.deepEqual([inflightCalls, extAc.signal.aborted, inflightRes.ok, inflightRes.failedChunks, inflightRes.size], [1, false, false, 2, 100]);
      assert.deepEqual([inflightRes.get(ids100[0])?.is_transient_error, inflightRes.get(ids100[0])?.is_missing, inflightRes.get(ids100[0])?.status], [true, false, 0]);
      assert.deepEqual([inflightRes.get(ids100[99])?.is_transient_error, inflightRes.get(ids100[99])?.is_missing, inflightRes.get(ids100[99])?.status], [true, false, 0]);
      assert.deepEqual([globalPidgetsCircuitBreaker.getState().state, globalPidgetsCircuitBreaker.getState().consecutiveFailures, inflightAimd.getSnapshot()['widgets.pinterest.com'].totalThrottles], ['CLOSED', 0, 0]);

      // 1b-ii. Multi-chunk [500ms, timeoutMs] window: Chunk 1 succeeds (~100ms), Chunk 2 aborts at ~550ms left with 0 breaker/AIMD pollution
      resetAll();
      const ids150 = Array.from({ length: 150 }, (_, i) => String(962000000000 + i));
      const midAimd = new AimdCtor({ randomFn: () => 0 });
      let midCalls = 0;
      const tMidStart = Date.now();
      const neverHang = makeAbortAwareNeverFetch();
      const midRes = await fetchPinsBatchFromPidgets(ids150, {
        concurrency: 1, timeoutMs: 12000, deadlineMs: tMidStart + 650,
        circuitBreaker: globalPidgetsCircuitBreaker, aimdController: midAimd,
        fetchImpl: async (url, init) => {
          midCalls += 1;
          if (midCalls === 1) {
            await new Promise((r) => setTimeout(r, 100));
            return okJson({ data: ids150.slice(0, 50).map((id) => ({ id, aggregated_pin_data: { aggregated_stats: { saves: 100 } } })) });
          }
          return neverHang(url, init);
        }
      });
      assert.ok(Date.now() - tMidStart < 2500, 'Expected deadline abort well before 12000ms stall timeout');
      assert.deepEqual([midCalls, midRes.ok, midRes.failedChunks, midRes.size, midRes.get(ids150[0])?.saves], [2, false, 2, 150, 100]);
      assert.deepEqual([midRes.get(ids150[50])?.is_transient_error, midRes.get(ids150[50])?.is_missing, midRes.get(ids150[50])?.status], [true, false, 0]);
      assert.deepEqual([midRes.get(ids150[149])?.is_transient_error, midRes.get(ids150[149])?.is_missing, midRes.get(ids150[149])?.status], [true, false, 0]);
      assert.deepEqual([globalPidgetsCircuitBreaker.getState().state, globalPidgetsCircuitBreaker.getState().consecutiveFailures, globalPidgetsCircuitBreaker.getState().totalTrips], ['CLOSED', 0, 0]);
      assert.deepEqual([midAimd.getSnapshot()['widgets.pinterest.com'].totalThrottles, midAimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, midAimd.getLimit('widgets')], [0, false, 1]);

      // 1c. External options.signal abort fails closed across unstarted chunk 2 with transient error markers
      resetAll();
      const callerAc = new AbortController();
      let callerCalls = 0;
      const callerRes = await fetchPinsBatchFromPidgets(ids100, {
        concurrency: 1, deadlineMs: Date.now() + 10_000, signal: callerAc.signal,
        circuitBreaker: globalPidgetsCircuitBreaker,
        fetchImpl: makeAbortAwareNeverFetch(() => {
          callerCalls += 1;
          setTimeout(() => callerAc.abort(new DOMException('caller-stop', 'AbortError')), 15);
        })
      });
      assert.deepEqual([callerCalls, callerRes.ok, callerRes.size, callerRes.failedChunks, callerRes.has(ids100[99])], [1, false, 100, 2, true]);
      assert.deepEqual([callerRes.get(ids100[99])?.is_transient_error, callerRes.get(ids100[99])?.is_missing, callerRes.get(ids100[99])?.status], [true, false, 0]);

      // 1d. explicitSleepMs pre-sleep budget guard skips sleep when remaining < delayMs
      resetAll();
      const sleeps = [];
      let sleepGuardCalls = 0;
      const sleepGuardRes = await fetchPinsBatchFromPidgets(ids100, {
        concurrency: 1, sleepMs: 500, randomFn: () => 0, deadlineMs: 10_300, nowFn: () => 10_000,
        sleepFn: async (ms) => { sleeps.push(ms); },
        circuitBreaker: globalPidgetsCircuitBreaker,
        fetchImpl: async () => {
          sleepGuardCalls += 1;
          return okJson({ data: ids100.slice(0, 50).map((id) => ({ id, aggregated_pin_data: { aggregated_stats: { saves: 100 } } })) });
        }
      });
      assert.deepEqual([sleepGuardCalls, sleeps.length, sleepGuardRes.failedChunks, sleepGuardRes.get(ids100[0])?.saves], [1, 0, 1, 100]);
      assert.deepEqual([sleepGuardRes.get(ids100[99])?.is_transient_error, sleepGuardRes.get(ids100[99])?.is_missing, sleepGuardRes.get(ids100[99])?.status], [true, false, 0]);
      assert.ok(warns.some((w) => /code=DEADLINE_EXCEEDED.*reason=deadline_exceeded/.test(w)));
    } finally {
      console.warn = origWarn;
      resetAll();
    }
  });

  it('emits zero-network already-fetched pidgetsMap and cache hits after isPastDeadline() while keeping deadlineSkipped mutually exclusive with pidgetsTransientSkipCount', async () => {
    const todayMs = Date.parse('2026-12-22T06:00:00.000Z');
    const pins = [
      makeCompletePin('961000000001'), // Stage-1 pidgetsMap hit -> emits after deadline
      makeCompletePin('961000000002', { last_scraped_at: '2026-12-22T02:00:00.000Z' }), // same-day UTC cache -> emits
      { pin_id: '961000000003', keyword_id: 11, is_hydrated: false, save_count: null, metadata: { hydration_attempted_utc: '2026-12-22' } }, // same-day attempt -> emits
      makeCompletePin('961000000004', { confirmed_deleted: true }), // deleted -> silent skip, 0 deadlineSkipped
      makeCompletePin('961000000005'), // pidgetsMap transient error -> ONLY deadlineSkipped (0 pidgetsTransientSkipCount)
      { pin_id: '961000000006', keyword_id: 11, is_hydrated: false, save_count: null, metadata: {} } // deep lane -> deadlineSkipped (0 deep calls)
    ];

    let deepCalls = 0;
    const statsPast = {};
    const pastDl = Date.now() + 400;
    const enrichedPast = await inspectPinsConcurrently(pins, { id: 11 }, 'PastDl', {
      nowMs: todayMs, deadlineMs: pastDl, enforceDailyFreshnessCap: true, skipJitter: true, statsOut: statsPast,
      batchPidgetsFn: async () => {
        await new Promise((r) => setTimeout(r, Math.max(20, (pastDl - Date.now()) + 30)));
        return new Map([
          ['961000000001', { pin_id: '961000000001', saves: 320, save_count: 320, repins: 25, repin_count: 25, has_explicit_saves: true, has_explicit_repins: true, is_transient_error: false }],
          ['961000000005', { pin_id: '961000000005', is_transient_error: true, is_missing: false }]
        ]);
      },
      fetchPinHybridFn: async () => { deepCalls += 1; return { ok: true, status: 200, pin: { save_count: 99, has_explicit_saves: true } }; }
    });
    assert.deepEqual(enrichedPast.map((p) => p.pin_id).sort(), ['961000000001', '961000000002', '961000000003']);
    assert.equal(enrichedPast.find((p) => p.pin_id === '961000000001')?.save_count, 320);
    assert.deepEqual([deepCalls, statsPast.deadlineSkipped, statsPast.deadlineHit, statsPast.pidgetsTransientSkipCount], [0, 2, true, 0]);

    // When NOT past deadline, transient pidgetsMap pin still counts strictly in pidgetsTransientSkipCount
    const statsBefore = {};
    const enrichedBefore = await inspectPinsConcurrently([pins[0], pins[4]], { id: 11 }, 'BeforeDl', {
      nowMs: todayMs, deadlineMs: Date.now() + 60_000, skipJitter: true, statsOut: statsBefore,
      batchPidgetsFn: async () => new Map([
        ['961000000001', { pin_id: '961000000001', saves: 320, save_count: 320, repins: 25, repin_count: 25, has_explicit_saves: true, has_explicit_repins: true, is_transient_error: false }],
        ['961000000005', { pin_id: '961000000005', is_transient_error: true, is_missing: false }]
      ])
    });
    assert.deepEqual([enrichedBefore.length, statsBefore.pidgetsTransientSkipCount, statsBefore.deadlineSkipped, statsBefore.deadlineHit], [1, 1, 0, false]);
  });
});

describe('172.2 [P1-2] Headerless-429 & x-pinterest-rate-limited Fallback (creators-pidgets & sendPidgetsFetchResult)', () => {
  it('falls back to breaker remaining cooldown across all 3 creators-pidgets fetchers and emits Retry-After/X-Circuit-Breaker/retry_after on initial headerless 429', async () => {
    resetAll();
    try {
      const scenarios = [
        { label: 'headerless-429', mkRes: () => new Response('Too Many Requests', { status: 429 }) },
        { label: 'rate-limited-hdr-no-ra', mkRes: () => new Response('Rate Limited', { status: 200, headers: { 'x-pinterest-rate-limited': 'true' } }) }
      ];
      for (const sc of scenarios) {
        for (const [name, invoke] of [
          ['creator', () => fetchCreatorLatestPinsPidgets('chef_rl', { skipRss: true })],
          ['board', () => fetchBoardPinsPidgets('chef_rl', 'dinner-ideas')],
          ['section', () => fetchSectionPinsPidgets('sec_9001')]
        ]) {
          resetAll();
          const out = await withMockedGlobalFetch(async () => sc.mkRes(), invoke);
          assert.deepEqual([out.ok, out.status, out.rate_limited], [false, 429, true], `${sc.label}:${name}`);
          assert.ok(out.retryAfter >= 595 && out.retryAfter <= 600, `${sc.label}:${name} expected ~600s, got ${out.retryAfter}`);

          const outOpen = await withMockedGlobalFetch(async () => okJson({ data: [] }), invoke);
          assert.deepEqual([outOpen.ok, outOpen.status, outOpen.rate_limited], [false, 429, true], `${sc.label}:${name}:open`);
          assert.ok(outOpen.retryAfter >= 595 && outOpen.retryAfter <= 600, `${sc.label}:${name}:open got ${outOpen.retryAfter}`);
        }
      }

      const routeSql = createMockSql((q) => {
        if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
        if (/FROM competitor_boards cb/i.test(q)) {
          return [{ id: 1, board_id: 'b_1', competitor_id: 77, name: 'Dinner', url: '/chef_preview/dinner/', pin_count: 10, follower_count: 5, metadata: {} }];
        }
        if (/FROM competitor_profiles/i.test(q)) {
          return [{ id: 77, username: 'chef_preview', display_name: 'Chef', has_full_sweep: true, owned: true, is_active_in_ws: true }];
        }
        return [];
      });
      const app = makeTestApp({ sql: routeSql, env: {} });
      const origGetRem = globalPidgetsCircuitBreaker.getRemainingCooldownMs.bind(globalPidgetsCircuitBreaker);
      try {
        // Case A: res.retryAfter omitted -> tripPinterestCircuitBreaker(..., 600, 'pidgets') + sendPidgetsFetchResult emits Retry-After: 600, X-Circuit-Breaker: OPEN, retry_after: 600
        resetAll();
        globalPidgetsCircuitBreaker.getRemainingCooldownMs = (...args) => {
          const rem = origGetRem(...args);
          return rem <= 20_000 ? 0 : rem;
        };
        await withMockedGlobalFetch(
          async (u) => (String(u).includes('widgets.pinterest.com') ? new Response('Too Many Requests', { status: 429 }) : new Response('<rss><channel></channel></rss>', { status: 200 })),
          async () => {
            const first = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/latest-pins', headers: WS_HEADERS });
            assert.deepEqual([first.statusCode, first.headers['retry-after'], first.headers['x-circuit-breaker'], first.json().retry_after], [429, '600', 'OPEN', 600]);
            const second = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/latest-pins', headers: WS_HEADERS });
            assert.deepEqual([second.statusCode, second.headers['x-circuit-breaker']], [429, 'OPEN']);
            assert.ok(Number(second.headers['retry-after']) >= 595 && second.json().retry_after >= 595);
          }
        );

        // Case B: standard headerless 429 on board latest-pins -> consistent headers & retry_after across 1st and 2nd request
        globalPidgetsCircuitBreaker.getRemainingCooldownMs = origGetRem;
        resetAll();
        await withMockedGlobalFetch(async () => new Response('Too Many Requests', { status: 429 }), async () => {
          const b1 = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/boards/b_1/latest-pins', headers: WS_HEADERS });
          const b1Ra = Number(b1.headers['retry-after']);
          assert.deepEqual([b1.statusCode, b1.headers['x-circuit-breaker']], [429, 'OPEN']);
          assert.ok(b1Ra >= 595 && b1Ra <= 600 && b1.json().retry_after === b1Ra);
          const b2 = await app.inject({ method: 'GET', url: '/api/creators/chef_preview/boards/b_1/latest-pins', headers: WS_HEADERS });
          const b2Ra = Number(b2.headers['retry-after']);
          assert.deepEqual([b2.statusCode, b2.headers['x-circuit-breaker']], [429, 'OPEN']);
          assert.ok(b2Ra >= 595 && b2Ra <= b1Ra && b2.json().retry_after === b2Ra);
        });
      } finally {
        globalPidgetsCircuitBreaker.getRemainingCooldownMs = origGetRem;
        await app.close();
      }
    } finally {
      resetAll();
    }
  });
});

describe('172.3 [P2-1] /latest-pins Routes Short-Circuit 429 Before Outbound UserResource Probes', () => {
  it('short-circuits 429 on creator and board /latest-pins routes with 0 UserResource calls and 0 post-429 annotation queries', async () => {
    resetAll();
    const sqlUnenrolled = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
      if (/FROM universal_master_pins ump/i.test(q) && /WHERE ump\.pin_id =/i.test(q)) {
        return [{ pin_id: '300000000001', creator_username: 'unenrolled_chef', pinner_username: 'unenrolled_chef', clean_domain: 'shop.test', metadata: {} }];
      }
      return [];
    });
    const sqlBoard = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
      if (/FROM competitor_boards cb/i.test(q)) {
        return [{ id: 2, board_id: 'b_429', competitor_id: 77, name: 'Board429', url: '/enrolled_chef/board429/', pin_count: 5, follower_count: 2, metadata: {} }];
      }
      if (/FROM competitor_profiles/i.test(q)) {
        return [{ id: 77, username: 'enrolled_chef', owned: true, has_full_sweep: true, is_active_in_ws: true }];
      }
      return [];
    });

    const appUnenrolled = makeTestApp({ sql: sqlUnenrolled, env: {} });
    const appBoard = makeTestApp({ sql: sqlBoard, env: {} });
    try {
      const seenUrls1 = [];
      let sqlCountAtCreator429 = 0;
      await withMockedGlobalFetch(async (u) => {
        const s = String(u);
        seenUrls1.push(s);
        if (s.includes('widgets.pinterest.com')) {
          sqlCountAtCreator429 = sqlUnenrolled.calls.length;
          return new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600', 'x-pinterest-rate-limited': 'true' } });
        }
        return new Response('<rss><channel></channel></rss>', { status: 200 });
      }, async () => {
        const res1 = await appUnenrolled.inject({
          method: 'GET', url: '/api/creators/unenrolled_chef/latest-pins?pin_id=300000000001', headers: WS_HEADERS
        });
        assert.deepEqual([res1.statusCode, res1.headers['retry-after'], res1.headers['x-circuit-breaker'], res1.json().retry_after], [429, '600', 'OPEN', 600]);
      });
      assert.equal(seenUrls1.some((u) => /UserResource/i.test(u)), false, 'Creator /latest-pins 429 must never fire outbound UserResource probe');
      assert.equal(sqlUnenrolled.calls.length, sqlCountAtCreator429, 'Creator /latest-pins 429 must run 0 post-429 metadata/annotation SQL queries');

      resetAll();
      const seenUrls2 = [];
      let sqlCountAtBoard429 = 0;
      await withMockedGlobalFetch(async (u) => {
        seenUrls2.push(String(u));
        sqlCountAtBoard429 = sqlBoard.calls.length;
        return new Response('Too Many Requests', { status: 429, headers: { 'x-retry-after': '600' } });
      }, async () => {
        const res2 = await appBoard.inject({
          method: 'GET', url: '/api/creators/enrolled_chef/boards/b_429/latest-pins', headers: WS_HEADERS
        });
        assert.deepEqual([res2.statusCode, res2.headers['retry-after'], res2.headers['x-circuit-breaker'], res2.json().retry_after], [429, '600', 'OPEN', 600]);
      });
      assert.equal(seenUrls2.some((u) => /UserResource/i.test(u)), false);
      assert.equal(sqlBoard.calls.length, sqlCountAtBoard429, 'Board /latest-pins 429 must run 0 post-429 annotation SQL queries');
    } finally {
      await appUnenrolled.close();
      await appBoard.close();
      resetAll();
    }
  });
});

describe('172.4 [P2-3] Manifest Invalid nowMs Guard & Mode B/C transientDeferredCount Summary Logging', () => {
  it('guards invalid nowMs in keyword-fleet-manifest.mjs without RangeError and logs transientDeferredCount in Mode B and Mode C', async () => {
    resetAll();
    const writtenPatches = [];
    const manifestSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) writtenPatches.push(unwrapJsonb(vals[2]));
      return [];
    });
    const key = 'daily-pulse:keyword_sweep:all:1700000000:nowguard';
    await saveDailyPulseManifestSnapshot(manifestSql, { key });

    for (const badNow of [NaN, Infinity, -Infinity, 'bad', null, '', 1e20]) {
      assert.deepEqual([
        await recordDailyPulseSoftWallClockHit(manifestSql, { manifestKey: key, workerIndex: 0, remainingCount: 5, nowMs: badNow }),
        await recordDailyPulseTransientDeferrals(manifestSql, { manifestKey: key, workerIndex: 0, deferredCount: 3, nowMs: badNow })
      ], [true, true]);
    }
    const wallPatches = writtenPatches.filter((p) => p.soft_wall_clock_at);
    const defPatches = writtenPatches.filter((p) => p.transient_deferred_at);
    assert.deepEqual([wallPatches.length, defPatches.length], [7, 7]);
    for (const ts of [...wallPatches.map((p) => p.soft_wall_clock_at), ...defPatches.map((p) => p.transient_deferred_at)]) {
      assert.match(ts, /^20\d{2}-\d{2}-\d{2}T/);
      assert.ok(Number.isFinite(Date.parse(ts)));
    }

    const todayIso = new Date().toISOString();
    const cachedPin = makeCompletePin('970000000001', { last_scraped_at: todayIso });
    const deferredPin = makeCompletePin('970000000002', { last_scraped_at: '2026-10-01T00:00:00.000Z' });
    const [origLog, origWarn] = [console.log, console.warn];
    const [modeBLogs, modeCLogs] = [[], []];
    try {
      const makeQueueSql = (pins, extraHandler) => {
        const seededQueue = [];
        let seededDone = false;
        const byId = new Map(pins.map((p) => [p.pin_id, p]));
        return createMockSql((q, vals) => {
          if (/FROM public\.phase1b_work_batches WHERE run_key = \$1 AND batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return seededDone ? [{ status: 'seeded', lease_expired: false }] : [];
          if (/ON CONFLICT \(run_key, batch_no\) DO UPDATE/i.test(q)) return [{ batch_id: 999, lease_token: vals[5] }];
          if (/batch_no = -1 AND status = 'seeding'[\s\S]*FOR UPDATE/i.test(q)) return [{ batch_id: 999 }];
          if (/INSERT INTO public\.phase1b_work_batches[\s\S]*jsonb_to_recordset/i.test(q)) { seededQueue.push(...(unwrapJsonb(vals[4]) || [])); return []; }
          if (/SET status = 'seeded'/i.test(q)) { seededDone = true; return []; }
          if (/UPDATE public\.phase1b_work_batches\s+SET\s+(?:status = '(?:completed|failed)'|pin_ids =|lease_until =)/i.test(q)) return [{ batch_id: 1 }];
          if (/FOR UPDATE OF wb SKIP LOCKED/i.test(q)) {
            const next = seededQueue.shift();
            if (!next) return [];
            return [{ batch_id: next.batch_no + 1, run_key: vals[0], batch_no: next.batch_no, priority_tier: next.priority_tier, pin_ids: next.pin_ids, lease_token: vals[2], attempt_count: 1, requeue_count: 0 }];
          }
          if (/FROM universal_master_pins ump/i.test(q) && /WHERE ump\.pin_id = ANY/i.test(q)) {
            const ids = vals.find(Array.isArray) || [];
            return ids.map((id) => byId.get(id)).filter(Boolean);
          }
          return extraHandler(q, vals);
        });
      };
      console.warn = () => {};
      console.log = (...a) => modeBLogs.push(a.join(' '));
      const modeBSql = makeQueueSql([cachedPin, deferredPin], (q) => {
        if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 11, keyword: 'oak desk', category: 'home' }];
        if (/FROM keyword_serp_positions ksp/i.test(q)) return [cachedPin, deferredPin];
        return [];
      });
      await withMockedGlobalFetch(async () => new Response('Bad Request', { status: 400 }), () => runSingleKeywordPartitionMode({
        sql: modeBSql,
        cfg: {
          fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, targetKeyword: 'oak desk', keywordIdInput: 11,
          workspaceIdInput: 1, hasExplicitKeywordIdsEnv: true, hasExplicitAllKeywordIdsEnv: true,
          allKeywordIdsInput: [11], enableSerpHarvest: false, maxCatalogInspect: 0
        }
      }));
      assert.ok(modeBLogs.some((l) => /\[pidgets-deferred:\s*1\]/.test(l)), 'Mode B summary must log [pidgets-deferred: 1]');

      console.log = (...a) => modeCLogs.push(a.join(' '));
      const modeCSql = makeQueueSql([cachedPin, deferredPin], (q) => {
        if (/FROM keyword_folders/i.test(q)) return [{ id: 5, name: 'Desks', description: '', serp_crawl_enabled: true, velocity_tracking_enabled: true, workspace_id: 1 }];
        if (/FROM keyword_serp_positions ksp/i.test(q)) return [cachedPin, deferredPin];
        return [];
      });
      await withMockedGlobalFetch(async () => new Response('Bad Request', { status: 400 }), () => runFolderPinPartitionMode({
        sql: modeCSql,
        cfg: {
          fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 1, folderIdInput: 5, workspaceIdInput: 1,
          allKeywordIdsInput: [11], enableSerpHarvest: false, maxCatalogInspect: 0
        }
      }));
      assert.ok(modeCLogs.some((l) => /\[pidgets-deferred:\s*1\]/.test(l)), 'Mode C summary must log [pidgets-deferred: 1]');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      process.exitCode = 0;
      resetAll();
    }
  });
});

describe('172.5 [P2-4] AimdConcurrencyController Custom min === max === 1 Nominal Pacing', () => {
  it('stays on nominal 1200..1500ms pacing when min === max === 1, degrades only on real stress, and recovers cleanly', async () => {
    let fakeNow = 50_000;
    const sleeps = [];
    const aimd = new AimdCtor({
      profiles: { 'widgets.pinterest.com': { start: 1, min: 1, max: 1 } },
      nowFn: () => fakeNow,
      sleepFn: async (ms) => { sleeps.push(ms); fakeNow += ms; },
      randomFn: () => 0
    });
    assert.deepEqual([aimd.getLimit('widgets'), aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, aimd.getHostPacingRangeMs('widgets')], [1, false, { minMs: 1200, maxMs: 1500 }]);
    assert.deepEqual([await aimd.paceHostRequest('widgets'), await aimd.paceHostRequest('widgets'), sleeps], [0, 1200, [1200]]);

    for (let i = 0; i < 8; i++) aimd.recordSuccess('widgets', 1200, 200);
    assert.deepEqual([aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, aimd.getHostPacingRangeMs('widgets')], [true, { minMs: 1800, maxMs: 2200 }]);

    for (let i = 0; i < 8; i++) aimd.recordSuccess('widgets', 200, 200);
    assert.deepEqual([aimd.getSnapshot()['widgets.pinterest.com'].pacingDegraded, aimd.getHostPacingRangeMs('widgets')], [false, { minMs: 1200, maxMs: 1500 }]);
  });
});
