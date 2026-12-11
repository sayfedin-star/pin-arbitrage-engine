/**
 * src/modules/keywords/campaign-taxonomy-service.mjs
 *
 * Unified Master-Detail Campaign Taxonomy Studio Service (`< 360 LOC`, 0 live HTTP calls).
 * - Central registered caches (`campaignTaxonomyCache`, `campaignTaxonomyPinsCache`) keyed by `ws:${wid}:folder:${fid}:tax:${surface}:rel:${0|1}`
 * - 6 canonical surfaces (`all | organic_serp | newborn | related | creators | promoted_ads`)
 * - End-to-end `include_related` scope toggle + `< 150 KiB` Master-Detail payload (no 5k `all_rows` bloat)
 * - Lazy on-demand matching pins (`/taxonomy/pins`) including `zero_annotations` and `unmapped` modes
 */

import { formatTagTitleCase } from '../../domain/pin-intelligence.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { matchesTaxonomyBranch, resolveRowTaxonomyBranch, buildUnifiedCategoryTrees } from '../../domain/taxonomy-tree.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { campaignTaxonomyCache, campaignTaxonomyPinsCache } from '../../lib/cache-registry.mjs';
import { createHttpError } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyInteractiveSyncLimit
} from '../workspaces/context.mjs';
import { getLeanInterestTaxonomyCacheEntries, isInterestTaxonomyFresh, isPgProgrammingError } from './trends-cache.mjs';
import { formatFolderRow } from './folders-read.mjs';
import {
  CANONICAL_TAXONOMY_SURFACES,
  normalizeTaxonomySurfaceParam,
  round1,
  buildTaxonomyEntrySummary,
  queryCampaignSurfaceCounts,
  queryCampaignScopedPinMetrics,
  queryCampaignSurfaceAnnotations,
  queryCampaignMatrixPairs,
  queryCampaignKeywordsAndPivots
} from './campaign-taxonomy-sql.mjs';
import { queryCampaignTaxonomyMatchingPins, formatCampaignTaxonomyPinRow } from './campaign-taxonomy-pins-sql.mjs';
import {
  round1OrNull, normalizeTreeParam, formatTaxFields,
  pickBestConstituentTaxonomy, toLeanWireCategoryTree, toLeanExplorerRow, sliceCampaignExplorerRows,
  buildKeywordVisualIntelligenceAndTaxonomy, resolveDomainRowTaxonomySummary,
  resolveFullPhraseAndModifierChip, computePhrasePinMetrics,
  isRedundantSubstringTagCombo
} from './campaign-taxonomy-helpers.mjs';
import { buildMasterDetailTaxonomyStudioPayload } from './campaign-taxonomy-studio-payload.mjs';

export { buildKeywordVisualIntelligenceAndTaxonomy };

const VALID_PINS_SORTS = new Set(['velocity', 'saves', 'age']);

