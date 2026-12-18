/**
 * scripts/lib/keyword-velocity-guard.mjs
 *
 * Pure Two-Lane Hydration Guard, Pidgets 50x acceptance checks,
 * HTTP outcome classification, and carryover/sync record builders.
 */

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../src/domain/pin-intelligence-slim.mjs';
import {
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../src/lib/live-pin-sql.mjs';
import { isStage1AnnotationCheckSatisfied } from '../../src/modules/workspaces/settings-helpers.mjs';
import { clampInt, isPlainObject, toPositiveIntOrNull, toTimestampMs } from './fleet-matrix.mjs';

const PIDGETS_DEDUP_WINDOW_MS = 10 * 60 * 1000; // 10-minute dedup window for Pidgets fast telemetry

export function parseIntEnv(rawVal, fallback, min = null, max = null) {
  return clampInt(rawVal, fallback, min, max);
}

function resolveForceRefreshFlag(options = {}) {
  if (options.force !== undefined) return Boolean(options.force);
  const rawForce = String(process.env.FORCE_REFRESH ?? '').trim().toLowerCase();
  if (rawForce === 'false' || rawForce === '0') return false;
  return (
    process.argv.includes('--force') ||
    rawForce === 'true' ||
    rawForce === '1' ||
    process.env.GITHUB_EVENT_NAME === 'workflow_dispatch'
  );
}

function resolveForceDeepFlag(options = {}) {
  if (options.forceDeep !== undefined) return Boolean(options.forceDeep);
  if (options.forceDeepRefresh !== undefined) return Boolean(options.forceDeepRefresh);
  return (
    process.argv.includes('--force-deep') ||
    process.env.FORCE_DEEP_REFRESH === 'true' ||
    process.env.FORCE_DEEP_REFRESH === '1'
  );
}

export function isPinConfirmedDeleted(pin) {
  if (!pin || typeof pin !== 'object') return false;
  return Boolean(pin.confirmed_deleted === true || isPinTombstoned(pin));
}

export function hasCompleteStructuralDna(pin, currentUtcTimestamp = Date.now(), options = {}) {
  const meta = (pin?.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const currentMethod = String(pin?.creation_method || pin?.method || meta.creation_method || meta.method || '').trim();
  if (currentMethod === 'unhydrated_stub' || pin?.is_hydrated === false) {
    return false;
  }
  const cleanAnns = sanitizeVisualAnnotations(pin?.visual_annotations ?? meta.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  const hasAnnotations = pin?.has_visual_annotations === true || cleanAnns.length > 0;
  const annotationCheckSatisfied = isStage1AnnotationCheckSatisfied(pin, {
    hasAnnotations,
    enabled: options.emptyAnnotationRetryEnabled ?? true,
    retryDays: options.emptyAnnotationRetryDays ?? 7,
    nowMs: currentUtcTimestamp
  });
  return Boolean(
    pin?.created_at_pinterest &&
    annotationCheckSatisfied
  );
}

/**
 * Universal 2-Stage Pin Lifecycle Hydration Guard across ALL 4 Active Surfaces
 * (Active SERP, Displaced Vault, Newborn Pins, Campaign Related/Tracked Pins):
 * - Timestamp SSOT is strictly `last_scraped_at` (NEVER `keyword_serp_positions.crawled_at`).
 * - Stage 1 (`deep`): Zero-Cookie `PinResource` runs once upon discovery whenever structural DNA
 *   (`created_at_pinterest`, canonical `creation_method`, `visual_annotations`) or `save_count` is missing,
 *   or once after the configured 7-day empty-annotation retry window (`empty_annotation_retry_enabled`).
 * - Stage 2 (`pidgets`): 50x Zero-Cookie Pidgets refreshes daily `save_count` & `repin_count` for all
 *   Stage-1-complete pins across all 4 surfaces whenever older than the 10-minute dedup window (or `--force`).
 */
export function evaluateHydrationGuard(pin, currentUtcTimestamp = Date.now(), options = {}) {
  if (isPinConfirmedDeleted(pin)) {
    return {
      shouldFetch: false,
      lane: 'deleted',
      shouldFetchDeep: false,
      reason: 'confirmed_deleted_archived_404',
      reuseTelemetry: null
    };
  }
  const lastScrapedTs = pin?.last_scraped_at || pin?.metadata?.last_scraped_at || null;
  const meta = (pin?.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const currentMethod = String(pin?.creation_method || pin?.method || meta.creation_method || meta.method || '').trim();
  const isForce = resolveForceRefreshFlag(options);
  const isForceDeep = resolveForceDeepFlag(options);
  const dedupWindowMs = Number.isFinite(Number(options.dedupWindowMs))
    ? Math.max(0, Number(options.dedupWindowMs))
    : PIDGETS_DEDUP_WINDOW_MS;

  if (isForceDeep) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'force_deep_refresh', reuseTelemetry: null };
  }

  if (currentMethod === 'unhydrated_stub' || pin?.is_hydrated === false) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'unhydrated_stub', reuseTelemetry: null };
  }
  if (!pin?.created_at_pinterest) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'missing_created_at_pinterest', reuseTelemetry: null };
  }
  if (pin?.save_count == null) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'missing_save_count', reuseTelemetry: null };
  }
  if (!hasCompleteStructuralDna(pin, currentUtcTimestamp, options)) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'missing_structural_dna', reuseTelemetry: null };
  }

  const lastScrapedMs = toTimestampMs(lastScrapedTs);
  const elapsedMs = Number.isFinite(lastScrapedMs) ? (currentUtcTimestamp - lastScrapedMs) : Infinity;

  if (!isForce && Number.isFinite(lastScrapedMs) && elapsedMs >= 0 && elapsedMs < dedupWindowMs) {
    return {
      shouldFetch: false,
      lane: 'cache',
      shouldFetchDeep: false,
      reason: 'pidgets_dedup_window_10m',
      reuseTelemetry: {
        save_count: pin.save_count != null ? Number(pin.save_count) : null,
        repin_count: pin.repin_count != null ? Number(pin.repin_count) : null,
        comment_count: pin.comment_count != null ? Number(pin.comment_count) : null,
        share_count: pin.share_count != null ? Number(pin.share_count) : null,
        daily_save_velocity: null
      }
    };
  }

  return {
    shouldFetch: true,
    lane: 'pidgets',
    shouldFetchDeep: false,
    reason: isForce ? 'force_pidgets_refresh' : 'pidgets_fast_telemetry',
    reuseTelemetry: null
  };
}

