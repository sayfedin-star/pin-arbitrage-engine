/**
 * src/modules/domains/dossier-blueprint-service.mjs
 *
 * Deep Domain Forensic Dossier & Marketing Angle Classifier Public Facade.
 */

import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { isSharedMultiTenantHost } from '../../domain/verified-domain-ownership.mjs';
import { markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { isPinterestInternalDomain } from './domain-constants.mjs';
import {
  resolveDomainOwnerFields,
  readDossierDomainOwnerSignals
} from './domain-official-owners-cache.mjs';
import { fetchAndCacheDomainAdNetwork } from './ad-network-service.mjs';
import { fetchAndCacheDomainAge } from './whois-age-service.mjs';
import {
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
    current_ad_network: 'organic_unlinked',
    ad_network: 'organic_unlinked',
    ad_network_history: [],
    ads_txt_status: 'organic_unlinked'
  };

  const rollupPromise = isOrganicVault
    ? Promise.resolve({ ageInfo: organicAgeStub, adInfo: organicAdStub })
    : (fastPath
        ? fetchDomainRollupFastPath(sql, cleanDomain)
        : Promise.all([
            fetchAndCacheDomainAge(sql, cleanDomain, { fastPath: false, workspaceId: wid }),
            fetchAndCacheDomainAdNetwork(sql, cleanDomain, { fastPath: false, workspaceId: wid }).catch((err) => {
              console.warn(`[getDomainDeepDossier] Ad-network lookup failed for ${cleanDomain}:`, err?.message || err);
              return null;
            })
          ]).then(([ageInfo, adInfo]) => ({ ageInfo, adInfo })));

  const [rollupBundle, serpPins, umpPins, ownerSignals] = await Promise.all([
    rollupPromise,
    queryDomainSerpPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }),
    queryDomainMasterPins(sql, { cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }),
    isOrganicVault
      ? Promise.resolve({ cachedOwnerEntry: null, profileVerifiedOwners: [] })
      : readDossierDomainOwnerSignals(sql, { workspaceId: wid, cleanDomain, guardQueryTimeout })
  ]);

  const { ageInfo, adInfo } = rollupBundle || {};

  const {
    pinsMap,
    keywordMatrixMap,
    accountsMap,
    pinOfficialUsers
  } = consolidateDomainPins({ serpPins, umpPins, kId, isOrganicVault });

  const officialOwner = resolveDomainOwnerFields(cleanDomain, {
    cachedOwnerEntry: ownerSignals?.cachedOwnerEntry || null,
    pinOfficialUsers,
    profileVerifiedOwners: ownerSignals?.profileVerifiedOwners || []
  });
  const isSharedHost = !isOrganicVault && (officialOwner.is_shared_host || isSharedMultiTenantHost(cleanDomain));
  const verifiedOwnerHandle = (!isSharedHost && !isOrganicVault && officialOwner.official_owner_verified && officialOwner.official_owner_username)
    ? officialOwner.official_owner_username
    : null;

  const { allPins, moneyUrls } = buildMoneyUrlsAndFinalizePins({
    pinsMap,
    accountsMap,
    cleanDomain,
    isOrganicVault
  });

  const combinedDomainPins = allPins;
  const visualPins = combinedDomainPins.filter((p) => Boolean(p.image_url && p.image_url.trim()));
  const keywordMonopoly = buildKeywordMonopolyMatrix(keywordMatrixMap);

  const brandRoot = cleanDomain.split('.')[0].replace(/[^a-z0-9]/g, '');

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

  const accountsList = Array.from(accountsMap.values()).map((acc) => {
    const isOfficialOwner = Boolean(verifiedOwnerHandle && acc.username === verifiedOwnerHandle);
    let role = 'SATELLITE_CREATOR';
    let roleLabel = 'Contributing Creator';
    let ownershipRole = 'SATELLITE_CREATOR';
    if (isOfficialOwner) {
      role = 'PRIMARY_BRAND';
      roleLabel = 'Official Domain Owner';
      ownershipRole = 'OFFICIAL_OWNER';
    } else if (!isSharedHost && !isOrganicVault && !verifiedOwnerHandle) {
      const isHeuristicBrand = acc.username === brandRoot ||
        (brandRoot.length >= 3 && acc.username.includes(brandRoot)) ||
        (brandRoot.length > 3 && brandRoot.includes(acc.username)) ||
        (acc.pins_count / Math.max(1, allPins.length)) >= 0.4;
      if (isHeuristicBrand) {
        role = 'PRIMARY_BRAND';
        roleLabel = 'Primary Brand Account';
        ownershipRole = 'PRIMARY_BRAND';
      }
    }
    const sisterDomains = crossMap.get(acc.username) || [];
    return {
      ...acc,
      daily_velocity: Number((acc.daily_velocity || 0).toFixed(1)),
      role,
      role_label: roleLabel,
      is_official_owner: isOfficialOwner,
      ownership_role: ownershipRole,
      sister_domains: sisterDomains
    };
  }).sort((a, b) => (
    (b.is_official_owner ? 2 : (b.role === 'PRIMARY_BRAND' ? 1 : 0)) -
    (a.is_official_owner ? 2 : (a.role === 'PRIMARY_BRAND' ? 1 : 0))
  ) || b.total_saves - a.total_saves);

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
  // and `total_daily_velocity` aggregate cleanly across all discovered workspace domain pins.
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
    official_owner_username: officialOwner.official_owner_username,
    official_owner_full_name: officialOwner.official_owner_full_name,
    official_owner_verified: officialOwner.official_owner_verified,
    official_owner_source: officialOwner.official_owner_source,
    is_shared_host: isSharedHost,
    age_info: ageInfo,
    ad_info: adInfo,
    needs_age_enrichment: Boolean(ageInfo?.needs_enrichment || ageInfo?.lookup_status === 'pending'),
    needs_ad_enrichment: Boolean(adInfo?.needs_enrichment || adInfo?.ads_txt_status === 'pending'),
    summary: {
      total_pins: totalPinsCount,
      all_catalog_pins_count: allCatalogPinsCount,
      catalog_only_pins_count: 0,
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
      sister_domains_count: new Set(crossFootprintRows.filter((r) => !isPinterestInternalDomain(r.cross_domain)).map((r) => r.cross_domain)).size,
      is_organic_vault: isOrganicVault,
      official_owner_username: officialOwner.official_owner_username,
      official_owner_full_name: officialOwner.official_owner_full_name,
      official_owner_verified: officialOwner.official_owner_verified,
      official_owner_source: officialOwner.official_owner_source,
      is_shared_host: isSharedHost
    },
    ranked_pins: unifiedRankedPins,
    catalog_pins: [],
    money_urls: moneyUrls,
    keyword_monopoly: keywordMonopoly,
    accounts: accountsList,
    visual_dna: visualDna,
    ...(degraded ? { degraded: true } : {})
  });
}
