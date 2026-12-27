/**
 * src/modules/keywords/scoped-taxonomy-compute.mjs
 *
 * Scoped Taxonomy Snapshot Computation & 3-Tier Include-Related Config Resolution (`< 320 LOC`, 0 SCCs).
 * Shared by BOTH Campaign Taxonomy and Single-Keyword Taxonomy via `scoped-taxonomy-engine.mjs`.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { buildUnifiedCategoryTrees, resolveRowTaxonomyBranch } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { scopedTaxonomyCache } from '../../lib/cache-registry.mjs';
import {
  WORKSPACE_OPERATIONAL_DEFAULTS,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyScopeIncludeRelated,
  resolveEffectiveExecutionMode
} from '../workspaces/context.mjs';
import { getLeanInterestTaxonomyCacheEntries, isInterestTaxonomyFresh } from './trends-cache.mjs';
import { formatFolderRow } from './folders-read.mjs';
import { round1, buildTaxonomyEntrySummary } from './taxonomy-sql-shared.mjs';
import {
  parseWsTargetsObj, cmpVel, formatTaxFields, pickBestConstituentTaxonomy, buildEphemeralPhraseIndex,
  resolveDomainRowTaxonomySummary, resolveFullPhraseAndModifierChip, computePhrasePinMetrics
} from './campaign-taxonomy-helpers.mjs';
import { indexAndMineScopedPins } from './scoped-taxonomy-apriori.mjs';
import { queryScopedTaxonomyUniverse, queryScopedKeywordsAndPivots, queryScopedTrackedKeywordSlugs } from './scoped-taxonomy-sql.mjs';
import { buildMasterDetailTaxonomyStudioPayload } from './campaign-taxonomy-studio-payload.mjs';

function resolveNullableTotalSaves(rec) {
  if (!rec || (rec.avg_saves === null && !(Number(rec.total_saves) > 0))) return null;
  return toNullableNumber(rec.total_saves);
}

function collectTupleDirectLookupSlugs(rawPairs, rawTriplets, { maxPairs = 120, maxTriplets = 80 } = {}) {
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

/**
 * Mined 2-Tag Pair & 3-Tag Triplet Taxonomy Enrichment with Honest Anchor Volume
 * (`direct` mapped phrase vs `constituent` peak-tag fallback vs `none`).
 */
function formatMinedTuplesWithTaxonomy(rawTuples, taxSummaryBySlug, { totalScopedPins = 0, tupleSize = 2, includeKwCount = false } = {}) {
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
      key: `${prefix}:${slugs.join('||')}`, tuple_size: tupleSize, label: tags.join(' + '), tags, slugs,
      pin_count: pc, share_pct: safeTotal > 0 ? round1((pc / safeTotal) * 100) : 0,
      ...(tomb > 0 ? { tombstoned_count: tomb } : {}),
      daily_save_velocity: rec.velocity_sum ?? null, velocity_avg: rec.velocity_avg ?? null,
      total_saves: resolveNullableTotalSaves(rec), avg_saves: rec.avg_saves ?? null,
      domain_count: Number(rec.domain_count || 0), ...(includeKwCount ? { kw_count: Number(rec.kw_count || 0) } : {}),
      lift: Number(rec.lift || 0), anchor_volume: anchorVol, anchor_volume_source: anchorSource,
      ...(anchorLabel ? { anchor_volume_label: anchorLabel } : {}), search_volume: anchorVol,
      is_peak_tag_taxonomy: anchorSource === 'constituent', peak_tag_label: anchorLabel,
      ...(branch ? { branch } : {}), ...formatTaxFields(chosenTax)
    };
  }).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || (b.lift - a.lift) || ((b.total_saves ?? -1) - (a.total_saves ?? -1)));
}

export function buildScopedBaseCacheKey({ scope, wid, fid, kid, cleanSurface, includeRelated }) {
  const relBit = includeRelated ? 1 : 0;
  return scope === 'campaign'
    ? `ws:${wid}:folder:${fid}:tax:${cleanSurface}:rel:${relBit}`
    : `ws:${wid}:kw:${kid}:tax:${cleanSurface}:rel:${relBit}`;
}

