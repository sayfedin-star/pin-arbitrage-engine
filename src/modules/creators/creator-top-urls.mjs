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
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import {
  SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY,
  isSharedMultiTenantHost
} from '../../domain/verified-domain-ownership.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';
import {
  safeDestUrl,
  safeImageUrl,
  resolveCreatorPrimaryDomain,
  getTopDestinationUrlPins
} from './creator-top-url-pins.mjs';

export { getTopDestinationUrlPins };

function formatUrlPinAgeMeta({ pinCount = 1, lastPinDate = null, ageSpanDays = 0, nowMs = Date.now() } = {}) {
  const count = Math.max(0, Math.trunc(Number(pinCount) || 0));
  const span = Math.max(0, Math.trunc(Number(ageSpanDays) || 0));
  const parsedLast = lastPinDate ? Date.parse(String(lastPinDate)) : NaN;
  const latestAgeDays = Number.isFinite(parsedLast)
    ? Math.max(0, Math.floor((nowMs - parsedLast) / 86_400_000))
    : null;
  if (latestAgeDays === null) {
    return { latest_pin_age_days: null, age_span_days: span, pin_age_label: null };
  }
  const latestPart = latestAgeDays < 1 ? '<1d old' : `${latestAgeDays}d old`;
  const pinAgeLabel = count <= 1 ? latestPart : `Latest: ${latestPart} · Span: ${span}d`;
  return {
    latest_pin_age_days: latestAgeDays,
    age_span_days: span,
    pin_age_label: pinAgeLabel
  };
}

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
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'all_url_pin_ids' });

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
        save_count, repin_count, daily_save_velocity, delta_saves_24h,
        created_at_pinterest, is_product
      FROM (
        SELECT
          cbp.pin_id, ump.destination_url, ump.clean_domain, ump.domain,
          ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.delta_saves_24h,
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
          ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.delta_saves_24h,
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
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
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
        ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.delta_saves_24h,
        ump.created_at_pinterest, ump.is_product
      FROM universal_master_pins ump
      WHERE ${includeCuratorsInQuery} = TRUE
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${verifiedDomains}::text[])
        AND ${visiblePinFilterSql}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${cleanUsername})
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${brandPreviewAliases}::text[]))
        AND COALESCE(ump.destination_url, '') <> ''
        AND NOT (LOWER(BTRIM(COALESCE(ump.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND NOT EXISTS (SELECT 1 FROM direct_creator_pins_raw dcp_ex WHERE dcp_ex.pin_id = ump.pin_id)
    ),
    all_url_pin_ids AS (
      SELECT pin_id FROM direct_creator_pins_raw
      UNION
      SELECT pin_id FROM curator_candidate_pins
    ),
    ${velocityGateCtesSql}
    direct_creator_pins AS (
      SELECT
        r.pin_id, r.destination_url, r.clean_domain, r.domain, r.save_count, r.repin_count,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(r.save_count, 0) >= 10000001 THEN 0::double precision
          ELSE r.daily_save_velocity
        END AS daily_save_velocity,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(r.save_count, 0) >= 10000001 THEN 0::bigint
          ELSE r.delta_saves_24h
        END AS delta_saves_24h,
        r.created_at_pinterest, r.is_product
      FROM direct_creator_pins_raw r
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = r.pin_id
    ),
    curator_creator_pins AS (
      SELECT
        c.pin_id, c.destination_url, c.clean_domain, c.domain, c.save_count, c.repin_count,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(c.save_count, 0) >= 10000001 THEN 0::double precision
          ELSE c.daily_save_velocity
        END AS daily_save_velocity,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(c.save_count, 0) >= 10000001 THEN 0::bigint
          ELSE c.delta_saves_24h
        END AS delta_saves_24h,
        c.created_at_pinterest, c.is_product
      FROM curator_candidate_pins c
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = c.pin_id
    ),
    raw_pins AS (
      SELECT
        dcp.pin_id,
        CASE WHEN ${activeScope} = 'external' THEN 'external'::text ELSE 'official'::text END AS attribution_source,
        COALESCE(dcp.destination_url, '') AS destination_url,
        COALESCE(
          NULLIF(LOWER(BTRIM(dcp.clean_domain)), ''),
          NULLIF(LOWER(BTRIM(dcp.domain)), ''),
          REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
        ) AS link_domain,
        COALESCE(dcp.save_count, 0) AS save_count,
        COALESCE(dcp.repin_count, 0) AS repin_count,
        COALESCE(dcp.delta_saves_24h, dcp.daily_save_velocity)::double precision AS velocity_24h,
        dcp.created_at_pinterest,
        COALESCE(dcp.is_product, false) AS is_product
      FROM direct_creator_pins dcp
      WHERE ${activeScope} <> 'curators'
        AND COALESCE(dcp.destination_url, '') <> ''
        AND NOT (
          COALESCE(
            NULLIF(LOWER(BTRIM(dcp.clean_domain)), ''),
            REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
          ) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        )
        AND (
          ${hasVerifiedDomains} = FALSE
          OR ${activeScope} IN ('ecosystem', 'all')
          OR (${activeScope} = 'official' AND COALESCE(NULLIF(LOWER(BTRIM(dcp.clean_domain)), ''), REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ANY(${verifiedDomains}::text[]))
          OR (${activeScope} = 'external' AND NOT (COALESCE(NULLIF(LOWER(BTRIM(dcp.clean_domain)), ''), REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ANY(${verifiedDomains}::text[])))
        )
      UNION ALL
      SELECT
        ump.pin_id,
        'curator'::text AS attribution_source,
        COALESCE(ump.destination_url, '') AS destination_url,
        COALESCE(NULLIF(LOWER(BTRIM(ump.clean_domain)), ''), NULLIF(LOWER(BTRIM(ump.domain)), ''), '') AS link_domain,
        COALESCE(ump.save_count, 0) AS save_count,
        COALESCE(ump.repin_count, 0) AS repin_count,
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
        SUM(COALESCE(save_count, 0))::bigint AS total_saves,
        ROUND(AVG(COALESCE(save_count, 0)))::int AS avg_saves,
        SUM(COALESCE(repin_count, 0))::bigint AS total_repins,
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
    paged_urls AS (
      SELECT
        *,
        COUNT(*) OVER()::int AS total_count
      FROM aggregated
      WHERE (${searchPattern}::text IS NULL OR clean_slug LIKE ${searchPattern} ESCAPE '\\' OR LOWER(COALESCE(domain, '')) LIKE ${searchPattern} ESCAPE '\\')
        AND (
          ${filter_type} = 'all' OR
          (${filter_type} = 'articles_only' AND is_product = FALSE) OR
          (${filter_type} = 'products_only' AND is_product = TRUE) OR
          (${filter_type} = 'affiliate_only' AND is_affiliate = TRUE)
        )
      ORDER BY
        CASE WHEN ${sort} = 'saves_desc' THEN total_saves END DESC NULLS LAST,
        CASE WHEN ${sort} = 'saves_asc' THEN total_saves END ASC NULLS LAST,
        CASE WHEN ${sort} = 'pins_desc' THEN pin_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'avg_saves_desc' THEN avg_saves END DESC NULLS LAST,
        CASE WHEN ${sort} = 'repins_desc' THEN total_repins END DESC NULLS LAST,
        CASE WHEN ${sort} = 'velocity_desc' THEN velocity_24h END DESC NULLS LAST,
        CASE WHEN ${sort} = 'newest' THEN last_pin_date END DESC NULLS LAST,
        total_saves DESC
      LIMIT ${pLim} OFFSET ${offset}
    )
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
      pu.velocity_24h,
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
          AND LOWER(ww.entity_key) = LOWER(BTRIM(COALESCE(pu.domain, '')))
      ) AS is_domain_watchlisted,
      COALESCE(rk.ranked_keywords, '[]'::jsonb) AS ranked_keywords
    FROM paged_urls pu
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'keyword', sub.keyword,
          'keyword_slug', sub.keyword_slug,
          'rank_position', sub.best_rank,
          'is_displaced', sub.is_displaced
        )
        ORDER BY sub.is_displaced ASC, sub.best_rank ASC NULLS LAST
      ) AS ranked_keywords
      FROM (
        SELECT
          tk.keyword,
          MAX(tk.canonical_keyword) AS keyword_slug,
          MIN(COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank)) AS best_rank,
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
        ORDER BY BOOL_AND(ksp.is_displaced) ASC, MIN(COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank)) ASC NULLS LAST
        LIMIT 8
      ) sub
    ) rk ON TRUE;
  `;

  const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
  const total_pages = Math.ceil(total / pLim);
  const candidateDomains = Array.from(new Set(
    (rows || []).map((r) => normalizeExternalDomain(r?.domain)).filter(Boolean)
  ));
  const dossierDomainSet = candidateDomains.length > 0
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
    : new Set();

  return {
    urls: rows.map((r) => {
      const rkList = Array.isArray(r.ranked_keywords) ? r.ranked_keywords : [];
      const normDom = normalizeExternalDomain(r?.domain);
      const isDomWatchlisted = Boolean(r.is_domain_watchlisted);
      const pinCount = Number(r.pin_count || 0);
      const ageMeta = formatUrlPinAgeMeta({
        pinCount,
        lastPinDate: r.last_pin_date || r.first_pin_date || null,
        ageSpanDays: r.age_span_days
      });
      return {
        clean_slug: r.clean_slug,
        sample_url: safeDestUrl(r.sample_url),
        ...(r.top_pin_image !== undefined ? { top_pin_image: safeImageUrl(r.top_pin_image) } : {}),
        domain: r.domain,
        pin_count: pinCount,
        official_pin_count: Number(r.official_pin_count || 0),
        curator_pin_count: Number(r.curator_pin_count || 0),
        total_saves: Number(r.total_saves || 0),
        avg_saves: Number(r.avg_saves || 0),
        total_repins: Number(r.total_repins || 0),
        velocity_24h: (r.velocity_24h !== null && r.velocity_24h !== undefined && Number.isFinite(Number(r.velocity_24h))) ? Number(r.velocity_24h) : null,
        latest_pin_age_days: ageMeta.latest_pin_age_days,
        age_span_days: ageMeta.age_span_days,
        pin_age_label: ageMeta.pin_age_label,
        is_domain_watchlisted: isDomWatchlisted,
        has_domain_dossier: Boolean(isDomWatchlisted || (normDom && dossierDomainSet.has(normDom))),
        ranked_keywords: rkList.map((kw) => {
          const decodedKw = kw?.keyword ? decodeHtmlEntities(kw.keyword) : '';
          return {
            ...kw,
            keyword: decodedKw,
            keyword_slug: kw?.keyword_slug || (decodedKw ? toCanonicalKeywordSlug(decodedKw) : '')
          };
        }),
        first_pin_date: r.first_pin_date,
        last_pin_date: r.last_pin_date,
        is_product: Boolean(r.is_product),
        is_affiliate: Boolean(r.is_affiliate || (normDom && isSharedMultiTenantHost(normDom)))
      };
    }),
    total,
    primary_domain: primaryDomain || null,
    verified_domains: verifiedDomains,
    include_curators: includeCuratorsInQuery,
    scope: activeScope,
    page: pNum,
    limit: pLim,
    total_pages
  };
}
