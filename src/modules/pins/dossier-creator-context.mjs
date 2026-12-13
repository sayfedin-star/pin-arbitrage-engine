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

export function parseDualAttrJsonObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function detectIsPersonalSignal(nonBizPayload, metaObj = null) {
  const nb = parseDualAttrJsonObj(nonBizPayload);
  if (nb) {
    if (nb.is_personal_account === true) return true;
    const cls = String(nb.classification || '').trim().toLowerCase();
    if (cls === 'personal' || cls === 'non_business') return true;
    if (nb.is_personal_account === false) return false;
  }
  if (metaObj && typeof metaObj === 'object' && !Array.isArray(metaObj)) {
    if (metaObj.is_personal_account === true || metaObj.is_non_business === true) return true;
    const pinnerObj = (metaObj.pinner && typeof metaObj.pinner === 'object' && !Array.isArray(metaObj.pinner)) ? metaObj.pinner : null;
    if (pinnerObj && (pinnerObj.is_personal_account === true || pinnerObj.is_business_account === false)) return true;
    const cls = String(metaObj.account_classification || metaObj.classification || '').trim().toLowerCase();
    if (cls === 'personal' || cls === 'non_business') return true;
  }
  return false;
}

/**
 * Resolves unified dual attribution (`saved_by_*` vs `official_domain_owner`) across
 * `universal_master_pins`, `trends_cache` (`creator_non_business`, `ws_domain_owners`),
 * and verified `competitor_profiles`. Rejects shared multi-tenant hosts unconditionally.
 */
