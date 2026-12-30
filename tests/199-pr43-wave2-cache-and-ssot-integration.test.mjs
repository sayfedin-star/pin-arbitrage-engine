/**
 * tests/199-pr43-wave2-cache-and-ssot-integration.test.mjs
 *
 * PR #43 Wave 2 Offline Integration Verification Suite (`<= 490 NL`, 0 `node:fs`):
 *  1. Seam 1: `folderCreatorsCache` wired into `GET /api/folders/:id/creators`:
 *     - Canonical `ws:${wid}:folder:${fid}:creators:...` key covering all 10 query params
 *     - Cache HIT / MISS, `< 65 KiB` wire cap, SWR background refresh via `ctx.waitUntil`
 *     - Strict bypass on `?format=csv` / `?export=csv`, `?refresh=true`, `?linked_ids=true` / `?all_ids=true`
 *     - Selective folder invalidation (sibling folder & other WS preserved) + workspace/watchlist invalidation
 *  2. Seam 2: `autoDiscoverFolderCreatorsForKeyword` & `linkEligibleSerpCreatorsToFoldersSql`
 *     1:1 delegation to 5-surface x 3-col SSOT + Stage 4 `creator-profile-metrics.yml` `'folders'` hygiene lock.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  folderCreatorsCache,
  invalidateFolderCache
} from '../src/lib/cache-registry.mjs';
import { invalidateWorkspaceMutation } from '../src/modules/workspaces/workspace-invalidation.mjs';
import { buildFolderCreatorsCacheKey } from '../src/routes/folders-subroutes-helpers.mjs';
import {
  autoDiscoverFolderCreatorsForKeyword,
  linkEligibleSerpCreatorsToFoldersSql
} from '../src/modules/keywords/folders-creators-discovery.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

function makeDiscoveryRow(i, extra = {}) {
  return {
    id: String(1000 + i),
    competitor_id: 1000 + i,
    username: `creator_${i}`,
    display_name: `Creator ${i}`,
    avatar_url: 'https://i.pinimg.com/avatars/c.jpg',
    website_url: `https://site-${i}.example.com`,
    monthly_reach: 100_000 + i * 1000,
    profile_views: 200_000 + i * 2000,
    delta_reach_24h: 1200 + i,
    reach_delta_7d: 5000 + i,
    delta_views_24h: 2400 + i,
    views_delta_7d: 8000 + i,
    total_pins: 120 + i,
    total_boards: 8,
    follower_count: 4500,
    pin_count: 5,
    campaign_pins_count: 5,
    active_pin_count: 4,
    vault_pin_count: 1,
    has_active_pins: true,
    has_vault_pins: true,
    is_origin_creator: true,
    is_saved_by_pinner: true,
    top_pin_saves: 400,
    max_velocity: 14.5,
    is_linked: true,
    is_tracked: true,
    auto_discovered: false,
    is_watchlisted: false,
    tracking_mode: 'metrics_only',
    _sql_paged: true,
    _sql_totals: {
      total_creators: 2,
      tracked_count: 2,
      discovered_count: 0,
      combined_audience: 203_000,
      combined_impressions: 406_000,
      combined_pins: 243,
      avg_pinning_cadence: 14.5
    },
    ...extra
  };
}

describe('199.1 PR #43 Wave 2 Seam 1 — folderCreatorsCache in GET /api/folders/:id/creators', () => {
  it('caches canonical 10-param keys, serves hits, respects <65 KiB wire cap, bypasses CSV/refresh/linked_ids, invalidates selectively, and runs SWR', async () => {
    folderCreatorsCache.clear();
    let version = 1;
    let discoveryQueries = 0;
    let linkedQueries = 0;

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders\b/i.test(q) && /WHERE id =/i.test(q)) {
        const fid = Number(vals[0] || 10);
        const wid = Number(vals[1] || 1);
        return [{ id: fid, workspace_id: wid, name: `Camp ${fid}`, metadata: {} }];
      }
      if (/FROM folder_creators_serp fcs/i.test(q)) {
        discoveryQueries += 1;
        return [
          makeDiscoveryRow(1, { display_name: `V${version} Creator 1` }),
          makeDiscoveryRow(2, { display_name: `V${version} Creator 2` })
        ];
      }
      if (/FROM folder_competitor_items fci/i.test(q) && /ORDER BY fci\.added_at DESC/i.test(q)) {
        linkedQueries += 1;
        return [{ id: 1001, competitor_id: 1001, username: 'creator_1', display_name: `Linked V${version}`, monthly_reach: 100_000 }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) {
        return [{ id: 555, folder_id: 10, competitor_id: 1001 }];
      }
      if (/FROM competitor_profiles\b/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 1001, username: 'creator_1', owned: true, other_workspace_count: 0 }];
      }
      return [];
    });

    // 1. Canonical cache key shape & 10-parameter discrimination
    const baseKey = buildFolderCreatorsCacheKey(sql, {
      workspaceId: 1, folderId: 10, withDiscovery: true, vaultScope: 'high_signal',
      surface: 'active_serp', role: 'origin', filter: 'surges', q: 'Boho', sort: 'boards_desc',
      page: 2, limit: 25, offset: 25
    });
    assert.match(baseKey, /^ws:1:folder:10:creators:sql:/, 'Cache key must match folder scope regex');
    for (const part of ['discovery=1', 'vault_scope=high_signal', 'surface=active_serp', 'role=origin', 'filter=surges', 'q=boho', 'sort=boards_desc', 'page=2', 'limit=25', 'offset=25']) {
      assert.ok(baseKey.includes(part), `Canonical cache key must encode ${part}`);
    }
    const diffKey = buildFolderCreatorsCacheKey(sql, {
      workspaceId: 1, folderId: 10, withDiscovery: true, vaultScope: 'all',
      surface: 'active_serp', role: 'origin', filter: 'surges', q: 'Boho', sort: 'boards_desc',
      page: 2, limit: 25, offset: 25
    });
    assert.notEqual(baseKey, diffKey);

    const app = makeTestApp({ sql });
    try {
      // 2. Cache MISS -> HIT on WS1 Folder 10, sibling WS1 Folder 11, and WS2 Folder 10
      const r1 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.json().creators[0].display_name, 'V1 Creator 1');
      assert.equal(discoveryQueries, 1);

      const r2 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.json().creators[0].display_name, 'V1 Creator 1');
      assert.equal(discoveryQueries, 1, 'Identical request must hit folderCreatorsCache with 0 DB calls');

      await app.inject({ method: 'GET', url: '/api/folders/11/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(2) });
      assert.equal(discoveryQueries, 3);

      // 3. ?format=csv, ?export=csv, and ?linked_ids=true / ?all_ids=true strictly bypass page cache
      const csv1 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?format=csv&page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      assert.equal(csv1.statusCode, 200);
      assert.match(String(csv1.headers['content-type'] || ''), /text\/csv/i);
      assert.equal(discoveryQueries, 4, '?format=csv must bypass folderCreatorsCache');

      const csv2 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?export=csv', headers: makeWsHeaders(1) });
      assert.equal(csv2.statusCode, 200);
      assert.equal(discoveryQueries, 5, '?export=csv must bypass folderCreatorsCache');

      const ids1 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?linked_ids=true', headers: makeWsHeaders(1) });
      const ids2 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?all_ids=true', headers: makeWsHeaders(1) });
      assert.deepEqual([ids1.statusCode, ids2.statusCode, linkedQueries], [200, 200, 2]);
      assert.deepEqual(ids1.json().linked_ids, [1001]);

      // 4. ?refresh=true strictly bypasses cache and clears stale entry for subsequent reads
      version = 2;
      const refRes = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc&refresh=true', headers: makeWsHeaders(1) });
      assert.equal(refRes.json().creators[0].display_name, 'V2 Creator 1');
      assert.equal(discoveryQueries, 6);
      const afterRef = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      assert.equal(afterRef.json().creators[0].display_name, 'V2 Creator 1', 'Post-refresh read must not see stale V1');
      assert.equal(discoveryQueries, 7);

      // 5. Selective folder invalidation: evicts WS1 Folder 10 ONLY, preserving WS1 Folder 11 & WS2 Folder 10
      invalidateFolderCache(10, 1);
      version = 3;
      const ws1F11 = await app.inject({ method: 'GET', url: '/api/folders/11/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      const ws2F10 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(2) });
      assert.deepEqual([ws1F11.json().creators[0].display_name, ws2F10.json().creators[0].display_name, discoveryQueries], ['V1 Creator 1', 'V1 Creator 1', 7],
        'Folder 10 invalidation must NOT evict sibling Folder 11 or WS2 Folder 10');
      const ws1F10 = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      assert.deepEqual([ws1F10.json().creators[0].display_name, discoveryQueries], ['V3 Creator 1', 8]);

      // 6. Workspace-wide watchlist mutation evicts WS1 Folder 10 & 11 while preserving WS2 Folder 10
      invalidateWorkspaceMutation(1, { scopes: ['watchlist'] });
      version = 4;
      const ws2StillCached = await app.inject({ method: 'GET', url: '/api/folders/10/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(2) });
      assert.deepEqual([ws2StillCached.json().creators[0].display_name, discoveryQueries], ['V1 Creator 1', 8],
        'WS1 watchlist invalidation must preserve WS2 folderCreatorsCache entries');
      const ws1F11Fresh = await app.inject({ method: 'GET', url: '/api/folders/11/creators?page=1&limit=10&sort=gain_24h_desc', headers: makeWsHeaders(1) });
      assert.deepEqual([ws1F11Fresh.json().creators[0].display_name, discoveryQueries], ['V4 Creator 1', 9]);

      // 7. SWR: stale read returns immediately and revalidates in background via ctx.waitUntil
      const origNow = folderCreatorsCache.nowFn;
      let fakeNow = Date.now();
      folderCreatorsCache.nowFn = () => fakeNow;
      try {
        const swrUrl = '/api/folders/10/creators?page=1&limit=10&sort=pins_desc';
        version = 5;
        const s1 = await app.inject({ method: 'GET', url: swrUrl, headers: makeWsHeaders(1) });
        assert.equal(s1.json().creators[0].display_name, 'V5 Creator 1');
        const qAfterSeed = discoveryQueries;

        // Advance past 3m TTL into 9m stale window
        fakeNow += (3 * 60 * 1000) + 5_000;
        version = 6;
        const sStale = await app.inject({ method: 'GET', url: swrUrl, headers: makeWsHeaders(1) });
        assert.equal(sStale.json().creators[0].display_name, 'V5 Creator 1', 'SWR must serve stale payload immediately');
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(discoveryQueries, qAfterSeed + 1, 'SWR must trigger background refresh');

        const sFresh = await app.inject({ method: 'GET', url: swrUrl, headers: makeWsHeaders(1) });
        assert.equal(sFresh.json().creators[0].display_name, 'V6 Creator 1', 'Post-SWR read must serve refreshed payload');
        assert.equal(discoveryQueries, qAfterSeed + 1, 'Post-SWR read must be served from fresh cache');
      } finally {
        folderCreatorsCache.nowFn = origNow;
      }
    } finally {
      await app.close();
      folderCreatorsCache.clear();
    }
  });

  it('enforces < 65 KiB wire cap on cached GET /api/folders/:id/creators payload', async () => {
    folderCreatorsCache.clear();
    const bigRows = Array.from({ length: 50 }, (_, i) => makeDiscoveryRow(i + 1, {
      display_name: `Huge Creator ${i} ` + 'x'.repeat(2500),
      custom_label: 'y'.repeat(1200)
    }));
    const sql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders\b/i.test(q) && /WHERE id =/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Big Camp', metadata: {} }];
      if (/FROM folder_creators_serp fcs/i.test(q)) return bigRows;
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/folders/12/creators?page=1&limit=50', headers: makeWsHeaders(1) });
      assert.equal(res.statusCode, 200);
      assert.ok(Buffer.byteLength(res.body, 'utf8') < 65_536, 'Wire response must stay strictly < 65 KiB');
      assert.equal(res.json().success, true);
    } finally {
      await app.close();
      folderCreatorsCache.clear();
    }
  });
});

describe('199.2 PR #43 Wave 2 Seam 2 — Unified 5x4 SSOT Delegation & Stage 4 Workflow Hygiene Lock', () => {
  it('wires autoDiscoverFolderCreatorsForKeyword & linkEligibleSerpCreatorsToFoldersSql onto unified 5x4 SSOT (incl. domain_official_user, 0 CGN)', async () => {
    const autoSql = createMockSql((q) => {
      if (/FROM keyword_folder_items kfi/i.test(q) && /JOIN keyword_folders f/i.test(q)) {
        return [{ id: 14, name: 'Camp 14', metadata: {}, workspace_id: 2, auto_track_serp_creators: true }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ id: 1 }];
      return [];
    });
    const autoRes = await autoDiscoverFolderCreatorsForKeyword(autoSql, 33, { workspaceId: 2, probeNewCreators: false });
    assert.equal(autoRes.discovered, 1);
    const autoInsert = autoSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql))?.sql || '';
    for (const surfaceTok of ['keyword_serp_positions', 'workspace_newborn_pins', 'campaign_tracked_pins', 'origin_creator_username', 'pinner_username', 'domain_official_user']) {
      assert.ok(autoInsert.includes(surfaceTok), `autoDiscoverFolderCreatorsForKeyword must include 5x4 SSOT token ${surfaceTok}`);
    }
    assert.equal(/candidate_graph_nodes/i.test(autoInsert), false, 'autoDiscover must strictly exclude candidate_graph_nodes');

    const drySql = createMockSql((q) => (/FROM candidate_links cl/i.test(q) ? [{ folder_id: 14, workspace_id: 2, competitor_id: 91 }] : []));
    const dryRes = await linkEligibleSerpCreatorsToFoldersSql(drySql, { workspaceId: 2, folderId: 14, keywordIds: [33], dryRun: true });
    assert.deepEqual(dryRes, { linked: 0, candidates: 1, folder_ids: [14], dry_run: true });
    const dryQ = drySql.calls[0].sql;
    for (const surfaceTok of ['keyword_serp_positions', 'workspace_newborn_pins', 'campaign_tracked_pins', 'origin_creator_username', 'pinner_username', 'domain_official_user']) {
      assert.ok(dryQ.includes(surfaceTok), `linkEligibleSerpCreatorsToFoldersSql must include 5x4 SSOT token ${surfaceTok}`);
    }
    assert.equal(/candidate_graph_nodes/i.test(dryQ), false, 'linkEligibleSerpCreatorsToFoldersSql must strictly exclude candidate_graph_nodes');
  });

  it('rejects synthetic creator-profile-metrics.yml missing "folders" scope or scoped workspace-id/folder-id wiring', async () => {
    const bridge = [
      '      - uses: ./.github/actions/setup-db-bridge',
      '        env:\n          DATABASE_URL: ${{ secrets.DATABASE_URL }}',
      "        with:\n          api-secret-key: ${{ secrets.API_SECRET_KEY }}\n          app-public-url: ${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}"
    ].join('\n');
    const mkCpm = (withBlock) => `env:\n  PG_POOL_MAX: '2'\njobs:\n  plan-metrics:\n    timeout-minutes: 30\n    steps:\n${bridge}\n  sync-metrics:\n    strategy:\n      max-parallel: 20\n    env:\n      PG_POOL_MAX: '1'\n    steps:\n${bridge}\n  finalize-and-notify:\n    runs-on: ubuntu-latest\n    timeout-minutes: 30\n    steps:\n${bridge}\n      - run: node scripts/creator-profile-metrics.mjs --finalize\n      - uses: ./.github/actions/notify-fanout\n        with:\n          app-public-url: \${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}\n          api-secret-key: \${{ secrets.API_SECRET_KEY }}\n${withBlock}`;
    const baseFiles = {
      '.github/actions/setup-db-bridge/action.yml': "runs:\n  using: 'node24'\n  main: 'main.mjs'\n  post: 'post.mjs'\n",
      '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
      '.github/actions/setup-db-bridge/post.mjs': 'export {};\n'
    };
    const cases = [
      ["          scopes: '[\"creators\",\"watchlist\",\"pins\",\"pulse\"]'\n          workspace-id: ${{ inputs.workspace_id || 'all' }}\n          folder-id: ${{ inputs.folder_id || '' }}\n", 'creator-profile-metrics.yml: cache invalidation missing scope "folders"'],
      ["          scopes: '[\"creators\",\"watchlist\",\"pins\",\"folders\",\"pulse\"]'\n          folder-id: ${{ inputs.folder_id || '' }}\n", 'must wire workspace-id:'],
      ["          scopes: '[\"creators\",\"watchlist\",\"pins\",\"folders\",\"pulse\"]'\n          workspace-id: ${{ inputs.workspace_id || 'all' }}\n          folder-id: ${{ inputs.folder_id || '' }}\n          workspace-id-mode: 'raw'\n", 'must NOT set workspace-id-mode: raw']
    ];
    for (const [withBlock, expectedSubstr] of cases) {
      await withTempSyntheticRepo('pae-199-wf-', { ...baseFiles, '.github/workflows/creator-profile-metrics.yml': mkCpm(withBlock) }, async (tmpRoot) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(tmpRoot), (err) => err.message.includes(expectedSubstr));
      });
    }
  });
});
