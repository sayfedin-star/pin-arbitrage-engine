/**
 * tests/helpers/creators-cutover-bounceback-tests.mjs
 *
 * Extracted behavioral regression tests for Round-1 bounce-back #27 (`< 485 LOC`, zero `node:fs`):
 * 1. P1-06 `creator-pins-totals.mjs`: workspace-anchored `pin_velocity_gate` on `qualified_total`, `curator_qualified_total`, `high_velocity_total`
 * 2. P1-06 `boards-read-and-detail.mjs`: workspace-anchored `pin_velocity_gate` on `GET /api/creators/boards` (`rawBoards` + `board24hRows` `gain_24h`)
 * 3. P1-06 `tracked-pins-service.mjs`: workspace-anchored `pin_velocity_gate` on `POST /api/creators/tracked-pins/bulk` (`mode: 'filter'`, `min_velocity_24h`)
 * 4. P1-01 `creators-target-helpers.mjs`: watchlist-only `{ usernames, username }` (`owned.id === null`), duplicate matching targets & strict conflict 400s
 * 5. P1-01 `creators-sync-routes.mjs`: first-seen order deduplication in fleet & direct `POST /api/creators/dispatch-crawl`
 */

import assert from 'node:assert/strict';

import { getCompetitorBoards } from '../../src/modules/creators/boards-read-and-detail.mjs';
import { invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const WORKSPACES = [
  { id: 1, name: 'Workspace 1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const WS_HEADERS = (wid = 2) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

function assertValidVelocityGateSql(q, label) {
  assert.match(q, /pin_anchors AS/i, `${label} must include pin_anchors CTE`);
  assert.match(q, /pin_velocity_gate AS/i, `${label} must include pin_velocity_gate CTE`);
  assert.match(q, /FROM pins_daily_metrics pdm/i, `${label} must read pins_daily_metrics via S1 lateral`);
  assert.match(q, /LIMIT 2/i, `${label} must bound post-anchor history scan to LIMIT 2`);
  assert.match(q, /ws_vel\.has_multi_day_saves/i, `${label} must enforce >= 2 post-anchor UTC days via S1 lateral`);
  assert.match(q, /LEFT JOIN pin_velocity_gate pvg ON pvg\.pin_id/i, `${label} must left-join pin_velocity_gate`);
  assert.doesNotMatch(q, /\),\s*(SELECT|INSERT)\b/i, `${label} must not emit a trailing comma before SELECT/INSERT`);
}

export async function runVelocityTotalsBoardsAndTrackedBouncebackTests() {
  await invalidateEdgeCache();
  const pdmDates = ['2026-12-01', '2026-12-04', '2026-12-06', '2026-12-07'];
  const anchorByWs = { 1: '2026-12-01', 2: '2026-12-07' };
  const unlockedForWs = (wid) => pdmDates.filter((d) => d >= anchorByWs[wid]).length >= 2;
  const seen = { totals: 0, rawBoards: 0, board24h: 0, bulkFilter: 0 };

  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES;
    if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
      return [{ id: 55, username: 'shared_chef', owned: true, other_workspace_count: 1, has_full_sweep: true, watchlist_mode: 'full_sweep' }];
    }
    if (/FROM competitor_profiles/i.test(q) && /LIMIT 1/i.test(q)) {
      return [{ id: 55, username: 'shared_chef', website_url: 'https://sharedchef.example.com', has_full_sweep: true }];
    }
    if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 55 }];

    const wid = vals.includes(2) ? 2 : 1;
    const unlocked = unlockedForWs(wid);

    if (/WITH direct_pins AS MATERIALIZED/i.test(q) && /ksp_scoped AS MATERIALIZED/i.test(q)) {
      seen.totals++;
      assertValidVelocityGateSql(q, 'creator-pins-totals');
      assert.match(q, /pvg\.ws_daily_save_velocity[\s\S]*AS ws_daily_save_velocity/i);
      assert.match(q, /pvg\.pin_id IS NOT NULL AND NOT COALESCE\(pvg\.has_save_ceiling, FALSE\)[\s\S]*COALESCE\(pvg\.ws_daily_save_velocity, 0\) >= 3\.5/i);
      assert.doesNotMatch(q, /\b(?:dp|cp)\.ump_vel\b|ump\.daily_save_velocity|ump\.delta_saves_24h/i);
      return [{
        catalog_total: 1, external_pins_total: 0,
        qualified_total: unlocked ? 1 : 0, ranked_total: 0, active_serp_total: 0, vault_serp_total: 0,
        high_velocity_total: unlocked ? 1 : 0,
        curator_pins_total: 1, curator_qualified_total: unlocked ? 1 : 0,
        curator_ranked_total: 0, curator_active_serp_total: 0, curator_vault_serp_total: 0,
        boards_json: [{ board_name: 'Dinners', count: 1 }]
      }];
    }
    if (/FROM ordered_paged/i.test(q)) {
      assertValidVelocityGateSql(q, 'creator-pins-list');
      return [{
        competitor_id: 55, board_id: 'b1', pin_id: '900000000001', title: 'Low-Save Fast Pin',
        link_domain: 'sharedchef.example.com', destination_url: 'https://sharedchef.example.com/fast',
        save_count: 25, repin_count: 5, comment_count: 1, share_count: 0,
        velocity: unlocked ? 18.5 : null, delta_saves_24h: unlocked ? 18 : null, delta_repins_24h: unlocked ? 4 : null,
        is_linkless: false, is_product: false, is_qualified: unlocked, is_ranked: false, is_active_serp: false, is_vault_serp: false, is_tracked: false, full_count: 1
      }];
    }
    if (/FROM competitor_boards cb/i.test(q) && /WITH deduped AS/i.test(q)) {
      return [{ id: 1, competitor_id: 55, board_id: 'b-real-1', name: 'Dinners', pin_count: 10, total_saves: 800, metadata: {} }];
    }
    if (/board_rollup AS/i.test(q)) {
      seen.rawBoards++;
      assertValidVelocityGateSql(q, 'boards-read-and-detail:rawBoards');
      return [{ name: 'Dinners', pin_count: 10, follower_count: 0, total_saves: 800, total_repins: 100, gain_24h: unlocked ? 42 : 0 }];
    }
    if (/board_24h_gains AS/i.test(q)) {
      seen.board24h++;
      assertValidVelocityGateSql(q, 'boards-read-and-detail:board24hRows');
      assert.match(q, /GROUP BY cbp\.board_id/i);
      return [{ board_id: 'b-real-1', gain_24h: unlocked ? 42 : 0 }];
    }
    if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) {
      seen.bulkFilter++;
      assertValidVelocityGateSql(q, 'tracked-pins-service:bulkFilter');
      assert.match(q, /candidate_pins AS MATERIALIZED/i);
      assert.match(q, /COALESCE\(pvg\.ws_delta_saves_24h::double precision, pvg\.ws_daily_save_velocity\)/i);
      assert.doesNotMatch(q, /cp_cand\.(?:delta_saves_24h|daily_save_velocity)|ump\.(?:delta_saves_24h|daily_save_velocity)/i);
      assert.match(q, /ORDER BY mp\.pin_id ASC/i);
      return unlocked ? [{ pin_id: '900000000001' }] : [];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql });
  try {
    // 1. creator-pins-totals parity via live GET /api/creators/all-pins (official + curators scopes)
    const ws2AllPins = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.101' });
    assert.equal(ws2AllPins.statusCode, 200);
    assert.deepEqual(
      [ws2AllPins.json().qualified_total, ws2AllPins.json().high_velocity_total, ws2AllPins.json().pins[0].is_qualified],
      [0, 0, false]
    );
    const ws2Curators = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&scope=curators&bypass_cache=1', headers: WS_HEADERS(2), remoteAddress: '127.0.0.107' });
    assert.equal(ws2Curators.statusCode, 200);
    assert.equal(ws2Curators.json().qualified_total, 0);

    const ws1AllPins = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&bypass_cache=1', headers: WS_HEADERS(1), remoteAddress: '127.0.0.102' });
    assert.equal(ws1AllPins.statusCode, 200);
    assert.deepEqual(
      [ws1AllPins.json().qualified_total, ws1AllPins.json().high_velocity_total, ws1AllPins.json().pins[0].is_qualified],
      [1, 1, true]
    );
    const ws1Curators = await app.inject({ method: 'GET', url: '/api/creators/all-pins?id=55&scope=curators&bypass_cache=1', headers: WS_HEADERS(1), remoteAddress: '127.0.0.108' });
    assert.equal(ws1Curators.statusCode, 200);
    assert.equal(ws1Curators.json().qualified_total, 1);

    // 2. boards-read-and-detail gain_24h gating via live GET /api/creators/boards (stored boards path)
    const ws2Boards = await app.inject({ method: 'GET', url: '/api/creators/boards?id=55', headers: WS_HEADERS(2), remoteAddress: '127.0.0.103' });
    assert.equal(ws2Boards.statusCode, 200);
    assert.equal(ws2Boards.json().boards[0].gain_24h, 0);
    assert.equal(ws2Boards.json().boards[0]['24h_gain'], 0);
    const ws1Boards = await app.inject({ method: 'GET', url: '/api/creators/boards?id=55', headers: WS_HEADERS(1), remoteAddress: '127.0.0.104' });
    assert.equal(ws1Boards.statusCode, 200);
    assert.equal(ws1Boards.json().boards[0].gain_24h, 42);
    assert.equal(ws1Boards.json().boards[0]['24h_gain'], 42);

    // Also verify rawBoards fallback path (when storedBoards is empty) suppresses gain_24h on WS2 Day 1
    const rawOnlySql = createMockSql((q, vals) => {
      if (/SELECT id FROM competitor_profiles/i.test(q)) return [{ id: 55 }];
      if (/board_rollup AS/i.test(q)) {
        assertValidVelocityGateSql(q, 'boards-read-and-detail:rawBoards-fallback');
        return [{ name: 'Salads', pin_count: 5, follower_count: 0, total_saves: 300, total_repins: 20, gain_24h: vals.includes(2) ? 0 : 19 }];
      }
      return [];
    });
    const ws2Raw = await getCompetitorBoards(rawOnlySql, 55, { username: 'shared_chef', workspaceId: 2, hasFullSweep: true });
    const ws1Raw = await getCompetitorBoards(rawOnlySql, 55, { username: 'shared_chef', workspaceId: 1, hasFullSweep: true });
    assert.equal(ws2Raw[0].gain_24h, 0);
    assert.equal(ws1Raw[0].gain_24h, 19);

    // 3. tracked-pins-service bulk filter min_velocity_24h gating via live POST /api/creators/tracked-pins/bulk
    const ws2Bulk = await app.inject({
      method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(2), remoteAddress: '127.0.0.105',
      payload: JSON.stringify({ competitor_id: 55, mode: 'filter', filters: { min_velocity_24h: 10 } })
    });
    assert.equal(ws2Bulk.statusCode, 200, `WS2 bulk filter failed: ${ws2Bulk.body}`);
    assert.equal(ws2Bulk.json().enrolled_count, 0);
    assert.deepEqual(ws2Bulk.json().pin_ids, []);

    const ws1Bulk = await app.inject({
      method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(1), remoteAddress: '127.0.0.106',
      payload: JSON.stringify({ competitor_id: 55, mode: 'filter', filters: { min_velocity_24h: 10 } })
    });
    assert.equal(ws1Bulk.statusCode, 200, `WS1 bulk filter failed: ${ws1Bulk.body}`);
    assert.equal(ws1Bulk.json().enrolled_count, 1);
    assert.deepEqual(ws1Bulk.json().pin_ids, ['900000000001']);
  } finally {
    await app.close();
  }

  assert.deepEqual(seen, { totals: 4, rawBoards: 2, board24h: 2, bulkFilter: 2 });
}

