/**
 * tests/07-creators-watchlist.test.mjs
 *
 * Pure behavioral suite for Phase 4A Creator Hub, Account Studio, Weekly Board Intelligence,
 * Immediate Zero-Tolerance 0/0 & 1/1 Dead-Account Purge & Ingest Gate, 250x Incremental 7d
 * Fast-Sync, `workspace_creator_tracked_pins` (auto-enroll, bulk IDs & server-side filter),
 * Top Destination URLs (+ drilldown & post-LIMIT LATERAL ranked_keywords), non-blocking
 * 202 Accepted Full Sweep, retired legacy routes (404), and tenant IDOR isolation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  pruneDeadZeroOneCreators,
  addCompetitorSeeds,
  syncCompetitorProfile,
  trackCompetitor,
  getCompetitorsOverview,
  listCompetitors
} from '../src/modules/creators/competitors-crud.mjs';
import {
  deriveBrandPreviewAlias,
  computePinStage,
  getCompetitorDetail,
  getTopDestinationUrls,
  getTopDestinationUrlPins,
  listCompetitorAccountPins,
  auditSweepCompetitor,
  quickPulseCreator,
  deepHarvestCreator
} from '../src/modules/creators/creator-analytics.mjs';
import { syncCompetitorPins } from '../src/modules/creators/creator-ingest.mjs';
import {
  getCompetitorBoards,
  getOrSyncBoardDetail,
  syncCompetitorBoards,
  syncCompetitorBoardPins,
  syncAllCompetitorBoardPins,
  recomputeBoardTotalsAndGains
} from '../src/modules/creators/boards-service.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds,
  removeCreatorTrackedPins,
  listCreatorTrackedPins
} from '../src/modules/creators/tracked-pins-repo.mjs';
import { bulkEnrollTrackedPins } from '../src/modules/creators/tracked-pins-service.mjs';
import { qualifyPin } from '../src/domain/normalizers.mjs';
import {
  toggleFolderCreatorTracking,
  bulkPulseTrackFolderCreators
} from '../src/modules/keywords/folders-crud.mjs';
import {
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from '../src/modules/keywords/folders-creators.mjs';
import { listArchivedPins } from '../src/modules/creators/creator-archived-pins.mjs';
import { getCompetitorSeeds } from '../src/modules/creators/competitors-seeds.mjs';
import { getCompetitorRelatedIntersections } from '../src/modules/creators/creator-related-and-sweep.mjs';
import { listCampaignTrackedPins } from '../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCampaignPinGraphSeeds } from '../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { preserveUnownedWs1CreatorIfNeeded } from '../src/modules/creators/competitors-seeds-and-admin.mjs';
import {
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk
} from '../scripts/creator-velocity-crawler.mjs';
import {
  normalizeCreatorHandle,
  isSameCreatorAccount,
  normalizeCandidateGraphEdge,
  deduplicateAndSortCandidateEdges,
  pruneOrphanCandidateGraphNodes
} from '../src/modules/related-pins/graph-writer.mjs';
import {
  normalizeWatchlistEntityKey,
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem
} from '../src/modules/workspaces/tracking.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './helpers/mock-harness.mjs';
import { globalPinterestCircuitBreaker } from '../src/lib/circuit-breaker.mjs';

describe('07. Immediate 0/0 & 1/1 Purge, Ingest Gate, Metadata Guards & Core Helpers', () => {
  it('prunes 0/0 & 1/1 dead creators unconditionally when scoped by competitorIds, protects unsynced UI-added creators on unscoped sweeps, and cascades workspace_creator_tracked_pins', async () => {
    const makePruneSql = () => createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('monthly_reach')) {
        return [{ id: 88, username: 'dead_zero_bot' }, { id: 89, username: 'dead_one_bot' }];
      }
      if (q.includes('DELETE FROM competitor_seed_pins')) {
        return [{ pin_id: '111111111111111' }];
      }
      if (q.includes('DELETE FROM workspace_watchlist')) {
        return [{ id: 9 }, { id: 10 }];
      }
      if (q.includes('DELETE FROM competitor_profiles')) {
        return [{ id: 88, username: 'dead_zero_bot' }, { id: 89, username: 'dead_one_bot' }];
      }
      return [];
    });

    // 1. Scoped prune (post Phase 1A live sync): unconditional delete WITHOUT last_synced_at gate
    const scopedSql = makePruneSql();
    const scopedRes = await pruneDeadZeroOneCreators(scopedSql, { competitorIds: [88, 89] });
    assert.equal(scopedRes.deleted_count, 2);
    assert.deepEqual(scopedRes.deleted_usernames, ['dead_zero_bot', 'dead_one_bot']);
    assert.equal(scopedRes.deleted_watchlist_count, 2);
    const scopedSelect = scopedSql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
    assert.equal(/last_synced_at IS NOT NULL/i.test(scopedSelect.sql), false, 'Scoped prune must delete unconditionally without last_synced_at gate');
    assert.equal(/dead_zero_one_strikes/i.test(scopedSelect.sql), false, 'Must not gate on multi-strike');
    assert.equal(/account_type/i.test(scopedSelect.sql), false, 'Must not reference retired account_type');
    assert.equal(scopedSql.calls.some((c) => /newborn_rookie_accounts/i.test(c.sql)), false, 'Must not touch dropped newborn_rookie_accounts');
    assert.ok(scopedSql.calls.some((c) => /DELETE FROM workspace_creator_tracked_pins/i.test(c.sql)));
    assert.ok(scopedSql.calls.some((c) => /DELETE FROM folder_competitor_items/i.test(c.sql)));

    // 2. Unscoped sweep (creator-fleet table-wide pass): MUST require last_synced_at IS NOT NULL to protect newly UI-added creators
    const unscopedSql = makePruneSql();
    const unscopedRes = await pruneDeadZeroOneCreators(unscopedSql);
    assert.equal(unscopedRes.deleted_count, 2);
    const unscopedSelect = unscopedSql.calls.find((c) => c.sql.includes('FROM competitor_profiles'));
    assert.equal(/last_synced_at IS NOT NULL/i.test(unscopedSelect.sql), true, 'Unscoped sweep must require last_synced_at IS NOT NULL to protect newly UI-added creators');
    assert.equal(/dead_zero_one_strikes/i.test(unscopedSelect.sql), false);
    assert.equal(/account_type/i.test(unscopedSelect.sql), false);
  });

  it('enforces immediate 0/0 & 1/1 Ingest Gate in syncCompetitorProfile, trackCompetitor, and syncCompetitorPins (zero INSERT on dead telemetry)', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url || '');
      const isOne = u.includes('dead_one_new');
      return new Response(JSON.stringify({
        resource_response: {
          status: 'success',
          data: {
            username: isOne ? 'dead_one_new' : 'dead_zero_new',
            full_name: 'Dead Account',
            profile_reach: isOne ? 1 : 0,
            profile_views: isOne ? 1 : 0,
            monthly_views: isOne ? 1 : 0,
            follower_count: 0,
            pin_count: 0,
            board_count: 0
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    try {
      // New dead (1, 1) profile via syncCompetitorProfile -> NEVER inserted
      const newDeadSql = createMockSql(() => []);
      const syncNew = await syncCompetitorProfile(newDeadSql, 'dead_one_new', '', { disableGlobalCookieFallback: true });
      assert.equal(syncNew.pruned, true);
      assert.equal(syncNew.deleted, true);
      assert.equal(syncNew.monthly_reach, 1);
      assert.equal(syncNew.profile_views, 1);
      assert.equal(newDeadSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

      // Existing profile returning (0, 0) -> immediately deleted in same pass
      const existingDeadSql = createMockSql((q) => {
        if (/SELECT id, tracking_mode/i.test(q) || /SELECT id, username FROM competitor_profiles/i.test(q)) {
          return [{ id: 501, username: 'dead_zero_new', monthly_reach: 12000, profile_views: 45000, metadata: {} }];
        }
        return [];
      });
      const syncExisting = await syncCompetitorProfile(existingDeadSql, 'dead_zero_new', '', { disableGlobalCookieFallback: true });
      assert.equal(syncExisting.pruned, true);
      assert.equal(syncExisting.deleted, true);
      assert.ok(existingDeadSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)));
      assert.equal(existingDeadSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

      // trackCompetitor with fetchLive=true returning (0,0) -> NEVER inserted
      const trackDeadSql = createMockSql(() => []);
      const tracked = await trackCompetitor(trackDeadSql, { username: 'dead_zero_new', fetchLive: true });
      assert.equal(tracked.pruned, true);
      assert.equal(tracked.deleted, true);
      assert.equal(trackDeadSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

      // syncCompetitorPins with dead profileTelemetry -> immediately purged
      const ingestDeadSql = createMockSql((q) => {
        if (/FROM competitor_profiles/i.test(q)) return [{ id: 502, username: 'dead_pin_sync', is_active: true, monthly_reach: 1, profile_views: 1, last_synced_at: '2026-12-01T00:00:00Z' }];
        return [];
      });
      const pinSyncRes = await syncCompetitorPins(ingestDeadSql, 502, 'dead_pin_sync', {
        profileTelemetry: { monthly_reach: 1, profile_views: 1 }
      });
      assert.equal(pinSyncRes.pruned, true);
      assert.equal(pinSyncRes.deleted, true);
      assert.ok(ingestDeadSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('guards competitor_profiles metadata || merges with jsonb_typeof(...) = object and decodes HTML entities on profile fields', async () => {
    const spySql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders')) return [{ id: 13, workspace_id: 1, name: 'Folder 13' }];
      if (q.includes('SELECT id FROM competitor_profiles WHERE LOWER(username)')) return [];
      if (q.includes('SELECT id, username') && q.includes('FROM competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
      if (q.includes('SELECT id FROM competitor_profiles')) return [{ id: 189 }];
      if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
      if (q.includes('UPDATE competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
      if (q.includes('SELECT id FROM folder_competitor_items')) return [];
      return [];
    });

    await trackCompetitor(spySql, { username: 'demo_user', display_name: 'Mom&#x27;s &amp; Dad&rsquo;s Kitchen', tracking_mode: 'pulse_only' });
    await updateCreatorPhase1Metadata(spySql, 189, 'boards_ready', 'run_123');
    await flushCreatorProfilesChunk(spySql, [{
      competitor_id: 189,
      display_name: 'Demo',
      avatar_url: null,
      monthly_reach: 50000,
      delta_reach_24h: 100,
      reach_delta_7d: 500,
      profile_views: 60000,
      delta_views_24h: 120,
      views_delta_7d: 600,
      total_pins: 20,
      delta_pins_24h: 1,
      pins_delta_7d: 2,
      total_boards: 3,
      delta_boards_24h: 0,
      boards_delta_7d: 0,
      follower_count: 500,
      activity_status: 'active',
      tracking_mode: 'full',
      custom_label: '',
      meta_update: { last_mode: 'A' }
    }]);
    await toggleFolderCreatorTracking(spySql, 13, 'demo_user');

    const trackInsert = spySql.calls.find((c) => /INSERT INTO competitor_profiles/i.test(c.sql));
    assert.ok(trackInsert);
    assert.equal(trackInsert.values[1], "Mom's & Dad\u2019s Kitchen");
    assert.equal(/account_type/i.test(trackInsert.sql), false);

    const mergeQueries = spySql.calls.map((c) => c.sql).filter((q) => q.includes('competitor_profiles') && q.includes('||'));
    assert.ok(mergeQueries.length >= 3, `Expected >= 3 competitor_profiles metadata merge queries, got ${mergeQueries.length}`);
    for (const q of mergeQueries) {
      assert.match(
        q,
        /CASE\s+WHEN\s+jsonb_typeof\((?:(?:competitor_profiles|cp)\.)?metadata\)\s*=\s*'object'\s+THEN\s+(?:(?:competitor_profiles|cp)\.)?metadata\s+ELSE\s+'\{\}'::jsonb\s+END/i
      );
      assert.equal(/COALESCE\((?:(?:competitor_profiles|cp)\.)?metadata,\s*'\{\}'::jsonb\)\s*\|\|/i.test(q), false);
    }
  });

  it('scopes addCompetitorSeeds by workspace_id, computes brand preview aliases, pin lifecycle stages, explicit 0 velocity, and decoded detail deltas', async () => {
    let capturedSeedRecords = [];
    const scopedSeedSql = createMockSql((q, vals) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 15 }];
      if (/INSERT INTO competitor_seed_pins/i.test(q)) {
        capturedSeedRecords = JSON.parse(String(vals[0] || '[]'));
        return capturedSeedRecords.map((r) => ({ pin_id: r.pin_id }));
      }
      return [];
    });
    const addRes = await addCompetitorSeeds(scopedSeedSql, 15, [
      'https://www.pinterest.com/pin/1098245059167667976/',
      '12345',
      '998877665544332211'
    ], { workspaceId: 2 });
    assert.equal(addRes.added_count, 2);
    assert.equal(capturedSeedRecords[0]?.workspace_id, 2);
    assert.deepEqual(capturedSeedRecords.map((r) => r.pin_id), ['1098245059167667976', '998877665544332211']);
    const seedInsertCall = scopedSeedSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_seed_pins'));
    assert.ok(seedInsertCall && seedInsertCall.sql.includes('ON CONFLICT (workspace_id, competitor_id, pin_id)'));

    assert.equal(deriveBrandPreviewAlias('https://www.foodstudio.com/recipes'), 'preview_foodstudio_com');
    assert.equal(deriveBrandPreviewAlias('spiceupbites.com'), 'preview_spiceupbites_com');
    assert.equal(deriveBrandPreviewAlias('invalid'), '');

    assert.equal(computePinStage(0.2, 0, 30), 'DORMANT');
    assert.equal(computePinStage(1.0, -5, 30), 'COOLING');
    assert.equal(computePinStage(25, 10, 10), 'NEW');
    assert.equal(computePinStage(25, 10, 30), 'GROWING');
    assert.equal(computePinStage(5, 2, 30), 'MATURE');

    assert.equal(normalizeCreatorHandle('  @Creator_One '), 'creator_one');
    assert.equal(isSameCreatorAccount('@Creator_One', 'creator_one'), true);

    const twentyDaysAgo = new Date(Date.now() - 20 * 86400_000).toISOString();
    assert.equal(qualifyPin({ save_count: 80, daily_save_velocity: 0, created_at_pinterest: twentyDaysAgo }, { min_saves: 100, min_velocity: 3.5 }).qualified, false);
    assert.equal(qualifyPin({ save_count: 80, created_at_pinterest: twentyDaysAgo }, { min_saves: 100, min_velocity: 3.5 }).qualified, true);

    const detailSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 21,
          username: '12tomatoes',
          display_name: '12 Tomatoes &amp; Co&#39;s Kitchen',
          website_url: 'https://12tomatoes.com/?ref=pin&amp;v=1',
          monthly_reach: 1000,
          profile_views: 2000,
          total_pins: 50
        }];
      }
      if (/FROM competitor_history_snapshots/i.test(q)) {
        return [
          { id: 1, recorded_date: '2026-04-14', monthly_reach: 1500, profile_views: 2500, total_pins: 50, created_at: '2026-04-14T01:00:00Z' },
          { id: 2, recorded_date: '2026-04-15', monthly_reach: 1000, profile_views: 2000, total_pins: 50, created_at: '2026-04-15T01:00:00Z' }
        ];
      }
      return [];
    });
    const detail = await getCompetitorDetail(detailSql, '12tomatoes');
    assert.equal(detail.deltas.reach.change, -500);
    assert.equal(detail.deltas.views.change, -500);
    assert.equal(detail.profile.display_name, "12 Tomatoes & Co's Kitchen");
    assert.equal(detail.profile.website_url, 'https://12tomatoes.com/?ref=pin&v=1');
    assert.equal(detailSql.calls.some((c) => /FROM competitor_profiles WHERE id =/i.test(c.sql)), false);
    assert.ok(detailSql.calls.some((c) => c.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))")));

    const e1 = normalizeCandidateGraphEdge({ seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 300, domain: 'https://www.etsy.com/listing/123' });
    assert.equal(e1.candidate_pin_id, '222222222222222');
    const deduped = deduplicateAndSortCandidateEdges([
      { seed_pin_id: '111111111111111', candidate_pin_id: '333333333333333', save_count: 50 },
      { seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 100 },
      { seed_pin_id: '111111111111111', candidate_pin_id: '222222222222222', save_count: 150 }
    ]);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0].candidate_pin_id, '222222222222222');

    const pruneGraphSql = createMockSql(() => []);
    await pruneOrphanCandidateGraphNodes(pruneGraphSql, ['999000111222']);
    assert.ok(pruneGraphSql.calls.some((c) => /campaign_pin_graph_seeds/i.test(c.sql)));
  });
});

describe('07. 250x Incremental Creator Pull, Weekly Board Intelligence & Account Studio Tracked Pins', () => {
  it('stops /_created/ paging early during Incremental 7d Fast-Sync and orchestrates Semaphore(8) zero-cookie board Pidgets + RSS + atomic gains', async () => {
    const oldIso = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const recentIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
    let pagesRequested = 0;
    const seenPageSizes = [];

    const incSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) {
        return [{ id: 40, username: 'bakerypro', is_active: true, monthly_reach: 80000, profile_views: 150000, last_synced_at: recentIso }];
      }
      if (/FROM competitor_board_pins cbp/i.test(q) && /SELECT DISTINCT pin_id/i.test(q)) {
        return [{ pin_id: '200000000000001' }, { pin_id: '200000000000002' }];
      }
      return [];
    });

    const incRes = await syncCompetitorPins(incSql, 40, 'bakerypro', {
      mode: 'incremental',
      incrementalDays: 7,
      maxPages: 10,
      fetchActivityPinsFn: async (_user, bookmark, _cookie, opts) => {
        pagesRequested += 1;
        seenPageSizes.push(opts.pageSize);
        if (!bookmark) {
          return {
            ok: true,
            pins: [{ pin_id: '300000000000001', title: 'Fresh Tart &amp; Berry', save_count: 120, created_at_pinterest: recentIso }],
            nextBookmark: 'bm_page_2'
          };
        }
        return {
          ok: true,
          pins: [
            { pin_id: '200000000000001', title: 'Old Known 1', save_count: 50, created_at_pinterest: oldIso },
            { pin_id: '200000000000002', title: 'Old Known 2', save_count: 45, created_at_pinterest: oldIso }
          ],
          nextBookmark: 'bm_page_3'
        };
      }
    });

    assert.equal(incRes.ok, true);
    assert.equal(incRes.stopped_incremental, true);
    assert.equal(incRes.pages_fetched, 2);
    assert.equal(pagesRequested, 2);
    assert.deepEqual(seenPageSizes, [250, 250]);

    // Boards sync persists board_created_at & section_count; recomputeBoardTotalsAndGains updates gains atomically
    const boardSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 40, username: 'bakerypro' }];
      if (/INSERT INTO competitor_boards/i.test(q)) return [{ id: 1 }];
      if (/UPDATE public\.competitor_boards cb/i.test(q)) {
        return [{
          board_id: 'b_901', pin_count: 25, total_saves: 4500, total_repins: 1200,
          saves_gain_last_sweep: 600, repins_gain_last_sweep: 150, pins_gain_last_sweep: 5,
          last_swept_at: recentIso
        }];
      }
      return [];
    });

    const syncedBoards = await syncCompetitorBoards(boardSql, 40, 'bakerypro', '', {
      fetchBoardsResource: async () => ({
        ok: true,
        boards: [{
          board_id: 'b_901',
          name: 'Fall &amp; Winter Cakes',
          url: '/bakerypro/fall-winter-cakes/',
          pin_count: 20,
          follower_count: 500,
          section_count: 3,
          created_at: '2024-01-15T00:00:00Z',
          last_pinned_at: recentIso,
          description: 'Warm &amp; cozy'
        }]
      })
    });
    assert.equal(syncedBoards.ok, true);
    const boardUpsert = boardSql.calls.find((c) => /INSERT INTO competitor_boards/i.test(c.sql));
    assert.ok(boardUpsert && /board_created_at/i.test(boardUpsert.sql) && /section_count/i.test(boardUpsert.sql));

    const stats = await recomputeBoardTotalsAndGains(boardSql, 40, 'b_901');
    assert.equal(stats.total_saves, 4500);
    assert.equal(stats.saves_gain_last_sweep, 600);
    const gainUpdate = boardSql.calls.find((c) => /UPDATE public\.competitor_boards cb/i.test(c.sql));
    assert.ok(gainUpdate && /WHEN cb\.last_swept_at IS NOT NULL THEN agg\.new_total_saves - COALESCE\(cb\.total_saves, 0\)/i.test(gainUpdate.sql));

    // syncCompetitorBoardPins + syncAllCompetitorBoardPins use zero-cookie Pidgets + RSS + Sections under Semaphore(8)
    let pidgetsCalled = 0;
    let rssCalled = 0;
    let secPidgetsCalled = 0;
    const singleBoardRes = await syncCompetitorBoardPins(boardSql, 40, 'bakerypro', {
      board_id: 'b_901', name: 'Fall Cakes', url: '/bakerypro/fall-cakes/', section_count: 1
    }, {
      useBoardFeed: false,
      fetchBoardPinsPidgetsFn: async () => {
        pidgetsCalled += 1;
        return { ok: true, pins: [{ pin_id: '400000000000001', title: 'Pumpkin Pie', save_count: 200, repin_count: 60 }] };
      },
      fetchBoardRssPubDatesFn: async () => {
        rssCalled += 1;
        return { ok: true, pubDatesByPinId: new Map([['400000000000001', recentIso]]) };
      },
      fetchBoardSectionsFn: async () => ({ ok: true, sections: [{ id: 'sec_1', title: 'Mini Pies' }] }),
      fetchSectionPinsPidgetsFn: async () => {
        secPidgetsCalled += 1;
        return { ok: true, pins: [{ pin_id: '400000000000002', title: 'Mini Pie', save_count: 90, repin_count: 20 }] };
      }
    });
    assert.equal(singleBoardRes.ok, true);
    assert.equal(pidgetsCalled, 1);
    assert.equal(rssCalled, 1);
    assert.equal(secPidgetsCalled, 1);
    assert.equal(singleBoardRes.total_fetched, 2);

    // Bounded Semaphore(8) fan-out verification
    let activeNow = 0;
    let peakActive = 0;
    const fanoutBoards = Array.from({ length: 12 }, (_, idx) => ({
      board_id: `b_${idx + 1}`, name: `Board ${idx + 1}`, url: `/bakerypro/board-${idx + 1}/`, section_count: 0
    }));
    const fanoutSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 40, username: 'bakerypro' }];
      if (/FROM competitor_boards/i.test(q)) return fanoutBoards;
      return [];
    });
    const fanoutRes = await syncAllCompetitorBoardPins(fanoutSql, 40, 'bakerypro', {
      syncBoardsFirst: false,
      useBoardFeed: false,
      concurrency: 8,
      fetchBoardPinsPidgetsFn: async () => {
        activeNow += 1;
        peakActive = Math.max(peakActive, activeNow);
        await new Promise((r) => setTimeout(r, 10));
        activeNow -= 1;
        return { ok: true, pins: [] };
      },
      fetchBoardRssPubDatesFn: async () => ({ ok: true, pubDatesByPinId: new Map() })
    });
    assert.equal(fanoutRes.ok, true);
    assert.equal(fanoutRes.boards_crawled, 12);
    assert.ok(peakActive <= 8, `Expected bounded Semaphore(8), saw peak concurrency ${peakActive}`);

    // GET /api/creators/boards supports all 5 sorts & returns weekly intelligence columns + gain_24h
    const boardsSortSql = createMockSql((q) => {
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 40 }];
      if (/FROM competitor_boards cb/i.test(q)) {
        return [
          {
            id: 1, competitor_id: 40, board_id: 'b_old', name: 'Classic &amp; Cozy', url: '/bakerypro/classic/',
            pin_count: 200, follower_count: 1000, section_count: 4,
            total_saves: 5000, total_repins: 1000, saves_gain_last_sweep: 120, repins_gain_last_sweep: 30,
            board_created_at: '2022-01-01T00:00:00Z', last_pinned_at: recentIso, metadata: {}
          },
          {
            id: 2, competitor_id: 40, board_id: 'b_rocket', name: 'Viral 2026', url: '/bakerypro/viral-2026/',
            pin_count: 30, follower_count: 200, section_count: 1,
            total_saves: 9000, total_repins: 3500, saves_gain_last_sweep: 2400, repins_gain_last_sweep: 800,
            board_created_at: recentIso, last_pinned_at: recentIso, metadata: {}
          }
        ];
      }
      if (/GROUP BY cbp\.board_id/i.test(q)) {
        return [{ board_id: 'b_old', gain_24h: 15 }, { board_id: 'b_rocket', gain_24h: 340 }];
      }
      return [];
    });

    const growing = await getCompetitorBoards(boardsSortSql, 40, { username: 'bakerypro', sort: 'growing_7d' });
    assert.equal(growing[0].board_id, 'b_rocket');
    assert.equal(growing[0].gain_24h, 340);
    assert.equal(growing[0]['24h_gain'], 340);
    assert.equal(growing[1].name, 'Classic & Cozy');
    assert.ok(growing[0].board_age_days <= growing[1].board_age_days);

    const byAgeAsc = await getCompetitorBoards(boardsSortSql, 40, { username: 'bakerypro', sort: 'age_asc' });
    assert.equal(byAgeAsc[0].board_id, 'b_rocket');
    const byPinsDesc = await getCompetitorBoards(boardsSortSql, 40, { username: 'bakerypro', sort: 'pins_desc' });
    assert.equal(byPinsDesc[0].board_id, 'b_old');
    const byRepinsDesc = await getCompetitorBoards(boardsSortSql, 40, { username: 'bakerypro', sort: 'repins_desc' });
    assert.equal(byRepinsDesc[0].board_id, 'b_rocket');
  });

  it('enrolls, queries, bulk-enrolls (ids + server-side filter), and removes workspace_creator_tracked_pins + upgrades top-urls & top-urls/pins', async () => {
    // 1. tracked-pins-repo L3 leaf contract: autoEnrollCreatorTrackedPinsBatch deduplicates & sorts ORDER BY competitor_id ASC, pin_id ASC
    let capturedPayload = [];
    const repoSql = createMockSql((q, vals) => {
      if (/FROM public\.competitor_profiles/i.test(q)) {
        return [{ id: 10, username_lower: 'alpha_creator' }, { id: 5, username_lower: 'beta_creator' }];
      }
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) {
        const jsonArg = vals.find((v) => typeof v === 'string' && v.trim().startsWith('['));
        capturedPayload = JSON.parse(String(jsonArg || '[]'));
        return capturedPayload;
      }
      if (/DELETE FROM public\.workspace_creator_tracked_pins/i.test(q)) {
        return [{ pin_id: '100000000000001' }];
      }
      if (/SELECT COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
      if (/FROM public\.workspace_creator_tracked_pins t/i.test(q)) {
        return [{
          workspace_id: 2, competitor_id: 5, pin_id: '100000000000001',
          enrollment_source: 'auto_serp', is_active: true, username: 'beta_creator',
          creator_display_name: 'Beta &amp; Co', title: 'Sourdough &amp; Jam', board_name: 'Breads &amp; Loaves',
          save_count: 420, repin_count: 88, daily_save_velocity: 12.5
        }];
      }
      return [];
    });

    const autoRes = await autoEnrollCreatorTrackedPinsBatch(repoSql, {
      workspaceId: 2,
      enrollmentSource: 'auto_serp',
      sourceFolderId: 9,
      items: [
        { pin_id: '100000000000002', creator_username: '@Alpha_Creator' },
        { pin_id: '100000000000001', pinner_username: 'beta_creator' },
        { pin_id: '100000000000001', origin_creator_username: 'beta_creator' },
        { pin_id: '100000000000001', creator_username: 'alpha_creator' }
      ]
    });
    assert.equal(autoRes.enrolled_count, 3);
    assert.deepEqual(capturedPayload, [
      { competitor_id: 5, pin_id: '100000000000001' },
      { competitor_id: 10, pin_id: '100000000000001' },
      { competitor_id: 10, pin_id: '100000000000002' }
    ]);

    const byIdsRes = await enrollCreatorTrackedPinsByIds(repoSql, {
      workspaceId: 2, competitorId: 5, pinIds: ['100000000000009', '100000000000001']
    });
    assert.equal(byIdsRes.enrolled_count, 2);

    const listed = await listCreatorTrackedPins(repoSql, { workspaceId: 2, competitorId: 5 });
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].title, 'Sourdough & Jam');
    assert.equal(listed.items[0].creator_display_name, 'Beta & Co');

    const removed = await removeCreatorTrackedPins(repoSql, { workspaceId: 2, competitorId: 5, pinIds: ['100000000000001'] });
    assert.equal(removed.removed_count, 1);

    // 2. bulkEnrollTrackedPins mode='filter' runs single server-side INSERT ... SELECT ... ORDER BY pin_id ASC
    const filterSql = createMockSql((q) => {
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 5, username: 'beta_creator' }];
      if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) {
        return [{ pin_id: '100000000000001' }, { pin_id: '100000000000002' }];
      }
      return [];
    });
    const filterRes = await bulkEnrollTrackedPins(filterSql, {
      workspaceId: 2,
      competitorId: 5,
      mode: 'filter',
      filters: {
        min_age_days: 3, max_age_days: 30, min_saves: 50, max_saves: 5000,
        min_repins: 10, max_repins: 1000, min_velocity_24h: 2.5,
        board_id: 'b_901', link_state: 'linked', q: 'sourdough'
      }
    });
    assert.equal(filterRes.mode, 'filter');
    assert.equal(filterRes.enrolled_count, 2);
    const bulkInsertCall = filterSql.calls.find((c) => /INSERT INTO public\.workspace_creator_tracked_pins/i.test(c.sql));
    assert.ok(bulkInsertCall);
    assert.match(bulkInsertCall.sql, /ORDER BY mp\.pin_id ASC/i);
    assert.match(bulkInsertCall.sql, /ON CONFLICT \(workspace_id, competitor_id, pin_id\) DO UPDATE/i);
    assert.ok(bulkInsertCall.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))"));

    // 3. getTopDestinationUrls uses PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, post-LIMIT LATERAL ranked_keywords, returns upgraded metrics
    const topUrlsSql = createMockSql((q) => {
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 5 }];
      if (/SELECT username, website_url FROM competitor_profiles/i.test(q)) return [{ username: 'beta_creator', website_url: 'https://beta.com' }];
      if (/FROM paged_urls pu/i.test(q)) {
        return [{
          clean_slug: '/best-bread',
          sample_url: 'https://beta.com/best-bread?utm_source=pin&amp;a=1',
          domain: 'beta.com',
          pin_count: 6, official_pin_count: 5, curator_pin_count: 1,
          total_saves: 1500, avg_saves: 250, total_repins: 320,
          velocity_24h: 42.5, age_span_days: 19,
          is_domain_watchlisted: true,
          ranked_keywords: [{ keyword: 'sourdough &amp; bread', rank_position: 3, is_displaced: false }],
          first_pin_date: '2026-11-01T00:00:00Z', last_pin_date: '2026-11-20T00:00:00Z',
          is_product: false, is_affiliate: false, total_count: 1
        }];
      }
      if (/FROM paged p/i.test(q)) {
        return [{
          pin_id: '100000000000001', title: 'Crusty &amp; Soft', description: 'Yum',
          image_url: 'https://i.pinimg.com/236x/a.jpg',
          destination_url: 'https://beta.com/best-bread?v=1&amp;b=2',
          clean_domain: 'beta.com', board_id: 'b_901', board_name: 'Baking &amp; More',
          save_count: 500, repin_count: 120, comment_count: 4, daily_save_velocity: 15, delta_saves_24h: 18,
          is_product: false, is_video: false, is_tracked: true, active_keyword: 'sourdough', rank_position: 3, total_count: 1
        }];
      }
      return [];
    });

    const topUrls = await getTopDestinationUrls(topUrlsSql, 5, { workspaceId: 2 });
    assert.equal(topUrls.urls.length, 1);
    assert.equal(topUrls.urls[0].sample_url, 'https://beta.com/best-bread?utm_source=pin&a=1');
    assert.equal(topUrls.urls[0].velocity_24h, 42.5);
    assert.equal(topUrls.urls[0].age_span_days, 19);
    assert.equal(topUrls.urls[0].is_domain_watchlisted, true);
    assert.equal(topUrls.urls[0].ranked_keywords[0].keyword, 'sourdough & bread');

    const topUrlQuery = topUrlsSql.calls.find((c) => /FROM paged_urls pu/i.test(c.sql));
    assert.ok(topUrlQuery);
    assert.equal(/NOT LIKE '%pinterest\.com%'/i.test(topUrlQuery.sql), false);
    assert.ok(topUrlQuery.sql.indexOf('LIMIT') < topUrlQuery.sql.indexOf('LEFT JOIN LATERAL'), 'LATERAL ranked_keywords must execute AFTER LIMIT/OFFSET');

    const drilldown = await getTopDestinationUrlPins(topUrlsSql, 5, { workspaceId: 2, slug: '/best-bread' });
    assert.equal(drilldown.pins.length, 1);
    assert.equal(drilldown.pins[0].title, 'Crusty & Soft');
    assert.equal(drilldown.pins[0].destination_url, 'https://beta.com/best-bread?v=1&b=2');
    assert.equal(drilldown.pins[0].is_tracked, true);

    // 4. listCompetitorAccountPins aligns to idx_ump_creator_clean & decodes HTML entities
    const pinsListSql = createMockSql((q) => {
      if (/SELECT id, username, website_url FROM competitor_profiles/i.test(q)) return [{ id: 5, username: 'beta_creator', website_url: '' }];
      if (/FROM enriched e/i.test(q)) {
        return [{
          competitor_id: 5, board_id: 'b_901', pin_id: '100000000000001',
          title: 'Bread &amp; Butter', description: 'Easy &rsquo;recipe', alt_text: 'Bread &amp; loaf',
          board_name: 'Bread &amp; Co', destination_url: 'https://beta.com/x?a=1&amp;b=2',
          save_count: 300, repin_count: 40, comment_count: 2, share_count: 1, velocity: 5,
          delta_saves_24h: 6, delta_repins_24h: 1, is_product: false, is_qualified: true,
          is_ranked: true, is_active_serp: true, is_vault_serp: false, is_tracked: true, full_count: 1
        }];
      }
      return [];
    });
    const listRes = await listCompetitorAccountPins(pinsListSql, 5, { workspaceId: 2 });
    assert.equal(listRes.pins[0].title, 'Bread & Butter');
    assert.equal(listRes.pins[0].destination_url, 'https://beta.com/x?a=1&b=2');
    assert.equal(listRes.pins[0].is_tracked, true);
    assert.ok(pinsListSql.calls.some((c) => c.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))")));
  });
});

describe('07. Retired Routes, 202 Full Sweep, Tenant IDOR Isolation & Clean Watchlist Sweep Mode', () => {
  it('enforces WS2=404 across sync/full-sweep/tracked-pins routes with 0 outbound fetches, returns 202 on full-sweep, retires legacy endpoints (404), and keeps GET /api/creators/rules (200)', async () => {
    let outboundFetches = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      outboundFetches += 1;
      return new Response(JSON.stringify({
        resource_response: {
          status: 'success',
          data: { username: 'dead_shared', full_name: 'Dead Shared', profile_reach: 0, profile_views: 0, monthly_views: 0, follower_count: 0, pin_count: 0, board_count: 0 }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    try {
      const foreignSql = createMockSql((q, vals) => {
        if (q.includes('FROM workspaces w')) {
          return [
            { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
            { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
          ];
        }
        if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
          const wid = Number(vals[vals.length - 1]);
          return wid === 1 ? [{ owned: true, other_workspace_count: 1 }] : [{ owned: false, other_workspace_count: 1 }];
        }
        if (q.includes('FROM competitor_profiles')) {
          return [{ id: 77, username: 'ws1_only_creator', source_folder_id: 13 }];
        }
        if (q.includes('FROM workspace_settings')) {
          return [{ workspace_id: 1, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, default_serp_top_n: 20, watchlist_sweep_interval_days: 7 }];
        }
        return [];
      });

      const foreignApp = makeTestApp({ sql: foreignSql });
      try {
        const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
        const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

        // Cross-workspace IDOR -> 404 across ALL creator & board sync routes (P0-1)
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/sync', headers: ws2Headers, payload: { username: 'ws1_only_creator' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/quick-pulse', headers: ws2Headers, payload: { id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/deep-harvest', headers: ws2Headers, payload: { id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/audit-sweep', headers: ws2Headers, payload: { competitor_id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/full-sweep', headers: ws2Headers, payload: { id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/sync-boards', headers: ws2Headers, payload: { competitor_id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/sync-pins', headers: ws2Headers, payload: { competitor_id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/fast-refresh', headers: ws2Headers, payload: { competitor_id: 77 } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/fast-refresh', headers: ws2Headers, payload: { competitor_ids: [77] } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/related-pins/harvest-live', headers: ws2Headers, payload: { competitor_id: 77, pin_id: '100000000000001' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, payload: { username: 'ws1_only_creator' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/related-pins/dispatch-workflow', headers: ws2Headers, payload: { username: 'ws1_only_creator' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/creators/board-detail?username=ws1_only_creator&board=Recipes', headers: ws2Headers })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/board-detail', headers: ws2Headers, payload: { username: 'ws1_only_creator', board: 'Recipes' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/board-detail/sync', headers: ws2Headers, payload: { username: 'ws1_only_creator', board: 'Recipes' } })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: ws2Headers, payload: { competitor_id: 77, mode: 'ids', pin_ids: ['100000000000001'] } })).statusCode, 404);
        assert.equal(outboundFetches, 0, 'Zero outbound fetches for rejected cross-workspace requests');

        // P2-3: POST /api/creators/tracked-pins/bulk with invalid/foreign source_folder_id -> 404 (not 500 FK 23503)
        const badFolderRes = await foreignApp.inject({
          method: 'POST',
          url: '/api/creators/tracked-pins/bulk',
          headers: ws1Headers,
          payload: { competitor_id: 77, mode: 'ids', pin_ids: ['100000000000001'], source_folder_id: 99999 }
        });
        assert.equal(badFolderRes.statusCode, 404);

        // Retired legacy endpoints -> 404 (405 for POST /api/creators/rules where GET compat delegate exists)
        assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/creators/settings', headers: ws1Headers })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/settings', headers: ws1Headers, payload: {} })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/rules', headers: ws1Headers, payload: {} })).statusCode, 405);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/re-evaluate', headers: ws1Headers, payload: {} })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/competitors/rules', headers: ws1Headers })).statusCode, 404);

        // Thin SSOT compatibility delegate GET /api/creators/rules -> 200 (includes resolveQualificationRules defaults)
        const rulesRes = await foreignApp.inject({ method: 'GET', url: '/api/creators/rules', headers: ws1Headers });
        assert.equal(rulesRes.statusCode, 200);
        assert.equal(rulesRes.json().success, true);
        assert.equal(typeof rulesRes.json().rules.tier1_min_saves, 'number');

        // Zero-VPS-Egress: POST /api/creators defaults fetchLive=false (0 outbound Pinterest HTTP calls)
        const createRes = await foreignApp.inject({
          method: 'POST',
          url: '/api/creators',
          headers: ws1Headers,
          payload: { username: 'ui_added_creator' }
        });
        assert.equal(createRes.statusCode, 200);
        assert.equal(outboundFetches, 0, 'POST /api/creators must default fetchLive=false with 0 outbound Pinterest calls');

        // Zero-VPS-Egress: POST /api/creators/full-sweep, /sync-boards, /sync-pins without GITHUB_TOKEN -> 503 GITHUB_TOKEN_MISSING (0 outbound calls)
        const prevGhToken = process.env.GITHUB_TOKEN;
        delete process.env.GITHUB_TOKEN;
        try {
          for (const ep of ['/api/creators/full-sweep', '/api/creators/sync-boards', '/api/creators/sync-pins']) {
            const noTokenRes = await foreignApp.inject({ method: 'POST', url: ep, headers: ws1Headers, payload: { id: 77, competitor_id: 77 } });
            assert.equal(noTokenRes.statusCode, 503, `${ep} must return 503 GITHUB_TOKEN_MISSING when GITHUB_TOKEN is unset`);
            assert.equal(noTokenRes.json().error, 'GITHUB_TOKEN_MISSING');
          }
          assert.equal(outboundFetches, 0, 'Missing GITHUB_TOKEN must never fall back to VPS Pinterest scraping');

          // Explicit execution_mode: 'direct' on POST /api/creators/full-sweep -> 202 Accepted
          const directFullSweepRes = await foreignApp.inject({
            method: 'POST',
            url: '/api/creators/full-sweep',
            headers: ws1Headers,
            payload: { id: 77, execution_mode: 'direct' }
          });
          assert.equal(directFullSweepRes.statusCode, 202);
          assert.equal(directFullSweepRes.json().queued, true);
          assert.equal(directFullSweepRes.json().execution_mode, 'direct');

          // With GITHUB_TOKEN configured: default fleet dispatch returns 202 Accepted calling GitHub Actions (crawler-pipeline.yml, sharded_boards)
          process.env.GITHUB_TOKEN = 'ghp_test_token_4a1';
          const ghRequests = [];
          const prevFetch = globalThis.fetch;
          globalThis.fetch = async (url, init) => {
            ghRequests.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
            return new Response(null, { status: 204 });
          };
          try {
            const fleetFull = await foreignApp.inject({ method: 'POST', url: '/api/creators/full-sweep', headers: ws1Headers, payload: { id: 77 } });
            assert.equal(fleetFull.statusCode, 202);
            assert.equal(fleetFull.json().dispatched, true);
            assert.equal(fleetFull.json().execution_mode, 'fleet');
            assert.equal(fleetFull.json().crawl_mode, 'sharded_boards');

            const fleetBoards = await foreignApp.inject({ method: 'POST', url: '/api/creators/sync-boards', headers: ws1Headers, payload: { competitor_id: 77 } });
            assert.equal(fleetBoards.statusCode, 202);
            assert.equal(fleetBoards.json().dispatched, true);

            const fleetPins = await foreignApp.inject({ method: 'POST', url: '/api/creators/sync-pins', headers: ws1Headers, payload: { competitor_id: 77 } });
            assert.equal(fleetPins.statusCode, 202);
            assert.equal(fleetPins.json().dispatched, true);

            assert.equal(ghRequests.length, 3);
            for (const req of ghRequests) {
              assert.ok(req.url.includes('crawler-pipeline.yml/dispatches'), 'Must dispatch crawler-pipeline.yml');
              assert.equal(req.body.inputs.target_account, 'ws1_only_creator');
              assert.equal(req.body.inputs.crawl_mode, 'sharded_boards');
              assert.equal(req.body.inputs.workspace_id, '1');
            }
          } finally {
            globalThis.fetch = prevFetch;
          }
        } finally {
          if (prevGhToken !== undefined) process.env.GITHUB_TOKEN = prevGhToken;
          else delete process.env.GITHUB_TOKEN;
        }

        // Async direct-mode deep-harvest & audit-sweep -> 202 Accepted
        const asyncDh = await foreignApp.inject({
          method: 'POST',
          url: '/api/creators/deep-harvest',
          headers: ws1Headers,
          payload: { id: 77, async: true, execution_mode: 'direct' }
        });
        assert.equal(asyncDh.statusCode, 202);
        const asyncAudit = await foreignApp.inject({
          method: 'POST',
          url: '/api/creators/audit-sweep',
          headers: ws1Headers,
          payload: { competitor_id: 77, async: true, execution_mode: 'direct' }
        });
        assert.equal(asyncAudit.statusCode, 202);
      } finally {
        await foreignApp.close();
      }

      // Dead (0,0) creator is immediately deleted across auditSweepCompetitor, quickPulseCreator, deepHarvestCreator, bulkPulseTrackFolderCreators
      const makeDeadSql = () => createMockSql((q) => {
        if (/BOOL_OR\(wid\s*=|WITH creator_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
        if (/FROM competitor_profiles/i.test(q)) {
          return [{ id: 88, username: 'dead_shared', monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0, metadata: {} }];
        }
        if (/FROM keyword_folders/i.test(q)) return [{ id: 5, name: 'F5', workspace_id: 2, metadata: {} }];
        return [];
      });

      const sweepSql = makeDeadSql();
      const sweepRes = await auditSweepCompetitor(sweepSql, 88, { cookie: '', disableGlobalCookieFallback: true, workspaceId: 2 });
      assert.equal(sweepRes.pruned, true);
      assert.equal(sweepRes.deleted, true);
      assert.ok(sweepSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)));

      const qpSql = makeDeadSql();
      const qpRes = await quickPulseCreator(qpSql, 88, '', { disableGlobalCookieFallback: true, workspaceId: 2 });
      assert.equal(qpRes.pruned, true);
      assert.equal(qpRes.deleted, true);

      const dhSql = makeDeadSql();
      const dhRes = await deepHarvestCreator(dhSql, 88, { cookie: '', disableGlobalCookieFallback: true, workspaceId: 2 });
      assert.equal(dhRes.pruned, true);
      assert.equal(dhRes.deleted, true);
      assert.equal(dhSql.calls.some((c) => /FROM universal_master_pins/i.test(c.sql)), false);

      const bulkSql = makeDeadSql();
      const bulkRes = await bulkPulseTrackFolderCreators(bulkSql, 5, { usernames: ['dead_shared'], sync_now: true }, { workspaceId: 2 });
      assert.equal(bulkRes.pruned_dead_count, 1);
    } finally {
      globalThis.fetch = origFetch;
    }

    // GET /api/creators on WS2+ fails closed 503 on scope query error and scopes ?folder_id=42 without account_type
    const failingWs2Sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM workspace_watchlist|FROM folder_competitor_items|FROM keyword_folders/i.test(q)) {
        throw new Error('DB_SCOPE_QUERY_FAILED');
      }
      return [];
    });
    const failingWs2App = makeTestApp({ sql: failingWs2Sql });
    try {
      const ws2ErrRes = await failingWs2App.inject({
        method: 'GET', url: '/api/creators?limit=20',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(ws2ErrRes.statusCode, 503);
    } finally {
      await failingWs2App.close();
    }

    const folderScopedSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 42, name: 'Folder 42', workspace_id: 1, metadata: {} }];
      if (/FROM folder_competitor_items fci/i.test(q)) return [{ competitor_id: 31, handle: 'folder42_creator' }];
      if (/WITH ws_profiles AS/i.test(q)) {
        return [{ total_scoped_creators: 1, active_count: 1, paused_count: 0, total_audience: 5000, total_impressions: 9000, pins_tracked: 40 }];
      }
      if (/FROM competitor_profiles/i.test(q) && /ORDER BY monthly_reach DESC/i.test(q)) {
        return [{ id: 31, username: 'folder42_creator', display_name: 'Folder &amp; 42', monthly_reach: 5000, profile_views: 9000, total_pins: 40 }];
      }
      return [];
    });
    const folderCreatorsApp = makeTestApp({ sql: folderScopedSql });
    try {
      const folderCreatorsRes = await folderCreatorsApp.inject({
        method: 'GET', url: '/api/creators?limit=60&workspace_scope=1&folder_id=42',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(folderCreatorsRes.statusCode, 200);
      const payload = folderCreatorsRes.json();
      assert.equal(payload.competitors.length, 1);
      assert.equal(payload.competitors[0].display_name, 'Folder & 42');
      assert.equal(folderScopedSql.calls.some((c) => /account_type/i.test(c.sql)), false);
    } finally {
      await folderCreatorsApp.close();
    }
  });

  it('uses workspace-scoped sweep_mode on workspace_watchlist with zero cross-tenant competitor_profiles mutation', async () => {
    assert.equal(normalizeWatchlistEntityKey('creator', ' @TopChef '), 'topchef');
    assert.equal(normalizeWatchlistEntityKey('domain', 'https://www.YouTube.com/watch'), 'youtube.com');
    assert.equal(normalizeWatchlistEntityKey('pin', '123456789012345'), '123456789012345');

    const wlSql = createMockSql((q) => {
      if (/UPDATE workspace_watchlist/i.test(q)) {
        return [{ id: 8, workspace_id: 2, entity_type: 'creator', entity_key: 'topchef', sweep_mode: 'full_sweep', is_paused: false }];
      }
      if (q.includes('FROM workspace_watchlist')) {
        return [{
          id: 8, workspace_id: 2, entity_type: 'creator', entity_key: 'topchef',
          sweep_mode: 'full_sweep', is_paused: false, notes: '',
          creator_display_name: 'Top &amp; Chef'
        }];
      }
      return [];
    });

    const updated = await updateWatchlistItem(wlSql, { workspaceId: 2, id: 8, sweepMode: 'full_sweep' });
    assert.equal(updated.sweep_mode, 'full_sweep');
    assert.equal(wlSql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false, 'Watchlist sweep_mode updates must never mutate global competitor_profiles');

    const wl = await listWatchlist(wlSql, { workspaceId: 2, entityType: 'creator' });
    assert.equal(wl.items.length, 1);
    assert.equal(wl.items[0].entity_key, 'topchef');
    assert.equal(wl.items[0].sweep_mode, 'full_sweep');
  });

  it('enforces Phase 4A.1 P0-1 repo tenant scope, P0-2 URL sanitization, P1-1 asymmetric INSERT binding, P1-4 board rate-limit/semaphore guards, P2-7 error propagation & tx, and P3-3 Snowflake seed regex', async () => {
    // P0-1 & P0-2: tracked-pins-repo restricts competitor resolution strictly to workspaceId and sanitizes destination_url on read
    const repoSql = createMockSql((q) => {
      if (q.includes('FROM public.competitor_profiles cp')) return [{ id: 12, username_lower: 'ws2_chef' }];
      if (q.includes('INSERT INTO public.workspace_creator_tracked_pins')) return [{ competitor_id: 12, pin_id: '700000000001' }];
      if (q.includes('SELECT COUNT(*)::int AS total')) return [{ total: 2 }];
      if (q.includes('FROM public.workspace_creator_tracked_pins t')) {
        return [
          { pin_id: '700000000001', destination_url: 'https://chef.example.com/a?x=1&amp;y=2', title: 'Good &amp; Safe' },
          { pin_id: '700000000002', destination_url: '&#106;avascript:alert(1)', title: 'Bad URL' }
        ];
      }
      return [];
    });
    await autoEnrollCreatorTrackedPinsBatch(repoSql, {
      workspaceId: 2,
      items: [{ pin_id: '700000000001', creator_username: 'ws2_chef' }]
    });
    const handleLookup = repoSql.calls.find((c) => c.sql.includes('FROM public.competitor_profiles cp'));
    const autoInsert = repoSql.calls.find((c) => c.sql.includes('INSERT INTO public.workspace_creator_tracked_pins'));
    assert.ok(handleLookup.sql.includes('FROM public.workspace_watchlist ww'), 'Handle lookup must be workspace-scoped');
    assert.ok(autoInsert.sql.includes('FROM public.workspace_watchlist ww'), 'Auto-enroll INSERT must enforce workspace ownership');

    await enrollCreatorTrackedPinsByIds(repoSql, { workspaceId: 2, competitorId: 12, pinIds: ['700000000001'] });
    const byIdsInsert = repoSql.calls.filter((c) => c.sql.includes('INSERT INTO public.workspace_creator_tracked_pins'))[1];
    assert.ok(byIdsInsert.sql.includes('FROM public.workspace_watchlist ww'), 'enrollCreatorTrackedPinsByIds must enforce workspace ownership');

    const listed = await listCreatorTrackedPins(repoSql, { workspaceId: 2, competitorId: 12 });
    assert.equal(listed.items[0].destination_url, 'https://chef.example.com/a?x=1&y=2');
    assert.equal(listed.items[1].destination_url, null, 'listCreatorTrackedPins must reject entity-encoded javascript: URIs');

    // P0-2 & P2-7: getCompetitorDetail never falls back to raw unsafe website_url AND propagates SQL errors
    const xssDetailSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 12, username: 'xss_chef', website_url: '&#106;avascript:alert(1)', monthly_reach: 1000, profile_views: 5000, metadata: {} }];
      }
      return [];
    });
    const detailRes = await getCompetitorDetail(xssDetailSql, 12);
    assert.equal(detailRes.profile.website_url, null, 'getCompetitorDetail must return null when website_url fails sanitization');

    const failingDetailSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 12, username: 'err_chef', monthly_reach: 1000, profile_views: 5000, metadata: {} }];
      }
      if (q.includes('FROM competitor_history_snapshots')) {
        throw new Error('SNAPSHOT_SQL_BOOM');
      }
      return [];
    });
    await assert.rejects(() => getCompetitorDetail(failingDetailSql, 12), /SNAPSHOT_SQL_BOOM/);

    const failingBoardsSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles')) return [{ id: 12, username: 'err_chef' }];
      if (q.includes('GROUP BY cbp.board_id')) throw new Error('BOARD_24H_SQL_BOOM');
      return [];
    });
    await assert.rejects(() => getCompetitorBoards(failingBoardsSql, 12), /BOARD_24H_SQL_BOOM/);

    // P1-1: trackCompetitor binds monthly_reach, profile_views, last_synced_at for live asymmetric profiles (0/850, 1/42000)
    const asymSql = createMockSql((q) => {
      if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 55, username: 'asym_chef', monthly_reach: 0, profile_views: 850 }];
      return [];
    });
    await trackCompetitor(asymSql, { username: 'asym_chef', monthly_reach: 0, profile_views: 850, is_synced: true });
    const asymInsert = asymSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_profiles'));
    assert.ok(asymInsert.sql.includes('monthly_reach') && asymInsert.sql.includes('profile_views') && asymInsert.sql.includes('last_synced_at'));
    assert.ok(asymInsert.values.includes(850), 'Asymmetric profile_views=850 must be bound in INSERT');

    // P1-4: RSS 429 short-circuits immediately without recomputeBoardTotalsAndGains; empty fetch on non-empty board skips recompute; shared httpSem caps total concurrent cross-host HTTP calls <= 8
    const rlSql = createMockSql(() => []);
    try {
      const rlBoardRes = await syncCompetitorBoardPins(rlSql, 12, 'chef_rl', { board_id: '9001', name: 'Dinner', url: '/chef_rl/dinner/', pin_count: 50 }, {
        usePidgets: true,
        useBoardFeed: true,
        fetchBoardPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
        fetchBoardRssPubDatesFn: async () => ({ ok: false, status: 429, error: 'rate_limited', pubDatesByPinId: new Map() }),
        fetchBoardFeedFn: async () => { throw new Error('Must short-circuit before Stage 2 BoardFeed'); }
      });
      assert.equal(rlBoardRes.rate_limited, true);
      assert.equal(rlBoardRes.stopped_reason, 'rate_limited');
      assert.equal(rlSql.calls.some((c) => /UPDATE competitor_boards/i.test(c.sql)), false, 'Rate-limited board must NOT overwrite totals');
    } finally {
      globalPinterestCircuitBreaker.reset();
    }

    const emptySql = createMockSql(() => []);
    const emptyRes = await syncCompetitorBoardPins(emptySql, 12, 'chef_empty', { board_id: '9002', name: 'NonEmpty', url: '/chef_empty/nonempty/', pin_count: 40 }, {
      usePidgets: true,
      useBoardFeed: false,
      fetchBoardPinsPidgetsFn: async () => ({ ok: true, pins: [] }),
      fetchBoardRssPubDatesFn: async () => ({ ok: true, pubDatesByPinId: new Map() })
    });
    assert.equal(emptyRes.board_stats, null, 'totalFetched=0 on pin_count>0 board must skip recomputeBoardTotalsAndGains');

    let inFlightHttp = 0;
    let maxInFlightHttp = 0;
    const trackHttp = async (payload) => {
      inFlightHttp += 1;
      if (inFlightHttp > maxInFlightHttp) maxInFlightHttp = inFlightHttp;
      await new Promise((r) => setTimeout(r, 15));
      inFlightHttp -= 1;
      return payload;
    };
    const manyBoards = Array.from({ length: 10 }, (_, idx) => ({
      board_id: String(9100 + idx),
      name: `Board ${idx}`,
      url: `/sem_chef/board-${idx}/`,
      pin_count: 10,
      section_count: 0
    }));
    const semSql = createMockSql((q) => {
      if (q.includes('FROM competitor_boards')) return manyBoards;
      return [];
    });
    await syncAllCompetitorBoardPins(semSql, 12, 'sem_chef', {
      concurrency: 8,
      syncBoardsFirst: false,
      usePidgets: true,
      useBoardFeed: false,
      fetchBoardPinsPidgetsFn: () => trackHttp({ ok: true, pins: [] }),
      fetchBoardRssPubDatesFn: () => trackHttp({ ok: true, pubDatesByPinId: new Map() })
    });
    assert.ok(maxInFlightHttp <= 8, `Shared httpSem must cap total cross-host requests <= 8 (observed ${maxInFlightHttp})`);

    // P2-7: getOrSyncBoardDetail carries forward weekly gain metrics and uses runInTx
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(
      `<html><head></head><body><script>${JSON.stringify({
        initialReduxState: {
          boards: {
            '777001': {
              id: '777001',
              name: 'Weekly Board',
              url: '/tx_chef/weekly-board/',
              pin_count: 45,
              follower_count: 120,
              section_count: 3,
              created_at: '2024-01-10T00:00:00.000Z'
            }
          }
        }
      })}</script></body></html>`,
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
    );
    try {
      const txDetailSql = createMockSql((q) => {
        if (q.includes('FROM competitor_profiles')) return [{ id: 12, username: 'tx_chef' }];
        if (q.includes('SELECT * FROM competitor_boards')) {
          return [{
            board_id: '777001',
            name: 'Weekly Board',
            saves_gain_last_sweep: 320,
            repins_gain_last_sweep: 90,
            pins_gain_last_sweep: 5,
            last_swept_at: '2026-11-28T00:00:00.000Z',
            board_created_at: '2024-01-10T00:00:00.000Z',
            section_count: 3,
            total_saves: 1500,
            total_repins: 400,
            metadata: {}
          }];
        }
        return [];
      });
      const syncedDetail = await getOrSyncBoardDetail(txDetailSql, 'tx_chef', 'Weekly Board', { forceRefresh: true, allowScrape: true });
      assert.equal(syncedDetail.saves_gain_last_sweep, 320);
      assert.equal(syncedDetail.repins_gain_last_sweep, 90);
      assert.equal(syncedDetail.pins_gain_last_sweep, 5);
      assert.equal(syncedDetail.last_swept_at, '2026-11-28T00:00:00.000Z');
      assert.equal(syncedDetail.section_count, 3);
    } finally {
      globalThis.fetch = origFetch;
    }

    // P3-3: addCompetitorSeeds enforces strict 10-30 digit Snowflake pin IDs (rejects 6-9 digit IDs)
    const insertedSeedIds = [];
    const seedSql = createMockSql((q, vals) => {
      if (q.includes('FROM competitor_profiles')) return [{ id: 12 }];
      if (q.includes('INSERT INTO competitor_seed_pins')) {
        const jsonArg = vals.find((v) => typeof v === 'string' && v.trim().startsWith('['));
        const rows = jsonArg ? JSON.parse(jsonArg) : [];
        for (const r of rows) insertedSeedIds.push(r.pin_id);
        return rows.map((r) => ({ pin_id: r.pin_id }));
      }
      return [];
    });
    const seedRes = await addCompetitorSeeds(seedSql, 12, ['123456', 'https://www.pinterest.com/pin/123456789/', '123456789012345']);
    assert.equal(seedRes.added_count, 1, 'addCompetitorSeeds must reject <10-digit pin IDs and accept 10-30 digit Snowflake IDs');
    assert.deepEqual(insertedSeedIds, ['123456789012345']);
  });

  it('enforces Phase 4A.2 P0-1 POST /api/creators whitelist, P1-2 Zero-VPS-Egress on all sibling sync routes, P1-3 complete ownership + redacted 404 + WS1<->WS2 isolation + batch pre-validation, P2-1 website_domain sanitization, and P2-4 Stage 2 feed_error guard', async () => {
    // 1. P0-1: POST /api/creators rejects untrusted is_synced/monthly_reach/profile_views/fetchLive injection (0 DELETE, 0 outbound fetches)
    let outboundCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      outboundCalls += 1;
      return new Response('{}', { status: 200 });
    };
    try {
      const p01Sql = createMockSql((q) => {
        if (q.includes('FROM workspaces w')) {
          return [
            { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
            { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
          ];
        }
        if (q.includes('INSERT INTO competitor_profiles')) {
          return [{ id: 91, username: 'victim_creator', monthly_reach: 0, profile_views: 0, last_synced_at: null }];
        }
        return [];
      });
      const p01App = makeTestApp({ sql: p01Sql });
      try {
        const injectRes = await p01App.inject({
          method: 'POST',
          url: '/api/creators',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: {
            username: 'victim_creator',
            is_synced: true,
            monthly_reach: 0,
            profile_views: 0,
            fetchLive: true
          }
        });
        assert.equal(injectRes.statusCode, 200);
        assert.equal(injectRes.json().pruned, undefined, 'P0-1: untrusted is_synced:true 0/0 body must NEVER trigger deleteCompetitor');
        assert.equal(p01Sql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);
        assert.equal(outboundCalls, 0, 'P0-1: untrusted fetchLive:true must NEVER scrape Pinterest from VPS');
      } finally {
        await p01App.close();
      }

      // 2. P1-3: Both WS1 -> WS2-only AND WS2 -> WS1-only blocked (404), redacted 404 hides foreign DB username, batch pre-validation blocks mixed batches with 0 mutations, and ALL sibling routes are guarded
      const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
      const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

      // Creator 77 belongs strictly to WS1; Creator 88 belongs strictly to WS2
      const dualTenantSql = createMockSql((q, vals) => {
        if (q.includes('FROM workspaces w')) {
          return [
            { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
            { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
          ];
        }
        if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
          const targetId = vals[0];
          const targetUser = String(vals[2] || '').toLowerCase();
          const wid = Number(vals[vals.length - 1]);
          const isWs1Creator = Number(targetId) === 77 || targetUser === 'secret_ws1_handle';
          const isWs2Creator = Number(targetId) === 88 || targetUser === 'secret_ws2_handle';
          if (isWs1Creator) return wid === 1 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
          if (isWs2Creator) return wid === 2 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
          return [{ owned: false, other_workspace_count: 0 }];
        }
        if (q.includes('FROM competitor_profiles')) {
          const arg = vals[0];
          if (Number(arg) === 77 || String(arg).toLowerCase() === 'secret_ws1_handle') {
            return [{ id: 77, username: 'secret_ws1_handle', source_folder_id: 11 }];
          }
          if (Number(arg) === 88 || String(arg).toLowerCase() === 'secret_ws2_handle') {
            return [{ id: 88, username: 'secret_ws2_handle', source_folder_id: 22 }];
          }
          return [];
        }
        if (q.includes('FROM competitor_seed_pins')) {
          return [];
        }
        return [];
      });

      const dualApp = makeTestApp({ sql: dualTenantSql });
      try {
        // WS1 -> WS2-only (#88) must 404 AND must NOT leak 'secret_ws2_handle' in error message
        const ws1ReadWs2Routes = [
          { method: 'GET', url: '/api/creators/detail?id=88' },
          { method: 'GET', url: '/api/creators/boards?id=88' },
          { method: 'GET', url: '/api/creators/all-pins?id=88' },
          { method: 'GET', url: '/api/creators/top-urls?id=88' },
          { method: 'GET', url: '/api/creators/top-urls/pins?id=88&slug=/pasta' },
          { method: 'GET', url: '/api/creators/related-pins/seeds?id=88' },
          { method: 'POST', url: '/api/creators/related-pins/seeds', payload: { competitor_id: 88, pin_ids: ['100000000000001'] } },
          { method: 'DELETE', url: '/api/creators/related-pins/seeds?competitor_id=88&pin_id=100000000000001' },
          { method: 'DELETE', url: '/api/creators/related-pins/seeds?seed_id=555' },
          { method: 'GET', url: '/api/creators/related-pins/intersections?id=88' }
        ];
        for (const req of ws1ReadWs2Routes) {
          const res = await dualApp.inject({ ...req, headers: ws1Headers, remoteAddress: '127.0.0.2' });
          assert.equal(res.statusCode, 404, `WS1 -> WS2-only ${req.method} ${req.url} must return 404`);
          const msg = JSON.stringify(res.json());
          assert.equal(msg.includes('secret_ws2_handle'), false, `404 response for numeric ID must redact foreign username (${req.url})`);
        }

        // WS2 -> WS1-only (#77) must 404 AND must NOT leak 'secret_ws1_handle'
        const ws2ReadWs1Routes = [
          { method: 'GET', url: '/api/creators/detail?id=77' },
          { method: 'GET', url: '/api/creators/boards?id=77' },
          { method: 'GET', url: '/api/creators/all-pins?id=77' },
          { method: 'GET', url: '/api/creators/top-urls?id=77' },
          { method: 'GET', url: '/api/creators/top-urls/pins?id=77&slug=/pasta' },
          { method: 'GET', url: '/api/creators/related-pins/seeds?id=77' },
          { method: 'POST', url: '/api/creators/related-pins/seeds', payload: { competitor_id: 77, pin_ids: ['100000000000001'] } },
          { method: 'DELETE', url: '/api/creators/related-pins/seeds?competitor_id=77&pin_id=100000000000001' },
          { method: 'GET', url: '/api/creators/related-pins/intersections?id=77' }
        ];
        for (const req of ws2ReadWs1Routes) {
          const res = await dualApp.inject({ ...req, headers: ws2Headers, remoteAddress: '127.0.0.3' });
          assert.equal(res.statusCode, 404, `WS2 -> WS1-only ${req.method} ${req.url} must return 404`);
          const msg = JSON.stringify(res.json());
          assert.equal(msg.includes('secret_ws1_handle'), false, `404 response for numeric ID must redact foreign username (${req.url})`);
        }
      } finally {
        await dualApp.close();
      }

      // Separate loopback remoteAddress buckets keep test injects under the per-IP rate-limit ceiling
      const fleetApp = makeTestApp({ sql: dualTenantSql });
      try {
        // Batch upfront ownership pre-validation: [77 (owned by WS1), 88 (foreign WS2)] on fast-refresh & audit-sweep -> 404 with 0 outbound calls (supports `ids` alias too)
        for (const ep of ['/api/creators/fast-refresh', '/api/creators/audit-sweep']) {
          const mixedRes = await fleetApp.inject({
            method: 'POST',
            url: ep,
            headers: ws1Headers,
            remoteAddress: '127.0.0.4',
            payload: { ids: [77, 88], execution_mode: 'direct' }
          });
          assert.equal(mixedRes.statusCode, 404, `${ep} mixed batch [77, 88] must fail upfront with 404`);
          assert.equal(JSON.stringify(mixedRes.json()).includes('secret_ws2_handle'), false);
        }
        assert.equal(outboundCalls, 0, 'Batch pre-validation must perform 0 outbound fetches when any ID is foreign');

        // 3. P1-2: Zero-VPS-Egress across ALL sibling creator/board sync routes (503 when GITHUB_TOKEN absent, 202 fleet dispatch when configured)
        const prevGhToken = process.env.GITHUB_TOKEN;
        delete process.env.GITHUB_TOKEN;
        try {
          const siblingEndpoints = [
            { url: '/api/creators/quick-pulse', payload: { id: 77 } },
            { url: '/api/creators/deep-harvest', payload: { id: 77 } },
            { url: '/api/creators/sync', payload: { username: 'secret_ws1_handle' } },
            { url: '/api/creators/fast-refresh', payload: { id: 77 } },
            { url: '/api/creators/fast-refresh', payload: { ids: [77] } },
            { url: '/api/creators/audit-sweep', payload: { id: 77 } },
            { url: '/api/creators/audit-sweep', payload: { ids: [77] } },
            { url: '/api/creators/board-detail', payload: { username: 'secret_ws1_handle', board: 'Recipes' } },
            { url: '/api/creators/board-detail/sync', payload: { username: 'secret_ws1_handle', board: 'Recipes' } },
            { url: '/api/creators/related-pins/harvest-live', payload: { competitor_id: 77, pin_id: '100000000000001' } }
          ];
          for (const ep of siblingEndpoints) {
            const res = await fleetApp.inject({ method: 'POST', url: ep.url, headers: ws1Headers, remoteAddress: '127.0.0.5', payload: ep.payload });
            assert.equal(res.statusCode, 503, `P1-2: ${ep.url} must return 503 GITHUB_TOKEN_MISSING without token`);
            assert.equal(res.json().error, 'GITHUB_TOKEN_MISSING');
          }
          assert.equal(outboundCalls, 0, 'P1-2: 0 Pinterest HTTP calls when GITHUB_TOKEN is absent');

          process.env.GITHUB_TOKEN = 'ghp_test_4a2_token';
          const ghDispatches = [];
          globalThis.fetch = async (url, init) => {
            ghDispatches.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
            return new Response(null, { status: 204 });
          };
          for (const ep of siblingEndpoints) {
            const res = await fleetApp.inject({ method: 'POST', url: ep.url, headers: ws1Headers, remoteAddress: '127.0.0.6', payload: ep.payload });
            assert.equal(res.statusCode, 202, `P1-2: ${ep.url} must return 202 Accepted in default fleet mode`);
            assert.equal(res.json().dispatched, true);
            assert.equal(res.json().execution_mode, 'fleet');
          }
          assert.equal(ghDispatches.length, siblingEndpoints.length);
          const boardDispatch = ghDispatches.find((d) => d.body?.inputs?.target_boards === 'Recipes');
          assert.ok(boardDispatch && boardDispatch.url.includes('crawler-pipeline.yml/dispatches'), 'board-detail must dispatch crawler-pipeline.yml with target_boards');
          const relatedDispatch = ghDispatches.find((d) => d.url.includes('related-pins-crawler.yml/dispatches'));
          assert.ok(relatedDispatch, 'related-pins/harvest-live must dispatch related-pins-crawler.yml');
          assert.equal(relatedDispatch.body.inputs.mode, 'account_quick');
          assert.equal(relatedDispatch.body.inputs.target_account, 'secret_ws1_handle');
          assert.equal(relatedDispatch.body.inputs.pin_ids, '100000000000001');
          assert.equal(relatedDispatch.body.inputs.max_pages, '2');
        } finally {
          if (prevGhToken !== undefined) process.env.GITHUB_TOKEN = prevGhToken;
          else delete process.env.GITHUB_TOKEN;
        }
      } finally {
        await fleetApp.close();
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. P2-1: website_url: '&#106;avascript:alert(1)' produces website_url: null, website_domain: '', verified_domain: false across detail, top-urls, and pins-list
    const xssSiteSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 12, username: 'xss_dom_chef', website_url: '&#106;avascript:alert(1)', monthly_reach: 1000, profile_views: 5000, metadata: {} }];
      }
      return [];
    });
    const xssDetail = await getCompetitorDetail(xssSiteSql, 12);
    assert.equal(xssDetail.profile.website_url, null);
    assert.equal(xssDetail.profile.website_domain, '');
    assert.equal(xssDetail.profile.verified_domain, false);
    assert.equal(xssDetail.domain_ecosystem.primary_domain, null);

    const xssTopUrls = await getTopDestinationUrls(xssSiteSql, 12, { workspaceId: 1 });
    assert.equal(xssTopUrls.primary_domain, null);

    const xssPinsList = await listCompetitorAccountPins(xssSiteSql, 12, { workspaceId: 1 });
    assert.equal(xssPinsList.pins.length, 0);
    assert.equal(
      xssSiteSql.calls.some((c) => c.values.some((v) => typeof v === 'string' && v.toLowerCase().includes('javascript:'))),
      false,
      'P2-1: raw javascript: string must NEVER be bound as resolvedPrimaryDomain in SQL queries'
    );

    // 5. P2-4: Non-429 Stage 2 BoardFeedResource failure after Page 1 sets stopped_reason='feed_error' & truncated_by_budget=true and skips recomputeBoardTotalsAndGains
    const feedErrSql = createMockSql(() => []);
    let feedPage = 0;
    const feedErrRes = await syncCompetitorBoardPins(
      feedErrSql,
      12,
      'chef_feed_err',
      { board_id: '9009', name: 'Partial Board', url: '/chef_feed_err/partial-board/', pin_count: 100 },
      {
        maxPages: 3,
        usePidgets: false,
        useBoardFeed: true,
        fetchBoardFeedFn: async () => {
          feedPage += 1;
          if (feedPage === 1) {
            return { ok: true, pins: [{ pin_id: '100000000000091', title: 'Page 1 Pin', save_count: 50 }], nextBookmark: 'bm_p2' };
          }
          return { ok: false, status: 500, error: 'HTTP 500 upstream error' };
        }
      }
    );
    assert.equal(feedErrRes.stopped_reason, 'feed_error');
    assert.equal(feedErrRes.truncated_by_budget, true);
    assert.equal(feedErrRes.board_stats, null, 'P2-4: partial board sweep after non-429 feed error must skip recomputeBoardTotalsAndGains');
    assert.equal(feedErrSql.calls.some((c) => /UPDATE competitor_boards/i.test(c.sql)), false);
  });

  it('enforces Phase 4A.3 P1-1 ON CONFLICT guard & 409 CREATOR_SHARED, P1-2 bidirectional pins/hub/tracked-pins isolation & alias parity, and P1-3/P2-3 workflow workspace_id, allowPat, and crawl_mode validation', async () => {
    const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

    // 1. Direct SQL contract checks: trackCompetitor omits undefined flags on conflict; overview/list scope WS1
    const directSql = createMockSql((q) => {
      if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 101, username: 'omitted_flags_user', display_name: 'Original Name', is_active: true }];
      return [];
    });
    await trackCompetitor(directSql, { username: 'omitted_flags_user' });
    const upsertCall = directSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_profiles'));
    assert.ok(upsertCall, 'trackCompetitor must issue INSERT ... ON CONFLICT');
    assert.ok(upsertCall.sql.includes('COALESCE(NULLIF('), 'ON CONFLICT must guard display_name with COALESCE(NULLIF(explicit, \'\'), competitor_profiles.display_name)');
    assert.ok(upsertCall.sql.includes('ELSE competitor_profiles.is_active END'), 'ON CONFLICT must preserve is_active when undefined');
    assert.ok(upsertCall.values.includes(''), 'omitted display_name must bind empty explicitDisplayName');
    assert.ok(upsertCall.values.includes(false), 'omitted is_active must bind is_active !== undefined as false');
    assert.ok(upsertCall.values.includes('{}'), 'omitted metadata flags must bind empty metaPatch {}');

    await getCompetitorsOverview(directSql, { workspaceId: 1 });
    await listCompetitors(directSql, { workspaceId: 1 });
    const ws1OverviewCall = directSql.calls.find((c) => c.sql.includes('total_profiles') && c.sql.includes('NOT EXISTS'));
    const ws1ListCall = directSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp') && c.sql.includes('ORDER BY cp.monthly_reach DESC'));
    assert.ok(ws1OverviewCall && ws1OverviewCall.sql.includes('workspace_creator_tracked_pins'), 'WS1 overview SQL must exclude foreign-only creators across all 4 ownership tables');
    assert.ok(ws1ListCall && ws1ListCall.sql.includes('workspace_creator_tracked_pins'), 'WS1 listCompetitors SQL must exclude foreign-only creators across all 4 ownership tables');

    // Stateful multi-tenant mock:
    // #77 secret_ws1_handle (WS1 only), #88 secret_ws2_handle (WS2 only), #99 shared_handle (WS1 + WS2), #66 unowned_default (unowned WS1 default)
    const profiles = [
      { id: 66, username: 'unowned_default', display_name: 'Default Creator', is_active: true, monthly_reach: 10000, profile_views: 25000, total_pins: 10 },
      { id: 77, username: 'secret_ws1_handle', display_name: 'WS1 Creator', is_active: true, monthly_reach: 40000, profile_views: 80000, total_pins: 20 },
      { id: 88, username: 'secret_ws2_handle', display_name: 'Original WS2 Name', is_active: true, monthly_reach: 90000, profile_views: 150000, total_pins: 50 },
      { id: 99, username: 'shared_handle', display_name: 'Shared Creator', is_active: true, monthly_reach: 30000, profile_views: 60000, total_pins: 15 }
    ];
    const makeMultiTenantSql = () => createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const targetId = Number(vals[0]);
        const targetUser = String(vals[2] || '').toLowerCase();
        const wid = Number(vals[vals.length - 1]);
        if (targetId === 77 || targetUser === 'secret_ws1_handle') return wid === 1 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
        if (targetId === 88 || targetUser === 'secret_ws2_handle') return wid === 2 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
        if (targetId === 99 || targetUser === 'shared_handle') return [{ owned: true, other_workspace_count: 1 }];
        if (targetId === 66 || targetUser === 'unowned_default') return [{ owned: false, other_workspace_count: 0 }];
        return [{ owned: false, other_workspace_count: 0 }];
      }
      if (q.includes('SELECT id, username, display_name, is_active') && q.includes('FROM competitor_profiles')) {
        const u = String(vals[0] || '').toLowerCase();
        return profiles.filter((p) => p.username === u);
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        const arg = vals[0];
        return profiles.filter((p) => p.id === Number(arg) || p.username === String(arg || '').toLowerCase());
      }
      if (q.includes('SELECT workspace_id, LOWER(LTRIM(BTRIM(entity_key)')) {
        return [{ workspace_id: 1, handle: 'secret_ws1_handle' }, { workspace_id: 1, handle: 'shared_handle' }, { workspace_id: 2, handle: 'shared_handle' }];
      }
      if (q.includes('SELECT kf.workspace_id, fci.competitor_id')) {
        return [{ workspace_id: 2, competitor_id: 88, handle: 'secret_ws2_handle' }];
      }
      if (q.includes('SELECT DISTINCT cp.id AS competitor_id') && q.includes('cp.source_folder_id = kf.id')) {
        return Number(vals[0]) === 2 ? [{ competitor_id: 88, handle: 'secret_ws2_handle' }] : [];
      }
      if (q.includes('SELECT DISTINCT wctp.competitor_id') && q.includes('WHERE wctp.workspace_id =')) {
        return Number(vals[0]) === 2 ? [{ competitor_id: 99, handle: 'shared_handle' }] : [];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('total_profiles')) {
        return [{ total_profiles: profiles.length, active_count: profiles.length, paused_count: 0, total_audience: 170000, total_impressions: 315000, combined_reach: 170000, total_pins_tracked: 95 }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('ORDER BY')) {
        return profiles;
      }
      if (q.includes('UPDATE competitor_profiles')) {
        return [{ id: 77, username: 'secret_ws1_handle', is_active: Boolean(vals[0]) }];
      }
      if (q.includes('FROM universal_master_pins')) {
        if (q.includes('COUNT(*)')) return [{ total: 1 }];
        return [{ pin_id: '100000000000077', account_username: 'secret_ws1_handle', title: 'WS1 Pin', saves: 50, repins: 10 }];
      }
      return [];
    });

    // 2. P1-1: POST /api/creators empty/reserved -> 400; cross-tenant foreign/shared -> 200 with 0 SQL writes; POST /status -> 409 CREATOR_SHARED + account alias
    const p1Sql = makeMultiTenantSql();
    const p1App = makeTestApp({ sql: p1Sql });
    try {
      for (const badUser of ['', '   ', '__system_internal', 'search', 'pin']) {
        const badRes = await p1App.inject({ method: 'POST', url: '/api/creators', headers: ws1Headers, remoteAddress: '127.0.0.7', payload: { username: badUser } });
        assert.equal(badRes.statusCode, 400, `POST /api/creators must reject "${badUser}" with 400`);
        assert.equal(badRes.json().error, 'BAD_REQUEST');
      }

      const profileWritesBefore = p1Sql.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\s+(?:INTO\s+|FROM\s+)?competitor_profiles\b/i.test(c.sql)).length;
      const foreignPost = await p1App.inject({
        method: 'POST',
        url: '/api/creators',
        headers: ws1Headers,
        remoteAddress: '127.0.0.7',
        payload: { username: 'secret_ws2_handle', display_name: 'Spoofed Name', is_active: false, tracking_mode: 'pulse_only', auto_archive_winning: false }
      });
      assert.equal(foreignPost.statusCode, 200);
      assert.equal(foreignPost.json().competitor.display_name, 'Original WS2 Name', 'Foreign creator display_name must never be overwritten');
      assert.equal(foreignPost.json().competitor.is_active, true, 'Foreign creator is_active must never be overwritten');

      const sharedPost = await p1App.inject({
        method: 'POST',
        url: '/api/creators',
        headers: ws1Headers,
        remoteAddress: '127.0.0.7',
        payload: { username: 'shared_handle', display_name: 'Spoofed Shared', is_active: false }
      });
      assert.equal(sharedPost.statusCode, 200);
      assert.equal(sharedPost.json().competitor.display_name, 'Shared Creator');
      assert.equal(
        p1Sql.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)\s+(?:INTO\s+|FROM\s+)?competitor_profiles\b/i.test(c.sql)).length,
        profileWritesBefore,
        'Cross-tenant / shared POST /api/creators must perform 0 writes on competitor_profiles'
      );
      assert.ok(
        p1Sql.calls.filter((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)).length >= 2,
        'Cross-tenant / shared POST /api/creators must enroll caller in workspace_watchlist'
      );

      // POST /api/creators/status: shared -> 409 CREATOR_SHARED (0 UPDATEs); sole-owned via `account` alias -> 200
      const sharedStatus = await p1App.inject({
        method: 'POST',
        url: '/api/creators/status',
        headers: ws1Headers,
        remoteAddress: '127.0.0.7',
        payload: { account: 'shared_handle', is_active: false }
      });
      assert.equal(sharedStatus.statusCode, 409);
      assert.equal(sharedStatus.json().error, 'CREATOR_SHARED');
      assert.equal(p1Sql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false);

      const soleStatus = await p1App.inject({
        method: 'POST',
        url: '/api/creators/status',
        headers: ws1Headers,
        remoteAddress: '127.0.0.7',
        payload: { account: 'secret_ws1_handle', is_active: false }
      });
      assert.equal(soleStatus.statusCode, 200);
      assert.equal(p1Sql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), true);
    } finally {
      await p1App.close();
    }

    // 3. P1-2: WS1/WS2 GET /api/creators hub isolation, bidirectional GET /api/creators/pins, GET /tracked-pins 404, & alias parity
    const p2Sql = makeMultiTenantSql();
    const p2App = makeTestApp({ sql: p2Sql });
    try {
      const ws1Hub = await p2App.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws1Headers, remoteAddress: '127.0.0.8' });
      assert.equal(ws1Hub.statusCode, 200);
      const ws1Usernames = ws1Hub.json().competitors.map((c) => c.username);
      assert.equal(ws1Usernames.includes('secret_ws2_handle'), false, 'WS1 hub must exclude WS2-only creator #88');
      assert.equal(ws1Usernames.includes('unowned_default'), true, 'WS1 hub must preserve unowned default creator #66');
      assert.equal(ws1Usernames.includes('secret_ws1_handle'), true, 'WS1 hub must include WS1-owned creator #77');
      assert.equal(ws1Usernames.includes('shared_handle'), true, 'WS1 hub must include shared creator #99');
      assert.equal(ws1Hub.json().overview.tracked_profiles, 3, 'WS1 overview must recompute without excluded WS2-only row');

      const ws2Hub = await p2App.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws2Headers, remoteAddress: '127.0.0.8' });
      assert.equal(ws2Hub.statusCode, 200);
      const ws2Usernames = ws2Hub.json().competitors.map((c) => c.username);
      assert.deepEqual(ws2Usernames.sort(), ['secret_ws2_handle', 'shared_handle'], 'WS2 hub must include creators from source_folder_id & workspace_creator_tracked_pins only');

      // Bidirectional GET /api/creators/pins + GET /api/creators/tracked-pins + aliases
      const pinsForeignWs1 = await p2App.inject({ method: 'GET', url: '/api/creators/pins?competitor_id=88', headers: ws1Headers, remoteAddress: '127.0.0.8' });
      assert.equal(pinsForeignWs1.statusCode, 404);
      assert.equal(JSON.stringify(pinsForeignWs1.json()).includes('secret_ws2_handle'), false);

      const pinsForeignWs2 = await p2App.inject({ method: 'GET', url: '/api/creators/pins?id=77', headers: ws2Headers, remoteAddress: '127.0.0.8' });
      assert.equal(pinsForeignWs2.statusCode, 404);
      assert.equal(JSON.stringify(pinsForeignWs2.json()).includes('secret_ws1_handle'), false);
      assert.equal(p2Sql.calls.some((c) => c.sql.includes('FROM universal_master_pins')), false, 'Foreign /api/creators/pins must 404 before querying universal_master_pins');

      // Unscoped WS1 & WS2 GET /api/creators/pins passes workspaceId into listArchivedPins SQL
      const pinsUnscopedWs1 = await p2App.inject({ method: 'GET', url: '/api/creators/pins', headers: ws1Headers, remoteAddress: '127.0.0.8' });
      const pinsUnscopedWs2 = await p2App.inject({ method: 'GET', url: '/api/creators/pins', headers: ws2Headers, remoteAddress: '127.0.0.8' });
      assert.equal(pinsUnscopedWs1.statusCode, 200);
      assert.equal(pinsUnscopedWs2.statusCode, 200);
      const umpQueries = p2Sql.calls.filter((c) => c.sql.includes('FROM universal_master_pins ump'));
      assert.ok(umpQueries.some((c) => c.values.includes(1) && c.sql.includes('NOT EXISTS')), 'Unscoped WS1 /api/creators/pins must bind workspaceId=1 with foreign-only NOT EXISTS');
      assert.ok(umpQueries.some((c) => c.values.includes(2) && c.sql.includes('workspace_creator_tracked_pins')), 'Unscoped WS2 /api/creators/pins must bind workspaceId=2');

      const trackedForeignWs1 = await p2App.inject({ method: 'GET', url: '/api/creators/tracked-pins?competitor_id=88', headers: ws1Headers, remoteAddress: '127.0.0.8' });
      const trackedForeignWs2 = await p2App.inject({ method: 'GET', url: '/api/creators/tracked-pins?username=secret_ws1_handle', headers: ws2Headers, remoteAddress: '127.0.0.8' });
      assert.equal(trackedForeignWs1.statusCode, 404);
      assert.equal(JSON.stringify(trackedForeignWs1.json()).includes('secret_ws2_handle'), false);
      assert.equal(trackedForeignWs2.statusCode, 404);

      // Alias parity: account on seeds/intersections, competitor_id on board-detail
      const seedsAlias404 = await p2App.inject({ method: 'GET', url: '/api/creators/related-pins/seeds?account=secret_ws2_handle', headers: ws1Headers, remoteAddress: '127.0.0.9' });
      const interAlias404 = await p2App.inject({ method: 'GET', url: '/api/creators/related-pins/intersections?account=secret_ws2_handle', headers: ws1Headers, remoteAddress: '127.0.0.9' });
      const boardDetailAlias404 = await p2App.inject({ method: 'GET', url: '/api/creators/board-detail?competitor_id=88&board=Pasta', headers: ws1Headers, remoteAddress: '127.0.0.9' });
      assert.equal(seedsAlias404.statusCode, 404);
      assert.equal(interAlias404.statusCode, 404);
      assert.equal(boardDetailAlias404.statusCode, 404);
      assert.equal(JSON.stringify(boardDetailAlias404.json()).includes('secret_ws2_handle'), false);
    } finally {
      await p2App.close();
    }

    // 4. P1-3 & P2-3: Workflow workspace_id, allowPat (GITHUB_PAT fallback), crawl_mode 400 validation, & alias resolution
    const origFetch = globalThis.fetch;
    const prevGhToken = process.env.GITHUB_TOKEN;
    const prevGhPat = process.env.GITHUB_PAT;
    delete process.env.GITHUB_TOKEN;
    process.env.GITHUB_PAT = 'ghp_pat_fallback_4a3';
    const ghCalls = [];
    globalThis.fetch = async (url, init) => {
      ghCalls.push({
        url: String(url),
        auth: init?.headers?.Authorization || init?.headers?.authorization || '',
        body: init?.body ? JSON.parse(init.body) : null
      });
      return new Response(null, { status: 204 });
    };
    const wfSql = makeMultiTenantSql();
    const wfApp = makeTestApp({ sql: wfSql });
    try {
      const badModeRes = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/dispatch-crawl',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { id: 77, crawl_mode: 'invalid_mode' }
      });
      assert.equal(badModeRes.statusCode, 400, 'Invalid crawl_mode must return 400 BAD_REQUEST');
      assert.equal(badModeRes.json().error, 'BAD_REQUEST');
      assert.equal(ghCalls.length, 0, 'Invalid crawl_mode must perform 0 GitHub API calls');

      const crawlRes = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/dispatch-crawl',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { ids: [77], crawl_mode: 'discovery', target_boards: 'health-and-wellness' }
      });
      assert.equal(crawlRes.statusCode, 200);
      assert.equal(crawlRes.json().dispatched_count, 1);

      const relWfRes = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/related-pins/dispatch-workflow',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { competitor_id: 77, pin_ids: '100000000000077' }
      });
      assert.equal(relWfRes.statusCode, 200);

      const relLiveRes = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/related-pins/harvest-live',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { account: 'secret_ws1_handle', pin_id: '100000000000077' }
      });
      assert.equal(relLiveRes.statusCode, 202);

      const syncBoardsAlias = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/sync-boards',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { id: 77 }
      });
      assert.equal(syncBoardsAlias.statusCode, 202);

      const syncPinsAlias = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/sync-pins?account=secret_ws1_handle',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: {}
      });
      assert.equal(syncPinsAlias.statusCode, 202);

      const boardDetailPostAlias = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/board-detail/sync',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { competitor_id: 77, board: 'healthy-dinners' }
      });
      assert.equal(boardDetailPostAlias.statusCode, 202);

      const batchPatRes = await wfApp.inject({
        method: 'POST',
        url: '/api/creators/fast-refresh',
        headers: ws1Headers,
        remoteAddress: '127.0.0.10',
        payload: { ids: [77] }
      });
      assert.equal(batchPatRes.statusCode, 202);

      assert.equal(ghCalls.length, 7, 'All 7 workflow dispatches must succeed via GITHUB_PAT (allowPat: true)');
      for (const call of ghCalls) {
        assert.equal(call.auth, 'Bearer ghp_pat_fallback_4a3', `Expected GITHUB_PAT bearer auth on ${call.url}`);
        assert.equal(call.body?.inputs?.workspace_id, '1', `Expected workspace_id="1" on ${call.url}`);
        assert.equal(call.body?.inputs?.target_account, 'secret_ws1_handle', `Expected resolved handle on ${call.url}`);
      }
      assert.equal(ghCalls.filter((c) => c.url.includes('related-pins-crawler.yml/dispatches')).length, 2);
      assert.equal(ghCalls.filter((c) => c.url.includes('crawler-pipeline.yml/dispatches')).length, 5);
    } finally {
      await wfApp.close();
      globalThis.fetch = origFetch;
      if (prevGhToken !== undefined) process.env.GITHUB_TOKEN = prevGhToken;
      else delete process.env.GITHUB_TOKEN;
      if (prevGhPat !== undefined) process.env.GITHUB_PAT = prevGhPat;
      else delete process.env.GITHUB_PAT;
    }
  });

  it('enforces Phase 4A.4 P1-1 exact handle & unconditional scopeWid on GET /api/creators/pins, P1-2 atomic POST /api/creators workspace enrollment, and P2-4 creator/board wire URL XSS sanitizers', async () => {
    const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

    // 1. P1-2: Brand-new WS2 & WS1 POST /api/creators (with & without folder_id + 404 foreign folder_id) -> immediate hub/detail/sync/dispatch visibility + WS1 isolation
    const stateProfiles = [];
    const stateWatchlist = [];
    const stateFci = [];
    const stateFolders = [
      { id: 11, workspace_id: 1, name: 'WS1 Folder', metadata: {} },
      { id: 22, workspace_id: 2, name: 'WS2 Folder', metadata: {} }
    ];
    let nextProfId = 500;
    const statefulSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        const fid = Number(vals[0]);
        const wid = vals.length > 1 ? Number(vals[1]) : null;
        return stateFolders.filter((f) => f.id === fid && (wid === null || f.workspace_id === wid));
      }
      if (/INSERT INTO competitor_profiles/i.test(q)) {
        const uname = String(vals[0]).toLowerCase();
        let row = stateProfiles.find((p) => p.username === uname);
        if (!row) {
          row = {
            id: nextProfId++,
            username: uname,
            display_name: vals[1] || uname,
            is_active: vals[3] !== false,
            avatar_url: 'https://i.pinimg.com/avatars/safe.jpg',
            website_url: 'https://example.com',
            monthly_reach: 12000,
            profile_views: 30000,
            total_pins: 5,
            metadata: {}
          };
          stateProfiles.push(row);
        }
        return [row];
      }
      if (/INSERT INTO workspace_watchlist/i.test(q)) {
        const wid = Number(vals[0]);
        const key = String(vals[1]).toLowerCase();
        if (!stateWatchlist.some((w) => w.workspace_id === wid && w.entity_key === key)) {
          stateWatchlist.push({ workspace_id: wid, entity_type: 'creator', entity_key: key });
        }
        return [];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        const cid = Number(vals[2]);
        if (!stateFci.some((f) => f.folder_id === fid && f.competitor_id === cid)) {
          stateFci.push({ folder_id: fid, workspace_id: wid, competitor_id: cid });
        }
        return [];
      }
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const targetId = vals[0] !== null && vals[0] !== undefined ? Number(vals[0]) : null;
        const targetUser = String(vals[2] || '').toLowerCase();
        const wid = Number(vals[vals.length - 1]);
        const prof = stateProfiles.find((p) => (targetId && p.id === targetId) || (targetUser && p.username === targetUser));
        const uname = prof?.username || targetUser;
        const pid = prof?.id || targetId;
        const ownerWids = new Set();
        for (const w of stateWatchlist) {
          if (w.entity_key === uname) ownerWids.add(w.workspace_id);
        }
        for (const f of stateFci) {
          if (pid && f.competitor_id === pid) ownerWids.add(f.workspace_id);
        }
        const owned = ownerWids.has(wid);
        const other = [...ownerWids].filter((w) => w !== wid).length;
        return [{ owned, other_workspace_count: other }];
      }
      if (q.includes('SELECT workspace_id, LOWER(LTRIM(BTRIM(entity_key)')) {
        return stateWatchlist.map((w) => ({ workspace_id: w.workspace_id, handle: w.entity_key }));
      }
      if (q.includes('SELECT LOWER(TRIM(entity_key)) AS handle') && q.includes('FROM workspace_watchlist')) {
        const wid = Number(vals[0]);
        return stateWatchlist.filter((w) => w.workspace_id === wid).map((w) => ({ handle: w.entity_key }));
      }
      if (q.includes('SELECT kf.workspace_id, fci.competitor_id')) {
        return stateFci.map((f) => {
          const p = stateProfiles.find((x) => x.id === f.competitor_id);
          return { workspace_id: f.workspace_id, competitor_id: f.competitor_id, handle: p?.username || '' };
        });
      }
      if (q.includes('SELECT DISTINCT fci.competitor_id') && q.includes('FROM folder_competitor_items')) {
        const wid = Number(vals[0]);
        return stateFci.filter((f) => f.workspace_id === wid).map((f) => {
          const p = stateProfiles.find((x) => x.id === f.competitor_id);
          return { competitor_id: f.competitor_id, handle: p?.username || '' };
        });
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        const arg = vals[0];
        return stateProfiles.filter((p) => p.id === Number(arg) || p.username === String(arg || '').toLowerCase());
      }
      if (q.includes('FROM competitor_profiles') && q.includes('total_profiles')) {
        return [{ total_profiles: stateProfiles.length, active_count: stateProfiles.length, paused_count: 0, total_audience: 12000 * stateProfiles.length, total_impressions: 30000 * stateProfiles.length, combined_reach: 12000 * stateProfiles.length, total_pins_tracked: 5 * stateProfiles.length }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('ORDER BY')) {
        return stateProfiles;
      }
      return [];
    });

    const origFetch = globalThis.fetch;
    const prevPat = process.env.GITHUB_PAT;
    const prevTok = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    process.env.GITHUB_PAT = 'ghp_pat_4a4_test';
    const dispatchedPayloads = [];
    globalThis.fetch = async (url, init) => {
      dispatchedPayloads.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      return new Response(null, { status: 204 });
    };
    const enrollApp = makeTestApp({ sql: statefulSql });
    try {
      // Foreign folder_id -> 404 with 0 writes; invalid folder_id -> 400 with 0 writes
      const badFidRes = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'never_created', folder_id: 'not_an_id' } });
      assert.equal(badFidRes.statusCode, 400);
      const foreignFidRes = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'never_created', folder_id: 11 } });
      assert.equal(foreignFidRes.statusCode, 404);
      assert.equal(stateProfiles.length, 0);

      // Brand-new WS2 creator without folder_id + with folder_id=22
      const ws2Create1 = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2' } });
      const ws2Create2 = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2_folder', folder_id: 22 } });
      const ws1Create = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws1Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws1', folder_id: 11 } });
      assert.equal(ws2Create1.statusCode, 200);
      assert.equal(ws2Create2.statusCode, 200);
      assert.equal(ws1Create.statusCode, 200);
      assert.ok(stateWatchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'brand_new_ws2'));
      assert.ok(stateFci.some((f) => f.workspace_id === 2 && f.folder_id === 22));
      assert.ok(stateWatchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'brand_new_ws1'));

      // Immediate read/detail/sync/dispatch visibility in WS2 + strict exclusion of WS2 creators from WS1!
      const ws2List = await enrollApp.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws2Headers, remoteAddress: '127.0.0.11' });
      assert.deepEqual(ws2List.json().competitors.map((c) => c.username).sort(), ['brand_new_ws2', 'brand_new_ws2_folder']);
      const ws1List = await enrollApp.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws1Headers, remoteAddress: '127.0.0.11' });
      assert.deepEqual(ws1List.json().competitors.map((c) => c.username), ['brand_new_ws1'], 'WS1 hub must exclude WS2 brand-new creators');

      const ws2Detail = await enrollApp.inject({ method: 'GET', url: '/api/creators/detail?username=brand_new_ws2', headers: ws2Headers, remoteAddress: '127.0.0.11' });
      assert.equal(ws2Detail.statusCode, 200);
      const ws2Sync = await enrollApp.inject({ method: 'POST', url: '/api/creators/sync', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2' } });
      assert.equal(ws2Sync.statusCode, 202);
      const ws2Crawl = await enrollApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2', crawl_mode: 'discovery' } });
      assert.equal(ws2Crawl.statusCode, 200);
      assert.equal(dispatchedPayloads.length, 2);
      assert.ok(dispatchedPayloads.every((d) => d.body?.inputs?.workspace_id === '2' && d.body?.inputs?.target_account === 'brand_new_ws2'));
    } finally {
      await enrollApp.close();
      globalThis.fetch = origFetch;
      if (prevTok !== undefined) process.env.GITHUB_TOKEN = prevTok;
      else delete process.env.GITHUB_TOKEN;
      if (prevPat !== undefined) process.env.GITHUB_PAT = prevPat;
      else delete process.env.GITHUB_PAT;
    }

    // 2. P1-1: GET /api/creators/pins Attack Vector A (@chef vs @secret_chef_ws1) & Attack Vector B (3-char 'sec' vs 'secret_chef_ws1') + WS1 cbp/watchlist exclusion
    const vecSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const targetUser = String(vals[2] || '').toLowerCase();
        const wid = Number(vals[vals.length - 1]);
        if (targetUser === 'chef' || targetUser === 'sec') {
          return wid === 2 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
        }
        return wid === 1 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        const arg = String(vals[0] || '').toLowerCase();
        if (arg === 'chef') return [{ id: 201, username: 'chef' }];
        if (arg === 'sec') return [{ id: 202, username: 'sec' }];
        return [{ id: 101, username: 'secret_chef_ws1' }];
      }
      if (q.includes('FROM universal_master_pins ump')) {
        if (q.includes('COUNT(*)')) return [{ total: 1 }];
        return [{
          pin_id: '100000000000201',
          account_username: 'chef',
          title: 'Safe &amp; Clean',
          link: '&#106;avascript:alert(1)',
          image_url: 'javascript:alert(2)',
          saves: 40,
          repins: 10
        }];
      }
      return [];
    });
    const vecApp = makeTestApp({ sql: vecSql });
    try {
      const vecARes = await vecApp.inject({ method: 'GET', url: '/api/creators/pins?account=chef', headers: ws2Headers, remoteAddress: '127.0.0.12' });
      const vecBRes = await vecApp.inject({ method: 'GET', url: '/api/creators/pins?account=sec', headers: ws2Headers, remoteAddress: '127.0.0.12' });
      const ws1UnscopedRes = await vecApp.inject({ method: 'GET', url: '/api/creators/pins', headers: ws1Headers, remoteAddress: '127.0.0.12' });
      assert.equal(vecARes.statusCode, 200);
      assert.equal(vecBRes.statusCode, 200);
      assert.equal(ws1UnscopedRes.statusCode, 200);

      // P2-4 check on GET /api/creators/pins: both link & image_url XSS stripped!
      assert.equal(vecARes.json().pins[0].link, '');
      assert.equal(vecARes.json().pins[0].image_url, '');

      const umpCalls = vecSql.calls.filter((c) => c.sql.includes('FROM universal_master_pins ump') && !c.sql.includes('COUNT(*)'));
      assert.equal(umpCalls.length, 3);
      for (const c of umpCalls) {
        assert.equal(/creator_username[^)]*\)\s*LIKE/i.test(c.sql), false, 'P1-1: creator_username must NEVER use substring LIKE');
        assert.ok(c.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = "), 'P1-1: creator_username must use exact idx_ump_creator_clean equality');
        assert.ok(c.sql.includes('JOIN competitor_profiles cp_acc ON cp_acc.id = cbp.competitor_id'), 'P1-1: account filter must include exact competitor_board_pins match');
      }
      // Attack Vector A (@chef) & B ('sec'): scopeWid === 2 unconditionally (never NULL!), exact handle bound without % wildcards!
      assert.ok(umpCalls[0].values.includes('chef') && !umpCalls[0].values.includes('%chef%'));
      assert.ok(umpCalls[0].values.includes(2), 'Attack Vector A: scopeWid must stay 2 even when account is provided');
      assert.ok(umpCalls[1].values.includes('sec') && !umpCalls[1].values.includes('%sec%'));
      assert.ok(umpCalls[1].values.includes(2), 'Attack Vector B: scopeWid must stay 2 even when account is provided');
      // WS1 scopeWid=1 includes both competitor_board_pins exclusion AND workspace_watchlist exact exclusion
      assert.ok(umpCalls[2].values.includes(1));
      assert.ok(umpCalls[2].sql.includes('OR EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.pin_id = ump.pin_id AND cbp.competitor_id = cp.id)'));
      assert.ok(umpCalls[2].sql.includes('ww.workspace_id <> 1 AND ww.entity_type = \'creator\' AND LOWER(LTRIM(BTRIM(ww.entity_key), \'@\'))'));
    } finally {
      await vecApp.close();
    }

    // 3. P2-4: Wire URL XSS sanitization across GET /api/creators, /detail, /boards, /board-detail, & /all-pins + /top-urls
    const xssWireSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        return [{ owned: true, other_workspace_count: 0 }];
      }
      if (q.includes('SELECT LOWER(TRIM(entity_key)) AS handle') && q.includes('FROM workspace_watchlist')) {
        return [{ handle: 'xss_chef' }];
      }
      if (q.includes('FROM paged_urls')) {
        return [{
          clean_slug: '/pasta',
          sample_url: '&#106;avascript:alert(10)',
          top_pin_image: 'javascript:alert(11)',
          domain: 'example.com',
          pin_count: 1,
          total_count: 1,
          ranked_keywords: []
        }];
      }
      if (q.includes('SELECT DISTINCT ON (LOWER(TRIM(board_name)))')) {
        return [{ b_name: 'xss & board', image_url: '&#106;avascript:alert(7)' }];
      }
      if (q.includes('universal_master_pins') && q.includes('image_url') && !q.includes('SELECT COUNT(*)')) {
        return [{
          pin_id: '100000000000333',
          title: 'Pin',
          description: '',
          board_name: 'XSS Board',
          image_url: '&#106;avascript:alert(8)',
          destination_url: 'javascript:alert(9)',
          clean_domain: 'example.com',
          save_count: 10,
          repin_count: 2,
          full_count: 1,
          total_count: 1
        }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('total_profiles')) {
        return [{ total_profiles: 1, active_count: 1, paused_count: 0, total_audience: 1000, total_impressions: 2000, combined_reach: 1000, total_pins_tracked: 3 }];
      }
      if (q.includes('FROM competitor_profiles')) {
        return [{
          id: 333,
          username: 'xss_chef',
          display_name: 'XSS &amp; Chef',
          avatar_url: '&#106;avascript:alert(1)',
          website_url: 'javascript:alert(2)',
          monthly_reach: 1000,
          profile_views: 2000,
          total_pins: 3,
          metadata: {}
        }];
      }
      if (q.includes('FROM competitor_boards') || q.includes('FROM deduped')) {
        return [
          {
            id: 1,
            board_id: 'b_xss',
            name: 'XSS &amp; Board',
            url: '&#106;avascript:alert(3)',
            image_cover_url: 'javascript:alert(4)',
            board_vase: [{ text: 'Pasta &amp; Sauce', link: '&#106;avascript:alert(5)', image_url: 'javascript:alert(6)' }],
            pin_count: 10,
            follower_count: 5,
            metadata: {
              image_cover_url: 'javascript:alert(1)',
              board_vase: [{ text: 'Meta XSS', link: '&#106;avascript:alert(1)', image_url: 'javascript:alert(1)' }]
            }
          },
          {
            id: 2,
            board_id: 'b_safe',
            name: 'Dinner Recipes',
            url: '/chef/dinner-recipes/',
            image_cover_url: 'https://i.pinimg.com/736x/aa/bb/cc/safe.jpg',
            board_vase: [{ text: 'Easy Dinner', link: '/ideas/easy-dinner/123/', image_url: 'https://i.pinimg.com/236x/aa/bb/cc/safe.jpg' }],
            pin_count: 8,
            follower_count: 2,
            metadata: {}
          }
        ];
      }
      return vals ? [] : [];
    });
    const xssApp = makeTestApp({ sql: xssWireSql });
    try {
      const hubWs1 = await xssApp.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws1Headers, remoteAddress: '127.0.0.13' });
      const hubWs2 = await xssApp.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws2Headers, remoteAddress: '127.0.0.13' });
      assert.equal(hubWs1.json().competitors[0].avatar_url, null);
      assert.equal(hubWs1.json().competitors[0].website_url, null);
      assert.equal(hubWs2.json().competitors[0].avatar_url, null);
      assert.equal(hubWs2.json().competitors[0].website_url, null);

      const detRes = await xssApp.inject({ method: 'GET', url: '/api/creators/detail?id=333', headers: ws1Headers, remoteAddress: '127.0.0.13' });
      assert.equal(detRes.statusCode, 200);
      assert.equal(detRes.json().profile.avatar_url, null);
      assert.equal(detRes.json().profile.website_url, null);
      assert.equal(detRes.json().boards[0].url, null);
      assert.equal(detRes.json().boards[0].image_cover_url, null);
      assert.equal(detRes.json().boards[0].board_vase[0].link, '');
      assert.equal(detRes.json().boards[0].board_vase[0].image_url, '');

      const brdsRes = await xssApp.inject({ method: 'GET', url: '/api/creators/boards?username=xss_chef', headers: ws1Headers, remoteAddress: '127.0.0.13' });
      assert.equal(brdsRes.statusCode, 200);
      const brdsRawJson = JSON.stringify(brdsRes.json());
      assert.equal(/javascript:|&#106;avascript:/i.test(brdsRawJson), false, 'GET /api/creators/boards must strip raw metadata XSS URLs completely from wire JSON');
      assert.equal(brdsRes.json().boards[0].metadata, undefined, 'GET /api/creators/boards must not leak raw metadata JSONB');
      assert.equal(brdsRes.json().boards[0].url, null);
      assert.equal(brdsRes.json().boards[0].image_cover_url, null);
      assert.equal(brdsRes.json().boards[0].board_vase[0].link, '');
      assert.equal(brdsRes.json().boards[0].board_vase[0].image_url, '');
      assert.equal(brdsRes.json().boards[1].url, '/chef/dinner-recipes/');
      assert.equal(brdsRes.json().boards[1].image_cover_url, 'https://i.pinimg.com/736x/aa/bb/cc/safe.jpg');
      assert.equal(brdsRes.json().boards[1].board_vase[0].link, '/ideas/easy-dinner/123/');

      const bDetRes = await xssApp.inject({ method: 'GET', url: '/api/creators/board-detail?username=xss_chef&board=XSS', headers: ws1Headers, remoteAddress: '127.0.0.13' });
      assert.equal(bDetRes.statusCode, 200);
      assert.equal(bDetRes.json().board.url, null);
      assert.equal(bDetRes.json().board.image_cover_url, null);
      assert.equal(bDetRes.json().board.board_vase[0].link, '');
      assert.equal(bDetRes.json().board.board_vase[0].image_url, '');

      const allPinsRes = await listCompetitorAccountPins(xssWireSql, 333, { workspaceId: 1 });
      assert.equal(allPinsRes.pins[0].image_url, '');
      assert.equal(allPinsRes.pins[0].destination_url, '');
      const topUrlsRes = await getTopDestinationUrls(xssWireSql, 333, { workspaceId: 1 });
      assert.equal(topUrlsRes.urls[0].sample_url, '');
      assert.equal(topUrlsRes.urls[0].top_pin_image, '');
      const topUrlPinsRes = await getTopDestinationUrlPins(xssWireSql, 333, { workspaceId: 1, slug: '/pasta' });
      assert.equal(topUrlPinsRes.pins[0].image_url, '');
      assert.equal(topUrlPinsRes.pins[0].destination_url, '');
    } finally {
      await xssApp.close();
    }
  });

  it('enforces Phase 4A.5 P2-3 WS1 folder-linked creator protection on GET /api/creators/pins, P2-4(A) stale source_folder_id cleanup, and P2-4(B) unowned default WS1 preservation on wid>1 co-enrollment', async () => {
    const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

    // 1. P2-3: GET /api/creators/pins (WS1) protects WS1 folder-linked / source_folder_id / tracked-pin creators from standalone WS2 watchlist exclusion
    const p23Sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
      }
      if (q.includes('FROM universal_master_pins ump')) {
        return q.includes('SELECT COUNT(*)') ? [{ total: 1 }] : [{ pin_id: '100000000000701', account_username: 'ws1_folder_creator', title: 'Folder Pin', saves: 20, repins: 5 }];
      }
      return [];
    });
    const p23App = makeTestApp({ sql: p23Sql });
    try {
      const res = await p23App.inject({ method: 'GET', url: '/api/creators/pins?limit=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
      assert.equal(res.statusCode, 200);
      const umpQueries = p23Sql.calls.filter((c) => c.sql.includes('FROM universal_master_pins ump'));
      assert.equal(umpQueries.length, 2, 'Both SELECT and COUNT(*) queries must execute');
      for (const qObj of umpQueries) {
        assert.ok(qObj.sql.includes('AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = 1 AND wctp.pin_id = ump.pin_id)'));
        assert.ok(qObj.sql.includes('SELECT 1 FROM competitor_profiles cp_ws1'));
        assert.ok(qObj.sql.includes('fci.competitor_id = cp_ws1.id AND kf.workspace_id = 1'));
        assert.ok(qObj.sql.includes('kf.id = cp_ws1.source_folder_id AND kf.workspace_id = 1'));
        assert.ok(qObj.sql.includes('wctp.workspace_id = 1 AND wctp.competitor_id = cp_ws1.id'));
      }
    } finally {
      await p23App.close();
    }

    // 2. P2-4(A): WS1 DELETE /api/creators on shared creator AND unlinkCreatorFromFolder clear stale source_folder_id
    const delSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
      }
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        return [{ owned: true, other_workspace_count: 1 }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 77, username: 'shared_with_source_folder' }];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 11, workspace_id: 1, name: 'WS1 Folder' }];
      }
      if (q.includes('DELETE FROM folder_competitor_items')) return [{ id: 901 }];
      return [];
    });
    const delApp = makeTestApp({ sql: delSql });
    try {
      const delRes = await delApp.inject({ method: 'DELETE', url: '/api/creators?id=77', headers: ws1Headers, remoteAddress: '127.0.0.14' });
      assert.equal(delRes.statusCode, 200);
      assert.equal(delRes.json().unlinked_only, true);
      assert.equal(delRes.json().purged, false);
      const clearSourceCall = delSql.calls.find((c) => /UPDATE competitor_profiles cp[\s\S]*SET source_folder_id = NULL/i.test(c.sql));
      assert.ok(clearSourceCall, 'deleteCompetitor must clear cp.source_folder_id = NULL when owned by deleted workspace or dangling');
      assert.ok(clearSourceCall.values.includes(77) && clearSourceCall.values.includes(1));

      await unlinkCreatorFromFolder(delSql, 11, 77, { workspaceId: 1 });
      const unlinkClearCall = delSql.calls.find((c) => /UPDATE competitor_profiles SET source_folder_id = NULL/i.test(c.sql));
      assert.ok(unlinkClearCall, 'unlinkCreatorFromFolder must clear source_folder_id = NULL when matching unlinked folder');
      assert.deepEqual(unlinkClearCall.values, [77, 11]);
    } finally {
      await delApp.close();
    }

    // 3. P2-4(B): WS2 co-enrollment of unowned default WS1 creator preserves WS1 across ALL 4 entry points,
    //    while WS2 co-enrollment of WS3-private creator NEVER enrolls WS1
    const profiles = [
      { id: 66, username: 'unowned_default_api', display_name: 'Unowned API', is_active: true, source_folder_id: null },
      { id: 67, username: 'unowned_default_folder', display_name: 'Unowned Folder', is_active: true, source_folder_id: null },
      { id: 68, username: 'unowned_default_bulk', display_name: 'Unowned Bulk', is_active: true, source_folder_id: null },
      { id: 69, username: 'unowned_default_wl', display_name: 'Unowned WL', is_active: true, source_folder_id: null },
      { id: 70, username: 'unowned_default_track', display_name: 'Unowned Track', is_active: true, source_folder_id: null },
      { id: 88, username: 'ws3_private_creator', display_name: 'WS3 Private', is_active: true, source_folder_id: null }
    ];
    const watchlist = [{ workspace_id: 3, entity_type: 'creator', entity_key: 'ws3_private_creator' }];
    const fci = [];
    const folders = [{ id: 22, workspace_id: 2, name: 'WS2 Folder', metadata: {} }];

    const coSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 },
          { id: 3, name: 'Workspace 3', slug: 'ws-3', icon: 'star', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return folders.filter((f) => f.id === Number(vals[0]) && f.workspace_id === Number(vals[1]));
      }
      // preserveUnownedWs1CreatorIfNeeded lookup
      if (q.includes('FROM competitor_profiles cp') && q.includes('AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)')) {
        const cid = vals[0] !== null ? Number(vals[0]) : null;
        const uname = String(vals[2] || '').toLowerCase();
        const match = profiles.find((p) => (cid && p.id === cid) || (uname && p.username === uname));
        if (!match) return [];
        const hasAnyOwner = watchlist.some((w) => w.entity_key === match.username) || fci.some((f) => f.competitor_id === match.id) || Boolean(match.source_folder_id);
        return hasAnyOwner ? [] : [{ id: match.id, username: match.username }];
      }
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const targetId = vals[0] !== null ? Number(vals[0]) : null;
        const targetUser = String(vals[2] || '').toLowerCase();
        const wid = Number(vals[vals.length - 1]);
        const prof = profiles.find((p) => (targetId && p.id === targetId) || (targetUser && p.username === targetUser));
        const uname = prof?.username || targetUser;
        const ownerWids = new Set([
          ...watchlist.filter((w) => w.entity_key === uname).map((w) => w.workspace_id),
          ...fci.filter((f) => prof && f.competitor_id === prof.id).map((f) => f.workspace_id)
        ]);
        return [{ owned: ownerWids.has(wid), other_workspace_count: [...ownerWids].filter((w) => w !== wid).length }];
      }
      if (/INSERT INTO workspace_watchlist/i.test(q)) {
        const isHardcodedWs1 = q.includes("VALUES (1, 'creator'");
        const wid = isHardcodedWs1 ? 1 : Number(vals[0]);
        const key = isHardcodedWs1 ? String(vals[0]).toLowerCase() : String(vals[2] || vals[1]).toLowerCase();
        if (!watchlist.some((w) => w.workspace_id === wid && w.entity_key === key)) {
          watchlist.push({ workspace_id: wid, entity_type: 'creator', entity_key: key });
        }
        return [{ id: watchlist.length, workspace_id: wid, entity_type: 'creator', entity_key: key, sweep_mode: 'metrics_only', is_paused: false }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) {
        if (q.includes('WITH target_handles')) {
          const names = Array.isArray(vals[0]) ? vals[0] : [];
          return names.map((u) => {
            const p = profiles.find((x) => x.username === u);
            if (p && !fci.some((f) => f.folder_id === 22 && f.competitor_id === p.id)) {
              fci.push({ folder_id: 22, workspace_id: 2, competitor_id: p.id });
            }
            return { folder_id: 22, competitor_id: p?.id || 0 };
          });
        }
        const [fid, wid, cid] = [Number(vals[0]), Number(vals[1]), Number(vals[2])];
        if (!fci.some((f) => f.folder_id === fid && f.competitor_id === cid)) {
          fci.push({ folder_id: fid, workspace_id: wid, competitor_id: cid });
        }
        return [{ folder_id: fid, workspace_id: wid, competitor_id: cid }];
      }
      if (/INSERT INTO competitor_profiles/i.test(q)) {
        const uname = String(vals[0]).toLowerCase();
        const found = profiles.find((p) => p.username === uname);
        return [found || { id: 999, username: uname }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        const arg = vals[0];
        return profiles.filter((p) => p.id === Number(arg) || p.username === String(arg || '').toLowerCase());
      }
      return [];
    });

    const coApp = makeTestApp({ sql: coSql });
    try {
      // Entry point 1: WS2 POST /api/creators on unowned default WS1 creator (#66) -> preserves WS1 + enrolls WS2 (0 competitor_profiles writes!)
      const coRes = await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'unowned_default_api' } });
      assert.equal(coRes.statusCode, 200);
      assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_api'), 'WS1 must be preserved when WS2 co-enrolls unowned default creator via POST /api/creators');
      assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'unowned_default_api'));
      assert.equal(coSql.calls.some((c) => /INSERT INTO competitor_profiles/i.test(c.sql)), false);

      // Entry point 2: WS2 POST /api/creators on WS3-private creator (#88) -> enrolls WS2 ONLY, NEVER WS1!
      const ws3CoRes = await coApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.15', payload: { username: 'ws3_private_creator' } });
      assert.equal(ws3CoRes.statusCode, 200);
      assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false, 'WS2 co-enrolling WS3-private creator must NEVER enroll WS1');
      assert.ok(watchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'ws3_private_creator'));

      // Entry point 3: linkCreatorToFolder & bulkPulseTrackFolderCreators
      await linkCreatorToFolder(coSql, 22, 67, { workspaceId: 2 });
      assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_folder'), 'linkCreatorToFolder must preserve unowned WS1 creator');
      await linkCreatorToFolder(coSql, 22, 88, { workspaceId: 2 });
      assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false);

      await bulkPulseTrackFolderCreators(coSql, 22, { usernames: ['unowned_default_bulk'], sync_now: false }, { workspaceId: 2 });
      assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_bulk'), 'bulkPulseTrackFolderCreators must preserve unowned WS1 creator');

      // Entry point 4: upsertWatchlistItem & direct trackCompetitor
      await upsertWatchlistItem(coSql, { workspaceId: 2, entityType: 'creator', entityKey: 'unowned_default_wl' });
      assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_wl'), 'upsertWatchlistItem must preserve unowned WS1 creator');
      await upsertWatchlistItem(coSql, { workspaceId: 2, entityType: 'creator', entityKey: 'ws3_private_creator' });
      assert.equal(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'ws3_private_creator'), false);

      await trackCompetitor(coSql, { username: 'unowned_default_track', workspaceId: 2 });
      assert.ok(watchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'unowned_default_track'), 'trackCompetitor must preserve unowned WS1 creator');

      // Dummy-mock safety check: [{}] without string username never triggers WS1 insert
      const dummySql = createMockSql(() => [{}]);
      const dummyRes = await preserveUnownedWs1CreatorIfNeeded(dummySql, { workspaceId: 2, username: 'any_handle' });
      assert.equal(dummyRes.preservedWs1, false);
      assert.equal(dummySql.calls.some((c) => /INSERT INTO workspace_watchlist/i.test(c.sql)), false);
    } finally {
      await coApp.close();
    }
  });

  it('enforces Phase 4A.6 P2-1 bulk-remove source_folder_id cleanup & autoDiscover WS1 preservation, plus P2-4/P2-5/P3-3 wire-JSON URL sanitization across all 9 creator/workspace serializers', async () => {
    const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const xssJs = 'javascript:alert(1)';
    const xssEntity = '&#106;avascript:alert(1)';
    const xssTab = 'java&#x09;script:alert(1)';
    const xssEvilProtoRel = '//evil.example.com/xss.jpg';
    const xssBackslash = '/\\evil.example.com/xss';
    const safePinProtoRel = '//i.pinimg.com/736x/ab/cd.jpg';
    const expectedSafePinUrl = 'https://i.pinimg.com/736x/ab/cd.jpg';
    const dangerousRe = /javascript:|&#106;avascript:|java&#x09;script:|&#01;javascript:|data:text\/html|vbscript:|evil\.example\.com/i;

    // 1. P2-1(A): POST /api/folders/:id/creators/bulk-remove clears stale competitor_profiles.source_folder_id = NULL
    const bulkRemSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 14, workspace_id: 1, name: 'Bulk Remove Campaign', metadata: {} }];
      }
      if (q.includes('WITH creator_workspaces')) {
        return [{ owned: true, other_workspace_count: 0 }];
      }
      if (q.includes('FROM competitor_profiles')) {
        return [{ id: 77, username: 'c77' }];
      }
      if (q.includes('DELETE FROM folder_competitor_items')) {
        return [{ competitor_id: 77 }, { competitor_id: 78 }];
      }
      return [];
    });
    const bulkRemApp = makeTestApp({ sql: bulkRemSql });
    try {
      const res = await bulkRemApp.inject({
        method: 'POST',
        url: '/api/folders/14/creators/bulk-remove',
        headers: ws1Headers,
        remoteAddress: '127.0.0.16',
        payload: { competitor_ids: [77, 78] }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().removed_count, 2);
      const delIdx = bulkRemSql.calls.findIndex((c) => /DELETE FROM folder_competitor_items/i.test(c.sql));
      const clrIdx = bulkRemSql.calls.findIndex((c) => /UPDATE competitor_profiles SET source_folder_id = NULL/i.test(c.sql));
      assert.ok(delIdx >= 0 && clrIdx > delIdx, 'bulk-remove must clear competitor_profiles.source_folder_id = NULL after DELETE');
      assert.deepEqual(bulkRemSql.calls[clrIdx].values, [[77, 78], 14]);
    } finally {
      await bulkRemApp.close();
    }

    // 2. P2-1(B) & avatar_url control-char strip: autoDiscoverFolderCreatorsForKeyword preserves unowned WS1 creators on wid>1;
    //    listFolderCreators & listFolderCreatorsWithDiscovery sanitize avatar_url
    const folderCreatorsSql = createMockSql((q) => {
      if (q.includes('FROM keyword_folder_items kfi JOIN keyword_folders f')) {
        return [{ id: 22, name: 'WS2 Auto Campaign', metadata: {}, workspace_id: 2 }];
      }
      if (q.includes('INSERT INTO folder_competitor_items')) {
        return [{ id: 501 }];
      }
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 22, workspace_id: 2, name: 'WS2 Auto Campaign', metadata: {} }];
      }
      if (q.includes('FROM folder_competitor_items fci') && q.includes('ORDER BY fci.added_at DESC')) {
        return [
          { competitor_id: 101, username: 'tab_xss_creator', display_name: 'Tab XSS', avatar_url: xssTab, monthly_reach: 5000, profile_views: 10000 },
          { competitor_id: 102, username: 'evil_proto_creator', display_name: 'Evil Proto', avatar_url: xssEvilProtoRel, monthly_reach: 5000, profile_views: 10000 },
          { competitor_id: 103, username: 'safe_pin_creator', display_name: 'Safe Pin', avatar_url: safePinProtoRel, monthly_reach: 5000, profile_views: 10000 }
        ];
      }
      if (q.includes('WITH all_folder_pins AS') && q.includes('FROM folder_creators_serp fcs')) {
        return [
          { id: '101', competitor_id: 101, username: 'tab_xss_creator', display_name: 'Tab XSS', avatar_url: xssTab, monthly_reach: 5000, profile_views: 10000, is_linked: true, pin_count: 3 },
          { id: '103', competitor_id: 103, username: 'safe_pin_creator', display_name: 'Safe Pin', avatar_url: safePinProtoRel, monthly_reach: 5000, profile_views: 10000, is_linked: true, pin_count: 2 }
        ];
      }
      return [];
    });
    const autoRes = await autoDiscoverFolderCreatorsForKeyword(folderCreatorsSql, 900);
    assert.equal(autoRes.discovered, 1);
    const autoInsertCall = folderCreatorsSql.calls.find((c) => c.sql.includes('INSERT INTO folder_competitor_items'));
    assert.ok(autoInsertCall, 'autoDiscoverFolderCreatorsForKeyword must execute folder_competitor_items CTE');
    assert.ok(autoInsertCall.sql.includes('cp.source_folder_id'), 'alive_target_profiles must select cp.source_folder_id');
    assert.ok(autoInsertCall.sql.includes('preserved_ws1 AS (') && autoInsertCall.sql.includes("SELECT 1, 'creator'"), 'autoDiscover must include preserved_ws1 CTE');
    assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = atp.id)'));
    assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww'));
    assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = atp.source_folder_id)'));
    assert.ok(autoInsertCall.sql.includes('AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = atp.id)'));

    const listedCreators = await listFolderCreators(folderCreatorsSql, 22, { workspaceId: 2 });
    assert.equal(listedCreators[0].avatar_url, null, 'listFolderCreators must strip tab-obfuscated javascript: avatar_url');
    assert.equal(listedCreators[1].avatar_url, null, 'listFolderCreators must reject non-Pinterest protocol-relative avatar_url');
    assert.equal(listedCreators[2].avatar_url, expectedSafePinUrl, 'listFolderCreators must promote Pinterest CDN protocol-relative avatar_url');

    const discoveredCreators = await listFolderCreatorsWithDiscovery(folderCreatorsSql, 22, { workspaceId: 2 });
    assert.equal(discoveredCreators.all_creators[0].avatar_url, null);
    assert.equal(discoveredCreators.all_creators[1].avatar_url, expectedSafePinUrl);

    // 3. Wire-JSON URL sweep across all 9 creator & workspace serializers
    const sweepSql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
        return [{ id: 10, workspace_id: 1, name: 'URL Sweep Campaign', metadata: {} }];
      }
      if (q.includes('FROM campaign_tracked_pins ctp')) {
        return [
          { folder_id: 10, workspace_id: 1, pin_id: '100000000000801', source_type: 'search', title: 'XSS Pin', image_url: xssTab, destination_url: xssJs },
          { folder_id: 10, workspace_id: 1, pin_id: '100000000000802', source_type: 'search', title: 'Evil Proto Pin', image_url: xssEvilProtoRel, destination_url: xssBackslash },
          { folder_id: 10, workspace_id: 1, pin_id: '100000000000803', source_type: 'search', title: 'Safe Pin', image_url: safePinProtoRel, destination_url: 'https://example.com/recipe' }
        ];
      }
      if (q.includes('FROM campaign_pin_graph_seeds s')) {
        return [
          { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000811', title: 'Seed 1', image_url: xssEntity },
          { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000812', title: 'Seed 2', image_url: xssEvilProtoRel },
          { folder_id: 10, workspace_id: 1, seed_pin_id: '100000000000813', title: 'Seed 3', image_url: safePinProtoRel }
        ];
      }
      if (q.includes('SELECT COUNT(*)::int AS total') && q.includes('FROM public.workspace_creator_tracked_pins') && !q.includes('WITH direct_pins')) {
        return [{ total: 3 }];
      }
      if (q.includes('FROM public.workspace_creator_tracked_pins t')) {
        return [
          { workspace_id: 1, competitor_id: 333, pin_id: '100000000000821', title: 'Tracked 1', image_url: xssTab, destination_url: xssEntity },
          { workspace_id: 1, competitor_id: 333, pin_id: '100000000000822', title: 'Tracked 2', image_url: xssEvilProtoRel, destination_url: xssBackslash },
          { workspace_id: 1, competitor_id: 333, pin_id: '100000000000823', title: 'Tracked 3', image_url: safePinProtoRel, destination_url: 'https://example.com/tracked' }
        ];
      }
      if (q.includes('FROM competitor_seed_pins csp') && q.includes('LEFT JOIN candidate_graph_nodes')) {
        return [
          { id: 1, workspace_id: 1, competitor_id: 333, pin_id: '100000000000831', title: 'CSeed 1', image_url: xssTab, board_name: 'Dinner' },
          { id: 2, workspace_id: 1, competitor_id: 333, pin_id: '100000000000832', title: 'CSeed 2', image_url: xssEvilProtoRel, board_name: 'Dinner' },
          { id: 3, workspace_id: 1, competitor_id: 333, pin_id: '100000000000833', title: 'CSeed 3', image_url: safePinProtoRel, board_name: 'Dinner' }
        ];
      }
      if (q.includes('WITH scoped_edges AS') && q.includes('SELECT COUNT(*)::int AS total')) {
        return [{ total: 2 }];
      }
      if (q.includes('WITH scoped_edges AS')) {
        return [
          { candidate_pin_id: '100000000000841', title: 'Inter 1', image_url: xssTab, destination_url: xssEvilProtoRel, saves: 10, repins: 2, seed_overlap_count: 2 },
          { candidate_pin_id: '100000000000842', title: 'Inter 2', image_url: safePinProtoRel, destination_url: 'https://example.com/inter', saves: 15, repins: 3, seed_overlap_count: 2 }
        ];
      }
      if (q.includes('FROM competitor_seed_pins csp') && q.includes('total_nodes')) {
        return [{ total_seeds: 2, total_nodes: 2, unique_candidates: 2, self_nodes: 1, rival_nodes: 1 }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{
          id: 333,
          username: 'sweep_chef',
          display_name: 'Sweep Chef',
          avatar_url: xssTab,
          website_url: xssEvilProtoRel,
          monthly_reach: 12000,
          profile_views: 24000,
          total_pins: 50,
          total_boards: 2,
          metadata: {
            website_url: xssJs,
            avatar_url: xssTab,
            image_url: safePinProtoRel,
            profile_url: xssEvilProtoRel,
            url: xssBackslash,
            link: xssEntity,
            destination_url: 'https://example.com/ok',
            utm_link: xssJs,
            tracked_link: '&#01;javascript:alert(1)',
            pinner_avatar_url: xssEvilProtoRel,
            discovery_board_url: xssTab,
            pin_board_url: xssEntity,
            idea_url: xssBackslash,
            canonical_pin_url: xssJs,
            seo_canonical_url: xssEvilProtoRel,
            board_cover_url: xssTab,
            board_thumbnail_url: xssEntity,
            video_url: 'data:text/html,x',
            thumbnail_url: 'vbscript:x',
            pinner: {
              full_name: 'Bad &amp; Chef',
              image_small_url: xssEvilProtoRel,
              image_medium_url: safePinProtoRel
            },
            nested: { website_url: xssTab, avatar_url: safePinProtoRel },
            deep1: { d2: { d3: { d4: { d5: { d6: { d7: { leak_url: xssJs } } } } } } }
          }
        }];
      }
      if (q.includes('FROM competitor_history_snapshots')) {
        return [{
          id: 1,
          competitor_id: 333,
          monthly_reach: 12000,
          profile_views: 24000,
          follower_count: 500,
          total_pins: 50,
          total_boards: 2,
          recorded_date: '2026-12-01',
          metadata: {
            website_url: xssTab,
            avatar_url: xssEvilProtoRel,
            image_url: safePinProtoRel,
            url: xssJs,
            utm_link: '&#01;javascript:alert(1)',
            thumbnail_url: xssEntity,
            pinner: { full_name: 'Snap &amp; Chef', image_small_url: xssTab },
            deep1: { d2: { d3: { d4: { d5: { d6: { d7: { leak_url: xssJs } } } } } } }
          }
        }];
      }
      if (q.includes('FROM competitor_boards') && q.includes('LIMIT 1')) {
        return [{
          id: 901,
          board_id: 'brd_sweep_1',
          name: 'Dinner Recipes',
          url: '/chef/dinner-recipes/',
          image_cover_url: safePinProtoRel,
          pin_count: 15,
          follower_count: 20,
          board_vase: [
            { text: 'Bad Vase', url: '&#01;javascript:alert(1)', link: xssEvilProtoRel, image_url: xssBackslash, thumbnail_url: xssTab, utm_link: xssEntity },
            { text: 'Good Vase', url: '/ideas/dinner/123/', link: safePinProtoRel, image_url: safePinProtoRel }
          ],
          metadata: { image_cover_url: xssJs }
        }];
      }
      if (q.includes('FROM competitor_boards')) {
        return [{
          id: 901,
          board_id: 'brd_sweep_1',
          name: 'Dinner Recipes',
          url: '/chef/dinner-recipes/',
          image_cover_url: safePinProtoRel,
          pin_count: 15,
          follower_count: 20,
          board_vase: [
            { text: 'Bad Vase', url: '&#01;javascript:alert(1)', link: xssEvilProtoRel, image_url: xssBackslash, thumbnail_url: xssTab, utm_link: xssEntity },
            { text: 'Good Vase', url: '/ideas/dinner/123/', link: safePinProtoRel, image_url: safePinProtoRel }
          ],
          metadata: { image_cover_url: xssJs }
        }];
      }
      if (q.includes('GROUP BY board_name') && q.includes('FROM direct_pins')) {
        return [{ board_name: 'Dinner Recipes', count: 2 }];
      }
      if (q.includes('FROM classified_cp')) {
        return [{ catalog_total: 2, external_pins_total: 0, qualified_total: 1, ranked_total: 0, active_serp_total: 0, vault_serp_total: 0, high_velocity_total: 0 }];
      }
      if (q.includes('FROM universal_master_pins') && q.includes('SELECT COUNT(*)') && !q.includes('LIMIT')) {
        return [{ total: 2 }];
      }
      if (q.includes('WITH direct_pins') && q.includes('FROM enriched e')) {
        return [
          {
            pin_id: '100000000000851',
            account_username: 'sweep_chef',
            title: 'Account Pin 1',
            image_url: xssTab,
            destination_url: xssEvilProtoRel,
            saves: 30,
            repins: 5,
            annotations: [
              { name: 'Bad Ann', url: xssTab, link: xssEvilProtoRel, thumbnail_url: '&#01;javascript:alert(1)', utm_link: xssJs },
              { name: 'Good Ann', url: safePinProtoRel, link: 'https://example.com/ann' }
            ]
          },
          {
            pin_id: '100000000000852',
            account_username: 'sweep_chef',
            title: 'Account Pin 2',
            image_url: safePinProtoRel,
            destination_url: 'https://example.com/pin2',
            saves: 40,
            repins: 8,
            annotations: ['Plain Tag']
          }
        ];
      }
      if (q.includes('FROM universal_master_pins')) {
        return [
          {
            pin_id: '100000000000851',
            account_username: 'sweep_chef',
            title: 'Archived Pin 1',
            image_url: xssTab,
            link: xssBackslash,
            saves: 30,
            repins: 5,
            annotations: [
              { name: 'Bad Ann', url: xssTab, link: xssEvilProtoRel, thumbnail_url: '&#01;javascript:alert(1)', utm_link: xssJs },
              { name: 'Good Ann', url: safePinProtoRel, link: 'https://example.com/ann' }
            ]
          },
          {
            pin_id: '100000000000852',
            account_username: 'sweep_chef',
            title: 'Archived Pin 2',
            image_url: safePinProtoRel,
            link: 'https://example.com/pin2',
            saves: 40,
            repins: 8,
            annotations: ['Plain Tag']
          }
        ];
      }
      return [];
    });

    const campTracked = await listCampaignTrackedPins(sweepSql, { folderId: 10, workspaceId: 1 });
    assert.equal(campTracked[0].image_url, null);
    assert.equal(campTracked[0].destination_url, null);
    assert.equal(campTracked[1].image_url, null);
    assert.equal(campTracked[1].destination_url, null);
    assert.equal(campTracked[2].image_url, expectedSafePinUrl);
    assert.equal(campTracked[2].destination_url, 'https://example.com/recipe');

    const campSeeds = await listCampaignPinGraphSeeds(sweepSql, { folderId: 10, workspaceId: 1 });
    assert.equal(campSeeds[0].image_url, null);
    assert.equal(campSeeds[1].image_url, null);
    assert.equal(campSeeds[2].image_url, expectedSafePinUrl);

    const creatorTracked = await listCreatorTrackedPins(sweepSql, { workspaceId: 1, competitorId: 333 });
    assert.equal(creatorTracked.items[0].image_url, null);
    assert.equal(creatorTracked.items[0].destination_url, null);
    assert.equal(creatorTracked.items[1].image_url, null);
    assert.equal(creatorTracked.items[1].destination_url, null);
    assert.equal(creatorTracked.items[2].image_url, expectedSafePinUrl);
    assert.equal(creatorTracked.items[2].destination_url, 'https://example.com/tracked');

    const compSeeds = await getCompetitorSeeds(sweepSql, 333, { workspaceId: 1 });
    assert.equal(compSeeds.seeds[0].image_url, null);
    assert.equal(compSeeds.seeds[1].image_url, null);
    assert.equal(compSeeds.seeds[2].image_url, expectedSafePinUrl);

    const intersections = await getCompetitorRelatedIntersections(sweepSql, 333, { workspaceId: 1, min_overlap: 1 });
    assert.equal(intersections.intersections[0].image_url, '');
    assert.equal(intersections.intersections[0].destination_url, '');
    assert.equal(intersections.intersections[1].image_url, expectedSafePinUrl);
    assert.equal(intersections.intersections[1].destination_url, 'https://example.com/inter');

    const allPins = await listCompetitorAccountPins(sweepSql, 333, { workspaceId: 1 });
    assert.equal(allPins.pins.length, 2);
    assert.equal(allPins.pins[0].pin_id, '100000000000851');
    assert.equal(allPins.pins[0].image_url, '');
    assert.equal(allPins.pins[0].destination_url, '');
    assert.equal(allPins.pins[0].annotations[0].url, undefined);
    assert.equal(allPins.pins[0].annotations[0].link, undefined);
    assert.equal(allPins.pins[0].annotations[1].url, expectedSafePinUrl);
    assert.equal(allPins.pins[0].annotations[1].link, 'https://example.com/ann');
    assert.equal(allPins.pins[1].image_url, expectedSafePinUrl);

    const archivedPins = await listArchivedPins(sweepSql, { workspaceId: 1, competitorId: 333 });
    assert.equal(archivedPins.length, 2);
    assert.equal(archivedPins[0].pin_id, '100000000000851');
    assert.equal(archivedPins[0].image_url, '');
    assert.equal(archivedPins[0].link, '');
    assert.equal(archivedPins[0].annotations[0].url, undefined);
    assert.equal(archivedPins[0].annotations[0].link, undefined);
    assert.equal(archivedPins[0].annotations[1].url, expectedSafePinUrl);
    assert.equal(archivedPins[0].annotations[1].link, 'https://example.com/ann');
    assert.equal(archivedPins[1].image_url, expectedSafePinUrl);

    const detail = await getCompetitorDetail(sweepSql, 333);
    assert.equal(detail.profile.avatar_url, null);
    assert.equal(detail.profile.website_url, null);
    assert.equal(detail.profile.metadata.website_url, undefined);
    assert.equal(detail.profile.metadata.avatar_url, undefined);
    assert.equal(detail.profile.metadata.profile_url, undefined);
    assert.equal(detail.profile.metadata.url, undefined);
    assert.equal(detail.profile.metadata.link, undefined);
    assert.equal(detail.profile.metadata.image_url, expectedSafePinUrl);
    assert.equal(detail.profile.metadata.destination_url, 'https://example.com/ok');
    assert.equal(detail.profile.metadata.utm_link, undefined);
    assert.equal(detail.profile.metadata.tracked_link, undefined);
    assert.equal(detail.profile.metadata.thumbnail_url, undefined);
    assert.equal(detail.profile.metadata.video_url, undefined);
    assert.equal(detail.profile.metadata.pinner.full_name, 'Bad & Chef');
    assert.equal(detail.profile.metadata.pinner.image_small_url, undefined);
    assert.equal(detail.profile.metadata.pinner.image_medium_url, expectedSafePinUrl);
    assert.equal(detail.profile.metadata.nested.website_url, undefined);
    assert.equal(detail.profile.metadata.nested.avatar_url, expectedSafePinUrl);
    assert.equal(detail.snapshots[0].metadata.website_url, undefined);
    assert.equal(detail.snapshots[0].metadata.avatar_url, undefined);
    assert.equal(detail.snapshots[0].metadata.url, undefined);
    assert.equal(detail.snapshots[0].metadata.utm_link, undefined);
    assert.equal(detail.snapshots[0].metadata.thumbnail_url, undefined);
    assert.equal(detail.snapshots[0].metadata.pinner.full_name, 'Snap & Chef');
    assert.equal(detail.snapshots[0].metadata.pinner.image_small_url, undefined);
    assert.equal(detail.snapshots[0].metadata.image_url, expectedSafePinUrl);
    assert.equal(detail.boards[0].url, '/chef/dinner-recipes/');
    assert.equal(detail.boards[0].image_cover_url, expectedSafePinUrl);
    assert.equal(detail.boards[0].board_vase[0].url, '');
    assert.equal(detail.boards[0].board_vase[0].link, '');
    assert.equal(detail.boards[0].board_vase[0].image_url, '');
    assert.equal(detail.boards[0].board_vase[0].thumbnail_url, '');
    assert.equal(detail.boards[0].board_vase[0].utm_link, '');
    assert.equal(detail.boards[0].board_vase[1].url, '/ideas/dinner/123/');
    assert.equal(detail.boards[0].board_vase[1].link, expectedSafePinUrl);
    assert.equal(detail.boards[0].board_vase[1].image_url, expectedSafePinUrl);

    const compBoards = await getCompetitorBoards(sweepSql, 333, { username: 'sweep_chef' });
    assert.equal(compBoards[0].url, '/chef/dinner-recipes/');
    assert.equal(compBoards[0].image_cover_url, expectedSafePinUrl);
    assert.equal(compBoards[0].board_vase[0].url, '');
    assert.equal(compBoards[0].board_vase[0].link, '');
    assert.equal(compBoards[0].board_vase[0].image_url, '');
    assert.equal(compBoards[0].board_vase[0].thumbnail_url, '');
    assert.equal(compBoards[0].board_vase[0].utm_link, '');
    assert.equal(compBoards[0].board_vase[1].url, '/ideas/dinner/123/');
    assert.equal(compBoards[0].board_vase[1].link, expectedSafePinUrl);
    assert.equal(compBoards[0].board_vase[1].image_url, expectedSafePinUrl);

    const boardDetail = await getOrSyncBoardDetail(sweepSql, 'sweep_chef', 'Dinner Recipes', { readOnly: true });
    assert.equal(boardDetail.url, '/chef/dinner-recipes/');
    assert.equal(boardDetail.image_cover_url, expectedSafePinUrl);
    assert.equal(boardDetail.board_vase[0].url, '');
    assert.equal(boardDetail.board_vase[0].link, '');
    assert.equal(boardDetail.board_vase[0].image_url, '');
    assert.equal(boardDetail.board_vase[1].url, '/ideas/dinner/123/');
    assert.equal(boardDetail.board_vase[1].link, expectedSafePinUrl);
    assert.equal(boardDetail.board_vase[1].image_url, expectedSafePinUrl);

    const badBoardDetailSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles')) return [{ id: 333, username: 'sweep_chef' }];
      if (q.includes('FROM competitor_boards')) {
        return [{ id: 902, board_id: 'brd_bad', name: 'Bad Board', url: xssBackslash, image_cover_url: xssTab, board_vase: [{ text: 'T', url: xssEvilProtoRel, link: xssTab, image_url: xssJs }] }];
      }
      return [];
    });
    const badBoardDetail = await getOrSyncBoardDetail(badBoardDetailSql, 'sweep_chef', 'Bad Board', { readOnly: true });
    assert.equal(badBoardDetail.url, null);
    assert.equal(badBoardDetail.image_cover_url, null);

    // Per-serializer zero-leak assertion across every wire payload
    for (const [label, payload] of Object.entries({
      listedCreators,
      discoveredCreators,
      campTracked,
      campSeeds,
      creatorTracked,
      compSeeds,
      intersections,
      allPins,
      archivedPins,
      detail,
      compBoards,
      boardDetail,
      badBoardDetail
    })) {
      assert.equal(dangerousRe.test(JSON.stringify(payload)), false, `${label} must not leak dangerous URL schemes or non-Pinterest protocol-relative hosts`);
    }
  });
});
