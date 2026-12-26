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
import { cleanExternalDomain } from './folders-crossover-helpers.mjs';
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
  cachedSummary = null,
  preloadedCreatorEnrichment = null
}) {
  const effectiveWorkspaceId = parsePositiveWorkspaceId(workspaceId ?? folder?.workspace_id);
  if (effectiveWorkspaceId === null) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }

  const safeTotalKeywords = Math.max(1, Number(totalKeywords) || 0);
  const {
    allPins, uniqueCreativePins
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
    const { creatorAttributionRows, degraded: enrichmentDegraded } = preloadedCreatorEnrichment || await fetchCreatorEnrichment(sql, {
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

  const sum = (sqlSummary && typeof sqlSummary === 'object') ? sqlSummary : null;
  const commercialDomainsSet = new Set();
  const creatorMap = new Map();

  for (const pin of allPins) {
    if (!sum) {
      const dom = cleanExternalDomain(pin.domain);
      if (dom) commercialDomainsSet.add(dom);
    }

    const cUser = (pin.creator_username || '').trim().toLowerCase();
    if (cUser) {
      if (!creatorMap.has(cUser)) {
        creatorMap.set(cUser, {
          username: cUser,
          display_name: pin.creator_name || cUser,
          keywords_set: new Set(),
          pin_count: 0,
          total_saves: null,
          _measured_saves: 0
        });
      }
      const cRec = creatorMap.get(cUser);
      cRec.pin_count++;
      if (pin.save_count != null && Number.isFinite(Number(pin.save_count))) {
        cRec._measured_saves++;
        cRec.total_saves = (cRec.total_saves ?? 0) + Number(pin.save_count);
      }
      for (const r of pin.rankings) cRec.keywords_set.add(r.keyword);
      if (pin.newborn_seed_query) cRec.keywords_set.add(pin.newborn_seed_query);
    }
  }

  const creatorHandles = Array.from(creatorMap.keys()).map((u) => u.replace(/^@+/, '').trim()).filter(Boolean);

  const { creatorRows, creatorAttributionRows, degraded: enrichmentDegraded } = preloadedCreatorEnrichment || await fetchCreatorEnrichment(sql, {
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

  for (const p of allPins) {
    delete p._canonical_tags;
    delete p._raw_title;
  }

  let topCreatorsOut = creatorMonopoly;
  if (sum && Array.isArray(sum.top_creators_json)) {
    const sqlCreatorMap = new Map();
    for (const tc of sum.top_creators_json) {
      const uname = String(tc?.username || '').trim().toLowerCase();
      if (!uname) continue;
      sqlCreatorMap.set(uname, {
        username: uname,
        display_name: uname,
        keywords_set: { size: Number(tc.keywords_count || 0) },
        pin_count: Number(tc.pin_count || 0),
        total_saves: tc.total_saves != null && Number.isFinite(Number(tc.total_saves)) ? Number(tc.total_saves) : null
      });
    }
    topCreatorsOut = buildCreatorMonopolyAndAudienceGains(creatorRows, sqlCreatorMap, { totalKeywords, safeTotalKeywords }).creatorMonopoly;
  }

  const totalUniquePins = sum ? Number(sum.total_unique_pins || 0) : allPins.length;
  const effActivePins = sum ? Number(sum.active_pins_count || 0) : 0;
  const effVaultPins = sum ? Number(sum.vault_pins_count || 0) : 0;
  const effNewbornPins = sum ? Number(sum.newborn_pins_count || 0) : 0;
  const effRelatedPins = sum ? Number(sum.related_pins_count || 0) : 0;
  const effTrackedPins = sum ? Number(sum.tracked_pins_count || 0) : 0;
  const effDomainCount = sum ? Number(sum.monopoly_domain_count || 0) : commercialDomainsSet.size;
  const effCreatorCount = sum ? Number(sum.monopoly_creator_count || 0) : creatorMap.size;
  const s24Total = sum && sum.saves_24h_total != null ? Number(sum.saves_24h_total) : null;
  const s24Cov = sum ? Number(sum.saves_24h_cov || 0) : 0;
  const r24Total = sum && sum.repins_24h_total != null ? Number(sum.repins_24h_total) : null;
  const r24Cov = sum ? Number(sum.repins_24h_cov || 0) : 0;
  const s3Total = sum && sum.saves_3d_total != null ? Number(sum.saves_3d_total) : null;
  const s3Cov = sum ? Number(sum.saves_3d_cov || 0) : 0;
  const r3Total = sum && sum.repins_3d_total != null ? Number(sum.repins_3d_total) : null;
  const r3Cov = sum ? Number(sum.repins_3d_cov || 0) : 0;
  const allSavesOut = sum && sum.total_saves_all != null ? Number(sum.total_saves_all) : null;
  const allSavesCov = sum && sum.saves_all_cov != null ? Number(sum.saves_all_cov) : (allSavesOut !== null ? totalUniquePins : 0);
  const allRepinsOut = sum && sum.total_repins_all != null ? Number(sum.total_repins_all) : null;
  const allRepinsCov = sum && sum.repins_all_cov != null ? Number(sum.repins_all_cov) : (allRepinsOut !== null ? totalUniquePins : 0);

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
      unique_creative_pins_count: sum ? Number(sum.unique_creative_pins_count || 0) : uniqueCreativePins.length,
      active_pins_count: effActivePins,
      active_serp_slots_count: sum ? Number(sum.active_serp_slots_count || 0) : 0,
      vault_pins_count: effVaultPins,
      newborn_pins_count: effNewbornPins,
      related_pins_count: effRelatedPins,
      tracked_pins_count: effTrackedPins,
      monopoly_domain_count: effDomainCount,
      monopoly_creator_count: effCreatorCount,
      pin_graph_seeds_count: resolvedSeedsCount,
      avg_daily_velocity: sum && sum.avg_daily_velocity != null ? Number(sum.avg_daily_velocity) : null,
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
        'all': { saves: allSavesOut, repins: allRepinsOut, saves_coverage: allSavesCov, repins_coverage: allRepinsCov }
      }
    },
    all_pins: allPins,
    top_creators: topCreatorsOut
  };
}
