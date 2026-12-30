/**
 * tests/267-pr15-pidgets-envoy-ssot.test.mjs
 *
 * PR-15 Clean-Break Regression Suite for `AIS-RT-05` & `RT-NEW-04` (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  - 267.1 (`AIS-RT-05`): `globalPidgetsCircuitBreaker.baseCooldownMs = 600_000` across bare & short-Retry-After 429s,
 *          zero double-trip on `POST /api/pins/:pin_id/sync` (`mode: 'repins'`) and `boards-pins-hydrate.mjs`
 *          (both Board Pidgets and Section Pidgets 429 paths), plus fallback single-trip when mock omits breaker trip.
 *  - 267.2 (`RT-NEW-04`): `inspectPinsConcurrently` default `options.circuitBreaker === undefined` fallback to
 *          `globalPidgetsCircuitBreaker` (`503` threshold & `429` trips report `pidgetsBreakerOpen: true`),
 *          explicit `circuitBreaker: null` test override preserved, and production Phase-1B `inspectOptions = null`
 *          worker requeues with `5..15s` backoff and exits cleanly without churning batches.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  globalPidgetsCircuitBreaker,
  resetAllPinterestCircuitBreakers
} from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import {
  fetchBoardPinsPidgets,
  fetchSectionPinsPidgets
} from '../src/core/pinterest/creators-pidgets.mjs';
import { syncBoardPidgetsAndSectionsStage } from '../src/modules/creators/boards-pins-hydrate.mjs';
import { syncAllCompetitorBoardPins } from '../src/modules/creators/boards-pins-sync.mjs';
import { inspectPinsConcurrently } from '../scripts/lib/keyword-velocity-inspect.mjs';
import { runPhase1BDynamicQueueWorker } from '../scripts/lib/phase1b-work-batches.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const WS_HEADERS = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };

const resetTransport = () => {
  resetAllPinterestCircuitBreakers();
  globalPinterestAimdController.reset();
};

const makeCompletePin = (pinId, extra = {}) => ({
  pin_id: pinId,
  keyword_id: 11,
  rank_position: 1,
  is_hydrated: true,
  save_count: 160,
  repin_count: 25,
  created_at_pinterest: '2026-10-01T00:00:00.000Z',
  creation_method: 'pin_resource',
  visual_annotations: ['Oak Desk'],
  last_scraped_at: '2026-12-20T01:00:00.000Z',
  metadata: {},
  ...extra
});

describe('267.1 AIS-RT-05 — Global Pidgets 600s SSOT & Zero Double-Trip on VPS Routes & Board/Section Hydrator', () => {
  it('enforces baseCooldownMs=600_000 and trips globalPidgetsCircuitBreaker exactly once on POST /api/pins/:pin_id/sync (mode=repins)', async () => {
    resetTransport();
    const origWarn = console.warn;
    console.warn = () => {};
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      return [];
    });
    const app = makeTestApp({ sql: routeSql, env: {} });
    try {
      assert.deepEqual(
        [
          globalPidgetsCircuitBreaker.baseCooldownMs,
          globalPidgetsCircuitBreaker.maxCooldownMs,
          globalPidgetsCircuitBreaker.maxRetryAfterMs,
          globalPidgetsCircuitBreaker.immediateTripOn429,
          globalPidgetsCircuitBreaker.failureThreshold
        ],
        [600_000, 600_000, 600_000, true, 5]
      );

      for (const [label, hdrs] of [['bare-429', {}], ['short-retry-after-15', { 'retry-after': '15' }]]) {
        resetTransport();
        const tripsBefore = globalPidgetsCircuitBreaker.totalTrips;
        let fetchCount = 0;
        await withMockedGlobalFetch(
          async () => {
            fetchCount += 1;
            return new Response('Too Many Requests', { status: 429, headers: hdrs });
          },
          async () => {
            const res = await app.inject({
              method: 'POST',
              url: '/api/pins/967000000001/sync',
              headers: WS_HEADERS,
              payload: { mode: 'repins' }
            });
            const body = res.json();
            assert.deepEqual(
              [
                res.statusCode,
                res.headers['retry-after'],
                res.headers['x-circuit-breaker'],
                body.retry_after,
                body.host,
                globalPidgetsCircuitBreaker.consecutiveTrips,
                globalPidgetsCircuitBreaker.totalTrips - tripsBefore,
                fetchCount
              ],
              [429, '600', 'OPEN', 600, 'pidgets', 1, 1, 1],
              `${label}: POST /api/pins/:pin_id/sync (repins) must single-trip with 600s cooldown`
            );

            // Follow-up request while OPEN short-circuits before outbound fetch without re-tripping
            const res2 = await app.inject({
              method: 'POST',
              url: '/api/pins/967000000001/sync',
              headers: WS_HEADERS,
              payload: { mode: 'repins' }
            });
            assert.deepEqual(
              [res2.statusCode, res2.headers['x-circuit-breaker'], globalPidgetsCircuitBreaker.consecutiveTrips, fetchCount],
              [429, 'OPEN', 1, 1],
              `${label}: follow-up request must short-circuit with 0 fetches and 0 extra trips`
            );
            assert.ok(res2.json().retry_after >= 595 && res2.json().retry_after <= 600);
          }
        );
      }
    } finally {
      console.warn = origWarn;
      await app.close();
      resetTransport();
    }
  });

  it('trips globalPidgetsCircuitBreaker exactly once on board Pidgets and section Pidgets 429 inside boards-pins-hydrate', async () => {
    resetTransport();
    const origWarn = console.warn;
    console.warn = () => {};
    const noopSql = createMockSql(() => []);
    const baseBoardArg = {
      numericId: 77,
      cleanUsername: 'chef_ssot',
      board: { board_id: 'b_ssot', name: 'Dinners', section_count: 1 },
      boardId: 'b_ssot',
      resolvedBoardId: 'b_ssot',
      boardName: 'Dinners',
      boardSlug: 'dinners',
      env: null,
      fetchBoardRssPubDatesFn: async () => ({ ok: true, status: 200, pubDatesByPinId: new Map() }),
      fetchBoardSectionsFn: async () => ({ ok: true, status: 200, sections: [{ id: 'sec_ssot_1' }] }),
      fetchPinsBatchFromPidgetsFn: async () => new Map(),
      upsertCompetitorPinsFn: async () => {}
    };
    try {
      // 1. Board Pidgets bare 429 & short Retry-After: 45 -> single trip, retry_after === 600
      for (const [label, hdrs] of [['board-bare-429', {}], ['board-retry-after-45', { 'retry-after': '45' }]]) {
        resetTransport();
        const tripsBefore = globalPidgetsCircuitBreaker.totalTrips;
        const stageRes = await withMockedGlobalFetch(
          async () => new Response('Too Many Requests', { status: 429, headers: hdrs }),
          () => syncBoardPidgetsAndSectionsStage(noopSql, {
            ...baseBoardArg,
            fetchBoardPinsPidgetsFn: fetchBoardPinsPidgets,
            fetchSectionPinsPidgetsFn: fetchSectionPinsPidgets
          })
        );
        assert.ok(stageRes.earlyReturn, `${label}: expected earlyReturn on board Pidgets 429`);
        assert.deepEqual(
          [
            stageRes.earlyReturn.ok,
            stageRes.earlyReturn.status,
            stageRes.earlyReturn.rate_limited,
            stageRes.earlyReturn.rate_limited_host,
            stageRes.earlyReturn.retry_after,
            globalPidgetsCircuitBreaker.consecutiveTrips,
            globalPidgetsCircuitBreaker.totalTrips - tripsBefore
          ],
          [false, 429, true, 'pidgets', 600, 1, 1],
          `${label}: board Pidgets 429 must single-trip with retry_after=600`
        );
      }

      // 2. Section Pidgets bare 429 -> single trip, retryAfter === 600
      resetTransport();
      const secTripsBefore = globalPidgetsCircuitBreaker.totalTrips;
      const secStageRes = await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429 }),
        () => syncBoardPidgetsAndSectionsStage(noopSql, {
          ...baseBoardArg,
          fetchBoardPinsPidgetsFn: async () => ({ ok: true, status: 200, pins: [] }),
          fetchSectionPinsPidgetsFn: fetchSectionPinsPidgets
        })
      );
      assert.deepEqual(
        [
          secStageRes.earlyReturn,
          secStageRes.rateLimited,
          secStageRes.rateLimitedHost,
          secStageRes.retryAfter,
          globalPidgetsCircuitBreaker.consecutiveTrips,
          globalPidgetsCircuitBreaker.totalTrips - secTripsBefore
        ],
        [null, true, 'pidgets', 600, 1, 1],
        'Section Pidgets bare 429 must single-trip with retryAfter=600'
      );

      // 3. Fallback guard: if a custom fetcher returns 429 without tripping globalPidgetsCircuitBreaker, hydrate still trips it once
      resetTransport();
      const fbTripsBefore = globalPidgetsCircuitBreaker.totalTrips;
      const fbRes = await syncBoardPidgetsAndSectionsStage(noopSql, {
        ...baseBoardArg,
        fetchBoardPinsPidgetsFn: async () => ({ ok: false, status: 429, rate_limited: true, retryAfter: 600, error: 'HTTP 429', pins: [] }),
        fetchSectionPinsPidgetsFn: async () => ({ ok: true, status: 200, pins: [] })
      });
      assert.deepEqual(
        [
          fbRes.earlyReturn.rate_limited,
          fbRes.earlyReturn.retry_after,
          globalPidgetsCircuitBreaker.isOpen(),
          globalPidgetsCircuitBreaker.consecutiveTrips,
          globalPidgetsCircuitBreaker.totalTrips - fbTripsBefore
        ],
        [true, 600, true, 1, 1]
      );
    } finally {
      console.warn = origWarn;
      resetTransport();
    }
  });

  it('RT-CLOSE-02: single-trips globalPidgetsCircuitBreaker on direct target_boards crawl and syncAllCompetitorBoardPins 429 exceptions', async () => {
    resetTransport();
    const origWarn = console.warn;
    console.warn = () => {};
    const directSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', icon: 'home', is_default: true }];
      if (/FROM competitor_boards/i.test(q)) {
        return [{ board_id: 'b_test_1', name: 'Test Board', url: '/testcreator/test-board/', pin_count: 10, follower_count: 5, metadata: {} }];
      }
      if (/FROM (?:public\.)?competitor_profiles/i.test(q)) {
        return [{ id: 77, username: 'testcreator', display_name: 'Test Creator', owned: true, has_full_sweep: true, is_active_in_ws: true }];
      }
      return [];
    });
    const app = makeTestApp({ sql: directSql, env: {} });
    try {
      // 1. Live Fastify POST /api/creators/dispatch-crawl (direct + target_boards) -> 1 mocked Pidgets 429 = exactly 1 trip (600s)
      const tripsBefore = globalPidgetsCircuitBreaker.totalTrips;
      let pidgetsHits = 0;
      await withMockedGlobalFetch(
        async (url) => {
          const u = String(url);
          if (u.includes('widgets.pinterest.com/v3/pidgets/boards/testcreator/test-board/pins/')) {
            pidgetsHits += 1;
            return new Response('Too Many Requests', { status: 429 });
          }
          return new Response('<rss><channel></channel></rss>', { status: 200 });
        },
        async () => {
          const res = await app.inject({
            method: 'POST',
            url: '/api/creators/dispatch-crawl',
            headers: WS_HEADERS,
            payload: { username: 'testcreator', execution_mode: 'direct', target_boards: ['test-board'] }
          });
          const body = res.json();
          assert.deepEqual(
            [
              res.statusCode,
              body.rate_limited,
              pidgetsHits,
              globalPidgetsCircuitBreaker.isOpen(),
              globalPidgetsCircuitBreaker.consecutiveTrips,
              globalPidgetsCircuitBreaker.totalTrips - tripsBefore
            ],
            [200, true, 1, true, 1, 1],
            'Direct target_boards Pidgets 429 must single-trip globalPidgetsCircuitBreaker'
          );
          assert.ok(globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 590_000, 'Direct target_boards 429 must enforce 600s cooldown');
        }
      );

      // 2. syncAllCompetitorBoardPins catch: already-OPEN Pidgets breaker is NOT double-tripped; CLOSED breaker trips once with 600s
      const fanoutSql = createMockSql((q) => {
        if (/FROM competitor_boards/i.test(q)) return [{ board_id: 'b_test_1', name: 'Test Board', url: '/testcreator/test-board/', pin_count: 10, section_count: 0, metadata: {} }];
        if (/FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'testcreator' }];
        return [];
      });
      for (const preTrip of [true, false]) {
        resetTransport();
        const before = globalPidgetsCircuitBreaker.totalTrips;
        const out = await syncAllCompetitorBoardPins(fanoutSql, 77, 'testcreator', {
          usePidgets: false,
          useBoardFeed: true,
          syncBoardsFirst: false,
          fetchBoardFeedFn: async () => {
            if (preTrip) globalPidgetsCircuitBreaker.recordFailure(429);
            throw Object.assign(new Error('HTTP 429'), { status: 429, host: 'pidgets', rate_limited: true });
          }
        });
        assert.deepEqual(
          [
            out.stopped_reason,
            globalPidgetsCircuitBreaker.isOpen(),
            globalPidgetsCircuitBreaker.consecutiveTrips,
            globalPidgetsCircuitBreaker.totalTrips - before,
            globalPidgetsCircuitBreaker.activeCooldownMs
          ],
          ['rate_limited', true, 1, 1, 600_000],
          `syncAllCompetitorBoardPins catch (preTrip=${preTrip}) must single-trip with 600s cooldown`
        );
      }
    } finally {
      console.warn = origWarn;
      await app.close();
      resetTransport();
    }
  });
});

describe('267.2 RT-NEW-04 — inspectPinsConcurrently Default globalPidgetsCircuitBreaker Fallback & Phase 1B Exit', () => {
  it('reports pidgetsBreakerOpen=true with default options={} on 429 & 503 trips, preserves circuitBreaker:null override, and exits production Phase 1B worker cleanly', async () => {
    resetTransport();
    const [origWarn, origLog] = [console.warn, console.log];
    console.warn = console.log = () => {};
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    try {
      // 1. Default options (circuitBreaker omitted) on bare 429 -> globalPidgetsCircuitBreaker opens (600s) & statsOut.pidgetsBreakerOpen=true
      const pins100 = Array.from({ length: 100 }, (_, i) => makeCompletePin(String(967100000000 + i)));
      const stats429 = {};
      let fetches429 = 0;
      const out429 = await withMockedGlobalFetch(
        async () => {
          fetches429 += 1;
          return new Response('Too Many Requests', { status: 429 });
        },
        () => inspectPinsConcurrently(pins100, { id: 11 }, 'RT-NEW-04-429', {
          nowMs,
          skipJitter: true,
          statsOut: stats429
        })
      );
      assert.deepEqual(
        [
          out429.length,
          fetches429,
          globalPidgetsCircuitBreaker.isOpen(),
          stats429.pidgetsBreakerOpen,
          stats429.pidgetsRateLimited,
          stats429.deferredPinIds.length
        ],
        [0, 1, true, true, true, 100],
        'Default options={} on 429 must short-circuit chunk 2 and report pidgetsBreakerOpen=true'
      );
      assert.ok(globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 590_000);

      // 2. Default options (circuitBreaker omitted) on 5th 503 outage -> pidgetsBreakerOpen=true & pidgetsRateLimited=false
      resetTransport();
      for (let i = 0; i < 4; i++) globalPidgetsCircuitBreaker.recordFailure(503);
      assert.equal(globalPidgetsCircuitBreaker.isOpen(), false);
      const stats503 = {};
      let fetches503 = 0;
      const out503 = await withMockedGlobalFetch(
        async () => {
          fetches503 += 1;
          return new Response('Service Unavailable', { status: 503 });
        },
        () => inspectPinsConcurrently(pins100, { id: 11 }, 'RT-NEW-04-503', {
          nowMs,
          skipJitter: true,
          statsOut: stats503
        })
      );
      assert.deepEqual(
        [
          out503.length,
          fetches503,
          globalPidgetsCircuitBreaker.isOpen(),
          globalPidgetsCircuitBreaker.lastTripStatus,
          stats503.pidgetsBreakerOpen,
          stats503.pidgetsRateLimited,
          stats503.deferredPinIds.length
        ],
        [0, 1, true, 503, true, false, 100],
        'Default options={} on 5th 503 must short-circuit chunk 2 and report pidgetsBreakerOpen=true'
      );

      // 3. Explicit circuitBreaker: null test override still disables globalPidgetsCircuitBreaker observation
      assert.equal(globalPidgetsCircuitBreaker.isOpen(), true);
      const statsNullOverride = {};
      const pinNull = makeCompletePin('967200000001');
      const outNull = await inspectPinsConcurrently([pinNull], { id: 11 }, 'RT-NEW-04-NullOverride', {
        nowMs,
        skipJitter: true,
        circuitBreaker: null,
        statsOut: statsNullOverride,
        batchPidgetsFn: async () => new Map([
          [pinNull.pin_id, { pin_id: pinNull.pin_id, saves: 333, save_count: 333, repins: 44, repin_count: 44, has_explicit_saves: true, has_explicit_repins: true }]
        ])
      });
      assert.deepEqual(
        [outNull.length, outNull[0]?.save_count, statsNullOverride.pidgetsBreakerOpen],
        [1, 333, false],
        'Explicit circuitBreaker: null override must disable default globalPidgetsCircuitBreaker check'
      );

      // 4. Production Phase-1B worker (inspectOptions=null) hitting 5th 503 -> requeues with 5..15s backoff & exits without claiming batch #1
      resetTransport();
      for (let i = 0; i < 4; i++) globalPidgetsCircuitBreaker.recordFailure(503);
      const pA = makeCompletePin('967300000001');
      const pB = makeCompletePin('967300000002');
      const pinById = new Map([[pA.pin_id, pA], [pB.pin_id, pB]]);
      const queue = [
        { batch_id: 201, run_key: 'rk-rt-new-04', batch_no: 0, priority_tier: 1, pin_ids: [pA.pin_id], requeue_count: 0 },
        { batch_id: 202, run_key: 'rk-rt-new-04', batch_no: 1, priority_tier: 1, pin_ids: [pB.pin_id], requeue_count: 0 }
      ];
      const requeued = [];
      const workerSql = createMockSql((q, vals) => {
        if (/batch_no = -1/i.test(q) && /lease_expired/i.test(q)) return [{ status: 'seeded', lease_expired: false }];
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
        return [];
      });

      const workerOut = await withMockedGlobalFetch(
        async () => new Response('Service Unavailable', { status: 503 }),
        () => runPhase1BDynamicQueueWorker({
          sql: workerSql,
          mode: 'keyword_sweep',
          cfg: { manifestKey: 'rk-rt-new-04', workerIndex: 0, workerTotal: 4 },
          context: { is_global_fleet: true, id: null, workspace_id: 1 },
          workspaceId: 1,
          retryConfig: { emptyAnnotationRetryEnabled: false, emptyAnnotationRetryDays: 7 },
          inspectOptions: null
        })
      );
      assert.deepEqual(
        [workerOut.batchesClaimed, workerOut.transientDeferredCount, queue.length, requeued.length],
        [1, 1, 1, 1],
        'Production Phase-1B worker (inspectOptions=null) must exit immediately after 503 trips globalPidgetsCircuitBreaker'
      );
      assert.deepEqual([requeued[0].pinIds, requeued[0].lastError, requeued[0].batchId], [[pA.pin_id], 'pidgets_circuit_open', 201]);
      assert.ok(
        requeued[0].backoffMs >= 5_000 && requeued[0].backoffMs <= 15_000,
        `Expected 5_000..15_000ms requeue backoff on pidgets_circuit_open, got ${requeued[0].backoffMs}`
      );
    } finally {
      [console.warn, console.log] = [origWarn, origLog];
      resetTransport();
    }
  });
});
