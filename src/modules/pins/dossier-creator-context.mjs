/**
 * src/modules/pins/dossier-creator-context.mjs
 *
 * Extracted Pin Dossier Dual-SERP ranking projector (`dual_serp.ranking_keywords[]`)
 * and Canonical Creator Summary builder (`creator_summary`) locked to `#19 §6` / `#20`.
 * Pure dual-attribution & tombstone primitives live in `./dossier-attribution-helpers.mjs`.
 */

import { toNullableNumber as toNullableNum, toNullableInt } from '../../lib/validators.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import {
  repoSafeIsoDate,
  decodeSafeOptionalUrl,
  decodeSafeOptionalImageUrl
} from './dossier-normalizers.mjs';
import {
  parseDualAttrJsonObj,
  resolveCreatorTombstoneStatus,
  computeDualAttributionPayload
} from './dossier-attribution-helpers.mjs';
import { resolveCreatorSummaryDualAttribution } from './dossier-creator-dual-attr.mjs';

export { computeDualAttributionPayload };

export function pickFirstPositiveRank(...candidates) {
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) return Math.trunc(n);
  }
  return null;
}

export function pickMinPositiveRank(...candidates) {
  let best = null;
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1) {
      const t = Math.trunc(n);
      if (best === null || t < best) best = t;
    }
  }
  return best;
}

/**
 * Projects `keyword_serp_positions` rows onto exact `#19 §6` `dual_serp.ranking_keywords[]`
 * with Auth + Guest Dual-SERP parity, `is_focused`, `guest_seen_count`, `displaced_date`,
 * `vacuum_opportunity_score`, and `first_seen_at`. `last_known_rank` is strictly Auth
 * (`ksp.last_known_rank`, never Guest-coalesced); `displaced_origin` derives server-side.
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
      const isGrace = !isDisplaced && activePos === null && (
        sc.serp_presence === 'grace'
        || sc.auth_last_miss_date != null
        || sc.guest_last_miss_date != null
      );
      const effDisplaced = isDisplaced || (activePos === null && !isGrace);
      const lastKnownAuth = pickFirstPositiveRank(sc.last_known_rank);
      const lastKnownGuest = pickFirstPositiveRank(sc.last_known_guest_rank);
      const serpPresence = effDisplaced
        ? (sc.serp_presence === 'guest_unresolved' ? 'guest_unresolved' : 'displaced')
        : (isGrace
          ? 'grace'
          : (sc.serp_presence && sc.serp_presence !== 'displaced'
            ? sc.serp_presence
            : (authPos !== null && guestPos !== null ? 'dual' : (authPos !== null ? 'auth_only' : 'guest_only'))));

      return {
        keyword_id: kwId,
        keyword: sc.keyword_name ? decodeWireTextOnce(sc.keyword_name, isWireDecoded(sc)) : kwMap.get(kwId),
        is_focused: Boolean(focusId !== null && kwId === focusId),
        serp_presence: serpPresence,
        rank_position: effDisplaced ? null : authPos,
        prev_rank_position: pickFirstPositiveRank(sc.prev_rank_position),
        guest_rank_position: effDisplaced ? null : guestPos,
        prev_guest_rank_position: pickFirstPositiveRank(sc.prev_guest_rank_position),
        last_known_rank: lastKnownAuth,
        last_known_guest_rank: lastKnownGuest,
        is_displaced: effDisplaced,
        displaced_origin: effDisplaced ? deriveDisplacedOrigin({ ...sc, is_displaced: true }) : null,
        displaced_date: repoSafeIsoDate(sc.displaced_date),
        guest_seen_count: Math.max(0, toNullableInt(sc.guest_seen_count) ?? 0),
        vacuum_opportunity_score: toNullableNum(sc.vacuum_opportunity_score),
        best_auth_rank: pickMinPositiveRank(sc.best_auth_rank, authPos, lastKnownAuth),
        best_auth_rank_at: repoSafeIsoDate(sc.best_auth_rank_at),
        best_guest_rank: pickMinPositiveRank(sc.best_guest_rank, guestPos, lastKnownGuest),
        best_guest_rank_at: repoSafeIsoDate(sc.best_guest_rank_at),
        first_seen_at: repoSafeIsoDate(sc.first_seen_at),
        crawled_at: repoSafeIsoDate(sc.crawled_at || sc.updated_at)
      };
    });
}

/**
 * Builds canonical `#19 §6` / `#20` `creator_summary` strictly scoped to `saved_by_username`.
 * Commercial profile metrics & identity fields bind ONLY when `competitor_profiles.username`
 * matches `saved_by_username` (and `!saved_by_is_personal`), eliminating all identity bleed.
 */
