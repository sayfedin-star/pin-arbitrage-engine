/**
 * src/modules/pins/dossier-normalizers.mjs
 *
 * Pure date/URL/text/annotation/metadata normalizers and canonical 4-Pillar
 * master-record synthesizer for Pin Dossiers.
 */

import { parseJsonArray } from '../../utils.mjs';
import { extractIdeaIdFromUrl as extractIdeaIdFromAnnotationUrl } from '../../core/pinterest/pin-formatter-annotations.mjs';
import { isTrueIdeaPin, hasValidVideoSignal, resolveCanonicalPinFormat } from '../../domain/pin-format.mjs';
import { normalizePinterestInterestId } from '../../domain/interest-slug.mjs';
import { resolveCanonicalAnnotationIdeaUrl } from '../../domain/pin-intelligence-slim.mjs';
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
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import {
  buildSynthesizedWnpMeta,
  buildUnifiedPinMasterRecord,
  buildNewbornFallbackMasterRecord
} from './dossier-master-record-helpers.mjs';

export function repoSafeIsoDate(val, fallback = null) {
  if (!val) return fallback;
  try {
    const d = new Date(val);
    return !isNaN(d.getTime()) ? d.toISOString() : fallback;
  } catch (_) {
    return fallback;
  }
}

function toUtcYmd(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return '';
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatUtcDate(val) {
  if (!val) return '';
  if (val instanceof Date) return toUtcYmd(val);
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const parsed = toUtcYmd(new Date(s));
    if (parsed) return parsed;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    return '';
  }
  return toUtcYmd(new Date(val));
}

export function decodeSafeOptionalUrl(raw) {
  return sanitizeDestinationUrl(raw) || null;
}

export function decodeSafeOptionalImageUrl(raw) {
  return sanitizeHttpUrl(raw, { allowRelative: false }) || null;
}

export function sanitizeWireUrlOrRelativePath(raw, options = {}) {
  return sanitizeHttpUrl(raw, { allowRelative: true, pinterestBase: Boolean(options?.pinterestBase) }) || null;
}

export function decodeOptionalText(raw, alreadyDecoded = false) {
  if (raw === null || raw === undefined || raw === '') return '';
  return decodeWireTextOnce(raw, alreadyDecoded);
}

function findLastWhitespaceIdx(str) {
  for (let i = str.length - 1; i >= 0; i--) {
    if (/\s/.test(str[i])) return i;
  }
  return -1;
}

/**
 * Ensures `seo_description` never mid-word truncates and cleanly strips a broken trailing
 * partial token from legacy DB rows stored at exactly 300 chars mid-word.
 */
