/**
 * tests/helpers/t05-phase4a1-switches-egress-tests.mjs
 *
 * Suite 05: Phase 4A.1 forensic remediations — XSS URL rejection, NULL age & Headers guards,
 * legacy source_type coercion, 3-switch gates, and Zero-VPS-Egress intake dispatch.
 */

import assert from 'node:assert/strict';
import { formatCapsuleTerm } from '../../src/modules/keywords/expansion-engine.mjs';
import { planSeedDedupAndReuse } from '../../src/modules/related-pins/rule-evaluator.mjs';
import {
  normalizeHeadersToPlainObject,
  stripAllCookiesFromHeaders,
  resolveUrlCookieZone
} from '../../src/core/pinterest/client-transport.mjs';
import { buildPreparedSerpPins } from '../../src/modules/keywords/serp-crawler-enrich.mjs';
import { stageSerpNewbornDualCapture } from '../../src/modules/keywords/serp-newborn-capture.mjs';
import { markCampaignPinGraphSeedStatus } from '../../scripts/lib/cluster-intel-campaign.mjs';
import { detectEngineProvenance } from '../../scripts/lib/cluster-intel-scoring.mjs';
import {
  extractCreatorAndLinkMeta,
  upsertCandidateGraphEdges
} from '../../src/modules/related-pins/graph-writer.mjs';
import { deduplicateAndSortCandidateEdges } from '../../src/modules/related-pins/graph-writer-normalize.mjs';
import { buildFolderCrossoverMatrix } from '../../src/modules/keywords/folders-crossover-builders.mjs';
import { sanitizePopularPinsList } from '../../src/modules/keywords/trends-popular-pins.mjs';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { runGlobalKeywordSweepMode } from '../../scripts/lib/keyword-velocity-mode-a.mjs';
import { clearInterestVolumeCachesForTest } from '../../src/modules/keywords/trends-interest.mjs';
import {
  fetchPinterestTrends,
  fetchPinterestTrendsPopularPins
} from '../../src/modules/keywords/trends-service.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';
import { GH_ENV, wsHeaders, jsonRes, withApp } from './t05-quotas-crossover-tests.mjs';

