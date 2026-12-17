/**
 * src/modules/newborn/cluster-builder.mjs
 *
 * Newborn 4-Source Keyword Cluster Explorer Engine (Phase 1 Fast Build, `< 390 LOC`).
 * Integrates ALL 4 discovery sources:
 * 1. Pinterest Trends (4 tabs: growing, seasonal, monthly, yearly)
 * 2. Typeahead (`AdvancedTypeaheadResource`, separating creator accounts)
 * 3. Idea Page (`seo_related_interests` + `ideas_pivots`, uncapped)
 * 4. Search Bubbles (live `BaseSearchResource` `rankedGuides` + workspace `keyword_expansions`)
 */

import { Semaphore, sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { withWorkspaceAuthSessionLease } from '../workspaces/auth-session-guard.mjs';
import { fetchKeywordTypeahead } from '../keywords/typeahead.mjs';
import {
  extractRankedGuidesFromSearchResponse,
  formatCapsuleTerm,
  listKeywordExpansions
} from '../keywords/expansion-engine.mjs';
import { resolveTrendsLatestAvailableDate, harvestGrowingTrendsSurface, resolveIdeaPageIntelligence } from './surface-trends.mjs';
import { resolveVerifiedFolder, buildRelatedPinsStatus, getWorkspaceSettings } from '../workspaces/context.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import {
  sanitizeNewbornClusterWireRow,
  listNewbornKeywordClusters,
  getNewbornKeywordClusterById,
  enrichClusterRemainingVolumes
} from './cluster-builder-phase2.mjs';
import {
  TREND_TABS,
  normalizeClusterTerm,
  hasSeedSemanticOverlap,
  buildTypeaheadExpansionQueries,
  mergeClusterKeywordEntries,
  resolveInterestLookupTarget,
  buildFallbackSeedIdeaPage,
  resolveCanonicalL1Slug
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
  getNewbornKeywordClusterById,
  enrichClusterRemainingVolumes
};

