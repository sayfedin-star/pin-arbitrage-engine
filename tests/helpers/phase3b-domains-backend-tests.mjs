/**
 * tests/helpers/phase3b-domains-backend-tests.mjs
 *
 * Comprehensive behavioral verification for PAE V6 Phase 3B Backend Domain Intelligence (< 440 LOC):
 * - Pillar 3B-1: External-only KPIs, passive multiAccountDomains passthrough, linkless upload-board
 *   dossier (HTTP 200, no synthetic URLs), sticky is_displaced clearance, authentic Ex-<Network>.
 * - Pillar 3B-2: Deterministic verified ownership (0 handle-substring / >=40% heuristics), shared-host
 *   rejection, cold-cache lazy self-warming across all 3 paths, dynamic scope owner parity, zero-404
 *   creator status flags across all 6 surfaces (+ Fastify schema preservation), 1:1 Dossier KPI parity.
 * - Pillar 3B-3: Zero-DDL velocity sentinel (-1 -> null, measured 0 preserved) across ALL 5 rollup
 *   readers, independent Saves & Daily Velocity AND/OR filters + legacy compat, 10k limit + >200 bypass.
 */

import assert from 'node:assert/strict';

import { normalizeRollupVelocity, sanitizeAuthenticAdSwitch } from '../../src/modules/domains/domain-velocity-sentinel.mjs';
import { listDomainsIntelligenceFast, refreshDomainIntelligenceRollup } from '../../src/modules/domains/rollup-leaderboard-service.mjs';
import { buildDomainAdWhereSql, buildDomainAggregationCtes } from '../../src/modules/domains/rollup-sql-builders.mjs';
import { warmWorkspaceDomainOwnersCache } from '../../src/modules/domains/domain-official-owners-cache.mjs';
import { buildModularFilterAndSortSql, formatDomainsLeaderboardResponse } from '../../src/modules/domains/rollup-filter-format.mjs';
import { execComposedSql } from '../../src/lib/sql-fragments.mjs';
import { getDomainDeepDossier } from '../../src/modules/domains/dossier-blueprint-service.mjs';
import { fetchDomainRollupFastPath } from '../../src/modules/domains/dossier-facts-enrich.mjs';
import { buildVisualDnaProfile } from '../../src/modules/domains/dossier-blueprint-visual-dna.mjs';
import { loadPinMasterAndDomainSummary, buildDomainSummaryPayload } from '../../src/modules/pins/dossier-domain-summary.mjs';
import { listWatchlist } from '../../src/modules/workspaces/watchlist-queries.mjs';
import { listFolderPinnedDomains } from '../../src/modules/keywords/folders-pruning.mjs';
import { searchMultiEntityAutocomplete } from '../../src/modules/search/autocomplete-service.mjs';
import { domainIntelligenceCache, invalidateWorkspaceCaches } from '../../src/lib/cache-registry.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

function flattenFrag(frag) {
  let sqlText = '';
  let values = [];
  execComposedSql((strings, ...vals) => {
    sqlText = strings.join('?');
    values = vals;
    return [];
  }, ['', ''], frag);
  return { sqlText, values };
}

