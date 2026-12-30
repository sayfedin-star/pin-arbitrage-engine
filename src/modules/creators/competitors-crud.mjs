/**
 * src/modules/creators/competitors-crud.mjs
 *
 * Layer 1 Facade for Competitors Overview, Listing, Profile Sync, Purge & Seeds (`< 360 LOC`).
 * Enforces `>= 10,000,001` (`10M+`) ceiling suppression on reach/views deltas (`S8-8`) and
 * full SQL filter/sort/surface/role parity (`q`, `sort`, `filter`, `surface`, `role`).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import {
  normalizeCreatorFilter,
  normalizeCreatorRoleFilter,
  normalizeCreatorSurfaceFilter
} from '../../lib/validators.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import {
  buildAliveCreatorPredSql,
  buildCeilingSafeOrderBySql,
  buildCompetitorFilterWhereSql,
  buildCompetitorSurfaceRoleCtesSql,
  enrichAndFormatCompetitorRows
} from './competitors-crud-helpers.mjs';

export { sanitizeStoredCeilingDelta };
export {
  markCompetitorRemoved404,
  markExistingCreatorsPersonalChurn,
  pruneDeadZeroOneCreators,
  assertCompetitorInWorkspace,
  assertCompetitorsInWorkspace,
  deleteCompetitorSnapshot,
  deleteCompetitor,
  resolveLocalCompetitorId
} from './competitors-seeds-and-admin.mjs';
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

const OVERVIEW_AGG_SELECT_SQL = `
  COUNT(*)::int AS total_profiles,
  COUNT(CASE WHEN is_active = TRUE THEN 1 END)::int AS active_count,
  COUNT(CASE WHEN is_active = FALSE THEN 1 END)::int AS paused_count,
  COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
  COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
  COALESCE(SUM(monthly_reach), 0)::bigint AS combined_reach,
  COALESCE(SUM(total_pins), 0)::bigint AS total_pins_tracked`;

/**
 * Get aggregated KPIs across tracked creator profiles (workspace-scoped when workspaceId is provided).
 */
