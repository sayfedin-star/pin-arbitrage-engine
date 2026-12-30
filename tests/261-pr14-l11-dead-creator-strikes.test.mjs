/**
 * tests/261-pr14-l11-dead-creator-strikes.test.mjs — PR-14 Pillar B (`L11`) 3-Strike Behavioral Suite:
 * 1) Existing business vs personal classification; 2) UTC-day dedup & Day 1->2->3 disjoint lock phases
 * (`FOR NO KEY UPDATE` vs `ORDER BY cp.username ASC FOR UPDATE` + `40P01` retry); 3) Cross-WS watchlist
 * immunity & unscoped sweep; 4) Guarded positive-sync strike reset & Mode B/C (multi-worker barrier)/1B.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CREATOR_NON_BUSINESS_CACHE_KIND, buildCreatorProfileDueWhereSql, classifyFetchedCreatorProfile, isExistingBusinessProfileRow } from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { isDeadZeroOrOneCreator } from '../src/domain/normalizers.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { trackCompetitor, syncCompetitorProfile } from '../src/modules/creators/competitors-profile-sync.mjs';
import { upsertTrackedCompetitorProfileSql, upsertSyncedCompetitorProfileSql } from '../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { buildCreatorProfileMetricRecord } from '../src/modules/creators/creator-profile-metric-builder.mjs';
import { upsertCreatorProfileMetricsBatch } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { runPhase1BWatchlistFullSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { runSingleAccountSwarm } from '../scripts/lib/creator-velocity-swarm.mjs';
import { resolveAssignedAccountIds, runMultiAccountBatchWorker } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-profile-flush.mjs';
import { runInlineZeroCookieMetricsSync } from '../src/routes/watchlist-helpers.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const unwrapJsonb = (v) => {
  if (v && typeof v === 'object' && typeof v.value === 'string') return JSON.parse(v.value);
  if (typeof v === 'string' && (v.trim().startsWith('{') || v.trim().startsWith('['))) return JSON.parse(v);
  return v;
};

function makeStatefulStrikeDb(initialProfiles = []) {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const state = {
    todayUtc, profiles: new Map(initialProfiles.map((p) => [Number(p.id), { ...p }])),
    deletedFciIds: [], deletedWctpIds: [], deletedProfileIds: [], trendsCacheWrites: []
  };
  const sql = createMockSql((q, vals) => {
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
      const isScoped = /cp\.id\s*=\s*ANY/i.test(q);
      const isNoKeyPhase = /FOR NO KEY UPDATE/i.test(q);
      const idFilter = isScoped && Array.isArray(vals[0]) ? new Set(vals[0].map(Number)) : null;
      const out = [];
      for (const p of state.profiles.values()) {
        if (idFilter && !idFilter.has(p.id)) continue;
        if (p.profile_status === 'removed_404' || p.profile_status === 'personal') continue;
        const prev = Number(p.dead_strike_count || 0);
        const isNewDay = !p.dead_strike_last_date || p.dead_strike_last_date < state.todayUtc;
        const eff = isScoped ? (isNewDay ? Math.min(3, prev + 1) : prev) : prev;
        if (isNoKeyPhase) { if (!p.is_watchlisted && eff >= 3) continue; }
        else {
          if (p.is_watchlisted || eff < 3) continue;
          if (!isScoped && !((Number(p.monthly_reach ?? 0) === 0 && Number(p.profile_views ?? 0) === 0) || (Number(p.monthly_reach ?? 0) === 1 && Number(p.profile_views ?? 0) === 1))) continue;
        }
        out.push({ id: p.id, username: p.username, dead_strike_count: prev, dead_strike_last_date: p.dead_strike_last_date ?? null, effective_strike_count: eff, is_watchlisted: isNoKeyPhase ? Boolean(p.is_watchlisted) : false });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /dead_shell_reason/i.test(q)) {
      const [reason, ids] = [String(vals[0] || ''), (Array.isArray(vals[1]) ? vals[1] : []).map(Number)];
      const capTwoNew = /LEAST\(2,\s*COALESCE\(cp\.dead_strike_count,\s*0\)\s*\+\s*1\)/i.test(q);
      const capTwoSame = /ELSE\s+LEAST\(2,\s*COALESCE\(cp\.dead_strike_count,\s*0\)\)/i.test(q);
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        if (capTwoNew && (!p.dead_strike_last_date || p.dead_strike_last_date < state.todayUtc)) {
          p.dead_strike_count = Math.min(2, Number(p.dead_strike_count || 0) + 1);
          p.dead_strike_last_date = state.todayUtc;
        } else if (capTwoSame) {
          p.dead_strike_count = Math.min(2, Number(p.dead_strike_count || 0));
        }
        p.metadata = { ...(p.metadata || {}), dead_shell_reason: reason };
        p.last_synced_at = new Date().toISOString();
      }
      return [];
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /SET dead_strike_count\s*=/i.test(q)) {
      for (const id of (Array.isArray(vals[0]) ? vals[0] : []).map(Number)) {
        const p = state.profiles.get(id);
        if (!p) continue;
        if (/dead_strike_count\s*=\s*3::smallint/i.test(q)) p.dead_strike_count = 3;
        else if (!p.dead_strike_last_date || p.dead_strike_last_date < state.todayUtc) p.dead_strike_count = Math.min(3, Number(p.dead_strike_count || 0) + 1);
        if (!p.dead_strike_last_date || p.dead_strike_last_date < state.todayUtc) p.dead_strike_last_date = state.todayUtc;
        p.last_synced_at = new Date().toISOString();
      }
      return [];
    }
    if (/DELETE FROM workspace_creator_tracked_pins/i.test(q)) { state.deletedWctpIds.push(...(vals.find((v) => Array.isArray(v)) || []).map(Number)); return []; }
    if (/DELETE FROM folder_competitor_items/i.test(q)) { state.deletedFciIds.push(...(vals.find((v) => Array.isArray(v)) || []).map(Number)); return []; }
    if (/DELETE FROM competitor_profiles/i.test(q)) {
      const removed = [];
      for (const id of (vals.find((v) => Array.isArray(v)) || []).map(Number)) {
        const p = state.profiles.get(id);
        if (p && !p.is_watchlisted && p.profile_status !== 'removed_404' && p.profile_status !== 'personal') {
          state.profiles.delete(id); state.deletedProfileIds.push(id); removed.push({ id: p.id, username: p.username });
        }
      }
      return removed;
    }
    if (/INSERT INTO trends_cache/i.test(q)) {
      const rows = unwrapJsonb(vals[2]);
      for (const r of (Array.isArray(rows) ? rows : [])) state.trendsCacheWrites.push({ cache_kind: vals[0], country: vals[1], filter_key: r.filter_key, payload: r.payload, sql: q });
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
    assert.deepEqual([isExistingBusinessProfileRow({ id: 1, profile_status: 'active' }), isExistingBusinessProfileRow({ id: 2, profile_status: 'personal' }), isExistingBusinessProfileRow({ id: 3, profile_status: 'removed_404' }), isExistingBusinessProfileRow(null)], [true, false, false, false]);
  });

  it('preserves permanent personal tombstones under force_all/manifest/Phase1A/batch and prevents POST /api/watchlist 1-strike cache poisoning', async () => {
    const glitchPayload = { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 240, total_boards: 9, follower_count: 1500 };

    // forceRefresh=true exempts removed_404 for mode=force_all self-heal while still excluding personal tombstones
    const dueSql = createMockSql(() => []);
    await dueSql`SELECT 1 WHERE ${buildCreatorProfileDueWhereSql(dueSql, { forceRefresh: true })};`;
    assert.equal(/removed_404/i.test(dueSql.calls[0].sql), false, 'forceRefresh=true must exempt removed_404 for self-heal');
    assert.match(dueSql.calls[0].sql, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i);

    // creator-profile-metrics manifest/force_all on existing profile_status='personal' -> preserves personal tombstone, 0 deadPruned, 0 strikes
    const persWorkerSql = createMockSql((q) => {
      if (/FROM trends_cache/i.test(q) && /filter_key/i.test(q)) return [{ payload: { usernames: ['perm_pers'] } }];
      if (/FROM UNNEST/i.test(q) || /FROM valid_handles vh/i.test(q)) return [{ id: 77, username: 'perm_pers', monthly_reach: 0, profile_views: 0, profile_status: 'personal', metadata: {} }];
      return [];
    });
    const pwRes = await runWorkerForTest(persWorkerSql, { mode: 'force_all', workspaceId: 1, folderId: null, forceRefresh: true, manifestKey: 'k1', workerIndex: 0, workerTotal: 1, concurrency: 2 }, { skipJitter: true, fetchUserResourceFn: async () => glitchPayload });
    assert.deepEqual([pwRes.deadPruned, pwRes.strikeRecorded, pwRes.nonBizCached], [0, 0, 1]);
    assert.equal(persWorkerSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);

    // Phase 1A + multi_account_batch preserve personal tombstones
    const p1aPersPruned = [];
    const p1aPers = await runPhase1ABatchPulse(
      createMockSql((q) => (/DELETE FROM folder_competitor_items/i.test(q) ? [{ churned_count: 1, unlinked_count: 0 }] : [])),
      [{ id: 78, username: 'p1a_pers', profile_status: 'personal', monthly_reach: 0, profile_views: 0 }],
      { skipJitter: true, syncBoardsMetadata: false, fetchUserResourceFn: async () => glitchPayload, flushProfilesFn: async () => {}, pruneDeadZeroOneCreatorsFn: async (_s, o) => { p1aPersPruned.push(o); return { deleted_count: 0 }; } }
    );
    assert.deepEqual([p1aPers.personalIds.has(78), p1aPers.deadIds.size, p1aPersPruned.length], [true, 0, 0]);

    const batchSql = createMockSql(() => []);
    await resolveAssignedAccountIds(batchSql, { mode: 'multi_account_batch', targetAccountsInput: ['perm_pers'], workerIndex: 0, workerTotal: 2 });
    assert.match(batchSql.calls[0].sql, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i);

    // POST /api/watchlist on existing unhydrated business profile + transient (0,0) -> 0 trends_cache writes, records scoped strike; 404 -> 3-strike gate
    const wlSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 1 }];
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) return [{ id: 88, username: 'exist_unhyd_biz', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_new_utc_day/i.test(q)) return [{ id: 88, username: 'exist_unhyd_biz', profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }];
      if (/FROM competitor_profiles WHERE username/i.test(q)) return [{ id: 88, username: 'exist_unhyd_biz', profile_status: 'active', monthly_reach: 0, profile_views: 0, last_synced_at: null, metadata: {} }];
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) return [{ id: 88, username: 'exist_unhyd_biz', removed_at: '2026-12-29T00:00:00.000Z' }];
      return [];
    });
    const app = await createPooledTestApp({ sql: wlSql });
    try {
      const hdr = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
      await withMockedGlobalFetch(
        async () => new Response(JSON.stringify({ resource_response: { status: 'success', data: { username: 'exist_unhyd_biz', profile_reach: 0, profile_views: 0, pin_count: 240, board_count: 8 } } }), { status: 200, headers: { 'content-type': 'application/json' } }),
        async () => {
          const r = await app.inject({ method: 'POST', url: '/api/watchlist', headers: hdr, payload: JSON.stringify({ entity_type: 'creator', entity_key: 'exist_unhyd_biz', sweep_mode: 'metrics_only' }) });
          assert.deepEqual([r.statusCode, r.json().error], [422, 'CREATOR_NOT_ELIGIBLE']);
          assert.equal(wlSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)), false, 'Existing business Strike 1 must emit 0 30d trends_cache writes');
          assert.ok(wlSql.calls.some((c) => /SET dead_strike_count\s*=/i.test(c.sql)), 'Existing business dead_shell must record scoped strike');
        }
      );
      await withMockedGlobalFetch(async () => new Response('Gone', { status: 410 }), async () => {
        const r404 = await app.inject({ method: 'POST', url: '/api/watchlist', headers: hdr, payload: JSON.stringify({ entity_type: 'creator', entity_key: 'exist_unhyd_biz', sweep_mode: 'metrics_only' }) });
        assert.deepEqual([r404.statusCode, r404.json().error], [404, 'CREATOR_NOT_FOUND']);
        assert.ok(wlSql.calls.some((c) => /profile_status\s*=\s*'removed_404'/i.test(c.sql)), 'Existing profile 404/410 must tombstone via markCompetitorRemoved404');
      });
    } finally {
      await app.close();
    }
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
        skipJitter: true, syncBoardsMetadata: false, fetchUserResourceFn: async () => glitchPayload, flushProfilesFn: async () => {},
        pruneDeadZeroOneCreatorsFn: async (_s, opts) => { p1aPrunedArgs.push(opts); return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], protected_ids: [], strike_recorded_ids: [66] }; }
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

    // Verify SQL hygiene on Day-1 non-delete phase (strictly FOR NO KEY UPDATE, 0 FOR UPDATE, <> 'personal', monotonic < UTC date)
    const selectCall = sql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql) && /AS is_watchlisted/i.test(c.sql));
    assert.match(selectCall.sql, /cp\.dead_strike_last_date IS NULL OR cp\.dead_strike_last_date < \(NOW\(\)\s*AT\s*TIME\s*ZONE\s*'UTC'\)::date/i);
    assert.match(selectCall.sql, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i);
    assert.match(selectCall.sql, /ORDER BY cp\.username ASC[\s\S]*FOR NO KEY UPDATE/i);
    assert.equal(sql.calls.some((c) => /\bFOR UPDATE\b/i.test(c.sql)), false, 'Day-1 Strike 1 must execute 0 FOR UPDATE queries');
    assert.equal(/dead_strike_dates|competitor_seed_pins|account_type|has_catalog_pins|has_catalog_boards/i.test(selectCall.sql), false);

    // Monotonic clock-skew guard: future dead_strike_last_date never double-strikes
    state.profiles.get(101).dead_strike_last_date = '2099-01-01';
    const skewProbe = await pruneDeadZeroOneCreators(sql, { competitorIds: [101], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([skewProbe.deleted_count, state.profiles.get(101)?.dead_strike_count], [0, 1]);

    // Day 2: advance prior date to yesterday -> Strike 2, still 0 deletes, 0 FOR UPDATE, 0 trends_cache writes
    state.profiles.get(101).dead_strike_last_date = '2026-12-28';
    const day2 = await pruneDeadZeroOneCreators(sql, { competitorIds: [101], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([day2.deleted_count, day2.strike_recorded_ids, state.profiles.get(101)?.dead_strike_count], [0, [101], 2]);
    assert.equal(sql.calls.some((c) => /\bFOR UPDATE\b/i.test(c.sql)), false, 'Day-2 Strike 2 must execute 0 FOR UPDATE queries');
    assert.equal(state.trendsCacheWrites.length, 0);

    // Day 3: Strike 3 acquires ORDER BY cp.username ASC FOR UPDATE upfront (0 lock upgrade) + locked_doomed DELETE + 40P01 retry safety
    state.profiles.get(101).dead_strike_last_date = '2026-12-28';
    const preDay3Calls = sql.calls.length;
    const day3 = await pruneDeadZeroOneCreators(sql, { competitorIds: [101], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([day3.deleted_count, day3.deleted_ids, day3.deleted_usernames, day3.strike_recorded_ids], [1, [101], ['dead_biz_3d'], []]);
    assert.deepEqual([state.deletedWctpIds, state.deletedFciIds, state.deletedProfileIds], [[101], [101], [101]]);
    const day3Sqls = sql.calls.slice(preDay3Calls);
    assert.ok(day3Sqls.some((c) => /ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i.test(c.sql) && /cp\.id\s*=\s*ANY/i.test(c.sql)), 'Strike-3 delete phase must lock upfront via ORDER BY cp.username ASC FOR UPDATE');
    assert.equal(day3Sqls.some((c) => /entity_type\s*=\s*'pin'/i.test(c.sql)), false, 'wctp DELETE must omit illusory entity_type=pin guard');
    const delCpCall = day3Sqls.find((c) => /DELETE FROM competitor_profiles/i.test(c.sql));
    assert.match(delCpCall.sql, /WITH locked_doomed AS[\s\S]*COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'[\s\S]*ORDER BY cp\.username ASC[\s\S]*FOR UPDATE[\s\S]*DELETE FROM competitor_profiles cp/i);
    assert.equal(sql.calls.some((c) => /DELETE FROM universal_master_pins/i.test(c.sql)), false, '100% of universal_master_pins must survive Strike-3 reap');
    assert.equal(state.trendsCacheWrites.length, 1);
    assert.deepEqual(
      [state.trendsCacheWrites[0].cache_kind, state.trendsCacheWrites[0].country, state.trendsCacheWrites[0].filter_key, state.trendsCacheWrites[0].payload.classification, state.trendsCacheWrites[0].payload.is_personal_account, state.trendsCacheWrites[0].payload.http_status],
      [CREATOR_NON_BUSINESS_CACHE_KIND, 'GL', 'dead_biz_3d', 'dead_shell', false, 200]
    );
    assert.match(state.trendsCacheWrites[0].sql, /INTERVAL '30 days'/i);
    assert.ok(day3Sqls.every((c) => c.inTx === true), 'Strike-3 deletes and 30d cache write must execute atomically inside tx');

    // Transient SQLSTATE 40P01 retry safety via runInRetryableTx (0 duplicate strike_recorded_ids)
    let retryAttempts = 0;
    const retrySql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q) && /FOR NO KEY UPDATE/i.test(q)) {
        if (retryAttempts++ === 0) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        return [{ id: 109, username: 'retry_s1', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      }
      return [];
    });
    const retryRes = await pruneDeadZeroOneCreators(retrySql, { competitorIds: [109], includeUnsynced: true, confirmedDead: true });
    assert.deepEqual([retryAttempts, retryRes.strike_recorded_ids], [2, [109]]);
  });

  it('enforces cross-WS watchlist immunity on Strike 3+ and unscoped non-starvation & dead-metric/personal guards', async () => {
    const { sql, state } = makeStatefulStrikeDb([
      { id: 201, username: 'watched_across_ws', is_watchlisted: true, dead_strike_count: 2, dead_strike_last_date: '2026-12-27', last_synced_at: '2026-12-20T00:00:00.000Z', metadata: {} },
      { id: 202, username: 'only_strike2', is_watchlisted: false, dead_strike_count: 2, dead_strike_last_date: '2026-12-28', metadata: {} },
      { id: 203, username: 'ready_strike3', is_watchlisted: false, dead_strike_count: 3, dead_strike_last_date: '2026-12-28', monthly_reach: 0, profile_views: 0, metadata: {} },
      { id: 204, username: 'healthy_strike3', is_watchlisted: false, dead_strike_count: 3, dead_strike_last_date: '2026-12-28', monthly_reach: 50000, profile_views: 100000, metadata: {} },
      { id: 205, username: 'pers_strike3', is_watchlisted: false, profile_status: 'personal', dead_strike_count: 3, dead_strike_last_date: '2026-12-28', monthly_reach: 0, profile_views: 0, metadata: {} }
    ]);

    const wlDay3 = await pruneDeadZeroOneCreators(sql, { competitorIds: [201], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive', workspaceId: 1 });
    assert.deepEqual([wlDay3.deleted_count, wlDay3.protected_ids, wlDay3.strike_recorded_ids], [0, [201], []]);
    assert.deepEqual([state.profiles.get(201)?.dead_strike_count, state.profiles.get(201)?.metadata?.dead_shell_reason], [2, 'inactive']);
    state.profiles.get(201).last_synced_at = '2026-12-20T00:00:00.000Z';

    const wlSelect = sql.calls[0].sql;
    const wlSub = wlSelect.slice(wlSelect.indexOf('FROM workspace_watchlist ww'), wlSelect.indexOf('AS is_watchlisted'));
    assert.equal(/workspace_id|is_paused/i.test(wlSub), false, 'Cross-WS watchlist immunity must NOT filter workspace_id or is_paused');

    // Unscoped creator-fleet sweep: reaps ONLY #203; 0 UPDATEs on watchlisted #201 (last_synced_at preserved!), preserves #202 (<3), #204 (50k/100k), #205 (personal)
    const beforeSweep = sql.calls.length;
    const sweepRes = await pruneDeadZeroOneCreators(sql, {});
    assert.deepEqual([sweepRes.deleted_count, sweepRes.deleted_ids, sweepRes.protected_ids, sweepRes.strike_recorded_ids], [1, [203], [], []]);
    assert.deepEqual([state.profiles.has(201), state.profiles.get(201).last_synced_at, state.profiles.has(202), state.profiles.has(204), state.profiles.has(205)], [true, '2026-12-20T00:00:00.000Z', true, true, true]);
    assert.deepEqual(state.trendsCacheWrites.map((w) => w.filter_key), ['ready_strike3']);
    const sweepCalls = sql.calls.slice(beforeSweep);
    assert.match(sweepCalls[0].sql, /AND NOT EXISTS[\s\S]*workspace_watchlist[\s\S]*cp\.dead_strike_count\s*>=\s*3[\s\S]*COALESCE\(cp\.monthly_reach,\s*0\)\s*=\s*0[\s\S]*ORDER BY cp\.username ASC[\s\S]*FOR UPDATE/i);
    assert.match(sweepCalls[0].sql, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i);
    assert.equal(sweepCalls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false, 'Unscoped sweep must emit 0 UPDATE competitor_profiles calls');
  });
});

describe('261.3 L11 Guarded Positive-Sync Strike Reset, Negative/NaN Telemetry & Mode B/C/1B Short-Circuits', () => {
  it('guards dead_strike reset & 15m debounce unlock strictly on positive non-(1,1) telemetry across all 4 writers and blocks negative/NaN bypass', async () => {
    const posResetRe = /dead_strike_count\s*=\s*CASE\s+WHEN[\s\S]*?>\s*0\s+OR[\s\S]*?>\s*0\)\s+AND\s+NOT\s+\([\s\S]*?=\s*1\s+AND[\s\S]*?=\s*1\)\)[\s\S]*?THEN\s+0/i;
    const posWhereRe = /OR\s+\([\s\S]*?>\s*0\s+OR[\s\S]*?>\s*0\)\s+AND\s+NOT\s+\([\s\S]*?=\s*1\s+AND[\s\S]*?=\s*1\)\)[\s\S]*?dead_strike_count\s*>\s*0\s+OR[\s\S]*?dead_strike_last_date\s+IS\s+NOT\s+NULL/i;

    const prong1Sql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 10, username: 'rec_p1', monthly_reach: 50000, profile_views: 100000, follower_count: 1000, total_pins: 50, total_boards: 4, profile_status: 'active' }] : []));
    await upsertCreatorProfileMetricsBatch(prong1Sql, [{ username: 'rec_p1', display_name: 'Rec P1', monthly_reach: 50000, profile_views: 100000, delta_reach_24h: 0, reach_delta_7d: 0, delta_views_24h: 0, views_delta_7d: 0, total_pins: 50, delta_pins_24h: 0, pins_delta_7d: 0, total_boards: 4, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 1000, following_count: 10, profile_status: 'active', meta_update: {} }]);
    const p1Upsert = prong1Sql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assert.match(p1Upsert.sql, posResetRe);
    assert.match(p1Upsert.sql, posWhereRe);

    const flushSql = createMockSql(() => [{ id: 11 }]);
    await flushCreatorProfilesChunk(flushSql, [{ competitor_id: 11, display_name: 'Rec P1A', monthly_reach: 50000, profile_views: 100000, delta_reach_24h: 0, reach_delta_7d: 0, delta_views_24h: 0, views_delta_7d: 0, total_pins: 50, delta_pins_24h: 0, pins_delta_7d: 0, total_boards: 4, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 1000, following_count: 10, profile_status: 'active', meta_update: {} }]);
    assert.match(flushSql.calls[0].sql, posResetRe);
    assert.match(flushSql.calls[0].sql, posWhereRe);

    const syncedSql = createMockSql(() => [{ id: 12, username: 'rec_sync', profile_status: 'active' }]);
    await upsertSyncedCompetitorProfileSql(syncedSql, { cleanUsername: 'rec_sync', displayName: 'Rec Sync', avatarUrl: null, decodedBio: null, decodedWebsite: null, monthlyReach: 50000, deltaReach24h: 0, reachDelta7d: 0, profileViews: 100000, deltaViews24h: 0, viewsDelta7d: 0, totalPins: 50, deltaPins24h: 0, pinsDelta7d: 0, totalBoards: 4, deltaBoards24h: 0, boardsDelta7d: 0, followers: 1000, following: 10, lastPinAt: null, metaUpdate: {}, forceRefresh: false });
    assert.match(syncedSql.calls[0].sql, posResetRe);
    assert.match(syncedSql.calls[0].sql, posWhereRe);

    const trackedSql = createMockSql(() => [{ id: 13, username: 'rec_track', profile_status: 'active' }]);
    await upsertTrackedCompetitorProfileSql(trackedSql, { cleanUsername: 'rec_track', insertDisplayName: 'Rec Track', explicitDisplayName: '', boundReach: 50000, boundViews: 100000, hasSyncedTelemetry: true, lastPinAt: null, insertMetaPayload: {}, metaPatch: {}, forceTrackRefresh: false });
    assert.match(trackedSql.calls[0].sql, posResetRe);
    assert.match(trackedSql.calls[0].sql, posWhereRe);

    // Negative/NaN telemetry clamped to dead_shell (0 stale prevReach resurrection, 0 strike-reset upserts)
    assert.deepEqual([
      isDeadZeroOrOneCreator({ monthly_reach: -5, profile_views: -1, is_synced: true }),
      isDeadZeroOrOneCreator({ monthly_reach: 'bad', profile_views: NaN, is_synced: true }),
      buildCreatorProfileMetricRecord({ username: 'neg_biz', monthly_reach: 50000, profile_views: 90000 }, { monthly_reach: -5, profile_views: -1 }).dead,
      buildCreatorProfileMetricRecord({ username: 'nan_biz', monthly_reach: 50000, profile_views: 90000 }, { monthly_reach: 'bad', profile_views: NaN }).dead
    ], [true, true, true, true]);
    const negSql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) return [{ id: 61, username: 'neg_biz', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) return [{ id: 61, username: 'neg_biz', profile_status: 'active', monthly_reach: 50000, profile_views: 90000, metadata: {} }];
      return [];
    });
    const negSync = await syncCompetitorProfile(negSql, 'neg_biz', '', { fetchUserResource: async () => ({ ok: true, monthly_reach: -5, profile_views: -1 }) });
    const negTrack = await trackCompetitor(negSql, { username: 'neg_biz', monthly_reach: -5, profile_views: -1, is_synced: true });
    assert.deepEqual([negSync.strike_recorded, negTrack.strike_recorded, negSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql))], [true, true, false]);
  });

  it('short-circuits Strike-1 non-active sync results across Mode B swarm, Mode C batch, Phase 1B & inline watchlist sync', async () => {
    const strike1 = { pruned: false, deleted: false, unlinked_only: false, strike_recorded: true, username: 's1_biz', monthly_reach: 0, profile_views: 0, reason: 'DEAD_ZERO_OR_ONE_CREATOR' };
    const stampedStatuses = [];
    let [mBoards, mPins, mStamped, cBoards, p1bCatalog] = [0, 0, 0, 0, 0];

    // Mode B Worker 0 announces terminal 'non_active' barrier; Worker 1 exits cleanly without crawling
    const w0Sql = createMockSql((q, vals) => {
      if (/SELECT id, username/i.test(q)) return [{ id: 91, username: 's1_biz' }];
      if (/phase1_runs/i.test(q)) for (const v of vals) { const o = unwrapJsonb(v); if (o?.tok_s1?.status) stampedStatuses.push(o.tok_s1.status); }
      return [];
    });
    await runSingleAccountSwarm(w0Sql, { targetAccountInput: 's1_biz', workerIndex: 0, workerTotal: 4, env: { CRAWL_RUN_ID: 'tok_s1' } }, {
      syncCompetitorProfileFn: async () => strike1,
      syncCompetitorBoardsFn: async () => { mBoards++; }, syncCompetitorPinsFn: async () => { mPins++; }, stampWatchlistCreatorSweepFn: async () => { mStamped++; }
    });
    assert.deepEqual([stampedStatuses, mBoards, mPins, mStamped], [['crawling_phase1', 'non_active'], 0, 0, 0]);
    const w1Sql = createMockSql((q) => (/SELECT id, username/i.test(q) ? [{ id: 91, username: 's1_biz' }] : (/phase1_runs/i.test(q) ? [{ id: 91, status: 'non_active' }] : [])));
    await runSingleAccountSwarm(w1Sql, { targetAccountInput: 's1_biz', workerIndex: 1, workerTotal: 4, env: { CRAWL_RUN_ID: 'tok_s1', GITHUB_ACTIONS: 'true' } }, { syncCompetitorBoardPinsFn: async () => { mBoards++; } });
    assert.equal(mBoards, 0);

    // Mode C multi_account_batch: Worker 0 stamps DB phase1_runs barrier; sibling Worker 1 resolves with 0 sleeps and skips non-active boards/Phase-2
    const modeCRows = new Map([
      [91, { id: 91, username: 's1_biz', profile_status: 'active', deleted_at: null, boards_last_synced_at: null, dead_strike_count: 1, dead_strike_last_date: new Date().toISOString().slice(0, 10), struck_today: true, metadata: {}, ws_owned: true }],
      [92, { id: 92, username: 'prot_biz', profile_status: 'active', deleted_at: null, boards_last_synced_at: null, dead_strike_count: 0, dead_strike_last_date: null, struck_today: false, metadata: {}, ws_owned: true }],
      [93, { id: 93, username: 'alive_biz', profile_status: 'active', deleted_at: null, boards_last_synced_at: new Date().toISOString(), dead_strike_count: 0, dead_strike_last_date: null, struck_today: false, metadata: {}, ws_owned: true }]
    ]);
    const [w1CrawledIds, w1Phase2BatchIds] = [[], []];
    let w1Sleeps = 0;
    const modeCSharedSql = createMockSql((q, vals) => {
      if (/phase1_runs/i.test(q) && /UPDATE competitor_profiles/i.test(q)) { const p = vals.map(unwrapJsonb).find((v) => v?.mc_tok_1); const tid = Number(vals.at(-1)); if (p && modeCRows.has(tid)) modeCRows.get(tid).metadata = { phase1_runs: p }; return []; }
      if (/FROM competitor_profiles cp/i.test(q) && /AS ws_owned/i.test(q)) return (vals.find((v) => Array.isArray(v)) || []).map((id) => modeCRows.get(Number(id))).filter(Boolean);
      if (/FROM competitor_boards cb/i.test(q)) return (vals.find((v) => Array.isArray(v)) || []).flatMap((cid) => [{ competitor_id: Number(cid), board_id: `b_${cid}_0`, name: 'B0', url: '/u/b0/', metadata: {} }, { competitor_id: Number(cid), board_id: `b_${cid}_1`, name: 'B1', url: '/u/b1/', metadata: {} }]);
      if (/FROM public\.workspace_creator_tracked_pins wctp/i.test(q)) { w1Phase2BatchIds.push(...(vals.find((v) => Array.isArray(v)) || []).map(Number)); return []; }
      return [];
    });
    const allBatch = [{ id: 91, username: 's1_biz' }, { id: 92, username: 'prot_biz' }, { id: 93, username: 'alive_biz' }];
    const cRes0 = await runMultiAccountBatchWorker(modeCSharedSql, [allBatch[0], allBatch[1]], { crawlMode: 'sharded_boards', workerIndex: 0, workerTotal: 4, allBatchAccounts: allBatch }, { env: { CRAWL_RUN_ID: 'mc_tok_1' }, sleepFn: async () => { w1Sleeps++; }, syncCompetitorProfileFn: async (_s, u) => (u === 's1_biz' ? strike1 : { pruned: false, deleted: false, protected: true, username: u }), syncCompetitorBoardsFn: async () => { cBoards++; }, syncCompetitorPinsFn: async () => { cBoards++; }, syncCompetitorBoardPinsFn: async (_s, cid) => { w1CrawledIds.push(cid); return { ok: true }; }, stampWatchlistCreatorSweepFn: async () => { cBoards++; } });
    const cRes1 = await runMultiAccountBatchWorker(modeCSharedSql, [allBatch[2]], { crawlMode: 'sharded_boards', workerIndex: 1, workerTotal: 4, allBatchAccounts: allBatch, boardsBarrierTimeoutMs: 5000 }, { env: { CRAWL_RUN_ID: 'mc_tok_1' }, sleepFn: async () => { w1Sleeps++; }, syncCompetitorProfileFn: async () => ({ ok: true }), syncCompetitorBoardsFn: async () => ({ ok: true }), syncCompetitorPinsFn: async () => ({ ok: true }), syncCompetitorBoardPinsFn: async (_s, cid) => { w1CrawledIds.push(cid); return { ok: true }; }, stampWatchlistCreatorSweepFn: async () => [] });
    assert.deepEqual([cRes0.accountsProcessed, cBoards, cRes0.stampedCount, modeCRows.get(91).metadata?.phase1_runs?.mc_tok_1?.status, modeCRows.get(92).metadata?.phase1_runs?.mc_tok_1?.status], [2, 0, 0, 'non_active', 'non_active']);
    assert.deepEqual([cRes1.accountsProcessed, w1Sleeps, w1CrawledIds.every((id) => id === 93), w1Phase2BatchIds.every((id) => id === 93)], [1, 0, true, true]);
    const p1bRes = await runPhase1BWatchlistFullSweep(createMockSql(() => []), [{ id: 91, username: 's1_biz' }], { fullSweepDueMap: new Map([['s1_biz', [{ workspace_id: 1 }]]]) }, {
      skipProfileCheck: false, syncCompetitorProfileFn: async () => strike1, syncFullCreatorCatalogFn: async () => { p1bCatalog++; return { ok: true }; }
    });
    assert.deepEqual([p1bRes.attemptedCount, p1bCatalog], [0, 0]);

    // Inline watchlist metrics sync preserves strike_recorded=true with 0 stale reach
    const inlineSql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) return [{ id: 91, username: 's1_biz', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 91, username: 's1_biz', profile_status: 'active', monthly_reach: 77777, profile_views: 99999, metadata: {} }];
      return [];
    });
    await withMockedGlobalFetch(
      async () => new Response(JSON.stringify({ resource_response: { status: 'success', data: { username: 's1_biz', profile_reach: 0, profile_views: 0, pin_count: 100, board_count: 4 } } }), { status: 200, headers: { 'content-type': 'application/json' } }),
      async () => {
        const inlineRes = await runInlineZeroCookieMetricsSync(inlineSql, 1, 's1_biz');
        assert.deepEqual([inlineRes.strike_recorded, inlineRes.monthly_reach, inlineRes.profile_views], [true, 0, 0]);
      }
    );
  });
});
