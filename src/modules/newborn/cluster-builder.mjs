/**
 * src/modules/newborn/cluster-builder.mjs
 *
 * Newborn Keyword Cluster Explorer Engine (Two-Phase Fast Build, `< 500 LOC`).
 * Integrates:
 * - Uncapped `seo_related_interests` & `ideas_pivots`
 * - `trends_cache` backed Trends queries + `keyword_expansions` persistence
 * - `related_pins_status` returned on cluster builds
 */

import { Semaphore, sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { fetchKeywordTypeahead } from '../keywords/typeahead.mjs';
import { resolveTrendsLatestAvailableDate, harvestGrowingTrendsSurface, resolveIdeaPageIntelligence } from './surface-trends.mjs';
import { assertFolderInWorkspace, buildRelatedPinsStatus, getWorkspaceSettings } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import {
  sanitizeNewbornClusterWireRow,
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
} from './cluster-wire-helpers.mjs';
import {
  TREND_TABS,
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  resolveInterestLookupTarget,
  buildFallbackSeedIdeaPage
} from './cluster-builder-scoring.mjs';
import {
  enrichPredictedPeaksBatch,
  enrichKeywordsInterestVolumes,
  persistClusterExpansions
} from './cluster-builder-enrichment.mjs';

export {
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  resolveInterestLookupTarget,
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById
};

/**
 * Phase 1 (Fast Build): Generates a complete deduplicated Keyword Cluster for `seedKeyword`
 * across Pinterest Trends (4 tabs), Typeahead Expansion (with Account separation), and Idea Page.
 */
export async function buildNewbornKeywordCluster(sql, options = {}) {
  const seedKeyword = normalizeClusterTerm(options.seedKeyword || options.seed_keyword || options.keyword || options.query);
  if (!seedKeyword || seedKeyword.length < 2) {
    const err = new Error('A seed_keyword (min 2 chars) is required to build a Keyword Cluster.');
    err.status = 400;
    throw err;
  }

  const rawFolderId = options.folderId ?? options.folder_id ?? null;
  const wid = Number.isInteger(Number(options.workspaceId ?? options.workspace_id)) && Number(options.workspaceId ?? options.workspace_id) > 0
    ? Number(options.workspaceId ?? options.workspace_id)
    : 1;
  let fid = null;
  if (rawFolderId !== null && rawFolderId !== undefined && rawFolderId !== '') {
    fid = parseStrictPositiveInt(rawFolderId);
    if (fid === null) {
      throw Object.assign(new Error('Valid positive integer folder_id is required.'), { status: 400, statusCode: 400 });
    }
    if (sql && typeof sql === 'function') await assertFolderInWorkspace(sql, fid, wid);
  }

  const country = typeof options.country === 'string' && /^[A-Z]{2}$/.test(options.country.toUpperCase()) ? options.country.toUpperCase() : 'US';
  const rawInterest = options.l1Interest ?? options.l1_interest ?? options.interest;
  if (rawInterest !== undefined && rawInterest !== null && typeof rawInterest !== 'string') {
    throw Object.assign(new Error('l1_interest must be a string.'), { status: 400, statusCode: 400 });
  }
  const l1Interest = String(rawInterest || 'all').trim().toLowerCase() || 'all';
  const parseTermFilter = (rawVal, label) => {
    if (rawVal === undefined || rawVal === null || rawVal === '') return [];
    if (typeof rawVal === 'string') return rawVal.split(',').map(normalizeClusterTerm).filter(Boolean);
    if (!Array.isArray(rawVal) || rawVal.some((v) => v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number')) {
      throw Object.assign(new Error(`${label} must be a string or array of strings.`), { status: 400, statusCode: 400 });
    }
    return rawVal.map(normalizeClusterTerm).filter(Boolean);
  };
  const includeTerms = parseTermFilter(options.includeTerms !== undefined ? options.includeTerms : options.include_terms, 'include_terms');
  const effectiveIncludeTerms = Array.from(new Set([seedKeyword, ...includeTerms]));
  const excludeTerms = parseTermFilter(options.excludeTerms !== undefined ? options.excludeTerms : options.exclude_terms, 'exclude_terms');

  const rawEnrichLimit = options.enrichLimit ?? options.enrich_limit;
  if (rawEnrichLimit !== undefined && rawEnrichLimit !== null && rawEnrichLimit !== '' && typeof rawEnrichLimit !== 'number' && typeof rawEnrichLimit !== 'string') {
    throw Object.assign(new Error('enrich_limit must be a positive number.'), { status: 400, statusCode: 400 });
  }
  const enrichLimit = Math.max(5, Math.min(25, Number(rawEnrichLimit ?? 20) || 20));
  const trendsLimitPerTab = Math.max(5, Math.min(50, Number(options.trendsLimitPerTab ?? 25) || 25));

  const fetchImpl = options.routerOptions?.fetchImpl ||
    (typeof options.env?.NEWBORN_FETCH_IMPL === 'function' ? options.env.NEWBORN_FETCH_IMPL : undefined);

  const router = options.router || new NewbornCookieRouter({
    rawCookie: '',
    ...(options.routerOptions || {}),
    ...(fetchImpl ? { fetchImpl } : {})
  });

  const startedAtMs = Date.now();
  const [latestDate, wsSettings] = await Promise.all([
    resolveTrendsLatestAvailableDate(router).catch(() => null),
    sql && typeof sql === 'function' ? getWorkspaceSettings(sql, wid).catch(() => null) : Promise.resolve(null)
  ]);

  const typeaheadQueries = buildTypeaheadExpansionQueries(seedKeyword, l1Interest);
  const typeaheadSem = new Semaphore(4);

  const [trendsTabResults, typeaheadResults, ideaPageRes] = await Promise.all([
    Promise.all(
      TREND_TABS.map((tab) =>
        harvestGrowingTrendsSurface(router, {
          sql,
          country,
          trendType: tab,
          l1Interest,
          limit: trendsLimitPerTab,
          fetch90dForecast: false,
          includeTerms: effectiveIncludeTerms,
          excludeTerms,
          endDate: latestDate
        }).catch(() => ({ ok: false, trend_type: tab, trends: [] }))
      )
    ),
    Promise.all(
      typeaheadQueries.map((tq) => typeaheadSem.run(() =>
        fetchKeywordTypeahead(tq, { count: 12, raw: true, ...(fetchImpl ? { fetchImpl } : {}) })
          .catch(() => ({ success: false, term: tq, suggestions: [], accounts: [] }))
      ))
    ),
    resolveIdeaPageIntelligence(seedKeyword, { router, country }).catch(() => null)
  ]);

  const seedHasRealVolume = Boolean(ideaPageRes?.found && Number(ideaPageRes?.internal_search_count || 0) > 0);
  const rawEntries = [{
    keyword: seedKeyword,
    source: 'seed',
    volume: ideaPageRes?.found ? ideaPageRes.internal_search_count : null,
    interest_id: ideaPageRes?.found ? ideaPageRes.id : null,
    idea_url: ideaPageRes?.found ? ideaPageRes.idea_url : null,
    has_taxonomy: Boolean(ideaPageRes?.found),
    weekly_change: ideaPageRes?.weekly_change ?? null,
    monthly_change: ideaPageRes?.monthly_change ?? null,
    yearly_change: ideaPageRes?.yearly_change ?? null,
    volume_enriched: seedHasRealVolume,
    volume_rechecked_v2: Boolean(ideaPageRes?.found)
  }];

  const trendsCountsByTab = {};
  for (const tabRes of trendsTabResults) {
    const tabName = tabRes?.trend_type || 'growing';
    const list = Array.isArray(tabRes?.trends) ? tabRes.trends : [];
    trendsCountsByTab[tabName] = list.length;
    for (const tr of list) {
      rawEntries.push({
        keyword: tr.term,
        source: 'trends',
        trend_type: tabName,
        l1_interest: tr.l1_interest || (l1Interest !== 'all' ? l1Interest : null),
        weekly_change: tr.weekly_change,
        monthly_change: tr.monthly_change,
        yearly_change: tr.yearly_change,
        trends_search_count: Number.isFinite(Number(tr.search_count)) && Number(tr.search_count) > 0 ? Math.round(Number(tr.search_count)) : null,
        has_prediction: Boolean(tr.has_prediction),
        predicted_peak_date: tr.predicted_peak_date || null,
        predicted_90d_growth: tr.predicted_90d_growth ?? null,
        is_predicted_peak_rising: Boolean(tr.is_predicted_peak_rising)
      });
    }
  }

  const discoveredAccountsMap = new Map();
  let typeaheadSuggestionCount = 0;
  for (let qIdx = 0; qIdx < typeaheadResults.length; qIdx++) {
    const taRes = typeaheadResults[qIdx];
    const suggestions = taRes?.suggestions || [];
    for (let sIdx = 0; sIdx < suggestions.length; sIdx++) {
      typeaheadSuggestionCount++;
      rawEntries.push({ keyword: suggestions[sIdx], source: 'typeahead', _ta_rank: qIdx === 0 ? (sIdx + 1) : (10 + sIdx + 1) });
    }
    for (const acc of (taRes?.accounts || [])) {
      if (acc?.username && !discoveredAccountsMap.has(acc.username)) discoveredAccountsMap.set(acc.username, acc);
    }
  }

  if (ideaPageRes?.found) {
    for (const rel of (ideaPageRes.related_interests || [])) {
      rawEntries.push({
        keyword: rel.name || rel.key,
        source: 'related_interest',
        is_related_interest: true,
        interest_id: rel.id || null,
        idea_url: rel.url || null,
        has_taxonomy: Boolean(rel.id)
      });
    }
    for (const piv of (ideaPageRes.ideas_pivots || [])) {
      rawEntries.push({
        keyword: piv.full_name || piv.label,
        source: 'idea_pivot',
        is_related_interest: true,
        interest_id: piv.id || null,
        idea_url: piv.url || null,
        has_taxonomy: Boolean(piv.id)
      });
    }
  }

  let mergedKeywords = mergeClusterKeywordEntries(rawEntries, { excludeTerms, decodeText: false });
  const toEnrichVolume = mergedKeywords.filter((k) => !k.volume_enriched).slice(0, enrichLimit);
  const discoveredRelatedFromTop = [];

  const [, enrichStats] = await Promise.all([
    enrichPredictedPeaksBatch(router, mergedKeywords.slice(0, 24), country),
    enrichKeywordsInterestVolumes(router, toEnrichVolume, { discoveredRelatedOut: discoveredRelatedFromTop, seedKeyword, country })
  ]);

  mergedKeywords = mergeClusterKeywordEntries([...mergedKeywords, ...discoveredRelatedFromTop], { excludeTerms, decodeText: false });

  const discoveredAccounts = Array.from(discoveredAccountsMap.values());
  const enrichedCount = mergedKeywords.filter((k) => k.volume_enriched).length;
  const failedVolumeCount = mergedKeywords.filter((k) => k.volume_error && !k.volume_enriched).length;
  const remainingUnenrichedCount = Math.max(0, mergedKeywords.length - enrichedCount);
  const buildMs = Date.now() - startedAtMs;

  const metadata = sanitizeForJsonb({
    build_ms: buildMs,
    latest_trends_date: latestDate,
    trends_counts_by_tab: trendsCountsByTab,
    typeahead_queries_run: typeaheadQueries.length,
    typeahead_suggestions_raw: typeaheadSuggestionCount,
    remaining_unenriched_count: remainingUnenrichedCount,
    failed_volume_count: failedVolumeCount,
    phase1_rate_limited: Boolean(enrichStats?.rateLimited)
  });

  let effectiveIdeaPage = ideaPageRes || {};
  const enrichedSeedRow = mergedKeywords.find((k) => k.keyword === seedKeyword);
  if ((!effectiveIdeaPage || !effectiveIdeaPage.found) && enrichedSeedRow && enrichedSeedRow.interest_id && enrichedSeedRow.has_taxonomy) {
    effectiveIdeaPage = buildFallbackSeedIdeaPage(effectiveIdeaPage, seedKeyword, enrichedSeedRow, discoveredRelatedFromTop);
  }

  const persistedCluster = sanitizeNewbornClusterWireRow({
    idea_page: sanitizeForJsonb(effectiveIdeaPage),
    keywords: mergedKeywords,
    discovered_accounts: discoveredAccounts
  }, { decodeText: false });
  const cleanIdeaPage = persistedCluster.idea_page;
  const cleanKeywordsToStore = persistedCluster.keywords;
  const cleanAccountsToStore = persistedCluster.discovered_accounts;
  let persistedId = null;
  let createdAt = new Date().toISOString();

  if (sql && typeof sql === 'function') {
    const rows = await sql`
      INSERT INTO newborn_keyword_clusters (
        seed_keyword, country, l1_interest, include_terms, exclude_terms,
        idea_page, keywords, discovered_accounts, keyword_count, enriched_count,
        status, metadata, created_at, updated_at, workspace_id, folder_id
      )
      VALUES (
        ${seedKeyword}, ${country}, ${l1Interest},
        ${jsonbParam(sql, effectiveIncludeTerms)}, ${jsonbParam(sql, excludeTerms)},
        ${jsonbParam(sql, cleanIdeaPage)}, ${jsonbParam(sql, cleanKeywordsToStore)},
        ${jsonbParam(sql, cleanAccountsToStore)}, ${cleanKeywordsToStore.length}, ${enrichedCount},
        'ready', ${jsonbParam(sql, metadata)}, NOW(), NOW(), ${wid}, ${fid}
      )
      RETURNING id, created_at, updated_at;
    `;
    const row = rows?.[0];
    if (row?.id) {
      persistedId = Number(row.id);
      createdAt = row.created_at ? new Date(row.created_at).toISOString() : createdAt;
    }

    await persistClusterExpansions(sql, {
      workspaceId: wid,
      folderId: fid,
      clusterId: persistedId,
      seedKeyword,
      country,
      l1Interest,
      trendsTabResults,
      typeaheadResults,
      ideaPageRes: effectiveIdeaPage,
      discoveredRelatedFromTop
    });
  }

  return sanitizeNewbornClusterWireRow({
    id: persistedId,
    workspace_id: wid,
    folder_id: fid,
    seed_keyword: seedKeyword,
    country,
    l1_interest: l1Interest,
    include_terms: effectiveIncludeTerms,
    exclude_terms: excludeTerms,
    idea_page: cleanIdeaPage,
    keywords: cleanKeywordsToStore,
    discovered_accounts: cleanAccountsToStore,
    keyword_count: cleanKeywordsToStore.length,
    enriched_count: enrichedCount,
    failed_volume_count: failedVolumeCount,
    remaining_unenriched_count: remainingUnenrichedCount,
    status: 'ready',
    last_run_id: null,
    metadata,
    related_pins_status: buildRelatedPinsStatus(wsSettings?.pin_graph_rules),
    created_at: createdAt
  });
}

/**
 * Phase 2 (On-Demand): Enriches remaining unenriched keywords in a persisted cluster.
 */
export async function enrichClusterRemainingVolumes(sql, clusterId, options = {}) {
  const numericId = parseStrictPositiveInt(clusterId);
  if (numericId === null) {
    const err = new Error('Valid numeric cluster_id is required.');
    err.status = 400;
    throw err;
  }

  const wid = Number.isInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0 ? Number(options.workspaceId) : null;
  const rows = wid !== null
    ? await sql`SELECT * FROM newborn_keyword_clusters WHERE id = ${numericId} AND workspace_id = ${wid} LIMIT 1;`
    : await sql`SELECT * FROM newborn_keyword_clusters WHERE id = ${numericId} LIMIT 1;`;
  const existing = rows?.[0];
  if (!existing) {
    const err = new Error(`Keyword cluster #${numericId} not found.`);
    err.status = 404;
    throw err;
  }

  const batchLimit = Math.max(1, Math.min(50, Number(options.batchLimit ?? options.limit ?? 25) || 25));
  const rawRetryList = options.retryKeywords || options.retry_keywords;
  if (Array.isArray(rawRetryList) && rawRetryList.some((v) => v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number')) {
    throw Object.assign(new Error('retry_keywords entries must be strings.'), { status: 400, statusCode: 400 });
  }
  const retryKeywords = Array.isArray(rawRetryList)
    ? rawRetryList.map(normalizeClusterTerm).filter(Boolean)
    : [];
  const retryKeywordsSet = new Set(retryKeywords);
  const retryErrorsOnly = Boolean(options.retryErrorsOnly || options.retry_errors);

  const fetchImpl = options.routerOptions?.fetchImpl ||
    (typeof options.env?.NEWBORN_FETCH_IMPL === 'function' ? options.env.NEWBORN_FETCH_IMPL : undefined);
  const router = options.router || new NewbornCookieRouter({
    rawCookie: '',
    ...(options.routerOptions || {}),
    ...(fetchImpl ? { fetchImpl } : {})
  });

  const currentKeywords = Array.isArray(existing.keywords) ? existing.keywords.map((k) => ({ ...k })) : [];

  let pending = [];
  if (retryKeywordsSet.size > 0) {
    pending = currentKeywords.filter((k) => retryKeywordsSet.has(normalizeClusterTerm(k.keyword))).slice(0, batchLimit);
    for (const row of pending) {
      row.volume_enriched = false;
      row.volume_error = false;
      row.volume_error_reason = null;
    }
  } else if (retryErrorsOnly) {
    pending = currentKeywords.filter((k) => !k.volume_enriched && k.volume_error).slice(0, batchLimit);
    for (const row of pending) {
      row.volume_error = false;
      row.volume_error_reason = null;
    }
  } else {
    const neverAttempted = currentKeywords.filter((k) => !k.volume_enriched && !k.volume_error);
    const errored = currentKeywords.filter((k) => !k.volume_enriched && k.volume_error);
    const zeroVolTaxonomy = currentKeywords.filter(
      (k) => k.volume_enriched && k.has_taxonomy === true && (!k.volume || Number(k.volume) <= 0) && !k.volume_rechecked_v2
    );
    const staleZeroVolUnchecked = currentKeywords.filter(
      (k) => k.volume_enriched && k.has_taxonomy !== true && (!k.volume || Number(k.volume) <= 0) && !k.volume_rechecked_v2
    );
    pending = [...neverAttempted, ...errored, ...zeroVolTaxonomy, ...staleZeroVolUnchecked].slice(0, batchLimit);
    for (const row of pending) {
      if ((!row.volume || Number(row.volume) <= 0) && !row.volume_rechecked_v2) {
        row.volume_enriched = false;
        row.volume_rechecked_v2 = true;
      }
    }
  }

  let newlyEnriched = 0;
  let newlyFailed = 0;
  let rateLimited = false;
  if (pending.length > 0) {
    const enrichStats = await enrichKeywordsInterestVolumes(router, pending, {
      seedKeyword: existing.seed_keyword || '',
      country: existing.country || 'US'
    });
    newlyEnriched = enrichStats.enrichedCount;
    newlyFailed = enrichStats.failedCount;
    rateLimited = enrichStats.rateLimited;
    await enrichPredictedPeaksBatch(router, pending, existing.country || 'US');
  }

  const reMerged = mergeClusterKeywordEntries(currentKeywords, {
    excludeTerms: Array.isArray(existing.exclude_terms) ? existing.exclude_terms : [],
    decodeText: false
  });
  let updatedIdeaPage = existing.idea_page && typeof existing.idea_page === 'object' ? existing.idea_page : {};
  const seedTerm = normalizeClusterTerm(existing.seed_keyword);
  const reMergedSeed = seedTerm ? reMerged.find((k) => k.keyword === seedTerm) : null;
  if ((!updatedIdeaPage || !updatedIdeaPage.found) && reMergedSeed && reMergedSeed.interest_id && reMergedSeed.has_taxonomy) {
    updatedIdeaPage = sanitizeForJsonb(buildFallbackSeedIdeaPage(updatedIdeaPage, seedTerm, reMergedSeed));
  }

  const enrichedCount = reMerged.filter((k) => k.volume_enriched).length;
  const failedVolumeCount = reMerged.filter((k) => k.volume_error && !k.volume_enriched).length;
  const remainingCount = Math.max(0, reMerged.length - enrichedCount);
  const unattemptedCount = reMerged.filter((k) => !k.volume_enriched && !k.volume_error).length;
  const updatedMeta = sanitizeForJsonb({
    ...(existing.metadata && typeof existing.metadata === 'object' ? existing.metadata : {}),
    remaining_unenriched_count: remainingCount,
    failed_volume_count: failedVolumeCount,
    unattempted_volume_count: unattemptedCount,
    last_batch_rate_limited: rateLimited,
    last_enriched_at: new Date().toISOString()
  });

  const persistedEnrich = sanitizeNewbornClusterWireRow({
    idea_page: updatedIdeaPage,
    keywords: reMerged
  }, { decodeText: false });
  const storedEnrichIdea = persistedEnrich.idea_page;
  const storedEnrichKeywords = persistedEnrich.keywords;

  await sql`
    UPDATE newborn_keyword_clusters
    SET
      idea_page = ${jsonbParam(sql, storedEnrichIdea)},
      keywords = ${jsonbParam(sql, storedEnrichKeywords)},
      keyword_count = ${storedEnrichKeywords.length},
      enriched_count = ${enrichedCount},
      metadata = ${jsonbParam(sql, updatedMeta)},
      updated_at = NOW()
    WHERE id = ${numericId}
      AND (${wid}::int IS NULL OR workspace_id = ${wid}::int);
  `;

  return sanitizeNewbornClusterWireRow({
    id: numericId,
    seed_keyword: existing.seed_keyword,
    country: existing.country,
    l1_interest: existing.l1_interest,
    include_terms: existing.include_terms || [],
    exclude_terms: existing.exclude_terms || [],
    idea_page: storedEnrichIdea,
    keywords: storedEnrichKeywords,
    discovered_accounts: existing.discovered_accounts || [],
    keyword_count: reMerged.length,
    enriched_count: enrichedCount,
    newly_enriched_count: newlyEnriched,
    newly_failed_count: newlyFailed,
    failed_volume_count: failedVolumeCount,
    unattempted_volume_count: unattemptedCount,
    remaining_unenriched_count: remainingCount,
    rate_limited: rateLimited,
    status: existing.status || 'ready',
    last_run_id: existing.last_run_id ? Number(existing.last_run_id) : null,
    metadata: updatedMeta,
    created_at: existing.created_at
  });
}
