/**
 * src/modules/creators/creator-pins-list.mjs
 *
 * Layer 4 — Account Studio Creator Pin Catalog Listing (`< 360 LOC`):
 * filtering, sorting, pagination, folder scoping, post-LIMIT SERP rank & tracked-pin overlay,
 * null-honest `repin_count`, and collapsed 2-statement execution (`rows` || `facets+totals`).
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX, isPinterestInternalDomain } from '../domains/domain-constants.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { deriveBrandPreviewAlias } from './creator-detail-service.mjs';
import { buildCreatorFolderScopeFilterSql } from './creator-detail-helpers.mjs';
import {
  computePinStage,
  sanitizeExternalPinUrl,
  fetchCreatorPinsFacetsAndTotals,
  formatCreatorPinsListPayload
} from './creator-pins-totals.mjs';
import { resolveCreatorPrimaryDomain } from './creator-top-url-pins.mjs';
import { buildCreatorPinVelocityGateCtesSql, creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';

export { computePinStage };

function extractDomainFromSafeWebsiteUrl(raw) {
  const safe = sanitizeExternalPinUrl(raw);
  if (!safe) return '';
  try {
    const host = new URL(safe).hostname.toLowerCase().replace(/^www\./, '');
    return host && !isPinterestInternalDomain(host) ? host : '';
  } catch (_) { return ''; }
}

const parseOptNum = (v, { int = false, min = 0 } = {}) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  return (!Number.isFinite(n) || n < min) ? null : (int ? Math.floor(n) : n);
};

async function resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile }) {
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
    const profRows = await sql`SELECT cp.id, cp.username, cp.website_url, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE cp.id = ${numericId} LIMIT 1;`;
    const c = Array.isArray(profRows) ? profRows[0] : null;
    if (c && (!cleanUsername || normalizePinterestUsername(c.username) === cleanUsername)) {
      cleanUsername = c.username;
      primaryDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
      if (resolvedFullSweep === null) resolvedFullSweep = Boolean(c.has_full_sweep);
    } else { numericId = null; }
  } else {
    if (!cleanUsername) cleanUsername = normalizePinterestUsername(rawCompArg);
    numericId = null;
    if (cleanUsername) {
      const profRows = await sql`SELECT cp.id, cp.username, cp.website_url, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep FROM competitor_profiles cp WHERE LOWER(cp.username) = ${cleanUsername} LIMIT 1;`;
      const c = Array.isArray(profRows) ? profRows[0] : null;
      if (c) {
        numericId = c.id;
        cleanUsername = c.username;
        primaryDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
        if (resolvedFullSweep === null) resolvedFullSweep = Boolean(c.has_full_sweep);
      }
    }
  }
  if (primaryDomain && isPinterestInternalDomain(primaryDomain)) primaryDomain = '';
  return { numericId, cleanUsername, primaryDomain, effectiveFullSweep: Boolean(resolvedFullSweep) };
}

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
  const safeFolderId = (rawFid != null && String(rawFid).trim() !== '' && Number.isInteger(Number(rawFid)) && Number(rawFid) > 0) ? Number(rawFid) : null;

  const target = await resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile });
  const { numericId, cleanUsername, effectiveFullSweep } = target;
  let { primaryDomain } = target;
  if (!numericId) return { pins: [], total: 0, qualified_total: 0, page: 1, limit, total_pages: 0, boards: [] };

  const normCreatorUser = normalizePinterestUsername(cleanUsername || '');
  const visiblePinFilterSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');

  if (!primaryDomain) {
    try {
      const { primaryDomain: inferred } = await resolveCreatorPrimaryDomain(sql, numericId, {
        workspaceId: wid, hasFullSweep: effectiveFullSweep, preloadedProfile: { username: cleanUsername || '', website_url: '' }
      });
      if (inferred) primaryDomain = inferred;
    } catch (domErr) {
      if (isFatalPgSqlError(domErr)) throw domErr;
      console.warn('[listCompetitorAccountPins] Primary domain inference warning:', redactSecrets(domErr?.message || String(domErr)));
    }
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
  const searchPattern = rawSearchStr ? `%${escapeSqlWildcards(rawSearchStr.toLowerCase())}%` : null;
  const cleanBoardId = (board_id && String(board_id).trim()) ? String(board_id).trim() : null;
  const boardPattern = (board && String(board).trim()) ? String(board).trim().toLowerCase() : null;
  const rawSlug = boardPattern ? boardPattern.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null;
  const cleanBoardSlug = (rawSlug && rawSlug.length > 0) ? rawSlug : null;
  const stageFilter = (stage && typeof stage === 'string' && stage.trim()) ? stage.trim().toUpperCase() : null;
  const isHighVelocity = Boolean(high_velocity);
  const isChangedOnly = Boolean(changed_only);
  const activeScope = (scope === 'ecosystem' || scope === 'curators' || scope === 'external' || scope === 'domain_only') && primaryDomain
    ? scope : (scope === 'all' ? 'all' : 'official');
  const restrictToPrimaryDomain = activeScope === 'domain_only' && Boolean(primaryDomain);
  const brandPreviewAlias = deriveBrandPreviewAlias(primaryDomain);
  const folderScopeFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'e.pin_id', clause: 'AND', includeCreatorTracked: true
  });
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'raw_enriched' });

  const rowsPromise = sql`
    WITH direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id) * FROM (
        SELECT
          cbp.competitor_id, cbp.board_id, cbp.pin_id, cb.name AS cb_board_name,
          ump.title, ump.description, ump.clean_domain, ump.domain, ump.destination_url,
          ump.board_name, ump.board_slug, ump.image_url, ump.save_count, ump.repin_count,
          ump.comment_count, ump.share_count, ump.daily_save_velocity, ump.delta_saves_24h,
          ump.delta_repins_24h, ump.dominant_color, ump.visual_annotations, ump.alt_text,
          ump.created_at_pinterest, ump.first_discovered_at, ump.updated_at, ump.is_product, ump.is_linkless, 0 AS src_priority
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
          ump.created_at_pinterest, ump.first_discovered_at, ump.updated_at, ump.is_product, ump.is_linkless, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$' AND ${visiblePinFilterSql}
          AND (
            (${normCreatorUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreatorUser})
            OR (${primaryDomain} <> '' AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ${primaryDomain}
              AND (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR (${brandPreviewAlias} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${brandPreviewAlias})))
          )
      ) dp_raw ORDER BY pin_id, src_priority ASC
    ),
    raw_enriched AS MATERIALIZED (
      SELECT
        dp.competitor_id, dp.board_id, dp.pin_id,
        CASE WHEN ${activeScope} = 'external' THEN 'external'::text ELSE 'official'::text END AS attribution_source,
        ${cleanUsername || ''}::text AS curator_username,
        COALESCE(dp.title, '') AS title, COALESCE(dp.description, '') AS description,
        COALESCE(dp.clean_domain, dp.domain, '') AS link_domain, COALESCE(dp.destination_url, '') AS destination_url,
        COALESCE(dp.cb_board_name, dp.board_name, '') AS board_name, dp.board_slug, COALESCE(dp.image_url, '') AS image_url,
        COALESCE(dp.save_count, 0)::bigint AS save_count, dp.repin_count::bigint AS repin_count,
        COALESCE(dp.comment_count, 0)::int AS comment_count, COALESCE(dp.share_count, 0)::bigint AS share_count,
        dp.daily_save_velocity::numeric AS raw_velocity, dp.delta_saves_24h::numeric AS raw_delta_saves_24h,
        dp.delta_repins_24h::numeric AS raw_delta_repins_24h, COALESCE(dp.is_linkless, FALSE) AS is_linkless,
        COALESCE(NULLIF(dp.dominant_color, '#888888'), '#888888') AS dominant_color,
        COALESCE(CASE WHEN jsonb_typeof(dp.visual_annotations) = 'array' AND jsonb_array_length(dp.visual_annotations) > 0 THEN dp.visual_annotations ELSE NULL END, '[]'::jsonb) AS annotations,
        '{}'::jsonb AS reactions, COALESCE(dp.alt_text, '') AS alt_text,
        dp.created_at_pinterest, dp.first_discovered_at AS first_seen_at, dp.updated_at AS last_seen_at,
        (COALESCE(dp.is_product, false) OR COALESCE(dp.clean_domain ILIKE '%etsy%' OR dp.clean_domain ILIKE '%shopify%' OR dp.clean_domain ILIKE '%amazon%' OR dp.destination_url ILIKE '%/listing/%' OR dp.destination_url ILIKE '%/product/%' OR dp.destination_url ILIKE '%/item/%' OR dp.destination_url ILIKE '%gumroad.com%', false)) AS is_product
      FROM direct_pins dp
      WHERE ${activeScope} <> 'curators'
        AND (${activeScope} IN ('official', 'all')
          OR (${activeScope} IN ('domain_only', 'ecosystem') AND (${primaryDomain} = '' OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain}) OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})))
          OR (${activeScope} = 'external' AND ${primaryDomain} <> '' AND LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) NOT IN ('', 'uploaded by user', 'uploaded-by-user', 'organic', ${primaryDomain}) AND NOT (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})))
      UNION ALL
      SELECT
        ${numericId}::int AS competitor_id, NULL::text AS board_id, ump.pin_id,
        'curator'::text AS attribution_source, COALESCE(NULLIF(ump.creator_username, ''), 'community_curator') AS curator_username,
        COALESCE(ump.title, '') AS title, COALESCE(ump.description, '') AS description,
        COALESCE(ump.clean_domain, ump.domain, '') AS link_domain, COALESCE(ump.destination_url, '') AS destination_url,
        COALESCE(ump.board_name, '') AS board_name, ump.board_slug, COALESCE(ump.image_url, '') AS image_url,
        COALESCE(ump.save_count, 0)::bigint AS save_count, ump.repin_count::bigint AS repin_count,
        COALESCE(ump.comment_count, 0)::int AS comment_count, COALESCE(ump.share_count, 0)::bigint AS share_count,
        ump.daily_save_velocity::numeric AS raw_velocity, ump.delta_saves_24h::numeric AS raw_delta_saves_24h,
        ump.delta_repins_24h::numeric AS raw_delta_repins_24h, COALESCE(ump.is_linkless, FALSE) AS is_linkless,
        COALESCE(NULLIF(ump.dominant_color, '#888888'), '#888888') AS dominant_color,
        COALESCE(CASE WHEN jsonb_typeof(ump.visual_annotations) = 'array' AND jsonb_array_length(ump.visual_annotations) > 0 THEN ump.visual_annotations ELSE NULL END, '[]'::jsonb) AS annotations,
        '{}'::jsonb AS reactions, COALESCE(ump.alt_text, '') AS alt_text,
        ump.created_at_pinterest, ump.first_discovered_at AS first_seen_at, ump.updated_at AS last_seen_at,
        (COALESCE(ump.is_product, false) OR COALESCE(ump.clean_domain ILIKE '%etsy%' OR ump.clean_domain ILIKE '%shopify%' OR ump.clean_domain ILIKE '%amazon%' OR ump.destination_url ILIKE '%/listing/%' OR ump.destination_url ILIKE '%/product/%' OR ump.destination_url ILIKE '%/item/%' OR ump.destination_url ILIKE '%gumroad.com%', false)) AS is_product
      FROM universal_master_pins ump
      WHERE ${activeScope} IN ('ecosystem', 'curators', 'all') AND ${primaryDomain} <> '' AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ${primaryDomain} AND ${visiblePinFilterSql}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser}, ${brandPreviewAlias})
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
    ),
    ${velocityGateCtesSql}
    enriched AS (
      SELECT
        re.competitor_id, re.board_id, re.pin_id, re.attribution_source, re.curator_username,
        re.title, re.description, re.link_domain, re.destination_url, re.board_name, re.board_slug, re.image_url,
        re.save_count, re.repin_count, re.comment_count, re.share_count,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(re.save_count, 0) >= 10000001 THEN 0
          ELSE re.raw_velocity
        END::numeric AS velocity,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_save_ceiling, FALSE) OR COALESCE(re.save_count, 0) >= 10000001 THEN 0
          ELSE re.raw_delta_saves_24h
        END::numeric AS delta_saves_24h,
        CASE
          WHEN pvg.pin_id IS NULL THEN NULL
          WHEN COALESCE(pvg.has_repin_ceiling, FALSE) OR COALESCE(re.repin_count, 0) >= 10000001 THEN 0
          ELSE re.raw_delta_repins_24h
        END::numeric AS delta_repins_24h,
        re.is_linkless, re.dominant_color, re.annotations, re.reactions, re.alt_text,
        re.created_at_pinterest, re.first_seen_at, re.last_seen_at, re.is_product,
        (COALESCE(re.save_count, 0) >= 100 OR (pvg.pin_id IS NOT NULL AND COALESCE(re.raw_velocity, 0) >= 3.5)) AS is_qualified
      FROM raw_enriched re LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = re.pin_id
    ),
    filtered AS (
      SELECT e.* FROM enriched e
      WHERE 1 = 1 ${folderScopeFilterSql}
        AND (${ranked_only} = FALSE OR EXISTS (
          SELECT 1 FROM keyword_serp_positions ksp_r
          WHERE ksp_r.workspace_id = ${wid} AND ksp_r.pin_id = e.pin_id
            AND (ksp_r.rank_position IS NOT NULL OR ksp_r.guest_rank_position IS NOT NULL OR ksp_r.last_known_rank IS NOT NULL OR ksp_r.last_known_guest_rank IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${wid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
        ))
        AND (${minSavesNum}::bigint IS NULL OR e.save_count >= ${minSavesNum}::bigint)
        AND (${maxSavesNum}::bigint IS NULL OR e.save_count <= ${maxSavesNum}::bigint)
        AND (${minRepinsNum}::bigint IS NULL OR (e.repin_count IS NOT NULL AND e.repin_count >= ${minRepinsNum}::bigint))
        AND (${maxRepinsNum}::bigint IS NULL OR (e.repin_count IS NOT NULL AND e.repin_count <= ${maxRepinsNum}::bigint))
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
        AND (${stageFilter}::text IS NULL
          OR (${stageFilter} = 'DORMANT' AND COALESCE(e.velocity, 0) < 0.5)
          OR (${stageFilter} = 'COOLING' AND COALESCE(e.velocity, 0) >= 0.5 AND COALESCE(e.velocity, 0) < 2.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL))
          OR (${stageFilter} = 'NEW' AND COALESCE(e.velocity, 0) >= 0.5 AND COALESCE(e.created_at_pinterest, e.first_seen_at) >= NOW() - INTERVAL '14 days')
          OR (${stageFilter} = 'GROWING' AND COALESCE(e.velocity, 0) >= 10.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL))
          OR (${stageFilter} = 'MATURE' AND COALESCE(e.velocity, 0) >= 2.0 AND COALESCE(e.velocity, 0) < 10.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL)))
        AND (${product_only} = FALSE OR e.is_product = TRUE)
        AND (${articles_only} = FALSE OR e.is_product = FALSE)
    ),
    filtered_total AS (SELECT COUNT(1)::int AS full_count FROM filtered),
    ordered_paged AS (
      SELECT f.* FROM filtered f
      ORDER BY
        CASE WHEN ${sort} = 'saves_desc' THEN f.save_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'repins_desc' THEN f.repin_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'velocity' OR ${sort} = 'velocity_desc' THEN COALESCE(f.delta_saves_24h, f.velocity) END DESC NULLS LAST,
        CASE WHEN ${sort} = 'comments' OR ${sort} = 'comments_desc' THEN f.comment_count END DESC NULLS LAST,
        CASE WHEN ${sort} = 'newest' OR ${sort} = 'created_desc' THEN f.created_at_pinterest END DESC NULLS LAST,
        CASE WHEN ${sort} = 'oldest' OR ${sort} = 'created_asc' THEN f.created_at_pinterest END ASC NULLS LAST,
        f.save_count DESC NULLS LAST, f.pin_id ASC
      LIMIT ${pLim} OFFSET ${offset}
    ),
    paged AS (SELECT op.*, ROW_NUMBER() OVER () AS _page_ord FROM ordered_paged op)
    SELECT p.*, ft.full_count,
      (ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AS is_ranked,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = FALSE) AS is_active_serp,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = TRUE) AS is_vault_serp,
      COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank) AS rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_serp_rank,
      ksp.active_keyword,
      ksp.active_keyword_slug,
      (p.pin_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.workspace_creator_tracked_pins wctp
        WHERE wctp.workspace_id = ${wid} AND wctp.competitor_id = ${numericId} AND wctp.pin_id = p.pin_id AND wctp.is_active = TRUE
      )) AS is_tracked
    FROM filtered_total ft LEFT JOIN paged p ON TRUE
    LEFT JOIN LATERAL (
      SELECT ksp_sub.rank_position, ksp_sub.guest_rank_position, k.keyword AS active_keyword, k.canonical_keyword AS active_keyword_slug, ksp_sub.last_known_rank, ksp_sub.last_known_guest_rank, ksp_sub.is_displaced
      FROM keyword_serp_positions ksp_sub LEFT JOIN tracked_keywords k ON k.id = ksp_sub.keyword_id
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

  return formatCreatorPinsListPayload({ rows, boardsRows, unfilteredRow, curatorRow, cleanUsername, primaryDomain, activeScope, pNum, pLim });
}
