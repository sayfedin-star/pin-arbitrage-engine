/**
 * tests/77-phase3a-ingest-domain-owners.test.mjs
 *
 * Phase 3A WT-1 verification:
 * - Official domain owner (`domain_official_user`) end-to-end retention across
 *   pin-formatter, SERP direct prep/deep-DNA, catalog hydration, Newborn, Related Pins,
 *   and master batch ingest (`ingestPinsBatch` cooldown-bypassing ON CONFLICT WHERE)
 * - Workspace `ws_domain_owners` (`1 -> N` `by_creator` & `by_domain`) materialization
 *   in `public.trends_cache`, shared multi-tenant host rejection (`@amazon`),
 *   `sample_accounts[0]` prioritization, `DOMAINS_LIST_200_SCHEMA` compliance, and
 *   Domain Dossier official-owner vs shared-host role classification
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import { buildPreparedSerpPins } from '../src/modules/keywords/serp-crawler-enrich.mjs';
import { enrichSerpPinsDeepDna } from '../src/modules/keywords/serp-crawler-deep-dna.mjs';
import { normalizeCandidateForMasterIngest } from '../src/modules/keywords/campaign-enrollment.mjs';
import {
  normalizePinResourceDetails,
  upsertMasterCatalogNonDestructiveTx
} from '../src/modules/pins/catalog-hydration.mjs';
import { prepareBatchIngestionPayload } from '../src/modules/pins/ingest-normalizer.mjs';
import { ingestPinsBatch } from '../src/modules/pins/repository.mjs';
import { normalizeSurfaceCandidatePin } from '../src/modules/newborn/surface-normalizers.mjs';
import { mergeCandidatePinRecords } from '../src/modules/newborn/surface-merge.mjs';
import { hydrateUserZeroCookie } from '../src/modules/newborn/surface-hydrators.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import {
  extractCreatorAndLinkMeta,
  deduplicateAndSortCandidateEdges
} from '../src/modules/related-pins/graph-writer-normalize.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  persistWorkspaceDomainOwnersTx,
  resolveDomainOwnerFields,
  prioritizeSampleAccounts
} from '../src/modules/domains/domain-official-owners-cache.mjs';
import {
  refreshDomainIntelligenceRollup,
  listDomainsIntelligenceFast
} from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { formatDomainsLeaderboardResponse } from '../src/modules/domains/rollup-filter-format.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './helpers/mock-harness.mjs';

function unwrapJsonParam(val) {
  if (!val) return null;
  if (typeof val === 'object' && 'value' in val) return unwrapJsonParam(val.value);
  if (typeof val === 'string') {
    try { return JSON.parse(val); } catch (_) { return null; }
  }
  return val;
}

const SALLY_OWNER = {
  username: 'sallysbaking',
  full_name: 'Sallys Baking',
  follower_count: 950000,
  is_verified_merchant: true
};

const AMAZON_OWNER = {
  username: 'amazon',
  full_name: 'Amazon',
  follower_count: 5000000,
  is_verified_merchant: true
};

describe('77.1 Pin Formatter & SERP Direct Prep + Cached Deep-DNA Official-Owner Retention', () => {
  it('preserves domain_official_user, native_creator, origin_pinner, and verified merchant across formatPin, SERP prep, and cached deep-DNA', async () => {
    const formatted = formatPin({
      id: '77100000000001',
      title: 'Chocolate Chip Cookies',
      link: 'https://www.sallysbakingaddiction.com/chewy-chocolate-chip-cookies/',
      domain: 'sallysbakingaddiction.com',
      pinner: { username: 'curator_one', full_name: 'Curator One', follower_count: 800, is_verified_merchant: true },
      link_domain: {
        id: 'sallysbakingaddiction.com',
        official_user: { username: '  @SallysBaking  ', full_name: 'Sally &amp; Baking', follower_count: '950,000', is_verified_merchant: true }
      }
    });
    assert.deepEqual(formatted.domain_official_user, { username: 'sallysbaking', full_name: 'Sally & Baking', follower_count: 950000, is_verified_merchant: true });
    assert.equal(formatPin({ id: '77100000000002', title: 'Bad Owner', link_domain: { official_user: { username: 'pin' } } }).domain_official_user, null);

    const serpRes = buildPreparedSerpPins({
      rawResults: [{
        id: '77100000000003',
        type: 'pin',
        title: 'Brown Butter Cookies',
        link: 'https://sallysbakingaddiction.com/brown-butter/',
        domain: 'sallysbakingaddiction.com',
        repin_count: 140,
        aggregated_pin_data: { aggregated_stats: { saves: 820 } },
        pinner: { username: 'curator_serp', full_name: 'Curator SERP', follower_count: 1200, is_verified_merchant: true },
        native_creator: { username: 'sallysbaking', full_name: 'Sallys Baking' },
        origin_pinner: { username: 'sallysbaking', full_name: 'Sallys Baking', follower_count: 950000, is_verified_merchant: true },
        linkDomain: { officialUser: { username: '@SallysBaking', fullName: 'Sallys Baking', followerCount: 950000, isVerifiedMerchant: true } }
      }],
      keywordText: 'cookies',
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
    const sp = serpRes.preparedPins[0];
    assert.deepEqual(sp.domain_official_user, SALLY_OWNER);
    assert.deepEqual(sp.metadata.domain_official_user, SALLY_OWNER);
    assert.equal(sp.metadata.pinner.is_verified_merchant, true);
    assert.equal(sp.creator_is_verified_merchant, true);
    assert.equal(sp.native_creator.username, 'sallysbaking');
    assert.equal(sp.origin_pinner.username, 'sallysbaking');
    assert.equal(sp.origin_creator_username, 'sallysbaking');

    const cachedPin = { pin_id: '77100000000004', metadata: { is_deep_hydrated: false } };
    const masterCacheMap = new Map([['77100000000004', {
      created_at_pinterest: '2025-10-01T00:00:00.000Z',
      is_hydrated: true,
      visual_annotations: ['Cookies'],
      metadata: { deep_dna_checked_at: new Date().toISOString(), domain_official_user: SALLY_OWNER }
    }]]);
    await enrichSerpPinsDeepDna({
      preparedPins: [cachedPin],
      baselineMap: new Map(),
      baselineSnapshotDate: null,
      masterCacheMap,
      recomputeVelocityAfterEnrich: () => {}
    });
    assert.equal(cachedPin.domain_official_user.username, 'sallysbaking');
    assert.equal(cachedPin.metadata.domain_official_user.username, 'sallysbaking');
  });
});

describe('77.2 Catalog Pin Detail Hydration Non-Destructive Official-Owner Persistence', () => {
  it('carries domain_official_user, pinner, native_creator, origin_pinner into metadata_patch and updates ON CONFLICT', async () => {
    const formatted = formatPin({
      id: '77200000000001',
      title: 'Homemade Cinnamon Rolls',
      link: 'https://sallysbakingaddiction.com/cinnamon-rolls/',
      domain: 'sallysbakingaddiction.com',
      aggregated_pin_data: { aggregated_stats: { saves: 1500 } },
      repin_count: 400,
      pinner: { username: 'saver_acct', full_name: 'Saver Acct', follower_count: 500, is_verified_merchant: true },
      native_creator: { username: 'sallysbaking', full_name: 'Sally' },
      origin_pinner: { username: 'sallysbaking', full_name: 'Sally', follower_count: 950000, is_verified_merchant: true },
      link_domain: { official_user: { username: 'SallysBaking', full_name: 'Sallys Baking', follower_count: 950000, is_verified_merchant: true } }
    });
    const details = normalizePinResourceDetails(formatted);
    assert.deepEqual(details.domain_official_user, SALLY_OWNER);
    assert.deepEqual(details.metadata_patch.domain_official_user, SALLY_OWNER);
    assert.equal(details.metadata_patch.pinner.username, 'saver_acct');
    assert.equal(details.metadata_patch.native_creator.username, 'sallysbaking');
    assert.equal(details.metadata_patch.origin_pinner.username, 'sallysbaking');
    assert.equal(details.metadata_patch.creator_is_verified_merchant, true);

    const mockTx = createMockSql(() => [{ cnt: 1 }]);
    // Same-batch partial Row 2 without domain_official_user must NOT wipe Row 1's attribution metadata_patch
    assert.equal(await upsertMasterCatalogNonDestructiveTx(mockTx, [
      details,
      { pin_id: '77200000000001', title: 'Homemade Cinnamon Rolls', domain_official_user: null, metadata_patch: { domain_official_user: null } }
    ]), 1);
    const upsertCall = mockTx.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.match(
      upsertCall.sql,
      /EXCLUDED\.metadata->'domain_official_user'\s+IS DISTINCT FROM\s+universal_master_pins\.metadata->'domain_official_user'\s+AND\s+EXCLUDED\.metadata->'domain_official_user'\s+IS NOT NULL/i
    );
    const rowsArg = upsertCall.values.map(unwrapJsonParam).find((v) => Array.isArray(v) && v[0]?.pin_id === '77200000000001');
    assert.deepEqual(rowsArg[0].metadata_patch.domain_official_user, SALLY_OWNER);
    assert.equal(rowsArg[0].metadata_patch.pinner.username, 'saver_acct');
    assert.equal(rowsArg[0].metadata_patch.native_creator.username, 'sallysbaking');
    assert.equal(rowsArg[0].metadata_patch.creator_is_verified_merchant, true);
  });
});

describe('77.3 Newborn, Campaign Enrollment, Related Pins & UserResource domain_verified', () => {
  it('preserves domain_official_user end-to-end across Newborn surface normalizer, merge, campaign enrollment, and harvester-db', async () => {
    const expectedNagi = { username: 'recipetineats', full_name: 'Nagi', follower_count: 410000, is_verified_merchant: false };
    const candA = normalizeSurfaceCandidatePin({
      id: '77300000000001',
      title: 'Garlic Herb Focaccia',
      link: 'https://recipetineats.com/focaccia/',
      domain: 'recipetineats.com',
      aggregated_pin_data: { aggregated_stats: { saves: 350 } },
      repin_count: 90,
      pinner: { username: 'baking_curator', full_name: 'Baking Curator', follower_count: 1000 },
      link_domain: { id: 'recipetineats.com', official_user: { username: 'RecipeTinEats', full_name: 'Nagi', follower_count: 410000 } }
    }, { surface: 'pin_serp_capsules', is_hydrated: true });
    assert.deepEqual(candA.domain_official_user, expectedNagi);

    const candB = normalizeSurfaceCandidatePin({ id: '77300000000001', title: 'Garlic Herb Focaccia' }, { surface: 'home_feed' });
    assert.equal(candB.domain_official_user, null);
    const merged = mergeCandidatePinRecords(candA, candB);
    assert.deepEqual(merged.domain_official_user, expectedNagi);

    const masterNorm = normalizeCandidateForMasterIngest(merged);
    assert.deepEqual(masterNorm.domain_official_user, expectedNagi);
    assert.deepEqual(masterNorm.metadata.domain_official_user, expectedNagi);

    const harvestSql = createMockSql((q) => (q.includes('INSERT INTO universal_master_pins') ? [{ pin_id: '77300000000001', is_insert: true }] : []));
    await upsertStagedCandidatesBatch(harvestSql, [merged], { workspaceId: 1 });
    const umpCall = harvestSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    const wnpCall = harvestSql.calls.find((c) => c.sql.includes('INSERT INTO workspace_newborn_pins'));
    const umpRows = umpCall.values.map(unwrapJsonParam).find((v) => Array.isArray(v) && v[0]?.pin_id === '77300000000001');
    const wnpRows = wnpCall.values.map(unwrapJsonParam).find((v) => Array.isArray(v) && v[0]?.pin_id === '77300000000001');
    assert.equal(umpRows[0].metadata.domain_official_user.username, 'recipetineats');
    assert.equal(wnpRows[0].metadata.domain_official_user.username, 'recipetineats');
  });

  it('captures domain_verified in hydrateUserZeroCookie and link_domain.official_user in related-pins graph normalizer', async () => {
    const userRes = await hydrateUserZeroCookie('sallysbaking', {
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { resource_response: { data: { username: 'sallysbaking', full_name: 'Sallys Baking', website_url: 'https://www.sallysbakingaddiction.com/', follower_count: 950000, domain_verified: true, is_verified_merchant: false } } }
      })
    });
    assert.equal(userRes.ok, true);
    assert.equal(userRes.user.domain_verified, true);
    assert.equal(userRes.user.is_verified_merchant, false);

    // String 'false'/'true' must NOT coerce to boolean true in hydrateUserZeroCookie
    const stringFlagRes = await hydrateUserZeroCookie('string_flag_user', {
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { resource_response: { data: { username: 'string_flag_user', full_name: 'Str', domain_verified: 'false', is_verified_merchant: 'true' } } }
      })
    });
    assert.equal(stringFlagRes.user.domain_verified, false);
    assert.equal(stringFlagRes.user.is_verified_merchant, false);

    const relMeta = extractCreatorAndLinkMeta({
      pinner: { username: '@curator', full_name: 'Curator' },
      link: 'https://minimalistbaker.com/brownies/',
      link_domain: { id: 'minimalistbaker.com', official_user: { username: '@MinimalistBaker', full_name: 'Minimalist Baker', follower_count: 820000, is_verified_merchant: true } }
    });
    assert.deepEqual(relMeta.domain_official_user, { username: 'minimalistbaker', full_name: 'Minimalist Baker', follower_count: 820000, is_verified_merchant: true });
    const deduped = deduplicateAndSortCandidateEdges([
      { seed_pin_id: '77300000000010', candidate_pin_id: '77300000000011', title: 'Fudgy Brownies', saves: 200 },
      { seed_pin_id: '77300000000010', candidate_pin_id: '77300000000011', title: 'Fudgy Brownies', saves: 150, ...relMeta }
    ]);
    assert.equal(deduped[0].domain_official_user.username, 'minimalistbaker');
  });
});

describe('77.4 Master Batch Ingest Normalization & Cooldown-Bypassing ON CONFLICT Trigger', () => {
  it('normalizes domain_official_user across batch dedup and triggers ON CONFLICT update within 15m cooldown', async () => {
    const prepared = prepareBatchIngestionPayload([
      { pin_id: '77400000000001', title: 'Air Fryer Salmon', domain: 'recipetineats.com', destination_url: 'https://recipetineats.com/salmon/', save_count: 300 },
      { pin_id: '77400000000001', title: 'Air Fryer Salmon', domain: 'recipetineats.com', destination_url: 'https://recipetineats.com/salmon/', save_count: 300, link_domain: { official_user: { username: '@RecipeTinEats', full_name: 'Nagi &amp; Team', follower_count: 410000 } } },
      { pin_id: '77400000000001', title: 'Air Fryer Salmon', domain: 'recipetineats.com', save_count: 300, metadata: { domain_official_user: { username: 'pin' } } },
      { pin_id: '77400000000002', title: 'Amazon Gadget', domain: 'amazon.com', destination_url: 'https://www.amazon.com/dp/B09XYZ', save_count: 500, link_domain: { official_user: AMAZON_OWNER } },
      { pin_id: '77400000000003', title: 'Invalid Owner Pin', domain: 'cleanblog.com', save_count: 100, metadata: { domain_official_user: { username: 'pin' } } }
    ]);
    const row1 = prepared.rows.find((r) => r.pin_id === '77400000000001');
    const row2 = prepared.rows.find((r) => r.pin_id === '77400000000002');
    const row3 = prepared.rows.find((r) => r.pin_id === '77400000000003');
    assert.deepEqual(row1.metadata.domain_official_user, { username: 'recipetineats', full_name: 'Nagi & Team', follower_count: 410000, is_verified_merchant: false });
    assert.equal(row2.metadata.domain_official_user.username, 'amazon');
    assert.equal('domain_official_user' in row3.metadata, false);

    const batchSql = createMockSql(() => [{ pin_id: '77400000000001', is_insert: false }]);
    await ingestPinsBatch(batchSql, [{
      pin_id: '77400000000001',
      title: 'Air Fryer Salmon',
      domain: 'recipetineats.com',
      save_count: 300,
      link_domain: { official_user: { username: 'recipetineats', full_name: 'Nagi', follower_count: 410000 } }
    }]);
    const sqlStmt = batchSql.calls[0].sql;
    const conflictStart = sqlStmt.indexOf('ON CONFLICT (pin_id) DO UPDATE SET');
    const upsertPinsSlice = sqlStmt.slice(conflictStart, sqlStmt.indexOf('RETURNING pin_id, (xmax = 0)', conflictStart));
    const cooldownIdx = upsertPinsSlice.indexOf("INTERVAL '15 minutes'");
    const officialIdx = upsertPinsSlice.indexOf("EXCLUDED.metadata->'domain_official_user' IS NOT NULL");
    assert.ok(officialIdx > 0 && cooldownIdx > officialIdx, 'domain_official_user trigger must bypass the 15-minute cooldown gate');
    assert.ok(upsertPinsSlice.includes("universal_master_pins.metadata->'domain_official_user' IS NULL"));
  });
});

describe('77.5 Workspace ws_domain_owners 1->N Materialization, Shared-Host Rejection & Sample Accounts', () => {
  it('materializes 1->N by_creator & by_domain in trends_cache, rejects @amazon shared hosts, and prioritizes sample_accounts[0]', async () => {
    const pureSql = createMockSql(() => []);
    const purePayload = await persistWorkspaceDomainOwnersTx(pureSql, 5, [
      { domain: 'sallysbakingaddiction.com', pin_official_users: [SALLY_OWNER], profile_verified_owners: [] },
      { domain: 'sallyscookies.com', pin_official_users: [SALLY_OWNER], profile_verified_owners: [] },
      {
        domain: 'minimalistbaker.com',
        pin_official_users: [],
        profile_verified_owners: [{ username: 'minimalistbaker', display_name: 'Minimalist Baker', website_url: 'https://www.minimalistbaker.com/', follower_count: 820000, metadata: { domain_verified: true, is_verified_merchant: true } }]
      },
      {
        domain: 'stringbool.example',
        pin_official_users: [],
        profile_verified_owners: [{ username: 'string_bool_imposter', display_name: 'Imposter', website_url: 'https://stringbool.example/', follower_count: 900000, metadata: { domain_verified: 'true' } }]
      },
      {
        domain: 'amazon.com',
        pin_official_users: [AMAZON_OWNER],
        profile_verified_owners: [{ username: 'amazon', display_name: 'Amazon', website_url: 'https://www.amazon.com/', follower_count: 5000000, metadata: { domain_verified: true, is_verified_merchant: true } }]
      },
      { domain: 'a.co', pin_official_users: [AMAZON_OWNER], profile_verified_owners: [] },
      {
        domain: 'etsy.com',
        pin_official_users: [],
        profile_verified_owners: [{ username: 'etsy_seller', display_name: 'Etsy Seller', website_url: 'https://www.etsy.com/shop/test', follower_count: 12000, metadata: { domain_verified: true } }]
      }
    ], { referenceTime: '2026-12-13T08:00:00.000Z' });
    assert.deepEqual(Object.keys(purePayload.by_domain).sort(), ['minimalistbaker.com', 'sallysbakingaddiction.com', 'sallyscookies.com']);
    assert.equal(purePayload.by_domain['stringbool.example'], undefined, 'String domain_verified="true" must be rejected');
    assert.deepEqual(purePayload.by_creator, { minimalistbaker: ['minimalistbaker.com'], sallysbaking: ['sallysbakingaddiction.com', 'sallyscookies.com'] });
    assert.equal(purePayload.by_domain['sallysbakingaddiction.com'].source, 'pin_official_user');
    assert.equal(purePayload.by_domain['minimalistbaker.com'].source, 'profile_verified');
    assert.equal(purePayload.by_domain['amazon.com'], undefined);
    assert.equal(purePayload.by_creator.amazon, undefined);

    const refreshSql = createMockSql((q) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) return [{ timeout_set: '120000', lock_acquired: true }];
      if (/INSERT INTO domain_intelligence_rollup/i.test(q)) {
        return [
          { domain: 'sallysbakingaddiction.com', pin_official_users: [SALLY_OWNER], profile_verified_owners: [] },
          { domain: 'sallyscookies.com', pin_official_users: [SALLY_OWNER], profile_verified_owners: [] },
          {
            domain: 'minimalistbaker.com',
            pin_official_users: [],
            profile_verified_owners: [{ username: 'minimalistbaker', display_name: 'Minimalist Baker', website_url: 'https://www.minimalistbaker.com', follower_count: 820000, metadata: { domain_verified: true } }]
          },
          {
            domain: 'amazon.com',
            pin_official_users: [AMAZON_OWNER],
            profile_verified_owners: [{ username: 'amazon', display_name: 'Amazon', website_url: 'https://www.amazon.com', follower_count: 5000000, metadata: { domain_verified: true } }]
          }
        ];
      }
      return [];
    });

    const refreshOut = await refreshDomainIntelligenceRollup(refreshSql, { workspaceId: 5 });
    assert.equal(refreshOut.success, true);
    assert.equal(refreshOut.count, 4);
    const rollupCall = refreshSql.calls.find((c) => c.sql.includes('INSERT INTO domain_intelligence_rollup'));
    assert.ok(rollupCall.sql.includes("jsonb_agg(DISTINCT ump.metadata->'domain_official_user')"), 'pin_official_agg must deduplicate with DISTINCT');
    assert.ok(rollupCall.sql.includes("cp.metadata->'domain_verified' = 'true'::jsonb"), 'profile_verified_agg must enforce strict JSONB boolean true');
    assert.ok(rollupCall.sql.includes('pruned_owners AS (') && rollupCall.sql.includes('DELETE FROM trends_cache'));

    const cacheCall = refreshSql.calls.find((c) => c.sql.includes('INSERT INTO trends_cache'));
    assert.ok(cacheCall && cacheCall.values.includes(WS_DOMAIN_OWNERS_CACHE_KIND) && cacheCall.values.includes(WS_DOMAIN_OWNERS_COUNTRY) && cacheCall.values.includes('5'));
    assert.match(cacheCall.sql, /INTERVAL '30 days'/i);
    const cachePayload = cacheCall.values.map(unwrapJsonParam).find((v) => v && typeof v === 'object' && 'by_domain' in v && 'by_creator' in v);
    assert.deepEqual(cachePayload.by_creator.sallysbaking, ['sallysbakingaddiction.com', 'sallyscookies.com']);
    assert.equal(cachePayload.by_domain['amazon.com'], undefined);

    const sampleUpdateCall = refreshSql.calls.find((c) => c.sql.includes('UPDATE domain_intelligence_rollup dir'));
    const samplePairs = sampleUpdateCall.values.map(unwrapJsonParam).find((v) => Array.isArray(v) && v[0]?.owner_username);
    assert.equal(samplePairs.some((p) => p.domain === 'amazon.com'), false);
    assert.ok(samplePairs.some((p) => p.domain === 'sallysbakingaddiction.com' && p.owner_username === 'sallysbaking'));

    const claimSyncCall = refreshSql.calls.find((c) => c.sql.includes('UPDATE competitor_profiles cp'));
    const claimRows = claimSyncCall.values.map(unwrapJsonParam).find((v) => Array.isArray(v) && v[0]?.username);
    assert.equal(claimRows.some((r) => r.username === 'amazon'), false);
    assert.deepEqual(claimRows.find((r) => r.username === 'sallysbaking').domains, ['sallysbakingaddiction.com', 'sallyscookies.com']);
  });
});

describe('77.6 Leaderboard Schema Compliance & Domain Dossier Shared-Host Role Classification', () => {
  it('enriches leaderboard rows, rejects poisoned shared-host cache entries, and passes DOMAINS_LIST_200_SCHEMA', async () => {
    assert.deepEqual(resolveDomainOwnerFields('amazon.com', { cachedOwnerEntry: { ...AMAZON_OWNER, verified: true, source: 'pin_official_user' } }), {
      official_owner_username: null,
      official_owner_full_name: null,
      official_owner_verified: false,
      official_owner_source: 'shared_host_rejected',
      is_shared_host: true
    });
    for (const badCached of [
      { username: 'imposter', verified: false, source: 'unverified' },
      { username: 'imposter', verified: 'true', source: 'pin_official_user' },
      { username: 'imposter', domain_verified: false },
      { username: 'imposter', source: 'shared_host_rejected' }
    ]) {
      assert.deepEqual(resolveDomainOwnerFields('independentblog.com', { cachedOwnerEntry: badCached }), {
        official_owner_username: null,
        official_owner_full_name: null,
        official_owner_verified: false,
        official_owner_source: 'unverified',
        is_shared_host: false
      });
    }
    assert.deepEqual(prioritizeSampleAccounts(['curator_b', 'sallysbaking', 'curator_a'], { official_owner_username: 'sallysbaking', official_owner_verified: true, is_shared_host: false }), ['sallysbaking', 'curator_b', 'curator_a']);

    const mockRows = [
      { domain: 'sallysbakingaddiction.com', total_pins: 18, total_saves: 12000, accounts_count: 3, sample_accounts: ['curator_b', 'sallysbaking'], official_owner_entry: { ...SALLY_OWNER, verified: true, source: 'pin_official_user' }, total_filtered_domains: 2, external_ranked_domains: 2 },
      { domain: 'amazon.com', total_pins: 40, total_saves: 25000, accounts_count: 10, sample_accounts: ['aff_one', 'amazon'], official_owner_entry: { ...AMAZON_OWNER, verified: true, source: 'pin_official_user' }, total_filtered_domains: 2, external_ranked_domains: 2 }
    ];
    const formatted = formatDomainsLeaderboardResponse(mockRows, { page: 1, limit: 50 });
    assert.equal(formatted.domains[0].official_owner_username, 'sallysbaking');
    assert.equal(formatted.domains[0].official_owner_verified, true);
    assert.equal(formatted.domains[0].official_owner_source, 'pin_official_user');
    assert.equal(formatted.domains[0].is_shared_host, false);
    assert.equal(formatted.domains[0].sample_accounts[0], 'sallysbaking');
    assert.equal(formatted.domains[1].official_owner_username, null);
    assert.equal(formatted.domains[1].official_owner_source, 'shared_host_rejected');
    assert.equal(formatted.domains[1].is_shared_host, true);

    const fastSql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) return [{ id: 1, name: 'WS1', slug: 'ws-1', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (q.includes('FROM domain_intelligence_rollup r')) return mockRows;
      return [];
    });
    const fastDirect = await listDomainsIntelligenceFast(fastSql, { workspaceId: 1, limit: 50, allowBackgroundRefresh: false });
    assert.equal(fastDirect.domains[0].official_owner_username, 'sallysbaking');
    assert.equal(fastDirect.domains[1].is_shared_host, true);

    const app = makeTestApp({ sql: fastSql });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/domains?force=true', headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' } });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      const sallyRow = body.domains.find((d) => d.domain === 'sallysbakingaddiction.com');
      const amazonRow = body.domains.find((d) => d.domain === 'amazon.com');
      assert.equal(sallyRow.official_owner_username, 'sallysbaking');
      assert.equal(sallyRow.official_owner_full_name, 'Sallys Baking');
      assert.equal(sallyRow.official_owner_verified, true);
      assert.equal(sallyRow.official_owner_source, 'pin_official_user');
      assert.equal(sallyRow.is_shared_host, false);
      assert.equal(amazonRow.official_owner_username, null);
      assert.equal(amazonRow.official_owner_verified, false);
      assert.equal(amazonRow.official_owner_source, 'shared_host_rejected');
      assert.equal(amazonRow.is_shared_host, true);
    } finally {
      await app.close();
    }
  });

  it('refuses PRIMARY_BRAND for @amazon on amazon.com dossier and assigns OFFICIAL_OWNER cleanly on verified independent domains', async () => {
    const amazonSql = createMockSql((q) => (
      q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')
        ? [
            { pin_id: '77600000000001', keyword_id: 10, keyword_name: 'kitchen gadgets', rank_position: 1, is_displaced: false, title: 'Stand Mixer', destination_url: 'https://www.amazon.com/dp/B001', creator_username: 'amazon', saves: 5000, domain_official_user: AMAZON_OWNER },
            { pin_id: '77600000000002', keyword_id: 10, keyword_name: 'kitchen gadgets', rank_position: 2, is_displaced: false, title: 'Affiliate Finds', destination_url: 'https://www.amazon.com/dp/B002', creator_username: 'affiliate_curations', saves: 1200, domain_official_user: AMAZON_OWNER }
          ]
        : []
    ));
    const amazonDossier = await getDomainDeepDossier(amazonSql, 'amazon.com', { workspaceId: 1, fastPath: true });
    assert.equal(amazonDossier.is_shared_host, true);
    assert.equal(amazonDossier.official_owner_username, null);
    assert.equal(amazonDossier.official_owner_verified, false);
    assert.equal(amazonDossier.official_owner_source, 'shared_host_rejected');
    assert.equal(amazonDossier.summary.is_shared_host, true);
    const amazonAcc = amazonDossier.accounts.find((a) => a.username === 'amazon');
    assert.equal(amazonAcc.role, 'SATELLITE_CREATOR');
    assert.equal(amazonAcc.is_official_owner, false);
    assert.equal(amazonAcc.ownership_role, 'SATELLITE_CREATOR');

    const brandSql = createMockSql((q) => (
      q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')
        ? [
            { pin_id: '77600000000010', keyword_id: 20, keyword_name: 'chocolate cake', rank_position: 1, is_displaced: false, title: 'Triple Chocolate Cake', destination_url: 'https://sallysbakingaddiction.com/chocolate-cake/', creator_username: 'sallysbaking', saves: 4000, domain_official_user: SALLY_OWNER },
            { pin_id: '77600000000011', keyword_id: 20, keyword_name: 'chocolate cake', rank_position: 2, is_displaced: false, title: 'Fan Repost Cake', destination_url: 'https://sallysbakingaddiction.com/chocolate-cake-2/', creator_username: 'sallysbakingfan', saves: 8000, domain_official_user: SALLY_OWNER },
            { pin_id: '77600000000012', keyword_id: 20, keyword_name: 'chocolate cake', rank_position: 3, is_displaced: false, title: 'Curated Dessert', destination_url: 'https://sallysbakingaddiction.com/chocolate-cake-3/', creator_username: 'curator_heavy', saves: 6000, domain_official_user: SALLY_OWNER }
          ]
        : []
    ));
    const brandDossier = await getDomainDeepDossier(brandSql, 'sallysbakingaddiction.com', { workspaceId: 1, fastPath: true });
    assert.equal(brandDossier.is_shared_host, false);
    assert.equal(brandDossier.official_owner_username, 'sallysbaking');
    assert.equal(brandDossier.official_owner_full_name, 'Sallys Baking');
    assert.equal(brandDossier.official_owner_verified, true);
    assert.equal(brandDossier.official_owner_source, 'pin_official_user');
    assert.equal(brandDossier.accounts[0].username, 'sallysbaking');
    assert.equal(brandDossier.accounts[0].is_official_owner, true);
    assert.equal(brandDossier.accounts[0].ownership_role, 'OFFICIAL_OWNER');
    assert.equal(brandDossier.accounts[0].role, 'PRIMARY_BRAND');
    assert.equal(brandDossier.accounts.find((a) => a.username === 'sallysbakingfan').role, 'SATELLITE_CREATOR');
    assert.equal(brandDossier.accounts.find((a) => a.username === 'curator_heavy').role, 'SATELLITE_CREATOR');
  });
});
