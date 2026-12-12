/**
 * src/modules/creators/creator-pins-list-sql.mjs
 *
 * Extracted `< 5 ms` Creator Pin Catalog SQL builders for `creator-pins-list.mjs` (`< 340 LOC`).
 * - Ultra-narrow Mode A (`!needsPreLimitVelocity && !needsWidePreFilter`): projects ONLY narrow
 *   sort/filter columns (zero wide text/JSONB/`ILIKE`/regex/board joins before `LIMIT`), eliminates
 *   per-row 7-way `OR EXISTS` JIT explosions, and executes `pin_anchors` + `pin_velocity_gate`
 *   strictly AFTER `LIMIT/OFFSET` (<= page size rows).
 * - Mode B (wide pre-filters or velocity/stage/qualified sorts): uses the same zero-JIT visibility
 *   join + Two-Tier zero-buffer fast-path / escalated post-anchor `pin_velocity_gate`.
 * - Preserves cataloged `404` creator pins with `is_deleted: true` and `NULL` live velocity.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { PINTEREST_INTERNAL_DOMAIN_SQL_REGEX } from '../domains/domain-constants.mjs';
import { buildCreatorFolderScopeFilterSql } from './creator-detail-helpers.mjs';
import { buildCreatorPinVelocityGateCtesSql } from './creator-velocity-anchor-sql.mjs';

const SNOWFLAKE_PIN_PRED = "ump.pin_id >= '0' AND ump.pin_id < ':'";
const CLEAN_CREATOR_EXPR = "LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))";
const SMALL_TARGET_PAGE_MAX = 100;
const PRODUCT_HEURISTIC_EXPR = `(COALESCE(ump_out.is_product, false) OR COALESCE(ump_out.clean_domain ILIKE '%etsy%' OR ump_out.clean_domain ILIKE '%shopify%' OR ump_out.clean_domain ILIKE '%amazon%' OR ump_out.destination_url ILIKE '%/listing/%' OR ump_out.destination_url ILIKE '%/product/%' OR ump_out.destination_url ILIKE '%/item/%' OR ump_out.destination_url ILIKE '%gumroad.com%', false))`;

function makeRawFrag(sql, text) {
  if (sql && typeof sql.unsafe === 'function') return sql.unsafe(text);
  return { __sqlFrag: true, strings: [text], raw: [text], args: [], toString: () => text };
}

function resolveNonVelocityOrderSql(sql, sort) {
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

function resolveAnyOrderSql(sql, sort) {
  if (sort === 'velocity' || sort === 'velocity_desc') {
    return makeRawFrag(sql, 'COALESCE(f.delta_saves_24h, f.velocity) DESC NULLS LAST, f.save_count DESC NULLS LAST, f.pin_id ASC');
  }
  return resolveNonVelocityOrderSql(sql, sort);
}

function buildWsNonBoardVisiblePinIdsSubquerySql(sql, wid) {
  return sql`
    SELECT ksp_v.pin_id FROM keyword_serp_positions ksp_v
    WHERE ksp_v.workspace_id = ${wid}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_v WHERE kip_v.workspace_id = ${wid} AND kip_v.keyword_id = ksp_v.keyword_id AND kip_v.pin_id = ksp_v.pin_id)
    UNION
    SELECT ctp_v.pin_id FROM campaign_tracked_pins ctp_v WHERE ctp_v.workspace_id = ${wid} AND ctp_v.is_active = TRUE
    UNION
    SELECT wnp_v.pin_id FROM workspace_newborn_pins wnp_v WHERE wnp_v.workspace_id = ${wid} AND wnp_v.stage <> 'discarded'
    UNION
    SELECT ww_v.entity_key AS pin_id FROM workspace_watchlist ww_v WHERE ww_v.workspace_id = ${wid} AND ww_v.entity_type = 'pin'
    UNION
    SELECT wctp_v.pin_id FROM workspace_creator_tracked_pins wctp_v WHERE wctp_v.workspace_id = ${wid} AND wctp_v.is_active = TRUE
    UNION
    SELECT kspp_v.pin_id FROM keyword_serp_promoted_pins kspp_v WHERE kspp_v.workspace_id = ${wid} AND kspp_v.is_active_latest = TRUE AND kspp_v.pin_id IS NOT NULL
  `;
}

/**
 * Workspace-visible pin ids; under `full_sweep`, pre-filters out catalog (`competitor_board_pins`)
 * pins BEFORE the `universal_master_pins` join (`OFFSET 0` fence). Without `full_sweep` the cbp
 * branch is empty, so the anti-join is omitted entirely (provably the same row set).
 */
