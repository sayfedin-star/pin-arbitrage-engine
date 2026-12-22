/**
 * src/modules/domains/rollup-sql-builders.mjs
 *
 * SSOT Domain Aggregation CTE Builder (`buildDomainAggregationCtes`) over
 * workspace-scoped pins (`rollup-workspace-scope.mjs`) and shared `domain_facts (domain)`.
 *
 * Key V6 Phase 3B invariants:
 * - Zero `COALESCE(NULLIF(ranked, 0), total)` SERP-cliff collapse (`F-37`)
 * - `avg_saves` computed strictly over hydrated pins (`is_hydrated = TRUE`)
 * - `uploaded by user` (linkless) has `unique_urls = 0`, `pins_per_url = NULL` (`F-46`)
 * - Excludes ONLY Pinterest internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`)
 * - Zero handle-substring brand-guessing heuristics in `sample_accounts` (strictly cumulative saves DESC;
 *   verified official owner prioritized deterministically via Layer-0 ownership)
 * - Zero-DDL velocity sentinel (`-1` during rollup materialization, `NULL` on live reads) whenever
 *   zero discovered pins have measured post-anchor velocity; `0` ONLY when >=1 pin measured summing to `0`
 * - Dynamic scoped live reads evaluate pin-level `domain_official_user` + verified `competitor_profiles` directly
 */

import { parseStrictPositiveInt as parseOptionalWorkspaceId } from '../../lib/validators.mjs';
import {
  PINTEREST_INTERNAL_DOMAIN_SQL_REGEX,
  canonicalExternalDomainSqlExpr,
  eligibleExternalDomainWhereSql
} from '../../domain/pin-intelligence-domain.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  buildRollupOwnerSignalsCtesFrag
} from './domain-official-owners-cache.mjs';
import { sqlFrag } from '../../lib/sql-fragments.mjs';
import {
  normalizeDomainType,
  sqlLikeMatchesLinkless,
  buildWorkspaceScopedRawOccurrencesSql
} from './rollup-workspace-scope.mjs';

export { normalizeDomainType, sqlLikeMatchesLinkless };

const FPD_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('fpd.domain')]);
const WW_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ww.entity_key')]);
const ELIGIBLE_WP_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('wp.domain')]);

const INVALID_AD_SWITCH_STATUSES_SQL = sqlFrag`('', 'unchecked', 'pending', 'failed', 'protected', 'organic_unlinked', 'unmonetized', 'affiliate_only', 'unknown', 'none', 'error')`;

/**
 * Single Source of Truth (SSOT) ad-network WHERE predicate fragment shared by
 * BOTH the live CTE path (`buildDomainAggregationCtes`, alias `da`) and the rollup fast-path
 * (`listDomainsIntelligenceFast`, alias `r`).
 * Authentic `switched` matches ONLY transitions between two distinct resolved ad networks.
 */
export function buildDomainAdWhereSql({
  adNetwork = 'all',
  alias = 'da'
}) {
  const a = alias === 'r' ? sqlFrag`r` : sqlFrag`da`;
  return sqlFrag`
    (
      ${adNetwork} = 'all'
      OR (
        ${adNetwork} = 'switched'
        AND COALESCE(${a}.is_linkless, FALSE) = FALSE
        AND df.ad_switched_at IS NOT NULL
        AND df.previous_ad_network IS NOT NULL
        AND df.ad_network IS NOT NULL
        AND LOWER(df.previous_ad_network) <> LOWER(df.ad_network)
        AND LOWER(df.previous_ad_network) NOT IN ${INVALID_AD_SWITCH_STATUSES_SQL}
        AND LOWER(df.ad_network) NOT IN ${INVALID_AD_SWITCH_STATUSES_SQL}
      )
      OR (${adNetwork} = 'unchecked' AND COALESCE(${a}.is_linkless, FALSE) = FALSE AND (df.ad_network IS NULL OR df.ad_network = 'unchecked'))
      OR (COALESCE(${a}.is_linkless, FALSE) = FALSE AND df.ad_network = ${adNetwork})
    )
  `;
}

/**
 * Builds an optional `UNION ALL` fragment projecting explicitly watchlisted (`workspace_watchlist`)
 * and pinned (`folder_pinned_domains`) domains with 0 discovered pins as fresh zero-count rows
 * (with `NULL` unmeasured velocity — never fake `0`).
 */
