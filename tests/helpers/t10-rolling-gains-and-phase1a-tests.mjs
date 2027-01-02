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
import {
  normalizePinResourceDetails,
  upsertMasterCatalogNonDestructiveTx
} from '../../src/modules/pins/catalog-hydration.mjs';
import { extractIncomingMetricSignals } from '../../src/modules/pins/ingest-normalizer-fields.mjs';
import { executeUmpUpsertBatchSql } from '../../src/modules/pins/repository-upsert-sql.mjs';
import {
  buildVelocity3dPdmAggLateralSql,
  buildVelocity3dBaselineUnpackSql,
  buildWorkspacePin3dMetricsCteSql,
  buildWorkspace3dWindowSelectColsSql
} from '../../src/modules/workspaces/workspace-velocity-3d-sql.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runNewbornRollingGainsPropagationTests() {
  const newbornCreatedAt = '2026-11-12T00:00:00Z';

  // 1. refreshRollingWindowGainsBatch: 48h PDM-driven keyset + created_at_pinterest from UMP -> persists gains_7d === 35 (7d span), 5d span -> null, plus clearStaleGlobal decay sweep
  const fleetSql = createMockSql((q, vals) => {
    if (/WITH recent_pins AS/i.test(q)) {
      if (vals[1] === '') {
        return [
          {
            pin_id: '97000000000001',
            is_hydrated: true,
            created_at_pinterest: newbornCreatedAt,
            gains_7d: null,
            delta_repins_24h: null,
            daily_repin_velocity: 0
          },
          {
            pin_id: '97000000000003',
            is_hydrated: true,
            created_at_pinterest: newbornCreatedAt,
            gains_7d: 40,
            delta_repins_24h: null,
            daily_repin_velocity: null
          }
        ];
      }
      return [];
    }
    if (/WITH stale AS/i.test(q)) {
      return vals[0] === '' ? [{ pin_id: '97000000000099' }] : [];
    }
    if (/FROM pins_daily_metrics/i.test(q)) {
      return [
        { pin_id: '97000000000001', recorded_date: '2026-11-20', save_count: 35, repin_count: 8, daily_save_velocity: 0, is_hydrated: true },
        { pin_id: '97000000000001', recorded_date: '2026-11-16', save_count: 35, repin_count: 6, daily_save_velocity: 35, is_hydrated: true },
        { pin_id: '97000000000001', recorded_date: '2026-11-13', save_count: 0, repin_count: 0, daily_save_velocity: 0, is_hydrated: true },
        { pin_id: '97000000000003', recorded_date: '2026-11-20', save_count: 140, repin_count: 14, daily_save_velocity: 10, is_hydrated: true },
        { pin_id: '97000000000003', recorded_date: '2026-11-15', save_count: 100, repin_count: 10, daily_save_velocity: 5, is_hydrated: true }
      ];
    }
    return [];
  });

  const fleetUpdated = await refreshRollingWindowGainsBatch(fleetSql, { nowUtc: '2026-11-20T12:00:00Z', clearStaleGlobal: true });
  assert.equal(fleetUpdated, 3, 'must count 1 active 7d update + 1 5d-span null clear + 1 stale 15d decay clear');
  const recentDriverCall = fleetSql.calls.find((c) => /WITH recent_pins AS/i.test(c.sql));
  assert.ok(recentDriverCall && recentDriverCall.values[0] === 48, 'default recentHours must be 48h');
  assert.ok(fleetSql.calls.some((c) => /WITH stale AS[\s\S]*INTERVAL '15 days'/i.test(c.sql)), 'clearStaleGlobal must clear >15d stale gains');
  const fleetUpdateCall = fleetSql.calls.find((c) => /UPDATE universal_master_pins ump[\s\S]*jsonb_to_recordset/i.test(c.sql));
  assert.ok(fleetUpdateCall, 'refreshRollingWindowGainsBatch must persist updated rolling gains to universal_master_pins');
  for (const call of fleetSql.calls) {
    assert.doesNotMatch(call.sql, /\bgains_(?:5|10|15)d\b/i, 'refreshRollingWindowGainsBatch SQL must omit retired gains_5d/10d/15d');
  }
  const fleetChunk = JSON.parse(String(fleetUpdateCall.values[0]));
  assert.equal(fleetChunk[0]?.pin_id, '97000000000001');
  assert.equal(fleetChunk[0]?.gains_7d, 35, 'refreshRollingWindowGainsBatch must persist gains_7d === 35 for 7d newborn 0->35->35');
  assert.equal(fleetChunk[1]?.pin_id, '97000000000003');
  assert.equal(fleetChunk[1]?.gains_7d, null, 'refreshRollingWindowGainsBatch must clear/null gains_7d for 5-day span');
  assert.deepEqual(['gains_5d' in fleetChunk[0], 'gains_10d' in fleetChunk[0], 'gains_15d' in fleetChunk[0]], [false, false, false]);

  // 2. flushToUnifiedPostgres: delegates rolling gains strictly to Stage 2 refreshRollingWindowGainsBatch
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
  assert.equal(flushSql.calls.some((c) => /^\s*SELECT[\s\S]*FROM pins_daily_metrics/i.test(c.sql)), false, 'flushToUnifiedPostgres must execute 0 standalone 16d JS PDM SELECTs');
  const flushRows = JSON.parse(String(flushIngestCall.values[0]));
  assert.equal(flushRows[0]?.pin_id, '97000000000002');
  assert.equal(flushRows[0]?.gains_7d, null, 'flushToUnifiedPostgres delegates rolling gains strictly to Stage 2 refreshRollingWindowGainsBatch');
  assert.deepEqual(['gains_5d' in flushRows[0], 'gains_10d' in flushRows[0], 'gains_15d' in flushRows[0]], [false, false, false]);

  // 3. RFC-3 Hydration Invariants + L3 workspace-velocity-3d-sql SSOT contract checks
  const nullSavesDet = normalizePinResourceDetails({
    pin_id: '97000000000010', repins: 45, annotations: ['Pasta'], created_at_pinterest: newbornCreatedAt
  });
  assert.equal(nullSavesDet.is_hydrated, false, 'catalog-hydration: is_hydrated MUST be false when save_count is null');
  assert.equal(normalizePinResourceDetails({ pin_id: '97000000000011', saves: 0 }).is_hydrated, true);

  const catSql = createMockSql(() => [{ cnt: 1 }]);
  await upsertMasterCatalogNonDestructiveTx(catSql, [
    { pin_id: '97000000000010', is_hydrated: true, repins: 45, annotations: ['Pasta'], created_at_pinterest: newbornCreatedAt }
  ], { skipGuestPromotion: true });
  const catCall = catSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
  const catBound = JSON.parse(String(catCall.values[0]));
  assert.equal(catBound[0].is_hydrated, false, 'upsertMasterCatalogNonDestructiveTx must force is_hydrated=false when save_count is null');
  assert.match(catCall.sql, /COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\)\s+AND\s+universal_master_pins\.save_count\s+IS\s+NOT\s+NULL\)\s+OR\s+\(COALESCE\(EXCLUDED\.is_hydrated,\s*FALSE\)\s+AND\s+EXCLUDED\.save_count\s+IS\s+NOT\s+NULL\)/i);

  // ingest-normalizer-fields: suppress leaked repin_count > 0 on unhydrated sources or has_explicit_repins === false
  const gridLeak = extractIncomingMetricSignals({ _source: 'BaseSearchResource', save_count: 200, repin_count: 55 }, {});
  assert.deepEqual([gridLeak.repinCount, gridLeak.hasExplicitRepins], [null, false]);
  const explicitFalseLeak = extractIncomingMetricSignals({ save_count: 200, repin_count: 55, has_explicit_repins: false }, {});
  assert.deepEqual([explicitFalseLeak.repinCount, explicitFalseLeak.hasExplicitRepins], [null, false]);
  const pidgetsZero = extractIncomingMetricSignals({ _source: 'BaseSearchResource', _repin_source: 'pidgets', repin_count: 0 }, {});
  assert.deepEqual([pidgetsZero.repinCount, pidgetsZero.hasExplicitRepins], [0, true]);
  const pinResRepin = extractIncomingMetricSignals({ _source: 'PinResource', save_count: 200, repin_count: 42, has_explicit_repins: true }, {});
  assert.deepEqual([pinResRepin.repinCount, pinResRepin.hasExplicitRepins], [42, true]);
  const hydratedZero = extractIncomingMetricSignals({ is_hydrated: true, save_count: 0, repin_count: 0 }, {});
  assert.deepEqual([hydratedZero.saveCount, hydratedZero.repinCount, hydratedZero.hasExplicitRepins], [0, 0, true]);

  // repository-upsert-sql: strips hydration_attempted_utc when hydrating without detoasting already-hydrated no-op rows
  const upSql = createMockSql(() => []);
  await executeUmpUpsertBatchSql(upSql, [{ pin_id: '97000000000012', save_count: 100, is_hydrated: true, was_live_scraped: true, metadata: {} }], { isLiveSync: true });
  const upText = upSql.calls[0]?.sql || '';
  assert.match(upText, /EXCLUDED\.is_hydrated\s*=\s*TRUE\s+AND\s+EXCLUDED\.save_count\s+IS\s+NOT\s+NULL\s+THEN\s+'hydration_attempted_utc'/i);
  assert.match(upText, /EXCLUDED\.is_hydrated\s*=\s*TRUE\s+AND\s+EXCLUDED\.save_count\s+IS\s+NOT\s+NULL\s+AND\s+COALESCE\(universal_master_pins\.is_hydrated,\s*FALSE\)\s*=\s*FALSE\s+AND\s+\(universal_master_pins\.metadata\s*\?\s*'hydration_attempted_utc'\s+OR\s+universal_master_pins\.metadata\s*\?\s*'hydration_attempted_at'\)/i);

  // L3 workspace-velocity-3d-sql composable builders
  const cteFrag = buildWorkspacePin3dMetricsCteSql(upSql).text;
  assert.match(cteFrag, /COALESCE\(p3\.save_span_days,\s*0\)\s*<\s*3/i);
  assert.match(cteFrag, /COALESCE\(p3\.repin_span_days,\s*0\)\s*<\s*3/i);
  assert.match(cteFrag, /mid_save_hyd[\s\S]*mid_repin_hyd/i);
  const aggSql = buildVelocity3dPdmAggLateralSql({ includeDayCounts: true });
  assert.match(aggSql, /AS\s+save_span_days[\s\S]*AS\s+repin_span_days/i);
  const { idxLateralSql, unpackColsSql } = buildVelocity3dBaselineUnpackSql({ useMakeInterval: true });
  assert.match(idxLateralSql, /make_interval\(days\s*=>\s*3\)/i);
  assert.match(unpackColsSql, /mid_save_ceiling_3d[\s\S]*mid_save_hyd_3d[\s\S]*mid_repin_ceiling_3d[\s\S]*mid_repin_hyd_3d/i);
  const winCols = buildWorkspace3dWindowSelectColsSql();
  assert.match(winCols, /COALESCE\(pb\.save_span_days,\s*0\)\s*<\s*3[\s\S]*AS\s+ws_gains_3d/i);
  assert.match(winCols, /COALESCE\(pb\.repin_span_days,\s*0\)\s*<\s*3[\s\S]*AS\s+repins_3d/i);
}

