/**
 * src/modules/domains/rollup-leaderboard-service.mjs
 *
 * Domain Intelligence Leaderboard Public Facade (`< 365 LOC`, 0 SCCs):
 * - refreshDomainIntelligenceRollup (re-exported from rollup-refresh-service.mjs)
 * - listDomainsIntelligence (on-the-fly workspace-scoped CTE aggregation, up to 10,000 rows)
 * - listDomainsIntelligenceFast (fast rollup + domain_facts leaderboard with Day-0 fallback,
 *   cold-cache owner self-warming, zero-404 creator status enrichment, and up to 10,000 rows)
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { escapeSqlLike } from './whois-age-service.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../../domain/pin-intelligence-domain.mjs';
import { safeWaitUntil } from '../../http/security-and-response.mjs';
import {
  sqlFrag,
  execComposedSql,
  normalizeDomainType,
  sqlLikeMatchesLinkless,
  buildDomainAggregationCtes,
  buildDomainAdWhereSql,
  buildZeroPinExplicitDomainsUnionSql
} from './rollup-sql-builders.mjs';
import { parseStrictPositiveInt as parseOptionalWorkspaceId } from '../../lib/validators.mjs';
import { buildModularFilterAndSortSql, formatDomainsLeaderboardResponse } from './rollup-filter-format.mjs';
import { parseNumericThresholdFilters } from './domain-velocity-sentinel.mjs';
import { loadWorkspaceCreatorStatuses, parseJsonArraySafe } from './domain-official-owners-pure.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  resolveDomainOwnerFields,
  warmWorkspaceDomainOwnersCache
} from './domain-official-owners-cache.mjs';
import { refreshDomainIntelligenceRollup } from './rollup-refresh-service.mjs';

export { refreshDomainIntelligenceRollup };

const MAX_DOMAIN_LIST_LIMIT = 10000;

function collectCandidateOwnerHandles(rows) {
  const handles = [];
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (!r || r.is_linkless === true || !r.domain) continue;
    const ownerFields = resolveDomainOwnerFields(r.domain, {
      cachedOwnerEntry: r.official_owner_entry ?? r.domain_official_user ?? null,
      pinOfficialUsers: parseJsonArraySafe(r.pin_official_users),
      profileVerifiedOwners: parseJsonArraySafe(r.profile_verified_owners)
    });
    if (ownerFields.official_owner_verified && ownerFields.official_owner_username) {
      handles.push(ownerFields.official_owner_username);
    }
  }
  return handles;
}

async function hydrateRowsWithWarmOwnersAndCreatorStatuses(sql, wid, rows) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const dataRows = safeRows.filter((r) => r && (r.is_linkless === true || (r.domain != null && String(r.domain).trim() !== '')));
  if (!wid || dataRows.length === 0) {
    return { rows: safeRows, creatorStatusMap: null };
  }

  let effectiveRows = safeRows;
  const hasColdExternalDomain = dataRows.some(
    (r) => r.owner_cache_warm === false && r.is_linkless !== true && String(r.domain || '').trim().toLowerCase() !== 'uploaded by user'
  );
  if (hasColdExternalDomain) {
    const warmed = await warmWorkspaceDomainOwnersCache(sql, wid);
    const byDomain = warmed?.payload?.by_domain;
    if (warmed?.warmed && byDomain && typeof byDomain === 'object') {
      effectiveRows = safeRows.map((r) => {
        if (!r || r.is_linkless === true || !r.domain || r.official_owner_entry) return r;
        const canonDom = String(r.domain).trim().toLowerCase().replace(/^www\./, '');
        const entry = byDomain[canonDom];
        return entry ? { ...r, official_owner_entry: entry } : r;
      });
    }
  }

  const candidateHandles = collectCandidateOwnerHandles(effectiveRows);
  const creatorStatusMap = candidateHandles.length > 0
    ? await loadWorkspaceCreatorStatuses(sql, wid, candidateHandles)
    : new Map();

  return { rows: effectiveRows, creatorStatusMap };
}

/**
 * Top-Level Executive KPIs + Paginated Domain Leaderboard (on-the-fly workspace-scoped CTE aggregation).
 */
