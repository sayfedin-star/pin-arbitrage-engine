/**
 * tests/261-pr14-l11-dead-creator-strikes.test.mjs
 *
 * Behavioral verification suite for PR-14 Pillar B (`L11`):
 *  1. Closing the 1-strike `'personal'` loophole for existing business profiles across
 *     `classifyFetchedCreatorProfile`, `trackCompetitor`, `syncCompetitorProfile`,
 *     `creator-profile-metrics`, and Phase 1A (`creator-velocity-phase1a`).
 *  2. Same-UTC-day strike deduplication (3 probes on Day 1 === Strike 1, 0 deletes, 0 `trends_cache`).
 *  3. Day 1 -> Day 2 -> Day 3 Strike-3 reap + 30d `dead_shell` `trends_cache` write + UMP preservation.
 *  4. Cross-workspace watchlist immunity on Strike 3+ (unfiltered by `workspace_id` / `is_paused`).
 *  5. Unscoped `creator-fleet` sweep reaps `dead_strike_count >= 3` only (never increments strikes).
 *  6. Positive-sync strike reset & intra-15m debounce unlock across all 4 profile writers.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CREATOR_NON_BUSINESS_CACHE_KIND,
  classifyFetchedCreatorProfile
} from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-seeds-repo.mjs';
import {
  trackCompetitor,
  syncCompetitorProfile
} from '../src/modules/creators/competitors-profile-sync.mjs';
import {
  upsertTrackedCompetitorProfileSql,
  upsertSyncedCompetitorProfileSql
} from '../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { upsertCreatorProfileMetricsBatch } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-profile-flush.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const unwrapJsonb = (v) => {
  if (v && typeof v === 'object' && typeof v.value === 'string') return JSON.parse(v.value);
  if (typeof v === 'string' && (v.trim().startsWith('{') || v.trim().startsWith('['))) return JSON.parse(v);
  return v;
};

function makeStatefulStrikeDb(initialProfiles = []) {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const state = {
    todayUtc,
    profiles: new Map(initialProfiles.map((p) => [Number(p.id), { ...p }])),
    deletedFciIds: [],
    deletedWctpIds: [],
    deletedProfileIds: [],
    trendsCacheWrites: []
  };

  const sql = createMockSql((q, vals) => {
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
      const isScoped = /cp\.id\s*=\s*ANY/i.test(q);
      const idFilter = isScoped && Array.isArray(vals[0]) ? new Set(vals[0].map(Number)) : null;
      const out = [];
      for (const p of state.profiles.values()) {
        if (idFilter && !idFilter.has(p.id)) continue;
        if (p.profile_status === 'removed_404') continue;
        if (!isScoped && Number(p.dead_strike_count || 0) < 3) continue;
        const prev = Number(p.dead_strike_count || 0);
        const isNewDay = p.dead_strike_last_date !== state.todayUtc;
        const eff = isScoped ? (isNewDay ? Math.min(3, prev + 1) : prev) : prev;
        out.push({
          id: p.id,
          username: p.username,
          dead_strike_count: prev,
          dead_strike_last_date: p.dead_strike_last_date ?? null,
          effective_strike_count: eff,
          is_watchlisted: Boolean(p.is_watchlisted)
        });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }

    if (/UPDATE competitor_profiles AS cp/i.test(q) && /dead_shell_reason/i.test(q)) {
      const reason = String(vals[0] || '');
      const ids = (Array.isArray(vals[1]) ? vals[1] : []).map(Number);
      const increments = /LEAST\(3,\s*COALESCE\(cp\.dead_strike_count,\s*0\)\s*\+\s*1\)/i.test(q);
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        if (increments && p.dead_strike_last_date !== state.todayUtc) {
          p.dead_strike_count = Math.min(3, Number(p.dead_strike_count || 0) + 1);
          p.dead_strike_last_date = state.todayUtc;
        }
        p.metadata = { ...(p.metadata || {}), dead_shell_reason: reason };
        p.last_synced_at = new Date().toISOString();
      }
      return [];
    }

    if (/UPDATE competitor_profiles AS cp/i.test(q) && /SET dead_strike_count\s*=/i.test(q)) {
      const ids = (Array.isArray(vals[0]) ? vals[0] : []).map(Number);
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        if (/dead_strike_count\s*=\s*3::smallint/i.test(q)) {
          p.dead_strike_count = 3;
        } else if (p.dead_strike_last_date !== state.todayUtc) {
          p.dead_strike_count = Math.min(3, Number(p.dead_strike_count || 0) + 1);
        }
        p.dead_strike_last_date = state.todayUtc;
        p.last_synced_at = new Date().toISOString();
      }
      return [];
    }

    if (/DELETE FROM workspace_creator_tracked_pins/i.test(q)) {
      const ids = vals.find((v) => Array.isArray(v)) || [];
      state.deletedWctpIds.push(...ids.map(Number));
      return [];
    }

    if (/DELETE FROM folder_competitor_items/i.test(q)) {
      const ids = vals.find((v) => Array.isArray(v)) || [];
      state.deletedFciIds.push(...ids.map(Number));
      return [];
    }

    if (/DELETE FROM competitor_profiles/i.test(q)) {
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      const removed = [];
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (p && !p.is_watchlisted && p.profile_status !== 'removed_404') {
          state.profiles.delete(id);
          state.deletedProfileIds.push(id);
          removed.push({ id: p.id, username: p.username });
        }
      }
      return removed;
    }

    if (/INSERT INTO trends_cache/i.test(q)) {
      const rows = unwrapJsonb(vals[2]);
      for (const r of (Array.isArray(rows) ? rows : [])) {
        state.trendsCacheWrites.push({
          cache_kind: vals[0],
          country: vals[1],
          filter_key: r.filter_key,
          payload: r.payload,
          sql: q
        });
      }
      return [];
    }

    return [];
  });

  return { sql, state };
}

describe('261.1 L11 Classification Gate — Closing the 1-Strike Personal Loophole', () => {
  it('routes existing business (0,0)/(1,1) to dead_shell (shouldCache30d=false) while keeping explicit personal & brand-new 422 intact', () => {
    const bizZeroWithPins = { ok: true, username: 'glitched_biz', monthly_reach: 0, profile_views: 0, total_pins: 240, total_boards: 12, follower_count: 4200 };
    const bizOneOne = { ok: true, username: 'glitched_11', monthly_reach: 1, profile_views: 1, total_pins: 180, total_boards: 8, follower_count: 900 };
    const explicitPersonal = { ok: true, username: 'switched_personal', account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 120, total_boards: 5, follower_count: 300 };
    const asymmetricBiz = { ok: true, username: 'asymmetric_biz', monthly_reach: 1, profile_views: 424208, total_pins: 80, total_boards: 4 };

    const cExistZero = classifyFetchedCreatorProfile(bizZeroWithPins, 'glitched_biz', { isExistingBusinessProfile: true });
    assert.deepEqual([cExistZero.classification, cExistZero.is_personal_account, cExistZero.eligible, cExistZero.shouldCache30d], ['dead_shell', false, false, false]);

    const cExistOneOne = classifyFetchedCreatorProfile(bizOneOne, 'glitched_11', { isExistingBusinessProfile: true });
    assert.deepEqual([cExistOneOne.classification, cExistOneOne.shouldCache30d], ['dead_shell', false]);

    const cExplicitPers = classifyFetchedCreatorProfile(explicitPersonal, 'switched_personal', { isExistingBusinessProfile: true });
    assert.deepEqual([cExplicitPers.classification, cExplicitPers.is_personal_account, cExplicitPers.shouldCache30d], ['personal', true, true]);

    const cBrandNewZero = classifyFetchedCreatorProfile(bizZeroWithPins, 'glitched_biz');
    assert.deepEqual([cBrandNewZero.classification, cBrandNewZero.is_personal_account, cBrandNewZero.shouldCache30d], ['personal', true, true]);

    const cAsym = classifyFetchedCreatorProfile(asymmetricBiz, 'asymmetric_biz', { isExistingBusinessProfile: true });
    assert.deepEqual([cAsym.classification, cAsym.eligible], ['business', true]);
  });

  it('wires isExistingBusinessProfile across trackCompetitor, syncCompetitorProfile, creator-profile-metrics & Phase 1A', async () => {
    const glitchPayload = { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 190, total_boards: 7, follower_count: 1500 };

    // 1. Brand-new handle in trackCompetitor -> still 422 PERSONAL_ACCOUNT_NOT_ELIGIBLE + 30d cache
    const newTrackSql = createMockSql(() => []);
    await assert.rejects(
      () => trackCompetitor(newTrackSql, { username: 'brand_new_00', fetchLive: true, fetchUserResource: async () => glitchPayload }),
      (e) => e.status === 422 && e.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
    );
    assert.ok(newTrackSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)));

    // 2. Existing active business handle in trackCompetitor -> Strike 1 (0 422, 0 demote, 0 deletes, 0 trends_cache)
    const existTrackSql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
        return [{ id: 41, username: 'glitched_biz', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      }
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 41, username: 'glitched_biz', profile_status: 'active', monthly_reach: 50000, profile_views: 110000, metadata: {} }];
      }
      return [];
    });
    const trackStrike1 = await trackCompetitor(existTrackSql, { username: 'glitched_biz', fetchLive: true, fetchUserResource: async () => glitchPayload });
    assert.deepEqual([trackStrike1.pruned, trackStrike1.deleted, trackStrike1.strike_recorded], [false, false, true]);
    assert.equal(existTrackSql.calls.some((c) => /profile_status = 'personal'|INSERT INTO trends_cache|DELETE FROM/i.test(c.sql)), false);

    // 3. Existing profile already marked 'personal' -> still 422 (profile_status !== 'personal' guard)
    const existPersSql = createMockSql((q) => (
      /FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)
        ? [{ id: 42, username: 'already_pers', profile_status: 'personal', monthly_reach: 0, profile_views: 0, metadata: {} }]
        : []
    ));
    await assert.rejects(
      () => trackCompetitor(existPersSql, { username: 'already_pers', fetchLive: true, fetchUserResource: async () => glitchPayload }),
      (e) => e.status === 422 && e.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
    );

    // 4. Existing active business in syncCompetitorProfile -> Strike 1 (not personal churn)
    const syncStrike1 = await syncCompetitorProfile(existTrackSql, 'glitched_biz', '', { fetchUserResource: async () => glitchPayload });
    assert.deepEqual([syncStrike1.pruned, syncStrike1.deleted, syncStrike1.strike_recorded], [false, false, true]);

    // 5. creator-profile-metrics runWorkerForTest: existing business (0,0) records Strike 1 (0 personal churn, 0 deletes, 0 trends_cache)
    const workerSql = createMockSql((q) => {
      if (/FROM valid_handles vh/i.test(q)) return [{ id: 55, username: 'worker_glitch', monthly_reach: 40000, profile_views: 80000, profile_status: 'active', metadata: {} }];
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
        return [{ id: 55, username: 'worker_glitch', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      }
      return [];
    });
    const workerRes = await runWorkerForTest(
      workerSql,
      { mode: 'due_only', workspaceId: 1, folderId: null, forceRefresh: false, workerIndex: 0, workerTotal: 1, concurrency: 2 },
      { skipJitter: true, fetchUserResourceFn: async () => glitchPayload }
    );
    assert.deepEqual([workerRes.personalChurned, workerRes.deadPruned, workerRes.strikeRecorded, workerRes.nonBizCached], [0, 0, 1, 0]);
    assert.equal(workerSql.calls.some((c) => /DELETE FROM|INSERT INTO trends_cache/i.test(c.sql)), false);

    // 6. Phase 1A pulse: existing business (0,0) with pins routes to deadIds (3-strike gate), never personalIds
    const p1aPrunedArgs = [];
    const p1aRes = await runPhase1ABatchPulse(
      createMockSql(() => []),
      [{ id: 66, username: 'p1a_glitch', monthly_reach: 30000, profile_views: 70000 }],
      {
        skipJitter: true,
        syncBoardsMetadata: false,
        fetchUserResourceFn: async () => glitchPayload,
        flushProfilesFn: async () => {},
        pruneDeadZeroOneCreatorsFn: async (_s, opts) => {
          p1aPrunedArgs.push(opts);
          return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], protected_ids: [], strike_recorded_ids: [66] };
        }
      }
    );
    assert.deepEqual([p1aRes.personalIds.size, p1aRes.deadIds.has(66), p1aPrunedArgs[0]?.competitorIds], [0, true, [66]]);
  });
});

describe('261.2 L11 3-Strike UTC-Day Progression, Same-Day Dedup, Watchlist Immunity & Unscoped Sweep', () => {
  it('dedups 3 same-UTC-day probes as Strike 1, advances Day 1 -> Day 2 -> Day 3 Strike-3 reap + 30d dead_shell cache + UMP preservation', async () => {
    const { sql, state } = makeStatefulStrikeDb([
      { id: 101, username: 'dead_biz_3d', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null, metadata: {} }
    ]);

    // Day 1: 3 probes on the same UTC day -> strictly Strike 1, 0 deletes, 0 trends_cache writes
    for (let probe = 1; probe <= 3; probe++) {
      const r = await pruneDeadZeroOneCreators(sql, { competitorIds: [101], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
      assert.deepEqual([r.deleted_count, r.strike_recorded_ids], [0, [101]], `Day 1 probe #${probe} must stay at Strike 1`);
      assert.equal(state.profiles.get(101)?.dead_strike_count, 1, `Day 1 probe #${probe} must dedup dead_strike_count to 1`);
      assert.equal(state.profiles.get(101)?.dead_strike_last_date, state.todayUtc);
      assert.equal(state.trendsCacheWrites.length, 0);
      assert.equal(state.deletedProfileIds.length, 0);
    }

    // Verify SQL hygiene on scoped SELECT & strike UPDATE
    const selectCall = sql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql) && /AS is_watchlisted/i.test(c.sql));
    assert.match(selectCall.sql, /\(NOW\(\)\s*AT\s*TIME\s*ZONE\s*'UTC'\)::date/i);
    assert.match(selectCall.sql, /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i);
    assert.equal(/dead_strike_dates|competitor_seed_pins|account_type|has_catalog_pins|has_catalog_boards/i.test(selectCall.sql), false);

    // Day 2: advance prior date to yesterday -> Strike 2, still 0 deletes & 0 trends_cache writes
    state.profiles.get(101).dead_strike_last_date = '2026-12-28';
    const day2 = await pruneDeadZeroOneCreators(sql, { competitorIds: [101], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([day2.deleted_count, day2.strike_recorded_ids, state.profiles.get(101)?.dead_strike_count], [0, [101], 2]);
    assert.equal(state.trendsCacheWrites.length, 0);

    // Day 3: advance prior date to yesterday -> Strike 3 atomic reap + 30d dead_shell cache + 100% UMP preservation
    state.profiles.get(101).dead_strike_last_date = '2026-12-28';
    const preDay3Calls = sql.calls.length;
    const day3 = await pruneDeadZeroOneCreators(sql, { competitorIds: [101], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([day3.deleted_count, day3.deleted_ids, day3.deleted_usernames, day3.strike_recorded_ids], [1, [101], ['dead_biz_3d'], []]);
    assert.deepEqual([state.deletedWctpIds, state.deletedFciIds, state.deletedProfileIds], [[101], [101], [101]]);
    assert.equal(sql.calls.some((c) => /DELETE FROM universal_master_pins/i.test(c.sql)), false, '100% of universal_master_pins must survive Strike-3 reap');
    assert.equal(state.trendsCacheWrites.length, 1);
    assert.deepEqual(
      [state.trendsCacheWrites[0].cache_kind, state.trendsCacheWrites[0].country, state.trendsCacheWrites[0].filter_key, state.trendsCacheWrites[0].payload.classification, state.trendsCacheWrites[0].payload.is_personal_account, state.trendsCacheWrites[0].payload.http_status],
      [CREATOR_NON_BUSINESS_CACHE_KIND, 'GL', 'dead_biz_3d', 'dead_shell', false, 200]
    );
    assert.match(state.trendsCacheWrites[0].sql, /INTERVAL '30 days'/i);
    assert.ok(sql.calls.slice(preDay3Calls).every((c) => c.inTx === true), 'Strike-3 deletes and 30d cache write must execute atomically in runInTx');
  });

  it('enforces cross-WS watchlist immunity on Strike 3+ and unscoped creator-fleet reap of >= 3 only without strike increments', async () => {
    const { sql, state } = makeStatefulStrikeDb([
      { id: 201, username: 'watched_across_ws', is_watchlisted: true, dead_strike_count: 2, dead_strike_last_date: '2026-12-27', metadata: {} },
      { id: 202, username: 'only_strike2', is_watchlisted: false, dead_strike_count: 2, dead_strike_last_date: '2026-12-28', metadata: {} },
      { id: 203, username: 'ready_strike3', is_watchlisted: false, dead_strike_count: 3, dead_strike_last_date: '2026-12-28', metadata: {} }
    ]);

    // Scoped Strike 3 on watchlisted creator: protected, capped at 3, stamped dead_shell_reason, 0 deletes, 0 cache writes
    const wlDay3 = await pruneDeadZeroOneCreators(sql, { competitorIds: [201], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive', workspaceId: 1 });
    assert.deepEqual([wlDay3.deleted_count, wlDay3.protected_ids, wlDay3.strike_recorded_ids], [0, [201], []]);
    assert.deepEqual([state.profiles.get(201)?.dead_strike_count, state.profiles.get(201)?.metadata?.dead_shell_reason], [3, 'inactive']);
    assert.equal(state.trendsCacheWrites.length, 0);

    // Day 4+ on already-3-strike watchlisted creator: still protected and capped at 3
    state.profiles.get(201).dead_strike_last_date = '2026-12-27';
    const wlDay4 = await pruneDeadZeroOneCreators(sql, { competitorIds: [201], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([wlDay4.deleted_count, wlDay4.protected_ids, state.profiles.get(201)?.dead_strike_count], [0, [201], 3]);

    // Verify watchlist predicate is unfiltered by workspace_id or is_paused
    const wlSelect = sql.calls[0].sql;
    const wlSub = wlSelect.slice(wlSelect.indexOf('FROM workspace_watchlist ww'), wlSelect.indexOf('AS is_watchlisted'));
    assert.equal(/workspace_id|is_paused/i.test(wlSub), false, 'Cross-WS watchlist immunity must NOT filter workspace_id or is_paused');

    // Unscoped creator-fleet sweep: reaps >= 3 non-watchlisted (#203), protects watchlisted (#201 without strike increment), ignores < 3 (#202)
    const beforeSweep = sql.calls.length;
    const sweepRes = await pruneDeadZeroOneCreators(sql, {});
    assert.deepEqual([sweepRes.deleted_count, sweepRes.deleted_ids, sweepRes.protected_ids, sweepRes.strike_recorded_ids], [1, [203], [201], []]);
    assert.equal(state.profiles.has(202), true, 'Unscoped sweep must NOT touch < 3 strike creators');
    assert.equal(state.profiles.get(202).dead_strike_count, 2, 'Unscoped sweep must NEVER increment strikes');
    assert.equal(state.profiles.has(201), true, 'Unscoped sweep must preserve watchlisted >= 3 strike creators');
    assert.deepEqual(state.trendsCacheWrites.map((w) => w.filter_key), ['ready_strike3']);
    const sweepCalls = sql.calls.slice(beforeSweep);
    assert.match(sweepCalls[0].sql, /cp\.last_synced_at IS NOT NULL[\s\S]*cp\.dead_strike_count\s*>=\s*3[\s\S]*ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i);
    assert.equal(sweepCalls.some((c) => /LEAST\(3,\s*COALESCE\(cp\.dead_strike_count/i.test(c.sql)), false, 'Unscoped sweep must emit 0 strike-increment SQL');
  });
});

describe('261.3 L11 Intra-15m Positive-Sync Strike Reset Across All 4 Profile Writers', () => {
  it('resets dead_strike_count = 0, dead_strike_last_date = NULL and bypasses 15m debounce across all 4 writers', async () => {
    // 1. upsertCreatorProfileMetricsBatch (Prong 1)
    const prong1Sql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 10, username: 'rec_p1', monthly_reach: 50000, profile_views: 100000, follower_count: 1000, total_pins: 50, total_boards: 4, profile_status: 'active' }] : []));
    await upsertCreatorProfileMetricsBatch(prong1Sql, [{
      username: 'rec_p1', display_name: 'Rec P1', monthly_reach: 50000, profile_views: 100000,
      delta_reach_24h: 0, reach_delta_7d: 0, delta_views_24h: 0, views_delta_7d: 0,
      total_pins: 50, delta_pins_24h: 0, pins_delta_7d: 0, total_boards: 4, delta_boards_24h: 0, boards_delta_7d: 0,
      follower_count: 1000, following_count: 10, profile_status: 'active', meta_update: {}
    }]);
    const p1Upsert = prong1Sql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assert.match(p1Upsert.sql, /dead_strike_count\s*=\s*0,\s*dead_strike_last_date\s*=\s*NULL/i);
    assert.match(p1Upsert.sql, /OR\s+competitor_profiles\.dead_strike_count\s*>\s*0[\s\S]*OR\s+competitor_profiles\.dead_strike_last_date\s+IS\s+NOT\s+NULL/i);

    // 2. flushCreatorProfilesChunk (Phase 1A)
    const flushSql = createMockSql(() => [{ id: 11 }]);
    await flushCreatorProfilesChunk(flushSql, [{
      competitor_id: 11, display_name: 'Rec P1A', monthly_reach: 50000, profile_views: 100000,
      delta_reach_24h: 0, reach_delta_7d: 0, delta_views_24h: 0, views_delta_7d: 0,
      total_pins: 50, delta_pins_24h: 0, pins_delta_7d: 0, total_boards: 4, delta_boards_24h: 0, boards_delta_7d: 0,
      follower_count: 1000, following_count: 10, profile_status: 'active', meta_update: {}
    }]);
    const flushCall = flushSql.calls.find((c) => /UPDATE competitor_profiles AS cp/i.test(c.sql));
    assert.match(flushCall.sql, /dead_strike_count\s*=\s*0,\s*dead_strike_last_date\s*=\s*NULL/i);
    assert.match(flushCall.sql, /OR\s+cp\.dead_strike_count\s*>\s*0\s+OR\s+cp\.dead_strike_last_date\s+IS\s+NOT\s+NULL/i);

    // 3. upsertSyncedCompetitorProfileSql (syncCompetitorProfile)
    const syncedSql = createMockSql(() => [{ id: 12, username: 'rec_sync', profile_status: 'active' }]);
    await upsertSyncedCompetitorProfileSql(syncedSql, {
      cleanUsername: 'rec_sync', displayName: 'Rec Sync', avatarUrl: null, decodedBio: null, decodedWebsite: null,
      monthlyReach: 50000, deltaReach24h: 0, reachDelta7d: 0, profileViews: 100000, deltaViews24h: 0, viewsDelta7d: 0,
      totalPins: 50, deltaPins24h: 0, pinsDelta7d: 0, totalBoards: 4, deltaBoards24h: 0, boardsDelta7d: 0,
      followers: 1000, following: 10, lastPinAt: null, metaUpdate: {}, forceRefresh: false
    });
    const syncedCall = syncedSql.calls[0].sql;
    assert.match(syncedCall, /dead_strike_count\s*=\s*0,\s*dead_strike_last_date\s*=\s*NULL/i);
    assert.match(syncedCall, /OR\s+competitor_profiles\.dead_strike_count\s*>\s*0[\s\S]*OR\s+competitor_profiles\.dead_strike_last_date\s+IS\s+NOT\s+NULL/i);
    const retCols = syncedCall.slice(syncedCall.indexOf('RETURNING') + 9, syncedCall.indexOf('SELECT * FROM upserted')).replace(/\)\s*$/, '').split(',').filter((s) => s.trim()).length;
    const unionCols = syncedCall.slice(syncedCall.indexOf('UNION ALL') + 9, syncedCall.indexOf('FROM competitor_profiles cp')).replace(/^\s*SELECT\s+/i, '').split(',').filter((s) => s.trim()).length;
    assert.equal(retCols, unionCols, 'RETURNING and UNION ALL SELECT column counts must remain identical');

    // 4. upsertTrackedCompetitorProfileSql (trackCompetitor): reset gated strictly on hasSyncedTelemetry
    const trackedSql = createMockSql(() => [{ id: 13, username: 'rec_track', profile_status: 'active' }]);
    await upsertTrackedCompetitorProfileSql(trackedSql, {
      cleanUsername: 'rec_track', insertDisplayName: 'Rec Track', explicitDisplayName: '',
      boundReach: 50000, boundViews: 100000, hasSyncedTelemetry: true,
      lastPinAt: null, insertMetaPayload: {}, metaPatch: {}, forceTrackRefresh: false
    });
    const trackedCall = trackedSql.calls[0].sql;
    assert.match(trackedCall, /dead_strike_count\s*=\s*CASE\s+WHEN\s+\$\d+\s+THEN\s+0\s+ELSE\s+competitor_profiles\.dead_strike_count\s+END/i);
    assert.match(trackedCall, /dead_strike_last_date\s*=\s*CASE\s+WHEN\s+\$\d+\s+THEN\s+NULL\s+ELSE\s+competitor_profiles\.dead_strike_last_date\s+END/i);
    assert.match(trackedCall, /OR\s+\(\$\d+\s*=\s*TRUE\s+AND\s+\(competitor_profiles\.dead_strike_count\s*>\s*0\s+OR\s+competitor_profiles\.dead_strike_last_date\s+IS\s+NOT\s+NULL\)\)/i);
  });
});
