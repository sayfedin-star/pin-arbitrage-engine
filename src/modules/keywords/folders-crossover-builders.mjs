/**
 * Keyword Folders Crossover Downstream Matrix, Gap & Spoke Builders (`< 500 LOC`)
 * Extracted from src/modules/keywords/folders-crossover.mjs
 */

import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { cleanExternalDomain, STOPWORDS } from './folders-crossover-helpers.mjs';
import { buildNormalizedCatalogPins } from './folders-crossover-pins.mjs';
import { buildSeasonalityWave } from './folders-crossover-pivots.mjs';
import { buildTagPairsAndTriplets } from './folders-crossover-ngrams.mjs';

/**
 * Builds the crossover matrix payload from queried catalog rows.
 */
export async function buildFolderCrossoverMatrix({
  sql,
  folder,
  folderKeywords,
  totalKeywords,
  pinRows,
  displacedRows,
  repinWindowRows,
  repinWindowDegraded = false,
  todayUtcDate = null,
  workspaceId = null
}) {
  const effectiveWorkspaceId = parsePositiveWorkspaceId(workspaceId ?? folder?.workspace_id);
  if (effectiveWorkspaceId === null) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }

  const safeTotalKeywords = Math.max(1, Number(totalKeywords) || 0);

  const {
    allPins, superPins, topRankedPins, uniqueCreativePins, vacuumPinsCount, hasPerPinRepins
  } = buildNormalizedCatalogPins({
    folder,
    folderKeywords,
    totalKeywords,
    pinRows,
    displacedRows,
    repinWindowRows,
    repinWindowDegraded,
    todayUtcDate
  });

  const distinctClusterTerms = new Set(
    (folderKeywords || []).map((k) => String(k?.keyword || '').trim().toLowerCase()).filter(Boolean)
  );
  for (const pin of uniqueCreativePins) {
    for (const r of (pin.rankings || [])) {
      if (r?.keyword) distinctClusterTerms.add(String(r.keyword).trim().toLowerCase());
    }
    if (pin.newborn_seed_query) distinctClusterTerms.add(String(pin.newborn_seed_query).trim().toLowerCase());
  }
  const effectiveTotalTerms = Math.max(Number(totalKeywords) || 0, distinctClusterTerms.size, 1);
  const tagMap = new Map();
  for (const pin of uniqueCreativePins) {
    const pinVel = Math.max(0, Number(pin.effective_velocity ?? pin.daily_save_velocity ?? pin.delta_saves_24h ?? 0));
    for (const t of (pin._canonical_tags || [])) {
      if (!t || t.length < 3 || STOPWORDS.has(t.toLowerCase())) continue;
      let rec = tagMap.get(t);
      if (!rec) { rec = { pin_count: 0, velocity_gain: 0, keywords_set: new Set() }; tagMap.set(t, rec); }
      rec.pin_count += 1;
      rec.velocity_gain += pinVel;
      for (const r of (pin.rankings || [])) { if (r?.keyword) rec.keywords_set.add(r.keyword); }
      if (pin.newborn_seed_query) rec.keywords_set.add(pin.newborn_seed_query);
    }
  }
  const isSingleTerm = effectiveTotalTerms <= 1;
  let universalTagsCount = 0;
  for (const rec of tagMap.values()) {
    const isUniv = isSingleTerm ? rec.pin_count >= 2 : Math.round((rec.keywords_set.size / effectiveTotalTerms) * 100) >= 50;
    if (isUniv) universalTagsCount++;
  }

  const { tagPairs, tagTriplets } = buildTagPairsAndTriplets({
    uniqueCreativePins, tagMap
  });

  // =========================================================================
  // DIMENSION D: DOMAIN & CREATOR MONOPOLY OVERLAP
  // =========================================================================
  const commercialDomainsSet = new Set();
  const creatorMap = new Map();

  for (const pin of allPins) {
    const dom = cleanExternalDomain(pin.domain);
    if (dom) commercialDomainsSet.add(dom);

    const cUser = (pin.creator_username || '').trim().toLowerCase();
    if (cUser) {
      if (!creatorMap.has(cUser)) {
        creatorMap.set(cUser, {
          username: cUser, display_name: pin.creator_name || cUser,
          keywords_set: new Set(), pin_count: 0, total_saves: 0, top_pins: []
        });
      }
      const cRec = creatorMap.get(cUser);
      cRec.pin_count++;
      cRec.total_saves += pin.save_count;
      for (const r of pin.rankings) cRec.keywords_set.add(r.keyword);
      if (pin.newborn_seed_query) cRec.keywords_set.add(pin.newborn_seed_query);
      if (cRec.top_pins.length < 2) {
        cRec.top_pins.push({ pin_id: pin.pin_id, title: pin.title, image_url: pin.image_url, save_count: pin.save_count });
      }
    }
  }

  const domainNames = Array.from(commercialDomainsSet).filter(Boolean);
  const creatorUsernames = Array.from(creatorMap.keys()).filter(Boolean);
  const domainRollupMap = new Map();
  const creatorProfilesMap = new Map();

  const effectiveFolderId = Number.isInteger(Number(folder?.id)) && Number(folder.id) > 0 ? Number(folder.id) : null;
  let degraded = Boolean(repinWindowDegraded);

  const [domainRows, creatorRows] = await Promise.all([
    domainNames.length > 0
      ? sql`
          SELECT domain, age_days, age_years, ad_network
          FROM domain_facts
          WHERE domain = ANY(${domainNames})
        `.catch((err) => {
          degraded = true;
          console.warn('[folders-crossover] Optional domain facts enrichment warning:', err?.message || err);
          return [];
        })
      : Promise.resolve([]),
    (creatorUsernames.length > 0 && effectiveFolderId !== null)
      ? sql`
          SELECT
            LOWER(cp.username) AS username,
            cp.monthly_reach, cp.profile_views,
            cp.delta_reach_24h, cp.reach_delta_7d,
            cp.delta_views_24h, cp.views_delta_7d,
            cp.delta_pins_24h, cp.pins_delta_7d,
            cp.delta_boards_24h, cp.boards_delta_7d
          FROM competitor_profiles cp
          INNER JOIN folder_competitor_items fci
            ON fci.competitor_id = cp.id
           AND fci.folder_id = ${effectiveFolderId}
           AND fci.workspace_id = ${effectiveWorkspaceId}
          INNER JOIN keyword_folders kf
            ON kf.id = fci.folder_id AND kf.workspace_id = ${effectiveWorkspaceId}
          WHERE LOWER(cp.username) = ANY(${creatorUsernames})
        `.catch((err) => {
          degraded = true;
          console.warn('[folders-crossover] Optional creator profile enrichment warning:', err?.message || err);
          return [];
        })
      : Promise.resolve([])
  ]);

  for (const dr of (domainRows || [])) {
    if (dr.domain) domainRollupMap.set(dr.domain.toLowerCase(), dr);
  }
  let breakoutBabyDomainsCount = 0;
  for (const p of allPins) {
    const dom = cleanExternalDomain(p.domain);
    const dr = dom ? domainRollupMap.get(dom.toLowerCase()) : null;
    p.domain_age_days = dr?.age_days != null ? Number(dr.age_days) : null;
    p.domain_age_years = dr?.age_years != null ? Number(dr.age_years) : null;
    p.ad_network = dr?.ad_network || null;
    const effectiveAgeDays = p.domain_age_days != null ? p.domain_age_days : (p.domain_age_years != null ? p.domain_age_years * 365 : 0);
    p.is_breakout_baby_domain = effectiveAgeDays > 0 && effectiveAgeDays <= 730 && p.gains_7d != null && Number(p.gains_7d) >= 15;
    if (p.is_breakout_baby_domain) breakoutBabyDomainsCount++;
  }

  let clusterReach24h = 0;
  let clusterReach7d = 0;
  let clusterReachAll = 0;
  let matchedCreatorsCount = 0;
  for (const cp of (creatorRows || [])) {
    if (cp.username) {
      const totalReach = Number(cp.monthly_reach ?? 0);
      const totalViews = Number(cp.profile_views ?? 0);
      const safeD24 = cp.delta_reach_24h != null ? sanitizeStoredCeilingDelta(totalReach, cp.delta_reach_24h) : null;
      const safeD7 = cp.reach_delta_7d != null ? sanitizeStoredCeilingDelta(totalReach, cp.reach_delta_7d) : null;
      const safeV24 = cp.delta_views_24h != null ? sanitizeStoredCeilingDelta(totalViews, cp.delta_views_24h) : null;
      const safeV7 = cp.views_delta_7d != null ? sanitizeStoredCeilingDelta(totalViews, cp.views_delta_7d) : null;
      creatorProfilesMap.set(cp.username.toLowerCase(), {
        ...cp,
        delta_reach_24h: safeD24,
        reach_delta_7d: safeD7,
        delta_views_24h: safeV24,
        views_delta_7d: safeV7
      });
      matchedCreatorsCount++;
      const d24 = Number(safeD24 ?? 0);
      const d7 = Number(safeD7 ?? 0);
      if (Number.isFinite(d24) && d24 > 0) clusterReach24h += d24;
      if (Number.isFinite(d7) && d7 > 0) clusterReach7d += d7;
      if (Number.isFinite(totalReach) && totalReach > 0) clusterReachAll += totalReach;
    }
  }

  const creatorMonopoly = Array.from(creatorMap.values()).map((c) => {
    const cp = creatorProfilesMap.get(c.username) || {};
    return {
      username: c.username, display_name: c.display_name,
      keywords_covered: Array.from(c.keywords_set), keywords_count: c.keywords_set.size,
      overlap_percentage: totalKeywords > 0 ? Math.round((c.keywords_set.size / safeTotalKeywords) * 100) : 0,
      pin_count: c.pin_count, total_saves: c.total_saves, top_pins: c.top_pins,
      monthly_reach: cp.monthly_reach ?? null, profile_views: cp.profile_views ?? null,
      delta_monthly_reach: cp.delta_reach_24h ?? null, reach_delta_7d: cp.reach_delta_7d ?? null,
      delta_reach_24h: cp.delta_reach_24h ?? null, delta_views_24h: cp.delta_views_24h ?? null,
      views_delta_7d: cp.views_delta_7d ?? null, delta_pins_24h: cp.delta_pins_24h ?? null,
      pins_delta_7d: cp.pins_delta_7d ?? null, delta_boards_24h: cp.delta_boards_24h ?? null,
      boards_delta_7d: cp.boards_delta_7d ?? null, delta_audience_30d: (cp.reach_delta_7d ?? cp.delta_reach_24h ?? null)
    };
  })
    .sort((a, b) => (b.keywords_count - a.keywords_count) || (b.pin_count - a.pin_count))
    .slice(0, 20);

  const { seasonality } = buildSeasonalityWave({ folderKeywords });

  const rocketsCount = allPins.filter((p) => p.pin_age_days != null && Number(p.pin_age_days) <= 14 && (Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0)).length;
  const surging24hCount = allPins.filter((p) => Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0).length;
  const activeSerpSlotsCount = allPins.reduce((sum, p) => sum + (p.rankings || []).filter((r) => !r.is_displaced).length, 0);

  for (const p of allPins) {
    delete p._canonical_tags;
    delete p._raw_title;
  }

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
  const saves5d = sumWindowField('gains_5d');
  const saves7d = sumWindowField('gains_7d');
  const saves10d = sumWindowField('gains_10d');
  const saves15d = sumWindowField('gains_15d');

  let repin5dTotal = null, repin5dCov = 0;
  let repin7dTotal = null, repin7dCov = 0;
  let repin10dTotal = null, repin10dCov = 0;
  let repin15dTotal = null, repin15dCov = 0;

  if (hasPerPinRepins) {
    const r5 = sumWindowField('repins_gains_5d');
    const r7 = sumWindowField('repins_gains_7d');
    const r10 = sumWindowField('repins_gains_10d');
    const r15 = sumWindowField('repins_gains_15d');
    repin5dTotal = r5.total; repin5dCov = r5.coverage;
    repin7dTotal = r7.total; repin7dCov = r7.coverage;
    repin10dTotal = r10.total; repin10dCov = r10.coverage;
    repin15dTotal = r15.total; repin15dCov = r15.coverage;
  } else {
    const legRow = repinWindowRows?.[0] || null;
    const parseLegacy = (val) => (val != null && Number.isFinite(Number(val)) ? Math.round(Number(val)) : null);
    repin5dTotal = parseLegacy(legRow?.repins_5d);
    repin7dTotal = parseLegacy(legRow?.repins_7d);
    repin10dTotal = parseLegacy(legRow?.repins_10d);
    repin15dTotal = parseLegacy(legRow?.repins_15d);
    repin5dCov = repin5dTotal != null ? allPins.length : 0;
    repin7dCov = repin7dTotal != null ? allPins.length : 0;
    repin10dCov = repin10dTotal != null ? allPins.length : 0;
    repin15dCov = repin15dTotal != null ? allPins.length : 0;
  }

  const cmpVelDesc = (a, b) => {
    const aRaw = a.effective_velocity ?? a.daily_save_velocity;
    const bRaw = b.effective_velocity ?? b.daily_save_velocity;
    const aNum = aRaw != null && Number.isFinite(Number(aRaw)) ? Number(aRaw) : -Infinity;
    const bNum = bRaw != null && Number.isFinite(Number(bRaw)) ? Number(bRaw) : -Infinity;
    if (bNum !== aNum) return bNum - aNum;
    return ((b.overlap_count || 0) - (a.overlap_count || 0)) || ((b.save_count || 0) - (a.save_count || 0));
  };

  return {
    _crossover_schema_v: 9,
    ...(degraded ? { degraded: true } : {}),
    folder,
    summary: {
      total_keywords: totalKeywords,
      total_unique_pins: allPins.length,
      unique_creative_pins_count: uniqueCreativePins.length,
      active_pins_count: allPins.filter((p) => p.has_active_rank).length,
      active_serp_slots_count: activeSerpSlotsCount,
      vault_pins_count: allPins.filter((p) => !p.has_active_rank && p.has_vault_rank).length,
      tracked_only_pins_count: allPins.filter((p) => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin).length,
      super_pins_count: superPins.length,
      newborn_pins_count: allPins.filter((p) => p.is_newborn_tracked).length,
      creator_pins_count: allPins.filter((p) => Array.isArray(p.tracked_sources) && p.tracked_sources.includes('creator')).length,
      related_pins_count: allPins.filter((p) => Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related')).length,
      tracked_pins_count: allPins.filter((p) => p.is_tracked_pin).length,
      vacuum_pins_count: vacuumPinsCount,
      breakout_baby_domains_count: breakoutBabyDomainsCount,
      rockets_count: rocketsCount,
      surging_24h_count: surging24hCount,
      universal_tags_count: universalTagsCount,
      tag_pairs_count: tagPairs.length,
      tag_triplets_count: tagTriplets.length,
      monopoly_domain_count: commercialDomainsSet.size,
      monopoly_creator_count: creatorMap.size,
      competitor_audience_gains: {
        '24h': Math.round(clusterReach24h),
        '7d': Math.round(clusterReach7d),
        'all': Math.round(clusterReachAll),
        matched_creators_count: matchedCreatorsCount
      },
      multi_window_gains: {
        '24h': {
          saves: saves24h.total,
          repins: repins24h.total,
          saves_coverage: saves24h.coverage,
          repins_coverage: repins24h.coverage
        },
        '5d': { saves: saves5d.total, repins: repin5dTotal, saves_coverage: saves5d.coverage, repins_coverage: repin5dCov },
        '7d': { saves: saves7d.total, repins: repin7dTotal, saves_coverage: saves7d.coverage, repins_coverage: repin7dCov },
        '10d': { saves: saves10d.total, repins: repin10dTotal, saves_coverage: saves10d.coverage, repins_coverage: repin10dCov },
        '15d': { saves: saves15d.total, repins: repin15dTotal, saves_coverage: saves15d.coverage, repins_coverage: repin15dCov },
        'all': {
          saves: Math.round(allPins.reduce((sum, p) => sum + Math.max(0, Number(p.save_count || 0)), 0)),
          repins: Math.round(allPins.reduce((sum, p) => sum + Math.max(0, Number(p.repin_count || 0)), 0)),
          saves_coverage: allPins.length,
          repins_coverage: allPins.length
        }
      }
    },
    super_pins: (superPins.length > 0 ? superPins : topRankedPins).slice(0, 20),
    all_pins: allPins.slice().sort(cmpVelDesc),
    has_super_pins: superPins.length > 0,
    tag_pairs: tagPairs,
    tag_triplets: tagTriplets,
    top_creators: creatorMonopoly,
    seasonality
  };
}
