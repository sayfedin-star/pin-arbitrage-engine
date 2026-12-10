/**
 * src/modules/keywords/keyword-taxonomy-service.mjs
 *
 * Keyword Studio 6-Surface Taxonomy & Intelligence Service (`< 330 LOC`, 0 live HTTP calls).
 * Implements `GET /api/keywords/:keywordId/taxonomy` and `GET /api/keywords/:keywordId/taxonomy/pins`
 * with strict `assertKeywordInWorkspace`, honest mapped/unmapped/pending status accounting,
 * bounded `TtlSingleflightCache`, and O(1) cached branch slug resolution.
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { STANDALONE_TREE_KEY, matchesTaxonomyBranch, resolveRowTaxonomyBranch, buildUnifiedCategoryTrees } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseStrictPositiveInt, toNullableNumber } from '../../lib/validators.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';
import { getLeanInterestTaxonomyCacheEntries } from './trends-cache.mjs';
import { buildTaxonomyEntrySummary } from './campaign-taxonomy-sql.mjs';
import {
  round1OrNull, cmpVel, normalizeTreeParam, formatTaxFields,
  pickBestConstituentTaxonomy, resolveDomainRowTaxonomySummary,
  resolveFullPhraseAndModifierChip, computePhrasePinMetrics,
  isRedundantSubstringTagCombo, selectKeywordBridges
} from './campaign-taxonomy-helpers.mjs';
import {
  VALID_KEYWORD_TAXONOMY_SURFACES, queryKeywordSurfaceCounts, queryKeywordScopedPinMetrics,
  queryKeywordSurfaceAnnotations, queryKeywordMatrixNgrams, queryKeywordSeedAndExpansions,
  queryKeywordTaxonomyMatchingPins, formatKeywordTaxonomyPinRow
} from './keyword-taxonomy-sql.mjs';

const VALID_PINS_SORTS = new Set(['velocity', 'saves', 'age']);
const keywordTaxonomyCache = new TtlSingleflightCache({ maxEntries: 60, maxBytes: 16 * 1024 * 1024, defaultTtlMs: 3 * 60 * 1000 });
const keywordTaxonomyPinsCache = new TtlSingleflightCache({ maxEntries: 120, maxBytes: 12 * 1024 * 1024, defaultTtlMs: 3 * 60 * 1000 });

export function invalidateKeywordTaxonomyCache(workspaceId = null, keywordId = null) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const kid = parseStrictPositiveInt(keywordId);
  const prefix = wid && kid ? `ws:${wid}:kw:${kid}:` : (wid ? `ws:${wid}:kw:` : undefined);
  keywordTaxonomyCache.invalidate(prefix);
  keywordTaxonomyPinsCache.invalidate(prefix);
}

function summarizeRows(rows) {
  let mapped = 0; let unmapped = 0; let pending = 0; let maxVol = 0; let totalVol = 0;
  for (const r of rows) {
    if (r.taxonomy_status === 'mapped') mapped += 1;
    else if (r.taxonomy_status === 'unmapped') unmapped += 1;
    else pending += 1;
    const v = toNullableNumber(r.search_volume);
    if (v !== null && v > 0) { const rv = Math.round(v); totalVol += rv; if (rv > maxVol) maxVol = rv; }
  }
  return { total_terms: rows.length, mapped_terms: mapped, unmapped_terms: unmapped, pending_terms: pending, max_volume: maxVol, total_volume: totalVol };
}

async function computeKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface }) {
  const seedAndExp = await queryKeywordSeedAndExpansions(sql, { kid, wid });
  const seedRow = seedAndExp.seed;
  const lowerKeyword = toSafePrimitiveString(seedRow?.term || '').trim().toLowerCase();
  const pinSurface = cleanSurface === 'keywords' ? 'all' : cleanSurface;

  const [surfaceCounts, scopedPinMetrics, annotationRows, ngramRaw] = await Promise.all([
    queryKeywordSurfaceCounts(sql, { kid, wid, lowerKeyword }),
    queryKeywordScopedPinMetrics(sql, { kid, wid, lowerKeyword, surface: pinSurface }),
    queryKeywordSurfaceAnnotations(sql, { kid, wid, lowerKeyword, surface: pinSurface }),
    queryKeywordMatrixNgrams(sql, { kid, wid, lowerKeyword, surface: pinSurface })
  ]);

  const pinMetricsByKey = new Map();
  const pinProjections = [];
  let hasPinProjections = false;
  for (const pm of (Array.isArray(scopedPinMetrics) ? scopedPinMetrics : [])) {
    const idx = Number(pm?.pin_idx);
    const saves = toNullableNumber(pm?.save_count);
    const vel = toNullableNumber(pm?.ws_vel);
    if (Number.isInteger(idx) && idx > 0) pinMetricsByKey.set(idx, { saves, vel });
    if (pm && (pm.title_slug !== undefined || Array.isArray(pm.tag_slugs))) {
      hasPinProjections = true;
      pinProjections.push({
        pin_idx: Number.isInteger(idx) && idx > 0 ? idx : 0,
        title_slug: toSafePrimitiveString(pm.title_slug || '').trim(),
        tag_slugs: Array.isArray(pm.tag_slugs) ? pm.tag_slugs.map((s) => toSafePrimitiveString(s || '').trim()).filter(Boolean) : [],
        saves,
        vel
      });
    }
  }

  const taxSummaryBySlug = new Map();
  let maxUpdatedMs = 0;
  const trackTs = (iso) => { const ms = iso ? Date.parse(iso) : 0; if (Number.isFinite(ms) && ms > maxUpdatedMs) maxUpdatedMs = ms; };
  const seedSlug = seedRow ? String(seedRow.slug || slugifyInterestTerm(seedRow.term || '')).trim() : '';
  const annRowsBySlug = new Map();
  const pinKeysBySlug = new Map();

  const formattedAnnRows = (Array.isArray(annotationRows) ? annotationRows : []).filter((r) => Boolean(String(r?.slug || '').trim())).map((r) => {
    const slug = String(r.slug || '').trim();
    const tax = buildTaxonomyEntrySummary(slug, r.taxonomy_payload, r.taxonomy_updated_at);
    taxSummaryBySlug.set(slug, tax);
    trackTs(tax.taxonomy_updated_at);
    if (Array.isArray(r.pin_idxs)) pinKeysBySlug.set(slug, r.pin_idxs);
    const label = formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(r.sample_tag || slug)).trim() || slug);
    const velSum = round1OrNull(r.velocity_sum);
    const velAvg = toNullableNumber(r.velocity_avg);
    const row = {
      key: `ann:${slug}`, label, tag: label, slug, source_kind: 'annotation', source_type: 'annotation', sources: ['annotation'],
      pin_count: Number(r.pin_count || 0), avg_saves: toNullableNumber(r.avg_saves), total_saves: Number(r.total_saves || 0),
      daily_save_velocity: velSum, velocity_sum: velSum, avg_daily_velocity: velAvg, avg_velocity: velAvg,
      interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax),
      is_tracked_keyword: slug === seedSlug, tags: [label], slugs: [slug], needsRemotePins: true
    };
    annRowsBySlug.set(slug, row);
    return row;
  });

  const kwRows = [];
  const kwBySlug = new Map();
  const pushKwRow = (raw, sourceType) => {
    const slug = String(raw?.slug || slugifyInterestTerm(raw?.term || raw?.expanded_term || '')).trim();
    if (!slug) return;
    const tax = resolveDomainRowTaxonomySummary(slug, buildTaxonomyEntrySummary(slug, raw.taxonomy_payload, raw.taxonomy_updated_at), raw);
    if (!taxSummaryBySlug.has(slug) || (taxSummaryBySlug.get(slug)?.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped')) taxSummaryBySlug.set(slug, tax);
    trackTs(tax.taxonomy_updated_at);
    const isSeed = sourceType === 'seed';
    const candVol = tax.search_volume ?? toNullableNumber(raw.search_volume);
    const candId = tax.interest_id || raw.interest_id || null;
    const candUrl = tax.canonical_url || sanitizeHttpUrl(toSafePrimitiveString(raw.idea_url || ''), { pinterestBase: true }) || null;
    const { fullTermRaw, fullLabel, modifierChip } = resolveFullPhraseAndModifierChip(raw, slug);
    const existing = kwBySlug.get(slug);
    if (existing) {
      if (!existing.sources.includes(sourceType)) existing.sources.push(sourceType);
      if (!existing.modifier_chip && modifierChip) existing.modifier_chip = modifierChip;
      if (existing.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped') Object.assign(existing, formatTaxFields(tax));
      if (existing.search_volume == null && candVol != null) existing.search_volume = candVol;
      if (!existing.interest_id && candId) existing.interest_id = candId;
      if (!existing.canonical_url && candUrl) existing.canonical_url = candUrl;
      return;
    }
    const ann = annRowsBySlug.get(slug);
    const phraseMetrics = hasPinProjections
      ? computePhrasePinMetrics(slug, pinProjections)
      : {
        pin_count: ann ? ann.pin_count : 0, total_saves: ann ? ann.total_saves : 0,
        avg_saves: ann ? ann.avg_saves : null, daily_save_velocity: ann ? ann.daily_save_velocity : null,
        avg_velocity: ann ? ann.avg_velocity : null, pin_idxs: []
      };
    if (phraseMetrics.pin_idxs.length > 0 && !pinKeysBySlug.has(slug)) pinKeysBySlug.set(slug, phraseMetrics.pin_idxs);
    const row = {
      key: `kw:${slug}`, label: fullLabel, tag: fullLabel, slug, term: fullTermRaw, track_term: fullTermRaw, modifier_chip: modifierChip,
      source_kind: isSeed ? 'seed' : 'expansion', source_type: sourceType,
      sources: [sourceType, ...(ann ? ['annotation'] : [])],
      pin_count: phraseMetrics.pin_count, avg_saves: phraseMetrics.avg_saves, total_saves: phraseMetrics.total_saves,
      daily_save_velocity: phraseMetrics.daily_save_velocity, velocity_sum: phraseMetrics.daily_save_velocity,
      avg_daily_velocity: phraseMetrics.avg_velocity, avg_velocity: phraseMetrics.avg_velocity,
      interest_id: candId, canonical_url: candUrl, ...formatTaxFields(tax), search_volume: candVol,
      is_tracked_keyword: isSeed, routing_status: raw.routing_status || (isSeed ? 'tracked_keyword' : null),
      tags: [fullLabel], slugs: [slug], needsRemotePins: true
    };
    kwBySlug.set(slug, row);
    kwRows.push(row);
  };
  if (seedRow) pushKwRow(seedRow, 'seed');
  for (const ex of seedAndExp.expansions) pushKwRow(ex, ex.source_type || 'expansion');

  const cleanPairRaw = ngramRaw.pairs.filter((p) => !isRedundantSubstringTagCombo([p.slug_a, p.slug_b])).slice(0, 60);
  const cleanTripletRaw = ngramRaw.triplets.filter((t) => !isRedundantSubstringTagCombo([t.slug_a, t.slug_b, t.slug_c])).slice(0, 40);

  const combPairSlugs = cleanPairRaw.map((p) => slugifyInterestTerm(`${p.tag_a} ${p.tag_b}`)).filter(Boolean);
  if (combPairSlugs.length > 0) {
    const extraTax = await getLeanInterestTaxonomyCacheEntries(sql, combPairSlugs, { country: 'US' });
    for (const [slug, entry] of extraTax.entries()) {
      if (!taxSummaryBySlug.has(slug)) {
        const s = buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at);
        taxSummaryBySlug.set(slug, s); trackTs(s.taxonomy_updated_at);
      }
    }
  }

  const pairs = cleanPairRaw.map((p) => {
    const [tagA, tagB] = [p.tag_a || p.slug_a, p.tag_b || p.slug_b].map((x) => formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(x))));
    const combSlug = slugifyInterestTerm(`${tagA} ${tagB}`);
    const directTax = taxSummaryBySlug.get(combSlug);
    const tax = (directTax && directTax.taxonomy_status === 'mapped')
      ? { ...directTax, is_peak_tag_taxonomy: false, peak_tag_label: null }
      : pickBestConstituentTaxonomy([p.slug_a, p.slug_b], taxSummaryBySlug, [tagA, tagB]);
    const velAvg = toNullableNumber(p.velocity_avg);
    return {
      key: `pair:${p.slug_a}||${p.slug_b}`, label: `${tagA} + ${tagB}`, slug: combSlug || p.slug_a,
      tag_a: tagA, tag_b: tagB, tags: [tagA, tagB], slugs: [p.slug_a, p.slug_b], pin_count: Number(p.pin_count || 0),
      lift: Math.round((((Number(p.pin_count) + 1) * (Number(p.total_n || 1) + 4)) / ((Number(p.fa || 1) + 2) * (Number(p.fb || 1) + 2))) * 100) / 100,
      avg_saves: toNullableNumber(p.avg_saves), total_saves: Number(p.total_saves || 0),
      daily_save_velocity: round1OrNull(p.velocity_sum), avg_daily_velocity: velAvg, avg_velocity: velAvg,
      ...formatTaxFields(tax), is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, needsRemotePins: true
    };
  });

  const triplets = cleanTripletRaw.map((t) => {
    const tags = [t.tag_a, t.tag_b, t.tag_c].map((x) => formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(x))));
    const slugs = [t.slug_a, t.slug_b, t.slug_c];
    const tax = pickBestConstituentTaxonomy(slugs, taxSummaryBySlug, tags);
    const nPlus4 = Number(t.total_n || 1) + 4;
    const velAvg = toNullableNumber(t.velocity_avg);
    return {
      key: `triplet:${slugs.join('||')}`, label: tags.join(' + '), slug: slugs[0], tags, slugs, pin_count: Number(t.pin_count || 0),
      lift: Math.round((((Number(t.pin_count) + 1) * nPlus4 * nPlus4) / ((Number(t.fa || 1) + 2) * (Number(t.fb || 1) + 2) * (Number(t.fc || 1) + 2))) * 100) / 100,
      avg_saves: toNullableNumber(t.avg_saves), total_saves: Number(t.total_saves || 0),
      daily_save_velocity: round1OrNull(t.velocity_sum), avg_daily_velocity: velAvg, avg_velocity: velAvg,
      ...formatTaxFields(tax), is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, needsRemotePins: true
    };
  });

  let rows;
  if (cleanSurface === 'keywords') {
    rows = kwRows;
  } else if (cleanSurface === 'all') {
    const merged = new Map();
    for (const r of formattedAnnRows) merged.set(r.slug, { ...r, sources: [...r.sources] });
    for (const kr of kwRows) {
      const prev = merged.get(kr.slug);
      if (!prev) { merged.set(kr.slug, kr); continue; }
      for (const s of kr.sources) if (!prev.sources.includes(s)) prev.sources.push(s);
      if (prev.taxonomy_status !== 'mapped' && kr.taxonomy_status === 'mapped') Object.assign(prev, formatTaxFields(kr));
      if (prev.search_volume == null && kr.search_volume != null) prev.search_volume = kr.search_volume;
      if (!prev.interest_id && kr.interest_id) prev.interest_id = kr.interest_id;
      if (!prev.canonical_url && kr.canonical_url) prev.canonical_url = kr.canonical_url;
      if (!prev.term && kr.term) prev.term = kr.term;
      if (!prev.track_term && kr.track_term) prev.track_term = kr.track_term;
      if (!prev.modifier_chip && kr.modifier_chip) prev.modifier_chip = kr.modifier_chip;
      if (kr.is_tracked_keyword) prev.is_tracked_keyword = true;
    }
    rows = Array.from(merged.values()).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)));
  } else {
    rows = formattedAnnRows;
  }

  const treeInputRows = pinMetricsByKey.size > 0 ? rows.map((row) => ({ ...row, pin_keys: pinKeysBySlug.get(row.slug) || [] })) : rows;
  const { category_trees, taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeInputRows, { pinMetricsByKey });
  const modifiers = kwRows.filter((r) => r.source_type !== 'seed')
    .sort((a, b) => cmpVel(a, b) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || (b.pin_count - a.pin_count)).slice(0, 60);
  const bridges = selectKeywordBridges(formattedAnnRows, 60);

  return {
    lowerKeyword, surface_counts: surfaceCounts, summary: summarizeRows(rows), rows,
    matrix: { pairs, triplets, bridges, modifiers },
    category_trees, taxonomy_hierarchy, last_updated_at: maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null
  };
}

async function getOrLoadKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface, refresh = false }) {
  return await keywordTaxonomyCache.getOrFetch(
    `ws:${wid}:kw:${kid}:tax:${cleanSurface}`,
    async () => await computeKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface }),
    { forceRefresh: Boolean(refresh) }
  );
}

export async function getKeywordTaxonomyIntelligence(sql, keywordId, { workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', refresh = false } = {}) {
  const kid = parseStrictPositiveInt(keywordId);
  if (!kid) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertKeywordInWorkspace(sql, kid, wid);

  const cleanSurface = String(surface || 'all').trim().toLowerCase() || 'all';
  if (!VALID_KEYWORD_TAXONOMY_SURFACES.includes(cleanSurface)) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${VALID_KEYWORD_TAXONOMY_SURFACES.join(', ')}`, { code: 'BAD_REQUEST' });
  }

  const base = await getOrLoadKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface, refresh });
  return {
    success: true, keyword_id: kid, surface: cleanSurface, surface_counts: base.surface_counts,
    summary: base.summary, rows: base.rows, matrix: base.matrix,
    category_trees: base.category_trees, taxonomy_hierarchy: base.taxonomy_hierarchy, last_updated_at: base.last_updated_at
  };
}

export async function getKeywordTaxonomyPins(sql, keywordId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', branch = '', standalone = false,
  term = '', tags = [], mode = 'all', sort = 'velocity', limit = 24, offset = 0, refresh = false
} = {}) {
  const kid = parseStrictPositiveInt(keywordId);
  if (!kid) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertKeywordInWorkspace(sql, kid, wid);

  const cleanSurface = String(surface || 'all').trim().toLowerCase() || 'all';
  if (!VALID_KEYWORD_TAXONOMY_SURFACES.includes(cleanSurface)) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${VALID_KEYWORD_TAXONOMY_SURFACES.join(', ')}`, { code: 'BAD_REQUEST' });
  }
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 24));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const rawSort = String(sort || 'velocity').trim().toLowerCase();
  const cleanSort = VALID_PINS_SORTS.has(rawSort) ? rawSort : 'velocity';
  const rawMode = String(mode || 'all').trim().toLowerCase();
  const cleanMode = ['all', 'tags', 'any', 'modifier'].includes(rawMode) ? rawMode : 'all';

  const rawTags = Array.isArray(tags) ? tags : String(tags || '').split(/[|,]+/).map((s) => s.trim()).filter(Boolean);
  const cleanTags = rawTags.map((t) => decodeHtmlEntities(toSafePrimitiveString(t)).trim()).filter(Boolean).slice(0, 12);
  const cleanTerm = decodeHtmlEntities(toSafePrimitiveString(term || '')).trim();
  const isStandaloneReq = standalone === true || String(standalone || '').trim().toLowerCase() === 'true' || String(standalone || '').trim() === '1';
  const cleanBranch = isStandaloneReq ? STANDALONE_TREE_KEY : normalizeTreeParam(branch);
  const pinSurface = cleanSurface === 'keywords' ? 'all' : cleanSurface;
  const isBranchMode = Boolean(cleanBranch && cleanTags.length === 0 && !cleanTerm);

  const filterKey = cleanTags.length > 0
    ? `tags:${cleanMode}:${cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean).sort().join(',')}`
    : (cleanTerm ? `term:${cleanMode}:${slugifyInterestTerm(cleanTerm)}` : (isBranchMode ? `branch:${cleanBranch.toLowerCase()}` : 'all'));
  const pinsCacheKey = `ws:${wid}:kw:${kid}:taxpins:${cleanSurface}:${filterKey}:s:${cleanSort}:l:${safeLimit}:o:${safeOffset}`;

  return await keywordTaxonomyPinsCache.getOrFetch(pinsCacheKey, async () => {
    const base = await getOrLoadKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface, refresh });
    let queryTags = cleanTags; let queryMode = cleanMode;
    let matchSlugSet = new Set(cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean));
    if (cleanTags.length === 0 && cleanTerm) {
      queryTags = [cleanTerm]; queryMode = cleanMode === 'modifier' ? 'modifier' : 'any';
      const ts = slugifyInterestTerm(cleanTerm); matchSlugSet = ts ? new Set([ts]) : new Set();
    } else if (isBranchMode) {
      const branchSlugs = base.rows.filter((r) => r.slug && matchesTaxonomyBranch(resolveRowTaxonomyBranch(r), cleanBranch, { isStandalone: r.is_standalone })).map((r) => r.slug);
      if (branchSlugs.length === 0) return { success: true, keyword_id: kid, surface: cleanSurface, total: 0, limit: safeLimit, offset: safeOffset, pins: [] };
      queryTags = branchSlugs; queryMode = 'any'; matchSlugSet = new Set(branchSlugs);
    }
    const rows = await queryKeywordTaxonomyMatchingPins(sql, {
      kid, wid, lowerKeyword: base.lowerKeyword, surface: pinSurface,
      tags: queryTags, mode: queryMode, limit: safeLimit, offset: safeOffset, sort: cleanSort
    });
    const pins = (Array.isArray(rows) ? rows : []).map((r) => formatKeywordTaxonomyPinRow(r, { matchSlugSet, mode: queryMode }));
    const rawTotal = rows.length > 0 ? toNullableNumber(rows[0]?.total_matching) : 0;
    const total = rawTotal !== null ? Math.max(pins.length, Math.trunc(rawTotal)) : pins.length;
    return { success: true, keyword_id: kid, surface: cleanSurface, total, limit: safeLimit, offset: safeOffset, pins };
  }, { forceRefresh: Boolean(refresh) });
}
