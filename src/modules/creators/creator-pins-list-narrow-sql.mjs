/**
 * src/modules/creators/creator-pins-list-narrow-sql.mjs
 *
 * Extracted ultra-narrow Mode-A `< 5 ms` SQL query builder & shared projection
 * constants for `creator-pins-list-sql.mjs` (`< 210 LOC`, 0 SCCs).
 */

import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { PINTEREST_METRIC_CEILING } from '../../lib/hydration-sql.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { buildCreatorFolderScopeFilterSql } from './creator-detail-helpers.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';
import {
  buildWsNonCatalogVisiblePinIdsSql,
  buildCreatorIdentityMatchSql
} from './creator-verified-domains-sql.mjs';

export const SNOWFLAKE_PIN_PRED = "ump.pin_id >= '0' AND ump.pin_id < ':'";
export const SMALL_TARGET_PAGE_MAX = 100;
export const ANNOTATIONS_OUT_SQL = "CASE WHEN jsonb_typeof(ump_out.visual_annotations) = 'array' THEN ump_out.visual_annotations ELSE '[]'::jsonb END AS annotations";

export const buildProductHeuristicSql = (alias) =>
  `(COALESCE(${alias}.is_product, false) OR COALESCE(${alias}.clean_domain ILIKE '%etsy%' OR ${alias}.clean_domain ILIKE '%shopify%' OR ${alias}.clean_domain ILIKE '%amazon%' OR ${alias}.destination_url ILIKE '%/listing/%' OR ${alias}.destination_url ILIKE '%/product/%' OR ${alias}.destination_url ILIKE '%/item/%' OR ${alias}.destination_url ILIKE '%gumroad.com%', false))`;

export const SERP_SUMMARY_COLS_SQL = `(ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AS is_ranked,
      (ksp.is_displaced = FALSE) AS is_active_serp,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = TRUE) AS is_vault_serp,
      CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL END AS rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.guest_rank_position, 0) ELSE NULL END AS guest_rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN NULLIF(ksp.rank_position, 0) ELSE NULL END AS active_serp_rank,
      NULLIF(ksp.last_known_rank, 0) AS last_known_rank,
      NULLIF(ksp.last_known_guest_rank, 0) AS last_known_guest_rank,
      COALESCE(ksp.is_displaced, FALSE) AS is_displaced,
      CASE
        WHEN ksp.is_displaced IS NOT TRUE THEN NULL
        WHEN (ksp.rank_position >= 1 OR ksp.last_known_rank >= 1 OR ksp.prev_rank_position >= 1 OR ksp.auth_last_seen_at IS NOT NULL)
         AND (ksp.guest_rank_position >= 1 OR ksp.last_known_guest_rank >= 1 OR ksp.prev_guest_rank_position >= 1 OR ksp.guest_last_seen_at IS NOT NULL) THEN 'dual'
        WHEN (ksp.rank_position >= 1 OR ksp.last_known_rank >= 1 OR ksp.prev_rank_position >= 1 OR ksp.auth_last_seen_at IS NOT NULL) THEN 'auth_only'
        WHEN (ksp.guest_rank_position >= 1 OR ksp.last_known_guest_rank >= 1 OR ksp.prev_guest_rank_position >= 1 OR ksp.guest_last_seen_at IS NOT NULL) THEN 'guest_only'
        ELSE NULL
      END AS displaced_origin,
      ksp.active_keyword, ksp.active_keyword_slug`;

export function buildRankedOnlyFilterSql(sql, wid, rankedOnly) {
  return sql`AND (${rankedOnly} = FALSE OR EXISTS (
    SELECT 1 FROM keyword_serp_positions ksp_r
    WHERE ksp_r.workspace_id = ${wid} AND ksp_r.pin_id = e.pin_id
      AND (ksp_r.rank_position IS NOT NULL OR ksp_r.guest_rank_position IS NOT NULL OR ksp_r.last_known_rank IS NOT NULL OR ksp_r.last_known_guest_rank IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_r WHERE kip_r.workspace_id = ${wid} AND kip_r.keyword_id = ksp_r.keyword_id AND kip_r.pin_id = ksp_r.pin_id)
  ))`;
}