/**
 * Strict Stage-2 acceptance contract for zero-cookie Pidgets 50x fast telemetry.
 * Uniformly requires Stage-1 structural DNA completion across all 4 active surfaces.
 */
export function canSatisfyPinFromPidgets(pin, pidgetsPin, currentUtcTimestamp = Date.now(), options = {}) {
  if (isPinConfirmedDeleted(pin)) return false;
  const pid = String(pin?.pin_id || '').trim();
  if (!/^\d{10,30}$/.test(pid)) return false;
  if (!pidgetsPin || typeof pidgetsPin !== 'object') return false;
  if (pidgetsPin.is_missing === true || pidgetsPin.is_transient_error === true) return false;
  if (pidgetsPin.has_explicit_saves !== true || pidgetsPin.save_count === null || pidgetsPin.save_count === undefined) {
    return false;
  }
  const pidgetsSaves = Number(pidgetsPin.save_count);
  if (!Number.isFinite(pidgetsSaves) || pidgetsSaves < 0) return false;

  const prevSaves = pin?.save_count != null ? Number(pin.save_count) : null;
  if (pidgetsSaves === 0 && (prevSaves ?? 0) > 0) return false;
  if (prevSaves != null && prevSaves > 0 && pidgetsSaves < prevSaves * 0.8) return false;

  return hasCompleteStructuralDna(pin, currentUtcTimestamp, options);
}

