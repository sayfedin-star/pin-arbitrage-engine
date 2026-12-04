/**
 * src/modules/domains/rollup-leaderboard-service.mjs
 *
 * Domain Intelligence Leaderboard & Rollup Materialization Public Facade:
 * - buildDomainAggregationCtes (re-exported from rollup-sql-builders.mjs)
 * - listDomainsIntelligence (on-the-fly CTE aggregation for scoped & fallback queries)
 * - refreshDomainIntelligenceRollup (full materialization into domain_intelligence_rollup)
 * - listDomainsIntelligenceFast (fast rollup-backed leaderboard with Day-0 fallback)
 */

import { escapeSqlLike } from './whois-age-service.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import { sqlFrag, execComposedSql, buildDomainAggregationCtes } from './rollup-sql-builders.mjs';
import { buildModularFilterAndSortSql, formatDomainsLeaderboardResponse } from './rollup-filter-format.mjs';

export { buildDomainAggregationCtes };

let rollupRefreshInflight = null;

/**
 * Top-Level Executive KPIs + Paginated Domain Leaderboard (on-the-fly CTE aggregation).
 */
export async function listDomainsIntelligence(sql, {
  search = '',
  folderId = null,
  keywordId = null,
  workspaceId = null,
  pillar = 'all',
  preset = 'all',
  adNetwork = 'all',
  ageFilter = 'all',
  rankFilter = 'all',
  savesFilter = 'all',
  sizeFilter = 'all',
  logicMode = 'and',
  minPins = 1,
  sortBy = 'visibility',
  page = 1,
  limit = 50,
  allowedDomains = null
} = {}) {
  const fId = folderId && !isNaN(Number(folderId)) ? Number(folderId) : null;
  const kId = keywordId && !isNaN(Number(keywordId)) ? Number(keywordId) : null;
  const minP = Math.max(1, parseInt(minPins, 10) || 1);
  const pNum = Math.max(1, parseInt(page, 10) || 1);
  const allowedCount = Array.isArray(allowedDomains) ? allowedDomains.filter(Boolean).length : 0;
  const maxLim = allowedCount > 0 ? Math.min(20000, Math.max(2000, allowedCount)) : 2000;
  const lim = Math.max(1, Math.min(parseInt(limit, 10) || 50, maxLim));
  const off = (pNum - 1) * lim;
  const searchPattern = search ? `%${escapeSqlLike(search)}%` : null;
  const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();

  const aggCtes = buildDomainAggregationCtes({
    fId,
    kId,
    workspaceId,
    pillar,
    searchPattern,
    minPins: minP,
    preset,
    adNetwork,
    allowedDomains,
    referenceTime,
    forRollupRefresh: false
  });

  const filterAndSort = buildModularFilterAndSortSql({
    sourceCteName: 'enriched',
    ageFilter,
    rankFilter,
    savesFilter,
    sizeFilter,
    logicMode,
    sortBy,
    limit: lim,
    offset: off
  });

  const rows = await execComposedSql(sql, ['', ', ', ''], aggCtes, filterAndSort);
  return formatDomainsLeaderboardResponse(rows, { page: pNum, limit: lim, includeCatalogOnly: true });
}

/**
 * Refreshes or populates the domain_intelligence_rollup cache table using the shared aggregation CTEs.
 */
