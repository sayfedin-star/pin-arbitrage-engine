/**
 * src/domain/pin-intelligence-titles.mjs
 *
 * Visual annotation cleaning/deduplication and canonical 5-tier Pin title resolver (`< 360 LOC`).
 * Uses `toSafePrimitiveString` throughout so hostile non-primitive scalar objects never throw.
 * Re-exported via `src/domain/pin-intelligence.mjs`.
 */

import { toSafePrimitiveString } from './normalizers.mjs';
import { normalizeWordLemma } from './pin-intelligence-domain.mjs';
import { extractAuthenticPinTitle } from './pin-title-engine.mjs';

const SENTINEL_GARBAGE_TAGS = new Set([
  'null', 'undefined', 'none', 'not_given', 'not-given', 'not given', 'object object'
]);

const ANNOTATION_TAG_CACHE = new Map();
const ANNOTATION_TAG_CACHE_MAX = 30000;
const ANNOTATION_TAG_CACHE_MAX_INPUT_LEN = 256;
const TITLE_ASCII_BUF = typeof Buffer !== 'undefined' ? Buffer.allocUnsafe(512) : null;

const CORRUPTED_OBJECT_STRING_RE = /^\[object\s[^\]]+\]$/i;
export const MAX_VISUAL_ANNOTATION_TAGS = 9;
export const MAX_CANONICAL_ANNOTATIONS = 9;

function setBoundedAnnotationTagCache(key, value) {
  if (ANNOTATION_TAG_CACHE.has(key)) {
    ANNOTATION_TAG_CACHE.delete(key);
  } else if (ANNOTATION_TAG_CACHE.size >= ANNOTATION_TAG_CACHE_MAX) {
    const oldestKey = ANNOTATION_TAG_CACHE.keys().next().value;
    if (oldestKey !== undefined) ANNOTATION_TAG_CACHE.delete(oldestKey);
  }
  ANNOTATION_TAG_CACHE.set(key, value);
}

export function _resetAnnotationTagCacheForTest() {
  ANNOTATION_TAG_CACHE.clear();
}

export function _getAnnotationTagCacheStatsForTest(probeKey = null) {
  return {
    size: ANNOTATION_TAG_CACHE.size,
    maxEntries: ANNOTATION_TAG_CACHE_MAX,
    maxInputLength: ANNOTATION_TAG_CACHE_MAX_INPUT_LEN,
    hasKey: probeKey !== null ? ANNOTATION_TAG_CACHE.has(String(probeKey)) : false
  };
}

export function normalizeAnnotationTag(rawTag, { lemmatize = false } = {}) {
  if (!rawTag) return '';
  const str = typeof rawTag === 'string'
    ? rawTag
    : (rawTag?.name || rawTag?.label || rawTag?.display || rawTag?.tag || rawTag?.term || rawTag?.text || '');
  if (!str || typeof str !== 'string') return '';
  if (CORRUPTED_OBJECT_STRING_RE.test(str.trim())) return '';

  const cacheable = str.length <= ANNOTATION_TAG_CACHE_MAX_INPUT_LEN;
  let cacheKey = '';
  if (cacheable) {
    cacheKey = `${lemmatize ? '1' : '0'}:${str}`;
    const cached = ANNOTATION_TAG_CACHE.get(cacheKey);
    if (cached !== undefined) {
      ANNOTATION_TAG_CACHE.delete(cacheKey);
      ANNOTATION_TAG_CACHE.set(cacheKey, cached);
      return cached;
    }
  }

  const cleaned = str
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[#@!$%^&*()_+={}[\]|\\:;"'<>,.?/~`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!cleaned || cleaned.length < 2 || cleaned.length > 65 || /^\d+$/.test(cleaned) || SENTINEL_GARBAGE_TAGS.has(cleaned)) {
    if (cacheable) setBoundedAnnotationTagCache(cacheKey, '');
    return '';
  }

  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) {
    if (cacheable) setBoundedAnnotationTagCache(cacheKey, '');
    return '';
  }

  let result;
  if (lemmatize) {
    const lemmas = tokens
      .map((t) => normalizeWordLemma(t))
      .filter(Boolean);
    result = lemmas.join(' ').trim();
  } else {
    result = tokens.join(' ').trim();
  }

  if (cacheable) {
    setBoundedAnnotationTagCache(cacheKey, result);
  }
  return result;
}

