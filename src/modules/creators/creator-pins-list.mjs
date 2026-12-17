/**
 * src/modules/creators/creator-pins-list.mjs
 *
 * Layer 4 — Account Studio Creator Pin Catalog Listing, Facets & Totals:
 * filtering, sorting, pagination, folder scoping, post-LIMIT velocity/SERP/tracked overlay,
 * null-honest `repin_count`, historical `404` visibility (`is_deleted`), and 2-statement execution
 * (rows query + single `MATERIALIZED direct_pins` facets/totals query with `ksp_sub` semi-join).
 */

import { escapeSqlWildcards, parseJsonArray } from '../../utils.mjs';
import { isPinterestInternalDomain, PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl, sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorFolderScopeFilterSql } from './creator-detail-helpers.mjs';
import { creatorHasFullSweepModeSql, buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from './creator-verified-domains-sql.mjs';
import { queryCreatorPinsListRows } from './creator-pins-list-sql.mjs';

const NORM_UMP_CREATOR_SQL = `LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))`;
const CEILING_GUARD_VEL_SQL = `CASE WHEN ump.save_count >= 10000001 OR (ump.save_count IS NOT NULL AND (ump.save_count - COALESCE(ump.delta_saves_24h, ROUND(ump.daily_save_velocity::numeric)::bigint, 0)) >= 10000001) THEN 0::double precision ELSE ump.daily_save_velocity END`;

export function computePinStage(velocity, deltaSaves = 0, ageDays = null) {
  if (velocity < 0.5) return 'DORMANT';
  if (deltaSaves < 0 && velocity < 2) return 'COOLING';
  if (ageDays !== null && ageDays !== undefined && ageDays <= 14) return 'NEW';
  if (velocity >= 10) return 'GROWING';
  if (velocity >= 2) return 'MATURE';
  return 'COOLING';
}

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
  } catch (_) { return ''; }
}

const parseOptNum = (v, { int = false, min = 0 } = {}) => {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(v);
  return (!Number.isFinite(n) || n < min) ? null : (int ? Math.floor(n) : n);
};

const toFixed1OrNull = (val) => {
  const n = (val !== null && val !== undefined && val !== '') ? Number(val) : NaN;
  return Number.isFinite(n) ? Number(n.toFixed(1)) : null;
};

async function resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile }) {
  let cleanUsername = username ? normalizePinterestUsername(username) : null;
  const rawCompArg = String(competitorIdOrUsername ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompArg) ? parseInt(rawCompArg, 10) : NaN;
  let resolvedFullSweep = typeof hasFullSweep === 'boolean' ? hasFullSweep : null;

  const extractProfileResult = (c) => {
    const websiteUrl = sanitizeExternalPinUrl(c.website_url) || '';
    const rawDomain = extractDomainFromSafeWebsiteUrl(c.website_url);
    return {
      numericId: Number(c.id),
      cleanUsername: c.username,
      primaryDomain: rawDomain && !isPinterestInternalDomain(rawDomain) ? rawDomain : '',
      websiteUrl,
      metadata: c.metadata || {},
      effectiveFullSweep: Boolean(resolvedFullSweep ?? c.has_full_sweep)
    };
  };

  if (prefetchedProfile && typeof prefetchedProfile === 'object' && prefetchedProfile.id != null) {
    const ownedHandle = normalizePinterestUsername(prefetchedProfile.username);
    if (cleanUsername && ownedHandle && cleanUsername !== ownedHandle) {
      return { numericId: null, cleanUsername: null, primaryDomain: '', websiteUrl: '', metadata: {}, effectiveFullSweep: false };
    }
    return extractProfileResult(prefetchedProfile);
  }

  const byId = !isNaN(numericId) && numericId > 0;
  if (!byId && !cleanUsername) cleanUsername = normalizePinterestUsername(rawCompArg);
  if (byId || cleanUsername) {
    const whereSql = byId ? sql`cp.id = ${numericId}` : sql`LOWER(cp.username) = ${cleanUsername}`;
    const profRows = await sql`
      SELECT cp.id, cp.username, cp.website_url, cp.metadata, ${creatorHasFullSweepModeSql(sql, wid, 'cp')} AS has_full_sweep
      FROM competitor_profiles cp WHERE ${whereSql} LIMIT 1;
    `;
    const c = Array.isArray(profRows) ? profRows[0] : null;
    if (c && (!byId || !cleanUsername || normalizePinterestUsername(c.username) === cleanUsername)) {
      return extractProfileResult(c);
    }
  }
  return { numericId: null, cleanUsername, primaryDomain: '', websiteUrl: '', metadata: {}, effectiveFullSweep: Boolean(resolvedFullSweep) };
}

