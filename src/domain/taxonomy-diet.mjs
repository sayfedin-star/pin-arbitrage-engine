/**
 * Pure L0 Lossless Taxonomy JSONB Diet (`src/domain/taxonomy-diet.mjs`)
 *
 * Layer-0 pure leaf (imports ONLY `./interest-slug.mjs`, `./normalizers.mjs`,
 * `./wire-sanitizer.mjs`; zero upward imports, zero DB/HTTP I/O, `< 200 LOC`).
 *
 * Compresses `pinterest_interest_taxonomy` JSONB arrays (`breadcrumbs`,
 * `related_interests`, `ideas_pivots`) with ZERO array length caps and ZERO data loss:
 * - Raw-encoded strings stored in DB; wire paths HTML-decode 1x on read.
 * - Drops redundant `seo_breadcrumbs` string arrays and derivable `/ideas/<slug>/<id>/` URLs.
 */

import { slugifyInterestTerm } from './interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from './normalizers.mjs';
import { sanitizeHttpUrl } from './wire-sanitizer.mjs';

export const MAX_TAXONOMY_BREADCRUMB_DEPTH = 16;

const MAX_BREADCRUMB_DIET_ITEMS = 512;
const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const NUMERIC_ID_RE = /^[1-9]\d{0,29}$/;

function parseRawArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function cleanNumericId(raw) {
  const s = toSafePrimitiveString(raw).trim();
  if (!s) return null;
  const trimmed = s.replace(/^0+(?=\d)/, '');
  return NUMERIC_ID_RE.test(trimmed) ? trimmed : null;
}

function buildStandardAbsoluteIdeaUrl(term, id = null) {
  const segSlug = slugifyInterestTerm(term);
  if (!segSlug) return null;
  const encoded = encodeURIComponent(segSlug);
  return id
    ? `https://www.pinterest.com/ideas/${encoded}/${id}/`
    : `https://www.pinterest.com/ideas/${encoded}/`;
}

function buildStandardRelativeIdeaUrl(term, id = null) {
  const rawSlug = slugifyInterestTerm(term) || toSafePrimitiveString(term).trim().toLowerCase().replace(/\s+/g, '-');
  if (!rawSlug) return '';
  const encoded = encodeURIComponent(rawSlug);
  return id ? `/ideas/${encoded}/${id}/` : `/ideas/${encoded}/`;
}

function normalizeIdeaUrlTrailingSlash(url) {
  if (!url) return '';
  return (url.includes('?') || url.includes('#') || url.endsWith('/')) ? url : `${url}/`;
}

function resolveAbsoluteIdeaUrl(rawUrl, fallbackTerm, fallbackId) {
  const cleaned = rawUrl ? sanitizeHttpUrl(toSafePrimitiveString(rawUrl), { pinterestBase: true }) : '';
  if (cleaned && IDEAS_URL_RE.test(cleaned)) {
    return normalizeIdeaUrlTrailingSlash(cleaned);
  }
  return buildStandardAbsoluteIdeaUrl(fallbackTerm, fallbackId);
}

function extractNonStandardRelativeUrl(rawUrl, stdRelUrl) {
  const cleaned = rawUrl ? sanitizeHttpUrl(toSafePrimitiveString(rawUrl), { allowRelative: true }) : '';
  if (!cleaned) return '';
  const relCmp = normalizeIdeaUrlTrailingSlash(
    cleaned.replace(/^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.com/i, '')
  );
  if (stdRelUrl && relCmp === stdRelUrl) return '';
  return cleaned;
}

