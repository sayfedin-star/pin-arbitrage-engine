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
 * - Job-level activity leases (`PUT`/`DELETE`, TTL `[60, 3600]`, strict `1..64`-char ASCII IDs).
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
  normalizeLeaseId,
  generateLeaseId,
  sanitizeShellToken,
  sanitizeAppDir,
  shaMatches,
  buildAuthHeaders,
  parseRetryAfterSeconds,
  fetchInstaBoxJson,
  parseCliArgs
} from '../../scripts/instabox/http-client.mjs';
import { ensureInstaBoxMachineReady } from '../../scripts/instabox/lifecycle.mjs';
import {
  acquireLeaseBestEffort,
  releaseActivityLease,
  wakeAndLease,
  recoverMachine
} from '../../scripts/instabox/lease.mjs';

const TRANSITIONAL_MACHINE_STATES = ['pausing', 'suspending', 'stopping', 'resuming', 'starting'];

const STRICT_LEASE_ID_RE = /^[a-zA-Z0-9_](?:[a-zA-Z0-9_]|-(?=[a-zA-Z0-9_]))*$/;
const isStrictLeaseId = (raw) => typeof raw === 'string' && raw.length >= 1 && raw.length <= 64 && STRICT_LEASE_ID_RE.test(raw);

const jsonRes = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers }
});

