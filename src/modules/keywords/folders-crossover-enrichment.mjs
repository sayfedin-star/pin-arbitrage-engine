/**
 * src/modules/keywords/folders-crossover-enrichment.mjs
 *
 * Extracted Domain Facts + Creator Profile enrichment queries and monopoly/audience
 * rollup helpers for `folders-crossover-builders.mjs`.
 */

import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { creatorAttributionFlagsSql } from '../workspaces/entity-status-sql.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import { cleanExternalDomain, isLinklessVacuumDomain } from './folders-crossover-helpers.mjs';

function normalizeCreatorHandle(raw) {
  const clean = String(raw || '').replace(/^@+/, '').trim().toLowerCase();
  return clean && !isLinklessVacuumDomain(clean) ? clean : '';
}

function parseCreatorAttrObject(row) {
  const raw = row?.creator_attribution ?? row?.attr ?? row;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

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

function parseFiniteOrNull(val) {
  return val != null && val !== '' && Number.isFinite(Number(val)) ? Number(val) : null;
}

export async function fetchDomainAndCreatorEnrichment(sql, {
  domainNames,
  creatorHandles = [],
  effectiveFolderId,
  effectiveWorkspaceId
}) {
  let degraded = false;
  const cleanCreatorHandles = Array.from(new Set(
    (creatorHandles || []).map(normalizeCreatorHandle).filter(Boolean)
  ));

  const [domainRows, creatorRows, creatorAttributionRows] = await Promise.all([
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
      : Promise.resolve([]),
    cleanCreatorHandles.length > 0
      ? (() => {
          const attrFrag = creatorAttributionFlagsSql(sql, {
            workspaceId: effectiveWorkspaceId,
            folderId: effectiveFolderId,
            cpAlias: null,
            usernameExpr: 'u.handle'
          });
          return sql`
            SELECT
              u.handle AS username,
              ${attrFrag} AS creator_attribution
            FROM UNNEST(${cleanCreatorHandles}::text[]) AS u(handle)
          `.catch((err) => {
            if (isPgProgrammingError(err)) throw err;
            degraded = true;
            console.warn('[folders-crossover] Optional creator attribution enrichment warning:', err?.message || err);
            return [];
          });
        })()
      : Promise.resolve([])
  ]);

  return { domainRows, creatorRows, creatorAttributionRows, degraded };
}

export function applyCreatorAttributionToPins(allPins, creatorAttributionRows) {
  const attrMap = new Map();
  for (const row of (creatorAttributionRows || [])) {
    const handle = normalizeCreatorHandle(row?.username ?? row?.handle);
    if (!handle) continue;
    const rawAttr = parseCreatorAttrObject(row);
    const rawStatus = String(rawAttr?.profile_status || '').trim().toLowerCase();
    const profileStatus = (rawStatus === 'personal' || rawStatus === 'removed_404' || rawStatus === 'active')
      ? rawStatus
      : 'active';
    const hasCreatorStudio = Boolean(rawAttr?.has_creator_studio === true && profileStatus === 'active');
    attrMap.set(handle, { has_creator_studio: hasCreatorStudio, profile_status: profileStatus });
  }
  for (const p of allPins) {
    const handle = normalizeCreatorHandle(p.creator_username);
    if (!handle) {
      p.creator_attribution = { has_creator_studio: false, profile_status: null };
      continue;
    }
    const resolved = attrMap.get(handle);
    p.creator_attribution = resolved
      ? { has_creator_studio: resolved.has_creator_studio, profile_status: resolved.profile_status }
      : { has_creator_studio: false, profile_status: 'active' };
  }
}

export function applyDomainEnrichmentToPins(allPins, domainRows) {
  const domainRollupMap = new Map();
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
  return { breakoutBabyDomainsCount };
}

export function buildCreatorMonopolyAndAudienceGains(creatorRows, creatorMap, { totalKeywords, safeTotalKeywords }) {
  const creatorProfilesMap = new Map();
  let clusterReach24h = 0;
  let clusterReach3d = 0;
  let clusterReachAll = 0;
  let matchedCreatorsCount = 0;
  let matched3dCreatorsCount = 0;

  for (const cp of (creatorRows || [])) {
    if (!cp?.username) continue;
    const totalReach = parseFiniteOrNull(cp.monthly_reach) ?? 0;
    const totalViews = parseFiniteOrNull(cp.profile_views) ?? 0;
    const safeD24 = parseFiniteOrNull(cp.delta_reach_24h) !== null ? sanitizeStoredCeilingDelta(totalReach, cp.delta_reach_24h) : null;
    const safeV24 = parseFiniteOrNull(cp.delta_views_24h) !== null ? sanitizeStoredCeilingDelta(totalViews, cp.delta_views_24h) : null;
    const safeD3 = computeAuthentic3dCreatorDelta(cp, totalReach, 'chs_latest_reach', 'chs_base_reach_3d', 'reach_delta_3d');
    const safeV3 = computeAuthentic3dCreatorDelta(cp, totalViews, 'chs_latest_views', 'chs_base_views_3d', 'views_delta_3d');

    creatorProfilesMap.set(cp.username.toLowerCase(), {
      ...cp, delta_reach_24h: safeD24, reach_delta_3d: safeD3, delta_views_24h: safeV24, views_delta_3d: safeV3
    });
    matchedCreatorsCount++;
    if (safeD24 !== null && Number(safeD24) > 0) clusterReach24h += Number(safeD24);
    if (safeD3 !== null && Number.isFinite(Number(safeD3))) {
      matched3dCreatorsCount++;
      if (Number(safeD3) > 0) clusterReach3d += Number(safeD3);
    }
    if (totalReach > 0) clusterReachAll += totalReach;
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

  return {
    creatorMonopoly,
    clusterReach24h,
    clusterReach3d,
    clusterReachAll,
    matchedCreatorsCount,
    matched3dCreatorsCount
  };
}