function extractIdeaIdFromUrl(cleanedUrl) {
  if (!cleanedUrl) return null;
  const pathOnly = cleanedUrl.replace(/[?#].*$/, '');
  const tail = pathOnly.split('/').filter(Boolean).pop() || '';
  return cleanNumericId(tail);
}

/**
 * Packs `seo_breadcrumb_links` / `seo_breadcrumbs` / compact `breadcrumbs` into
 * minimal `[{ name, id }]` (preserving `url` ONLY when non-standard; raw-encoded `name`).
 */
export function packCompactBreadcrumbs(rawLinks = [], rawBreadcrumbs = [], { maxDepth = null } = {}) {
  const primary = parseRawArray(rawLinks);
  const source = primary.length > 0 ? primary : parseRawArray(rawBreadcrumbs);
  const limit = (maxDepth !== null && Number.isFinite(Number(maxDepth)) && Number(maxDepth) > 0)
    ? Math.min(MAX_BREADCRUMB_DIET_ITEMS, Math.trunc(Number(maxDepth)))
    : MAX_BREADCRUMB_DIET_ITEMS;
  const out = [];
  const seen = new Set();

  for (const item of source) {
    if (out.length >= limit) break;
    let rawName = '';
    let rawUrl = '';
    let rawId = '';
    if (typeof item === 'string') {
      rawName = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      rawName = toSafePrimitiveString(item.name || item.label || item.title || item.value || '');
      rawUrl = toSafePrimitiveString(item.url || item.idea_url || item.href || item.link || '');
      rawId = toSafePrimitiveString(item.id || item.interest_id || '');
    } else {
      continue;
    }
    const name = rawName.trim();
    if (!name || /^\[object\s+object\]$/i.test(name)) continue;
    const dedupKey = decodeHtmlEntities(name).trim().toLowerCase();
    if (!dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const id = cleanNumericId(rawId);
    const stdUrl = buildStandardAbsoluteIdeaUrl(name, id);
    const resolvedUrl = resolveAbsoluteIdeaUrl(rawUrl, name, id);
    const nonStdUrl = (resolvedUrl && resolvedUrl !== stdUrl) ? resolvedUrl : '';
    out.push({ name, id, ...(nonStdUrl ? { url: nonStdUrl } : {}) });
  }
  return out;
}

/**
 * Unpacks compact or legacy breadcrumbs into `{ seo_breadcrumbs, seo_breadcrumb_links }`,
 * synthesizing canonical `https://www.pinterest.com/ideas/<slug>/<id>/` URLs deterministically.
 */
export function unpackCompactBreadcrumbs(rawLinks = [], rawBreadcrumbs = [], { decode = false, maxDepth = null } = {}) {
  const primary = parseRawArray(rawLinks);
  const source = primary.length > 0 ? primary : parseRawArray(rawBreadcrumbs);
  const limit = (maxDepth !== null && Number.isFinite(Number(maxDepth)) && Number(maxDepth) > 0)
    ? Math.min(MAX_BREADCRUMB_DIET_ITEMS, Math.trunc(Number(maxDepth)))
    : MAX_BREADCRUMB_DIET_ITEMS;
  const links = [];
  const seen = new Set();

  for (const item of source) {
    if (links.length >= limit) break;
    let rawName = '';
    let rawUrl = '';
    let rawId = '';
    if (typeof item === 'string') {
      rawName = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      rawName = toSafePrimitiveString(item.name || item.label || item.title || item.value || '');
      rawUrl = toSafePrimitiveString(item.url || item.idea_url || item.href || item.link || '');
      rawId = toSafePrimitiveString(item.id || item.interest_id || '');
    } else {
      continue;
    }
    const trimmed = rawName.trim();
    if (!trimmed || /^\[object\s+object\]$/i.test(trimmed)) continue;
    const decodedName = decodeHtmlEntities(trimmed).trim();
    if (!decodedName || /^\[object\s+object\]$/i.test(decodedName)) continue;
    const key = decodedName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const id = cleanNumericId(rawId);
    links.push({
      name: decode ? decodedName : trimmed,
      url: resolveAbsoluteIdeaUrl(rawUrl, trimmed, id),
      id
    });
  }

  return {
    seo_breadcrumbs: links.map((b) => b.name),
    seo_breadcrumb_links: links
  };
}

/**
 * Packs ALL `related_interests` items (0 truncation) into minimal `{ name, id }`
 * (+ `url` ONLY when non-standard), keeping `name` raw-encoded.
 */
export function packCompactRelatedInterests(rawItems = []) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    const rawName = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? toSafePrimitiveString(item.name || item.key || '') : '');
    const name = rawName.trim();
    if (!name) continue;
    const rawId = (item && typeof item === 'object') ? (item.id || item.origin_interest_id || '') : '';
    const id = cleanNumericId(rawId);
    const stdRelUrl = buildStandardRelativeIdeaUrl(name, id);
    const rawUrl = (item && typeof item === 'object') ? (item.url || '') : '';
    const nonStdUrl = extractNonStandardRelativeUrl(rawUrl, stdRelUrl);
    out.push({ name, id, ...(nonStdUrl ? { url: nonStdUrl } : {}) });
  }
  return out;
}

