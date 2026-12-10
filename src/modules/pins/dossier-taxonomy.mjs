/**
 * src/modules/pins/dossier-taxonomy.mjs
 *
 * Pure Dominant Category Tree hierarchical branch dominance aggregation (`< 220 LOC`,
 * zero circular imports), consuming L0 taxonomy & interest slug primitives.
 * Enforces strict bottom-up anti-chain pruning so nested parent/child branches never stack.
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

function isStrictDescendantKey(descKey, ancKey) {
  return descKey.startsWith(`${ancKey} > `);
}

function isRelatedChainKey(aKey, bKey) {
  return aKey === bKey || isStrictDescendantKey(aKey, bKey) || isStrictDescendantKey(bKey, aKey);
}

/**
 * Computes non-stacking hierarchical branch dominance across cached `interest_taxonomy`
 * breadcrumb paths for a pin's `visual_annotations`:
 *  - Ignores definitively unmapped (`mapped === false`) rows
 *  - Skips Choice 1A standalone self-only crumbs and folds self-echoing terminal leaves
 *  - Performs bottom-up anti-chain pruning (descending depth) so no `(X, Y)` pair in the
 *    returned list ever satisfies `Y.path_text.startsWith(X.path_text + ' > ')`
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
  const annotationEntries = new Map();
  let rowIdx = 0;

  for (const entry of rows) {
    rowIdx += 1;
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
    const annKey = matchedLabel ? matchedLabel.toLowerCase() : `__row_${rowIdx}`;
    const searchVol = toNonNegInt(
      payload.internal_search_count ?? payload.search_volume ?? entry.internal_search_count ?? entry.search_volume
    );
    const deepestKey = path.map((seg) => seg.toLowerCase()).join(' > ');

    const prevAnn = annotationEntries.get(annKey);
    if (!prevAnn || path.length > prevAnn.path.length || (path.length === prevAnn.path.length && searchVol > prevAnn.searchVol)) {
      annotationEntries.set(annKey, {
        annKey,
        label: matchedLabel,
        deepestKey,
        path,
        searchVol
      });
    }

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
          annKeySet: new Set([annKey]),
          matchedSet: new Set(matchedLabel ? [matchedLabel] : []),
          max_search_volume: searchVol
        });
      } else {
        existing.annKeySet.add(annKey);
        if (matchedLabel) existing.matchedSet.add(matchedLabel);
        if (searchVol > existing.max_search_volume) {
          existing.max_search_volume = searchVol;
        }
      }
    }
  }

  if (prefixGroups.size > 0) {
    const claimedAnnotations = new Set();
    const selected = [];

    // Pass 1: Bottom-up multi-hit selection (descending depth)
    const multiHitNodes = Array.from(prefixGroups.values())
      .filter((g) => g.annKeySet.size >= 2)
      .sort((a, b) => {
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        if (b.annKeySet.size !== a.annKeySet.size) return b.annKeySet.size - a.annKeySet.size;
        if (b.max_search_volume !== a.max_search_volume) return b.max_search_volume - a.max_search_volume;
        return a.path_text.localeCompare(b.path_text);
      });

    for (const node of multiHitNodes) {
      if (selected.some((sel) => isStrictDescendantKey(sel.key, node.key))) continue;
      let unclaimedCount = 0;
      for (const ak of node.annKeySet) {
        if (!claimedAnnotations.has(ak)) unclaimedCount += 1;
      }
      if (unclaimedCount < 2) continue;
      const matchedAnnotations = Array.from(node.matchedSet);
      selected.push({
        key: node.key,
        root: node.root,
        path: node.path,
        path_text: node.path_text,
        matched_annotations: matchedAnnotations,
        hit_count: matchedAnnotations.length > 0 ? matchedAnnotations.length : node.annKeySet.size,
        max_search_volume: node.max_search_volume
      });
      for (const ak of node.annKeySet) {
        claimedAnnotations.add(ak);
      }
    }

    // Pass 2: Remaining unclaimed annotations (deepest path not ancestor/descendant of any selected node)
    const remainingAnns = Array.from(annotationEntries.values())
      .filter((a) => !claimedAnnotations.has(a.annKey))
      .sort((a, b) => {
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        if (b.searchVol !== a.searchVol) return b.searchVol - a.searchVol;
        return a.deepestKey.localeCompare(b.deepestKey);
      });

    for (const ann of remainingAnns) {
      if (selected.some((sel) => isRelatedChainKey(ann.deepestKey, sel.key))) continue;
      const group = prefixGroups.get(ann.deepestKey);
      selected.push({
        key: ann.deepestKey,
        root: ann.path[0],
        path: ann.path,
        path_text: ann.path.join(' > '),
        matched_annotations: ann.label ? [ann.label] : [],
        hit_count: 1,
        max_search_volume: group ? group.max_search_volume : ann.searchVol
      });
      claimedAnnotations.add(ann.annKey);
    }

    return selected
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
