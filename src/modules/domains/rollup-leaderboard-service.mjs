/**
 * src/modules/domains/rollup-leaderboard-service.mjs
 *
 * Domain Intelligence Leaderboard & Rollup Materialization Public Facade:
 * - buildDomainAggregationCtes (re-exported from rollup-sql-builders.mjs)
 * - listDomainsIntelligence (on-the-fly workspace-scoped CTE aggregation)
 * - refreshDomainIntelligenceRollup (workspace-isolated materialization into domain_intelligence_rollup (workspace_id, domain))
 * - listDomainsIntelligenceFast (fast rollup + domain_facts leaderboard with Day-0 fallback)
 */

import { escapeSqlLike } from './whois-age-service.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { safeWaitUntil, redactSecrets } from '../../http/security-and-response.mjs';
import {
  sqlFrag,
  execComposedSql,
  normalizeDomainType,
  buildDomainAggregationCtes,
  buildDomainAdWhereSql,
  buildZeroPinExplicitDomainsUnionSql
} from './rollup-sql-builders.mjs';
import { parseStrictPositiveInt as parseOptionalWorkspaceId } from '../../lib/validators.mjs';
import { buildModularFilterAndSortSql, formatDomainsLeaderboardResponse } from './rollup-filter-format.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  buildRollupOwnerSignalsCtesFrag,
  persistWorkspaceDomainOwnersTx
} from './domain-official-owners-cache.mjs';

export { buildDomainAggregationCtes };

const inflightByScope = new Map();

/**
 * Top-Level Executive KPIs + Paginated Domain Leaderboard (on-the-fly workspace-scoped CTE aggregation).
 */
