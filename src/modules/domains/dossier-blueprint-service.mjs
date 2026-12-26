/**
 * src/modules/domains/dossier-blueprint-service.mjs
 *
 * Deep Domain Forensic Dossier & Marketing Angle Classifier Public Facade (`< 330 LOC`).
 *
 * Phase 3B invariants:
 * - Zero handle-substring or >=40% pin-share brand-guessing heuristics
 * - Deterministic Layer-0 verified official ownership ONLY on independent non-shared domains
 * - Cold-cache lazy owner self-warming + zero-404 workspace creator status flags across Surfaces 3..6
 * - 1:1 Header KPI reconciliation with inner Hub tabs & null-honest Total Daily Velocity
 * - Authentic resolved-to-resolved `Ex-<Network>` guard on monetization info
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isPinterestInternalDomain, normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { isSharedMultiTenantHost } from '../../domain/verified-domain-ownership.mjs';
import { markWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  resolveDomainOwnerFields,
  readDossierDomainOwnerSignals
} from './domain-official-owners-cache.mjs';
import {
  loadWorkspaceCreatorStatuses,
  resolveCreatorStatusFlags
} from './domain-official-owners-pure.mjs';
import { sanitizeAuthenticAdSwitch } from './domain-velocity-sentinel.mjs';
import { fetchAndCacheDomainAdNetwork } from './ad-network-service.mjs';
import { fetchAndCacheDomainAge } from './whois-age-service.mjs';
import {
  fetchDomainRollupFastPath,
  queryDomainSerpPins,
  queryDomainMasterPins,
  queryDomainCrossFootprint
} from './dossier-blueprint-queries.mjs';
import { consolidateDomainPins } from './dossier-blueprint-aggregators.mjs';
import { buildVisualDnaProfile } from './dossier-blueprint-visual-dna.mjs';
import {
  buildMoneyUrlsAndFinalizePins,
  buildKeywordMonopolyMatrix
} from './dossier-blueprint-matrices.mjs';
import { enforceDossierWireBudget } from './dossier-blueprint-budget.mjs';

function sanitizeDossierAdInfo(adInfo, isOrganicVault) {
  if (isOrganicVault || !adInfo || typeof adInfo !== 'object') return adInfo;
  const curNet = adInfo.ad_network || adInfo.current_ad_network || 'unchecked';
  const sw = sanitizeAuthenticAdSwitch(curNet, adInfo.previous_ad_network, adInfo.ad_switched_at || adInfo.switched_at);
  return {
    ...adInfo,
    previous_ad_network: sw.previous_ad_network,
    switched_at: sw.ad_switched_at,
    ad_switched_at: sw.ad_switched_at
  };
}

/**
 * Deep Forensic Dossier for a Specific Domain (external or linkless `'uploaded by user'`).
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
    previous_ad_network: null,
    switched_at: null,
    ad_switched_at: null,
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
              if (isFatalPgSqlError(err)) throw err;
              console.warn(`[getDomainDeepDossier] Ad-network lookup failed for ${cleanDomain}:`, err?.message || err);
              return null;
            })
          ]).then(([ageInfo, adInfo]) => ({ ageInfo, adInfo })));

  const [rollupBundle, serpPins, umpPins, ownerSignals] = await Promise.all([
    rollupPromise,
    queryDomainSerpPins(sql, { cleanDomain: isOrganicVault ? null : cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }),
    queryDomainMasterPins(sql, { cleanDomain: isOrganicVault ? null : cleanDomain, isOrganicVault, fId, kId, wid, guardQueryTimeout }),
    isOrganicVault
      ? Promise.resolve({ cachedOwnerEntry: null, profileVerifiedOwners: [] })
      : readDossierDomainOwnerSignals(sql, { workspaceId: wid, cleanDomain, guardQueryTimeout })
  ]);

  const { ageInfo, adInfo: rawAdInfo } = rollupBundle || {};
  const adInfo = sanitizeDossierAdInfo(rawAdInfo, isOrganicVault);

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

  const acctPinStats = new Map();
  for (const p of pinsMap.values()) {
    if (!p.creator_username) continue;
    const prev = acctPinStats.get(p.creator_username) || { pins: 0, saves: 0 };
    prev.pins += 1;
    prev.saves += Number(p.saves || 0);
    acctPinStats.set(p.creator_username, prev);
  }
  const sortedAccountsForCross = Array.from(accountsMap.values())
    .sort((a, b) => {
      const sa = acctPinStats.get(a.username) || { pins: 0, saves: 0 };
      const sb = acctPinStats.get(b.username) || { pins: 0, saves: 0 };
      return (sb.pins - sa.pins) || (sb.saves - sa.saves);
    });
  const cleanUsernames = Array.from(new Set(sortedAccountsForCross.slice(0, 50).map((acc) => acc.username).filter(Boolean)));
  const allStatusHandles = Array.from(new Set([
    ...(verifiedOwnerHandle ? [verifiedOwnerHandle] : []),
    ...Array.from(accountsMap.keys()),
    ...Array.from(pinsMap.values()).map((p) => p.creator_username).filter(Boolean)
  ]));

  const [crossFootprintRows, creatorStatusMap] = await Promise.all([
    queryDomainCrossFootprint(sql, {
      cleanUsernames,
      cleanDomain: isOrganicVault ? null : cleanDomain,
      fId,
      kId,
      wid,
      guardQueryTimeout
    }),
    wid !== null && allStatusHandles.length > 0
      ? loadWorkspaceCreatorStatuses(sql, wid, allStatusHandles, { guardQueryTimeout })
      : Promise.resolve(null)
  ]);

  const { allPins, moneyUrls } = buildMoneyUrlsAndFinalizePins({
    pinsMap,
    accountsMap,
    cleanDomain,
    isOrganicVault,
    creatorStatusMap
  });

  const combinedDomainPins = allPins;
  const visualPins = combinedDomainPins.filter((p) => Boolean(p.image_url && p.image_url.trim()));
  const finalizedPinsMap = new Map(allPins.map((p) => [p.pin_id, p]));
  const keywordMonopoly = buildKeywordMonopolyMatrix(keywordMatrixMap, { pinsMap: finalizedPinsMap });

  const crossMap = new Map();
  for (const r of crossFootprintRows) {
    if (isPinterestInternalDomain(r.cross_domain)) continue;
    const u = String(r.username || '').replace(/^@+/, '').trim().toLowerCase();
    if (!crossMap.has(u)) crossMap.set(u, []);
    crossMap.get(u).push({ domain: r.cross_domain, pins_count: r.pins_count });
  }

  const ownerStatus = verifiedOwnerHandle
    ? resolveCreatorStatusFlags(verifiedOwnerHandle, creatorStatusMap)
    : { is_tracked_in_workspace: null, is_personal_account: null, is_removed_404: false, profile_status: null };

  const accountsList = Array.from(accountsMap.values()).map((acc) => {
    const isOfficialOwner = Boolean(verifiedOwnerHandle && acc.username === verifiedOwnerHandle);
    const role = isOfficialOwner ? 'PRIMARY_BRAND' : 'SATELLITE_CREATOR';
    const roleLabel = isOfficialOwner ? 'Verified Owner · Claimed' : 'Contributing Creator';
    const ownershipRole = isOfficialOwner ? 'OFFICIAL_OWNER' : 'SATELLITE_CREATOR';
    const accStatus = resolveCreatorStatusFlags(acc.username, creatorStatusMap);
    const sisterDomains = crossMap.get(acc.username) || [];
    const {
      measured_velocity_pins: measuredCnt,
      measured_gains_7d_pins: measuredGains7dCnt,
      ...accRest
    } = acc;
    return {
      ...accRest,
      daily_velocity: (measuredCnt || 0) > 0 ? Number((acc.daily_velocity || 0).toFixed(1)) : null,
      gains_7d: (measuredGains7dCnt || 0) > 0 ? Math.round(acc.gains_7d || 0) : null,
      role,
      role_label: roleLabel,
      is_official_owner: isOfficialOwner,
      ownership_role: ownershipRole,
      is_tracked_in_workspace: accStatus.is_tracked_in_workspace,
      is_personal_account: accStatus.is_personal_account,
      is_removed_404: accStatus.is_removed_404,
      profile_status: accStatus.profile_status,
      sister_domains: sisterDomains
    };
  }).sort((a, b) => (
    (b.is_official_owner ? 1 : 0) - (a.is_official_owner ? 1 : 0)
  ) || b.total_saves - a.total_saves || b.pins_count - a.pins_count || a.username.localeCompare(b.username));

  const visualDna = buildVisualDnaProfile(combinedDomainPins);

  const activePins = allPins.filter((p) => p.best_rank !== null);
  const activeTotalSaves = activePins.reduce((acc, p) => acc + (Number(p.saves) || 0), 0);

  // Exact 1:1 Header KPI Reconciliation with Inner Hub Tabs:
  const totalPinsCount = combinedDomainPins.length;
  const summaryUniqueUrls = isOrganicVault ? 0 : moneyUrls.length;
  const activeUniqueUrls = isOrganicVault ? 0 : moneyUrls.filter((u) => u.active_pins_count > 0).length;
  const vaultUniqueUrlsCount = isOrganicVault ? 0 : moneyUrls.filter((u) => u.active_pins_count === 0 && u.vault_pins_count > 0).length;
  const uploadBoardsCount = isOrganicVault ? moneyUrls.length : 0;
  const summaryPinsPerUrl = isOrganicVault
    ? null
    : (summaryUniqueUrls > 0 ? Number((totalPinsCount / summaryUniqueUrls).toFixed(2)) : null);
  const summaryTotalSaves = combinedDomainPins.reduce((acc, p) => acc + (Number(p.saves) || 0), 0);
  const hydratedDomainPins = combinedDomainPins.filter((p) => p.is_hydrated && p.raw_saves != null);
  const summaryAvgSaves = hydratedDomainPins.length > 0
    ? Number((hydratedDomainPins.reduce((acc, p) => acc + Number(p.raw_saves || 0), 0) / hydratedDomainPins.length).toFixed(1))
    : null;
  const measuredVelocityPins = combinedDomainPins.filter((p) => p.velocity !== null && p.velocity !== undefined && Number.isFinite(Number(p.velocity)));
  const summaryTotalDailyVelocity = measuredVelocityPins.length > 0
    ? Number(measuredVelocityPins.reduce((acc, p) => acc + Math.max(0, Number(p.velocity)), 0).toFixed(2))
    : null;
  const measuredDelta24hPins = combinedDomainPins.filter((p) => p.delta_saves_24h !== null && p.delta_saves_24h !== undefined && Number.isFinite(Number(p.delta_saves_24h)));
  const summaryTotalDeltaSaves24h = measuredDelta24hPins.length > 0
    ? Math.round(measuredDelta24hPins.reduce((acc, p) => acc + Number(p.delta_saves_24h), 0))
    : null;
  const measuredGains7dPins = combinedDomainPins.filter((p) => p.gains_7d !== null && p.gains_7d !== undefined && Number.isFinite(Number(p.gains_7d)));
  const summaryTotalGains7d = measuredGains7dPins.length > 0
    ? Math.round(measuredGains7dPins.reduce((acc, p) => acc + Number(p.gains_7d), 0))
    : null;
  const allPinAges = combinedDomainPins.map((p) => p.pin_age_days).filter((d) => d !== null && Number.isFinite(d));

  const activeRankedPins = allPins.filter((p) => p.best_rank !== null || !p.is_displaced);
  const displacedRankedPins = allPins.filter((p) => p.best_rank === null && p.is_displaced);
  const unifiedRankedPins = [...activeRankedPins, ...displacedRankedPins];

  const payload = enforceDossierWireBudget({
    success: true,
    domain: cleanDomain,
    official_owner_username: officialOwner.official_owner_username,
    official_owner_full_name: officialOwner.official_owner_full_name,
    official_owner_verified: officialOwner.official_owner_verified,
    official_owner_source: officialOwner.official_owner_source,
    official_owner_is_tracked: ownerStatus.is_tracked_in_workspace,
    official_owner_is_personal: ownerStatus.is_personal_account,
    official_owner_is_removed_404: ownerStatus.is_removed_404,
    official_owner_profile_status: ownerStatus.profile_status,
    is_shared_host: isSharedHost,
    age_info: ageInfo,
    ad_info: adInfo,
    needs_age_enrichment: Boolean(ageInfo?.needs_enrichment || ageInfo?.lookup_status === 'pending'),
    needs_ad_enrichment: Boolean(adInfo?.needs_enrichment || adInfo?.ads_txt_status === 'pending'),
    summary: {
      total_pins: totalPinsCount,
      all_catalog_pins_count: totalPinsCount,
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
      upload_boards_count: uploadBoardsCount,
      all_unique_urls_count: summaryUniqueUrls,
      active_unique_urls_count: activeUniqueUrls,
      vault_unique_urls_count: vaultUniqueUrlsCount,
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
      total_delta_saves_24h: summaryTotalDeltaSaves24h,
      total_gains_7d: summaryTotalGains7d,
      min_pin_age_days: allPinAges.length > 0 ? Math.min(...allPinAges) : null,
      max_pin_age_days: allPinAges.length > 0 ? Math.max(...allPinAges) : null,
      best_rank: allPins.reduce((min, p) => (p.best_rank !== null ? (min === null ? p.best_rank : Math.min(min, p.best_rank)) : min), null),
      avg_rank: activePins.length > 0 ? Number((activePins.reduce((sum, p) => sum + p.best_rank, 0) / activePins.length).toFixed(1)) : null,
      visibility_score: Number(((allPins.filter((p) => p.best_rank !== null && p.best_rank <= 3).length * 100) + (allPins.filter((p) => p.best_rank !== null && p.best_rank > 3 && p.best_rank <= 10).length * 45) + (allPins.filter((p) => p.best_rank !== null && p.best_rank > 10 && p.best_rank <= 50).length * 12)).toFixed(1)),
      accounts_count: accountsList.length,
      vulnerable_pins_count: allPins.filter((p) => p.is_vulnerable).length,
      decaying_monopoly_count: keywordMonopoly.filter((k) => k.is_decaying_monopoly).length,
      sister_domains_count: new Set(crossFootprintRows.filter((r) => !isPinterestInternalDomain(r.cross_domain)).map((r) => r.cross_domain)).size,
      is_organic_vault: isOrganicVault,
      official_owner_username: officialOwner.official_owner_username,
      official_owner_full_name: officialOwner.official_owner_full_name,
      official_owner_verified: officialOwner.official_owner_verified,
      official_owner_source: officialOwner.official_owner_source,
      official_owner_is_tracked: ownerStatus.is_tracked_in_workspace,
      official_owner_is_personal: ownerStatus.is_personal_account,
      official_owner_is_removed_404: ownerStatus.is_removed_404,
      official_owner_profile_status: ownerStatus.profile_status,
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
  return markWireDecoded(payload);
}
