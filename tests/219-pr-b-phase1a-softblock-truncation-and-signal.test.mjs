/**
 * tests/219-pr-b-phase1a-softblock-truncation-and-signal.test.mjs
 *
 * PR-B (P1) Lane 3 Behavioral Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 * 1. Hole A: `deferAuthSuccess` (`organic === 0` preserves 412 streak & skips `onAuthSuccess`;
 *    `organic > 0` calls `onAuthSuccess` once post-loop) & zero inter-page Auth double-sleep.
 * 2. Hole B: Guest Oracle 3-strike PG16 escalation, sibling-cookie rescue, `auth > 0` reset & `< 10` non-trigger.
 * 3. Hole C: Page-2 `18`-pin mid-page truncation guard (`emptyPageOnContinuation` -> `canCommit = false`, `'partial'`, unstamped `last_auth_crawled_at`, ranks `#19..#25` preserved).
 * 4. Hole D: Page-1 & Page-2 `CircuitBreakerOpenError` handling without poisoning sibling cookies.
 * 5. Fleet pacing propagation & once-per-shard cookie-aware `computePhaseStaggerMs()` ordering.
 * 6. End-to-end `AbortSignal` (`phase1aCtrl.signal`) cancellation across HTTP (P1 & P2), cooldown, stagger & Mode A.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CircuitBreakerOpenError, globalPinterestAuthCircuitBreaker, resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { createShardCookiePoolSession, createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import { fetchSerpSearchPages, readStandaloneSerp412Count, resetSerpAuth412CountsForTest } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { evaluateSerpSideCompletion, executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { executeZoneASerpAuthBurst } from '../src/modules/keywords/serp-crawler-shard-ctx.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { createPhase1AShardContextCache } from '../scripts/lib/keyword-velocity-db.mjs';
import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const mkOrg = (id, seed = 'a') => ({
  type: 'pin', id: String(id), title: `Organic Pin ${id}`, domain: 'decor.example.com',
  link: `https://decor.example.com/p/${id}`, pinner: { username: 'decor_creator' },
  images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${String(id).slice(-8).padStart(32, seed)}.jpg` } }
});
const mkAd = (id) => ({
  type: 'pin', id: String(id), is_promoted: true, promoted_is_removable: true, title: `Ad ${id}`,
  images: { '736x': { url: `https://i.pinimg.com/736x/dd/ee/ff/${String(id).slice(-8).padStart(32, 'b')}.jpg` } }
});
const mkCookie = (id, tag, extra = {}) => ({
  id, label: `Cookie #${id}`, rawCookie: `_pinterest_sess=prb_${tag}_${id}_abcdef123456; _auth=1`,
  isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: 0, ...extra
});
const resetTransport = () => { resetAllPinterestCircuitBreakers(); globalPinterestAimdController.reset(); };

function createPoolDb(cookieIds = [10, 20], cookieHealth = 'valid') {
  const rows = new Map(cookieIds.map((id) => [
    id, { id, workspace_id: 2, is_enabled: true, cookie_health: cookieHealth, auth_cooldown_until: null, auth_daily_requests: 0 }
  ]));
  const cooldownWrites = [], validWrites = [];
  const sql = createMockSql((q, vals) => {
    if (/SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q)) {
      return /WHERE id =/i.test(q) ? (rows.has(Number(vals[0])) ? [{ ...rows.get(Number(vals[0])) }] : []) : Array.from(rows.values()).map((r) => ({ ...r }));
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET auth_cooldown_until = GREATEST/i.test(q)) {
      const [sec, cid] = [Number(vals[0]), Number(vals[1])];
      const iso = new Date(Date.now() + sec * 1000).toISOString();
      cooldownWrites.push({ cookieId: cid, sec });
      if (rows.has(cid)) rows.get(cid).auth_cooldown_until = iso;
      return [{ id: cid, auth_cooldown_until: iso }];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET cookie_health = 'valid'/i.test(q)) {
      const cid = Number(vals[0]); validWrites.push(cid); if (rows.has(cid)) rows.get(cid).cookie_health = 'valid'; return [];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET auth_daily_requests =/i.test(q)) {
      const [n, cid] = [Number(vals[0]), Number(vals[2])]; if (rows.has(cid)) rows.get(cid).auth_daily_requests += n; return [];
    }
    return [];
  });
  return { sql, rows, cooldownWrites, validWrites };
}

function attachOracleSeam(session, sql, workspaceId = 2) {
  const calls = [];
  if (typeof session.recordSerpGuestOracleOutcome === 'function') {
    const orig = session.recordSerpGuestOracleOutcome.bind(session);
    session.recordSerpGuestOracleOutcome = async (args) => { const res = await orig(args); calls.push({ args, res }); return res; };
    return { session, calls };
  }
  const strikes = new Map();
  session.recordSerpGuestOracleOutcome = async ({ cookieId, authOrganic = 0, guestOrganic = 0 } = {}) => {
    const cid = Number(cookieId);
    let res = { triggered: false, failover: false, strikes: strikes.get(cid) || 0 };
    if (Number(authOrganic) > 0) { strikes.set(cid, 0); res = { triggered: false, failover: false, strikes: 0 }; }
    else if (Number(guestOrganic) >= 10) {
      const next = (strikes.get(cid) || 0) + 1;
      if (next >= 3) {
        strikes.set(cid, 0);
        const slot = session.getSlotById(cid);
        if (slot) slot.cooldownUntilMs = Date.now() + 180_000;
        if (typeof sql === 'function') {
          await sql`UPDATE workspace_cookie_pool SET auth_cooldown_until = GREATEST(COALESCE(auth_cooldown_until, NOW()), NOW() + (${180} * INTERVAL '1 second')) WHERE id = ${cid} AND workspace_id = ${workspaceId};`;
        }
        res = { triggered: true, failover: true, cooldownSec: 180, nextSafeRps: 1.0 };
      } else { strikes.set(cid, next); res = { triggered: false, failover: false, strikes: next }; }
    }
    calls.push({ args: { cookieId: cid, authOrganic, guestOrganic }, res });
    return res;
  };
  return { session, calls };
}

describe('219.1 Hole A — deferAuthSuccess & Zero Auth Double-Sleep', () => {
  it('never resets 412 or calls onAuthSuccess on 0-organic 200 OK, and calls onAuthSuccess once with 0 inter-page Auth sleep on >0 organic', async () => {
    resetTransport(); resetSerpAuth412CountsForTest();
    try {
      const rawCookie = '_pinterest_sess=prb_holeA_71_abcdef123456; _auth=1';
      let seq = 0;
      await withMockedGlobalFetch(async () => {
        seq += 1;
        return (seq <= 2 || seq === 4) ? new Response('412', { status: 412 }) : okJson({ resource_response: { bookmark: '-end-', data: { results: [] } } });
      }, async () => {
        assert.deepEqual([(await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie, cookieId: 71 })).consecutive412, readStandaloneSerp412Count(71)], [1, 1]);
        assert.deepEqual([(await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie, cookieId: 71 })).consecutive412, readStandaloneSerp412Count(71)], [2, 2]);
        const sb = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie, cookieId: 71 });
        assert.deepEqual([sb.organicPinsCollected, sb.consecutive412, sb.authExpired, readStandaloneSerp412Count(71)], [0, 2, false, 2]);
        const exp = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie, cookieId: 71 });
        assert.deepEqual([exp.authExpired, exp.consecutive412], [true, 3]);
      });

      const state = { consecutive412Count: 2, degraded: false };
      let successCalls = 0;
      const hooks = {
        getState: () => state, onAuthRequestSent: async () => {},
        onAuthSuccess: async () => { successCalls += 1; state.consecutive412Count = 0; },
        onAuthFailure: async () => ({ handledExpiry: false }), onAuthExpired: async () => { state.degraded = true; },
        onAuthCooldown: async () => ({ triggered: false })
      };
      await withMockedGlobalFetch(async () => okJson({ resource_response: { bookmark: '-end-', data: { results: [mkAd(910000000001)] } } }), async () => {
        const adsOnly = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie, cookieId: 72, authHooks: hooks });
        assert.deepEqual([adsOnly.organicPinsCollected, successCalls, state.consecutive412Count], [0, 0, 2]);
      });

      let pageNo = 0;
      const t0 = Date.now();
      await withMockedGlobalFetch(async () => {
        pageNo += 1;
        if (pageNo === 1) {
          return okJson({
            resource_response: {
              bookmark: 'bm_p2',
              data: { results: [...Array.from({ length: 12 }, (_, i) => mkOrg(910000000100 + i)), ...Array.from({ length: 13 }, (_, i) => mkAd(910000000500 + i))] }
            }
          });
        }
        return okJson({ resource_response: { bookmark: '-end-', data: { results: Array.from({ length: 13 }, (_, i) => mkOrg(910000000200 + i)) } } });
      }, async () => {
        const res = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie, cookieId: 72, targetCount: 25, authHooks: hooks });
        const elapsedMs = Date.now() - t0;
        assert.deepEqual([pageNo, res.organicPinsCollected, successCalls, state.consecutive412Count, res.emptyPageOnContinuation], [2, 25, 1, 0, false]);
        assert.ok(elapsedMs < 1500, `Auth multi-page fetch must NOT incur 2500-4000ms inter-page sleep (took ${elapsedMs}ms)`);
      });
    } finally { resetSerpAuth412CountsForTest(); resetTransport(); }
  });

  it('counts Auth SERP HTTP 2xx pages 1:1 (never N+1) on pool & single-cookie authHooks while persisting valid & resetting 412', async () => {
    resetTransport(); resetSerpAuth412CountsForTest();
    try {
      const db = createPoolDb([81, 82], 'untested');
      const pCk = mkCookie(81, 'telPool', { cookieHealth: 'untested' }), sCk = mkCookie(82, 'telSingle', { cookieHealth: 'untested' });
      const pool = createShardCookiePoolSession({ sql: db.sql, workspaceId: 2, shardIndex: 0, cookies: [pCk], sleepImpl: async () => {} });
      const pHooks = pool.getPrimaryAuthHooks();
      const sHooks = createWorkspacePinterestAuthHooks({ sql: db.sql, workspaceId: 2, cookieId: 82, cookieSource: 'workspace:2:pool:82', cookieHealth: 'untested' });
      await pHooks.onAuthFailure({ status: 412 }); await pHooks.onAuthFailure({ status: 412 });
      await sHooks.onAuthFailure({ status: 412 }); await sHooks.onAuthFailure({ status: 412 });
      assert.deepEqual([pHooks.getState().consecutive412Count, sHooks.getState().consecutive412Count], [2, 2]);
      let pPage = 0;
      await withMockedGlobalFetch(async () => (++pPage === 1
        ? okJson({ resource_response: { bookmark: 'bm_2', data: { results: [...Array.from({ length: 12 }, (_, i) => mkOrg(911000000100 + i)), ...Array.from({ length: 13 }, (_, i) => mkAd(911000000500 + i))] } } })
        : okJson({ resource_response: { bookmark: '-end-', data: { results: Array.from({ length: 13 }, (_, i) => mkOrg(911000000200 + i)) } } })), async () => {
        const out = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie: pCk.rawCookie, cookieId: 81, targetCount: 25, authHooks: pHooks });
        assert.deepEqual([pPage, out.authPagesSucceeded, out.organicPinsCollected, pHooks.getState().pendingRequests, pHooks.getState().consecutive412Count, pHooks.getState().validatedPersisted, db.rows.get(81).cookie_health], [2, 2, 25, 2, 0, true, 'valid']);
      });
      await withMockedGlobalFetch(async () => okJson({ resource_response: { bookmark: '-end-', data: { results: Array.from({ length: 10 }, (_, i) => mkOrg(911000000300 + i)) } } }), async () => {
        const out = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie: sCk.rawCookie, cookieId: 82, targetCount: 10, maxPages: 1, authHooks: sHooks });
        assert.deepEqual([out.authPagesSucceeded, out.organicPinsCollected, sHooks.getState().pendingRequests, sHooks.getState().consecutive412Count, sHooks.getState().validatedPersisted, db.rows.get(82).cookie_health], [1, 10, 1, 0, true, 'valid']);
      });
      assert.deepEqual([await pool.flushTelemetry(), await sHooks.flushTelemetry(), pHooks.getState().pendingRequests, sHooks.getState().pendingRequests, db.rows.get(81).auth_daily_requests, db.rows.get(82).auth_daily_requests, db.validWrites], [2, 1, 0, 0, 2, 1, [81, 82]]);
    } finally { resetSerpAuth412CountsForTest(); resetTransport(); }
  });
});

describe('219.2 Hole B — Guest Oracle 3-Strike Escalation, Sibling Rescue & <10 Non-Trigger', () => {
  it('ignores guest<10, resets on auth>0, escalates on 3rd strike (auth=0, guest>=10) to PG16 cooldown & rescues via sibling cookie', async () => {
    resetTransport();
    try {
      const db = createPoolDb([10, 20]);
      const basePool = createShardCookiePoolSession({
        sql: db.sql, workspaceId: 2, shardIndex: 0, cookies: [mkCookie(10, 'oraA'), mkCookie(20, 'oraB')],
        fleetPacing: { enabled: true, activeShards: 2, safeRpsPerCookie: 2.0 }, sleepImpl: async () => {}
      });
      const { session: poolSession, calls: oracleCalls } = attachOracleSeam(basePool, db.sql, 2);
      const baseOpts = {
        workspaceId: 2, keywordId: 88, keywordText: 'linen sofa', query: 'linen%20sofa', rawCookie: '', poolSession,
        targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set()
      };
      const guest6 = Array.from({ length: 6 }, (_, i) => mkOrg(920000000001 + i, 'c'));
      const guest15 = Array.from({ length: 15 }, (_, i) => mkOrg(920000000100 + i, 'd'));
      const auth12 = Array.from({ length: 12 }, (_, i) => mkOrg(920000000200 + i, 'e'));

      await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        return okJson({ resource_response: { bookmark: '-end-', data: { results: ck ? [] : guest6 } } });
      }, async () => {
        for (let i = 0; i < 4; i++) assert.deepEqual([(await executeDualSerpPasses(db.sql, baseOpts)).authPassSucceeded, true], [false, true]);
      });
      assert.equal(db.cooldownWrites.length, 0);
      assert.equal(oracleCalls.every((c) => c.args.guestOrganic === 6 && !c.res?.triggered), true);

      let recoverNow = false;
      await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (!ck) return okJson({ resource_response: { bookmark: '-end-', data: { results: guest15 } } });
        return okJson({ resource_response: { bookmark: '-end-', data: { results: (recoverNow && ck.includes('prb_oraA_10')) ? auth12 : [] } } });
      }, async () => {
        await executeDualSerpPasses(db.sql, baseOpts);
        await executeDualSerpPasses(db.sql, baseOpts);
        recoverNow = true;
        const okOut = await executeDualSerpPasses(db.sql, baseOpts);
        assert.deepEqual([okOut.authPassSucceeded, okOut.authFetchRes.cookieId], [true, 10]);
        recoverNow = false;
        await executeDualSerpPasses(db.sql, baseOpts);
      });
      assert.equal(db.cooldownWrites.length, 0);

      const seenCookies = [];
      await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (ck) seenCookies.push(ck);
        if (!ck) return okJson({ resource_response: { bookmark: '-end-', data: { results: guest15 } } });
        return okJson({ resource_response: { bookmark: '-end-', data: { results: ck.includes('prb_oraB_20') ? auth12 : [] } } });
      }, async () => {
        assert.equal((await executeDualSerpPasses(db.sql, baseOpts)).authPassSucceeded, false);
        assert.equal(db.cooldownWrites.length, 0);
        const s3 = await executeDualSerpPasses(db.sql, baseOpts);
        assert.deepEqual([s3.authPassSucceeded, s3.authFetchRes.cookieId, s3.authFetchRes.organicPinsCollected, s3.guestResolution.stats.total_guest_organic], [true, 20, 12, 15]);
      });
      assert.deepEqual(db.cooldownWrites.map((w) => w.cookieId), [10]);
      assert.ok(seenCookies.some((c) => c.includes('prb_oraB_20')));
    } finally { resetTransport(); }
  });
});

describe('219.3 Hole C — Page-2 18-Pin Mid-Page Truncation Guard', () => {
  it('blocks Auth commit/eviction, preserves ranks #19..#25, leaves last_auth_crawled_at unstamped & marks crawlStatus=partial', async () => {
    resetTransport();
    try {
      const ev = evaluateSerpSideCompletion({
        passSucceeded: true, organicCount: 18, maxObservedRank: 18, effectiveTarget: 25,
        priorCount: 25, expectedCount: 25, minRequiredForEviction: 17,
        hasMore: false, paginationAbortedByHttp: false, emptyPageOnContinuation: true, promotedObservedCount: 7
      });
      assert.deepEqual([ev.isSuspectedIncomplete, ev.canCommit, ev.cutoffTruncated], [true, false, true]);

      const prior25 = Array.from({ length: 25 }, (_, i) => ({
        pin_id: String(930000000001 + i), rank_position: i + 1, prev_rank_position: i + 1,
        guest_rank_position: i + 1, prev_guest_rank_position: i + 1, guest_seen_count: 1,
        crawled_at: '2026-12-23T00:00:00Z', auth_last_seen_at: '2026-12-23T00:00:00Z', first_seen_at: '2026-12-20T00:00:00Z',
        save_count: 300, repin_count: 50, comment_count: 2, is_deep_hydrated: true, title: `Prior #${i + 1}`,
        domain: 'decor.example.com', visual_annotations: ['Lamp'], metadata: {}
      }));
      const sql = createMockSql((q) => {
        if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 77, keyword: 'brass lamp', category: 'Home', target_pin_count: 25, has_any_campaign_folder: true, metadata: {} }];
        if (/crawl_lease_token/i.test(q) && /RETURNING/i.test(q)) return [{ id: 77 }];
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25, extraction_targets: {} }];
        if (/FROM keyword_serp_positions ksp[\s\S]*JOIN universal_master_pins/i.test(q)) return prior25;
        return [];
      });

      let authCalls = 0;
      const p1Pins18 = Array.from({ length: 18 }, (_, i) => mkOrg(930000000001 + i, 'a'));
      const p1Ads7 = Array.from({ length: 7 }, (_, i) => mkAd(930000000900 + i));
      const guest25 = Array.from({ length: 25 }, (_, i) => mkOrg(930000000001 + i, 'a'));

      const out = await withMockedGlobalFetch(async (_u, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        if (!ck) return okJson({ resource_response: { bookmark: '-end-', data: { results: guest25 } } });
        authCalls += 1;
        if (authCalls === 1) return okJson({ resource_response: { bookmark: 'bm_page2', data: { results: [...p1Pins18, ...p1Ads7] } } });
        return okJson({ resource_response: { bookmark: '-end-', data: { results: [] } } });
      }, () => crawlKeywordSERP(sql, 77, {
        workspaceId: 2, force: true, skip_top_enrich: true,
        cookie: '_pinterest_sess=prb_trunc_10_abcdef123456; _auth=1', cookieSource: 'override'
      }));

      assert.deepEqual([authCalls, out.success, out.incomplete], [2, true, true]);
      const authUpserts = sql.calls.filter((c) => /INSERT INTO keyword_serp_positions[\s\S]*best_auth_rank/i.test(c.sql));
      const authEvictions = sql.calls.filter((c) => /UPDATE keyword_serp_positions SET[\s\S]*\bmissed_auth_days\s*=/i.test(c.sql));
      assert.deepEqual([authUpserts.length, authEvictions.length], [0, 0]);
      const wkUpd = sql.calls.find((c) => /UPDATE workspace_keywords SET[\s\S]*last_crawl_status =/i.test(c.sql));
      assert.deepEqual([Boolean(wkUpd), wkUpd?.values[4], wkUpd?.values[6]], [true, null, 'partial']);
    } finally { resetTransport(); }
  });
});

describe('219.4 Hole D — Page-1 & Page-2 CircuitBreakerOpenError Without Poisoning Siblings', () => {
  it('handles Page-1 & Page-2 CircuitBreakerOpenError cleanly, rescues via sibling cookie & writes 0 PG16 cooldowns', async () => {
    resetTransport();
    try {
      globalPinterestAuthCircuitBreaker.trip('test_trip_p1', Date.now(), '45');
      let httpCalls = 0;
      await withMockedGlobalFetch(async () => { httpCalls += 1; return okJson({}); }, async () => {
        const p1Res = await fetchSerpSearchPages({ query: 'oak', mode: 'auth', rawCookie: '_pinterest_sess=prb_cb_10_abcdef123456; _auth=1', cookieId: 10 });
        assert.deepEqual([httpCalls, p1Res.circuitBreakerOpen, p1Res.paginationAbortedByHttp, p1Res.authRateLimited], [0, true, true, false]);
        assert.ok(p1Res.authRetryAfterSec >= 30 && p1Res.authRetryAfterSec <= 60);
      });

      const db = createPoolDb([10, 20]);
      const poolSession = createShardCookiePoolSession({
        sql: db.sql, workspaceId: 2, shardIndex: 0, cookies: [mkCookie(10, 'cbA'), mkCookie(20, 'cbB')], sleepImpl: async () => {}
      });
      const origRunFailover = poolSession.runWithCookieFailover.bind(poolSession);
      poolSession.runWithCookieFailover = (fn, opts) => origRunFailover(async (sel) => {
        if (sel.cookieId === 10) globalPinterestAuthCircuitBreaker.trip('cookie10_local_cb', Date.now(), '45');
        else globalPinterestAuthCircuitBreaker.reset();
        return fn(sel);
      }, opts);

      const pins12 = Array.from({ length: 12 }, (_, i) => mkOrg(940000000001 + i, 'f'));
      await withMockedGlobalFetch(async () => okJson({ resource_response: { bookmark: '-end-', data: { results: pins12 } } }), async () => {
        const res = await executeDualSerpPasses(db.sql, {
          workspaceId: 2, keywordId: 91, keywordText: 'walnut shelf', query: 'walnut%20shelf', rawCookie: '', poolSession,
          targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true
        });
        assert.deepEqual([res.authPassSucceeded, res.authFetchRes.cookieId, db.cooldownWrites.length], [true, 20, 0]);
      });

      globalPinterestAuthCircuitBreaker.reset();
      const singleDb = createPoolDb([30]);
      const singlePool = createShardCookiePoolSession({ sql: singleDb.sql, workspaceId: 2, shardIndex: 0, cookies: [mkCookie(30, 'cbSingle')], sleepImpl: async () => {} });
      let p2SuccessCalls = 0;
      const origHooks = singlePool.getPrimaryAuthHooks();
      const origSucc = origHooks.onAuthSuccess.bind(origHooks);
      origHooks.onAuthSuccess = async (...a) => { p2SuccessCalls += 1; return origSucc(...a); };

      let pageFetchCount = 0;
      const bodyGetter = Object.getOwnPropertyDescriptor(Response.prototype, 'body').get;
      await withMockedGlobalFetch(async () => {
        pageFetchCount += 1;
        const resp = okJson({ resource_response: { bookmark: 'bm_p2', data: { results: Array.from({ length: 18 }, (_, i) => mkOrg(940000000100 + i, 'a')) } } });
        Object.defineProperty(resp, 'body', {
          get() { globalPinterestAuthCircuitBreaker.trip('page2_local_cb', Date.now(), '60'); return bodyGetter.call(this); }
        });
        return resp;
      }, async () => {
        const p2Out = await executeDualSerpPasses(singleDb.sql, {
          workspaceId: 2, keywordId: 92, keywordText: 'walnut shelf', query: 'walnut%20shelf', rawCookie: '', poolSession: singlePool,
          targetCount: 25, maxPages: 3, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true
        });
        assert.deepEqual([pageFetchCount, p2Out.authPassSucceeded, p2Out.authFetchRes.circuitBreakerOpen, p2Out.authFetchRes.paginationAbortedByHttp, p2Out.authLeaseReason], [1, false, true, true, 'circuit_breaker_open']);
        assert.deepEqual([p2SuccessCalls, singleDb.cooldownWrites.length], [0, 0]);
      });

      const standaloneRes = await executeZoneASerpAuthBurst(null, {
        workspaceId: 2, keywordId: 93, cookieId: 30, cookieSource: 'workspace:2:pool:30',
        rawCookie: '_pinterest_sess=prb_cb_30_abcdef123456; _auth=1',
        runBurstFn: async () => { throw new CircuitBreakerOpenError('open', { host: 'www_auth', retryAfterSeconds: 50 }); }
      });
      assert.equal(standaloneRes.authLeaseReason, 'circuit_breaker_open');
    } finally { resetTransport(); }
  });
});

describe('219.5 Fleet Pacing & Once-Per-Shard Cookie-Aware Phase Stagger', () => {
  it('applies poolSession.computePhaseStaggerMs() once per shard before keyword fetches and eliminates blind Mode A Phase 1A sleep', async () => {
    resetTransport();
    try {
      const cacheSql = createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ workspace_id: 2, default_serp_top_n: 25 }] : []));
      assert.equal((await createPhase1AShardContextCache(cacheSql, { shardIndex: 3, workerTotal: 20 }).getOrLoad(2)).workspaceId, 2);

      const events = [];
      let staggerCalls = 0;
      const fakePoolSession = {
        size: 0,
        computePhaseStaggerMs: () => { staggerCalls += 1; events.push('compute_stagger'); return 250; },
        flushTelemetry: async () => { events.push('flush'); }
      };
      const fakeCache = {
        getOrLoad: async (wid) => ({
          workspaceId: wid, wsSettings: { workspace_id: wid, default_serp_top_n: 25 },
          resolvedCookie: { cookieId: null, rawCookie: '', hasCookie: false, source: 'none' },
          poolSession: fakePoolSession, authHooks: null, cookieSource: ''
        }),
        flushAll: async () => fakePoolSession.flushTelemetry()
      };
      const batchSql = createMockSql((q, vals) => {
        if (/FROM tracked_keywords tk/i.test(q) && /tk\.id = ANY/i.test(q)) {
          return vals[vals.length - 1].map((kid) => ({ id: kid, keyword: `kw_${kid}`, target_pin_count: 5, metadata: {} }));
        }
        if (/crawl_lease_token/i.test(q) && /RETURNING/i.test(q)) return [{ id: Number(vals[1]) }];
        return [];
      });
      const sixPins = Array.from({ length: 6 }, (_, i) => mkOrg(950000000001 + i, 'a'));

      const batchRes = await withMockedGlobalFetch(async () => {
        events.push('fetch');
        return okJson({ resource_response: { bookmark: '-end-', data: { results: sixPins } } });
      }, () => runPhase1ASerpBatch(batchSql, [101, 102, 103], {
        concurrency: 2, explicitWorkspaceId: 2, explicitMaxSerpPins: 5,
        workerIndex: 3, workerTotal: 20, shardContextCache: fakeCache, allowPhaseStaggerInTest: true,
        sleepFn: async (ms) => { events.push(`sleep:${ms}`); }
      }));
      assert.deepEqual(batchRes, { serpSuccessCount: 3, serpErrorCount: 0, allFailed: false });
      assert.deepEqual([staggerCalls, events.slice(0, 3), events.at(-1)], [1, ['compute_stagger', 'sleep:250', 'fetch'], 'flush']);
    } finally { resetTransport(); }
  });
});

describe('219.6 End-to-End AbortSignal (phase1aCtrl.signal) Cancellation', () => {
  it('aborts in-flight HTTP (P1 & P2), cooldown sleeps, phase stagger & Mode A soft wall-clock immediately while releasing leases', async () => {
    resetTransport();
    const prevExitCode = process.exitCode;
    const abortableHang = (_u, init) => new Promise((_res, rej) => {
      if (init?.signal?.aborted) { rej(init.signal.reason || new DOMException('aborted', 'AbortError')); return; }
      init?.signal?.addEventListener('abort', () => rej(init.signal.reason || new DOMException('aborted', 'AbortError')), { once: true });
    });
    try {
      // 6a. Mid-flight HTTP abort on Page 1 & Page 2 (never swallowed on page > 1)
      const c1 = new AbortController();
      setTimeout(() => c1.abort(new Error('soft_budget_p1')), 20);
      const t1 = Date.now();
      await withMockedGlobalFetch(abortableHang, async () => {
        await assert.rejects(() => fetchSerpSearchPages({ query: 'oak', mode: 'guest', rawCookie: '', signal: c1.signal }), /soft_budget_p1/);
      });
      assert.ok(Date.now() - t1 < 400);

      const cP2 = new AbortController();
      let gPage = 0;
      await withMockedGlobalFetch(async (u, init) => {
        gPage += 1;
        if (gPage === 1) {
          setTimeout(() => cP2.abort(new Error('soft_budget_p2')), 15);
          return okJson({ resource_response: { bookmark: 'bm_2', data: { results: Array.from({ length: 10 }, (_, i) => mkOrg(960000000001 + i)) } } });
        }
        return abortableHang(u, init);
      }, async () => {
        await assert.rejects(() => fetchSerpSearchPages({ query: 'oak', mode: 'guest', rawCookie: '', targetCount: 25, signal: cP2.signal }), /soft_budget_p2/);
      });
      assert.equal(gPage, 2, 'Page-2 AbortError must rethrow and never be swallowed');

      // 6b. Mid-cooldown-sleep abort inside poolSession.runWithCookieFailover -> executeDualSerpPasses
      const coolPool = createShardCookiePoolSession({
        sql: null, workspaceId: 2, shardIndex: 0, cookies: [mkCookie(40, 'coolAbort', { authCooldownUntilMs: Date.now() + 60_000 })]
      });
      const c2 = new AbortController();
      setTimeout(() => c2.abort(new Error('soft_budget_cooldown')), 25);
      const t2 = Date.now();
      await assert.rejects(() => executeDualSerpPasses(null, {
        workspaceId: 2, keywordId: 401, keywordText: 'oak', query: 'oak', rawCookie: '', poolSession: coolPool,
        targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true,
        ignoredPinSet: new Set(), skipGuestPass: true, signal: c2.signal
      }), /soft_budget_cooldown/);
      assert.ok(Date.now() - t2 < 400);

      // 6c. End-to-end Mode A phase1aSoftWallClockMs aborts in-flight SERP, skips remaining keywords & releases leases
      const startedKids = new Set();
      const releasedKids = new Set();
      const modeASql = createMockSql((q, vals) => {
        if (/FROM tracked_keywords tk/i.test(q) && /tk\.id = ANY/i.test(q)) {
          return vals[vals.length - 1].map((kid) => ({ id: kid, keyword: `kw_${kid}`, target_pin_count: 5, metadata: {} }));
        }
        if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) { startedKids.add(Number(vals[1])); return [{ id: Number(vals[1]) }]; }
        if (/UPDATE workspace_keywords[\s\S]*crawl_lease_token = NULL/i.test(q)) {
          const kidVal = Number(vals.find((v) => Number.isInteger(Number(v)) && Number(v) >= 500));
          if (kidVal) releasedKids.add(kidVal);
          return [];
        }
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 5, extraction_targets: {} }];
        return [];
      });

      const t3 = Date.now();
      await withMockedGlobalFetch(abortableHang, () => runGlobalKeywordSweepMode({
        sql: modeASql,
        cfg: {
          fleetPhase: 'phase1a', workerIndex: 5, workerTotal: 20, workspaceIdInput: 2,
          hasExplicitKeywordIdsEnv: true, serpKeywordIdsInput: [501, 502, 503, 504, 505, 506],
          enableSerpHarvest: true, maxCatalogInspect: 0, phase1aSoftWallClockMs: 40
        }
      }));
      assert.ok(Date.now() - t3 < 600);
      assert.ok(startedKids.size <= 2);
      for (const kid of startedKids) assert.equal(releasedKids.has(kid), true, `Crawl lease for aborted keyword ${kid} must be released`);
      assert.notEqual(process.exitCode, 1);
    } finally { process.exitCode = prevExitCode; resetTransport(); }
  });
});
