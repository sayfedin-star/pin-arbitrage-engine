/**
 * src/modules/domains/rollup-sql-builders.mjs
 *
 * SSOT Domain Aggregation CTE Builder (`buildDomainAggregationCtes`) over
 * workspace-scoped pins (`rollup-workspace-scope.mjs`) and shared `domain_facts (domain)`.
 *
 * Key V6 invariants:
 * - Zero `COALESCE(NULLIF(ranked, 0), total)` SERP-cliff collapse (`F-37`)
 * - `avg_saves` computed strictly over hydrated pins (`is_hydrated = TRUE`)
 * - `uploaded by user` (linkless) has `unique_urls = 0`, `pins_per_url = NULL` (`F-46`)
 * - Excludes ONLY Pinterest internal hosts (`pinterest.*`, `pinimg.*`, `pin.it`)
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';
import {
  sqlFrag,
  execComposedSql,
  normalizeDomainType,
  parseOptionalWorkspaceId,
  buildWorkspaceScopedRawOccurrencesSql
} from './rollup-workspace-scope.mjs';

export { sqlFrag, execComposedSql, normalizeDomainType };

/**
 * Single Source of Truth (SSOT) preset + ad-network WHERE predicate fragment shared by
 * BOTH the live CTE path (`buildDomainAggregationCtes`, alias `da`) and the rollup fast-path
 * (`listDomainsIntelligenceFast`, alias `r`), ensuring 100% identical filtering semantics
 * (including `baby_giants`, `cluster_push_signal`, `bleeding_giants`, and `decaying_monopoly`).
 */
export function buildDomainPresetAndAdWhereSql({
  preset = 'all',
  adNetwork = 'all',
  referenceTime,
  alias = 'da',
  isRollup = false
}) {
  const a = alias === 'r' ? sqlFrag`r` : sqlFrag`da`;
  const decayPctExpr = isRollup
    ? sqlFrag`r.decay_rate_pct`
    : sqlFrag`ROUND((da.displaced_pins::numeric / GREATEST(1, da.active_serp_pins + da.displaced_pins)) * 100, 1)`;
  const youngDomainExpr = sqlFrag`(
    LOWER(${a}.domain) <> 'uploaded by user'
    AND (
      df.domain_created_at >= ${referenceTime}::timestamptz - INTERVAL '2 years'
      OR (df.domain_created_at IS NULL AND df.age_years IS NOT NULL AND df.age_years <= 2.0)
    )
  )`;
  const highReachAccountExistsExpr = isRollup
    ? sqlFrag`EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.sample_accounts) = 'array' THEN r.sample_accounts ELSE '[]'::jsonb END) AS sa(uname)
        JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(sa.uname)
        WHERE COALESCE(cp.monthly_reach, 0) >= 100000
           OR COALESCE(cp.profile_views, 0) >= 100000
      )`
    : sqlFrag`EXISTS (
        SELECT 1 FROM competitor_profiles cp
        WHERE LOWER(cp.username) = ANY(COALESCE(da.sample_accounts, ARRAY[]::text[]))
          AND (COALESCE(cp.monthly_reach, 0) >= 100000 OR COALESCE(cp.profile_views, 0) >= 100000)
      )`;

  return sqlFrag`
    (
      ${preset} = 'all'
      OR (${preset} = 'baby_giants' AND ${youngDomainExpr} AND (${a}.top10_pins >= 1 OR ${a}.total_saves >= 1000))
      OR (${preset} = 'easy_arbitrage' AND ${a}.total_pins <= 25 AND (${a}.top10_pins >= 1 OR ${a}.daily_saves_velocity >= 5))
      OR (${preset} = 'bleeding_giants' AND ${a}.displaced_pins >= 3 AND ${decayPctExpr} >= 30.0)
      OR (${preset} = 'high_multipliers' AND ${a}.pins_per_url IS NOT NULL AND ${a}.pins_per_url >= 3.0)
      OR (${preset} = 'multi_account' AND ${a}.accounts_count >= 2)
      OR (${preset} = 'decaying_monopoly' AND ${a}.top10_pins >= 1 AND ${a}.total_saves >= 3000 AND (${a}.daily_saves_velocity <= 3.0 OR ${decayPctExpr} >= 25.0))
      OR (${preset} = 'cluster_push_signal' AND ${youngDomainExpr} AND (${a}.accounts_count >= 2 OR ${highReachAccountExistsExpr}))
    )
    AND (
      ${adNetwork} = 'all'
      OR (${adNetwork} = 'switched' AND df.ad_switched_at IS NOT NULL)
      OR (${adNetwork} = 'unchecked' AND LOWER(${a}.domain) <> 'uploaded by user' AND (df.ad_network IS NULL OR df.ad_network = 'unchecked'))
      OR (LOWER(${a}.domain) <> 'uploaded by user' AND df.ad_network = ${adNetwork})
    )
  `;
}

/**
 * Shared SSOT Domain Aggregation CTE Builder (`raw_occurrences`, `deduped_pins`, `domain_agg`, `enriched`)
 * used by both `listDomainsIntelligence` and `refreshDomainIntelligenceRollup`.
 */
