/**
 * src/modules/pins/annotations-intel-helpers.mjs
 *
 * Pure extraction, URL parsing, formatting, and deadline-signal helpers for
 * Pin Annotations Intelligence (`annotations-intel.mjs`).
 */

import { slugifyInterestTerm } from '../keywords/trends-service.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl } from '../../core/pinterest/pin-metrics.mjs';

function stripAsciiControlChars(str) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += str[i];
  }
  return out;
}

export const MAX_ANNOTATIONS_CAP = 15;

function safeDecodeUriSegment(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

function normalizeMetadataObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function isCleanAnnotationName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length < 2) return false;
  if (/^\[object\s+object\]$/i.test(trimmed)) return false;
  return true;
}

export function extractIdeaIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/ideas\/[^/?#]+\/(\d{4,25})(?:\/|$|\?)/i);
  return match ? match[1] : null;
}

export function extractSlugFromIdeaUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/ideas\/([^/?#]+)(?:\/|$|\?)/i);
  if (!match || !match[1] || /^\d+$/.test(match[1])) return null;
  return safeDecodeUriSegment(match[1]).toLowerCase();
}

export function slugifyAnnotationTerm(term) {
  return slugifyInterestTerm(term);
}

function parseLinkedAnnotationsSource(rawLinked) {
  const entries = [];
  if (!rawLinked) return entries;

  if (Array.isArray(rawLinked)) {
    for (const item of rawLinked) {
      if (!item || typeof item !== 'object') continue;
      const name = decodeHtmlEntities(String(item.name || item.label || item.tag || item.term || '')).trim();
      if (!isCleanAnnotationName(name)) continue;
      const url = typeof item.url === 'string' && item.url.trim() ? item.url.trim() : null;
      const rawId = item.idea_id || item.annotation_id || item.id || extractIdeaIdFromUrl(url);
      const ideaId = rawId && String(rawId).trim() !== '0' ? String(rawId).trim() : null;
      entries.push({ name, idea_id: ideaId, url });
    }
    return entries;
  }

  if (typeof rawLinked === 'object') {
    for (const [key, val] of Object.entries(rawLinked)) {
      if (typeof val === 'string') {
        const name = decodeHtmlEntities(String(key || '')).trim();
        if (!isCleanAnnotationName(name)) continue;
        const url = val.trim() || null;
        const ideaId = extractIdeaIdFromUrl(url);
        entries.push({ name, idea_id: ideaId, url });
      } else if (val && typeof val === 'object') {
        const name = decodeHtmlEntities(String(val.name || val.label || key || '')).trim();
        if (!isCleanAnnotationName(name)) continue;
        const url = typeof val.url === 'string' && val.url.trim() ? val.url.trim() : null;
        const rawId = val.idea_id || val.id || (/^\d{4,25}$/.test(key) ? key : null) || extractIdeaIdFromUrl(url);
        const ideaId = rawId && String(rawId).trim() !== '0' ? String(rawId).trim() : null;
        entries.push({ name, idea_id: ideaId, url });
      }
    }
  }

  return entries;
}

function parseRawTagList(raw) {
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
  const names = [];
  for (const item of list) {
    const rawName = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? String(item.name || item.label || item.tag || item.term || '') : '');
    const name = decodeHtmlEntities(rawName).trim();
    if (isCleanAnnotationName(name)) {
      names.push(name);
    }
  }
  return names;
}

function parseRawLinkedAnnotations(raw) {
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      return parseLinkedAnnotationsSource(JSON.parse(raw));
    } catch (_) {
      return [];
    }
  }
  return parseLinkedAnnotationsSource(raw);
}

/**
 * Extracts and deduplicates stored pin annotations from `visual_annotations`
 * and `metadata.annotations_with_links`, preserving any stored idea_id / URL.
 */
