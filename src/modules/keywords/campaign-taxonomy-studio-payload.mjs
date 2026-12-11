/**
 * src/modules/keywords/campaign-taxonomy-studio-payload.mjs
 *
 * Unified Master-Detail Taxonomy Studio Payload Builder (`< 240 LOC`, target `~70-120 KiB`, `< 150 KiB` hard cap).
 * Shared by BOTH Campaign Taxonomy (`campaign-taxonomy-service.mjs`) and Keyword Taxonomy (`keyword-taxonomy-service.mjs`).
 * Computes the 5 upgraded Master Tabs + Untruncated Category Capsule Rail without embedding pin grids or 5k all_rows dumps.
 */

import { STANDALONE_TREE_KEY, resolveRowTaxonomyBranch } from '../../domain/taxonomy-tree.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { isInterestTaxonomyFresh } from './trends-cache.mjs';
import { cmpVel } from './campaign-taxonomy-helpers.mjs';

function resolveRowFreshness(row, { refreshDays = 7, unmappedRetryDays = 30 } = {}) {
  if (!row.taxonomy_updated_at) return row.taxonomy_status === 'mapped' ? 'fresh' : 'pending';
  const fresh = isInterestTaxonomyFresh(row.taxonomy_updated_at, refreshDays, {
    mapped: row.taxonomy_status !== 'unmapped',
    unmappedRefreshDays: unmappedRetryDays
  });
  return fresh ? 'fresh' : 'due';
}

function slimHierarchyNode(node, depthLimit = 4) {
  if (!node || typeof node !== 'object') return null;
  const depth = Number(node.depth || 0);
  const rawChildren = Array.isArray(node.children) && depth < depthLimit ? node.children : [];
  const children = rawChildren.slice(0, 20).map((c) => slimHierarchyNode(c, depthLimit)).filter(Boolean);
  return {
    path: node.path,
    name: node.name,
    depth,
    term_count: Number(node.annotation_count || 0),
    mapped_count: Number(node.mapped_count || 0),
    coverage_pct: Number(node.coverage_pct || 0),
    pin_count: Number(node.pin_count || 0),
    share_pct: Number(node.share_pct || 0),
    ...(node.velocity_sum != null ? { velocity_sum: node.velocity_sum } : {}),
    ...(Number(node.max_search_volume || 0) > 0 ? { max_search_volume: Number(node.max_search_volume) } : {}),
    ...(children.length ? { children } : {}),
    ...(node.folded_micro_leaf_count ? { folded_micro_leaf_count: node.folded_micro_leaf_count } : {})
  };
}

function buildCategoryCapsules({ taxonomyHierarchy, unmappedRows, pinMetricsByKey, totalScopedPins }) {
  const capsules = [];
  for (const root of (Array.isArray(taxonomyHierarchy?.roots) ? taxonomyHierarchy.roots : [])) {
    capsules.push({
      path: root.path,
      name: root.name,
      kind: 'branch',
      term_count: Number(root.annotation_count || 0),
      mapped_count: Number(root.mapped_count || 0),
      coverage_pct: Number(root.coverage_pct || 0),
      pin_count: Number(root.pin_count || 0),
      share_pct: Number(root.share_pct || 0),
      ...(root.velocity_sum != null ? { velocity_sum: root.velocity_sum } : {})
    });
  }
  const st = taxonomyHierarchy?.standalone;
  if (st && Number(st.annotation_count || 0) > 0) {
    capsules.push({
      path: STANDALONE_TREE_KEY,
      name: 'Standalone',
      kind: 'standalone',
      term_count: Number(st.annotation_count || 0),
      mapped_count: Number(st.mapped_count || st.annotation_count || 0),
      coverage_pct: 100,
      pin_count: Number(st.pin_count || 0),
      share_pct: Number(st.share_pct || 0),
      ...(st.velocity_sum != null ? { velocity_sum: st.velocity_sum } : {})
    });
  }
  if (Array.isArray(unmappedRows) && unmappedRows.length > 0) {
    const pinSet = new Set();
    let usePinMap = false;
    let fallbackPins = 0;
    for (const r of unmappedRows) {
      if (pinMetricsByKey instanceof Map && Array.isArray(r.pin_keys) && r.pin_keys.length > 0) {
        usePinMap = true;
        for (const pk of r.pin_keys) pinSet.add(pk);
      }
      fallbackPins += Number(r.pin_count || 0);
    }
    let velSum = 0; let velN = 0;
    if (usePinMap) {
      for (const pk of pinSet) {
        const m = pinMetricsByKey.get(pk);
        if (m && m.vel !== null && m.vel !== undefined && Number.isFinite(Number(m.vel))) { velSum += Math.max(0, Number(m.vel)); velN += 1; }
      }
    }
    const pinCount = usePinMap ? pinSet.size : fallbackPins;
    const sharePct = totalScopedPins > 0 ? Math.round((pinCount / totalScopedPins) * 1000) / 10 : 0;
    capsules.push({
      path: '__unmapped_emerging__',
      name: 'Unmapped & Emerging',
      kind: 'unmapped',
      term_count: unmappedRows.length,
      mapped_count: 0,
      coverage_pct: 0,
      pin_count: pinCount,
      share_pct: sharePct,
      ...(velN > 0 ? { velocity_sum: Math.round(velSum * 10) / 10 } : {})
    });
  }
  return capsules;
}