function buildWsNonCatalogVisiblePinIdsSql(sql, { wid, numericId, fullSweep }) {
  const wsVisSql = buildWsNonBoardVisiblePinIdsSubquerySql(sql, wid);
  if (!fullSweep) return wsVisSql;
  return sql`
    SELECT wv.pin_id FROM (${wsVisSql}) wv
    WHERE NOT EXISTS (SELECT 1 FROM competitor_board_pins cbp_skip WHERE cbp_skip.competitor_id = ${numericId} AND cbp_skip.pin_id = wv.pin_id)
  `;
}

const hasText = (v) => v !== null && v !== undefined && String(v) !== '';

/**
 * Creator identity predicate built in JS: empty `normCreatorUser`/`primaryDomain`/`brandPreviewAlias`
 * branches (`$x <> ''` = FALSE) are omitted instead of emitted, so the planner sees a plain
 * `idx_ump_creator_clean` / `clean_domain` predicate (BitmapOr-able). Values stay bound parameters.
 */
function buildCreatorIdentityMatchSql(sql, { normCreatorUser, primaryDomain, brandPreviewAlias }) {
  const creatorExpr = makeRawFrag(sql, CLEAN_CREATOR_EXPR);
  const userSql = hasText(normCreatorUser) ? sql`${creatorExpr} = ${normCreatorUser}` : null;
  const aliasSql = hasText(brandPreviewAlias) ? sql` OR ${creatorExpr} = ${brandPreviewAlias}` : sql``;
  const domainSql = hasText(primaryDomain)
    ? sql`(ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ${primaryDomain}
      AND (${creatorExpr} IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')${aliasSql}))`
    : null;
  if (userSql && domainSql) return sql`((${userSql}) OR ${domainSql})`;
  if (userSql) return sql`(${userSql})`;
  if (domainSql) return sql`(${domainSql})`;
  return makeRawFrag(sql, 'FALSE');
}

const ANNOTATIONS_OUT_SQL = "CASE WHEN jsonb_typeof(ump_out.visual_annotations) = 'array' THEN ump_out.visual_annotations ELSE '[]'::jsonb END AS annotations";

