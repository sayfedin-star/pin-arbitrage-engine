/**
 * tests/131-redteam-prepush-closures.test.mjs
 *
 * Behavioral regression suite locking all 9 Pre-Push Red-Team Audit closures
 * (`P1-1..P1-5` + `P2-1..P2-4`, `<= 490 NL`, 0 `node:fs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatIntakeWireResponse, formatExpansionRouteWireResponse } from '../src/modules/keywords/intake-wire.mjs';
import { projectWireNewbornRun } from '../src/modules/newborn/run-queue-wire.mjs';
import { getNewbornOverview } from '../src/modules/newborn/queries.mjs';
import { triggerDueNewbornRehunts } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { routeExpansionsViaIntake } from '../src/modules/keywords/expansion-engine-helpers.mjs';
import { fetchKeywordRelatedInterestsWith, clearRelatedInterestsCache } from '../src/modules/keywords/trends-related-interests.mjs';
import { sanitizeWireMetadata } from '../src/domain/wire-sanitizer.mjs';
import { extractPinAnnotationsDetailed } from '../src/modules/newborn/surface-normalizers-helpers.mjs';
import { extractAnnotations, extractIdeaIdFromUrl } from '../src/core/pinterest/pin-formatter-annotations.mjs';
import { resolveDomainRowTaxonomySummary } from '../src/modules/keywords/campaign-taxonomy-helpers.mjs';
import { buildTaxonomyEntrySummary } from '../src/modules/keywords/taxonomy-sql-shared.mjs';
import { shouldExpandKeywordRow, resolveStage0ExpansionConfig, fetchIntakeCapsuleModeByKeywordId } from '../scripts/lib/keyword-fleet-dispatch-config.mjs';
import { measureUtf8JsonBytes, WIRE_BUDGET_BYTES } from '../src/lib/wire-budget.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getNewbornSettingsAndModalsHtml } from '../src/ui/newborn/newborn-settings-and-modals.mjs';
import { createMockSql, okJson } from './helpers/mock-harness.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

function makeRealisticKeywords500() {
  return Array.from({ length: 500 }, (_, i) => {
    const keyword = `easy high protein meal prep ideas for weight loss ${String(i + 1).padStart(4, '0')}`;
    return { id: i + 1, keyword, canonical_keyword: keyword.replace(/\s+/g, '-'), category: 'Food', target_pin_count: 25 };
  });
}

describe('131. Pre-Push Red-Team Audit Closures (P1-1..P1-5 & P2-1..P2-4)', () => {
  it('P1-1: 500x55ch direct & fleet intake, folders/:id/items, and expansions/route stay strictly < 65 KiB', () => {
    const kw500 = makeRealisticKeywords500();
    const kwIds = kw500.map((k) => k.id);
    const directCandidates100 = Array.from({ length: 100 }, (_, i) => ({
      pin_id: String(100000000000000000n + BigInt(i)),
      title: `High Protein Meal Prep Bowl Recipe #${i + 1} With Avocado And Quinoa`,
      domain: `mealprepblog${i}.com`,
      destination_url: `https://mealprepblog${i}.com/recipes/bowl-${i}`,
      repin_count: 2500 + i,
      save_count: 900 + i,
      visual_annotations: ['meal prep', 'high protein', 'weight loss']
    }));
    const directNewbornRun = {
      ok: true, status: 'completed', run_id: 901, run_type: 'discovery', cookie_mode: 'guest_zero_cookie',
      surfaces_executed: ['pin_serp_capsules', 'ideas_feeds', 'fresh_boards'],
      funnel: { scrolled_pins: 1200, matched_repins: 160, hydrated_pins: 120, verified_winners: 100 },
      stats: { candidates_discovered: 1200, candidates_qualified: 100, golden_pins_count: 35 },
      idea_page: { related_interests: Array.from({ length: 80 }, (_, i) => ({ name: `rel ${i}`, id: String(900000 + i) })) },
      surface_diagnostics: { pin_serp_capsules: { notes: 'diag '.repeat(500) } },
      router_telemetry: { latencies: Array.from({ length: 100 }, () => 120) },
      trends: Array.from({ length: 40 }, (_, i) => ({ term: `trend ${i}`, growth: 180 })),
      fresh_boards: Array.from({ length: 30 }, (_, i) => ({ id: String(800000 + i), name: `Board ${i}` })),
      candidates: directCandidates100,
      crossover_matrix: Array.from({ length: 30 }, (_, i) => ({ tag: `tag ${i}`, score: 88 }))
    };
    const directSerp500 = kw500.map((k) => ({
      keyword_id: k.id, keyword: k.keyword, success: true, mode: 'guest_only', crawled_pins: 25,
      top_pin: { pin_id: '123456789012345678', title: 'Top pin '.repeat(12) },
      summary: { total: 25, guest_resolved: 25 }
    }));

    const intakeDirect = formatIntakeWireResponse({
      success: true, workspace_id: 1, folder_id: 10, execution_mode: 'direct',
      keywords: kw500, serp_results: directSerp500, newborn_run: directNewbornRun,
      expansions_summary: { enabled: true, errors: Array.from({ length: 25 }, (_, i) => `err-${i}: ${'x'.repeat(200)}`) }
    }, { registeredKeywords: kw500 });
    const foldersDirect = formatIntakeWireResponse(intakeDirect, {
      registeredKeywords: intakeDirect.registeredKeywords,
      extraFields: { success: true, keyword_ids: kwIds, added: kwIds.length, added_count: kwIds.length }
    });
    const routeDirect = formatExpansionRouteWireResponse({
      success: true, routing_status: 'tracked_keyword', updated_count: 500, folder_id: 10,
      tracked_keyword_ids: kwIds, intake: intakeDirect
    });
    const intakeFleet = formatIntakeWireResponse({
      success: true, workspace_id: 1, folder_id: 10, execution_mode: 'fleet', keywords: kw500,
      serp_results: [{ dispatched: true, execution_mode: 'fleet', workflow: 'keyword-intelligence-velocity.yml', keywords: kw500.map((k) => k.keyword) }],
      newborn_run: { queued: true, run_id: 902, run: { id: 902, status: 'queued', seed_queries: kw500.map((k) => k.keyword) } }
    }, { registeredKeywords: kw500 });
    const routeFleet = formatExpansionRouteWireResponse({
      success: true, routing_status: 'tracked_keyword', updated_count: 500, folder_id: 10,
      tracked_keyword_ids: kwIds, intake: intakeFleet
    });

    for (const [label, payload] of [
      ['intakeDirect', intakeDirect], ['foldersDirect', foldersDirect], ['routeDirect', routeDirect],
      ['intakeFleet', intakeFleet], ['routeFleet', routeFleet]
    ]) {
      const bytes = measureUtf8JsonBytes(payload);
      assert.ok(bytes < WIRE_BUDGET_BYTES, `${label} exceeded 65 KiB: ${bytes} B`);
    }
    assert.equal(intakeDirect.newborn_run.candidates, undefined, 'Direct newborn_run must strip raw candidates[]');
    assert.equal(intakeDirect.newborn_run.candidates_count, 100);
    assert.equal(foldersDirect.added_count, 500, 'folders/:id/items must report exact pre-trim added_count');
    assert.equal(foldersDirect.registeredKeywords.length, 500);
    assert.equal(intakeFleet.serp_results[0].keywords_count, 500);
  });

  it('P1-2: getNewbornOverview({ includeHighlights: true }) with 12 bloated 500-kw runs stays < 65 KiB', async () => {
    const kw500 = makeRealisticKeywords500().map((k) => k.keyword);
    const recentRuns12 = Array.from({ length: 12 }, (_, i) => ({
      id: 200 + i, workspace_id: 1, status: 'completed', seed_queries: kw500, selected_keywords: kw500,
      telemetry: {
        idea_page: { related_interests: Array.from({ length: 60 }, (_, j) => ({ name: `idea term ${j} `.repeat(3), id: String(920000 + j) })) },
        surface_diagnostics: { blob: 'S'.repeat(6000) }
      }
    }));

    const sql = createMockSql((q) => {
      if (/FROM newborn_runs/i.test(q)) return recentRuns12;
      if (/total_candidates/i.test(q)) return [{ total_candidates: 250, golden_pins_count: 40 }];
      if (/MIN\(newborn_next_hunt_at\)/i.test(q)) return [{ next_rehunt_at: new Date().toISOString() }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_newborn_cadence_days: 10 }];
      return [];
    });

    const overview = await getNewbornOverview(sql, {}, { workspaceId: 1, includeHighlights: true });
    const bytes = measureUtf8JsonBytes(overview);
    assert.ok(bytes < WIRE_BUDGET_BYTES, `getNewbornOverview(includeHighlights=true) exceeded 65 KiB: ${bytes} B`);
    assert.ok(Array.isArray(overview.recent_runs) && overview.recent_runs.length > 0);
  });

  it('P1-3: triggerDueNewbornRehunts propagates fatal PG SQLSTATEs out of per-folder catch block', async () => {
    for (const sqlState of ['42P01', '23505', '22P02']) {
      const sql = createMockSql((q) => {
        if (/UPDATE newborn_runs/i.test(q)) return [];
        if (/FROM keyword_folders kf/i.test(q)) {
          return [{
            folder_id: 11, workspace_id: 1, folder_name: 'Autumn Decor',
            newborn_crawl_enabled: true, newborn_cadence_days: 10, metadata: {}, due_keywords: ['autumn decor']
          }];
        }
        if (/FROM keyword_folders\b/i.test(q)) {
          return [{ id: 11, name: 'Autumn Decor', workspace_id: 1, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }];
        }
        if (/FROM workspace_settings/i.test(q)) {
          return [{ workspace_id: 1, guest_only_discovery: true, extraction_targets: { search: { enabled: true } } }];
        }
        if (/INSERT INTO newborn_runs/i.test(q) || /UPDATE keyword_folders/i.test(q)) {
          throw Object.assign(new Error(`simulated fatal PG ${sqlState}`), { code: sqlState });
        }
        return [];
      });

      await assert.rejects(
        () => triggerDueNewbornRehunts(sql, { workspaceId: 1, env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' } }),
        (err) => err?.code === sqlState,
        `Expected fatal PG SQLSTATE ${sqlState} to propagate instead of being swallowed`
      );
    }
  });

  it('P1-4: routeExpansionsViaIntake resolves tracked_keyword_id strictly by exact lowercase (no kwBySlug hijack)', async () => {
    let capturedRowUpdates = null;
    const sql = createMockSql((q, vals) => {
      if (/UPDATE keyword_expansions/i.test(q)) {
        const param = vals.find((v) => v && typeof v === 'object' && Array.isArray(v.value));
        const rawJson = vals.find((v) => typeof v === 'string' && v.trim().startsWith('['));
        capturedRowUpdates = param ? param.value : (rawJson ? JSON.parse(rawJson) : vals.find((v) => Array.isArray(v)));
        return [{ id: 1, tracked_keyword_id: 101 }, { id: 2, tracked_keyword_id: null }];
      }
      return [];
    });

    await routeExpansionsViaIntake(sql, {
      wid: 1, status: 'tracked_keyword', fid: 5, cleanNewFolderName: null, kwId: null,
      ownedRows: [{ id: 1, expanded_term: 'c++', country: 'US' }, { id: 2, expanded_term: 'c#', country: 'US' }],
      env: {}, ctx: null, intakeOptions: {},
      runKeywordIntakeFn: async () => ({
        folder_id: 5,
        registeredKeywords: [{ id: 101, keyword: 'c++', canonical_keyword: 'c' }],
        keywords: [{ id: 101, keyword: 'c++', canonical_keyword: 'c' }]
      })
    });

    assert.ok(Array.isArray(capturedRowUpdates), 'Expected jsonb_to_recordset rowUpdates payload');
    assert.equal(capturedRowUpdates.find((r) => r.id === 1)?.tracked_keyword_id, 101);
    assert.equal(capturedRowUpdates.find((r) => r.id === 2)?.tracked_keyword_id, null, 'Slug-colliding "c#" must NOT hijack "c++" ID 101');
  });

  it('P1-5: Basket modal Existing(40) -> Create New resets serpTopN to workspace default (25) with zero leak', async () => {
    const modalsHtml = getNewbornSettingsAndModalsHtml();
    assert.ok(modalsHtml.includes("setBasketCampaignMode('new')"));
    assert.ok(modalsHtml.includes("setBasketCampaignMode('existing')"));

    const submittedPayloads = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: "newbornStudioApp('', 'cluster')",
      pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        if (String(url) === '/api/keywords/intake' && String(opts.method || '').toUpperCase() === 'POST') {
          submittedPayloads.push(JSON.parse(opts.body));
          return okJson({ success: true, folder_id: 99, folder_created: true, keywords_count: 2 });
        }
        return okJson({ success: true, folders: [{ id: 7, name: 'High Depth', serp_top_n: 40 }] });
      }
    });

    const vm = rig.appInstance;
    vm.workspaceSettings = { default_serp_top_n: 25, execution_mode: 'fleet', extraction_targets: { search: { enabled: true } } };
    vm.foldersList = [{ id: 7, name: 'High Depth', serp_top_n: 40 }];
    vm._openCampaignModalForKeywords(['ceramic mug', 'ceramic vase']);
    assert.equal(vm.basketCampaignForm.mode, 'existing');
    assert.equal(vm.basketCampaignForm.serpTopN, 40);

    vm.setBasketCampaignMode('new');
    assert.equal(vm.basketCampaignForm.mode, 'new');
    assert.equal(vm.basketCampaignForm.serpTopN, 25, 'Switching to Create New must reset serpTopN to workspace default 25');

    vm.basketCampaignForm.newName = 'Fresh Inherited Campaign';
    await vm.submitBasketToCampaign();
    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0].create_folder, { name: 'Fresh Inherited Campaign', serp_top_n: null });
    assert.equal(submittedPayloads[0].serp_top_n, undefined, 'Must NOT leak prior existing campaign serp_top_n onto intake');

    vm.setBasketCampaignMode('existing');
    assert.equal(vm.basketCampaignForm.serpTopN, 40, 'Switching back to Existing must restore folder serp_top_n 40');
  });

  it('P2-1: projectWireNewbornRun reserves wrapper headroom so GET /runs/:id and POST /discover stay < 65 KiB', () => {
    const razorRun = { id: 1, workspace_id: 1, status: 'completed', seed_queries: ['linen curtains'], telemetry: { note: 'A'.repeat(64300) } };
    const overRun = { id: 2, workspace_id: 1, status: 'completed', seed_queries: ['linen curtains'], telemetry: { note: 'B'.repeat(65400) } };
    const envelopes = [
      { success: true, run: projectWireNewbornRun(razorRun) },
      { success: true, run: projectWireNewbornRun(overRun) },
      {
        success: true, estimated_pins: 25000, related_pins_status: { enabled: true, engine_mode: 'seo_pure' },
        preflight_warnings: ['Surface home_feed requires an authenticated session and was skipped in Pure Guest mode.'],
        stripped_surfaces: ['home_feed'], cluster_id: 12, selected_keywords_count: 500,
        queued: true, run_id: 1, run: projectWireNewbornRun(razorRun)
      }
    ];
    for (const env of envelopes) {
      const bytes = measureUtf8JsonBytes(env);
      assert.ok(bytes < WIRE_BUDGET_BYTES, `Wrapped run envelope exceeded 65 KiB: ${bytes} B`);
    }
  });

  it('P2-2: enrichClusterVolumesNow(direct) and retryFailedClusterVolumes(direct) refetch active server page > 1', async () => {
    const requests = [];
    const top50 = Array.from({ length: 50 }, (_, i) => ({ keyword: `top-${i + 1}`, volume: 10000, volume_enriched: true }));
    const page2Rows = Array.from({ length: 5 }, (_, i) => ({ keyword: `p2-kw-${i + 1}`, volume: null, volume_enriched: false, volume_error: i < 2 }));

    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('newborn').code,
      factoryExpr: "newbornStudioApp('', 'cluster')",
      pathname: '/discover',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        requests.push({ url: u, method });
        if (u === '/api/newborn/cluster/enrich' && method === 'POST') {
          return okJson({
            success: true,
            cluster: { id: 44, seed_keyword: 'linen', keyword_count: 55, enriched_count: 55, remaining_unenriched_count: 0, keywords: top50 }
          });
        }
        if (u.startsWith('/api/newborn/clusters/44/keywords') && method === 'GET') {
          return okJson({
            success: true, cluster_id: 44, page: 2, limit: 50, total: 55, total_pages: 2, has_more: false,
            keywords: page2Rows.map((r) => ({ ...r, volume: 1500, volume_enriched: true, volume_error: false })),
            counts: { total: 55, enriched: 55, failed: 0, remaining: 0 }
          });
        }
        return okJson({ success: true });
      }
    });

    const vm = rig.appInstance;
    vm.clusterPage = 2;
    vm.clusterPageSize = 50;
    vm._setActiveCluster({
      id: 44, seed_keyword: 'linen', keyword_count: 55, enriched_count: 50,
      remaining_unenriched_count: 5, failed_volume_count: 2, keywords: page2Rows
    }, { serverMode: true });

    await vm.enrichClusterVolumesNow('direct');
    const fetches1 = requests.filter((r) => r.method === 'GET' && r.url.includes('/api/newborn/clusters/44/keywords') && r.url.includes('page=2'));
    assert.equal(fetches1.length, 1, 'enrichClusterVolumesNow(direct) on page 2 must refetch page 2');

    vm.activeCluster.failed_volume_count = 2;
    vm.activeCluster.keywords = page2Rows;
    await vm.retryFailedClusterVolumes('direct');
    const fetches2 = requests.filter((r) => r.method === 'GET' && r.url.includes('/api/newborn/clusters/44/keywords') && r.url.includes('page=2'));
    assert.equal(fetches2.length, 2, 'retryFailedClusterVolumes(direct) on page 2 must refetch page 2');
  });

  it('P2-3: rejects ghost 0/00 interest IDs across all sites and formats absent volume as em-dash in related interests', async () => {
    clearRelatedInterestsCache();
    const relRes = await fetchKeywordRelatedInterestsWith(async (term) => {
      if (term === 'linen curtains') {
        return {
          id: '009123456', key: 'Linen Curtains', url_name: 'linen-curtains',
          internal_search_count: null, has_explicit_volume: false, seo_breadcrumbs: ['Home Decor'],
          seo_related_objects: [{ name: 'Ghost Rel', id: '00' }, { name: 'Valid Rel', id: '009888777' }],
          ideas_pivots: [{ label: 'Ghost Pivot', full_name: 'linen curtains ghost', id: '000', url: '' }]
        };
      }
      if (term === 'Ghost Rel') return { id: '00', key: 'Ghost Rel', internal_search_count: 0, has_explicit_volume: false };
      if (term === 'Valid Rel') return { id: '9888777', key: 'Valid Rel', internal_search_count: 0, has_explicit_volume: true };
      return { id: '0', key: term, internal_search_count: null };
    }, 'linen curtains', 'both', { force: true });

    assert.equal(relRes.success, true);
    assert.equal(relRes.main.annotation_id, '9123456');
    assert.equal(relRes.main.search_volume, null);
    assert.equal(relRes.main.formatted_volume, '—');
    const ghostRel = relRes.related_interests.find((r) => r.annotation === 'Ghost Rel');
    const validRel = relRes.related_interests.find((r) => r.annotation === 'Valid Rel');
    assert.equal(ghostRel.annotation_id, '');
    assert.equal(ghostRel.search_volume, null);
    assert.equal(ghostRel.formatted_volume, '—');
    assert.equal(validRel.annotation_id, '9888777');
    assert.equal(validRel.search_volume, 0);
    assert.equal(validRel.formatted_volume, '0', 'Explicit measured zero must remain 0');
    assert.equal(relRes.additions[0].annotation_id, '');
    assert.equal(relRes.additions[0].formatted_volume, '—');

    const sanitized = sanitizeWireMetadata({
      ideas_pivots: [
        { label: 'Ghost 0', id: '0', url: '/ideas/ghost/0/' },
        { label: 'Ghost 00', id: '00', url: '/ideas/ghost/00/' },
        { label: 'Valid', id: '0042100', url: '/ideas/valid/42100/' }
      ]
    });
    assert.deepEqual(sanitized.ideas_pivots.map((p) => p.id), ['', '', '42100']);

    const normAnnos = extractPinAnnotationsDetailed({
      pin_join: { annotations_with_links: { '00': 'Zero Tag', '0095511': 'Real Tag' } }
    });
    assert.equal(normAnnos.find((a) => a.name === 'Zero Tag')?.idea_id, null);
    assert.equal(normAnnos.find((a) => a.name === 'Real Tag')?.idea_id, '95511');

    const fmtAnnos = extractAnnotations({
      pin_join: { annotations_with_links: { '00': { name: 'Zero Obj', id: '00' }, '95522': { name: 'Valid Obj' } } }
    });
    assert.equal(fmtAnnos.annotations.find((a) => a.name === 'Zero Obj')?.idea_id, null);
    assert.equal(fmtAnnos.annotations.find((a) => a.name === 'Valid Obj')?.idea_id, '95522');
    assert.equal(extractIdeaIdFromUrl('https://www.pinterest.com/ideas/zero/00000/'), null);
    assert.equal(extractIdeaIdFromUrl('https://www.pinterest.com/ideas/ok/912345/'), '912345');

    assert.equal(resolveDomainRowTaxonomySummary('ghost', null, { interest_id: '00' }).interest_id, null);
    assert.equal(buildTaxonomyEntrySummary('ghost', { interest_id: '000' }).interest_id, null);
  });

  it('P2-4: unknown explicit intakeBatchId fails closed instead of falling through to legacy root metadata', async () => {
    const row = {
      id: 42, keyword: 'linen pillow',
      wk_metadata: {
        intake_batch_id: 'batch-known',
        intake_batches: { 'batch-known': { run_expansion: true, capsule_mode: 'smart_compound', country: 'US' } }
      },
      metadata: {
        intake_ws_1: {
          run_expansion: false, capsule_mode: 'raw_capsule', country: 'GB',
          batches: { 'batch-known': { run_expansion: true, capsule_mode: 'smart_compound', country: 'US' } }
        }
      }
    };

    assert.equal(shouldExpandKeywordRow(row, { effectiveWid: 1, intakeBatchId: 'batch-unknown-999' }), true);
    const stage0 = resolveStage0ExpansionConfig({}, [row], 1, 'batch-unknown-999');
    assert.equal(stage0.country, 'US', 'Unknown explicit batch must NOT inherit legacy GB country');
    assert.equal(stage0.shouldRun, true, 'Unknown explicit batch must NOT inherit legacy run_expansion=false');

    const mockSql = createMockSql(() => [row]);
    const capMapUnknown = await fetchIntakeCapsuleModeByKeywordId(mockSql, [42], { workspaceId: 1, intakeBatchId: 'batch-unknown-999' });
    assert.equal(capMapUnknown.has(42), false, 'Unknown explicit batch must NOT inherit legacy raw_capsule');

    const capMapLegacy = await fetchIntakeCapsuleModeByKeywordId(mockSql, [42], { workspaceId: 1, intakeBatchId: null });
    assert.equal(capMapLegacy.get(42), 'smart_compound', 'Omitted batchId still resolves latest recorded batch');
  });
});
