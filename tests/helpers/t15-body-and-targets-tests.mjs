/**
 * tests/helpers/t15-body-and-targets-tests.mjs
 *
 * Extracted behavioral tests for Suite 15 Part 1 (Phase 4A.11 Suites 1-3):
 * Global non-plain-object JSON body guard, Creator & Folder target/alias closure,
 * and Newborn target/alias & rule profile closure.
 */

import assert from 'node:assert/strict';

import {
  TEST_API_KEY,
  makeTestApp,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export const WS_HEADERS = (wid = 2, extra = {}) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json',
  ...extra
});

export const DBL = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
export const ONCE = 'AT&amp;T &lt;script&gt; &#x27;';
export const unwrapJsonb = (v) => {
  const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
};

export async function runPhase4A11BodyGuardTests() {
  let writes = 0;
  let dispatches = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM keyword_folders/i.test(q)) {
      return Number(vals[0]) === 20 && Number(vals[1]) === 2 ? [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }] : [];
    }
    if (/WITH creator_workspaces/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 201, username: 'ws2_chef' }];
    if (/\b(INSERT|UPDATE|DELETE)\b/i.test(q)) {
      writes++;
      return [];
    }
    return [];
  });

  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async () => {
      dispatches++;
      return new Response(null, { status: 204 });
    }, async () => {
      const hostileBodies = ['[201]', '[]', 'null', '""', '"{}"', '"ws1_secret"', '123', 'true', 'false'];
      const routes = [
        { method: 'DELETE', url: '/api/newborn/runs' },
        { method: 'POST', url: '/api/newborn/auto-run' },
        { method: 'POST', url: '/api/newborn/discover' },
        { method: 'POST', url: '/api/newborn/snowball' },
        { method: 'PUT', url: '/api/newborn/settings' },
        { method: 'POST', url: '/api/newborn/runs/clear-empty' },
        { method: 'POST', url: '/api/newborn/fleet-dispatch' },
        { method: 'POST', url: '/api/creators/status?competitor_id=201' },
        { method: 'DELETE', url: '/api/creators?competitor_id=201' },
        { method: 'POST', url: '/api/folders/20/creators/bulk-pulse-track' },
        { method: 'DELETE', url: '/api/folders/20/creators/201' }
      ];
      for (const rt of routes) {
        for (const rawPayload of hostileBodies) {
          const rJson = await app.inject({ ...rt, headers: WS_HEADERS(2), payload: rawPayload });
          assert.equal(rJson.statusCode, 400, `Expected 400 (application/json) for ${rt.method} ${rt.url} payload=${rawPayload}, got ${rJson.statusCode}: ${rJson.body}`);
        }
        const rPlain = await app.inject({
          ...rt,
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'text/plain' },
          payload: '[201]'
        });
        assert.equal(rPlain.statusCode, 400, `Expected 400 (text/plain [201]) for ${rt.method} ${rt.url}, got ${rPlain.statusCode}: ${rPlain.body}`);
      }
      assert.equal(writes, 0, 'Zero DB mutations allowed on rejected non-object payloads');
      assert.equal(dispatches, 0, 'Zero workflow dispatches allowed on rejected non-object payloads');
    });
  } finally {
    await app.close();
  }
}