export async function refreshDomainIntelligenceRollup(sql) {
  if (rollupRefreshInflight) {
    return rollupRefreshInflight;
  }

  const runRefresh = async () => {
    const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
    try {
      const aggCtes = buildDomainAggregationCtes({
        referenceTime,
        forRollupRefresh: true
      });

      const upsertTail = sqlFrag`
      INSERT INTO domain_intelligence_rollup (
        domain, total_pins, unique_urls, pins_per_url, active_serp_pins,
        top3_pins, top10_pins, rank_11_50_pins, displaced_pins, best_rank, avg_rank,
        visibility_score, total_saves, avg_saves, total_repins, avg_velocity,
        accounts_count, sample_accounts, domain_created_at, domain_expires_at,
        age_days, age_years, age_status, ad_network, ad_manager_domain, primary_pub_id,
        previous_ad_network, ad_switched_at, ad_network_history, ads_txt_status,
        decay_rate_pct, arbitrage_score, refreshed_at
      )
      SELECT
        e.domain, e.total_pins, e.unique_urls, e.pins_per_url, e.active_serp_pins,
        e.top3_pins, e.top10_pins, e.rank_11_50_pins, e.displaced_pins, e.best_rank, e.avg_rank,
        e.visibility_score, e.total_saves, ROUND(e.avg_saves)::bigint, e.total_repins, COALESCE(e.avg_velocity, 0),
        e.accounts_count, to_jsonb(COALESCE(e.sample_accounts, ARRAY[]::text[])), e.domain_created_at, e.domain_expires_at,
        e.age_days, e.age_years, COALESCE(e.age_status, 'unchecked'), e.ad_network, e.ad_manager_domain, e.primary_pub_id,
        e.previous_ad_network, e.ad_switched_at, e.ad_network_history, e.ads_txt_status,
        e.decay_rate_pct, e.arbitrage_score, NOW()
      FROM enriched e
      ON CONFLICT (domain) DO UPDATE SET
        total_pins = EXCLUDED.total_pins,
        unique_urls = EXCLUDED.unique_urls,
        pins_per_url = EXCLUDED.pins_per_url,
        active_serp_pins = EXCLUDED.active_serp_pins,
        top3_pins = EXCLUDED.top3_pins,
        top10_pins = EXCLUDED.top10_pins,
        rank_11_50_pins = EXCLUDED.rank_11_50_pins,
        displaced_pins = EXCLUDED.displaced_pins,
        best_rank = EXCLUDED.best_rank,
        avg_rank = EXCLUDED.avg_rank,
        visibility_score = EXCLUDED.visibility_score,
        total_saves = EXCLUDED.total_saves,
        avg_saves = EXCLUDED.avg_saves,
        total_repins = EXCLUDED.total_repins,
        avg_velocity = EXCLUDED.avg_velocity,
        accounts_count = EXCLUDED.accounts_count,
        sample_accounts = EXCLUDED.sample_accounts,
        domain_created_at = EXCLUDED.domain_created_at,
        domain_expires_at = EXCLUDED.domain_expires_at,
        age_days = EXCLUDED.age_days,
        age_years = EXCLUDED.age_years,
        age_status = EXCLUDED.age_status,
        ad_network = EXCLUDED.ad_network,
        ad_manager_domain = EXCLUDED.ad_manager_domain,
        primary_pub_id = EXCLUDED.primary_pub_id,
        previous_ad_network = EXCLUDED.previous_ad_network,
        ad_switched_at = EXCLUDED.ad_switched_at,
        ad_network_history = EXCLUDED.ad_network_history,
        ads_txt_status = EXCLUDED.ads_txt_status,
        decay_rate_pct = EXCLUDED.decay_rate_pct,
        arbitrage_score = EXCLUDED.arbitrage_score,
        refreshed_at = NOW()
      WHERE
        domain_intelligence_rollup.total_pins IS DISTINCT FROM EXCLUDED.total_pins OR
        domain_intelligence_rollup.unique_urls IS DISTINCT FROM EXCLUDED.unique_urls OR
        domain_intelligence_rollup.pins_per_url IS DISTINCT FROM EXCLUDED.pins_per_url OR
        domain_intelligence_rollup.active_serp_pins IS DISTINCT FROM EXCLUDED.active_serp_pins OR
        domain_intelligence_rollup.top3_pins IS DISTINCT FROM EXCLUDED.top3_pins OR
        domain_intelligence_rollup.top10_pins IS DISTINCT FROM EXCLUDED.top10_pins OR
        domain_intelligence_rollup.rank_11_50_pins IS DISTINCT FROM EXCLUDED.rank_11_50_pins OR
        domain_intelligence_rollup.displaced_pins IS DISTINCT FROM EXCLUDED.displaced_pins OR
        domain_intelligence_rollup.best_rank IS DISTINCT FROM EXCLUDED.best_rank OR
        domain_intelligence_rollup.avg_rank IS DISTINCT FROM EXCLUDED.avg_rank OR
        domain_intelligence_rollup.visibility_score IS DISTINCT FROM EXCLUDED.visibility_score OR
        domain_intelligence_rollup.total_saves IS DISTINCT FROM EXCLUDED.total_saves OR
        domain_intelligence_rollup.avg_saves IS DISTINCT FROM EXCLUDED.avg_saves OR
        domain_intelligence_rollup.total_repins IS DISTINCT FROM EXCLUDED.total_repins OR
        domain_intelligence_rollup.avg_velocity IS DISTINCT FROM EXCLUDED.avg_velocity OR
        domain_intelligence_rollup.accounts_count IS DISTINCT FROM EXCLUDED.accounts_count OR
        domain_intelligence_rollup.sample_accounts IS DISTINCT FROM EXCLUDED.sample_accounts OR
        domain_intelligence_rollup.ad_network IS DISTINCT FROM EXCLUDED.ad_network OR
        domain_intelligence_rollup.ad_manager_domain IS DISTINCT FROM EXCLUDED.ad_manager_domain OR
        domain_intelligence_rollup.primary_pub_id IS DISTINCT FROM EXCLUDED.primary_pub_id OR
        domain_intelligence_rollup.previous_ad_network IS DISTINCT FROM EXCLUDED.previous_ad_network OR
        domain_intelligence_rollup.ad_switched_at IS DISTINCT FROM EXCLUDED.ad_switched_at OR
        domain_intelligence_rollup.ad_network_history IS DISTINCT FROM EXCLUDED.ad_network_history OR
        domain_intelligence_rollup.ads_txt_status IS DISTINCT FROM EXCLUDED.ads_txt_status OR
        domain_intelligence_rollup.age_days IS DISTINCT FROM EXCLUDED.age_days OR
        domain_intelligence_rollup.age_years IS DISTINCT FROM EXCLUDED.age_years OR
        domain_intelligence_rollup.age_status IS DISTINCT FROM EXCLUDED.age_status OR
        domain_intelligence_rollup.domain_created_at IS DISTINCT FROM EXCLUDED.domain_created_at OR
        domain_intelligence_rollup.domain_expires_at IS DISTINCT FROM EXCLUDED.domain_expires_at OR
        domain_intelligence_rollup.decay_rate_pct IS DISTINCT FROM EXCLUDED.decay_rate_pct OR
        domain_intelligence_rollup.arbitrage_score IS DISTINCT FROM EXCLUDED.arbitrage_score
      RETURNING domain;
    `;

      const runScoped = async (timeoutMs, fn) => {
        if (typeof sql.begin === 'function') {
          return await sql.begin(async (tx) => {
            await tx`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true);`;
            return await fn(tx);
          });
        }
        return await fn(sql);
      };

      const res = await runScoped(120000, (execSql) => execComposedSql(execSql, ['', ' ', ''], aggCtes, upsertTail));

      // Prune Pinterest-internal domains (`pinterest.*`, `pinimg.*`, `pin.it`) and stale zero-pin ghost domains
      // while keeping 100% of external websites and protecting folder_pinned_domains and workspace_watchlist.
      await runScoped(60000, async (execSql) => {
        await execSql`
          DELETE FROM domain_intelligence_rollup dir
          WHERE REGEXP_REPLACE(LOWER(dir.domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
             OR (
               NOT EXISTS (
                 SELECT 1 FROM universal_master_pins ump
                 WHERE ump.clean_domain = dir.domain
                    OR (LOWER(dir.domain) = 'uploaded by user' AND LOWER(TRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic'))
               )
               AND NOT EXISTS (
                 SELECT 1 FROM folder_pinned_domains fpd
                 WHERE REGEXP_REPLACE(LOWER(TRIM(fpd.domain)), '^www\\.', '') = REGEXP_REPLACE(LOWER(dir.domain), '^www\\.', '')
               )
               AND NOT EXISTS (
                 SELECT 1 FROM workspace_watchlist ww
                 WHERE ww.entity_type = 'domain'
                   AND REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') = REGEXP_REPLACE(LOWER(dir.domain), '^www\\.', '')
               )
             );
        `;
      }).catch((pruneErr) => {
        console.warn('[refreshDomainIntelligenceRollup] Ghost domain prune warning:', pruneErr?.message || pruneErr);
      });

      return { success: true, count: res?.length || 0 };
    } catch (err) {
      const safeMsg = redactSecrets(err?.message || 'Rollup refresh failed');
      console.warn('[refreshDomainIntelligenceRollup] Error refreshing rollup:', safeMsg);
      return { success: false, error: safeMsg };
    }
  };

  rollupRefreshInflight = runRefresh().finally(() => {
    rollupRefreshInflight = null;
  });
  return rollupRefreshInflight;
}

