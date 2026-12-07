/**
 * src/modules/domains/dossier-blueprint-service.mjs
 *
 * Deep Domain Forensic Dossier, Publisher Network Sybil/PBN Detection,
 * Marketing Angle Classifier & One-Click Arbitrage Attack Blueprint Public Facade.
 */

import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { isPinterestInternalDomain } from './domain-constants.mjs';
import { fetchAndCacheDomainAdNetwork } from './ad-network-service.mjs';
import { fetchAndCacheDomainAge } from './whois-age-service.mjs';
import {
  computeSybilPbnMetrics,
  detectMarketingAngle,
  buildVisualDnaProfile
} from './dossier-blueprint-analytics.mjs';
import {
  fetchDomainRollupFastPath,
  queryDomainSerpPins,
  queryDomainMasterPins,
  queryDomainCrossFootprint
} from './dossier-blueprint-queries.mjs';
import { consolidateDomainPins } from './dossier-blueprint-aggregators.mjs';
import {
  buildMoneyUrlsAndFinalizePins,
  buildKeywordMonopolyMatrix
} from './dossier-blueprint-matrices.mjs';
import { buildDomainArbitrageBlueprintPayload } from './dossier-blueprint-generator.mjs';

export { detectMarketingAngle };

/**
 * Deep Forensic Dossier for a Specific Domain.
 */
