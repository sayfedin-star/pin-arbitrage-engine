/**
 * src/modules/domains/enrichment-scope-sql.mjs
 *
 * Workspace-scoped external domain discovery CTE (`buildWorkspaceExternalDomainsCteSql`),
 * unified workspace pin-domain ownership queries, and `domain_facts` eligibility CTE
 * (`< 230 LOC`, scoped CTE helpers extracted to `./enrichment-due-sql.mjs`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sqlFrag } from '../../lib/sql-fragments.mjs';
import {
  runDomainCandidateBatch,
  runNextUncheckedDomainBatchCore
} from './enrichment-batch-runner.mjs';
import {
  domainFactsEligibleBatchCteSql,
  queryEligibleDomainFactsBatch,
  buildFolderExternalDomainsCteSql,
  buildRollupExternalDomainsCteSql,
  buildWsExternalDomainsCteSql,
  buildGlobalExternalDomainsCteSql
} from './enrichment-due-sql.mjs';

export { runDomainCandidateBatch };

export const DOMAIN_RETRY_COOLDOWN_MINUTES = 1440;
export const DOMAIN_RETRY_COOLDOWN_MS = DOMAIN_RETRY_COOLDOWN_MINUTES * 60 * 1000;

function withDomainShardMod(dueFrag, workerIndex = 0, workerTotal = 1) {
  const wTotal = Math.max(1, Number(workerTotal) || 1);
  if (wTotal <= 1) return dueFrag;
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  return sqlFrag`(${dueFrag}) AND (ABS(hashtext(sed.domain::text)::bigint) % ${wTotal}) = ${wIdx}`;
}

/**
 * Shared WHOIS due-eligibility WHERE fragment enforcing exponential backoff via `whois_retry_after`
 * with a unified 24-hour fallback on unchecked/failed rows (bypassed only when `forceRefresh` with 5m guard).
 */
export function buildWhoisDueWhereFrag({ forceRefresh = false, workerIndex = 0, workerTotal = 1 } = {}) {
  return withDomainShardMod(sqlFrag`(
    (${Boolean(forceRefresh)} = TRUE AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '5 minutes'))
    OR df.domain IS NULL
    OR (COALESCE(df.lookup_status, 'pending') NOT IN ('resolved', 'failed')
      AND df.age_days IS NULL AND df.domain_created_at IS NULL
      AND (df.whois_retry_after IS NULL OR df.whois_retry_after <= NOW())
      AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '24 hours'))
    OR (df.lookup_status = 'failed'
      AND df.age_days IS NULL AND df.domain_created_at IS NULL
      AND COALESCE(df.whois_retry_after, COALESCE(df.whois_checked_at, df.updated_at) + INTERVAL '24 hours') <= NOW())
  )`, workerIndex, workerTotal);
}

/**
 * Shared ads.txt due-eligibility WHERE fragment enforcing exponential backoff via `ads_retry_after`
 * with a unified 24-hour fallback on unchecked/failed/protected rows and a 14-day refresh cycle on resolved domains.
 */
export function buildAdsDueWhereFrag({ forceRefresh = false, workerIndex = 0, workerTotal = 1 } = {}) {
  return withDomainShardMod(sqlFrag`(
    (${Boolean(forceRefresh)} = TRUE AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '5 minutes'))
    OR df.domain IS NULL
    OR ((df.ad_network IS NULL OR df.ad_network = 'unchecked')
      AND (df.ads_retry_after IS NULL OR df.ads_retry_after <= NOW())
      AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '24 hours'))
    OR (df.ad_network IN ('failed', 'protected')
      AND COALESCE(df.ads_retry_after, COALESCE(df.ads_checked_at, df.updated_at) + INTERVAL '24 hours') <= NOW())
    OR (df.ad_network IS NOT NULL AND df.ad_network NOT IN ('unchecked', 'failed', 'protected')
      AND df.ads_checked_at IS NOT NULL AND df.ads_checked_at <= NOW() - INTERVAL '14 days')
  )`, workerIndex, workerTotal);
}

/**
 * Single batched membership query returning the Set of normalized candidate domains that
 * currently resolve to a 200 OK Domain Dossier in `workspaceId` (delegates to SSOT `queryEligibleDomainFactsBatch`).
 */
export async function queryDomainsWithDossierSet(sql, workspaceId, candidateDomains = []) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !sql || typeof sql !== 'function' || !Array.isArray(candidateDomains) || candidateDomains.length === 0) {
    return new Set();
  }
  return queryEligibleDomainFactsBatch(sql, candidateDomains, { workspaceId: wid });
}

/**
 * Builds a CTE named `scoped_external_domains (domain, visibility_score, total_saves)`
 * strictly isolated to `folderId` / `workspaceId` when provided, or global when `null`.
 * When `folderId === null && useRollupSource === true`, reads directly from fresh
 * `public.domain_intelligence_rollup` (eliminating the 6-table live pin scan in Stage 0).
 */
export function buildWorkspaceExternalDomainsCteSql(workspaceId = null, { folderId = null, useRollupSource = false } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  if (fid !== null) return buildFolderExternalDomainsCteSql(fid, wid);
  if (useRollupSource) return buildRollupExternalDomainsCteSql(wid);
  if (wid !== null) return buildWsExternalDomainsCteSql(wid);
  return buildGlobalExternalDomainsCteSql();
}

/**
 * Batched single-query workspace ownership check returning the Set of normalized external domains
 * owned by `workspaceId` across discovery-only admitted workspace pins, watchlist, & pinned domains
 * (delegates to SSOT `queryEligibleDomainFactsBatch`).
 */
export async function queryAllowedDomainsInWorkspace(sql, domains = [], workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !sql || typeof sql !== 'function' || !Array.isArray(domains) || domains.length === 0) {
    return new Set();
  }
  return queryEligibleDomainFactsBatch(sql, domains, { workspaceId: wid });
}

/**
 * Canonical index-driven `WITH ... eligible AS (...)` gate guarding shared `domain_facts` upserts
 * across `ad-network-fetcher.mjs` and `whois-resolver.mjs` (`GT-SP-01` + `S-05`).
 */
export function domainFactsEligibleCteSql(sql, cleanDomain, { workspaceId = null } = {}) {
  const cleanDom = normalizeExternalDomain(cleanDomain) || String(cleanDomain || '').trim().toLowerCase().replace(/^www\./, '');
  const batchCte = domainFactsEligibleBatchCteSql(sql, cleanDom ? [cleanDom] : [], { workspaceId });
  return sql`
    ${batchCte},
    eligible AS (
      SELECT 1 AS ok
      WHERE EXISTS (SELECT 1 FROM eligible_domains)
    )`;
}

export async function runNextUncheckedDomainBatch(sql, options = {}) {
  const wid = parseStrictPositiveInt(options?.workspaceId);
  const fid = parseStrictPositiveInt(options?.folderId);
  return runNextUncheckedDomainBatchCore(sql, buildWorkspaceExternalDomainsCteSql(wid, { folderId: fid }), options);
}