export function buildZeroPinExplicitDomainsUnionSql({
  wid,
  fId = null,
  searchPattern = null,
  domainType = 'all',
  allowedDomains = null,
  mode = 'cte'
}) {
  const cleanType = normalizeDomainType(domainType);
  if (!wid || cleanType === 'linkless') return sqlFrag``;
  const rawAllowed = Array.isArray(allowedDomains)
    ? allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)
    : [];
  const normalizedAllowed = Array.from(new Set(rawAllowed.filter((d) => d !== 'uploaded by user')));
  if (rawAllowed.length > 0 && normalizedAllowed.length === 0) return sqlFrag``;
  const allowedFilterSql = normalizedAllowed.length > 0
    ? sqlFrag`AND wp.domain = ANY(${normalizedAllowed}::text[])`
    : sqlFrag``;

  const explicitSourceSql = fId !== null
    ? sqlFrag`
        SELECT DISTINCT ${FPD_CANON_DOMAIN_FRAG} AS domain
        FROM folder_pinned_domains fpd
        WHERE fpd.workspace_id = ${wid} AND fpd.folder_id = ${fId} AND fpd.domain IS NOT NULL
      `
    : sqlFrag`
        SELECT DISTINCT ${WW_CANON_DOMAIN_FRAG} AS domain
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND ww.entity_key IS NOT NULL
        UNION
        SELECT DISTINCT ${FPD_CANON_DOMAIN_FRAG} AS domain
        FROM folder_pinned_domains fpd
        WHERE fpd.workspace_id = ${wid} AND fpd.domain IS NOT NULL
      `;

  const isRollup = mode === 'rollup';
  const headColsSql = isRollup
    ? sqlFrag`${wid}::int AS workspace_id, wp.domain, FALSE AS is_linkless,`
    : sqlFrag`wp.domain AS domain, FALSE AS is_linkless,`;
  const tailColsSql = isRollup
    ? sqlFrag`'[]'::jsonb AS sample_accounts, 0::numeric AS decay_rate_pct, 0::int AS unique_keywords, 0::int AS unique_boards`
    : sqlFrag`ARRAY[]::text[] AS sample_accounts, 0::int AS unique_keywords, 0::int AS unique_boards`;
  const notExistsSql = isRollup
    ? sqlFrag`NOT EXISTS (SELECT 1 FROM domain_intelligence_rollup dir WHERE dir.workspace_id = ${wid} AND dir.domain = wp.domain AND dir.total_pins >= 1)`
    : sqlFrag`NOT EXISTS (SELECT 1 FROM deduped_pins dp2 WHERE dp2.is_linkless = FALSE AND dp2.clean_domain = wp.domain)`;

  return sqlFrag`
    UNION ALL
    SELECT
      ${headColsSql}
      0::int AS total_pins, 0::int AS catalog_only_pins, 0::int AS unique_urls, NULL::numeric AS pins_per_url,
      0::int AS active_serp_pins, 0::int AS top3_pins, 0::int AS top10_pins, 0::int AS rank_11_50_pins, 0::int AS displaced_pins,
      NULL::int AS best_rank, NULL::numeric AS avg_rank, 0::numeric AS visibility_score,
      0::bigint AS total_saves, 0::numeric AS avg_saves, 0::bigint AS total_repins,
      NULL::numeric AS daily_saves_velocity, NULL::numeric AS avg_velocity, 0::int AS accounts_count,
      ${tailColsSql}
    FROM (${explicitSourceSql}) wp
    WHERE ${ELIGIBLE_WP_DOMAIN_FRAG}
      AND NOT (POSITION('pin' IN LOWER(wp.domain)) > 0 AND wp.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      AND (${searchPattern}::text IS NULL OR wp.domain LIKE LOWER(${searchPattern}) ESCAPE '\\')
      ${allowedFilterSql}
      AND ${notExistsSql}
  `;
}

/**
 * Shared SSOT Domain Aggregation CTE Builder (`raw_occurrences`, `deduped_pins`,
 * `domain_sample_accounts`, `domain_agg`, `enriched`) used by both
 * `listDomainsIntelligence` and `refreshDomainIntelligenceRollup`.
 */
