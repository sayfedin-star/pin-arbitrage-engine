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
} from './domain-constants.mjs';
import {
  WS_DOMAIN_OWNERS_CACHE_KIND,
  WS_DOMAIN_OWNERS_COUNTRY,
  buildRollupOwnerSignalsCtesFrag
} from './domain-official-owners-cache.mjs';
import {
  sqlFrag,
  execComposedSql,
  normalizeDomainType,
  buildWorkspaceScopedRawOccurrencesSql
} from './rollup-workspace-scope.mjs';

export { sqlFrag, execComposedSql, normalizeDomainType };

const FPD_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('fpd.domain')]);
const WW_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('ww.entity_key')]);
const ELIGIBLE_WP_DOMAIN_FRAG = sqlFrag([eligibleExternalDomainWhereSql('wp.domain')]);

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
        AND LOWER(${a}.domain) <> 'uploaded by user'
        AND df.ad_switched_at IS NOT NULL
        AND df.previous_ad_network IS NOT NULL
        AND df.ad_network IS NOT NULL
        AND LOWER(df.previous_ad_network) <> LOWER(df.ad_network)
        AND LOWER(df.previous_ad_network) NOT IN ('', 'unchecked', 'pending', 'failed', 'protected', 'organic_unlinked', 'unmonetized', 'affiliate_only', 'unknown', 'none', 'error')
        AND LOWER(df.ad_network) NOT IN ('', 'unchecked', 'pending', 'failed', 'protected', 'organic_unlinked', 'unmonetized', 'affiliate_only', 'unknown', 'none', 'error')
      )
      OR (${adNetwork} = 'unchecked' AND LOWER(${a}.domain) <> 'uploaded by user' AND (df.ad_network IS NULL OR df.ad_network = 'unchecked'))
      OR (LOWER(${a}.domain) <> 'uploaded by user' AND df.ad_network = ${adNetwork})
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
  const normalizedAllowed = Array.isArray(allowedDomains)
    ? Array.from(new Set(allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)))
    : [];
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

  if (mode === 'rollup') {
    return sqlFrag`
      UNION ALL
      SELECT
        ${wid}::int AS workspace_id,
        wp.domain,
        0::int AS total_pins,
        0::int AS catalog_only_pins,
        0::int AS unique_urls,
        NULL::numeric AS pins_per_url,
        0::int AS active_serp_pins,
        0::int AS top3_pins,
        0::int AS top10_pins,
        0::int AS rank_11_50_pins,
        0::int AS displaced_pins,
        NULL::int AS best_rank,
        NULL::numeric AS avg_rank,
        0::numeric AS visibility_score,
        0::bigint AS total_saves,
        0::numeric AS avg_saves,
        0::bigint AS total_repins,
        NULL::numeric AS daily_saves_velocity,
        NULL::numeric AS avg_velocity,
        0::int AS accounts_count,
        '[]'::jsonb AS sample_accounts,
        0::numeric AS decay_rate_pct,
        0::numeric AS arbitrage_score
      FROM (
        ${explicitSourceSql}
      ) wp
      WHERE ${ELIGIBLE_WP_DOMAIN_FRAG}
        AND NOT (POSITION('pin' IN LOWER(wp.domain)) > 0 AND wp.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND (${searchPattern}::text IS NULL OR wp.domain LIKE LOWER(${searchPattern}) ESCAPE '\\')
        ${allowedFilterSql}
        AND NOT EXISTS (
          SELECT 1 FROM domain_intelligence_rollup dir
          WHERE dir.workspace_id = ${wid}
            AND REGEXP_REPLACE(LOWER(dir.domain), '^www\\.', '') = wp.domain
        )
    `;
  }

  return sqlFrag`
    UNION ALL
    SELECT
      wp.domain AS domain,
      0::int AS total_pins,
      0::int AS catalog_only_pins,
      0::int AS unique_urls,
      NULL::numeric AS pins_per_url,
      0::int AS active_serp_pins,
      0::int AS top3_pins,
      0::int AS top10_pins,
      0::int AS rank_11_50_pins,
      0::int AS displaced_pins,
      NULL::int AS best_rank,
      NULL::numeric AS avg_rank,
      0::numeric AS visibility_score,
      0::bigint AS total_saves,
      0::numeric AS avg_saves,
      0::bigint AS total_repins,
      NULL::numeric AS daily_saves_velocity,
      NULL::numeric AS avg_velocity,
      0::int AS accounts_count,
      ARRAY[]::text[] AS sample_accounts
    FROM (
      ${explicitSourceSql}
    ) wp
    WHERE ${ELIGIBLE_WP_DOMAIN_FRAG}
      AND NOT (POSITION('pin' IN LOWER(wp.domain)) > 0 AND wp.domain ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      AND (${searchPattern}::text IS NULL OR wp.domain LIKE LOWER(${searchPattern}) ESCAPE '\\')
      ${allowedFilterSql}
      AND NOT EXISTS (
        SELECT 1 FROM deduped_pins dp2
        WHERE REGEXP_REPLACE(LOWER(dp2.clean_domain), '^www\\.', '') = wp.domain
      )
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
  const cleanDomainType = normalizeDomainType(domainType);
  const normalizedAllowed = Array.isArray(allowedDomains)
    ? allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)
    : [];
  const allowedDomainsFilterSql = !forRollupRefresh && normalizedAllowed.length > 0
    ? sqlFrag`AND REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') = ANY(${normalizedAllowed}::text[])`
    : sqlFrag``;

  const domainTypeFilterSql = !forRollupRefresh && cleanDomainType !== 'all'
    ? (cleanDomainType === 'linkless'
      ? sqlFrag`AND LOWER(clean_domain) = 'uploaded by user'`
      : sqlFrag`AND LOWER(clean_domain) <> 'uploaded by user'`)
    : sqlFrag``;

  const rawOccurrencesSql = buildWorkspaceScopedRawOccurrencesSql({
    wid,
    fId: forRollupRefresh ? null : fId,
    kId: forRollupRefresh ? null : kId,
    pillar: forRollupRefresh ? 'all' : pillar
  });

  const dedupWhereSql = forRollupRefresh
    ? sqlFrag`
        WHERE clean_domain IS NOT NULL
          AND clean_domain <> ''
          AND NOT (POSITION('pin' IN LOWER(clean_domain)) > 0 AND REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      `
    : sqlFrag`
        WHERE clean_domain IS NOT NULL
          AND clean_domain <> ''
          AND NOT (POSITION('pin' IN LOWER(clean_domain)) > 0 AND REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          AND (${searchPattern}::text IS NULL OR LOWER(clean_domain) LIKE LOWER(${searchPattern}) ESCAPE '\\')
          ${domainTypeFilterSql}
          ${allowedDomainsFilterSql}
      `;

  const havingSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`HAVING COUNT(*) >= ${minPins}`;

  const zeroPinExplicitSql = !forRollupRefresh && wid !== null && kId === null && minPins <= 1 && (pillar === 'all' || !pillar)
    ? buildZeroPinExplicitDomainsUnionSql({
        wid,
        fId,
        searchPattern,
        domainType: cleanDomainType,
        allowedDomains,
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

  const officialOwnerSelectSql = includeWsOwnerCache
    ? sqlFrag`,
        woc.by_domain -> REGEXP_REPLACE(LOWER(da.domain), '^www\\.', '') AS official_owner_entry,
        (woc.by_domain IS NOT NULL) AS owner_cache_warm`
    : sqlFrag``;

  const officialOwnerJoinSql = includeWsOwnerCache
    ? sqlFrag`LEFT JOIN ws_owner_cache woc ON TRUE`
    : sqlFrag``;

  return sqlFrag`
    WITH raw_occurrences AS MATERIALIZED (
      ${rawOccurrencesSql}
    ),
    deduped_pins AS MATERIALIZED (
      SELECT
        clean_domain,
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
        (ARRAY_AGG(ranked_accts.username ORDER BY ranked_accts.acct_saves DESC, ranked_accts.acct_pins DESC, ranked_accts.username ASC))[1:5] AS sample_accounts
      FROM (
        SELECT
          dp.clean_domain AS domain,
          dp.username,
          COALESCE(SUM(dp.saves), 0)::bigint AS acct_saves,
          COUNT(*)::int AS acct_pins
        FROM deduped_pins dp
        WHERE dp.username IS NOT NULL
          AND dp.username <> ''
          AND dp.username NOT LIKE 'preview\\_%' ESCAPE '\\'
        GROUP BY dp.clean_domain, dp.username
      ) ranked_accts
      GROUP BY ranked_accts.domain
    ),
    domain_agg AS (
      SELECT
        dp.clean_domain AS domain,
        COUNT(*)::int AS total_pins,
        0::int AS catalog_only_pins,
        CASE
          WHEN LOWER(dp.clean_domain) = 'uploaded by user' THEN 0
          ELSE GREATEST(1, COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/'))::int
        END AS unique_urls,
        CASE
          WHEN LOWER(dp.clean_domain) = 'uploaded by user' THEN NULL::numeric
          ELSE ROUND(
            COUNT(*)::numeric /
            GREATEST(1, COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/')),
            2
          )
        END AS pins_per_url,
        COUNT(*) FILTER (WHERE dp.best_serp_rank IS NOT NULL)::int AS active_serp_pins,
        COUNT(*) FILTER (WHERE dp.best_serp_rank <= 3)::int AS top3_pins,
        COUNT(*) FILTER (WHERE dp.best_serp_rank <= 10)::int AS top10_pins,
        COUNT(*) FILTER (WHERE dp.best_serp_rank > 10 AND dp.best_serp_rank <= 50)::int AS rank_11_50_pins,
        COUNT(*) FILTER (WHERE dp.is_displaced_only = TRUE AND dp.is_serp_ranked = TRUE)::int AS displaced_pins,
        MIN(dp.best_serp_rank)::int AS best_rank,
        ROUND(AVG(dp.best_serp_rank), 1) AS avg_rank,
        ROUND(
          (
            (COUNT(*) FILTER (WHERE dp.best_serp_rank <= 3) * 100) +
            (COUNT(*) FILTER (WHERE dp.best_serp_rank > 3 AND dp.best_serp_rank <= 10) * 45) +
            (COUNT(*) FILTER (WHERE dp.best_serp_rank > 10 AND dp.best_serp_rank <= 50) * 12)
          )::numeric,
          1
        ) AS visibility_score,
        COALESCE(SUM(dp.saves), 0)::bigint AS total_saves,
        ROUND(COALESCE(AVG(dp.saves) FILTER (WHERE dp.is_hydrated = TRUE AND dp.saves IS NOT NULL), 0), 1) AS avg_saves,
        COALESCE(SUM(dp.repins), 0)::bigint AS total_repins,
        CASE
          WHEN COUNT(*) FILTER (WHERE dp.velocity IS NOT NULL) = 0 THEN ${unmeasuredVelSql}
          ELSE ROUND(COALESCE(SUM(dp.velocity) FILTER (WHERE dp.velocity > 0), 0), 2)
        END AS daily_saves_velocity,
        CASE
          WHEN COUNT(*) FILTER (WHERE dp.velocity IS NOT NULL) = 0 THEN ${unmeasuredVelSql}
          ELSE ROUND(COALESCE(SUM(dp.velocity) FILTER (WHERE dp.velocity > 0), 0), 2)
        END AS avg_velocity,
        COUNT(DISTINCT dp.username) FILTER (WHERE dp.username IS NOT NULL AND dp.username <> '')::int AS accounts_count,
        COALESCE(dsa.sample_accounts, ARRAY[]::text[]) AS sample_accounts
      FROM deduped_pins dp
      LEFT JOIN domain_sample_accounts dsa ON dsa.domain = dp.clean_domain
      GROUP BY dp.clean_domain, dsa.sample_accounts
      ${havingSql}
      ${zeroPinExplicitSql}
    )${dynamicOwnerCtesSql}${wsOwnerCacheCteSql},
    enriched AS (
      SELECT
        da.*,
        df.domain_created_at,
        df.domain_expires_at,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN NULL::int
          WHEN df.domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 86400))::int
          ELSE df.age_days
        END AS age_days,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN NULL::numeric
          WHEN df.domain_created_at IS NOT NULL THEN LEAST(999.99, ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 31557600)::numeric, 2))
          ELSE df.age_years
        END AS age_years,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN 'organic_unlinked'
          ELSE COALESCE(NULLIF(df.age_status, 'unchecked'), NULLIF(df.lookup_status, 'pending'), df.age_status, 'unchecked')
        END AS age_status,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN 'organic_unlinked'
          ELSE COALESCE(df.ad_network, 'unchecked')
        END AS ad_network,
        df.ad_manager_domain,
        df.primary_pub_id,
        df.previous_ad_network,
        df.ad_switched_at,
        COALESCE(df.ad_network_history, '[]'::jsonb) AS ad_network_history,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN 'organic_unlinked'
          ELSE COALESCE(df.ads_txt_status, 'pending')
        END AS ads_txt_status,
        ROUND(
          (da.displaced_pins::numeric / GREATEST(1, da.active_serp_pins + da.displaced_pins)) * 100,
          1
        ) AS decay_rate_pct,
        ROUND(
          (
            (GREATEST(0.5, da.visibility_score) * LN(GREATEST(10, da.total_saves)::numeric)) /
            GREATEST(
              0.25,
              COALESCE(
                CASE WHEN df.domain_created_at IS NOT NULL THEN (EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - df.domain_created_at)) / 31557600)::numeric ELSE NULL END,
                df.age_years,
                2.5
              )
            )
          )::numeric,
          2
        ) AS arbitrage_score${dynamicOwnerSelectSql}${officialOwnerSelectSql}
      FROM domain_agg da
      LEFT JOIN domain_facts df ON df.domain = da.domain
      ${dynamicOwnerJoinSql}
      ${officialOwnerJoinSql}
      ${enrichedWhereSql}
    )
  `;
}
