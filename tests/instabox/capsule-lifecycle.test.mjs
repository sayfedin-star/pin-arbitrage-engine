/**
 * tests/instabox/capsule-lifecycle.test.mjs
 *
 * Comprehensive offline behavioral unit tests for `scripts/instabox/{http-client,lifecycle,lease}.mjs`:
 * - 100% export coverage across all 3 modules (`0` dead exports, `0` `node:fs`).
 * - Official InstaBox Free-Tier compliance: deterministic 60s `ci-wake-<machineId>-<bucket60s>`
 *   idempotency keys (distinct from `edge-wake-`), `paused`/`suspended` -> `/resume` (+ `/start` fallback),
 *   `stopped` -> `/start`, transitional-state non-interference (`pausing`/`suspending`/`stopping`/
 *   `resuming`/`starting`), HTTP 429 `Retry-After` (seconds, HTTP-date, JSON), HTTP 409 conflict
 *   polling & max-run cooldown waits up to `1320`s (22m), and ZERO `/suspend` or `GET /activity-leases`.
 * - Job-level activity leases (`PUT`/`DELETE`, TTL `[60, 3600]`, collision-free `<=96`-char IDs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTABOX_DEFAULTS,
  waitMs,
  resolveNonNegMs,
  resolvePosInt,
  clampLeaseTtlSeconds,
  buildCiWakeIdempotencyKey,
  generateLeaseId,
  sanitizeShellToken,
  sanitizeAppDir,
  shaMatches,
  buildAuthHeaders,
  parseRetryAfterSeconds,
  fetchInstaBoxJson,
  parseCliArgs
} from '../../scripts/instabox/http-client.mjs';
import {
  TRANSITIONAL_MACHINE_STATES,
  probeInstaBoxPostgresReady,
  ensureInstaBoxMachineReady
} from '../../scripts/instabox/lifecycle.mjs';
import {
  acquireActivityLease,
  releaseActivityLease,
  wakeAndLease,
  recoverMachine
} from '../../scripts/instabox/lease.mjs';

const jsonRes = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers }
});

describe('InstaBox Capsule — HTTP Utilities, Free-Tier Lifecycle & Job-Level Activity Leases', () => {
  it('1. validates pure utilities: 60s ci-wake keys, [60,3600] TTL clamping, Retry-After parsing, sanitizers & CLI arg parser', async () => {
    assert.equal(INSTABOX_DEFAULTS.defaultLeaseTtlSeconds, 3600);
    assert.equal(INSTABOX_DEFAULTS.maxCooldownWaitSec, 1320);

    await waitMs(1);
    assert.equal(resolveNonNegMs('0', 50), 0);
    assert.equal(resolveNonNegMs('-1', 50), 50);
    assert.equal(resolvePosInt('7', 3), 7);
    assert.equal(resolvePosInt('0', 3), 3);

    // TTL strictly clamped [60, 3600]
    assert.equal(clampLeaseTtlSeconds(undefined), 3600);
    assert.equal(clampLeaseTtlSeconds(10), 60);
    assert.equal(clampLeaseTtlSeconds(60), 60);
    assert.equal(clampLeaseTtlSeconds(1800), 1800);
    assert.equal(clampLeaseTtlSeconds(99999), 3600);
    assert.equal(clampLeaseTtlSeconds('not-a-number'), 3600);

    // Deterministic 60s bucketed ci-wake idempotency key
    const t0 = 1_760_000_040_000;
    const keyA = buildCiWakeIdempotencyKey('m_ci_1', t0);
    const keyB = buildCiWakeIdempotencyKey('m_ci_1', t0 + 19_000);
    const keyNext = buildCiWakeIdempotencyKey('m_ci_1', t0 + 60_000);
    assert.equal(keyA, `ci-wake-m_ci_1-${Math.floor(t0 / 60_000)}`);
    assert.equal(keyA, keyB);
    assert.notEqual(keyA, keyNext);

    // Collision-free <= 96-char lease IDs
    const idA = generateLeaseId({ label: 'x'.repeat(120), githubRunId: '9876543210', pid: 42 });
    const idB = generateLeaseId({ label: 'x'.repeat(120), githubRunId: '9876543210', pid: 42 });
    assert.notEqual(idA, idB);
    assert.ok(idA.length <= 96 && idB.length <= 96);
    assert.match(idA, /-r9876543210-p42-[0-9a-f]{8}$/);

    assert.equal(sanitizeShellToken('pae-postgres_1', 'fallback'), 'pae-postgres_1');
    assert.equal(sanitizeShellToken('bad; rm -rf /', 'fallback'), 'fallback');
    assert.equal(sanitizeAppDir('/data/app/', '/data/app'), '/data/app');
    assert.equal(sanitizeAppDir('/data/../etc', '/data/app'), '/data/app');
    assert.equal(shaMatches('abcdef123456', 'abcdef1'), true);
    assert.equal(shaMatches('not-a-sha', ''), false);
    assert.deepEqual(buildAuthHeaders('tok_1'), { Authorization: 'Bearer tok_1', 'X-API-Key': 'tok_1' });

    // Retry-After seconds, HTTP-date, JSON retry fields & cooldownUntil
    assert.equal(parseRetryAfterSeconds('12', null, t0), 12);
    assert.equal(parseRetryAfterSeconds(new Date(t0 + 42_000).toUTCString(), null, t0), 42);
    assert.equal(parseRetryAfterSeconds(null, { retry_after_seconds: 18 }, t0), 18);
    assert.equal(parseRetryAfterSeconds(null, { error: { retryAfterSeconds: 27 } }, t0), 27);
    assert.equal(parseRetryAfterSeconds(null, { cooldownUntil: new Date(t0 + 300_000).toISOString() }, t0), 300);
    assert.equal(parseRetryAfterSeconds(null, {}, t0), null);

    // fetchInstaBoxJson handles OK JSON and network errors gracefully
    const okFetch = await fetchInstaBoxJson(async () => jsonRes({ ok: true }, 200, { 'Retry-After': '7' }), 'http://127.0.0.1/test');
    assert.deepEqual([okFetch.ok, okFetch.status, okFetch.retryAfterHeader, okFetch.data.ok], [true, 200, '7', true]);
    const errFetch = await fetchInstaBoxJson(async () => { throw new Error('ECONNREFUSED'); }, 'http://127.0.0.1/test');
    assert.deepEqual([errFetch.ok, errFetch.status], [false, 0]);
    assert.match(errFetch.error, /ECONNREFUSED/);

    // parseCliArgs: flags override env, null-prototype flags, blocks __proto__
    const parsed = parseCliArgs(
      ['wake-and-lease', '--machine-id', 'm_flag', '--ttl-seconds=45', '--reason=fleet-run', '--json', '--__proto__=bad'],
      { INSTABOX_API_KEY: 'ibk_env', INSTABOX_MACHINE_ID: 'm_env', INSTABOX_MAX_COOLDOWN_WAIT_SEC: '900' }
    );
    assert.equal(Object.getPrototypeOf(parsed.flags), null);
    assert.equal('__proto__' in parsed.flags, false);
    assert.deepEqual(
      [parsed.subcommand, parsed.apiKey, parsed.machineId, parsed.ttlSeconds, parsed.label, parsed.maxCooldownWaitSec, parsed.json],
      ['wake-and-lease', 'ibk_env', 'm_flag', 60, 'fleet-run', 900, true]
    );
  });

  it('2. skips cleanly on 24/7 VPS (no apiKey), skips wake when already running, and waits out all 5 transitional states with 0 conflicting wakes', async () => {
    const noKeyRes = await ensureInstaBoxMachineReady({ apiKey: '', env: {} });
    assert.deepEqual([noKeyRes.skipped, noKeyRes.reason, noKeyRes.liveProbeCount], [true, 'no_api_key', 0]);

    const noKeyPg = await probeInstaBoxPostgresReady({ apiKey: '', env: {} });
    assert.deepEqual([noKeyPg.ready, noKeyPg.skipped], [false, true]);

    // Already running -> 0 wake POSTs, runs PG16 exec probe
    const runningReqs = [];
    const runningRes = await ensureInstaBoxMachineReady({
      apiKey: 'ibk_live',
      machineId: 'm_run',
      fetchImpl: async (url, init = {}) => {
        runningReqs.push({ method: init.method || 'GET', url: String(url) });
        if (String(url).endsWith('/exec')) return jsonRes({ exitCode: 0, stdout: '' });
        return jsonRes({ state: 'running' });
      },
      sleepFn: async () => {},
      logger: { log() {} }
    });
    assert.deepEqual([runningRes.wokeMachine, runningRes.wakeAttempts, runningRes.pgReady], [false, 0, true]);
    assert.equal(runningReqs.some((r) => /\/(resume|start|suspend)$/.test(r.url)), false);

    // All 5 transitional states settle via GET polling with ZERO conflicting wake POSTs
    assert.deepEqual([...TRANSITIONAL_MACHINE_STATES].sort(), ['pausing', 'resuming', 'starting', 'stopping', 'suspending']);
    for (const st of TRANSITIONAL_MACHINE_STATES) {
      let getCount = 0;
      const postUrls = [];
      const res = await ensureInstaBoxMachineReady({
        apiKey: 'ibk_live',
        machineId: `m_${st}`,
        transitionPollIntervalMs: 0,
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if ((init.method || 'GET') === 'POST' && !u.endsWith('/exec')) postUrls.push(u);
          if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
          getCount += 1;
          return jsonRes({ state: getCount < 3 ? st : 'running' });
        },
        sleepFn: async () => {},
        logger: { log() {} }
      });
      assert.deepEqual([res.initialState, res.finalState, res.waitedTransitionPolls, postUrls.length], [st, 'running', 2, 0]);
    }
  });

  it('3. routes paused/suspended -> POST /resume (with /start fallback) and stopped -> POST /start using 60s ci-wake keys (0 /suspend or GET /activity-leases)', async () => {
    const fixedNow = 1_760_000_120_000;
    const expectedKey = `ci-wake-m_life-${Math.floor(fixedNow / 60_000)}`;

    // (a) paused -> POST /resume succeeds directly
    const pausedCalls = [];
    let pausedGets = 0;
    const pausedRes = await ensureInstaBoxMachineReady({
      apiKey: 'ibk_live',
      machineId: 'm_life',
      nowFn: () => fixedNow,
      sleepFn: async () => {},
      logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        pausedCalls.push({ method: init.method || 'GET', url: u, key: init?.headers?.['Idempotency-Key'] || null });
        if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
        if (u.includes('/operations/')) return jsonRes({ state: 'succeeded' });
        if (u.endsWith('/resume')) return jsonRes({ id: 'op_res_1', state: 'running' }, 202);
        pausedGets += 1;
        return jsonRes({ state: pausedGets === 1 ? 'paused' : 'running' });
      }
    });
    assert.deepEqual([pausedRes.wokeMachine, pausedRes.wakeAction, pausedRes.pgReady], [true, 'resume', true]);
    const resumeCall = pausedCalls.find((c) => c.url.endsWith('/resume'));
    assert.equal(resumeCall?.key, expectedKey);
    assert.equal(pausedCalls.some((c) => c.url.endsWith('/suspend') || (c.method === 'GET' && c.url.includes('/activity-leases'))), false);

    // (b) suspended -> POST /resume returns 404 -> safe fallback to POST /start with SAME ci-wake key
    const fbCalls = [];
    let fbGets = 0;
    const fbRes = await ensureInstaBoxMachineReady({
      apiKey: 'ibk_live',
      machineId: 'm_life',
      nowFn: () => fixedNow,
      sleepFn: async () => {},
      logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        fbCalls.push({ method: init.method || 'GET', url: u, key: init?.headers?.['Idempotency-Key'] || null });
        if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
        if (u.endsWith('/resume')) return jsonRes({ error: { code: 'not_found' } }, 404);
        if (u.endsWith('/start')) return jsonRes({ id: 'op_st_1', state: 'succeeded' }, 200);
        fbGets += 1;
        return jsonRes({ state: fbGets === 1 ? 'suspended' : 'running' });
      }
    });
    assert.deepEqual([fbRes.wokeMachine, fbRes.wakeAction], [true, 'start']);
    assert.equal(fbCalls.find((c) => c.url.endsWith('/resume'))?.key, expectedKey);
    assert.equal(fbCalls.find((c) => c.url.endsWith('/start'))?.key, expectedKey);

    // (c) stopped -> POST /start directly
    const stopCalls = [];
    let stopGets = 0;
    const stopRes = await ensureInstaBoxMachineReady({
      apiKey: 'ibk_live',
      machineId: 'm_life',
      nowFn: () => fixedNow,
      sleepFn: async () => {},
      logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        stopCalls.push({ method: init.method || 'GET', url: u, key: init?.headers?.['Idempotency-Key'] || null });
        if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
        if (u.endsWith('/start')) return jsonRes({ id: 'op_st_2', state: 'succeeded' }, 200);
        stopGets += 1;
        return jsonRes({ state: stopGets === 1 ? 'stopped' : 'running' });
      }
    });
    assert.deepEqual([stopRes.wokeMachine, stopRes.wakeAction], [true, 'start']);
    assert.equal(stopCalls.some((c) => c.url.endsWith('/resume')), false);
  });

  it('4. honors HTTP 429 Retry-After, polls HTTP 409 operation conflicts, waits out 22m max-run cooldowns & re-wakes on mid-transition PG probe', async () => {
    let clockMs = 1_760_000_500_000;
    const sleeps = [];
    const fakeSleep = async (ms) => { sleeps.push(ms); clockMs += ms; };
    let phase = 0;
    let pgCalls = 0;
    const polledOps = [];

    const res = await ensureInstaBoxMachineReady({
      apiKey: 'ibk_live',
      machineId: 'm_retry',
      nowFn: () => clockMs,
      sleepFn: fakeSleep,
      maxCooldownWaitSec: 1320,
      wakeRetryDelayMs: 0,
      pgReadyRetryDelayMs: 0,
      logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const m = init.method || 'GET';
        if (u.includes('/operations/')) {
          polledOps.push(u);
          return jsonRes({ state: 'succeeded' });
        }
        if (u.endsWith('/exec')) {
          pgCalls += 1;
          if (pgCalls === 1) return jsonRes({ error: { code: 'machine_not_running' } }, 409);
          return jsonRes({ exitCode: 0 });
        }
        if (m === 'POST' && u.endsWith('/resume')) {
          phase += 1;
          if (phase === 1) {
            return jsonRes({ error: { code: 'rate_limited', retryAfterSeconds: 11 } }, 429, { 'Retry-After': '9' });
          }
          if (phase === 2) {
            return jsonRes({ error: { code: 'machine_cooldown', cooldownUntil: new Date(clockMs + 1200_000).toISOString() } }, 409);
          }
          if (phase === 3) {
            return jsonRes({ error: { code: 'operation_conflict', operationId: 'op_in_flight' } }, 409);
          }
          return jsonRes({ id: 'op_ok', state: 'succeeded' }, 200);
        }
        // GET machine state
        if (phase < 3) return jsonRes({ state: 'paused' });
        if (phase === 3 && pgCalls === 1) return jsonRes({ state: 'paused' });
        return jsonRes({ state: 'running' });
      }
    });

    assert.equal(res.pgReady, true);
    assert.equal(res.rateLimitWaits, 1);
    assert.equal(res.conflictPolls, 1);
    assert.equal(res.cooldownWaitedSec, 1211); // 11s (429) + 1200s (20m cooldown <= 22m cap)
    assert.equal(polledOps.length, 1);
    assert.ok(polledOps[0].includes('/operations/op_in_flight?wait=25s'));
    assert.equal(pgCalls, 2);

    // Cooldown exceeding maxCooldownWaitSec (1320s) fails closed immediately without sleeping
    let exceededSleeps = 0;
    await assert.rejects(
      () => ensureInstaBoxMachineReady({
        apiKey: 'ibk_live',
        machineId: 'm_over_cd',
        nowFn: () => clockMs,
        sleepFn: async () => { exceededSleeps += 1; },
        maxCooldownWaitSec: 1320,
        logger: { log() {} },
        fetchImpl: async () => jsonRes({ state: 'suspended', cooldownUntil: new Date(clockMs + 2000_000).toISOString() })
      }),
      /exceeds maxCooldownWaitSec=1320s/i
    );
    assert.equal(exceededSleeps, 0);
  });

  it('5. manages job-level activity leases (PUT/DELETE, TTL [60,3600], 429 retry, 404 idempotent delete) plus wakeAndLease & recoverMachine', async () => {
    // No-op without apiKey
    const noopLease = await acquireActivityLease({ apiKey: '', env: {} });
    assert.deepEqual([noopLease.ok, noopLease.active, noopLease.skipped], [true, false, true]);
    const noopRelease = await releaseActivityLease({ apiKey: '', env: {} });
    assert.deepEqual([noopRelease.ok, noopRelease.skipped, noopRelease.reason], [true, true, 'no_api_key']);
    const noopWakeLease = await wakeAndLease({ apiKey: '', env: {} });
    assert.deepEqual([noopWakeLease.ok, noopWakeLease.subcommand, noopWakeLease.skipped], [true, 'wake-and-lease', true]);

    // PUT with 429 retry + clamped TTL [60,3600] + DELETE returning 404 (idempotent ok)
    const reqs = [];
    let putTries = 0;
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      const m = init.method || 'GET';
      reqs.push({ method: m, url: u, body: init.body ? JSON.parse(init.body) : null });
      if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
      if (u.includes('/activity-leases/') && m === 'PUT') {
        putTries += 1;
        if (putTries === 1) return jsonRes({ error: { retryAfterSeconds: 2 } }, 429);
        return jsonRes({ ok: true }, 200);
      }
      if (u.includes('/activity-leases/') && m === 'DELETE') return jsonRes({ error: { code: 'not_found' } }, 404);
      return jsonRes({ state: 'running' });
    };

    const wl = await wakeAndLease({
      apiKey: 'ibk_live',
      machineId: 'm_lease',
      ttlSeconds: 99999,
      label: 'stage0-crawler',
      fetchImpl: mockFetch,
      sleepFn: async () => {},
      logger: { log() {} }
    });
    assert.deepEqual([wl.ok, wl.subcommand, wl.state, wl.ttlSeconds, wl.leaseAcquired], [true, 'wake-and-lease', 'running', 3600, true]);
    assert.ok(wl.leaseId && wl.leaseId.length <= 96);
    assert.equal(reqs.filter((r) => r.method === 'PUT').length, 2);
    assert.deepEqual(reqs.find((r) => r.method === 'PUT').body, { ttlSeconds: 3600, label: 'stage0-crawler' });

    const rel = await releaseActivityLease({
      apiKey: 'ibk_live',
      machineId: 'm_lease',
      leaseId: wl.leaseId,
      fetchImpl: mockFetch,
      sleepFn: async () => {}
    });
    assert.deepEqual([rel.ok, rel.subcommand, rel.released, rel.httpStatus], [true, 'release-lease', true, 404]);

    const rec = await recoverMachine({
      apiKey: 'ibk_live',
      machineId: 'm_lease',
      fetchImpl: mockFetch,
      sleepFn: async () => {},
      logger: { log() {} }
    });
    assert.deepEqual([rec.ok, rec.subcommand, rec.state, rec.pgReady, rec.leaseId], [true, 'recover', 'running', true, null]);
  });
});
