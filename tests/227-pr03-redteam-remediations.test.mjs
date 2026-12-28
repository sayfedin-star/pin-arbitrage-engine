/**
 * tests/227-pr03-redteam-remediations.test.mjs
 *
 * PR-03 Red-Team Remediation Behavioral Suite (`<= 490 NL`, `0` `node:fs`, `0` public IPv4, LF-only):
 * 1. BLOCKER-1: CircuitBreaker pre-trip CLOSED `recordSuccess(null, null)` while OPEN + HALF_OPEN fencing
 * 2. BLOCKER-2: Explicit `isRateLimit` / `HTTP 429` precedence over embedded 5xx/timeout substrings
 * 3. BLOCKER-3 & P2-8: `surface-pidgets-pretriage` 5xx!=429, negative metrics->null, `creators-pidgets` reason-only 503
 * 4. BLOCKER-4 & RT-3E.1 P2-1: Disconnect abort 0-DB-write safety across single/bulk probes & body-cancel aborts
 * 5. BLOCKER-5 & N1..N3: 30m HOT refresh transient rollback + fatal PG rethrow, N2 state gate, N3 hydrate, N1 preserve
 * 6. BLOCKER-6: `cluster-intel-runner` unsharded `shardTotal = 1` default vs explicit `SHARD_TOTAL=8`
 * 7. BLOCKER-7: `crawlSeed` default `seo_pure` sibling failover & Guest fallback on transient 1x/2x 412
 * 8. BLOCKER-8: `parseCleanMetric` / `parseOptionalPidgetsMetric` strictness & `B` suffix + cap semantics
 * 9. P2-1..P2-7, N4..N5 & RT-3E.1 P2-2: host prototype/evil-domain, `@` trim, pre-AIMD single probe, cooldown/abort, CSRF & ADMIN_KEY
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CircuitBreakerOpenError, globalPidgetsCircuitBreaker, resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { classifyPidgetsOpenBreaker, createFleetPidgetsCooldownState } from '../src/core/pinterest/pin-pidgets-cooldown.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { parseOptionalPidgetsMetric, parsePidgetsPinRecord } from '../src/core/pinterest/pin-pidgets-parser.mjs';
import { parseCleanMetric } from '../src/core/pinterest/pin-metrics.mjs';
import { fetchCreatorLatestPinsPidgets, fetchBoardPinsPidgets, fetchSectionPinsPidgets } from '../src/core/pinterest/creators-pidgets.mjs';
import { pretriageCandidatesWithPidgets } from '../src/modules/newborn/surface-pidgets-pretriage.mjs';
import { resolveCanonicalPinterestHost, isPidgetsHostAlias } from '../src/lib/pinterest-hosts.mjs';
import { buildPidgetsUserPinsUrl } from '../src/core/pinterest/urls.mjs';
import { pinterestFetch } from '../src/core/pinterest/client.mjs';
import { defaultLivePinterestCookieProbe, persistCookieProbeHealth } from '../src/routes/workspaces-cookie-probe.mjs';
import { initCookieSlotState, applyCookieSuccessTransition } from '../src/modules/workspaces/cookie-state-machine.mjs';
import { createShardCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import { updateWorkspaceCookieProbeHealthSql } from '../src/modules/workspaces/cookie-pool-sql.mjs';
import { loadWorkspaceCookiePool, resolvePrimaryCookieFromPoolRows } from '../src/modules/workspaces/cookie-pool.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { createZoneABurstRunner } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { issueSessionCookie, verifyCookieCsrf } from '../src/http/auth-gate.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { createFastifyApp } from '../src/server.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { withTestApp } from './helpers/test-app-lifecycle.mjs';

const BreakerCtor = globalPidgetsCircuitBreaker.constructor;
const COOKIE_A = '_pinterest_sess=rt227SessionAlpha_111111; _auth=1';
const COOKIE_B = '_pinterest_sess=rt227SessionBeta_222222; _auth=1';
const encCookie = (raw, wid = 1) => encryptSecret(raw, { aad: buildWorkspaceCookieAad(wid), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
const HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const mkPoolRow = (id, rawEnc) => ({
  id, workspace_id: 1, label: `C${id}`, cookie_enc: rawEnc, is_enabled: true,
  cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null,
  auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0
});

function mkCookieRouteSql(rows, { onEncSelect = null, onWrite = null } = {}) {
  let writes = 0;
  const cookieWriteIds = [];
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'default', is_default: true }];
    if (/^\s*(?:UPDATE|INSERT|DELETE)\b/i.test(q)) {
      writes++;
      if (/UPDATE\s+workspace_cookie_pool\b/i.test(q)) {
        cookieWriteIds.push(Number(vals[2] ?? vals[1]));
        return onWrite ? onWrite(q, vals) : [];
      }
      return [];
    }
    if (/FROM workspace_cookie_pool\b/i.test(q)) {
      if (/cookie_enc/i.test(q) && onEncSelect) onEncSelect();
      return rows.map((r) => ({ ...r }));
    }
    if (/FROM workspace_settings\b/i.test(q)) return [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
    return [];
  });
  return { sql, getWrites: () => writes, getCookieWriteIds: () => cookieWriteIds };
}

describe('227.1 BLOCKER-1 — CircuitBreaker Pre-Trip CLOSED recordSuccess(null, null) & HALF_OPEN Fencing', () => {
  it('blocks stale CLOSED recordSuccess(null, null) while OPEN, preserves untokened legacy reset, and fences HALF_OPEN null tokens', () => {
    let now = 1_700_000_000_000;
    const b = new BreakerCtor({ host: 'pidgets', immediateTripOn429: true, baseCooldownMs: 15_000, nowFn: () => now, jitterRatio: 0 });
    const [c1, c2] = [b.tryAcquireExecution(now), b.tryAcquireExecution(now)];
    assert.deepEqual([c1, c2], [{ allowed: true, probeToken: null }, { allowed: true, probeToken: null }]);

    b.recordFailure(429, now, null, c2.probeToken);
    const openUntilBefore = b.openUntil;
    assert.deepEqual([b.state, b.consecutiveTrips, b.isOpen(now)], ['OPEN', 1, true]);

    assert.equal(b.recordSuccess(null, null), false, 'Pre-trip CLOSED caller resolving 200 OK must not wipe OPEN breaker');
    assert.deepEqual([b.state, b.consecutiveTrips, b.openUntil, b.getRemainingCooldownMs(now)], ['OPEN', 1, openUntilBefore, 15_000]);

    assert.equal(b.recordSuccess(now + 100), true, 'Untokened legacy recordSuccess(now) must still reset');
    assert.deepEqual([b.state, b.consecutiveTrips, b.openUntil], ['CLOSED', 0, 0]);

    b.trip('HTTP 429', now);
    now += 20_000;
    const probe = b.tryAcquireExecution(now);
    assert.ok(probe.allowed && typeof probe.probeToken === 'number');
    assert.deepEqual([b.recordSuccess(now, null), b.releaseProbe(null)], [false, false]);
    b.recordFailure(500, now, null, null);
    assert.deepEqual([b.state, b.probeInFlight, b.releaseProbe(probe.probeToken)], ['HALF_OPEN', true, true]);
    assert.deepEqual([b.state, b.probeInFlight, b.recordSuccess(now, null), b.state], ['HALF_OPEN', false, false, 'HALF_OPEN']);
  });
});

describe('227.2 BLOCKER-2 — Explicit isRateLimit / HTTP 429 Precedence in Breaker & Classifier', () => {
  it('honors explicit isRateLimit & HTTP 429 precedence over embedded 5xx/timeout tokens and classifies explicit 503/false as non-429', () => {
    const now = 1_700_000_000_000;
    const mk = () => new BreakerCtor({ host: 'pidgets', baseCooldownMs: 15_000, nowFn: () => now, jitterRatio: 0 });
    const rlCases = [
      (b) => b.trip('Pidgets 429 after 500 pins', { now, status: 429, isRateLimit: true }),
      (b) => b.trip('Rate limit after 500 pins HTTP 429', 30_000),
      (b) => b.trip('Pidgets timeout after 500 pins', { now, isRateLimit: true })
    ];
    for (const runTrip of rlCases) {
      const b = mk();
      runTrip(b);
      const cls = classifyPidgetsOpenBreaker(b);
      assert.deepEqual([cls.isRateLimited, cls.status, cls.retryAfter > 0], [true, 429, true]);
    }
    const b503 = mk();
    b503.trip('Upstream HTTP 429-like outage', { now, status: 503 });
    const bFalse = mk();
    bFalse.trip('HTTP 429 non-rl', { now, isRateLimit: false });
    assert.deepEqual(classifyPidgetsOpenBreaker(b503), { isRateLimited: false, status: 503, retryAfter: null });
    assert.deepEqual(classifyPidgetsOpenBreaker(bFalse), { isRateLimited: false, status: 503, retryAfter: null });
  });
});

describe('227.3 BLOCKER-3 & P2-8 — Pretriage 5xx!=429, Negative Metrics & creators-pidgets Reason-Only 503', () => {
  it('propagates 503 open breaker without 429 mislabel, parses negative metrics as null, and handles reason-only 503 in creators-pidgets', async () => {
    const now = 1_700_000_000_000;
    const b503 = new BreakerCtor({ host: 'pidgets', failureThreshold: 1, baseCooldownMs: 15_000, nowFn: () => now, jitterRatio: 0 });
    b503.recordFailure(503, now);
    let wireCalls = 0;
    const openMap = await pretriageCandidatesWithPidgets(['910000000301', '910000000302'], {
      pidgetsBreaker: b503,
      requestJson: async () => { wireCalls++; return { ok: true, status: 200, data: { data: [] } }; }
    });
    assert.deepEqual([wireCalls, openMap.breakerOpen, openMap.rateLimited, openMap.lastStatus, openMap.retryAfter, openMap.failedBatches >= 1], [0, true, false, 503, null, true]);

    const negMap = await pretriageCandidatesWithPidgets(['910000000303'], {
      pidgetsBreaker: new BreakerCtor({ host: 'pidgets' }),
      requestJson: async () => ({
        ok: true, status: 200,
        data: {
          data: [{
            id: '910000000303', title: 'Neg Metrics',
            aggregated_pin_data: { aggregated_stats: { saves: -10 } }, repin_count: '-4',
            pinner: { username: 'neg_user', follower_count: -50, pin_count: '-2' },
            board: { id: 'b1', name: 'B', url: '/neg_user/b/', pin_count: -1, follower_count: -9 }
          }]
        }
      })
    });
    const rec = negMap.get('910000000303');
    assert.deepEqual([rec.save_count, rec.has_explicit_saves, rec.repin_count, rec.pinner_followers, rec.pinner_pin_count, rec.board_pin_count, rec.board_follower_count], [null, false, null, null, null, null, null]);

    const reasonOnly503 = { host: 'pidgets', state: 'OPEN', lastTripReason: 'HTTP 503 Service Unavailable', isOpen: () => true, canExecute: () => false, getRemainingCooldownMs: () => 15_000 };
    resetAllPinterestCircuitBreakers();
    await withMockedGlobalFetch(async () => new Response('<rss/>', { status: 200 }), async () => {
      const [cRes, bRes, sRes] = await Promise.all([
        fetchCreatorLatestPinsPidgets('chef_a', { circuitBreaker: reasonOnly503 }),
        fetchBoardPinsPidgets('chef_a', 'dinners', { circuitBreaker: reasonOnly503 }),
        fetchSectionPinsPidgets('sec_503', { circuitBreaker: reasonOnly503 })
      ]);
      assert.deepEqual([[cRes.status, cRes.rate_limited], [bRes.status, bRes.rate_limited], [sRes.status, sRes.rate_limited]], [[503, false], [503, false], [503, false]]);
    });
  });
});

describe('227.4 BLOCKER-4 & RT-3E.1 P2-1 — Disconnect Abort 0-DB-Write Safety Across Single/Bulk & Live Probe', () => {
  it('writes 0 DB rows on disconnect abort across single & bulk /cookies/*/test including custom probeFn & pre-aborted decryptFailed', async () => {
    const emitDisconnect = () => requestContextStorage.getStore()?.request?.raw?.emit('aborted');

    // 1. Single route: custom probeFn disconnects & returns WITHOUT `aborted: true` -> 0 DB writes
    const s1 = mkCookieRouteSql([mkPoolRow(1, encCookie(COOKIE_A))]);
    await withTestApp({
      sql: s1.sql,
      env: {
        PINTEREST_COOKIE_PROBE_FN: async (_raw, opts) => {
          emitDisconnect();
          assert.equal(opts.signal.aborted, true);
          return { valid: false, inconclusive: true, status: 0, error: 'PROBE_ABORTED' };
        }
      }
    }, async (app) => {
      const r = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/1/test', headers: HDR, payload: {} });
      assert.deepEqual([r.statusCode, s1.getWrites(), r.json().is_valid, r.json().inconclusive], [200, 0, false, true]);
    });

    // 2. Single route: pre-aborted decryptFailed -> 0 DB writes
    let ab2 = false;
    const s2 = mkCookieRouteSql([mkPoolRow(1, 'enc:v1:corrupted-ciphertext')], { onEncSelect: () => { if (!ab2) { ab2 = true; emitDisconnect(); } } });
    await withTestApp({ sql: s2.sql, env: {} }, async (app) => {
      const r = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/1/test', headers: HDR, payload: {} });
      assert.deepEqual([r.statusCode, s2.getWrites(), r.json().is_valid, r.json().inconclusive], [200, 0, false, true]);
    });

    // 3. Bulk route (Semaphore(4)): slot #1 completes & writes [1], slot #2 disconnects -> in-flight #2/#3/#4 & queued decryptFailed #5 write 0 rows
    let slot1Done;
    const waitSlot1 = new Promise((r) => { slot1Done = r; });
    const rows3 = [mkPoolRow(1, encCookie(COOKIE_A)), mkPoolRow(2, encCookie(COOKIE_B)), mkPoolRow(3, encCookie(COOKIE_A)), mkPoolRow(4, encCookie(COOKIE_B)), mkPoolRow(5, 'enc:v1:corrupted-ciphertext')];
    const s3 = mkCookieRouteSql(rows3, {
      onWrite: (_q, vals) => {
        slot1Done();
        return [{ ...rows3[0], cookie_health: vals[0], cookie_checked_at: '2026-12-26T06:00:00.000Z', cookie_last_error: null }];
      }
    });
    let probes3 = 0;
    await withTestApp({
      sql: s3.sql,
      env: {
        PINTEREST_COOKIE_PROBE_FN: async (_raw, opts) => {
          probes3++;
          if (opts.cookieId === 1) return { valid: true };
          await waitSlot1;
          if (opts.cookieId === 2) {
            emitDisconnect();
            assert.equal(opts.signal.aborted, true);
          }
          return { valid: false, inconclusive: true, status: 0, error: 'PROBE_ABORTED' };
        }
      }
    }, async (app) => {
      const r = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: HDR, payload: {} });
      const b3 = r.json();
      assert.deepEqual([r.statusCode, probes3, s3.getCookieWriteIds(), b3.results.length <= 1, b3.results.every((x) => x.cookie_id === 1)], [200, 4, [1], true, true]);
    });

    // 4. Bulk route: pre-aborted decryptFailed -> 0 DB writes, 0 results
    let ab4 = false;
    const s4 = mkCookieRouteSql([mkPoolRow(1, 'enc:v1:corrupted-ciphertext')], { onEncSelect: () => { if (!ab4) { ab4 = true; emitDisconnect(); } } });
    await withTestApp({ sql: s4.sql, env: {} }, async (app) => {
      const r = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: HDR, payload: {} });
      assert.deepEqual([r.statusCode, s4.getWrites(), r.json().results.length], [200, 0, 0]);
    });

    // 5. defaultLivePinterestCookieProbe disconnecting during response body cancel on 401/412/503/redirect
    for (const status of [401, 412, 503, 302]) {
      const ac = new AbortController();
      const probeRes = await defaultLivePinterestCookieProbe(COOKIE_A, {
        signal: ac.signal,
        fetchImpl: async () => ({
          ok: false, status,
          headers: new Headers(status === 302 ? { location: 'https://www.pinterest.com/login/' } : {}),
          bodyUsed: false,
          body: { cancel: async () => { ac.abort(new DOMException('disconnect', 'AbortError')); } }
        })
      });
      assert.deepEqual([probeRes.aborted, probeRes.inconclusive, probeRes.valid], [true, true, false], `status=${status}`);
    }
  });
});

