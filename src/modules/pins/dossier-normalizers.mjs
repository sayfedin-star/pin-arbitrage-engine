/**
 * src/modules/pins/dossier-normalizers.mjs
 *
 * Canonical 4-Pillar master-record synthesizer for Pin Dossiers (`< 260 LOC`).
 * Pure date/URL/text/annotation/metadata helpers live in `./dossier-normalizers-text.mjs`.
 */

import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeWireMetadata
} from '../../domain/wire-sanitizer.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  repoSafeIsoDate,
  formatUtcDate,
  decodeSafeOptionalUrl,
  decodeSafeOptionalImageUrl,
  sanitizeWireUrlOrRelativePath,
  decodeOptionalText,
  sanitizeSeoDescriptionText,
  normalizeMetadata,
  normalizeVisualAnnotations,
  mergeLinkedAnnotations,
  resolveBestCanonicalMethod,
  maxFiniteMetric,
  sanitizeDossierSnapMeta
} from './dossier-normalizers-text.mjs';

export {
  repoSafeIsoDate,
  formatUtcDate,
  decodeSafeOptionalUrl,
  decodeSafeOptionalImageUrl,
  sanitizeWireUrlOrRelativePath,
  decodeOptionalText,
  sanitizeSeoDescriptionText,
  normalizeMetadata,
  normalizeVisualAnnotations,
  mergeLinkedAnnotations,
  resolveBestCanonicalMethod,
  sanitizeDossierSnapMeta
};

/**
 * Pure 4-Pillar canonical master record synthesizer.
 * Unifies `universal_master_pins` (Pillars 1-3) with `workspace_newborn_pins` (Pillar 4)
 * in a single wire-sanitization pass without mutating caller inputs.
 */
