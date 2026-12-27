/**
 * src/modules/pins/four-pillar-sync-helpers.mjs
 *
 * Pure input normalization, 48-field metadata construction, baseline resolution,
 * and 3-state velocity math extracted from `src/modules/pins/four-pillar-sync.mjs` (`< 280 LOC`).
 */

import { toNullableNonNegNum as parseOptionalNonNegNum } from '../../lib/validators.mjs';
import { calculateDailyVelocity } from '../../lib/math-scoring.mjs';
import { isRepinHydrationJump, detectHydrationJump } from '../../lib/math-hydration.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { normalizeCanonicalCreationMethod } from '../../domain/normalizers.mjs';
import { buildStage1DeepDnaMetaPatch } from '../workspaces/settings-helpers.mjs';
import { extractCanonicalUmpFields, safeParseIsoTimestamp } from './ingest-normalizer.mjs';
import { isConfirmedDeletedPin } from './ingest-normalizer-fields.mjs';
import { resolveCanonicalDeletedStatus } from '../../lib/live-pin-sql.mjs';

export function toIsoDateStr(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function buildSyncMetadataPayload(
  scrapedPin,
  canonicalSyncMethod,
  isCarousel,
  syncAnnotations,
  cleanLinkedAnnotations,
  { isConfirmedDeleted = false, existingMeta = null, nowIso = new Date().toISOString() } = {}
) {
  const rawMetaToStore = {
    alt_text: scrapedPin.alt_text || scrapedPin.seo_title || '',
    description: scrapedPin.description || '',
    board_name: scrapedPin.board_name || '',
    creation_method: canonicalSyncMethod,
    method: canonicalSyncMethod,
    is_carousel: isCarousel,
    created_at_pinterest: scrapedPin.created_at_pinterest || scrapedPin.created_at || '',
    is_repin: typeof scrapedPin.is_repin === 'boolean' ? scrapedPin.is_repin : (typeof scrapedPin.isRepin === 'boolean' ? scrapedPin.isRepin : null),
    origin_pinner: scrapedPin.origin_pinner || null,
    domain_official_user: scrapedPin.domain_official_user || null,
    creator_is_verified_merchant: Boolean(scrapedPin.creator_is_verified_merchant),
    has_affiliate_redirect: Boolean(scrapedPin.has_affiliate_redirect || scrapedPin.affiliate_link || scrapedPin.is_affiliate),
    affiliate_networks: Array.isArray(scrapedPin.affiliate_networks) ? scrapedPin.affiliate_networks : [],
    utm_source: scrapedPin.utm_source || null,
    utm_medium: scrapedPin.utm_medium || null,
    utm_campaign: scrapedPin.utm_campaign || null,
    utm_content: scrapedPin.utm_content || null,
    utm_link: scrapedPin.utm_link || scrapedPin.utmLink || null,
    tracked_link: scrapedPin.tracked_link || scrapedPin.trackedLink || null,
    is_fresh_angle: Boolean(scrapedPin.is_fresh_angle),
    creator_followers: scrapedPin.creator_followers ?? scrapedPin.pinner?.follower_count ?? null,
    pinner: scrapedPin.pinner || null,
    closeupUnifiedAttribution: scrapedPin.closeupUnifiedAttribution || null,
    closeup_attribution: scrapedPin.closeup_attribution || null,
    link_domain: scrapedPin.link_domain || scrapedPin.domain || null,
    shopping_flags: Array.isArray(scrapedPin.shopping_flags) ? scrapedPin.shopping_flags : [],
    seo_title: scrapedPin.seo_title || scrapedPin.alt_text || '',
    seo_description: scrapedPin.seo_description || scrapedPin.description || '',
    seo_canonical_url: scrapedPin.seo_canonical_url || scrapedPin.canonical_url || '',
    canonical_pin_id: resolveNonSelfRootPinId(scrapedPin.canonical_pin_id || scrapedPin.canonicalPinId, scrapedPin.pin_id || scrapedPin.id) || '',
    seo_related_interests: Array.isArray(scrapedPin.seo_related_interests) ? scrapedPin.seo_related_interests : (scrapedPin.related_interests || []),
    rich_metadata: scrapedPin.rich_metadata || scrapedPin.richMetadata || null,
    image_signature: scrapedPin.image_signature || scrapedPin.imageSignature || null,
    image_dimensions: scrapedPin.image_dimensions || scrapedPin.imageDimensions || (scrapedPin.width && scrapedPin.height ? { width: scrapedPin.width, height: scrapedPin.height } : null),
    seo_noindex_reason: scrapedPin.seo_noindex_reason || null,
    is_go_linkless: Boolean(scrapedPin.is_go_linkless || scrapedPin.isGoLinkless || scrapedPin.is_linkless),
    category_breadcrumbs: Array.isArray(scrapedPin.category_breadcrumbs) ? scrapedPin.category_breadcrumbs : (scrapedPin.breadcrumbs || []),
    board_pin_count: scrapedPin.board_pin_count ?? scrapedPin.boardPinCount ?? null,
    visual_objects: Array.isArray(scrapedPin.visual_objects) ? scrapedPin.visual_objects : (scrapedPin.visualObjects || []),
    reactions: scrapedPin.reactions && typeof scrapedPin.reactions === 'object' ? scrapedPin.reactions : null,
    origin_pinner_followers: scrapedPin.origin_pinner_followers ?? scrapedPin.origin_pinner?.follower_count ?? null,
    is_product: Boolean(scrapedPin.is_product || scrapedPin.isProduct || (Array.isArray(scrapedPin.shopping_flags) && scrapedPin.shopping_flags.includes('is_product'))),
    is_video: Boolean(scrapedPin.is_video || scrapedPin.isVideo || scrapedPin.video_url),
    shopping_data: scrapedPin.shopping_data || scrapedPin.shoppingData || null
  };

  const metaToStore = {};
  for (const [k, v] of Object.entries(rawMetaToStore)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === 'object' && Object.keys(v).length === 0) continue;
    metaToStore[k] = v;
  }

  if (cleanLinkedAnnotations.length > 0) metaToStore.annotations_with_links = cleanLinkedAnnotations;
  const isVerifiedPinResource = Boolean(
    scrapedPin.pin_resource_checked === true ||
    scrapedPin._pin_resource_checked === true ||
    scrapedPin.pinResourceChecked === true ||
    scrapedPin._source === 'PinResource'
  );
  const prevMeta = (existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta)) ? existingMeta : {};
  const inputPrevDeepDnaCheckedAt = scrapedPin.deep_dna_checked_at ?? scrapedPin.metadata?.deep_dna_checked_at ?? null;
  const inputPrevEmptyAnnotationRetriedAt = scrapedPin.empty_annotation_retried_at ?? scrapedPin.metadata?.empty_annotation_retried_at ?? null;
  const stage1Patch = buildStage1DeepDnaMetaPatch({
    pinResourceChecked: isVerifiedPinResource && !isConfirmedDeleted,
    hadAnnotations: syncAnnotations.length > 0 || cleanLinkedAnnotations.length > 0,
    prevDeepDnaCheckedAt: prevMeta.deep_dna_checked_at ?? inputPrevDeepDnaCheckedAt ?? null,
    prevEmptyAnnotationRetriedAt: prevMeta.empty_annotation_retried_at ?? inputPrevEmptyAnnotationRetriedAt ?? null,
    nowIso
  });
  Object.assign(metaToStore, stage1Patch);
  if (isConfirmedDeleted) {
    metaToStore.is_deleted = true;
    metaToStore.deleted_status = resolveCanonicalDeletedStatus(scrapedPin);
    metaToStore.deleted_at = safeParseIsoTimestamp(scrapedPin.deleted_at || scrapedPin.metadata?.deleted_at) || nowIso;
  }

  return { rawMetaToStore, metaToStore, isVerifiedPinResource, inputPrevDeepDnaCheckedAt, inputPrevEmptyAnnotationRetriedAt };
}