export function buildDomainAggregationCtes({
  fId = null,
  kId = null,
  workspaceId = null,
  pillar = 'all',
  domainType = 'all',
  searchPattern = null,
  minPins = 1,
  preset = 'all',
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
          AND NOT (REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
      `
    : sqlFrag`
        WHERE clean_domain IS NOT NULL
          AND clean_domain <> ''
          AND NOT (REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
          AND (${searchPattern}::text IS NULL OR LOWER(clean_domain) LIKE LOWER(${searchPattern}) ESCAPE '\\')
          ${domainTypeFilterSql}
          ${allowedDomainsFilterSql}
      `;

  const havingSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`HAVING COUNT(DISTINCT dp.pin_id) >= ${minPins}`;

  const enrichedWhereSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`
        WHERE ${buildDomainPresetAndAdWhereSql({
          preset,
          adNetwork,
          referenceTime,
          alias: 'da',
          isRollup: false
        })}
      `;

  return sqlFrag`
    WITH raw_occurrences AS (
      ${rawOccurrencesSql}
    ),
    deduped_pins AS (
      SELECT
        clean_domain,
        pin_id,
        MIN(active_rank) AS best_serp_rank,
        BOOL_OR(is_displaced) AND MIN(active_rank) IS NULL AS is_displaced_only,
        BOOL_OR(is_serp_ranked) AS is_serp_ranked,
        BOOL_OR(is_tracked) AS is_tracked,
        BOOL_OR(is_hydrated) AS is_hydrated,
        MAX(saves)::bigint AS saves,
        MAX(repins)::bigint AS repins,
        MAX(velocity)::numeric AS velocity,
        MAX(NULLIF(username, '')) AS username,
        COALESCE(MAX(NULLIF(url_slug, '/')), '/') AS url_slug,
        COALESCE(MAX(creative_signature), pin_id) AS creative_signature
      FROM raw_occurrences
      ${dedupWhereSql}
      GROUP BY clean_domain, pin_id
    ),
    domain_agg AS (
      SELECT
        dp.clean_domain AS domain,
        COUNT(DISTINCT dp.pin_id)::int AS total_pins,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.is_serp_ranked = FALSE AND dp.is_tracked = FALSE)::int AS catalog_only_pins,
        CASE
          WHEN LOWER(dp.clean_domain) = 'uploaded by user' THEN 0
          ELSE GREATEST(1, COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/'))::int
        END AS unique_urls,
        CASE
          WHEN LOWER(dp.clean_domain) = 'uploaded by user' THEN NULL::numeric
          ELSE ROUND(
            COUNT(DISTINCT dp.pin_id)::numeric /
            GREATEST(1, COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/')),
            2
          )
        END AS pins_per_url,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank IS NOT NULL)::int AS active_serp_pins,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank <= 3)::int AS top3_pins,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank <= 10)::int AS top10_pins,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank > 10 AND dp.best_serp_rank <= 50)::int AS rank_11_50_pins,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.is_displaced_only = TRUE AND dp.is_serp_ranked = TRUE)::int AS displaced_pins,
        MIN(dp.best_serp_rank)::int AS best_rank,
        ROUND(AVG(dp.best_serp_rank), 1) AS avg_rank,
        ROUND(
          (
            (COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank <= 3) * 100) +
            (COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank > 3 AND dp.best_serp_rank <= 10) * 45) +
            (COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.best_serp_rank > 10 AND dp.best_serp_rank <= 50) * 12)
          )::numeric,
          1
        ) AS visibility_score,
        COALESCE(SUM(dp.saves), 0)::bigint AS total_saves,
        ROUND(COALESCE(AVG(dp.saves) FILTER (WHERE dp.is_hydrated = TRUE AND dp.saves IS NOT NULL), 0), 1) AS avg_saves,
        COALESCE(SUM(dp.repins), 0)::bigint AS total_repins,
        ROUND(COALESCE(SUM(dp.velocity) FILTER (WHERE dp.velocity > 0), 0), 2) AS daily_saves_velocity,
        ROUND(COALESCE(SUM(dp.velocity) FILTER (WHERE dp.velocity > 0), 0), 2) AS avg_velocity,
        COUNT(DISTINCT dp.username) FILTER (WHERE dp.username IS NOT NULL AND dp.username <> '')::int AS accounts_count,
        (
          ARRAY_REMOVE(
            ARRAY[
              MIN(dp.username) FILTER (
                WHERE dp.username IS NOT NULL AND dp.username <> ''
                  AND dp.username NOT LIKE 'preview\\_%' ESCAPE '\\'
                  AND (
                    REPLACE(dp.username, '_', '') = SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1)
                    OR SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1) LIKE '%' || REPLACE(REPLACE(REPLACE(REPLACE(dp.username, '_', ''), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'
                    OR REPLACE(dp.username, '_', '') LIKE '%' || REPLACE(REPLACE(REPLACE(SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'
                  )
              )
            ],
            NULL
          ) || COALESCE(
            (ARRAY_AGG(DISTINCT dp.username) FILTER (
              WHERE dp.username IS NOT NULL AND dp.username <> ''
                AND dp.username NOT LIKE 'preview\\_%' ESCAPE '\\'
                AND NOT (
                  REPLACE(dp.username, '_', '') = SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1)
                  OR SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1) LIKE '%' || REPLACE(REPLACE(REPLACE(REPLACE(dp.username, '_', ''), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'
                  OR REPLACE(dp.username, '_', '') LIKE '%' || REPLACE(REPLACE(REPLACE(SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'
                )
            ))[1:5],
            ARRAY[]::text[]
          )
        )[1:5] AS sample_accounts
      FROM deduped_pins dp
      GROUP BY dp.clean_domain
      ${havingSql}
    ),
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
          WHEN LOWER(da.domain) = 'uploaded by user' THEN 'unmonetized'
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
        ) AS arbitrage_score
      FROM domain_agg da
      LEFT JOIN domain_facts df ON df.domain = da.domain
      ${enrichedWhereSql}
    )
  `;
}
