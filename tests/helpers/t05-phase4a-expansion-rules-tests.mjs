/**
 * tests/helpers/t05-phase4a-expansion-rules-tests.mjs
 *
 * Suite 05: Phase 4A guided search capsules, ZERO_COOKIE router, Smart Related Pins rules, and modular intake tests.
 */

import assert from 'node:assert/strict';
import { clampSerpTopN } from '../../src/modules/keywords/settings.mjs';
import {
  VALID_EXPANSION_SOURCE_TYPES,
  formatCapsuleTerm,
  extractRankedGuidesFromSearchResponse,
  persistSearchRankedGuides,
  persistInterestExpansions,
  persistTypeaheadExpansions,
  persistTrendsExpansions,
  listKeywordExpansions,
  routeKeywordExpansions
} from '../../src/modules/keywords/expansion-engine.mjs';
import {
  getTrendsCacheEntry,
  setTrendsCacheEntry,
  purgeExpiredTrendsCache
} from '../../src/modules/keywords/trends-cache.mjs';
import { runModularKeywordIntake } from '../../src/modules/keywords/intake-orchestrator.mjs';
import {
  resolvePinVerifiedAgeDays,
  mergeCampaignPinGraphRules,
  evaluatePinGraphCandidateRules,
  planSeedDedupAndReuse,
  autoSeedQualifyingPinsForGraph
} from '../../src/modules/related-pins/rule-evaluator.mjs';
import {
  stripAllCookiesFromHeaders,
  ENDPOINT_BOUNDARY_RULES,
  resolveUrlCookieZone
} from '../../src/modules/newborn/cookie-router.mjs';
import { stageSerpNewbornDualCapture } from '../../src/modules/keywords/serp-crawler-post.mjs';
import { createFolder, updateFolder } from '../../src/modules/keywords/folders-crud.mjs';
import {
  clearInterestVolumeCaches,
  fetchPinterestInterestVolume
} from '../../src/modules/keywords/trends-service.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runZeroCookieExpansionCapsulesTests() {
  assert.ok(VALID_EXPANSION_SOURCE_TYPES.includes('serp_capsule'));
  assert.ok(VALID_EXPANSION_SOURCE_TYPES.includes('pin_graph_capsule'));
  assert.equal(formatCapsuleTerm('air fryer chicken', { display: 'chicken recipes' }, 'smart_compound'), 'air fryer chicken recipes');
  assert.equal(formatCapsuleTerm('high protein', { display: 'quick dinner' }, 'smart_compound'), 'high protein quick dinner');
  assert.equal(formatCapsuleTerm('air fryer chicken', { display: 'chicken recipes' }, 'raw_capsule'), 'chicken recipes');

  const extracted = extractRankedGuidesFromSearchResponse({
    data: {
      rankedGuides: [
        { term: 'crispy', display: 'Crispy', score: 0.9, dominant_color: '#112233' },
        { term: 'garlic', display: 'Garlic', score: 0.8 }
      ]
    }
  });
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].term, 'crispy');

  const expSql = createMockSql((q) => {
    if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'air fryer crispy' }];
    if (/FROM keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'air fryer crispy', source_type: 'serp_capsule', routing_status: 'suggested' }];
    if (/UPDATE keyword_expansions/i.test(q)) return [{ id: 1 }];
    if (/FROM trends_cache/i.test(q)) return [{ payload: { success: true, term: 'pasta' }, updated_at: new Date(), expires_at: new Date(Date.now() + 60000) }];
    if (/DELETE FROM trends_cache/i.test(q)) return [{ cache_kind: 'term_trends' }];
    return [];
  });

  const gRes = await persistSearchRankedGuides(expSql, { workspaceId: 1, folderId: 5, seedKeywordId: 10, seedTerm: 'air fryer', guides: extracted });
  assert.equal(gRes.upserted_count, 1);
  const iRes = await persistInterestExpansions(expSql, { workspaceId: 1, seedTerm: 'air fryer', relatedInterests: [{ name: 'air fryer salmon' }], ideasPivots: [{ name: 'air fryer veggies' }] });
  assert.equal(iRes.upserted_count, 1);
  const tRes = await persistTypeaheadExpansions(expSql, { workspaceId: 1, seedTerm: 'air fryer', suggestions: [{ query: 'air fryer potatoes' }] });
  assert.equal(tRes.upserted_count, 1);
  const trRes = await persistTrendsExpansions(expSql, { workspaceId: 1, seedTerm: 'air fryer', items: [{ term: 'air fryer wings', expansion_score: 88 }] });
  assert.equal(trRes.upserted_count, 1);

  const listedExp = await listKeywordExpansions(expSql, { workspaceId: 1, sourceType: 'serp_capsule' });
  assert.equal(listedExp.length, 1);
  const routedExp = await routeKeywordExpansions(expSql, { workspaceId: 1, folderId: 5, expansionIds: [1], routingStatus: 'dismissed' });
  assert.equal(routedExp.updated_count, 1);

  await setTrendsCacheEntry(expSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'pasta', payload: { success: true, term: 'pasta' } });
  const tcHit = await getTrendsCacheEntry(expSql, { cacheKind: 'term_trends', country: 'US', filterKey: 'pasta' });
  assert.equal(tcHit.hit, true);
  const purgedCount = await purgeExpiredTrendsCache(expSql);
  assert.equal(purgedCount, 1);

  // Typeahead must send pin_types: ['pins'] and ZERO cookie/x-csrftoken headers
  let capturedTaUrl = '';
  let capturedTaHeaders = {};
  const taOut = await fetchKeywordTypeahead('airfryerphase4a', {
    fetchImpl: async (url, init) => {
      capturedTaUrl = decodeURIComponent(String(url));
      capturedTaHeaders = init?.headers || {};
      return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'air fryer chicken' }] } } }), { status: 200 });
    }
  });
  assert.equal(taOut.success, true);
  assert.ok(capturedTaUrl.includes('"pin_types":["pins"]'), 'Typeahead must request pin_types: ["pins"]');
  const lowerHeaderKeys = Object.keys(capturedTaHeaders).map((k) => k.toLowerCase());
  assert.ok(!lowerHeaderKeys.includes('cookie') && !lowerHeaderKeys.includes('x-csrftoken'), 'Typeahead must be strict ZERO_COOKIE');

  // InterestResource ideas_pivots must NOT be capped at 8 or 12
  const eighteenRelated = Array.from({ length: 18 }, (_, i) => ({
    name: `Pasta Variation ${i + 1}`,
    url_name: `pasta-variation-${i + 1}`,
    id: String(9000 + i)
  }));
  const eighteenPivots = Array.from({ length: 18 }, (_, i) => ({
    pivot_display_text: `Style ${i + 1}`,
    pivot_full_name: `Pasta Style ${i + 1}`,
    pivot_url: `/ideas/pasta-style-${i + 1}/${8000 + i}/`
  }));
  clearInterestVolumeCaches();
  const interestOut = await withMockedGlobalFetch(
    async () => new Response(JSON.stringify({
      resource_response: {
        data: {
          id: '777',
          name: 'Uncapped Pasta Test',
          internal_search_count: 50000,
          seo_related_interests: eighteenRelated,
          ideas_klp_pivots: eighteenPivots
        }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
    () => fetchPinterestInterestVolume('uncapped pasta test')
  );
  assert.equal(interestOut.seo_related_interests.length, 18, 'seo_related_interests must not be capped at 12');
  assert.equal(interestOut.ideas_pivots.length, 18, 'ideas_pivots must not be capped at 8');
}

export function runCookieRouterZeroCookieHygieneTests() {
  const cleaned = stripAllCookiesFromHeaders({
    Cookie: '_pinterest_sess=secret',
    'X-CSRFToken': 'deadbeef1234',
    'x-csrftoken': 'lower1234',
    Accept: 'application/json'
  });
  assert.equal(cleaned.Cookie, undefined);
  assert.equal(cleaned['X-CSRFToken'], undefined);
  assert.equal(cleaned['x-csrftoken'], undefined);
  assert.equal(cleaned.Accept, 'application/json');

  for (const [hint, url] of [
    ['user_activity_pins', 'https://www.pinterest.com/resource/UserActivityPinsResource/get/'],
    ['boards_resource', 'https://www.pinterest.com/resource/BoardsResource/get/'],
    ['board_feed', 'https://www.pinterest.com/resource/BoardFeedResource/get/'],
    ['board_sections', 'https://www.pinterest.com/resource/BoardSectionsResource/get/'],
    ['advanced_typeahead', 'https://www.pinterest.com/resource/AdvancedTypeaheadResource/get/']
  ]) {
    assert.equal(ENDPOINT_BOUNDARY_RULES[hint]?.zone, 'zero_cookie', `${hint} boundary rule must be zero_cookie`);
    assert.equal(ENDPOINT_BOUNDARY_RULES[hint]?.strictZeroCookie, true, `${hint} must enforce strictZeroCookie`);
    const resolved = resolveUrlCookieZone(url, hint);
    assert.equal(resolved?.zone, 'zero_cookie', `${url} must route as zero_cookie`);
    assert.equal(resolved?.strictZeroCookie, true, `${url} must enforce strictZeroCookie`);
  }
}

export async function runSmartRelatedPinsRulesTests() {
  const recentIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
  const oldIso = new Date(Date.now() - 60 * 86_400_000).toISOString();
  assert.ok(resolvePinVerifiedAgeDays({ created_at_pinterest: recentIso }) <= 6);

  const rules = mergeCampaignPinGraphRules(
    { auto_trigger_enabled: true, min_saves: 100, min_repins: 200, max_pin_age_days: 30, match_mode: 'any', linkless_only: false, seed_dedup_days: 14 },
    { min_saves: 150 }
  );
  assert.equal(rules.min_saves, 150);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111222', save_count: 160, repin_count: 10, created_at_pinterest: recentIso }, rules), true);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111223', save_count: 160, repin_count: 10, created_at_pinterest: oldIso }, rules), false);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111224', save_count: 160, repin_count: 10, created_at_pinterest: recentIso }, { ...rules, match_mode: 'all' }), false);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111225', save_count: 160, repin_count: 250, created_at_pinterest: recentIso, domain: 'blog.com' }, { ...rules, linkless_only: true }), false);
  assert.equal(evaluatePinGraphCandidateRules({ pin_id: '555000111226', save_count: 160, repin_count: 250, created_at_pinterest: recentIso, domain: 'uploaded by user' }, { ...rules, linkless_only: true }), true);

  const dedupSql = createMockSql((q) => {
    if (/WITH seed_history/i.test(q)) {
      return [{ pin_id: '111111111111', last_crawled_at: new Date().toISOString() }];
    }
    if (/FROM candidate_graph_nodes/i.test(q)) {
      return [
        { candidate_pin_id: '900000000001', seed_pin_id: '111111111111', saves: 320, repins: 240, pin_created_at: recentIso, domain: 'uploaded by user', is_linkless: true },
        { candidate_pin_id: '900000000002', seed_pin_id: '111111111111', saves: 5, repins: 2, pin_created_at: recentIso, domain: 'blog.com', is_linkless: false }
      ];
    }
    if (/INSERT INTO campaign_tracked_pins/i.test(q)) return [{ pin_id: '900000000001' }];
    if (/INSERT INTO cluster_seeds/i.test(q)) return [{ pin_id: '222222222222', label: 'Pin 222222222222', is_competitor: false, last_crawled_at: null }];
    return [];
  });

  const plan = await planSeedDedupAndReuse(dedupSql, {
    workspaceId: 1,
    folderId: 7,
    seedPins: [{ pin_id: '111111111111' }, { pin_id: '222222222222' }],
    rules
  });
  assert.deepEqual(plan.fresh_seeds_to_reuse.map((s) => s.pin_id), ['111111111111']);
  assert.deepEqual(plan.seeds_to_crawl.map((s) => s.pin_id), ['222222222222']);
  assert.deepEqual(plan.qualified_reused_pin_ids, ['900000000001']);
  assert.equal(plan.linked_campaign_count, 1);

  const skippedRes = await autoSeedQualifyingPinsForGraph(dedupSql, {
    workspaceId: 1, folderId: 7,
    pins: [{ pin_id: '222222222222', save_count: 400, repin_count: 300, created_at_pinterest: recentIso }],
    workspaceRules: { auto_trigger_enabled: false },
    forceTrigger: false
  });
  assert.equal(skippedRes.triggered, false);

  const triggeredRes = await autoSeedQualifyingPinsForGraph(dedupSql, {
    workspaceId: 1, folderId: 7,
    pins: [{ pin_id: '222222222222', save_count: 400, repin_count: 300, created_at_pinterest: recentIso }],
    workspaceRules: { auto_trigger_enabled: false },
    forceTrigger: true
  });
  assert.equal(triggeredRes.triggered, true);
  assert.equal(triggeredRes.related_pins_status.enabled, true);
}