/**
 * Fast Domain Intelligence querying domain_intelligence_rollup with graceful fallback to on-the-fly CTE.
 */
export async function listDomainsIntelligenceFast(sql, options = {}) {
  const fId = options.folderId && !isNaN(Number(options.folderId)) ? Number(options.folderId) : null;
  const kId = options.keywordId && !isNaN(Number(options.keywordId)) ? Number(options.keywordId) : null;
  const pillar = options.pillar || 'all';
  const allowBackgroundRefresh = options.allowBackgroundRefresh !== false;

  if (fId === null && kId === null && pillar === 'all') {
    try {
      const search = options.search || '';
      const preset = options.preset || 'all';
      const adNetwork = options.adNetwork || 'all';
      const ageFilter = options.ageFilter || 'all';
      const rankFilter = options.rankFilter || 'all';
      const savesFilter = options.savesFilter || 'all';
      const sizeFilter = options.sizeFilter || 'all';
      const logicMode = options.logicMode || 'and';
      const minPins = Math.max(1, parseInt(options.minPins, 10) || 1);
      const sortBy = options.sortBy || 'visibility';
      const page = Math.max(1, parseInt(options.page, 10) || 1);
      const normalizedAllowed = Array.isArray(options.allowedDomains)
        ? Array.from(new Set(
            options.allowedDomains
              .map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, ''))
              .filter(Boolean)
              .flatMap((d) => [d, `www.${d}`])
          ))
        : [];
      const maxLim = normalizedAllowed.length > 0 ? Math.min(20000, Math.max(2000, normalizedAllowed.length)) : 2000;
      const limit = Math.max(1, Math.min(parseInt(options.limit, 10) || 50, maxLim));
      const offset = (page - 1) * limit;
      const searchPattern = search ? `%${escapeSqlLike(search.toLowerCase())}%` : null;
      const allowedDomainsFilterSql = normalizedAllowed.length > 0
        ? sqlFrag`AND r.domain = ANY(${normalizedAllowed}::text[])`
        : sqlFrag``;

      const rollupSrcSql = sqlFrag`
        WITH rollup_src AS (
          SELECT *
          FROM domain_intelligence_rollup r
          WHERE r.total_pins >= ${minPins}
            AND (${searchPattern}::text IS NULL OR LOWER(r.domain) LIKE ${searchPattern} ESCAPE '\\')
            AND (
              ${preset} = 'all'
              OR (${preset} = 'baby_giants' AND r.age_years IS NOT NULL AND r.age_years <= 2.0 AND (r.top10_pins >= 1 OR r.total_saves >= 1000))
              OR (${preset} = 'easy_arbitrage' AND r.total_pins <= 25 AND (r.top10_pins >= 1 OR r.avg_velocity >= 5))
              OR (${preset} = 'bleeding_giants' AND r.displaced_pins >= 3 AND r.decay_rate_pct >= 30.0)
              OR (${preset} = 'high_multipliers' AND r.pins_per_url >= 3.0)
              OR (${preset} = 'multi_account' AND r.accounts_count >= 2)
              OR (${preset} = 'decaying_monopoly' AND r.top10_pins >= 1 AND r.total_saves >= 3000 AND (r.avg_velocity <= 3.0 OR r.decay_rate_pct >= 25.0))
              OR (${preset} = 'cluster_push_signal' AND (
                r.age_years IS NOT NULL AND r.age_years <= 2.0
                AND (
                  r.accounts_count >= 2
                  OR EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.sample_accounts) = 'array' THEN r.sample_accounts ELSE '[]'::jsonb END) AS sa(uname)
                    JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(sa.uname)
                    WHERE COALESCE(cp.monthly_reach, 0) >= 100000
                       OR COALESCE(cp.profile_views, 0) >= 100000
                  )
                )
              ))
            )
            AND (
              ${adNetwork} = 'all'
              OR (${adNetwork} = 'switched' AND r.ad_switched_at IS NOT NULL)
              OR (${adNetwork} = 'unchecked' AND (r.ad_network IS NULL OR r.ad_network = 'unchecked'))
              OR r.ad_network = ${adNetwork}
            )
            ${allowedDomainsFilterSql}
            AND NOT (REGEXP_REPLACE(LOWER(r.domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        )
      `;

      const filterAndSort = buildModularFilterAndSortSql({
        sourceCteName: 'rollup_src',
        ageFilter,
        rankFilter,
        savesFilter,
        sizeFilter,
        logicMode,
        sortBy,
        limit,
        offset
      });

      const rows = await execComposedSql(sql, ['', ', ', ''], rollupSrcSql, filterAndSort);

      if (rows && rows.length > 0) {
        return formatDomainsLeaderboardResponse(rows, { page, limit, includeCatalogOnly: false, cached: true });
      }

      const [countCheck] = await sql`SELECT 1 FROM domain_intelligence_rollup LIMIT 1;`;
      if (!countCheck) {
        if (allowBackgroundRefresh) {
          safeWaitUntil(
            () => refreshDomainIntelligenceRollup(sql),
            options.ctx || null,
            'refresh_domain_intelligence_rollup_empty'
          );
        }
        return await listDomainsIntelligence(sql, options);
      }

      return formatDomainsLeaderboardResponse([], { page, limit, includeCatalogOnly: false, cached: true });
    } catch (fastErr) {
      console.warn('[listDomainsIntelligenceFast] Rollup query fallback:', fastErr.message);
      if (allowBackgroundRefresh) {
        safeWaitUntil(
          () => refreshDomainIntelligenceRollup(sql),
          options.ctx || null,
          'refresh_domain_intelligence_rollup_fallback'
        );
      }
    }
  }

  return await listDomainsIntelligence(sql, options);
}
