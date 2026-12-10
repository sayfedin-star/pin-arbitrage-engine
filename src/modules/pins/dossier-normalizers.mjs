/**
 * src/modules/pins/dossier-normalizers.mjs
 *
 * Pure normalization, L0 HTML entity decoding, destination URL sanitization,
 * annotation merging, and canonical master-record synthesis for Pin Dossiers.
 */

import { extractIdeaIdFromUrl as extractIdeaIdFromAnnotationUrl } from '../../core/pinterest/pin-formatter-annotations.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import { normalizeCanonicalCreationMethod, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import {
  decodeWireTextOnce,
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeWireMetadata,
  sanitizeWireAnnotations
} from '../../domain/wire-sanitizer.mjs';

export function repoSafeIsoDate(val, fallback = null) {
  if (!val) return fallback;
  try {
    const d = new Date(val);
    return !isNaN(d.getTime()) ? d.toISOString() : fallback;
  } catch (_) {
    return fallback;
  }
}

export function formatUtcDate(val) {
  if (!val) return '';
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return '';
    const year = val.getUTCFullYear();
    const month = String(val.getUTCMonth() + 1).padStart(2, '0');
    const day = String(val.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      const year = d.getUTCFullYear();
      const month = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  }
  const d = new Date(val);
  if (!isNaN(d.getTime())) {
    const year = d.getUTCFullYear();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return '';
}

export function decodeSafeOptionalUrl(raw) {
  const s = sanitizeDestinationUrl(raw);
  return s || null;
}

export function decodeSafeOptionalImageUrl(raw) {
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
}

export function sanitizeWireUrlOrRelativePath(raw, options = {}) {
  const s = sanitizeHttpUrl(raw, { allowRelative: true, pinterestBase: Boolean(options?.pinterestBase) });
  return s || null;
}

export function decodeOptionalText(raw, alreadyDecoded = false) {
  if (raw === null || raw === undefined || raw === '') return '';
  return decodeWireTextOnce(raw, alreadyDecoded);
}

/**
 * Ensures `seo_description` never mid-word truncates and cleanly strips a broken trailing
 * partial token from legacy DB rows stored at exactly 300 chars mid-word.
 */
export function sanitizeSeoDescriptionText(raw, maxLen = 1200) {
  const str = toSafePrimitiveString(raw);
  const trimmed = str.trim();
  if (!trimmed) return '';
  if (trimmed.length === 300 && !/[.!?…]$/.test(trimmed)) {
    let lastWs = -1;
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (/\s/.test(trimmed[i])) {
        lastWs = i;
        break;
      }
    }
    if (lastWs > 0) {
      const cleaned = trimmed.slice(0, lastWs).replace(/[\s,;:\-–—]+$/u, '').trimEnd();
      if (cleaned) return `${cleaned}…`;
    }
  }
  if (trimmed.length <= maxLen) return trimmed;
  const slice = trimmed.slice(0, maxLen);
  const nextChar = trimmed.charAt(maxLen);
  if (!nextChar || /\s/.test(nextChar)) {
    return `${slice.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
  }
  let lastWs = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (/\s/.test(slice[i])) {
      lastWs = i;
      break;
    }
  }
  const head = lastWs > 0 ? slice.slice(0, lastWs) : slice;
  return `${head.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
}

export function normalizeMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return normalizeMetadata(JSON.parse(raw));
    } catch (_) {
      return {};
    }
  }
  if (Array.isArray(raw)) {
    let merged = {};
    let allDecoded = raw.length > 0;
    for (const item of raw) {
      const next = normalizeMetadata(item);
      if (!isWireDecoded(next)) allDecoded = false;
      merged = { ...merged, ...next };
    }
    return allDecoded ? markWireDecoded(merged) : merged;
  }
  if (typeof raw === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v !== '' && v !== null && v !== undefined) {
        clean[k] = v;
      }
    }
    return isWireDecoded(raw) ? markWireDecoded(clean) : clean;
  }
  return {};
}

export function normalizeVisualAnnotations(raw) {
  if (!raw) return [];
  if (Array.isArray(raw) && isWireDecoded(raw) && raw.every((t) => typeof t === 'string')) {
    return markWireDecoded(raw.map((t) => t.trim()).filter((tag) => Boolean(tag) && !/^\[object\s+object\]$/i.test(tag)));
  }
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      list = [];
    }
  }
  const tags = sanitizeWireAnnotations(list)
    .map((a) => (typeof a === 'string' ? a : toSafePrimitiveString(a?.name || a?.label || '')).trim())
    .filter((tag) => Boolean(tag) && !/^\[object\s+object\]$/i.test(tag));
  return markWireDecoded(tags);
}

function extractLinkedAnnotationsFromRaw(raw) {
  if (!raw) return [];
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      list = [];
    }
  }
  const listDecoded = isWireDecoded(list);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawName = toSafePrimitiveString(item.name || item.label || item.tag || item.term || '');
    const name = decodeWireTextOnce(rawName, isWireDecoded(item) || listDecoded).trim();
    if (name.length < 2 || /^\[object\s+object\]$/i.test(name)) continue;
    const url = typeof item.url === 'string' && item.url.trim()
      ? sanitizeWireUrlOrRelativePath(item.url, { pinterestBase: true })
      : null;
    const rawId = item.idea_id || item.annotation_id || item.id || extractIdeaIdFromAnnotationUrl(url);
    const rawIdStr = toSafePrimitiveString(rawId).trim();
    const ideaId = rawIdStr && rawIdStr !== '0' ? rawIdStr : null;
    if (url || ideaId) {
      out.push(markWireDecoded({ name, idea_id: ideaId, url }));
    }
  }
  return markWireDecoded(out);
}