export function formatTagTitleCase(tag) {
  if (!tag || typeof tag !== 'string') return '';
  const len = tag.length;
  if (TITLE_ASCII_BUF !== null && len <= 512) {
    let w = 0;
    let inWord = false;
    let asciiOnly = true;
    for (let i = 0; i < len; i++) {
      const c = tag.charCodeAt(i);
      if (c >= 128) { asciiOnly = false; break; }
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
        inWord = false;
        continue;
      }
      if (!inWord) {
        if (w > 0) TITLE_ASCII_BUF[w++] = 32;
        TITLE_ASCII_BUF[w++] = (c >= 97 && c <= 122) ? (c - 32) : c;
        inWord = true;
      } else {
        TITLE_ASCII_BUF[w++] = (c >= 65 && c <= 90) ? (c + 32) : c;
      }
    }
    if (asciiOnly) return w === 0 ? '' : TITLE_ASCII_BUF.toString('latin1', 0, w);
  }
  return tag
    .trim()
    .split(/\s+/)
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ');
}

export function sanitizeVisualAnnotations(rawInput, { maxItems = MAX_VISUAL_ANNOTATION_TAGS } = {}) {
  if (!rawInput) return [];

  let list = [];
  if (Array.isArray(rawInput)) {
    list = rawInput;
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed || trimmed === '[]' || trimmed === '{}' || trimmed === 'null') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch (_) {
        list = [];
      }
    } else if (!CORRUPTED_OBJECT_STRING_RE.test(trimmed)) {
      list = trimmed.split(',').map((s) => s.trim());
    }
  } else if (typeof rawInput === 'object') {
    if (Array.isArray(rawInput.tags)) {
      list = rawInput.tags;
    } else if (Array.isArray(rawInput.visual_annotations)) {
      list = rawInput.visual_annotations;
    } else if (Array.isArray(rawInput.annotations)) {
      list = rawInput.annotations;
    }
  }

  const seenLower = new Set();
  const out = [];
  const cap = Math.max(1, Math.min(MAX_VISUAL_ANNOTATION_TAGS, Math.trunc(Number(maxItems)) || MAX_VISUAL_ANNOTATION_TAGS));

  for (const item of list) {
    if (item == null) continue;
    let text = '';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (typeof item === 'object') {
      const candidate = item.name ?? item.label ?? item.display ?? item.tag ?? item.term ?? item.text ?? item.display_label ?? '';
      if (typeof candidate === 'string') {
        text = candidate.trim();
      }
    }
    if (!text || text.length < 2) continue;
    if (CORRUPTED_OBJECT_STRING_RE.test(text)) continue;
    const lower = text.toLowerCase().replace(/\s+/g, ' ');
    if (
      lower.includes('not-given') ||
      lower.includes('not given') ||
      lower === 'object object' ||
      lower === 'null' ||
      lower === 'undefined'
    ) {
      continue;
    }
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    out.push(text);
    if (out.length >= cap) break;
  }

  return out;
}

const MAX_ANNOTATION_EXTRACT_DEPTH = 16;

