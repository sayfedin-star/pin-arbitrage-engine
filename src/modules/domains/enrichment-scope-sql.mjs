/**
 * src/modules/domains/enrichment-scope-sql.mjs
 *
 * Workspace-scoped external domain discovery CTE (`buildWorkspaceExternalDomainsCteSql`)
 * shared by WHOIS enrichment (`whois-age-service.mjs`), ads.txt enrichment (`ad-network-service.mjs`),
 * and the Domain Enrichment CLI (`scripts/domain-enrich.mjs`).
 *
 * Keeps 100% of external non-Pinterest websites visible and excludes ONLY Pinterest internal hosts
 * (`pinterest.*`, `pinimg.*`, `pin.it`) and `'uploaded by user'`.
 */

import { sleep, randomJitterMs } from '../../core/pinterest/index.mjs';
import { chunkArray } from '../../utils.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL } from '../../lib/sql-guards.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { sqlFrag, execComposedSql } from './rollup-workspace-scope.mjs';

const WCTP_WATCHLIST_GUARD_FRAG = sqlFrag([TRACKED_CREATOR_PIN_WATCHLIST_GUARD_SQL({ wctpAlias: 'wctp', cpAlias: 'cp' })]);

/**
 * Builds a CTE named `scoped_external_domains (domain, visibility_score, total_saves)`
 * strictly isolated to `workspaceId` when provided, or global across all workspaces when `null`.
 */
