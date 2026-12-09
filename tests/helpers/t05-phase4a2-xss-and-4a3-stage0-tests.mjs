/**
 * tests/helpers/t05-phase4a2-xss-and-4a3-stage0-tests.mjs
 *
 * Suite 05: Phase 4A.2 P2-1 XSS URL/HTML sanitization and Phase 4A.3 P1-4a Stage 0 4-source expansion tests.
 */

import assert from 'node:assert/strict';
import { getKeywordDisplacedPins } from '../../src/modules/keywords/displaced-and-tombstones.mjs';
import { getKeywordSERPComparison } from '../../src/modules/keywords/serp-dossier-service.mjs';
import {
  queryActiveSerp,
  queryCampaignTrackedPins,
  queryVaultAndVacuum
} from '../../src/modules/pulse/pulse-queries.mjs';
import { mergePinIntoMap } from '../../src/modules/pulse/pulse-normalizers.mjs';
import {
  formatPinSummary,
  buildCreatorBreakouts,
  assemblePulsePayload
} from '../../src/modules/pulse/pulse-payload-builder.mjs';
import { runKeywordFleetDispatch } from '../../scripts/lib/keyword-fleet-dispatch.mjs';
import { runStage0KeywordExpansions } from '../../scripts/lib/keyword-fleet-expansion.mjs';
import { clearInterestVolumeCaches } from '../../src/modules/keywords/trends-service.mjs';
import { createMockSql, withMockedGlobalFetch } from './mock-harness.mjs';

