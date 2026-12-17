/**
 * src/modules/pins/dossier-taxonomy.mjs
 *
 * Pure Dominant Category Tree hierarchical branch dominance aggregation (`< 220 LOC`,
 * zero circular imports), consuming L0 taxonomy & interest slug primitives.
 * Enforces strict bottom-up anti-chain pruning so nested parent/child branches never stack.
 */

import { parseJsonArray } from '../../utils.mjs';
import { isCleanAnnotationName } from '../../core/pinterest/pin-formatter-annotations.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { MAX_VISUAL_ANNOTATION_TAGS, formatTagTitleCase } from '../../domain/pin-intelligence-titles.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { normalizeTaxonomyBreadcrumbLinks } from '../../domain/taxonomy-tree.mjs';

const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const NUMERIC_ID_RE = /^[1-9]\d{0,29}$/;

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function resolveHonestSearchVolume(payload, entry) {
  const raw = payload.internal_search_count !== undefined
    ? payload.internal_search_count
    : (payload.search_volume !== undefined
      ? payload.search_volume
      : (entry.internal_search_count !== undefined ? entry.internal_search_count : entry.search_volume));
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  const rounded = Math.round(n);
  if (rounded > 0) return rounded;
  return (payload.has_explicit_volume === true || entry.has_explicit_volume === true) ? 0 : null;
}

function resolvePinCategoryIdeaUrl(payload, linkedItem, slug, interestId) {
  for (const cand of [payload?.canonical_url, payload?.idea_url, payload?.url, linkedItem?.url]) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    const safe = sanitizeHttpUrl(cand.trim(), { pinterestBase: true });
    if (safe && IDEAS_URL_RE.test(safe)) {
      return (safe.includes('?') || safe.includes('#') || safe.endsWith('/')) ? safe : `${safe}/`;
    }
  }
  const urlSlug = slugifyInterestTerm(payload?.url_name || '') || slug;
  if (!urlSlug) return null;
  const cleanId = (interestId && NUMERIC_ID_RE.test(interestId))
    ? interestId
    : (linkedItem?.idea_id && NUMERIC_ID_RE.test(String(linkedItem.idea_id)) ? String(linkedItem.idea_id) : null);
  return cleanId
    ? `https://www.pinterest.com/ideas/${urlSlug}/${cleanId}/`
    : `https://www.pinterest.com/ideas/${urlSlug}/`;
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

/**
 * Builds canonical `dossier.seo.pin_category_rows` for single-pin category bubbles:
 * `{ term, recurrence_count, taxonomy_status ('mapped'|'unmapped'|'pending'), search_volume, breadcrumbs, idea_url }`.
 * Mapped terms with null search_volume strictly emit `taxonomy_status: 'mapped'` (never `'pending'`).
 */
