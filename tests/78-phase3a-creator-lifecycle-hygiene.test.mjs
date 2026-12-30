/**
 * tests/78-phase3a-creator-lifecycle-hygiene.test.mjs
 *
 * Phase 3A WT-2 Creator Lifecycle Hygiene behavioral regression suite (< 490 LOC, 0 node:fs):
 * - 78.1 HTTP 404/410 recognition, `last_pin_save_time` / `account_type` extraction & classification
 * - 78.2 Pre-insertion Personal Account & dead-shell gate + 30d GL `trends_cache` + manual 422
 * - 78.3 Non-destructive `Removed · 404` tombstones, immutable `removed_at`, 200 OK self-healing & sweep exclusion
 * - 78.4 Multi-workspace soft-unlink, `dismissed_creator_handles` (0 SSR bloat), watchlist retention & active SQL
 * - 78.5 Creators Directory (`/creators`) badges, verified-domain SSOT, `has_domain_dossier`, ceiling/404 & fast-refresh retirement
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { fetchUserResource } from '../src/core/pinterest/creators.mjs';
import { fetchUserProfileUnauth } from '../src/core/pinterest/creators-ssr.mjs';
import { normalizeUtcTimestampIso } from '../src/domain/normalizers.mjs';
import { deriveDisplacedOrigin } from '../src/domain/dual-serp-origin.mjs';
import { CREATOR_NON_BUSINESS_CACHE_KIND, buildCreatorProfileDueWhereSql, classifyFetchedCreatorProfile } from '../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { getWorkspaceSettings, updateWorkspaceSettings } from '../src/modules/workspaces/settings-store.mjs';
import { workspaceOwnsCreatorSql } from '../src/modules/workspaces/ownership-sql.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../src/modules/workspaces/entity-lifecycle.mjs';
import { markCompetitorRemoved404, pruneDeadZeroOneCreators, syncCompetitorProfile, trackCompetitor, deleteCompetitor, listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import * as creatorIngestMod from '../src/modules/creators/creator-ingest.mjs';
import { autoDiscoverFolderCreatorsForKeyword, linkCreatorToFolder, unlinkCreatorFromFolder } from '../src/modules/keywords/folders-creators.mjs';
import { listFoldersLite } from '../src/modules/keywords/folders-read.mjs';
import { queryFolderOverviewAuxCounts } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { queryWatchlistCampaignMaps } from '../src/modules/workspaces/watchlist-campaign-maps.mjs';
import { upsertWatchlistItem } from '../src/modules/workspaces/watchlist-service.mjs';
import { buildWorkspaceAdmittedPinsCtesSql } from '../src/modules/domains/workspace-domain-pins-sql.mjs';
import { assertFullSweepOrUpgrade } from '../src/routes/creators-dispatch-helpers.mjs';
import { queryAutocompleteCreators } from '../src/modules/search/autocomplete-queries.mjs';
import { runPhase1ABatchPulse } from '../scripts/lib/creator-velocity-phase1a.mjs';
import { resolveAssignedAccountIds } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { queryActiveCreatorsForDispatch } from '../scripts/lib/creator-fleet-helpers.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const WORKSPACES = [
  { id: 1, name: 'WS-A', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS-B', slug: 'ws-b', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });
const unwrapJsonb = (v) => {
  if (v && typeof v === 'object' && typeof v.value === 'string') return JSON.parse(v.value);
  if (typeof v === 'string' && (v.trim().startsWith('{') || v.trim().startsWith('['))) return JSON.parse(v);
  return v;
};

describe('78.1 HTTP 404/410 Recognition, last_pin_save_time & Classification', () => {
  it('recognizes HTTP 404 & 410 as confirmed notFound and extracts last_pin_save_time + account_type across XHR & SSR', async () => {
    await withMockedGlobalFetch(async (url) => {
      const u = String(url || '');
      if (u.includes('gone_brand')) return new Response('Gone', { status: 410 });
      if (u.includes('missing_brand')) return new Response('Not Found', { status: 404 });
      if (u.includes('bad_ts_brand')) return new Response(JSON.stringify({ resource_response: { status: 'success', data: { username: 'bad_ts_brand', full_name: 'Bad Ts', is_partner: true, profile_reach: 12000, profile_views: 25000, last_pin_save_time: 'not-a-timestamp' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.includes('UserResource')) return new Response(JSON.stringify({ resource_response: { status: 'success', data: { username: 'active_chef', full_name: 'Active Chef', is_partner: true, profile_reach: 245000, profile_views: 510000, follower_count: 14200, pin_count: 320, board_count: 14, website_url: 'https://activechef.example.com', domain_verified: true, last_pin_save_time: 'Mon, 01 Dec 2025 14:30:00 +0000' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      const ssrHtml = `<script>${JSON.stringify({ initialReduxState: { users: { u1: { username: 'casual_pinner', full_name: 'Casual Pinner', is_partner: false, profile_reach: 0, profile_views: 0, follower_count: 38, pin_count: 112, board_count: 7, last_pin_save_time: '2025-11-28T09:15:00Z' } } } })}</script>`;
      return new Response(ssrHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }, async () => {
      const res410 = await fetchUserResource('gone_brand', '', { circuitBreaker: null });
      const res404 = await fetchUserProfileUnauth('missing_brand', { circuitBreaker: null });
      const biz = await fetchUserResource('active_chef', '', { circuitBreaker: null });
      const badTs = await fetchUserResource('bad_ts_brand', '', { circuitBreaker: null });
      const personal = await fetchUserProfileUnauth('casual_pinner', { circuitBreaker: null });
      assert.deepEqual([res410.ok, res410.notFound, res410.httpStatus, res404.ok, res404.notFound, res404.httpStatus], [false, true, 410, false, true, 404]);
      assert.deepEqual([biz.ok, biz.httpStatus, biz.is_partner, biz.account_type, biz.has_business_reach_metrics, biz.last_pin_save_time, badTs.last_pin_save_time], [true, 200, true, 'business', true, '2025-12-01T14:30:00.000Z', null]);
      assert.deepEqual([personal.ok, personal.account_type, personal.has_business_reach_metrics, personal.last_pin_save_time], [true, 'personal', false, '2025-11-28T09:15:00.000Z']);

      const cPersonal = classifyFetchedCreatorProfile(personal, 'casual_pinner');
      assert.deepEqual([cPersonal.classification, cPersonal.eligible, cPersonal.shouldCache30d, cPersonal.payload.is_personal_account, cPersonal.payload.total_pins], ['personal', false, true, true, 112]);
      const cDead = classifyFetchedCreatorProfile({ ok: true, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0 }, 'dead_00');
      assert.deepEqual([cDead.classification, cDead.shouldCache30d], ['dead_shell', true]);
      const cGone = classifyFetchedCreatorProfile(res410, 'gone_brand');
      assert.deepEqual([cGone.classification, cGone.shouldCache30d, cGone.payload.http_status], ['not_found', true, 410]);
      const cTransient = classifyFetchedCreatorProfile({ ok: false, status: 429, rate_limited: true }, 'rate_limited_x');
      assert.deepEqual([cTransient.classification, cTransient.shouldCache30d], ['transient_error', false]);
      const cBiz = classifyFetchedCreatorProfile(biz, 'active_chef');
      assert.deepEqual([cBiz.classification, cBiz.eligible], ['business', true]);
    });
  });

  it('validates normalizeUtcTimestampIso bounds/formats and deriveDisplacedOrigin without Auth/Guest bleed', () => {
    const opts = { nowMs: Date.UTC(2025, 11, 15, 0, 0, 0), maxFutureMs: 86_400_000 };
    for (const valid of ['2025-12-01T14:30:00Z', 'Mon, 01 Dec 2025 14:30:00 +0000', new Date('2025-12-01T14:30:00.000Z'), 1764599400, '1764599400', 1764599400000, '1764599400000']) {
      assert.equal(normalizeUtcTimestampIso(valid, opts), '2025-12-01T14:30:00.000Z');
    }
    for (const bad of [true, false, null, undefined, '', '   ', {}, [], 'not-a-date', 'hello 2025', '2025-02-30T00:00:00Z', 123456789, '12345678901', '2007-12-31T23:59:59Z', '2025-12-17T00:00:01Z']) {
      assert.equal(normalizeUtcTimestampIso(bad, opts), null, `Expected null for ${JSON.stringify(bad)}`);
    }
    assert.deepEqual([
      deriveDisplacedOrigin({ is_displaced: true, last_known_rank: 3, last_known_guest_rank: 7, auth_last_seen_at: '2025-12-01T00:00:00Z', guest_last_seen_at: '2025-12-01T00:00:00Z' }),
      deriveDisplacedOrigin({ is_displaced: true, last_known_rank: 4, last_known_guest_rank: null, auth_last_seen_at: '2025-12-01T00:00:00Z', guest_seen_count: 0 }),
      deriveDisplacedOrigin({ is_displaced: true, last_known_rank: null, last_known_guest_rank: 6, guest_last_seen_at: '2025-12-01T00:00:00Z', guest_seen_count: 2 }),
      deriveDisplacedOrigin({ vault_kind: 'unresolved', last_known_guest_rank: 5, serp_presence: 'guest_unresolved' }),
      deriveDisplacedOrigin({ is_displaced: false, rank_position: 2, guest_rank_position: null, last_known_rank: 2 }),
      deriveDisplacedOrigin({ is_displaced: true, rank_position: null, guest_rank_position: null, last_known_rank: null, last_known_guest_rank: null, guest_seen_count: 0 })
    ], ['dual', 'auth_only', 'guest_only', 'guest_only', null, null]);
  });
});

describe('78.2 Pre-Insertion Personal Account & Dead-Shell Gate + 30-Day trends_cache', () => {
  it('blocks dismissed/personal/dead/410 handles before DB insert, writes 30d GL trends_cache, skips 429, and rejects manual + Track Creator with 422', async () => {
    const cacheWrites = [];
    let finalExcludedHandles = [];
    const discSql = createMockSql((q, vals) => {
      if (/INSERT INTO folder_competitor_items/i.test(q)) {
        assert.match(q, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc/i, 'Auto-discovery insert must enforce relational dismissal anti-join');
        finalExcludedHandles = vals.filter((v) => Array.isArray(v) && v.every((x) => typeof x === 'string')).flat();
        return [{ id: 501 }];
      }
      if (/FROM keyword_folder_items kfi/i.test(q) && /JOIN keyword_folders f/i.test(q)) return [{ id: 10, name: 'Recipes', metadata: {}, workspace_id: 1, auto_track_serp_creators: true }];
      if (/JOIN keyword_serp_positions ksp/i.test(q) && /NOT EXISTS \(\s*SELECT 1 FROM competitor_profiles cp_ex/i.test(q)) {
        assert.match(q, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc/i, 'Candidate probe must filter dismissed handles relationally before probing');
        return [{ username: 'personal_pinner' }, { username: 'dead_shell_00' }, { username: 'gone_410_handle' }, { username: 'transient_429' }, { username: 'healthy_brand' }];
      }
      if (/INSERT INTO trends_cache/i.test(q)) {
        assert.match(q, /INTERVAL '30 days'/i);
        const [kind, country, rows] = [vals[0], vals[1], unwrapJsonb(vals[2])];
        for (const r of rows) cacheWrites.push({ kind, country, key: r.filter_key, payload: r.payload });
        return [];
      }
      return [];
    });

    const probedHandles = [];
    const discRes = await autoDiscoverFolderCreatorsForKeyword(discSql, 99, {
      workspaceId: 1,
      fetchUserResourceFn: async (handle) => {
        probedHandles.push(handle);
        if (handle === 'personal_pinner') return { ok: true, account_type: 'personal', display_name: 'Personal Pinner', avatar_url: 'https://i.pinimg.com/avatars/p1.jpg', website_url: 'https://pinner.example.com', domain_verified: false, is_verified_merchant: false, follower_count: 95, total_pins: 180, total_boards: 6, monthly_reach: 0, profile_views: 0 };
        if (handle === 'dead_shell_00') return { ok: true, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0 };
        if (handle === 'gone_410_handle') return { ok: false, notFound: true, status: 410, httpStatus: 410 };
        if (handle === 'transient_429') return { ok: false, status: 429, rate_limited: true };
        return { ok: true, account_type: 'business', monthly_reach: 120000, profile_views: 310000, total_pins: 240, total_boards: 9 };
      }
    });

    assert.deepEqual([discRes.discovered, probedHandles.includes('dismissed_brand')], [1, false]);
    assert.deepEqual(cacheWrites.map((w) => [w.kind, w.country, w.key, w.payload.classification]).sort(), [
      [CREATOR_NON_BUSINESS_CACHE_KIND, 'GL', 'dead_shell_00', 'dead_shell'],
      [CREATOR_NON_BUSINESS_CACHE_KIND, 'GL', 'gone_410_handle', 'not_found'],
      [CREATOR_NON_BUSINESS_CACHE_KIND, 'GL', 'personal_pinner', 'personal']
    ]);
    const personalEntry = cacheWrites.find((w) => w.key === 'personal_pinner').payload;
    assert.deepEqual([personalEntry.is_personal_account, personalEntry.display_name, personalEntry.avatar_url, personalEntry.website_url, personalEntry.total_pins], [true, 'Personal Pinner', 'https://i.pinimg.com/avatars/p1.jpg', 'https://pinner.example.com', 180]);
    assert.equal(cacheWrites.some((w) => w.key === 'transient_429'), false, 'Transient 429 must NEVER be cached 30d');
    for (const blocked of ['personal_pinner', 'dead_shell_00', 'gone_410_handle', 'transient_429']) {
      assert.equal(finalExcludedHandles.includes(blocked), true, `${blocked} must be blocked from DB insert`);
    }
    assert.equal(finalExcludedHandles.includes('healthy_brand'), false);

    // Manual POST /api/creators rejects cached personal account with 422 PERSONAL_ACCOUNT_NOT_ELIGIBLE & 0 DB inserts
    const cachedPersonalSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/FROM trends_cache/i.test(q) && /filter_key = ANY/i.test(q)) return [{ filter_key: 'personal_pinner', payload: personalEntry }];
      return [];
    });
    const app = await createPooledTestApp({ sql: cachedPersonalSql });
    try {
      const res422 = await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(1), payload: JSON.stringify({ username: 'personal_pinner', add_to_watchlist: true }) });
      assert.deepEqual([res422.statusCode, res422.json().error], [422, 'PERSONAL_ACCOUNT_NOT_ELIGIBLE']);
      assert.equal(cachedPersonalSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);
    } finally {
      await app.close();
    }

    // Live trackCompetitor on personal account caches 30d & throws 422 (0 DB inserts)
    const liveCacheWrites = [];
    const liveTrackSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q)) { liveCacheWrites.push(unwrapJsonb(vals[2])); return []; }
      return [];
    });
    await assert.rejects(
      () => trackCompetitor(liveTrackSql, {
        username: 'live_personal', fetchLive: true,
        fetchUserResource: async () => ({ ok: true, account_type: 'personal', total_pins: 55, total_boards: 4, monthly_reach: 0, profile_views: 0 })
      }),
      (e) => e.status === 422 && e.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE'
    );
    assert.deepEqual([liveCacheWrites.length, liveTrackSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql))], [1, false]);
  });
});

describe('78.3 Non-Destructive Removed · 404 Tombstones, 200 OK Self-Healing & Sweep Exclusion', () => {
  it('tombstones existing creators on 404/410 with 0 deletes, immutable removed_at, 200 OK self-healing & background sweep exclusion', async () => {
    const tombstoneCalls = [];
    const mkS3 = (id, username) => ({ id, username, profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true });
    const sync410Sql = createMockSql((q, vals) => {
      if (/FOR NO KEY UPDATE/i.test(q)) return [mkS3(70, 'vanished_brand')];
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) return [{ id: 70, username: 'vanished_brand', monthly_reach: 80000, profile_views: 150000, metadata: {} }];
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
        tombstoneCalls.push({ q, ids: vals[3], stampIso: vals[0], base: unwrapJsonb(vals[2]) });
        return [{ id: 70, username: 'vanished_brand', removed_at: '2025-12-13T08:00:00.000Z' }];
      }
      return [];
    });
    const sync410 = await syncCompetitorProfile(sync410Sql, 'vanished_brand', '', {
      workspaceId: 1, fetchUserResource: async () => ({ ok: false, notFound: true, status: 410, httpStatus: 410 })
    });
    assert.deepEqual([sync410.is_removed_404, sync410.http_status, sync410.deleted, sync410.pruned], [true, 410, false, false]);
    assert.equal(sync410Sql.calls.some((c) => /^\s*DELETE\b/i.test(c.sql)), false, '404/410 tombstone must execute ZERO deletes');
    assert.deepEqual([tombstoneCalls[0].base.http_status, tombstoneCalls[0].base.profile_status, tombstoneCalls[0].base.removed_at], [410, undefined, undefined]);
    assert.match(tombstoneCalls[0].q, /deleted_at\s*=\s*COALESCE\(cp\.deleted_at,/i);
    assert.match(tombstoneCalls[0].q, /delta_reach_24h\s*=\s*0/i);

    // syncCompetitorPins tombstones on 404 activity pins without deleting
    const pin404Sql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ ...mkS3(71, 'pin_gone_brand'), monthly_reach: 40000, profile_views: 90000, metadata: {} }];
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) return [{ id: 71, username: 'pin_gone_brand', removed_at: vals[0] }];
      return [];
    });
    const pinRes = await creatorIngestMod.syncCompetitorPins(pin404Sql, 71, 'pin_gone_brand', { fetchActivityPinsFn: async () => ({ ok: false, status: 404, notFound: true, pins: [] }) });
    assert.deepEqual([pinRes.is_removed_404, pinRes.deleted, pin404Sql.calls.some((c) => /^\s*DELETE\b/i.test(c.sql))], [true, false, false]);

    // Phase 1A pulse tombstones 404 without routing into dead-shell prune
    const [phase1aTombIds, phase1aPruneIds] = [[], []];
    const phase1aSql = createMockSql((q, vals) => {
      if (/FOR NO KEY UPDATE/i.test(q)) return (vals.find((v) => Array.isArray(v)) || []).map((id) => mkS3(id, `c_${id}`));
      if (/UPDATE competitor_profiles AS cp/i.test(q) && /profile_status\s*=\s*'removed_404'/i.test(q)) {
        const ids = vals.find((v) => Array.isArray(v)) || [];
        phase1aTombIds.push(...ids);
        return ids.map((id) => ({ id, username: `c_${id}`, removed_at: '2025-12-13T08:00:00.000Z' }));
      }
      return [];
    });
    const p1a = await runPhase1ABatchPulse(
      phase1aSql,
      [{ id: 301, username: 'gone_404', monthly_reach: 50000, profile_views: 90000 }, { id: 302, username: 'dead_00', monthly_reach: 0, profile_views: 0 }],
      {
        skipJitter: true,
        fetchUserResourceFn: async (u) => (u === 'gone_404' ? { ok: false, notFound: true, status: 404, httpStatus: 404 } : { ok: true, monthly_reach: 0, profile_views: 0 }),
        flushProfilesFn: async () => {},
        pruneDeadZeroOneCreatorsFn: async (_s, opts) => { phase1aPruneIds.push(...(opts.competitorIds || [])); return { deleted_count: 1, deleted_ids: [302], protected_ids: [] }; }
      }
    );
    assert.deepEqual([phase1aTombIds, phase1aPruneIds, p1a.tombstonedCount], [[301], [302], 1]);

    // Automatic 200 OK self-healing on a removed_404 creator
    let healedMetaPatch = null;
    let healedInsertSql = '';
    const healSql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
        return [{ id: 70, username: 'vanished_brand', profile_status: 'removed_404', deleted_at: '2025-12-10T00:00:00.000Z', monthly_reach: 80000, profile_views: 150000, total_pins: 200, total_boards: 8, metadata: { http_status: 404 } }];
      }
      if (/INSERT INTO competitor_profiles/i.test(q) && /ON CONFLICT/i.test(q)) {
        healedInsertSql = q;
        healedMetaPatch = vals.map(unwrapJsonb).find((v) => v && typeof v === 'object' && 'http_status' in v) || null;
        return [{ id: 70, username: 'vanished_brand', profile_status: 'active', deleted_at: null, last_pin_at: '2025-12-13T07:00:00.000Z', monthly_reach: 95000, profile_views: 175000, metadata: healedMetaPatch }];
      }
      return [];
    });
    const healed = await syncCompetitorProfile(healSql, 'vanished_brand', '', {
      workspaceId: 1, skipBoardsMetadata: true,
      fetchUserResource: async () => ({ ok: true, httpStatus: 200, account_type: 'business', is_partner: true, monthly_reach: 95000, profile_views: 175000, total_pins: 210, total_boards: 8, follower_count: 5000, last_pin_save_time: '2025-12-13T07:00:00.000Z' })
    });
    assert.deepEqual([healed.id, healed.profile_status, healed.deleted_at, healed.last_pin_at, healedMetaPatch?.http_status], [70, 'active', null, '2025-12-13T07:00:00.000Z', 200]);
    assert.match(healedInsertSql, /profile_status\s*=\s*'active'[\s\S]*deleted_at\s*=\s*NULL/i);
    assert.deepEqual([typeof healedMetaPatch?.restored_at, healedMetaPatch?.profile_status, healedMetaPatch?.removed_at], ['string', undefined, undefined]);
    assert.ok(healSql.calls.some((c) => /DELETE FROM trends_cache/i.test(c.sql)));

    // 20h due probes, 20-worker slices, and creator-fleet dispatch exclude removed_404 tombstones
    const dueSql = createMockSql(() => []);
    await dueSql`SELECT 1 WHERE ${buildCreatorProfileDueWhereSql(dueSql)};`;
    assert.match(dueSql.calls[0].sql, /removed_404/i);
    assert.equal(dueSql.calls[0].values.includes(CREATOR_NON_BUSINESS_CACHE_KIND), true);

    const sliceSql = createMockSql(() => []);
    await resolveAssignedAccountIds(sliceSql, { workspaceIdInput: 1, workerIndex: 0, workerTotal: 4, hasExplicitAccountIdsEnv: false });
    assert.ok(sliceSql.calls.some((c) => /removed_404/i.test(c.sql) && /fci\.is_active = TRUE/i.test(c.sql)));

    const dispatchSql = createMockSql(() => []);
    await queryActiveCreatorsForDispatch(dispatchSql, { workspaceId: 1 });
    assert.ok(dispatchSql.calls.some((c) => /removed_404/i.test(c.sql) && /fci\.is_active = TRUE/i.test(c.sql)));

    const goneSql = createMockSql((q) => {
      if (/FOR NO KEY UPDATE/i.test(q)) return [{ id: 80, username: 'gone80', profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }];
      return /UPDATE competitor_profiles AS cp/i.test(q) ? [{ id: 80, username: 'gone80', removed_at: '2026-12-29T00:00:00.000Z' }] : [];
    });
    assert.equal((await markCompetitorRemoved404(goneSql, { competitorIds: [80], httpStatus: 410 })).tombstoned_count, 1);
    const pGone = await pruneDeadZeroOneCreators(goneSql, { competitorIds: [80], deadReason: 'gone' });
    assert.deepEqual([pGone.deleted_count, pGone.removed_404], [0, true]);
  });
});

describe('78.4 Multi-Workspace Soft-Unlink, Dismissal Memory, Zero SSR Bloat & Active Membership', () => {
  it('writes typed taxonomy columns on updateWorkspaceSettings with 0 extraction_targets SQL and 0 dismissed_creator_handles bytes in GET /api/workspaces/settings', async () => {
    let storedTaxDays = 14;
    let storedTaxIncRel = false;
    const settingsSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return WORKSPACES;
      if (/SELECT[\s\S]*FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, max_pin_age_days: 30, min_repin_count: 1500, default_serp_top_n: 25, taxonomy_refresh_days: storedTaxDays, taxonomy_scope_include_related: storedTaxIncRel, pin_graph_rules: {} }];
      if (/INSERT INTO workspace_settings/i.test(q)) {
        assert.equal(/\bextraction_targets\b/i.test(q), false, 'updateWorkspaceSettings must not write retired extraction_targets column');
        storedTaxDays = Number(vals[7]);
        storedTaxIncRel = Boolean(vals[8]);
        return [{ workspace_id: 1, max_pin_age_days: 45, min_repin_count: 1500, default_serp_top_n: 25, taxonomy_refresh_days: storedTaxDays, taxonomy_scope_include_related: storedTaxIncRel, pin_graph_rules: {} }];
      }
      return [];
    });

    const updated = await updateWorkspaceSettings(settingsSql, 1, { max_pin_age_days: 45 });
    const fetched = await getWorkspaceSettings(settingsSql, 1);
    assert.deepEqual([updated.taxonomy_refresh_days, updated.taxonomy_scope_include_related, 'extraction_targets' in updated], [14, false, false]);
    assert.deepEqual([fetched.taxonomy_refresh_days, fetched.taxonomy_scope_include_related, 'extraction_targets' in fetched], [14, false, false]);

    const app = await createPooledTestApp({ sql: settingsSql });
    try {
      const apiRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: WS_HEADERS(1) });
      assert.deepEqual([apiRes.statusCode, apiRes.body.includes('dismissed_creator_handles'), apiRes.body.includes('extraction_targets')], [200, false, false]);
    } finally {
      await app.close();
    }
  });

  it('soft-unlinks WS-A while keeping WS-B active, preserves watchlist by default, reaps only at 0 owners, reactivates on + Track Creator, and enforces active SQL predicates', async () => {
    const state = {
      creators: [{ id: 90, username: 'shared_brand' }],
      fci: [{ id: 1, folder_id: 10, workspace_id: 1, competitor_id: 90, is_active: true }, { id: 2, folder_id: 20, workspace_id: 2, competitor_id: 90, is_active: true }],
      watchlist: [{ id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'shared_brand' }],
      wctp: [{ workspace_id: 1, competitor_id: 90, pin_id: '900000000100', is_active: true }, { workspace_id: 2, competitor_id: 90, pin_id: '900000000100', is_active: true }],
      dismissed: { 1: [], 2: [] }
    };
    const sql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) return [{ id: Number(vals[0]), workspace_id: Number(vals[1]), name: `F${vals[0]}`, metadata: {} }];
      if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
        const wid = Number(vals[vals.length - 1]);
        const activeWids = new Set([...state.fci.filter((x) => x.competitor_id === 90 && x.is_active).map((x) => x.workspace_id), ...state.watchlist.filter((w) => w.entity_key === 'shared_brand').map((w) => w.workspace_id)]);
        return [{ id: 90, username: 'shared_brand', owned: activeWids.has(wid), other_workspace_count: [...activeWids].filter((w) => w !== wid).length, has_full_sweep: true }];
      }
      if (/SELECT (?:id, )?username FROM competitor_profiles/i.test(q)) return state.creators.filter((c) => c.id === 90);
      if (/UPDATE folder_competitor_items[\s\S]*SET is_active = FALSE/i.test(q)) {
        const wid = /FROM keyword_folders/i.test(q) ? Number(vals[0]) : Number(vals[1]);
        const updated = [];
        for (const x of state.fci) if (x.workspace_id === wid && x.competitor_id === 90 && x.is_active) { x.is_active = false; updated.push({ id: x.id, folder_id: x.folder_id, competitor_id: 90 }); }
        return updated;
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) {
        const [fid, wid, cid] = [Number(vals[0]), Number(vals[1]), Number(vals[2])];
        const row = state.fci.find((x) => x.folder_id === fid && x.competitor_id === cid);
        if (row) row.is_active = true;
        else state.fci.push({ id: 99, folder_id: fid, workspace_id: wid, competitor_id: cid, is_active: true });
        return [{ folder_id: fid, workspace_id: wid, competitor_id: cid, is_active: true }];
      }
      if (/DELETE FROM workspace_watchlist/i.test(q)) {
        const wid = Number(vals[0]);
        const removed = state.watchlist.filter((w) => w.workspace_id === wid);
        state.watchlist = state.watchlist.filter((w) => w.workspace_id !== wid);
        return removed;
      }
      if (/AS has_active_folder[\s\S]*AS has_watchlist/i.test(q)) {
        const wid = Number(vals[0]);
        return [{ has_active_folder: state.fci.some((x) => x.workspace_id === wid && x.competitor_id === 90 && x.is_active), has_watchlist: state.watchlist.some((w) => w.workspace_id === wid && w.entity_key === 'shared_brand') }];
      }
      if (/UPDATE workspace_creator_tracked_pins[\s\S]*SET is_active = FALSE/i.test(q)) {
        for (const t of state.wctp) if (t.workspace_id === Number(vals[0]) && t.competitor_id === 90) t.is_active = false;
        return [];
      }
      if (/INSERT INTO workspace_dismissed_creators/i.test(q)) {
        const wid = Number(vals[0]);
        const uname = String(/VALUES\s*\(\s*\$1\s*,\s*NULL\s*,\s*\$2\s*\)/i.test(q) ? vals[1] : vals[2]);
        if (!state.dismissed[wid].includes(uname)) state.dismissed[wid].push(uname);
        return [];
      }
      if (/DELETE FROM workspace_dismissed_creators/i.test(q)) {
        state.dismissed[Number(vals[0])] = state.dismissed[Number(vals[0])].filter((u) => u !== String(vals[1]));
        return [];
      }
      if (/SELECT cp\.id[\s\S]*FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(q)) {
        const hasAny = state.fci.some((x) => x.competitor_id === 90 && x.is_active) || state.watchlist.some((w) => w.entity_key === 'shared_brand') || state.wctp.some((t) => t.competitor_id === 90 && t.is_active);
        return hasAny ? [] : [{ id: 90 }];
      }
      if (/DELETE FROM competitor_profiles WHERE id = ANY/i.test(q)) { state.creators = state.creators.filter((c) => !vals[0].includes(c.id)); return []; }
      return [];
    });

    const delA = await deleteCompetitor(sql, 90, { workspaceId: 1 });
    assert.deepEqual([delA.purged, delA.removed_from_watchlist, state.fci[0].is_active, state.fci[1].is_active, state.watchlist.length, state.creators.length], [false, false, false, true, 1, 1]);
    assert.deepEqual(state.dismissed[1], ['shared_brand']);

    await linkCreatorToFolder(sql, 10, 90, { workspaceId: 1 });
    assert.deepEqual([state.fci[0].is_active, state.dismissed[1]], [true, []]);

    await deleteCompetitor(sql, 90, { workspaceId: 1, remove_from_watchlist: true });
    assert.deepEqual([state.watchlist.length, state.wctp[0].is_active, state.wctp[1].is_active, state.creators.length], [0, false, true, 1]);

    await unlinkCreatorFromFolder(sql, 20, 90, { workspaceId: 2 });
    assert.deepEqual([state.wctp[1].is_active, state.creators.length], [false, 0]);
    assert.equal(sql.calls.some((c) => /source_folder_id/i.test(c.sql)), false, 'unlinkCreatorFromFolder must never reference retired competitor_profiles.source_folder_id');

    const reapSql = createMockSql(() => []);
    await reapOrphanedCreatorsAfterUnlink(reapSql, [90], 2);
    assert.ok(reapSql.calls.some((c) => /fci\.is_active = TRUE/i.test(c.sql) && /wctp\.is_active = TRUE/i.test(c.sql)));

    const ownFrag = String(workspaceOwnsCreatorSql(null, 1, 'cp'));
    assert.match(ownFrag, /fci_own\.is_active = TRUE/i);
    assert.match(ownFrag, /ww_own\.entity_type = 'creator'/i);
    assert.doesNotMatch(ownFrag, /wctp_own|fci_w/i);

    const acSql = createMockSql(() => []);
    await queryAutocompleteCreators(acSql, { wid: 1, norm: { matchPattern: '%chef%', prefixPattern: 'chef%' }, lim: 10 });
    assert.match(acSql.calls[0].sql, /fci_own\.is_active = TRUE/i);
    assert.match(acSql.calls[0].sql, /removed_404/i);

    const [flSql, wlFmtSql, auxSql, domPinSql, upgSql] = Array.from({ length: 5 }, () => createMockSql(() => []));
    await listFoldersLite(flSql, { workspaceId: 1 });
    assert.ok(flSql.calls.some((c) => /fci\.is_active = TRUE/i.test(c.sql)));
    await queryWatchlistCampaignMaps(wlFmtSql, 1, [{ entity_type: 'creator', entity_key: 'shared_brand' }]);
    assert.ok(wlFmtSql.calls.some((c) => /FROM folder_competitor_items fci/i.test(c.sql) && /fci\.is_active = TRUE/i.test(c.sql)));
    await queryFolderOverviewAuxCounts(auxSql, 10, 1);
    assert.ok(auxSql.calls.some((c) => /fci\.is_active = TRUE/i.test(c.sql) && /profile_status/i.test(c.sql)));
    await domPinSql`WITH ${buildWorkspaceAdmittedPinsCtesSql(domPinSql, 1)} SELECT 1;`;
    assert.match(domPinSql.calls[0].sql, /ws_owned_creators AS \([\s\S]*fci\.is_active = TRUE/i);
    await assertFullSweepOrUpgrade(upgSql, {
      ownedTargets: [{ id: 90, username: 'c_id', hasFullSweep: false, isWatchlisted: false }, { id: null, username: 'c_uname', hasFullSweep: false, isWatchlisted: false }],
      body: { upgrade_to_full_sweep: true }, workspaceId: 1, crawlMode: 'sharded_boards', dryRun: false
    });
    assert.ok(upgSql.calls.some((c) => /UPDATE folder_competitor_items\b/i.test(c.sql) && /AND is_active = TRUE/i.test(c.sql)));
    assert.ok(upgSql.calls.some((c) => /UPDATE folder_competitor_items fci/i.test(c.sql) && /fci\.is_active = TRUE/i.test(c.sql)));

    // Watchlist upsert blocks cached Personal Accounts (422) & not_found (404) with 0 DB inserts
    const wlGuardSql = createMockSql((q, vals) => {
      if (/FROM trends_cache/i.test(q) && /filter_key = ANY/i.test(q)) {
        const key = (vals[2] || [])[0];
        if (key === 'personal_wl') return [{ filter_key: 'personal_wl', payload: { classification: 'personal', is_personal_account: true } }];
        if (key === 'gone_wl') return [{ filter_key: 'gone_wl', payload: { classification: 'not_found', is_personal_account: false } }];
      }
      return [];
    });
    await assert.rejects(() => upsertWatchlistItem(wlGuardSql, { workspaceId: 1, entityType: 'creator', entityKey: 'personal_wl' }), (e) => e.status === 422 && e.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE');
    await assert.rejects(() => upsertWatchlistItem(wlGuardSql, { workspaceId: 1, entityType: 'creator', entityKey: 'gone_wl' }), (e) => e.status === 404 && e.code === 'CREATOR_NOT_FOUND');
    assert.equal(wlGuardSql.calls.some((c) => /INSERT INTO (?:workspace_watchlist|competitor_profiles)/i.test(c.sql)), false);
  });
});

describe('78.5 Creators Directory Completeness & creator-fast-refresh.mjs Retirement', () => {
  it('returns campaign badges, verified-domain SSOT (@amazon rejected), has_domain_dossier, removed_404 & ceiling flags, and retires creator-fast-refresh', async () => {
    const dirSql = createMockSql((q) => {
      if (/FROM competitor_profiles cp/i.test(q)) {
        return [
          {
            id: 1, username: 'amazon', display_name: 'Amazon', website_url: 'https://www.amazon.com',
            metadata: { domain_verified: true, is_verified_merchant: true },
            campaigns: [{ folder_id: 10, name: 'Shopping &amp; Deals', tracking_mode: 'metrics_only', source: 'serp_auto' }],
            monthly_reach: 10000001, delta_reach_24h: 500000, reach_delta_7d: 900000,
            profile_views: 10000001, delta_views_24h: 200000, views_delta_7d: 300000,
            total_pins: 5000, total_boards: 40, follower_count: 2000000, profile_status: 'active', is_watchlisted: false
          },
          {
            id: 2, username: 'unverified_blogger', display_name: 'My Blog', website_url: 'https://unverifiedblog.example.com',
            metadata: { domain_verified: false, is_verified_merchant: false },
            campaigns: [{ folder_id: 11, name: 'Recipes', tracking_mode: 'full_sweep', source: 'manual' }],
            monthly_reach: 45000, delta_reach_24h: 1200, profile_views: 90000, delta_views_24h: 2400,
            total_pins: 180, total_boards: 12, follower_count: 3400, profile_status: 'active', is_watchlisted: true
          },
          {
            id: 3, username: 'verified_kitchen', display_name: 'Verified Kitchen', website_url: 'https://verifiedkitchen.example.com',
            metadata: { domain_verified: true, is_verified_merchant: false },
            campaigns: [{ folder_id: 11, name: 'Recipes', tracking_mode: 'metrics_only', source: 'serp_auto' }],
            monthly_reach: 62000, delta_reach_24h: 0, profile_views: 110000, delta_views_24h: 0,
            total_pins: 240, total_boards: 9, follower_count: 5100, profile_status: 'removed_404',
            deleted_at: '2025-12-11T10:00:00.000Z', last_pin_at: '2025-12-01T14:30:00.000Z', is_watchlisted: false
          }
        ];
      }
      if (/cache_kind = 'ws_domain_owners'/i.test(q)) return [{ payload: { by_creator: { verified_kitchen: ['verifiedkitchen.example.com'] } } }];
      if (/FROM (?:candidates c[\s\S]*JOIN owned o|eligible_domains)/i.test(q)) return [{ domain: 'verifiedkitchen.example.com' }];
      return [];
    });

    const rows = await listCompetitors(dirSql, { workspaceId: 1 });
    assert.equal(rows.length, 3);

    const amz = rows.find((r) => r.username === 'amazon');
    assert.deepEqual(amz.campaigns, [{ folder_id: 10, name: 'Shopping & Deals', tracking_mode: 'metrics_only', source: 'serp_auto' }]);
    assert.deepEqual([amz.verified_domain, amz.is_bio_shared_host, amz.is_verified_merchant, amz.at_reach_cap, amz.at_views_cap, amz.delta_reach_24h, amz.delta_views_24h], [false, true, true, true, true, 0, 0]);

    const unv = rows.find((r) => r.username === 'unverified_blogger');
    assert.deepEqual([unv.verified_domain, unv.bio_domain, unv.is_bio_domain_verified, unv.has_domain_dossier, unv.is_removed_404], [false, 'unverifiedblog.example.com', false, false, false]);

    const vk = rows.find((r) => r.username === 'verified_kitchen');
    assert.deepEqual([vk.verified_domain, vk.primary_verified_domain, vk.is_bio_domain_verified, vk.has_domain_dossier, vk.is_removed_404, vk.removed_at, vk.last_pin_at], [true, 'verifiedkitchen.example.com', true, true, true, '2025-12-11T10:00:00.000Z', '2025-12-01T14:30:00.000Z']);

    assert.equal('fastRefreshCompetitorArchivedPins' in creatorIngestMod, false, 'creator-ingest must no longer export fastRefreshCompetitorArchivedPins');
  });
});
