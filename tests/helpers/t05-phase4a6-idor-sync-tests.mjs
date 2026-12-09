/**
 * tests/helpers/t05-phase4a6-idor-sync-tests.mjs
 *
 * Suite 05: Phase 4A.6 P1-1 folder items IDOR, P1-2 WS1 adoption/slug match, and P3-1 implicit sync pause & expansion siblings.
 */

import assert from 'node:assert/strict';
import { addKeyword } from '../../src/modules/keywords/settings.mjs';
import { ensureFolderKeywordsLinkedTx } from '../../src/modules/keywords/campaign-enrollment.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runPhase4A6FolderItemsIdorTests() {
  const wsRows = [
    { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
  ];
  let kfiInsertCount = 0;
  const idorSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/FROM keyword_folders/i.test(q)) return [{ id: 21, name: 'WS2 Folder', workspace_id: 2, metadata: {} }];
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      const kid = Number(vals[0]);
      // kid=501 owned by WS1 only; kid=502 owned by WS2
      return kid === 502 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    }
    if (/INSERT INTO keyword_folder_items/i.test(q)) {
      kfiInsertCount += 1;
      return [{ folder_id: 21, keyword_id: 502 }];
    }
    return [];
  });
  const app = makeTestApp({ sql: idorSql });
  try {
    const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' };
    // Retired POST /api/folders/items is no longer mounted (returns 404 NOT_FOUND)
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/items', headers: ws2Headers, payload: JSON.stringify({ folder_id: 21, keyword_id: 501 }) })).statusCode, 404);
    // Foreign single keyword_id -> 404 on canonical /api/folders/:id/items
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_id: 501 }) })).statusCode, 404);
    // Mixed batch containing 1 foreign ID -> 404
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_ids: [502, 501] }) })).statusCode, 404);
    // Invalid non-positive keyword_id -> 400
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_id: -5 }) })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_ids: ['abc'] }) })).statusCode, 400);
    assert.equal(kfiInsertCount, 0, 'Rejected IDOR/invalid requests must perform 0 keyword_folder_items writes');

    // Owned keyword_id & keyword_ids -> 200
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_id: 502 }) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/21/items', headers: ws2Headers, payload: JSON.stringify({ keyword_ids: [502] }) })).statusCode, 200);
    assert.equal(kfiInsertCount, 2);
  } finally {
    await app.close();
  }
}

export async function runPhase4A6Ws1AdoptionSlugTests() {
  // 1. V6 symmetric ensureFolderKeywordsLinkedTx in WS2 links strictly WS2 (workspace_keywords + folder 21) without touching WS1
  const ops = [];
  const enrollSql = createMockSql((q, vals) => {
    if (/SELECT id, keyword\s+FROM tracked_keywords/i.test(q)) return [{ id: 601, keyword: 'autumn pie' }];
    if (/INSERT INTO workspace_keywords/i.test(q)) {
      ops.push(`ws_${vals[0]}_kw_${vals[1]}`);
      return [];
    }
    if (/INSERT INTO keyword_folder_items/i.test(q)) {
      const kid = vals.length >= 3 ? vals[2] : vals[1];
      ops.push(`link_fid_${vals[0]}_kw_${kid}`);
      return [];
    }
    return [];
  });
  const linked = await ensureFolderKeywordsLinkedTx(enrollSql, { folderId: 21, workspaceId: 2, keywords: ['autumn pie'] });
  assert.equal(linked.length, 1);
  assert.deepEqual(ops, ['ws_2_kw_601', 'link_fid_21_kw_601']);

  // 2. Shared keyword matched via canonical_keyword enrolls into WS1 workspace_keywords (and optional default folder when requested) and strips private fields
  const ws1AdoptSql = createMockSql((q) => {
    if (/SELECT id, keyword, canonical_keyword, category\s+FROM tracked_keywords/i.test(q)) {
      return [{
        id: 602, keyword: 'ws2 secret cake', canonical_keyword: 'ws2-secret-cake', category: 'Food', is_active: true,
        target_pin_count: 25, inspection_mode: 'top_pins',
        top_pin_title: 'WS2 Private Top', avg_daily_velocity: 77
      }];
    }
    if (/SELECT id FROM keyword_folders WHERE workspace_id =/i.test(q)) return [{ id: 10 }];
    return [];
  });
  const adopted = await addKeyword(ws1AdoptSql, { keyword: 'ws2-secret-cake', workspaceId: 1 }, { workspaceId: 1, autoLinkDefaultFolder: true });
  assert.equal(adopted.id, 602);
  assert.equal(adopted.top_pin_title, undefined);
  assert.equal(adopted.avg_daily_velocity, undefined);
  assert.ok(ws1AdoptSql.calls.some((c) => /canonical_keyword =/i.test(c.sql)));
  assert.ok(ws1AdoptSql.calls.some((c) => /INSERT INTO workspace_keywords/i.test(c.sql) && c.values.includes(1) && c.values.includes(602)));
  assert.ok(ws1AdoptSql.calls.some((c) => /INSERT INTO keyword_folder_items/i.test(c.sql) && c.values.includes(10) && c.values.includes(602)));
}