export function applyExistingStage1MetaPatch(metaToStore, {
  existingMeta = null,
  inputPrevDeepDnaCheckedAt = null,
  inputPrevEmptyAnnotationRetriedAt = null,
  isVerifiedPinResource = false,
  isConfirmedDeleted = false,
  hasAnnotations = false,
  nowIso = new Date().toISOString()
} = {}) {
  const baseMeta = { ...(metaToStore && typeof metaToStore === 'object' ? metaToStore : {}) };
  delete baseMeta.deep_dna_checked_at;
  delete baseMeta.empty_annotation_retried_at;
  const prevMeta = (existingMeta && typeof existingMeta === 'object' && !Array.isArray(existingMeta)) ? existingMeta : {};
  const patch = buildStage1DeepDnaMetaPatch({
    pinResourceChecked: Boolean(isVerifiedPinResource && !isConfirmedDeleted),
    hadAnnotations: Boolean(hasAnnotations),
    prevDeepDnaCheckedAt: prevMeta.deep_dna_checked_at ?? inputPrevDeepDnaCheckedAt ?? null,
    prevEmptyAnnotationRetriedAt: prevMeta.empty_annotation_retried_at ?? inputPrevEmptyAnnotationRetriedAt ?? null,
    nowIso
  });
  return { ...baseMeta, ...patch };
}