function formatCreatorPinsListPayload({
  rows, boardsRows, unfilteredRow, curatorRow, cleanUsername, primaryDomain, verifiedDomains = [], includeCurators = false, activeScope, pNum, pLim
}) {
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
  const pickScope = (off, cur) => (isCuratorScope ? cur : (isEcosystemScope ? (off + cur) : off));

  return {
    pins: dataRows.map((rawRow) => {
      const { _page_ord: _dropOrd, ...r } = rawRow || {};
      const velocityVal = toFixed1OrNull(r.velocity);
      const deltaSaves24hVal = toFixed1OrNull(r.delta_saves_24h);
      const deltaRepins24hVal = toFixed1OrNull(r.delta_repins_24h);
      const rawCreatedDate = r.created_at_pinterest || r.first_seen_at || null;
      const parsedMs = rawCreatedDate ? Date.parse(String(rawCreatedDate)) : NaN;
      const ageDays = Number.isFinite(parsedMs) ? Math.max(1, Math.round((now - parsedMs) / 86_400_000)) : null;
      const repinsVal = (r.repin_count !== null && r.repin_count !== undefined && r.repin_count !== '' && Number.isFinite(Number(r.repin_count)))
        ? Number(r.repin_count)
        : null;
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
        active_keyword_slug: r.active_keyword_slug || (r.active_keyword ? toCanonicalKeywordSlug(decodeHtmlEntities(r.active_keyword)) : null),
        attribution_source: r.attribution_source || 'official',
        curator_username: r.curator_username || cleanUsername || '',
        saves: Number(r.save_count || 0),
        repins: repinsVal,
        repin_count: repinsVal,
        comments: Number(r.comment_count || 0),
        share_count: Number(r.share_count || 0),
        velocity: velocityVal,
        daily_save_velocity: velocityVal,
        daily_repin_velocity: toFixed1OrNull(r.daily_repin_velocity),
        delta_saves_24h: deltaSaves24hVal,
        delta_repins_24h: deltaRepins24hVal,
        age_days: ageDays,
        stage: computePinStage(velocityVal ?? 0, deltaSaves24hVal ?? 0, ageDays),
        is_linkless: Boolean(r.is_linkless),
        is_product: Boolean(r.is_product),
        is_qualified: Boolean(r.is_qualified),
        is_ranked: Boolean(r.is_ranked),
        is_active_serp: Boolean(r.is_active_serp),
        is_vault_serp: Boolean(r.is_vault_serp),
        is_tracked: Boolean(r.is_tracked),
        is_deleted: Boolean(r.is_deleted),
        is_removed_404: Boolean(r.is_deleted),
        pin_status: r.pin_status || (r.is_deleted ? 'archived_404' : 'live'),
        deleted_at: r.deleted_at || null,
        deleted_status: (r.pin_status && r.pin_status !== 'live') ? r.pin_status : (r.deleted_status || (r.is_deleted ? 'archived_404' : null))
      };
    }),
    total,
    scope_total: isCuratorScope ? curator_pins_total : (isEcosystemScope ? ecosystem_catalog_total : catalog_total),
    catalog_total,
    external_pins_total: Number(unfilteredRow?.external_pins_total || 0),
    curator_pins_total,
    ecosystem_catalog_total,
    primary_domain: primaryDomain || null,
    verified_domains: Array.isArray(verifiedDomains) ? verifiedDomains : [],
    include_curators: Boolean(includeCurators),
    scope: activeScope,
    qualified_total: pickScope(officialQualified, curatorQualified),
    ranked_total: pickScope(officialRanked, curatorRanked),
    active_serp_total: pickScope(officialActiveSerp, curatorActiveSerp),
    vault_serp_total: pickScope(officialVaultSerp, curatorVaultSerp),
    high_velocity_total: unfilteredRow ? (unfilteredRow.high_velocity_total || 0) : 0,
    page: pNum,
    limit: pLim,
    total_pages: Math.ceil(total / pLim),
    boards: (boardsRows || []).map((b) => ({ ...b, board_name: decodeHtmlEntities(b.board_name || '') }))
  };
}

