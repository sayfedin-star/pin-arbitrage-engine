/**
 * src/modules/newborn/surface-hydrators.mjs
 *
 * Strict Zero-Cookie Pidgets Pre-Triage, PinResource Hydrator, and UserResource Hydrator (`< 500 LOC`).
 * Extracts `pinner.{follower_count, pin_count}` and computes `outlier_ratio = saves / GREATEST(follower_count, 50)`
 * directly from the 50-pin Pidgets batch at zero extra requests.
 */

import { Semaphore, chunkArray } from '../../utils.mjs';
import {
  parseCleanMetric,
  safeString,
  sanitizeDestinationUrl,
  normalizeDomain,
  findPinInTree
} from '../../core/pinterest/pins.mjs';
import {
  CircuitBreakerOpenError,
  globalPidgetsCircuitBreaker,
  extractPwsInitialProps
} from '../../core/pinterest/index.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS } from '../../domain/pin-intelligence-titles.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { extractUsernameFromProfileUrl } from './surface-normalizers-helpers.mjs';
import { normalizeSurfaceCandidatePin } from './surface-normalizers.mjs';

/**
 * 50x Batch Pre-Triage via `widgets.pinterest.com/v3/pidgets/pins/info/` (STRICT ZERO-COOKIE,
 * parallelized with Semaphore(6)). Extracts `repin_count`, explicit `saves`, `pinner.{follower_count, pin_count}`,
 * `outlier_ratio`, and board context at zero extra requests.
 */
