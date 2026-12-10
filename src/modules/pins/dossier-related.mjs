/**
 * src/modules/pins/dossier-related.mjs
 *
 * Unified Pin Dossier `related_pins` & `GET /api/pins/:pin_id/related-pins` Service (`< 430 LOC`).
 * Single-CTE fail-closed loader with unified workspace graph-seed ownership, clean V6 summary,
 * verified 24h / daily save pace velocity, and title/OCR deduplication.
 */

import { parseJsonArray } from '../../utils.mjs';
import { toNullableNumber as toNullableNum } from '../../lib/validators.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence.mjs';
import { isAiVisionCaptionTitle } from '../../domain/pin-title-engine.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsCrawledGraphSeedSql } from '../workspaces/seed-ownership-sql.mjs';

function toIsoOrNull(val) {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeComparableText(val) {
  return String(val || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function cleanDistinctOcrText(rawOcr, title) {
  if (!rawOcr) return null;
  const decoded = decodeHtmlEntities(String(rawOcr)).trim();
  if (!decoded || isAiVisionCaptionTitle(decoded)) return null;
  const normTitle = normalizeComparableText(title);
  if (normTitle && normalizeComparableText(decoded) === normTitle) return null;
  return decoded;
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function formatRelatedPinRow(row) {
  const candidatePinId = String(row.candidate_pin_id || row.pin_id || '');
  const title = row.title ? decodeHtmlEntities(String(row.title)) : '';
  const destUrl = row.destination_url ? (sanitizeDestinationUrl(String(row.destination_url)) || '') : '';
  const cleanDomain = normalizeCleanDomain(row.clean_domain || row.domain || '', {
    strictFqdn: true,
    excludeInternal: true,
    fallbackUrl: destUrl
  }) || null;
  const isLinkless = row.is_linkless === true || (!destUrl && !cleanDomain);
  const saveCount = toNullableNum(row.save_count);
  const pinCreatedAt = toIsoOrNull(row.pin_created_at ?? row.created_at_pinterest);
  const rawAgeDays = toNullableNum(row.age_days);
  const ageDays = rawAgeDays !== null
    ? rawAgeDays
    : (pinCreatedAt ? Math.max(0, round1((Date.now() - Date.parse(pinCreatedAt)) / 86_400_000)) : null);

  const rawVerifiedVel = toNullableNum(row.daily_save_velocity);
  let dailySaveVelocity = null;
  let velocitySource = null;
  if (row.has_ws_vel === true && rawVerifiedVel !== null) {
    dailySaveVelocity = round1(rawVerifiedVel);
    velocitySource = 'verified_24h';
  } else if (row.has_ws_vel === undefined && rawVerifiedVel !== null) {
    dailySaveVelocity = round1(rawVerifiedVel);
    velocitySource = row.velocity_source || 'verified_24h';
  } else if (saveCount !== null && saveCount > 0 && (pinCreatedAt !== null || rawAgeDays !== null)) {
    const effAge = ageDays !== null ? Math.max(1, ageDays) : 1;
    dailySaveVelocity = round1(saveCount / effAge);
    velocitySource = 'daily_pace';
  }

  const trackedCampaigns = parseJsonArray(row.tracked_campaigns)
    .filter((c) => c && Number.isInteger(Number(c.folder_id)) && Number(c.folder_id) > 0)
    .map((c) => ({
      folder_id: Number(c.folder_id),
      name: decodeHtmlEntities(String(c.name || c.folder_name || `Campaign #${c.folder_id}`)).trim()
    }));
  const isWatchlisted = Boolean(row.is_watchlisted);
  const isTracked = Boolean(isWatchlisted || trackedCampaigns.length > 0 || row.is_tracked || row.in_campaign_tracked);

  return {
    candidate_pin_id: candidatePinId,
    pin_id: candidatePinId,
    seed_pin_id: String(row.seed_pin_id || ''),
    title,
    ocr_text: cleanDistinctOcrText(row.ocr_text, title),
    image_url: row.image_url ? (sanitizeHttpUrl(String(row.image_url)) || '') : '',
    dominant_color: row.dominant_color || '#888888',
    aspect_ratio: toNullableNum(row.aspect_ratio),
    save_count: saveCount,
    repin_count: toNullableNum(row.repin_count),
    save_rate: toNullableNum(row.save_rate),
    daily_save_velocity: dailySaveVelocity,
    velocity_source: velocitySource,
    domain: isLinkless ? '' : (cleanDomain || ''),
    clean_domain: isLinkless ? null : cleanDomain,
    destination_url: destUrl,
    is_linkless: isLinkless,
    is_product: Boolean(row.is_product),
    is_video: Boolean(row.is_video),
    creation_method: row.creation_method || null,
    creator_username: row.creator_username || null,
    creator_name: row.creator_name ? decodeHtmlEntities(String(row.creator_name)) : null,
    pin_created_at: pinCreatedAt,
    created_at_pinterest: pinCreatedAt,
    age_days: ageDays,
    extracted_at: toIsoOrNull(row.extracted_at),
    in_newborn_inbox: Boolean(row.in_newborn_inbox),
    newborn_stage: row.newborn_stage || null,
    has_dossier: Boolean(row.has_dossier),
    is_watchlisted: isWatchlisted,
    is_tracked: isTracked,
    tracked_campaigns: trackedCampaigns
  };
}

function formatReverseEdgeRow(row) {
  const seedTitle = row.seed_title ? decodeHtmlEntities(String(row.seed_title)) : '';
  return {
    seed_pin_id: String(row.seed_pin_id || ''),
    candidate_pin_id: String(row.candidate_pin_id || ''),
    seed_title: seedTitle,
    seed_image_url: row.seed_image_url ? (sanitizeHttpUrl(String(row.seed_image_url)) || '') : '',
    seed_dominant_color: row.seed_dominant_color || '#888888',
    seed_save_count: toNullableNum(row.seed_save_count),
    seed_domain: row.seed_is_linkless ? null : (row.seed_domain || null),
    seed_is_linkless: Boolean(row.seed_is_linkless),
    ocr_text: cleanDistinctOcrText(row.ocr_text, seedTitle),
    extracted_at: toIsoOrNull(row.extracted_at),
    has_dossier: Boolean(row.has_dossier)
  };
}

function buildEmptyRelatedSummary() {
  return {
    total_extracted: 0,
    fresh_30d_count: 0,
    linked_count: 0,
    linkless_count: 0,
    unique_domains_count: 0,
    tracked_count: 0,
    top_saves: 0,
    top_velocity: 0
  };
}

function computeSummaryFromNodes(nodes, total, liveFresh30dCount, dbStats = null) {
  let linkedCount = 0;
  let linklessCount = 0;
  let trackedCount = 0;
  let topSaves = 0;
  let topVelocity = 0;
  const domainSet = new Set();

  for (const n of nodes) {
    if (n.is_linkless) linklessCount += 1;
    else linkedCount += 1;
    if (!n.is_linkless && n.clean_domain) domainSet.add(n.clean_domain.toLowerCase());
    if (n.is_tracked) trackedCount += 1;
    if (n.save_count !== null && n.save_count > topSaves) topSaves = n.save_count;
    if (n.daily_save_velocity !== null && n.daily_save_velocity > topVelocity) topVelocity = n.daily_save_velocity;
  }

  const hasDbStats = dbStats && dbStats.linked_count !== undefined && dbStats.linked_count !== null;
  return {
    total_extracted: total,
    fresh_30d_count: liveFresh30dCount,
    linked_count: hasDbStats ? Math.max(0, Number(dbStats.linked_count) || 0) : linkedCount,
    linkless_count: hasDbStats ? Math.max(0, Number(dbStats.linkless_count) || 0) : linklessCount,
    unique_domains_count: hasDbStats ? Math.max(0, Number(dbStats.unique_domains_count) || 0) : domainSet.size,
    tracked_count: hasDbStats ? Math.max(0, Number(dbStats.tracked_count) || 0) : trackedCount,
    top_saves: hasDbStats ? Math.max(topSaves, Number(dbStats.top_saves) || 0) : topSaves,
    top_velocity: round1(hasDbStats ? Math.max(topVelocity, Number(dbStats.top_velocity) || 0) : topVelocity)
  };
}

export function buildEmptyRelatedPinsContext(cleanPinId) {
  return {
    seed_status: 'not_seeded',
    last_crawled_at: null,
    total_related_pins: 0,
    fresh_30d_count: 0,
    launch_url: `/api/pins/${cleanPinId}/related-pins/crawl`,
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
  limit = 60,
  offset = 0,
  captureDbErr = null
} = {}) {
  const cleanPinId = String(pinId || '').trim();
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const clampedLimit = Math.max(1, Math.min(500, Number(limit) || 60));
  const clampedOffset = Math.max(0, Number(offset) || 0);
  const emptyPayload = buildEmptyRelatedPinsContext(cleanPinId);

  if (!sql || typeof sql !== 'function' || !cleanPinId) return emptyPayload;

  let rows;
  try {
    rows = await sql`
      WITH ws_seeds AS (
        SELECT
          cpgs.created_at,
          (cpgs.status = 'crawled') AS is_crawled,
          CASE WHEN cpgs.status = 'crawled' THEN cpgs.last_crawled_at ELSE NULL END AS last_crawled_at,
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
        UNION ALL
        SELECT
          ww.created_at,
          TRUE AS is_crawled,
          ww.last_swept_at AS last_crawled_at,
          'crawled'::text AS status,
          1 AS status_pri
        FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${wid}
          AND ww.entity_type = 'pin'
          AND ww.entity_key = ${cleanPinId}
          AND ww.last_swept_at IS NOT NULL
        UNION ALL
        SELECT
          ws_own.created_at,
          TRUE AS is_crawled,
          cs_u.last_crawled_at,
          'crawled'::text AS status,
          1 AS status_pri
        FROM cluster_seeds cs_u
        JOIN LATERAL (
          SELECT MIN(src_ts) AS created_at
          FROM (
            SELECT ksp_g.first_seen_at AS src_ts
            FROM keyword_serp_positions ksp_g
            WHERE ksp_g.workspace_id = ${wid} AND ksp_g.pin_id = ${cleanPinId}
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_g WHERE kip_g.workspace_id = ${wid} AND kip_g.keyword_id = ksp_g.keyword_id AND kip_g.pin_id = ksp_g.pin_id)
              AND (
                EXISTS (SELECT 1 FROM workspace_keywords wk_g WHERE wk_g.workspace_id = ${wid} AND wk_g.keyword_id = ksp_g.keyword_id)
                OR EXISTS (SELECT 1 FROM keyword_folder_items kfi_g JOIN keyword_folders kf_g ON kf_g.id = kfi_g.folder_id WHERE kfi_g.keyword_id = ksp_g.keyword_id AND kfi_g.workspace_id = ${wid} AND kf_g.workspace_id = ${wid})
              )
            UNION ALL
            SELECT wnp_g.first_seen_at AS src_ts FROM workspace_newborn_pins wnp_g
            WHERE wnp_g.workspace_id = ${wid} AND wnp_g.pin_id = ${cleanPinId} AND wnp_g.stage <> 'discarded'
            UNION ALL
            SELECT ctp_g.added_at AS src_ts FROM campaign_tracked_pins ctp_g
            WHERE ctp_g.workspace_id = ${wid} AND ctp_g.pin_id = ${cleanPinId} AND ctp_g.is_active = TRUE
            UNION ALL
            SELECT ww_own.created_at AS src_ts FROM workspace_watchlist ww_own
            WHERE ww_own.workspace_id = ${wid} AND ww_own.entity_type = 'pin' AND LOWER(ww_own.entity_key) = LOWER(${cleanPinId}) AND ww_own.is_paused = FALSE
            UNION ALL
            SELECT csp_own.created_at AS src_ts FROM competitor_seed_pins csp_own
            WHERE csp_own.workspace_id = ${wid} AND csp_own.pin_id = ${cleanPinId}
          ) owned_ts
        ) ws_own ON ws_own.created_at IS NOT NULL
        WHERE cs_u.pin_id = ${cleanPinId}
          AND cs_u.last_crawled_at IS NOT NULL
      ),
      seed_summary AS (
        SELECT
          COUNT(*)::int AS seed_count,
          MIN(
            CASE
              WHEN is_crawled = TRUE
                THEN GREATEST(created_at, COALESCE(last_crawled_at, created_at))
              ELSE NULL
            END
          ) AS ws_anchor_ts,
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
          cgn.save_rate, ump.daily_save_velocity AS ump_daily_save_velocity,
          COALESCE(NULLIF(BTRIM(ump.clean_domain), ''), NULLIF(BTRIM(cgn.domain), '')) AS domain,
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
          (ump.pin_id IS NOT NULL) AS has_dossier,
          (
            EXISTS (SELECT 1 FROM workspace_watchlist ww_t WHERE ww_t.workspace_id = ${wid} AND ww_t.entity_type = 'pin' AND LOWER(ww_t.entity_key) = LOWER(cgn.candidate_pin_id))
            OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp_t WHERE ctp_t.workspace_id = ${wid} AND ctp_t.pin_id = cgn.candidate_pin_id AND ctp_t.is_active = TRUE)
          ) AS is_tracked
        FROM seed_summary ss
        JOIN candidate_graph_nodes cgn
          ON ss.seed_count > 0 AND ss.has_crawled = TRUE AND cgn.seed_pin_id = ${cleanPinId}
        LEFT JOIN universal_master_pins ump ON ump.pin_id = cgn.candidate_pin_id
      ),
      outgoing_stats AS (
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE pin_created_at >= NOW() - INTERVAL '30 days' OR (pin_created_at IS NULL AND age_days IS NOT NULL AND age_days <= 30))::int AS live_fresh_30d_count,
          COUNT(*) FILTER (WHERE NOT is_linkless AND (COALESCE(destination_url, '') <> '' OR COALESCE(domain, '') <> ''))::int AS linked_count,
          COUNT(*) FILTER (WHERE is_linkless OR (COALESCE(destination_url, '') = '' AND COALESCE(domain, '') = ''))::int AS linkless_count,
          COUNT(DISTINCT LOWER(NULLIF(BTRIM(domain), ''))) FILTER (WHERE NOT is_linkless)::int AS unique_domains_count,
          COUNT(*) FILTER (WHERE is_tracked)::int AS tracked_count,
          COALESCE(MAX(save_count), 0)::bigint AS top_saves,
          COALESCE(MAX(CASE WHEN save_count > 0 AND (pin_created_at IS NOT NULL OR age_days IS NOT NULL) THEN ROUND(save_count::numeric / GREATEST(1.0, COALESCE(NULLIF(age_days, 0), 1.0)), 1) ELSE NULL END), 0)::numeric AS top_velocity
        FROM base_outgoing
      ),
      paged_outgoing AS (
        SELECT * FROM base_outgoing
        ORDER BY extracted_at DESC NULLS LAST, save_count DESC NULLS LAST, candidate_pin_id ASC
        LIMIT ${clampedLimit} OFFSET ${clampedOffset}
      ),
      outgoing_nodes AS (
        SELECT
          cgn.seed_pin_id, cgn.candidate_pin_id, cgn.title, cgn.image_url, cgn.dominant_color,
          cgn.aspect_ratio, cgn.save_count, cgn.repin_count, cgn.save_rate,
          (COALESCE(ws_pdm.has_ws_vel, FALSE) AND cgn.ump_daily_save_velocity IS NOT NULL) AS has_ws_vel,
          CASE WHEN COALESCE(ws_pdm.has_ws_vel, FALSE) THEN cgn.ump_daily_save_velocity ELSE NULL END AS daily_save_velocity,
          cgn.domain, cgn.destination_url, cgn.is_linkless, cgn.is_product, cgn.is_video,
          cgn.creation_method, cgn.creator_username, cgn.creator_name, cgn.ocr_text,
          cgn.pin_created_at, cgn.age_days, cgn.extracted_at,
          (wnp.pin_id IS NOT NULL) AS in_newborn_inbox, wnp.stage AS newborn_stage,
          cgn.has_dossier, (ww_cand.id IS NOT NULL) AS is_watchlisted, cgn.is_tracked,
          COALESCE(tc_agg.tracked_campaigns, '[]'::jsonb) AS tracked_campaigns
        FROM paged_outgoing cgn
        CROSS JOIN seed_summary ss
        LEFT JOIN workspace_newborn_pins wnp ON wnp.workspace_id = ${wid} AND wnp.pin_id = cgn.candidate_pin_id
        LEFT JOIN workspace_watchlist ww_cand ON ww_cand.workspace_id = ${wid} AND ww_cand.entity_type = 'pin' AND LOWER(ww_cand.entity_key) = LOWER(cgn.candidate_pin_id)
        LEFT JOIN LATERAL (
          SELECT COALESCE(
            jsonb_agg(jsonb_build_object('folder_id', kf_tc.id, 'name', kf_tc.name) ORDER BY kf_tc.id ASC),
            '[]'::jsonb
          ) AS tracked_campaigns
          FROM (
            SELECT DISTINCT kf.id, kf.name
            FROM campaign_tracked_pins ctp_tc
            JOIN keyword_folders kf ON kf.id = ctp_tc.folder_id AND kf.workspace_id = ${wid}
            WHERE ctp_tc.workspace_id = ${wid}
              AND ctp_tc.pin_id = cgn.candidate_pin_id
              AND ctp_tc.is_active = TRUE
          ) kf_tc
        ) tc_agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT (COUNT(*) >= 2 AND MAX(pdm.recorded_date) > MIN(pdm.recorded_date)) AS has_ws_vel
          FROM pins_daily_metrics pdm
          WHERE pdm.pin_id = cgn.candidate_pin_id
            AND (GREATEST(COALESCE(ss.ws_anchor_ts, cgn.extracted_at, NOW()), COALESCE(cgn.extracted_at, ss.ws_anchor_ts, NOW())) AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
            AND pdm.recorded_date >= (GREATEST(COALESCE(ss.ws_anchor_ts, cgn.extracted_at, NOW()), COALESCE(cgn.extracted_at, ss.ws_anchor_ts, NOW())) AT TIME ZONE 'UTC')::date
        ) ws_pdm ON TRUE
      ),
      reverse_nodes AS (
        SELECT DISTINCT ON (cgn_r.seed_pin_id)
          cgn_r.seed_pin_id, cgn_r.candidate_pin_id,
          COALESCE(NULLIF(BTRIM(ump_s.title), ''), '') AS seed_title,
          COALESCE(ump_s.image_url, '') AS seed_image_url,
          ump_s.dominant_color AS seed_dominant_color, ump_s.save_count AS seed_save_count,
          ump_s.clean_domain AS seed_domain, COALESCE(ump_s.is_linkless, FALSE) AS seed_is_linkless,
          cgn_r.ocr_text, cgn_r.extracted_at, (ump_s.pin_id IS NOT NULL) AS has_dossier
        FROM candidate_graph_nodes cgn_r
        LEFT JOIN universal_master_pins ump_s ON ump_s.pin_id = cgn_r.seed_pin_id
        WHERE cgn_r.candidate_pin_id = ${cleanPinId} AND cgn_r.seed_pin_id <> ${cleanPinId}
          AND ${workspaceOwnsCrawledGraphSeedSql(sql, wid, 'cgn_r.seed_pin_id')}
        ORDER BY cgn_r.seed_pin_id, cgn_r.extracted_at DESC NULLS LAST
        LIMIT 20
      ),
      cluster_meta AS (
        SELECT cs.last_crawled_at AS cluster_last_crawled_at
        FROM seed_summary ss
        JOIN cluster_seeds cs ON ss.seed_count > 0 AND ss.has_crawled = TRUE AND cs.pin_id = ${cleanPinId}
        LIMIT 1
      )
      SELECT
        ss.seed_count, ss.has_crawled, ss.ws_last_crawled_at, ss.seed_status,
        (SELECT cluster_last_crawled_at FROM cluster_meta LIMIT 1) AS cluster_last_crawled_at,
        COALESCE((SELECT live_fresh_30d_count FROM outgoing_stats LIMIT 1), 0)::int AS live_fresh_30d_count,
        COALESCE((SELECT total_count FROM outgoing_stats LIMIT 1), 0)::int AS total_related_pins,
        (SELECT linked_count FROM outgoing_stats LIMIT 1) AS linked_count,
        (SELECT linkless_count FROM outgoing_stats LIMIT 1) AS linkless_count,
        (SELECT unique_domains_count FROM outgoing_stats LIMIT 1) AS unique_domains_count,
        (SELECT tracked_count FROM outgoing_stats LIMIT 1) AS tracked_count,
        (SELECT top_saves FROM outgoing_stats LIMIT 1) AS top_saves,
        (SELECT top_velocity FROM outgoing_stats LIMIT 1) AS top_velocity,
        COALESCE((SELECT jsonb_agg(to_jsonb(on_row) ORDER BY on_row.extracted_at DESC NULLS LAST, on_row.save_count DESC NULLS LAST, on_row.candidate_pin_id ASC) FROM outgoing_nodes on_row), '[]'::jsonb) AS nodes_json,
        COALESCE((SELECT jsonb_agg(to_jsonb(rn_row) ORDER BY rn_row.extracted_at DESC NULLS LAST, rn_row.seed_pin_id ASC) FROM reverse_nodes rn_row), '[]'::jsonb) AS reverse_edges_json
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
  const hasLiveFresh = row.live_fresh_30d_count !== undefined && row.live_fresh_30d_count !== null;
  const liveFresh30dCount = hasLiveFresh
    ? Math.max(0, Number(row.live_fresh_30d_count) || 0)
    : nodes.filter((n) => n.age_days !== null && n.age_days <= 30).length;

  return {
    seed_status: seedStatus,
    last_crawled_at: lastCrawledAt,
    total_related_pins: total,
    fresh_30d_count: liveFresh30dCount,
    launch_url: `/api/pins/${cleanPinId}/related-pins/crawl`,
    summary: computeSummaryFromNodes(nodes, total, liveFresh30dCount, row),
    arbitrage_summary: null,
    nodes,
    reverse_edges: reverseEdges
  };
}