export function resolvePinKeywordId(pin, kw = null) {
  const direct = toPositiveIntOrNull(pin?.keyword_id);
  if (direct !== null) return direct;
  return kw?.is_synthetic_context ? null : toPositiveIntOrNull(kw?.id);
}

export function classifyInspectPinOutcome(res, err = null) {
  const msg = `${err?.message || ''} ${res?.error || ''} ${err?.name || ''}`.toLowerCase();
  const isTimeout = msg.includes('timeout') || msg.includes('etimedout') || msg.includes('econnreset') || msg.includes('aborterror');
  const isRateLimited = Boolean(
    res?.rate_limited === true ||
    res?.status === 429 ||
    res?.code === 429 ||
    err?.status === 429 ||
    err?.code === 429
  );
  const isTransient = Boolean(
    res?.is_transient_error === true ||
    (Number(res?.status) >= 500 && Number(res?.status) <= 599) ||
    isTimeout
  );
  const resStatus = Number(res?.status);
  const errStatus = Number(err?.status);
  const isConfirmed404 = !isRateLimited && !isTransient && Boolean(
    res?.confirmed_deleted === true ||
    resStatus === 404 ||
    resStatus === 410 ||
    errStatus === 404 ||
    errStatus === 410
  );
  return { isRateLimited, isTransient, isConfirmed404 };
}