export function buildPinCategoryRows({
  taxonomyCacheRows = null,
  visualAnnotations = [],
  detailedAnnotations = []
} = {}) {
  const cacheRows = parseJsonArray(taxonomyCacheRows);
  const cacheBySlug = new Map();
  for (const entry of cacheRows) {
    if (!entry || typeof entry !== 'object') continue;
    const payload = (entry.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload))
      ? entry.payload
      : entry;
    const slug = slugifyInterestTerm(entry.filter_key || payload.url_name || payload.key || payload.annotation || '');
    if (slug && !cacheBySlug.has(slug)) {
      cacheBySlug.set(slug, { entry, payload });
    }
  }

  const linkedByLower = new Map();
  for (const item of (Array.isArray(detailedAnnotations) ? detailedAnnotations : [])) {
    if (!item || typeof item !== 'object') continue;
    const name = decodeHtmlEntities(toSafePrimitiveString(item.name || '')).trim();
    if (name && !linkedByLower.has(name.toLowerCase())) {
      linkedByLower.set(name.toLowerCase(), item);
    }
  }

  const rows = [];
  const seenSlugs = new Set();
  const buildRow = (term, slug, cached) => {
    const linked = linkedByLower.get(term.toLowerCase()) || null;
    if (!cached) {
      return {
        term,
        recurrence_count: 1,
        taxonomy_status: 'pending',
        search_volume: null,
        breadcrumbs: [],
        idea_url: linked?.url ? resolvePinCategoryIdeaUrl(null, linked, slug, null) : null
      };
    }
    const { entry, payload } = cached;
    const rawStatus = toSafePrimitiveString(payload.taxonomy_status ?? entry.taxonomy_status ?? '').trim().toLowerCase();
    const isExplicitUnmapped = payload.mapped === false || entry.mapped === false || rawStatus === 'unmapped' || rawStatus === 'not_found';
    const links = normalizeTaxonomyBreadcrumbLinks(extractEntryRawCrumbs(payload));
    let breadcrumbs = links.map((l) => l.name);
    if (breadcrumbs.length > 0 && slug && slugifyInterestTerm(breadcrumbs[breadcrumbs.length - 1]) === slug) {
      breadcrumbs = breadcrumbs.slice(0, -1);
    }
    const rawId = toSafePrimitiveString(payload.id || payload.interest_id || entry.interest_id || '').trim();
    const interestId = rawId && rawId !== '0' ? rawId : null;
    const searchVolume = resolveHonestSearchVolume(payload, entry);
    const hasMappedSignal = Boolean(
      payload.mapped === true ||
      entry.mapped === true ||
      payload.has_taxonomy === true ||
      rawStatus === 'mapped' ||
      breadcrumbs.length > 0 ||
      interestId ||
      searchVolume !== null ||
      (typeof payload.canonical_url === 'string' && IDEAS_URL_RE.test(payload.canonical_url)) ||
      (typeof payload.url_name === 'string' && payload.url_name.trim().length > 0)
    );
    const taxonomyStatus = isExplicitUnmapped ? 'unmapped' : (hasMappedSignal ? 'mapped' : 'unmapped');
    const ideaUrl = taxonomyStatus === 'mapped'
      ? resolvePinCategoryIdeaUrl(payload, linked, slug, interestId)
      : null;
    return {
      term,
      recurrence_count: 1,
      taxonomy_status: taxonomyStatus,
      search_volume: searchVolume,
      breadcrumbs,
      idea_url: ideaUrl
    };
  };

  for (const rawTerm of (Array.isArray(visualAnnotations) ? visualAnnotations : [])) {
    if (rows.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
    const term = decodeHtmlEntities(toSafePrimitiveString(rawTerm)).trim();
    if (!term || !isCleanAnnotationName(term)) continue;
    const slug = slugifyInterestTerm(term) || term.toLowerCase();
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    rows.push(buildRow(term, slug, cacheBySlug.get(slug) || null));
  }

  for (const [slug, cached] of cacheBySlug.entries()) {
    if (rows.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
    if (seenSlugs.has(slug)) continue;
    const term = decodeHtmlEntities(toSafePrimitiveString(
      cached.payload.annotation || cached.payload.key || cached.payload.name || cached.entry.filter_key || ''
    )).trim();
    if (!term || !isCleanAnnotationName(term)) continue;
    seenSlugs.add(slug);
    rows.push(buildRow(term, slug, cached));
  }

  return rows.slice(0, MAX_VISUAL_ANNOTATION_TAGS);
}

export function computePinTaxonomySummaryStats(pinCategoryRows = []) {
  const rows = Array.isArray(pinCategoryRows) ? pinCategoryRows : [];
  let totalSearchVolume = 0;
  let resolvedCount = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    if (r.taxonomy_status === 'mapped') resolvedCount += 1;
    const vol = Number(r.search_volume);
    if (Number.isFinite(vol) && vol > 0) totalSearchVolume += Math.round(vol);
  }
  return { total_search_volume: totalSearchVolume, resolved_count: resolvedCount };
}

function extractNormalizedTagMap(rawAnnotations) {
  const map = new Map();
  for (const item of parseJsonArray(rawAnnotations)) {
    const raw = typeof item === 'string'
      ? item
      : toSafePrimitiveString(item?.name || item?.label || item?.tag || item?.term || '');
    const clean = decodeHtmlEntities(toSafePrimitiveString(raw)).trim();
    if (!clean || !isCleanAnnotationName(clean)) continue;
    const slug = slugifyInterestTerm(clean);
    if (slug && !map.has(slug)) map.set(slug, formatTagTitleCase(clean) || clean);
  }
  return map;
}