export async function runPhase4A1XssUrlRejectionTests() {
  const xssUrl = '&#106;avascript:alert(1)';
  const xssMixed = '&#x6A;avascript:alert(2)';

  // 1. serp-crawler-enrich: post-decode XSS link rejected, pinner.full_name decoded, omitted follower_count stays null
  const serpPrepared = buildPreparedSerpPins({
    rawResults: [{
      id: '920000000001', type: 'pin', title: 'Tom &amp; Jerry Pasta&#174;',
      link: xssUrl, domain: 'example.com', repin_count: 85,
      aggregated_pin_data: { aggregated_stats: { saves: 420 } },
      pinner: { username: 'chef_alpha', full_name: 'Chef &amp; Co&#174;' }
    }],
    keywordText: 'pasta', targetCount: 10,
    excludeBoardsAndSuggestions: true, excludePromoted: true, excludeIgnoredPins: true,
    ignoredPinSet: new Set(), existingDisplacedMap: new Map(), immediateMap: new Map(),
    baselineMap: new Map(), baselineSnapshotDate: null,
    globalSavesMap: new Map(), globalRepinsMap: new Map()
  });
  assert.equal(serpPrepared.preparedPins.length, 1);
  assert.equal(serpPrepared.preparedPins[0].destination_url, '', 'SERP enrich must strip entity-encoded javascript: URL post-decode');
  assert.equal(serpPrepared.preparedPins[0].metadata.pinner.full_name, 'Chef & Co®');
  assert.equal(serpPrepared.preparedPins[0].metadata.pinner.follower_count, null, 'Omitted pinner.follower_count must remain null, not 0');

  // 2. serp-crawler-post: omitted follower_count -> outlier_ratio = null and golden_score clamped 0..100
  const postCalls = [];
  const postSql = createMockSql((q, vals) => {
    postCalls.push({ sql: q, vals });
    return /INSERT INTO workspace_newborn_pins/i.test(q) ? [{ pin_id: '920000000001' }] : [];
  });
  const postRes = await stageSerpNewbornDualCapture(postSql, {
    workspaceId: 1, folderId: 33, keywordId: 701, keywordText: 'pasta',
    pins: [{
      pin_id: '920000000001', save_count: 999999, repin_count: 50000,
      created_at_pinterest: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      metadata: { pinner: { follower_count: null } }
    }],
    appSettings: { max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0 }
  });
  assert.equal(postRes.staged_count, 1);
  const wnpCall = postCalls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
  assert.ok(wnpCall, 'Expected workspace_newborn_pins upsert');
  const parsedPayload = (() => {
    for (const v of wnpCall.vals) {
      if (Array.isArray(v) && v[0]?.pin_id === '920000000001') return v[0];
      if (v && typeof v === 'object' && Array.isArray(v.value) && v.value[0]?.pin_id === '920000000001') return v.value[0];
      if (typeof v === 'string' && v.includes('920000000001')) {
        try { const arr = JSON.parse(v); if (Array.isArray(arr) && arr[0]?.pin_id === '920000000001') return arr[0]; } catch (_) {}
      }
    }
    return null;
  })();
  assert.ok(parsedPayload || JSON.stringify(wnpCall.vals).includes('920000000001'));
  if (parsedPayload) {
    assert.equal(parsedPayload.outlier_ratio, null, 'Null follower_count must yield outlier_ratio = null');
    assert.ok(parsedPayload.golden_score >= 0 && parsedPayload.golden_score <= 100);
  }

  // 3. related-pins/graph-writer: post-decode XSS rejection + decoded text + NULL age_days (P1-6)
  const meta = extractCreatorAndLinkMeta({ link: xssUrl, pinner: { username: '@TestChef', full_name: 'Baker &amp; Sons&#174;' } });
  assert.deepEqual([meta.destination_url, meta.creator_name], ['', 'Baker & Sons®']);

  const [normEdge] = deduplicateAndSortCandidateEdges([{
    seed_pin_id: '910000000001', candidate_pin_id: '920000000002',
    title: 'Pasta &amp; Basil&#174;', creator_name: 'Chef &amp; Co', ocr_text: 'Fresh &amp; Fast',
    destination_url: xssMixed, age_days: null
  }]);
  assert.deepEqual(
    [normEdge.destination_url, normEdge.title, normEdge.creator_name, normEdge.ocr_text, normEdge.age_days],
    ['', 'Pasta & Basil®', 'Chef & Co', 'Fresh & Fast', null]
  );

  const gwSql = createMockSql(() => []);
  await upsertCandidateGraphEdges(gwSql, [normEdge], { mode: 'deep' });
  const gwInsert = gwSql.calls.find((c) => /INSERT INTO candidate_graph_nodes/i.test(c.sql));
  assert.ok(gwInsert, 'Expected candidate_graph_nodes upsert');
  assert.equal(/COALESCE\(\s*x\.age_days\s*,\s*180\s*\)/i.test(gwInsert.sql), false, 'P1-6: must NEVER coerce NULL age_days to 180');

  // 4. trends-service popular pins: Zero-Cookie term_images 736x collage + XSS rejection & 1x title decode
  const popularOut = await withMockedGlobalFetch(
    async (url) => jsonRes(String(url).includes('trends.pinterest.com/term_images')
      ? { 'creamy pasta': [xssUrl, 'https://evil.example.com/bad.jpg', 'https://i.pinimg.com/236x/aa/bb/cc/p1.jpg'] }
      : {}),
    () => fetchPinterestTrendsPopularPins(null, 'creamy pasta', 'US', true)
  );
  assert.deepEqual([popularOut.success, popularOut.source, popularOut.popular_pins.length], [true, 'trends_collage', 1]);
  assert.deepEqual(
    [popularOut.popular_pins[0].pin_id, popularOut.popular_pins[0].image_url, popularOut.popular_pins[0].link],
    ['', 'https://i.pinimg.com/736x/aa/bb/cc/p1.jpg', 'https://www.pinterest.com/search/pins/?q=creamy%20pasta']
  );

  const sanList = sanitizePopularPinsList([
    { title: 'Crispy &amp; Creamy&#174;', link: xssUrl, image_url: 'https://i.pinimg.com/236x/aa/bb/cc/p1.jpg' },
    { title: 'Blocked XSS Img', link: 'https://example.com', image_url: xssUrl }
  ]);
  assert.equal(sanList.length, 1);
  assert.deepEqual(
    [sanList[0].title, sanList[0].pin_id, sanList[0].image_url, sanList[0].link],
    ['Crispy & Creamy®', '', 'https://i.pinimg.com/736x/aa/bb/cc/p1.jpg', 'https://www.pinterest.com/search/pins/?q=Crispy%20%26%20Creamy%C2%AE']
  );

  // 5. folders-crossover-pins: post-decode XSS rejection on BOTH initial insert and merge branch
  const matrix = await buildFolderCrossoverMatrix({
    sql: createMockSql(() => []),
    folder: { id: 1, name: 'XSS Test', workspace_id: 1 },
    folderKeywords: [{ id: 10, keyword: 'pasta' }, { id: 11, keyword: 'noodles' }],
    totalKeywords: 2,
    pinRows: [
      { pin_id: '920000000010', keyword_id: 10, keyword_text: 'pasta', rank_position: 1, title: 'Safe &amp; Clean', destination_url: xssUrl, save_count: 100, repin_count: 20 },
      { pin_id: '920000000010', keyword_id: 11, keyword_text: 'noodles', rank_position: 2, title: 'Safe &amp; Clean', destination_url: xssMixed, save_count: 110, repin_count: 25 }
    ],
    displacedRows: [], capsuleRows: [], repinWindowRows: [], workspaceId: 1
  });
  assert.equal('super_pins' in matrix, false);
  const superPin = matrix.all_pins.find((p) => p.pin_id === '920000000010');
  assert.ok(superPin);
  assert.equal(superPin.destination_url, '', 'Crossover pin builder must reject entity-encoded XSS URL in both initial and merge branches');
}

