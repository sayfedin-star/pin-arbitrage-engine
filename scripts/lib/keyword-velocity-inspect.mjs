/**
 * scripts/lib/keyword-velocity-inspect.mjs
 *
 * Two-Lane Concurrent Pin Inspection Engine:
 * - Stage 1: Zero-cookie 50x Pidgets bulk pre-pass for structurally complete pins.
 * - Stage 2: Deep `fetchPinHybrid` + `PinResource/get` fallback for missing DNA or `--force-deep`.
 */

import {
  fetchPinFromPinterest,
  fetchPinFromPinResource,
  fetchPinHybrid,
  fetchPinsBatchFromPidgets
} from '../../src/core/pinterest/index.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../src/domain/pin-intelligence-slim.mjs';
import { buildStage1DeepDnaMetaPatch } from '../../src/modules/workspaces/settings-helpers.mjs';
import { Semaphore } from '../../src/utils.mjs';
import {
  parseIntEnv,
  isPinConfirmedDeleted,
  evaluateHydrationGuard,
  canSatisfyPinFromPidgets,
  resolvePinKeywordId,
  classifyInspectPinOutcome,
  buildCachedCarryoverRecord,
  buildPidgetsEnrichedPin
} from './keyword-velocity-guard.mjs';

const CONCURRENCY = parseIntEnv(process.env.CONCURRENCY, 12, 1, 50);
const BATCH_SIZE = parseIntEnv(process.env.BATCH_SIZE, 250, 10, 1000);
const SLEEP_MS_MIN = parseIntEnv(process.env.SLEEP_MS_MIN, 300, 150, 30000);
const SLEEP_MS_MAX = parseIntEnv(process.env.SLEEP_MS_MAX, 600, SLEEP_MS_MIN, 60000);

/**
 * Pure inspected-pin record synthesizer combining Stage-2 deep detail with baseline pin metadata.
 */
function buildInspectedPinRecord(pin, detail, { fetchRes, fetchError, isDead, pinResourceChecked }, kw) {
  const meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const detailSaves = (detail?.saves != null || detail?.save_count != null)
    ? Number(detail?.saves ?? detail?.save_count)
    : null;
  const prevKnownSaves = pin.save_count != null ? Number(pin.save_count) : null;
  const hasExplicitDetailSaves = Boolean(detail?.has_explicit_saves) || (detailSaves !== null && detailSaves > 0);
  const authenticSaves = hasExplicitDetailSaves ? detailSaves : prevKnownSaves;

  const hasExplicitDetailRepins = detail?.has_explicit_repins === true;
  const detailRepins = (detail?.repins != null || detail?.repin_count != null)
    ? Math.max(Number(detail?.repins ?? detail?.repin_count ?? 0), Number(detail?.repin_count ?? detail?.repins ?? 0))
    : null;
  const authenticRepins = (
    detailRepins !== null &&
    Number.isFinite(detailRepins) &&
    (detailRepins > 0 || (hasExplicitDetailRepins && (pin.repin_count == null || Number(pin.repin_count) === 0)))
  )
    ? detailRepins
    : (pin.repin_count != null ? Number(pin.repin_count) : null);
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
    (hasExplicitDetailSaves || Boolean(createdAtPinterest) || Boolean(detail?.image_signature) || cleanNewAnnotations.length > 0)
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
    has_explicit_saves: isDead ? false : hasExplicitDetailSaves,
    repin_count: isDead ? null : authenticRepins,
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
    was_live_scraped: !isDead,
    is_hydrated: isDead ? false : Boolean(detail && (hasExplicitDetailSaves || (detailRepins !== null && detailRepins > 0)) && authenticSaves !== null),
    enrichment_lane: isDead ? 'deleted' : 'deep',
    ...(typeof resolvedIsRepin === 'boolean' ? { is_repin: resolvedIsRepin } : {}),
    ...(typeof resolvedHasExplicitRepinFlag === 'boolean' ? { has_explicit_repin_flag: resolvedHasExplicitRepinFlag } : {}),
    ...(resolvedRootPinId ? { root_pin_id: resolvedRootPinId } : {}),
    ...(typeof resolvedRootAgeVerified === 'boolean' ? { root_age_verified: resolvedRootAgeVerified } : {}),
    extra_meta: extraMeta
  };
}

/**
 * Deep Closeup Inspection for a single pin entity (Stage 2 fallback, In-Memory Enrichment, Zero DB writes).
 */
