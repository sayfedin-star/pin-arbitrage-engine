/**
 * src/core/pinterest/pin-formatter-helpers.mjs
 *
 * Pure extraction helpers for 48-Field Pin Normalization:
 * metric & reaction parsing, creation-method/media classification, and repin/root provenance.
 */

import {
  sanitizeHttpUrl,
  normalizeDomain,
  safeString,
  parseCleanMetric
} from './pin-metrics.mjs';

export { cleanDecodedText, extractAnnotations } from './pin-formatter-annotations.mjs';

export const NUMERIC_PIN_ID_REGEX = /^\d{10,30}$/;

export const UNHYDRATED_GRID_REPIN_RESOURCES = new Set([
  'BaseSearchResource',
  'BestPinsFeedAltResource',
  'RelatedPinFeedResource',
  'RelatedModulesResource',
  'UserHomefeedResource',
  'BoardContentRecommendationResource',
  'BoardFeedResource',
  'SearchTabResource',
  'PinResource',
  'UserPinsResource',
  'UserActivityPinsResource'
]);

/**
 * Extracts explicit save/repin/comment/share/reaction metrics honoring the
 * UNHYDRATED-SAVES-NULL and UNHYDRATED-GRID-REPINS-NULL invariants
 * (unhydrated stubs/grid cards stay null rather than fabricating confirmed 0).
 */