export function synthesizeCanonicalMasterRecord({ pin = null, newbornContextRow = null, cleanPinId = '' } = {}) {
  if (!pin && !newbornContextRow) return null;

  const pinMeta = normalizeMetadata(pin?.metadata);
  const wnpMeta = normalizeMetadata(newbornContextRow?.metadata);
  const isDeleted = isPinTombstoned(pin) || isPinTombstoned(newbornContextRow) || isPinTombstoned(pinMeta) || isPinTombstoned(wnpMeta);
  const isHydrated = Boolean(
    pin?.is_hydrated ||
    (pin && pin.is_hydrated !== false) ||
    newbornContextRow?.is_hydrated ||
    Number(newbornContextRow?.save_count || 0) > 0 ||
    Number(newbornContextRow?.repin_count || 0) > 0
  );
  const isCarousel = Boolean(
    pin?.is_carousel ||
    pinMeta.is_carousel ||
    newbornContextRow?.is_carousel ||
    wnpMeta.is_carousel
  );

  const rawResolvedMethod = resolveBestCanonicalMethod([
    pin?.creation_method,
    pinMeta.creation_method,
    pinMeta.method,
    newbornContextRow?.raw_creation_method,
    wnpMeta.creation_method,
    wnpMeta.method
  ], { isHydrated, isCarousel });
  const methodCandidatePin = {
    ...(wnpMeta || {}),
    ...(pinMeta || {}),
    ...(newbornContextRow || {}),
    ...(pin || {}),
    is_linkless: pin?.is_linkless ?? newbornContextRow?.is_linkless,
    destination_url: pin?.destination_url || newbornContextRow?.destination_url || pinMeta.destination_url || '',
    domain: pin?.clean_domain || pin?.domain || newbornContextRow?.clean_domain || pinMeta.domain || '',
    metadata: { ...wnpMeta, ...pinMeta }
  };
  const trueIdeaPin = isTrueIdeaPin(methodCandidatePin);
  const resolvedIsVideo = hasValidVideoSignal(methodCandidatePin);
  const resolvedMethod = (['idea_pin', 'story_pin'].includes(rawResolvedMethod.toLowerCase()) && !trueIdeaPin)
    ? (resolvedIsVideo ? 'video' : 'pinterest_platform')
    : rawResolvedMethod;

  const mergedLinkedAnnotations = mergeLinkedAnnotations(
    pinMeta.annotations_with_links,
    pin?.visual_annotations,
    wnpMeta.annotations_with_links,
    newbornContextRow?.visual_annotations
  );

  const wnpCreatorUsername = newbornContextRow
    ? (newbornContextRow.effective_creator_username || newbornContextRow.origin_creator_username || newbornContextRow.pinner_username || '')
    : '';
  const wnpBoardNameRaw = newbornContextRow
    ? (newbornContextRow.pin_board_name || newbornContextRow.board_name || newbornContextRow.discovery_board_name || '')
    : '';
  const wnpBoardName = decodeOptionalText(wnpBoardNameRaw);
  const wnpBoardUrl = newbornContextRow
    ? sanitizeWireUrlOrRelativePath(
        newbornContextRow.pin_board_url || newbornContextRow.board_url || newbornContextRow.discovery_board_url || wnpMeta.board_url || '',
        { pinterestBase: true }
      )
    : null;

  const rawWnpPinner = newbornContextRow && (newbornContextRow.pinner_username || newbornContextRow.pinner_full_name || newbornContextRow.pinner_followers != null)
    ? {
        ...(wnpMeta.pinner && typeof wnpMeta.pinner === 'object' ? wnpMeta.pinner : {}),
        ...(newbornContextRow.pinner_username ? { username: newbornContextRow.pinner_username } : {}),
        ...(newbornContextRow.pinner_full_name ? { full_name: newbornContextRow.pinner_full_name } : {}),
        ...(newbornContextRow.pinner_followers != null ? { follower_count: Number(newbornContextRow.pinner_followers) } : {})
      }
    : (wnpMeta.pinner && typeof wnpMeta.pinner === 'object' && !Array.isArray(wnpMeta.pinner) ? wnpMeta.pinner : null);

  const rawWnpOriginPinner = newbornContextRow && (newbornContextRow.origin_creator_username || newbornContextRow.origin_creator_full_name || newbornContextRow.origin_creator_followers != null)
    ? {
        ...(wnpMeta.origin_pinner && typeof wnpMeta.origin_pinner === 'object' ? wnpMeta.origin_pinner : {}),
        ...(newbornContextRow.origin_creator_username ? { username: newbornContextRow.origin_creator_username } : {}),
        ...(newbornContextRow.origin_creator_full_name ? { full_name: newbornContextRow.origin_creator_full_name } : {}),
        ...(newbornContextRow.origin_creator_followers != null ? { follower_count: Number(newbornContextRow.origin_creator_followers) } : {})
      }
    : (wnpMeta.origin_pinner && typeof wnpMeta.origin_pinner === 'object' && !Array.isArray(wnpMeta.origin_pinner) ? wnpMeta.origin_pinner : null);

  const synthesizedWnpMeta = newbornContextRow ? {
    ...wnpMeta,
    ...(rawWnpPinner ? { pinner: rawWnpPinner } : {}),
    ...(rawWnpOriginPinner ? { origin_pinner: rawWnpOriginPinner } : {}),
    ...(newbornContextRow.origin_creator_followers != null ? { origin_pinner_followers: Number(newbornContextRow.origin_creator_followers) } : {}),
    ...(newbornContextRow.effective_creator_followers != null ? { creator_followers: Number(newbornContextRow.effective_creator_followers) } : {}),
    ...(wnpBoardNameRaw ? { board_name: wnpBoardNameRaw } : {}),
    ...(wnpBoardUrl ? { board_url: wnpBoardUrl } : {}),
    ...(newbornContextRow.board_order_modified_at ? { board_order_modified_at: repoSafeIsoDate(newbornContextRow.board_order_modified_at) } : {}),
    ...(newbornContextRow.is_linkless ? { is_go_linkless: true } : {}),
    ...(isCarousel ? { is_carousel: true } : {}),
    ...(newbornContextRow.golden_score != null ? { newborn_golden_score: Number(newbornContextRow.golden_score) } : {}),
    ...(newbornContextRow.outlier_ratio != null ? { newborn_outlier_ratio: Number(newbornContextRow.outlier_ratio) } : {})
  } : {};

  // Single-pass wire sanitization: omit annotations_with_links before sanitizeWireMetadata so it is not walked twice
  const rawMergedMeta = {
    ...synthesizedWnpMeta,
    ...pinMeta,
    creation_method: resolvedMethod,
    method: resolvedMethod,
    ...(isDeleted ? { is_deleted: true, deleted_status: 'archived_404' } : {})
  };
  if (trueIdeaPin) {
    rawMergedMeta.is_idea_pin = true;
  } else {
    delete rawMergedMeta.is_idea_pin;
    if (toSafePrimitiveString(rawMergedMeta.format).trim().toUpperCase() === 'IDEA PIN') {
      rawMergedMeta.format = resolveCanonicalPinFormat({ ...methodCandidatePin, is_video: resolvedIsVideo, is_idea_pin: false });
    }
  }
  delete rawMergedMeta.annotations_with_links;
  const cleanedMeta = sanitizeWireMetadata(rawMergedMeta, { parseJson: false });
  if (cleanedMeta && typeof cleanedMeta === 'object' && !Array.isArray(cleanedMeta) && typeof cleanedMeta.seo_description === 'string') {
    const cleanSeoDesc = sanitizeSeoDescriptionText(cleanedMeta.seo_description);
    if (cleanSeoDesc) cleanedMeta.seo_description = cleanSeoDesc;
    else delete cleanedMeta.seo_description;
  }
  const mergedMeta = markWireDecoded({
    ...(cleanedMeta && typeof cleanedMeta === 'object' && !Array.isArray(cleanedMeta) ? cleanedMeta : {}),
    ...(isDeleted ? { is_deleted: true, deleted_status: 'archived_404' } : {}),
    ...(mergedLinkedAnnotations.length > 0 ? { annotations_with_links: mergedLinkedAnnotations } : {})
  });
  const nullDeletedVelocity = isDeleted ? {
    daily_save_velocity: null,
    daily_repin_velocity: null,
    delta_saves_24h: null,
    delta_repins_24h: null,
    gains_5d: null,
    gains_7d: null,
    gains_10d: null,
    gains_15d: null
  } : {};

  if (pin) {
    const pinAnns = normalizeVisualAnnotations(pin.visual_annotations);
    const wnpAnns = normalizeVisualAnnotations(newbornContextRow?.visual_annotations);
    const safePinDest = sanitizeDestinationUrl(pin.destination_url || '') || sanitizeDestinationUrl(newbornContextRow?.destination_url || '');
    const safePinImage = sanitizeHttpUrl(pin.image_url || '', { allowRelative: false }) || sanitizeHttpUrl(newbornContextRow?.image_url || '', { allowRelative: false });
    return markWireDecoded({
      ...pin,
      title: decodeOptionalText(pin.title || newbornContextRow?.title || ''),
      description: decodeOptionalText(pin.description || newbornContextRow?.description || ''),
      alt_text: decodeOptionalText(pin.alt_text || newbornContextRow?.alt_text || ''),
      image_url: safePinImage,
      image_signature: toSafePrimitiveString(pin.image_signature) || toSafePrimitiveString(newbornContextRow?.image_signature) || null,
      dominant_color: (toSafePrimitiveString(pin.dominant_color) && toSafePrimitiveString(pin.dominant_color).toLowerCase() !== '#888888')
        ? toSafePrimitiveString(pin.dominant_color)
        : (toSafePrimitiveString(newbornContextRow?.dominant_color) || toSafePrimitiveString(pin.dominant_color) || '#888888'),
      destination_url: safePinDest,
      domain: toSafePrimitiveString(pin.domain) || toSafePrimitiveString(pin.clean_domain) || toSafePrimitiveString(newbornContextRow?.clean_domain) || '',
      creator_username: pin.creator_username || wnpCreatorUsername || '',
      board_id: pin.board_id || newbornContextRow?.board_id || null,
      board_name: pin.board_name ? decodeOptionalText(pin.board_name) : wnpBoardName,
      created_at_pinterest: pin.created_at_pinterest || newbornContextRow?.created_at_pinterest || null,
      is_repin: Boolean(pin.is_repin || newbornContextRow?.is_repin),
      is_product: Boolean(pin.is_product || newbornContextRow?.is_product),
      is_video: resolvedIsVideo,
      is_idea_pin: trueIdeaPin,
      is_deleted: isDeleted,
      deleted_status: isDeleted ? 'archived_404' : null,
      save_count: maxFiniteMetric(pin.save_count, newbornContextRow?.save_count),
      repin_count: maxFiniteMetric(pin.repin_count, newbornContextRow?.repin_count),
      comment_count: maxFiniteMetric(pin.comment_count, newbornContextRow?.comment_count) ?? 0,
      share_count: maxFiniteMetric(pin.share_count, newbornContextRow?.share_count) ?? 0,
      reaction_count: maxFiniteMetric(pin.reaction_count, newbornContextRow?.reaction_count) ?? 0,
      visual_annotations: pinAnns.length > 0 ? pinAnns : wnpAnns,
      first_discovered_at: pin.first_discovered_at || newbornContextRow?.first_seen_at || null,
      last_scraped_at: pin.last_scraped_at || pin.updated_at || newbornContextRow?.last_seen_at || newbornContextRow?.updated_at || null,
      creation_method: resolvedMethod,
      ...nullDeletedVelocity,
      metadata: mergedMeta
    });
  }

  // Pillar 4 (workspace_newborn_pins)-only fallback: construct canonical Universal Dossier masterRecord
  const wnp = newbornContextRow;
  const wnpAnns = normalizeVisualAnnotations(wnp.visual_annotations);
  const firstSeenIso = repoSafeIsoDate(wnp.first_seen_at);
  const lastSeenIso = repoSafeIsoDate(wnp.last_seen_at || wnp.updated_at || wnp.first_seen_at);
  return markWireDecoded({
    pin_id: toSafePrimitiveString(wnp.pin_id) || cleanPinId,
    creator_username: wnpCreatorUsername,
    board_id: wnp.board_id || null,
    board_name: wnpBoardName,
    board_slug: null,
    title: decodeOptionalText(wnp.title || ''),
    domain: toSafePrimitiveString(wnp.clean_domain) || '',
    destination_url: sanitizeDestinationUrl(wnp.destination_url || ''),
    image_url: sanitizeHttpUrl(wnp.image_url || '', { allowRelative: false }),
    description: decodeOptionalText(wnp.description || ''),
    alt_text: decodeOptionalText(wnp.alt_text || ''),
    dominant_color: wnp.dominant_color || '#888888',
    visual_annotations: wnpAnns,
    created_at_pinterest: wnp.created_at_pinterest || null,
    first_discovered_pillar: 'newborn',
    first_discovered_at: firstSeenIso,
    last_scraped_at: lastSeenIso,
    updated_at: repoSafeIsoDate(wnp.updated_at || wnp.last_seen_at || wnp.first_seen_at),
    save_count: wnp.save_count != null ? Number(wnp.save_count) : null,
    repin_count: wnp.repin_count != null ? Number(wnp.repin_count) : null,
    comment_count: wnp.comment_count != null ? Number(wnp.comment_count) : 0,
    share_count: wnp.share_count != null ? Number(wnp.share_count) : 0,
    reaction_count: wnp.reaction_count != null ? Number(wnp.reaction_count) : 0,
    daily_save_velocity: isDeleted ? null : (wnp.daily_save_delta != null ? Number(wnp.daily_save_delta) : (wnp.save_per_day != null ? Number(wnp.save_per_day) : 0)),
    daily_repin_velocity: isDeleted ? null : (wnp.daily_repin_delta != null ? Number(wnp.daily_repin_delta) : (wnp.repin_per_day != null ? Number(wnp.repin_per_day) : 0)),
    delta_saves_24h: isDeleted ? null : (wnp.daily_save_delta != null ? Number(wnp.daily_save_delta) : null),
    delta_repins_24h: isDeleted ? null : (wnp.daily_repin_delta != null ? Number(wnp.daily_repin_delta) : null),
    gains_5d: null,
    gains_7d: null,
    gains_10d: null,
    gains_15d: null,
    is_product: Boolean(wnp.is_product),
    is_video: resolvedIsVideo,
    is_idea_pin: trueIdeaPin,
    is_deleted: isDeleted,
    deleted_status: isDeleted ? 'archived_404' : null,
    creation_method: resolvedMethod,
    image_signature: wnp.image_signature || null,
    seo_noindex_reason: null,
    is_repin: Boolean(wnp.is_repin),
    canonical_pin_id: null,
    metadata: mergedMeta
  });
}
