/**
 * src/modules/domains/enrichment-scope-sql.mjs
 *
 * Workspace-scoped external domain discovery CTE (`buildWorkspaceExternalDomainsCteSql`),
 * unified workspace pin-domain ownership queries, and `domain_facts` eligibility CTE
 * (`< 230 LOC`, scoped CTE helpers extracted to `./enrichment-due-sql.mjs`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import {
  normalizeExternalDomain,
  canonicalExternalDomainSql,
  eligibleExternalDomainSql
} from '../../domain/pin-intelligence-domain.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { sqlFrag } from './rollup-workspace-scope.mjs';
import {
  runDomainCandidateBatch,
  runNextUncheckedDomainBatchCore
} from './enrichment-batch-runner.mjs';
import {
  buildWorkspaceAdmittedPinsCtesSql,
  buildWorkspaceOwnedExternalDomainsUnionSql
} from './workspace-domain-pins-sql.mjs';
import {
  buildUnrolledDomainPinExistsSql,
  buildFolderExternalDomainsCteSql,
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
 * Shared WHOIS due-eligibility WHERE fragment enforcing a unified 24-hour retry cooldown
 * on unchecked, failed, or privacy-shielded lookups (bypassed only when `forceRefresh` with 5m anti-abuse guard).
 */
export function buildWhoisDueWhereFrag({ forceRefresh = false, workerIndex = 0, workerTotal = 1 } = {}) {
  return withDomainShardMod(sqlFrag`(
    (${Boolean(forceRefresh)} = TRUE AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '5 minutes'))
    OR df.domain IS NULL
    OR (COALESCE(df.lookup_status, 'pending') NOT IN ('resolved', 'failed')
      AND COALESCE(df.age_status, 'unchecked') NOT IN ('resolved', 'failed')
      AND df.age_days IS NULL AND df.domain_created_at IS NULL
      AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '24 hours'))
    OR ((df.lookup_status = 'failed' OR df.age_status = 'failed')
      AND df.age_days IS NULL AND df.domain_created_at IS NULL
      AND COALESCE(df.whois_checked_at, df.updated_at) <= NOW() - INTERVAL '24 hours'
      AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '24 hours'))
  )`, workerIndex, workerTotal);
}

/**
 * Shared ads.txt due-eligibility WHERE fragment enforcing a unified 24-hour retry cooldown
 * on unchecked, failed, or WAF/HTML-shielded lookups and a 14-day refresh cycle on resolved domains.
 */
export function buildAdsDueWhereFrag({ forceRefresh = false, workerIndex = 0, workerTotal = 1 } = {}) {
  return withDomainShardMod(sqlFrag`(
    (${Boolean(forceRefresh)} = TRUE AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '5 minutes'))
    OR df.domain IS NULL
    OR ((df.ad_network IS NULL OR df.ad_network = 'unchecked')
      AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '24 hours'))
    OR (df.ad_network IN ('failed', 'protected')
      AND COALESCE(df.ads_checked_at, df.updated_at) <= NOW() - INTERVAL '24 hours'
      AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '24 hours'))
    OR (df.ad_network IS NOT NULL AND df.ad_network NOT IN ('unchecked', 'failed', 'protected')
      AND df.ads_checked_at IS NOT NULL AND df.ads_checked_at <= NOW() - INTERVAL '14 days')
  )`, workerIndex, workerTotal);
}

/**
 * Single batched membership query returning the Set of normalized candidate domains that
 * currently resolve to a 200 OK Domain Dossier in `workspaceId`.
 */
export async function queryDomainsWithDossierSet(sql, workspaceId, candidateDomains = []) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !sql || typeof sql !== 'function' || !Array.isArray(candidateDomains) || candidateDomains.length === 0) {
    return new Set();
  }
  const normalized = Array.from(new Set(
    candidateDomains
      .map((raw) => normalizeExternalDomain(raw))
      .filter((d) => d && d.includes('.'))
  ));
  if (normalized.length === 0) return new Set();

  const eligibleCandSql = eligibleExternalDomainSql(sql, 'd');
  const unrolledExistsSql = buildUnrolledDomainPinExistsSql(sql, wid);
  const rows = await sql`
    WITH candidates AS MATERIALIZED (
      SELECT DISTINCT d AS domain FROM UNNEST(${normalized}::text[]) AS t(d) WHERE d <> 'uploaded by user' AND ${eligibleCandSql}
    ),
    rollup_and_direct AS MATERIALIZED (
      SELECT c.domain
      FROM candidates c
      JOIN domain_intelligence_rollup r
        ON r.workspace_id = ${wid} AND r.domain = c.domain AND r.domain <> 'uploaded by user'
      UNION
      SELECT c.domain
      FROM candidates c
      JOIN folder_pinned_domains fpd
        ON fpd.workspace_id = ${wid} AND fpd.domain = c.domain
      UNION
      SELECT c.domain
      FROM candidates c
      JOIN workspace_watchlist ww
        ON ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key = c.domain
    ),
    unrolled AS MATERIALIZED (
      SELECT c.domain
      FROM candidates c
      WHERE NOT EXISTS (SELECT 1 FROM rollup_and_direct rd WHERE rd.domain = c.domain)
    ),
    owned AS (
      SELECT domain FROM rollup_and_direct
      UNION
      SELECT u.domain FROM unrolled u WHERE ${unrolledExistsSql}
    )
    SELECT c.domain
    FROM candidates c
    JOIN owned o ON o.domain = c.domain;`;
  const result = new Set();
  for (const r of (rows || [])) {
    const dom = normalizeExternalDomain(r?.domain);
    if (dom) result.add(dom);
  }
  return result;
}

