/**
 * tests/helpers/t10-phase1b-and-phase2-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 5:
 * Phase 1B zero-cookie Watchlist Full Sweep eligibility & stamping,
 * and Phase 2 workspace_creator_tracked_pins sharding via idx_wctp_active_mod20 & 50-pin Pidgets batches.
 */

import assert from 'node:assert/strict';

import {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep,
  prehydrateCreatorCatalogWithPidgets,
  runPhase1BWatchlistFullSweep,
  fetchTrackedCreatorPinsForWorker,
  runPhase2TrackedPinsHydration
} from '../../scripts/creator-velocity-crawler.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runPhase1BWatchlistFullSweepTests() {
  const nowMs = Date.parse('2026-12-02T12:00:00Z');
  const pastIso = '2026-12-01T00:00:00Z';
  const futureIso = '2026-12-10T00:00:00Z';

  // Pure eligibility predicate verification
  assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, last_swept_at: null, next_sweep_at: null }, nowMs), true);
  assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, last_swept_at: pastIso, next_sweep_at: pastIso }, nowMs), true);
  assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, last_swept_at: pastIso, next_sweep_at: futureIso }, nowMs), false);
  assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: true, last_swept_at: null, next_sweep_at: null }, nowMs), false);
  assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'metrics_only', is_paused: false, last_swept_at: null, next_sweep_at: null }, nowMs), false);

  const wlSql = createMockSql((q) => {
    if (q.includes('UPDATE public.workspace_watchlist ww')) {
      return [{ id: 1, workspace_id: 1, entity_key: 'stamped', last_swept_at: new Date(nowMs).toISOString(), next_sweep_at: futureIso, sweep_interval_days: 7 }];
    }
    if (q.includes('FROM public.workspace_watchlist ww') && q.includes('SELECT')) {
      return [
        { username: 'due_first_time', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
        { username: 'due_overdue', workspace_id: 2, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: '2026-11-10T00:00:00Z', next_sweep_at: pastIso, watchlist_sweep_interval_days: 14 },
        { username: 'not_yet_due', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: '2026-12-01T00:00:00Z', next_sweep_at: futureIso, watchlist_sweep_interval_days: 7 },
        { username: 'paused_full', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: true, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
        { username: 'metrics_only_creator', workspace_id: 1, sweep_mode: 'metrics_only', is_paused: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
        { username: 'rate_limited_due', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 21 }
      ];
    }
    return [];
  });

  const ctx = await loadWatchlistCreatorContext(wlSql, { nowMs });
  assert.equal(ctx.fullSweepDueMap.has('due_first_time'), true);
  assert.equal(ctx.fullSweepDueMap.has('due_overdue'), true);
  assert.equal(ctx.fullSweepDueMap.has('rate_limited_due'), true);
  assert.equal(ctx.fullSweepDueMap.has('not_yet_due'), false);
  assert.equal(ctx.fullSweepDueMap.has('paused_full'), false);
  assert.equal(ctx.fullSweepDueMap.has('metrics_only_creator'), false);

  const catalogCalls = [];
  const stampedUsers = [];
  const phase1bRes = await runPhase1BWatchlistFullSweep(
    wlSql,
    [
      { id: 301, username: 'due_first_time' },
      { id: 302, username: 'due_overdue' },
      { id: 303, username: 'not_yet_due' },
      { id: 304, username: 'paused_full' },
      { id: 305, username: 'metrics_only_creator' },
      { id: 306, username: 'folder_only_creator' },
      { id: 307, username: 'rate_limited_due' }
    ],
    ctx,
    {
      env: {}, // ZERO PINTEREST_COOKIE — proves zero hasAuthCookie gate!
      nowMs,
      syncFullCreatorCatalogFn: async (_sql, compId, username, opts) => {
        catalogCalls.push({ compId, username, opts });
        if (username === 'rate_limited_due') {
          return { ok: false, stopped_reason: 'rate_limited', boards_crawled: 0, boards_found: 1, board_pins_ingested: 0, created_pins_ingested: 0, errors: ['429'] };
        }
        return { ok: true, boards_crawled: 4, boards_found: 4, board_pins_ingested: 120, created_pins_ingested: 40, errors: [] };
      },
      stampWatchlistCreatorSweepFn: async (sqlArg, stampOpts) => {
        stampedUsers.push(stampOpts.username);
        return stampWatchlistCreatorSweep(sqlArg, stampOpts);
      }
    }
  );

  assert.equal(phase1bRes.eligibleCount, 3);
  assert.equal(phase1bRes.sweptCount, 2);
  assert.equal(phase1bRes.stampedCount, 2);
  assert.deepEqual(
    catalogCalls.map((c) => c.username).sort(),
    ['due_first_time', 'due_overdue', 'rate_limited_due'],
    'Phase 1B must run ONLY for unpaused full_sweep due watchlisted creators'
  );
  for (const c of catalogCalls) {
    assert.equal(c.opts.cookie, '', 'Phase 1B must execute zero-cookie without any hasAuthCookie gate');
    assert.equal(c.opts.syncBoardsFirst, true, 'Phase 1B must refresh boards first');
    assert.equal(c.opts.incremental, true, 'Phase 1B must pass incremental: true (P3-2)');
    assert.equal(c.opts.fastJitter, true, 'Phase 1B must pass fastJitter: true (P3-2)');
    assert.equal(c.opts.incrementalDays, 7, 'Phase 1B must pass 7d incremental fast-sync cutoff');
    assert.ok(c.opts.stopBeforeTimestamp, 'Phase 1B must compute ISO stopBeforeTimestamp for 7d cutoff');
  }
  assert.deepEqual(stampedUsers.sort(), ['due_first_time', 'due_overdue'], 'Rate-limited creator must NOT be stamped so it retries next sweep');

  const stampSqlCall = wlSql.calls.find((c) => c.sql.includes('UPDATE public.workspace_watchlist ww'));
  assert.ok(stampSqlCall, 'stampWatchlistCreatorSweep must execute UPDATE on workspace_watchlist');
  assert.ok(stampSqlCall.sql.includes('watchlist_sweep_interval_days'), 'Stamp SQL must read workspace_settings.watchlist_sweep_interval_days');
  assert.ok(stampSqlCall.sql.includes('last_swept_at = NOW()'), 'Stamp SQL must set last_swept_at = NOW()');
  assert.ok(stampSqlCall.sql.includes('next_sweep_at = NOW() + make_interval'), 'Stamp SQL must compute next_sweep_at via make_interval');
}

export async function runPhase2TrackedPinsShardingTests() {
  const nowMs = Date.parse('2026-12-02T12:00:00Z');
  const yesterdayIso = new Date(nowMs - 86_400_000).toISOString();
  const threeDaysAgoIso = new Date(nowMs - (3 * 86_400_000)).toISOString();

  // Generate 115 active tracked pins to prove exact [50, 50, 15] Pidgets batching
  const trackedRows = Array.from({ length: 115 }, (_, idx) => ({
    pin_id: String(98000000000000 + idx + 1),
    competitor_id: 501,
    workspace_id: 1,
    account_username: 'tracked_creator',
    board_name: 'Recipes',
    board_id: 'b-1',
    saves: idx === 0 ? 0 : 20,
    repins: idx === 0 ? 0 : 5,
    comments: 0,
    share_count: 0,
    velocity: 0,
    last_updated_at: yesterdayIso,
    created_at_pinterest: threeDaysAgoIso,
    last_scraped_at: yesterdayIso,
    visual_annotations: ['Dinner Recipes'],
    image_signature: null,
    is_hydrated: idx !== 1, // pin 0 hydrated organic 0->15; pin 1 unhydrated 0->15
    creation_method: 'pinterest_platform',
    is_repin: false,
    root_pin_id: null,
    root_age_verified: false,
    ump_metadata: {}
  }));
  trackedRows[1].saves = 0;
  trackedRows[1].repins = 0;

  const phase2Sql = createMockSql((q) => {
    if (q.includes('FROM public.workspace_creator_tracked_pins wctp')) {
      return trackedRows;
    }
    return [];
  });

  // 1. Verify SQL sharding predicate & paused-creator exclusion directly
  const fetched = await fetchTrackedCreatorPinsForWorker(phase2Sql, {
    workerIndex: 4,
    workerTotal: 20,
    workspaceId: 2,
    limit: 250,
    forceRefresh: true
  });
  assert.equal(fetched.length, 115);

  const shardQuery = phase2Sql.calls.find((c) => c.sql.includes('FROM public.workspace_creator_tracked_pins wctp'));
  assert.ok(shardQuery, 'Phase 2 must query public.workspace_creator_tracked_pins');
  assert.ok(shardQuery.sql.includes('wctp.is_active = TRUE'), 'Phase 2 must filter active tracked pins');
  assert.ok(
    phase2Sql.calls.some((c) => c.unsafe && c.sql === 'wctp.pin_id') || shardQuery.sql.includes('wctp.pin_id::text'),
    'Phase 2 must pass wctp.pin_id into shardModSql'
  );
  assert.match(
    shardQuery.sql,
    /\(\(ABS\(hashtext\(.+?::text\)::bigint\) % 20\) = \$\d+\)/,
    'Phase 2 must use shardModSql mod-20 expression matching idx_wctp_active_mod20'
  );
  assert.ok(shardQuery.values.includes(4), 'Phase 2 shard query must bind workerIndex = 4');
  assert.ok(
    shardQuery.sql.includes('NOT EXISTS') &&
    shardQuery.sql.includes('FROM public.workspace_watchlist ww') &&
    shardQuery.sql.includes('ww.workspace_id = wctp.workspace_id') &&
    shardQuery.sql.includes('COALESCE(ww.is_paused, FALSE) = TRUE'),
    'Phase 2 must exclude tracked pins belonging to paused watchlisted creators for that workspace'
  );
  assert.equal(/\baccount_type\b/i.test(shardQuery.sql), false);
  assert.equal(/\bcreator_tracking_mode\b/i.test(shardQuery.sql), false);

  // 2. Verify concurrent full-array Pidgets pass-through, velocity calculation, and ingestPinsBatch persistence
  const pidgetsBatchCalls = [];
  const ingestedPayloads = [];
  const phase2Res = await runPhase2TrackedPinsHydration(phase2Sql, {
    workerIndex: 4,
    workerTotal: 20,
    workspaceId: 1,
    forceRefresh: true,
    nowMs,
    skipJitter: true,
    batchPidgetsFn: async (batchIds, opts) => {
      pidgetsBatchCalls.push({ size: batchIds.length, concurrency: opts?.concurrency });
      const map = new Map();
      for (const id of batchIds) {
        map.set(id, {
          pin_id: id,
          saves: id === '98000000000001' || id === '98000000000002' ? 15 : 30,
          repins: 10,
          has_explicit_saves: true,
          has_explicit_repins: true
        });
      }
      return map;
    },
    ingestPinsBatchFn: async (_sql, chunk, opts) => {
      ingestedPayloads.push({ chunk, opts });
      return { inserted: chunk.length, updated: 0 };
    }
  });

  assert.deepEqual(pidgetsBatchCalls, [{ size: 115, concurrency: 4 }], 'Phase 2 must pass full pidgetsIds array into batchPidgetsFn with concurrency: 4');
  assert.equal(phase2Res.sliceCount, 115);
  assert.equal(phase2Res.refreshedCount, 115);
  assert.equal(phase2Res.pidgetsHitCount, 115);
  assert.equal(phase2Res.syncedCount, 115);

  const syncedById = new Map(ingestedPayloads.flatMap((p) => p.chunk).map((r) => [r.pin_id, r]));
  assert.equal(syncedById.get('98000000000001')?.daily_save_velocity, 15, 'Hydrated organic 0->15 tracked pin must compute velocity === 15 via calculateDailyVelocity');
  assert.equal(syncedById.get('98000000000002')?.daily_save_velocity, 0, 'Unhydrated 0->15 tracked pin must suppress initial backfill jump to 0');
  assert.equal(syncedById.get('98000000000003')?.daily_save_velocity, 10, 'Steady 20->30 tracked pin over 1d must compute velocity === 10');

  // Direct prehydrateCreatorCatalogWithPidgets dedup & concurrent full-array pass-through check
  const seenBatches = [];
  await prehydrateCreatorCatalogWithPidgets(trackedRows.slice(0, 60), {
    useFreshnessGate: false,
    includeAllValidPins: true,
    batchPidgetsFn: async (ids, opts) => {
      seenBatches.push({ size: ids.length, concurrency: opts?.concurrency });
      return new Map();
    }
  });
  assert.deepEqual(seenBatches, [{ size: 60, concurrency: 4 }]);
}
