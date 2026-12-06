/**
 * src/modules/domains/ad-network-service.mjs
 *
 * Dedicated Ad Network & Monetization Intelligence Engine
 *
 * Thin public barrel & batch/stats orchestrator:
 *   domain-constants.mjs -> ad-network-parser.mjs -> ad-network-fetcher.mjs -> ad-network-service.mjs
 */

import { sleep, randomJitterMs } from '../../core/pinterest/index.mjs';
import { chunkArray } from '../../utils.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { normalizeCleanDomain, PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import {
  KNOWN_AD_NETWORKS,
  AD_NETWORK_DISPLAY_CONFIG,
  parseAdsTxtContent,
  normalizeMonetizationRecord
} from './ad-network-parser.mjs';
import {
  fetchAdsTxt,
  fetchAndCacheDomainAdNetwork
} from './ad-network-fetcher.mjs';

export {
  KNOWN_AD_NETWORKS,
  AD_NETWORK_DISPLAY_CONFIG,
  parseAdsTxtContent,
  normalizeMonetizationRecord,
  fetchAdsTxt,
  fetchAndCacheDomainAdNetwork
};

/**
 * Batch enriches candidate domains with ad network metadata
 */
export async function enrichMissingAdNetworksBatch(sql, candidateDomains = [], maxBatch = 10, { forceRefresh = false, throwOnDbError = false, delayFn = sleep } = {}) {
  if (!Array.isArray(candidateDomains)) return { enriched: 0, results: [] };
  const safeMax = Math.max(1, Math.min(Number(maxBatch) || 10, 50));
  const safeCandidates = candidateDomains.slice(0, 100);
  const unique = [...new Set(safeCandidates.map(normalizeCleanDomain).filter(Boolean))].slice(0, safeMax);
  if (unique.length === 0) return { enriched: 0, results: [] };

  const results = [];
  for (let i = 0; i < unique.length; i++) {
    const res = await fetchAndCacheDomainAdNetwork(sql, unique[i], { forceRefresh, throwOnDbError });
    if (res) results.push(res);
    if (i < unique.length - 1 && !res?.cached) {
      await delayFn(randomJitterMs(250, 600));
    }
  }
  return { enriched: results.length, results };
}

/**
 * Returns database-wide ad network distribution metrics and global progress
 */