export function sanitizeSeoDescriptionText(raw, maxLen = 1200) {
  const trimmed = toSafePrimitiveString(raw).trim();
  if (!trimmed) return '';
  if (trimmed.length === 300 && !/[.!?…]$/.test(trimmed)) {
    const lastWs = findLastWhitespaceIdx(trimmed);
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
  const lastWs = findLastWhitespaceIdx(slice);
  const head = lastWs > 0 ? slice.slice(0, lastWs) : slice;
  return `${head.replace(/[\s,;:\-–—]+$/u, '').trimEnd()}…`;
}

const MAX_METADATA_DEPTH = 16;

export function normalizeMetadata(raw, depth = 0, seen = new WeakSet()) {
  if (!raw || depth >= MAX_METADATA_DEPTH) return {};
  if (typeof raw === 'string') {
    try { return normalizeMetadata(JSON.parse(raw), depth + 1, seen); } catch (_) { return {}; }
  }
  if (Array.isArray(raw)) {
    if (seen.has(raw)) return {};
    seen.add(raw);
    try {
      const merged = {};
      let allDecoded = raw.length > 0;
      for (const item of raw) {
        const next = normalizeMetadata(item, depth + 1, seen);
        if (!isWireDecoded(next)) allDecoded = false;
        Object.assign(merged, next);
      }
      return allDecoded ? markWireDecoded(merged) : merged;
    } finally {
      seen.delete(raw);
    }
  }
  if (typeof raw === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v !== '' && v !== null && v !== undefined) clean[k] = v;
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
  const tags = sanitizeWireAnnotations(parseJsonArray(raw))
    .map((a) => (typeof a === 'string' ? a : toSafePrimitiveString(a?.name || a?.label || '')).trim())
    .filter((tag) => Boolean(tag) && !/^\[object\s+object\]$/i.test(tag));
  return markWireDecoded(tags);
}

function extractLinkedAnnotationsFromRaw(raw) {
  if (!raw) return [];
  const list = parseJsonArray(raw);
  const listDecoded = isWireDecoded(list);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawName = toSafePrimitiveString(item.name || item.label || item.tag || item.term || '');
    const name = decodeWireTextOnce(rawName, isWireDecoded(item) || listDecoded).trim();
    if (name.length < 2 || /^\[object\s+object\]$/i.test(name)) continue;
    const hasRawUrl = typeof item.url === 'string' && item.url.trim().length > 0;
    const rawUrl = hasRawUrl
      ? sanitizeWireUrlOrRelativePath(item.url, { pinterestBase: true })
      : null;
    const ideaId = normalizePinterestInterestId(item.idea_id ?? item.annotation_id ?? item.id)
      || extractIdeaIdFromAnnotationUrl(rawUrl ? rawUrl.split('#')[0] : null);
    const url = (hasRawUrl && !rawUrl)
      ? null
      : resolveCanonicalAnnotationIdeaUrl(name, ideaId, rawUrl || '', { absolute: true });
    if (url || ideaId) out.push(markWireDecoded({ name, idea_id: ideaId, url }));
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
  const isDeleted = isPinTombstoned(pin) || isPinTombstoned(newbornContextRow) || isPinTombstoned(pinMeta) || isPinTombstoned(wnpMeta);
  const isHydrated = Boolean(
    pin?.is_hydrated || (pin && pin.is_hydrated !== false) ||
    newbornContextRow?.is_hydrated || Number(newbornContextRow?.save_count || 0) > 0 || Number(newbornContextRow?.repin_count || 0) > 0
  );
  const isCarousel = Boolean(pin?.is_carousel || pinMeta.is_carousel || newbornContextRow?.is_carousel || wnpMeta.is_carousel);

  const rawResolvedMethod = resolveBestCanonicalMethod([
    pin?.creation_method, pinMeta.creation_method, pinMeta.method,
    newbornContextRow?.raw_creation_method, wnpMeta.creation_method, wnpMeta.method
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

  const synthesizedWnpMeta = buildSynthesizedWnpMeta(wnpMeta, newbornContextRow, {
    wnpBoardNameRaw,
    wnpBoardUrl,
    isCarousel,
    boardOrderModifiedIso: newbornContextRow?.board_order_modified_at ? repoSafeIsoDate(newbornContextRow.board_order_modified_at) : null
  });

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
  const nullDeletedVelocity = isDeleted
    ? { daily_save_velocity: null, daily_repin_velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null }
    : {};

  if (pin) {
    return buildUnifiedPinMasterRecord({
      pin,
      newbornContextRow,
      pinAnns: normalizeVisualAnnotations(pin.visual_annotations),
      wnpAnns: normalizeVisualAnnotations(newbornContextRow?.visual_annotations),
      wnpCreatorUsername,
      wnpBoardName,
      resolvedIsVideo,
      trueIdeaPin,
      isDeleted,
      resolvedMethod,
      nullDeletedVelocity,
      mergedMeta
    });
  }

  // Pillar 4 (workspace_newborn_pins)-only fallback: construct canonical Universal Dossier masterRecord
  const wnp = newbornContextRow;
  return buildNewbornFallbackMasterRecord({
    wnp,
    cleanPinId,
    wnpCreatorUsername,
    wnpBoardName,
    wnpAnns: normalizeVisualAnnotations(wnp.visual_annotations),
    firstSeenIso: repoSafeIsoDate(wnp.first_seen_at),
    lastSeenIso: repoSafeIsoDate(wnp.last_seen_at || wnp.updated_at || wnp.first_seen_at),
    updatedIso: repoSafeIsoDate(wnp.updated_at || wnp.last_seen_at || wnp.first_seen_at),
    resolvedIsVideo,
    trueIdeaPin,
    isDeleted,
    resolvedMethod,
    mergedMeta
  });
}
