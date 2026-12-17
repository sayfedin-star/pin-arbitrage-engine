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
import { parseJsonObject } from '../../utils.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { normalizeRollupVelocity } from '../domains/domain-velocity-sentinel.mjs';
import { normalizeWatchlistSweepMode } from './context.mjs';
import {
  extractHashtagsFromNotes,
  computeCreatorActivityMeta,
  resolveLinkedWatchedDomains
} from './watchlist-helpers.mjs';
import { queryWatchlistCampaignMaps } from './watchlist-campaign-maps.mjs';

export { queryWatchlistCampaignMaps };

function parseValidIsoTimestamp(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  const s = String(raw).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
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
    const creatorMeta = parseJsonObject(r.creator_metadata, { fallback: {} });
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
    const isRemoved404 = hasIndexedProfileStatus
      ? rawProfileStatusCol === 'removed_404'
      : ['removed_404', 'not_found', 'gone'].includes(legacyMetaStatus);
    const creatorProfileStatus = isRemoved404
      ? 'removed_404'
      : (rawProfileStatusCol === 'personal' ? 'personal' : (rawProfileStatusCol || (r.competitor_id != null ? 'active' : null)));
    const creatorIsPersonal = r.creator_is_personal !== undefined && r.creator_is_personal !== null
      ? Boolean(r.creator_is_personal)
      : creatorProfileStatus === 'personal';
    const hasCreatorStudio = r.has_creator_studio !== undefined && r.has_creator_studio !== null
      ? Boolean(r.has_creator_studio)
      : Boolean(r.competitor_id != null && !creatorIsPersonal);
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
      creator_profile_status: creatorProfileStatus,
      creator_is_personal: creatorIsPersonal,
      has_creator_studio: hasCreatorStudio,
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
