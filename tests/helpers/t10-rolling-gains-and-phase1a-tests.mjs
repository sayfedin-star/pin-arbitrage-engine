/**
 * tests/helpers/t10-rolling-gains-and-phase1a-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 4:
 * Newborn 3-snapshot rolling gains propagation, runAccountRelatedCrawler workspace scoping,
 * and immediate 0/0 & 1/1 dead-account purge in creator-fleet & Phase 1A pulse.
 */

import assert from 'node:assert/strict';

import { refreshRollingWindowGainsBatch } from '../../scripts/keyword-fleet.mjs';
import {
  runCreatorFleetDispatch,
  runCreatorFleetConsolidate
} from '../../scripts/creator-fleet.mjs';
import { flushToUnifiedPostgres } from '../../scripts/keyword-velocity-crawler.mjs';
import {
  purgeDeadCreatorsImmediate,
  runPhase1ABatchPulse
} from '../../scripts/creator-velocity-crawler.mjs';
import { reconcilePinMetricsAfterSnapshotDelete } from '../../src/modules/pins/snapshot-service.mjs';
import { runAccountRelatedCrawler } from '../../scripts/account-related-crawler.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runNewbornRollingGainsPropagationTests() {
  const newbornCreatedAt = '2026-11-14T00:00:00Z';

  // 1. refreshRollingWindowGainsBatch: created_at_pinterest from UMP attached only to snaps[0] -> persists gains_5d === 35
  const fleetSql = createMockSql((q, vals) => {
    if (/SELECT pin_id, created_at_pinterest[\s\S]*FROM universal_master_pins/i.test(q)) {
      if (vals[0] === '') {
        return [{
          pin_id: '97000000000001',
          created_at_pinterest: newbornCreatedAt,
          gains_5d: null,
          gains_7d: null,
          gains_10d: null,
          gains_15d: null,
          delta_repins_24h: null,
          daily_repin_velocity: 0
        }];
      }
      return [];
    }
    if (/FROM pins_daily_metrics/i.test(q)) {
      return [
        { pin_id: '97000000000001', recorded_date: '2026-11-20', save_count: 35, repin_count: 8, daily_save_velocity: 0, is_hydrated: true },
        { pin_id: '97000000000001', recorded_date: '2026-11-16', save_count: 35, repin_count: 6, daily_save_velocity: 35, is_hydrated: true },
        { pin_id: '97000000000001', recorded_date: '2026-11-15', save_count: 0, repin_count: 0, daily_save_velocity: 0, is_hydrated: true }
      ];
    }
    return [];
  });

  const fleetUpdated = await refreshRollingWindowGainsBatch(fleetSql, { nowUtc: '2026-11-20T12:00:00Z' });
  assert.equal(fleetUpdated, 1);
  const fleetUpdateCall = fleetSql.calls.find((c) => /UPDATE universal_master_pins ump/i.test(c.sql));
  assert.ok(fleetUpdateCall, 'refreshRollingWindowGainsBatch must persist updated rolling gains to universal_master_pins');
  const fleetChunk = JSON.parse(String(fleetUpdateCall.values[0]));
  assert.equal(fleetChunk[0]?.pin_id, '97000000000001');
  assert.equal(fleetChunk[0]?.gains_5d, 35, 'refreshRollingWindowGainsBatch must persist gains_5d === 35 for newborn 0->35->35');

  // 2. flushToUnifiedPostgres: passes gains_5d === 35 into ingestPinsBatch when created_at_pinterest is only on currentSnap
  const flushSql = createMockSql((q) => {
    if (/FROM pins_daily_metrics/i.test(q)) {
      return [
        { pin_id: '97000000000002', snapshot_date: '2026-11-16', save_count: 35, repin_count: 6, daily_save_velocity: 35, daily_repin_velocity: 6, is_hydrated: true },
        { pin_id: '97000000000002', snapshot_date: '2026-11-15', save_count: 0, repin_count: 0, daily_save_velocity: 0, daily_repin_velocity: 0, is_hydrated: true }
      ];
    }
    if (/INSERT INTO universal_master_pins/i.test(q)) {
      return [{ pin_id: '97000000000002', is_inserted: false }];
    }
    return [];
  });

  const enrichedPin = {
    pin_id: '97000000000002',
    keyword_id: 808,
    rank_position: 1,
    title: 'Newborn Garlic Pasta',
    save_count: 35,
    repin_count: 8,
    has_explicit_saves: true,
    has_explicit_repins: true,
    is_hydrated: true,
    was_live_scraped: true,
    created_at_pinterest: newbornCreatedAt,
    visual_annotations: ['Garlic Pasta'],
    metadata: {}
  };
  const kwRow = { id: 808, keyword: 'newborn garlic pasta' };
  await flushToUnifiedPostgres([enrichedPin], kwRow, null, {
    sql: flushSql,
    todayUtcIso: '2026-11-20'
  });
  const flushIngestCall = flushSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
  assert.ok(flushIngestCall, 'flushToUnifiedPostgres must delegate to ingestPinsBatch');
  const flushRows = JSON.parse(String(flushIngestCall.values[0]));
  assert.equal(flushRows[0]?.pin_id, '97000000000002');
  assert.equal(flushRows[0]?.gains_5d, 35, 'flushToUnifiedPostgres must pass gains_5d === 35 into ingestPinsBatch');

  // 3. reconcilePinMetricsAfterSnapshotDelete: computes daily_save_velocity === 35 on Day 1 and gains_5d === 35 on universal_master_pins
  const reconcileSql = createMockSql((q) => {
    if (/FROM pins_daily_metrics/i.test(q)) {
      return [
        {
          recorded_date: '2026-11-20',
          is_hydrated: true,
          save_count: 35,
          repin_count: 8,
          comment_count: 0,
          share_count: 0,
          daily_save_velocity: 0,
          daily_repin_velocity: 0,
          created_at_pinterest: newbornCreatedAt
        },
        {
          recorded_date: '2026-11-16',
          is_hydrated: true,
          save_count: 35,
          repin_count: 6,
          comment_count: 0,
          share_count: 0,
          daily_save_velocity: 0,
          daily_repin_velocity: 0,
          created_at_pinterest: null
        },
        {
          recorded_date: '2026-11-15',
          is_hydrated: true,
          save_count: 0,
          repin_count: 0,
          comment_count: 0,
          share_count: 0,
          daily_save_velocity: 0,
          daily_repin_velocity: 0,
          created_at_pinterest: null
        }
      ];
    }
    return [];
  });

  await reconcilePinMetricsAfterSnapshotDelete({ sql: reconcileSql, pinId: '97000000000003' });

  const pdmUpdateCall = reconcileSql.calls.find((c) => /UPDATE pins_daily_metrics pdm/i.test(c.sql));
  assert.ok(pdmUpdateCall, 'reconcilePinMetricsAfterSnapshotDelete must update bridged daily velocities');
  const pdmBatch = JSON.parse(String(pdmUpdateCall.values[0]));
  const day1Entry = pdmBatch.find((r) => r.recorded_date === '2026-11-16');
  assert.equal(day1Entry?.daily_save_velocity, 35, 'Day 1 (2026-11-16) recomputed daily_save_velocity must equal 35');

  const umpReconcileCall = reconcileSql.calls.find((c) => /UPDATE universal_master_pins/i.test(c.sql));
  assert.ok(umpReconcileCall, 'reconcilePinMetricsAfterSnapshotDelete must update universal_master_pins');
  const gains5dMatch = umpReconcileCall.sql.match(/gains_5d\s*=\s*\$(\d+)/i);
  assert.ok(gains5dMatch, 'UPDATE universal_master_pins must bind gains_5d');
  const reconciledGains5d = umpReconcileCall.values[Number(gains5dMatch[1]) - 1];
  assert.equal(reconciledGains5d, 35, 'reconcilePinMetricsAfterSnapshotDelete must persist gains_5d === 35 on universal_master_pins');
}

