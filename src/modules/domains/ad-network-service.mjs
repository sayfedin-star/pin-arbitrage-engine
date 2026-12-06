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
  sqlFrag,
  execComposedSql,
  parseOptionalWorkspaceId
} from './rollup-workspace-scope.mjs';
import { buildWorkspaceExternalDomainsCteSql } from './enrichment-scope-sql.mjs';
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

function formatMonetizationStatsRow(r = {}) {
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
}

/**
 * Returns ad network distribution metrics (workspace-scoped when `workspaceId` is passed, else global).
 */
export async function getDatabaseMonetizationStats(sql, { workspaceId = null, throwOnError = false } = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  try {
    // [INVARIANT: FAST-MONETIZATION-STATS-ROLLUP] Query workspace rollup + shared domain_facts first
    const rollupRows = wid !== null
      ? await sql`
          SELECT
            COUNT(*)::int AS total_domains,
            COUNT(*) FILTER (WHERE df.ad_network IS NOT NULL AND df.ad_network <> 'unchecked')::int AS total_checked,
            COUNT(*) FILTER (WHERE df.ad_network = 'raptive')::int AS raptive_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'mediavine')::int AS mediavine_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'journey')::int AS journey_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'ezoic')::int AS ezoic_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'hbagency')::int AS hbagency_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'monumetric')::int AS monumetric_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'shemedia')::int AS shemedia_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'freestar')::int AS freestar_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'playwire')::int AS playwire_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'snigel')::int AS snigel_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'adsense')::int AS adsense_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'affiliate_only')::int AS affiliate_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'protected')::int AS protected_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'failed')::int AS failed_count,
            COUNT(*) FILTER (WHERE df.ad_switched_at IS NOT NULL)::int AS switched_count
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
            COUNT(*) FILTER (WHERE df.ad_network IS NOT NULL AND df.ad_network <> 'unchecked')::int AS total_checked,
            COUNT(*) FILTER (WHERE df.ad_network = 'raptive')::int AS raptive_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'mediavine')::int AS mediavine_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'journey')::int AS journey_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'ezoic')::int AS ezoic_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'hbagency')::int AS hbagency_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'monumetric')::int AS monumetric_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'shemedia')::int AS shemedia_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'freestar')::int AS freestar_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'playwire')::int AS playwire_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'snigel')::int AS snigel_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'adsense')::int AS adsense_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'affiliate_only')::int AS affiliate_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'protected')::int AS protected_count,
            COUNT(*) FILTER (WHERE df.ad_network = 'failed')::int AS failed_count,
            COUNT(*) FILTER (WHERE df.ad_switched_at IS NOT NULL)::int AS switched_count
          FROM distinct_rollup dr
          LEFT JOIN domain_facts df ON df.domain = dr.domain;
        `;

    const rollupStats = rollupRows?.[0];
    if (rollupStats && Number(rollupStats.total_domains) > 0) {
      return formatMonetizationStatsRow(rollupStats);
    }

    const scopeCte = buildWorkspaceExternalDomainsCteSql(wid);
    const selectTail = sqlFrag`
      SELECT
        COUNT(*)::int AS total_domains,
        COUNT(df.domain) FILTER (WHERE df.ad_network IS NOT NULL AND df.ad_network <> 'unchecked')::int AS total_checked,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'raptive')::int AS raptive_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'mediavine')::int AS mediavine_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'journey')::int AS journey_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'ezoic')::int AS ezoic_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'hbagency')::int AS hbagency_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'monumetric')::int AS monumetric_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'shemedia')::int AS shemedia_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'freestar')::int AS freestar_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'playwire')::int AS playwire_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'snigel')::int AS snigel_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'adsense')::int AS adsense_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'affiliate_only')::int AS affiliate_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'protected')::int AS protected_count,
        COUNT(df.domain) FILTER (WHERE df.ad_network = 'failed')::int AS failed_count,
        COUNT(df.domain) FILTER (WHERE df.ad_switched_at IS NOT NULL)::int AS switched_count
      FROM scoped_external_domains sed
      LEFT JOIN domain_facts df ON df.domain = sed.domain;
    `;
    const rows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);
    return formatMonetizationStatsRow(rows?.[0] || {});
  } catch (err) {
    if (throwOnError) throw err;
    return {
      ...formatMonetizationStatsRow({}),
      percent_complete: 0,
      error: redactSecrets(err?.message || 'Failed to load monetization stats')
    };
  }
}

/**
 * Automates background priority batch scanning for unchecked ads.txt domains
 * (workspace-scoped when `workspaceId` is passed, writing into shared `domain_facts`).
 */
export async function enrichNextUncheckedAdsBatch(sql, {
  workspaceId = null,
  batchSize = 15,
  concurrency = 2,
  forceRefresh = false,
  excludeDomains = []
} = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const bSize = Math.max(1, Math.min(Number(batchSize) || 15, 50));
  const conc = Math.max(1, Math.min(Number(concurrency) || 2, 4));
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
      (${forceRefresh} = TRUE AND (df.ads_checked_at IS NULL OR df.ads_checked_at < NOW() - INTERVAL '5 minutes'))
      OR df.domain IS NULL
      OR df.ad_network IS NULL
      OR df.ad_network = 'unchecked'
      OR (df.ad_network = 'failed' AND COALESCE(df.ads_checked_at, df.updated_at) < NOW() - INTERVAL '7 days')
    )
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC
    LIMIT ${bSize};
  `;
  const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);

  const domainList = candidateRows
    .map((r) => normalizeCleanDomain(r.domain))
    .filter(Boolean);

  if (domainList.length === 0) {
    const stats = await getDatabaseMonetizationStats(sql, { workspaceId: wid, throwOnError: true });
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

  const stats = await getDatabaseMonetizationStats(sql, { workspaceId: wid, throwOnError: true });
  return {
    batch_size: domainList.length,
    enriched: results.length,
    results,
    stats,
    is_complete: stats.unchecked_domains === 0 || candidateRows.length < bSize
  };
}
