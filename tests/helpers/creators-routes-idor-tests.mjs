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
  auditSweepCompetitor,
  quickPulseCreator,
  deepHarvestCreator
} from '../../src/modules/creators/creator-analytics.mjs';
import { bulkPulseTrackFolderCreators } from '../../src/modules/keywords/folders-crud.mjs';
import {
  normalizeWatchlistEntityKey,
  listWatchlist,
  updateWatchlistItem
} from '../../src/modules/workspaces/tracking.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';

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
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const wid = Number(vals[vals.length - 1]);
        return wid === 1
          ? [{ owned: true, other_workspace_count: 1, has_full_sweep: true }]
          : [{ owned: false, other_workspace_count: 1, has_full_sweep: false }];
      }
      if (q.includes('FROM competitor_profiles')) {
        return [{ id: 77, username: 'ws1_only_creator', source_folder_id: 13, has_full_sweep: true }];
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
    if (/FROM folder_competitor_items fci/i.test(q) && /ORDER BY cp\.monthly_reach DESC/i.test(q)) {
      return [{ id: 31, username: 'folder42_creator', display_name: 'Folder &amp; 42', monthly_reach: 5000, profile_views: 9000, total_pins: 40 }];
    }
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
