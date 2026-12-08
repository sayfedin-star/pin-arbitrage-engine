/**
 * src/domain/pin-intelligence-titles.mjs
 *
 * Visual annotation cleaning/deduplication and canonical 5-tier Pin title resolver (`< 360 LOC`).
 * Uses `toSafePrimitiveString` throughout so hostile non-primitive scalar objects never throw.
 * Re-exported via `src/domain/pin-intelligence.mjs`.
 */

import { toSafePrimitiveString } from './normalizers.mjs';
import { normalizeWordLemma } from './pin-intelligence-domain.mjs';

const ANNOTATION_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'you', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'what', 'all', 'can', 'her', 'his',
  'one', 'our', 'out', 'day', 'get', 'make', 'made', 'how', 'who', 'why', 'when',
  'where', 'which', 'their', 'there', 'been', 'will', 'would', 'could', 'should',
  'about', 'into', 'over', 'after', 'under', 'between', 'through', 'during', 'before',
  'some', 'such', 'than', 'too', 'very', 'just', 'more', 'most', 'other', 'new',
  'best', 'easy', 'quick', 'simple', 'great', 'good', 'free', 'pinterest', 'pin',
  'pins', 'board', 'boards', 'image', 'images', 'photo', 'photos', 'picture', 'pictures',
  'visit', 'site', 'website', 'link', 'click', 'read', 'blog', 'post', 'article',
  'page', 'view', 'discover', 'explore', 'find', 'save', 'share', 'follow', 'http',
  'https', 'www', 'com', 'org', 'net', 'html', 'php', 'null', 'undefined', 'none',
  'not_given', 'not-given', 'not given'
]);

const ANNOTATION_TAG_CACHE = new Map();

export const CORRUPTED_OBJECT_STRING_RE = /^\[object\s+[^\]]+\]$/i;

export function normalizeAnnotationTag(rawTag, { lemmatize = false } = {}) {
  if (!rawTag) return '';
  const str = typeof rawTag === 'string'
    ? rawTag
    : (rawTag?.name || rawTag?.label || rawTag?.display || rawTag?.tag || rawTag?.term || rawTag?.text || '');
  if (!str || typeof str !== 'string') return '';
  if (CORRUPTED_OBJECT_STRING_RE.test(str.trim())) return '';

  const cacheKey = `${lemmatize ? '1' : '0'}:${str}`;
  const cached = ANNOTATION_TAG_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const cleaned = str
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[#@!$%^&*()_+={}[\]|\\:;"'<>,.?/~`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (!cleaned || cleaned.length < 2 || cleaned.length > 65 || /^\d+$/.test(cleaned) || ANNOTATION_STOPWORDS.has(cleaned) || cleaned === 'object object') {
    if (ANNOTATION_TAG_CACHE.size < 30000) ANNOTATION_TAG_CACHE.set(cacheKey, '');
    return '';
  }

  const tokens = cleaned.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) {
    if (ANNOTATION_TAG_CACHE.size < 30000) ANNOTATION_TAG_CACHE.set(cacheKey, '');
    return '';
  }

  let result;
  if (lemmatize) {
    const lemmas = tokens
      .map((t) => normalizeWordLemma(t))
      .filter((t) => t.length >= 2 && !ANNOTATION_STOPWORDS.has(t));
    result = lemmas.join(' ').trim();
  } else {
    result = tokens.join(' ').trim();
  }

  if (ANNOTATION_TAG_CACHE.size < 30000) {
    ANNOTATION_TAG_CACHE.set(cacheKey, result);
  }
  return result;
}

export function formatTagTitleCase(tag) {
  if (!tag || typeof tag !== 'string') return '';
  return tag
    .trim()
    .split(/\s+/)
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ');
}

export function sanitizeVisualAnnotations(rawInput, { maxItems = 15 } = {}) {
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
  const cap = Math.max(1, Number(maxItems) || 15);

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

export function extractCanonicalAnnotations(rawInput, { lemmatizeDedupe = true, titleCase = false, limit = 20 } = {}) {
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
        list = trimmed.replace(/^\[|\]$/g, '').split(',').map((s) => s.replace(/^["']|["']$/g, '').trim());
      }
    } else {
      list = trimmed.split(',').map((s) => s.trim());
    }
  } else if (typeof rawInput === 'object') {
    const candidate = rawInput.visual_annotations || rawInput.annotations || rawInput.metadata?.visual_annotations;
    if (candidate && candidate !== rawInput) {
      return extractCanonicalAnnotations(candidate, { lemmatizeDedupe, titleCase, limit });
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
    if (output.length >= limit) break;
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

  if (/^(untitled(\s+pin)?|pin(\s*#?\s*\w+)?|pinterest(\s+pin)?(\s+idea)?|pinterest\s+visual\s+guide|not[\s_-]?given|null|undefined|n\/a|none|image|photo)$/i.test(lower)) {
    return true;
  }
  if (/^discover\s+(more\s+)?ideas/i.test(lower)) return true;
  if (/\b(inspiration|idea)\s*$/i.test(lower) && t.split(/\s+/).length <= 3) return true;

  return false;
}

export function resolveCanonicalPinTitle(pin) {
  if (!pin || typeof pin !== 'object') return 'Pinterest Pin';
  const pinId = toSafePrimitiveString(pin.pin_id || pin.id).trim();
  const meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};

  // Tier 1: Direct Title or Rich SEO Title
  const candidates = [
    pin.title,
    pin.grid_title,
    meta.seo_title,
    meta.rich_metadata?.title,
    meta.rich_metadata?.article_title,
    meta.grid_title,
    pin.seo_alt_text
  ];
  for (const cand of candidates) {
    if (cand && typeof cand === 'string') {
      const cleaned = cand
        .replace(/\s*\|\s*Pinterest\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!isSyntheticGarbageTitle(cleaned, pinId)) {
        return cleaned.slice(0, 140);
      }
    }
  }

  // Tier 2: Destination URL Slug
  const rawUrl = pin.destination_url || pin.link || meta.tracked_link || meta.utm_link || '';
  if (rawUrl && typeof rawUrl === 'string' && rawUrl.startsWith('http')) {
    try {
      const u = new URL(rawUrl);
      const segments = u.pathname
        .split('/')
        .map((s) => s.trim())
        .filter((s) => s && !/^(index|home|page|post|blog|p|pin|article|category|tag|archives|\d+)(\.[a-z0-9]+)?$/i.test(s));
      const lastSeg = segments[segments.length - 1];
      if (lastSeg) {
        const slugText = decodeURIComponent(lastSeg)
          .replace(/\.[a-z0-9]{2,5}$/i, '')
          .replace(/[-_]+/g, ' ')
          .replace(/\b\d{4,}\b/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (slugText.length >= 5 && slugText.split(' ').length >= 2 && !isSyntheticGarbageTitle(slugText, pinId)) {
          return formatTagTitleCase(slugText).slice(0, 120);
        }
      }
    } catch (_) {}
  }

  // Tier 3: Alt Text or Description First Sentence
  const descCandidates = [
    pin.alt_text,
    pin.seo_alt_text,
    meta.alt_text,
    pin.description,
    meta.description
  ];
  for (const rawDesc of descCandidates) {
    if (rawDesc && typeof rawDesc === 'string') {
      const firstClause = rawDesc
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/#\S+/g, '')
        .split(/[.!?\n|]/)[0]
        .replace(/\s+/g, ' ')
        .trim();
      if (firstClause.length >= 6 && !isSyntheticGarbageTitle(firstClause, pinId)) {
        return firstClause.slice(0, 120);
      }
    }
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
