/**
 * src/modules/creators/creator-top-url-pins.mjs
 *
 * Extracted Top Destination URL drilldown & domain-resolution helpers (`< 230 LOC`).
 * Re-exported via `creator-top-urls.mjs` to enforce `< 485 LOC` module bounds.
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { decodeWireTextOnce, sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { deriveDisplacedOrigin } from '../../domain/dual-serp-origin.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { PINTEREST_METRIC_CEILING } from '../../lib/hydration-sql.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { CREATOR_PLACEHOLDER_HANDLES } from './creator-verified-domains-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql, creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from './creator-verified-domains-sql.mjs';

export const safeDestUrl = (raw) => (typeof raw === 'string' && raw ? (sanitizeDestinationUrl(raw) || '') : '');
export const safeImageUrl = (raw) => (typeof raw === 'string' && raw ? (sanitizeHttpUrl(raw, { allowRelative: false }) || '') : '');

function posRank(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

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

export async function resolveCreatorPrimaryDomain(sql, numericId, {
  workspaceId = null, hasFullSweep = undefined, preloadedProfile = null
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId);
  let cleanUsername = '';
  let c = preloadedProfile;
  if (!c) {
    [c] = wid !== null && typeof hasFullSweep !== 'boolean'
      ? await sql`SELECT cp.username, cp.website_url, cp.metadata, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE cp.id = ${numericId} LIMIT 1;`
      : await sql`SELECT username, website_url, metadata FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
  }
  const effectiveFullSweep = typeof hasFullSweep === 'boolean'
    ? hasFullSweep
    : (wid !== null ? Boolean(c?.has_full_sweep) : true);
  if (c?.username) cleanUsername = normalizePinterestUsername(c.username);
  const safeWebsiteUrl = safeDestUrl(c?.website_url);
  const verifiedInfo = await resolveCreatorVerifiedDomainsFromDb(sql, {
    compId: numericId,
    username: cleanUsername,
    websiteUrl: safeWebsiteUrl || '',
    metadata: c?.metadata || {},
    wid,
    effectiveFullSweep
  });
  return {
    primaryDomain: verifiedInfo.primaryVerifiedDomain || '',
    verifiedDomains: verifiedInfo.verifiedDomains,
    brandPreviewAliases: verifiedInfo.brandPreviewAliases,
    bioDomain: verifiedInfo.bioDomain || '',
    isBioDomainVerified: verifiedInfo.isBioDomainVerified,
    isBioSharedHost: verifiedInfo.isBioSharedHost,
    cleanUsername,
    hasFullSweep: effectiveFullSweep
  };
}

/**
 * Drilldown pins behind a creator's destination URL slug (`GET /api/creators/top-urls/pins`).
 */