export async function runAccountRelatedCrawlerScopingTests() {
  const accSql = createMockSql((q) => {
    if (q.includes('INNER JOIN competitor_seed_pins csp') && q.includes('SELECT DISTINCT cp.username')) {
      return [{ username: 'ws2_seed_creator' }];
    }
    if (q.includes('SELECT id, username, display_name') && q.includes('FROM competitor_profiles')) {
      return [{ id: 44, username: 'ws2_seed_creator', display_name: 'WS2 Seed Creator' }];
    }
    if (q.includes('SELECT pin_id') && q.includes('FROM competitor_seed_pins')) {
      return [{ pin_id: '1098245059167667976' }];
    }
    if (q.includes('AS total_nodes')) {
      return [{ total_nodes: 2, unique_candidates: 2, self_nodes: 1, rival_nodes: 1 }];
    }
    if (q.includes('AS multi_hit_hubs')) {
      return [{ multi_hit_hubs: 1 }];
    }
    return [];
  });

  const mockRelatedFetch = async () => new Response(
    JSON.stringify({ resource_response: { status: 'success', data: [] } }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

  await runAccountRelatedCrawler(accSql, {
    env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '2', MAX_PAGES: '1' },
    argv: ['node', 'account-related-crawler.mjs'],
    fetchImpl: mockRelatedFetch,
    skipDelay: true
  });

  const discoveryCall = accSql.calls.find(
    (c) => c.sql.includes('INNER JOIN competitor_seed_pins csp') && c.sql.includes('SELECT DISTINCT cp.username')
  );
  assert.ok(
    discoveryCall && discoveryCall.sql.includes('csp.workspace_id =') && discoveryCall.values.includes(2),
    '@all discovery join must scope competitor_seed_pins by csp.workspace_id = 2'
  );

  const seedLookupCall = accSql.calls.find(
    (c) => c.sql.includes('SELECT pin_id') && c.sql.includes('FROM competitor_seed_pins')
  );
  assert.ok(
    seedLookupCall && seedLookupCall.sql.includes('workspace_id =') && seedLookupCall.values.includes(2),
    'seed lookup must scope competitor_seed_pins by workspace_id = 2'
  );

  const retentionCall = accSql.calls.find((c) => c.sql.includes('AS total_nodes'));
  assert.ok(
    retentionCall && retentionCall.sql.includes('csp.workspace_id =') && retentionCall.values.includes(2),
    'retention telemetry query must scope competitor_seed_pins by csp.workspace_id = 2'
  );

  const intersectionsCall = accSql.calls.find((c) => c.sql.includes('AS multi_hit_hubs'));
  assert.ok(
    intersectionsCall && intersectionsCall.sql.includes('csp.workspace_id =') && intersectionsCall.values.includes(2),
    'multi-seed intersections query must scope competitor_seed_pins by csp.workspace_id = 2'
  );

  // Auto-registration of a brand-new creator must NOT reference dropped account_type column
  const autoRegSql = createMockSql((q) => {
    if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 99, username: 'fresh_new_creator' }];
    return [];
  });
  await runAccountRelatedCrawler(autoRegSql, {
    env: { TARGET_ACCOUNT: 'fresh_new_creator', WORKSPACE_ID: '1', MAX_PAGES: '1' },
    argv: ['node', 'account-related-crawler.mjs'],
    fetchImpl: mockRelatedFetch,
    skipDelay: true
  });
  const insertCompCall = autoRegSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_profiles'));
  assert.ok(insertCompCall, 'auto-registration must insert into competitor_profiles');
  assert.equal(insertCompCall.sql.includes('account_type'), false, 'INSERT into competitor_profiles must omit dropped account_type column');
}