function buildNarrowFastQuerySql(sql, ctx) {
  const {
    wid, numericId, effectiveFullSweep, normCreatorUser, primaryDomain, brandPreviewAlias,
    cleanUsername, safeFolderId, ranked_only, minSavesNum, maxSavesNum, minRepinsNum,
    maxRepinsNum, minAgeDaysNum, maxAgeDaysNum, cleanBoardId, sort, pLim, offset
  } = ctx;
  const snowflakeFrag = makeRawFrag(sql, SNOWFLAKE_PIN_PRED);
  const productFrag = makeRawFrag(sql, PRODUCT_HEURISTIC_EXPR);
  const annotationsOutFrag = makeRawFrag(sql, ANNOTATIONS_OUT_SQL);
  const liveUmpOutSql = liveMasterPinPredicateSql(sql, 'ump_out');
  const orderFrag = resolveNonVelocityOrderSql(sql, sort);
  const fullSweep = effectiveFullSweep === true;
  const wsVisSql = buildWsNonCatalogVisiblePinIdsSql(sql, { wid, numericId, fullSweep });
  const idMatchSql = buildCreatorIdentityMatchSql(sql, { normCreatorUser, primaryDomain, brandPreviewAlias });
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
  // Without full_sweep, no catalog pins exist in the page (cbp branch omitted) => cbp_b is always NULL.
  const cbpBoardJoinSql = fullSweep ? sql`
    LEFT JOIN LATERAL (
      SELECT cbp_s.board_id FROM (
        SELECT cbp_i.board_id FROM competitor_board_pins cbp_i
        WHERE p.pin_id IS NOT NULL AND p.board_id IS NULL AND cbp_i.competitor_id = ${numericId} AND cbp_i.pin_id = p.pin_id
        OFFSET 0
      ) cbp_s
      ORDER BY cbp_s.board_id ASC LIMIT 1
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
        COALESCE(dp.save_count, 0)::bigint AS save_count,
        dp.repin_count::bigint AS repin_count,
        COALESCE(dp.comment_count, 0)::int AS comment_count,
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
      COALESCE(ump_out.share_count, 0)::bigint AS share_count,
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
      (${liveUmpOutSql} AND (COALESCE(p.save_count, 0) >= 100 OR (p._pvg_pin_id IS NOT NULL AND NOT COALESCE(p.has_save_ceiling, FALSE) AND COALESCE(p.save_count, 0) < 10000001 AND COALESCE(p.ws_daily_save_velocity, 0) >= 3.5))) AS is_qualified,
      (NOT ${liveUmpOutSql}) AS is_deleted,
      CASE WHEN jsonb_typeof(ump_out.metadata) = 'object' THEN ump_out.metadata->>'deleted_status' ELSE NULL END AS deleted_status,
      p._page_ord, ft.full_count,
      (ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AS is_ranked,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = FALSE) AS is_active_serp,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = TRUE) AS is_vault_serp,
      COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank) AS rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_serp_rank,
      ksp.active_keyword, ksp.active_keyword_slug,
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
}

function buildWideFilteredQuerySql(sql, ctx, needsPreLimitVelocity) {
  const {
    wid, numericId, effectiveFullSweep, normCreatorUser, primaryDomain, brandPreviewAlias,
    activeScope, cleanUsername, safeFolderId, ranked_only, minSavesNum, maxSavesNum,
    minRepinsNum, maxRepinsNum, minAgeDaysNum, maxAgeDaysNum, activeLinkState, searchPattern,
    cleanBoardId, boardPattern, cleanBoardSlug, product_only, articles_only, sort, pLim, offset,
    minVelNum, qualified_only, isHighVelocity, isChangedOnly, stageFilter
  } = ctx;
  const snowflakeFrag = makeRawFrag(sql, SNOWFLAKE_PIN_PRED);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const annotationsOutFrag = makeRawFrag(sql, ANNOTATIONS_OUT_SQL);
  const fullSweep = effectiveFullSweep === true;
  const wsVisSql = buildWsNonBoardVisiblePinIdsSubquerySql(sql, wid);
  const wsNonCatalogSql = buildWsNonCatalogVisiblePinIdsSql(sql, { wid, numericId, fullSweep });
  const idMatchSql = buildCreatorIdentityMatchSql(sql, { normCreatorUser, primaryDomain, brandPreviewAlias });
  const folderScopeFilterSql = buildCreatorFolderScopeFilterSql(sql, {
    folderId: safeFolderId, wid, numericId, pinIdExpr: 'e.pin_id', clause: 'AND', includeCreatorTracked: true
  });
  const orderFrag = resolveAnyOrderSql(sql, sort);
  const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(sql, needsPreLimitVelocity
    ? { wid, pinIdsCteName: 'base_filtered' }
    : { wid, pinIdsCteName: 'paged', pinIdsAlreadyDistinct: true, smallTargetSet: Number(pLim) <= SMALL_TARGET_PAGE_MAX });
  const pagedRef = makeRawFrag(sql, needsPreLimitVelocity ? 'paged' : 'enriched_paged');

  const baseFilterSql = sql`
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
      AND (${activeLinkState} = 'all' OR (${activeLinkState} = 'linked' AND e.is_linkless = FALSE AND e.destination_url <> '') OR (${activeLinkState} = 'linkless' AND (e.is_linkless = TRUE OR e.destination_url = '')))
      AND (${searchPattern}::text IS NULL OR LOWER(e.title) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.description) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.curator_username) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.link_domain) LIKE ${searchPattern} ESCAPE '\\' OR LOWER(e.board_name) LIKE ${searchPattern} ESCAPE '\\')
      AND (${cleanBoardId}::text IS NULL OR e.board_id = ${cleanBoardId})
      AND (${boardPattern}::text IS NULL OR LOWER(TRIM(e.board_name)) = ${boardPattern} OR (${cleanBoardSlug}::text IS NOT NULL AND e.board_slug = ${cleanBoardSlug}))
      AND (${product_only} = FALSE OR e.is_product = TRUE)
      AND (${articles_only} = FALSE OR e.is_product = FALSE)
  `;

  // Without full_sweep the catalog (cbp) branch is provably empty, so it is omitted entirely.
  const catalogPinsSql = fullSweep ? sql`
      SELECT
        ${numericId}::int AS competitor_id, cbp_d.board_id, cbp_d.pin_id, cb.name AS cb_board_name,
        ump.title, ump.description, ump.clean_domain, ump.domain, ump.destination_url, ump.board_name, ump.board_slug,
        ump.save_count, ump.repin_count, ump.comment_count, ump.created_at_pinterest, ump.first_discovered_at,
        ump.is_product, ump.is_linkless, (NOT ${liveUmpSql}) AS is_deleted,
        CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata->>'deleted_status' ELSE NULL END AS deleted_status
      FROM (
        SELECT DISTINCT ON (cbp.pin_id) cbp.pin_id, cbp.board_id
        FROM competitor_board_pins cbp
        WHERE cbp.competitor_id = ${numericId}
        ORDER BY cbp.pin_id, cbp.board_id
      ) cbp_d
      JOIN universal_master_pins ump ON ump.pin_id = cbp_d.pin_id
      LEFT JOIN competitor_boards cb ON cb.competitor_id = ${numericId} AND cb.board_id = cbp_d.board_id
      WHERE ${snowflakeFrag}
      UNION ALL` : sql``;

  const directAndEnrichedSql = sql`WITH direct_pins AS (
      WITH ws_vis AS MATERIALIZED (${wsNonCatalogSql})
      ${catalogPinsSql}
      SELECT
        ${numericId}::int AS competitor_id, ump.board_id, ump.pin_id, NULL::text AS cb_board_name,
        ump.title, ump.description, ump.clean_domain, ump.domain, ump.destination_url, ump.board_name, ump.board_slug,
        ump.save_count, ump.repin_count, ump.comment_count, ump.created_at_pinterest, ump.first_discovered_at,
        ump.is_product, ump.is_linkless, (NOT ${liveUmpSql}) AS is_deleted,
        CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata->>'deleted_status' ELSE NULL END AS deleted_status
      FROM universal_master_pins ump
      JOIN ws_vis ON ws_vis.pin_id = ump.pin_id
      WHERE ${snowflakeFrag} AND ${idMatchSql}
    ),
    enriched AS (
      SELECT
        dp.competitor_id, dp.board_id, dp.pin_id,
        CASE WHEN ${activeScope} = 'external' THEN 'external'::text ELSE 'official'::text END AS attribution_source,
        ${cleanUsername || ''}::text AS curator_username,
        COALESCE(dp.title, '') AS title, COALESCE(dp.description, '') AS description,
        COALESCE(dp.clean_domain, dp.domain, '') AS link_domain, COALESCE(dp.destination_url, '') AS destination_url,
        COALESCE(dp.cb_board_name, dp.board_name, '') AS board_name, dp.board_slug,
        COALESCE(dp.save_count, 0)::bigint AS save_count, dp.repin_count::bigint AS repin_count,
        COALESCE(dp.comment_count, 0)::int AS comment_count, COALESCE(dp.is_linkless, FALSE) AS is_linkless,
        dp.created_at_pinterest, dp.first_discovered_at AS first_seen_at, dp.is_deleted, dp.deleted_status,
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
        COALESCE(ump.board_name, '') AS board_name, ump.board_slug,
        COALESCE(ump.save_count, 0)::bigint AS save_count, ump.repin_count::bigint AS repin_count,
        COALESCE(ump.comment_count, 0)::int AS comment_count, COALESCE(ump.is_linkless, FALSE) AS is_linkless,
        ump.created_at_pinterest, ump.first_discovered_at AS first_seen_at,
        (NOT ${liveUmpSql}) AS is_deleted,
        CASE WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata->>'deleted_status' ELSE NULL END AS deleted_status,
        (COALESCE(ump.is_product, false) OR COALESCE(ump.clean_domain ILIKE '%etsy%' OR ump.clean_domain ILIKE '%shopify%' OR ump.clean_domain ILIKE '%amazon%' OR ump.destination_url ILIKE '%/listing/%' OR ump.destination_url ILIKE '%/product/%' OR ump.destination_url ILIKE '%/item/%' OR ump.destination_url ILIKE '%gumroad.com%', false)) AS is_product
      FROM universal_master_pins ump
      JOIN (${wsVisSql}) ws_cur ON ws_cur.pin_id = ump.pin_id
      WHERE ${activeScope} IN ('ecosystem', 'curators', 'all') AND ${primaryDomain} <> '' AND ${snowflakeFrag}
        AND ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ${primaryDomain}
        AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator', ${normCreatorUser}, ${brandPreviewAlias})
        AND NOT EXISTS (SELECT 1 FROM direct_pins dp_ex WHERE dp_ex.pin_id = ump.pin_id)
    ),`;

  const middleSql = !needsPreLimitVelocity ? sql`
    filtered AS MATERIALIZED (SELECT e.* FROM enriched e ${baseFilterSql}),
    filtered_total AS (SELECT COUNT(1)::int AS full_count FROM filtered),
    ordered_paged AS (SELECT f.* FROM filtered f ORDER BY ${orderFrag} LIMIT ${pLim} OFFSET ${offset}),
    paged AS MATERIALIZED (SELECT op.*, ROW_NUMBER() OVER () AS _page_ord FROM ordered_paged op),
    ${velocityGateCtesSql}
    enriched_paged AS (
      SELECT
        p.*,
        CASE WHEN p.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END::numeric AS velocity,
        CASE WHEN p.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_repin_velocity END::numeric AS daily_repin_velocity,
        CASE WHEN p.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_delta_saves_24h END::numeric AS delta_saves_24h,
        CASE WHEN p.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_delta_repins_24h END::numeric AS delta_repins_24h,
        (NOT p.is_deleted AND (COALESCE(p.save_count, 0) >= 100 OR (pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(p.save_count, 0) < 10000001 AND COALESCE(pvg.ws_daily_save_velocity, 0) >= 3.5))) AS is_qualified
      FROM paged p LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = p.pin_id
    )` : sql`
    base_filtered AS MATERIALIZED (SELECT e.* FROM enriched e ${baseFilterSql}),
    ${velocityGateCtesSql}
    filtered AS (
      SELECT
        e.*,
        CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END::numeric AS velocity,
        CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_repin_velocity END::numeric AS daily_repin_velocity,
        CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_delta_saves_24h END::numeric AS delta_saves_24h,
        CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_delta_repins_24h END::numeric AS delta_repins_24h,
        (NOT e.is_deleted AND (COALESCE(e.save_count, 0) >= 100 OR (pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(e.save_count, 0) < 10000001 AND COALESCE(pvg.ws_daily_save_velocity, 0) >= 3.5))) AS is_qualified
      FROM base_filtered e LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = e.pin_id
      WHERE (${minVelNum}::double precision IS NULL OR COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_delta_saves_24h END, CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) >= ${minVelNum}::double precision)
        AND (${qualified_only} = FALSE OR (NOT e.is_deleted AND (COALESCE(e.save_count, 0) >= 100 OR (pvg.pin_id IS NOT NULL AND NOT COALESCE(pvg.has_save_ceiling, FALSE) AND COALESCE(e.save_count, 0) < 10000001 AND COALESCE(pvg.ws_daily_save_velocity, 0) >= 3.5))))
        AND (${isHighVelocity} = FALSE OR COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) >= 10)
        AND (${isChangedOnly} = FALSE OR COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) > 0)
        AND (${stageFilter}::text IS NULL
          OR (${stageFilter} = 'DORMANT' AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) < 0.5)
          OR (${stageFilter} = 'COOLING' AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) >= 0.5 AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) < 2.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL))
          OR (${stageFilter} = 'NEW' AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) >= 0.5 AND COALESCE(e.created_at_pinterest, e.first_seen_at) >= NOW() - INTERVAL '14 days')
          OR (${stageFilter} = 'GROWING' AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) >= 10.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL))
          OR (${stageFilter} = 'MATURE' AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) >= 2.0 AND COALESCE(CASE WHEN e.is_deleted OR pvg.pin_id IS NULL THEN NULL ELSE pvg.ws_daily_save_velocity END, 0) < 10.0 AND (COALESCE(e.created_at_pinterest, e.first_seen_at) < NOW() - INTERVAL '14 days' OR COALESCE(e.created_at_pinterest, e.first_seen_at) IS NULL)))
    ),
    filtered_total AS (SELECT COUNT(1)::int AS full_count FROM filtered),
    ordered_paged AS (SELECT f.* FROM filtered f ORDER BY ${orderFrag} LIMIT ${pLim} OFFSET ${offset}),
    paged AS (SELECT op.*, ROW_NUMBER() OVER () AS _page_ord FROM ordered_paged op)`;

  return sql`
    ${directAndEnrichedSql}
    ${middleSql}
    SELECT
      p.competitor_id, p.board_id, p.pin_id, p.attribution_source, p.curator_username,
      p.title, p.description, p.link_domain, p.destination_url, p.board_name, p.board_slug,
      COALESCE(ump_out.image_url, '') AS image_url,
      p.save_count, p.repin_count, p.comment_count, COALESCE(ump_out.share_count, 0)::bigint AS share_count,
      p.velocity, p.daily_repin_velocity, p.delta_saves_24h, p.delta_repins_24h, p.is_linkless,
      COALESCE(NULLIF(ump_out.dominant_color, '#888888'), '#888888') AS dominant_color,
      ${annotationsOutFrag},
      '{}'::jsonb AS reactions, COALESCE(ump_out.alt_text, '') AS alt_text,
      p.created_at_pinterest, p.first_seen_at, ump_out.updated_at AS last_seen_at,
      p.is_product, p.is_qualified, p.is_deleted, p.deleted_status, p._page_ord, ft.full_count,
      (ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AS is_ranked,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = FALSE) AS is_active_serp,
      ((ksp.rank_position IS NOT NULL OR ksp.guest_rank_position IS NOT NULL OR ksp.last_known_rank IS NOT NULL OR ksp.last_known_guest_rank IS NOT NULL) AND ksp.is_displaced = TRUE) AS is_vault_serp,
      COALESCE(ksp.rank_position, ksp.guest_rank_position, ksp.last_known_rank, ksp.last_known_guest_rank) AS rank_position,
      CASE WHEN ksp.is_displaced = FALSE THEN COALESCE(ksp.rank_position, ksp.guest_rank_position) ELSE NULL END AS active_serp_rank,
      ksp.active_keyword, ksp.active_keyword_slug,
      (p.pin_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.workspace_creator_tracked_pins wctp
        WHERE wctp.workspace_id = ${wid} AND wctp.competitor_id = ${numericId} AND wctp.pin_id = p.pin_id AND wctp.is_active = TRUE
      )) AS is_tracked
    FROM filtered_total ft
    LEFT JOIN ${pagedRef} p ON TRUE
    LEFT JOIN universal_master_pins ump_out ON ump_out.pin_id = p.pin_id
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
}

export function queryCreatorPinsListRows(sql, ctx) {
  const {
    sort, minVelNum, qualified_only, isHighVelocity, isChangedOnly, stageFilter,
    activeScope, activeLinkState, searchPattern, boardPattern, product_only, articles_only
  } = ctx;
  const needsPreLimitVelocity = Boolean(
    sort === 'velocity' || sort === 'velocity_desc' ||
    minVelNum !== null || isHighVelocity || isChangedOnly || stageFilter !== null || qualified_only
  );
  const needsWidePreFilter = Boolean(
    activeScope !== 'official' || activeLinkState !== 'all' || searchPattern !== null ||
    boardPattern !== null || product_only || articles_only
  );
  if (!needsPreLimitVelocity && !needsWidePreFilter) {
    return buildNarrowFastQuerySql(sql, ctx);
  }
  return buildWideFilteredQuerySql(sql, ctx, needsPreLimitVelocity);
}
