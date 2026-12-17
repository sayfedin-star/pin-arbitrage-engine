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
import {
  extractDomainOfficialUser,
  isSharedMultiTenantHost,
  resolveVerifiedDomainOwner
} from '../../domain/verified-domain-ownership.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  repoSafeIsoDate,
  decodeSafeOptionalUrl,
  decodeSafeOptionalImageUrl
} from './dossier-normalizers.mjs';
import {
  parseDualAttrJsonObj,
  detectIsPersonalSignal,
  resolveCreatorTombstoneStatus,
  pickFirstTombstone,
  buildOfficialDomainOwnerObject,
  buildOriginCreatorObject,
  computeDualAttributionPayload
} from './dossier-attribution-helpers.mjs';

export { computeDualAttributionPayload };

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
        best_auth_rank: pickFirstPositiveRank(sc.best_auth_rank, authPos, lastKnownAuth),
        best_auth_rank_at: repoSafeIsoDate(sc.best_auth_rank_at),
        best_guest_rank: pickFirstPositiveRank(sc.best_guest_rank, guestPos, lastKnownGuest),
        best_guest_rank_at: repoSafeIsoDate(sc.best_guest_rank_at),
        first_seen_at: repoSafeIsoDate(sc.first_seen_at),
        crawled_at: repoSafeIsoDate(sc.crawled_at || sc.updated_at)
      };
    });
}

function resolveMatchedOriginCreator({
  originCreatorUsername,
  savedByUsername,
  dual,
  creatorProfile,
  profileIsValid,
  profileHandle,
  snapMeta
}) {
  if (!originCreatorUsername || originCreatorUsername === savedByUsername) return null;
  const originProfileRaw = parseDualAttrJsonObj(creatorProfile?.origin_creator_profile);
  const originProfileHandle = normalizePinterestUsername(originProfileRaw?.username) || null;
  const matchedOriginProfile = (originProfileRaw && originProfileRaw.id != null && originProfileHandle === originCreatorUsername)
    ? originProfileRaw
    : ((profileIsValid && profileHandle === originCreatorUsername) ? creatorProfile : null);

  const preOrigin = (dual?.origin_creator && normalizePinterestUsername(dual.origin_creator.username) === originCreatorUsername)
    ? dual.origin_creator
    : null;
  const nativeMeta = parseDualAttrJsonObj(snapMeta?.native_creator);
  const originPinnerMeta = parseDualAttrJsonObj(snapMeta?.origin_pinner);
  const originMeta = (nativeMeta && (!nativeMeta.username || normalizePinterestUsername(nativeMeta.username) === originCreatorUsername))
    ? nativeMeta
    : ((originPinnerMeta && (!originPinnerMeta.username || normalizePinterestUsername(originPinnerMeta.username) === originCreatorUsername)) ? originPinnerMeta : null);

  const isPersonal = preOrigin && typeof preOrigin.is_personal_account === 'boolean'
    ? preOrigin.is_personal_account
    : detectIsPersonalSignal(null, originMeta, { allowPinnerMeta: false });
  const isTracked = Boolean(!isPersonal && (preOrigin?.is_tracked_in_workspace || Boolean(matchedOriginProfile)));
  const tombstone = isPersonal
    ? { is_removed_404: false, removed_at: null }
    : pickFirstTombstone(matchedOriginProfile, preOrigin);
  const metaName = originMeta?.full_name ? decodeWireTextOnce(originMeta.full_name, isWireDecoded(originMeta)) : null;
  const displayName = matchedOriginProfile?.display_name
    ? decodeHtmlEntities(matchedOriginProfile.display_name)
    : (preOrigin?.display_name || metaName || null);
  const avatarUrl = matchedOriginProfile?.avatar_url
    || preOrigin?.avatar_url
    || originMeta?.image_url
    || originMeta?.image_medium_url
    || originMeta?.image_small_url
    || null;
  const followerCount = matchedOriginProfile?.follower_count != null
    ? matchedOriginProfile.follower_count
    : (preOrigin?.follower_count != null ? preOrigin.follower_count : (originMeta?.follower_count ?? null));
  const isVerifiedMerchant = Boolean(
    matchedOriginProfile?.metadata?.is_verified_merchant ||
    preOrigin?.is_verified_merchant ||
    originMeta?.is_verified_merchant
  );

  return buildOriginCreatorObject({
    username: originCreatorUsername,
    display_name: displayName,
    avatar_url: avatarUrl,
    follower_count: followerCount,
    is_verified_merchant: isVerifiedMerchant,
    is_tracked_in_workspace: isTracked,
    has_creator_studio: Boolean(!isPersonal && (preOrigin?.has_creator_studio || isTracked)),
    is_campaign_tracked: Boolean(!isPersonal && preOrigin?.is_campaign_tracked),
    is_watchlisted: Boolean(!isPersonal && preOrigin?.is_watchlisted),
    is_personal_account: isPersonal,
    is_removed_404: tombstone.is_removed_404,
    removed_at: tombstone.removed_at
  });
}