async function fetchCreatorPinsFacetsAndTotals(sql, {
  numericId,
  normCreatorUser,
  primaryDomain = '',
  verifiedDomains = [],
  brandPreviewAliases = [],
  restrictToPrimaryDomain,
  wid,
  hasFullSweep = false,
  folderId = null
}) {
  const effectiveFullSweep = Boolean(hasFullSweep);
  const safeVerifiedDomains = Array.isArray(verifiedDomains) && verifiedDomains.length > 0
    ? verifiedDomains
    : (primaryDomain ? [primaryDomain] : []);
  const hasVerifiedDomains = Array.isArray(verifiedDomains) ? verifiedDomains.length > 0 : Boolean(primaryDomain);
  const safeAliases = Array.isArray(brandPreviewAliases) ? brandPreviewAliases : [];
  const safeFolderId = (folderId !== null && folderId !== undefined && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId)
    : null;
  const visibleUmpSql = workspaceOwnsVisiblePinSql(sql, wid, 'ump');
  const folderDirectFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'dp_raw.pin_id', clause: 'WHERE', includeCreatorTracked: true
  });
  const folderCuratorFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'ump.pin_id', clause: 'AND', includeCreatorTracked: false
  });
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, { wid, pinIdsCteName: 'all_pin_ids' });
  const officialDomPredSql = (flag) => sql`(
    ${flag} = FALSE
    OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic')
    OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) = ANY(${safeVerifiedDomains}::text[])
    OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
  )`;

  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const rows = await sql`
    WITH direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id) pin_id, board_name, clean_domain, save_count, ump_vel
      FROM (
        SELECT cbp.pin_id, ump.board_name, ump.clean_domain, ump.save_count,
          ${sql.unsafe(CEILING_GUARD_VEL_SQL)} AS ump_vel, 0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$' AND ${liveUmpSql}
        UNION ALL
        SELECT ump.pin_id, ump.board_name, ump.clean_domain, ump.save_count,
          ${sql.unsafe(CEILING_GUARD_VEL_SQL)} AS ump_vel, 1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${liveUmpSql}
          AND ${visibleUmpSql}
          AND (
            (${normCreatorUser} <> '' AND ${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ${normCreatorUser})
            OR (
              ${hasVerifiedDomains} = TRUE AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
              AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
              AND (
                ${sql.unsafe(NORM_UMP_CREATOR_SQL)} IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR ${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ANY(${safeAliases}::text[])
              )
            )
          )
      ) dp_raw
      ${folderDirectFilterSql}
      ORDER BY pin_id, src_priority ASC
    ),
    curator_pins AS MATERIALIZED (
      SELECT ump.pin_id, ump.save_count, ${sql.unsafe(CEILING_GUARD_VEL_SQL)} AS ump_vel
      FROM universal_master_pins ump
      WHERE ${hasVerifiedDomains} = TRUE
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveUmpSql}
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
        AND ${visibleUmpSql}
        AND ${sql.unsafe(NORM_UMP_CREATOR_SQL)} NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser})
        AND NOT (${sql.unsafe(NORM_UMP_CREATOR_SQL)} = ANY(${safeAliases}::text[]))
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
        ${folderCuratorFilterSql}
    ),
    all_pin_ids AS MATERIALIZED (
      SELECT pin_id FROM direct_pins UNION SELECT pin_id FROM curator_pins
    ),
    ${velocityGateCtesSql}
    ksp_scoped AS MATERIALIZED (
      SELECT ksp_sub.pin_id, TRUE AS has_any_serp,
        BOOL_OR(ksp_sub.is_displaced = FALSE AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL)) AS has_active_serp
      FROM keyword_serp_positions ksp_sub
      WHERE ksp_sub.workspace_id = ${wid}
        AND ksp_sub.pin_id IN (SELECT pin_id FROM all_pin_ids)
        AND (ksp_sub.rank_position IS NOT NULL OR ksp_sub.guest_rank_position IS NOT NULL OR ksp_sub.last_known_rank IS NOT NULL OR ksp_sub.last_known_guest_rank IS NOT NULL)
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp_sub.keyword_id AND kip.pin_id = ksp_sub.pin_id
        )
      GROUP BY ksp_sub.pin_id
    ),
    boards_grouped AS (
      SELECT COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General') AS board_name, COUNT(*)::int AS count
      FROM direct_pins dp
      WHERE dp.board_name IS NOT NULL AND TRIM(dp.board_name) <> '' AND ${officialDomPredSql(restrictToPrimaryDomain)}
      GROUP BY COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General')
    ),
    classified_cp AS (
      SELECT dp.pin_id, dp.save_count,
        CASE WHEN pvg.pin_id IS NOT NULL THEN dp.ump_vel ELSE NULL END AS ump_vel,
        ksp.has_any_serp, ksp.has_active_serp,
        ${officialDomPredSql(hasVerifiedDomains)} AS is_official_domain
      FROM direct_pins dp
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = dp.pin_id
      LEFT JOIN ksp_scoped ksp ON ksp.pin_id = dp.pin_id
    ),
    unfiltered_agg AS (
      SELECT
        COUNT(*)::int AS catalog_total,
        COUNT(*) FILTER (WHERE is_official_domain = FALSE)::int AS external_pins_total,
        COUNT(*) FILTER (WHERE COALESCE(save_count, 0) >= 100 OR COALESCE(ump_vel, 0) >= 3.5)::int AS qualified_total,
        COUNT(*) FILTER (WHERE has_any_serp = TRUE)::int AS ranked_total,
        COUNT(*) FILTER (WHERE has_active_serp = TRUE)::int AS active_serp_total,
        COUNT(*) FILTER (WHERE has_any_serp = TRUE AND COALESCE(has_active_serp, FALSE) = FALSE)::int AS vault_serp_total,
        COUNT(*) FILTER (WHERE COALESCE(ump_vel, 0) >= 10)::int AS high_velocity_total
      FROM classified_cp
    ),
    curator_agg AS (
      SELECT
        COUNT(*)::int AS curator_pins_total,
        COUNT(*) FILTER (WHERE COALESCE(cp.save_count, 0) >= 100 OR (pvg.pin_id IS NOT NULL AND COALESCE(cp.ump_vel, 0) >= 3.5))::int AS curator_qualified_total,
        COUNT(*) FILTER (WHERE ksp.has_any_serp = TRUE)::int AS curator_ranked_total,
        COUNT(*) FILTER (WHERE ksp.has_active_serp = TRUE)::int AS curator_active_serp_total,
        COUNT(*) FILTER (WHERE ksp.has_any_serp = TRUE AND COALESCE(ksp.has_active_serp, FALSE) = FALSE)::int AS curator_vault_serp_total
      FROM curator_pins cp
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = cp.pin_id
      LEFT JOIN ksp_scoped ksp ON ksp.pin_id = cp.pin_id
    )
    SELECT u.*, c.*,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('board_name', bg.board_name, 'count', bg.count) ORDER BY bg.count DESC) FROM boards_grouped bg), '[]'::jsonb) AS boards_json
    FROM unfiltered_agg u CROSS JOIN curator_agg c;
  `;

  const row = (Array.isArray(rows) && rows[0]) ? rows[0] : null;
  const parsedBoards = row?.boards_json != null ? parseJsonArray(row.boards_json) : null;
  const boardsRows = Array.isArray(parsedBoards)
    ? parsedBoards
    : (Array.isArray(rows) && rows.every((r) => r && r.board_name !== undefined && r.catalog_total === undefined) ? rows : []);
  const curatorRow = {
    curator_pins_total: row?.curator_pins_total || 0,
    curator_qualified_total: row?.curator_qualified_total || 0,
    curator_ranked_total: row?.curator_ranked_total || 0,
    curator_active_serp_total: row?.curator_active_serp_total || 0,
    curator_vault_serp_total: row?.curator_vault_serp_total || 0
  };
  return { boardsRows, unfilteredRow: row, curatorRow };
}

