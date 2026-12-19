/**
 * tests/helpers/t11-orphan-reaping-tests.mjs
 *
 * Extracted behavioral tests for Suite 11 Part 2 (Phase 4A.7):
 * Stateful multi-workspace (WS1/WS2/WS3) orphan-reaping state machine across
 * single/batch keyword unlink, creator unlink, watchlist delete,
 * tracked-pins delete, folder delete, workspace delete, and WS3 adversarial trap.
 */

import assert from 'node:assert/strict';

import { deleteWorkspace } from '../../src/modules/workspaces/context.mjs';
import { createMockSql, makeWsHeaders as WS_HEADERS } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runPhase4A7OrphanReapingTests() {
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
      if (!/keyword_id\s*=/i.test(q)) {
        state.kfi = state.kfi.filter((x) => x.folder_id !== fid);
        return [];
      }
      const rawTarget = vals[vals.length - 1];
      const target = Array.isArray(rawTarget) ? rawTarget.map(Number) : [Number(rawTarget)];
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
    // Creator folder soft-unlinks & hard deletes
    if (/UPDATE folder_competitor_items[\s\S]*SET is_active = FALSE/i.test(q)) {
      const fid = Number(vals[0]);
      const cid = Number(vals[vals.length - 1]);
      const updated = [];
      for (const x of state.fci) {
        if (x.folder_id === fid && x.competitor_id === cid && x.is_active !== false) {
          x.is_active = false;
          updated.push({ id: x.id, competitor_id: x.competitor_id });
        }
      }
      return updated;
    }
    if (/AS has_active_folder[\s\S]*AS has_watchlist/i.test(q)) {
      const wid = Number(vals[0]);
      const cid = Number(vals[1]);
      const uname = String(vals[3] || '').toLowerCase();
      const hasActiveFolder = state.fci.some((x) => x.workspace_id === wid && x.competitor_id === cid && x.is_active !== false);
      const hasWatchlist = Boolean(uname) && state.watchlist.some((w) => w.workspace_id === wid && w.entity_type === 'creator' && w.entity_key === uname);
      return [{ has_active_folder: hasActiveFolder, has_watchlist: hasWatchlist }];
    }
    if (/UPDATE (?:public\.)?workspace_creator_tracked_pins[\s\S]*SET is_active = FALSE/i.test(q)) {
      const wid = Number(vals[0]);
      const cid = Number(vals[1]);
      for (const t of state.wctp) {
        if (t.workspace_id === wid && t.competitor_id === cid) t.is_active = false;
      }
      return [];
    }
    if (/DELETE FROM folder_competitor_items WHERE competitor_id = ANY/i.test(q) && /is_active = FALSE/i.test(q)) {
      const ids = vals[0].map(Number);
      state.fci = state.fci.filter((x) => !(ids.includes(x.competitor_id) && x.is_active === false));
      return [];
    }
    if (/DELETE FROM folder_competitor_items fci\s+USING keyword_folders kf/i.test(q)) {
      const wid = Number(vals[0]);
      const fids = new Set(state.folders.filter((f) => f.workspace_id === wid).map((f) => f.id));
      state.fci = state.fci.filter((x) => !fids.has(x.folder_id));
      return [];
    }
    if (/DELETE FROM folder_competitor_items/i.test(q)) {
      const fid = Number(vals[0]);
      if (!/competitor_id\s*=/i.test(q)) {
        state.fci = state.fci.filter((x) => x.folder_id !== fid);
        return [];
      }
      const rawTarget = vals[vals.length - 1];
      const target = Array.isArray(rawTarget) ? rawTarget.map(Number) : [Number(rawTarget)];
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
    if (/DELETE FROM (?:public\.)?workspace_creator_tracked_pins WHERE competitor_id = ANY/i.test(q) && /is_active = FALSE/i.test(q)) {
      const ids = vals[0].map(Number);
      state.wctp = state.wctp.filter((t) => !(ids.includes(t.competitor_id) && t.is_active === false));
      return [];
    }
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
    if (/WITH kw_workspaces AS|BOOL_OR\(kf\.workspace_id\s*=/i.test(q)) {
      const kid = /WITH kw_workspaces AS/i.test(q) ? Number(vals[0]) : Number(vals[vals.length - 1]);
      const wid = /WITH kw_workspaces AS/i.test(q) ? Number(vals[vals.length - 1]) : Number(vals[0]);
      const wids = new Set(
        state.kfi
          .filter((x) => x.keyword_id === kid)
          .map((x) => state.folders.find((f) => f.id === x.folder_id)?.workspace_id)
          .filter(Boolean)
      );
      return [{ owned: wids.has(wid), other_workspace_count: [...wids].filter((w) => w !== wid).length }];
    }
    // Creator lookup by ID, username, or ownership
    if (/WITH creator_workspaces AS|BOOL_OR\(wid\s*=/i.test(q) || (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q))) {
      const cid = typeof vals[0] === 'number' || /^\d+$/.test(String(vals[0] ?? '')) ? Number(vals[0]) : null;
      const uname = cid === null ? String(vals[0] || '').toLowerCase() : null;
      const wid = Number(vals[vals.length - 1]);
      const c = cid !== null ? state.creators.find((x) => x.id === cid) : state.creators.find((x) => x.username === uname);
      if (!c) return [{ owned: false, other_workspace_count: 0, has_full_sweep: false }];
      const wids = new Set([
        ...state.fci.filter((x) => x.competitor_id === c.id && x.is_active !== false).map((x) => x.workspace_id),
        ...state.watchlist.filter((w) => w.entity_type === 'creator' && w.entity_key === c.username).map((w) => w.workspace_id),
        ...state.wctp.filter((t) => t.competitor_id === c.id && t.is_active !== false).map((t) => t.workspace_id)
      ]);
      return [{ id: c.id, username: c.username, owned: wids.has(wid), other_workspace_count: [...wids].filter((w) => w !== wid).length, has_full_sweep: wids.has(wid) }];
    }
    if (/SELECT (?:id|username)(?:,\s*username)?\s+FROM (?:public\.)?competitor_profiles[\s\S]*WHERE id =/i.test(q)) {
      const cid = Number(vals[0]);
      return state.creators.filter((c) => c.id === cid);
    }
    if (/SELECT id FROM competitor_profiles[\s\S]*WHERE username\s*=/i.test(q)) {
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
        && !state.fci.some((x) => x.competitor_id === c.id && x.is_active !== false)
        && !state.watchlist.some((w) => w.entity_type === 'creator' && w.entity_key === c.username)
        && !state.wctp.some((t) => t.competitor_id === c.id && t.is_active !== false)
      )).map((c) => ({ id: c.id }));
    }
    if (/DELETE FROM competitor_profiles WHERE id = ANY/i.test(q)) {
      const ids = vals[0].map(Number);
      state.creators = state.creators.filter((c) => !ids.includes(c.id));
      return [];
    }
    return [];
  });

  const app = await createPooledTestApp({ sql });
  try {
    const h2 = WS_HEADERS(2);
    const h3 = WS_HEADERS(3);

    // Adversarial WS3 trap: unlinking/bulk-removing unowned legacy WS1 entities (#101, #701) must NEVER reap WS1 rows
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/30/items/101', headers: h3 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/30/creators/bulk-remove', headers: h3, payload: JSON.stringify({ competitor_ids: [701] }) })).statusCode, 405);
    assert.ok(state.keywords.some((k) => k.id === 101), 'Unowned WS1 keyword #101 must NEVER be reaped by WS3');
    assert.ok(state.creators.some((c) => c.id === 701), 'Unowned WS1 creator #701 must NEVER be reaped by WS3');

    // 1. WS2 single keyword unlink -> reaps #201
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/items/201', headers: h2 })).statusCode, 200);
    assert.equal(state.keywords.some((k) => k.id === 201), false);

    // 2. WS2 canonical keyword unlinks (202, 102) -> reaps #202, preserves shared #102 in WS1
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/items/202', headers: h2 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/items/102', headers: h2 })).statusCode, 200);
    assert.equal(state.keywords.some((k) => k.id === 202), false);
    assert.equal(state.keywords.some((k) => k.id === 102), true);

    // 3. WS2 single creator unlink -> clears source_folder_id + reaps #801
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/801', headers: h2 })).statusCode, 200);
    assert.equal(state.creators.some((c) => c.id === 801), false);

    // 4. WS2 canonical creator unlinks (802, 702) -> reaps #802, preserves shared #702 in WS1; retired bulk-remove returns 405
    assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators/bulk-remove', headers: h2, payload: JSON.stringify({ competitor_ids: [802, 702] }) })).statusCode, 405);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/802', headers: h2 })).statusCode, 200);
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/creators/702', headers: h2 })).statusCode, 200);
    assert.equal(state.creators.some((c) => c.id === 802), false);
    assert.equal(state.creators.some((c) => c.id === 702), true);

    // 5. WS2 watchlist delete -> reaps #803
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist?entity_type=creator&entity_key=ws2_watchlist_only', headers: h2 })).statusCode, 200);
    assert.equal(state.creators.some((c) => c.id === 803), false);

    // 6. WS2 creator tracked-pins delete -> reaps #804
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: h2, payload: JSON.stringify({ competitor_id: 804, all: true }) })).statusCode, 200);
    assert.equal(state.creators.some((c) => c.id === 804), false);

    // 7. WS2 folder delete (#21) -> reaps #203 & #805
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/21', headers: h2 })).statusCode, 200);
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
}