export function buildWorkspaceExternalDomainsCteSql(workspaceId = null) {
  const wid = parseStrictPositiveInt(workspaceId);
  if (wid !== null) {
    return sqlFrag`
      WITH ws_pin_universe AS (
        SELECT ksp.pin_id, GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50))::bigint AS vis
        FROM keyword_serp_positions ksp
        WHERE ksp.workspace_id = ${wid}
          AND (
            EXISTS (
              SELECT 1 FROM workspace_keywords wk
              WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id
            )
            OR EXISTS (
              SELECT 1 FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid}
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
        UNION ALL
        SELECT ctp.pin_id, 1::bigint AS vis
        FROM campaign_tracked_pins ctp
        WHERE ctp.workspace_id = ${wid} AND ctp.is_active = TRUE
        UNION ALL
        SELECT wnp.pin_id, 1::bigint AS vis
        FROM workspace_newborn_pins wnp
        WHERE wnp.workspace_id = ${wid} AND wnp.stage <> 'discarded'
        UNION ALL
        SELECT wctp.pin_id, 1::bigint AS vis
        FROM workspace_creator_tracked_pins wctp
        JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
        WHERE wctp.workspace_id = ${wid}
          AND wctp.is_active = TRUE
          AND ${WCTP_WATCHLIST_GUARD_FRAG}
        UNION ALL
        SELECT ww.entity_key AS pin_id, 1::bigint AS vis
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.workspace_id = ${wid}
          AND ww.entity_type = 'pin'
          AND ww.is_paused = FALSE
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        UNION ALL
        SELECT cbp.pin_id, 1::bigint AS vis
        FROM workspace_watchlist ww_fs
        LEFT JOIN workspace_settings ws_fs ON ws_fs.workspace_id = ww_fs.workspace_id
        JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
        JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
        WHERE ww_fs.workspace_id = ${wid}
          AND ww_fs.entity_type = 'creator'
          AND ww_fs.sweep_mode = 'full_sweep'
          AND ww_fs.is_paused = FALSE
          AND COALESCE(ws_fs.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      ws_pin_domains AS (
        SELECT
          REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
          SUM(wpu.vis)::bigint AS visibility_score,
          SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
        FROM ws_pin_universe wpu
        JOIN universal_master_pins ump ON ump.pin_id = wpu.pin_id
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE
          AND ump.clean_domain IS NOT NULL
          AND ump.clean_domain <> ''
        GROUP BY 1
      ),
      ws_all_domains AS (
        SELECT domain, visibility_score, total_saves FROM ws_pin_domains
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain, 1::bigint AS visibility_score, 0::bigint AS total_saves
        FROM folder_pinned_domains fpd
        WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL
        UNION ALL
        SELECT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain, 1::bigint AS visibility_score, 0::bigint AS total_saves
        FROM workspace_watchlist ww
        LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
        WHERE ww.workspace_id = ${wid}
          AND ww.entity_type = 'domain'
          AND ww.is_paused = FALSE
          AND ww.entity_key IS NOT NULL
          AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      ),
      scoped_external_domains AS (
        SELECT
          domain,
          MAX(visibility_score)::bigint AS visibility_score,
          MAX(total_saves)::bigint AS total_saves
        FROM ws_all_domains
        WHERE domain IS NOT NULL
          AND domain <> ''
          AND domain <> 'uploaded by user'
          AND domain LIKE '%.%'
          AND domain NOT LIKE '% %'
          AND LENGTH(domain) >= 4
          AND NOT (domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        GROUP BY domain
      )
    `;
  }

  return sqlFrag`
    WITH global_pin_vis AS (
      SELECT
        ksp.pin_id,
        MAX(GREATEST(1, 51 - COALESCE(LEAST(NULLIF(ksp.rank_position, 0), NULLIF(ksp.guest_rank_position, 0)), ksp.last_known_rank, ksp.last_known_guest_rank, 50)))::bigint AS pin_visibility
      FROM keyword_serp_positions ksp
      GROUP BY ksp.pin_id
    ),
    global_candidates AS (
      SELECT
        REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain,
        SUM(COALESCE(gpv.pin_visibility, 1))::bigint AS visibility_score,
        SUM(COALESCE(ump.save_count, 0))::bigint AS total_saves
      FROM universal_master_pins ump
      LEFT JOIN global_pin_vis gpv ON gpv.pin_id = ump.pin_id
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
        AND (
          EXISTS (SELECT 1 FROM keyword_serp_positions ksp WHERE ksp.pin_id = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
            WHERE wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE AND ${WCTP_WATCHLIST_GUARD_FRAG}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
            WHERE ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id
              AND ww.is_paused = FALSE AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
          )
          OR EXISTS (
            SELECT 1 FROM workspace_watchlist ww_fs
            LEFT JOIN workspace_settings ws_fs ON ws_fs.workspace_id = ww_fs.workspace_id
            JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
            JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
            WHERE cbp.pin_id = ump.pin_id AND ww_fs.entity_type = 'creator'
              AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.is_paused = FALSE
              AND COALESCE(ws_fs.watchlist_daily_metrics_enabled, TRUE) = TRUE
          )
        )
      GROUP BY 1
      UNION ALL
      SELECT
        REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain,
        1::bigint AS visibility_score,
        0::bigint AS total_saves
      FROM folder_pinned_domains fpd
      WHERE fpd.domain IS NOT NULL
      UNION ALL
      SELECT
        REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain,
        1::bigint AS visibility_score,
        0::bigint AS total_saves
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'domain'
        AND ww.is_paused = FALSE
        AND ww.entity_key IS NOT NULL
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
    ),
    scoped_external_domains AS (
      SELECT
        domain,
        SUM(visibility_score)::bigint AS visibility_score,
        SUM(total_saves)::bigint AS total_saves
      FROM global_candidates
      WHERE domain IS NOT NULL
        AND domain <> ''
        AND domain <> 'uploaded by user'
        AND domain LIKE '%.%'
        AND domain NOT LIKE '% %'
        AND LENGTH(domain) >= 4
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
    WITH requested AS (
      SELECT UNNEST(${uniqueDomains}::text[]) AS domain
    ),
    owned AS (
      SELECT DISTINCT REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') AS domain
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain'
        AND ww.entity_key IS NOT NULL AND LOWER(TRIM(ww.entity_key)) = ANY(${candidateVariants}::text[])
      UNION
      SELECT DISTINCT REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') AS domain
      FROM folder_pinned_domains fpd
      JOIN keyword_folders kf ON kf.id = fpd.folder_id
      WHERE kf.workspace_id = ${wid} AND fpd.domain IS NOT NULL
        AND LOWER(TRIM(fpd.domain)) = ANY(${candidateVariants}::text[])
      UNION
      SELECT DISTINCT REGEXP_REPLACE(LOWER(TRIM(ump.clean_domain)), '^www\\.', '') AS domain
      FROM universal_master_pins ump
      WHERE COALESCE(ump.is_repin, FALSE) = FALSE
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${candidateVariants}::text[])
        AND (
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
          OR EXISTS (
            SELECT 1 FROM competitor_board_pins cbp
            JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
            JOIN workspace_watchlist ww_fs
              ON ww_fs.workspace_id = ${wid} AND ww_fs.entity_type = 'creator'
             AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.is_paused = FALSE
             AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
            WHERE cbp.pin_id = ump.pin_id
          )
        )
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
 * Strictly scoped to `workspaceId` when provided; global 5-table check for fleet/CLI sweeps.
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
          SELECT 1 FROM folder_pinned_domains fpd
          JOIN keyword_folders kf ON kf.id = fpd.folder_id
          WHERE kf.workspace_id = ${wid} AND fpd.domain IS NOT NULL
            AND LOWER(TRIM(fpd.domain)) IN (${cleanDomain}, ${wwwDomain})
        )
        OR EXISTS (
          SELECT 1 FROM universal_master_pins ump
          WHERE COALESCE(ump.is_repin, FALSE) = FALSE
            AND ump.clean_domain IN (${cleanDomain}, ${wwwDomain})
            AND (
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
              OR EXISTS (
                SELECT 1 FROM competitor_board_pins cbp
                JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
                JOIN workspace_watchlist ww_fs
                  ON ww_fs.workspace_id = ${wid} AND ww_fs.entity_type = 'creator'
                 AND ww_fs.sweep_mode = 'full_sweep' AND ww_fs.is_paused = FALSE
                 AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
                WHERE cbp.pin_id = ump.pin_id
              )
            )
        )
      )
    `;
  }

  return sql`
    WITH eligible AS (
      SELECT 1 AS ok
      WHERE EXISTS (
        SELECT 1 FROM universal_master_pins
        WHERE clean_domain = ${cleanDomain}
          AND COALESCE(is_repin, FALSE) = FALSE
      )
      OR EXISTS (SELECT 1 FROM domain_facts WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE domain = ${cleanDomain})
      OR EXISTS (SELECT 1 FROM folder_pinned_domains WHERE domain = ${cleanDomain})
      OR EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.entity_type = 'domain'
          AND REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') = ${cleanDomain}
      )
    )
  `;
}

