/**
 * src/modules/keywords/campaign-taxonomy-service.mjs
 *
 * Campaign 6-Surface Taxonomy & Intelligence Service + Keyword Studio Visual Intelligence
 * Enrichment (`< 400 LOC`, 0 live Pinterest HTTP calls on GET, 0 dominant_colors).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, resolveVerifiedFolder } from '../workspaces/context.mjs';
import { getInterestTaxonomyCacheEntries, isInterestTaxonomyFresh, isPgProgrammingError } from './trends-cache.mjs';
import { formatFolderRow } from './folders-read.mjs';
import { sanitizeVisualAnnotationsWire } from './displaced-and-tombstones.mjs';
import {
  VALID_CAMPAIGN_TAXONOMY_SURFACES, round1, buildTaxonomyEntrySummary, buildCategoryTreesFromRows,
  queryCampaignSurfaceCounts, queryCampaignSurfaceAnnotations, queryCampaignMatrixNgrams,
  queryCampaignKeywordsAndPivots, queryCampaignTaxonomyMatchingPins
} from './campaign-taxonomy-sql.mjs';

const VALID_EXPLORER_SORTS = new Set(['velocity', 'volume', 'pins', 'pin_count', 'saves', 'keywords', 'keyword_overlap']);

const formatTaxFields = (tax) => ({
  search_volume: tax.search_volume, category_tree: tax.category_tree, category_tree_links: tax.category_tree_links,
  taxonomy_status: tax.taxonomy_status, updated_at: tax.taxonomy_updated_at, taxonomy_updated_at: tax.taxonomy_updated_at
});

function pickBestConstituentTaxonomy(slugs, taxSummaryMap) {
  let best = null;
  for (const s of slugs) {
    const info = taxSummaryMap.get(s);
    if (!info) continue;
    if (!best || (info.taxonomy_status === 'mapped' && best.taxonomy_status !== 'mapped') ||
      (info.taxonomy_status === 'mapped' && best.taxonomy_status === 'mapped' && (info.search_volume ?? -1) > (best.search_volume ?? -1))) {
      best = info;
    }
  }
  return best || buildTaxonomyEntrySummary(slugs[0] || '', null, null);
}

function extractPinTagList(pin) {
  const raw = pin?.visual_annotations || pin?.annotations || pin?.metadata?.visual_annotations || [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const str = decodeHtmlEntities(typeof item === 'string' ? item : toSafePrimitiveString(item?.name || item?.label || item?.term || '')).trim();
    const slug = str.length >= 2 ? slugifyInterestTerm(str) : '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ tag: formatTagTitleCase(str), slug });
  }
  return out;
}

function formatVelMetrics(rec) {
  const velAvg = rec.vel_n > 0 ? round1(rec.vel_sum / rec.vel_n) : null;
  return {
    total_saves: Math.round(rec.total_saves),
    avg_saves: rec.saves_n > 0 ? Math.round(rec.total_saves / rec.saves_n) : null,
    daily_save_velocity: round1(rec.vel_sum),
    daily_save_velocity_sum: round1(rec.vel_sum),
    daily_save_velocity_avg: velAvg,
    avg_daily_velocity: velAvg,
    avg_velocity: velAvg
  };
}

/**
 * Builds enriched `visual_intelligence` (`top_annotations`, `power_pairs`, `power_triplets`)
 * and `taxonomy_explorer` (`{ last_updated_at, dictionary_entries }`) for Keyword SERP Studio.
 */
