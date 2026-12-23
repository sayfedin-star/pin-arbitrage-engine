/**
 * tests/helpers/t10-phase1b-and-phase2-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 5:
 * Phase 1B zero-cookie Watchlist Full Sweep eligibility & stamping.
 */

import assert from 'node:assert/strict';

import {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep,
  runPhase1BWatchlistFullSweep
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
