/**
 * tests/helpers/creators-phase4a2-tests.mjs
 *
 * Extracted behavioral tests for Suite 07 Part 3C (Phase 4A.2):
 * POST /api/creators whitelist, Zero-VPS-Egress across all sibling sync routes,
 * complete ownership + redacted 404 + WS1<->WS2 isolation + batch pre-validation,
 * website_domain sanitization, and Stage 2 feed_error guard.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import {
  getCompetitorDetail,
  getTopDestinationUrls,
  listCompetitorAccountPins
} from '../../src/modules/creators/creator-analytics.mjs';
import { syncCompetitorBoardPins } from '../../src/modules/creators/boards-service.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp
} from './mock-harness.mjs';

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
          add_to_watchlist: true,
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
      if (q.includes('WITH visible_links')) {
        return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
      }
      if (q.includes('WITH visible_pins') || q.includes('SELECT DISTINCT ump.pin_id')) {
        const pids = vals.find((v) => Array.isArray(v)) || ['100000000000001'];
        return pids.map((pin_id) => ({ pin_id }));
      }
      if (/creator_workspaces\s+AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const arg = vals[0];
        const targetId = Number(arg);
        const targetUser = String(arg || '').toLowerCase();
        const wid = Number(vals[vals.length - 1]);
        const isWs1Creator = targetId === 77 || targetUser === 'secret_ws1_handle';
        const isWs2Creator = targetId === 88 || targetUser === 'secret_ws2_handle';
        if (isWs1Creator) return wid === 1 ? [{ id: 77, username: 'secret_ws1_handle', owned: true, other_workspace_count: 0, has_full_sweep: true }] : [{ id: 77, username: 'secret_ws1_handle', owned: false, other_workspace_count: 1, has_full_sweep: false }];
        if (isWs2Creator) return wid === 2 ? [{ id: 88, username: 'secret_ws2_handle', owned: true, other_workspace_count: 0, has_full_sweep: true }] : [{ id: 88, username: 'secret_ws2_handle', owned: false, other_workspace_count: 1, has_full_sweep: false }];
        return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
      }
      if (q.includes('FROM competitor_profiles')) {
        const arg = vals[0];
        if (Number(arg) === 77 || String(arg).toLowerCase() === 'secret_ws1_handle') {
          return [{ id: 77, username: 'secret_ws1_handle', source_folder_id: 11, has_full_sweep: true }];
        }
        if (Number(arg) === 88 || String(arg).toLowerCase() === 'secret_ws2_handle') {
          return [{ id: 88, username: 'secret_ws2_handle', source_folder_id: 22, has_full_sweep: true }];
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
      // Batch upfront ownership pre-validation: [77 (owned by WS1), 88 (foreign WS2)] on dispatch-crawl -> 404 with 0 outbound calls (supports `ids` alias too)
      const mixedRes = await fleetApp.inject({
        method: 'POST',
        url: '/api/creators/dispatch-crawl',
        headers: ws1Headers,
        remoteAddress: '127.0.0.4',
        payload: { ids: [77, 88], crawl_mode: 'refresh', execution_mode: 'direct' }
      });
      assert.equal(mixedRes.statusCode, 404, 'dispatch-crawl mixed batch [77, 88] must fail upfront with 404');
      assert.equal(JSON.stringify(mixedRes.json()).includes('secret_ws2_handle'), false);
      assert.equal(outboundCalls, 0, 'Batch pre-validation must perform 0 outbound fetches when any ID is foreign');

      // 3. P1-2: Zero-VPS-Egress across unified dispatch-crawl scopes & related-pins/dispatch-workflow (503 when GITHUB_TOKEN absent, 202/200 fleet dispatch when configured)
      const prevGhToken = process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_TOKEN;
      try {
        const dispatchPayloads = [
          { url: '/api/creators/dispatch-crawl', payload: { id: 77, crawl_mode: 'metrics_only' } },
          { url: '/api/creators/dispatch-crawl', payload: { id: 77, crawl_mode: 'full_sweep' } },
          { url: '/api/creators/dispatch-crawl', payload: { username: 'secret_ws1_handle', crawl_mode: 'pulse_only' } },
          { url: '/api/creators/dispatch-crawl', payload: { ids: [77], crawl_mode: 'refresh' } },
          { url: '/api/creators/dispatch-crawl', payload: { username: 'secret_ws1_handle', crawl_mode: 'single_board', target_boards: ['Recipes'] } },
          { url: '/api/creators/dispatch-crawl', payload: { username: 'secret_ws1_handle', crawl_mode: 'multi_board', board_ids: ['b1', 'b2'] } },
          { url: '/api/creators/related-pins/dispatch-workflow', payload: { competitor_id: 77, pin_ids: '100000000000001' } }
        ];
        for (const ep of dispatchPayloads) {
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
        for (const ep of dispatchPayloads) {
          const res = await fleetApp.inject({ method: 'POST', url: ep.url, headers: ws1Headers, remoteAddress: '127.0.0.6', payload: ep.payload });
          if (ep.url === '/api/creators/dispatch-crawl') {
            assert.equal(res.statusCode, 202, `P1-2: ${ep.url} must return 202 Accepted in default fleet mode`);
            assert.equal(res.json().dispatched, true);
            assert.equal(res.json().execution_mode, 'fleet');
          } else {
            assert.equal(res.statusCode, 200);
          }
        }
        assert.equal(ghDispatches.length, dispatchPayloads.length);
        const boardDispatch = ghDispatches.find((d) => d.body?.inputs?.target_boards === JSON.stringify(['Recipes']));
        assert.ok(boardDispatch && boardDispatch.url.includes('crawler-pipeline.yml/dispatches'), 'single_board must dispatch crawler-pipeline.yml with JSON target_boards');
        assert.equal(boardDispatch.body.inputs.personal_boards_only, 'false');
        const relatedDispatch = ghDispatches.find((d) => d.url.includes('related-pins-crawler.yml/dispatches'));
        assert.ok(relatedDispatch, 'related-pins/dispatch-workflow must dispatch related-pins-crawler.yml');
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
}
