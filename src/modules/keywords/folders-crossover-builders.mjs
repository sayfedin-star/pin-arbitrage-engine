/**
 * Keyword Folders Crossover Downstream Matrix & Telemetry Builders (`< 500 LOC`)
 * Extracted from src/modules/keywords/folders-crossover.mjs
 *
 * Schema v10:
 * - Retires duplicate tag-pair/triplet N-gram mining (single source of truth: Taxonomy Studio)
 * - Enforces strictly `24h`, `3d`, and `all` rolling windows (authentic 3d creator reach via
 *   `competitor_history_snapshots` — zero fallthrough to lifetime reach or retired 7d keys)
 * - Computes untruncated scope counts (7 fixed scopes + per-keyword counts) and 4 quick-signal counts
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { cleanExternalDomain, STOPWORDS, buildSeasonalityWave } from './folders-crossover-helpers.mjs';
import { buildNormalizedCatalogPins } from './folders-crossover-pins.mjs';
import {
  fetchDomainAndCreatorEnrichment,
  applyDomainEnrichmentToPins,
  applyCreatorAttributionToPins,
  buildCreatorMonopolyAndAudienceGains
} from './folders-crossover-enrichment.mjs';

export const CROSSOVER_SCHEMA_VERSION = 10;

/**
 * Builds the full base campaign crossover snapshot (cached per workspace+folder)
 * prior to sub-2ms server-side filtering, sorting, pagination, and lean wire projection.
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
  pinGraphSeedsCount = null
}) {
  const effectiveWorkspaceId = parsePositiveWorkspaceId(workspaceId ?? folder?.workspace_id);
  if (effectiveWorkspaceId === null) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }

  const safeTotalKeywords = Math.max(1, Number(totalKeywords) || 0);

  const {
    allPins, superPins, uniqueCreativePins, vacuumPinsCount, hasPerPinRepins
  } = buildNormalizedCatalogPins({
    folder, folderKeywords, totalKeywords, pinRows, displacedRows,
    repinWindowRows, repinWindowDegraded, todayUtcDate
  });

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

  // Domain & Creator Monopoly Rollup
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

  const domainNames = Array.from(commercialDomainsSet).filter(Boolean);
  const creatorHandles = Array.from(creatorMap.keys()).map((u) => u.replace(/^@+/, '').trim()).filter(Boolean);
  const effectiveFolderId = Number.isInteger(Number(folder?.id)) && Number(folder.id) > 0 ? Number(folder.id) : null;

  const { domainRows, creatorRows, creatorAttributionRows, degraded: enrichmentDegraded } = await fetchDomainAndCreatorEnrichment(sql, {
    domainNames, creatorHandles, effectiveFolderId, effectiveWorkspaceId
  });
  const degraded = Boolean(repinWindowDegraded || enrichmentDegraded);
  const { breakoutBabyDomainsCount } = applyDomainEnrichmentToPins(allPins, domainRows);
  applyCreatorAttributionToPins(allPins, creatorAttributionRows);
  const {
    creatorMonopoly,
    clusterReach24h,
    clusterReach3d,
    clusterReachAll,
    matchedCreatorsCount,
    matched3dCreatorsCount
  } = buildCreatorMonopolyAndAudienceGains(creatorRows, creatorMap, { totalKeywords, safeTotalKeywords });

  const { seasonality } = buildSeasonalityWave({ folderKeywords });

  let rocketsCount = 0;
  let surging24hCount = 0;
  let activeSerpSlotsCount = 0;
  let validVelSum = 0;
  let validVelCount = 0;
  let activePinsCount = 0;
  let vaultPinsCount = 0;
  let trackedOnlyPinsCount = 0;
  let newbornPinsCount = 0;
  let relatedPinsCount = 0;
  let trackedPinsCount = 0;
  let totalSavesAll = 0;
  let totalRepinsAll = 0;
  const kwCountMap = new Map();

  for (const p of allPins) {
    delete p._canonical_tags;
    delete p._raw_title;
    const isSurging = Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0;
    if (isSurging) {
      surging24hCount++;
      if (p.pin_age_days != null && Number(p.pin_age_days) <= 14) rocketsCount++;
    }
    if (!p.is_deleted) {
      for (const r of (p.rankings || [])) { if (!r.is_displaced) activeSerpSlotsCount++; }
    }
    if (p.daily_save_velocity !== null && p.daily_save_velocity !== undefined && Number.isFinite(Number(p.daily_save_velocity))) {
      validVelSum += Number(p.daily_save_velocity);
      validVelCount++;
    }
    if (p.has_active_rank) activePinsCount++;
    else if (p.has_vault_rank) vaultPinsCount++;
    else if (p.is_tracked_pin) trackedOnlyPinsCount++;
    if (p.is_tracked_pin) trackedPinsCount++;
    if (p.is_newborn_tracked) newbornPinsCount++;
    if (Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related')) relatedPinsCount++;
    totalSavesAll += Math.max(0, Number(p.save_count || 0));
    totalRepinsAll += Math.max(0, Number(p.repin_count || 0));

    const matchedKws = new Set();
    for (const rk of (p.rankings || [])) {
      const k = String(rk?.keyword || '').trim().toLowerCase();
      if (k) matchedKws.add(k);
    }
    const seedKw = String(p.newborn_seed_query || '').trim().toLowerCase();
    if (seedKw) matchedKws.add(seedKw);
    for (const k of matchedKws) kwCountMap.set(k, (kwCountMap.get(k) || 0) + 1);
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

  const keywordCounts = (folderKeywords || []).map((k) => {
    const label = decodeHtmlEntities(String(k?.keyword || '').trim());
    return {
      keyword_id: Number(k?.id ?? k?.keyword_id ?? 0) || null,
      keyword: label,
      count: kwCountMap.get(label.toLowerCase()) || 0
    };
  });

  const cmpVelDesc = (a, b) => {
    const aRaw = a.effective_velocity ?? a.daily_save_velocity;
    const bRaw = b.effective_velocity ?? b.daily_save_velocity;
    const aNum = aRaw != null && Number.isFinite(Number(aRaw)) ? Number(aRaw) : -Infinity;
    const bNum = bRaw != null && Number.isFinite(Number(bRaw)) ? Number(bRaw) : -Infinity;
    if (bNum !== aNum) return bNum - aNum;
    return ((b.overlap_count || 0) - (a.overlap_count || 0)) || ((b.save_count || 0) - (a.save_count || 0));
  };

  const resolvedSeedsCount = Number(pinGraphSeedsCount ?? folder?.pin_graph_seeds_count ?? 0);

  return {
    _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
    ...(degraded ? { degraded: true } : {}),
    folder: {
      ...folder,
      pin_graph_seeds_count: resolvedSeedsCount,
      domain_count: folder?.domain_count ?? commercialDomainsSet.size,
      discovered_creator_count: folder?.discovered_creator_count ?? creatorMap.size,
      unique_pins_count: allPins.length,
      total_unique_pins: allPins.length,
      pin_count: allPins.length
    },
    summary: {
      total_keywords: totalKeywords,
      total_unique_pins: allPins.length,
      unique_creative_pins_count: uniqueCreativePins.length,
      active_pins_count: activePinsCount,
      active_serp_slots_count: activeSerpSlotsCount,
      vault_pins_count: vaultPinsCount,
      tracked_only_pins_count: trackedOnlyPinsCount,
      super_pins_count: superPins.length,
      newborn_pins_count: newbornPinsCount,
      related_pins_count: relatedPinsCount,
      tracked_pins_count: trackedPinsCount,
      vacuum_pins_count: vacuumPinsCount,
      breakout_baby_domains_count: breakoutBabyDomainsCount,
      rockets_count: rocketsCount,
      surging_24h_count: surging24hCount,
      universal_tags_count: universalTagsCount,
      monopoly_domain_count: commercialDomainsSet.size,
      monopoly_creator_count: creatorMap.size,
      pin_graph_seeds_count: resolvedSeedsCount,
      avg_daily_velocity: avgDailyVelocity,
      scope_counts: {
        all: allPins.length,
        active_only: activePinsCount,
        vault_only: vaultPinsCount,
        tracked_only: trackedOnlyPinsCount,
        super_only: superPins.length,
        newborn_only: newbornPinsCount,
        related_only: relatedPinsCount
      },
      keyword_counts: keywordCounts,
      competitor_audience_gains: {
        '24h': Math.round(clusterReach24h),
        '3d': matched3dCreatorsCount > 0 ? Math.round(clusterReach3d) : null,
        'all': Math.round(clusterReachAll),
        matched_creators_count: matchedCreatorsCount,
        matched_3d_creators_count: matched3dCreatorsCount
      },
      multi_window_gains: {
        '24h': {
          saves: saves24h.total,
          repins: repins24h.total,
          saves_coverage: saves24h.coverage,
          repins_coverage: repins24h.coverage
        },
        '3d': {
          saves: saves3d.total,
          repins: repin3dTotal,
          saves_coverage: saves3d.coverage,
          repins_coverage: repin3dCov
        },
        'all': {
          saves: Math.round(totalSavesAll),
          repins: Math.round(totalRepinsAll),
          saves_coverage: allPins.length,
          repins_coverage: allPins.length
        }
      }
    },
    all_pins: allPins.slice().sort(cmpVelDesc),
    super_pins: superPins,
    has_super_pins: superPins.length > 0,
    top_creators: creatorMonopoly,
    seasonality
  };
}
