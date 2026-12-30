/**
 * tests/265-pr15-l11-unified-strike-callers.test.mjs
 *
 * PR-15 Pillar L11 Unified 3-Strike Callers Behavioral Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  - 265.1 (`RT-NEW-01`, `RT-NEW-13`): Layer-4 `markExistingCreatorsPersonalChurn` SSOT, zero
 *          legacy 1-strike personal demoter, same-UTC-day dedup priority even at `dead_strike_count >= 2`,
 *          and watchlist-immune `dead_shell` `LEAST(2, ...)` cap.
 *  - 265.2 (`RT-NEW-01`, `RT-NEW-20`): `trackCompetitor` & `syncCompetitorProfile` 3-strike personal
 *          churn, `isNonActiveProfileSyncResult` / `buildNonActiveSweepOutcome` `same_day_skipped`
 *          short-circuit, and positive Day-2 dual neg-cache self-healing.
 *  - 265.3 (`AIS-RT-01`): Stage-2 `runPhase1ABatchPulse` strike-gated personal cache, post-gate
 *          `tombstonedIds` (Phase 1B Watchlist Full Sweep preservation on Strikes 1-2), in-tx Day-2
 *          recovery cache clear, and `purgeDeadCreatorsImmediate` 404 strike reporting.
 *  - 265.4 (`AIS-RT-04`, `RT-NEW-20`): `runGateBeforeInsertCreatorPulse` (`POST /api/watchlist`),
 *          `pruneOrReportDeadCreator`, `syncCompetitorPins` Strike 1-2 vs Strike 3 contracts, and
 *          `creator-profile-metrics.mjs` `same_day_skipped` log parity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as seedsRepoMod from '../src/modules/creators/competitors-seeds-repo.mjs';
import * as seedsAdminMod from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import * as crudMod from '../src/modules/creators/competitors-crud.mjs';
import * as syncHelpersMod from '../src/modules/creators/competitors-profile-sync-helpers.mjs';
import * as metricsLinksMod from '../scripts/lib/creator-profile-metrics-links.mjs';
import * as metricsQueriesMod from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { trackCompetitor, syncCompetitorProfile } from '../src/modules/creators/competitors-profile-sync.mjs';
import { syncCompetitorPins } from '../src/modules/creators/creator-ingest.mjs';
import { runWorkerForTest } from '../scripts/creator-profile-metrics.mjs';
import { purgeDeadCreatorsImmediate, runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { runModeACreatorSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { CREATOR_NON_BUSINESS_CACHE_KIND } from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const { markCompetitorRemoved404, markExistingCreatorsPersonalChurn, pruneDeadZeroOneCreators } = seedsRepoMod;
const { isNonActiveProfileSyncResult, buildNonActiveSweepOutcome, pruneOrReportDeadCreator } = syncHelpersMod;

const unwrapJsonb = (v) => {
  if (v && typeof v === 'object' && typeof v.value === 'string') return JSON.parse(v.value);
  if (typeof v === 'string' && (v.trim().startsWith('{') || v.trim().startsWith('['))) return JSON.parse(v);
  return v;
};

function makeUnifiedL11Db(initialProfiles = [], { todayUtc = '2026-12-20' } = {}) {
  const state = {
    todayUtc,
    profiles: new Map(initialProfiles.map((p) => [Number(p.id), {
      profile_status: 'active', deleted_at: null, dead_strike_count: 0, dead_strike_last_date: null,
      monthly_reach: 50000, profile_views: 120000, is_watchlisted: false, last_synced_at: null, metadata: {}, ...p
    }])),
    hotUpdates: [],
    unlinkedPersonalIds: [],
    trendsCacheWrites: [],
    trendsCacheDeletes: []
  };

  const findByUsername = (u) => {
    const clean = String(u || '').replace(/^@+/, '').trim().toLowerCase();
    for (const p of state.profiles.values()) if (p.username === clean) return p;
    return null;
  };

  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) {
      return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 1 }];
    }
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_new_utc_day/i.test(q)) {
      const effDate = (typeof vals[0] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(vals[0])) ? vals[0] : state.todayUtc;
      const ids = new Set((vals.find((v) => Array.isArray(v)) || []).map(Number));
      const allowRemoved404 = /OR cp\.profile_status = 'removed_404'/i.test(q);
      const out = [];
      for (const p of state.profiles.values()) {
        if (!ids.has(p.id)) continue;
        if (p.profile_status === 'personal') continue;
        if (!allowRemoved404 && (p.profile_status === 'removed_404' || p.deleted_at !== null)) continue;
        if (allowRemoved404 && p.profile_status !== 'removed_404' && p.deleted_at !== null) continue;
        const prev = Number(p.dead_strike_count || 0);
        const isNewDay = !p.dead_strike_last_date || p.dead_strike_last_date < effDate;
        const eff = isNewDay ? Math.min(3, prev + 1) : prev;
        out.push({
          id: p.id, username: p.username, profile_status: p.profile_status,
          dead_strike_count: prev, dead_strike_last_date: p.dead_strike_last_date,
          is_new_utc_day: isNewDay, effective_strike_count: eff
        });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /SET dead_strike_count = LEAST\(3/i.test(q) && !/profile_status/i.test(q)) {
      assert.equal(/\bmetadata\b|\bprofile_status\b/i.test(q), false, 'Strikes 1-2 gate update must stay 100% HOT (0 metadata/status writes)');
      const effDate = (typeof vals[0] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(vals[0])) ? vals[0] : state.todayUtc;
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      state.hotUpdates.push({ date: effDate, ids });
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        if (!p.dead_strike_last_date || p.dead_strike_last_date < effDate) {
          p.dead_strike_count = Math.min(3, Number(p.dead_strike_count || 0) + 1);
          p.dead_strike_last_date = effDate;
        }
      }
      return [];
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
      const stampIso = typeof vals[0] === 'string' ? vals[0] : new Date().toISOString();
      const effDate = (typeof vals[1] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(vals[1])) ? vals[1] : state.todayUtc;
      const patch = unwrapJsonb(vals[2]) || {};
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      const out = [];
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        p.profile_status = 'removed_404';
        p.deleted_at = p.deleted_at || stampIso;
        p.dead_strike_count = 3;
        p.dead_strike_last_date = effDate;
        p.metadata = { ...(p.metadata || {}), ...patch };
        out.push({ id: p.id, username: p.username, removed_at: p.deleted_at });
      }
      return out;
    }
    if (/WITH churned AS/i.test(q) && /SET profile_status = 'personal'/i.test(q)) {
      const effDate = (typeof vals[0] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(vals[0])) ? vals[0] : state.todayUtc;
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      const churnedIds = [];
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        p.profile_status = 'personal';
        p.deleted_at = null;
        p.dead_strike_count = 3;
        p.dead_strike_last_date = effDate;
        churnedIds.push(id);
        state.unlinkedPersonalIds.push(id);
      }
      return [{ churned_count: churnedIds.length, churned_ids: churnedIds, unlinked_count: churnedIds.length, deactivated_pins_count: 0, paused_watchlist_count: 0 }];
    }
    if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) {
      const isNoKey = /FOR NO KEY UPDATE/i.test(q);
      const ids = new Set((vals.find((v) => Array.isArray(v)) || []).map(Number));
      const out = [];
      for (const p of state.profiles.values()) {
        if (!ids.has(p.id) || p.profile_status !== 'active') continue;
        const prev = Number(p.dead_strike_count || 0);
        const isNewDay = !p.dead_strike_last_date || p.dead_strike_last_date < state.todayUtc;
        const eff = isNewDay ? Math.min(3, prev + 1) : prev;
        if (isNoKey && !p.is_watchlisted && eff >= 3) continue;
        if (!isNoKey && (p.is_watchlisted || eff < 3)) continue;
        out.push({ id: p.id, username: p.username, dead_strike_count: prev, dead_strike_last_date: p.dead_strike_last_date, effective_strike_count: eff, is_watchlisted: Boolean(p.is_watchlisted) });
      }
      return out.sort((a, b) => a.username.localeCompare(b.username));
    }
    if (/UPDATE competitor_profiles AS cp/i.test(q) && /dead_shell_reason/i.test(q)) {
      assert.match(q, /THEN\s+LEAST\(2,\s*COALESCE\(cp\.dead_strike_count,\s*0\)\s*\+\s*1\)::smallint/i);
      assert.match(q, /ELSE\s+LEAST\(2,\s*COALESCE\(cp\.dead_strike_count,\s*0\)\)::smallint/i);
      const ids = (vals.find((v) => Array.isArray(v)) || []).map(Number);
      for (const id of ids) {
        const p = state.profiles.get(id);
        if (!p) continue;
        if (!p.dead_strike_last_date || p.dead_strike_last_date < state.todayUtc) {
          p.dead_strike_count = Math.min(2, Number(p.dead_strike_count || 0) + 1);
          p.dead_strike_last_date = state.todayUtc;
        } else {
          p.dead_strike_count = Math.min(2, Number(p.dead_strike_count || 0));
        }
      }
      return [];
    }
    if (/INSERT INTO competitor_profiles/i.test(q) && /ON CONFLICT/i.test(q)) {
      const uname = String(vals[0] || '').toLowerCase();
      const p = findByUsername(uname);
      if (p) {
        p.profile_status = 'active';
        p.deleted_at = null;
        p.dead_strike_count = 0;
        p.dead_strike_last_date = null;
        return [{ ...p }];
      }
      return [{ id: 999, username: uname, profile_status: 'active', deleted_at: null, monthly_reach: 50000, profile_views: 120000 }];
    }
    if (/INSERT INTO trends_cache/i.test(q)) {
      const rows = unwrapJsonb(vals[2]);
      for (const r of (Array.isArray(rows) ? rows : [])) {
        state.trendsCacheWrites.push({ cache_kind: vals[0], country: vals[1], filter_key: r.filter_key, payload: r.payload });
      }
      return [];
    }
    if (/DELETE FROM trends_cache/i.test(q)) {
      const handles = Array.isArray(vals[2]) ? vals[2] : [];
      state.trendsCacheDeletes.push({ cache_kind: vals[0], country: vals[1], handles });
      return [];
    }
    if (/WITH\s+raw_handles/i.test(q)) {
      return [...state.profiles.values()].map((p) => ({ ...p }));
    }
    if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
      for (const v of vals) {
        if (typeof v === 'string') { const hit = findByUsername(v); if (hit) return [{ ...hit }]; }
        if (typeof v === 'number' && state.profiles.has(v)) return [{ ...state.profiles.get(v) }];
      }
      return [];
    }
    return [];
  });
  return { sql, state };
}

describe('265.1 [RT-NEW-01, RT-NEW-13] Layer-4 SSOT, Same-Day Dedup Priority & Watchlist LEAST(2) Cap', () => {
  it('exports markExistingCreatorsPersonalChurn strictly from Layer-4 repo/admin/crud and deletes legacy 1-strike personal helper & script duplicates', () => {
    assert.equal(typeof markExistingCreatorsPersonalChurn, 'function');
    assert.equal(seedsAdminMod.markExistingCreatorsPersonalChurn, markExistingCreatorsPersonalChurn);
    assert.equal(crudMod.markExistingCreatorsPersonalChurn, markExistingCreatorsPersonalChurn);
    assert.equal('markExistingCreatorsPersonalChurn' in metricsLinksMod, false, 'Must be deleted from creator-profile-metrics-links.mjs');
    assert.equal('markExistingCreatorsPersonalChurn' in metricsQueriesMod, false, 'Must be deleted from creator-profile-metrics-queries.mjs');
    assert.equal(Object.keys(syncHelpersMod).some((k) => k.endsWith('CreatorPersonal')), false, 'Legacy 1-strike personal helper must be completely deleted');
  });

  it('checks same-UTC-day dedup BEFORE effectiveStrike >= 3 even at prevCount >= 2 and enforces Day 1 -> dup -> Day 2 -> Day 3 transitions', async () => {
    const { sql, state } = makeUnifiedL11Db([
      { id: 10, username: 'armed_same_day_404', dead_strike_count: 3, dead_strike_last_date: '2026-12-20' },
      { id: 11, username: 'armed_same_day_pers', dead_strike_count: 2, dead_strike_last_date: '2026-12-20' },
      { id: 12, username: 'prog_pers_3d', dead_strike_count: 0, dead_strike_last_date: null }
    ], { todayUtc: '2026-12-20' });

    // Same-day repeat at count=3 (404) & count=2 (personal) -> strictly same_day_skipped, 0 destructive transitions
    const s404 = await markCompetitorRemoved404(sql, { competitorIds: [10], utcDateIso: '2026-12-20' });
    const sPers = await markExistingCreatorsPersonalChurn(sql, [11], { utcDateIso: '2026-12-20' });
    assert.deepEqual([s404.tombstoned_count, s404.strike_recorded_count, s404.same_day_skipped_ids, state.profiles.get(10).profile_status], [0, 0, [10], 'active']);
    assert.deepEqual([sPers.churned_count, sPers.strike_recorded_count, sPers.same_day_skipped_ids, state.profiles.get(11).profile_status], [0, 0, [11], 'active']);

    // Genuine Day 1 -> same-day repeat -> Day 2 -> Day 3 progression
    const d1 = await markExistingCreatorsPersonalChurn(sql, [12], { utcDateIso: '2026-12-20' });
    assert.deepEqual([d1.churned_count, d1.strike_recorded_ids, d1.same_day_skipped_ids, state.profiles.get(12).dead_strike_count], [0, [12], [], 1]);
    const dup = await markExistingCreatorsPersonalChurn(sql, [12], { utcDateIso: '2026-12-20' });
    assert.deepEqual([dup.churned_count, dup.strike_recorded_ids, dup.same_day_skipped_ids, state.profiles.get(12).dead_strike_count], [0, [], [12], 1]);
    const d2 = await markExistingCreatorsPersonalChurn(sql, [12], { utcDateIso: '2026-12-21' });
    assert.deepEqual([d2.churned_count, d2.strike_recorded_ids, d2.same_day_skipped_ids, state.profiles.get(12).dead_strike_count], [0, [12], [], 2]);
    const d3 = await markExistingCreatorsPersonalChurn(sql, [12], { utcDateIso: '2026-12-22' });
    assert.deepEqual([d3.churned_count, d3.churned_ids, state.profiles.get(12).profile_status, state.profiles.get(12).dead_strike_count], [1, [12], 'personal', 3]);
  });

  it('caps watchlisted dead_shell strikes at LEAST(2, ...) across new days and same-day repeats (never pre-armed at 3)', async () => {
    const { sql, state } = makeUnifiedL11Db([
      { id: 20, username: 'wl_dead_shell', is_watchlisted: true, dead_strike_count: 1, dead_strike_last_date: '2026-12-19', monthly_reach: 0, profile_views: 0 },
      { id: 21, username: 'wl_prearmed_three', is_watchlisted: true, dead_strike_count: 3, dead_strike_last_date: '2026-12-20', monthly_reach: 0, profile_views: 0 }
    ], { todayUtc: '2026-12-20' });

    await pruneDeadZeroOneCreators(sql, { competitorIds: [20, 21], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.deepEqual([state.profiles.get(20).dead_strike_count, state.profiles.get(21).dead_strike_count], [2, 2]);
    state.todayUtc = '2026-12-21';
    await pruneDeadZeroOneCreators(sql, { competitorIds: [20], includeUnsynced: true, confirmedDead: true, deadReason: 'inactive' });
    assert.equal(state.profiles.get(20).dead_strike_count, 2, 'Watchlisted dead_shell must stay capped at 2 on Day 3+');
  });
});

describe('265.2 [RT-NEW-01, RT-NEW-20] trackCompetitor & syncCompetitorProfile Unified 3-Strike Personal & Self-Heal', () => {
  const persPayload = { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 60, total_boards: 4 };
  const bizPayload = { ok: true, account_type: 'business', is_partner: true, monthly_reach: 85000, profile_views: 190000, total_pins: 180, total_boards: 9 };

  it('routes existing business personal probes through 3-strike gate with 0 Strike 1-2 cache writes and dual neg-cache clear on recovery', async () => {
    const { sql, state } = makeUnifiedL11Db([
      { id: 30, username: 'track_biz_3s' },
      { id: 31, username: 'sync_biz_3s' },
      { id: 32, username: 'already_pers_row', profile_status: 'personal', monthly_reach: 0, profile_views: 0 }
    ], { todayUtc: '2026-12-20' });

    // trackCompetitor: Strike 1 -> same-day repeat -> Strike 2 -> Strike 3
    const tD1 = await trackCompetitor(sql, { username: 'track_biz_3s', fetchLive: true, fetchUserResource: async () => persPayload });
    assert.deepEqual([tD1.ok, tD1.is_personal_account, tD1.strike_recorded, tD1.same_day_skipped, tD1.profile_status, tD1.reason], [true, false, true, false, 'active', 'DEAD_STRIKE_RECORDED']);
    const tDup = await trackCompetitor(sql, { username: 'track_biz_3s', fetchLive: true, fetchUserResource: async () => persPayload });
    assert.deepEqual([tDup.strike_recorded, tDup.same_day_skipped, tDup.reason], [false, true, 'DEAD_STRIKE_RECORDED']);
    assert.equal(isNonActiveProfileSyncResult(tDup), true, 'same_day_skipped must short-circuit downstream crawls');
    assert.equal(buildNonActiveSweepOutcome(tDup, { username: 'track_biz_3s' }).same_day_skipped, true);
    state.todayUtc = '2026-12-21';
    const tD2 = await trackCompetitor(sql, { username: 'track_biz_3s', fetchLive: true, fetchUserResource: async () => persPayload });
    assert.deepEqual([tD2.strike_recorded, tD2.same_day_skipped, state.trendsCacheWrites.length, state.unlinkedPersonalIds.length], [true, false, 0, 0]);
    state.todayUtc = '2026-12-22';
    await assert.rejects(
      () => trackCompetitor(sql, { username: 'track_biz_3s', fetchLive: true, fetchUserResource: async () => persPayload }),
      (e) => e.status === 422 && e.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
    );
    assert.deepEqual([state.profiles.get(30).profile_status, state.trendsCacheWrites.map((w) => w.filter_key)], ['personal', ['track_biz_3s']]);

    // Already-personal row & brand-new handle reject immediately with 30d cache
    await assert.rejects(() => trackCompetitor(sql, { username: 'already_pers_row', fetchLive: true, fetchUserResource: async () => persPayload }), (e) => e.status === 422);
    await assert.rejects(() => trackCompetitor(sql, { username: 'brand_new_pers', fetchLive: true, fetchUserResource: async () => persPayload }), (e) => e.status === 422);

    // syncCompetitorProfile: Day 1 Strike 1 -> same-day repeat -> Day 2 positive recovery clears BOTH caches -> Strike 3 churns
    state.todayUtc = '2026-12-20';
    state.trendsCacheWrites.length = 0;
    const sD1 = await syncCompetitorProfile(sql, 'sync_biz_3s', '', { fetchUserResource: async () => persPayload });
    assert.deepEqual([sD1.ok, sD1.is_personal_account, sD1.strike_recorded, sD1.same_day_skipped, sD1.reason], [true, false, true, false, 'DEAD_STRIKE_RECORDED']);
    const sDup = await syncCompetitorProfile(sql, 'sync_biz_3s', '', { fetchUserResource: async () => persPayload });
    assert.deepEqual([sDup.strike_recorded, sDup.same_day_skipped, state.trendsCacheWrites.length], [false, true, 0]);

    // Positive Day-2 recovery in BOTH trackCompetitor & syncCompetitorProfile clears creator_non_business + creator_profile_neg
    state.todayUtc = '2026-12-21';
    state.trendsCacheDeletes.length = 0;
    await syncCompetitorProfile(sql, 'sync_biz_3s', '', { skipBoardsMetadata: true, fetchUserResource: async () => bizPayload });
    assert.deepEqual(state.trendsCacheDeletes.map((d) => d.cache_kind).sort(), [CREATOR_NON_BUSINESS_CACHE_KIND, 'creator_profile_neg']);
    state.trendsCacheDeletes.length = 0;
    await trackCompetitor(sql, { username: 'sync_biz_3s', fetchLive: true, fetchUserResource: async () => bizPayload });
    assert.deepEqual(state.trendsCacheDeletes.map((d) => d.cache_kind).sort(), [CREATOR_NON_BUSINESS_CACHE_KIND, 'creator_profile_neg']);

    // Advance sync_biz_3s to Strike 3 -> churns + caches 30d personal
    state.profiles.get(31).dead_strike_count = 2;
    state.profiles.get(31).dead_strike_last_date = '2026-12-20';
    const sD3 = await syncCompetitorProfile(sql, 'sync_biz_3s', '', { fetchUserResource: async () => persPayload });
    assert.deepEqual([sD3.is_personal_account, sD3.profile_status, sD3.reason, state.trendsCacheWrites.at(-1)?.filter_key], [true, 'personal', 'PERSONAL_ACCOUNT_NOT_ELIGIBLE', 'sync_biz_3s']);
  });
});

describe('265.3 [AIS-RT-01] Stage-2 Phase 1A Strike-Gated Cache, Post-Gate tombstonedIds & In-Tx Recovery Clear', () => {
  it('writes 0 30d cache on Strikes 1-2 personal, preserves Phase 1B sweeps on 404 Strikes 1-2, clears both caches in-tx on recovery & reports 404 strikes', async () => {
    const { sql, state } = makeUnifiedL11Db([
      { id: 40, username: 'p1a_pers_s1' },
      { id: 41, username: 'p1a_pers_s3', dead_strike_count: 2, dead_strike_last_date: '2026-12-19' },
      { id: 42, username: 'p1a_404_s1' },
      { id: 43, username: 'p1a_404_s3', dead_strike_count: 2, dead_strike_last_date: '2026-12-19' },
      { id: 44, username: 'p1a_recovered', dead_strike_count: 1, dead_strike_last_date: '2026-12-19' }
    ], { todayUtc: '2026-12-20' });

    const sweptIn1b = [];
    const accounts = [...state.profiles.values()];
    const sweepRes = await runModeACreatorSweep(sql, accounts, { crawlMode: 'refresh', workspaceIdInput: 1 }, {
      loadWatchlistCreatorContextFn: async () => ({
        fullSweepDueMap: new Map(accounts.map((a) => [a.username, [{ workspace_id: 1 }]]))
      }),
      runPhase1ABatchPulseFn: (dbSql, accs) => runPhase1ABatchPulse(dbSql, accs, {
        skipJitter: true, syncBoardsMetadata: false, flushProfilesFn: async () => {},
        fetchUserResourceFn: async (u) => {
          if (u === 'p1a_pers_s1' || u === 'p1a_pers_s3') return { ok: true, account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 40, total_boards: 3 };
          if (u === 'p1a_404_s1' || u === 'p1a_404_s3') return { ok: false, notFound: true, status: 404, httpStatus: 404 };
          return { ok: true, account_type: 'business', is_partner: true, monthly_reach: 90000, profile_views: 210000, total_pins: 140, total_boards: 7 };
        }
      }),
      runPhase1BWatchlistFullSweepFn: async (_dbSql, accs, _ctx, opts) => {
        for (const a of accs) if (!opts.excludeIds.has(Number(a.id))) sweptIn1b.push(a.username);
        return { eligibleCount: sweptIn1b.length, attemptedCount: sweptIn1b.length, sweptCount: sweptIn1b.length, stampedCount: sweptIn1b.length, errors: [] };
      }
    });

    // Personal Strike 1 (#40) -> 0 trends_cache writes & NOT excluded from Phase 1B; Strike 3 (#41) -> cached 30d & excluded!
    assert.deepEqual([sweepRes.phase1aRes.personalChurnedCount, [...sweepRes.phase1aRes.personalChurnedIds], state.trendsCacheWrites.map((w) => w.filter_key)], [1, [41], ['p1a_pers_s3']]);
    assert.equal(sweptIn1b.includes('p1a_pers_s1'), true, 'Personal Strike 1 must NOT exclude creator from Phase 1B full sweep');
    assert.equal(sweptIn1b.includes('p1a_pers_s3'), false, 'Personal Strike 3 must exclude creator from Phase 1B full sweep');
    // 404 Strike 1 (#42) -> NOT in tombstonedIds, so Phase 1B does NOT skip Watchlist Full Sweep! Strike 3 (#43) IS excluded!
    assert.deepEqual([...sweepRes.phase1aRes.tombstonedIds], [43]);
    assert.equal(sweepRes.phase1aRes.strikeRecordedCount, 2, 'Both Strike 1 personal (#40) and Strike 1 404 (#42) must count in strikeRecordedCount');
    assert.equal(sweptIn1b.includes('p1a_404_s1'), true, '404 Strike 1 must NOT exclude creator from Phase 1B full sweep');
    assert.equal(sweptIn1b.includes('p1a_404_s3'), false, '404 Strike 3 must exclude creator from Phase 1B full sweep');

    // Positive Day-2 recovery (#44) deleted BOTH negative caches inside runInTx
    const delCalls = sql.calls.filter((c) => /DELETE FROM trends_cache/i.test(c.sql));
    assert.equal(delCalls.length, 2);
    assert.ok(delCalls.every((c) => c.inTx === true), 'Phase 1A neg-cache clears must execute inside runInTx using tx');
    assert.deepEqual(state.trendsCacheDeletes.map((d) => [d.cache_kind, d.handles]).sort((a, b) => a[0].localeCompare(b[0])), [
      [CREATOR_NON_BUSINESS_CACHE_KIND, ['p1a_recovered']],
      ['creator_profile_neg', ['p1a_recovered']]
    ]);

    // purgeDeadCreatorsImmediate iterates tombRes.strike_recorded_ids into strike_recorded_ids
    const { sql: immSql } = makeUnifiedL11Db([{ id: 49, username: 'imm_404_s1' }], { todayUtc: '2026-12-20' });
    const immRes = await purgeDeadCreatorsImmediate(immSql, [{ id: 49, deadReason: 'not_found', httpStatus: 404 }]);
    assert.deepEqual([immRes.tombstoned_count, immRes.strike_recorded_ids], [0, [49]]);
  });
});

describe('265.4 [AIS-RT-04, RT-NEW-20] Watchlist Gate, pruneOrReportDeadCreator, syncCompetitorPins & Log Parity', () => {
  it('gates 30d trends_cache on Strike 3 in POST /api/watchlist for existing business 404 & personal probes', async () => {
    const { sql, state } = makeUnifiedL11Db([
      { id: 50, username: 'wl_exist_404', last_synced_at: null, monthly_reach: 0, profile_views: 0 },
      { id: 51, username: 'wl_exist_pers', last_synced_at: null, monthly_reach: 0, profile_views: 0 }
    ], { todayUtc: '2026-12-20' });
    const app = await createPooledTestApp({ sql });
    const hdr = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    try {
      // Strike 1 on existing 404 -> 0 trends_cache writes; Strike 3 -> caches 30d not_found
      await withMockedGlobalFetch(async () => new Response('Not Found', { status: 404 }), async () => {
        const r1 = await app.inject({ method: 'POST', url: '/api/watchlist', headers: hdr, payload: JSON.stringify({ entity_type: 'creator', entity_key: 'wl_exist_404', sweep_mode: 'metrics_only' }) });
        assert.deepEqual([r1.statusCode, state.profiles.get(50).dead_strike_count, state.trendsCacheWrites.length], [404, 1, 0]);
        state.profiles.get(50).dead_strike_count = 2;
        state.profiles.get(50).dead_strike_last_date = '2026-12-19';
        const r3 = await app.inject({ method: 'POST', url: '/api/watchlist', headers: hdr, payload: JSON.stringify({ entity_type: 'creator', entity_key: 'wl_exist_404', sweep_mode: 'metrics_only' }) });
        assert.deepEqual([r3.statusCode, state.profiles.get(50).profile_status, state.trendsCacheWrites.map((w) => w.filter_key)], [404, 'removed_404', ['wl_exist_404']]);
      });

      // Strike 1 on existing personal -> calls markExistingCreatorsPersonalChurn, 0 trends_cache writes; Strike 3 -> churns + caches 30d personal
      state.trendsCacheWrites.length = 0;
      const persJson = () => new Response(JSON.stringify({ resource_response: { status: 'success', data: { username: 'wl_exist_pers', account_type: 'personal', is_partner: false, profile_reach: 0, profile_views: 0, pin_count: 80, board_count: 4 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      await withMockedGlobalFetch(async () => persJson(), async () => {
        const p1 = await app.inject({ method: 'POST', url: '/api/watchlist', headers: hdr, payload: JSON.stringify({ entity_type: 'creator', entity_key: 'wl_exist_pers', sweep_mode: 'metrics_only' }) });
        assert.deepEqual([p1.statusCode, state.profiles.get(51).dead_strike_count, state.profiles.get(51).profile_status, state.trendsCacheWrites.length], [422, 1, 'active', 0]);
        state.profiles.get(51).dead_strike_count = 2;
        state.profiles.get(51).dead_strike_last_date = '2026-12-19';
        const p3 = await app.inject({ method: 'POST', url: '/api/watchlist', headers: hdr, payload: JSON.stringify({ entity_type: 'creator', entity_key: 'wl_exist_pers', sweep_mode: 'metrics_only' }) });
        assert.deepEqual([p3.statusCode, state.profiles.get(51).profile_status, state.trendsCacheWrites.map((w) => w.filter_key)], [422, 'personal', ['wl_exist_pers']]);
      });
    } finally {
      await app.close();
    }
  });

  it('enforces honest Strike 1/same-day/Strike 3 returns in pruneOrReportDeadCreator, syncCompetitorPins & creator-profile-metrics logs', async () => {
    const { sql, state } = makeUnifiedL11Db([
      { id: 60, username: 'prune_404_biz' },
      { id: 61, username: 'pins_410_biz' },
      { id: 62, username: 'log_s1_404' },
      { id: 63, username: 'log_dup_404', dead_strike_count: 1, dead_strike_last_date: '2026-12-20' },
      { id: 64, username: 'log_s3_404', dead_strike_count: 2, dead_strike_last_date: '2026-12-19' }
    ], { todayUtc: '2026-12-20' });

    // pruneOrReportDeadCreator: Strike 1 -> same-day repeat -> Strike 3 (with 30d not_found cache)
    const pr1 = await pruneOrReportDeadCreator(sql, { existingId: 60, username: 'prune_404_biz', workspaceId: 1, deadReason: 'not_found', httpStatus: 404 });
    assert.deepEqual([pr1.tombstoned, pr1.is_removed_404, pr1.strike_recorded, pr1.same_day_skipped, pr1.profile_status, pr1.reason, 'removed_at' in pr1, state.trendsCacheWrites.length], [false, false, true, false, 'active', 'DEAD_STRIKE_RECORDED', false, 0]);
    const prDup = await pruneOrReportDeadCreator(sql, { existingId: 60, username: 'prune_404_biz', workspaceId: 1, deadReason: 'not_found', httpStatus: 404 });
    assert.deepEqual([prDup.tombstoned, prDup.strike_recorded, prDup.same_day_skipped, 'removed_at' in prDup, state.trendsCacheWrites.length], [false, false, true, false, 0]);
    state.profiles.get(60).dead_strike_count = 2;
    state.profiles.get(60).dead_strike_last_date = '2026-12-19';
    const pr3 = await pruneOrReportDeadCreator(sql, { existingId: 60, username: 'prune_404_biz', workspaceId: 1, deadReason: 'not_found', httpStatus: 404 });
    assert.deepEqual([pr3.tombstoned, pr3.is_removed_404, pr3.profile_status, pr3.reason, Boolean(pr3.removed_at), state.trendsCacheWrites.map((w) => w.filter_key)], [true, true, 'removed_404', 'REMOVED_404_TOMBSTONE', true, ['prune_404_biz']]);

    // syncCompetitorPins: Strike 1 -> same-day repeat -> Strike 3
    const p410Fn = async () => ({ ok: false, notFound: true, status: 410, httpStatus: 410, pins: [] });
    const pin1 = await syncCompetitorPins(sql, 61, 'pins_410_biz', { fetchActivityPinsFn: p410Fn });
    assert.deepEqual([pin1.tombstoned, pin1.is_removed_404, pin1.strike_recorded, pin1.same_day_skipped, pin1.status, pin1.http_status, pin1.pages_crawled, pin1.total_fetched, pin1.reason, 'removed_at' in pin1], [false, false, true, false, 410, 410, 0, 0, 'DEAD_STRIKE_RECORDED', false]);
    const pinDup = await syncCompetitorPins(sql, 61, 'pins_410_biz', { fetchActivityPinsFn: p410Fn });
    assert.deepEqual([pinDup.tombstoned, pinDup.strike_recorded, pinDup.same_day_skipped, 'removed_at' in pinDup], [false, false, true, false]);
    state.profiles.get(61).dead_strike_count = 2;
    state.profiles.get(61).dead_strike_last_date = '2026-12-19';
    const pin3 = await syncCompetitorPins(sql, 61, 'pins_410_biz', { fetchActivityPinsFn: p410Fn });
    assert.deepEqual([pin3.tombstoned, pin3.is_removed_404, pin3.profile_status, pin3.reason, Boolean(pin3.removed_at)], [true, true, 'removed_404', 'REMOVED_404_TOMBSTONE', true]);

    // creator-profile-metrics.mjs 404/410 log distinguishes removed_404, same_day_skipped & strike_recorded
    const origLog = console.log;
    const logs = [];
    console.log = (...args) => logs.push(args.join(' '));
    try {
      const { sql: logSql } = makeUnifiedL11Db([
        { id: 62, username: 'log_s1_404' },
        { id: 63, username: 'log_dup_404', dead_strike_count: 1, dead_strike_last_date: '2026-12-20' },
        { id: 64, username: 'log_s3_404', dead_strike_count: 2, dead_strike_last_date: '2026-12-19' }
      ], { todayUtc: '2026-12-20' });
      await runWorkerForTest(
        logSql,
        { mode: 'due_only', workspaceId: 1, folderId: null, forceRefresh: false, workerIndex: 0, workerTotal: 1, concurrency: 3 },
        { skipJitter: true, fetchUserResourceFn: async () => ({ ok: false, notFound: true, status: 404, httpStatus: 404, source: 'xhr' }) }
      );
    } finally {
      console.log = origLog;
    }
    assert.ok(logs.some((l) => l.includes('Creator #62') && l.includes('outcome=strike_recorded')));
    assert.ok(logs.some((l) => l.includes('Creator #63') && l.includes('outcome=same_day_skipped')));
    assert.ok(logs.some((l) => l.includes('Creator #64') && l.includes('outcome=removed_404')));
  });
});