export function extractCanonicalAnnotations(rawInput, { lemmatizeDedupe = true, titleCase = false, limit = MAX_CANONICAL_ANNOTATIONS } = {}) {
  const cap = Math.max(1, Math.min(MAX_CANONICAL_ANNOTATIONS, Math.trunc(Number(limit)) || MAX_CANONICAL_ANNOTATIONS));
  if (!rawInput) return [];

  let current = rawInput;
  if (typeof current === 'object' && !Array.isArray(current)) {
    const seen = new WeakSet();
    for (let depth = 0; depth < MAX_ANNOTATION_EXTRACT_DEPTH; depth++) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) break;
      if (seen.has(current)) return [];
      seen.add(current);
      const candidate = current.visual_annotations || current.annotations || current.metadata?.visual_annotations;
      if (!candidate || candidate === current) break;
      current = candidate;
    }
    if (current && typeof current === 'object' && !Array.isArray(current)) return [];
  }

  let list = [];
  if (Array.isArray(current)) {
    list = current;
  } else if (typeof current === 'string') {
    const trimmed = current.trim();
    if (!trimmed || trimmed === '[]' || trimmed === '{}' || trimmed === 'null') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
      } catch (_) {
        list = trimmed.replace(/^\[|\]$/g, '').split(',').map((s) => s.replace(/^["']|["']$/g, '').trim());
      }
    } else {
      list = trimmed.split(',').map((s) => s.trim());
    }
  }

  const seenKeys = new Set();
  const output = [];

  for (const item of list) {
    const norm = normalizeAnnotationTag(item, { lemmatize: false });
    if (!norm) continue;
    const dedupeKey = lemmatizeDedupe
      ? (normalizeAnnotationTag(norm, { lemmatize: true }) || norm)
      : norm;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    output.push(titleCase ? formatTagTitleCase(norm) : norm);
    if (output.length >= cap) break;
  }

  return output;
}

export function isSyntheticGarbageTitle(rawTitle, pinId = '') {
  if (!rawTitle || typeof rawTitle !== 'string') return true;
  const t = rawTitle.trim();
  if (!t || t.length < 3) return true;
  const lower = t.toLowerCase();

  const cleanPinId = toSafePrimitiveString(pinId).trim().toLowerCase();
  if (cleanPinId && lower === cleanPinId) return true;
  if (/^\d+$/.test(t)) return true;
  if (/^https?:\/\//i.test(t)) return true;

  if (/^(untitled(\s+pin)?|pin(\s*(?:#\s*)?\w+)?|pinterest(\s+pin)?(\s+idea)?|pinterest\s+visual\s+guide|not[\s_-]?given|null|undefined|n\/a|none|image|photo)$/i.test(lower)) {
    return true;
  }
  if (/^discover\s+(more\s+)?ideas/i.test(lower)) return true;
  if (/\b(inspiration|idea)\s*$/i.test(lower) && t.split(/\s+/).length <= 3) return true;

  return false;
}

export function resolveCanonicalPinTitle(pin) {
  if (!pin || typeof pin !== 'object') return 'Pinterest Pin';
  const pinId = toSafePrimitiveString(pin.pin_id || pin.id).trim();

  // Tiers 1-3: Delegate through canonical L0 extractAuthenticPinTitle (Store-Raw / Decode-1x preserving raw entities)
  const authentic = extractAuthenticPinTitle(pin, { allowSlugFallback: true, allowTagFallback: false, decodeEntities: false });
  if (authentic.title) {
    return authentic.title;
  }

  // Tier 4: Visual Annotations Synthesis
  const tags = extractCanonicalAnnotations(pin, { lemmatizeDedupe: true, titleCase: true, limit: 3 });
  if (tags.length > 0) {
    return tags.join(' • ');
  }

  // Tier 5: Domain or Creator Handle Fallback
  const domain = toSafePrimitiveString(pin.domain || pin.link_domain).trim();
  if (domain && !domain.includes('pinterest.')) {
    return `${domain} Pin`;
  }
  const creator = toSafePrimitiveString(pin.creator_username || pin.account_username).trim();
  if (creator) {
    return `@${creator.replace(/^@/, '')} Pin`;
  }
  return pinId ? `Pin #${pinId.slice(0, 10)}` : 'Pinterest Pin';
}