/**
 * Builds a CTE named `scoped_external_domains (domain, visibility_score, total_saves)`
 * strictly isolated to `folderId` / `workspaceId` when provided, or global when `null`.
 */
export function buildWorkspaceExternalDomainsCteSql(workspaceId = null, { folderId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const fid = parseStrictPositiveInt(folderId);
  if (fid !== null) return buildFolderExternalDomainsCteSql(fid, wid);
  if (wid !== null) return buildWsExternalDomainsCteSql(wid);
  return buildGlobalExternalDomainsCteSql();
}

/**
 * Batched single-query workspace ownership check returning the Set of normalized external domains
 * owned by `workspaceId` across discovery-only admitted workspace pins, watchlist, & pinned domains.
 */
export async function queryAllowedDomainsInWorkspace(sql, domains = [], workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !sql || typeof sql !== 'function' || !Array.isArray(domains) || domains.length === 0) {
    return new Set();
  }
  const uniqueDomains = [...new Set(domains.map((d) => normalizeExternalDomain(d)).filter(Boolean))];
  if (uniqueDomains.length === 0) return new Set();
  const eligibleReqSql = eligibleExternalDomainSql(sql, 'd');
  const unrolledExistsSql = buildUnrolledDomainPinExistsSql(sql, wid);
  const rows = await sql`
    WITH requested AS MATERIALIZED (
      SELECT DISTINCT d AS domain FROM UNNEST(${uniqueDomains}::text[]) AS t(d) WHERE d <> 'uploaded by user' AND ${eligibleReqSql}
    ),
    rollup_and_direct AS MATERIALIZED (
      SELECT req.domain
      FROM requested req
      JOIN domain_intelligence_rollup r
        ON r.workspace_id = ${wid} AND r.domain = req.domain AND r.domain <> 'uploaded by user'
      UNION
      SELECT req.domain
      FROM requested req
      JOIN folder_pinned_domains fpd
        ON fpd.workspace_id = ${wid} AND fpd.domain = req.domain
      UNION
      SELECT req.domain
      FROM requested req
      JOIN workspace_watchlist ww
        ON ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key = req.domain
    ),
    unrolled AS MATERIALIZED (
      SELECT req.domain
      FROM requested req
      WHERE NOT EXISTS (SELECT 1 FROM rollup_and_direct rd WHERE rd.domain = req.domain)
    ),
    owned AS (
      SELECT domain FROM rollup_and_direct
      UNION
      SELECT u.domain FROM unrolled u WHERE ${unrolledExistsSql}
    )
    SELECT r.domain FROM requested r JOIN owned o ON o.domain = r.domain;`;
  const allowed = new Set();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const clean = normalizeExternalDomain(r?.domain);
    if (clean) allowed.add(clean);
  }
  return allowed;
}

/**
 * Canonical `WITH ... eligible AS (...)` gate guarding shared `domain_facts` upserts
 * across `ad-network-fetcher.mjs` and `whois-resolver.mjs`.
 */
export function domainFactsEligibleCteSql(sql, cleanDomain, { workspaceId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (wid !== null) {
    const normalizedCandidates = cleanDomain ? [String(cleanDomain).trim().toLowerCase()] : [];
    const eligibleCandSql = eligibleExternalDomainSql(sql, 'd');
    return sql`
      WITH candidates AS (
        SELECT DISTINCT d AS domain FROM UNNEST(${normalizedCandidates}::text[]) AS t(d) WHERE d <> 'uploaded by user' AND ${eligibleCandSql}
      ),
      ${buildWorkspaceAdmittedPinsCtesSql(sql, wid)},
      owned AS (
        SELECT dir.domain
        FROM domain_intelligence_rollup dir
        WHERE dir.workspace_id = ${wid}
          AND dir.domain = ${normalizedCandidates[0] || ''}
          AND dir.domain <> 'uploaded by user'
        UNION
        ${buildWorkspaceOwnedExternalDomainsUnionSql(sql, wid)}
      ),
      eligible AS (
        SELECT 1 AS ok
        WHERE EXISTS (
          SELECT 1 FROM candidates c JOIN owned o ON o.domain = c.domain
        )
      )`;
  }
  const wwwDomain = `www.${cleanDomain}`;
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const canonWwSql = canonicalExternalDomainSql(sql, 'ww.entity_key');
  const canonFpdSql = canonicalExternalDomainSql(sql, 'fpd.domain');
  const canonUmpSql = canonicalExternalDomainSql(sql, 'ump.clean_domain');
  return sql`
    WITH eligible AS (
      SELECT 1 AS ok
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.clean_domain IN (${cleanDomain}, ${wwwDomain}) AND ${livePinSql} AND ump.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM domain_facts WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM folder_pinned_domains fpd WHERE fpd.domain IS NOT NULL AND ${canonFpdSql} = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL AND ${canonWwSql} = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ${livePinSql} AND ump.deleted_at IS NULL AND ${canonUmpSql} = ${cleanDomain})
    )`;
}

export async function runNextUncheckedDomainBatch(sql, options = {}) {
  const wid = parseStrictPositiveInt(options?.workspaceId);
  const fid = parseStrictPositiveInt(options?.folderId);
  return runNextUncheckedDomainBatchCore(sql, buildWorkspaceExternalDomainsCteSql(wid, { folderId: fid }), options);
}
