/**
 * src/modules/creators/creator-top-urls.mjs
 *
 * Layer 4 — Account Studio Top Destination URLs Intelligence & Drilldown Pins.
 * - Aligned strictly to `idx_ump_creator_clean`: `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')))`
 * - Excludes ONLY `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` (100% external websites visible)
 * - Joins `ranked_keywords` via `LATERAL` strictly AFTER `LIMIT / OFFSET`
 * - Universal L0 `decodeHtmlEntities` applied BEFORE `sanitizeDestinationUrl`
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY } from '../../domain/verified-domain-ownership.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { PINTEREST_METRIC_CEILING } from '../../lib/hydration-sql.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';
import { CREATOR_PLACEHOLDER_HANDLES } from './creator-verified-domains-sql.mjs';
import {
  resolveCreatorPrimaryDomain,
  getTopDestinationUrlPins
} from './creator-top-url-pins.mjs';
import { formatTopUrlsResponse } from './creator-top-urls-format.mjs';

export { getTopDestinationUrlPins };

/**
 * Top Destination URLs Intelligence:
 * Excludes ONLY `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX`, defaults to `Creator's Own Pins` (`1:1` tab parity),
 * optionally includes verified-domain curators via `include_curators=true`, joins `ranked_keywords` via `LATERAL`
 * AFTER `LIMIT/OFFSET`, and computes honest single-pin vs multi-pin `pin_age_label`.
 */