export async function runTargetHelpersAndDispatchDedupBouncebackTests() {
  const dbState = {
    profiles: [
      { id: 10, username: 'existing_full', ownedBy: [2], mode: 'full_sweep' }
    ],
    watchlistOnly: [
      { workspace_id: 2, entity_key: 'watch_only', sweep_mode: 'full_sweep', is_paused: false },
      { workspace_id: 2, entity_key: 'watch_alpha', sweep_mode: 'metrics_only', is_paused: false },
      { workspace_id: 2, entity_key: 'watch_beta', sweep_mode: 'metrics_only', is_paused: false }
    ]
  };

  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES;
    if (/FROM workspace_settings/i.test(q)) return [];
    if (/WITH matched_profiles AS/i.test(q) && /FULL OUTER JOIN watched_handles/i.test(q)) {
      const idsArg = vals.find((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number')) || [];
      const usersArg = vals.find((v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) || [];
      const rows = [];
      for (const p of dbState.profiles) {
        if (idsArg.includes(p.id) || usersArg.includes(p.username)) {
          rows.push({ id: p.id, username: p.username, watchlist_mode: p.mode, has_full_sweep: p.mode === 'full_sweep' });
        }
      }
      for (const w of dbState.watchlistOnly) {
        if (usersArg.includes(w.entity_key)) {
          const isFull = w.sweep_mode === 'full_sweep' && !w.is_paused;
          rows.push({ id: null, username: w.entity_key, watchlist_mode: isFull ? 'full_sweep' : 'metrics_only', has_full_sweep: isFull });
        }
      }
      return rows;
    }
    if (/WITH target AS/i.test(q) && /creator_workspaces AS/i.test(q)) {
      const target = vals[0];
      const p = dbState.profiles.find((x) => x.id === Number(target) || x.username === String(target).toLowerCase());
      if (p) return [{ id: p.id, username: p.username, owned: true, other_workspace_count: 0, watchlist_mode: p.mode, has_full_sweep: p.mode === 'full_sweep' }];
      const w = dbState.watchlistOnly.find((x) => x.entity_key === String(target).toLowerCase());
      if (w) {
        const isFull = w.sweep_mode === 'full_sweep' && !w.is_paused;
        return [{ id: null, username: null, owned: true, other_workspace_count: 0, watchlist_mode: isFull ? 'full_sweep' : 'metrics_only', has_full_sweep: isFull }];
      }
      return [{ owned: false, other_workspace_count: 0 }];
    }
    if (/INSERT INTO competitor_profiles/i.test(q)) {
      const u = String(vals[0] || 'watch_alpha');
      return [{ id: u === 'watch_beta' ? 202 : 201, username: u, monthly_reach: 12000, profile_views: 12000, total_pins: 25, total_boards: 3 }];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_bounceback_dedup_123', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' } });
  let dispatched = [];
  const directUsersFetched = [];
  try {
    await withMockedGlobalFetch(async (url, init) => {
      const urlStr = String(url || '');
      if (urlStr.includes('api.github.com')) {
        dispatched.push((init?.body ? JSON.parse(init.body) : {})?.inputs?.target_account);
        return new Response(null, { status: 204 });
      }
      const userMatch = decodeURIComponent(urlStr).match(/"username":"([^"]+)"/) || urlStr.match(/pinterest\.com\/([^/?]+)\//i);
      const handle = (userMatch ? userMatch[1] : 'unknown').toLowerCase();
      directUsersFetched.push(handle);
      return new Response(JSON.stringify({
        resource_response: {
          data: { username: handle, full_name: handle, follower_count: 500, pin_count: 25, board_count: 3, monthly_views: 12000 }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }, async () => {
      // 4a. Watchlist-only `{ usernames: ['watch_only'], username: 'watch_only' }` (owned.id === null) succeeds 202
      const okWatchSingle = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.111',
        payload: JSON.stringify({ usernames: ['watch_only'], username: 'watch_only', crawl_mode: 'full_sweep' })
      });
      assert.equal(okWatchSingle.statusCode, 202, `Watchlist-only matching username failed: ${okWatchSingle.body}`);
      assert.deepEqual(dispatched, ['watch_only']);

      // 4b. Duplicate matching `{ usernames: ['existing_full', 'EXISTING_FULL'], username: 'existing_full' }` succeeds 202 & dispatches once
      dispatched = [];
      const okDupMatch = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.112',
        payload: JSON.stringify({ usernames: ['existing_full', 'EXISTING_FULL'], username: 'existing_full', crawl_mode: 'full_sweep' })
      });
      assert.equal(okDupMatch.statusCode, 202, `Duplicate matching username failed: ${okDupMatch.body}`);
      assert.equal(okDupMatch.json().dispatched_count, 1);
      assert.deepEqual(dispatched, ['existing_full']);

      // 4c. Conflict `{ competitor_ids: [10], usernames: ['watch_only'] }` rejects 400 (zero Number(null)->0 bug)
      dispatched = [];
      const conflictIdUser = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.113',
        payload: JSON.stringify({ competitor_ids: [10], usernames: ['watch_only'], crawl_mode: 'full_sweep' })
      });
      assert.equal(conflictIdUser.statusCode, 400);
      assert.equal(dispatched.length, 0);

      // 4d. Mismatch `{ usernames: ['watch_only', 'existing_full'], username: 'watch_only' }` & `{ usernames: ['watch_only'], competitor_id: 10 }` reject 400
      const mismatchMulti = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.114',
        payload: JSON.stringify({ usernames: ['watch_only', 'existing_full'], username: 'watch_only', crawl_mode: 'full_sweep' })
      });
      assert.equal(mismatchMulti.statusCode, 400);
      const mismatchCompId = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.115',
        payload: JSON.stringify({ usernames: ['watch_only'], competitor_id: 10, crawl_mode: 'full_sweep' })
      });
      assert.equal(mismatchCompId.statusCode, 400);
      assert.equal(dispatched.length, 0);

      // 5a. Fleet batch deduplication preserves first-seen order in 1 CSV dispatch: ['watch_alpha', 'watch_beta', 'WATCH_ALPHA'] -> 'watch_alpha,watch_beta'
      dispatched = [];
      const fleetDedup = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.116',
        payload: JSON.stringify({ usernames: ['watch_alpha', 'watch_beta', 'WATCH_ALPHA'], crawl_mode: 'metrics_only' })
      });
      assert.equal(fleetDedup.statusCode, 202, `Fleet dedup failed: ${fleetDedup.body}`);
      assert.equal(fleetDedup.json().dispatched_count, 2);
      assert.equal(fleetDedup.json().total, 2);
      assert.deepEqual(dispatched, ['watch_alpha,watch_beta']);

      // 5b. Direct batch deduplication preserves first-seen order (strictly 2 pulse executions, not 3)
      const directDedup = await app.inject({
        method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), remoteAddress: '127.0.0.117',
        payload: JSON.stringify({ usernames: ['watch_alpha', 'watch_beta', 'WATCH_ALPHA'], crawl_mode: 'metrics_only', execution_mode: 'direct' })
      });
      assert.equal(directDedup.statusCode, 200, `Direct dedup failed: ${directDedup.body}`);
      assert.deepEqual(directDedup.json().results.map((r) => r.username), ['watch_alpha', 'watch_beta']);
      assert.deepEqual([...new Set(directUsersFetched)], ['watch_alpha', 'watch_beta']);
      assert.equal(directUsersFetched.filter((u) => u === 'watch_alpha').length, 1);
    });
  } finally {
    await app.close();
  }
}
