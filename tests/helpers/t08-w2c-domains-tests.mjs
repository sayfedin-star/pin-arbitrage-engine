/**
 * tests/helpers/t08-w2c-domains-tests.mjs
 *
 * Wave 2 Track 2C behavioral verification for Domain Intelligence (`/domains` & `/domains/:domain`):
 * - `'uploaded by user'` intact/visible/clickable in `All` & `Linkless` with badge `'organic_unlinked'`,
 *   excluded ONLY from external KPI summary counters (`Ranked Domains`, `Top-5 Share`, `Multi-Account Domains`)
 * - 100% external websites visible; excludes ONLY Pinterest internal hosts
 * - WHOIS persistence writes `domain_created_at` & `domain_expires_at` with COALESCE NULL-wipe protection
 * - Ad-network persistence protects resolved `ad_network` & `ads_txt_status` from BOTH `'failed'` AND `'protected'`
 * - Sticky `is_displaced` clearance on active SERP rank + explicit `workspaceId` + `domainIntelligenceCache`
 * - Dossier/UI cleanup: `Total Daily Velocity`, zero `Sybil / PBN` banner, zero duplicate `Top Keywords`,
 *   zero food-hardcoded stopwords (`recipe`/`recipes`), canonical `/keywords/:slug` & `/creators/@username`
 */

import assert from 'node:assert/strict';

