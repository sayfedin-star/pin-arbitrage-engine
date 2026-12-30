/**
 * tests/226-pr03-pidgets-auth-breaker-ssot.test.mjs
 *
 * PR-03 Pure-Behavioral Regression Suite (`<= 490 NL`, `0` `node:fs`, `0` public IPv4, LF-only):
 * 1. RFC-2 & C5-P1: L0 hosts, L2 Pidgets builders, `10M+`/`1.5K`/`1,234`/`null` parsing, pretriage projection
 * 2. RFC-1 C2/C4/C1: 30m HOT refresh, `/settings` >24h stale badge, pure-return signal probe (1 DB write), L3 fingerprint SSOT
 * 3. C6: HALF_OPEN probe fencing (`>=60s`), `600s` Pidgets fail-fast (0 resets), 5xx!=429, pre-AIMD short-circuit, fail-closed abort
 * 4. D1: `fleetPacing` across harvester/router/cluster-intel/runner, sibling failover, exempt-403, `initCookieSlotState`, `guestRouterView`
 * 5. I3: `urls-global-saves-policy` delegation to `auth-gate.mjs` + runtime legacy-alias rejection while `ci-redaction.mjs` still scrubs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PINTEREST_HOSTS, PINTEREST_ORIGINS, resolveCanonicalPinterestHost, resolvePinterestBreakerHostKey, isPidgetsHostAlias } from '../src/lib/pinterest-hosts.mjs';
import { buildPidgetsPinsInfoUrl, buildPidgetsUserPinsUrl, buildPidgetsBoardPinsUrl, buildPidgetsSectionPinsUrl } from '../src/core/pinterest/urls.mjs';
import { parseOptionalPidgetsMetric, parsePidgetsPinRecord } from '../src/core/pinterest/pin-pidgets-parser.mjs';
import { fetchBoardPinsPidgets } from '../src/core/pinterest/creators-pidgets.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { classifyPidgetsOpenBreaker } from '../src/core/pinterest/pin-pidgets-cooldown.mjs';
import { CircuitBreakerOpenError, createPinterestAuthCircuitBreaker, globalPidgetsCircuitBreaker, resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { pinterestFetch } from '../src/core/pinterest/client.mjs';
import { pretriageCandidatesWithPidgets } from '../src/modules/newborn/surface-pidgets-pretriage.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { executeNewbornHarvestPipeline } from '../src/modules/newborn/harvester-pipeline.mjs';
import { createGuestFallbackRouterView, syncRouterAuthDegradation } from '../src/modules/newborn/harvester-guest-fallback.mjs';
import { harvestZeroQueryPopularSurface } from '../src/modules/newborn/surface-trends.mjs';
import { DEFAULT_VALID_REFRESH_INTERVAL_MS, applyCookieCooldownTransition, reconcileCookieSlotWithDbRow } from '../src/modules/workspaces/cookie-state-machine.mjs';
import { persistVaultCookieValidSql, refreshVaultCookieCheckedAtSql } from '../src/modules/workspaces/auth-session-sql.mjs';
import { createWorkspacePinterestAuthHooks, createShardCookiePoolSession } from '../src/modules/workspaces/auth-session-guard.mjs';
import { computeCookieFingerprint, normalizeCookiePlaintextForFingerprint } from '../src/modules/workspaces/cookie-pool-sql.mjs';
import { encryptWorkspaceCookies } from '../scripts/encrypt-workspace-cookies.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { createZoneASeedAuthState, fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { defaultLivePinterestCookieProbe } from '../src/modules/workspaces/cookie-probe.mjs';
import { verifySameOriginBrowserOrApiRequest } from '../src/routes/urls-global-saves-policy.mjs';
import { inspectAuthConfig, verifyMachineApiKey, resolveTrustedRequestProtoForTest } from '../src/http/auth-gate.mjs';
import { redactCredentialSecrets, redactText } from '../src/lib/ci-redaction.mjs';
import { notifyVpsCacheInvalidate } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';
import { getSettingsCookieVaultCardHtml } from '../src/ui/settings/settings-cookie-pool.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { encryptSecret, buildWorkspaceCookieAad, computeWorkspaceCookieHmac } from '../src/lib/secret-crypto.mjs';
import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { withTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const COOKIE_A = '_pinterest_sess=pr03SessionAlpha_111111; _auth=1';
const COOKIE_B = '_pinterest_sess=pr03SessionBeta_222222; _auth=1';
const BreakerCtor = globalPidgetsCircuitBreaker.constructor;

describe('226.1 RFC-2 & C5-P1 — L0 Hosts, L2 Pidgets Builders, Metric Parsing & Pretriage', () => {
  it('normalizes hosts/breaker keys, builds canonical Pidgets URLs, parses 10M+/1.5K/1,234/null cleanly, and preserves pretriage projection', async () => {
    assert.deepEqual([PINTEREST_HOSTS.WIDGETS, PINTEREST_ORIGINS.WIDGETS, PINTEREST_ORIGINS.TRENDS, PINTEREST_ORIGINS.API], ['widgets.pinterest.com', 'https://widgets.pinterest.com', 'https://trends.pinterest.com', 'https://api.pinterest.com']);
    assert.deepEqual([resolveCanonicalPinterestHost('pidgets'), resolveCanonicalPinterestHost('https://widgets.pinterest.com/v3/pidgets/pins/info/'), resolveCanonicalPinterestHost('trends.pinterest.com'), resolvePinterestBreakerHostKey('www.pinterest.com', { isAuth: true }), resolvePinterestBreakerHostKey('widgets'), isPidgetsHostAlias('pidgets'), isPidgetsHostAlias('www.pinterest.com')], ['widgets.pinterest.com', 'widgets.pinterest.com', 'trends.pinterest.com', 'www_auth', 'pidgets', true, false]);
    assert.equal(buildPidgetsPinsInfoUrl(['10000000001', '10000000002']), 'https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=10000000001,10000000002');
    assert.equal(buildPidgetsUserPinsUrl('@Chef_A'), 'https://widgets.pinterest.com/v3/pidgets/users/chef_a/pins/');
    assert.equal(buildPidgetsBoardPinsUrl('@Chef_A', 'quick-dinners'), 'https://widgets.pinterest.com/v3/pidgets/boards/chef_a/quick-dinners/pins/');
    assert.equal(buildPidgetsSectionPinsUrl('sec_99'), 'https://widgets.pinterest.com/v3/pidgets/sections/sec_99/pins/');
    assert.deepEqual([parseOptionalPidgetsMetric('10M+'), parseOptionalPidgetsMetric('1.5K'), parseOptionalPidgetsMetric('1,234'), parseOptionalPidgetsMetric(null), parseOptionalPidgetsMetric(''), parseOptionalPidgetsMetric(-5)], [10_000_001, 1500, 1234, null, null, null]);
    const parsedPin = parsePidgetsPinRecord({ id: '910000000001', title: 'Oak Table', repin_count: '1.5K', comment_count: '1,234', aggregated_pin_data: { aggregated_stats: { saves: '10M+', done: null } }, pinner: { username: 'maker', follower_count: '1,234', pin_count: null } });
    assert.deepEqual([parsedPin.saves, parsedPin.repins, parsedPin.comments, parsedPin.done_count, parsedPin.pinner.follower_count, parsedPin.pinner.pin_count], [10_000_001, 1500, 1234, null, 1234, null]);

    resetAllPinterestCircuitBreakers();
    const boardRes = await withMockedGlobalFetch(async () => okJson({ data: { board: { id: 'b1', name: 'Dinners', pin_count: '1,234', follower_count: '1.5K' }, pins: [{ id: '910000000002', title: 'Pasta', aggregated_stats: { saves: '10M+' }, repin_count: '1.5K', comment_count: '1,234', done_count: null }] } }), () => fetchBoardPinsPidgets('chef_a', 'dinners'));
    assert.deepEqual([boardRes.ok, boardRes.pins[0].save_count, boardRes.pins[0].repin_count, boardRes.pins[0].comment_count, boardRes.pins[0].done_count], [true, 10_000_001, 1500, 1234, null]);

    const seenReq = [];
    const mockRouter = {
      pidgetsBreaker: new BreakerCtor({ host: 'pidgets' }),
      requestJson: async (url, opts) => {
        seenReq.push({ url, endpointKey: opts.endpointKey });
        return { ok: true, status: 200, data: { data: [{ id: '910000000003', title: 'Cozy Desk', link: 'https://shop.example.com/desk', aggregated_pin_data: { aggregated_stats: { saves: '10M+' } }, repin_count: '1.5K', pinner: { username: 'deskpro', follower_count: '1,234', pin_count: '250' }, board: { id: 'b9', name: 'Office', url: '/deskpro/office/' } }] } };
      }
    };
    const triaged = await pretriageCandidatesWithPidgets(['910000000003'], mockRouter);
    const item = triaged.get('910000000003');
    assert.deepEqual(seenReq, [{ url: buildPidgetsPinsInfoUrl(['910000000003']), endpointKey: 'pidgets' }]);
    assert.deepEqual([item.save_count, item.repin_count, item.pinner_followers, item.pinner_pin_count, item.clean_domain, item.board_name, item.has_explicit_saves, item.has_pidgets_repins], [10_000_001, 1500, 1234, 250, 'shop.example.com', 'Office', true, true]);
  });
});

describe('226.2 RFC-1 C2, C4 & C1 — 30m HOT Refresh, /settings Stale Badge, Pure Probe & Fingerprint SSOT', () => {
  it('throttles HOT valid refresh to 30m, never clobbers expired/decrypt_failed, and keeps untested-only persistVaultCookieValidSql', async () => {
    assert.equal(DEFAULT_VALID_REFRESH_INTERVAL_MS, 1_800_000);
    let fakeNow = Date.parse('2026-12-26T05:00:00.000Z');
    const sql = createMockSql(() => [{ cookie_checked_at: new Date(fakeNow).toISOString() }]);
    const hooks = createWorkspacePinterestAuthHooks({
      sql, workspaceId: 2, cookieId: 5, cookieSource: 'workspace:2:pool:5',
      cookieHealth: 'valid', cookieCheckedAt: '2026-12-26T04:00:00.000Z', nowFn: () => fakeNow
    });

    await hooks.onAuthSuccess({ skipTelemetry: true });
    const refreshes1 = sql.calls.filter((c) => /cookie_checked_at = NOW\(\)[\s\S]*AND cookie_health = 'valid'/i.test(c.sql));
    assert.equal(refreshes1.length, 1);
    assert.match(refreshes1[0].sql, /cookie_last_error = NULL/i);

    fakeNow += 10 * 60_000;
    await hooks.onAuthSuccess({ skipTelemetry: true });
    assert.equal(sql.calls.filter((c) => /AND cookie_health = 'valid'/i.test(c.sql)).length, 1, 'Must throttle within 30m');

    fakeNow += 25 * 60_000;
    await hooks.onAuthSuccess({ skipTelemetry: true });
    assert.equal(sql.calls.filter((c) => /AND cookie_health = 'valid'/i.test(c.sql)).length, 2, 'Must refresh after >=30m');

    let poolNow = fakeNow;
    const poolSql = createMockSql(() => [{ cookie_checked_at: new Date(poolNow).toISOString() }]);
    const poolSess = createShardCookiePoolSession({
      sql: poolSql, workspaceId: 2, shardIndex: 0, nowFn: () => poolNow,
      cookies: [{ id: 8, rawCookie: COOKIE_A, formattedCookie: COOKIE_A, cookieHealth: 'valid', cookieCheckedAt: '2026-12-26T04:00:00.000Z', isEnabled: true }]
    });
    const poolHooks = poolSess.getPrimaryAuthHooks();
    await poolHooks.onAuthSuccess({ skipTelemetry: true });
    poolNow += 10 * 60_000;
    await poolHooks.onAuthSuccess({ skipTelemetry: true });
    assert.equal(poolSql.calls.filter((c) => /AND cookie_health = 'valid'/i.test(c.sql)).length, 1);

    for (const badHealth of ['expired', 'decrypt_failed']) {
      const badSql = createMockSql(() => []);
      const badHooks = createWorkspacePinterestAuthHooks({
        sql: badSql, workspaceId: 2, cookieId: 6, cookieHealth: 'valid', cookieCheckedAt: '2026-12-26T00:00:00.000Z', nowFn: () => fakeNow
      });
      reconcileCookieSlotWithDbRow(badHooks.getState(), { is_enabled: true, cookie_health: badHealth, cookie_checked_at: '2026-12-26T01:00:00.000Z' }, { nowMs: fakeNow });
      await badHooks.onAuthSuccess({ skipTelemetry: true });
      assert.equal(badSql.calls.length, 0, `${badHealth} slot must never issue HOT valid refresh SQL`);
    }

    const guardSql = createMockSql(() => []);
    await persistVaultCookieValidSql(guardSql, 2, 7);
    await refreshVaultCookieCheckedAtSql(guardSql, 2, 7);
    assert.match(guardSql.calls[0].sql, /AND cookie_health = 'untested'/i);
    assert.match(guardSql.calls[1].sql, /AND cookie_health = 'valid'/i);
  });

  it('renders >24h stale verification badge markup and Alpine helpers on /settings for stale valid cookies', () => {
    const html = getSettingsCookieVaultCardHtml();
    assert.match(html, /data-cookie-stale-summary="true"[\s\S]*formatSummaryCookieStaleBadge\(\)/);
    assert.match(html, /data-cookie-stale-row="true"[\s\S]*formatCookieStaleBadge\(item\.cookie_checked_at\)/);

    const { appInstance } = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('settings').code, factoryExpr: 'window.settingsApp()', pathname: '/settings'
    });
    const now = Date.parse('2026-12-26T12:00:00.000Z');
    assert.deepEqual([appInstance.isCookieCheckStale('valid', '2026-12-25T12:00:00.000Z', now), appInstance.isCookieCheckStale('valid', '2026-12-25T11:30:00.000Z', now), appInstance.isCookieCheckStale('expired', '2026-12-20T00:00:00.000Z', now), appInstance.isCookieCheckStale('untested', '2026-12-20T00:00:00.000Z', now)], [false, true, false, false]);
    assert.deepEqual([appInstance.formatCookieStaleBadge('2026-12-25T11:30:00.000Z', now), appInstance.formatCookieStaleBadge('2026-12-25T06:00:00.000Z', now), appInstance.formatCookieStaleBadge('2026-12-24T00:00:00.000Z', now)], ['Stale check (>24h)', 'Stale check (30h ago)', 'Stale check (2d ago)']);
    appInstance.cookieHealth = 'valid';
    appInstance.cookieCheckedAt = '2026-12-26T10:00:00.000Z';
    appInstance.cookiePool = [
      { id: 1, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-26T10:00:00.000Z' },
      { id: 2, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-24T10:00:00.000Z' },
      { id: 3, is_enabled: false, cookie_health: 'valid', cookie_checked_at: '2026-12-20T10:00:00.000Z' }
    ];
    assert.deepEqual([appInstance.isSummaryCookieCheckStale(now), appInstance.formatSummaryCookieStaleBadge(now)], [true, '1 stale (>24h)']);
  });

  it('forwards AbortSignal in pure-return defaultLivePinterestCookieProbe (0 DB writes) and executes 1 DB write on /test + L3 fingerprint parity', async () => {
    const preAc = new AbortController();
    preAc.abort(new DOMException('client-closed', 'AbortError'));
    let preCalls = 0;
    const preRes = await defaultLivePinterestCookieProbe(COOKIE_A, { signal: preAc.signal, fetchImpl: async () => { preCalls++; return okJson({}); } });
    assert.deepEqual([preCalls, preRes.valid, preRes.inconclusive, preRes.aborted], [0, false, true, true]);

    const liveAc = new AbortController();
    let seenSignalAborted = false;
    const liveRes = await defaultLivePinterestCookieProbe(COOKIE_A, {
      signal: liveAc.signal,
      fetchImpl: (_u, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => { seenSignalAborted = true; reject(init.signal.reason); }, { once: true });
        setTimeout(() => liveAc.abort(new DOMException('disconnect', 'AbortError')), 10);
      })
    });
    assert.deepEqual([seenSignalAborted, liveRes.valid, liveRes.inconclusive, liveRes.aborted], [true, false, true, true]);

    const encCookie = encryptSecret(COOKIE_A, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    for (const sc of [
      { label: '412-expired', httpStatus: 412, expectedHealth: 'expired', expectedInconclusive: false, expectedErr: 'HTTP_412_LOGIN_REQUIRED', expectedCooldownWrites: 0 },
      { label: '429-inconclusive', httpStatus: 429, expectedHealth: 'valid', expectedInconclusive: true, expectedErr: 'HTTP_429', expectedCooldownWrites: 1 }
    ]) {
      let probeHealthUpdateCount = 0;
      let cooldownUpdateCount = 0;
      const routeSql = createMockSql((q, vals) => {
        if (/FROM workspaces\b/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'default', icon: 'home', is_default: true }];
        if (/UPDATE workspace_cookie_pool[\s\S]*SET aimd_target_rps =/i.test(q)) {
          cooldownUpdateCount += 1;
          return [{ id: 1, aimd_target_rps: Number(vals[0]), aimd_generation: 2, backoff_strike_count: Number(vals[1]), auth_cooldown_until: new Date(Date.now() + 15_000).toISOString() }];
        }
        if (/UPDATE workspace_cookie_pool/i.test(q)) {
          probeHealthUpdateCount += 1;
          const preserved = /COALESCE\(NULLIF\(cookie_health/i.test(q);
          return [{
            id: 1, workspace_id: 1, label: 'Primary', is_enabled: true,
            cookie_health: preserved ? 'valid' : vals[0], cookie_checked_at: '2026-12-26T05:00:00.000Z',
            cookie_last_error: preserved ? vals[0] : vals[1], auth_cooldown_until: null, auth_daily_date: '2026-12-26', auth_daily_requests: 0
          }];
        }
        if (/FROM workspace_cookie_pool/i.test(q)) {
          return [{ id: 1, workspace_id: 1, label: 'Primary', cookie_enc: encCookie, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-26T05:00:00.000Z', cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: '2026-12-26', auth_daily_requests: 0, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 }];
        }
        if (/FROM workspace_settings/i.test(q)) return [{ guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: 4 }];
        return [];
      });
      await withTestApp({ sql: routeSql, env: {} }, async (app) => {
        await withMockedGlobalFetch(async () => new Response('status', { status: sc.httpStatus }), async () => {
          const res = await app.inject({ method: 'POST', url: '/api/workspaces/cookies/1/test', headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }, payload: { execution_mode: 'direct' } });
          const body = res.json();
          assert.deepEqual([res.statusCode, probeHealthUpdateCount, cooldownUpdateCount, body.cookie_health, body.inconclusive, body.cookie_last_error], [200, 1, sc.expectedCooldownWrites, sc.expectedHealth, sc.expectedInconclusive, sc.expectedErr], sc.label);
        });
      });
    }

    const fpA = computeCookieFingerprint('_auth=1; _pinterest_sess=pr03ParityToken_777');
    const fpB = computeCookieFingerprint('_pinterest_sess=pr03ParityToken_777; _auth=1');
    assert.ok(fpA && fpA.length === 64 && fpA === fpB);
    const expectedHmac = computeWorkspaceCookieHmac(normalizeCookiePlaintextForFingerprint('_pinterest_sess=pr03ParityToken_777; _auth=1'), 1, Buffer.from(TEST_ENCRYPTION_KEY_HEX, 'hex'));
    const writtenFps = [];
    const encSql = createMockSql((q, vals) => {
      if (/to_regclass/i.test(q)) return [{ reg: 'workspace_cookie_pool', sm_reg: null, has_id_col: true, has_workspace_col: true, has_cookie_col: true, has_fingerprint_col: true, has_updated_at_col: true }];
      if (/SELECT id, workspace_id, cookie_enc, cookie_fingerprint/i.test(q)) return [{ id: 10, workspace_id: 1, cookie_enc: '_pinterest_sess=pr03ParityToken_777; _auth=1', cookie_fingerprint: null }];
      if (/UPDATE workspace_cookie_pool/i.test(q)) { writtenFps.push(vals[1]); return []; }
      return [];
    });
    const encSummary = await encryptWorkspaceCookies(encSql, { env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    assert.deepEqual([encSummary.encrypted, encSummary.fingerprintsBackfilled, writtenFps[0]], [1, 1, expectedHmac]);
  });
});

describe('226.3 C6 — HALF_OPEN Probe Fencing, 5xx Classification, Pre-AIMD Short-Circuit & Fail-Closed Abort', () => {
  it('fences stale HALF_OPEN probes, keeps spy-breaker compat, escalates without reset, separates 5xx from 429, avoids AIMD burn, and fails closed on abort', async () => {
    let now = 1_700_000_000_000;
    const b = createPinterestAuthCircuitBreaker({ baseCooldownMs: 10_000, nowFn: () => now, jitterRatio: 0 });
    assert.ok(b.probeTimeoutMs >= 60_000, `Default probeTimeoutMs must be >= 60000, got ${b.probeTimeoutMs}`);
    assert.equal(typeof b.canExecute(now), 'boolean');

    b.trip('HTTP 429', now);
    now += 15_000;
    const p1 = b.tryAcquireExecution(now);
    assert.deepEqual([p1.allowed, b.isHalfOpenProbeInFlight(now + 1000), b.tryAcquireExecution(now + 1000).allowed], [true, true, false]);

    now += b.probeTimeoutMs + 1000;
    const p2 = b.tryAcquireExecution(now);
    assert.ok(p2.allowed && p2.probeToken !== p1.probeToken);
    assert.deepEqual([b.releaseProbe(p1.probeToken), b.recordSuccess(now + 10, p1.probeToken)], [false, false]);
    b.recordFailure(500, now + 10, null, p1.probeToken);
    assert.deepEqual([b.getState().state, b.getState().probeToken, b.recordSuccess(now + 20, p2.probeToken), b.getState().state], ['HALF_OPEN', p2.probeToken, true, 'CLOSED']);

    let spyRecSuccess = 0;
    const spyBreaker = { isOpen: () => false, canExecute: () => true, recordSuccess: () => { spyRecSuccess++; }, recordFailure: () => {}, releaseProbe: () => {} };
    const spyRes = await pinterestFetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=910000000001', { circuitBreaker: spyBreaker, aimdController: null, fetchImpl: async () => okJson({ data: [] }) });
    assert.deepEqual([spyRes.status, spyRecSuccess], [200, 1]);

    const hoBreaker = new BreakerCtor({ host: 'pidgets', baseCooldownMs: 10_000, nowFn: () => now, jitterRatio: 0 });
    hoBreaker.trip('HTTP 429', now);
    now += 15_000;
    assert.equal(hoBreaker.canExecute(now), true);
    let [paceCalls, netCalls] = [0, 0];
    const spyAimd = { resolveAimdLane: () => 'widgets.pinterest.com', run: (_l, fn) => fn(), paceHostRequest: async () => { paceCalls++; }, recordSuccess: () => {}, recordFailure: () => {} };
    await assert.rejects(
      () => pinterestFetch('https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=910000000001', { circuitBreaker: hoBreaker, aimdController: spyAimd, fetchImpl: async () => { netCalls++; return okJson({}); } }),
      (err) => err instanceof CircuitBreakerOpenError
    );
    assert.deepEqual([paceCalls, netCalls], [0, 0], 'HALF_OPEN probe-in-flight must short-circuit BEFORE AIMD pacing');

    const b503 = new BreakerCtor({ host: 'pidgets', failureThreshold: 1, baseCooldownMs: 15_000, nowFn: () => now, jitterRatio: 0 });
    b503.recordFailure(503, now);
    assert.deepEqual(classifyPidgetsOpenBreaker(b503), { isRateLimited: false, status: 503, retryAfter: null });
    const batch503 = await fetchPinsBatchFromPidgets(['910000000010'], { circuitBreaker: b503, aimdController: null });
    const board503 = await fetchBoardPinsPidgets('chef_a', 'dinners', { circuitBreaker: b503 });
    assert.deepEqual([batch503.ok, batch503.rateLimited, batch503.get('910000000010')?.status, board503.status, board503.rate_limited], [false, false, 503, 503, false]);

    assert.deepEqual([globalPidgetsCircuitBreaker.baseCooldownMs, globalPidgetsCircuitBreaker.maxCooldownMs, globalPidgetsCircuitBreaker.maxRetryAfterMs], [600_000, 600_000, 600_000]);
    assert.equal('allowCooldownProbe' in globalPidgetsCircuitBreaker, false);
    const bFailFast = new BreakerCtor({ host: 'pidgets', immediateTripOn429: true, baseCooldownMs: 600_000, maxCooldownMs: 600_000, maxRetryAfterMs: 600_000, jitterRatio: 0 });
    let escResets = 0;
    let escFetches = 0;
    const origEscReset = bFailFast.reset.bind(bFailFast);
    bFailFast.reset = () => { escResets++; return origEscReset(); };
    const escOut = await fetchPinsBatchFromPidgets(['910000000020', ...Array.from({ length: 50 }, (_, i) => String(910000000021 + i))], {
      concurrency: 1, circuitBreaker: bFailFast, aimdController: null,
      fetchImpl: async () => { escFetches++; return new Response('429', { status: 429, headers: { 'retry-after': '15' } }); }
    });
    assert.deepEqual([escOut.ok, escOut.rateLimited, escFetches, escResets, bFailFast.getState().consecutiveTrips], [false, true, 1, 0, 1]);
    assert.ok(bFailFast.getRemainingCooldownMs() > 590_000 && escOut.retryAfter >= 595 && escOut.retryAfter <= 600);

    const ids100 = Array.from({ length: 100 }, (_, i) => String(910000000100 + i));
    const midAc = new AbortController();
    let chunkHits = 0;
    const abortOut = await fetchPinsBatchFromPidgets(ids100, {
      concurrency: 1, signal: midAc.signal, circuitBreaker: new BreakerCtor({ host: 'pidgets' }),
      aimdController: null,
      fetchImpl: async () => {
        chunkHits += 1;
        midAc.abort(new DOMException('stop', 'AbortError'));
        return okJson({ data: ids100.slice(0, 50).map((id) => ({ id, aggregated_stats: { saves: 50 } })) });
      }
    });
    assert.deepEqual([chunkHits, abortOut.ok, abortOut.failedChunks, abortOut.get(ids100[99])?.is_transient_error, abortOut.get(ids100[99])?.is_missing], [1, false, 1, true, false]);
  });
});

describe('226.4 D1 — Stage-7 & Related-Pins Parity, Failover, Exempt-403 & guestRouterView', () => {
  it('wires fleetPacing across router/harvester/crawlSeed/runner, fails over on breaker/unavailable, isolates exempt 403, inits validatedPersisted, and blocks ZERO_COOKIE on auth-only guestRouterView', async () => {
    const twoCookies = [
      { id: 1, rawCookie: COOKIE_A, formattedCookie: COOKIE_A, cookieHealth: 'valid', isEnabled: true },
      { id: 2, rawCookie: COOKIE_B, formattedCookie: COOKIE_B, cookieHealth: 'valid', isEnabled: true }
    ];

    const router4 = new NewbornCookieRouter({ cookies: twoCookies, workspaceId: 1, shardIndex: 0, shardTotal: 4, aimdController: null });
    const router1 = new NewbornCookieRouter({ cookies: twoCookies, workspaceId: 1, shardIndex: 0, shardTotal: 1, aimdController: null });
    const paceCfg4 = router4.poolSession.getPrimaryAuthHooks().getPacingConfig();
    assert.deepEqual([router4.shardTotal, router4.fleetPacing.enabled, router4.fleetPacing.activeShards, router1.fleetPacing], [4, true, 4, null]);
    assert.deepEqual([paceCfg4.pacingKey, paceCfg4.kEffective, paceCfg4.shardsPerCookie, paceCfg4.perShardIntervalMs, paceCfg4.minMs], ['www_auth:cookie:1', 2, 2, 1000, 900]);

    const encA = encryptSecret(COOKIE_A, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    const pipePaces = [];
    const pipeAimd = { resolveAimdLane: (_u, isAuth) => (isAuth ? 'www_auth' : 'www.pinterest.com'), run: (_l, fn) => fn(), paceHostRequest: async (_l, opts) => { pipePaces.push(opts); }, recordSuccess: () => {}, recordFailure: () => {} };
    const pipeSql = createMockSql((q) => (/FROM workspace_cookie_pool/i.test(q) && /SELECT/i.test(q) ? [{ id: 1, workspace_id: 1, label: 'P1', cookie_enc: encA, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-26T00:00:00Z' }] : []));
    await executeNewbornHarvestPipeline(pipeSql, {
      workspaceId: 1, seedQueries: ['cozy lamp'], shardMode: true, shardIndex: 0, shardTotal: 4,
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }, wsSettings: { guest_only_discovery: false }, preloadedRow: null,
      settingsOverrides: { discovery: { surfaces: { pin_serp_capsules: { enabled: true, max_pages: 1 }, fresh_boards: { enabled: false }, ideas_feeds: { enabled: false }, home_feed: { enabled: false } } } },
      routerOptions: { aimdController: pipeAimd, fetchImpl: async () => okJson({ resource_response: { data: { results: [] }, bookmark: '-end-' } }) }
    });
    assert.ok(pipePaces.some((p) => p?.pacingKey && p.minMs >= 1000), 'harvester-pipeline must wire fleetPacing for shardTotal=4');

    const poolMap = new Map();
    const crawlSql = createMockSql((q) => (
      /FROM workspace_cookie_pool/i.test(q) && /SELECT/i.test(q) ? [{ id: 1, workspace_id: 1, label: 'P1', cookie_enc: encA, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-26T00:00:00Z' }]
        : /FROM workspace_settings/i.test(q) ? [{ workspace_id: 1, guest_only_discovery: false, pin_graph_rules: { engine_mode: 'personalized' } }] : []
    ));
    await crawlSeed(crawlSql, { pin_id: '910000000555', workspace_id: 1, label: 'Lamp' }, {
      shardIndex: 0, shardTotal: 4, poolSessionByWorkspace: poolMap, skipDelay: true, skipEnrich: true,
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }, fetchImpl: async () => okJson({ resource_response: { data: [] } })
    });
    assert.ok(poolMap.get(1).getPrimaryAuthHooks().getPacingConfig().minMs >= 1000, 'crawlSeed must wire fleetPacing for shardTotal=4');

    const [prevTot, prevIdx, prevPins] = [process.env.SHARD_TOTAL, process.env.SHARD_INDEX, process.env.TARGET_PIN_ID];
    process.env.SHARD_TOTAL = '4';
    process.env.SHARD_INDEX = '1';
    process.env.TARGET_PIN_ID = '910000000554,910000000555';
    const seenRunnerCrawlOpts = [];
    try {
      const runSql = createMockSql((q) => (/UPDATE cluster_seeds[\s\S]*crawl_lease_token/i.test(q) ? [{ crawl_lease_token: 'tok-1' }] : []));
      await runClusterIntelligenceMain({
        getSql: () => runSql, sql: runSql, noRetrySql: runSql, sqlWithRetry: (fn) => fn(runSql), jobMode: 'crawl',
        buildTargetPinSeeds: (ids) => ids.map((id) => ({ pin_id: id, workspace_id: 1, campaign_links: [] })),
        crawlSeedFn: async (_s, _seed, opts) => { seenRunnerCrawlOpts.push(opts); return { totalCandidates: 0, cleanCompletion: true }; }
      });
    } finally {
      if (prevTot === undefined) delete process.env.SHARD_TOTAL; else process.env.SHARD_TOTAL = prevTot;
      if (prevIdx === undefined) delete process.env.SHARD_INDEX; else process.env.SHARD_INDEX = prevIdx;
      if (prevPins === undefined) delete process.env.TARGET_PIN_ID; else process.env.TARGET_PIN_ID = prevPins;
    }
    assert.deepEqual([seenRunnerCrawlOpts[0]?.shardIndex, seenRunnerCrawlOpts[0]?.shardTotal], [1, 4]);

    const seenFailoverCookies = [];
    const foRouter = new NewbornCookieRouter({ cookies: twoCookies, workspaceId: 1, shardIndex: 0, aimdController: null, fetchImpl: async (_u, init) => { seenFailoverCookies.push(init?.headers?.Cookie || ''); return okJson({ resource_response: { data: [] } }); } });
    foRouter.poolSession.getSlotById(1).circuitBreaker.trip('HTTP 503', { status: 503, isRateLimit: false });
    const fo1 = await foRouter.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.deepEqual([fo1.ok, fo1.usedAuthCookie, seenFailoverCookies[0].includes('pr03SessionBeta_222222')], [true, true, true]);

    const foRouter2 = new NewbornCookieRouter({ cookies: twoCookies, workspaceId: 1, shardIndex: 0, aimdController: null, fetchImpl: async (_u, init) => { seenFailoverCookies.push(init?.headers?.Cookie || ''); return okJson({ resource_response: { data: [] } }); } });
    foRouter2.poolSession.getSlotById(1).cooldownUntilMs = Date.now() + 60_000;
    const fo2 = await foRouter2.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', { endpointKey: 'related_modules' });
    assert.deepEqual([fo2.ok, fo2.usedAuthCookie, seenFailoverCookies[1].includes('pr03SessionBeta_222222')], [true, true, true]);

    // crawlSeed per-cookie breaker failover to healthy sibling cookie
    const crawlFoSess = createShardCookiePoolSession({ workspaceId: 1, cookies: twoCookies, shardIndex: 0 });
    crawlFoSess.getSlotById(1).circuitBreaker.trip('HTTP 503', { status: 503, isRateLimit: false });
    const crawlFoCookies = [];
    await crawlSeed(crawlSql, { pin_id: '910000000556', workspace_id: 1, label: 'Failover' }, {
      shardIndex: 0, shardTotal: 2, poolSessionByWorkspace: new Map([[1, crawlFoSess]]), skipDelay: true, skipEnrich: true,
      fetchImpl: async (_u, init) => { crawlFoCookies.push(init?.headers?.Cookie || ''); return okJson({ resource_response: { data: [] } }); }
    });
    assert.equal(crawlFoCookies[0]?.includes('pr03SessionBeta_222222'), true, 'crawlSeed must fail over to healthy sibling cookie on per-cookie breaker open');

    let ex403Calls = 0;
    const exRouter = new NewbornCookieRouter({ cookies: twoCookies, workspaceId: 1, shardIndex: 0, aimdController: null, fetchImpl: async () => { ex403Calls += 1; return new Response('Forbidden', { status: 403 }); } });
    const exRes = await exRouter.requestJson('https://widgets.pinterest.com/exempt-probe', { endpointKey: 'related_modules' });
    const exCd = applyCookieCooldownTransition({}, { status: 403, url: 'https://trends.pinterest.com/term_images/test' });
    assert.deepEqual([ex403Calls, exRes.status, exRouter.telemetry.cookieFailovers, exRouter.poolSession.getSlotById(1).cooldownUntilMs, exCd.triggered, exCd.exempt], [1, 403, 0, 0, false, true]);
    await assert.rejects(
      () => fetchWithRetry('https://widgets.pinterest.com/exempt-probe', { Cookie: COOKIE_A }, 2, { aimdController: null, sleepImpl: async () => {}, fetchImpl: async () => new Response('403', { status: 403 }) }),
      (e) => e.httpStatus === 403 && e.rateLimited === false && e.breakerExempt === true
    );

    const validRouter = new NewbornCookieRouter({ rawCookie: COOKIE_A, cookieId: 1, cookieHealth: 'valid', cookieCheckedAt: '2026-12-20T00:00:00Z' });
    const seedState = createZoneASeedAuthState({ cookieId: 1, cookieHealth: 'valid', cookieCheckedAt: '2026-12-20T00:00:00Z', checkGuardOnStart: true });
    assert.deepEqual([validRouter.poolSession.getActiveSlot().validatedPersisted, seedState.validatedPersisted, seedState.guardCheckedAt], [true, true, 0]);

    const wireUrls = [];
    const baseRouter = new NewbornCookieRouter({
      rawCookie: COOKIE_A, cookieId: 1, aimdController: null,
      fetchImpl: async (u) => { wireUrls.push(String(u)); return okJson({ trends: [{ term: 'cozy decor', normalized_term: 'cozy decor', percent_change: 120 }] }); }
    });
    syncRouterAuthDegradation(baseRouter, 'cookie_unhealthy');
    const guestView = createGuestFallbackRouterView(baseRouter, { reason: 'cookie_unhealthy' });
    const hfOut = await guestView.requestJson('https://www.pinterest.com/resource/UserHomefeedResource/get/?data=%7B%7D', { endpointKey: 'home_feed' });
    const zqOut = await harvestZeroQueryPopularSurface(guestView, { country: 'US' });
    assert.deepEqual([hfOut.ok, hfOut.skippedAuthOnly, baseRouter.getRedactedTelemetry().auth_degraded], [false, true, true]);
    assert.equal(wireUrls.some((u) => /UserHomefeedResource|SearchTabResource/i.test(u)), false, 'guestRouterView must make 0 wire calls on auth-only endpoints');
    assert.ok(zqOut.used_guest_fallback === true && wireUrls.some((u) => /trends\.pinterest\.com/i.test(u)), 'zero_query_popular must execute Trends guest fallback cleanly');
  });
});

describe('226.5 I3 — CSRF Delegation & Legacy Alias Clean-Break vs CI Redaction Preservation', () => {
  it('delegates urls-global-saves-policy to auth-gate.mjs and rejects legacy runtime auth aliases while ci-redaction still scrubs them', async () => {
    const trustedEnv = { TRUSTED_PROXY_CIDRS: '10.0.0.0/8', TRUST_CLOUDFLARE_HEADER: '1', ALLOWED_ORIGINS: 'https://panel.example.com,*' };
    const mkReq = (headers, peerIp = '10.0.0.5') => ({ protocol: 'http', socket: { remoteAddress: peerIp }, headers });

    assert.deepEqual(
      [
        resolveTrustedRequestProtoForTest(mkReq({ 'x-forwarded-proto': 'https' }, '10.0.0.5'), trustedEnv),
        resolveTrustedRequestProtoForTest(mkReq({ 'cf-visitor': '{"scheme":"https"}' }, '10.0.0.5'), trustedEnv),
        resolveTrustedRequestProtoForTest(mkReq({ 'x-forwarded-proto': 'https' }, '198.51.100.7'), trustedEnv)
      ],
      ['https:', 'https:', 'http:']
    );
    assert.deepEqual(verifySameOriginBrowserOrApiRequest(mkReq({ host: 'app.example.com', origin: 'http://app.example.com', 'x-forwarded-proto': 'https' }), trustedEnv), { allowed: false, reason: 'Origin scheme downgrade rejected.' });
    assert.deepEqual(verifySameOriginBrowserOrApiRequest(mkReq({ host: 'app.example.com', origin: 'https://panel.example.com', 'x-forwarded-proto': 'https' }), trustedEnv), { allowed: true });
    assert.deepEqual(verifySameOriginBrowserOrApiRequest(mkReq({ host: 'app.example.com', origin: 'https://evil.example.com', 'x-forwarded-proto': 'https' }), trustedEnv), { allowed: false, reason: 'Origin mismatch rejected.' });
    assert.deepEqual(verifySameOriginBrowserOrApiRequest(mkReq({ host: 'app.example.com', 'sec-fetch-site': 'cross-site' }), trustedEnv), { allowed: false, reason: 'Cross-site Sec-Fetch-Site header rejected.' });

    const legacyEnv = { NODE_ENV: 'production', ADMIN_KEY: 'leg_adm_1', INTERNAL_INGEST_KEY: 'leg_ing_2', PIN_ARBITRAGE_SECRET: 'leg_arb_3' };
    const cfg = inspectAuthConfig(legacyEnv);
    assert.deepEqual([cfg.primaryApiKey, cfg.misconfigured], ['', true]);
    assert.equal(verifyMachineApiKey({ headers: { 'x-api-key': 'leg_adm_1' } }, { ...legacyEnv, NODE_ENV: 'test' }).matched, false);
    assert.deepEqual(verifySameOriginBrowserOrApiRequest({ headers: { 'x-api-key': 'leg_ing_2' } }, { ...legacyEnv, NODE_ENV: 'test' }), { allowed: false, reason: 'Invalid API credentials.' });

    const [prevApi, prevPae] = [process.env.API_SECRET_KEY, process.env.PAE_INTERNAL_SECRET];
    let hookCalls = 0;
    try {
      process.env.API_SECRET_KEY = '';
      process.env.PAE_INTERNAL_SECRET = 'leg_pae_4';
      const invRes = await notifyVpsCacheInvalidate({ appPublicUrl: 'https://app.example.com', fetchImpl: async () => { hookCalls++; return okJson({}); } });
      assert.deepEqual([hookCalls, invRes.ok, invRes.skipped], [0, true, true]);
    } finally {
      if (prevApi === undefined) delete process.env.API_SECRET_KEY; else process.env.API_SECRET_KEY = prevApi;
      if (prevPae === undefined) delete process.env.PAE_INTERNAL_SECRET; else process.env.PAE_INTERNAL_SECRET = prevPae;
    }

    const rawSecretLog = 'ADMIN_KEY=leg_adm_1 INTERNAL_INGEST_KEY=leg_ing_2 PIN_ARBITRAGE_SECRET=leg_arb_3 PAE_INTERNAL_SECRET=leg_pae_4';
    const [scrubbedA, scrubbedB] = [redactCredentialSecrets(rawSecretLog), redactText(rawSecretLog, { force: true })];
    for (const token of ['leg_adm_1', 'leg_ing_2', 'leg_arb_3', 'leg_pae_4']) {
      assert.deepEqual([scrubbedA.includes(token), scrubbedB.includes(token)], [false, false], `Must scrub ${token}`);
    }
  });
});
