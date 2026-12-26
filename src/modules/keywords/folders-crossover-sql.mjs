/**
 * src/modules/keywords/folders-crossover-sql.mjs
 *
 * Extracted workspace-scoped SQL leaf for Campaign Crossover Matrix (Layer L4, < 270 LOC).
 * Pushes filtering, sorting, and `LIMIT/OFFSET` into SQL BEFORE `ws_pin_anchors` and
 * `ws_vel` LATERAL so velocity & 30d window aggregations execute strictly for the `10–50`
 * pins on the current page.
 */

import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { creatorIsPersonalSql } from '../workspaces/entity-status-sql.mjs';
import {
  buildCampaignPinMembershipUnionSql,
  promotedCreativeKeySql
} from '../workspaces/campaign-scope-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import { buildCampaignUnifiedSeedCountsCteSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  VALID_FIXED_SCOPES,
  buildCrossoverSqlFilterWhere,
  buildCrossoverSqlOrderBy,
  buildCrossoverShared24hVelCteSql,
  buildCrossoverPin3dMetricsCteSql,
  buildCrossoverBaseFlagsExprSql,
  buildCampaignSummaryCtesSql
} from './folders-crossover-page-sql.mjs';

export { queryAnchoredPinWindowMetrics } from './folders-crossover-window-sql.mjs';

