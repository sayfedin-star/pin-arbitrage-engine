/**
 * src/modules/keywords/folders-creators-discovery.mjs
 *
 * Extracted Campaign Folder Creator Discovery & Post-SERP Auto-Discovery (`< 270 LOC`).
 * Enforces K1 5-surface + K2 `creatorIsPersonalSql` parity, Origin vs Saved By roles,
 * `keyword_folders.metadata.dismissed_creators` filtering, and Contract 12 zero-wrapper wire.
 */

import { decodeHtmlEntities, isValidCreatorHandle } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { fetchUserResource } from '../../core/pinterest/creators.mjs';
import { Semaphore } from '../../utils.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { sanitizeStoredCeilingDelta } from '../creators/competitors-crud.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, getWorkspaceSettings, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { getWorkspaceDismissedCreatorHandles } from '../workspaces/entity-lifecycle.mjs';
import {
  creatorAttributionFlagsSql,
  creatorIsNonBusinessCachedSql,
  creatorIsPersonalSql,
  creatorNotRemoved404StatusSql
} from '../workspaces/entity-status-sql.mjs';
import { resolveEffectiveAutoTrackSerpCreators, workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { classifyFetchedCreatorProfile, upsertCreatorNonBusinessCacheBatch } from '../fanout/creator-metrics-due-sql.mjs';
import {
  BLOCKED_CREATOR_HANDLES,
  normalizeCreatorSurfaceFilter,
  normalizeCreatorRoleFilter,
  getFolderDismissedCreatorHandles,
  buildFolderPinVelocityAndAggCtesSql,
  buildPagedCreatorVelocitiesCteSql,
  buildActiveSerpCreatorHandlesSql
} from './folders-creators-sql.mjs';

const EMPTY_TOTALS = { total_linked: 0, total_discovered: 0, total_creators: 0, combined_audience: 0, combined_impressions: 0, combined_pins: 0, avg_pinning_cadence: 0 };

function resolveCreatorRole(isOrigin, isSaved) {
  if (isOrigin && isSaved) return 'both';
  if (isOrigin) return 'origin';
  if (isSaved) return 'saved_by';
  return 'linked';
}

export async function listFolderCreatorsWithDiscovery(sql, folderId, {
  vaultScope = 'high_signal',
  surface = 'all',
  role = 'all',
  workspaceId = null,
  verifiedFolder: preVerifiedFolder = null,
  page = 1,
  limit = null
} = {}) {
  const fid = Number(folderId);
  const effSurface = normalizeCreatorSurfaceFilter(surface);
  const effRole = normalizeCreatorRoleFilter(role);
  const hasExplicitLimit = limit !== null && limit !== undefined && Number(limit) > 0;
  const safeLimit = hasExplicitLimit ? ([10, 25, 50].includes(Number(limit)) ? Number(limit) : Math.max(1, Math.trunc(Number(limit)))) : null;
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  if (!fid) {
    return {
      creators: [],
      auto_discover_creators: true, vault_scope: vaultScope,
      pagination: { page: safePage, limit: safeLimit || 10, total: 0, total_pages: 1 },
      totals: { ...EMPTY_TOTALS }
    };
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const verifiedFolder = await resolveVerifiedFolder(sql, fid, wid, preVerifiedFolder);
  const dismissedHandles = getFolderDismissedCreatorHandles(verifiedFolder);

  const profileMetricColsSql = sql`cp.display_name, cp.avatar_url, cp.website_url, COALESCE(cp.monthly_reach, 0)::bigint AS monthly_reach, COALESCE(cp.profile_views, 0)::bigint AS profile_views,
    cp.total_pins, cp.total_boards, cp.follower_count, cp.profile_status, cp.deleted_at, cp.last_synced_at, cp.last_pin_at,
    COALESCE(fci.tracking_mode, 'metrics_only') AS tracking_mode, COALESCE(fci.custom_label, '') AS custom_label,
    (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode, COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
    COALESCE(cp.delta_reach_24h, 0)::bigint AS delta_reach_24h, COALESCE(cp.reach_delta_7d, 0)::bigint AS reach_delta_7d, COALESCE(cp.delta_views_24h, 0)::bigint AS delta_views_24h,
    COALESCE(cp.views_delta_7d, 0)::bigint AS views_delta_7d, COALESCE(cp.delta_pins_24h, 0)::int AS delta_pins_24h, COALESCE(cp.delta_boards_24h, 0)::int AS delta_boards_24h,
    COALESCE(cp.pins_delta_7d, 0)::int AS pins_delta_7d, COALESCE(cp.boards_delta_7d, 0)::int AS boards_delta_7d`;
  const isPersonalSerpSql = creatorIsPersonalSql(sql, { cpAlias: 'cp', handleExpr: 'fcs.clean_username' });
  const isPersonalLinkedSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
  const fcsAttrSql = creatorAttributionFlagsSql(sql, { workspaceId: wid, folderId: fid, cpAlias: 'cp', usernameExpr: 'fcs.clean_username' });
  const cpAttrSql = creatorAttributionFlagsSql(sql, { workspaceId: wid, folderId: fid, cpAlias: 'cp', usernameExpr: 'cp.username' });

  const dismissedArr = Array.from(dismissedHandles);
  const pageLimitSql = safeLimit ? sql`LIMIT ${safeLimit} OFFSET ${(safePage - 1) * safeLimit}` : sql``;
  const combinedRows = await sql`
    WITH ${buildFolderPinVelocityAndAggCtesSql(sql, fid, wid, { filterValidHandles: false, surface: effSurface, includeVelocity: false })},
    folder_creators_serp AS (
      SELECT * FROM aggregated_creators
      WHERE is_valid_handle = TRUE
        AND (${vaultScope === 'all'} = TRUE OR has_active_pins = TRUE OR pin_count >= 2 OR top_pin_saves >= 5 OR min_rank <= 50)
    ),
    serp_rows AS MATERIALIZED (
      SELECT COALESCE(cp.id::text, 'serp_' || fcs.clean_username) AS id, cp.id AS competitor_id, fcs.clean_username AS username,
        fcs.pin_count, fcs.campaign_pins_count, fcs.active_pin_count, fcs.vault_pin_count,
        fcs.has_active_pins, fcs.has_vault_pins, fcs.is_origin_creator, fcs.is_saved_by_pinner,
        fcs.top_pin_saves, fcs.max_velocity,
        ${profileMetricColsSql},
        ${fcsAttrSql} AS creator_attribution,
        COALESCE(fci.source, CASE WHEN ww.id IS NOT NULL THEN 'watchlist' ELSE 'discovered' END) AS discovery_source,
        (fci.id IS NOT NULL) AS is_linked, (fci.id IS NOT NULL) AS is_tracked, (fci.id IS NULL) AS auto_discovered,
        0::int AS _row_src
      FROM folder_creators_serp fcs
      LEFT JOIN competitor_profiles cp ON cp.username = fcs.clean_username AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
      LEFT JOIN folder_competitor_items fci ON fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.competitor_id = cp.id AND fci.is_active = TRUE
      LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = fcs.clean_username
      WHERE NOT COALESCE(${isPersonalSerpSql}, FALSE)
    ),
    linked_only_rows AS (
      SELECT cp.id::text AS id, cp.id AS competitor_id, cp.username AS username,
        COALESCE(ac.pin_count, 0)::int AS pin_count, COALESCE(ac.campaign_pins_count, ac.pin_count, 0)::int AS campaign_pins_count,
        COALESCE(ac.active_pin_count, 0)::int AS active_pin_count, COALESCE(ac.vault_pin_count, 0)::int AS vault_pin_count,
        COALESCE(ac.has_active_pins, FALSE) AS has_active_pins, COALESCE(ac.has_vault_pins, FALSE) AS has_vault_pins,
        COALESCE(ac.is_origin_creator, FALSE) AS is_origin_creator, COALESCE(ac.is_saved_by_pinner, FALSE) AS is_saved_by_pinner,
        COALESCE(ac.top_pin_saves, 0)::bigint AS top_pin_saves, COALESCE(ac.max_velocity, 0)::numeric AS max_velocity,
        ${profileMetricColsSql},
        ${cpAttrSql} AS creator_attribution,
        COALESCE(fci.source, 'manual') AS discovery_source,
        TRUE AS is_linked, TRUE AS is_tracked, FALSE AS auto_discovered,
        1::int AS _row_src
      FROM folder_competitor_items fci JOIN competitor_profiles cp ON cp.id = fci.competitor_id
      LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
      LEFT JOIN aggregated_creators ac ON ac.clean_username = cp.username
      WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
        AND NOT COALESCE(${isPersonalLinkedSql}, FALSE)
        AND NOT EXISTS (SELECT 1 FROM serp_rows sr WHERE LOWER(sr.username) = LOWER(cp.username))
    ),
    combined_creators AS MATERIALIZED (
      SELECT * FROM serp_rows
      UNION ALL
      SELECT * FROM linked_only_rows
    ),
    page_creators AS MATERIALIZED (
      SELECT LOWER(cc.username) AS username
      FROM combined_creators cc
      WHERE (cc.is_linked OR NOT (LOWER(cc.username) = ANY(${dismissedArr}::text[])))
        AND (${effRole} = 'all' OR (${effRole} = 'origin' AND cc.is_origin_creator) OR (${effRole} = 'saved_by' AND cc.is_saved_by_pinner))
      ORDER BY cc._row_src ASC, cc.is_linked DESC, cc.pin_count DESC, COALESCE(cc.monthly_reach, 0) DESC
      ${pageLimitSql}
    ),
    ${buildPagedCreatorVelocitiesCteSql(sql, wid)}
    SELECT cc.id, cc.competitor_id, cc.username,
      cc.pin_count, cc.campaign_pins_count, cc.active_pin_count, cc.vault_pin_count,
      cc.has_active_pins, cc.has_vault_pins, cc.is_origin_creator, cc.is_saved_by_pinner,
      cc.top_pin_saves, COALESCE(pcv.max_velocity, cc.max_velocity, 0)::numeric AS max_velocity,
      cc.display_name, cc.avatar_url, cc.website_url, cc.monthly_reach, cc.profile_views,
      cc.total_pins, cc.total_boards, cc.follower_count, cc.profile_status, cc.deleted_at, cc.last_synced_at, cc.last_pin_at,
      cc.tracking_mode, cc.custom_label, cc.is_watchlisted, cc.watchlist_id, cc.watchlist_sweep_mode, cc.watchlist_is_paused,
      cc.delta_reach_24h, cc.reach_delta_7d, cc.delta_views_24h, cc.views_delta_7d,
      cc.delta_pins_24h, cc.delta_boards_24h, cc.pins_delta_7d, cc.boards_delta_7d,
      cc.creator_attribution, cc.discovery_source, cc.is_linked, cc.is_tracked, cc.auto_discovered
    FROM combined_creators cc
    LEFT JOIN page_creator_velocities pcv ON pcv.clean_username = LOWER(cc.username)
    ORDER BY cc._row_src ASC, cc.is_linked DESC, cc.pin_count DESC, COALESCE(cc.monthly_reach, 0) DESC;
  `;

  const seenUsernames = new Set();
  const filteredRows = (Array.isArray(combinedRows) ? combinedRows : [])
    .filter((r) => {
      const uname = String(r?.username || '').trim().toLowerCase();
      if (!uname || !isValidCreatorHandle(uname) || seenUsernames.has(uname)) return false;
      seenUsernames.add(uname);
      if (dismissedHandles.has(uname) && !r.is_linked) return false;
      const pStatus = String(r?.creator_attribution?.profile_status || r?.profile_status || '').toLowerCase();
      if (pStatus === 'personal') return false;
      if (effSurface !== 'all' && Number(r.campaign_pins_count ?? r.pin_count ?? 0) === 0 && !r.is_linked) return false;
      if (effRole === 'origin' && !r.is_origin_creator) return false;
      if (effRole === 'saved_by' && !r.is_saved_by_pinner) return false;
      return true;
    });

  const candidateDomains = Array.from(new Set(
    filteredRows.map((r) => normalizeExternalDomain(sanitizeDestinationUrl(r.website_url) || '')).filter(Boolean)
  ));
  const dossierDomainSet = candidateDomains.length > 0 ? await queryDomainsWithDossierSet(sql, wid, candidateDomains) : new Set();
  const allRows = filteredRows.map((r) => {
    const [monthlyReach, profileViews, pinsDelta7d, deltaPins24h] = [Number(r.monthly_reach || 0), Number(r.profile_views || 0), Number(r.pins_delta_7d || 0), Number(r.delta_pins_24h || 0)];
    const safeWebsite = sanitizeDestinationUrl(r.website_url) || null;
    const normDom = normalizeExternalDomain(safeWebsite || '');
    const attr = (r.creator_attribution && typeof r.creator_attribution === 'object') ? r.creator_attribution : null;
    const profStatus = String(attr?.profile_status || r.profile_status || 'active').toLowerCase();
    const isHydratedProfile = Boolean(r.competitor_id != null && r.last_synced_at != null);
    const totalPins = (isHydratedProfile && r.total_pins !== null && r.total_pins !== undefined) ? Number(r.total_pins) : null;
    const totalBoards = (isHydratedProfile && r.total_boards !== null && r.total_boards !== undefined) ? Number(r.total_boards) : null;
    const isOriginCreator = Boolean(r.is_origin_creator);
    const isSavedByPinner = Boolean(r.is_saved_by_pinner);
    const campaignPinsCount = Number(r.campaign_pins_count ?? r.pin_count ?? 0);
    return {
      ...r, website_url: safeWebsite, has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
      profile_status: profStatus, is_personal_account: profStatus === 'personal',
      is_removed_404: profStatus === 'removed_404' || r.deleted_at != null,
      removed_at: r.deleted_at || null,
      last_pin_at: r.last_pin_at ? new Date(r.last_pin_at).toISOString() : null,
      avatar_url: sanitizeHttpUrl(r.avatar_url) || null, display_name: r.display_name ? decodeHtmlEntities(String(r.display_name)) : r.username,
      is_watchlisted: Boolean(r.is_watchlisted),
      watchlist_id: r.watchlist_id != null ? Number(r.watchlist_id) : null,
      watchlist_sweep_mode: r.watchlist_sweep_mode || null,
      watchlist_is_paused: Boolean(r.watchlist_is_paused),
      pin_count: Number(r.pin_count ?? campaignPinsCount),
      campaign_pins_count: campaignPinsCount,
      is_origin_creator: isOriginCreator,
      is_saved_by_pinner: isSavedByPinner,
      creator_role: resolveCreatorRole(isOriginCreator, isSavedByPinner),
      active_pin_count: Number(r.active_pin_count || 0), vault_pin_count: Number(r.vault_pin_count || 0),
      has_active_pins: Boolean(r.has_active_pins), has_vault_pins: Boolean(r.has_vault_pins), top_pin_saves: Number(r.top_pin_saves || 0),
      follower_count: Number(r.follower_count || 0), monthly_reach: monthlyReach, profile_views: profileViews,
      total_pins: totalPins, total_boards: totalBoards,
      delta_reach_24h: sanitizeStoredCeilingDelta(monthlyReach, r.delta_reach_24h), reach_delta_7d: sanitizeStoredCeilingDelta(monthlyReach, r.reach_delta_7d),
      delta_views_24h: sanitizeStoredCeilingDelta(profileViews, r.delta_views_24h), views_delta_7d: sanitizeStoredCeilingDelta(profileViews, r.views_delta_7d),
      delta_pins_24h: deltaPins24h, pins_delta_7d: pinsDelta7d, delta_boards_24h: Number(r.delta_boards_24h || 0), boards_delta_7d: Number(r.boards_delta_7d || 0),
      pins_per_day: pinsDelta7d > 0 ? Number((pinsDelta7d / 7).toFixed(1)) : (deltaPins24h > 0 ? Number(deltaPins24h.toFixed(1)) : null)
    };
  });

  const linkedCount = allRows.filter((r) => r.is_linked).length;
  const discoveredCount = allRows.length - linkedCount;
  const nonAgg = allRows.filter((r) => Number(r.total_pins || 0) < 1_000_000);
  const cadenceRows = nonAgg.filter((r) => r.pins_per_day !== null && r.pins_per_day > 0);
  const sum = (arr, k) => arr.reduce((s, r) => s + Number(r[k] || 0), 0);
  const deltaReach = sum(allRows, 'delta_reach_24h');
  const effLimit = safeLimit || (allRows.length > 0 ? allRows.length : 10);
  const totalPages = safeLimit ? Math.max(1, Math.ceil(allRows.length / safeLimit)) : 1;
  const clampedPage = safeLimit ? Math.min(safePage, totalPages) : 1;
  const creators = safeLimit ? allRows.slice((clampedPage - 1) * safeLimit, clampedPage * safeLimit) : allRows;

  return {
    creators,
    auto_discover_creators: normalizeFolderMetadata(verifiedFolder?.metadata).auto_discover_creators !== false,
    vault_scope: vaultScope,
    pagination: { page: clampedPage, limit: effLimit, total: allRows.length, total_pages: totalPages },
    totals: {
      total_linked: linkedCount, total_discovered: discoveredCount, total_creators: allRows.length,
      combined_audience: sum(allRows, 'monthly_reach'), combined_impressions: sum(allRows, 'profile_views'), combined_pins: sum(allRows, 'total_pins'),
      combined_pins_ex_aggregators: sum(nonAgg, 'total_pins'), mega_aggregator_count: allRows.length - nonAgg.length,
      avg_pinning_cadence: cadenceRows.length > 0 ? Number((sum(cadenceRows, 'pins_per_day') / cadenceRows.length).toFixed(1)) : 0,
      delta_24h: deltaReach, delta_reach_24h: deltaReach, delta_impressions_24h: sum(allRows, 'delta_views_24h'), delta_pins_24h: sum(allRows, 'delta_pins_24h')
    }
  };
}

export async function autoDiscoverFolderCreatorsForKeyword(
  sql,
  keywordId,
  { workspaceId = null, fetchUserResourceFn = fetchUserResource, probeNewCreators = true } = {}
) {
  const kid = Number(keywordId);
  if (!kid) return { discovered: 0 };
  const cleanWid = parsePositiveWorkspaceId(workspaceId);
  const folders = await sql`
    SELECT f.id, f.name, f.metadata, f.workspace_id, f.auto_track_serp_creators
    FROM keyword_folder_items kfi
    JOIN keyword_folders f ON f.id = kfi.folder_id AND f.workspace_id = kfi.workspace_id
    WHERE kfi.keyword_id = ${kid} AND kfi.is_active = TRUE
      AND (${cleanWid}::int IS NULL OR f.workspace_id = ${cleanWid});
  `;
  if (!folders || folders.length === 0) return { discovered: 0 };
  const wsSettingsCache = new Map();
  const wsDismissedCache = new Map();
  const probedOutcomeByHandle = new Map();
  let totalDiscovered = 0;
  for (const folder of folders) {
    const meta = normalizeFolderMetadata(folder.metadata);
    const fid = folder.id;
    const folderWid = parsePositiveWorkspaceId(folder.workspace_id) || DEFAULT_WORKSPACE_ID;
    if (!wsSettingsCache.has(folderWid)) wsSettingsCache.set(folderWid, await getWorkspaceSettings(sql, folderWid));
    const autoTrackEnabled = resolveEffectiveAutoTrackSerpCreators(folder, wsSettingsCache.get(folderWid));
    if (!autoTrackEnabled || meta.auto_discover_creators === false || meta.pause_competitors === true || meta.block_fleet === true || meta.block_gha_fleet === true || ['paused', 'archived'].includes(String(meta.status || '').toLowerCase())) continue;

    if (!wsDismissedCache.has(folderWid)) wsDismissedCache.set(folderWid, await getWorkspaceDismissedCreatorHandles(sql, folderWid));
    const folderDismissed = getFolderDismissedCreatorHandles(meta);
    const baseExcluded = Array.from(new Set([...BLOCKED_CREATOR_HANDLES, ...(wsDismissedCache.get(folderWid) || []), ...folderDismissed]));
    const probeBlockedHandles = [];

    if (probeNewCreators && typeof fetchUserResourceFn === 'function') {
      const candidateRows = await sql`${buildActiveSerpCreatorHandlesSql(sql, folderWid, kid, baseExcluded, { excludeExistingProfiles: true })} ORDER BY username ASC;`;
      const newHandles = (Array.isArray(candidateRows) ? candidateRows : [])
        .map((r) => String(r?.username || '').trim().toLowerCase())
        .filter((h) => h && isValidCreatorHandle(h));
      const cacheToWrite = [];
      const sem = new Semaphore(4);
      await Promise.all(newHandles.map((handle) => sem.run(async () => {
        let outcome = probedOutcomeByHandle.get(handle);
        if (!outcome) {
          try { outcome = classifyFetchedCreatorProfile(await fetchUserResourceFn(handle, ''), handle); }
          catch (_) { outcome = { handle, classification: 'transient_error', eligible: false, shouldCache30d: false }; }
          probedOutcomeByHandle.set(handle, outcome);
        }
        if (!outcome.eligible) {
          probeBlockedHandles.push(handle);
          if (outcome.shouldCache30d) cacheToWrite.push(outcome);
        }
      })));
      if (cacheToWrite.length > 0) await upsertCreatorNonBusinessCacheBatch(sql, cacheToWrite);
    }

    const excludedHandles = Array.from(new Set([...baseExcluded, ...probeBlockedHandles]));
    const customLabel = `SERP Auto • ${folder.name || 'Folder ' + fid}`;
    const notRemoved404Sql = creatorNotRemoved404StatusSql(sql, 'cp');
    const isPersonalCpSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
    const linked = await sql`
      WITH ranked_creators AS (${buildActiveSerpCreatorHandlesSql(sql, folderWid, kid, excludedHandles)}),
      ensured_profiles AS (
        INSERT INTO competitor_profiles (username, display_name, profile_status, created_at, updated_at)
        SELECT rc.username, rc.username, 'active', NOW(), NOW()
        FROM ranked_creators rc
        WHERE NOT EXISTS (SELECT 1 FROM competitor_profiles cp_ex WHERE cp_ex.username = rc.username)
        ORDER BY rc.username ASC
        ON CONFLICT DO NOTHING
        RETURNING id, username
      ),
      alive_target_profiles AS (
        SELECT ep.id, ep.username FROM ensured_profiles ep
        UNION
        SELECT cp.id, cp.username FROM competitor_profiles cp
        JOIN ranked_creators rc ON cp.username = rc.username
        WHERE ${notRemoved404Sql} AND NOT COALESCE(${isPersonalCpSql}, FALSE)
      )
      INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at)
      SELECT ${fid}, ${folderWid}, atp.id, 'metrics_only', ${customLabel}, TRUE, 'serp_auto', NOW()
      FROM alive_target_profiles atp
      ORDER BY atp.id ASC
      ON CONFLICT (folder_id, competitor_id) DO NOTHING
      RETURNING id;
    `;
    if (Array.isArray(linked) && linked.length > 0) invalidateFolderCache(fid, folderWid);
    totalDiscovered += (linked ? linked.length : 0);
  }
  return { discovered: totalDiscovered };
}

/**
 * Set-based Stage 2 SERP Consolidate creator auto-linker (`0` per-keyword loops, `0` detached
 * `safeWaitUntil` calls). Links existing alive, non-personal, non-dismissed business creators
 * ranking in active SERP pins into eligible `auto_track_serp_creators` campaign folders.
 */
export async function linkEligibleSerpCreatorsToFoldersSql(sql, { workspaceId = null, folderId = null, keywordIds = null } = {}) {
  if (!sql || typeof sql !== 'function') return { linked: 0, folder_ids: [] };
  const cleanWid = parsePositiveWorkspaceId(workspaceId);
  const rawFid = Number(folderId);
  const cleanFid = Number.isInteger(rawFid) && rawFid > 0 ? rawFid : null;
  const hasExplicitKwArr = Array.isArray(keywordIds);
  const cleanKwIds = hasExplicitKwArr
    ? Array.from(new Set(keywordIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))).sort((a, b) => a - b)
    : [];
  if (hasExplicitKwArr && cleanKwIds.length === 0) return { linked: 0, folder_ids: [] };

  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const notRemoved404Sql = creatorNotRemoved404StatusSql(sql, 'cp');
  const isPersonalCpSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
  const nonBusinessCachedSql = creatorIsNonBusinessCachedSql(sql, { handleExpr: 'cp.username' });
  const kwFilterSql = hasExplicitKwArr ? sql`AND kfi.keyword_id = ANY(${cleanKwIds}::int[])` : sql``;

  const rows = await sql`
    WITH eligible_folders AS (
      SELECT f.id AS folder_id, f.workspace_id, f.name AS folder_name,
             COALESCE(f.metadata, '{}'::jsonb) AS folder_meta, COALESCE(ws.extraction_targets, '{}'::jsonb) AS ws_targets
      FROM keyword_folders f
      LEFT JOIN workspace_settings ws ON ws.workspace_id = f.workspace_id
      WHERE (${cleanWid}::int IS NULL OR f.workspace_id = ${cleanWid}) AND (${cleanFid}::int IS NULL OR f.id = ${cleanFid})
        AND COALESCE(f.auto_track_serp_creators, ws.auto_track_serp_creators, TRUE) = TRUE
        AND COALESCE(f.metadata->>'auto_discover_creators', 'true') <> 'false'
        AND COALESCE(f.metadata->>'pause_competitors', 'false') <> 'true'
        AND COALESCE(f.metadata->>'block_fleet', 'false') <> 'true' AND COALESCE(f.metadata->>'block_gha_fleet', 'false') <> 'true'
        AND LOWER(COALESCE(f.metadata->>'status', 'active')) NOT IN ('paused', 'archived')
    ),
    candidate_handles AS (
      SELECT DISTINCT ef.folder_id, ef.workspace_id, ef.folder_name, ef.folder_meta, ef.ws_targets,
        LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username
      FROM eligible_folders ef
      JOIN keyword_folder_items kfi ON kfi.folder_id = ef.folder_id AND kfi.workspace_id = ef.workspace_id AND kfi.is_active = TRUE
      JOIN keyword_serp_positions ksp
        ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
       AND ksp.is_displaced IS FALSE AND (ksp.rank_position >= 1 OR ksp.guest_rank_position >= 1)
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ${liveUmpSql} ${kwFilterSql}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    ),
    candidate_links AS (
      SELECT DISTINCT ch.folder_id, ch.workspace_id, cp.id AS competitor_id,
        'SERP Auto • ' || COALESCE(NULLIF(BTRIM(ch.folder_name), ''), 'Folder ' || ch.folder_id::text) AS custom_label
      FROM candidate_handles ch
      JOIN competitor_profiles cp ON cp.username = ch.username
      WHERE ch.username IS NOT NULL AND ch.username <> '' AND ch.username !~ '^(preview_|__system_)'
        AND ch.username ~ '^[a-z0-9][a-z0-9._-]{1,49}$' AND NOT (ch.username = ANY(${BLOCKED_CREATOR_HANDLES}::text[]))
        AND ${notRemoved404Sql} AND NOT COALESCE(${isPersonalCpSql}, FALSE) AND NOT COALESCE(${nonBusinessCachedSql}, FALSE)
        AND NOT (jsonb_typeof(ch.folder_meta->'dismissed_creators') = 'array' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(ch.folder_meta->'dismissed_creators') AS fd(handle)
          WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(fd.handle, ''), '@', ''))) = ch.username
        ))
        AND NOT (jsonb_typeof(ch.ws_targets->'dismissed_creator_handles') = 'array' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(ch.ws_targets->'dismissed_creator_handles') AS wd(handle)
          WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(wd.handle, ''), '@', ''))) = ch.username
        ))
    )
    INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, custom_label, is_active, source, added_at)
    SELECT cl.folder_id, cl.workspace_id, cl.competitor_id, 'metrics_only', cl.custom_label, TRUE, 'serp_auto', NOW()
    FROM candidate_links cl
    ORDER BY cl.folder_id ASC, cl.competitor_id ASC
    ON CONFLICT (folder_id, competitor_id) DO NOTHING
    RETURNING folder_id, workspace_id, competitor_id;
  `;

  const linkedRows = Array.isArray(rows) ? rows : [];
  const seenFolders = new Map();
  for (const r of linkedRows) {
    const fid = Number(r?.folder_id);
    const wid = parsePositiveWorkspaceId(r?.workspace_id) || DEFAULT_WORKSPACE_ID;
    if (Number.isInteger(fid) && fid > 0 && !seenFolders.has(fid)) {
      seenFolders.set(fid, wid);
      invalidateFolderCache(fid, wid);
    }
  }
  return { linked: linkedRows.length, folder_ids: Array.from(seenFolders.keys()).sort((a, b) => a - b) };
}
