/**
 * src/modules/newborn/cluster-builder-phase2.mjs
 *
 * Phase 2 On-Demand Cluster Volume Enrichment, Canonical Wire Sanitization,
 * and Relational Read Queries over `public.newborn_cluster_keywords` (`<= 418 NL`).
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isPeakMetricsChecked } from '../../core/pinterest/trends-metrics.mjs';
import { slugifyInterestTerm } from '../../domain/interest-slug.mjs';
import { decodeWireTextOnce, isWireDecoded, markWireDecoded, sanitizeHttpUrl, sanitizeWireMetadata } from '../../domain/wire-sanitizer.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';
import { hydrateTermsFromGlobalKnowledge } from '../keywords/taxonomy-knowledge-ssot.mjs';
import { resolveTrendsLatestAvailableDate } from './surface-trends.mjs';
import {
  upsertClusterKeywords,
  queryClusterKeywordsPage,
  listClusterKeywordsForWork
} from './cluster-keywords-repo.mjs';
import {
  normalizeClusterTerm,
  mergeClusterKeywordEntries,
  computeClusterSourceCounts,
  syncSeedIdeaPageFromCanonicalRow
} from './cluster-builder-scoring.mjs';
import {
  enrichPredictedPeaksBatch,
  enrichKeywordsInterestVolumes
} from './cluster-builder-enrichment.mjs';

function sanitizeClusterObjectUrls(entry, urlSpecs, decodeText = true) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const cleaned = sanitizeWireMetadata(entry, { parseJson: false, decodeText });
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {};
  for (const [field, opts] of urlSpecs) {
    if (!(field in cleaned)) continue;
    const safeUrl = typeof cleaned[field] === 'string' ? sanitizeHttpUrl(cleaned[field], opts) : '';
    if (safeUrl) cleaned[field] = safeUrl;
    else delete cleaned[field];
  }
  return cleaned;
}

/**
 * Recursively sanitizes `metadata`, `idea_page`, `keywords`, and `discovered_accounts`
 * on any Newborn Keyword Cluster response row via the L0 `wire-sanitizer.mjs` SSOT.
 */
export function sanitizeNewbornClusterWireRow(row, { decodeText = true } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const already = !decodeText || isWireDecoded(row);
  const out = { ...row };
  for (const key of ['seed_keyword', 'l1_interest']) {
    if (typeof out[key] === 'string') out[key] = decodeWireTextOnce(out[key], already);
  }
  for (const key of ['include_terms', 'exclude_terms']) {
    if (!Array.isArray(out[key])) continue;
    const skip = already || isWireDecoded(out[key]);
    const mapped = out[key].map((t) => (typeof t === 'string' ? decodeWireTextOnce(t, skip) : t));
    out[key] = decodeText ? markWireDecoded(mapped) : mapped;
  }
  if ('metadata' in out && out.metadata !== null && out.metadata !== undefined) {
    const cleanMeta = sanitizeWireMetadata(out.metadata, { fallback: {}, decodeText });
    out.metadata = (cleanMeta && typeof cleanMeta === 'object' && !Array.isArray(cleanMeta)) ? cleanMeta : {};
  }
  if (out.idea_page !== undefined && out.idea_page !== null) {
    const parseJson = typeof out.idea_page === 'string';
    if (parseJson || (typeof out.idea_page === 'object' && !Array.isArray(out.idea_page))) {
      const cleanIdea = sanitizeWireMetadata(out.idea_page, { parseJson, fallback: {}, decodeText });
      out.idea_page = (cleanIdea && typeof cleanIdea === 'object' && !Array.isArray(cleanIdea)) ? cleanIdea : {};
    }
  }
  if (Array.isArray(out.keywords)) {
    out.keywords = out.keywords.map((k) => (typeof k === 'string'
      ? decodeWireTextOnce(k, already)
      : sanitizeClusterObjectUrls(k, [['idea_url', { allowRelative: true }], ['image_url', undefined]], decodeText)));
  }
  if (Array.isArray(out.discovered_accounts)) {
    out.discovered_accounts = out.discovered_accounts.map((a) => sanitizeClusterObjectUrls(a, [['image_url', undefined], ['profile_url', { allowRelative: true }]], decodeText));
  }
  return decodeText ? markWireDecoded(out) : out;
}