export async function queryAggregatedFolderPins(sql, fid, wid, {
  includeRelated = true,
  queryOpts = null,
  skipSummary = false
} = {}) {
  const opts = queryOpts || {
    window: '24h', scope: 'all', sort: 'velocity_desc', page: 1, pageSize: 50,
    q: '', tags: [], tagMode: 'anchors', domain: '', creator: ''
  };
  const pageSize = Math.max(1, Math.min(100, Number(opts.pageSize) || 25));
  const page = Math.max(1, Number(opts.page) || 1);
  const offset = (page - 1) * pageSize;

  const membershipUnionSql = buildCampaignPinMembershipUnionSql(sql, {
    fid, wid, surface: 'all', includeRelated
  });
  const isWindow3d = opts.window === '3d';
  const needPin3dCte = isWindow3d && (!skipSummary || opts.sort === 'velocity_desc' || opts.sort === 'repins_24h_desc' || opts.sort === 'linkless_first');
  const sortUses24h = (
    (opts.window !== 'all' && (opts.sort === 'velocity_desc' || opts.sort === 'repins_24h_desc' || opts.sort === 'linkless_first'))
    || opts.sort === 'overlap_desc'
    || !['velocity_desc', 'repins_24h_desc', 'linkless_first', 'saves_desc', 'saves_asc', 'pin_age_asc', 'pin_age_desc', 'folder_age_desc', 'folder_age_asc', 'rank_asc', 'overlap_desc', 'title_asc'].includes(opts.sort)
  );
  const needShared24hCte = !skipSummary || sortUses24h;
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const shared24hCteSql = needShared24hCte ? sql`,
    ${buildCrossoverShared24hVelCteSql(sql)}` : sql``;
  const shared24hJoinSql = needShared24hCte ? sql`LEFT JOIN shared_24h_vel s24 ON s24.pin_id = br.pin_id` : sql``;
  const fastVel24hColsSql = needShared24hCte
    ? sql`CASE WHEN br.needs_shared_24h_esc THEN s24.shared_vel_24h ELSE br.fast_vel_24h END AS fast_vel_24h,
        CASE WHEN br.needs_shared_24h_esc THEN s24.shared_repins_24h ELSE br.fast_repins_24h END AS fast_repins_24h,`
    : sql`br.fast_vel_24h, br.fast_repins_24h,`;
  const pin3dCteSql = needPin3dCte ? sql`,
    ${buildCrossoverPin3dMetricsCteSql(sql)}` : sql``;
  const pin3dColsSql = needPin3dCte ? sql`p3m.fast_gains_3d, p3m.fast_repins_3d,` : sql`NULL::bigint AS fast_gains_3d, NULL::bigint AS fast_repins_3d,`;
  const pin3dJoinSql = needPin3dCte ? sql`LEFT JOIN pin_3d_metrics p3m ON p3m.pin_id = br.pin_id` : sql``;

  const cleanScope = String(opts.scope || 'all').trim();
  const hasSearchQ = String(opts.q || '').trim().length > 0;
  const hasTags = Array.isArray(opts.tags) && opts.tags.some((t) => String(t || '').trim().length > 0);
  const needsModifierBlob = hasTags && (opts.tagMode === 'modifiers' || opts.tagMode === 'guided');
  const needsTitle = hasSearchQ || opts.sort === 'title_asc' || needsModifierBlob;
  const needsVisualAnnotations = hasSearchQ || hasTags;
  const needsKwLowerArr = hasSearchQ || (cleanScope.length > 0 && !VALID_FIXED_SCOPES.has(cleanScope));

  const kwLowerArrExprSql = needsKwLowerArr
    ? sql`COALESCE(ARRAY_AGG(DISTINCT fkm.kw_low) FILTER (WHERE mu.surface_name IN ('active_serp', 'displaced_vault') AND fkm.kw_low IS NOT NULL), ARRAY[]::text[]) AS kw_lower_arr`
    : sql`NULL::text[] AS kw_lower_arr`;
  const baseTitleColSql = needsTitle ? sql`ump.title` : sql`NULL::text AS title`;
  const baseVisualAnnotationsColSql = needsVisualAnnotations
    ? sql`COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations`
    : sql`NULL::jsonb AS visual_annotations`;
  const baseSeoTitleColSql = needsModifierBlob
    ? sql`(ump.metadata->>'seo_title') AS seo_title`
    : sql`NULL::text AS seo_title`;
  const modifierBlobSql = needsModifierBlob
    ? sql`(' ' || REGEXP_REPLACE(LOWER(COALESCE(br.title, '') || ' ' || COALESCE(br.seo_title, '') || ' ' || COALESCE(br.visual_annotations::text, '')), '[^a-z0-9 ]', ' ', 'g') || ' ') AS modifier_blob`
    : sql`NULL::text AS modifier_blob`;

  const baseFlagsSql = buildCrossoverBaseFlagsExprSql(sql, { livePinSql });
  const filterWhereSql = buildCrossoverSqlFilterWhere(sql, opts);
  const orderBySql = buildCrossoverSqlOrderBy(sql, opts.sort, opts.window);
  const summaryCtesSql = skipSummary ? sql`` : sql`${buildCampaignSummaryCtesSql(sql)},`;
  const finalSelectSql = skipSummary
    ? sql`SELECT
      pe.*,
      fc._filtered_total
    FROM filtered_count fc
    LEFT JOIN paged_enriched pe ON TRUE
    ORDER BY pe._page_ord ASC NULLS LAST;`
    : sql`SELECT
      pe.*,
      fc._filtered_total,
      to_jsonb(cs) AS _sql_summary
    FROM campaign_summary cs
    CROSS JOIN filtered_count fc
    LEFT JOIN paged_enriched pe ON TRUE
    ORDER BY pe._page_ord ASC NULLS LAST;`;
  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'paged_pins',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    pinIdsAlreadyDistinct: true,
    smallTargetSet: true
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'pp.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });

  return await sql`
    WITH membership_union AS MATERIALIZED (
      ${membershipUnionSql}
    ),
    folder_kw_meta AS MATERIALIZED (
      SELECT
        kfi.keyword_id,
        kfi.added_at AS folder_added_at,
        tk.keyword AS keyword_text,
        LOWER(BTRIM(tk.keyword)) AS kw_low
      FROM keyword_folder_items kfi
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${wid}
    ),
    combined_pins AS (
      SELECT
        mu.pin_id,
        COALESCE(BOOL_OR(mu.surface_name = 'active_serp' AND fkm.keyword_id IS NOT NULL), FALSE) AS has_active_rank,
        COALESCE(BOOL_OR(mu.surface_name = 'displaced_vault' AND fkm.keyword_id IS NOT NULL), FALSE) AS has_vault_rank,
        COUNT(DISTINCT fkm.keyword_id) FILTER (WHERE mu.surface_name IN ('active_serp', 'displaced_vault'))::int AS overlap_count,
        COUNT(*) FILTER (WHERE mu.surface_name = 'active_serp' AND fkm.keyword_id IS NOT NULL)::int AS active_serp_slots_count,
        MIN(
          CASE
            WHEN mu.surface_name = 'active_serp' AND fkm.keyword_id IS NOT NULL
              THEN COALESCE(LEAST(mu.active_rank_position, mu.active_guest_rank_position), LEAST(mu.displaced_rank, mu.displaced_guest_rank))
            WHEN mu.surface_name = 'displaced_vault' AND fkm.keyword_id IS NOT NULL
              THEN LEAST(mu.displaced_rank, mu.displaced_guest_rank)
            ELSE NULL::int
          END
        )::int AS min_rank,
        ${kwLowerArrExprSql},
        MIN(mu.anchor_ts) AS pin_first_seen_at,
        (MIN(mu.anchor_ts) AT TIME ZONE 'UTC')::date AS ws_anchor_date,
        COALESCE(
          MIN(fkm.folder_added_at) FILTER (WHERE mu.surface_name IN ('active_serp', 'displaced_vault')),
          MIN(mu.anchor_ts) FILTER (WHERE mu.surface_name IN ('newborn', 'related', 'tracked')),
          MIN(mu.anchor_ts)
        ) AS folder_added_at,
        BOOL_OR(mu.surface_name IN ('newborn', 'related', 'tracked')) AS is_tracked_pin,
        BOOL_OR(mu.surface_name = 'newborn') AS is_newborn_tracked,
        BOOL_OR(mu.surface_name IN ('newborn', 'related', 'tracked') AND mu.source_type = 'related') AS has_related_source,
        MAX(mu.seed_query) FILTER (WHERE mu.surface_name = 'newborn') AS newborn_seed_query
      FROM membership_union mu
      LEFT JOIN folder_kw_meta fkm
        ON fkm.keyword_id = mu.kw_id
       AND mu.surface_name IN ('active_serp', 'displaced_vault')
      WHERE mu.pin_id IS NOT NULL
      GROUP BY mu.pin_id
    ),
    base_raw AS MATERIALIZED (
      SELECT
        cp.pin_id, cp.overlap_count, cp.active_serp_slots_count, cp.min_rank, cp.kw_lower_arr,
        cp.pin_first_seen_at, cp.ws_anchor_date, cp.folder_added_at,
        cp.is_tracked_pin, cp.is_newborn_tracked, cp.has_related_source, cp.newborn_seed_query,
        COALESCE(ump.clean_domain, '') AS domain,
        ump.is_linkless,
        ump.creator_username,
        ump.save_count, ump.repin_count,
        ump.delta_saves_24h, ump.delta_repins_24h,
        ump.daily_save_velocity, ump.daily_repin_velocity,
        ump.first_discovered_at, ump.last_scraped_at,
        ump.created_at_pinterest,
        ${baseTitleColSql},
        ${baseVisualAnnotationsColSql},
        ${baseSeoTitleColSql},
        ${baseFlagsSql}
      FROM combined_pins cp
      JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
    )${shared24hCteSql}${pin3dCteSql},
    base_pins AS MATERIALIZED (
      SELECT
        br.pin_id, br.overlap_count, br.active_serp_slots_count, br.min_rank, br.kw_lower_arr,
        br.pin_first_seen_at, br.ws_anchor_date, br.folder_added_at,
        br.is_tracked_pin, br.is_newborn_tracked, br.has_related_source,
        CASE WHEN br.has_related_source THEN ARRAY['related']::text[] ELSE ARRAY[]::text[] END AS tracked_sources,
        br.newborn_seed_query, br.domain, br.is_linkless, br.creator_username,
        br.save_count, br.repin_count, br.title, br.visual_annotations,
        br.is_deleted, br.pin_age_days, br.folder_age_days,
        ${fastVel24hColsSql}
        br.clean_dom_low, br.clean_creator_low, br.creative_dedupe_key,
        ${pin3dColsSql}
        br.eff_has_active_rank AS has_active_rank,
        br.eff_has_vault_rank AS has_vault_rank,
        ${modifierBlobSql}
      FROM base_raw br
      ${shared24hJoinSql}
      ${pin3dJoinSql}
    ),
    ${summaryCtesSql}
    filtered_pins AS (
      SELECT bp.*
      FROM base_pins bp
      WHERE ${filterWhereSql}
    ),
    filtered_count AS (
      SELECT COUNT(*)::int AS _filtered_total FROM filtered_pins
    ),
    paged_pins AS MATERIALIZED (
      SELECT
        bp.pin_id, bp.has_active_rank, bp.has_vault_rank,
        bp.pin_first_seen_at, bp.ws_anchor_date, bp.folder_added_at,
        bp.is_tracked_pin, bp.is_newborn_tracked, bp.newborn_seed_query, bp.is_deleted,
        ROW_NUMBER() OVER (ORDER BY ${orderBySql})::int AS _page_ord
      FROM filtered_pins bp
      ORDER BY ${orderBySql}
      LIMIT ${pageSize} OFFSET ${offset}
    ),
    paged_positions AS (
      SELECT
        mu.pin_id,
        mu.kw_id AS keyword_id,
        fkm.keyword_text,
        CASE WHEN mu.surface_name = 'active_serp' THEN mu.active_rank_position ELSE NULL::int END AS rank_position,
        CASE WHEN mu.surface_name = 'active_serp' THEN mu.active_guest_rank_position ELSE NULL::int END AS guest_rank_position,
        COALESCE(mu.displaced_rank, NULLIF(c.last_known_rank, 0)) AS last_known_rank,
        COALESCE(mu.displaced_guest_rank, NULLIF(c.last_known_guest_rank, 0)) AS last_known_guest_rank,
        COALESCE(mu.auth_last_seen_at, c.auth_last_seen_at) AS auth_last_seen_at,
        COALESCE(mu.guest_last_seen_at, c.guest_last_seen_at) AS guest_last_seen_at,
        c.serp_presence,
        (mu.surface_name = 'displaced_vault') AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date
      FROM paged_pins pp
      JOIN membership_union mu ON mu.pin_id = pp.pin_id
      JOIN folder_kw_meta fkm ON fkm.keyword_id = mu.kw_id
      LEFT JOIN keyword_serp_positions c
        ON c.workspace_id = ${wid} AND c.keyword_id = mu.kw_id AND c.pin_id = mu.pin_id
      WHERE mu.surface_name IN ('active_serp', 'displaced_vault')
        AND mu.kw_id IS NOT NULL
    ),
    paged_rankings AS (
      SELECT
        fp.pin_id,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id, 'keyword', fp.keyword_text,
            'rank_position', fp.rank_position, 'guest_rank_position', fp.guest_rank_position,
            'last_known_rank', fp.last_known_rank, 'last_known_guest_rank', fp.last_known_guest_rank,
            'auth_last_seen_at', fp.auth_last_seen_at, 'guest_last_seen_at', fp.guest_last_seen_at,
            'serp_presence', fp.serp_presence, 'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC, fp.rank_position ASC NULLS LAST, fp.guest_rank_position ASC NULLS LAST,
            fp.last_known_rank ASC NULLS LAST, fp.last_known_guest_rank ASC NULLS LAST
        ) AS rankings
      FROM paged_positions fp
      GROUP BY fp.pin_id
    ),
    paged_surfaces AS (
      SELECT
        mu.pin_id,
        ARRAY_AGG(DISTINCT mu.surface_name ORDER BY mu.surface_name) AS surfaces,
        COALESCE(
          ARRAY_AGG(DISTINCT mu.source_type ORDER BY mu.source_type)
            FILTER (WHERE mu.surface_name IN ('newborn', 'related', 'tracked') AND mu.source_type IS NOT NULL),
          ARRAY[]::text[]
        ) AS tracked_sources,
        MAX(mu.source_ref) FILTER (WHERE mu.surface_name = 'related') AS related_source_ref,
        MIN(mu.anchor_ts) FILTER (WHERE mu.surface_name IN ('newborn', 'related', 'tracked')) AS tracked_added_at
      FROM paged_pins pp
      JOIN membership_union mu ON mu.pin_id = pp.pin_id
      GROUP BY mu.pin_id
    ),
    ${anchorsCteSql},
    paged_enriched AS (
      SELECT
        pp._page_ord, pp.pin_id,
        COALESCE(ps.surfaces, ARRAY[]::text[]) AS surfaces,
        pp.has_active_rank, pp.has_vault_rank, pp.pin_first_seen_at,
        COALESCE(pa.anchor_date, pp.ws_anchor_date) AS ws_anchor_date,
        pp.folder_added_at,
        COALESCE(pr.crawled_at, ps.tracked_added_at, pp.pin_first_seen_at) AS crawled_at,
        COALESCE(pr.snapshot_date, ps.tracked_added_at, pp.pin_first_seen_at) AS snapshot_date,
        COALESCE(pr.rankings, '[]'::jsonb) AS rankings,
        pp.is_tracked_pin,
        COALESCE(ps.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        pp.is_newborn_tracked,
        pp.newborn_seed_query,
        NULL::text AS creator_source_ref,
        ps.related_source_ref,
        ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
        ump.image_signature, ump.is_repin, ump.pin_status, ump.deleted_at,
        ump.creator_username, ump.board_name, ump.dominant_color,
        COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
        ump.creation_method, ump.save_count, ump.repin_count, ump.comment_count,
        ump.first_discovered_at, ump.is_video, ump.is_carousel, ump.is_product, ump.is_linkless,
        ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity,
        ws_vel.delta_saves_24h, ws_vel.delta_repins_24h, ws_vel.is_day1_blocked,
        pp.is_deleted,
        CASE
          WHEN ump.pin_status IS NOT NULL AND ump.pin_status <> 'live' THEN ump.pin_status
          WHEN jsonb_typeof(ump.metadata) = 'object' THEN ump.metadata->>'deleted_status'
          ELSE NULL
        END AS deleted_status,
        ump.created_at_pinterest,
        (ump.metadata->>'aspect_ratio') AS aspect_ratio,
        (ump.metadata->>'format') AS format,
        (ump.metadata->>'seo_title') AS seo_title
      FROM paged_pins pp
      JOIN universal_master_pins ump ON ump.pin_id = pp.pin_id
      LEFT JOIN paged_rankings pr ON pr.pin_id = pp.pin_id
      LEFT JOIN paged_surfaces ps ON ps.pin_id = pp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = pp.pin_id
      LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, pp.ws_anchor_date) AS anchor_date) resolved_anchor ON TRUE
      ${velLateralSql}
    )
    ${finalSelectSql}
  `;
}