export function buildDomainAggregationCtes({
  fId = null,
  kId = null,
  workspaceId = null,
  pillar = 'all',
  domainType = 'all',
  searchPattern = null,
  minPins = 1,
  adNetwork = 'all',
  allowedDomains = null,
  referenceTime,
  forRollupRefresh = false
}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  const effFid = forRollupRefresh ? null : fId;
  const effKid = forRollupRefresh ? null : kId;
  const cleanDomainType = normalizeDomainType(domainType);
  const rawAllowed = Array.isArray(allowedDomains)
    ? allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)
    : [];
  const allowLinkless = rawAllowed.includes('uploaded by user');
  const externalAllowed = Array.from(new Set(rawAllowed.filter((d) => d !== 'uploaded by user')));
  const allowedDomainsFilterSql = !forRollupRefresh && rawAllowed.length > 0
    ? (allowLinkless && externalAllowed.length > 0
      ? sqlFrag`AND (is_linkless = TRUE OR clean_domain = ANY(${externalAllowed}::text[]))`
      : (allowLinkless
        ? sqlFrag`AND is_linkless = TRUE`
        : sqlFrag`AND (is_linkless = FALSE AND clean_domain = ANY(${externalAllowed}::text[]))`))
    : sqlFrag``;

  const domainTypeFilterSql = !forRollupRefresh && cleanDomainType !== 'all'
    ? (cleanDomainType === 'linkless'
      ? sqlFrag`AND is_linkless = TRUE`
      : sqlFrag`AND COALESCE(is_linkless, FALSE) = FALSE`)
    : sqlFrag``;

  const rawOccurrencesSql = buildWorkspaceScopedRawOccurrencesSql({
    wid,
    fId: effFid,
    kId: effKid,
    pillar: forRollupRefresh ? 'all' : pillar
  });

  const lowerSearch = searchPattern ? String(searchPattern).toLowerCase() : null;
  const searchFilterSql = !forRollupRefresh && lowerSearch !== null
    ? (sqlLikeMatchesLinkless(lowerSearch)
      ? sqlFrag`AND (is_linkless = TRUE OR clean_domain LIKE ${lowerSearch} ESCAPE '\\')`
      : sqlFrag`AND (is_linkless = FALSE AND clean_domain LIKE ${lowerSearch} ESCAPE '\\')`)
    : sqlFrag``;
  const dedupWhereSql = sqlFrag`
    WHERE (
      (clean_domain IS NOT NULL AND clean_domain <> '' AND NOT (POSITION('pin' IN clean_domain) > 0 AND clean_domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))
      OR is_linkless = TRUE
    )
    ${forRollupRefresh ? sqlFrag`` : sqlFrag`${searchFilterSql} ${domainTypeFilterSql} ${allowedDomainsFilterSql}`}
  `;

  const havingSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`HAVING COUNT(*) >= ${minPins}`;

  const zeroPinExplicitSql = wid !== null && (forRollupRefresh || (kId === null && minPins <= 1 && (pillar === 'all' || !pillar)))
    ? buildZeroPinExplicitDomainsUnionSql({
        wid,
        fId: effFid,
        searchPattern: forRollupRefresh ? null : searchPattern,
        domainType: forRollupRefresh ? 'all' : cleanDomainType,
        allowedDomains: forRollupRefresh ? null : allowedDomains,
        mode: 'cte'
      })
    : sqlFrag``;

  const enrichedWhereSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`
        WHERE ${buildDomainAdWhereSql({
          adNetwork,
          alias: 'da'
        })}
      `;

  const unmeasuredVelSql = forRollupRefresh ? sqlFrag`-1::numeric` : sqlFrag`NULL::numeric`;
  const includeDynamicOwnerSignals = !forRollupRefresh;
  const includeWsOwnerCache = !forRollupRefresh && wid !== null;

  const dynamicOwnerCtesSql = includeDynamicOwnerSignals
    ? sqlFrag`,
    ${buildRollupOwnerSignalsCtesFrag({ sourceCteName: 'domain_agg' })}`
    : sqlFrag``;

  const wsOwnerCacheCteSql = includeWsOwnerCache
    ? sqlFrag`,
    ws_owner_cache AS (
      SELECT payload->'by_domain' AS by_domain
      FROM trends_cache
      WHERE cache_kind = ${WS_DOMAIN_OWNERS_CACHE_KIND}
        AND country = ${WS_DOMAIN_OWNERS_COUNTRY}
        AND filter_key = ${String(wid)}
        AND expires_at > NOW()
      LIMIT 1
    )`
    : sqlFrag``;

  const dynamicOwnerSelectSql = includeDynamicOwnerSignals
    ? sqlFrag`,
        COALESCE(po.pin_official_users, '[]'::jsonb) AS pin_official_users,
        COALESCE(pv.profile_verified_owners, '[]'::jsonb) AS profile_verified_owners`
    : sqlFrag``;

  const dynamicOwnerJoinSql = includeDynamicOwnerSignals
    ? sqlFrag`
      LEFT JOIN pin_official_agg po ON po.domain = da.domain
      LEFT JOIN profile_verified_agg pv ON pv.domain = da.domain`
    : sqlFrag``;

  const officialOwnerSelectSql = sqlFrag``;
  const officialOwnerJoinSql = sqlFrag``;

  return sqlFrag`
    WITH raw_occurrences AS MATERIALIZED (
      ${rawOccurrencesSql}
    ),
    deduped_pins AS MATERIALIZED (
      SELECT
        clean_domain,
        COALESCE(is_linkless, FALSE) AS is_linkless,
        board_key,
        pin_id,
        active_rank AS best_serp_rank,
        (COALESCE(is_displaced, FALSE) AND active_rank IS NULL) AS is_displaced_only,
        is_serp_ranked,
        is_tracked,
        is_hydrated,
        saves::bigint AS saves,
        repins::bigint AS repins,
        velocity::numeric AS velocity,
        NULLIF(username, '') AS username,
        COALESCE(NULLIF(url_slug, '/'), '/') AS url_slug,
        COALESCE(creative_signature, pin_id) AS creative_signature
      FROM raw_occurrences
      ${dedupWhereSql}
    ),
    domain_sample_accounts AS (
      SELECT
        ranked_accts.domain,
        ranked_accts.is_linkless,
        (ARRAY_AGG(ranked_accts.username ORDER BY ranked_accts.acct_saves DESC, ranked_accts.acct_pins DESC, ranked_accts.username ASC))[1:5] AS sample_accounts
      FROM (
        SELECT
          dp.clean_domain AS domain,
          dp.is_linkless,
          dp.username,
          COALESCE(SUM(dp.saves), 0)::bigint AS acct_saves,
          COUNT(*)::int AS acct_pins
        FROM deduped_pins dp
        WHERE dp.username IS NOT NULL
          AND dp.username <> ''
          AND dp.username NOT LIKE 'preview\\_%' ESCAPE '\\'
        GROUP BY dp.clean_domain, dp.is_linkless, dp.username
      ) ranked_accts
      GROUP BY ranked_accts.domain, ranked_accts.is_linkless
    ),
    domain_agg AS (
      SELECT
        dp.clean_domain AS domain,
        dp.is_linkless,
        COUNT(*)::int AS total_pins,
        0::int AS catalog_only_pins,
        CASE WHEN dp.is_linkless THEN 0 ELSE GREATEST(1, COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/'))::int END AS unique_urls,
        CASE
          WHEN dp.is_linkless THEN NULL::numeric
          ELSE LEAST(9999.99, GREATEST(0::numeric, ROUND(COUNT(*)::numeric / GREATEST(1, COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/')), 2)))
        END AS pins_per_url,
        COUNT(*) FILTER (WHERE dp.best_serp_rank IS NOT NULL)::int AS active_serp_pins,
        COUNT(*) FILTER (WHERE dp.best_serp_rank <= 3)::int AS top3_pins,
        COUNT(*) FILTER (WHERE dp.best_serp_rank <= 10)::int AS top10_pins,
        COUNT(*) FILTER (WHERE dp.best_serp_rank > 10 AND dp.best_serp_rank <= 50)::int AS rank_11_50_pins,
        COUNT(*) FILTER (WHERE dp.is_displaced_only = TRUE AND dp.is_serp_ranked = TRUE)::int AS displaced_pins,
        MIN(dp.best_serp_rank)::int AS best_rank,
        CASE WHEN AVG(dp.best_serp_rank) IS NULL THEN NULL::numeric ELSE LEAST(999.99, GREATEST(0::numeric, ROUND(AVG(dp.best_serp_rank), 1))) END AS avg_rank,
        LEAST(9999999999.99, GREATEST(0::numeric, ROUND(((COUNT(*) FILTER (WHERE dp.best_serp_rank <= 3) * 100) + (COUNT(*) FILTER (WHERE dp.best_serp_rank > 3 AND dp.best_serp_rank <= 10) * 45) + (COUNT(*) FILTER (WHERE dp.best_serp_rank > 10 AND dp.best_serp_rank <= 50) * 12))::numeric, 1))) AS visibility_score,
        COALESCE(SUM(dp.saves), 0)::bigint AS total_saves,
        LEAST(9999999999.99, GREATEST(0::numeric, ROUND(COALESCE(AVG(dp.saves) FILTER (WHERE dp.is_hydrated = TRUE AND dp.saves IS NOT NULL), 0), 1))) AS avg_saves,
        COALESCE(SUM(dp.repins), 0)::bigint AS total_repins,
        CASE
          WHEN COUNT(*) FILTER (WHERE dp.velocity IS NOT NULL) = 0 THEN ${unmeasuredVelSql}
          ELSE LEAST(99999999.99, GREATEST(0::numeric, ROUND(COALESCE(SUM(dp.velocity) FILTER (WHERE dp.velocity > 0), 0), 2)))
        END AS daily_saves_velocity,
        CASE
          WHEN COUNT(*) FILTER (WHERE dp.velocity IS NOT NULL) = 0 THEN ${unmeasuredVelSql}
          ELSE LEAST(99999999.99, GREATEST(0::numeric, ROUND(COALESCE(AVG(GREATEST(dp.velocity, 0)) FILTER (WHERE dp.velocity IS NOT NULL), 0)::numeric, 2)))::double precision
        END AS avg_velocity,
        COUNT(DISTINCT dp.username) FILTER (WHERE dp.username IS NOT NULL AND dp.username <> '')::int AS accounts_count,
        COALESCE(dsa.sample_accounts, ARRAY[]::text[]) AS sample_accounts,
        CASE
          WHEN dp.is_linkless = FALSE THEN 0
          WHEN ${effKid}::int IS NOT NULL THEN CASE WHEN COUNT(*) FILTER (WHERE dp.is_serp_ranked) > 0 THEN 1 ELSE 0 END
          ELSE COALESCE((
            SELECT COUNT(DISTINCT ksp.keyword_id)::int
            FROM deduped_pins dp_lk
            JOIN keyword_serp_positions ksp ON ksp.pin_id = dp_lk.pin_id
            WHERE dp_lk.is_linkless = TRUE
              AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
              AND (${effFid}::int IS NULL OR ksp.keyword_id IN (SELECT kfi.keyword_id FROM keyword_folder_items kfi WHERE kfi.folder_id = ${effFid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})))
              AND (${wid}::int IS NULL OR ${effFid}::int IS NOT NULL OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id) OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${wid}))
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          ), 0)
        END AS unique_keywords,
        COUNT(DISTINCT dp.board_key) FILTER (WHERE dp.is_linkless = TRUE AND dp.board_key IS NOT NULL)::int AS unique_boards
      FROM deduped_pins dp
      LEFT JOIN domain_sample_accounts dsa ON dsa.is_linkless = dp.is_linkless AND (dp.is_linkless = TRUE OR dsa.domain = dp.clean_domain)
      GROUP BY dp.clean_domain, dp.is_linkless, dsa.sample_accounts
      ${havingSql}
      ${zeroPinExplicitSql}
    )${dynamicOwnerCtesSql}${wsOwnerCacheCteSql},
    enriched AS (
      SELECT
        da.*,
        df.domain_created_at,
        df.domain_expires_at,
        CASE
          WHEN da.is_linkless THEN NULL::int
          WHEN df.domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 86400))::int
          ELSE df.age_days
        END AS age_days,
        CASE
          WHEN da.is_linkless THEN NULL::numeric
          WHEN df.domain_created_at IS NOT NULL THEN LEAST(999.99, GREATEST(0::numeric, ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 31557600)::numeric, 2)))
          ELSE df.age_years
        END AS age_years,
        CASE WHEN da.is_linkless THEN 'organic_unlinked' ELSE COALESCE(NULLIF(df.age_status, 'unchecked'), NULLIF(df.lookup_status, 'pending'), df.age_status, 'unchecked') END AS age_status,
        CASE WHEN da.is_linkless THEN 'organic_unlinked' ELSE COALESCE(df.ad_network, 'unchecked') END AS ad_network,
        df.ad_manager_domain,
        df.primary_pub_id,
        df.previous_ad_network,
        df.ad_switched_at,
        COALESCE(df.ad_network_history, '[]'::jsonb) AS ad_network_history,
        CASE WHEN da.is_linkless THEN 'organic_unlinked' ELSE COALESCE(df.ads_txt_status, 'pending') END AS ads_txt_status,
        LEAST(100.0, GREATEST(0.0, ROUND((da.displaced_pins::numeric / GREATEST(1, da.active_serp_pins + da.displaced_pins)) * 100, 1))) AS decay_rate_pct${dynamicOwnerSelectSql}${officialOwnerSelectSql}
      FROM domain_agg da
      LEFT JOIN domain_facts df ON da.is_linkless = FALSE AND df.domain = da.domain
      ${dynamicOwnerJoinSql}
      ${officialOwnerJoinSql}
      ${enrichedWhereSql}
    )
  `;
}
