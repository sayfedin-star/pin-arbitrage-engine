/**
 * Pure L0 Taxonomy Tree Engine (`src/domain/taxonomy-tree.mjs`)
 *
 * Layer-0 pure leaf (imports ONLY `./interest-slug.mjs`, `./normalizers.mjs`,
 * `./wire-sanitizer.mjs`; zero upward imports, zero DB/HTTP I/O, `< 280 LOC`).
 */

import { slugifyInterestTerm } from './interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from './normalizers.mjs';
import { sanitizeHttpUrl } from './wire-sanitizer.mjs';

export const STANDALONE_TREE_KEY = '__standalone__';

const IDEAS_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?pinterest\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})\/ideas\//i;
const NUMERIC_ID_RE = /^[1-9]\d{0,29}$/;
const round1 = (n) => Math.round(n * 10) / 10;

function parseRawList(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p : []; } catch (_) { return []; }
  }
  return [];
}

function buildIdeaUrl(rawUrl, fallbackName, fallbackId) {
  const cleaned = rawUrl ? sanitizeHttpUrl(toSafePrimitiveString(rawUrl), { pinterestBase: true }) : '';
  if (cleaned && IDEAS_URL_RE.test(cleaned)) {
    return (cleaned.includes('?') || cleaned.includes('#') || cleaned.endsWith('/')) ? cleaned : `${cleaned}/`;
  }
  const segSlug = slugifyInterestTerm(fallbackName);
  if (!segSlug) return null;
  return (fallbackId && NUMERIC_ID_RE.test(fallbackId))
    ? `https://www.pinterest.com/ideas/${segSlug}/${fallbackId}/`
    : `https://www.pinterest.com/ideas/${segSlug}/`;
}

function parseBreadcrumbArray(items) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    let rawName = '';
    let rawUrl = '';
    let rawId = '';
    if (typeof item === 'string') rawName = item;
    else if (item && typeof item === 'object' && !Array.isArray(item)) {
      rawName = toSafePrimitiveString(item.name || item.label || item.title || item.value || '');
      rawUrl = toSafePrimitiveString(item.url || item.idea_url || item.href || item.link || '');
      rawId = toSafePrimitiveString(item.id || item.interest_id || '').trim();
    } else continue;
    const name = decodeHtmlEntities(rawName).trim();
    if (!name || /^\[object\s+object\]$/i.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const id = rawId && rawId !== '0' ? rawId : null;
    out.push({ name, url: buildIdeaUrl(rawUrl, name, id), id });
  }
  return out;
}

export function normalizeTaxonomyBreadcrumbLinks(rawLinks = [], rawBreadcrumbs = []) {
  const primary = parseBreadcrumbArray(parseRawList(rawLinks));
  return primary.length > 0 ? primary : parseBreadcrumbArray(parseRawList(rawBreadcrumbs));
}

export function classifyInterestHierarchy({
  slug = '', label = '', interestId = null, canonicalUrl = null, mapped = false, links = []
} = {}) {
  const cleanLinks = Array.isArray(links) ? links.filter((l) => l && typeof l.name === 'string' && l.name.trim()) : [];
  const termSlug = slugifyInterestTerm(slug || label);
  const hasSelfLeaf = cleanLinks.length > 0 && termSlug !== '' && slugifyInterestTerm(cleanLinks[cleanLinks.length - 1].name) === termSlug;
  const parentLinks = hasSelfLeaf ? cleanLinks.slice(0, -1) : cleanLinks;
  const rawId = toSafePrimitiveString(interestId || '').trim();
  const cleanId = rawId && rawId !== '0' ? rawId : null;
  const rawCanonical = canonicalUrl ? sanitizeHttpUrl(toSafePrimitiveString(canonicalUrl), { pinterestBase: true }) : '';
  const cleanCanonical = (rawCanonical && IDEAS_URL_RE.test(rawCanonical)) ? rawCanonical : null;

  if ((mapped || Boolean(cleanId) || Boolean(cleanCanonical)) && parentLinks.length === 0) {
    const standaloneUrl = cleanCanonical || (termSlug && cleanId && NUMERIC_ID_RE.test(cleanId)
      ? `https://www.pinterest.com/ideas/${termSlug}/${cleanId}/`
      : (termSlug ? `https://www.pinterest.com/ideas/${termSlug}/` : null));
    return { is_standalone: true, category_tree: '', category_tree_links: [], parent_branch: '', display_links: [], standalone_url: standaloneUrl };
  }
  if (parentLinks.length >= 1) {
    return {
      is_standalone: false,
      category_tree: cleanLinks.map((l) => l.name).join(' > '),
      category_tree_links: cleanLinks,
      parent_branch: parentLinks.map((l) => l.name).join(' > '),
      display_links: parentLinks.map((l, idx) => ({ ...l, branch_path: parentLinks.slice(0, idx + 1).map((p) => p.name).join(' > ') })),
      standalone_url: null
    };
  }
  return { is_standalone: false, category_tree: '', category_tree_links: [], parent_branch: '', display_links: [], standalone_url: null };
}

