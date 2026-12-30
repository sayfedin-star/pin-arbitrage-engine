/**
 * tests/273-pr16a-single-cookie-pareto-and-pool-separation.test.mjs
 *
 * PR-16A Offline Behavioral Suite 1 (`<= 480 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  (1) `PHASE1A_PARETO_POLICY`, `PHASE1B_ENVOY_MAX_SHARDS = 12`, AIMD `maxRps` ceiling (`1.5`/`2.0`)
 *      with 60-OK `strike_decay` preserved, shard context Pareto defaults & `20_000ms` fleet cooldown cap.
 *  (2) Pool separation across `resolvePhase1AZoneAShardCap`, `resolvePhase1ACookieAwareCap` (single/multi-WS),
 *      `loadPhase1AWorkStealingWorkspaces`, and `computeEligiblePhase1AWorkspacesForWorker`:
 *      `K_enabled = 1 -> K_healthy = 0` stays strictly at `2` shards (never `18`/`20`), Pure Guest (`0/0`) gets `20`.
 *  (3) `client.mjs` pre-wire `assertPreWireReady()`: rejects already-cooling/disabled auth slots BEFORE
 *      `paceHostRequest` (`_nextSlotMs` untouched) while still catching mid-sleep cooldowns after pacing.
 *  (4) Bare `429` without `Retry-After` across `serp-crawler-fetch`, `serp-crawler-dual`, and
 *      `harvester-surfaces-helpers` follows `[15, 45, 120, 300]s` (zero `|| 90` override), while explicit
 *      positive `Retry-After` is honored.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PHASE1A_PARETO_POLICY,
  PHASE1B_ENVOY_MAX_SHARDS,
  resolvePhase1ACookieMaxRps,
  resolvePhase1AZoneAShardCap
} from '../src/lib/cookie-runtime-policy.mjs';
import { pinterestFetch } from '../src/core/pinterest/client.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import {
  AuthCookieUnavailableError,
  createPinterestAuthCircuitBreaker
} from '../src/core/pinterest/circuit-breaker-hosts.mjs';
import {
  evaluateAimdSuccessProposal,
  createCookieFleetPacer
} from '../src/modules/workspaces/cookie-fleet-pacer.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import {
  createShardWorkspaceContextCache,
  executeZoneASerpAuthBurst
} from '../src/modules/keywords/serp-crawler-shard-ctx.mjs';
import { fetchSerpSearchPages } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { createZoneABurstRunner } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { resolvePhase1ACookieAwareCap } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { loadPhase1AWorkStealingWorkspaces } from '../scripts/lib/keyword-velocity-pools.mjs';
import { computeEligiblePhase1AWorkspacesForWorker } from '../scripts/lib/keyword-velocity-lease-queue.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import {
  createMockSql,
  withMockedGlobalFetch,
  TEST_ENCRYPTION_KEY_HEX
} from './helpers/mock-harness.mjs';

const RAW_CK_1 = '_pinterest_sess=pr16aTestCookieOne_99887766; _auth=1';
const RAW_CK_2 = '_pinterest_sess=pr16aTestCookieTwo_55443322; _auth=1';
const SERP_URL = 'https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%7D';

function makeEnvEnc(wid, rawCookie) {
  return encryptSecret(rawCookie, {
    aad: buildWorkspaceCookieAad(wid),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
}

describe('273.1 PHASE1A_PARETO_POLICY, PHASE1B_ENVOY_MAX_SHARDS & Pacer / Shard Context Locks', () => {
  it('locks frozen Pareto constants, maxRps (1.5 vs 2.0), 60-OK strike decay at ceiling, and 20s fleet wait cap', async () => {
    assert.equal(Object.isFrozen(PHASE1A_PARETO_POLICY), true);
    assert.deepEqual(PHASE1A_PARETO_POLICY, {
      shardsPerCookie: 2,
      concurrency: 1,
      targetRpsPerCookie: 1.15,
      singleCookieMaxRps: 1.5,
      multiCookieMaxRps: 2.0,
      maxInShardCooldownWaitMs: 20_000
    });
    assert.equal(PHASE1B_ENVOY_MAX_SHARDS, 12);
    assert.deepEqual(
      [resolvePhase1ACookieMaxRps(0), resolvePhase1ACookieMaxRps(1), resolvePhase1ACookieMaxRps(2), resolvePhase1ACookieMaxRps(5)],
      [1.5, 1.5, 2.0, 2.0]
    );

    // evaluateAimdSuccessProposal clamps additive recovery to maxRps (1.5) while preserving 60-OK strike decay
    const slotAtCap = {
      aimdTargetRps: 1.45, aimdGeneration: 3, backoffStrikeCount: 2,
      consecutiveHealthyCount: 19, recentLatenciesMs: Array(20).fill(400)
    };
    const p1 = evaluateAimdSuccessProposal(slotAtCap, { maxRps: 1.5 });
    assert.deepEqual([p1.shouldCas, p1.action, p1.nextTargetRps, p1.nextStrikeCount], [true, 'additive_increase', 1.5, 2]);

    const slotStrikeDecay = {
      aimdTargetRps: 1.5, aimdGeneration: 4, backoffStrikeCount: 2,
      consecutiveHealthyCount: 59, recentLatenciesMs: Array(20).fill(400)
    };
    const p2 = evaluateAimdSuccessProposal(slotStrikeDecay, { maxRps: 1.5 });
    assert.deepEqual([p2.shouldCas, p2.action, p2.nextTargetRps, p2.nextStrikeCount], [true, 'strike_decay', 1.5, 0]);

    // createCookieFleetPacer clamps DB-synced slot RPS to maxRpsPerCookie and starts fresh unsynced slots at 1.15 RPS
    const s1 = { id: 11, isEnabled: true, aimdSyncedFromDb: true, aimdTargetRps: 3.2 };
    const sFresh = { id: 12, isEnabled: true };
    const pacer = createCookieFleetPacer({
      slots: [s1, sFresh], shardIndex: 0,
      fleetPacing: { enabled: true, activeShards: 2, safeRpsPerCookie: 1.15, maxRpsPerCookie: 1.5 }
    });
    assert.deepEqual([pacer.maxRpsPerCookie, pacer.baseSafeRps, s1.safeRps, sFresh.safeRps], [1.5, 1.15, 1.5, 1.15]);

    // createShardWorkspaceContextCache applies 1.15 target / 1.5 maxRps (K=1) vs 2.0 maxRps (K=2) on stage1a_serp & folder_intake
    const mkCtxSql = (cookies) => createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/FROM\s+workspace_cookie_pool/i.test(q)) return cookies;
      return [];
    });
    const envObj = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const c1 = createShardWorkspaceContextCache(
      mkCtxSql([{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: makeEnvEnc(1, RAW_CK_1), aimd_target_rps: 3.0 }]),
      { env: envObj, authLane: 'stage1a_serp', fleetPacing: { enabled: true, activeShards: 2 } }
    );
    const e1 = await c1.getOrLoad(1);
    assert.equal(e1.authHooks.getPacingConfig().safeRps, 1.5, 'K=1 stage1a_serp must cap safeRps at 1.5');

    const c2 = createShardWorkspaceContextCache(
      mkCtxSql([
        { id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: makeEnvEnc(1, RAW_CK_1), aimd_target_rps: 3.0 },
        { id: 2, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: makeEnvEnc(1, RAW_CK_2), aimd_target_rps: 3.0 }
      ]),
      { env: envObj, authLane: 'folder_intake', fleetPacing: { enabled: true, activeShards: 4 } }
    );
    const e2 = await c2.getOrLoad(1);
    assert.equal(e2.authHooks.getPacingConfig().safeRps, 2.0, 'K>=2 folder_intake must cap safeRps at 2.0');

    // Pool slot persisted at Pareto 1.15 RPS preserves 1.15 RPS on stage1a_serp
    const cFresh = createShardWorkspaceContextCache(
      mkCtxSql([{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', cookie_enc: makeEnvEnc(1, RAW_CK_1), aimd_target_rps: 1.15 }]),
      { env: envObj, authLane: 'stage1a_serp', fleetPacing: { enabled: true, activeShards: 2 } }
    );
    const eFresh = await cFresh.getOrLoad(1);
    assert.equal(eFresh.authHooks.getPacingConfig().safeRps, 1.15, 'Pareto 1.15 RPS slot must pace at 1.15 RPS');

    // executeZoneASerpAuthBurst defaults maxCooldownWaitMs to 20_000ms on authLeaseMode='fleet'
    let nowMs = 1_700_000_000_000;
    const slept = [];
    const sessLong = createCookiePoolSession({
      workspaceId: 1,
      cookies: [{ id: 1, rawCookie: RAW_CK_1, formattedCookie: RAW_CK_1, cookieHealth: 'valid', isEnabled: true, authCooldownUntilMs: nowMs + 45_000 }],
      nowFn: () => nowMs,
      sleepImpl: async (ms) => { slept.push(ms); nowMs += ms; },
      checkSharedGuard: false
    });
    let burstRan = 0;
    const outLong = await executeZoneASerpAuthBurst(null, {
      workspaceId: 1, keywordId: 10, poolSession: sessLong, authLeaseMode: 'fleet',
      runBurstFn: async () => { burstRan += 1; return { failover: false }; }
    });
    assert.deepEqual([outLong.authLeaseReason, burstRan, slept.length], ['cooldown_active', 0, 0]);

    const sessShort = createCookiePoolSession({
      workspaceId: 1,
      cookies: [{ id: 1, rawCookie: RAW_CK_1, formattedCookie: RAW_CK_1, cookieHealth: 'valid', isEnabled: true, authCooldownUntilMs: nowMs + 15_000 }],
      nowFn: () => nowMs,
      sleepImpl: async (ms) => { slept.push(ms); nowMs += ms; },
      checkSharedGuard: false
    });
    const outShort = await executeZoneASerpAuthBurst(null, {
      workspaceId: 1, keywordId: 10, poolSession: sessShort, authLeaseMode: 'fleet',
      runBurstFn: async () => { burstRan += 1; return { failover: false }; }
    });
    assert.deepEqual([outShort.authLeaseReason, burstRan, slept], [null, 1, [15_000]]);
  });
});

describe('273.2 Pool Separation: Cooling K_enabled>=1 Never Fans Out to 18..20 Shards; Pure Guest 0/0 Gets 20', () => {
  it('locks resolvePhase1AZoneAShardCap, resolvePhase1ACookieAwareCap, loadPhase1AWorkStealingWorkspaces, and worker affinity', async () => {
    assert.deepEqual([
      resolvePhase1AZoneAShardCap({ plannedShards: 20, enabledCookieCount: 1, healthyCookieCount: 0 }),
      resolvePhase1AZoneAShardCap({ plannedShards: 20, enabledCookieCount: 1, healthyCookieCount: 1 }),
      resolvePhase1AZoneAShardCap({ plannedShards: 20, enabledCookieCount: 2, healthyCookieCount: 0 }),
      resolvePhase1AZoneAShardCap({ plannedShards: 20, enabledCookieCount: 1, healthyCookieCount: 0, manualShardsPerCookie: 3 }),
      resolvePhase1AZoneAShardCap({ plannedShards: 20, enabledCookieCount: 0, healthyCookieCount: 0 }),
      resolvePhase1AZoneAShardCap({ plannedShards: 20, guestOnly: true, enabledCookieCount: 1, healthyCookieCount: 0 })
    ], [2, 2, 4, 3, 20, 20]);

    // Single-WS resolvePhase1ACookieAwareCap: K_enabled=1, K_healthy=0 (cooling) -> 2; Pure Guest 0/0 -> 20
    const coolingIso = new Date(Date.now() + 300_000).toISOString();
    const mkSingleSql = (poolRows) => createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, auth_max_concurrent_shards_per_cookie: null }];
      if (/FROM\s+workspace_cookie_pool/i.test(q)) return poolRows;
      return [];
    });
    const capSingleCooling = await resolvePhase1ACookieAwareCap(
      mkSingleSql([{ id: 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: coolingIso, aimd_target_rps: 1.15 }]),
      { plannedShards: 20, workspaceId: 1, serpKeywordIds: [1, 2, 3] }
    );
    const capSingleGuest = await resolvePhase1ACookieAwareCap(
      mkSingleSql([]),
      { plannedShards: 20, workspaceId: 1, serpKeywordIds: [1, 2, 3] }
    );
    assert.deepEqual([capSingleCooling, capSingleGuest], [2, 20]);

    // Multi-WS resolvePhase1ACookieAwareCap: cooling WS1 (1/0) stays 2, WS1(1/0)+WS2(1/1)=4, WS1(1/0)+PureGuest(0/0)=20
    const mkMultiSql = (rows) => createMockSql((q) => (/FROM\s+active_ws/i.test(q) ? rows : []));
    const multiCoolingSql = mkMultiSql([
      { workspace_id: 1, queue_depth: 100, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 0, min_target_rps: 1.15 }
    ]);
    const capMultiCoolingOnly = await resolvePhase1ACookieAwareCap(multiCoolingSql, { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2] });
    const multiQueryText = multiCoolingSql.calls.find((c) => /FROM\s+active_ws/i.test(c.sql))?.sql || '';
    assert.match(multiQueryText, /enabled_count/i);
    assert.match(multiQueryText, /auth_cooldown_until\s*<=\s*NOW\(\)/i);

    const capMultiMix = await resolvePhase1ACookieAwareCap(mkMultiSql([
      { workspace_id: 1, queue_depth: 100, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 0, min_target_rps: 1.15 },
      { workspace_id: 2, queue_depth: 100, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 1, min_target_rps: 1.15 }
    ]), { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2] });
    const capMultiWithGuest = await resolvePhase1ACookieAwareCap(mkMultiSql([
      { workspace_id: 1, queue_depth: 100, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 0, min_target_rps: 1.15 },
      { workspace_id: 3, queue_depth: 100, auth_max_concurrent_shards_per_cookie: null, enabled_count: 0, healthy_count: 0, min_target_rps: 2.0 }
    ]), { plannedShards: 20, workspaceId: null, serpKeywordIds: [1, 2] });
    assert.deepEqual([capMultiCoolingOnly, capMultiMix, capMultiWithGuest], [2, 4, 20]);

    // loadPhase1AWorkStealingWorkspaces + computeEligiblePhase1AWorkspacesForWorker
    const loadSql = createMockSql(() => [
      { workspace_id: 1, queue_depth: 80, auth_max_concurrent_shards_per_cookie: null, enabled_count: 1, healthy_count: 0, min_target_rps: 1.15 },
      { workspace_id: 2, queue_depth: 90, auth_max_concurrent_shards_per_cookie: null, enabled_count: 2, healthy_count: 2, min_target_rps: 1.5 },
      { workspace_id: 3, queue_depth: 60, auth_max_concurrent_shards_per_cookie: null, enabled_count: 0, healthy_count: 0, min_target_rps: 2.0 }
    ]);
    const loaded = await loadPhase1AWorkStealingWorkspaces(loadSql, { workspaceId: null, totalWorkers: 20, staleBeforeIso: '2026-12-30T00:00:00.000Z' });
    assert.deepEqual(
      loaded.map((w) => [w.workspaceId, w.enabledCookieCount, w.healthyCookieCount, w.claimMode, w.activeWorkersOnWorkspace]),
      [[1, 1, 0, 'guest_fallback', 2], [2, 2, 2, 'dual', 4], [3, 0, 0, 'guest_only', 20]]
    );

    const workerCounts = new Map([[1, 0], [2, 0], [3, 0]]);
    for (let w = 0; w < 20; w++) {
      for (const wid of computeEligiblePhase1AWorkspacesForWorker({ workspaces: loaded, workerIndex: w, totalWorkers: 20 })) {
        workerCounts.set(wid, (workerCounts.get(wid) || 0) + 1);
      }
    }
    assert.deepEqual([workerCounts.get(1), workerCounts.get(2), workerCounts.get(3)], [2, 4, 20]);
  });
});

describe('273.3 client.mjs Pre-Wire assertPreWireReady() Before & After paceHostRequest', () => {
  it('rejects already-cooling and disabled auth slots BEFORE paceHostRequest (_nextSlotMs untouched) and catches mid-sleep cooldowns', async () => {
    globalPinterestAimdController.reset();
    let fetchCalls = 0;
    const mockFetch = async () => { fetchCalls += 1; return new Response('{}', { status: 200 }); };
    const pacingKey = 'www_auth:cookie:701';
    const localBreaker = createPinterestAuthCircuitBreaker({ name: 'test-prewire-cb', host: 'www_auth', jitterRatio: 0 });

    try {
      // 1. Already-cooling auth slot -> rejects BEFORE paceHostRequest, leaving _nextSlotMs untouched
      await assert.rejects(
        () => pinterestFetch(SERP_URL, {
          zone: 'AUTH_COOKIE', cookie: RAW_CK_1, fetchImpl: mockFetch, circuitBreaker: localBreaker,
          authHooks: {
            checkLocalSlotReady: () => ({ blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE', retryAfterSec: 15 }),
            getPacingConfig: () => ({ pacingKey, minMs: 800, maxMs: 900 })
          }
        }),
        (err) => err instanceof AuthCookieUnavailableError && err.code === 'AUTH_COOKIE_UNAVAILABLE' && err.status === 429
      );
      assert.equal(globalPinterestAimdController._nextSlotMs.has(pacingKey), false, 'Cooling slot must NOT reserve _nextSlotMs');
      assert.equal(fetchCalls, 0);

      // 2. Already-disabled auth slot -> rejects BEFORE paceHostRequest, leaving _nextSlotMs untouched
      await assert.rejects(
        () => pinterestFetch(SERP_URL, {
          zone: 'AUTH_COOKIE', cookie: RAW_CK_1, fetchImpl: mockFetch, circuitBreaker: localBreaker,
          authHooks: {
            checkLocalSlotReady: () => ({ blocked: true, status: 412, reason: 'COOKIE_DISABLED' }),
            getPacingConfig: () => ({ pacingKey, minMs: 800, maxMs: 900 })
          }
        }),
        (err) => err instanceof AuthCookieUnavailableError && err.status === 412 && err.reason === 'COOKIE_DISABLED'
      );
      assert.equal(globalPinterestAimdController._nextSlotMs.has(pacingKey), false, 'Disabled slot must NOT reserve _nextSlotMs');
      assert.equal(fetchCalls, 0);

      // 3. Mid-sleep cooldown flipped during paceHostRequest -> caught after pacing, 0 fetch calls, HALF_OPEN probe released
      let cooledMidSleep = false;
      let paceCalls = 0;
      const customAimd = {
        resolveAimdLane: () => 'www_auth',
        async paceHostRequest(_lane, opts) {
          paceCalls += 1;
          assert.equal(opts.pacingKey, pacingKey);
          cooledMidSleep = true;
          return 10;
        },
        run: async (_lane, fn) => fn()
      };
      await assert.rejects(
        () => pinterestFetch(SERP_URL, {
          zone: 'AUTH_COOKIE', cookie: RAW_CK_1, fetchImpl: mockFetch, circuitBreaker: localBreaker,
          aimdController: customAimd,
          authHooks: {
            checkLocalSlotReady: () => (cooledMidSleep
              ? { blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE', retryAfterSec: 15 }
              : { blocked: false }),
            getPacingConfig: () => ({ pacingKey, minMs: 800, maxMs: 900 })
          }
        }),
        (err) => err instanceof AuthCookieUnavailableError && err.status === 429
      );
      assert.deepEqual([paceCalls, fetchCalls], [1, 0]);
    } finally {
      globalPinterestAimdController.reset();
    }
  });
});

describe('273.4 Bare 429 Graduated [15, 45, 120, 300]s Ladder (0 || 90 Override) & Explicit Retry-After', () => {
  it('verifies serp-crawler-fetch, serp-crawler-dual, and harvester-surfaces-helpers honor [15,45,120,300]s and explicit Retry-After', async () => {
    // 1. serp-crawler-fetch: bare 429 -> authRetryAfterSec === null; local 429 without retryAfterSec -> null; explicit Retry-After: 75 -> 75
    const bareFetchRes = await withMockedGlobalFetch(
      async () => new Response('Too Many Requests', { status: 429 }),
      () => fetchSerpSearchPages({ query: 'ceramic+mug', rawCookie: RAW_CK_1, mode: 'auth', targetCount: 10 })
    );
    assert.deepEqual([bareFetchRes.authRateLimited, bareFetchRes.authRetryAfterSec, bareFetchRes.authRetryAfterHeader], [true, null, null]);

    const localBlockRes = await fetchSerpSearchPages({
      query: 'ceramic+mug', rawCookie: RAW_CK_1, mode: 'auth', targetCount: 10,
      authHooks: {
        getState: () => ({ consecutive412Count: 0 }),
        checkLocalSlotReady: () => ({ blocked: true, status: 429, reason: 'AUTH_COOLDOWN_ACTIVE' })
      }
    });
    assert.deepEqual([localBlockRes.authLocalBlocked, localBlockRes.authRateLimited, localBlockRes.authRetryAfterSec], [true, true, null]);

    const explicitFetchRes = await withMockedGlobalFetch(
      async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '75' } }),
      () => fetchSerpSearchPages({ query: 'ceramic+mug', rawCookie: RAW_CK_1, mode: 'auth', targetCount: 10 })
    );
    assert.deepEqual([explicitFetchRes.authRateLimited, explicitFetchRes.authRetryAfterSec, explicitFetchRes.authRetryAfterHeader], [true, 75, '75']);

    // 2. serp-crawler-dual: 4 consecutive bare 429s advance strictly through [15, 45, 120, 300]s (0 || 90 override)
    let nowMs = 1_700_100_000_000;
    const poolSess = createCookiePoolSession({
      workspaceId: 1,
      cookies: [{ id: 5, rawCookie: RAW_CK_1, formattedCookie: RAW_CK_1, cookieHealth: 'valid', isEnabled: true }],
      nowFn: () => nowMs,
      checkSharedGuard: false
    });
    const observedLadderSec = [];
    for (let strike = 0; strike < 4; strike++) {
      await withMockedGlobalFetch(
        async () => new Response('Too Many Requests', { status: 429 }),
        () => executeDualSerpPasses(null, {
          workspaceId: 1, keywordId: 20 + strike, keywordText: 'lamp', query: 'lamp', rawCookie: RAW_CK_1,
          targetCount: 10, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true,
          excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true,
          poolSession: poolSess, authLeaseMode: 'fleet', maxCooldownWaitMs: 0
        })
      );
      const slot = poolSess.getSlotById(5);
      const cdSec = Math.round((slot.cooldownUntilMs - nowMs) / 1000);
      observedLadderSec.push(cdSec);
      nowMs = slot.cooldownUntilMs + 1000;
      slot.circuitBreaker?.reset?.();
    }
    assert.deepEqual(observedLadderSec, [15, 45, 120, 300], 'Bare 429s must follow [15, 45, 120, 300]s without || 90 override');

    // Explicit Retry-After: 75 on strike 0 is honored
    const expSess = createCookiePoolSession({
      workspaceId: 1,
      cookies: [{ id: 6, rawCookie: RAW_CK_2, formattedCookie: RAW_CK_2, cookieHealth: 'valid', isEnabled: true }],
      nowFn: () => nowMs,
      checkSharedGuard: false
    });
    await withMockedGlobalFetch(
      async () => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '75' } }),
      () => executeDualSerpPasses(null, {
        workspaceId: 1, keywordId: 30, keywordText: 'lamp', query: 'lamp', rawCookie: RAW_CK_2,
        targetCount: 10, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true,
        excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true,
        poolSession: expSess, authLeaseMode: 'fleet', maxCooldownWaitMs: 0
      })
    );
    assert.equal(Math.round((expSess.getSlotById(6).cooldownUntilMs - nowMs) / 1000), 75);

    // 3. harvester-surfaces-helpers: bare 429 response & thrown bare 429 persist 15s (not 90s); explicit Retry-After: 75 persists 75s
    const runHarvesterCase = async ({ mode, retryAfter = null }) => {
      const persistedSecs = [];
      const hSql = createMockSql((q, vals) => {
        if (/SELECT[\s\S]*FROM\s+workspace_cookie_pool/i.test(q)) {
          return [{ id: 7, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 }];
        }
        if (/UPDATE\s+workspace_cookie_pool[\s\S]*auth_cooldown_until/i.test(q)) {
          persistedSecs.push(Number(vals[4]));
          return [{ id: 7, aimd_target_rps: vals[0], aimd_generation: 2, backoff_strike_count: vals[1], auth_cooldown_until: new Date(Date.now() + Number(vals[4]) * 1000).toISOString() }];
        }
        return [];
      });
      const router = {
        canUseAuthSession: true,
        cookieId: 7,
        cookieSource: 'workspace:1:pool:7',
        flushTelemetry: async () => {},
        requestJson: async () => {
          if (mode === 'throw') throw Object.assign(new Error('429'), { httpStatus: 429, ...(retryAfter ? { retryAfter } : {}) });
          return { ok: false, status: 429, usedAuthCookie: true, retryAfter };
        }
      };
      const runner = createZoneABurstRunner({
        sql: hSql, router, wid: 1, cookieSource: 'workspace:1:pool:7',
        isRateLimitError: (e) => Number(e?.httpStatus ?? e?.status) === 429
      });
      if (mode === 'throw') {
        await assert.rejects(() => runner.runZoneABurst((r) => r.requestJson('https://www.pinterest.com/resource/BoardFeedResource/get/')), /429/);
      } else {
        await runner.runZoneABurst((r) => r.requestJson('https://www.pinterest.com/resource/BoardFeedResource/get/'));
      }
      assert.equal(runner.isZoneADisabled(), true);
      return persistedSecs[0];
    };

    assert.equal(await runHarvesterCase({ mode: 'response', retryAfter: null }), 15, 'Harvester bare 429 response must use 15s ladder');
    assert.equal(await runHarvesterCase({ mode: 'throw', retryAfter: null }), 15, 'Harvester thrown bare 429 must use 15s ladder');
    assert.equal(await runHarvesterCase({ mode: 'response', retryAfter: '75' }), 75, 'Harvester explicit Retry-After=75 must be honored');
  });
});
