/**
 * tests/284-creators-h4-h11-and-cache-kinds.test.mjs
 *
 * PR-17A Wave 2 Regression Locks (<= 490 NL, LF-only, 0 node:fs, 0 BOM):
 *   1. H4: Creator Status SQL SSOT (zero duplicate exports in creator-metrics-due-sql.mjs)
 *      + TRENDS_CACHE_KINDS alignment across due-sql & manifest store + caller migration.
 *   2. H11A: Default enforceDailyFreshnessCap = false across Stage 4 & Stage 2 freshness builders
 *      while preserving 60m attempt cooldown, neg cache, removed_404, personal & 10m Pidgets dedup.
 *   3. Settings & ENFORCE_DAILY_FRESHNESS_CAP CLI/env override wiring in creator-profile-metrics.mjs
 *      and creator-velocity-worker-slices-helpers.mjs.
 *   4. H11B: Stage 2 dispatch log wording, Dashboard Creators subtitle (0 XSS sinks),
 *      and creator-profile-metrics.yml force_refresh description.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TRENDS_CACHE_KINDS } from '../src/lib/trends-cache-kinds.mjs';
import * as entityStatusSql from '../src/modules/workspaces/entity-status-sql.mjs';
import * as creatorDueSql from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { executeDeadCreatorStrikesOrPurgeTx } from '../src/modules/creators/competitors-dead-strikes-sql.mjs';
import { partitionAndStampNonDestructiveStrikesTx } from '../src/modules/creators/competitors-strike-gate-sql.mjs';
import { runCreatorFleetDispatch } from '../scripts/creator-fleet.mjs';
import { queryActiveCreatorsForDispatch } from '../scripts/lib/creator-fleet-helpers.mjs';
import { CREATOR_METRICS_MANIFEST_CACHE_KIND } from '../scripts/lib/creator-profile-metrics-manifest.mjs';
import {
  collectDueCreatorMetricsUsernames,
  loadDueCreatorMetricsTargets
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { parseCliArgsForTest, runPlanForTest, runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { buildCreatorPhase2FreshnessClause } from '../scripts/lib/creator-velocity-velocity.mjs';
import { resolveAssignedAccountIds } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { runMultiAccountBatchPhase2Slice } from '../scripts/lib/creator-velocity-worker-slices-helpers.mjs';
import { getDashboardCreatorsHtml } from '../src/ui/dashboard/dashboard-creators.mjs';
import { createMockSql, loadWorkflowText } from './helpers/mock-harness.mjs';

describe('284.1 H4 — Creator Status SQL SSOT & TRENDS_CACHE_KINDS Alignment', () => {
  it('removes duplicate status exports from creator-metrics-due-sql.mjs and wires TRENDS_CACHE_KINDS', async () => {
    assert.equal('creatorNotRemoved404Sql' in creatorDueSql, false);
    assert.equal('creatorNotPersonalStatusSql' in creatorDueSql, false);
    assert.equal(typeof entityStatusSql.creatorNotRemoved404StatusSql, 'function');
    assert.equal(typeof entityStatusSql.creatorNotPersonalStatusSql, 'function');

    assert.equal(creatorDueSql.CREATOR_NON_BUSINESS_CACHE_KIND, TRENDS_CACHE_KINDS.CREATOR_NON_BUSINESS);
    assert.equal(CREATOR_METRICS_MANIFEST_CACHE_KIND, TRENDS_CACHE_KINDS.CREATOR_METRICS_MANIFEST);

    const negSql = createMockSql(() => []);
    await creatorDueSql.upsertCreatorProfileNegCacheBatch(negSql, [
      { username: 'missing_creator', status: 'not_found', ttlSeconds: 3600 }
    ]);
    assert.ok(negSql.calls[0]?.values.includes(TRENDS_CACHE_KINDS.CREATOR_PROFILE_NEG));
  });

  it('migrates all 5 status SQL callers to canonical entity-status-sql.mjs (deleted_at IS NULL, 0 metadata profile_status check)', async () => {
    const strikeSql = createMockSql(() => []);
    await executeDeadCreatorStrikesOrPurgeTx(strikeSql, { scopedIds: [11], scopedWid: 1 });
    assert.ok(strikeSql.calls.some((c) => /deleted_at IS NULL/i.test(c.sql)));
    assert.equal(strikeSql.calls.some((c) => /metadata->>'profile_status'/i.test(c.sql)), false);

    const gateSql = createMockSql(() => []);
    await partitionAndStampNonDestructiveStrikesTx(gateSql, { competitorIds: [11] });
    assert.ok(gateSql.calls.some((c) => /deleted_at IS NULL/i.test(c.sql)));
    assert.equal(gateSql.calls.some((c) => /metadata->>'profile_status'/i.test(c.sql)), false);

    const dispatchSql = createMockSql(() => []);
    await queryActiveCreatorsForDispatch(dispatchSql, { workspaceId: 1 });
    assert.ok(dispatchSql.calls.some((c) => /deleted_at IS NULL/i.test(c.sql)));
    assert.equal(dispatchSql.calls.some((c) => /metadata->>'profile_status'/i.test(c.sql)), false);

    const sliceSql = createMockSql(() => []);
    await resolveAssignedAccountIds(sliceSql, { workspaceIdInput: 1, workerIndex: 0, workerTotal: 4, hasExplicitAccountIdsEnv: false });
    assert.ok(sliceSql.calls.some((c) => /deleted_at IS NULL/i.test(c.sql)));
    assert.equal(sliceSql.calls.some((c) => /metadata->>'profile_status'/i.test(c.sql)), false);

    const helperSql = createMockSql(() => []);
    await runMultiAccountBatchPhase2Slice(helperSql, [11], { workerIndex: 0, workerTotal: 1, env: {} });
    const p2Query = helperSql.calls.find((c) => /candidate_tracked/i.test(c.sql));
    assert.ok(p2Query);
    assert.match(p2Query.sql, /deleted_at IS NULL/i);
    assert.equal(/metadata->>'profile_status'/i.test(p2Query.sql), false);
  });
});

describe('284.2 H11A — Stage 4 & Stage 2 Freshness Cap Toggle (Default Off)', () => {
  it('buildCreatorProfileDueWhereSql skips 20h cap when false/omitted, enforces 20h when true, and keeps cooldown/neg-cache/removed_404', async () => {
    const sqlDefault = createMockSql(() => []);
    await sqlDefault`SELECT 1 WHERE ${creatorDueSql.buildCreatorProfileDueWhereSql(sqlDefault)}`;
    const defaultQ = sqlDefault.calls[0].sql;
    assert.equal(/make_interval\(hours =>/i.test(defaultQ), false);
    assert.match(defaultQ, /removed_404/i);
    assert.match(defaultQ, /deleted_at IS NULL/i);
    assert.match(defaultQ, /personal/i);
    assert.match(defaultQ, /INTERVAL '60 minutes'/i);
    assert.match(defaultQ, /FROM trends_cache tc_neg/i);
    assert.ok(sqlDefault.calls[0].values.includes(TRENDS_CACHE_KINDS.CREATOR_PROFILE_NEG));
    assert.ok(sqlDefault.calls[0].values.includes(TRENDS_CACHE_KINDS.CREATOR_NON_BUSINESS));

    const sqlOn = createMockSql(() => []);
    await sqlOn`SELECT 1 WHERE ${creatorDueSql.buildCreatorProfileDueWhereSql(sqlOn, { enforceDailyFreshnessCap: true })}`;
    const onQ = sqlOn.calls[0].sql;
    assert.match(onQ, /make_interval\(hours =>/i);
    assert.ok(sqlOn.calls[0].values.includes(20));
    assert.match(onQ, /INTERVAL '60 minutes'/i);
    assert.match(onQ, /FROM trends_cache tc_neg/i);

    const sqlForce = createMockSql(() => []);
    await sqlForce`SELECT 1 WHERE ${creatorDueSql.buildCreatorProfileDueWhereSql(sqlForce, { forceRefresh: true, enforceDailyFreshnessCap: true })}`;
    const forceQ = sqlForce.calls[0].sql;
    assert.equal(/make_interval|removed_404|trends_cache/i.test(forceQ), false);
    assert.match(forceQ, /personal/i);
  });

  it('forwards enforceDailyFreshnessCap in collectDueCreatorMetricsUsernames & loadDueCreatorMetricsTargets', async () => {
    const offSql = createMockSql(() => []);
    await collectDueCreatorMetricsUsernames(offSql, { workspaceId: 1 });
    await loadDueCreatorMetricsTargets(offSql, { workspaceId: 1 });
    assert.equal(/make_interval\(hours =>/i.test(offSql.calls[0].sql), false);
    assert.equal(/make_interval\(hours =>/i.test(offSql.calls[1].sql), false);

    const onSql = createMockSql(() => []);
    await collectDueCreatorMetricsUsernames(onSql, { workspaceId: 1, enforceDailyFreshnessCap: true });
    await loadDueCreatorMetricsTargets(onSql, { workspaceId: 1, enforceDailyFreshnessCap: true });
    assert.match(onSql.calls[0].sql, /make_interval\(hours =>/i);
    assert.match(onSql.calls[1].sql, /make_interval\(hours =>/i);
  });

  it('buildCreatorPhase2FreshnessClause skips 18h/UTC-day cap when false/omitted, enforces when true, and keeps 10m Pidgets dedup', async () => {
    const offSql = createMockSql(() => []);
    await offSql`SELECT 1 WHERE ${buildCreatorPhase2FreshnessClause(offSql, { forceRefresh: false })}`;
    const offQ = offSql.calls[0].sql;
    assert.equal(/MAKE_INTERVAL\(hours =>/i.test(offQ), false);
    assert.equal(/AT TIME ZONE 'UTC'\)::date/i.test(offQ), false);
    assert.match(offQ, /MAKE_INTERVAL\(mins =>/i);
    assert.ok(offSql.calls[0].values.includes(10));

    const onSql = createMockSql(() => []);
    await onSql`SELECT 1 WHERE ${buildCreatorPhase2FreshnessClause(onSql, { forceRefresh: false, enforceDailyFreshnessCap: true })}`;
    const onQ = onSql.calls[0].sql;
    assert.match(onQ, /MAKE_INTERVAL\(hours =>/i);
    assert.match(onQ, /AT TIME ZONE 'UTC'\)::date/i);
    assert.match(onQ, /MAKE_INTERVAL\(mins =>/i);

    const forceSql = createMockSql(() => []);
    await forceSql`SELECT 1 WHERE ${buildCreatorPhase2FreshnessClause(forceSql, { forceRefresh: true, enforceDailyFreshnessCap: true })}`;
    assert.equal(/MAKE_INTERVAL\(/i.test(forceSql.calls[0].sql), false);
  });

  it('wires getSystemSettings + ENFORCE_DAILY_FRESHNESS_CAP CLI/env overrides in creator-profile-metrics.mjs and worker slices', async () => {
    const makeSysSql = (capVal) => createMockSql((q) => {
      if (/FROM system_settings/i.test(q)) {
        return capVal === null ? [] : [{ overnight_stages: { enforce_daily_freshness_cap: capVal }, updated_at: null }];
      }
      return [];
    });

    // creator-profile-metrics.mjs parseCliArgsForTest
    assert.equal(parseCliArgsForTest([], {}).enforceDailyFreshnessCap, undefined);
    assert.equal(parseCliArgsForTest(['--enforce-daily-freshness-cap'], {}).enforceDailyFreshnessCap, true);
    assert.equal(parseCliArgsForTest(['--enforce-daily-freshness-cap=false'], {}).enforceDailyFreshnessCap, false);
    assert.equal(parseCliArgsForTest(['--enforce-daily-freshness-cap=true'], {}).enforceDailyFreshnessCap, true);

    // Stage 4 runPlanForTest: default false, DB true, env override false/true, CLI override false
    const planDefaultSql = makeSysSql(null);
    await runPlanForTest(planDefaultSql, parseCliArgsForTest(['--plan'], {}));
    assert.equal(/make_interval\(hours =>/i.test(planDefaultSql.calls.find((c) => /WITH\s+raw_handles/i.test(c.sql)).sql), false);

    const planDbTrueSql = makeSysSql(true);
    await runPlanForTest(planDbTrueSql, parseCliArgsForTest(['--plan'], {}));
    assert.match(planDbTrueSql.calls.find((c) => /WITH\s+raw_handles/i.test(c.sql)).sql, /make_interval\(hours =>/i);

    const planEnvFalseSql = makeSysSql(true);
    await runPlanForTest(planEnvFalseSql, parseCliArgsForTest(['--plan'], { ENFORCE_DAILY_FRESHNESS_CAP: 'false' }));
    assert.equal(/make_interval\(hours =>/i.test(planEnvFalseSql.calls.find((c) => /WITH\s+raw_handles/i.test(c.sql)).sql), false);

    const planEnvTrueSql = makeSysSql(false);
    await runPlanForTest(planEnvTrueSql, parseCliArgsForTest(['--plan'], { ENFORCE_DAILY_FRESHNESS_CAP: 'true' }));
    assert.match(planEnvTrueSql.calls.find((c) => /WITH\s+raw_handles/i.test(c.sql)).sql, /make_interval\(hours =>/i);

    const planCliFalseSql = makeSysSql(true);
    await runPlanForTest(planCliFalseSql, parseCliArgsForTest(['--plan', '--enforce-daily-freshness-cap=false'], { ENFORCE_DAILY_FRESHNESS_CAP: 'true' }));
    assert.equal(/make_interval\(hours =>/i.test(planCliFalseSql.calls.find((c) => /WITH\s+raw_handles/i.test(c.sql)).sql), false);

    // Stage 4 runWorkerForTest live fallback reads system_settings
    const workerDbTrueSql = makeSysSql(true);
    await runWorkerForTest(workerDbTrueSql, parseCliArgsForTest([], {}));
    assert.match(workerDbTrueSql.calls.find((c) => /WITH\s+raw_handles/i.test(c.sql)).sql, /make_interval\(hours =>/i);

    // Stage 2 runMultiAccountBatchPhase2Slice: default false, DB true, env override false/true
    const p2DefaultSql = makeSysSql(null);
    await runMultiAccountBatchPhase2Slice(p2DefaultSql, [11], { workerIndex: 0, workerTotal: 1, env: {} });
    const p2DefaultQ = p2DefaultSql.calls.find((c) => /candidate_tracked/i.test(c.sql)).sql;
    assert.equal(/MAKE_INTERVAL\(hours =>/i.test(p2DefaultQ), false);
    assert.match(p2DefaultQ, /MAKE_INTERVAL\(mins =>/i);

    const p2DbTrueSql = makeSysSql(true);
    await runMultiAccountBatchPhase2Slice(p2DbTrueSql, [11], { workerIndex: 0, workerTotal: 1, env: {} });
    assert.match(p2DbTrueSql.calls.find((c) => /candidate_tracked/i.test(c.sql)).sql, /MAKE_INTERVAL\(hours =>/i);

    const p2EnvFalseSql = makeSysSql(true);
    await runMultiAccountBatchPhase2Slice(p2EnvFalseSql, [11], { workerIndex: 0, workerTotal: 1, env: { ENFORCE_DAILY_FRESHNESS_CAP: 'false' } });
    assert.equal(/MAKE_INTERVAL\(hours =>/i.test(p2EnvFalseSql.calls.find((c) => /candidate_tracked/i.test(c.sql)).sql), false);

    const p2EnvTrueSql = makeSysSql(false);
    await runMultiAccountBatchPhase2Slice(p2EnvTrueSql, [11], { workerIndex: 0, workerTotal: 1, env: { ENFORCE_DAILY_FRESHNESS_CAP: 'true' } });
    assert.match(p2EnvTrueSql.calls.find((c) => /candidate_tracked/i.test(c.sql)).sql, /MAKE_INTERVAL\(hours =>/i);
  });
});

describe('284.3 H11B — Stage 2 Log, Dashboard Creators Subtitle & Workflow Description', () => {
  it('clarifies Stage 2 full-sweep/manual tracked creator pins in fleet dispatch log, dashboard UI (0 XSS), and workflow YAML', async () => {
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const sql = createMockSql((q) => {
        if (/active_tracked_pins/i.test(q)) return [{ active_tracked_pins: 7 }];
        if (/active_watchlist_creators/i.test(q)) return [{ active_watchlist_creators: 2, paused_watchlist_creators: 0, full_sweep_due_creators: 1 }];
        if (/campaign_full_sweep_due/i.test(q)) return [{ campaign_full_sweep_due: 0 }];
        return [];
      });
      await runCreatorFleetDispatch({
        sql,
        env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1' },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
      });
    } finally {
      console.log = origLog;
    }
    assert.ok(logs.some((line) => line.includes('Stage 2 full-sweep/manual tracked creator pin(s)')));

    const html = getDashboardCreatorsHtml({ safeFolderId: '' });
    assert.match(html, /Tracked daily pins/);
    assert.match(html, /Stage 2 full-sweep\/manual queue \(Stage 1B auto-tracked pins sync via Daily Pulse\)\./);
    assert.equal(/\b(?:x-html|innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/i.test(html), false);

    const wf = await loadWorkflowText('creator-profile-metrics.yml');
    assert.match(wf, /force_refresh:\s*\n\s+description:\s*'[^']*optional \/settings daily freshness cap/i);
  });
});
