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
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { sqlFrag } from './rollup-workspace-scope.mjs';
import {
  runDomainCandidateBatch,
  runNextUncheckedDomainBatchCore
} from './enrichment-batch-runner.mjs';

export { runDomainCandidateBatch };

export const DOMAIN_RETRY_COOLDOWN_MINUTES = 60;
export const DOMAIN_RETRY_COOLDOWN_MS = DOMAIN_RETRY_COOLDOWN_MINUTES * 60 * 1000;

/**
 * Shared WHOIS due-eligibility WHERE fragment enforcing an exact 60-minute retry cooldown
 * on recently checked, failed, or privacy-shielded lookups (bypassed only when `forceRefresh`).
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
        AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '60 minutes')
      )
      OR (
        (df.lookup_status = 'failed' OR df.age_status = 'failed')
        AND df.age_days IS NULL
        AND COALESCE(df.whois_checked_at, df.updated_at) <= NOW() - INTERVAL '30 days'
        AND (df.whois_checked_at IS NULL OR df.whois_checked_at <= NOW() - INTERVAL '60 minutes')
      )
    )
  `;
  if (wTotal <= 1) return dueFrag;
  return sqlFrag`(${dueFrag}) AND (ABS(hashtext(sed.domain::text)::bigint) % ${wTotal}) = ${wIdx}`;
}

/**
 * Shared ads.txt due-eligibility WHERE fragment enforcing an exact 60-minute retry cooldown
 * on recently checked, failed, unchecked, or Cloudflare/bot-protected lookups.
 */
export function buildAdsDueWhereFrag({ forceRefresh = false, retryFailedDays = 7, workerIndex = 0, workerTotal = 1 } = {}) {
  const wTotal = Math.max(1, Number(workerTotal) || 1);
  const wIdx = Math.max(0, Math.min(wTotal - 1, Number(workerIndex) || 0));
  const failedDays = Math.max(1, Math.min(60, Number(retryFailedDays) || 7));
  const dueFrag = sqlFrag`
    (
      (${Boolean(forceRefresh)} = TRUE AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '5 minutes'))
      OR df.domain IS NULL
      OR (
        (df.ad_network IS NULL OR df.ad_network = 'unchecked')
        AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '60 minutes')
      )
      OR (
        df.ad_network = 'failed'
        AND COALESCE(df.ads_checked_at, df.updated_at) <= NOW() - make_interval(days => ${failedDays})
        AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '60 minutes')
      )
      OR (
        df.ad_network = 'protected'
        AND COALESCE(df.ads_checked_at, df.updated_at) <= NOW() - INTERVAL '14 days'
        AND (df.ads_checked_at IS NULL OR df.ads_checked_at <= NOW() - INTERVAL '60 minutes')
      )
    )
  `;
  if (wTotal <= 1) return dueFrag;
  return sqlFrag`(${dueFrag}) AND (ABS(hashtext(sed.domain::text)::bigint) % ${wTotal}) = ${wIdx}`;
}

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

/**
 * Shared 5-branch discovery-only workspace pin-domain ownership predicate over `ump.pin_id`.
 * Purges `competitor_board_pins` (creator full_sweep catalogs) so Domain Intelligence reflects
 * strictly workspace-discovered / tracked pins.
 */
function workspacePinDomainExistsSql(sql, wid) {
  return sql`
    (
      EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${wid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = ump.pin_id)
      OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
      OR EXISTS (
        SELECT 1 FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ump.pin_id
          AND (
            EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid})
            OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
          )
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
      )
      OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
      OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE)
    )
  `;
}

