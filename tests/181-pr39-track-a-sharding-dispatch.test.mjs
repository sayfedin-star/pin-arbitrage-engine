/**
 * tests/181-pr39-track-a-sharding-dispatch.test.mjs
 *
 * PR #39 Track A Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 * 1. Unified Option A+ shard kernel (`resolveOptionAShardCount`) & divisor-of-20 snapping (`6->5`, `12->10`, `16->10`, `4->4`, `20->20`)
 * 2. Cold-start (`serp ∩ velocity`, `wk.last_crawled_at IS NULL` & global `MAX(wk_o.last_crawled_at) IS NULL`) vs Pass 2 (`enableSerpHarvest: false -> 1 shard`)
 * 3. Unified 6-pool `countDueVelocityPins` & strictly folder-scoped `campaign_dismissed_pins` exclusion (`WS1 === WSN`)
 * 4. Campaign dismiss cache invalidation includes `'domains'` scope (`removeCampaignTrackedPin` & `bulkDismissCampaignTrackedPins`)
 * 5. Stage 2/3/4/5 & Related Pins sizing, Target #2 (0 duplicate ANALYZE), Target #6 (matrix dedup), Target #7 (Related Pins 400 shard / 80 seed ceiling)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getCacheEpochSnapshot,
  domainIntelligenceCache,
  crossoverCache,
  pinDossierCache,
  invalidateWorkspaceCaches
} from '../src/lib/cache-registry.mjs';
import { getWorkspaceScopeEpoch, _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import {
  removeCampaignTrackedPin,
  bulkDismissCampaignTrackedPins
} from '../src/modules/keywords/campaign-tracking-dismiss.mjs';
import { resolveOptionAShardCount } from '../scripts/lib/fleet-matrix.mjs';
import { computePhase1BWorkloadPlan } from '../scripts/lib/keyword-fleet-dispatch-config.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { countDueVelocityPins } from '../scripts/lib/keyword-fleet-resume.mjs';
import { readWorkerRuntimeConfig } from '../scripts/keyword-velocity-crawler.mjs';
import { runCreatorFleetDispatch, runCreatorFleetConsolidate } from '../scripts/creator-fleet.mjs';
import { computeDynamicShardPlan } from '../scripts/lib/taxonomy-manifest-planner.mjs';
import { computeCreatorMetricsShardCount } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { computeDomainShardCount } from '../scripts/domain-enrich.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { enrichCandidatesWithPinMetrics } from '../scripts/lib/cluster-intel-enrichment.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

async function withPatchedEnv(patch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('181.1 Unified Option A+ Shard Kernel & Divisor-of-20 Snapping', () => {
  it('enforces workload<=0->0, minFloorThreshold->1, ceil clamping, and divisor-of-20 snapping strictly <= maxShards', () => {
    for (const bad of [0, -1, -500, Number.NaN, null, undefined]) {
      assert.equal(resolveOptionAShardCount({ workload: bad, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards: 20, snapToDivisorsOf20: true }), 0);
    }

    // Phase 1B Velocity profile: itemsPerShard=5000, minFloorThreshold=1000, minShards=2, snapToDivisorsOf20=true
    const p1b = (workload, maxShards = 20) => resolveOptionAShardCount({
      workload, itemsPerShard: 5000, minFloorThreshold: 1000, minShards: 2, maxShards, snapToDivisorsOf20: true
    });
    assert.deepEqual([p1b(1), p1b(350), p1b(999)], [1, 1, 1], 'workload < minFloorThreshold must return 1');
    assert.deepEqual([p1b(1000), p1b(10000), p1b(10001), p1b(20001), p1b(25001), p1b(50001)], [2, 2, 4, 5, 10, 20]);

    // Strictly bounded by largest divisor of 20 <= maxShards (6->5, 12->10, 16->10, 4->4, 20->20, 3->2, 1->1)
    assert.deepEqual(
      [6, 12, 16, 4, 20, 3, 1].map((maxShards) => p1b(100_000, maxShards)),
      [5, 10, 10, 4, 20, 2, 1]
    );

    // Non-snapped linear fleets (Phase 1A=25, Stage 3=100, Stage 4=350, Stage 5=75)
    assert.deepEqual(
      [1, 25, 26, 200, 300, 600].map((w) => resolveOptionAShardCount({ workload: w, itemsPerShard: 25, minShards: 1, maxShards: 12 })),
      [1, 1, 2, 8, 12, 12]
    );
    assert.equal(resolveOptionAShardCount({ workload: 150, itemsPerShard: 100, minShards: 1, maxShards: 12 }), 2);
    assert.equal(resolveOptionAShardCount({ workload: 701, itemsPerShard: 350, minShards: 1, maxShards: 20 }), 3);
    assert.equal(resolveOptionAShardCount({ workload: 151, itemsPerShard: 75, minShards: 1, maxShards: 20 }), 3);
  });
});

describe('181.2 Stage 0 Cold-Start (serp ∩ velocity, wk.last_crawled_at IS NULL) vs Pass 2 Safe-Zone Fan-Out', () => {
  it('computes cold-start expectedNewSerpPins strictly on serp ∩ velocity uncrawled rows and fans out Pass 2 across fresh Azure IPs', async () => {
    // 1. Cold-start 500 uncrawled serp ∩ velocity keywords (Top-N=25) -> 18,750 expected -> 16 shards (linear 1..maxShards=16)
    const kws500 = Array.from({ length: 500 }, (_, i) => ({
      id: i + 1, effective_serp_top_n: 25, last_crawled_at: null, is_uncrawled: true
    }));
    const cold500 = computePhase1BWorkloadPlan({
      existingDuePinsToday: 0, enableSerpHarvest: true,
      serpTargetRows: kws500, velocityTargetRows: kws500, maxShards: 16
    });
    assert.deepEqual(
      [cold500.uncrawledSerpVelocityKeywords, cold500.avgTopN, cold500.expectedNewSerpPins, cold500.shardCount],
      [500, 25, 18750, 16]
    );

    // 2. SERP-only campaign (serp_crawl_enabled=TRUE, velocity_tracking_enabled=FALSE) NEVER inflates Phase 1B
    const serpOnly = computePhase1BWorkloadPlan({
      existingDuePinsToday: 0, enableSerpHarvest: true,
      serpTargetRows: kws500, velocityTargetRows: [], maxShards: 20
    });
    assert.deepEqual([serpOnly.serpVelocityCount, serpOnly.expectedNewSerpPins, serpOnly.phase1bWorkload, serpOnly.shardCount], [0, 0, 0, 0]);

    // 3. Already-crawled serp ∩ velocity keywords with 0 existing due pins -> 0 expectedNewSerpPins (no *2 fudge), floored to 1 shard
    const crawled200 = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1, effective_serp_top_n: 25, last_crawled_at: '2026-12-20T03:00:00Z', is_uncrawled: false
    }));
    const warmZeroDue = computePhase1BWorkloadPlan({
      existingDuePinsToday: 0, enableSerpHarvest: true,
      serpTargetRows: crawled200, velocityTargetRows: crawled200, maxShards: 20
    });
    assert.deepEqual([warmZeroDue.uncrawledSerpVelocityKeywords, warmZeroDue.expectedNewSerpPins, warmZeroDue.shardCount], [0, 0, 1]);

    // 4. Pass 2 (enableSerpHarvest=false) ignores uncrawled keywords & linearly sizes remaining due pins across fresh Azure IPs
    const pass2Small = computePhase1BWorkloadPlan({
      existingDuePinsToday: 350, enableSerpHarvest: false,
      serpTargetRows: kws500, velocityTargetRows: kws500, maxShards: 20
    });
    assert.deepEqual([pass2Small.expectedNewSerpPins, pass2Small.phase1bWorkload, pass2Small.shardCount], [0, 350, 3]);

    const pass2Zero = computePhase1BWorkloadPlan({
      existingDuePinsToday: 0, enableSerpHarvest: false,
      serpTargetRows: kws500, velocityTargetRows: kws500, maxShards: 20
    });
    assert.deepEqual([pass2Zero.phase1bWorkload, pass2Zero.shardCount], [0, 0]);

    // 5. End-to-end Stage 0 dispatch: workspace mode uses wk.last_crawled_at IS NULL, global mode uses MAX(wk_o.last_crawled_at) IS NULL
    const makeDispatchSql = ({ serpRows, velRows, remainingDue }) => createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25 }];
      if (/effective_serp_top_n/i.test(q) && /FROM tracked_keywords/i.test(q)) return serpRows;
      if (/FROM tracked_keywords tk/i.test(q) && !/effective_serp_top_n/i.test(q)) return velRows;
      if (/AS remaining/i.test(q)) return [{ remaining: remainingDue }];
      return [];
    });

    // Pass 2 via runKeywordFleetDispatch (ENABLE_SERP_HARVEST=false, 350 remaining) -> 0 Phase 1A, 3 Phase 1B shards
    const pass2Sql = makeDispatchSql({ serpRows: kws500, velRows: kws500, remainingDue: 350 });
    const pass2Out = await runKeywordFleetDispatch({
      sql: pass2Sql,
      env: { WORKSPACE_ID: '2', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false' }
    });
    assert.deepEqual([pass2Out.phase1aTaskCount, pass2Out.phase1bTaskCount], [0, 3]);

    // Workspace mode SQL check (wk.last_crawled_at IS NULL, never tracked_keywords.last_crawled_at)
    const ws2Sql = makeDispatchSql({ serpRows: kws500.slice(0, 60), velRows: kws500.slice(0, 60), remainingDue: 0 });
    const ws2Out = await runKeywordFleetDispatch({
      sql: ws2Sql,
      env: { WORKSPACE_ID: '2', TRIGGER_SOURCE: 'interactive', ENABLE_SERP_HARVEST: 'true' }
    });
    assert.deepEqual([ws2Out.phase1aTaskCount, ws2Out.phase1bTaskCount], [3, 12]);
    const ws2SerpQ = ws2Sql.calls.find((c) => /effective_serp_top_n/i.test(c.sql))?.sql || '';
    assert.match(ws2SerpQ, /wk\.last_crawled_at\s+IS\s+NULL/i);
    assert.equal(/tk\.last_crawled_at/i.test(ws2SerpQ), false);

    // Global mode (workspaceId=null) SQL check: MAX(wk_o.last_crawled_at) IS NULL (matching shared UMP)
    const globalSql = makeDispatchSql({ serpRows: crawled200.slice(0, 25), velRows: crawled200.slice(0, 25), remainingDue: 0 });
    const globalOut = await runKeywordFleetDispatch({
      sql: globalSql,
      env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true' }
    });
    assert.deepEqual([globalOut.phase1aTaskCount, globalOut.phase1bTaskCount], [1, 1]);
    const globalSerpQ = globalSql.calls.find((c) => /effective_serp_top_n/i.test(c.sql))?.sql || '';
    assert.match(globalSerpQ, /MAX\(wk_o\.last_crawled_at\)\s+IS\s+NULL/i);
    assert.equal(/tk\.last_crawled_at/i.test(globalSerpQ), false);
  });
});

describe('181.3 Unified 6-Pool countDueVelocityPins & Folder-Scoped Dismiss Exclusion + Domains Invalidation', () => {
  it('enforces strictly folder-scoped campaign_dismissed_pins exclusion across WS1/WS2/global & folder scopes', async () => {
    const assertFolderScopedDismiss = (sqlText, label) => {
      assert.match(
        sqlText,
        /NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = ctp\.workspace_id\s+AND cdp\.folder_id = ctp\.folder_id\s+AND cdp\.pin_id = ctp\.pin_id\s*\)/i,
        `${label}: campaign_tracked_pins must use strictly folder-scoped campaign_dismissed_pins exclusion`
      );
      assert.match(
        sqlText,
        /\(wnp\.folder_id IS NULL OR NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = wnp\.workspace_id\s+AND cdp\.folder_id = wnp\.folder_id\s+AND cdp\.pin_id = wnp\.pin_id\s*\)\)/i,
        `${label}: workspace_newborn_pins must use folder-scoped (NULL-safe) campaign_dismissed_pins exclusion`
      );
      const matches = sqlText.match(/FROM campaign_dismissed_pins cdp[\s\S]*?\)/gi) || [];
      assert.ok(matches.length >= 2, `${label}: expected >= 2 campaign_dismissed_pins predicates`);
      for (const m of matches) {
        assert.match(m, /cdp\.folder_id\s*=/i, `${label}: must NEVER match campaign_dismissed_pins without folder_id`);
      }
    };

    for (const wid of [1, 2, null]) {
      const sql = createMockSql(() => [{ remaining: 42 }]);
      const cnt = await countDueVelocityPins(sql, { todayUtcIso: '2026-12-23', workspaceId: wid, velocityKeywordIds: [10, 20] });
      assert.equal(cnt, 42);
      const q = sql.calls[0].sql;
      for (const pool of ['keyword_serp_positions', 'campaign_tracked_pins', 'workspace_watchlist', 'workspace_newborn_pins', 'workspace_creator_tracked_pins', 'competitor_board_pins']) {
        assert.ok(q.includes(pool), `ws=${wid}: global 6-pool query must include ${pool}`);
      }
      assertFolderScopedDismiss(q, `global ws=${wid}`);
    }

    // Folder-scoped countDueVelocityPins also enforces folder-scoped campaign_dismissed_pins on ctp & wnp
    const folderSql = createMockSql(() => [{ remaining: 17 }]);
    assert.equal(await countDueVelocityPins(folderSql, { todayUtcIso: '2026-12-23', workspaceId: 2, folderId: 9 }), 17);
    assertFolderScopedDismiss(folderSql.calls[0].sql, 'folder ws=2 f=9');

    // Targeted run with empty velocityKeywordIds short-circuits to 0 with 0 DB queries
    const emptyTargetSql = createMockSql(() => [{ remaining: 99 }]);
    assert.equal(await countDueVelocityPins(emptyTargetSql, { workspaceId: 2, intakeBatchId: 'intake_ws_2_b1', velocityKeywordIds: [] }), 0);
    assert.equal(emptyTargetSql.calls.length, 0);

    // forceRefresh: true omits ONLY same-day staleness & hydration_attempted_utc while keeping liveUmp, ignored, & folder-scoped dismiss
    for (const [label, opts] of [
      ['global force', { workspaceId: 2, velocityKeywordIds: [10] }],
      ['folder force', { workspaceId: 2, folderId: 9 }],
      ['targeted force', { workspaceId: 2, targetKeyword: 'oak desk', velocityKeywordIds: [10] }]
    ]) {
      const defSql = createMockSql(() => [{ remaining: 0 }]);
      await countDueVelocityPins(defSql, { todayUtcIso: '2026-12-23', enforceDailyFreshnessCap: true, ...opts });
      assert.match(defSql.calls[0].sql, /last_scraped_at/i, `${label} default must apply staleness filter`);
      assert.match(defSql.calls[0].sql, /hydration_attempted_utc/i, `${label} default must apply attempt filter`);

      const frSql = createMockSql(() => [{ remaining: 50_000 }]);
      assert.equal(await countDueVelocityPins(frSql, { todayUtcIso: '2026-12-23', ...opts, forceRefresh: true }), 50_000);
      const fq = frSql.calls[0].sql;
      assert.equal(/last_scraped_at/i.test(fq), false, `${label} forceRefresh=true must omit staleness filter`);
      assert.equal(/hydration_attempted_utc/i.test(fq), false, `${label} forceRefresh=true must omit attempt filter`);
      assert.match(fq, /keyword_ignored_pins/i, `${label} forceRefresh=true must keep ignored exclusion`);
      assert.match(fq, /ump\.pin_status\s*=\s*'live'/i, `${label} forceRefresh=true must keep liveMasterPinPredicateSql`);
      if (label !== 'targeted force') assertFolderScopedDismiss(fq, label);
    }

    // End-to-end Stage 0 FORCE_REFRESH / FORCE_DEEP_REFRESH sizing across Modes A, B, and C (no 0-worker no-op or 1-shard under-provisioning)
    const crawled50 = Array.from({ length: 50 }, (_, i) => ({
      id: i + 1, keyword: `kw ${i}`, effective_serp_top_n: 25, last_crawled_at: '2026-12-23T02:00:00Z', is_uncrawled: false
    }));
    const makeForceSql = (liveCount) => createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25 }];
      if (/AS has_active_velocity/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true, has_active_campaign_folder: true, has_workspace_keyword: true, has_active_workspace_keyword: true }];
      if (/FROM keyword_folders kf/i.test(q)) return [{ id: 9, name: 'Camp 9', workspace_id: 2, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {}, workspace_default_serp_top_n: 25 }];
      if (/AS remaining/i.test(q)) return [{ remaining: /hydration_attempted_utc/i.test(q) ? 0 : liveCount }];
      if (/effective_serp_top_n/i.test(q) && /FROM tracked_keywords/i.test(q)) return crawled50;
      if (/FROM tracked_keywords tk/i.test(q)) return crawled50;
      if (/FROM tracked_keywords/i.test(q)) return [crawled50[0]];
      return [];
    });

    // Mode A: ENABLE_SERP_HARVEST=false + FORCE_REFRESH=true -> launches 12 shards (PR-16A Envoy cap 12), never 0-worker no-op
    const modeAForce = await runKeywordFleetDispatch({
      sql: makeForceSql(50_000), env: { WORKSPACE_ID: '2', ENABLE_SERP_HARVEST: 'false', FORCE_REFRESH: 'true' }
    });
    assert.deepEqual([modeAForce.phase1aTaskCount, modeAForce.phase1bTaskCount], [0, 12]);

    // Mode A: ENABLE_SERP_HARVEST=true + FORCE_DEEP_REFRESH=true on already-crawled 50k catalog (PR-16A Envoy cap 12 -> 12 shards, never 1)
    const modeADeep = await runKeywordFleetDispatch({
      sql: makeForceSql(50_000), env: { WORKSPACE_ID: '2', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true', FORCE_DEEP_REFRESH: 'true' }
    });
    assert.deepEqual([modeADeep.phase1aTaskCount, modeADeep.phase1bTaskCount], [2, 12]);

    // Mode C (folder): ENABLE_SERP_HARVEST=false + FORCE_DEEP_REFRESH=true -> 12 shards (PR-16A Envoy cap 12), never 0
    const modeCForce = await runKeywordFleetDispatch({
      sql: makeForceSql(20_000), env: { WORKSPACE_ID: '2', FOLDER_ID: '9', ENABLE_SERP_HARVEST: 'false', FORCE_DEEP_REFRESH: 'true', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.deepEqual([modeCForce.phase1aTaskCount, modeCForce.phase1bTaskCount], [0, 12]);

    // Mode B (single keyword): ENABLE_SERP_HARVEST=false + FORCE_REFRESH=true -> 12 shards (PR-16A Envoy cap 12), never 0
    const modeBForce = await runKeywordFleetDispatch({
      sql: makeForceSql(6_000), env: { WORKSPACE_ID: '2', TARGET_KEYWORD: 'kw 0', ENABLE_SERP_HARVEST: 'false', FORCE_REFRESH: 'true', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.deepEqual([modeBForce.phase1aTaskCount, modeBForce.phase1bTaskCount], [0, 12]);
  });

  it('includes domains in invalidateWorkspaceMutation scopes for single & bulk campaign dismiss while preserving domains_ws Dual-ID narrowing (WS1 === WS2)', async () => {
    invalidateWorkspaceCaches(null);
    _resetCacheEpochsForTest();
    try {
      for (const wid of [1, 2]) {
        const makeDismissSql = () => createMockSql((q) => {
          if (/FROM keyword_folders/i.test(q)) return [{ id: 15, workspace_id: wid, name: `Camp WS${wid}` }];
          if (/FROM keyword_serp_positions/i.test(q)) return [];
          if (/UPDATE campaign_tracked_pins/i.test(q)) return [{ pin_id: '123456789012', source_type: 'newborn' }];
          if (/INSERT INTO public\.campaign_dismissed_pins/i.test(q)) return [{ pin_id: '123456789012' }];
          return [];
        });

        domainIntelligenceCache.set(`ws:${wid}:domains:leaderboard:f15`, { rows: [1] });
        crossoverCache.set(`ws:${wid}:folder:99`, { keepFolder: 99 });
        pinDossierCache.set(`ws:${wid}:pin:999999999999`, { keepPin: true });
        const beforeSingle = getCacheEpochSnapshot(wid).scopes;
        const preDomainsWs = getWorkspaceScopeEpoch(wid, 'domains_ws');
        const singleRes = await removeCampaignTrackedPin(makeDismissSql(), {
          folderId: 15, workspaceId: wid, pinId: '123456789012'
        });
        assert.equal(singleRes.dismissed_count, 1);
        const afterSingle = getCacheEpochSnapshot(wid).scopes;
        for (const scope of ['folders', 'taxonomy', 'newborn', 'pulse', 'pins', 'domains']) {
          assert.ok(afterSingle[scope] > beforeSingle[scope], `WS${wid} single dismiss must bump "${scope}" epoch`);
        }
        assert.equal(getWorkspaceScopeEpoch(wid, 'domains_ws'), preDomainsWs, `WS${wid} folder-scoped dismiss must NOT bump domains_ws`);
        assert.equal(domainIntelligenceCache.get(`ws:${wid}:domains:leaderboard:f15`), undefined, `WS${wid} dismiss must evict domainIntelligenceCache`);
        assert.deepEqual(crossoverCache.get(`ws:${wid}:folder:99`), { keepFolder: 99 }, `WS${wid} dismiss must preserve sibling folder crossoverCache`);
        assert.deepEqual(pinDossierCache.get(`ws:${wid}:pin:999999999999`), { keepPin: true }, `WS${wid} dismiss must preserve unrelated pinDossierCache`);

        domainIntelligenceCache.set(`ws:${wid}:domains:leaderboard:bulk`, { rows: [2] });
        const beforeBulk = getCacheEpochSnapshot(wid).scopes;
        const bulkRes = await bulkDismissCampaignTrackedPins(makeDismissSql(), {
          folderId: 15, workspaceId: wid, pinIds: ['123456789012']
        });
        assert.equal(bulkRes.dismissed_count, 1);
        const afterBulk = getCacheEpochSnapshot(wid).scopes;
        assert.ok(afterBulk.domains > beforeBulk.domains, `WS${wid} bulk dismiss must bump "domains" epoch`);
        assert.equal(domainIntelligenceCache.get(`ws:${wid}:domains:leaderboard:bulk`), undefined, `WS${wid} bulk dismiss must evict domainIntelligenceCache`);

        // Workspace-wide domains invalidation (no entity filter) MUST bump domains_ws and evict sibling caches
        invalidateWorkspaceCaches(wid, { scopes: ['domains'] });
        assert.ok(getWorkspaceScopeEpoch(wid, 'domains_ws') > preDomainsWs, `WS${wid} workspace-wide domains invalidation must bump domains_ws`);
        assert.equal(crossoverCache.get(`ws:${wid}:folder:99`), undefined);
        assert.equal(pinDossierCache.get(`ws:${wid}:pin:999999999999`), undefined);
      }
    } finally {
      invalidateWorkspaceCaches(null);
      _resetCacheEpochsForTest();
    }
  });
});

describe('181.4 Stage 2/3/4/5/Related Sizing, Target #2 (0 ANALYZE), Target #6 (Matrix Dedup), Target #7 (Related Ceiling)', () => {
  it('sizes Stage 2 creators strictly off activeCreators (80) & fullSweepDueCreators (5), ignores activeTrackedPinsCount, and skips Stage 2 ANALYZE', async () => {
    const makeCreatorSql = ({ activeCount, fullSweepDue, trackedPins }) => createMockSql((q) => {
      if (/FROM public\.workspace_creator_tracked_pins/i.test(q)) return [{ active_tracked_pins: trackedPins }];
      if (/AS full_sweep_due_creators/i.test(q)) return [{ active_watchlist_creators: activeCount, paused_watchlist_creators: 0, full_sweep_due_creators: fullSweepDue }];
      if (/AS campaign_full_sweep_due/i.test(q)) return [{ campaign_full_sweep_due: 0 }];
      if (/AS sweep_mode/i.test(q) && /FROM competitor_profiles cp/i.test(q)) {
        return Array.from({ length: activeCount }, (_, i) => ({ id: i + 1, username: `cr_${i + 1}`, sweep_mode: i < fullSweepDue ? 'full_sweep' : 'metrics_only', last_synced_at: null }));
      }
      return [];
    });

    // Huge activeTrackedPinsCount (500,000) MUST NOT inflate shards when activeCreators=40 & fullSweepDue=2
    const lowCreatorsHugePins = await runCreatorFleetDispatch({
      sql: makeCreatorSql({ activeCount: 40, fullSweepDue: 2, trackedPins: 500_000 }),
      env: { WORKSPACE_ID: '1', TARGET_ACCOUNT: 'all', TRIGGER_SOURCE: 'overnight' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(lowCreatorsHugePins.taskCount, 1);

    // activeCreators=240 (ceil(240/80)=3) vs fullSweepDue=2 (ceil(2/5)=1) -> max(3, 1) = 3
    const activeDominates = await runCreatorFleetDispatch({
      sql: makeCreatorSql({ activeCount: 240, fullSweepDue: 2, trackedPins: 0 }),
      env: { WORKSPACE_ID: '1', TARGET_ACCOUNT: 'all', TRIGGER_SOURCE: 'overnight' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(activeDominates.taskCount, 3);

    // activeCreators=40 (1) vs fullSweepDue=25 (ceil(25/5)=5) -> max(1, 5) = 5; pulse_only ignores fullSweepDue -> 1
    const sweepDominates = await runCreatorFleetDispatch({
      sql: makeCreatorSql({ activeCount: 40, fullSweepDue: 25, trackedPins: 0 }),
      env: { WORKSPACE_ID: '1', TARGET_ACCOUNT: 'all', TRIGGER_SOURCE: 'overnight' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    const pulseOnly = await runCreatorFleetDispatch({
      sql: makeCreatorSql({ activeCount: 40, fullSweepDue: 25, trackedPins: 0 }),
      env: { WORKSPACE_ID: '1', TARGET_ACCOUNT: 'all', CRAWL_MODE: 'pulse_only', TRIGGER_SOURCE: 'overnight' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.deepEqual([sweepDominates.taskCount, pulseOnly.taskCount], [5, 1]);

    // Target #2: Stage 2 consolidate runs 0 ANALYZE statements
    const consSql = createMockSql(() => []);
    await runCreatorFleetConsolidate({ sql: consSql, env: { MODE: 'creator_sweep' }, pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }) });
    assert.equal(consSql.calls.some((c) => /\bANALYZE\b/i.test(c.sql)), false);

    // Stage 3 (100), Stage 4 (200), Stage 5 (75) — overnight regime capped at OVERNIGHT_CAP = 16
    assert.deepEqual([computeDynamicShardPlan(100).shardCount, computeDynamicShardPlan(101).shardCount, computeDynamicShardPlan(2000, { triggerSource: 'overnight' }).shardCount], [1, 2, 16]);
    assert.deepEqual([computeCreatorMetricsShardCount(200), computeCreatorMetricsShardCount(201), computeCreatorMetricsShardCount(4000, { triggerSource: 'overnight' })], [1, 2, 16]);
    assert.deepEqual([computeDomainShardCount(75), computeDomainShardCount(76), computeDomainShardCount(1500, { triggerSource: 'overnight' })], [1, 2, 16]);
  });

  it('removes legacy duplicate matrix fields/env vars (Target #6) and enforces Related Pins plan-enrich snapping & 400/80 ceiling (Target #7)', async () => {
    // Target #6: crawler ignores removed KEYWORD_IDS / ALL_KEYWORD_IDS / ALL_SERP_KEYWORD_IDS, reads SERP_KEYWORD_IDS / VELOCITY_KEYWORD_IDS
    await withPatchedEnv({
      KEYWORD_IDS: '901,902', ALL_KEYWORD_IDS: '903,904', ALL_SERP_KEYWORD_IDS: '905,906',
      SERP_KEYWORD_IDS: undefined, VELOCITY_KEYWORD_IDS: undefined, WORKSPACE_ID: '1'
    }, () => {
      const cfgLegacyOnly = readWorkerRuntimeConfig();
      assert.deepEqual([cfgLegacyOnly.serpKeywordIdsInput, cfgLegacyOnly.velocityKeywordIdsInput, cfgLegacyOnly.allSerpKeywordIdsInput], [[], [], []]);
      assert.deepEqual([cfgLegacyOnly.hasExplicitKeywordIdsEnv, cfgLegacyOnly.hasExplicitAllKeywordIdsEnv, cfgLegacyOnly.hasExplicitAllSerpKeywordIdsEnv], [false, false, false]);
    });
    await withPatchedEnv({
      KEYWORD_IDS: undefined, ALL_KEYWORD_IDS: undefined, ALL_SERP_KEYWORD_IDS: undefined,
      SERP_KEYWORD_IDS: '11,22', VELOCITY_KEYWORD_IDS: '11,22,33', WORKSPACE_ID: '1'
    }, () => {
      const cfgCanonical = readWorkerRuntimeConfig();
      assert.deepEqual([cfgCanonical.serpKeywordIdsInput, cfgCanonical.velocityKeywordIdsInput], [[11, 22], [11, 22, 33]]);
      assert.deepEqual([cfgCanonical.hasExplicitKeywordIdsEnv, cfgCanonical.hasExplicitAllKeywordIdsEnv], [true, true]);
    });

    // Related Pins plan-enrich divisor-of-20 snapping across fanout (6->5), interactive (20->20), overnight_tail (16->10)
    const runPlanEnrich = (candCount, triggerSource) => withPatchedEnv({
      WORKSPACE_ID: '1', FOLDER_ID: '', GITHUB_OUTPUT: '', TRIGGER_SOURCE: triggerSource,
      TARGET_PIN_ID: '100000000001,100000000002'
    }, () => {
      const mockSql = createMockSql((q) => (/COUNT\(DISTINCT\s+cgn\.candidate_pin_id\)/i.test(q) ? [{ cnt: candCount }] : []));
      return runClusterIntelligenceMain({
        getSql: () => mockSql, sql: mockSql, noRetrySql: mockSql, sqlWithRetry: (fn) => fn(),
        enrichCandidatesWithPinMetrics: async () => ({ enrichedRows: [] }),
        buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })),
        jobMode: 'plan-enrich'
      });
    });
    assert.deepEqual([
      (await runPlanEnrich(400, 'overnight_tail')).enrichShardCount,
      (await runPlanEnrich(2500, 'overnight_tail')).enrichShardCount,
      (await runPlanEnrich(15000, 'fanout')).enrichShardCount,
      (await runPlanEnrich(15000, 'interactive')).enrichShardCount,
      (await runPlanEnrich(15000, 'overnight_tail')).enrichShardCount
    ], [1, 4, 5, 20, 10]);

    // Target #7: per-seed default 80 and shared shard-level { remaining: 400 } ceiling across 6 seeds
    const makeCandidates = (prefix, count) => Array.from({ length: count }, (_, i) => ({
      candidate_pin_id: `${prefix}${String(i + 1).padStart(6, '0')}`,
      saves: null, repins: null, age_days: null, daily_velocity: 0
    }));

    // Per-seed default without explicit maxFallbackCalls caps at strictly 80
    let defaultSeedCalls = 0;
    const defaultRes = await enrichCandidatesWithPinMetrics('990000000001', {}, makeCandidates('810000', 110), {
      sql: async () => [],
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async (id) => { defaultSeedCalls += 1; return { id, title: 'Human Title', repins: 10, saves: 20 }; }
    });
    assert.deepEqual([defaultSeedCalls, defaultRes.fallbackCalls], [80, 80]);

    // Shared shard budget decrements across seeds and falls back cleanly to Stage 1 Pidgets once exhausted
    const sharedBudget = { remaining: 10 };
    let totalFallbackCalls = 0;
    const perSeedFallback = [];
    let finalSeedPidgetsHits = 0;
    for (let s = 1; s <= 4; s++) {
      const cands = makeCandidates(`82000${s}`, 6);
      const res = await enrichCandidatesWithPinMetrics(`99000000001${s}`, {}, cands, {
        sql: async () => [],
        maxFallbackCalls: 4,
        shardFallbackBudget: sharedBudget,
        fetchPinsBatchFromPidgets: async (ids) => new Map(ids.map((id) => [id, { repins: 25, saves: 50, domain: 'example.com' }])),
        fetchPinDetails: async (id) => { totalFallbackCalls += 1; return { id, title: 'Deep Title', repins: 25, saves: 50 }; }
      });
      perSeedFallback.push(res.fallbackCalls);
      if (s === 4) finalSeedPidgetsHits = res.pidgetsHits;
    }
    assert.deepEqual(perSeedFallback, [4, 4, 2, 0]);
    assert.deepEqual([totalFallbackCalls, sharedBudget.remaining, finalSeedPidgetsHits], [10, 0, 6]);

    // cluster-intel-runner Job-2 enrich passes ONE shared { remaining: 400 } budget & maxFallbackCalls: 80 across 6 seeds
    const observedBudgets = [];
    const observedPerSeedCaps = [];
    const simulatedSeedCalls = [];
    await withPatchedEnv({
      WORKSPACE_ID: '1', FOLDER_ID: '', SHARD_INDEX: '0', SHARD_TOTAL: '1',
      TARGET_PIN_ID: Array.from({ length: 6 }, (_, i) => String(100000000001 + i)).join(',')
    }, () => {
      const runnerSql = createMockSql(() => []);
      return runClusterIntelligenceMain({
        getSql: () => runnerSql, sql: runnerSql, noRetrySql: runnerSql, sqlWithRetry: (fn) => fn(),
        enrichCandidatesWithPinMetrics: async (_seedId, _h, _c, opts) => {
          observedBudgets.push(opts.shardFallbackBudget);
          observedPerSeedCaps.push(opts.maxFallbackCalls);
          const allowed = Math.min(opts.maxFallbackCalls, opts.shardFallbackBudget.remaining);
          simulatedSeedCalls.push(allowed);
          opts.shardFallbackBudget.remaining -= allowed;
          return { enrichedRows: [] };
        },
        buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id, workspace_id: 1 })),
        jobMode: 'enrich'
      });
    });
    assert.equal(observedBudgets.length, 6);
    assert.ok(observedBudgets.every((b) => b === observedBudgets[0]), 'Job-2 enrich must share one shardFallbackBudget instance across all seeds');
    assert.deepEqual([simulatedSeedCalls, observedBudgets[0].remaining, observedPerSeedCaps], [[80, 80, 80, 80, 80, 0], 0, [80, 80, 80, 80, 80, 80]]);
  });
});
