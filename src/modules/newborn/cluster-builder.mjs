/**
 * src/modules/newborn/cluster-builder.mjs
 *
 * Newborn 4-Source Keyword Cluster Explorer Engine (Phase 1 Fast Build, `<= 418 NL`).
 * Integrates ALL 4 discovery sources (Trends 4 tabs, Typeahead, Idea Page, Search Bubbles),
 * hydrates from Global Knowledge SSOT (`pinterest_interest_taxonomy` + `trends_cache('predicted_peaks_90d')`),
 * and persists all keywords relationally into `public.newborn_cluster_keywords` (Option 5B).
 */

import { Semaphore, sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizeCountryCode } from '../../domain/normalizers.mjs';
import { isPeakMetricsChecked } from '../../core/pinterest/trends-metrics.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { fetchKeywordTypeahead } from '../keywords/typeahead.mjs';
import { listKeywordExpansions } from '../keywords/expansion-engine.mjs';
import { hydrateTermsFromGlobalKnowledge } from '../keywords/taxonomy-knowledge-ssot.mjs';
import { resolveTrendsLatestAvailableDate, harvestGrowingTrendsSurface, resolveIdeaPageIntelligence } from './surface-trends.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS, resolveVerifiedFolder, getWorkspaceSettings } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { upsertClusterKeywords } from './cluster-keywords-repo.mjs';
import {
  sanitizeNewbornClusterWireRow,
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById,
  getNewbornClusterKeywordsPage,
  enrichClusterRemainingVolumes
} from './cluster-builder-phase2.mjs';
import {
  TREND_TABS,
  normalizeClusterTerm,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  computeClusterSourceCounts,
  syncSeedIdeaPageFromCanonicalRow,
  resolveCanonicalL1Slug
} from './cluster-builder-scoring.mjs';
import {
  enrichPredictedPeaksBatch,
  enrichKeywordsInterestVolumes,
  persistClusterExpansions
} from './cluster-builder-enrichment.mjs';
import {
  fetchLiveSearchBubblesWithLease,
  assembleClusterSourceEntries
} from './cluster-builder-sources.mjs';

const MAX_CLUSTER_ENRICH_LIMIT = 50;
const MAX_CLUSTER_FILTER_TERMS = 50;
const MAX_CLUSTER_FILTER_TERM_CHARS = 64;
const MAX_PHASE1_METRICS_TERMS = 200;

export {
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById,
  getNewbornClusterKeywordsPage,
  enrichClusterRemainingVolumes
};

function applyGlobalKnowledgeToClusterRows(rows, knowledgeMap) {
  if (!Array.isArray(rows) || !(knowledgeMap instanceof Map) || knowledgeMap.size === 0) return;
  for (const row of rows) {
    const k = knowledgeMap.get(normalizeClusterTerm(row?.keyword));
    if (!k) continue;
    if (k.fresh && (k.mapped === true || k.mapped === false)) {
      row.volume_enriched = true;
      row.volume_rechecked_v2 = true;
      row.volume_error = false;
      row.volume_error_reason = null;
      if (k.mapped) {
        row.has_taxonomy = true;
        if (k.interest_id && !row.interest_id) row.interest_id = k.interest_id;
        if (k.canonical_url && !row.idea_url) row.idea_url = k.canonical_url;
        if (k.search_volume != null && k.search_volume > 0 && !(row.volume > 0)) {
          row.volume = k.search_volume;
          row.formatted_volume = k.search_volume.toLocaleString('en-US');
        }
        if (Array.isArray(k.seo_breadcrumbs) && k.seo_breadcrumbs.length > 0 && (!Array.isArray(row.seo_breadcrumbs) || row.seo_breadcrumbs.length === 0)) {
          row.seo_breadcrumbs = k.seo_breadcrumbs.map((b) => (typeof b === 'string' ? b : b?.name)).filter(Boolean);
        }
      } else {
        row.has_taxonomy = false;
        row.interest_id = null;
        row.idea_url = null;
        row.volume = null;
        row.formatted_volume = null;
      }
    }
    if (k.weekly_change != null && row.weekly_change == null) row.weekly_change = k.weekly_change;
    if (k.monthly_change != null && row.monthly_change == null) row.monthly_change = k.monthly_change;
    if (k.yearly_change != null && row.yearly_change == null) row.yearly_change = k.yearly_change;
    if (k.metrics_checked) row.metrics_checked = true;
    if (k.predicted_90d_growth != null && row.predicted_90d_growth == null) {
      row.predicted_90d_growth = k.predicted_90d_growth;
      row.has_prediction = true;
    }
    if (k.predicted_peak_date && !row.predicted_peak_date) {
      row.predicted_peak_date = k.predicted_peak_date;
      row.has_prediction = true;
    }
    if (k.is_predicted_peak_rising) {
      row.is_predicted_peak_rising = true;
      row.has_prediction = true;
    }
    if (row.volume_enriched && k.last_enriched_at && !row.last_enriched_at) row.last_enriched_at = k.last_enriched_at;
  }
}