/**
 * Deterministic 3-tier Include-Related resolution:
 * explicit query param -> campaign folder metadata (`metadata.taxonomy_scope_include_related`) -> workspace discovery default -> `true`.
 */
export async function resolveScopedTaxonomyConfig(sql, { wid, folderRow = null, explicitIncludeRelated = null, env = process.env }) {
  const wsRows = await sql`SELECT taxonomy_refresh_days, taxonomy_scope_include_related FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
    .catch((err) => { if (isFatalPgSqlError(err)) throw err; return []; });
  const wsRow = wsRows?.[0] || null;
  const wsRefreshRaw = wsRow?.taxonomy_refresh_days ?? folderRow?.ws_taxonomy_refresh_days;
  const wsIncludeRelatedRaw = wsRow?.taxonomy_scope_include_related ?? folderRow?.ws_taxonomy_scope_include_related;
  const folderMeta = parseWsTargetsObj(folderRow?.metadata);
  const hasFolderOverride = typeof folderMeta.taxonomy_scope_include_related === 'boolean';
  const wsDefault = normalizeTaxonomyScopeIncludeRelated(wsIncludeRelatedRaw, true);
  const includeRelated = typeof explicitIncludeRelated === 'boolean'
    ? explicitIncludeRelated
    : (hasFolderOverride ? folderMeta.taxonomy_scope_include_related : wsDefault);
  const includeRelatedSource = typeof explicitIncludeRelated === 'boolean'
    ? 'query'
    : (hasFolderOverride ? 'campaign_folder' : 'workspace_default');

  const executionMode = resolveEffectiveExecutionMode({ requestedMode: null, env });
  const refreshDays = normalizeTaxonomyRefreshDays(wsRefreshRaw, 7);
  const unmappedRetryDays = WORKSPACE_OPERATIONAL_DEFAULTS.taxonomy_unmapped_retry_days;
  return {
    wsTaxonomyRefreshDays: refreshDays,
    wsTaxonomyScopeIncludeRelated: wsDefault,
    includeRelated,
    includeRelatedSource,
    executionMode,
    refreshDays,
    unmappedRetryDays
  };
}

export function buildLinkedQueriesForKeyword(seedRow, expansions) {
  const lowerKeyword = toSafePrimitiveString(seedRow?.term || '').trim().toLowerCase();
  const linked = new Set();
  const add = (v) => { const c = toSafePrimitiveString(v || '').trim().toLowerCase(); if (c) linked.add(c); };
  add(lowerKeyword);
  add(seedRow?.canonical_keyword);
  for (const ex of (Array.isArray(expansions) ? expansions : [])) {
    add(ex?.expanded_term || ex?.term);
    add(ex?.seed_term);
  }
  return { lowerKeyword, linkedQueries: Array.from(linked).slice(0, 250) };
}

function summarizeTermRows(rows) {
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

const pivotSlugOf = (raw) => String(raw?.slug || slugifyInterestTerm(raw?.term || raw?.expanded_term || '')).trim();

export async function computeScopedTaxonomyBaseState(sql, {
  scope, fid = null, kid = null, wid, cleanSurface, includeRelated, folderRow = null, scopeCfg
}) {
  const isCamp = scope === 'campaign';
  // Campaign non-`all` surfaces never surface pivot rows: skip pivot SQL + phrase matching (tracked slugs only).
  const skipPivots = isCamp && cleanSurface !== 'all';
  let kwPivotData; let lowerKeyword = ''; let linkedQueries = []; let universe;

  if (isCamp) {
    [kwPivotData, universe] = await Promise.all([
      skipPivots
        ? queryScopedTrackedKeywordSlugs(sql, { fid, wid }).then((trackedSlugs) => ({ seed: null, keywords: [], expansions: [], trackedSlugs }))
        : queryScopedKeywordsAndPivots(sql, { scope: 'campaign', fid, wid }),
      queryScopedTaxonomyUniverse(sql, { scope: 'campaign', fid, wid, surface: cleanSurface, includeRelated })
    ]);
  } else {
    kwPivotData = await queryScopedKeywordsAndPivots(sql, { scope: 'keyword', kid, wid });
    const built = buildLinkedQueriesForKeyword(kwPivotData.seed, kwPivotData.expansions);
    lowerKeyword = built.lowerKeyword;
    linkedQueries = built.linkedQueries;
    universe = await queryScopedTaxonomyUniverse(sql, {
      scope: 'keyword', kid, wid, lowerKeyword, linkedQueries, surface: cleanSurface, includeRelated
    });
  }

  const { surfaceCounts, pinRows } = universe;
  const totalScopedPins = Number(surfaceCounts[cleanSurface] ?? pinRows.length ?? 0);
  const mined = indexAndMineScopedPins(pinRows, { totalScopedPins, includeKwCount: isCamp });
  const zeroAnnotationPinsCount = mined.zeroAnnotationPinIdxs.length > 0
    ? mined.zeroAnnotationPinIdxs.length
    : Number(surfaceCounts.zero_annotation_pins_count || 0);

  const directTupleSlugs = collectTupleDirectLookupSlugs(mined.rawPairs, mined.rawTriplets);
  const pivotSources = isCamp ? kwPivotData.keywords.map((k) => [k, 'tracked_keyword']) : (kwPivotData.seed ? [[kwPivotData.seed, 'seed']] : []);
  for (const ex of kwPivotData.expansions) pivotSources.push([ex, ex.source_type || 'expansion']);
  // I3: hydrate seed/keyword/expansion pivot taxonomy from the slim lean dictionary in the SAME batch lookup.
  const allLookupSlugs = Array.from(new Set([...mined.singleTags.map((t) => t.slug), ...directTupleSlugs, ...pivotSources.map(([raw]) => pivotSlugOf(raw))])).filter(Boolean);
  const taxCacheMap = allLookupSlugs.length > 0
    ? await getLeanInterestTaxonomyCacheEntries(sql, allLookupSlugs, { country: 'US' })
    : new Map();

  const taxSummaryBySlug = new Map();
  let maxUpdatedMs = 0;
  const trackTs = (iso) => { const ms = iso ? Date.parse(iso) : 0; if (Number.isFinite(ms) && ms > maxUpdatedMs) maxUpdatedMs = ms; };
  for (const slug of allLookupSlugs) {
    const entry = taxCacheMap.get(slug) || null;
    const sum = buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at);
    taxSummaryBySlug.set(slug, sum);
    trackTs(sum.taxonomy_updated_at);
  }

  const trackedKwSlugSet = kwPivotData.trackedSlugs instanceof Set ? kwPivotData.trackedSlugs : new Set(
    (isCamp ? kwPivotData.keywords : (kwPivotData.seed ? [kwPivotData.seed] : []))
      .map((k) => String(k?.slug || slugifyInterestTerm(k?.term || '')).trim())
      .filter(Boolean)
  );
  const annRowsBySlug = new Map();
  const pinKeysBySlug = new Map();

  const formattedAnnRows = mined.singleTags.map((t) => {
    const tax = taxSummaryBySlug.get(t.slug) || buildTaxonomyEntrySummary(t.slug, null, null);
    if (Array.isArray(t.pin_idxs)) pinKeysBySlug.set(t.slug, t.pin_idxs);
    const row = {
      key: `ann:${t.slug}`, label: t.label, tag: t.label, slug: t.slug,
      source_kind: 'annotation', source_type: 'annotation', sources: ['annotation'],
      pin_count: t.pin_count, ...(t.tombstoned_count > 0 ? { tombstoned_count: t.tombstoned_count } : {}),
      domain_count: t.domain_count, kw_count: t.kw_count, keyword_overlap_count: t.kw_count,
      is_tracked_keyword: trackedKwSlugSet.has(t.slug), avg_saves: t.avg_saves, total_saves: resolveNullableTotalSaves(t),
      daily_save_velocity: t.velocity_sum, velocity_sum: t.velocity_sum,
      avg_daily_velocity: t.velocity_avg, avg_velocity: t.velocity_avg, velocity_avg: t.velocity_avg,
      interest_id: tax.interest_id, canonical_url: tax.canonical_url, ...formatTaxFields(tax),
      routing_status: null, tags: [t.label], slugs: [t.slug], needsRemotePins: true
    };
    annRowsBySlug.set(t.slug, row);
    return row;
  }).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.total_saves ?? -1) - (a.total_saves ?? -1)));

  const kwPivotRows = [];
  const kwPivotBySlug = new Map();
  // Ephemeral numeric bigram phrase index (built once, only when pivot metrics surface on `all`; GC'd on return).
  const phraseIndex = (cleanSurface === 'all' && pivotSources.length > 0 && mined.pinProjections.length > 0)
    ? buildEphemeralPhraseIndex(mined.pinProjections, mined.tokenToPinIdxs) : null;
  const pushPivot = (raw, sourceType) => {
    const slug = pivotSlugOf(raw);
    if (!slug) return;
    const prevTax = taxSummaryBySlug.get(slug);
    const tax = resolveDomainRowTaxonomySummary(slug, prevTax || buildTaxonomyEntrySummary(slug, null, null), raw);
    if (!prevTax || (prevTax.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped')) taxSummaryBySlug.set(slug, tax);
    trackTs(tax.taxonomy_updated_at);
    const isKw = sourceType === 'tracked_keyword' || sourceType === 'seed';
    const candVol = tax.search_volume ?? toNullableNumber(raw.search_volume);
    const candId = tax.interest_id || raw.interest_id || null;
    const candUrl = tax.canonical_url || sanitizeHttpUrl(toSafePrimitiveString(raw.idea_url || ''), { pinterestBase: true }) || null;
    const { fullTermRaw, fullLabel, modifierChip } = resolveFullPhraseAndModifierChip(raw, slug);
    const existing = kwPivotBySlug.get(slug);
    if (existing) {
      if (!existing.sources.includes(sourceType)) existing.sources.push(sourceType);
      if (isKw) { existing.source_kind = isCamp ? 'keyword' : 'seed'; existing.source_type = sourceType; existing.is_tracked_keyword = true; existing.kw_count = Math.max(1, existing.kw_count); existing.keyword_overlap_count = existing.kw_count; }
      if (!existing.modifier_chip && modifierChip) existing.modifier_chip = modifierChip;
      if (existing.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped') Object.assign(existing, formatTaxFields(tax));
      if (existing.search_volume == null && candVol != null) existing.search_volume = candVol;
      if (!existing.interest_id && candId) existing.interest_id = candId;
      if (!existing.canonical_url && candUrl) existing.canonical_url = candUrl;
      return;
    }
    const ann = annRowsBySlug.get(slug);
    // N6: annotation-backed slugs keep their exact annotation pin metrics (0 phrase scans).
    const pm = (!ann && phraseIndex)
      ? computePhrasePinMetrics(slug, mined.pinProjections, phraseIndex)
      : { pin_count: ann ? ann.pin_count : 0, tombstoned_count: ann?.tombstoned_count || 0, total_saves: ann ? ann.total_saves : null, avg_saves: ann ? ann.avg_saves : null, daily_save_velocity: ann ? ann.daily_save_velocity : null, avg_velocity: ann ? ann.avg_velocity : null, pin_idxs: [] };
    if (pm.pin_idxs.length > 0 && !pinKeysBySlug.has(slug)) pinKeysBySlug.set(slug, pm.pin_idxs);
    const kwCount = isKw ? Math.max(1, ann ? ann.kw_count : 1) : (ann ? ann.kw_count : 0);
    const row = {
      key: `${isCamp ? 'kwp' : 'kw'}:${slug}`, label: fullLabel, tag: fullLabel, slug, term: fullTermRaw, track_term: fullTermRaw,
      modifier_chip: modifierChip, source_kind: isKw ? (isCamp ? 'keyword' : 'seed') : (isCamp ? 'pivot' : 'expansion'),
      source_type: sourceType, sources: [sourceType, ...(ann ? ['annotation'] : [])],
      pin_count: pm.pin_count, ...(pm.tombstoned_count > 0 ? { tombstoned_count: pm.tombstoned_count } : {}),
      kw_count: kwCount, keyword_overlap_count: kwCount, is_tracked_keyword: isKw || trackedKwSlugSet.has(slug),
      avg_saves: pm.avg_saves, total_saves: resolveNullableTotalSaves(pm), daily_save_velocity: pm.daily_save_velocity, velocity_sum: pm.daily_save_velocity,
      avg_daily_velocity: pm.avg_velocity, avg_velocity: pm.avg_velocity, velocity_avg: pm.avg_velocity,
      interest_id: candId, canonical_url: candUrl, ...formatTaxFields(tax), search_volume: candVol,
      routing_status: raw.routing_status || (isKw ? 'tracked_keyword' : null), tags: [fullLabel], slugs: [slug], needsRemotePins: true,
      ...(ann ? {} : { match_mode: 'modifier' })
    };
    kwPivotBySlug.set(slug, row);
    kwPivotRows.push(row);
  };
  if (!skipPivots) for (const [raw, st] of pivotSources) pushPivot(raw, st);

  const pairs = formatMinedTuplesWithTaxonomy(mined.rawPairs, taxSummaryBySlug, { totalScopedPins, tupleSize: 2, includeKwCount: isCamp });
  const triplets = formatMinedTuplesWithTaxonomy(mined.rawTriplets, taxSummaryBySlug, { totalScopedPins, tupleSize: 3, includeKwCount: isCamp });

  let baseRows;
  if (cleanSurface === 'all') {
    const merged = new Map();
    for (const r of formattedAnnRows) merged.set(r.slug, { ...r, sources: [...r.sources] });
    for (const kr of kwPivotRows) {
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
    baseRows = Array.from(merged.values()).sort((a, b) => cmpVel(a, b) || (b.pin_count - a.pin_count) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)));
  } else {
    baseRows = formattedAnnRows;
  }

  const treeInputRows = mined.pinMetricsByKey.size > 0
    ? baseRows.map((row) => ({ ...row, pin_keys: pinKeysBySlug.get(row.slug) || [] }))
    : baseRows;
  const { taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeInputRows, {
    pinMetricsByKey: mined.pinMetricsByKey, totalScopedPins, maxRoots: 60
  });

  const formattedFolder = isCamp && folderRow
    ? formatFolderRow({
        ...folderRow,
        ws_taxonomy_refresh_days: scopeCfg.wsTaxonomyRefreshDays ?? scopeCfg.refreshDays,
        ws_taxonomy_scope_include_related: scopeCfg.wsTaxonomyScopeIncludeRelated
      }, wid)
    : null;
  const effRefreshDays = formattedFolder ? formattedFolder.effective_taxonomy_refresh_days : scopeCfg.refreshDays;
  const summary = summarizeTermRows(baseRows);
  const standaloneTotal = baseRows.filter((r) => r.is_standalone === true).length;
  const freshTotal = baseRows.filter((r) => r.taxonomy_updated_at && isInterestTaxonomyFresh(r.taxonomy_updated_at, effRefreshDays, { mapped: r.taxonomy_status !== 'unmapped', unmappedRefreshDays: scopeCfg.unmappedRetryDays })).length;
  const staleTotal = Math.max(0, (summary.mapped_terms + summary.unmapped_terms) - freshTotal);
  const lastUpdatedIso = maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null;
  const velSrc = mined.pinMetricsByKey.size > 0
    ? Array.from(mined.pinMetricsByKey.values()).map((pm) => pm.vel)
    : baseRows.map((r) => r.daily_save_velocity);
  const validVels = velSrc.filter((v) => v !== null && v !== undefined);
  const totalVel24h = validVels.length > 0 ? round1(validVels.reduce((s, v) => s + Math.max(0, v), 0)) : null;

  const studio = buildMasterDetailTaxonomyStudioPayload({
    baseRows: treeInputRows, taxonomyHierarchy: taxonomy_hierarchy, pairs, triplets,
    pinMetricsByKey: mined.pinMetricsByKey, totalScopedPins,
    refreshDays: effRefreshDays, unmappedRetryDays: scopeCfg.unmappedRetryDays
  });

  let campaignTotalUniqueSlugs = baseRows.length;
  if (isCamp && cleanSurface !== 'all') {
    const cachedAllTotalSlugs = scopedTaxonomyCache.get(
      buildScopedBaseCacheKey({ scope: 'campaign', wid, fid, kid: null, cleanSurface: 'all', includeRelated })
    )?.telemetry?.campaign_total_unique_slugs;
    const folderTermsCount = formattedFolder?.taxonomy_terms_count;
    if (Number.isInteger(cachedAllTotalSlugs) && cachedAllTotalSlugs >= 0) {
      campaignTotalUniqueSlugs = cachedAllTotalSlugs;
    } else if (Number.isInteger(folderTermsCount) && folderTermsCount > 0) {
      campaignTotalUniqueSlugs = folderTermsCount;
    }
  }

  const unmappedSlugs = baseRows.filter((r) => r.slug && r.taxonomy_status !== 'mapped').map((r) => r.slug);

  return {
    lowerKeyword, linkedQueries, include_related: includeRelated,
    surface_counts: { ...surfaceCounts, total_unique_slugs: baseRows.length }, summary,
    telemetry: {
      total_pins: totalScopedPins, total_unique_slugs: baseRows.length,
      ...(isCamp ? { campaign_total_unique_slugs: campaignTotalUniqueSlugs, total_annotations: baseRows.length } : {}),
      mapped_count: summary.mapped_terms, unmapped_count: summary.unmapped_terms, standalone_count: standaloneTotal,
      pending_count: summary.pending_terms, fresh_count: freshTotal, stale_count: staleTotal, due_count: summary.pending_terms + staleTotal,
      zero_annotation_pins_count: zeroAnnotationPinsCount, tombstoned_annotated_pins_count: Number(surfaceCounts.tombstoned_annotated_pins_count || 0),
      coverage_pct: baseRows.length > 0 ? Math.round(((summary.mapped_terms + summary.unmapped_terms) / baseRows.length) * 100) : 0,
      mapped_pct: baseRows.length > 0 ? Math.round((summary.mapped_terms / baseRows.length) * 1000) / 10 : 0,
      velocity_ready_pins: validVels.length, total_search_volume: summary.total_volume, total_velocity_24h: totalVel24h,
      ...(formattedFolder ? { last_synced_at: formattedFolder.taxonomy_last_synced_at, taxonomy_last_synced_at: formattedFolder.taxonomy_last_synced_at, latest_cache_updated_at: lastUpdatedIso, taxonomy_refresh_days: formattedFolder.taxonomy_refresh_days } : {}),
      last_updated_at: lastUpdatedIso, effective_taxonomy_refresh_days: effRefreshDays,
      include_related: includeRelated, include_related_source: scopeCfg.includeRelatedSource, execution_mode: scopeCfg.executionMode
    },
    category_capsules: studio.category_capsules, unmappedSlugs, zeroAnnotationPinIdxs: mined.zeroAnnotationPinIdxs,
    last_updated_at: lastUpdatedIso, pinRecords: mined.pinRecords, slugToPinIdxs: mined.slugToPinIdxs, tokenToPinIdxs: mined.tokenToPinIdxs, studioFull: studio.studioFull
  };
}
