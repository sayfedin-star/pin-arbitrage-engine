/**
 * src/modules/pins/dossier-master-record-helpers.mjs
 *
 * Extracted 4-Pillar canonical master record synthesis builders for
 * `src/modules/pins/dossier-normalizers.mjs`.
 */

import { toNullableNumber } from '../../lib/validators.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../../domain/wire-sanitizer.mjs';

function decodeOptText(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  return decodeWireTextOnce(raw, false);
}

function maxFiniteMetric(a, b) {
  const aNum = toNullableNumber(a);
  const bNum = toNullableNumber(b);
  if (aNum !== null && bNum !== null) return Math.max(aNum, bNum);
  return aNum ?? bNum;
}

function mergeWnpPersonObj(baseObj, row, prefix) {
  const user = row?.[`${prefix}_username`];
  const fullName = row?.[`${prefix}_full_name`];
  const followers = row?.[`${prefix}_followers`];
  const safeBase = (baseObj && typeof baseObj === 'object' && !Array.isArray(baseObj)) ? baseObj : null;
  if (row && (user || fullName || followers != null)) {
    return {
      ...(safeBase || {}),
      ...(user ? { username: user } : {}),
      ...(fullName ? { full_name: fullName } : {}),
      ...(followers != null ? { follower_count: Number(followers) } : {})
    };
  }
  return safeBase;
}

export function buildSynthesizedWnpMeta(wnpMeta, newbornContextRow, {
  wnpBoardNameRaw,
  wnpBoardUrl,
  isCarousel,
  boardOrderModifiedIso
}) {
  if (!newbornContextRow) return {};
  const rawWnpPinner = mergeWnpPersonObj(wnpMeta.pinner, newbornContextRow, 'pinner');
  const rawWnpOriginPinner = mergeWnpPersonObj(wnpMeta.origin_pinner, newbornContextRow, 'origin_creator');
  return {
    ...wnpMeta,
    ...(rawWnpPinner ? { pinner: rawWnpPinner } : {}),
    ...(rawWnpOriginPinner ? { origin_pinner: rawWnpOriginPinner } : {}),
    ...(newbornContextRow.origin_creator_followers != null ? { origin_pinner_followers: Number(newbornContextRow.origin_creator_followers) } : {}),
    ...(newbornContextRow.effective_creator_followers != null ? { creator_followers: Number(newbornContextRow.effective_creator_followers) } : {}),
    ...(wnpBoardNameRaw ? { board_name: wnpBoardNameRaw } : {}),
    ...(wnpBoardUrl ? { board_url: wnpBoardUrl } : {}),
    ...(newbornContextRow.board_order_modified_at ? { board_order_modified_at: boardOrderModifiedIso } : {}),
    ...(newbornContextRow.is_linkless ? { is_go_linkless: true } : {}),
    ...(isCarousel ? { is_carousel: true } : {}),
    ...(newbornContextRow.golden_score != null ? { newborn_golden_score: Number(newbornContextRow.golden_score) } : {}),
    ...(newbornContextRow.outlier_ratio != null ? { newborn_outlier_ratio: Number(newbornContextRow.outlier_ratio) } : {})
  };
}