import { fetchAndCacheDomainAge } from '../../src/modules/domains/whois-resolver.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../src/modules/domains/ad-network-fetcher.mjs';
import { buildDomainAggregationCtes } from '../../src/modules/domains/rollup-sql-builders.mjs';
import { formatDomainsLeaderboardResponse } from '../../src/modules/domains/rollup-filter-format.mjs';
import { buildVisualDnaProfile } from '../../src/modules/domains/dossier-blueprint-visual-dna.mjs';
import { consolidateDomainPins } from '../../src/modules/domains/dossier-blueprint-aggregators.mjs';
import {
  queryDomainSerpPins,
  queryDomainMasterPins
} from '../../src/modules/domains/dossier-blueprint-queries.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';
import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import {
  domainIntelligenceCache,
  invalidateWorkspaceCaches
} from '../../src/lib/cache-registry.mjs';
import {
  TEST_API_KEY,
  createMockSql
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './ui-shell-alpine-audit.mjs';

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export async function runWave2CDomainsBehavioralTests() {
  // 1. WHOIS persistence writes domain_created_at & domain_expires_at with COALESCE NULL-wipe protection
  const whoisSql = createMockSql((q) => {
    if (/INSERT INTO domain_facts/i.test(q)) {
      return [{
        domain: 'makerblog.com',
        domain_created_at: '2018-04-12T00:00:00.000Z',
        domain_expires_at: '2028-04-12T00:00:00.000Z',
        age_days: 2900,
        age_years: 7.94,
        lookup_source: 'rdap',
        lookup_status: 'resolved'
      }];
    }
    return [];
  });
  const whoisRes = await fetchAndCacheDomainAge(whoisSql, 'makerblog.com', {
    forceRefresh: true,
    workspaceId: 2,
    resolveDatesFn: async () => ({
      created: '2018-04-12T00:00:00.000Z',
      updated: '2025-01-10T00:00:00.000Z',
      expires: '2028-04-12T00:00:00.000Z',
      source: 'rdap'
    })
  });
  assert.equal(whoisRes.domain_created_at, '2018-04-12T00:00:00.000Z');
  assert.equal(whoisRes.domain_expires_at, '2028-04-12T00:00:00.000Z');
  const whoisInsert = whoisSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
  assert.ok(whoisInsert, 'WHOIS must persist into domain_facts');
  assert.match(whoisInsert.sql, /domain_created_at[\s\S]*domain_expires_at/i);
  assert.match(whoisInsert.sql, /domain_created_at\s*=\s*COALESCE\(/i, 'WHOIS ON CONFLICT must protect domain_created_at with COALESCE');
  assert.match(whoisInsert.sql, /domain_expires_at\s*=\s*COALESCE\(EXCLUDED\.domain_expires_at,\s*domain_facts\.domain_expires_at\)/i, 'WHOIS ON CONFLICT must protect domain_expires_at with COALESCE');
  assert.ok(whoisInsert.values.includes(2), 'WHOIS enrichment scope must receive explicit workspaceId');

  // 2. Ad-network persistence protects resolved network from BOTH transient 'failed' AND Cloudflare 'protected'
  for (const transientStatus of ['failed', 'protected']) {
    const adSql = createMockSql((q) => {
      if (/SELECT[\s\S]*FROM domain_facts/i.test(q)) {
        return [{
          domain: 'mediavine-site.com',
          current_ad_network: 'mediavine',
          ad_network: 'mediavine',
          ad_manager_domain: 'mediavine.com',
          primary_pub_id: 'mv_123',
          ads_txt_status: 'resolved',
          ad_network_history: [],
          ads_checked_at: '2020-01-01T00:00:00.000Z',
          checked_at: '2020-01-01T00:00:00.000Z'
        }];
      }
      if (/INSERT INTO domain_facts/i.test(q)) {
        return [{
          domain: 'mediavine-site.com',
          ad_network: 'mediavine',
          current_ad_network: 'mediavine',
          ads_txt_status: 'resolved',
          ad_network_history: []
        }];
      }
      return [];
    });
    const adRes = await fetchAndCacheDomainAdNetwork(adSql, 'mediavine-site.com', {
      forceRefresh: true,
      workspaceId: 2,
      fetchAdsTxtFn: async () => ({ ok: false, status: transientStatus, content: '', httpStatus: transientStatus === 'protected' ? 403 : 503 })
    });
    assert.equal(adRes.ad_network, 'mediavine', `Resolved ad_network must survive transient ${transientStatus} response`);
    const adInsert = adSql.calls.find((c) => /INSERT INTO domain_facts/i.test(c.sql));
    assert.ok(adInsert, `Ad-network upsert SQL must run for ${transientStatus}`);
    assert.match(adInsert.sql, /EXCLUDED\.ad_network\s+IN\s*\('failed',\s*'protected',\s*'unchecked'\)/i, 'ON CONFLICT must guard resolved ad_network against BOTH failed and protected');
    assert.match(adInsert.sql, /EXCLUDED\.ads_txt_status\s+IN\s*\('failed',\s*'protected',\s*'pending'\)/i, 'ON CONFLICT must guard resolved ads_txt_status against BOTH failed and protected');
  }

  // 3. 'uploaded by user' -> 'organic_unlinked' intact in list, excluded ONLY from external KPI summary counters
  const lb = formatDomainsLeaderboardResponse([
    { domain: 'uploaded by user', total_pins: 100, ranked_pins: 100, top10_pins: 90, total_saves: 50000, total_repins: 1800, accounts_count: 15, ad_network: 'unmonetized', total_filtered_domains: 3, external_ranked_domains: 2, global_top10_slots: 20, top5_global_slots: 20 },
    { domain: 'youtube.com', total_pins: 20, ranked_pins: 15, top10_pins: 15, total_saves: 8000, total_repins: 400, accounts_count: 3, ad_network: 'unmonetized', total_filtered_domains: 3, external_ranked_domains: 2, global_top10_slots: 20, top5_global_slots: 20 },
    { domain: 'etsy.com', total_pins: 10, ranked_pins: 5, top10_pins: 5, total_saves: 4000, total_repins: 200, accounts_count: 1, ad_network: 'unmonetized', total_filtered_domains: 3, external_ranked_domains: 2, global_top10_slots: 20, top5_global_slots: 20 }
  ], { page: 1, limit: 25 });
  const linklessRow = lb.domains.find((d) => d.domain === 'uploaded by user');
  assert.ok(linklessRow, 'uploaded by user must remain 100% intact in formatted leaderboard');
  assert.equal(linklessRow.ad_network, 'organic_unlinked', 'Linkless organic vault must be classified as organic_unlinked');
  assert.equal(linklessRow.age_status, 'organic_unlinked');
  assert.equal(lb.overview.total_domains, 2, 'uploaded by user must be excluded from external Ranked Domains KPI counter');
  assert.equal(lb.overview.multi_account_count, undefined);

  const flattenFrag = (node) => {
    if (!node || typeof node !== 'object' || !Array.isArray(node.strings)) return String(node || '');
    return node.strings.reduce((acc, s, i) => acc + s + (i < (node.values || []).length ? flattenFrag(node.values[i]) : ''), '');
  };
  const cteText = flattenFrag(buildDomainAggregationCtes({ workspaceId: 2, fId: null, kId: null, referenceTime: '2026-06-01T00:00:00Z' }));
  assert.match(cteText, /COALESCE\(is_displaced,\s*FALSE\)\s*AND\s*active_rank\s*IS\s*NULL/i, 'Sticky is_displaced must clear whenever an active SERP rank exists');
  assert.match(cteText, /LEAST\(NULLIF\(ksp\.rank_position,\s*0\),\s*NULLIF\(ksp\.guest_rank_position,\s*0\)\)/i, 'Domain CTE must consider both Auth and Guest active SERP ranks');

  // Behavioral sticky is_displaced clearance & #34 Fix #2: preserve NULL Day-1 velocity (never coerce to 0)
  const consolidated = consolidateDomainPins({
    serpPins: [
      { pin_id: '701', keyword_id: 1, keyword_name: 'Old Keyword', is_displaced: true, last_known_rank: 5, saves: 300, velocity: 10, destination_url: 'https://makerblog.com/post-a' },
      { pin_id: '701', keyword_id: 2, keyword_name: 'Active Keyword', is_displaced: false, guest_rank_position: 4, saves: 300, velocity: 10, destination_url: 'https://makerblog.com/post-a' },
      { pin_id: '702', keyword_id: 2, keyword_name: 'Active Keyword', is_displaced: false, rank_position: 2, saves: 150, velocity: null, repin_velocity: null, destination_url: 'https://makerblog.com/post-b' }
    ]
  });
  const consolidatedPin = consolidated.pinsMap.get('701');
  assert.ok(consolidatedPin);
  assert.equal(consolidatedPin.best_rank, 4);
  assert.equal(consolidatedPin.is_displaced, false, 'Active Guest/Auth SERP rank must clear sticky is_displaced');
  const day1DomainPin = consolidated.pinsMap.get('702');
  assert.equal(day1DomainPin.velocity, null, 'Day-1 NULL pin velocity must remain null (not fake 0)');
  assert.equal(day1DomainPin.repin_velocity, null, 'Day-1 NULL pin repin_velocity must remain null');
  assert.deepEqual([day1DomainPin.gains_5d, day1DomainPin.gains_10d, day1DomainPin.gains_15d], [undefined, undefined, undefined], 'Retired gains_5d/10d/15d must be absent');
  const kw2Entry = consolidated.keywordMatrixMap.get(2);
  assert.equal(kw2Entry.slots_detail, undefined, 'Retired slots_detail must be removed in favor of compact slot_refs');
  const day1SlotRef = kw2Entry.slot_refs.find((s) => s.pin_id === '702');
  assert.deepEqual(day1SlotRef, {
    pin_id: '702', rank_position: 2, guest_rank_position: null, is_displaced: false, serp_presence: 'auth_only',
    last_known_rank: null, last_known_guest_rank: null, displaced_origin: null
  });

  // #34 Fix #6: Campaign-scoped domain SQL enforces composite workspace_id on keyword_folder_items & unfoldered Newborn provenance
  const folderCteText = flattenFrag(buildDomainAggregationCtes({ workspaceId: 2, fId: 7, kId: null, referenceTime: '2026-06-01T00:00:00Z' }));
  assert.match(folderCteText, /FROM keyword_folder_items[\s\S]{0,300}workspace_id\s*=/i, 'Folder rollup CTE must scope keyword_folder_items by workspace_id');
  assert.match(folderCteText, /wnp\.folder_id IS NULL[\s\S]{0,300}wnp\.source_keyword_id IS NOT NULL/i, 'Folder rollup CTE must match unfoldered campaign Newborn pins via source_keyword_id');
  const dossierFolderSql = createMockSql(() => []);
  await queryDomainSerpPins(dossierFolderSql, { cleanDomain: 'makerblog.com', isOrganicVault: false, fId: 7, kId: null, wid: 2, guardQueryTimeout: (e) => { throw e; } });
  await queryDomainMasterPins(dossierFolderSql, { cleanDomain: 'makerblog.com', isOrganicVault: false, fId: 7, kId: null, wid: 2, guardQueryTimeout: (e) => { throw e; } });
  assert.match(dossierFolderSql.calls[0].sql, /FROM keyword_folder_items[\s\S]{0,300}workspace_id\s*=/i, 'Dossier SERP query must scope keyword_folder_items by workspace_id');
  assert.match(dossierFolderSql.calls[1].sql, /wnp\.folder_id IS NULL[\s\S]{0,300}wnp\.source_keyword_id IS NOT NULL/i, 'Dossier master query must match unfoldered campaign Newborn pins');

  // 4. Niche-agnostic title patterns: 'recipe' & 'recipes' are NOT hardcoded stopwords
  const dna = buildVisualDnaProfile([
    { title: 'Easy Summer Recipe Ideas', save_count: 500, daily_save_velocity: 20 },
    { title: 'Healthy Dinner Recipes Plan', save_count: 400, daily_save_velocity: 18 }
  ]);
  const patternTokens = (dna.top_title_keywords || []).map((p) => String(p.word || '').toLowerCase());
  assert.ok(
    patternTokens.includes('recipe') && patternTokens.includes('recipes'),
    'Food words recipe/recipes must NOT be stripped as hardcoded niche stopwords'
  );

  // 5. domainIntelligenceCache wired with ws:${wid}: isolation & clean invalidation + linkless dossier 200
  invalidateWorkspaceCaches(1);
  invalidateWorkspaceCaches(2);
  let domainListHits = 0;
  const routeSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES;
    if (/domain_intelligence_rollup/i.test(q)) {
      domainListHits += 1;
      return [
        {
          domain: 'uploaded by user',
          total_pins: 12,
          ranked_pins: 10,
          total_saves: 5000,
          total_repins: 600,
          daily_saves_velocity: 40,
          ad_network: 'organic_unlinked',
          total_filtered_domains: 2
        },
        {
          domain: 'youtube.com',
          total_pins: 8,
          ranked_pins: 8,
          total_saves: 3000,
          total_repins: 200,
          daily_saves_velocity: 25,
          ad_network: 'unmonetized',
          total_filtered_domains: 2
        }
      ];
    }
    return [];
  });
  const app = await createPooledTestApp({ sql: routeSql });
  try {
    const ws2Headers = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' };
    const r1 = await app.inject({ method: 'GET', url: '/api/domains', headers: ws2Headers });
    assert.equal(r1.statusCode, 200);
    const hitsAfterFirst = domainListHits;
    const r2 = await app.inject({ method: 'GET', url: '/api/domains', headers: ws2Headers });
    assert.equal(r2.statusCode, 200);
    assert.equal(domainListHits, hitsAfterFirst, 'Second /api/domains call must hit workspace-scoped domainIntelligenceCache');
    assert.ok(domainIntelligenceCache.size >= 1, 'domainIntelligenceCache must hold ws:2: entry');
    invalidateWorkspaceCaches(2);
    const r3 = await app.inject({ method: 'GET', url: '/api/domains', headers: ws2Headers });
    assert.equal(r3.statusCode, 200);
    assert.ok(domainListHits > hitsAfterFirst, 'invalidateWorkspaceCaches(2) must evict WS2 domainIntelligenceCache entry');
  } finally {
    await app.close();
  }

  // 6. Domains UI HTML + VM: Total Daily Velocity, organic_unlinked label, external KPI exclusion, no Sybil/PBN, canonical links
  const domainsHtml = getDomainsPageHtml('', '');
  assert.ok(domainsHtml.includes('Total Daily Velocity'), 'Domains UI must label velocity honestly as Total Daily Velocity');
  assert.equal(domainsHtml.includes('Sybil / PBN'), false, 'False-positive Sybil / PBN banner must be removed');
  assert.equal(domainsHtml.includes('>Blueprint<') || domainsHtml.includes('>Open<'), false, 'Blueprint/Open buttons must be removed from Domains UI');

  const rig = instantiateStudioWithShell({
    shellCode: PAE_SHELL_TEXT,
    cmdCode: getClientJsAsset('command-palette').code,
    studioCode: getClientJsAsset('domains').code,
    factoryExpr: 'window.domainsApp()',
    pathname: '/domains',
    pageData: { initialDomain: '', folderId: '' }
  });
  const vm = rig.appInstance;
  assert.equal(vm.getAdNetworkBadgeText('organic_unlinked'), 'Organic / Linkless');
  assert.equal(vm.getKeywordHref('sourdough-bread-tips'), '/keywords/sourdough-bread-tips');
  assert.equal(vm.getCreatorHref, undefined, 'Dead getCreatorHref wrapper must be removed');
  assert.equal(vm.getCreatorNavHref('artisan_baker'), 'https://www.pinterest.com/artisan_baker/', 'Untracked handle must route externally via getCreatorNavHref');
  assert.equal(vm.getCreatorNavHref('artisan_baker', { is_tracked_in_workspace: true, is_personal_account: false }, 'account'), '/creators/@artisan_baker');
  assert.equal(vm.getCreatorNavHref('gone_404', { is_tracked_in_workspace: true, is_removed_404: true, profile_status: 'removed_404' }, 'account'), 'https://www.pinterest.com/gone_404/');
  assert.equal(vm.canTrackCreatorInline('gone_404', { is_removed_404: true, profile_status: 'removed_404' }, 'account'), false, 'removed_404 creators must not expose + Track Creator');
  assert.ok(domainsHtml.includes("getCreatorNavHref(acc.username, acc, 'account')"), 'Domains accounts profile link must delegate to getCreatorNavHref');
  assert.equal(vm.isOrganicDomain('uploaded by user'), true);
  assert.equal(vm.isOrganicDomain('youtube.com'), false);
  assert.equal(vm.formatVelocity(null), '—', 'NULL Day-1 velocity must render em-dash');
  const domainsMainHtml = domainsHtml.slice(domainsHtml.indexOf('<main'), domainsHtml.indexOf('</main>'));
  assert.equal(/<a\b[^>]*@click\.prevent=/i.test(domainsMainHtml), false, 'Domains <main> HTML must not hijack modifier-click on <a> links');
  let closeCalled = 0;
  let prevented = 0;
  vm.closeDossier = () => { closeCalled += 1; };
  vm.onCloseDossierLinkClick({ metaKey: true, button: 0, preventDefault: () => { prevented += 1; } });
  assert.equal(closeCalled, 0, 'Cmd+click on Domains breadcrumb must preserve native new-tab navigation');
  assert.equal(prevented, 0);
  vm.onCloseDossierLinkClick({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, button: 0, preventDefault: () => { prevented += 1; } });
  assert.equal(closeCalled, 1);
  assert.equal(prevented, 1);
  assert.ok(domainsHtml.includes("setDomainTypeFilter('linkless')"), 'Domains controls must expose Linkless scope tab');
  assert.ok(domainsHtml.includes("setDomainTypeFilter('all')"), 'Domains controls must expose All scope tab');
}
