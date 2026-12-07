/**
 * src/modules/pins/dossier-related.mjs
 *
 * Unified Pin Dossier `related_pins` & `GET /api/pins/:pin_id/related-pins` Service (`< 240 LOC`).
 *
 * Single-CTE fail-closed loader reading persisted `candidate_graph_nodes` (via `idx_cgn_seed_extracted`
 * for outgoing `nodes[]` + `COUNT(*) OVER()`, and `idx_cgn_candidate_pin` for caller-owned seed
 * `reverse_edges[]` capped at 20), joined with `universal_master_pins`, `cluster_seeds`,
 * `campaign_pin_graph_seeds`, `competitor_seed_pins`, and latest `cluster_arbitrage_metrics`.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';

function toNullableNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function toIsoOrNull(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function parseJsonObject(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function formatRelatedPinRow(row) {
  return {
    pin_id: String(row.candidate_pin_id || ''),
    seed_pin_id: String(row.seed_pin_id || ''),
    title: row.title ? decodeHtmlEntities(String(row.title)) : '',
    image_url: row.image_url ? (sanitizeHttpUrl(String(row.image_url)) || '') : '',
    dominant_color: row.dominant_color || '#888888',
    aspect_ratio: toNullableNum(row.aspect_ratio),
    save_count: toNullableNum(row.save_count),
    repin_count: toNullableNum(row.repin_count),
    save_rate: toNullableNum(row.save_rate),
    daily_save_velocity: toNullableNum(row.daily_save_velocity),
    domain: row.domain || '',
    destination_url: row.destination_url ? (sanitizeHttpUrl(String(row.destination_url)) || '') : '',
    is_linkless: Boolean(row.is_linkless),
    is_product: Boolean(row.is_product),
    is_video: Boolean(row.is_video),
    creator_username: row.creator_username || null,
    creator_name: row.creator_name ? decodeHtmlEntities(String(row.creator_name)) : null,
    ocr_text: row.ocr_text ? decodeHtmlEntities(String(row.ocr_text)) : null,
    created_at_pinterest: toIsoOrNull(row.pin_created_at),
    age_days: toNullableNum(row.age_days),
    provenance_engine: row.provenance_engine || 'P2P_TWO_TOWER',
    sequence_role: row.sequence_role || 'NAVBOOST_CO_VISITOR',
    recgpt_transition_score: toNullableNum(row.recgpt_transition_score) ?? 0,
    individual_prod_score: toNullableNum(row.individual_prod_score) ?? 0,
    extracted_at: toIsoOrNull(row.extracted_at),
    in_newborn_inbox: Boolean(row.in_newborn_inbox),
    newborn_stage: row.newborn_stage || null
  };
}

function formatReverseEdgeRow(row) {
  return {
    seed_pin_id: String(row.seed_pin_id || ''),
    candidate_pin_id: String(row.candidate_pin_id || ''),
    seed_title: row.seed_title ? decodeHtmlEntities(String(row.seed_title)) : '',
    seed_image_url: row.seed_image_url ? (sanitizeHttpUrl(String(row.seed_image_url)) || '') : '',
    seed_dominant_color: row.seed_dominant_color || '#888888',
    seed_save_count: toNullableNum(row.seed_save_count),
    seed_domain: row.seed_is_linkless ? null : (row.seed_domain || null),
    seed_is_linkless: Boolean(row.seed_is_linkless),
    provenance_engine: row.provenance_engine || 'P2P_TWO_TOWER',
    sequence_role: row.sequence_role || 'NAVBOOST_CO_VISITOR',
    recgpt_transition_score: toNullableNum(row.recgpt_transition_score) ?? 0,
    individual_prod_score: toNullableNum(row.individual_prod_score) ?? 0,
    ocr_text: row.ocr_text ? decodeHtmlEntities(String(row.ocr_text)) : null,
    extracted_at: toIsoOrNull(row.extracted_at)
  };
}

export function buildEmptyRelatedPinsContext(cleanPinId) {
  return {
    seed_status: 'not_seeded',
    last_crawled_at: null,
    total_related_pins: 0,
    launch_url: `/api/pins/${cleanPinId}/related-pins/crawl`,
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
  limit = 60,
  offset = 0,
  captureDbErr = null
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const clampedLimit = Math.max(1, Math.min(200, Number(limit) || 60));
  const clampedOffset = Math.max(0, Number(offset) || 0);
  const emptyPayload = buildEmptyRelatedPinsContext(cleanPinId);

  if (!sql || typeof sql !== 'function' || !cleanPinId) return emptyPayload;

  let rows;
  try {
    rows = await sql`
      WITH ws_seeds AS (
        SELECT
          cpgs.created_at,
          NULL::timestamptz AS csp_created_at,
          (cpgs.status = 'crawled') AS is_crawled,
          CASE WHEN cpgs.status = 'crawled' THEN cpgs.last_crawled_at ELSE NULL END AS last_crawled_at,
          cpgs.status,
          CASE cpgs.status WHEN 'queued' THEN 0 WHEN 'crawled' THEN 1 ELSE 2 END AS status_pri
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${cleanPinId}
        UNION ALL
        SELECT
          csp.created_at,
          csp.created_at AS csp_created_at,
          (csp.last_crawled_at IS NOT NULL) AS is_crawled,
          csp.last_crawled_at,
          CASE WHEN csp.last_crawled_at IS NOT NULL THEN 'crawled' ELSE 'queued' END AS status,
          CASE WHEN csp.last_crawled_at IS NOT NULL THEN 1 ELSE 0 END AS status_pri
        FROM competitor_seed_pins csp
        WHERE csp.workspace_id = ${wid} AND csp.pin_id = ${cleanPinId}
      ),
      seed_summary AS (
        SELECT
          COUNT(*)::int AS seed_count,
          MIN(CASE WHEN is_crawled = TRUE OR csp_created_at IS NOT NULL THEN created_at ELSE NULL END) AS min_created_at,
          MIN(csp_created_at) AS min_csp_created_at,
          COALESCE(BOOL_OR(is_crawled), FALSE) AS has_crawled,
          MAX(last_crawled_at) AS ws_last_crawled_at,
          (ARRAY_AGG(status ORDER BY status_pri ASC, created_at DESC))[1] AS seed_status
        FROM ws_seeds
      ),
      outgoing_nodes AS (
        SELECT
          cgn.seed_pin_id,
          cgn.candidate_pin_id,
          COALESCE(ump.title, cgn.title) AS title,
          COALESCE(ump.image_url, cgn.image_url) AS image_url,
          COALESCE(ump.dominant_color, cgn.dominant_color) AS dominant_color,
          cgn.aspect_ratio,
          COALESCE(ump.save_count, cgn.saves) AS save_count,
          COALESCE(ump.repin_count, cgn.repins) AS repin_count,
          cgn.save_rate,
          CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN ump.daily_save_velocity ELSE NULL END AS daily_save_velocity,
          COALESCE(ump.clean_domain, cgn.domain) AS domain,
          COALESCE(ump.destination_url, cgn.destination_url) AS destination_url,
          COALESCE(ump.is_linkless, (COALESCE(cgn.destination_url, '') = '')) AS is_linkless,
          COALESCE(ump.is_product, cgn.is_product, FALSE) AS is_product,
          COALESCE(ump.is_video, cgn.is_video, FALSE) AS is_video,
          COALESCE(ump.creator_username, cgn.creator_username) AS creator_username,
          cgn.creator_name,
          cgn.ocr_text,
          COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
          CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
          cgn.provenance_engine,
          cgn.sequence_role,
          cgn.recgpt_transition_score,
          cgn.individual_prod_score,
          cgn.extracted_at,
          (wnp.pin_id IS NOT NULL) AS in_newborn_inbox,
          wnp.stage AS newborn_stage,
          COUNT(*) OVER()::int AS total_count
        FROM seed_summary ss
        JOIN candidate_graph_nodes cgn
          ON ss.seed_count > 0
         AND cgn.seed_pin_id = ${cleanPinId}
         AND (ss.has_crawled = TRUE OR (ss.min_csp_created_at IS NOT NULL AND cgn.extracted_at >= ss.min_csp_created_at))
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
        LEFT JOIN workspace_newborn_pins wnp
          ON wnp.workspace_id = ${wid}
         AND wnp.pin_id = cgn.candidate_pin_id
        LEFT JOIN LATERAL (
          SELECT (COUNT(DISTINCT pdm.recorded_date) >= 2) AS has_ws_vel
          FROM pins_daily_metrics pdm
          WHERE pdm.pin_id = cgn.candidate_pin_id
            AND pdm.recorded_date >= (
              GREATEST(
                COALESCE(ss.min_created_at, cgn.extracted_at, NOW()),
                COALESCE(cgn.extracted_at, ss.min_created_at, NOW())
              ) AT TIME ZONE 'UTC'
            )::date
        ) ws_pdm ON TRUE
        ORDER BY cgn.extracted_at DESC NULLS LAST, COALESCE(ump.save_count, cgn.saves) DESC NULLS LAST, cgn.candidate_pin_id ASC
        LIMIT ${clampedLimit} OFFSET ${clampedOffset}
      ),
      ws_owned_rev_seeds AS (
        SELECT cpgs.seed_pin_id AS pin_id, NULL::timestamptz AS csp_created_at, TRUE AS is_crawled
        FROM campaign_pin_graph_seeds cpgs
        WHERE cpgs.workspace_id = ${wid}
          AND cpgs.status = 'crawled'
        UNION ALL
        SELECT csp.pin_id, csp.created_at AS csp_created_at, (csp.last_crawled_at IS NOT NULL) AS is_crawled
        FROM competitor_seed_pins csp
        WHERE csp.workspace_id = ${wid}
      ),
      reverse_nodes AS (
        SELECT DISTINCT ON (cgn_r.seed_pin_id)
          cgn_r.seed_pin_id,
          cgn_r.candidate_pin_id,
          COALESCE(ump_s.title, '') AS seed_title,
          COALESCE(ump_s.image_url, '') AS seed_image_url,
          ump_s.dominant_color AS seed_dominant_color,
          ump_s.save_count AS seed_save_count,
          ump_s.clean_domain AS seed_domain,
          COALESCE(ump_s.is_linkless, FALSE) AS seed_is_linkless,
          cgn_r.provenance_engine,
          cgn_r.sequence_role,
          cgn_r.recgpt_transition_score,
          cgn_r.individual_prod_score,
          cgn_r.ocr_text,
          cgn_r.extracted_at
        FROM candidate_graph_nodes cgn_r
        JOIN ws_owned_rev_seeds wrs
          ON wrs.pin_id = cgn_r.seed_pin_id
         AND (wrs.is_crawled = TRUE OR (wrs.csp_created_at IS NOT NULL AND cgn_r.extracted_at >= wrs.csp_created_at))
        LEFT JOIN universal_master_pins ump_s ON ump_s.pin_id = cgn_r.seed_pin_id
        WHERE cgn_r.candidate_pin_id = ${cleanPinId}
          AND cgn_r.seed_pin_id <> ${cleanPinId}
        ORDER BY cgn_r.seed_pin_id, cgn_r.extracted_at DESC NULLS LAST
        LIMIT 20
      ),
      cluster_meta AS (
        SELECT cs.last_crawled_at AS cluster_last_crawled_at
        FROM seed_summary ss
        JOIN cluster_seeds cs
          ON ss.seed_count > 0
         AND cs.pin_id = ${cleanPinId}
         AND (ss.has_crawled = TRUE OR (ss.min_csp_created_at IS NOT NULL AND cs.last_crawled_at >= ss.min_csp_created_at))
        LIMIT 1
      ),
      arb_meta AS (
        SELECT
          cam.total_candidates, cam.recgpt_count, cam.navboost_count, cam.randomwalk_count,
          cam.two_tower_count, cam.fresh_candidate_count, cam.product_count,
          cam.commercial_gap_ratio, cam.winning_color_centroids, cam.high_save_tokens, cam.analyzed_at
        FROM seed_summary ss
        JOIN cluster_arbitrage_metrics cam
          ON ss.seed_count > 0
         AND cam.seed_pin_id = ${cleanPinId}
         AND (ss.has_crawled = TRUE OR (ss.min_csp_created_at IS NOT NULL AND cam.analyzed_at >= ss.min_csp_created_at))
        ORDER BY cam.analyzed_at DESC
        LIMIT 1
      )
      SELECT
        ss.seed_count,
        ss.has_crawled,
        ss.ws_last_crawled_at,
        ss.seed_status,
        (SELECT cluster_last_crawled_at FROM cluster_meta LIMIT 1) AS cluster_last_crawled_at,
        COALESCE(
          (SELECT MAX(total_count) FROM outgoing_nodes),
          CASE
            WHEN ${clampedOffset} > 0 AND ss.seed_count > 0 THEN (
              SELECT COUNT(*)::int
              FROM candidate_graph_nodes cgn_c
              WHERE cgn_c.seed_pin_id = ${cleanPinId}
                AND (ss.has_crawled = TRUE OR (ss.min_csp_created_at IS NOT NULL AND cgn_c.extracted_at >= ss.min_csp_created_at))
            )
            ELSE 0
          END
        )::int AS total_related_pins,
        COALESCE(
          (SELECT jsonb_agg(to_jsonb(on_row) ORDER BY on_row.extracted_at DESC NULLS LAST, on_row.save_count DESC NULLS LAST, on_row.candidate_pin_id ASC) FROM outgoing_nodes on_row),
          '[]'::jsonb
        ) AS nodes_json,
        COALESCE(
          (SELECT jsonb_agg(to_jsonb(rn_row) ORDER BY rn_row.extracted_at DESC NULLS LAST, rn_row.seed_pin_id ASC) FROM reverse_nodes rn_row),
          '[]'::jsonb
        ) AS reverse_edges_json,
        (SELECT to_jsonb(am) FROM arb_meta am LIMIT 1) AS arbitrage_json
      FROM seed_summary ss;
    `;
  } catch (err) {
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
  if (seedCount <= 0) {
    return {
      ...emptyPayload,
      reverse_edges: reverseEdges
    };
  }

  const nodes = parseJsonArray(row.nodes_json).map(formatRelatedPinRow);
  const total = Math.max(Number(row.total_related_pins || 0), nodes.length);
  const lastCrawledAt = toIsoOrNull(row.ws_last_crawled_at || row.cluster_last_crawled_at);
  const seedStatus = row.seed_status || (total > 0 || lastCrawledAt ? 'crawled' : 'not_seeded');
  const metrics = parseJsonObject(row.arbitrage_json);

  return {
    seed_status: seedStatus,
    last_crawled_at: lastCrawledAt,
    total_related_pins: total,
    launch_url: `/api/pins/${cleanPinId}/related-pins/crawl`,
    arbitrage_summary: metrics ? {
      total_candidates: Number(metrics.total_candidates || 0),
      recgpt_count: Number(metrics.recgpt_count || 0),
      navboost_count: Number(metrics.navboost_count || 0),
      randomwalk_count: Number(metrics.randomwalk_count || 0),
      two_tower_count: Number(metrics.two_tower_count || 0),
      fresh_candidate_count: Number(metrics.fresh_candidate_count || 0),
      product_count: Number(metrics.product_count || 0),
      commercial_gap_ratio: toNullableNum(metrics.commercial_gap_ratio),
      winning_color_centroids: Array.isArray(metrics.winning_color_centroids) ? metrics.winning_color_centroids : [],
      high_save_tokens: Array.isArray(metrics.high_save_tokens) ? metrics.high_save_tokens : [],
      analyzed_at: toIsoOrNull(metrics.analyzed_at)
    } : null,
    nodes,
    reverse_edges: reverseEdges
  };
}
