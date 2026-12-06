/**
 * src/modules/domains/whois-age-service.mjs
 *
 * Domain Age & WHOIS Registration Resolver (Authoritative RDAP, Socket WHOIS, Domainee, crt.sh)
 * and Batch Enrichment Pipeline.
 *
 * Thin public barrel & batch/stats orchestrator:
 *   domain-constants.mjs -> whois-transport.mjs -> whois-resolver.mjs -> whois-age-service.mjs
 */

import { sleep, randomJitterMs } from '../../core/pinterest/index.mjs';
import { chunkArray } from '../../utils.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { normalizeCleanDomain, PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import {
  sqlFrag,
  execComposedSql,
  parseOptionalWorkspaceId
} from './rollup-workspace-scope.mjs';
import { buildWorkspaceExternalDomainsCteSql } from './enrichment-scope-sql.mjs';
import {
  CRT_SH_MAX_BYTES,
  readBoundedJsonResponse,
  escapeSqlLike,
  queryWhoisSocket,
  queryWhoisHttpsRdap
} from './whois-transport.mjs';
import { fetchAndCacheDomainAge } from './whois-resolver.mjs';

export {
  CRT_SH_MAX_BYTES,
  readBoundedJsonResponse,
  escapeSqlLike,
  queryWhoisSocket,
  queryWhoisHttpsRdap,
  fetchAndCacheDomainAge
};

/**
 * Enriches a bounded batch of unchecked domains with safe jitter
 */
export async function enrichMissingDomainsBatch(sql, candidateDomains = [], maxBatch = 8, { forceRefresh = false } = {}) {
  if (!Array.isArray(candidateDomains)) return { enriched: 0, results: [] };
  const safeMax = Math.max(1, Math.min(Number(maxBatch) || 8, 50));
  const safeCandidates = candidateDomains.slice(0, 100);
  const unique = [...new Set(safeCandidates.map(normalizeCleanDomain).filter(Boolean))].slice(0, safeMax);
  if (unique.length === 0) return { enriched: 0, results: [] };

  const results = [];
  for (let i = 0; i < unique.length; i++) {
    const res = await fetchAndCacheDomainAge(sql, unique[i], { forceRefresh });
    if (res) results.push(res);
    if (i < unique.length - 1 && !res?.cached) {
      await sleep(randomJitterMs(350, 750));
    }
  }
  return { enriched: results.length, results };
}

/**
 * Database Enrichment Statistics (workspace-scoped when `workspaceId` is passed, else global):
 * Counts external domains belonging to the workspace (or all workspaces) joined to shared `domain_facts`.
 */