/**
 * Phase 1 (Fast Build): Generates a complete deduplicated 4-Source Keyword Cluster for `seedKeyword`,
 * hydrates global SSOT knowledge, extracts uncapped `/metrics/?predicted_days=90` curves, and persists
 * every keyword relationally into `public.newborn_cluster_keywords`.
 */
export async function buildNewbornKeywordCluster(sql, options = {}) {
  const seedKeyword = normalizeClusterTerm(options.seedKeyword || options.seed_keyword || options.keyword || options.query);
  if (!seedKeyword || seedKeyword.length < 2) {
    const err = new Error('A seed_keyword (min 2 chars) is required to build a Keyword Cluster.');
    err.status = 400;
    throw err;
  }

  const rawFolderId = options.folderId ?? options.folder_id ?? null;
  const wid = parseStrictPositiveInt(options.workspaceId ?? options.workspace_id) || 1;
  let fid = null;
  if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '') {
    fid = parseStrictPositiveInt(rawFolderId);
    if (fid === null) {
      throw Object.assign(new Error('Valid positive integer folder_id is required.'), { status: 400, statusCode: 400 });
    }
    if (sql && typeof sql === 'function') await resolveVerifiedFolder(sql, fid, wid, options.verifiedFolder ?? null);
  }

  const country = normalizeCountryCode(options.country);
  const rawInterest = options.l1Interest ?? options.l1_interest ?? options.interest;
  if (rawInterest !== undefined && rawInterest !== null && typeof rawInterest !== 'string') {
    throw Object.assign(new Error('l1_interest must be a string.'), { status: 400, statusCode: 400 });
  }
  const l1Interest = String(rawInterest || 'all').trim().toLowerCase() || 'all';
  const parseTermFilter = (rawVal, label) => {
    if (rawVal === undefined || rawVal === null || rawVal === '') return [];
    if (typeof rawVal === 'string') {
      const out = [];
      const seen = new Set();
      for (const rawPart of rawVal.split(',')) {
        const clean = normalizeClusterTerm(rawPart).slice(0, MAX_CLUSTER_FILTER_TERM_CHARS);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
        if (out.length >= MAX_CLUSTER_FILTER_TERMS) break;
      }
      return out;
    }
    if (!Array.isArray(rawVal)) {
      throw Object.assign(new Error(`${label} must be a string or array of strings.`), { status: 400, statusCode: 400 });
    }
    const out = [];
    const seen = new Set();
    for (const v of rawVal) {
      if (v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number') {
        throw Object.assign(new Error(`${label} must be a string or array of strings.`), { status: 400, statusCode: 400 });
      }
      const clean = normalizeClusterTerm(v).slice(0, MAX_CLUSTER_FILTER_TERM_CHARS);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= MAX_CLUSTER_FILTER_TERMS) break;
    }
    return out;
  };
  const includeTerms = parseTermFilter(options.includeTerms !== undefined ? options.includeTerms : options.include_terms, 'include_terms');
  const effectiveIncludeTerms = Array.from(new Set([seedKeyword, ...includeTerms])).slice(0, MAX_CLUSTER_FILTER_TERMS);
  const excludeTerms = parseTermFilter(options.excludeTerms !== undefined ? options.excludeTerms : options.exclude_terms, 'exclude_terms');

  const rawEnrichLimit = options.enrichLimit ?? options.enrich_limit;
  if (rawEnrichLimit !== undefined && rawEnrichLimit !== null && rawEnrichLimit !== '' && typeof rawEnrichLimit !== 'number' && typeof rawEnrichLimit !== 'string') {
    throw Object.assign(new Error('enrich_limit must be a positive number.'), { status: 400, statusCode: 400 });
  }
  const numEnrich = Number(rawEnrichLimit ?? 20);
  const enrichLimit = Math.min(MAX_CLUSTER_ENRICH_LIMIT, Math.max(1, (Number.isNaN(numEnrich) || numEnrich === 0) ? 20 : Math.trunc(numEnrich)));
  const trendsLimitPerTab = Math.max(5, Math.min(50, Number(options.trendsLimitPerTab ?? 25) || 25));

  const fetchImpl = options.routerOptions?.fetchImpl ||
    (typeof options.env?.NEWBORN_FETCH_IMPL === 'function' ? options.env.NEWBORN_FETCH_IMPL : undefined);

  const router = options.router || new NewbornCookieRouter({
    rawCookie: '',
    sql,
    workspaceId: wid,
    ...(options.routerOptions || {}),
    ...(fetchImpl ? { fetchImpl } : {})
  });

  const startedAtMs = Date.now();
  const [latestDate, wsSettings] = await Promise.all([
    resolveTrendsLatestAvailableDate(router).catch(() => null),
    sql && typeof sql === 'function' ? getWorkspaceSettings(sql, wid) : Promise.resolve(null)
  ]);
  const rawCapsuleMode = options.capsuleMode ?? options.capsule_mode ?? null;
  const cleanCapsuleMode = typeof rawCapsuleMode === 'string' ? rawCapsuleMode.trim().toLowerCase() : '';
  const explicitCapsuleMode = cleanCapsuleMode === 'raw_capsule' ? 'raw_capsule' : (cleanCapsuleMode === 'smart_compound' ? 'smart_compound' : null);
  const defaultCapsuleMode = explicitCapsuleMode || WORKSPACE_OPERATIONAL_DEFAULTS.default_capsule_mode;

  const typeaheadQueries = buildTypeaheadExpansionQueries(seedKeyword, l1Interest);
  const typeaheadSem = new Semaphore(4);

  const [trendsTabResults, typeaheadResults, ideaPageRes, liveSearchGuides, storedBubbleExpansions] = await Promise.all([
    Promise.all(
      TREND_TABS.map((tab) =>
        harvestGrowingTrendsSurface(router, {
          sql, country, trendType: tab, l1Interest, limit: trendsLimitPerTab, fetch90dForecast: false,
          includeTerms: effectiveIncludeTerms, excludeTerms, endDate: latestDate
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          return { ok: false, trend_type: tab, trends: [] };
        })
      )
    ),
    Promise.all(
      typeaheadQueries.map((tq) => typeaheadSem.run(() =>
        fetchKeywordTypeahead(tq, { count: 12, raw: true, ...(fetchImpl ? { fetchImpl } : {}) })
          .catch(() => ({ success: false, term: tq, suggestions: [], accounts: [] }))
      ))
    ),
    resolveIdeaPageIntelligence(seedKeyword, { router, country }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    }),
    fetchLiveSearchBubblesWithLease(sql, router, wid, seedKeyword, options),
    sql && typeof sql === 'function'
      ? listKeywordExpansions(sql, { workspaceId: wid, seedTerm: seedKeyword, sourceTypes: ['serp_capsule', 'pin_graph_capsule'], limit: 200 })
      : Promise.resolve([])
  ]);

  const {
    rawEntries, trendsCountsByTab, discoveredAccountsMap,
    typeaheadSuggestionCount, searchBubbleLiveCount, searchBubbleDbCount
  } = assembleClusterSourceEntries({
    seedKeyword, l1Interest, defaultCapsuleMode, trendsTabResults, typeaheadResults,
    ideaPageRes, liveSearchGuides, storedBubbleExpansions
  });

  const targetL1Slug = resolveCanonicalL1Slug(l1Interest);
  if (targetL1Slug && sql && typeof sql === 'function') {
    const candidateTerms = Array.from(new Set(rawEntries.map((r) => normalizeClusterTerm(r?.keyword)).filter(Boolean)));
    if (candidateTerms.length > 0) {
      const cacheL1Rows = await sql`
        SELECT filter_key, COALESCE(NULLIF(payload->>'l1_interest', ''), payload->'category_tree'->>0, payload->'seo_breadcrumbs'->>0) AS cached_l1
        FROM trends_cache
        WHERE cache_kind = 'term_trends' AND country = ${country}
          AND filter_key = ANY(${candidateTerms}::text[]) AND expires_at > NOW();
      `.catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        return [];
      });
      for (const cr of (Array.isArray(cacheL1Rows) ? cacheL1Rows : [])) {
        const k = normalizeClusterTerm(cr?.filter_key);
        const l1 = String(cr?.cached_l1 || '').trim();
        if (k && l1) rawEntries.push({ keyword: k, l1_interest: l1, l1_interest_from_cache: true });
      }
    }
  }

  let mergedKeywords = mergeClusterKeywordEntries(rawEntries, { excludeTerms, decodeText: false, l1Interest });
  if (typeof sql === 'function' && mergedKeywords.length > 0) {
    const hydrated = await hydrateTermsFromGlobalKnowledge(sql, mergedKeywords.map((k) => k.keyword), { country });
    applyGlobalKnowledgeToClusterRows(mergedKeywords, hydrated);
  }

  const toEnrichVolume = mergedKeywords.filter((k) => !k.volume_enriched).slice(0, enrichLimit);
  const discoveredRelatedFromTop = [];

  const enrichStats = await enrichKeywordsInterestVolumes(router, toEnrichVolume, {
    discoveredRelatedOut: discoveredRelatedFromTop, seedKeyword, country, sql, workspaceId: wid
  });

  if (discoveredRelatedFromTop.length > 0) {
    mergedKeywords = mergeClusterKeywordEntries([...mergedKeywords, ...discoveredRelatedFromTop], { excludeTerms, decodeText: false, l1Interest });
    if (typeof sql === 'function') {
      const extraHydrated = await hydrateTermsFromGlobalKnowledge(sql, discoveredRelatedFromTop.map((k) => k.keyword), { country });
      applyGlobalKnowledgeToClusterRows(mergedKeywords, extraHydrated);
    }
  }

  const toEnrichPeaks = mergedKeywords.filter((k) => !isPeakMetricsChecked(k)).slice(0, MAX_PHASE1_METRICS_TERMS);
  const peaksStats = await enrichPredictedPeaksBatch(router, toEnrichPeaks, country, {
    endDate: latestDate, sql, workspaceId: wid
  });
  mergedKeywords = mergeClusterKeywordEntries(mergedKeywords, { excludeTerms, decodeText: false, l1Interest });

  const discoveredAccounts = Array.from(discoveredAccountsMap.values());
  const enrichedCount = mergedKeywords.filter((k) => k.volume_enriched).length;
  const failedVolumeCount = mergedKeywords.filter((k) => k.volume_error && !k.volume_enriched).length;
  const remainingUnenrichedCount = Math.max(0, mergedKeywords.length - enrichedCount);
  const buildMs = Date.now() - startedAtMs;
  const nowIso = new Date().toISOString();

  const metadata = sanitizeForJsonb({
    build_ms: buildMs, latest_trends_date: latestDate, capsule_mode: defaultCapsuleMode,
    sources_used: ['trends', 'typeahead', 'idea_page', 'search_bubbles'],
    trends_counts_by_tab: trendsCountsByTab, typeahead_queries_run: typeaheadQueries.length,
    typeahead_suggestions_raw: typeaheadSuggestionCount,
    search_bubbles_found: searchBubbleLiveCount + searchBubbleDbCount,
    search_bubbles_live_count: searchBubbleLiveCount, search_bubbles_db_count: searchBubbleDbCount,
    remaining_unenriched_count: remainingUnenrichedCount, failed_volume_count: failedVolumeCount,
    phase1_rate_limited: Boolean(enrichStats?.rateLimited || peaksStats?.rateLimited),
    ...(peaksStats?.error ? { peaks_error: peaksStats.error } : {}),
    last_enriched_at: enrichedCount > 0 ? nowIso : null
  });

  const seedSlug = slugifyInterestTerm(seedKeyword);
  const enrichedSeedRow = mergedKeywords.find((k) => k.keyword === seedKeyword || (seedSlug && slugifyInterestTerm(k.keyword) === seedSlug));
  const effectiveIdeaPage = syncSeedIdeaPageFromCanonicalRow(ideaPageRes || {}, seedKeyword, enrichedSeedRow, discoveredRelatedFromTop);

  const persistedCluster = sanitizeNewbornClusterWireRow({
    idea_page: sanitizeForJsonb(effectiveIdeaPage),
    keywords: mergedKeywords,
    discovered_accounts: discoveredAccounts
  }, { decodeText: false });
  const cleanIdeaPage = persistedCluster.idea_page;
  const cleanKeywordsToStore = persistedCluster.keywords;
  const cleanAccountsToStore = persistedCluster.discovered_accounts;
  let persistedId = null;
  let createdAt = nowIso;

  if (sql && typeof sql === 'function') {
    const rows = await sql`
      INSERT INTO newborn_keyword_clusters (
        seed_keyword, country, l1_interest, include_terms, exclude_terms,
        idea_page, discovered_accounts, keyword_count, enriched_count,
        status, metadata, created_at, updated_at, workspace_id, folder_id
      )
      VALUES (
        ${seedKeyword}, ${country}, ${l1Interest},
        ${jsonbParam(sql, effectiveIncludeTerms)}, ${jsonbParam(sql, excludeTerms)},
        ${jsonbParam(sql, cleanIdeaPage)}, ${jsonbParam(sql, cleanAccountsToStore)},
        ${cleanKeywordsToStore.length}, ${enrichedCount},
        'ready', ${jsonbParam(sql, metadata)}, NOW(), NOW(), ${wid}, ${fid}
      )
      RETURNING id, created_at, updated_at;
    `;
    const row = rows?.[0];
    if (row?.id) {
      persistedId = Number(row.id);
      createdAt = row.created_at ? new Date(row.created_at).toISOString() : createdAt;
      await upsertClusterKeywords(sql, { clusterId: persistedId, workspaceId: wid, keywords: cleanKeywordsToStore });
    }

    await persistClusterExpansions(sql, {
      workspaceId: wid, folderId: fid, clusterId: persistedId, seedKeyword, country, l1Interest,
      trendsTabResults, typeaheadResults, ideaPageRes: effectiveIdeaPage,
      discoveredRelatedFromTop, searchGuides: liveSearchGuides, capsuleMode: defaultCapsuleMode
    });
  }

  const firstPageLimit = 50;
  const firstPageKeywords = cleanKeywordsToStore.slice(0, firstPageLimit);
  const totalPages = Math.max(1, Math.ceil(cleanKeywordsToStore.length / firstPageLimit));
  const sourceCounts = computeClusterSourceCounts(cleanKeywordsToStore);
  return sanitizeNewbornClusterWireRow({
    id: persistedId, workspace_id: wid, folder_id: fid, seed_keyword: seedKeyword, country, l1_interest: l1Interest,
    include_terms: effectiveIncludeTerms, exclude_terms: excludeTerms, idea_page: cleanIdeaPage,
    keywords: firstPageKeywords, discovered_accounts: cleanAccountsToStore,
    keyword_count: cleanKeywordsToStore.length, enriched_count: enrichedCount,
    failed_volume_count: failedVolumeCount, remaining_unenriched_count: remainingUnenrichedCount,
    source_counts: sourceCounts,
    pagination: { page: 1, limit: firstPageLimit, total: cleanKeywordsToStore.length, total_pages: totalPages, has_more: cleanKeywordsToStore.length > firstPageLimit },
    last_enriched_at: metadata.last_enriched_at,
    status: 'ready', last_run_id: null, metadata,
    pin_graph_rules: wsSettings?.pin_graph_rules || null, created_at: createdAt
  });
}
