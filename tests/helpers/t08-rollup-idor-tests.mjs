/**
 * tests/helpers/t08-rollup-idor-tests.mjs
 *
 * Extracted behavioral tests for Suite 08 Part 1:
 * Domain visibility policy, lowercase organic parity, rollup leaderboard,
 * WS1=200 vs WS2=404 IDOR isolation, scoped cross-footprint & keyword_ignored_pins scoping.
 */

import assert from 'node:assert/strict';

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../src/modules/domains/domain-constants.mjs';
import {
  buildDomainAggregationCtes,
  listDomainsIntelligence,
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { execComposedSql } from '../../src/modules/domains/rollup-workspace-scope.mjs';
import {
  getDomainDeepDossier,
  generateDomainArbitrageBlueprint
} from '../../src/modules/domains/dossier-blueprint-service.mjs';
import { queryAllowedDomainSet } from '../../src/routes/domains.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export const EXTERNAL_DOMAINS_MUST_STAY_VISIBLE = [
  'youtube.com',
  'facebook.com',
  'instagram.com',
  'tiktok.com',
  'amazon.com',
  'etsy.com',
  'amzn.to',
  'bit.ly'
];

function flattenSqlFrag(frag) {
  let capturedSql = '';
  let capturedVals = [];
  execComposedSql((strings, ...values) => {
    capturedSql = strings.join('?');
    capturedVals = values;
    return [];
  }, ['', ''], frag);
  return { sqlText: capturedSql, flatVals: capturedVals };
}

export async function runDomainVisibilityAndRollupTests() {
  const ctes = buildDomainAggregationCtes({
    fId: null,
    kId: null,
    workspaceId: 1,
    pillar: 'all',
    searchPattern: null,
    minPins: 1,
    preset: 'all',
    adNetwork: 'all',
    referenceTime: '2026-05-01T00:00:00.000Z',
    forRollupRefresh: true
  });
  const { sqlText, flatVals } = flattenSqlFrag(ctes);
  assert.ok(flatVals.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX));
  assert.ok(sqlText.includes("THEN 'uploaded by user'"));
  assert.equal(sqlText.includes("'Uploaded by user'"), false);
  for (const ext of EXTERNAL_DOMAINS_MUST_STAY_VISIBLE) {
    assert.ok(!sqlText.includes(ext), `Aggregation SQL must NEVER blacklist external domain ${ext}`);
  }

  const sql = createMockSql((q) => {
    if (q.includes('INSERT INTO domain_intelligence_rollup')) {
      return EXTERNAL_DOMAINS_MUST_STAY_VISIBLE.map((d) => ({ domain: d }));
    }
    return [];
  });
  const refreshed = await refreshDomainIntelligenceRollup(sql);
  assert.equal(refreshed.success, true);
  assert.equal(refreshed.count, EXTERNAL_DOMAINS_MUST_STAY_VISIBLE.length);

  const pruneQuery = sql.calls.find((c) => c.sql.includes('DELETE FROM domain_intelligence_rollup'));
  assert.ok(pruneQuery, 'Must prune Pinterest-internal domains during refresh');
  assert.ok(pruneQuery.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX));
  for (const ext of EXTERNAL_DOMAINS_MUST_STAY_VISIBLE) {
    assert.ok(!pruneQuery.sql.includes(ext), `Prune SQL must never delete external domain ${ext}`);
  }
}