export function buildCachedCarryoverRecord(pin, kw, reuseTelemetry) {
  const cleanAnnotations = sanitizeVisualAnnotations(pin.visual_annotations ?? pin.metadata?.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  const boardName = pin.board_name || pin.metadata?.board_name || '';
  return {
    pin_id: pin.pin_id,
    creator_username: pin.creator_username || pin.metadata?.pinner?.username || '',
    board_name: boardName,
    board_slug: boardName ? boardName.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') : '',
    board_id: pin.board_id ?? pin.metadata?.board_id ?? null,
    board_url: pin.board_url ?? pin.metadata?.board_url ?? null,
    image_signature: pin.image_signature ?? pin.metadata?.image_signature ?? null,
    ...(typeof pin.is_repin === 'boolean' ? { is_repin: pin.is_repin } : {}),
    ...(typeof pin.root_age_verified === 'boolean' ? { root_age_verified: pin.root_age_verified } : {}),
    ...(resolveNonSelfRootPinId(pin.root_pin_id ?? pin.metadata?.root_pin_id, pin.pin_id) ? { root_pin_id: resolveNonSelfRootPinId(pin.root_pin_id ?? pin.metadata?.root_pin_id, pin.pin_id) } : {}),
    title: pin.title,
    domain: pin.domain,
    destination_url: pin.destination_url,
    image_url: pin.image_url,
    description: pin.description || '',
    alt_text: pin.alt_text || pin.metadata?.alt_text || '',
    dominant_color: (pin.dominant_color && String(pin.dominant_color).toLowerCase() !== '#888888') ? pin.dominant_color : null,
    visual_annotations: cleanAnnotations,
    method: pin.creation_method || pin.method || 'pinterest_platform',
    creation_method: pin.creation_method || pin.method || 'pinterest_platform',
    created_at_pinterest: pin.created_at_pinterest || null,
    created_at: pin.created_at_pinterest || null,
    save_count: reuseTelemetry.save_count,
    repin_count: reuseTelemetry.repin_count,
    comment_count: reuseTelemetry.comment_count,
    share_count: reuseTelemetry.share_count,
    daily_save_velocity: null,
    daily_repin_velocity: null,
    delta_saves_24h: null,
    delta_repins_24h: null,
    rank_position: pin.rank_position,
    guest_rank_position: pin.guest_rank_position ?? null,
    catalog_rank: pin.catalog_rank || pin.rank_position || pin.guest_rank_position,
    last_known_rank: pin.last_known_rank,
    last_known_guest_rank: pin.last_known_guest_rank ?? null,
    is_newborn_inbox_pin: Boolean(pin.is_newborn_inbox_pin),
    is_displaced: Boolean(pin.is_displaced),
    keyword_id: resolvePinKeywordId(pin, kw),
    is_deleted: false,
    from_hydration_cache: true,
    was_live_scraped: false,
    is_hydrated: Boolean(pin.is_hydrated || pin.is_deep_hydrated || (reuseTelemetry.save_count != null)),
    extra_meta: (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : (pin.extra_meta || {})
  };
}

export function buildPidgetsEnrichedPin(pin, pidgetsPin, kw = null) {
  const meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const authenticSaves = Math.max(0, Number(pidgetsPin.save_count));
  const rawPidgetsRepins = (pidgetsPin.repin_count != null || pidgetsPin.repins != null)
    ? Math.max(0, Number(pidgetsPin.repin_count ?? pidgetsPin.repins))
    : null;
  const authenticRepins = (
    rawPidgetsRepins !== null &&
    Number.isFinite(rawPidgetsRepins) &&
    (rawPidgetsRepins > 0 || (pidgetsPin.has_explicit_repins === true && (pin.repin_count == null || Number(pin.repin_count) === 0)))
  )
    ? rawPidgetsRepins
    : (pin.repin_count != null ? Number(pin.repin_count) : null);

  const rawPidgetsComments = (pidgetsPin.comment_count != null || pidgetsPin.comments != null)
    ? Math.max(0, Number(pidgetsPin.comment_count ?? pidgetsPin.comments))
    : null;
  const authenticComments = (rawPidgetsComments !== null && Number.isFinite(rawPidgetsComments) && rawPidgetsComments > 0)
    ? rawPidgetsComments
    : (pin.comment_count != null ? Number(pin.comment_count) : null);
  const authenticShares = pin.share_count != null ? Number(pin.share_count) : null;

  const cleanAnnotations = sanitizeVisualAnnotations(pin.visual_annotations ?? meta.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  const creator = pidgetsPin.creator_username || pidgetsPin.pinner?.username || pin.creator_username || meta.pinner?.username || '';
  const board = pin.board_name || pidgetsPin.board_name || pidgetsPin.board?.name || meta.board_name || '';
  const method = pin.creation_method || pin.method || meta.creation_method || meta.method || 'pinterest_platform';
  const rawDominantColor = String(pidgetsPin.dominant_color || pin.dominant_color || '').trim();
  const dominantColor = (!rawDominantColor || rawDominantColor.toLowerCase() === '#888888') ? null : rawDominantColor;

  return {
    pin_id: pin.pin_id,
    creator_username: creator,
    board_name: board,
    board_slug: board ? board.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-') : '',
    board_id: pidgetsPin.board_id ?? pidgetsPin.board?.id ?? pin.board_id ?? meta.board_id ?? null,
    board_url: pidgetsPin.board_url ?? pidgetsPin.board?.url ?? pin.board_url ?? meta.board_url ?? null,
    image_signature: pidgetsPin.image_signature ?? pin.image_signature ?? meta.image_signature ?? null,
    ...(typeof pin.is_repin === 'boolean' ? { is_repin: pin.is_repin } : {}),
    ...(typeof pin.root_age_verified === 'boolean' ? { root_age_verified: pin.root_age_verified } : {}),
    ...(resolveNonSelfRootPinId(pin.root_pin_id ?? meta.root_pin_id, pin.pin_id) ? { root_pin_id: resolveNonSelfRootPinId(pin.root_pin_id ?? meta.root_pin_id, pin.pin_id) } : {}),
    title: pidgetsPin.title || pin.title,
    domain: pidgetsPin.domain || pin.domain,
    destination_url: pidgetsPin.link || pin.destination_url,
    image_url: pidgetsPin.image_url || pin.image_url,
    description: pin.description || pidgetsPin.description || '',
    alt_text: pin.alt_text || meta.alt_text || '',
    dominant_color: dominantColor,
    visual_annotations: cleanAnnotations,
    method,
    creation_method: method,
    created_at_pinterest: pin.created_at_pinterest || null,
    created_at: pin.created_at_pinterest || null,
    save_count: authenticSaves,
    has_explicit_saves: true,
    repin_count: authenticRepins,
    has_explicit_repins: Boolean(pidgetsPin.has_explicit_repins),
    comment_count: authenticComments,
    share_count: authenticShares,
    daily_save_velocity: null,
    rank_position: pin.rank_position,
    guest_rank_position: pin.guest_rank_position ?? null,
    catalog_rank: pin.catalog_rank || pin.rank_position || pin.guest_rank_position,
    last_known_rank: pin.last_known_rank,
    last_known_guest_rank: pin.last_known_guest_rank ?? null,
    is_newborn_inbox_pin: Boolean(pin.is_newborn_inbox_pin),
    is_displaced: Boolean(pin.is_displaced),
    keyword_id: resolvePinKeywordId(pin, kw),
    is_deleted: false,
    from_hydration_cache: false,
    was_live_scraped: true,
    is_hydrated: true,
    enrichment_lane: 'pidgets',
    extra_meta: meta
  };
}

/**
 * Guarantees 100% of candidate SERP pins are persisted to Unified PostgreSQL
 * even if individual live closeup requests are deferred during Stage 2.
 */
export function buildUnifiedSyncList(candidatePins, enrichedPins, defaultKeywordId = null) {
  const enrichedMap = new Map();
  for (const ep of (enrichedPins || [])) {
    if (ep && ep.pin_id) enrichedMap.set(String(ep.pin_id), ep);
  }
  const merged = [];
  for (const cp of (candidatePins || [])) {
    if (!cp || !cp.pin_id) continue;
    const pid = String(cp.pin_id);
    const enriched = enrichedMap.get(pid);
    if (!enriched && isPinConfirmedDeleted(cp)) continue;
    if (enriched && isPinConfirmedDeleted(enriched)) {
      const deletedMeta = isPlainObject(enriched.extra_meta)
        ? enriched.extra_meta
        : (isPlainObject(enriched.metadata) ? enriched.metadata : {});
      const deletedAt = deletedMeta.deleted_at || new Date().toISOString();
      const tombMeta = buildCanonicalTombstoneMetadata(
        deletedMeta,
        deletedAt,
        { deletedStatus: enriched.deleted_status || deletedMeta.deleted_status || enriched.status || deletedMeta.status || null }
      );
      merged.push({
        ...enriched,
        pin_id: pid,
        is_deleted: true,
        deleted_status: tombMeta.deleted_status,
        from_hydration_cache: false,
        was_live_scraped: false,
        is_hydrated: false,
        save_count: null,
        repin_count: null,
        comment_count: null,
        share_count: null,
        has_explicit_saves: false,
        daily_save_velocity: null,
        daily_repin_velocity: null,
        delta_saves_24h: null,
        delta_repins_24h: null,
        extra_meta: tombMeta
      });
      continue;
    }
    const hasFolderPositions = Array.isArray(cp.folder_positions) && cp.folder_positions.length > 0;
    const hasSerpSignal = Boolean(
      cp.rank_position != null ||
      cp.guest_rank_position != null ||
      cp.last_known_rank != null ||
      cp.last_known_guest_rank != null ||
      cp.is_displaced === true ||
      hasFolderPositions
    );
    const resolvedFallbackKwId = hasSerpSignal ? (cp.keyword_id || defaultKeywordId || null) : null;
    const baseMethod = cp.creation_method || cp.method || cp.metadata?.creation_method || cp.metadata?.method || 'pinterest_platform';
    const isCached = enriched ? Boolean(enriched.from_hydration_cache) : true;
    const wasLiveScraped = enriched ? Boolean(!enriched.from_hydration_cache && !enriched.scrape_failed) : false;
    const basePin = enriched ? {
      ...enriched,
      is_newborn_inbox_pin: Boolean(cp.is_newborn_inbox_pin || enriched.is_newborn_inbox_pin),
      keyword_id: hasSerpSignal ? (enriched.keyword_id || resolvedFallbackKwId) : null,
      from_hydration_cache: isCached,
      was_live_scraped: wasLiveScraped
    } : {
      pin_id: pid,
      from_hydration_cache: true,
      was_live_scraped: false,
      creator_username: cp.creator_username || cp.metadata?.pinner?.username || '',
      board_name: cp.board_name || cp.metadata?.board_name || '',
      board_slug: (cp.board_name || cp.metadata?.board_name || '').toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-'),
      board_id: cp.board_id ?? cp.metadata?.board_id ?? null,
      board_url: cp.board_url ?? cp.metadata?.board_url ?? null,
      image_signature: cp.image_signature ?? cp.metadata?.image_signature ?? null,
      ...(typeof cp.is_repin === 'boolean' ? { is_repin: cp.is_repin } : {}),
      ...(typeof cp.root_age_verified === 'boolean' ? { root_age_verified: cp.root_age_verified } : {}),
      ...(resolveNonSelfRootPinId(cp.root_pin_id ?? cp.metadata?.root_pin_id, pid) ? { root_pin_id: resolveNonSelfRootPinId(cp.root_pin_id ?? cp.metadata?.root_pin_id, pid) } : {}),
      title: cp.title || '',
      domain: cp.domain || '',
      destination_url: cp.destination_url || '',
      image_url: cp.image_url || '',
      description: cp.description || '',
      alt_text: cp.alt_text || cp.metadata?.alt_text || '',
      dominant_color: (cp.dominant_color && String(cp.dominant_color).toLowerCase() !== '#888888') ? cp.dominant_color : null,
      visual_annotations: sanitizeVisualAnnotations(cp.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS }),
      created_at_pinterest: cp.created_at_pinterest || null,
      method: baseMethod,
      creation_method: baseMethod,
      extra_meta: (cp.metadata && typeof cp.metadata === 'object') ? { ...cp.metadata } : {},
      keyword_id: resolvedFallbackKwId,
      rank_position: cp.rank_position,
      guest_rank_position: cp.guest_rank_position ?? null,
      catalog_rank: cp.catalog_rank || cp.rank_position || cp.guest_rank_position,
      last_known_rank: cp.last_known_rank,
      last_known_guest_rank: cp.last_known_guest_rank ?? null,
      is_newborn_inbox_pin: Boolean(cp.is_newborn_inbox_pin),
      is_displaced: Boolean(cp.is_displaced),
      save_count: cp.save_count != null ? Number(cp.save_count) : null,
      repin_count: cp.repin_count != null ? Number(cp.repin_count) : null,
      comment_count: cp.comment_count != null ? Number(cp.comment_count) : null,
      share_count: cp.share_count != null ? Number(cp.share_count) : null,
      daily_save_velocity: null,
      daily_repin_velocity: null,
      delta_saves_24h: null,
      delta_repins_24h: null,
      is_hydrated: Boolean(cp.is_hydrated || cp.is_deep_hydrated)
    };

    if (hasFolderPositions) {
      for (const pos of cp.folder_positions) {
        merged.push({
          ...basePin,
          keyword_id: pos.keyword_id || basePin.keyword_id,
          rank_position: pos.rank_position ?? (pos.is_displaced ? null : basePin.rank_position),
          catalog_rank: pos.is_displaced ? ((Number(pos.last_known_rank || 50) + 100)) : (pos.rank_position ?? basePin.catalog_rank),
          last_known_rank: pos.last_known_rank ?? basePin.last_known_rank,
          is_displaced: Boolean(pos.is_displaced)
        });
      }
    } else {
      merged.push(basePin);
    }
  }
  return merged;
}
