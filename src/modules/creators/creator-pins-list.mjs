/**
 * src/modules/creators/creator-pins-list.mjs
 *
 * Layer 4 — Account Studio Creator Pin Catalog Listing with filtering, sorting,
 * pagination, folder scoping, post-LIMIT SERP rank & tracked-pin overlay, and
 * collapsed 2-statement execution (`rows` || `facets+totals`).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl, sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { workspaceHasFullSweepCreatorSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { deriveBrandPreviewAlias } from './creator-detail-service.mjs';
import { fetchCreatorPinsFacetsAndTotals } from './creator-pins-totals.mjs';

function sanitizeExternalPinUrl(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (s.startsWith('/') && !s.startsWith('//')) return '';
  return sanitizeDestinationUrl(s);
}

function extractDomainFromSafeWebsiteUrl(raw) {
  const safe = sanitizeExternalPinUrl(raw);
  if (!safe) return '';
  try {
    const host = new URL(safe).hostname.toLowerCase().replace(/^www\./, '');
    return host && !isPinterestInternalDomain(host) ? host : '';
  } catch (_) {
    return '';
  }
}

export function computePinStage(velocity, deltaSaves = 0, ageDays = null) {
  if (velocity < 0.5) return 'DORMANT';
  if (deltaSaves < 0 && velocity < 2) return 'COOLING';
  if (ageDays !== null && ageDays !== undefined && ageDays <= 14) return 'NEW';
  if (velocity >= 10) return 'GROWING';
  if (velocity >= 2) return 'MATURE';
  return 'COOLING';
}

const parseOptNum = (v, { int = false, min = 0 } = {}) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) return null;
  return int ? Math.floor(n) : n;
};

async function resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, {
  username, wid, hasFullSweep, prefetchedProfile
}) {
  let cleanUsername = username ? normalizePinterestUsername(username) : null;
  const rawCompArg = String(competitorIdOrUsername ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompArg) ? parseInt(rawCompArg, 10) : NaN;
  let primaryDomain = '';
  let resolvedFullSweep = typeof hasFullSweep === 'boolean' ? hasFullSweep : null;

  if (prefetchedProfile && typeof prefetchedProfile === 'object' && prefetchedProfile.id != null) {
    const ownedHandle = normalizePinterestUsername(prefetchedProfile.username);
    if (cleanUsername && ownedHandle && cleanUsername !== ownedHandle) {
      return { numericId: null, cleanUsername: null, primaryDomain: '', effectiveFullSweep: false };
    }
    numericId = Number(prefetchedProfile.id);
    cleanUsername = prefetchedProfile.username;
    primaryDomain = extractDomainFromSafeWebsiteUrl(prefetchedProfile.website_url);
    if (resolvedFullSweep === null) resolvedFullSweep = Boolean(prefetchedProfile.has_full_sweep);
  } else if (!isNaN(numericId) && numericId > 0) {
    try {
      const [c] = await sql`SELECT cp.id, cp.username, cp.website_url, ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE cp.id = ${numericId} LIMIT 1;`;
      if (c) {
        if (cleanUsername && normalizePinterestUsername(c.username) !== cleanUsername) {
          numericId = null;
        } else {
          cleanUsername = c.username;
          primaryDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
          if (resolvedFullSweep === null) resolvedFullSweep = Boolean(c.has_full_sweep);
        }
      } else {
        numericId = null;
      }
    } catch (_) {
      numericId = null;
    }
  } else {
    if (!cleanUsername) cleanUsername = normalizePinterestUsername(rawCompArg);
    numericId = null;
    if (cleanUsername) {
      try {
        const [c] = await sql`SELECT cp.id, cp.username, cp.website_url, ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE LOWER(cp.username) = ${cleanUsername} LIMIT 1;`;
        if (c) {
          numericId = c.id;
          cleanUsername = c.username;
          primaryDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
          if (resolvedFullSweep === null) resolvedFullSweep = Boolean(c.has_full_sweep);
        }
      } catch (_) {}
    }
  }

  if (primaryDomain && isPinterestInternalDomain(primaryDomain)) primaryDomain = '';
  return { numericId, cleanUsername, primaryDomain, effectiveFullSweep: Boolean(resolvedFullSweep) };
}

/**
 * List all creator pins from 4-table SSOT inventory with rich filtering, sorting,
 * pagination, folder scoping, and post-LIMIT LATERAL SERP / tracked-pin enrichment.
 */
