/**
 * tests/101-tracks56b-fleet20-instabox-wake.test.mjs
 *
 * Track 5 (Full 1..20 Dynamic Shard Parallelism across Domains, Creators & Taxonomy +
 * Modernized Node 24 DB Bridge Workflow Parallelism Hygiene) Offline Behavioral Suite.
 * Wakeup & capsule lifecycle coverage lives in `tests/instabox/`.
 * Strictly < 200 LOC, 0 node:fs imports, 0 network dials.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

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
  computeDynamicShardPlan
} from '../scripts/lib/taxonomy-manifest-planner.mjs';
import {
  validateFleetParallelismSpecs,
  verifyFleetParallelismHygiene,
  verifyWorkflowVaultAndDualModeHygiene
} from '../scripts/lib/workflow-hygiene-check.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

describe('101A. Track 5 — Full 1..20 Dynamic Shard Parallelism (Domains, Creators & Taxonomy)', () => {
  it('scales Domain Intelligence planner & CLI across 1..20 dynamic shards with fail-closed bounds', async () => {
    assert.equal(MAX_DOMAIN_SHARDS, 20);
    assert.deepEqual(
      [0, -5, Number.NaN, null, undefined, 0.9].map((n) => computeDomainShardCount(n)),
      [0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      Array.from({ length: 19 }, (_, i) => computeDomainShardCount(i + 1)),
      Array.from({ length: 19 }, (_, i) => i + 1)
    );
    assert.deepEqual(
      [20, 25, 40, 46, 180, 200, 450, 900, 2500].map((n) => computeDomainShardCount(n)),
      [20, 20, 20, 20, 20, 20, 20, 20, 20]
    );

    const arg20 = parseDomainEnrichArgs(['--mode=full', '--worker-total=20', '--worker-index=19'], {});
    assert.deepEqual([arg20.workerTotal, arg20.workerIndex], [20, 19]);
    const argClamp = parseDomainEnrichArgs(['--mode=whois', '--worker-total=99', '--worker-index=99'], {});
    assert.deepEqual([argClamp.workerTotal, argClamp.workerIndex], [20, 19]);
    const envArg = parseDomainEnrichArgs(['--mode=ads'], { WORKER_TOTAL: '15', WORKER_INDEX: '14' });
    assert.deepEqual([envArg.workerTotal, envArg.workerIndex], [15, 14]);

    const zeroSql = createMockSql(() => [{ cnt: 0, needs_rollup: false }]);
    const zeroPlan = await runDomainEnrichPlan(zeroSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=1'], {}));
    assert.deepEqual([zeroPlan.hasWork, zeroPlan.dueCount, zeroPlan.shardCount, zeroPlan.shards.length], [false, 0, 0, 0]);

    const bigSql = createMockSql(() => [{ cnt: 950, needs_rollup: false }]);
    const plan20 = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=1'], {}));
    assert.deepEqual([plan20.hasWork, plan20.dueCount, plan20.shardCount, plan20.shards.length, plan20.needsRollup], [true, 950, 20, 20, true]);
    assert.deepEqual(plan20.shards[0], { worker_index: 0, worker_total: 20, shard_slot: 1 });
    assert.deepEqual(plan20.shards[19], { worker_index: 19, worker_total: 20, shard_slot: 20 });

    const cappedPlan = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--max-limit=200'], {}));
    assert.deepEqual([cappedPlan.dueCount, cappedPlan.shardCount, cappedPlan.shards.length], [200, 20, 20]);

    const subCappedPlan = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--max-limit=8'], {}));
    assert.deepEqual([subCappedPlan.hasWork, subCappedPlan.dueCount, subCappedPlan.shardCount, subCappedPlan.shards.length], [true, 8, 8, 8]);
    assert.deepEqual(subCappedPlan.shards[7], { worker_index: 7, worker_total: 8, shard_slot: 8 });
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

  it('enforces 20-shard workflow matrices, PG16 250-conn pool ceiling & Node 24 bridge runtime hygiene', () => {
    const vault = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([vault.ok, vault.workflowCount, vault.dbJobCount, vault.setupActionCount, vault.errors.length], [true, 8, 22, 22, 0]);
    const liveFleet = verifyFleetParallelismHygiene(process.cwd());
    assert.deepEqual([liveFleet.ok, liveFleet.errors.length], [true, 0]);

    assert.equal(MAX_CREATOR_METRICS_SHARDS, 20);
    assert.deepEqual(
      [0, -3, Number.NaN, null, undefined, 0.5].map((n) => computeCreatorMetricsShardCount(n)),
      [0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      Array.from({ length: 19 }, (_, i) => computeCreatorMetricsShardCount(i + 1)),
      Array.from({ length: 19 }, (_, i) => i + 1)
    );
    assert.deepEqual(
      [20, 25, 50, 360, 600, 5000].map((n) => computeCreatorMetricsShardCount(n)),
      [20, 20, 20, 20, 20, MAX_CREATOR_METRICS_SHARDS]
    );

    // Negative synthetic regression assertions for validateFleetParallelismSpecs
    const badRes = validateFleetParallelismSpecs({
      workflows: {
        'domain-intelligence.yml': "env:\n  PG_POOL_MAX: '1'\njobs:\n  enrich-domains:\n    strategy:\n      max-parallel: 4\n",
        'creator-profile-metrics.yml': "env:\n  PG_POOL_MAX: '15'\njobs:\n  sync-metrics:\n    strategy:\n      max-parallel: 6\n",
        'taxonomy-harvester.yml': "on:\n  workflow_dispatch:\n    inputs:\n      trigger_source:\n        description: 'fanout (<=6 shards)'\nenv:\n  PG_POOL_MAX: '1'\njobs:\n  harvest-shard:\n    strategy:\n      max-parallel: 20\n"
      },
      actionYml: "runs:\n  using: 'composite'\n"
    });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes('domain-intelligence.yml')));
    assert.ok(badRes.errors.some((e) => e.includes('creator-profile-metrics.yml') && e.includes('max-parallel: 20')));
    assert.ok(badRes.errors.some((e) => e.includes('creator-profile-metrics.yml') && e.includes('PG_POOL_MAX')));
    assert.ok(badRes.errors.some((e) => e.includes('taxonomy-harvester.yml') && e.includes('<=6')));
    assert.ok(badRes.errors.some((e) => e.includes('setup-db-bridge/action.yml') && e.includes('node24')));
  });
});