export async function getDatabaseEnrichmentStats(sql, { workspaceId = null, throwOnError = false } = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  try {
    // [INVARIANT: FAST-ENRICHMENT-STATS-ROLLUP] Query workspace rollup + domain_facts first for fast O(1) stats
    const rollupStatsRows = wid !== null
      ? await sql`
          SELECT
            COUNT(*)::int AS total_domains,
            COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::int AS checked_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'resolved' OR df.lookup_status = 'resolved' OR (COALESCE(df.age_status, '') <> 'failed' AND df.age_days IS NOT NULL))::int AS resolved_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'failed' OR (COALESCE(df.age_status, '') <> 'resolved' AND df.lookup_status = 'failed'))::int AS failed_domains,
            (COUNT(*) - COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL))::int AS unchecked_domains,
            ROUND((COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete
          FROM domain_intelligence_rollup r
          LEFT JOIN domain_facts df ON df.domain = r.domain
          WHERE r.workspace_id = ${wid}
            AND LOWER(r.domain) <> 'uploaded by user'
            AND NOT (REGEXP_REPLACE(LOWER(r.domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX});
        `
      : await sql`
          WITH distinct_rollup AS (
            SELECT DISTINCT domain
            FROM domain_intelligence_rollup
            WHERE LOWER(domain) <> 'uploaded by user'
              AND NOT (REGEXP_REPLACE(LOWER(domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          )
          SELECT
            COUNT(*)::int AS total_domains,
            COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::int AS checked_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'resolved' OR df.lookup_status = 'resolved' OR (COALESCE(df.age_status, '') <> 'failed' AND df.age_days IS NOT NULL))::int AS resolved_domains,
            COUNT(*) FILTER (WHERE df.age_status = 'failed' OR (COALESCE(df.age_status, '') <> 'resolved' AND df.lookup_status = 'failed'))::int AS failed_domains,
            (COUNT(*) - COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL))::int AS unchecked_domains,
            ROUND((COUNT(*) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete
          FROM distinct_rollup dr
          LEFT JOIN domain_facts df ON df.domain = dr.domain;
        `;

    const rollupStats = rollupStatsRows?.[0];
    if (rollupStats && Number(rollupStats.total_domains) > 0) {
      return {
        total_domains: Number(rollupStats.total_domains || 0),
        checked_domains: Number(rollupStats.checked_domains || 0),
        resolved_domains: Number(rollupStats.resolved_domains || 0),
        failed_domains: Number(rollupStats.failed_domains || 0),
        unchecked_domains: Number(rollupStats.unchecked_domains || 0),
        percent_complete: Number(rollupStats.percent_complete || 0)
      };
    }

    const scopeCte = buildWorkspaceExternalDomainsCteSql(wid);
    const selectTail = sqlFrag`
      SELECT
        COUNT(*)::int AS total_domains,
        COUNT(df.domain) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::int AS checked_domains,
        COUNT(df.domain) FILTER (WHERE df.age_status = 'resolved' OR df.lookup_status = 'resolved' OR (COALESCE(df.age_status, '') <> 'failed' AND df.age_days IS NOT NULL))::int AS resolved_domains,
        COUNT(df.domain) FILTER (WHERE df.age_status = 'failed' OR (COALESCE(df.age_status, '') <> 'resolved' AND df.lookup_status = 'failed'))::int AS failed_domains,
        (COUNT(*) - COUNT(df.domain) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL))::int AS unchecked_domains,
        ROUND((COUNT(df.domain) FILTER (WHERE df.age_status IN ('resolved', 'failed') OR df.lookup_status IN ('resolved', 'failed') OR df.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete
      FROM scoped_external_domains sed
      LEFT JOIN domain_facts df ON df.domain = sed.domain;
    `;
    const [stats] = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);
    return {
      total_domains: Number(stats?.total_domains || 0),
      checked_domains: Number(stats?.checked_domains || 0),
      resolved_domains: Number(stats?.resolved_domains || 0),
      failed_domains: Number(stats?.failed_domains || 0),
      unchecked_domains: Number(stats?.unchecked_domains || 0),
      percent_complete: Number(stats?.percent_complete || 0)
    };
  } catch (err) {
    if (throwOnError) throw err;
    return {
      total_domains: 0,
      checked_domains: 0,
      resolved_domains: 0,
      failed_domains: 0,
      unchecked_domains: 0,
      percent_complete: 0,
      error: redactSecrets(err?.message || 'Failed to load enrichment stats')
    };
  }
}

/**
 * Enriches the next priority batch of unchecked domains (workspace-scoped when `workspaceId` is passed):
 * Selects domains ordered by visibility_score DESC and total_saves DESC,
 * resolves them using the multi-tier engine and persists into shared `domain_facts (domain)`.
 */
