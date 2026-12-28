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
const PINTEREST_ORIGIN_PREFIX_RE = /^https:\/\/(?:[a-z0-9-]+\.)*pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})(?=\/)/i;
const IDEAS_PATH_ID_RE = /^\/ideas\/[^/]+\/([1-9]\d{0,29})\/?$/i;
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
  if (!cleanedUrl || typeof cleanedUrl !== 'string') return null;
  const pathOnly = cleanedUrl.replace(PINTEREST_ORIGIN_PREFIX_RE, '').replace(/[?#].*$/, '');
  const match = IDEAS_PATH_ID_RE.exec(pathOnly);
  return match ? cleanNumericId(match[1]) : null;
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
 * Packs ALL `related_interests` items (0 truncation) into canonical positional tuples:
 * `[name]` | `[name, id]` | `[name, id || null, nonStdUrl]` (keeping `name` raw-encoded).
 * Accepts strings, raw/legacy objects, or already-packed tuples idempotently.
 */
export function packCompactRelatedInterests(rawItems = []) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    let rawName = '';
    let id = null;
    let rawUrl = '';
    if (typeof item === 'string') {
      rawName = item;
    } else if (Array.isArray(item)) {
      rawName = toSafePrimitiveString(item[0]);
      id = cleanNumericId(item[1]);
      rawUrl = item.length >= 3 ? toSafePrimitiveString(item[2]) : '';
    } else if (item && typeof item === 'object') {
      rawName = toSafePrimitiveString(item.name || item.key || '');
      id = cleanNumericId(item.id) || cleanNumericId(item.origin_interest_id);
      rawUrl = toSafePrimitiveString(item.url || '');
    } else {
      continue;
    }
    const name = rawName.trim();
    if (!name) continue;
    const stdRelUrl = buildStandardRelativeIdeaUrl(name, id);
    const nonStdUrl = extractNonStandardRelativeUrl(rawUrl, stdRelUrl);
    if (nonStdUrl) {
      out.push([name, id, nonStdUrl]);
    } else if (id) {
      out.push([name, id]);
    } else {
      out.push([name]);
    }
  }
  return out;
}

/**
 * Unpacks ALL `related_interests` items (0 truncation) from positional tuples,
 * strings, or legacy objects into `{ name, key, id, url }` idempotently.
 */
export function unpackCompactRelatedInterests(rawItems = [], { decode = false } = {}) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    let rawName = '';
    let id = null;
    let rawUrl = '';
    if (typeof item === 'string') {
      rawName = item;
    } else if (Array.isArray(item)) {
      rawName = toSafePrimitiveString(item[0]);
      id = cleanNumericId(item[1]);
      rawUrl = item.length >= 3 ? toSafePrimitiveString(item[2]) : '';
    } else if (item && typeof item === 'object') {
      rawName = toSafePrimitiveString(item.name || item.key || '');
      id = cleanNumericId(item.id) || cleanNumericId(item.origin_interest_id);
      rawUrl = toSafePrimitiveString(item.url || '');
    } else {
      continue;
    }
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    const name = decode ? decodeHtmlEntities(trimmed).trim() : trimmed;
    if (!name) continue;
    const stdRelUrl = buildStandardRelativeIdeaUrl(trimmed, id);
    const customUrl = rawUrl.trim() ? sanitizeHttpUrl(rawUrl, { allowRelative: true }) : '';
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
 * Packs ALL `ideas_pivots` items (0 truncation) into canonical positional tuples:
 * `[label]` | `[label, id]` | `[label, id || null, fullName]` |
 * `[label, id || null, fullNameOrNull, nonStdUrl]` (keeping text raw-encoded).
 * Accepts strings, raw/legacy objects, or already-packed tuples idempotently.
 */
