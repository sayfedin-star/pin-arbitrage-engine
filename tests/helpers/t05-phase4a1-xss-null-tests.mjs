/**
 * tests/helpers/t05-phase4a1-xss-null-tests.mjs
 *
 * Suite 05: Phase 4A.1 P0-2/P2-6 XSS URL rejection and P1-6/P2-1/P2-4/P2-5 NULL age & Headers guards.
 */

import assert from 'node:assert/strict';
import { formatCapsuleTerm } from '../../src/modules/keywords/expansion-engine.mjs';
import { planSeedDedupAndReuse } from '../../src/modules/related-pins/rule-evaluator.mjs';
import {
  normalizeHeadersToPlainObject,
  stripAllCookiesFromHeaders,
  resolveUrlCookieZone
} from '../../src/modules/newborn/cookie-router.mjs';
import { buildPreparedSerpPins } from '../../src/modules/keywords/serp-crawler-enrich.mjs';
import { stageSerpNewbornDualCapture } from '../../src/modules/keywords/serp-crawler-post.mjs';
import { markCampaignPinGraphSeedStatus } from '../../scripts/lib/cluster-intel-campaign.mjs';
import { detectEngineProvenance } from '../../scripts/lib/cluster-intel-scoring.mjs';
import {
  extractCreatorAndLinkMeta,
  normalizeCandidateGraphEdge,
  upsertCandidateGraphEdges
} from '../../src/modules/related-pins/graph-writer.mjs';
import {
  buildFolderCrossoverMatrix
} from '../../src/modules/keywords/folders-crossover-builders.mjs';
import { sanitizePopularPinsList } from '../../src/modules/keywords/trends-popular-pins.mjs';
import { fetchPinterestTrendsPopularPins } from '../../src/modules/keywords/trends-service.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runPhase4A1XssUrlRejectionTests() {
  const xssUrl = '&#106;avascript:alert(1)';
  const xssMixed = '&#x6A;avascript:alert(2)';

  // 1. serp-crawler-enrich: post-decode XSS link rejected, pinner.full_name decoded, omitted follower_count stays null
  const serpPrepared = buildPreparedSerpPins({
    rawResults: [
      {
        id: '920000000001',
        type: 'pin',
        title: 'Tom &amp; Jerry Pasta&#174;',
        link: xssUrl,
        domain: 'example.com',
        repin_count: 85,
        aggregated_pin_data: { aggregated_stats: { saves: 420 } },
        pinner: { username: 'chef_alpha', full_name: 'Chef &amp; Co&#174;' }
      }
    ],
    keywordText: 'pasta',
    targetCount: 10,
    excludeBoardsAndSuggestions: true,
    excludePromoted: true,
    excludeIgnoredPins: true,
    ignoredPinSet: new Set(),
    existingDisplacedMap: new Map(),
    immediateMap: new Map(),
    baselineMap: new Map(),
    baselineSnapshotDate: null,
    globalSavesMap: new Map(),
    globalRepinsMap: new Map()
  });
  assert.equal(serpPrepared.preparedPins.length, 1);
  assert.equal(serpPrepared.preparedPins[0].destination_url, '', 'SERP enrich must strip entity-encoded javascript: URL post-decode');
  assert.equal(serpPrepared.preparedPins[0].metadata.pinner.full_name, 'Chef & Co®');
  assert.equal(serpPrepared.preparedPins[0].metadata.pinner.follower_count, null, 'Omitted pinner.follower_count must remain null, not 0');

  // 2. serp-crawler-post: omitted follower_count -> outlier_ratio = null and golden_score clamped 0..100
  const postCalls = [];
  const postSql = createMockSql((q, vals) => {
    postCalls.push({ sql: q, vals });
    if (/INSERT INTO workspace_newborn_pins/i.test(q)) return [{ pin_id: '920000000001' }];
    return [];
  });
  const postRes = await stageSerpNewbornDualCapture(postSql, {
    workspaceId: 1,
    folderId: 33,
    keywordId: 701,
    keywordText: 'pasta',
    pins: [
      {
        pin_id: '920000000001',
        save_count: 999999,
        repin_count: 50000,
        created_at_pinterest: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        metadata: { pinner: { follower_count: null } }
      }
    ],
    appSettings: { max_pin_age_days: 30, min_repin_count: 20, min_save_count: 0 }
  });
  assert.equal(postRes.staged_count, 1);
  const wnpCall = postCalls.find((c) => /INSERT INTO workspace_newborn_pins/i.test(c.sql));
  assert.ok(wnpCall, 'Expected workspace_newborn_pins upsert');
  const serializedRows = wnpCall.vals.find((v) => typeof v === 'string' && v.includes('920000000001')) ||
    JSON.stringify(wnpCall.vals);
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
  assert.ok(parsedPayload || serializedRows.includes('920000000001'));
  if (parsedPayload) {
    assert.equal(parsedPayload.outlier_ratio, null, 'Null follower_count must yield outlier_ratio = null');
    assert.ok(parsedPayload.golden_score >= 0 && parsedPayload.golden_score <= 100, `golden_score must clamp 0..100, got ${parsedPayload.golden_score}`);
  }

  // 3. related-pins/graph-writer: post-decode XSS rejection + decoded text + NULL age_days (P1-6)
  const meta = extractCreatorAndLinkMeta({
    link: xssUrl,
    pinner: { username: '@TestChef', full_name: 'Baker &amp; Sons&#174;' }
  });
  assert.equal(meta.destination_url, '', 'extractCreatorAndLinkMeta must reject entity-encoded javascript: URL');
  assert.equal(meta.creator_name, 'Baker & Sons®');

  const normEdge = normalizeCandidateGraphEdge({
    seed_pin_id: '910000000001',
    candidate_pin_id: '920000000002',
    title: 'Pasta &amp; Basil&#174;',
    creator_name: 'Chef &amp; Co',
    ocr_text: 'Fresh &amp; Fast',
    destination_url: xssMixed,
    age_days: null
  });
  assert.equal(normEdge.destination_url, '', 'normalizeCandidateGraphEdge must reject entity-encoded javascript: URL');
  assert.equal(normEdge.title, 'Pasta & Basil®');
  assert.equal(normEdge.creator_name, 'Chef & Co');
  assert.equal(normEdge.ocr_text, 'Fresh & Fast');
  assert.equal(normEdge.age_days, null);

  const gwSql = createMockSql(() => []);
  await upsertCandidateGraphEdges(gwSql, [normEdge], { mode: 'deep' });
  const gwInsert = gwSql.calls.find((c) => /INSERT INTO candidate_graph_nodes/i.test(c.sql));
  assert.ok(gwInsert, 'Expected candidate_graph_nodes upsert');
  assert.equal(/COALESCE\(\s*x\.age_days\s*,\s*180\s*\)/i.test(gwInsert.sql), false, 'P1-6: must NEVER coerce NULL age_days to 180');

  // 4. trends-service popular pins: Zero-Cookie term_images 736x collage + XSS rejection & 1x title decode
  const popularOut = await withMockedGlobalFetch(
    async (url) => {
      if (String(url).includes('trends.pinterest.com/term_images')) {
        return new Response(JSON.stringify({
          'creamy pasta': [
            xssUrl,
            'https://evil.example.com/bad.jpg',
            'https://i.pinimg.com/236x/aa/bb/cc/p1.jpg'
          ]
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => fetchPinterestTrendsPopularPins(null, 'creamy pasta', 'US', true)
  );
  assert.equal(popularOut.success, true);
  assert.equal(popularOut.source, 'trends_collage');
  assert.equal(popularOut.popular_pins.length, 1);
  assert.equal(popularOut.popular_pins[0].pin_id, '');
  assert.equal(popularOut.popular_pins[0].image_url, 'https://i.pinimg.com/736x/aa/bb/cc/p1.jpg');
  assert.equal(popularOut.popular_pins[0].link, 'https://www.pinterest.com/search/pins/?q=creamy%20pasta');
  const sanList = sanitizePopularPinsList([
    { title: 'Crispy &amp; Creamy&#174;', link: xssUrl, image_url: 'https://i.pinimg.com/236x/aa/bb/cc/p1.jpg' },
    { title: 'Blocked XSS Img', link: 'https://example.com', image_url: xssUrl }
  ]);
  assert.equal(sanList.length, 1);
  assert.equal(sanList[0].title, 'Crispy & Creamy®');
  assert.equal(sanList[0].pin_id, '');
  assert.equal(sanList[0].image_url, 'https://i.pinimg.com/736x/aa/bb/cc/p1.jpg');
  assert.equal(sanList[0].link, 'https://www.pinterest.com/search/pins/?q=Crispy%20%26%20Creamy%C2%AE');

  // 5. folders-crossover-pins: post-decode XSS rejection on BOTH initial insert and merge branch
  const matrix = await buildFolderCrossoverMatrix({
    sql: createMockSql(() => []),
    folder: { id: 1, name: 'XSS Test', workspace_id: 1 },
    folderKeywords: [{ id: 10, keyword: 'pasta' }, { id: 11, keyword: 'noodles' }],
    totalKeywords: 2,
    pinRows: [
      {
        pin_id: '920000000010',
        keyword_id: 10,
        keyword_text: 'pasta',
        rank_position: 1,
        title: 'Safe &amp; Clean',
        destination_url: xssUrl,
        save_count: 100,
        repin_count: 20
      },
      {
        pin_id: '920000000010',
        keyword_id: 11,
        keyword_text: 'noodles',
        rank_position: 2,
        title: 'Safe &amp; Clean',
        destination_url: xssMixed,
        save_count: 110,
        repin_count: 25
      }
    ],
    displacedRows: [],
    capsuleRows: [],
    repinWindowRows: [],
    workspaceId: 1
  });
  const superPin = matrix.super_pins.find((p) => p.pin_id === '920000000010');
  assert.ok(superPin);
  assert.equal(superPin.destination_url, '', 'Crossover pin builder must reject entity-encoded XSS URL in both initial and merge branches');
}

export async function runPhase4A1NullAgeAndHeadersTests() {
  // P1-6: planSeedDedupAndReuse SQL guards age_days on verified pin_created_at / created_at_pinterest, and detectEngineProvenance defaults ageDays to null
  const reuseSql = createMockSql((q) => {
    if (/WITH seed_history/i.test(q)) return [{ pin_id: '111111111111', last_crawled_at: '2026-11-10T00:00:00.000Z' }];
    if (/FROM candidate_graph_nodes/i.test(q)) {
      return [{ candidate_pin_id: '900000000010', seed_pin_id: '111111111111', saves: 500, repins: 300, pin_created_at: null, age_days: null, domain: 'blog.com', is_linkless: false }];
    }
    return [];
  });
  const reusePlan = await planSeedDedupAndReuse(reuseSql, {
    workspaceId: 1,
    folderId: 7,
    seedPins: [{ pin_id: '111111111111' }],
    rules: { max_pin_age_days: 30, min_saves: 100, min_repins: 100, match_mode: 'any', seed_dedup_days: 14 }
  });
  const cgnSelect = reuseSql.calls.find((c) => /FROM candidate_graph_nodes cgn\b/i.test(c.sql));
  assert.ok(cgnSelect && /CASE\s+WHEN\s+COALESCE\(ump\.created_at_pinterest,\s*cgn\.pin_created_at\)\s+IS\s+NOT\s+NULL\s+THEN\s+cgn\.age_days\s+ELSE\s+NULL\s+END/i.test(cgnSelect.sql));
  assert.equal(reusePlan.qualified_reused_pin_ids.length, 0, 'Unverified NULL-age candidate must NOT pass max_pin_age_days > 0');
  assert.equal(detectEngineProvenance({}, null, 100, 0, 0), 'P2P_TWO_TOWER', 'Default null ageDays must not trigger FRESH_COLD_START');

  // P2-1: Headers instance normalization + stripAllCookiesFromHeaders + strict ZERO_COOKIE URL routing
  const hObj = normalizeHeadersToPlainObject(new Headers({ 'X-Custom': 'yes', Cookie: 'a=b', 'X-CSRFToken': 'tok' }));
  assert.equal(hObj['x-custom'], 'yes');
  assert.equal(hObj.cookie, 'a=b');
  const strippedHeaders = stripAllCookiesFromHeaders(new Headers({ 'X-Custom': 'keep', Cookie: '_pinterest_sess=x', 'X-CSRFToken': 'csrf1' }));
  assert.equal(strippedHeaders['x-custom'], 'keep');
  assert.equal(strippedHeaders.cookie, undefined);
  assert.equal(strippedHeaders['x-csrftoken'], undefined);

  for (const [url, hint] of [
    ['https://www.pinterest.com/resource/BoardFeedResource/get/?data=%7B%22options%22%3A%7B%22add_vase%22%3Atrue%7D%7D', 'board_more_ideas'],
    ['https://www.pinterest.com/resource/InterestResource/get/?data=%7B%7D', 'related_modules'],
    ['https://trends.pinterest.com/metrics/?terms=pasta', 'related_modules'],
    ['https://www.pinterest.com/pin/123456789012/', 'related_modules']
  ]) {
    const resolved = resolveUrlCookieZone(url, hint);
    assert.equal(resolved.zone, 'zero_cookie', `${url} (hint=${hint}) must route unconditionally to zero_cookie`);
    assert.equal(resolved.strictZeroCookie, true);
  }

  // P2-4: Whole-word boundary deduplication + Unicode preservation in formatCapsuleTerm
  assert.equal(formatCapsuleTerm('spring', { display: 'ring' }, 'smart_compound'), 'spring ring');
  assert.equal(formatCapsuleTerm('men', { display: 'apartment' }, 'smart_compound'), 'men apartment');
  assert.equal(formatCapsuleTerm('café', { display: 'latte' }, 'smart_compound'), 'café latte');

  // P2-5: markCampaignPinGraphSeedStatus preserves original last_crawled_at on <14d reuse
  const tsSql = createMockSql(() => []);
  await markCampaignPinGraphSeedStatus(tsSql, {
    folderId: 7,
    seedPinId: '111111111111',
    status: 'crawled',
    lastCrawledAt: '2026-11-10T00:00:00.000Z',
    preserveExistingTimestamp: true
  });
  const tsUpdate = tsSql.calls.find((c) => /UPDATE campaign_pin_graph_seeds/i.test(c.sql));
  assert.ok(tsUpdate && /COALESCE\(/i.test(tsUpdate.sql) && tsUpdate.values.includes('2026-11-10T00:00:00.000Z'));
}