function parseWsTargetsObj(raw) {
  if (typeof raw === 'string') {
    try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

async function resolveCampaignTaxonomyScopeConfig(sql, wid, folderRow, explicitIncludeRelated) {
  const wsRows = await sql`SELECT execution_mode, extraction_targets FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
    .catch((err) => { if (isPgProgrammingError(err)) throw err; return []; });
  const rawTargets = wsRows?.[0]?.extraction_targets ?? folderRow?.ws_extraction_targets;
  const targets = parseWsTargetsObj(rawTargets);
  const wsIncludeRelated = targets.taxonomy_scope_include_related !== false;
  const includeRelated = typeof explicitIncludeRelated === 'boolean' ? explicitIncludeRelated : wsIncludeRelated;
  const executionMode = String(wsRows?.[0]?.execution_mode || 'fleet').trim().toLowerCase() === 'direct' ? 'direct' : 'fleet';
  const interactiveSyncLimit = normalizeTaxonomyInteractiveSyncLimit(targets.taxonomy_interactive_sync_limit, 5000);
  const unmappedRetryDays = normalizeTaxonomyUnmappedRetryDays(targets.taxonomy_unmapped_retry_days, 30);
  return { rawTargets, targets, includeRelated, executionMode, interactiveSyncLimit, unmappedRetryDays };
}

async function computeCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, includeRelated, folderRow, scopeCfg }) {
  const [surfaceCounts, scopedPinMetrics, annotationRows, pairRowsRaw, kwPivotData] = await Promise.all([
    queryCampaignSurfaceCounts(sql, { fid, wid, includeRelated }),
    queryCampaignScopedPinMetrics(sql, { fid, wid, surface: cleanSurface, includeRelated }),
    queryCampaignSurfaceAnnotations(sql, { fid, wid, surface: cleanSurface, includeRelated }),
    queryCampaignMatrixPairs(sql, { fid, wid, surface: cleanSurface, includeRelated }),
    queryCampaignKeywordsAndPivots(sql, { fid, wid })
  ]);

  const formattedFolder = formatFolderRow({ ...folderRow, ws_extraction_targets: scopeCfg.rawTargets }, wid);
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
      surface_breakdown: {
        organic_serp: Number(r.organic_serp_pins || 0),
        newborn: Number(r.newborn_pins || 0),
        related: Number(r.related_pins || 0),
        creators: Number(r.creators_pins || 0),
        promoted_ads: Number(r.promoted_ads_pins || 0)
      },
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
    const tax = resolveDomainRowTaxonomySummary(slug, buildTaxonomyEntrySummary(slug, raw.taxonomy_payload, raw.taxonomy_updated_at), raw);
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
      if (existing.taxonomy_status !== 'mapped' && tax.taxonomy_status === 'mapped') Object.assign(existing, formatTaxFields(tax));
      if (existing.search_volume == null && candVol != null) existing.search_volume = candVol;
      if (!existing.interest_id && candInterestId) existing.interest_id = candInterestId;
      if (!existing.canonical_url && candUrl) existing.canonical_url = candUrl;
      return;
    }
    const ann = annRowsBySlug.get(slug);
    const phraseMetrics = hasPinProjections
      ? computePhrasePinMetrics(slug, pinProjections)
      : { pin_count: ann ? ann.pin_count : 0, total_saves: ann ? ann.total_saves : 0, avg_saves: ann ? ann.avg_saves : null, daily_save_velocity: ann ? ann.daily_save_velocity : null, avg_velocity: ann ? ann.avg_velocity : null, pin_idxs: [] };
    if (phraseMetrics.pin_idxs.length > 0 && !pinKeysBySlug.has(slug)) pinKeysBySlug.set(slug, phraseMetrics.pin_idxs);
    const kwCount = isKw ? Math.max(1, ann ? ann.kw_count : 1) : (ann ? ann.kw_count : 0);
    const row = {
      key: `kwp:${slug}`, label: fullLabel, tag: fullLabel, slug, term: fullTermRaw, track_term: fullTermRaw, modifier_chip: modifierChip,
      source_kind: isKw ? 'keyword' : 'pivot', source_type: sourceType, sources: [sourceType],
      pin_count: phraseMetrics.pin_count, kw_count: kwCount, keyword_overlap_count: kwCount, is_tracked_keyword: isKw || trackedKwSlugSet.has(slug),
      avg_saves: phraseMetrics.avg_saves, total_saves: phraseMetrics.total_saves,
      daily_save_velocity: phraseMetrics.daily_save_velocity, velocity_sum: phraseMetrics.daily_save_velocity,
      avg_daily_velocity: phraseMetrics.avg_velocity, avg_velocity: phraseMetrics.avg_velocity, velocity_avg: phraseMetrics.avg_velocity,
      interest_id: candInterestId, canonical_url: candUrl, ...formatTaxFields(tax), search_volume: candVol,
      routing_status: raw.routing_status || (isKw ? 'tracked_keyword' : null), tags: [fullLabel], slugs: [slug], needsRemotePins: true
    };
    kwPivotBySlug.set(slug, row);
    kwPivotRows.push(row);
  };
  for (const kw of kwPivotData.keywords) pushPivot(kw, 'tracked_keyword');
  for (const ex of kwPivotData.expansions) pushPivot(ex, ex.source_type || 'expansion');

  const cleanPairRaw = pairRowsRaw.filter((p) => !isRedundantSubstringTagCombo([p.slug_a, p.slug_b])).slice(0, 40);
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
    return {
      key: `pair:${p.slug_a}||${p.slug_b}`, label: `${tagA} + ${tagB}`, slug: combSlug || p.slug_a,
      tag_a: tagA, tag_b: tagB, tags: [tagA, tagB], slugs: [p.slug_a, p.slug_b], pin_count: Number(p.pin_count || 0),
      kw_count: Number(p.kw_count || 0),
      lift: Math.round((((Number(p.pin_count) + 1) * (Number(p.total_n || 1) + 4)) / ((Number(p.fa || 1) + 2) * (Number(p.fb || 1) + 2))) * 100) / 100,
      avg_saves: toNullableNumber(p.avg_saves), total_saves: Number(p.total_saves || 0),
      daily_save_velocity: round1OrNull(p.velocity_sum), avg_daily_velocity: velAvg,
      ...formatTaxFields(tax), is_peak_tag_taxonomy: Boolean(tax.is_peak_tag_taxonomy), peak_tag_label: tax.peak_tag_label || null
    };
  });

  const baseRows = formattedAnnRows;
  const totalScopedPins = Number(surfaceCounts[cleanSurface] ?? pinMetricsByKey.size ?? 0);
  const treeInputRows = pinMetricsByKey.size > 0
    ? baseRows.map((row) => ({ ...row, pin_keys: pinKeysBySlug.get(row.slug) || [] }))
    : baseRows;
  const { category_trees, taxonomy_hierarchy } = buildUnifiedCategoryTrees(treeInputRows, {
    pinMetricsByKey,
    totalScopedPins,
    maxRoots: 200
  });

  const effRefreshDays = formattedFolder.effective_taxonomy_refresh_days;
  const mappedTotal = baseRows.filter((r) => r.taxonomy_status === 'mapped').length;
  const unmappedTotal = baseRows.filter((r) => r.taxonomy_status === 'unmapped').length;
  const pendingTotal = Math.max(0, baseRows.length - mappedTotal - unmappedTotal);
  const standaloneTotal = baseRows.filter((r) => r.is_standalone === true).length;
  const freshTotal = baseRows.filter((r) => r.taxonomy_updated_at && isInterestTaxonomyFresh(r.taxonomy_updated_at, effRefreshDays, { mapped: r.taxonomy_status !== 'unmapped', unmappedRefreshDays: scopeCfg.unmappedRetryDays })).length;
  const staleTotal = Math.max(0, (mappedTotal + unmappedTotal) - freshTotal);
  const lastUpdatedIso = maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null;

  const velSrc = pinMetricsByKey.size > 0
    ? Array.from(pinMetricsByKey.values()).map((pm) => pm.vel)
    : baseRows.map((r) => r.daily_save_velocity);
  const validVels = velSrc.filter((v) => v !== null && v !== undefined);
  const totalVel24h = validVels.length > 0 ? round1(validVels.reduce((s, v) => s + Math.max(0, v), 0)) : null;

  const campaignTotalUniqueSlugs = surfaceCounts.total_unique_slugs !== null && surfaceCounts.total_unique_slugs !== undefined
    ? Number(surfaceCounts.total_unique_slugs)
    : baseRows.length;
  const studio = buildMasterDetailTaxonomyStudioPayload({
    baseRows: treeInputRows,
    kwPivotRows,
    taxonomyHierarchy: taxonomy_hierarchy,
    pairs,
    pinMetricsByKey,
    totalScopedPins,
    zeroAnnotationPinsCount,
    refreshDays: effRefreshDays,
    unmappedRetryDays: scopeCfg.unmappedRetryDays
  });

  return {
    include_related: includeRelated,
    surface_counts: { ...surfaceCounts, total_unique_slugs: campaignTotalUniqueSlugs },
    telemetry: {
      total_pins: totalScopedPins,
      total_unique_slugs: baseRows.length,
      campaign_total_unique_slugs: campaignTotalUniqueSlugs,
      total_annotations: baseRows.length,
      mapped_count: mappedTotal,
      unmapped_count: unmappedTotal,
      standalone_count: standaloneTotal,
      pending_count: pendingTotal,
      fresh_count: freshTotal,
      stale_count: staleTotal,
      due_count: pendingTotal + staleTotal,
      zero_annotation_pins_count: zeroAnnotationPinsCount,
      coverage_pct: baseRows.length > 0 ? Math.round(((mappedTotal + unmappedTotal) / baseRows.length) * 100) : 0,
      total_search_volume: baseRows.reduce((s, r) => s + Number(r.search_volume || 0), 0),
      total_velocity_24h: totalVel24h,
      last_synced_at: formattedFolder.taxonomy_last_synced_at,
      taxonomy_last_synced_at: formattedFolder.taxonomy_last_synced_at,
      latest_cache_updated_at: lastUpdatedIso,
      last_updated_at: lastUpdatedIso,
      taxonomy_refresh_days: formattedFolder.taxonomy_refresh_days,
      effective_taxonomy_refresh_days: effRefreshDays,
      include_related: includeRelated,
      execution_mode: scopeCfg.executionMode,
      interactive_sync_limit: scopeCfg.interactiveSyncLimit
    },
    category_capsules: studio.category_capsules,
    tabs: studio.tabs,
    category_trees: category_trees.map(toLeanWireCategoryTree),
    baseRows,
    leanRows: baseRows.map(toLeanExplorerRow)
  };
}

async function getOrLoadCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, includeRelated, folderRow, scopeCfg, refresh = false }) {
  const cacheKey = `ws:${wid}:folder:${fid}:tax:${cleanSurface}:rel:${includeRelated ? 1 : 0}`;
  return await campaignTaxonomyCache.getOrFetch(
    cacheKey,
    async () => await computeCampaignTaxonomyBaseState(sql, { fid, wid, cleanSurface, includeRelated, folderRow, scopeCfg }),
    { forceRefresh: Boolean(refresh) }
  );
}

export async function getCampaignTaxonomyIntelligence(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', includeRelated = null, tree = '', q = '',
  sort = 'velocity', page = 1, limit = 25, refresh = false, includeAll = false, verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const normSurf = normalizeTaxonomySurfaceParam(surface);
  if (!normSurf.valid) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${CANONICAL_TAXONOMY_SURFACES.join(', ')}`);
  }
  const cleanSurface = normSurf.surface;
  const scopeCfg = await resolveCampaignTaxonomyScopeConfig(sql, wid, folderRow, includeRelated);
  const baseState = await getOrLoadCampaignTaxonomyBaseState(sql, {
    fid, wid, cleanSurface, includeRelated: scopeCfg.includeRelated, folderRow, scopeCfg, refresh
  });
  const explorer = sliceCampaignExplorerRows(baseState.baseRows, {
    tree, q, sort, page, limit, includeAll: includeAll === true, leanRows: baseState.leanRows
  });

  return {
    success: true,
    folder_id: fid,
    workspace_id: wid,
    surface: cleanSurface,
    include_related: baseState.include_related,
    surface_counts: baseState.surface_counts,
    telemetry: baseState.telemetry,
    category_capsules: baseState.category_capsules,
    tabs: baseState.tabs,
    category_trees: baseState.category_trees,
    explorer
  };
}

