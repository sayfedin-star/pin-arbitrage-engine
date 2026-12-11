/**
 * src/modules/creators/competitors-crud.mjs
 *
 * Layer 1 Facade for Competitors Overview, Listing, Profile Sync, Purge & Seeds.
 * Clean-slate: zero legacy creator exemption flags or transitional table queries.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/index.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { sanitizeCreatorProfileWire } from './competitors-seeds-and-admin.mjs';

export { sanitizeStoredCeilingDelta };
export {
  pruneDeadZeroOneCreators,
  assertCompetitorInWorkspace,
  assertCompetitorsInWorkspace,
  deleteCompetitorSnapshot,
  deleteCompetitor,
  resolveLocalCompetitorId
} from './competitors-seeds-and-admin.mjs';
export {
  getCompetitorSeeds,
  addCompetitorSeeds,
  deleteCompetitorSeed
} from './competitors-seeds.mjs';
export {
  trackCompetitor,
  syncCompetitorProfile
} from './competitors-profile-sync.mjs';

/**
 * Format large numbers with commas or abbreviation (e.g. 10.5M, 42.8K)
 */
function formatMetric(num, abbrev = false) {
  if (num === null || num === undefined) return '0';
  const val = Number(num);
  if (isNaN(val)) return '0';
  if (abbrev) {
    if (val >= 1000000) return (val / 1000000).toFixed(1) + 'M';
    if (val >= 1000) return (val / 1000).toFixed(1) + 'K';
    return String(val);
  }
  return val.toLocaleString();
}

/**
 * Get aggregated KPIs across tracked creator profiles (workspace-scoped when workspaceId is provided).
 */
export async function getCompetitorsOverview(sql, options = {}) {
  const rawWid = (options && typeof options === 'object') ? (options.workspaceId ?? options.workspace_id) : options;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  const rawFid = (options && typeof options === 'object') ? (options.folderId ?? options.folder_id) : null;
  const fid = Number.isInteger(Number(rawFid)) && Number(rawFid) > 0 ? Number(rawFid) : null;
  try {
    const totalsRes = wid !== null && fid !== null
      ? await sql`
          WITH scoped AS (
            SELECT
              cp.monthly_reach,
              cp.profile_views,
              cp.total_pins,
              COALESCE(
                (SELECT NOT ww.is_paused FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username) LIMIT 1),
                fci.is_active,
                TRUE
              ) AS is_active
            FROM folder_competitor_items fci
            JOIN competitor_profiles cp ON cp.id = fci.competitor_id
            WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
              AND (
                cp.last_synced_at IS NULL
                OR (
                  (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
                  AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
                )
              )
          )
          SELECT
            COUNT(*)::int AS total_profiles,
            COUNT(CASE WHEN is_active = TRUE THEN 1 END)::int AS active_count,
            COUNT(CASE WHEN is_active = FALSE THEN 1 END)::int AS paused_count,
            COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
            COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
            COALESCE(SUM(monthly_reach), 0)::bigint AS combined_reach,
            COALESCE(SUM(total_pins), 0)::bigint AS total_pins_tracked
          FROM scoped;
        `
      : wid !== null
        ? await sql`
            WITH scoped AS (
              SELECT
                cp.monthly_reach,
                cp.profile_views,
                cp.total_pins,
                COALESCE(
                  (SELECT NOT ww.is_paused FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username) LIMIT 1),
                  (SELECT BOOL_OR(fci.is_active) FROM folder_competitor_items fci WHERE fci.workspace_id = ${wid} AND fci.competitor_id = cp.id),
                  TRUE
                ) AS is_active
              FROM competitor_profiles cp
              WHERE ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
                AND (
                  cp.last_synced_at IS NULL
                  OR (
                    (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
                    AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
                  )
                )
            )
            SELECT
              COUNT(*)::int AS total_profiles,
              COUNT(CASE WHEN is_active = TRUE THEN 1 END)::int AS active_count,
              COUNT(CASE WHEN is_active = FALSE THEN 1 END)::int AS paused_count,
              COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
              COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
              COALESCE(SUM(monthly_reach), 0)::bigint AS combined_reach,
              COALESCE(SUM(total_pins), 0)::bigint AS total_pins_tracked
            FROM scoped;
          `
        : await sql`
            SELECT
              COUNT(*)::int AS total_profiles,
              COUNT(*)::int AS active_count,
              0::int AS paused_count,
              COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
              COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
              COALESCE(SUM(monthly_reach), 0)::bigint AS combined_reach,
              COALESCE(SUM(total_pins), 0)::bigint AS total_pins_tracked
            FROM competitor_profiles
            WHERE last_synced_at IS NULL
               OR (
                 (COALESCE(monthly_reach, 0) > 0 OR COALESCE(profile_views, 0) > 0)
                 AND NOT (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
               );
          `;
    const totals = totalsRes?.[0] || {};

    const topProfileRes = wid !== null && fid !== null
      ? await sql`
          SELECT cp.username, cp.monthly_reach
          FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
            AND cp.monthly_reach > 0
          ORDER BY cp.monthly_reach DESC NULLS LAST
          LIMIT 1;
        `
      : wid !== null
        ? await sql`
            SELECT cp.username, cp.monthly_reach
            FROM competitor_profiles cp
            WHERE cp.monthly_reach > 0
              AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
            ORDER BY cp.monthly_reach DESC NULLS LAST
            LIMIT 1;
          `
        : await sql`
            SELECT username, monthly_reach
            FROM competitor_profiles
            WHERE monthly_reach > 0
            ORDER BY monthly_reach DESC NULLS LAST
            LIMIT 1;
          `;
    const topProfile = topProfileRes?.[0] || null;

    const totalProfiles = Number(totals.total_profiles ?? totals.tracked_profiles ?? 0);
    return {
      tracked_profiles: totalProfiles,
      total_scoped_creators: totalProfiles,
      active_count: totals.active_count || 0,
      paused_count: totals.paused_count || 0,
      total_audience: Number(totals.total_audience || 0),
      total_impressions: Number(totals.total_impressions || 0),
      avg_monthly_views: totalProfiles > 0 ? Math.round(Number(totals.total_impressions || 0) / totalProfiles) : 0,
      combined_reach: Number(totals.combined_reach || totals.total_audience || 0),
      pins_tracked: Number(totals.total_pins_tracked ?? totals.pins_tracked ?? 0),
      top_competitor: topProfile ? {
        handle: `@${topProfile.username}`,
        reach: formatMetric(topProfile.monthly_reach, true)
      } : null
    };
  } catch (err) {
    console.warn('[getCompetitorsOverview] Query failed:', err.message);
    throw err;
  }
}