export function packCompactIdeasPivots(rawItems = []) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    if (typeof item === 'string') {
      const label = item.trim();
      if (label) out.push([label]);
      continue;
    }
    let rawLabel = '';
    let rawFull = '';
    let rawUrl = '';
    let explicitId = null;
    if (Array.isArray(item)) {
      rawLabel = toSafePrimitiveString(item[0]).trim();
      explicitId = cleanNumericId(item[1]);
      rawFull = item.length >= 3 ? toSafePrimitiveString(item[2]).trim() : '';
      rawUrl = item.length >= 4 ? toSafePrimitiveString(item[3]).trim() : '';
    } else if (item && typeof item === 'object') {
      rawLabel = toSafePrimitiveString(item.label ?? item.pivot_display_text ?? '').trim();
      rawFull = toSafePrimitiveString(item.full_name ?? item.pivot_full_name ?? '').trim();
      rawUrl = toSafePrimitiveString(item.url ?? item.pivot_url ?? '').trim();
      explicitId = cleanNumericId(item.id);
    } else {
      continue;
    }
    const label = rawLabel || rawFull;
    if (!label) continue;
    const distinctFull = (rawFull && rawFull !== label) ? rawFull : null;
    const cleanedUrl = rawUrl ? sanitizeHttpUrl(rawUrl, { allowRelative: true }) : '';
    const id = explicitId || extractIdeaIdFromUrl(cleanedUrl);
    const termForSlug = distinctFull || label;
    const stdRelUrl = buildStandardRelativeIdeaUrl(termForSlug, id);
    const nonStdUrl = extractNonStandardRelativeUrl(cleanedUrl, stdRelUrl);
    if (nonStdUrl) {
      out.push([label, id, distinctFull, nonStdUrl]);
    } else if (distinctFull) {
      out.push([label, id, distinctFull]);
    } else if (id) {
      out.push([label, id]);
    } else {
      out.push([label]);
    }
  }
  return out;
}

/**
 * Unpacks ALL `ideas_pivots` items (0 truncation) from positional tuples,
 * strings, or legacy objects into `{ label, full_name, url, id }` idempotently.
 */
export function unpackCompactIdeasPivots(rawItems = [], { decode = false } = {}) {
  const out = [];
  for (const item of parseRawArray(rawItems)) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const val = decode ? decodeHtmlEntities(trimmed).trim() : trimmed;
      if (!val) continue;
      out.push({ label: val, full_name: val, url: buildStandardRelativeIdeaUrl(trimmed, null), id: '' });
      continue;
    }
    let rawLabel = '';
    let rawFull = '';
    let rawUrl = '';
    let explicitId = null;
    if (Array.isArray(item)) {
      rawLabel = toSafePrimitiveString(item[0]).trim();
      explicitId = cleanNumericId(item[1]);
      rawFull = item.length >= 3 ? toSafePrimitiveString(item[2]).trim() : '';
      rawUrl = item.length >= 4 ? toSafePrimitiveString(item[3]).trim() : '';
    } else if (item && typeof item === 'object') {
      rawLabel = toSafePrimitiveString(item.label ?? item.pivot_display_text ?? '').trim();
      rawFull = toSafePrimitiveString(item.full_name ?? item.pivot_full_name ?? '').trim();
      rawUrl = toSafePrimitiveString(item.url ?? item.pivot_url ?? '').trim();
      explicitId = cleanNumericId(item.id);
    } else {
      continue;
    }
    const effFullRaw = rawFull || rawLabel;
    const effLabelRaw = rawLabel || effFullRaw;
    if (!effLabelRaw) continue;
    const label = decode ? decodeHtmlEntities(effLabelRaw).trim() : effLabelRaw;
    const fullName = decode ? decodeHtmlEntities(effFullRaw).trim() : effFullRaw;
    if (!label) continue;
    const cleanedUrl = rawUrl ? sanitizeHttpUrl(rawUrl, { allowRelative: true }) : '';
    const id = explicitId || extractIdeaIdFromUrl(cleanedUrl);
    const stdRelUrl = buildStandardRelativeIdeaUrl(effFullRaw, id);
    out.push({
      label,
      full_name: fullName || label,
      url: cleanedUrl || stdRelUrl,
      id: id || ''
    });
  }
  return out;
}
