/**
 * tests/221-pr-b-redteam-remediations.test.mjs
 *
 * Permanent Deterministic Red-Team Regression Suite for PR #51 (PR-B) (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  221.1 [P1-1]/[P2-1] V2-C (K>=2 503 circuit-breaker ping-pong eliminated on both per-slot & shared breakers)
 *        and V2-B (K=1 & same-cookie notifyCookieSwitch guard).
 *  221.2 [P1-2] V2-A stale-cookie hammering blocked under concurrency=2, post-pacer wake & Page 2..N continuations.
 *  221.3 [P1-3]/[P2-2] V2-E1/E1b coalesced all-cooling budget (<=600s, <50ms independent AbortSignal) & V2-E2 phantom Oracle strikes.
 *  221.4 [P1-4] V4-C2/C2b small/niche keywords commit cleanly while true mid-page Soft-Blocks remain 100% blocked.
 *  221.5 [P1-5]/[P2-3]/[P2-4] V1.2B Stage 8 SQL scope, V3(f) Page-2 500 guard, V3(h) legacy authHooks 1:1 telemetry,
 *        AIMD `_nextSlotMs` stale-key pruning, and Step 3 trailing-else workflow hygiene lock.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CircuitBreakerOpenError, globalPinterestAuthCircuitBreaker, resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { pinterestFetch } from '../src/core/pinterest/client.mjs';
import { createShardCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import { fetchSerpSearchPages } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { buildDualSerpMetadataAndStatus, computeDualSerpEvictionThresholds, evaluateSerpSideCompletion, executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { collectPhase1AAuthTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import { evaluateOvernightAnomalies } from '../scripts/overnight-digest.mjs';
import { splitWorkflowJobs } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { checkCiWorkflow } from '../scripts/lib/workflow-hygiene-ci.mjs';
import { createMockSql, loadWorkflowText, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const AimdCtor = globalPinterestAimdController.constructor;
const AUTH_URL = 'https://www.pinterest.com/resource/BaseSearchResource/get/?q=redteam';
const mkCookie = (id, extra = {}) => ({ id, label: `Cookie #${id}`, rawCookie: `_pinterest_sess=prb_rt_${id}_abcdef123456; _auth=1`, isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: 0, ...extra });
const mkPins = (n, startId = 980000000001) => Array.from({ length: n }, (_, i) => ({ type: 'pin', id: String(startId + i), images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${String(startId + i).padStart(32, '0')}.jpg` } } }));
const mkAds = (n, startId = 990000000001) => Array.from({ length: n }, (_, i) => ({ type: 'pin', id: String(startId + i), is_promoted: true, images: { '736x': { url: `https://i.pinimg.com/736x/dd/ee/ff/${String(startId + i).padStart(32, '0')}.jpg` } } }));
const serpJson = (results, bookmark = '-end-', status = 200) => new Response(JSON.stringify({ resource_response: { data: { results }, bookmark } }), { status, headers: { 'content-type': 'application/json' } });
const resetTransport = () => { resetAllPinterestCircuitBreakers(); globalPinterestAimdController.reset(); };

describe('221.1 [P1-1]/[P2-1] V2-C Breaker Ping-Pong Closure & V2-B Same-Cookie Guard', () => {
  it('V2-C: stops K>=2 503 outages at strictly 6 hits / 2 trips across 5 keywords (isolated & shared breaker) and recovers post-window', async () => {
    resetTransport();
    try {
      let now = 1_700_000_000_000;
      const session = createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)],
        shardIndex: 0, nowFn: () => now, authCircuitBreaker: globalPinterestAuthCircuitBreaker
      });
      let hits503 = 0;
      const fetch503 = async () => { hits503 += 1; return new Response('err', { status: 503 }); };

      for (let kw = 1; kw <= 5; kw++) {
        const res = await session.runWithCookieFailover(async (sel) => {
          try {
            for (let a = 0; a < 4; a++) {
              await pinterestFetch(`${AUTH_URL}&kw=${kw}`, {
                zone: 'AUTH_COOKIE', cookie: sel.cookie, authHooks: sel.authHooks,
                aimdController: null, fetchImpl: fetch503, deferAuthSuccess: true
              });
            }
            return { failover: false };
          } catch (err) {
            if (err instanceof CircuitBreakerOpenError) return { failover: true, circuitBreakerOpen: true };
            return { failover: false };
          }
        });
        assert.deepEqual([res.ok, res.circuitBreakerOpen, res.reason], [false, true, 'circuit_breaker_open']);
      }
      const slotTrips = session.getSlotById(101).circuitBreaker.totalTrips + session.getSlotById(202).circuitBreaker.totalTrips;
      assert.deepEqual([hits503, slotTrips, globalPinterestAuthCircuitBreaker.isOpen()], [6, 2, false]);

      // Advance past 30s outage window -> HALF_OPEN probe succeeds and closes Cookie #101 cleanly
      now += 31_000;
      const recovered = await session.runWithCookieFailover(async (sel) => {
        const r = await pinterestFetch(AUTH_URL, {
          zone: 'AUTH_COOKIE', cookie: sel.cookie, authHooks: sel.authHooks,
          aimdController: null, fetchImpl: async () => okJson({ ok: true })
        });
        return { failover: false, status: r.status };
      });
      assert.deepEqual([recovered.ok, recovered.cookieId, recovered.result.status, session.getSlotById(101).circuitBreaker.state], [true, 101, 200, 'CLOSED']);

      // Shared-breaker defense-in-depth (explicit circuitBreaker: globalPinterestAuthCircuitBreaker)
      resetTransport();
      let sharedNow = Date.now();
      let sharedHits = 0;
      const sharedSess = createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)],
        shardIndex: 0, nowFn: () => sharedNow, authCircuitBreaker: globalPinterestAuthCircuitBreaker
      });
      for (let kw = 1; kw <= 5; kw++) {
        await sharedSess.runWithCookieFailover(async (sel) => {
          try {
            for (let a = 0; a < 4; a++) {
              await pinterestFetch(`${AUTH_URL}&shared=${kw}`, {
                zone: 'AUTH_COOKIE', cookie: sel.cookie, authHooks: sel.authHooks,
                circuitBreaker: globalPinterestAuthCircuitBreaker,
                aimdController: null, fetchImpl: async () => { sharedHits += 1; return new Response('err', { status: 503 }); }
              });
            }
            return { failover: false };
          } catch (err) {
            if (err instanceof CircuitBreakerOpenError) return { failover: true, circuitBreakerOpen: true };
            return { failover: false };
          }
        });
      }
      assert.deepEqual([sharedHits, globalPinterestAuthCircuitBreaker.totalTrips, globalPinterestAuthCircuitBreaker.isOpen()], [6, 2, true]);
    } finally { resetTransport(); }
  });

  it('V2-B: rejects direct notifyCookieSwitch on K=1 pools and same-cookie IDs without resetting an OPEN breaker', async () => {
    resetTransport();
    try {
      const now = 1_700_000_000_000;
      const k1 = createShardCookiePoolSession({ sql: null, workspaceId: 2, cookies: [mkCookie(101)], nowFn: () => now, authCircuitBreaker: globalPinterestAuthCircuitBreaker });
      await k1.runWithCookieFailover(async () => ({ failover: false }));
      globalPinterestAuthCircuitBreaker.trip('HTTP 503', now);
      assert.deepEqual(k1.notifyCookieSwitch(101, { nowMs: now }), { switched: false, resetBreaker: false, cookieId: 101 });
      assert.equal(globalPinterestAuthCircuitBreaker.isOpen(now), true);

      const k2 = createShardCookiePoolSession({ sql: null, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)], nowFn: () => now, authCircuitBreaker: globalPinterestAuthCircuitBreaker });
      await k2.runWithCookieFailover(async () => ({ failover: false }));
      globalPinterestAuthCircuitBreaker.trip('HTTP 503', now);
      assert.deepEqual(k2.notifyCookieSwitch(101, { nowMs: now }), { switched: false, resetBreaker: false, cookieId: 101 });
      assert.equal(globalPinterestAuthCircuitBreaker.isOpen(now), true);
      assert.deepEqual(k2.notifyCookieSwitch(202, { nowMs: now }), { switched: true, resetBreaker: true, cookieId: 202 });
      assert.equal(globalPinterestAuthCircuitBreaker.isOpen(now), false);
    } finally { resetTransport(); }
  });
});

describe('221.2 [P1-2] V2-A Stale-Cookie Hammering Closure (concurrency=2, Post-Pacer & Page 2..N)', () => {
  it('V2-A: blocks queued sibling worker from transmitting HTTP with cooling Cookie #101 and auto-fails over to #202', async () => {
    resetTransport();
    try {
      const now = 1_700_000_000_000;
      const mockSql = createMockSql((q, vals) => {
        if (/SELECT id, cookie_health/i.test(q)) {
          return [
            { id: 101, cookie_health: 'valid', auth_cooldown_until: null, is_enabled: true },
            { id: 202, cookie_health: 'valid', auth_cooldown_until: null, is_enabled: true }
          ];
        }
        return [{ id: vals[1], auth_cooldown_until: new Date(now + 90_000).toISOString() }];
      });
      const session = createShardCookiePoolSession({
        sql: mockSql, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)],
        shardIndex: 0, fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
        nowFn: () => now, authCircuitBreaker: globalPinterestAuthCircuitBreaker
      });

      let releaseKw2, kw2Selected, kw1Switched;
      const kw2Gate = new Promise((r) => { releaseKw2 = r; });
      const kw2SelectedP = new Promise((r) => { kw2Selected = r; });
      const kw1SwitchedP = new Promise((r) => { kw1Switched = r; });
      const hitsByCookie = { 101: 0, 202: 0 };

      const makeFetch = (kw) => async (_u, init) => {
        const hdr = init?.headers?.Cookie || init?.headers?.cookie || '';
        const cid = hdr.includes('prb_rt_101') ? 101 : 202;
        hitsByCookie[cid] += 1;
        if (kw === 'KW1' && cid === 101) return new Response('{}', { status: 429, headers: { 'retry-after': '90' } });
        if (kw === 'KW1' && cid === 202) { kw1Switched(); return okJson({ ok: true }); }
        return okJson({ ok: true });
      };

      const p2 = session.runWithCookieFailover(async (sel) => {
        if (sel.cookieId === 101) { kw2Selected(); await kw2Gate; }
        const res = await pinterestFetch(`${AUTH_URL}&kw=2`, {
          zone: 'AUTH_COOKIE', cookie: sel.cookie, authHooks: sel.authHooks,
          fetchImpl: makeFetch('KW2'), deferAuthSuccess: true
        });
        return { failover: res.status === 429, status: res.status };
      });
      await kw2SelectedP;

      const p1 = session.runWithCookieFailover(async (sel) => {
        const res = await pinterestFetch(`${AUTH_URL}&kw=1`, {
          zone: 'AUTH_COOKIE', cookie: sel.cookie, authHooks: sel.authHooks,
          fetchImpl: makeFetch('KW1'), deferAuthSuccess: true
        });
        return { failover: res.status === 429, status: res.status };
      });
      await kw1SwitchedP;
      releaseKw2();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.deepEqual([r1.ok, r1.cookieId, r2.ok, r2.cookieId, hitsByCookie], [true, 202, true, 202, { 101: 1, 202: 2 }]);
    } finally { resetTransport(); }
  });

  it('aborts Page-2 continuation & post-pacer wake locally with 0 stale wire hits when sibling cools/expires Cookie #101', async () => {
    resetTransport();
    try {
      const now = 1_700_000_000_000;
      const session = createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)],
        shardIndex: 0, nowFn: () => now
      });
      const wireHits = { 101: 0, 202: 0 };
      await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (!ck) return serpJson(mkPins(25, 981000000001), '-end-');
        if (ck.includes('prb_rt_101')) {
          wireHits[101] += 1;
          // Sibling expires Cookie #101 right as Page 1 completes, before Page 2 starts!
          await session.getSlotById(101) && (session.getSlotById(101).expired = true);
          session.getSlotById(101).degraded = true;
          return serpJson(mkPins(12, 982000000001), 'bm_page2');
        }
        wireHits[202] += 1;
        return serpJson(mkPins(25, 983000000001), '-end-');
      }, async () => {
        const out = await executeDualSerpPasses(null, {
          workspaceId: 2, keywordId: 77, keywordText: 'rattan', query: 'rattan',
          rawCookie: '', targetCount: 25, maxPages: 3, excludePromoted: true,
          excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set(),
          skipGuestPass: true, poolSession: session
        });
        assert.deepEqual([out.authPassSucceeded, out.authFetchRes.cookieId, out.authFetchRes.organicPinsCollected, wireHits], [true, 202, 25, { 101: 1, 202: 1 }]);
      });

      // Post-pacer wake recheck: cookie cools DURING paceHostRequest sleep -> 0 HTTP hits
      let paceNow = 1_700_000_000_000;
      const pSess = createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: [mkCookie(101)],
        fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
        nowFn: () => paceNow, randomFn: () => 0
      });
      const aimd = new AimdCtor({
        nowFn: () => paceNow, randomFn: () => 0,
        sleepFn: async (ms) => { paceNow += ms; pSess.getSlotById(101).cooldownUntilMs = paceNow + 90_000; }
      });
      let netCalls = 0;
      await pinterestFetch(AUTH_URL, { zone: 'AUTH_COOKIE', cookie: mkCookie(101).rawCookie, authHooks: pSess.getPrimaryAuthHooks(), aimdController: aimd, fetchImpl: async () => { netCalls += 1; return okJson(); } });
      await assert.rejects(
        () => pinterestFetch(AUTH_URL, { zone: 'AUTH_COOKIE', cookie: mkCookie(101).rawCookie, authHooks: pSess.getPrimaryAuthHooks(), aimdController: aimd, fetchImpl: async () => { netCalls += 1; return okJson(); } }),
        (err) => err?.code === 'AUTH_COOKIE_UNAVAILABLE' && err?.status === 429
      );
      assert.equal(netCalls, 1, 'Cookie cooled during pacer sleep must NOT transmit on wire');
    } finally { resetTransport(); }
  });
});

describe('221.3 [P1-3]/[P2-2] V2-E1/E1b Coalesced Cooldown Budget & V2-E2 Phantom Oracle Strikes', () => {
  it('V2-E1/E1b: coalesces concurrent cooldown waits to 1 sleep/charge, preserves 180s+360s<=600s, and aborts per-caller in <50ms', async () => {
    // V2-E1: 1x 360s wall-clock cooldown under concurrency=2 -> 1 sleep, 360_000 charged (never 720_000)
    let now = 1_700_000_000_000;
    const sleeps360 = [];
    const s360 = createShardCookiePoolSession({
      sql: null, workspaceId: 2, cookies: [mkCookie(101)],
      fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
      nowFn: () => now, randomFn: () => 0,
      sleepImpl: (ms) => new Promise((resolve) => { sleeps360.push({ ms, resolve }); })
    });
    s360.getSlotById(101).cooldownUntilMs = now + 360_000;
    const w1 = s360.selectActiveCookie({ allowSleepWhenAllCooling: true });
    const w2 = s360.selectActiveCookie({ allowSleepWhenAllCooling: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sleeps360.map((s) => s.ms), [360_000], 'Concurrent callers must coalesce onto 1 sleep');
    now += 360_000;
    sleeps360[0].resolve();
    const [r1, r2] = await Promise.all([w1, w2]);
    assert.deepEqual([r1.ok, r2.ok, s360.cumulativeCooldownWaitMs], [true, true, 360_000]);

    // V2-E1b: Wave 1 (180s under concurrency=2) -> Wave 2 (360s, total 540s <= 600s succeeds) -> Wave 3 (180s exhausts)
    let now180 = 1_700_000_000_000;
    const sleeps180 = [];
    const s180 = createShardCookiePoolSession({
      sql: null, workspaceId: 2, cookies: [mkCookie(101)],
      fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
      nowFn: () => now180, randomFn: () => 0,
      sleepImpl: (ms) => new Promise((resolve) => { sleeps180.push({ ms, resolve }); })
    });
    s180.getSlotById(101).cooldownUntilMs = now180 + 180_000;
    const a1 = s180.selectActiveCookie({ allowSleepWhenAllCooling: true });
    const a2 = s180.selectActiveCookie({ allowSleepWhenAllCooling: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sleeps180.length, 1);
    now180 += 180_000;
    sleeps180.splice(0)[0].resolve();
    await Promise.all([a1, a2]);
    assert.equal(s180.cumulativeCooldownWaitMs, 180_000);

    s180.getSlotById(101).cooldownUntilMs = now180 + 360_000;
    const w2p = s180.selectActiveCookie({ allowSleepWhenAllCooling: true });
    await new Promise((r) => setTimeout(r, 10));
    now180 += 360_000;
    sleeps180.splice(0)[0].resolve();
    const wave2 = await w2p;
    assert.deepEqual([wave2.ok, s180.cumulativeCooldownWaitMs], [true, 540_000]);

    s180.getSlotById(101).cooldownUntilMs = now180 + 180_000;
    const wave3 = await s180.selectActiveCookie({ allowSleepWhenAllCooling: true });
    assert.deepEqual([wave3.ok, wave3.cooldownBudgetExhausted, s180.cumulativeCooldownWaitMs], [false, true, 540_000]);

    // Leader aborts in <50ms while Follower remains active and completes cleanly
    let nowAb = 1_700_000_000_000;
    const sleepsAb = [];
    const sAb = createShardCookiePoolSession({
      sql: null, workspaceId: 2, cookies: [mkCookie(101)],
      fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
      nowFn: () => nowAb, randomFn: () => 0,
      sleepImpl: (ms, sig) => new Promise((resolve) => {
        sleepsAb.push({ ms, sig, resolve });
        sig?.addEventListener?.('abort', () => resolve(), { once: true });
      })
    });
    sAb.getSlotById(101).cooldownUntilMs = nowAb + 180_000;
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const l1 = sAb.selectActiveCookie({ allowSleepWhenAllCooling: true, signal: ac1.signal });
    const l2 = sAb.selectActiveCookie({ allowSleepWhenAllCooling: true, signal: ac2.signal });
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    ac1.abort(new DOMException('leader-abort', 'AbortError'));
    const l1Res = await l1;
    assert.equal(l1Res.aborted, true);
    assert.ok(Date.now() - t0 < 50, 'Leader abort must settle in <50ms');
    assert.equal(sleepsAb[0].sig.aborted, false, 'Follower still waiting must keep underlying sleep alive');
    nowAb += 180_000;
    sleepsAb[0].resolve();
    const l2Res = await l2;
    assert.deepEqual([l2Res.ok, sAb.cumulativeCooldownWaitMs], [true, 180_000]);
  });

  it('V2-E2: ignores same-wave in-flight Guest Oracle strikes on already-cooling slots so Wave 2 needs all 3 strikes', async () => {
    let now = 1_700_000_000_000;
    const sess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, cookies: [mkCookie(101)],
      fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
      nowFn: () => now
    });
    await sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now });
    await sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now });
    const [o1, o2] = await Promise.all([
      sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now }),
      sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now })
    ]);
    assert.deepEqual([o1.triggered, o1.strikes, o1.escalations, o1.safeRps], [true, 0, 1, 0.75]);
    assert.deepEqual([o2.triggered, o2.ignored, o2.strikes, o2.escalations, o2.safeRps], [false, true, 0, 1, 0.75]);

    // After cooldown expires, Wave 2 still requires 3 full strikes (2 strikes must NOT trigger)
    now += 185_000;
    assert.equal((await sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now })).strikes, 1);
    assert.equal((await sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now })).strikes, 2);
    const wave2Tri = await sess.recordSerpGuestOracleOutcome({ cookieId: 101, authOrganic: 0, guestOrganic: 20, nowMs: now });
    assert.deepEqual([wave2Tri.triggered, wave2Tri.escalations, wave2Tri.cooldownSec, wave2Tri.safeRps], [true, 2, 360, 0.2813]);
  });
});

describe('221.4 [P1-4] V4-C2/C2b Small/Niche Keywords Commit vs True Mid-Page Soft-Block Protection', () => {
  it('commits genuine 8-pin cold/warm niche & 24/25 trailing-bookmark feeds while still blocking true mid-page Soft-Blocks', async () => {
    resetTransport();
    try {
      // V4-C2: Cold 8-pin niche keyword (trailing bookmark + Page-2 [] on both Auth & Guest)
      let aPg = 0, gPg = 0;
      await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (!ck) return ++gPg === 1 ? serpJson(mkPins(8, 984000000001), 'stale_tail_bm') : serpJson([], '-end-');
        return ++aPg === 1 ? serpJson(mkPins(8, 984000000001), 'stale_tail_bm') : serpJson([], '-end-');
      }, async () => {
        const authRes = await fetchSerpSearchPages({ query: 'tiny-niche', rawCookie: mkCookie(101).rawCookie, mode: 'auth', targetCount: 25 });
        const guestRes = await fetchSerpSearchPages({ query: 'tiny-niche', rawCookie: '', mode: 'guest', targetCount: 25 });
        const th = computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 0, priorGuestCount: 0 });
        const evalAuth = evaluateSerpSideCompletion({
          passSucceeded: true, organicCount: authRes.organicPinsCollected, maxObservedRank: authRes.maxObservedOrganicRank,
          effectiveTarget: 25, priorCount: 0, expectedCount: th.expectedCount, minRequiredForEviction: th.minRequiredForEviction,
          hasMore: authRes.hasMore, emptyPageOnContinuation: authRes.emptyPageOnContinuation, peerOrganicCount: guestRes.organicPinsCollected
        });
        const evalGuest = evaluateSerpSideCompletion({
          passSucceeded: true, organicCount: guestRes.organicPinsCollected, maxObservedRank: guestRes.maxObservedOrganicRank,
          effectiveTarget: 25, priorCount: 0, expectedCount: th.expectedGuestCount, minRequiredForEviction: th.guestMinRequiredForEviction,
          hasMore: guestRes.hasMore, emptyPageOnContinuation: guestRes.emptyPageOnContinuation, peerOrganicCount: authRes.organicPinsCollected
        });
        const status = buildDualSerpMetadataAndStatus({
          keywordRow: { metadata: {}, last_crawled_at: null }, authPassAttempted: true, authPassSucceeded: true,
          guestPassSucceeded: true, runGuestPass: true, authFetchRes: authRes, crawledCount: 8,
          guestResolution: { resolvedGuestPins: mkPins(8), unresolvedGuestPins: [] }, totalGuestObserved: 8,
          totalPromotedObserved: 0, isSuspectedIncompleteCrawl: evalAuth.isSuspectedIncomplete, guestIncomplete: evalGuest.isSuspectedIncomplete,
          climbedCount: 0, droppedCount: 0, stableCount: 0, newEntryCount: 8, droppedOutList: []
        });
        assert.deepEqual([authRes.emptyPageOnContinuation, evalAuth.canCommit, evalGuest.canCommit, status.crawlStatus], [true, true, true, 'ok']);
        assert.ok(status.lastAuthCrawledAtVal && status.lastGuestCrawledAtVal && status.lastCrawledAtVal);
      });

      // V4-C2b: 24/25 keyword (prior=24, trailing bookmark + P2 []) commits cleanly
      const eval24 = evaluateSerpSideCompletion({
        passSucceeded: true, organicCount: 24, maxObservedRank: 24, effectiveTarget: 25,
        priorCount: 24, expectedCount: 24, minRequiredForEviction: 16, hasMore: false,
        emptyPageOnContinuation: true, peerOrganicCount: 24
      });
      assert.deepEqual([eval24.canCommit, eval24.isSuspectedIncomplete], [true, false]);

      // Cold-keyword true mid-page Soft-Block (prior=0, Auth=12 + P2 [], Guest corroboration=25) -> STILL blocked!
      const evalColdBlock = evaluateSerpSideCompletion({
        passSucceeded: true, organicCount: 12, maxObservedRank: 12, effectiveTarget: 25,
        priorCount: 0, expectedCount: 25, minRequiredForEviction: 5, hasMore: false,
        emptyPageOnContinuation: true, promotedObservedCount: 8, peerOrganicCount: 25
      });
      assert.deepEqual([evalColdBlock.canCommit, evalColdBlock.isSuspectedIncomplete, evalColdBlock.cutoffTruncated], [false, true, true]);

      // Warm-keyword true mid-page Soft-Block (prior=25, Auth=18 + P2 []) -> STILL 100% blocked!
      const evalWarmBlock = evaluateSerpSideCompletion({
        passSucceeded: true, organicCount: 18, maxObservedRank: 18, effectiveTarget: 25,
        priorCount: 25, expectedCount: 25, minRequiredForEviction: 17, hasMore: false,
        emptyPageOnContinuation: true, promotedObservedCount: 7, peerOrganicCount: 25
      });
      assert.deepEqual([evalWarmBlock.canCommit, evalWarmBlock.isSuspectedIncomplete, evalWarmBlock.cutoffTruncated], [false, true, true]);
    } finally { resetTransport(); }
  });
});

describe('221.5 [P1-5]/[P2-3]/[P2-4] Stage 8 Scope, Page-2 500 Guard, Legacy Hooks & Hygiene', () => {
  it('V1.2B: collects Phase 1A Auth telemetry across all enabled-cookie workspaces regardless of guest_only_discovery', async () => {
    const warnings = [];
    const sql = createMockSql(() => ([
      { workspace_id: 7, enabled_cookies: 2, crawled_keywords_today: 20, clean_auth_keywords_today: 0, soft_blocked_today: 10, partial_today: 10, missing_auth_today: 20, degraded_keywords_today: 20 }
    ]));
    const p1a = await collectPhase1AAuthTelemetry(sql, { utcDate: '2026-12-25', workspaceId: null, warnings });
    assert.equal(warnings.length, 0);
    assert.doesNotMatch(sql.calls[0].sql, /guest_only_discovery/i, 'Phase 1A telemetry MUST NOT filter out guest_only_discovery=TRUE workspaces');
    assert.match(sql.calls[0].sql, /INNER JOIN public\.workspace_cookie_pool wcp/i);
    assert.match(sql.calls[0].sql, /HAVING COUNT\(wcp\.id\) FILTER \(WHERE wcp\.is_enabled = TRUE\) > 0/i);
    const evalOut = evaluateOvernightAnomalies({
      cookie_pool: { enabled_cookies: 2, total_cookies: 2, healthy_count: 2 },
      phase1a_auth: p1a
    });
    assert.deepEqual([evalOut.severity, evalOut.anomalies.map((a) => a.code)], ['warning', ['phase1a_auth_degradation']]);
  });

  it('V3(f) & V3(h): skips onAuthSuccess on Page-2 500 abort and preserves 1:1 per-page telemetry on legacy hooks', async () => {
    resetTransport();
    try {
      const flushes = [];
      let validWrites = 0;
      const sql = createMockSql((q, vals) => {
        if (/auth_daily_requests\s*=\s*CASE/i.test(q)) flushes.push(Number(vals[0]));
        if (/SET\s+cookie_health\s*=\s*'valid'/i.test(q)) validWrites += 1;
        return [];
      });
      const hooks = createWorkspacePinterestAuthHooks({ sql, workspaceId: 2, cookieId: 10, cookieHealth: 'untested', checkSharedGuard: false });
      hooks.getState().consecutive412Count = 2;
      hooks.getState().consecutive429Count = 1;

      let seq = 0;
      await withMockedGlobalFetch(async () => (++seq === 1 ? serpJson(mkPins(14, 985000000001), 'bm2') : new Response('err', { status: 500 })), async () => {
        const res = await fetchSerpSearchPages({ query: 'err500', rawCookie: mkCookie(10).rawCookie, mode: 'auth', workspaceId: 2, cookieId: 10, targetCount: 25, authHooks: hooks });
        assert.deepEqual([res.paginationAbortedByHttp, res.lastHttpStatus, res.organicPinsCollected], [true, 500, 14]);
      });
      await hooks.flushTelemetry();
      assert.deepEqual([hooks.getState().consecutive412Count, hooks.getState().consecutive429Count, validWrites, flushes], [2, 1, 0, [1]]);

      // V3(h): Legacy custom authHooks without onAuthRequestSent gets exact 1:1 per-page calls on 3-page 200
      const legacyCalls = [];
      const legacyHooks = { getState: () => ({ consecutive412Count: 0 }), onAuthSuccess: (o) => { legacyCalls.push(o); } };
      let lp = 0;
      const pages = [serpJson([...mkPins(10, 986000000001), ...mkAds(5)], 'bm1'), serpJson(mkPins(10, 986000000101), 'bm2'), serpJson(mkPins(5, 986000000201), '-end-')];
      await withMockedGlobalFetch(async () => pages[lp++], async () => {
        const r = await fetchSerpSearchPages({ query: 'legacy3', rawCookie: mkCookie(10).rawCookie, mode: 'auth', targetCount: 25, authHooks: legacyHooks });
        assert.equal(r.organicPinsCollected, 25);
      });
      assert.equal(legacyCalls.length, 3);
      assert.equal(legacyCalls.every((c) => c.status === 200 && c.skipTelemetry === false), true);
    } finally { resetTransport(); }
  });

  it('P2-4: prunes expired _nextSlotMs keys above 64 entries and catches Step 3 trailing-else tampering', async () => {
    let now = 1_000_000;
    const aimd = new AimdCtor({ nowFn: () => now, randomFn: () => 0, enableHostPacing: false });
    for (let i = 1; i <= 70; i++) {
      await aimd.paceHostRequest('www_auth', { pacingKey: `www_auth:cookie:${i}`, minMs: 500, maxMs: 500 });
    }
    now += 10_000;
    await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:999', minMs: 500, maxMs: 500 });
    assert.equal(aimd._nextSlotMs.size, 1, 'Expired dynamic pacingKey entries must be pruned once size > 64');
    assert.equal(aimd._nextSlotMs.has('www_auth:cookie:999'), true);

    const ciText = await loadWorkflowText('ci.yml');
    const hookPos = ciText.indexOf('elif [ -n "${VPS_DEPLOY_HOOK_URL}" ]');
    const s3bPos = ciText.indexOf('3b. Automated Deploy');
    const tampered = ciText.slice(0, hookPos) + ciText.slice(hookPos, s3bPos).replace(/\belse\b/, 'elif false; then') + ciText.slice(s3bPos);
    const errs = [];
    checkCiWorkflow(splitWorkflowJobs(tampered), tampered, errs, { strictHardening: true });
    assert.ok(errs.some((e) => /Step 3 must fail closed/i.test(e)), `Expected trailing-else tamper rejection, got: ${errs}`);
  });
});