/**
 * List tracked profiles with reach/view deltas and board stats (decoded display names & URLs)
 */
export async function listCompetitors(sql, { search = '', limit = 1000, offset = 0, workspaceId = null, workspace_id = null, folderId = null, folder_id = null } = {}) {
  try {
    const lim = Math.max(1, Math.min(isNaN(Number(limit)) ? 1000 : Number(limit), 5000));
    const off = Math.max(0, isNaN(Number(offset)) ? 0 : Number(offset));
    const cleanSearch = (search && typeof search === 'string' && search.trim())
      ? escapeSqlWildcards(search.toLowerCase().replace('@', '').trim())
      : null;
    const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;
    const rawWid = workspaceId ?? workspace_id ?? null;
    const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
    const rawFid = folderId ?? folder_id ?? null;
    const fid = Number.isInteger(Number(rawFid)) && Number(rawFid) > 0 ? Number(rawFid) : null;

    const query = wid !== null && fid !== null
      ? await sql`
          SELECT
            cp.id, cp.username, cp.display_name, cp.avatar_url, cp.website_url,
            (ww.id IS NOT NULL) AS is_watchlisted,
            ww.id AS watchlist_id,
            ww.sweep_mode AS watchlist_sweep_mode,
            COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
            CASE
              WHEN ww.id IS NOT NULL THEN 'watchlist'
              ELSE COALESCE(NULLIF(BTRIM(fci.source), ''), 'manual')
            END AS discovery_source,
            COALESCE(NOT ww.is_paused, fci.is_active, TRUE) AS is_active,
            CASE
              WHEN fci.tracking_mode = 'full_sweep' OR ww.sweep_mode = 'full_sweep' THEN 'full_sweep'
              ELSE COALESCE(fci.tracking_mode, ww.sweep_mode, 'metrics_only')
            END AS tracking_mode,
            (fci.tracking_mode = 'full_sweep' OR ww.sweep_mode = 'full_sweep') AS has_full_sweep,
            COALESCE(NULLIF(BTRIM(fci.custom_label), ''), '') AS custom_label,
            cp.monthly_reach, cp.delta_reach_24h, cp.reach_delta_7d,
            cp.profile_views, cp.delta_views_24h, cp.views_delta_7d,
            cp.total_pins, cp.delta_pins_24h, cp.pins_delta_7d,
            CASE
              WHEN ww.sweep_mode = 'full_sweep' OR fci.tracking_mode = 'full_sweep' THEN
                COALESCE(
                  NULLIF((SELECT COUNT(DISTINCT LOWER(TRIM(cb.name)))::int FROM competitor_boards cb WHERE cb.competitor_id = cp.id), 0),
                  cp.total_boards,
                  0
                )
              ELSE COALESCE(cp.total_boards, 0)
            END::int AS total_boards,
            cp.delta_boards_24h, cp.boards_delta_7d,
            cp.follower_count, cp.activity_status, cp.last_synced_at, cp.updated_at, cp.created_at
          FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          LEFT JOIN workspace_watchlist ww
            ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username)
          WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
            AND (
              cp.last_synced_at IS NULL
              OR (
                (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
                AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
              )
            )
            AND (${searchPattern}::text IS NULL OR LOWER(cp.username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(cp.display_name, '')) LIKE ${searchPattern} ESCAPE '\\')
          ORDER BY
            CASE
              WHEN cp.monthly_reach = 10000001
                OR (COALESCE(cp.monthly_reach, 0) - COALESCE(cp.delta_reach_24h, 0)) = 10000001
              THEN 0
              ELSE COALESCE(cp.delta_reach_24h, 0)
            END DESC NULLS LAST,
            CASE
              WHEN cp.profile_views = 10000001
                OR (COALESCE(cp.profile_views, 0) - COALESCE(cp.delta_views_24h, 0)) = 10000001
              THEN 0
              ELSE COALESCE(cp.delta_views_24h, 0)
            END DESC NULLS LAST,
            cp.monthly_reach DESC NULLS LAST
          LIMIT ${lim} OFFSET ${off};
        `
      : wid !== null
        ? await sql`
            SELECT
              cp.id, cp.username, cp.display_name, cp.avatar_url, cp.website_url,
              (ww.id IS NOT NULL) AS is_watchlisted,
              ww.id AS watchlist_id,
              ww.sweep_mode AS watchlist_sweep_mode,
              COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
              COALESCE(NOT ww.is_paused, fci_agg.any_active, TRUE) AS is_active,
              CASE
                WHEN ww.sweep_mode = 'full_sweep' OR COALESCE(fci_agg.any_campaign_full_sweep, FALSE) THEN 'full_sweep'
                ELSE COALESCE(ww.sweep_mode, fci_agg.latest_tracking_mode, 'metrics_only')
              END AS tracking_mode,
              (ww.sweep_mode = 'full_sweep' OR COALESCE(fci_agg.any_campaign_full_sweep, FALSE)) AS has_full_sweep,
              CASE
                WHEN ww.id IS NOT NULL THEN 'watchlist'
                ELSE COALESCE(fci_agg.preferred_source, 'manual')
              END AS discovery_source,
              COALESCE(fci_agg.latest_custom_label, '') AS custom_label,
              cp.monthly_reach, cp.delta_reach_24h, cp.reach_delta_7d,
              cp.profile_views, cp.delta_views_24h, cp.views_delta_7d,
              cp.total_pins, cp.delta_pins_24h, cp.pins_delta_7d,
              CASE
                WHEN ww.sweep_mode = 'full_sweep' OR COALESCE(fci_agg.any_campaign_full_sweep, FALSE) THEN
                  COALESCE(
                    NULLIF((SELECT COUNT(DISTINCT LOWER(TRIM(cb.name)))::int FROM competitor_boards cb WHERE cb.competitor_id = cp.id), 0),
                    cp.total_boards,
                    0
                  )
                ELSE COALESCE(cp.total_boards, 0)
              END::int AS total_boards,
              cp.delta_boards_24h, cp.boards_delta_7d,
              cp.follower_count, cp.activity_status, cp.last_synced_at, cp.updated_at, cp.created_at
            FROM competitor_profiles cp
            LEFT JOIN workspace_watchlist ww
              ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username)
            LEFT JOIN (
              SELECT
                fci.competitor_id,
                BOOL_OR(fci.is_active) AS any_active,
                BOOL_OR(fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE) AS any_campaign_full_sweep,
                (ARRAY_AGG(fci.tracking_mode ORDER BY fci.added_at DESC))[1] AS latest_tracking_mode,
                (ARRAY_AGG(NULLIF(BTRIM(fci.source), '') ORDER BY CASE WHEN fci.source = 'manual' THEN 0 ELSE 1 END, fci.added_at DESC))[1] AS preferred_source,
                (ARRAY_AGG(NULLIF(BTRIM(fci.custom_label), '') ORDER BY fci.added_at DESC))[1] AS latest_custom_label
              FROM folder_competitor_items fci
              WHERE fci.workspace_id = ${wid}
              GROUP BY fci.competitor_id
            ) fci_agg ON fci_agg.competitor_id = cp.id
            WHERE (${searchPattern}::text IS NULL OR LOWER(cp.username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(cp.display_name, '')) LIKE ${searchPattern} ESCAPE '\\')
              AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
              AND (
                cp.last_synced_at IS NULL
                OR (
                  (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
                  AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
                )
              )
            ORDER BY
              CASE
                WHEN cp.monthly_reach = 10000001
                  OR (COALESCE(cp.monthly_reach, 0) - COALESCE(cp.delta_reach_24h, 0)) = 10000001
                THEN 0
                ELSE COALESCE(cp.delta_reach_24h, 0)
              END DESC NULLS LAST,
              CASE
                WHEN cp.profile_views = 10000001
                  OR (COALESCE(cp.profile_views, 0) - COALESCE(cp.delta_views_24h, 0)) = 10000001
                THEN 0
                ELSE COALESCE(cp.delta_views_24h, 0)
              END DESC NULLS LAST,
              cp.monthly_reach DESC NULLS LAST
            LIMIT ${lim} OFFSET ${off};
          `
        : await sql`
            SELECT
              id, username, display_name, avatar_url, website_url,
              FALSE AS is_watchlisted,
              NULL::int AS watchlist_id,
              NULL::text AS watchlist_sweep_mode,
              FALSE AS watchlist_is_paused,
              'manual'::text AS discovery_source,
              TRUE AS is_active,
              'metrics_only'::text AS tracking_mode,
              ''::text AS custom_label,
              monthly_reach, delta_reach_24h, reach_delta_7d,
              profile_views, delta_views_24h, views_delta_7d,
              total_pins, delta_pins_24h, pins_delta_7d,
              total_boards, delta_boards_24h, boards_delta_7d,
              follower_count, activity_status, last_synced_at, updated_at, created_at
            FROM competitor_profiles
            WHERE (${searchPattern}::text IS NULL OR LOWER(username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ${searchPattern} ESCAPE '\\')
              AND (
                last_synced_at IS NULL
                OR (
                  (COALESCE(monthly_reach, 0) > 0 OR COALESCE(profile_views, 0) > 0)
                  AND NOT (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
                )
              )
            ORDER BY
              CASE
                WHEN monthly_reach = 10000001
                  OR (COALESCE(monthly_reach, 0) - COALESCE(delta_reach_24h, 0)) = 10000001
                THEN 0
                ELSE COALESCE(delta_reach_24h, 0)
              END DESC NULLS LAST,
              CASE
                WHEN profile_views = 10000001
                  OR (COALESCE(profile_views, 0) - COALESCE(delta_views_24h, 0)) = 10000001
                THEN 0
                ELSE COALESCE(delta_views_24h, 0)
              END DESC NULLS LAST,
              monthly_reach DESC NULLS LAST
            LIMIT ${lim} OFFSET ${off};
          `;

    if (!Array.isArray(query)) return [];

    const cleanedRows = query.map((p) => {
      const clean = sanitizeCreatorProfileWire(p);
      const normDom = normalizeExternalDomain(clean.website_url || '');
      return { p, clean, normDom };
    });
    const candidateDomains = wid !== null
      ? Array.from(new Set(cleanedRows.map((x) => x.normDom).filter(Boolean)))
      : [];
    const dossierDomainSet = (wid !== null && candidateDomains.length > 0)
      ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
      : new Set();

    return cleanedRows.map(({ p, clean, normDom }) => {
      const mReach = Number(p.monthly_reach || 0);
      const pViews = Number(p.profile_views || 0);
      const isWatchlisted = Boolean(p.is_watchlisted);

      return {
        ...clean,
        handle: `@${p.username}`,
        has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
        has_full_sweep: Boolean(p.has_full_sweep ?? (p.tracking_mode === 'full_sweep')),
        is_watchlisted: isWatchlisted,
        watchlist_id: p.watchlist_id != null ? Number(p.watchlist_id) : null,
        watchlist_sweep_mode: p.watchlist_sweep_mode || null,
        watchlist_is_paused: Boolean(p.watchlist_is_paused),
        discovery_source: p.discovery_source || (isWatchlisted ? 'watchlist' : 'manual'),
        monthly_reach: mReach,
        delta_reach_24h: sanitizeStoredCeilingDelta(mReach, p.delta_reach_24h),
        reach_delta_7d: sanitizeStoredCeilingDelta(mReach, p.reach_delta_7d),
        profile_views: pViews,
        delta_views_24h: sanitizeStoredCeilingDelta(pViews, p.delta_views_24h),
        views_delta_7d: sanitizeStoredCeilingDelta(pViews, p.views_delta_7d),
        total_pins: Number(p.total_pins || 0),
        delta_pins_24h: Number(p.delta_pins_24h || 0),
        pins_delta_7d: Number(p.pins_delta_7d || 0),
        total_boards: Number(p.total_boards || 0),
        delta_boards_24h: Number(p.delta_boards_24h || 0),
        boards_delta_7d: Number(p.boards_delta_7d || 0),
        follower_count: Number(p.follower_count || 0)
      };
    });
  } catch (err) {
    console.warn('[listCompetitors] Query failed:', err.message);
    throw err;
  }
}