export async function getDatabaseMonetizationStats(sql) {
  try {
    // [INVARIANT: FAST-MONETIZATION-STATS-ROLLUP] Query domain_intelligence_rollup first for instant O(1) stats
    const [rollupStats] = await sql`
      SELECT
        COUNT(*)::int AS total_domains,
        COUNT(*) FILTER (WHERE ad_network IS NOT NULL AND ad_network <> 'unchecked')::int AS total_checked,
        COUNT(*) FILTER (WHERE ad_network = 'raptive')::int AS raptive_count,
        COUNT(*) FILTER (WHERE ad_network = 'mediavine')::int AS mediavine_count,
        COUNT(*) FILTER (WHERE ad_network = 'journey')::int AS journey_count,
        COUNT(*) FILTER (WHERE ad_network = 'ezoic')::int AS ezoic_count,
        COUNT(*) FILTER (WHERE ad_network = 'hbagency')::int AS hbagency_count,
        COUNT(*) FILTER (WHERE ad_network = 'monumetric')::int AS monumetric_count,
        COUNT(*) FILTER (WHERE ad_network = 'shemedia')::int AS shemedia_count,
        COUNT(*) FILTER (WHERE ad_network = 'freestar')::int AS freestar_count,
        COUNT(*) FILTER (WHERE ad_network = 'playwire')::int AS playwire_count,
        COUNT(*) FILTER (WHERE ad_network = 'snigel')::int AS snigel_count,
        COUNT(*) FILTER (WHERE ad_network = 'adsense')::int AS adsense_count,
        COUNT(*) FILTER (WHERE ad_network = 'affiliate_only')::int AS affiliate_count,
        COUNT(*) FILTER (WHERE ad_network = 'protected')::int AS protected_count,
        COUNT(*) FILTER (WHERE ad_network = 'failed')::int AS failed_count,
        COUNT(*) FILTER (WHERE ad_switched_at IS NOT NULL)::int AS switched_count
      FROM domain_intelligence_rollup
      WHERE LOWER(domain) <> 'uploaded by user'
        AND COALESCE(age_status, '') <> 'organic_unlinked'
        AND NOT (REGEXP_REPLACE(LOWER(domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX});
    `.catch(() => []);

    if (rollupStats && Number(rollupStats.total_domains) > 0) {
      const totalDomains = Number(rollupStats.total_domains || 0);
      const checkedDomains = Number(rollupStats.total_checked || 0);
      const uncheckedDomains = Math.max(0, totalDomains - checkedDomains);
      const percentComplete = totalDomains > 0 ? Number(((checkedDomains / totalDomains) * 100).toFixed(1)) : 100;

      return {
        total_domains: totalDomains,
        checked_domains: checkedDomains,
        total_checked: checkedDomains,
        unchecked_domains: uncheckedDomains,
        percent_complete: percentComplete,
        raptive_count: Number(rollupStats.raptive_count || 0),
        mediavine_count: Number(rollupStats.mediavine_count || 0),
        journey_count: Number(rollupStats.journey_count || 0),
        ezoic_count: Number(rollupStats.ezoic_count || 0),
        hbagency_count: Number(rollupStats.hbagency_count || 0),
        monumetric_count: Number(rollupStats.monumetric_count || 0),
        shemedia_count: Number(rollupStats.shemedia_count || 0),
        freestar_count: Number(rollupStats.freestar_count || 0),
        playwire_count: Number(rollupStats.playwire_count || 0),
        snigel_count: Number(rollupStats.snigel_count || 0),
        adsense_count: Number(rollupStats.adsense_count || 0),
        affiliate_count: Number(rollupStats.affiliate_count || 0),
        protected_count: Number(rollupStats.protected_count || 0),
        failed_count: Number(rollupStats.failed_count || 0),
        switched_count: Number(rollupStats.switched_count || 0)
      };
    }

    const rows = await sql`
      WITH all_distinct AS (
        SELECT DISTINCT ump.clean_domain
        FROM universal_master_pins ump
        WHERE ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
      ),
      filtered_candidates AS (
        SELECT clean_domain
        FROM all_distinct
        WHERE clean_domain IS NOT NULL
          AND clean_domain <> ''
          AND clean_domain LIKE '%.%'
          AND clean_domain NOT LIKE '% %'
          AND LENGTH(clean_domain) >= 4
          AND NOT (REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      ),
      dir_agg AS (
        SELECT
          COUNT(*)::int AS total_checked,
          COUNT(*) FILTER (WHERE ad_network = 'raptive')::int AS raptive_count,
          COUNT(*) FILTER (WHERE ad_network = 'mediavine')::int AS mediavine_count,
          COUNT(*) FILTER (WHERE ad_network = 'journey')::int AS journey_count,
          COUNT(*) FILTER (WHERE ad_network = 'ezoic')::int AS ezoic_count,
          COUNT(*) FILTER (WHERE ad_network = 'hbagency')::int AS hbagency_count,
          COUNT(*) FILTER (WHERE ad_network = 'monumetric')::int AS monumetric_count,
          COUNT(*) FILTER (WHERE ad_network = 'shemedia')::int AS shemedia_count,
          COUNT(*) FILTER (WHERE ad_network = 'freestar')::int AS freestar_count,
          COUNT(*) FILTER (WHERE ad_network = 'playwire')::int AS playwire_count,
          COUNT(*) FILTER (WHERE ad_network = 'snigel')::int AS snigel_count,
          COUNT(*) FILTER (WHERE ad_network = 'adsense')::int AS adsense_count,
          COUNT(*) FILTER (WHERE ad_network = 'affiliate_only')::int AS affiliate_count,
          COUNT(*) FILTER (WHERE ad_network = 'protected')::int AS protected_count,
          COUNT(*) FILTER (WHERE ad_network = 'failed')::int AS failed_count,
          COUNT(*) FILTER (WHERE ad_switched_at IS NOT NULL)::int AS switched_count
        FROM domain_intelligence_rollup
        WHERE ad_network IS NOT NULL AND ad_network <> 'unchecked'
          AND LOWER(domain) <> 'uploaded by user'
          AND COALESCE(age_status, '') <> 'organic_unlinked'
          AND NOT (REGEXP_REPLACE(LOWER(domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      )
      SELECT
        (SELECT COUNT(*)::int FROM filtered_candidates) AS total_domains,
        COALESCE(da.total_checked, 0) AS total_checked,
        COALESCE(da.raptive_count, 0) AS raptive_count,
        COALESCE(da.mediavine_count, 0) AS mediavine_count,
        COALESCE(da.journey_count, 0) AS journey_count,
        COALESCE(da.ezoic_count, 0) AS ezoic_count,
        COALESCE(da.hbagency_count, 0) AS hbagency_count,
        COALESCE(da.monumetric_count, 0) AS monumetric_count,
        COALESCE(da.shemedia_count, 0) AS shemedia_count,
        COALESCE(da.freestar_count, 0) AS freestar_count,
        COALESCE(da.playwire_count, 0) AS playwire_count,
        COALESCE(da.snigel_count, 0) AS snigel_count,
        COALESCE(da.adsense_count, 0) AS adsense_count,
        COALESCE(da.affiliate_count, 0) AS affiliate_count,
        COALESCE(da.protected_count, 0) AS protected_count,
        COALESCE(da.failed_count, 0) AS failed_count,
        COALESCE(da.switched_count, 0) AS switched_count
      FROM dir_agg da;
    `;
    const r = rows[0] || {};
    const totalDomains = Number(r.total_domains || 0);
    const checkedDomains = Number(r.total_checked || 0);
    const uncheckedDomains = Math.max(0, totalDomains - checkedDomains);
    const percentComplete = totalDomains > 0 ? Number(((checkedDomains / totalDomains) * 100).toFixed(1)) : 100;

    return {
      total_domains: totalDomains,
      checked_domains: checkedDomains,
      total_checked: checkedDomains,
      unchecked_domains: uncheckedDomains,
      percent_complete: percentComplete,
      raptive_count: Number(r.raptive_count || 0),
      mediavine_count: Number(r.mediavine_count || 0),
      journey_count: Number(r.journey_count || 0),
      ezoic_count: Number(r.ezoic_count || 0),
      hbagency_count: Number(r.hbagency_count || 0),
      monumetric_count: Number(r.monumetric_count || 0),
      shemedia_count: Number(r.shemedia_count || 0),
      freestar_count: Number(r.freestar_count || 0),
      playwire_count: Number(r.playwire_count || 0),
      snigel_count: Number(r.snigel_count || 0),
      adsense_count: Number(r.adsense_count || 0),
      affiliate_count: Number(r.affiliate_count || 0),
      protected_count: Number(r.protected_count || 0),
      failed_count: Number(r.failed_count || 0),
      switched_count: Number(r.switched_count || 0)
    };
  } catch (err) {
    return {
      total_domains: 0,
      checked_domains: 0,
      total_checked: 0,
      unchecked_domains: 0,
      percent_complete: 0,
      raptive_count: 0,
      mediavine_count: 0,
      journey_count: 0,
      ezoic_count: 0,
      hbagency_count: 0,
      monumetric_count: 0,
      shemedia_count: 0,
      freestar_count: 0,
      playwire_count: 0,
      snigel_count: 0,
      adsense_count: 0,
      affiliate_count: 0,
      protected_count: 0,
      failed_count: 0,
      switched_count: 0,
      error: redactSecrets(err?.message || 'Failed to load monetization stats')
    };
  }
}

