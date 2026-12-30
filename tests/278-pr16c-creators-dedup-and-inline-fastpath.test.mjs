/**
 * tests/278-pr16c-creators-dedup-and-inline-fastpath.test.mjs
 *
 * PR-16C Lane C Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  1. L2 Creator Profile & SSR Board Parser Deduplication (`creators-profile-parser.mjs`,
 *     `creators.mjs`, `creators-ssr.mjs`): bit-for-bit `UserResource` vs SSR parity.
 *  2. L4 Unified Creator Metric / Ceiling / Delta / 404 Self-Heal Builder
 *     (`src/modules/creators/creator-profile-metric-builder.mjs`): sync/metrics/pulse parity.
 *  3. Contract #1 `creatorPositiveTelemetrySql` consumption across all 4 creator SQL writers/readers.
 *  4. Contract #4 Stage 2 Inline Fast-Path (`<= 5` due creators, `ran_inline=true/false`,
 *     `task_count=0`, `matrix_tasks=[]`, inline worker + consolidation, fail-closed propagation).
 */

import path from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizePinterestCreatorProfilePayload,
  normalizeSsrBoardRecord
} from '../src/core/pinterest/creators-profile-parser.mjs';
import { fetchUserResource } from '../src/core/pinterest/creators.mjs';
import { fetchUserProfileUnauth, fetchBoardDetailUnauth } from '../src/core/pinterest/creators-ssr.mjs';
import {
  toCanonicalFleetProfileFields,
  computeCanonicalCreatorProfileMetrics,
  buildCreatorProfileMetricRecord
} from '../src/modules/creators/creator-profile-metric-builder.mjs';
import { computeCompetitorProfileMetrics } from '../src/modules/creators/competitors-profile-sync-helpers.mjs';
import {
  upsertTrackedCompetitorProfileSql,
  upsertSyncedCompetitorProfileSql
} from '../src/modules/creators/competitors-profile-upsert-sql.mjs';
import { buildAliveCreatorPredSql } from '../src/modules/creators/competitors-crud-helpers.mjs';
import {
  buildCreatorProfileMetricRecord as reExportedBuilder,
  upsertCreatorProfileMetricsBatch
} from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { flushCreatorProfilesChunk } from '../scripts/lib/creator-velocity-profile-flush.mjs';
import { runCreatorFleetDispatch } from '../scripts/creator-fleet.mjs';
import { shouldRunCreatorInlineFastPath } from '../scripts/lib/creator-fleet-inline-fastpath.mjs';
import {
  createMockSql,
  readTempFileText,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

function parseKvLines(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

function makeCreatorFleetMockSql({ activeCount = 3, trackedPins = 10, fullSweepDue = 1, folderPaused = false, targetAccountRow = null } = {}) {
  const profiles = Array.from({ length: activeCount }, (_, i) => ({
    id: i + 1, username: `due_creator_${i + 1}`, sweep_mode: i < fullSweepDue ? 'full_sweep' : 'metrics_only', last_synced_at: null
  }));
  return createMockSql((q, vals) => {
    if (/FROM keyword_folders\s+WHERE id =/i.test(q)) {
      return [{ id: Number(vals[0] || 7), name: 'Camp 7', serp_crawl_enabled: !folderPaused, newborn_crawl_enabled: !folderPaused, velocity_tracking_enabled: !folderPaused }];
    }
    if (/FROM public\.workspace_creator_tracked_pins/i.test(q)) return [{ active_tracked_pins: trackedPins }];
    if (/AS full_sweep_due_creators/i.test(q)) return [{ active_watchlist_creators: activeCount, paused_watchlist_creators: 0, full_sweep_due_creators: fullSweepDue }];
    if (/AS campaign_full_sweep_due/i.test(q)) return [{ campaign_full_sweep_due: 0 }];
    if (/AS sweep_mode/i.test(q) && /FROM competitor_profiles cp/i.test(q)) return profiles;
    if (/FROM competitor_profiles\s+WHERE username =/i.test(q)) {
      const uname = String(vals[0] || 'single_chef');
      return [targetAccountRow ? { ...targetAccountRow, username: uname } : { id: 700 + uname.length, username: uname, display_name: uname, monthly_reach: 120000, profile_views: 250000, total_pins: 180, profile_status: 'active' }];
    }
    if (/WITH winners_agg AS/i.test(q)) {
      return profiles.map((p) => ({
        id: p.id, username: p.username, display_name: p.username, impressions: 120000, views_delta_7d: 5000,
        total_audience: 80000, reach_delta_7d: 2000, total_pins: 150, total_boards: 6, follower_count: 4200,
        last_synced_at: '2026-12-20T00:00:00Z', qualified_winners: 3, catalog_pins: 120
      }));
    }
    return [];
  });
}

describe('278.1 L2 Creator Profile & SSR Board Parser Deduplication', () => {
  it('achieves bit-for-bit parity between UserResource, SSR profile extraction, and shared normalizers', async () => {
    const rawUser = {
      id: '9876543210',
      username: 'Artisan_Chef',
      full_name: 'Artisan &amp; Rustic Chef',
      image_xlarge_url: 'https://i.pinimg.com/avatars/chef_xl.jpg',
      about: 'Sourdough &amp; Pasta &lt;3',
      website_url: 'https://artisanchef.example.com/recipes',
      profile_views: '10M+',
      profile_reach: 33_057_918,
      follower_count: 42_500,
      following_count: 115,
      pin_count: 1_240,
      board_count: 18,
      created_at: '2020-04-12T00:00:00Z',
      last_pin_save_time: 'Mon, 01 Dec 2025 14:30:00 +0000',
      group_board_count: 2,
      domain_verified: true,
      is_verified_merchant: false,
      is_partner: true,
      has_catalog: true,
      video_pin_count: 34,
      story_pin_count: 12
    };
    const rawBoard = {
      id: '44556677',
      name: 'Autumn &amp; Winter Soups',
      url: '/artisan_chef/autumn-winter-soups/',
      pin_count: 10_000_000,
      follower_count: 9_200,
      created_at: '2022-09-15T10:20:00Z',
      section_count: 4,
      image_cover_hd_url: 'https://i.pinimg.com/covers/soups_hd.jpg',
      description: 'Cozy &amp; warm bowls',
      board_vase: [{ name: 'Soups &amp; Stews', id: 'v1' }]
    };

    const directProfile = normalizePinterestCreatorProfilePayload(rawUser, 'artisan_chef');
    const ssrHtml = `<script id="__PWS_INITIAL_PROPS__" type="application/json">${JSON.stringify({
      initialReduxState: {
        users: { u1: rawUser },
        boards: { b1: rawBoard }
      }
    })}</script>`;

    await withMockedGlobalFetch(async (url) => {
      const u = String(url || '');
      if (u.includes('UserResource')) {
        return new Response(
          JSON.stringify({ resource_response: { status: 'success', data: rawUser } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(ssrHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }, async () => {
      const xhrRes = await fetchUserResource('@Artisan_Chef', '', { circuitBreaker: null });
      const ssrRes = await fetchUserProfileUnauth('@Artisan_Chef', { circuitBreaker: null });
      const { initial_boards: initialBoards, ...ssrProfileOnly } = ssrRes;

      assert.deepEqual(xhrRes, directProfile, 'UserResource must match normalizePinterestCreatorProfilePayload bit-for-bit');
      assert.deepEqual(ssrProfileOnly, xhrRes, 'SSR profile fields must match UserResource bit-for-bit');
      assert.equal(xhrRes.profile_views, 10_000_001);
      assert.equal(xhrRes.monthly_reach, 33_057_918);
      assert.equal(xhrRes.display_name, 'Artisan & Rustic Chef');
      assert.equal(xhrRes.last_pin_save_time, '2025-12-01T14:30:00.000Z');
      assert.equal(initialBoards.length, 1);
      assert.deepEqual(initialBoards[0], normalizeSsrBoardRecord(rawBoard, { decodeText: true }));
      assert.equal('slug' in initialBoards[0], false);
      assert.equal(initialBoards[0].pin_count, 10_000_001);

      const boardDetail = await fetchBoardDetailUnauth('artisan_chef', 'autumn-winter-soups', { circuitBreaker: null });
      assert.deepEqual(
        boardDetail,
        { ok: true, ...normalizeSsrBoardRecord(rawBoard, { cleanUser: 'artisan_chef', cleanSlug: 'autumn-winter-soups', decodeText: true, includeSlug: true }) }
      );
      assert.equal(boardDetail.slug, 'autumn-winter-soups');
    });

    // fallbackBoardCount when board_count/total_boards absent + rawText/fallback URL in normalizeSsrBoardRecord
    const { board_count: _bc, ...userWithoutBoards } = rawUser;
    assert.equal(normalizePinterestCreatorProfilePayload(userWithoutBoards, 'artisan_chef', { fallbackBoardCount: 3 }).total_boards, 3);
    assert.equal(normalizePinterestCreatorProfilePayload(userWithoutBoards, 'artisan_chef').total_boards, 0);

    const rawFallbackBoard = normalizeSsrBoardRecord(
      { id: '99', name: 'Raw &amp; Keep', url: '', description: 'A &amp; B', pin_count: 5 },
      { cleanUser: 'artisan_chef', cleanSlug: 'raw-keep', decodeText: false, includeSlug: true }
    );
    assert.deepEqual(
      [rawFallbackBoard.name, rawFallbackBoard.description, rawFallbackBoard.slug, rawFallbackBoard.url],
      ['Raw &amp; Keep', 'A &amp; B', 'raw-keep', 'https://www.pinterest.com/artisan_chef/raw-keep/']
    );
  });
});

describe('278.2 L4 Unified Creator Metric / Ceiling / Delta / 404 Self-Heal Builder', () => {
  it('enforces single SSOT parity across computeCanonicalCreatorProfileMetrics, computeCompetitorProfileMetrics & buildCreatorProfileMetricRecord', () => {
    assert.strictEqual(reExportedBuilder, buildCreatorProfileMetricRecord, 'creator-profile-metrics-queries must re-export L4 SSOT builder directly');

    const existing = {
      username: 'Mega_Chef',
      monthly_reach: 14_000_000,
      profile_views: 20_000_000,
      total_pins: 500,
      total_boards: 20,
      follower_count: 30_000,
      following_count: 80,
      profile_status: 'removed_404'
    };
    const res = {
      display_name: 'Mega &amp; Chef',
      avatar_url: 'https://i.pinimg.com/avatars/mega.jpg',
      bio: 'Daily &amp; Fresh',
      website_url: 'https://megachef.example.com',
      monthly_reach: 10_000_000,
      profile_views: 22_000_000,
      total_pins: 490,
      total_boards: 18,
      follower_count: 31_000,
      following_count: 75,
      last_pin_save_time: 'Tue, 02 Dec 2025 13:21:57 +0000',
      domain_verified: true
    };
    const hist = {
      prior24h: { monthly_reach: 13_500_000, profile_views: 21_000_000, total_pins: 480, total_boards: 19 },
      baseline3d: { monthly_reach: 12_000_000, profile_views: 19_500_000, total_pins: 470, total_boards: 18 },
      baseline7d: { monthly_reach: 11_000_000, profile_views: 18_000_000, total_pins: 450, total_boards: 17 }
    };

    const syncOut = computeCompetitorProfileMetrics({
      res, rawReach: 10_000_000, rawViews: 22_000_000, existingProfile: existing,
      cleanUsername: 'mega_chef', ...hist
    });
    const canonicalOut = computeCanonicalCreatorProfileMetrics({
      res, rawReach: 10_000_000, rawViews: 22_000_000, existingProfile: existing,
      cleanUsername: 'mega_chef', ...hist, mode: 'sync'
    });
    const metricsBuilt = buildCreatorProfileMetricRecord(existing, res, hist, { mode: 'metrics' });
    const pulseBuilt = buildCreatorProfileMetricRecord(existing, res, hist, { mode: 'pulse' });

    // Strip volatile restored_at timestamp before exact equality comparison
    const stripRestoredAt = (m) => ({ ...m, metaUpdate: { ...m.metaUpdate, restored_at: 'FIXED' } });
    assert.deepEqual(stripRestoredAt(syncOut), stripRestoredAt(canonicalOut));

    assert.equal(metricsBuilt.dead, false);
    assert.equal(metricsBuilt.ceilingSuppressed, true);
    assert.deepEqual(
      [metricsBuilt.record.monthly_reach, metricsBuilt.record.profile_views, metricsBuilt.record.delta_reach_24h, metricsBuilt.record.delta_reach_3d, metricsBuilt.record.delta_views_24h, metricsBuilt.record.delta_views_3d],
      [syncOut.monthlyReach, syncOut.profileViews, 0, 0, 1_000_000, 2_500_000]
    );
    assert.equal(metricsBuilt.record.meta_update.http_status, 200);
    assert.equal(typeof metricsBuilt.record.meta_update.restored_at, 'string');
    assert.equal(metricsBuilt.record.last_pin_at, '2025-12-02T13:21:57.000Z');
    assert.deepEqual([metricsBuilt.record.total_pins, metricsBuilt.record.total_boards, metricsBuilt.record.following_count], [490, 18, 75]);
    assert.deepEqual([pulseBuilt.record.total_pins, pulseBuilt.record.total_boards, pulseBuilt.record.following_count], [500, 20, 80]);

    // Dead (0,0)/(1,1) rejection + CHECK write-boundary field guard
    assert.deepEqual(buildCreatorProfileMetricRecord(existing, { monthly_reach: 1, profile_views: 1 }), { dead: true, deadReason: 'inactive' });
    assert.deepEqual(
      toCanonicalFleetProfileFields({
        profile_status: '3h ago',
        last_pin_at: '2099-05-01T00:00:00Z',
        meta_update: { profile_status: 'removed_404', removed_at: 'x', is_personal_account: true, last_pin_save_time: 'y', domain_verified: true }
      }),
      { profile_status: 'active', last_pin_at: null, meta_update: { domain_verified: true } }
    );
  });
});

describe('278.3 Contract #1 creatorPositiveTelemetrySql Wiring Across Creator SQL Modules', () => {
  it('emits canonical (0,0)/(1,1) positive telemetry fragments across CRUD, upsert, batch metrics, and Phase 1A flush', async () => {
    const aliveCp = String(buildAliveCreatorPredSql(null, 'cp'));
    const aliveBare = String(buildAliveCreatorPredSql(null, ''));
    assert.match(aliveCp, /cp\.last_synced_at IS NULL OR \(\(COALESCE\(cp\.monthly_reach, 0\) > 0 OR COALESCE\(cp\.profile_views, 0\) > 0\) AND NOT \(COALESCE\(cp\.monthly_reach, 0\) = 1 AND COALESCE\(cp\.profile_views, 0\) = 1\)\)/);
    assert.match(aliveBare, /competitor_profiles\.last_synced_at IS NULL OR \(\(COALESCE\(competitor_profiles\.monthly_reach, 0\) > 0 OR COALESCE\(competitor_profiles\.profile_views, 0\) > 0\) AND NOT \(COALESCE\(competitor_profiles\.monthly_reach, 0\) = 1 AND COALESCE\(competitor_profiles\.profile_views, 0\) = 1\)\)/);

    const trackSql = createMockSql(() => [{ id: 1, username: 't_u' }]);
    await upsertTrackedCompetitorProfileSql(trackSql, {
      cleanUsername: 't_u', insertDisplayName: 'T', explicitDisplayName: '',
      boundReach: 1000, boundViews: 2000, hasSyncedTelemetry: true,
      insertMetaPayload: {}, metaPatch: {}, forceTrackRefresh: false
    });
    assert.match(trackSql.calls[0].sql, /\(\(EXCLUDED\.monthly_reach > 0 OR EXCLUDED\.profile_views > 0\) AND NOT \(EXCLUDED\.monthly_reach = 1 AND EXCLUDED\.profile_views = 1\)\)/);

    const syncSql = createMockSql(() => [{ id: 2, username: 's_u' }]);
    await upsertSyncedCompetitorProfileSql(syncSql, {
      cleanUsername: 's_u', displayName: 'S', avatarUrl: null, decodedBio: null, decodedWebsite: null,
      monthlyReach: 1000, deltaReach24h: 0, reachDelta7d: 0, profileViews: 2000, deltaViews24h: 0, viewsDelta7d: 0,
      totalPins: 10, deltaPins24h: 0, pinsDelta7d: 0, totalBoards: 2, deltaBoards24h: 0, boardsDelta7d: 0,
      followers: 50, following: 5, metaUpdate: {}, forceRefresh: false
    });
    assert.match(syncSql.calls[0].sql, /\(\(EXCLUDED\.monthly_reach > 0 OR EXCLUDED\.profile_views > 0\) AND NOT \(EXCLUDED\.monthly_reach = 1 AND EXCLUDED\.profile_views = 1\)\)/);

    const batchSql = createMockSql((q) => (/INSERT INTO competitor_profiles/i.test(q) ? [{ id: 3, username: 'b_u', monthly_reach: 1000, profile_views: 2000, follower_count: 50, total_pins: 10, total_boards: 2, profile_status: 'active' }] : []));
    await upsertCreatorProfileMetricsBatch(batchSql, [{
      username: 'b_u', display_name: 'B', monthly_reach: 1000, delta_reach_24h: 0, reach_delta_7d: 0,
      profile_views: 2000, delta_views_24h: 0, views_delta_7d: 0, total_pins: 10, delta_pins_24h: 0, pins_delta_7d: 0,
      total_boards: 2, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 50, following_count: 5,
      profile_status: 'active', meta_update: {}
    }]);
    assert.match(batchSql.calls[0].sql, /\(\(EXCLUDED\.monthly_reach > 0 OR EXCLUDED\.profile_views > 0\) AND NOT \(EXCLUDED\.monthly_reach = 1 AND EXCLUDED\.profile_views = 1\)\)/);

    const flushSql = createMockSql(() => [{ id: 4 }]);
    await flushCreatorProfilesChunk(flushSql, [{
      competitor_id: 4, display_name: 'F', monthly_reach: 1000, delta_reach_24h: 0, reach_delta_7d: 0,
      profile_views: 2000, delta_views_24h: 0, views_delta_7d: 0, total_pins: 10, delta_pins_24h: 0, pins_delta_7d: 0,
      total_boards: 2, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 50, following_count: 5,
      profile_status: 'active', meta_update: {}
    }]);
    assert.match(flushSql.calls[0].sql, /\(\(COALESCE\(u\.monthly_reach, 0\) > 0 OR COALESCE\(u\.profile_views, 0\) > 0\) AND NOT \(COALESCE\(u\.monthly_reach, 0\) = 1 AND COALESCE\(u\.profile_views, 0\) = 1\)\)/);
  });
});

describe('278.4 Contract #4 Stage 2 Inline Fast-Path (<= 5 Due Creators) & $GITHUB_OUTPUT Parity', () => {
  it('enforces pure threshold boundaries in shouldRunCreatorInlineFastPath', () => {
    const base = { env: { CREATOR_INLINE_FASTPATH: 'true' }, creatorsCount: 5, activeTrackedPinsCount: 25, fullSweepDueCreators: 2, crawlMode: 'refresh', maxPages: 3 };
    assert.equal(shouldRunCreatorInlineFastPath(base), true);
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, env: {} }), false, 'Default OFF when CREATOR_INLINE_FASTPATH unset');
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, env: {}, runInlineWorkerFn: async () => ({}) }), true, 'Enabled when runInlineWorkerFn injected');
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, env: { CREATOR_INLINE_FASTPATH: 'false' }, runInlineWorkerFn: async () => ({}) }), false, 'Explicit false overrides injected worker');
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, creatorsCount: 0 }), false);
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, creatorsCount: 6 }), false);
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, activeTrackedPinsCount: 26 }), false);
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, fullSweepDueCreators: 3 }), false);
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, crawlMode: 'sharded_boards', maxPages: 4 }), false);
    assert.equal(shouldRunCreatorInlineFastPath({ ...base, crawlMode: 'pulse_only', maxPages: 1000 }), true);
  });

  it('runs <= 5 due creators inline (ran_inline=true, task_count=0, consolidation) vs > 5 sharded fan-out (ran_inline=false) and always emits ran_inline', async () => {
    await withTempSyntheticRepo('pae-pr16c-inline-', {}, async (tmpDir) => {
      // 1. Default unset CREATOR_INLINE_FASTPATH with 3 creators -> sharded (ran_inline=false, task_count=1)
      const outDefault = path.join(tmpDir, 'out-default.txt');
      const defRes = await runCreatorFleetDispatch({
        sql: makeCreatorFleetMockSql({ activeCount: 3, trackedPins: 10, fullSweepDue: 1 }),
        env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', GITHUB_OUTPUT: outDefault },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
      });
      assert.deepEqual([defRes.ranInline, defRes.taskCount, defRes.matrixTasks.length], [false, 1, 1]);
      const kvDef = parseKvLines(await readTempFileText(outDefault));
      assert.deepEqual([kvDef.mode, kvDef.task_count, kvDef.ran_inline], ['creator_sweep', '1', 'false']);

      // 2. CREATOR_INLINE_FASTPATH=true with 5 due creators (boundary) -> executes worker + consolidation inline
      const outInline = path.join(tmpDir, 'out-inline.txt');
      const sumInline = path.join(tmpDir, 'sum-inline.md');
      const workerCalls = [];
      let pruneCalls = 0;
      const inlineSql = makeCreatorFleetMockSql({ activeCount: 5, trackedPins: 25, fullSweepDue: 2 });
      const inlineRes = await runCreatorFleetDispatch({
        sql: inlineSql,
        env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '2', CRAWL_MODE: 'refresh', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outInline, GITHUB_STEP_SUMMARY: sumInline },
        pruneDeadZeroOneCreatorsFn: async () => { pruneCalls += 1; return { deleted_count: 0 }; },
        runInlineWorkerFn: async ({ env }) => {
          workerCalls.push({ mode: env.MODE, workspaceId: env.WORKSPACE_ID, accountIds: env.ACCOUNT_IDS, allAccountIds: env.ALL_ACCOUNT_IDS, workerIndex: env.WORKER_INDEX, workerTotal: env.WORKER_TOTAL, crawlMode: env.CRAWL_MODE, maxPages: env.MAX_PAGES });
          return { phase1aRes: { accountsProcessed: 5, flushedCount: 5 }, phase1bRes: { sweptCount: 2 } };
        }
      });
      assert.deepEqual([inlineRes.ranInline, inlineRes.taskCount, inlineRes.matrixTasks], [true, 0, []]);
      assert.equal(workerCalls.length, 1);
      assert.deepEqual(workerCalls[0], { mode: 'creator_sweep', workspaceId: '2', accountIds: '1,2,3,4,5', allAccountIds: '1,2,3,4,5', workerIndex: '0', workerTotal: '1', crawlMode: 'refresh', maxPages: '3' });
      assert.equal(pruneCalls, 2, 'Stage 0 pre-pass + inline Stage 2 consolidate must both run pruneDeadZeroOneCreators');
      assert.ok(inlineSql.calls.some((c) => /UPDATE competitor_history_snapshots chs/i.test(c.sql)), 'Inline consolidation must invoke healCreatorCeilings(sql, { includeSnapshots: true })');
      const kvInline = parseKvLines(await readTempFileText(outInline));
      assert.deepEqual(kvInline, { mode: 'creator_sweep', task_count: '0', matrix_tasks: '[]', ran_inline: 'true' });
      const sumText = await readTempFileText(sumInline);
      assert.match(sumText, /Creator Hub: Swarm Fleet Telemetry Report/);
      assert.match(sumText, /Stage 0 Inline Fast-Path/);

      // 3. > 5 due creators (6) with CREATOR_INLINE_FASTPATH=true -> sharded fan-out (ran_inline=false, worker NOT called)
      const outOver = path.join(tmpDir, 'out-over.txt');
      let overWorkerCalls = 0;
      const overRes = await runCreatorFleetDispatch({
        sql: makeCreatorFleetMockSql({ activeCount: 6, trackedPins: 5, fullSweepDue: 1 }),
        env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outOver },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }),
        runInlineWorkerFn: async () => { overWorkerCalls += 1; return {}; }
      });
      assert.deepEqual([overRes.ranInline, overRes.taskCount, overWorkerCalls], [false, 1, 0]);
      const kvOver = parseKvLines(await readTempFileText(outOver));
      assert.deepEqual([kvOver.task_count, kvOver.ran_inline], ['1', 'false']);

      // 4. Mode C pulse_only (3 handles) runs inline; Mode B sharded_boards (default maxPages=1000) stays sharded
      const outModeC = path.join(tmpDir, 'out-modec.txt');
      const modeCCalls = [];
      const modeCRes = await runCreatorFleetDispatch({
        sql: makeCreatorFleetMockSql({ activeCount: 0 }),
        env: { TARGET_ACCOUNT: 'alpha_c,beta_c,gamma_c', CRAWL_MODE: 'pulse_only', WORKSPACE_ID: '1', GITHUB_OUTPUT: outModeC },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }),
        runInlineWorkerFn: async ({ env }) => { modeCCalls.push(env.MODE); return { accountsProcessed: 3 }; }
      });
      assert.deepEqual([modeCRes.mode, modeCRes.ranInline, modeCRes.taskCount, modeCCalls], ['multi_account_batch', true, 0, ['multi_account_batch']]);
      assert.equal(parseKvLines(await readTempFileText(outModeC)).ran_inline, 'true');

      const outModeBFull = path.join(tmpDir, 'out-modeb-full.txt');
      let modeBWorkerCalls = 0;
      const modeBRes = await runCreatorFleetDispatch({
        sql: makeCreatorFleetMockSql({ activeCount: 0 }),
        env: { TARGET_ACCOUNT: 'heavy_brand', CRAWL_MODE: 'sharded_boards', WORKSPACE_ID: '1', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outModeBFull },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }),
        runInlineWorkerFn: async () => { modeBWorkerCalls += 1; return {}; }
      });
      assert.deepEqual([modeBRes.mode, modeBRes.ranInline, modeBRes.taskCount, modeBWorkerCalls], ['single_account_swarm', false, 5, 0]);
      assert.equal(parseKvLines(await readTempFileText(outModeBFull)).ran_inline, 'false');

      // 5. Paused folder & 0 active creators MUST emit ran_inline=false, task_count=0, matrix_tasks=[]
      const outPaused = path.join(tmpDir, 'out-paused.txt');
      const pausedRes = await runCreatorFleetDispatch({
        sql: makeCreatorFleetMockSql({ activeCount: 2, folderPaused: true }),
        env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', FOLDER_ID: '7', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outPaused },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
      });
      assert.deepEqual([pausedRes.paused, pausedRes.ranInline, pausedRes.taskCount], [true, false, 0]);
      assert.deepEqual(parseKvLines(await readTempFileText(outPaused)), {
        mode: 'creator_sweep', task_count: '0', matrix_tasks: '[]', ran_inline: 'false'
      });

      const outEmpty = path.join(tmpDir, 'out-empty.txt');
      const emptyRes = await runCreatorFleetDispatch({
        sql: makeCreatorFleetMockSql({ activeCount: 0, trackedPins: 0, fullSweepDue: 0 }),
        env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outEmpty },
        pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
      });
      assert.deepEqual([emptyRes.ranInline, emptyRes.taskCount], [false, 0]);
      assert.deepEqual(parseKvLines(await readTempFileText(outEmpty)), {
        mode: 'creator_sweep', task_count: '0', matrix_tasks: '[]', ran_inline: 'false'
      });

      // 6. Inline worker error fails closed (propagates error; never emits ran_inline=true)
      const outFail = path.join(tmpDir, 'out-fail.txt');
      await assert.rejects(
        () => runCreatorFleetDispatch({
          sql: makeCreatorFleetMockSql({ activeCount: 2, trackedPins: 2, fullSweepDue: 0 }),
          env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outFail },
          pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 }),
          runInlineWorkerFn: async () => { throw new Error('inline worker fatal failure'); }
        }),
        /inline worker fatal failure/
      );
      await assert.rejects(() => readTempFileText(outFail), 'Failed inline worker must not write ran_inline=true to GITHUB_OUTPUT');
      // 7. Default real runCreatorVelocityWorker path (no runInlineWorkerFn injected) with CREATOR_INLINE_FASTPATH=true
      const outReal = path.join(tmpDir, 'out-real.txt');
      const realSql = createMockSql((q) => {
        if (/FROM public\.workspace_creator_tracked_pins/i.test(q)) return [{ active_tracked_pins: 0 }];
        if (/AS full_sweep_due_creators/i.test(q)) return [{ active_watchlist_creators: 1, paused_watchlist_creators: 0, full_sweep_due_creators: 0 }];
        if (/AS campaign_full_sweep_due/i.test(q)) return [{ campaign_full_sweep_due: 0 }];
        if (/AS sweep_mode/i.test(q) && /FROM competitor_profiles cp/i.test(q)) return [{ id: 1, username: 'inline_real_chef', sweep_mode: 'metrics_only', last_synced_at: null }];
        if (/FROM competitor_profiles[\s\S]*WHERE id = ANY/i.test(q)) return [{ id: 1, username: 'inline_real_chef', monthly_reach: 40000, profile_views: 90000, total_pins: 80, total_boards: 4, profile_status: 'active', metadata: {} }];
        return [];
      });
      await withMockedGlobalFetch(
        async () => new Response(JSON.stringify({ resource_response: { status: 'success', data: { username: 'inline_real_chef', full_name: 'Inline Chef', is_partner: true, profile_reach: 45000, profile_views: 95000, pin_count: 85, board_count: 4 } } }), { status: 200, headers: { 'content-type': 'application/json' } }),
        async () => {
          const realRes = await runCreatorFleetDispatch({
            sql: realSql,
            env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1', CRAWL_MODE: 'pulse_only', CREATOR_INLINE_FASTPATH: 'true', GITHUB_OUTPUT: outReal },
            pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
          });
          assert.deepEqual([realRes.ranInline, realRes.taskCount, realRes.inlineWorkerResult?.phase1aRes?.accountsProcessed], [true, 0, 1]);
          assert.equal(parseKvLines(await readTempFileText(outReal)).ran_inline, 'true');
        }
      );
    });
  });
});