export function buildPageSerpLateralSql(sql, wid) {
  return sql`LEFT JOIN LATERAL (
    SELECT ksp_sub.rank_position, ksp_sub.guest_rank_position, k.keyword AS active_keyword, k.canonical_keyword AS active_keyword_slug, ksp_sub.last_known_rank, ksp_sub.last_known_guest_rank, ksp_sub.prev_rank_position, ksp_sub.prev_guest_rank_position, ksp_sub.auth_last_seen_at, ksp_sub.guest_last_seen_at, ksp_sub.is_displaced
    FROM keyword_serp_positions ksp_sub LEFT JOIN tracked_keywords k ON k.id = ksp_sub.keyword_id
    WHERE p.pin_id IS NOT NULL AND ksp_sub.workspace_id = ${wid} AND ksp_sub.pin_id = p.pin_id
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp_sub.keyword_id AND kip.pin_id = ksp_sub.pin_id)
    ORDER BY ksp_sub.is_displaced ASC, NULLIF(ksp_sub.rank_position, 0) ASC NULLS LAST, NULLIF(ksp_sub.guest_rank_position, 0) ASC NULLS LAST, NULLIF(ksp_sub.last_known_rank, 0) ASC NULLS LAST, NULLIF(ksp_sub.last_known_guest_rank, 0) ASC NULLS LAST
    LIMIT 1
  ) ksp ON p.pin_id IS NOT NULL`;
}

export function resolveNonVelocityOrderSql(sql, sort) {
  const map = {
    saves_desc: 'f.save_count DESC NULLS LAST, f.pin_id ASC',
    repins_desc: 'f.repin_count DESC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC',
    comments: 'f.comment_count DESC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC',
    comments_desc: 'f.comment_count DESC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC',
    newest: 'f.created_at_pinterest DESC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC',
    created_desc: 'f.created_at_pinterest DESC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC',
    oldest: 'f.created_at_pinterest ASC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC',
    created_asc: 'f.created_at_pinterest ASC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC'
  };
  return makeRawFrag(sql, map[sort] || map.saves_desc);
}

