/**
 * tests/269-pr15-phase1ab-strike-resilience.test.mjs
 *
 * RT-CLOSE-03 [P1] Phase 1A / 1B Strike Resilience & Post-Gate Exclusion Behavioral Suite
 * (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  - 269.1 `runCreatorVelocityWorker` treats non-destructive Phase 1A strikes (`404` Strike 1,
 *          `404` same-day dedup, `personal` Strike 1, `dead_shell` Strike 1 / watchlist-protected)
 *          as valid progress alongside HTTP 500 errors, while still failing closed on 100% transport failure.
 *  - 269.2 `runModeACreatorSweep` builds Phase 1B `excludeIds` strictly from post-gate destructive
 *          IDs (`personalChurnedIds`, `deadPurgedIds`, `tombstonedIds`), preserving Phase 1B Watchlist
 *          Full Sweeps for active `full_sweep` creators hitting transient `personal`, `dead_shell`,
 *          watchlist-protected `dead_shell`, or `404` Strikes 1-2, while excluding genuine Strike-3
 *          churned/purged/tombstoned creators (and preserving legacy mock fallback when fields are absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runCreatorVelocityWorker } from '../scripts/creator-velocity-crawler.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { runModeACreatorSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function makePhase1AStrikeDb(initialProfiles = [], { todayUtc = '2026-12-20' } = {}) {
  const profiles = new Map(initialProfiles.map((p) => [Number(p.id), {
    profile_status: 'active', deleted_at: null, dead_strike_count: 0, dead_strike_last_date: null,
    monthly_reach: 50000, profile_views: 120000, is_watchlisted: false, metadata: {}, ...p
  }]));

  return createMockSql((q, vals) => {
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_new_utc_day/i.test(q)) {
      const ids = new Set((vals.find((v) => Array.isArray(v)) || []).map(Number));
      const out = [];
      for (const p of profiles.values()) {
        if (!ids.has(p.id) || p.profile_status === 'personal') continue;
        const prev = Number(p.dead_strike_count || 0);
        const isNewDay = !p.dead_strike_last_date || p.dead_strike_last_date < todayUtc;
        const eff = isNewDay ? Math.min(3, prev + 1) : prev;
        out.push({
          id: p.id, username: p.username, profile_status: p.profile_status,
          dead_strike_count: prev, dead_strike_last_date: p.dead_strike_last_date,
          is_new_utc_day: isNewDay, effective_strike_count: eff
        });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      return ids.map((id) => ({ id, username: profiles.get(id)?.username || `u_${id}`, removed_at: '2026-12-20T00:00:00.000Z' }));
    }
    if (/WITH churned AS/i.test(q) && /SET profile_status = 'personal'/i.test(q)) {
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      return [{ churned_count: ids.length, churned_ids: ids, unlinked_count: ids.length, deactivated_pins_count: 0, paused_watchlist_count: 0 }];
    }
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
      const isNoKey = /FOR NO KEY UPDATE/i.test(q);
      const ids = new Set((vals.find((v) => Array.isArray(v)) || []).map(Number));
      const out = [];
      for (const p of profiles.values()) {
        if (!ids.has(p.id) || p.profile_status !== 'active') continue;
        const prev = Number(p.dead_strike_count || 0);
        const isNewDay = !p.dead_strike_last_date || p.dead_strike_last_date < todayUtc;
        const eff = isNewDay ? Math.min(3, prev + 1) : prev;
        if (isNoKey && !p.is_watchlisted && eff >= 3) continue;
        if (!isNoKey && (p.is_watchlisted || eff < 3)) continue;
        out.push({
          id: p.id, username: p.username, dead_strike_count: prev, dead_strike_last_date: p.dead_strike_last_date,
          effective_strike_count: eff, is_watchlisted: Boolean(p.is_watchlisted)
        });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }
    if (/DELETE FROM competitor_profiles/i.test(q)) {
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      return ids.filter((id) => profiles.has(id) && !profiles.get(id).is_watchlisted)
        .map((id) => ({ id, username: profiles.get(id).username }));
    }
    return [];
  });
}

describe('269.1 [RT-CLOSE-03] Phase 1A Non-Destructive Strikes Count as Valid Progress in runCreatorVelocityWorker', () => {
  const emptyP1b = { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, errors: [] };
  const workerEnv = { MODE: 'creator_sweep', ACCOUNT_IDS: '' };

  it('does NOT throw false 100%-failure on 1x 404 Strike 1 / 404 same-day-skip / personal Strike 1 / protected dead_shell + 1x HTTP 500, while still failing on 2x HTTP 500', async () => {
    // 1. Exact #38 repro: 1x 404 Strike 1 + 1x HTTP 500
    const s1Sql = makePhase1AStrikeDb([{ id: 10, username: 'strike1_404' }, { id: 11, username: 'err_500' }]);
    const s1P1a = await runPhase1ABatchPulse(
      s1Sql,
      [{ id: 10, username: 'strike1_404' }, { id: 11, username: 'err_500' }],
      {
        skipJitter: true, syncBoardsMetadata: false,
        fetchUserResourceFn: async (u) => (u === 'strike1_404' ? { ok: false, notFound: true, status: 404, httpStatus: 404 } : { ok: false, status: 500 })
      }
    );
    assert.deepEqual([s1P1a.httpErrorCount, s1P1a.tombstonedCount, s1P1a.tombstonedIds.size, s1P1a.strikeRecordedCount], [1, 0, 0, 1]);
    await assert.doesNotReject(() => runCreatorVelocityWorker({
      sql: createMockSql(() => []), env: workerEnv,
      runModeACreatorSweepFn: async () => ({ aborted: false, phase1aRes: s1P1a, phase1bRes: emptyP1b })
    }));

    // 2. 1x 404 same-day-skipped + 1x HTTP 500 -> strikeRecordedCount === 1 -> does NOT throw
    const dupSql = makePhase1AStrikeDb([
      { id: 12, username: 'dup_404', dead_strike_count: 1, dead_strike_last_date: '2026-12-20' },
      { id: 13, username: 'err_503' }
    ]);
    const dupP1a = await runPhase1ABatchPulse(
      dupSql,
      [{ id: 12, username: 'dup_404' }, { id: 13, username: 'err_503' }],
      {
        skipJitter: true, syncBoardsMetadata: false,
        fetchUserResourceFn: async (u) => (u === 'dup_404' ? { ok: false, notFound: true, status: 404, httpStatus: 404 } : { ok: false, status: 503 })
      }
    );
    assert.deepEqual([dupP1a.httpErrorCount, dupP1a.tombstonedCount, dupP1a.strikeRecordedCount], [1, 0, 1]);
    await assert.doesNotReject(() => runCreatorVelocityWorker({
      sql: createMockSql(() => []), env: workerEnv,
      runModeACreatorSweepFn: async () => ({ aborted: false, phase1aRes: dupP1a, phase1bRes: emptyP1b })
    }));

    // 3. 1x personal Strike 1 + 1x HTTP 502 -> personalChurnedIds empty, strikeRecordedCount === 1 -> does NOT throw
    const persSql = makePhase1AStrikeDb([{ id: 14, username: 'pers_s1' }, { id: 15, username: 'err_502' }]);
    const persP1a = await runPhase1ABatchPulse(
      persSql,
      [{ id: 14, username: 'pers_s1' }, { id: 15, username: 'err_502' }],
      {
        skipJitter: true, syncBoardsMetadata: false,
        fetchUserResourceFn: async (u) => (u === 'pers_s1' ? { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 50, total_boards: 3 } : { ok: false, status: 502 })
      }
    );
    assert.deepEqual([persP1a.personalChurnedCount, persP1a.personalChurnedIds.size, persP1a.strikeRecordedCount], [0, 0, 1]);
    await assert.doesNotReject(() => runCreatorVelocityWorker({
      sql: createMockSql(() => []), env: workerEnv,
      runModeACreatorSweepFn: async () => ({ aborted: false, phase1aRes: persP1a, phase1bRes: emptyP1b })
    }));

    // 4. 2x HTTP 500 (0 strikes, 0 progress) -> STILL fails closed!
    const allFailP1a = await runPhase1ABatchPulse(
      createMockSql(() => []),
      [{ id: 16, username: 'fail_a' }, { id: 17, username: 'fail_b' }],
      { skipJitter: true, syncBoardsMetadata: false, fetchUserResourceFn: async () => ({ ok: false, status: 500 }) }
    );
    assert.deepEqual([allFailP1a.httpErrorCount, allFailP1a.strikeRecordedCount], [2, 0]);
    await assert.rejects(
      () => runCreatorVelocityWorker({
        sql: createMockSql(() => []), env: workerEnv,
        runModeACreatorSweepFn: async () => ({ aborted: false, phase1aRes: allFailP1a, phase1bRes: emptyP1b })
      }),
      /Phase 1A failed 100% of creator pulses/i
    );
  });
});

describe('269.2 [RT-CLOSE-03] Phase 1B Post-Gate Exclusion Preserves Active Watchlist Full Sweeps on Strikes 1-2', () => {
  it('excludes ONLY post-gate personalChurnedIds, deadPurgedIds & tombstonedIds from Phase 1B (never Strike 1-2 or watchlist-protected creators)', async () => {
    const accounts = [
      { id: 20, username: 'wl_pers_s1', is_watchlisted: true },
      { id: 21, username: 'wl_dead_s1', is_watchlisted: false },
      { id: 22, username: 'wl_dead_prot', is_watchlisted: true, dead_strike_count: 2, dead_strike_last_date: '2026-12-19' },
      { id: 23, username: 'wl_404_s1', is_watchlisted: true },
      { id: 24, username: 'pers_s3_churned', dead_strike_count: 2, dead_strike_last_date: '2026-12-19' },
      { id: 25, username: 'dead_s3_purged', is_watchlisted: false, dead_strike_count: 2, dead_strike_last_date: '2026-12-19' },
      { id: 26, username: 'tomb_s3_404', dead_strike_count: 2, dead_strike_last_date: '2026-12-19' }
    ];
    const dbSql = makePhase1AStrikeDb(accounts);
    const sweptHandles = [];
    let receivedExcludeIds = [];

    const sweep = await runModeACreatorSweep(dbSql, accounts, { crawlMode: 'refresh', workspaceIdInput: 1 }, {
      loadWatchlistCreatorContextFn: async () => ({
        fullSweepDueMap: new Map(accounts.map((a) => [a.username, [{ workspace_id: 1 }]]))
      }),
      runPhase1ABatchPulseFn: (s, accs) => runPhase1ABatchPulse(s, accs, {
        skipJitter: true, syncBoardsMetadata: false, flushProfilesFn: async () => {},
        fetchUserResourceFn: async (u) => {
          if (u === 'wl_pers_s1' || u === 'pers_s3_churned') return { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 80, total_boards: 4 };
          if (u === 'wl_dead_s1' || u === 'wl_dead_prot' || u === 'dead_s3_purged') return { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 120, total_boards: 5 };
          return { ok: false, notFound: true, status: 404, httpStatus: 404 };
        }
      }),
      runPhase1BWatchlistFullSweepFn: async (_s, accs, _ctx, opts) => {
        receivedExcludeIds = [...opts.excludeIds].sort((a, b) => a - b);
        for (const a of accs) if (!opts.excludeIds.has(Number(a.id))) sweptHandles.push(a.username);
        return { eligibleCount: sweptHandles.length, attemptedCount: sweptHandles.length, sweptCount: sweptHandles.length, stampedCount: sweptHandles.length, errors: [] };
      }
    });

    assert.deepEqual([...sweep.phase1aRes.personalChurnedIds], [24]);
    assert.deepEqual([...sweep.phase1aRes.deadPurgedIds], [25]);
    assert.deepEqual([...sweep.phase1aRes.tombstonedIds], [26]);
    assert.equal(sweep.phase1aRes.strikeRecordedCount, 4, '4 non-destructive outcomes (pers S1, dead S1, dead protected, 404 S1) must be counted');
    assert.deepEqual(receivedExcludeIds, [24, 25, 26], 'Phase 1B must exclude strictly post-gate Strike-3 IDs');
    assert.deepEqual(sweptHandles.sort(), ['wl_404_s1', 'wl_dead_prot', 'wl_dead_s1', 'wl_pers_s1']);

    // Legacy mock compatibility: if a mock omits personalChurnedIds/deadPurgedIds, fallback to personalIds/deadIds still works
    let legacyExcluded = [];
    await runModeACreatorSweep(createMockSql(() => []), [{ id: 30, username: 'legacy_a' }, { id: 31, username: 'legacy_b' }], { crawlMode: 'refresh', workspaceIdInput: 1 }, {
      loadWatchlistCreatorContextFn: async () => ({ fullSweepDueMap: new Map() }),
      runPhase1ABatchPulseFn: async () => ({ deadIds: new Set([30]), tombstonedIds: new Set(), personalIds: new Set([31]) }),
      runPhase1BWatchlistFullSweepFn: async (_s, _a, _c, opts) => {
        legacyExcluded = [...opts.excludeIds].sort((a, b) => a - b);
        return { eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, errors: [] };
      }
    });
    assert.deepEqual(legacyExcluded, [30, 31]);
  });
});
