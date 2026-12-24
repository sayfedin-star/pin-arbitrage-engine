/**
 * src/modules/keywords/folders-crossover-enrichment.mjs
 *
 * Extracted O(1) Creator Profile audience rollup + per-page Creator Attribution
 * enrichment helpers for `folders-crossover-builders.mjs` (zero `domain_facts`
 * query, zero `competitor_history_snapshots` join).
 */

import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { creatorAttributionFlagsSql } from '../workspaces/entity-status-sql.mjs';
import { isLinklessVacuumDomain } from './folders-crossover-helpers.mjs';

const THREE_DAYS_MS = 3 * 86_400_000;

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

function parseFiniteOrNull(val) {
  return val != null && val !== '' && Number.isFinite(Number(val)) ? Number(val) : null;
}

function computeAuthentic3dCreatorDelta(cp, totalVal, delta3dField, hasBaselineField) {
  const raw = parseFiniteOrNull(cp?.[delta3dField]);
  if (raw === null) return null;
  let hasBaseline;
  if (typeof cp?.[hasBaselineField] === 'boolean') {
    hasBaseline = cp[hasBaselineField];
  } else {
    const createdMs = cp?.created_at ? Date.parse(cp.created_at) : NaN;
    const isOldEnough = Number.isFinite(createdMs) && createdMs <= (Date.now() - THREE_DAYS_MS);
    hasBaseline = (raw !== 0) || isOldEnough;
  }
  if (!hasBaseline) return null;
  return sanitizeStoredCeilingDelta(totalVal, raw);
}

export async function fetchCreatorEnrichment(sql, {
  creatorHandles = [],
  effectiveFolderId,
  effectiveWorkspaceId,
  skipCreatorRollup = false
}) {
  let degraded = false;
  const cleanCreatorHandles = Array.from(new Set(
    (creatorHandles || []).map(normalizeCreatorHandle).filter(Boolean)
  ));

  const [creatorRows, creatorAttributionRows] = await Promise.all([
    (!skipCreatorRollup && effectiveFolderId !== null)
      ? sql`
          SELECT
            cp.id,
            LOWER(cp.username) AS username,
            cp.monthly_reach,
            cp.profile_views,
            cp.delta_reach_24h,
            cp.delta_views_24h,
            cp.delta_reach_3d,
            cp.delta_views_3d,
            cp.created_at,
            (COALESCE(cp.delta_reach_3d, 0) <> 0 OR cp.created_at <= NOW() - INTERVAL '3 days') AS has_3d_reach_baseline,
            (COALESCE(cp.delta_views_3d, 0) <> 0 OR cp.created_at <= NOW() - INTERVAL '3 days') AS has_3d_views_baseline,
            cp.delta_pins_24h,
            cp.delta_boards_24h
          FROM competitor_profiles cp
          INNER JOIN folder_competitor_items fci
            ON fci.competitor_id = cp.id
           AND fci.folder_id = ${effectiveFolderId}
           AND fci.workspace_id = ${effectiveWorkspaceId}
           AND fci.is_active = TRUE
          INNER JOIN keyword_folders kf
            ON kf.id = fci.folder_id
           AND kf.workspace_id = ${effectiveWorkspaceId}
          WHERE (cp.last_synced_at IS NULL OR ((COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0) AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)))
        `.catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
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
            if (isFatalPgSqlError(err)) throw err;
            degraded = true;
            console.warn('[folders-crossover] Optional creator attribution enrichment warning:', err?.message || err);
            return [];
          });
        })()
      : Promise.resolve([])
  ]);

  return { creatorRows, creatorAttributionRows, degraded };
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
    const safeD3 = computeAuthentic3dCreatorDelta(cp, totalReach, 'delta_reach_3d', 'has_3d_reach_baseline');
    const safeV3 = computeAuthentic3dCreatorDelta(cp, totalViews, 'delta_views_3d', 'has_3d_views_baseline');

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