export async function runPhase4A11CreatorFolderAliasTests() {
  let mutations = 0;
  let dispatches = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
      if (fid === 10 && wid === 1) return [{ id: 10, workspace_id: 1, name: 'WS1', metadata: {} }];
      return [];
    }
    if (/WITH creator_workspaces/i.test(q)) {
      const cid = Number(vals[0]);
      const wid = Number(vals[vals.length - 1]);
      if (cid === 201 && wid === 2) return [{ owned: true, other_workspace_count: 0 }];
      if (cid === 202 && wid === 2) return [{ owned: true, other_workspace_count: 0 }];
      if (cid === 101 && wid === 1) return [{ owned: true, other_workspace_count: 0 }];
      if (cid === 101 && wid === 2) return [{ owned: false, other_workspace_count: 1 }];
      if (cid === 102 && wid === 1) return [{ owned: false, other_workspace_count: 0 }]; // unowned WS1 creator
      if (cid === 102 && wid === 2) return [{ owned: false, other_workspace_count: 0 }];
      return [{ owned: false, other_workspace_count: 0 }];
    }
    if (/SELECT\s+(?:id|username|id,\s*username(?:,\s*source_folder_id)?)\s+FROM\s+(?:public\.)?competitor_profiles\s+WHERE\s+id\s*=/i.test(q)) {
      const id = Number(vals[0]);
      if (id === 201) return [{ id: 201, username: 'ws2_chef' }];
      if (id === 202) return [{ id: 202, username: 'ws2_baker' }];
      if (id === 101) return [{ id: 101, username: 'ws1_secret' }];
      if (id === 102) return [{ id: 102, username: 'ws1_unowned' }];
      return [];
    }
    if (/SELECT\s+(?:id|username|id,\s*username(?:,\s*source_folder_id)?)\s+FROM\s+(?:public\.)?competitor_profiles\s+WHERE\s+LOWER\(username\)/i.test(q)) {
      const u = String(vals[0] || '').toLowerCase();
      if (u === 'ws2_chef') return [{ id: 201, username: 'ws2_chef' }];
      if (u === 'ws2_baker') return [{ id: 202, username: 'ws2_baker' }];
      if (u === 'ws1_secret') return [{ id: 101, username: 'ws1_secret' }];
      if (u === 'ws1_unowned') return [{ id: 102, username: 'ws1_unowned' }];
      return [];
    }
    if (/SELECT competitor_id, pin_id\s+FROM competitor_seed_pins/i.test(q)) {
      return Number(vals[0]) === 21 && Number(vals[1]) === 2 ? [{ competitor_id: 201, pin_id: '2010000000001' }] : [];
    }
    if (/INSERT INTO public\.workspace_creator_tracked_pins/i.test(q)) {
      return [{ pin_id: '1020000000001' }];
    }
    if (/INSERT INTO competitor_seed_pins/i.test(q)) {
      return [{ pin_id: '1020000000001' }];
    }
    if (/\b(INSERT|UPDATE|DELETE)\b/i.test(q)) {
      mutations++;
      return [];
    }
    return [];
  });

  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async () => {
      dispatches++;
      return new Response(null, { status: 204 });
    }, async () => {
      // P1-A: searchParams forwarding on tracked-pins/bulk, related-pins/seeds, folders/:id/creators
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators?competitor_id=201', headers: WS_HEADERS(2), payload: JSON.stringify({ username: '@WS1_SECRET' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk?competitor_id=201', headers: WS_HEADERS(2), payload: JSON.stringify({ mode: 'filter', username: '@WS1_SECRET' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds?competitor_id=201', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['2010000000001'], username: '@WS1_SECRET' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ mode: 'filter', username: 'ws2_chef' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ pin_ids: ['2010000000001'], username: 'ws2_chef' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk?folder_id=10', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, mode: 'filter' }) })).statusCode, 404);

      // P1-C & P2-F: batch+single mixing & usernames validation
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/fast-refresh?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201] }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/audit-sweep', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201], username: 'ws1_secret' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl?competitor_id=101', headers: WS_HEADERS(2), payload: JSON.stringify({ usernames: ['ws2_chef'] }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201], competitor_id: 202 }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ usernames: [], username: 'ws2_chef' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/dispatch-crawl', headers: WS_HEADERS(2), payload: JSON.stringify({ usernames: ['ws2_chef', '   '] }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators/bulk-remove', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_ids: [201], creator_ids: [101] }) })).statusCode, 400);

      // P1-D & P2-A & P2-C: empty/null username, handle/target_account conflicts, folder_id: null
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: WS_HEADERS(2), payload: JSON.stringify({ username: '', pin_ids: ['2010000000001'] }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/tracked-pins', headers: WS_HEADERS(2), payload: JSON.stringify({ username: null, pin_ids: ['2010000000001'] }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators/tracked-pins?username=', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators/pins?username=', headers: WS_HEADERS(2) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, username: '' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', handle: 'ws1_secret' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/sync', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', target_account: 'ws1_secret' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/folders/20/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', handle: 'ws1_secret' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/folders/20/creators?handle=ws1_secret', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', folder_id: null }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators', headers: WS_HEADERS(2), payload: JSON.stringify({ username: 'ws2_chef', folder_id: null, folderId: 20 }) })).statusCode, 400);

      // P2-D & P2-E: pin-snapshot strictness & related-pins/seeds ownership-first ordering
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot?id=2026-01-01', headers: WS_HEADERS(2), payload: JSON.stringify({ snapshot_id: '2026-01-02', pin_id: '2010000000001' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot', headers: WS_HEADERS(2), payload: JSON.stringify({ id: '', snapshot_id: '2026-01-01', pin_id: '2010000000001' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 201, username: 'ws1_secret', snapshot_id: '2026-01-01', pin_id: '2010000000001' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/pin-snapshot', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 101, username: 'ws2_chef', snapshot_id: '2026-01-01', pin_id: '2010000000001' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_id: 21, competitor_id: 101, username: 'ws2_chef' }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'DELETE', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(2), payload: JSON.stringify({ seed_id: 21, username: 'ws2_baker' }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/creators/related-pins/harvest-live', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 101 }) })).statusCode, 404);
      assert.equal((await app.inject({ method: 'GET', url: '/api/creators/board-detail?competitor_id=101', headers: WS_HEADERS(2) })).statusCode, 404);

      assert.equal(mutations, 0, 'Zero unauthorized mutations across all rejected creator/folder probes');
      assert.equal(dispatches, 0, 'Zero unauthorized dispatches across all rejected creator probes');

      // P1-B: WS1 unowned creator 102 succeeds on POST tracked-pins/bulk and POST related-pins/seeds (while WS2 gets 404)
      const ws1Bulk = await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(1), payload: JSON.stringify({ competitor_id: 102, mode: 'filter' }) });
      assert.equal(ws1Bulk.statusCode, 200, `WS1 must enroll unowned WS1 creator 102, got ${ws1Bulk.statusCode}: ${ws1Bulk.body}`);
      const ws2Bulk = await app.inject({ method: 'POST', url: '/api/creators/tracked-pins/bulk', headers: WS_HEADERS(2), payload: JSON.stringify({ competitor_id: 102, mode: 'filter' }) });
      assert.equal(ws2Bulk.statusCode, 404, 'WS2 must be blocked (404) from unowned WS1 creator 102');
      const ws1Seed = await app.inject({ method: 'POST', url: '/api/creators/related-pins/seeds', headers: WS_HEADERS(1), payload: JSON.stringify({ competitor_id: 102, pin_ids: ['1020000000001'] }) });
      assert.equal(ws1Seed.statusCode, 200, `WS1 must add seeds for unowned WS1 creator 102, got ${ws1Seed.statusCode}: ${ws1Seed.body}`);
    });
  } finally {
    await app.close();
  }
}