export function extractPinMetrics(pin, st) {
  const hasExplicitRepinsField = Boolean(
    st.repins !== undefined && st.repins !== null ||
    st.repin_count !== undefined && st.repin_count !== null ||
    st.repinCount !== undefined && st.repinCount !== null ||
    pin.repin_count !== undefined && pin.repin_count !== null ||
    pin.repinCount !== undefined && pin.repinCount !== null ||
    pin.repins !== undefined && pin.repins !== null ||
    pin.aggregated_pin_data?.repins !== undefined && pin.aggregated_pin_data?.repins !== null ||
    pin.aggregatedStats?.repins !== undefined && pin.aggregatedStats?.repins !== null ||
    pin.aggregatedStats?.repin_count !== undefined && pin.aggregatedStats?.repin_count !== null ||
    pin.aggregatedPinData?.aggregatedStats?.repins !== undefined && pin.aggregatedPinData?.aggregatedStats?.repins !== null ||
    pin.done_count !== undefined && pin.done_count !== null ||
    pin.doneCount !== undefined && pin.doneCount !== null
  );

  const rawRepinsMetric = parseCleanMetric(
    st.repins ??
    st.repin_count ??
    st.repinCount ??
    pin.repin_count ??
    pin.repinCount ??
    pin.repins ??
    pin.aggregated_pin_data?.repins ??
    pin.aggregatedStats?.repins ??
    pin.aggregatedStats?.repin_count ??
    pin.aggregatedPinData?.aggregatedStats?.repins ??
    pin.done_count ??
    pin.doneCount ??
    null,
    null,
    { preserveCeiling: true }
  );

  const isUnhydratedStub = Boolean(
    pin.is_hydrated === false ||
    pin.is_search_stub ||
    pin.is_stub ||
    pin.stub ||
    pin._source === 'BaseSearchResource' ||
    pin.resource === 'BaseSearchResource' ||
    pin.has_explicit_saves === false
  );

  const sourceTag = String(pin._source || pin.resource || '');
  const isPidgetsRepin = pin._repin_source === 'pidgets';
  const isKnownUnhydratedRepinSource = Boolean(
    pin._repin_unhydrated === true || UNHYDRATED_GRID_REPIN_RESOURCES.has(sourceTag)
  );
  const isHydratedRepinProof = isPidgetsRepin || (
    !isKnownUnhydratedRepinSource && Boolean(pin.is_hydrated === true || pin.has_explicit_repins === true)
  );
  const isUnhydratedGridRepin = !isHydratedRepinProof && isKnownUnhydratedRepinSource;

  let repins = null;
  if (
    pin.has_explicit_repins === false ||
    ((isUnhydratedStub || isUnhydratedGridRepin) && (rawRepinsMetric === null || rawRepinsMetric === 0))
  ) {
    repins = null;
  } else if (hasExplicitRepinsField || (rawRepinsMetric !== null && rawRepinsMetric > 0)) {
    repins = rawRepinsMetric !== null ? rawRepinsMetric : 0;
  }
  const hasExplicitRepins = repins !== null;

  const hasExplicitSavesField = Boolean(
    st.saves !== undefined && st.saves !== null ||
    st.save_count !== undefined && st.save_count !== null ||
    st.saveCount !== undefined && st.saveCount !== null ||
    pin.save_count !== undefined && pin.save_count !== null ||
    pin.saveCount !== undefined && pin.saveCount !== null ||
    pin.saves !== undefined && pin.saves !== null ||
    pin.aggregated_pin_data?.saves !== undefined && pin.aggregated_pin_data?.saves !== null ||
    pin.aggregated_pin_data?.save_count !== undefined && pin.aggregated_pin_data?.save_count !== null ||
    pin.aggregated_pin_data?.aggregated_stats?.saves !== undefined && pin.aggregated_pin_data?.aggregated_stats?.saves !== null ||
    pin.aggregated_pin_data?.aggregated_stats?.save_count !== undefined && pin.aggregated_pin_data?.aggregated_stats?.save_count !== null ||
    pin.aggregatedStats?.saves !== undefined && pin.aggregatedStats?.saves !== null ||
    pin.aggregatedStats?.save_count !== undefined && pin.aggregatedStats?.save_count !== null ||
    pin.aggregatedPinData?.aggregatedStats?.saves !== undefined && pin.aggregatedPinData?.aggregatedStats?.saves !== null ||
    pin.aggregatedPinData?.saveCount !== undefined && pin.aggregatedPinData?.saveCount !== null
  );

  const rawSavesMetric = parseCleanMetric(
    st.saves ??
    st.save_count ??
    st.saveCount ??
    pin.save_count ??
    pin.saveCount ??
    pin.saves ??
    pin.aggregated_pin_data?.saves ??
    pin.aggregated_pin_data?.save_count ??
    pin.aggregated_pin_data?.aggregated_stats?.saves ??
    pin.aggregated_pin_data?.aggregated_stats?.save_count ??
    pin.aggregatedStats?.saves ??
    pin.aggregatedStats?.save_count ??
    pin.aggregatedPinData?.aggregatedStats?.saves ??
    pin.aggregatedPinData?.saveCount ??
    null,
    null,
    { preserveCeiling: true }
  );

  let saves = null;
  if (pin.has_explicit_saves === false || (isUnhydratedStub && (rawSavesMetric === null || rawSavesMetric === 0))) {
    saves = null;
  } else if (hasExplicitSavesField || (rawSavesMetric !== null && rawSavesMetric > 0)) {
    saves = rawSavesMetric !== null ? rawSavesMetric : 0;
  }
  const hasExplicitSaves = saves !== null;

  const comments = parseCleanMetric(
    pin.comment_count ??
    pin.commentCount ??
    pin.comments ??
    st.comment_count ??
    st.commentCount ??
    pin.aggregated_pin_data?.comment_count ??
    pin.aggregatedStats?.comments ??
    pin.aggregatedPinData?.commentCount ??
    0
  );

  const shareCount = parseCleanMetric(
    pin.share_count ??
    pin.shareCount ??
    st.share_count ??
    st.shareCount ??
    0
  );

  const rawReactionsSource = (pin.reaction_counts && typeof pin.reaction_counts === 'object' && !Array.isArray(pin.reaction_counts))
    ? pin.reaction_counts
    : ((pin.reactions && typeof pin.reactions === 'object' && !Array.isArray(pin.reactions)) ? pin.reactions : {});
  const normalizedReactions = {};
  let reactionBreakdownSum = 0;
  for (const [k, v] of Object.entries(rawReactionsSource)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const n = parseCleanMetric(v, null);
    if (n !== null && n >= 0) {
      normalizedReactions[k] = n;
      if (k !== 'total') {
        reactionBreakdownSum += n;
      }
    }
  }
  const explicitTotalReactions = parseCleanMetric(
    pin.total_reaction_count ?? pin.reaction_counts?.total ?? null,
    null
  );
  const resolvedReactionCount = explicitTotalReactions !== null
    ? explicitTotalReactions
    : reactionBreakdownSum;

  return {
    saves,
    hasExplicitSaves,
    repins,
    hasExplicitRepins,
    comments,
    shareCount,
    isUnhydratedStub,
    normalizedReactions,
    resolvedReactionCount
  };
}

/**
 * Canonical SSOT classifier for genuine native Pinterest Idea/Story Pins.
 * Returns true ONLY when real native story pages/blocks exist OR a linkless story pin has no direct outbound URL.
 * Never classifies direct-outbound-link standard image pins with bare `story_pin_data_id` as `idea_pin`.
 */