export async function listCompetitorAccountPins(sql, competitorIdOrUsername, opts = {}) {
  const {
    username = '', search = '', q = '', board = '', board_id = '',
    min_saves = '', max_saves = '', min_repins = '', max_repins = '',
    min_age_days = '', max_age_days = '', min_velocity = '', min_velocity_24h = '',
    link_filter = 'all', link_state = '', sort = 'saves_desc', page = 1, limit = 10,
    qualified_only = false, product_only = false, articles_only = false, ranked_only = false,
    stage = '', high_velocity = false, changed_only = false, scope = 'official',
    include_curators = false,
    workspaceId = null, workspace_id = null, folderId = null, folder_id = null,
    hasFullSweep = undefined, prefetchedProfile = null
  } = opts;
  const rawWid = workspaceId ?? workspace_id;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : 1;
  const rawFid = folderId ?? folder_id;
  const safeFolderId = (rawFid != null && String(rawFid).trim() !== '' && Number.isInteger(Number(rawFid)) && Number(rawFid) > 0) ? Number(rawFid) : null;

  const target = await resolveCreatorTargetForPinsList(sql, competitorIdOrUsername, { username, wid, hasFullSweep, prefetchedProfile });
  const { numericId, cleanUsername, websiteUrl, metadata, effectiveFullSweep } = target;
  if (!numericId) return { pins: [], total: 0, qualified_total: 0, page: 1, limit: Math.max(1, Math.min(parseInt(limit, 10) || 10, 100)), total_pages: 0, boards: [] };

  const normCreatorUser = normalizePinterestUsername(cleanUsername || '');
  const verifiedInfo = await resolveCreatorVerifiedDomainsFromDb(sql, {
    compId: numericId, username: normCreatorUser, websiteUrl, metadata, wid, effectiveFullSweep
  });
  const { verifiedDomains, brandPreviewAliases } = verifiedInfo;
  const primaryDomain = verifiedInfo.primaryVerifiedDomain || '';
  const wantCurators = include_curators === true || include_curators === 'true';

  const pNum = Math.max(1, parseInt(page, 10) || 1);
  const pLim = Math.max(1, Math.min(parseInt(limit, 10) || 10, 100));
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
  const hasVerifiedDomains = verifiedDomains.length > 0;
  let activeScope = 'official';
  if (scope === 'curators') activeScope = 'curators';
  else if (wantCurators && hasVerifiedDomains && (!scope || scope === 'official' || scope === 'ecosystem' || scope === 'all')) activeScope = 'all';
  else if ((scope === 'ecosystem' || scope === 'external' || scope === 'domain_only') && hasVerifiedDomains) activeScope = scope;
  else if (scope === 'all') activeScope = 'all';
  const restrictToPrimaryDomain = activeScope === 'domain_only' && hasVerifiedDomains;

  const [rows, { boardsRows, unfilteredRow, curatorRow }] = await Promise.all([
    queryCreatorPinsListRows(sql, {
      wid, numericId, effectiveFullSweep, normCreatorUser, primaryDomain, verifiedDomains, brandPreviewAliases,
      activeScope, cleanUsername, safeFolderId, ranked_only, minSavesNum, maxSavesNum,
      minRepinsNum, maxRepinsNum, minAgeDaysNum, maxAgeDaysNum, activeLinkState,
      searchPattern, cleanBoardId, boardPattern, cleanBoardSlug, product_only, articles_only,
      sort, pLim, offset, minVelNum, qualified_only, isHighVelocity: Boolean(high_velocity), isChangedOnly: Boolean(changed_only), stageFilter
    }),
    fetchCreatorPinsFacetsAndTotals(sql, {
      numericId, normCreatorUser, primaryDomain, verifiedDomains, brandPreviewAliases,
      restrictToPrimaryDomain, wid, hasFullSweep: effectiveFullSweep, folderId: safeFolderId
    })
  ]);

  return formatCreatorPinsListPayload({
    rows, boardsRows, unfilteredRow, curatorRow, cleanUsername,
    primaryDomain, verifiedDomains, includeCurators: Boolean(wantCurators && hasVerifiedDomains),
    activeScope, pNum, pLim
  });
}