function resolveCreatorSummaryDualAttribution({
  creatorProfile,
  creatorUsername,
  snapMeta,
  dualAttribution
}) {
  const dual = dualAttribution || parseDualAttrJsonObj(snapMeta?._dual_attribution);
  const profileIsValid = Boolean(creatorProfile && creatorProfile.id != null);
  const profileHandle = normalizePinterestUsername(creatorProfile?.username) || null;
  const originProfileRaw = parseDualAttrJsonObj(creatorProfile?.origin_creator_profile);
  const originProfileHandle = normalizePinterestUsername(originProfileRaw?.username) || null;

  const originCreatorUsername = (dual && Object.prototype.hasOwnProperty.call(dual, 'origin_creator_username'))
    ? (normalizePinterestUsername(dual.origin_creator_username) || null)
    : (normalizePinterestUsername(snapMeta?.native_creator?.username || snapMeta?.origin_pinner?.username || '') || null);

  const savedByUsername = (dual && Object.prototype.hasOwnProperty.call(dual, 'saved_by_username'))
    ? (normalizePinterestUsername(dual.saved_by_username) || null)
    : (
        normalizePinterestUsername(snapMeta?.pinner?.username) ||
        normalizePinterestUsername(creatorUsername) ||
        originCreatorUsername ||
        profileHandle ||
        null
      );

  const profileMatchesSaver = Boolean(profileIsValid && savedByUsername && profileHandle === savedByUsername);
  const savedByIsPersonal = (dual && typeof dual.saved_by_is_personal === 'boolean')
    ? dual.saved_by_is_personal
    : Boolean(detectIsPersonalSignal(null, snapMeta) || (profileMatchesSaver && creatorProfile?.metadata?.is_personal_account === true));
  const saverProfile = (profileMatchesSaver && !savedByIsPersonal) ? creatorProfile : null;
  const savedByIsTracked = Boolean(
    !savedByIsPersonal && (
      (dual && typeof dual.saved_by_is_tracked === 'boolean' && dual.saved_by_is_tracked) ||
      Boolean(saverProfile)
    )
  );

  const saverTombstone = savedByIsPersonal
    ? { is_removed_404: false, removed_at: null }
    : pickFirstTombstone(
        saverProfile,
        dual?.saved_by_is_removed_404 === true
          ? { is_removed_404: true, removed_at: dual.saved_by_removed_at }
          : null
      );

  const originCreator = resolveMatchedOriginCreator({
    originCreatorUsername,
    savedByUsername,
    dual,
    creatorProfile,
    profileIsValid,
    profileHandle,
    snapMeta
  });

  let officialDomainOwner = null;
  if (dual && Object.prototype.hasOwnProperty.call(dual, 'official_domain_owner')) {
    const pre = dual.official_domain_owner;
    const dualDomain = dual.clean_domain ? normalizeCleanDomain(dual.clean_domain, { strictFqdn: true, excludeInternal: true }) : null;
    if (pre && typeof pre === 'object' && pre.username && !(dualDomain && isSharedMultiTenantHost(dualDomain))) {
      const ownerHandle = normalizePinterestUsername(pre.username);
      if (ownerHandle) {
        const matchesCreatorProf = Boolean(profileIsValid && profileHandle === ownerHandle);
        const matchesOriginProf = Boolean(originProfileRaw && originProfileRaw.id != null && originProfileHandle === ownerHandle);
        const ownerIsPersonal = Boolean(pre.is_personal_account);
        const ownerTomb = ownerIsPersonal
          ? { is_removed_404: false, removed_at: null }
          : pickFirstTombstone(
              matchesCreatorProf ? creatorProfile : null,
              matchesOriginProf ? originProfileRaw : null,
              pre
            );
        officialDomainOwner = buildOfficialDomainOwnerObject({
          username: ownerHandle,
          full_name: String(pre.full_name || '').trim(),
          follower_count: Math.max(0, Number(pre.follower_count) || 0),
          is_verified_merchant: Boolean(pre.is_verified_merchant),
          has_creator_studio: Boolean(pre.has_creator_studio || pre.is_tracked_in_workspace || pre.is_tracked || matchesCreatorProf || matchesOriginProf),
          is_campaign_tracked: Boolean(pre.is_campaign_tracked),
          is_watchlisted: Boolean(pre.is_watchlisted),
          is_tracked_in_workspace: Boolean(pre.is_tracked_in_workspace || pre.is_tracked || matchesCreatorProf || matchesOriginProf),
          is_personal_account: ownerIsPersonal,
          is_removed_404: ownerTomb.is_removed_404,
          removed_at: ownerTomb.removed_at
        });
      }
    }
  } else {
    const rawPinOfficial = extractDomainOfficialUser({ metadata: snapMeta });
    const candDomain = normalizeCleanDomain(snapMeta?.clean_domain || snapMeta?.domain || snapMeta?.destination_url || '', { strictFqdn: true, excludeInternal: true }) || null;
    if (rawPinOfficial && !(candDomain && isSharedMultiTenantHost(candDomain)) && snapMeta?.is_shared_host !== true) {
      const verified = candDomain ? resolveVerifiedDomainOwner({ domain: candDomain, pinOfficialUsers: [rawPinOfficial] }) : { ...rawPinOfficial, verified: true };
      if (verified.verified && verified.username) {
        const ownerHandle = verified.username;
        const matchesCreatorProf = Boolean(profileIsValid && profileHandle === ownerHandle);
        const matchesOriginProf = Boolean(originProfileRaw && originProfileRaw.id != null && originProfileHandle === ownerHandle);
        const ownerTomb = pickFirstTombstone(
          matchesCreatorProf ? creatorProfile : null,
          matchesOriginProf ? originProfileRaw : null
        );
        officialDomainOwner = buildOfficialDomainOwnerObject({
          username: ownerHandle,
          full_name: verified.full_name || '',
          follower_count: verified.follower_count ?? 0,
          is_verified_merchant: Boolean(verified.is_verified_merchant),
          is_tracked_in_workspace: Boolean(matchesCreatorProf || matchesOriginProf),
          is_personal_account: false,
          is_removed_404: ownerTomb.is_removed_404,
          removed_at: ownerTomb.removed_at
        });
      }
    }
  }

  return {
    saverProfile,
    saverTombstone,
    dualAttr: {
      saved_by_username: savedByUsername,
      saved_by_is_personal: savedByIsPersonal,
      saved_by_is_tracked: savedByIsTracked,
      origin_creator_username: originCreatorUsername,
      has_distinct_origin_creator: Boolean(originCreator),
      origin_creator: originCreator,
      official_domain_owner: officialDomainOwner,
      has_distinct_official_domain_owner: Boolean(officialDomainOwner?.username && officialDomainOwner.username !== savedByUsername),
      is_removed_404: saverTombstone.is_removed_404,
      removed_at: saverTombstone.removed_at
    }
  };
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
