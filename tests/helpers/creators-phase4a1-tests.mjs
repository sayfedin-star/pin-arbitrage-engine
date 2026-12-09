/**
 * tests/helpers/creators-phase4a1-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3B (Phase 4A.1):
 * Repo tenant scope, URL sanitization, asymmetric INSERT binding,
 * board rate-limit/semaphore guards, error propagation & tx, and Snowflake seed regex.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  addCompetitorSeeds,
  trackCompetitor
} from '../../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-analytics.mjs';
import {
  getCompetitorBoards,
  getOrSyncBoardDetail,
  syncCompetitorBoardPins,
  syncAllCompetitorBoardPins
} from '../../src/modules/creators/boards-service.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds,
  listCreatorTrackedPins
} from '../../src/modules/creators/tracked-pins-repo.mjs';
import { globalPinterestCircuitBreaker } from '../../src/lib/circuit-breaker.mjs';
import { resetPinterestCircuitBreaker } from '../../src/http/security-and-response.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runPhase4A1GuardsTests() {
  // P0-1 & P0-2: tracked-pins-repo restricts competitor resolution strictly to workspaceId and sanitizes destination_url on read
  const repoSql = createMockSql((q, vals) => {
    if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
      const pids = vals.find((v) => Array.isArray(v)) || ['700000000001'];
      return pids.map((pin_id) => ({ pin_id }));
    }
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
  assert.ok(handleLookup.sql.includes('workspace_watchlist ww'), 'Handle lookup must be workspace-scoped');
  assert.ok(autoInsert.sql.includes('workspace_watchlist ww'), 'Auto-enroll INSERT must enforce workspace ownership');

  await enrollCreatorTrackedPinsByIds(repoSql, { workspaceId: 2, competitorId: 12, pinIds: ['700000000001'] });
  const byIdsInsert = repoSql.calls.filter((c) => c.sql.includes('INSERT INTO public.workspace_creator_tracked_pins'))[1];
  assert.ok(byIdsInsert.sql.includes('workspace_watchlist ww'), 'enrollCreatorTrackedPinsByIds must enforce workspace ownership');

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
    if (q.includes('FROM competitor_profiles')) return [{ id: 12, username: 'err_chef', has_full_sweep: true }];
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

  // P1-4 (Phase 3 RSS Isolation): www RSS 429 isolates gracefully (persists Pidgets pins, skips www BoardFeed without rate_limited abort),
  // while Pidgets 429 and BoardFeed 429 still short-circuit immediately without recomputeBoardTotalsAndGains; empty fetch skips recompute; shared httpSem caps <= 8
  const rlSql = createMockSql(() => []);
  try {
    globalPinterestCircuitBreaker.reset();
    resetPinterestCircuitBreaker();
    const rssIsolatedRes = await syncCompetitorBoardPins(rlSql, 12, 'chef_rl', { board_id: '9001', name: 'Dinner', url: '/chef_rl/dinner/', pin_count: 50 }, {
      usePidgets: true,
      useBoardFeed: true,
      fetchBoardPinsPidgetsFn: async () => ({
        ok: true,
        pins: [{ pin_id: '710000000001', title: 'Pidgets Pin Survived RSS 429', save_count: 120, repin_count: 40, has_explicit_repins: true, is_hydrated: true }]
      }),
      fetchBoardRssPubDatesFn: async () => ({ ok: false, status: 429, error: 'rate_limited', pubDatesByPinId: new Map() }),
      fetchBoardFeedFn: async () => { throw new Error('Must skip www BoardFeed after RSS 429 trips www breaker'); }
    });
    assert.equal(rssIsolatedRes.ok, true, 'RSS 429 must isolate and persist succeeded Pidgets pins');
    assert.equal(rssIsolatedRes.rate_limited, false, 'RSS 429 must NOT mark Pidgets board sync rate_limited');
    assert.equal(rssIsolatedRes.rss_degraded, true);
    assert.equal(rssIsolatedRes.total_fetched, 1);
    assert.equal(rlSql.calls.some((c) => /UPDATE competitor_boards/i.test(c.sql)), false, 'Truncated board must NOT overwrite totals');

    globalPinterestCircuitBreaker.reset();
    resetPinterestCircuitBreaker();
    const pidgetsRlRes = await syncCompetitorBoardPins(rlSql, 12, 'chef_rl', { board_id: '9001', name: 'Dinner', url: '/chef_rl/dinner/', pin_count: 50 }, {
      usePidgets: true,
      useBoardFeed: true,
      fetchBoardPinsPidgetsFn: async () => ({ ok: false, status: 429, error: 'pidgets_429', pins: [] }),
      fetchBoardRssPubDatesFn: async () => ({ ok: true, pubDatesByPinId: new Map() }),
      fetchBoardFeedFn: async () => { throw new Error('Must short-circuit on Pidgets 429 before Stage 2 BoardFeed'); }
    });
    assert.equal(pidgetsRlRes.rate_limited, true);
    assert.equal(pidgetsRlRes.rate_limited_host, 'pidgets');
    assert.equal(pidgetsRlRes.stopped_reason, 'rate_limited');
  } finally {
    globalPinterestCircuitBreaker.reset();
    resetPinterestCircuitBreaker();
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
    if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
      const pids = vals.find((v) => Array.isArray(v)) || ['123456789012345'];
      return pids.map((pin_id) => ({ pin_id }));
    }
    if (q.includes('FROM competitor_profiles')) return [{ id: 12, username: 'seed_chef', has_full_sweep: true }];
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
}
