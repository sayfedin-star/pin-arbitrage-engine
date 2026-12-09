/**
 * tests/50-phase4-s2b-campaign-taxonomy-6surface.test.mjs
 *
 * PAE V6 Phase 4 Session 2B — Clean Campaign Overview, dominant_colors Purge,
 * Dedicated 6-Surface /campaigns/:id/taxonomy Studio, Cadence Overrides & Sync Routes
 * (< 445 LOC, 0 node:fs).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { buildFolderCrossoverMatrix } from '../src/modules/keywords/folders-crossover-builders.mjs';
import { getCampaignTaxonomyIntelligence, getCampaignTaxonomyPins } from '../src/modules/keywords/campaign-taxonomy-service.mjs';
import { createFolder } from '../src/modules/keywords/folders-crud.mjs';
import { resetPinterestCircuitBreaker, tripPinterestCircuitBreaker } from '../src/http/circuit-breaker-guard.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { assertAlpineTemplateBindings, instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const okJson = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

const TWO_WS = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];
const H = (wid = 1) => ({ 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(wid), 'content-type': 'application/json' });

describe('50A. Clean Campaign Overview, dominant_colors Purge & /campaigns/:id/taxonomy SSR Budget', () => {
  it('purges Visual Matrix from Overview + dominant_colors from crossover, serves /campaigns/:id/taxonomy < 215 KiB & passes Alpine audit', async () => {
    const crossover = await buildFolderCrossoverMatrix({
      sql: createMockSql(() => []),
      folder: { id: 12, workspace_id: 1, name: 'Dinner Ops', created_at: '2026-10-01T00:00:00Z' },
      folderKeywords: [{ id: 1, keyword: 'easy dinner' }],
      totalKeywords: 1,
      pinRows: [{
        pin_id: '900000000101', title: 'Quick Skillet', domain: 'food.example', dominant_color: '#ff0000',
        save_count: 500, daily_save_velocity: 20, visual_annotations: ['Quick Dinner', 'Skillet Meals'],
        rankings: [{ keyword_id: 1, keyword: 'easy dinner', rank_position: 1, is_displaced: false }]
      }],
      displacedRows: [], capsuleRows: [], repinWindowRows: [], workspaceId: 1
    });
    assert.equal(crossover.dominant_colors, undefined, 'dominant_colors must be purged from crossover payload');
    assert.equal(crossover.dominantColors, undefined);

    const overviewHtml = getCampaignFoldersPageHtml('12', 'crossover');
    const taxonomyHtml = getCampaignFoldersPageHtml('12', 'taxonomy');
    const taxBytes = Buffer.byteLength(taxonomyHtml, 'utf8');
    assert.ok(taxBytes < 215 * 1024, `/campaigns/:id/taxonomy HTML (${(taxBytes / 1024).toFixed(2)} KiB) must stay < 215 KiB`);
    assert.equal(overviewHtml.includes('dominant_colors'), false);
    assert.equal(taxonomyHtml.includes('dominant_colors'), false);
    assert.ok(taxonomyHtml.includes('id="campaign-taxonomy-visual-matrix"'));
    assert.ok(taxonomyHtml.includes(':key="row.key || row.slug"'));
    assert.ok(taxonomyHtml.includes('Taxonomy &amp; Intelligence'));
    assert.ok(taxonomyHtml.includes("switchRoom('taxonomy')"));

    const sql = createMockSql((q) => (/FROM workspaces w/i.test(q) ? TWO_WS : []));
    const app = makeTestApp({ sql });
    try {
      const ssr = await app.inject({ method: 'GET', url: '/campaigns/12/taxonomy', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(ssr.statusCode, 200);
      assert.match(String(ssr.headers['content-type'] || ''), /text\/html/i);
      assert.ok(ssr.body.includes('campaign-taxonomy-visual-matrix'));
    } finally {
      await app.close();
    }

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')",
      pathname: '/campaigns/12/taxonomy'
    });
    assertAlpineTemplateBindings({
      html: taxonomyHtml,
      appInstance: rig.appInstance,
      win: rig.win,
      doc: rig.doc,
      storage: rig.storage,
      extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp],
      label: 'campaign-taxonomy-s2b'
    });
  });
});

describe('50B. 6-Surface Campaign Taxonomy API, Isolation, Anchored Velocity, Filtering & Lazy Pins Inspector', () => {
  it('queries all 6 surfaces (0 live HTTP), enforces WS1/WS2 isolation, anchored velocity SQL, tree/sort/pagination & /taxonomy/pins', async () => {
    const capturedSql = [];
    const taxSql = createMockSql((q, vals) => {
      capturedSql.push({ sql: q, vals });
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/FROM keyword_folders/i.test(q)) {
        const fid = Number(vals[0]);
        const wid = Number(vals[1]);
        if (fid === 12 && wid === 1) return [{ id: 12, workspace_id: 1, name: 'WS1 Dinner', metadata: { taxonomy_refresh_days: 14, taxonomy_last_synced_at: '2026-12-09T03:00:00Z' } }];
        return [];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS active_serp_count/i.test(q)) {
        return [{ all_count: 18, active_serp_count: 10, vault_count: 3, newborn_count: 4, related_count: 5, keywords_pivots_count: 6 }];
      }
      if (/FROM agg_tags ag/i.test(q)) {
        return [
          {
            slug: 'sheet-pan-dinner', sample_tag: 'Sheet Pan Dinner', pin_count: 8, kw_count: 3, total_saves: 8000, avg_saves: 1000,
            velocity_sum: 95.5, velocity_avg: 11.9,
            taxonomy_payload: { mapped: true, interest_id: '9001', search_volume: 210000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] },
            taxonomy_updated_at: '2026-12-09T02:00:00Z'
          },
          {
            slug: 'bento-lunch', sample_tag: 'Bento Lunch', pin_count: 5, kw_count: 2, total_saves: 4500, avg_saves: 900,
            velocity_sum: 42.0, velocity_avg: 8.4,
            taxonomy_payload: { mapped: true, interest_id: '9002', search_volume: 450000, seo_breadcrumbs: ['Food', 'Lunch', 'Bento'] },
            taxonomy_updated_at: '2026-12-09T02:00:00Z'
          },
          {
            slug: 'unmapped-niche', sample_tag: 'Unmapped Niche', pin_count: 2, kw_count: 1, total_saves: 600, avg_saves: 300,
            velocity_sum: 12.0, velocity_avg: 6.0,
            taxonomy_payload: { mapped: false, reason: 'http_404' },
            taxonomy_updated_at: '2026-12-09T02:00:00Z'
          }
        ];
      }
      if (/JOIN capped_pt c/i.test(q)) return [];
      if (/JOIN capped_pt b/i.test(q)) {
        return [{
          slug_a: 'bento-lunch', slug_b: 'sheet-pan-dinner', tag_a: 'Bento Lunch', tag_b: 'Sheet Pan Dinner',
          fa: 5, fb: 8, total_n: 18, pin_count: 4, total_saves: 4000, avg_saves: 1000, velocity_sum: 64.5, velocity_avg: 16.1
        }];
      }
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) {
        return [{
          keyword_id: 71, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: 180000, interest_id: '9010',
          taxonomy_payload: { mapped: true, interest_id: '9010', search_volume: 180000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] },
          taxonomy_updated_at: '2026-12-09T02:00:00Z'
        }];
      }
      if (/FROM keyword_expansions ke/i.test(q)) {
        return [{
          id: 91, seed_keyword_id: 71, seed_term: 'easy sheet pan dinner', term: 'healthy sheet pan dinner',
          display_label: 'Healthy Sheet Pan Dinner', source_type: 'ideas_pivot', search_volume: 95000, interest_id: '9011',
          slug: 'healthy-sheet-pan-dinner',
          taxonomy_payload: { mapped: true, interest_id: '9011', search_volume: 95000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] },
          taxonomy_updated_at: '2026-12-09T02:00:00Z'
        }];
      }
      if (/SELECT sp\.pin_id, sp\.best_rank AS rank_position/i.test(q)) {
        return [{
          pin_id: '910000000123', rank_position: 2, surfaces: ['active_serp', 'newborn'],
          title: 'Sheet Pan &amp; Chicken', image_url: 'https://i.pinimg.com/736x/11/22/33.jpg',
          domain: 'dinner.example', destination_url: 'https://dinner.example/chicken',
          save_count: 1400, repin_count: 180, daily_save_velocity: 31.5, visual_annotations: ['Sheet Pan Dinner', 'Bento Lunch']
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql: taxSql });
    let outboundCalls = 0;
    try {
      await withMockedGlobalFetch(async () => { outboundCalls++; return okJson({}); }, async () => {
        // Multi-workspace isolation: WS2 gets 404 on WS1 folder 12 across all 3 endpoints
        for (const [m, u] of [['GET', '/api/folders/12/taxonomy'], ['GET', '/api/folders/12/taxonomy/pins?tags=sheet-pan'], ['POST', '/api/folders/12/taxonomy/sync']]) {
          const r404 = await app.inject({ method: m, url: u, headers: H(2), ...(m === 'POST' ? { payload: '{}' } : {}) });
          assert.equal(r404.statusCode, 404, `WS2 must get 404 on ${m} ${u}`);
        }

        // Invalid surface -> 400
        assert.equal((await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=invalid_xyz', headers: H(1) })).statusCode, 400);

        // All 6 surfaces succeed with 0 outbound HTTP
        for (const surf of ['all', 'active_serp', 'vault', 'newborn', 'related', 'keywords_pivots']) {
          const r = await app.inject({ method: 'GET', url: `/api/folders/12/taxonomy?surface=${surf}`, headers: H(1) });
          assert.equal(r.statusCode, 200, `Surface ${surf} failed: ${r.body}`);
          const j = r.json();
          assert.equal(j.surface, surf);
          assert.equal(j.dominant_colors, undefined);
          assert.equal(j.matrix.colors, undefined);
        }

        // Verify SQL includes newborn folder_id IS NULL provenance, related campaign_pin_graph_seeds/candidate_graph_nodes & workspace-anchored velocity
        const allSqlText = capturedSql.map((c) => c.sql).join('\n');
        assert.ok(allSqlText.includes('wnp.folder_id IS NULL'), 'Newborn surface must include folder_id IS NULL provenance matching');
        assert.ok(allSqlText.includes('campaign_pin_graph_seeds') && allSqlText.includes('candidate_graph_nodes'), 'Related surface must query graph seeds + candidates');
        assert.ok(allSqlText.includes('pins_daily_metrics pdm') && allSqlText.includes('sp.anchor_ts'), 'Must compute workspace-anchored 24h velocity');
        assert.ok(allSqlText.includes("'tracked'::text AS surface_name"), 'Tracked search pins must tag surface_name=tracked (never active_serp)');
        assert.ok(allSqlText.includes('COUNT(DISTINCT slug)::int AS cnt'), 'kw_pivot_cnt must deduplicate slugs across UNION');

        // Category tree filter + volume sort + pagination (limit=1, page=2)
        const rSorted = await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&sort=volume&limit=1&page=1', headers: H(1) });
        const jSorted = rSorted.json();
        assert.equal(jSorted.explorer.total, 3);
        assert.equal(jSorted.explorer.rows.length, 1);
        assert.equal(jSorted.explorer.rows[0].slug, 'bento-lunch', 'sort=volume must rank 450,000 above 210,000');
        assert.equal(jSorted.telemetry.taxonomy_refresh_days, 14);
        assert.equal(jSorted.telemetry.effective_taxonomy_refresh_days, 14);
        assert.equal(jSorted.category_trees.length, 2);

        const rTree = await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy?surface=all&tree=Food%20%3E%20Dinner', headers: H(1) });
        assert.equal(rTree.json().explorer.total, 1);
        assert.equal(rTree.json().explorer.rows[0].slug, 'sheet-pan-dinner');

        // Lazy /api/folders/:id/taxonomy/pins inspector
        const rPins = await app.inject({ method: 'GET', url: '/api/folders/12/taxonomy/pins?surface=all&tags=Sheet%20Pan%20Dinner,Bento%20Lunch&mode=all', headers: H(1) });
        assert.equal(rPins.statusCode, 200);
        const jPins = rPins.json();
        assert.equal(jPins.total, 1);
        assert.equal(jPins.pins[0].title, 'Sheet Pan & Chicken');
        assert.equal(jPins.pins[0].has_dossier, true);
        assert.equal(jPins.pins[0].internal_pin_href, '/pin/910000000123?folder_id=12');
      });
      assert.equal(outboundCalls, 0, 'GET /taxonomy & /taxonomy/pins must execute 0 live Pinterest HTTP calls');
    } finally {
      await app.close();
    }

    // UI VM client interaction: surface switch, category tree toggle, pagination & lazy pins fetch
    const uiCalls = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')",
      pathname: '/campaigns/12/taxonomy',
      fetchImpl: async (url) => {
        const u = String(url);
        uiCalls.push(u);
        if (u.includes('/api/folders/12/taxonomy/pins')) {
          return okJson({ success: true, total: 1, pins: [{ pin_id: '910000000123', title: 'Sheet Pan Chicken', save_count: 1400, daily_save_velocity: 31.5, has_dossier: true }] });
        }
        return okJson({
          success: true, folder_id: 12, surface: 'newborn',
          surface_counts: { all: 18, active_serp: 10, vault: 3, newborn: 4, related: 5, keywords_pivots: 6 },
          telemetry: { total_unique_slugs: 120, mapped_count: 90, unmapped_count: 10, pending_count: 20, taxonomy_refresh_days: 14, effective_taxonomy_refresh_days: 14 },
          category_trees: [{ category_tree: 'Food > Dinner', leaf_name: 'Dinner', annotation_count: 12, pin_count: 45, velocity_sum: 120 }],
          explorer: { total: 120, page: 1, limit: 100, rows: [{ slug: 'sheet-pan-dinner', label: 'Sheet Pan Dinner', pin_count: 8, daily_save_velocity: 95.5 }] },
          matrix: {
            last_updated_at: '2026-12-09T03:00:00Z',
            pairs: [{ key: 'pair:a||b', label: 'Bento + Sheet Pan', tags: ['Bento', 'Sheet Pan'], pin_count: 4, daily_save_velocity: 64.5, needsRemotePins: true }],
            triplets: [], bridges: [], modifiers: []
          }
        });
      }
    });
    const vm = rig.appInstance;
    vm.activeFolderId = 12;
    vm.campTaxSetSurface('newborn');
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(uiCalls.some((u) => u.includes('/api/folders/12/taxonomy?surface=newborn')));
    assert.ok(uiCalls.some((u) => u.includes('/api/folders/12/taxonomy/pins?')), 'Selecting remote matrix pattern must lazily fetch /taxonomy/pins');
    assert.equal(vm.sharedMatrixInspectorPins.length, 1);
    vm.campTaxSelectTree('Food > Dinner');
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(uiCalls.some((u) => u.includes('tree=Food+%3E+Dinner') || u.includes('tree=Food%20%3E%20Dinner')));
    vm.campTaxSetPage(2);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(uiCalls.some((u) => u.includes('page=2')));
  });
});

describe('50C. Per-Campaign taxonomy_refresh_days Cadence & Fleet/Direct Sync Endpoints', () => {
  it('persists taxonomy_refresh_days (null|0|7|14|30) + reset_taxonomy_refresh_days and rejects invalid values with 400', async () => {
    let folderMeta = {};
    const cadSql = createMockSql((q, vals) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/UPDATE keyword_folders/i.test(q)) {
        const strip = vals[vals.length - 4] === true;
        const rawPatch = vals[vals.length - 3]?.value ?? vals[vals.length - 3] ?? {};
        const patchObj = typeof rawPatch === 'string' ? JSON.parse(rawPatch) : rawPatch;
        const next = { ...folderMeta };
        if (strip) delete next.taxonomy_refresh_days;
        folderMeta = { ...next, ...patchObj };
        return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: folderMeta, ws_extraction_targets: { taxonomy_refresh_days: 7 } }];
      }
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: folderMeta, ws_extraction_targets: { taxonomy_refresh_days: 7 } }];
      }
      return [];
    });

    const app = makeTestApp({ sql: cadSql });
    try {
      for (const days of [0, 7, 14, 30]) {
        const r = await app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify({ taxonomy_refresh_days: days }) });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.json().folder.taxonomy_refresh_days, days);
        assert.equal(r.json().folder.effective_taxonomy_refresh_days, days);
      }
      const rReset = await app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify({ reset_taxonomy_refresh_days: true }) });
      assert.equal(rReset.statusCode, 200, rReset.body);
      assert.equal(rReset.json().folder.taxonomy_refresh_days, null);
      assert.equal(rReset.json().folder.effective_taxonomy_refresh_days, 7, 'Reset must fall back to workspace default (7)');

      for (const bad of [5, -1, 99, 'daily', true]) {
        const rBad = await app.inject({ method: 'PATCH', url: '/api/folders/12', headers: H(1), payload: JSON.stringify({ taxonomy_refresh_days: bad }) });
        assert.equal(rBad.statusCode, 400, `Invalid taxonomy_refresh_days=${JSON.stringify(bad)} must return 400`);
      }
    } finally {
      await app.close();
    }
  });

  it('routes POST /api/folders/:id/taxonomy/sync & /api/keywords/:id/taxonomy/sync across fleet (202/503 Zero-VPS-Egress) and direct (200/429)', async () => {
    let wsMode = 'fleet';
    const syncSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return TWO_WS;
      if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, execution_mode: wsMode, extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, id: 71, keyword: 'sheet pan dinner', term: 'sheet pan dinner', workspace_id: 1 }];
      return [];
    });

    // 1. Fleet mode WITHOUT token -> 503 FLEET_DISPATCH_UNCONFIGURED (0 outbound Pinterest HTTP)
    const appNoTok = makeTestApp({ sql: syncSql, env: {} });
    let outbound = 0;
    try {
      await withMockedGlobalFetch(async () => { outbound++; return okJson({}); }, async () => {
        for (const url of ['/api/folders/12/taxonomy/sync', '/api/keywords/71/taxonomy/sync']) {
          const r = await appNoTok.inject({ method: 'POST', url, headers: H(1), payload: JSON.stringify({ force_refresh: false }) });
          assert.equal(r.statusCode, 503);
          assert.equal(r.json().error, 'FLEET_DISPATCH_UNCONFIGURED');
        }
      });
      assert.equal(outbound, 0, 'Fleet 503 must perform 0 outbound HTTP calls');
    } finally {
      await appNoTok.close();
    }

    // 2. Fleet mode WITH token -> 202 dispatching taxonomy-harvester.yml (0 Pinterest egress)
    const ghDispatches = [];
    const appFleet = makeTestApp({ sql: syncSql, env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      await withMockedGlobalFetch(async (url, init) => {
        const u = String(url);
        assert.equal(u.includes('pinterest.com'), false, 'Fleet mode must have 0 VPS Pinterest egress');
        ghDispatches.push({ url: u, body: JSON.parse(init.body) });
        return new Response(null, { status: 204 });
      }, async () => {
        const rf = await appFleet.inject({ method: 'POST', url: '/api/folders/12/taxonomy/sync', headers: H(1), payload: JSON.stringify({ force_refresh: true, max_terms: 120 }) });
        assert.deepEqual([rf.statusCode, rf.json().workflow, rf.json().mode], [202, 'taxonomy-harvester.yml', 'campaign_sync']);
        const rk = await appFleet.inject({ method: 'POST', url: '/api/keywords/71/taxonomy/sync', headers: H(1), payload: JSON.stringify({ force_refresh: false }) });
        assert.deepEqual([rk.statusCode, rk.json().workflow, rk.json().mode], [202, 'taxonomy-harvester.yml', 'keyword_sync']);
      });
      assert.equal(ghDispatches.length, 2);
      assert.ok(ghDispatches.every((d) => d.url.includes('taxonomy-harvester.yml/dispatches')));
      assert.deepEqual([ghDispatches[0].body.inputs.folder_id, ghDispatches[0].body.inputs.force_refresh, ghDispatches[1].body.inputs.keyword_id], ['12', 'true', '71']);
    } finally {
      await appFleet.close();
    }

    // 3. Direct mode -> 429 when CB open, 200 when CB closed
    wsMode = 'direct';
    const appDirect = makeTestApp({ sql: syncSql, env: {} });
    try {
      resetPinterestCircuitBreaker();
      await tripPinterestCircuitBreaker({}, 'test_rl', 60, 'www');
      const r429f = await appDirect.inject({ method: 'POST', url: '/api/folders/12/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct' }) });
      const r429k = await appDirect.inject({ method: 'POST', url: '/api/keywords/71/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct' }) });
      assert.deepEqual([r429f.statusCode, r429k.statusCode], [429, 429]);

      resetPinterestCircuitBreaker();
      await withMockedGlobalFetch(
        async () => okJson({ resource_response: { data: { id: '9010', name: 'Sheet Pan Dinner', internal_search_count: 180000, seo_breadcrumbs: [{ name: 'Food' }] } } }),
        async () => {
          const r200f = await appDirect.inject({ method: 'POST', url: '/api/folders/12/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct', max_terms: 5 }) });
          assert.deepEqual([r200f.statusCode, r200f.json().execution_mode], [200, 'direct']);
          const r200k = await appDirect.inject({ method: 'POST', url: '/api/keywords/71/taxonomy/sync', headers: H(1), payload: JSON.stringify({ execution_mode: 'direct', max_terms: 5 }) });
          assert.deepEqual([r200k.statusCode, r200k.json().execution_mode], [200, 'direct']);
        }
      );
    } finally {
      resetPinterestCircuitBreaker();
      await appDirect.close();
    }
  });

  it('deduplicates overlapping keywords_pivots slugs, badges tracked pins, rethrows 42P01, and defaults taxonomy refresh to 7d', async () => {
    const dedupSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ extraction_targets: { taxonomy_refresh_days: 7 } }];
      if (/AS active_serp_count/i.test(q)) return [{ all_count: 3, active_serp_count: 2, vault_count: 0, newborn_count: 0, related_count: 0, keywords_pivots_count: 2 }];
      if (/FROM keyword_folder_items kfi JOIN tracked_keywords tk/i.test(q)) return [{ keyword_id: 71, term: 'easy sheet pan dinner', slug: 'easy-sheet-pan-dinner', search_volume: null, interest_id: null }];
      if (/FROM keyword_expansions ke/i.test(q)) {
        return [
          { id: 91, term: 'easy sheet pan dinner', display_label: 'Easy Sheet Pan Dinner', source_type: 'ideas_pivot', slug: 'easy-sheet-pan-dinner', search_volume: 180000, interest_id: '9010', idea_url: 'https://www.pinterest.com/ideas/easy-sheet-pan-dinner/9010/' },
          { id: 92, term: 'healthy sheet pan', display_label: 'Healthy Sheet Pan', source_type: 'ideas_pivot', slug: 'healthy-sheet-pan', search_volume: null, interest_id: null },
          { id: 93, term: 'healthy sheet pan', display_label: 'Healthy Sheet Pan', source_type: 'seo_related_interest', slug: 'healthy-sheet-pan', search_volume: 95000, interest_id: '9011', idea_url: 'https://www.pinterest.com/ideas/healthy-sheet-pan/9011/' }
        ];
      }
      if (/SELECT sp\.pin_id, sp\.best_rank AS rank_position/i.test(q)) return [{ pin_id: '910000000777', rank_position: null, surfaces: ['tracked'], title: 'Tracked Pin', save_count: 200, daily_save_velocity: 10, visual_annotations: ['Dinner'] }];
      return [];
    });

    const kp = await getCampaignTaxonomyIntelligence(dedupSql, 12, { workspaceId: 1, surface: 'keywords_pivots' });
    assert.deepEqual([kp.explorer.total, kp.surface_counts.keywords_pivots], [2, 2]);
    const kwRow = kp.explorer.rows.find((r) => r.slug === 'easy-sheet-pan-dinner');
    const expRow = kp.explorer.rows.find((r) => r.slug === 'healthy-sheet-pan');
    assert.deepEqual([kwRow.key, kwRow.source_type, kwRow.is_tracked_keyword, kwRow.search_volume, kwRow.interest_id], ['kwp:easy-sheet-pan-dinner', 'tracked_keyword', true, 180000, '9010']);
    assert.deepEqual([expRow.key, expRow.search_volume, expRow.interest_id], ['kwp:healthy-sheet-pan', 95000, '9011']);
    assert.equal((await getCampaignTaxonomyPins(dedupSql, 12, { workspaceId: 1, surface: 'all', tags: ['Dinner'] })).pins[0].surface_badge, 'Tracked');

    const pg42Sql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Dinner Ops', metadata: {} }];
      if (/INSERT INTO keyword_folders/i.test(q)) return [{ id: 13, workspace_id: 1, name: 'New Camp', metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) throw Object.assign(new Error('missing workspace_settings'), { code: '42P01' });
      return [];
    });
    await assert.rejects(() => getCampaignTaxonomyIntelligence(pg42Sql, 12, { workspaceId: 1 }), { code: '42P01' });
    await assert.rejects(() => createFolder(pg42Sql, { name: 'New Camp', workspaceId: 1, newborn_crawl_enabled: false }), { code: '42P01' });

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code, studioCode: getClientJsAsset('folders').code,
      factoryExpr: "foldersApp('12', 'taxonomy')", pathname: '/campaigns/12/taxonomy',
      fetchImpl: async () => okJson({ settings: { extraction_targets: { taxonomy_refresh_days: 14 } } })
    });
    const vm = rig.appInstance;
    assert.deepEqual([vm.workspaceSettingsDefaults.default_taxonomy_refresh_days, vm.campTaxTelemetry.effective_taxonomy_refresh_days, vm.getEffectiveTaxonomyRefreshDays(), vm.formatTaxonomyRefreshLabel(null), vm.formatTaxonomyRefreshLabel(0)], [7, 7, 7, 'Every 7d', 'Manual']);
    await vm.fetchWorkspaceSettingsDefaults();
    assert.equal(vm.workspaceSettingsDefaults.default_taxonomy_refresh_days, 14);
  });
});
