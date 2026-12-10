/**
 * src/modules/keywords/campaign-taxonomy-service.mjs
 *
 * Campaign 6-Surface Taxonomy & Intelligence Service (`< 300 LOC`, 0 live Pinterest HTTP calls,
 * server-side `TtlSingleflightCache`, O(1) cached branch slug resolution & full paginated Branch Pins).
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { matchesTaxonomyBranch, resolveRowTaxonomyBranch, buildUnifiedCategoryTrees } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { campaignTaxonomyCache, campaignTaxonomyPinsCache } from '../../lib/cache-registry.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId, resolveVerifiedFolder, normalizeTaxonomyUnmappedRetryDays } from '../workspaces/context.mjs';
import { getLeanInterestTaxonomyCacheEntries, isInterestTaxonomyFresh, isPgProgrammingError } from './trends-cache.mjs';
import { formatFolderRow } from './folders-read.mjs';
import {
  VALID_CAMPAIGN_TAXONOMY_SURFACES, round1, buildTaxonomyEntrySummary,
  queryCampaignSurfaceCounts, queryCampaignScopedPinMetrics, queryCampaignSurfaceAnnotations,
  queryCampaignMatrixNgrams, queryCampaignKeywordsAndPivots
} from './campaign-taxonomy-sql.mjs';
import {
  queryCampaignTaxonomyMatchingPins, formatCampaignTaxonomyPinRow
} from './campaign-taxonomy-pins-sql.mjs';
import {
  round1OrNull, cmpVel, normalizeTreeParam, formatTaxFields,
  pickBestConstituentTaxonomy, toLeanExplorerRow, sliceCampaignExplorerRows,
  buildKeywordVisualIntelligenceAndTaxonomy, resolveDomainRowTaxonomySummary,
  resolveFullPhraseAndModifierChip, computePhrasePinMetrics,
  isRedundantSubstringTagCombo, selectCampaignBridges
} from './campaign-taxonomy-helpers.mjs';

export { buildKeywordVisualIntelligenceAndTaxonomy };

const VALID_PINS_SORTS = new Set(['velocity', 'saves', 'age']);

async function computeCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, folderRow }) {
  const pinSurface = cleanSurface === 'keywords_pivots' ? 'all' : cleanSurface;
  const [wsRows, surfaceCounts, scopedPinMetrics, annotationRows, ngramRaw, kwPivotData] = await Promise.all([
    sql`SELECT extraction_targets FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
      .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; }),
    queryCampaignSurfaceCounts(sql, { fid, wid }),
    queryCampaignScopedPinMetrics(sql, { fid, wid, surface: pinSurface }),
    queryCampaignSurfaceAnnotations(sql, { fid, wid, surface: pinSurface }),
    queryCampaignMatrixNgrams(sql, { fid, wid, surface: pinSurface }),
    queryCampaignKeywordsAndPivots(sql, { fid, wid })
  ]);

  const rawWsTargets = wsRows?.[0]?.extraction_targets ?? folderRow?.ws_extraction_targets;
  const formattedFolder = formatFolderRow({ ...folderRow, ws_extraction_targets: rawWsTargets }, wid);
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
  const trackedKwSlugSet = new Set(kwPivotData.keywords.map((k) => String(k.slug || slugifyInterestTerm(k.term || '')).trim()).filter(Boolean));
  const annRowsBySlug = new Map();
  const pinKeysBySlug = new Map();

  const formattedAnnRows = (Array.isArray(annotationRows) ? annotationRows : []).map((r) => {
    const slug = String(r.slug || '').trim();
    const tax = buildTaxonomyEntrySummary(slug, r.taxonomy_payload, r.taxonomy_updated_at);
    taxSummaryBySlug.set(slug, tax);
    trackTs(tax.taxonomy_updated_at);
    if (Array.isArray(r.pin_idxs)) pinKeysBySlug.set(slug, r.pin_idxs);
    const label = formatTagTitleCase(decodeHtmlEntities(toSafePrimitiveString(r.sample_tag || slug)).trim() || slug);
    const velSum = round1OrNull(r.velocity_sum);
    const velAvg = toNullableNumber(r.velocity_avg);
    const kwCount = Number(r.kw_count || 0);
    const row = {
      key: `ann:${slug}`, label, tag: label, slug, source_kind: 'annotation', source_type: 'annotation',
      pin_count: Number(r.pin_count || 0), kw_count: kwCount, keyword_overlap_count: kwCount,
      is_tracked_keyword: trackedKwSlugSet.has(slug), avg_saves: toNullableNumber(r.avg_saves), total_saves: Number(r.total_saves || 0),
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
    const slug = String(raw.slug || slugifyInterestTerm(raw.term || raw.expanded_term || '')).trim();
    if (!slug) return;
    const rawTax = buildTaxonomyEntrySummary(slug, raw.taxonomy_payload, raw.taxonomy_updated_at);
    const tax = resolveDomainRowTaxonomySummary(slug, rawTax, raw);
    if (!taxSummaryBySlug.has(slug) || (taxSummaryBySlug.get(slug)?.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped')) taxSummaryBySlug.set(slug, tax);
    trackTs(tax.taxonomy_updated_at);
    const isKw = sourceType === 'tracked_keyword';
    const candVol = tax.search_volume ?? toNullableNumber(raw.search_volume);
    const candInterestId = tax.interest_id || raw.interest_id || null;
    const candUrl = tax.canonical_url || sanitizeHttpUrl(toSafePrimitiveString(raw.idea_url || ''), { pinterestBase: true }) || null;
    const { fullTermRaw, fullLabel, modifierChip } = resolveFullPhraseAndModifierChip(raw, slug);
    const existing = kwPivotBySlug.get(slug);
    if (existing) {
      if (!existing.sources.includes(sourceType)) existing.sources.push(sourceType);
      if (isKw) { existing.source_kind = 'keyword'; existing.source_type = 'tracked_keyword'; existing.is_tracked_keyword = true; existing.kw_count = Math.max(1, existing.kw_count); existing.keyword_overlap_count = existing.kw_count; }
      if (!existing.modifier_chip && modifierChip) existing.modifier_chip = modifierChip;
      const prevVol = existing.search_volume;
      if (existing.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped') Object.assign(existing, formatTaxFields(tax));
      if (existing.search_volume == null) existing.search_volume = prevVol ?? candVol;
      if (!existing.interest_id && candInterestId) existing.interest_id = candInterestId;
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
    const kwCount = isKw ? Math.max(1, ann ? ann.kw_count : 1) : (ann ? ann.kw_count : 0);
    const velSum = phraseMetrics.daily_save_velocity;
    const velAvg = phraseMetrics.avg_velocity;
    const row = {
      key: `kwp:${slug}`, label: fullLabel, tag: fullLabel, slug, term: fullTermRaw, track_term: fullTermRaw, modifier_chip: modifierChip,
      source_kind: isKw ? 'keyword' : 'pivot', source_type: sourceType, sources: [sourceType],
      pin_count: phraseMetrics.pin_count, kw_count: kwCount, keyword_overlap_count: kwCount, is_tracked_keyword: isKw || trackedKwSlugSet.has(slug),
      avg_saves: phraseMetrics.avg_saves, total_saves: phraseMetrics.total_saves,
      daily_save_velocity: velSum, velocity_sum: velSum, avg_daily_velocity: velAvg, avg_velocity: velAvg, velocity_avg: velAvg,
      interest_id: candInterestId, canonical_url: candUrl, ...formatTaxFields(tax), search_volume: candVol,
      routing_status: raw.routing_status || (isKw ? 'tracked_keyword' : null), tags: [fullLabel], slugs: [slug], needsRemotePins: true
    };
    kwPivotBySlug.set(slug, row);
    kwPivotRows.push(row);
  };
  for (const kw of kwPivotData.keywords) pushPivot(kw, 'tracked_keyword');
  for (const ex of kwPivotData.expansions) pushPivot(ex, ex.source_type || 'expansion');

  const cleanPairRaw = ngramRaw.pairs.filter((p) => !isRedundantSubstringTagCombo([p.slug_a, p.slug_b])).slice(0, 60);
  const cleanTripletRaw = ngramRaw.triplets.filter((t) => !isRedundantSubstringTagCombo([t.slug_a, t.slug_b, t.slug_c])).slice(0, 40);

  const combPairSlugs = cleanPairRaw.map((p) => slugifyInterestTerm(`${p.tag_a} ${p.tag_b}`)).filter(Boolean);
  if (combPairSlugs.length > 0) {
    const extraTax = await getLeanInterestTaxonomyCacheEntries(sql, combPairSlugs, { country: 'US' });
    for (const [slug, entry] of extraTax.entries()) {
      if (!taxSummaryBySlug.has(slug)) { const s = buildTaxonomyEntrySummary(slug, entry?.payload, entry?.updated_at); taxSummaryBySlug.set(slug, s); trackTs(s.taxonomy_updated_at); }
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
    const kwCount = Number(p.kw_count || 0);
    return {
      key: `pair:${p.slug_a}||${p.slug_b}`, label: `${tagA} + ${tagB}`, slug: combSlug || p.slug_a,
      tag_a: tagA, tag_b: tagB, tags: [tagA, tagB], slugs: [p.slug_a, p.slug_b], pin_count: Number(p.pin_count || 0),
      kw_count: kwCount, keyword_overlap_count: kwCount,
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
    const kwCount = Number(t.kw_count || 0);
    return {
      key: `triplet:${slugs.join('||')}`, label: tags.join(' + '), slug: slugs[0], tags, slugs, pin_count: Number(t.pin_count || 0),
      kw_count: kwCount, keyword_overlap_count: kwCount,
      lift: Math.round((((Number(t.pin_count) + 1) * nPlus4 * nPlus4) / ((Number(t.fa || 1) + 2) * (Number(t.fb || 1) + 2) * (Number(t.fc || 1) + 2))) * 100) / 100,
      avg_saves: toNullableNumber(t.avg_saves), total_saves: Number(t.total_saves || 0),
      daily_save_velocity: round1OrNull(t.velocity_sum), avg_daily_velocity: velAvg, avg_velocity: velAvg,
      ...formatTaxFields(tax), is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null, needsRemotePins: true
    };
  });

  const baseRows = cleanSurface === 'keywords_pivots' ? kwPivotRows : formattedAnnRows;
  const treeInputRows = pinMetricsByKey.size > 0 ? baseRows.map((row) => ({ ...row, pin_keys: pinKeysBySlug.get(row.slug) || [] })) : baseRows;
  const { category_trees, taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeInputRows, { pinMetricsByKey });
  const wsTargetsObj = typeof rawWsTargets === 'string'
    ? (() => { try { const p = JSON.parse(rawWsTargets); return (p && typeof p === 'object') ? p : {}; } catch (_) { return {}; } })()
    : ((rawWsTargets && typeof rawWsTargets === 'object') ? rawWsTargets : {});
  const unmappedRefreshDays = normalizeTaxonomyUnmappedRetryDays(wsTargetsObj.taxonomy_unmapped_retry_days, 30);
  const effRefreshDays = formattedFolder.effective_taxonomy_refresh_days;
  const mappedTotal = baseRows.filter((r) => r.taxonomy_status === 'mapped').length;
  const unmappedTotal = baseRows.filter((r) => r.taxonomy_status === 'unmapped').length;
  const standaloneTotal = baseRows.filter((r) => r.is_standalone === true).length;
  const freshTotal = baseRows.filter((r) => r.taxonomy_updated_at && isInterestTaxonomyFresh(r.taxonomy_updated_at, effRefreshDays, { mapped: r.taxonomy_status !== 'unmapped', unmappedRefreshDays })).length;
  const lastUpdatedIso = maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null;
  const modifiers = kwPivotRows.filter((r) => r.source_type !== 'tracked_keyword')
    .sort((a, b) => cmpVel(a, b) || ((b.search_volume ?? -1) - (a.search_volume ?? -1)) || (b.pin_count - a.pin_count)).slice(0, 60);

  const velSrc = pinMetricsByKey.size > 0
    ? Array.from(pinMetricsByKey.values()).map((pm) => pm.vel)
    : baseRows.map((r) => r.daily_save_velocity);
  const validVels = velSrc.filter((v) => v !== null && v !== undefined);
  const totalVel24h = validVels.length > 0 ? round1(validVels.reduce((s, v) => s + Math.max(0, v), 0)) : null;

  const campaignTotalUniqueSlugs = surfaceCounts.total_unique_slugs !== null && surfaceCounts.total_unique_slugs !== undefined
    ? Number(surfaceCounts.total_unique_slugs)
    : formattedAnnRows.length;
  const bridges = selectCampaignBridges(formattedAnnRows, 60);

  return {
    surface_counts: { ...surfaceCounts, total_unique_slugs: campaignTotalUniqueSlugs },
    telemetry: {
      total_pins: surfaceCounts[pinSurface] || 0, total_unique_slugs: baseRows.length,
      campaign_total_unique_slugs: campaignTotalUniqueSlugs, total_annotations: baseRows.length,
      mapped_count: mappedTotal, unmapped_count: unmappedTotal, standalone_count: standaloneTotal,
      pending_count: Math.max(0, baseRows.length - mappedTotal - unmappedTotal),
      fresh_count: freshTotal, stale_count: Math.max(0, (mappedTotal + unmappedTotal) - freshTotal),
      coverage_pct: baseRows.length > 0 ? Math.round(((mappedTotal + unmappedTotal) / baseRows.length) * 100) : 0,
      total_search_volume: baseRows.reduce((s, r) => s + Number(r.search_volume || 0), 0), total_velocity_24h: totalVel24h,
      last_synced_at: formattedFolder.taxonomy_last_synced_at, taxonomy_last_synced_at: formattedFolder.taxonomy_last_synced_at,
      latest_cache_updated_at: lastUpdatedIso, last_updated_at: lastUpdatedIso,
      taxonomy_refresh_days: formattedFolder.taxonomy_refresh_days, effective_taxonomy_refresh_days: effRefreshDays
    },
    category_trees,
    taxonomy_hierarchy,
    matrix: { pairs, triplets, bridges, modifiers, last_updated_at: lastUpdatedIso },
    baseRows,
    leanRows: baseRows.map(toLeanExplorerRow)
  };
}

async function getOrLoadCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, folderRow, refresh = false }) {
  const cacheKey = `ws:${wid}:folder:${fid}:tax:${cleanSurface}`;
  return await campaignTaxonomyCache.getOrFetch(
    cacheKey,
    async () => await computeCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, folderRow }),
    { forceRefresh: Boolean(refresh) }
  );
}

export async function getCampaignTaxonomyIntelligence(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', tree = '', q = '',
  sort = 'velocity', page = 1, limit = 25, refresh = false, includeAll = true, verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const cleanSurface = String(surface || 'all').trim().toLowerCase() || 'all';
  if (!VALID_CAMPAIGN_TAXONOMY_SURFACES.includes(cleanSurface)) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${VALID_CAMPAIGN_TAXONOMY_SURFACES.join(', ')}`);
  }

  const baseState = await getOrLoadCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, folderRow, refresh });
  const explorer = sliceCampaignExplorerRows(baseState.baseRows, {
    tree, q, sort, page, limit, includeAll, leanRows: baseState.leanRows
  });

  return {
    success: true,
    folder_id: fid,
    workspace_id: wid,
    surface: cleanSurface,
    surface_counts: baseState.surface_counts,
    telemetry: baseState.telemetry,
    category_trees: baseState.category_trees,
    taxonomy_hierarchy: baseState.taxonomy_hierarchy,
    explorer,
    matrix: baseState.matrix
  };
}

export async function getCampaignTaxonomyPins(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', tags = [], tree = '', mode = 'all',
  page = 1, limit = 48, sort = 'velocity', refresh = false, verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const cleanSurface = String(surface || 'all').trim().toLowerCase() || 'all';
  if (!VALID_CAMPAIGN_TAXONOMY_SURFACES.includes(cleanSurface)) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${VALID_CAMPAIGN_TAXONOMY_SURFACES.join(', ')}`);
  }
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 48));
  const rawSort = String(sort || 'velocity').trim().toLowerCase();
  const cleanSort = VALID_PINS_SORTS.has(rawSort) ? rawSort : 'velocity';
  const rawMode = String(mode || 'all').trim().toLowerCase();
  const cleanMode = ['all', 'tags', 'any', 'modifier'].includes(rawMode) ? rawMode : 'all';
  const rawTags = Array.isArray(tags) ? tags : String(tags || '').split(/[|,]+/).map((s) => s.trim()).filter(Boolean);
  const cleanTags = rawTags.map((t) => decodeHtmlEntities(toSafePrimitiveString(t)).trim()).filter(Boolean).slice(0, 12);
  const cleanTree = normalizeTreeParam(tree);
  const pinSurface = cleanSurface === 'keywords_pivots' ? 'all' : cleanSurface;
  const isTreeMode = Boolean(cleanTree && cleanTags.length === 0);

  const normTagsKey = cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean).sort().join(',');
  const pinsCacheKey = `ws:${wid}:folder:${fid}:taxpins:${cleanSurface}:${isTreeMode ? `tree:${cleanTree.toLowerCase()}` : `tags:${cleanMode}:${normTagsKey}`}:s:${cleanSort}:p:${safePage}:l:${safeLimit}`;

  return await campaignTaxonomyPinsCache.getOrFetch(
    pinsCacheKey,
    async () => {
      let queryTags = cleanTags;
      let queryMode = cleanMode;
      let matchSlugSet = new Set(cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean));

      if (isTreeMode) {
        const baseState = await getOrLoadCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface: pinSurface, folderRow, refresh });
        const branchSlugs = [];
        for (const row of baseState.baseRows) {
          if (row.slug && matchesTaxonomyBranch(resolveRowTaxonomyBranch(row), cleanTree, { isStandalone: row.is_standalone })) {
            branchSlugs.push(row.slug);
          }
        }
        if (branchSlugs.length === 0) {
          return {
            success: true, folder_id: fid, workspace_id: wid, surface: cleanSurface, tree: cleanTree,
            tags: cleanTags, mode: 'tree', sort: cleanSort, total: 0, page: safePage, limit: safeLimit, total_pages: 1, pins: []
          };
        }
        queryTags = branchSlugs;
        queryMode = 'any';
        matchSlugSet = new Set(branchSlugs);
      }

      const rows = await queryCampaignTaxonomyMatchingPins(sql, {
        fid, wid, surface: pinSurface, tags: queryTags, mode: queryMode, page: safePage, limit: safeLimit, sort: cleanSort
      });
      const pins = (Array.isArray(rows) ? rows : []).map((r) => formatCampaignTaxonomyPinRow(r, { fid, matchSlugSet, mode: queryMode }));
      const rawTotal = rows.length > 0 ? toNullableNumber(rows[0]?.total_matching) : 0;
      const total = rawTotal !== null ? Math.max(pins.length, Math.trunc(rawTotal)) : pins.length;
      const total_pages = Math.max(1, Math.ceil(total / safeLimit));

      return {
        success: true,
        folder_id: fid,
        workspace_id: wid,
        surface: cleanSurface,
        ...(cleanTree ? { tree: cleanTree } : {}),
        tags: cleanTags,
        mode: isTreeMode ? 'tree' : cleanMode,
        sort: cleanSort,
        total,
        page: safePage,
        limit: safeLimit,
        total_pages,
        pins
      };
    },
    { forceRefresh: Boolean(refresh) }
  );
}
