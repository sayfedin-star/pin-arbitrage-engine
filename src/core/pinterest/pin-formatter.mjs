/**
 * src/core/pinterest/pin-formatter.mjs
 *
 * Canonical 48-Field Pin Normalization & Redux/Relay Object Tree Traversal.
 *
 * // [INVARIANT: 48-FIELD-AFFILIATE-PRESERVATION] Preserve affiliate/arbitrage tracking links
 * // [INVARIANT: 48-FIELD-TELEMETRY-CAROUSEL-DETECTION]
 * // [INVARIANT: GUEST-AUDIENCE-EXTRACTION] Extract creator audience from closeupUnifiedAttribution in guest mode
 */

import { isCommercialOrAdPin } from '../../domain/ad-classifier.mjs';
import { toSafePrimitiveString, extractImageSignature } from '../../domain/normalizers.mjs';
import { extractAuthenticPinTitle } from '../../domain/pin-title-engine.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeHexColor,
  normalizeDomain,
  safeString,
  parseCleanMetric
} from './pin-metrics.mjs';
import {
  NUMERIC_PIN_ID_REGEX,
  cleanDecodedText,
  extractAnnotations,
  extractPinMetrics,
  extractCreationMethodAndMedia,
  extractRepinAndRootInfo
} from './pin-formatter-helpers.mjs';

/**
 * Extracts a canonical numeric Pinterest Snowflake Pin ID (`/^\d{10,30}$/`) from a raw pin payload.
 * Rejects obfuscated guest tokens (e.g., `e1_Afq...`) unless a valid numeric canonical/origin ID exists.
 */
export function extractCanonicalNumericPinId(raw) {
  if (!raw) return null;
  if (typeof raw === 'string' || typeof raw === 'number') {
    const s = String(raw).trim();
    return NUMERIC_PIN_ID_REGEX.test(s) ? s : null;
  }
  if (typeof raw !== 'object') return null;
  const candidates = [
    raw.pin_id,
    raw.id,
    raw.origin_pin_id,
    raw.canonical_pin_id,
    raw.root_pin_id,
    raw.orig_pin_id,
    raw.node_id
  ];
  for (const val of candidates) {
    if (val === undefined || val === null) continue;
    const s = toSafePrimitiveString(val).trim();
    if (NUMERIC_PIN_ID_REGEX.test(s)) {
      return s;
    }
  }
  return null;
}

function isPinCandidate(o) {
  if (!o || typeof o !== 'object') return false;
  return Boolean(
    o.title !== undefined ||
    o.description !== undefined ||
    o.images ||
    o.images_orig ||
    o.aggregated_pin_data ||
    o.aggregatedStats ||
    o.aggregatedPinData ||
    o.board ||
    o.pinner ||
    o.save_count !== undefined ||
    o.saveCount !== undefined ||
    o.repin_count !== undefined ||
    o.repinCount !== undefined ||
    o.pinJoin
  );
}

/**
 * Recursively search a Pinterest JSON/Redux/Relay object tree for a pin matching pinId.
 */
export function findPinInTree(obj, pinId, depth = 0) {
  if (depth > 20 || !obj || typeof obj !== 'object') return null;

  const pIdStr = toSafePrimitiveString(pinId);
  if (!pIdStr) return null;
  const idMatch =
    (obj.id && toSafePrimitiveString(obj.id) === pIdStr) ||
    (obj.pin_id && toSafePrimitiveString(obj.pin_id) === pIdStr) ||
    (obj.entityId && toSafePrimitiveString(obj.entityId) === pIdStr) ||
    (obj.node_id && toSafePrimitiveString(obj.node_id) === pIdStr);

  if (idMatch && isPinCandidate(obj)) {
    return obj;
  }

  if (Object.prototype.hasOwnProperty.call(obj, pIdStr) && isPinCandidate(obj[pIdStr])) {
    return obj[pIdStr];
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findPinInTree(item, pinId, depth + 1);
      if (found) return found;
    }
    return null;
  }

  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const found = findPinInTree(obj[key], pinId, depth + 1);
    if (found) return found;
  }

  return null;
}

/**
 * Format and normalize raw pin data into the canonical 48-field schema.
 * Decodes HTML entities on all human-readable text and decodes URLs BEFORE sanitization.
 *
 * UNHYDRATED PIN INVARIANT:
 * If explicit saves are NOT present in the data, save_count is set strictly to NULL (NOT 0).
 */
