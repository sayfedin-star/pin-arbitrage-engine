/**
 * src/modules/pins/dossier-related.mjs
 *
 * Unified Pin Dossier `related_pins` & `GET /api/pins/:pin_id/related-pins` Service (`< 450 LOC`).
 * Single-CTE fail-closed loader with workspace-scoped `has_dossier`, server-side sorting/filtering/
 * pagination, and Wave-1 workspace-anchored verified 24h save velocity.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { escapeSqlWildcards, parseJsonArray, parseJsonObject } from '../../utils.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import {
  toIsoOrNull,
  normalizeRelatedSort,
  buildRelatedOrderBySql,
  formatRelatedPinRow,
  formatReverseEdgeRow,
  buildEmptyRelatedSummary,
  computeSummaryFromNodes
} from './dossier-related-helpers.mjs';

export function buildEmptyRelatedPinsContext(_cleanPinId) {
  return {
    seed_status: 'not_seeded',
    last_crawled_at: null,
    total_related_pins: 0,
    filtered_total: 0,
    fresh_30d_count: 0,
    sort: 'extracted',
    dir: 'desc',
    launch_url: '/api/related-pins/extract',
    summary: buildEmptyRelatedSummary(),
    arbitrage_summary: null,
    nodes: [],
    reverse_edges: []
  };
}

/**
 * Single-CTE fail-closed loader for Pin Dossier `related_pins` & `GET /api/pins/:pin_id/related-pins`.
 */