/**
 * Mines inline Winning Tag Pairs & Triplets (`support >= 2` pins) across the pin's
 * `<= 9` canonical visual annotations and co-occurring workspace pins.
 */
export function buildPinTagCooccurrencePairsAndTriplets({
  pinId = '',
  visualAnnotations = [],
  siblingTagRows = null
} = {}) {
  const baseTags = [];
  const baseBySlug = new Map();
  for (const rawTerm of (Array.isArray(visualAnnotations) ? visualAnnotations : [])) {
    if (baseTags.length >= MAX_VISUAL_ANNOTATION_TAGS) break;
    const clean = decodeHtmlEntities(toSafePrimitiveString(rawTerm)).trim();
    if (!clean || !isCleanAnnotationName(clean)) continue;
    const slug = slugifyInterestTerm(clean);
    if (!slug || baseBySlug.has(slug)) continue;
    const label = formatTagTitleCase(clean) || clean;
    baseBySlug.set(slug, label);
    baseTags.push({ slug, label });
  }
  if (baseTags.length < 2) return { winning_tag_pairs: [], winning_tag_triplets: [] };

  const pairCounts = new Map();
  const tripletCounts = new Map();
  const seenPins = new Set();
  const bumpSet = (pinKey, slugSet) => {
    const cleanPin = String(pinKey || '').trim();
    if (!cleanPin || seenPins.has(cleanPin)) return;
    seenPins.add(cleanPin);
    const present = baseTags.filter((t) => slugSet.has(t.slug));
    if (present.length < 2) return;
    for (let i = 0; i < present.length; i += 1) {
      for (let j = i + 1; j < present.length; j += 1) {
        const a = present[i];
        const b = present[j];
        const key = a.slug < b.slug ? `${a.slug}||${b.slug}` : `${b.slug}||${a.slug}`;
        const prev = pairCounts.get(key) || {
          tags: a.slug < b.slug ? [a.label, b.label] : [b.label, a.label],
          slugs: a.slug < b.slug ? [a.slug, b.slug] : [b.slug, a.slug],
          support: 0
        };
        prev.support += 1;
        pairCounts.set(key, prev);
        for (let k = j + 1; k < present.length; k += 1) {
          const c = present[k];
          const sorted = [a, b, c].sort((x, y) => x.slug.localeCompare(y.slug));
          const tKey = `${sorted[0].slug}||${sorted[1].slug}||${sorted[2].slug}`;
          const tPrev = tripletCounts.get(tKey) || {
            tags: sorted.map((x) => x.label),
            slugs: sorted.map((x) => x.slug),
            support: 0
          };
          tPrev.support += 1;
          tripletCounts.set(tKey, tPrev);
        }
      }
    }
  };

  bumpSet(pinId || '__self__', new Set(baseTags.map((t) => t.slug)));
  for (const sib of parseJsonArray(siblingTagRows)) {
    if (!sib || typeof sib !== 'object') continue;
    const sibId = toSafePrimitiveString(sib.pin_id || '').trim();
    if (!sibId || (pinId && sibId === String(pinId).trim())) continue;
    const tagMap = extractNormalizedTagMap(sib.visual_annotations);
    if (tagMap.size > 0) bumpSet(sibId, new Set(tagMap.keys()));
  }

  const winning_tag_pairs = Array.from(pairCounts.values())
    .filter((p) => p.support >= 2)
    .sort((a, b) => (b.support - a.support) || a.tags[0].localeCompare(b.tags[0]) || a.tags[1].localeCompare(b.tags[1]))
    .slice(0, 12);
  const winning_tag_triplets = Array.from(tripletCounts.values())
    .filter((t) => t.support >= 2)
    .sort((a, b) => (b.support - a.support) || a.tags[0].localeCompare(b.tags[0]))
    .slice(0, 8);
  return { winning_tag_pairs, winning_tag_triplets };
}
