/**
 * src/modules/creators/creator-pins-totals.mjs
 *
 * Layer 4 helper computing board facets, unfiltered catalog totals, SERP totals,
 * and curator totals in ONE single `MATERIALIZED direct_pins` SQL query with
 * `ksp_sub` semi-joined strictly against `all_pin_ids` (0 full-workspace SERP scans).
 */

import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { toCanonicalKeywordSlug } from '../../domain/keyword-slug.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl, sanitizeWireAnnotations } from '../../domain/wire-sanitizer.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { buildCreatorFolderScopeFilterSql } from './creator-detail-helpers.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';

export function computePinStage(velocity, deltaSaves = 0, ageDays = null) {
  if (velocity < 0.5) return 'DORMANT';
  if (deltaSaves < 0 && velocity < 2) return 'COOLING';
  if (ageDays !== null && ageDays !== undefined && ageDays <= 14) return 'NEW';
  if (velocity >= 10) return 'GROWING';
  if (velocity >= 2) return 'MATURE';
  return 'COOLING';
}

export function sanitizeExternalPinUrl(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (s.startsWith('/') && !s.startsWith('//')) return '';
  return sanitizeDestinationUrl(s);
}

export function formatCreatorPinsListPayload({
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

  const toFixedOrNull = (val) => {
    const n = (val !== null && val !== undefined && val !== '') ? Number(val) : NaN;
    return Number.isFinite(n) ? Number(n.toFixed(1)) : null;
  };

  return {
    pins: dataRows.map((rawRow) => {
      const { _page_ord: _dropOrd, ...r } = rawRow || {};
      const velocityVal = toFixedOrNull(r.velocity);
      const deltaSaves24hVal = toFixedOrNull(r.delta_saves_24h);
      const deltaRepins24hVal = toFixedOrNull(r.delta_repins_24h);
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
        velocity: velocityVal, daily_save_velocity: velocityVal,
        delta_saves_24h: deltaSaves24hVal, delta_repins_24h: deltaRepins24hVal,
        age_days: ageDays, stage: computePinStage(velocityVal ?? 0, deltaSaves24hVal ?? 0, ageDays),
        is_linkless: Boolean(r.is_linkless), is_product: Boolean(r.is_product),
        is_qualified: Boolean(r.is_qualified), is_ranked: Boolean(r.is_ranked),
        is_active_serp: Boolean(r.is_active_serp), is_vault_serp: Boolean(r.is_vault_serp),
        is_tracked: Boolean(r.is_tracked)
      };
    }),
    total,
    scope_total: isCuratorScope ? curator_pins_total : (isEcosystemScope ? ecosystem_catalog_total : catalog_total),
    catalog_total, external_pins_total: Number(unfilteredRow?.external_pins_total || 0),
    curator_pins_total, ecosystem_catalog_total, primary_domain: primaryDomain || null,
    verified_domains: Array.isArray(verifiedDomains) ? verifiedDomains : [],
    include_curators: Boolean(includeCurators),
    scope: activeScope,
    qualified_total: isCuratorScope ? curatorQualified : (isEcosystemScope ? (officialQualified + curatorQualified) : officialQualified),
    ranked_total: isCuratorScope ? curatorRanked : (isEcosystemScope ? (officialRanked + curatorRanked) : officialRanked),
    active_serp_total: isCuratorScope ? curatorActiveSerp : (isEcosystemScope ? (officialActiveSerp + curatorActiveSerp) : officialActiveSerp),
    vault_serp_total: isCuratorScope ? curatorVaultSerp : (isEcosystemScope ? (officialVaultSerp + curatorVaultSerp) : officialVaultSerp),
    high_velocity_total: unfilteredRow ? (unfilteredRow.high_velocity_total || 0) : 0,
    page: pNum, limit: pLim, total_pages: Math.ceil(total / pLim),
    boards: (boardsRows || []).map((b) => ({ ...b, board_name: decodeHtmlEntities(b.board_name || '') }))
  };
}

