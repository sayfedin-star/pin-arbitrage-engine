/**
 * tests/44-phase3-w3-serp-delta-and-self-healing.test.mjs
 *
 * Phase 3 Objective 3 (w3) Behavioral Verification Suite (`< 450 LOC`, pure behavioral):
 * 1. 24h UTC-day SERP rank delta guard across all 4 `ON CONFLICT` sites + `stageSerpNewbornDualCapture` split.
 * 2. `reapStaleNewbornRuns` (`started_at`-only watchdog) + wiring in `run-queue-fleet` & Stage 0 dispatch.
 * 3. Collision-free activity lease `taskId`, bounded non-fatal `lease.ready` await & bounded CLI PG pool `max`.
 * 4. Watchlist/Related `0`-candidate stamping, dynamic `seed_dedup_days`, rollback & stranded queue drain.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  persistSerpTransaction
} from '../src/modules/keywords/serp-crawler-post.mjs';
import { stageSerpNewbornDualCapture } from '../src/modules/keywords/serp-newborn-capture.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../src/modules/keywords/serp-guest-store.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { upsertSerpPositionsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { resolveGuestPinsFourTier } from '../src/modules/pins/guest-pin-resolver.mjs';
import {
  ACTIVE_RUN_STATUSES,
  reapStaleNewbornRuns,
  setInMemoryRunProgress,
  getInMemoryRunProgress,
  activeRunAbortControllers,
  inflightNewbornRuns,
  clearNewbornInflightRunsForTest
} from '../src/modules/newborn/run-queue-state.mjs';
import { cancelNewbornRun, createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { runFleetLifecycle } from '../scripts/lib/fleet-runner.mjs';
import { fetchDueWatchlistPinSeeds, finalizeCrawledSeedStaging } from '../scripts/lib/cluster-intel-staging.mjs';
import { crawlSeed } from '../scripts/lib/cluster-intel-crawl.mjs';
import { fetchDueOwnedClusterSeeds } from '../scripts/lib/cluster-intel-campaign.mjs';
import { launchManualRelatedSeedDeep, drainStrandedCampaignGraphSeeds } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { globalPinterestCircuitBreaker } from '../src/core/pinterest/index.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const TWO_WORKSPACES = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

describe('44.1 Phase 3 Objective 3: 24h UTC-Day SERP Rank Delta Guard (All 4 ON CONFLICT Sites)', () => {
  it('guards Site 1 (Auth), Sites 2 & 3 (Guest/Unresolved) & Site 4 (Batch)', async () => {
    assert.equal(typeof stageSerpNewbornDualCapture, 'function');

    // Site 1: persistSerpTransaction Auth ON CONFLICT guard
    const authSql = createMockSql(() => []);
    await persistSerpTransaction(authSql, {
      kid: 11,
      effectiveWorkspaceId: 2,
      keywordRow: { id: 11, keyword: 'minimalist lamp', top_pin_id: null },
      authPassRan: true,
      guestPassRan: false,
      hubSerpPayload: [{ pin_id: '100000000001', rank_position: 4, prev_rank_position: 4, crawled_at: '2026-12-09T01:00:00.000Z' }],
      preparedPins: [{ pin_id: '100000000001', rank_position: 4 }],
      effectiveToken: '00000000-0000-4000-8000-000000000011',
      newbornCaptureEnabled: false
    });
    const site1 = authSql.calls.find((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql));
    assert.ok(site1, 'Site 1 Auth upsert must run');
    assert.match(site1.sql, /auth_last_seen_at/i);
    assert.match(site1.sql, /keyword_serp_positions\.auth_last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(site1.sql, /auth_last_seen_at\s*=\s*COALESCE\(EXCLUDED\.crawled_at,\s*NOW\(\)\)/i);
    assert.equal(/::jsonb\b/.test(site1.sql.replace(/'[^']*'::jsonb/g, '')), false);

    // Sites 2 & 3: persistGuestSerpAndUnresolvedTx Guest + Unresolved ON CONFLICT guards
    const guestSql = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(guestSql, {
      workspaceId: 2,
      keywordId: 11,
      resolvedGuestPins: [{ pin_id: '100000000001', guest_rank_position: 3 }],
      unresolvedGuestPins: [{ image_signature: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', guest_rank_position: 7 }]
    });
    const site2 = guestSql.calls.find((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql));
    const site3 = guestSql.calls.find((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql));
    assert.ok(site2 && site3, 'Sites 2 & 3 upserts must execute');
    assert.match(site2.sql, /NULL,\s*u\.guest_rank_position,\s*NULL::int,\s*u\.guest_rank_position/i, 'Site 2 Day-1 insert must leave prev_guest_rank_position NULL');
    assert.match(site3.sql, /u\.image_signature,\s*u\.guest_rank_position,\s*NULL::int,\s*u\.guest_rank_position/i, 'Site 3 Day-1 insert must leave prev_guest_rank_position NULL');
    assert.match(site2.sql, /prev_guest_rank_position\s*=\s*CASE[\s\S]*guest_last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(site3.sql, /prev_guest_rank_position\s*=\s*CASE[\s\S]*keyword_serp_guest_unresolved\.last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);

    // Site 4: upsertSerpPositionsBatch independent Auth & Guest guards + timestamp updates
    const batchSql = createMockSql(() => []);
    await upsertSerpPositionsBatch(batchSql, [
      { workspace_id: 2, keyword_id: 11, pin_id: '100000000001', rank_position: 5, guest_rank_position: 6, is_displaced: false }
    ]);
    const site4 = batchSql.calls.find((c) => /INSERT INTO keyword_serp_positions/i.test(c.sql));
    assert.ok(site4, 'Site 4 batch upsert must run');
    assert.match(site4.sql, /prev_rank_position\s*=\s*CASE[\s\S]*auth_last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(site4.sql, /prev_guest_rank_position\s*=\s*CASE[\s\S]*guest_last_seen_at AT TIME ZONE 'UTC'\)::date < \(NOW\(\) AT TIME ZONE 'UTC'\)::date/i);
    assert.match(site4.sql, /auth_last_seen_at\s*=\s*CASE\s+WHEN\s+EXCLUDED\.rank_position IS NOT NULL THEN COALESCE\(EXCLUDED\.crawled_at,\s*NOW\(\)\)/i);
    assert.match(site4.sql, /guest_last_seen_at\s*=\s*CASE\s+WHEN\s+EXCLUDED\.guest_rank_position IS NOT NULL THEN COALESCE\(EXCLUDED\.crawled_at,\s*NOW\(\)\)/i);
  });

  it('keeps resolveGuestPinsFourTier pure (0 Tier-4 writes), keeps persistGuestSerpAndUnresolvedTx Day-1 prev_guest_rank_position NULL without #1 fabrication & emits displaced_unresolved_total', async () => {
    const t4Sql = createMockSql(() => []);
    const sigValid = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const sigNoRank = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
    const t4Res = await resolveGuestPinsFourTier([
      { rawPin: { id: 'e1_ok', image_signature: sigValid }, guest_rank_position: 9 },
      { rawPin: { id: 'e1_norank', image_signature: sigNoRank } }
    ], { sql: t4Sql, workspaceId: 2, keywordId: 11, persistTier4: true });
    assert.equal(t4Res.unresolvedPins.length, 2, 'Pure resolver must return all unresolved entries for transactional persistence');
    assert.equal(t4Sql.calls.some((c) => /INSERT INTO keyword_serp_(guest_unresolved|daily_history)/i.test(c.sql)), false, 'resolveGuestPinsFourTier must perform 0 un-transactional Tier-4 DB writes');

    const txSql = createMockSql(() => []);
    await persistGuestSerpAndUnresolvedTx(txSql, {
      workspaceId: 2,
      keywordId: 11,
      unresolvedGuestPins: t4Res.unresolvedPins.map((u) => ({ image_signature: u.imageSignature, guest_rank_position: u.guest_rank_position }))
    });
    const ksguIns = txSql.calls.find((c) => /INSERT INTO keyword_serp_guest_unresolved/i.test(c.sql));
    assert.ok(ksguIns, 'Tier-4 persistence must live solely in persistGuestSerpAndUnresolvedTx');
    const boundRows = JSON.parse(ksguIns.values[2]);
    assert.deepEqual(boundRows.map((r) => [r.image_signature, r.guest_rank_position]), [[sigValid, 9]], 'Unresolved item without positive guest_rank_position must NOT fabricate rank #1');
    assert.match(ksguIns.sql, /u\.image_signature,\s*u\.guest_rank_position,\s*NULL::int,\s*u\.guest_rank_position/i);

    const buildSerpSql = (activePin) => createMockSql((q) => {
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 11, keyword: 'minimalist lamp', last_crawled_at: activePin ? '2026-12-09T01:00:00.000Z' : null }];
      if (/FROM active_ksp ksp/i.test(q)) return activePin ? [activePin] : [];
      if (/FROM displaced_union/i.test(q)) return [{ total: activePin ? 4 : 0, resolved_total: 0, unresolved_total: activePin ? 4 : 0 }];
      return [];
    });
    const neverComp = await getKeywordSERPComparison(buildSerpSql(null), 11, null, { workspaceId: 2 });
    assert.equal(neverComp.status, 'never_crawled');
    assert.equal(neverComp.displaced_unresolved_total, 0);

    const activeSql = buildSerpSql({
      pin_id: '100000000001', keyword_id: 11, rank_position: 2, prev_rank_position: null,
      guest_rank_position: null, prev_guest_rank_position: null, is_displaced: false,
      title: 'Lamp', domain: 'example.com', save_count: 10, repin_count: 2,
      daily_save_velocity: 1, metadata: {}, crawled_at: '2026-12-09T01:00:00.000Z'
    });
    const activeComp = await getKeywordSERPComparison(activeSql, 11, null, { workspaceId: 2 });
    assert.equal(activeComp.status, 'active');
    assert.equal(activeComp.displaced_unresolved_total, 4);
    assert.equal(activeComp.stats.new_entries, 1, 'Day-1 NULL prev ranks must count as NEW entry');
    const popCall = activeSql.calls.find((c) => /FROM keyword_popular_pins_history/i.test(c.sql));
    assert.ok(popCall, 'getKeywordSERPComparison must query keyword_popular_pins_history');
    assert.ok(popCall.values.includes(2), 'getKeywordSERPComparison must forward workspaceId: wid into loadKeywordPopularPinsHistory');
  });
});

describe('44.2 Phase 3 Objective 3: Stale Newborn Run Reaper & Fleet/Stage-0 Wiring', () => {
  it('reapStaleNewbornRuns uses started_at only, reaps DB + in-memory state, and runs before createFleetBackedNewbornRun & Stage 0', async () => {
    clearNewbornInflightRunsForTest();
    try {
      assert.deepEqual(await reapStaleNewbornRuns(null), { reapedCount: 0, reapedIds: [] });

      setInMemoryRunProgress(701, { workspace_id: 2, status: 'running', progress_stage: 'running' });
      const ctrl = new AbortController();
      activeRunAbortControllers.set(701, ctrl);
      inflightNewbornRuns.set('disc|ws:2', { runId: 701 });

      const nowMs = Date.parse('2026-12-09T12:00:00.000Z');
      const reapSql = createMockSql((q) => (/UPDATE newborn_runs/i.test(q) ? [{ id: 701 }, { id: 702 }] : []));
      const res = await reapStaleNewbornRuns(reapSql, { maxQueuedMin: 30, maxRunningMin: 90, workspaceId: 2, nowMs });

      assert.deepEqual(res, { reapedCount: 2, reapedIds: [701, 702] });
      const q = reapSql.calls[0]?.sql || '';
      assert.match(q, /status\s*=\s*'failed'/i);
      assert.match(q, /started_at\s*<\s*\(/i);
      assert.equal(/\b(created_at|updated_at)\b/i.test(q), false, 'newborn_runs reaper must NEVER reference created_at or updated_at');
      assert.equal(ctrl.signal.aborted, true);
      assert.equal(inflightNewbornRuns.has('disc|ws:2'), false);
      assert.equal(getInMemoryRunProgress(701)?.status, 'failed');

      const fleetSql = createMockSql((sqlText) => {
        if (/FROM workspace_settings/i.test(sqlText)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
        if (/INSERT INTO newborn_runs/i.test(sqlText)) return [{ id: 888, workspace_id: 2, status: 'queued' }];
        return [];
      });
      await withMockedGlobalFetch(
        async () => new Response(null, { status: 204 }),
        async () => {
          const out = await createFleetBackedNewbornRun(fleetSql, {
            workspaceId: 2,
            seedQueries: ['minimalist decor'],
            env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' },
            nowMs
          });
          assert.equal(out.ok, true);
        }
      );
      const reapIdx = fleetSql.calls.findIndex((c) => /UPDATE newborn_runs/i.test(c.sql) && /status\s*=\s*'failed'/i.test(c.sql));
      const insertIdx = fleetSql.calls.findIndex((c) => /INSERT INTO newborn_runs/i.test(c.sql));
      assert.ok(reapIdx >= 0 && insertIdx > reapIdx);

      const stage0Sql = createMockSql((sqlText) => {
        if (/FROM newborn_runs/i.test(sqlText)) {
          return [{ id: 909, workspace_id: 2, folder_id: 44, run_type: 'discovery', status: 'queued', selected_keywords: ['boho'], config_snapshot: {}, shards_total: 1 }];
        }
        if (/FROM workspace_settings/i.test(sqlText)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
        if (/COUNT\(\*\)::int AS total/i.test(sqlText)) return [{ total: 0 }];
        return [];
      });
      const stage0Res = await runNewbornFleetDispatch({
        sql: stage0Sql,
        parsedArgs: { targetMode: 'db_run', runId: 909, force: true, workspaceId: 2 },
        env: {},
        nowMs
      });
      assert.equal(stage0Res.ok, true);
      assert.equal(stage0Res.folderId, 44, 'Stage 0 dispatch must emit folderId (folder_id output) for Stage 2 fan-out');
      const stage0Reap = stage0Sql.calls.find((c) => /UPDATE newborn_runs/i.test(c.sql) && /status\s*=\s*'failed'/i.test(c.sql));
      assert.ok(stage0Reap && stage0Reap.values.includes(909));
      const startResetSql = stage0Sql.calls.find((c) => /UPDATE newborn_runs[\s\S]*SET[\s\S]*status\s*=\s*'running'/i.test(c.sql));
      assert.match(startResetSql?.sql || '', /started_at\s*=\s*CASE WHEN status IN \('waiting_for_serp', 'queued'\) THEN NOW\(\)/i);

      // Track B: waiting_for_serp in ACTIVE_RUN_STATUSES, cancelNewbornRun, 210m/150m watchdog + fanout trigger on reaped waiting_for_serp
      assert.ok(ACTIVE_RUN_STATUSES.has('waiting_for_serp'));
      const cancelSql = createMockSql((sqlText) => {
        if (/SELECT id, workspace_id/i.test(sqlText)) return [{ id: 912, workspace_id: 2, status: 'waiting_for_serp', execution_mode: 'fleet' }];
        return [];
      });
      const cancelRes = await cancelNewbornRun(cancelSql, 912, { workspaceId: 2 });
      assert.deepEqual([cancelRes.ok, cancelRes.status], [true, 'cancelled']);
      assert.ok(cancelSql.calls.some((c) => /SET[\s\S]*status\s*=\s*'cancelled'[\s\S]*waiting_for_serp/i.test(c.sql)));

      const fanoutTasks = [];
      const chainReapSql = createMockSql((sqlText) => (/UPDATE newborn_runs/i.test(sqlText)
        ? [{ id: 915, prev_status: 'waiting_for_serp', workspace_id: 3, folder_id: 77 }]
        : []));
      const chainReapRes = await reapStaleNewbornRuns(chainReapSql, {
        nowMs,
        env: {},
        ctx: { waitUntil: (p) => { fanoutTasks.push(p); } }
      });
      await Promise.allSettled(fanoutTasks);
      assert.deepEqual(chainReapRes, { reapedCount: 1, reapedIds: [915] });
      assert.match(chainReapSql.calls[0].sql, /status\s*=\s*'waiting_for_serp'/i);
      assert.ok(chainReapSql.calls[0].values.includes(210), 'Default maxRunningMin must be 210');
      assert.ok(chainReapSql.calls[0].values.includes(150), 'Default maxChainedWaitMin must be 150');
      assert.equal(fanoutTasks.length, 1, 'Reaping timed-out waiting_for_serp run must trigger schedulePostCrawlFanout');

      // Uncapped > 20 due workspaces in newborn-fleet-dispatch (no .slice(0, 20) starvation)
      const twentyFiveWs = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
      const manyWsSql = createMockSql((sqlText) => (/SELECT id FROM workspaces/i.test(sqlText) ? twentyFiveWs : []));
      const manyWsRes = await runNewbornFleetDispatch({
        sql: manyWsSql,
        parsedArgs: { targetMode: 'discovery', force: true, workspaceId: null, shards: 4, seedQueries: ['lamp'], seedBoards: [], seedPinIds: [] },
        env: { WORKSPACE_ID: 'all' },
        nowMs
      });
      assert.equal(manyWsRes.matrixTasks.length, 25, 'All 25 active workspaces must receive a matrix task with zero 20-slice starvation');
    } finally {
      clearNewbornInflightRunsForTest();
    }
  });
});

describe('44.3 Phase 3 Objective 3: Bounded Lifecycle Handle & Bounded PG Pool', () => {
  it('runFleetLifecycle awaits optional injected lease.ready with bounded non-fatal timeout and defaults CLI PG pool max=2', async () => {
    const order = [];
    await runFleetLifecycle('order-check', async () => { order.push('task_start'); }, {
      requireDb: false,
      loadEnv: false,
      lease: {
        ready: new Promise((resolve) => setTimeout(() => { order.push('lease_ready'); resolve(true); }, 20)),
        stop: async () => { order.push('lease_stop'); }
      },
      registerSignalHandlers: false,
      leaseReadyTimeoutMs: 500
    });
    assert.deepEqual(order, ['lease_ready', 'task_start', 'lease_stop']);

    let ranAfterHang = false;
    await runFleetLifecycle('hang-check', async () => { ranAfterHang = true; }, {
      requireDb: false, loadEnv: false, lease: { ready: new Promise(() => {}), stop: async () => {} },
      registerSignalHandlers: false, leaseReadyTimeoutMs: 25
    });
    assert.equal(ranAfterHang, true);

    let ranAfterReject = false;
    await runFleetLifecycle('reject-check', async () => { ranAfterReject = true; }, {
      requireDb: false, loadEnv: false, lease: { ready: Promise.reject(new Error('network blip')), stop: async () => {} },
      registerSignalHandlers: false, leaseReadyTimeoutMs: 50
    });
    assert.equal(ranAfterReject, true);

    const prevPoolMax = process.env.PG_POOL_MAX;
    try {
      delete process.env.PG_POOL_MAX;
      let capturedDefault = null;
      await runFleetLifecycle('pool-default', async () => {}, {
        dbUrl: 'postgres://u:p@127.0.0.1:5432/db', loadEnv: false, lease: { stop: async () => {} },
        registerSignalHandlers: false, createSqlClientFn: (_url, opts) => { capturedDefault = opts; return { end: async () => {} }; }
      });
      assert.equal(capturedDefault?.max, 2);

      let capturedExplicit = null;
      await runFleetLifecycle('pool-explicit', async () => {}, {
        dbUrl: 'postgres://u:p@127.0.0.1:5432/db', sqlOptions: { max: 5 }, loadEnv: false, lease: { stop: async () => {} },
        registerSignalHandlers: false, createSqlClientFn: (_url, opts) => { capturedExplicit = opts; return { end: async () => {} }; }
      });
      assert.equal(capturedExplicit?.max, 5);

      process.env.PG_POOL_MAX = '4';
      let capturedEnvPassthrough = null;
      await runFleetLifecycle('pool-env', async () => {}, {
        dbUrl: 'postgres://u:p@127.0.0.1:5432/db', loadEnv: false, lease: { stop: async () => {} },
        registerSignalHandlers: false, createSqlClientFn: (_url, opts) => { capturedEnvPassthrough = opts; return { end: async () => {} }; }
      });
      assert.equal(capturedEnvPassthrough?.max, undefined);
    } finally {
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX;
      else process.env.PG_POOL_MAX = prevPoolMax;
    }
  });
});

describe('44.4 Phase 3 Objective 3: Watchlist/Related 0-Candidate Stamping, Dynamic Dedup Days, Rollback & Drain', () => {
  it('uses internalized 14d seed_dedup_days SQL in fetchDueWatchlistPinSeeds & fetchDueOwnedClusterSeeds and stamps clean 0-candidate completions only', async () => {
    const wlSql = createMockSql(() => []);
    await fetchDueWatchlistPinSeeds(wlSql, { workspaceId: 2, shardIdx: 0, shardTotal: 3 });
    const wlCall = wlSql.calls.find((c) => /FROM workspace_watchlist w/i.test(c.sql));
    const wlQuery = wlCall?.sql || '';
    assert.match(wlQuery, /MAKE_INTERVAL\(days\s*=>\s*\$\d+::int\)/i);
    assert.equal(wlCall?.values.includes(14), true);
    assert.equal(/INTERVAL\s+'14 DAYS'/i.test(wlQuery), false);

    const ownedSql = createMockSql(() => []);
    await fetchDueOwnedClusterSeeds(ownedSql, { shardIdx: 0, shardTotal: 3 });
    const ownedCall = ownedSql.calls.find((c) => /FROM cluster_seeds cs/i.test(c.sql));
    const ownedQuery = ownedCall?.sql || '';
    assert.match(ownedQuery, /LEFT JOIN workspace_settings ws/i);
    assert.match(ownedQuery, /MAKE_INTERVAL\(days\s*=>\s*\$\d+::int\)/i);
    assert.equal(ownedCall?.values[0], 14);
    assert.equal(/INTERVAL\s+'14 DAYS'/i.test(ownedQuery), false);

    const cleanSql = createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ workspace_id: 2, pin_graph_rules: { engine_mode: 'personalized' } }] : []));
    const cleanRes = await crawlSeed(cleanSql, { pin_id: '100000000011', workspace_id: 2, label: 'Empty Pin' }, {
      skipDelay: true,
      fetchImpl: async () => new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200 })
    });
    assert.deepEqual([cleanRes.totalCandidates, cleanRes.cleanCompletion, cleanRes.failed], [0, true, false]);
    assert.ok(cleanSql.calls.some((c) => /UPDATE cluster_seeds[\s\S]*last_crawled_at\s*=\s*NOW\(\)/i.test(c.sql)));

    const failSql = createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ workspace_id: 2, pin_graph_rules: { engine_mode: 'personalized' } }] : []));
    let failRes;
    try {
      failRes = await crawlSeed(failSql, { pin_id: '100000000012', workspace_id: 2, label: 'Err Pin' }, {
        skipDelay: true,
        fetchImpl: async () => new Response('Bad Request', { status: 400 })
      });
    } finally {
      globalPinterestCircuitBreaker.reset();
    }
    assert.deepEqual([failRes.totalCandidates, failRes.failed, failRes.cleanCompletion], [0, true, false]);
    assert.equal(failSql.calls.some((c) => /UPDATE cluster_seeds[\s\S]*last_crawled_at\s*=\s*NOW\(\)/i.test(c.sql)), false);

    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('shutdown'));
    const abortSql = createMockSql((q) => (/FROM workspace_settings/i.test(q) ? [{ workspace_id: 2, pin_graph_rules: { engine_mode: 'personalized' } }] : []));
    const abortRes = await crawlSeed(abortSql, { pin_id: '100000000013', workspace_id: 2, label: 'Aborted Pin' }, { signal: abortCtrl.signal, skipDelay: true });
    assert.equal(abortRes.aborted, true);
    assert.equal(abortSql.calls.some((c) => /UPDATE cluster_seeds/i.test(c.sql)), false);

    const cleanStageSql = createMockSql(() => []);
    await finalizeCrawledSeedStaging(cleanStageSql, {
      seed: { pin_id: '100000000011', workspace_id: 2 },
      crawlRes: { totalCandidates: 0, candidates: [], aborted: false, authFailed: false, rateLimited: false, failed: false },
      activeLinks: []
    });
    assert.ok(cleanStageSql.calls.some((c) => /UPDATE workspace_watchlist[\s\S]*last_swept_at\s*=\s*NOW\(\)/i.test(c.sql)));

    for (const badFlags of [{ aborted: true }, { authFailed: true }, { rateLimited: true }, { failed: true }]) {
      const skipSql = createMockSql(() => []);
      await finalizeCrawledSeedStaging(skipSql, {
        seed: { pin_id: '100000000011', workspace_id: 2 },
        crawlRes: { totalCandidates: 0, candidates: [], ...badFlags },
        activeLinks: []
      });
      assert.equal(skipSql.calls.some((c) => /UPDATE workspace_watchlist/i.test(c.sql)), false);
    }
  });

  it('stamps clean 0-candidate direct watchlist extraction, rolls back queued campaign seeds on !ghRes.ok, and drains stranded queued seeds', async () => {
    const directSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, execution_mode: 'direct', pin_graph_rules: { engine_mode: 'personalized' } }];
      if (/SELECT entity_key FROM workspace_watchlist/i.test(q)) return [{ entity_key: '100000000021' }];
      return [];
    });
    const app = await createPooledTestApp({ sql: directSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const res = await withMockedGlobalFetch(
        async () => new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200 }),
        () => app.inject({
          method: 'POST', url: '/api/watchlist/pins/extract-related',
          headers: WS_HEADERS(2), payload: JSON.stringify({ pin_id: '100000000021', execution_mode: 'direct' })
        })
      );
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().total_discovered, 0);
      assert.ok(directSql.calls.some((c) => /UPDATE workspace_watchlist SET last_swept_at = NOW\(\)/i.test(c.sql)));
      assert.ok(directSql.calls.some((c) => /INSERT INTO cluster_seeds[\s\S]*last_crawled_at/i.test(c.sql)));
    } finally {
      await app.close();
    }

    const rbSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 15, workspace_id: 2, name: 'Test', metadata: {} }];
      if (/FROM visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (/FROM universal_master_pins/i.test(q)) return [{ pin_id: '100000000031', title: 'Seed Pin' }];
      return [];
    });
    const rbRes = await withMockedGlobalFetch(
      async () => new Response('Bad Gateway', { status: 502 }),
      () => launchManualRelatedSeedDeep(rbSql, {
        workspaceId: 2, folderId: 15, pinIds: ['100000000031'],
        env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' }
      })
    );
    assert.equal(rbRes.ok, false);
    assert.ok(rbSql.calls.some(
      (c) => /UPDATE campaign_pin_graph_seeds/i.test(c.sql) && /SET status\s*=\s*'failed'/i.test(c.sql) && /status\s*=\s*'queued'/i.test(c.sql)
    ));

    const dispatchedBodies = [];
    const drainSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WORKSPACES;
      if (/FROM workspace_settings[\s\S]*watchlist_pins_auto_related_enabled/i.test(q)) return [];
      if (/INSERT INTO cluster_seeds/i.test(q)) return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      if (/FROM campaign_pin_graph_seeds cpgs/i.test(q)) {
        return [
          { workspace_id: 2, pin_id: '100000000041', workspace_pin_graph_rules: { max_pages: 12 } },
          { workspace_id: 2, pin_id: '100000000042', workspace_pin_graph_rules: { max_pages: 12 } }
        ];
      }
      return [];
    });
    const dryDrain = await drainStrandedCampaignGraphSeeds(drainSql, { workspaceId: 2, dryRun: true, staleMinutes: 15 });
    assert.equal(dryDrain.dispatched_count, 1);
    assert.deepEqual(dryDrain.dispatched[0].seed_pin_ids, ['100000000041', '100000000042']);

    const triggerApp = await createPooledTestApp({ sql: drainSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      const trigRes = await withMockedGlobalFetch(
        async (url, init) => {
          dispatchedBodies.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
          return new Response(null, { status: 204 });
        },
        () => triggerApp.inject({
          method: 'POST', url: '/api/watchlist/pins/scheduled-related/trigger',
          headers: WS_HEADERS(2), payload: JSON.stringify({ workspace_id: 2 })
        })
      );
      assert.equal(trigRes.statusCode, 200);
      assert.equal(trigRes.json().stranded_campaign_seeds?.dispatched_count, 1);
      assert.equal(dispatchedBodies.length, 1);
      assert.equal(dispatchedBodies[0].body.inputs.mode, 'seed_deep');
      assert.equal(dispatchedBodies[0].body.inputs.seed_pin_id, '100000000041,100000000042');
      assert.equal(dispatchedBodies[0].body.inputs.max_pages, '20');
    } finally {
      await triggerApp.close();
    }
  });
});