async function loadClusterHeaderRow(sql, numericId, wid = null) {
  const rows = wid !== null
    ? await sql`
        SELECT id, workspace_id, folder_id, seed_keyword, country, l1_interest, include_terms, exclude_terms,
               idea_page, discovered_accounts, keyword_count, enriched_count, status, last_run_id, metadata, created_at, updated_at
        FROM newborn_keyword_clusters
        WHERE id = ${numericId} AND workspace_id = ${wid} LIMIT 1;
      `
    : await sql`
        SELECT id, workspace_id, folder_id, seed_keyword, country, l1_interest, include_terms, exclude_terms,
               idea_page, discovered_accounts, keyword_count, enriched_count, status, last_run_id, metadata, created_at, updated_at
        FROM newborn_keyword_clusters
        WHERE id = ${numericId} LIMIT 1;
      `;
  return rows?.[0] || null;
}

export async function listNewbornKeywordClusters(sql, { limit = 20, workspaceId = 1, folderId = null } = {}) {
  if (!sql || typeof sql !== 'function') return [];
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const wid = parseStrictPositiveInt(workspaceId) || 1;
  const fid = parseStrictPositiveInt(folderId);
  const rows = await sql`
    WITH paged AS (
      SELECT
        nkc.id, nkc.workspace_id, nkc.folder_id, nkc.seed_keyword, nkc.country, nkc.l1_interest,
        nkc.include_terms, nkc.exclude_terms, nkc.keyword_count, nkc.enriched_count,
        nkc.status, nkc.last_run_id, nkc.metadata, nkc.created_at, nkc.updated_at
      FROM newborn_keyword_clusters nkc
      WHERE nkc.workspace_id = ${wid} AND (${fid}::int IS NULL OR nkc.folder_id = ${fid}::int)
      ORDER BY nkc.updated_at DESC, nkc.id DESC
      LIMIT ${lim}
    )
    SELECT
      p.id, p.workspace_id, p.folder_id, p.seed_keyword, p.country, p.l1_interest,
      p.include_terms, p.exclude_terms,
      GREATEST(COALESCE(live.total_count, 0), COALESCE(p.keyword_count, 0))::int AS keyword_count,
      CASE WHEN COALESCE(live.total_count, 0) > 0 THEN live.enriched_count ELSE COALESCE(p.enriched_count, 0) END::int AS enriched_count,
      COALESCE(live.verified_count, 0)::int AS verified_count,
      p.status, p.last_run_id, p.metadata, p.created_at, p.updated_at
    FROM paged p
    LEFT JOIN LATERAL (
      SELECT
        COUNT(*)::int AS total_count,
        COUNT(*) FILTER (
          WHERE COALESCE(pit.slug, pit_us.slug) IS NOT NULL
             OR (COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE) AND NOT nck.volume_error)
        )::int AS enriched_count,
        COUNT(*) FILTER (
          WHERE (COALESCE(pit.mapped, pit_us.mapped) = TRUE AND COALESCE(pit.interest_id, pit_us.interest_id) ~ '^[1-9][0-9]*$')
             OR (COALESCE(pit.mapped, pit_us.mapped) IS NULL AND nck.interest_id ~ '^[1-9][0-9]*$')
        )::int AS verified_count
      FROM newborn_cluster_keywords nck
      LEFT JOIN pinterest_interest_taxonomy pit
        ON pit.country = COALESCE(NULLIF(UPPER(BTRIM(p.country)), ''), 'US') AND pit.slug = nck.slug
      LEFT JOIN pinterest_interest_taxonomy pit_us
        ON pit.slug IS NULL AND COALESCE(NULLIF(UPPER(BTRIM(p.country)), ''), 'US') <> 'US'
       AND pit_us.country = 'US' AND pit_us.slug = nck.slug
      WHERE nck.cluster_id = p.id AND nck.workspace_id = p.workspace_id
    ) live ON TRUE
    ORDER BY p.updated_at DESC, p.id DESC;
  `;
  return (rows || []).map((r) => sanitizeNewbornClusterWireRow(r));
}

