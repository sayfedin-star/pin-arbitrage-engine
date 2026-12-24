/**
 * Keyword Folders Crossover Downstream Matrix & Telemetry Builders (`< 500 LOC`)
 * Extracted from src/modules/keywords/folders-crossover.mjs
 *
 * Schema v10:
 * - Retires duplicate tag-pair/triplet N-gram mining (single source of truth: Taxonomy Studio)
 * - Enforces strictly `24h`, `3d`, and `all` rolling windows (O(1) 3d creator reach via
 *   `competitor_profiles.delta_reach_3d` — zero `competitor_history_snapshots` join or lifetime fallback)
 * - Computes untruncated scope counts (5 fixed scopes) and supports cached summary reuse
 */

import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { cleanExternalDomain, STOPWORDS } from './folders-crossover-helpers.mjs';
import { buildNormalizedCatalogPins } from './folders-crossover-pins.mjs';
import {
  fetchCreatorEnrichment,
  applyCreatorAttributionToPins,
  buildCreatorMonopolyAndAudienceGains
} from './folders-crossover-enrichment.mjs';

export const CROSSOVER_SCHEMA_VERSION = 10;

/**
 * Builds the campaign crossover page snapshot prior to lean wire projection.
 * When `cachedSummary` is provided, skips summary rollup & `competitor_profiles` query completely.
 */
