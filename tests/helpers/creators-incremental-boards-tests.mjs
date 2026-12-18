/**
 * tests/helpers/creators-incremental-boards-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 2:
 * 250x Incremental 7d Fast-Sync, Semaphore(8) zero-cookie board Pidgets + RSS + atomic gains,
 * `workspace_creator_tracked_pins` (auto-enroll, bulk IDs + filter), and Top Destination URLs.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  getTopDestinationUrls,
  getTopDestinationUrlPins
} from '../../src/modules/creators/creator-harvest-and-archive.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import { syncCompetitorPins } from '../../src/modules/creators/creator-ingest.mjs';
import {
  getCompetitorBoards,
  syncCompetitorBoards,
  syncCompetitorBoardPins,
  syncAllCompetitorBoardPins
} from '../../src/modules/creators/boards-service.mjs';
import { recomputeBoardTotalsAndGains } from '../../src/modules/creators/boards-read-and-detail.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds,
  removeCreatorTrackedPins,
  listCreatorTrackedPins
} from '../../src/modules/creators/tracked-pins-repo.mjs';
import { bulkEnrollTrackedPins } from '../../src/modules/creators/tracked-pins-service.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runIncrementalPullAndBoardsTests() {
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
}

export async function runTrackedPinsAndTopUrlsTests() {
  // 1. tracked-pins-repo L3 leaf contract: autoEnrollCreatorTrackedPinsBatch deduplicates & sorts ORDER BY competitor_id ASC, pin_id ASC
  let capturedPayload = [];
  const repoSql = createMockSql((q, vals) => {
    if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
      const pids = vals.find((v) => Array.isArray(v)) || ['100000000000001', '100000000000009'];
      return pids.map((pin_id) => ({ pin_id }));
    }
    if (/FROM public\.competitor_profiles/i.test(q) || (/FROM competitor_profiles/i.test(q) && q.includes('username_lower'))) {
      return [{ id: 10, username_lower: 'alpha_creator' }, { id: 5, username_lower: 'beta_creator' }];
    }
    if (/FROM competitor_profiles/i.test(q)) {
      return [{ id: 5, username: 'beta_creator', has_full_sweep: true }];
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
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 5, username: 'beta_creator', has_full_sweep: true }];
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
    if (/SELECT username, website_url/i.test(q) && /FROM competitor_profiles/i.test(q)) return [{ username: 'beta_creator', website_url: 'https://beta.com', has_full_sweep: true }];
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
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 5, username: 'beta_creator', website_url: '', has_full_sweep: true }];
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
}