export async function getTopDestinationUrlPins(sql, competitorId, {
  workspaceId = null, workspace_id = null, slug = '', url = '', domain = '', scope = '', include_curators = false, limit = 10, offset = 0, hasFullSweep = undefined
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId ?? workspace_id) || DEFAULT_WORKSPACE_ID;
  const numericId = await resolveLocalCompetitorId(sql, competitorId, { throwOnError: true });
  if (!numericId || isNaN(numericId)) throw new Error('Valid competitorId is required.');
  const cleanSlug = normalizeUrlSlugInput(slug, url);
  if (!cleanSlug) {
    const err = new Error('slug or url is required.');
    err.status = 400;
    throw err;
  }
  const cleanDomain = String(domain || '').trim().toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '').replace(/\/.*$/, '').replace(/^www\./, '');
  const pLim = Math.max(1, Math.min(Number(limit) || 10, 100));
  const pOff = Math.max(0, Number(offset) || 0);
  const wantCurators = include_curators === true || include_curators === 'true';
  const { verifiedDomains, brandPreviewAliases, cleanUsername, hasFullSweep: effectiveFullSweep } = await resolveCreatorPrimaryDomain(sql, numericId, { workspaceId: wid, hasFullSweep });
  const hasVerifiedDomains = verifiedDomains.length > 0;
  const rawScope = String(scope || '').trim().toLowerCase();
  const activeScope = (rawScope === 'official' || rawScope === 'curators' || rawScope === 'ecosystem' || rawScope === 'external')
    ? rawScope
    : (wantCurators && hasVerifiedDomains ? 'ecosystem' : 'official');
  const visiblePinFilterSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'paged' });
  const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));

  const rows = await sql`
    WITH matched AS (
      SELECT DISTINCT ON (ump.pin_id)
        ump.pin_id,
        ump.title,
        ump.description,
        ump.image_url,
        ump.destination_url,
        COALESCE(ump.clean_domain, NULLIF(LOWER(BTRIM(ump.domain)), ''), '') AS clean_domain,
        ump.board_id,
        ump.board_name,
        ump.save_count,
        ump.repin_count,
        ump.comment_count,
        ump.created_at_pinterest,
        ump.is_product,
        ump.is_video
      FROM public.universal_master_pins ump
      LEFT JOIN public.competitor_board_pins cbp
        ON ${effectiveFullSweep} = TRUE AND cbp.pin_id = ump.pin_id AND cbp.competitor_id = ${numericId}
      WHERE ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(sql, 'ump')}
        AND COALESCE(ump.destination_url, '') <> ''
        AND NOT (
          COALESCE(
            NULLIF(ump.clean_domain, ''),
            REGEXP_REPLACE(LOWER(COALESCE(ump.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')
          ) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}
        )
        AND (
          (${activeScope} <> 'curators' AND (
            (${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId})
            OR (${cleanUsername} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${cleanUsername} AND ${visiblePinFilterSql})
            OR (${hasVerifiedDomains} = TRUE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ANY(${verifiedDomains}::text[]) AND ${visiblePinFilterSql}
              AND (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${CREATOR_PLACEHOLDER_HANDLES}::text[])
                OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${brandPreviewAliases}::text[])))
          ))
          OR (${activeScope} IN ('ecosystem', 'curators') AND ${hasVerifiedDomains} = TRUE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ANY(${verifiedDomains}::text[])
            AND ${visiblePinFilterSql}
            AND (${activeScope} = 'ecosystem' OR (cbp.competitor_id IS NULL AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) <> ${cleanUsername})))
        )
        AND (
          ${cleanDomain} = ''
          OR COALESCE(NULLIF(ump.clean_domain, ''), REGEXP_REPLACE(LOWER(COALESCE(ump.destination_url, '')), '^https?://(?:www\\.)?([^/?#:]+).*$', '\\1')) = ${cleanDomain}
        )
        AND REGEXP_REPLACE(
          LOWER(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(ump.destination_url, 'https?://(www\\.)?[^/]+', ''), '\\?.*$', ''), '#.*$', '')),
          '/+$', ''
        ) = ${cleanSlug}
      ORDER BY ump.pin_id
    ),
    paged AS MATERIALIZED (
      SELECT *, COUNT(*) OVER()::int AS total_count
      FROM matched
      ORDER BY save_count DESC NULLS LAST, created_at_pinterest DESC NULLS LAST, pin_id ASC
      LIMIT ${pLim} OFFSET ${pOff}
    ),
    ${velocityGateCtesSql}
    gated_paged AS (
      SELECT
        p.*,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL::double precision
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(p.save_count, 0) >= ${ceilLitSql} THEN 0::double precision
          ELSE pvg.ws_daily_save_velocity
        END AS gated_daily_save_velocity,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL::bigint
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(p.save_count, 0) >= ${ceilLitSql} THEN 0::bigint
          ELSE pvg.ws_delta_saves_24h
        END AS gated_delta_saves_24h
      FROM paged p
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = p.pin_id
    )
    SELECT
      p.pin_id,
      p.title,
      p.description,
      p.image_url,
      p.destination_url,
      p.clean_domain,
      p.board_id,
      p.board_name,
      p.save_count,
      p.repin_count,
      p.comment_count,
      p.gated_daily_save_velocity AS daily_save_velocity,
      p.gated_delta_saves_24h AS delta_saves_24h,
      p.created_at_pinterest,
      p.is_product,
      p.is_video,
      p.total_count,
      EXISTS (
        SELECT 1 FROM public.workspace_creator_tracked_pins t
        WHERE t.workspace_id = ${wid} AND t.competitor_id = ${numericId} AND t.pin_id = p.pin_id AND t.is_active = TRUE
      ) AS is_tracked,
      ksp.active_keyword,
      ksp.active_keyword_slug,
      CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL END AS rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL END AS guest_rank_position,
      NULLIF(ksp.last_known_rank, 0) AS last_known_rank,
      NULLIF(ksp.last_known_guest_rank, 0) AS last_known_guest_rank,
      ksp.auth_last_seen_at,
      ksp.guest_last_seen_at,
      COALESCE(ksp.is_displaced, FALSE) AS is_displaced
    FROM gated_paged p
    LEFT JOIN LATERAL (
      SELECT
        tk.keyword AS active_keyword,
        tk.canonical_keyword AS active_keyword_slug,
        s.rank_position,
        s.guest_rank_position,
        s.last_known_rank,
        s.last_known_guest_rank,
        s.auth_last_seen_at,
        s.guest_last_seen_at,
        s.is_displaced
      FROM public.keyword_serp_positions s
      JOIN public.tracked_keywords tk ON tk.id = s.keyword_id
      WHERE s.workspace_id = ${wid}
        AND s.pin_id = p.pin_id
        AND (s.rank_position IS NOT NULL OR s.guest_rank_position IS NOT NULL OR s.last_known_rank IS NOT NULL OR s.last_known_guest_rank IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM public.keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = s.keyword_id AND kip.pin_id = s.pin_id
        )
      ORDER BY s.is_displaced ASC, NULLIF(s.rank_position, 0) ASC NULLS LAST, NULLIF(s.guest_rank_position, 0) ASC NULLS LAST, NULLIF(s.last_known_rank, 0) ASC NULLS LAST, NULLIF(s.last_known_guest_rank, 0) ASC NULLS LAST
      LIMIT 1
    ) ksp ON TRUE
    ORDER BY p.save_count DESC NULLS LAST, p.created_at_pinterest DESC NULLS LAST, p.pin_id ASC;
  `;

  const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
  return {
    pins: rows.map((r) => {
      const authRank = r.is_displaced ? null : posRank(r.rank_position);
      const guestRank = r.is_displaced ? null : posRank(r.guest_rank_position);
      const lastKnownAuth = posRank(r.last_known_rank);
      const lastKnownGuest = posRank(r.last_known_guest_rank);
      const displaced = Boolean(r.is_displaced) && authRank === null && guestRank === null;
      const displacedOrigin = displaced
        ? deriveDisplacedOrigin({ ...r, rank_position: null, guest_rank_position: null, last_known_rank: lastKnownAuth, last_known_guest_rank: lastKnownGuest, is_displaced: true })
        : null;
      return {
        pin_id: r.pin_id,
        title: decodeWireTextOnce(r.title || ''),
        description: decodeWireTextOnce(r.description || ''),
        image_url: safeImageUrl(r.image_url),
        destination_url: safeDestUrl(r.destination_url),
        domain: normalizeExternalDomain(r.clean_domain) || '',
        board_id: r.board_id || null,
        board_name: decodeWireTextOnce(r.board_name || ''),
        save_count: Number(r.save_count || 0),
        repin_count: r.repin_count != null ? Number(r.repin_count) : null,
        comment_count: Number(r.comment_count || 0),
        velocity_24h: ((v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null))(r.delta_saves_24h ?? r.daily_save_velocity),
        created_at_pinterest: r.created_at_pinterest || null,
        is_product: Boolean(r.is_product),
        is_video: Boolean(r.is_video),
        is_tracked: Boolean(r.is_tracked),
        has_dossier: r.has_dossier !== undefined ? Boolean(r.has_dossier) : true,
        active_keyword: r.active_keyword ? decodeWireTextOnce(r.active_keyword) : null,
        active_keyword_slug: r.active_keyword_slug || (r.active_keyword ? toCanonicalKeywordSlug(decodeWireTextOnce(r.active_keyword)) : null),
        rank_position: authRank,
        guest_rank_position: guestRank,
        last_known_rank: lastKnownAuth,
        last_known_guest_rank: lastKnownGuest,
        is_displaced: displaced,
        displaced_origin: displacedOrigin
      };
    }),
    total,
    slug: decodeWireTextOnce(cleanSlug),
    domain: normalizeExternalDomain(cleanDomain) || null,
    limit: pLim,
    offset: pOff
  };
}
