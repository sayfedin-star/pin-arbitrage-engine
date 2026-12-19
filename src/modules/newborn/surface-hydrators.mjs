/**
 * src/modules/newborn/surface-hydrators.mjs
 *
 * Strict Zero-Cookie `PinResource/get` and `UserResource/get` Hydrators (`<= 250 NL`).
 * Re-exports `pretriageCandidatesWithPidgets` from `./surface-pidgets-pretriage.mjs`.
 * Preserves child repin save/repin counts authoritatively on `cleanId` (P0-4) while
 * attaching `root_save_count`/`root_repin_count` in metadata and `root_pin` on the envelope.
 */

import {
  parseCleanMetric,
  safeString,
  sanitizeDestinationUrl,
  normalizeDomain,
  findPinInTree
} from '../../core/pinterest/pins.mjs';
import { extractPwsInitialProps } from '../../core/pinterest/index.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { isOrganicLinklessDomain } from '../../domain/normalizers-linkless.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { extractUsernameFromProfileUrl } from './surface-normalizers-helpers.mjs';
import { normalizeSurfaceCandidatePin } from './surface-normalizers.mjs';
import { pretriageCandidatesWithPidgets } from './surface-pidgets-pretriage.mjs';

export { pretriageCandidatesWithPidgets };

/**
 * Strict Zero-Cookie `PinResource/get` Hydrator (`hydratePinZeroCookie`).
 */
