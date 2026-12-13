/**
 * src/modules/domains/enrichment-scope-sql.mjs
 *
 * Workspace-scoped external domain discovery CTE (`buildWorkspaceExternalDomainsCteSql`),
 * unified 6-branch workspace pin-domain ownership predicate, and `domain_facts` eligibility CTE
 * (`< 280 LOC`, batch runners extracted to `./enrichment-batch-runner.mjs`).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import {
  LIVE_MASTER_PIN_PREDICATE_SQL,
  liveMasterPinPredicateSql
} from '../../lib/live-pin-sql.mjs';
import {
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql,
  canonicalExternalDomainSql,
  eligibleExternalDomainSql
} from './domain-constants.mjs';
import {
  sqlFrag,
  buildNotDismissedInFolderFrag
} from './rollup-workspace-scope.mjs';
import {
  runDomainCandidateBatch,
  runNextUncheckedDomainBatchCore
} from './enrichment-batch-runner.mjs';
import {
  buildWorkspaceAdmittedPinsCtesSql,
  buildWorkspaceOwnedExternalDomainsUnionSql
} from './workspace-domain-pins-sql.mjs';

export { runDomainCandidateBatch };

export const DOMAIN_RETRY_COOLDOWN_MINUTES = 1440;
export const DOMAIN_RETRY_COOLDOWN_MS = DOMAIN_RETRY_COOLDOWN_MINUTES * 60 * 1000;

const LIVE_UMP_FRAG = sqlFrag([LIVE_MASTER_PIN_PREDICATE_SQL('ump')]);
const UMP_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ump.clean_domain')]);
const FPD_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('fpd.domain')]);
const WW_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ww.entity_key')]);
const FAST_UMP_DOMAIN_FRAG = sqlFrag`CASE WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND LEFT(ump.clean_domain, 4) <> 'www.' AND ump.clean_domain ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN ump.clean_domain::text ELSE ${UMP_CANON_DOMAIN_FRAG} END`;
const FAST_FPD_DOMAIN_FRAG = sqlFrag`CASE WHEN fpd.domain IS NOT NULL AND fpd.domain <> '' AND LEFT(fpd.domain, 4) <> 'www.' AND fpd.domain ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN fpd.domain::text ELSE ${FPD_CANON_DOMAIN_FRAG} END`;
const FAST_WW_DOMAIN_FRAG = sqlFrag`CASE WHEN ww.entity_key IS NOT NULL AND ww.entity_key <> '' AND LEFT(ww.entity_key, 4) <> 'www.' AND ww.entity_key ~ '^[a-z0-9][a-z0-9.-]*[a-z0-9]$' THEN ww.entity_key::text ELSE ${WW_CANON_DOMAIN_FRAG} END`;
const ELIGIBLE_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('domain')]);

/**
 * Shared WHOIS due-eligibility WHERE fragment enforcing a unified 24-hour retry cooldown
 * on unchecked, failed, or privacy-shielded lookups (bypassed only when `forceRefresh` with 5m anti-abuse guard).
 */
export function buildWhoisDueWhereFrag({ forceRefresh = false, workerIndex = 0, workerTotal = 1 } = {}) {
  const wTotal = Math.max(1, Number(workerTotal) || 1);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const dueFrag = sqlFrag`
    (
      (${Boolean(forceRefresh)} = TRUE AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '5 minutes'))
      OR df.domain IS NULL
      OR (
        COALESCE(df.lookup_status, 'pending') NOT IN ('resolved', 'failed')
        AND COALESCE(df.age_status, 'unchecked') NOT IN ('resolved', 'failed')
        AND df.age_days IS NULL
        AND df.domain_created_at IS NULL
        AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '24 hours')
      )
      OR (
        (df.lookup_status = 'failed' OR df.age_status = 'failed')
        AND df.age_days IS NULL
        AND df.domain_created_at IS NULL
        AND COALESCE(df.whois_checked_at, df.updated_at) <= NOW() - INTERVAL '24 hours'
        AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '24 hours')
      )
    )
  `;
  if (wTotal <= 1) return dueFrag;
  return sqlFrag`(${dueFrag}) AND (ABS(hashtext(sed.domain::text)::bigint) % ${wTotal}) = ${wIdx}`;
}

/**
 * Shared ads.txt due-eligibility WHERE fragment enforcing a unified 24-hour retry cooldown
 * on unchecked, failed, or WAF/HTML-shielded lookups and a 14-day refresh cycle on resolved domains.
 */
