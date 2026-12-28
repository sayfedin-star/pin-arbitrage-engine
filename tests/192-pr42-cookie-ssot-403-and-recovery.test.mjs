/**
 * tests/192-pr42-cookie-ssot-403-and-recovery.test.mjs
 *
 * Offline Behavioral Regression Suite for PR #42 Cookie State-Machine SSOT,
 * HTTP 403 Immediate Cooldown & Multi-Cookie Failover, Sticky Expiry Recovery,
 * and Zero Double-Counted SERP/Related-Pins Transitions (`<= 490 NL`, 0 `node:fs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import {
  initCookieSlotState,
  evaluateCookieBeforeRequest,
  applyCookieCooldownTransition,
  reconcileCookieSlotWithDbRow
} from '../src/modules/workspaces/cookie-state-machine.mjs';
import { createShardCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { fetchSerpSearchPages } from '../src/modules/keywords/serp-crawler-fetch.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { createZoneASeedAuthState, fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { TEST_ENCRYPTION_KEY_HEX, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

const okJson = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const makePoolCookie = (id, tag, extra = {}) => ({
  id, label: `Cookie #${id}`, rawCookie: `_pinterest_sess=pr42_${tag}_${id}_abcdef123456; _auth=1`,
  isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: 0, ...extra
});

function createStatefulPoolSql(initialRows = []) {
  const rowsById = new Map(initialRows.map((r) => [Number(r.id), { ...r }]));
  const cooldownWrites = [], expiredWrites = [], validWrites = [], flushWrites = [];
  const sql = createMockSql((q, vals) => {
    if (/SELECT[\s\S]*FROM workspace_cookie_pool/i.test(q)) {
      if (/WHERE id =/i.test(q)) { const hit = rowsById.get(Number(vals[0])); return hit ? [{ ...hit }] : []; }
      return Array.from(rowsById.values()).map((r) => ({ ...r }));
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET aimd_target_rps =/i.test(q)) {
      const hasCd = /auth_cooldown_until = GREATEST/i.test(q);
      const [nextRps, nextStrikes, cid, expectedGen] = [Number(vals[0]), Number(vals[1]), Number(hasCd ? vals[5] : vals[2]), Number(hasCd ? vals[7] : vals[4])];
      const row = rowsById.get(cid);
      if (row && Number(row.aimd_generation || 1) !== expectedGen) return [];
      const nextGen = (row ? Number(row.aimd_generation || 1) : expectedGen) + 1;
      const iso = hasCd ? new Date(Date.now() + Number(vals[4]) * 1000).toISOString() : (row?.auth_cooldown_until ?? null);
      if (hasCd) cooldownWrites.push({ cookieId: cid, sec: Number(vals[4]), iso });
      if (row) Object.assign(row, { aimd_target_rps: nextRps, backoff_strike_count: nextStrikes, aimd_generation: nextGen, auth_cooldown_until: iso });
      return [{ id: cid, aimd_target_rps: nextRps, aimd_generation: nextGen, backoff_strike_count: nextStrikes, auth_cooldown_until: iso }];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET auth_cooldown_until = GREATEST/i.test(q)) {
      const [sec, cid] = [Number(vals[0]), Number(vals[1])];
      const iso = new Date(Date.now() + sec * 1000).toISOString();
      cooldownWrites.push({ cookieId: cid, sec, iso });
      if (rowsById.has(cid)) rowsById.get(cid).auth_cooldown_until = iso;
      return [{ id: cid, auth_cooldown_until: iso }];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET cookie_health = 'expired'/i.test(q)) {
      const cid = Number(vals[1]);
      const checkedIso = new Date().toISOString();
      expiredWrites.push({ cookieId: cid, reason: vals[0], checkedIso });
      if (rowsById.has(cid)) Object.assign(rowsById.get(cid), { cookie_health: 'expired', cookie_checked_at: checkedIso });
      return [{ cookie_checked_at: checkedIso }];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET cookie_health = 'valid'/i.test(q)) {
      const cid = Number(vals[0]);
      validWrites.push({ cookieId: cid, sql: q });
      const row = rowsById.get(cid);
      if (row && (!/AND cookie_health = 'untested'/i.test(q) || row.cookie_health === 'untested')) {
        Object.assign(row, { cookie_health: 'valid', cookie_checked_at: new Date().toISOString() });
      }
      return [];
    }
    if (/UPDATE workspace_cookie_pool[\s\S]*SET auth_daily_requests =/i.test(q)) {
      flushWrites.push({ count: Number(vals[0]), cookieId: Number(vals[2]), workspaceId: Number(vals[3]) });
      return [];
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{
        workspace_id: Number(vals[0] || 2), guest_only_discovery: false,
        auth_max_concurrent_shards_per_cookie: 4,
        pin_graph_rules: { engine_mode: 'personalized', max_pages: 1 }, extraction_targets: {}
      }];
    }
    return [];
  });
  return { sql, rowsById, cooldownWrites, expiredWrites, validWrites, flushWrites };
}

describe('192.1 Single Cookie State-Machine SSOT Parity (Pool Hooks === Single-Cookie Hooks)', () => {
  it('enforces identical 2xx, 401, 3x412, 429, non-exempt 403 & exempt 403 transitions across both hooks', async () => {
    const dbPool = createStatefulPoolSql([
      { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'untested', auth_cooldown_until: null }
    ]);
    const dbSingle = createStatefulPoolSql([
      { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'untested', auth_cooldown_until: null }
    ]);

    const poolSess = createShardCookiePoolSession({
      sql: dbPool.sql, workspaceId: 2, shardIndex: 0,
      cookies: [makePoolCookie(10, 'parity', { cookieHealth: 'untested' })]
    });
    const poolHooks = poolSess.getPrimaryAuthHooks();
    const singleHooks = createWorkspacePinterestAuthHooks({
      sql: dbSingle.sql, workspaceId: 2, cookieId: 10, cookieSource: 'workspace:2:pool:10'
    });

    // 1. Exempt 403 (widgets & trends/term_images) NEVER triggers cooldown on either hook
    for (const exemptUrl of [
      'https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=123',
      'https://trends.pinterest.com/term_images/test'
    ]) {
      const pEx = await poolHooks.onAuthCooldown({ status: 403, url: exemptUrl });
      const sEx = await singleHooks.onAuthCooldown({ status: 403, url: exemptUrl });
      assert.deepEqual([pEx.triggered, pEx.persisted, sEx.triggered, sEx.persisted], [false, false, false, false]);
    }
    assert.deepEqual([dbPool.cooldownWrites.length, dbSingle.cooldownWrites.length], [0, 0]);

    // 2. Bare 429 #1 triggers & persists IMMEDIATELY (threshold = 1); 200 resets streak & persists valid once; non-exempt 403 triggers IMMEDIATELY without Retry-After
    const p429a = await poolHooks.onAuthCooldown({ status: 429 });
    const s429a = await singleHooks.onAuthCooldown({ status: 429 });
    assert.deepEqual([p429a.triggered, p429a.persisted, s429a.triggered, s429a.persisted], [true, true, true, true]);
    assert.deepEqual([poolHooks.getState().consecutive429Count, singleHooks.getState().consecutive429Count], [1, 1]);
    assert.deepEqual([dbPool.cooldownWrites.length, dbSingle.cooldownWrites.length], [1, 1]);

    await poolHooks.onAuthSuccess();
    await singleHooks.onAuthSuccess();
    assert.deepEqual([poolHooks.getState().consecutive429Count, singleHooks.getState().consecutive429Count], [0, 0]);
    assert.deepEqual([dbPool.validWrites.length, dbSingle.validWrites.length], [1, 1]);

    const p403 = await poolHooks.onAuthCooldown({ status: 403, url: 'https://www.pinterest.com/resource/BaseSearchResource/get/' });
    const s403 = await singleHooks.onAuthCooldown({ status: 403, url: 'https://www.pinterest.com/resource/BaseSearchResource/get/' });
    assert.deepEqual([p403.triggered, p403.persisted, s403.triggered, s403.persisted], [true, true, true, true]);
    assert.ok(poolHooks.getState().cooldownUntilMs > Date.now() + 40_000 && singleHooks.getState().cooldownUntilMs > Date.now() + 40_000);
    assert.deepEqual([dbPool.cooldownWrites.length, dbSingle.cooldownWrites.length], [2, 2]);

    // 3. 3x 412 expiry threshold parity
    for (let i = 1; i <= 2; i++) {
      assert.equal((await poolHooks.onAuthFailure({ status: 412 })).handledExpiry, false);
      assert.equal((await singleHooks.onAuthFailure({ status: 412 })).handledExpiry, false);
    }
    assert.deepEqual([dbPool.expiredWrites.length, dbSingle.expiredWrites.length], [0, 0]);
    assert.deepEqual([(await poolHooks.onAuthFailure({ status: 412 })).handledExpiry, (await singleHooks.onAuthFailure({ status: 412 })).handledExpiry], [true, true]);
    assert.deepEqual([poolHooks.getState().degraded, singleHooks.getState().degraded, dbPool.expiredWrites.length, dbSingle.expiredWrites.length], [true, true, 1, 1]);

    // 4. Direct state-machine cooldown reconciliation edge checks
    const t0 = Date.parse('2026-12-23T12:00:00.000Z');
    const st = initCookieSlotState({}, { cookieId: 77, health: 'valid', nowMs: t0 });
    assert.equal(applyCookieCooldownTransition(st, { status: 403, retryAfterSec: 60, nowMs: t0 }).triggered, true);
    assert.equal(evaluateCookieBeforeRequest(st, { nowMs: t0 + 10_000 }).status, 429);
    const dbLaterIso = new Date(t0 + 110_000).toISOString();
    reconcileCookieSlotWithDbRow(st, { is_enabled: true, cookie_health: 'valid', auth_cooldown_until: dbLaterIso }, { nowMs: t0 + 20_000 });
    assert.equal(st.cooldownUntilMs, t0 + 110_000);
    reconcileCookieSlotWithDbRow(st, { is_enabled: true, cookie_health: 'valid', auth_cooldown_until: dbLaterIso }, { nowMs: t0 + 120_000 });
    assert.deepEqual([st.cooldownUntilMs, evaluateCookieBeforeRequest(st, { nowMs: t0 + 120_000 }).blocked], [0, false]);
  });
});

describe('192.2 HTTP 403 Without Retry-After Immediate Cooldown & Multi-Cookie Failover', () => {
  it('fails over immediately on HTTP 403 in NewbornCookieRouter and degrades cleanly when pool is cooling', async () => {
    resetAllPinterestCircuitBreakers();
    globalPinterestAimdController.reset();
    try {
      const db = createStatefulPoolSql([
        { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null },
        { id: 20, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }
      ]);
      const seenCookies = [];
      const sleeps = [];
      const router = new NewbornCookieRouter({
        sql: db.sql, workspaceId: 2, shardIndex: 0, aimdController: null,
        cookies: [makePoolCookie(10, 'nbA'), makePoolCookie(20, 'nbB')],
        sleepImpl: async (ms) => { sleeps.push(ms); },
        fetchImpl: async (_url, init = {}) => {
          const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
          seenCookies.push(ck);
          if (ck.includes('pr42_nbA_10')) return new Response('Forbidden', { status: 403, headers: { 'x-pinterest-rate-limited': 'true' } });
          return okJson({ resource_response: { data: [{ id: '991122334455' }] } });
        }
      });

      const okRes = await router.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules', allowSleepWhenAllCooling: false });
      assert.deepEqual([okRes.ok, okRes.usedAuthCookie, sleeps.length, seenCookies.length, router.telemetry.cookieFailovers], [true, true, 0, 2, 1]);
      assert.ok(seenCookies[0].includes('pr42_nbA_10') && seenCookies[1].includes('pr42_nbB_20'));
      assert.deepEqual(db.cooldownWrites.map((w) => w.cookieId), [10]);

      // Now cookie 20 ALSO gets rate-limited 403 -> all cooling -> search_pins degrades to Guest, related_modules skips auth-only
      const guestSeen = [];
      const all403Router = new NewbornCookieRouter({
        sql: db.sql, workspaceId: 2, shardIndex: 0, aimdController: null,
        cookies: [makePoolCookie(10, 'nbA'), makePoolCookie(20, 'nbB')],
        fetchImpl: async (_url, init = {}) => {
          const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
          guestSeen.push(ck);
          return ck ? new Response('Forbidden', { status: 403, headers: { 'retry-after': '45' } }) : okJson({ resource_response: { data: { results: [{ id: 'e1_guest_ok' }] } } });
        }
      });
      const guestRes = await all403Router.requestJson('https://www.pinterest.com/resource/BaseSearchResource/get/', { endpointKey: 'search_pins', allowSleepWhenAllCooling: false });
      assert.deepEqual([guestRes.ok, guestRes.usedGuestFallback, guestSeen[guestSeen.length - 1], all403Router.poolSession.getSlotById(10).expired], [true, true, '', false]);
      const authOnlySkip = await all403Router.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules', allowSleepWhenAllCooling: false });
      assert.deepEqual([authOnlySkip.ok, authOnlySkip.skippedAuthOnly, authOnlySkip.status, authOnlySkip.authRequired], [false, true, 429, false]);
    } finally { resetAllPinterestCircuitBreakers(); globalPinterestAimdController.reset(); }
  });

  it('fails over immediately on rate-limited HTTP 403 in SERP (executeDualSerpPasses) and Related Pins (crawlSeed) with 0 double-writes', async () => {
    resetAllPinterestCircuitBreakers(); globalPinterestAimdController.reset();
    try {
      const serpDb = createStatefulPoolSql([
        { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null },
        { id: 20, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }
      ]);
      const serpSleeps = [];
      const serpPool = createShardCookiePoolSession({ sql: serpDb.sql, workspaceId: 2, shardIndex: 0, cookies: [makePoolCookie(10, 'serpA'), makePoolCookie(20, 'serpB')], sleepImpl: async (ms) => { serpSleeps.push(ms); } });
      const serpCookiesSeen = [];
      const samplePin = { id: '910000000101', type: 'pin', title: 'Linen Chair', images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/11223344556677889900aabbccddeeff.jpg' } } };
      await withMockedGlobalFetch(async (_url, init = {}) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        serpCookiesSeen.push(ck);
        return ck.includes('pr42_serpA_10') ? new Response('Forbidden', { status: 403, headers: { 'x-pinterest-rate-limited': 'true' } }) : okJson({ resource_response: { data: { results: [samplePin] }, bookmark: '-end-' } });
      }, async () => {
        const out = await executeDualSerpPasses(serpDb.sql, {
          workspaceId: 2, keywordId: 44, keywordText: 'linen chair', query: 'linen%20chair', rawCookie: '', poolSession: serpPool,
          targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true
        });
        assert.deepEqual([out.authPassSucceeded, out.authFetchRes.cookieId], [true, 20]);
      });
      assert.deepEqual([serpSleeps.length, serpCookiesSeen.length, serpDb.cooldownWrites.map((w) => w.cookieId)], [0, 2, [10]]);

      // 2. Related Pins (`crawlSeed`) multi-cookie rate-limited 403 failover + Guest degradation when all cooling
      const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
      const rawR1 = '_pinterest_sess=pr42_relA_10_abcdef123456; _auth=1';
      const rawR2 = '_pinterest_sess=pr42_relB_20_abcdef123456; _auth=1';
      const relDb = createStatefulPoolSql([
        { id: 10, workspace_id: 2, label: 'R1', cookie_enc: encryptSecret(rawR1, { aad: buildWorkspaceCookieAad(2), env }), is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null },
        { id: 20, workspace_id: 2, label: 'R2', cookie_enc: encryptSecret(rawR2, { aad: buildWorkspaceCookieAad(2), env }), is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }
      ]);
      const relReqs = [];
      const relPoolMap = new Map();
      const relRes = await crawlSeed(
        relDb.sql,
        { pin_id: '800000000501', workspace_id: 2, label: '403 Failover Seed', max_pages: 1 },
        {
          sqlWithRetry: (fn) => fn(), noRetrySql: relDb.sql, shardIndex: 0,
          poolSessionByWorkspace: relPoolMap, allowSleepWhenAllCooling: false, skipDelay: true, skipEnrich: true, env,
          fetchImpl: async (url, init = {}) => {
            const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
            relReqs.push({ url: String(url), ck });
            if (ck.includes('pr42_relA_10')) return new Response('Forbidden', { status: 403, headers: { 'retry-after': '45' } });
            return okJson({ resource_response: { data: [{ id: '900000000777', type: 'pin', title: 'Recovered 403 Sibling', save_count: 90, images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/aabbcc.jpg' } } }], bookmark: '-end-' } });
          }
        }
      );
      assert.deepEqual([relRes.totalCandidates, relReqs.length, relDb.cooldownWrites.map((w) => w.cookieId)], [1, 2, [10]]);
      assert.ok(relReqs[0].ck.includes('pr42_relA_10') && relReqs[1].ck.includes('pr42_relB_20'));
      const sharedSession = relPoolMap.get(2);
      assert.ok(sharedSession.getSlotById(10).cooldownUntilMs > Date.now(), 'Shared pool slot 10 must hold live cooldown directly');
      assert.equal(sharedSession.getSlotById(20).pendingRequests, 1, 'Shared pool slot 20 must hold pending telemetry directly');
      await sharedSession.flushTelemetry();
      assert.deepEqual(relDb.flushWrites, [{ count: 1, cookieId: 20, workspaceId: 2 }]);

      // All pool cookies returning rate-limited 403 degrades cleanly to Guest RelatedPinFeedResource (seo_pure)
      const allCoolReqs = [];
      const allCoolRes = await crawlSeed(
        relDb.sql,
        { pin_id: '800000000502', workspace_id: 2, label: 'All Cooling Seed', max_pages: 1 },
        {
          sqlWithRetry: (fn) => fn(), noRetrySql: relDb.sql, shardIndex: 0,
          allowSleepWhenAllCooling: false, skipDelay: true, skipEnrich: true, env,
          fetchImpl: async (url, init = {}) => {
            const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
            allCoolReqs.push({ url: String(url), ck });
            if (ck) return new Response('Forbidden', { status: 403, headers: { 'x-pinterest-rate-limited': 'true' } });
            return okJson({ resource_response: { data: [{ id: '900000000888', type: 'pin', title: 'Guest Degraded Pin', save_count: 40, images: { '736x': { url: 'https://i.pinimg.com/736x/aa/bb/cc/ddeeff.jpg' } } }], bookmark: '-end-' } });
          }
        }
      );
      assert.deepEqual([allCoolRes.totalCandidates, allCoolReqs[allCoolReqs.length - 1].ck], [1, '']);
      assert.match(allCoolReqs[allCoolReqs.length - 1].url, /RelatedPinFeedResource/);
    } finally {
      resetAllPinterestCircuitBreakers();
      globalPinterestAimdController.reset();
    }
  });
});

describe('192.3 Sticky s.expired / state.degraded / _poolAllExpired Full Recovery Reset', () => {
  it('recovers pool slots & NewbornCookieRouter from _poolAllExpired when DB transitions back to valid or untested', async () => {
    resetAllPinterestCircuitBreakers();
    globalPinterestAimdController.reset();
    try {
      const db = createStatefulPoolSql([
        { id: 10, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null },
        { id: 20, workspace_id: 2, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }
      ]);
      let rejectAuth = true;
      const seenCookies = [];
      const router = new NewbornCookieRouter({
        sql: db.sql, workspaceId: 2, shardIndex: 0, aimdController: null,
        cookies: [makePoolCookie(10, 'recA'), makePoolCookie(20, 'recB')],
        fetchImpl: async (_url, init = {}) => {
          const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
          seenCookies.push(ck);
          if (rejectAuth && ck) return new Response('Unauthorized', { status: 401 });
          return okJson({ resource_response: { data: [{ id: '999000111222' }] } });
        }
      });

      const firstSkip = await router.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules' });
      const s10 = router.poolSession.getSlotById(10);
      const s20 = router.poolSession.getSlotById(20);
      assert.deepEqual([firstSkip.skippedAuthOnly, s10.expired && s20.expired, router.canUseAuthSession, router.effectiveMode], [true, true, false, 'guest_fallback_412']);

      // Seed dirty counters + active cooldown on slots to prove full reset on DB recovery
      Object.assign(s10, { consecutive412Count: 2, consecutive429Count: 1, cooldownUntilMs: Date.now() + 60_000 });
      Object.assign(s20, { consecutive412Count: 3, consecutive429Count: 2, cooldownUntilMs: Date.now() + 60_000 });

      // Stale pre-expiry / NULL cookie_checked_at (e.g., transient DB write error or race) MUST NOT resurrect expired slots!
      const staleIso = new Date(Date.now() - 60_000).toISOString();
      Object.assign(db.rowsById.get(10), { cookie_health: 'untested', cookie_checked_at: null, auth_cooldown_until: null });
      Object.assign(db.rowsById.get(20), { cookie_health: 'valid', cookie_checked_at: staleIso, auth_cooldown_until: null });
      await router.poolSession.refreshPoolHealth({ force: true });
      assert.deepEqual([s10.expired, s20.expired, router.canUseAuthSession], [true, true, false], 'Stale/NULL cookie_checked_at must NEVER resurrect locally expired slots');

      // Ambient 200 OK persistVaultCookieValidSql MUST strictly require cookie_health = 'untested' (never clobbers 'expired')
      Object.assign(db.rowsById.get(10), { cookie_health: 'expired' });
      const lateShardHooks = createWorkspacePinterestAuthHooks({ sql: db.sql, workspaceId: 2, cookieId: 10, cookieSource: 'workspace:2:pool:10' });
      await lateShardHooks.onAuthSuccess();
      assert.match(db.validWrites[db.validWrites.length - 1].sql, /AND cookie_health = 'untested'/i);
      assert.equal(db.rowsById.get(10).cookie_health, 'expired', 'Delayed 200 OK from peer shard must NOT overwrite expired cookie back to valid');

      // Genuine operator rotation ('untested') / probe ('valid') with strictly newer cookie_checked_at DOES recover cleanly
      const freshIso = new Date(Date.now() + 5_000).toISOString();
      Object.assign(db.rowsById.get(10), { cookie_health: 'untested', cookie_checked_at: freshIso, auth_cooldown_until: null });
      Object.assign(db.rowsById.get(20), { cookie_health: 'valid', cookie_checked_at: freshIso, auth_cooldown_until: null });
      rejectAuth = false;

      await router.poolSession.refreshPoolHealth({ force: true });
      assert.deepEqual([s10.expired, s10.expiredReason, s10.expiredPersisted, s10.consecutive412Count, s10.consecutive429Count, s10.validatedPersisted, s10.cooldownUntilMs], [false, null, false, 0, 0, false, 0]);
      assert.deepEqual([s20.expired, s20.expiredReason, s20.expiredPersisted, s20.consecutive412Count, s20.consecutive429Count, s20.validatedPersisted, s20.cooldownUntilMs], [false, null, false, 0, 0, true, 0]);
      assert.deepEqual([router.canUseAuthSession, s10.expired || s20.expired, router.effectiveMode], [true, false, 'auth_two_zone']);

      const recoveredRes = await router.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules' });
      assert.deepEqual([recoveredRes.ok, recoveredRes.usedAuthCookie], [true, true]);
      assert.ok(seenCookies[seenCookies.length - 1].includes('pr42_recA_10'));

      // P2-B: 1ms early-fire cooldown sleep clears cooldownUntilMs unconditionally so immediate beforeAuthRequest() succeeds
      const earlySess = createShardCookiePoolSession({
        sql: db.sql, workspaceId: 2, shardIndex: 0,
        cookies: [makePoolCookie(10, 'early', { authCooldownUntilMs: Date.now() + 30_000 })],
        sleepImpl: async () => {} // simulates timer waking before wall-clock crosses cooldownUntilMs
      });
      const woke = await earlySess.selectActiveCookie({ allowSleepWhenAllCooling: true });
      assert.equal(woke.ok, true);
      assert.equal(woke.slot.cooldownUntilMs, 0, 'Completed cooldown sleep must clear cooldownUntilMs even on 1ms early timer wake');
      assert.equal((await woke.authHooks.beforeAuthRequest()).blocked, false);
    } finally {
      resetAllPinterestCircuitBreakers();
      globalPinterestAimdController.reset();
    }
  });

  it('recovers single-cookie auth hooks, NewbornCookieRouter & fetchWithRetry from sticky degraded after guardTtlMs', async () => {
    resetAllPinterestCircuitBreakers();
    globalPinterestAimdController.reset();
    try {
      const db = createStatefulPoolSql([
        { id: 15, workspace_id: 3, is_enabled: true, cookie_health: 'expired', auth_cooldown_until: null }
      ]);
      const state = createZoneASeedAuthState({
        sql: db.sql, workspaceId: 3, cookieId: 15, cookieSource: 'workspace:3:pool:15', guardTtlMs: 5000
      });
      const hooks = createWorkspacePinterestAuthHooks({
        sql: db.sql, workspaceId: 3, cookieId: 15, cookieSource: 'workspace:3:pool:15',
        authState: state, guardTtlMs: 5000
      });
      const t0 = Date.parse('2026-12-23T15:00:00.000Z');
      db.rowsById.get(15).cookie_checked_at = new Date(t0 - 1000).toISOString();
      const b1 = await hooks.beforeAuthRequest({ nowMs: t0 });
      assert.deepEqual([b1.blocked, b1.status, state.degraded], [true, 412, true]);

      // Within TTL: DB is NOT queried even if DB updated
      Object.assign(db.rowsById.get(15), { cookie_health: 'valid', cookie_checked_at: new Date(t0 + 1000).toISOString() });
      const queriesBefore = db.sql.calls.length;
      const b2 = await hooks.beforeAuthRequest({ nowMs: t0 + 2000 });
      assert.deepEqual([b2.blocked, db.sql.calls.length], [true, queriesBefore]);

      // After guardTtlMs: DB IS re-checked even though state.degraded === true -> recovers cleanly!
      const b3 = await hooks.beforeAuthRequest({ nowMs: t0 + 5500 });
      assert.deepEqual([b3.blocked, state.degraded, state.expired, state.expiredPersisted, state.validatedPersisted], [false, false, false, false, true]);

      // fetchWithRetry also honors recovery once guardCheckedAt is stale (not short-circuited by sticky state.degraded)
      state.degraded = true; state.expired = true; state.expiredAtMs = Date.now() - 20_000; state.expiredDbCheckedAtMs = 0; state.guardCheckedAt = Date.now() - 20_000;
      db.rowsById.get(15).cookie_checked_at = new Date(Date.now() + 1000).toISOString();
      const seenAuth = [];
      const data = await fetchWithRetry(
        'https://www.pinterest.com/resource/BaseSearchResource/get/?p=1',
        { Cookie: '_pinterest_sess=pr42_single_rec_15_abcdef; _auth=1' },
        1,
        {
          authState: state, aimdController: null,
          fetchImpl: async (_u, init = {}) => {
            seenAuth.push(Boolean(init?.headers?.Cookie || init?.headers?.cookie));
            return okJson({ resource_response: { data: [{ id: '555000111222' }] } });
          }
        }
      );
      assert.ok(data?.resource_response);
      assert.deepEqual(seenAuth, [true]);
      assert.equal(state.degraded, false);
    } finally {
      resetAllPinterestCircuitBreakers();
      globalPinterestAimdController.reset();
    }
  });
});

describe('192.4 Zero Double-Counted SERP Cooldowns & Zero Divergent 412 Counts', () => {
  it('never double-invokes onAuthCooldown on bare 429/403 and keeps 412 counts strictly authoritative in authHooks', async () => {
    resetAllPinterestCircuitBreakers();
    globalPinterestAimdController.reset();
    try {
      const db = createStatefulPoolSql([
        { id: 30, workspace_id: 5, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null }
      ]);
      const hooks = createWorkspacePinterestAuthHooks({
        sql: db.sql, workspaceId: 5, cookieId: 30, cookieSource: 'workspace:5:pool:30'
      });
      const baseOpts = {
        workspaceId: 5, keywordId: 91, keywordText: 'oak table', query: 'oak%20table',
        rawCookie: '_pinterest_sess=pr42_serp_single_30_abcdef; _auth=1',
        cookieId: 30, cookieSource: 'workspace:5:pool:30', authHooks: hooks,
        targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true,
        excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true
      };

      // 1. Single bare 429 (NO Retry-After) must increment consecutive429Count to strictly 1 & persist cooldown strictly ONCE (threshold = 1)
      await withMockedGlobalFetch(async () => new Response('429', { status: 429 }), async () => {
        const r1 = await executeDualSerpPasses(db.sql, baseOpts);
        assert.equal(r1.authFetchRes.authRateLimited, true);
        assert.equal(hooks.getState().consecutive429Count, 1, 'Single bare 429 must NOT be double-counted to 2');
        assert.equal(db.cooldownWrites.length, 1, '1st bare 429 must immediately persist cooldown strictly ONCE');

        // Active cooldown blocks subsequent call before network; clearing cooldown lets 2nd bare 429 persist once more
        await executeDualSerpPasses(db.sql, baseOpts);
        assert.deepEqual([hooks.getState().consecutive429Count, db.cooldownWrites.length], [1, 1]);
        db.rowsById.get(30).auth_cooldown_until = null;
        hooks.getState().cooldownUntilMs = 0;
        await executeDualSerpPasses(db.sql, baseOpts);
        assert.deepEqual([hooks.getState().consecutive429Count, db.cooldownWrites.length], [2, 2]);
      });

      // 2. Clear cooldown, then verify 2x412 -> recovery -> 1x412 stays at 1 (no shadow serpAuth412Counts divergence!)
      db.rowsById.get(30).auth_cooldown_until = null;
      hooks.getState().cooldownUntilMs = 0;
      hooks.getState().consecutive429Count = 0;
      await withMockedGlobalFetch(async () => new Response('412', { status: 412 }), async () => {
        const a = await executeDualSerpPasses(db.sql, baseOpts);
        const b = await executeDualSerpPasses(db.sql, baseOpts);
        assert.deepEqual([a.authFetchRes.consecutive412, a.authFetchRes.authExpired, b.authFetchRes.consecutive412, b.authFetchRes.authExpired], [1, false, 2, false]);
        // Simulate external success / recovery reset on authoritative hooks
        await hooks.onAuthSuccess();
        const c = await executeDualSerpPasses(db.sql, baseOpts);
        assert.deepEqual([c.authFetchRes.consecutive412, c.authFetchRes.authExpired, db.expiredWrites.length], [1, false, 0]);
      });

      // 3. Standalone fetchSerpSearchPages (no authHooks) still enforces 3x412 via unified stateless transition
      await withMockedGlobalFetch(async () => new Response('412', { status: 412 }), async () => {
        const s1 = await fetchSerpSearchPages({ query: 'oak%20table', rawCookie: baseOpts.rawCookie, mode: 'auth', cookieId: 99, initialConsecutive412: 0 });
        const s2 = await fetchSerpSearchPages({ query: 'oak%20table', rawCookie: baseOpts.rawCookie, mode: 'auth', cookieId: 99, initialConsecutive412: s1.consecutive412 });
        const s3 = await fetchSerpSearchPages({ query: 'oak%20table', rawCookie: baseOpts.rawCookie, mode: 'auth', cookieId: 99, initialConsecutive412: s2.consecutive412 });
        assert.deepEqual([s1.authExpired, s2.authExpired, s3.authExpired, s3.consecutive412], [false, false, true, 3]);
      });
    } finally {
      resetAllPinterestCircuitBreakers();
      globalPinterestAimdController.reset();
    }
  });
});
