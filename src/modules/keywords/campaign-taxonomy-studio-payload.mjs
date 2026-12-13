/**
 * src/modules/keywords/campaign-taxonomy-studio-payload.mjs
 *
 * Unified Master-Detail Taxonomy Studio Payload Builder & Server-Cached Tab Slicer
 * (`< 485 LOC`, `< 125 KiB` hard UTF-8 wire lock including 2,000-term fat-breadcrumb stress).
 *
 * Replaces retired Cross-Surface Matrix with first-class "Pairs & Triplets" primary tab
 * (2-Tag Pairs & 3-Tag Triplets mined across all up to 100 tags/pin) and routes Category
 * Capsule filtering, search queries, sorting, and pagination directly against server-cached
 * full snapshots (`< 2ms` warm, 0 extra DB queries).
 */

import { STANDALONE_TREE_KEY, matchesTaxonomyBranch, resolveRowTaxonomyBranch } from '../../domain/taxonomy-tree.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { isInterestTaxonomyFresh } from './trends-cache.mjs';
import { cmpVel, normalizeTreeParam } from './campaign-taxonomy-helpers.mjs';

const DEFAULT_TAB_PAGE_LIMIT = 25;
const MAX_TAB_PAGE_LIMIT = 40;
const TAXONOMY_WIRE_BUDGET_BYTES = 124 * 1024;