export async function getCampaignTaxonomyPins(sql, folderId, {
  workspaceId = DEFAULT_WORKSPACE_ID, surface = 'all', includeRelated = null, tags = [], tree = '', mode = 'all',
  page = 1, limit = 48, sort = 'velocity', refresh = false, verifiedFolder = null
} = {}) {
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const folderRow = await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);
  const normSurf = normalizeTaxonomySurfaceParam(surface);
  if (!normSurf.valid) {
    throw createHttpError(400, `Invalid surface "${surface}". Allowed: ${CANONICAL_TAXONOMY_SURFACES.join(', ')}`);
  }
  const cleanSurface = normSurf.surface;
  const scopeCfg = await resolveCampaignTaxonomyScopeConfig(sql, wid, folderRow, includeRelated);
  const effIncludeRelated = scopeCfg.includeRelated;
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 48));
  const rawSort = String(sort || 'velocity').trim().toLowerCase();
  const cleanSort = VALID_PINS_SORTS.has(rawSort) ? rawSort : 'velocity';
  const rawMode = String(mode || 'all').trim().toLowerCase();
  const cleanMode = ['all', 'tags', 'any', 'modifier', 'zero_annotations', 'unmapped'].includes(rawMode) ? rawMode : 'all';
  const rawTags = Array.isArray(tags) ? tags : String(tags || '').split(/[|,]+/).map((s) => s.trim()).filter(Boolean);
  const cleanTags = rawTags.map((t) => decodeHtmlEntities(toSafePrimitiveString(t)).trim()).filter(Boolean).slice(0, 12);
  const cleanTree = normalizeTreeParam(tree);
  const isZeroAnnMode = cleanMode === 'zero_annotations';
  const isUnmappedMode = !isZeroAnnMode && (cleanMode === 'unmapped' || cleanTree === '__unmapped_emerging__');
  const isTreeMode = Boolean(!isZeroAnnMode && !isUnmappedMode && cleanTree && cleanTags.length === 0);

  const normTagsKey = cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean).sort().join(',');
  const filterKey = isZeroAnnMode
    ? 'zero_annotations'
    : (isUnmappedMode ? 'unmapped' : (isTreeMode ? `tree:${cleanTree.toLowerCase()}` : `tags:${cleanMode}:${normTagsKey}`));
  const pinsCacheKey = `ws:${wid}:folder:${fid}:taxpins:${cleanSurface}:rel:${effIncludeRelated ? 1 : 0}:${filterKey}:s:${cleanSort}:p:${safePage}:l:${safeLimit}`;

  return await campaignTaxonomyPinsCache.getOrFetch(
    pinsCacheKey,
    async () => {
      let queryTags = cleanTags;
      let queryMode = cleanMode;
      let matchSlugSet = new Set(cleanTags.map((t) => slugifyInterestTerm(t)).filter(Boolean));

      if (isUnmappedMode && cleanTags.length === 0) {
        const baseState = await getOrLoadCampaignTaxonomyBaseState(sql, {
          fid, wid, cleanSurface, includeRelated: effIncludeRelated, folderRow, scopeCfg, refresh
        });
        const unmappedSlugs = baseState.baseRows.filter((r) => r.slug && r.taxonomy_status !== 'mapped').map((r) => r.slug);
        if (unmappedSlugs.length === 0) {
          return {
            success: true, folder_id: fid, workspace_id: wid, surface: cleanSurface, include_related: effIncludeRelated,
            tags: [], mode: 'unmapped', sort: cleanSort, total: 0, page: safePage, limit: safeLimit, total_pages: 1, pins: []
          };
        }
        queryTags = unmappedSlugs;
        queryMode = 'any';
        matchSlugSet = new Set(unmappedSlugs);
      } else if (isTreeMode) {
        const baseState = await getOrLoadCampaignTaxonomyBaseState(sql, {
          fid, wid, cleanSurface, includeRelated: effIncludeRelated, folderRow, scopeCfg, refresh
        });
        const branchSlugs = baseState.baseRows
          .filter((row) => row.slug && matchesTaxonomyBranch(resolveRowTaxonomyBranch(row), cleanTree, { isStandalone: row.is_standalone }))
          .map((row) => row.slug);
        if (branchSlugs.length === 0) {
          return {
            success: true, folder_id: fid, workspace_id: wid, surface: cleanSurface, include_related: effIncludeRelated, tree: cleanTree,
            tags: cleanTags, mode: 'tree', sort: cleanSort, total: 0, page: safePage, limit: safeLimit, total_pages: 1, pins: []
          };
        }
        queryTags = branchSlugs;
        queryMode = 'any';
        matchSlugSet = new Set(branchSlugs);
      }

      const rows = await queryCampaignTaxonomyMatchingPins(sql, {
        fid, wid, surface: cleanSurface, includeRelated: effIncludeRelated,
        tags: queryTags, mode: queryMode, page: safePage, limit: safeLimit, sort: cleanSort
      });
      const pins = (Array.isArray(rows) ? rows : []).map((r) => formatCampaignTaxonomyPinRow(r, { fid, matchSlugSet, mode: queryMode }));
      const rawTotal = rows.length > 0 ? toNullableNumber(rows[0]?.total_matching) : 0;
      const total = rawTotal !== null ? Math.max(pins.length, Math.trunc(rawTotal)) : pins.length;
      return {
        success: true,
        folder_id: fid,
        workspace_id: wid,
        surface: cleanSurface,
        include_related: effIncludeRelated,
        ...(cleanTree ? { tree: cleanTree } : {}),
        tags: cleanTags,
        mode: isZeroAnnMode ? 'zero_annotations' : (isUnmappedMode ? 'unmapped' : (isTreeMode ? 'tree' : cleanMode)),
        sort: cleanSort,
        total,
        page: safePage,
        limit: safeLimit,
        total_pages: Math.max(1, Math.ceil(total / safeLimit)),
        pins
      };
    },
    { forceRefresh: Boolean(refresh) }
  );
}
