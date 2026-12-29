/**
 * tests/218-pr-b-cookie-fleet-pacer-and-auth-transport.test.mjs
 *
 * Pure-Behavioral Regression Suite for PR-B Lane 2 (`<= 490 NL`, 0 `node:fs`, 0 live network):
 * 1. L2 `www_auth` `{1,1,1}` lock, per-cookie `pacingKey` slot isolation, `reset('www_auth')` wildcard clear,
 *    and `NODE_ENV=test` / `NODE_TEST_CONTEXT` zero real wall-clock sleep guard
 * 2. L3 `cookie-fleet-pacer.mjs` dynamic `K_effective` (`2 -> 1 -> 2`), post-cooldown wake-up stagger,
 *    cookie-aware `computePhaseStaggerMs`, and Fastify interactive `150–350ms` isolation
 * 3. Guest Oracle 3-strike soft-block escalation (`180s -> 360s -> 600s`, `2.0 -> 1.0 -> 0.5` floor),
 *    reset on `authOrganic > 0`, `< 10` non-trigger, and default `120s` vs extended `600s` cooldown clamp
 * 4. `pinterestFetch` `deferAuthSuccess: true` (`onAuthRequestSent` telemetry without validating or resetting
 *    `412`/`429`, zero leak into `fetchOpts`), sibling circuit-breaker isolation (`notifyCookieSwitch`),
 *    0ms skip of expired cookies, `AbortSignal` forwarding, and `<= 600_000ms` cumulative cooldown cap
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { globalPinterestAuthCircuitBreaker } from '../src/core/pinterest/circuit-breaker-hosts.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { pinterestFetch } from '../src/core/pinterest/client.mjs';
import { clampCooldownSec } from '../src/modules/workspaces/auth-session-sql.mjs';
import { createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import { createShardCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const AimdCtor = globalPinterestAimdController.constructor;
const AUTH_URL = 'https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%7D';
const okJson = (body = { ok: true }, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const makeCookie = (id, tag, extra = {}) => ({
  id,
  label: `Cookie #${id}`,
  rawCookie: `_pinterest_sess=prB_${tag}_${id}_token998877; _auth=1`,
  isEnabled: true,
  cookieHealth: 'valid',
  authCooldownUntilMs: 0,
  ...extra
});

function createPoolSqlHarness(initialRows = [], nowFn = Date.now) {
  const rowsById = new Map(initialRows.map((r) => [Number(r.id), { ...r }]));
  const cooldownWrites = [];
  const validWrites = [];
  const flushWrites = [];
  const sql = createMockSql((q, vals) => {
    if (/SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q)) {
      if (/WHERE id =/i.test(q)) {
        const hit = rowsById.get(Number(vals[0]));
        return hit ? [{ ...hit }] : [];
      }
      return Array.from(rowsById.values()).map((r) => ({ ...r }));
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET aimd_target_rps =/i.test(q)) {
      const hasCd = /auth_cooldown_until = GREATEST/i.test(q);
      const nextRps = Number(vals[0]);
      const nextStrikes = Number(vals[1]);
      const cid = Number(hasCd ? vals[5] : vals[2]);
      const expectedGen = Number(hasCd ? vals[7] : vals[4]);
      const row = rowsById.get(cid);
      if (row && Number(row.aimd_generation || 1) !== expectedGen) return [];
      const nextGen = (row ? Number(row.aimd_generation || 1) : expectedGen) + 1;
      let iso = row?.auth_cooldown_until ?? null;
      if (hasCd) {
        const sec = Number(vals[4]);
        iso = new Date(Number(nowFn()) + sec * 1000).toISOString();
        cooldownWrites.push({ cookieId: cid, sec, iso });
      }
      if (row) {
        row.aimd_target_rps = nextRps;
        row.backoff_strike_count = nextStrikes;
        row.aimd_generation = nextGen;
        row.auth_cooldown_until = iso;
      }
      return [{ id: cid, aimd_target_rps: nextRps, aimd_generation: nextGen, backoff_strike_count: nextStrikes, auth_cooldown_until: iso }];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET auth_cooldown_until = GREATEST/i.test(q)) {
      const [sec, cid] = [Number(vals[0]), Number(vals[1])];
      const iso = new Date(Number(nowFn()) + sec * 1000).toISOString();
      cooldownWrites.push({ cookieId: cid, sec, iso });
      if (rowsById.has(cid)) rowsById.get(cid).auth_cooldown_until = iso;
      return [{ id: cid, auth_cooldown_until: iso }];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET cookie_health = 'valid'/i.test(q)) {
      validWrites.push({ cookieId: Number(vals[0]) });
      return [];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET auth_daily_requests =/i.test(q)) {
      flushWrites.push({ count: Number(vals[0]), cookieId: Number(vals[2]), workspaceId: Number(vals[3]) });
      return [];
    }
    return [];
  });
  return { sql, rowsById, cooldownWrites, validWrites, flushWrites };
}

describe('218.1 L2 www_auth {1,1,1}, Per-Cookie Pacing Slot Isolation & Zero-Sleep Test Guard', () => {
  it('locks www_auth to {1,1,1}, isolates per-cookie pacingKey cursors, clears www_auth:* on reset, and avoids real sleep in test env', async () => {
    let fakeNow = 500_000;
    const sleeps = [];
    const aimd = new AimdCtor({
      nowFn: () => fakeNow,
      sleepFn: async (ms) => { sleeps.push(ms); fakeNow += ms; },
      randomFn: () => 0
    });

    assert.deepEqual(
      [aimd.getLimit('www_auth'), aimd.getSnapshot().www_auth.min, aimd.getSnapshot().www_auth.max],
      [1, 1, 2]
    );
    for (let i = 0; i < 40; i++) aimd.recordSuccess('www_auth', 50, 200);
    assert.equal(aimd.getLimit('www_auth'), 2, 'www_auth must cap strictly at max=2');
    aimd.recordFailure('www_auth', 429);
    assert.equal(aimd.getLimit('www_auth'), 1);

    // Per-cookie slot isolation: advancing cookie:10 never delays cookie:20
    const w10a = await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 2000, maxMs: 2000 });
    const w20a = await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:20', minMs: 2000, maxMs: 2000 });
    assert.deepEqual([w10a, w20a, sleeps], [0, 0, []]);

    const w10b = await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 2000, maxMs: 2000 });
    assert.deepEqual([w10b, sleeps], [2000, [2000]]);
    // After fakeNow advanced +2000, cookie:20 slot (502_000) is now ready with 0ms wait
    const w20b = await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:20', minMs: 2000, maxMs: 2000 });
    assert.deepEqual([w20b, sleeps], [0, [2000]]);

    // Seed widgets slot + reset('www_auth') -> must clear www_auth and all www_auth:cookie:* keys, keeping widgets intact
    await aimd.paceHostRequest('widgets');
    aimd.reset('www_auth');
    const w10c = await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 2000, maxMs: 2000 });
    const w20c = await aimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:20', minMs: 2000, maxMs: 2000 });
    const wWidgets = await aimd.paceHostRequest('widgets');
    assert.deepEqual([w10c, w20c], [0, 0], 'reset("www_auth") must delete all www_auth:* slot cursors');
    assert.equal(wWidgets, 1200, 'reset("www_auth") must not clear widgets slot cursor');

    // NODE_ENV=test / NODE_TEST_CONTEXT zero wall-clock sleep guard without sleepFn
    const noSpyAimd = new AimdCtor({ nowFn: () => 100_000, randomFn: () => 0.5 });
    assert.equal(noSpyAimd.enableHostPacing, false);
    const tWallStart = Date.now();
    const d0 = await noSpyAimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 3000, maxMs: 3000 });
    const d1 = await noSpyAimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 3000, maxMs: 3000 });
    assert.deepEqual([d0, d1], [0, 3000]);
    assert.ok(Date.now() - tWallStart < 200, 'www_auth must incur 0ms real wall-clock sleep in test mode without sleepFn');

    // Explicit enableHostPacing: true still honors AbortSignal
    const prodAimd = new AimdCtor({ enableHostPacing: true, nowFn: () => 200_000, randomFn: () => 0 });
    await prodAimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 5000, maxMs: 5000 });
    const ac = new AbortController();
    ac.abort(new DOMException('aborted', 'AbortError'));
    await assert.rejects(
      () => prodAimd.paceHostRequest('www_auth', { pacingKey: 'www_auth:cookie:10', minMs: 5000, maxMs: 5000, signal: ac.signal }),
      (e) => e?.name === 'AbortError'
    );
  });
});

describe('218.2 Dynamic K_effective Fleet Pacer, Phase Stagger & Fastify 150-350ms Isolation', () => {
  it('recomputes S_c and intervals dynamically on K_effective 2 -> 1 -> 2, adds one-shot post-cooldown wake-up jitter, and isolates Fastify interactive callers', async () => {
    resetAllPinterestCircuitBreakers();
    let fakeNow = 1_000_000;
    const cookies = [makeCookie(10, 'dynA'), makeCookie(20, 'dynB')];

    // 1. Dynamic K_effective = 2 -> 1 -> 2 with activeShards = 8, safeRpsPerCookie = 2.0
    const sess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, cookies, shardIndex: 0,
      fleetPacing: { enabled: true, activeShards: 8, safeRpsPerCookie: 2.0 },
      nowFn: () => fakeNow, randomFn: () => 0
    });
    const hooks10 = sess.getPrimaryAuthHooks();
    const sel20 = await sess.selectActiveCookie({ excludeIds: new Set([10]) });
    const hooks20 = sel20.authHooks;

    const cfgInit10 = hooks10.getPacingConfig();
    assert.deepEqual(
      [cfgInit10.pacingKey, cfgInit10.kEffective, cfgInit10.shardsPerCookie, cfgInit10.perShardIntervalMs, cfgInit10.minMs, cfgInit10.maxMs, cfgInit10.wakeupStaggerMs],
      ['www_auth:cookie:10', 2, 4, 2000, 1800, 2200, 0]
    );

    // Cookie #10 enters cooldown -> K_effective drops 2 -> 1 -> Cookie #20 immediately stretches 2000ms -> 4000ms ([3600, 4400])
    await hooks10.onAuthCooldown({ status: 429, retryAfterSec: 90 });
    const cfgDeg20 = hooks20.getPacingConfig();
    assert.deepEqual(
      [cfgDeg20.pacingKey, cfgDeg20.kEffective, cfgDeg20.shardsPerCookie, cfgDeg20.perShardIntervalMs, cfgDeg20.minMs, cfgDeg20.maxMs],
      ['www_auth:cookie:20', 1, 8, 4000, 3600, 4400]
    );

    // Advance past Cookie #10's 90s cooldown -> K_effective recovers 1 -> 2, #10 AIMD halved 2.0 -> 1.0 (4000ms [3600, 4400]) + one-shot post-cooldown wake-up stagger
    fakeNow += 95_000;
    const cfgWake10 = hooks10.getPacingConfig();
    assert.deepEqual([cfgWake10.kEffective, cfgWake10.safeRps], [2, 1.0]);
    assert.ok(cfgWake10.wakeupStaggerMs > 0, `Expected positive post-cooldown wake-up stagger, got ${cfgWake10.wakeupStaggerMs}`);
    assert.deepEqual([cfgWake10.minMs, cfgWake10.maxMs], [3600 + cfgWake10.wakeupStaggerMs, 4400 + cfgWake10.wakeupStaggerMs]);

    // 2nd request after cooldown returns to steady-state ±10% [3600, 4400] at stepped-down 1.0 RPS
    const cfgSteady10 = hooks10.getPacingConfig();
    assert.deepEqual([cfgSteady10.wakeupStaggerMs, cfgSteady10.minMs, cfgSteady10.maxMs], [0, 3600, 4400]);

    // 2. Cookie-aware startup phase stagger across 8 shards with K_effective = 2 vs K_effective = 1
    const offsetsK2 = Array.from({ length: 8 }, (_, shardIdx) =>
      createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies, shardIndex: shardIdx,
        fleetPacing: { enabled: true, activeShards: 8, safeRpsPerCookie: 2.0 },
        nowFn: () => fakeNow, randomFn: () => 0
      }).computePhaseStaggerMs()
    );
    assert.deepEqual(offsetsK2, [0, 0, 500, 500, 1000, 1000, 1500, 1500]);

    const oneCooling = [makeCookie(10, 'cA', { authCooldownUntilMs: fakeNow + 60_000 }), makeCookie(20, 'cB')];
    const offsetsK1 = Array.from({ length: 4 }, (_, shardIdx) =>
      createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: oneCooling, shardIndex: shardIdx,
        fleetPacing: { enabled: true, activeShards: 8, safeRpsPerCookie: 2.0 },
        nowFn: () => fakeNow, randomFn: () => 0
      }).computePhaseStaggerMs()
    );
    assert.deepEqual(offsetsK1, [0, 500, 1000, 1500]);

    // Returns 0 when activeShards <= 1, K_effective <= 0, or fleetPacing disabled
    const singleShard = createShardCookiePoolSession({
      sql: null, workspaceId: 2, cookies, shardIndex: 0,
      fleetPacing: { enabled: true, activeShards: 1, safeRpsPerCookie: 2.0 },
      nowFn: () => fakeNow, randomFn: () => 0
    });
    assert.equal(singleShard.computePhaseStaggerMs(), 0);

    const allExpiredSess = createShardCookiePoolSession({
      sql: null, workspaceId: 2,
      cookies: [makeCookie(10, 'expA', { cookieHealth: 'expired' })],
      shardIndex: 2, fleetPacing: { enabled: true, activeShards: 8, safeRpsPerCookie: 2.0 },
      nowFn: () => fakeNow, randomFn: () => 0
    });
    assert.equal(allExpiredSess.computePhaseStaggerMs(), 0);

    // 3. End-to-end pinterestFetch honors hookPacing when fleet enabled vs 150-350ms Fastify default when disabled
    const fleetSleeps = [];
    let fleetNow = 2_000_000;
    const fleetAimd = new AimdCtor({ nowFn: () => fleetNow, sleepFn: async (ms) => { fleetSleeps.push(ms); fleetNow += ms; }, randomFn: () => 0 });
    await pinterestFetch(AUTH_URL, { zone: 'AUTH_COOKIE', cookie: cookies[0].rawCookie, authHooks: hooks10, aimdController: fleetAimd, fetchImpl: async () => okJson() });
    await pinterestFetch(AUTH_URL, { zone: 'AUTH_COOKIE', cookie: cookies[0].rawCookie, authHooks: hooks10, aimdController: fleetAimd, fetchImpl: async () => okJson() });
    assert.deepEqual(fleetSleeps, [3600], 'Fleet-enabled pinterestFetch must pace with live AIMD hookPacing [3600, 4400]');

    const fastifySess = createShardCookiePoolSession({ sql: null, workspaceId: 2, cookies, shardIndex: 0 });
    assert.equal(fastifySess.getPrimaryAuthHooks().getPacingConfig(), null);
    assert.equal(fastifySess.computePhaseStaggerMs(), 0);
    const fastifySleeps = [];
    let fastNow = 3_000_000;
    const fastAimd = new AimdCtor({ nowFn: () => fastNow, sleepFn: async (ms) => { fastifySleeps.push(ms); fastNow += ms; }, randomFn: () => 0.5 });
    const singleHooks = createWorkspacePinterestAuthHooks({ sql: null, workspaceId: 2, cookieId: 10 });
    await pinterestFetch(AUTH_URL, { zone: 'AUTH_COOKIE', cookie: cookies[0].rawCookie, authHooks: singleHooks, aimdController: fastAimd, fetchImpl: async () => okJson() });
    await pinterestFetch(AUTH_URL, { zone: 'AUTH_COOKIE', cookie: cookies[0].rawCookie, authHooks: singleHooks, aimdController: fastAimd, fetchImpl: async () => okJson() });
    assert.equal(fastifySleeps.length, 1);
    assert.ok(fastifySleeps[0] >= 150 && fastifySleeps[0] <= 350, `Fastify interactive jitter must stay 150..350ms, got ${fastifySleeps[0]}`);
  });
});

describe('218.3 Guest Oracle 3-Strike Escalation (180s -> 360s -> 600s & 2.0 -> 1.0 -> 0.5)', () => {
  it('ignores guestOrganic < 10, resets strikes on authOrganic > 0, and escalates PG16 cooldowns & safeRps step-down cleanly', async () => {
    assert.deepEqual([clampCooldownSec(240), clampCooldownSec(360, { maxCooldownSec: 600 }), clampCooldownSec(999, { maxCooldownSec: 999 })], [120, 360, 600]);

    let fakeNow = 4_000_000;
    const db = createPoolSqlHarness([
      { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null },
      { id: 20, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }
    ], () => fakeNow);
    const sess = createShardCookiePoolSession({
      sql: db.sql, workspaceId: 2, shardIndex: 0,
      cookies: [makeCookie(10, 'oraA'), makeCookie(20, 'oraB')],
      fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
      nowFn: () => fakeNow, randomFn: () => 0
    });

    // guestOrganic < 10 MUST NOT increment strikes
    const lowGuest = await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 0, guestOrganic: 9, nowMs: fakeNow });
    assert.deepEqual([lowGuest.triggered, lowGuest.failover, lowGuest.strikes, lowGuest.safeRps], [false, false, 0, 2.0]);

    // 2 strikes (1st proactively steps down 2.0 -> 1.5 RPS via CAS) then authOrganic > 0 resets strikes cleanly to 0
    assert.equal((await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 0, guestOrganic: 12, nowMs: fakeNow })).strikes, 1);
    assert.equal((await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 0, guestOrganic: 15, nowMs: fakeNow })).strikes, 2);
    const resetRes = await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 5, guestOrganic: 0, nowMs: fakeNow });
    assert.deepEqual([resetRes.triggered, resetRes.failover, resetRes.strikes, resetRes.safeRps], [false, false, 0, 1.5]);
    assert.equal(db.cooldownWrites.length, 0);

    // Escalations #1 (180s, 1.5*0.75*0.5=0.5625), #2 (360s, 0.25 floor), #3 (600s, 0.25 floor), #4 (600s, 0.25 floor)
    const expected = [
      { esc: 1, sec: 180, rps: 0.5625 },
      { esc: 2, sec: 360, rps: 0.25 },
      { esc: 3, sec: 600, rps: 0.25 },
      { esc: 4, sec: 600, rps: 0.25 }
    ];
    for (const exp of expected) {
      assert.equal((await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 0, guestOrganic: 10, nowMs: fakeNow })).triggered, false);
      assert.equal((await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 0, guestOrganic: 14, nowMs: fakeNow })).triggered, false);
      const tri = await sess.recordSerpGuestOracleOutcome({ cookieId: 10, authOrganic: 0, guestOrganic: 20, nowMs: fakeNow });
      assert.deepEqual(
        [tri.triggered, tri.failover, tri.strikes, tri.escalations, tri.cooldownSec, tri.nextSafeRps, tri.cooldownUntilMs],
        [true, true, 0, exp.esc, exp.sec, exp.rps, fakeNow + (exp.sec * 1000)]
      );
      // Verify live K_effective dropped to 1 on healthy sibling #20 while #10 cools
      const sel20 = await sess.selectActiveCookie({ nowMs: fakeNow });
      assert.equal(sel20.cookieId, 20);
      assert.equal(sel20.authHooks.getPacingConfig({ nowMs: fakeNow }).kEffective, 1);

      // Advance clock past cooldown and verify post-cooldown wake-up stagger + stepped-down safeRps on #10
      fakeNow += (exp.sec + 5) * 1000;
      const wakeCfg10 = sess.getPrimaryAuthHooks().getPacingConfig({ nowMs: fakeNow });
      assert.deepEqual([wakeCfg10.kEffective, wakeCfg10.safeRps], [2, exp.rps]);
      assert.ok(wakeCfg10.wakeupStaggerMs > 0);
    }
    assert.deepEqual(db.cooldownWrites.map((w) => [w.cookieId, w.sec]), [[10, 180], [10, 360], [10, 600], [10, 600]]);
  });
});

describe('218.4 deferAuthSuccess Seam, Sibling Breaker Isolation, 0ms Expired Skip & 600s Budget Cap', () => {
  it('routes deferAuthSuccess: true to onAuthRequestSent without validating or resetting 412/429 and never leaks into fetchOpts', async () => {
    resetAllPinterestCircuitBreakers();
    globalPinterestAimdController.reset();
    try {
      const db = createPoolSqlHarness([
        { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'untested', auth_cooldown_until: null }
      ]);
      const authState = { consecutive412Count: 2, consecutive429Count: 1 };
      const singleHooks = createWorkspacePinterestAuthHooks({
        sql: db.sql, workspaceId: 2, cookieId: 10, cookieSource: 'workspace:2:pool:10', cookieHealth: 'untested', authState
      });
      const seenInitKeys = [];
      await pinterestFetch(AUTH_URL, {
        zone: 'AUTH_COOKIE', cookie: makeCookie(10, 'def').rawCookie,
        authHooks: singleHooks, authState, deferAuthSuccess: true,
        aimdController: null,
        fetchImpl: async (_u, init) => { seenInitKeys.push(Object.keys(init || {})); return okJson(); }
      });
      assert.equal(seenInitKeys[0].includes('deferAuthSuccess'), false, 'deferAuthSuccess must NEVER leak into fetchOpts');
      assert.deepEqual(
        [authState.consecutive412Count, singleHooks.getState().consecutive412Count, singleHooks.getState().consecutive429Count, singleHooks.getState().validatedPersisted, singleHooks.getState().pendingRequests, db.validWrites.length],
        [2, 2, 1, false, 1, 0]
      );
      await singleHooks.flushTelemetry();
      assert.deepEqual(db.flushWrites, [{ count: 1, cookieId: 10, workspaceId: 2 }]);

      // Same invariant on poolSession slot hooks
      const poolDb = createPoolSqlHarness([
        { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'untested', auth_cooldown_until: null }
      ]);
      const poolSess = createShardCookiePoolSession({
        sql: poolDb.sql, workspaceId: 2, shardIndex: 0,
        cookies: [makeCookie(10, 'pdef', { cookieHealth: 'untested' })]
      });
      const slot10 = poolSess.getSlotById(10);
      slot10.consecutive412Count = 2;
      slot10.consecutive429Count = 1;
      await pinterestFetch(AUTH_URL, {
        zone: 'AUTH_COOKIE', cookie: slot10.rawCookie,
        authHooks: poolSess.getPrimaryAuthHooks(), deferAuthSuccess: true,
        aimdController: null, fetchImpl: async () => okJson()
      });
      assert.deepEqual([slot10.consecutive412Count, slot10.consecutive429Count, slot10.validatedPersisted, slot10.pendingRequests, poolDb.validWrites.length], [2, 1, false, 1, 0]);
      await poolSess.flushTelemetry();
      assert.deepEqual(poolDb.flushWrites, [{ count: 1, cookieId: 10, workspaceId: 2 }]);

      // Normal 200 without deferAuthSuccess resets 412/429 & persists valid
      await pinterestFetch(AUTH_URL, {
        zone: 'AUTH_COOKIE', cookie: slot10.rawCookie,
        authHooks: poolSess.getPrimaryAuthHooks(),
        aimdController: null, fetchImpl: async () => okJson()
      });
      assert.deepEqual([slot10.consecutive412Count, slot10.consecutive429Count, slot10.validatedPersisted, poolDb.validWrites.length], [0, 0, true, 1]);
    } finally {
      resetAllPinterestCircuitBreakers();
      globalPinterestAimdController.reset();
    }
  });

  it('isolates sibling cookies from local auth circuit-breaker trips via notifyCookieSwitch and runWithCookieFailover', async () => {
    resetAllPinterestCircuitBreakers();
    try {
      const cookies = [makeCookie(10, 'cbA'), makeCookie(20, 'cbB')];
      const sess = createShardCookiePoolSession({ sql: null, workspaceId: 2, shardIndex: 0, cookies });
      const tried = [];

      const out = await sess.runWithCookieFailover(async (sel) => {
        tried.push(sel.cookieId);
        if (sel.cookieId === 10) {
          globalPinterestAuthCircuitBreaker.trip('HTTP 429', Date.now(), '90');
          assert.equal(globalPinterestAuthCircuitBreaker.isOpen(), true);
          await sel.authHooks.onAuthCooldown({ status: 429, retryAfterSec: 90 });
          // Refusing to reset breaker for a cooling cookie
          assert.deepEqual(sess.notifyCookieSwitch(10), { switched: false, resetBreaker: false, cookieId: 10 });
          assert.equal(globalPinterestAuthCircuitBreaker.isOpen(), true);
          return { failover: true, status: 429 };
        }
        // Switching to healthy sibling #20 must have reset the global auth circuit breaker automatically!
        assert.equal(globalPinterestAuthCircuitBreaker.isOpen(), false);
        const res = await pinterestFetch(AUTH_URL, {
          zone: 'AUTH_COOKIE', cookie: sel.cookie, authHooks: sel.authHooks,
          aimdController: null, fetchImpl: async () => okJson({ rescuedBy: 20 })
        });
        assert.equal(res.status, 200);
        return { failover: false, rescuedBy: 20 };
      });
      assert.deepEqual([out.ok, out.cookieId, tried], [true, 20, [10, 20]]);

      // Same-cookie notifyCookieSwitch(20) MUST NOT reset an OPEN breaker ([P2-1])
      globalPinterestAuthCircuitBreaker.trip('HTTP 429', Date.now(), '90');
      const sameSw = sess.notifyCookieSwitch(20);
      assert.deepEqual([sameSw.switched, sameSw.resetBreaker, globalPinterestAuthCircuitBreaker.isOpen()], [false, false, true]);

      // Direct notifyCookieSwitch onto a different healthy sibling resets OPEN breaker
      const freshSess = createShardCookiePoolSession({ sql: null, workspaceId: 2, shardIndex: 0, cookies });
      const sw = freshSess.notifyCookieSwitch(20);
      assert.deepEqual([sw.switched, sw.resetBreaker, globalPinterestAuthCircuitBreaker.isOpen()], [true, true, false]);
    } finally {
      resetAllPinterestCircuitBreakers();
    }
  });

  it('skips expired cookies in 0ms, honors AbortSignal, and enforces <= 600_000ms cumulative cooldown budget per shard', async () => {
    // 1. Confirmed expired/401 cookies skip in 0ms with 0 sleeps
    const expSleeps = [];
    const expSess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, shardIndex: 0,
      cookies: [makeCookie(10, 'exA', { cookieHealth: 'expired' }), makeCookie(20, 'exB', { cookieHealth: 'expired' })],
      fleetPacing: { enabled: true, activeShards: 4 },
      sleepImpl: async (ms) => { expSleeps.push(ms); }
    });
    const expOut = await expSess.runWithCookieFailover(async () => ({ failover: false }));
    assert.deepEqual([expOut.ok, expOut.degradedToGuest, expOut.reason, expOut.status, expSleeps.length], [false, true, 'cookie_unhealthy', 412, 0]);

    // 2. AbortSignal pre-aborted & mid-sleep abort
    const ac = new AbortController();
    ac.abort(new DOMException('cancel', 'AbortError'));
    const sigSess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, shardIndex: 0,
      cookies: [makeCookie(10, 'sigA')],
      fleetPacing: { enabled: true, activeShards: 1 }
    });
    const preAborted = await sigSess.runWithCookieFailover(async () => ({ failover: false }), { signal: ac.signal });
    assert.deepEqual([preAborted.ok, preAborted.aborted, preAborted.reason, preAborted.status], [false, true, 'aborted', 499]);

    const midAc = new AbortController();
    const midSess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, shardIndex: 0,
      cookies: [makeCookie(10, 'midA', { authCooldownUntilMs: Date.now() + 60_000 })],
      fleetPacing: { enabled: true, activeShards: 1 }
    });
    const midPromise = midSess.runWithCookieFailover(async () => ({ failover: false }), { signal: midAc.signal });
    setTimeout(() => midAc.abort(new DOMException('cancel mid-sleep', 'AbortError')), 15);
    const midAborted = await midPromise;
    assert.deepEqual([midAborted.ok, midAborted.aborted, midAborted.reason, midAborted.status, midSess.cumulativeCooldownWaitMs], [false, true, 'aborted', 499, 0]);

    // 3. Cumulative <= 600_000ms cap: allows 180s + 360s (>125s each!) = 540s, then rejects next 180s (>600s budget) with 0 sleep
    let fakeNow = 6_000_000;
    const budgetSleeps = [];
    const budgetSess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, shardIndex: 0,
      cookies: [makeCookie(10, 'budA', { authCooldownUntilMs: fakeNow + 180_000 })],
      fleetPacing: { enabled: true, activeShards: 1, maxCumulativeCooldownWaitMs: 600_000 },
      nowFn: () => fakeNow,
      sleepImpl: async (ms) => { budgetSleeps.push(ms); fakeNow += ms; }
    });
    const r1 = await budgetSess.runWithCookieFailover(async () => ({ failover: false }));
    assert.deepEqual([r1.ok, budgetSleeps, budgetSess.cumulativeCooldownWaitMs], [true, [180_000], 180_000]);

    budgetSess.getSlotById(10).cooldownUntilMs = fakeNow + 360_000;
    const r2 = await budgetSess.runWithCookieFailover(async () => ({ failover: false }));
    assert.deepEqual([r2.ok, budgetSleeps, budgetSess.cumulativeCooldownWaitMs], [true, [180_000, 360_000], 540_000]);

    budgetSess.getSlotById(10).cooldownUntilMs = fakeNow + 180_000;
    const r3 = await budgetSess.runWithCookieFailover(async () => ({ failover: false }));
    assert.deepEqual([r3.ok, r3.allCooling, r3.cooldownBudgetExhausted, r3.status, budgetSleeps.length, budgetSess.cumulativeCooldownWaitMs], [false, true, true, 429, 2, 540_000]);

    // 4. Legacy non-fleet mode keeps 125s single-wait cap (rejects 180s wait)
    const legacySleeps = [];
    const legacySess = createShardCookiePoolSession({
      sql: null, workspaceId: 2, shardIndex: 0,
      cookies: [makeCookie(10, 'legA', { authCooldownUntilMs: fakeNow + 180_000 })],
      nowFn: () => fakeNow,
      sleepImpl: async (ms) => { legacySleeps.push(ms); }
    });
    const legOut = await legacySess.runWithCookieFailover(async () => ({ failover: false }));
    assert.deepEqual([legOut.ok, legOut.allCooling, legOut.status, legacySleeps.length], [false, true, 429, 0]);
  });
});
