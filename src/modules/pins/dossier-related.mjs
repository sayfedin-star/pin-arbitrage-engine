/**
 * src/modules/pins/dossier-related.mjs
 *
 * Pin Dossier Pillar 3 (`pillar_3_related_pins_context`) & `GET /api/pins/:pin_id/related-pins`
 * Service (`< 180 LOC`).
 *
 * Reads persisted `candidate_graph_nodes` (via `idx_cgn_seed_extracted`) joined with
 * `universal_master_pins`, `cluster_seeds`, `campaign_pin_graph_seeds`, and latest
 * `cluster_arbitrage_metrics` without firing live Pinterest requests.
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

export function buildEmptyRelatedPinsContext(cleanPinId) {
  return {
    seed_pin_id: cleanPinId,
    seed_status: 'not_seeded',
    last_crawled_at: null,
    total_related_pins: 0,
    arbitrage_summary: null,
    related_pins: [],
    radar_url: `/api/keywords/visual-search?pin_id=${cleanPinId}`,
    related_pins_url: `/api/pins/${cleanPinId}/related-pins`,
    launch_url: `/api/pins/${cleanPinId}/related-pins/crawl`
  };
}

/**
 * Loads populated Related Pins Graph context for a seed pin (`pillar_3_related_pins_context`
 * and `GET /api/pins/:pin_id/related-pins`).
 */
export async function loadPinRelatedPinsContext(sql, pinId, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  limit = 60,
  offset = 0
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const clampedLimit = Math.max(1, Math.min(200, Number(limit) || 60));
  const clampedOffset = Math.max(0, Number(offset) || 0);

  const emptyPayload = buildEmptyRelatedPinsContext(cleanPinId);

  if (!sql || typeof sql !== 'function' || !cleanPinId) return emptyPayload;

  const [wsSeedRow] = await sql`
    WITH ws_seeds AS (
      SELECT
        cpgs.created_at,
        (cpgs.status = 'crawled' OR cpgs.last_crawled_at IS NOT NULL) AS is_crawled,
        cpgs.last_crawled_at,
        cpgs.status,
        CASE cpgs.status WHEN 'queued' THEN 0 WHEN 'crawled' THEN 1 ELSE 2 END AS status_pri
      FROM campaign_pin_graph_seeds cpgs
      WHERE cpgs.workspace_id = ${wid} AND cpgs.seed_pin_id = ${cleanPinId}
      UNION ALL
      SELECT
        csp.created_at,
        (csp.last_crawled_at IS NOT NULL) AS is_crawled,
        csp.last_crawled_at,
        CASE WHEN csp.last_crawled_at IS NOT NULL THEN 'crawled' ELSE 'queued' END AS status,
        CASE WHEN csp.last_crawled_at IS NOT NULL THEN 1 ELSE 0 END AS status_pri
      FROM competitor_seed_pins csp
      WHERE csp.workspace_id = ${wid} AND csp.pin_id = ${cleanPinId}
    )
    SELECT
      COUNT(*)::int AS seed_count,
      MIN(created_at) AS min_created_at,
      BOOL_OR(is_crawled) AS has_crawled,
      MAX(last_crawled_at) AS ws_last_crawled_at,
      (ARRAY_AGG(status ORDER BY status_pri ASC, created_at DESC))[1] AS seed_status
    FROM ws_seeds;
  `.catch(() => []);

  const seedCount = Number(wsSeedRow?.seed_count || 0);
  if (seedCount <= 0) {
    return { ...emptyPayload, limit: clampedLimit, offset: clampedOffset };
  }

  const wsMinCreatedAt = wsSeedRow.min_created_at || null;
  const wsHasCrawled = Boolean(wsSeedRow.has_crawled);

  const [edgeRows, countRows, seedMetaRows, metricsRows] = await Promise.all([
    sql`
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
        COALESCE(ump.created_at_pinterest, cgn.pin_created_at) AS pin_created_at,
        CASE WHEN COALESCE(ump.created_at_pinterest, cgn.pin_created_at) IS NOT NULL THEN cgn.age_days ELSE NULL END AS age_days,
        cgn.provenance_engine,
        cgn.sequence_role,
        cgn.recgpt_transition_score,
        cgn.individual_prod_score,
        cgn.extracted_at,
        (wnp.pin_id IS NOT NULL) AS in_newborn_inbox,
        wnp.stage AS newborn_stage
      FROM candidate_graph_nodes cgn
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
              COALESCE(${wsMinCreatedAt}::timestamptz, cgn.extracted_at, NOW()),
              COALESCE(cgn.extracted_at, ${wsMinCreatedAt}::timestamptz, NOW())
            ) AT TIME ZONE 'UTC'
          )::date
      ) ws_pdm ON TRUE
      WHERE cgn.seed_pin_id = ${cleanPinId}
        AND (${wsHasCrawled}::boolean = TRUE OR (${wsMinCreatedAt}::timestamptz IS NOT NULL AND cgn.extracted_at >= ${wsMinCreatedAt}::timestamptz))
      ORDER BY cgn.extracted_at DESC NULLS LAST, COALESCE(ump.save_count, cgn.saves) DESC NULLS LAST, cgn.candidate_pin_id ASC
      LIMIT ${clampedLimit} OFFSET ${clampedOffset};
    `.catch(() => []),
    sql`
      SELECT COUNT(*)::int AS total
      FROM candidate_graph_nodes cgn
      WHERE cgn.seed_pin_id = ${cleanPinId}
        AND (${wsHasCrawled}::boolean = TRUE OR (${wsMinCreatedAt}::timestamptz IS NOT NULL AND cgn.extracted_at >= ${wsMinCreatedAt}::timestamptz));
    `.catch(() => [{ total: 0 }]),
    sql`
      SELECT cs.last_crawled_at AS cluster_last_crawled_at
      FROM cluster_seeds cs
      WHERE cs.pin_id = ${cleanPinId}
        AND (${wsHasCrawled}::boolean = TRUE OR (${wsMinCreatedAt}::timestamptz IS NOT NULL AND cs.last_crawled_at >= ${wsMinCreatedAt}::timestamptz))
      LIMIT 1;
    `.catch(() => []),
    sql`
      SELECT
        total_candidates, recgpt_count, navboost_count, randomwalk_count,
        two_tower_count, fresh_candidate_count, product_count,
        commercial_gap_ratio, winning_color_centroids, high_save_tokens, analyzed_at
      FROM cluster_arbitrage_metrics
      WHERE seed_pin_id = ${cleanPinId}
        AND (${wsHasCrawled}::boolean = TRUE OR (${wsMinCreatedAt}::timestamptz IS NOT NULL AND analyzed_at >= ${wsMinCreatedAt}::timestamptz))
      ORDER BY analyzed_at DESC
      LIMIT 1;
    `.catch(() => [])
  ]);

  const total = Number(countRows?.[0]?.total || 0);
  const seedMeta = seedMetaRows?.[0] || {};
  const lastCrawledAt = toIsoOrNull(wsSeedRow.ws_last_crawled_at || seedMeta.cluster_last_crawled_at);
  let seedStatus = wsSeedRow.seed_status || null;
  if (!seedStatus) {
    seedStatus = total > 0 || lastCrawledAt ? 'crawled' : 'not_seeded';
  }
  const metrics = metricsRows?.[0] || null;

  return {
    ...emptyPayload,
    seed_status: seedStatus,
    last_crawled_at: lastCrawledAt,
    total_related_pins: total,
    limit: clampedLimit,
    offset: clampedOffset,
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
    related_pins: (edgeRows || []).map(formatRelatedPinRow)
  };
}