describe('227.5 BLOCKER-5 & N1..N3 — 30m HOT Refresh Rollback, State Hygiene & Startup Hydration', () => {
  it('rolls back lastValidRefreshAtMs on transient DB error in pool & single hooks, rethrows fatal PG errors, and enforces N1..N3', async () => {
    const initIso = '2026-12-26T04:00:00.000Z';
    const initMs = Date.parse(initIso);
    for (const mode of ['pool', 'single']) {
      let fakeNow = Date.parse('2026-12-26T05:00:00.000Z');
      let attempt = 0;
      const sql = createMockSql((q) => {
        if (/AND cookie_health = 'valid'/i.test(q)) {
          attempt++;
          if (attempt === 1) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
          if (attempt === 2) return [{ cookie_checked_at: new Date(fakeNow).toISOString() }];
          throw Object.assign(new Error('column missing'), { code: '42703' });
        }
        return [];
      });
      const hooks = mode === 'pool'
        ? createShardCookiePoolSession({
            sql, workspaceId: 2, shardIndex: 0, nowFn: () => fakeNow,
            cookies: [{ id: 11, rawCookie: COOKIE_A, formattedCookie: COOKIE_A, cookieHealth: 'valid', cookieCheckedAt: initIso, isEnabled: true }]
          }).getPrimaryAuthHooks()
        : createWorkspacePinterestAuthHooks({
            sql, workspaceId: 2, cookieId: 11, cookieSource: 'workspace:2:pool:11',
            cookieHealth: 'valid', cookieCheckedAt: initIso, nowFn: () => fakeNow
          });

      await hooks.onAuthSuccess({ skipTelemetry: true });
      assert.equal(hooks.getState().lastValidRefreshAtMs, initMs, `${mode}: transient failure must roll back lastValidRefreshAtMs`);
      fakeNow += 1_000;
      await hooks.onAuthSuccess({ skipTelemetry: true });
      assert.deepEqual([attempt, hooks.getState().lastValidRefreshAtMs], [2, fakeNow], `${mode}: next call must retry immediately`);
      fakeNow += 31 * 60_000;
      await assert.rejects(() => hooks.onAuthSuccess({ skipTelemetry: true }), (e) => e?.code === '42703', `${mode}: fatal PG error must rethrow`);
    }

    // N2: applyCookieSuccessTransition on expired / decrypt_failed / disabled slot
    for (const spec of [{ health: 'expired', isEnabled: true }, { health: 'decrypt_failed', isEnabled: true }, { health: 'untested', isEnabled: false }]) {
      const st = initCookieSlotState({}, { cookieId: 1, health: spec.health, isEnabled: spec.isEnabled });
      const tr = applyCookieSuccessTransition(st, { canPersistValid: true });
      assert.deepEqual([tr.shouldPersistValid, tr.shouldRefreshValid, st.validatedPersisted], [false, false, false]);
    }

    // N3: decryptPoolCookieRow preserves cookieCheckedAt so startup slots hydrate lastValidRefreshAtMs
    const recentIso = '2026-12-26T05:50:00.000Z';
    const rawRow = { ...mkPoolRow(21, encCookie(COOKIE_A)), cookie_health: 'valid', cookie_checked_at: recentIso };
    const loadSql = createMockSql((q) => (/FROM workspace_cookie_pool/i.test(q) ? [rawRow] : /FROM workspace_settings/i.test(q) ? [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }] : []));
    const loadedPool = await loadWorkspaceCookiePool(loadSql, 1, { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const primaryRow = resolvePrimaryCookieFromPoolRows([rawRow], 1, { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    assert.deepEqual([loadedPool.cookies[0].cookieCheckedAt, primaryRow.cookieCheckedAt], [recentIso, recentIso]);
    const startupSess = createShardCookiePoolSession({ sql: createMockSql(), workspaceId: 1, cookies: loadedPool.cookies, shardIndex: 0, nowFn: () => Date.parse('2026-12-26T06:00:00.000Z') });
    assert.equal(startupSess.getSlotById(21).lastValidRefreshAtMs, Date.parse(recentIso));

    // N1: updateWorkspaceCookieProbeHealthSql(..., { preserveHealth: true }) preserves cookie_checked_at
    const n1Row = { id: 21, workspace_id: 1, label: 'P', is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: 'HTTP_429' };
    const n1Sql = createMockSql((q) => (/UPDATE workspace_cookie_pool|FROM workspace_cookie_pool/i.test(q) ? [n1Row] : /FROM workspace_settings/i.test(q) ? [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }] : []));
    await updateWorkspaceCookieProbeHealthSql(n1Sql, 1, 21, { cookieHealth: 'expired', cookieLastError: 'HTTP_429', preserveHealth: true });
    assert.equal(/cookie_checked_at\s*=\s*NOW\(\)/i.test(n1Sql.calls[0].sql), false);
    const persistedN1 = await persistCookieProbeHealth(n1Sql, 1, 21, 'expired', 'HTTP_429', { preserveHealth: true });
    assert.equal(persistedN1.checkedAt, null);
  });
});

describe('227.6 BLOCKER-6 — cluster-intel-runner Unsharded shardTotal = 1 vs Explicit SHARD_TOTAL', () => {
  it('forwards shardTotal: 1 when unsharded and shardTotal: 8 when SHARD_TOTAL=8', async () => {
    const keys = ['SHARD_TOTAL', 'WORKER_TOTAL', 'SHARD_INDEX', 'WORKER_INDEX', 'SHARD_NUMBER', 'TARGET_PIN_ID'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const runWith = async (envPatch) => {
      for (const k of keys) delete process.env[k];
      Object.assign(process.env, { TARGET_PIN_ID: '910000000601', ...envPatch });
      const seen = [];
      const sql = createMockSql((q) => (/UPDATE cluster_seeds[\s\S]*crawl_lease_token/i.test(q) ? [{ crawl_lease_token: 'tok-6' }] : []));
      await runClusterIntelligenceMain({
        getSql: () => sql, sql, noRetrySql: sql, sqlWithRetry: (fn) => fn(sql), jobMode: 'crawl',
        buildTargetPinSeeds: (ids) => ids.map((id) => ({ pin_id: id, workspace_id: 1, campaign_links: [] })),
        crawlSeedFn: async (_s, _seed, opts) => { seen.push(opts.shardTotal); return { totalCandidates: 0, cleanCompletion: true }; }
      });
      return seen[0];
    };
    try {
      assert.deepEqual([await runWith({}), await runWith({ SHARD_TOTAL: '8', SHARD_INDEX: '0' })], [1, 8]);
    } finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });
});

describe('227.7 BLOCKER-7 — crawlSeed Sibling Failover & Guest Fallback on Transient 1x/2x 412', () => {
  it('fails over to healthy sibling cookie on 1x/2x 412 without expiring slot #1 and falls back cleanly to Guest when all slots 412', async () => {
    const mkCrawlSql = () => createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ workspace_id: 1, guest_only_discovery: false, pin_graph_rules: { engine_mode: 'personalized' } }] : []));
    const twoCookies = [
      { id: 1, rawCookie: COOKIE_A, formattedCookie: COOKIE_A, cookieHealth: 'valid', isEnabled: true },
      { id: 2, rawCookie: COOKIE_B, formattedCookie: COOKIE_B, cookieHealth: 'valid', isEnabled: true }
    ];

    const sess1 = createShardCookiePoolSession({ workspaceId: 1, cookies: twoCookies, shardIndex: 0 });
    const reqLog1 = [];
    for (const [idx, pinId] of ['910000000701', '910000000702'].entries()) {
      const res = await crawlSeed(mkCrawlSql(), { pin_id: pinId, workspace_id: 1, label: `S${idx}` }, {
        shardIndex: 0, shardTotal: 1, poolSessionByWorkspace: new Map([[1, sess1]]), skipDelay: true, skipEnrich: true,
        fetchImpl: async (url, init) => {
          const ck = init?.headers?.Cookie || '';
          reqLog1.push({ url: String(url), ck });
          if (ck.includes('rt227SessionAlpha_111111')) return new Response('Login required', { status: 412 });
          return okJson({ resource_response: { data: [{ id: String(920000000700 + idx), type: 'pin', title: 'SEO Ok' }], bookmark: '-end-' } });
        }
      });
      assert.deepEqual([res.totalPagesFetched > 0, res.failed, res.authFailed], [true, false, false]);
      assert.deepEqual([sess1.getSlotById(1).expired, sess1.getSlotById(1).degraded, sess1.getSlotById(1).consecutive412Count], [false, false, idx + 1]);
    }
    assert.ok(reqLog1.some((r) => r.ck.includes('rt227SessionBeta_222222') && r.url.includes('RelatedModulesResource')));

    const sess2 = createShardCookiePoolSession({ workspaceId: 1, cookies: twoCookies, shardIndex: 0 });
    const reqLog2 = [];
    const guestRes = await crawlSeed(mkCrawlSql(), { pin_id: '910000000703', workspace_id: 1, label: 'All412' }, {
      shardIndex: 0, shardTotal: 1, poolSessionByWorkspace: new Map([[1, sess2]]), skipDelay: true, skipEnrich: true,
      fetchImpl: async (url, init) => {
        const ck = init?.headers?.Cookie || '';
        reqLog2.push({ url: String(url), ck });
        if (ck) return new Response('Login required', { status: 412 });
        return okJson({ resource_response: { data: [{ id: '920000000799', type: 'pin', title: 'Guest Pin' }], bookmark: '-end-' } });
      }
    });
    assert.deepEqual([guestRes.totalPagesFetched > 0, guestRes.failed, guestRes.authFailed], [true, false, false]);
    assert.deepEqual([sess2.getSlotById(1).expired, sess2.getSlotById(2).expired], [false, false]);
    assert.ok(reqLog2.some((r) => !r.ck && r.url.includes('RelatedPinFeedResource')));
  });
});

