/**
 * tests/251-pr09a-adaptive-cookie-pool-and-aimd.test.mjs
 *
 * PR-09A Behavioral Verification Suite 1 (<= 490 NL, LF-only, 0 node:fs):
 * - 251.1: cookie-runtime-policy.mjs physics (2_500ms TTL, WWW_AUTH {1,1,2}, Auto Adaptive, caps, anti-ban)
 * - 251.2: Transport offload (best_pins_ideas & related_modules -> ZERO_COOKIE; search_tab_ideas -> AUTH_SESSION)
 * - 251.3: client.mjs & aimd-controller.mjs (pre-acquire pacing, HALF_OPEN busy, plain 403 vs rate-limited 429/403, graduated ladder)
 * - 251.4: Unified CookieSessionRuntime & Generation-CAS bidirectional AIMD (4-runner 429 race, +0.15/20 OK, 60-OK decay, x0.75 p95/Guest-Oracle, workerRps)
 * - 251.5: Probe Semaphore(4) + 8s abortable timeout + cookie_id ASC + 500ms single-412 retry & Settings UI Auto Adaptive / anti-ban / worker display
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GUARD_TTL_MS,
  AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  MANUAL_SHARDS_PER_COOKIE_BOUNDS,
  ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE,
  WWW_AUTH_AIMD_PROFILE,
  AIMD_RPS_POLICY,
  GRADUATED_429_COOLDOWN_LADDER_SEC,
  normalizeManualShardsPerCookie,
  computeAutoAdaptiveShardsPerCookie,
  resolveEffectiveZoneAShardCap,
  shouldWarnManualShardCapAntiBan
} from '../src/lib/cookie-runtime-policy.mjs';
import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone,
  resolveEffectiveZoneForUrl
} from '../src/core/pinterest/client-transport.mjs';
import {
  pinterestFetch,
  CircuitBreakerOpenError
} from '../src/core/pinterest/client.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { createPinterestAuthCircuitBreaker } from '../src/core/pinterest/circuit-breaker-hosts.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { resolveGraduated429CooldownSec } from '../src/modules/workspaces/auth-session-sql.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { computePerWorkerPacingRps } from '../src/modules/workspaces/cookie-fleet-pacer.mjs';
import {
  COOKIE_PROBE_TIMEOUT_MS,
  defaultLivePinterestCookieProbe
} from '../src/modules/workspaces/cookie-probe.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { sleepAbortable } from '../src/utils.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { formatCookieAimdRps } from '../src/ui/settings/settings-cookie-pool-helpers.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import { TEST_API_KEY, createMockSql } from './helpers/mock-harness.mjs';
import { withTestApp } from './helpers/test-app-lifecycle.mjs';

const TEST_ENC_KEY = '33'.repeat(32);
const RAW_COOKIE_BASE = '_pinterest_sess=pr09aAimdSessToken_9876543210; _auth=1';
const okJson = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function createCasPoolSql(initialRow) {
  const row = {
    id: 1,
    workspace_id: 7,
    is_enabled: true,
    cookie_health: 'valid',
    cookie_checked_at: null,
    auth_cooldown_until: null,
    aimd_target_rps: 2.0,
    aimd_generation: 7,
    backoff_strike_count: 0,
    ...initialRow
  };
  let casAttemptCount = 0;
  let casWinCount = 0;
  const sql = createMockSql((q, vals) => {
    if (/UPDATE\s+workspace_cookie_pool[\s\S]*aimd_generation\s*=\s*aimd_generation\s*\+\s*1/i.test(q)) {
      casAttemptCount += 1;
      const expectedGen = Number(vals[vals.length - 1]);
      if (row.aimd_generation === expectedGen) {
        casWinCount += 1;
        row.aimd_target_rps = Number(vals[0]);
        row.aimd_generation = expectedGen + 1;
        row.backoff_strike_count = Number(vals[1]);
        const cdSec = Number(vals[2] || 0);
        if (cdSec > 0) {
          const baseMs = Number(vals[3]) > 0 ? Math.round(Number(vals[3]) * 1000) : Date.now();
          row.auth_cooldown_until = new Date(baseMs + cdSec * 1000).toISOString();
        }
        return [{ ...row }];
      }
      return [];
    }
    if (/SELECT[\s\S]*aimd_generation[\s\S]*FROM\s+workspace_cookie_pool/i.test(q)) {
      return [{ ...row }];
    }
    return [];
  });
  return { sql, row, getCasStats: () => ({ casAttemptCount, casWinCount }) };
}

describe('251.1 cookie-runtime-policy.mjs SSOT Physics', () => {
  it('locks 2_500ms guard TTL, WWW_AUTH {1,1,2} profile, Auto Adaptive ramp, Zone-A cap, and >4 anti-ban warning', () => {
    assert.equal(DEFAULT_GUARD_TTL_MS, 2_500);
    assert.equal(AUTO_ADAPTIVE_SHARDS_PER_COOKIE, null);
    assert.deepEqual(MANUAL_SHARDS_PER_COOKIE_BOUNDS, [1, 20]);
    assert.equal(ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE, 4);
    assert.deepEqual(WWW_AUTH_AIMD_PROFILE, { start: 1, min: 1, max: 2 });
    assert.notEqual(WWW_AUTH_AIMD_PROFILE.max, 4);
    assert.equal(globalPinterestAimdController.getSnapshot().www_auth.max, 2);
    assert.deepEqual(GRADUATED_429_COOLDOWN_LADDER_SEC, [15, 45, 120, 300]);

    assert.equal(normalizeManualShardsPerCookie(null), null);
    assert.equal(normalizeManualShardsPerCookie(1), 1);
    assert.equal(normalizeManualShardsPerCookie(20), 20);
    assert.equal(normalizeManualShardsPerCookie('12'), 12);
    for (const bad of [0, -1, 21, 2.5, '', '   ', true, false, 'abc', NaN, undefined]) {
      assert.equal(normalizeManualShardsPerCookie(bad), null, `invalid ${String(bad)} -> null`);
      assert.equal(normalizeManualShardsPerCookie(bad, 4), 4, `invalid ${String(bad)} -> fallback 4`);
    }

    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 0 }), 20);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 1, queueDepth: 50, minTargetRps: 2.0 }), 2);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 1, queueDepth: 200, minTargetRps: 3.5 }), 2);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 1, queueDepth: 201, minTargetRps: 1.99 }), 2);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 1, queueDepth: 201, minTargetRps: 2.0 }), 4);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 2, minTargetRps: 2.0 }), 4);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 3, minTargetRps: 1.25 }), 4);
    assert.equal(computeAutoAdaptiveShardsPerCookie({ healthyCookieCount: 2, minTargetRps: 1.24 }), 3);

    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 20, guestOnly: true, healthyCookieCount: 1, manualShardsPerCookie: 2 }), 20);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 30, guestOnly: false, healthyCookieCount: 0 }), 20);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 20, healthyCookieCount: 1, manualShardsPerCookie: null, queueDepth: 50, minTargetRps: 2.0 }), 2);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 20, healthyCookieCount: 1, manualShardsPerCookie: null, queueDepth: 250, minTargetRps: 2.0 }), 4);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 20, healthyCookieCount: 3, manualShardsPerCookie: 6 }), 18);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 20, healthyCookieCount: 4, manualShardsPerCookie: 8 }), 20);
    assert.equal(resolveEffectiveZoneAShardCap({ plannedShards: 7, healthyCookieCount: 4, manualShardsPerCookie: 8 }), 7);

    assert.equal(shouldWarnManualShardCapAntiBan({ manualShardsPerCookie: null }), false);
    assert.equal(shouldWarnManualShardCapAntiBan({ manualShardsPerCookie: 4 }), false);
    assert.equal(shouldWarnManualShardCapAntiBan({ manualShardsPerCookie: 5 }), true);
    assert.equal(shouldWarnManualShardCapAntiBan({ manualShardsPerCookie: 20 }), true);
    assert.equal(shouldWarnManualShardCapAntiBan({ manualShardsPerCookie: 25 }), false);
  });
});

describe('251.2 Transport Offload Rules (client-transport.mjs)', () => {
  it('routes best_pins_ideas & related_pin_feed strictly to ZERO_COOKIE while keeping related_modules & search_tab_ideas AUTH_SESSION', () => {
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.best_pins_ideas, { zone: COOKIE_ZONES.ZERO_COOKIE, strictZeroCookie: true });
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.related_pin_feed, { zone: COOKIE_ZONES.ZERO_COOKIE, strictZeroCookie: true });
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.related_modules, {
      zone: COOKIE_ZONES.AUTH_SESSION,
      allowGuestRetry: false,
      requiresAuthCookie: true
    });
    assert.deepEqual(ENDPOINT_BOUNDARY_RULES.search_tab_ideas, {
      zone: COOKIE_ZONES.AUTH_SESSION,
      allowGuestRetry: false,
      requiresAuthCookie: true
    });

    const bestUrl = 'https://www.pinterest.com/resource/BestPinsFeedAltResource/get/?data=%7B%7D';
    const relFeedUrl = 'https://www.pinterest.com/resource/RelatedPinFeedResource/get/?data=%7B%7D';
    const relModUrl = 'https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D';
    const searchTabUrl = 'https://www.pinterest.com/resource/SearchTabResource/get/?data=%7B%7D';
    assert.deepEqual(resolveUrlCookieZone(bestUrl), ENDPOINT_BOUNDARY_RULES.best_pins_ideas);
    assert.deepEqual(resolveUrlCookieZone(relFeedUrl), ENDPOINT_BOUNDARY_RULES.related_pin_feed);
    assert.deepEqual(resolveUrlCookieZone(relModUrl), ENDPOINT_BOUNDARY_RULES.related_modules);
    assert.deepEqual(resolveUrlCookieZone(searchTabUrl), ENDPOINT_BOUNDARY_RULES.search_tab_ideas);
    assert.equal(resolveEffectiveZoneForUrl(bestUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
    assert.equal(resolveEffectiveZoneForUrl(relFeedUrl, 'AUTH_COOKIE'), 'ZERO_COOKIE');
    assert.equal(resolveEffectiveZoneForUrl(relModUrl, 'AUTH_COOKIE'), 'AUTH_COOKIE');
    assert.equal(resolveEffectiveZoneForUrl(searchTabUrl, 'AUTH_COOKIE'), 'AUTH_COOKIE');
  });
});

describe('251.3 client.mjs & aimd-controller.mjs Pre-Acquire Pacing, HALF_OPEN Busy & 403/429 Classification', () => {
  it('holds 0 AIMD slots while pacing, rejects HALF_OPEN busy pre-pacing with 0 burn, and separates plain 403 from rate-limited 429/403', async () => {
    resetAllPinterestCircuitBreakers();
    globalPinterestAimdController.reset();
    try {
      const authUrl = 'https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D';
      const inFlightDuringPace = [];
      const inFlightDuringFetch = [];
      let paceCalls = 0;

      const spyAimd = {
        resolveAimdLane: (u, isAuth) => globalPinterestAimdController.resolveAimdLane(u, isAuth),
        paceHostRequest: async (lane) => {
          paceCalls += 1;
          inFlightDuringPace.push(globalPinterestAimdController.getSnapshot()[lane].inFlight);
          await Promise.resolve();
          return 25;
        },
        run: (lane, fn, sig) => globalPinterestAimdController.run(lane, fn, sig),
        recordSuccess: (lane, ms, st) => globalPinterestAimdController.recordSuccess(lane, ms, st),
        recordFailure: (lane, st) => globalPinterestAimdController.recordFailure(lane, st)
      };

      const resOk = await pinterestFetch(authUrl, {
        zone: 'AUTH_COOKIE',
        cookie: RAW_COOKIE_BASE,
        aimdController: spyAimd,
        fetchImpl: async () => {
          inFlightDuringFetch.push(globalPinterestAimdController.getSnapshot().www_auth.inFlight);
          return okJson({ ok: true });
        }
      });
      assert.equal(resOk.status, 200);
      assert.deepEqual([paceCalls, inFlightDuringPace, inFlightDuringFetch], [1, [0], [1]]);

      // WWW_AUTH_HOST is exempt from P95_LATENCY_CEILING_MS=1500 so 20 healthy 200 OKs at 2200ms scale 1 -> 2
      globalPinterestAimdController.reset('www_auth');
      for (let i = 0; i < 20; i++) globalPinterestAimdController.recordSuccess('www_auth', 2200, 200);
      assert.equal(globalPinterestAimdController.getLimit('www_auth'), 2);

      // HALF_OPEN busy rejects BEFORE pacing with 0 AIMD burn and 0 wire fetches
      let clockMs = 1_750_000_000_000;
      const halfOpenBreaker = createPinterestAuthCircuitBreaker({
        name: 'test-halfopen-busy',
        baseCooldownMs: 5_000,
        nowFn: () => clockMs,
        jitterRatio: 0
      });
      halfOpenBreaker.trip('HTTP 429', clockMs);
      clockMs += 6_000;
      const probe1 = halfOpenBreaker.tryAcquireExecution(clockMs);
      assert.equal(probe1.allowed, true);
      assert.equal(halfOpenBreaker.isHalfOpenProbeInFlight(clockMs), true);

      let busyPaceCalls = 0;
      let busyFetchCalls = 0;
      const throttlesBefore = globalPinterestAimdController.getSnapshot().www_auth.totalThrottles;
      await assert.rejects(
        () => pinterestFetch(authUrl, {
          zone: 'AUTH_COOKIE',
          cookie: RAW_COOKIE_BASE,
          circuitBreaker: halfOpenBreaker,
          aimdController: { ...spyAimd, paceHostRequest: async () => { busyPaceCalls += 1; return 0; } },
          fetchImpl: async () => { busyFetchCalls += 1; return okJson({}); }
        }),
        (err) => err instanceof CircuitBreakerOpenError
      );
      assert.deepEqual(
        [busyPaceCalls, busyFetchCalls, globalPinterestAimdController.getSnapshot().www_auth.totalThrottles],
        [0, 0, throttlesBefore]
      );

      // Plain non-rate-limit 403 does NOT trigger onAuthCooldown; 429, rate-limited header & 403+Retry-After DO
      const cooldownEvents = [];
      const recHooks = { onAuthCooldown: async (info) => { cooldownEvents.push(info); } };
      const scenarios = [
        { label: 'plain-403', status: 403, headers: {}, expectCd: false },
        { label: 'bare-429', status: 429, headers: {}, expectCd: true },
        { label: 'hdr-rate-limited', status: 200, headers: { 'x-pinterest-rate-limited': 'true' }, expectCd: true },
        { label: '403-retry-after', status: 403, headers: { 'retry-after': '35' }, expectCd: true },
        { label: '403-x-retry-after', status: 403, headers: { 'x-retry-after': '40' }, expectCd: true }
      ];
      for (const sc of scenarios) {
        const beforeLen = cooldownEvents.length;
        await pinterestFetch(authUrl, {
          zone: 'AUTH_COOKIE',
          cookie: RAW_COOKIE_BASE,
          skipCircuitBreaker: true,
          aimdController: null,
          authHooks: recHooks,
          fetchImpl: async () => new Response('resp', { status: sc.status, headers: sc.headers })
        });
        assert.equal(cooldownEvents.length - beforeLen, sc.expectCd ? 1 : 0, `scenario ${sc.label}`);
      }

      // Bare 429 graduated cooldown ladder [15, 45, 120, 300]s (never hardcoded 90s)
      assert.deepEqual(
        [0, 1, 2, 3, 4].map((strikeCount) => resolveGraduated429CooldownSec({ strikeCount, retryAfterSec: null })),
        [15, 45, 120, 300, 300]
      );
    } finally {
      resetAllPinterestCircuitBreakers();
      globalPinterestAimdController.reset();
    }
  });
});

describe('251.4 Unified CookieSessionRuntime & Generation-CAS Bidirectional AIMD', () => {
  it('elects 1 CAS winner across 4 concurrent 429 runners, steps +0.15/20 OK, decays strikes at 60 OK, steps x0.75 on p95/Guest-Oracle, and divides workerRps', async () => {
    const t0 = 1_760_000_000_000;
    const casDb = createCasPoolSql({ id: 1, aimd_target_rps: 2.0, aimd_generation: 7, backoff_strike_count: 0 });
    const runners = Array.from({ length: 4 }, (_, idx) => createCookiePoolSession(casDb.sql, 7, {
      cookies: [{ id: 1, label: 'C1', rawCookie: RAW_COOKIE_BASE, isEnabled: true, cookieHealth: 'valid', aimdTargetRps: 2.0, aimdGeneration: 7, backoffStrikeCount: 0 }],
      shardIndex: idx,
      fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
      nowFn: () => t0,
      randomFn: () => 0
    }));

    const outcomes = await Promise.all(
      runners.map((r) => r.getPrimaryAuthHooks().onAuthCooldown({ status: 429, retryAfter: null, nowMs: t0 }))
    );
    const winners = outcomes.filter((o) => o.won === true);
    const losers = outcomes.filter((o) => o.won === false);
    assert.deepEqual([winners.length, losers.length, casDb.getCasStats().casWinCount], [1, 3, 1]);
    assert.deepEqual(
      [casDb.row.aimd_generation, casDb.row.aimd_target_rps, casDb.row.backoff_strike_count],
      [8, 1.0, 1]
    );
    assert.equal(winners[0].retryAfterSec, 15);
    for (const r of runners) {
      const st = r.getPrimaryAuthHooks().getState();
      assert.deepEqual([st.aimdGeneration, st.aimdTargetRps, st.backoffStrikeCount], [8, 1.0, 1]);
    }

    // Worker RPS division: workerRps = aimd_target_rps / activeWorkersOnCookie (floor 0.05)
    assert.equal(computePerWorkerPacingRps(2.0, 4), 0.5);
    assert.equal(computePerWorkerPacingRps(0.25, 20), 0.05);
    const pacing = runners[0].getPrimaryAuthHooks().getPacingConfig({ nowMs: t0 + 20_000, activeWorkersOnCookie: 4 });
    assert.deepEqual([pacing.aimdTargetRps, pacing.shardsPerCookie, pacing.workerRps], [1.0, 4, 0.25]);

    // +0.15 step-up every 20 consecutive 200 OK with p95 < 900ms, and 60-OK strike decay -> 0
    let now = t0 + 20_000;
    const h0 = runners[0].getPrimaryAuthHooks();
    for (let i = 1; i <= 20; i++) await h0.onAuthSuccess({ latencyMs: 320, nowMs: now + i * 10 });
    assert.deepEqual([h0.getState().aimdTargetRps, h0.getState().aimdGeneration, h0.getState().backoffStrikeCount], [1.15, 9, 1]);
    for (let i = 21; i <= 60; i++) await h0.onAuthSuccess({ latencyMs: 350, nowMs: now + i * 10 });
    assert.deepEqual([h0.getState().aimdTargetRps, h0.getState().backoffStrikeCount], [1.45, 0]);

    // Signal-primary AIMD (latencyWindow=20, healthy<3500ms, recovery<4500ms, brownout>=5000ms, latencyFloorRps=1.0):
    // 1 spike (5200ms) keeps p95=2200ms -> steps up 1.45 -> 1.6; 2 spikes -> x0.75 step-down (1.6 -> 1.2 -> 1.0 floor)
    assert.deepEqual(
      [AIMD_RPS_POLICY.latencyWindow, AIMD_RPS_POLICY.p95HealthyCeilingMs, AIMD_RPS_POLICY.p95RecoveryMaxMs, AIMD_RPS_POLICY.p95StepDownMs, AIMD_RPS_POLICY.latencyFloorRps],
      [20, 3500, 4500, 5000, 1.0]
    );
    for (let i = 0; i < AIMD_RPS_POLICY.latencyWindow; i++) await h0.onAuthSuccess({ latencyMs: i === 19 ? 5200 : 2200, nowMs: now + 1000 + i * 10 });
    assert.equal(h0.getState().aimdTargetRps, 1.6);
    for (let i = 0; i < AIMD_RPS_POLICY.latencyWindow; i++) await h0.onAuthSuccess({ latencyMs: i >= 18 ? 5200 : 2200, nowMs: now + 2000 + i * 10 });
    assert.equal(h0.getState().aimdTargetRps, 1.2);
    for (let i = 0; i < AIMD_RPS_POLICY.latencyWindow; i++) await h0.onAuthSuccess({ latencyMs: i >= 18 ? 5200 : 2200, nowMs: now + 3000 + i * 10 });
    assert.equal(h0.getState().aimdTargetRps, 1.0, 'Wire RTT step-down must clamp at latencyFloorRps=1.0');

    // Proactive x0.75 step-down on 1st Guest-Oracle soft-block strike (no cooldown yet)
    const oracleDb = createCasPoolSql({ id: 1, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 });
    const oracleSession = createCookiePoolSession(oracleDb.sql, 7, {
      cookies: [{ id: 1, label: 'C1', rawCookie: RAW_COOKIE_BASE, isEnabled: true, cookieHealth: 'valid', aimdTargetRps: 2.0, aimdGeneration: 1 }],
      fleetPacing: { enabled: true, activeShards: 2, safeRpsPerCookie: 2.0 },
      nowFn: () => t0
    });
    const strike1 = await oracleSession.recordSoftBlockStrike({ cookieId: 1, authOrganic: 0, guestOrganic: 15, nowMs: t0 });
    assert.deepEqual([strike1.triggered, strike1.proactiveStepDown, strike1.aimdTargetRps, strike1.aimdGeneration], [false, true, 1.5, 2]);
  });
});

describe('251.5 Probe Semaphore(4), 8s Timeout, 500ms 412 Retry & Settings UI Auto Adaptive / Anti-Ban', () => {
  it('bounds bulk /test concurrency to Semaphore(4) in cookie_id ASC order, enforces abortable timeout & 412 retry, and locks Settings UI controls', async () => {
    assert.equal(COOKIE_PROBE_TIMEOUT_MS, 8_000);
    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENC_KEY;
    try {
      const enc = encryptSecret(RAW_COOKIE_BASE, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY } });
      const rows = Array.from({ length: 8 }, (_, idx) => ({
        id: idx + 1, workspace_id: 1, label: `Pool #${idx + 1}`, cookie_enc: enc, is_enabled: true,
        cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null,
        auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0, aimd_target_rps: 2.0
      }));
      const routeSql = createMockSql((q, vals) => {
        if (/FROM\s+workspace_cookie_pool/i.test(q) && /SELECT/i.test(q)) return rows.map((r) => ({ ...r }));
        if (/UPDATE\s+workspace_cookie_pool/i.test(q)) {
          const cid = Number(vals[vals.length - 2]);
          const target = rows.find((r) => r.id === cid) || rows[0];
          if (/COALESCE/i.test(q)) {
            target.cookie_last_error = vals[0];
          } else {
            target.cookie_health = vals[0];
            target.cookie_last_error = vals[1];
            target.cookie_checked_at = '2026-12-28T00:00:00.000Z';
          }
          return [{ ...target }];
        }
        if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null }];
        return [];
      });

      let inFlight = 0;
      let peakInFlight = 0;
      await withTestApp({
        sql: routeSql,
        env: {
          COOKIE_ENCRYPTION_KEY: TEST_ENC_KEY,
          PINTEREST_COOKIE_PROBE_TIMEOUT_MS: '60',
          PINTEREST_COOKIE_PROBE_FN: async (_raw, opts) => {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            try {
              if (opts.cookieId === 3) {
                await sleepAbortable(5_000, opts.signal);
                return { valid: true, inconclusive: false, status: 200 };
              }
              await new Promise((r) => setTimeout(r, (9 - opts.cookieId) * 4));
              return { valid: true, inconclusive: false, status: 200 };
            } finally {
              inFlight -= 1;
            }
          }
        }
      }, async (app) => {
        const res = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { execution_mode: 'direct' } });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.ok(peakInFlight >= 2 && peakInFlight <= 4, `Semaphore(4) peak must be in [2..4], got ${peakInFlight}`);
        assert.deepEqual(body.results.map((r) => r.cookie_id), [1, 2, 3, 4, 5, 6, 7, 8]);
        const timedOut = body.results.find((r) => r.cookie_id === 3);
        assert.deepEqual([timedOut.is_valid, timedOut.inconclusive, timedOut.cookie_last_error], [false, true, 'PROBE_TIMEOUT']);
        assert.equal(body.results.filter((r) => r.cookie_id !== 3).every((r) => r.is_valid === true), true);
      });

      // Single-412 abortable retry: recovers on 2nd attempt 200, marks expired on 2nd 412, and aborts cleanly mid-sleep
      let nRec = 0;
      const recRes = await defaultLivePinterestCookieProbe(RAW_COOKIE_BASE, {
        retry412DelayMs: 5,
        fetchImpl: async () => (++nRec === 1 ? new Response('412', { status: 412 }) : okJson({ resource_response: { data: [] } }))
      });
      assert.deepEqual([nRec, recRes.valid, recRes.inconclusive], [2, true, false]);

      let nExp = 0;
      const expRes = await defaultLivePinterestCookieProbe(RAW_COOKIE_BASE, {
        retry412DelayMs: 5,
        fetchImpl: async () => { nExp += 1; return new Response('412', { status: 412 }); }
      });
      assert.deepEqual([nExp, expRes.valid, expRes.inconclusive, expRes.status], [2, false, false, 412]);

      const ac = new AbortController();
      const abortRes = await defaultLivePinterestCookieProbe(RAW_COOKIE_BASE, {
        retry412DelayMs: 500,
        signal: ac.signal,
        fetchImpl: async () => { setTimeout(() => ac.abort(new DOMException('cancel', 'AbortError')), 10); return new Response('412', { status: 412 }); }
      });
      assert.deepEqual([abortRes.aborted, abortRes.inconclusive, abortRes.valid], [true, true, false]);

      // Settings UI: Auto Adaptive chip, >4 Calm-Slate anti-ban warning, formatCookieAimdRps, truthful active Zone-A workers
      const html = getSettingsPageHtml();
      assert.ok(html.includes('applyShardCap(null)') && html.includes('data-cookie-antiban-warning="true"'));
      assert.equal(html.includes('primary shards'), false);
      assert.equal(formatCookieAimdRps(1.5), '1.50 rps');
      assert.equal(formatCookieAimdRps(null), '2.00 rps');

      const patchBodies = [];
      const rig = instantiateStudioWithShell({
        shellCode: PAE_SHELL_TEXT,
        cmdCode: getClientJsAsset('command-palette').code,
        studioCode: getClientJsAsset('settings').code,
        factoryExpr: 'window.settingsApp()',
        pathname: '/settings',
        fetchImpl: async (u, init = {}) => {
          if (String(u) === '/api/workspaces/settings' && String(init.method || 'GET').toUpperCase() === 'PATCH') {
            const parsed = JSON.parse(init.body);
            patchBodies.push(parsed);
            return okJson({ success: true, workspace_id: 1, settings: parsed });
          }
          return okJson({ success: true, workspace_id: 1, settings: { auth_max_concurrent_shards_per_cookie: null }, cookies: [] });
        }
      });
      const vm = rig.appInstance;
      vm.savedShardCap = 6;
      vm.shardCapInput = 6;
      assert.equal(vm.isShardCapAntiBanWarning, true);
      await vm.applyShardCap(null);
      assert.deepEqual([vm.savedShardCap, vm.shardCapInput, vm.isShardCapAutoAdaptive, vm.isShardCapAntiBanWarning], [null, null, true, false]);
      assert.deepEqual(patchBodies, [{ auth_max_concurrent_shards_per_cookie: null }]);
      // P2-2: clearing <input placeholder="Auto"> to "" restores Auto Adaptive (null) without validation error
      vm.savedShardCap = 8;
      vm.shardCapInput = '';
      assert.deepEqual([vm.isShardCapDirty, vm.isShardCapAutoAdaptive, vm.isShardCapAntiBanWarning], [true, true, false]);
      await vm.saveShardCap();
      assert.deepEqual([vm.savedShardCap, vm.shardCapInput, vm.shardCapError], [null, null, '']);
      assert.deepEqual(patchBodies[1], { auth_max_concurrent_shards_per_cookie: null });
      vm.cookiePool = [
        { id: 1, label: 'Alpha', is_enabled: true, cookie_health: 'valid', is_cooling_down: false, aimd_target_rps: 2.0 },
        { id: 2, label: 'Beta', is_enabled: true, cookie_health: 'valid', is_cooling_down: true, aimd_target_rps: 1.0 }
      ];
      assert.equal(vm.formatCookieAssignedShards(vm.cookiePool[0]), '2 active workers');
      assert.equal(vm.formatCookieAssignedShards(vm.cookiePool[1]), 'Cooling down (0 active workers)');
      assert.equal(vm.formatCookieAimdRps(1.25), '1.25 rps');
    } finally {
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }
  });
});