export function buildKeywordVisualIntelligenceAndTaxonomy({
  keyword = null, currentPins = [], expansions = [], taxonomyMap = new Map()
} = {}) {
  const dictionaryEntries = {};
  const taxSummaryMap = new Map();
  let maxUpdatedMs = 0;
  let mappedCount = 0;
  let unmappedCount = 0;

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
      related_interests: Array.isArray(entry?.payload?.related_interests) ? entry.payload.related_interests : [],
      ideas_pivots: Array.isArray(entry?.payload?.ideas_pivots) ? entry.payload.ideas_pivots : [],
      updated_at: s.taxonomy_updated_at
    };
  }

  const organicPins = Array.isArray(currentPins) ? currentPins : [];
  const totalN = organicPins.length;
  const tagStats = new Map();
  const pairStats = new Map();
  const tripletStats = new Map();

  for (const pin of organicPins) {
    const tags = extractPinTagList(pin);
    if (tags.length === 0) continue;
    const pid = String(pin.pin_id || '').trim();
    const saves = toNullableNumber(pin.save_count);
    const vel = toNullableNumber(pin.daily_save_velocity);
    const cappedPair = tags.slice(0, 10).sort((a, b) => a.slug.localeCompare(b.slug));
    const cappedTrip = tags.slice(0, 7).sort((a, b) => a.slug.localeCompare(b.slug));
    const accum = (rec) => {
      rec.pin_count += 1;
      if (saves !== null) { rec.total_saves += saves; rec.saves_n += 1; }
      if (vel !== null && vel >= 0) { rec.vel_sum += vel; rec.vel_n += 1; }
      if (pid && rec.pin_ids.length < 48) rec.pin_ids.push(pid);
    };
    const touch = (map, key, init) => { let rec = map.get(key); if (!rec) { rec = { ...init, pin_count: 0, total_saves: 0, saves_n: 0, vel_sum: 0, vel_n: 0, pin_ids: [] }; map.set(key, rec); } accum(rec); };

    for (const t of tags) touch(tagStats, t.slug, { tag: t.tag, slug: t.slug });
    for (let i = 0; i < cappedPair.length; i++) {
      for (let j = i + 1; j < cappedPair.length; j++) {
        const [a, b] = [cappedPair[i], cappedPair[j]];
        touch(pairStats, `${a.slug}||${b.slug}`, { key: `${a.slug}||${b.slug}`, tag_a: a.tag, tag_b: b.tag, slugs: [a.slug, b.slug] });
      }
    }
    for (let i = 0; i < cappedTrip.length; i++) {
      for (let j = i + 1; j < cappedTrip.length; j++) {
        for (let k = j + 1; k < cappedTrip.length; k++) {
          const [a, b, c] = [cappedTrip[i], cappedTrip[j], cappedTrip[k]];
          const key = `${a.slug}||${b.slug}||${c.slug}`;
          touch(tripletStats, key, { key, tags: [a.tag, b.tag, c.tag], slugs: [a.slug, b.slug, c.slug] });
        }
      }
    }
  }

  const nPlus4 = totalN + 4;
  const byVelPinLift = (a, b) => (b.daily_save_velocity - a.daily_save_velocity) || (b.pin_count - a.pin_count) || ((b.lift ?? 0) - (a.lift ?? 0));

  const topAnnotations = Array.from(tagStats.values()).map((rec) => {
    const tax = taxSummaryMap.get(rec.slug) || buildTaxonomyEntrySummary(rec.slug, null, null);
    return {
      tag: rec.tag, label: rec.tag, slug: rec.slug, tags: [rec.tag], slugs: [rec.slug],
      pin_count: rec.pin_count, share_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      ...formatVelMetrics(rec), interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax), pin_ids: rec.pin_ids
    };
  }).sort((a, b) => (b.daily_save_velocity - a.daily_save_velocity) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1))).slice(0, 60);

  const powerPairs = Array.from(pairStats.values()).filter((r) => r.pin_count >= 2).map((rec) => {
    const [fa, fb] = rec.slugs.map((s) => tagStats.get(s)?.pin_count || 1);
    const tax = taxSummaryMap.get(slugifyInterestTerm(`${rec.tag_a} ${rec.tag_b}`)) || pickBestConstituentTaxonomy(rec.slugs, taxSummaryMap);
    return {
      key: rec.key, label: `${rec.tag_a} + ${rec.tag_b}`, tag_a: rec.tag_a, tag_b: rec.tag_b,
      tags: [rec.tag_a, rec.tag_b], slugs: rec.slugs, pin_count: rec.pin_count,
      support_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      lift: Math.round((((rec.pin_count + 1) * nPlus4) / ((fa + 2) * (fb + 2))) * 100) / 100,
      ...formatVelMetrics(rec), ...formatTaxFields(tax), pin_ids: rec.pin_ids
    };
  }).sort(byVelPinLift).slice(0, 60);

  const powerTriplets = Array.from(tripletStats.values()).filter((r) => r.pin_count >= 2).map((rec) => {
    const [fa, fb, fc] = rec.slugs.map((s) => tagStats.get(s)?.pin_count || 1);
    const tax = pickBestConstituentTaxonomy(rec.slugs, taxSummaryMap);
    return {
      key: rec.key, label: rec.tags.join(' + '), tags: rec.tags, slugs: rec.slugs, pin_count: rec.pin_count,
      support_pct: totalN > 0 ? Math.round((rec.pin_count / totalN) * 100) : 0,
      lift: Math.round((((rec.pin_count + 1) * nPlus4 * nPlus4) / ((fa + 2) * (fb + 2) * (fc + 2))) * 100) / 100,
      ...formatVelMetrics(rec), ...formatTaxFields(tax), pin_ids: rec.pin_ids
    };
  }).sort(byVelPinLift).slice(0, 40);

  const enrichedExpansions = (Array.isArray(expansions) ? expansions : []).map((exp) => {
    const slug = slugifyInterestTerm(exp.expanded_term || exp.display_label || '');
    const tax = slug ? (taxSummaryMap.get(slug) || buildTaxonomyEntrySummary(slug, null, null)) : null;
    return {
      ...exp, slug: slug || '',
      search_volume: tax?.search_volume ?? (exp.search_volume != null ? Number(exp.search_volume) : null),
      interest_id: tax?.interest_id || exp.interest_id || null,
      idea_url: tax?.canonical_url || exp.idea_url || null,
      category_tree: tax?.category_tree || '', category_tree_links: tax?.category_tree_links || [],
      taxonomy_status: tax?.taxonomy_status || 'pending', updated_at: tax?.taxonomy_updated_at || null, taxonomy_updated_at: tax?.taxonomy_updated_at || null
    };
  });

  const allTrackedSlugs = new Set([
    ...tagStats.keys(),
    ...(keyword?.keyword ? [slugifyInterestTerm(keyword.keyword)].filter(Boolean) : []),
    ...enrichedExpansions.map((e) => e.slug).filter(Boolean)
  ]);

  return {
    expansions: enrichedExpansions,
    taxonomy_explorer: {
      last_updated_at: maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null,
      mapped_count: mappedCount, unmapped_count: unmappedCount,
      pending_count: Math.max(0, allTrackedSlugs.size - mappedCount - unmappedCount),
      dictionary_entries: dictionaryEntries
    },
    visual_intelligence: { top_annotations: topAnnotations, power_pairs: powerPairs, power_triplets: powerTriplets }
  };
}