export async function runModularKeywordIntakeControlsTests() {
  assert.equal(clampSerpTopN(null, 20, { allowNull: true }), null);
  assert.equal(clampSerpTopN(250, 20), 100);
  assert.equal(clampSerpTopN(2, 20), 5);

  const folderSql = createMockSql((q) => {
    if (/INSERT INTO keyword_folders/i.test(q)) {
      return [{ id: 33, name: 'Test Campaign', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: false, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    if (/UPDATE keyword_folders/i.test(q)) {
      return [{ id: 33, name: 'Test Campaign', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
    }
    return [];
  });
  const createdFolder = await createFolder(folderSql, { name: 'Test Campaign', workspaceId: 1, serp_top_n: null, newborn_crawl_enabled: false });
  assert.equal(createdFolder.serp_top_n, null);
  assert.equal(createdFolder.newborn_crawl_enabled, false);
  const updatedFolder = await updateFolder(folderSql, 33, { workspaceId: 1, serp_top_n: null, serp_crawl_enabled: false });
  assert.equal(updatedFolder.serp_crawl_enabled, false);

  const intakeSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) {
      return [{ id: 33, name: 'Test Campaign', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: { min_saves: 120 }, metadata: {} }];
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: 1, default_serp_top_n: 25, pin_graph_rules: { auto_trigger_enabled: false, min_saves: 100, min_repins: 200, max_pin_age_days: 30, match_mode: 'any', linkless_only: false, max_pages: 20, seed_dedup_days: 14 } }];
    }
    if (/INSERT INTO tracked_keywords/i.test(q)) return [{ id: 701, keyword: 'matcha pancakes', category: 'Food', target_pin_count: 25 }];
    if (/INSERT INTO keyword_folder_items/i.test(q)) return [{ keyword_id: 701 }];
    return [];
  });

  const intakeOut = await runModularKeywordIntake(intakeSql, {
    workspaceId: 1,
    folderId: 33,
    keywords: ['Matcha Pancakes'],
    category: 'Food',
    run_expansion: false,
    run_serp: false,
    run_newborn: false,
    enable_related_pins: true
  });
  assert.equal(intakeOut.success, true);
  assert.equal(intakeOut.effective_serp_top_n, 25);
  assert.equal(intakeOut.keywords.length, 1);
  assert.equal(intakeOut.related_pins_status.enabled, true);
  assert.equal(intakeOut.related_pins_status.min_saves, 120);

  // Post-SERP Newborn Dual Capture stages qualifying fresh Top-N SERP pins with outlier_ratio
  const dualCaptureCalls = [];
  const dualSql = createMockSql((q, vals) => {
    dualCaptureCalls.push({ sql: q, vals });
    if (/INSERT INTO workspace_newborn_pins/i.test(q)) return [{ pin_id: '777000000001' }];
    return [];
  });
  const dualRes = await stageSerpNewbornDualCapture(dualSql, {
    workspaceId: 1,
    folderId: 33,
    keywordId: 701,
    keywordText: 'matcha pancakes',
    pins: [
      {
        pin_id: '777000000001',
        save_count: 250,
        repin_count: 80,
        created_at_pinterest: new Date(Date.now() - 4 * 86_400_000).toISOString(),
        metadata: { pinner: { follower_count: 100 } }
      },
      {
        pin_id: '777000000002',
        save_count: 500,
        repin_count: 100,
        created_at_pinterest: new Date(Date.now() - 120 * 86_400_000).toISOString(),
        metadata: { pinner: { follower_count: 100 } }
      }
    ],
    appSettings: { max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0 }
  });
  assert.equal(dualRes.staged_count, 1);
  const newbornInsert = dualCaptureCalls.find((c) => c.sql.includes('INSERT INTO workspace_newborn_pins'));
  assert.ok(newbornInsert, 'Post-SERP Dual Capture must upsert into workspace_newborn_pins');
}
