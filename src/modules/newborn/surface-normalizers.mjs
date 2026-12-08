/**
 * src/modules/newborn/surface-normalizers.mjs
 *
 * Newborn surface candidate normalization and record merging (`< 500 LOC`).
 * Re-exports pure parsing/matching helpers from `surface-normalizers-helpers.mjs`.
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
import { isCommercialOrAdPin } from '../keywords/ad-filter.mjs';
import {
  extractUsernameFromProfileUrl,
  formatPinterestBoardUrl,
  boardMatchesSeedQuery,
  parseBoardPath,
  parseSmartHuntInput,
  extractBookmark,
  extractPinAnnotationsDetailed
} from './surface-normalizers-helpers.mjs';

export {
  extractUsernameFromProfileUrl,
  formatPinterestBoardUrl,
  boardMatchesSeedQuery,
  parseBoardPath,
  parseSmartHuntInput,
  extractBookmark,
  extractPinAnnotationsDetailed
};

const SKIPPED_NON_PIN_TYPES = new Set([
  'board', 'user', 'interest', 'interstitial', 'story', 'module', 'guide', 'collection'
]);

const SURFACE_PRIORITY = Object.freeze([
  'board_more_ideas',
  'pin_serp_capsules',
  'ideas_feeds',
  'home_feed',
  'related_pin_snowball',
  'board_feed',
  'growing_trends',
  'zero_query_popular'
]);

function pickMaxNullable(a, b) {
  const numA = (a !== null && a !== undefined && a !== '') ? Number(a) : NaN;
  const numB = (b !== null && b !== undefined && b !== '') ? Number(b) : NaN;
  if (Number.isFinite(numA) && Number.isFinite(numB)) return Math.max(numA, numB);
  if (Number.isFinite(numB)) return numB;
  if (Number.isFinite(numA)) return numA;
  return null;
}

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
    !cleanDomainRaw ||
    ['uploaded by user', 'uploaded by pinner', 'pinterest.com', 'www.pinterest.com', 'pin.it'].includes(cleanDomainRaw.toLowerCase())
  );
  const cleanDomain = isLinkless ? null : cleanDomainRaw;

  const detailedAnnotations = extractPinAnnotationsDetailed(rawPin);
  const boardObj = rawPin.board || {};
  const isBoardDiscoverySurface = context.surface === 'board_more_ideas' || context.surface === 'board_feed';
  const discoveryBoardName = isBoardDiscoverySurface
    ? (decodeHtmlEntities(safeString(context.discovery_board_name || context.board_name || '')) || null)
    : (decodeHtmlEntities(safeString(context.discovery_board_name || '')) || null);
  const discoveryBoardUrl = isBoardDiscoverySurface
    ? formatPinterestBoardUrl(context.discovery_board_url || context.board_url || '')
    : formatPinterestBoardUrl(context.discovery_board_url || '');
  const rawPinBoardName = safeString(boardObj.name || '');
  const pinBoardName = (rawPinBoardName ? decodeHtmlEntities(rawPinBoardName) : safeString(formatted?.board_name || '')) || null;
  const pinBoardUrl = formatPinterestBoardUrl(safeString(boardObj.url || formatted?.board_url || ''));

  const boardId = safeString(boardObj.id || boardObj.entityId || context.board_id || formatted?.board_id || '') || null;
  const boardName = discoveryBoardName || pinBoardName || decodeHtmlEntities(safeString(context.board_name || '')) || null;
  const boardUrl = discoveryBoardUrl || pinBoardUrl || formatPinterestBoardUrl(safeString(context.board_url || ''));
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
  const canonicalPinId = isValidPinId(explicitCanonicalRaw) ? explicitCanonicalRaw : null;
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
  const rawCreationMethod = normalizeCanonicalCreationMethod(rawCreationMethodCandidate, { isHydrated: hasHydratedProof });

  const hasAiDisclosure = Boolean(
    rawPin.is_ai_generated || rawPin.isAiGenerated || rawPin.ai_generated ||
    rawPin.has_ai_disclosure || rawPin.modified_by_ai || rawPin.gen_ai_disclosure ||
    /ai[\s_-]*generated|modified[\s_-]*by[\s_-]*ai/i.test(safeString(rawPin.ai_disclosure_label || rawPin.disclosure_label || rawPin.auto_alt_text_ai_tag || ''))
  );

  const rawSurface = context.is_hydration_overlay ? null : (context.surface !== undefined ? context.surface : 'pin_serp_capsules');
  const surfaceId = (rawSurface && String(rawSurface).trim().toLowerCase() !== 'pin_resource') ? String(rawSurface).trim() : null;

  return {
    pin_id: rawId,
    origin_pin_id: originPinId,
    canonical_pin_id: canonicalPinId,
    aggregated_pin_data_id: aggregatedPinDataId,
    root_pin_id: originPinId || (isRepin ? (canonicalPinId || rawId) : rawId),
    root_age_verified: context.root_age_verified ?? null,
    first_surface: surfaceId,
    discovered_surfaces: surfaceId ? [surfaceId] : [],
    seed_query: context.seed_query || null,
    matched_queries: context.seed_query ? [String(context.seed_query).trim().toLowerCase()] : [],
    snowball_parent_pin_id: context.snowball_parent_pin_id || null,
    snowball_hop: Number.isFinite(Number(context.snowball_hop)) ? Number(context.snowball_hop) : 0,
    title: formatted?.title || decodeHtmlEntities(safeString(rawPin.title || rawPin.grid_title || rawPin.seo_alt_text || '')),
    description: formatted?.description || decodeHtmlEntities(safeString(rawPin.description || '')),
    alt_text: formatted?.alt_text || decodeHtmlEntities(safeString(rawPin.seo_alt_text || rawPin.alt_text || rawPin.auto_alt_text || '')),
    image_url: formatted?.image_url || '',
    image_signature: formatted?.image_signature || safeString(rawPin.image_signature || rawPin.imageSignature || '') || null,
    dominant_color: formatted?.dominant_color || rawPin.dominant_color || '#888888',
    destination_url: destinationUrl || null,
    clean_domain: cleanDomain,
    is_linkless: isLinkless,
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
    is_video: Boolean(formatted?.is_video || rawPin.is_video || rawPin.videos),
    is_carousel: Boolean(formatted?.is_carousel),
    is_product: Boolean(formatted?.is_product),
    is_idea_pin: Boolean(rawPin.story_pin_data || rawPin.storyPinData || rawPin.is_story_pin || rawPin.is_idea_pin),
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

/**
 * Merges two normalized candidate objects for the same `pin_id` without losing
 * zero-cookie `pin_join` annotations, explicit saves, or origin creator attribution.
 */