export function prepareFourPillarSyncInput(scrapedPin, cleanPinId) {
  const isConfirmedDeleted = isConfirmedDeletedPin(scrapedPin);
  const rawSaves = (scrapedPin.saves !== undefined && scrapedPin.saves !== null)
    ? scrapedPin.saves
    : ((scrapedPin.save_count !== undefined && scrapedPin.save_count !== null) ? scrapedPin.save_count : null);
  const isUnhydratedSaves = isConfirmedDeleted
    || (rawSaves === null || rawSaves === undefined || rawSaves === '')
    || (scrapedPin.has_explicit_saves === false && Number(rawSaves || 0) === 0);
  const newSaves = (!isUnhydratedSaves && Number.isFinite(Number(rawSaves))) ? Math.max(0, Number(rawSaves)) : null;
  const hasExplicitScrapedSaves = !isConfirmedDeleted && (Boolean(scrapedPin.has_explicit_saves) || (newSaves !== null && newSaves > 0));

  const rawRepins = (scrapedPin.repins !== undefined && scrapedPin.repins !== null)
    ? scrapedPin.repins
    : ((scrapedPin.repin_count !== undefined && scrapedPin.repin_count !== null) ? scrapedPin.repin_count : null);
  const isUnhydratedRepins = isConfirmedDeleted
    || (rawRepins === null || rawRepins === undefined || rawRepins === '')
    || (scrapedPin.has_explicit_repins === false && Number(rawRepins || 0) === 0)
    || (scrapedPin.has_explicit_saves === false && Number(rawRepins || 0) === 0);
  const newRepins = (!isUnhydratedRepins && Number.isFinite(Number(rawRepins))) ? Math.max(0, Number(rawRepins)) : null;

  const newComments = parseOptionalNonNegNum(scrapedPin.comments ?? scrapedPin.comment_count);
  const newShares = parseOptionalNonNegNum(scrapedPin.share_count ?? scrapedPin.shares);
  const totalReactions = Number(
    scrapedPin.total_reaction_count ??
    (scrapedPin.reactions && typeof scrapedPin.reactions === 'object'
      ? Object.values(scrapedPin.reactions).reduce((acc, v) => acc + (Number(v) || 0), 0)
      : 0)
  );

  const isCarousel = Boolean(
    scrapedPin.is_carousel || scrapedPin.isCarousel || scrapedPin.method === 'carousel' || scrapedPin.creation_method === 'carousel'
  );
  const canonicalSyncMethod = isCarousel
    ? 'carousel'
    : normalizeCanonicalCreationMethod(scrapedPin.creation_method || scrapedPin.method || 'pinterest_platform', { isHydrated: true });

  const cleanCreatedAtIso = safeParseIsoTimestamp(scrapedPin.created_at_pinterest || scrapedPin.created_at);
  const rawColor = String(scrapedPin.dominant_color || scrapedPin.dominantColor || '').trim();
  const cleanSyncDominantColor = (!rawColor || rawColor.toLowerCase() === '#888888') ? null : rawColor;

  const rawLinkedAnnotations = Array.isArray(scrapedPin.annotations_with_links) && scrapedPin.annotations_with_links.length > 0
    ? scrapedPin.annotations_with_links
    : (Array.isArray(scrapedPin.annotations) ? scrapedPin.annotations.filter((a) => a && typeof a === 'object' && (a.url || a.idea_id)) : []);
  const cleanLinkedAnnotations = rawLinkedAnnotations
    .map((a) => ({
      name: typeof a?.name === 'string' ? a.name.trim() : '',
      idea_id: a?.idea_id ? String(a.idea_id).trim() : null,
      url: typeof a?.url === 'string' && a.url.trim() ? a.url.trim() : null
    }))
    .filter((a) => a.name.length >= 2 && !/^\[object\s+object\]$/i.test(a.name))
    .slice(0, MAX_VISUAL_ANNOTATION_TAGS);

  const mappedAnnotations = sanitizeVisualAnnotations(
    (scrapedPin.has_linked_annotations && Array.isArray(scrapedPin.annotations) && scrapedPin.annotations.length > 0)
      ? scrapedPin.annotations
      : (Array.isArray(scrapedPin.visual_annotations) && scrapedPin.visual_annotations.length > 0
        ? scrapedPin.visual_annotations
        : scrapedPin.annotations),
    { maxItems: MAX_VISUAL_ANNOTATION_TAGS }
  );
  const syncAnnotations = mappedAnnotations.length > 0
    ? mappedAnnotations
    : sanitizeVisualAnnotations(scrapedPin.visual_style_tags, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });

  const {
    rawMetaToStore,
    metaToStore,
    isVerifiedPinResource,
    inputPrevDeepDnaCheckedAt,
    inputPrevEmptyAnnotationRetriedAt
  } = buildSyncMetadataPayload(
    scrapedPin, canonicalSyncMethod, isCarousel, syncAnnotations, cleanLinkedAnnotations, { isConfirmedDeleted }
  );
  const canonicalUmpFields = extractCanonicalUmpFields(scrapedPin, metaToStore, {
    pinId: cleanPinId,
    createdAtIso: cleanCreatedAtIso
  });

  return {
    isConfirmedDeleted,
    isVerifiedPinResource,
    inputPrevDeepDnaCheckedAt,
    inputPrevEmptyAnnotationRetriedAt,
    hasAnnotations: syncAnnotations.length > 0 || cleanLinkedAnnotations.length > 0,
    newSaves,
    hasExplicitScrapedSaves,
    newRepins,
    newComments,
    newShares,
    totalReactions,
    cleanCreatedAtIso,
    cleanSyncDominantColor,
    syncAnnotations,
    rawMetaToStore,
    metaToStore,
    canonicalUmpFields
  };
}