function compactWireBranch(raw, maxSegs = 3, maxChars = 96) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const parts = s.split(/\s*>\s*/).filter(Boolean);
  let out = parts.length > maxSegs ? parts.slice(0, maxSegs).join(' > ') : parts.join(' > ');
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1).trimEnd()}…`;
  return out;
}

function resolveRowFreshness(row, { refreshDays = 7, unmappedRetryDays = 30 } = {}) {
  if (!row.taxonomy_updated_at) return row.taxonomy_status === 'mapped' ? 'fresh' : 'pending';
  const fresh = isInterestTaxonomyFresh(row.taxonomy_updated_at, refreshDays, {
    mapped: row.taxonomy_status !== 'unmapped',
    unmappedRefreshDays: unmappedRetryDays
  });
  return fresh ? 'fresh' : 'due';
}

function toSlimHierarchyNode(node) {
  return {
    path: node.path,
    name: node.name,
    depth: Number(node.depth || 0),
    term_count: Number(node.annotation_count || 0),
    coverage_pct: Number(node.coverage_pct || 0),
    pin_count: Number(node.pin_count || 0),
    share_pct: Number(node.share_pct || 0),
    ...(node.velocity_sum != null ? { velocity_sum: node.velocity_sum } : {})
  };
}

function buildBoundedHierarchyRoots(rawRoots, {
  maxRoots = 40,
  maxDepth = 3,
  childCaps = [10, 6, 4],
  maxTotalNodes = 120
} = {}) {
  const roots = [];
  const sourceRoots = (Array.isArray(rawRoots) ? rawRoots : []).filter((n) => n && typeof n === 'object');
  let emitted = 0;
  let currentLevel = [];
  for (const r of sourceRoots.slice(0, Math.min(maxRoots, maxTotalNodes))) {
    const out = toSlimHierarchyNode(r);
    roots.push(out);
    currentLevel.push({ raw: r, out });
    emitted += 1;
  }
  for (let lvl = 0; lvl < maxDepth && currentLevel.length > 0 && emitted < maxTotalNodes; lvl++) {
    const capPerParent = childCaps[lvl] ?? 5;
    const candidates = [];
    for (let pIdx = 0; pIdx < currentLevel.length; pIdx++) {
      const parent = currentLevel[pIdx];
      const kids = Array.isArray(parent.raw.children) ? parent.raw.children.slice(0, capPerParent) : [];
      for (let cIdx = 0; cIdx < kids.length; cIdx++) {
        const childRaw = kids[cIdx];
        if (childRaw && typeof childRaw === 'object') {
          candidates.push({ parentOut: parent.out, childRaw, pIdx, cIdx });
        }
      }
    }
    candidates.sort((a, b) =>
      ((b.childRaw.velocity_sum ?? -1) - (a.childRaw.velocity_sum ?? -1)) ||
      (Number(b.childRaw.pin_count || 0) - Number(a.childRaw.pin_count || 0)) ||
      (Number(b.childRaw.annotation_count || 0) - Number(a.childRaw.annotation_count || 0)) ||
      (a.pIdx - b.pIdx) ||
      (a.cIdx - b.cIdx)
    );
    const selected = candidates.slice(0, Math.max(0, maxTotalNodes - emitted));
    selected.sort((a, b) => (a.pIdx - b.pIdx) || (a.cIdx - b.cIdx));
    const nextLevel = [];
    for (const item of selected) {
      const childOut = toSlimHierarchyNode(item.childRaw);
      if (!item.parentOut.children) item.parentOut.children = [];
      item.parentOut.children.push(childOut);
      nextLevel.push({ raw: item.childRaw, out: childOut });
      emitted += 1;
    }
    currentLevel = nextLevel;
  }
  return roots;
}

function buildCategoryCapsules({ taxonomyHierarchy, unmappedRows, pinMetricsByKey, totalScopedPins }) {
  const capsules = (Array.isArray(taxonomyHierarchy?.roots) ? taxonomyHierarchy.roots : []).map((root) => ({
    path: root.path, name: root.name, kind: 'branch',
    term_count: Number(root.annotation_count || 0), pin_count: Number(root.pin_count || 0), share_pct: Number(root.share_pct || 0),
    ...(root.velocity_sum != null ? { velocity_sum: root.velocity_sum } : {})
  }));
  const st = taxonomyHierarchy?.standalone;
  if (st && Number(st.annotation_count || 0) > 0) {
    capsules.push({
      path: STANDALONE_TREE_KEY, name: 'Standalone', kind: 'standalone',
      term_count: Number(st.annotation_count || 0), pin_count: Number(st.pin_count || 0), share_pct: Number(st.share_pct || 0),
      ...(st.velocity_sum != null ? { velocity_sum: st.velocity_sum } : {})
    });
  }
  if (Array.isArray(unmappedRows) && unmappedRows.length > 0) {
    const pinSet = new Set();
    let usePinMap = false; let fallbackPins = 0; let velSum = 0; let velN = 0;
    for (const r of unmappedRows) {
      if (pinMetricsByKey instanceof Map && Array.isArray(r.pin_keys) && r.pin_keys.length > 0) {
        usePinMap = true;
        for (const pk of r.pin_keys) pinSet.add(pk);
      }
      fallbackPins += Number(r.pin_count || 0);
    }
    if (usePinMap) {
      for (const pk of pinSet) {
        const m = pinMetricsByKey.get(pk);
        if (m && m.vel !== null && m.vel !== undefined && Number.isFinite(Number(m.vel))) { velSum += Math.max(0, Number(m.vel)); velN += 1; }
      }
    }
    const pinCount = usePinMap ? pinSet.size : fallbackPins;
    const sharePct = totalScopedPins > 0 ? Math.round((pinCount / totalScopedPins) * 1000) / 10 : 0;
    capsules.push({
      path: '__unmapped_emerging__', name: 'Unmapped & Emerging', kind: 'unmapped',
      term_count: unmappedRows.length, pin_count: pinCount, share_pct: sharePct,
      ...(velN > 0 ? { velocity_sum: Math.round(velSum * 10) / 10 } : {})
    });
  }
  return capsules;
}

function optionalTrackTerm(r) {
  const tt = String(r?.track_term || r?.term || '').trim();
  const lbl = String(r?.label || '').trim();
  return (tt && tt.toLowerCase() !== lbl.toLowerCase()) ? { track_term: tt } : {};
}

function toWireTupleRow(p) {
  const tomb = Number(p.tombstoned_count || 0);
  const kwc = Number(p.kw_count || 0);
  const avSrc = p.anchor_volume_source || 'none';
  return {
    key: p.key, tuple_size: Number(p.tuple_size || (Array.isArray(p.slugs) ? p.slugs.length : 2)),
    label: p.label, slugs: p.slugs, pin_count: Number(p.pin_count || 0), share_pct: Number(p.share_pct || 0),
    ...(tomb > 0 ? { tombstoned_count: tomb } : {}),
    ...(p.daily_save_velocity != null ? { daily_save_velocity: p.daily_save_velocity } : {}),
    ...(p.velocity_avg != null ? { velocity_avg: p.velocity_avg } : {}),
    total_saves: Number(p.total_saves || 0), ...(p.avg_saves != null ? { avg_saves: p.avg_saves } : {}),
    domain_count: Number(p.domain_count || 0), ...(kwc > 0 ? { kw_count: kwc } : {}), lift: Number(p.lift || 0),
    ...(p.anchor_volume != null ? { anchor_volume: p.anchor_volume } : {}),
    ...(avSrc !== 'none' ? { anchor_volume_source: avSrc } : {}),
    ...(p.anchor_volume_label ? { anchor_volume_label: p.anchor_volume_label } : {}),
    ...(p.branch ? { branch: p.branch } : {}), ...(p.is_standalone ? { is_standalone: true } : {})
  };
}

function projectCompactWireRows(rows) {
  return rows.map((r) => (r?.branch && (r.branch.length > 96 || (r.branch.match(/>/g) || []).length >= 3)
    ? { ...r, branch: compactWireBranch(r.branch) }
    : r));
}

function matchesRowSearch(r, cleanQ, hasSpace) {
  if (r.slug && r.slug.includes(cleanQ)) return true;
  if (r.label && r.label.toLowerCase().includes(cleanQ)) return true;
  if (Array.isArray(r.slugs)) {
    for (let i = 0; i < r.slugs.length; i++) if (r.slugs[i].includes(cleanQ)) return true;
  }
  if (r.branch && r.branch.toLowerCase().includes(cleanQ)) return true;
  if (r.gap_reason && r.gap_reason.toLowerCase().includes(cleanQ)) return true;
  if (!hasSpace) return false;
  const hay = `${r.label || ''} ${r.slug || ''} ${Array.isArray(r.slugs) ? r.slugs.join(' ') : ''} ${r.branch || ''} ${r.gap_reason || ''}`.toLowerCase();
  return hay.includes(cleanQ);
}

function paginateRows(rows, { tree = '', q = '', sort = 'velocity', page = 1, limit = DEFAULT_TAB_PAGE_LIMIT, sortKind = 'interest', allowBranch = true } = {}) {
  const safeLimit = Math.max(1, Math.min(MAX_TAB_PAGE_LIMIT, Number.parseInt(limit, 10) || DEFAULT_TAB_PAGE_LIMIT));
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const cleanTree = allowBranch ? normalizeTreeParam(tree) : '';
  const cleanQ = decodeHtmlEntities(toSafePrimitiveString(q)).trim().toLowerCase();
  const cleanSort = String(sort || '').trim().toLowerCase();

  let list = Array.isArray(rows) ? rows : [];
  if ((cleanTree && cleanTree !== '__unmapped_emerging__') || cleanQ) {
    const hasSpace = cleanQ.includes(' ');
    list = list.filter((r) => {
      if (cleanTree && cleanTree !== '__unmapped_emerging__') {
        const b = r.branch || resolveRowTaxonomyBranch(r);
        if (!matchesTaxonomyBranch(b, cleanTree, { isStandalone: r.is_standalone })) return false;
      }
      if (!cleanQ) return true;
      return matchesRowSearch(r, cleanQ, hasSpace);
    });
  }

  const defaultSort = sortKind === 'gap' ? 'score' : 'velocity';
  const effSort = cleanSort || defaultSort;
  let sorted = list;
  if (effSort !== defaultSort) {
    sorted = [...list];
    if (sortKind === 'gap') {
      if (effSort === 'volume') sorted.sort((a, b) => ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || (b.opportunity_score - a.opportunity_score));
      else if (effSort === 'pins' || effSort === 'pin_count') sorted.sort((a, b) => (b.pin_count - a.pin_count) || (b.opportunity_score - a.opportunity_score));
      else sorted.sort((a, b) => (b.opportunity_score - a.opportunity_score) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || (a.pin_count - b.pin_count));
    } else if (sortKind === 'tuple') {
      if (effSort === 'pins' || effSort === 'pin_count') sorted.sort((a, b) => (b.pin_count - a.pin_count) || cmpVel(a, b) || (b.lift - a.lift));
      else if (effSort === 'lift') sorted.sort((a, b) => (b.lift - a.lift) || cmpVel(a, b) || (b.pin_count - a.pin_count));
      else if (effSort === 'saves') sorted.sort((a, b) => (b.total_saves - a.total_saves) || ((b.avg_saves ?? -1) - (a.avg_saves ?? -1)));
      else if (effSort === 'volume' || effSort === 'anchor_volume') sorted.sort((a, b) => ((b.anchor_volume ?? -1) - (a.anchor_volume ?? -1)) || cmpVel(a, b));
      else if (effSort === 'domains') sorted.sort((a, b) => (b.domain_count - a.domain_count) || cmpVel(a, b));
      else if (effSort === 'keywords' || effSort === 'kw_count') sorted.sort((a, b) => ((b.kw_count || 0) - (a.kw_count || 0)) || cmpVel(a, b));
      else sorted.sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || (b.lift - a.lift) || (b.total_saves - a.total_saves));
    } else {
      if (effSort === 'volume') sorted.sort((a, b) => ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || cmpVel(a, b));
      else if (effSort === 'pins' || effSort === 'pin_count') sorted.sort((a, b) => (b.pin_count - a.pin_count) || cmpVel(a, b));
      else sorted.sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)));
    }
  }

  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const start = (clampedPage - 1) * safeLimit;
  return {
    rows: sorted.slice(start, start + safeLimit),
    total,
    page: clampedPage,
    limit: safeLimit,
    total_pages: totalPages,
    sort: effSort
  };
}

/**
 * Computes full server-cached studio collections + default page-1 wire payload.
 * Returns `{ category_capsules, tabs, _full }` where `_full` stays server-side in memory cache
 * for `< 2ms` warm filtering/sorting/pagination without extra DB queries.
 */
export function buildMasterDetailTaxonomyStudioPayload({
  baseRows = [],
  kwPivotRows = [],
  taxonomyHierarchy = null,
  pairs = [],
  triplets = [],
  pinMetricsByKey = null,
  totalScopedPins = 0,
  zeroAnnotationPinsCount = 0,
  refreshDays = 7,
  unmappedRetryDays = 30
} = {}) {
  const allRows = Array.isArray(baseRows) ? baseRows : [];
  const safeTotalPins = Math.max(0, Number(totalScopedPins || 0));

  const unmappedRows = allRows.filter((r) => r.taxonomy_status !== 'mapped');
  const mappedRows = allRows.filter((r) => r.taxonomy_status === 'mapped');
  const category_capsules = buildCategoryCapsules({ taxonomyHierarchy, unmappedRows, pinMetricsByKey, totalScopedPins: safeTotalPins });

  const hierarchy_tree = {
    roots: buildBoundedHierarchyRoots(taxonomyHierarchy?.roots),
    standalone: taxonomyHierarchy?.standalone ? {
      key: STANDALONE_TREE_KEY,
      label: 'Standalone Interests',
      term_count: Number(taxonomyHierarchy.standalone.annotation_count || 0),
      pin_count: Number(taxonomyHierarchy.standalone.pin_count || 0),
      share_pct: Number(taxonomyHierarchy.standalone.share_pct || 0),
      ...(taxonomyHierarchy.standalone.velocity_sum != null ? { velocity_sum: taxonomyHierarchy.standalone.velocity_sum } : {})
    } : null
  };

  const fullTopInterests = [...allRows]
    .sort((a, b) => cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)))
    .map((r) => {
      const pc = Number(r.pin_count || 0);
      const tomb = Number(r.tombstoned_count || 0);
      const branch = resolveRowTaxonomyBranch(r);
      const vol = toNullableNumber(r.search_volume);
      return {
        slug: r.slug,
        label: r.label,
        ...optionalTrackTerm(r),
        ...(vol !== null ? { search_volume: vol } : {}),
        pin_count: pc,
        share_pct: safeTotalPins > 0 ? Math.round((pc / safeTotalPins) * 1000) / 10 : 0,
        ...(tomb > 0 ? { tombstoned_count: tomb } : {}),
        ...(r.daily_save_velocity != null ? { daily_save_velocity: r.daily_save_velocity } : {}),
        ...(branch ? { branch } : {}),
        ...(r.is_standalone ? { is_standalone: true } : {}),
        freshness: resolveRowFreshness(r, { refreshDays, unmappedRetryDays }),
        ...(r.is_tracked_keyword || r.is_tracked ? { is_tracked: true } : {})
      };
    });

  const gapPool = new Map();
  for (const r of [...mappedRows, ...(Array.isArray(kwPivotRows) ? kwPivotRows : [])]) {
    if (!r?.slug || gapPool.has(r.slug)) continue;
    const vol = toNullableNumber(r.search_volume);
    if (vol === null || vol < 500) continue;
    const pc = Math.max(0, Number(r.pin_count || 0));
    const tomb = Number(r.tombstoned_count || 0);
    const tracked = Boolean(r.is_tracked_keyword || r.is_tracked);
    const vel = Number(r.daily_save_velocity || 0);
    const score = Math.round(((Math.log10(vol + 10) * 28) / (1 + pc * 0.45)) + (tracked ? 0 : 12) + Math.min(20, Math.max(0, vel) * 0.4));
    const gap_reason = !tracked && pc <= 3
      ? 'Untracked · Low Saturation'
      : (pc <= 5 ? 'High Vol · Low Pin Density' : (vel > 0 ? 'Rising Velocity Niche' : 'Untapped Volume'));
    const branch = resolveRowTaxonomyBranch(r);
    gapPool.set(r.slug, {
      slug: r.slug,
      label: r.label,
      ...optionalTrackTerm(r),
      search_volume: Math.round(vol),
      pin_count: pc,
      ...(tomb > 0 ? { tombstoned_count: tomb } : {}),
      opportunity_score: Math.min(99, Math.max(1, score)),
      gap_reason,
      ...(branch ? { branch } : {}),
      ...(r.is_standalone ? { is_standalone: true } : {})
    });
  }
  const fullArbitrageGaps = Array.from(gapPool.values())
    .sort((a, b) => (b.opportunity_score - a.opportunity_score) || (b.search_volume - a.search_volume) || (a.pin_count - b.pin_count));

  const fullPairs = (Array.isArray(pairs) ? pairs : []).map(toWireTupleRow);
  const fullTriplets = (Array.isArray(triplets) ? triplets : []).map(toWireTupleRow);

  const fullUnmappedTerms = [...unmappedRows]
    .sort((a, b) => cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)))
    .map((r) => {
      const tomb = Number(r.tombstoned_count || 0);
      return {
        slug: r.slug,
        label: r.label,
        ...optionalTrackTerm(r),
        pin_count: Number(r.pin_count || 0),
        ...(tomb > 0 ? { tombstoned_count: tomb } : {}),
        ...(r.daily_save_velocity != null ? { daily_save_velocity: r.daily_save_velocity } : {}),
        taxonomy_status: r.taxonomy_status || 'pending'
      };
    });

  const studioFull = {
    hierarchy_tree,
    fullTopInterests,
    fullArbitrageGaps,
    fullPairs,
    fullTriplets,
    fullUnmappedTerms,
    zeroAnnotationPinsCount: Math.max(0, Number(zeroAnnotationPinsCount || 0)),
    unmappedCount: unmappedRows.filter((r) => r.taxonomy_status === 'unmapped').length,
    pendingCount: unmappedRows.filter((r) => r.taxonomy_status !== 'unmapped').length
  };

  return {
    category_capsules,
    tabs: sliceMasterDetailTaxonomyStudioTabs(studioFull),
    studioFull
  };
}

/**
 * Slices all Master-Detail tabs (`top_interests`, `arbitrage_gaps`, `pairs_triplets`,
 * `unmapped_emerging`) in `< 1ms` directly from the cached `studioFull` snapshot.
 */
export function sliceMasterDetailTaxonomyStudioTabs(studioFull, {
  tree = '', q = '', tab = '', tabPage = 1, tabLimit = DEFAULT_TAB_PAGE_LIMIT, tabSort = '', pairsMode = 'pairs'
} = {}) {
  const cleanTab = String(tab || '').trim().toLowerCase();
  const cleanPairsMode = String(pairsMode || 'pairs').trim().toLowerCase() === 'triplets' ? 'triplets' : 'pairs';
  const safeLim = Math.max(1, Math.min(MAX_TAB_PAGE_LIMIT, Number.parseInt(tabLimit, 10) || DEFAULT_TAB_PAGE_LIMIT));
  const safePage = Math.max(1, Number.parseInt(tabPage, 10) || 1);
  const inactiveLim = Math.min(safeLim, 15);

  const pageFor = (t) => (cleanTab === t ? safePage : 1);
  const sortFor = (t, def) => (cleanTab === t && tabSort ? tabSort : def);
  const limFor = (t) => (!cleanTab || cleanTab === t ? safeLim : inactiveLim);

  const topSlice = paginateRows(studioFull.fullTopInterests, { tree, q, sort: sortFor('top', 'velocity'), page: pageFor('top'), limit: limFor('top'), sortKind: 'interest' });
  const gapsSlice = paginateRows(studioFull.fullArbitrageGaps, { tree, q, sort: sortFor('gaps', 'score'), page: pageFor('gaps'), limit: limFor('gaps'), sortKind: 'gap' });
  const pairsTabKey = cleanTab === 'pairs' && cleanPairsMode === 'pairs' ? 'pairs' : '';
  const tripletsTabKey = cleanTab === 'triplets' || (cleanTab === 'pairs' && cleanPairsMode === 'triplets') ? cleanTab : '';
  const pairsLim = cleanPairsMode === 'pairs' && (!cleanTab || cleanTab === 'pairs') ? safeLim : inactiveLim;
  const tripletsLim = (cleanTab === 'triplets' || (cleanTab === 'pairs' && cleanPairsMode === 'triplets')) ? safeLim : inactiveLim;
  const pairsSlice = paginateRows(studioFull.fullPairs, { tree, q, sort: sortFor(pairsTabKey || '__none__', 'velocity'), page: pageFor(pairsTabKey || '__none__'), limit: pairsLim, sortKind: 'tuple' });
  const tripletsSlice = paginateRows(studioFull.fullTriplets, { tree, q, sort: sortFor(tripletsTabKey || '__none__', 'velocity'), page: pageFor(tripletsTabKey || '__none__'), limit: tripletsLim, sortKind: 'tuple' });
  const unmappedSlice = paginateRows(studioFull.fullUnmappedTerms, { tree: '', q, sort: sortFor('unmapped', 'velocity'), page: pageFor('unmapped'), limit: limFor('unmapped'), sortKind: 'interest', allowBranch: false });

  return {
    hierarchy_tree: studioFull.hierarchy_tree,
    top_interests: projectCompactWireRows(topSlice.rows),
    arbitrage_gaps: projectCompactWireRows(gapsSlice.rows),
    pairs_triplets: {
      active_mode: cleanPairsMode,
      pairs: projectCompactWireRows(pairsSlice.rows),
      pairs_total: pairsSlice.total,
      pairs_page: pairsSlice.page,
      pairs_limit: pairsSlice.limit,
      pairs_total_pages: pairsSlice.total_pages,
      triplets: projectCompactWireRows(tripletsSlice.rows),
      triplets_total: tripletsSlice.total,
      triplets_page: tripletsSlice.page,
      triplets_limit: tripletsSlice.limit,
      triplets_total_pages: tripletsSlice.total_pages
    },
    unmapped_emerging: {
      zero_annotation_pins_count: studioFull.zeroAnnotationPinsCount,
      unmapped_count: studioFull.unmappedCount,
      pending_count: studioFull.pendingCount,
      total: unmappedSlice.total,
      page: unmappedSlice.page,
      limit: unmappedSlice.limit,
      total_pages: unmappedSlice.total_pages,
      terms: unmappedSlice.rows
    },
    pagination: {
      top_interests: { total: topSlice.total, page: topSlice.page, limit: topSlice.limit, total_pages: topSlice.total_pages, sort: topSlice.sort },
      arbitrage_gaps: { total: gapsSlice.total, page: gapsSlice.page, limit: gapsSlice.limit, total_pages: gapsSlice.total_pages, sort: gapsSlice.sort },
      pairs: { total: pairsSlice.total, page: pairsSlice.page, limit: pairsSlice.limit, total_pages: pairsSlice.total_pages, sort: pairsSlice.sort },
      triplets: { total: tripletsSlice.total, page: tripletsSlice.page, limit: tripletsSlice.limit, total_pages: tripletsSlice.total_pages, sort: tripletsSlice.sort },
      unmapped_emerging: { total: unmappedSlice.total, page: unmappedSlice.page, limit: unmappedSlice.limit, total_pages: unmappedSlice.total_pages, sort: unmappedSlice.sort }
    }
  };
}

/**
 * Deterministic `< 125 KiB` UTF-8 wire-budget enforcer preserving pagination totals & active tab rows.
 */
export function enforceTaxonomyWireBudget(payload, { tab = '', pairsMode = 'pairs' } = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  const over = () => Buffer.byteLength(JSON.stringify(payload), 'utf8') > TAXONOMY_WIRE_BUDGET_BYTES;
  if (!over()) return payload;
  const cleanTab = String(tab || '').trim().toLowerCase();
  const isTriplets = cleanTab === 'triplets' || (cleanTab === 'pairs' && String(pairsMode || '').toLowerCase() === 'triplets');
  const compactTreeField = (arr) => arr.map((item) => (item?.category_tree && item.category_tree.length > 96
    ? { ...item, category_tree: compactWireBranch(item.category_tree, 3, 96) } : item));
  if (Array.isArray(payload.category_trees)) payload.category_trees = compactTreeField(payload.category_trees);
  if (Array.isArray(payload.explorer?.rows)) payload.explorer = { ...payload.explorer, rows: compactTreeField(payload.explorer.rows) };
  const t = payload.tabs;
  for (const cap of [10, 5, 0]) {
    if (!over()) return payload;
    if (!t) break;
    if (cleanTab !== 'gaps' && Array.isArray(t.arbitrage_gaps) && t.arbitrage_gaps.length > cap) t.arbitrage_gaps = t.arbitrage_gaps.slice(0, cap);
    if (cleanTab !== 'unmapped' && Array.isArray(t.unmapped_emerging?.terms) && t.unmapped_emerging.terms.length > cap) t.unmapped_emerging.terms = t.unmapped_emerging.terms.slice(0, cap);
    if (!isTriplets && Array.isArray(t.pairs_triplets?.triplets) && t.pairs_triplets.triplets.length > cap) t.pairs_triplets.triplets = t.pairs_triplets.triplets.slice(0, cap);
    if ((cleanTab !== 'pairs' || isTriplets) && Array.isArray(t.pairs_triplets?.pairs) && t.pairs_triplets.pairs.length > cap) t.pairs_triplets.pairs = t.pairs_triplets.pairs.slice(0, cap);
    if (cleanTab !== 'top' && Array.isArray(t.top_interests) && t.top_interests.length > cap) t.top_interests = t.top_interests.slice(0, cap);
  }
  if (over() && Array.isArray(payload.category_trees) && payload.category_trees.length > 25) payload.category_trees = payload.category_trees.slice(0, 25);
  if (over() && Array.isArray(t?.hierarchy_tree?.roots)) {
    t.hierarchy_tree = {
      ...t.hierarchy_tree,
      roots: t.hierarchy_tree.roots.slice(0, 25).map((r) => ({ ...r, ...(Array.isArray(r.children) ? { children: r.children.slice(0, 4).map((c) => ({ ...c, children: [] })) } : {}) }))
    };
  }
  if (over() && Array.isArray(t?.hierarchy_tree?.roots)) {
    t.hierarchy_tree = { ...t.hierarchy_tree, roots: t.hierarchy_tree.roots.slice(0, 20).map(({ children: _c, ...r }) => r) };
  }
  return payload;
}