describe('227.8 BLOCKER-8 — parseCleanMetric / parseOptionalPidgetsMetric Strictness & B Suffix', () => {
  it('rejects bare + and malformed suffixed strings as null/has_explicit_saves:false and parses B suffix with cap semantics', () => {
    for (const raw of ['+', ' + ', ',+', '12abcm', '1.5xK', '1.5fooM', '1.2.3k', '123 hello m']) {
      const rec = parsePidgetsPinRecord({ id: '910000000801', aggregated_stats: { saves: raw } });
      assert.deepEqual([parseCleanMetric(raw, null), parseOptionalPidgetsMetric(raw), rec.saves, rec.has_explicit_saves], [null, null, null, false], `raw=${JSON.stringify(raw)}`);
    }
    assert.deepEqual([
      parseCleanMetric('1.5B', null, { preserveCeiling: true, cap: 0 }),
      parseOptionalPidgetsMetric('1.5B'),
      parseCleanMetric('1.5B', null, { cap: 10_000_000 }),
      parseCleanMetric('1.5B', null, { cap: 5_000_000 }),
      parseCleanMetric('1.5B', null, { cap: 5_000_000, preserveCeiling: true })
    ], [1_500_000_000, 1_500_000_000, 10_000_000, 5_000_000, 5_000_001]);
  });
});

