/**
 * tests/122-v6-entity-graph-and-pin-identity.test.mjs
 *
 * V6 Track F — Pin Identity Unification, Popular Pins SSOT & Cross-Studio Entity Graph Integrity
 * (`<= 490 NL`, strict LF, 0 BOM, 0 `node:fs`, 0 public IP dials).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import { makePinDossierRig } from './helpers/phase4-pin-dossier-ui-tests.mjs';
import { resolveGuestCandidatesWithMultiSignal } from '../src/modules/keywords/serp-guest-resolver.mjs';
import { resolveGuestPinsFourTier } from '../src/modules/pins/guest-pin-resolver.mjs';
import { normalizePinResourceDetails, upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import { persistSerpTransaction } from '../src/modules/keywords/serp-crawler-post.mjs';
import { buildPinSerpCampaignsAndNewbornSql } from '../src/modules/pins/dossier-serp-history-sql.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import {
  sanitizePopularPinsList,
  loadKeywordPopularPinsHistory,
  fetchPinterestTrendsPopularPins
} from '../src/modules/keywords/trends-popular-pins.mjs';
import { isPopularPinsHistoryFresh, queryKeywordPopularPinsHistoryRows } from '../src/modules/keywords/trends-popular-pins-history-sql.mjs';
import { buildRollupOwnerSignalsCtesFrag, persistWorkspaceDomainOwnersTx, warmWorkspaceDomainOwnersCache, readDossierDomainOwnerSignals } from '../src/modules/domains/domain-official-owners-cache.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from '../src/modules/creators/creator-verified-domains-sql.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { listWatchlist } from '../src/modules/workspaces/watchlist-queries.mjs';
import { queryWatchlistCampaignMaps } from '../src/modules/workspaces/watchlist-campaign-maps.mjs';
import { getCompetitorsOverview } from '../src/modules/creators/competitors-crud.mjs';
import { markExistingCreatorsPersonalChurn } from '../src/modules/creators/competitors-seeds-repo.mjs';
import { collectDueCreatorMetricsUsernames, upsertCreatorProfileMetricsBatch } from '../scripts/lib/creator-profile-metrics-queries.mjs';
import { runCreatorMetricsFinalize } from '../scripts/lib/creator-profile-metrics-links.mjs';
import { computeShardMaxTotal, parseDomainEnrichArgs } from '../scripts/domain-enrich.mjs';
import { buildDomainAggregationCtes, buildZeroPinExplicitDomainsUnionSql } from '../src/modules/domains/rollup-sql-builders.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-refresh-service.mjs';
import { getPinDetailsLeftRailHtml } from '../src/ui/pin-details/view-left-rail.mjs';
import { renderWatchlistPinsTabHtml } from '../src/ui/watchlist/watchlist-domains-pins-tabs.mjs';
import { renderSerpStudioIntelligenceTab } from '../src/ui/keywords/serp-studio-intelligence-tab.mjs';

const SIG_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SIG_B = '11223344556677889900aabbccddeeff';
const IMG_A = `https://i.pinimg.com/736x/a1/b2/c3/${SIG_A}.jpg`;
const IMG_B = `https://i.pinimg.com/474x/11/22/33/${SIG_B}.jpg`;

function unwrapJsonb(val) {
  if (val && typeof val === 'object' && 'value' in val) return unwrapJsonb(val.value);
  if (typeof val === 'string') {
    try { return JSON.parse(val); } catch (_) { return val; }
  }
  return val;
}

async function flattenFrag(frag) {
  let sqlText = '';
  let values = [];
  await execComposedSql((strings, ...vals) => {
    sqlText = strings.reduce((acc, s, i) => acc + s + (i < vals.length ? `$${i + 1}` : ''), '');
    values = vals;
    return [];
  }, ['', ''], frag);
  return { sqlText, values };
}

describe('122.1 Pin Identity Unification', () => {
  it('passes maxAgeDays: 0 in serp-guest-resolver so >30d evergreen Guest SERP pins are never dropped', async () => {
    const oldDate = '2020-01-15T00:00:00.000Z';
    const sql = createMockSql((q) => {
      if (/JOIN universal_master_pins ump ON ump\.image_signature = g\.image_signature/i.test(q)) {
        return [{ pin_id: '900000000001', image_signature: SIG_A }];
      }
      return [];
    });
    const out = await resolveGuestCandidatesWithMultiSignal(sql, {
      keywordId: 7,
      workspaceId: 2,
      guestCandidates: [{
        guest_rank: 1,
        image_signature: SIG_A,
        image_url: IMG_A,
        raw_item: { title: 'Evergreen Pin', images: { '736x': { url: IMG_A } }, created_at: oldDate }
      }]
    });
    assert.equal(out.resolvedGuestPins.length, 1);
    assert.equal(out.resolvedGuestPins[0].pin_id, '900000000001');
    assert.equal(out.unresolvedGuestPins.length, 0);
  });

  it('prevents ignored/duplicate leak into unresolvedPins, enforces live Tier-2 kpph join & raises Pidgets cap to 50', async () => {
    const sql = createMockSql((q) => {
      if (/FROM keyword_popular_pins_history kpph/i.test(q)) return [{ image_signature: SIG_B, pin_id: '888000000002' }];
      if (/JOIN universal_master_pins ump ON ump\.image_signature = g\.image_signature/i.test(q)) {
        return [{ pin_id: '888000000001', image_signature: SIG_A }];
      }
      return [];
    });
    const res = await resolveGuestPinsFourTier([
      { guest_rank: 1, numeric_id: '888000000099', image_signature: SIG_A, image_url: IMG_A, raw_item: { id: '888000000099' } },
      { guest_rank: 2, image_signature: SIG_A, image_url: IMG_A, raw_item: {} },
      { guest_rank: 3, image_signature: SIG_A, image_url: IMG_A, raw_item: {} },
      { guest_rank: 4, image_signature: SIG_B, image_url: IMG_B, raw_item: {} }
    ], {
      sql,
      workspaceId: 2,
      keywordId: 9,
      maxAgeDays: 0,
      ignoredPinSet: new Set(['888000000099']),
      excludeIgnoredPins: true,
      persistTier4: false
    });
    assert.equal(res.resolvedPins.length, 2);
    assert.equal(res.unresolvedPins.length, 0, 'Ignored and duplicate Guest pins must NEVER leak into unresolvedPins');
    assert.equal(res.stats.unresolved_dropped, 0);
    const kpphCall = sql.calls.find((c) => /FROM keyword_popular_pins_history kpph/i.test(c.sql));
    assert.ok(kpphCall, 'Tier-2 kpph lookup must execute for remaining unresolved signatures');
    assert.match(kpphCall.sql, /JOIN universal_master_pins ump_p\s+ON ump_p\.pin_id = kpph\.resolved_pin_id\s+AND ump_p\.pin_status = 'live'/i);

    const fetchedCreators = [];
    const manyCreatorsPins = Array.from({ length: 55 }, (_, i) => ({
      guest_rank: i + 1,
      creator_username: `creator_${i + 1}`,
      image_signature: String(i + 1).padStart(32, '0'),
      image_url: `https://i.pinimg.com/736x/aa/bb/cc/${String(i + 1).padStart(32, '0')}.jpg`,
      raw_item: { pinner: { username: `creator_${i + 1}` } }
    }));
    const emptySql = createMockSql(() => []);
    const capRes = await resolveGuestPinsFourTier(manyCreatorsPins, {
      sql: emptySql,
      maxAgeDays: 0,
      persistTier4: false,
      allowPidgetsWithoutRouter: true,
      fetchImpl: async (url) => {
        fetchedCreators.push(String(url));
        return new Response(JSON.stringify({ status: 'success', data: { pins: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    });
    assert.equal(fetchedCreators.length, 50, 'Tier-3 Pidgets creator cap must be raised to 50');
    assert.equal(capRes.stats.pidgets_creators_queried, 50);
  });

  it('extracts image_signature, updates missing image_signature & promotes Guest rows in catalog-hydration', async () => {
    const norm = normalizePinResourceDetails({ pin_id: '777000000001', image_url: IMG_A, title: 'Hydrated Pin' });
    assert.equal(norm.image_signature, SIG_A);

    const tx = createMockSql(() => []);
    await upsertMasterCatalogNonDestructiveTx(tx, [{ pin_id: '777000000001', image_url: IMG_A, title: 'Hydrated Pin' }]);
    const upsertCall = tx.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(upsertCall);
    assert.match(upsertCall.sql, /NULLIF\(BTRIM\(universal_master_pins\.image_signature\),\s*''\)\s*IS NULL/i);
    assert.ok(tx.calls.some((c) => /WITH locked_unresolved AS/i.test(c.sql)), 'catalog-hydration must invoke promoteUnresolvedGuestPinsBatch');

    const skipTx = createMockSql(() => []);
    await upsertMasterCatalogNonDestructiveTx(
      skipTx,
      [{ pin_id: '777000000001', image_url: IMG_A, title: 'Hydrated Pin' }],
      { skipGuestPromotion: true }
    );
    assert.equal(skipTx.calls.some((c) => /WITH locked_unresolved AS/i.test(c.sql)), false);
  });

  it('orders promoted-ad persistence before Guest promotion and merges authSignatureDict in serp-crawler-post', async () => {
    const db = createMockSql(() => []);
    await persistSerpTransaction(db, {
      kid: 42,
      effectiveWorkspaceId: 2,
      keywordRow: { id: 42, keyword: 'linen curtains' },
      preparedPins: [{ pin_id: '600000000001', image_url: IMG_A, image_signature: SIG_A, title: 'Auth Pin' }],
      hubSerpPayload: [{ pin_id: '600000000001', rank_position: 1, crawled_at: '2026-12-19T12:00:00Z' }],
      authPassRan: true,
      guestPassRan: true,
      capturePromotedAds: true,
      authSignatureDict: new Map([[SIG_B, '600000000002']]),
      guestPromoted: [{ image_signature: SIG_B, image_url: IMG_B, title: 'Promoted Ad', rank_position: 2 }],
      newbornCaptureEnabled: false,
      skipLeaseRelease: true
    });
    const promotedIdx = db.calls.findIndex((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql));
    const promoteGuestIdx = db.calls.findIndex((c) => /WITH locked_unresolved AS/i.test(c.sql));
    const umpUpsertIdx = db.calls.findIndex((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(umpUpsertIdx >= 0 && promotedIdx > umpUpsertIdx, 'UMP ingest must precede promoted-ad persistence');
    assert.ok(promoteGuestIdx > promotedIdx, 'Guest promotion must run strictly AFTER promoted-ad persistence');
    const promotedRows = db.calls[promotedIdx].values.map(unwrapJsonb).find((v) => Array.isArray(v)) || [];
    assert.equal(promotedRows[0]?.pin_id, '600000000002', 'authSignatureDict must resolve guest promoted pin_id');
  });

  it('enforces ksdh.pin_id IS NULL in dossier SERP history and allows tombstoned re-link in backfill_popular_pins', async () => {
    const histSql = createMockSql(() => []);
    await buildPinSerpCampaignsAndNewbornSql(histSql, '500000000001', 2);
    assert.match(histSql.calls[0].sql, /ksdh\.image_signature = ts\.image_signature[\s\S]*AND ksdh\.pin_id IS NULL/i);

    const promoSql = createMockSql(() => []);
    await promoteUnresolvedGuestPinsBatch(promoSql, [{ pin_id: '500000000002', image_signature: SIG_A }]);
    const promoCall = promoSql.calls.find((c) => /backfill_popular_pins/i.test(c.sql));
    assert.ok(promoCall);
    assert.match(promoCall.sql, /kpph\.resolved_pin_id IS NULL[\s\S]*ump_live\.pin_status = 'live'/i);
  });
});

describe('122.2 Popular Pins SSOT', () => {
  it('resolves keyword term before loading popular pins and hydrates seed taxonomy in serp-dossier-service', async () => {
    const sql = createMockSql((q) => {
      if (/WITH kw_workspaces AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      if (/FROM tracked_keywords tk/i.test(q) && /WHERE tk\.id =/i.test(q)) {
        return [{
          id: 99, keyword: 'boho living room', is_active: true,
          interest_id: null, search_volume: null, seo_breadcrumbs: []
        }];
      }
      if (/LEFT JOIN pinterest_interest_taxonomy pit/i.test(q)) {
        return [{
          term: 'boho living room', slug: 'boho-living-room', mapped: true, pit_interest_id: '9001234',
          canonical_url: 'https://www.pinterest.com/ideas/boho-living-room/9001234/',
          pit_search_volume: 42000, has_explicit_volume: true,
          breadcrumbs: [
            { name: 'Home Decor', url: 'https://www.pinterest.com/ideas/home-decor/1/' },
            { name: 'Living Room', url: 'https://www.pinterest.com/ideas/living-room/2/' }
          ]
        }];
      }
      if (/FROM keyword_popular_pins_history kpph/i.test(q)) {
        return [{
          country: 'US', slot_rank: 1, recorded_date: '2026-12-19', recorded_at: '2026-12-19T12:00:00Z',
          image_signature: SIG_A, image_url: IMG_A, times_seen: 3, resolved_pin_id: null, has_dossier: false
        }];
      }
      return [];
    });
    const dossier = await getKeywordSERPComparison(sql, 99, { workspaceId: 2 });
    assert.equal(dossier.keyword.interest_id, '9001234');
    assert.equal(dossier.keyword.search_volume, 42000);
    assert.deepEqual(
      dossier.keyword.seo_breadcrumbs.map((b) => (typeof b === 'string' ? b : b.name)).slice(0, 2),
      ['Home Decor', 'Living Room']
    );
    assert.equal(dossier.popular_pins.length, 1);
    assert.equal(dossier.popular_pins[0].link, 'https://www.pinterest.com/search/pins/?q=boho%20living%20room');
    assert.equal(dossier.popular_pins[0].saves, null, 'Unresolved popular pin must NEVER fabricate saves: 0');
    assert.equal(dossier.popular_pins[0].save_count, null);
  });

  it('projects real UMP metrics without fabricating 0, scopes multi-country times_seen & checks history staleness', async () => {
    const unresolved = sanitizePopularPinsList([{ image_url: IMG_A, title: 'Raw Trend' }], { term: 'cozy' });
    assert.deepEqual(
      [unresolved[0].saves, unresolved[0].save_count, unresolved[0].repin_count, unresolved[0].daily_save_velocity, unresolved[0].clean_domain],
      [null, null, null, null, null]
    );

    const histSql = createMockSql(() => [{
      country: 'US', slot_rank: 1, recorded_date: '2026-12-19', recorded_at: '2026-12-19T12:00:00Z',
      image_signature: SIG_A, image_url: IMG_A, times_seen: 4, resolved_pin_id: '711111111111', has_dossier: true,
      title: 'Artisan Loaf', clean_domain: 'bakehouse.com', save_count: 1450, repin_count: 320, daily_save_velocity: 18.5
    }]);
    const histRows = await queryKeywordPopularPinsHistoryRows(histSql, { keywordId: 12, country: 'US', workspaceId: 2 });
    assert.equal(histRows.length, 1);
    assert.match(histSql.calls[0].sql, /seen_counts AS \([\s\S]*JOIN latest_snap ls_s ON ls_s\.country = kpph_s\.country/i);
    assert.match(histSql.calls[0].sql, /WHERE ump\.pin_id IS NULL[\s\S]*ump2\.image_signature = kpph\.image_signature/i);

    const loaded = await loadKeywordPopularPinsHistory(histSql, { keywordId: 12, country: 'US', term: 'bread', workspaceId: 2 });
    assert.deepEqual(
      [loaded[0].title, loaded[0].clean_domain, loaded[0].save_count, loaded[0].saves, loaded[0].repin_count, loaded[0].daily_save_velocity],
      ['Artisan Loaf', 'bakehouse.com', 1450, 1450, 320, 18.5]
    );

    const nowMs = Date.parse('2026-12-19T18:00:00.000Z');
    assert.equal(isPopularPinsHistoryFresh([{ country: 'US', recorded_at: '2026-12-19T15:00:00.000Z' }], { country: 'US', nowMs }), true);
    assert.equal(isPopularPinsHistoryFresh([{ country: 'US', recorded_at: '2026-12-19T10:00:00.000Z' }], { country: 'US', nowMs }), false);
    assert.equal(isPopularPinsHistoryFresh([{ country: 'GB', recorded_at: '2026-12-19T17:30:00.000Z' }], { country: 'US', nowMs }), false);

    let liveFetchCount = 0;
    const staleSql = createMockSql((q) => {
      if (/FROM keyword_popular_pins_history/i.test(q)) {
        return [{ country: 'US', slot_rank: 1, recorded_date: '2026-12-18', recorded_at: '2026-12-18T01:00:00Z', image_signature: SIG_A, image_url: IMG_A }];
      }
      return [];
    });
    const refreshed = await fetchPinterestTrendsPopularPins(staleSql, 'bread', 'US', false, {
      keywordId: 12,
      workspaceId: 2,
      nowMs,
      skipCacheWrite: true,
      fetchImpl: async () => {
        liveFetchCount += 1;
        return new Response(JSON.stringify({ bread: [IMG_B] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    assert.equal(liveFetchCount, 1, 'Stale history must trigger live term_images refresh');
    assert.equal(refreshed.cached, false);
    assert.equal(refreshed.popular_pins[0].image_url, `https://i.pinimg.com/736x/11/22/33/${SIG_B}.jpg`);
  });
});

describe('122.3 Cross-Studio Entity Graph & Tenant Isolation', () => {
  it('filters active non-deleted profiles in all 3 owner cache queries and stops global claimed_domains writes/reads', async () => {
    const { sqlText: cteSql } = await flattenFrag(buildRollupOwnerSignalsCtesFrag({ sourceCteName: 'enriched' }));
    assert.match(cteSql, /FROM competitor_profiles cp[\s\S]*cp\.profile_status = 'active'[\s\S]*cp\.deleted_at IS NULL/i);

    const warmSql = createMockSql((q) => (
      /ws_all_domains/i.test(q) ? [{ domain: 'craftblog.com', pin_official_users: [{ username: 'craftowner', domain_verified: true }], profile_verified_owners: [] }] : []
    ));
    await warmWorkspaceDomainOwnersCache(warmSql, 2);
    const warmQuery = warmSql.calls.find((c) => /ws_profile_verified/i.test(c.sql));
    assert.match(warmQuery.sql, /FROM competitor_profiles cp[\s\S]*cp\.profile_status = 'active'[\s\S]*cp\.deleted_at IS NULL/i);
    assert.equal(warmSql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql)), false, 'Must NEVER write workspace claims to global competitor_profiles');

    const txSql = createMockSql(() => []);
    await persistWorkspaceDomainOwnersTx(txSql, 2, [{ domain: 'craftblog.com', pin_official_users: [{ username: 'craftowner', domain_verified: true }], profile_verified_owners: [] }]);
    assert.equal(txSql.calls.some((c) => /UPDATE competitor_profiles/i.test(c.sql) || /claimed_domains/i.test(c.sql)), false);

    const dossierSql = createMockSql(() => []);
    await readDossierDomainOwnerSignals(dossierSql, { workspaceId: 2, cleanDomain: 'craftblog.com' });
    const profQuery = dossierSql.calls.find((c) => /FROM competitor_profiles cp/i.test(c.sql));
    assert.match(profQuery.sql, /cp\.profile_status = 'active'[\s\S]*cp\.deleted_at IS NULL/i);

    const vdSql = createMockSql((q) => (
      /FROM trends_cache/i.test(q) ? [{ payload: { by_creator: { chef1: ['ws2chef.com'] } } }] : []
    ));
    const vd = await resolveCreatorVerifiedDomainsFromDb(vdSql, {
      compId: 10,
      username: 'chef1',
      websiteUrl: 'https://primary.com',
      metadata: { domain_verified: true, claimed_domains: ['leaked-global.com'] },
      wid: 2
    });
    assert.deepEqual(vd.verifiedDomains, ['primary.com', 'ws2chef.com']);
    assert.equal(vd.verifiedDomains.includes('leaked-global.com'), false, 'Global metadata.claimed_domains must never bleed across workspaces');
  });

  it('workspace-scopes earliest_sibling_pin_id, watchlist domain bridge, organic domain campaigns & overview top_competitor', async () => {
    const pinSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(pinSql, '900000000010', 3, () => {});
    const pinQ = pinSql.calls[0].sql;
    assert.match(pinQ, /FROM universal_master_pins ump_sib[\s\S]*keyword_serp_positions ksp_v[\s\S]*earliest_sibling_pin_id/i);
    assert.match(pinQ, /COALESCE\(pr\.root_pin_id,\s*pr\.canonical_pin_id/i);
    assert.equal(/claimed_domains/i.test(pinQ), false);

    const wlSql = createMockSql((q) => {
      if (/WITH watched_page AS/i.test(q)) {
        return [
          { id: 1, workspace_id: 2, entity_type: 'creator', entity_key: 'baker2', competitor_id: 55 },
          { id: 2, workspace_id: 2, entity_type: 'domain', entity_key: 'sourdough.io' }
        ];
      }
      return [];
    });
    await listWatchlist(wlSql, { workspaceId: 2 });
    const bridgeCall = wlSql.calls.find((c) => /FROM competitor_board_pins cbp/i.test(c.sql) && /ump\.clean_domain = ANY/i.test(c.sql));
    assert.ok(bridgeCall, 'queryCreatorWatchedDomainBridge must execute');
    assert.match(bridgeCall.sql, /FROM universal_master_pins ump[\s\S]*keyword_serp_positions ksp_v[\s\S]*UNION[\s\S]*workspace_watchlist ww_fs/i);

    const campSql = createMockSql((q) => (
      /WITH domain_combined AS/i.test(q)
        ? [{ domain_key: 'sourdough.io', folder_id: 7, folder_name: 'Baking Q4', folder_color: '#10b981', source_type: 'serp' }]
        : []
    ));
    const maps = await queryWatchlistCampaignMaps(campSql, 2, [{ entity_type: 'domain', entity_key: 'sourdough.io' }]);
    assert.equal(maps.campaignsByDomain.get('sourdough.io')?.[0]?.source_type, 'serp');
    const domCampCall = campSql.calls.find((c) => /WITH domain_combined AS/i.test(c.sql));
    assert.match(domCampCall.sql, /FROM keyword_serp_positions ksp[\s\S]*JOIN universal_master_pins ump[\s\S]*ump\.clean_domain = ANY/i);

    for (const opts of [{ workspaceId: 2, folderId: 9 }, { workspaceId: 2 }, {}]) {
      const ovSql = createMockSql(() => []);
      await getCompetitorsOverview(ovSql, opts);
      assert.match(ovSql.calls[1].sql, /profile_status,\s*'active'\)\s*<>\s*'personal'/i, 'top_competitor must filter alive creators');
    }
  });

  it('wires domain_official_user surface handles, set-based folder auto-linking & full personal churn cleanup', async () => {
    const dueSql = createMockSql(() => [{ username: 'live_brand' }, { username: 'other_brand' }]);
    await collectDueCreatorMetricsUsernames(dueSql, { workspaceId: 2 });
    assert.match(dueSql.calls[0].sql, /^[\s]*WITH\s+raw_handles/i);
    assert.match(dueSql.calls[0].sql, /ump\.domain_official_username/i);
    assert.equal(/ump\.metadata->'domain_official_user'/i.test(dueSql.calls[0].sql), false);

    const upsertSql = createMockSql((q) => {
      if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 81, username: 'live_brand', profile_status: 'active' }, { id: 82, username: 'dead_brand', profile_status: 'removed_404' }];
      return [];
    });
    await upsertCreatorProfileMetricsBatch(upsertSql, [
      { username: 'live_brand', profile_status: 'active', monthly_reach: 12000, profile_views: 25000 },
      { username: 'dead_brand', profile_status: 'removed_404', monthly_reach: 0, profile_views: 0 }
    ]);
    assert.equal(upsertSql.calls.some((c) => /INSERT INTO folder_competitor_items/i.test(c.sql)), false, 'Per-batch upsert must defer autolink to runCreatorMetricsFinalize');

    const finSql = createMockSql((q) => (/SELECT DISTINCT ef\.workspace_id/i.test(q) ? [{ workspace_id: 2 }] : []));
    await runCreatorMetricsFinalize(finSql, { activeRows: [{ competitor_id: 81, username: 'live_brand' }] });
    const autoLinkCall = finSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(autoLinkCall, 'runCreatorMetricsFinalize must execute set-based folder_competitor_items auto-link');
    assert.match(autoLinkCall.sql, /pin_handles AS MATERIALIZED/i);
    assert.match(autoLinkCall.sql, /COALESCE\(kf\.auto_track_serp_creators,\s*ws\.auto_track_serp_creators,\s*TRUE\)\s*=\s*TRUE/i);
    assert.match(autoLinkCall.sql, /NOT EXISTS \(SELECT 1 FROM workspace_dismissed_creators wdc/i);
    assert.match(autoLinkCall.sql, /ON CONFLICT \(folder_id, competitor_id\) DO NOTHING/i);
    const rawLinked = autoLinkCall.values[0]?.value ?? autoLinkCall.values[0];
    const linkedPayload = typeof rawLinked === 'string' ? JSON.parse(rawLinked) : rawLinked;
    assert.deepEqual(linkedPayload, [{ competitor_id: 81, username: 'live_brand' }]);

    const churnSql = createMockSql((q) => {
      if (/FOR NO KEY UPDATE/i.test(q)) return [{ id: 81, username: 'live_brand', profile_status: 'active', dead_strike_count: 2, dead_strike_last_date: '2026-01-01', effective_strike_count: 3, is_new_utc_day: true }];
      if (/DELETE FROM folder_competitor_items/i.test(q)) return [{ churned_count: 1, churned_ids: [81], unlinked_count: 2, deactivated_pins_count: 4, paused_watchlist_count: 1 }];
      return [];
    });
    const churnRes = await markExistingCreatorsPersonalChurn(churnSql, [81]);
    assert.deepEqual([churnRes.churned_count, churnRes.unlinked_count, churnRes.deactivated_pins_count, churnRes.paused_watchlist_count], [1, 2, 4, 1]);
    const churnWrite = churnSql.calls.find((c) => /DELETE FROM folder_competitor_items/i.test(c.sql));
    assert.match(churnWrite.sql, /UPDATE workspace_creator_tracked_pins[\s\S]*SET is_active = FALSE/i);
    assert.match(churnWrite.sql, /UPDATE workspace_watchlist ww[\s\S]*SET is_paused = TRUE/i);
  });

  it('splits MAX_LIMIT across shards, includes 0-pin domains in rollup, retries/warns on lock & aligns Studio UI', async () => {
    const sumFor = (cap, total) => Array.from({ length: total }, (_, i) => computeShardMaxTotal(cap, i, total)).reduce((a, b) => a + b, 0);
    assert.equal(sumFor(100, 20), 100);
    assert.equal(sumFor(25, 20), 25);
    assert.equal(sumFor(5, 20), 5);
    assert.equal(computeShardMaxTotal(Infinity, 0, 20), Infinity);
    const parsedShard = parseDomainEnrichArgs(['--mode=all', '--max-limit=100', '--worker-total=20', '--worker-index=3'], {});
    assert.deepEqual([parsedShard.maxTotal, parsedShard.shardMaxTotal], [100, 5]);

    const { sqlText: rollupCteSql } = await flattenFrag(buildDomainAggregationCtes({
      workspaceId: 2, referenceTime: '2026-12-19T00:00:00Z', forRollupRefresh: true
    }));
    assert.match(rollupCteSql, /UNION ALL[\s\S]*0::int AS total_pins/i, 'Rollup refresh must materialize 0-pin pinned/watched domains');
    const { sqlText: fastUnionSql } = await flattenFrag(buildZeroPinExplicitDomainsUnionSql({ wid: 2, mode: 'rollup' }));
    assert.match(fastUnionSql, /dir\.domain = wp\.domain AND dir\.total_pins >= 1/i);

    let attempt = 0;
    const retrySql = createMockSql((q) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) {
        attempt += 1;
        return [{ timeout_set: '120000', lock_acquired: attempt >= 2 }];
      }
      if (/INSERT INTO domain_intelligence_rollup/i.test(q)) return [{ domain: 'zero-pin.com', pin_official_users: [], profile_verified_owners: [] }];
      return [];
    });
    const retryOut = await refreshDomainIntelligenceRollup(retrySql, { workspaceId: 2, lockRetries: 2, lockRetryDelayMs: 0 });
    assert.deepEqual([retryOut.completed, retryOut.count, attempt], [true, 1, 2]);

    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const busySql = createMockSql((q) => (/pg_try_advisory_xact_lock/i.test(q) ? [{ timeout_set: '120000', lock_acquired: false }] : []));
      const busyOut = await refreshDomainIntelligenceRollup(busySql, { workspaceId: 9, lockRetries: 2, lockRetryDelayMs: 0 });
      assert.deepEqual([busyOut.skipped, busyOut.skip_reason, busyOut.completed], [true, 'lock_contention', false]);
      assert.ok(warnings.some((w) => /Advisory lock contention for ws=9.*3 attempt/i.test(w)));
    } finally {
      console.warn = origWarn;
    }

    const leftRail = getPinDetailsLeftRailHtml();
    assert.match(leftRail, /dossier\?\.creative\?\.canonical_has_dossier === true \? pinDossierHref\(dossier\.creative\.root_pin_id\) : externalPinterestPinUrl\(dossier\.creative\.root_pin_id\)/);
    assert.match(leftRail, /:disabled="isSyncing \|\| dossier\?\.creative\?\.is_deleted === true"/);

    const wlPins = renderWatchlistPinsTabHtml();
    assert.ok(wlPins.includes('!isOrganicDomain(item.pin_domain) && item.pin_is_removed_404 !== true'));
    assert.ok(wlPins.includes('!isOrganicDomain(item.pin_domain) && item.pin_is_removed_404 === true'));
    assert.ok(wlPins.includes('|| item.pin_is_removed_404 === true'));

    const serpIntel = renderSerpStudioIntelligenceTab();
    assert.ok(serpIntel.includes('window.PAE?.nav?.domainHref ? window.PAE.nav.domainHref(dom.domain, { folder_id: activeFolderId || \'\' })'));

    const rig = makePinDossierRig('900000001234');
    rig.doc.referrer = `${rig.win.location.origin}/keywords/boho-living-room`;
    const refCtx = rig.appInstance._resolveBreadcrumbFromReferrer();
    assert.deepEqual([refCtx.source, refCtx.keyword], ['keyword', 'boho living room']);
    rig.appInstance.originSource = 'domain';
    rig.appInstance.originDomain = 'uploaded by user';
    rig.appInstance.originReturnUrl = '';
    assert.equal(rig.appInstance.getBackUrl(), '/domains?domain_type=linkless');
    rig.appInstance.originSource = 'creator';
    rig.appInstance.originCreator = 'gone_creator';
    rig.appInstance.dossier = { creator_summary: { username: 'gone_creator', is_owned: true, is_removed_404: true } };
    assert.equal(rig.appInstance.getBackUrl(), '/creators');
  });
});
