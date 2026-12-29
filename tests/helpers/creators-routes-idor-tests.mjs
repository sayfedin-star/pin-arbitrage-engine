/**
 * tests/helpers/creators-routes-idor-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3A:
 * Cross-workspace IDOR (404), Zero-VPS-Egress 202/503 fleet dispatches,
 * retired creator endpoints, dead (0,0) immediate pruning, and watchlist sweep_mode isolation.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  quickPulseCreator,
  runFullSweepCreator
} from '../../src/modules/creators/creator-harvest-and-archive.mjs';
import {
  normalizeWatchlistEntityKey,
  listWatchlist,
  updateWatchlistItem
} from '../../src/modules/workspaces/watchlist-service.mjs';
import {
  TEST_API_KEY,
  createMockSql
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runRoutesIdorAndRetirementsTests({ rulesShimRetired = false } = {}) {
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
      if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const wid = Number(vals[vals.length - 1]);
        return wid === 1
          ? [{ id: 77, username: 'ws1_only_creator', owned: true, other_workspace_count: 1, has_full_sweep: true }]
          : [{ id: 77, username: 'ws1_only_creator', owned: false, other_workspace_count: 1, has_full_sweep: false }];
      }
      if (q.includes('FROM competitor_profiles')) {
        return [{ id: 77, username: 'ws1_only_creator', source_folder_id: 13, has_full_sweep: true }];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{ workspace_id: 1, max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0, default_serp_top_n: 20, watchlist_sweep_interval_days: 7 }];
      }
      return [];
    });

    const foreignApp = await createPooledTestApp({ sql: foreignSql, env: { PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    try {
      const ws1Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
      const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };

      // Cross-workspace IDOR -> 404 across active creator & board routes, and retired aliases return 404/405
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, payload: { username: 'ws1_only_creator', crawl_mode: 'metrics_only' } })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, payload: { id: 77, crawl_mode: 'full_sweep' } })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, payload: { competitor_ids: [77], crawl_mode: 'refresh' } })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, payload: { username: 'ws1_only_creator', crawl_mode: 'single_board', target_boards: ['Recipes'] } })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/related-pins/dispatch-workflow', headers: ws2Headers, payload: { username: 'ws1_only_creator' } })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/creators/board-detail?username=ws1_only_creator&board=Recipes', headers: ws2Headers })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: ws2Headers, payload: { competitor_id: 77, mode: 'ids', pin_ids: ['100000000000001'] } })).statusCode, 404);
      // Retired legacy creator sync routes return 404 (or 405 on GET-only /board-detail)
      for (const retiredEp of [
        '/api/creators/sync', '/api/creators/quick-pulse', '/api/creators/deep-harvest',
        '/api/creators/audit-sweep', '/api/creators/full-sweep', '/api/creators/sync-boards',
        '/api/creators/sync-pins', '/api/creators/fast-refresh', '/api/creators/board-detail/sync',
        '/api/creators/related-pins/harvest-live'
      ]) {
        assert.equal((await foreignApp.inject({ method: 'POST', url: retiredEp, headers: ws2Headers, payload: { id: 77 } })).statusCode, 404);
      }
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/board-detail', headers: ws2Headers, payload: { username: 'ws1_only_creator', board: 'Recipes' } })).statusCode, 405);
      assert.equal(outboundFetches, 0, 'Zero outbound fetches for rejected cross-workspace requests');

      // P2-3: POST /api/creators/tracked-pins/bulk with invalid/foreign source_folder_id -> 404 (not 500 FK 23503)
      const badFolderRes = await foreignApp.inject({
        method: 'POST',
        url: '/api/creators/tracked-pins/bulk',
        headers: ws1Headers,
        payload: { competitor_id: 77, mode: 'ids', pin_ids: ['100000000000001'], source_folder_id: 99999 }
      });
      assert.equal(badFolderRes.statusCode, 404);

      // Retired legacy endpoints -> 404
      assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/creators/settings', headers: ws1Headers })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/settings', headers: ws1Headers, payload: {} })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/re-evaluate', headers: ws1Headers, payload: {} })).statusCode, 404);
      assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/competitors/rules', headers: ws1Headers })).statusCode, 404);

      if (rulesShimRetired) {
        assert.equal((await foreignApp.inject({ method: 'GET', url: '/api/creators/rules', headers: ws1Headers })).statusCode, 404);
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/rules', headers: ws1Headers, payload: {} })).statusCode, 404);
      } else {
        assert.equal((await foreignApp.inject({ method: 'POST', url: '/api/creators/rules', headers: ws1Headers, payload: {} })).statusCode, 405);
        const rulesRes = await foreignApp.inject({ method: 'GET', url: '/api/creators/rules', headers: ws1Headers });
        assert.equal(rulesRes.statusCode, 200);
        assert.equal(rulesRes.json().success, true);
        assert.equal(typeof rulesRes.json().rules.tier1_min_saves, 'number');
      }

      // Reject orphan POST /api/creators lacking both folder_id and add_to_watchlist: true -> HTTP 400
      for (const orphanPayload of [
        { username: 'ui_orphan_creator' },
        { username: 'ui_orphan_creator', add_to_watchlist: false }
      ]) {
        const orphanRes = await foreignApp.inject({
          method: 'POST',
          url: '/api/creators',
          headers: ws1Headers,
          payload: orphanPayload
        });
        assert.equal(orphanRes.statusCode, 400, 'Orphan POST /api/creators without folder_id or add_to_watchlist:true must return 400');
        assert.equal(orphanRes.json().error, 'BAD_REQUEST');
      }

      // Zero-VPS-Egress + handle/checkbox validation on POST /api/creators
      const createRes = await foreignApp.inject({
        method: 'POST',
        url: '/api/creators',
        headers: ws1Headers,
        payload: { username: 'ui_added_creator', add_to_watchlist: true }
      });
      assert.equal(createRes.statusCode, 200);
      assert.equal(outboundFetches, 0, 'POST /api/creators must default fetchLive=false with 0 outbound Pinterest calls');

      const badPreviewRes = await foreignApp.inject({
        method: 'POST',
        url: '/api/creators',
        headers: ws1Headers,
        payload: { username: 'preview_example_com', add_to_watchlist: true }
      });
      assert.equal(badPreviewRes.statusCode, 400, 'POST /api/creators must reject preview_* shadow handles');

      const badWatchFlagRes = await foreignApp.inject({
        method: 'POST',
        url: '/api/creators',
        headers: ws1Headers,
        payload: { username: 'valid_creator_x', add_to_watchlist: 'yes' }
      });
      assert.equal(badWatchFlagRes.statusCode, 400, 'POST /api/creators must validate add_to_watchlist as boolean');

      // Zero-VPS-Egress: POST /api/creators/dispatch-crawl without GITHUB_TOKEN -> 503 GITHUB_TOKEN_MISSING (0 outbound calls)
      const prevGhToken = process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_TOKEN;
      try {
        for (const payload of [
          { id: 77, crawl_mode: 'full_sweep' },
          { competitor_id: 77, crawl_mode: 'single_board', target_boards: ['Recipes'] },
          { competitor_id: 77, crawl_mode: 'metrics_only' }
        ]) {
          const noTokenRes = await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, payload });
          assert.equal(noTokenRes.statusCode, 503, `dispatch-crawl (${payload.crawl_mode}) must return 503 GITHUB_TOKEN_MISSING when GITHUB_TOKEN is unset`);
          assert.equal(noTokenRes.json().error, 'GITHUB_TOKEN_MISSING');
        }
        assert.equal(outboundFetches, 0, 'Missing GITHUB_TOKEN must never fall back to VPS Pinterest scraping');

        // Explicit execution_mode: 'direct' on POST /api/creators/dispatch-crawl -> 202 Accepted
        const directFullSweepRes = await foreignApp.inject({
          method: 'POST',
          url: '/api/creators/dispatch-crawl',
          headers: ws1Headers,
          payload: { id: 77, crawl_mode: 'full_sweep', execution_mode: 'direct' }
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
          const fleetFull = await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, payload: { id: 77, crawl_mode: 'full_sweep' } });
          assert.equal(fleetFull.statusCode, 202);
          assert.equal(fleetFull.json().dispatched, true);
          assert.equal(fleetFull.json().execution_mode, 'fleet');
          assert.equal(fleetFull.json().crawl_mode, 'sharded_boards');

          const fleetBoards = await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, payload: { competitor_id: 77, crawl_mode: 'all_pins' } });
          assert.equal(fleetBoards.statusCode, 202);
          assert.equal(fleetBoards.json().dispatched, true);

          const fleetSingleBoard = await foreignApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws1Headers, payload: { competitor_id: 77, crawl_mode: 'single_board', target_boards: ['Kitchen, Bath & Patio'] } });
          assert.equal(fleetSingleBoard.statusCode, 202);
          assert.equal(fleetSingleBoard.json().dispatched, true);
          assert.equal(fleetSingleBoard.json().personal_boards_only, false);

          assert.equal(ghRequests.length, 3);
          for (const req of ghRequests) {
            assert.ok(req.url.includes('crawler-pipeline.yml/dispatches'), 'Must dispatch crawler-pipeline.yml');
            assert.equal(req.body.inputs.target_account, 'ws1_only_creator');
            assert.equal(req.body.inputs.crawl_mode, 'sharded_boards');
            assert.equal(req.body.inputs.workspace_id, '1');
          }
          assert.equal(ghRequests[2].body.inputs.target_boards, JSON.stringify(['Kitchen, Bath & Patio']));
          assert.equal(ghRequests[2].body.inputs.personal_boards_only, 'false');
        } finally {
          globalThis.fetch = prevFetch;
        }
      } finally {
        if (prevGhToken !== undefined) process.env.GITHUB_TOKEN = prevGhToken;
        else delete process.env.GITHUB_TOKEN;
      }
    } finally {
      await foreignApp.close();
    }

    // 3-strike dead pruning: explicit user-watchlisted creators stay protected (stamped last_synced_at + profile_status);
    // Strike 1 & 2 short-circuit cleanly with 0 board/catalog crawls; Strike 3 unlinks & reaps across quickPulseCreator & runFullSweepCreator
    const makeDeadSql = ({ isWatchlisted = false, strikeCount = 2, lastDate = '2026-12-01', reach = 0, views = 0 } = {}) => createMockSql((q) => {
      if (/BOOL_OR\(wid\s*=|WITH creator_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (!/AS is_watchlisted/i.test(q) && /FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(q)) return [{ id: 88 }];
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 88,
          username: 'dead_shared',
          monthly_reach: reach,
          profile_views: views,
          total_pins: 120,
          total_boards: 6,
          follower_count: 500,
          profile_status: 'active',
          is_watchlisted: isWatchlisted,
          dead_strike_count: strikeCount,
          dead_strike_last_date: lastDate,
          metadata: {}
        }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, name: 'F5', workspace_id: 2, metadata: {} }];
      return [];
    });

    // Strike 1 & Strike 2 short-circuit BEFORE board sync or full catalog crawl and emit strike_recorded=true with monthly_reach=0
    for (const sc of [0, 1]) {
      let boardsSynced = 0;
      const sSql = makeDeadSql({ isWatchlisted: false, strikeCount: sc, lastDate: sc === 0 ? null : '2026-12-01', reach: 77777, views: 188888 });
      const sQp = await quickPulseCreator(sSql, 88, '', { workspaceId: 2, syncCompetitorBoardsFn: async () => { boardsSynced++; } });
      assert.deepEqual([sQp.pruned, sQp.deleted, sQp.strike_recorded, sQp.monthly_reach, sQp.profile_views, boardsSynced], [false, false, true, 0, 0, 0]);
      assert.equal(sSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);
    }
    const fetchesBeforeFs1 = outboundFetches;
    const fs1Sql = makeDeadSql({ isWatchlisted: false, strikeCount: 0, lastDate: null, reach: 65000, views: 120000 });
    const fs1Res = await runFullSweepCreator(fs1Sql, 88, { workspaceId: 2 });
    assert.deepEqual([fs1Res.mode, fs1Res.pruned, fs1Res.strike_recorded, fs1Res.monthly_reach, outboundFetches - fetchesBeforeFs1], ['full-sweep', false, true, 0, 1]);

    // Direct HTTP POST /api/creators/dispatch-crawl (pulse_only) on Strike 1 returns strike_recorded:true & monthly_reach:0 (never stale stored reach)
    const directStrikeSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return [{ id: 1, name: 'Default', slug: 'default', is_default: true, campaign_count: 1 }];
      if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) return [{ id: 88, username: 'dead_shared', owned: true, other_workspace_count: 0, has_full_sweep: true }];
      if (/FROM competitor_profiles cp/i.test(q) && /AS is_watchlisted/i.test(q)) return [{ id: 88, username: 'dead_shared', is_watchlisted: false, dead_strike_count: 0, dead_strike_last_date: null }];
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 88, username: 'dead_shared', profile_status: 'active', monthly_reach: 77777, profile_views: 188888, metadata: {} }];
      return [];
    });
    const directApp = await createPooledTestApp({ sql: directStrikeSql, env: { PAE_FLEET_DISPATCH_COOLDOWN_MS: '0' } });
    try {
      const dirRes = await directApp.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { id: 88, crawl_mode: 'metrics_only', execution_mode: 'direct' }
      });
      assert.deepEqual([dirRes.statusCode, dirRes.json().strike_recorded, dirRes.json().monthly_reach, dirRes.json().profile_views], [200, true, 0, 0]);
    } finally {
      await directApp.close();
    }

    // 404 tombstone & personal churn also short-circuit quickPulseCreator with 0 board calls
    let nonActiveBoards = 0;
    const tombQp = await quickPulseCreator(makeDeadSql(), 88, '', {
      workspaceId: 2,
      syncCompetitorProfileFn: async () => ({ tombstoned: true, is_removed_404: true, profile_status: 'removed_404', http_status: 404, reason: 'REMOVED_404_TOMBSTONE' }),
      syncCompetitorBoardsFn: async () => { nonActiveBoards++; }
    });
    const persQp = await quickPulseCreator(makeDeadSql(), 88, '', {
      workspaceId: 2,
      syncCompetitorProfileFn: async () => ({ is_personal_account: true, profile_status: 'personal', reason: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' }),
      syncCompetitorBoardsFn: async () => { nonActiveBoards++; }
    });
    assert.deepEqual([tombQp.tombstoned, tombQp.is_removed_404, persQp.is_personal_account, nonActiveBoards], [true, true, true, 0]);

    // Explicit watchlisted creator stays protected (stamped last_synced_at + profile_status, zero deletes, zero dead_strike_dates)
    const protectedSql = makeDeadSql({ isWatchlisted: true });
    const protectedRes = await quickPulseCreator(protectedSql, 88, '', { disableGlobalCookieFallback: true, workspaceId: 2 });
    assert.equal(protectedRes.pruned, false);
    assert.equal(protectedRes.deleted, false);
    assert.equal(protectedRes.protected, true);
    assert.equal(protectedSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)), false);
    assert.equal(protectedSql.calls.some((c) => /dead_strike_dates/i.test(c.sql)), false);
    assert.ok(protectedSql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql) && /dead_shell_reason/i.test(c.sql) && /last_synced_at\s*=\s*NOW\(\)/i.test(c.sql)));

    // Non-watchlisted dead creator unlinks & reaps on Strike 3 across quickPulseCreator & runFullSweepCreator
    const qpSql = makeDeadSql({ isWatchlisted: false });
    const qpRes = await quickPulseCreator(qpSql, 88, '', { disableGlobalCookieFallback: true, workspaceId: 2 });
    assert.equal(qpRes.pruned, true);
    assert.equal(qpRes.deleted, true);
    assert.ok(qpSql.calls.some((c) => /DELETE FROM competitor_profiles/i.test(c.sql)));

    const fsSql = makeDeadSql({ isWatchlisted: false });
    const fsRes = await runFullSweepCreator(fsSql, 88, { workspaceId: 2 });
    assert.equal(fsRes.pruned, true);
    assert.equal(fsRes.deleted, true);
  } finally {
    globalThis.fetch = origFetch;
  }

  // GET /api/creators on WS2+ returns 500 on non-transient scope query errors and 503 only on transient PG drops
  let ws2ScopeErrMode = 'non_transient';
  const failingWs2Sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/FROM workspace_watchlist|FROM folder_competitor_items|FROM keyword_folders/i.test(q)) {
      if (ws2ScopeErrMode === 'transient') {
        throw Object.assign(new Error('sorry, too many clients already'), { code: '53300' });
      }
      throw new Error('DB_SCOPE_QUERY_FAILED');
    }
    return [];
  });
  const failingWs2App = await createPooledTestApp({ sql: failingWs2Sql });
  try {
    const ws2ErrRes = await failingWs2App.inject({
      method: 'GET', url: '/api/creators?limit=20&refresh=true&_t=1',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(ws2ErrRes.statusCode, 500);

    ws2ScopeErrMode = 'transient';
    const ws2TransientRes = await failingWs2App.inject({
      method: 'GET', url: '/api/creators?limit=20&refresh=true&_t=2',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(ws2TransientRes.statusCode, 503);
    assert.equal(ws2TransientRes.json().error, 'DB_UNAVAILABLE');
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
    if (/FROM folder_competitor_items fci/i.test(q) && /ORDER BY[\s\S]*cp\.monthly_reach DESC NULLS LAST/i.test(q)) {
      return [{ id: 31, username: 'folder42_creator', display_name: 'Folder &amp; 42', monthly_reach: 5000, profile_views: 9000, total_pins: 40, is_watchlisted: false, discovery_source: 'serp_auto' }];
    }
    if (/FROM folder_competitor_items fci/i.test(q)) return [{ competitor_id: 31, handle: 'folder42_creator' }];
    if (/WITH ws_profiles AS/i.test(q)) {
      return [{ total_scoped_creators: 1, active_count: 1, paused_count: 0, total_audience: 5000, total_impressions: 9000, pins_tracked: 40 }];
    }
    if (/FROM competitor_profiles/i.test(q) && /ORDER BY[\s\S]*monthly_reach DESC NULLS LAST/i.test(q)) {
      return [{ id: 31, username: 'folder42_creator', display_name: 'Folder &amp; 42', monthly_reach: 5000, profile_views: 9000, total_pins: 40, is_watchlisted: false, discovery_source: 'serp_auto' }];
    }
    return [];
  });
  const folderCreatorsApp = await createPooledTestApp({ sql: folderScopedSql });
  try {
    const folderCreatorsRes = await folderCreatorsApp.inject({
      method: 'GET', url: '/api/creators?limit=60&workspace_scope=1&folder_id=42',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(folderCreatorsRes.statusCode, 200);
    const payload = folderCreatorsRes.json();
    assert.equal(payload.competitors.length, 1);
    assert.equal(payload.competitors[0].display_name, 'Folder & 42');
    assert.equal(payload.competitors[0].is_watchlisted, false);
    assert.equal(payload.competitors[0].discovery_source, 'serp_auto');
    assert.equal(folderScopedSql.calls.some((c) => /account_type/i.test(c.sql)), false);
  } finally {
    await folderCreatorsApp.close();
  }

  // POST /api/creators with add_to_watchlist: false + folder_id writes folder_competitor_items ONLY (0 workspace_watchlist writes)
  const noWlCalls = [];
  const noWlSql = createMockSql((q) => {
    noWlCalls.push(q);
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
    }
    if (/FROM keyword_folders/i.test(q)) return [{ id: 42, name: 'Folder 42', workspace_id: 1, metadata: {} }];
    if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 301, username: 'folder_only_chef', display_name: 'folder_only_chef' }];
    return [];
  });
  const noWlApp = await createPooledTestApp({ sql: noWlSql });
  try {
    const addRes = await noWlApp.inject({
      method: 'POST',
      url: '/api/creators',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
      payload: { username: 'folder_only_chef', folder_id: 42, add_to_watchlist: false }
    });
    assert.equal(addRes.statusCode, 200);
    assert.equal(noWlCalls.some((q) => /INSERT INTO workspace_watchlist/i.test(q)), false, 'add_to_watchlist: false must NEVER write workspace_watchlist');
    assert.ok(noWlCalls.some((q) => /INSERT INTO folder_competitor_items/i.test(q)), 'add_to_watchlist: false with folder_id must still enroll folder_competitor_items');
  } finally {
    await noWlApp.close();
  }
}

export async function runWatchlistSweepModeTests() {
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
}
