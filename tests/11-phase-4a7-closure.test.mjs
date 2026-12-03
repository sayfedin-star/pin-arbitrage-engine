/**
 * tests/11-phase-4a7-closure.test.mjs
 *
 * Phase 4A.7 Definitive Closure Behavioral Regression Suite:
 * 1. Multi-workspace (WS1/WS2/WS3) upfront ID validation (400), foreign ownership (404),
 *    and side-effect ordering across folders, keywords, creators, watchlist & newborn routes.
 * 2. Stateful post-unlink orphan-reaping state machine (single/batch keyword unlink,
 *    single/bulk creator unlink, watchlist delete, tracked-pins delete, folder delete,
 *    workspace delete, plus WS3 adversarial non-owner trap verifying WS1 entities survive).
 * 3. Canonical L0 wire-URL & recursive metadata sanitizer SSOT + outbound endpoints
 *    (resolve-shortlink, typeahead, cluster build/enrich, newborn_runs, crossover_blueprint, folders).
 * 4. Canonical Pinterest board-section slug (`segments[1]`) & schemeless non-Pinterest host rejection.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  formatPinterestBoardUrl,
  sanitizeWireMetadata,
  sanitizeWireAnnotations,
  decodeWireBoardVase
} from '../src/domain/wire-sanitizer.mjs';
import { deleteWorkspace } from '../src/modules/workspaces/context.mjs';
import { formatFolderRow } from '../src/modules/keywords/folders-read.mjs';
import { fetchKeywordTypeahead } from '../src/modules/keywords/typeahead.mjs';
import { listNewbornRuns } from '../src/modules/newborn/queries-runs.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { enrichClusterRemainingVolumes } from '../src/modules/newborn/cluster-builder.mjs';
import { matchesTargetBoard } from '../scripts/lib/creator-fleet-helpers.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const WS_HEADERS = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

describe('11. Phase 4A.7 Multi-Workspace Ownership Guards & Side-Effect Ordering', () => {
  it('enforces upfront 400/404 validation across folder creators, trends, launchpad, sync, status, delete, creators, clusters & watchlist before side effects', async () => {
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
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const targetId = vals[0] !== null ? Number(vals[0]) : null;
        const wid = Number(vals[vals.length - 1]);
        // Creator #701 belongs to WS1 only; #702 belongs to WS2 only
        if (targetId === 701) return [{ owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1 }];
        if (targetId === 702) return [{ owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1 }];
        return [{ owned: false, other_workspace_count: 0 }];
      }
      if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
        const kid = Number(vals[2]);
        const wid = Number(vals[0]);
        // #501 WS1-only, #502 WS2-only, #503 shared WS1+WS2
        if (kid === 501) return [{ owned: wid === 1, other_workspace_count: wid === 1 ? 0 : 1 }];
        if (kid === 502) return [{ owned: wid === 2, other_workspace_count: wid === 2 ? 0 : 1 }];
        if (kid === 503) return [{ owned: true, other_workspace_count: 1 }];
        return [{ owned: false, other_workspace_count: 0 }];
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

          // 2. POST /api/keywords/trends & /trends/refresh — foreign folder_id -> 404, invalid -> 400
          for (const url of ['/api/keywords/trends', '/api/keywords/trends/refresh']) {
            assert.equal((await app.inject({ method: 'POST', url, headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 10 }) })).statusCode, 404);
            assert.equal((await app.inject({ method: 'POST', url, headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 'bad' }) })).statusCode, 400);
            assert.equal((await app.inject({ method: 'POST', url, headers: h2, payload: JSON.stringify({ term: 'autumn', folder_id: 0 }) })).statusCode, 400);
          }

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

          // 5. POST /api/keywords/status — ids validation (400), foreign (404), shared (409)
          assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: [] }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: ['abc'] }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: [502, 501], is_active: false }) })).statusCode, 404);
          assert.equal((await app.inject({ method: 'POST', url: '/api/keywords/status', headers: h2, payload: JSON.stringify({ ids: [503], is_active: false }) })).statusCode, 409);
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

          // 8. Newborn cluster/enrich, cluster/hunt, runs/bulk-delete & watchlist/:id=0
          assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: h2, payload: JSON.stringify({ cluster_id: 'abc' }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: h2, payload: JSON.stringify({ cluster_id: 999 }) })).statusCode, 404);
          assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: h2, payload: JSON.stringify({ cluster_id: 'abc', folder_id: 20 }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: h2, payload: JSON.stringify({ cluster_id: 999, folder_id: 20 }) })).statusCode, 404);
          assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/runs/bulk-delete', headers: h2, payload: JSON.stringify({ run_ids: [801, 802] }) })).statusCode, 404);
          assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/runs/bulk-delete', headers: h2, payload: JSON.stringify({ run_ids: [801, 'bad'] }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'PATCH', url: '/api/watchlist/0', headers: h2, payload: JSON.stringify({ is_paused: true }) })).statusCode, 400);
          assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/0', headers: h2 })).statusCode, 400);

          assert.equal(outboundFetchCount, 0, 'All rejected requests must perform 0 outbound fetches');
        }
      );
    } finally {
      await app.close();
    }
  });
});

describe('11. Phase 4A.7 Stateful Multi-Workspace Orphan-Reaping State Machine (WS1/WS2/WS3)', () => {
  it('atomically reaps WS2+ orphaned keywords & creators across all unlink/delete paths while never deleting genuine WS1 entities', async () => {
    const state = {
      workspaces: [
        { id: 1, name: 'WS1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
        { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 2 },
        { id: 3, name: 'WS3', slug: 'ws-3', icon: 'star', is_default: false, campaign_count: 1 }
      ],
      folders: [
        { id: 10, name: 'WS1 F', workspace_id: 1, metadata: {} },
        { id: 20, name: 'WS2 F20', workspace_id: 2, metadata: {} },
        { id: 21, name: 'WS2 F21', workspace_id: 2, metadata: {} },
        { id: 30, name: 'WS3 F30', workspace_id: 3, metadata: {} }
      ],
      keywords: [
        { id: 101, keyword: 'ws1 unowned legacy' },
        { id: 102, keyword: 'shared kw' },
        { id: 201, keyword: 'ws2 single unlink' },
        { id: 202, keyword: 'ws2 batch unlink' },
        { id: 203, keyword: 'ws2 folder del' },
        { id: 204, keyword: 'ws2 ws del' }
      ],
      kfi: [
        { folder_id: 10, keyword_id: 102 },
        { folder_id: 20, keyword_id: 102 },
        { folder_id: 20, keyword_id: 201 },
        { folder_id: 20, keyword_id: 202 },
        { folder_id: 21, keyword_id: 203 },
        { folder_id: 20, keyword_id: 204 }
      ],
      creators: [
        { id: 701, username: 'ws1_unowned_legacy', source_folder_id: null },
        { id: 702, username: 'shared_creator', source_folder_id: 10 },
        { id: 801, username: 'ws2_single_unlink', source_folder_id: 20 },
        { id: 802, username: 'ws2_bulk_remove', source_folder_id: 20 },
        { id: 803, username: 'ws2_watchlist_only', source_folder_id: null },
        { id: 804, username: 'ws2_tracked_pin_only', source_folder_id: null },
        { id: 805, username: 'ws2_folder_del', source_folder_id: 21 },
        { id: 806, username: 'ws2_ws_del', source_folder_id: 20 }
      ],
      fci: [
        { id: 1, folder_id: 10, workspace_id: 1, competitor_id: 702 },
        { id: 2, folder_id: 20, workspace_id: 2, competitor_id: 702 },
        { id: 3, folder_id: 20, workspace_id: 2, competitor_id: 801 },
        { id: 4, folder_id: 20, workspace_id: 2, competitor_id: 802 },
        { id: 5, folder_id: 21, workspace_id: 2, competitor_id: 805 },
        { id: 6, folder_id: 20, workspace_id: 2, competitor_id: 806 }
      ],
      watchlist: [
        { id: 1, workspace_id: 2, entity_type: 'creator', entity_key: 'ws2_watchlist_only' }
      ],
      wctp: [
        { workspace_id: 2, competitor_id: 804, pin_id: '900000000001', is_active: true }
      ]
    };

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return state.workspaces;
      if (!/^\s*DELETE/i.test(q) && /FROM workspaces\s+WHERE id =/i.test(q)) {
        const wid = Number(vals[0]);
        return state.workspaces.filter((w) => w.id === wid);
      }
      if (!/^\s*DELETE/i.test(q) && /FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        return state.folders.filter((f) => f.id === fid && f.workspace_id === wid);
      }
      // Folder delete / workspace delete pre-capture queries
      if (/SELECT DISTINCT kfi\.keyword_id AS id/i.test(q)) {
        const wid = Number(vals[0]);
        const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
        return [...new Set(state.kfi.filter((x) => fids.has(x.folder_id)).map((x) => x.keyword_id))].map((id) => ({ id }));
      }
      if (/SELECT DISTINCT fci\.competitor_id AS id/i.test(q)) {
        const wid = Number(vals[0]);
        const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
        const ids = new Set([
          ...state.fci.filter((x) => fids.has(x.folder_id)).map((x) => x.competitor_id),
          ...state.creators.filter((c) => state.watchlist.some((w) => w.workspace_id === wid && w.entity_type === 'creator' && w.entity_key === c.username)).map((c) => c.id),
          ...state.creators.filter((c) => c.source_folder_id && fids.has(c.source_folder_id)).map((c) => c.id),
          ...state.wctp.filter((t) => t.workspace_id === wid).map((t) => t.competitor_id)
        ]);
        return [...ids].map((id) => ({ id }));
      }
      if (/SELECT keyword_id FROM keyword_folder_items WHERE folder_id =/i.test(q)) {
        const fid = Number(vals[0]);
        return state.kfi.filter((x) => x.folder_id === fid).map((x) => ({ keyword_id: x.keyword_id }));
      }
      if (/SELECT competitor_id FROM folder_competitor_items WHERE folder_id =/i.test(q)) {
        const fid = Number(vals[0]);
        const ids = new Set([
          ...state.fci.filter((x) => x.folder_id === fid).map((x) => x.competitor_id),
          ...state.creators.filter((c) => c.source_folder_id === fid).map((c) => c.id)
        ]);
        return [...ids].map((competitor_id) => ({ competitor_id }));
      }
      // Keyword folder unlinks
      if (/DELETE FROM keyword_folder_items kfi\s+USING keyword_folders kf/i.test(q)) {
        const wid = Number(vals[0]);
        const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
        state.kfi = state.kfi.filter((x) => !fids.has(x.folder_id));
        return [];
      }
      if (/DELETE FROM keyword_folder_items WHERE folder_id =/i.test(q)) {
        const fid = Number(vals[0]);
        if (vals.length === 1) {
          state.kfi = state.kfi.filter((x) => x.folder_id !== fid);
          return [];
        }
        const target = Array.isArray(vals[1]) ? vals[1].map(Number) : [Number(vals[1])];
        const removed = [];
        state.kfi = state.kfi.filter((x) => {
          if (x.folder_id === fid && target.includes(x.keyword_id)) {
            removed.push({ keyword_id: x.keyword_id });
            return false;
          }
          return true;
        });
        return removed;
      }
      // Creator folder unlinks
      if (/DELETE FROM folder_competitor_items fci\s+USING keyword_folders kf/i.test(q)) {
        const wid = Number(vals[0]);
        const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
        state.fci = state.fci.filter((x) => !fids.has(x.folder_id));
        return [];
      }
      if (/DELETE FROM folder_competitor_items/i.test(q)) {
        const fid = Number(vals[0]);
        if (vals.length === 1) {
          state.fci = state.fci.filter((x) => x.folder_id !== fid);
          return [];
        }
        const target = Array.isArray(vals[2]) ? vals[2].map(Number) : [Number(vals[1])];
        const removed = [];
        state.fci = state.fci.filter((x) => {
          if (x.folder_id === fid && target.includes(x.competitor_id)) {
            removed.push({ id: x.id, competitor_id: x.competitor_id });
            return false;
          }
          return true;
        });
        return removed;
      }
      // Watchlist delete
      if (/DELETE FROM workspace_watchlist/i.test(q)) {
        const wid = Number(vals[0]);
        if (vals.length === 1) {
          state.watchlist = state.watchlist.filter((w) => w.workspace_id !== wid);
          return [];
        }
        const removed = [];
        state.watchlist = state.watchlist.filter((w) => {
          const matchByEntity = vals.length >= 3 && w.workspace_id === wid && w.entity_type === vals[1] && w.entity_key === vals[2];
          const matchById = vals.length === 2 && w.workspace_id === wid && w.id === Number(vals[1]);
          if (matchByEntity || matchById) { removed.push(w); return false; }
          return true;
        });
        return removed;
      }
      // Creator tracked pins delete
      if (/DELETE FROM public\.workspace_creator_tracked_pins|DELETE FROM workspace_creator_tracked_pins/i.test(q)) {
        const wid = Number(vals[0]);
        const removed = [];
        state.wctp = state.wctp.filter((t) => {
          if (t.workspace_id !== wid) return true;
          if (vals.length === 1) { removed.push(t); return false; }
          if (vals.length === 2 && !Array.isArray(vals[1]) && t.competitor_id === Number(vals[1])) { removed.push(t); return false; }
          const pinArr = Array.isArray(vals[2]) ? vals[2] : (Array.isArray(vals[1]) ? vals[1] : null);
          const cidFilter = Array.isArray(vals[2]) ? Number(vals[1]) : null;
          if (pinArr && pinArr.includes(t.pin_id) && (!cidFilter || t.competitor_id === cidFilter)) { removed.push(t); return false; }
          return true;
        });
        return removed;
      }
      // source_folder_id clearing
      if (/UPDATE competitor_profiles[\s\S]*SET source_folder_id = NULL/i.test(q)) {
        if (/FROM keyword_folders kf/i.test(q)) {
          const wid = Number(vals[0]);
          const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
          for (const c of state.creators) { if (c.source_folder_id && fids.has(c.source_folder_id)) c.source_folder_id = null; }
        } else if (/WHERE source_folder_id =/i.test(q)) {
          const fid = Number(vals[0]);
          for (const c of state.creators) { if (c.source_folder_id === fid) c.source_folder_id = null; }
        } else if (/WHERE cp\.id = ANY/i.test(q)) {
          const ids = vals[0].map(Number);
          const wid = Number(vals[1]);
          for (const c of state.creators) {
            if (!ids.includes(c.id) || !c.source_folder_id) continue;
            const folder = state.folders.find((f) => f.id === c.source_folder_id);
            const hasFci = state.fci.some((x) => x.folder_id === c.source_folder_id && x.competitor_id === c.id);
            if (!folder || (folder.workspace_id === wid && !hasFci)) c.source_folder_id = null;
          }
        } else if (Array.isArray(vals[0])) {
          const ids = vals[0].map(Number);
          const fid = Number(vals[1]);
          for (const c of state.creators) { if (ids.includes(c.id) && c.source_folder_id === fid) c.source_folder_id = null; }
        } else {
          const cid = Number(vals[0]);
          const fid = Number(vals[1]);
          for (const c of state.creators) { if (c.id === cid && c.source_folder_id === fid) c.source_folder_id = null; }
        }
        return [];
      }
      // Keyword ownership check (assertKeywordInWorkspace)
      if (/BOOL_OR\(kf\.workspace_id\s*=/i.test(q)) {
        const wid = Number(vals[0]);
        const kid = Number(vals[vals.length - 1]);
        const wids = new Set(
          state.kfi
            .filter((x) => x.keyword_id === kid)
            .map((x) => state.folders.find((f) => f.id === x.folder_id)?.workspace_id)
            .filter(Boolean)
        );
        return [{ owned: wids.has(wid), other_workspace_count: [...wids].filter((w) => w !== wid).length }];
      }
      // Creator lookup by ID, username, or ownership
      if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
        const cid = vals[0] !== null ? Number(vals[0]) : null;
        const wid = Number(vals[vals.length - 1]);
        const c = state.creators.find((x) => x.id === cid);
        if (!c) return [{ owned: false, other_workspace_count: 0 }];
        const wids = new Set([
          ...state.fci.filter((x) => x.competitor_id === c.id).map((x) => x.workspace_id),
          ...state.watchlist.filter((w) => w.entity_type === 'creator' && w.entity_key === c.username).map((w) => w.workspace_id),
          ...state.wctp.filter((t) => t.competitor_id === c.id).map((t) => t.workspace_id)
        ]);
        return [{ owned: wids.has(wid), other_workspace_count: [...wids].filter((w) => w !== wid).length }];
      }
      if (/SELECT (?:id|username)(?:,\s*username)?\s+FROM (?:public\.)?competitor_profiles[\s\S]*WHERE id =/i.test(q)) {
        const cid = Number(vals[0]);
        return state.creators.filter((c) => c.id === cid);
      }
      if (/SELECT id FROM competitor_profiles[\s\S]*LOWER\(username\)\s*=\s*LOWER/i.test(q)) {
        const u = String(vals[0] || '').toLowerCase();
        return state.creators.filter((c) => c.username === u).map((c) => ({ id: c.id }));
      }
      // Folder / Workspace deletes
      if (/DELETE FROM keyword_folders\s+WHERE id =/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        const idx = state.folders.findIndex((f) => f.id === fid && f.workspace_id === wid);
        if (idx < 0) return [];
        const [del] = state.folders.splice(idx, 1);
        return [del];
      }
      if (/DELETE FROM workspaces/i.test(q)) {
        const wid = Number(vals[0]);
        const idx = state.workspaces.findIndex((w) => w.id === wid && !w.is_default);
        if (idx < 0) return [];
        const [del] = state.workspaces.splice(idx, 1);
        const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
        state.folders = state.folders.filter((f) => f.workspace_id !== wid);
        state.kfi = state.kfi.filter((x) => !fids.has(x.folder_id));
        state.fci = state.fci.filter((x) => !fids.has(x.folder_id));
        state.watchlist = state.watchlist.filter((w) => w.workspace_id !== wid);
        state.wctp = state.wctp.filter((t) => t.workspace_id !== wid);
        for (const c of state.creators) { if (c.source_folder_id && fids.has(c.source_folder_id)) c.source_folder_id = null; }
        return [del];
      }
      // Orphan-reaper SELECT & DELETE for tracked_keywords
      if (/SELECT tk\.id[\s\S]*FROM tracked_keywords tk[\s\S]*NOT EXISTS/i.test(q)) {
        const ids = vals[0].map(Number);
        return state.keywords
          .filter((k) => ids.includes(k.id) && !state.kfi.some((x) => x.keyword_id === k.id))
          .map((k) => ({ id: k.id }));
      }
      if (/DELETE FROM tracked_keywords WHERE id = ANY/i.test(q)) {
        const ids = vals[0].map(Number);
        state.keywords = state.keywords.filter((k) => !ids.includes(k.id));
        return [];
      }
      // Orphan-reaper SELECT & DELETE for competitor_profiles
      if (/SELECT cp\.id[\s\S]*FROM competitor_profiles cp[\s\S]*NOT EXISTS/i.test(q)) {
        const ids = vals[0].map(Number);
        return state.creators.filter((c) => (
          ids.includes(c.id)
          && !state.fci.some((x) => x.competitor_id === c.id)
          && !state.watchlist.some((w) => w.entity_type === 'creator' && w.entity_key === c.username)
          && !state.folders.some((f) => f.id === c.source_folder_id)
          && !state.wctp.some((t) => t.competitor_id === c.id)
        )).map((c) => ({ id: c.id }));
      }
      if (/DELETE FROM competitor_profiles WHERE id = ANY/i.test(q)) {
        const ids = vals[0].map(Number);
        state.creators = state.creators.filter((c) => !ids.includes(c.id));
        return [];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const h2 = WS_HEADERS(2);
      const h3 = WS_HEADERS(3);

      // Adversarial WS3 trap: unlinking/bulk-removing unowned legacy WS1 entities (#101, #701) must NEVER reap WS1 rows
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/30/items/101', headers: h3 })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/30/creators/bulk-remove', headers: h3, payload: JSON.stringify({ competitor_ids: [701] }) })).statusCode, 404);
      assert.ok(state.keywords.some((k) => k.id === 101), 'Unowned WS1 keyword #101 must NEVER be reaped by WS3');
      assert.ok(state.creators.some((c) => c.id === 701), 'Unowned WS1 creator #701 must NEVER be reaped by WS3');

      // 1. WS2 single keyword unlink -> reaps #201
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/items/201', headers: h2 })).statusCode, 200);
      assert.equal(state.keywords.some((k) => k.id === 201), false);

      // 2. WS2 batch keyword unlink ([202, 102]) -> reaps #202, preserves shared #102 in WS1
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/items', headers: h2, payload: JSON.stringify({ keyword_ids: [202, 102] }) })).statusCode, 200);
      assert.equal(state.keywords.some((k) => k.id === 202), false);
      assert.equal(state.keywords.some((k) => k.id === 102), true);

      // 3. WS2 single creator unlink -> clears source_folder_id + reaps #801
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/801', headers: h2 })).statusCode, 200);
      assert.equal(state.creators.some((c) => c.id === 801), false);

      // 4. WS2 bulk creator remove ([802, 702]) -> reaps #802, preserves shared #702 in WS1
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators/bulk-remove', headers: h2, payload: JSON.stringify({ competitor_ids: [802, 702] }) })).statusCode, 200);
      assert.equal(state.creators.some((c) => c.id === 802), false);
      assert.equal(state.creators.some((c) => c.id === 702), true);

      // 5. WS2 watchlist delete -> reaps #803
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist?entity_type=creator&entity_key=ws2_watchlist_only', headers: h2 })).statusCode, 200);
      assert.equal(state.creators.some((c) => c.id === 803), false);

      // 6. WS2 creator tracked-pins delete -> reaps #804
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: h2, payload: JSON.stringify({ competitor_id: 804, all: true }) })).statusCode, 200);
      assert.equal(state.creators.some((c) => c.id === 804), false);

      // 7. WS2 folder delete (#21) -> reaps #203 & #805
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders?id=21', headers: h2 })).statusCode, 200);
      assert.equal(state.keywords.some((k) => k.id === 203), false);
      assert.equal(state.creators.some((c) => c.id === 805), false);

      // 8. WS2 workspace delete -> reaps #204 & #806 while preserving ALL WS1 rows (#101, #102, #701, #702)
      const deletedWs = await deleteWorkspace(sql, 2);
      assert.equal(deletedWs.id, 2);
      assert.equal(state.keywords.some((k) => k.id === 204), false);
      assert.equal(state.creators.some((c) => c.id === 806), false);
      assert.deepEqual(state.keywords.map((k) => k.id).sort((a, b) => a - b), [101, 102]);
      assert.deepEqual(state.creators.map((c) => c.id).sort((a, b) => a - b), [701, 702]);
    } finally {
      await app.close();
    }
  });
});

describe('11. Phase 4A.7 Canonical L0 Wire-URL / Metadata SSOT, Outbound Sweep & Board Section Matcher', () => {
  it('enforces all L0 wire-sanitizer invariants (Date->ISO, booleans/numbers untouched, object & URL arrays, &amp; normalization, [:&] relative rejection)', () => {
    // 1. L0 URL primitives
    assert.equal(sanitizeDestinationUrl('https://shop.com/item?a=1&amp;b=2'), 'https://shop.com/item?a=1&b=2');
    assert.equal(sanitizeHttpUrl('https://shop.com/item?a=1&amp;b=2'), 'https://shop.com/item?a=1&b=2');
    assert.equal(sanitizeHttpUrl('//i.pinimg.com/736x/a.jpg'), 'https://i.pinimg.com/736x/a.jpg');
    assert.equal(sanitizeHttpUrl('//evil.example.com/a.jpg'), '');
    assert.equal(sanitizeHttpUrl('java&#x09;script:alert(1)'), '');
    assert.equal(sanitizeHttpUrl('&amp;#106;avascript:alert(1)'), '');
    assert.equal(sanitizeHttpUrl('/chef/ok-board/', { allowRelative: true }), '/chef/ok-board/');
    assert.equal(sanitizeHttpUrl('/bad:path/', { allowRelative: true }), '');
    assert.equal(formatPinterestBoardUrl('&#106;avascript:alert(1)'), '');
    assert.equal(formatPinterestBoardUrl('foo:bar'), '');
    assert.equal(formatPinterestBoardUrl('evil.example.com/chef/dinner-recipes/'), '');
    assert.equal(formatPinterestBoardUrl('chef/dinner-recipes'), 'https://www.pinterest.com/chef/dinner-recipes/');

    // 2. Recursive metadata invariants
    const ts = new Date('2026-05-01T12:00:00.000Z');
    const out = sanitizeWireMetadata({
      created_at: ts,
      has_link: true,
      outbound_links: 5,
      is_linkless: false,
      null_url: null,
      links: [
        { url: 'https://shop.com/p?a=1&amp;b=2', label: 'Shop &amp; Save', bad_link: 'javascript:alert(1)', has_link: true },
        'javascript:alert(2)',
        'https://ok.example.com/q?x=1&amp;y=2'
      ],
      sample_image_urls: ['//i.pinimg.com/736x/ok.jpg', 'javascript:alert(1)', '//evil.example.com/x.png'],
      collage_images: ['https://i.pinimg.com/236x/c1.jpg', 'data:text/html,<svg>'],
      board_vase: [{ text: 'Pasta &amp; Wine', link: 'javascript:alert(1)', has_link: true, count: 3 }],
      visual_annotations: [{ name: 'Dinner &amp; Bowls', url: 'javascript:alert(1)', link: '/ideas/dinner/1/', count: 4 }]
    });

    assert.equal(out.created_at, '2026-05-01T12:00:00.000Z');
    assert.equal(out.has_link, true);
    assert.equal(out.outbound_links, 5);
    assert.equal(out.is_linkless, false);
    assert.equal(out.null_url, null);
    assert.equal(out.links.length, 2);
    assert.equal(out.links[0].url, 'https://shop.com/p?a=1&b=2');
    assert.equal(out.links[0].label, 'Shop & Save');
    assert.equal(out.links[0].bad_link, undefined);
    assert.equal(out.links[0].has_link, true);
    assert.equal(out.links[1], 'https://ok.example.com/q?x=1&y=2');
    assert.deepEqual(out.sample_image_urls, ['https://i.pinimg.com/736x/ok.jpg']);
    assert.deepEqual(out.collage_images, ['https://i.pinimg.com/236x/c1.jpg']);
    assert.equal(out.board_vase[0].text, 'Pasta & Wine');
    assert.equal(out.board_vase[0].link, '');
    assert.equal(out.board_vase[0].has_link, true);
    assert.equal(out.visual_annotations[0].name, 'Dinner & Bowls');
    assert.equal(out.visual_annotations[0].url, undefined);
    assert.equal(out.visual_annotations[0].link, '/ideas/dinner/1/');
    assert.equal(sanitizeWireAnnotations([{ name: 'A &amp; B', has_link: true, url: 'vbscript:1' }])[0].has_link, true);
    assert.equal(decodeWireBoardVase([{ text: 'B &amp; C', link: 'javascript:1', has_link: true }])[0].has_link, true);

    // 3. P2-B & P2-C regressions: nested visual_annotations respects depth >= 6 cap & size-qualified image_*_url strips relative paths
    let deepAnn = { url: 'https://deep.example.com/leaf' };
    for (let i = 0; i < 10; i++) deepAnn = { visual_annotations: [deepAnn] };
    assert.equal(JSON.stringify(sanitizeWireMetadata(deepAnn)).includes('deep.example.com'), false);
    const sizedImgs = sanitizeWireMetadata({
      image_small_url: '/relative/avatar.jpg',
      image_medium_url: '/relative/med.jpg',
      image_large_url: 'https://i.pinimg.com/736x/ok.jpg'
    });
    assert.equal(sizedImgs.image_small_url, undefined);
    assert.equal(sizedImgs.image_medium_url, undefined);
    assert.equal(sizedImgs.image_large_url, 'https://i.pinimg.com/736x/ok.jpg');
  });

  it('sanitizes outbound wire payloads across resolve-shortlink, typeahead, cluster enrich, newborn_runs, candidates crossover_blueprint & formatFolderRow', async () => {
    // 1. GET /api/pins/resolve-shortlink
    const app = makeTestApp({ sql: createMockSql(() => []) });
    try {
      await withMockedGlobalFetch(
        async () => new Response('', {
          status: 302,
          headers: { location: 'https://www.pinterest.com/pin/123456789012345/?a=1&amp;b=2' }
        }),
        async () => {
          const res = await app.inject({
            method: 'GET',
            url: '/api/pins/resolve-shortlink?url=https://pin.it/AbCdEfG',
            headers: WS_HEADERS(1)
          });
          assert.equal(res.statusCode, 200);
          assert.equal(res.json().pin_id, '123456789012345');
          assert.equal(res.json().resolved_url.includes('&amp;'), false);
        }
      );
    } finally {
      await app.close();
    }

    // 2. fetchKeywordTypeahead sanitizes accounts[].image_url and decodes HTML entities
    const ta = await fetchKeywordTypeahead('autumn', {
      bypassCache: true,
      fetchImpl: async () => new Response(JSON.stringify({
        resource_response: {
          data: {
            items: [
              { query: 'autumn &amp; soup' },
              { type: 'user', username: 'chef_ta', full_name: 'Chef &amp; Co', image_medium_url: 'java&#x09;script:alert(1)' },
              { type: 'user', username: 'chef_ok', full_name: 'Chef Ok', image_medium_url: '//i.pinimg.com/75x75/ok.jpg' }
            ]
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    assert.deepEqual(ta.suggestions, ['autumn & soup']);
    assert.equal(ta.accounts[0].full_name, 'Chef & Co');
    assert.equal(ta.accounts[0].image_url, null);
    assert.equal(ta.accounts[1].image_url, 'https://i.pinimg.com/75x75/ok.jpg');

    // 3. listNewbornRuns, listNewbornCandidates (crossover_blueprint), enrichClusterRemainingVolumes & formatFolderRow
    const runsSql = createMockSql(() => [{
      id: 55, workspace_id: 1, status: 'completed',
      github_run_url: 'javascript:alert(1)',
      telemetry: { has_link: true, outbound_links: 5, bad_url: '&#106;avascript:alert(1)', created_at: new Date('2026-05-01T00:00:00Z') }
    }]);
    const runs = await listNewbornRuns(runsSql, { workspaceId: 1 });
    assert.equal(runs[0].github_run_url, null);
    assert.equal(runs[0].telemetry.has_link, true);
    assert.equal(runs[0].telemetry.outbound_links, 5);
    assert.equal(runs[0].telemetry.bad_url, undefined);
    assert.equal(runs[0].telemetry.created_at, '2026-05-01T00:00:00.000Z');

    const candSql = createMockSql((q) => {
      if (/SELECT COUNT/i.test(q)) return [{ total: 1 }];
      return [{
        pin_id: '900000000111', title: 'Soup &amp; Bread',
        image_url: '//i.pinimg.com/736x/s.jpg', destination_url: 'javascript:alert(1)',
        crossover_blueprint: { bad_url: 'javascript:alert(1)', has_link: true, sample_image_urls: ['//evil.example.com/a.jpg', 'https://i.pinimg.com/ok.jpg'] },
        metadata: { outbound_links: 5, links: [{ url: 'https://shop.com/?a=1&amp;b=2', label: 'A &amp; B' }] }
      }];
    });
    const cands = await listNewbornCandidates(candSql, { workspaceId: 1 });
    assert.equal(cands.candidates[0].crossover_blueprint.bad_url, undefined);
    assert.equal(cands.candidates[0].crossover_blueprint.has_link, true);
    assert.deepEqual(cands.candidates[0].crossover_blueprint.sample_image_urls, ['https://i.pinimg.com/ok.jpg']);
    assert.equal(cands.candidates[0].metadata.outbound_links, 5);
    assert.equal(cands.candidates[0].metadata.links[0].url, 'https://shop.com/?a=1&b=2');

    const enrichSql = createMockSql((q) => {
      if (/SELECT \* FROM newborn_keyword_clusters/i.test(q)) {
        return [{
          id: 90, workspace_id: 1, seed_keyword: 'soup', country: 'US', l1_interest: 'all',
          keywords: [{ term: 'soup', volume_enriched: true, volume_label: '10k' }],
          idea_page: { idea_url: 'javascript:alert(1)', sample_image_urls: ['//evil.example.com/x.jpg', '//i.pinimg.com/ok.jpg'] },
          discovered_accounts: [{ username: 'chef_x', full_name: 'Chef &amp; X', image_url: 'javascript:alert(1)', profile_url: '//evil.example.com/x' }],
          metadata: { has_link: true, bad_url: 'javascript:alert(1)' },
          created_at: new Date('2026-05-01T00:00:00Z')
        }];
      }
      return [];
    });
    const enriched = await enrichClusterRemainingVolumes(enrichSql, 90, { workspaceId: 1 });
    assert.equal(enriched.discovered_accounts[0].image_url, undefined);
    assert.equal(enriched.discovered_accounts[0].profile_url, undefined);
    assert.equal(enriched.discovered_accounts[0].full_name, 'Chef & X');
    assert.equal(enriched.metadata.has_link, true);
    assert.equal(enriched.metadata.bad_url, undefined);
    assert.deepEqual(enriched.idea_page.sample_image_urls, ['https://i.pinimg.com/ok.jpg']);

    const folderRow = formatFolderRow({
      id: 10, workspace_id: 1,
      metadata: { bad_url: 'javascript:alert(1)', has_link: true, updated_at: new Date('2026-05-01T00:00:00Z') }
    }, 1);
    assert.equal(folderRow.metadata.bad_url, undefined);
    assert.equal(folderRow.metadata.has_link, true);
    assert.equal(folderRow.metadata.updated_at, '2026-05-01T00:00:00.000Z');
  });

  it('P2-4: resolves multi-segment Pinterest board-section slugs to segments[1] and rejects schemeless non-Pinterest hosts', () => {
    const dinnerBoard = { board_id: '1001', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' };
    const subBoard = { board_id: '1002', name: 'Sub', url: '/chef/sub/' };
    const poisonedBoard = { board_id: '1003', name: 'Other', url: 'evil.example.com/chef/dinner-recipes/' };

    // Section URLs resolve segments[1] ('dinner-recipes'), never trailing 'sub'
    assert.equal(matchesTargetBoard(dinnerBoard, ['/chef/dinner-recipes/sub/']), true);
    assert.equal(matchesTargetBoard(dinnerBoard, ['https://www.pinterest.com/chef/dinner-recipes/quick-meals/']), true);
    assert.equal(matchesTargetBoard(subBoard, ['/chef/dinner-recipes/sub/']), false);

    // Schemeless non-Pinterest host rejected
    assert.equal(matchesTargetBoard(dinnerBoard, ['evil.example.com/chef/dinner-recipes/']), false);
    assert.equal(matchesTargetBoard(poisonedBoard, ['/chef/dinner-recipes/']), false);
  });
});