export async function getDomainDeepDossier(sql, rawDomain, { folderId = null, keywordId = null, workspaceId = null, fastPath = true } = {}) {
  const isOrganicVault = typeof rawDomain === 'string' && (
    rawDomain.trim().toLowerCase() === 'uploaded by user' ||
    rawDomain.trim().toLowerCase() === 'uploaded-by-user' ||
    rawDomain.trim().toLowerCase() === 'organic'
  );
  const cleanDomain = isOrganicVault ? 'uploaded by user' : normalizeExternalDomain(rawDomain);
  if (!cleanDomain) throw new Error('Valid domain is required.');

  const fId = folderId && !isNaN(Number(folderId)) ? Number(folderId) : null;
  const kId = keywordId && !isNaN(Number(keywordId)) ? Number(keywordId) : null;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  let degraded = false;
  // Catch blocks only handle genuine network timeouts/aborts, never swallow SQL syntax/schema errors
  const guardQueryTimeout = (err, queryName = 'query') => {
    const isTimeout = err?.name === 'AbortError' || err?.code === 'ETIMEDOUT' || err?.message?.includes('timeout');
    if (isTimeout) {
      degraded = true;
      console.warn(`[getDomainDeepDossier] Query ${queryName} timed out, falling back to empty set:`, err.message);
      return [];
    }
    throw err;
  };

  const organicAgeStub = {
    domain: 'uploaded by user',
    age_days: null,
    age_years: null,
    age_status: 'organic_unlinked',
    lookup_status: 'organic_vault'
  };
  const organicAdStub = {
    domain: 'uploaded by user',
    current_ad_network: 'unmonetized',
    ad_network: 'unmonetized',
    ad_network_history: [],
    ads_txt_status: 'organic_unlinked'
  };

  const rollupPromise = isOrganicVault
    ? Promise.resolve({ ageInfo: organicAgeStub, adInfo: organicAdStub })
    : (fastPath
        ? fetchDomainRollupFastPath(sql, cleanDomain)
        : Promise.all([
            fetchAndCacheDomainAge(sql, cleanDomain, { fastPath: false }),
            fetchAndCacheDomainAdNetwork(sql, cleanDomain, { fastPath: false }).catch((err) => {
              console.warn(`[getDomainDeepDossier] Ad-network lookup failed for ${cleanDomain}:`, err?.message || err);
              return null;
            })
          ]).then(([ageInfo, adInfo]) => ({ ageInfo, adInfo })));

  const [rollupBundle, serpPins, umpPins] = await Promise.all([
    rollupPromise,
    queryDomainSerpPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }),
    queryDomainMasterPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout })
  ]);

  const { ageInfo, adInfo } = rollupBundle || {};

  const {
    pinsMap,
    keywordMatrixMap,
    accountsMap,
    catalogOnlyVisualPins
  } = consolidateDomainPins({ serpPins, umpPins, kId, isOrganicVault });

  const { allPins, urlGroupsMap, moneyUrls } = buildMoneyUrlsAndFinalizePins({
    pinsMap,
    accountsMap,
    cleanDomain,
    isOrganicVault
  });

  const combinedDomainPins = [...allPins, ...catalogOnlyVisualPins];
  const visualPins = combinedDomainPins.filter((p) => Boolean(p.image_url && p.image_url.trim()));
  const keywordMonopoly = buildKeywordMonopolyMatrix(keywordMatrixMap);

  const brandRoot = cleanDomain.split('.')[0].replace(/[^a-z0-9]/g, '');
  const totalDomainPins = Math.max(1, combinedDomainPins.length);
  let sumSquaredShare = 0;
  for (const acc of accountsMap.values()) {
    const share = (acc.pins_count || 0) / totalDomainPins;
    sumSquaredShare += (share * share);
  }
  const hhiCreator = accountsMap.size > 0 ? Math.min(1, Math.max(0, sumSquaredShare)) : 1;
  const decentralizationScore = 1 - hhiCreator;

  let multiCreatorSlugsCount = 0;
  for (const u of urlGroupsMap.values()) {
    const creatorsOnSlug = new Set(u.pins.map((p) => p.creator_username).filter(Boolean));
    if (creatorsOnSlug.size > 1) multiCreatorSlugsCount++;
  }
  const totalMoneySlugs = Math.max(1, urlGroupsMap.size);
  const slugOverlapRatio = multiCreatorSlugsCount / totalMoneySlugs;
  const cSybil = accountsMap.size <= 1
    ? 0
    : Number((decentralizationScore * (0.3 + 0.7 * slugOverlapRatio)).toFixed(3));

  const sortedAccounts = Array.from(accountsMap.values())
    .sort((a, b) => b.pins_count - a.pins_count || b.total_saves - a.total_saves);
  const cleanUsernames = Array.from(new Set(sortedAccounts.slice(0, 50).map((acc) => acc.username).filter(Boolean)));

  const crossFootprintRows = await queryDomainCrossFootprint(sql, {
    cleanUsernames,
    cleanDomain,
    fId,
    kId,
    wid,
    guardQueryTimeout
  });

  const crossMap = new Map();
  for (const r of crossFootprintRows) {
    if (isPinterestInternalDomain(r.cross_domain)) continue;
    const u = String(r.username || '').replace(/^@+/, '').trim().toLowerCase();
    if (!crossMap.has(u)) crossMap.set(u, []);
    crossMap.get(u).push({ domain: r.cross_domain, pins_count: r.pins_count });
  }

  const sybilMetrics = computeSybilPbnMetrics({
    allPins,
    accountsMap,
    urlGroupsMap,
    crossMap,
    cleanDomain
  });

  const accountsList = Array.from(accountsMap.values()).map((acc) => {
    const isBrand = acc.username === brandRoot ||
      acc.username.includes(brandRoot) ||
      (brandRoot.length > 3 && brandRoot.includes(acc.username)) ||
      (acc.pins_count / Math.max(1, allPins.length)) >= 0.4;
    const sisterDomains = crossMap.get(acc.username) || [];
    return {
      ...acc,
      daily_velocity: Number((acc.daily_velocity || 0).toFixed(1)),
      role: isBrand ? 'PRIMARY_BRAND' : 'SATELLITE_CREATOR',
      role_label: isBrand ? 'Primary Brand Account' : 'Satellite / Ghost Creator',
      sister_domains: sisterDomains,
      is_sybil_ring: sisterDomains.length > 0,
      c_sybil: cSybil,
      sybil_risk_score: sybilMetrics.sybil_risk_score,
      sybil_tier: sybilMetrics.sybil_tier
    };
  }).sort((a, b) => (b.role === 'PRIMARY_BRAND' ? 1 : 0) - (a.role === 'PRIMARY_BRAND' ? 1 : 0) || b.total_saves - a.total_saves);

  const visualDna = buildVisualDnaProfile(combinedDomainPins);

  const activePins = allPins.filter((p) => p.best_rank !== null);
  const activeUniqueUrlsSet = isOrganicVault ? new Set() : new Set(activePins.filter((p) => p.clean_slug && p.clean_slug !== '/').map((p) => p.clean_slug));
  const activeUniqueUrls = activeUniqueUrlsSet.size;
  const activeTotalSaves = activePins.reduce((acc, p) => acc + (Number(p.saves) || 0), 0);

  const vaultUniqueUrlsSet = isOrganicVault
    ? new Set()
    : new Set(
        allPins
          .filter((p) => p.best_rank === null && p.is_displaced && p.clean_slug && p.clean_slug !== '/' && !activeUniqueUrlsSet.has(p.clean_slug))
          .map((p) => p.clean_slug)
      );

  // Exact Rollup-to-Dossier Parity (Zero SERP-Cliff Collapse):
  // `total_pins`, `total_saves`, `avg_saves` (over hydrated pins), `unique_urls`, `pins_per_url`,
  // and `total_daily_velocity` aggregate cleanly across all eligible workspace domain pins
  // while keeping `ranked_pins` and `catalog_pins` cleanly separated for UI tabs.
  const allCatalogPinsCount = combinedDomainPins.length;
  const totalPinsCount = allCatalogPinsCount;
  const combinedNonRootSlugs = isOrganicVault
    ? new Set()
    : new Set(combinedDomainPins.filter((p) => p.clean_slug && p.clean_slug !== '/').map((p) => p.clean_slug));
  const summaryUniqueUrls = isOrganicVault
    ? 0
    : (totalPinsCount > 0 ? Math.max(1, combinedNonRootSlugs.size) : 0);
  const summaryPinsPerUrl = isOrganicVault
    ? null
    : (summaryUniqueUrls > 0 ? Number((totalPinsCount / summaryUniqueUrls).toFixed(2)) : null);
  const summaryTotalSaves = combinedDomainPins.reduce((acc, p) => acc + (Number(p.saves) || 0), 0);
  const hydratedDomainPins = combinedDomainPins.filter((p) => p.is_hydrated && p.raw_saves != null);
  const summaryAvgSaves = hydratedDomainPins.length > 0
    ? Number((hydratedDomainPins.reduce((acc, p) => acc + Number(p.raw_saves || 0), 0) / hydratedDomainPins.length).toFixed(1))
    : 0;
  const summaryTotalDailyVelocity = Number(combinedDomainPins.reduce((acc, p) => acc + Math.max(0, Number(p.velocity || 0)), 0).toFixed(2));
  const allPinAges = combinedDomainPins.map((p) => p.pin_age_days).filter((d) => d !== null && Number.isFinite(d));

  const activeRankedPins = allPins.filter((p) => p.best_rank !== null || !p.is_displaced);
  const displacedRankedPins = allPins.filter((p) => p.best_rank === null && p.is_displaced);
  const unifiedRankedPins = [...activeRankedPins, ...displacedRankedPins];

  return markWireDecoded({
    success: true,
    domain: cleanDomain,
    age_info: ageInfo,
    ad_info: adInfo,
    needs_age_enrichment: Boolean(ageInfo?.needs_enrichment || ageInfo?.lookup_status === 'pending'),
    needs_ad_enrichment: Boolean(adInfo?.needs_enrichment || adInfo?.ads_txt_status === 'pending'),
    summary: {
      total_pins: totalPinsCount,
      all_catalog_pins_count: allCatalogPinsCount,
      catalog_only_pins_count: catalogOnlyVisualPins.length,
      active_surface_pins_count: allPins.length,
      visual_pins_count: visualPins.length,
      active_pins_count: activePins.length,
      active_total_saves: activeTotalSaves,
      top3_pins: allPins.filter((p) => p.best_rank !== null && p.best_rank <= 3).length,
      top10_pins: allPins.filter((p) => p.best_rank !== null && p.best_rank <= 10).length,
      rank_11_50_pins: allPins.filter((p) => p.best_rank !== null && p.best_rank >= 11 && p.best_rank <= 50).length,
      displaced_pins_count: displacedRankedPins.length,
      displaced_total_count: displacedRankedPins.length,
      displaced_remaining_count: 0,
      unique_urls: summaryUniqueUrls,
      all_unique_urls_count: summaryUniqueUrls,
      active_unique_urls_count: activeUniqueUrls,
      vault_unique_urls_count: vaultUniqueUrlsSet.size,
      pins_per_url: summaryPinsPerUrl,
      ranked_keywords_count: keywordMonopoly.length,
      active_slots_count: keywordMonopoly.reduce((acc, k) => acc + (k.active_slots || 0), 0),
      displaced_slots_count: keywordMonopoly.reduce((acc, k) => acc + (k.displaced_slots || 0), 0),
      total_saves: summaryTotalSaves,
      avg_saves: summaryAvgSaves,
      total_repins: combinedDomainPins.reduce((acc, p) => acc + Number(p.repins || 0), 0),
      total_comments: combinedDomainPins.reduce((acc, p) => acc + Number(p.comments || 0), 0),
      total_shares: combinedDomainPins.reduce((acc, p) => acc + Number(p.shares || 0), 0),
      total_reactions: combinedDomainPins.reduce((acc, p) => acc + Number(p.reactions || 0), 0),
      visual_saves: visualPins.reduce((acc, p) => acc + (Number(p.saves) || 0), 0),
      daily_saves_velocity: summaryTotalDailyVelocity,
      total_daily_velocity: summaryTotalDailyVelocity,
      avg_velocity: summaryTotalDailyVelocity,
      total_delta_saves_24h: combinedDomainPins.reduce((acc, p) => acc + Number(p.delta_saves_24h || 0), 0),
      total_gains_5d: combinedDomainPins.reduce((acc, p) => acc + Number(p.gains_5d || 0), 0),
      total_gains_7d: combinedDomainPins.reduce((acc, p) => acc + Number(p.gains_7d || 0), 0),
      total_gains_10d: combinedDomainPins.reduce((acc, p) => acc + Number(p.gains_10d || 0), 0),
      total_gains_15d: combinedDomainPins.reduce((acc, p) => acc + Number(p.gains_15d || 0), 0),
      min_pin_age_days: allPinAges.length > 0 ? Math.min(...allPinAges) : null,
      max_pin_age_days: allPinAges.length > 0 ? Math.max(...allPinAges) : null,
      best_rank: allPins.reduce((min, p) => (p.best_rank !== null ? (min === null ? p.best_rank : Math.min(min, p.best_rank)) : min), null),
      avg_rank: activePins.length > 0 ? Number((activePins.reduce((sum, p) => sum + p.best_rank, 0) / activePins.length).toFixed(1)) : null,
      visibility_score: Number(((allPins.filter((p) => p.best_rank !== null && p.best_rank <= 3).length * 100) + (allPins.filter((p) => p.best_rank !== null && p.best_rank > 3 && p.best_rank <= 10).length * 45) + (allPins.filter((p) => p.best_rank !== null && p.best_rank > 10 && p.best_rank <= 50).length * 12)).toFixed(1)),
      accounts_count: accountsMap.size,
      vulnerable_pins_count: allPins.filter((p) => p.is_vulnerable).length,
      decaying_monopoly_count: keywordMonopoly.filter((k) => k.is_decaying_monopoly).length,
      sybil_accounts_count: accountsList.filter((a) => a.role === 'SATELLITE_CREATOR').length,
      sybil_index: cSybil,
      c_sybil: cSybil,
      sybil_risk_score: sybilMetrics.sybil_risk_score,
      sybil_tier: sybilMetrics.sybil_tier,
      effective_creator_count: sybilMetrics.effective_creator_count,
      creative_multiplication_ratio: sybilMetrics.creative_multiplication_ratio,
      bipartite_slug_overlap: sybilMetrics.bipartite_slug_overlap,
      creator_hhi: Number(hhiCreator.toFixed(3)),
      creator_decentralization: Number(decentralizationScore.toFixed(3)),
      slug_overlap_ratio: Number(slugOverlapRatio.toFixed(3)),
      multi_creator_slugs_count: multiCreatorSlugsCount,
      sister_domains_count: new Set(crossFootprintRows.filter((r) => !isPinterestInternalDomain(r.cross_domain)).map((r) => r.cross_domain)).size,
      is_organic_vault: isOrganicVault
    },
    sybil_pbn_metrics: sybilMetrics,
    ranked_pins: unifiedRankedPins,
    catalog_pins: catalogOnlyVisualPins,
    money_urls: moneyUrls,
    keyword_monopoly: keywordMonopoly,
    accounts: accountsList,
    visual_dna: visualDna,
    ...(degraded ? { degraded: true } : {})
  });
}

/**
 * Generates the One-Click Arbitrage Attack Blueprint.
 */
export async function generateDomainArbitrageBlueprint(sql, rawDomain, options = {}) {
  const dossier = await getDomainDeepDossier(sql, rawDomain, options);
  return buildDomainArbitrageBlueprintPayload(dossier);
}