export async function getTopDestinationUrls(sql, competitorId, {
  workspaceId = null,
  workspace_id = null,
  limit = 10,
  page = 1,
  search = '',
  sort = 'saves_desc',
  filter_type = 'all',
  scope = '',
  include_curators = false,
  hasFullSweep = undefined
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveLocalCompetitorId(sql, competitorId, { throwOnError: true });
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');

  const {
    primaryDomain,
    verifiedDomains,
    brandPreviewAliases,
    cleanUsername,
    hasFullSweep: effectiveFullSweep
  } = await resolveCreatorPrimaryDomain(sql, numericId, { workspaceId: wid, hasFullSweep });
  const hasVerifiedDomains = verifiedDomains.length > 0;
  const visiblePinFilterSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');
  const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));
  const isVelocitySort = String(sort || '').trim().toLowerCase() === 'velocity_desc';
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, {
    wid,
    pinIdsCteName: isVelocitySort ? 'all_url_pin_ids' : 'paged_url_pin_ids',
    pinIdsAlreadyDistinct: !isVelocitySort,
    smallTargetSet: !isVelocitySort
  });

  const pLim = Math.max(1, Math.min(Number(limit) || 10, 100));
  const pNum = Math.max(1, Number(page) || 1);
  const offset = (pNum - 1) * pLim;
  const cleanSearch = (search && typeof search === 'string' && search.trim())
    ? escapeSqlWildcards(search.toLowerCase().trim())
    : null;
  const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;
  const wantCurators = include_curators === true || include_curators === 'true';
  const rawScope = String(scope || '').trim().toLowerCase();
  let activeScope = 'all';
  if (rawScope === 'official' || rawScope === 'curators' || rawScope === 'ecosystem' || rawScope === 'external' || rawScope === 'all') {
    activeScope = rawScope;
  } else if (wantCurators && hasVerifiedDomains) {
    activeScope = 'ecosystem';
  }
  const includeCuratorsInQuery = Boolean(
    hasVerifiedDomains && (wantCurators || activeScope === 'ecosystem' || activeScope === 'curators')
  );

  const rows = await sql`
    WITH direct_creator_pins_raw AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id)
        pin_id, destination_url, clean_domain, domain,
        save_count, repin_count,
        created_at_pinterest, is_product
      FROM (
        SELECT
          cbp.pin_id, ump.destination_url, ump.clean_domain, ump.domain,
          ump.save_count, ump.repin_count,
          ump.created_at_pinterest, ump.is_product, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE
          AND cbp.competitor_id = ${numericId}
          AND ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${liveMasterPinPredicateSql(sql, 'ump')}
        UNION ALL
        SELECT
          ump.pin_id, ump.destination_url, ump.clean_domain, ump.domain,
          ump.save_count, ump.repin_count,
          ump.created_at_pinterest, ump.is_product, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${liveMasterPinPredicateSql(sql, 'ump')}
          AND ${visiblePinFilterSql}
          AND (
            (${cleanUsername} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUsername})
            OR (
              ${hasVerifiedDomains} = TRUE
              AND ump.clean_domain IS NOT NULL
              AND ump.clean_domain <> ''
              AND ump.clean_domain = ANY(${verifiedDomains}::text[])
              AND (
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${CREATOR_PLACEHOLDER_HANDLES}::text[])
                OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${brandPreviewAliases}::text[])
              )
            )
          )
      ) dcp_raw
      ORDER BY pin_id, src_priority ASC
    ),
    curator_candidate_pins AS MATERIALIZED (
      SELECT
        ump.pin_id, ump.destination_url, ump.clean_domain, ump.domain,
        ump.save_count, ump.repin_count,
        ump.created_at_pinterest, ump.is_product
      FROM universal_master_pins ump
      WHERE ${includeCuratorsInQuery} = TRUE
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${verifiedDomains}::text[])
        AND ${visiblePinFilterSql}
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${CREATOR_PLACEHOLDER_HANDLES}::text[]))
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) <> ${cleanUsername}
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${brandPreviewAliases}::text[]))
        AND COALESCE(ump.destination_url, '') <> ''
        AND NOT (COALESCE(ump.clean_domain, '') ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND NOT EXISTS (SELECT 1 FROM direct_creator_pins_raw dcp_ex WHERE dcp_ex.pin_id = ump.pin_id)
    ),
    ${isVelocitySort
      ? sql`
    all_url_pin_ids AS (
      SELECT pin_id FROM direct_creator_pins_raw UNION SELECT pin_id FROM curator_candidate_pins
    ),
    ${velocityGateCtesSql}
    direct_creator_pins AS (
      SELECT r.pin_id, r.destination_url, r.clean_domain, r.domain, r.save_count, r.repin_count,
        CASE WHEN pvg.pin_id IS NULL THEN NULL WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(r.save_count, 0) >= ${ceilLitSql} THEN 0::double precision ELSE pvg.ws_daily_save_velocity END AS daily_save_velocity,
        CASE WHEN pvg.pin_id IS NULL THEN NULL WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(r.save_count, 0) >= ${ceilLitSql} THEN 0::bigint ELSE pvg.ws_delta_saves_24h END AS delta_saves_24h,
        r.created_at_pinterest, r.is_product
      FROM direct_creator_pins_raw r LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = r.pin_id
    ),
    curator_creator_pins AS (
      SELECT c.pin_id, c.destination_url, c.clean_domain, c.domain, c.save_count, c.repin_count,
        CASE WHEN pvg.pin_id IS NULL THEN NULL WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(c.save_count, 0) >= ${ceilLitSql} THEN 0::double precision ELSE pvg.ws_daily_save_velocity END AS daily_save_velocity,
        CASE WHEN pvg.pin_id IS NULL THEN NULL WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(c.save_count, 0) >= ${ceilLitSql} THEN 0::bigint ELSE pvg.ws_delta_saves_24h END AS delta_saves_24h,
        c.created_at_pinterest, c.is_product
      FROM curator_candidate_pins c LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = c.pin_id
    ),`
      : sql`
    direct_creator_pins AS (
      SELECT r.pin_id, r.destination_url, r.clean_domain, r.domain, r.save_count, r.repin_count,
        NULL::double precision AS daily_save_velocity, NULL::bigint AS delta_saves_24h, r.created_at_pinterest, r.is_product
      FROM direct_creator_pins_raw r
    ),
    curator_creator_pins AS (
      SELECT c.pin_id, c.destination_url, c.clean_domain, c.domain, c.save_count, c.repin_count,
        NULL::double precision AS daily_save_velocity, NULL::bigint AS delta_saves_24h, c.created_at_pinterest, c.is_product
      FROM curator_candidate_pins c
    ),`}
    raw_pins AS (
      SELECT
        dcp.pin_id,
        CASE WHEN ${activeScope} = 'external' THEN 'external'::text ELSE 'official'::text END AS attribution_source,
        COALESCE(dcp.destination_url, '') AS destination_url,
        COALESCE(
          NULLIF(dcp.clean_domain, ''),
          NULLIF(LOWER(BTRIM(dcp.domain)), ''),
          REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
        ) AS link_domain,
        dcp.save_count AS save_count,
        dcp.repin_count AS repin_count,
        COALESCE(dcp.delta_saves_24h, dcp.daily_save_velocity)::double precision AS velocity_24h,
        dcp.created_at_pinterest,
        COALESCE(dcp.is_product, false) AS is_product
      FROM direct_creator_pins dcp
      WHERE ${activeScope} <> 'curators'
        AND COALESCE(dcp.destination_url, '') <> ''
        AND NOT (
          COALESCE(
            NULLIF(dcp.clean_domain, ''),
            REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
          ) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        )
        AND (
          ${hasVerifiedDomains} = FALSE
          OR ${activeScope} IN ('ecosystem', 'all')
          OR (${activeScope} = 'official' AND COALESCE(NULLIF(dcp.clean_domain, ''), REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ANY(${verifiedDomains}::text[]))
          OR (${activeScope} = 'external' AND NOT (COALESCE(NULLIF(dcp.clean_domain, ''), REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ANY(${verifiedDomains}::text[])))
        )
      UNION ALL
      SELECT
        ump.pin_id,
        'curator'::text AS attribution_source,
        COALESCE(ump.destination_url, '') AS destination_url,
        COALESCE(NULLIF(ump.clean_domain, ''), NULLIF(LOWER(BTRIM(ump.domain)), ''), '') AS link_domain,
        ump.save_count AS save_count,
        ump.repin_count AS repin_count,
        COALESCE(ump.delta_saves_24h, ump.daily_save_velocity)::double precision AS velocity_24h,
        ump.created_at_pinterest,
        COALESCE(ump.is_product, false) AS is_product
      FROM curator_creator_pins ump
    ),
    base AS (
      SELECT
        pin_id,
        REGEXP_REPLACE(
          LOWER(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(destination_url, 'https?://(www\\.)?[^/]+', ''), '\\?.*$', ''), '#.*$', '')),
          '/+$', ''
        ) AS clean_slug,
        attribution_source, destination_url, link_domain,
        save_count, repin_count, velocity_24h, created_at_pinterest, is_product
      FROM raw_pins
    ),
    aggregated AS (
      SELECT
        clean_slug,
        MIN(destination_url) AS sample_url,
        MIN(link_domain) AS domain,
        ARRAY_AGG(DISTINCT pin_id) AS pin_ids,
        COUNT(*)::int AS pin_count,
        COUNT(*) FILTER (WHERE attribution_source = 'official')::int AS official_pin_count,
        COUNT(*) FILTER (WHERE attribution_source = 'curator')::int AS curator_pin_count,
        SUM(save_count)::bigint AS total_saves,
        ROUND(AVG(save_count))::int AS avg_saves,
        SUM(repin_count)::bigint AS total_repins,
        ROUND(SUM(velocity_24h)::numeric, 1)::double precision AS velocity_24h,
        MIN(created_at_pinterest) AS first_pin_date,
        MAX(created_at_pinterest) AS last_pin_date,
        COALESCE(
          GREATEST(0, ROUND(EXTRACT(EPOCH FROM (MAX(created_at_pinterest) - MIN(created_at_pinterest))) / 86400.0))::int,
          0
        ) AS age_span_days,
        BOOL_OR(COALESCE(is_product, false)) AS is_product,
        BOOL_OR(COALESCE(link_domain = ANY(${SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY}::text[]) OR link_domain ILIKE '%amazon%' OR link_domain ILIKE '%amzn.%' OR link_domain ILIKE '%etsy%' OR link_domain ILIKE '%shopify%' OR link_domain ILIKE '%rstyle%' OR link_domain ILIKE '%liketoknow%' OR link_domain ILIKE '%shopstyle%' OR link_domain ILIKE '%shareasale%' OR link_domain ILIKE '%rewardstyle%', false)) AS is_affiliate
      FROM base
      WHERE clean_slug IS NOT NULL AND clean_slug <> '' AND clean_slug <> '/'
      GROUP BY link_domain, clean_slug
    ),
    sorted_paged_urls AS (
      SELECT *, COUNT(*) OVER()::int AS total_count
      FROM aggregated
      WHERE (${searchPattern}::text IS NULL OR clean_slug LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(domain, '')) LIKE ${searchPattern} ESCAPE '\\')
        AND (${filter_type} = 'all' OR (${filter_type} = 'articles_only' AND is_product = FALSE) OR (${filter_type} = 'products_only' AND is_product = TRUE) OR (${filter_type} = 'affiliate_only' AND is_affiliate = TRUE))
      ORDER BY
        CASE WHEN ${sort} = 'saves_desc' THEN total_saves END DESC NULLS LAST,
        CASE WHEN ${sort} = 'saves_asc' THEN total_saves END ASC NULLS LAST,
        CASE WHEN ${sort} = 'pins_desc' THEN pin_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'avg_saves_desc' THEN avg_saves END DESC NULLS LAST,
        CASE WHEN ${sort} = 'repins_desc' THEN total_repins END DESC NULLS LAST,
        CASE WHEN ${sort} = 'velocity_desc' THEN velocity_24h END DESC NULLS LAST,
        CASE WHEN ${sort} = 'newest' THEN last_pin_date END DESC NULLS LAST,
        total_saves DESC NULLS LAST, domain ASC NULLS LAST, clean_slug ASC
      LIMIT ${pLim} OFFSET ${offset}
    ),
    paged_urls AS MATERIALIZED (
      SELECT spu.*, ROW_NUMBER() OVER () AS _page_ord FROM sorted_paged_urls spu
    )${isVelocitySort
      ? sql``
      : sql`,
    paged_url_pin_ids AS MATERIALIZED (
      SELECT DISTINCT pid AS pin_id
      FROM paged_urls pu
      CROSS JOIN LATERAL UNNEST(pu.pin_ids) AS u(pid)
    ),
    ${velocityGateCtesSql}
    paged_url_vel AS (
      SELECT
        pu.domain,
        pu.clean_slug,
        ROUND(SUM(
          CASE
            WHEN pvg.pin_id IS NULL THEN NULL
            WHEN COALESCE(pvg.has_save_ceiling, FALSE) THEN 0::double precision
            ELSE COALESCE(pvg.ws_delta_saves_24h::double precision, pvg.ws_daily_save_velocity)
          END
        )::numeric, 1)::double precision AS velocity_24h
      FROM paged_urls pu
      CROSS JOIN LATERAL UNNEST(pu.pin_ids) AS u(pid)
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = u.pid
      GROUP BY pu.domain, pu.clean_slug
    )`}
    SELECT
      pu.clean_slug,
      pu.sample_url,
      pu.domain,
      pu.pin_count,
      pu.official_pin_count,
      pu.curator_pin_count,
      pu.total_saves,
      pu.avg_saves,
      pu.total_repins,
      ${isVelocitySort ? sql`pu.velocity_24h` : sql`puv.velocity_24h`},
      pu.first_pin_date,
      pu.last_pin_date,
      pu.age_span_days,
      pu.is_product,
      pu.is_affiliate,
      pu.total_count,
      EXISTS (
        SELECT 1
        FROM public.workspace_watchlist ww
        WHERE ww.workspace_id = ${wid}
          AND ww.entity_type = 'domain'
          AND ww.entity_key = LOWER(BTRIM(COALESCE(pu.domain, '')))
      ) AS is_domain_watchlisted,
      COALESCE(rk.ranked_keywords, '[]'::jsonb) AS ranked_keywords
    FROM paged_urls pu
    ${isVelocitySort ? sql`` : sql`LEFT JOIN paged_url_vel puv ON puv.domain IS NOT DISTINCT FROM pu.domain AND puv.clean_slug = pu.clean_slug`}
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'keyword', sub.keyword,
          'keyword_slug', sub.keyword_slug,
          'rank_position', sub.rank_position,
          'guest_rank_position', sub.guest_rank_position,
          'last_known_rank', sub.last_known_rank,
          'last_known_guest_rank', sub.last_known_guest_rank,
          'auth_last_seen_at', sub.auth_last_seen_at,
          'guest_last_seen_at', sub.guest_last_seen_at,
          'is_displaced', sub.is_displaced
        )
        ORDER BY sub.is_displaced ASC, sub.rank_position ASC NULLS LAST, sub.guest_rank_position ASC NULLS LAST, sub.last_known_rank ASC NULLS LAST, sub.last_known_guest_rank ASC NULLS LAST
      ) AS ranked_keywords
      FROM (
        SELECT
          tk.keyword,
          MAX(tk.canonical_keyword) AS keyword_slug,
          MIN(NULLIF(ksp.rank_position, 0)) FILTER (WHERE ksp.is_displaced = FALSE) AS rank_position,
          MIN(NULLIF(ksp.guest_rank_position, 0)) FILTER (WHERE ksp.is_displaced = FALSE) AS guest_rank_position,
          MIN(NULLIF(ksp.last_known_rank, 0)) AS last_known_rank,
          MIN(NULLIF(ksp.last_known_guest_rank, 0)) AS last_known_guest_rank,
          MAX(ksp.auth_last_seen_at) AS auth_last_seen_at,
          MAX(ksp.guest_last_seen_at) AS guest_last_seen_at,
          BOOL_AND(ksp.is_displaced) AS is_displaced
        FROM public.keyword_serp_positions ksp
        JOIN public.tracked_keywords tk ON tk.id = ksp.keyword_id
        WHERE ksp.workspace_id = ${wid}
          AND ksp.pin_id = ANY(pu.pin_ids)
          AND (ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM public.keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
        GROUP BY tk.keyword
        ORDER BY BOOL_AND(ksp.is_displaced) ASC, MIN(NULLIF(ksp.rank_position, 0)) FILTER (WHERE ksp.is_displaced = FALSE) ASC NULLS LAST, MIN(NULLIF(ksp.guest_rank_position, 0)) FILTER (WHERE ksp.is_displaced = FALSE) ASC NULLS LAST, MIN(NULLIF(ksp.last_known_rank, 0)) ASC NULLS LAST, MIN(NULLIF(ksp.last_known_guest_rank, 0)) ASC NULLS LAST
        LIMIT 8
      ) sub
    ) rk ON TRUE
    ORDER BY pu._page_ord ASC;
  `;

  const candidateDomains = Array.from(new Set(
    (rows || []).map((r) => normalizeExternalDomain(r?.domain)).filter(Boolean)
  ));
  const dossierDomainSet = candidateDomains.length > 0
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
    : new Set();

  return formatTopUrlsResponse({
    rows,
    dossierDomainSet,
    primaryDomain,
    verifiedDomains,
    includeCuratorsInQuery,
    activeScope,
    pNum,
    pLim
  });
}