async function inspectPin(pin, kw, options = {}) {
  const signal = options.signal || null;
  if (signal?.aborted) return null;
  if (isPinConfirmedDeleted(pin)) return null;

  if (!options.skipGuard) {
    const guard = evaluateHydrationGuard(pin, options.nowMs ?? Date.now(), options);
    if (guard.lane === 'deleted') return null;
    if (!guard.shouldFetch && guard.reuseTelemetry) {
      return buildCachedCarryoverRecord(pin, kw, guard.reuseTelemetry);
    }
  }

  const hybridFn = typeof options.fetchPinHybridFn === 'function' ? options.fetchPinHybridFn : fetchPinHybrid;
  const htmlFn = typeof options.fetchPinFromPinterestFn === 'function' ? options.fetchPinFromPinterestFn : fetchPinFromPinterest;

  let detail = null;
  let isDead = false;
  let fetchError = null;
  let fetchRes = null;

  try {
    fetchRes = await hybridFn(pin.pin_id, signal ? { signal } : {});
    const { isRateLimited, isTransient, isConfirmed404: isConfirmedDead } = classifyInspectPinOutcome(fetchRes, null);
    if (!fetchRes?.ok && !isConfirmedDead && !isRateLimited && !isTransient && !signal?.aborted) {
      const retryJitter = options.skipJitter ? 0 : (500 + Math.floor(Math.random() * 600));
      if (retryJitter > 0) await new Promise((r) => setTimeout(r, retryJitter));
      fetchRes = await htmlFn(pin.pin_id, '', signal ? { signal } : undefined);
    }
  } catch (err) {
    fetchError = err;
    const { isRateLimited, isConfirmed404: isConfirmedDead } = classifyInspectPinOutcome(null, err);
    if (!isConfirmedDead && !isRateLimited && !signal?.aborted) {
      const retryJitter = options.skipJitter ? 0 : (500 + Math.floor(Math.random() * 600));
      if (retryJitter > 0) await new Promise((r) => setTimeout(r, retryJitter));
      try {
        fetchRes = await htmlFn(pin.pin_id, '', signal ? { signal } : undefined);
        fetchError = null;
      } catch (retryErr) {
        fetchError = retryErr;
      }
    }
  }

  let pinResourceChecked = false;
  const resolvedHybridPin = fetchRes?.pin || fetchRes?.data || null;

  if (fetchRes?.ok && resolvedHybridPin) {
    detail = resolvedHybridPin;
    pinResourceChecked = Boolean(
      fetchRes.fastPath === true ||
      fetchRes.pinResourceChecked === true ||
      detail.pin_resource_checked === true ||
      detail._pin_resource_checked === true ||
      detail._source === 'PinResource' ||
      detail.source === 'pin_resource_fast_path'
    );
    const hasLinkedInDetail = Boolean(
      detail.has_linked_annotations ||
      (Array.isArray(detail.annotations_with_links) && detail.annotations_with_links.length > 0) ||
      (Array.isArray(detail.annotations) && detail.annotations.some((a) => a && typeof a === 'object' && (a.url || a.idea_id)))
    );
    const resourceFn = typeof options.fetchPinFromPinResourceFn === 'function'
      ? options.fetchPinFromPinResourceFn
      : (typeof options.fetchPinHybridFn === 'function' ? null : fetchPinFromPinResource);
    if (!hasLinkedInDetail && !pinResourceChecked && resourceFn && /^\d{10,30}$/.test(String(pin.pin_id || '')) && !signal?.aborted) {
      try {
        const rawResource = await resourceFn(pin.pin_id, signal ? { signal } : undefined);
        const resourcePin = rawResource && typeof rawResource === 'object'
          ? (rawResource.ok === true && rawResource.pin ? rawResource.pin : (rawResource.ok === false ? null : rawResource))
          : null;
        if (resourcePin && typeof resourcePin === 'object') {
          pinResourceChecked = true;
          if (
            Array.isArray(resourcePin.annotations) &&
            resourcePin.annotations.length > 0 &&
            (resourcePin.has_linked_annotations || !Array.isArray(detail.annotations) || detail.annotations.length === 0)
          ) {
            detail = {
              ...detail,
              annotations: resourcePin.annotations,
              tags: resourcePin.tags || detail.tags,
              annotations_with_links: resourcePin.annotations_with_links || detail.annotations_with_links || [],
              has_linked_annotations: Boolean(resourcePin.has_linked_annotations || (Array.isArray(resourcePin.annotations_with_links) && resourcePin.annotations_with_links.length > 0))
            };
          } else if (Array.isArray(resourcePin.annotations_with_links) && resourcePin.annotations_with_links.length > 0) {
            detail = {
              ...detail,
              annotations_with_links: resourcePin.annotations_with_links,
              has_linked_annotations: true
            };
          }
        }
      } catch (_) {}
    }
  } else {
    const outcome = classifyInspectPinOutcome(fetchRes, fetchError);
    if (outcome.isRateLimited) {
      console.warn(`    [429 RATE LIMIT] Pin ${pin.pin_id} received 429; deferring to host circuit breaker.`);
    } else if (outcome.isTransient) {
      console.warn(`    [TRANSIENT/TIMEOUT] Pin ${pin.pin_id} transient error (${fetchRes?.status || fetchError?.message || 'timeout'}).`);
    } else if (outcome.isConfirmed404) {
      isDead = true;
      fetchError = '404_not_found';
    } else {
      console.warn(`    [!] Pin ${pin.pin_id} fetch warning (non-fatal, isolated):`, fetchRes?.error || fetchError?.message || 'Empty response');
    }
  }

  if (!options.skipJitter) {
    const usedFastPath = Boolean(fetchRes?.fastPath);
    const minJitter = usedFastPath ? SLEEP_MS_MIN : Math.max(900, SLEEP_MS_MIN);
    const maxJitter = usedFastPath ? SLEEP_MS_MAX : Math.max(1400, SLEEP_MS_MAX);
    const jitter = minJitter + Math.floor(Math.random() * Math.max(1, maxJitter - minJitter));
    await new Promise((r) => setTimeout(r, jitter));
  }

  if (!detail && !isDead) return null;
  return buildInspectedPinRecord(pin, detail, { fetchRes, fetchError, isDead, pinResourceChecked }, kw);
}

