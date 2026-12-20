/**
 * tests/130-redteam-regression-guards.test.mjs
 *
 * Behavioral regression suite locking all 6 Red-Team Audit (#31) closures (`<= 490 NL`, 0 node:fs):
 * 1. `GET /api/newborn/clusters/:id/keywords?fields=keywords_only&limit=500` returns >50 keywords (up to 500)
 *    while full mode still clamps strictly to `50`.
 * 2. `formatIntakeWireResponse` with 500x160-char keywords stays `< 65 KiB` while preserving
 *    `keywords.length > 0`, `keywords_truncated: true`, and `serp_results` fleet receipt intact.
 * 3. Mode C `dispatchFolderPinPartitionMode` honors `P1-6` `expCfg.eligibleRows` (never inflates with
 *    all cluster members in `candidateTargets`).
 * 4. `executeDirectIntakeExpansion` rethrows fatal PG SQLSTATE `42703` across typeahead, interest,
 *    and trends DB writes instead of swallowing into `expansionSummary.errors`.
 * 5. Discover Alpine VM `_postClusterEnrich` (`Page VPS Now` / `retryClusterVolume`) refetches the
 *    active server page beyond top-50 so enriched low-volume/unmapped rows flip off `Pending`.
 * 6. `POST /api/keywords/expansions/route` accepts `create_folder`-only payloads without `400 CAMPAIGN_REQUIRED`
 *    and evicts `workspacesListCache` cleanly.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatIntakeWireResponse } from '../src/modules/keywords/intake-wire.mjs';
import { executeDirectIntakeExpansion } from '../src/modules/keywords/intake-direct-expansion.mjs';
import { dispatchFolderPinPartitionMode } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { measureUtf8JsonBytes, WIRE_BUDGET_BYTES } from '../src/lib/wire-budget.mjs';
import { workspacesListCache, invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const H1 = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };

describe('130. Red-Team Audit #31 Regression Guards (Findings #1-#6)', () => {
  it('1. GET /api/newborn/clusters/:id/keywords?fields=keywords_only&limit=500 returns >50 up to 500 while full mode clamps to 50', async () => {
    const seenLimits = [];
    const totalRows = 120;
    const allTerms = Array.from({ length: totalRows }, (_, i) => `autumn ceramic mug ${String(i + 1).padStart(3, '0')}`);

    const sql = createMockSql((q, vals) => {
      if (/FROM newborn_keyword_clusters/i.test(q)) {
        return [{ id: 55, workspace_id: 1, seed_keyword: 'autumn ceramic mug', country: 'US' }];
      }
      if (/COUNT\(\*\)::int AS total/i.test(q)) {
        return [{
          total: totalRows, enriched: totalRows, failed: 0,
          trends_count: 40, typeahead_count: 80, idea_page_count: 0, search_bubbles_count: 0, verified_taxonomy_count: 40,
          last_enriched_at: '2026-12-20T00:00:00.000Z'
        }];
      }
      if (/FROM newborn_cluster_keywords nck/i.test(q)) {
        const limitVal = Number(vals[vals.length - 2]);
        const offsetVal = Number(vals[vals.length - 1]);
        seenLimits.push(limitVal);
        return allTerms.slice(offsetVal, offsetVal + limitVal).map((kw) => ({
          normalized_keyword: kw,
          keyword: kw,
          slug: kw.replace(/\s+/g, '-'),
          sources: ['typeahead'],
          sort_score: 50,
          metadata: { volume: 12000, volume_enriched: true },
          filtered_total: totalRows
        }));
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const r500 = await app.inject({ method: 'GET', url: '/api/newborn/clusters/55/keywords?fields=keywords_only&limit=500', headers: H1 });
      assert.equal(r500.statusCode, 200, r500.body);
      const b500 = r500.json();
      assert.equal(b500.fields, 'keywords_only');
      assert.equal(b500.limit, 500);
      assert.equal(b500.keywords.length, 120, 'keywords_only must NOT be hard-clamped to 50');

      const rDefault = await app.inject({ method: 'GET', url: '/api/newborn/clusters/55/keywords?fields=keywords_only', headers: H1 });
      assert.equal(rDefault.statusCode, 200);
      assert.deepEqual([rDefault.json().limit, rDefault.json().keywords.length], [500, 120]);

      const rOver = await app.inject({ method: 'GET', url: '/api/newborn/clusters/55/keywords?fields=keywords_only&limit=999', headers: H1 });
      assert.equal(rOver.statusCode, 200);
      assert.equal(rOver.json().limit, 500);

      const rFull = await app.inject({ method: 'GET', url: '/api/newborn/clusters/55/keywords?limit=500', headers: H1 });
      assert.equal(rFull.statusCode, 200);
      assert.equal(rFull.json().limit, 50, 'Full mode must remain strictly clamped to 50');
      assert.ok(rFull.json().keywords.length <= 50);
      assert.deepEqual(seenLimits, [500, 500, 500, 50]);
    } finally {
      await app.close();
    }
  });

  it('2. formatIntakeWireResponse stays <65 KiB at 500x160-char keywords without wiping keywords or serp_results fleet receipts', () => {
    const longKeywords = Array.from({ length: 500 }, (_, i) => {
      const term = `vintage stoneware botanical vase centerpiece ${String(i + 1).padStart(3, '0')} ${'x'.repeat(108)}`;
      return { id: i + 1, keyword: term, canonical_keyword: term.replace(/\s+/g, '-'), category: 'Home', target_pin_count: 25 };
    });
    const fleetReceipt = {
      dispatched: true,
      execution_mode: 'fleet',
      workflow: 'keyword-intelligence-velocity.yml',
      keywords: longKeywords.map((k) => k.keyword),
      message: 'Queued 500 keyword(s) on GitHub Fleet'
    };

    const wire = formatIntakeWireResponse({
      success: true,
      workspace_id: 1,
      folder_id: 10,
      keywords: longKeywords,
      serp_results: [fleetReceipt],
      expansions_summary: { enabled: true, execution_mode: 'fleet', errors: [] }
    }, { registeredKeywords: longKeywords });

    const bytes = measureUtf8JsonBytes(wire);
    assert.ok(bytes < WIRE_BUDGET_BYTES, `Expected wire payload < ${WIRE_BUDGET_BYTES} B, got ${bytes} B`);
    assert.ok(wire.keywords.length > 100, `Mismatched serp_results/errors lengths must not wipe keywords[] (got ${wire.keywords.length})`);
    assert.equal(wire.keywords_count, 500);
    assert.equal(wire.keywords_truncated, true);
    assert.equal(wire.serp_results.length, 1, 'Fleet serp_results receipt must NOT be wiped to []');
    assert.equal(wire.serp_results[0].dispatched, true);
    assert.equal(wire.serp_results[0].keywords_count, 500);
    assert.equal(wire.registeredKeywords.length, 500);
  });

  it('3. Mode C dispatchFolderPinPartitionMode honors P1-6 expCfg.eligibleRows rather than full candidateTargets', async () => {
    const batchEntry = {
      run_expansion: true,
      skip_expansion_keywords: ['cluster kw one', 'cluster kw two', 'cluster kw three', 'cluster kw four'],
      country: 'US'
    };
    const wkMeta = { intake_batches: { 'batch-p16-modec': batchEntry } };
    const mixedBatchRows = [
      { id: 1, keyword: 'cluster kw one', effective_serp_top_n: 25, wk_metadata: wkMeta },
      { id: 2, keyword: 'cluster kw two', effective_serp_top_n: 25, wk_metadata: wkMeta },
      { id: 3, keyword: 'cluster kw three', effective_serp_top_n: 25, wk_metadata: wkMeta },
      { id: 4, keyword: 'cluster kw four', effective_serp_top_n: 25, wk_metadata: wkMeta },
      { id: 5, keyword: 'manual external kw', effective_serp_top_n: 25, wk_metadata: wkMeta }
    ];

    const sql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ id: 14, name: 'Mixed Camp', workspace_id: 1, serp_top_n: 25, workspace_default_serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: false, metadata: {} }];
      }
      return [];
    });

    let capturedBuildArgs = null;
    const res = await dispatchFolderPinPartitionMode(sql, {
      rawFolderId: '14',
      workspaceId: 1,
      intakeBatchId: 'batch-p16-modec',
      runExpansionEnabled: true,
      enableSerpHarvest: false,
      envHarvest: 'false',
      globalFallbackSerpPins: 25,
      explicitEnvSerpPins: null,
      maxSerpPins: 25,
      maxCatalogInspect: 0,
      envCatalogInspect: '',
      isSweepAll: false,
      ciRedact: false,
      commaKeywords: [],
      stepSummaryPath: null,
      env: {},
      emitEmptyOutputs: async () => {},
      ensureKeywordRow: async () => null,
      fetchIntakeBatchKeywordsForDispatch: async () => ({
        batchRows: mixedBatchRows,
        serpTargetRows: [],
        velocityTargetRows: []
      }),
      buildBoundedShardedTasks: (args) => {
        capturedBuildArgs = args;
        return [{ shard: 0, expansion_count: args.expansionRows.length }];
      }
    });

    assert.equal(res.earlyResult, null);
    assert.equal(res.expansionSummary?.target_count, 1, 'Mode C must count only expCfg.eligibleRows (1), not all 5 candidateTargets');
    assert.deepEqual(capturedBuildArgs?.expansionRows.map((r) => r.keyword), ['manual external kw']);
    assert.equal(capturedBuildArgs?.itemCount, 1);
  });

  it('4. executeDirectIntakeExpansion rethrows fatal PG SQLSTATE 42703 across typeahead, interest, and trends branches', async () => {
    const fatalErr = () => Object.assign(new Error('column missing'), { code: '42703' });
    const fatalSql = createMockSql(() => { throw fatalErr(); });

    await withMockedGlobalFetch(async (url) => {
      const u = String(url);
      if (u.includes('AdvancedTypeaheadResource')) {
        return okJson({ resource_response: { data: { items: [{ label: 'boho linen curtain' }] } } });
      }
      if (u.includes('trends.pinterest.com/metrics/')) {
        return okJson({ 'rt42703 trends kw': { growth_rates: { weekly: 0.1 } } });
      }
      if (u.includes('trends.pinterest.com')) {
        return okJson({ trends: [{ term: 'rt42703 trends kw', weekly_change: 15 }] });
      }
      return new Response('<html><title>RT42703 Interest</title><script id="__PWS_INITIAL_PROPS__" type="application/json">{"initialReduxState":{"resources":{"InterestResource":{"k":{"data":{"id":"987654","name":"RT42703","related_interests":[{"id":"987655","name":"Linen Shade","url":"/ideas/linen-shade/987655/"}]}}}}}}</script></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }, async () => {
      for (const [branch, kw, flags] of [
        ['typeahead', 'rt42703 typeahead kw', { typeahead: true, interest: false, trends: false }],
        ['interest', 'rt42703 interest kw', { typeahead: false, interest: true, trends: false }],
        ['trends', 'rt42703 trends kw', { typeahead: false, interest: false, trends: true }]
      ]) {
        await assert.rejects(
          () => executeDirectIntakeExpansion(fatalSql, {
            runExpansion: true,
            useFleetDispatch: false,
            expansionBlockedByFolder: false,
            registeredKeywords: [{ id: 1, keyword: kw }],
            wid: 1,
            folderId: 10,
            sourceClusterId: null,
            safeCountry: 'US',
            options: { run_expansion: flags, force: true }
          }),
          (err) => err?.code === '42703',
          `Fatal PG 42703 must propagate from ${branch} direct expansion`
        );
      }
    });
  });

  it('5. Discover Alpine VM _postClusterEnrich refetches active server page beyond top-50 after Page VPS Now & single retry', async () => {
    const requests = [];
    let page6Rows = Array.from({ length: 10 }, (_, i) => ({
      keyword: `kw-${51 + i}`,
      sources: ['typeahead'],
      volume: null,
      volume_enriched: false,
      volume_error: false,
      cluster_score: 10 - i * 0.1
    }));
    const top50Rows = Array.from({ length: 50 }, (_, i) => ({
      keyword: `kw-${1 + i}`,
      sources: ['trends'],
      volume: 50000 - i * 100,
      volume_enriched: true,
      has_taxonomy: true,
      cluster_score: 90 - i * 0.5
    }));

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: "newbornStudioApp('', 'cluster')",
      pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        requests.push({ url: u, method, body });

        if (u === '/api/newborn/cluster/enrich' && method === 'POST') {
          const targets = new Set((body?.retry_keywords || []).map((k) => String(k).toLowerCase()));
          page6Rows = page6Rows.map((row) => (
            targets.has(row.keyword) ? { ...row, volume: null, volume_enriched: true, volume_error: false } : row
          ));
          return okJson({
            success: true,
            cluster: { id: 88, seed_keyword: 'ceramic', keyword_count: 60, enriched_count: 60, remaining_unenriched_count: 0, keywords: top50Rows }
          });
        }
        if (u.startsWith('/api/newborn/clusters/88/keywords') && method === 'GET') {
          return okJson({
            success: true,
            cluster_id: 88,
            page: 6,
            limit: 10,
            total: 60,
            total_pages: 6,
            has_more: false,
            keywords: page6Rows,
            counts: { total: 60, enriched: 60, failed: 0, remaining: 0 }
          });
        }
        return okJson({ success: true });
      }
    });

    const vm = rig.appInstance;
    vm.clusterPageSize = 10;
    vm.clusterPage = 6;
    vm._setActiveCluster({
      id: 88,
      seed_keyword: 'ceramic',
      keyword_count: 60,
      enriched_count: 50,
      remaining_unenriched_count: 10,
      keywords: page6Rows
    }, { serverMode: true });

    await vm.enrichCurrentClusterPageVolumes('direct');
    const page6Fetches1 = requests.filter((r) => r.method === 'GET' && r.url.includes('/api/newborn/clusters/88/keywords') && r.url.includes('page=6'));
    assert.equal(page6Fetches1.length, 1, 'Page VPS Now in server mode must refetch active page 6 beyond top-50');
    assert.equal(vm.activeCluster.keywords.every((k) => k.volume_enriched === true), true, 'Unmapped enriched page-6 rows must flip off Pending');

    // Single-row retry on page 6 (kw-55 absent from top-50 enrich payload) must also refetch page 6
    page6Rows = page6Rows.map((r) => (r.keyword === 'kw-55' ? { ...r, volume_enriched: false, volume_error: true } : r));
    vm.activeCluster.keywords = [...page6Rows];
    await vm.retryClusterVolume('kw-55');
    const page6Fetches2 = requests.filter((r) => r.method === 'GET' && r.url.includes('/api/newborn/clusters/88/keywords') && r.url.includes('page=6'));
    assert.equal(page6Fetches2.length, 2, 'retryClusterVolume beyond top-50 must refetch active page 6');
    assert.equal(vm.activeCluster.keywords.find((k) => k.keyword === 'kw-55')?.volume_enriched, true);
  });

  it('6. POST /api/keywords/expansions/route accepts create_folder-only payload and evicts workspacesListCache', async () => {
    invalidateWorkspaceCaches(null);
    workspacesListCache.set('workspaces:list:all', [{ id: 1, name: 'WS1', campaign_count: 1 }]);

    let insertedFolderName = null;
    const sql = createMockSql((q, vals) => {
      if (/FROM keyword_expansions/i.test(q)) {
        return [{ id: 501, workspace_id: 1, seed_term: 'linen', expanded_term: 'linen table runner', routing_status: 'new', metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 1, execution_mode: 'fleet', default_serp_top_n: 25, extraction_targets: {}, pin_graph_rules: {} }];
      }
      if (/FROM keyword_folders/i.test(q) && /LOWER\(BTRIM\(name\)\)/i.test(q)) return [];
      if (/INSERT INTO keyword_folders/i.test(q)) {
        insertedFolderName = vals[0];
        return [{ id: 77, name: vals[0], workspace_id: 1, serp_top_n: 30, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 901, keyword: 'linen table runner', canonical_keyword: 'linen-table-runner' }];
      if (/FROM tracked_keywords/i.test(q)) return [{ id: 901, keyword: 'linen table runner', canonical_keyword: 'linen-table-runner' }];
      if (/UPDATE keyword_expansions/i.test(q)) return [{ id: 501, routing_status: 'tracked_keyword' }];
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/keywords/expansions/route',
        headers: H1,
        payload: JSON.stringify({
          expansion_ids: [501],
          routing_status: 'tracked_keyword',
          create_folder: { name: 'Autumn Ideas', serp_top_n: 30 },
          run_serp: false,
          run_newborn: false,
          run_expansion: false
        })
      });
      assert.equal(res.statusCode, 200, `Expected 200 on create_folder-only payload, got ${res.statusCode}: ${res.body}`);
      assert.equal(insertedFolderName, 'Autumn Ideas');
      assert.equal(res.json().intake?.folder_id, 77);
      assert.equal(workspacesListCache.get('workspaces:list:all'), undefined, 'create_folder-only route must evict workspacesListCache');
    } finally {
      await app.close();
    }
  });
});