/**
 * Automates background priority batch scanning for unchecked ads.txt domains
 */
export async function enrichNextUncheckedAdsBatch(sql, { batchSize = 15, concurrency = 2, forceRefresh = false, excludeDomains = [] } = {}) {
  const bSize = Math.max(1, Math.min(Number(batchSize) || 15, 50));
  const conc = Math.max(1, Math.min(Number(concurrency) || 2, 4));
  const normalizedExcludes = Array.isArray(excludeDomains)
    ? [...new Set(excludeDomains.map((d) => normalizeCleanDomain(d)).filter(Boolean))]
    : [];

  const candidateRows = await sql`
    WITH per_pin_serp AS (
      SELECT
        ksp.pin_id,
        MAX(CASE WHEN ksp.is_displaced = FALSE AND COALESCE(ksp.rank_position, ksp.guest_rank_position) IS NOT NULL THEN GREATEST(1, 101 - COALESCE(ksp.rank_position, ksp.guest_rank_position)) ELSE 1 END)::bigint AS pin_visibility
      FROM keyword_serp_positions ksp
      GROUP BY ksp.pin_id
    ),
    all_candidates AS (
      SELECT
        ump.clean_domain,
        SUM(COALESCE(pps.pin_visibility, 1))::bigint AS visibility_score,
        SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN per_pin_serp pps ON pps.pin_id = ump.pin_id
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
      (${forceRefresh} = TRUE AND (dir.ads_checked_at IS NULL OR dir.ads_checked_at < NOW() - INTERVAL '5 minutes'))
      OR dir.domain IS NULL
      OR dir.ad_network IS NULL
      OR dir.ad_network = 'unchecked'
      OR (dir.ad_network = 'failed' AND COALESCE(dir.ads_checked_at, dir.updated_at) < NOW() - INTERVAL '7 days')
    )
    ORDER BY agg.visibility_score DESC, agg.total_saves DESC
    LIMIT ${bSize};
  `;

  const domainList = candidateRows
    .map(r => normalizeCleanDomain(r.domain))
    .filter(Boolean);

  if (domainList.length === 0) {
    const stats = await getDatabaseMonetizationStats(sql);
    return {
      batch_size: 0,
      enriched: 0,
      results: [],
      stats,
      is_complete: stats.unchecked_domains === 0 || candidateRows.length < bSize
    };
  }

  const results = [];
  const chunks = chunkArray(domainList, conc);
  for (let idx = 0; idx < chunks.length; idx++) {
    const slice = chunks[idx];
    const chunkPromises = slice.map(async (dom) => {
      try {
        return await fetchAndCacheDomainAdNetwork(sql, dom, { forceRefresh, throwOnDbError: true });
      } catch (err) {
        if (err?.isDbError) {
          console.error(`[ad-network-service] Fatal DB error during batch enrichment of ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
          throw err;
        }
        return { domain: dom, current_ad_network: 'failed', ads_txt_status: 'failed' };
      }
    });
    const batchOutputs = await Promise.all(chunkPromises);
    results.push(...batchOutputs.filter(Boolean));
    if (idx + 1 < chunks.length && batchOutputs.some((r) => r && !r.cached)) {
      await sleep(randomJitterMs(250, 500));
    }
  }

  const stats = await getDatabaseMonetizationStats(sql);
  return {
    batch_size: domainList.length,
    enriched: results.length,
    results,
    stats,
    is_complete: stats.unchecked_domains === 0 || candidateRows.length < bSize
  };
}