/**
 * Two-Lane Concurrent Pin Inspection:
 * - Stage 1: Zero-cookie Pidgets 50x bulk pre-pass for all structurally complete pins.
 * - Stage 2: Deep `fetchPinHybrid` fallback ONLY for missing DNA, `--force-deep`, or Pidgets fallback cases.
 */
export async function inspectPinsConcurrently(pins, kw, label = 'Worker', options = {}) {
  if (!pins || pins.length === 0) return [];
  const sem = new Semaphore(CONCURRENCY);
  const enrichedPins = [];
  let completedCount = 0;
  let pidgetsHitCount = 0;
  let deepFallbackCount = 0;
  let cacheHitCount = 0;
  const total = pins.length;
  const nowMs = options.nowMs ?? Date.now();
  const batchPidgetsFn = typeof options.batchPidgetsFn === 'function' ? options.batchPidgetsFn : fetchPinsBatchFromPidgets;

  const pinDecisions = pins.map((p) => ({
    pin: p,
    guard: evaluateHydrationGuard(p, nowMs, options)
  }));

  const pidgetsCandidateIds = [];
  for (const { pin, guard } of pinDecisions) {
    const pid = String(pin?.pin_id || '').trim();
    if (guard.lane === 'pidgets' && /^\d{10,30}$/.test(pid)) {
      pidgetsCandidateIds.push(pid);
    }
  }

  let pidgetsMap = new Map();
  let pidgetsTransientSkipCount = 0;
  if (pidgetsCandidateIds.length > 0 && !options.signal?.aborted) {
    try {
      const batchRes = await batchPidgetsFn(pidgetsCandidateIds, {
        concurrency: 5,
        ...(options.signal ? { signal: options.signal } : {})
      });
      if (batchRes instanceof Map) pidgetsMap = batchRes;
    } catch (pErr) {
      console.warn(`  [!] ${label}: Stage-1 Pidgets 50x pre-pass warning (falling back to Stage 2): ${pErr.message}`);
    }
  }

  console.log(`  [*] ${label}: Inspecting ${total} pins (Stage-1 Pidgets candidates: ${pidgetsCandidateIds.length}, Concurrency: ${CONCURRENCY}, Hub Batch: ${BATCH_SIZE})...`);

  const pool = pinDecisions.map(({ pin: p, guard }) => sem.run(async () => {
    if (options.signal?.aborted) return;
    try {
      if (guard.lane === 'deleted') return;
      if (!guard.shouldFetch && guard.reuseTelemetry) {
        cacheHitCount++;
        enrichedPins.push(buildCachedCarryoverRecord(p, kw, guard.reuseTelemetry));
        return;
      }

      if (guard.lane === 'pidgets') {
        const pidgetsPin = pidgetsMap.get(String(p.pin_id));
        if (canSatisfyPinFromPidgets(p, pidgetsPin, nowMs, options)) {
          pidgetsHitCount++;
          enrichedPins.push(buildPidgetsEnrichedPin(p, pidgetsPin, kw));
          return;
        }
        if (pidgetsPin?.is_transient_error === true) {
          pidgetsTransientSkipCount++;
          return;
        }
      }

      deepFallbackCount++;
      const enriched = await inspectPin(p, kw, { ...options, skipGuard: true, nowMs });
      if (enriched) enrichedPins.push(enriched);
    } catch (err) {
      console.warn(`    [!] Pin #${p.pin_id} inspect error:`, err.message);
    } finally {
      completedCount++;
      if (completedCount % 50 === 0 || completedCount === total) {
        console.log(`  [Progress] ${label}: Inspected ${completedCount}/${total} pins (${Math.round((completedCount / total) * 100)}%) [Pidgets: ${pidgetsHitCount} | Deep: ${deepFallbackCount} | Cache: ${cacheHitCount} | PidgetsDeferred: ${pidgetsTransientSkipCount}]...`);
      }
    }
  }));

  await Promise.allSettled(pool);
  return enrichedPins;
}
