/**
 * tests/134-batch1-cookie-pool-failover-and-transport.test.mjs
 *
 * Batch 1 Multi-Cookie Pool, Anti-Stampede Failover & Transport Contracts Suite:
 * 1. `002` pure-SQL backfill & HOT-safe schema assertions + `encrypt-workspace-cookies.mjs`
 *    fingerprint backfill/rotation/duplicate handling + lazy `saveWorkspaceCookie` backfill & `409 DUPLICATE_COOKIE`
 * 2. Anti-stampede hash-sorted ring failover on `401` / `3x 412` / `429` (0 sleeps while backups healthy;
 *    sleep `MIN(auth_cooldown_until)` ONLY when all `K` cooling) + per-cookie HOT `auth_daily_requests` flush
 * 3. `cookieId`-isolated `serpAuth412Counts`, `www_auth` breaker isolation + `checkGuardOnStart: true`
 *    in `cluster-intel-http.mjs`, and non-permanent cooldown recovery in `harvester-surfaces-helpers.mjs`
 * 4. Discovery Studio unhealthy pool banner in `newborn-header-and-launchpad.mjs`, `WS1 === WSN` symmetry
 *    across `/api/workspaces/cookies` CRUD, and `/settings` (<= 3,584 B) + `/discover` (<= 7,168 B) SSR bootstrap
 *    with strictly 0 cookie/secret bytes
 * 5. `POST /api/keywords/sync` (`execution_mode: 'direct'`) passing `{ cookie: activeCookie.rawCookie,
 *    resolvedCookie: activeCookie }` preserves multi-cookie failover, `401` expiry (`[10]`), and HOT telemetry
 *    flush (`[20]`), while raw-cookie mismatch overrides remain isolated from pool failover
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { encryptSecret, decryptSecret, buildWorkspaceCookieAad, computeWorkspaceCookieHmac } from '../src/lib/secret-crypto.mjs';
import { encryptWorkspaceCookies } from '../scripts/encrypt-workspace-cookies.mjs';
import { addWorkspaceCookie, orderPoolForShard } from '../src/modules/workspaces/cookie-pool.mjs';
import { normalizeCookiePlaintextForFingerprint } from '../src/modules/workspaces/cookie-pool-sql.mjs';
import { createShardCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { createZoneASeedAuthState, fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { globalPinterestAuthCircuitBreaker } from '../src/core/pinterest/circuit-breaker-hosts.mjs';
import { globalPinterestCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { createZoneABurstRunner } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { getNewbornHeaderAndLaunchpadHtml } from '../src/ui/newborn/newborn-header-and-launchpad.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  makeTestApp,
  loadMigrationBytes,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const PREV_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const AUTH = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const okJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function extractSsrBootstrap(html) {
  const m = String(html || '').match(/<script>(window\.__PAE_SSR_BOOTSTRAP__=[\s\S]*?)<\/script>/);
  assert.ok(m, 'Expected inline __PAE_SSR_BOOTSTRAP__ script');
  const sb = { window: {} };
  sb.globalThis = sb.window;
  new vm.Script(m[1]).runInNewContext(sb);
  return { payload: sb.window.__PAE_SSR_BOOTSTRAP__, bytes: Buffer.byteLength(m[0], 'utf8') };
}

describe('134. Batch 1 — Multi-Cookie Pool, Anti-Stampede Failover & Transport Contracts', () => {
  it('1. verifies 002 pure-SQL backfill & HOT-safe schema, encryptWorkspaceCookies rotation/backfill, and lazy saveWorkspaceCookie backfill + 409 dedup', async () => {
    const mig002 = (await loadMigrationBytes('002_cookie_pool_and_work_items.sql')).toString('utf8');
    assert.match(mig002, /CREATE TABLE IF NOT EXISTS public\.workspace_cookie_pool[\s\S]*fillfactor\s*=\s*80/i, '002 must create HOT-safe workspace_cookie_pool with fillfactor=80');
    assert.match(mig002, /INSERT INTO public\.workspace_cookie_pool[\s\S]*FROM public\.workspace_settings/i, '002 must pure-SQL backfill existing workspace_settings cookies preserving workspace AAD');
    assert.match(mig002, /CREATE UNIQUE INDEX IF NOT EXISTS uq_wcp_ws_fingerprint[\s\S]*WHERE cookie_fingerprint IS NOT NULL/i);
    for (const mutableCol of ['cookie_health', 'auth_cooldown_until', 'auth_daily_requests', 'auth_daily_date']) {
      assert.equal(new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX[^;]*workspace_cookie_pool[^;]*\\b${mutableCol}\\b`, 'i').test(mig002), false, `002 must have 0 mutable secondary indexes on ${mutableCol}`);
    }
    for (const droppedCol of ['pinterest_cookie_enc', 'cookie_health', 'cookie_checked_at', 'cookie_last_error', 'auth_cooldown_until', 'auth_daily_date', 'auth_daily_requests']) {
      assert.match(mig002, new RegExp(`DROP COLUMN IF EXISTS ${droppedCol}`, 'i'), `002 must drop legacy workspace_settings.${droppedCol}`);
    }

    // encryptWorkspaceCookies: key rotation + NULL fingerprint backfill + intra-WS duplicate safe skip + cross-WS duplicate group report
    const rawA = '_pinterest_sess=poolTokenAlpha_111111; csrftoken=tokA; _auth=1';
    const rawAEquivalent = 'csrftoken=tokA; _pinterest_sess=poolTokenAlpha_111111';
    const encPrevWs1 = encryptSecret(rawA, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: PREV_KEY_HEX } });
    const encCurWs1Dup = encryptSecret(rawAEquivalent, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const encCurWs2Cross = encryptSecret(rawA, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const updatedRows = [];
    const backfillSql = createMockSql((q, vals) => {
      if (/to_regclass\('public\.workspace_cookie_pool'\)/i.test(q)) {
        return [{ reg: 'workspace_cookie_pool', sm_reg: 'schema_migrations', has_id_col: true, has_workspace_col: true, has_cookie_col: true, has_fingerprint_col: true, has_updated_at_col: true }];
      }
      if (/FROM public\.schema_migrations/i.test(q)) return [{ has_v6_baseline: true, has_legacy_migrations: false }];
      if (/FROM workspace_cookie_pool[\s\S]*FOR UPDATE/i.test(q)) {
        return [
          { id: 1, workspace_id: 1, cookie_enc: encPrevWs1, cookie_fingerprint: null },
          { id: 2, workspace_id: 1, cookie_enc: encCurWs1Dup, cookie_fingerprint: null },
          { id: 3, workspace_id: 2, cookie_enc: encCurWs2Cross, cookie_fingerprint: null }
        ];
      }
      if (/UPDATE workspace_cookie_pool/i.test(q)) { updatedRows.push({ q, vals }); return []; }
      return [];
    });
    const bfRes = await encryptWorkspaceCookies(backfillSql, {
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: PREV_KEY_HEX }
    });
    assert.deepEqual([bfRes.total, bfRes.reencrypted, bfRes.alreadyEncrypted, bfRes.fingerprintsBackfilled], [3, 1, 2, 2]);
    assert.deepEqual(bfRes.duplicateWorkspaceGroups, [[1, 2]], 'Must detect cross-workspace shared cookie');
    assert.deepEqual(bfRes.duplicatePoolRows, [{ workspace_id: 1, id: 2, duplicate_of_id: 1 }], 'Intra-WS duplicate must stay NULL fingerprint without 23505');
    const rotatedUpdate = updatedRows.find((u) => u.vals[u.vals.length - 1] === 1);
    assert.equal(decryptSecret(rotatedUpdate.vals[0], { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }), rawA);

    // Lazy saveWorkspaceCookie fingerprint backfill + HTTP 409 DUPLICATE_COOKIE (including reordered segments)
    const poolState = [{ id: 10, workspace_id: 1, label: 'Migrated', cookie_enc: encCurWs1Dup, cookie_fingerprint: null, is_enabled: true, cookie_health: 'valid' }];
    let backfilledFpCount = 0;
    const lazySql = createMockSql((q, vals) => {
      if (/FROM workspace_cookie_pool[\s\S]*FOR UPDATE/i.test(q)) return poolState.map((r) => ({ ...r }));
      if (/UPDATE workspace_cookie_pool[\s\S]*SET cookie_fingerprint =/i.test(q)) {
        backfilledFpCount += 1;
        const target = poolState.find((r) => r.id === Number(vals[1]));
        if (target) target.cookie_fingerprint = vals[0];
        return [];
      }
      if (/INSERT INTO workspace_cookie_pool/i.test(q)) {
        const nextRow = { id: 11, workspace_id: Number(vals[0]), label: vals[1], cookie_enc: vals[2], cookie_fingerprint: vals[3], is_enabled: true, cookie_health: 'untested' };
        poolState.push(nextRow);
        return [nextRow];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) return poolState.map((r) => ({ ...r }));
      if (/FROM workspace_settings/i.test(q)) return [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
      return [];
    });

    await assert.rejects(
      () => addWorkspaceCookie(lazySql, 1, rawA, { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } }),
      (err) => err?.status === 409 && err?.code === 'DUPLICATE_COOKIE',
      'Equivalent reordered cookie must fail with 409 DUPLICATE_COOKIE after lazy fingerprint backfill'
    );
    assert.equal(backfilledFpCount, 1, 'Lazy backfill must populate NULL cookie_fingerprint on migrated row');
    assert.equal(poolState[0].cookie_fingerprint, computeWorkspaceCookieHmac(normalizeCookiePlaintextForFingerprint(rawA), 1, Buffer.from(TEST_ENCRYPTION_KEY_HEX, 'hex')));

    const addedFresh = await addWorkspaceCookie(lazySql, 1, '_pinterest_sess=poolTokenBeta_222222; _auth=1', { label: 'Secondary', env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    assert.deepEqual([addedFresh.pool_size, addedFresh.cookie.id, addedFresh.cookie.label], [2, 11, 'Secondary']);
  });

  it('2. enforces anti-stampede hash-sorted ring failover on 401/3x412/429, sleeps MIN(auth_cooldown_until) ONLY when all K cooling, and flushes HOT per-cookie telemetry', async () => {
    const cookies4 = [1, 2, 3, 4].map((id) => ({
      id,
      label: `Cookie #${id}`,
      rawCookie: `_pinterest_sess=poolSess_${id}_abcdef12345; _auth=1`,
      isEnabled: true,
      cookieHealth: 'valid',
      authCooldownUntilMs: 0
    }));

    // Anti-stampede distribution across 20 shards: primary round-robin (5 each) + backups hash-distributed
    const primaryCounts = new Map();
    const firstBackupAfterC1 = new Set();
    for (let s = 0; s < 20; s++) {
      const ring = orderPoolForShard(cookies4, s);
      primaryCounts.set(ring[0].id, (primaryCounts.get(ring[0].id) || 0) + 1);
      if (ring[0].id === 1) firstBackupAfterC1.add(ring[1].id);
    }
    assert.deepEqual([primaryCounts.get(1), primaryCounts.get(2), primaryCounts.get(3), primaryCounts.get(4)], [5, 5, 5, 5]);
    assert.ok(firstBackupAfterC1.size >= 2, `Shards failing off Cookie #1 must spread across backups (got [${Array.from(firstBackupAfterC1).join(',')}])`);

    // Failover on 401, 3x 412, and 429 without sleeping while healthy backup exists + per-cookie HOT flush
    const sleeps = [];
    const poolDbRows = new Map(cookies4.map((c) => [c.id, { id: c.id, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_requests: 0 }]));
    const flushWrites = [];
    const poolSql = createMockSql((q, vals) => {
      if (/SELECT id, cookie_health,[\s\S]*auth_cooldown_until, is_enabled/i.test(q)) {
        return Array.from(poolDbRows.values()).map((r) => ({ ...r }));
      }
      if (/UPDATE workspace_cookie_pool[\s\S]*cookie_health = 'expired'/i.test(q)) {
        const cid = Number(vals[1]);
        if (poolDbRows.has(cid)) poolDbRows.get(cid).cookie_health = 'expired';
        return [];
      }
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_cooldown_until = GREATEST/i.test(q)) {
        const isCas = /aimd_target_rps/i.test(q);
        const [sec, cid] = [Number(isCas ? vals[4] : vals[0]), Number(isCas ? vals[5] : vals[1])];
        const iso = new Date(Date.now() + sec * 1000).toISOString();
        const row = poolDbRows.get(cid);
        if (row) Object.assign(row, { auth_cooldown_until: iso, ...(isCas ? { aimd_target_rps: Number(vals[0]), backoff_strike_count: Number(vals[1]), aimd_generation: Number(row.aimd_generation || 1) + 1 } : {}) });
        return [{ id: cid, aimd_target_rps: row?.aimd_target_rps ?? 2.0, aimd_generation: row?.aimd_generation ?? 1, backoff_strike_count: row?.backoff_strike_count ?? 0, auth_cooldown_until: iso }];
      }
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_daily_requests =/i.test(q)) {
        flushWrites.push({ count: Number(vals[0]), cookieId: Number(vals[2]), workspaceId: Number(vals[3]) });
        return [];
      }
      return [];
    });

    const sess = createShardCookiePoolSession({
      sql: poolSql, workspaceId: 1, cookies: cookies4, shardIndex: 0,
      sleepImpl: async (ms) => { sleeps.push(ms); }
    });
    const ringOrder = orderPoolForShard(cookies4, 0).map((c) => c.id);
    const [cFirst, cSecond, cThird, cFourth] = ringOrder;
    const triedOrder = [];

    const out = await sess.runWithCookieFailover(async (sel) => {
      triedOrder.push(sel.cookieId);
      if (sel.cookieId === cFirst) {
        await sel.authHooks.onAuthExpired({ reason: 'HTTP_401' });
        return { failover: true, status: 401 };
      }
      if (sel.cookieId === cSecond) {
        assert.equal((await sel.authHooks.onAuthFailure({ status: 412 })).handledExpiry, false);
        assert.equal((await sel.authHooks.onAuthFailure({ status: 412 })).handledExpiry, false);
        assert.equal((await sel.authHooks.onAuthFailure({ status: 412 })).handledExpiry, true);
        return { failover: true, status: 412 };
      }
      if (sel.cookieId === cThird) {
        await sel.authHooks.onAuthCooldown({ status: 429, retryAfterSec: 75, retryAfter: '75' });
        return { failover: true, status: 429 };
      }
      await sel.authHooks.onAuthSuccess();
      await sel.authHooks.onAuthSuccess();
      return { ok: true, usedCookieId: sel.cookieId };
    });

    assert.deepEqual([out.ok, out.cookieId, triedOrder, sleeps.length], [true, cFourth, ringOrder, 0]);
    assert.deepEqual([poolDbRows.get(cFirst).cookie_health, poolDbRows.get(cSecond).cookie_health, poolDbRows.get(cThird).cookie_health, poolDbRows.get(cFourth).cookie_health], ['expired', 'expired', 'valid', 'valid']);
    await sess.flushTelemetry();
    assert.deepEqual(flushWrites, [{ count: 2, cookieId: cFourth, workspaceId: 1 }], 'HOT flush must target strictly WHERE id = $cookieId');

    // Sleep MIN(auth_cooldown_until) ONLY when all K cookies are cooling
    const now = Date.now();
    const allCoolCookies = [
      { id: 21, rawCookie: '_pinterest_sess=coolSess21_abcdef123; _auth=1', isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: now + 50_000 },
      { id: 22, rawCookie: '_pinterest_sess=coolSess22_abcdef123; _auth=1', isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: now + 18_000 },
      { id: 23, rawCookie: '_pinterest_sess=coolSess23_abcdef123; _auth=1', isEnabled: true, cookieHealth: 'valid', authCooldownUntilMs: now + 90_000 }
    ];
    const coolSleeps = [];
    const coolSess = createShardCookiePoolSession({
      sql: null, workspaceId: 1, cookies: allCoolCookies, shardIndex: 0,
      sleepImpl: async (ms) => { coolSleeps.push(ms); }
    });
    const woke = await coolSess.selectActiveCookie({ allowSleepWhenAllCooling: true });
    assert.deepEqual([woke.ok, woke.cookieId, coolSleeps.length], [true, 22, 1]);
    assert.ok(coolSleeps[0] >= 15_000 && coolSleeps[0] <= 20_000, `Expected sleep for MIN(auth_cooldown_until) ~18s, got ${coolSleeps[0]}ms`);
  });

  it('3. enforces cookieId-isolated serpAuth412Counts, www_auth breaker + checkGuardOnStart in cluster-intel-http, and non-permanent cooldown in harvester-surfaces-helpers', async () => {
    // 3a. cookieId-isolated 412 expiry counters within the SAME workspace via unified authHooks
    const expiredIds = [];
    const serpSql = createMockSql((q, vals) => {
      if (/UPDATE workspace_cookie_pool[\s\S]*cookie_health = 'expired'/i.test(q)) expiredIds.push(Number(vals[1]));
      return [];
    });
    const hooksByCookie = new Map([
      [10, createWorkspacePinterestAuthHooks({ sql: serpSql, workspaceId: 1, cookieId: 10, cookieSource: 'workspace:1:pool:10' })],
      [20, createWorkspacePinterestAuthHooks({ sql: serpSql, workspaceId: 1, cookieId: 20, cookieSource: 'workspace:1:pool:20' })]
    ]);
    const makeSerpOpts = (cookieId) => ({
      workspaceId: 1, cookieId, cookieSource: `workspace:1:pool:${cookieId}`,
      authHooks: hooksByCookie.get(cookieId),
      keywordId: 10, keywordText: 'linen lamp', query: 'linen%20lamp',
      rawCookie: `_pinterest_sess=serpSess_${cookieId}_123456; _auth=1`,
      targetCount: 25, maxPages: 1, excludePromoted: true, excludeBoardsAndSuggestions: true,
      excludeIgnoredPins: true, ignoredPinSet: new Set(), skipGuestPass: true
    });
    await withMockedGlobalFetch(async () => new Response('412', { status: 412 }), async () => {
      assert.equal((await executeDualSerpPasses(serpSql, makeSerpOpts(10))).authFetchRes.authExpired, false);
      assert.equal((await executeDualSerpPasses(serpSql, makeSerpOpts(10))).authFetchRes.authExpired, false);
      assert.equal((await executeDualSerpPasses(serpSql, makeSerpOpts(20))).authFetchRes.authExpired, false);
      assert.equal((await executeDualSerpPasses(serpSql, makeSerpOpts(20))).authFetchRes.authExpired, false);
      assert.deepEqual(expiredIds, [], '2x412 on cookie 10 + 2x412 on cookie 20 must NOT cross-contaminate into 3x412 expiry');
      assert.equal((await executeDualSerpPasses(serpSql, makeSerpOpts(10))).authFetchRes.authExpired, true);
      assert.deepEqual(expiredIds, [10], '3rd 412 on cookie 10 must expire strictly cookie 10');
    });

    // 3b. cluster-intel-http: checkGuardOnStart=true default & www_auth breaker isolation from guest www
    resetAllPinterestCircuitBreakers();
    try {
      const defState = createZoneASeedAuthState({ sql: createMockSql(() => []), workspaceId: 1, cookieId: 5, cookieSource: 'workspace:1:pool:5' });
      assert.equal(defState.guardCheckedAt, 0, 'checkGuardOnStart must default to true (guardCheckedAt === 0)');

      for (let i = 0; i < 6; i++) globalPinterestAuthCircuitBreaker.recordFailure(500);
      assert.equal(globalPinterestAuthCircuitBreaker.state, 'OPEN');
      assert.equal(globalPinterestCircuitBreaker.state, 'CLOSED', 'Tripping www_auth breaker must NOT trip guest www breaker');

      const guestData = await fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/?p=1', {}, 1, {
        fetchImpl: async () => okJson({ resource_response: { data: [{ id: '123' }] } }),
        sleepImpl: async () => {}
      });
      assert.equal(guestData.resource_response.data.length, 1, 'Guest RelatedModulesResource must succeed while www_auth breaker is OPEN');
    } finally {
      resetAllPinterestCircuitBreakers();
    }

    // 3c. Non-permanent cooldown recovery in createZoneABurstRunner (harvester-surfaces-helpers.mjs)
    let dbCooldownIso = new Date(Date.now() + 40).toISOString();
    const burstSql = createMockSql((q) => (
      /FROM workspace_cookie_pool/i.test(q)
        ? [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: dbCooldownIso, auth_daily_date: '2026-12-20', auth_daily_requests: 0 }]
        : []
    ));
    const seenAuthModes = [];
    const burstRunner = createZoneABurstRunner({
      sql: burstSql, wid: 1, cookieSource: 'workspace:1:pool:1', surfaceDiagnostics: {},
      isRateLimitError: () => false,
      router: { canUseAuthSession: true, cookieId: 1, cookieSource: 'workspace:1:pool:1', requestJson: async () => ({ ok: true, status: 200 }) }
    });
    await burstRunner.runZoneABurst(async (r) => { seenAuthModes.push(r.canUseAuthSession); });
    assert.equal(seenAuthModes[0], false, 'Active cooldown must degrade burst to Guest temporarily');
    await new Promise((r) => setTimeout(r, 65));
    dbCooldownIso = null;
    assert.equal(burstRunner.isZoneADisabled(), false, 'Once cooldown expires, Zone-A must recover automatically (non-permanent)');
    await burstRunner.runZoneABurst(async (r) => { seenAuthModes.push(r.canUseAuthSession); });
    assert.equal(seenAuthModes[1], true, 'Recovered burst must resume Zone-A auth after cooldown expiry');
  });

  it('4. verifies Discovery Studio unhealthy pool banner, WS1===WSN cookie pool CRUD symmetry, and /settings (<=3,584 B) & /discover (<=7,168 B) SSR budgets with 0 cookie bytes', async () => {
    // 4a. Discovery Studio unhealthy pool banner expression in newborn-header-and-launchpad.mjs
    const nbHtml = getNewbornHeaderAndLaunchpadHtml();
    const bannerExprMatch = nbHtml.match(/<template x-if="(cookieStatus && [^"]+)">/);
    assert.ok(bannerExprMatch, 'Discovery Studio header must render cookieStatus unhealthy pool banner');
    const evalBanner = (cookieStatus) => vm.runInNewContext(`Boolean(${bannerExprMatch[1]})`, { cookieStatus });
    assert.equal(evalBanner({ has_cookie: false, cookie_health: 'missing', pool_size: 0, healthy_count: 0, cooling_count: 0 }), true);
    assert.equal(evalBanner({ has_cookie: true, cookie_health: 'expired', pool_size: 2, healthy_count: 0, cooling_count: 0, expired_count: 2 }), true);
    assert.equal(evalBanner({ has_cookie: false, misconfigured: true, cookie_health: 'decrypt_failed', pool_size: 1, healthy_count: 0, cooling_count: 0 }), true);
    assert.equal(evalBanner({ has_cookie: true, cookie_health: 'valid', pool_size: 2, healthy_count: 0, cooling_count: 0 }), true, 'Zero healthy & zero cooling pool must show banner');
    assert.equal(evalBanner({ has_cookie: true, cookie_health: 'valid', pool_size: 2, healthy_count: 1, cooling_count: 0 }), false, 'Healthy pool must hide banner');
    assert.equal(evalBanner({ has_cookie: true, cookie_health: 'valid', pool_size: 2, healthy_count: 0, cooling_count: 1 }), false, 'Cooling-only pool must NOT trigger permanent expired banner');

    // 4b. WS1 === WSN symmetry & isolation on /api/workspaces/cookies CRUD + SSR bootstrap byte ceilings
    const secretWs1 = '_pinterest_sess=SUPER_SECRET_WS1_COOKIE_TOKEN_AAA111; _auth=1';
    const secretWs2 = '_pinterest_sess=SUPER_SECRET_WS2_COOKIE_TOKEN_BBB222; _auth=1';
    const pools = { 1: [], 2: [] };
    let nextCid = 1;
    const appSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Growth', slug: 'growth', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspaces\s+WHERE id =/i.test(q)) {
        const id = Number(vals[0]);
        return id === 1 ? [{ id: 1, name: 'Default', is_default: true }] : (id === 2 ? [{ id: 2, name: 'Growth', is_default: false }] : []);
      }
      if (/INSERT INTO workspace_cookie_pool/i.test(q)) {
        const wid = Number(vals[0]);
        const row = { id: nextCid++, workspace_id: wid, label: vals[1], cookie_enc: vals[2], cookie_fingerprint: vals[3], is_enabled: Boolean(vals[4]), cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 };
        pools[wid].push(row);
        return [{ ...row }];
      }
      if (/UPDATE workspace_cookie_pool[\s\S]*SET label =/i.test(q)) {
        const [hasL, lbl, hasE, en, cid, wid] = vals;
        const row = (pools[Number(wid)] || []).find((r) => r.id === Number(cid));
        if (!row) return [];
        if (hasL) row.label = lbl;
        if (hasE) row.is_enabled = Boolean(en);
        return [{ ...row }];
      }
      if (/DELETE FROM workspace_cookie_pool[\s\S]*WHERE id =/i.test(q)) {
        const [cid, wid] = [Number(vals[0]), Number(vals[1])];
        const idx = (pools[wid] || []).findIndex((r) => r.id === cid);
        if (idx === -1) return [];
        pools[wid].splice(idx, 1);
        return [{ id: cid }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        const wid = /WHERE id =/i.test(q) ? Number(vals[1]) : Number(vals[0]);
        const list = pools[wid] || [];
        if (/WHERE id =/i.test(q)) {
          const hit = list.find((r) => r.id === Number(vals[0]));
          return hit ? [{ ...hit }] : [];
        }
        return list.map((r) => ({ ...r }));
      }
      if (/FROM workspace_settings/i.test(q)) {
        const wid = Number(vals[0] || 1);
        return [{ workspace_id: wid, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, default_serp_top_n: 25, min_repin_count: 1500, execution_mode: 'fleet', extraction_targets: {}, pin_graph_rules: {} }];
      }
      return [];
    });

    const app = makeTestApp({ sql: appSql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    try {
      const add1 = await app.inject({ method: 'POST', url: '/api/workspaces/cookies', headers: AUTH(1), payload: { cookie: secretWs1, label: 'WS1 A' } });
      const add2 = await app.inject({ method: 'POST', url: '/api/workspaces/cookies', headers: AUTH(2), payload: { cookie: secretWs2, label: 'WS2 A' } });
      assert.deepEqual([add1.statusCode, add2.statusCode], [201, 201]);
      const cid1 = add1.json().cookie.id;
      const cid2 = add2.json().cookie.id;

      // Cross-workspace PATCH & DELETE must fail closed with 404
      assert.equal((await app.inject({ method: 'PATCH', url: `/api/workspaces/cookies/${cid1}`, headers: AUTH(2), payload: { label: 'Hijack' } })).statusCode, 404);
      assert.equal((await app.inject({ method: 'DELETE', url: `/api/workspaces/cookies/${cid1}`, headers: AUTH(2) })).statusCode, 404);

      const list1 = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: AUTH(1) });
      const list2 = await app.inject({ method: 'GET', url: '/api/workspaces/cookies', headers: AUTH(2) });
      assert.deepEqual([list1.json().cookies.map((c) => c.id), list2.json().cookies.map((c) => c.id)], [[cid1], [cid2]]);
      for (const raw of [list1.body, list2.body]) {
        assert.equal(raw.includes('SUPER_SECRET') || raw.includes('enc:v1:') || raw.includes('cookie_fingerprint'), false, 'Pool wire response must leak 0 secret or fingerprint bytes');
      }

      // SSR bootstrap byte ceilings: /settings <= 3,584 B, /discover <= 7,168 B, 0 cookie bytes
      for (const wid of [1, 2]) {
        const ssrSet = await app.inject({ method: 'GET', url: '/settings', headers: AUTH(wid) });
        const ssrDisc = await app.inject({ method: 'GET', url: '/discover', headers: AUTH(wid) });
        assert.deepEqual([ssrSet.statusCode, ssrDisc.statusCode], [200, 200]);
        const setBoot = extractSsrBootstrap(ssrSet.body);
        const discBoot = extractSsrBootstrap(ssrDisc.body);
        assert.ok(setBoot.bytes <= 3584, `WS${wid} /settings SSR bootstrap exceeded 3,584 B: ${setBoot.bytes} B`);
        assert.ok(discBoot.bytes <= 7168, `WS${wid} /discover SSR bootstrap exceeded 7,168 B: ${discBoot.bytes} B`);
        for (const rawHtml of [ssrSet.body, ssrDisc.body]) {
          assert.equal(rawHtml.includes('SUPER_SECRET') || rawHtml.includes('enc:v1:') || rawHtml.includes('cookie_fingerprint'), false, `WS${wid} SSR HTML leaked secret/fingerprint bytes`);
        }
      }
    } finally {
      await app.close();
    }
  });

  it('5. preserves multi-cookie failover, 401 expiry & telemetry flush on POST /api/keywords/sync direct mode while isolating raw-cookie overrides', async () => {
    const raw10 = '_pinterest_sess=syncPoolTen_abcdef12345; _auth=1';
    const raw20 = '_pinterest_sess=syncPoolTwenty_xyz98765; _auth=1';
    const rawOv = '_pinterest_sess=syncExplicitOverride_999; _auth=1';
    const enc10 = encryptSecret(raw10, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const enc20 = encryptSecret(raw20, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const expiredIds = [];
    const flushedIds = [];

    const syncSql = createMockSql((q, vals) => {
      if (/FROM workspaces\s+WHERE id =/i.test(q)) return [{ id: 1, name: 'Default', is_default: true }];
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM workspace_cookie_pool/i.test(q) && /SELECT/i.test(q)) {
        return [
          { id: 10, workspace_id: 1, label: 'C10', cookie_enc: enc10, is_enabled: true, cookie_health: expiredIds.includes(10) ? 'expired' : 'valid', auth_cooldown_until: null, auth_daily_date: '2026-12-20', auth_daily_requests: 0 },
          { id: 20, workspace_id: 1, label: 'C20', cookie_enc: enc20, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: '2026-12-20', auth_daily_requests: 0 }
        ];
      }
      if (/UPDATE workspace_cookie_pool[\s\S]*cookie_health = 'expired'/i.test(q)) { expiredIds.push(Number(vals[1])); return []; }
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_daily_requests =/i.test(q)) { flushedIds.push(Number(vals[2])); return []; }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 5, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4, execution_mode: 'direct', extraction_targets: {}, pin_graph_rules: {} }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 55, keyword: 'linen lamp', category: 'Home', target_pin_count: 5, has_any_campaign_folder: true, metadata: {} }];
      if (/crawl_lease_token/i.test(q)) return [{ id: 55 }];
      return [];
    });

    const samplePins = Array.from({ length: 6 }, (_, i) => ({
      id: String(960000000001 + i), type: 'pin', title: `Direct Sync Lamp ${i + 1}`,
      images: { '736x': { url: `https://i.pinimg.com/736x/dd/ee/ff/${String(i).padStart(32, 'b')}.jpg` } }
    }));

    // 5a. Real POST /api/keywords/sync (execution_mode='direct') passes { cookie: activeCookie.rawCookie, resolvedCookie: activeCookie }
    const sentCookies = [];
    const app = makeTestApp({ sql: syncSql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
        sentCookies.push(ck);
        if (ck.includes('syncPoolTen_abcdef12345')) return new Response('expired', { status: 401 });
        return okJson({ resource_response: { data: { results: samplePins }, bookmark: '-end-' } });
      }, async () => {
        const res = await app.inject({
          method: 'POST', url: '/api/keywords/sync', headers: AUTH(1),
          payload: { keyword_id: 55, execution_mode: 'direct', force: true, max_serp_pins: 5, skip_top_enrich: true }
        });
        assert.equal(res.statusCode, 200, `Expected 200 on direct sync, got ${res.statusCode}: ${res.body}`);
        assert.equal(res.json().success, true);
        assert.ok(sentCookies.some((c) => c.includes('syncPoolTen_abcdef12345')), 'Direct sync must try primary pool cookie #10 first');
        assert.ok(sentCookies.some((c) => c.includes('syncPoolTwenty_xyz98765')), 'Direct sync must fail over to healthy backup cookie #20 on 401');
        assert.deepEqual(expiredIds, [10], 'Direct sync failover must persist cookie_health=expired strictly for #10');
        assert.deepEqual(flushedIds, [20], 'Direct sync failover must flush HOT auth_daily_requests strictly for #20');
      });
    } finally {
      await app.close();
    }

    // 5b. Explicit raw-cookie mismatch alongside pool resolvedCookie still isolates non-pool override (0 failover/DB mutations)
    const ovCookies = [];
    await withMockedGlobalFetch(async (_url, init) => {
      const ck = String(init?.headers?.Cookie || init?.headers?.cookie || '');
      ovCookies.push(ck);
      return ck ? new Response('expired', { status: 401 }) : okJson({ resource_response: { data: { results: samplePins }, bookmark: '-end-' } });
    }, async () => {
      await crawlKeywordSERP(syncSql, 55, {
        workspaceId: 1, force: true, max_serp_pins: 5, skip_top_enrich: true,
        cookie: rawOv,
        resolvedCookie: { cookieId: 20, rawCookie: raw20, source: 'workspace:1:pool:20' },
        env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
      });
      assert.ok(ovCookies.some((c) => c.includes('syncExplicitOverride_999')), 'Explicit raw-cookie override must be sent');
      assert.equal(ovCookies.some((c) => c.includes('syncPoolTen_abcdef12345') || c.includes('syncPoolTwenty_xyz98765')), false, 'Raw-cookie mismatch override must NOT fall back to workspace pool');
      assert.deepEqual([expiredIds, flushedIds], [[10], [20]], 'Non-pool override must NOT mutate pool expiry or telemetry');
    });
  });
});
