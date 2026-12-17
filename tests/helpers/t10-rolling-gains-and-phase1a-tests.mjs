/**
 * tests/helpers/t10-rolling-gains-and-phase1a-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 4:
 * Newborn 3-snapshot rolling gains propagation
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

export async function runCreatorFleetAndPhase1APurgeTests() {
  // 1. creator-fleet dispatch & consolidate invoke single-strike pruneDeadZeroOneCreators (0 requireMultiStrike) and count workspace_creator_tracked_pins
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
  assert.deepEqual(pruneInvocations[0], {});

  const consolidateRes = await runCreatorFleetConsolidate({
    sql: fleetSql,
    env: { WORKSPACE_ID: 'all', TARGET_ACCOUNT: 'all', MODE: 'creator_sweep' },
    pruneDeadZeroOneCreatorsFn: mockPruneFn
  });
  assert.equal(consolidateRes.prunedCount, 2);
  assert.equal(consolidateRes.activeTrackedPinsCount, 42);
  assert.deepEqual(pruneInvocations[1], {});

  // Verify ZERO references to dropped columns and P2-2 idx_ump_creator_clean alignment across fleet SQL queries
  for (const call of fleetSql.calls) {
    assert.equal(/\baccount_type\b/i.test(call.sql), false, `creator-fleet SQL must never reference dropped account_type: ${call.sql}`);
    assert.equal(/\bcreator_tracking_mode\b/i.test(call.sql), false, `creator-fleet SQL must never reference dropped creator_tracking_mode: ${call.sql}`);
    assert.equal(/LTRIM\(BTRIM\(creator_username\)/i.test(call.sql), false, 'creator-fleet SQL must use REPLACE(COALESCE(creator_username, ...)) matching idx_ump_creator_clean');
  }
  assert.ok(
    fleetSql.calls.some((c) => /LOWER\(TRIM\(BOTH FROM REPLACE\(COALESCE\((?:ump\.)?creator_username, ''\), '@', ''\)\)\)/.test(c.sql)),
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
        assert.equal(opts.requireMultiStrike, undefined);
        assert.equal(opts.includeUnsynced, true);
        assert.equal(opts.confirmedDead, true);
        assert.equal(opts.deadReason, 'inactive');
        assert.deepEqual(opts.competitorIds, [201, 202]);
        return { deleted_count: 1, deleted_ids: [201], deleted_usernames: ['dead_zero_zero'], deleted_watchlist_count: 0, protected_ids: [202] };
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
  assert.equal(phase1aRes.prunedCount, 1, 'Single-strike gate must delete non-watchlisted dead creators while protecting explicit watchlisted ones');
  assert.equal(
    phase1aSql.calls.some((c) => c.sql.includes('DELETE FROM public.competitor_profiles')),
    false,
    'W1 gate must never bypass pruneDeadZeroOneCreators with a raw unconditional competitor_profiles delete'
  );

  // Direct purgeDeadCreatorsImmediate check with empty input
  const emptyPurge = await purgeDeadCreatorsImmediate(phase1aSql, []);
  assert.equal(emptyPurge.deleted_count, 0);
}