export function matchesTaxonomyBranch(rowTree = '', filterTree = '', { isStandalone = false } = {}) {
  const cleanFilter = decodeHtmlEntities(toSafePrimitiveString(filterTree)).trim();
  if (!cleanFilter) return true;
  if (cleanFilter.toLowerCase() === STANDALONE_TREE_KEY) return Boolean(isStandalone);
  if (isStandalone) return false;
  const fSegs = cleanFilter.split(/\s*>\s*/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (fSegs.length === 0) return true;
  const cleanRow = decodeHtmlEntities(toSafePrimitiveString(rowTree)).trim();
  if (!cleanRow) return false;
  const rSegs = cleanRow.split(/\s*>\s*/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (rSegs.length === 0) return false;
  return rSegs.length >= fSegs.length && fSegs.every((seg, idx) => rSegs[idx] === seg);
}

function createBucket(extra = {}) {
  return {
    ...extra, annotation_count: 0, mapped_count: 0, soleTermSlug: null, pinSet: new Set(), usesPinSet: false,
    fallbackPinCount: 0, fallbackVelSum: 0, fallbackHasVel: false,
    max_search_volume: 0, total_search_volume: 0, sampleSet: new Set(), sample_tags: []
  };
}

function accumulateBucket(bucket, row, termSlug, usePinMetrics) {
  bucket.annotation_count += 1;
  const st = String(row.taxonomy_status || '').trim().toLowerCase();
  if (st === 'mapped' || row.mapped === true || row.has_taxonomy === true || row.is_standalone === true || Boolean(row.interest_id)) {
    bucket.mapped_count += 1;
  }
  bucket.soleTermSlug = bucket.annotation_count === 1 ? termSlug : null;
  if (usePinMetrics && (Array.isArray(row.pin_keys) || row.pin_keys instanceof Set)) {
    bucket.usesPinSet = true;
    for (const pk of row.pin_keys) bucket.pinSet.add(pk);
  }
  bucket.fallbackPinCount += Number(row.pin_count || 0);
  const rawVel = row.daily_save_velocity !== undefined ? row.daily_save_velocity : row.velocity_sum;
  if (rawVel !== null && rawVel !== undefined && rawVel !== '' && Number.isFinite(Number(rawVel))) {
    bucket.fallbackVelSum += Math.max(0, Number(rawVel));
    bucket.fallbackHasVel = true;
  }
  const vol = Number(row.search_volume || 0);
  if (Number.isFinite(vol) && vol > 0) {
    bucket.total_search_volume += vol;
    if (vol > bucket.max_search_volume) bucket.max_search_volume = vol;
  }
  const label = toSafePrimitiveString(row.label || row.tag || '').trim();
  if (label && bucket.sample_tags.length < 6 && !bucket.sampleSet.has(label.toLowerCase())) {
    bucket.sampleSet.add(label.toLowerCase());
    bucket.sample_tags.push(label);
  }
}

function resolveBucketMetrics(bucket, pinMetricsByKey, totalScopedPins = 0) {
  const coverage_pct = bucket.annotation_count > 0 ? Math.round((bucket.mapped_count / bucket.annotation_count) * 100) : 0;
  if (bucket.usesPinSet && pinMetricsByKey instanceof Map) {
    let velSum = 0; let velCount = 0;
    for (const pk of bucket.pinSet) {
      const m = pinMetricsByKey.get(pk);
      if (m && m.vel !== null && m.vel !== undefined && Number.isFinite(Number(m.vel))) { velSum += Math.max(0, Number(m.vel)); velCount += 1; }
    }
    const pin_count = bucket.pinSet.size;
    const share_pct = totalScopedPins > 0 ? Math.round((pin_count / totalScopedPins) * 1000) / 10 : 0;
    return { pin_count, velocity_sum: velCount > 0 ? round1(velSum) : null, mapped_count: bucket.mapped_count, coverage_pct, share_pct };
  }
  const share_pct = totalScopedPins > 0 ? Math.round((bucket.fallbackPinCount / totalScopedPins) * 1000) / 10 : 0;
  return { pin_count: bucket.fallbackPinCount, velocity_sum: bucket.fallbackHasVel ? round1(bucket.fallbackVelSum) : null, mapped_count: bucket.mapped_count, coverage_pct, share_pct };
}

function extractRowBranchSegments(row, termSlug) {
  const rawSegs = (Array.isArray(row.display_links) && row.display_links.length > 0 ? row.display_links : null)
    || (Array.isArray(row.category_tree_links) && row.category_tree_links.length > 0 ? row.category_tree_links : []);
  let segs = rawSegs.filter((l) => l && typeof l.name === 'string' && l.name.trim());
  if (segs.length === 0) {
    const text = toSafePrimitiveString(row.parent_branch || row.category_tree || '').trim();
    if (text) segs = text.split(/\s*>\s*/).map((s) => s.trim()).filter(Boolean).map((name) => ({ name, url: buildIdeaUrl('', name, null), id: null }));
  }
  return (segs.length > 0 && termSlug && slugifyInterestTerm(segs[segs.length - 1].name) === termSlug) ? segs.slice(0, -1) : segs;
}

export function resolveRowTaxonomyBranch(row = null) {
  if (!row || typeof row !== 'object' || row.is_standalone === true) return '';
  const termSlug = slugifyInterestTerm(row.slug || row.label || row.tag || '');
  const segs = extractRowBranchSegments(row, termSlug);
  return segs.map((s) => s.name).join(' > ');
}

const byVelPinVol = (a, b) =>
  ((b.velocity_sum ?? -1) - (a.velocity_sum ?? -1)) || (b.pin_count - a.pin_count)
  || (b.total_search_volume - a.total_search_volume) || a.category_tree.localeCompare(b.category_tree);

const byNodeRank = (a, b) =>
  ((b.velocity_sum ?? -1) - (a.velocity_sum ?? -1)) || (b.pin_count - a.pin_count)
  || (b.annotation_count - a.annotation_count) || (b.max_search_volume - a.max_search_volume) || a.path.localeCompare(b.path);

export function buildUnifiedCategoryTrees(rows = [], { pinMetricsByKey = null, maxRoots = 200, totalScopedPins = null } = {}) {
  const usePinMetrics = pinMetricsByKey instanceof Map && pinMetricsByKey.size > 0;
  const scopedPinDenominator = totalScopedPins != null && Number.isFinite(Number(totalScopedPins))
    ? Math.max(0, Number(totalScopedPins))
    : (usePinMetrics ? pinMetricsByKey.size : 0);
  const flatBranches = new Map();
  const rootNodes = new Map();
  const standaloneBucket = createBucket();

  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!row || typeof row !== 'object') continue;
    const termSlug = slugifyInterestTerm(row.slug || row.label || row.tag || '');
    const isMappedLike = row.taxonomy_status === 'mapped' || row.mapped === true || row.has_taxonomy === true
      || Boolean(row.interest_id) || Boolean(row.standalone_url)
      || (typeof row.canonical_url === 'string' && IDEAS_URL_RE.test(row.canonical_url));
    if (row.is_standalone === true) { accumulateBucket(standaloneBucket, row, termSlug, usePinMetrics); continue; }
    const segs = extractRowBranchSegments(row, termSlug);
    if (segs.length === 0) {
      if (row.is_standalone !== false && isMappedLike) accumulateBucket(standaloneBucket, row, termSlug, usePinMetrics);
      continue;
    }

    const branchPath = segs.map((s) => s.name).join(' > ');
    const branchKey = branchPath.toLowerCase();
    let flat = flatBranches.get(branchKey);
    if (!flat) {
      flat = createBucket({
        category_tree: branchPath,
        category_tree_links: segs.map((s) => ({ name: s.name, url: s.url || null, id: s.id || null })),
        l1_category: segs[0].name, leaf_name: segs[segs.length - 1].name
      });
      flatBranches.set(branchKey, flat);
    }
    accumulateBucket(flat, row, termSlug, usePinMetrics);

    let levelMap = rootNodes;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const segKey = seg.name.toLowerCase();
      let node = levelMap.get(segKey);
      if (!node) {
        node = createBucket({
          path: segs.slice(0, i + 1).map((s) => s.name).join(' > '),
          name: seg.name, l1_category: segs[0].name, depth: i, url: seg.url || null,
          directRowCount: 0, childrenMap: new Map()
        });
        levelMap.set(segKey, node);
      }
      accumulateBucket(node, row, termSlug, usePinMetrics);
      if (i === segs.length - 1) node.directRowCount += 1;
      levelMap = node.childrenMap;
    }
  }

  const category_trees = Array.from(flatBranches.values()).map((b) => ({
    category_tree: b.category_tree, category_tree_links: b.category_tree_links,
    l1_category: b.l1_category, leaf_name: b.leaf_name, annotation_count: b.annotation_count,
    ...resolveBucketMetrics(b, pinMetricsByKey, scopedPinDenominator), max_search_volume: b.max_search_volume,
    total_search_volume: b.total_search_volume, sample_tags: b.sample_tags
  })).sort(byVelPinVol).slice(0, 60);

  const isMicroLeaf = (n) => n.depth >= 1 && n.children.length === 0 && n.annotation_count <= 1 && n.pin_count <= 1;
  const niches = [];
  const finalizeNode = (node) => {
    const children = [];
    let foldedMicroLeafCount = 0;
    for (const child of node.childrenMap.values()) {
      const fin = finalizeNode(child);
      const isSelfLeaf = fin.children.length === 0 && child.annotation_count === 1 && child.soleTermSlug && slugifyInterestTerm(child.name) === child.soleTermSlug;
      if (!isSelfLeaf && !isMicroLeaf(fin)) {
        children.push(fin);
      } else if (!isSelfLeaf) {
        foldedMicroLeafCount += 1;
      }
    }
    children.sort(byNodeRank);
    const { pin_count, velocity_sum, mapped_count, coverage_pct, share_pct } = resolveBucketMetrics(node, pinMetricsByKey, scopedPinDenominator);
    const out = {
      path: node.path, name: node.name, depth: node.depth, url: node.url,
      annotation_count: node.annotation_count, mapped_count, coverage_pct, pin_count, share_pct, velocity_sum,
      max_search_volume: node.max_search_volume, total_search_volume: node.total_search_volume,
      sample_tags: node.sample_tags, children,
      ...(foldedMicroLeafCount > 0 ? { folded_micro_leaf_count: foldedMicroLeafCount } : {})
    };
    if (children.length === 0 || (node.depth >= 1 && node.directRowCount > 0)) {
      niches.push({
        path: out.path, name: out.name, l1_category: node.l1_category, depth: out.depth, url: out.url,
        annotation_count: out.annotation_count, mapped_count, coverage_pct, pin_count, share_pct, velocity_sum,
        max_search_volume: out.max_search_volume, total_search_volume: out.total_search_volume, sample_tags: out.sample_tags
      });
    }
    return out;
  };

  const roots = Array.from(rootNodes.values()).map(finalizeNode).sort(byNodeRank).slice(0, Math.max(1, Number(maxRoots) || 200));
  const multiNiches = niches.filter((n) => !(n.depth >= 1 && n.annotation_count <= 1 && n.pin_count <= 1));
  const topNiches = (multiNiches.length > 0 ? multiNiches : niches).sort(byNodeRank).slice(0, 40);
  return {
    category_trees,
    taxonomy_hierarchy: {
      roots,
      top_niches: topNiches,
      standalone: {
        key: STANDALONE_TREE_KEY, label: 'Standalone Interests',
        annotation_count: standaloneBucket.annotation_count, ...resolveBucketMetrics(standaloneBucket, pinMetricsByKey, scopedPinDenominator),
        max_search_volume: standaloneBucket.max_search_volume, total_search_volume: standaloneBucket.total_search_volume,
        sample_tags: standaloneBucket.sample_tags
      }
    }
  };
}
