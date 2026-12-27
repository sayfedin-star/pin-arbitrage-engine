/**
 * scripts/lib/keyword-velocity-inspect-record.mjs
 *
 * Layer L6a pure leaf synthesizer for Stage-2 inspected pin records (`<= 210 NL`).
 * Applies canonical `evaluateLivePinMetricAcceptance` guard and sets
 * `was_live_scraped: !isDead && acceptance.acceptedSaves`.
 */

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../src/domain/pin-intelligence-slim.mjs';
import { evaluateLivePinMetricAcceptance } from '../../src/lib/math-hydration.mjs';
import { buildStage1DeepDnaMetaPatch } from '../../src/modules/workspaces/settings-helpers.mjs';
import { resolvePinKeywordId } from './keyword-velocity-guard.mjs';

function resolveSplitLanePidgetsMetrics(detail, isDead, pidgetsPin, { prevSaves, prevRepins, deepAcceptance }) {
  if (
    isDead || !detail || !pidgetsPin || typeof pidgetsPin !== 'object' ||
    pidgetsPin.is_missing === true || pidgetsPin.is_transient_error === true
  ) {
    return {
      saveCount: deepAcceptance.saveCount,
      repinCount: deepAcceptance.repinCount,
      acceptedSaves: deepAcceptance.acceptedSaves,
      acceptedRepins: deepAcceptance.acceptedRepins
    };
  }
  const pidgetsAcc = evaluateLivePinMetricAcceptance(pidgetsPin, {
    prevSaves,
    prevRepins,
    requireExplicitSavesForPositive: true
  });
  const rawRepins = pidgetsPin.repin_count ?? pidgetsPin.repins;
  const malformedRepins = rawRepins !== null && rawRepins !== undefined && pidgetsAcc.liveRepins === null;
  const pidgetsMetricsClean = !pidgetsAcc.repinsCollapsed && !malformedRepins;
  const usePidgetsSaves = Boolean(!deepAcceptance.acceptedSaves && pidgetsAcc.acceptedSaves && pidgetsMetricsClean);
  const usePidgetsRepins = Boolean(!deepAcceptance.acceptedRepins && pidgetsAcc.acceptedRepins && pidgetsMetricsClean);
  return {
    saveCount: usePidgetsSaves ? pidgetsAcc.saveCount : deepAcceptance.saveCount,
    repinCount: usePidgetsRepins ? pidgetsAcc.repinCount : deepAcceptance.repinCount,
    acceptedSaves: Boolean(deepAcceptance.acceptedSaves || usePidgetsSaves),
    acceptedRepins: Boolean(deepAcceptance.acceptedRepins || usePidgetsRepins)
  };
}

/**
 * Pure inspected-pin record synthesizer combining Stage-2 deep detail with baseline pin metadata.
 */