export async function getNewbornKeywordClusterById(sql, clusterId, { workspaceId = null, page = 1, limit = 50 } = {}) {
  if (!sql || typeof sql !== 'function') return null;
  const numericId = parseStrictPositiveInt(clusterId);
  if (numericId === null) return null;
  const wid = parseStrictPositiveInt(workspaceId);
  const row = await loadClusterHeaderRow(sql, numericId, wid);
  if (!row) return null;

  const effectiveWid = parseStrictPositiveInt(row.workspace_id) || wid || 1;
  const country = row.country || 'US';
  const pageData = await queryClusterKeywordsPage(sql, {
    clusterId: numericId, workspaceId: effectiveWid, country, page, limit
  });
  const totalCount = Math.max(pageData.counts.total, Number(row.keyword_count || 0), pageData.keywords.length);
  const enrichedCount = pageData.counts.total > 0 ? pageData.counts.enriched : Number(row.enriched_count || 0);
  const failedVolumeCount = pageData.counts.failed;
  const remainingCount = pageData.counts.total > 0 ? pageData.counts.remaining : Math.max(0, totalCount - enrichedCount);
  const seedTerm = normalizeClusterTerm(row.seed_keyword);
  const seedSlug = slugifyInterestTerm(seedTerm);
  const seedRow = seedTerm ? pageData.keywords.find((k) => normalizeClusterTerm(k.keyword) === seedTerm || (seedSlug && slugifyInterestTerm(k.keyword) === seedSlug)) : null;
  const syncedIdeaPage = seedRow ? syncSeedIdeaPageFromCanonicalRow(row.idea_page, seedTerm, seedRow) : row.idea_page;
  const lastEnrichedAt = pageData.counts.last_enriched_at || row.metadata?.last_enriched_at || null;

  return sanitizeNewbornClusterWireRow({
    ...row,
    id: Number(row.id),
    idea_page: syncedIdeaPage,
    keywords: pageData.keywords,
    keyword_count: totalCount,
    enriched_count: enrichedCount,
    verified_count: Number(pageData.counts.source_counts?.verified_taxonomy || 0),
    failed_volume_count: failedVolumeCount,
    last_run_id: row.last_run_id ? Number(row.last_run_id) : null,
    remaining_unenriched_count: remainingCount,
    source_counts: pageData.counts.source_counts,
    pagination: pageData.pagination,
    last_enriched_at: lastEnrichedAt
  });
}

/**
 * Paginated cluster keywords endpoint backend (`GET /api/newborn/clusters/:id/keywords`).
 */
export async function getNewbornClusterKeywordsPage(sql, clusterId, {
  workspaceId = null, page = 1, limit = 50, q = '', includeTerms = [], excludeTerms = [],
  source = 'all', taxonomyOnly = false, minVolume = 0, sort = 'score', sortDir = 'desc', fields = 'full'
} = {}) {
  if (!sql || typeof sql !== 'function') return null;
  const numericId = parseStrictPositiveInt(clusterId);
  if (numericId === null) return null;
  const wid = parseStrictPositiveInt(workspaceId);
  const row = await loadClusterHeaderRow(sql, numericId, wid);
  if (!row) return null;

  const effectiveWid = parseStrictPositiveInt(row.workspace_id) || wid || 1;
  const country = row.country || 'US';
  const pageData = await queryClusterKeywordsPage(sql, {
    clusterId: numericId, workspaceId: effectiveWid, country,
    page, limit, q, includeTerms, excludeTerms, source, taxonomyOnly, minVolume, sort, sortDir, fields
  });
  const sanitized = sanitizeNewbornClusterWireRow({ keywords: pageData.keywords });
  return {
    cluster_id: numericId,
    country,
    ...(pageData.fields ? { fields: pageData.fields } : {}),
    keywords: sanitized.keywords,
    page: pageData.pagination.page,
    limit: pageData.pagination.limit,
    total: pageData.pagination.total,
    total_pages: pageData.pagination.total_pages,
    has_more: pageData.pagination.has_more,
    counts: pageData.counts,
    source_counts: pageData.counts.source_counts
  };
}