export async function runCreatorFleetAndPhase1APurgeTests() {
  // 1. creator-fleet dispatch & consolidate invoke 3-strike unscoped pruneDeadZeroOneCreators and count workspace_creator_tracked_pins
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
  assert.equal(dispatchRes.taskCount, 1);
  const schedRes = await runCreatorFleetDispatch({
    sql: fleetSql,
    env: { WORKSPACE_ID: 'all', TARGET_ACCOUNT: 'all', GITHUB_EVENT_NAME: 'schedule' },
    pruneDeadZeroOneCreatorsFn: mockPruneFn
  });
  assert.equal(schedRes.taskCount, 1);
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

  // 2. Phase 1A 3-strike dead-shell routing in same pass (even if DB previously held non-zero reach or non-zero pin counts), preserving asymmetric (1, 424208) and healthy creators
  const flushedChunks = [];
  const phase1aSql = createMockSql((q) => {
    if (q.includes('SELECT id, username') && q.includes('FROM public.competitor_profiles')) {
      return [{ id: 202, username: 'decayed_one_one' }];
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
        if (username === 'dead_zero_zero') return { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 120, total_boards: 6, follower_count: 500 };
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
  assert.equal(phase1aRes.personalIds.size, 0, 'Existing business profile returning (0,0) without account_type=personal must route to 3-strike dead_shell, never 1-strike personal churn');
  assert.equal(phase1aRes.prunedCount, 1, '3-strike gate must delete eligible Strike-3 dead creators while protecting explicit watchlisted ones');
  assert.equal(
    phase1aSql.calls.some((c) => c.sql.includes('DELETE FROM public.competitor_profiles')),
    false,
    'W1 gate must never bypass pruneDeadZeroOneCreators with a raw unconditional competitor_profiles delete'
  );

  // Direct purgeDeadCreatorsImmediate check with empty input
  const emptyPurge = await purgeDeadCreatorsImmediate(phase1aSql, []);
  assert.equal(emptyPurge.deleted_count, 0);
}
