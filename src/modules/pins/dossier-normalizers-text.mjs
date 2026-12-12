/**
 * src/modules/pins/dossier-normalizers-text.mjs
 *
 * Pure date, URL, text, annotation, and metadata normalizers extracted from
 * `src/modules/pins/dossier-normalizers.mjs` to enforce `< 390 LOC`.
 */

import { extractIdeaIdFromUrl as extractIdeaIdFromAnnotationUrl } from '../../core/pinterest/pin-formatter-annotations.mjs';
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

export function maxFiniteMetric(a, b) {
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
