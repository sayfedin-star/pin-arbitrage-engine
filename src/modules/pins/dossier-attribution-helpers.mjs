/**
 * src/modules/pins/dossier-attribution-helpers.mjs
 *
 * Pure Dual Attribution (`Saved by` vs `Origin Creator` vs `Official Domain Owner`),
 * Business Creator `Removed · 404` Tombstone projection (`metadata.removed_at` with
 * legacy `deleted_at` / `unavailable_since` fallback), and `domain_summary` builder.
 */

import { parseJsonObject } from '../../utils.mjs';
import { toNullableNumber as toNullableNum, toNullableInt } from '../../lib/validators.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  extractDomainOfficialUser,
  isSharedMultiTenantHost,
  resolveVerifiedDomainOwner
} from '../../domain/verified-domain-ownership.mjs';
import { decodeWireTextOnce, isWireDecoded } from '../../domain/wire-sanitizer.mjs';
import { normalizeRollupVelocity } from '../domains/domain-velocity-sentinel.mjs';
import { repoSafeIsoDate, decodeSafeOptionalImageUrl } from './dossier-normalizers.mjs';

const REMOVED_PROFILE_STATUSES = new Set(['removed_404', 'not_found', 'gone']);
const EMPTY_TOMBSTONE = Object.freeze({ is_removed_404: false, removed_at: null });

export function parseDualAttrJsonObj(raw) {
  return parseJsonObject(raw, { fallback: null });
}

function pickFirstValidIso(...candidates) {
  for (const val of candidates) {
    if (!val || (typeof val === 'string' && !val.trim())) continue;
    const iso = repoSafeIsoDate(val);
    if (iso) return iso;
  }
  return null;
}

export function detectIsPersonalSignal(nonBizPayload, metaObj = null, { allowPinnerMeta = true } = {}) {
  const nb = parseDualAttrJsonObj(nonBizPayload);
  if (nb) {
    if (nb.is_personal_account === true) return true;
    const cls = String(nb.classification || '').trim().toLowerCase();
    if (cls === 'personal' || cls === 'non_business') return true;
    if (nb.is_personal_account === false) return false;
  }
  if (metaObj && typeof metaObj === 'object' && !Array.isArray(metaObj)) {
    if (metaObj.is_personal_account === true || metaObj.is_non_business === true) return true;
    if (allowPinnerMeta) {
      const pinnerObj = parseDualAttrJsonObj(metaObj.pinner);
      if (pinnerObj && (pinnerObj.is_personal_account === true || pinnerObj.is_business_account === false)) return true;
    }
    const cls = String(metaObj.account_classification || metaObj.classification || '').trim().toLowerCase();
    if (cls === 'personal' || cls === 'non_business') return true;
  }
  return false;
}

/**
 * Resolves business creator `Removed · 404` tombstone state.
 * Reads Phase 3A canonical `metadata.removed_at` first, falling back to legacy
 * `metadata.deleted_at` and `metadata.unavailable_since`.
 */
export function resolveCreatorTombstoneStatus(source = null, explicitMeta = null) {
  const src = (source && typeof source === 'object' && !Array.isArray(source)) ? source : null;
  const meta = parseDualAttrJsonObj(explicitMeta !== null && explicitMeta !== undefined ? explicitMeta : src?.metadata);
  const actStatus = String(src?.activity_status || '').trim().toLowerCase();
  const srcProfStatus = String(src?.profile_status || '').trim().toLowerCase();
  const metaProfStatus = String(meta?.profile_status || '').trim().toLowerCase();
  const isRemoved404 = Boolean(
    src?.is_removed_404 === true ||
    actStatus === 'removed_404' ||
    REMOVED_PROFILE_STATUSES.has(srcProfStatus) ||
    meta?.is_removed_404 === true ||
    REMOVED_PROFILE_STATUSES.has(metaProfStatus)
  );
  if (!isRemoved404) return { ...EMPTY_TOMBSTONE };
  return {
    is_removed_404: true,
    removed_at: pickFirstValidIso(
      src?.removed_at, meta?.removed_at, meta?.deleted_at,
      meta?.unavailable_since, src?.deleted_at, src?.unavailable_since
    )
  };
}

export function pickFirstTombstone(...sources) {
  for (const src of sources) {
    if (!src) continue;
    const resolved = resolveCreatorTombstoneStatus(src, src.metadata);
    if (resolved.is_removed_404) return resolved;
  }
  return { ...EMPTY_TOMBSTONE };
}

