/**
 * tests/helpers/creators-phase4a3-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3D (Phase 4A.3):
 * ON CONFLICT guard & 409 CREATOR_SHARED, bidirectional pins/hub/tracked-pins
 * isolation & alias parity, and workflow workspace_id, allowPat, & crawl_mode validation.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  trackCompetitor,
  getCompetitorsOverview,
  listCompetitors
} from '../../src/modules/creators/competitors-crud.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';

export async function runPhase4A3GuardsTests() {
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
  assert.equal(/\bis_active\b/i.test(upsertCall.sql), false, 'V6 trackCompetitor must never mutate shared competitor_profiles.is_active');
  assert.ok(upsertCall.values.includes(''), 'omitted display_name must bind empty explicitDisplayName');
  assert.ok(upsertCall.values.includes('{}'), 'omitted metadata flags must bind empty metaPatch {}');

  await getCompetitorsOverview(directSql, { workspaceId: 1 });
  await listCompetitors(directSql, { workspaceId: 1 });
  const ws1OverviewCall = directSql.calls.find((c) => c.sql.includes('total_profiles') && c.sql.includes('workspace_watchlist'));
  const ws1ListCall = directSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp') && c.sql.includes('ORDER BY cp.monthly_reach DESC'));
  assert.ok(ws1OverviewCall && ws1OverviewCall.sql.includes('workspace_creator_tracked_pins'), 'WS1 overview SQL must scope creators across all 3 canonical link tables');
  assert.ok(ws1ListCall && ws1ListCall.sql.includes('workspace_creator_tracked_pins'), 'WS1 listCompetitors SQL must scope creators across all 3 canonical link tables');

  // Stateful multi-tenant mock:
  // #77 secret_ws1_handle (WS1 only), #88 secret_ws2_handle (WS2 only), #99 shared_handle (WS1 + WS2), #66 unowned_default (unowned WS1 default)
  const profiles = [
    { id: 66, username: 'unowned_default', display_name: 'Default Creator', is_active: true, has_full_sweep: false, monthly_reach: 10000, profile_views: 25000, total_pins: 10 },
    { id: 77, username: 'secret_ws1_handle', display_name: 'WS1 Creator', is_active: true, has_full_sweep: true, monthly_reach: 40000, profile_views: 80000, total_pins: 20 },
    { id: 88, username: 'secret_ws2_handle', display_name: 'Original WS2 Name', is_active: true, has_full_sweep: true, monthly_reach: 90000, profile_views: 150000, total_pins: 50 },
    { id: 99, username: 'shared_handle', display_name: 'Shared Creator', is_active: true, has_full_sweep: true, monthly_reach: 30000, profile_views: 60000, total_pins: 15 }
  ];
  const makeMultiTenantSql = () => createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
      const pids = vals.find((v) => Array.isArray(v)) || ['100000000000077'];
      return pids.map((pin_id) => ({ pin_id }));
    }
    if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const targetId = Number(vals[0]);
      const targetUser = String(vals[2] || '').toLowerCase();
      const wid = Number(vals[vals.length - 1]);
      if (targetId === 77 || targetUser === 'secret_ws1_handle') return wid === 1 ? [{ owned: true, other_workspace_count: 0, has_full_sweep: true }] : [{ owned: false, other_workspace_count: 1, has_full_sweep: false }];
      if (targetId === 88 || targetUser === 'secret_ws2_handle') return wid === 2 ? [{ owned: true, other_workspace_count: 0, has_full_sweep: true }] : [{ owned: false, other_workspace_count: 1, has_full_sweep: false }];
      if (targetId === 99 || targetUser === 'shared_handle') return [{ owned: true, other_workspace_count: 1, has_full_sweep: true }];
      if (targetId === 66 || targetUser === 'unowned_default') return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
      return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('total_profiles')) {
      const wid = Number(vals[0]);
      const count = wid === 2 ? 2 : 2;
      return [{ total_profiles: count, active_count: count, paused_count: 0, total_audience: 170000, total_impressions: 315000, combined_reach: 170000, total_pins_tracked: 95 }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('ORDER BY cp.monthly_reach DESC')) {
      const wid = Number(vals[0]);
      if (wid === 2) return profiles.filter((p) => p.id === 88 || p.id === 99);
      return profiles.filter((p) => p.id === 77 || p.id === 99);
    }
    if (q.includes('SELECT id, username, display_name') && q.includes('FROM competitor_profiles')) {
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
      const wid = Number(vals[0]);
      const count = wid === 2 ? 2 : 2;
      return [{ total_profiles: count, active_count: count, paused_count: 0, total_audience: 170000, total_impressions: 315000, combined_reach: 170000, total_pins_tracked: 95 }];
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

    // POST /api/creators/status: V6 updates workspace-scoped folder_competitor_items / workspace_watchlist (0 shared competitor_profiles UPDATEs)
    const sharedStatus = await p1App.inject({
      method: 'POST',
      url: '/api/creators/status',
      headers: ws1Headers,
      remoteAddress: '127.0.0.7',
      payload: { account: 'shared_handle', is_active: false }
    });
    assert.equal(sharedStatus.statusCode, 200);
    assert.equal(p1Sql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false);
    assert.ok(p1Sql.calls.some((c) => /UPDATE folder_competitor_items/i.test(c.sql)));
    assert.ok(p1Sql.calls.some((c) => /UPDATE workspace_watchlist/i.test(c.sql)));

    const soleStatus = await p1App.inject({
      method: 'POST',
      url: '/api/creators/status',
      headers: ws1Headers,
      remoteAddress: '127.0.0.7',
      payload: { account: 'secret_ws1_handle', is_active: false }
    });
    assert.equal(soleStatus.statusCode, 200);
    assert.equal(p1Sql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false);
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
    assert.equal(ws1Usernames.includes('unowned_default'), false, 'V6 WS1 hub must enforce symmetric ownership (exclude unowned #66)');
    assert.equal(ws1Usernames.includes('secret_ws1_handle'), true, 'WS1 hub must include WS1-owned creator #77');
    assert.equal(ws1Usernames.includes('shared_handle'), true, 'WS1 hub must include shared creator #99');
    assert.equal(ws1Hub.json().overview.tracked_profiles, 2, 'WS1 overview must reflect strictly WS1-owned creators');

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
    assert.ok(umpQueries.some((c) => c.values.includes(1) && c.sql.includes('workspace_watchlist')), 'Unscoped WS1 /api/creators/pins must bind workspaceId=1 symmetrically');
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
}
