/**
 * src/modules/keywords/scoped-taxonomy-tuples.mjs
 *
 * Mined 2-Tag Pair & 3-Tag Triplet Taxonomy Enrichment (`< 120 LOC`, 0 SCCs).
 * Attaches Honest Anchor Volume with explicit provenance (`direct` mapped phrase vs
 * `constituent` peak-tag fallback vs `none`) — never fabricating synthetic compound volumes.
 */

import { resolveRowTaxonomyBranch } from '../../domain/taxonomy-tree.mjs';
import { round1, buildTaxonomyEntrySummary } from './taxonomy-sql-shared.mjs';
import { cmpVel, formatTaxFields, pickBestConstituentTaxonomy } from './campaign-taxonomy-helpers.mjs';

export function buildTokenMeta(slug) {
  const parts = slug.split('-').filter(Boolean);
  return { slug, padded: `-${slug}-`, parts, tokenSet: parts.length > 1 ? new Set(parts) : null };
}

export function isRedundantPairMeta(a, b) {
  if (a.slug === b.slug || b.padded.includes(a.padded) || a.padded.includes(b.padded)) return true;
  if (a.parts.length >= 2 && a.parts.length <= b.parts.length && b.tokenSet) {
    let ok = true;
    for (let i = 0; i < a.parts.length; i++) if (!b.tokenSet.has(a.parts[i])) { ok = false; break; }
    if (ok) return true;
  }
  if (b.parts.length >= 2 && b.parts.length <= a.parts.length && a.tokenSet) {
    let ok = true;
    for (let i = 0; i < b.parts.length; i++) if (!a.tokenSet.has(b.parts[i])) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}

function candLess(x, y) {
  if (x.velRank !== y.velRank) return x.velRank < y.velRank;
  if (x.cnt !== y.cnt) return x.cnt < y.cnt;
  return x.lift < y.lift;
}

export function candDesc(x, y) {
  return (y.velRank - x.velRank) || (y.cnt - x.cnt) || (y.lift - x.lift);
}

export function pushBoundedMinHeap(heap, cap, item) {
  if (heap.length < cap) {
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (!candLess(heap[idx], heap[p])) break;
      const tmp = heap[p]; heap[p] = heap[idx]; heap[idx] = tmp; idx = p;
    }
    return;
  }
  if (!candLess(heap[0], item)) return;
  heap[0] = item;
  let idx = 0;
  const len = heap.length;
  while (true) {
    let best = idx;
    const l = (idx << 1) + 1;
    const r = l + 1;
    if (l < len && candLess(heap[l], heap[best])) best = l;
    if (r < len && candLess(heap[r], heap[best])) best = r;
    if (best === idx) break;
    const tmp = heap[idx]; heap[idx] = heap[best]; heap[best] = tmp; idx = best;
  }
}

export function collectTupleDirectLookupSlugs(rawPairs, rawTriplets, { maxPairs = 120, maxTriplets = 80 } = {}) {
  const out = new Set();
  for (const p of (Array.isArray(rawPairs) ? rawPairs : []).slice(0, maxPairs)) {
    if (Array.isArray(p.slugs) && p.slugs.length === 2) {
      out.add(`${p.slugs[0]}-${p.slugs[1]}`);
      out.add(`${p.slugs[1]}-${p.slugs[0]}`);
    }
  }
  for (const t of (Array.isArray(rawTriplets) ? rawTriplets : []).slice(0, maxTriplets)) {
    if (Array.isArray(t.slugs) && t.slugs.length === 3) {
      out.add(`${t.slugs[0]}-${t.slugs[1]}-${t.slugs[2]}`);
    }
  }
  return Array.from(out);
}

export function formatMinedTuplesWithTaxonomy(rawTuples, taxSummaryBySlug, { totalScopedPins = 0, tupleSize = 2, includeKwCount = false } = {}) {
  const safeTotal = Math.max(0, Number(totalScopedPins || 0));
  const prefix = tupleSize === 3 ? 'triplet' : 'pair';
  return (Array.isArray(rawTuples) ? rawTuples : []).map((rec) => {
    const slugs = rec.slugs;
    const tags = rec.tags;
    let directTax = null;
    if (slugs.length === 2) {
      const c1 = taxSummaryBySlug.get(`${slugs[0]}-${slugs[1]}`);
      const c2 = taxSummaryBySlug.get(`${slugs[1]}-${slugs[0]}`);
      if (c1?.taxonomy_status === 'mapped' && c1.search_volume != null) directTax = c1;
      else if (c2?.taxonomy_status === 'mapped' && c2.search_volume != null) directTax = c2;
      else if (c1?.taxonomy_status === 'mapped') directTax = c1;
      else if (c2?.taxonomy_status === 'mapped') directTax = c2;
    } else if (slugs.length === 3) {
      const c3 = taxSummaryBySlug.get(`${slugs[0]}-${slugs[1]}-${slugs[2]}`);
      if (c3?.taxonomy_status === 'mapped') directTax = c3;
    }

    const peakTax = pickBestConstituentTaxonomy(slugs, taxSummaryBySlug, tags);
    const useDirectVol = Boolean(directTax?.taxonomy_status === 'mapped' && directTax.search_volume != null);
    const chosenTax = directTax?.taxonomy_status === 'mapped'
      ? { ...directTax, is_peak_tag_taxonomy: false, peak_tag_label: null }
      : peakTax;
    const anchorVol = useDirectVol ? directTax.search_volume : (peakTax.search_volume ?? null);
    const anchorSource = useDirectVol ? 'direct' : (peakTax.search_volume != null ? 'constituent' : 'none');
    const anchorLabel = useDirectVol ? null : (peakTax.search_volume != null ? (peakTax.peak_tag_label || null) : null);
    const branch = resolveRowTaxonomyBranch(chosenTax);
    const pc = Number(rec.pin_count || 0);
    const tomb = Number(rec.tombstoned_count || 0);

    return {
      key: `${prefix}:${slugs.join('||')}`,
      tuple_size: tupleSize,
      label: tags.join(' + '),
      tags,
      slugs,
      pin_count: pc,
      share_pct: safeTotal > 0 ? round1((pc / safeTotal) * 100) : 0,
      ...(tomb > 0 ? { tombstoned_count: tomb } : {}),
      daily_save_velocity: rec.velocity_sum ?? null,
      velocity_avg: rec.velocity_avg ?? null,
      total_saves: Number(rec.total_saves || 0),
      avg_saves: rec.avg_saves ?? null,
      domain_count: Number(rec.domain_count || 0),
      ...(includeKwCount ? { kw_count: Number(rec.kw_count || 0) } : {}),
      lift: Number(rec.lift || 0),
      anchor_volume: anchorVol,
      anchor_volume_source: anchorSource,
      ...(anchorLabel ? { anchor_volume_label: anchorLabel } : {}),
      search_volume: anchorVol,
      is_peak_tag_taxonomy: anchorSource === 'constituent',
      peak_tag_label: anchorLabel,
      ...(branch ? { branch } : {}),
      ...formatTaxFields(chosenTax)
    };
  }).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || (b.lift - a.lift) || (b.total_saves - a.total_saves));
}

export function buildSingleTagTaxonomyMapEntry(slug, entry) {
  return buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at);
}
