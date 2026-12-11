/**
 * src/modules/pins/dossier-creator-context.mjs
 *
 * Extracted Pin Dossier Dual-SERP ranking projector (`dual_serp.ranking_keywords[]`)
 * and Canonical Creator Summary builder (`creator_summary`) locked to `#19 §6` / `#20` (`< 175 LOC`).
 */

import { toNullableNumber as toNullableNum, toNullableInt } from '../../lib/validators.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate,
  decodeSafeOptionalUrl,
  decodeSafeOptionalImageUrl
} from './dossier-normalizers.mjs';

export function pickFirstPositiveRank(...candidates) {
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return Math.trunc(n);
  }
  return null;
}

/**
 * Projects `keyword_serp_positions` rows onto exact `#19 §6` `dual_serp.ranking_keywords[]`
 * with Auth + Guest Dual-SERP parity, `is_focused`, `guest_seen_count`, `displaced_date`,
 * `vacuum_opportunity_score`, and `first_seen_at`.
 */
export function buildRankingKeywordsFromSerp(hubSerpRows = [], kwMap = new Map(), focusedKeywordId = null) {
  const focusId = focusedKeywordId != null && Number.isInteger(Number(focusedKeywordId)) && Number(focusedKeywordId) > 0
    ? Number(focusedKeywordId)
    : null;

  return hubSerpRows
    .filter((sc) => sc.keyword_id && (sc.keyword_name || kwMap.get(Number(sc.keyword_id))))
    .map((sc) => {
      const kwId = Number(sc.keyword_id);
      const isDisplaced = Boolean(sc.is_displaced);
      const authPos = pickFirstPositiveRank(sc.rank_position);
      const guestPos = pickFirstPositiveRank(sc.guest_rank_position);
      const activePos = authPos ?? guestPos;
      const effDisplaced = isDisplaced || activePos === null;
      const lastKnownAuth = pickFirstPositiveRank(sc.last_known_rank);
      const lastKnownGuest = pickFirstPositiveRank(sc.last_known_guest_rank);
      const serpPresence = sc.serp_presence || (
        effDisplaced
          ? 'displaced'
          : (authPos !== null && guestPos !== null ? 'dual' : (authPos !== null ? 'auth_only' : 'guest_only'))
      );

      return {
        keyword_id: kwId,
        keyword: sc.keyword_name ? decodeWireTextOnce(sc.keyword_name, isWireDecoded(sc)) : kwMap.get(kwId),
        is_focused: Boolean(focusId !== null && kwId === focusId),
        serp_presence: serpPresence,
        rank_position: effDisplaced ? null : authPos,
        prev_rank_position: pickFirstPositiveRank(sc.prev_rank_position),
        guest_rank_position: effDisplaced ? null : guestPos,
        prev_guest_rank_position: pickFirstPositiveRank(sc.prev_guest_rank_position),
        last_known_rank: effDisplaced ? (lastKnownAuth ?? lastKnownGuest ?? null) : lastKnownAuth,
        last_known_guest_rank: lastKnownGuest,
        is_displaced: effDisplaced,
        displaced_date: repoSafeIsoDate(sc.displaced_date),
        guest_seen_count: Math.max(0, toNullableInt(sc.guest_seen_count) ?? 0),
        vacuum_opportunity_score: toNullableNum(sc.vacuum_opportunity_score),
        first_seen_at: repoSafeIsoDate(sc.first_seen_at),
        crawled_at: repoSafeIsoDate(sc.crawled_at || sc.updated_at)
      };
    });
}

/**
 * Builds canonical `#19 §6` / `#20` `creator_summary`.
 * Enforces strict tenant isolation: ALL telemetry/DB fields are `null` when `!is_owned`.
 */