export async function enrichNextUncheckedBatch(sql, {
  workspaceId = null,
  batchSize = 20,
  concurrency = 3,
  forceRefresh = false,
  excludeDomains = []
} = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const lim = Math.max(1, Math.min(Number(batchSize) || 20, 50));
  const conc = Math.max(1, Math.min(Number(concurrency) || 3, 5));
  const normalizedExcludes = Array.isArray(excludeDomains)
    ? [...new Set(excludeDomains.map((d) => normalizeCleanDomain(d)).filter(Boolean))]
    : [];

  const scopeCte = buildWorkspaceExternalDomainsCteSql(wid);
  const selectTail = sqlFrag`
    SELECT sed.domain
    FROM scoped_external_domains sed
    LEFT JOIN domain_facts df ON df.domain = sed.domain
    WHERE (
      ${normalizedExcludes.length === 0} = TRUE
      OR NOT (REGEXP_REPLACE(LOWER(sed.domain), '^www\\.', '') = ANY(${normalizedExcludes}::text[]))
    )
    AND (
      (${forceRefresh} = TRUE AND (df.whois_checked_at IS NULL OR df.whois_checked_at < NOW() - INTERVAL '5 minutes'))
      OR df.domain IS NULL
      OR (
        COALESCE(df.lookup_status, 'pending') NOT IN ('resolved', 'failed')
        AND COALESCE(df.age_status, 'unchecked') NOT IN ('resolved', 'failed')
        AND df.age_days IS NULL
      )
      OR (
        (df.lookup_status = 'failed' OR df.age_status = 'failed')
        AND df.age_days IS NULL
        AND COALESCE(df.whois_checked_at, df.updated_at) < NOW() - INTERVAL '30 days'
      )
    )
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC
    LIMIT ${lim};
  `;
  const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);

  const domainList = candidateRows
    .map((r) => normalizeCleanDomain(r.domain))
    .filter(Boolean);

  if (domainList.length === 0) {
    const stats = await getDatabaseEnrichmentStats(sql, { workspaceId: wid, throwOnError: true });
    return {
      batch_size: 0,
      enriched: 0,
      resolved: 0,
      failed: 0,
      results: [],
      stats,
      is_complete: stats.unchecked_domains === 0 || candidateRows.length < lim
    };
  }

  const results = [];
  const chunks = chunkArray(domainList, conc);
  for (let idx = 0; idx < chunks.length; idx++) {
    const slice = chunks[idx];
    const chunkPromises = slice.map(async (dom) => {
      try {
        return await fetchAndCacheDomainAge(sql, dom, { forceRefresh, throwOnDbError: true });
      } catch (err) {
        if (err?.isDbError) {
          console.error(`[whois-age-service] Fatal DB error during batch enrichment of ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
          throw err;
        }
        console.warn(`[whois-age-service] External lookup error for ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
        return { domain: dom, lookup_status: 'failed', age_years: null };
      }
    });
    const batchOutputs = await Promise.all(chunkPromises);
    results.push(...batchOutputs.filter(Boolean));
    if (idx + 1 < chunks.length && batchOutputs.some((r) => r && !r.cached)) {
      await sleep(randomJitterMs(250, 500));
    }
  }

  const resolved = results.filter((r) => r.lookup_status === 'resolved').length;
  const failed = results.filter((r) => r.lookup_status === 'failed').length;
  const stats = await getDatabaseEnrichmentStats(sql, { workspaceId: wid, throwOnError: true });

  return {
    batch_size: domainList.length,
    enriched: results.length,
    resolved,
    failed,
    results,
    stats,
    is_complete: stats.unchecked_domains === 0 || candidateRows.length < lim
  };
}

/**
 * Fail-closed WHOIS batch loop used by `scripts/domain-enrich.mjs`:
 * - Propagates DB errors fail-closed (never treats DB error stats as `0` unchecked domains)
 * - Accumulates `enriched` / `resolved` / `failed` counters BEFORE checking `batchRes.is_complete`
 *   so final and single-batch runs (`<= batchSize` domains) report exact totals.
 */
export async function runWhoisEnrichBatchLoop(sql, {
  workspaceId = null,
  batchSize = 25,
  concurrency = 4,
  maxTotal = Infinity,
  signal = null,
  sleepFn = sleep,
  onStartStats = null,
  onProgress = null,
  getStatsFn = getDatabaseEnrichmentStats,
  enrichBatchFn = enrichNextUncheckedBatch
} = {}) {
  const startStats = await getStatsFn(sql, { workspaceId, throwOnError: true });
  if (startStats?.error) {
    throw new Error(startStats.error);
  }
  if (typeof onStartStats === 'function') onStartStats(startStats);

  if (Number(startStats?.unchecked_domains || 0) === 0) {
    return { processed: 0, resolved: 0, failed: 0, startStats, finalStats: startStats };
  }

  let totalProcessed = 0;
  let totalResolved = 0;
  let totalFailed = 0;
  let lastStats = startStats;

  while (!signal?.aborted && totalProcessed < maxTotal) {
    const remaining = Number.isFinite(maxTotal) ? Math.max(1, maxTotal - totalProcessed) : batchSize;
    const effectiveBatchSize = Math.min(batchSize, remaining);
    const batchRes = await enrichBatchFn(sql, {
      workspaceId,
      batchSize: effectiveBatchSize,
      concurrency
    });
    if (!batchRes || Number(batchRes.batch_size || 0) === 0) {
      break;
    }

    totalProcessed += Number(batchRes.enriched || 0);
    totalResolved += Number(batchRes.resolved || 0);
    totalFailed += Number(batchRes.failed || 0);

    const currentStats = batchRes.stats || await getStatsFn(sql, { workspaceId, throwOnError: true });
    if (currentStats?.error) {
      throw new Error(currentStats.error);
    }
    lastStats = currentStats;

    if (typeof onProgress === 'function') {
      onProgress({
        processed: totalProcessed,
        resolved: totalResolved,
        failed: totalFailed,
        stats: currentStats
      });
    }

    if (batchRes.is_complete || Number(currentStats?.unchecked_domains || 0) === 0 || signal?.aborted) {
      break;
    }

    if (typeof sleepFn === 'function') {
      await sleepFn(400);
    }
  }

  const finalStats = await getStatsFn(sql, { workspaceId, throwOnError: true });
  if (finalStats?.error) {
    throw new Error(finalStats.error);
  }

  return {
    processed: totalProcessed,
    resolved: totalResolved,
    failed: totalFailed,
    startStats,
    finalStats: finalStats || lastStats
  };
}