async function fetchLiveSearchBubblesForSeed(router, seedKeyword) {
  if (!router || typeof router.requestJson !== 'function' || !seedKeyword) return [];
  const dataParam = encodeURIComponent(JSON.stringify({
    options: { query: seedKeyword, scope: 'pins', page_size: 25 },
    context: {}
  }));
  const srcPath = `/search/pins/?q=${encodeURIComponent(seedKeyword)}`;
  const url = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(srcPath)}&data=${dataParam}`;
  try {
    const res = await router.requestJson(url, {
      endpointKey: 'search_pins',
      sourceUrl: srcPath,
      handler: 'www/search/pins.js'
    });
    if (!res?.ok || !res.data) return [];
    const rr = res.data?.resource_response || res.data;
    return extractRankedGuidesFromSearchResponse(rr);
  } catch (_) {
    return [];
  }
}

/**
 * Phase 1 (Fast Build): Generates a complete deduplicated 4-Source Keyword Cluster for `seedKeyword`
 * across Pinterest Trends (4 tabs), Typeahead Expansion, Idea Page, and Search Bubbles (`keyword_expansions`).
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
    if (sql && typeof sql === 'function') await resolveVerifiedFolder(sql, fid, wid, options.verifiedFolder ?? null);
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
    sql,
    workspaceId: wid,
    ...(options.routerOptions || {}),
    ...(fetchImpl ? { fetchImpl } : {})
  });
  const fetchBubblesWithLease = async () => {
    if (!router?.canUseAuthSession || typeof sql !== 'function') {
      return fetchLiveSearchBubblesForSeed(router, seedKeyword);
    }
    let bubblesOut = [];
    const leaseRes = await withWorkspaceAuthSessionLease(sql, wid, async () => {
      bubblesOut = await fetchLiveSearchBubblesForSeed(router, seedKeyword);
      return { bursted: true };
    }, {
      mode: options.leaseMode === 'fleet' ? 'fleet' : 'interactive',
      ...(options.leaseOptions && typeof options.leaseOptions === 'object' ? options.leaseOptions : {}),
      onFallback: (deny) => deny
    });
    if (!leaseRes?.acquired) {
      return fetchLiveSearchBubblesForSeed({
        ...router,
        canUseAuthSession: false,
        requestJson: (u, o = {}) => router.requestJson(u, { ...o, zone: 'ZERO_COOKIE' })
      }, seedKeyword);
    }
    return bubblesOut;
  };

  const startedAtMs = Date.now();
  const [latestDate, wsSettings] = await Promise.all([
    resolveTrendsLatestAvailableDate(router).catch(() => null),
    sql && typeof sql === 'function' ? getWorkspaceSettings(sql, wid) : Promise.resolve(null)
  ]);
  const defaultCapsuleMode = wsSettings?.default_capsule_mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';

  const typeaheadQueries = buildTypeaheadExpansionQueries(seedKeyword, l1Interest);
  const typeaheadSem = new Semaphore(4);

  const [trendsTabResults, typeaheadResults, ideaPageRes, liveSearchGuides, storedBubbleExpansions] = await Promise.all([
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
    resolveIdeaPageIntelligence(seedKeyword, { router, country }).catch(() => null),
    fetchBubblesWithLease(),
    sql && typeof sql === 'function'
      ? listKeywordExpansions(sql, {
          workspaceId: wid,
          seedTerm: seedKeyword,
          sourceTypes: ['serp_capsule', 'pin_graph_capsule'],
          limit: 60
        })
      : Promise.resolve([])
  ]);

  const seedHasRealVolume = Boolean(ideaPageRes?.found && Number(ideaPageRes?.internal_search_count || 0) > 0);
  const rawEntries = [{
    keyword: seedKeyword,
    source: 'seed',
    growth_source: 'prefix_match',
    volume: ideaPageRes?.found ? ideaPageRes.internal_search_count : null,
    interest_id: ideaPageRes?.found ? ideaPageRes.id : null,
    idea_url: ideaPageRes?.found ? ideaPageRes.idea_url : null,
    seo_breadcrumbs: Array.isArray(ideaPageRes?.seo_breadcrumbs) ? ideaPageRes.seo_breadcrumbs : [],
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
    const tabFromCache = tabRes?.from_cache === true;
    const list = Array.isArray(tabRes?.trends) ? tabRes.trends : [];
    trendsCountsByTab[tabName] = list.length;
    for (const tr of list) {
      rawEntries.push({
        keyword: tr.term,
        source: 'trends',
        growth_source: 'top_trends_filtered',
        trend_type: tabName,
        from_cache: tabFromCache || tr.from_cache === true,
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

  let searchBubbleLiveCount = 0;
  for (const guide of (Array.isArray(liveSearchGuides) ? liveSearchGuides : [])) {
    const formatted = formatCapsuleTerm(seedKeyword, guide, defaultCapsuleMode);
    if (!formatted || formatted === seedKeyword) continue;
    searchBubbleLiveCount++;
    rawEntries.push({
      keyword: formatted,
      source: 'search_bubble',
      is_search_bubble: true
    });
  }

  let searchBubbleDbCount = 0;
  for (const exp of (Array.isArray(storedBubbleExpansions) ? storedBubbleExpansions : [])) {
    const expTerm = normalizeClusterTerm(exp?.expanded_term || exp?.term || exp?.keyword);
    if (!expTerm || expTerm === seedKeyword) continue;
    searchBubbleDbCount++;
    rawEntries.push({
      keyword: expTerm,
      expanded_term: expTerm,
      source: 'search_bubble',
      sources: ['search_bubble', exp?.source_type || 'serp_capsule'],
      from_cache: true,
      is_search_bubble: true,
      volume: exp?.search_volume ?? null,
      interest_id: exp?.interest_id || null,
      idea_url: exp?.idea_url || null,
      has_taxonomy: Boolean(exp?.has_taxonomy || exp?.interest_id),
      weekly_change: exp?.weekly_change ?? null,
      monthly_change: exp?.monthly_change ?? null,
      yearly_change: exp?.yearly_change ?? null,
      predicted_90d_growth: exp?.predicted_90d_growth ?? null,
      predicted_peak_date: exp?.predicted_peak_date || null
    });
  }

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
  const toEnrichVolume = mergedKeywords.filter((k) => !k.volume_enriched).slice(0, enrichLimit);
  const discoveredRelatedFromTop = [];

  const [, enrichStats] = await Promise.all([
    enrichPredictedPeaksBatch(router, mergedKeywords.slice(0, 24), country),
    enrichKeywordsInterestVolumes(router, toEnrichVolume, { discoveredRelatedOut: discoveredRelatedFromTop, seedKeyword, country })
  ]);

  mergedKeywords = mergeClusterKeywordEntries([...mergedKeywords, ...discoveredRelatedFromTop], { excludeTerms, decodeText: false, l1Interest });

  const discoveredAccounts = Array.from(discoveredAccountsMap.values());
  const enrichedCount = mergedKeywords.filter((k) => k.volume_enriched).length;
  const failedVolumeCount = mergedKeywords.filter((k) => k.volume_error && !k.volume_enriched).length;
  const remainingUnenrichedCount = Math.max(0, mergedKeywords.length - enrichedCount);
  const buildMs = Date.now() - startedAtMs;

  const metadata = sanitizeForJsonb({
    build_ms: buildMs,
    latest_trends_date: latestDate,
    sources_used: ['trends', 'typeahead', 'idea_page', 'search_bubbles'],
    trends_counts_by_tab: trendsCountsByTab,
    typeahead_queries_run: typeaheadQueries.length,
    typeahead_suggestions_raw: typeaheadSuggestionCount,
    search_bubbles_found: searchBubbleLiveCount + searchBubbleDbCount,
    search_bubbles_live_count: searchBubbleLiveCount,
    search_bubbles_db_count: searchBubbleDbCount,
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
      discoveredRelatedFromTop,
      searchGuides: liveSearchGuides,
      capsuleMode: defaultCapsuleMode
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
