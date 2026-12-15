/**
 * tests/101-tracks56b-fleet20-instabox-wake.test.mjs
 *
 * Track 5 (Full 1..20 Dynamic Shard Parallelism) & Track 6b (Bulletproof Pre-Crawl
 * & Mid-Crawl InstaBox Wakeup + Mandatory PG16 Readiness) Offline Behavioral Suite.
 * Strictly < 460 LOC, 0 node:fs imports, 0 network dials.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  MAX_DOMAIN_SHARDS,
  computeDomainShardCount,
  parseDomainEnrichArgs,
  runDomainEnrichPlan
} from '../scripts/domain-enrich.mjs';
import {
  MAX_CREATOR_METRICS_SHARDS,
  computeCreatorMetricsShardCount
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import {
  MAX_TAXONOMY_SHARDS,
  INSTABOX_WAKE_DEFAULTS,
  computeDynamicShardPlan,
  probeInstaBoxPostgresReady,
  ensureInstaBoxMachineReady,
  withManagedCloudflaredTunnel
} from '../scripts/lib/taxonomy-harvester-tunnel.mjs';
import {
  validateFleetParallelismAndWakeupSpecs,
  verifyFleetParallelismAndWakeupHygiene,
  verifyWorkflowVaultAndDualModeHygiene
} from '../scripts/lib/workflow-hygiene-check.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const jsonResp = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});
const silentLogger = { log() {}, warn() {}, error() {} };
const noopSleep = async () => {};

describe('101A. Track 5 — Full 1..20 Dynamic Shard Parallelism (Domains, Creators & Taxonomy)', () => {
  it('scales Domain Intelligence planner & CLI across 1..20 dynamic shards with fail-closed bounds', async () => {
    assert.equal(MAX_DOMAIN_SHARDS, 20);
    assert.deepEqual(
      [0, 1, 40, 46, 180, 450, 900, 2500].map((n) => computeDomainShardCount(n)),
      [0, 1, 1, 2, 4, 10, 20, 20]
    );

    const arg20 = parseDomainEnrichArgs(['--mode=full', '--worker-total=20', '--worker-index=19'], {});
    assert.deepEqual([arg20.workerTotal, arg20.workerIndex], [20, 19]);
    const argClamp = parseDomainEnrichArgs(['--mode=whois', '--worker-total=99', '--worker-index=99'], {});
    assert.deepEqual([argClamp.workerTotal, argClamp.workerIndex], [20, 19]);
    const envArg = parseDomainEnrichArgs(['--mode=ads'], { WORKER_TOTAL: '15', WORKER_INDEX: '14' });
    assert.deepEqual([envArg.workerTotal, envArg.workerIndex], [15, 14]);

    const bigSql = createMockSql(() => [{ cnt: 950, needs_rollup: false }]);
    const plan20 = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=1'], {}));
    assert.deepEqual([plan20.hasWork, plan20.dueCount, plan20.shardCount, plan20.shards.length, plan20.needsRollup], [true, 950, 20, 20, true]);
    assert.deepEqual(plan20.shards[0], { worker_index: 0, worker_total: 20, shard_slot: 1 });
    assert.deepEqual(plan20.shards[19], { worker_index: 19, worker_total: 20, shard_slot: 20 });

    const cappedPlan = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--max-limit=200'], {}));
    assert.deepEqual([cappedPlan.dueCount, cappedPlan.shardCount], [200, 5]);
  });

  it('scales Taxonomy Harvester dynamically 1..20 across fanout, manual, cron & standalone triggers', () => {
    assert.equal(MAX_TAXONOMY_SHARDS, 20);
    for (const opts of [
      { triggerSource: 'fanout' },
      { triggerSource: 'manual' },
      { triggerSource: 'cron' },
      { env: { TRIGGER_SOURCE: 'fanout' } },
      {}
    ]) {
      assert.deepEqual(
        [0, 1, 5, 12, 20, 150, 5000].map((n) => computeDynamicShardPlan(n, opts).shardCount),
        [0, 1, 5, 12, 20, 20, 20]
      );
    }
    const plan20 = computeDynamicShardPlan(250, { triggerSource: 'fanout' });
    assert.equal(plan20.strategy, 'sharded');
    assert.deepEqual(plan20.shards[19], { worker_index: 19, worker_total: 20, shard_slot: 20 });
    assert.equal(computeDynamicShardPlan(250, { triggerSource: 'fanout', maxShards: 8 }).shardCount, 8);
    assert.equal(computeDynamicShardPlan(250, { triggerSource: 'fanout', maxShards: 99 }).shardCount, 20);
  });

  it('enforces 20-shard workflow matrices, PG16 250-conn pool ceiling & creator planner pairing compatibility', () => {
    const vault = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([vault.ok, vault.workflowCount, vault.errors.length], [true, 8, 0]);
    const liveFleet = verifyFleetParallelismAndWakeupHygiene(process.cwd());
    assert.deepEqual([liveFleet.ok, liveFleet.errors.length], [true, 0]);

    // Creator planner pairs cleanly with 20-shard workflow matrix both pre-merge (6) and post-merge (20)
    assert.ok(MAX_CREATOR_METRICS_SHARDS >= 6 && MAX_CREATOR_METRICS_SHARDS <= 20);
    assert.equal(computeCreatorMetricsShardCount(0), 0);
    assert.equal(computeCreatorMetricsShardCount(25), 1);
    assert.equal(computeCreatorMetricsShardCount(5000), MAX_CREATOR_METRICS_SHARDS);

    // Negative synthetic regression assertions for validateFleetParallelismAndWakeupSpecs
    const badRes = validateFleetParallelismAndWakeupSpecs({
      workflows: {
        'domain-intelligence.yml': "env:\n  PG_POOL_MAX: '1'\njobs:\n  enrich-domains:\n    strategy:\n      max-parallel: 4\n",
        'creator-profile-metrics.yml': "env:\n  PG_POOL_MAX: '15'\njobs:\n  sync-metrics:\n    strategy:\n      max-parallel: 6\n",
        'taxonomy-harvester.yml': "on:\n  workflow_dispatch:\n    inputs:\n      trigger_source:\n        description: 'fanout (<=6 shards)'\nenv:\n  PG_POOL_MAX: '1'\njobs:\n  harvest-shard:\n    strategy:\n      max-parallel: 20\n"
      },
      actionYml: 'if [ "${IB_SKIP_WAKEUP}" = "true" ]; then echo "Skipping InstaBox wakeup API call"; elif [ -n "${IB_API_KEY}" ]; then echo ok; fi'
    });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes('domain-intelligence.yml')));
    assert.ok(badRes.errors.some((e) => e.includes('creator-profile-metrics.yml') && e.includes('max-parallel: 20')));
    assert.ok(badRes.errors.some((e) => e.includes('creator-profile-metrics.yml') && e.includes('PG_POOL_MAX')));
    assert.ok(badRes.errors.some((e) => e.includes('taxonomy-harvester.yml') && e.includes('<=6')));
    assert.ok(badRes.errors.some((e) => e.includes('setup-instabox-db/action.yml') && e.includes('skip-wakeup')));
    assert.ok(badRes.errors.some((e) => e.includes('ensureInstaBoxMachineReady')));
  });
});

describe('101B. Track 6b — Bulletproof InstaBox Live-Probe Wakeup & Mandatory PG16 Readiness', () => {
  it('passes through cleanly with 0 network calls in 24/7 VPS mode when INSTABOX_API_KEY is absent', async () => {
    assert.deepEqual(
      [INSTABOX_WAKE_DEFAULTS.maxWakeAttempts, INSTABOX_WAKE_DEFAULTS.wakeWaitSeconds],
      [3, 25]
    );
    let calls = 0;
    const res = await ensureInstaBoxMachineReady({
      env: {},
      skipWakeup: false,
      fetchImpl: async () => { calls += 1; throw new Error('must_not_call'); }
    });
    assert.deepEqual([res.skipped, res.reason, res.probedLive, res.wakeAttempts, calls], [true, 'no_api_key', false, 0, 0]);
  });

  it('always probes live machine state even with skipWakeup=true, skipping POST /start ONLY when running, and overrides stale hint when suspended', async () => {
    const runningCalls = [];
    const runningRes = await ensureInstaBoxMachineReady({
      apiKey: 'ib_secret_live_running',
      machineId: 'm_test_run',
      skipWakeup: true,
      sleepFn: noopSleep,
      logger: silentLogger,
      fetchImpl: async (url, init = {}) => {
        runningCalls.push({ method: init.method || 'GET', url: String(url), body: init.body || '' });
        if (String(url).endsWith('/machines/m_test_run')) return jsonResp({ state: 'running' });
        if (String(url).endsWith('/machines/m_test_run/exec')) return jsonResp({ exitCode: 0, stdout: '1\n' });
        throw new Error(`Unexpected call: ${init.method} ${url}`);
      }
    });
    assert.deepEqual(
      [runningRes.skipped, runningRes.probedLive, runningRes.skipWakeupHint, runningRes.wokeMachine, runningRes.wakeAttempts, runningRes.pgReady, runningRes.pgProbeAttempts],
      [false, true, true, false, 0, true, 1]
    );
    assert.equal(runningCalls.some((c) => c.url.endsWith('/start')), false, 'Verified live running VM must skip POST /start');
    assert.equal(runningCalls.length, 2, 'Exactly 1 live GET probe + 1 mandatory PG16 readiness /exec');

    const staleCalls = [];
    let staleGetIdx = 0;
    const staleRes = await ensureInstaBoxMachineReady({
      apiKey: 'ib_secret_stale_hint',
      machineId: 'm_test_stale',
      skipWakeup: true,
      sleepFn: noopSleep,
      nowFn: () => 1700000000000,
      logger: silentLogger,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        staleCalls.push({ method: init.method || 'GET', url: u });
        if (u.endsWith('/machines/m_test_stale')) {
          staleGetIdx += 1;
          return jsonResp({ state: staleGetIdx === 1 ? 'suspended' : 'running' });
        }
        if (u.endsWith('/machines/m_test_stale/start')) return jsonResp({ id: 'op_stale_1', state: 'pending' });
        if (u.includes('/operations/op_stale_1?wait=25s')) return jsonResp({ id: 'op_stale_1', state: 'succeeded' });
        if (u.endsWith('/machines/m_test_stale/exec')) return jsonResp({ exitCode: 0, stdout: '1\n' });
        throw new Error(`Unexpected call: ${u}`);
      }
    });
    assert.deepEqual(
      [staleRes.initialState, staleRes.finalState, staleRes.skipWakeupHint, staleRes.wokeMachine, staleRes.wakeAttempts, staleRes.pgReady],
      ['suspended', 'running', true, true, 1, true]
    );
    assert.equal(staleCalls.filter((c) => c.url.endsWith('/start')).length, 1);
  });

  it('explicitly waits out transitional "suspending" state before issuing wake and fails closed if stuck suspending', async () => {
    const timeline = [];
    const states = ['suspending', 'suspending', 'suspended', 'running'];
    let getIdx = 0;
    const res = await ensureInstaBoxMachineReady({
      apiKey: 'ib_secret_susp',
      machineId: 'm_test_susp',
      suspendPollMax: 5,
      suspendPollIntervalMs: 0,
      wakeRetryDelayMs: 0,
      pgReadyRetryDelayMs: 0,
      sleepFn: noopSleep,
      logger: silentLogger,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/machines/m_test_susp')) {
          const st = states[Math.min(getIdx++, states.length - 1)];
          timeline.push(`get:${st}`);
          return jsonResp({ state: st });
        }
        if (u.endsWith('/machines/m_test_susp/start')) {
          assert.equal(getIdx >= 3, true, 'POST /start MUST NOT fire while machine is still suspending');
          timeline.push('post:start');
          return jsonResp({ id: 'op_after_susp', state: 'pending' });
        }
        if (u.includes('/operations/op_after_susp?wait=25s')) {
          timeline.push('get:op_wait_25s');
          return jsonResp({ id: 'op_after_susp', state: 'succeeded' });
        }
        if (u.endsWith('/machines/m_test_susp/exec')) {
          timeline.push('post:pg_exec');
          return jsonResp({ exitCode: 0 });
        }
        throw new Error(`Unexpected ${init.method} ${u}`);
      }
    });
    assert.deepEqual(
      [res.initialState, res.finalState, res.waitedSuspendingPolls, res.wakeAttempts, res.wokeMachine, res.pgReady],
      ['suspending', 'running', 2, 1, true, true]
    );
    assert.deepEqual(timeline, [
      'get:suspending', 'get:suspending', 'get:suspended', 'post:start', 'get:op_wait_25s', 'get:running', 'post:pg_exec'
    ]);

    let stuckStarts = 0;
    await assert.rejects(
      () => ensureInstaBoxMachineReady({
        apiKey: 'ib_secret_stuck_key_999',
        machineId: 'm_stuck',
        suspendPollMax: 3,
        suspendPollIntervalMs: 0,
        sleepFn: noopSleep,
        logger: silentLogger,
        fetchImpl: async (url) => {
          if (String(url).endsWith('/start')) { stuckStarts += 1; }
          return jsonResp({ state: 'suspending' });
        }
      }),
      (err) => /transitional "suspending" state after 3 polls/i.test(err.message) && !err.message.includes('ib_secret_stuck_key_999')
    );
    assert.equal(stuckStarts, 0, 'Stuck suspending machine must fail closed with 0 POST /start calls');
  });

  it('retries wakeup across up to 3x25s windows until "running" is confirmed and fails closed if all 3 windows fail', async () => {
    const opWaitUrls = [];
    const postStates = ['suspended', 'starting', 'starting', 'running'];
    let getIdx = 0;
    let startIdx = 0;
    const res3 = await ensureInstaBoxMachineReady({
      apiKey: 'ib_secret_3x25',
      machineId: 'm_retry3',
      wakeRetryDelayMs: 0,
      pgReadyRetryDelayMs: 0,
      sleepFn: noopSleep,
      nowFn: () => 1700000000000 + startIdx,
      logger: silentLogger,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/machines/m_retry3')) {
          return jsonResp({ state: postStates[Math.min(getIdx++, postStates.length - 1)] });
        }
        if (u.endsWith('/machines/m_retry3/start')) {
          startIdx += 1;
          return jsonResp({ id: `op_w${startIdx}`, state: 'pending' });
        }
        if (u.includes('/operations/op_w')) {
          opWaitUrls.push(u);
          return jsonResp({ state: 'running' });
        }
        if (u.endsWith('/machines/m_retry3/exec')) return jsonResp({ exitCode: 0 });
        throw new Error(`Unexpected ${u}`);
      }
    });
    assert.deepEqual([res3.wakeAttempts, res3.wokeMachine, res3.finalState, res3.pgReady], [3, true, 'running', true]);
    assert.equal(opWaitUrls.length, 3);
    assert.ok(opWaitUrls.every((u) => u.endsWith('?wait=25s')), 'Each wake retry window must long-poll ?wait=25s');

    let exhaustedStarts = 0;
    await assert.rejects(
      () => ensureInstaBoxMachineReady({
        apiKey: 'ib_secret_never_leak_me',
        machineId: 'm_fail3',
        wakeRetryDelayMs: 0,
        sleepFn: noopSleep,
        logger: silentLogger,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith('/machines/m_fail3')) return jsonResp({ state: 'stopped' });
          if (u.endsWith('/machines/m_fail3/start')) { exhaustedStarts += 1; return jsonResp({ id: `op_f${exhaustedStarts}`, state: 'pending' }); }
          if (u.includes('/operations/')) return jsonResp({ state: 'failed' });
          throw new Error(`Unexpected ${u}`);
        }
      }),
      (err) => /3x25s windows/i.test(err.message) && !err.message.includes('ib_secret_never_leak_me')
    );
    assert.equal(exhaustedStarts, 3);
  });

  it('enforces mandatory PG16 pg_isready + SELECT 1 readiness retries, TOCTOU wake recovery, and pre-tunnel ordering', async () => {
    // 1. Direct PG16 readiness probe retries through startup exits 1 -> 2 -> 0 and sends pg_isready + SELECT 1
    let pgAttempt = 0;
    let capturedExecBody = null;
    const pgOk = await probeInstaBoxPostgresReady({
      apiKey: 'ib_pg_key',
      machineId: 'm_pg_boot',
      pgReadyMaxAttempts: 5,
      pgReadyRetryDelayMs: 0,
      sleepFn: noopSleep,
      fetchImpl: async (_url, init) => {
        pgAttempt += 1;
        capturedExecBody = JSON.parse(String(init.body || '{}'));
        return jsonResp({ exitCode: pgAttempt < 3 ? pgAttempt : 0 });
      }
    });
    assert.deepEqual([pgOk.ready, pgOk.attempts, pgOk.lastExitCode], [true, 3, 0]);
    const cmdStr = capturedExecBody.argv.join(' ');
    assert.match(cmdStr, /docker exec pae-postgres pg_isready -U postgres -d pin_arbitrage/);
    assert.match(cmdStr, /SELECT 1;/);

    // 2. Fail-closed when PG16 never becomes ready
    await assert.rejects(
      () => ensureInstaBoxMachineReady({
        apiKey: 'ib_pg_dead_secret',
        machineId: 'm_pg_dead',
        pgReadyMaxAttempts: 3,
        pgReadyRetryDelayMs: 0,
        sleepFn: noopSleep,
        logger: silentLogger,
        fetchImpl: async (url) => {
          if (String(url).endsWith('/machines/m_pg_dead')) return jsonResp({ state: 'running' });
          if (String(url).endsWith('/exec')) return jsonResp({ exitCode: 2 });
          throw new Error(`Unexpected ${url}`);
        }
      }),
      (err) => /PostgreSQL 16 readiness probe failed[\s\S]*3 attempt/i.test(err.message) && !err.message.includes('ib_pg_dead_secret')
    );

    // 3. TOCTOU race recovery: initial GET says running, /exec hits 409 suspending -> waits out suspending, wakes VM, re-probes PG16
    const toctouStates = ['running', 'suspending', 'suspended', 'running'];
    let tGet = 0;
    let tExec = 0;
    const toctouRes = await ensureInstaBoxMachineReady({
      apiKey: 'ib_toctou_key',
      machineId: 'm_toctou',
      suspendPollIntervalMs: 0,
      wakeRetryDelayMs: 0,
      pgReadyRetryDelayMs: 0,
      sleepFn: noopSleep,
      logger: silentLogger,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/machines/m_toctou')) return jsonResp({ state: toctouStates[Math.min(tGet++, toctouStates.length - 1)] });
        if (u.endsWith('/start')) return jsonResp({ id: 'op_toctou', state: 'pending' });
        if (u.includes('/operations/op_toctou?wait=25s')) return jsonResp({ state: 'succeeded' });
        if (u.endsWith('/exec')) {
          tExec += 1;
          return tExec === 1 ? jsonResp({ error: { code: 'MACHINE_SUSPENDING' } }, 409) : jsonResp({ exitCode: 0 });
        }
        throw new Error(`Unexpected ${u}`);
      }
    });
    assert.deepEqual([toctouRes.waitedSuspendingPolls, toctouRes.wokeMachine, toctouRes.pgReady, toctouRes.pgProbeAttempts], [1, true, true, 2]);

    // 4. End-to-end withManagedCloudflaredTunnel: wakes sleeping VM + verifies PG16 BEFORE spawning cloudflared (even with skipWakeup=true)
    const order = [];
    let wGet = 0;
    let probeCalls = 0;
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 91919,
      unref() {},
      kill(sig) { order.push(`kill:${sig}`); this.emit('exit', 0); }
    });
    const ctx = await withManagedCloudflaredTunnel(async (c) => {
      order.push('callback');
      return c;
    }, {
      env: {
        INSTABOX_API_KEY: 'ib_tunnel_key',
        INSTABOX_MACHINE_ID: 'm_tun',
        SKIP_WAKEUP: 'true',
        CF_ACCESS_CLIENT_ID: 'cf_id',
        CF_ACCESS_CLIENT_SECRET: 'cf_sec'
      },
      pidFile: null,
      pollIntervalMs: 5,
      killGraceMs: 20,
      logger: silentLogger,
      sleepFn: noopSleep,
      wakeOptions: { suspendPollIntervalMs: 0, wakeRetryDelayMs: 0, pgReadyRetryDelayMs: 0 },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/machines/m_tun')) {
          wGet += 1;
          const st = wGet === 1 ? 'suspended' : 'running';
          order.push(`ib:get:${st}`);
          return jsonResp({ state: st });
        }
        if (u.endsWith('/start')) { order.push('ib:start'); return jsonResp({ id: 'op_tun', state: 'pending' }); }
        if (u.includes('/operations/op_tun?wait=25s')) { order.push('ib:wait25s'); return jsonResp({ state: 'succeeded' }); }
        if (u.endsWith('/exec')) { order.push('ib:pg_exec'); return jsonResp({ exitCode: 0 }); }
        throw new Error(`Unexpected ${u}`);
      },
      probePortFn: async () => { probeCalls += 1; return probeCalls >= 2; },
      spawnFn: (_bin, args, spawnOpts) => {
        order.push('spawn:cloudflared');
        assert.equal(args.join(' ').includes('cf_sec'), false);
        assert.equal(spawnOpts.env.TUNNEL_SERVICE_TOKEN_SECRET, 'cf_sec');
        return fakeChild;
      }
    });
    assert.deepEqual(ctx, { tunnelSpawned: true, reusedExisting: false, pid: 91919 });
    assert.deepEqual(order, [
      'ib:get:suspended', 'ib:start', 'ib:wait25s', 'ib:get:running', 'ib:pg_exec', 'spawn:cloudflared', 'callback', 'kill:SIGTERM'
    ]);
  });
});
