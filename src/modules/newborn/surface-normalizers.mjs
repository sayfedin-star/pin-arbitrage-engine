/**
 * src/modules/newborn/surface-normalizers.mjs
 *
 * Newborn surface candidate normalization (`< 350 LOC`).
 * Resolves authentic titles via `L0` `pin-title-engine.mjs` and re-exports
 * `mergeCandidatePinRecords` (`./surface-merge.mjs`) and helpers (`./surface-normalizers-helpers.mjs`).
 */

import {
  formatPin,
  parseCleanMetric,
  safeString,
  sanitizeDestinationUrl,
  normalizeDomain
} from '../../core/pinterest/pins.mjs';
import { isValidPinId } from '../../http/security-and-response.mjs';
import {
  decodeHtmlEntities,
  normalizeCanonicalCreationMethod
} from '../../domain/normalizers.mjs';
import {
  isOrganicLinklessDomain,
  deriveIsLinkless
} from '../../domain/normalizers-linkless.mjs';
import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { isTrueIdeaPin, hasValidVideoSignal } from '../../domain/pin-format.mjs';
import { extractAuthenticPinTitle, isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { extractDomainOfficialUser } from '../../domain/verified-domain-ownership.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import {
  resolveGuestPinsFourTier
} from '../pins/guest-pin-resolver.mjs';
import {
  extractUsernameFromProfileUrl,
  boardMatchesSeedQuery,
  parseBoardPath,
  parseSmartHuntInput,
  extractBookmark,
  extractPinAnnotationsDetailed
} from './surface-normalizers-helpers.mjs';
import { mergeCandidatePinRecords } from './surface-merge.mjs';

export {
  boardMatchesSeedQuery,
  parseBoardPath,
  parseSmartHuntInput,
  extractBookmark,
  mergeCandidatePinRecords
};

const SKIPPED_NON_PIN_TYPES = new Set([
  'board', 'user', 'interest', 'interstitial', 'story', 'module', 'guide', 'collection'
]);

/**
 * Normalizes a raw Pinterest pin object from any surface into a Newborn candidate record,
 * strictly separating `pinner` vs `origin_creator`, preserving `save_count = null` when
 * unhydrated, and rejecting non-Snowflake (`e1_`) or ad stubs.
 */