export function isTrueIdeaPin(pin) {
  if (!pin || typeof pin !== 'object') return false;
  const sp = pin.story_pin_data || pin.storyPinData || pin.pin_join?.story_pin_data || pin.pinJoin?.storyPinData || null;
  const pages = Array.isArray(sp?.pages) ? sp.pages : [];
  if (pages.length > 1 || Number(sp?.page_count || 0) > 1) return true;
  if (pages.length === 1 && Array.isArray(pages[0]?.blocks) && pages[0].blocks.length > 0) return true;

  const rawLink = safeString(pin.link || pin.destination_url || pin.tracked_link || pin.utm_link || '');
  const normDom = normalizeDomain(pin.domain || '', rawLink);
  const hasDirectOutbound = Boolean(
    rawLink &&
    pin.is_linkless !== true &&
    pin.is_go_linkless !== true &&
    pin.isGoLinkless !== true &&
    normDom &&
    normDom !== 'uploaded by user' &&
    !normDom.endsWith('pinterest.com') &&
    normDom !== 'pin.it'
  );
  if (hasDirectOutbound) return false;

  return Boolean(
    sp || pin.story_pin_data_id || pin.storyPinDataId ||
    pin.is_story_pin === true || pin.isStoryPin === true || pin.is_idea_pin === true
  );
}

/**
 * Classifies carousel/video/idea/product media flags and canonical creation method.
 */
export function extractCreationMethodAndMedia(pin, { hasExplicitSaves, isUnhydratedStub }) {
  const isCarousel = Boolean(
    pin.is_carousel || pin.isCarousel || pin.method === 'carousel' ||
    pin.creation_method === 'carousel' || pin.creationMethod === 'carousel' || pin.type === 'carousel' ||
    (Array.isArray(pin.carousel_data?.slots) && pin.carousel_data.slots.length > 0) ||
    (Array.isArray(pin.carouselData?.slots) && pin.carouselData.slots.length > 0) ||
    (Array.isArray(pin.carousel_slots) && pin.carousel_slots.length > 0)
  );
  const isVideoPin = Boolean(
    pin.is_video || pin.isVideo || pin.isVideoPin || pin.video_status ||
    pin.videos?.video_list || pin.videos === true ||
    (Array.isArray(pin.story_pin_data?.pages) && pin.story_pin_data.pages.some((page) =>
      Array.isArray(page?.blocks) && page.blocks.some((b) => b?.video != null || b?.block_type === 3)
    ))
  );
  const isIdeaPin = isTrueIdeaPin(pin);

  const explicitMethodCandidate = safeString(
    pin.method || pin.creation_method || pin.creationMethod || pin.originType || pin.origin_type || pin.pinJoin?.originType || ''
  );
  const lowerExplicitMethod = explicitMethodCandidate.toLowerCase();
  const hasSpecificExplicitMethod = Boolean(
    explicitMethodCandidate &&
    !['pinterest_platform', 'unhydrated_stub'].includes(lowerExplicitMethod) &&
    !(lowerExplicitMethod === 'idea_pin' && !isIdeaPin)
  );

  const rawProvider = safeString(
    pin.attribution?.provider_name ||
    pin.provider_name ||
    pin.via_app?.name ||
    pin.application?.name ||
    (pin.attribution?.url ? normalizeDomain('', pin.attribution.url) : '') ||
    ''
  );
  const providerSlug = (
    rawProvider &&
    !['pinterest', 'pinterest.com', 'uploaded by user'].includes(rawProvider.toLowerCase())
  )
    ? rawProvider.toLowerCase().replace(/[^a-z0-9.-]+/g, '_').replace(/^_+|_+$/g, '')
    : '';

  const hasRelayOrHydratedProof = Boolean(
    hasExplicitSaves ||
    pin.entityId ||
    pin.aggregatedPinData ||
    pin.closeupUnifiedAttribution ||
    pin.pinJoin ||
    pin.imageSignature ||
    pin.image_signature
  );

  let method = 'pinterest_platform';
  if (isCarousel) {
    method = 'carousel';
  } else if (hasSpecificExplicitMethod) {
    method = explicitMethodCandidate;
  } else if (isVideoPin) {
    method = 'video';
  } else if (isIdeaPin) {
    method = 'idea_pin';
  } else if (providerSlug) {
    method = providerSlug;
  } else if (hasRelayOrHydratedProof) {
    method = 'pinterest_platform';
  } else if (isUnhydratedStub || !hasExplicitSaves) {
    method = 'unhydrated_stub';
  }

  const hasNonEmptyObj = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0);
  const shoppingDataObj = hasNonEmptyObj(pin.shopping_data) ? pin.shopping_data : null;
  const hasShoppingSignal = Boolean(
    shoppingDataObj && (
      Number(shoppingDataObj.price_value) > 0 ||
      Boolean(shoppingDataObj.price) ||
      hasNonEmptyObj(shoppingDataObj.buyable_product) ||
      Boolean(shoppingDataObj.product_id || shoppingDataObj.item_id || shoppingDataObj.offer_id) ||
      shoppingDataObj.is_product === true
    )
  );
  const isProduct = Boolean(
    pin.is_product ||
    pin.isProduct ||
    pin.is_shoppable ||
    pin.is_retail_product ||
    pin.rich_metadata?.type === 'product' ||
    pin.rich_summary?.type === 'product' ||
    hasNonEmptyObj(pin.buyable_product) ||
    hasNonEmptyObj(pin.product_metadata) ||
    Number(pin.price_value) > 0 ||
    hasShoppingSignal
  );

  return { isCarousel, isVideoPin, isIdeaPin, method, isProduct };
}

