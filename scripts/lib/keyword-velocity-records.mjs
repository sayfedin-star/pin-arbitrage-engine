/**
 * scripts/lib/keyword-velocity-records.mjs
 *
 * Layer L6a pure leaf (zero back-imports from `keyword-velocity-guard.mjs`):
 * Confirmed-deleted predicate, keyword-id resolver, cached carryover builder,
 * Pidgets enriched record builder, and cross-keyword-isolated `buildUnifiedSyncList`.
 */

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../src/domain/pin-intelligence-slim.mjs';
import { isPlainObject } from '../../src/domain/normalizers.mjs';
import {
  isPinTombstoned,
  buildCanonicalTombstoneMetadata
} from '../../src/lib/live-pin-sql.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

export function isPinConfirmedDeleted(pin) {
  if (!pin || typeof pin !== 'object') return false;
  return Boolean(pin.confirmed_deleted === true || isPinTombstoned(pin));
}

export function resolvePinKeywordId(pin, kw = null) {
  const direct = toPositiveIntOrNull(pin?.keyword_id);
  if (direct !== null) return direct;
  return kw?.is_synthetic_context ? null : toPositiveIntOrNull(kw?.id);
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
  const authenticSaves = Math.max(0, Number(pidgetsPin.save_count ?? pidgetsPin.saves));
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
 * while strictly isolating per-keyword Auth/Guest rank slots across multi-keyword pins.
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
    const explicitKeywordId = toPositiveIntOrNull(cp.keyword_id) ?? toPositiveIntOrNull(defaultKeywordId);
    const resolvedFallbackKwId = explicitKeywordId;
    const baseMethod = cp.creation_method || cp.method || cp.metadata?.creation_method || cp.metadata?.method || 'pinterest_platform';
    const isCached = enriched ? Boolean(enriched.from_hydration_cache) : true;
    const wasLiveScraped = enriched ? Boolean(!enriched.from_hydration_cache && !enriched.scrape_failed) : false;
    const baseDisplaced = hasSerpSignal ? Boolean(enriched ? (enriched.is_displaced ?? cp.is_displaced) : cp.is_displaced) : false;
    const baseAuthRank = hasSerpSignal && !baseDisplaced
      ? ((enriched ? (enriched.rank_position ?? cp.rank_position) : cp.rank_position) ?? null)
      : null;
    const baseGuestRank = hasSerpSignal && !baseDisplaced
      ? ((enriched ? (enriched.guest_rank_position ?? cp.guest_rank_position) : cp.guest_rank_position) ?? null)
      : null;
    const baseLastRank = hasSerpSignal
      ? ((enriched ? (enriched.last_known_rank ?? cp.last_known_rank) : cp.last_known_rank) ?? null)
      : null;
    const baseLastGuestRank = hasSerpSignal
      ? ((enriched ? (enriched.last_known_guest_rank ?? cp.last_known_guest_rank) : cp.last_known_guest_rank) ?? null)
      : null;
    const baseCatalogRank = hasSerpSignal
      ? (baseDisplaced
        ? (Number((baseLastRank ?? baseLastGuestRank) || 50) + 100)
        : ((enriched ? (enriched.catalog_rank ?? cp.catalog_rank) : cp.catalog_rank) ?? baseAuthRank ?? baseGuestRank ?? null))
      : null;

    const basePin = enriched ? {
      ...enriched,
      is_newborn_inbox_pin: Boolean(cp.is_newborn_inbox_pin || enriched.is_newborn_inbox_pin),
      keyword_id: hasSerpSignal ? (toPositiveIntOrNull(enriched.keyword_id) ?? resolvedFallbackKwId) : resolvedFallbackKwId,
      rank_position: baseAuthRank,
      guest_rank_position: baseGuestRank,
      last_known_rank: baseLastRank,
      last_known_guest_rank: baseLastGuestRank,
      catalog_rank: baseCatalogRank,
      is_displaced: baseDisplaced,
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
      rank_position: baseAuthRank,
      guest_rank_position: baseGuestRank,
      catalog_rank: baseCatalogRank,
      last_known_rank: baseLastRank,
      last_known_guest_rank: baseLastGuestRank,
      is_newborn_inbox_pin: Boolean(cp.is_newborn_inbox_pin),
      is_displaced: baseDisplaced,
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
        if (!pos || typeof pos !== 'object') continue;
        const posDisplaced = Boolean(pos.is_displaced);
        const posAuthRank = posDisplaced ? null : (pos.rank_position ?? null);
        const posGuestRank = posDisplaced ? null : (pos.guest_rank_position ?? null);
        const posLastRank = pos.last_known_rank ?? null;
        const posLastGuestRank = pos.last_known_guest_rank ?? null;
        merged.push({
          ...basePin,
          keyword_id: pos.keyword_id ?? null,
          rank_position: posAuthRank,
          guest_rank_position: posGuestRank,
          last_known_rank: posLastRank,
          last_known_guest_rank: posLastGuestRank,
          catalog_rank: posDisplaced
            ? (Number((posLastRank ?? posLastGuestRank) || 50) + 100)
            : ((posAuthRank ?? posGuestRank) ?? null),
          is_displaced: posDisplaced
        });
      }
    } else {
      merged.push(basePin);
    }
  }
  return merged;
}