export async function runCreatorFleetAndPhase1APurgeTests() {
  // 1. creator-fleet dispatch & consolidate invoke pruneDeadZeroOneCreators with requireMultiStrike: false and count workspace_creator_tracked_pins
  const pruneInvocations = [];
  const mockPruneFn = async (_sql, opts) => {
    pruneInvocations.push(opts);
    return { deleted_count: 2, deleted_ids: [11, 12], deleted_usernames: ['deadzero', 'deadone'], deleted_watchlist_count: 1 };
  };

  const fleetSql = createMockSql((q) => {
    if (q.includes('FROM public.workspace_creator_tracked_pins')) {
      return [{ active_tracked_pins: 42 }];
    }
    if (q.includes('AS full_sweep_due_creators')) {
      return [{ active_watchlist_creators: 5, paused_watchlist_creators: 1, full_sweep_due_creators: 2 }];
    }
    if (q.includes('AS sweep_mode') && q.includes('FROM competitor_profiles cp')) {
      return [
        { id: 101, username: 'activechef', sweep_mode: 'full_sweep', last_synced_at: null }
      ];
    }
    if (q.includes('WITH winners_agg AS')) {
      return [{
        id: 101,
        username: 'activechef',
        display_name: 'Active Chef',
        tracking_mode: 'full',
        impressions: 250000,
        views_delta_7d: 12000,
        total_audience: 85000,
        reach_delta_7d: 5000,
        total_pins: 320,
        total_boards: 12,
        follower_count: 9100,
        last_synced_at: '2026-12-01T00:00:00Z',
        qualified_winners: 14,
        catalog_pins: 310
      }];
    }
    return [];
  });

  const dispatchRes = await runCreatorFleetDispatch({
    sql: fleetSql,
    env: { WORKSPACE_ID: 'all', TARGET_ACCOUNT: 'all' },
    pruneDeadZeroOneCreatorsFn: mockPruneFn
  });
  assert.equal(dispatchRes.mode, 'creator_sweep');
  assert.equal(dispatchRes.taskCount, 20);
  assert.equal(dispatchRes.activeTrackedPinsCount, 42);
  assert.equal(dispatchRes.fullSweepDueCreators, 2);
  assert.equal(dispatchRes.matrixTasks[0]?.tracked_pins_total, 42);
  assert.deepEqual(pruneInvocations[0], { requireMultiStrike: false });

  const consolidateRes = await runCreatorFleetConsolidate({
    sql: fleetSql,
    env: { WORKSPACE_ID: 'all', TARGET_ACCOUNT: 'all', MODE: 'creator_sweep' },
    pruneDeadZeroOneCreatorsFn: mockPruneFn
  });
  assert.equal(consolidateRes.prunedCount, 2);
  assert.equal(consolidateRes.activeTrackedPinsCount, 42);
  assert.deepEqual(pruneInvocations[1], { requireMultiStrike: false });

  // Verify ZERO references to dropped columns and P2-2 idx_ump_creator_clean alignment across fleet SQL queries
  for (const call of fleetSql.calls) {
    assert.equal(/\baccount_type\b/i.test(call.sql), false, `creator-fleet SQL must never reference dropped account_type: ${call.sql}`);
    assert.equal(/\bcreator_tracking_mode\b/i.test(call.sql), false, `creator-fleet SQL must never reference dropped creator_tracking_mode: ${call.sql}`);
    assert.equal(/LTRIM\(BTRIM\(creator_username\)/i.test(call.sql), false, 'creator-fleet SQL must use REPLACE(COALESCE(creator_username, ...)) matching idx_ump_creator_clean');
  }
  assert.ok(
    fleetSql.calls.some((c) => c.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')))")),
    'creator-fleet consolidate queries must align with idx_ump_creator_clean'
  );

  // 2. Phase 1A immediate 0/0 & 1/1 purge in same pass (even if DB previously held non-zero reach), preserving asymmetric (1, 424208) and healthy creators
  const flushedChunks = [];
  const phase1aSql = createMockSql((q) => {
    if (q.includes('SELECT id, username') && q.includes('FROM public.competitor_profiles')) {
      return [{ id: 202, username: 'decayed_one_one' }];
    }
    if (q.includes('DELETE FROM public.competitor_seed_pins')) {
      return [];
    }
    if (q.includes('DELETE FROM public.workspace_watchlist')) {
      return [{ id: 77 }];
    }
    if (q.includes('DELETE FROM public.competitor_profiles')) {
      return [{ id: 202, username: 'decayed_one_one' }];
    }
    return [];
  });

  const userFetchCalls = [];
  const phase1aRes = await runPhase1ABatchPulse(
    phase1aSql,
    [
      { id: 201, username: 'dead_zero_zero', monthly_reach: 0, profile_views: 0 },
      { id: 202, username: 'decayed_one_one', monthly_reach: 45000, profile_views: 90000 },
      { id: 203, username: 'asymmetric_real', monthly_reach: 1, profile_views: 424208 },
      { id: 204, username: 'healthy_creator', monthly_reach: 10000, profile_views: 25000 }
    ],
    {
      skipJitter: true,
      fetchUserResourceFn: async (username, passedCookie) => {
        userFetchCalls.push({ username, passedCookie });
        if (username === 'dead_zero_zero') return { ok: true, monthly_reach: 0, profile_views: 0 };
        if (username === 'decayed_one_one') return { ok: true, monthly_reach: 1, profile_views: 1 };
        if (username === 'asymmetric_real') return { ok: true, monthly_reach: 1, profile_views: 424208, total_pins: 80, total_boards: 4 };
        return { ok: true, monthly_reach: 12000, profile_views: 30000, total_pins: 120, total_boards: 8 };
      },
      flushProfilesFn: async (_sql, chunk) => {
        flushedChunks.push(chunk);
      },
      pruneDeadZeroOneCreatorsFn: async (_sql, opts) => {
        assert.equal(opts.requireMultiStrike, false);
        assert.deepEqual(opts.competitorIds, [201, 202]);
        return { deleted_count: 1, deleted_ids: [201], deleted_usernames: ['dead_zero_zero'], deleted_watchlist_count: 1 };
      }
    }
  );

  // Every UserResource call must be strictly zero-cookie
  assert.equal(userFetchCalls.every((c) => c.passedCookie === ''), true);
  // Dead 0/0 and 1/1 must NEVER be flushed to competitor_profiles / snapshots
  const flushedIds = flushedChunks.flat().map((r) => r.competitor_id).sort((a, b) => a - b);
  assert.deepEqual(flushedIds, [203, 204], 'Only asymmetric (1/424208) and healthy creators may be flushed; 0/0 and 1/1 must be excluded');
  assert.equal(phase1aRes.deadIds.has(201), true);
  assert.equal(phase1aRes.deadIds.has(202), true);
  assert.equal(phase1aRes.prunedCount, 2, 'Both 0/0 and live-decayed 1/1 creators must be deleted immediately in the same pass');
  assert.ok(
    phase1aSql.calls.some((c) => c.sql.includes('DELETE FROM public.workspace_watchlist') && c.values.some((v) => Array.isArray(v) && v.includes('decayed_one_one'))),
    'Immediate same-pass purge must cascade delete matching workspace_watchlist creator entry'
  );
  assert.ok(
    phase1aSql.calls.some((c) => c.sql.includes('DELETE FROM public.competitor_profiles')),
    'Immediate same-pass purge must delete decayed 1/1 profile directly from competitor_profiles without multi-strike or last_synced_at gates'
  );

  // Direct purgeDeadCreatorsImmediate check with empty input
  const emptyPurge = await purgeDeadCreatorsImmediate(phase1aSql, []);
  assert.equal(emptyPurge.deleted_count, 0);
}
