/**
 * tests/helpers/creators-phase4a4-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3E (Phase 4A.4):
 * Exact handle & unconditional scopeWid on GET /api/creators/pins,
 * atomic POST /api/creators workspace enrollment, and creator/board wire URL XSS sanitizers.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  getTopDestinationUrls,
  getTopDestinationUrlPins
} from '../../src/modules/creators/creator-harvest-and-archive.mjs';
import { listCompetitorAccountPins } from '../../src/modules/creators/creator-pins-list.mjs';
import {
  TEST_API_KEY,
  createMockSql
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runPhase4A4GuardsTests() {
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
          has_full_sweep: true,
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
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const arg = vals[0];
      const targetId = typeof arg === 'number' && Number.isInteger(arg) ? arg : (/^\d+$/.test(String(arg || '')) ? Number(arg) : null);
      const targetUser = targetId === null ? String(arg || '').toLowerCase() : '';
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
      return [{ ...(prof || {}), owned, other_workspace_count: other, has_full_sweep: owned }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('total_profiles')) {
      return [{ total_profiles: stateProfiles.length, active_count: stateProfiles.length, paused_count: 0, total_audience: 12000 * stateProfiles.length, total_impressions: 30000 * stateProfiles.length, combined_reach: 12000 * stateProfiles.length, total_pins_tracked: 5 * stateProfiles.length }];
    }
    if (q.includes('FROM competitor_profiles') && /ORDER BY[\s\S]*cp\.monthly_reach DESC/i.test(q)) {
      const wid = Number(vals[0]);
      return stateProfiles.filter((p) => (
        stateWatchlist.some((w) => w.workspace_id === wid && w.entity_key === p.username) ||
        stateFci.some((f) => f.workspace_id === wid && f.competitor_id === p.id)
      ));
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      const arg = vals[0];
      return stateProfiles.filter((p) => p.id === Number(arg) || p.username === String(arg || '').toLowerCase());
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
  const enrollApp = await createPooledTestApp({ sql: statefulSql });
  try {
    // Foreign folder_id -> 404 with 0 writes; invalid folder_id -> 400 with 0 writes
    const badFidRes = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'never_created', folder_id: 'not_an_id' } });
    assert.equal(badFidRes.statusCode, 400);
    const foreignFidRes = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'never_created', folder_id: 11 } });
    assert.equal(foreignFidRes.statusCode, 404);
    assert.equal(stateProfiles.length, 0);

    // Brand-new WS2 creator with explicit watchlist intent + with folder_id=22
    const ws2Create1 = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2', add_to_watchlist: true } });
    const ws2Create2 = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2_folder', folder_id: 22 } });
    const ws1Create = await enrollApp.inject({ method: 'POST', url: '/api/creators', headers: ws1Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws1', folder_id: 11 } });
    assert.equal(ws2Create1.statusCode, 200);
    assert.equal(ws2Create2.statusCode, 200);
    assert.equal(ws1Create.statusCode, 200);
    assert.ok(stateWatchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'brand_new_ws2'));
    assert.ok(stateFci.some((f) => f.workspace_id === 2 && f.folder_id === 22));
    assert.equal(stateWatchlist.some((w) => w.workspace_id === 2 && w.entity_key === 'brand_new_ws2_folder'), false, 'Lock 2: folder_id without add_to_watchlist:true must NOT insert into workspace_watchlist');
    assert.ok(stateFci.some((f) => f.workspace_id === 1 && f.folder_id === 11));
    assert.equal(stateWatchlist.some((w) => w.workspace_id === 1 && w.entity_key === 'brand_new_ws1'), false, 'Lock 2: WS1 folder_id without add_to_watchlist:true must NOT insert into workspace_watchlist');

    // Immediate read/detail/sync/dispatch visibility in WS2 + strict exclusion of WS2 creators from WS1!
    const ws2List = await enrollApp.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws2Headers, remoteAddress: '127.0.0.11' });
    assert.deepEqual(ws2List.json().competitors.map((c) => c.username).sort(), ['brand_new_ws2', 'brand_new_ws2_folder']);
    const ws1List = await enrollApp.inject({ method: 'GET', url: '/api/creators?refresh=true', headers: ws1Headers, remoteAddress: '127.0.0.11' });
    assert.deepEqual(ws1List.json().competitors.map((c) => c.username), ['brand_new_ws1'], 'WS1 hub must exclude WS2 brand-new creators');

    const ws2Detail = await enrollApp.inject({ method: 'GET', url: '/api/creators/detail?username=brand_new_ws2', headers: ws2Headers, remoteAddress: '127.0.0.11' });
    assert.equal(ws2Detail.statusCode, 200);
    const retiredSync = await enrollApp.inject({ method: 'POST', url: '/api/creators/sync', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2' } });
    assert.equal(retiredSync.statusCode, 404);
    assert.equal(retiredSync.json().success, false);
    assert.equal(retiredSync.json().ok, undefined);
    const ws2FullSweep = await enrollApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2', crawl_mode: 'full_sweep' } });
    assert.equal(ws2FullSweep.statusCode, 202);
    const ws2Crawl = await enrollApp.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: ws2Headers, remoteAddress: '127.0.0.11', payload: { username: 'brand_new_ws2', crawl_mode: 'discovery' } });
    assert.equal(ws2Crawl.statusCode, 202);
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

  // 2. P1-1: Retired GET /api/creators/pins returns 404; canonical GET /api/creators/all-pins enforces exact handle, tenant isolation & XSS stripping
  const vecSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const targetUser = String(vals[0] || '').toLowerCase();
      const wid = Number(vals[vals.length - 1]);
      if (targetUser === 'chef' || targetUser === 'sec') {
        const id = targetUser === 'chef' ? 201 : 202;
        return wid === 2 ? [{ id, username: targetUser, owned: true, other_workspace_count: 0, has_full_sweep: true }] : [{ id, username: targetUser, owned: false, other_workspace_count: 1, has_full_sweep: false }];
      }
      return wid === 1 ? [{ id: 101, username: 'secret_chef_ws1', owned: true, other_workspace_count: 0, has_full_sweep: true }] : [{ id: 101, username: 'secret_chef_ws1', owned: false, other_workspace_count: 1, has_full_sweep: false }];
    }
    if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
      const loweredVals = vals.map((v) => String(v ?? '').toLowerCase());
      if (loweredVals.includes('chef') || loweredVals.includes('201')) return [{ id: 201, username: 'chef', has_full_sweep: true }];
      if (loweredVals.includes('sec') || loweredVals.includes('202')) return [{ id: 202, username: 'sec', has_full_sweep: true }];
      return [{ id: 101, username: 'secret_chef_ws1', has_full_sweep: true }];
    }
    if (q.includes('FROM universal_master_pins')) {
      if (q.includes('SELECT COUNT(*)')) return [{ total: 1 }];
      return [{
        pin_id: '100000000000201',
        creator_username: 'chef',
        title: 'Safe &amp; Clean',
        destination_url: '&#106;avascript:alert(1)',
        image_url: 'javascript:alert(2)',
        save_count: 40,
        repin_count: 10,
        full_count: 1,
        total_count: 1
      }];
    }
    return [];
  });
  const vecApp = await createPooledTestApp({ sql: vecSql });
  try {
    const retiredPinsRes = await vecApp.inject({ method: 'GET', url: '/api/creators/pins?account=chef', headers: ws2Headers, remoteAddress: '127.0.0.12' });
    assert.equal(retiredPinsRes.statusCode, 404);
    assert.equal(retiredPinsRes.json().success, false);
    assert.equal(retiredPinsRes.json().ok, undefined);

    const vecARes = await vecApp.inject({ method: 'GET', url: '/api/creators/all-pins?username=chef', headers: ws2Headers, remoteAddress: '127.0.0.12' });
    const vecBRes = await vecApp.inject({ method: 'GET', url: '/api/creators/all-pins?username=sec', headers: ws2Headers, remoteAddress: '127.0.0.12' });
    const crossTenantRes = await vecApp.inject({ method: 'GET', url: '/api/creators/all-pins?username=secret_chef_ws1', headers: ws2Headers, remoteAddress: '127.0.0.12' });
    assert.equal(vecARes.statusCode, 200);
    assert.equal(vecBRes.statusCode, 200);
    assert.equal(crossTenantRes.statusCode, 404);

    // P2-4 check on GET /api/creators/all-pins: both destination_url & image_url XSS stripped!
    assert.equal(vecARes.json().pins[0].destination_url, '');
    assert.equal(vecARes.json().pins[0].image_url, '');

    const umpCalls = vecSql.calls.filter((c) => c.sql.includes('FROM universal_master_pins') && !c.sql.includes('SELECT COUNT(*)'));
    assert.ok(umpCalls.length >= 2);
    for (const c of umpCalls) {
      assert.equal(/creator_username[^)]*\)\s*LIKE/i.test(c.sql), false, 'P1-1: creator_username must NEVER use substring LIKE');
      assert.equal(c.values.includes('%chef%'), false);
      assert.equal(c.values.includes('%sec%'), false);
    }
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
    if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return [{
        id: 333, username: 'xss_chef', owned: true, other_workspace_count: 0, has_full_sweep: true,
        display_name: 'XSS &amp; Chef', avatar_url: '&#106;avascript:alert(1)', website_url: 'javascript:alert(2)',
        monthly_reach: 1000, profile_views: 2000, total_pins: 3, metadata: {}
      }];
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
        has_full_sweep: true,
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
  const xssApp = await createPooledTestApp({ sql: xssWireSql });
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
}