export async function hydratePinZeroCookie(
  pinId,
  router,
  { _depth = 0, rootPinCache = null, nowMs = Date.now(), resolveRootPin = false, signal = null } = {}
) {
  const cleanId = String(pinId || '').trim();
  if (!isValidPinId(cleanId)) return { ok: false, pin_id: cleanId, pin: null, error: 'invalid_pin_id' };

  const sourceUrl = `/pin/${cleanId}/`;
  const dataParam = encodeURIComponent(JSON.stringify({ options: { id: cleanId, field_set_key: 'detailed' }, context: {} }));
  const url = `https://www.pinterest.com/resource/PinResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${dataParam}`;

  const res = await router.requestJson(url, { endpointKey: 'pin_resource', sourceUrl, handler: 'www/pin/[id].js', signal });
  let rawPin = res.data?.resource_response?.data || res.data?.data || null;
  const pinResourceChecked = Boolean(rawPin && typeof rawPin === 'object');
  let confirmedDeleted = res.status === 404 || res.status === 410;

  if ((!rawPin || typeof rawPin !== 'object') && res.status !== 429 && res.status !== 404 && res.status !== 410 && !signal?.aborted) {
    const ssrRes = await router.requestJson(`https://www.pinterest.com/pin/${cleanId}/`, {
      endpointKey: 'ssr_page_zero_cookie',
      isDocumentHtml: true,
      referer: 'https://www.pinterest.com/',
      signal
    });
    if (ssrRes.status === 404 || ssrRes.status === 410) {
      confirmedDeleted = true;
    } else if (ssrRes.ok && typeof ssrRes.data === 'string') {
      rawPin = findPinInTree(extractPwsInitialProps(ssrRes.data), cleanId);
    }
  }

  if (!rawPin || typeof rawPin !== 'object') {
    return {
      ok: false,
      status: res.status || 404,
      confirmed_deleted: confirmedDeleted,
      is_deleted: confirmedDeleted,
      deleted_status: confirmedDeleted ? 'archived_404' : null,
      pin_id: cleanId,
      pin: null,
      error: confirmedDeleted ? 'pin_deleted_404' : (res.error || 'pin_not_found')
    };
  }

  const normalized = normalizeSurfaceCandidatePin({ ...rawPin, id: cleanId }, { surface: null, is_hydration_overlay: true, is_hydrated: true });
  if (!normalized) return { ok: false, status: 422, pin_id: cleanId, pin: null, error: 'invalid_pin_payload' };

  let resolvedRootPin = null;

  if (_depth === 0 && resolveRootPin === true) {
    const explicitOrigin = (normalized.origin_pin_id && normalized.origin_pin_id !== cleanId) ? normalized.origin_pin_id : null;
    const needsRootUnwrap = Boolean(normalized.is_repin || explicitOrigin);
    const explicitCanonical = (needsRootUnwrap && normalized.canonical_pin_id && normalized.canonical_pin_id !== cleanId) ? normalized.canonical_pin_id : null;
    const repinFallbackCanonical = (needsRootUnwrap && !explicitOrigin && !explicitCanonical && normalized.aggregated_pin_data_id && normalized.aggregated_pin_data_id !== cleanId) ? normalized.aggregated_pin_data_id : null;
    const rootTargetId = explicitOrigin || explicitCanonical || repinFallbackCanonical;

    if (needsRootUnwrap && rootTargetId) {
      let rootRes = rootPinCache?.get?.(rootTargetId) || null;
      if (!rootRes) {
        rootRes = await hydratePinZeroCookie(rootTargetId, router, { _depth: 1, rootPinCache, nowMs, resolveRootPin: false, signal });
        if (rootPinCache && typeof rootPinCache.set === 'function') rootPinCache.set(rootTargetId, rootRes);
      }

      const rootPin = rootRes?.ok ? rootRes.pin : null;
      if (rootPin) resolvedRootPin = rootPin;
      if (rootPin && rootPin.created_at_pinterest) {
        const childMs = normalized.created_at_pinterest ? Date.parse(normalized.created_at_pinterest) : NaN;
        const rootMs = Date.parse(rootPin.created_at_pinterest);
        const trueCreatedMs = Number.isFinite(childMs) && Number.isFinite(rootMs) ? Math.min(childMs, rootMs) : rootMs;
        if (Number.isFinite(trueCreatedMs)) {
          normalized.created_at_pinterest = new Date(trueCreatedMs).toISOString();
          normalized.age_days = Math.max(0.05, Math.round(((nowMs - trueCreatedMs) / 86_400_000) * 10) / 10);
          normalized.root_pin_id = resolveNonSelfRootPinId(rootTargetId, cleanId);
          normalized.canonical_pin_id = resolveNonSelfRootPinId(rootTargetId, cleanId);
          normalized.root_age_verified = true;
          normalized.is_repin = true;

          // P0-4: Keep child `save_count`/`repin_count` strictly authoritative to `cleanId`.
          // Record root metrics separately in `normalized.metadata` (`root_save_count`/`root_repin_count`).
          const rootMetaPatch = {};
          if (rootPin.save_count !== null && rootPin.save_count !== undefined) {
            rootMetaPatch.root_save_count = Number(rootPin.save_count);
          }
          if (rootPin.repin_count !== null && rootPin.repin_count !== undefined) {
            rootMetaPatch.root_repin_count = Number(rootPin.repin_count);
          }
          if (Object.keys(rootMetaPatch).length > 0) {
            normalized.metadata = {
              ...(normalized.metadata && typeof normalized.metadata === 'object' ? normalized.metadata : {}),
              ...rootMetaPatch
            };
          }

          if (Array.isArray(rootPin.visual_annotations) && rootPin.visual_annotations.length > 0) {
            const mergedAnns = new Map();
            for (const a of [...(normalized.visual_annotations || []), ...rootPin.visual_annotations]) {
              const name = String(typeof a === 'string' ? a : (a?.name || '')).trim();
              if (!name) continue;
              const k = name.toLowerCase();
              if (!mergedAnns.has(k)) mergedAnns.set(k, typeof a === 'string' ? { name, url: null, idea_id: null } : { ...a });
            }
            normalized.visual_annotations = Array.from(mergedAnns.values()).slice(0, MAX_VISUAL_ANNOTATION_TAGS);
          }
          if (!normalized.title && rootPin.title) normalized.title = rootPin.title;
          if (!normalized.image_url && rootPin.image_url) normalized.image_url = rootPin.image_url;
          if (!normalized.destination_url && rootPin.destination_url) {
            normalized.destination_url = rootPin.destination_url;
            normalized.clean_domain = rootPin.clean_domain;
            normalized.is_linkless = rootPin.is_linkless;
          }
          if (!normalized.domain_official_user && rootPin.domain_official_user) {
            normalized.domain_official_user = rootPin.domain_official_user;
          }
          if (!normalized.origin_creator_username && (rootPin.origin_creator_username || rootPin.pinner_username)) {
            normalized.origin_creator_username = rootPin.origin_creator_username || rootPin.pinner_username;
            normalized.origin_creator_full_name = rootPin.origin_creator_full_name || rootPin.pinner_full_name || normalized.origin_creator_full_name;
            normalized.origin_creator_followers = rootPin.origin_creator_followers ?? rootPin.pinner_followers ?? normalized.origin_creator_followers;
            normalized.effective_creator_username = normalized.origin_creator_username;
            normalized.effective_creator_followers = normalized.origin_creator_followers ?? normalized.effective_creator_followers;
          }
        } else {
          normalized.root_age_verified = false;
          normalized.created_at_pinterest = null;
          normalized.age_days = null;
          normalized.repin_root_unverified = true;
        }
      } else {
        normalized.root_age_verified = false;
        normalized.created_at_pinterest = null;
        normalized.age_days = null;
        normalized.repin_root_unverified = true;
      }
    } else if (needsRootUnwrap) {
      normalized.root_age_verified = false;
      normalized.created_at_pinterest = null;
      normalized.age_days = null;
      normalized.repin_root_unverified = true;
    } else {
      normalized.root_pin_id = resolveNonSelfRootPinId(normalized.root_pin_id, cleanId);
      normalized.root_age_verified = Boolean(normalized.created_at_pinterest);
    }
  } else {
    normalized.root_pin_id = resolveNonSelfRootPinId(normalized.root_pin_id, cleanId);
    normalized.root_age_verified = Boolean(normalized.created_at_pinterest);
    normalized.repin_root_unverified = false;
  }

  normalized.is_hydrated = true;
  normalized.pin_resource_checked = pinResourceChecked;
  return { ok: true, status: 200, pin_id: cleanId, pin: normalized, root_pin: resolvedRootPin };
}