export async function runPhase4A6ImplicitSyncAndExpansionTests() {
  const wsRows = [
    { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 2 },
    { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
  ];
  let linkedFoldersResponse = [{ id: 31, serp_crawl_enabled: false, metadata: {} }];
  const syncImplicitSql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return wsRows;
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return Number(vals[0]) === 801 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    }
    if (/SELECT kf\.id, kf\.serp_crawl_enabled, kf\.metadata/i.test(q)) return linkedFoldersResponse;
    if (/popular_pins/i.test(q)) {
      return [{
        popular_pins: [{
          title: 'Pop &amp; Trend',
          image_url: 'java&#x09;script:alert(1)',
          destination_url: '//evil.example.com/x',
          board_url: '/chef/ok-board/',
          url: '/api/admin',
          link: '&#106;avascript:alert(2)'
        }]
      }];
    }
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'implicit paused kw', target_pin_count: 20 }];
    return [];
  });

  const app = makeTestApp({ sql: syncImplicitSql, env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } });
  let outbound = 0;
  try {
    await withMockedGlobalFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('trends.pinterest.com/term_images')) {
          return new Response(JSON.stringify({
            autumn: [
              'java&#x09;script:alert(1)',
              '//evil.example.com/x',
              '&#106;avascript:alert(2)',
              '//i.pinimg.com/236x/ok/autumn.jpg'
            ]
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('trends.pinterest.com')) {
          return new Response(JSON.stringify([{ term: 'autumn', counts: [50, 80], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        outbound += 1;
        return new Response(null, { status: 204 });
      },
      async () => {
        const h1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
        // Implicit folder with serp_crawl_enabled=false -> 409 in both fleet & direct
        for (const execution_mode of ['fleet', 'direct']) {
          const r = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h1, payload: JSON.stringify({ keyword_id: 801, execution_mode }) });
          assert.equal(r.statusCode, 409);
          assert.equal(r.json().error, 'CAMPAIGN_SERP_CRAWL_DISABLED');
        }
        // Implicit folder with metadata pause -> 409 FOLDER_CRAWLING_PAUSED
        linkedFoldersResponse = [{ id: 32, serp_crawl_enabled: true, metadata: { pause_crawlers: true } }];
        const rMeta = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h1, payload: JSON.stringify({ keyword_id: 801, execution_mode: 'fleet' }) });
        assert.equal(rMeta.statusCode, 409);
        assert.equal(rMeta.json().error, 'FOLDER_CRAWLING_PAUSED');
        assert.equal(outbound, 0);

        // force: true bypasses -> 202
        const rForce = await app.inject({ method: 'POST', url: '/api/keywords/sync', headers: h1, payload: JSON.stringify({ keyword_id: 801, execution_mode: 'fleet', force: true }) });
        assert.equal(rForce.statusCode, 202);
        assert.equal(outbound, 1);

        // POST /api/keywords/expansions/route rejects foreign tracked_keyword_id (404) and invalid (400)
        const rExp404 = await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: h1, payload: JSON.stringify({ expansion_ids: [1], tracked_keyword_id: 999 }) });
        assert.equal(rExp404.statusCode, 404);
        const rExp400 = await app.inject({ method: 'POST', url: '/api/keywords/expansions/route', headers: h1, payload: JSON.stringify({ expansion_ids: [1], tracked_keyword_id: 'bad' }) });
        assert.equal(rExp400.statusCode, 400);

        // GET /api/keywords/trends sanitizes term_images collage into 736x i.pinimg.com popular_pins & never reads wk.popular_pins
        const rTrends = await app.inject({ method: 'GET', url: '/api/keywords/trends?term=autumn', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
        assert.equal(rTrends.statusCode, 200);
        const trendsBody = rTrends.json();
        assert.equal(/javascript:|evil\.example\.com/i.test(JSON.stringify(trendsBody)), false);
        const pop = trendsBody.popular_pins?.[0];
        assert.ok(pop);
        assert.equal(pop.pin_id, '');
        assert.equal(pop.source, 'trends_collage');
        assert.equal(pop.image_url, 'https://i.pinimg.com/736x/ok/autumn.jpg');
        assert.equal(pop.link, 'https://www.pinterest.com/search/pins/?q=autumn');
        assert.equal(syncImplicitSql.calls.some((c) => /popular_pins/i.test(c.sql)), false, 'Trends route must not read legacy workspace_keywords.popular_pins');
      }
    );
  } finally {
    await app.close();
  }
}