describe('227.9 P2 Fold-In & RT-3E.1 P2-2 — Hosts, URLs, Pre-AIMD Single Probe, Cooldown/Abort, Burst Runner, CSRF & ADMIN_KEY', () => {
  it('enforces P2-1..P2-7, N4..N5, CSRF fullUrl HTTPS downgrade rejection, and ADMIN_KEY fail-closed boot', async () => {
    assert.deepEqual([resolveCanonicalPinterestHost('constructor'), resolveCanonicalPinterestHost('__proto__'), resolveCanonicalPinterestHost('toString')], ['www.pinterest.com', 'www.pinterest.com', 'www.pinterest.com']);
    assert.deepEqual([isPidgetsHostAlias('https://widgets.evil.com/x'), isPidgetsHostAlias('https://widgets.pinterest.com.evil.com/x'), isPidgetsHostAlias('widgets.pinterest.co.uk')], [false, false, true]);
    assert.equal(buildPidgetsUserPinsUrl('  @Chef_A '), 'https://widgets.pinterest.com/v3/pidgets/users/chef_a/pins/');

    let now4 = 1_700_000_000_000;
    const expBreaker = new BreakerCtor({ host: 'pidgets', baseCooldownMs: 10_000, nowFn: () => now4, jitterRatio: 0 });
    expBreaker.trip('HTTP 429', now4);
    now4 += 15_000;
    let [pace4, fetch4] = [0, 0];
    const asyncAimd = { resolveAimdLane: () => 'widgets.pinterest.com', run: (_l, fn) => fn(), paceHostRequest: async () => { pace4++; await new Promise((r) => setTimeout(r, 15)); }, recordSuccess: () => {}, recordFailure: () => {} };
    const settled4 = await Promise.allSettled([0, 1, 2].map(() => pinterestFetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=910000000901', { circuitBreaker: expBreaker, aimdController: asyncAimd, fetchImpl: async () => { fetch4++; return okJson({ data: [] }); } })));
    assert.deepEqual([pace4, fetch4, settled4.filter((s) => s.status === 'fulfilled').length, settled4.filter((s) => s.status === 'rejected' && s.reason instanceof CircuitBreakerOpenError).length], [1, 1, 1, 2]);

    let now5 = 1_700_000_000_000;
    const b5 = new BreakerCtor({ host: 'pidgets', immediateTripOn429: true, baseCooldownMs: 15_000, nowFn: () => now5, jitterRatio: 0 });
    let allowProbeCalls5 = 0;
    const origAllow5 = b5.allowCooldownProbe.bind(b5);
    b5.allowCooldownProbe = (...args) => { allowProbeCalls5++; return origAllow5(...args); };
    await fetchPinsBatchFromPidgets(['910000000902'], {
      cooldownRecovery: true, circuitBreaker: b5, aimdController: null, paceMinMs: 0, paceMaxMs: 0,
      maxCooldownBudgetMs: 60_000, backoffScheduleMs: [15_000], deadlineMs: now5 + 40_000, nowFn: () => now5, randomFn: () => 0,
      cooldownSleepFn: async () => { now5 += 45_000; },
      fetchImpl: async () => new Response('429', { status: 429, headers: { 'retry-after': '15' } })
    });
    assert.deepEqual([allowProbeCalls5, b5.state], [0, 'OPEN']);

    const ids100 = Array.from({ length: 100 }, (_, i) => String(910000001000 + i));
    const b6 = new BreakerCtor({ host: 'pidgets', failureThreshold: 1, baseCooldownMs: 15_000, jitterRatio: 0 });
    let [paceSleeps6, fetchCalls6] = [0, 0];
    const out6 = await fetchPinsBatchFromPidgets(ids100, {
      cooldownRecovery: true, circuitBreaker: b6, aimdController: null, paceMinMs: 1200, paceMaxMs: 1500, retryDelayMs: 0,
      sleepFn: async () => { paceSleeps6++; },
      fetchImpl: async () => { fetchCalls6++; return new Response('503', { status: 503 }); }
    });
    assert.deepEqual([paceSleeps6, fetchCalls6, out6.rateLimited, out6.failedChunks, out6.get(ids100[99])?.status], [0, 1, false, 2, 503]);

    const cdState7 = createFleetPidgetsCooldownState({ maxCooldownBudgetMs: 60_000 });
    const ac7 = new AbortController();
    const b7 = new BreakerCtor({ host: 'pidgets', immediateTripOn429: true, baseCooldownMs: 15_000, jitterRatio: 0 });
    await fetchPinsBatchFromPidgets(['910000000903'], {
      cooldownRecovery: true, signal: ac7.signal, circuitBreaker: b7, aimdController: null,
      paceMinMs: 0, paceMaxMs: 0, cooldownState: cdState7, randomFn: () => 0,
      cooldownSleepFn: async () => { ac7.abort(new DOMException('cancel', 'AbortError')); throw ac7.signal.reason; },
      fetchImpl: async () => new Response('429', { status: 429, headers: { 'retry-after': '15' } })
    });
    assert.deepEqual([cdState7.remainingBudgetMs, cdState7.cooldownAttempt, cdState7.exhausted], [60_000, 0, false]);

    let n4Calls = 0;
    const n4Runner = createZoneABurstRunner({
      sql: createMockSql(), wid: 1, isRateLimitError: () => false,
      router: { canUseAuthSession: true, hasInitialAuthCookie: true, poolSession: { size: 1, selectActiveCookie: async () => ({ ok: false, aborted: true, reason: 'aborted', status: 499 }) } }
    });
    await assert.rejects(() => n4Runner.runZoneABurst(async () => { n4Calls++; }), (e) => e?.name === 'AbortError');
    assert.equal(n4Calls, 0);

    const [diagPool, diagSingle] = [{}, {}];
    const poolRouterN5 = { canUseAuthSession: true, hasInitialAuthCookie: true, poolSession: { size: 1, selectActiveCookie: async () => ({ ok: true, cookieId: 1 }) } };
    await createZoneABurstRunner({ sql: createMockSql(), wid: 1, router: poolRouterN5, surfaceDiagnostics: diagPool, isRateLimitError: () => false }).runZoneABurst(async () => { poolRouterN5.canUseAuthSession = false; });
    const singleSqlN5 = createMockSql((q) => (/FROM workspace_cookie_pool/i.test(q) ? [{ id: 1, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-26T00:00:00Z', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }] : []));
    const singleRouterN5 = { canUseAuthSession: true, hasInitialAuthCookie: true, cookieId: 1, cookieSource: 'workspace:1:pool:1', requestJson: async () => ({ ok: true, status: 200 }), flushTelemetry: async () => {} };
    await createZoneABurstRunner({ sql: singleSqlN5, wid: 1, router: singleRouterN5, surfaceDiagnostics: diagSingle, isRateLimitError: () => false }).runZoneABurst(async () => { singleRouterN5.canUseAuthSession = false; });
    assert.deepEqual([diagPool.auth_degraded, diagSingle.auth_degraded], [true, true]);

    const csrfEnv = { NODE_ENV: 'test', API_SECRET_KEY: TEST_API_KEY, SHIELD_PIN: '246810' };
    const issued = issueSessionCookie(csrfEnv);
    const csrfRes = verifyCookieCsrf({ fullUrl: 'https://app.example.com/api/workspaces/cookies', csrfToken: issued.csrfToken, headers: { 'x-csrf-token': issued.csrfToken, host: 'app.example.com', origin: 'http://app.example.com' } }, csrfEnv);
    assert.deepEqual([csrfRes.ok, csrfRes.status, csrfRes.error, csrfRes.reason], [false, 403, 'CSRF_REJECTED', 'Origin scheme downgrade rejected.']);

    const [prevAdm, prevApi] = [process.env.ADMIN_KEY, process.env.API_SECRET_KEY];
    process.env.ADMIN_KEY = 'legacy_admin_only_secret_999';
    delete process.env.API_SECRET_KEY;
    const prodApp = createFastifyApp({ NODE_ENV: 'production', ENVIRONMENT: 'production', SQL_CLIENT: createMockSql() });
    try {
      const rKey = await prodApp.inject({ method: 'GET', url: '/api/workspaces', headers: { 'x-api-key': 'legacy_admin_only_secret_999' } });
      const rAnon = await prodApp.inject({ method: 'GET', url: '/api/workspaces' });
      assert.deepEqual([rKey.statusCode, rKey.json().error, rAnon.statusCode, rAnon.json().error], [503, 'AUTH_MISCONFIGURED', 503, 'AUTH_MISCONFIGURED']);
    } finally {
      await prodApp.close();
      if (prevAdm === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prevAdm;
      if (prevApi === undefined) delete process.env.API_SECRET_KEY; else process.env.API_SECRET_KEY = prevApi;
    }
  });
});