/**
 * Strict Zero-Cookie `UserResource/get` Hydrator (`hydrateUserZeroCookie`).
 */
export async function hydrateUserZeroCookie(username, router, { signal = null } = {}) {
  const cleanUser = extractUsernameFromProfileUrl('', username);
  if (!cleanUser) return { ok: false, username: '', user: null, error: 'invalid_username' };

  const sourceUrl = `/${cleanUser}/`;
  const dataParam = encodeURIComponent(JSON.stringify({ options: { username: cleanUser, field_set_key: 'profile' }, context: {} }));
  const url = `https://www.pinterest.com/resource/UserResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${dataParam}`;

  const res = await router.requestJson(url, { endpointKey: 'user_resource', sourceUrl, handler: 'www/[username]/index.js', signal });
  let data = res.data?.resource_response?.data || res.data?.data || null;

  if ((!data || typeof data !== 'object') && !signal?.aborted && res?.status !== 429) {
    const ssrRes = await router.requestJson(`https://www.pinterest.com/${cleanUser}/`, {
      endpointKey: 'ssr_page_zero_cookie',
      isDocumentHtml: true,
      referer: 'https://www.pinterest.com/',
      signal
    });
    if (ssrRes.ok && typeof ssrRes.data === 'string') {
      const props = extractPwsInitialProps(ssrRes.data);
      const usersMap = props?.initialReduxState?.users || props?.props?.initialReduxState?.users || {};
      for (const u of Object.values(usersMap)) {
        if (u && typeof u === 'object' && String(u.username || '').toLowerCase() === cleanUser) {
          data = u;
          break;
        }
      }
    }
  }

  if (!data || typeof data !== 'object') {
    return { ok: false, status: res.status || 404, username: cleanUser, user: null, error: res.error || 'user_not_found' };
  }

  const followerCount = parseCleanMetric(data.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const monthlyReach = parseCleanMetric(data.profile_reach ?? data.monthly_reach ?? data.reach ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const profileViews = parseCleanMetric(data.profile_views ?? data.monthly_views ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const pinCount = parseCleanMetric(data.pin_count ?? data.total_pins ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const boardCount = parseCleanMetric(data.board_count ?? data.total_boards ?? 0, 0, { preserveCeiling: true, cap: 0 });
  const websiteUrl = sanitizeDestinationUrl(safeString(data.website_url || data.domain_url || '')) || null;
  const rawDom = websiteUrl ? normalizeDomain('', websiteUrl) : '';
  const cleanDomain = (rawDom && !isOrganicLinklessDomain(rawDom)) ? rawDom : null;

  let accountCreatedAt = null;
  if (data.created_at) {
    const d = new Date(data.created_at);
    if (!Number.isNaN(d.getTime())) accountCreatedAt = d.toISOString();
  }

  return {
    ok: true,
    status: 200,
    username: cleanUser,
    user: {
      username: cleanUser,
      display_name: decodeHtmlEntities(safeString(data.full_name || cleanUser)),
      avatar_url: data.image_xlarge_url || data.image_large_url || data.image_medium_url || null,
      website_url: websiteUrl,
      clean_domain: cleanDomain,
      follower_count: followerCount,
      monthly_reach: monthlyReach,
      total_audience: monthlyReach,
      profile_views: profileViews,
      impressions: profileViews,
      pin_count: pinCount,
      board_count: boardCount,
      account_created_at: accountCreatedAt,
      domain_verified: (data.domain_verified ?? data.domainVerified ?? data.website_verified) === true,
      is_verified_merchant: (data.is_verified_merchant ?? data.isVerifiedMerchant) === true
    }
  };
}
