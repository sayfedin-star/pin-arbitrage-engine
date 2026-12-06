/**
 * src/modules/newborn/cluster-builder-phase2.mjs
 *
 * Phase 2 On-Demand Cluster Volume Enrichment extracted from `cluster-builder.mjs`
 * to keep every Newborn cluster module comfortably `< 485` LOC (`< 190 LOC`).
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { sanitizeNewbornClusterWireRow } from './cluster-wire-helpers.mjs';
import {
  normalizeClusterTerm,
  mergeClusterKeywordEntries,
  buildFallbackSeedIdeaPage
} from './cluster-builder-scoring.mjs';
import {
  enrichPredictedPeaksBatch,
  enrichKeywordsInterestVolumes
} from './cluster-builder-enrichment.mjs';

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