export function mergeLinkedAnnotations(...sources) {
  const byKey = new Map();
  for (const src of sources) {
    for (const item of extractLinkedAnnotationsFromRaw(src)) {
      const key = item.name.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, item);
      } else {
        byKey.set(key, markWireDecoded({
          name: existing.name || item.name,
          idea_id: existing.idea_id || item.idea_id || null,
          url: existing.url || item.url || null
        }));
      }
    }
  }
  return markWireDecoded(Array.from(byKey.values()));
}

export function resolveBestCanonicalMethod(candidates, { isHydrated = true, isCarousel = false } = {}) {
  const normalized = [];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string' || !raw.trim()) continue;
    const clean = normalizeCanonicalCreationMethod(raw, { isHydrated });
    if (clean) normalized.push(clean);
  }
  const specific = normalized.find((m) => m !== 'pinterest_platform' && m !== 'unhydrated_stub');
  if (specific) return specific;
  if (isCarousel) return 'carousel';
  if (normalized.includes('pinterest_platform')) return 'pinterest_platform';
  return normalized[0] || 'pinterest_platform';
}

function maxFiniteMetric(a, b) {
  const aValid = a !== null && a !== undefined && a !== '' && Number.isFinite(Number(a));
  const bValid = b !== null && b !== undefined && b !== '' && Number.isFinite(Number(b));
  if (aValid && bValid) return Math.max(Number(a), Number(b));
  if (aValid) return Number(a);
  if (bValid) return Number(b);
  return null;
}

export function sanitizeDossierSnapMeta(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && isWireDecoded(raw)) return raw;
  const normalized = normalizeMetadata(raw);
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return {};
  const cleaned = sanitizeWireMetadata(normalized, { parseJson: false });
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {};
  if (typeof cleaned.seo_description === 'string') {
    const cleanSeoDesc = sanitizeSeoDescriptionText(cleaned.seo_description);
    if (cleanSeoDesc) cleaned.seo_description = cleanSeoDesc;
    else delete cleaned.seo_description;
  }
  if (Array.isArray(cleaned.annotations_with_links)) {
    const cleanAnns = mergeLinkedAnnotations(cleaned.annotations_with_links);
    if (cleanAnns.length > 0) cleaned.annotations_with_links = cleanAnns;
    else delete cleaned.annotations_with_links;
  }
  return markWireDecoded(cleaned);
}

/**
 * Pure 4-Pillar canonical master record synthesizer.
 * Unifies `universal_master_pins` (Pillars 1-3) with `workspace_newborn_pins` (Pillar 4)
 * in a single wire-sanitization pass without mutating caller inputs.
 */
export function synthesizeCanonicalMasterRecord({ pin = null, newbornContextRow = null, cleanPinId = '' } = {}) {
  if (!pin && !newbornContextRow) return null;

  const pinMeta = normalizeMetadata(pin?.metadata);
  const wnpMeta = normalizeMetadata(newbornContextRow?.metadata);
  const isHydrated = Boolean(
    pin ||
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
    method: resolvedMethod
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
    ...(mergedLinkedAnnotations.length > 0 ? { annotations_with_links: mergedLinkedAnnotations } : {})
  });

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
      save_count: maxFiniteMetric(pin.save_count, newbornContextRow?.save_count),
      repin_count: maxFiniteMetric(pin.repin_count, newbornContextRow?.repin_count),
      comment_count: maxFiniteMetric(pin.comment_count, newbornContextRow?.comment_count) ?? 0,
      share_count: maxFiniteMetric(pin.share_count, newbornContextRow?.share_count) ?? 0,
      reaction_count: maxFiniteMetric(pin.reaction_count, newbornContextRow?.reaction_count) ?? 0,
      visual_annotations: pinAnns.length > 0 ? pinAnns : wnpAnns,
      first_discovered_at: pin.first_discovered_at || newbornContextRow?.first_seen_at || null,
      last_scraped_at: pin.last_scraped_at || pin.updated_at || newbornContextRow?.last_seen_at || newbornContextRow?.updated_at || null,
      creation_method: resolvedMethod,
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
    daily_save_velocity: wnp.daily_save_delta != null ? Number(wnp.daily_save_delta) : (wnp.save_per_day != null ? Number(wnp.save_per_day) : 0),
    daily_repin_velocity: wnp.daily_repin_delta != null ? Number(wnp.daily_repin_delta) : (wnp.repin_per_day != null ? Number(wnp.repin_per_day) : 0),
    delta_saves_24h: wnp.daily_save_delta != null ? Number(wnp.daily_save_delta) : null,
    delta_repins_24h: wnp.daily_repin_delta != null ? Number(wnp.daily_repin_delta) : null,
    gains_5d: null,
    gains_7d: null,
    gains_10d: null,
    gains_15d: null,
    is_product: Boolean(wnp.is_product),
    is_video: resolvedIsVideo,
    is_idea_pin: trueIdeaPin,
    creation_method: resolvedMethod,
    image_signature: wnp.image_signature || null,
    seo_noindex_reason: null,
    is_repin: Boolean(wnp.is_repin),
    canonical_pin_id: null,
    metadata: mergedMeta
  });
}
