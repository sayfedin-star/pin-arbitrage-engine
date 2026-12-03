/**
 * tests/08-domains-studio-enrichment.test.mjs
 *
 * Pure behavioral suite for Domain Intelligence Studio:
 * - Explicit Product Visibility Policy: 100% of external websites
 *   (`youtube.com`, `facebook.com`, `instagram.com`, `tiktok.com`,
 *   `amazon.com`, `etsy.com`, `amzn.to`, `bit.ly`, etc.) MUST remain visible.
 *   ONLY Pinterest's own internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`)
 *   are excluded.
 * - Rollup leaderboard, CTE lowercase `'uploaded by user'` parity, `syncSingleDomainRollup`,
 *   `WS1=200 vs WS2=404` IDOR isolation on `/api/domains/dossier` & `/api/domains?keyword_id`,
 *   and scoped cross-footprint queries (`workspace_id`, `keyword_id`, `keyword_ignored_pins`)
 * - Ads.txt `#` comment stripping & `managerdomain=` validation, mocked `fetchAdsTxt`,
 *   mocked `queryWhoisHttpsRdap`, SSRF-guarded `queryWhoisSocket` (0 public IPv4 literals),
 *   batch enrichment `is_complete: false` pagination parity, and niche-agnostic `detectMarketingAngle`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  isPinterestInternalDomain,
  normalizeCleanDomain
} from '../src/modules/domains/domain-constants.mjs';
import {
  buildDomainAggregationCtes,
  listDomainsIntelligence,
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../src/modules/domains/rollup-leaderboard-service.mjs';
import {
  KNOWN_AD_NETWORKS,
  parseAdsTxtContent,
  fetchAdsTxt,
  fetchAndCacheDomainAdNetwork,
  getDatabaseMonetizationStats,
  enrichNextUncheckedAdsBatch
} from '../src/modules/domains/ad-network-service.mjs';
import {
  CRT_SH_MAX_BYTES,
  readBoundedJsonResponse,
  queryWhoisSocket,
  queryWhoisHttpsRdap,
  fetchAndCacheDomainAge,
  getDatabaseEnrichmentStats,
  enrichNextUncheckedBatch
} from '../src/modules/domains/whois-age-service.mjs';
import {
  detectMarketingAngle,
  getDomainDeepDossier,
  generateDomainArbitrageBlueprint
} from '../src/modules/domains/dossier-blueprint-service.mjs';
import { decodeSafeDomainUrl } from '../src/modules/domains/dossier-blueprint-analytics.mjs';
import { consolidateDomainPins } from '../src/modules/domains/dossier-blueprint-aggregators.mjs';
import { queryAllowedDomainSet } from '../src/routes/domains.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

const EXTERNAL_DOMAINS_MUST_STAY_VISIBLE = [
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

describe('08. Domain Visibility Policy, Lowercase Organic Parity & Rollup Leaderboard', () => {
  it('excludes ONLY Pinterest internal domains in buildDomainAggregationCtes, syncSingleDomainRollup, and refreshDomainIntelligenceRollup while canonicalizing lowercase "uploaded by user"', async () => {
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
  });

  it('returns 100% of external platforms in listDomainsIntelligenceFast and enforces WS1=200 vs WS2=404 IDOR + scoped cross-footprint', async () => {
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
  });

  it('scopes keyword_ignored_pins by workspaceId on listDomainsIntelligence (folder-scoped & unfiltered) and uses all-tracking-workspaces guard on refreshDomainIntelligenceRollup (P1-1)', async () => {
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
  });
});

describe('08. Ads.txt Parser, Mocked Fetchers, WHOIS/RDAP Enrichment & Niche-Agnostic Angles', () => {
  it('strips # comments in parseAdsTxtContent, validates managerdomain=, and executes mocked fetchAdsTxt, queryWhoisHttpsRdap & SSRF-guarded queryWhoisSocket', async () => {
    const sqlInternalRe = new RegExp(PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, 'i');
    for (const internalDom of [
      'pinterest.com',
      'www.pinterest.com',
      'pinterest.fr',
      'co.uk.pinterest.com',
      'i.pinimg.com',
      's-media-cache-ak0.pinimg.co.uk',
      'cdn.pinimg.fr',
      'pin.it'
    ]) {
      assert.equal(isPinterestInternalDomain(internalDom), true, `Expected internal domain ${internalDom} excluded`);
      const stripped = internalDom.toLowerCase().replace(/^www\./, '');
      assert.equal(sqlInternalRe.test(stripped), true, `Expected SQL regex to exclude ${internalDom}`);
    }
    for (const externalDom of [...EXTERNAL_DOMAINS_MUST_STAY_VISIBLE, 'uploaded by user']) {
      assert.equal(isPinterestInternalDomain(externalDom), false, `Expected external domain ${externalDom} preserved`);
      assert.equal(sqlInternalRe.test(externalDom.toLowerCase()), false, `Expected SQL regex to preserve ${externalDom}`);
    }
    assert.equal(normalizeCleanDomain('https://amzn.to/3xyz'), 'amzn.to');
    assert.equal(normalizeCleanDomain('https://bit.ly/3xyz'), 'bit.ly');

    // Pinterest internal hosts blocked in enrichment
    const emptySql = createMockSql(() => []);
    assert.equal(await fetchAndCacheDomainAge(emptySql, 'pinterest.com'), null);
    assert.equal(await fetchAndCacheDomainAdNetwork(emptySql, 'i.pinimg.com'), null);

    // Wave 5.4: # comment stripping & managerdomain= validation
    assert.equal(KNOWN_AD_NETWORKS.MEDIAVINE, 'mediavine');
    const commentedOnly = [
      '# Former network: raptive.com, 12345, DIRECT',
      '# mediavine.com, 99999, RESELLER',
      'google.com, pub-1122334455667788, DIRECT, f08c47fec0942fa0 # adsense comment'
    ].join('\n');
    const parsedCommented = parseAdsTxtContent(commentedOnly);
    assert.equal(parsedCommented.network, 'adsense');
    assert.equal(parsedCommented.primary_pub_id, 'pub-1122334455667788');

    const parsedInvalidMgr = parseAdsTxtContent('managerdomain=not a valid domain!!/evil\nmediavine.com, 554433, DIRECT');
    assert.equal(parsedInvalidMgr.manager_domain, 'mediavine.com');
    assert.equal(parsedInvalidMgr.network, 'mediavine');

    const parsedValidMgr = parseAdsTxtContent('managerdomain=scripts.custom-ad-mgr.com\ngoogle.com, pub-1122334455667788, DIRECT');
    assert.equal(parsedValidMgr.manager_domain, 'scripts.custom-ad-mgr.com');

    // Behavioral mocked fetchAdsTxt (200 resolved, HTML Cloudflare challenge -> protected, 404 -> not_found, localhost -> SSRF blocked)
    const ads200 = await fetchAdsTxt('example.com', {
      fetchImpl: async () => new Response('mediavine.com, 554433, DIRECT\n', { status: 200 })
    });
    assert.equal(ads200.ok, true);
    assert.equal(ads200.status, 'resolved');
    assert.match(ads200.content, /mediavine\.com/);

    const adsCf = await fetchAdsTxt('example.com', {
      fetchImpl: async () => new Response('<!DOCTYPE html><html><body>Cloudflare Challenge</body></html>', { status: 200 })
    });
    assert.equal(adsCf.ok, false);
    assert.equal(adsCf.status, 'protected');

    const ads404 = await fetchAdsTxt('example.com', {
      fetchImpl: async () => new Response('Not Found', { status: 404 })
    });
    assert.equal(ads404.ok, true);
    assert.equal(ads404.status, 'not_found');

    const adsSsrf = await fetchAdsTxt('localhost');
    assert.equal(adsSsrf.ok, false);
    assert.equal(adsSsrf.status, 'failed');
    assert.match(adsSsrf.error, /Blocked unsafe target/i);

    // Behavioral readBoundedJsonResponse, mocked queryWhoisHttpsRdap, and SSRF-blocked queryWhoisSocket
    assert.ok(CRT_SH_MAX_BYTES > 0);
    const bounded = await readBoundedJsonResponse(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
      4096
    );
    assert.deepEqual(bounded, { ok: true });

    const rdapOk = await queryWhoisHttpsRdap('example.com', {
      fetchImpl: async () => new Response(JSON.stringify({
        events: [
          { eventAction: 'registration', eventDate: '2018-03-10T00:00:00Z' },
          { eventAction: 'last changed', eventDate: '2026-01-05T00:00:00Z' },
          { eventAction: 'expiration', eventDate: '2029-03-10T00:00:00Z' }
        ]
      }), { status: 200, headers: { 'content-type': 'application/rdap+json' } })
    });
    assert.equal(rdapOk.createdAt, '2018-03-10T00:00:00Z');
    assert.equal(rdapOk.updatedAt, '2026-01-05T00:00:00Z');
    assert.equal(rdapOk.expiresAt, '2029-03-10T00:00:00Z');

    let rdap404Cancelled = false;
    const rdap404 = await queryWhoisHttpsRdap('missing.example', {
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        bodyUsed: false,
        body: { cancel: async () => { rdap404Cancelled = true; } }
      })
    });
    assert.equal(rdap404, null);
    assert.equal(rdap404Cancelled, true);

    assert.equal(await queryWhoisSocket(''), null);
    assert.equal(
      await queryWhoisSocket('example.io', {
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
      }),
      null,
      'WHOIS socket resolving to loopback must fail closed via SSRF guard'
    );
  });

  it('excludes organic vault case-insensitively in stats, preserves is_complete=false on partial-malformed full batch, and keeps detectMarketingAngle niche-agnostic', async () => {
    const whoisStatsSql = createMockSql(() => [{
      total_domains: 5,
      checked_domains: 5,
      resolved_domains: 5,
      failed_domains: 0,
      unchecked_domains: 0,
      percent_complete: 100
    }]);
    await getDatabaseEnrichmentStats(whoisStatsSql);
    assert.ok(whoisStatsSql.calls[0].sql.includes("LOWER(domain) <> 'uploaded by user'"));

    const adsStatsSql = createMockSql(() => [{ total_domains: 5, total_checked: 5 }]);
    await getDatabaseMonetizationStats(adsStatsSql);
    assert.ok(adsStatsSql.calls[0].sql.includes("LOWER(domain) <> 'uploaded by user'"));

    // Wave 5.8 #5: enrichment batches keep is_complete: false when full SQL batch (2/2) had 1 malformed row dropped
    const makeFullBatchWithMalformedSql = (mode) => createMockSql((q) => {
      if (/SELECT agg\.domain/i.test(q)) {
        return [{ domain: 'validblog.com' }, { domain: 'not a valid domain' }];
      }
      if (/FROM domain_intelligence_rollup/i.test(q) && /WHERE domain =/i.test(q)) {
        if (mode === 'whois') {
          return [{
            domain: 'validblog.com',
            age_days: 365,
            age_years: 1.0,
            lookup_status: 'resolved',
            age_status: 'resolved',
            whois_checked_at: new Date().toISOString()
          }];
        }
        return [{
          domain: 'validblog.com',
          ad_network: 'mediavine',
          ads_txt_status: 'found',
          ads_checked_at: new Date().toISOString()
        }];
      }
      if (/AS unchecked_domains|AS total_domains/i.test(q)) {
        return [{
          total_domains: 10,
          resolved_domains: 5,
          failed_domains: 0,
          unchecked_domains: 5,
          checked_domains: 5
        }];
      }
      return [];
    });

    const whoisBatchRes = await enrichNextUncheckedBatch(makeFullBatchWithMalformedSql('whois'), { batchSize: 2, concurrency: 1 });
    assert.equal(whoisBatchRes.batch_size, 1);
    assert.equal(whoisBatchRes.is_complete, false);

    const adsBatchRes = await enrichNextUncheckedAdsBatch(makeFullBatchWithMalformedSql('ads'), { batchSize: 2, concurrency: 1 });
    assert.equal(adsBatchRes.batch_size, 1);
    assert.equal(adsBatchRes.is_complete, false);

    // Wave 5.8 #7: Niche-agnostic detectMarketingAngle + organic vault canonicalization
    const wellnessAngle = detectMarketingAngle({ title: 'Minimalist morning wellness routine' });
    assert.equal(wellnessAngle.angle.includes('Keto'), false);
    const aestheticAngle = detectMarketingAngle({ title: 'Cozy minimalist home decor inspiration' });
    assert.equal(aestheticAngle.angle.includes('Skillet'), false);

    const organicDossier = await getDomainDeepDossier(createMockSql(() => []), 'Uploaded by user');
    assert.equal(organicDossier.domain, 'uploaded by user');
    assert.equal(organicDossier.age_info.domain, 'uploaded by user');
    assert.equal(organicDossier.ad_info.domain, 'uploaded by user');

    const bp = await generateDomainArbitrageBlueprint(createMockSql(() => []), 'etsy.com', { workspaceId: 1 });
    assert.ok(bp && bp.domain === 'etsy.com');
  });

  it('Phase 4A.6 P2-4: sanitizes image_url and destination_url across Domain Dossier ranked_pins, catalog_pins, and money_urls while preserving valid CDN URLs', () => {
    const validImg = 'https://i.pinimg.com/736x/aa/bb/domain-safe.jpg';
    const validDest = 'https://example.com/article?a=1&b=2';

    assert.equal(decodeSafeDomainUrl('javascript:alert(1)'), '');
    assert.equal(decodeSafeDomainUrl('&#106;avascript:alert(1)'), '');
    assert.equal(decodeSafeDomainUrl('java&#x09;script:alert(1)'), '');
    assert.equal(decodeSafeDomainUrl('//evil.example.com/xss.jpg'), '');
    assert.equal(decodeSafeDomainUrl(validImg), validImg);

    const { pinsMap, catalogOnlyVisualPins } = consolidateDomainPins({
      serpPins: [
        {
          pin_id: '701000000001',
          keyword_id: 10,
          keyword_name: 'boho decor',
          rank_position: 1,
          title: 'Poison SERP Pin',
          image_url: '&#106;avascript:alert(1)',
          destination_url: 'java&#x09;script:alert(2)',
          saves: 500
        },
        {
          pin_id: '701000000002',
          keyword_id: 10,
          keyword_name: 'boho decor',
          rank_position: 2,
          title: 'Safe SERP Pin',
          image_url: validImg,
          destination_url: 'https://example.com/article?a=1&amp;b=2',
          saves: 400
        }
      ],
      umpPins: [
        // Attempt to overwrite empty image_url on existing SERP pin with poisoned image_url
        {
          pin_id: '701000000001',
          title: 'Poison Master Merge',
          image_url: 'java&#x09;script:alert(3)',
          destination_url: 'javascript:alert(4)',
          saves: 500
        },
        // Catalog-only pin with poisoned image_url should be sanitized (and filtered out of visual pins)
        {
          pin_id: '701000000003',
          title: 'Poison Catalog Pin',
          image_url: 'javascript:alert(5)',
          destination_url: '&#106;avascript:alert(6)',
          saves: 300
        },
        // Catalog-only pin with valid CDN image_url should stay visible
        {
          pin_id: '701000000004',
          title: 'Safe Catalog Pin',
          image_url: validImg,
          destination_url: validDest,
          saves: 250
        }
      ]
    });

    assert.equal(pinsMap.get('701000000001').image_url, '');
    assert.equal(pinsMap.get('701000000001').destination_url, '');
    assert.equal(pinsMap.get('701000000002').image_url, validImg);
    assert.equal(pinsMap.get('701000000002').destination_url, validDest);
    assert.equal(catalogOnlyVisualPins.length, 1);
    assert.equal(catalogOnlyVisualPins[0].pin_id, '701000000004');
    assert.equal(catalogOnlyVisualPins[0].image_url, validImg);
    assert.equal(/javascript:|&#106;/i.test(JSON.stringify([...pinsMap.values(), ...catalogOnlyVisualPins])), false);
  });
});