export async function getCompetitorsOverview(sql, options = {}) {
  const rawWid = (options && typeof options === 'object') ? (options.workspaceId ?? options.workspace_id) : options;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  const rawFid = (options && typeof options === 'object') ? (options.folderId ?? options.folder_id) : null;
  const fid = Number.isInteger(Number(rawFid)) && Number(rawFid) > 0 ? Number(rawFid) : null;
  const aliveCpSql = buildAliveCreatorPredSql(sql, 'cp');
  const aliveBareSql = buildAliveCreatorPredSql(sql, '');
  const overviewAggSql = makeRawFrag(sql, OVERVIEW_AGG_SELECT_SQL);
  try {
    const totalsRes = wid !== null && fid !== null
      ? await sql`
          WITH scoped AS (
            SELECT
              cp.monthly_reach, cp.profile_views, cp.total_pins,
              COALESCE(
                (SELECT NOT ww.is_paused FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username LIMIT 1),
                fci.is_active, TRUE
              ) AS is_active
            FROM folder_competitor_items fci
            JOIN competitor_profiles cp ON cp.id = fci.competitor_id
            WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE AND ${aliveCpSql}
          )
          SELECT ${overviewAggSql} FROM scoped;
        `
      : wid !== null
        ? await sql`
            WITH scoped AS (
              SELECT
                cp.monthly_reach, cp.profile_views, cp.total_pins,
                COALESCE(
                  (SELECT NOT ww.is_paused FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username LIMIT 1),
                  (SELECT BOOL_OR(fci.is_active) FROM folder_competitor_items fci WHERE fci.workspace_id = ${wid} AND fci.competitor_id = cp.id AND fci.is_active = TRUE),
                  TRUE
                ) AS is_active
              FROM competitor_profiles cp
              WHERE ${workspaceOwnsCreatorSql(sql, wid, 'cp')} AND ${aliveCpSql}
            )
            SELECT ${overviewAggSql} FROM scoped;
          `
        : await sql`
            SELECT
              COUNT(*)::int AS total_profiles, COUNT(*)::int AS active_count, 0::int AS paused_count,
              COALESCE(SUM(monthly_reach), 0)::bigint AS total_audience,
              COALESCE(SUM(profile_views), 0)::bigint AS total_impressions,
              COALESCE(SUM(monthly_reach), 0)::bigint AS combined_reach,
              COALESCE(SUM(total_pins), 0)::bigint AS total_pins_tracked
            FROM competitor_profiles
            WHERE ${aliveBareSql};
          `;
    const totals = totalsRes?.[0] || {};

    const topProfileRes = wid !== null && fid !== null
      ? await sql`
          SELECT cp.username, cp.monthly_reach
          FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE AND cp.monthly_reach > 0 AND ${aliveCpSql}
          ORDER BY cp.monthly_reach DESC NULLS LAST LIMIT 1;
        `
      : wid !== null
        ? await sql`
            SELECT cp.username, cp.monthly_reach
            FROM competitor_profiles cp
            WHERE cp.monthly_reach > 0 AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')} AND ${aliveCpSql}
            ORDER BY cp.monthly_reach DESC NULLS LAST LIMIT 1;
          `
        : await sql`
            SELECT username, monthly_reach
            FROM competitor_profiles
            WHERE monthly_reach > 0 AND ${aliveBareSql}
            ORDER BY monthly_reach DESC NULLS LAST LIMIT 1;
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
export async function listCompetitors(sql, {
  search = '', q = '', sort = 'gain_24h_desc', filter = 'all', surface = 'all', role = 'all',
  limit = 25, offset = 0, workspaceId = null, workspace_id = null,
  folderId = null, folder_id = null, includeMeta = false
} = {}) {
  try {
    const lim = Math.max(1, Math.min(isNaN(Number(limit)) ? 25 : Math.trunc(Number(limit)), 200));
    const off = Math.max(0, isNaN(Number(offset)) ? 0 : Math.trunc(Number(offset)));
    const rawSearch = (typeof search === 'string' && search.trim()) ? search : (typeof q === 'string' ? q : '');
    const cleanSearch = rawSearch.trim()
      ? escapeSqlWildcards(rawSearch.toLowerCase().replace(/^@+/, '').trim())
      : null;
    const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;
    const effFilter = normalizeCreatorFilter(filter);
    const effSurface = normalizeCreatorSurfaceFilter(surface);
    const effRole = normalizeCreatorRoleFilter(role);
    const rawWid = workspaceId ?? workspace_id ?? null;
    const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
    const rawFid = folderId ?? folder_id ?? null;
    const fid = Number.isInteger(Number(rawFid)) && Number(rawFid) > 0 ? Number(rawFid) : null;
    const aliveCpSql = buildAliveCreatorPredSql(sql, 'cp');
    const aliveBareSql = buildAliveCreatorPredSql(sql, '');
    const orderByCpSql = buildCeilingSafeOrderBySql(sql, 'cp', sort);
    const orderByBareSql = buildCeilingSafeOrderBySql(sql, '', sort);
    const filterCpWhereSql = buildCompetitorFilterWhereSql(sql, { alias: 'cp', filter: effFilter, hasWatchlistJoin: true });
    const filterBareWhereSql = buildCompetitorFilterWhereSql(sql, { alias: '', filter: effFilter, hasWatchlistJoin: false });
    const surfaceRoleCte = buildCompetitorSurfaceRoleCtesSql(sql, { wid, fid, surface: effSurface, role: effRole });

    const cpMetricsHeadSql = makeRawFrag(sql, 'cp.monthly_reach, cp.delta_reach_24h, cp.reach_delta_7d, cp.profile_views, cp.delta_views_24h, cp.views_delta_7d, cp.total_pins, cp.delta_pins_24h, cp.pins_delta_7d');
    const cpMetricsTailSql = makeRawFrag(sql, 'cp.delta_boards_24h, cp.boards_delta_7d, cp.follower_count, cp.profile_status, cp.deleted_at, cp.last_pin_at, cp.last_synced_at, cp.updated_at, cp.created_at');
    const nonGroupBoardPredSql = makeRawFrag(sql, "COALESCE(LOWER(cb.metadata->>'is_group_board'), 'false') <> 'true' AND COALESCE(LOWER(cb.metadata->>'is_collaborative'), 'false') <> 'true'");
    const cpSearchWhereSql = sql`(${searchPattern}::text IS NULL OR cp.username LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(cp.display_name, '')) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(cp.website_url, '')) LIKE ${searchPattern} ESCAPE '\\')`;
    const bareSearchWhereSql = sql`(${searchPattern}::text IS NULL OR username LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(website_url, '')) LIKE ${searchPattern} ESCAPE '\\')`;

    const query = wid !== null && fid !== null
      ? await sql`
          WITH ${surfaceRoleCte.cteSql}
          creator_board_counts AS (
            SELECT cb.competitor_id, COUNT(DISTINCT LOWER(TRIM(cb.name)))::int AS board_count
            FROM competitor_boards cb
            WHERE cb.competitor_id IN (
                SELECT fci_bc.competitor_id FROM folder_competitor_items fci_bc
                WHERE fci_bc.folder_id = ${fid} AND fci_bc.workspace_id = ${wid} AND fci_bc.is_active = TRUE
              )
              AND ${nonGroupBoardPredSql}
            GROUP BY cb.competitor_id
          )
          SELECT
            cp.id, cp.username, cp.display_name, cp.avatar_url, cp.website_url, cp.metadata,
            (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode,
            COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
            CASE WHEN ww.id IS NOT NULL THEN 'watchlist' ELSE COALESCE(NULLIF(BTRIM(fci.source), ''), 'manual') END AS discovery_source,
            COALESCE(NOT ww.is_paused, fci.is_active, TRUE) AS is_active,
            CASE WHEN fci.tracking_mode = 'full_sweep' OR ww.sweep_mode = 'full_sweep' THEN 'full_sweep' ELSE COALESCE(fci.tracking_mode, ww.sweep_mode, 'metrics_only') END AS tracking_mode,
            (fci.tracking_mode = 'full_sweep' OR ww.sweep_mode = 'full_sweep') AS has_full_sweep,
            COALESCE(NULLIF(BTRIM(fci.custom_label), ''), '') AS custom_label,
            json_build_array(json_build_object(
              'folder_id', fci.folder_id, 'name', COALESCE(kf.name, ''),
              'tracking_mode', COALESCE(fci.tracking_mode, 'metrics_only'),
              'source', COALESCE(NULLIF(BTRIM(fci.source), ''), 'manual')
            )) AS campaigns,
            ${cpMetricsHeadSql},
            CASE WHEN ww.sweep_mode = 'full_sweep' OR fci.tracking_mode = 'full_sweep' THEN COALESCE(NULLIF(cbc.board_count, 0), cp.total_boards, 0) ELSE COALESCE(cp.total_boards, 0) END::int AS total_boards,
            ${cpMetricsTailSql}${surfaceRoleCte.selectSql},
            COUNT(*) OVER()::int AS _total_count
          FROM folder_competitor_items fci
          JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          LEFT JOIN creator_board_counts cbc ON cbc.competitor_id = cp.id
          LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
          ${surfaceRoleCte.joinSql}
          WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
            AND ${aliveCpSql} AND ${cpSearchWhereSql} ${filterCpWhereSql} ${surfaceRoleCte.whereSql}
          ${orderByCpSql}
          LIMIT ${lim} OFFSET ${off};
        `
      : wid !== null
        ? await sql`
            WITH ${surfaceRoleCte.cteSql}
            ws_owned_creator_ids AS (
              SELECT fci_bc.competitor_id FROM folder_competitor_items fci_bc
              WHERE fci_bc.workspace_id = ${wid} AND fci_bc.is_active = TRUE
              UNION
              SELECT cp_bc.id AS competitor_id FROM workspace_watchlist ww_bc
              JOIN competitor_profiles cp_bc ON cp_bc.username = ww_bc.entity_key
              WHERE ww_bc.workspace_id = ${wid} AND ww_bc.entity_type = 'creator'
            ),
            creator_board_counts AS (
              SELECT cb.competitor_id, COUNT(DISTINCT LOWER(TRIM(cb.name)))::int AS board_count
              FROM competitor_boards cb
              JOIN ws_owned_creator_ids woc ON woc.competitor_id = cb.competitor_id
              WHERE ${nonGroupBoardPredSql}
              GROUP BY cb.competitor_id
            )
            SELECT
              cp.id, cp.username, cp.display_name, cp.avatar_url, cp.website_url, cp.metadata,
              (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode,
              COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
              COALESCE(NOT ww.is_paused, fci_agg.any_active, TRUE) AS is_active,
              CASE WHEN ww.sweep_mode = 'full_sweep' OR COALESCE(fci_agg.any_campaign_full_sweep, FALSE) THEN 'full_sweep' ELSE COALESCE(ww.sweep_mode, fci_agg.latest_tracking_mode, 'metrics_only') END AS tracking_mode,
              (ww.sweep_mode = 'full_sweep' OR COALESCE(fci_agg.any_campaign_full_sweep, FALSE)) AS has_full_sweep,
              CASE WHEN ww.id IS NOT NULL THEN 'watchlist' ELSE COALESCE(fci_agg.preferred_source, 'manual') END AS discovery_source,
              COALESCE(fci_agg.latest_custom_label, '') AS custom_label,
              COALESCE(fci_agg.campaigns, '[]'::json) AS campaigns,
              ${cpMetricsHeadSql},
              CASE WHEN ww.sweep_mode = 'full_sweep' OR COALESCE(fci_agg.any_campaign_full_sweep, FALSE) THEN COALESCE(NULLIF(cbc.board_count, 0), cp.total_boards, 0) ELSE COALESCE(cp.total_boards, 0) END::int AS total_boards,
              ${cpMetricsTailSql}${surfaceRoleCte.selectSql},
              COUNT(*) OVER()::int AS _total_count
            FROM competitor_profiles cp
            LEFT JOIN creator_board_counts cbc ON cbc.competitor_id = cp.id
            LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
            ${surfaceRoleCte.joinSql}
            LEFT JOIN (
              SELECT
                fci.competitor_id,
                BOOL_OR(fci.is_active) AS any_active,
                BOOL_OR(fci.tracking_mode = 'full_sweep' AND fci.is_active = TRUE) AS any_campaign_full_sweep,
                (ARRAY_AGG(fci.tracking_mode ORDER BY fci.added_at DESC))[1] AS latest_tracking_mode,
                (ARRAY_AGG(NULLIF(BTRIM(fci.source), '') ORDER BY CASE WHEN fci.source = 'manual' THEN 0 ELSE 1 END, fci.added_at DESC))[1] AS preferred_source,
                (ARRAY_AGG(NULLIF(BTRIM(fci.custom_label), '') ORDER BY fci.added_at DESC))[1] AS latest_custom_label,
                COALESCE(json_agg(json_build_object(
                  'folder_id', fci.folder_id, 'name', COALESCE(kf.name, ''),
                  'tracking_mode', COALESCE(fci.tracking_mode, 'metrics_only'),
                  'source', COALESCE(NULLIF(BTRIM(fci.source), ''), 'manual')
                ) ORDER BY fci.added_at DESC, fci.folder_id ASC), '[]'::json) AS campaigns
              FROM folder_competitor_items fci
              JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
              WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE
              GROUP BY fci.competitor_id
            ) fci_agg ON fci_agg.competitor_id = cp.id
            WHERE ${cpSearchWhereSql} AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
              AND ${aliveCpSql} ${filterCpWhereSql} ${surfaceRoleCte.whereSql}
            ${orderByCpSql}
            LIMIT ${lim} OFFSET ${off};
          `
        : await sql`
            SELECT
              id, username, display_name, avatar_url, website_url, metadata,
              FALSE AS is_watchlisted, NULL::int AS watchlist_id, NULL::text AS watchlist_sweep_mode,
              FALSE AS watchlist_is_paused, 'manual'::text AS discovery_source,
              TRUE AS is_active, 'metrics_only'::text AS tracking_mode, ''::text AS custom_label,
              '[]'::json AS campaigns,
              monthly_reach, delta_reach_24h, reach_delta_7d, profile_views, delta_views_24h, views_delta_7d,
              total_pins, delta_pins_24h, pins_delta_7d, total_boards, delta_boards_24h, boards_delta_7d,
              follower_count, profile_status, deleted_at, last_pin_at, last_synced_at, updated_at, created_at,
              COUNT(*) OVER()::int AS _total_count
            FROM competitor_profiles
            WHERE ${bareSearchWhereSql} AND ${aliveBareSql} ${filterBareWhereSql}
            ${orderByBareSql}
            LIMIT ${lim} OFFSET ${off};
          `;

    if (!Array.isArray(query) || query.length === 0) {
      if (!includeMeta) return [];
      if (off === 0) return { competitors: [], total: 0 };
      const hasActiveFilter = Boolean(searchPattern !== null || effFilter !== 'all' || effSurface !== 'all' || effRole !== 'all');
      if (!hasActiveFilter) return { competitors: [], total: null };
      const hasSurfaceRole = wid !== null && (effSurface !== 'all' || effRole !== 'all');
      const cntRows = wid !== null && fid !== null
        ? (hasSurfaceRole
          ? await sql`
              WITH ${surfaceRoleCte.cteSql}
              _cnt_guard AS (SELECT 1)
              SELECT COUNT(*)::int AS total
              FROM folder_competitor_items fci
              JOIN competitor_profiles cp ON cp.id = fci.competitor_id
              LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
              WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
                AND ${aliveCpSql} AND ${cpSearchWhereSql} ${filterCpWhereSql} ${surfaceRoleCte.whereSql};
            `
          : await sql`
              SELECT COUNT(*)::int AS total
              FROM folder_competitor_items fci
              JOIN competitor_profiles cp ON cp.id = fci.competitor_id
              LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
              WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
                AND ${aliveCpSql} AND ${cpSearchWhereSql} ${filterCpWhereSql};
            `)
        : wid !== null
          ? (hasSurfaceRole
            ? await sql`
                WITH ${surfaceRoleCte.cteSql}
                _cnt_guard AS (SELECT 1)
                SELECT COUNT(*)::int AS total
                FROM competitor_profiles cp
                LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
                WHERE ${cpSearchWhereSql} AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
                  AND ${aliveCpSql} ${filterCpWhereSql} ${surfaceRoleCte.whereSql};
              `
            : await sql`
                SELECT COUNT(*)::int AS total
                FROM competitor_profiles cp
                LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
                WHERE ${cpSearchWhereSql} AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
                  AND ${aliveCpSql} ${filterCpWhereSql};
              `)
          : await sql`
              SELECT COUNT(*)::int AS total
              FROM competitor_profiles
              WHERE ${bareSearchWhereSql} AND ${aliveBareSql} ${filterBareWhereSql};
            `;
      return { competitors: [], total: Math.max(0, Number(cntRows?.[0]?.total || 0)) };
    }
    const rawTotal = query[0]?._total_count;
    const sqlTotal = rawTotal !== null && rawTotal !== undefined && Number.isFinite(Number(rawTotal))
      ? Math.max(query.length, Number(rawTotal))
      : null;
    const formatted = await enrichAndFormatCompetitorRows(sql, query, wid);
    return includeMeta ? { competitors: formatted, total: sqlTotal } : formatted;
  } catch (err) {
    console.warn('[listCompetitors] Query failed:', err.message);
    throw err;
  }
}
