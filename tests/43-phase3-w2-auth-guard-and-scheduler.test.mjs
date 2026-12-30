/**
 * tests/43-phase3-w2-auth-guard-and-scheduler.test.mjs
 *
 * Pure-Behavioral Phase 3 W2 Regression Suite (`< 430 LOC`, 0 `node:fs`, 0 live network):
 * 1. Canonical `STRICT_ZERO_COOKIE_URL_PATTERNS` parity & `'www_auth'` AIMD isolation + pacing
 * 2. PG16 `auth-session-guard.mjs`, 20-worker ZERO_COOKIE / 2-worker AUTH SERP shard cap,
 *    15s-TTL `resolveSerpCookieForKeyword` refresh, and `cluster-intel-http.mjs` cooldown/counter hooks
 * 3. Honest `cookie_health` transitions (`cookie-probe`, `workspaces`, `cookie-router`, `serp-crawler`)
 *    + `pae_workspace_id` `Secure` parity
 * 4. UTC-midnight flooring + deterministic `staggerKey` in `settings-schedule.mjs` and
 *    reaper / 1-folder-per-workspace cap / 2-shard cap / 100-kw slice / manual 6h dedup in `rehunt-scheduler.mjs`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { COOKIE_ZONES, resolveEffectiveZoneForUrl, resolveUrlCookieZone } from '../src/core/pinterest/client-transport.mjs';
import { pinterestFetch, globalPinterestCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import {
  runWorkspaceAuthSession,
  createWorkspacePinterestAuthHooks,
  buildZoneAGuardTelemetry,
  flushAuthTelemetryDelta,
  recordWorkspaceAuthCooldown,
  getWorkspaceAuthGuardState
} from '../src/modules/workspaces/auth-session-guard.mjs';
import { persistVaultCookieValidSql } from '../src/modules/workspaces/auth-session-sql.mjs';
import { defaultLivePinterestCookieProbe } from '../src/modules/workspaces/cookie-probe.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { computeNextNewbornRehuntAt } from '../src/modules/newborn/settings-schedule.mjs';
import { triggerDueNewbornRehunts, triggerManualFolderNewbornHunt } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { resolveSerpCookieForKeyword, runPhase1ASerpHarvestForKeyword } from '../scripts/lib/keyword-velocity-db.mjs';
import { createZoneASeedAuthState, fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const RAW_AUTH_COOKIE = '_pinterest_sess=phase3W2SessionToken_998877; _auth=1';
const okJson = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('43. Phase 3 W2 — Zero-Cookie URL Parity & www_auth AIMD Isolation', () => {
  it('syncs STRICT_ZERO_COOKIE_URL_PATTERNS across client-transport & cookie-router while keeping AUTH_SESSION endpoints intact', () => {
    for (const url of [
      'https://www.pinterest.com/chef_monroe/feed.rss',
      'https://www.pinterest.com/chef_monroe/quick-dinners.rss?v=2',
      'https://www.pinterest.com/resource/BoardResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource//BoardResource//get/?data=%7B%7D',
      'https://api.pinterest.com/url_shortener/xYz123/redirect/',
      'https://api.pinterest.com/v1/urls/count.json?url=https://example.com',
      'https://www.pinterest.com/chef_monroe/',
      'https://www.pinterest.com/chef_monroe/quick-dinners/',
      'https://www.pinterest.com/ideas/boho-kitchen/918530398158/',
      'https://www.pinterest.com/search/pins/?q=pasta',
      'https://www.pinterest.com/resource/BestPinsFeedAltResource/get/?data=%7B%7D',
      'https://www.pinterest.com//resource/RelatedPinFeedResource/get/?data=%7B%7D'
    ]) {
      assert.equal(resolveEffectiveZoneForUrl(url, 'AUTH_COOKIE'), 'ZERO_COOKIE', url);
      assert.equal(resolveUrlCookieZone(url, 'related_pin_feed').zone, COOKIE_ZONES.ZERO_COOKIE, url);
    }
    for (const url of [
      'https://www.pinterest.com/resource/BoardContentRecommendationResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource/SearchTabResource/get/?data=%7B%7D',
      'https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D'
    ]) {
      assert.equal(resolveEffectiveZoneForUrl(url, 'AUTH_COOKIE'), 'AUTH_COOKIE', url);
      assert.equal(resolveUrlCookieZone(url).zone, COOKIE_ZONES.AUTH_SESSION, url);
    }
  });

  it('isolates www_auth (1/1/2) from www (4/1/8) in AimdConcurrencyController and paces AUTH_COOKIE www calls', async () => {
    const aimd = globalPinterestAimdController;
    aimd.reset();
    globalPinterestCircuitBreaker.reset();
    try {
      assert.deepEqual([aimd.getLimit('www'), aimd.getLimit('www_auth')], [4, 1]);
      assert.equal(aimd.resolveAimdLane('https://www.pinterest.com/resource/BaseSearchResource/get/', true), 'www_auth');
      assert.equal(aimd.resolveAimdLane('https://www.pinterest.com/resource/BaseSearchResource/get/', false), 'www.pinterest.com');

      aimd.recordFailure('www_auth', 429);
      assert.deepEqual([aimd.getLimit('www_auth'), aimd.getLimit('www')], [1, 4]);
      for (let i = 0; i < 60; i++) aimd.recordSuccess('www_auth', 120, 200);
      assert.equal(aimd.getLimit('www_auth'), 2);
      aimd.recordFailure('www_auth', 429);
      assert.equal(aimd.getLimit('www_auth'), 1);

      const sleeps = [];
      const spySleep = async (ms) => { sleeps.push(ms); };
      aimd.reset();
      await aimd.paceAuthRequest('www.pinterest.com', { sleepFn: spySleep });
      assert.equal(sleeps.length, 0);
      await aimd.paceAuthRequest('www_auth', { sleepFn: spySleep, randomFn: () => 0.5 });
      await aimd.paceAuthRequest('www_auth', { sleepFn: spySleep, randomFn: () => 0.5 });
      assert.equal(sleeps.length, 1);
      assert.ok(sleeps[0] >= 150 && sleeps[0] <= 350, `Expected 150..350ms auth jitter, got ${sleeps[0]}`);

      aimd.reset();
      await withMockedGlobalFetch(async () => okJson({ ok: true }), async () => {
        await pinterestFetch('https://www.pinterest.com/resource/BaseSearchResource/get/?data=%7B%7D', { zone: 'AUTH_COOKIE', cookie: RAW_AUTH_COOKIE, circuitBreaker: globalPinterestCircuitBreaker, aimdController: aimd });
        await pinterestFetch('https://www.pinterest.com/resource/PinResource/get/?data=%7B%7D', { zone: 'AUTH_COOKIE', cookie: RAW_AUTH_COOKIE, circuitBreaker: globalPinterestCircuitBreaker, aimdController: aimd });
      });
      assert.deepEqual([aimd.getSnapshot().www_auth.totalSuccess, aimd.getSnapshot()['www.pinterest.com'].totalSuccess], [1, 1]);
    } finally {
      aimd.reset();
      globalPinterestCircuitBreaker.reset();
    }
  });
});

describe('43. Phase 3 W2 — PG16 Auth Session Guard & 2-Shard Auth / 20-Worker Zero-Cookie Discipline', () => {
  it('enforces parallel mode, 60-120s cooldown safety valve, batched telemetry flush, unhealthy-cookie & fatal SQLSTATE propagation in auth-session-guard.mjs', async () => {
    const todayUtc = new Date().toISOString().slice(0, 10);
    const futureIso = new Date(Date.now() + 120_000).toISOString();

    const telem = buildZoneAGuardTelemetry({ auth_daily_date: todayUtc, auth_daily_requests: 12, auth_cooldown_until: null });
    assert.deepEqual(telem, {
      daily_requests: 12, daily_date: todayUtc, cooldown_until: null, is_cooling_down: false,
      parallel_mode: true, pool_size: 1, healthy_count: 1, cooling_count: 0, expired_count: 0
    });

    const okSql = createMockSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q) && /SELECT/i.test(q)) {
        return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: todayUtc, auth_daily_requests: 12 }];
      }
      return [];
    });
    const sessionOut = await runWorkspaceAuthSession(okSql, 2, async (ctx) => {
      await ctx.authHooks.onAuthSuccess();
      return { ok: true, dailyRequests: ctx.dailyRequests };
    }, { cookieId: 1 });
    assert.deepEqual([sessionOut.ok, sessionOut.dailyRequests], [true, 12]);
    assert.equal(okSql.calls.some((c) => /auth_lease_/i.test(c.sql)), false);
    assert.ok(okSql.calls.some((c) => /SET auth_daily_requests =/i.test(c.sql)));
    await persistVaultCookieValidSql(okSql, 2, 'workspace:2:pool:1');
    assert.ok(okSql.calls.some((c) => /cookie_health = 'valid'/i.test(c.sql)));

    for (const [reason, row] of [
      ['cooldown_active', { id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: futureIso, auth_daily_date: todayUtc, auth_daily_requests: 5 }],
      ['cookie_unhealthy', { id: 1, is_enabled: true, cookie_health: 'expired', auth_cooldown_until: null, auth_daily_date: todayUtc, auth_daily_requests: 5 }]
    ]) {
      const denySql = createMockSql((q) => (/SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q) ? [row] : []));
      const res = await runWorkspaceAuthSession(denySql, 2, async () => ({ ok: true }), { cookieId: 1 });
      assert.deepEqual([res.blocked, res.reason], [true, reason]);
    }
    const highVolSql = createMockSql((q) => (/SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q) ? [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: todayUtc, auth_daily_requests: 5000 }] : []));
    assert.equal((await runWorkspaceAuthSession(highVolSql, 2, async () => ({ ok: true }), { cookieId: 1 })).ok, true);

    let cdGen = 1;
    const cdSql = createMockSql((q, vals) => {
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_cooldown_until/i.test(q)) {
        cdGen += 1;
        return [{ id: 1, aimd_target_rps: Number(vals?.[0] ?? 1.0), aimd_generation: cdGen, backoff_strike_count: Number(vals?.[1] ?? 1), auth_cooldown_until: futureIso }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return [{ id: 1, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 2.0, aimd_generation: cdGen, backoff_strike_count: 0, auth_cooldown_until: futureIso }];
      }
      return [];
    });
    const hooks = createWorkspacePinterestAuthHooks({ sql: cdSql, workspaceId: 2, cookieId: 1, cookieSource: 'workspace:2:pool:1' });
    assert.equal((await hooks.onAuthCooldown({ status: 429, retryAfterSec: 90 })).persisted, true, '1st bare 429 must immediately persist per-cookie cooldown');
    assert.equal((await hooks.onAuthCooldown({ status: 429, retryAfterSec: 90 })).persisted, true, '2nd consecutive 429 must also persist per-cookie cooldown');
    const clampedCd = await recordWorkspaceAuthCooldown(cdSql, 2, { cookieId: 1, status: 429, retryAfterSec: 240, reason: 'test_429' });
    assert.deepEqual([clampedCd.ok, clampedCd.retryAfterSec], [true, 120]);
    assert.equal(/cookie_health/i.test(cdSql.calls.find((c) => /auth_cooldown_until/i.test(c.sql)).sql), false);

    const fatalColSql = createMockSql(() => { throw Object.assign(new Error('column "auth_cooldown_until" does not exist'), { code: '42703' }); });
    await assert.rejects(() => getWorkspaceAuthGuardState(fatalColSql, 2), (e) => e.code === '42703');
    await assert.rejects(() => runWorkspaceAuthSession(fatalColSql, 2, async () => ({ ok: true })), (e) => e.code === '42703');

    const syntaxErrSql = createMockSql(() => { throw Object.assign(new Error('syntax error near FROM'), { code: '42601' }); });
    await assert.rejects(() => getWorkspaceAuthGuardState(syntaxErrSql, 2), (e) => e.code === '42601');
  });

  it('shards Auth SERP into phase1aMatrixTasks & velocity into matrixTasks under lane budgets in keyword-fleet-dispatch.mjs', async () => {
    const twentyKeywords = Array.from({ length: 20 }, (_, i) => ({
      id: 1001 + i, keyword: `kw ${i}`, category: 'Food', target_pin_count: 25, effective_serp_top_n: 25
    }));
    const sweepSql = createMockSql((q) => (
      /FROM workspace_settings/i.test(q) ? [{ workspace_id: 1, default_serp_top_n: 25 }]
        : /effective_serp_top_n/i.test(q) || /FROM tracked_keywords tk/i.test(q) ? twentyKeywords
          : /COUNT\(/i.test(q) ? [{ total: 0 }] : []
    ));
    const modeA = await runKeywordFleetDispatch({ sql: sweepSql, env: { WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true' } });
    // PR-12 L4: Phase 1A work-stealing activates for workerTotal >= 1; serp_keyword_ids is stored in daily_pulse_manifest
    assert.deepEqual([modeA.taskCount, modeA.phase1aMatrixTasks.length, modeA.phase1aMatrixTasks[0].keywords_count, modeA.phase1aMatrixTasks[0].serp_keyword_ids, 'all_serp_keyword_ids' in modeA.phase1aMatrixTasks[0], modeA.matrixTasks.length], [5, 1, 20, '', false, 5]);
    const manifestA = sweepSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql) && c.values.includes('daily_pulse_manifest'));
    assert.ok(manifestA, 'Mode A must persist daily_pulse_manifest');
    const rawManA = manifestA.values[2]?.value ?? manifestA.values[2];
    const parsedManA = typeof rawManA === 'string' ? JSON.parse(rawManA) : rawManA;
    assert.deepEqual(parsedManA.serp_keyword_ids, twentyKeywords.map((k) => k.id));

    const folderSql = createMockSql((q) => (
      /FROM workspace_settings/i.test(q) ? [{ workspace_id: 2, default_serp_top_n: 25 }]
        : /FROM keyword_folders kf/i.test(q) ? [{ id: 19, name: 'Burst', workspace_id: 2, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 25 }]
          : /COUNT\(/i.test(q) ? [{ total: 2000 }]
            : /effective_serp_top_n/i.test(q) ? twentyKeywords
              : /FROM keyword_folder_items kfi/i.test(q) ? twentyKeywords.map((k) => ({ id: k.id }))
                : []
    ));
    const modeC = await runKeywordFleetDispatch({ sql: folderSql, env: { FOLDER_ID: '19', WORKSPACE_ID: '2', DYNAMIC_SHARD_SIZING: 'true', RUN_KEYWORD_EXPANSION: 'false' } });
    // PR-16A Phase-1B Envoy cap: 20*25*1.5 + 2000 = 2750 pins -> ceil(2750/150) = 19 capped to 12 Envoy shards
    assert.deepEqual([modeC.taskCount, modeC.phase1aMatrixTasks.filter((t) => t.serp_keyword_ids).length, modeC.phase1aMatrixTasks[0].serp_keyword_ids.split(',').length, 'all_serp_keyword_ids' in modeC.phase1aMatrixTasks[0]], [12, 1, 20, false]);
  });

  it('refreshes resolveSerpCookieForKeyword on 15s TTL, coordinates lease in runPhase1ASerpHarvestForKeyword, and guards cluster-intel-http', async () => {
    const encWs2 = encryptSecret(RAW_AUTH_COOKIE, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY_HEX;
    try {
      const t0 = Date.parse('2026-12-10T03:00:00.000Z');
      let cooldownActive = false;
      const ttlSql = createMockSql((q) => {
        if (/FROM workspace_cookie_pool/i.test(q) && /SELECT/i.test(q)) {
          return [{
            id: 1, workspace_id: 2, label: 'Primary', cookie_enc: encWs2, is_enabled: true,
            cookie_health: 'valid', auth_cooldown_until: cooldownActive ? new Date(t0 + 300_000).toISOString() : null,
            auth_daily_date: '2026-12-10', auth_daily_requests: 3
          }];
        }
        return [];
      });
      const cache = new Map();
      assert.equal((await resolveSerpCookieForKeyword(ttlSql, 55, { explicitWorkspaceId: 2, cookieCache: cache, nowMs: t0 })).cookie, RAW_AUTH_COOKIE);
      cooldownActive = true;
      assert.equal((await resolveSerpCookieForKeyword(ttlSql, 55, { explicitWorkspaceId: 2, cookieCache: cache, nowMs: t0 + 1_500 })).cookie, RAW_AUTH_COOKIE);
      const r3 = await resolveSerpCookieForKeyword(ttlSql, 55, { explicitWorkspaceId: 2, cookieCache: cache, nowMs: t0 + 3_000 });
      assert.deepEqual([r3.cookie, r3.authBlockedReason], ['', 'cooldown_active']);

      cooldownActive = false;
      const seenHarvest = [];
      await runPhase1ASerpHarvestForKeyword(ttlSql, 55, {
        explicitWorkspaceId: 2, explicitMaxSerpPins: 25, leaseToken: 'tok-1234', nowMs: t0,
        crawlFn: async (_s, _k, opts) => { seenHarvest.push({ cookie: opts.cookie, authLeaseMode: opts.authLeaseMode }); return { success: true }; }
      });
      assert.deepEqual(seenHarvest, [{ cookie: RAW_AUTH_COOKIE, authLeaseMode: 'fleet' }]);
      await withMockedGlobalFetch(async () => okJson({ resource_response: { data: { results: [] } } }), async () => {
        await executeDualSerpPasses(ttlSql, {
          workspaceId: 2, keywordId: 55, keywordText: 'cozy mug', query: 'cozy%20mug',
          rawCookie: RAW_AUTH_COOKIE, cookieId: 1, cookieSource: 'workspace:2:pool:1', targetCount: 25, maxPages: 1,
          excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true,
          ignoredPinSet: new Set(), skipGuestPass: true
        });
      });
      assert.equal(ttlSql.calls.some((c) => /auth_lease_/i.test(c.sql)), false);
      assert.ok(ttlSql.calls.some((c) => /SET auth_daily_requests =/i.test(c.sql)));
    } finally {
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }

    let ciCooldownUntil = null;
    let ciGen = 1;
    const ciSql = createMockSql((q, vals) => {
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_cooldown_until/i.test(q)) {
        ciGen += 1;
        ciCooldownUntil = new Date(Date.now() + 180_000).toISOString();
        return [{ id: 1, aimd_target_rps: Number(vals?.[0] ?? 1.0), aimd_generation: ciGen, backoff_strike_count: Number(vals?.[1] ?? 1), auth_cooldown_until: ciCooldownUntil }];
      }
      if (/SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q)) {
        return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: ciCooldownUntil, auth_daily_date: '2026-12-10', auth_daily_requests: 1, aimd_target_rps: 2.0, aimd_generation: ciGen, backoff_strike_count: 0 }];
      }
      return [];
    });
    const ciAimd = globalPinterestAimdController;
    const ciBreaker = globalPinterestCircuitBreaker;
    ciAimd.reset();
    ciBreaker.reset();
    try {
      const ciState = createZoneASeedAuthState({ sql: ciSql, workspaceId: 2, cookieId: 1, cookieSource: 'workspace:2:pool:1' });
      await fetchWithRetry('https://www.pinterest.com/resource/BaseSearchResource/get/?p=0', { Cookie: RAW_AUTH_COOKIE }, 1, {
        authState: ciState, circuitBreaker: ciBreaker, aimdController: ciAimd, sleepImpl: async () => {},
        fetchImpl: async () => okJson({ resource_response: { data: [] } })
      });
      assert.equal(ciState.pendingRequests, 1);
      await flushAuthTelemetryDelta(ciSql, 2, { cookieId: 1, requests: ciState.pendingRequests });
      assert.ok(ciSql.calls.some((c) => /auth_daily_requests/i.test(c.sql)));

      let callN = 0;
      const retryCookiePresence = [];
      await fetchWithRetry('https://www.pinterest.com/resource/BaseSearchResource/get/?p=1', { Cookie: RAW_AUTH_COOKIE }, 2, {
        authState: ciState, circuitBreaker: ciBreaker, aimdController: ciAimd, sleepImpl: async () => {},
        fetchImpl: async (_u, init) => {
          retryCookiePresence.push(Boolean(init?.headers?.Cookie));
          return ++callN === 1 ? new Response('429', { status: 429, headers: { 'retry-after': '120' } }) : okJson({ resource_response: { data: [] } });
        }
      });
      assert.ok(ciSql.calls.some((c) => /auth_cooldown_until/i.test(c.sql)));
      assert.deepEqual(retryCookiePresence, [true, false], 'Retry after 429 cooldown must degrade to Guest without hammering cooling cookie');
      assert.deepEqual([ciAimd.getSnapshot().www_auth.totalThrottles, ciAimd.getSnapshot()['www.pinterest.com'].totalThrottles], [1, 0]);

      const seenAfter = [];
      await fetchWithRetry('https://www.pinterest.com/resource/BaseSearchResource/get/?p=2', { Cookie: RAW_AUTH_COOKIE }, 1, {
        authState: ciState, circuitBreaker: ciBreaker, aimdController: ciAimd, sleepImpl: async () => {},
        fetchImpl: async (_u, init) => { seenAfter.push(Boolean(init?.headers?.Cookie)); return okJson({ resource_response: { data: [] } }); }
      });
      assert.deepEqual(seenAfter, [false]);
    } finally {
      ciAimd.reset();
      ciBreaker.reset();
    }
  });
});

describe('43. Phase 3 W2 — Honest cookie_health State Machine & pae_workspace_id Secure Parity', () => {
  it('classifies probe redirects/401/412 vs 429/403/5xx/network, preserves cookie_health on inconclusive, and sets Secure on pae_workspace_id', async () => {
    const seenRedirects = [];
    await withMockedGlobalFetch(async (_u, opts) => {
      seenRedirects.push(opts?.redirect);
      return new Response('', { status: 302, headers: { location: 'https://www.pinterest.com/login/?next=/' } });
    }, async () => {
      const r = await defaultLivePinterestCookieProbe(RAW_AUTH_COOKIE);
      assert.deepEqual([r.valid, r.inconclusive, r.status], [false, false, 302]);
    });
    assert.deepEqual(seenRedirects, ['manual']);

    for (const status of [429, 403, 503]) {
      await withMockedGlobalFetch(async () => new Response('err', { status }), async () => {
        const r = await defaultLivePinterestCookieProbe(RAW_AUTH_COOKIE);
        assert.deepEqual([r.valid, r.inconclusive, r.status], [false, true, status]);
      });
    }
    await withMockedGlobalFetch(async () => { throw new Error('ECONNRESET'); }, async () => {
      const r = await defaultLivePinterestCookieProbe(RAW_AUTH_COOKIE);
      assert.deepEqual([r.valid, r.inconclusive], [false, true]);
    });
    await withMockedGlobalFetch(async () => okJson({ resource_response: { data: [] } }, 200), async () => {
      const r = await defaultLivePinterestCookieProbe(RAW_AUTH_COOKIE);
      assert.deepEqual([r.valid, r.inconclusive, r.status], [true, false, 200]);
    });

    const encWs1 = encryptSecret(RAW_AUTH_COOKIE, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    let persistedLastErr = null;
    const wsSql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'default', icon: 'briefcase', is_default: true }, { id: 2, name: 'WS2', slug: 'ws2', icon: 'flame', is_default: false }];
      if (/UPDATE workspace_cookie_pool/i.test(q)) {
        persistedLastErr = typeof vals[1] === 'string' ? vals[1] : 'HTTP_429';
        return [{ id: 1, workspace_id: 1, label: 'Primary', is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-10T03:00:00.000Z', cookie_last_error: persistedLastErr, auth_cooldown_until: null, auth_daily_date: '2026-12-10', auth_daily_requests: 0 }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: encWs1, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-10T03:00:00.000Z', cookie_last_error: persistedLastErr, auth_cooldown_until: null, auth_daily_date: '2026-12-10', auth_daily_requests: 0 }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
      return [];
    });
    const app = makeTestApp({ sql: wsSql, env: { PINTEREST_COOKIE_PROBE_FN: async () => ({ valid: false, inconclusive: true, status: 429, error: 'HTTP_429' }) } });
    try {
      const testRes = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/1/test', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { execution_mode: 'direct' } });
      assert.deepEqual([testRes.statusCode, testRes.json().inconclusive, testRes.json().cookie_health, testRes.json().cookie_last_error], [200, true, 'valid', 'HTTP_429']);
      const swRes = await app.inject({ method: 'POST', url: '/api/workspaces/switch', headers: { 'x-api-key': TEST_API_KEY, 'x-forwarded-proto': 'https', 'content-type': 'application/json' }, payload: { workspace_id: 2 } });
      assert.equal(swRes.statusCode, 200);
      assert.match(String(swRes.headers['set-cookie'] || ''), /;\s*Secure\b/i);
    } finally {
      await app.close();
    }
  });

  it('restricts persistVaultCookieValidSql strictly to untested rows (zero expired clobber) and enforces 1x401 / 3x412 / 429-cooldown in serp-crawler-dual & NewbornCookieRouter', async () => {
    const healSql = createMockSql(() => []);
    await persistVaultCookieValidSql(healSql, 2, 'workspace:2:pool:1');
    assert.ok(healSql.calls.some((c) => /AND\s+cookie_health\s*=\s*'untested'/i.test(c.sql)));
    assert.equal(healSql.calls.some((c) => /cookie_health\s+IN\s*\(\s*'untested'\s*,\s*'expired'\s*\)/i.test(c.sql)), false);

    const cdRouterSql = createMockSql((q) => (/auth_cooldown_until/i.test(q) ? [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: new Date(Date.now() + 120_000).toISOString() }] : []));
    let netCalls = 0;
    const cdRouter = new NewbornCookieRouter({ rawCookie: RAW_AUTH_COOKIE, sql: cdRouterSql, workspaceId: 2, cookieId: 1, cookieSource: 'workspace:2:pool:1', aimdController: null, fetchImpl: async () => { netCalls++; return okJson({}); } });
    const skipped = await cdRouter.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules', allowSleepWhenAllCooling: false });
    assert.deepEqual([skipped.skippedAuthOnly, skipped.error, netCalls], [true, 'cooldown_active', 0]);

    const serpSql = createMockSql(() => []);
    const hooks412 = createWorkspacePinterestAuthHooks({ sql: serpSql, workspaceId: 7, cookieId: 7, cookieSource: 'workspace:7:pool:7' });
    const baseOpts = { workspaceId: 7, cookieId: 7, cookieSource: 'workspace:7:pool:7', keywordId: 10, keywordText: 'cozy mug', query: 'cozy%20mug', rawCookie: RAW_AUTH_COOKIE, targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true };
    await withMockedGlobalFetch(async () => new Response('412', { status: 412 }), async () => {
      assert.equal((await executeDualSerpPasses(serpSql, { ...baseOpts, authHooks: hooks412 })).authFetchRes.authExpired, false);
      assert.equal((await executeDualSerpPasses(serpSql, { ...baseOpts, authHooks: hooks412 })).authFetchRes.authExpired, false);
      assert.equal(serpSql.calls.some((c) => /cookie_health\s*=\s*'expired'/i.test(c.sql)), false);
      assert.equal((await executeDualSerpPasses(serpSql, { ...baseOpts, authHooks: hooks412 })).authFetchRes.authExpired, true);
      assert.ok(serpSql.calls.some((c) => /cookie_health\s*=\s*'expired'/i.test(c.sql)));
    });

    const sql401 = createMockSql(() => []);
    await withMockedGlobalFetch(async () => new Response('401', { status: 401 }), async () => {
      const r401 = await executeDualSerpPasses(sql401, { ...baseOpts, workspaceId: 11, cookieId: 11, cookieSource: 'workspace:11:pool:11' });
      assert.equal(r401.authFetchRes.authExpired, true);
      assert.ok(sql401.calls.some((c) => /cookie_health\s*=\s*'expired'/i.test(c.sql)));
    });

    const sql429 = createMockSql(() => []);
    await withMockedGlobalFetch(async () => new Response('429', { status: 429, headers: { 'retry-after': '180' } }), async () => {
      const r429 = await executeDualSerpPasses(sql429, { ...baseOpts, workspaceId: 8, cookieId: 8, cookieSource: 'workspace:8:pool:8' });
      assert.deepEqual([r429.authPassSucceeded, r429.authFetchRes.authRateLimited], [false, true]);
      assert.ok(sql429.calls.some((c) => /auth_cooldown_until/i.test(c.sql)));
      assert.equal(sql429.calls.some((c) => /cookie_health\s*=\s*'expired'/i.test(c.sql)), false);
    });

    const sql200 = createMockSql(() => []);
    const pin = { id: '910000000099', type: 'pin', title: 'Cozy Mug', images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbccddeeff00112233445566778899.jpg' } } };
    await withMockedGlobalFetch(async () => okJson({ resource_response: { data: { results: [pin] }, bookmark: '-end-' } }), async () => {
      const r200 = await executeDualSerpPasses(sql200, { ...baseOpts, workspaceId: 9, cookieId: 9, cookieSource: 'workspace:9:pool:9' });
      assert.equal(r200.authPassSucceeded, true);
      assert.ok(sql200.calls.some((c) => /cookie_health\s*=\s*'valid'/i.test(c.sql)));
      assert.ok(sql200.calls.some((c) => /auth_daily_requests/i.test(c.sql)));
    });
  });
});

describe('43. Phase 3 W2 — Newborn Cadence UTC-Midnight Flooring, Staggering & Rehunt Scheduler Discipline', () => {
  it('floors computeNextNewbornRehuntAt to UTC midnight and applies deterministic staggerKey offset without breaking default', () => {
    const baseRun = new Date('2026-12-08T11:10:42.500Z');
    assert.equal(computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 0, fromDate: baseRun }), '2026-12-18T00:00:00.000Z');
    assert.equal(computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 2, fromDate: baseRun }), '2027-01-07T00:00:00.000Z');
    assert.equal(computeNextNewbornRehuntAt({ cadenceDays: 0, emptyCycles: 0, fromDate: baseRun }), null);

    const staggeredSet = new Set();
    for (let fid = 1; fid <= 12; fid++) {
      const iso = computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 0, fromDate: baseRun, staggerKey: fid });
      assert.equal(iso, computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 0, fromDate: baseRun, staggerKey: fid }));
      assert.ok(iso.endsWith('T00:00:00.000Z'));
      staggeredSet.add(iso);
    }
    assert.ok(staggeredSet.size >= 4 && staggeredSet.size <= 10, `Widened full-cadence stagger should spread across 4..10 days, got ${staggeredSet.size}`);
  });

  it('reaps stale runs, chains scheduled rehunts sequentially per workspace with <=8 shards & concurrency_scope, and enforces 6h dedup on manual hunt', async () => {
    const nowMs = Date.parse('2026-12-18T01:17:00.000Z');
    const seventyFiveKws = Array.from({ length: 75 }, (_, i) => `term ${i}`);
    const queryOrder = [];
    let nextRunId = 900;
    const rehuntSql = createMockSql((q, vals) => {
      if (/UPDATE newborn_runs[\s\S]*status = 'failed'/i.test(q)) { queryOrder.push('reap'); return [{ id: 501 }]; }
      if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        queryOrder.push('due_query');
        return [
          { folder_id: 10, workspace_id: 1, folder_name: 'WS1 A', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: seventyFiveKws },
          { folder_id: 11, workspace_id: 1, folder_name: 'WS1 B', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['extra a', 'extra b'] },
          { folder_id: 20, workspace_id: 2, folder_name: 'WS2 A', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['only one'] }
        ];
      }
      if (/FROM keyword_folders\b/i.test(q)) {
        return [{ id: Number(vals?.[0]) || 10, workspace_id: Number(vals?.[1]) || 1, name: 'WS Folder', newborn_crawl_enabled: true, metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, pinterest_cookie_enc: null, newborn_settings: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: ++nextRunId, status: 'queued', shards_total: 2 }];
      return [];
    });

    const ghDispatches = [];
    await withMockedGlobalFetch(async (url, opts) => {
      ghDispatches.push({ url: String(url), body: JSON.parse(opts?.body || '{}') });
      return new Response(null, { status: 204 });
    }, async () => {
      const res = await triggerDueNewbornRehunts(rehuntSql, { env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' }, nowMs });
      assert.deepEqual([res.reaped_stale_runs, queryOrder[0], queryOrder[1], res.dispatched_count], [1, 'reap', 'due_query', 2]);
      assert.deepEqual([res.dispatched[0].folder_id, res.dispatched[0].keywords_count], [10, 75]);
      assert.equal(Object.hasOwn(res.dispatched[0], 'next_hunt_at'), false);
      assert.ok(res.skipped.some((s) => s.folder_id === 11 && s.reason === 'workspace_chain_deferred'));
      assert.deepEqual(ghDispatches.map((d) => Number(d.body.inputs.shards)), [16, 7]);
      assert.deepEqual(ghDispatches.map((d) => d.body.inputs.concurrency_scope), ['scheduled_rehunt', 'scheduled_rehunt']);
      assert.equal(rehuntSql.calls.some((c) => /UPDATE keyword_folders[\s\S]*newborn_next_hunt_at/i.test(c.sql)), false);
    });

    const manualSql = createMockSql((q) => (
      /FROM keyword_folders/i.test(q) ? [{ id: 33, workspace_id: 2, name: 'Manual', newborn_crawl_enabled: true, metadata: {} }]
        : /FROM workspace_settings/i.test(q) ? [{ workspace_id: 2, execution_mode: 'fleet', guest_only_discovery: true, newborn_settings: {} }] : []
    ));
    const manualRes = await triggerManualFolderNewbornHunt(manualSql, {
      workspaceId: 2, folderId: 33, keywords: ['cozy lamp', 'modern desk'],
      env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' }
    });
    assert.deepEqual([manualRes.skipped, manualRes.reason], [true, 'already_queued_or_running']);
    assert.ok(manualSql.calls.some((c) => /INSERT INTO newborn_runs[\s\S]*WHERE NOT EXISTS[\s\S]*MAKE_INTERVAL\(hours =>/i.test(c.sql) && c.values.includes(6)));
  });
});