function buildCreatorEntityFlags({
  is_verified_merchant = false,
  is_tracked_in_workspace = false,
  is_tracked = false,
  has_creator_studio = false,
  is_campaign_tracked = false,
  is_watchlisted = false,
  is_personal_account = false,
  is_removed_404 = false,
  profile_status = null,
  removed_at = null
}) {
  const isPersonal = Boolean(is_personal_account || String(profile_status || '').toLowerCase() === 'personal');
  const isTracked = Boolean(!isPersonal && (has_creator_studio || is_tracked_in_workspace || is_tracked || is_campaign_tracked || is_watchlisted));
  const isRemoved = Boolean(!isPersonal && (is_removed_404 || String(profile_status || '').toLowerCase() === 'removed_404'));
  const resolvedProfileStatus = isPersonal ? 'personal' : (isRemoved ? 'removed_404' : 'active');
  return {
    is_verified_merchant: Boolean(!isPersonal && is_verified_merchant),
    has_creator_studio: Boolean(!isPersonal && (has_creator_studio || isTracked)),
    is_campaign_tracked: Boolean(!isPersonal && is_campaign_tracked),
    is_watchlisted: Boolean(!isPersonal && is_watchlisted),
    account_kind: isPersonal ? 'personal' : 'business',
    profile_status: resolvedProfileStatus,
    is_tracked_in_workspace: isTracked,
    is_tracked: isTracked,
    is_personal_account: isPersonal,
    is_removed_404: isRemoved,
    removed_at: isRemoved ? pickFirstValidIso(removed_at) : null
  };
}

export function buildOfficialDomainOwnerObject(opts = {}) {
  const cleanHandle = normalizePinterestUsername(opts.username);
  if (!cleanHandle) return null;
  return {
    username: cleanHandle,
    full_name: String(opts.full_name || '').trim(),
    follower_count: Math.max(0, Number(opts.follower_count) || 0),
    ...buildCreatorEntityFlags(opts)
  };
}

export function buildOriginCreatorObject(opts = {}) {
  const cleanHandle = normalizePinterestUsername(opts.username);
  if (!cleanHandle) return null;
  const cleanName = typeof opts.display_name === 'string' && opts.display_name.trim() ? opts.display_name.trim() : null;
  return {
    username: cleanHandle,
    display_name: cleanName,
    profile_url: `https://www.pinterest.com/${cleanHandle}/`,
    avatar_url: decodeSafeOptionalImageUrl(opts.avatar_url || ''),
    follower_count: opts.follower_count !== null && opts.follower_count !== undefined ? toNullableInt(opts.follower_count) : null,
    ...buildCreatorEntityFlags(opts)
  };
}

function pickMetaUserForHandle(mergedMeta, targetHandle, keys) {
  for (const key of keys) {
    const obj = parseDualAttrJsonObj(mergedMeta?.[key]);
    if (!obj) continue;
    const h = normalizePinterestUsername(obj.username);
    if (!targetHandle || !h || h === targetHandle) return obj;
  }
  return null;
}