export async function runPhase4A1NullAgeAndHeadersTests() {
  // P1-6: planSeedDedupAndReuse SQL guards age_days on verified pin_created_at / created_at_pinterest
  const reuseSql = createMockSql((q) => {
    if (/WITH seed_history/i.test(q)) return [{ pin_id: '111111111111', last_crawled_at: '2026-11-10T00:00:00.000Z' }];
    if (/FROM candidate_graph_nodes/i.test(q)) {
      return [{ candidate_pin_id: '900000000010', seed_pin_id: '111111111111', saves: 500, repins: 300, pin_created_at: null, age_days: null, domain: 'blog.com', is_linkless: false }];
    }
    return [];
  });
  const reusePlan = await planSeedDedupAndReuse(reuseSql, {
    workspaceId: 1, folderId: 7, seedPins: [{ pin_id: '111111111111' }],
    rules: { max_pin_age_days: 30, min_saves: 100, min_repins: 100, match_mode: 'any', seed_dedup_days: 14 }
  });
  const cgnSelect = reuseSql.calls.find((c) => /FROM candidate_graph_nodes cgn\b/i.test(c.sql));
  assert.ok(cgnSelect && /CASE\s+WHEN\s+COALESCE\(ump\.created_at_pinterest,\s*cgn\.pin_created_at\)\s+IS\s+NOT\s+NULL\s+THEN\s+cgn\.age_days\s+ELSE\s+NULL\s+END/i.test(cgnSelect.sql));
  assert.equal(reusePlan.qualified_reused_pin_ids.length, 0, 'Unverified NULL-age candidate must NOT pass max_pin_age_days > 0');
  assert.equal(detectEngineProvenance({}, null, 100, 0, 0), 'P2P_TWO_TOWER', 'Default null ageDays must not trigger FRESH_COLD_START');

  // P2-1: Headers instance normalization + stripAllCookiesFromHeaders + strict ZERO_COOKIE URL routing
  const hObj = normalizeHeadersToPlainObject(new Headers({ 'X-Custom': 'yes', Cookie: 'a=b', 'X-CSRFToken': 'tok' }));
  assert.deepEqual([hObj['x-custom'], hObj.cookie], ['yes', 'a=b']);
  const stripped = stripAllCookiesFromHeaders(new Headers({ 'X-Custom': 'keep', Cookie: '_pinterest_sess=x', 'X-CSRFToken': 'csrf1' }));
  assert.deepEqual([stripped['x-custom'], stripped.cookie, stripped['x-csrftoken']], ['keep', undefined, undefined]);

  for (const [url, hint] of [
    ['https://www.pinterest.com/resource/BoardFeedResource/get/?data=%7B%22options%22%3A%7B%22add_vase%22%3Atrue%7D%7D', 'board_more_ideas'],
    ['https://www.pinterest.com/resource/InterestResource/get/?data=%7B%7D', 'related_modules'],
    ['https://trends.pinterest.com/metrics/?terms=pasta', 'related_modules'],
    ['https://www.pinterest.com/pin/123456789012/', 'related_modules']
  ]) {
    const resolved = resolveUrlCookieZone(url, hint);
    assert.deepEqual([resolved.zone, resolved.strictZeroCookie], ['zero_cookie', true], `${url} (${hint}) must route to zero_cookie`);
  }

  // P2-4: Whole-word boundary deduplication + Unicode preservation in formatCapsuleTerm
  assert.equal(formatCapsuleTerm('spring', { display: 'ring' }, 'smart_compound'), 'spring ring');
  assert.equal(formatCapsuleTerm('men', { display: 'apartment' }, 'smart_compound'), 'men apartment');
  assert.equal(formatCapsuleTerm('café', { display: 'latte' }, 'smart_compound'), 'café latte');

  // P2-5: markCampaignPinGraphSeedStatus preserves original last_crawled_at on <14d reuse
  const tsSql = createMockSql(() => []);
  await markCampaignPinGraphSeedStatus(tsSql, {
    folderId: 7, seedPinId: '111111111111', status: 'crawled',
    lastCrawledAt: '2026-11-10T00:00:00.000Z', preserveExistingTimestamp: true
  });
  const tsUpdate = tsSql.calls.find((c) => /UPDATE campaign_pin_graph_seeds/i.test(c.sql));
  assert.ok(tsUpdate && /COALESCE\(/i.test(tsUpdate.sql) && tsUpdate.values.includes('2026-11-10T00:00:00.000Z'));
}

export async function runPhase4A1SwitchesAndEgressTests() {
  // 1. Route tests: POST /api/folders/:id/tracked-pins (creator -> search), dispatch-audit 3-switch gate, dispatch-workflow fail-closed
  const dispatchedPayloads = [];
  const velOnlyFolder = {
    id: 42, name: 'Vel Only Campaign', workspace_id: 1,
    serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
    pin_graph_rules: {}, metadata: {}
  };
  const routeSql = createMockSql((q) => {
    if (q.includes('WITH visible_links')) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q)) return [{ total_cnt: 1, active_cnt: 1 }];
    if (/FROM keyword_folders/i.test(q)) return [velOnlyFolder];
    if (/INSERT INTO campaign_tracked_pins/i.test(q)) return [{ pin_id: '930000000001', source_type: 'search' }];
    return [];
  });

  await withApp({ sql: routeSql, env: GH_ENV }, async (app) => {
    const tpRes = await app.inject({
      method: 'POST', url: '/api/folders/42/tracked-pins',
      headers: wsHeaders(1), payload: JSON.stringify({ pin_ids: ['930000000001'], source_type: 'creator' })
    });
    assert.equal(tpRes.statusCode, 200, `Expected 200 for legacy creator coercion, got ${tpRes.statusCode}: ${tpRes.body}`);
    const ctpInsert = routeSql.calls.find((c) => /INSERT INTO campaign_tracked_pins/i.test(c.sql));
    assert.ok(ctpInsert && ctpInsert.values.includes('search'), 'Legacy creator source_type must coerce to canonical search');

    const auditRes = await withMockedGlobalFetch(
      async (url, init) => {
        dispatchedPayloads.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      },
      () => app.inject({ method: 'POST', url: '/api/folders/42/dispatch-audit', headers: wsHeaders(1), payload: '{}' })
    );
    assert.equal(auditRes.statusCode, 200);
    assert.equal(dispatchedPayloads[0]?.body?.inputs?.enable_serp_harvest, 'false');
  });

  // dispatch-audit returns 409 when BOTH serp_crawl_enabled=false AND velocity_tracking_enabled=false
  const bothDisabledSql = createMockSql((q) => (
    /FROM keyword_folders/i.test(q)
      ? [{ id: 43, name: 'Disabled Campaign', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false, pin_graph_rules: {}, metadata: {} }]
      : []
  ));
  await withApp({ sql: bothDisabledSql, env: GH_ENV }, async (appDisabled) => {
    const blockedAudit = await appDisabled.inject({ method: 'POST', url: '/api/folders/43/dispatch-audit', headers: wsHeaders(1), payload: '{}' });
    assert.equal(blockedAudit.statusCode, 409);

    // dispatch-workflow fails closed (500) on SQL error instead of silently swallowing with .catch(() => [])
    const failingSql = createMockSql((q) => {
      if (/FROM tracked_keywords/i.test(q)) throw new Error('simulated DB disconnect');
      return [];
    });
    await withApp({ sql: failingSql, env: GH_ENV }, async (appFailClosed) => {
      const failRes = await appFailClosed.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow',
        headers: wsHeaders(1), payload: JSON.stringify({ target_keyword: 'fail closed test' })
      });
      assert.equal(failRes.statusCode, 500, 'dispatch-workflow must fail closed on DB error instead of dispatching unfiltered');
    });
  });

  // 2. keyword-fleet-dispatch emits distinct serp_keyword_ids vs velocity_keyword_ids in keyword_sweep
  const fleetSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
    if (/effective_serp_top_n/i.test(q) && /FROM tracked_keywords/i.test(q)) {
      return [{ id: 101, keyword: 'serp active kw', category: 'Food', target_pin_count: 20, effective_serp_top_n: 20 }];
    }
    if (/FROM tracked_keywords tk/i.test(q) && !/effective_serp_top_n/i.test(q)) {
      return [
        { id: 101, keyword: 'serp active kw', category: 'Food', target_pin_count: 20 },
        { id: 202, keyword: 'velocity only kw', category: 'Food', target_pin_count: 20 }
      ];
    }
    if (/COUNT\(/i.test(q)) return [{ total: 0 }];
    return [];
  });
  const fleetRes = await runKeywordFleetDispatch({ sql: fleetSql, env: { WORKSPACE_ID: '1' } });
  assert.equal(fleetRes.mode, 'keyword_sweep');
  assert.ok(fleetRes.matrixTasks.length > 0);
  assert.ok(fleetSql.calls.some((c) => /serp_crawl_enabled/i.test(c.sql)));
  assert.ok(fleetSql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));
  // PR-12 L4: Phase 1A work-stealing activates for workerTotal >= 1, moving serp_keyword_ids into daily_pulse_manifest
  assert.deepEqual(fleetRes.phase1aMatrixTasks.map((t) => [t.keywords_count, t.serp_keyword_ids]), [[1, '']]);
  const manifestCall = fleetSql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql) && c.values.includes('daily_pulse_manifest'));
  assert.ok(manifestCall, 'keyword_sweep must persist daily_pulse_manifest');
  const rawManifest = manifestCall.values[2];
  const manifestData = typeof rawManifest === 'string' ? JSON.parse(rawManifest) : (rawManifest?.value ?? rawManifest);
  assert.deepEqual(manifestData.serp_keyword_ids, [101]);
  assert.deepEqual(manifestData.velocity_keyword_ids, [101, 202]);
  assert.deepEqual([fleetRes.matrixTasks[0].velocity_keyword_ids, 'all_keyword_ids' in fleetRes.matrixTasks[0]], ['101,202', false]);

  // 3. keyword-velocity-mode-a queries activeSerpCampaignFilterSql & activeVelocityCampaignFilterSql independently
  const modeASql = createMockSql(() => []);
  await runGlobalKeywordSweepMode({
    sql: modeASql,
    cfg: {
      workerIndex: 0, workerTotal: 1, hasExplicitKeywordIdsEnv: false, hasExplicitAllKeywordIdsEnv: false,
      targetKeyword: '', keywordIdInput: null, keywordIdsInput: [], serpKeywordIdsInput: [],
      allKeywordIdsInput: [], velocityKeywordIdsInput: [], workspaceIdInput: 1,
      crawlScope: 'all_pins', cookie: '', stepSummaryPath: null,
      explicitMaxSerpPins: null, maxCatalogInspect: 0, enableSerpHarvest: true
    }
  });
  assert.ok(modeASql.calls.some((c) => /serp_crawl_enabled/i.test(c.sql)));
  assert.ok(modeASql.calls.some((c) => /velocity_tracking_enabled/i.test(c.sql)));

  // 4. Zero-VPS-Egress + P2-4: runModularKeywordIntake dispatches GHA fleet when GITHUB_TOKEN is set and counts direct upserts
  const intakeSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 33, name: 'Fleet Campaign', workspace_id: 1, serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20, execution_mode: 'fleet', pin_graph_rules: {} }];
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 801, keyword: 'matcha bowl', category: 'Food', target_pin_count: 20 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 801 }];
    if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'matcha bowl recipe' }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 905 }];
    return [];
  });
  const fetchUrls = [];
  clearInterestVolumeCachesForTest();
  const intakeFleetOut = await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      fetchUrls.push(u);
      return u.includes('api.github.com/repos/owner/repo/actions/workflows/')
        ? new Response(null, { status: 204 })
        : jsonRes({ resource_response: { data: { items: [] } } });
    },
    () => runModularKeywordIntake(intakeSql, {
      workspaceId: 1, folderId: 33, keywords: ['matcha bowl'],
      run_expansion: { typeahead: false, interest: true, trends: true },
      run_serp: true, run_newborn: true, env: GH_ENV
    })
  );
  assert.deepEqual(
    [intakeFleetOut.execution_mode, intakeFleetOut.expansions_summary.dispatched, intakeFleetOut.serp_results[0]?.dispatched, intakeFleetOut.newborn_run?.ok, intakeFleetOut.newborn_run?.execution_mode, intakeFleetOut.newborn_run?.workflow],
    ['fleet', true, true, true, 'fleet', 'newborn-hunter.yml']
  );
  assert.equal(fetchUrls.length > 0 && fetchUrls.every((u) => u.includes('api.github.com')), true);

  clearInterestVolumeCachesForTest();
  const intakeDirectOut = await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('InterestResource')) {
        return jsonRes({
          resource_response: {
            data: { id: '555', name: 'Matcha Bowl', internal_search_count: 20000, seo_related_interests: [{ name: 'Matcha Bowl Ceramic', url_name: 'matcha-bowl-ceramic', id: '556' }], ideas_klp_pivots: [] }
          }
        });
      }
      if (u.includes('trends.pinterest.com')) {
        return jsonRes([
          { term: 'matcha bowl', counts: [65, 80], hasPrediction: false },
          { term: 'iced matcha bowl', counts: [70, 92], hasPrediction: true }
        ]);
      }
      return jsonRes({ resource_response: { data: { items: [] } } });
    },
    () => runModularKeywordIntake(intakeSql, {
      workspaceId: 1, folderId: 33, keywords: ['matcha bowl'],
      execution_mode: 'direct', run_expansion: { typeahead: false, interest: true, trends: true },
      run_serp: false, run_newborn: false
    })
  );
  assert.equal(intakeDirectOut.execution_mode, 'direct');
  assert.ok(intakeDirectOut.expansions_summary.interest_upserted >= 1);
  assert.ok(intakeDirectOut.expansions_summary.trends_upserted >= 1);
  assert.equal(
    intakeDirectOut.expansions_summary.total_upserted,
    intakeDirectOut.expansions_summary.typeahead_upserted + intakeDirectOut.expansions_summary.interest_upserted + intakeDirectOut.expansions_summary.trends_upserted
  );

  // Direct fetchPinterestTrends return contract includes numeric expansions_upserted
  const trDirect = await withMockedGlobalFetch(
    async (url) => jsonRes(String(url).includes('trends.pinterest.com')
      ? [{ term: 'sourdough loaf', counts: [60, 70], hasPrediction: false }, { term: 'sourdough boule', counts: [75, 85], hasPrediction: true }]
      : { resource_response: { data: null } }),
    () => fetchPinterestTrends('sourdough loaf', 'US', true, { sql: intakeSql, workspaceId: 1 })
  );
  assert.equal(trDirect.success, true);
  assert.ok(Number.isInteger(trDirect.expansions_upserted) && trDirect.expansions_upserted >= 1);
}