/**
 * Single batched membership query returning the Set of normalized candidate domains that
 * currently resolve to a 200 OK Domain Dossier in `workspaceId` (discovery-only pins OR
 * explicit `workspace_watchlist(entity_type='domain')` OR `folder_pinned_domains`).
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

  const pinPredicate = workspacePinDomainExistsSql(sql, wid);
  const rows = await sql`
    WITH candidates AS (
      SELECT DISTINCT d AS domain
      FROM unnest(${normalized}::text[]) AS t(d)
      WHERE d IS NOT NULL AND d <> ''
        AND NOT (d ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
    )
    SELECT c.domain
    FROM candidates c
    WHERE EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid}
          AND ww.entity_type = 'domain'
          AND ww.entity_key IS NOT NULL
          AND LOWER(TRIM(ww.entity_key)) IN (c.domain, 'www.' || c.domain)
      )
      OR EXISTS (
        SELECT 1 FROM folder_pinned_domains fpd
        JOIN keyword_folders kf ON kf.id = fpd.folder_id
        WHERE kf.workspace_id = ${wid}
          AND fpd.domain IS NOT NULL
          AND LOWER(TRIM(fpd.domain)) IN (c.domain, 'www.' || c.domain)
      )
      OR EXISTS (
        SELECT 1 FROM universal_master_pins ump
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE
          AND ump.clean_domain IN (c.domain, 'www.' || c.domain)
          AND ${pinPredicate}
      );
  `;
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
    return sqlFrag`
      WITH folder_pin_universe AS (
        SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid}
          AND (${wid}::int IS NULL OR (kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid}))
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        UNION ALL
        SELECT ctp.pin_id, 1::bigint AS vis FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${fid} AND ctp.is_active = TRUE AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
        UNION ALL
        SELECT wnp.pin_id, 1::bigint AS vis FROM workspace_newborn_pins wnp
        WHERE wnp.folder_id = ${fid} AND wnp.stage <> 'discarded' AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        UNION ALL
        SELECT wctp.pin_id, 1::bigint AS vis
        FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE wctp.source_folder_id = ${fid} AND wctp.is_active = TRUE AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid}) AND ${WCTP_WATCHLIST_GUARD_FRAG}
        UNION ALL
        SELECT ww.entity_key AS pin_id, 1::bigint AS vis
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.added_from_folder_id = ${fid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
          AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      folder_all_domains AS (
        SELECT REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
               SUM(fpu.vis)::bigint AS visibility_score, SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
        FROM folder_pin_universe fpu
        JOIN universal_master_pins ump ON ump.pin_id = fpu.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        GROUP BY 1
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain, 1::bigint, 0::bigint
        FROM folder_pinned_domains fpd
        WHERE fpd.folder_id = ${fid} AND (${wid}::int IS NULL OR fpd.workspace_id = ${wid}) AND fpd.domain IS NOT NULL
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain, 1::bigint, 0::bigint
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.added_from_folder_id = ${fid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL
          AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      scoped_external_domains AS (
        SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
        FROM folder_all_domains
        WHERE domain IS NOT NULL AND domain <> '' AND domain <> 'uploaded by user'
          AND domain LIKE '%.%' AND domain NOT LIKE '% %' AND LENGTH(domain) >= 4
          AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        GROUP BY domain
      )
    `;
  }
  if (wid !== null) {
    return sqlFrag`
      WITH ws_pin_universe AS (
        SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid}
          AND (
            EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
            OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid})
          )
          AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
        UNION ALL
        SELECT ctp.pin_id, 1::bigint AS vis FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        UNION ALL
        SELECT wnp.pin_id, 1::bigint AS vis FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
        UNION ALL
        SELECT wctp.pin_id, 1::bigint AS vis
        FROM workspace_creator_tracked_pins wctp JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE wctp.workspace_id = ${wid} AND wctp.is_active = TRUE AND ${WCTP_WATCHLIST_GUARD_FRAG}
        UNION ALL
        SELECT ww.entity_key AS pin_id, 1::bigint AS vis
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.is_paused = FALSE
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      ws_pin_domains AS (
        SELECT REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
               SUM(wpu.vis)::bigint AS visibility_score, SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
        FROM ws_pin_universe wpu
        JOIN universal_master_pins ump ON ump.pin_id = wpu.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        GROUP BY 1
      ),
      ws_all_domains AS (
        SELECT domain, visibility_score, total_saves FROM ws_pin_domains
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain, 1::bigint, 0::bigint
        FROM folder_pinned_domains fpd WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain, 1::bigint, 0::bigint
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      scoped_external_domains AS (
        SELECT domain, MAX(visibility_score)::bigint AS visibility_score, MAX(total_saves)::bigint AS total_saves
        FROM ws_all_domains
        WHERE domain IS NOT NULL AND domain <> '' AND domain <> 'uploaded by user'
          AND domain LIKE '%.%' AND domain NOT LIKE '% %' AND LENGTH(domain) >= 4
          AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        GROUP BY domain
      )
    `;
  }

  return sqlFrag`
    WITH global_pin_vis AS (
      SELECT ksp.pin_id,
             MAX(GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50)))::bigint AS pin_visibility
      FROM keyword_serp_positions ksp
      GROUP BY ksp.pin_id
    ),
    global_candidates AS (
      SELECT REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
             SUM(COALESCE(gpv.pin_visibility, 1))::bigint AS visibility_score,
             SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN global_pin_vis gpv ON gpv.pin_id = ump.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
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
      SELECT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain, 1::bigint, 0::bigint
      FROM folder_pinned_domains fpd WHERE fpd.domain IS NOT NULL
      UNION ALL
      SELECT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain, 1::bigint, 0::bigint
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'domain' AND ww.is_paused = FALSE AND ww.entity_key IS NOT NULL
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    scoped_external_domains AS (
      SELECT domain, SUM(visibility_score)::bigint AS visibility_score, SUM(total_saves)::bigint AS total_saves
      FROM global_candidates
      WHERE domain IS NOT NULL AND domain <> '' AND domain <> 'uploaded by user'
        AND domain LIKE '%.%' AND domain NOT LIKE '% %' AND LENGTH(domain) >= 4
        AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      GROUP BY domain
    )
  `;
}

/**
 * Batched single-query workspace ownership check returning the Set of normalized external domains
 * owned by `workspaceId` across all 8 canonical V6 surfaces (fail-closed on invalid/missing wid).
 */