/**
 * Shared bounded candidate-list domain enrichment runner (`enrichMissingAdNetworksBatch`,
 * `enrichMissingDomainsBatch`) with strict external-domain deduplication and jitter pacing.
 */
export async function runDomainCandidateBatch(
  sql,
  candidateDomains = [],
  { maxBatch, defaultMaxBatch = 10, jitterRangeMs = [250, 600], enrichOne, delayFn = sleep } = {}
) {
  if (!Array.isArray(candidateDomains)) return { enriched: 0, results: [] };
  const safeMax = Math.max(1, Math.min(Number(maxBatch) || defaultMaxBatch, 50));
  const safeCandidates = candidateDomains.slice(0, 100);
  const unique = [...new Set(safeCandidates.map((d) => normalizeExternalDomain(d)).filter(Boolean))].slice(0, safeMax);
  if (unique.length === 0) return { enriched: 0, results: [] };

  const [minJitter, maxJitter] = jitterRangeMs;
  const results = [];
  for (let i = 0; i < unique.length; i++) {
    const res = await enrichOne(sql, unique[i]);
    if (res) results.push(res);
    if (i < unique.length - 1 && !res?.cached) {
      await delayFn(randomJitterMs(minJitter, maxJitter));
    }
  }
  return { enriched: results.length, results };
}

/**
 * Shared workspace-or-global priority unchecked domain batch runner with fail-closed DB error
 * propagation (`if (err?.isDbError) throw err`) and `getStats(sql, { workspaceId: wid, throwOnError: true })`.
 */
export async function runNextUncheckedDomainBatch(sql, {
  workspaceId = null,
  batchSize,
  defaultBatchSize = 15,
  concurrency,
  defaultConcurrency = 2,
  maxConcurrency = 4,
  excludeDomains = [],
  stalenessWhereFrag,
  enrichOne,
  getStats,
  onExternalError,
  logTag = 'domain-enrichment',
  formatExtra = null
} = {}) {
  const wid = parseStrictPositiveInt(workspaceId);
  const lim = Math.max(1, Math.min(Number(batchSize) || defaultBatchSize, 50));
  const conc = Math.max(1, Math.min(Number(concurrency) || defaultConcurrency, maxConcurrency));
  const normalizedExcludes = Array.isArray(excludeDomains)
    ? [...new Set(excludeDomains.map((d) => normalizeExternalDomain(d)).filter(Boolean))]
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
    AND (${stalenessWhereFrag})
    ORDER BY sed.visibility_score DESC, sed.total_saves DESC
    LIMIT ${lim};
  `;
  const candidateRows = await execComposedSql(sql, ['', ' ', ''], scopeCte, selectTail);

  const domainList = candidateRows
    .map((r) => normalizeExternalDomain(r.domain))
    .filter(Boolean);

  if (domainList.length === 0) {
    const stats = await getStats(sql, { workspaceId: wid, throwOnError: true });
    const extra = typeof formatExtra === 'function' ? formatExtra([]) : {};
    return {
      batch_size: 0,
      enriched: 0,
      ...extra,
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
        return await enrichOne(sql, dom);
      } catch (err) {
        if (err?.isDbError) {
          console.error(`[${logTag}] Fatal DB error during batch enrichment of ${redactDomain(dom)}:`, redactSecrets(redactText(err?.message || String(err), { domains: [dom] })));
          throw err;
        }
        return onExternalError(dom, err);
      }
    });
    const batchOutputs = await Promise.all(chunkPromises);
    results.push(...batchOutputs.filter(Boolean));
    if (idx + 1 < chunks.length && batchOutputs.some((r) => r && !r.cached)) {
      await sleep(randomJitterMs(250, 500));
    }
  }

  const stats = await getStats(sql, { workspaceId: wid, throwOnError: true });
  const extra = typeof formatExtra === 'function' ? formatExtra(results) : {};
  return {
    batch_size: domainList.length,
    enriched: results.length,
    ...extra,
    results,
    stats,
    is_complete: stats.unchecked_domains === 0 || candidateRows.length < lim
  };
}