function buildSurfaceBreakdown(row) {
  const raw = row?.surface_breakdown && typeof row.surface_breakdown === 'object' ? row.surface_breakdown : {};
  const organic_serp = Number(raw.organic_serp || 0);
  const newborn = Number(raw.newborn || 0);
  const related = Number(raw.related || 0);
  const creators = Number(raw.creators || 0);
  const promoted_ads = Number(raw.promoted_ads || 0);
  const surface_count = [organic_serp, newborn, related, creators, promoted_ads].filter((n) => n > 0).length;
  return { organic_serp, newborn, related, creators, promoted_ads, surface_count };
}

function optionalTrackTerm(r) {
  const tt = String(r?.track_term || r?.term || '').trim();
  const lbl = String(r?.label || '').trim();
  return (tt && tt.toLowerCase() !== lbl.toLowerCase()) ? { track_term: tt } : {};
}

export function buildMasterDetailTaxonomyStudioPayload({
  baseRows = [],
  kwPivotRows = [],
  taxonomyHierarchy = null,
  pairs = [],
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
    roots: (Array.isArray(taxonomyHierarchy?.roots) ? taxonomyHierarchy.roots : []).map((n) => slimHierarchyNode(n, 4)).filter(Boolean),
    standalone: taxonomyHierarchy?.standalone ? {
      key: STANDALONE_TREE_KEY,
      label: 'Standalone Interests',
      term_count: Number(taxonomyHierarchy.standalone.annotation_count || 0),
      pin_count: Number(taxonomyHierarchy.standalone.pin_count || 0),
      share_pct: Number(taxonomyHierarchy.standalone.share_pct || 0),
      ...(taxonomyHierarchy.standalone.velocity_sum != null ? { velocity_sum: taxonomyHierarchy.standalone.velocity_sum } : {})
    } : null
  };

  // Tab 2: Top Interests leaderboard (top 60, lean wire projection)
  const top_interests = [...allRows]
    .sort((a, b) => cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)))
    .slice(0, 60)
    .map((r) => {
      const pc = Number(r.pin_count || 0);
      const branch = resolveRowTaxonomyBranch(r);
      const vol = toNullableNumber(r.search_volume);
      return {
        slug: r.slug,
        label: r.label,
        ...optionalTrackTerm(r),
        ...(vol !== null ? { search_volume: vol } : {}),
        pin_count: pc,
        share_pct: safeTotalPins > 0 ? Math.round((pc / safeTotalPins) * 1000) / 10 : 0,
        ...(r.daily_save_velocity != null ? { daily_save_velocity: r.daily_save_velocity } : {}),
        ...(branch ? { branch } : {}),
        ...(r.is_standalone ? { is_standalone: true } : {}),
        taxonomy_status: r.taxonomy_status || 'pending',
        freshness: resolveRowFreshness(r, { refreshDays, unmappedRetryDays }),
        ...(r.is_tracked_keyword || r.is_tracked ? { is_tracked: true } : {})
      };
    });

  // Tab 3: Arbitrage Gaps (high-volume, low-competition opportunities across annotations + expansions)
  const gapPool = new Map();
  for (const r of [...mappedRows, ...(Array.isArray(kwPivotRows) ? kwPivotRows : [])]) {
    if (!r?.slug || gapPool.has(r.slug)) continue;
    const vol = toNullableNumber(r.search_volume);
    if (vol === null || vol < 500) continue;
    const pc = Math.max(0, Number(r.pin_count || 0));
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
      ...(r.daily_save_velocity != null ? { daily_save_velocity: r.daily_save_velocity } : {}),
      opportunity_score: Math.min(99, Math.max(1, score)),
      gap_reason,
      ...(branch ? { branch } : {}),
      ...(r.is_standalone ? { is_standalone: true } : {}),
      ...(tracked ? { is_tracked: true } : {})
    });
  }
  const arbitrage_gaps = Array.from(gapPool.values())
    .sort((a, b) => (b.opportunity_score - a.opportunity_score) || (b.search_volume - a.search_volume) || (a.pin_count - b.pin_count))
    .slice(0, 50);

  // Tab 4: Cross-Surface Matrix (comparing interest presence across all 5 underlying surfaces)
  const crossRows = allRows
    .map((r) => {
      const sb = buildSurfaceBreakdown(r);
      const branch = resolveRowTaxonomyBranch(r);
      return {
        slug: r.slug,
        label: r.label,
        ...optionalTrackTerm(r),
        surfaces: {
          organic_serp: sb.organic_serp,
          newborn: sb.newborn,
          related: sb.related,
          creators: sb.creators,
          promoted_ads: sb.promoted_ads
        },
        surface_count: sb.surface_count,
        pin_count: Number(r.pin_count || 0),
        ...(r.daily_save_velocity != null ? { daily_save_velocity: r.daily_save_velocity } : {}),
        ...(branch ? { branch } : {}),
        ...(r.is_standalone ? { is_standalone: true } : {})
      };
    })
    .filter((r) => r.pin_count > 0)
    .sort((a, b) => (b.surface_count - a.surface_count) || cmpVel(a, b) || (b.pin_count - a.pin_count))
    .slice(0, 50);

  const slimPairs = (Array.isArray(pairs) ? pairs : []).slice(0, 24).map((p) => ({
    key: p.key,
    label: p.label,
    slugs: p.slugs,
    pin_count: Number(p.pin_count || 0),
    ...(p.daily_save_velocity != null ? { daily_save_velocity: p.daily_save_velocity } : {})
  }));

  // Tab 5: Unmapped & Emerging (explicitly separating 0-Annotation Pins from unmapped/pending terms)
  const unmapped_terms = [...unmappedRows]
    .sort((a, b) => cmpVel(a, b) || (Number(b.pin_count || 0) - Number(a.pin_count || 0)))
    .slice(0, 60)
    .map((r) => ({
      slug: r.slug,
      label: r.label,
      ...optionalTrackTerm(r),
      pin_count: Number(r.pin_count || 0),
      ...(r.daily_save_velocity != null ? { daily_save_velocity: r.daily_save_velocity } : {}),
      taxonomy_status: r.taxonomy_status || 'pending'
    }));

  return {
    category_capsules,
    tabs: {
      hierarchy_tree,
      top_interests,
      arbitrage_gaps,
      cross_surface_matrix: {
        rows: crossRows,
        pairs: slimPairs
      },
      unmapped_emerging: {
        zero_annotation_pins_count: Math.max(0, Number(zeroAnnotationPinsCount || 0)),
        unmapped_count: unmappedRows.filter((r) => r.taxonomy_status === 'unmapped').length,
        pending_count: unmappedRows.filter((r) => r.taxonomy_status !== 'unmapped').length,
        terms: unmapped_terms
      }
    }
  };
}
