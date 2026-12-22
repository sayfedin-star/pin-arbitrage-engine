/**
 * tests/helpers/creators-phase4a1-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Parts 3B–3C (Phase 4A.1 & 4A.2):
 * - Repo tenant scope, URL sanitization, asymmetric INSERT binding, board rate-limit/semaphore guards,
 *   error propagation & tx, and Snowflake seed regex
 * - POST /api/creators whitelist, Zero-VPS-Egress across all sibling sync routes,
 *   bidirectional WS1<->WS2 ownership + redacted 404 + batch pre-validation, website_domain
 *   sanitization, and Stage 2 feed_error guard
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { trackCompetitor } from '../../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../../src/modules/creators/creator-detail-service.mjs';
import { getTopDestinationUrls } from '../../src/modules/creators/creator-harvest-and-archive.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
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
import { resetPinterestCircuitBreakerForTest } from '../../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const WORKSPACES_1_2 = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
];

function resetBreakers() {
  globalPinterestCircuitBreaker.reset();
  resetPinterestCircuitBreakerForTest();
}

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
  const xssDetailSql = createMockSql((q) => (
    q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')
      ? [{ id: 12, username: 'xss_chef', website_url: '&#106;avascript:alert(1)', monthly_reach: 1000, profile_views: 5000, metadata: {} }]
      : []
  ));
  assert.equal((await getCompetitorDetail(xssDetailSql, 12)).profile.website_url, null, 'getCompetitorDetail must return null when website_url fails sanitization');

  const failingDetailSql = createMockSql((q) => {
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      return [{ id: 12, username: 'err_chef', monthly_reach: 1000, profile_views: 5000, metadata: {} }];
    }
    if (q.includes('FROM competitor_history_snapshots')) throw new Error('SNAPSHOT_SQL_BOOM');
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
  const asymSql = createMockSql((q) => (
    q.includes('INSERT INTO competitor_profiles')
      ? [{ id: 55, username: 'asym_chef', monthly_reach: 0, profile_views: 850 }]
      : []
  ));
  await trackCompetitor(asymSql, { username: 'asym_chef', monthly_reach: 0, profile_views: 850, is_synced: true });
  const asymInsert = asymSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_profiles'));
  assert.ok(asymInsert.sql.includes('monthly_reach') && asymInsert.sql.includes('profile_views') && asymInsert.sql.includes('last_synced_at'));
  assert.ok(asymInsert.values.includes(850), 'Asymmetric profile_views=850 must be bound in INSERT');

  // P1-4 (Phase 3 RSS Isolation): www RSS 429 isolates gracefully while Pidgets 429 short-circuits immediately
  const rlSql = createMockSql(() => []);
  try {
    resetBreakers();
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
    assert.deepEqual(
      [rssIsolatedRes.ok, rssIsolatedRes.rate_limited, rssIsolatedRes.rss_degraded, rssIsolatedRes.total_fetched],
      [true, false, true, 1]
    );
    assert.equal(rlSql.calls.some((c) => /UPDATE competitor_boards/i.test(c.sql)), false, 'Truncated board must NOT overwrite totals');

    resetBreakers();
    const pidgetsRlRes = await syncCompetitorBoardPins(rlSql, 12, 'chef_rl', { board_id: '9001', name: 'Dinner', url: '/chef_rl/dinner/', pin_count: 50 }, {
      usePidgets: true,
      useBoardFeed: true,
      fetchBoardPinsPidgetsFn: async () => ({ ok: false, status: 429, error: 'pidgets_429', pins: [] }),
      fetchBoardRssPubDatesFn: async () => ({ ok: true, pubDatesByPinId: new Map() }),
      fetchBoardFeedFn: async () => { throw new Error('Must short-circuit on Pidgets 429 before Stage 2 BoardFeed'); }
    });
    assert.deepEqual([pidgetsRlRes.rate_limited, pidgetsRlRes.rate_limited_host, pidgetsRlRes.stopped_reason], [true, 'pidgets', 'rate_limited']);
  } finally {
    resetBreakers();
  }

  const emptyRes = await syncCompetitorBoardPins(createMockSql(() => []), 12, 'chef_empty', { board_id: '9002', name: 'NonEmpty', url: '/chef_empty/nonempty/', pin_count: 40 }, {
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
    board_id: String(9100 + idx), name: `Board ${idx}`, url: `/sem_chef/board-${idx}/`, pin_count: 10, section_count: 0
  }));
  const semSql = createMockSql((q) => (q.includes('FROM competitor_boards') ? manyBoards : []));
  await syncAllCompetitorBoardPins(semSql, 12, 'sem_chef', {
    concurrency: 8, syncBoardsFirst: false, usePidgets: true, useBoardFeed: false,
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
          '777001': { id: '777001', name: 'Weekly Board', url: '/tx_chef/weekly-board/', pin_count: 45, follower_count: 120, section_count: 3, created_at: '2024-01-10T00:00:00.000Z' }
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
          board_id: '777001', name: 'Weekly Board', saves_gain_last_sweep: 320, repins_gain_last_sweep: 90,
          pins_gain_last_sweep: 5, last_swept_at: '2026-11-28T00:00:00.000Z', board_created_at: '2024-01-10T00:00:00.000Z',
          section_count: 3, total_saves: 1500, total_repins: 400, metadata: {}
        }];
      }
      return [];
    });
    const syncedDetail = await getOrSyncBoardDetail(txDetailSql, 'tx_chef', 'Weekly Board', { forceRefresh: true, allowScrape: true });
    assert.deepEqual(
      [syncedDetail.saves_gain_last_sweep, syncedDetail.repins_gain_last_sweep, syncedDetail.pins_gain_last_sweep, syncedDetail.last_swept_at, syncedDetail.section_count],
      [320, 90, 5, '2026-11-28T00:00:00.000Z', 3]
    );
  } finally {
    globalThis.fetch = origFetch;
  }
}

export async function runPhase4A2GuardsTests() {
  // 1. P0-1: POST /api/creators rejects untrusted is_synced/monthly_reach/profile_views/fetchLive injection (0 DELETE, 0 outbound fetches)
  let outboundCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    outboundCalls += 1;
    return new Response('{}', { status: 200 });
  };
  try {
    const p01Sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return WORKSPACES_1_2;
      if (q.includes('INSERT INTO competitor_profiles')) {
        return [{ id: 91, username: 'victim_creator', monthly_reach: 0, profile_views: 0, last_synced_at: null }];
      }
      return [];
    });
    const p01App = await createPooledTestApp({ sql: p01Sql });
    try {
      const injectRes = await p01App.inject({
        method: 'POST', url: '/api/creators',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { username: 'victim_creator', add_to_watchlist: true, is_synced: true, monthly_reach: 0, profile_views: 0, fetchLive: true }
      });
      assert.equal(injectRes.statusCode, 200);
      assert.equal(injectRes.json().pruned, undefined, 'P0-1: untrusted is_synced:true 0/0 body must NEVER trigger deleteCompetitor');
      assert.equal(p01Sql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);
      assert.equal(outboundCalls, 0, 'P0-1: untrusted fetchLive:true must NEVER scrape Pinterest from VPS');
    } finally {
      await p01App.close();
    }

    // 2. P1-3: Both WS1 -> WS2-only AND WS2 -> WS1-only blocked (404), redacted 404 hides foreign DB username, batch pre-validation blocks mixed batches
    const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
    const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

    const dualTenantSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) return WORKSPACES_1_2;
      if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
        return (vals.find((v) => Array.isArray(v)) || ['100000000000001']).map((pin_id) => ({ pin_id }));
      }
      if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const arg = vals[0];
        const targetId = Number(arg);
        const targetUser = String(arg || '').toLowerCase();
        const wid = Number(vals[vals.length - 1]);
        if (targetId === 77 || targetUser === 'secret_ws1_handle') {
          return [{ id: 77, username: 'secret_ws1_handle', owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1, has_full_sweep: wid === 1 }];
        }
        if (targetId === 88 || targetUser === 'secret_ws2_handle') {
          return [{ id: 88, username: 'secret_ws2_handle', owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1, has_full_sweep: wid === 2 }];
        }
        return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
      }
      if (q.includes('FROM competitor_profiles')) {
        const arg = vals[0];
        if (Number(arg) === 77 || String(arg).toLowerCase() === 'secret_ws1_handle') return [{ id: 77, username: 'secret_ws1_handle', source_folder_id: 11, has_full_sweep: true }];
        if (Number(arg) === 88 || String(arg).toLowerCase() === 'secret_ws2_handle') return [{ id: 88, username: 'secret_ws2_handle', source_folder_id: 22, has_full_sweep: true }];
        return [];
      }
      return [];
    });

    const dualApp = await createPooledTestApp({ sql: dualTenantSql });
    try {
      const makeForeignRoutes = (fid, includeSeedId = false) => [
        { method: 'GET', url: `/api/creators/detail?id=${fid}` },
        { method: 'GET', url: `/api/creators/boards?id=${fid}` },
        { method: 'GET', url: `/api/creators/all-pins?id=${fid}` },
        { method: 'GET', url: `/api/creators/top-urls?id=${fid}` },
        { method: 'GET', url: `/api/creators/top-urls/pins?id=${fid}&slug=/pasta` },
        { method: 'GET', url: `/api/creators/related-pins/seeds?id=${fid}` },
        { method: 'POST', url: '/api/creators/related-pins/seeds', payload: { competitor_id: fid, pin_ids: ['100000000000001'] } },
        { method: 'DELETE', url: `/api/creators/related-pins/seeds?competitor_id=${fid}&pin_id=100000000000001` },
        ...(includeSeedId ? [{ method: 'DELETE', url: '/api/creators/related-pins/seeds?seed_id=555' }] : []),
        { method: 'GET', url: `/api/creators/related-pins/intersections?id=${fid}` }
      ];
      for (const [label, headers, foreignId, secretHandle, ip, includeSeedId] of [
        ['WS1 -> WS2-only', ws1Headers, 88, 'secret_ws2_handle', '127.0.0.2', true],
        ['WS2 -> WS1-only', ws2Headers, 77, 'secret_ws1_handle', '127.0.0.3', false]
      ]) {
        for (const req of makeForeignRoutes(foreignId, includeSeedId)) {
          const res = await dualApp.inject({ ...req, headers, remoteAddress: ip });
          assert.equal(res.statusCode, 404, `${label} ${req.method} ${req.url} must return 404`);
          assert.equal(JSON.stringify(res.json()).includes(secretHandle), false, `404 response for numeric ID must redact foreign username (${req.url})`);
        }
      }
    } finally {
      await dualApp.close();
    }

    // Separate loopback remoteAddress buckets keep test injects under the per-IP rate-limit ceiling
    const fleetApp = await createPooledTestApp({ sql: dualTenantSql, env: { PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    try {
      const mixedRes = await fleetApp.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, remoteAddress: '127.0.0.4',
        payload: { ids: [77, 88], crawl_mode: 'refresh', execution_mode: 'direct' }
      });
      assert.equal(mixedRes.statusCode, 404, 'dispatch-crawl mixed batch [77, 88] must fail upfront with 404');
      assert.equal(JSON.stringify(mixedRes.json()).includes('secret_ws2_handle'), false);
      assert.equal(outboundCalls, 0, 'Batch pre-validation must perform 0 outbound fetches when any ID is foreign');

      // 3. P1-2: Zero-VPS-Egress across unified dispatch-crawl scopes (503 without token, 202 fleet dispatch when configured)
      const prevGhToken = process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_TOKEN;
      try {
        const dispatchPayloads = [
          { id: 77, crawl_mode: 'metrics_only' },
          { id: 77, crawl_mode: 'full_sweep' },
          { username: 'secret_ws1_handle', crawl_mode: 'pulse_only' },
          { ids: [77], crawl_mode: 'refresh' },
          { username: 'secret_ws1_handle', crawl_mode: 'single_board', target_boards: ['Recipes'] },
          { username: 'secret_ws1_handle', crawl_mode: 'multi_board', board_ids: ['b1', 'b2'] }
        ];
        for (const payload of dispatchPayloads) {
          const res = await fleetApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, remoteAddress: '127.0.0.5', payload });
          assert.equal(res.statusCode, 503);
          assert.equal(res.json().error, 'GITHUB_TOKEN_MISSING');
        }
        assert.equal(outboundCalls, 0, 'P1-2: 0 Pinterest HTTP calls when GITHUB_TOKEN is absent');

        process.env.GITHUB_TOKEN = 'ghp_test_4a2_token';
        const ghDispatches = [];
        globalThis.fetch = async (url, init) => {
          ghDispatches.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
          return new Response(null, { status: 204 });
        };
        for (const payload of dispatchPayloads) {
          const res = await fleetApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, remoteAddress: '127.0.0.6', payload });
          assert.equal(res.statusCode, 202);
          assert.deepEqual([res.json().dispatched, res.json().execution_mode], [true, 'fleet']);
        }
        assert.equal(ghDispatches.length, dispatchPayloads.length);
        const boardDispatch = ghDispatches.find((d) => d.body?.inputs?.target_boards === JSON.stringify(['Recipes']));
        assert.ok(boardDispatch && boardDispatch.url.includes('crawler-pipeline.yml/dispatches'), 'single_board must dispatch crawler-pipeline.yml with JSON target_boards');
        assert.equal(boardDispatch.body.inputs.personal_boards_only, 'false');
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

  // 4. P2-1: website_url: '&#106;avascript:alert(1)' produces clean nulls across detail, top-urls, and pins-list
  const xssSiteSql = createMockSql((q) => (
    q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')
      ? [{ id: 12, username: 'xss_dom_chef', website_url: '&#106;avascript:alert(1)', monthly_reach: 1000, profile_views: 5000, metadata: {} }]
      : []
  ));
  const xssDetail = await getCompetitorDetail(xssSiteSql, 12);
  assert.deepEqual(
    [xssDetail.profile.website_url, xssDetail.profile.website_domain, xssDetail.profile.verified_domain, xssDetail.domain_ecosystem.primary_domain],
    [null, '', false, null]
  );
  assert.equal((await getTopDestinationUrls(xssSiteSql, 12, { workspaceId: 1 })).primary_domain, null);
  assert.equal((await listCompetitorAccountPins(xssSiteSql, 12, { workspaceId: 1 })).pins.length, 0);
  assert.equal(
    xssSiteSql.calls.some((c) => c.values.some((v) => typeof v === 'string' && v.toLowerCase().includes('javascript:'))),
    false,
    'P2-1: raw javascript: string must NEVER be bound as resolvedPrimaryDomain in SQL queries'
  );

  // 5. P2-4: Non-429 Stage 2 BoardFeedResource failure after Page 1 sets stopped_reason='feed_error' & skips recomputeBoardTotalsAndGains
  const feedErrSql = createMockSql(() => []);
  let feedPage = 0;
  const feedErrRes = await syncCompetitorBoardPins(
    feedErrSql, 12, 'chef_feed_err',
    { board_id: '9009', name: 'Partial Board', url: '/chef_feed_err/partial-board/', pin_count: 100 },
    {
      maxPages: 3, usePidgets: false, useBoardFeed: true,
      fetchBoardFeedFn: async () => {
        feedPage += 1;
        return feedPage === 1
          ? { ok: true, pins: [{ pin_id: '100000000000091', title: 'Page 1 Pin', save_count: 50 }], nextBookmark: 'bm_p2' }
          : { ok: false, status: 500, error: 'HTTP 500 upstream error' };
      }
    }
  );
  assert.deepEqual([feedErrRes.stopped_reason, feedErrRes.truncated_by_budget, feedErrRes.board_stats], ['feed_error', true, null]);
  assert.equal(feedErrSql.calls.some((c) => /UPDATE competitor_boards/i.test(c.sql)), false);
}
