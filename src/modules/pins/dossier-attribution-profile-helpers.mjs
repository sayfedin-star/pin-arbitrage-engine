/**
 * src/modules/pins/dossier-attribution-profile-helpers.mjs
 *
 * Extracted creator profile tombstone, personal-account signal detection,
 * and entity flag builders for `dossier-attribution-helpers.mjs` (`< 160 LOC`, 0 SCCs).
 */

import { parseJsonObject } from '../../utils.mjs';
import { toNullableInt } from '../../lib/validators.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { repoSafeIsoDate, decodeSafeOptionalImageUrl } from './dossier-normalizers.mjs';

const REMOVED_PROFILE_STATUSES = new Set(['removed_404', 'not_found', 'gone']);
export const EMPTY_TOMBSTONE = Object.freeze({ is_removed_404: false, removed_at: null });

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
 * Resolves business creator `Removed · 404` tombstone state using `profile_status`
 * (`metadata.removed_at` with legacy `deleted_at` / `unavailable_since` fallback).
 */
export function resolveCreatorTombstoneStatus(source = null, explicitMeta = null) {
  const src = (source && typeof source === 'object' && !Array.isArray(source)) ? source : null;
  const meta = parseDualAttrJsonObj(explicitMeta !== null && explicitMeta !== undefined ? explicitMeta : src?.metadata);
  const srcProfStatus = String(src?.profile_status || '').trim().toLowerCase();
  const metaProfStatus = String(meta?.profile_status || '').trim().toLowerCase();
  const isRemoved404 = Boolean(
    src?.is_removed_404 === true ||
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
  has_creator_studio,
  is_campaign_tracked = false,
  is_watchlisted = false,
  is_personal_account = false,
  is_removed_404 = false,
  profile_status = null,
  removed_at = null
}) {
  const isPersonal = Boolean(is_personal_account || String(profile_status || '').toLowerCase() === 'personal');
  const isTracked = Boolean(!isPersonal && (has_creator_studio === true || is_tracked_in_workspace || is_tracked || is_campaign_tracked || is_watchlisted));
  const isRemoved = Boolean(!isPersonal && (is_removed_404 || String(profile_status || '').toLowerCase() === 'removed_404'));
  const resolvedProfileStatus = isPersonal ? 'personal' : (isRemoved ? 'removed_404' : 'active');
  const hasStudio = (isPersonal || isRemoved)
    ? false
    : (typeof has_creator_studio === 'boolean' ? has_creator_studio : isTracked);
  return {
    is_verified_merchant: Boolean(!isPersonal && is_verified_merchant),
    has_creator_studio: hasStudio,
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