/**
 * Phase 2 (On-Demand): Enriches targeted cluster keywords from `public.newborn_cluster_keywords`
 * (uncapped unless explicit `batchLimit` is supplied), hydrating global SSOT first and writing through.
 */
export async function enrichClusterRemainingVolumes(sql, clusterId, options = {}) {
  const numericId = parseStrictPositiveInt(clusterId);
  if (numericId === null) {
    throw Object.assign(new Error('Valid numeric cluster_id is required.'), { status: 400 });
  }

  const wid = parseStrictPositiveInt(options.workspaceId);
  const existing = await loadClusterHeaderRow(sql, numericId, wid);
  if (!existing) {
    throw Object.assign(new Error(`Keyword cluster #${numericId} not found.`), { status: 404 });
  }

  const effectiveWid = parseStrictPositiveInt(existing.workspace_id) || wid || 1;
  const country = existing.country || 'US';
  const rawExplicitLimit = options.batchLimit ?? options.limit;
  const explicitLimit = rawExplicitLimit !== undefined && rawExplicitLimit !== null && rawExplicitLimit !== ''
    ? parseStrictPositiveInt(rawExplicitLimit)
    : null;
  const rawRetryList = options.retryKeywords || options.retry_keywords;
  if (Array.isArray(rawRetryList) && rawRetryList.some((v) => v !== null && v !== undefined && typeof v !== 'string' && typeof v !== 'number')) {
    throw Object.assign(new Error('retry_keywords entries must be strings.'), { status: 400, statusCode: 400 });
  }
  const retryKeywords = Array.isArray(rawRetryList) ? rawRetryList.map(normalizeClusterTerm).filter(Boolean) : [];
  const retryKeywordsSet = new Set(retryKeywords);
  const retryErrorsOnly = Boolean(options.retryErrorsOnly || options.retry_errors);

  const fetchImpl = options.routerOptions?.fetchImpl ||
    (typeof options.env?.NEWBORN_FETCH_IMPL === 'function' ? options.env.NEWBORN_FETCH_IMPL : undefined);
  const router = options.router || new NewbornCookieRouter({
    rawCookie: '',
    sql,
    workspaceId: effectiveWid,
    ...(options.routerOptions || {}),
    ...(fetchImpl ? { fetchImpl } : {})
  });

  const currentKeywords = (await listClusterKeywordsForWork(sql, { clusterId: numericId, workspaceId: effectiveWid, country }))
    .map((k) => ({ ...k }));

  let pending = [];
  if (retryKeywordsSet.size > 0) {
    pending = currentKeywords.filter((k) => retryKeywordsSet.has(normalizeClusterTerm(k.keyword)));
    if (explicitLimit) pending = pending.slice(0, explicitLimit);
    for (const row of pending) {
      row.volume_enriched = false;
      row.volume_error = false;
      row.volume_error_reason = null;
    }
  } else if (retryErrorsOnly) {
    pending = currentKeywords.filter((k) => !k.volume_enriched && k.volume_error);
    if (explicitLimit) pending = pending.slice(0, explicitLimit);
    for (const row of pending) {
      row.volume_error = false;
      row.volume_error_reason = null;
    }
  } else {
    const neverAttempted = currentKeywords.filter((k) => !k.volume_enriched && !k.volume_error);
    const errored = currentKeywords.filter((k) => !k.volume_enriched && k.volume_error);
    const zeroVolTaxonomy = currentKeywords.filter((k) => k.volume_enriched && k.has_taxonomy === true && (!k.volume || Number(k.volume) <= 0) && !k.volume_rechecked_v2);
    const staleZeroVolUnchecked = currentKeywords.filter((k) => k.volume_enriched && k.has_taxonomy !== true && (!k.volume || Number(k.volume) <= 0) && !k.volume_rechecked_v2);
    pending = [...neverAttempted, ...errored, ...zeroVolTaxonomy, ...staleZeroVolUnchecked];
    if (explicitLimit) pending = pending.slice(0, explicitLimit);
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
    let liveQueue = pending;
    if (retryKeywordsSet.size === 0) {
      const knowledge = await hydrateTermsFromGlobalKnowledge(sql, pending.map((r) => r.keyword), { country });
      liveQueue = [];
      for (const row of pending) {
        const k = knowledge.get(normalizeClusterTerm(row.keyword));
        if (k && k.fresh && (k.mapped === true || k.mapped === false)) {
          row.volume_enriched = true;
          row.volume_rechecked_v2 = true;
          row.volume_error = false;
          row.volume_error_reason = null;
          if (k.mapped) {
            row.has_taxonomy = true;
            if (k.interest_id) row.interest_id = k.interest_id;
            if (k.canonical_url) row.idea_url = k.canonical_url;
            if (k.search_volume != null && k.search_volume > 0) { row.volume = k.search_volume; row.formatted_volume = k.search_volume.toLocaleString('en-US'); }
            if (Array.isArray(k.seo_breadcrumbs) && k.seo_breadcrumbs.length > 0) row.seo_breadcrumbs = k.seo_breadcrumbs.map((b) => (typeof b === 'string' ? b : b?.name)).filter(Boolean);
          } else {
            row.has_taxonomy = false;
            row.interest_id = null;
            row.idea_url = null;
            row.volume = null;
            row.formatted_volume = null;
          }
          if (k.weekly_change != null && row.weekly_change == null) row.weekly_change = k.weekly_change;
          if (k.monthly_change != null && row.monthly_change == null) row.monthly_change = k.monthly_change;
          if (k.yearly_change != null && row.yearly_change == null) row.yearly_change = k.yearly_change;
          if (k.metrics_checked) row.metrics_checked = true;
          if (k.predicted_90d_growth != null && row.predicted_90d_growth == null) { row.predicted_90d_growth = k.predicted_90d_growth; row.has_prediction = true; }
          if (k.predicted_peak_date && !row.predicted_peak_date) { row.predicted_peak_date = k.predicted_peak_date; row.has_prediction = true; }
          if (k.last_enriched_at) row.last_enriched_at = k.last_enriched_at;
          newlyEnriched += 1;
        } else {
          liveQueue.push(row);
        }
      }
    }
    if (liveQueue.length > 0) {
      const enrichStats = await enrichKeywordsInterestVolumes(router, liveQueue, {
        seedKeyword: existing.seed_keyword || '', country, sql, workspaceId: effectiveWid, clusterId: numericId
      });
      newlyEnriched += enrichStats.enrichedCount;
      newlyFailed += enrichStats.failedCount;
      rateLimited = enrichStats.rateLimited;
    }
    const needPeaks = pending.filter((r) => retryKeywordsSet.size > 0 || !isPeakMetricsChecked(r));
    if (needPeaks.length > 0) {
      const latestDate = await resolveTrendsLatestAvailableDate(router).catch(() => null);
      const peaksStats = await enrichPredictedPeaksBatch(router, needPeaks, country, {
        endDate: latestDate, sql, workspaceId: effectiveWid, clusterId: numericId
      });
      if (peaksStats?.rateLimited) rateLimited = true;
    }
  }

  const reMerged = mergeClusterKeywordEntries(currentKeywords, {
    excludeTerms: Array.isArray(existing.exclude_terms) ? existing.exclude_terms : [],
    decodeText: false,
    l1Interest: existing.l1_interest || 'all'
  });
  const seedTerm = normalizeClusterTerm(existing.seed_keyword);
  const seedSlug = slugifyInterestTerm(seedTerm);
  const reMergedSeed = seedTerm ? reMerged.find((k) => k.keyword === seedTerm || (seedSlug && slugifyInterestTerm(k.keyword) === seedSlug)) : null;
  const updatedIdeaPage = sanitizeForJsonb(syncSeedIdeaPageFromCanonicalRow(existing.idea_page, seedTerm, reMergedSeed));

  const enrichedCount = reMerged.filter((k) => k.volume_enriched).length;
  const failedVolumeCount = reMerged.filter((k) => k.volume_error && !k.volume_enriched).length;
  const remainingCount = Math.max(0, reMerged.length - enrichedCount);
  const unattemptedCount = reMerged.filter((k) => !k.volume_enriched && !k.volume_error).length;
  const nowIso = new Date().toISOString();
  const updatedMeta = sanitizeForJsonb({
    ...(existing.metadata && typeof existing.metadata === 'object' ? existing.metadata : {}),
    remaining_unenriched_count: remainingCount,
    failed_volume_count: failedVolumeCount,
    unattempted_volume_count: unattemptedCount,
    last_batch_rate_limited: rateLimited,
    last_enriched_at: nowIso
  });

  const persistedEnrich = sanitizeNewbornClusterWireRow({ idea_page: updatedIdeaPage, keywords: reMerged }, { decodeText: false });
  const storedEnrichIdea = persistedEnrich.idea_page;
  const storedEnrichKeywords = persistedEnrich.keywords;

  if (storedEnrichKeywords.length > 0) {
    await upsertClusterKeywords(sql, { clusterId: numericId, workspaceId: effectiveWid, keywords: storedEnrichKeywords });
  }
  await sql`
    UPDATE newborn_keyword_clusters
    SET idea_page = ${jsonbParam(sql, storedEnrichIdea)}, keyword_count = ${storedEnrichKeywords.length},
        enriched_count = ${enrichedCount}, metadata = ${jsonbParam(sql, updatedMeta)}, updated_at = NOW()
    WHERE id = ${numericId} AND workspace_id = ${effectiveWid};
  `;

  const firstPage = storedEnrichKeywords.slice(0, 50);
  const totalPages = Math.max(1, Math.ceil(storedEnrichKeywords.length / 50));
  const sourceCounts = computeClusterSourceCounts(storedEnrichKeywords);
  return sanitizeNewbornClusterWireRow({
    id: numericId, workspace_id: effectiveWid, seed_keyword: existing.seed_keyword, country, l1_interest: existing.l1_interest,
    include_terms: existing.include_terms || [], exclude_terms: existing.exclude_terms || [],
    idea_page: storedEnrichIdea, keywords: firstPage, discovered_accounts: existing.discovered_accounts || [],
    keyword_count: reMerged.length, enriched_count: enrichedCount, newly_enriched_count: newlyEnriched,
    newly_failed_count: newlyFailed, failed_volume_count: failedVolumeCount, unattempted_volume_count: unattemptedCount,
    remaining_unenriched_count: remainingCount, rate_limited: rateLimited,
    source_counts: sourceCounts,
    pagination: { page: 1, limit: 50, total: reMerged.length, total_pages: totalPages, has_more: reMerged.length > 50 },
    last_enriched_at: nowIso, status: existing.status || 'ready',
    last_run_id: existing.last_run_id ? Number(existing.last_run_id) : null,
    metadata: updatedMeta, created_at: existing.created_at
  });
}