export function formatPin(pin) {
  if (!pin || typeof pin !== 'object') return null;

  if (
    pin.type === 'interstitial' ||
    pin.type === 'board' ||
    pin.format === 'Related Interests' ||
    isCommercialOrAdPin(pin)
  ) {
    return null;
  }

  const st =
    pin?.aggregated_pin_data?.aggregated_stats ||
    pin?.aggregatedPinData?.aggregatedStats ||
    pin?.aggregatedStats ||
    {};

  // [INVARIANT: STRICT-NUMERIC-SNOWFLAKE-PIN-ID]
  const pinId = extractCanonicalNumericPinId(pin);
  if (!pinId) {
    return null;
  }

  const { annotations, annotationsWithLinks, hasLinkedAnnotations } = extractAnnotations(pin);
  const {
    saves,
    hasExplicitSaves,
    repins,
    hasExplicitRepins,
    comments,
    shareCount,
    isUnhydratedStub,
    normalizedReactions,
    resolvedReactionCount
  } = extractPinMetrics(pin, st);

  const createdRaw = pin.created_at || pin.created_at_pinterest || pin.createdAt;
  let createdAtPinterest = null;
  let ageDays = null;
  if (typeof createdRaw === 'string' || typeof createdRaw === 'number' || createdRaw instanceof Date) {
    const d = new Date(createdRaw);
    if (!isNaN(d.getTime())) {
      createdAtPinterest = d.toISOString();
      const msDiff = Date.now() - d.getTime();
      if (Number.isFinite(msDiff)) {
        ageDays = Math.max(0.1, msDiff / 86400000);
      }
    }
  }

  const { isCarousel, isVideoPin, method, isProduct } = extractCreationMethodAndMedia(pin, {
    hasExplicitSaves,
    isUnhydratedStub
  });

  // Sanitize destination URLs via canonical L0 single-pass entity decode + protocol guard
  const cleanLink = sanitizeDestinationUrl(safeString(pin.link || pin.destination_url || pin.url || ''));
  const domain = normalizeDomain(pin.domain, cleanLink);

  // [INVARIANT: 48-FIELD-AFFILIATE-PRESERVATION] Preserve affiliate/arbitrage tracking links
  const utmLink = sanitizeDestinationUrl(
    toSafePrimitiveString(pin.utmLink) ||
    toSafePrimitiveString(pin.utm_link) ||
    (/utm_/i.test(cleanLink) ? cleanLink : '')
  );
  const trackedLink = sanitizeDestinationUrl(
    toSafePrimitiveString(pin.trackedLink) ||
    toSafePrimitiveString(pin.tracked_link) ||
    (cleanLink.includes('?') ? cleanLink : '')
  );

  // Images
  const rawImageUrl =
    pin.images?.orig?.url ||
    pin.images_orig?.url ||
    pin.images?.['736x']?.url ||
    pin.images_736x?.url ||
    pin.images?.['474x']?.url ||
    pin.images_474x?.url ||
    pin.image_large_url ||
    pin.imageLargeUrl ||
    pin.image_url ||
    pin.image ||
    '';

  const imageUrl = typeof rawImageUrl === 'string' ? sanitizeHttpUrl(rawImageUrl) : '';

  const dominantColor = sanitizeHexColor(pin.dominant_color || pin.dominantColor, '#888888');
  const altText = cleanDecodedText(pin.seoAltText || pin.seo_alt_text || pin.altText || pin.alt_text || pin.auto_alt_text || '');
  const seoTitle = cleanDecodedText(pin.seoTitle || pin.seo_title || '');
  const seoDescription = cleanDecodedText(pin.seoDescription || pin.seo_description || '');

  // [INVARIANT: GUEST-AUDIENCE-EXTRACTION] Extract creator audience from closeupUnifiedAttribution in guest mode
  const creatorFollowers = parseCleanMetric(
    pin.pinner?.follower_count ||
    pin.pinner?.followerCount ||
    pin.creator?.follower_count ||
    pin.closeupUnifiedAttribution?.followerCount ||
    pin.closeupUnifiedAttribution?.follower_count ||
    pin.closeup_attribution?.follower_count ||
    0,
    0,
    { preserveCeiling: true }
  );

  const {
    rawSeoCanonicalUrl,
    resolvedCanonicalPinId,
    isRepin,
    hasExplicitRepinFlag,
    resolvedRootPinId,
    resolvedRootAgeVerified
  } = extractRepinAndRootInfo(pin, pinId, createdAtPinterest);

  const creatorName = cleanDecodedText(
    pin.pinner?.full_name ||
    pin.pinner?.fullName ||
    pin.creator?.full_name ||
    pin.creator_name ||
    pin.closeupUnifiedAttribution?.fullName ||
    pin.closeup_attribution?.full_name ||
    ''
  );
  const pinnerFullName = cleanDecodedText(
    pin.pinner?.full_name ||
    pin.pinner?.fullName ||
    pin.creator?.full_name ||
    pin.closeupUnifiedAttribution?.fullName ||
    ''
  );

  const isForbiddenRichKey = (rk) => {
    if (rk === '__proto__' || rk === 'constructor' || rk === 'prototype') return true;
    const stripped = rk.replace(/[\u0000-\u001F\u007F]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '').trim();
    return stripped === '__proto__' || stripped === 'constructor' || stripped === 'prototype';
  };
  const copySafeRich = (src) => {
    const clean = {};
    for (const [rk, rv] of Object.entries(src)) {
      if (isForbiddenRichKey(rk)) continue;
      clean[rk] = rv;
    }
    return clean;
  };
  const richMetadata = (pin.rich_metadata && typeof pin.rich_metadata === 'object' && !Array.isArray(pin.rich_metadata)) ? {
    ...copySafeRich(pin.rich_metadata),
    ...(pin.rich_metadata.title !== undefined ? { title: cleanDecodedText(pin.rich_metadata.title) } : {}),
    ...(pin.rich_metadata.description !== undefined ? { description: cleanDecodedText(pin.rich_metadata.description) } : {}),
    ...(pin.rich_metadata.site_name !== undefined ? { site_name: cleanDecodedText(pin.rich_metadata.site_name) } : {}),
    url: sanitizeDestinationUrl(toSafePrimitiveString(pin.rich_metadata.url))
  } : (pin.richMetadata ? {
    site_name: cleanDecodedText(pin.richMetadata.siteName || ''),
    title: cleanDecodedText(pin.richMetadata.title || ''),
    description: cleanDecodedText(pin.richMetadata.description || ''),
    url: sanitizeDestinationUrl(toSafePrimitiveString(pin.richMetadata.url)),
    article_published_at: pin.article_published_at || pin.richMetadata.article?.datePublished || null,
    type: pin.richMetadata.type || (pin.richMetadata.article ? 'article' : null)
  } : null);

  const categoryBreadcrumbs = Array.isArray(pin.pinJoin?.seoBreadcrumbs)
    ? pin.pinJoin.seoBreadcrumbs.map((b) => cleanDecodedText(b?.name)).filter(Boolean)
    : (Array.isArray(pin.seo_breadcrumbs) ? pin.seo_breadcrumbs.map((b) => cleanDecodedText(b)).filter(Boolean) : []);

  const seoRelatedInterests = Array.isArray(pin.pinJoin?.seoRelatedInterests)
    ? pin.pinJoin.seoRelatedInterests
      .map((i) => ({ name: cleanDecodedText(i?.name), url: sanitizeHttpUrl(i?.url || '', { allowRelative: true }) }))
      .filter((i) => i.name)
    : (Array.isArray(pin.seo_related_interests)
      ? pin.seo_related_interests.map((i) => (i && typeof i === 'object'
        ? {
            ...copySafeRich(i),
            ...(i.name !== undefined ? { name: cleanDecodedText(i.name) } : {}),
            url: sanitizeHttpUrl(toSafePrimitiveString(i.url), { allowRelative: true })
          }
        : cleanDecodedText(i)))
      : []);

  const titleExtract = extractAuthenticPinTitle(pin, { decodeEntities: false });
  const authenticTitle = cleanDecodedText(titleExtract.title);
  const richTitle = cleanDecodedText(pin.rich_title || pin.rich_metadata?.title || pin.richMetadata?.title || pin.rich_summary?.display_name || '') || null;
  const pinnerUsername = safeString(
    pin.pinner?.username || pin.creator?.username || pin.pinner_username ||
    pin.closeupUnifiedAttribution?.username || pin.closeup_attribution?.username || ''
  );
  const nativeCreatorObj = (pin.native_creator && typeof pin.native_creator === 'object') ? pin.native_creator
    : ((pin.nativeCreator && typeof pin.nativeCreator === 'object') ? pin.nativeCreator : null);
  const originPinnerObj = (pin.originPinner && typeof pin.originPinner === 'object') ? pin.originPinner
    : ((pin.origin_pinner && typeof pin.origin_pinner === 'object') ? pin.origin_pinner : null);
  const originCreatorUsername = safeString(
    nativeCreatorObj?.username || originPinnerObj?.username || pin.origin_creator_username || ''
  );
  const resolvedCreatorUsername = isRepin
    ? (originCreatorUsername || '')
    : (originCreatorUsername || pinnerUsername || safeString(pin.creator_username || ''));

  return {
    pin_id: pinId,
    title: authenticTitle,
    title_tier: titleExtract.title_tier,
    auto_alt_text: titleExtract.auto_alt_text || cleanDecodedText(pin.auto_alt_text || '') || null,
    ...(richTitle ? { rich_title: richTitle } : {}),
    ...(pin._source ? { _source: String(pin._source) } : {}),
    ...(pin._repin_source ? { _repin_source: String(pin._repin_source) } : {}),
    description: cleanDecodedText(
      pin.closeupUnifiedDescription || pin.closeup_unified_description ||
      pin.unauthOnPageDescription || pin.unauth_on_page_description ||
      pin.description || pin.articleBody
    ),
    grid_description: cleanDecodedText(pin.description || pin.gridDescription || ''),
    alt_text: altText,
    seo_title: seoTitle,
    seo_description: seoDescription,
    link: cleanLink,
    domain,
    board_id: safeString(pin.board?.entityId || pin.board?.id || pin.board_id || '') || null,
    board_name: cleanDecodedText(pin.board?.name || pin.board_name),
    creator_username: resolvedCreatorUsername,
    pinner_username: pinnerUsername || null,
    origin_creator_username: originCreatorUsername || null,
    creator_name: creatorName,
    creator_avatar_url: sanitizeHttpUrl(pin.pinner?.image_url || pin.pinner?.imageMediumUrl || pin.pinner?.imageSmallUrl || pin.creator?.image_url || pin.closeupUnifiedAttribution?.imageMediumUrl || '') || null,
    creator_followers: creatorFollowers,
    pinner: {
      username: pinnerUsername,
      full_name: pinnerFullName,
      follower_count: creatorFollowers,
      image_url: sanitizeHttpUrl(pin.pinner?.image_url || pin.pinner?.imageMediumUrl || pin.creator?.image_url || pin.closeupUnifiedAttribution?.imageMediumUrl || '') || null
    },
    ...(nativeCreatorObj ? {
      native_creator: {
        username: safeString(nativeCreatorObj.username || ''),
        full_name: cleanDecodedText(nativeCreatorObj.full_name || nativeCreatorObj.fullName || ''),
        image_url: sanitizeHttpUrl(nativeCreatorObj.image_medium_url || nativeCreatorObj.imageMediumUrl || nativeCreatorObj.image_small_url || '') || null
      }
    } : {}),
    created_at: createdAtPinterest,
    created_at_pinterest: createdAtPinterest,
    method: method || 'pinterest_platform',
    creation_method: method || 'pinterest_platform',
    age_days: ageDays !== null ? Math.round(ageDays * 10) / 10 : null,
    velocity: null,
    image_url: imageUrl,
    dominant_color: dominantColor,
    is_video: isVideoPin,
    is_carousel: isCarousel,
    is_product: isProduct,
    save_count: saves,
    saves,
    has_explicit_saves: hasExplicitSaves,
    repin_count: repins,
    repins,
    has_explicit_repins: hasExplicitRepins,
    comment_count: comments,
    comments,
    share_count: shareCount,
    reaction_count: resolvedReactionCount,
    reactions: normalizedReactions,
    annotations,
    annotations_with_links: annotationsWithLinks,
    has_linked_annotations: hasLinkedAnnotations,
    tags: annotations.map((a) => a.name),
    is_repin: isRepin,
    has_explicit_repin_flag: hasExplicitRepinFlag,
    root_pin_id: resolvedRootPinId,
    root_age_verified: resolvedRootAgeVerified,
    origin_pinner: (pin.originPinner || pin.origin_pinner) ? {
      username: safeString(pin.originPinner?.username || pin.origin_pinner?.username || ''),
      full_name: cleanDecodedText(pin.originPinner?.fullName || pin.origin_pinner?.full_name || ''),
      follower_count: parseCleanMetric(pin.originPinner?.followerCount || pin.origin_pinner?.follower_count || 0, 0, { preserveCeiling: true }),
      image_url: sanitizeHttpUrl(pin.originPinner?.imageMediumUrl || pin.originPinner?.image_medium_url || pin.originPinner?.imageSmallUrl || '') || null,
      is_verified_merchant: Boolean(pin.originPinner?.isVerifiedMerchant || pin.originPinner?.is_verified_merchant)
    } : null,
    domain_official_user: (pin.linkDomain?.officialUser || pin.link_domain?.official_user) ? {
      username: safeString(pin.linkDomain?.officialUser?.username || pin.link_domain?.official_user?.username || ''),
      full_name: cleanDecodedText(pin.linkDomain?.officialUser?.fullName || pin.link_domain?.official_user?.full_name || ''),
      follower_count: parseCleanMetric(pin.linkDomain?.officialUser?.followerCount || pin.link_domain?.official_user?.follower_count || 0, 0, { preserveCeiling: true }),
      is_verified_merchant: Boolean(
        pin.linkDomain?.officialUser?.isVerifiedMerchant ||
        pin.link_domain?.official_user?.is_verified_merchant
      )
    } : null,
    creator_is_verified_merchant: Boolean(pin.pinner?.is_verified_merchant || pin.pinner?.isVerifiedMerchant || pin.creator?.is_verified_merchant || false),
    board_pin_count: parseCleanMetric(pin.board?.pin_count || pin.board?.pinCount || 0),
    board_order_modified_at: pin.board?.board_order_modified_at || pin.board?.boardOrderModifiedAt || null,
    board_url: sanitizeHttpUrl(pin.board?.url || '', { allowRelative: true }) || null,
    image_signature: extractImageSignature(pin, imageUrl) || '',
    seo_noindex_reason: pin.seoNoindexReason || pin.seo_noindex_reason || null,
    is_go_linkless: Boolean(pin.isGoLinkless || pin.is_go_linkless || false),
    utm_link: utmLink,
    tracked_link: trackedLink,
    category_breadcrumbs: categoryBreadcrumbs,
    seo_related_interests: seoRelatedInterests,
    rich_metadata: richMetadata,
    article_published_at: pin.article_published_at || pin.rich_metadata?.article_published_at || null,
    aggregated_pin_data_id: pin.aggregated_pin_data_id || pin.aggregatedPinData?.entityId || null,
    golden_set_interest: pin.golden_set_interest || null,
    seo_canonical_url: rawSeoCanonicalUrl,
    seo_canonical_domain: safeString(pin.pinJoin?.seoCanonicalDomain || pin.seo_canonical_domain || 'www.pinterest.com'),
    canonical_pin_id: resolvedCanonicalPinId,
    canonical_pin_url: resolvedCanonicalPinId
      ? `https://www.pinterest.com/pin/${resolvedCanonicalPinId}/`
      : (sanitizeHttpUrl(pin.seo_canonical_url || '', { pinterestBase: true }) || null),
    visual_objects: Array.isArray(pin.visualObjects) ? pin.visualObjects : (Array.isArray(pin.visual_objects) ? pin.visual_objects : []),
    board_cover_url: sanitizeHttpUrl(pin.board?.image_cover_url || pin.board?.imageCoverUrl || pin.board_cover_url || '') || null,
    board_thumbnail_url: sanitizeHttpUrl(pin.board?.image_thumbnail_url || pin.board?.imageThumbnailUrl || pin.board_thumbnail_url || '') || null,
    top_interest_id: pin.topInterest ?? pin.top_interest ?? null,
    unauth_on_page_title: cleanDecodedText(pin.unauthOnPageTitle || pin.unauth_on_page_title || ''),
    unauth_on_page_description: cleanDecodedText(pin.unauthOnPageDescription || pin.unauth_on_page_description || ''),
    image_dimensions: (
      (typeof pin.images_orig?.width === 'number' || typeof pin.images_orig?.width === 'string') &&
      (typeof pin.images_orig?.height === 'number' || typeof pin.images_orig?.height === 'string') &&
      Number(pin.images_orig.width) > 0 && Number(pin.images_orig.height) > 0
    ) ? {
      width: Number(pin.images_orig.width),
      height: Number(pin.images_orig.height),
      aspect_ratio: Math.round((Number(pin.images_orig.width) / Number(pin.images_orig.height)) * 100) / 100
    } : null
  };
}
