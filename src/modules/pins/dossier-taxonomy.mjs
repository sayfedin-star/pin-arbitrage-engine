/**
 * src/modules/pins/dossier-taxonomy.mjs
 *
 * Pure Dominant Category Tree hierarchical branch dominance aggregation (`< 220 LOC`,
 * zero circular imports), consuming L0 taxonomy & interest slug primitives.
 */

import { parseJsonArray } from '../../utils.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function extractEntryRawCrumbs(payload) {
  if (Array.isArray(payload.seo_breadcrumb_links) && payload.seo_breadcrumb_links.length > 0) {
    return payload.seo_breadcrumb_links;
  }
  if (Array.isArray(payload.seo_breadcrumbs) && payload.seo_breadcrumbs.length > 0) {
    return payload.seo_breadcrumbs;
  }
  if (Array.isArray(payload.category_tree) && payload.category_tree.length > 0) {
    return payload.category_tree;
  }
  return Array.isArray(payload.breadcrumbs) ? payload.breadcrumbs : [];
}

/**
 * Computes true hierarchical branch dominance across cached `interest_taxonomy`
 * breadcrumb paths for a pin's `visual_annotations`:
 *  - Ignores definitively unmapped (`mapped === false`) rows
 *  - Skips Choice 1A standalone self-only crumbs and folds self-echoing terminal leaves
 *  - Rolls up shared branch prefixes cleanly while pruning redundant equal-hit ancestors
 *  - Falls back to `fallbackBreadcrumbs` (`seo.category_breadcrumbs`) when no hierarchical hits exist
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
    const slug = slugifyInterestTerm(clean);
    if (slug && !slugToAnnotation.has(slug)) {
      slugToAnnotation.set(slug, clean);
    }
  }

  const prefixGroups = new Map();
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object') continue;
    const payload = (entry.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload))
      ? entry.payload
      : entry;
    if (payload.mapped === false || entry.mapped === false) continue;

    const links = normalizeTaxonomyBreadcrumbLinks(extractEntryRawCrumbs(payload));
    let path = links.map((l) => l.name);
    if (path.length === 0) continue;

    const filterKey = slugifyInterestTerm(entry.filter_key || payload.url_name || payload.key || payload.annotation || '');
    if (filterKey && slugifyInterestTerm(path[path.length - 1]) === filterKey) {
      path = path.slice(0, -1);
    }
    if (path.length === 0) continue;

    const matchedLabel = (filterKey && slugToAnnotation.get(filterKey))
      || decodeHtmlEntities(toSafePrimitiveString(payload.annotation || payload.key || entry.filter_key || '')).trim();
    const searchVol = toNonNegInt(
      payload.internal_search_count ?? payload.search_volume ?? entry.internal_search_count ?? entry.search_volume
    );

    for (let depth = 1; depth <= path.length; depth++) {
      const subPath = path.slice(0, depth);
      const pathKey = subPath.map((seg) => seg.toLowerCase()).join(' > ');
      const existing = prefixGroups.get(pathKey);
      if (!existing) {
        prefixGroups.set(pathKey, {
          key: pathKey,
          root: subPath[0],
          path: subPath,
          path_text: subPath.join(' > '),
          matchedSet: new Set(matchedLabel ? [matchedLabel] : []),
          rawHits: 1,
          max_search_volume: searchVol
        });
      } else {
        if (matchedLabel) existing.matchedSet.add(matchedLabel);
        existing.rawHits += 1;
        if (searchVol > existing.max_search_volume) {
          existing.max_search_volume = searchVol;
        }
      }
    }
  }

  if (prefixGroups.size > 0) {
    const candidates = Array.from(prefixGroups.values()).map((g) => {
      const matchedAnnotations = Array.from(g.matchedSet);
      return {
        key: g.key,
        root: g.root,
        path: g.path,
        path_text: g.path_text,
        matched_annotations: matchedAnnotations,
        hit_count: matchedAnnotations.length > 0 ? matchedAnnotations.length : g.rawHits,
        max_search_volume: g.max_search_volume
      };
    });

    // Drop any ancestor whose strict descendant covers the exact same hit_count (prefer deepest shared specificity)
    const maximal = candidates.filter((cand) => {
      const prefix = `${cand.key} > `;
      return !candidates.some((other) => other.key.startsWith(prefix) && other.hit_count === cand.hit_count);
    });

    // Drop redundant 1-hit children when a multi-hit ancestor is already kept
    const multiHitKeys = new Set(maximal.filter((c) => c.hit_count >= 2).map((c) => c.key));
    const pruned = maximal.filter((cand) => {
      if (cand.hit_count >= 2) return true;
      for (const ancKey of multiHitKeys) {
        if (cand.key.startsWith(`${ancKey} > `)) return false;
      }
      return true;
    });

    return pruned
      .sort((a, b) => {
        if (b.hit_count !== a.hit_count) return b.hit_count - a.hit_count;
        if (b.max_search_volume !== a.max_search_volume) return b.max_search_volume - a.max_search_volume;
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        return a.path_text.localeCompare(b.path_text);
      })
      .slice(0, 6)
      .map(({ root, path, path_text, matched_annotations, hit_count, max_search_volume }) => ({
        root, path, path_text, matched_annotations, hit_count, max_search_volume
      }));
  }

  const fbPath = normalizeTaxonomyBreadcrumbLinks([], fallbackBreadcrumbs).map((l) => l.name);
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