describe('InstaBox Capsule — HTTP Utilities, Free-Tier Lifecycle & Job-Level Activity Leases', () => {
  it('1. validates pure utilities: 60s ci-wake keys, [60,3600] TTL clamping, Retry-After parsing, sanitizers & CLI arg parser', async () => {
    assert.equal(INSTABOX_DEFAULTS.defaultLeaseTtlSeconds, 3600);
    assert.equal(INSTABOX_DEFAULTS.maxLeaseIdLength, 64);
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

    // Collision-free strict 1..64-char lease IDs with intact tail
    const idA = generateLeaseId({ label: 'x'.repeat(120), githubRunId: '9876543210', pid: 42 });
    const idB = generateLeaseId({ label: 'x'.repeat(120), githubRunId: '9876543210', pid: 42 });
    assert.notEqual(idA, idB);
    assert.ok(idA.length >= 1 && idA.length <= 64 && idB.length >= 1 && idB.length <= 64);
    assert.equal(isStrictLeaseId(idA), true);
    assert.equal(isStrictLeaseId(idB), true);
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
    const causeErr = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    const causeFetch = await fetchInstaBoxJson(async () => { throw causeErr; }, 'http://127.0.0.1/test');
    assert.equal(causeFetch.status, 0);
    assert.match(causeFetch.error, /UND_ERR_SOCKET.*other side closed/);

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
    const noopLease = await acquireLeaseBestEffort({ apiKey: '', env: {} });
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
      if (u.includes('/activity-leases/') && (m === 'PUT' || m === 'DELETE')) {
        const rawSeg = decodeURIComponent(u.split('/activity-leases/')[1].split('?')[0]);
        if (!isStrictLeaseId(rawSeg)) {
          return jsonRes({ error: { code: 'invalid_lease_id', message: `Invalid leaseId length=${rawSeg.length}` } }, 400);
        }
        if (m === 'PUT') {
          putTries += 1;
          if (putTries === 1) return jsonRes({ error: { retryAfterSeconds: 2 } }, 429);
          return jsonRes({ ok: true }, 200);
        }
        return jsonRes({ error: { code: 'not_found' } }, 404);
      }
      return jsonRes({ state: 'running' });
    };

    const wl = await wakeAndLease({
      apiKey: 'ibk_live', machineId: 'm_lease', ttlSeconds: 99999, label: 'stage0-crawler',
      fetchImpl: mockFetch, sleepFn: async () => {}, logger: { log() {} }
    });
    assert.deepEqual([wl.ok, wl.subcommand, wl.state, wl.ttlSeconds, wl.leaseAcquired, wl.leaseError], [true, 'wake-and-lease', 'running', 3600, true, null]);
    assert.ok(wl.leaseId && wl.leaseId.length <= 64 && isStrictLeaseId(wl.leaseId));
    assert.equal(reqs.filter((r) => r.method === 'PUT').length, 2);
    assert.deepEqual(reqs.find((r) => r.method === 'PUT').body, { ttlSeconds: 3600 });

    const rel = await releaseActivityLease({ apiKey: 'ibk_live', machineId: 'm_lease', leaseId: wl.leaseId, fetchImpl: mockFetch, sleepFn: async () => {} });
    assert.deepEqual([rel.ok, rel.subcommand, rel.released, rel.httpStatus], [true, 'release-lease', true, 404]);

    const rec = await recoverMachine({ apiKey: 'ibk_live', machineId: 'm_lease', fetchImpl: mockFetch, sleepFn: async () => {}, logger: { log() {} } });
    assert.deepEqual([rec.ok, rec.subcommand, rec.state, rec.pgReady, rec.leaseAcquired, rec.ttlSeconds], [true, 'recover', 'running', true, true, 3600]);
    assert.ok(isStrictLeaseId(rec.leaseId), `recoverMachine must acquire a fresh 1..64 leaseId, got ${rec.leaseId}`);
  });

  it('6. enforces strict 1..64 lease-ID normalization, collision-proof clamping, concurrent-tail preservation & non-active wakeAndLease handling', async () => {
    for (const okId of ['a', '_', '0', 'a'.repeat(64), 'pae-job_1-r99-p42-deadbeef', 'a_-b']) {
      assert.equal(isStrictLeaseId(okId), true, `Expected valid: ${okId}`);
      assert.equal(normalizeLeaseId(okId), okId, `Must be byte-for-byte idempotent: ${okId}`);
    }
    for (const badId of ['', 'a'.repeat(65), '-lead', 'trail-', 'double--dash', 'has space', 'bad/slash', 'bad[1]', 123, null]) {
      assert.equal(isStrictLeaseId(badId), false, `Expected invalid: ${String(badId)}`);
    }

    const normDirty = normalizeLeaseId('  --Fleet [Prod] / Shard #1--  ');
    assert.match(normDirty, /^Fleet-Prod-Shard-1-[0-9a-f]{12}$/);
    assert.equal(normalizeLeaseId(normDirty), normDirty);
    assert.equal(normalizeLeaseId(''), 'pae-lease');
    assert.equal(normalizeLeaseId('   \t\n  '), 'pae-lease');
    const [punctA, punctB] = [normalizeLeaseId('!!!'), normalizeLeaseId('@@@')];
    assert.ok(isStrictLeaseId(punctA) && isStrictLeaseId(punctB) && punctA !== punctB && normalizeLeaseId(punctA) === punctA);

    const shared64 = `${'fleet-shard-'.repeat(5)}abcd`;
    assert.equal(shared64.length, 64);
    const [overA, overB] = [normalizeLeaseId(`${shared64}-alpha`), normalizeLeaseId(`${shared64}-beta`)];
    assert.ok(isStrictLeaseId(overA) && isStrictLeaseId(overB) && overA !== overB);
    assert.equal(normalizeLeaseId(`${shared64}-alpha`), overA);
    assert.equal(normalizeLeaseId(overA), overA);

    const hyphenBoundary = normalizeLeaseId(`${'a'.repeat(50)}-${'b'.repeat(25)}`);
    assert.ok(isStrictLeaseId(hyphenBoundary) && !hyphenBoundary.includes('--'));
    const [rawOverA, rawOverB] = [normalizeLeaseId(`${'a'.repeat(30)}${'!'.repeat(40)}`), normalizeLeaseId(`${'a'.repeat(30)}${'@'.repeat(40)}`)];
    assert.ok(isStrictLeaseId(rawOverA) && isStrictLeaseId(rawOverB) && rawOverA !== rawOverB);
    const overPunct = normalizeLeaseId('!'.repeat(80));
    assert.ok(isStrictLeaseId(overPunct) && normalizeLeaseId(overPunct) === overPunct);

    // Default generator: 100+ char labels with punctuation/boundary hyphens + concurrent run/pid distinctness
    const longLabel = 'Daily Pinterest Fleet Discovery [20-Shards] / Worker (Shard #19) — Prod Run #999999999999999999999999999';
    const seenIds = new Set();
    for (const runId of ['14829304756', '14829304757']) {
      for (const pid of [1001, 1002]) {
        const gen = generateLeaseId({ label: longLabel, githubRunId: runId, pid });
        assert.ok(isStrictLeaseId(gen), `Generated invalid leaseId: ${gen}`);
        assert.match(gen, new RegExp(`^pae-.+-r${runId}-p${pid}-[0-9a-f]{8}$`));
        assert.equal(normalizeLeaseId(gen), gen);
        seenIds.add(gen);
      }
    }
    assert.equal(seenIds.size, 4);
    const boundaryGen = generateLeaseId({ label: `${'a'.repeat(34)}-tail`, githubRunId: '9876543210', pid: 42 });
    assert.ok(isStrictLeaseId(boundaryGen) && !boundaryGen.includes('--'));
    const extremeGen = generateLeaseId({ label: '---!!!---', githubRunId: 'r'.repeat(40), pid: '9'.repeat(30) });
    assert.ok(isStrictLeaseId(extremeGen) && extremeGen.startsWith('pae-ci-job-'));

    // acquireActivityLease / releaseActivityLease normalization, empty-id preservation & non-active wakeAndLease
    const seenUrls = [];
    let rejectLeasePut = false;
    const strictFetch = async (url, init = {}) => {
      const u = String(url);
      const m = init.method || 'GET';
      seenUrls.push({ method: m, url: u });
      if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
      if (u.includes('/activity-leases/')) {
        const seg = decodeURIComponent(u.split('/activity-leases/')[1].split('?')[0]);
        if (!isStrictLeaseId(seg)) return jsonRes({ error: { message: 'invalid_lease_id' } }, 400);
        if (m === 'PUT' && rejectLeasePut) return jsonRes({ error: { message: 'lease_quota_exceeded' } }, 400);
        return jsonRes({ ok: true }, 200);
      }
      return jsonRes({ state: 'running' });
    };

    // Whitespace-only leaseId -> acquire generates pae-* ID; release skips with no_lease_id & 0 HTTP calls
    const wsAcq = await acquireLeaseBestEffort({ apiKey: 'ibk_1', machineId: 'm_1', leaseId: '   ', label: longLabel, githubRunId: '501', pid: 77, fetchImpl: strictFetch });
    assert.ok(wsAcq.ok && wsAcq.active && isStrictLeaseId(wsAcq.leaseId) && wsAcq.leaseId.startsWith('pae-'));
    const beforeWsRel = seenUrls.length;
    const wsRel = await releaseActivityLease({ apiKey: 'ibk_1', machineId: 'm_1', leaseId: '   ', fetchImpl: strictFetch });
    assert.deepEqual([wsRel.ok, wsRel.skipped, wsRel.reason, wsRel.leaseId, seenUrls.length], [true, true, 'no_lease_id', null, beforeWsRel]);

    // Punctuation-only & overlong explicit leaseId maintain deterministic parity across acquire & release
    for (const rawId of ['!!!', `${shared64}-alpha`, `${shared64}-beta`]) {
      const acq = await acquireLeaseBestEffort({ apiKey: 'ibk_1', machineId: 'm_1', leaseId: rawId, fetchImpl: strictFetch });
      assert.ok(acq.ok && acq.active && isStrictLeaseId(acq.leaseId) && acq.leaseId === normalizeLeaseId(rawId));
      const relRaw = await releaseActivityLease({ apiKey: 'ibk_1', machineId: 'm_1', leaseId: rawId, fetchImpl: strictFetch });
      const relNorm = await releaseActivityLease({ apiKey: 'ibk_1', machineId: 'm_1', leaseId: acq.leaseId, fetchImpl: strictFetch });
      assert.equal(relRaw.leaseId, acq.leaseId);
      assert.equal(relNorm.leaseId, acq.leaseId);
      assert.ok(relRaw.released && relNorm.released);
    }

    // Non-active lease response in wakeAndLease exposes leaseError cleanly and sets leaseId: null
    rejectLeasePut = true;
    const warnings = [];
    const failedLeaseWake = await wakeAndLease({
      apiKey: 'ibk_1', machineId: 'm_1', label: longLabel, fetchImpl: strictFetch, sleepFn: async () => {},
      logger: { log() {}, warn: (msg) => warnings.push(msg) }
    });
    assert.deepEqual(
      [failedLeaseWake.ok, failedLeaseWake.leaseAcquired, failedLeaseWake.leaseId, failedLeaseWake.leaseHttpStatus, failedLeaseWake.leaseError],
      [true, false, null, 400, 'lease_quota_exceeded']
    );
    assert.equal(warnings.length, 1);

    // Non-active HTTP 503 with empty body falls back cleanly to "HTTP 503"
    const emptyErrWake = await wakeAndLease({
      apiKey: 'ibk_1', machineId: 'm_1', label: 'job-503', sleepFn: async () => {}, logger: { log() {}, warn() {} },
      fetchImpl: async (url) => String(url).endsWith('/exec') ? jsonRes({ exitCode: 0 })
        : (String(url).includes('/activity-leases/') ? new Response('', { status: 503 }) : jsonRes({ state: 'running' }))
    });
    assert.deepEqual([emptyErrWake.ok, emptyErrWake.leaseAcquired, emptyErrWake.leaseId, emptyErrWake.leaseError], [true, false, null, 'HTTP 503']);
  });
});