function resolveDistinctOriginCreatorPayload({ originCreatorUsername, savedByUsername, pin, mergedMeta, precomputed, matchedOriginProfile }) {
  if (!originCreatorUsername || originCreatorUsername === savedByUsername) return null;
  const preRaw = parseDualAttrJsonObj(precomputed?.origin_creator);
  const preOrigin = (preRaw && normalizePinterestUsername(preRaw.username) === originCreatorUsername) ? preRaw : null;
  const originAttrFlags = parseDualAttrJsonObj(pin?.origin_creator_attr_flags);
  const originMeta = pickMetaUserForHandle(mergedMeta, originCreatorUsername, ['native_creator', 'origin_pinner']);
  const originIsPersonal = (preOrigin && typeof preOrigin.is_personal_account === 'boolean')
    ? preOrigin.is_personal_account
    : Boolean(originAttrFlags?.profile_status === 'personal' || detectIsPersonalSignal(pin?.origin_creator_non_biz_payload, originMeta, { allowPinnerMeta: false }));
  const rawTracked = (preOrigin && typeof preOrigin.is_tracked_in_workspace === 'boolean')
    ? preOrigin.is_tracked_in_workspace
    : Boolean(originAttrFlags?.has_creator_studio || pin?.origin_creator_is_tracked);
  const isTracked = Boolean(!originIsPersonal && (rawTracked || Boolean(matchedOriginProfile)));
  const tombstone = originIsPersonal
    ? { ...EMPTY_TOMBSTONE }
    : pickFirstTombstone(
        matchedOriginProfile,
        (pin?.origin_creator_profile_status || pin?.origin_creator_activity_status || pin?.origin_creator_profile_metadata)
          ? { profile_status: pin.origin_creator_profile_status, activity_status: pin.origin_creator_activity_status, deleted_at: pin.origin_creator_deleted_at, metadata: pin.origin_creator_profile_metadata }
          : null,
        preOrigin
      );
  const metaName = originMeta?.full_name ? decodeWireTextOnce(originMeta.full_name, isWireDecoded(originMeta)) : null;
  return buildOriginCreatorObject({
    username: originCreatorUsername,
    display_name: matchedOriginProfile?.display_name ? decodeHtmlEntities(matchedOriginProfile.display_name) : (preOrigin?.display_name || metaName || null),
    avatar_url: matchedOriginProfile?.avatar_url || preOrigin?.avatar_url || originMeta?.image_url || originMeta?.image_medium_url || originMeta?.image_small_url || null,
    follower_count: matchedOriginProfile?.follower_count ?? preOrigin?.follower_count ?? originMeta?.follower_count ?? null,
    is_verified_merchant: Boolean(matchedOriginProfile?.metadata?.is_verified_merchant || preOrigin?.is_verified_merchant || originMeta?.is_verified_merchant),
    has_creator_studio: Boolean(originAttrFlags?.has_creator_studio || isTracked),
    is_campaign_tracked: Boolean(originAttrFlags?.is_campaign_tracked ?? preOrigin?.is_campaign_tracked),
    is_watchlisted: Boolean(originAttrFlags?.is_watchlisted ?? preOrigin?.is_watchlisted),
    is_tracked_in_workspace: isTracked,
    is_personal_account: originIsPersonal,
    is_removed_404: tombstone.is_removed_404,
    removed_at: tombstone.removed_at
  });
}