/**
 * Unpacks ALL `related_interests` items (0 truncation) into `{ name, key, id, url }`.
 */
export function unpackCompactRelatedInterests(rawItems = [], { decode = false } = {}) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    const rawName = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' ? toSafePrimitiveString(item.name || item.key || '') : '');
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    const name = decode ? decodeHtmlEntities(trimmed).trim() : trimmed;
    const rawId = (item && typeof item === 'object') ? (item.id || item.origin_interest_id || '') : '';
    const id = cleanNumericId(rawId);
    const stdRelUrl = buildStandardRelativeIdeaUrl(trimmed, id);
    const customUrl = (item && typeof item === 'object' && item.url)
      ? sanitizeHttpUrl(toSafePrimitiveString(item.url), { allowRelative: true })
      : '';
    out.push({
      name,
      key: name,
      id: id || '',
      url: customUrl || stdRelUrl
    });
  }
  return out;
}

/**
 * Packs ALL `ideas_pivots` items (0 truncation) into minimal `{ label, id }`
 * (+ `full_name` ONLY when `!== label`, + `url` ONLY when non-standard), raw-encoded.
 */
export function packCompactIdeasPivots(rawItems = []) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    if (typeof item === 'string') {
      const label = item.trim();
      if (label) out.push({ label, id: null });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawLabel = toSafePrimitiveString(item.label ?? item.pivot_display_text ?? '').trim();
    const rawFull = toSafePrimitiveString(item.full_name ?? item.pivot_full_name ?? '').trim();
    const label = rawLabel || rawFull;
    if (!label) continue;
    const rawUrl = toSafePrimitiveString(item.url ?? item.pivot_url ?? '').trim();
    const cleanedUrl = rawUrl ? sanitizeHttpUrl(rawUrl, { allowRelative: true }) : '';
    const id = cleanNumericId(item.id) || extractIdeaIdFromUrl(cleanedUrl);
    const termForSlug = rawFull || label;
    const stdRelUrl = buildStandardRelativeIdeaUrl(termForSlug, id);
    const nonStdUrl = extractNonStandardRelativeUrl(cleanedUrl, stdRelUrl);
    out.push({
      label,
      id,
      ...(rawFull && rawFull !== label ? { full_name: rawFull } : {}),
      ...(nonStdUrl ? { url: nonStdUrl } : {})
    });
  }
  return out;
}

/**
 * Unpacks ALL `ideas_pivots` items (0 truncation) into `{ label, full_name, url, id }`.
 */
export function unpackCompactIdeasPivots(rawItems = [], { decode = false } = {}) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    if (typeof item === 'string') {
      const val = decode ? decodeHtmlEntities(item).trim() : item.trim();
      if (!val) continue;
      out.push({ label: val, full_name: val, url: buildStandardRelativeIdeaUrl(item, null), id: '' });
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawLabel = toSafePrimitiveString(item.label ?? item.pivot_display_text ?? '').trim();
    const rawFull = toSafePrimitiveString(item.full_name ?? item.pivot_full_name ?? '').trim();
    const effFullRaw = rawFull || rawLabel;
    const effLabelRaw = rawLabel || effFullRaw;
    if (!effLabelRaw) continue;
    const label = decode ? decodeHtmlEntities(effLabelRaw).trim() : effLabelRaw;
    const fullName = decode ? decodeHtmlEntities(effFullRaw).trim() : effFullRaw;
    const rawUrl = toSafePrimitiveString(item.url ?? item.pivot_url ?? '').trim();
    const cleanedUrl = rawUrl ? sanitizeHttpUrl(rawUrl, { allowRelative: true }) : '';
    const id = cleanNumericId(item.id) || extractIdeaIdFromUrl(cleanedUrl);
    const stdRelUrl = buildStandardRelativeIdeaUrl(effFullRaw, id);
    out.push({
      label,
      full_name: fullName,
      url: cleanedUrl || stdRelUrl,
      id: id || ''
    });
  }
  return out;
}