export async function loadPinRelatedPinsContext(sql, pinId, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  limit = 10,
  offset = 0,
  sort = 'extracted',
  dir = 'desc',
  linkFilter = 'all',
  fresh30d = false,
  trackedOnly = false,
  minAgeDays = null,
  maxAgeDays = null,
  minSaves = null,
  minRepins = null,
  search = '',
  includeCandidateFallback = false,
  captureDbErr = null
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const clampedLimit = Math.max(1, Math.min(500, Number(limit) || 10));
  const clampedOffset = Math.max(0, Number(offset) || 0);
  const parseOptNum = (v) => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const cleanMinAgeDays = parseOptNum(minAgeDays);
  const cleanMaxAgeDays = parseOptNum(maxAgeDays);
  const cleanMinSaves = parseOptNum(minSaves) !== null ? Math.trunc(parseOptNum(minSaves)) : null;
  const cleanMinRepins = parseOptNum(minRepins) !== null ? Math.trunc(parseOptNum(minRepins)) : null;
  const { sort: cleanSort, dir: cleanDir } = normalizeRelatedSort(sort, dir);
  const rawLink = String(linkFilter || 'all').trim().toLowerCase();
  const cleanLinkFilter = ['linked', 'linkless'].includes(rawLink) ? rawLink : 'all';
  const cleanSearch = String(search || '').trim().slice(0, 120);
  const likePattern = cleanSearch ? `%${escapeSqlWildcards(cleanSearch)}%` : null;
  const orderBySql = buildRelatedOrderBySql(sql, cleanSort, cleanDir);
  const sortNeedsVelocity = cleanSort === 'velocity';
  const emptyPayload = { ...buildEmptyRelatedPinsContext(cleanPinId), sort: cleanSort, dir: cleanDir };

  if (!sql || typeof sql !== 'function' || !cleanPinId) return emptyPayload;

  const anchorCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: sortNeedsVelocity ? 'filtered_pin_ids' : 'paged_pin_ids',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_rel_anchors',
    includeCrawledGraphSeeds: true,
    includeCampaignFullSweepCreators: true,
    pinIdsAlreadyDistinct: true,
    smallTargetSet: !sortNeedsVelocity
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: sortNeedsVelocity ? 'fo.candidate_pin_id' : 'cgn.candidate_pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel',
    knownLive: true,
    mode: 'saves_only'
  });
  const pagedCtesSql = sortNeedsVelocity
    ? sql`
      filtered_pin_ids AS (
        SELECT DISTINCT candidate_pin_id AS pin_id FROM filtered_outgoing
      ),
      ${anchorCteSql},
      vel_filtered AS (
        SELECT
          fo.*,
          (COALESCE(ws_vel.has_multi_day_saves, FALSE) AND ws_vel.daily_save_velocity IS NOT NULL) AS has_ws_vel,
          ws_vel.daily_save_velocity,
          COALESCE(ws_vel.is_day1_blocked, FALSE) AS is_day1_blocked,
          CASE WHEN COALESCE(ws_vel.has_multi_day_saves, FALSE) AND ws_vel.daily_save_velocity IS NOT NULL THEN ws_vel.daily_save_velocity ELSE NULL END AS sort_velocity
        FROM filtered_outgoing fo
        LEFT JOIN universal_master_pins ump ON ump.pin_id = fo.candidate_pin_id
        LEFT JOIN ws_rel_anchors pa ON pa.pin_id = fo.candidate_pin_id
        ${velLateralSql}
      ),
      paged_outgoing AS (
        SELECT vf.*, ROW_NUMBER() OVER (ORDER BY ${orderBySql})::int AS sort_ord
        FROM vel_filtered vf
        ORDER BY ${orderBySql}
        LIMIT ${clampedLimit} OFFSET ${clampedOffset}
      )`
    : sql`
      paged_outgoing AS MATERIALIZED (
        SELECT fo.*, ROW_NUMBER() OVER (ORDER BY ${orderBySql})::int AS sort_ord
        FROM filtered_outgoing fo
        ORDER BY ${orderBySql}
        LIMIT ${clampedLimit} OFFSET ${clampedOffset}
      ),
      paged_pin_ids AS (
        SELECT DISTINCT candidate_pin_id AS pin_id FROM paged_outgoing
      ),
      ${anchorCteSql}`;
  const pageVelColsSql = sortNeedsVelocity
    ? sql`cgn.has_ws_vel, cgn.daily_save_velocity, cgn.is_day1_blocked`
    : sql`(COALESCE(ws_vel.has_multi_day_saves, FALSE) AND ws_vel.daily_save_velocity IS NOT NULL) AS has_ws_vel, ws_vel.daily_save_velocity, COALESCE(ws_vel.is_day1_blocked, FALSE) AS is_day1_blocked`;
  const pageVelJoinSql = sortNeedsVelocity
    ? sql``
    : sql`LEFT JOIN ws_rel_anchors pa ON pa.pin_id = cgn.candidate_pin_id
        ${velLateralSql}`;
  const pagingAndVelocityCtesSql = sql`
      ${pagedCtesSql},
      outgoing_nodes AS (
        SELECT
          cgn.sort_ord, cgn.seed_pin_id, cgn.candidate_pin_id, cgn.title, cgn.image_url, cgn.dominant_color,
          cgn.aspect_ratio, cgn.save_count, cgn.repin_count, cgn.save_rate,
          ${pageVelColsSql},
          cgn.domain, cgn.destination_url, cgn.is_linkless, cgn.is_product, cgn.is_video,
          cgn.creation_method, cgn.creator_username, cgn.creator_name, cgn.ocr_text,
          cgn.pin_created_at, cgn.age_days, cgn.extracted_at,
          (wnp.pin_id IS NOT NULL) AS in_newborn_inbox, wnp.stage AS newborn_stage,
          (ump.pin_id IS NOT NULL AND (${workspaceOwnsVisiblePinSql(sql, wid, 'ump')})) AS has_dossier,
          (ww_cand.id IS NOT NULL) AS is_watchlisted, cgn.is_tracked,
          COALESCE(tc_agg.tracked_campaigns, '[]'::jsonb) AS tracked_campaigns
        FROM paged_outgoing cgn
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        ${pageVelJoinSql}
        LEFT JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${wid} AND wnp.pin_id = cgn.candidate_pin_id
        LEFT JOIN workspace_watchlist ww_cand ON ww_cand.workspace_id = ${wid} AND ww_cand.entity_type = 'pin' AND ww_cand.entity_key = cgn.candidate_pin_id
        LEFT JOIN LATERAL (
          SELECT COALESCE(
            jsonb_agg(jsonb_build_object('folder_id', kf_tc.id, 'name', kf_tc.name) ORDER BY kf_tc.id ASC),
            '[]'::jsonb
          ) AS tracked_campaigns
          FROM (
            SELECT DISTINCT kf.id, kf.name
            FROM campaign_tracked_pins ctp_tc
            JOIN keyword_folders kf ON kf.id = ctp_tc.folder_id AND kf.workspace_id = ${wid}
            WHERE ctp_tc.workspace_id = ${wid} AND ctp_tc.pin_id = cgn.candidate_pin_id AND ctp_tc.is_active = TRUE
          ) kf_tc
        ) tc_agg ON TRUE
      )`;
  const topVelExprSql = sortNeedsVelocity
    ? sql`(SELECT MAX(sort_velocity)::numeric FROM vel_filtered)`
    : sql`(SELECT MAX(daily_save_velocity)::numeric FROM outgoing_nodes WHERE has_ws_vel)`;

  let rows;
  try {
    rows = await sql`
      WITH ws_seeds AS (
        SELECT cpgs.created_at, (cpgs.status = 'crawled' OR cpgs.last_crawled_at IS NOT NULL) AS is_crawled,
          cpgs.last_crawled_at,
          cpgs.status, CASE cpgs.status WHEN 'queued' THEN 0 WHEN 'crawled' THEN 1 ELSE 2 END AS status_pri
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${cleanPinId}
        UNION ALL
        SELECT ww.created_at, TRUE AS is_crawled, ww.last_swept_at AS last_crawled_at, 'crawled'::text AS status, 1 AS status_pri
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ${cleanPinId} AND ww.last_swept_at IS NOT NULL
        UNION ALL
        SELECT ws_own.created_at, (cs_u.last_crawled_at IS NOT NULL) AS is_crawled, cs_u.last_crawled_at,
          CASE WHEN cs_u.crawl_lease_until > NOW() THEN 'queued'::text ELSE 'crawled'::text END AS status,
          CASE WHEN cs_u.crawl_lease_until > NOW() THEN 0 ELSE 1 END AS status_pri
        FROM cluster_seeds cs_u
        JOIN LATERAL (
          SELECT MIN(src_ts) AS created_at FROM (
            SELECT cpgs_own.created_at AS src_ts FROM campaign_pin_graph_seeds cpgs_own WHERE cpgs_own.workspace_id = ${wid} AND cpgs_own.seed_pin_id = ${cleanPinId} AND (cpgs_own.status = 'crawled' OR cpgs_own.last_crawled_at IS NOT NULL)
            UNION ALL
            SELECT ksp_g.first_seen_at AS src_ts FROM keyword_serp_positions ksp_g
            WHERE ksp_g.workspace_id = ${wid} AND ksp_g.pin_id = ${cleanPinId}
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = ${wid} AND kip_g.keyword_id = ksp_g.keyword_id AND kip_g.pin_id = ksp_g.pin_id)
              AND (EXISTS (SELECT 1 FROM workspace_keywords wk_g WHERE wk_g.workspace_id = ${wid} AND wk_g.keyword_id = ksp_g.keyword_id)
                OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_g WHERE kfi_g.keyword_id = ksp_g.keyword_id AND kfi_g.workspace_id = ${wid}))
            UNION ALL
            SELECT wnp_g.first_seen_at AS src_ts FROM workspace_newborn_pins wnp_g WHERE wnp_g.workspace_id = ${wid} AND wnp_g.pin_id = ${cleanPinId} AND wnp_g.stage <> 'discarded'
            UNION ALL
            SELECT ctp_g.added_at AS src_ts FROM campaign_tracked_pins ctp_g WHERE ctp_g.workspace_id = ${wid} AND ctp_g.pin_id = ${cleanPinId} AND ctp_g.is_active = TRUE
            UNION ALL
            SELECT ww_own.created_at AS src_ts FROM workspace_watchlist ww_own WHERE ww_own.workspace_id = ${wid} AND ww_own.entity_type = 'pin' AND ww_own.entity_key = ${cleanPinId} AND (ww_own.is_paused = FALSE OR ww_own.last_swept_at IS NOT NULL)
            UNION ALL
            SELECT wctp_g.enrolled_at AS src_ts FROM workspace_creator_tracked_pins wctp_g WHERE wctp_g.workspace_id = ${wid} AND wctp_g.pin_id = ${cleanPinId} AND wctp_g.is_active = TRUE
            UNION ALL
            SELECT GREATEST(fci_g.added_at, COALESCE(cbp_f.discovered_at, fci_g.added_at)) AS src_ts FROM competitor_board_pins cbp_f
            JOIN folder_competitor_items fci_g ON fci_g.competitor_id = cbp_f.competitor_id AND fci_g.workspace_id = ${wid} AND fci_g.tracking_mode = 'full_sweep' AND fci_g.is_active = TRUE
            WHERE cbp_f.pin_id = ${cleanPinId}
            UNION ALL
            SELECT GREATEST(ww_cg.created_at, COALESCE(cbp_w.discovered_at, ww_cg.created_at)) AS src_ts FROM competitor_board_pins cbp_w
            JOIN competitor_profiles cp_wg ON cp_wg.id = cbp_w.competitor_id
            JOIN workspace_watchlist ww_cg ON ww_cg.workspace_id = ${wid} AND ww_cg.entity_type = 'creator' AND ww_cg.sweep_mode = 'full_sweep' AND ww_cg.is_paused = FALSE AND ww_cg.entity_key = cp_wg.username
            WHERE cbp_w.pin_id = ${cleanPinId}
          ) owned_ts
        ) ws_own ON ws_own.created_at IS NOT NULL
        WHERE cs_u.pin_id = ${cleanPinId} AND (cs_u.last_crawled_at IS NOT NULL OR cs_u.crawl_lease_until > NOW())
      ),
      seed_summary AS (
        SELECT
          COUNT(*)::int AS seed_count,
          COALESCE(BOOL_OR(is_crawled), FALSE) AS has_crawled,
          MAX(last_crawled_at) AS ws_last_crawled_at,
          (ARRAY_AGG(status ORDER BY status_pri ASC, created_at DESC))[1] AS seed_status
        FROM ws_seeds
      ),
      base_outgoing AS MATERIALIZED (
        SELECT
          cgn.seed_pin_id, cgn.candidate_pin_id,
          COALESCE(NULLIF(BTRIM(ump.title), ''), NULLIF(BTRIM(cgn.title), '')) AS title,
          COALESCE(ump.image_url, cgn.image_url) AS image_url,
          COALESCE(ump.dominant_color, cgn.dominant_color) AS dominant_color,
          cgn.aspect_ratio,
          COALESCE(ump.save_count, cgn.saves) AS save_count,
          COALESCE(ump.repin_count, cgn.repins) AS repin_count,
          cgn.save_rate,
          COALESCE(NULLIF(ump.clean_domain, ''), NULLIF(BTRIM(cgn.domain), '')) AS domain,
          COALESCE(NULLIF(BTRIM(ump.destination_url), ''), NULLIF(BTRIM(cgn.destination_url), '')) AS destination_url,
          COALESCE(ump.is_linkless, (COALESCE(NULLIF(BTRIM(cgn.destination_url), ''), NULLIF(BTRIM(cgn.domain), '')) IS NULL)) AS is_linkless,
          COALESCE(ump.is_product, cgn.is_product, FALSE) AS is_product,
          COALESCE(ump.is_video, cgn.is_video, FALSE) AS is_video,
          ump.creation_method,
          COALESCE(ump.creator_username, cgn.creator_username) AS creator_username,
          cgn.creator_name, cgn.ocr_text,
          COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
          CASE
            WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL
              THEN COALESCE(NULLIF(cgn.age_days, 0), GREATEST(0, ROUND(EXTRACT(EPOCH FROM (NOW() - COALESCE(ump.created_at_pinterest, cgn.pin_created_at))) / 86400.0, 1)))
            ELSE cgn.age_days
          END AS age_days,
          cgn.extracted_at,
          (
            EXISTS (SELECT 1 FROM workspace_watchlist ww_t WHERE ww_t.workspace_id = ${wid} AND ww_t.entity_type = 'pin' AND ww_t.entity_key = cgn.candidate_pin_id)
            OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_t WHERE ctp_t.workspace_id = ${wid} AND ctp_t.pin_id = cgn.candidate_pin_id AND ctp_t.is_active = TRUE)
          ) AS is_tracked
        FROM seed_summary ss
        JOIN candidate_graph_nodes cgn
          ON ss.seed_count > 0 AND ss.has_crawled = TRUE AND cgn.seed_pin_id = ${cleanPinId}
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        WHERE (ump.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump')})
      ),
      outgoing_stats AS (
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE pin_created_at >= NOW() - INTERVAL '30 days' OR (pin_created_at IS NULL AND age_days IS NOT NULL AND age_days <= 30))::int AS live_fresh_30d_count,
          COUNT(*) FILTER (WHERE NOT is_linkless AND (COALESCE(destination_url, '') <> '' OR COALESCE(domain, '') <> ''))::int AS linked_count,
          COUNT(*) FILTER (WHERE is_linkless OR (COALESCE(destination_url, '') = '' AND COALESCE(domain, '') = ''))::int AS linkless_count,
          COUNT(DISTINCT LOWER(NULLIF(BTRIM(domain), ''))) FILTER (WHERE NOT is_linkless)::int AS unique_domains_count,
          COUNT(*) FILTER (WHERE is_tracked)::int AS tracked_count,
          MAX(save_count)::bigint AS top_saves
        FROM base_outgoing
      ),
      filtered_outgoing AS (
        SELECT * FROM base_outgoing
        WHERE (${cleanLinkFilter}::text = 'all'
            OR (${cleanLinkFilter}::text = 'linked' AND NOT is_linkless)
            OR (${cleanLinkFilter}::text = 'linkless' AND is_linkless))
          AND (${Boolean(fresh30d)}::boolean = FALSE OR pin_created_at >= NOW() - INTERVAL '30 days' OR (pin_created_at IS NULL AND age_days IS NOT NULL AND age_days <= 30))
          AND (${Boolean(trackedOnly)}::boolean = FALSE OR is_tracked = TRUE)
          AND (${cleanMinAgeDays}::numeric IS NULL OR age_days >= ${cleanMinAgeDays}::numeric)
          AND (${cleanMaxAgeDays}::numeric IS NULL OR age_days <= ${cleanMaxAgeDays}::numeric)
          AND (${cleanMinSaves}::bigint IS NULL OR (save_count IS NOT NULL AND save_count >= ${cleanMinSaves}::bigint))
          AND (${cleanMinRepins}::bigint IS NULL OR (repin_count IS NOT NULL AND repin_count >= ${cleanMinRepins}::bigint))
          AND (${likePattern}::text IS NULL
            OR COALESCE(title, '') ILIKE ${likePattern} ESCAPE '\\'
            OR COALESCE(domain, '') ILIKE ${likePattern} ESCAPE '\\'
            OR COALESCE(ocr_text, '') ILIKE ${likePattern} ESCAPE '\\'
            OR COALESCE(creator_username, '') ILIKE ${likePattern} ESCAPE '\\'
            OR candidate_pin_id ILIKE ${likePattern} ESCAPE '\\')
      ),
      ${pagingAndVelocityCtesSql},
      reverse_nodes AS (
        SELECT DISTINCT ON (cgn_r.seed_pin_id)
          cgn_r.seed_pin_id, cgn_r.candidate_pin_id,
          COALESCE(NULLIF(BTRIM(ump_s.title), ''), '') AS seed_title,
          COALESCE(ump_s.image_url, '') AS seed_image_url,
          ump_s.dominant_color AS seed_dominant_color, ump_s.save_count AS seed_save_count,
          ump_s.clean_domain AS seed_domain, COALESCE(ump_s.is_linkless, FALSE) AS seed_is_linkless,
          cgn_r.ocr_text, cgn_r.extracted_at,
          (ump_s.pin_id IS NOT NULL AND (${workspaceOwnsVisiblePinSql(sql, wid, 'ump_s')})) AS has_dossier
        FROM candidate_graph_nodes cgn_r
        LEFT JOIN universal_master_pins ump_s ON ump_s.pin_id = cgn_r.seed_pin_id
        WHERE cgn_r.candidate_pin_id = ${cleanPinId} AND cgn_r.seed_pin_id <> ${cleanPinId}
          AND (ump_s.pin_id IS NULL OR ${liveMasterPinPredicateSql(sql, 'ump_s')})
          AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn_r.seed_pin_id')}
        ORDER BY cgn_r.seed_pin_id, cgn_r.extracted_at DESC NULLS LAST
        LIMIT 20
      ),
      cluster_meta AS (
        SELECT cs.last_crawled_at AS cluster_last_crawled_at
        FROM seed_summary ss
        JOIN cluster_seeds cs ON ss.seed_count > 0 AND ss.has_crawled = TRUE AND cs.pin_id = ${cleanPinId}
        LIMIT 1
      ),
      candidate_fallback AS (
        SELECT
          cgn_fb.candidate_pin_id, cgn_fb.seed_pin_id, cgn_fb.title, cgn_fb.image_url,
          cgn_fb.dominant_color, cgn_fb.saves, cgn_fb.repins, cgn_fb.daily_velocity,
          cgn_fb.domain, cgn_fb.destination_url, cgn_fb.is_product, cgn_fb.is_video,
          cgn_fb.creator_username, cgn_fb.creator_name, cgn_fb.pin_created_at,
          cgn_fb.ocr_text, cgn_fb.extracted_at
        FROM candidate_graph_nodes cgn_fb
        WHERE ${Boolean(includeCandidateFallback)}::boolean = TRUE
          AND NOT EXISTS (SELECT 1 FROM public.universal_master_pins ump_chk WHERE ump_chk.pin_id = ${cleanPinId})
          AND cgn_fb.candidate_pin_id = ${cleanPinId}
          AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn_fb.seed_pin_id')}
        ORDER BY cgn_fb.saves DESC NULLS LAST, cgn_fb.extracted_at DESC NULLS LAST
        LIMIT 1
      )
      SELECT
        ss.seed_count, ss.has_crawled, ss.ws_last_crawled_at, ss.seed_status,
        (SELECT cluster_last_crawled_at FROM cluster_meta LIMIT 1) AS cluster_last_crawled_at,
        COALESCE((SELECT live_fresh_30d_count FROM outgoing_stats LIMIT 1), 0)::int AS live_fresh_30d_count,
        COALESCE((SELECT total_count FROM outgoing_stats LIMIT 1), 0)::int AS total_related_pins,
        COALESCE((SELECT COUNT(*)::int FROM filtered_outgoing), 0)::int AS filtered_total,
        (SELECT linked_count FROM outgoing_stats LIMIT 1) AS linked_count,
        (SELECT linkless_count FROM outgoing_stats LIMIT 1) AS linkless_count,
        (SELECT unique_domains_count FROM outgoing_stats LIMIT 1) AS unique_domains_count,
        (SELECT tracked_count FROM outgoing_stats LIMIT 1) AS tracked_count,
        (SELECT top_saves FROM outgoing_stats LIMIT 1) AS top_saves,
        ${topVelExprSql} AS top_velocity,
        COALESCE((SELECT jsonb_agg(to_jsonb(on_row) ORDER BY on_row.sort_ord ASC) FROM outgoing_nodes on_row), '[]'::jsonb) AS nodes_json,
        COALESCE((SELECT jsonb_agg(to_jsonb(rn_row) ORDER BY rn_row.extracted_at DESC NULLS LAST, rn_row.seed_pin_id ASC) FROM reverse_nodes rn_row), '[]'::jsonb) AS reverse_edges_json,
        (SELECT to_jsonb(cf) FROM candidate_fallback cf LIMIT 1) AS candidate_fallback_json
      FROM seed_summary ss;
    `;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    if (typeof captureDbErr === 'function') {
      captureDbErr(err);
      return emptyPayload;
    }
    throw err;
  }

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  if (!row) return emptyPayload;

  const seedCount = Number(row.seed_count || 0);
  const reverseEdges = parseJsonArray(row.reverse_edges_json).map(formatReverseEdgeRow);
  const candidateFallbackRow = includeCandidateFallback ? parseJsonObject(row.candidate_fallback_json) : null;
  if (seedCount <= 0) {
    return includeCandidateFallback
      ? { ...emptyPayload, reverse_edges: reverseEdges, candidateFallbackRow }
      : { ...emptyPayload, reverse_edges: reverseEdges };
  }

  const nodes = parseJsonArray(row.nodes_json).map(formatRelatedPinRow);
  const total = Math.max(Number(row.total_related_pins || 0), nodes.length);
  const filteredTotal = row.filtered_total !== undefined && row.filtered_total !== null
    ? Math.max(Number(row.filtered_total || 0), nodes.length)
    : total;
  const lastCrawledAt = toIsoOrNull(row.ws_last_crawled_at || row.cluster_last_crawled_at);
  const seedStatus = row.seed_status || (total > 0 || lastCrawledAt ? 'crawled' : 'not_seeded');
  const hasLiveFresh = row.live_fresh_30d_count !== undefined && row.live_fresh_30d_count !== null;
  const liveFresh30dCount = hasLiveFresh
    ? Math.max(0, Number(row.live_fresh_30d_count) || 0)
    : nodes.filter((n) => n.age_days !== null && n.age_days <= 30).length;

  const payload = {
    seed_status: seedStatus,
    last_crawled_at: lastCrawledAt,
    total_related_pins: total,
    filtered_total: filteredTotal,
    fresh_30d_count: liveFresh30dCount,
    sort: cleanSort,
    dir: cleanDir,
    launch_url: '/api/related-pins/extract',
    summary: computeSummaryFromNodes(nodes, total, liveFresh30dCount, row),
    arbitrage_summary: null,
    nodes,
    reverse_edges: reverseEdges
  };
  if (includeCandidateFallback) payload.candidateFallbackRow = candidateFallbackRow;
  return payload;
}