export async function fetchCreatorPinsFacetsAndTotals(sql, {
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

  const rows = await sql`
    WITH direct_pins AS MATERIALIZED (
      SELECT DISTINCT ON (pin_id) pin_id, board_name, clean_domain, save_count, ump_vel
      FROM (
        SELECT cbp.pin_id, ump.board_name, ump.clean_domain, ump.save_count,
          CASE WHEN ump.save_count >= 10000001 OR (ump.save_count IS NOT NULL AND (ump.save_count - COALESCE(ump.delta_saves_24h, ROUND(ump.daily_save_velocity::numeric)::bigint, 0)) >= 10000001) THEN 0::double precision ELSE ump.daily_save_velocity END AS ump_vel,
          0 AS src_priority
        FROM competitor_board_pins cbp
        JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
        WHERE ${effectiveFullSweep} = TRUE AND cbp.competitor_id = ${numericId} AND ump.pin_id ~ '^[0-9]{10,30}$'
        UNION ALL
        SELECT ump.pin_id, ump.board_name, ump.clean_domain, ump.save_count,
          CASE WHEN ump.save_count >= 10000001 OR (ump.save_count IS NOT NULL AND (ump.save_count - COALESCE(ump.delta_saves_24h, ROUND(ump.daily_save_velocity::numeric)::bigint, 0)) >= 10000001) THEN 0::double precision ELSE ump.daily_save_velocity END AS ump_vel,
          1 AS src_priority
        FROM universal_master_pins ump
        WHERE ump.pin_id ~ '^[0-9]{10,30}$'
          AND ${visibleUmpSql}
          AND (
            (${normCreatorUser} <> '' AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreatorUser})
            OR (
              ${hasVerifiedDomains} = TRUE
              AND ump.clean_domain IS NOT NULL
              AND ump.clean_domain <> ''
              AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
              AND (
                LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')
                OR LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${safeAliases}::text[])
              )
            )
          )
      ) dp_raw
      ${folderDirectFilterSql}
      ORDER BY pin_id, src_priority ASC
    ),
    curator_pins AS MATERIALIZED (
      SELECT ump.pin_id, ump.save_count,
        CASE WHEN ump.save_count >= 10000001 OR (ump.save_count IS NOT NULL AND (ump.save_count - COALESCE(ump.delta_saves_24h, ROUND(ump.daily_save_velocity::numeric)::bigint, 0)) >= 10000001) THEN 0::double precision ELSE ump.daily_save_velocity END AS ump_vel
      FROM universal_master_pins ump
      WHERE ${hasVerifiedDomains} = TRUE
        AND ump.pin_id ~ '^[0-9]{10,30}$'
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> ''
        AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
        AND ${visibleUmpSql}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser})
        AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${safeAliases}::text[]))
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
        ${folderCuratorFilterSql}
    ),
    all_pin_ids AS MATERIALIZED (
      SELECT pin_id FROM direct_pins
      UNION
      SELECT pin_id FROM curator_pins
    ),
    ${velocityGateCtesSql}
    ksp_scoped AS MATERIALIZED (
      SELECT
        ksp_sub.pin_id,
        TRUE AS has_any_serp,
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
      WHERE dp.board_name IS NOT NULL AND TRIM(dp.board_name) <> ''
        AND (
          ${restrictToPrimaryDomain} = FALSE
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic')
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) = ANY(${safeVerifiedDomains}::text[])
          OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        )
      GROUP BY COALESCE(NULLIF(TRIM(dp.board_name), ''), 'General')
    ),
    classified_cp AS (
      SELECT
        dp.pin_id,
        dp.save_count,
        CASE WHEN pvg.pin_id IS NOT NULL THEN dp.ump_vel ELSE NULL END AS ump_vel,
        ksp.has_any_serp,
        ksp.has_active_serp,
        (
          ${hasVerifiedDomains} = FALSE
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user', 'uploaded-by-user', 'organic')
          OR LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) = ANY(${safeVerifiedDomains}::text[])
          OR (LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) ~* ${PINTEREST_INTERNAL_DOMAIN_SQL_REGEX})
        ) AS is_official_domain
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
    SELECT
      u.*,
      c.*,
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object('board_name', bg.board_name, 'count', bg.count) ORDER BY bg.count DESC) FROM boards_grouped bg),
        '[]'::jsonb
      ) AS boards_json
    FROM unfiltered_agg u
    CROSS JOIN curator_agg c;
  `;

  const row = (Array.isArray(rows) && rows[0]) ? rows[0] : null;
  let parsedBoards = row?.boards_json;
  if (typeof parsedBoards === 'string') {
    try { parsedBoards = JSON.parse(parsedBoards); } catch (_) { parsedBoards = []; }
  }
  const boardsRows = Array.isArray(parsedBoards)
    ? parsedBoards
    : (Array.isArray(rows) && rows.every((r) => r && r.board_name !== undefined && r.catalog_total === undefined) ? rows : []);

  const unfilteredRow = row ? {
    catalog_total: row.catalog_total,
    external_pins_total: row.external_pins_total,
    qualified_total: row.qualified_total,
    ranked_total: row.ranked_total,
    active_serp_total: row.active_serp_total,
    vault_serp_total: row.vault_serp_total,
    high_velocity_total: row.high_velocity_total
  } : null;

  const curatorRow = row ? {
    curator_pins_total: row.curator_pins_total || 0,
    curator_qualified_total: row.curator_qualified_total || 0,
    curator_ranked_total: row.curator_ranked_total || 0,
    curator_active_serp_total: row.curator_active_serp_total || 0,
    curator_vault_serp_total: row.curator_vault_serp_total || 0
  } : {
    curator_pins_total: 0,
    curator_qualified_total: 0,
    curator_ranked_total: 0,
    curator_active_serp_total: 0,
    curator_vault_serp_total: 0
  };

  return { boardsRows, unfilteredRow, curatorRow };
}
