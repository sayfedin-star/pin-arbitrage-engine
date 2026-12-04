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
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { resolveNumericCompetitorId } from './competitors-crud.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';

const safeDestUrl = (raw) => (typeof raw === 'string' && raw ? (sanitizeDestinationUrl(raw) || '') : '');
const safeImageUrl = (raw) => (typeof raw === 'string' && raw ? (sanitizeHttpUrl(raw, { allowRelative: false }) || '') : '');

function normalizeUrlSlugInput(rawSlug = '', rawUrl = '') {
  const src = String(rawSlug || rawUrl || '').trim();
  if (!src) return '';
  let candidate = src;
  if (/^https?:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).pathname;
    } catch (_) {
      candidate = candidate.replace(/^https?:\/\/(?:www\.)?[^/]+/i, '');
    }
  }
  candidate = candidate.split('?')[0].split('#')[0].trim().toLowerCase().replace(/\/+$/, '');
  if (candidate && !candidate.startsWith('/')) candidate = `/${candidate}`;
  return candidate === '/' ? '' : candidate;
}

async function resolveCreatorPrimaryDomain(sql, numericId) {
  let primaryDomain = '';
  let cleanUsername = '';
  try {
    const [c] = await sql`SELECT username, website_url FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    if (c?.username) cleanUsername = normalizePinterestUsername(c.username);
    const safeWebsiteUrl = safeDestUrl(c?.website_url);
    if (safeWebsiteUrl) {
      try {
        const candidate = new URL(safeWebsiteUrl).hostname.toLowerCase().replace(/^www\./, '');
        if (candidate && !isPinterestInternalDomain(candidate)) primaryDomain = candidate;
      } catch (_) {}
    }
    if (!primaryDomain) {
      const [domRow] = await sql`
        WITH direct_pins AS (
          SELECT DISTINCT ON (pin_id) pin_id, clean_domain, save_count
          FROM (
            SELECT cbp.pin_id, ump.clean_domain, ump.save_count, 0 AS src_priority
            FROM competitor_board_pins cbp
            JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
            WHERE cbp.competitor_id = ${numericId}
              AND ump.pin_id ~ '^[0-9]{10,30}$'
            UNION ALL
            SELECT ump.pin_id, ump.clean_domain, ump.save_count, 1 AS src_priority
            FROM universal_master_pins ump
            WHERE ${cleanUsername} <> ''
              AND ump.pin_id ~ '^[0-9]{10,30}$'
              AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUsername}
          ) dp_raw
          ORDER BY pin_id, src_priority ASC
        )
        SELECT COALESCE(clean_domain, '') AS clean_dom
        FROM direct_pins
        WHERE COALESCE(clean_domain, '') <> ''
          AND NOT (LOWER(BTRIM(clean_domain)) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        GROUP BY clean_dom
        ORDER BY COUNT(*) DESC, SUM(COALESCE(save_count, 0)) DESC
        LIMIT 1;
      `;
      if (domRow?.clean_dom) primaryDomain = domRow.clean_dom;
    }
  } catch (_) {}
  return { primaryDomain, cleanUsername };
}

/**
 * Top Destination URLs Intelligence:
 * Excludes ONLY `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX`, joins `ranked_keywords` via `LATERAL` AFTER `LIMIT/OFFSET`,
 * and returns `pin_count`, `total_saves`, `total_repins`, `velocity_24h`, `age_span_days`, `is_domain_watchlisted`.
 */
export async function getTopDestinationUrls(sql, competitorId, {
  workspaceId = null,
  workspace_id = null,
  limit = 50,
  page = 1,
  search = '',
  sort = 'saves_desc',
  filter_type = 'all',
  scope = 'ecosystem'
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');

  const { primaryDomain, cleanUsername } = await resolveCreatorPrimaryDomain(sql, numericId);

  const pLim = Math.max(1, Math.min(Number(limit) || 50, 200));
  const pNum = Math.max(1, Number(page) || 1);
  const offset = (pNum - 1) * pLim;
  const cleanSearch = (search && typeof search === 'string' && search.trim())
    ? escapeSqlWildcards(search.toLowerCase().trim())
    : null;
  const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;
  const activeScope = (scope === 'official' || scope === 'curators' || scope === 'ecosystem' || scope === 'external') ? scope : 'ecosystem';

  const rows = await sql`
    WITH direct_creator_pins AS (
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
        WHERE cbp.competitor_id = ${numericId}
          AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT
          ump.pin_id, ump.destination_url, ump.clean_domain, ump.domain,
          ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.delta_saves_24h,
          ump.created_at_pinterest, ump.is_product, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND (
            (${cleanUsername} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUsername})
            OR (
              ${primaryDomain} <> ''
              AND ump.clean_domain = ${primaryDomain}
              AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
            )
          )
      ) dcp_raw
      ORDER BY pin_id, src_priority ASC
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
          ${primaryDomain} = ''
          OR (${activeScope} IN ('official', 'ecosystem') AND COALESCE(NULLIF(LOWER(BTRIM(dcp.clean_domain)), ''), REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ${primaryDomain})
          OR (${activeScope} = 'external' AND COALESCE(NULLIF(LOWER(BTRIM(dcp.clean_domain)), ''), REGEXP_REPLACE(LOWER(COALESCE(dcp.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) <> ${primaryDomain})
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
      FROM universal_master_pins ump
      WHERE ${primaryDomain} <> ''
        AND ${activeScope} IN ('ecosystem', 'curators')
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ump.clean_domain = ${primaryDomain}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${cleanUsername})
        AND COALESCE(ump.destination_url, '') <> ''
        AND NOT (LOWER(BTRIM(COALESCE(ump.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        AND NOT EXISTS (SELECT 1 FROM direct_creator_pins dcp_ex WHERE dcp_ex.pin_id = ump.pin_id)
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
        BOOL_OR(COALESCE(link_domain ILIKE '%amazon%' OR link_domain ILIKE '%amzn.to%' OR link_domain ILIKE '%etsy%' OR link_domain ILIKE '%shopify%' OR link_domain ILIKE '%rstyle%' OR link_domain ILIKE '%liketoknow%' OR link_domain ILIKE '%shopstyle%' OR link_domain ILIKE '%shareasale%' OR link_domain ILIKE '%rewardstyle%', false)) AS is_affiliate
      FROM base
      WHERE clean_slug IS NOT NULL AND clean_slug <> '' AND clean_slug <> '/'
      GROUP BY clean_slug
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
          AND LOWER(BTRIM(ww.entity_key)) = LOWER(BTRIM(COALESCE(pu.domain, '')))
      ) AS is_domain_watchlisted,
      COALESCE(rk.ranked_keywords, '[]'::jsonb) AS ranked_keywords
    FROM paged_urls pu
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'keyword', sub.keyword,
          'rank_position', sub.best_rank,
          'is_displaced', sub.is_displaced
        )
        ORDER BY sub.is_displaced ASC, sub.best_rank ASC NULLS LAST
      ) AS ranked_keywords
      FROM (
        SELECT
          tk.keyword,
          MIN(COALESCE(ksp.rank_position, ksp.last_known_rank)) AS best_rank,
          BOOL_AND(ksp.is_displaced) AS is_displaced
        FROM public.keyword_serp_positions ksp
        JOIN public.tracked_keywords tk ON tk.id = ksp.keyword_id
        WHERE ksp.pin_id = ANY(pu.pin_ids)
          AND (ksp.rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM public.keyword_ignored_pins kip
            WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
        GROUP BY tk.keyword
        ORDER BY BOOL_AND(ksp.is_displaced) ASC, MIN(COALESCE(ksp.rank_position, ksp.last_known_rank)) ASC NULLS LAST
        LIMIT 8
      ) sub
    ) rk ON TRUE;
  `;

  const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
  const total_pages = Math.ceil(total / pLim);

  return {
    urls: rows.map((r) => {
      const rkList = Array.isArray(r.ranked_keywords) ? r.ranked_keywords : [];
      return {
        clean_slug: r.clean_slug,
        sample_url: safeDestUrl(r.sample_url),
        ...(r.top_pin_image !== undefined ? { top_pin_image: safeImageUrl(r.top_pin_image) } : {}),
        domain: r.domain,
        pin_count: Number(r.pin_count || 0),
        official_pin_count: Number(r.official_pin_count || 0),
        curator_pin_count: Number(r.curator_pin_count || 0),
        total_saves: Number(r.total_saves || 0),
        avg_saves: Number(r.avg_saves || 0),
        total_repins: Number(r.total_repins || 0),
        velocity_24h: (r.velocity_24h !== null && r.velocity_24h !== undefined && Number.isFinite(Number(r.velocity_24h))) ? Number(r.velocity_24h) : null,
        age_span_days: Number(r.age_span_days || 0),
        is_domain_watchlisted: Boolean(r.is_domain_watchlisted),
        ranked_keywords: rkList.map((kw) => ({
          ...kw,
          keyword: kw?.keyword ? decodeHtmlEntities(kw.keyword) : ''
        })),
        first_pin_date: r.first_pin_date,
        last_pin_date: r.last_pin_date,
        is_product: Boolean(r.is_product),
        is_affiliate: Boolean(r.is_affiliate)
      };
    }),
    total,
    primary_domain: primaryDomain || null,
    scope: activeScope,
    page: pNum,
    limit: pLim,
    total_pages
  };
}

/**
 * Drilldown pins behind a creator's destination URL slug (`GET /api/creators/top-urls/pins`).
 */
export async function getTopDestinationUrlPins(sql, competitorId, {
  workspaceId = null, workspace_id = null, slug = '', url = '', domain = '', scope = 'ecosystem', limit = 50, offset = 0
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveNumericCompetitorId(sql, competitorId);
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  const cleanSlug = normalizeUrlSlugInput(slug, url);
  if (!cleanSlug) {
    const err = new Error('slug or url is required.');
    err.status = 400;
    throw err;
  }
  const cleanDomain = String(domain || '').trim().toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '').replace(/\/.*$/, '').replace(/^www\./, '');
  const pLim = Math.max(1, Math.min(Number(limit) || 50, 200));
  const pOff = Math.max(0, Number(offset) || 0);
  const activeScope = (scope === 'official' || scope === 'curators' || scope === 'ecosystem' || scope === 'external') ? scope : 'ecosystem';
  const { primaryDomain, cleanUsername } = await resolveCreatorPrimaryDomain(sql, numericId);

  const rows = await sql`
    WITH matched AS (
      SELECT DISTINCT ON (ump.pin_id)
        ump.pin_id,
        ump.title,
        ump.description,
        ump.image_url,
        ump.destination_url,
        COALESCE(NULLIF(LOWER(BTRIM(ump.clean_domain)), ''), NULLIF(LOWER(BTRIM(ump.domain)), ''), '') AS clean_domain,
        ump.board_id,
        ump.board_name,
        ump.save_count,
        ump.repin_count,
        ump.comment_count,
        ump.daily_save_velocity,
        ump.delta_saves_24h,
        ump.created_at_pinterest,
        ump.is_product,
        ump.is_video
      FROM public.universal_master_pins ump
      LEFT JOIN public.competitor_board_pins cbp
        ON cbp.pin_id = ump.pin_id AND cbp.competitor_id = ${numericId}
      WHERE ump.pin_id ~ '^[0-9]{10,30}$'
        AND COALESCE(ump.destination_url, '') <> ''
        AND NOT (
          COALESCE(
            NULLIF(LOWER(BTRIM(ump.clean_domain)), ''),
            REGEXP_REPLACE(LOWER(COALESCE(ump.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
          ) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        )
        AND (
          (${activeScope} <> 'curators' AND (
            cbp.competitor_id = ${numericId}
            OR (${cleanUsername} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUsername})
          ))
          OR (${activeScope} IN ('ecosystem', 'curators') AND ${primaryDomain} <> '' AND ump.clean_domain = ${primaryDomain}
            AND (${activeScope} = 'ecosystem' OR (cbp.competitor_id IS NULL AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) <> ${cleanUsername})))
        )
        AND (
          ${cleanDomain} = ''
          OR COALESCE(NULLIF(LOWER(BTRIM(ump.clean_domain)), ''), REGEXP_REPLACE(LOWER(COALESCE(ump.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ${cleanDomain}
        )
        AND REGEXP_REPLACE(
          LOWER(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(ump.destination_url, 'https?://(www\\.)?[^/]+', ''), '\\?.*$', ''), '#.*$', '')),
          '/+$', ''
        ) = ${cleanSlug}
      ORDER BY ump.pin_id
    ),
    paged AS (
      SELECT *, COUNT(*) OVER()::int AS total_count
      FROM matched
      ORDER BY COALESCE(save_count, 0) DESC, created_at_pinterest DESC NULLS LAST, pin_id ASC
      LIMIT ${pLim} OFFSET ${pOff}
    )
    SELECT
      p.*,
      EXISTS (
        SELECT 1 FROM public.workspace_creator_tracked_pins t
        WHERE t.workspace_id = ${wid} AND t.competitor_id = ${numericId} AND t.pin_id = p.pin_id AND t.is_active = TRUE
      ) AS is_tracked,
      ksp.active_keyword,
      ksp.rank_position
    FROM paged p
    LEFT JOIN LATERAL (
      SELECT tk.keyword AS active_keyword, COALESCE(s.rank_position, s.last_known_rank) AS rank_position
      FROM public.keyword_serp_positions s
      JOIN public.tracked_keywords tk ON tk.id = s.keyword_id
      WHERE s.pin_id = p.pin_id
        AND (s.rank_position IS NOT NULL OR s.last_known_rank IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM public.keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = s.keyword_id AND kip.pin_id = s.pin_id
        )
      ORDER BY s.is_displaced ASC, s.rank_position ASC NULLS LAST
      LIMIT 1
    ) ksp ON TRUE;
  `;

  const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
  return {
    pins: rows.map((r) => ({
      pin_id: r.pin_id,
      title: decodeHtmlEntities(r.title || ''),
      description: decodeHtmlEntities(r.description || ''),
      image_url: safeImageUrl(r.image_url),
      destination_url: safeDestUrl(r.destination_url),
      domain: r.clean_domain || '',
      board_id: r.board_id || null,
      board_name: decodeHtmlEntities(r.board_name || ''),
      save_count: Number(r.save_count || 0),
      repin_count: Number(r.repin_count || 0),
      comment_count: Number(r.comment_count || 0),
      velocity_24h: ((v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null))(r.delta_saves_24h ?? r.daily_save_velocity),
      created_at_pinterest: r.created_at_pinterest || null,
      is_product: Boolean(r.is_product),
      is_video: Boolean(r.is_video),
      is_tracked: Boolean(r.is_tracked),
      active_keyword: r.active_keyword ? decodeHtmlEntities(r.active_keyword) : null,
      rank_position: r.rank_position !== null && r.rank_position !== undefined ? Number(r.rank_position) : null
    })),
    total,
    slug: cleanSlug,
    domain: cleanDomain || null,
    limit: pLim,
    offset: pOff
  };
}