export async function buildFolderCrossoverMatrix({
  sql,
  folder,
  folderKeywords,
  totalKeywords,
  pinRows,
  displacedRows = [],
  repinWindowRows = [],
  repinWindowDegraded = false,
  todayUtcDate = null,
  workspaceId = null,
  pinGraphSeedsCount = null,
  sqlSummary = null,
  sqlFilteredTotal = null,
  cachedSummary = null
}) {
  const effectiveWorkspaceId = parsePositiveWorkspaceId(workspaceId ?? folder?.workspace_id);
  if (effectiveWorkspaceId === null) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }

  const safeTotalKeywords = Math.max(1, Number(totalKeywords) || 0);
  const {
    allPins, uniqueCreativePins, hasPerPinRepins
  } = buildNormalizedCatalogPins({
    folder, folderKeywords, totalKeywords, pinRows, displacedRows,
    repinWindowRows, repinWindowDegraded, todayUtcDate
  });

  const resolvedSeedsCount = Number(pinGraphSeedsCount ?? folder?.pin_graph_seeds_count ?? 0);
  const effectiveFolderId = Number.isInteger(Number(folder?.id)) && Number(folder.id) > 0 ? Number(folder.id) : null;

  if (cachedSummary && typeof cachedSummary === 'object' && cachedSummary.summary) {
    const pageCreatorHandles = Array.from(new Set(
      allPins.map((p) => String(p.creator_username || '').replace(/^@+/, '').trim().toLowerCase()).filter(Boolean)
    ));
    const { creatorAttributionRows, degraded: enrichmentDegraded } = await fetchCreatorEnrichment(sql, {
      creatorHandles: pageCreatorHandles,
      effectiveFolderId,
      effectiveWorkspaceId,
      skipCreatorRollup: true
    });
    const degraded = Boolean(repinWindowDegraded || enrichmentDegraded);
    applyCreatorAttributionToPins(allPins, creatorAttributionRows);
    for (const p of allPins) {
      delete p._canonical_tags;
      delete p._raw_title;
    }
    const sum = cachedSummary.summary;
    const totalUniquePins = Number(sum.total_unique_pins ?? allPins.length);
    const effDomainCount = Number(sum.monopoly_domain_count ?? 0);
    const effCreatorCount = Number(sum.monopoly_creator_count ?? 0);
    return {
      _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
      _sql_filtered_total: Number(sqlFilteredTotal ?? totalUniquePins),
      ...(degraded ? { degraded: true } : {}),
      folder: {
        ...folder,
        pin_graph_seeds_count: resolvedSeedsCount,
        domain_count: folder?.domain_count ?? effDomainCount,
        discovered_creator_count: folder?.discovered_creator_count ?? effCreatorCount,
        unique_pins_count: totalUniquePins,
        total_unique_pins: totalUniquePins,
        pin_count: totalUniquePins
      },
      summary: sum,
      all_pins: allPins,
      top_creators: Array.isArray(cachedSummary.top_creators) ? cachedSummary.top_creators : []
    };
  }

  const distinctClusterTerms = new Set(
    (folderKeywords || []).map((k) => String(k?.keyword || '').trim().toLowerCase()).filter(Boolean)
  );
  const tagMap = new Map();
  for (const pin of uniqueCreativePins) {
    for (const r of (pin.rankings || [])) {
      if (r?.keyword) distinctClusterTerms.add(String(r.keyword).trim().toLowerCase());
    }
    if (pin.newborn_seed_query) distinctClusterTerms.add(String(pin.newborn_seed_query).trim().toLowerCase());
    for (const t of (pin._canonical_tags || [])) {
      if (!t || t.length < 3 || STOPWORDS.has(t.toLowerCase())) continue;
      let rec = tagMap.get(t);
      if (!rec) { rec = { pin_count: 0, keywords_set: new Set() }; tagMap.set(t, rec); }
      rec.pin_count += 1;
      for (const r of (pin.rankings || [])) { if (r?.keyword) rec.keywords_set.add(r.keyword); }
      if (pin.newborn_seed_query) rec.keywords_set.add(pin.newborn_seed_query);
    }
  }
  const effectiveTotalTerms = Math.max(Number(totalKeywords) || 0, distinctClusterTerms.size, 1);
  const isSingleTerm = effectiveTotalTerms <= 1;
  let universalTagsCount = 0;
  for (const rec of tagMap.values()) {
    const isUniv = isSingleTerm ? rec.pin_count >= 2 : Math.round((rec.keywords_set.size / effectiveTotalTerms) * 100) >= 50;
    if (isUniv) universalTagsCount++;
  }

  const commercialDomainsSet = new Set();
  const creatorMap = new Map();

  for (const pin of allPins) {
    const dom = cleanExternalDomain(pin.domain);
    if (dom) commercialDomainsSet.add(dom);

    const cUser = (pin.creator_username || '').trim().toLowerCase();
    if (cUser) {
      if (!creatorMap.has(cUser)) {
        creatorMap.set(cUser, {
          username: cUser,
          display_name: pin.creator_name || cUser,
          keywords_set: new Set(),
          pin_count: 0,
          total_saves: 0
        });
      }
      const cRec = creatorMap.get(cUser);
      cRec.pin_count++;
      cRec.total_saves += pin.save_count;
      for (const r of pin.rankings) cRec.keywords_set.add(r.keyword);
      if (pin.newborn_seed_query) cRec.keywords_set.add(pin.newborn_seed_query);
    }
  }

  const creatorHandles = Array.from(creatorMap.keys()).map((u) => u.replace(/^@+/, '').trim()).filter(Boolean);

  const { creatorRows, creatorAttributionRows, degraded: enrichmentDegraded } = await fetchCreatorEnrichment(sql, {
    creatorHandles, effectiveFolderId, effectiveWorkspaceId, skipCreatorRollup: false
  });
  const degraded = Boolean(repinWindowDegraded || enrichmentDegraded);
  applyCreatorAttributionToPins(allPins, creatorAttributionRows);
  const {
    creatorMonopoly,
    clusterReach24h,
    clusterReach3d,
    clusterReachAll,
    matchedCreatorsCount,
    matched3dCreatorsCount
  } = buildCreatorMonopolyAndAudienceGains(creatorRows, creatorMap, { totalKeywords, safeTotalKeywords });

  let activeSerpSlotsCount = 0;
  let validVelSum = 0;
  let validVelCount = 0;
  let activePinsCount = 0;
  let vaultPinsCount = 0;
  let newbornPinsCount = 0;
  let relatedPinsCount = 0;
  let trackedPinsCount = 0;
  let totalSavesAll = 0;
  let totalRepinsAll = 0;

  for (const p of allPins) {
    delete p._canonical_tags;
    delete p._raw_title;
    if (!p.is_deleted) {
      for (const r of (p.rankings || [])) { if (!r.is_displaced) activeSerpSlotsCount++; }
    }
    if (p.daily_save_velocity !== null && p.daily_save_velocity !== undefined && Number.isFinite(Number(p.daily_save_velocity))) {
      validVelSum += Number(p.daily_save_velocity);
      validVelCount++;
    }
    if (p.has_active_rank) activePinsCount++;
    else if (p.has_vault_rank) vaultPinsCount++;
    if (p.is_tracked_pin) trackedPinsCount++;
    if (p.is_newborn_tracked) newbornPinsCount++;
    if (Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related')) relatedPinsCount++;
    totalSavesAll += Math.max(0, Number(p.save_count || 0));
    totalRepinsAll += Math.max(0, Number(p.repin_count || 0));
  }
  const avgDailyVelocity = validVelCount > 0 ? Number((validVelSum / validVelCount).toFixed(1)) : null;

  const sumWindowField = (field) => {
    let total = 0;
    let coverage = 0;
    for (const p of allPins) {
      if (p[field] != null && Number.isFinite(Number(p[field]))) {
        total += Math.max(0, Number(p[field]));
        coverage++;
      }
    }
    return { total: coverage > 0 ? Math.round(total) : null, coverage };
  };

  const saves24h = sumWindowField('delta_saves_24h');
  const repins24h = sumWindowField('delta_repins_24h');
  const saves3d = sumWindowField('gains_3d');
  const r3 = hasPerPinRepins ? sumWindowField('repins_gains_3d') : null;
  const legR3 = repinWindowRows?.[0]?.repins_3d;
  const repin3dTotal = r3 ? r3.total : ((legR3 != null && Number.isFinite(Number(legR3))) ? Math.round(Number(legR3)) : null);
  const repin3dCov = r3 ? r3.coverage : (repin3dTotal != null ? allPins.length : 0);

  const useSqlFullSummary = Boolean(sqlSummary && typeof sqlSummary === 'object');
  const allPinsCoverFullCampaign = useSqlFullSummary
    && Number(sqlSummary.total_unique_pins || 0) > 0
    && allPins.length === Number(sqlSummary.total_unique_pins || 0);

  let topCreatorsOut = creatorMonopoly;
  if (useSqlFullSummary && Array.isArray(sqlSummary.top_creators_json) && sqlSummary.top_creators_json.length > 0) {
    const sqlCreatorMap = new Map();
    for (const tc of sqlSummary.top_creators_json) {
      const uname = String(tc?.username || '').trim().toLowerCase();
      if (!uname) continue;
      sqlCreatorMap.set(uname, {
        username: uname,
        display_name: uname,
        keywords_set: { size: Number(tc.keywords_count || 0) },
        pin_count: Number(tc.pin_count || 0),
        total_saves: Number(tc.total_saves || 0)
      });
    }
    topCreatorsOut = buildCreatorMonopolyAndAudienceGains(creatorRows, sqlCreatorMap, { totalKeywords, safeTotalKeywords }).creatorMonopoly;
  }

  const totalUniquePins = useSqlFullSummary ? Number(sqlSummary.total_unique_pins || 0) : allPins.length;
  const effActivePins = useSqlFullSummary ? Number(sqlSummary.active_pins_count || 0) : activePinsCount;
  const effVaultPins = useSqlFullSummary ? Number(sqlSummary.vault_pins_count || 0) : vaultPinsCount;
  const effNewbornPins = useSqlFullSummary ? Number(sqlSummary.newborn_pins_count || 0) : newbornPinsCount;
  const effRelatedPins = useSqlFullSummary ? Number(sqlSummary.related_pins_count || 0) : relatedPinsCount;
  const effTrackedPins = useSqlFullSummary ? Number(sqlSummary.tracked_pins_count || 0) : trackedPinsCount;
  const effDomainCount = useSqlFullSummary ? Number(sqlSummary.monopoly_domain_count || 0) : commercialDomainsSet.size;
  const effCreatorCount = useSqlFullSummary ? Number(sqlSummary.monopoly_creator_count || 0) : creatorMap.size;

  const preferAnchoredPage24hSaves = allPinsCoverFullCampaign && saves24h.coverage > Number(sqlSummary.saves_24h_cov || 0);
  const preferAnchoredPage24hRepins = allPinsCoverFullCampaign && repins24h.coverage > Number(sqlSummary.repins_24h_cov || 0);
  const s24Total = (useSqlFullSummary && !preferAnchoredPage24hSaves)
    ? (sqlSummary.saves_24h_total != null ? Number(sqlSummary.saves_24h_total) : null)
    : saves24h.total;
  const s24Cov = (useSqlFullSummary && !preferAnchoredPage24hSaves) ? Number(sqlSummary.saves_24h_cov || 0) : saves24h.coverage;
  const r24Total = (useSqlFullSummary && !preferAnchoredPage24hRepins)
    ? (sqlSummary.repins_24h_total != null ? Number(sqlSummary.repins_24h_total) : null)
    : repins24h.total;
  const r24Cov = (useSqlFullSummary && !preferAnchoredPage24hRepins) ? Number(sqlSummary.repins_24h_cov || 0) : repins24h.coverage;
  const useSql3dSummary = useSqlFullSummary && (!allPinsCoverFullCampaign || sqlSummary.saves_3d_total != null || sqlSummary.repins_3d_total != null);
  const s3Total = useSql3dSummary ? (sqlSummary.saves_3d_total != null ? Number(sqlSummary.saves_3d_total) : null) : saves3d.total;
  const s3Cov = useSql3dSummary ? Number(sqlSummary.saves_3d_cov || 0) : saves3d.coverage;
  const r3Total = useSql3dSummary ? (sqlSummary.repins_3d_total != null ? Number(sqlSummary.repins_3d_total) : null) : repin3dTotal;
  const r3Cov = useSql3dSummary ? Number(sqlSummary.repins_3d_cov || 0) : repin3dCov;
  const allSavesOut = useSqlFullSummary ? Number(sqlSummary.total_saves_all || 0) : Math.round(totalSavesAll);
  const allRepinsOut = useSqlFullSummary ? Number(sqlSummary.total_repins_all || 0) : Math.round(totalRepinsAll);

  return {
    _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
    _sql_filtered_total: Number(sqlFilteredTotal ?? totalUniquePins),
    ...(degraded ? { degraded: true } : {}),
    folder: {
      ...folder,
      pin_graph_seeds_count: resolvedSeedsCount,
      domain_count: folder?.domain_count ?? effDomainCount,
      discovered_creator_count: folder?.discovered_creator_count ?? effCreatorCount,
      unique_pins_count: totalUniquePins,
      total_unique_pins: totalUniquePins,
      pin_count: totalUniquePins
    },
    summary: {
      total_keywords: totalKeywords,
      total_unique_pins: totalUniquePins,
      unique_creative_pins_count: useSqlFullSummary ? Number(sqlSummary.unique_creative_pins_count || 0) : uniqueCreativePins.length,
      active_pins_count: effActivePins,
      active_serp_slots_count: useSqlFullSummary ? Number(sqlSummary.active_serp_slots_count || 0) : activeSerpSlotsCount,
      vault_pins_count: effVaultPins,
      newborn_pins_count: effNewbornPins,
      related_pins_count: effRelatedPins,
      tracked_pins_count: effTrackedPins,
      universal_tags_count: universalTagsCount,
      monopoly_domain_count: effDomainCount,
      monopoly_creator_count: effCreatorCount,
      pin_graph_seeds_count: resolvedSeedsCount,
      avg_daily_velocity: (useSqlFullSummary && !preferAnchoredPage24hSaves)
        ? (sqlSummary.avg_daily_velocity != null ? Number(sqlSummary.avg_daily_velocity) : null)
        : avgDailyVelocity,
      scope_counts: {
        all: totalUniquePins,
        active_only: effActivePins,
        vault_only: effVaultPins,
        newborn_only: effNewbornPins,
        related_only: effRelatedPins
      },
      competitor_audience_gains: {
        '24h': Math.round(clusterReach24h),
        '3d': matched3dCreatorsCount > 0 ? Math.round(clusterReach3d) : null,
        'all': Math.round(clusterReachAll),
        matched_creators_count: matchedCreatorsCount,
        matched_3d_creators_count: matched3dCreatorsCount
      },
      multi_window_gains: {
        '24h': { saves: s24Total, repins: r24Total, saves_coverage: s24Cov, repins_coverage: r24Cov },
        '3d': { saves: s3Total, repins: r3Total, saves_coverage: s3Cov, repins_coverage: r3Cov },
        'all': { saves: allSavesOut, repins: allRepinsOut, saves_coverage: totalUniquePins, repins_coverage: totalUniquePins }
      }
    },
    all_pins: allPins,
    top_creators: topCreatorsOut
  };
}
