/**
 * src/modules/keywords/folders-creators-discovery.mjs
 *
 * Extracted Campaign Folder Creator Discovery & Post-SERP Auto-Discovery (`< 360 LOC`).
 * Enforces K1 5-surface x 4-col + K2 `creatorIsPersonalSql` parity, orthogonal Origin /
 * Saved By / Site Owner roles, relational `workspace_dismissed_creators` anti-join,
 * and Contract 12 zero-wrapper wire.
 */

import { runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  normalizeCreatorFilter,
  normalizeCreatorRoleFilter,
  normalizeCreatorSurfaceFilter
} from '../../lib/validators.mjs';
import { isValidCreatorHandle } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { fetchUserResource } from '../../core/pinterest/creators.mjs';
import { escapeSqlWildcards, Semaphore } from '../../utils.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, getWorkspaceSettings, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import {
  buildFolderNotDismissedCreatorSql,
  lockCreatorDismissalTx
} from '../workspaces/creator-dismissals-sql.mjs';
import {
  creatorAttributionFlagsSql,
  creatorIsPersonalProfileHandleSql,
  creatorIsPersonalSql,
  creatorNotRemoved404StatusSql
} from '../workspaces/entity-status-sql.mjs';
import { resolveEffectiveAutoTrackSerpCreators, workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { classifyFetchedCreatorProfile, upsertCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';
import { buildFolderFiveSurfaceCreatorHandlesSql } from '../workspaces/campaign-creators-surface-sql.mjs';
import { linkEligibleCampaignCreatorsToFoldersSql } from './campaign-creators-autolink-sql.mjs';
import {
  buildFolderPinVelocityAndAggCtesSql,
  buildPagedCreatorVelocitiesCteSql
} from './folders-creators-sql.mjs';
import {
  EMPTY_CREATOR_TOTALS,
  buildFolderCreatorsFilterWhereSql,
  buildFolderCreatorsOrderBySql,
  buildFolderCreatorsTotalsAggCteSql,
  filterRawDiscoveredCreatorRows,
  formatDiscoveredCreatorRow,
  computeFolderCreatorsTotalsFromRows,
  normalizeSqlCreatorsTotals
} from './folders-creators-format.mjs';

export async function listFolderCreatorsWithDiscovery(sql, folderId, {
  vaultScope = 'high_signal',
  surface = 'all',
  role = 'all',
  filter = 'all',
  q = '',
  sort = '',
  workspaceId = null,
  verifiedFolder: preVerifiedFolder = null,
  page = 1,
  limit = null,
  offset = null
} = {}) {
  const fid = Number(folderId);
  const effSurface = normalizeCreatorSurfaceFilter(surface);
  const effRole = normalizeCreatorRoleFilter(role);
  const effFilter = normalizeCreatorFilter(filter);
  const hasExplicitLimit = limit !== null && limit !== undefined && Number(limit) > 0;
  const safeLimit = hasExplicitLimit ? Math.max(1, Math.min(200, Math.trunc(Number(limit)))) : null;
  const safePage = Math.max(1, Math.trunc(Number(page) || 1));
  const hasExplicitOffset = offset !== null && offset !== undefined && String(offset).trim() !== '' && Number.isFinite(Number(offset));
  const safeOffset = hasExplicitOffset
    ? Math.max(0, Math.trunc(Number(offset)))
    : (safeLimit ? (safePage - 1) * safeLimit : 0);
  const effPage = safeLimit ? (Math.floor(safeOffset / safeLimit) + 1) : 1;
  if (!fid) {
    return {
      creators: [],
      auto_track_serp_creators: true, vault_scope: vaultScope,
      pagination: { page: effPage, limit: safeLimit || 25, offset: safeOffset, total: 0, total_pages: 1, has_more: false },
      totals: { ...EMPTY_CREATOR_TOTALS }
    };
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const verifiedFolder = await resolveVerifiedFolder(sql, fid, wid, preVerifiedFolder);

  const profileMetricColsSql = sql`cp.display_name, cp.avatar_url, cp.website_url, COALESCE(cp.monthly_reach, 0)::bigint AS monthly_reach, COALESCE(cp.profile_views, 0)::bigint AS profile_views,
    cp.total_pins, cp.total_boards, cp.follower_count, cp.profile_status, cp.deleted_at, cp.last_synced_at, cp.last_pin_at,
    COALESCE(fci.tracking_mode, 'metrics_only') AS tracking_mode, COALESCE(fci.custom_label, '') AS custom_label,
    (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode, COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
    COALESCE(cp.delta_reach_24h, 0)::bigint AS delta_reach_24h, COALESCE(cp.reach_delta_7d, 0)::bigint AS reach_delta_7d, COALESCE(cp.delta_views_24h, 0)::bigint AS delta_views_24h,
    COALESCE(cp.views_delta_7d, 0)::bigint AS views_delta_7d, COALESCE(cp.delta_pins_24h, 0)::int AS delta_pins_24h, COALESCE(cp.delta_boards_24h, 0)::int AS delta_boards_24h,
    COALESCE(cp.pins_delta_7d, 0)::int AS pins_delta_7d, COALESCE(cp.boards_delta_7d, 0)::int AS boards_delta_7d`;
  const isPersonalSerpSql = creatorIsPersonalSql(sql, { cpAlias: 'cp', handleExpr: 'fcs.clean_username' });
  const isPersonalProfileSerpSql = creatorIsPersonalProfileHandleSql(sql, { handleExpr: 'fcs.clean_username' });
  const isPersonalLinkedSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
  const fcsAttrSql = creatorAttributionFlagsSql(sql, { workspaceId: wid, folderId: fid, cpAlias: 'cp', usernameExpr: 'fcs.clean_username' });
  const cpAttrSql = creatorAttributionFlagsSql(sql, { workspaceId: wid, folderId: fid, cpAlias: 'cp', usernameExpr: 'cp.username' });
  const notDismissedSql = buildFolderNotDismissedCreatorSql(sql, {
    workspaceId: wid,
    folderId: fid,
    usernameExpr: 'cc.username',
    alias: 'wdc'
  });

  const cleanQ = String(q || '').trim().toLowerCase().replace(/^@+/, '');
  const qPattern = cleanQ ? `%${escapeSqlWildcards(cleanQ)}%` : null;
  const searchWhereSql = qPattern
    ? sql`AND (LOWER(cc.username) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(cc.display_name, '')) LIKE ${qPattern} ESCAPE '\\' OR LOWER(COALESCE(cc.website_url, '')) LIKE ${qPattern} ESCAPE '\\')`
    : sql``;
  const filterWhereSql = buildFolderCreatorsFilterWhereSql(sql, effFilter);
  const orderBySql = buildFolderCreatorsOrderBySql(sql, sort);
  const pageLimitSql = safeLimit ? sql`LIMIT ${safeLimit} OFFSET ${safeOffset}` : sql``;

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
        fcs.has_active_pins, fcs.has_vault_pins, fcs.is_origin_creator, fcs.is_saved_by_pinner, fcs.is_domain_owner,
        fcs.top_pin_saves, fcs.max_velocity,
        ${profileMetricColsSql},
        ${fcsAttrSql} AS creator_attribution,
        COALESCE(fci.source, CASE WHEN ww.id IS NOT NULL THEN 'watchlist' ELSE 'discovered' END) AS discovery_source,
        fci.source AS link_source,
        (fci.id IS NOT NULL) AS is_linked, (fci.id IS NOT NULL) AS is_tracked, (fci.id IS NULL) AS auto_discovered,
        0::int AS _row_src
      FROM folder_creators_serp fcs
      LEFT JOIN competitor_profiles cp ON cp.username = fcs.clean_username AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
      LEFT JOIN folder_competitor_items fci ON fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.competitor_id = cp.id AND fci.is_active = TRUE
      LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = fcs.clean_username
      WHERE NOT COALESCE(${isPersonalSerpSql}, FALSE)
        AND NOT ${isPersonalProfileSerpSql}
    ),
    linked_only_rows AS (
      SELECT cp.id::text AS id, cp.id AS competitor_id, cp.username AS username,
        COALESCE(ac.pin_count, 0)::int AS pin_count, COALESCE(ac.campaign_pins_count, ac.pin_count, 0)::int AS campaign_pins_count,
        COALESCE(ac.active_pin_count, 0)::int AS active_pin_count, COALESCE(ac.vault_pin_count, 0)::int AS vault_pin_count,
        COALESCE(ac.has_active_pins, FALSE) AS has_active_pins, COALESCE(ac.has_vault_pins, FALSE) AS has_vault_pins,
        COALESCE(ac.is_origin_creator, FALSE) AS is_origin_creator, COALESCE(ac.is_saved_by_pinner, FALSE) AS is_saved_by_pinner,
        COALESCE(ac.is_domain_owner, FALSE) AS is_domain_owner,
        COALESCE(ac.top_pin_saves, 0)::bigint AS top_pin_saves, COALESCE(ac.max_velocity, 0)::numeric AS max_velocity,
        ${profileMetricColsSql},
        ${cpAttrSql} AS creator_attribution,
        COALESCE(fci.source, 'manual') AS discovery_source,
        fci.source AS link_source,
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
    filtered_creators AS MATERIALIZED (
      SELECT cc.*
      FROM combined_creators cc
      WHERE ((cc.is_linked AND COALESCE(cc.link_source, '') <> 'serp_auto') OR ${notDismissedSql})
        AND (${effSurface === 'all'} = TRUE OR COALESCE(cc.campaign_pins_count, cc.pin_count, 0) > 0)
        AND (${effRole} = 'all' OR (${effRole} = 'origin' AND cc.is_origin_creator) OR (${effRole} = 'saved_by' AND cc.is_saved_by_pinner))
        ${filterWhereSql}
        ${searchWhereSql}
    ),
    ${buildFolderCreatorsTotalsAggCteSql(sql)},
    page_creators AS MATERIALIZED (
      SELECT
        LOWER(cc.username) AS username,
        ROW_NUMBER() OVER (ORDER BY ${orderBySql})::int AS _page_ord
      FROM filtered_creators cc
      ORDER BY ${orderBySql}
      ${pageLimitSql}
    ),
    ${buildPagedCreatorVelocitiesCteSql(sql, wid)}
    SELECT cc.id, cc.competitor_id, cc.username,
      cc.pin_count, cc.campaign_pins_count, cc.active_pin_count, cc.vault_pin_count,
      cc.has_active_pins, cc.has_vault_pins, cc.is_origin_creator, cc.is_saved_by_pinner, cc.is_domain_owner,
      cc.top_pin_saves, COALESCE(pcv.max_velocity, cc.max_velocity, 0)::numeric AS max_velocity,
      cc.display_name, cc.avatar_url, cc.website_url, cc.monthly_reach, cc.profile_views,
      cc.total_pins, cc.total_boards, cc.follower_count, cc.profile_status, cc.deleted_at, cc.last_synced_at, cc.last_pin_at,
      cc.tracking_mode, cc.custom_label, cc.is_watchlisted, cc.watchlist_id, cc.watchlist_sweep_mode, cc.watchlist_is_paused,
      cc.delta_reach_24h, cc.reach_delta_7d, cc.delta_views_24h, cc.views_delta_7d,
      cc.delta_pins_24h, cc.delta_boards_24h, cc.pins_delta_7d, cc.boards_delta_7d,
      cc.creator_attribution, cc.discovery_source, cc.is_linked, cc.is_tracked, cc.auto_discovered,
      TRUE AS _sql_paged,
      to_jsonb(ta) AS _sql_totals
    FROM totals_agg ta
    LEFT JOIN page_creators pc ON TRUE
    LEFT JOIN filtered_creators cc ON LOWER(cc.username) = pc.username
    LEFT JOIN page_creator_velocities pcv ON pcv.clean_username = pc.username
    ORDER BY pc._page_ord ASC NULLS LAST;
  `;

  const rawList = Array.isArray(combinedRows) ? combinedRows : [];
  const isSqlPaged = rawList.length > 0 && rawList[0]?._sql_paged === true;
  const sqlTotals = isSqlPaged && rawList[0]?._sql_totals && typeof rawList[0]._sql_totals === 'object'
    ? normalizeSqlCreatorsTotals(rawList[0]._sql_totals)
    : null;

  const filteredRows = filterRawDiscoveredCreatorRows(rawList, { effSurface, effRole, effFilter });

  const candidateDomains = Array.from(new Set(
    filteredRows.map((r) => normalizeExternalDomain(sanitizeDestinationUrl(r.website_url) || '')).filter(Boolean)
  ));
  const dossierDomainSet = candidateDomains.length > 0 ? await queryDomainsWithDossierSet(sql, wid, candidateDomains) : new Set();
  const formattedRows = filteredRows.map((r) => formatDiscoveredCreatorRow(r, dossierDomainSet));

  const totals = sqlTotals || computeFolderCreatorsTotalsFromRows(formattedRows);
  const totalCount = isSqlPaged ? Math.max(formattedRows.length, Number(totals.total_creators || 0)) : formattedRows.length;
  const effLimit = safeLimit || (totalCount > 0 ? totalCount : 25);
  const totalPages = safeLimit ? Math.max(1, Math.ceil(totalCount / safeLimit)) : 1;
  const clampedPage = safeLimit ? Math.min(effPage, totalPages) : 1;
  const skipFallbackSlice = !isSqlPaged && Boolean(cleanQ || String(sort || '').trim() || hasExplicitOffset);
  const creators = (isSqlPaged || skipFallbackSlice)
    ? formattedRows
    : (safeLimit ? formattedRows.slice(safeOffset, safeOffset + safeLimit) : formattedRows);

  const wsSettings = typeof verifiedFolder?.auto_track_serp_creators === 'boolean'
    ? null
    : await getWorkspaceSettings(sql, wid).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        return null;
      });
  const effectiveAutoTrack = resolveEffectiveAutoTrackSerpCreators(verifiedFolder, wsSettings);

  return {
    creators,
    _sql_paged: isSqlPaged,
    auto_track_serp_creators: effectiveAutoTrack,
    vault_scope: vaultScope,
    pagination: {
      page: clampedPage,
      limit: effLimit,
      offset: safeOffset,
      total: totalCount,
      total_pages: totalPages,
      has_more: (safeOffset + creators.length) < totalCount
    },
    totals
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
    SELECT f.id, f.name, f.workspace_id, f.auto_track_serp_creators,
           f.serp_crawl_enabled, f.newborn_crawl_enabled, f.velocity_tracking_enabled
    FROM keyword_folder_items kfi
    JOIN keyword_folders f ON f.id = kfi.folder_id AND f.workspace_id = kfi.workspace_id
    WHERE kfi.keyword_id = ${kid} AND kfi.is_active = TRUE
      AND (${cleanWid}::int IS NULL OR f.workspace_id = ${cleanWid});
  `;
  if (!folders || folders.length === 0) return { discovered: 0 };
  const wsSettingsCache = new Map();
  const probedOutcomeByHandle = new Map();
  let totalDiscovered = 0;
  for (const folder of folders) {
    const fid = folder.id;
    const folderWid = parsePositiveWorkspaceId(folder.workspace_id) || DEFAULT_WORKSPACE_ID;
    if (!wsSettingsCache.has(folderWid)) wsSettingsCache.set(folderWid, await getWorkspaceSettings(sql, folderWid));
    const autoTrackEnabled = resolveEffectiveAutoTrackSerpCreators(folder, wsSettingsCache.get(folderWid));
    const allSwitchesDisabled = folder.serp_crawl_enabled === false
      && folder.newborn_crawl_enabled === false
      && folder.velocity_tracking_enabled === false;
    if (!autoTrackEnabled || allSwitchesDisabled) continue;

    const probeBlockedHandles = [];

    if (probeNewCreators && typeof fetchUserResourceFn === 'function') {
      const candidateRows = await sql`${buildFolderFiveSurfaceCreatorHandlesSql(sql, {
        workspaceId: folderWid,
        folderId: fid,
        keywordId: kid,
        excludeExistingProfiles: true
      })} ORDER BY username ASC;`;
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

    const customLabel = `SERP Auto • ${folder.name || 'Folder ' + fid}`;
    const linked = await runInTx(sql, async (tx) => {
      const candidateRows = await tx`${buildFolderFiveSurfaceCreatorHandlesSql(tx, {
        workspaceId: folderWid,
        folderId: fid,
        keywordId: kid,
        excludedHandles: probeBlockedHandles
      })} ORDER BY username ASC;`;
      const candidateUsernames = (Array.isArray(candidateRows) ? candidateRows : [])
        .map((r) => String(r?.username || '').trim().toLowerCase())
        .filter(Boolean);
      if (candidateUsernames.length > 0) {
        await lockCreatorDismissalTx(tx, folderWid, candidateUsernames);
      }

      const notRemoved404Sql = creatorNotRemoved404StatusSql(tx, 'cp');
      const isPersonalCpSql = creatorIsPersonalSql(tx, { cpAlias: 'cp' });
      const notDismissedAtpSql = buildFolderNotDismissedCreatorSql(tx, {
        workspaceId: folderWid,
        folderId: fid,
        usernameExpr: 'atp.username',
        alias: 'wdc_atp'
      });
      return await tx`
        WITH raw_ranked_creators AS (${buildFolderFiveSurfaceCreatorHandlesSql(tx, {
          workspaceId: folderWid,
          folderId: fid,
          keywordId: kid,
          excludedHandles: probeBlockedHandles
        })}),
        ranked_creators AS (
          SELECT rrc.username
          FROM raw_ranked_creators rrc
          WHERE rrc.username = ANY(${candidateUsernames}::text[])
        ),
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
        WHERE ${notDismissedAtpSql}
        ORDER BY atp.username ASC
        ON CONFLICT (folder_id, competitor_id) DO NOTHING
        RETURNING id;
      `;
    });
    if (Array.isArray(linked) && linked.length > 0) invalidateFolderCache(fid, folderWid);
    totalDiscovered += (linked ? linked.length : 0);
  }
  return { discovered: totalDiscovered };
}

/**
 * Set-based Stage 2 Consolidate creator auto-linker delegating 1:1 to the unified 5-surface x 4-col
 * forward SSOT (`linkEligibleCampaignCreatorsToFoldersSql`).
 */
export async function linkEligibleSerpCreatorsToFoldersSql(sql, { workspaceId = null, folderId = null, keywordIds = null, dryRun = false } = {}) {
  return await linkEligibleCampaignCreatorsToFoldersSql(sql, { workspaceId, folderId, keywordIds, dryRun });
}