export function buildAdsDueWhereFrag({ forceRefresh = false, workerIndex = 0, workerTotal = 1 } = {}) {
  const wTotal = Math.max(1, Number(workerTotal) || 1);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const dueFrag = sqlFrag`
    (
      (${Boolean(forceRefresh)} = TRUE AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '5 minutes'))
      OR df.domain IS NULL
      OR (
        (df.ad_network IS NULL OR df.ad_network = 'unchecked')
        AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '24 hours')
      )
      OR (
        df.ad_network IN ('failed', 'protected')
        AND COALESCE(df.ads_checked_at, df.updated_at) <= NOW() - INTERVAL '24 hours'
        AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '24 hours')
      )
      OR (
        df.ad_network IS NOT NULL
        AND df.ad_network NOT IN ('unchecked', 'failed', 'protected')
        AND df.ads_checked_at IS NOT NULL
        AND df.ads_checked_at <= NOW() - INTERVAL '14 days'
      )
    )
  `;
  if (wTotal <= 1) return dueFrag;
  return sqlFrag`(${dueFrag}) AND (ABS(hashtext(sed.domain::text)::bigint) % ${wTotal}) = ${wIdx}`;
}

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

function buildUnrolledDomainPinExistsSql(sql, wid) {
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump', { hasVelocityColumn: true });
  const canonFpdSql = canonicalExternalDomainSql(sql, 'fpd.domain');
  const canonWwSql = canonicalExternalDomainSql(sql, 'ww.entity_key');
  return sql`
    EXISTS (
      SELECT 1 FROM folder_pinned_domains fpd
      WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL AND (${canonFpdSql}) = u.domain
    )
    OR EXISTS (
      SELECT 1 FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL AND (${canonWwSql}) = u.domain
    )
    OR EXISTS (
      SELECT 1
      FROM universal_master_pins ump
      WHERE ump.clean_domain IN (u.domain, 'www.' || u.domain)
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND COALESCE(ump.is_repin, FALSE) = FALSE
        AND COALESCE(ump.is_linkless, FALSE) = FALSE
        AND ${livePinSql}
        AND (
          EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ump.pin_id AND ctp.workspace_id = ${wid} AND ctp.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp
            WHERE ksp.pin_id = ump.pin_id AND ksp.workspace_id = ${wid}
              AND (
                EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
                OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id)
              )
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          )
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            WHERE wctp.pin_id = ump.pin_id AND wctp.workspace_id = ${wid} AND wctp.is_active = TRUE
              AND (
                EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.workspace_id = ${wid} AND fci.competitor_id = wctp.competitor_id AND fci.is_active = TRUE)
                OR EXISTS (
                  SELECT 1 FROM workspace_watchlist ww_c
                  JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_c.entity_key)
                  WHERE ww_c.workspace_id = ${wid} AND ww_c.entity_type = 'creator' AND cp.id = wctp.competitor_id
                )
              )
          )
        )
    )`;
}