async function listDomainsIntelligence(sql, {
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
  velocityFilter = 'all',
  dailyVelocity = undefined,
  minSaves = null,
  minVelocity = null,
  sizeFilter = 'all',
  logicMode = 'and',
  minPins = 1,
  sortBy = 'visibility',
  page = 1,
  limit = 10,
  allowedDomains = null
} = {}) {
  const fId = folderId && !isNaN(Number(folderId)) ? Number(folderId) : null;
  const kId = keywordId && !isNaN(Number(keywordId)) ? Number(keywordId) : null;
  const wid = parseOptionalWorkspaceId(workspaceId) || 1;
  const minP = Math.max(1, parseInt(minPins, 10) || 1);
  const pNum = Math.max(1, parseInt(page, 10) || 1);
  const allowedCount = Array.isArray(allowedDomains) ? allowedDomains.filter(Boolean).length : 0;
  const maxLim = allowedCount > 0 ? Math.min(20000, Math.max(MAX_DOMAIN_LIST_LIMIT, allowedCount)) : MAX_DOMAIN_LIST_LIMIT;
  const lim = Math.max(1, Math.min(parseInt(limit, 10) || 10, maxLim));
  const off = (pNum - 1) * lim;
  const searchPattern = search ? `%${escapeSqlLike(search)}%` : null;
  const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
  const normFilters = parseNumericThresholdFilters({
    minSaves,
    minVelocity,
    savesFilter,
    velocityFilter: velocityFilter !== 'all' ? velocityFilter : (dailyVelocity ?? 'all'),
    strict: false
  });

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
    savesFilter: normFilters.savesFilter,
    velocityFilter: normFilters.velocityFilter,
    minSaves: normFilters.minSaves,
    minVelocity: normFilters.minVelocity,
    sizeFilter,
    logicMode,
    sortBy,
    limit: lim,
    offset: off
  });

  const rawRows = await execComposedSql(sql, ['', ', ', ''], aggCtes, filterAndSort);
  const { rows, creatorStatusMap } = await hydrateRowsWithWarmOwnersAndCreatorStatuses(sql, wid, rawRows);
  return formatDomainsLeaderboardResponse(rows, {
    page: pNum,
    limit: lim,
    includeCatalogOnly: true,
    creatorStatusMap
  });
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
      const rawVel = options.velocityFilter ?? options.dailyVelocity ?? 'all';
      const normFilters = parseNumericThresholdFilters({
        minSaves: options.minSaves ?? null,
        minVelocity: options.minVelocity ?? null,
        savesFilter: options.savesFilter || 'all',
        velocityFilter: rawVel,
        strict: false
      });
      const sizeFilter = options.sizeFilter || 'all';
      const logicMode = options.logicMode || 'and';
      const minPins = Math.max(1, parseInt(options.minPins, 10) || 1);
      const sortBy = options.sortBy || 'visibility';
      const page = Math.max(1, parseInt(options.page, 10) || 1);
      const rawAllowed = Array.isArray(options.allowedDomains)
        ? options.allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)
        : [];
      const allowLinkless = rawAllowed.includes('uploaded by user');
      const normalizedAllowed = Array.from(new Set(rawAllowed.filter((d) => d !== 'uploaded by user')));
      const maxLim = normalizedAllowed.length > 0
        ? Math.min(20000, Math.max(MAX_DOMAIN_LIST_LIMIT, normalizedAllowed.length))
        : MAX_DOMAIN_LIST_LIMIT;
      const limit = Math.max(1, Math.min(parseInt(options.limit, 10) || 10, maxLim));
      const offset = (page - 1) * limit;
      const searchPattern = search ? `%${escapeSqlLike(search.toLowerCase())}%` : null;
      const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
      const allowedDomainsFilterSql = rawAllowed.length > 0
        ? (normalizedAllowed.length > 0 ? sqlFrag`AND r.domain = ANY(${normalizedAllowed}::text[])` : sqlFrag`AND FALSE`)
        : sqlFrag``;
      const includeLinkless = domainType !== 'external' && (rawAllowed.length === 0 || allowLinkless) && sqlLikeMatchesLinkless(searchPattern);

      const zeroPinRollupUnionSql = minPins <= 1 && domainType !== 'linkless'
        ? buildZeroPinExplicitDomainsUnionSql({
            wid,
            fId: null,
            searchPattern,
            domainType,
            allowedDomains: options.allowedDomains || null,
            mode: 'rollup'
          })
        : sqlFrag``;

      const externalUnionBranchSql = domainType !== 'linkless'
        ? sqlFrag`
          SELECT
            r.workspace_id, r.domain, FALSE AS is_linkless, r.total_pins, r.catalog_only_pins, r.unique_urls, r.pins_per_url,
            r.active_serp_pins, r.top3_pins, r.top10_pins, r.rank_11_50_pins, r.displaced_pins,
            r.best_rank, r.avg_rank, r.visibility_score, r.total_saves, r.avg_saves, r.total_repins,
            CASE WHEN r.daily_saves_velocity < 0 THEN NULL::numeric ELSE r.daily_saves_velocity END AS daily_saves_velocity,
            CASE WHEN r.avg_velocity < 0 THEN NULL::numeric ELSE r.avg_velocity END AS avg_velocity,
            r.accounts_count, r.sample_accounts,
            r.decay_rate_pct, 0::int AS unique_keywords, 0::int AS unique_boards
          FROM domain_intelligence_rollup r
          WHERE r.workspace_id = ${wid}
            AND r.total_pins >= ${minPins}
            AND (${searchPattern}::text IS NULL OR r.domain LIKE ${searchPattern} ESCAPE '\\')
            ${allowedDomainsFilterSql}
            AND NOT (POSITION('pin' IN r.domain) > 0 AND r.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          ${zeroPinRollupUnionSql}`
        : sqlFrag``;

      const linklessSelectSql = sqlFrag`
        SELECT
          wlr.workspace_id, NULL::text AS domain, TRUE AS is_linkless, wlr.total_pins, 0::int AS catalog_only_pins,
          0::int AS unique_urls, NULL::numeric AS pins_per_url,
          wlr.active_serp_pins, 0::int AS top3_pins, wlr.top10_slots AS top10_pins, 0::int AS rank_11_50_pins, wlr.displaced_pins,
          NULL::int AS best_rank, NULL::numeric AS avg_rank, 0::numeric AS visibility_score,
          wlr.total_saves, 0::numeric AS avg_saves, wlr.total_repins,
          CASE WHEN wlr.daily_saves_velocity < 0 THEN NULL::numeric ELSE wlr.daily_saves_velocity::numeric END AS daily_saves_velocity,
          CASE WHEN wlr.avg_velocity < 0 THEN NULL::numeric ELSE wlr.avg_velocity::numeric END AS avg_velocity,
          0::int AS accounts_count, '[]'::jsonb AS sample_accounts,
          ROUND((wlr.displaced_pins::numeric / GREATEST(1, wlr.active_serp_pins + wlr.displaced_pins)) * 100, 1) AS decay_rate_pct,
          wlr.unique_keywords, wlr.unique_boards
        FROM workspace_linkless_rollup wlr
        WHERE ${includeLinkless ? sqlFrag`wlr.workspace_id = ${wid} AND wlr.total_pins >= ${minPins}` : sqlFrag`FALSE`}`;

      const rollupUnionBodySql = domainType === 'linkless'
        ? linklessSelectSql
        : (includeLinkless ? sqlFrag`${externalUnionBranchSql} UNION ALL ${linklessSelectSql}` : externalUnionBranchSql);

      const rollupSrcSql = sqlFrag`
        WITH rollup_union AS (
          ${rollupUnionBodySql}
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
            CASE WHEN r.is_linkless THEN NULL::jsonb ELSE woc.by_domain -> r.domain END AS official_owner_entry,
            (woc.by_domain IS NOT NULL) AS owner_cache_warm,
            df.domain_created_at,
            df.domain_expires_at,
            CASE
              WHEN r.is_linkless THEN NULL::int
              WHEN df.domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 86400))::int
              ELSE df.age_days
            END AS age_days,
            CASE
              WHEN r.is_linkless THEN NULL::numeric
              WHEN df.domain_created_at IS NOT NULL THEN LEAST(999.99, ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 31557600)::numeric, 2))
              ELSE df.age_years
            END AS age_years,
            CASE
              WHEN r.is_linkless THEN 'organic_unlinked'
              ELSE COALESCE(NULLIF(df.age_status, 'unchecked'), NULLIF(df.lookup_status, 'pending'), df.age_status, 'unchecked')
            END AS age_status,
            CASE
              WHEN r.is_linkless THEN 'organic_unlinked'
              ELSE COALESCE(df.ad_network, 'unchecked')
            END AS ad_network,
            df.ad_manager_domain,
            df.primary_pub_id,
            df.previous_ad_network,
            df.ad_switched_at,
            COALESCE(df.ad_network_history, '[]'::jsonb) AS ad_network_history,
            CASE
              WHEN r.is_linkless THEN 'organic_unlinked'
              ELSE COALESCE(df.ads_txt_status, 'pending')
            END AS ads_txt_status
          FROM rollup_union r
          LEFT JOIN domain_facts df ON r.is_linkless = FALSE AND df.domain = r.domain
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
        savesFilter: normFilters.savesFilter,
        velocityFilter: normFilters.velocityFilter,
        minSaves: normFilters.minSaves,
        minVelocity: normFilters.minVelocity,
        sizeFilter,
        logicMode,
        sortBy,
        limit,
        offset
      });

      const rawRows = await execComposedSql(sql, ['', ', ', ''], rollupSrcSql, filterAndSort);

      if (rawRows && rawRows.length > 0) {
        const { rows, creatorStatusMap } = await hydrateRowsWithWarmOwnersAndCreatorStatuses(sql, wid, rawRows);
        return formatDomainsLeaderboardResponse(rows, {
          page,
          limit,
          includeCatalogOnly: true,
          cached: true,
          creatorStatusMap
        });
      }

      const [countCheck] = await sql`
        SELECT 1 FROM (
          SELECT 1 FROM domain_intelligence_rollup WHERE workspace_id = ${wid}
          UNION ALL
          SELECT 1 FROM workspace_linkless_rollup WHERE workspace_id = ${wid}
        ) t LIMIT 1;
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
      if (isFatalPgSqlError(fastErr)) throw fastErr;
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
