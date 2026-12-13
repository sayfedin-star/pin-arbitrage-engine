/**
 * src/modules/keywords/folders-creators-discovery.mjs
 *
 * Extracted Campaign Folder Creator Discovery & Post-SERP Auto-Discovery (`< 175 LOC`).
 * Re-exported via `folders-creators.mjs` and `folders-crud.mjs`.
 */

import { decodeHtmlEntities, isValidCreatorHandle, SQL_BLOCKED_CREATOR_HANDLES } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { fetchUserResource } from '../../core/pinterest/creators.mjs';
import { Semaphore } from '../../utils.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { sanitizeStoredCeilingDelta } from '../creators/competitors-crud.mjs';
import { normalizeFolderMetadata } from './folders-crossover-helpers.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, getWorkspaceSettings, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { getWorkspaceDismissedCreatorHandles } from '../workspaces/entity-lifecycle.mjs';
import { resolveEffectiveAutoTrackSerpCreators, workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import {
  CREATOR_NON_BUSINESS_CACHE_KIND,
  classifyFetchedCreatorProfile,
  creatorNotRemoved404Sql,
  upsertCreatorNonBusinessCacheBatch
} from '../fanout/creator-metrics-due-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { isAliveFolderCreatorRow } from './folders-crud-helpers.mjs';

const EMPTY_TOTALS = { total_linked: 0, total_discovered: 0, total_creators: 0, combined_audience: 0, combined_impressions: 0, combined_pins: 0, avg_pinning_cadence: 0 };
const BLOCKED_CREATOR_HANDLES = [...SQL_BLOCKED_CREATOR_HANDLES];

export async function listFolderCreatorsWithDiscovery(sql, folderId, { vaultScope = 'high_signal', workspaceId = null, verifiedFolder: preVerifiedFolder = null } = {}) {
  const fid = Number(folderId);
  if (!fid) return { linked_creators: [], discovered_creators: [], all_creators: [], auto_discovered: [], auto_discover_creators: true, vault_scope: vaultScope, totals: { ...EMPTY_TOTALS } };
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const verifiedFolder = await resolveVerifiedFolder(sql, fid, wid, preVerifiedFolder);

  const discAnchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'folder_pin_ids',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const discVelLatSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump_v.pin_id',
    umpAlias: 'ump_v',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  const rows = await sql`
    WITH all_folder_pins AS MATERIALIZED (
      SELECT kfi.folder_id, ksp.keyword_id, ksp.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username,
        ump.save_count, COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank) AS current_rank, ksp.is_displaced
      FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) !~ '^(preview_|__system_)'
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${BLOCKED_CREATOR_HANDLES}::text[]))
      UNION ALL
      SELECT ctp.folder_id, NULL::int AS keyword_id, ctp.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username,
        ump.save_count, NULL::int AS current_rank, FALSE AS is_displaced
      FROM campaign_tracked_pins ctp JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) !~ '^(preview_|__system_)'
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${BLOCKED_CREATOR_HANDLES}::text[]))
    ),
    folder_pin_ids AS (
      SELECT DISTINCT pin_id FROM all_folder_pins
    ),
    ${discAnchorsCteSql},
    folder_pin_velocities AS (
      SELECT fpi.pin_id, ws_vel.daily_save_velocity
      FROM folder_pin_ids fpi
      JOIN universal_master_pins ump_v ON ump_v.pin_id = fpi.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fpi.pin_id
      ${discVelLatSql}
    ),
    aggregated_creators AS (
      SELECT afp.clean_username, COUNT(DISTINCT afp.pin_id)::int AS pin_count, COUNT(DISTINCT afp.pin_id) FILTER (WHERE NOT afp.is_displaced)::int AS active_pin_count,
        COUNT(DISTINCT afp.pin_id) FILTER (WHERE afp.is_displaced)::int AS vault_pin_count, MAX(afp.save_count)::bigint AS top_pin_saves,
        MAX(COALESCE(fpv.daily_save_velocity, 0))::numeric AS max_velocity, MIN(afp.current_rank)::int AS min_rank,
        BOOL_OR(NOT afp.is_displaced) AS has_active_pins, BOOL_OR(afp.is_displaced) AS has_vault_pins
      FROM all_folder_pins afp
      LEFT JOIN folder_pin_velocities fpv ON fpv.pin_id = afp.pin_id
      GROUP BY afp.clean_username
    ),
    folder_creators_serp AS (
      SELECT * FROM aggregated_creators WHERE ${vaultScope === 'all'} = TRUE OR has_active_pins = TRUE OR pin_count >= 2 OR top_pin_saves >= 5 OR min_rank <= 50
    )
    SELECT COALESCE(cp.id::text, 'serp_' || fcs.clean_username) AS id, cp.id AS competitor_id, fcs.clean_username AS username,
      fcs.pin_count, fcs.active_pin_count, fcs.vault_pin_count, fcs.has_active_pins, fcs.has_vault_pins, fcs.top_pin_saves, fcs.max_velocity,
      cp.display_name, cp.avatar_url, cp.website_url, COALESCE(cp.monthly_reach, 0)::bigint AS monthly_reach, COALESCE(cp.profile_views, 0)::bigint AS profile_views,
      COALESCE(cp.total_pins, 0)::int AS total_pins, COALESCE(cp.total_boards, 0)::int AS total_boards, cp.follower_count, cp.activity_status, cp.last_synced_at,
      COALESCE(fci.tracking_mode, 'metrics_only') AS tracking_mode, COALESCE(fci.custom_label, '') AS custom_label,
      COALESCE(fci.source, CASE WHEN ww.id IS NOT NULL THEN 'watchlist' ELSE 'discovered' END) AS discovery_source,
      (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode, COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
      COALESCE(cp.delta_reach_24h, 0)::bigint AS delta_reach_24h, COALESCE(cp.reach_delta_7d, 0)::bigint AS reach_delta_7d, COALESCE(cp.delta_views_24h, 0)::bigint AS delta_views_24h,
      COALESCE(cp.views_delta_7d, 0)::bigint AS views_delta_7d, COALESCE(cp.delta_pins_24h, 0)::int AS delta_pins_24h, COALESCE(cp.delta_boards_24h, 0)::int AS delta_boards_24h,
      COALESCE(cp.pins_delta_7d, 0)::int AS pins_delta_7d, COALESCE(cp.boards_delta_7d, 0)::int AS boards_delta_7d, (fci.id IS NOT NULL) AS is_linked, (fci.id IS NOT NULL) AS is_tracked, (fci.id IS NULL) AS auto_discovered
    FROM folder_creators_serp fcs
    LEFT JOIN competitor_profiles cp
      ON LOWER(cp.username) = fcs.clean_username
     AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
    LEFT JOIN folder_competitor_items fci ON fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.competitor_id = cp.id AND fci.is_active = TRUE
    LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = fcs.clean_username
    WHERE cp.id IS NULL
       OR cp.last_synced_at IS NULL
       OR COALESCE(cp.activity_status, '') = 'removed_404'
       OR (
         (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
         AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
       )
    ORDER BY (fci.id IS NOT NULL) DESC, fcs.pin_count DESC, COALESCE(cp.monthly_reach, 0) DESC;
  `;

  const linkedItems = await sql`
    WITH all_folder_pins AS MATERIALIZED (
      SELECT ksp.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username, ump.save_count, ksp.is_displaced
      FROM keyword_folder_items kfi JOIN keyword_serp_positions ksp ON ksp.workspace_id = ${wid} AND ksp.keyword_id = kfi.keyword_id JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid} AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id) AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
      UNION ALL
      SELECT ctp.pin_id, LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS clean_username, ump.save_count, FALSE AS is_displaced
      FROM campaign_tracked_pins ctp JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
    ),
    folder_pin_ids AS (
      SELECT DISTINCT pin_id FROM all_folder_pins
    ),
    ${discAnchorsCteSql},
    folder_pin_velocities AS (
      SELECT fpi.pin_id, ws_vel.daily_save_velocity
      FROM folder_pin_ids fpi
      JOIN universal_master_pins ump_v ON ump_v.pin_id = fpi.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = fpi.pin_id
      ${discVelLatSql}
    ),
    aggregated_creators AS (
      SELECT afp.clean_username, COUNT(DISTINCT afp.pin_id)::int AS pin_count, COUNT(DISTINCT afp.pin_id) FILTER (WHERE NOT afp.is_displaced)::int AS active_pin_count,
        COUNT(DISTINCT afp.pin_id) FILTER (WHERE afp.is_displaced)::int AS vault_pin_count, COALESCE(MAX(afp.save_count), 0)::bigint AS top_pin_saves,
        COALESCE(MAX(COALESCE(fpv.daily_save_velocity, 0)), 0)::numeric AS max_velocity, COALESCE(BOOL_OR(NOT afp.is_displaced), FALSE) AS has_active_pins, COALESCE(BOOL_OR(afp.is_displaced), FALSE) AS has_vault_pins
      FROM all_folder_pins afp
      LEFT JOIN folder_pin_velocities fpv ON fpv.pin_id = afp.pin_id
      GROUP BY afp.clean_username
    )
    SELECT cp.id::text AS id, cp.id AS competitor_id, LOWER(cp.username) AS username,
      COALESCE(ac.pin_count, 0)::int AS pin_count, COALESCE(ac.active_pin_count, 0)::int AS active_pin_count, COALESCE(ac.vault_pin_count, 0)::int AS vault_pin_count,
      COALESCE(ac.has_active_pins, FALSE) AS has_active_pins, COALESCE(ac.has_vault_pins, FALSE) AS has_vault_pins, COALESCE(ac.top_pin_saves, 0)::bigint AS top_pin_saves,
      COALESCE(ac.max_velocity, 0)::numeric AS max_velocity, cp.display_name, cp.avatar_url, cp.website_url, COALESCE(cp.monthly_reach, 0)::bigint AS monthly_reach, COALESCE(cp.profile_views, 0)::bigint AS profile_views,
      COALESCE(cp.total_pins, 0)::int AS total_pins, COALESCE(cp.total_boards, 0)::int AS total_boards, cp.follower_count, cp.activity_status, cp.last_synced_at,
      COALESCE(fci.tracking_mode, 'metrics_only') AS tracking_mode, COALESCE(fci.custom_label, '') AS custom_label, COALESCE(fci.source, 'manual') AS discovery_source,
      (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode, COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
      COALESCE(cp.delta_reach_24h, 0)::bigint AS delta_reach_24h, COALESCE(cp.reach_delta_7d, 0)::bigint AS reach_delta_7d, COALESCE(cp.delta_views_24h, 0)::bigint AS delta_views_24h,
      COALESCE(cp.views_delta_7d, 0)::bigint AS views_delta_7d, COALESCE(cp.delta_pins_24h, 0)::int AS delta_pins_24h, COALESCE(cp.delta_boards_24h, 0)::int AS delta_boards_24h,
      COALESCE(cp.pins_delta_7d, 0)::int AS pins_delta_7d, COALESCE(cp.boards_delta_7d, 0)::int AS boards_delta_7d, TRUE AS is_linked, TRUE AS is_tracked, FALSE AS auto_discovered
    FROM folder_competitor_items fci JOIN competitor_profiles cp ON cp.id = fci.competitor_id
    LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username)
    LEFT JOIN aggregated_creators ac ON ac.clean_username = LOWER(cp.username)
    WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid}
      AND fci.is_active = TRUE
      AND (
        cp.last_synced_at IS NULL
        OR COALESCE(cp.activity_status, '') = 'removed_404'
        OR (
          (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
          AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
        )
      );
  `;

  const existingUsernames = new Set((rows || []).map((r) => (r.username || '').toLowerCase()));
  const filteredRows = [...(rows || []), ...(linkedItems || []).filter((r) => !existingUsernames.has((r.username || '').toLowerCase()))]
    .filter((r) => isValidCreatorHandle(r?.username) && (
      String(r?.activity_status || '').toLowerCase() === 'removed_404' ||
      (r && r.competitor_id == null && r.last_synced_at == null) ||
      isAliveFolderCreatorRow(r)
    ));
  const candidateDomains = Array.from(new Set(
    filteredRows.map((r) => normalizeExternalDomain(sanitizeDestinationUrl(r.website_url) || '')).filter(Boolean)
  ));
  const dossierDomainSet = candidateDomains.length > 0
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
    : new Set();
  const allRows = filteredRows.map((r) => {
    const [monthlyReach, profileViews, pinsDelta7d, deltaPins24h] = [Number(r.monthly_reach || 0), Number(r.profile_views || 0), Number(r.pins_delta_7d || 0), Number(r.delta_pins_24h || 0)];
    const safeWebsite = sanitizeDestinationUrl(r.website_url) || null;
    const normDom = normalizeExternalDomain(safeWebsite || '');
    return {
      ...r, website_url: safeWebsite, has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
      avatar_url: sanitizeHttpUrl(r.avatar_url) || null, display_name: r.display_name ? decodeHtmlEntities(String(r.display_name)) : r.username,
      is_watchlisted: Boolean(r.is_watchlisted),
      watchlist_id: r.watchlist_id != null ? Number(r.watchlist_id) : null,
      watchlist_sweep_mode: r.watchlist_sweep_mode || null,
      watchlist_is_paused: Boolean(r.watchlist_is_paused),
      pin_count: Number(r.pin_count || 0), active_pin_count: Number(r.active_pin_count || 0), vault_pin_count: Number(r.vault_pin_count || 0),
      has_active_pins: Boolean(r.has_active_pins), has_vault_pins: Boolean(r.has_vault_pins), top_pin_saves: Number(r.top_pin_saves || 0),
      follower_count: Number(r.follower_count || 0), monthly_reach: monthlyReach, profile_views: profileViews, total_pins: Number(r.total_pins || 0), total_boards: Number(r.total_boards || 0),
      delta_reach_24h: sanitizeStoredCeilingDelta(monthlyReach, r.delta_reach_24h), reach_delta_7d: sanitizeStoredCeilingDelta(monthlyReach, r.reach_delta_7d),
      delta_views_24h: sanitizeStoredCeilingDelta(profileViews, r.delta_views_24h), views_delta_7d: sanitizeStoredCeilingDelta(profileViews, r.views_delta_7d),
      delta_pins_24h: deltaPins24h, pins_delta_7d: pinsDelta7d, delta_boards_24h: Number(r.delta_boards_24h || 0), boards_delta_7d: Number(r.boards_delta_7d || 0),
      pins_per_day: pinsDelta7d > 0 ? Number((pinsDelta7d / 7).toFixed(1)) : (deltaPins24h > 0 ? Number(deltaPins24h.toFixed(1)) : null)
    };
  });

  const linked = allRows.filter((r) => r.is_linked);
  const discovered = allRows.filter((r) => !r.is_linked);
  const nonAgg = allRows.filter((r) => Number(r.total_pins || 0) < 1_000_000);
  const cadenceRows = nonAgg.filter((r) => r.pins_per_day !== null && r.pins_per_day > 0);
  const sum = (arr, k) => arr.reduce((s, r) => s + Number(r[k] || 0), 0);
  const deltaReach = sum(allRows, 'delta_reach_24h');
  return {
    linked_creators: linked, discovered_creators: discovered, all_creators: allRows, auto_discovered: discovered,
    auto_discover_creators: normalizeFolderMetadata(verifiedFolder?.metadata).auto_discover_creators !== false, vault_scope: vaultScope,
    totals: {
      total_linked: linked.length, total_discovered: discovered.length, total_creators: allRows.length,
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
    WHERE kfi.keyword_id = ${kid}
      AND kfi.is_active = TRUE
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
    if (!wsSettingsCache.has(folderWid)) {
      wsSettingsCache.set(folderWid, await getWorkspaceSettings(sql, folderWid));
    }
    const autoTrackEnabled = resolveEffectiveAutoTrackSerpCreators(folder, wsSettingsCache.get(folderWid));
    if (!autoTrackEnabled || meta.auto_discover_creators === false || meta.pause_competitors === true || meta.block_fleet === true || meta.block_gha_fleet === true || ['paused', 'archived'].includes(String(meta.status || '').toLowerCase())) continue;

    if (!wsDismissedCache.has(folderWid)) {
      wsDismissedCache.set(folderWid, await getWorkspaceDismissedCreatorHandles(sql, folderWid));
    }
    const dismissedHandles = wsDismissedCache.get(folderWid) || [];
    const baseExcluded = Array.from(new Set([...BLOCKED_CREATOR_HANDLES, ...dismissedHandles]));
    const probeBlockedHandles = [];

    if (probeNewCreators && typeof fetchUserResourceFn === 'function') {
      const candidateRows = await sql`
        SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username
        FROM keyword_serp_positions ksp
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.workspace_id = ${folderWid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced IS FALSE
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${folderWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) !~ '^(preview_|__system_)'
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
          AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${baseExcluded}::text[]))
          AND NOT EXISTS (
            SELECT 1 FROM competitor_profiles cp_ex
            WHERE LOWER(cp_ex.username) = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
          )
          AND NOT EXISTS (
            SELECT 1 FROM trends_cache tc_nb
            WHERE tc_nb.cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
              AND tc_nb.country = 'GL'
              AND tc_nb.filter_key = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
              AND tc_nb.expires_at > NOW()
          )
        ORDER BY username ASC;
      `;
      const newHandles = (Array.isArray(candidateRows) ? candidateRows : [])
        .map((r) => String(r?.username || '').trim().toLowerCase())
        .filter((h) => h && isValidCreatorHandle(h));
      const cacheToWrite = [];
      const sem = new Semaphore(4);
      await Promise.all(newHandles.map((handle) => sem.run(async () => {
        let outcome = probedOutcomeByHandle.get(handle);
        if (!outcome) {
          try {
            const res = await fetchUserResourceFn(handle, '');
            outcome = classifyFetchedCreatorProfile(res, handle);
          } catch (_) {
            outcome = { handle, classification: 'transient_error', eligible: false, shouldCache30d: false };
          }
          probedOutcomeByHandle.set(handle, outcome);
        }
        if (!outcome.eligible) {
          probeBlockedHandles.push(handle);
          if (outcome.shouldCache30d) cacheToWrite.push(outcome);
        }
      })));
      if (cacheToWrite.length > 0) {
        await upsertCreatorNonBusinessCacheBatch(sql, cacheToWrite);
      }
    }

    const excludedHandles = Array.from(new Set([...baseExcluded, ...probeBlockedHandles]));
    const customLabel = `SERP Auto • ${folder.name || 'Folder ' + fid}`;
    const notRemoved404Sql = creatorNotRemoved404Sql(sql, 'cp');
    const linked = await sql`
      WITH ranked_creators AS (
        SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username
        FROM keyword_serp_positions ksp JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE ksp.workspace_id = ${folderWid} AND ksp.keyword_id = ${kid} AND ksp.is_displaced IS FALSE
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${folderWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) !~ '^(preview_|__system_)'
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) ~ '^[a-z0-9][a-z0-9._-]{1,49}$'
          AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${excludedHandles}::text[]))
          AND NOT EXISTS (
            SELECT 1 FROM trends_cache tc_nb
            WHERE tc_nb.cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
              AND tc_nb.country = 'GL'
              AND tc_nb.filter_key = LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))
              AND tc_nb.expires_at > NOW()
          )
      ),
      ensured_profiles AS (
        INSERT INTO competitor_profiles (username, display_name, created_at, updated_at)
        SELECT rc.username, rc.username, NOW(), NOW()
        FROM ranked_creators rc
        WHERE NOT EXISTS (
          SELECT 1 FROM competitor_profiles cp_ex
          WHERE LOWER(cp_ex.username) = rc.username
        )
        ORDER BY rc.username ASC
        ON CONFLICT DO NOTHING
        RETURNING id, username
      ),
      alive_target_profiles AS (
        SELECT ep.id, ep.username
        FROM ensured_profiles ep
        UNION
        SELECT cp.id, cp.username
        FROM competitor_profiles cp
        JOIN ranked_creators rc ON LOWER(cp.username) = rc.username
        WHERE ${notRemoved404Sql}
          AND (
            cp.last_synced_at IS NULL
            OR (
              (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
              AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          )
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
