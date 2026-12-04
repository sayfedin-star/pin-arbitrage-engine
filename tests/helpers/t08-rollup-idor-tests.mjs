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
  if (!frag || !frag.__sqlFrag) return '';
  let out = frag.strings[0] || '';
  for (let i = 0; i < frag.values.length; i++) {
    const v = frag.values[i];
    out += (v && v.__sqlFrag ? flattenSqlFrag(v) : '?') + (frag.strings[i + 1] || '');
  }
  return out;
}

function collectFragValues(frag) {
  const vals = [];
  for (const v of (frag?.values || [])) {
    if (v && v.__sqlFrag) vals.push(...collectFragValues(v));
    else vals.push(v);
  }
  return vals;
}

export async function runDomainVisibilityAndRollupTests() {
  const ctes = buildDomainAggregationCtes({
    fId: null,
    kId: null,
    pillar: 'all',
    searchPattern: null,
    minPins: 1,
    preset: 'all',
    adNetwork: 'all',
    referenceTime: '2026-05-01T00:00:00.000Z',
    forRollupRefresh: true
  });
  const flatVals = collectFragValues(ctes);
  const sqlText = flattenSqlFrag(ctes);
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
    if (q.includes('JOIN keyword_serp_positions') && q.includes('kf.workspace_id =')) {
      return vals.includes(1) ? [{ dom: 'ws1-serp-blog.com' }] : [];
    }
    if (q.includes('FROM keyword_folder_items kfi') && q.includes('WHERE kfi.keyword_id =')) {
      const wid = Number(vals[0]);
      const kid = Number(vals[vals.length - 1]);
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
  const umpCall = wsMasterSql.calls.find((c) => c.sql.includes('FROM universal_master_pins ump'));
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
  const folderKipMatch = folderAggCall.sql.match(/kip\.workspace_id = COALESCE\(\$(\d+)::int, 1\)/);
  assert.ok(folderKipMatch, 'Folder-scoped listDomainsIntelligence must scope keyword_ignored_pins via kip.workspace_id = COALESCE($N::int, 1)');
  assert.equal(
    folderAggCall.values[Number(folderKipMatch[1]) - 1],
    2,
    'Folder-scoped listDomainsIntelligence must bind workspaceId=2 to kip.workspace_id'
  );
  assert.equal(
    folderAggCall.sql.includes('kip_a.workspace_id = kf_a.workspace_id'),
    false,
    'Folder-scoped query must use direct workspace scoping rather than global all-workspaces guard'
  );

  const unfilteredSql = createMockSql(() => []);
  await listDomainsIntelligence(unfilteredSql, { workspaceId: 2, folderId: null, limit: 25 });
  const unfilteredAggCall = unfilteredSql.calls.find(
    (c) => c.sql.includes('FROM universal_master_pins ump') && c.sql.includes('LEFT JOIN keyword_serp_positions ksp')
  );
  assert.ok(unfilteredAggCall, 'Unfiltered listDomainsIntelligence must execute unfiltered aggregation query');
  const unfilteredKipMatch = unfilteredAggCall.sql.match(/kip\.workspace_id = COALESCE\(\$(\d+)::int, 1\)/);
  assert.ok(unfilteredKipMatch, 'Unfiltered listDomainsIntelligence must scope keyword_ignored_pins via kip.workspace_id = COALESCE($N::int, 1)');
  assert.equal(
    unfilteredAggCall.values[Number(unfilteredKipMatch[1]) - 1],
    2,
    'Unfiltered listDomainsIntelligence must bind workspaceId=2 to kip.workspace_id'
  );

  const rollupSql = createMockSql((q) => {
    if (q.includes('INSERT INTO domain_intelligence_rollup')) {
      return [{ domain: 'example.com' }];
    }
    return [];
  });
  const refreshed = await refreshDomainIntelligenceRollup(rollupSql);
  assert.equal(refreshed.success, true);
  const rollupInsertCall = rollupSql.calls.find((c) => c.sql.includes('INSERT INTO domain_intelligence_rollup'));
  assert.ok(rollupInsertCall, 'refreshDomainIntelligenceRollup must execute INSERT INTO domain_intelligence_rollup');
  assert.ok(
    rollupInsertCall.sql.includes('JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id') &&
    rollupInsertCall.sql.includes('kip_a.workspace_id = kf_a.workspace_id') &&
    rollupInsertCall.sql.includes('kip_a.keyword_id = ksp.keyword_id') &&
    rollupInsertCall.sql.includes('kip_a.pin_id = ksp.pin_id'),
    'refreshDomainIntelligenceRollup must exclude tombstoned pins only when every tracking workspace tombstoned them'
  );
  assert.equal(
    rollupInsertCall.sql.includes('kip.workspace_id = COALESCE('),
    false,
    'Global shared rollup must not bind a single caller workspaceId'
  );
}