export function buildCreatorSummaryPayload({
  creatorProfile = null,
  creatorUsername = '',
  snapMeta = {},
  dualAttribution = null
} = {}) {
  const { saverProfile, dualAttr } = resolveCreatorSummaryDualAttribution({
    creatorProfile,
    creatorUsername,
    snapMeta,
    dualAttribution
  });
  const isOwned = Boolean(saverProfile);
  const safeUsername = dualAttr.saved_by_username || null;
  const pinnerMeta = parseDualAttrJsonObj(snapMeta?.pinner);
  const originPinnerMeta = parseDualAttrJsonObj(snapMeta?.origin_pinner);
  const nativeMeta = parseDualAttrJsonObj(snapMeta?.native_creator);
  const pinnerHandle = normalizePinterestUsername(pinnerMeta?.username) || null;
  const originMetaHandle = normalizePinterestUsername(originPinnerMeta?.username || nativeMeta?.username) || null;
  const pinnerMatchesSaver = Boolean(pinnerMeta && (!safeUsername || !pinnerHandle || pinnerHandle === safeUsername));
  const originMatchesSaver = Boolean(safeUsername && originMetaHandle && originMetaHandle === safeUsername);

  const fallbackDisplayName = (
    (pinnerMatchesSaver && pinnerMeta?.full_name ? decodeWireTextOnce(pinnerMeta.full_name, isWireDecoded(pinnerMeta)) : null) ||
    (originMatchesSaver && originPinnerMeta?.full_name ? decodeWireTextOnce(originPinnerMeta.full_name, isWireDecoded(originPinnerMeta)) : null) ||
    (originMatchesSaver && nativeMeta?.full_name ? decodeWireTextOnce(nativeMeta.full_name, isWireDecoded(nativeMeta)) : null) ||
    null
  );
  const fallbackAvatar = decodeSafeOptionalImageUrl(
    (pinnerMatchesSaver ? (pinnerMeta?.image_small_url || pinnerMeta?.image_url || pinnerMeta?.image_medium_url || '') : '') ||
    (originMatchesSaver ? (originPinnerMeta?.image_small_url || originPinnerMeta?.image_url || nativeMeta?.image_small_url || nativeMeta?.image_url || '') : '')
  );
  const profileUrl = safeUsername ? `https://www.pinterest.com/${safeUsername}/` : null;
  const isVerifiedMerchant = dualAttr.saved_by_is_personal
    ? false
    : Boolean(
        saverProfile?.metadata?.is_verified_merchant ||
        (pinnerMatchesSaver && pinnerMeta?.is_verified_merchant) ||
        (!dualAttr.has_distinct_origin_creator && snapMeta?.creator_is_verified_merchant)
      );

  if (!isOwned) {
    const fallbackProfileHandle = normalizePinterestUsername(creatorProfile?.username) || null;
    const hasUntrackedFallback = Boolean(
      creatorProfile && Number(creatorProfile.id) === 0 && !dualAttr.saved_by_is_personal &&
      (!safeUsername || !fallbackProfileHandle || fallbackProfileHandle === safeUsername)
    );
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
      ...dualAttr,
      watchlist_status: 'not_watched',
      is_watchlisted: false,
      is_paused: false,
      is_creator_tracked_pin: false,
      total_audience: hasUntrackedFallback ? toNullableNum(creatorProfile.monthly_reach) : null,
      impressions: hasUntrackedFallback ? toNullableNum(creatorProfile.profile_views) : null,
      follower_count: hasUntrackedFallback ? toNullableInt(creatorProfile.follower_count) : null,
      following_count: null,
      total_pins: hasUntrackedFallback ? toNullableInt(creatorProfile.total_pins) : null,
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
      last_synced_at: hasUntrackedFallback ? (creatorProfile.last_synced_at || null) : null
    };
  }

  const safeWebsiteUrl = decodeSafeOptionalUrl(saverProfile.website_url || '');
  const websiteDomain = safeWebsiteUrl
    ? (normalizeCleanDomain(safeWebsiteUrl, { strictFqdn: true, excludeInternal: true }) || null)
    : null;
  const isWatchlisted = Boolean(saverProfile.is_watchlisted);
  const rawWlStatus = String(saverProfile.watchlist_status || '').trim().toLowerCase();
  const watchlistStatus = !isWatchlisted
    ? 'not_watched'
    : (rawWlStatus === 'full_sweep' ? 'full_sweep' : 'metrics_only');

  const totalAudience = toNullableNum(saverProfile.monthly_reach);
  const impressions = toNullableNum(saverProfile.profile_views);
  const rawDeltaReach = toNullableNum(saverProfile.delta_reach_24h);
  const rawDeltaViews = toNullableNum(saverProfile.delta_views_24h);
  const saverTombstone = resolveCreatorTombstoneStatus(saverProfile);

  return {
    competitor_id: Number(saverProfile.id),
    username: safeUsername,
    display_name: saverProfile.display_name ? decodeHtmlEntities(saverProfile.display_name) : fallbackDisplayName,
    profile_url: profileUrl,
    avatar_url: decodeSafeOptionalImageUrl(saverProfile.avatar_url) || fallbackAvatar,
    website_url: safeWebsiteUrl,
    website_domain: websiteDomain,
    bio: saverProfile.bio ? decodeHtmlEntities(saverProfile.bio) : null,
    is_verified_merchant: isVerifiedMerchant,
    is_owned: true,
    ...dualAttr,
    is_removed_404: saverTombstone.is_removed_404 || dualAttr.is_removed_404,
    removed_at: saverTombstone.removed_at || dualAttr.removed_at,
    watchlist_status: watchlistStatus,
    is_watchlisted: isWatchlisted,
    is_paused: Boolean(saverProfile.is_paused),
    is_creator_tracked_pin: Boolean(saverProfile.is_creator_tracked_pin),
    total_audience: totalAudience,
    impressions,
    follower_count: toNullableInt(saverProfile.follower_count),
    following_count: toNullableInt(saverProfile.following_count),
    total_pins: toNullableInt(saverProfile.total_pins),
    total_boards: toNullableInt(saverProfile.total_boards),
    workspace_held_pins: toNullableInt(saverProfile.workspace_held_pins),
    workspace_tracked_pins: toNullableInt(saverProfile.workspace_tracked_pins),
    delta_reach_24h: rawDeltaReach !== null ? sanitizeStoredCeilingDelta(totalAudience, rawDeltaReach) : null,
    delta_views_24h: rawDeltaViews !== null ? sanitizeStoredCeilingDelta(impressions, rawDeltaViews) : null,
    delta_followers_24h: toNullableInt(saverProfile.delta_followers_24h),
    delta_pins_24h: toNullableInt(saverProfile.delta_pins_24h),
    delta_boards_24h: toNullableInt(saverProfile.delta_boards_24h),
    pin_saves_velocity_24h: toNullableNum(saverProfile.pin_saves_velocity_24h),
    pin_saves_gained_24h: toNullableNum(saverProfile.pin_saves_gained_24h),
    last_synced_at: repoSafeIsoDate(saverProfile.last_synced_at)
  };
}