export async function queryFolderOverviewAuxCounts(sql, fid, wid) {
  const seedCountsCteSql = buildCampaignUnifiedSeedCountsCteSql(sql, wid, {
    foldersCteName: 'scoped_folders', cteName: 'seed_counts'
  });
  const creativeKeySql = promotedCreativeKeySql(sql, 'kspp');
  const rows = await sql`
    WITH scoped_folders AS (SELECT ${fid}::int AS id),
    ${seedCountsCteSql}
    SELECT
      COALESCE((SELECT sc.pin_graph_seeds_count FROM seed_counts sc WHERE sc.folder_id = ${fid} LIMIT 1), 0)::int AS pin_graph_seeds_count,
      COALESCE((
        SELECT COUNT(DISTINCT ${creativeKeySql})::int
        FROM keyword_folder_items kfi
        JOIN keyword_serp_promoted_pins kspp ON kspp.workspace_id = kfi.workspace_id AND kspp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND kfi.workspace_id = ${wid}
      ), 0)::int AS promoted_ads_count,
      COALESCE((
        SELECT COUNT(fpd.id)::int FROM folder_pinned_domains fpd
        WHERE fpd.folder_id = ${fid} AND fpd.workspace_id = ${wid}
      ), 0)::int AS pinned_domain_count,
      COALESCE((
        SELECT COUNT(fci.competitor_id)::int
        FROM folder_competitor_items fci JOIN competitor_profiles cp ON cp.id = fci.competitor_id
        WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
          AND NOT COALESCE(${creatorIsPersonalSql(sql, { cpAlias: 'cp' })}, FALSE)
      ), 0)::int AS creator_count;
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  return {
    pin_graph_seeds_count: Number(row?.pin_graph_seeds_count || 0),
    promoted_ads_count: Number(row?.promoted_ads_count || 0),
    pinned_domain_count: Number(row?.pinned_domain_count || 0),
    creator_count: Number(row?.creator_count || 0)
  };
}