export function computeDualAttributionPayload({ pin = null, masterRecord = null, candidateDomain = null } = {}) {
  const pinMeta = parseDualAttrJsonObj(pin?.metadata) || {};
  const masterMeta = parseDualAttrJsonObj(masterRecord?.metadata) || {};
  const mergedMeta = { ...pinMeta, ...masterMeta };
  const precomputed = parseDualAttrJsonObj(pin?._dual_attribution) ||
    parseDualAttrJsonObj(masterRecord?._dual_attribution) ||
    parseDualAttrJsonObj(mergedMeta._dual_attribution) ||
    null;

  const savedByUsername = (precomputed && Object.prototype.hasOwnProperty.call(precomputed, 'saved_by_username'))
    ? (normalizePinterestUsername(precomputed.saved_by_username) || null)
    : (
        normalizePinterestUsername(pin?.pinner_username) ||
        normalizePinterestUsername(masterRecord?.pinner_username) ||
        normalizePinterestUsername(mergedMeta?.pinner?.username) ||
        normalizePinterestUsername(pin?.origin_creator_username) ||
        normalizePinterestUsername(masterRecord?.origin_creator_username) ||
        normalizePinterestUsername(mergedMeta?.native_creator?.username) ||
        normalizePinterestUsername(mergedMeta?.origin_pinner?.username) ||
        normalizePinterestUsername(pin?.creator_username) ||
        normalizePinterestUsername(masterRecord?.creator_username) ||
        null
      );

  const originCreatorUsername = (precomputed && Object.prototype.hasOwnProperty.call(precomputed, 'origin_creator_username'))
    ? (normalizePinterestUsername(precomputed.origin_creator_username) || null)
    : (
        normalizePinterestUsername(pin?.origin_creator_username) ||
        normalizePinterestUsername(masterRecord?.origin_creator_username) ||
        normalizePinterestUsername(mergedMeta?.native_creator?.username) ||
        normalizePinterestUsername(mergedMeta?.origin_pinner?.username) ||
        null
      );

  const savedByIsPersonal = (precomputed && typeof precomputed.saved_by_is_personal === 'boolean')
    ? precomputed.saved_by_is_personal
    : detectIsPersonalSignal(pin?.saved_by_non_biz_payload, mergedMeta);

  const savedByIsTracked = (precomputed && typeof precomputed.saved_by_is_tracked === 'boolean')
    ? precomputed.saved_by_is_tracked
    : Boolean(pin?.saved_by_is_tracked);

  const isSharedHost = Boolean(candidateDomain && isSharedMultiTenantHost(candidateDomain));
  let officialDomainOwner = null;

  if (candidateDomain && !isSharedHost) {
    const pinOfficialUsers = [];
    for (const src of [extractDomainOfficialUser(pin), extractDomainOfficialUser(masterRecord), extractDomainOfficialUser({ metadata: mergedMeta })]) {
      if (src) pinOfficialUsers.push(src);
    }
    const wsOwnerObj = parseDualAttrJsonObj(pin?.ws_domain_owner_json);
    const isVerifiedWsOwner = Boolean(
      wsOwnerObj?.username &&
      wsOwnerObj.verified !== false &&
      wsOwnerObj.domain_verified !== false &&
      wsOwnerObj.domainVerified !== false &&
      wsOwnerObj.source !== 'unverified' &&
      wsOwnerObj.source !== 'shared_host_rejected' &&
      (!Object.prototype.hasOwnProperty.call(wsOwnerObj, 'verified') || wsOwnerObj.verified === true)
    );
    if (isVerifiedWsOwner) pinOfficialUsers.push(wsOwnerObj);
    if (precomputed?.official_domain_owner?.username) pinOfficialUsers.push(precomputed.official_domain_owner);

    const profileVerifiedOwners = [];
    if (pin?.verified_domain_owner_username) {
      const ownerMeta = parseDualAttrJsonObj(pin.verified_domain_owner_metadata) || {};
      profileVerifiedOwners.push({
        username: pin.verified_domain_owner_username,
        full_name: pin.verified_domain_owner_full_name || '',
        follower_count: pin.verified_domain_owner_follower_count ?? 0,
        is_verified_merchant: Boolean(ownerMeta.is_verified_merchant),
        domain_verified: true,
        website_url: candidateDomain
      });
    }

    const resolvedOwner = resolveVerifiedDomainOwner({
      domain: candidateDomain,
      profileVerifiedOwners,
      pinOfficialUsers
    });

    if (resolvedOwner.verified && resolvedOwner.username) {
      const ooHandleFromSql = normalizePinterestUsername(pin?.official_owner_handle);
      const matchesSqlOfficial = Boolean(ooHandleFromSql && ooHandleFromSql === resolvedOwner.username);
      const preOwner = precomputed?.official_domain_owner;
      const matchesPre = Boolean(preOwner && normalizePinterestUsername(preOwner.username) === resolvedOwner.username);

      const isTrackedInWs = (matchesPre && typeof preOwner.is_tracked_in_workspace === 'boolean')
        ? preOwner.is_tracked_in_workspace
        : (matchesSqlOfficial && typeof pin?.official_owner_is_tracked === 'boolean')
            ? pin.official_owner_is_tracked
            : (savedByUsername && resolvedOwner.username === savedByUsername ? savedByIsTracked : false);

      const isPersonalAcct = (matchesPre && typeof preOwner.is_personal_account === 'boolean')
        ? preOwner.is_personal_account
        : (matchesSqlOfficial && pin?.official_owner_non_biz_payload)
            ? detectIsPersonalSignal(pin.official_owner_non_biz_payload, null)
            : (savedByUsername && resolvedOwner.username === savedByUsername ? savedByIsPersonal : false);

      officialDomainOwner = {
        username: resolvedOwner.username,
        full_name: resolvedOwner.full_name || '',
        follower_count: resolvedOwner.follower_count ?? 0,
        is_verified_merchant: Boolean(resolvedOwner.is_verified_merchant),
        is_tracked_in_workspace: Boolean(isTrackedInWs),
        is_personal_account: Boolean(isPersonalAcct)
      };
    }
  }

  return {
    clean_domain: candidateDomain || null,
    is_shared_host: isSharedHost,
    saved_by_username: savedByUsername,
    saved_by_is_personal: savedByIsPersonal,
    saved_by_is_tracked: savedByIsTracked,
    origin_creator_username: originCreatorUsername,
    official_domain_owner: officialDomainOwner,
    has_distinct_official_domain_owner: Boolean(
      officialDomainOwner?.username && officialDomainOwner.username !== savedByUsername
    )
  };
}