export function buildCreatorSummaryPayload({
  creatorProfile = null,
  creatorUsername = '',
  snapMeta = {}
} = {}) {
  const isOwned = Boolean(creatorProfile && creatorProfile.id != null);
  const safeUsername = normalizePinterestUsername(creatorProfile?.username || creatorUsername) || null;
  const fallbackDisplayName = (
    (snapMeta.pinner?.full_name ? decodeWireTextOnce(snapMeta.pinner.full_name, isWireDecoded(snapMeta.pinner)) : null) ||
    (snapMeta.origin_pinner?.full_name ? decodeWireTextOnce(snapMeta.origin_pinner.full_name, isWireDecoded(snapMeta.origin_pinner)) : null) ||
    null
  );
  const fallbackAvatar = decodeSafeOptionalImageUrl(
    snapMeta.pinner?.image_small_url || snapMeta.origin_pinner?.image_small_url || ''
  );
  const profileUrl = safeUsername ? `https://www.pinterest.com/${safeUsername}/` : null;
  const isVerifiedMerchant = Boolean(
    snapMeta.creator_is_verified_merchant ||
    creatorProfile?.metadata?.is_verified_merchant
  );

  if (!isOwned) {
    return {
      competitor_id: null,
      username: safeUsername,
      display_name: fallbackDisplayName,
      profile_url: profileUrl,
      avatar_url: fallbackAvatar,
      website_url: null,
      website_domain: null,
      bio: null,
      is_verified_merchant: isVerifiedMerchant,
      is_owned: false,
      watchlist_status: 'not_watched',
      is_watchlisted: false,
      is_paused: false,
      is_creator_tracked_pin: false,
      total_audience: null,
      impressions: null,
      follower_count: null,
      following_count: null,
      total_pins: null,
      total_boards: null,
      workspace_held_pins: null,
      workspace_tracked_pins: null,
      delta_reach_24h: null,
      delta_views_24h: null,
      delta_followers_24h: null,
      delta_pins_24h: null,
      delta_boards_24h: null,
      pin_saves_velocity_24h: null,
      pin_saves_gained_24h: null,
      last_synced_at: null
    };
  }

  const safeWebsiteUrl = decodeSafeOptionalUrl(creatorProfile.website_url || '');
  const websiteDomain = safeWebsiteUrl
    ? (normalizeCleanDomain(safeWebsiteUrl, { strictFqdn: true, excludeInternal: true }) || null)
    : null;
  const isWatchlisted = Boolean(creatorProfile.is_watchlisted);
  const rawWlStatus = String(creatorProfile.watchlist_status || '').trim().toLowerCase();
  const watchlistStatus = !isWatchlisted
    ? 'not_watched'
    : (rawWlStatus === 'full_sweep' ? 'full_sweep' : 'metrics_only');

  const totalAudience = toNullableNum(creatorProfile.monthly_reach);
  const impressions = toNullableNum(creatorProfile.profile_views);
  const rawDeltaReach = toNullableNum(creatorProfile.delta_reach_24h);
  const rawDeltaViews = toNullableNum(creatorProfile.delta_views_24h);

  return {
    competitor_id: Number(creatorProfile.id),
    username: safeUsername,
    display_name: creatorProfile.display_name ? decodeHtmlEntities(creatorProfile.display_name) : fallbackDisplayName,
    profile_url: profileUrl,
    avatar_url: decodeSafeOptionalImageUrl(creatorProfile.avatar_url) || fallbackAvatar,
    website_url: safeWebsiteUrl,
    website_domain: websiteDomain,
    bio: creatorProfile.bio ? decodeHtmlEntities(creatorProfile.bio) : null,
    is_verified_merchant: isVerifiedMerchant,
    is_owned: true,
    watchlist_status: watchlistStatus,
    is_watchlisted: isWatchlisted,
    is_paused: Boolean(creatorProfile.is_paused),
    is_creator_tracked_pin: Boolean(creatorProfile.is_creator_tracked_pin),
    total_audience: totalAudience,
    impressions,
    follower_count: toNullableInt(creatorProfile.follower_count),
    following_count: toNullableInt(creatorProfile.following_count),
    total_pins: toNullableInt(creatorProfile.total_pins),
    total_boards: toNullableInt(creatorProfile.total_boards),
    workspace_held_pins: toNullableInt(creatorProfile.workspace_held_pins),
    workspace_tracked_pins: toNullableInt(creatorProfile.workspace_tracked_pins),
    delta_reach_24h: rawDeltaReach !== null ? sanitizeStoredCeilingDelta(totalAudience, rawDeltaReach) : null,
    delta_views_24h: rawDeltaViews !== null ? sanitizeStoredCeilingDelta(impressions, rawDeltaViews) : null,
    delta_followers_24h: toNullableInt(creatorProfile.delta_followers_24h),
    delta_pins_24h: toNullableInt(creatorProfile.delta_pins_24h),
    delta_boards_24h: toNullableInt(creatorProfile.delta_boards_24h),
    pin_saves_velocity_24h: toNullableNum(creatorProfile.pin_saves_velocity_24h),
    pin_saves_gained_24h: toNullableNum(creatorProfile.pin_saves_gained_24h),
    last_synced_at: repoSafeIsoDate(creatorProfile.last_synced_at)
  };
}