export async function runFastLeaderboardAndIdorTests() {
  const rows = EXTERNAL_DOMAINS_MUST_STAY_VISIBLE.map((dom, idx) => ({
    domain: dom,
    total_pins: 25 - idx,
    total_saves: 5000 - idx * 200,
    accounts_count: 2,
    unique_urls: 10,
    pins_per_url: 2.5,
    active_serp_pins: 12,
    displaced_pins: 1,
    top3_pins: 3,
    top10_pins: 6,
    rank_11_50_pins: 6,
    best_rank: 1,
    avg_rank: 5.5,
    visibility_score: 90 - idx,
    avg_velocity: 18.5,
    ad_network: 'mediavine',
    age_days: 3650,
    age_years: 10,
    age_status: 'verified',
    total_filtered_domains: EXTERNAL_DOMAINS_MUST_STAY_VISIBLE.length,
    global_top10_slots: 48,
    top5_global_slots: 30,
    baby_giants_count: 0,
    multi_account_domains_count: 8,
    global_avg_multiplier: 2.5
  }));

  const fastSql = createMockSql(() => rows);
  const fast = await listDomainsIntelligenceFast(fastSql, {
    workspaceId: 1,
    limit: 50,
    allowBackgroundRefresh: false,
    allowedDomains: ['Uploaded by user', 'www.YouTube.com', ...EXTERNAL_DOMAINS_MUST_STAY_VISIBLE]
  });
  assert.equal(fast.domains.length, EXTERNAL_DOMAINS_MUST_STAY_VISIBLE.length);
  const returnedNames = new Set(fast.domains.map((d) => d.domain));
  for (const ext of EXTERNAL_DOMAINS_MUST_STAY_VISIBLE) {
    assert.ok(returnedNames.has(ext), `Expected external domain ${ext} visible in /domains leaderboard`);
  }
  const fastRollupCall = fastSql.calls.find((c) => c.sql.includes('FROM domain_intelligence_rollup r'));
  assert.ok(
    fastRollupCall.values.some((v) => Array.isArray(v) && v.includes('uploaded by user') && v.includes('youtube.com')),
    'allowedDomains must canonicalize organic vault and strip www.'
  );

  const fallbackList = await listDomainsIntelligence(createMockSql(() => rows), { limit: 25 });
  assert.equal(fallbackList.domains.length, EXTERNAL_DOMAINS_MUST_STAY_VISIBLE.length);

  // WS1=200 vs WS2=404 IDOR checks on /api/domains/dossier & /api/domains?keyword_id=55
  const ws1OnlyDomainSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/\bAS allowed\b/i.test(q)) {
      return [{ allowed: vals.includes(1) && vals.includes('ws1-serp-blog.com') }];
    }
    if (q.includes('FROM keyword_serp_positions') && q.includes('ksp.workspace_id =')) {
      return vals.includes(1) ? [{ dom: 'ws1-serp-blog.com' }] : [];
    }
    if ((q.includes('FROM workspace_keywords') || q.includes('FROM keyword_folder_items')) && q.includes('keyword_id =')) {
      const kid = Number(vals[0]);
      const wid = Number(vals[vals.length - 1]);
      return kid === 55 && wid === 1
        ? [{ owned: true, other_workspace_count: 0 }]
        : [{ owned: false, other_workspace_count: 1 }];
    }
    return [];
  });

  const ws1Allowed = await queryAllowedDomainSet(ws1OnlyDomainSql, 1);
  const ws2Allowed = await queryAllowedDomainSet(ws1OnlyDomainSql, 2);
  assert.equal(ws1Allowed.has('ws1-serp-blog.com'), true);
  assert.equal(ws2Allowed.has('ws1-serp-blog.com'), false);

  // queryAllowedDomainSet covers workspace_newborn_pins + workspace_creator_tracked_pins and never queries newborn_candidates
  const overlayDomainSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspace_newborn_pins wnp') && vals.includes(2)) {
      return [{ dom: 'newborn-find.com' }];
    }
    if (q.includes('FROM workspace_creator_tracked_pins wctp') && vals.includes(2)) {
      return [{ dom: 'creator-tracked.etsy.com' }];
    }
    return [];
  });
  const ws2OverlayAllowed = await queryAllowedDomainSet(overlayDomainSql, 2);
  assert.equal(ws2OverlayAllowed.has('newborn-find.com'), true);
  assert.equal(ws2OverlayAllowed.has('creator-tracked.etsy.com'), true);
  assert.equal(
    overlayDomainSql.calls.some((c) => /\bnewborn_candidates\b/i.test(c.sql)),
    false,
    'queryAllowedDomainSet must NEVER reference dropped newborn_candidates'
  );

  const domApp = makeTestApp({ sql: ws1OnlyDomainSql });
  try {
    const ws1DossierRes = await domApp.inject({
      method: 'GET',
      url: '/api/domains/dossier?domain=ws1-serp-blog.com',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(ws1DossierRes.statusCode, 200);

    const ws2DossierRes = await domApp.inject({
      method: 'GET',
      url: '/api/domains/dossier?domain=ws1-serp-blog.com',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(ws2DossierRes.statusCode, 404);

    const ws1ListRes = await domApp.inject({
      method: 'GET',
      url: '/api/domains?keyword_id=55',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(ws1ListRes.statusCode, 200);

    const ws2ListRes = await domApp.inject({
      method: 'GET',
      url: '/api/domains?keyword_id=55',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
    });
    assert.equal(ws2ListRes.statusCode, 404);
  } finally {
    await domApp.close();
  }

  // M6: getDomainDeepDossier scoped cross-footprint checks workspace_id, keyword_id, keyword_ignored_pins, and excludes pinimg.*
  const footprintSql = createMockSql((q) => {
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('ump.clean_domain AS cross_domain')) {
      return [
        { username: 'chef_ws1', cross_domain: 'pinterest.com', pins_count: 10 },
        { username: 'chef_ws1', cross_domain: 'pinterest.fr', pins_count: 6 },
        { username: 'chef_ws1', cross_domain: 's-media-cache-ak0.pinimg.co.uk', pins_count: 7 },
        { username: 'chef_ws1', cross_domain: 'pin.it', pins_count: 5 },
        { username: 'chef_ws1', cross_domain: 'youtube.com', pins_count: 8 },
        { username: 'chef_ws1', cross_domain: 'amzn.to', pins_count: 4 }
      ];
    }
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
      return [{
        pin_id: '77700000000001',
        title: 'Quick &amp; Easy Pasta',
        description: 'Chef&#39;s &ldquo;Special&rdquo;',
        alt_text: 'Creamy &amp; Fresh',
        board_name: 'Dinner &amp; Bowls',
        clean_domain: 'ws1-serp-blog.com',
        destination_url: 'https://ws1-serp-blog.com/pasta-bowl?utm=1&amp;ref=pin',
        creator_username: 'chef_ws1',
        creator_display_name: 'Chef &amp; Kitchen',
        visual_annotations: ['Mac &amp; Cheese', { name: 'Garlic &amp; Herb' }],
        saves: 200,
        repins: 50,
        velocity: 10,
        rank_position: 3,
        is_displaced: false,
        keyword_id: 55,
        keyword_name: 'soup &amp; pasta'
      }, {
        pin_id: '77700000000002',
        title: 'Unsafe Link Probe',
        clean_domain: 'ws1-serp-blog.com',
        destination_url: '&#106;avascript:alert(1)',
        creator_username: 'chef_ws1',
        saves: 50,
        repins: 10,
        velocity: 2,
        rank_position: 7,
        is_displaced: false,
        keyword_id: 55,
        keyword_name: 'soup &amp; pasta'
      }];
    }
    return [];
  });
  const scopedDossier = await getDomainDeepDossier(footprintSql, 'ws1-serp-blog.com', { workspaceId: 2, keywordId: 55, fastPath: true });
  const crossCall = footprintSql.calls.find((c) => c.sql.includes('ump.clean_domain AS cross_domain'));
  assert.ok(crossCall, 'Must run cross-footprint query when topAccounts is non-empty');
  assert.ok(crossCall.sql.includes('kf_ws.workspace_id =') && crossCall.values.includes(2));
  assert.ok(crossCall.sql.includes('ksp.keyword_id =') && crossCall.values.includes(55));
  assert.ok(crossCall.sql.includes('keyword_ignored_pins'));
  assert.match(crossCall.sql, /REGEXP_REPLACE\(LOWER\(ump\.clean_domain\)/i);
  assert.ok(crossCall.values.includes(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX));
  const chefAcc = (scopedDossier.accounts || []).find((a) => a.username === 'chef_ws1');
  assert.deepEqual(
    (chefAcc?.sister_domains || []).map((s) => s.domain),
    ['youtube.com', 'amzn.to'],
    'Sister domains must exclude Pinterest internal domains (including pinimg.co.uk & pinterest.fr) and retain external domains'
  );
  assert.equal(scopedDossier.summary.sister_domains_count, 2);

  // L0 decodeHtmlEntities + post-decode sanitizeDestinationUrl in Domain Dossier & Blueprint
  const decodedPin = scopedDossier.ranked_pins.find((p) => p.pin_id === '77700000000001');
  assert.equal(decodedPin.title, 'Quick & Easy Pasta');
  assert.equal(decodedPin.description, 'Chef\'s \u201CSpecial\u201D');
  assert.equal(decodedPin.alt_text, 'Creamy & Fresh');
  assert.equal(decodedPin.board_name, 'Dinner & Bowls');
  assert.equal(decodedPin.creator_display_name, 'Chef & Kitchen');
  assert.equal(decodedPin.destination_url, 'https://ws1-serp-blog.com/pasta-bowl?utm=1&ref=pin');
  assert.deepEqual(decodedPin.visual_annotations, ['Mac & Cheese', 'Garlic & Herb']);
  assert.equal(decodedPin.serp_appearances[0].keyword_name, 'soup & pasta');
  const unsafePin = scopedDossier.ranked_pins.find((p) => p.pin_id === '77700000000002');
  assert.equal(unsafePin.destination_url, '', 'Encoded javascript: destination_url must be sanitized to empty after decodeHtmlEntities');

  // Workspace-scoped getDomainDeepDossier master query uses workspace_newborn_pins + workspace_creator_tracked_pins (0 newborn_candidates)
  const wsMasterSql = createMockSql(() => []);
  await getDomainDeepDossier(wsMasterSql, 'ws1-serp-blog.com', { workspaceId: 2, fastPath: true });
  const umpCall = wsMasterSql.calls.find((c) => c.sql.includes('WITH ws_pin_scope AS'));
  assert.ok(umpCall, 'Must query universal_master_pins when folderId/keywordId are null');
  assert.ok(umpCall.sql.includes('FROM workspace_newborn_pins wnp'), 'Must scope via workspace_newborn_pins');
  assert.ok(umpCall.sql.includes('FROM workspace_creator_tracked_pins wctp'), 'Must scope via workspace_creator_tracked_pins');
  assert.equal(/\bnewborn_candidates\b/i.test(umpCall.sql), false, 'Must NEVER reference dropped newborn_candidates');

  const decodedBp = await generateDomainArbitrageBlueprint(footprintSql, 'ws1-serp-blog.com', { workspaceId: 2, keywordId: 55, fastPath: true });
  assert.equal(decodedBp.top_articles[0].sample_url, 'https://ws1-serp-blog.com/pasta-bowl?utm=1&ref=pin');
  assert.deepEqual(decodedBp.top_articles[0].target_keywords, ['soup & pasta']);
  assert.deepEqual(decodedBp.visual_tags_checklist.map((t) => t.tag), ['Mac & Cheese', 'Garlic & Herb']);
  assert.ok(decodedBp.markdown_blueprint.includes('Mac & Cheese'));
  assert.equal(decodedBp.markdown_blueprint.includes('&amp;'), false);
}

export async function runIgnoredPinsScopingTests() {
  const folderScopedSql = createMockSql(() => []);
  await listDomainsIntelligence(folderScopedSql, { workspaceId: 2, folderId: 7, limit: 25 });
  const folderAggCall = folderScopedSql.calls.find(
    (c) => c.sql.includes('FROM keyword_serp_positions ksp') && c.sql.includes('campaign_tracked_pins ctp')
  );
  assert.ok(folderAggCall, 'Folder-scoped listDomainsIntelligence must execute scoped_pins aggregation query');
  assert.ok(
    folderAggCall.sql.includes('kip.workspace_id = ksp.workspace_id') &&
    folderAggCall.sql.includes('ksp.workspace_id =') &&
    folderAggCall.values.includes(2),
    'Folder-scoped listDomainsIntelligence must scope keyword_ignored_pins via kip.workspace_id = ksp.workspace_id for workspaceId=2'
  );

  const unfilteredSql = createMockSql(() => []);
  await listDomainsIntelligence(unfilteredSql, { workspaceId: 2, folderId: null, limit: 25 });
  const unfilteredAggCall = unfilteredSql.calls.find(
    (c) => c.sql.includes('FROM keyword_serp_positions ksp') && c.sql.includes('JOIN universal_master_pins ump')
  );
  assert.ok(unfilteredAggCall, 'Unfiltered listDomainsIntelligence must execute workspace-scoped aggregation query');
  assert.ok(
    (unfilteredAggCall.sql.includes('kip.workspace_id = ksp.workspace_id') || /kip\.workspace_id\s*=\s*\$\d+/.test(unfilteredAggCall.sql)) &&
    unfilteredAggCall.sql.includes('ksp.workspace_id =') &&
    unfilteredAggCall.values.includes(2),
    'Unfiltered listDomainsIntelligence must scope keyword_ignored_pins for workspaceId=2'
  );

  const rollupSql = createMockSql((q) => {
    if (q.includes('SELECT id FROM workspaces')) {
      return [{ id: 1 }, { id: 2 }];
    }
    if (q.includes('INSERT INTO domain_intelligence_rollup')) {
      return [{ domain: 'example.com' }];
    }
    return [];
  });
  const refreshed = await refreshDomainIntelligenceRollup(rollupSql);
  assert.equal(refreshed.success, true);
  assert.equal(refreshed.workspaces_refreshed, 2);
  const rollupInsertCalls = rollupSql.calls.filter((c) => c.sql.includes('INSERT INTO domain_intelligence_rollup'));
  assert.equal(rollupInsertCalls.length, 2, 'refreshDomainIntelligenceRollup must materialize per-workspace rollups for every workspace');
  for (const call of rollupInsertCalls) {
    assert.ok(
      (call.sql.includes('kip.workspace_id = ksp.workspace_id') || /kip\.workspace_id\s*=\s*\$\d+/.test(call.sql)) &&
      call.sql.includes('kip.keyword_id = ksp.keyword_id') &&
      call.sql.includes('kip.pin_id = ksp.pin_id'),
      'Per-workspace rollup must exclude tombstoned pins strictly within the workspace'
    );
  }
}