export function normalizeSurfaceCandidatePin(rawPin, context = {}) {
  if (!rawPin || typeof rawPin !== 'object') return null;
  if (isCommercialOrAdPin(rawPin)) return null;
  if (SKIPPED_NON_PIN_TYPES.has(rawPin.type)) return null;

  const rawId = String(rawPin.id ?? rawPin.pin_id ?? rawPin.entityId ?? '').trim();
  if (!isValidPinId(rawId)) return null;

  const isHydratedRepinSource = Boolean(
    context.is_hydrated === true ||
    context.has_hydrated_repins === true ||
    rawPin.is_hydrated === true ||
    rawPin._repin_source === 'pidgets'
  );
  const formatted = formatPin({
    ...rawPin,
    id: rawId,
    ...(!isHydratedRepinSource ? { _repin_unhydrated: true } : {})
  });
  const pinnerRaw = rawPin.pinner || rawPin.closeupUnifiedAttribution || {};
  const pinnerUsername = extractUsernameFromProfileUrl(
    pinnerRaw.profile_url || pinnerRaw.url || '',
    pinnerRaw.username || formatted?.pinner?.username || ''
  );
  const rawPinnerFullName = safeString(pinnerRaw.full_name || pinnerRaw.fullName || '');
  const pinnerFullName = rawPinnerFullName ? decodeHtmlEntities(rawPinnerFullName) : safeString(formatted?.pinner?.full_name || '');
  const pinnerFollowersRaw = pinnerRaw.follower_count ?? pinnerRaw.followerCount ?? null;
  const pinnerFollowers = pinnerFollowersRaw !== null && pinnerFollowersRaw !== undefined
    ? parseCleanMetric(pinnerFollowersRaw, null, { preserveCeiling: true, cap: 0 })
    : null;
  const pinnerPinCountRaw = pinnerRaw.pin_count ?? pinnerRaw.pinCount ?? null;
  const pinnerPinCount = pinnerPinCountRaw !== null && pinnerPinCountRaw !== undefined
    ? parseCleanMetric(pinnerPinCountRaw, null, { preserveCeiling: true, cap: 0 })
    : null;

  const originRaw =
    rawPin.origin_pinner ||
    rawPin.originPinner ||
    rawPin.native_creator ||
    rawPin.nativeCreator ||
    (rawPin.creator && rawPin.creator.username && rawPin.creator.username !== pinnerUsername ? rawPin.creator : null) ||
    null;

  const originUsername = originRaw
    ? extractUsernameFromProfileUrl(originRaw.profile_url || originRaw.url || '', originRaw.username || '')
    : '';
  const originFullName = originRaw ? decodeHtmlEntities(safeString(originRaw.full_name || originRaw.fullName || '')) : '';
  const originFollowersRaw = originRaw ? (originRaw.follower_count ?? originRaw.followerCount ?? null) : null;
  const originFollowers = originFollowersRaw !== null && originFollowersRaw !== undefined
    ? parseCleanMetric(originFollowersRaw, null, { preserveCeiling: true, cap: 0 })
    : null;

  const effectiveUsername = originUsername || pinnerUsername || '';
  const effectiveFollowers = originUsername ? (originFollowers ?? pinnerFollowers) : (pinnerFollowers ?? originFollowers);

  const explicitOriginRaw = String(rawPin.origin_pin?.id ?? rawPin.originPin?.id ?? '').trim();
  const originPinId = isValidPinId(explicitOriginRaw) ? explicitOriginRaw : null;
  const isRepin = Boolean(
    rawPin.is_repin ||
    rawPin.isRepin ||
    (originPinId && originPinId !== rawId) ||
    (originUsername && pinnerUsername && originUsername !== pinnerUsername)
  );

  const hasDirectRawLink = Boolean(rawPin.link || rawPin.destination_url);
  const destinationUrl = hasDirectRawLink
    ? (formatted?.link || null)
    : (sanitizeDestinationUrl(safeString(rawPin.rich_metadata?.url || formatted?.link || '')) || null);
  const cleanDomainRaw = (hasDirectRawLink && formatted?.domain)
    ? formatted.domain
    : normalizeDomain(rawPin.domain || '', destinationUrl);
  const isLinkless = Boolean(
    !destinationUrl ||
    rawPin.is_go_linkless ||
    rawPin.isGoLinkless ||
    isOrganicLinklessDomain(cleanDomainRaw) ||
    deriveIsLinkless({ domain: cleanDomainRaw, destination_url: destinationUrl })
  );
  const cleanDomain = isLinkless ? null : cleanDomainRaw;

  const detailedAnnotations = extractPinAnnotationsDetailed(rawPin);
  const boardObj = rawPin.board || {};
  const isBoardDiscoverySurface = context.surface === 'board_more_ideas' || context.surface === 'board_feed';
  const discoveryBoardName = isBoardDiscoverySurface
    ? (decodeHtmlEntities(safeString(context.discovery_board_name || context.board_name || '')) || null)
    : (decodeHtmlEntities(safeString(context.discovery_board_name || '')) || null);
  const discoveryBoardUrl = (isBoardDiscoverySurface
    ? formatPinterestBoardUrl(context.discovery_board_url || context.board_url || '')
    : formatPinterestBoardUrl(context.discovery_board_url || '')) || null;
  const rawPinBoardName = safeString(boardObj.name || '');
  const pinBoardName = (rawPinBoardName ? decodeHtmlEntities(rawPinBoardName) : safeString(formatted?.board_name || '')) || null;
  const pinBoardUrl = formatPinterestBoardUrl(safeString(boardObj.url || formatted?.board_url || '')) || null;

  const boardId = safeString(boardObj.id || boardObj.entityId || context.board_id || formatted?.board_id || '') || null;
  const boardName = discoveryBoardName || pinBoardName || decodeHtmlEntities(safeString(context.board_name || '')) || null;
  const boardUrl = discoveryBoardUrl || pinBoardUrl || formatPinterestBoardUrl(safeString(context.board_url || '')) || null;
  const rawBoardPins = boardObj.pin_count ?? boardObj.pinCount ?? context.board_pin_count ?? null;
  const boardPinCount = rawBoardPins !== null && rawBoardPins !== undefined ? parseCleanMetric(rawBoardPins, null, { preserveCeiling: true, cap: 0 }) : null;
  const rawBoardFollowers = boardObj.follower_count ?? boardObj.followerCount ?? context.board_follower_count ?? null;
  const boardFollowerCount = rawBoardFollowers !== null && rawBoardFollowers !== undefined ? parseCleanMetric(rawBoardFollowers, null, { preserveCeiling: true, cap: 0 }) : null;

  let boardOrderModifiedAt = null;
  const rawBoardMod = boardObj.board_order_modified_at || boardObj.boardOrderModifiedAt || context.board_order_modified_at || null;
  if (rawBoardMod) {
    const bd = new Date(rawBoardMod);
    if (!Number.isNaN(bd.getTime())) boardOrderModifiedAt = bd.toISOString();
  }

  const saveCount = formatted?.has_explicit_saves ? formatted.save_count : null;
  const repinCount = formatted?.has_explicit_repins ? formatted.repin_count : null;
  const rawCommentCount = rawPin.comment_count ?? rawPin.total_comment_count ?? rawPin.comments_count ?? rawPin.aggregated_pin_data?.comment_count ?? null;
  const commentCount = (rawCommentCount !== null && rawCommentCount !== undefined && rawCommentCount !== '')
    ? parseCleanMetric(rawCommentCount, null, { preserveCeiling: true })
    : null;
  const rawShareCount = rawPin.share_count ?? rawPin.shares ?? rawPin.total_share_count ?? rawPin.aggregated_pin_data?.share_count ?? null;
  const shareCount = (rawShareCount !== null && rawShareCount !== undefined && rawShareCount !== '')
    ? parseCleanMetric(rawShareCount, null, { preserveCeiling: true })
    : null;
  const rawReactionCount = rawPin.total_reaction_count ?? rawPin.reaction_counts?.total ?? rawPin.reaction_count ?? rawPin.aggregated_pin_data?.reaction_count ?? null;
  const reactionCount = (rawReactionCount !== null && rawReactionCount !== undefined && rawReactionCount !== '')
    ? parseCleanMetric(rawReactionCount, null, { preserveCeiling: true })
    : null;

  const explicitCanonicalRaw = String(
    rawPin.pin_join?.canonical_pin?.id ??
    rawPin.pin_join?.canonical_pin?.entity_id ??
    rawPin.pinJoin?.canonicalPin?.entityId ??
    rawPin.origin_pin?.id ??
    rawPin.originPin?.id ??
    rawPin.canonical_pin_id ??
    rawPin.canonical_pin?.id ??
    rawPin.aggregated_pin_data?.canonical_pin_id ??
    ''
  ).trim();
  const canonicalPinId = resolveNonSelfRootPinId(isValidPinId(explicitCanonicalRaw) ? explicitCanonicalRaw : null, rawId);
  const aggPinDataIdRaw = String(rawPin.aggregated_pin_data?.id ?? '').trim();
  const aggregatedPinDataId = isValidPinId(aggPinDataIdRaw) ? aggPinDataIdRaw : null;

  const rawCreationMethodCandidate = safeString(
    rawPin.insertion_source || rawPin.creation_source || rawPin.upload_source || rawPin.pin_source ||
    rawPin.method || rawPin.creation_method || rawPin.creationMethod || rawPin.origin_type ||
    rawPin.originType || rawPin.via_app?.client_type || rawPin.via_app?.name ||
    rawPin.attribution?.provider_name || formatted?.creation_method || ''
  );
  const hasHydratedProof = Boolean(
    context.is_hydrated || saveCount !== null || formatted?.has_explicit_saves ||
    rawPin.image_signature || rawPin.imageSignature || rawPin.pin_join || rawPin.pinJoin
  );
  const formatProbe = {
    ...rawPin,
    destination_url: destinationUrl,
    domain: cleanDomain || '',
    clean_domain: cleanDomain || '',
    is_linkless: isLinkless,
    is_video: formatted?.is_video === true || rawPin.is_video === true
  };
  const isVideo = hasValidVideoSignal(formatProbe);
  const isIdeaPin = isTrueIdeaPin(formatProbe);
  const rawMethodNorm = normalizeCanonicalCreationMethod(rawCreationMethodCandidate, { isHydrated: hasHydratedProof });
  const rawCreationMethod = (['idea_pin', 'story_pin'].includes(String(rawMethodNorm || '').toLowerCase()) && !isIdeaPin)
    ? (isVideo ? 'video' : 'pinterest_platform')
    : rawMethodNorm;

  const hasAiDisclosure = Boolean(
    rawPin.is_ai_generated || rawPin.isAiGenerated || rawPin.ai_generated ||
    rawPin.has_ai_disclosure || rawPin.modified_by_ai || rawPin.gen_ai_disclosure ||
    /ai[\s_-]*generated|modified[\s_-]*by[\s_-]*ai/i.test(safeString(rawPin.ai_disclosure_label || rawPin.disclosure_label || rawPin.auto_alt_text_ai_tag || ''))
  );

  const rawSurface = context.is_hydration_overlay ? null : (context.surface !== undefined ? context.surface : 'pin_serp_capsules');
  const surfaceId = (rawSurface && String(rawSurface).trim().toLowerCase() !== 'pin_resource') ? String(rawSurface).trim() : null;

  const rawAltCandidate = formatted?.alt_text || decodeHtmlEntities(safeString(rawPin.seo_alt_text || rawPin.alt_text || ''));
  const rawAutoAlt = decodeHtmlEntities(safeString(rawPin.auto_alt_text || rawPin.autoAltText || formatted?.auto_alt_text || '')).trim();
  const titleInfo = extractAuthenticPinTitle(
    {
      ...rawPin,
      pin_id: rawId,
      grid_title: rawPin.grid_title || rawPin.gridTitle,
      title: rawPin.title || formatted?.title,
      seo_title: rawPin.seo_title || rawPin.seoTitle || formatted?.seo_title,
      rich_metadata: rawPin.rich_metadata || formatted?.rich_metadata,
      description: formatted?.description || rawPin.description,
      alt_text: isAiVisionCaptionTitle(rawAltCandidate) ? '' : rawAltCandidate,
      auto_alt_text: rawAutoAlt || (isAiVisionCaptionTitle(rawAltCandidate) ? rawAltCandidate : ''),
      destination_url: destinationUrl || formatted?.link || ''
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );

  const domainOfficialUser = formatted?.domain_official_user || extractDomainOfficialUser(rawPin);

  return {
    pin_id: rawId,
    origin_pin_id: originPinId,
    canonical_pin_id: canonicalPinId,
    aggregated_pin_data_id: aggregatedPinDataId,
    root_pin_id: resolveNonSelfRootPinId(originPinId || (isRepin ? canonicalPinId : null), rawId),
    root_age_verified: context.root_age_verified ?? null,
    first_surface: surfaceId,
    discovered_surfaces: surfaceId ? [surfaceId] : [],
    seed_query: context.seed_query || null,
    matched_queries: context.seed_query ? [String(context.seed_query).trim().toLowerCase()] : [],
    snowball_parent_pin_id: context.snowball_parent_pin_id || null,
    snowball_hop: Number.isFinite(Number(context.snowball_hop)) ? Number(context.snowball_hop) : 0,
    title: titleInfo.title || '',
    title_tier: titleInfo.title_tier,
    auto_alt_text: titleInfo.auto_alt_text || (isAiVisionCaptionTitle(rawAutoAlt) ? rawAutoAlt.slice(0, 300) : null),
    description: formatted?.description || decodeHtmlEntities(safeString(rawPin.description || '')),
    alt_text: isAiVisionCaptionTitle(rawAltCandidate) ? '' : rawAltCandidate,
    image_url: formatted?.image_url || '',
    image_signature: formatted?.image_signature || safeString(rawPin.image_signature || rawPin.imageSignature || '') || null,
    dominant_color: formatted?.dominant_color || rawPin.dominant_color || '#888888',
    destination_url: destinationUrl || null,
    clean_domain: cleanDomain,
    is_linkless: isLinkless,
    domain_official_user: domainOfficialUser,
    pinner_username: pinnerUsername || null,
    pinner_full_name: pinnerFullName || null,
    pinner_followers: pinnerFollowers,
    pinner_pin_count: pinnerPinCount,
    creator_pin_count: pinnerPinCount,
    origin_creator_username: originUsername || null,
    origin_creator_full_name: originFullName || null,
    origin_creator_followers: originFollowers,
    effective_creator_username: effectiveUsername || null,
    effective_creator_followers: effectiveFollowers,
    is_repin: isRepin,
    board_id: boardId,
    board_name: boardName,
    board_url: boardUrl,
    discovery_board_name: discoveryBoardName,
    discovery_board_url: discoveryBoardUrl,
    pin_board_name: pinBoardName,
    pin_board_url: pinBoardUrl,
    board_pin_count: boardPinCount,
    board_follower_count: boardFollowerCount,
    board_order_modified_at: boardOrderModifiedAt,
    raw_creation_method: rawCreationMethod || null,
    has_ai_disclosure: hasAiDisclosure,
    is_video: isVideo,
    is_carousel: Boolean(formatted?.is_carousel),
    is_product: Boolean(formatted?.is_product),
    is_idea_pin: isIdeaPin,
    created_at_pinterest: formatted?.created_at_pinterest || null,
    age_days: formatted?.age_days ?? null,
    save_count: saveCount,
    has_explicit_saves: saveCount !== null,
    repin_count: repinCount,
    has_explicit_repins: repinCount !== null,
    has_pidgets_repins: Boolean(context.has_hydrated_repins || rawPin._repin_source === 'pidgets'),
    comment_count: commentCount,
    share_count: shareCount,
    reaction_count: reactionCount,
    is_hydrated: Boolean(context.is_hydrated),
    visual_annotations: detailedAnnotations,
    guided_capsules: Array.isArray(context.guided_capsules) ? context.guided_capsules : []
  };
}

export async function resolveGuestE1CandidatesZeroCookie(rawEntries = [], options = {}) {
  const { resolvedPins, stats } = await resolveGuestPinsFourTier(rawEntries, {
    ...options,
    normalizeItemFn: (mergedRaw, entry, extraRaw) => normalizeSurfaceCandidatePin(mergedRaw, {
      surface: entry?.surface || 'pin_serp_capsules',
      seed_query: entry?.seed_query || null,
      guided_capsules: entry?.guided_capsules || [],
      ...(extraRaw?._repin_source === 'pidgets' ? { has_hydrated_repins: true } : {})
    })
  });
  return { resolvedPins, stats };
}