export async function runPillar3B1KpisLinklessAndSwitchesTests() {
  const sharedStats = {
    total_filtered_domains: 3, external_ranked_domains: 2, global_top10_slots: 10,
    top5_global_slots: 10, baby_giants_count: 1, global_avg_multiplier: 3.25
  };
  const lb = formatDomainsLeaderboardResponse([
    { domain: 'uploaded by user', total_pins: 80, unique_urls: 5, pins_per_url: 16, top10_pins: 40, total_saves: 45000, daily_saves_velocity: -1, avg_velocity: -1, ad_network: 'unmonetized', previous_ad_network: 'ezoic', ad_switched_at: '2026-01-01T00:00:00Z', ...sharedStats },
    { domain: 'legitswitch.com', total_pins: 20, unique_urls: 5, pins_per_url: 4.0, top10_pins: 6, total_saves: 12000, daily_saves_velocity: 0, avg_velocity: 0, ad_network: 'mediavine', previous_ad_network: 'ezoic', ad_switched_at: '2026-03-01T00:00:00Z', ...sharedStats },
    { domain: 'falseswitch.com', total_pins: 10, unique_urls: 5, pins_per_url: 2.0, top10_pins: 4, total_saves: 3000, daily_saves_velocity: -1, avg_velocity: -1, ad_network: 'mediavine', previous_ad_network: 'protected', ad_switched_at: '2026-03-02T00:00:00Z', ...sharedStats }
  ], { page: 1, limit: 50 });

  assert.deepEqual(
    [lb.overview.total_domains, lb.overview.top5_monopoly_pct, lb.overview.baby_giants_count, lb.overview.avg_pins_per_url, lb.overview.multi_account_count],
    [2, 100, 1, 3.25, undefined]
  );

  const linkless = lb.domains.find((d) => d.domain === 'uploaded by user');
  assert.deepEqual(
    [linkless.unique_urls, linkless.pins_per_url, linkless.age_status, linkless.ad_network, linkless.ads_txt_status, linkless.previous_ad_network, linkless.daily_saves_velocity, linkless.avg_velocity],
    [0, null, 'organic_unlinked', 'organic_unlinked', 'organic_unlinked', null, null, null]
  );

  const legit = lb.domains.find((d) => d.domain === 'legitswitch.com');
  assert.equal(legit.daily_saves_velocity, 0, 'Measured 0 velocity must remain 0');
  assert.equal(legit.previous_ad_network, 'ezoic', 'Authentic resolved->resolved switch must remain intact');

  const fakeSw = lb.domains.find((d) => d.domain === 'falseswitch.com');
  assert.deepEqual([fakeSw.previous_ad_network, fakeSw.ad_switched_at, fakeSw.daily_saves_velocity], [null, null, null]);

  assert.deepEqual(sanitizeAuthenticAdSwitch('raptive', 'mediavine', '2026-04-01T00:00:00Z'), { previous_ad_network: 'mediavine', ad_switched_at: '2026-04-01T00:00:00Z' });
  assert.deepEqual(sanitizeAuthenticAdSwitch('mediavine', 'mediavine', '2026-04-01T00:00:00Z'), { previous_ad_network: null, ad_switched_at: null });
  assert.deepEqual(sanitizeAuthenticAdSwitch('protected', 'mediavine', '2026-04-01T00:00:00Z'), { previous_ad_network: null, ad_switched_at: null });
  assert.deepEqual(sanitizeAuthenticAdSwitch('mediavine', 'failed', '2026-04-01T00:00:00Z'), { previous_ad_network: null, ad_switched_at: null });
  assert.deepEqual(sanitizeAuthenticAdSwitch('mediavine', 'affiliate_only', '2026-04-01T00:00:00Z'), { previous_ad_network: null, ad_switched_at: null });
  assert.deepEqual(sanitizeAuthenticAdSwitch('affiliate_only', 'mediavine', '2026-04-01T00:00:00Z'), { previous_ad_network: null, ad_switched_at: null });
  const { sqlText: switchedSql } = flattenFrag(buildDomainAdWhereSql({ adNetwork: 'switched', alias: 'r' }));
  assert.equal((switchedSql.match(/'affiliate_only'/g) || []).length, 2, 'SQL switched predicate must exclude affiliate_only on both sides');

  // 48h-old protected ads.txt must be due under unified 24h cooldown & suppress non-resolved previous_ad_network
  const oldProtectedTs = new Date(Date.now() - (48 * 3600 * 1000)).toISOString();
  const factsSql = createMockSql(() => [{
    domain: 'shieldedsite.com', ad_network: 'protected', current_ad_network: 'protected',
    previous_ad_network: 'failed', ad_switched_at: '2026-02-01T00:00:00Z',
    ads_txt_status: 'protected', ads_checked_at: oldProtectedTs,
    age_status: 'resolved', lookup_status: 'resolved', age_days: 400, age_years: 1.1
  }]);
  const { adInfo } = await fetchDomainRollupFastPath(factsSql, 'shieldedsite.com');
  assert.equal(adInfo.needs_enrichment, true, '48h-old protected domain must be due (>24h cooldown)');
  assert.equal(adInfo.previous_ad_network, null);

  // Linkless dossier HTTP 200 + upload boards (no synthetic URLs) + sticky displaced clearance on active guest rank
  const linklessSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return WORKSPACES;
    if (/\bAS allowed\b/i.test(q)) return [{ allowed: true }];
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
      return [
        { pin_id: '8800000001', keyword_id: 11, keyword_name: 'cozy living room', rank_position: null, guest_rank_position: 3, is_displaced: true, title: 'Warm Neutral Room', board_name: 'Cozy Home Ideas', creator_username: 'cozy_pinner', saves: 600, velocity: null },
        { pin_id: '8800000002', keyword_id: 11, keyword_name: 'cozy living room', rank_position: 5, is_displaced: false, title: 'Cozy Rug Pairing', board_name: 'Cozy Home Ideas', creator_username: 'cozy_pinner', saves: 400, velocity: null }
      ];
    }
    return [];
  });
  const app = await createPooledTestApp({ sql: linklessSql });
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/domains/dossier?domain=uploaded%20by%20user',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.domain, 'uploaded by user');
    assert.deepEqual(
      [body.summary.is_organic_vault, body.summary.unique_urls, body.summary.pins_per_url, body.summary.upload_boards_count, body.summary.displaced_pins_count, body.summary.active_pins_count, body.summary.total_daily_velocity],
      [true, 0, null, 1, 0, 2, null]
    );
    assert.equal(body.money_urls.length, 1);
    assert.equal(body.money_urls[0].is_upload_board, true);
    assert.equal(body.money_urls[0].sample_url, null, 'Linkless upload boards must NEVER synthesize URLs');
    assert.equal(body.money_urls[0].board_name, 'Cozy Home Ideas');
    assert.equal(body.money_urls[0].daily_velocity, null);
  } finally {
    await app.close();
  }
}