function resolveCreatorSummaryDualAttribution({ creatorProfile, safeUsername, isOwned, snapMeta }) {
  const dual = parseDualAttrJsonObj(snapMeta?._dual_attribution);
  const profileHandle = normalizePinterestUsername(creatorProfile?.username) || null;
  const originCreatorUsername = (dual && Object.prototype.hasOwnProperty.call(dual, 'origin_creator_username'))
    ? (normalizePinterestUsername(dual.origin_creator_username) || null)
    : (normalizePinterestUsername(snapMeta?.native_creator?.username || snapMeta?.origin_pinner?.username || '') || null);

  const savedByUsername = (dual && Object.prototype.hasOwnProperty.call(dual, 'saved_by_username'))
    ? (normalizePinterestUsername(dual.saved_by_username) || null)
    : (normalizePinterestUsername(snapMeta?.pinner?.username) || originCreatorUsername || safeUsername || null);

  const profileMatchesSaver = Boolean(isOwned && savedByUsername && profileHandle === savedByUsername);
  const savedByIsPersonal = (dual && typeof dual.saved_by_is_personal === 'boolean')
    ? dual.saved_by_is_personal
    : Boolean(detectIsPersonalSignal(null, snapMeta) || (profileMatchesSaver && creatorProfile?.metadata?.is_personal_account === true));
  const savedByIsTracked = (dual && typeof dual.saved_by_is_tracked === 'boolean')
    ? (dual.saved_by_is_tracked || profileMatchesSaver)
    : profileMatchesSaver;

  let officialDomainOwner = null;
  if (dual && Object.prototype.hasOwnProperty.call(dual, 'official_domain_owner')) {
    const pre = dual.official_domain_owner;
    const dualDomain = dual.clean_domain ? normalizeCleanDomain(dual.clean_domain, { strictFqdn: true, excludeInternal: true }) : null;
    if (pre && typeof pre === 'object' && pre.username && !(dualDomain && isSharedMultiTenantHost(dualDomain))) {
      const ownerHandle = normalizePinterestUsername(pre.username);
      if (ownerHandle) {
        officialDomainOwner = {
          username: ownerHandle,
          full_name: String(pre.full_name || '').trim(),
          follower_count: Math.max(0, Number(pre.follower_count) || 0),
          is_verified_merchant: Boolean(pre.is_verified_merchant),
          is_tracked_in_workspace: Boolean(pre.is_tracked_in_workspace || (isOwned && profileHandle === ownerHandle)),
          is_personal_account: Boolean(pre.is_personal_account)
        };
      }
    }
  } else {
    const rawPinOfficial = extractDomainOfficialUser({ metadata: snapMeta });
    const candDomain = normalizeCleanDomain(snapMeta?.clean_domain || snapMeta?.domain || snapMeta?.destination_url || '', { strictFqdn: true, excludeInternal: true }) || null;
    if (rawPinOfficial && !(candDomain && isSharedMultiTenantHost(candDomain)) && snapMeta?.is_shared_host !== true) {
      const verified = candDomain ? resolveVerifiedDomainOwner({ domain: candDomain, pinOfficialUsers: [rawPinOfficial] }) : { ...rawPinOfficial, verified: true };
      if (verified.verified && verified.username) {
        officialDomainOwner = {
          username: verified.username,
          full_name: verified.full_name || '',
          follower_count: verified.follower_count ?? 0,
          is_verified_merchant: Boolean(verified.is_verified_merchant),
          is_tracked_in_workspace: Boolean(isOwned && profileHandle === verified.username),
          is_personal_account: false
        };
      }
    }
  }

  return {
    saved_by_username: savedByUsername,
    saved_by_is_personal: savedByIsPersonal,
    saved_by_is_tracked: savedByIsTracked,
    origin_creator_username: originCreatorUsername,
    official_domain_owner: officialDomainOwner,
    has_distinct_official_domain_owner: Boolean(officialDomainOwner?.username && officialDomainOwner.username !== savedByUsername)
  };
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
  const dualAttr = resolveCreatorSummaryDualAttribution({ creatorProfile, safeUsername, isOwned, snapMeta });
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
    ...dualAttr,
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