export function mergeCandidatePinRecords(base, incoming) {
  if (!base) return incoming;
  if (!incoming) return base;

  const surfaces = Array.from(new Set([
    ...(Array.isArray(base.discovered_surfaces) ? base.discovered_surfaces : []),
    ...(Array.isArray(incoming.discovered_surfaces) ? incoming.discovered_surfaces : [])
  ].map((s) => String(s || '').trim()).filter((s) => s && s.toLowerCase() !== 'pin_resource')));

  const pickDeterministicFirstSurface = () => {
    const cleanBase = base.first_surface && String(base.first_surface).toLowerCase() !== 'pin_resource' ? base.first_surface : null;
    const cleanInc = incoming.first_surface && String(incoming.first_surface).toLowerCase() !== 'pin_resource' ? incoming.first_surface : null;
    if (surfaces.length > 0) {
      for (const p of SURFACE_PRIORITY) {
        if (surfaces.includes(p)) return p;
      }
      return surfaces[0];
    }
    return cleanBase || cleanInc || 'pin_serp_capsules';
  };

  const annMap = new Map();
  for (const a of [...(base.visual_annotations || []), ...(incoming.visual_annotations || [])]) {
    if (!a) continue;
    const rawObj = typeof a === 'string' ? { name: a, url: null, idea_id: null } : a;
    const cleanName = decodeHtmlEntities(rawObj.name || '').trim();
    if (!cleanName) continue;
    const obj = { ...rawObj, name: cleanName };
    const k = cleanName.toLowerCase();
    const prev = annMap.get(k);
    if (!prev) annMap.set(k, obj);
    else {
      if (!prev.url && obj.url) prev.url = obj.url;
      if (!prev.idea_id && obj.idea_id) prev.idea_id = obj.idea_id;
    }
  }

  const capMap = new Map();
  for (const c of [...(base.guided_capsules || []), ...(incoming.guided_capsules || [])]) {
    if (!c) continue;
    const term = String(typeof c === 'string' ? c : (c.term || c.display || '')).trim();
    if (!term) continue;
    const k = term.toLowerCase();
    if (!capMap.has(k)) capMap.set(k, typeof c === 'string' ? { term, display: term } : c);
  }

  const pinnerUsername = incoming.pinner_username || base.pinner_username || null;
  const originUsername = incoming.origin_creator_username || base.origin_creator_username || null;
  const pinnerFollowers = pickMaxNullable(base.pinner_followers, incoming.pinner_followers);
  const pinnerPinCount = pickMaxNullable(base.pinner_pin_count, incoming.pinner_pin_count);
  const originFollowers = pickMaxNullable(base.origin_creator_followers, incoming.origin_creator_followers);
  const effectiveUsername = originUsername || pinnerUsername || incoming.effective_creator_username || base.effective_creator_username || null;
  const effectiveFollowers = originUsername
    ? (originFollowers ?? pinnerFollowers)
    : (pinnerFollowers ?? originFollowers ?? incoming.effective_creator_followers ?? base.effective_creator_followers ?? null);

  const saveCount = pickMaxNullable(base.save_count, incoming.save_count);
  const repinCount = pickMaxNullable(base.repin_count, incoming.repin_count);
  const destinationUrl = incoming.destination_url || base.destination_url || null;
  const cleanDomain = incoming.clean_domain || base.clean_domain || null;
  const isInternalDomain = Boolean(cleanDomain && /(^|\.)(pinterest\.|pin\.it)/i.test(String(cleanDomain)));
  const isLinkless = !destinationUrl || !cleanDomain || isInternalDomain;

  const isSpecificMethod = (m) => Boolean(m && !['pinterest_platform', 'unhydrated_stub'].includes(String(m).trim().toLowerCase()));
  const mergedIsHydrated = Boolean(base.is_hydrated || incoming.is_hydrated || saveCount !== null);
  const incomingMethod = normalizeCanonicalCreationMethod(incoming.raw_creation_method, { isHydrated: mergedIsHydrated });
  const baseMethod = normalizeCanonicalCreationMethod(base.raw_creation_method, { isHydrated: mergedIsHydrated });
  let rawCreationMethod = null;
  if (isSpecificMethod(incomingMethod)) rawCreationMethod = incomingMethod;
  else if (isSpecificMethod(baseMethod)) rawCreationMethod = baseMethod;
  else if (incomingMethod === 'pinterest_platform' || baseMethod === 'pinterest_platform') rawCreationMethod = 'pinterest_platform';
  else rawCreationMethod = normalizeCanonicalCreationMethod(incoming.raw_creation_method || base.raw_creation_method, { isHydrated: mergedIsHydrated });

  const incomingVerified = incoming.root_age_verified;
  const baseVerified = base.root_age_verified;
  const resolvedRootVerified = baseVerified === true
    ? true
    : (incomingVerified !== undefined && incomingVerified !== null ? incomingVerified : (baseVerified ?? null));

  let resolvedCreatedAt = incoming.created_at_pinterest || base.created_at_pinterest || null;
  let resolvedAgeDays = incoming.age_days ?? base.age_days ?? null;
  if (baseVerified === true && base.created_at_pinterest && incomingVerified !== true) {
    resolvedCreatedAt = base.created_at_pinterest;
    resolvedAgeDays = base.age_days ?? incoming.age_days ?? null;
  } else if (resolvedRootVerified === false) {
    resolvedCreatedAt = null;
    resolvedAgeDays = null;
  } else if (incomingVerified === true && incoming.created_at_pinterest) {
    resolvedCreatedAt = incoming.created_at_pinterest;
    resolvedAgeDays = incoming.age_days ?? base.age_days ?? null;
  }

  const preferHydratedText = (baseVal, incomingVal) => {
    const b = decodeHtmlEntities(baseVal || '').trim();
    const inc = decodeHtmlEntities(incomingVal || '').trim();
    if (incoming.is_hydrated && inc) return inc;
    if (base.is_hydrated && !incoming.is_hydrated && b) return b;
    return inc || b || '';
  };

  const baseHop = Number.isFinite(Number(base.snowball_hop)) ? Number(base.snowball_hop) : 0;
  const incomingHop = Number.isFinite(Number(incoming.snowball_hop)) ? Number(incoming.snowball_hop) : 0;
  const resolvedSnowballHop = (baseHop > 0 && incomingHop > 0) ? Math.min(baseHop, incomingHop) : Math.max(baseHop, incomingHop);

  return {
    ...base,
    ...incoming,
    origin_pin_id: incoming.origin_pin_id || base.origin_pin_id || null,
    canonical_pin_id: incoming.canonical_pin_id || base.canonical_pin_id || null,
    aggregated_pin_data_id: incoming.aggregated_pin_data_id || base.aggregated_pin_data_id || null,
    root_pin_id: incoming.root_pin_id || base.root_pin_id || incoming.pin_id || base.pin_id,
    root_age_verified: resolvedRootVerified,
    first_surface: pickDeterministicFirstSurface(),
    discovered_surfaces: surfaces,
    seed_query: base.seed_query || incoming.seed_query || null,
    matched_queries: Array.from(new Set([
      ...(Array.isArray(base.matched_queries) ? base.matched_queries : []),
      ...(base.seed_query ? [base.seed_query] : []),
      ...(Array.isArray(incoming.matched_queries) ? incoming.matched_queries : []),
      ...(incoming.seed_query ? [incoming.seed_query] : [])
    ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean))),
    snowball_parent_pin_id: base.snowball_parent_pin_id || incoming.snowball_parent_pin_id || null,
    snowball_hop: resolvedSnowballHop,
    title: preferHydratedText(base.title, incoming.title),
    description: preferHydratedText(base.description, incoming.description),
    alt_text: preferHydratedText(base.alt_text, incoming.alt_text),
    image_url: incoming.image_url || base.image_url || '',
    image_signature: incoming.image_signature || base.image_signature || null,
    dominant_color: (incoming.dominant_color && incoming.dominant_color !== '#888888') ? incoming.dominant_color : (base.dominant_color || '#888888'),
    destination_url: destinationUrl,
    clean_domain: cleanDomain,
    is_linkless: isLinkless,
    pinner_username: pinnerUsername,
    pinner_full_name: preferHydratedText(base.pinner_full_name, incoming.pinner_full_name) || null,
    pinner_followers: pinnerFollowers,
    pinner_pin_count: pinnerPinCount,
    origin_creator_username: originUsername,
    origin_creator_full_name: preferHydratedText(base.origin_creator_full_name, incoming.origin_creator_full_name) || null,
    origin_creator_followers: originFollowers,
    effective_creator_username: effectiveUsername,
    effective_creator_followers: effectiveFollowers,
    creator_monthly_reach: pickMaxNullable(base.creator_monthly_reach, incoming.creator_monthly_reach),
    creator_profile_views: pickMaxNullable(base.creator_profile_views, incoming.creator_profile_views),
    creator_pin_count: pickMaxNullable(base.creator_pin_count, incoming.creator_pin_count ?? pinnerPinCount),
    is_repin: Boolean(base.is_repin || incoming.is_repin || (originUsername && pinnerUsername && originUsername !== pinnerUsername)),
    board_id: incoming.board_id || base.board_id || null,
    discovery_board_name: base.discovery_board_name || incoming.discovery_board_name || null,
    discovery_board_url: formatPinterestBoardUrl(base.discovery_board_url || incoming.discovery_board_url || ''),
    pin_board_name: preferHydratedText(base.pin_board_name, incoming.pin_board_name) || null,
    pin_board_url: formatPinterestBoardUrl(incoming.pin_board_url || base.pin_board_url || ''),
    board_name: base.discovery_board_name || incoming.discovery_board_name || preferHydratedText(base.pin_board_name || base.board_name, incoming.pin_board_name || incoming.board_name) || null,
    board_url: formatPinterestBoardUrl(base.discovery_board_url || incoming.discovery_board_url || incoming.pin_board_url || incoming.board_url || base.pin_board_url || base.board_url || ''),
    board_pin_count: pickMaxNullable(base.board_pin_count, incoming.board_pin_count),
    board_follower_count: pickMaxNullable(base.board_follower_count, incoming.board_follower_count),
    board_order_modified_at: incoming.board_order_modified_at || base.board_order_modified_at || null,
    raw_creation_method: rawCreationMethod,
    has_ai_disclosure: Boolean(base.has_ai_disclosure || incoming.has_ai_disclosure),
    is_video: Boolean(base.is_video || incoming.is_video),
    is_carousel: Boolean(base.is_carousel || incoming.is_carousel),
    is_product: Boolean(base.is_product || incoming.is_product),
    is_idea_pin: Boolean(base.is_idea_pin || incoming.is_idea_pin),
    created_at_pinterest: resolvedCreatedAt,
    age_days: resolvedAgeDays,
    save_count: saveCount,
    has_explicit_saves: saveCount !== null,
    repin_count: repinCount,
    has_explicit_repins: repinCount !== null,
    has_pidgets_repins: Boolean(base.has_pidgets_repins || incoming.has_pidgets_repins),
    comment_count: pickMaxNullable(base.comment_count, incoming.comment_count),
    share_count: pickMaxNullable(base.share_count, incoming.share_count),
    reaction_count: pickMaxNullable(base.reaction_count, incoming.reaction_count),
    is_hydrated: Boolean(base.is_hydrated || incoming.is_hydrated),
    visual_annotations: Array.from(annMap.values()),
    guided_capsules: Array.from(capMap.values())
  };
}