/**
 * Campaign 6-Surface `Taxonomy & Intelligence` GET Service (`0` live HTTP calls).
 */
export async function getCampaignTaxonomyIntelligence(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', tree = '', q = '',
  sort = 'velocity', page = 1, limit = 25, verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const cleanSurface = String(surface || 'all').trim().toLowerCase() || 'all';
  if (!VALID_CAMPAIGN_TAXONOMY_SURFACES.includes(cleanSurface)) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${VALID_CAMPAIGN_TAXONOMY_SURFACES.join(', ')}`);
  }
  const safeSort = VALID_EXPLORER_SORTS.has(String(sort || '').trim().toLowerCase()) ? String(sort).trim().toLowerCase() : 'velocity';
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 25));
  const cleanTree = decodeHtmlEntities(toSafePrimitiveString(tree)).trim().toLowerCase();
  const cleanQ = decodeHtmlEntities(toSafePrimitiveString(q)).trim().toLowerCase();
  const pinSurface = cleanSurface === 'keywords_pivots' ? 'all' : cleanSurface;

  const [wsRows, surfaceCounts, annotationRows, ngramRaw, kwPivotData] = await Promise.all([
    sql`SELECT extraction_targets FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; }),
    queryCampaignSurfaceCounts(sql, { fid, wid }),
    queryCampaignSurfaceAnnotations(sql, { fid, wid, surface: pinSurface }),
    queryCampaignMatrixNgrams(sql, { fid, wid, surface: pinSurface }),
    queryCampaignKeywordsAndPivots(sql, { fid, wid })
  ]);

  const formattedFolder = formatFolderRow(
    { ...folderRow, ws_extraction_targets: wsRows?.[0]?.extraction_targets ?? folderRow?.ws_extraction_targets }, wid
  );

  const taxSummaryBySlug = new Map();
  let maxUpdatedMs = 0;
  const trackTs = (iso) => { const ms = iso ? Date.parse(iso) : 0; if (Number.isFinite(ms) && ms > maxUpdatedMs) maxUpdatedMs = ms; };

  const trackedKwSlugSet = new Set(kwPivotData.keywords.map((k) => String(k.slug || slugifyInterestTerm(k.term || '')).trim()).filter(Boolean));
  const annRowsBySlug = new Map();
  const formattedAnnRows = (Array.isArray(annotationRows) ? annotationRows : []).map((r) => {
    const slug = String(r.slug || '').trim();
    const tax = buildTaxonomyEntrySummary(slug, r.taxonomy_payload, r.taxonomy_updated_at);
    taxSummaryBySlug.set(slug, tax);
    trackTs(tax.taxonomy_updated_at);
    const label = formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(r.sample_tag || slug)).trim() || slug);
    const velSum = round1(r.velocity_sum);
    const velAvg = toNullableNumber(r.velocity_avg);
    const kwCount = Number(r.kw_count || 0);
    const row = {
      key: `ann:${slug}`, label, tag: label, slug, source_kind: 'annotation', source_type: 'annotation',
      pin_count: Number(r.pin_count || 0), kw_count: kwCount, keyword_overlap_count: kwCount,
      is_tracked_keyword: trackedKwSlugSet.has(slug),
      avg_saves: toNullableNumber(r.avg_saves), total_saves: Number(r.total_saves || 0),
      daily_save_velocity: velSum, velocity_sum: velSum, avg_daily_velocity: velAvg, avg_velocity: velAvg, velocity_avg: velAvg,
      interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax),
      routing_status: null, tags: [label], slugs: [slug], needsRemotePins: true
    };
    annRowsBySlug.set(slug, row);
    return row;
  });

  const kwPivotRows = [];
  const kwPivotBySlug = new Map();
  const pushPivot = (raw, sourceType) => {
    const slug = String(raw.slug || slugifyInterestTerm(raw.term || '')).trim();
    if (!slug) return;
    const tax = buildTaxonomyEntrySummary(slug, raw.taxonomy_payload, raw.taxonomy_updated_at);
    if (!taxSummaryBySlug.has(slug) || (taxSummaryBySlug.get(slug)?.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped')) {
      taxSummaryBySlug.set(slug, tax);
    }
    trackTs(tax.taxonomy_updated_at);
    const isKw = sourceType === 'tracked_keyword';
    const candVol = tax.search_volume ?? toNullableNumber(raw.search_volume);
    const candInterestId = tax.interest_id || raw.interest_id || null;
    const candUrl = tax.canonical_url || sanitizeHttpUrl(toSafePrimitiveString(raw.idea_url || ''), { pinterestBase: true }) || null;
    const existing = kwPivotBySlug.get(slug);
    if (existing) {
      if (!existing.sources.includes(sourceType)) existing.sources.push(sourceType);
      if (isKw) {
        existing.source_kind = 'keyword'; existing.source_type = 'tracked_keyword'; existing.is_tracked_keyword = true;
        existing.kw_count = Math.max(1, existing.kw_count); existing.keyword_overlap_count = existing.kw_count;
      }
      const prevVol = existing.search_volume;
      if (existing.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped') Object.assign(existing, formatTaxFields(tax));
      if (existing.search_volume == null) existing.search_volume = prevVol ?? candVol;
      if (!existing.interest_id && candInterestId) existing.interest_id = candInterestId;
      if (!existing.canonical_url && candUrl) existing.canonical_url = candUrl;
      return;
    }
    const ann = annRowsBySlug.get(slug);
    const label = decodeHtmlEntities(toSafePrimitiveString(raw.display_label || raw.term || slug)).trim() || slug;
    const kwCount = isKw ? Math.max(1, ann ? ann.kw_count : 1) : (ann ? ann.kw_count : 0);
    const velSum = ann ? ann.daily_save_velocity : 0;
    const velAvg = ann ? ann.avg_velocity : null;
    const row = {
      key: `kwp:${slug}`, label, tag: label, slug, source_kind: isKw ? 'keyword' : 'pivot', source_type: sourceType, sources: [sourceType],
      pin_count: ann ? ann.pin_count : 0, kw_count: kwCount, keyword_overlap_count: kwCount,
      is_tracked_keyword: isKw || trackedKwSlugSet.has(slug),
      avg_saves: ann ? ann.avg_saves : null, total_saves: ann ? ann.total_saves : 0,
      daily_save_velocity: velSum, velocity_sum: velSum, avg_daily_velocity: velAvg, avg_velocity: velAvg, velocity_avg: velAvg,
      interest_id: candInterestId, canonical_url: candUrl, ...formatTaxFields(tax), search_volume: candVol,
      routing_status: raw.routing_status || (isKw ? 'tracked_keyword' : null),
      tags: [label], slugs: [slug], needsRemotePins: true
    };
    kwPivotBySlug.set(slug, row);
    kwPivotRows.push(row);
  };
  for (const kw of kwPivotData.keywords) pushPivot(kw, 'tracked_keyword');
  for (const ex of kwPivotData.expansions) pushPivot(ex, ex.source_type || 'expansion');

  const combPairSlugs = ngramRaw.pairs.map((p) => slugifyInterestTerm(`${p.tag_a} ${p.tag_b}`)).filter(Boolean);
  if (combPairSlugs.length > 0) {
    const extraTax = await getInterestTaxonomyCacheEntries(sql, combPairSlugs, { country: 'US' });
    for (const [slug, entry] of extraTax.entries()) {
      if (!taxSummaryBySlug.has(slug)) {
        const s = buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at);
        taxSummaryBySlug.set(slug, s);
        trackTs(s.taxonomy_updated_at);
      }
    }
  }

  const pairs = ngramRaw.pairs.map((p) => {
    const [tagA, tagB] = [p.tag_a || p.slug_a, p.tag_b || p.slug_b].map((x) => formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(x))));
    const combSlug = slugifyInterestTerm(`${tagA} ${tagB}`);
    const tax = taxSummaryBySlug.get(combSlug) || pickBestConstituentTaxonomy([p.slug_a, p.slug_b], taxSummaryBySlug);
    const nPlus4 = Number(p.total_n || 1) + 4;
    const velAvg = toNullableNumber(p.velocity_avg);
    return {
      key: `pair:${p.slug_a}||${p.slug_b}`, label: `${tagA} + ${tagB}`, slug: combSlug || p.slug_a,
      tag_a: tagA, tag_b: tagB, tags: [tagA, tagB], slugs: [p.slug_a, p.slug_b], pin_count: Number(p.pin_count || 0), kw_count: 0,
      lift: Math.round((((Number(p.pin_count) + 1) * nPlus4) / ((Number(p.fa || 1) + 2) * (Number(p.fb || 1) + 2))) * 100) / 100,
      avg_saves: toNullableNumber(p.avg_saves), total_saves: Number(p.total_saves || 0),
      daily_save_velocity: round1(p.velocity_sum), avg_daily_velocity: velAvg, avg_velocity: velAvg,
      ...formatTaxFields(tax), needsRemotePins: true
    };
  });

  const triplets = ngramRaw.triplets.map((t) => {
    const tags = [t.tag_a, t.tag_b, t.tag_c].map((x) => formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(x))));
    const slugs = [t.slug_a, t.slug_b, t.slug_c];
    const tax = pickBestConstituentTaxonomy(slugs, taxSummaryBySlug);
    const nPlus4 = Number(t.total_n || 1) + 4;
    const velAvg = toNullableNumber(t.velocity_avg);
    return {
      key: `triplet:${slugs.join('||')}`, label: tags.join(' + '), slug: slugs[0], tags, slugs, pin_count: Number(t.pin_count || 0), kw_count: 0,
      lift: Math.round((((Number(t.pin_count) + 1) * nPlus4 * nPlus4) / ((Number(t.fa || 1) + 2) * (Number(t.fb || 1) + 2) * (Number(t.fc || 1) + 2))) * 100) / 100,
      avg_saves: toNullableNumber(t.avg_saves), total_saves: Number(t.total_saves || 0),
      daily_save_velocity: round1(t.velocity_sum), avg_daily_velocity: velAvg, avg_velocity: velAvg,
      ...formatTaxFields(tax), needsRemotePins: true
    };
  });

  const baseRows = cleanSurface === 'keywords_pivots' ? kwPivotRows : formattedAnnRows;
  const filteredRows = baseRows.filter((row) => {
    if (cleanTree) {
      const p = String(row.category_tree || '').toLowerCase();
      if (!p || !(p === cleanTree || p.startsWith(`${cleanTree} >`) || p.includes(cleanTree))) return false;
    }
    return !cleanQ || `${row.label} ${row.slug} ${row.category_tree} ${row.source_type}`.toLowerCase().includes(cleanQ);
  }).sort((a, b) => {
    if (safeSort === 'volume') return ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || (b.daily_save_velocity - a.daily_save_velocity);
    if (safeSort === 'pins' || safeSort === 'pin_count') return (b.pin_count - a.pin_count) || (b.daily_save_velocity - a.daily_save_velocity);
    if (safeSort === 'saves') return ((b.avg_saves ?? -1) - (a.avg_saves ?? -1)) || (b.daily_save_velocity - a.daily_save_velocity);
    if (safeSort === 'keywords' || safeSort === 'keyword_overlap') return (b.kw_count - a.kw_count) || (b.daily_save_velocity - a.daily_save_velocity);
    return (b.daily_save_velocity - a.daily_save_velocity) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1));
  });

  const effRefreshDays = formattedFolder.effective_taxonomy_refresh_days;
  const mappedTotal = baseRows.filter((r) => r.taxonomy_status === 'mapped').length;
  const unmappedTotal = baseRows.filter((r) => r.taxonomy_status === 'unmapped').length;
  const freshTotal = baseRows.filter((r) => r.taxonomy_updated_at && isInterestTaxonomyFresh(r.taxonomy_updated_at, effRefreshDays)).length;
  const staleTotal = Math.max(0, (mappedTotal + unmappedTotal) - freshTotal);
  const lastUpdatedIso = maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null;
  const modifiers = kwPivotRows.filter((r) => r.source_type !== 'tracked_keyword')
    .sort((a, b) => (b.daily_save_velocity - a.daily_save_velocity) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || (b.pin_count - a.pin_count))
    .slice(0, 60);

  return {
    success: true, folder_id: fid, workspace_id: wid, surface: cleanSurface, surface_counts: surfaceCounts,
    telemetry: {
      total_pins: surfaceCounts[pinSurface] || 0, total_unique_slugs: baseRows.length, total_annotations: baseRows.length,
      mapped_count: mappedTotal, unmapped_count: unmappedTotal, pending_count: Math.max(0, baseRows.length - mappedTotal - unmappedTotal),
      fresh_count: freshTotal, stale_count: staleTotal,
      coverage_pct: baseRows.length > 0 ? Math.round(((mappedTotal + unmappedTotal) / baseRows.length) * 100) : 0,
      total_search_volume: baseRows.reduce((s, r) => s + Number(r.search_volume || 0), 0),
      total_velocity_24h: round1(baseRows.reduce((s, r) => s + Number(r.daily_save_velocity || 0), 0)),
      last_synced_at: formattedFolder.taxonomy_last_synced_at, taxonomy_last_synced_at: formattedFolder.taxonomy_last_synced_at,
      latest_cache_updated_at: lastUpdatedIso, last_updated_at: lastUpdatedIso,
      taxonomy_refresh_days: formattedFolder.taxonomy_refresh_days, effective_taxonomy_refresh_days: effRefreshDays
    },
    category_trees: buildCategoryTreesFromRows(baseRows),
    explorer: { total: filteredRows.length, page: safePage, limit: safeLimit, rows: filteredRows.slice((safePage - 1) * safeLimit, safePage * safeLimit) },
    matrix: { pairs, triplets, bridges: formattedAnnRows.slice(0, 60), modifiers, last_updated_at: lastUpdatedIso }
  };
}