export async function runPhase4A11NewbornAliasAndRulesTests() {
  let deletes = 0;
  let dispatches = 0;
  const sql = createMockSql((q, vals) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/FROM keyword_folders/i.test(q)) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (fid === 20 && wid === 2) return [{ id: 20, workspace_id: 2, name: 'WS2', metadata: {} }];
      return [];
    }
    if (/FROM newborn_rule_profiles/i.test(q)) {
      const key = String(vals[0] ?? '').toLowerCase();
      const wid = Number(vals[vals.length - 1] ?? 1);
      if (wid === 2 && (key === '201' || key === 'ws2-alpha')) return [{ id: 201, workspace_id: 2, slug: 'ws2-alpha', name: 'Alpha', is_default: false, is_active: true }];
      if (wid === 2 && (key === '202' || key === 'ws2-beta')) return [{ id: 202, workspace_id: 2, slug: 'ws2-beta', name: 'Beta', is_default: false, is_active: true }];
      return [];
    }
    if (/FROM newborn_keyword_clusters/i.test(q)) {
      const cid = Number(vals[0]);
      const wid = Number(vals[1]);
      if (cid === 301 && wid === 2) return [{ id: 301, workspace_id: 2, folder_id: 20, seed_keyword: 'pasta', keywords: [] }];
      return [];
    }
    if (/FROM newborn_runs/i.test(q)) {
      const rid = Number(vals[0]);
      const wid = Number(vals[vals.length - 1]);
      if (rid === 201 && wid === 2) return [{ id: 201, workspace_id: 2, folder_id: 20, status: 'completed' }];
      return [];
    }
    if (/\bDELETE\b/i.test(q)) {
      deletes++;
      return [];
    }
    return [];
  });

  const app = makeTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_valid_token_123456', GITHUB_REPOSITORY: 'owner/repo' } });
  try {
    await withMockedGlobalFetch(async () => {
      dispatches++;
      return new Response(null, { status: 204 });
    }, async () => {
      // Conflicting run aliases on DELETE /api/newborn/runs -> 400
      for (const payload of [
        { run_id: 201, runIds: [202] },
        { run_id: 201, run_ids: [202] },
        { run_ids: [201], ids: [202] },
        { run_id: 201, run_ids: [201, 202] }
      ]) {
        const r = await app.inject({ method: 'DELETE', url: '/api/newborn/runs', headers: WS_HEADERS(2), payload: JSON.stringify(payload) });
        assert.equal(r.statusCode, 400, `Expected 400 on conflicting DELETE /api/newborn/runs ${JSON.stringify(payload)}, got ${r.statusCode}`);
      }
      // Empty/conflicting folder & cluster aliases + non-object settings across sibling newborn routes
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/auto-run', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: '', folderId: 10 }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/discover', headers: WS_HEADERS(2), payload: JSON.stringify({ query: 'pasta', folder_id: '', folderId: 10 }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/hunt', headers: WS_HEADERS(2), payload: JSON.stringify({ keywords: ['pasta'], cluster_id: '', clusterId: 105 }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/cluster/enrich', headers: WS_HEADERS(2), payload: JSON.stringify({ cluster_id: 301, id: 302 }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'POST', url: '/api/newborn/runs/clear-empty', headers: WS_HEADERS(2), payload: JSON.stringify({ folder_id: null }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'PUT', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ settings: [1] }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'PUT', url: '/api/newborn/settings', headers: WS_HEADERS(2), payload: JSON.stringify({ settings: null }) })).statusCode, 400);
      assert.equal((await app.inject({ method: 'GET', url: '/api/newborn/runs?folder_id=', headers: WS_HEADERS(2) })).statusCode, 400);

      // REM-P3-1: Rule profile aliases inside body.settings and mixed body + body.settings across all 5 execution routes
      const execRoutes = [
        { url: '/api/newborn/auto-run', base: {} },
        { url: '/api/newborn/discover', base: { query: 'pasta' } },
        { url: '/api/newborn/snowball', base: { seed_pin_ids: ['900000000001'] } },
        { url: '/api/newborn/cluster/hunt', base: { keywords: ['pasta'] } },
        { url: '/api/newborn/fleet-dispatch', base: { mode: 'auto_cycle' } }
      ];
      for (const rt of execRoutes) {
        assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, settings: { profile_id: '' } }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, settings: { profile_id: 101 } }) })).statusCode, 404);
        assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, profile_id: 201, settings: { profileId: 202 } }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, profile_id: 201, settings: { ruleProfile: 'ws2-beta' } }) })).statusCode, 400);
        assert.equal((await app.inject({ method: 'POST', url: rt.url, headers: WS_HEADERS(2), payload: JSON.stringify({ ...rt.base, settings: [1] }) })).statusCode, 400);
      }

      assert.equal(deletes, 0, 'Zero deletes allowed on rejected newborn requests');
      assert.equal(dispatches, 0, 'Zero dispatches allowed on rejected newborn requests');
    });
  } finally {
    await app.close();
  }
}