export async function runPhase4A2SerpDisplacedXssTests() {
  const xssUrl = '&#106;avascript:alert(1)';

  // 1. getKeywordSERPComparison (serp-dossier-service.mjs)
  const dossierSql = createMockSql((q) => {
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
    if (/FROM tracked_keywords/i.test(q)) return [{ id: 10, keyword: 'pasta', category: 'Food', is_active: true, last_crawled_at: new Date().toISOString() }];
    if (/COUNT\(\*\)::int AS total/i.test(q)) return [{ total: 1 }];
    if (/PERCENTILE_CONT/i.test(q)) return [{ median_saves: 500, domainless_top10: 0 }];
    if (/FROM keyword_expansions/i.test(q)) return [];
    if (/FROM keyword_serp_positions ksp/i.test(q)) {
      return [{
        pin_id: '950000000001',
        keyword_id: 10,
        rank_position: 1,
        last_known_rank: 2,
        title: 'Pasta &amp; Basil&#174;',
        board_name: 'Dinner &amp; Bowls',
        description: 'Warm &amp; Cozy',
        destination_url: xssUrl,
        domain: 'example.com',
        save_count: 100,
        repin_count: 20,
        daily_save_velocity: 5,
        metadata: { board_name: 'Dinner &amp; Bowls' }
      }];
    }
    return [];
  });

  const compOut = await getKeywordSERPComparison(dossierSql, 10);
  assert.equal(compOut.current_pins[0].destination_url, '');
  assert.equal(compOut.current_pins[0].title, 'Pasta & Basil®');
  assert.equal(compOut.dropped_out_pins[0].destination_url, '');
  assert.equal(compOut.dropped_out_pins[0].board_name, 'Dinner & Bowls');

  // 2. getKeywordDisplacedPins (displaced-and-tombstones.mjs)
  const dispOut = await getKeywordDisplacedPins(dossierSql, 10);
  assert.equal(dispOut.pins[0].destination_url, '', 'getKeywordDisplacedPins must reject post-decode XSS destination_url');
  assert.equal(dispOut.pins[0].title, 'Pasta & Basil®');
  assert.equal(dispOut.pins[0].board_name, 'Dinner & Bowls');

  // 3. pulse-queries.mjs (queryActiveSerp, queryCampaignTrackedPins, queryVaultAndVacuum)
  const pulseQuerySql = createMockSql(() => [{
    pin_id: '950000000002',
    title: 'Pulse &amp; Glow&#174;',
    board_name: 'Home &amp; Kitchen',
    description: 'Quick &amp; Easy',
    destination_url: xssUrl,
    domain: 'blog.com',
    save_count: 250,
    repin_count: 40,
    is_hydrated: true
  }]);
  const activeQ = await queryActiveSerp(pulseQuerySql, null, 1);
  assert.equal(activeQ[0].destination_url, '');
  assert.equal(activeQ[0].title, 'Pulse & Glow®');
  assert.equal(activeQ[0].board_name, 'Home & Kitchen');
  assert.equal(activeQ[0].description, 'Quick & Easy');

  const trackedQ = await queryCampaignTrackedPins(pulseQuerySql, null, 1);
  assert.equal(trackedQ[0].destination_url, '');

  const vaultQ = await queryVaultAndVacuum(pulseQuerySql, null, null, 1);
  assert.equal(vaultQ.vaultPins[0].destination_url, '');

  // 4. pulse-normalizers.mjs (mergePinIntoMap) & pulse-payload-builder.mjs (formatPinSummary, buildCreatorBreakouts, assemblePulsePayload)
  const pm = new Map();
  mergePinIntoMap(pm, {
    pin_id: '950000000003',
    title: 'Creamy &amp; Tangy&#174;',
    board_name: 'Soups &amp; Stews',
    description: 'Fast &amp; Fresh',
    destination_url: xssUrl,
    domain: 'blog.com',
    save_count: 300
  }, 'active_serp');
  const mergedPin = pm.get('950000000003');
  assert.equal(mergedPin.destination_url, '');
  assert.equal(mergedPin.title, 'Creamy & Tangy®');
  assert.equal(mergedPin.board_name, 'Soups & Stews');
  assert.equal(mergedPin.description, 'Fast & Fresh');

  const summary = formatPinSummary({
    pin_id: '950000000004',
    title: 'Herb &amp; Lemon&#174;',
    board_name: 'Dinner &amp; Sides',
    domain: 'blog.com',
    destination_url: xssUrl,
    save_count: 200
  });
  assert.equal(summary.destination_url, undefined, 'XSS destination_url must be dropped from formatPinSummary');
  assert.equal(summary.title, 'Herb & Lemon®');
  assert.equal(summary.board_name, 'Dinner & Sides');

  const cbOut = buildCreatorBreakouts({
    creatorBreakoutRows: [{
      id: 1,
      username: 'chef_x',
      display_name: 'Chef &amp; Sons&#174;',
      bio: 'Easy &amp; Tasty',
      website_url: xssUrl,
      monthly_reach: 100000,
      profile_views: 200000,
      effective_delta_reach_24h: 5000,
      effective_delta_views_24h: 8000,
      driver_pins: []
    }],
    minAudience: 0,
    nowMs: Date.now()
  });
  assert.equal(cbOut.creatorBreakouts[0].website_url, '');
  assert.equal(cbOut.creatorBreakouts[0].display_name, 'Chef & Sons®');
  assert.equal(cbOut.creatorBreakouts[0].bio, 'Easy & Tasty');

  const payload = assemblePulsePayload({
    folderId: 'all', windowParam: '24h', minAudience: 0,
    totalActivePinsCount: 1, totalActiveSerpSlots: 1, pinsGainingCount: 1,
    totalSavesVelocity: 10, totalRepinsDelta: 5, freshRocketCount: 0,
    breakoutCreatorsCount: 0, totalVacuumTop10_24h: 0,
    domainlessViralTotalCount: 0, vaultSurgeTotalCount: 0,
    liveDomainCount: 1,
    breakoutPinsTop250: [summary], freshRocketPinsTop100: [], vaultSurgePinsFormatted: [],
    creatorBreakouts: [], winningBoards: [],
    creationMethodBreakdown: [], dominantColorPalette: [], topArbitrageDomains: []
  });
  assert.equal(payload.breakout_pins[0].destination_url, undefined);
  assert.equal(payload.breakout_pins[0].title, 'Herb & Lemon®');
  assert.equal(payload.pinarchive_winners, undefined);
  assert.equal(payload.guided_capsule_crossovers, undefined);
  assert.equal(payload.annotation_crossovers, undefined);
  assert.equal(payload.keyword_vacuums_and_bridges, undefined);
  assert.equal(payload.hidden_gems_telemetry, undefined);
}