export async function getCampaignTaxonomyPins(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', tags = [], mode = 'all', limit = 48, verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const cleanSurface = String(surface || 'all').trim().toLowerCase() || 'all';
  if (!VALID_CAMPAIGN_TAXONOMY_SURFACES.includes(cleanSurface)) throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${VALID_CAMPAIGN_TAXONOMY_SURFACES.join(', ')}`);
  const rawMode = String(mode || 'all').trim().toLowerCase();
  const cleanMode = ['all', 'tags', 'any', 'modifier'].includes(rawMode) ? rawMode : 'all';
  const rawTags = Array.isArray(tags) ? tags : String(tags || '').split(/[|,]+/).map((s) => s.trim()).filter(Boolean);
  const cleanTags = rawTags.map((t) => decodeHtmlEntities(toSafePrimitiveString(t)).trim()).filter(Boolean).slice(0, 12);
  const rows = await queryCampaignTaxonomyMatchingPins(sql, { fid, wid, surface: cleanSurface, tags: cleanTags, mode: cleanMode, limit: Math.max(1, Math.min(48, Number(limit) || 48)) });
  const badgeOf = (s) => (s.includes('active_serp') ? 'Active SERP' : (s.includes('newborn') ? 'Newborn' : (s.includes('related') ? 'Related' : (s.includes('vault') ? 'Vault' : 'Tracked'))));
  const pins = (Array.isArray(rows) ? rows : []).map((r) => {
    const pid = String(r.pin_id || '').trim();
    const surfaces = Array.isArray(r.surfaces) ? r.surfaces : [];
    return {
      pin_id: pid, title: r.title != null ? decodeHtmlEntities(String(r.title)) : `Pin #${pid}`,
      image_url: sanitizeHttpUrl(toSafePrimitiveString(r.image_url || '')) || '',
      domain: toSafePrimitiveString(r.domain || '').trim(), destination_url: sanitizeDestinationUrl(toSafePrimitiveString(r.destination_url || '')) || '',
      save_count: toNullableNumber(r.save_count), repin_count: toNullableNumber(r.repin_count),
      daily_save_velocity: toNullableNumber(r.daily_save_velocity), rank_position: toNullableNumber(r.rank_position),
      surface_badge: badgeOf(surfaces), surfaces,
      visual_annotations: sanitizeVisualAnnotationsWire(Array.isArray(r.visual_annotations) ? r.visual_annotations : []),
      has_dossier: true, internal_pin_href: `/pin/${pid}?folder_id=${fid}`
    };
  });
  return { success: true, folder_id: fid, workspace_id: wid, surface: cleanSurface, tags: cleanTags, mode: cleanMode, total: pins.length, pins };
}