export function buildInspectedPinRecord(
  pin,
  detail,
  {
    fetchRes,
    fetchError,
    isDead,
    pinResourceChecked,
    nonTransientDeepAttempt = undefined,
    nowMs = Date.now(),
    targetUtcDate = null,
    pidgetsPin = null
  },
  kw
) {
  const meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const prevKnownSaves = pin.save_count != null ? Number(pin.save_count) : null;
  const prevKnownRepins = pin.repin_count != null ? Number(pin.repin_count) : null;
  const acceptance = evaluateLivePinMetricAcceptance(isDead ? null : detail, {
    prevSaves: prevKnownSaves,
    prevRepins: prevKnownRepins
  });
  const mergedMetrics = resolveSplitLanePidgetsMetrics(detail, isDead, pidgetsPin, {
    prevSaves: prevKnownSaves,
    prevRepins: prevKnownRepins,
    deepAcceptance: acceptance
  });
  const authenticSaves = mergedMetrics.saveCount;
  const hasExplicitSaves = mergedMetrics.acceptedSaves;
  const resStatus = Number(fetchRes?.status);
  const hasClean2xxStatus = !Number.isFinite(resStatus) || resStatus === 0 || (resStatus >= 200 && resStatus < 300);
  const isNonTransientResponse = Boolean(
    !isDead &&
    !fetchError &&
    detail &&
    (nonTransientDeepAttempt === true || (
      nonTransientDeepAttempt !== false &&
      fetchRes &&
      typeof fetchRes === 'object' &&
      fetchRes.ok === true &&
      hasClean2xxStatus &&
      fetchRes.isTransient !== true &&
      fetchRes.is_transient_error !== true &&
      fetchRes.rate_limited !== true &&
      fetchRes.rateLimited !== true &&
      fetchRes.circuit_open !== true &&
      fetchRes.circuitOpen !== true
    ))
  );
  const cleanTargetUtcDate = /^\d{4}-\d{2}-\d{2}$/.test(String(targetUtcDate || '').trim())
    ? String(targetUtcDate).trim()
    : null;
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const todayUtcIso = cleanTargetUtcDate || new Date(safeNowMs).toISOString().slice(0, 10);
  const lacksHydratedBaseline = pin?.save_count == null || pin?.is_hydrated === false;
  const shouldStampAttemptUtc = Boolean(!isDead && isNonTransientResponse && !hasExplicitSaves && lacksHydratedBaseline);
  const authenticRepins = mergedMetrics.repinCount;
  const authenticComments = (detail?.comments != null || detail?.comment_count != null)
    ? Number(detail?.comments ?? detail?.comment_count)
    : (pin.comment_count != null ? Number(pin.comment_count) : null);
  const authenticShares = (detail?.shares != null || detail?.share_count != null)
    ? Number(detail?.shares ?? detail?.share_count)
    : (pin.share_count != null ? Number(pin.share_count) : null);

  const description = detail?.description || pin.description || '';
  const altText = detail?.alt_text || detail?.altText || detail?.seo_alt_text || pin.alt_text || '';
  const rawDominantColor = String(detail?.dominant_color || detail?.dominantColor || pin.dominant_color || '').trim();
  const dominantColor = (!rawDominantColor || rawDominantColor.toLowerCase() === '#888888') ? null : rawDominantColor;
  const creator = detail?.pinner?.username || detail?.creator_username || pin.creator_username || '';
  const board = detail?.board?.name || pin.board_name || '';
  const method = detail?.method || detail?.creation_method || pin.creation_method || pin.method || pin.metadata?.method || 'pinterest_platform';
  const createdAtPinterest = detail?.created_at_pinterest || detail?.created_at || pin.created_at_pinterest || pin.created_at || null;

  const cleanNewAnnotations = sanitizeVisualAnnotations(
    detail?.annotations || detail?.visual_annotations || detail?.tags || detail?.pinJoin?.visualAnnotation,
    { maxItems: MAX_VISUAL_ANNOTATION_TAGS }
  );
  const cleanExistingAnnotations = sanitizeVisualAnnotations(pin.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  const finalAnnotations = (detail?.has_linked_annotations && cleanNewAnnotations.length > 0)
    ? cleanNewAnnotations
    : sanitizeVisualAnnotations([...cleanNewAnnotations, ...cleanExistingAnnotations], { maxItems: MAX_VISUAL_ANNOTATION_TAGS });

  const rawLinkedAnnotations = Array.isArray(detail?.annotations_with_links) && detail.annotations_with_links.length > 0
    ? detail.annotations_with_links
    : (Array.isArray(detail?.annotations) ? detail.annotations.filter((a) => a && typeof a === 'object' && (a.url || a.idea_id)) : []);
  const cleanLinkedAnnotations = rawLinkedAnnotations
    .map((a) => ({
      name: typeof a?.name === 'string' ? a.name.trim() : '',
      idea_id: a?.idea_id ? String(a.idea_id).trim() : null,
      url: typeof a?.url === 'string' && a.url.trim() ? a.url.trim() : null
    }))
    .filter((a) => a.name.length >= 2 && !/^\[object\s+object\]$/i.test(a.name))
    .slice(0, MAX_VISUAL_ANNOTATION_TAGS);

  const isVerifiedLiveDeepFetch = Boolean(
    fetchRes?.ok === true &&
    detail &&
    !isDead &&
    !fetchError &&
    fetchRes?.isPartialFallback !== true &&
    detail?.is_partial_fallback !== true &&
    (acceptance.acceptedSaves || Boolean(createdAtPinterest) || Boolean(detail?.image_signature) || cleanNewAnnotations.length > 0)
  );
  const dnaPatch = buildStage1DeepDnaMetaPatch({
    pinResourceChecked: Boolean(isVerifiedLiveDeepFetch && pinResourceChecked),
    hadAnnotations: finalAnnotations.length > 0 || cleanLinkedAnnotations.length > 0,
    prevDeepDnaCheckedAt: meta.deep_dna_checked_at || null,
    prevEmptyAnnotationRetriedAt: meta.empty_annotation_retried_at || null,
    nowIso: new Date().toISOString()
  });
  const deepDnaCheckedAt = dnaPatch.deep_dna_checked_at || null;
  const emptyAnnotationRetriedAt = dnaPatch.empty_annotation_retried_at || null;

  const rawBoardCount = detail?.board_pin_count != null ? Number(detail.board_pin_count) : (meta.board_pin_count != null ? Number(meta.board_pin_count) : null);
  const validBoardCount = (rawBoardCount != null && !isNaN(rawBoardCount) && rawBoardCount > 0) ? rawBoardCount : null;
  const resolvedBoardId = String(detail?.board_id || detail?.board?.id || pin.board_id || meta.board_id || '').trim() || null;
  const resolvedBoardUrl = String(detail?.board_url || detail?.board?.url || pin.board_url || meta.board_url || '').trim() || null;
  const resolvedImageSig = String(detail?.image_signature || pin.image_signature || meta.image_signature || '').trim() || null;
  const resolvedIsRepin = typeof detail?.is_repin === 'boolean'
    ? detail.is_repin
    : (typeof pin.is_repin === 'boolean' ? pin.is_repin : (typeof meta.is_repin === 'boolean' ? meta.is_repin : undefined));
  const resolvedHasExplicitRepinFlag = typeof detail?.has_explicit_repin_flag === 'boolean'
    ? detail.has_explicit_repin_flag
    : (typeof detail?.is_repin === 'boolean'
      ? true
      : (typeof pin.has_explicit_repin_flag === 'boolean'
        ? pin.has_explicit_repin_flag
        : (typeof meta.has_explicit_repin_flag === 'boolean'
          ? meta.has_explicit_repin_flag
          : (typeof resolvedIsRepin === 'boolean' ? Boolean(pin.root_age_verified === true || meta.root_age_verified === true || resolvedIsRepin === true) : undefined))));
  const resolvedRootPinId = resolveNonSelfRootPinId(detail?.root_pin_id ?? pin.root_pin_id ?? meta.root_pin_id, pin.pin_id);
  const resolvedRootAgeVerified = typeof detail?.root_age_verified === 'boolean'
    ? detail.root_age_verified
    : (typeof pin.root_age_verified === 'boolean' ? pin.root_age_verified : (typeof meta.root_age_verified === 'boolean' ? meta.root_age_verified : undefined));

  const extraMeta = {
    description: description ? String(description).trim() : null,
    seo_title: (detail?.seo_title || meta.seo_title || '').trim() || null,
    seo_description: (detail?.seo_description || meta.seo_description || '').trim() || null,
    canonical_pin_id: resolveNonSelfRootPinId(detail?.canonical_pin_id || meta.canonical_pin_id, pin.pin_id),
    canonical_pin_url: detail?.canonical_pin_url || meta.canonical_pin_url || null,
    seo_canonical_url: (detail?.seo_canonical_url || meta.seo_canonical_url || '').trim() || null,
    aggregated_pin_data_id: detail?.aggregated_pin_data_id || meta.aggregated_pin_data_id || null,
    domain_official_user: detail?.domain_official_user?.username ? detail.domain_official_user : (meta.domain_official_user || null),
    board_pin_count: validBoardCount,
    board_order_modified_at: detail?.board_order_modified_at || meta.board_order_modified_at || null,
    board_cover_url: detail?.board_cover_url || meta.board_cover_url || null,
    board_thumbnail_url: detail?.board_thumbnail_url || meta.board_thumbnail_url || null,
    image_dimensions: detail?.image_dimensions || meta.image_dimensions || null,
    rich_metadata: detail?.rich_metadata || meta.rich_metadata || null,
    article_published_at: detail?.article_published_at || detail?.rich_metadata?.article_published_at || meta.article_published_at || null,
    seo_related_interests: Array.isArray(detail?.seo_related_interests) && detail.seo_related_interests.length > 0 ? detail.seo_related_interests : (meta.seo_related_interests || []),
    category_breadcrumbs: Array.isArray(detail?.category_breadcrumbs) && detail.category_breadcrumbs.length > 0 ? detail.category_breadcrumbs : (meta.category_breadcrumbs || []),
    visual_objects: Array.isArray(detail?.visual_objects) && detail.visual_objects.length > 0 ? detail.visual_objects : (meta.visual_objects || []),
    annotations_with_links: cleanLinkedAnnotations.length > 0 ? cleanLinkedAnnotations : (meta.annotations_with_links || []),
    deep_dna_checked_at: deepDnaCheckedAt,
    ...(emptyAnnotationRetriedAt ? { empty_annotation_retried_at: emptyAnnotationRetriedAt } : {}),
    ...(shouldStampAttemptUtc ? { hydration_attempted_utc: todayUtcIso } : {}),
    golden_set_interest: detail?.golden_set_interest || meta.golden_set_interest || null,
    ...(typeof resolvedHasExplicitRepinFlag === 'boolean' ? { has_explicit_repin_flag: resolvedHasExplicitRepinFlag } : {}),
    ...(typeof resolvedRootAgeVerified === 'boolean' ? { root_age_verified: resolvedRootAgeVerified } : {}),
    origin_pinner: detail?.origin_pinner || meta.origin_pinner || null,
    ...(isDead ? {
      is_deleted: true,
      deleted_status: 'archived_404',
      deleted_at: meta.deleted_at || new Date().toISOString()
    } : {}),
    pinner: detail?.creator_username ? {
      username: detail.creator_username,
      full_name: detail.creator_name || meta.pinner?.full_name || '',
      follower_count: Number(detail.creator_followers || meta.pinner?.follower_count || 0),
      image_small_url: detail.creator_avatar_url || meta.pinner?.image_small_url || null,
      is_verified_merchant: Boolean(detail.creator_is_verified_merchant || meta.pinner?.is_verified_merchant)
    } : (meta.pinner || null)
  };

  return {
    pin_id: pin.pin_id,
    creator_username: creator,
    board_name: board,
    board_slug: board ? board.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') : '',
    ...(resolvedBoardId ? { board_id: resolvedBoardId } : {}),
    ...(resolvedBoardUrl ? { board_url: resolvedBoardUrl } : {}),
    ...(resolvedImageSig ? { image_signature: resolvedImageSig } : {}),
    title: detail?.title || pin.title,
    domain: detail?.domain || pin.domain,
    destination_url: detail?.link || pin.destination_url,
    image_url: detail?.image_url || pin.image_url,
    description,
    alt_text: altText,
    dominant_color: dominantColor,
    visual_annotations: finalAnnotations,
    method,
    creation_method: method,
    created_at_pinterest: createdAtPinterest,
    created_at: createdAtPinterest,
    save_count: isDead ? null : authenticSaves,
    has_explicit_saves: isDead ? false : hasExplicitSaves,
    repin_count: isDead ? null : authenticRepins,
    has_explicit_repins: isDead ? false : mergedMetrics.acceptedRepins,
    comment_count: isDead ? null : authenticComments,
    share_count: isDead ? null : authenticShares,
    daily_save_velocity: null,
    daily_repin_velocity: null,
    delta_saves_24h: null,
    delta_repins_24h: null,
    rank_position: pin.rank_position,
    keyword_id: resolvePinKeywordId(pin, kw),
    is_deleted: isDead,
    from_hydration_cache: false,
    ...(shouldStampAttemptUtc ? { scrape_failed: true } : {}),
    was_live_scraped: !isDead && hasExplicitSaves,
    is_hydrated: isDead ? false : Boolean(detail && (hasExplicitSaves || mergedMetrics.acceptedRepins) && authenticSaves !== null),
    enrichment_lane: isDead ? 'deleted' : 'deep',
    ...(typeof resolvedIsRepin === 'boolean' ? { is_repin: resolvedIsRepin } : {}),
    ...(typeof resolvedHasExplicitRepinFlag === 'boolean' ? { has_explicit_repin_flag: resolvedHasExplicitRepinFlag } : {}),
    ...(resolvedRootPinId ? { root_pin_id: resolvedRootPinId } : {}),
    ...(typeof resolvedRootAgeVerified === 'boolean' ? { root_age_verified: resolvedRootAgeVerified } : {}),
    extra_meta: extraMeta
  };
}