/**
 * Resolves canonical pin ID, repin provenance, and root-age verification flags.
 */
export function extractRepinAndRootInfo(pin, pinId, createdAtPinterest) {
  const rawSeoCanonicalUrl = sanitizeHttpUrl(
    pin.pinJoin?.seoCanonicalUrl || pin.seo_canonical_url || '',
    { allowRelative: true }
  );
  const canonicalIdFromSeoUrl = rawSeoCanonicalUrl
    ? (String(rawSeoCanonicalUrl).match(/\/pin\/(\d{10,30})\b/)?.[1] || null)
    : null;
  const rawCanonicalCandidate = safeString(
    pin.canonical_pin_id ||
    pin.canonical_pin?.entity_id ||
    pin.pinJoin?.canonicalPin?.entityId ||
    canonicalIdFromSeoUrl ||
    ''
  );
  const resolvedCanonicalPinId = NUMERIC_PIN_ID_REGEX.test(rawCanonicalCandidate) ? rawCanonicalCandidate : null;
  const originPinIdRaw = safeString(pin.origin_pin?.id ?? pin.originPin?.id ?? '');
  const originPinId = NUMERIC_PIN_ID_REGEX.test(originPinIdRaw) ? originPinIdRaw : null;
  const pinnerUsername = safeString(
    pin.pinner?.username ||
    pin.creator?.username ||
    pin.creator_username ||
    pin.closeupUnifiedAttribution?.username ||
    ''
  );
  const originPinnerUsername = safeString(
    pin.originPinner?.username ||
    pin.origin_pinner?.username ||
    pin.origin_creator_username ||
    ''
  );
  const nativeCreatorUsername = safeString(
    pin.native_creator?.username ||
    pin.nativeCreator?.username ||
    ''
  );
  const effectiveOriginUsername = originPinnerUsername || nativeCreatorUsername;
  const hasDistinctOriginPin = Boolean(originPinId && originPinId !== String(pinId));
  const hasDistinctOriginUser = Boolean(
    effectiveOriginUsername &&
    pinnerUsername &&
    effectiveOriginUsername.toLowerCase() !== pinnerUsername.toLowerCase()
  );
  const hasDistinctCanonical = Boolean(resolvedCanonicalPinId && String(resolvedCanonicalPinId) !== String(pinId));
  const isRepin = Boolean(
    pin.is_repin === true ||
    pin.isRepin === true ||
    hasDistinctOriginPin ||
    hasDistinctOriginUser
  );
  const hasExplicitNonRepin = Boolean(
    (pin.is_repin === false || pin.isRepin === false) &&
    !isRepin &&
    !hasDistinctCanonical
  );
  const isOriginalVerifiedPin = Boolean(createdAtPinterest && hasExplicitNonRepin);
  const resolvedRootPinId = isOriginalVerifiedPin
    ? String(pinId)
    : (originPinId || (resolvedCanonicalPinId ? String(resolvedCanonicalPinId) : null));
  const resolvedRootAgeVerified = isOriginalVerifiedPin
    ? true
    : Boolean(pin.root_age_verified === true);
  const hasExplicitRepinFlag = Boolean(
    typeof pin.is_repin === 'boolean' ||
    typeof pin.isRepin === 'boolean' ||
    isRepin
  );

  return {
    rawSeoCanonicalUrl,
    resolvedCanonicalPinId,
    isRepin,
    hasExplicitRepinFlag,
    resolvedRootPinId,
    resolvedRootAgeVerified
  };
}