export function buildNarrowFastQuerySql(sql, ctx) {
  const {
    wid, numericId, effectiveFullSweep, normCreatorUser, verifiedDomains = [], brandPreviewAliases = [],
    cleanUsername, safeFolderId, ranked_only, minSavesNum, maxSavesNum, minRepinsNum,
    maxRepinsNum, minAgeDaysNum, maxAgeDaysNum, cleanBoardId, sort, pLim, offset
  } = ctx;
  const snowflakeFrag = makeRawFrag(sql, SNOWFLAKE_PIN_PRED);
  const productFrag = makeRawFrag(sql, buildProductHeuristicSql('ump_out'));
  const serpSummaryColsFrag = makeRawFrag(sql, SERP_SUMMARY_COLS_SQL);
  const annotationsOutFrag = makeRawFrag(sql, ANNOTATIONS_OUT_SQL);
  const liveUmpOutSql = liveMasterPinPredicateSql(sql, 'ump_out');
  const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));
  const orderFrag = resolveNonVelocityOrderSql(sql, sort);
  const fullSweep = effectiveFullSweep === true;
  const wsVisSql = buildWsNonCatalogVisiblePinIdsSql(sql, { wid, numericId, fullSweep });
  const idMatchSql = buildCreatorIdentityMatchSql(sql, { normCreatorUser, verifiedDomains, brandPreviewAliases });
  const folderScopeFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'e.pin_id', clause: 'AND', includeCreatorTracked: true
  });
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, {
    wid, pinIdsCteName: 'paged', pinIdsAlreadyDistinct: true, smallTargetSet: Number(pLim) <= SMALL_TARGET_PAGE_MAX
  });
  const hasNarrowFilter = Boolean(
    safeFolderId !== null || ranked_only || minSavesNum !== null || maxSavesNum !== null ||
    minRepinsNum !== null || maxRepinsNum !== null || minAgeDaysNum !== null || maxAgeDaysNum !== null || cleanBoardId !== null
  );
  const narrowFilterSql = hasNarrowFilter ? sql`
    WHERE 1 = 1 ${folderScopeFilterSql}
      ${buildRankedOnlyFilterSql(sql, wid, ranked_only)}
      AND (${minSavesNum}::bigint IS NULL OR (e.save_count IS NOT NULL AND e.save_count >= ${minSavesNum}::bigint))
      AND (${maxSavesNum}::bigint IS NULL OR (e.save_count IS NOT NULL AND e.save_count <= ${maxSavesNum}::bigint))
      AND (${minRepinsNum}::bigint IS NULL OR (e.repin_count IS NOT NULL AND e.repin_count >= ${minRepinsNum}::bigint))
      AND (${maxRepinsNum}::bigint IS NULL OR (e.repin_count IS NOT NULL AND e.repin_count <= ${maxRepinsNum}::bigint))
      AND (${minAgeDaysNum}::int IS NULL OR (e.created_at_pinterest IS NOT NULL AND e.created_at_pinterest <= NOW() - make_interval(days => ${minAgeDaysNum}::int)))
      AND (${maxAgeDaysNum}::int IS NULL OR (e.created_at_pinterest IS NOT NULL AND e.created_at_pinterest >= NOW() - make_interval(days => ${maxAgeDaysNum}::int)))
      AND (${cleanBoardId}::text IS NULL OR e.board_id = ${cleanBoardId})
  ` : sql``;

  const cbpPartSql = !fullSweep
    ? sql``
    : cleanBoardId !== null
      ? sql`
      SELECT cbp_d.pin_id, cbp_d.board_id, ump.save_count, ump.repin_count, ump.comment_count, ump.created_at_pinterest, ump.first_discovered_at
      FROM (
        SELECT DISTINCT ON (cbp.pin_id) cbp.pin_id, cbp.board_id
        FROM competitor_board_pins cbp
        WHERE cbp.competitor_id = ${numericId} AND cbp.board_id = ${cleanBoardId}
        ORDER BY cbp.pin_id, cbp.board_id
      ) cbp_d
      JOIN universal_master_pins ump ON ump.pin_id = cbp_d.pin_id
      WHERE ${snowflakeFrag}
      UNION ALL`
      : sql`
      SELECT ump.pin_id, NULL::text AS board_id, ump.save_count, ump.repin_count, ump.comment_count, ump.created_at_pinterest, ump.first_discovered_at
      FROM (SELECT DISTINCT cbp.pin_id FROM competitor_board_pins cbp WHERE cbp.competitor_id = ${numericId} ORDER BY cbp.pin_id) cbp_d
      JOIN universal_master_pins ump ON ump.pin_id = cbp_d.pin_id
      WHERE ${snowflakeFrag}
      UNION ALL`;
  const cbpBoardJoinSql = fullSweep ? sql`
    LEFT JOIN LATERAL (
      SELECT cbp_i.board_id FROM competitor_board_pins cbp_i
      WHERE p.pin_id IS NOT NULL AND p.board_id IS NULL AND cbp_i.competitor_id = ${numericId} AND cbp_i.pin_id = p.pin_id
      ORDER BY cbp_i.board_id ASC LIMIT 1
    ) cbp_b ON TRUE` : sql``;
  const boardIdExpr = makeRawFrag(sql, fullSweep ? 'COALESCE(p.board_id, cbp_b.board_id)' : 'p.board_id');

  return sql`WITH direct_pins AS (
      WITH ws_vis AS MATERIALIZED (${wsVisSql})
      ${cbpPartSql}
      SELECT ump.pin_id, ump.board_id, ump.save_count, ump.repin_count, ump.comment_count, ump.created_at_pinterest, ump.first_discovered_at
      FROM universal_master_pins ump
      JOIN ws_vis ON ws_vis.pin_id = ump.pin_id
      WHERE ${snowflakeFrag}
        AND ${idMatchSql}
    ),
    enriched AS (
      SELECT
        dp.pin_id, dp.board_id,
        dp.save_count::bigint AS save_count,
        dp.repin_count::bigint AS repin_count,
        dp.comment_count::int AS comment_count,
        dp.created_at_pinterest, dp.first_discovered_at AS first_seen_at
      FROM direct_pins dp
    ),
    filtered AS MATERIALIZED (
      SELECT e.* FROM enriched e
      ${narrowFilterSql}
    ),
    filtered_total AS (SELECT COUNT(1)::int AS full_count FROM filtered),
    ordered_paged AS (
      SELECT f.* FROM filtered f
      ORDER BY ${orderFrag}
      LIMIT ${pLim} OFFSET ${offset}
    ),
    paged AS MATERIALIZED (SELECT op.*, ROW_NUMBER() OVER () AS _page_ord FROM ordered_paged op),
    ${velocityGateCtesSql}
    enriched_paged AS (
      SELECT
        p.*,
        pvg.pin_id AS _pvg_pin_id,
        pvg.has_save_ceiling,
        pvg.ws_daily_save_velocity,
        pvg.ws_daily_repin_velocity,
        pvg.ws_delta_saves_24h,
        pvg.ws_delta_repins_24h
      FROM paged p
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = p.pin_id
    )
    SELECT
      ${numericId}::int AS competitor_id, COALESCE(${boardIdExpr}, ump_out.board_id) AS board_id, p.pin_id,
      'official'::text AS attribution_source, ${cleanUsername || ''}::text AS curator_username,
      COALESCE(ump_out.title, '') AS title, COALESCE(ump_out.description, '') AS description,
      COALESCE(ump_out.clean_domain, ump_out.domain, '') AS link_domain,
      COALESCE(ump_out.destination_url, '') AS destination_url,
      COALESCE(cb_out.name, ump_out.board_name, '') AS board_name, ump_out.board_slug,
      COALESCE(ump_out.image_url, '') AS image_url,
      p.save_count, p.repin_count, p.comment_count,
      ump_out.share_count::bigint AS share_count,
      CASE WHEN NOT ${liveUmpOutSql} OR p._pvg_pin_id IS NULL THEN NULL ELSE p.ws_daily_save_velocity END::numeric AS velocity,
      CASE WHEN NOT ${liveUmpOutSql} OR p._pvg_pin_id IS NULL THEN NULL ELSE p.ws_daily_repin_velocity END::numeric AS daily_repin_velocity,
      CASE WHEN NOT ${liveUmpOutSql} OR p._pvg_pin_id IS NULL THEN NULL ELSE p.ws_delta_saves_24h END::numeric AS delta_saves_24h,
      CASE WHEN NOT ${liveUmpOutSql} OR p._pvg_pin_id IS NULL THEN NULL ELSE p.ws_delta_repins_24h END::numeric AS delta_repins_24h,
      COALESCE(ump_out.is_linkless, FALSE) AS is_linkless,
      COALESCE(NULLIF(ump_out.dominant_color, '#888888'), '#888888') AS dominant_color,
      ${annotationsOutFrag},
      '{}'::jsonb AS reactions, COALESCE(ump_out.alt_text, '') AS alt_text,
      p.created_at_pinterest, p.first_seen_at, ump_out.updated_at AS last_seen_at,
      ${productFrag} AS is_product,
      (${liveUmpOutSql} AND (COALESCE(p.save_count, 0) >= 100 OR (p._pvg_pin_id IS NOT NULL AND NOT COALESCE(p.has_save_ceiling, FALSE) AND COALESCE(p.save_count, 0) < ${ceilLitSql} AND COALESCE(p.ws_daily_save_velocity, 0) >= 3.5))) AS is_qualified,
      (NOT ${liveUmpOutSql}) AS is_deleted,
      ump_out.pin_status, ump_out.deleted_at,
      CASE WHEN ump_out.pin_status IS NOT NULL AND ump_out.pin_status <> 'live' THEN ump_out.pin_status ELSE NULL END AS deleted_status,
      p._page_ord, ft.full_count,
      ${serpSummaryColsFrag},
      (p.pin_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.workspace_creator_tracked_pins wctp
        WHERE wctp.workspace_id = ${wid} AND wctp.competitor_id = ${numericId} AND wctp.pin_id = p.pin_id AND wctp.is_active = TRUE
      )) AS is_tracked
    FROM filtered_total ft
    LEFT JOIN enriched_paged p ON TRUE
    LEFT JOIN universal_master_pins ump_out ON ump_out.pin_id = p.pin_id
    ${cbpBoardJoinSql}
    LEFT JOIN LATERAL (
      SELECT b_out.name FROM competitor_boards b_out
      WHERE ${boardIdExpr} IS NOT NULL AND b_out.competitor_id = ${numericId} AND b_out.board_id = ${boardIdExpr}
      LIMIT 1
    ) cb_out ON TRUE
    ${buildPageSerpLateralSql(sql, wid)}
    ORDER BY p._page_ord ASC NULLS LAST;
  `;
}