export async function pretriageCandidatesWithPidgets(
  pinIds,
  router,
  { concurrency = 6, onBatchProgress = null, signal = null } = {}
) {
  const uniqueIds = Array.from(new Set((pinIds || []).map((id) => String(id || '').trim()).filter(isValidPinId)));
  const enrichmentMap = new Map();
  enrichmentMap.rateLimited = false;
  enrichmentMap.breakerOpen = false;
  enrichmentMap.failedBatches = 0;
  enrichmentMap.lastStatus = null;
  enrichmentMap.retryAfter = null;
  if (uniqueIds.length === 0) return enrichmentMap;

  const activePidgetsBreaker = router?.pidgetsBreaker || globalPidgetsCircuitBreaker;
  const slices = chunkArray(uniqueIds, 50);
  const sem = new Semaphore(Math.max(1, Math.min(8, Number(concurrency) || 6)));
  let completedBatches = 0;
  let rateLimited = false;
  let breakerOpened = false;
  let failedBatches = 0;
  let lastStatus = null;
  let lastRetryAfter = null;

  await Promise.all(
    slices.map((slice) => sem.run(async () => {
      if (signal?.aborted || breakerOpened) return;
      if (
        activePidgetsBreaker &&
        activePidgetsBreaker.state === 'OPEN' &&
        (activePidgetsBreaker.getRemainingCooldownMs?.() ?? 0) > 0
      ) {
        breakerOpened = true;
        rateLimited = true;
        return;
      }

      const requestedSliceSet = new Set(slice);
      const url = `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${slice.join(',')}`;
      let res;
      try {
        res = await router.requestJson(url, { endpointKey: 'pidgets', referer: 'https://www.pinterest.com/', signal });
      } catch (err) {
        if (err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN') {
          breakerOpened = true;
          rateLimited = true;
          failedBatches++;
          lastStatus = 429;
          return;
        }
        throw err;
      }

      completedBatches++;
      if (!res?.ok || !res?.data) {
        failedBatches++;
        const status = Number(res?.status || 0);
        const retryAfter = res?.retryAfter ?? res?.headers?.get?.('retry-after') ?? null;
        if (status > 0) lastStatus = status;
        if (retryAfter !== null && retryAfter !== undefined) lastRetryAfter = retryAfter;
        if (status === 429 || status === 403 || status >= 500) {
          if (!res?.breakerRecorded) activePidgetsBreaker?.recordFailure?.(status, null, retryAfter);
          if (status === 429) rateLimited = true;
          if (activePidgetsBreaker?.state === 'OPEN') {
            breakerOpened = true;
            rateLimited = true;
          }
        }
        if (typeof onBatchProgress === 'function' && (completedBatches % 5 === 0 || completedBatches === slices.length)) {
          await onBatchProgress({ completedBatches, totalBatches: slices.length, enrichedCount: enrichmentMap.size });
        }
        return;
      }

      const rawList = Array.isArray(res.data?.data) ? res.data.data : (res.data?.data?.pins || []);

      for (const p of rawList) {
        const pid = String(p?.id || '').trim();
        if (!isValidPinId(pid) || !requestedSliceSet.has(pid)) continue;

        const pinnerUsername = extractUsernameFromProfileUrl(p.pinner?.profile_url || '', p.pinner?.username || '');
        const nativeCreatorUsername = extractUsernameFromProfileUrl(p.native_creator?.profile_url || '', p.native_creator?.username || '');
        const rawSaves = p.aggregated_pin_data?.aggregated_stats?.saves ?? p.aggregated_stats?.saves ?? p.save_count ?? null;
        const saveCount = rawSaves !== null && rawSaves !== undefined ? parseCleanMetric(rawSaves, null, { preserveCeiling: true }) : null;
        const rawRepins = p.repin_count ?? p.repins ?? null;
        const repinCount = rawRepins !== null && rawRepins !== undefined ? parseCleanMetric(rawRepins, null, { preserveCeiling: true }) : null;

        const pinnerFollowers = p.pinner?.follower_count !== undefined && p.pinner?.follower_count !== null
          ? parseCleanMetric(p.pinner.follower_count, null, { preserveCeiling: true, cap: 0 })
          : null;
        const pinnerPinCount = p.pinner?.pin_count !== undefined && p.pinner?.pin_count !== null
          ? parseCleanMetric(p.pinner.pin_count, null, { preserveCeiling: true, cap: 0 })
          : null;
        const effectiveCreator = nativeCreatorUsername || pinnerUsername || null;
        const sameCreator = !nativeCreatorUsername || nativeCreatorUsername.toLowerCase() === (pinnerUsername || '').toLowerCase();
        const effectiveFollowers = sameCreator ? pinnerFollowers : null;
        const outlierSavesBase = saveCount !== null ? saveCount : repinCount;
        const outlierRatio = (pinnerFollowers !== null && outlierSavesBase !== null)
          ? Math.round((outlierSavesBase / Math.max(50, pinnerFollowers)) * 100) / 100
          : null;

        const rawLink = safeString(p.link || p.rich_metadata?.url || '');
        const destUrl = sanitizeDestinationUrl(rawLink) || null;
        const dom = normalizeDomain(p.domain || '', destUrl);
        const isLinkless = Boolean(
          !destUrl || !dom || ['uploaded by user', 'uploaded by pinner', 'pinterest.com', 'www.pinterest.com', 'pin.it'].includes(dom.toLowerCase())
        );
        const standardImg = p.images?.['736x']?.url || p.images?.['564x']?.url || p.images?.['236x']?.url || '';
        const originPinRaw = String(p.origin_pin?.id ?? p.originPin?.id ?? '').trim();
        const originPinId = isValidPinId(originPinRaw) ? originPinRaw : null;
        const domainOfficialUser = extractDomainOfficialUser(p);

        enrichmentMap.set(pid, {
          pin_id: pid,
          origin_pin_id: originPinId,
          title: decodeHtmlEntities(safeString(p.title || p.rich_metadata?.title || '')),
          description: decodeHtmlEntities(safeString(p.description || '')),
          alt_text: decodeHtmlEntities(safeString(p.auto_alt_text || p.alt_text || '')) || null,
          image_url: standardImg,
          dominant_color: p.dominant_color || '#888888',
          destination_url: destUrl,
          clean_domain: isLinkless ? null : dom,
          is_linkless: isLinkless,
          domain_official_user: domainOfficialUser,
          pinner_username: pinnerUsername || null,
          pinner_full_name: decodeHtmlEntities(safeString(p.pinner?.full_name || '')) || null,
          pinner_followers: pinnerFollowers,
          pinner_pin_count: pinnerPinCount,
          creator_pin_count: pinnerPinCount,
          origin_creator_username: nativeCreatorUsername || null,
          origin_creator_full_name: decodeHtmlEntities(safeString(p.native_creator?.full_name || p.origin_pinner?.full_name || '')) || null,
          effective_creator_username: effectiveCreator,
          effective_creator_followers: effectiveFollowers,
          outlier_ratio: outlierRatio,
          is_repin: Boolean((originPinId && originPinId !== pid) || (nativeCreatorUsername && pinnerUsername && nativeCreatorUsername !== pinnerUsername)),
          board_id: safeString(p.board?.id || '') || null,
          board_name: decodeHtmlEntities(safeString(p.board?.name || '')) || null,
          board_url: formatPinterestBoardUrl(p.board?.url || '') || null,
          pin_board_name: decodeHtmlEntities(safeString(p.board?.name || '')) || null,
          pin_board_url: formatPinterestBoardUrl(p.board?.url || '') || null,
          board_pin_count: p.board?.pin_count !== undefined && p.board?.pin_count !== null ? parseCleanMetric(p.board.pin_count, null, { preserveCeiling: true, cap: 0 }) : null,
          board_follower_count: p.board?.follower_count !== undefined && p.board?.follower_count !== null ? parseCleanMetric(p.board.follower_count, null, { preserveCeiling: true, cap: 0 }) : null,
          save_count: saveCount,
          has_explicit_saves: saveCount !== null,
          repin_count: repinCount,
          has_explicit_repins: repinCount !== null,
          has_pidgets_repins: repinCount !== null,
          is_video: Boolean(p.is_video || p.videos),
          is_hydrated: false
        });
      }

      if (typeof onBatchProgress === 'function' && (completedBatches % 5 === 0 || completedBatches === slices.length)) {
        await onBatchProgress({ completedBatches, totalBatches: slices.length, enrichedCount: enrichmentMap.size });
      }
    }))
  );

  enrichmentMap.rateLimited = rateLimited;
  enrichmentMap.breakerOpen = breakerOpened;
  enrichmentMap.failedBatches = failedBatches;
  enrichmentMap.lastStatus = lastStatus;
  enrichmentMap.retryAfter = lastRetryAfter;
  return enrichmentMap;
}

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

          if (rootPin.repin_count !== null && rootPin.repin_count !== undefined) {
            normalized.repin_count = normalized.repin_count != null ? Math.max(Number(normalized.repin_count), Number(rootPin.repin_count)) : Number(rootPin.repin_count);
            normalized.has_explicit_repins = true;
          }
          if (rootPin.save_count !== null && rootPin.save_count !== undefined) {
            normalized.save_count = normalized.save_count != null ? Math.max(Number(normalized.save_count), Number(rootPin.save_count)) : Number(rootPin.save_count);
            normalized.has_explicit_saves = true;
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
  return { ok: true, status: 200, pin_id: cleanId, pin: normalized };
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
  const cleanDomain = (rawDom && !['uploaded by user', 'pinterest.com', 'www.pinterest.com'].includes(rawDom.toLowerCase())) ? rawDom : null;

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