export async function queryAllowedDomainsInWorkspace(sql, domains = [], workspaceId) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (!wid || !sql || typeof sql !== 'function' || !Array.isArray(domains) || domains.length === 0) {
    return new Set();
  }
  const uniqueDomains = [...new Set(domains.map((d) => normalizeExternalDomain(d)).filter(Boolean))];
  if (uniqueDomains.length === 0) return new Set();
  const candidateVariants = uniqueDomains.flatMap((d) => [d, `www.${d}`]);
  const rows = await sql`
    WITH requested AS (SELECT UNNEST(${uniqueDomains}::text[]) AS domain),
    owned AS (
      SELECT DISTINCT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain'
        AND ww.entity_key IS NOT NULL AND LOWER(TRIM(ww.entity_key)) = ANY(${candidateVariants}::text[])
      UNION
      SELECT DISTINCT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain
      FROM folder_pinned_domains fpd JOIN keyword_folders kf ON kf.id = fpd.folder_id
      WHERE kf.workspace_id = ${wid} AND fpd.domain IS NOT NULL AND LOWER(TRIM(fpd.domain)) = ANY(${candidateVariants}::text[])
      UNION
      SELECT DISTINCT REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain
      FROM universal_master_pins ump
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${candidateVariants}::text[])
        AND ${workspacePinDomainExistsSql(sql, wid)}
    )
    SELECT r.domain FROM requested r JOIN owned o ON o.domain = r.domain;
  `;
  const allowed = new Set();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const clean = normalizeExternalDomain(r?.domain);
    if (clean) allowed.add(clean);
  }
  return allowed;
}

/**
 * Canonical `WITH eligible AS (...)` gate guarding shared `domain_facts` upserts
 * across `ad-network-fetcher.mjs` and `whois-resolver.mjs`.
 */
export function domainFactsEligibleCteSql(sql, cleanDomain, { workspaceId = null } = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (wid !== null) {
    const wwwDomain = `www.${cleanDomain}`;
    return sql`
      WITH eligible AS (
        SELECT 1 AS ok
        WHERE EXISTS (
          SELECT 1 FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain'
            AND ww.entity_key IS NOT NULL AND LOWER(TRIM(ww.entity_key)) IN (${cleanDomain}, ${wwwDomain})
        )
        OR EXISTS (
          SELECT 1 FROM folder_pinned_domains fpd JOIN keyword_folders kf ON kf.id = fpd.folder_id
          WHERE kf.workspace_id = ${wid} AND fpd.domain IS NOT NULL AND LOWER(TRIM(fpd.domain)) IN (${cleanDomain}, ${wwwDomain})
        )
        OR EXISTS (
          SELECT 1 FROM universal_master_pins ump
          WHERE COALESCE(ump.is_repin, FALSE) = FALSE
            AND ump.clean_domain IN (${cleanDomain}, ${wwwDomain})
            AND ${workspacePinDomainExistsSql(sql, wid)}
        )
      )
    `;
  }

  return sql`
    WITH eligible AS (
      SELECT 1 AS ok
      WHERE EXISTS (SELECT 1 FROM universal_master_pins WHERE clean_domain = ${cleanDomain} AND COALESCE(is_repin, FALSE) = FALSE)
      OR EXISTS (SELECT 1 FROM domain_facts WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM folder_pinned_domains WHERE domain = ${cleanDomain})
      OR EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.entity_type = 'domain' AND REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') = ${cleanDomain}
      )
    )
  `;
}

export async function runNextUncheckedDomainBatch(sql, options = {}) {
  const wid = parseStrictPositiveInt(options?.workspaceId);
  const fid = parseStrictPositiveInt(options?.folderId);
  return runNextUncheckedDomainBatchCore(sql, buildWorkspaceExternalDomainsCteSql(wid, { folderId: fid }), options);
}