export async function listCompetitorAccountPins(sql, competitorIdOrUsername, opts = {}) {
  const {
    username = '', search = '', q = '', board = '', board_id = '',
    min_saves = '', max_saves = '', min_repins = '', max_repins = '',
    min_age_days = '', max_age_days = '', min_velocity = '', min_velocity_24h = '',
    link_filter = 'all', link_state = '', sort = 'saves_desc', page = 1, limit = 50,
    qualified_only = false, product_only = false, articles_only = false, ranked_only = false,
    stage = '', high_velocity = false, changed_only = false, scope = 'official',
    workspaceId = null, workspace_id = null, folderId = null, folder_id = null,
    hasFullSweep = undefined, prefetchedProfile = null
  } = opts;
  const rawWid = workspaceId ?? workspace_id;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : 1;
  const rawFid = folderId ?? folder_id;
  const safeFolderId = (rawFid !== null && rawFid !== undefined && String(rawFid).trim() !== '' && Number.isInteger(Number(rawFid)) && Number(rawFid) > 0)
    ? Number(rawFid)
    : null;

  const target = await resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, {
    username, wid, hasFullSweep, prefetchedProfile
  });
  const { numericId, cleanUsername, effectiveFullSweep } = target;
  let { primaryDomain } = target;
  if (!numericId) {
    return { pins: [], total: 0, qualified_total: 0, page: 1, limit, total_pages: 0, boards: [] };
  }

  const normCreatorUser = normalizePinterestUsername(cleanUsername || '');
  const visiblePinFilterSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');

  if (!primaryDomain) {
    try {
      const [domRow] = await sql`
        WITH direct_pins AS (
          SELECT DISTINCT ON (pin_id) pin_id, clean_domain, save_count
          FROM (
            SELECT cbp.pin_id, ump.clean_domain, ump.save_count, 0 AS src_priority
            FROM competitor_board_pins cbp
            JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
            WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$'
            UNION ALL
            SELECT ump.pin_id, ump.clean_domain, ump.save_count, 1 AS src_priority
            FROM universal_master_pins ump
            WHERE ${normCreatorUser} <> '' AND ump.pin_id ~ '^[0-9]{10,30}$'
              AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreatorUser}
              AND ${visiblePinFilterSql}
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
    } catch (_) {}
  }

  const pNum = Math.max(1, parseInt(page, 10) || 1);
  const pLim = Math.max(1, Math.min(parseInt(limit, 10) || 50, 1000));
  const offset = (pNum - 1) * pLim;
  const minSavesNum = parseOptNum(min_saves, { int: true, min: 0 });
  const maxSavesNum = parseOptNum(max_saves, { int: true, min: 0 });
  const minRepinsNum = parseOptNum(min_repins, { int: true, min: 0 });
  const maxRepinsNum = parseOptNum(max_repins, { int: true, min: 0 });
  const minAgeDaysNum = parseOptNum(min_age_days, { int: true, min: 0 });
  const maxAgeDaysNum = parseOptNum(max_age_days, { int: true, min: 0 });
  const minVelNum = parseOptNum(min_velocity !== '' && min_velocity != null ? min_velocity : min_velocity_24h, { min: 0 });
  const rawLinkState = String(link_state || link_filter || 'all').trim().toLowerCase();
  const activeLinkState = (rawLinkState === 'linked' || rawLinkState === 'has_link') ? 'linked' : (rawLinkState === 'linkless' ? 'linkless' : 'all');
  const rawSearchStr = String(search || q || '').trim();
  const cleanSearch = rawSearchStr ? escapeSqlWildcards(rawSearchStr.toLowerCase()) : null;
  const searchPattern = cleanSearch ? `%${cleanSearch}%` : null;
  const cleanBoardId = (board_id && String(board_id).trim()) ? String(board_id).trim() : null;
  const boardPattern = (board && String(board).trim()) ? String(board).trim().toLowerCase() : null;
  const rawSlug = boardPattern ? boardPattern.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null;
  const cleanBoardSlug = (rawSlug && rawSlug.length > 0) ? rawSlug : null;
  const stageFilter = (stage && typeof stage === 'string' && stage.trim()) ? stage.trim().toUpperCase() : null;
  const isHighVelocity = Boolean(high_velocity);
  const isChangedOnly = Boolean(changed_only);
  const activeScope = (scope === 'ecosystem' || scope === 'curators' || scope === 'external' || scope === 'domain_only') && primaryDomain
    ? scope
    : (scope === 'all' ? 'all' : 'official');
  const restrictToPrimaryDomain = activeScope === 'domain_only' && Boolean(primaryDomain);
  const brandPreviewAlias = deriveBrandPreviewAlias(primaryDomain);
  const folderScopeFilterSql = safeFolderId !== null
    ? sql`
        AND (
          EXISTS (SELECT 1 FROM folder_competitor_items fci_f WHERE fci_f.folder_id = ${safeFolderId} AND fci_f.workspace_id = ${wid} AND fci_f.competitor_id = ${numericId})
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_f WHERE ctp_f.workspace_id = ${wid} AND ctp_f.folder_id = ${safeFolderId} AND ctp_f.pin_id = e.pin_id AND ctp_f.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp_f
            JOIN keyword_folder_items kfi_f ON kfi_f.keyword_id = ksp_f.keyword_id AND kfi_f.workspace_id = ${wid}
            WHERE ksp_f.workspace_id = ${wid} AND kfi_f.folder_id = ${safeFolderId} AND ksp_f.pin_id = e.pin_id
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_f WHERE kip_f.workspace_id = ${wid} AND kip_f.keyword_id = ksp_f.keyword_id AND kip_f.pin_id = ksp_f.pin_id)
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp_f WHERE wnp_f.workspace_id = ${wid} AND wnp_f.folder_id = ${safeFolderId} AND wnp_f.pin_id = e.pin_id)
          OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp_f WHERE wctp_f.workspace_id = ${wid} AND wctp_f.source_folder_id = ${safeFolderId} AND wctp_f.pin_id = e.pin_id AND wctp_f.is_active = TRUE)
        )
      `
    : sql``;

  const rowsPromise = sql`
    WITH direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id) *
      FROM (
        SELECT
          cbp.competitor_id, cbp.board_id, cbp.pin_id, cb.name AS cb_board_name,
          ump.title, ump.description, ump.clean_domain, ump.domain, ump.destination_url,
          ump.board_name, ump.board_slug, ump.image_url, ump.save_count, ump.repin_count,
          ump.comment_count, ump.share_count, ump.daily_save_velocity, ump.delta_saves_24h,
          ump.delta_repins_24h, ump.dominant_color, ump.visual_annotations, ump.alt_text,
          ump.created_at_pinterest, ump.first_discovered_at, ump.updated_at, ump.is_product, ump.is_linkless,
          0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        LEFT JOIN competitor_boards cb ON cb.competitor_id = cbp.competitor_id AND cb.board_id = cbp.board_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT
          ${numericId}::int AS competitor_id, ump.board_id AS board_id, ump.pin_id, NULL::text AS cb_board_name,
          ump.title, ump.description, ump.clean_domain, ump.domain, ump.destination_url,
          ump.board_name, ump.board_slug, ump.image_url, ump.save_count, ump.repin_count,
          ump.comment_count, ump.share_count, ump.daily_save_velocity, ump.delta_saves_24h,
          ump.delta_repins_24h, ump.dominant_color, ump.visual_annotations, ump.alt_text,
          ump.created_at_pinterest, ump.first_discovered_at, ump.updated_at, ump.is_product, ump.is_linkless,
          1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${visiblePinFilterSql}
          AND (
            (${normCreatorUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreatorUser})
            OR (
              ${primaryDomain} <> ''
              AND ump.clean_domain = ${primaryDomain}
              AND (
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR (${brandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${brandPreviewAlias})
              )
            )
          )
      ) dp_raw
      ORDER BY pin_id, src_priority ASC
    ),
    enriched AS (
      SELECT
        dp.competitor_id, dp.board_id, dp.pin_id,
        CASE WHEN ${activeScope} = 'external' THEN 'external'::text ELSE 'official'::text END AS attribution_source,
        ${cleanUsername || ''}::text AS curator_username,
        COALESCE(dp.title, '') AS title, COALESCE(dp.description, '') AS description,
        COALESCE(dp.clean_domain, dp.domain, '') AS link_domain, COALESCE(dp.destination_url, '') AS destination_url,
        COALESCE(dp.cb_board_name, dp.board_name, '') AS board_name, dp.board_slug, COALESCE(dp.image_url, '') AS image_url,
        COALESCE(dp.save_count, 0)::bigint AS save_count, COALESCE(dp.repin_count, 0)::bigint AS repin_count,
        COALESCE(dp.comment_count, 0)::int AS comment_count, COALESCE(dp.share_count, 0)::bigint AS share_count,
        dp.daily_save_velocity::numeric AS velocity, dp.delta_saves_24h::numeric AS delta_saves_24h,
        COALESCE(dp.delta_repins_24h, 0)::numeric AS delta_repins_24h, COALESCE(dp.is_linkless, FALSE) AS is_linkless,
        COALESCE(NULLIF(dp.dominant_color, '#888888'), '#888888') AS dominant_color,
        COALESCE(CASE WHEN jsonb_typeof(dp.visual_annotations) = 'array' AND jsonb_array_length(dp.visual_annotations) > 0 THEN dp.visual_annotations ELSE NULL END, '[]'::jsonb) AS annotations,
        '{}'::jsonb AS reactions, COALESCE(dp.alt_text, '') AS alt_text,
        dp.created_at_pinterest, dp.first_discovered_at AS first_seen_at, dp.updated_at AS last_seen_at,
        (COALESCE(dp.is_product, false) OR COALESCE(dp.clean_domain ILIKE '%etsy%' OR dp.clean_domain ILIKE '%shopify%' OR dp.clean_domain ILIKE '%amazon%' OR dp.destination_url ILIKE '%/listing/%' OR dp.destination_url ILIKE '%/product/%' OR dp.destination_url ILIKE '%/item/%' OR dp.destination_url ILIKE '%gumroad.com%', false)) AS is_product,
        (COALESCE(dp.save_count, 0) >= 100 OR COALESCE(dp.daily_save_velocity, 0) >= 3.5) AS is_qualified
      FROM direct_pins dp
      WHERE ${activeScope} <> 'curators'
        AND (
          ${activeScope} IN ('official', 'all')
          OR (${activeScope} IN ('domain_only', 'ecosystem') AND (${primaryDomain} = '' OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain}) OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})))
          OR (${activeScope} = 'external' AND ${primaryDomain} <> '' AND LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) NOT IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain}) AND NOT (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX}))
        )
      UNION ALL
      SELECT
        ${numericId}::int AS competitor_id, NULL::text AS board_id, ump.pin_id,
        'curator'::text AS attribution_source, COALESCE(NULLIF(ump.creator_username, ''), 'community_curator') AS curator_username,
        COALESCE(ump.title, '') AS title, COALESCE(ump.description, '') AS description,
        COALESCE(ump.clean_domain, ump.domain, '') AS link_domain, COALESCE(ump.destination_url, '') AS destination_url,
        COALESCE(ump.board_name, '') AS board_name, ump.board_slug, COALESCE(ump.image_url, '') AS image_url,
        COALESCE(ump.save_count, 0)::bigint AS save_count, COALESCE(ump.repin_count, 0)::bigint AS repin_count,
        COALESCE(ump.comment_count, 0)::int AS comment_count, COALESCE(ump.share_count, 0)::bigint AS share_count,
        ump.daily_save_velocity::numeric AS velocity, ump.delta_saves_24h::numeric AS delta_saves_24h,
        COALESCE(ump.delta_repins_24h, 0)::numeric AS delta_repins_24h, COALESCE(ump.is_linkless, FALSE) AS is_linkless,
        COALESCE(NULLIF(ump.dominant_color, '#888888'), '#888888') AS dominant_color,
        COALESCE(CASE WHEN jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0 THEN ump.visual_annotations ELSE NULL END, '[]'::jsonb) AS annotations,
        '{}'::jsonb AS reactions, COALESCE(ump.alt_text, '') AS alt_text,
        ump.created_at_pinterest, ump.first_discovered_at AS first_seen_at, ump.updated_at AS last_seen_at,
        (COALESCE(ump.is_product, false) OR COALESCE(ump.clean_domain ILIKE '%etsy%' OR ump.clean_domain ILIKE '%shopify%' OR ump.clean_domain ILIKE '%amazon%' OR ump.destination_url ILIKE '%/listing/%' OR ump.destination_url ILIKE '%/product/%' OR ump.destination_url ILIKE '%/item/%' OR ump.destination_url ILIKE '%gumroad.com%', false)) AS is_product,
        (COALESCE(ump.save_count, 0) >= 100 OR COALESCE(ump.daily_save_velocity, 0) >= 3.5) AS is_qualified
      FROM universal_master_pins ump
      WHERE ${activeScope} IN ('ecosystem', 'curators', 'all')
        AND ${primaryDomain} <> ''
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ump.clean_domain = ${primaryDomain}
        AND ${visiblePinFilterSql}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser}, ${brandPreviewAlias})
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
    ),
    filtered AS (
      SELECT e.*
      FROM enriched e
      WHERE 1 = 1
        ${folderScopeFilterSql}
        AND (${ranked_only} = FALSE OR EXISTS (
          SELECT 1 FROM keyword_serp_positions ksp_r
          WHERE ksp_r.workspace_id = ${wid} AND ksp_r.pin_id = e.pin_id
            AND (ksp_r.rank_position IS NOT NULL OR ksp_r.guest_rank_position IS NOT NULL OR ksp_r.last_known_rank IS NOT NULL OR ksp_r.last_known_guest_rank IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${wid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
        ))
        AND (${minSavesNum}::bigint IS NULL OR e.save_count >= ${minSavesNum}::bigint)
        AND (${maxSavesNum}::bigint IS NULL OR e.save_count <= ${maxSavesNum}::bigint)
        AND (${minRepinsNum}::bigint IS NULL OR e.repin_count >= ${minRepinsNum}::bigint)
        AND (${maxRepinsNum}::bigint IS NULL OR e.repin_count <= ${maxRepinsNum}::bigint)
        AND (${minAgeDaysNum}::int IS NULL OR (e.created_at_pinterest IS NOT NULL AND e.created_at_pinterest <= NOW() - make_interval(days => ${minAgeDaysNum}::int)))
        AND (${maxAgeDaysNum}::int IS NULL OR (e.created_at_pinterest IS NOT NULL AND e.created_at_pinterest >= NOW() - make_interval(days => ${maxAgeDaysNum}::int)))
        AND (${minVelNum}::double precision IS NULL OR COALESCE(e.delta_saves_24h, e.velocity, 0) >= ${minVelNum}::double precision)
        AND (${activeLinkState} = 'all' OR (${activeLinkState} = 'linked' AND e.is_linkless = FALSE AND e.destination_url <> '') OR (${activeLinkState} = 'linkless' AND (e.is_linkless = TRUE OR e.destination_url = '')))
        AND (${searchPattern}::text IS NULL OR LOWER(e.title) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.description) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.curator_username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.link_domain) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.board_name) LIKE ${searchPattern} ESCAPE '\\')
        AND (${cleanBoardId}::text IS NULL OR e.board_id = ${cleanBoardId})
        AND (${boardPattern}::text IS NULL OR LOWER(TRIM(e.board_name)) = ${boardPattern} OR (${cleanBoardSlug}::text IS NOT NULL AND e.board_slug = ${cleanBoardSlug}))
        AND (${qualified_only} = FALSE OR e.is_qualified = TRUE)
        AND (${isHighVelocity} = FALSE OR COALESCE(e.velocity, 0) >= 10)
        AND (${isChangedOnly} = FALSE OR COALESCE(e.velocity, 0) > 0)
        AND (
          ${stageFilter}::text IS NULL OR
          (${stageFilter} = 'DORMANT' AND COALESCE(e.velocity, 0) < 0.5) OR
          (${stageFilter} = 'COOLING' AND COALESCE(e.velocity, 0) >= 0.5 AND COALESCE(e.velocity, 0) < 2.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL)) OR
          (${stageFilter} = 'NEW' AND COALESCE(e.velocity, 0) >= 0.5 AND COALESCE(e.created_at_pinterest, e.first_seen_at) >= NOW() - INTERVAL '14 days') OR
          (${stageFilter} = 'GROWING' AND COALESCE(e.velocity, 0) >= 10.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL)) OR
          (${stageFilter} = 'MATURE' AND COALESCE(e.velocity, 0) >= 2.0 AND COALESCE(e.velocity, 0) < 10.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL))
        )
        AND (${product_only} = FALSE OR e.is_product = TRUE)
        AND (${articles_only} = FALSE OR e.is_product = FALSE)
    ),
    filtered_total AS (SELECT COUNT(1)::int AS full_count FROM filtered),
    ordered_paged AS (
      SELECT f.*
      FROM filtered f
      ORDER BY
        CASE WHEN ${sort} = 'saves_desc' THEN f.save_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'repins_desc' THEN f.repin_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'velocity' OR ${sort} = 'velocity_desc' THEN COALESCE(f.delta_saves_24h, f.velocity) END DESC NULLS LAST,
        CASE WHEN ${sort} = 'comments' OR ${sort} = 'comments_desc' THEN f.comment_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'newest' OR ${sort} = 'created_desc' THEN f.created_at_pinterest END DESC NULLS LAST,
        CASE WHEN ${sort} = 'oldest' OR ${sort} = 'created_asc' THEN f.created_at_pinterest END ASC NULLS LAST,
        f.save_count DESC NULLS LAST,
        f.pin_id ASC
      LIMIT ${pLim} OFFSET ${offset}
    ),
    paged AS (SELECT op.*, ROW_NUMBER() OVER () AS _page_ord FROM ordered_paged op)
    SELECT
      p.*,
      ft.full_count,
      (ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AS is_ranked,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = FALSE) AS is_active_serp,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = TRUE) AS is_vault_serp,
      COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank) AS rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_serp_rank,
      ksp.active_keyword,
      (p.pin_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.workspace_creator_tracked_pins wctp
        WHERE wctp.workspace_id = ${wid} AND wctp.competitor_id = ${numericId} AND wctp.pin_id = p.pin_id AND wctp.is_active = TRUE
      )) AS is_tracked
    FROM filtered_total ft
    LEFT JOIN paged p ON TRUE
    LEFT JOIN LATERAL (
      SELECT ksp_sub.rank_position, ksp_sub.guest_rank_position, k.keyword AS active_keyword, ksp_sub.last_known_rank, ksp_sub.last_known_guest_rank, ksp_sub.is_displaced
      FROM keyword_serp_positions ksp_sub
      LEFT JOIN tracked_keywords k ON k.id = ksp_sub.keyword_id
      WHERE p.pin_id IS NOT NULL AND ksp_sub.workspace_id = ${wid} AND ksp_sub.pin_id = p.pin_id
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp_sub.keyword_id AND kip.pin_id = ksp_sub.pin_id)
      ORDER BY ksp_sub.is_displaced ASC, COALESCE(ksp_sub.rank_position, ksp_sub.guest_rank_position) ASC NULLS LAST, COALESCE(ksp_sub.last_known_rank, ksp_sub.last_known_guest_rank) ASC NULLS LAST
      LIMIT 1
    ) ksp ON p.pin_id IS NOT NULL
    ORDER BY p._page_ord ASC NULLS LAST;
  `;

  const [rows, { boardsRows, unfilteredRow, curatorRow }] = await Promise.all([
    rowsPromise,
    fetchCreatorPinsFacetsAndTotals(sql, {
      numericId, normCreatorUser, primaryDomain, brandPreviewAlias, restrictToPrimaryDomain, wid, hasFullSweep: effectiveFullSweep, folderId: safeFolderId
    })
  ]);

  const now = Date.now();
  const safeRows = Array.isArray(rows) ? rows : [];
  const dataRows = safeRows.filter((r) => r && r.pin_id != null);
  const total = safeRows.length > 0 ? Number(safeRows[0].full_count ?? dataRows.length) : 0;
  const catalog_total = unfilteredRow ? (unfilteredRow.catalog_total ?? total) : total;
  const curator_pins_total = Number(curatorRow?.curator_pins_total || 0);
  const ecosystem_catalog_total = catalog_total + curator_pins_total;
  const officialQualified = Number(unfilteredRow?.qualified_total || 0);
  const curatorQualified = Number(curatorRow?.curator_qualified_total || 0);
  const officialRanked = Number(unfilteredRow?.ranked_total || 0);
  const curatorRanked = Number(curatorRow?.curator_ranked_total || 0);
  const officialActiveSerp = Number(unfilteredRow?.active_serp_total || 0);
  const curatorActiveSerp = Number(curatorRow?.curator_active_serp_total || 0);
  const officialVaultSerp = Number(unfilteredRow?.vault_serp_total || Math.max(0, officialRanked - officialActiveSerp));
  const curatorVaultSerp = Number(curatorRow?.curator_vault_serp_total || Math.max(0, curatorRanked - curatorActiveSerp));

  const isEcosystemScope = activeScope === 'ecosystem' || activeScope === 'all';
  const isCuratorScope = activeScope === 'curators';

  return {
    pins: dataRows.map((rawRow) => {
      const { _page_ord: _dropOrd, ...r } = rawRow || {};
      const rawVel = (r.velocity !== null && r.velocity !== undefined && r.velocity !== '') ? Number(r.velocity) : NaN;
      const velocityVal = Number.isFinite(rawVel) ? Number(rawVel.toFixed(1)) : null;
      const rawCreatedDate = r.created_at_pinterest || r.first_seen_at || null;
      const parsedMs = rawCreatedDate ? Date.parse(String(rawCreatedDate)) : NaN;
      const ageDays = Number.isFinite(parsedMs) ? Math.max(1, Math.round((now - parsedMs) / 86_400_000)) : null;
      const rawDelta24h = (r.delta_saves_24h !== null && r.delta_saves_24h !== undefined && r.delta_saves_24h !== '') ? Number(r.delta_saves_24h) : NaN;
      const deltaSaves24hVal = Number.isFinite(rawDelta24h) ? Number(rawDelta24h.toFixed(1)) : null;

      return {
        ...r,
        title: decodeHtmlEntities(r.title || ''),
        description: decodeHtmlEntities(r.description || ''),
        alt_text: decodeHtmlEntities(r.alt_text || ''),
        board_name: decodeHtmlEntities(r.board_name || ''),
        image_url: sanitizeHttpUrl(r.image_url, { allowRelative: false }),
        destination_url: sanitizeExternalPinUrl(r.destination_url),
        annotations: sanitizeWireAnnotations(r.annotations),
        active_keyword: r.active_keyword ? decodeHtmlEntities(r.active_keyword) : null,
        attribution_source: r.attribution_source || 'official',
        curator_username: r.curator_username || cleanUsername || '',
        saves: Number(r.save_count || 0),
        repins: Number(r.repin_count || 0),
        comments: Number(r.comment_count || 0),
        share_count: Number(r.share_count || 0),
        velocity: velocityVal,
        daily_save_velocity: velocityVal,
        delta_saves_24h: deltaSaves24hVal,
        delta_repins_24h: Number(r.delta_repins_24h || 0),
        age_days: ageDays,
        stage: computePinStage(velocityVal ?? 0, deltaSaves24hVal ?? 0, ageDays),
        is_linkless: Boolean(r.is_linkless),
        is_product: Boolean(r.is_product),
        is_qualified: Boolean(r.is_qualified),
        is_ranked: Boolean(r.is_ranked),
        is_active_serp: Boolean(r.is_active_serp),
        is_vault_serp: Boolean(r.is_vault_serp),
        is_tracked: Boolean(r.is_tracked)
      };
    }),
    total,
    scope_total: isCuratorScope ? curator_pins_total : (isEcosystemScope ? ecosystem_catalog_total : catalog_total),
    catalog_total,
    external_pins_total: Number(unfilteredRow?.external_pins_total || 0),
    curator_pins_total,
    ecosystem_catalog_total,
    primary_domain: primaryDomain || null,
    scope: activeScope,
    qualified_total: isCuratorScope ? curatorQualified : (isEcosystemScope ? (officialQualified + curatorQualified) : officialQualified),
    ranked_total: isCuratorScope ? curatorRanked : (isEcosystemScope ? (officialRanked + curatorRanked) : officialRanked),
    active_serp_total: isCuratorScope ? curatorActiveSerp : (isEcosystemScope ? (officialActiveSerp + curatorActiveSerp) : officialActiveSerp),
    vault_serp_total: isCuratorScope ? curatorVaultSerp : (isEcosystemScope ? (officialVaultSerp + curatorVaultSerp) : officialVaultSerp),
    high_velocity_total: unfilteredRow ? (unfilteredRow.high_velocity_total || 0) : 0,
    page: pNum,
    limit: pLim,
    total_pages: Math.ceil(total / pLim),
    boards: (boardsRows || []).map((b) => ({ ...b, board_name: decodeHtmlEntities(b.board_name || '') }))
  };
}