export function buildUnifiedPinMasterRecord({
  pin,
  newbornContextRow,
  pinAnns,
  wnpAnns,
  wnpCreatorUsername,
  wnpBoardName,
  resolvedIsVideo,
  trueIdeaPin,
  isDeleted,
  resolvedMethod,
  nullDeletedVelocity,
  mergedMeta
}) {
  const safePinDest = sanitizeDestinationUrl(pin.destination_url || '') || sanitizeDestinationUrl(newbornContextRow?.destination_url || '');
  const safePinImage = sanitizeHttpUrl(pin.image_url || '', { allowRelative: false }) || sanitizeHttpUrl(newbornContextRow?.image_url || '', { allowRelative: false });
  const pinColor = toSafePrimitiveString(pin.dominant_color);
  return markWireDecoded({
    ...pin,
    title: decodeOptText(pin.title || newbornContextRow?.title || ''),
    description: decodeOptText(pin.description || newbornContextRow?.description || ''),
    alt_text: decodeOptText(pin.alt_text || newbornContextRow?.alt_text || ''),
    image_url: safePinImage,
    image_signature: toSafePrimitiveString(pin.image_signature) || toSafePrimitiveString(newbornContextRow?.image_signature) || null,
    dominant_color: (pinColor && pinColor.toLowerCase() !== '#888888')
      ? pinColor
      : (toSafePrimitiveString(newbornContextRow?.dominant_color) || pinColor || '#888888'),
    destination_url: safePinDest,
    domain: toSafePrimitiveString(pin.domain) || toSafePrimitiveString(pin.clean_domain) || toSafePrimitiveString(newbornContextRow?.clean_domain) || '',
    creator_username: pin.creator_username || wnpCreatorUsername || '',
    board_id: pin.board_id || newbornContextRow?.board_id || null,
    board_name: pin.board_name ? decodeOptText(pin.board_name) : wnpBoardName,
    created_at_pinterest: pin.created_at_pinterest || newbornContextRow?.created_at_pinterest || null,
    is_repin: Boolean(pin.is_repin || newbornContextRow?.is_repin),
    is_product: Boolean(pin.is_product || newbornContextRow?.is_product),
    is_video: resolvedIsVideo,
    is_idea_pin: trueIdeaPin,
    is_deleted: isDeleted,
    deleted_status: isDeleted ? 'archived_404' : null,
    save_count: maxFiniteMetric(pin.save_count, newbornContextRow?.save_count),
    repin_count: maxFiniteMetric(pin.repin_count, newbornContextRow?.repin_count),
    comment_count: maxFiniteMetric(pin.comment_count, newbornContextRow?.comment_count),
    share_count: maxFiniteMetric(pin.share_count, newbornContextRow?.share_count),
    reaction_count: maxFiniteMetric(pin.reaction_count, newbornContextRow?.reaction_count),
    visual_annotations: pinAnns.length > 0 ? pinAnns : wnpAnns,
    first_discovered_at: pin.first_discovered_at || newbornContextRow?.first_seen_at || null,
    last_scraped_at: pin.last_scraped_at || null,
    creation_method: resolvedMethod,
    ...nullDeletedVelocity,
    metadata: mergedMeta
  });
}

export function buildNewbornFallbackMasterRecord({
  wnp,
  cleanPinId,
  wnpCreatorUsername,
  wnpBoardName,
  wnpAnns,
  firstSeenIso,
  lastSeenIso,
  updatedIso,
  resolvedIsVideo,
  trueIdeaPin,
  isDeleted,
  resolvedMethod,
  mergedMeta
}) {
  return markWireDecoded({
    pin_id: toSafePrimitiveString(wnp.pin_id) || cleanPinId,
    creator_username: wnpCreatorUsername,
    board_id: wnp.board_id || null,
    board_name: wnpBoardName,
    board_slug: null,
    title: decodeOptText(wnp.title || ''),
    domain: toSafePrimitiveString(wnp.clean_domain) || '',
    destination_url: sanitizeDestinationUrl(wnp.destination_url || ''),
    image_url: sanitizeHttpUrl(wnp.image_url || '', { allowRelative: false }),
    description: decodeOptText(wnp.description || ''),
    alt_text: decodeOptText(wnp.alt_text || ''),
    dominant_color: wnp.dominant_color || '#888888',
    visual_annotations: wnpAnns,
    created_at_pinterest: wnp.created_at_pinterest || null,
    first_discovered_pillar: 'newborn',
    first_discovered_at: firstSeenIso,
    last_scraped_at: lastSeenIso,
    updated_at: updatedIso,
    save_count: toNullableNumber(wnp.save_count),
    repin_count: toNullableNumber(wnp.repin_count),
    comment_count: toNullableNumber(wnp.comment_count),
    share_count: toNullableNumber(wnp.share_count),
    reaction_count: toNullableNumber(wnp.reaction_count),
    daily_save_velocity: isDeleted ? null : (toNullableNumber(wnp.daily_save_delta) ?? toNullableNumber(wnp.save_per_day)),
    daily_repin_velocity: isDeleted ? null : (toNullableNumber(wnp.daily_repin_delta) ?? toNullableNumber(wnp.repin_per_day)),
    delta_saves_24h: isDeleted ? null : toNullableNumber(wnp.daily_save_delta),
    delta_repins_24h: isDeleted ? null : toNullableNumber(wnp.daily_repin_delta),
    gains_7d: null,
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