export async function listDomainsIntelligence(sql, {
  search = '',
  folderId = null,
  keywordId = null,
  workspaceId = null,
  pillar = 'all',
  domainType = 'all',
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
  const wid = parseOptionalWorkspaceId(workspaceId) || 1;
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
    workspaceId: wid,
    pillar,
    domainType,
    searchPattern,
    minPins: minP,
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

async function refreshSingleWorkspaceRollup(sql, wid, referenceTime) {
  const aggCtes = buildDomainAggregationCtes({
    workspaceId: wid,
    referenceTime,
    forRollupRefresh: true
  });

  const ownerSignalsCtes = buildRollupOwnerSignalsCtesFrag();
  const upsertTail = sqlFrag`
    , ${ownerSignalsCtes},
    upserted AS (
      INSERT INTO domain_intelligence_rollup (
        workspace_id, domain, total_pins, catalog_only_pins, unique_urls, pins_per_url,
        active_serp_pins, top3_pins, top10_pins, rank_11_50_pins, displaced_pins,
        best_rank, avg_rank, visibility_score, total_saves, avg_saves, total_repins,
        daily_saves_velocity, avg_velocity, accounts_count, sample_accounts,
        decay_rate_pct, arbitrage_score, refreshed_at
      )
      SELECT
        ${wid}::int, e.domain, e.total_pins, e.catalog_only_pins, e.unique_urls, e.pins_per_url,
        e.active_serp_pins, e.top3_pins, e.top10_pins, e.rank_11_50_pins, e.displaced_pins,
        e.best_rank, e.avg_rank, e.visibility_score, e.total_saves, e.avg_saves, e.total_repins,
        COALESCE(e.daily_saves_velocity, 0), COALESCE(e.avg_velocity, 0),
        e.accounts_count, to_jsonb(COALESCE(e.sample_accounts, ARRAY[]::text[])),
        e.decay_rate_pct, e.arbitrage_score, NOW()
      FROM enriched e
      ORDER BY e.domain ASC
      ON CONFLICT (workspace_id, domain) DO UPDATE SET
        total_pins = EXCLUDED.total_pins,
        catalog_only_pins = EXCLUDED.catalog_only_pins,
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
        daily_saves_velocity = EXCLUDED.daily_saves_velocity,
        avg_velocity = EXCLUDED.avg_velocity,
        accounts_count = EXCLUDED.accounts_count,
        sample_accounts = EXCLUDED.sample_accounts,
        decay_rate_pct = EXCLUDED.decay_rate_pct,
        arbitrage_score = EXCLUDED.arbitrage_score,
        refreshed_at = NOW()
      WHERE
        domain_intelligence_rollup.total_pins IS DISTINCT FROM EXCLUDED.total_pins OR
        domain_intelligence_rollup.catalog_only_pins IS DISTINCT FROM EXCLUDED.catalog_only_pins OR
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
        domain_intelligence_rollup.daily_saves_velocity IS DISTINCT FROM EXCLUDED.daily_saves_velocity OR
        domain_intelligence_rollup.avg_velocity IS DISTINCT FROM EXCLUDED.avg_velocity OR
        domain_intelligence_rollup.accounts_count IS DISTINCT FROM EXCLUDED.accounts_count OR
        domain_intelligence_rollup.sample_accounts IS DISTINCT FROM EXCLUDED.sample_accounts OR
        domain_intelligence_rollup.decay_rate_pct IS DISTINCT FROM EXCLUDED.decay_rate_pct OR
        domain_intelligence_rollup.arbitrage_score IS DISTINCT FROM EXCLUDED.arbitrage_score OR
        domain_intelligence_rollup.refreshed_at IS NULL OR
        domain_intelligence_rollup.refreshed_at < NOW() - INTERVAL '55 minutes'
      RETURNING domain
    ),
    pruned AS (
      DELETE FROM domain_intelligence_rollup dir
      WHERE dir.workspace_id = ${wid}
        AND (
          (POSITION('pin' IN LOWER(dir.domain)) > 0 AND REGEXP_REPLACE(LOWER(dir.domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          OR (
            NOT EXISTS (SELECT 1 FROM upserted u WHERE LOWER(u.domain) = LOWER(dir.domain))
            AND NOT EXISTS (SELECT 1 FROM enriched e WHERE LOWER(e.domain) = LOWER(dir.domain))
          )
        )
      RETURNING dir.domain
    ),
    pruned_owners AS (
      DELETE FROM trends_cache tc
      WHERE tc.cache_kind = ${WS_DOMAIN_OWNERS_CACHE_KIND}
        AND tc.country = ${WS_DOMAIN_OWNERS_COUNTRY}
        AND tc.filter_key = ${String(wid)}
        AND NOT EXISTS (SELECT 1 FROM enriched)
    )
    SELECT
      e.domain,
      COALESCE(po.pin_official_users, '[]'::jsonb) AS pin_official_users,
      COALESCE(pv.profile_verified_owners, '[]'::jsonb) AS profile_verified_owners
    FROM enriched e
    LEFT JOIN pin_official_agg po ON po.domain = e.domain
    LEFT JOIN profile_verified_agg pv ON pv.domain = e.domain;
  `;

  const runScoped = async (timeoutMs, fn) => {
    if (typeof sql.begin === 'function') {
      return await sql.begin(async (tx) => {
        const lockRows = await tx`
          SELECT set_config('statement_timeout', ${String(timeoutMs)}, true) AS timeout_set,
                 pg_try_advisory_xact_lock(706165900, ${wid}) AS lock_acquired;
        `;
        if (lockRows?.[0]?.lock_acquired === false) {
          return { count: 0, skipped: true, skip_reason: 'lock_contention', completed: false };
        }
        return await fn(tx);
      });
    }
    return await fn(sql);
  };

  return await runScoped(120000, async (execSql) => {
    const liveRows = await execComposedSql(execSql, ['', ' ', ''], aggCtes, upsertTail);
    const validRows = Array.isArray(liveRows)
      ? liveRows.filter((r) => String(r?.domain || '').trim() !== '')
      : [];
    if (validRows.length > 0) {
      await persistWorkspaceDomainOwnersTx(execSql, wid, validRows, { referenceTime });
    }
    return { count: validRows.length, skipped: false, completed: true };
  });
}

/**
 * Refreshes workspace-isolated `domain_intelligence_rollup (workspace_id, domain)`.
 * When `workspaceId` is provided, refreshes strictly that workspace; otherwise refreshes every workspace.
 */
export async function refreshDomainIntelligenceRollup(sql, { workspaceId = null, throwOnError = false } = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const lockKey = wid !== null ? `ws:${wid}` : 'all';
  let sharedPromise = inflightByScope.get(lockKey);

  if (!sharedPromise) {
    const runRefresh = async () => {
      const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
      let targetWorkspaceIds = [];
      if (wid !== null) {
        targetWorkspaceIds = [wid];
      } else {
        const wsRows = await sql`SELECT id FROM workspaces ORDER BY id ASC;`;
        targetWorkspaceIds = Array.isArray(wsRows)
          ? wsRows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0)
          : [];
        if (targetWorkspaceIds.length === 0) targetWorkspaceIds = [1];
      }

      let totalCount = 0;
      let skippedCount = 0;
      const perWorkspace = {};
      for (const targetWid of targetWorkspaceIds) {
        const res = await refreshSingleWorkspaceRollup(sql, targetWid, referenceTime);
        perWorkspace[targetWid] = res.count;
        totalCount += res.count;
        if (res.skipped) skippedCount += 1;
      }

      const allSkipped = skippedCount > 0 && skippedCount === targetWorkspaceIds.length;
      return {
        success: true,
        completed: skippedCount === 0,
        count: totalCount,
        workspaces_refreshed: targetWorkspaceIds.length - skippedCount,
        ...(skippedCount > 0
          ? {
              skipped: true,
              skip_reason: 'lock_contention',
              workspaces_skipped: skippedCount,
              all_skipped: allSkipped
            }
          : {}),
        per_workspace: perWorkspace
      };
    };

    sharedPromise = runRefresh()
      .then((value) => ({ ok: true, value }))
      .catch((err) => {
        const safeMsg = redactSecrets(err?.message || 'Rollup refresh failed');
        console.warn('[refreshDomainIntelligenceRollup] Error refreshing rollup:', safeMsg);
        return { ok: false, err, safeMsg };
      })
      .finally(() => {
        inflightByScope.delete(lockKey);
      });
    inflightByScope.set(lockKey, sharedPromise);
  }

  const outcome = await sharedPromise;
  if (outcome.ok) return outcome.value;
  if (throwOnError || isFatalPgSqlError(outcome.err)) throw outcome.err;
  return { success: false, error: outcome.safeMsg };
}

/**
 * Fast Domain Intelligence querying workspace-scoped `domain_intelligence_rollup`
 * joined to shared `domain_facts (domain)`, with graceful Day-0 fallback to on-the-fly CTE.
 */
export async function listDomainsIntelligenceFast(sql, options = {}) {
  const fId = options.folderId && !isNaN(Number(options.folderId)) ? Number(options.folderId) : null;
  const kId = options.keywordId && !isNaN(Number(options.keywordId)) ? Number(options.keywordId) : null;
  const wid = parseOptionalWorkspaceId(options.workspaceId);
  const pillar = options.pillar || 'all';
  const domainType = normalizeDomainType(options.domainType || options.type || 'all');
  const allowBackgroundRefresh = options.allowBackgroundRefresh !== false;

  if (fId === null && kId === null && pillar === 'all' && wid !== null) {
    try {
      const search = options.search || '';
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
              .flatMap((d) => (d === 'uploaded by user' ? [d] : [d, `www.${d}`]))
          ))
        : [];
      const maxLim = normalizedAllowed.length > 0 ? Math.min(20000, Math.max(2000, normalizedAllowed.length)) : 2000;
      const limit = Math.max(1, Math.min(parseInt(options.limit, 10) || 50, maxLim));
      const offset = (page - 1) * limit;
      const searchPattern = search ? `%${escapeSqlLike(search.toLowerCase())}%` : null;
      const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
      const allowedDomainsFilterSql = normalizedAllowed.length > 0
        ? sqlFrag`AND LOWER(r.domain) = ANY(${normalizedAllowed}::text[])`
        : sqlFrag``;
      const domainTypeFilterSql = domainType === 'linkless'
        ? sqlFrag`AND LOWER(r.domain) = 'uploaded by user'`
        : (domainType === 'external'
          ? sqlFrag`AND LOWER(r.domain) <> 'uploaded by user'`
          : sqlFrag``);

      const zeroPinRollupUnionSql = minPins <= 1
        ? buildZeroPinExplicitDomainsUnionSql({
            wid,
            fId: null,
            searchPattern,
            domainType,
            allowedDomains: options.allowedDomains || null,
            mode: 'rollup'
          })
        : sqlFrag``;

      const rollupSrcSql = sqlFrag`
        WITH rollup_union AS (
          SELECT
            r.workspace_id, r.domain, r.total_pins, r.catalog_only_pins, r.unique_urls, r.pins_per_url,
            r.active_serp_pins, r.top3_pins, r.top10_pins, r.rank_11_50_pins, r.displaced_pins,
            r.best_rank, r.avg_rank, r.visibility_score, r.total_saves, r.avg_saves, r.total_repins,
            r.daily_saves_velocity, r.avg_velocity, r.accounts_count, r.sample_accounts,
            r.decay_rate_pct, r.arbitrage_score
          FROM domain_intelligence_rollup r
          WHERE r.workspace_id = ${wid}
            AND r.total_pins >= ${minPins}
            AND (${searchPattern}::text IS NULL OR LOWER(r.domain) LIKE ${searchPattern} ESCAPE '\\')
            ${domainTypeFilterSql}
            ${allowedDomainsFilterSql}
            AND NOT (POSITION('pin' IN LOWER(r.domain)) > 0 AND REGEXP_REPLACE(LOWER(r.domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          ${zeroPinRollupUnionSql}
        ),
        ws_owner_cache AS (
          SELECT payload->'by_domain' AS by_domain
          FROM trends_cache
          WHERE cache_kind = ${WS_DOMAIN_OWNERS_CACHE_KIND}
            AND country = ${WS_DOMAIN_OWNERS_COUNTRY}
            AND filter_key = ${String(wid)}
            AND expires_at > NOW()
          LIMIT 1
        ),
        rollup_src AS (
          SELECT
            r.*,
            woc.by_domain -> REGEXP_REPLACE(LOWER(r.domain), '^www\\.', '') AS official_owner_entry,
            df.domain_created_at,
            df.domain_expires_at,
            CASE
              WHEN LOWER(r.domain) = 'uploaded by user' THEN NULL::int
              WHEN df.domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 86400))::int
              ELSE df.age_days
            END AS age_days,
            CASE
              WHEN LOWER(r.domain) = 'uploaded by user' THEN NULL::numeric
              WHEN df.domain_created_at IS NOT NULL THEN LEAST(999.99, ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 31557600)::numeric, 2))
              ELSE df.age_years
            END AS age_years,
            CASE
              WHEN LOWER(r.domain) = 'uploaded by user' THEN 'organic_unlinked'
              ELSE COALESCE(NULLIF(df.age_status, 'unchecked'), NULLIF(df.lookup_status, 'pending'), df.age_status, 'unchecked')
            END AS age_status,
            CASE
              WHEN LOWER(r.domain) = 'uploaded by user' THEN 'organic_unlinked'
              ELSE COALESCE(df.ad_network, 'unchecked')
            END AS ad_network,
            df.ad_manager_domain,
            df.primary_pub_id,
            df.previous_ad_network,
            df.ad_switched_at,
            COALESCE(df.ad_network_history, '[]'::jsonb) AS ad_network_history,
            CASE
              WHEN LOWER(r.domain) = 'uploaded by user' THEN 'organic_unlinked'
              ELSE COALESCE(df.ads_txt_status, 'pending')
            END AS ads_txt_status
          FROM rollup_union r
          LEFT JOIN domain_facts df ON df.domain = r.domain
          LEFT JOIN ws_owner_cache woc ON TRUE
          WHERE ${buildDomainAdWhereSql({
            adNetwork,
            alias: 'r'
          })}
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
        return formatDomainsLeaderboardResponse(rows, { page, limit, includeCatalogOnly: true, cached: true });
      }

      const [countCheck] = await sql`
        SELECT 1 FROM domain_intelligence_rollup WHERE workspace_id = ${wid} LIMIT 1;
      `;
      if (!countCheck) {
        if (allowBackgroundRefresh) {
          safeWaitUntil(
            () => refreshDomainIntelligenceRollup(sql, { workspaceId: wid }),
            options.ctx || null,
            'refresh_domain_intelligence_rollup_empty'
          );
        }
        return await listDomainsIntelligence(sql, { ...options, domainType });
      }

      return formatDomainsLeaderboardResponse([], { page, limit, includeCatalogOnly: true, cached: true });
    } catch (fastErr) {
      console.warn('[listDomainsIntelligenceFast] Rollup query fallback:', fastErr.message);
      if (allowBackgroundRefresh) {
        safeWaitUntil(
          () => refreshDomainIntelligenceRollup(sql, { workspaceId: wid }),
          options.ctx || null,
          'refresh_domain_intelligence_rollup_fallback'
        );
      }
    }
  }

  return await listDomainsIntelligence(sql, { ...options, domainType });
}
