/**
 * tests/helpers/t11-ownership-guards-tests.mjs
 *
 * Extracted behavioral tests for Suite 11 Part 1 (Phase 4A.7):
 * Multi-workspace upfront 400/404 validation and side-effect ordering across
 * folders, keywords, creators, clusters, newborn & watchlist routes.
 */

import assert from 'node:assert/strict';

import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export const WS_HEADERS = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

export async function runPhase4A7OwnershipGuardsTests() {
  const wsRows = [
    { id: 1, name: 'WS1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 2 }
  ];
  let keywordInsertCount = 0;
  let keywordUpdateCount = 0;
  let keywordDeleteCount = 0;
  let fciInsertCount = 0;
  let outboundFetchCount = 0;

  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (fid === 10 && wid === 1) return [{ id: 10, name: 'WS1 F', workspace_id: 1, serp_crawl_enabled: true, metadata: {} }];
      if (fid === 20 && wid === 2) return [{ id: 20, name: 'WS2 F', workspace_id: 2, serp_crawl_enabled: true, metadata: {} }];
      if (fid === 21 && wid === 2) return [{ id: 21, name: 'WS2 Paused', workspace_id: 2, serp_crawl_enabled: false, metadata: {} }];
      return [];
    }
    if (/WITH kw_workspaces AS/i.test(q)) {
      const kid = Number(vals[0]);
      const wid = Number(vals[vals.length - 1]);
      // #501 WS1-only, #502 WS2-only, #503 shared WS1+WS2
      if (kid === 501) return [{ owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1 }];
      if (kid === 502) return [{ owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1 }];
      if (kid === 503) return [{ owned: true, other_workspace_count: 1 }];
      return [{ owned: false, other_workspace_count: 0 }];
    }
    if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q) || (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q))) {
      const targetId = vals[0] !== null ? Number(vals[0]) : null;
      const wid = Number(vals[vals.length - 1]);
      // Creator #701 belongs to WS1 only; #702 belongs to WS2 only
      if (targetId === 701) return [{ id: 701, username: 'c701', owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1, has_full_sweep: true }];
      if (targetId === 702) return [{ id: 702, username: 'c702', owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1, has_full_sweep: true }];
      return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
    }
    if (/INSERT INTO workspace_keywords/i.test(q)) {
      const ids = Array.isArray(vals[2]) ? vals[2] : [vals[1]];
      return ids.map((id) => ({ id: Number(id), keyword_id: Number(id), is_active: false }));
    }
    if (/SELECT DISTINCT tk\.id FROM tracked_keywords tk/i.test(q)) {
      return [{ id: 502 }];
    }
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      const cid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (cid === 90 && wid === 2) return [{ id: 90, workspace_id: 2, seed_keyword: 'soup', keywords: [], metadata: {} }];
      return [];
    }
    if (/FROM newborn_runs/i.test(q) && /WHERE id = ANY/i.test(q)) {
      return [{ id: 801, status: 'completed' }];
    }
    if (/INSERT INTO tracked_keywords/i.test(q)) { keywordInsertCount++; return [{ id: 999, keyword: 'leaked' }]; }
    if (/UPDATE tracked_keywords/i.test(q)) { keywordUpdateCount++; return [{ id: 502 }]; }
    if (/DELETE FROM tracked_keywords|DELETE FROM keyword_folder_items/i.test(q)) { keywordDeleteCount++; return []; }
    if (/INSERT INTO folder_competitor_items/i.test(q)) { fciInsertCount++; return [{ id: 1 }]; }
    return [];
  });

  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(
      async () => {
        outboundFetchCount += 1;
        return new Response(JSON.stringify({}), { status: 200 });
      },
      async () => {
        const h2 = WS_HEADERS(2);

        // 1. POST /api/folders/:id/creators — foreign creator_id/competitor_id -> 404; invalid -> 400
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: h2, payload: JSON.stringify({ competitor_id: 701 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: h2, payload: JSON.stringify({ creator_id: 701 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: h2, payload: JSON.stringify({ creator_id: -5 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: h2, payload: JSON.stringify({ competitor_id: 'abc' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: h2, payload: JSON.stringify({ username: 'bad handle!!' }) })).statusCode, 400);
        assert.equal(fciInsertCount, 0);

        // 2. POST /api/keywords/trends/refresh — foreign folder_id -> 404, invalid -> 400 (retired POST /api/keywords/trends -> 405)
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/trends', headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 10 }) })).statusCode, 405);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/trends/refresh', headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 10 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/trends/refresh', headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 'bad' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/trends/refresh', headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 0 }) })).statusCode, 400);

        // 3. POST /api/newborn/launchpad — foreign folder_id -> 404, invalid -> 400
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/launchpad', headers: h2, payload: JSON.stringify({ folder_id: 10 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/launchpad', headers: h2, payload: JSON.stringify({ folder_id: -3 }) })).statusCode, 400);

        // 4. POST /api/keywords/sync — 0 auto-created rows before foreign folder (404), invalid folder (400), or paused folder (409)
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h2, payload: JSON.stringify({ keyword: 'brand new kw', folder_id: 10 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h2, payload: JSON.stringify({ keyword: 'brand new kw', folder_id: 'bad' }) })).statusCode, 400);
        const syncPaused = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h2, payload: JSON.stringify({ keyword: 'brand new kw', folder_id: 21 }) });
        assert.equal(syncPaused.statusCode, 409);
        assert.equal(syncPaused.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');
        assert.equal(keywordInsertCount, 0, 'POST /api/keywords/sync must NOT auto-create tracked_keywords before folder validation / 409 pause check');

        // 5. POST /api/keywords/status — ids validation (400), foreign (404), shared (workspace-scoped 200, 0 tracked_keywords writes)
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: [] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: ['abc'] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: [502, 501], is_active: false }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: [503], is_active: false }) })).statusCode, 200);
        assert.equal(keywordUpdateCount, 0);

        // 6. DELETE /api/keywords — mixed [own, foreign] -> 404, invalid ids -> 400, 0 deletes
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/keywords', headers: h2, payload: JSON.stringify({ ids: [502, 501] }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/keywords', headers: h2, payload: JSON.stringify({ ids: [502, 'bad'] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/keywords?id=-5', headers: h2 })).statusCode, 400);
        assert.equal(keywordDeleteCount, 0);

        // 7. GET /api/creators?folder_id= & GET /api/folders/by-keyword & GET /api/keywords/expansions
        assert.equal((await app.inject({ method: 'GET', url: '/api/creators?folder_id=10', headers: h2 })).statusCode, 404);
        assert.equal((await app.inject({ method: 'GET', url: '/api/creators?folder_id=abc', headers: h2 })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: '/api/folders/by-keyword?keyword_id=501', headers: h2 })).statusCode, 404);
        assert.equal((await app.inject({ method: 'GET', url: '/api/folders/by-keyword?keyword_id=-2', headers: h2 })).statusCode, 400);
        assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/expansions?folder_id=10', headers: h2 })).statusCode, 404);
        assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/expansions?seed_keyword_id=501', headers: h2 })).statusCode, 404);
        assert.equal((await app.inject({ method: 'GET', url: '/api/keywords/expansions?seed_keyword_id=bad', headers: h2 })).statusCode, 400);

        // 8. Newborn cluster/enrich, cluster/hunt, DELETE /api/newborn/runs & watchlist/:id=0
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: h2, payload: JSON.stringify({ cluster_id: 'abc' }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: h2, payload: JSON.stringify({ cluster_id: 999 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: h2, payload: JSON.stringify({ cluster_id: 'abc', folder_id: 20 }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: h2, payload: JSON.stringify({ cluster_id: 999, folder_id: 20 }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: h2, payload: JSON.stringify({ run_ids: [801, 802] }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: h2, payload: JSON.stringify({ run_ids: [801, 'bad'] }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'PATCH', url: '/api/watchlist/0', headers: h2, payload: JSON.stringify({ is_paused: true }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/0', headers: h2 })).statusCode, 400);

        assert.equal(outboundFetchCount, 0, 'All rejected requests must perform 0 outbound fetches');
      }
    );
  } finally {
    await app.close();
  }
}
