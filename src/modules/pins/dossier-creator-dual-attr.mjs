/**
 * src/modules/pins/dossier-creator-dual-attr.mjs
 *
 * Extracted dual-attribution resolution (saver, distinct origin creator,
 * and verified official domain owner) for `dossier-creator-context.mjs`.
 */

import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  extractDomainOfficialUser,
  isSharedMultiTenantHost,
  resolveVerifiedDomainOwner
} from '../../domain/verified-domain-ownership.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import {
  parseDualAttrJsonObj,
  detectIsPersonalSignal,
  pickFirstTombstone,
  buildOfficialDomainOwnerObject,
  buildOriginCreatorObject
} from './dossier-attribution-helpers.mjs';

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
  const matchedOriginProfile = (originProfileRaw && Number(originProfileRaw.id) > 0 && originProfileHandle === originCreatorUsername)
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

  const originHasStudio = (isPersonal || tombstone.is_removed_404)
    ? false
    : (typeof preOrigin?.has_creator_studio === 'boolean' ? preOrigin.has_creator_studio : isTracked);

  return buildOriginCreatorObject({
    username: originCreatorUsername,
    display_name: displayName,
    avatar_url: avatarUrl,
    follower_count: followerCount,
    is_verified_merchant: isVerifiedMerchant,
    is_tracked_in_workspace: isTracked,
    has_creator_studio: originHasStudio,
    is_campaign_tracked: Boolean(!isPersonal && preOrigin?.is_campaign_tracked),
    is_watchlisted: Boolean(!isPersonal && preOrigin?.is_watchlisted),
    is_personal_account: isPersonal,
    is_removed_404: tombstone.is_removed_404,
    removed_at: tombstone.removed_at
  });
}

export function resolveCreatorSummaryDualAttribution({
  creatorProfile,
  creatorUsername,
  snapMeta,
  dualAttribution
}) {
  const dual = dualAttribution || parseDualAttrJsonObj(snapMeta?._dual_attribution);
  const profileIsValid = Boolean(creatorProfile && Number(creatorProfile.id) > 0);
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
    : Boolean(detectIsPersonalSignal(null, snapMeta) || (profileMatchesSaver && creatorProfile?.profile_status === 'personal'));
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
        const matchesOriginProf = Boolean(originProfileRaw && Number(originProfileRaw.id) > 0 && originProfileHandle === ownerHandle);
        const ownerIsPersonal = Boolean(pre.is_personal_account);
        const ownerTomb = ownerIsPersonal
          ? { is_removed_404: false, removed_at: null }
          : pickFirstTombstone(
              matchesCreatorProf ? creatorProfile : null,
              matchesOriginProf ? originProfileRaw : null,
              pre
            );
        const ownerHasStudio = (ownerIsPersonal || ownerTomb.is_removed_404)
          ? false
          : (typeof pre.has_creator_studio === 'boolean'
            ? pre.has_creator_studio
            : Boolean(pre.is_tracked_in_workspace || pre.is_tracked || matchesCreatorProf || matchesOriginProf));
        officialDomainOwner = buildOfficialDomainOwnerObject({
          username: ownerHandle,
          full_name: String(pre.full_name || '').trim(),
          follower_count: Math.max(0, Number(pre.follower_count) || 0),
          is_verified_merchant: Boolean(pre.is_verified_merchant),
          has_creator_studio: ownerHasStudio,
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
        const matchesOriginProf = Boolean(originProfileRaw && Number(originProfileRaw.id) > 0 && originProfileHandle === ownerHandle);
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

  const savedByHasStudio = (savedByIsPersonal || saverTombstone.is_removed_404)
    ? false
    : (typeof dual?.saved_by_has_creator_studio === 'boolean' ? dual.saved_by_has_creator_studio : savedByIsTracked);

  return {
    saverProfile,
    saverTombstone,
    dualAttr: {
      saved_by_username: savedByUsername,
      saved_by_is_personal: savedByIsPersonal,
      saved_by_is_tracked: savedByIsTracked,
      saved_by_has_creator_studio: savedByHasStudio,
      has_creator_studio: savedByHasStudio,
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
