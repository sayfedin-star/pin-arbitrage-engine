/**
 * Watchlist Campaign Association Loader & Item Formatter (`src/modules/workspaces/watchlist-formatter.mjs`)
 *
 * Extracted from `watchlist-service.mjs` (`< 460 LOC` discipline):
 * - Populates `campaigns[]` accurately for ALL 3 entity types (`pin`, `creator`, `domain`)
 * - Emits canonical `sweep_mode` & `creator_tracking_mode`, Zero-DDL `#tags`,
 *   creator <-> active-workspace watched domain bridge links, and Activity recency metadata
 * - Preserves authentic uncapped creator metrics (`> 10,000,001`) while suppressing exact `10,000,001` deltas
 */

import { toNullableNumber as parseOptionalNum } from '../../lib/validators.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { normalizeRollupVelocity } from '../domains/domain-velocity-sentinel.mjs';
import { normalizeWatchlistSweepMode } from './context.mjs';
import {
  parseJsonMetaObj,
  extractHashtagsFromNotes,
  computeCreatorActivityMeta,
  resolveLinkedWatchedDomains
} from './watchlist-helpers.mjs';

function parseValidIsoTimestamp(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  const s = String(raw).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function appendCampaign(map, key, entry) {
  if (!key || !entry || !Number.isInteger(entry.folder_id) || entry.folder_id <= 0) return;
  if (!map.has(key)) map.set(key, []);
  const arr = map.get(key);
  if (!arr.some((c) => c.folder_id === entry.folder_id)) {
    arr.push(entry);
  }
}

export async function queryWatchlistCampaignMaps(sql, wid, rawRows = []) {
  const campaignsByPin = new Map();
  const campaignsByCreator = new Map();
  const campaignsByDomain = new Map();

  const pinIds = [];
  const creatorKeys = [];
  const domainKeys = [];
  const originFolderIds = new Set();

  for (const r of rawRows) {
    const et = String(r?.entity_type || '').toLowerCase();
    const ek = String(r?.entity_key || '').trim();
    if (!ek) continue;
    if (et === 'pin') pinIds.push(ek);
    else if (et === 'creator') creatorKeys.push(ek.toLowerCase());
    else if (et === 'domain') domainKeys.push(ek.toLowerCase());
    const fid = Number(r?.added_from_folder_id);
    if (Number.isInteger(fid) && fid > 0) originFolderIds.add(fid);
  }

  const uniqPins = Array.from(new Set(pinIds));
  const uniqCreators = Array.from(new Set(creatorKeys));
  const uniqDomains = Array.from(new Set(domainKeys));
  const uniqOriginFolders = Array.from(originFolderIds);

  const [pinCampRows, creatorCampRows, domainCampRows, originFolderRows] = await Promise.all([
    uniqPins.length > 0
      ? sql`
          WITH combined AS (
            SELECT ctp.pin_id, kf.id AS folder_id, kf.name AS folder_name, kf.color AS folder_color, ctp.source_type, 0 AS priority
            FROM campaign_tracked_pins ctp
            JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
            WHERE ctp.pin_id = ANY(${uniqPins}::text[])
              AND ctp.is_active = TRUE
              AND ctp.workspace_id = ${wid}
            UNION ALL
            SELECT wnp.pin_id, kf.id AS folder_id, kf.name AS folder_name, kf.color AS folder_color, 'newborn'::text AS source_type, 1 AS priority
            FROM workspace_newborn_pins wnp
            JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
            WHERE wnp.workspace_id = ${wid}
              AND wnp.pin_id = ANY(${uniqPins}::text[])
              AND wnp.folder_id IS NOT NULL
              AND wnp.stage <> 'discarded'
            UNION ALL
            SELECT
              ksp.pin_id, kf.id AS folder_id, kf.name AS folder_name, kf.color AS folder_color,
              CASE
                WHEN BOOL_OR(ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1)))
                  THEN 'serp'
                ELSE 'vault'
              END AS source_type,
              3 AS priority
            FROM keyword_serp_positions ksp
            JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
            JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
            WHERE ksp.workspace_id = ${wid}
              AND ksp.pin_id = ANY(${uniqPins}::text[])
              AND ((ksp.is_displaced = FALSE AND ((ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1) OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1))) OR ksp.is_displaced = TRUE)
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip
                WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
              )
            GROUP BY ksp.pin_id, kf.id, kf.name, kf.color
          )
          SELECT DISTINCT ON (pin_id, folder_id) pin_id, folder_id, folder_name, folder_color, source_type
          FROM combined
          ORDER BY pin_id ASC, folder_id ASC, priority ASC;
        `
      : Promise.resolve([]),
    uniqCreators.length > 0
      ? sql`
          SELECT DISTINCT
            LOWER(LTRIM(BTRIM(cp.username), '@')) AS creator_key,
            kf.id AS folder_id,
            kf.name AS folder_name,
            kf.color AS folder_color,
            COALESCE(NULLIF(BTRIM(fci.source), ''), 'campaign') AS source_type
          FROM folder_competitor_items fci
          JOIN competitor_profiles cp ON cp.id = fci.competitor_id
          JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
          WHERE fci.workspace_id = ${wid}
            AND fci.is_active = TRUE
            AND LOWER(LTRIM(BTRIM(cp.username), '@')) = ANY(${uniqCreators}::text[])
          ORDER BY creator_key ASC, kf.id ASC;
        `
      : Promise.resolve([]),
    uniqDomains.length > 0
      ? sql`
          SELECT DISTINCT
            REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain_key,
            kf.id AS folder_id,
            kf.name AS folder_name,
            kf.color AS folder_color,
            'pinned'::text AS source_type
          FROM folder_pinned_domains fpd
          JOIN keyword_folders kf ON kf.id = fpd.folder_id AND kf.workspace_id = fpd.workspace_id
          WHERE fpd.workspace_id = ${wid}
            AND REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') = ANY(${uniqDomains}::text[])
          ORDER BY domain_key ASC, kf.id ASC;
        `
      : Promise.resolve([]),
    uniqOriginFolders.length > 0
      ? sql`
          SELECT id AS folder_id, name AS folder_name, color AS folder_color
          FROM keyword_folders
          WHERE workspace_id = ${wid}
            AND id = ANY(${uniqOriginFolders}::int[]);
        `
      : Promise.resolve([])
  ]);

  const folderById = new Map();
  for (const fr of (Array.isArray(originFolderRows) ? originFolderRows : [])) {
    const fid = Number(fr?.folder_id);
    if (Number.isInteger(fid) && fid > 0) {
      folderById.set(fid, {
        folder_id: fid,
        folder_name: fr.folder_name ? decodeHtmlEntities(String(fr.folder_name)) : `Campaign #${fid}`,
        folder_color: fr.folder_color || null,
        source_type: 'watchlist_origin'
      });
    }
  }

  for (const cr of (Array.isArray(pinCampRows) ? pinCampRows : [])) {
    const pid = String(cr.pin_id || '').trim();
    const fid = Number(cr.folder_id);
    appendCampaign(campaignsByPin, pid, {
      folder_id: fid,
      folder_name: cr.folder_name ? decodeHtmlEntities(String(cr.folder_name)) : `Campaign #${fid}`,
      folder_color: cr.folder_color || null,
      source_type: String(cr.source_type || 'tracked').trim().toLowerCase()
    });
  }

  for (const cr of (Array.isArray(creatorCampRows) ? creatorCampRows : [])) {
    const ck = String(cr.creator_key || '').trim().toLowerCase();
    const fid = Number(cr.folder_id);
    appendCampaign(campaignsByCreator, ck, {
      folder_id: fid,
      folder_name: cr.folder_name ? decodeHtmlEntities(String(cr.folder_name)) : `Campaign #${fid}`,
      folder_color: cr.folder_color || null,
      source_type: String(cr.source_type || 'campaign').trim().toLowerCase()
    });
  }

  for (const dr of (Array.isArray(domainCampRows) ? domainCampRows : [])) {
    const dk = String(dr.domain_key || '').trim().toLowerCase();
    const fid = Number(dr.folder_id);
    appendCampaign(campaignsByDomain, dk, {
      folder_id: fid,
      folder_name: dr.folder_name ? decodeHtmlEntities(String(dr.folder_name)) : `Campaign #${fid}`,
      folder_color: dr.folder_color || null,
      source_type: String(dr.source_type || 'pinned').trim().toLowerCase()
    });
  }

  for (const r of rawRows) {
    const fid = Number(r?.added_from_folder_id);
    const originFolder = Number.isInteger(fid) && fid > 0 ? folderById.get(fid) : null;
    if (!originFolder) continue;
    const et = String(r?.entity_type || '').toLowerCase();
    const ek = String(r?.entity_key || '').trim();
    if (et === 'pin') appendCampaign(campaignsByPin, ek, originFolder);
    else if (et === 'creator') appendCampaign(campaignsByCreator, ek.toLowerCase(), originFolder);
    else if (et === 'domain') appendCampaign(campaignsByDomain, ek.toLowerCase(), originFolder);
  }

  return { campaignsByPin, campaignsByCreator, campaignsByDomain };
}

export function formatWatchlistMutationRow(item, wid, fallbackMode = 'metrics_only') {
  if (!item) return null;
  const entityType = String(item.entity_type || '').toLowerCase();
  const isCreator = entityType === 'creator';
  const isPin = entityType === 'pin';
  const sweepMode = isCreator
    ? normalizeWatchlistSweepMode(item.sweep_mode ?? item.creator_tracking_mode ?? fallbackMode)
    : null;
  const isPaused = Boolean(item.is_paused);
  const decodedNotes = typeof item.notes === 'string' ? decodeHtmlEntities(item.notes) : '';
  return {
    id: Number(item.id),
    workspace_id: Number(item.workspace_id || wid),
    entity_type: entityType,
    entity_key: item.entity_key,
    sweep_mode: sweepMode,
    creator_tracking_mode: sweepMode,
    is_paused: isPaused,
    notes: decodedNotes,
    tags: extractHashtagsFromNotes(decodedNotes),
    added_from_folder_id: item.added_from_folder_id != null ? Number(item.added_from_folder_id) : null,
    ...(item.metadata !== undefined ? { metadata: item.metadata != null ? sanitizeWireMetadata(item.metadata) : null } : {}),
    last_swept_at: (isCreator || isPin) ? (item.last_swept_at || null) : null,
    next_sweep_at: isCreator ? (item.next_sweep_at || null) : null,
    is_active: !isPaused,
    added_at: item.created_at || null,
    created_at: item.created_at || null,
    updated_at: item.updated_at || null
  };
}

export function formatWatchlistListItem(
  r,
  wid,
  { campaignsByPin, campaignsByCreator, campaignsByDomain },
  { watchedDomainSet = null, wsOwnerDomainsByCreator = null, pinnedDomainsByCreator = null, activityByCreator = null } = {}
) {
  const entityType = String(r.entity_type || '').toLowerCase();
  const entityKey = String(r.entity_key || '').trim();
  const isCreator = entityType === 'creator';
  const isDomain = entityType === 'domain';
  const isPin = entityType === 'pin';

  const sweepMode = isCreator
    ? normalizeWatchlistSweepMode(r.sweep_mode ?? r.creator_tracking_mode)
    : null;
  const isPaused = Boolean(r.is_paused);
  const decodedNotes = typeof r.notes === 'string' ? decodeHtmlEntities(r.notes) : '';

  const campaigns = isPin
    ? (campaignsByPin.get(entityKey) || [])
    : (isCreator
      ? (campaignsByCreator.get(entityKey.toLowerCase()) || [])
      : (campaignsByDomain.get(entityKey.toLowerCase()) || []));

  const base = {
    id: Number(r.id),
    workspace_id: Number(r.workspace_id || wid),
    entity_type: entityType,
    entity_key: entityKey,
    sweep_mode: sweepMode,
    creator_tracking_mode: sweepMode,
    is_paused: isPaused,
    is_active: !isPaused,
    notes: decodedNotes,
    tags: extractHashtagsFromNotes(decodedNotes),
    added_from_folder_id: r.added_from_folder_id != null ? Number(r.added_from_folder_id) : null,
    ...(r.metadata !== undefined ? { metadata: r.metadata != null ? sanitizeWireMetadata(r.metadata) : null } : {}),
    added_at: r.created_at || null,
    created_at: r.created_at || null,
    updated_at: r.updated_at || null,
    campaigns
  };

  if (isCreator) {
    const keyLower = entityKey.toLowerCase();
    const decodedCreatorName = r.creator_display_name ? decodeHtmlEntities(r.creator_display_name) : null;
    const cleanCreatorAvatar = r.creator_avatar_url
      ? (sanitizeHttpUrl(String(r.creator_avatar_url), { allowRelative: false }) || null)
      : null;
    const cleanCreatorWebsite = r.creator_website_url
      ? (sanitizeHttpUrl(String(r.creator_website_url), { allowRelative: false }) || null)
      : null;
    const creatorMeta = parseJsonMetaObj(r.creator_metadata);
    const creatorMonthlyReach = parseOptionalNum(r.creator_monthly_reach);
    const creatorProfileViews = parseOptionalNum(r.creator_profile_views);
    const rawDeltaReach = parseOptionalNum(r.creator_delta_reach_24h);
    const rawDeltaViews = parseOptionalNum(r.creator_delta_views_24h);
    const rawReach7d = parseOptionalNum(r.creator_reach_delta_7d);
    const rawViews7d = parseOptionalNum(r.creator_views_delta_7d);
    const bridge = resolveLinkedWatchedDomains({
      username: keyLower,
      websiteUrl: cleanCreatorWebsite || '',
      metadata: creatorMeta,
      wsOwnerDomains: wsOwnerDomainsByCreator?.[keyLower] || [],
      pinnedDomains: pinnedDomainsByCreator?.get(keyLower) || [],
      watchedDomainSet: watchedDomainSet || new Set()
    });
    const actEntry = activityByCreator?.get(keyLower) || null;
    const activity = computeCreatorActivityMeta(
      actEntry?.ts ?? creatorMeta.last_pin_save_time ?? null,
      { source: actEntry?.source ?? (creatorMeta.last_pin_save_time ? 'metadata' : null) }
    );
    const rawProfileStatusCol = r.creator_profile_status != null ? String(r.creator_profile_status).trim().toLowerCase() : '';
    const hasIndexedProfileStatus = rawProfileStatusCol === 'active' || rawProfileStatusCol === 'personal' || rawProfileStatusCol === 'removed_404';
    const legacyMetaStatus = String(creatorMeta.profile_status || '').trim().toLowerCase();
    const rawActStatus = r.creator_activity_status ? String(r.creator_activity_status).trim() : null;
    const isRemoved404 = hasIndexedProfileStatus
      ? (rawProfileStatusCol === 'removed_404' || String(rawActStatus || '').toLowerCase() === 'removed_404')
      : (String(rawActStatus || '').toLowerCase() === 'removed_404' || ['removed_404', 'not_found', 'gone'].includes(legacyMetaStatus));
    const creatorProfileStatus = isRemoved404
      ? 'removed_404'
      : (rawProfileStatusCol === 'personal' ? 'personal' : (rawProfileStatusCol || (r.competitor_id != null ? 'active' : null)));
    const creatorDeletedAt = isRemoved404
      ? parseValidIsoTimestamp(r.creator_deleted_at || creatorMeta.removed_at || creatorMeta.unavailable_since || null)
      : parseValidIsoTimestamp(r.creator_deleted_at || null);

    return {
      ...base,
      last_swept_at: r.last_swept_at || null,
      next_sweep_at: r.next_sweep_at || null,
      competitor_id: r.competitor_id != null ? Number(r.competitor_id) : null,
      creator_display_name: decodedCreatorName,
      creator_avatar_url: cleanCreatorAvatar,
      creator_website_url: cleanCreatorWebsite,
      creator_verified_domain: bridge.verifiedDomain,
      creator_verified_domains: bridge.verifiedDomains,
      linked_watched_domains: bridge.linkedWatchedDomains,
      linked_watched_domain: bridge.linkedWatchedDomain,
      creator_monthly_reach: creatorMonthlyReach,
      creator_profile_views: creatorProfileViews,
      creator_total_pins: parseOptionalNum(r.creator_total_pins),
      creator_total_boards: parseOptionalNum(r.creator_total_boards),
      creator_follower_count: parseOptionalNum(r.creator_follower_count),
      creator_delta_reach_24h: isRemoved404 ? null : (rawDeltaReach !== null ? sanitizeStoredCeilingDelta(creatorMonthlyReach, rawDeltaReach) : null),
      creator_delta_views_24h: isRemoved404 ? null : (rawDeltaViews !== null ? sanitizeStoredCeilingDelta(creatorProfileViews, rawDeltaViews) : null),
      creator_reach_delta_7d: isRemoved404 ? null : (rawReach7d !== null ? sanitizeStoredCeilingDelta(creatorMonthlyReach, rawReach7d) : null),
      creator_views_delta_7d: isRemoved404 ? null : (rawViews7d !== null ? sanitizeStoredCeilingDelta(creatorProfileViews, rawViews7d) : null),
      creator_delta_pins_24h: isRemoved404 ? null : parseOptionalNum(r.creator_delta_pins_24h),
      creator_delta_boards_24h: isRemoved404 ? null : parseOptionalNum(r.creator_delta_boards_24h),
      creator_last_pin_at: activity.last_pin_at,
      creator_last_pin_source: activity.source,
      creator_activity_days: activity.days,
      creator_activity_bucket: activity.bucket,
      creator_activity_label: activity.label,
      creator_activity_status: rawActStatus,
      creator_profile_status: creatorProfileStatus,
      creator_deleted_at: creatorDeletedAt,
      creator_is_removed_404: isRemoved404,
      creator_last_synced_at: r.creator_last_synced_at || null,
      display_label: decodedCreatorName || entityKey
    };
  }

  if (isPin) {
    const decodedTitle = r.pin_title ? decodeHtmlEntities(r.pin_title) : null;
    const cleanPinImage = r.pin_image_url
      ? (sanitizeHttpUrl(String(r.pin_image_url), { allowRelative: false }) || null)
      : null;
    const lastSweptAt = r.last_swept_at || null;
    const relatedCount = lastSweptAt
      ? Math.max(0, Number(r.pin_related_count ?? r.related_count ?? 0) || 0)
      : 0;
    const hasDossier = r.pin_has_dossier !== undefined
      ? Boolean(r.pin_has_dossier)
      : Boolean(r.has_dossier !== undefined ? r.has_dossier : (r.pin_title != null || r.pin_save_count != null || r.pin_image_url != null));
    const rawPinStatus = r.pin_status != null ? String(r.pin_status).trim().toLowerCase() : '';
    const pinIsRemoved404 = Boolean(
      (rawPinStatus && rawPinStatus !== 'live') ||
      r.pin_is_removed_404 === true ||
      (!rawPinStatus && r.pin_deleted_at != null)
    );
    const pinStatus = rawPinStatus || (pinIsRemoved404 ? 'archived_404' : (hasDossier ? 'live' : null));
    const pinDeletedAt = pinIsRemoved404 ? parseValidIsoTimestamp(r.pin_deleted_at || null) : null;
    return {
      ...base,
      has_dossier: hasDossier,
      last_swept_at: lastSweptAt,
      related_count: relatedCount,
      pin_related_count: relatedCount,
      pin_status: pinStatus,
      pin_deleted_at: pinDeletedAt,
      pin_is_removed_404: pinIsRemoved404,
      pin_title: decodedTitle,
      pin_image_url: cleanPinImage,
      pin_save_count: parseOptionalNum(r.pin_save_count),
      pin_repin_count: parseOptionalNum(r.pin_repin_count),
      pin_daily_save_velocity: pinIsRemoved404 ? null : parseOptionalNum(r.pin_daily_save_velocity),
      pin_daily_repin_velocity: pinIsRemoved404 ? null : parseOptionalNum(r.pin_daily_repin_velocity),
      pin_delta_saves_24h: pinIsRemoved404 ? null : parseOptionalNum(r.pin_delta_saves_24h),
      pin_delta_repins_24h: pinIsRemoved404 ? null : parseOptionalNum(r.pin_delta_repins_24h),
      pin_domain: r.pin_domain || '',
      display_label: decodedTitle || entityKey
    };
  }

  if (isDomain) {
    return {
      ...base,
      has_domain_dossier: true,
      domain_total_pins: parseOptionalNum(r.domain_total_pins),
      domain_total_saves: parseOptionalNum(r.domain_total_saves),
      domain_daily_saves_velocity: normalizeRollupVelocity(r.domain_daily_saves_velocity),
      domain_ad_network: r.domain_ad_network || null,
      domain_age_years: parseOptionalNum(r.domain_age_years),
      display_label: entityKey
    };
  }

  return {
    ...base,
    display_label: entityKey
  };
}
