/**
 * tests/222-pr-b-round2-remediations.test.mjs
 *
 * Permanent Deterministic Round-2 Red-Team Regression Suite for PR #51 (PR-B) (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  222.1 [P1-1] Pausing/disabling a healthy cookie mid-run triggers 0 wire hits, 0 `cookie_health='expired'`
 *        writes, preserves `slot.expired=false` for instant re-enable recovery, and cleanly rotates to healthy
 *        siblings across both Phase 1A SERP and Stage 7 `NewbornCookieRouter`.
 *  222.2 [P1-2] Mid-sleep cooldown extension by a sibling shard (concurrency=2 & solo-wake DB poll) never
 *        misclassifies an eligible cooling slot as `degradedToGuest / cookie_unhealthy / 412`, preventing
 *        permanent Stage 7 Auth shutdown while preserving `cookie_unhealthy` on true expiry and `503` on breaker trips.
 *  222.3 [P2-1] Step 4 `runLiveReadOnlyVerification` tolerates brief Cloudflare edge propagation lag for
 *        `x-pae-wake-shield-rev` before failing closed on persistent mismatch, with 0 loopback overhead.
 *  222.4 [P2-2] Peer-corroborated inventory shrinkage (`25 -> 10` with stale trailing bookmark + empty Page 2)
 *        commits cleanly so `prior` updates, while uncorroborated/aborted/broken-peer/catastrophic drops stay blocked.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { createShardCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { fetchSerpSearchPages } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { computeDualSerpEvictionThresholds, evaluateSerpSideCompletion, executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { createZoneABurstRunner } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { runLiveReadOnlyVerification } from '../scripts/verify-live-readonly.mjs';
import { createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const mkCookie = (id, extra = {}) => ({
  id, label: `Cookie #${id}`, rawCookie: `_pinterest_sess=prb_r2_${id}_abcdef123456; _auth=1`,
  isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: 0, ...extra
});
const mkPins = (n, startId = 987000000001) => Array.from({ length: n }, (_, i) => ({
  type: 'pin', id: String(startId + i), title: `Pin ${startId + i}`, domain: 'decor.example.com',
  link: `https://decor.example.com/p/${startId + i}`, pinner: { username: 'decor_creator' },
  images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${String(startId + i).padStart(32, '0')}.jpg` } }
}));
const serpJson = (results, bookmark = '-end-', status = 200) => new Response(
  JSON.stringify({ resource_response: { data: { results }, bookmark } }),
  { status, headers: { 'content-type': 'application/json' } }
);
const resetTransport = () => { resetAllPinterestCircuitBreakers(); globalPinterestAimdController.reset(); };

function makeMinimalLiveFetch({ healthResponder }) {
  const mkJson = (obj, status = 200, extraHeaders = {}) => new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json', ...extraHeaders }
  });
  const mkHtml = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const boot = (wid) => `<script id="pae-ssr-bootstrap" type="application/json">{"workspace_id":${wid}}</script><div data-active-workspace-id="${wid}"></div>`;

  return async (url) => {
    const u = new URL(String(url));
    const p = u.pathname;
    if (p === '/api/health') return healthResponder();
    if (p === '/vendor/tailwind.css') return new Response('body{}', { status: 200, headers: { 'content-type': 'text/css' } });
    if (p === '/vendor/alpine.min.js') return new Response('window.Alpine={}', { status: 200, headers: { 'content-type': 'application/javascript' } });
    if (p === '/vendor/pae-icons.svg') return new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    if (p === '/api/workspaces') return mkJson({ success: true, workspaces: [{ id: 1, name: 'Default', slug: 'default', is_default: true }] });
    if (p === '/api/workspaces/settings') return mkJson({ success: true, workspace_id: 1, settings: { min_repin_count: 1500, default_serp_top_n: 25 }, zone_a_guard: { parallel_mode: true } });
    if (p === '/api/workspaces/cookies') return mkJson({ success: true, workspace_id: 1, has_cookie: false, preview: '', zone_routing_mode: 'guest_zero_cookie_fallback', cookies: [] });
    if (p === '/api/pulse/24h' || p === '/api/pulse/3d') return mkJson({ success: true, breakout_pins: [] });
    if (/^\/api\/pulse\//.test(p)) return mkJson({ success: false, error: 'INVALID_WINDOW' }, 400);
    if (p === '/api/newborn/launchpad') return mkJson({ success: true, trends: [] });
    if (p === '/api/domains') return mkJson({ success: true, workspace_id: 1, domains: [], total_domains: 0, external_ranked_total: 0 });
    if (p === '/api/domains/enrich-status' || p === '/api/domains/ads-status') return mkJson({ success: true, status: 'idle' });
    if (p === '/api/creators') return mkJson({ success: true, overview: { pins_tracked: 0, combined_reach: 0, total_impressions: 0 }, competitors: [] });
    if (p === '/api/watchlist') return mkJson({ success: true, items: [] });
    if (p === '/api/folders') return mkJson({ success: true, workspace_id: 1, folders: [] });
    if (p === '/api/newborn/candidates') return u.searchParams.get('folder_id') === '5.5' ? mkJson({ success: false }, 400) : mkJson({ success: true, candidates: [] });
    if (p === '/api/keywords') return mkJson({ success: true, keywords: [] });
    if (p === '/pulse' || p === '/pins/123456789012' || p.endsWith('/inbox')) return mkJson({ error: 'Not Found' }, 404);
    if (p === '/radar') return mkHtml(`<html>${boot(1)}<h1>Rising Pins Studio</h1><span>24h</span><span>3d</span></html>`);
    if (p === '/discover') return mkHtml(`<html>${boot(1)}<h1>Workspace Defaults</h1></html>`);
    if (p === '/domains') return mkHtml(`<html>${boot(1)}<div class="kpi-card"></div><div class="kpi-card"></div><div class="kpi-card"></div><div class="kpi-card"></div><table><thead><tr><th>1</th><th>2</th><th>3</th><th>4</th><th>5</th></tr></thead></table></html>`);
    if (p === '/creators') return mkHtml(`<html>${boot(1)}Creators Radar All Creators 24h Surges Watchlisted</html>`);
    if (p === '/campaigns' || p.startsWith('/campaigns/')) return mkHtml(`<html>${boot(1)}Campaign Directory Cluster Velocity Rollup href="/campaigns/1/settings" /settings</html>`);
    if (p.startsWith('/pin/')) return mkHtml(`<html>${boot(1)}Pin Dossier</html>`);
    return mkHtml(`<html>${boot(1)}OK</html>`);
  };
}

describe('222.1 [P1-1] Mid-Run Disabled Cookie Preserves Vault State & Rotates Cleanly', () => {
  it('incurs 0 wire hits & 0 expired DB writes when K=1 cookie is paused mid-run, recovers on re-enable, and rotates cleanly on K=2 & Stage 7', async () => {
    resetTransport();
    try {
      const dbRows = new Map([
        [101, { id: 101, cookie_health: 'valid', cookie_checked_at: '2026-12-25T00:00:00Z', auth_cooldown_until: null, is_enabled: true }]
      ]);
      const expiredWrites = [];
      const sql = createMockSql((q, vals) => {
        if (/SELECT id, cookie_health/i.test(q)) return [...dbRows.values()].map((r) => ({ ...r }));
        if (/cookie_health\s*=\s*'expired'/i.test(q)) { expiredWrites.push(vals); return [{ cookie_checked_at: new Date().toISOString() }]; }
        return [];
      });

      // 1a. K=1 operator disables Cookie #101 after selection, before Page 1 transmits
      const k1 = createShardCookiePoolSession({ sql, workspaceId: 2, cookies: [mkCookie(101)], shardIndex: 0 });
      const wrappedK1 = Object.create(k1);
      wrappedK1.runWithCookieFailover = (fn, opts) => k1.runWithCookieFailover(async (sel) => {
        dbRows.get(101).is_enabled = false;
        await k1.refreshPoolHealth({ force: true });
        return fn(sel);
      }, opts);

      let wireHits = 0;
      await withMockedGlobalFetch(async () => { wireHits += 1; return serpJson(mkPins(25), '-end-'); }, async () => {
        const out = await executeDualSerpPasses(sql, {
          workspaceId: 2, keywordId: 11, keywordText: 'oak', query: 'oak', rawCookie: '',
          targetCount: 25, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true,
          ignoredPinSet: new Set(), skipGuestPass: true, poolSession: wrappedK1, shardIndex: 0
        });
        assert.deepEqual(
          [wireHits, expiredWrites.length, out.authPassSucceeded, out.authFetchRes.authLocalBlocked, out.authFetchRes.authExpired, k1.getSlotById(101).expired, k1.getSlotById(101).expiredPersisted],
          [0, 0, false, true, false, false, false]
        );
      });

      // Operator re-enables Cookie #101 -> immediate recovery without re-probing (cookie_checked_at unchanged)
      dbRows.get(101).is_enabled = true;
      await k1.refreshPoolHealth({ force: true });
      const reEnabled = await k1.selectActiveCookie({ allowSleepWhenAllCooling: false });
      assert.deepEqual([reEnabled.ok, reEnabled.cookieId, k1.getSlotById(101).isEnabled, k1.getSlotById(101).expired], [true, 101, true, false]);

      // 1b. K=2 Cookie #101 disabled mid-pagination (between P1 & P2) -> 0 expired writes, clean failover to #202
      dbRows.set(202, { id: 202, cookie_health: 'valid', cookie_checked_at: '2026-12-25T00:00:00Z', auth_cooldown_until: null, is_enabled: true });
      const k2 = createShardCookiePoolSession({ sql, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)], shardIndex: 0 });
      const hitsByCookie = { 101: 0, 202: 0 };
      await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (ck.includes('prb_r2_101')) {
          hitsByCookie[101] += 1;
          dbRows.get(101).is_enabled = false;
          await k2.refreshPoolHealth({ force: true });
          return serpJson(mkPins(12, 987100000001), 'bm_p2');
        }
        hitsByCookie[202] += 1;
        return serpJson(mkPins(25, 987200000001), '-end-');
      }, async () => {
        const out = await executeDualSerpPasses(sql, {
          workspaceId: 2, keywordId: 12, keywordText: 'walnut', query: 'walnut', rawCookie: '',
          targetCount: 25, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true,
          ignoredPinSet: new Set(), skipGuestPass: true, poolSession: k2, shardIndex: 0
        });
        assert.deepEqual(
          [out.authPassSucceeded, out.authFetchRes.cookieId, out.authFetchRes.organicPinsCollected, hitsByCookie, expiredWrites.length, k2.getSlotById(101).expired],
          [true, 202, 25, { 101: 1, 202: 1 }, 0, false]
        );
      });

      // 1c. Concurrent single wire 412 while cookie was concurrently disabled -> 0 expired writes
      dbRows.get(101).is_enabled = true;
      const k1Race = createShardCookiePoolSession({ sql, workspaceId: 2, cookies: [mkCookie(101)], shardIndex: 0 });
      await withMockedGlobalFetch(async () => {
        dbRows.get(101).is_enabled = false;
        await k1Race.refreshPoolHealth({ force: true });
        return new Response('412', { status: 412 });
      }, async () => {
        const res = await fetchSerpSearchPages({
          query: 'race412', rawCookie: mkCookie(101).rawCookie, mode: 'auth', workspaceId: 2, cookieId: 101,
          authHooks: k1Race.getPrimaryAuthHooks()
        });
        assert.deepEqual([res.authExpired, res.authLocalBlocked, res.authLocalBlockReason, expiredWrites.length, k1Race.getSlotById(101).expired], [false, true, 'COOKIE_DISABLED', 0, false]);
      });

      // 1d. Stage 7 NewbornCookieRouter K=2 rotates cleanly to Cookie #202 when Cookie #101 is disabled mid-run
      dbRows.get(101).is_enabled = true;
      const stg7Pool = createShardCookiePoolSession({ sql, workspaceId: 2, cookies: [mkCookie(101), mkCookie(202)], shardIndex: 0, guardTtlMs: 1000 });
      const stg7Hits = { 101: 0, 202: 0 };
      const router = new NewbornCookieRouter({
        sql, workspaceId: 2, poolSession: stg7Pool,
        fetchImpl: async (_u, init = {}) => {
          const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
          if (ck.includes('prb_r2_101')) stg7Hits[101] += 1;
          else if (ck.includes('prb_r2_202')) stg7Hits[202] += 1;
          return okJson({ resource_response: { data: [] } });
        }
      });
      // Disable Cookie #101 after selectActiveCookie picks it, right before pinterestRequestJson's beforeAuthRequest
      const origFailover = stg7Pool.runWithCookieFailover.bind(stg7Pool);
      let disabledOnce = false;
      stg7Pool.runWithCookieFailover = (fn, opts) => origFailover(async (sel) => {
        if (!disabledOnce && sel.cookieId === 101) {
          disabledOnce = true;
          dbRows.get(101).is_enabled = false;
          await stg7Pool.refreshPoolHealth({ force: true });
        }
        return fn(sel);
      }, opts);
      const stg7Res = await router.requestJson('https://www.pinterest.com/resource/RelatedPinFeedResource/get/', { endpointKey: 'related_pin_feed' });
      assert.deepEqual([stg7Res.ok, stg7Res.usedAuthCookie, stg7Hits, expiredWrites.length, stg7Pool.getSlotById(101).expired], [true, true, { 101: 0, 202: 1 }, 0, false]);
    } finally { resetTransport(); }
  });
});

describe('222.2 [P1-2] Mid-Sleep Sibling Cooldown Extension Never Triggers Permanent Auth Shutdown', () => {
  it('classifies extended cooldown as cooldown_active (429) on concurrency=2 & solo-wake DB poll, keeping Stage 7 Auth alive', async () => {
    resetTransport();
    try {
      // 2a. K=1, M=4, concurrency=2: Shard A sleeps 180s; Sibling Shard B writes 360s to DB at T+20s
      const T = Date.UTC(2026, 11, 26, 1, 30, 0);
      const clock = { now: T };
      let dbCd = new Date(T + 180_000).toISOString();
      let dbHealth = 'valid';
      let releaseSleep;
      const sleepGate = new Promise((r) => { releaseSleep = r; });
      const sleepImpl = async (ms) => { await sleepGate; clock.now += ms; };
      const sql = createMockSql((q) => (/SELECT id, cookie_health/i.test(q)
        ? [{ id: 101, cookie_health: dbHealth, cookie_checked_at: null, auth_cooldown_until: dbCd, is_enabled: true }]
        : []));

      const sess = createShardCookiePoolSession({
        sql, workspaceId: 2, cookies: [mkCookie(101, { authCooldownUntilMs: T + 180_000 })],
        shardIndex: 2, sleepImpl, fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
        nowFn: () => clock.now, randomFn: () => 0
      });
      let fnCalls = 0;
      const pA = sess.runWithCookieFailover(async () => { fnCalls += 1; return { failover: false }; }, { allowSleepWhenAllCooling: true });
      await new Promise((r) => setTimeout(r, 10));
      clock.now += 20_000;
      dbCd = new Date(T + 20_000 + 360_000).toISOString(); // Sibling shard persists escalated 360s cooldown
      const pB = sess.runWithCookieFailover(async () => { fnCalls += 1; return { failover: false }; }, { allowSleepWhenAllCooling: true });
      await new Promise((r) => setTimeout(r, 10));
      releaseSleep();
      const [resA, resB] = await Promise.all([pA, pB]);
      assert.deepEqual(
        [resA.ok, resA.degradedToGuest, resA.allCooling, resA.reason, resA.status],
        [false, false, true, 'cooldown_active', 429]
      );
      assert.deepEqual(
        [resB.ok, resB.degradedToGuest, resB.allCooling, resB.reason, resB.status],
        [false, false, true, 'cooldown_active', 429]
      );
      assert.deepEqual([fnCalls, sess.cumulativeCooldownWaitMs], [0, 181_000]);

      // 2b. Solo-worker wake refreshes DB after 180s sleep (>15s TTL), sees sibling's 360s extension, then resumes on next call
      const soloClock = { now: T };
      let soloDbCd = new Date(T + 180_000).toISOString();
      const soloSql = createMockSql((q) => (/SELECT id, cookie_health/i.test(q)
        ? [{ id: 101, cookie_health: 'valid', cookie_checked_at: null, auth_cooldown_until: soloDbCd, is_enabled: true }]
        : []));
      let sleepCount = 0;
      const soloSess = createShardCookiePoolSession({
        sql: soloSql, workspaceId: 2, cookies: [mkCookie(101, { authCooldownUntilMs: T + 180_000 })],
        shardIndex: 0, fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
        nowFn: () => soloClock.now, randomFn: () => 0,
        sleepImpl: async (ms) => {
          sleepCount += 1;
          if (sleepCount === 1) soloDbCd = new Date(T + 380_000).toISOString();
          soloClock.now += ms;
        }
      });
      const wake1 = await soloSess.selectActiveCookie({ allowSleepWhenAllCooling: true });
      assert.deepEqual([wake1.ok, wake1.degradedToGuest, wake1.allCooling, wake1.reason, wake1.status, wake1.waitMs], [false, false, true, 'cooldown_active', 429, 200_000]);
      // Next call sleeps remaining 200s (total 380s <= 600s) and resumes Auth cleanly!
      const wake2 = await soloSess.selectActiveCookie({ allowSleepWhenAllCooling: true });
      assert.deepEqual([wake2.ok, wake2.cookieId, soloSess.cumulativeCooldownWaitMs], [true, 101, 380_000]);

      // 2c. Stage 7 harvester-surfaces-helpers + NewbornCookieRouter do NOT permanently disable Auth on extended cooldown
      const stgClock = { now: T };
      let stgDbCd = new Date(T + 180_000).toISOString();
      const stgSql = createMockSql((q) => (/SELECT id, cookie_health/i.test(q)
        ? [{ id: 101, cookie_health: 'valid', cookie_checked_at: null, auth_cooldown_until: stgDbCd, is_enabled: true }]
        : []));
      let stgSleeps = 0;
      const stgPool = createShardCookiePoolSession({
        sql: stgSql, workspaceId: 2, cookies: [mkCookie(101, { authCooldownUntilMs: T + 180_000 })],
        shardIndex: 0, fleetPacing: { enabled: true, activeShards: 4, safeRpsPerCookie: 2.0 },
        nowFn: () => stgClock.now, randomFn: () => 0,
        sleepImpl: async (ms) => {
          stgSleeps += 1;
          if (stgSleeps === 1) stgDbCd = new Date(T + 380_000).toISOString();
          stgClock.now += ms;
        }
      });
      const stgRouter = new NewbornCookieRouter({
        sql: stgSql, workspaceId: 2, poolSession: stgPool,
        fetchImpl: async () => okJson({ resource_response: { data: [] } })
      });
      const diag = {};
      const { runZoneABurst, isZoneADisabled } = createZoneABurstRunner({ sql: stgSql, wid: 2, router: stgRouter, surfaceDiagnostics: diag });

      // Burst 1: cooldown extended mid-sleep -> falls back to Guest once, NEVER latches zoneAPermanentlyDisabledReason
      const burst1Auth = await runZoneABurst(async (r) => r.canUseAuthSession);
      assert.deepEqual([burst1Auth, isZoneADisabled(), diag.auth_guard_fallback, stgRouter.canUseAuthSession, stgPool.getSlotById(101).expired], [false, false, 'cooldown_active', true, false]);
      // Burst 2: sleeps remaining 200s -> Auth resumes cleanly!
      const burst2Auth = await runZoneABurst(async (r) => {
        const res = await r.requestJson('https://www.pinterest.com/resource/RelatedPinFeedResource/get/', { endpointKey: 'related_pin_feed' });
        return { auth: r.canUseAuthSession, ok: res.ok, usedAuthCookie: res.usedAuthCookie };
      });
      assert.deepEqual(burst2Auth, { auth: true, ok: true, usedAuthCookie: true });

      // 2d. Contrast: true mid-sleep expiry STILL reports cookie_unhealthy (412), and mid-sleep breaker trip reports 503
      const expClock = { now: T };
      const expSess = createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: [mkCookie(101, { authCooldownUntilMs: T + 60_000 })],
        nowFn: () => expClock.now, sleepImpl: async (ms) => { expClock.now += ms; expSess.getSlotById(101).expired = true; }
      });
      const expOut = await expSess.selectActiveCookie({ allowSleepWhenAllCooling: true });
      assert.deepEqual([expOut.ok, expOut.degradedToGuest, expOut.reason, expOut.status], [false, true, 'cookie_unhealthy', 412]);

      const cbClock = { now: T };
      const cbSess = createShardCookiePoolSession({
        sql: null, workspaceId: 2, cookies: [mkCookie(101, { authCooldownUntilMs: T + 60_000 })],
        nowFn: () => cbClock.now,
        sleepImpl: async (ms) => { cbClock.now += ms; cbSess.getSlotById(101).circuitBreaker.trip('HTTP 503 outage', cbClock.now); }
      });
      const cbOut = await cbSess.selectActiveCookie({ allowSleepWhenAllCooling: true });
      assert.deepEqual([cbOut.ok, cbOut.degradedToGuest, cbOut.circuitBreakerOpen, cbOut.reason, cbOut.status], [false, false, true, 'circuit_breaker_open', 503]);
    } finally { resetTransport(); }
  });
});

describe('222.3 [P2-1] Step 4 Verifier Tolerates Post-Deploy Cloudflare Edge Propagation Lag', () => {
  it('retries transient x-pae-wake-shield-rev mismatch/missing header, fails closed if persistent, and adds 0 loopback retries', async () => {
    const revCheckName = 'Cloudflare Wake-Shield Edge Protocol Revision (x-pae-wake-shield-rev)';
    const mkHealth = (headers) => new Response(JSON.stringify({ status: 'healthy', commit: 'abcdef1' }), {
      status: 200, headers: { 'content-type': 'application/json', ...headers }
    });

    const getHealthPass = (rep) => rep.checks.find((c) => c.name === 'GET /api/health')?.pass;
    const getRevCheck = (rep) => rep.checks.find((c) => c.name === revCheckName);

    // 3a. Transient old rev (2026-04-ws-v2) for 2 probes, then 2026-12-ws-v3 on probe 3 -> PASSES with exact backoff
    let callsA = 0;
    const sleepsA = [];
    const repA = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_r2_222', EXPECTED_SHA: 'abcdef1' },
      {
        fetchImpl: makeMinimalLiveFetch({
          healthResponder: () => (++callsA <= 2
            ? mkHealth({ 'cf-ray': `90lag${callsA}-CDG`, 'x-pae-wake-shield-rev': '2026-04-ws-v2' })
            : mkHealth({ 'cf-ray': '90ok3-CDG', 'x-pae-wake-shield-rev': '2026-12-ws-v3' }))
        }),
        sleepImpl: async (ms) => { sleepsA.push(ms); }
      }
    );
    assert.deepEqual([callsA, sleepsA, getHealthPass(repA), getRevCheck(repA)?.pass], [3, [5000, 5000], true, true]);

    // 3b. Transient missing rev header on probe 1 -> recovers on probe 2
    let callsB = 0;
    const sleepsB = [];
    const repB = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_r2_222', EXPECTED_SHA: 'abcdef1' },
      {
        fetchImpl: makeMinimalLiveFetch({
          healthResponder: () => (++callsB === 1
            ? mkHealth({ 'cf-ray': '90miss1-FRA' })
            : mkHealth({ 'cf-ray': '90ok2-FRA', 'x-pae-wake-shield-rev': '2026-12-ws-v3' }))
        }),
        sleepImpl: async (ms) => { sleepsB.push(ms); }
      }
    );
    assert.deepEqual([callsB, sleepsB, getHealthPass(repB), getRevCheck(repB)?.pass], [2, [5000], true, true]);

    // 3c. Persistent mismatch exhausts all 6 retries (7 probes) and FAILS CLOSED
    let callsC = 0;
    const sleepsC = [];
    const repC = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'sec_r2_222', EXPECTED_SHA: 'abcdef1' },
      {
        fetchImpl: makeMinimalLiveFetch({
          healthResponder: () => { callsC += 1; return mkHealth({ 'cf-ray': '90stuck-CDG', 'x-pae-wake-shield-rev': '2026-04-ws-v2' }); }
        }),
        sleepImpl: async (ms) => { sleepsC.push(ms); }
      }
    );
    const failRev = getRevCheck(repC);
    assert.deepEqual([callsC, sleepsC.length, repC.allPassed, failRev?.pass], [7, 6, false, false]);
    assert.match(String(failRev?.detail || ''), /2026-04-ws-v2/);

    // 3d. Direct loopback (no cf-ray / no rev) -> 1 probe, 0 retries, 0 sleeps
    let callsD = 0;
    const sleepsD = [];
    const repD = await runLiveReadOnlyVerification(
      { APP_PUBLIC_URL: 'http://127.0.0.1:3000', API_SECRET_KEY: 'sec_r2_222', EXPECTED_SHA: 'abcdef1' },
      {
        fetchImpl: makeMinimalLiveFetch({ healthResponder: () => { callsD += 1; return mkHealth({}); } }),
        sleepImpl: async (ms) => { sleepsD.push(ms); }
      }
    );
    assert.deepEqual([callsD, sleepsD.length, getHealthPass(repD), getRevCheck(repD)], [1, 0, true, undefined]);
  });
});

describe('222.4 [P2-2] Peer-Corroborated Inventory Shrinkage Commits While Soft-Blocks Stay Protected', () => {
  it('commits peer-corroborated 25->10 shrinkage (and Day-2 10->6) while blocking uncorroborated, broken-peer, HTTP-aborted & catastrophic drops', async () => {
    resetTransport();
    try {
      const th25 = computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 25, priorGuestCount: 25 });
      const base25 = {
        passSucceeded: true, organicCount: 10, maxObservedRank: 10, effectiveTarget: 25,
        priorCount: 25, expectedCount: th25.expectedCount, minRequiredForEviction: th25.minRequiredForEviction,
        hasMore: false, paginationAbortedByHttp: false, emptyPageOnContinuation: true, promotedObservedCount: 0
      };

      // 4a. Peer-corroborated 25 -> 10 shrinkage commits cleanly (exact match & +-2 variance)
      for (const peer of [8, 10, 12]) {
        const ev = evaluateSerpSideCompletion({ ...base25, peerOrganicCount: peer });
        assert.deepEqual([ev.canCommit, ev.isSuspectedIncomplete, ev.effectiveMinRequired], [true, false, 10], `peer=${peer} should corroborate shrinkage`);
      }

      // 4b. Day-2 follow-up shrinkage (prior=10 -> 6, peer=6) also commits cleanly
      const th10 = computeDualSerpEvictionThresholds({ effectiveTarget: 25, priorActiveCount: 10, priorGuestCount: 10 });
      const evDay2 = evaluateSerpSideCompletion({
        passSucceeded: true, organicCount: 6, maxObservedRank: 6, effectiveTarget: 25,
        priorCount: 10, expectedCount: th10.expectedCount, minRequiredForEviction: th10.minRequiredForEviction,
        hasMore: false, emptyPageOnContinuation: true, peerOrganicCount: 6
      });
      assert.deepEqual([evDay2.canCommit, evDay2.isSuspectedIncomplete], [true, false]);

      // 4c. Non-corroborated drops MUST stay blocked (peer=25 soft-block, peer=null skipped, peer=2 broken, peer=14 gap>2)
      for (const [label, peer] of [['auth-only soft-block', 25], ['missing peer', null], ['broken 2-pin peer', 2], ['peer gap > 2', 14]]) {
        const ev = evaluateSerpSideCompletion({ ...base25, peerOrganicCount: peer });
        assert.deepEqual([ev.canCommit, ev.isSuspectedIncomplete, ev.cutoffTruncated], [false, true, true], `${label} must stay blocked`);
      }

      // 4d. Catastrophic single-day 25 -> 6 drop stays blocked by 40% endOfFeedMin even when peer also sees 6
      const evCat = evaluateSerpSideCompletion({ ...base25, organicCount: 6, maxObservedRank: 6, peerOrganicCount: 6 });
      assert.deepEqual([evCat.canCommit, evCat.isSuspectedIncomplete], [false, true]);

      // 4e. End-to-end crawlKeywordSERP: prior=25 shrinks to 10 (Auth + Guest both stale bookmark + P2 []) -> commits ok & updates prior!
      const prior25 = Array.from({ length: 25 }, (_, i) => ({
        pin_id: String(987500000001 + i), rank_position: i + 1, prev_rank_position: i + 1,
        guest_rank_position: i + 1, prev_guest_rank_position: i + 1, guest_seen_count: 1,
        crawled_at: '2026-12-24T00:00:00Z', auth_last_seen_at: '2026-12-24T00:00:00Z', first_seen_at: '2026-12-20T00:00:00Z',
        save_count: 200, repin_count: 40, comment_count: 1, is_deep_hydrated: true, title: `Prior #${i + 1}`,
        domain: 'decor.example.com', visual_annotations: ['Chair'], metadata: {}
      }));
      const buildCrawlSql = () => createMockSql((q) => {
        if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 88, keyword: 'niche chair', category: 'Home', target_pin_count: 25, has_any_campaign_folder: true, metadata: {} }];
        if (/crawl_lease_token/i.test(q) && /RETURNING/i.test(q)) return [{ id: 88 }];
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25, extraction_targets: {} }];
        if (/FROM keyword_serp_positions ksp[\s\S]*JOIN universal_master_pins/i.test(q)) return prior25;
        return [];
      });

      const pins10 = mkPins(10, 987500000001);
      const shrinkSql = buildCrawlSql();
      let aPg = 0, gPg = 0;
      const shrinkOut = await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (!ck) return ++gPg === 1 ? serpJson(pins10, 'stale_bm') : serpJson([], '-end-');
        return ++aPg === 1 ? serpJson(pins10, 'stale_bm') : serpJson([], '-end-');
      }, () => crawlKeywordSERP(shrinkSql, 88, {
        workspaceId: 2, force: true, skip_top_enrich: true, cookie: mkCookie(101).rawCookie, cookieSource: 'override'
      }));
      const shrinkWk = shrinkSql.calls.find((c) => /UPDATE workspace_keywords SET[\s\S]*last_crawl_status =/i.test(c.sql));
      assert.deepEqual([shrinkOut.success, Boolean(shrinkOut.incomplete), shrinkWk?.values[6]], [true, false, 'ok']);
      assert.ok(shrinkWk?.values[4], 'last_auth_crawled_at must stamp on corroborated shrinkage commit');

      // 4f. End-to-end negative: Guest Page-2 HTTP 503 abort at 10 pins MUST NOT corroborate Auth empty Page 2
      const abortSql = buildCrawlSql();
      let aPg2 = 0, gPg2 = 0;
      const abortOut = await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (!ck) return ++gPg2 === 1 ? serpJson(pins10, 'bm_g2') : new Response('err', { status: 503 });
        return ++aPg2 === 1 ? serpJson(pins10, 'stale_bm') : serpJson([], '-end-');
      }, () => crawlKeywordSERP(abortSql, 88, {
        workspaceId: 2, force: true, skip_top_enrich: true, cookie: mkCookie(101).rawCookie, cookieSource: 'override'
      }));
      const abortWk = abortSql.calls.find((c) => /UPDATE workspace_keywords SET[\s\S]*last_crawl_status =/i.test(c.sql));
      assert.deepEqual([abortOut.success, abortOut.incomplete, abortWk?.values[4], abortWk?.values[6]], [true, true, null, 'partial']);
    } finally { resetTransport(); }
  });
});