export async function runPillar3B2OwnershipColdWarmAndSixSurfacesTests() {
  // 1. Rollup SQL retires is_brand_account, orders sample_accounts by cumulative saves DESC, evaluates dynamic owner signals
  const { sqlText: rollupCteSql } = flattenFrag(buildDomainAggregationCtes({
    workspaceId: 1, fId: 5, referenceTime: '2026-06-01T00:00:00Z', forRollupRefresh: false
  }));
  assert.equal(/is_brand_account/i.test(rollupCteSql), false);
  assert.match(rollupCteSql, /ORDER BY ranked_accts\.acct_saves DESC/i);
  assert.match(rollupCteSql, /pin_official_agg AS \(/i);
  assert.match(rollupCteSql, /profile_verified_agg AS \(/i);

  // 2. Unverified independent domain NEVER gets heuristic PRIMARY_BRAND (even matching handle + 90% share) + root-only 1:1 KPI parity
  const unverifiedSql = createMockSql((q) => {
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
      return [
        { pin_id: '99100001', keyword_id: 1, keyword_name: 'sourdough', rank_position: 1, is_displaced: false, title: 'Sourdough Recipe', destination_url: 'https://bakerhub.com/', creator_username: 'bakerhub', saves: 5000, velocity: 0 },
        { pin_id: '99100002', keyword_id: 1, keyword_name: 'sourdough', rank_position: 2, is_displaced: false, title: 'Sourdough Recipes Guide', destination_url: 'https://bakerhub.com/', creator_username: 'bakerhub', saves: 4000, velocity: 0 },
        { pin_id: '99100003', keyword_id: 1, keyword_name: 'sourdough', rank_position: 3, is_displaced: false, title: 'Other Baker', destination_url: 'https://bakerhub.com/', creator_username: 'guest_pinner', saves: 500, velocity: null }
      ];
    }
    return [];
  });
  const unverifiedDossier = await getDomainDeepDossier(unverifiedSql, 'bakerhub.com', { workspaceId: 1, fastPath: true });
  assert.deepEqual(
    [unverifiedDossier.official_owner_verified, unverifiedDossier.official_owner_username, unverifiedDossier.official_owner_is_tracked, unverifiedDossier.official_owner_is_personal],
    [false, null, null, null]
  );
  for (const acc of unverifiedDossier.accounts) {
    assert.deepEqual([acc.role, acc.role_label, acc.is_official_owner], ['SATELLITE_CREATOR', 'Contributing Creator', false]);
  }
  assert.deepEqual(
    [unverifiedDossier.summary.unique_urls, unverifiedDossier.money_urls.length, unverifiedDossier.money_urls[0].clean_slug, unverifiedDossier.summary.total_daily_velocity, unverifiedDossier.summary.total_pins, unverifiedDossier.summary.ranked_keywords_count, unverifiedDossier.summary.accounts_count],
    [1, 1, '/', 0, unverifiedDossier.ranked_pins.length, unverifiedDossier.keyword_monopoly.length, unverifiedDossier.accounts.length]
  );
  const words = buildVisualDnaProfile(unverifiedDossier.ranked_pins).top_title_keywords.map((w) => w.word);
  assert.ok(words.includes('recipe') && words.includes('recipes'));

  // 3. Cold-cache self-warming + All 6 Zero-404 Creator Surfaces + Fastify DOMAINS_LIST_200_SCHEMA preservation
  let warmedTrendsCacheCount = 0;
  const coldWarmSql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return WORKSPACES;
    if (q.includes('FROM domain_intelligence_rollup r') && q.includes('ws_owner_cache')) {
      return [{
        domain: 'artisanbaking.com', total_pins: 14, unique_urls: 4, pins_per_url: 3.5, total_saves: 18000,
        daily_saves_velocity: 24.5, avg_velocity: 24.5, accounts_count: 3,
        sample_accounts: ['personal_fan', 'unenrolled_biz', 'artisan_official'],
        official_owner_entry: null, owner_cache_warm: false,
        total_filtered_domains: 1, external_ranked_domains: 1, global_top10_slots: 4, top5_global_slots: 4
      }];
    }
    if (q.includes('ws_rollup_domains AS')) {
      return [{
        domain: 'artisanbaking.com',
        pin_official_users: [{ username: 'artisan_official', full_name: 'Artisan Baking', follower_count: 95000, is_verified_merchant: true }],
        profile_verified_owners: []
      }];
    }
    if (q.includes('INSERT INTO trends_cache')) {
      warmedTrendsCacheCount += 1;
      return [];
    }
    if (q.includes('WITH target_handles AS')) {
      return [
        { handle: 'artisan_official', is_enrolled_active_business: true, non_business_payload: null },
        { handle: 'unenrolled_biz', is_enrolled_active_business: false, non_business_payload: null },
        { handle: 'personal_fan', is_enrolled_active_business: true, non_business_payload: { classification: 'personal', is_personal_account: true } }
      ];
    }
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
      return [
        { pin_id: '99200001', keyword_id: 22, keyword_name: 'brioche', rank_position: 1, is_displaced: false, title: 'Brioche Loaf', destination_url: 'https://artisanbaking.com/brioche', creator_username: 'artisan_official', saves: 7000, velocity: 15 },
        { pin_id: '99200002', keyword_id: 22, keyword_name: 'brioche', rank_position: 2, is_displaced: false, title: 'Brioche Fan Pin', destination_url: 'https://artisanbaking.com/brioche', creator_username: 'personal_fan', saves: 2000, velocity: 4 },
        { pin_id: '99200003', keyword_id: 22, keyword_name: 'brioche', rank_position: 3, is_displaced: false, title: 'Brioche Curated', destination_url: 'https://artisanbaking.com/brioche', creator_username: 'unenrolled_biz', saves: 1000, velocity: 2 }
      ];
    }
    return [];
  });

  invalidateWorkspaceCaches(1);
  const app = await createPooledTestApp({ sql: coldWarmSql });
  try {
    const lbRes = await app.inject({
      method: 'GET',
      url: '/api/domains?force=true',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(lbRes.statusCode, 200);
    assert.ok(warmedTrendsCacheCount >= 1, 'Cold leaderboard read must self-warm ws_domain_owners');
    const row = lbRes.json().domains[0];
    // Leaderboard preserves lightweight sample_accounts + official_owner_* while omitting heavy sample_accounts_meta
    assert.deepEqual(
      [row.official_owner_username, row.official_owner_verified, row.official_owner_is_tracked, row.official_owner_is_personal, row.sample_accounts[0]],
      ['artisan_official', true, true, false, 'artisan_official']
    );
    assert.equal(row.sample_accounts_meta, undefined, 'Leaderboard rows must omit heavy sample_accounts_meta hydration array');
  } finally {
    await app.close();
  }

  // Deep Dossier cold-cache self-warming + Surfaces 3, 4, 5, 6
  const warmedBeforeDossier = warmedTrendsCacheCount;
  const dossier = await getDomainDeepDossier(coldWarmSql, 'artisanbaking.com', { workspaceId: 1, fastPath: true });
  assert.ok(warmedTrendsCacheCount > warmedBeforeDossier, 'Cold dossier read must self-warm ws_domain_owners');
  assert.deepEqual(
    [dossier.official_owner_username, dossier.official_owner_is_tracked, dossier.official_owner_is_personal, dossier.summary.official_owner_is_tracked, dossier.summary.official_owner_is_personal],
    ['artisan_official', true, false, true, false]
  );
  const accByHandle = Object.fromEntries(dossier.accounts.map((a) => [a.username, a]));
  assert.deepEqual([accByHandle.artisan_official.is_official_owner, accByHandle.artisan_official.role_label, accByHandle.artisan_official.is_tracked_in_workspace, accByHandle.artisan_official.is_personal_account], [true, 'Verified Owner · Claimed', true, false]);
  assert.deepEqual([accByHandle.personal_fan.is_tracked_in_workspace, accByHandle.personal_fan.is_personal_account], [false, true]);
  assert.deepEqual([accByHandle.unenrolled_biz.is_tracked_in_workspace, accByHandle.unenrolled_biz.is_personal_account], [false, false]);
  const rankedOfficial = dossier.ranked_pins.find((p) => p.creator_username === 'artisan_official');
  const rankedPersonal = dossier.ranked_pins.find((p) => p.creator_username === 'personal_fan');
  const rankedUnenrolled = dossier.ranked_pins.find((p) => p.creator_username === 'unenrolled_biz');
  assert.deepEqual([rankedOfficial.creator_is_tracked_in_workspace, rankedOfficial.creator_is_personal_account], [true, false]);
  assert.deepEqual([rankedPersonal.creator_is_personal_account, rankedPersonal.creator_is_tracked_in_workspace], [true, false]);
  assert.deepEqual([rankedUnenrolled.creator_is_tracked_in_workspace, rankedUnenrolled.creator_is_personal_account], [false, false]);
  assert.ok(rankedOfficial.detected_angle && rankedOfficial.intent_tag && rankedOfficial.badge_color, 'detected_angle/intent_tag/badge_color must live on canonical ranked_pins');
  assert.equal(dossier.money_urls[0].pins, undefined, 'money_urls[].pins must be permanently deleted');
  assert.ok(dossier.money_urls[0].pin_ids.includes(rankedPersonal.pin_id));
  assert.equal(dossier.keyword_monopoly[0].slots, undefined, 'keyword_monopoly[].slots must be permanently deleted');
  assert.equal(dossier.keyword_monopoly[0].slots_detail, undefined);
  assert.equal(dossier.keyword_monopoly[0].top_slot_attribution, undefined);
  assert.equal(dossier.keyword_monopoly[0].top_slot_pin_id, rankedOfficial.pin_id);
  assert.ok(dossier.keyword_monopoly[0].slot_refs.some((r) => r.pin_id === rankedUnenrolled.pin_id));
  for (const retiredSum of ['total_gains_5d', 'total_gains_10d', 'total_gains_15d']) {
    assert.equal(dossier.summary[retiredSum], undefined, `summary.${retiredSum} must be stripped`);
  }
  for (const retiredPinGain of ['gains_5d', 'gains_10d', 'gains_15d']) {
    assert.equal(rankedOfficial[retiredPinGain], undefined, `ranked_pins.${retiredPinGain} must be stripped`);
  }

  // Heavy multi-URL/multi-keyword stress payload MUST stay strictly < 65 KB via /api/domains/dossier
  const heavySerp = [];
  for (let i = 0; i < 120; i++) {
    const uIdx = i % 30;
    const kIdx = (i % 25) + 1;
    heavySerp.push({
      pin_id: `999000000${String(i).padStart(4, '0')}`,
      keyword_id: kIdx,
      keyword_name: `heavy keyword ${kIdx} home decor diy`,
      rank_position: (i % 20) + 1,
      is_displaced: false,
      title: `Heavy Stress Pin Title Number ${i} With Extra Long Description Text For Budget Testing`,
      description: 'Long pin description '.repeat(12),
      alt_text: 'Long alt text '.repeat(8),
      destination_url: `https://heavy-stress.com/article-${uIdx}?utm_source=pinterest`,
      image_url: `https://i.pinimg.com/736x/aa/bb/pin-${i}.jpg`,
      creator_username: `creator_${i % 10}`,
      saves: 5000 - i * 10,
      velocity: 12.5,
      gains_7d: 85,
      visual_annotations: ['Decor', 'DIY', 'Minimalist', 'Cozy', 'Modern', 'Craft']
    });
  }
  const heavySql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) return WORKSPACES;
    if (/\bAS allowed\b/i.test(q)) return [{ allowed: true }];
    if (/FROM eligible_domains/i.test(q)) return [{ domain: 'heavy-stress.com' }];
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) return heavySerp;
    return [];
  });
  invalidateWorkspaceCaches(1);
  const heavyApp = await createPooledTestApp({ sql: heavySql });
  try {
    const heavyRes = await heavyApp.inject({ method: 'GET', url: '/api/domains/dossier?domain=heavy-stress.com&refresh=true', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(heavyRes.statusCode, 200);
    assert.ok(Buffer.byteLength(heavyRes.body, 'utf8') < 65 * 1024, `Heavy dossier (${Buffer.byteLength(heavyRes.body, 'utf8')} B) must stay strictly < 65 KB`);
    const heavyJson = heavyRes.json();
    assert.equal(heavyJson.summary.total_pins, 120);
    assert.equal(heavyJson.money_urls.every((u) => u.pins === undefined && Array.isArray(u.pin_ids)), true);
    assert.equal(heavyJson.keyword_monopoly.every((k) => k.slots === undefined && Array.isArray(k.slot_refs)), true);
  } finally {
    await heavyApp.close();
  }

  // 4. Cold-cache pre-rollup Day-0 admitted external pin coverage + atomic sql.begin + linkless-only zero-loop guard
  let warmBeginCount = 0;
  const day0Sql = createMockSql((q) => {
    if (q.includes('ws_admitted_ext_pins AS MATERIALIZED')) {
      return [{
        domain: 'dayzerobrand.com',
        pin_official_users: [],
        profile_verified_owners: [{ username: 'dayzero_owner', display_name: 'Day Zero', website_url: 'https://dayzerobrand.com', follower_count: 12000, metadata: { domain_verified: true } }]
      }];
    }
    return [];
  });
  const origBegin = day0Sql.begin;
  day0Sql.begin = async (fn) => { warmBeginCount += 1; return origBegin(fn); };
  const day0Warm = await warmWorkspaceDomainOwnersCache(day0Sql, 2);
  assert.equal(day0Warm.warmed, true);
  assert.equal(day0Warm.payload.by_domain['dayzerobrand.com']?.username, 'dayzero_owner');
  assert.equal(warmBeginCount, 1, 'warmWorkspaceDomainOwnersCache must wrap multi-table persistence in sql.begin');
  const warmSelectSql = day0Sql.calls.find((c) => c.sql.includes('ws_all_domains AS'))?.sql || '';
  assert.match(warmSelectSql, /ws_admitted_ext_pins AS MATERIALIZED/i);
  assert.match(warmSelectSql, /SELECT DISTINCT domain FROM ws_admitted_ext_pins/i);

  let linklessWarmCalls = 0;
  const linklessOnlySql = createMockSql((q) => {
    if (q.includes('FROM domain_intelligence_rollup r') && q.includes('ws_owner_cache')) {
      return [{
        domain: 'uploaded by user', total_pins: 12, unique_urls: 0, pins_per_url: null, total_saves: 5000,
        daily_saves_velocity: -1, avg_velocity: -1, accounts_count: 1, sample_accounts: ['cozy_pinner'],
        official_owner_entry: null, owner_cache_warm: false, total_filtered_domains: 1, external_ranked_domains: 0
      }];
    }
    if (q.includes('ws_admitted_ext_pins AS MATERIALIZED') || q.includes('INSERT INTO trends_cache')) {
      linklessWarmCalls += 1;
    }
    return [];
  });
  await listDomainsIntelligenceFast(linklessOnlySql, { workspaceId: 1, allowBackgroundRefresh: false });
  assert.equal(linklessWarmCalls, 0, 'Linkless-only cold leaderboard must NOT trigger warmWorkspaceDomainOwnersCache loop');
}

export async function runPillar3B3SentinelFiltersAnd10kLimitTests() {
  // 1. Velocity sentinel normalization + legacy saves->velocity compat
  assert.deepEqual(
    [normalizeRollupVelocity(-1), normalizeRollupVelocity('-1.00'), normalizeRollupVelocity(null), normalizeRollupVelocity(0), normalizeRollupVelocity('14.50')],
    [null, null, null, 0, 14.5]
  );
  assert.deepEqual(
    [normalizeRollupVelocity('0'), normalizeRollupVelocity(undefined), normalizeRollupVelocity('25.25')],
    [0, null, 25.25]
  );

  // 2. Rollup materialization emits -1 sentinel; modular filter wires velocity_match into symmetric AND/OR + NULLS LAST sort
  const refreshSql = createMockSql(() => []);
  await refreshDomainIntelligenceRollup(refreshSql, { workspaceId: 1 });
  const insertSql = refreshSql.calls.find((c) => c.sql.includes('INSERT INTO domain_intelligence_rollup'))?.sql || '';
  assert.match(insertSql, /COALESCE\(e\.daily_saves_velocity,\s*-1::numeric\)/i);
  assert.match(insertSql, /COALESCE\(e\.avg_velocity,\s*-1::numeric\)/i);

  const { sqlText: orFilterSql, values: orVals } = flattenFrag(buildModularFilterAndSortSql({
    sourceCteName: 'rollup_src', savesFilter: 'ge_5k', velocityFilter: 'vel_50',
    logicMode: 'or', sortBy: 'velocity', limit: 10000, offset: 0
  }));
  assert.match(orFilterSql, /AS norm_velocity/i);
  assert.match(orFilterSql, /AS velocity_match/i);
  assert.match(orFilterSql, /OR\s+\(\?::numeric\s+IS\s+NOT\s+NULL\s+AND\s+velocity_match\)/i);
  assert.match(orFilterSql, /THEN norm_velocity END DESC NULLS LAST/i);
  assert.ok(orVals.includes(50) && orVals.includes(5000) && orVals.includes(10000));

  // 3. ALL 4 OTHER ROLLUP READERS normalize negative sentinel (-1) -> null while preserving 0 & positive
  // Reader #2: Pin Dossier
  const pinSummary = buildDomainSummaryPayload({ pin: { clean_domain: 'day1site.com', is_linkless: false, dir_total_pins: 4, dir_daily_saves_velocity: -1, dir_avg_velocity: -1 } });
  const pinMeasuredZero = buildDomainSummaryPayload({ pin: { clean_domain: 'zerosite.com', is_linkless: false, dir_total_pins: 4, dir_daily_saves_velocity: 0, dir_avg_velocity: 0 } });
  assert.deepEqual([pinSummary.daily_saves_velocity, pinSummary.avg_velocity, pinMeasuredZero.daily_saves_velocity], [null, null, 0]);
  const pinSql = createMockSql(() => []);
  await loadPinMasterAndDomainSummary(pinSql, '123456789012', 1, (e) => { throw e; });
  assert.match(pinSql.calls[0].sql, /WHEN dir\.daily_saves_velocity < 0 THEN NULL::numeric/i);

  // Reader #3: Personal Watchlist
  const wlSql = createMockSql((q) => {
    if (q.includes('GROUP BY entity_type')) return [{ entity_type: 'domain', cnt: 2 }];
    if (q.includes('FROM workspace_watchlist w')) {
      return [
        { id: 1, workspace_id: 1, entity_type: 'domain', entity_key: 'day1site.com', domain_total_pins: 3, domain_daily_saves_velocity: -1 },
        { id: 2, workspace_id: 1, entity_type: 'domain', entity_key: 'zerosite.com', domain_total_pins: 3, domain_daily_saves_velocity: 0 }
      ];
    }
    return [];
  });
  const wlRes = await listWatchlist(wlSql, { workspaceId: 1, entityType: 'domain' });
  assert.deepEqual([wlRes.items[0].domain_daily_saves_velocity, wlRes.items[1].domain_daily_saves_velocity], [null, 0]);
  assert.match(wlSql.calls[0].sql, /WHEN dir\.daily_saves_velocity < 0 THEN NULL::numeric/i);

  // Reader #4: Campaign-Pinned Domains (folders-pruning.mjs)
  const pinnedSql = createMockSql((q) => {
    if (q.includes('FROM keyword_folders')) return [{ id: 7, workspace_id: 1, name: 'Test Folder' }];
    if (q.includes('FROM folder_pinned_domains fpd')) {
      return [
        { id: 1, folder_id: 7, domain: 'day1site.com', notes: '', avg_velocity: -1 },
        { id: 2, folder_id: 7, domain: 'measuredsite.com', notes: '', avg_velocity: 12.5 }
      ];
    }
    return [];
  });
  const pinnedRows = await listFolderPinnedDomains(pinnedSql, 7, { workspaceId: 1 });
  assert.deepEqual([pinnedRows[0].avg_velocity, pinnedRows[1].avg_velocity], [null, 12.5]);
  assert.match(pinnedSql.calls.find((c) => c.sql.includes('FROM folder_pinned_domains fpd')).sql, /WHEN r\.avg_velocity < 0 THEN NULL::numeric/i);

  // Reader #5: Global Command Palette (Cmd+K)
  const cmdkSql = createMockSql((q) => {
    if (q.includes('FROM domain_intelligence_rollup r')) {
      return [
        { domain: 'day1site.com', total_pins: 4, active_serp_pins: 2, total_saves: 500, avg_velocity: -1 },
        { domain: 'zerosite.com', total_pins: 4, active_serp_pins: 2, total_saves: 500, avg_velocity: 0 }
      ];
    }
    return [];
  });
  const cmdkRes = await searchMultiEntityAutocomplete(cmdkSql, { query: 'site', types: 'domains', workspaceId: 1, forceRefresh: true });
  assert.deepEqual([cmdkRes.entities.domains[0].avg_velocity, cmdkRes.entities.domains[1].avg_velocity], [null, 0]);
  assert.match(cmdkSql.calls[0].sql, /WHEN r\.avg_velocity < 0 THEN NULL::numeric/i);

  // 4. Max limit 10,000 across all 3 layers + bypass 6h cache whenever limit > 200
  let fastDbHits = 0;
  let capturedFastLimit = 0;
  const exportSql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) return WORKSPACES;
    if (q.includes('FROM domain_intelligence_rollup r')) {
      fastDbHits += 1;
      capturedFastLimit = vals[vals.length - 2];
      return [{ domain: 'bulksite.com', total_pins: 5, total_saves: 2000, daily_saves_velocity: 10, avg_velocity: 10, total_filtered_domains: 1, external_ranked_domains: 1 }];
    }
    if (q.includes('FROM raw_occurrences')) {
      return [{ domain: 'livebulk.com', total_pins: 5, total_saves: 2000, daily_saves_velocity: 10, avg_velocity: 10, total_filtered_domains: 1, external_ranked_domains: 1 }];
    }
    return [];
  });
  await listDomainsIntelligenceFast(exportSql, { workspaceId: 1, limit: 15000, allowBackgroundRefresh: false });
  assert.equal(capturedFastLimit, 10000);
  await listDomainsIntelligenceFast(exportSql, { workspaceId: 1, limit: 15000, forceRefresh: false, allowBackgroundRefresh: false });
  assert.equal(capturedFastLimit, 10000);

  invalidateWorkspaceCaches(1);
  fastDbHits = 0;
  const app = await createPooledTestApp({ sql: exportSql });
  try {
    const rExport1 = await app.inject({ method: 'GET', url: '/api/domains?limit=10000&for_export=true&saves_filter=vel_20', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(rExport1.statusCode, 200);
    assert.equal(rExport1.json().limit, 2000);
    assert.equal(domainIntelligenceCache.size, 0, 'for_export=true MUST bypass 6h in-memory cache');

    const rExport2 = await app.inject({ method: 'GET', url: '/api/domains?limit=10000&for_export=true&saves_filter=vel_20', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(rExport2.statusCode, 200);
    assert.equal(fastDbHits, 2);

    const rClamped = await app.inject({ method: 'GET', url: '/api/domains?limit=10000&saves_filter=vel_20', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(rClamped.statusCode, 200);
    assert.equal(rClamped.json().limit, 200, 'Non-export limit must clamp to 200');
    assert.equal(domainIntelligenceCache.size, 1);

    const rSmall = await app.inject({ method: 'GET', url: '/api/domains?limit=50&velocity_filter=vel_50', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
    assert.equal(rSmall.statusCode, 200);
    assert.equal(domainIntelligenceCache.size, 2);
  } finally {
    await app.close();
  }
}