export async function runPhase4A3Stage0ExpansionTests() {
  const expSql = createMockSql((q) => {
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 20 }];
    if (/linked_count/i.test(q)) return [{ linked_count: 1, total_linked_count: 1, has_active_serp: true, has_active_velocity: true }];
    if (/FROM tracked_keywords WHERE LOWER/i.test(q)) return [{ id: 401, keyword: 'stage0 matcha', category: 'Food', target_pin_count: 20, is_active: true }];
    if (/INSERT INTO keyword_expansions/i.test(q)) return [{ id: 1, expanded_term: 'stage0 matcha latte' }];
    return [];
  });

  clearInterestVolumeCaches();
  const seenAuthHeaders = [];
  const directExp = await withMockedGlobalFetch(
    async (url, init = {}) => {
      const u = String(url);
      const hdrs = init?.headers || {};
      const cookieEntry = Object.entries(hdrs).find(([k]) => k.toLowerCase() === 'cookie');
      const csrfEntry = Object.entries(hdrs).find(([k]) => k.toLowerCase() === 'x-csrftoken');
      seenAuthHeaders.push({
        url: u,
        hasCookie: Boolean(cookieEntry),
        cookie: cookieEntry ? String(cookieEntry[1]) : '',
        csrf: csrfEntry ? String(csrfEntry[1]) : ''
      });
      if (u.includes('AdvancedTypeaheadResource')) {
        return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'stage0 matcha latte' }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('InterestResource')) {
        return new Response(JSON.stringify({
          resource_response: {
            data: {
              id: '888', name: 'Stage0 Matcha', internal_search_count: 10000,
              seo_related_interests: [{ name: 'Stage0 Matcha Whisk', url_name: 'stage0-matcha-whisk', id: '889' }],
              ideas_klp_pivots: [{ pivot_display_text: 'Iced', pivot_full_name: 'Iced Stage0 Matcha', pivot_url: '/ideas/iced-stage0-matcha/890/' }]
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('trends.pinterest.com/term_images')) {
        return new Response(JSON.stringify({
          'stage0 matcha': ['https://i.pinimg.com/236x/aa/bb/cc/stage0.jpg']
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('trends.pinterest.com')) {
        return new Response(JSON.stringify([
          { term: 'stage0 matcha', counts: [50, 75], hasPrediction: false },
          { term: 'stage0 matcha cake', counts: [60, 90], hasPrediction: true }
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => runStage0KeywordExpansions(expSql, {
      keywords: [{ id: 401, keyword: 'stage0 matcha' }],
      workspaceId: 2,
      folderId: 13,
      country: 'US',
      force: true
    })
  );
  assert.equal(directExp.enabled, true);
  assert.ok(directExp.typeahead_upserted >= 1);
  assert.ok(directExp.interest_upserted >= 1);
  assert.ok(directExp.trends_fetched >= 1 && directExp.trends_upserted >= 1);
  assert.equal(directExp.total_upserted, directExp.typeahead_upserted + directExp.interest_upserted + directExp.trends_upserted);
  assert.equal(seenAuthHeaders.some((h) => /_pinterest_sess|_auth/i.test(h.cookie)), false, 'Stage 0 expansion must never send Vault/user cookies');
  assert.equal(
    seenAuthHeaders.filter((h) => !h.url.includes('trends.pinterest.com/term_images')).some((h) => h.hasCookie),
    false,
    'Non-term_images Stage 0 calls must carry zero Cookie headers'
  );
  const termImgCall = seenAuthHeaders.find((h) => h.url.includes('trends.pinterest.com/term_images'));
  assert.ok(termImgCall, 'Stage 0 fleet expansion must fetch Trends term_images collage (includeCollage: true)');
  assert.match(termImgCall.csrf, /^[a-f0-9]{32}$/);
  assert.equal(termImgCall.cookie, `csrftoken=${termImgCall.csrf}`);
  assert.ok(expSql.calls.some((c) => /INSERT INTO keyword_expansions/i.test(c.sql)));
  assert.ok(expSql.calls.some((c) => /INSERT INTO trends_cache/i.test(c.sql)));

  // Stage 0 dispatcher runs expansion automatically when TARGET_KEYWORD is targeted and RUN_KEYWORD_EXPANSION !== 'false'
  clearInterestVolumeCaches();
  const dispatchWithExp = await withMockedGlobalFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('AdvancedTypeaheadResource')) {
        return new Response(JSON.stringify({ resource_response: { data: { items: [{ query: 'stage0 matcha ice' }] } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('trends.pinterest.com')) {
        return new Response(JSON.stringify([{ term: 'stage0 matcha', counts: [50, 75], hasPrediction: false }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ resource_response: { data: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    () => runKeywordFleetDispatch({ sql: expSql, env: { TARGET_KEYWORD: 'stage0 matcha', WORKSPACE_ID: '2' } })
  );
  assert.ok(dispatchWithExp.expansionSummary && dispatchWithExp.expansionSummary.enabled === true);
  assert.equal(dispatchWithExp.matrixTasks[0].workspace_id, '2');
}
