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
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import { cleanExternalDomain, STOPWORDS } from './folders-crossover-helpers.mjs';
import { buildNormalizedCatalogPins } from './folders-crossover-pins.mjs';
import { buildSeasonalityWave } from './folders-crossover-pivots.mjs';

export const CROSSOVER_SCHEMA_VERSION = 10;

function computeAuthentic3dCreatorDelta(cp, totalVal, latestField, baseField, explicit3dField) {
  if (cp[explicit3dField] !== undefined && cp[explicit3dField] !== null && cp[explicit3dField] !== '') {
    const raw = Number(cp[explicit3dField]);
    return Number.isFinite(raw) ? sanitizeStoredCeilingDelta(totalVal, raw) : null;
  }
  const hasBase = cp.chs_has_3d_baseline === true
    || (cp[latestField] !== undefined && cp[latestField] !== null && cp[baseField] !== undefined && cp[baseField] !== null);
  if (!hasBase) return null;
  const latest = Number(cp[latestField] ?? totalVal ?? 0);
  const base = Number(cp[baseField]);
  if (!Number.isFinite(latest) || !Number.isFinite(base)) return null;
  return sanitizeStoredCeilingDelta(totalVal, latest - base);
}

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
    for (const t of (pin._canonical_tags || [])) {
      if (!t || t.length < 3 || STOPWORDS.has(t.toLowerCase())) continue;
      let rec = tagMap.get(t);
      if (!rec) { rec = { pin_count: 0, keywords_set: new Set() }; tagMap.set(t, rec); }
      rec.pin_count += 1;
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
          if (isPgProgrammingError(err)) throw err;
          degraded = true;
          console.warn('[folders-crossover] Optional domain facts enrichment warning:', err?.message || err);
          return [];
        })
      : Promise.resolve([]),
    effectiveFolderId !== null
      ? sql`
          SELECT
            cp.id,
            LOWER(cp.username) AS username,
            cp.monthly_reach,
            cp.profile_views,
            cp.delta_reach_24h,
            cp.delta_views_24h,
            cp.delta_pins_24h,
            cp.delta_boards_24h,
            chs_3d.latest_reach AS chs_latest_reach,
            chs_3d.base_reach_3d AS chs_base_reach_3d,
            chs_3d.latest_views AS chs_latest_views,
            chs_3d.base_views_3d AS chs_base_views_3d,
            chs_3d.has_3d_baseline AS chs_has_3d_baseline
          FROM competitor_profiles cp
          INNER JOIN folder_competitor_items fci
            ON fci.competitor_id = cp.id
           AND fci.folder_id = ${effectiveFolderId}
           AND fci.workspace_id = ${effectiveWorkspaceId}
           AND fci.is_active = TRUE
          INNER JOIN keyword_folders kf
            ON kf.id = fci.folder_id
           AND kf.workspace_id = ${effectiveWorkspaceId}
          LEFT JOIN LATERAL (
            SELECT
              latest.monthly_reach AS latest_reach,
              latest.profile_views AS latest_views,
              base3d.monthly_reach AS base_reach_3d,
              base3d.profile_views AS base_views_3d,
              (latest.recorded_date IS NOT NULL AND base3d.recorded_date IS NOT NULL) AS has_3d_baseline
            FROM (
              SELECT recorded_date, monthly_reach, profile_views
              FROM competitor_history_snapshots
              WHERE competitor_id = cp.id
              ORDER BY recorded_date DESC
              LIMIT 1
            ) latest
            LEFT JOIN LATERAL (
              SELECT recorded_date, monthly_reach, profile_views
              FROM competitor_history_snapshots
              WHERE competitor_id = cp.id
                AND recorded_date <= (latest.recorded_date - INTERVAL '3 days')::date
              ORDER BY recorded_date DESC
              LIMIT 1
            ) base3d ON TRUE
          ) chs_3d ON TRUE
          WHERE (cp.last_synced_at IS NULL OR ((COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0) AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)))
        `.catch((err) => {
          if (isPgProgrammingError(err)) throw err;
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
    const effectiveAgeDays = p.domain_age_days != null
      ? p.domain_age_days
      : (p.domain_age_years != null ? p.domain_age_years * 365 : 0);
    const hasYoungDomainTraction = (p.gains_3d != null && Number(p.gains_3d) >= 5)
      || (p.effective_velocity != null && Number(p.effective_velocity) > 0)
      || (p.delta_repins_24h != null && Number(p.delta_repins_24h) > 0);
    p.is_breakout_baby_domain = effectiveAgeDays > 0 && effectiveAgeDays <= 730 && hasYoungDomainTraction;
    if (p.is_breakout_baby_domain) breakoutBabyDomainsCount++;
  }

  let clusterReach24h = 0;
  let clusterReach3d = 0;
  let clusterReachAll = 0;
  let matchedCreatorsCount = 0;
  let matched3dCreatorsCount = 0;

  for (const cp of (creatorRows || [])) {
    if (!cp?.username) continue;
    const rawReach = cp.monthly_reach != null && cp.monthly_reach !== '' ? Number(cp.monthly_reach) : 0;
    const rawViews = cp.profile_views != null && cp.profile_views !== '' ? Number(cp.profile_views) : 0;
    const totalReach = Number.isFinite(rawReach) ? rawReach : 0;
    const totalViews = Number.isFinite(rawViews) ? rawViews : 0;
    const hasD24 = cp.delta_reach_24h != null && cp.delta_reach_24h !== '' && Number.isFinite(Number(cp.delta_reach_24h));
    const hasV24 = cp.delta_views_24h != null && cp.delta_views_24h !== '' && Number.isFinite(Number(cp.delta_views_24h));
    const safeD24 = hasD24 ? sanitizeStoredCeilingDelta(totalReach, cp.delta_reach_24h) : null;
    const safeV24 = hasV24 ? sanitizeStoredCeilingDelta(totalViews, cp.delta_views_24h) : null;
    const safeD3 = computeAuthentic3dCreatorDelta(cp, totalReach, 'chs_latest_reach', 'chs_base_reach_3d', 'reach_delta_3d');
    const safeV3 = computeAuthentic3dCreatorDelta(cp, totalViews, 'chs_latest_views', 'chs_base_views_3d', 'views_delta_3d');

    creatorProfilesMap.set(cp.username.toLowerCase(), {
      ...cp,
      delta_reach_24h: safeD24,
      reach_delta_3d: safeD3,
      delta_views_24h: safeV24,
      views_delta_3d: safeV3
    });
    matchedCreatorsCount++;
    const d24 = Number(safeD24 ?? 0);
    if (Number.isFinite(d24) && d24 > 0) clusterReach24h += d24;
    if (safeD3 !== null && Number.isFinite(Number(safeD3))) {
      matched3dCreatorsCount++;
      if (Number(safeD3) > 0) clusterReach3d += Number(safeD3);
    }
    if (Number.isFinite(totalReach) && totalReach > 0) clusterReachAll += totalReach;
  }

  const creatorMonopoly = Array.from(creatorMap.values())
    .map((c) => {
      const cp = creatorProfilesMap.get(c.username) || {};
      return {
        username: c.username,
        display_name: c.display_name,
        keywords_count: c.keywords_set.size,
        overlap_percentage: totalKeywords > 0 ? Math.round((c.keywords_set.size / safeTotalKeywords) * 100) : 0,
        pin_count: c.pin_count,
        total_saves: c.total_saves,
        monthly_reach: cp.monthly_reach ?? null,
        profile_views: cp.profile_views ?? null,
        delta_reach_24h: cp.delta_reach_24h ?? null,
        reach_delta_3d: cp.reach_delta_3d ?? null,
        delta_views_24h: cp.delta_views_24h ?? null,
        views_delta_3d: cp.views_delta_3d ?? null
      };
    })
    .sort((a, b) => (b.keywords_count - a.keywords_count) || (b.pin_count - a.pin_count))
    .slice(0, 12);

  const { seasonality } = buildSeasonalityWave({ folderKeywords });

  const rocketsCount = allPins.filter((p) => p.pin_age_days != null && Number(p.pin_age_days) <= 14 && (Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0)).length;
  const surging24hCount = allPins.filter((p) => Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0).length;
  const activeSerpSlotsCount = allPins.reduce((sum, p) => sum + (p.is_deleted ? 0 : (p.rankings || []).filter((r) => !r.is_displaced).length), 0);

  let validVelSum = 0;
  let validVelCount = 0;
  for (const p of allPins) {
    delete p._canonical_tags;
    delete p._raw_title;
    if (p.daily_save_velocity !== null && p.daily_save_velocity !== undefined && Number.isFinite(Number(p.daily_save_velocity))) {
      validVelSum += Number(p.daily_save_velocity);
      validVelCount++;
    }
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

  let repin3dTotal = null;
  let repin3dCov = 0;
  if (hasPerPinRepins) {
    const r3 = sumWindowField('repins_gains_3d');
    repin3dTotal = r3.total;
    repin3dCov = r3.coverage;
  } else {
    const legRow = repinWindowRows?.[0] || null;
    const rawR3 = legRow?.repins_3d;
    repin3dTotal = (rawR3 != null && Number.isFinite(Number(rawR3))) ? Math.round(Number(rawR3)) : null;
    repin3dCov = repin3dTotal != null ? allPins.length : 0;
  }

  const activePinsCount = allPins.filter((p) => p.has_active_rank).length;
  const vaultPinsCount = allPins.filter((p) => !p.has_active_rank && p.has_vault_rank).length;
  const trackedOnlyPinsCount = allPins.filter((p) => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin).length;
  const newbornPinsCount = allPins.filter((p) => p.is_newborn_tracked).length;
  const relatedPinsCount = allPins.filter((p) => Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related')).length;

  // Accurate untruncated counts for every campaign keyword (ranked on keyword OR newborn seed query)
  const kwCountMap = new Map();
  for (const p of allPins) {
    const matchedKws = new Set();
    for (const rk of (p.rankings || [])) {
      const k = String(rk?.keyword || '').trim().toLowerCase();
      if (k) matchedKws.add(k);
    }
    const seedKw = String(p.newborn_seed_query || '').trim().toLowerCase();
    if (seedKw) matchedKws.add(seedKw);
    for (const k of matchedKws) {
      kwCountMap.set(k, (kwCountMap.get(k) || 0) + 1);
    }
  }
  const keywordCounts = (folderKeywords || []).map((k) => {
    const label = decodeHtmlEntities(String(k?.keyword || '').trim());
    const norm = label.toLowerCase();
    return {
      keyword_id: Number(k?.id ?? k?.keyword_id ?? 0) || null,
      keyword: label,
      count: kwCountMap.get(norm) || 0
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
      tracked_pins_count: allPins.filter((p) => p.is_tracked_pin).length,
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
          saves: Math.round(allPins.reduce((sum, p) => sum + Math.max(0, Number(p.save_count || 0)), 0)),
          repins: Math.round(allPins.reduce((sum, p) => sum + Math.max(0, Number(p.repin_count || 0)), 0)),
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
