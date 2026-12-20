/**
 * src/core/pinterest/pin-formatter-annotations.mjs
 *
 * Pure HTML-Decoded Text Cleaning & Visual Annotation Extraction Helpers.
 */

import { normalizePinterestInterestId } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { safeString } from './pin-metrics.mjs';

const MAX_CANONICAL_ANNOTATIONS = 9;

/**
 * Normalizes any text-like value, decodes HTML entities in a single pass,
 * and strips control characters / outer whitespace.
 */
export function cleanDecodedText(val) {
  const raw = safeString(val);
  if (!raw) return '';
  return safeString(decodeHtmlEntities(raw));
}

export function isCleanAnnotationName(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (trimmed.length < 2) return false;
  if (/^\[object\s+object\]$/i.test(trimmed) || /^object\s+object$/i.test(trimmed)) return false;
  if (/^not[\s_-]?given$/i.test(trimmed)) return false;
  return true;
}

/**
 * Returns true if a RelatedModulesResource entry is a non-pin wrapper/container entity.
 */
export function isContainer(e) {
  return Boolean(
    !e || typeof e !== 'object' || e.container_type != null ||
    e.story_type === 'related_modules_header' || e.story_type === 'BUBBLE_ONE_COL' ||
    e.story_type === 'explore_article' || e.story_type === 'guide' ||
    e.type === 'story' || e.type === 'explorearticle' || e.type === 'guide'
  );
}

/**
 * Extracts a numeric Pinterest `/ideas/<slug>/<id>` annotation identifier from a URL.
 */
export function extractIdeaIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/ideas\/[^/?#]+\/(\d{4,25})(?:\/|$|\?)/i);
  return match ? normalizePinterestInterestId(match[1]) : null;
}

/**
 * Extracts deduplicated visual annotations prioritizing linked annotations
 * (`pin_join.annotations_with_links`) over flat `visual_annotation` tags.
 * Decodes HTML entities on tag names and URLs before URL sanitization.
 */
export function extractAnnotations(pin) {
  const linkedSources = [
    pin?.pin_join?.annotations_with_links,
    pin?.pinJoin?.annotations_with_links,
    pin?.pin_join?.annotationsWithLinks,
    pin?.pinJoin?.annotationsWithLinks,
    pin?.pin_join?.annotationsWithLinksArray,
    pin?.pinJoin?.annotationsWithLinksArray,
    pin?.pin_join?.annotations_with_links_array,
    pin?.pinJoin?.annotations_with_links_array,
    pin?.annotations_with_links,
    pin?.annotationsWithLinks,
    pin?.annotationsWithLinksArray
  ];
  const visual =
    pin?.pin_join?.visual_annotation ||
    pin?.visual_annotation ||
    pin?.pinJoin?.visualAnnotation ||
    pin?.visualAnnotation ||
    [];

  const annotationsMap = new Map();
  let hasLinkedAnnotations = false;

  const upsertAnnotation = (rawName, rawUrl = null, rawIdeaId = null, fromLinked = false) => {
    if (typeof rawName !== 'string') return;
    const decodedName = decodeHtmlEntities(rawName).trim();
    if (!isCleanAnnotationName(decodedName)) return;
    const lower = decodedName.toLowerCase();
    const cleanUrl = (typeof rawUrl === 'string' && rawUrl.trim())
      ? (sanitizeHttpUrl(rawUrl, { allowRelative: true }) || null)
      : null;
    const extractedIdeaId = normalizePinterestInterestId(rawIdeaId)
      || (cleanUrl ? normalizePinterestInterestId(cleanUrl.match(/\/ideas\/[^/]+\/(\d+)/)?.[1]) : null);

    if (fromLinked) hasLinkedAnnotations = true;

    const existing = annotationsMap.get(lower);
    if (!existing) {
      annotationsMap.set(lower, { name: decodedName, idea_id: extractedIdeaId, url: cleanUrl });
    } else {
      if (!existing.idea_id && extractedIdeaId) existing.idea_id = extractedIdeaId;
      if (!existing.url && cleanUrl) existing.url = cleanUrl;
    }
  };

  const ingestLinkedSource = (source) => {
    if (!source) return;
    if (Array.isArray(source)) {
      for (const item of source) {
        if (!item) continue;
        if (typeof item === 'string') {
          upsertAnnotation(item, null, null, true);
        } else if (typeof item === 'object') {
          const candidateName = item.name ?? item.key ?? item.label ?? item.title ?? '';
          const candidateUrl = item.url ?? item.link ?? null;
          const candidateIdeaId = item.idea_id ?? item.ideaId ?? item.id ?? null;
          upsertAnnotation(typeof candidateName === 'string' ? candidateName : '', candidateUrl, candidateIdeaId, true);
        }
      }
      return;
    }
    if (typeof source === 'object') {
      for (const [entryKey, item] of Object.entries(source)) {
        if (entryKey === '__proto__' || entryKey === 'constructor' || entryKey === 'prototype') continue;
        if (!item) continue;
        if (typeof item === 'string') {
          const valStr = item.trim();
          const keyIsUrl = /^(\/|https?:\/\/)/i.test(entryKey);
          const valIsUrl = /^(\/|https?:\/\/)/i.test(valStr);
          if (valIsUrl && !keyIsUrl && !/^\d+$/.test(entryKey.trim())) {
            upsertAnnotation(entryKey, valStr, null, true);
          } else if (!valIsUrl) {
            upsertAnnotation(valStr, keyIsUrl ? entryKey : null, null, true);
          }
        } else if (typeof item === 'object') {
          const fallbackName = (!/^\d+$/.test(entryKey.trim()) && !/^(\/|https?:\/\/)/i.test(entryKey.trim())) ? entryKey : '';
          const candidateName = item.name ?? item.key ?? item.label ?? item.title ?? fallbackName;
          const candidateUrl = item.url ?? item.link ?? null;
          const candidateIdeaId = normalizePinterestInterestId(item.idea_id ?? item.ideaId ?? item.id)
            || normalizePinterestInterestId(entryKey);
          upsertAnnotation(typeof candidateName === 'string' ? candidateName : '', candidateUrl, candidateIdeaId, true);
        }
      }
    }
  };

  for (const src of linkedSources) {
    ingestLinkedSource(src);
  }

  for (const name of Array.isArray(visual) ? visual : []) {
    if (typeof name === 'string') {
      upsertAnnotation(name, null, null, false);
    }
  }

  if (annotationsMap.size === 0 && Array.isArray(pin?.annotations)) {
    for (const item of pin.annotations) {
      if (typeof item === 'string') {
        upsertAnnotation(item, null, null, false);
      } else if (item && typeof item === 'object' && typeof item.name === 'string') {
        upsertAnnotation(item.name, item.url || null, item.idea_id || item.ideaId || null, Boolean(item.url || item.idea_id));
      }
    }
  }

  const annotations = Array.from(annotationsMap.values()).slice(0, MAX_CANONICAL_ANNOTATIONS);
  const annotationsWithLinks = annotations.filter((a) => Boolean(a.url || a.idea_id));

  return { annotations, annotationsWithLinks, hasLinkedAnnotations };
}
