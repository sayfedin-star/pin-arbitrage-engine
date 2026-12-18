/**
 * tests/instabox/capsule-herd-lease-edge-drift.test.mjs
 *
 * Dedicated Offline Behavioral Suite for Wave 1 InstaBox Capsule & Edge Wake-Shield Hardening:
 * 1. Edge Wake-Shield `x-pae-wake-shield-rev` header, human PIN vs `API_SECRET_KEY` isolation,
 *    HKDF domain-separated cookie HMAC, and fail-closed `verify-live` edge-drift check.
 * 2. Official InstaBox OpenAPI 3.1 `{ ttlSeconds }` PUT schema, fail-open `acquire-lease` CLI,
 *    collision-free `1..64` normalization, and aligned empty `githubRunId` CLI parsing.
 * 3. 20-shard `recover` thundering-herd taming (jitter bands, 0-API follower exit, post-cooldown
 *    stagger + cooldown-anchored wake idempotency keys, origin HTTP health preference & single `/exec` fallback).
 * 4. Fail-closed `deploy` `/exec` agent readiness, secret redaction on thrown errors, and
 *    `scripts/instabox/boot-sync.sh` 120m baseline + `--ulimit nofile=65536:65536` verification.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

import wakeShieldWorker, {
  WAKE_SHIELD_REV_HEADER as WORKER_REV_HEADER,
  WAKE_SHIELD_PROTOCOL_REV as WORKER_PROTOCOL_REV,
  _resetWakeShieldState,
  issueShieldCookieToken,
  verifyShieldCookieToken
} from '../../workers/wake-shield/src/index.mjs';
import {
  buildCiWakeIdempotencyKey,
  normalizeLeaseId,
  parseCliArgs,
  parseOptionalShardIndex,
  redactCapsuleSecrets
} from '../../scripts/instabox/http-client.mjs';
import {
  WAKE_SHIELD_PROTOCOL_REV as CAPSULE_PROTOCOL_REV,
  computeShardJitterMs,
  probeOriginHttpHealth,
  probeWakeShieldRevision
} from '../../scripts/instabox/probes.mjs';
import {
  acquireLeaseBestEffort,
  recoverMachine
} from '../../scripts/instabox/lease.mjs';

const CAPSULE_REV_HEADER = 'x-pae-wake-shield-rev';
const STRICT_LEASE_ID_RE = /^[a-zA-Z0-9_](?:[a-zA-Z0-9_]|-(?=[a-zA-Z0-9_]))*$/;
const isStrictLeaseId = (raw) => typeof raw === 'string' && raw.length >= 1 && raw.length <= 64 && STRICT_LEASE_ID_RE.test(raw);
import { deployToInstaBox, verifyInstaBoxLiveReadOnly } from '../../scripts/instabox/deploy-and-verify.mjs';
import { runInstaboxCli } from '../../scripts/instabox/cli.mjs';
import { withMockedGlobalFetch } from '../helpers/mock-harness.mjs';

const jsonRes = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers }
});

const OK_VERIFY_STDOUT = [
  'HEAD=abcdef1', 'SERVICE=active', 'ERR_500=0', 'ERR_PG_APP=0', 'ERR_PG_SVC=0',
  'PG_RO={"workspace_ids":[1],"unencrypted_cookies":0,"anchors_dropped":true,"rule_profiles_dropped":true}'
].join('\n');

function resolveBashBin() {
  const bins = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'bash']
    : ['bash', '/bin/bash'];
  for (const bin of bins) {
    if (spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0) return bin;
  }
  return null;
}

describe('InstaBox Capsule — 20-Shard Herd Taming, OpenAPI 3.1 Lease & Edge Wake-Shield Drift', () => {
  it('1. stamps x-pae-wake-shield-rev, isolates human PIN from API_SECRET_KEY, derives HKDF cookie keys & enforces fail-closed verify-live drift', async () => {
    assert.deepEqual([WORKER_REV_HEADER, CAPSULE_REV_HEADER], ['x-pae-wake-shield-rev', 'x-pae-wake-shield-rev']);
    assert.equal(CAPSULE_PROTOCOL_REV, WORKER_PROTOCOL_REV);
    assert.ok(WORKER_PROTOCOL_REV.length >= 4);

    _resetWakeShieldState();
    const env = {
      SHIELD_PIN: 'human-operator-pin-8812',
      API_SECRET_KEY: 'machine-ci-secret-key-9944',
      INSTABOX_API_KEY: 'ibk_drift_test_secret_1234',
      INSTABOX_MACHINE_ID: 'm_drift_test'
    };

    // (a) Human PIN auth MUST reject API_SECRET_KEY when dedicated SHIELD_PIN is configured
    const machinePinRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.201' },
      body: JSON.stringify({ pin: env.API_SECRET_KEY })
    }), env, {});
    assert.deepEqual([machinePinRes.status, machinePinRes.headers.get(WORKER_REV_HEADER)], [401, WORKER_PROTOCOL_REV]);

    const forgedMachineCookie = await issueShieldCookieToken(env.API_SECRET_KEY);
    const forgedCookieRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/overview', {
      headers: { Cookie: `pae_shield_auth=${forgedMachineCookie}` }
    }), env, {});
    assert.deepEqual([forgedCookieRes.status, forgedCookieRes.headers.get(WORKER_REV_HEADER)], [401, WORKER_PROTOCOL_REV]);

    const validPinRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.202' },
      body: JSON.stringify({ pin: env.SHIELD_PIN })
    }), env, {});
    assert.deepEqual([validPinRes.status, validPinRes.headers.get(WORKER_REV_HEADER)], [200, WORKER_PROTOCOL_REV]);

    // Fallback when SHIELD_PIN is unset: API_SECRET_KEY still unlocks browser PIN login
    const fallbackPinRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.203' },
      body: JSON.stringify({ pin: env.API_SECRET_KEY })
    }), { API_SECRET_KEY: env.API_SECRET_KEY }, {});
    assert.deepEqual([fallbackPinRes.status, fallbackPinRes.headers.get(WORKER_REV_HEADER)], [200, WORKER_PROTOCOL_REV]);

    // (b) Domain-separated HKDF cookie HMAC rejects BOTH raw-secret and legacy v1 concatenated HMACs
    const nowMs = 1_765_000_000_000;
    const expStr = String(Math.floor(nowMs / 1000) + 3600);
    const rawForgedSig = crypto.createHmac('sha256', env.SHIELD_PIN).update(expStr).digest('hex');
    const legacyV1Sig = crypto.createHmac('sha256', `${env.SHIELD_PIN}:pae_shield_hmac_v1`).update(expStr).digest('hex');
    const validToken = await issueShieldCookieToken(env.SHIELD_PIN, nowMs, 3600);
    assert.equal(await verifyShieldCookieToken(`${expStr}.${rawForgedSig}`, [env.SHIELD_PIN], nowMs + 1000), false);
    assert.equal(await verifyShieldCookieToken(`${expStr}.${legacyV1Sig}`, [env.SHIELD_PIN], nowMs + 1000), false);
    assert.equal(await verifyShieldCookieToken(validToken, [env.SHIELD_PIN], nowMs + 1000), true);

    // (c) Proxied HTTP (200 & 204) & 401 HTML stamp revision; 101 WS preserves exact object identity
    const ws101Stub = { status: 101, headers: new Headers({ upgrade: 'websocket' }), webSocket: { tag: 'ws' } };
    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.endsWith('/ws')) return ws101Stub;
      if (req.url.endsWith('/empty')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }, async () => {
      const html401 = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/', { headers: { Accept: 'text/html' } }), env, {});
      assert.deepEqual([html401.status, html401.headers.get(WORKER_REV_HEADER)], [401, WORKER_PROTOCOL_REV]);
      const p200 = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': env.API_SECRET_KEY } }), env, {});
      assert.deepEqual([p200.status, p200.headers.get(WORKER_REV_HEADER)], [200, WORKER_PROTOCOL_REV]);
      const p204 = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/empty', { headers: { 'x-api-key': env.API_SECRET_KEY } }), env, {});
      assert.deepEqual([p204.status, p204.headers.get(WORKER_REV_HEADER)], [204, WORKER_PROTOCOL_REV]);
      const wsRes = await wakeShieldWorker.fetch(new Request('https://app.hymum.com/ws', { headers: { Upgrade: 'websocket', 'x-api-key': env.API_SECRET_KEY } }), env, {});
      assert.strictEqual(wsRes, ws101Stub);
    });

    // (d) verify-live edge drift check: unauthenticated GET, fail-closed on missing/mismatch/error, backward-compatible without URL
    const observedPublicReqs = [];
    const makeVerifyFetch = (edgeFn) => async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('https://edge.example.test')) {
        observedPublicReqs.push({ url: u, method: init.method || 'GET', headers: init.headers || {} });
        return await edgeFn(u, init);
      }
      return jsonRes({ exitCode: 0, stdout: OK_VERIFY_STDOUT });
    };

    const passVerify = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver_drift', machineId: 'm_ver_drift', expectedCommitSha: 'abcdef1', appPublicUrl: 'https://edge.example.test',
      fetchImpl: makeVerifyFetch((u, init) => wakeShieldWorker.fetch(new Request(u, init), env, {}))
    });
    assert.deepEqual([passVerify.ok, passVerify.edgeWakeShieldRev?.pass, passVerify.edgeWakeShieldRev?.actualRev], [true, true, CAPSULE_PROTOCOL_REV]);
    assert.equal(observedPublicReqs.length, 1);
    assert.equal(observedPublicReqs[0].method, 'GET');
    const hdrKeys = Object.keys(observedPublicReqs[0].headers).map((k) => k.toLowerCase());
    assert.equal(hdrKeys.some((k) => k === 'x-api-key' || k === 'authorization' || k === 'cookie'), false);

    const missingVerify = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver_drift', machineId: 'm_ver_drift', expectedCommitSha: 'abcdef1', appPublicUrl: 'https://edge.example.test',
      fetchImpl: makeVerifyFetch(() => jsonRes({ error: 'UNAUTHORIZED' }, 401))
    });
    assert.deepEqual([missingVerify.ok, missingVerify.edgeWakeShieldRev?.pass], [false, false]);

    let driftOut = '';
    const driftCli = await runInstaboxCli(
      ['verify-live', '--app-public-url=https://edge.example.test', '--commit-sha=abcdef1', '--json'],
      { INSTABOX_API_KEY: 'ibk_ver_drift', INSTABOX_MACHINE_ID: 'm_ver_drift' },
      {
        writeOut: (s) => { driftOut += s; }, writeErr: () => {},
        fetchImpl: makeVerifyFetch(() => jsonRes({ error: 'UNAUTHORIZED' }, 401, { [CAPSULE_REV_HEADER]: 'stale-rev-v1' }))
      }
    );
    assert.deepEqual([driftCli.exitCode, JSON.parse(driftOut).ok, JSON.parse(driftOut).edgeWakeShieldRev?.actualRev], [1, false, 'stale-rev-v1']);

    const netFail = await probeWakeShieldRevision({ appPublicUrl: 'https://edge.example.test', fetchImpl: async () => { throw new Error('ETIMEDOUT'); } });
    assert.deepEqual([netFail.checked, netFail.pass, netFail.status], [true, false, 0]);

    const noUrlCalls = [];
    const offlineVerify = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver_drift', machineId: 'm_ver_drift', expectedCommitSha: 'abcdef1', env: {},
      fetchImpl: async (u) => { noUrlCalls.push(String(u)); return jsonRes({ exitCode: 0, stdout: OK_VERIFY_STDOUT }); }
    });
    assert.deepEqual([offlineVerify.ok, offlineVerify.edgeWakeShieldRev, noUrlCalls.length], [true, null, 1]);
    _resetWakeShieldState();
  });

  it('2. enforces strict OpenAPI 3.1 { ttlSeconds } PUT body, lightweight acquire-lease CLI, collision-free normalization & empty githubRunId parity', async () => {
    // (a) Collision-free 1..64 normalization across punctuation/hyphen variants + 100% idempotency
    const variants = ['job/a', 'job:a', 'job--a', 'job a', '-job-a-', 'job!a', 'job[a]'];
    const normalized = variants.map((v) => normalizeLeaseId(v));
    assert.equal(new Set(normalized).size, variants.length, `Collision detected: ${JSON.stringify(normalized)}`);
    for (let i = 0; i < variants.length; i++) {
      assert.equal(isStrictLeaseId(normalized[i]), true);
      assert.equal(normalizeLeaseId(variants[i]), normalized[i]);
      assert.equal(normalizeLeaseId(normalized[i]), normalized[i]);
    }
    assert.equal(normalizeLeaseId('valid_id-123'), 'valid_id-123');

    // (b) Aligned empty default githubRunId & shardIndex parsing
    const parsedEmptyRun = parseCliArgs(['acquire-lease', '--label=shard-worker'], {});
    assert.deepEqual([parsedEmptyRun.githubRunId, parsedEmptyRun.shardIndex], ['', null]);
    assert.equal(parseCliArgs(['recover', '--shard-index=0'], {}).shardIndex, 0);
    assert.equal(parseCliArgs(['recover'], { WORKER_INDEX: '7' }).shardIndex, 7);
    assert.deepEqual([parseOptionalShardIndex('0'), parseOptionalShardIndex('')], [0, null]);

    // (c) Strict OpenAPI 3.1 mock: rejects any PUT property other than integer ttlSeconds
    const strictPuts = [];
    const strictFetch = async (url, init = {}) => {
      const u = String(url);
      if ((init.method || 'GET') === 'PUT' && u.includes('/activity-leases/')) {
        const bodyObj = JSON.parse(String(init.body || '{}'));
        strictPuts.push({ url: u, bodyObj });
        const keys = Object.keys(bodyObj);
        if (keys.length !== 1 || keys[0] !== 'ttlSeconds' || !Number.isInteger(bodyObj.ttlSeconds)) {
          return jsonRes({ error: { code: 'schema_violation' } }, 400);
        }
        return jsonRes({ ok: true }, 200);
      }
      return jsonRes({ error: 'unexpected_call', url: u }, 500);
    };

    let okOut = '';
    const okCli = await runInstaboxCli(
      ['acquire-lease', '--label=shard-alpha', '--ttl-seconds=1800', '--json'],
      { INSTABOX_API_KEY: 'ibk_acq', INSTABOX_MACHINE_ID: 'm_acq' },
      { writeOut: (s) => { okOut += s; }, writeErr: () => {}, fetchImpl: strictFetch }
    );
    const okJson = JSON.parse(okOut);
    assert.deepEqual([okCli.exitCode, okJson.ok, okJson.subcommand, okJson.active, okJson.ttlSeconds, okJson.httpStatus], [0, true, 'acquire-lease', true, 1800, 200]);
    assert.ok(isStrictLeaseId(okJson.leaseId) && !okJson.leaseId.includes('-r0-'));
    assert.deepEqual([strictPuts.length, strictPuts[0].bodyObj], [1, { ttlSeconds: 1800 }]);

    const directRes = await acquireLeaseBestEffort({
      apiKey: 'ibk_acq', machineId: 'm_acq', leaseId: 'shard/1:run--a', label: 'ignored', ttlSeconds: 99999, fetchImpl: strictFetch
    });
    assert.deepEqual([directRes.ok, directRes.active, directRes.ttlSeconds, directRes.leaseId], [true, true, 3600, normalizeLeaseId('shard/1:run--a')]);
    assert.deepEqual(strictPuts[1].bodyObj, { ttlSeconds: 3600 });

    // Fail-open cases: strictly 1 PUT (0 retries, 0 GET/exec), exit 0, ok:true, active:false, leaseId:null
    for (const [tag, responder] of [
      ['429', () => jsonRes({ error: { code: 'rate_limited', retryAfterSeconds: 5 } }, 429)],
      ['409', () => jsonRes({ error: { code: 'machine_cooldown' } }, 409)],
      ['500', () => jsonRes({ error: 'internal_error' }, 500)],
      ['503', () => jsonRes({ error: 'unavailable' }, 503)],
      ['202', () => jsonRes({ accepted: true }, 202)],
      ['timeout', () => { throw new Error('The operation was aborted due to timeout'); }]
    ]) {
      let calls = 0;
      let out = '';
      const r = await runInstaboxCli(
        ['acquire-lease', '--lease-id=lease-transient', '--ttl-seconds=900', '--json'],
        { INSTABOX_API_KEY: 'ibk_acq', INSTABOX_MACHINE_ID: 'm_acq' },
        { writeOut: (s) => { out += s; }, writeErr: () => {}, fetchImpl: async () => { calls += 1; return responder(); } }
      );
      const p = JSON.parse(out);
      assert.deepEqual([r.exitCode, calls, p.ok, p.active, p.leaseId], [0, 1, true, false, null], `acquire-lease ${tag}`);
    }

    const acqDirect = await acquireLeaseBestEffort({ apiKey: 'ibk_acq', machineId: 'm_acq', label: 'strip-me', ttlSeconds: 30, fetchImpl: strictFetch });
    assert.deepEqual([acqDirect.ok, acqDirect.active, acqDirect.ttlSeconds, strictPuts.at(-1).bodyObj], [true, true, 60, { ttlSeconds: 60 }]);
  });

  it('3. tames 20-shard recover thundering herd (jitter bands, 0-API follower exit, cooldown-anchored keys & origin HTTP health preference)', async () => {
    // (a) Exact shard jitter bands across leader 0, unspecified, and followers 1..19
    for (const r of [0, 0.5, 0.999999]) {
      const lead = computeShardJitterMs(0, () => r);
      const unspec = computeShardJitterMs(null, () => r);
      assert.ok(lead >= 0 && lead <= 400 && unspec >= 400 && unspec <= 1500);
    }
    let prevMid = 0;
    for (let shard = 1; shard <= 19; shard++) {
      const low = computeShardJitterMs(shard, () => 0);
      const mid = computeShardJitterMs(shard, () => 0.5);
      const high = computeShardJitterMs(shard, () => 0.999999);
      assert.ok(low >= 2000 && high <= 18_000 && mid > prevMid);
      prevMid = mid;
    }

    // (b) 20-shard simulation: shard 0 wakes VM + verifies via origin HTTP health (0 /exec) + acquires lease;
    //     shards 1..19 stagger 2s..18s and exit with ZERO InstaBox API calls
    let vmRunning = false;
    let originHealthy = false;
    const ibEvents = [];
    const sharedFetch = async (url, init = {}) => {
      const u = String(url);
      const m = init.method || 'GET';
      if (u === 'https://app.herd.test/api/health') {
        assert.equal(init.headers?.['x-api-key'], 'sec_herd_123');
        return originHealthy ? jsonRes({ status: 'healthy' }, 200) : jsonRes({ status: 'waking' }, 503);
      }
      ibEvents.push({ method: m, url: u, body: init.body ? JSON.parse(init.body) : null });
      if (m === 'GET' && u.endsWith('/machines/m_herd')) return jsonRes({ state: vmRunning ? 'running' : 'paused' });
      if (m === 'POST' && u.endsWith('/resume')) { vmRunning = true; originHealthy = true; return jsonRes({ id: 'op_1', state: 'succeeded' }, 200); }
      if (m === 'PUT' && u.includes('/activity-leases/')) return jsonRes({ ok: true }, 200);
      return jsonRes({ error: 'unexpected' }, 500);
    };

    const leaderSleeps = [];
    const leaderRes = await recoverMachine({
      apiKey: 'ibk_herd', machineId: 'm_herd', shardIndex: 0, appPublicUrl: 'https://app.herd.test', apiSecretKey: 'sec_herd_123',
      randomFn: () => 0.5, sleepFn: async (ms) => { leaderSleeps.push(ms); }, fetchImpl: sharedFetch, logger: { log() {}, warn() {} }
    });
    assert.deepEqual([leaderRes.ok, leaderRes.wokeMachine, leaderRes.readinessSource, leaderRes.pgProbeAttempts, leaderRes.leaseAcquired], [true, true, 'origin_http', 0, true]);
    assert.ok(isStrictLeaseId(leaderRes.leaseId) && leaderSleeps[0] >= 0 && leaderSleeps[0] <= 400);
    assert.equal(ibEvents.filter((e) => e.url.endsWith('/exec')).length, 0);
    assert.deepEqual(ibEvents.find((e) => e.method === 'PUT')?.body, { ttlSeconds: 3600 });
    const eventsAfterLeader = ibEvents.length;

    for (let s = 1; s <= 19; s++) {
      const fSleeps = [];
      const fRes = await recoverMachine({
        apiKey: 'ibk_herd', machineId: 'm_herd', shardIndex: s, appPublicUrl: 'https://app.herd.test', apiSecretKey: 'sec_herd_123',
        randomFn: () => 0.5, sleepFn: async (ms) => { fSleeps.push(ms); }, fetchImpl: sharedFetch, logger: { log() {}, warn() {} }
      });
      assert.deepEqual([fRes.ok, fRes.originPrecheckHealthy, fRes.liveProbeCount, fRes.wakeAttempts, fRes.pgProbeAttempts, fRes.leaseId], [true, true, 0, 0, 0, null]);
      assert.ok(fSleeps[0] >= 2000 && fSleeps[0] <= 18_000);
    }
    assert.equal(ibEvents.length, eventsAfterLeader);

    // (c) Post-cooldown wake idempotency key anchored to cooldownUntil across minute rollover + follower post-cooldown short-circuit
    const cdExpMs = Date.UTC(2026, 3, 10, 12, 5, 59, 0);
    const cdIso = new Date(cdExpMs).toISOString();
    const expectedCdKey = buildCiWakeIdempotencyKey('m_cd', cdExpMs + 10_000, { cooldownUntilMs: cdExpMs });
    assert.equal(expectedCdKey, `ci-wake-m_cd-cd-${Math.floor(cdExpMs / 1000)}`);

    const postCdKeys = [];
    for (const shard of [0, 3]) {
      let clock = cdExpMs - 10_000;
      let resumed = false;
      const r = await recoverMachine({
        apiKey: 'ibk_cd', machineId: 'm_cd', shardIndex: shard, randomFn: () => 0.5, nowFn: () => clock,
        sleepFn: async (ms) => { clock += ms; }, logger: { log() {}, warn() {} },
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          const m = init.method || 'GET';
          if (m === 'GET' && u.endsWith('/machines/m_cd')) return jsonRes(clock < cdExpMs ? { state: 'paused', cooldownUntil: cdIso } : { state: resumed ? 'running' : 'paused' });
          if (m === 'POST' && u.endsWith('/resume')) { postCdKeys.push({ shard, clock, key: init.headers?.['Idempotency-Key'] }); resumed = true; return jsonRes({ id: 'op_cd', state: 'succeeded' }, 200); }
          if (m === 'POST' && u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
          if (m === 'PUT' && u.includes('/activity-leases/')) return jsonRes({ ok: true }, 200);
          return jsonRes({}, 404);
        }
      });
      assert.deepEqual([r.ok, r.staggerSleepsMs.length], [true, 2]);
    }
    assert.notEqual(Math.floor(postCdKeys[0].clock / 60_000), Math.floor(postCdKeys[1].clock / 60_000));
    assert.deepEqual([postCdKeys[0].key, postCdKeys[1].key], [expectedCdKey, expectedCdKey]);

    // Post-cooldown follower short-circuit: after cooldown + stagger, origin HTTP health 200 exits with 0 post-cooldown wakes/execs/leases
    let followerClock = cdExpMs - 30_000;
    let postCdWakes = 0;
    const followerCdRes = await recoverMachine({
      apiKey: 'ibk_cd', machineId: 'm_cd', shardIndex: 5, appPublicUrl: 'https://app.cd.test', apiSecretKey: 'sec_cd',
      randomFn: () => 0.5, nowFn: () => followerClock, sleepFn: async (ms) => { followerClock += ms; }, logger: { log() {}, warn() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === 'https://app.cd.test/api/health') return followerClock >= cdExpMs ? jsonRes({ status: 'healthy' }, 200) : jsonRes({ status: 'waking' }, 503);
        if ((init.method || 'GET') === 'GET' && u.endsWith('/machines/m_cd')) return jsonRes({ state: 'paused', cooldownUntil: cdIso });
        postCdWakes += 1;
        return jsonRes({}, 500);
      }
    });
    assert.deepEqual(
      [followerCdRes.ok, followerCdRes.originPostCooldownHealthy, followerCdRes.staggerSleepsMs.length, postCdWakes, followerCdRes.leaseId],
      [true, true, 2, 0, null]
    );

    // (d) Single remote-exec fallback when origin HTTP health fails
    let fbExec = 0;
    const fbRes = await recoverMachine({
      apiKey: 'ibk_fb', machineId: 'm_fb', shardIndex: 0, appPublicUrl: 'https://app.fb.test', apiSecretKey: 'sec_fb',
      originHealthMaxAttempts: 2, originHealthRetryDelayMs: 0, sleepFn: async () => {}, randomFn: () => 0, logger: { log() {}, warn() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === 'https://app.fb.test/api/health') return jsonRes({ status: 'degraded' }, 503);
        if (u.endsWith('/machines/m_fb')) return jsonRes({ state: 'running' });
        if (u.endsWith('/exec')) { fbExec += 1; return jsonRes({ exitCode: 0 }); }
        if (init.method === 'PUT' && u.includes('/activity-leases/')) return jsonRes({ ok: true }, 200);
        return jsonRes({}, 404);
      }
    });
    assert.deepEqual([fbRes.ok, fbRes.readinessSource, fbExec, fbRes.pgProbeAttempts], [true, 'remote_exec', 1, 1]);

    let failExec = 0;
    await assert.rejects(() => recoverMachine({
      apiKey: 'ibk_fb', machineId: 'm_fb', shardIndex: 0, appPublicUrl: 'https://app.fb.test', apiSecretKey: 'sec_fb',
      originHealthMaxAttempts: 1, originHealthRetryDelayMs: 0, sleepFn: async () => {}, randomFn: () => 0, logger: { log() {}, warn() {} },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === 'https://app.fb.test/api/health') return jsonRes({ status: 'degraded' }, 503);
        if (u.endsWith('/machines/m_fb')) return jsonRes({ state: 'running' });
        if (u.endsWith('/exec')) { failExec += 1; return jsonRes({ exitCode: 1 }); }
        return jsonRes({}, 404);
      }
    }), /readiness probe failed/i);
    assert.equal(failExec, 1);
    assert.equal((await probeOriginHttpHealth({ appPublicUrl: '', apiSecretKey: '' })).skipped, true);
  });

  it('4. fails closed on deploy agent readiness exhaustion, scrubs secrets on thrown errors & verifies boot-sync.sh 120m baseline + nofile ulimit', async () => {
    const secretApiKey = 'ibk_super_secret_deploy_key_9999';
    const secretOriginKey = 'origin_secret_token_abcdef999';
    const secretCookieKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    let deployCmdCalled = false;
    let probeTries = 0;
    await assert.rejects(() => deployToInstaBox({
      apiKey: secretApiKey, machineId: 'm_agent_fail', apiSecretKey: secretOriginKey, cookieEncryptionKey: secretCookieKey,
      noHealthPulse: true, execReadyMaxAttempts: 2, execReadyDelayMs: 0, sleepFn: async () => {}, logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const bodyObj = init.body ? JSON.parse(init.body) : null;
        if (u.endsWith('/machines/m_agent_fail')) return jsonRes({ state: 'running' });
        if (Array.isArray(bodyObj?.argv) && bodyObj.argv[0] === 'echo') {
          probeTries += 1;
          return jsonRes({ exitCode: 1, stderr: `agent down Bearer ${secretApiKey} COOKIE_ENCRYPTION_KEY=${secretCookieKey}` }, 503);
        }
        if (typeof bodyObj?.cmd === 'string') deployCmdCalled = true;
        return jsonRes({ exitCode: 0 });
      }
    }), (err) => {
      assert.match(err.message, /agent readiness failed/i);
      assert.equal(err.message.includes(secretApiKey) || err.message.includes(secretCookieKey), false);
      assert.ok(err.message.includes('[REDACTED'));
      return true;
    });
    assert.deepEqual([probeTries, deployCmdCalled], [2, false]);

    await assert.rejects(() => deployToInstaBox({
      apiKey: secretApiKey, machineId: 'm_deploy_leak', apiSecretKey: secretOriginKey, cookieEncryptionKey: secretCookieKey,
      noHealthPulse: true, execReadyMaxAttempts: 1, sleepFn: async () => {}, logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const bodyObj = init.body ? JSON.parse(init.body) : null;
        if (u.endsWith('/machines/m_deploy_leak')) return jsonRes({ state: 'running' });
        if (Array.isArray(bodyObj?.argv)) return jsonRes({ exitCode: 0, stdout: 'ready' });
        return jsonRes({ exitCode: 1, stderr: `DATABASE_URL=postgres://pg:TopSecretPass99@127.0.0.1:5432/db x-api-key: ${secretOriginKey} token=${secretApiKey}` });
      }
    }), (err) => {
      assert.match(err.message, /deployment failed/i);
      for (const s of [secretApiKey, secretOriginKey, secretCookieKey, 'TopSecretPass99']) {
        assert.equal(err.message.includes(s), false, `Leaked secret: ${s}`);
      }
      return true;
    });

    const scrubbed = redactCapsuleSecrets(`Bearer ${secretApiKey} postgres://u:p4ssw0rd@h/d`, [secretOriginKey]);
    assert.equal(scrubbed.includes(secretApiKey) || scrubbed.includes('p4ssw0rd'), false);

    // boot-sync.sh: 120m baseline, zero 480m/410m warnings, --ulimit nofile=65536:65536
    const bashBin = resolveBashBin();
    assert.ok(bashBin, 'Bash executable required');
    assert.equal(spawnSync(bashBin, ['-n', 'scripts/instabox/boot-sync.sh'], { encoding: 'utf8' }).status, 0);
    const uptimeRun = spawnSync(bashBin, ['scripts/instabox/boot-sync.sh', '--check-uptime'], { encoding: 'utf8' });
    assert.equal(uptimeRun.status, 0);
    assert.match(uptimeRun.stdout, /120m/);
    assert.equal(/480m|410m/.test(uptimeRun.stdout), false);
    assert.equal(spawnSync(bashBin, ['-c', 'grep -nE "480m|410m" scripts/instabox/boot-sync.sh'], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(bashBin, ['-c', 'grep -n -- "--ulimit nofile=65536:65536" scripts/instabox/boot-sync.sh'], { encoding: 'utf8' }).status, 0);
  });
});