export function extractStoredPinAnnotations(pinRow, { maxItems = MAX_ANNOTATIONS_CAP } = {}) {
  const safeCap = Math.max(1, Math.min(Number(maxItems) || MAX_ANNOTATIONS_CAP, MAX_ANNOTATIONS_CAP));
  const meta = normalizeMetadataObject(pinRow?.metadata);
  const linkedFromMeta = parseRawLinkedAnnotations(meta.annotations_with_links);
  const linkedFromVisual = parseRawLinkedAnnotations(pinRow?.visual_annotations);
  const linkedFromMetaVisual = parseRawLinkedAnnotations(meta.visual_annotations);
  const linkedEntries = [...linkedFromMeta, ...linkedFromVisual, ...linkedFromMetaVisual];

  const linkedMap = new Map();
  for (const entry of linkedEntries) {
    const key = entry.name.toLowerCase();
    const existing = linkedMap.get(key);
    if (!existing) {
      linkedMap.set(key, entry);
    } else {
      linkedMap.set(key, {
        name: existing.name || entry.name,
        idea_id: existing.idea_id || entry.idea_id || null,
        url: existing.url || entry.url || null
      });
    }
  }

  const primaryNames = parseRawTagList(pinRow?.visual_annotations);
  const fallbackMetaNames = primaryNames.length === 0 ? parseRawTagList(meta.visual_annotations) : [];
  const combinedNames = [...primaryNames, ...fallbackMetaNames, ...linkedEntries.map((e) => e.name)];

  const seen = new Set();
  const deduped = [];
  for (const rawName of combinedNames) {
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const linked = linkedMap.get(key) || null;
    deduped.push({
      name: rawName,
      idea_id: linked?.idea_id || null,
      url: linked?.url || null
    });
  }

  return {
    items: deduped.slice(0, safeCap),
    totalStoredCount: deduped.length,
    capped: deduped.length > safeCap
  };
}

export function formatFeedUpdateTime(rawTime) {
  if (rawTime === null || rawTime === undefined || rawTime === '') return null;
  const str = String(rawTime).trim();
  if (!str || str.includes('1970')) return null;

  let date;
  if (/^\d{10}$/.test(str)) {
    date = new Date(Number(str) * 1000);
  } else if (/^\d{13}$/.test(str)) {
    date = new Date(Number(str));
  } else {
    date = new Date(str);
  }

  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1970) {
    return null;
  }

  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC'
  });
}

export function buildIdeasLink({ urlName, annotationId, fallbackUrl, term }) {
  const decodedUrlName = safeDecodeUriSegment(urlName);
  const cleanUrlName = decodedUrlName || extractSlugFromIdeaUrl(fallbackUrl) || slugifyAnnotationTerm(term);
  if (cleanUrlName && annotationId) {
    return `https://www.pinterest.com/ideas/${encodeURIComponent(cleanUrlName)}/${encodeURIComponent(String(annotationId).trim())}/`;
  }
  if (fallbackUrl && typeof fallbackUrl === 'string') {
    const decodedFb = stripAsciiControlChars(decodeHtmlEntities(fallbackUrl)).trim();
    const trimmed = (decodedFb && !decodedFb.includes('\\') && !/["'<>]/.test(decodedFb))
      ? sanitizeDestinationUrl(decodedFb)
      : '';
    if (trimmed) {
      const ideasMatch = trimmed.match(/^(?:https?:\/\/(?:www\.)?pinterest\.com)?\/ideas\/([^/?#]+)(?:\/(\d{4,25}))?\/?/i);
      if (ideasMatch) {
        const seg = encodeURIComponent(safeDecodeUriSegment(ideasMatch[1]));
        const idSeg = ideasMatch[2] || (annotationId ? String(annotationId).trim() : null);
        return idSeg
          ? `https://www.pinterest.com/ideas/${seg}/${encodeURIComponent(idSeg)}/`
          : `https://www.pinterest.com/ideas/${seg}/`;
      }
      if (/^https?:\/\/(?:www\.)?pinterest\.com\//i.test(trimmed)) {
        return trimmed;
      }
      if (trimmed.startsWith('/ideas/')) {
        return `https://www.pinterest.com${trimmed}`;
      }
    }
  }
  if (cleanUrlName) {
    return `https://www.pinterest.com/ideas/${encodeURIComponent(cleanUrlName)}/`;
  }
  return `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(String(term || ''))}`;
}

export async function runWithDeadlineSignal(promiseFn, signal) {
  if (signal?.aborted) {
    return { aborted: true, value: null };
  }
  return await new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true, value: null });
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve()
      .then(() => promiseFn())
      .then((value) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ aborted: Boolean(signal?.aborted), value: null });
      });
  });
}
