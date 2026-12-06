/**
 * src/modules/domains/rollup-sql-builders.mjs
 *
 * Parameterized SQL fragment composition (`sqlFrag`, `execComposedSql`) and
 * shared SSOT Domain Aggregation CTE Builder (`buildDomainAggregationCtes`)
 * excluding ONLY Pinterest internal domains (`pinterest.*`, `pinimg.*`, `pin.it`).
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from './domain-constants.mjs';

/**
 * Pure parameterized SQL fragment container (`__sqlFrag`) that flattens cleanly into
 * a single `TemplateStringsArray` + bound `values` call on both `postgres.js` and unit-test SQL mocks.
 */
export function sqlFrag(strings, ...values) {
  return { __sqlFrag: true, strings: Array.from(strings), values };
}

export function execComposedSql(sql, strings, ...values) {
  const outStrings = [''];
  const outValues = [];
  const appendPart = (strs, vals) => {
    outStrings[outStrings.length - 1] += strs[0];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && v.__sqlFrag) {
        appendPart(v.strings, v.values);
        outStrings[outStrings.length - 1] += strs[i + 1];
      } else {
        outValues.push(v);
        outStrings.push(strs[i + 1]);
      }
    }
  };
  appendPart(strings, values);
  const tpl = Object.freeze(Object.assign(outStrings, { raw: [...outStrings] }));
  return sql(tpl, ...outValues);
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
  searchPattern = null,
  minPins = 1,
  preset = 'all',
  adNetwork = 'all',
  allowedDomains = null,
  referenceTime,
  forRollupRefresh = false
}) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const includeArchiveAndComp = forRollupRefresh || (fId === null && kId === null);
  const normalizedAllowed = Array.isArray(allowedDomains)
    ? allowedDomains.map((d) => String(d || '').trim().toLowerCase().replace(/^www\./, '')).filter(Boolean)
    : [];
  const allowedDomainsFilterSql = !forRollupRefresh && normalizedAllowed.length > 0
    ? sqlFrag`AND REGEXP_REPLACE(LOWER(clean_domain), '^www\\.', '') = ANY(${normalizedAllowed}::text[])`
    : sqlFrag``;

  const avgVelocityFallbackSql = forRollupRefresh ? sqlFrag`, 0` : sqlFrag``;
  const rawOccurrencesSql = forRollupRefresh
    ? sqlFrag`
        SELECT
          CASE
            WHEN LOWER(TRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic') THEN 'uploaded by user'
            ELSE LOWER(TRIM(COALESCE(ump.clean_domain, '')))
          END AS clean_domain,
          ump.pin_id,
          ksp.keyword_id,
          CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_rank,
          COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
          ump.save_count::bigint AS saves,
          ump.repin_count::bigint AS repins,
          ump.daily_save_velocity::numeric AS velocity,
          LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username,
          COALESCE(NULLIF(REGEXP_REPLACE(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(ump.destination_url, '')), '^(https?://)?(www\\.)?[^/]+', ''), '[?#].*$', '')), '/+$', ''), ''), '/') AS url_slug,
          (ksp.pin_id IS NOT NULL) AS is_serp_ranked,
          FALSE AS is_tracked,
          COALESCE(NULLIF(TRIM(ump.image_signature), ''), ump.pin_id) AS creative_signature
        FROM universal_master_pins ump
        LEFT JOIN keyword_serp_positions ksp ON ksp.pin_id = ump.pin_id
          AND NOT (
            EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
            AND NOT EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi_a
              JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id
              WHERE kfi_a.keyword_id = ksp.keyword_id
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_ignored_pins kip_a
                  WHERE kip_a.workspace_id = kf_a.workspace_id
                    AND kip_a.keyword_id = ksp.keyword_id
                    AND kip_a.pin_id = ksp.pin_id
                )
            )
          )
      `
    : (includeArchiveAndComp
      ? sqlFrag`
        SELECT
          CASE
            WHEN LOWER(TRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic') THEN 'uploaded by user'
            ELSE LOWER(TRIM(COALESCE(ump.clean_domain, '')))
          END AS clean_domain,
          ump.pin_id,
          ksp.keyword_id,
          CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_rank,
          COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
          ump.save_count::bigint AS saves,
          ump.repin_count::bigint AS repins,
          ump.daily_save_velocity::numeric AS velocity,
          LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username,
          COALESCE(NULLIF(REGEXP_REPLACE(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(ump.destination_url, '')), '^(https?://)?(www\\.)?[^/]+', ''), '[?#].*$', '')), '/+$', ''), ''), '/') AS url_slug,
          (ksp.pin_id IS NOT NULL) AS is_serp_ranked,
          FALSE AS is_tracked,
          COALESCE(NULLIF(TRIM(ump.image_signature), ''), ump.pin_id) AS creative_signature
        FROM universal_master_pins ump
        LEFT JOIN keyword_serp_positions ksp ON ksp.pin_id = ump.pin_id
          AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
          AND (${fId}::int IS NULL OR ksp.keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fId}))
          AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
        WHERE (${pillar} IN ('all', 'competitors', 'archive', 'serp', 'displaced'))
      `
      : sqlFrag`
        SELECT
          CASE
            WHEN LOWER(TRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic') THEN 'uploaded by user'
            ELSE LOWER(TRIM(COALESCE(ump.clean_domain, '')))
          END AS clean_domain,
          scoped_pins.pin_id,
          NULL::int AS keyword_id,
          scoped_pins.active_rank,
          scoped_pins.is_displaced,
          ump.save_count::bigint AS saves,
          ump.repin_count::bigint AS repins,
          ump.daily_save_velocity::numeric AS velocity,
          LOWER(TRIM(REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username,
          COALESCE(NULLIF(REGEXP_REPLACE(LOWER(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(ump.destination_url, '')), '^(https?://)?(www\\.)?[^/]+', ''), '[?#].*$', '')), '/+$', ''), ''), '/') AS url_slug,
          scoped_pins.is_serp_ranked,
          scoped_pins.is_tracked,
          COALESCE(NULLIF(TRIM(ump.image_signature), ''), scoped_pins.pin_id) AS creative_signature
        FROM (
          SELECT
            combined.pin_id,
            MIN(combined.active_rank) AS active_rank,
            BOOL_OR(combined.is_displaced) AND MIN(combined.active_rank) IS NULL AS is_displaced,
            BOOL_OR(combined.is_serp_ranked) AS is_serp_ranked,
            BOOL_OR(combined.is_tracked) AS is_tracked
          FROM (
            SELECT
              ksp.pin_id,
              CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_rank,
              COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
              TRUE AS is_serp_ranked,
              FALSE AS is_tracked
            FROM keyword_serp_positions ksp
            WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid})
              AND (${fId}::int IS NULL OR ksp.keyword_id IN (SELECT keyword_id FROM keyword_folder_items WHERE folder_id = ${fId}))
              AND (${kId}::int IS NULL OR ksp.keyword_id = ${kId})
              AND NOT EXISTS (
                SELECT 1 FROM keyword_ignored_pins kip
                WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
              )
            UNION ALL
            SELECT
              ctp.pin_id,
              NULL::int AS active_rank,
              FALSE AS is_displaced,
              FALSE AS is_serp_ranked,
              TRUE AS is_tracked
            FROM campaign_tracked_pins ctp
            WHERE ${fId}::int IS NOT NULL
              AND ${kId}::int IS NULL
              AND ctp.folder_id = ${fId}
              AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid})
              AND ctp.is_active = TRUE
              AND ${pillar} <> 'displaced'
          ) combined
          GROUP BY combined.pin_id
        ) scoped_pins
        JOIN universal_master_pins ump ON ump.pin_id = scoped_pins.pin_id
        WHERE (${pillar} IN ('all', 'serp', 'competitors', 'displaced'))
      `);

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
          AND (${pillar} <> 'competitors' OR clean_domain IN (
            SELECT CASE
              WHEN LOWER(TRIM(COALESCE(ump.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic') THEN 'uploaded by user'
              ELSE LOWER(TRIM(COALESCE(ump.clean_domain, '')))
            END
            FROM competitor_board_pins cbp
            JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          ))
          ${allowedDomainsFilterSql}
      `;

  const havingSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`HAVING COUNT(DISTINCT dp.pin_id) >= ${minPins}`;

  const enrichedWhereSql = forRollupRefresh
    ? sqlFrag``
    : sqlFrag`
        WHERE (
          ${preset} = 'all'
          OR (${preset} = 'baby_giants' AND dir.domain_created_at >= ${referenceTime}::timestamptz - INTERVAL '2 years' AND (da.top10_pins >= 1 OR da.total_saves >= 1000))
          OR (${preset} = 'easy_arbitrage' AND da.total_pins <= 25 AND (da.top10_pins >= 1 OR da.avg_velocity >= 5))
          OR (${preset} = 'bleeding_giants' AND da.displaced_pins >= 3 AND (da.displaced_pins::numeric / GREATEST(1, da.active_serp_pins + da.displaced_pins)) >= 0.30)
          OR (${preset} = 'high_multipliers' AND da.pins_per_url >= 3.0)
          OR (${preset} = 'multi_account' AND da.accounts_count >= 2)
          OR (${preset} = 'decaying_monopoly' AND da.top10_pins >= 1 AND da.total_saves >= 3000 AND (da.avg_velocity <= 3.0 OR (da.displaced_pins::numeric / GREATEST(1, da.active_serp_pins + da.displaced_pins)) >= 0.25))
          OR (${preset} = 'cluster_push_signal' AND (
            (dir.domain_created_at >= ${referenceTime}::timestamptz - INTERVAL '2 years' OR (dir.age_years IS NOT NULL AND dir.age_years <= 2.0))
            AND (
              da.accounts_count >= 2
              OR EXISTS (
                SELECT 1 FROM competitor_profiles cp
                WHERE LOWER(cp.username) = ANY(COALESCE(da.sample_accounts, ARRAY[]::text[]))
                  AND (COALESCE(cp.monthly_reach, 0) >= 100000 OR COALESCE(cp.profile_views, 0) >= 100000)
              )
            )
          ))
        )
        AND (
          ${adNetwork} = 'all'
          OR (${adNetwork} = 'switched' AND dir.ad_switched_at IS NOT NULL)
          OR (${adNetwork} = 'unchecked' AND (dir.ad_network IS NULL OR dir.ad_network = 'unchecked'))
          OR dir.ad_network = ${adNetwork}
        )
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
        COALESCE(
          NULLIF(COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE), 0),
          NULLIF(COUNT(DISTINCT dp.pin_id), 0),
          1
        )::int AS total_pins,
        COUNT(DISTINCT dp.pin_id) FILTER (WHERE dp.is_serp_ranked = FALSE AND dp.is_tracked = FALSE)::int AS catalog_only_pins,
        CASE
          WHEN LOWER(dp.clean_domain) = 'uploaded by user' THEN 0
          ELSE GREATEST(
            1,
            COALESCE(
              NULLIF(COUNT(DISTINCT dp.url_slug) FILTER (WHERE (dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE) AND dp.url_slug IS NOT NULL AND dp.url_slug <> '/'), 0),
              COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/')
            )
          )::int
        END AS unique_urls,
        ROUND(
          COALESCE(
            NULLIF(COUNT(DISTINCT dp.creative_signature) FILTER (WHERE dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE), 0),
            NULLIF(COUNT(DISTINCT dp.creative_signature), 0),
            1
          )::numeric /
          GREATEST(
            1,
            COALESCE(
              NULLIF(COUNT(DISTINCT dp.url_slug) FILTER (WHERE (dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE) AND dp.url_slug IS NOT NULL AND dp.url_slug <> '/'), 0),
              COUNT(DISTINCT dp.url_slug) FILTER (WHERE dp.url_slug IS NOT NULL AND dp.url_slug <> '/')
            )
          ),
          2
        ) AS pins_per_url,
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
        COALESCE(
          NULLIF(SUM(dp.saves) FILTER (WHERE dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE), 0),
          SUM(dp.saves),
          0
        )::bigint AS total_saves,
        ROUND(COALESCE(
          NULLIF(AVG(dp.saves) FILTER (WHERE dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE), 0),
          AVG(dp.saves),
          0
        ), 1) AS avg_saves,
        COALESCE(
          NULLIF(SUM(dp.repins) FILTER (WHERE dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE), 0),
          SUM(dp.repins),
          0
        )::bigint AS total_repins,
        ROUND(COALESCE(
          NULLIF(SUM(dp.velocity) FILTER (WHERE (dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE) AND dp.velocity > 0), 0),
          SUM(dp.velocity) FILTER (WHERE dp.velocity > 0),
          SUM(dp.velocity) FILTER (WHERE dp.velocity IS NOT NULL)${avgVelocityFallbackSql}
        ), 1) AS avg_velocity,
        COALESCE(
          NULLIF(COUNT(DISTINCT dp.username) FILTER (WHERE (dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE) AND dp.username IS NOT NULL AND dp.username <> ''), 0),
          COUNT(DISTINCT dp.username) FILTER (WHERE dp.username IS NOT NULL AND dp.username <> '')
        )::int AS accounts_count,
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
              WHERE (dp.is_serp_ranked = TRUE OR dp.is_tracked = TRUE) AND dp.username IS NOT NULL AND dp.username <> ''
                AND dp.username NOT LIKE 'preview\\_%' ESCAPE '\\'
                AND NOT (
                  REPLACE(dp.username, '_', '') = SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1)
                  OR SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1) LIKE '%' || REPLACE(REPLACE(REPLACE(REPLACE(dp.username, '_', ''), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'
                  OR REPLACE(dp.username, '_', '') LIKE '%' || REPLACE(REPLACE(REPLACE(SPLIT_PART(REPLACE(dp.clean_domain, '-', ''), '.', 1), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' ESCAPE '\\'
                )
            ))[1:5],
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
        dir.domain_created_at,
        dir.domain_expires_at,
        CASE
          WHEN dir.domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - dir.domain_created_at)) / 86400))::int
          ELSE dir.age_days
        END AS age_days,
        CASE
          WHEN dir.domain_created_at IS NOT NULL THEN LEAST(999.99, ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - dir.domain_created_at)) / 31557600)::numeric, 2))
          ELSE dir.age_years
        END AS age_years,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN 'organic_unlinked'
          ELSE COALESCE(NULLIF(dir.age_status, 'unchecked'), NULLIF(dir.lookup_status, 'pending'), dir.age_status)
        END AS age_status,
        CASE
          WHEN LOWER(da.domain) = 'uploaded by user' THEN 'unmonetized'
          ELSE COALESCE(dir.ad_network, 'unchecked')
        END AS ad_network,
        dir.ad_manager_domain,
        dir.primary_pub_id,
        dir.previous_ad_network,
        dir.ad_switched_at,
        COALESCE(dir.ad_network_history, '[]'::jsonb) AS ad_network_history,
        COALESCE(dir.ads_txt_status, 'pending') AS ads_txt_status,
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
                CASE WHEN dir.domain_created_at IS NOT NULL THEN (EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - dir.domain_created_at)) / 31557600)::numeric ELSE NULL END,
                dir.age_years,
                2.5
              )
            )
          )::numeric,
          2
        ) AS arbitrage_score
      FROM domain_agg da
      LEFT JOIN domain_intelligence_rollup dir ON dir.domain = da.domain
      ${enrichedWhereSql}
    )
  `;
}
