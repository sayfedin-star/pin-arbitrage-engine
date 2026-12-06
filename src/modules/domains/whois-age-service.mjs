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
 * Global Database Enrichment Statistics:
 * Returns aggregate count of total valid unique domains, checked, resolved, failed, and percent complete.
 */
export async function getDatabaseEnrichmentStats(sql) {
  try {
    // [INVARIANT: FAST-ENRICHMENT-STATS-ROLLUP] Query domain_intelligence_rollup first for instant O(1) stats
    const [rollupStats] = await sql`
      SELECT
        COUNT(*)::int AS total_domains,
        COUNT(*) FILTER (WHERE age_status IN ('resolved', 'failed') OR age_days IS NOT NULL)::int AS checked_domains,
        COUNT(*) FILTER (WHERE age_status = 'resolved' OR (age_status <> 'failed' AND age_days IS NOT NULL))::int AS resolved_domains,
        COUNT(*) FILTER (WHERE age_status = 'failed')::int AS failed_domains,
        (COUNT(*) - COUNT(*) FILTER (WHERE age_status IN ('resolved', 'failed') OR age_days IS NOT NULL))::int AS unchecked_domains,
        ROUND((COUNT(*) FILTER (WHERE age_status IN ('resolved', 'failed') OR age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete
      FROM domain_intelligence_rollup
      WHERE LOWER(domain) <> 'uploaded by user'
        AND COALESCE(age_status, '') <> 'organic_unlinked'
        AND NOT (REGEXP_REPLACE(LOWER(domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX});
    `.catch(() => []);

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

    const [stats] = await sql`
      WITH valid_domains AS (
        SELECT DISTINCT ump.clean_domain
        FROM universal_master_pins ump
        WHERE ump.clean_domain IS NOT NULL
          AND ump.clean_domain <> ''
          AND ump.clean_domain LIKE '%.%'
          AND ump.clean_domain NOT LIKE '% %'
          AND LENGTH(ump.clean_domain) >= 4
          AND NOT (REGEXP_REPLACE(LOWER(ump.clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      )
      SELECT
        COUNT(*)::int AS total_domains,
        COUNT(dir.domain) FILTER (WHERE dir.age_status IN ('resolved', 'failed') OR dir.lookup_status IN ('resolved', 'failed') OR dir.age_days IS NOT NULL)::int AS checked_domains,
        COUNT(dir.domain) FILTER (WHERE dir.age_status = 'resolved' OR dir.lookup_status = 'resolved' OR (COALESCE(dir.age_status, '') <> 'failed' AND dir.age_days IS NOT NULL))::int AS resolved_domains,
        COUNT(dir.domain) FILTER (WHERE dir.age_status = 'failed' OR (dir.age_status IS DISTINCT FROM 'resolved' AND dir.lookup_status = 'failed'))::int AS failed_domains,
        (COUNT(*) - COUNT(dir.domain) FILTER (WHERE dir.age_status IN ('resolved', 'failed') OR dir.lookup_status IN ('resolved', 'failed') OR dir.age_days IS NOT NULL))::int AS unchecked_domains,
        ROUND((COUNT(dir.domain) FILTER (WHERE dir.age_status IN ('resolved', 'failed') OR dir.lookup_status IN ('resolved', 'failed') OR dir.age_days IS NOT NULL)::numeric / GREATEST(1, COUNT(*))) * 100, 1) AS percent_complete
      FROM valid_domains vd
      LEFT JOIN domain_intelligence_rollup dir ON dir.domain = vd.clean_domain;
    `;
    return {
      total_domains: Number(stats?.total_domains || 0),
      checked_domains: Number(stats?.checked_domains || 0),
      resolved_domains: Number(stats?.resolved_domains || 0),
      failed_domains: Number(stats?.failed_domains || 0),
      unchecked_domains: Number(stats?.unchecked_domains || 0),
      percent_complete: Number(stats?.percent_complete || 0)
    };
  } catch (err) {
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
 * Enriches the next priority batch of unchecked domains in the database:
 * Selects domains ordered by visibility_score DESC and total_saves DESC,
 * resolves them using the multi-tier engine with safe concurrency and jitter.
 */
export async function enrichNextUncheckedBatch(sql, { batchSize = 20, concurrency = 3, forceRefresh = false, excludeDomains = [] } = {}) {
  const lim = Math.max(1, Math.min(Number(batchSize) || 20, 50));
  const conc = Math.max(1, Math.min(Number(concurrency) || 3, 5));
  const normalizedExcludes = Array.isArray(excludeDomains)
    ? [...new Set(excludeDomains.map((d) => normalizeCleanDomain(d)).filter(Boolean))]
    : [];

  const candidateRows = await sql`
    WITH all_candidates AS (
      SELECT
        ump.clean_domain,
        SUM(COALESCE(pps.pin_visibility, 1))::bigint AS visibility_score,
        SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN (
        SELECT
          ksp.pin_id,
          MAX(GREATEST(0, (51 - COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank, 50))))::bigint AS pin_visibility
        FROM keyword_serp_positions ksp
        GROUP BY ksp.pin_id
      ) pps ON pps.pin_id = ump.pin_id
      WHERE ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
      GROUP BY ump.clean_domain
    ),
    aggregated AS (
      SELECT
        clean_domain AS domain,
        SUM(visibility_score)::bigint AS visibility_score,
        SUM(total_saves)::bigint AS total_saves
      FROM all_candidates
      WHERE clean_domain IS NOT NULL
        AND clean_domain <> ''
        AND clean_domain LIKE '%.%'
        AND clean_domain NOT LIKE '% %'
        AND LENGTH(clean_domain) >= 4
        AND NOT (REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      GROUP BY clean_domain
    )
    SELECT agg.domain
    FROM aggregated agg
    LEFT JOIN domain_intelligence_rollup dir ON dir.domain = agg.domain
    WHERE (
      ${normalizedExcludes.length === 0} = TRUE
      OR NOT (REGEXP_REPLACE(LOWER(agg.domain), '^www\\.', '') = ANY(${normalizedExcludes}::text[]))
    )
    AND (
      (${forceRefresh} = TRUE AND (dir.whois_checked_at IS NULL OR dir.whois_checked_at < NOW() - INTERVAL '5 minutes'))
      OR dir.domain IS NULL
      OR (
        COALESCE(dir.lookup_status, 'pending') NOT IN ('resolved', 'failed')
        AND COALESCE(dir.age_status, 'unchecked') NOT IN ('resolved', 'failed')
        AND dir.age_days IS NULL
      )
      OR (
        (dir.lookup_status = 'failed' OR dir.age_status = 'failed')
        AND dir.age_days IS NULL
        AND COALESCE(dir.whois_checked_at, dir.updated_at) < NOW() - INTERVAL '30 days'
      )
    )
    ORDER BY agg.visibility_score DESC, agg.total_saves DESC
    LIMIT ${lim};
  `;

  const domainList = candidateRows
    .map(r => normalizeCleanDomain(r.domain))
    .filter(Boolean);

  if (domainList.length === 0) {
    const stats = await getDatabaseEnrichmentStats(sql);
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

  const resolved = results.filter(r => r.lookup_status === 'resolved').length;
  const failed = results.filter(r => r.lookup_status === 'failed').length;
  const stats = await getDatabaseEnrichmentStats(sql);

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
