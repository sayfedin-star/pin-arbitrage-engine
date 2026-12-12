/**
 * src/modules/keywords/keyword-visual-intelligence.mjs
 *
 * Pure Keyword Visual Intelligence & In-Memory Taxonomy Aggregator (`< 210 LOC`, 0 SCCs)
 * extracted from `campaign-taxonomy-helpers.mjs` with strict single-pass slugification (`S3-3`).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { buildUnifiedCategoryTrees } from '../../domain/taxonomy-tree.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { round1, buildTaxonomyEntrySummary } from './taxonomy-sql-shared.mjs';
import {
  cmpVel,
  formatTaxFields,
  resolveDomainRowTaxonomySummary,
  isRedundantSubstringTagCombo,
  pickBestConstituentTaxonomy
} from './campaign-taxonomy-helpers.mjs';

function extractPinTagList(pin) {
  const raw = pin?.visual_annotations || pin?.annotations || pin?.metadata?.visual_annotations || [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const rawStr = (typeof item === 'string' ? item : toSafePrimitiveString(item?.name || item?.label || item?.term || '')).trim();
    const slug = rawStr.length >= 2 ? slugifyInterestTerm(rawStr) : '';
    if (!slug || seen.has(slug)) continue;
    const str = decodeHtmlEntities(rawStr).trim() || rawStr;
    seen.add(slug);
    out.push({ tag: formatTagTitleCase(str), slug });
  }
  return out;
}

function formatVelMetrics(rec) {
  const velSum = rec.vel_n > 0 ? round1(rec.vel_sum) : null;
  const velAvg = rec.vel_n > 0 ? round1(rec.vel_sum / rec.vel_n) : null;
  return {
    total_saves: Math.round(rec.total_saves),
    avg_saves: rec.saves_n > 0 ? Math.round(rec.total_saves / rec.saves_n) : null,
    daily_save_velocity: velSum, daily_save_velocity_sum: velSum,
    daily_save_velocity_avg: velAvg, avg_daily_velocity: velAvg, avg_velocity: velAvg
  };
}

export function buildKeywordVisualIntelligenceAndTaxonomy({
  keyword = null, currentPins = [], expansions = [], taxonomyMap = new Map()
} = {}) {
  const dictionaryEntries = {};
  const taxSummaryMap = new Map();
  let maxUpdatedMs = 0; let mappedCount = 0; let unmappedCount = 0;

  for (const [slug, entry] of (taxonomyMap instanceof Map ? taxonomyMap.entries() : [])) {
    const s = buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at);
    taxSummaryMap.set(slug, s);
    if (s.taxonomy_status === 'mapped') mappedCount++;
    else if (s.taxonomy_status === 'unmapped') unmappedCount++;
    const ts = s.taxonomy_updated_at ? Date.parse(s.taxonomy_updated_at) : 0;
    if (Number.isFinite(ts) && ts > maxUpdatedMs) maxUpdatedMs = ts;
    dictionaryEntries[slug] = {
      slug, name: decodeHtmlEntities(toSafePrimitiveString(entry?.payload?.name || entry?.payload?.key || slug)).trim() || slug,
      mapped: s.mapped, interest_id: s.interest_id, canonical_url: s.canonical_url, ...formatTaxFields(s),
      updated_at: s.taxonomy_updated_at
    };
  }

  const organicPins = Array.isArray(currentPins) ? currentPins : [];
  const totalN = organicPins.length;
  const pinMetricsByKey = new Map();
  const tagStats = new Map();
  const pairStats = new Map();
  const tripletStats = new Map();

  for (const pin of organicPins) {
    const pid = String(pin?.pin_id || '').trim();
    const saves = toNullableNumber(pin?.save_count);
    const vel = toNullableNumber(pin?.daily_save_velocity);
    if (pid && !pinMetricsByKey.has(pid)) pinMetricsByKey.set(pid, { saves, vel });
    const tags = extractPinTagList(pin);
    if (tags.length === 0) continue;
    const cappedPair = tags.slice(0, 10).sort((a, b) => a.slug.localeCompare(b.slug));
    const cappedTrip = tags.slice(0, 7).sort((a, b) => a.slug.localeCompare(b.slug));
    const touch = (map, key, init) => {
      let rec = map.get(key);
      if (!rec) { rec = { ...init, pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pin_ids: [], pin_key_set: new Set() }; map.set(key, rec); }
      rec.pin_count += 1;
      if (saves !== null) { rec.total_saves += saves; rec.saves_n += 1; }
      if (vel !== null && vel >= 0) { rec.vel_sum += vel; rec.vel_n += 1; }
      if (pid) { rec.pin_key_set.add(pid); if (rec.pin_ids.length < 48) rec.pin_ids.push(pid); }
    };
    for (const t of tags) touch(tagStats, t.slug, { tag: t.tag, slug: t.slug });
    for (let i = 0; i < cappedPair.length; i++) {
      for (let j = i + 1; j < cappedPair.length; j++) touch(pairStats, `${cappedPair[i].slug}||${cappedPair[j].slug}`, { key: `${cappedPair[i].slug}||${cappedPair[j].slug}`, tag_a: cappedPair[i].tag, tag_b: cappedPair[j].tag, slugs: [cappedPair[i].slug, cappedPair[j].slug] });
    }
    for (let i = 0; i < cappedTrip.length; i++) {
      for (let j = i + 1; j < cappedTrip.length; j++) {
        for (let k = j + 1; k < cappedTrip.length; k++) {
          const k3 = `${cappedTrip[i].slug}||${cappedTrip[j].slug}||${cappedTrip[k].slug}`;
          touch(tripletStats, k3, { key: k3, tags: [cappedTrip[i].tag, cappedTrip[j].tag, cappedTrip[k].tag], slugs: [cappedTrip[i].slug, cappedTrip[j].slug, cappedTrip[k].slug] });
        }
      }
    }
  }

  const nPlus4 = totalN + 4;
  const byVelPinLift = (a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.lift ?? 0) - (a.lift ?? 0));

  const topAnnotations = Array.from(tagStats.values()).map((rec) => {
    const tax = taxSummaryMap.get(rec.slug) || buildTaxonomyEntrySummary(rec.slug, null, null);
    return {
      tag: rec.tag, label: rec.tag, slug: rec.slug, tags: [rec.tag], slugs: [rec.slug],
      pin_count: rec.pin_count, share_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      ...formatVelMetrics(rec), interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax), pin_ids: rec.pin_ids
    };
  }).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)));

  const powerPairs = Array.from(pairStats.values()).filter((r) => r.pin_count >= 2 && !isRedundantSubstringTagCombo(r.slugs)).map((rec) => {
    const [fa, fb] = rec.slugs.map((s) => tagStats.get(s)?.pin_count || 1);
    const directTax = taxSummaryMap.get(`${rec.slugs[0]}-${rec.slugs[1]}`);
    const tax = (directTax && directTax.taxonomy_status === 'mapped')
      ? { ...directTax, is_peak_tag_taxonomy: false, peak_tag_label: null }
      : pickBestConstituentTaxonomy(rec.slugs, taxSummaryMap, [rec.tag_a, rec.tag_b]);
    return {
      key: rec.key, label: `${rec.tag_a} + ${rec.tag_b}`, tag_a: rec.tag_a, tag_b: rec.tag_b,
      tags: [rec.tag_a, rec.tag_b], slugs: rec.slugs, pin_count: rec.pin_count,
      support_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      lift: Math.round((((rec.pin_count + 1) * nPlus4) / ((fa + 2) * (fb + 2))) * 100) / 100,
      ...formatVelMetrics(rec), ...formatTaxFields(tax),
      is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, pin_ids: rec.pin_ids
    };
  }).sort(byVelPinLift).slice(0, 60);

  const powerTriplets = Array.from(tripletStats.values()).filter((r) => r.pin_count >= 2 && !isRedundantSubstringTagCombo(r.slugs)).map((rec) => {
    const [fa, fb, fc] = rec.slugs.map((s) => tagStats.get(s)?.pin_count || 1);
    const tax = pickBestConstituentTaxonomy(rec.slugs, taxSummaryMap, rec.tags);
    return {
      key: rec.key, label: rec.tags.join(' + '), tags: rec.tags, slugs: rec.slugs, pin_count: rec.pin_count,
      support_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      lift: Math.round((((rec.pin_count + 1) * nPlus4 * nPlus4) / ((fa + 2) * (fb + 2) * (fc + 2))) * 100) / 100,
      ...formatVelMetrics(rec), ...formatTaxFields(tax),
      is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, pin_ids: rec.pin_ids
    };
  }).sort(byVelPinLift).slice(0, 40);

  const enrichedExpansions = (Array.isArray(expansions) ? expansions : []).map((exp) => {
    const slug = slugifyInterestTerm(exp.expanded_term || exp.display_label || '');
    const rawTax = slug ? (taxSummaryMap.get(slug) || buildTaxonomyEntrySummary(slug, null, null)) : null;
    const tax = slug ? resolveDomainRowTaxonomySummary(slug, rawTax, exp) : null;
    if (slug && tax && tax.taxonomy_status === 'mapped' && (!taxSummaryMap.has(slug) || taxSummaryMap.get(slug)?.taxonomy_status !== 'mapped')) {
      taxSummaryMap.set(slug, tax);
      dictionaryEntries[slug] = {
        slug, name: decodeHtmlEntities(toSafePrimitiveString(exp.display_label || exp.expanded_term || slug)).trim() || slug,
        mapped: true, interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax),
        updated_at: tax.taxonomy_updated_at
      };
    }
    return {
      ...exp, slug: slug || '',
      search_volume: tax?.search_volume ?? (exp.search_volume != null ? Number(exp.search_volume) : null),
      interest_id: tax?.interest_id || exp.interest_id || null, idea_url: tax?.canonical_url || exp.idea_url || null,
      category_tree: tax?.category_tree || '', category_tree_links: tax?.category_tree_links || [],
      parent_branch: tax?.parent_branch || '', display_links: tax?.display_links || [],
      is_standalone: Boolean(tax?.is_standalone), standalone_url: tax?.standalone_url || null,
      taxonomy_status: tax?.taxonomy_status || 'pending', updated_at: tax?.taxonomy_updated_at || null, taxonomy_updated_at: tax?.taxonomy_updated_at || null
    };
  });

  const treeRows = topAnnotations.map((row) => ({ ...row, pin_keys: tagStats.get(row.slug)?.pin_key_set || [] }));
  const seenTree = new Set(treeRows.map((r) => r.slug));
  const seedSlug = keyword?.keyword ? slugifyInterestTerm(keyword.keyword) : '';
  if (seedSlug) {
    const seedTax = resolveDomainRowTaxonomySummary(seedSlug, taxSummaryMap.get(seedSlug) || null, keyword);
    if (seedTax.taxonomy_status === 'mapped' && (!taxSummaryMap.has(seedSlug) || taxSummaryMap.get(seedSlug)?.taxonomy_status !== 'mapped')) {
      taxSummaryMap.set(seedSlug, seedTax);
      dictionaryEntries[seedSlug] = {
        slug: seedSlug, name: toSafePrimitiveString(keyword.keyword).trim() || seedSlug,
        mapped: true, interest_id: seedTax.interest_id, canonical_url: seedTax.canonical_url, ...formatTaxFields(seedTax),
        updated_at: seedTax.taxonomy_updated_at
      };
    }
    if (!seenTree.has(seedSlug) && taxSummaryMap.has(seedSlug)) {
      seenTree.add(seedSlug);
      treeRows.push({ slug: seedSlug, label: toSafePrimitiveString(keyword.keyword).trim() || seedSlug, pin_count: 0, daily_save_velocity: null, pin_keys: [], ...formatTaxFields(taxSummaryMap.get(seedSlug)) });
    }
  }
  for (const exp of enrichedExpansions) {
    if (!exp.slug || seenTree.has(exp.slug)) continue;
    seenTree.add(exp.slug);
    treeRows.push({ ...exp, label: exp.display_label || exp.expanded_term || exp.slug, pin_count: 0, daily_save_velocity: null, pin_keys: [] });
  }
  const { category_trees, taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeRows, { pinMetricsByKey });
  const allTrackedSlugs = new Set([...tagStats.keys(), ...(seedSlug ? [seedSlug] : []), ...enrichedExpansions.map((e) => e.slug).filter(Boolean)]);
  mappedCount = 0; unmappedCount = 0;
  for (const s of allTrackedSlugs) {
    const st = taxSummaryMap.get(s)?.taxonomy_status;
    if (st === 'mapped') mappedCount++;
    else if (st === 'unmapped') unmappedCount++;
  }

  return {
    expansions: enrichedExpansions,
    taxonomy_explorer: {
      last_updated_at: maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null,
      mapped_count: mappedCount, unmapped_count: unmappedCount,
      standalone_count: taxonomy_hierarchy.standalone.annotation_count,
      pending_count: Math.max(0, allTrackedSlugs.size - mappedCount - unmappedCount),
      category_trees, taxonomy_hierarchy, dictionary_entries: dictionaryEntries
    },
    visual_intelligence: { top_annotations: topAnnotations, power_pairs: powerPairs, power_triplets: powerTriplets }
  };
}
