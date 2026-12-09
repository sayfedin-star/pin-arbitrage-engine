/**
 * src/modules/pins/dossier-taxonomy.mjs
 *
 * Pure Dominant Category Tree aggregation & cross-layer Alpine-proof interest slug helper
 * (`< 160 LOC`, zero circular imports). Wave 2 may swap `slugifyInterestTaxonomyTerm`
 * to import `src/domain/interest-slug.mjs`.
 */

import { parseJsonArray } from '../../utils.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';

/**
 * Alpine/musl/C-locale-proof NFKD slugifier matching the SQL expression in
 * `loadPinMasterAndDomainSummary` (strips `´` + apostrophes pre-NFKD, lowercases post-NFKD):
 * `BTRIM(regexp_replace(LOWER(regexp_replace(normalize(translate(term, '''’‘‛ʼ`´', ''), NFKD), U&'[\0300-\036f]+', '', 'g')), '[^a-z0-9]+', '-', 'g'), '-')`
 */
export function slugifyInterestTaxonomyTerm(term) {
  return String(term || '')
    .replace(/['\u2019\u2018\u201b\u02bc`\u00b4]+/g, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]+/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeBreadcrumbArray(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    let text = '';
    if (typeof item === 'string') {
      text = decodeHtmlEntities(item).trim();
    } else if (item && typeof item === 'object') {
      text = decodeHtmlEntities(toSafePrimitiveString(item.name || item.title || item.label || item.value || '')).trim();
    }
    if (text && !/^\[object\s+object\]$/i.test(text)) out.push(text);
  }
  return out;
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Groups and ranks cached `interest_taxonomy` breadcrumb paths for a pin's `visual_annotations`,
 * falling back to `fallbackBreadcrumbs` (`seo.category_breadcrumbs`) when no cache hits exist.
 *
 * Returns `Array<{ root, path, path_text, matched_annotations, hit_count, max_search_volume }>`.
 */
export function buildDominantCategoryTrees({
  taxonomyCacheRows = null,
  visualAnnotations = [],
  fallbackBreadcrumbs = []
} = {}) {
  const rows = parseJsonArray(taxonomyCacheRows);
  const slugToAnnotation = new Map();
  for (const rawTerm of (Array.isArray(visualAnnotations) ? visualAnnotations : [])) {
    const clean = decodeHtmlEntities(toSafePrimitiveString(rawTerm)).trim();
    if (!clean) continue;
    const slug = slugifyInterestTaxonomyTerm(clean);
    if (slug && !slugToAnnotation.has(slug)) {
      slugToAnnotation.set(slug, clean);
    }
  }

  const groups = new Map();
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object') continue;
    const payload = (entry.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload))
      ? entry.payload
      : entry;
    const rawCrumbs = Array.isArray(payload.seo_breadcrumbs) && payload.seo_breadcrumbs.length > 0
      ? payload.seo_breadcrumbs
      : (Array.isArray(payload.category_tree) && payload.category_tree.length > 0
        ? payload.category_tree
        : (Array.isArray(payload.breadcrumbs) ? payload.breadcrumbs : []));
    const path = normalizeBreadcrumbArray(rawCrumbs);
    if (path.length === 0) continue;

    const pathKey = path.map((seg) => seg.toLowerCase()).join(' > ');
    const filterKey = slugifyInterestTaxonomyTerm(entry.filter_key || payload.url_name || payload.key || payload.annotation || '');
    const matchedLabel = (filterKey && slugToAnnotation.get(filterKey))
      || decodeHtmlEntities(toSafePrimitiveString(payload.annotation || payload.key || entry.filter_key || '')).trim();
    const searchVol = toNonNegInt(
      payload.internal_search_count ?? payload.search_volume ?? entry.internal_search_count ?? entry.search_volume
    );

    const existing = groups.get(pathKey);
    if (!existing) {
      groups.set(pathKey, {
        root: path[0],
        path,
        path_text: path.join(' > '),
        matchedSet: new Set(matchedLabel ? [matchedLabel] : []),
        hit_count: 1,
        max_search_volume: searchVol
      });
    } else {
      if (matchedLabel) existing.matchedSet.add(matchedLabel);
      existing.hit_count = Math.max(existing.hit_count + 1, existing.matchedSet.size);
      if (searchVol > existing.max_search_volume) {
        existing.max_search_volume = searchVol;
      }
    }
  }

  if (groups.size > 0) {
    return Array.from(groups.values())
      .map((g) => {
        const matchedAnnotations = Array.from(g.matchedSet);
        return {
          root: g.root,
          path: g.path,
          path_text: g.path_text,
          matched_annotations: matchedAnnotations,
          hit_count: matchedAnnotations.length > 0 ? matchedAnnotations.length : g.hit_count,
          max_search_volume: g.max_search_volume
        };
      })
      .sort((a, b) => {
        if (b.hit_count !== a.hit_count) return b.hit_count - a.hit_count;
        if (b.max_search_volume !== a.max_search_volume) return b.max_search_volume - a.max_search_volume;
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        return a.path_text.localeCompare(b.path_text);
      })
      .slice(0, 6);
  }

  const fbPath = normalizeBreadcrumbArray(fallbackBreadcrumbs);
  if (fbPath.length > 0) {
    return [{
      root: fbPath[0],
      path: fbPath,
      path_text: fbPath.join(' > '),
      matched_annotations: [],
      hit_count: 1,
      max_search_volume: 0
    }];
  }

  return [];
}