function resolveOfficialDomainOwnerPayload({
  candidateDomain, pin, masterRecord, mergedMeta, precomputed,
  savedByUsername, savedByIsPersonal, savedByIsTracked, savedByTombstone,
  originCreator, profileIsOwned, profileHandle, creatorProfile, originProfileRaw, originProfileHandle
}) {
  const pinOfficialUsers = [];
  for (const src of [extractDomainOfficialUser(pin), extractDomainOfficialUser(masterRecord), extractDomainOfficialUser({ metadata: mergedMeta })]) {
    if (src) pinOfficialUsers.push(src);
  }
  const wsOwnerObj = parseDualAttrJsonObj(pin?.ws_domain_owner_json);
  const isVerifiedWsOwner = Boolean(
    wsOwnerObj?.username && wsOwnerObj.verified !== false && wsOwnerObj.domain_verified !== false && wsOwnerObj.domainVerified !== false &&
    wsOwnerObj.source !== 'unverified' && wsOwnerObj.source !== 'shared_host_rejected' &&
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

  const resolvedOwner = resolveVerifiedDomainOwner({ domain: candidateDomain, profileVerifiedOwners, pinOfficialUsers });
  if (!resolvedOwner.verified || !resolvedOwner.username) return null;

  const ownerHandle = resolvedOwner.username;
  const matchesSqlOfficial = Boolean(normalizePinterestUsername(pin?.official_owner_handle) === ownerHandle);
  const matchesVerifiedProf = Boolean(normalizePinterestUsername(pin?.verified_domain_owner_username) === ownerHandle);
  const preOwner = precomputed?.official_domain_owner;
  const officialAttrFlags = parseDualAttrJsonObj(pin?.official_owner_attr_flags);
  const matchesPre = Boolean(preOwner && normalizePinterestUsername(preOwner.username) === ownerHandle);
  const matchesCreatorProf = Boolean(profileIsOwned && profileHandle === ownerHandle);
  const matchesOriginProf = Boolean(originProfileRaw && originProfileRaw.id != null && originProfileHandle === ownerHandle);

  const isPersonalAcct = (matchesPre && typeof preOwner.is_personal_account === 'boolean')
    ? preOwner.is_personal_account
    : (matchesSqlOfficial && (officialAttrFlags?.profile_status === 'personal' || pin?.official_owner_non_biz_payload))
        ? (officialAttrFlags?.profile_status === 'personal' || detectIsPersonalSignal(pin.official_owner_non_biz_payload, null, { allowPinnerMeta: false }))
        : (savedByUsername && ownerHandle === savedByUsername
            ? savedByIsPersonal
            : (originCreator && originCreator.username === ownerHandle ? originCreator.is_personal_account : false));

  const rawIsTracked = (matchesPre && typeof preOwner.is_tracked_in_workspace === 'boolean')
    ? preOwner.is_tracked_in_workspace
    : (matchesSqlOfficial && (officialAttrFlags || typeof pin?.official_owner_is_tracked === 'boolean'))
        ? Boolean(officialAttrFlags?.has_creator_studio || pin?.official_owner_is_tracked)
        : (savedByUsername && ownerHandle === savedByUsername
            ? savedByIsTracked
            : (originCreator && originCreator.username === ownerHandle ? originCreator.is_tracked_in_workspace : false));
  const isTrackedInWs = Boolean(!isPersonalAcct && (rawIsTracked || matchesCreatorProf || matchesOriginProf));

  const ownerTombstone = isPersonalAcct
    ? { ...EMPTY_TOMBSTONE }
    : pickFirstTombstone(
        matchesCreatorProf ? creatorProfile : null,
        matchesOriginProf ? originProfileRaw : null,
        (matchesSqlOfficial && (pin?.official_owner_profile_status || pin?.official_owner_activity_status || pin?.official_owner_profile_metadata))
          ? { profile_status: pin.official_owner_profile_status, activity_status: pin.official_owner_activity_status, deleted_at: pin.official_owner_deleted_at, metadata: pin.official_owner_profile_metadata }
          : null,
        (matchesVerifiedProf && (pin?.verified_domain_owner_profile_status || pin?.verified_domain_owner_activity_status || pin?.verified_domain_owner_metadata))
          ? { profile_status: pin.verified_domain_owner_profile_status, activity_status: pin.verified_domain_owner_activity_status, deleted_at: pin.verified_domain_owner_deleted_at, metadata: pin.verified_domain_owner_metadata }
          : null,
        matchesPre ? preOwner : null,
        (savedByUsername && ownerHandle === savedByUsername) ? savedByTombstone : null,
        (originCreator && originCreator.username === ownerHandle) ? originCreator : null
      );

  return buildOfficialDomainOwnerObject({
    username: ownerHandle,
    full_name: resolvedOwner.full_name || '',
    follower_count: resolvedOwner.follower_count ?? 0,
    is_verified_merchant: Boolean(resolvedOwner.is_verified_merchant),
    has_creator_studio: Boolean(officialAttrFlags?.has_creator_studio || isTrackedInWs),
    is_campaign_tracked: Boolean(officialAttrFlags?.is_campaign_tracked ?? preOwner?.is_campaign_tracked),
    is_watchlisted: Boolean(officialAttrFlags?.is_watchlisted ?? preOwner?.is_watchlisted),
    is_tracked_in_workspace: isTrackedInWs,
    is_personal_account: isPersonalAcct,
    is_removed_404: ownerTombstone.is_removed_404,
    removed_at: ownerTombstone.removed_at
  });
}

/**
 * Resolves unified dual attribution (`saved_by_*` vs `origin_creator` vs `official_domain_owner`)
 * across `universal_master_pins`, `trends_cache`, and `competitor_profiles`.
 */
function pickFirstNormalizedHandle(...candidates) {
  for (const raw of candidates) {
    const h = normalizePinterestUsername(raw);
    if (h) return h;
  }
  return null;
}

export function computeDualAttributionPayload({ pin = null, masterRecord = null, candidateDomain = null, creatorProfile = null } = {}) {
  const mergedMeta = { ...(parseDualAttrJsonObj(pin?.metadata) || {}), ...(parseDualAttrJsonObj(masterRecord?.metadata) || {}) };
  const precomputed = parseDualAttrJsonObj(pin?._dual_attribution)
    || parseDualAttrJsonObj(masterRecord?._dual_attribution)
    || parseDualAttrJsonObj(mergedMeta._dual_attribution)
    || null;

  const savedByUsername = (precomputed && Object.prototype.hasOwnProperty.call(precomputed, 'saved_by_username'))
    ? (normalizePinterestUsername(precomputed.saved_by_username) || null)
    : pickFirstNormalizedHandle(
        pin?.pinner_username, masterRecord?.pinner_username, mergedMeta?.pinner?.username,
        pin?.origin_creator_username, masterRecord?.origin_creator_username,
        mergedMeta?.native_creator?.username, mergedMeta?.origin_pinner?.username,
        pin?.creator_username, masterRecord?.creator_username
      );

  const originCreatorUsername = (precomputed && Object.prototype.hasOwnProperty.call(precomputed, 'origin_creator_username'))
    ? (normalizePinterestUsername(precomputed.origin_creator_username) || null)
    : pickFirstNormalizedHandle(
        pin?.origin_creator_username, masterRecord?.origin_creator_username,
        mergedMeta?.native_creator?.username, mergedMeta?.origin_pinner?.username
      );

  const profileIsOwned = Boolean(creatorProfile && creatorProfile.id != null);
  const profileHandle = normalizePinterestUsername(creatorProfile?.username) || null;
  const originProfileRaw = parseDualAttrJsonObj(creatorProfile?.origin_creator_profile);
  const originProfileHandle = normalizePinterestUsername(originProfileRaw?.username) || null;
  const matchedSaverProfile = (profileIsOwned && savedByUsername && profileHandle === savedByUsername) ? creatorProfile : null;
  const matchedOriginProfile = (originCreatorUsername && originProfileRaw && originProfileRaw.id != null && originProfileHandle === originCreatorUsername)
    ? originProfileRaw
    : ((profileIsOwned && originCreatorUsername && profileHandle === originCreatorUsername) ? creatorProfile : null);

  const savedByAttrFlags = parseDualAttrJsonObj(pin?.saved_by_attr_flags);
  const savedByIsPersonal = (precomputed && typeof precomputed.saved_by_is_personal === 'boolean')
    ? precomputed.saved_by_is_personal
    : Boolean(savedByAttrFlags?.profile_status === 'personal' || detectIsPersonalSignal(pin?.saved_by_non_biz_payload, mergedMeta));
  const rawSavedByTracked = (precomputed && typeof precomputed.saved_by_is_tracked === 'boolean')
    ? precomputed.saved_by_is_tracked
    : Boolean(savedByAttrFlags?.has_creator_studio || pin?.saved_by_is_tracked);
  const savedByIsTracked = Boolean(!savedByIsPersonal && (rawSavedByTracked || Boolean(matchedSaverProfile)));

  const savedByStatus = (pin?.saved_by_profile_status || pin?.saved_by_activity_status || pin?.saved_by_profile_metadata)
    ? { profile_status: pin.saved_by_profile_status, activity_status: pin.saved_by_activity_status, deleted_at: pin.saved_by_deleted_at, metadata: pin.saved_by_profile_metadata }
    : null;
  const savedByTombstone = savedByIsPersonal
    ? { ...EMPTY_TOMBSTONE }
    : pickFirstTombstone(
        matchedSaverProfile,
        savedByStatus,
        precomputed?.saved_by_is_removed_404 === true
          ? { is_removed_404: true, removed_at: precomputed.saved_by_removed_at }
          : null
      );

  const originCreator = resolveDistinctOriginCreatorPayload({
    originCreatorUsername, savedByUsername, pin, mergedMeta, precomputed, matchedOriginProfile
  });

  const isSharedHost = Boolean(candidateDomain && isSharedMultiTenantHost(candidateDomain));
  const officialDomainOwner = (candidateDomain && !isSharedHost)
    ? resolveOfficialDomainOwnerPayload({
        candidateDomain, pin, masterRecord, mergedMeta, precomputed,
        savedByUsername, savedByIsPersonal, savedByIsTracked, savedByTombstone,
        originCreator, profileIsOwned, profileHandle, creatorProfile, originProfileRaw, originProfileHandle
      })
    : null;

  return {
    clean_domain: candidateDomain || null,
    is_shared_host: isSharedHost,
    saved_by_username: savedByUsername,
    saved_by_is_personal: savedByIsPersonal,
    saved_by_is_tracked: savedByIsTracked,
    saved_by_has_creator_studio: Boolean(!savedByIsPersonal && (savedByAttrFlags?.has_creator_studio || savedByIsTracked)),
    saved_by_is_campaign_tracked: Boolean(!savedByIsPersonal && (savedByAttrFlags?.is_campaign_tracked ?? precomputed?.saved_by_is_campaign_tracked)),
    saved_by_is_watchlisted: Boolean(!savedByIsPersonal && (savedByAttrFlags?.is_watchlisted ?? precomputed?.saved_by_is_watchlisted)),
    saved_by_is_removed_404: savedByTombstone.is_removed_404,
    saved_by_removed_at: savedByTombstone.removed_at,
    origin_creator_username: originCreatorUsername,
    has_distinct_origin_creator: Boolean(originCreator),
    origin_creator: originCreator,
    official_domain_owner: officialDomainOwner,
    has_distinct_official_domain_owner: Boolean(officialDomainOwner?.username && officialDomainOwner.username !== savedByUsername)
  };
}

/**
 * Pure `domain_summary` builder locked to `#19 §6` / `#14 §7`.
 * Authoritatively nullifies rollup & WHOIS/ads telemetry when `is_linkless === true`
 * (preserving exact 12 linkless keys locked by regression suites).
 */
export function buildDomainSummaryPayload({ pin = null, masterRecord = null, safeCreativeDestUrl = '', creatorProfile = null } = {}) {
  const explicitLinkless = pin?.is_linkless === true || (pin?.is_linkless !== false && masterRecord?.is_linkless === true);
  const candidateDomain = explicitLinkless
    ? null
    : ([pin?.clean_domain, masterRecord?.clean_domain, pin?.domain, masterRecord?.domain, safeCreativeDestUrl]
        .map((val) => normalizeCleanDomain(val || '', { strictFqdn: true, excludeInternal: true }))
        .find(Boolean) || null);

  if (explicitLinkless || !candidateDomain) {
    return {
      is_linkless: true, clean_domain: null, display_label: 'Uploaded by user',
      is_watchlisted: false, has_domain_dossier: false,
      total_pins: null, active_serp_pins: null, catalog_only_pins: null,
      daily_saves_velocity: null, avg_velocity: null, refreshed_at: null, facts: null
    };
  }

  const dualAttr = computeDualAttributionPayload({ pin, masterRecord, candidateDomain, creatorProfile });
  const hasFacts = [
    pin?.df_domain, pin?.df_age_days, pin?.df_age_years, pin?.df_ad_network,
    pin?.df_lookup_status, pin?.df_ads_txt_status, pin?.df_domain_created_at
  ].some((v) => v != null);
  const facts = hasFacts
    ? {
        age_days: toNullableInt(pin.df_age_days),
        age_years: toNullableNum(pin.df_age_years),
        age_status: pin.df_age_status || null,
        domain_created_at: repoSafeIsoDate(pin.df_domain_created_at),
        domain_expires_at: repoSafeIsoDate(pin.df_domain_expires_at),
        lookup_source: pin.df_lookup_source || null,
        lookup_status: pin.df_lookup_status || null,
        ad_network: pin.df_ad_network || null,
        ad_manager_domain: pin.df_ad_manager_domain || null,
        primary_pub_id: pin.df_primary_pub_id || null,
        ads_txt_status: pin.df_ads_txt_status || null
      }
    : null;

  const hasDomainDossier = (pin?.has_domain_dossier !== undefined && pin?.has_domain_dossier !== null)
    ? Boolean(pin.has_domain_dossier)
    : Boolean(Number(pin?.dir_total_pins || 0) > 0 || pin?.domain_is_watchlisted);

  return {
    is_linkless: false,
    clean_domain: candidateDomain,
    display_label: candidateDomain,
    is_shared_host: dualAttr.is_shared_host,
    is_watchlisted: Boolean(pin?.domain_is_watchlisted),
    has_domain_dossier: hasDomainDossier,
    saved_by_username: dualAttr.saved_by_username,
    saved_by_is_personal: dualAttr.saved_by_is_personal,
    saved_by_is_tracked: dualAttr.saved_by_is_tracked,
    official_domain_owner: dualAttr.official_domain_owner,
    has_distinct_official_domain_owner: dualAttr.has_distinct_official_domain_owner,
    total_pins: toNullableInt(pin?.dir_total_pins),
    active_serp_pins: toNullableInt(pin?.dir_active_serp_pins),
    catalog_only_pins: toNullableInt(pin?.dir_catalog_only_pins),
    daily_saves_velocity: normalizeRollupVelocity(pin?.dir_daily_saves_velocity),
    avg_velocity: normalizeRollupVelocity(pin?.dir_avg_velocity),
    refreshed_at: repoSafeIsoDate(pin?.dir_refreshed_at),
    facts
  };
}
