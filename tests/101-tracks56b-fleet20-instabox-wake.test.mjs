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
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { createMockSql, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

describe('101A. Track 5 — Full 1..20 Dynamic Shard Parallelism (Domains, Creators & Taxonomy)', () => {
  it('scales Domain Intelligence planner & CLI across 1..20 dynamic shards with fail-closed bounds', async () => {
    assert.equal(MAX_DOMAIN_SHARDS, 20);
    assert.deepEqual(
      [0, -5, Number.NaN, null, undefined, 0.9].map((n) => computeDomainShardCount(n)),
      [0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      [1, 75, 76, 150, 300, 600, 900, 1500, 2500].map((n) => computeDomainShardCount(n)),
      [1, 1, 2, 2, 4, 8, 12, 12, 12]
    );
    assert.deepEqual(
      [1, 150, 450, 900].map((n) => computeDomainShardCount(n, { triggerSource: 'fanout' })),
      [1, 2, 6, 6]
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
    const plan12 = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=1'], {}));
    assert.deepEqual([plan12.hasWork, plan12.dueCount, plan12.shardCount, plan12.shards.length, plan12.needsRollup], [true, 950, 12, 12, true]);
    assert.deepEqual(plan12.shards[0], { worker_index: 0, worker_total: 12, shard_slot: 1 });
    assert.deepEqual(plan12.shards[11], { worker_index: 11, worker_total: 12, shard_slot: 12 });

    const cappedPlan = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--max-limit=600'], {}));
    assert.deepEqual([cappedPlan.dueCount, cappedPlan.shardCount, cappedPlan.shards.length], [600, 8, 8]);

    const subCappedPlan = await runDomainEnrichPlan(bigSql, parseDomainEnrichArgs(['--plan', '--mode=full', '--max-limit=8'], {}));
    assert.deepEqual([subCappedPlan.hasWork, subCappedPlan.dueCount, subCappedPlan.shardCount, subCappedPlan.shards.length], [true, 8, 1, 1]);
    assert.deepEqual(subCappedPlan.shards[0], { worker_index: 0, worker_total: 1, shard_slot: 1 });
  });

  it('scales Taxonomy Harvester dynamically under lane budgets across fanout (6), manual (12) & overnight/cron (20)', () => {
    assert.equal(MAX_TAXONOMY_SHARDS, 20);
    for (const [opts, expMax] of [
      [{ triggerSource: 'fanout' }, 6],
      [{ triggerSource: 'manual' }, 12],
      [{ triggerSource: 'cron' }, 20],
      [{ triggerSource: 'overnight' }, 20],
      [{ env: { TRIGGER_SOURCE: 'fanout' } }, 6],
      [{}, 12]
    ]) {
      assert.deepEqual(
        [0, 1, 100, 101, 500, 1200, 2000, 5000].map((n) => computeDynamicShardPlan(n, opts).shardCount),
        [0, 1, 1, 2, 5, Math.min(12, expMax), expMax, expMax]
      );
    }
    const planFan = computeDynamicShardPlan(2000, { triggerSource: 'fanout' });
    assert.equal(planFan.strategy, 'sharded');
    assert.deepEqual(planFan.shards[5], { worker_index: 5, worker_total: 6, shard_slot: 6 });
    assert.equal(computeDynamicShardPlan(2000, { triggerSource: 'manual', maxShards: 8 }).shardCount, 8);
    assert.equal(computeDynamicShardPlan(2000, { triggerSource: 'fanout', maxShards: 99 }).shardCount, 6);
  });

  it('enforces 26-job workflow matrices, PG_POOL_MAX tiers & Node 24 bridge runtime hygiene', async () => {
    const vault = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([vault.ok, vault.workflowCount, vault.dbJobCount, vault.setupActionCount, vault.errors.length], [true, 9, 26, 26, 0]);

    assert.equal(MAX_CREATOR_METRICS_SHARDS, 20);
    assert.deepEqual(
      [0, -3, Number.NaN, null, undefined, 0.5].map((n) => computeCreatorMetricsShardCount(n)),
      [0, 0, 0, 0, 0, 0]
    );
    assert.deepEqual(
      [1, 350, 351, 700, 3150, 4200, 9000].map((n) => computeCreatorMetricsShardCount(n)),
      [1, 1, 2, 2, 9, 12, 12]
    );
    assert.equal(computeCreatorMetricsShardCount(5000, { triggerSource: 'fanout' }), 6);

    // Negative synthetic regression assertions via verifyWorkflowVaultAndDualModeHygiene
    await withTempSyntheticRepo('pae-101-bad-par-', {
      '.github/actions/setup-db-bridge/action.yml': "runs:\n  using: 'composite'\n",
      '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
      '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
      '.github/workflows/domain-intelligence.yml': "env:\n  PG_POOL_MAX: '1'\njobs:\n  enrich-domains:\n    strategy:\n      max-parallel: 4\n",
      '.github/workflows/creator-profile-metrics.yml': "env:\n  PG_POOL_MAX: '15'\njobs:\n  sync-metrics:\n    strategy:\n      max-parallel: 6\n",
      '.github/workflows/taxonomy-harvester.yml': "on:\n  workflow_dispatch:\n    inputs:\n      trigger_source:\n        description: 'fanout (<=6 shards)'\nenv:\n  PG_POOL_MAX: '1'\njobs:\n  harvest-shard:\n    strategy:\n      max-parallel: 20\n"
    }, async (tmpRoot) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(tmpRoot), (err) => (
        err.message.includes('domain-intelligence.yml') &&
        err.message.includes('creator-profile-metrics.yml') &&
        err.message.includes('max-parallel: 20') &&
        err.message.includes('PG_POOL_MAX') &&
        err.message.includes('<=6') &&
        err.message.includes('setup-db-bridge/action.yml') &&
        err.message.includes('node24')
      ));
    });
  });
});