/**
 * Single batched membership query returning the Set of normalized candidate domains that
 * currently resolve to a 200 OK Domain Dossier in `workspaceId`.
 * Primary path: pure Index-Only lookup against `domain_intelligence_rollup (workspace_id, domain)`
 * unioned with `folder_pinned_domains` and `workspace_watchlist (entity_type = 'domain')`.
 * Fallback path: indexed `idx_ump_clean_domain` pin-level probes ONLY for unrolled candidates (<4ms, 0 JIT).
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
  if (fid !== null) {
    const wnpNotDismissed = buildNotDismissedInFolderFrag(fid, 'wnp');
    return sqlFrag`
      WITH folder_pin_universe AS MATERIALIZED (
        SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
        FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.is_active = TRUE AND (${wid}::int IS NULL OR (kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid}))
          AND (NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip0 WHERE kip0.workspace_id = ksp.workspace_id)
            OR NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id))
        UNION ALL SELECT ctp.pin_id, 1::bigint AS vis FROM campaign_tracked_pins ctp WHERE ctp.folder_id = ${fid} AND ctp.is_active = TRUE AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
        UNION ALL SELECT wnp.pin_id, 1::bigint AS vis FROM workspace_newborn_pins wnp WHERE wnp.folder_id = ${fid} AND wnp.stage <> 'discarded' AND ${wnpNotDismissed} AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        UNION ALL SELECT wctp.pin_id, 1::bigint AS vis FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
          WHERE wctp.source_folder_id = ${fid} AND wctp.is_active = TRUE AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid}) AND ${WCTP_WATCHLIST_GUARD_FRAG}
        UNION ALL SELECT ww.entity_key AS pin_id, 1::bigint AS vis FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.added_from_folder_id = ${fid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND (${wid}::int IS NULL OR ww.workspace_id = ${wid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      folder_all_domains AS (
        SELECT (${FAST_UMP_DOMAIN_FRAG}) AS domain, SUM(fpu.vis)::bigint AS visibility_score, SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
        FROM folder_pin_universe fpu JOIN universal_master_pins ump ON ump.pin_id = fpu.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${LIVE_UMP_FRAG} AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' GROUP BY 1
        UNION ALL SELECT (${FAST_FPD_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM folder_pinned_domains fpd
          WHERE fpd.folder_id = ${fid} AND (${wid}::int IS NULL OR fpd.workspace_id = ${wid}) AND fpd.domain IS NOT NULL
        UNION ALL SELECT (${FAST_WW_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.added_from_folder_id = ${fid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL AND (${wid}::int IS NULL OR ww.workspace_id = ${wid}) AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      scoped_external_domains AS MATERIALIZED (
        SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
        FROM folder_all_domains WHERE ${ELIGIBLE_DOMAIN_FRAG} GROUP BY domain
      )`;
  }
  if (wid !== null) {
    return sqlFrag`
      WITH ws_pin_universe AS MATERIALIZED (
        SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid}
          AND (EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id AND wk.is_active = TRUE)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid} AND kfi.is_active = TRUE))
          AND (NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip0 WHERE kip0.workspace_id = ${wid})
            OR NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id))
        UNION ALL SELECT ctp.pin_id, 1::bigint AS vis FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        UNION ALL SELECT wnp.pin_id, 1::bigint AS vis FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
        UNION ALL SELECT wctp.pin_id, 1::bigint AS vis FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
          WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND ${WCTP_WATCHLIST_GUARD_FRAG}
        UNION ALL SELECT ww.entity_key AS pin_id, 1::bigint AS vis FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      ws_pin_domains AS MATERIALIZED (
        SELECT (${FAST_UMP_DOMAIN_FRAG}) AS domain, SUM(wpu.vis)::bigint AS visibility_score, SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
        FROM ws_pin_universe wpu JOIN universal_master_pins ump ON ump.pin_id = wpu.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${LIVE_UMP_FRAG} AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' GROUP BY 1
      ),
      ws_all_domains AS (
        SELECT domain, visibility_score, total_saves FROM ws_pin_domains
        UNION ALL SELECT (${FAST_FPD_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM folder_pinned_domains fpd WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL
        UNION ALL SELECT (${FAST_WW_DOMAIN_FRAG}) AS domain, 1::bigint, 0::bigint FROM workspace_watchlist ww LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      scoped_external_domains AS MATERIALIZED (
        SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
        FROM ws_all_domains WHERE ${ELIGIBLE_DOMAIN_FRAG} GROUP BY domain
      )`;
  }

  return sqlFrag`
    WITH global_pin_vis AS (
      SELECT ksp.pin_id,
             MAX(GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50)))::bigint AS pin_visibility
      FROM keyword_serp_positions ksp
      GROUP BY ksp.pin_id
    ),
    global_candidates AS (
      SELECT ${UMP_CANON_DOMAIN_FRAG} AS domain,
             SUM(COALESCE(gpv.pin_visibility, 1))::bigint AS visibility_score,
             SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN global_pin_vis gpv ON gpv.pin_id = ump.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ${LIVE_UMP_FRAG} AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND (
          EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
            WHERE wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE AND ${WCTP_WATCHLIST_GUARD_FRAG}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
            WHERE ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id AND ww.is_paused = FALSE
              AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
          )
        )
      GROUP BY 1
      UNION ALL
      SELECT ${FPD_CANON_DOMAIN_FRAG} AS domain, 1::bigint, 0::bigint
      FROM folder_pinned_domains fpd WHERE fpd.domain IS NOT NULL
      UNION ALL
      SELECT ${WW_CANON_DOMAIN_FRAG} AS domain, 1::bigint, 0::bigint
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    scoped_external_domains AS (
      SELECT domain, SUM(visibility_score)::bigint AS visibility_score, SUM(total_saves)::bigint AS total_saves
      FROM global_candidates
      WHERE ${ELIGIBLE_DOMAIN_FRAG}
      GROUP BY domain
    )`;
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
      WHERE EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.clean_domain IN (${cleanDomain}, ${wwwDomain}) AND COALESCE(ump.is_repin, FALSE) = FALSE AND ${livePinSql})
      OR EXISTS (SELECT 1 FROM domain_facts WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM folder_pinned_domains fpd WHERE fpd.domain IS NOT NULL AND ${canonFpdSql} = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL AND ${canonWwSql} = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM universal_master_pins ump WHERE ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND COALESCE(ump.is_repin, FALSE) = FALSE AND ${livePinSql} AND ${canonUmpSql} = ${cleanDomain})
    )`;
}

export async function runNextUncheckedDomainBatch(sql, options = {}) {
  const wid = parseStrictPositiveInt(options?.workspaceId);
  const fid = parseStrictPositiveInt(options?.folderId);
  return runNextUncheckedDomainBatchCore(sql, buildWorkspaceExternalDomainsCteSql(wid, { folderId: fid }), options);
}