export function resolveBaselineContext({ priorDayShardRow, todayShardRow, targetRows, displacedRows, todayUtcStr }) {
  let baselineSaves = null;
  let baselineDate = null;
  let baselineIsHydrated = undefined;
  let baselineRepins = null;

  if (priorDayShardRow) {
    baselineSaves = parseOptionalNonNegNum(priorDayShardRow.save_count);
    baselineDate = priorDayShardRow.snapshot_date;
    baselineIsHydrated = priorDayShardRow.is_hydrated === false ? false : (priorDayShardRow.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(priorDayShardRow.repin_count);
  } else if (targetRows.length > 0) {
    const priorCrawlRow = targetRows.find((r) => {
      const cIso = toIsoDateStr(r.crawled_at || r.updated_at || r.last_scraped_at);
      return cIso && cIso < todayUtcStr && r.save_count !== null && r.save_count !== undefined && Number.isFinite(Number(r.save_count));
    });
    const r0 = priorCrawlRow || targetRows[0];
    baselineSaves = parseOptionalNonNegNum(r0.save_count);
    baselineDate = r0.crawled_at || r0.last_scraped_at || r0.updated_at || null;
    baselineIsHydrated = r0.is_hydrated === false ? false : (r0.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(r0.repin_count);
  } else if (displacedRows.length > 0) {
    const d0 = displacedRows[0];
    baselineSaves = parseOptionalNonNegNum(d0.save_count);
    baselineDate = d0.displaced_date || d0.updated_at || d0.last_scraped_at || null;
    baselineIsHydrated = d0.is_hydrated === false ? false : (d0.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(d0.repin_count);
  } else if (todayShardRow) {
    baselineSaves = parseOptionalNonNegNum(todayShardRow.save_count);
    baselineDate = todayShardRow.snapshot_date;
    baselineIsHydrated = todayShardRow.is_hydrated === false ? false : (todayShardRow.is_hydrated === true ? true : undefined);
    baselineRepins = parseOptionalNonNegNum(todayShardRow.repin_count);
  }

  return { baselineSaves, baselineDate, baselineIsHydrated, baselineRepins };
}

export function computeFourPillarSyncVelocities({
  nowDate,
  todayUtcStr,
  baselineSaves,
  baselineDate,
  baselineIsHydrated,
  baselineRepins,
  newSaves,
  hasExplicitScrapedSaves,
  newRepins,
  cleanCreatedAtIso,
  targetRows,
  displacedRows
}) {
  const baselineDateIso = toIsoDateStr(baselineDate);
  const hasPriorDayBaseline = Boolean(baselineDateIso && baselineDateIso < todayUtcStr);
  const daysElapsed = hasPriorDayBaseline
    ? Math.max(1, Math.round((Date.parse(`${todayUtcStr}T00:00:00Z`) - Date.parse(`${baselineDateIso}T00:00:00Z`)) / 86400000))
    : 1;

  const resolvedCreatedAtIso = cleanCreatedAtIso
    || safeParseIsoTimestamp(targetRows[0]?.created_at_pinterest || displacedRows[0]?.created_at_pinterest);
  const pinAgeDays = resolvedCreatedAtIso
    ? Math.max(0, (nowDate.getTime() - Date.parse(resolvedCreatedAtIso)) / 86400000)
    : null;

  const isUnhydratedBaseline = hasPriorDayBaseline && (baselineSaves === null || baselineIsHydrated === false);
  const jumpDetected = detectHydrationJump({
    currentSaves: newSaves,
    baselineSaves,
    currentRepins: newRepins,
    baselineRepins,
    baselineIsHydrated,
    elapsedDays: hasPriorDayBaseline ? daysElapsed : 0,
    pinAgeDays,
    pinCreatedAt: resolvedCreatedAtIso,
    currentDate: nowDate
  });
  const computedVelocity = jumpDetected
    ? 0
    : calculateDailyVelocity({
        currentSaves: newSaves,
        baselineSaves,
        currentRepins: newRepins,
        baselineRepins,
        baselineIsHydrated,
        pinAgeDays,
        pinCreatedAt: resolvedCreatedAtIso,
        currentDate: nowDate,
        baselineDate
      });

  const isRepinCeiling = (newRepins !== null && newRepins >= 10000001) || (baselineRepins !== null && baselineRepins >= 10000001);
  const repinJumpDetected = isRepinCeiling || isRepinHydrationJump(
    { save_count: baselineSaves, repin_count: baselineRepins, is_hydrated: baselineIsHydrated },
    { save_count: newSaves, repin_count: newRepins },
    { prevIsHydrated: baselineIsHydrated, elapsedDays: hasPriorDayBaseline ? daysElapsed : 0, pinAgeDays, pinCreatedAt: resolvedCreatedAtIso }
  );
  const rawRepinDelta = (repinJumpDetected || newRepins === null || baselineRepins === null) ? 0 : Math.max(0, newRepins - baselineRepins);
  const dailyRepinVelocityFromBaseline = Math.min(25000, Math.round((rawRepinDelta / daysElapsed) * 100) / 100);
  const dailyRepinDeltaFromBaseline = Math.min(25000, Math.round(rawRepinDelta / daysElapsed));

  const syncVelocityVal = (newSaves === null || !hasPriorDayBaseline)
    ? null
    : (jumpDetected
      ? 0
      : ((hasExplicitScrapedSaves && baselineSaves !== null && baselineSaves > 0 && newSaves < baselineSaves)
        ? 0
        : computedVelocity));
  const syncSavesDelta = (syncVelocityVal === null || isUnhydratedBaseline)
    ? null
    : Math.round(syncVelocityVal);
  const syncRepinVelocity = (newRepins === null || baselineRepins === null || !hasPriorDayBaseline)
    ? null
    : (repinJumpDetected ? 0 : dailyRepinVelocityFromBaseline);
  const syncRepinsDelta = (newRepins === null || baselineRepins === null || !hasPriorDayBaseline || isUnhydratedBaseline)
    ? null
    : (repinJumpDetected ? 0 : dailyRepinDeltaFromBaseline);

  return { syncVelocityVal, syncSavesDelta, syncRepinVelocity, syncRepinsDelta };
}
