/**
 * src/modules/keywords/keyword-taxonomy-service.mjs
 *
 * Unified Master-Detail Keyword Taxonomy Studio Service (`< 360 LOC`, 0 live HTTP calls).
 * - Central registered caches (`keywordTaxonomyCache`, `keywordTaxonomyPinsCache` from `cache-registry.mjs`)
 * - 6 canonical surfaces (`all | organic_serp | newborn | related | creators | promoted_ads`)
 * - End-to-end `include_related` scope toggle + `< 150 KiB` Master-Detail payload (no 5k rows dump)
 * - Lazy on-demand matching pins (`/taxonomy/pins`) including `zero_annotations` and `unmapped` modes
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { STANDALONE_TREE_KEY, matchesTaxonomyBranch, resolveRowTaxonomyBranch, buildUnifiedCategoryTrees } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { parseStrictPositiveInt, toNullableNumber } from '../../lib/validators.mjs';
import { keywordTaxonomyCache, keywordTaxonomyPinsCache } from '../../lib/cache-registry.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyInteractiveSyncLimit
} from '../workspaces/context.mjs';
import { assertKeywordInWorkspace } from './displaced-and-tombstones.mjs';
import { getLeanInterestTaxonomyCacheEntries, isInterestTaxonomyFresh, isPgProgrammingError } from './trends-cache.mjs';
import { CANONICAL_TAXONOMY_SURFACES, normalizeTaxonomySurfaceParam, round1, buildTaxonomyEntrySummary } from './campaign-taxonomy-sql.mjs';
import {
  round1OrNull, cmpVel, normalizeTreeParam, formatTaxFields, toLeanWireCategoryTree, toLeanExplorerRow, sliceCampaignExplorerRows,
  pickBestConstituentTaxonomy, resolveDomainRowTaxonomySummary,
  resolveFullPhraseAndModifierChip, computePhrasePinMetrics,
  isRedundantSubstringTagCombo
} from './campaign-taxonomy-helpers.mjs';
import { buildMasterDetailTaxonomyStudioPayload } from './campaign-taxonomy-studio-payload.mjs';
import {
  queryKeywordSurfaceCounts, queryKeywordScopedPinMetrics,
  queryKeywordSurfaceAnnotations, queryKeywordMatrixPairs, queryKeywordSeedAndExpansions,
  queryKeywordTaxonomyMatchingPins, formatKeywordTaxonomyPinRow
} from './keyword-taxonomy-sql.mjs';

const VALID_PINS_SORTS = new Set(['velocity', 'saves', 'age']);

export function invalidateKeywordTaxonomyCache(workspaceId = null, keywordId = null) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  const kid = parseStrictPositiveInt(keywordId);
  const prefix = wid && kid ? `ws:${wid}:kw:${kid}:` : (wid ? `ws:${wid}:kw:` : undefined);
  keywordTaxonomyCache.invalidate(prefix);
  keywordTaxonomyPinsCache.invalidate(prefix);
}

function parseWsTargetsObj(raw) {
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

async function resolveKeywordTaxonomyScopeConfig(sql, wid, explicitIncludeRelated) {
  const wsRows = await sql`SELECT execution_mode, extraction_targets FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
    .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; });
  const targets = parseWsTargetsObj(wsRows?.[0]?.extraction_targets);
  const includeRelated = typeof explicitIncludeRelated === 'boolean'
    ? explicitIncludeRelated
    : (targets.taxonomy_scope_include_related !== false);
  const executionMode = String(wsRows?.[0]?.execution_mode || 'fleet').trim().toLowerCase() === 'direct' ? 'direct' : 'fleet';
  const refreshDays = normalizeTaxonomyRefreshDays(targets.taxonomy_refresh_days ?? targets.default_taxonomy_refresh_days, 7);
  const unmappedRetryDays = normalizeTaxonomyUnmappedRetryDays(targets.taxonomy_unmapped_retry_days, 30);
  const interactiveSyncLimit = normalizeTaxonomyInteractiveSyncLimit(targets.taxonomy_interactive_sync_limit, 5000);
  return { includeRelated, executionMode, refreshDays, unmappedRetryDays, interactiveSyncLimit };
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

async function computeKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface, includeRelated, scopeCfg }) {
  const seedAndExp = await queryKeywordSeedAndExpansions(sql, { kid, wid });
  const seedRow = seedAndExp.seed;
  const lowerKeyword = toSafePrimitiveString(seedRow?.term || '').trim().toLowerCase();
  const linkedQuerySet = new Set();
  const addLinkedQ = (v) => { const c = toSafePrimitiveString(v || '').trim().toLowerCase(); if (c) linkedQuerySet.add(c); };
  addLinkedQ(lowerKeyword);
  addLinkedQ(seedRow?.canonical_keyword);
  for (const ex of (Array.isArray(seedAndExp.expansions) ? seedAndExp.expansions : [])) {
    addLinkedQ(ex?.expanded_term || ex?.term);
    addLinkedQ(ex?.seed_term);
  }
  const linkedQueries = Array.from(linkedQuerySet).slice(0, 250);

  const [surfaceCounts, scopedPinMetrics, annotationRows, pairRowsRaw] = await Promise.all([
    queryKeywordSurfaceCounts(sql, { kid, wid, lowerKeyword, linkedQueries, includeRelated }),
    queryKeywordScopedPinMetrics(sql, { kid, wid, lowerKeyword, linkedQueries, surface: cleanSurface, includeRelated }),
    queryKeywordSurfaceAnnotations(sql, { kid, wid, lowerKeyword, linkedQueries, surface: cleanSurface, includeRelated }),
    queryKeywordMatrixPairs(sql, { kid, wid, lowerKeyword, linkedQueries, surface: cleanSurface, includeRelated })
  ]);

  const pinMetricsByKey = new Map();
  const pinProjections = [];
  let hasPinProjections = false;
  let scopedZeroAnnotationPins = 0;
  for (const pm of (Array.isArray(scopedPinMetrics) ? scopedPinMetrics : [])) {
    const idx = Number(pm?.pin_idx);
    const saves = toNullableNumber(pm?.save_count);
    const vel = toNullableNumber(pm?.ws_vel);
    if (Number.isInteger(idx) && idx > 0) pinMetricsByKey.set(idx, { saves, vel });
    const tagSlugs = Array.isArray(pm?.tag_slugs) ? pm.tag_slugs.map((s) => toSafePrimitiveString(s || '').trim()).filter(Boolean) : [];
    if (tagSlugs.length === 0) scopedZeroAnnotationPins += 1;
    if (pm && (pm.title_slug !== undefined || Array.isArray(pm.tag_slugs))) {
      hasPinProjections = true;
      pinProjections.push({
        pin_idx: Number.isInteger(idx) && idx > 0 ? idx : 0,
        title_slug: toSafePrimitiveString(pm.title_slug || '').trim(),
        tag_slugs: tagSlugs,
        saves,
        vel
      });
    }
  }
  const zeroAnnotationPinsCount = scopedPinMetrics?.length > 0
    ? scopedZeroAnnotationPins
    : Number(surfaceCounts.zero_annotation_pins_count || 0);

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
      surface_breakdown: {
        organic_serp: Number(r.organic_serp_pins || 0),
        newborn: Number(r.newborn_pins || 0),
        related: Number(r.related_pins || 0),
        creators: Number(r.creators_pins || 0),
        promoted_ads: Number(r.promoted_ads_pins || 0)
      },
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
      : { pin_count: ann ? ann.pin_count : 0, total_saves: ann ? ann.total_saves : 0, avg_saves: ann ? ann.avg_saves : null, daily_save_velocity: ann ? ann.daily_save_velocity : null, avg_velocity: ann ? ann.avg_velocity : null, pin_idxs: [] };
    if (phraseMetrics.pin_idxs.length > 0 && !pinKeysBySlug.has(slug)) pinKeysBySlug.set(slug, phraseMetrics.pin_idxs);
    const row = {
      key: `kw:${slug}`, label: fullLabel, tag: fullLabel, slug, term: fullTermRaw, track_term: fullTermRaw, modifier_chip: modifierChip,
      source_kind: isSeed ? 'seed' : 'expansion', source_type: sourceType,
      sources: [sourceType, ...(ann ? ['annotation'] : [])],
      pin_count: phraseMetrics.pin_count, avg_saves: phraseMetrics.avg_saves, total_saves: phraseMetrics.total_saves,
      daily_save_velocity: phraseMetrics.daily_save_velocity, velocity_sum: phraseMetrics.daily_save_velocity,
      avg_daily_velocity: phraseMetrics.avg_velocity, avg_velocity: phraseMetrics.avg_velocity,
      surface_breakdown: ann?.surface_breakdown || { organic_serp: 0, newborn: 0, related: 0, creators: 0, promoted_ads: 0 },
      interest_id: candId, canonical_url: candUrl, ...formatTaxFields(tax), search_volume: candVol,
      is_tracked_keyword: isSeed, routing_status: raw.routing_status || (isSeed ? 'tracked_keyword' : null),
      tags: [fullLabel], slugs: [slug], needsRemotePins: true
    };
    kwBySlug.set(slug, row);
    kwRows.push(row);
  };
  if (seedRow) pushKwRow(seedRow, 'seed');
  for (const ex of seedAndExp.expansions) pushKwRow(ex, ex.source_type || 'expansion');

  const cleanPairRaw = pairRowsRaw.filter((p) => !isRedundantSubstringTagCombo([p.slug_a, p.slug_b])).slice(0, 40);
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
      daily_save_velocity: round1OrNull(p.velocity_sum), avg_daily_velocity: velAvg,
      ...formatTaxFields(tax), is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null
    };
  });

  let rows;
  if (cleanSurface === 'all') {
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

  const totalScopedPins = Number(surfaceCounts[cleanSurface] ?? pinMetricsByKey.size ?? 0);
  const treeInputRows = pinMetricsByKey.size > 0
    ? rows.map((row) => ({ ...row, pin_keys: pinKeysBySlug.get(row.slug) || [] }))
    : rows;
  const { category_trees, taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeInputRows, {
    pinMetricsByKey,
    totalScopedPins,
    maxRoots: 200
  });
  const summary = summarizeRows(rows);
  const freshTotal = rows.filter((r) => r.taxonomy_updated_at && isInterestTaxonomyFresh(r.taxonomy_updated_at, scopeCfg.refreshDays, { mapped: r.taxonomy_status !== 'unmapped', unmappedRefreshDays: scopeCfg.unmappedRetryDays })).length;
  const staleTotal = Math.max(0, (summary.mapped_terms + summary.unmapped_terms) - freshTotal);
  const velSrc = pinMetricsByKey.size > 0 ? Array.from(pinMetricsByKey.values()).map((pm) => pm.vel) : rows.map((r) => r.daily_save_velocity);
  const validVels = velSrc.filter((v) => v !== null && v !== undefined);
  const totalVel24h = validVels.length > 0 ? round1(validVels.reduce((s, v) => s + Math.max(0, v), 0)) : null;
  const lastUpdatedIso = maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null;

  const studio = buildMasterDetailTaxonomyStudioPayload({
    baseRows: treeInputRows,
    kwPivotRows: kwRows,
    taxonomyHierarchy: taxonomy_hierarchy,
    pairs,
    pinMetricsByKey,
    totalScopedPins,
    zeroAnnotationPinsCount,
    refreshDays: scopeCfg.refreshDays,
    unmappedRetryDays: scopeCfg.unmappedRetryDays
  });

  return {
    lowerKeyword,
    linkedQueries,
    include_related: includeRelated,
    surface_counts: surfaceCounts,
    summary,
    telemetry: {
      total_pins: totalScopedPins,
      total_unique_slugs: rows.length,
      mapped_count: summary.mapped_terms,
      unmapped_count: summary.unmapped_terms,
      pending_count: summary.pending_terms,
      standalone_count: rows.filter((r) => r.is_standalone === true).length,
      fresh_count: freshTotal,
      stale_count: staleTotal,
      due_count: summary.pending_terms + staleTotal,
      zero_annotation_pins_count: zeroAnnotationPinsCount,
      coverage_pct: rows.length > 0 ? Math.round(((summary.mapped_terms + summary.unmapped_terms) / rows.length) * 100) : 0,
      total_search_volume: summary.total_volume,
      total_velocity_24h: totalVel24h,
      last_updated_at: lastUpdatedIso,
      effective_taxonomy_refresh_days: scopeCfg.refreshDays,
      include_related: includeRelated,
      execution_mode: scopeCfg.executionMode,
      interactive_sync_limit: scopeCfg.interactiveSyncLimit
    },
    category_capsules: studio.category_capsules,
    tabs: studio.tabs,
    category_trees: category_trees.map(toLeanWireCategoryTree),
    rows,
    leanRows: rows.map(toLeanExplorerRow),
    last_updated_at: lastUpdatedIso
  };
}

async function getOrLoadKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface, includeRelated, scopeCfg, refresh = false }) {
  return await keywordTaxonomyCache.getOrFetch(
    `ws:${wid}:kw:${kid}:tax:${cleanSurface}:rel:${includeRelated ? 1 : 0}`,
    async () => await computeKeywordTaxonomyBaseState(sql, { kid, wid, cleanSurface, includeRelated, scopeCfg }),
    { forceRefresh: Boolean(refresh) }
  );
}

export async function getKeywordTaxonomyIntelligence(sql, keywordId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', includeRelated = null, tree = '', q = '',
  sort = 'velocity', page = 1, limit = 25, refresh = false
} = {}) {
  const kid = parseStrictPositiveInt(keywordId);
  if (!kid) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertKeywordInWorkspace(sql, kid, wid);

  const normSurf = normalizeTaxonomySurfaceParam(surface);
  if (!normSurf.valid) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${CANONICAL_TAXONOMY_SURFACES.join(', ')}`, { code: 'BAD_REQUEST' });
  }
  const cleanSurface = normSurf.surface;
  const scopeCfg = await resolveKeywordTaxonomyScopeConfig(sql, wid, includeRelated);
  const base = await getOrLoadKeywordTaxonomyBaseState(sql, {
    kid, wid, cleanSurface, includeRelated: scopeCfg.includeRelated, scopeCfg, refresh
  });
  const explorer = sliceCampaignExplorerRows(base.rows, {
    tree, q, sort, page, limit, includeAll: false, leanRows: base.leanRows
  });

  return {
    success: true,
    keyword_id: kid,
    workspace_id: wid,
    surface: cleanSurface,
    include_related: base.include_related,
    surface_counts: base.surface_counts,
    summary: base.summary,
    telemetry: base.telemetry,
    category_capsules: base.category_capsules,
    tabs: base.tabs,
    category_trees: base.category_trees,
    explorer,
    last_updated_at: base.last_updated_at
  };
}

export async function getKeywordTaxonomyPins(sql, keywordId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', includeRelated = null, branch = '', standalone = false,
  term = '', tags = [], mode = 'all', sort = 'velocity', limit = 24, offset = 0, refresh = false
} = {}) {
  const kid = parseStrictPositiveInt(keywordId);
  if (!kid) throw createHttpError(400, 'Valid positive integer keywordId is required.', { code: 'BAD_REQUEST' });
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertKeywordInWorkspace(sql, kid, wid);

  const normSurf = normalizeTaxonomySurfaceParam(surface);
  if (!normSurf.valid) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${CANONICAL_TAXONOMY_SURFACES.join(', ')}`, { code: 'BAD_REQUEST' });
  }
  const cleanSurface = normSurf.surface;
  const scopeCfg = await resolveKeywordTaxonomyScopeConfig(sql, wid, includeRelated);
  const effIncludeRelated = scopeCfg.includeRelated;
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 24));
  const safeOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const rawSort = String(sort || 'velocity').trim().toLowerCase();
  const cleanSort = VALID_PINS_SORTS.has(rawSort) ? rawSort : 'velocity';
  const rawMode = String(mode || 'all').trim().toLowerCase();
  const cleanMode = ['all', 'tags', 'any', 'modifier', 'zero_annotations', 'unmapped'].includes(rawMode) ? rawMode : 'all';

  const rawTags = Array.isArray(tags) ? tags : String(tags || '').split(/[|,]+/).map((s) => s.trim()).filter(Boolean);
  const cleanTags = rawTags.map((t) => decodeHtmlEntities(toSafePrimitiveString(t)).trim()).filter(Boolean).slice(0, 12);
  const cleanTerm = decodeHtmlEntities(toSafePrimitiveString(term || '')).trim();
  const isStandaloneReq = standalone === true || String(standalone || '').trim().toLowerCase() === 'true' || String(standalone || '').trim() === '1';
  const cleanBranch = isStandaloneReq ? STANDALONE_TREE_KEY : normalizeTreeParam(branch);
  const isZeroAnnMode = cleanMode === 'zero_annotations';
  const isUnmappedMode = !isZeroAnnMode && (cleanMode === 'unmapped' || cleanBranch === '__unmapped_emerging__');
  const isBranchMode = Boolean(!isZeroAnnMode && !isUnmappedMode && cleanBranch && cleanTags.length === 0 && !cleanTerm);

  const filterKey = isZeroAnnMode
    ? 'zero_annotations'
    : (isUnmappedMode
      ? 'unmapped'
      : (cleanTags.length > 0
        ? `tags:${cleanMode}:${cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean).sort().join(',')}`
        : (cleanTerm ? `term:${cleanMode}:${slugifyInterestTerm(cleanTerm)}` : (isBranchMode ? `branch:${cleanBranch.toLowerCase()}` : 'all'))));
  const pinsCacheKey = `ws:${wid}:kw:${kid}:taxpins:${cleanSurface}:rel:${effIncludeRelated ? 1 : 0}:${filterKey}:s:${cleanSort}:l:${safeLimit}:o:${safeOffset}`;

  return await keywordTaxonomyPinsCache.getOrFetch(pinsCacheKey, async () => {
    const base = await getOrLoadKeywordTaxonomyBaseState(sql, {
      kid, wid, cleanSurface, includeRelated: effIncludeRelated, scopeCfg, refresh
    });
    let queryTags = cleanTags; let queryMode = cleanMode;
    let matchSlugSet = new Set(cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean));
    if (isUnmappedMode && cleanTags.length === 0 && !cleanTerm) {
      const unmappedSlugs = base.rows.filter((r) => r.slug && r.taxonomy_status !== 'mapped').map((r) => r.slug);
      if (unmappedSlugs.length === 0) return { success: true, keyword_id: kid, surface: cleanSurface, include_related: effIncludeRelated, total: 0, limit: safeLimit, offset: safeOffset, pins: [] };
      queryTags = unmappedSlugs; queryMode = 'any'; matchSlugSet = new Set(unmappedSlugs);
    } else if (!isZeroAnnMode && cleanTags.length === 0 && cleanTerm) {
      queryTags = [cleanTerm]; queryMode = cleanMode === 'modifier' ? 'modifier' : 'any';
      const ts = slugifyInterestTerm(cleanTerm); matchSlugSet = ts ? new Set([ts]) : new Set();
    } else if (isBranchMode) {
      const branchSlugs = base.rows.filter((r) => r.slug && matchesTaxonomyBranch(resolveRowTaxonomyBranch(r), cleanBranch, { isStandalone: r.is_standalone })).map((r) => r.slug);
      if (branchSlugs.length === 0) return { success: true, keyword_id: kid, surface: cleanSurface, include_related: effIncludeRelated, total: 0, limit: safeLimit, offset: safeOffset, pins: [] };
      queryTags = branchSlugs; queryMode = 'any'; matchSlugSet = new Set(branchSlugs);
    }
    const rows = await queryKeywordTaxonomyMatchingPins(sql, {
      kid, wid, lowerKeyword: base.lowerKeyword, linkedQueries: base.linkedQueries, surface: cleanSurface, includeRelated: effIncludeRelated,
      tags: queryTags, mode: queryMode, limit: safeLimit, offset: safeOffset, sort: cleanSort
    });
    const pins = (Array.isArray(rows) ? rows : []).map((r) => formatKeywordTaxonomyPinRow(r, { matchSlugSet, mode: queryMode }));
    const rawTotal = rows.length > 0 ? toNullableNumber(rows[0]?.total_matching) : 0;
    const total = rawTotal !== null ? Math.max(pins.length, Math.trunc(rawTotal)) : pins.length;
    return {
      success: true, keyword_id: kid, surface: cleanSurface, include_related: effIncludeRelated,
      mode: isZeroAnnMode ? 'zero_annotations' : (isUnmappedMode ? 'unmapped' : (isBranchMode ? 'branch' : cleanMode)),
      total, limit: safeLimit, offset: safeOffset, pins
    };
  }, { forceRefresh: Boolean(refresh) });
}
