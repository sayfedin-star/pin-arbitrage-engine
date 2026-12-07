/**
 * Keyword Folders Crossover Matrix & Title/Tag Synthesis Engine
 * Extracted from src/modules/keywords/folders-service.mjs
 */

import {
  CROSSOVER_TTL_MS,
  crossoverCache,
  folderForceRefreshCooldown,
  buildFolderCacheKey
} from '../../lib/cache-registry.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { formatFolderRow } from './folders-read.mjs';
import { buildFolderCrossoverMatrix } from './folders-crossover-builders.mjs';

/**
 * Deep Algorithmic Crossover Matrix Engine
 * Calculates multi-dimensional overlaps across all keywords in a folder:
 * 1. Multi-Ranking Super-Pins (pins occupying rank positions in >= 2 keywords across Active + Vault)
 * 2. Universal Tag Bridges (CV annotations & tags shared across multiple keywords)
 * 3. Shared Guided Pivots (Search capsules that act as semantic connectors)
 * 4. Creator & Domain Monopoly Index (who owns authority across this niche)
 * 5. Composite 52-Week Seasonality Wave & Optimal Launch Calendar (when trends exist)
 * 6. Fast edge caching (10m TTL) with ?refresh=true bypass, 15s cooldown notice, and inflight coalescing
 */
export async function calculateFolderCrossover(sql, folderId, { refresh = false, workspaceId = null } = {}) {
  const fid = Number(folderId);
  if (!Number.isInteger(fid) || fid <= 0) {
    const err = new Error('Invalid folder ID');
    err.status = 400;
    throw err;
  }

  const parsedWid = parsePositiveWorkspaceId(workspaceId);
  if (parsedWid === null) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }

  const key = buildFolderCacheKey(fid, parsedWid);
  let effectiveRefresh = Boolean(refresh);
  let cooldownServed = false;

  // [INVARIANT: FOLDER-FORCE-REFRESH-COOLDOWN]
  // 15-second per-folder in-memory cooldown on forced ?refresh=true requests
  if (effectiveRefresh && folderForceRefreshCooldown.has(key)) {
    effectiveRefresh = false;
    cooldownServed = true;
  }

  if (!effectiveRefresh) {
    const cached = crossoverCache.get(key);
    if (cached && cached._crossover_schema_v === 7) {
      return cooldownServed ? { ...cached, cooldown_cached: true } : cached;
    }
  }

  if (effectiveRefresh) {
    folderForceRefreshCooldown.set(key, Date.now());
  }

  try {
    return await crossoverCache.getOrFetch(
      key,
      async () => await _executeFolderCrossover(sql, fid, parsedWid),
      {
        ttlMs: CROSSOVER_TTL_MS,
        forceRefresh: effectiveRefresh,
        shouldCache: (val) => Boolean(val && val._crossover_schema_v === 7 && val.degraded !== true)
      }
    );
  } catch (err) {
    if (effectiveRefresh) {
      folderForceRefreshCooldown.delete(key);
    }
    throw err;
  }
}

async function queryAggregatedFolderPins(sql, fid, wid) {
  return await sql`
    WITH folder_positions AS (
      SELECT
        c.pin_id,
        c.keyword_id,
        tk.keyword AS keyword_text,
        CASE
          WHEN c.is_displaced IS TRUE THEN COALESCE(c.last_known_rank, c.last_known_guest_rank, c.rank_position, c.guest_rank_position)
          ELSE COALESCE(c.rank_position, c.guest_rank_position)
        END AS rank_position,
        c.guest_rank_position,
        c.serp_presence,
        COALESCE(c.is_displaced, FALSE) AS is_displaced,
        c.crawled_at,
        c.updated_at AS snapshot_date,
        c.first_seen_at AS pin_first_seen_at,
        i.added_at AS folder_added_at
      FROM keyword_folder_items i
      JOIN tracked_keywords tk ON tk.id = i.keyword_id
      JOIN keyword_serp_positions c ON c.workspace_id = ${wid} AND c.keyword_id = i.keyword_id
      WHERE i.folder_id = ${fid}
        AND i.workspace_id = ${wid}
        AND (
          (c.is_displaced IS FALSE AND (
            (c.rank_position IS NOT NULL AND c.rank_position >= 1)
            OR (c.guest_rank_position IS NOT NULL AND c.guest_rank_position >= 1)
          ))
          OR c.is_displaced IS TRUE
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${wid} AND kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
        )
    ),
    pin_agg AS (
      SELECT
        fp.pin_id,
        BOOL_OR(NOT fp.is_displaced) AS has_active_rank,
        BOOL_OR(fp.is_displaced) AS has_vault_rank,
        MIN(fp.pin_first_seen_at) AS pin_first_seen_at,
        MIN(fp.folder_added_at) AS folder_added_at,
        MAX(fp.crawled_at) AS crawled_at,
        MAX(fp.snapshot_date) AS snapshot_date,
        JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'keyword_id', fp.keyword_id,
            'keyword', fp.keyword_text,
            'rank_position', fp.rank_position,
            'guest_rank_position', fp.guest_rank_position,
            'serp_presence', fp.serp_presence,
            'is_displaced', fp.is_displaced
          )
          ORDER BY fp.is_displaced ASC, fp.rank_position ASC NULLS LAST
        ) AS rankings
      FROM folder_positions fp
      GROUP BY fp.pin_id
    ),
    tracked_agg AS (
      SELECT
        ctp.pin_id,
        ARRAY_AGG(DISTINCT ctp.source_type ORDER BY ctp.source_type) AS tracked_sources,
        BOOL_OR(ctp.source_type = 'newborn') AS is_newborn_tracked,
        MAX(COALESCE(NULLIF(TRIM(ctp.seed_query), ''), NULLIF(TRIM(wnp.seed_query), ''))) FILTER (WHERE ctp.source_type = 'newborn') AS newborn_seed_query,
        NULL::text AS creator_source_ref,
        MAX(NULLIF(TRIM(ctp.source_ref), '')) FILTER (WHERE ctp.source_type = 'related') AS related_source_ref,
        MIN(LEAST(ctp.added_at, wnp.first_seen_at)) AS tracked_added_at
      FROM campaign_tracked_pins ctp
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.pin_id = ctp.pin_id
       AND wnp.workspace_id = ctp.workspace_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
      GROUP BY ctp.pin_id
    ),
    combined_pins AS (
      SELECT
        COALESCE(pa.pin_id, ta.pin_id) AS pin_id,
        COALESCE(pa.has_active_rank, FALSE) AS has_active_rank,
        COALESCE(pa.has_vault_rank, FALSE) AS has_vault_rank,
        LEAST(pa.pin_first_seen_at, ta.tracked_added_at) AS pin_first_seen_at,
        (LEAST(pa.pin_first_seen_at, ta.tracked_added_at) AT TIME ZONE 'UTC')::date AS ws_anchor_date,
        COALESCE(pa.folder_added_at, ta.tracked_added_at) AS folder_added_at,
        COALESCE(pa.crawled_at, ta.tracked_added_at) AS crawled_at,
        COALESCE(pa.snapshot_date, ta.tracked_added_at) AS snapshot_date,
        COALESCE(pa.rankings, '[]'::jsonb) AS rankings,
        (ta.pin_id IS NOT NULL) AS is_tracked_pin,
        COALESCE(ta.tracked_sources, ARRAY[]::text[]) AS tracked_sources,
        COALESCE(ta.is_newborn_tracked, FALSE) AS is_newborn_tracked,
        ta.newborn_seed_query,
        ta.creator_source_ref,
        ta.related_source_ref
      FROM pin_agg pa
      FULL OUTER JOIN tracked_agg ta ON ta.pin_id = pa.pin_id
    )
    SELECT
      cp.pin_id, cp.has_active_rank, cp.has_vault_rank, cp.pin_first_seen_at,
      cp.folder_added_at, cp.crawled_at, cp.snapshot_date, cp.rankings,
      cp.is_tracked_pin, cp.tracked_sources, cp.is_newborn_tracked,
      cp.newborn_seed_query, cp.creator_source_ref, cp.related_source_ref,
      ump.title, COALESCE(ump.clean_domain, '') AS domain, ump.destination_url, ump.image_url,
      ump.creator_username, ump.board_name, ump.dominant_color,
      COALESCE(ump.visual_annotations, '[]'::jsonb) AS visual_annotations,
      ump.creation_method, ump.save_count, ump.repin_count, ump.comment_count,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 THEN ump.daily_save_velocity ELSE NULL END AS daily_save_velocity,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 THEN ump.daily_repin_velocity ELSE NULL END AS daily_repin_velocity,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 THEN ump.delta_saves_24h ELSE NULL END AS delta_saves_24h,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 THEN ump.delta_repins_24h ELSE NULL END AS delta_repins_24h,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 AND COALESCE(ws_pdm.ws_span_days, 0) >= 5 THEN ump.gains_5d ELSE NULL END AS gains_5d,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 AND COALESCE(ws_pdm.ws_span_days, 0) >= 7 THEN ump.gains_7d ELSE NULL END AS gains_7d,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 AND COALESCE(ws_pdm.ws_span_days, 0) >= 10 THEN ump.gains_10d ELSE NULL END AS gains_10d,
      CASE WHEN COALESCE(ws_pdm.ws_days, 0) >= 2 AND COALESCE(ws_pdm.ws_span_days, 0) >= 15 THEN ump.gains_15d ELSE NULL END AS gains_15d,
      ump.created_at_pinterest,
      (ump.metadata->>'aspect_ratio') AS aspect_ratio,
      (ump.metadata->>'format') AS format,
      (ump.metadata->>'seo_title') AS seo_title
    FROM combined_pins cp
    JOIN universal_master_pins ump ON ump.pin_id = cp.pin_id
    LEFT JOIN LATERAL (
      SELECT
        COUNT(DISTINCT pdm.recorded_date)::int AS ws_days,
        COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS ws_span_days
      FROM pins_daily_metrics pdm
      WHERE pdm.pin_id = cp.pin_id
        AND (cp.ws_anchor_date IS NULL OR pdm.recorded_date >= cp.ws_anchor_date)
    ) ws_pdm ON TRUE
    ORDER BY daily_save_velocity DESC NULLS LAST, ump.save_count DESC NULLS LAST;
  `;
}

async function _executeFolderCrossover(sql, fid, wid) {
  // 1. Fetch Folder & Member Keywords (strictly scoped to caller's workspace)
  const [folder] = await sql`
    SELECT * FROM keyword_folders
    WHERE id = ${fid}
      AND workspace_id = ${wid}
    LIMIT 1;
  `;
  if (!folder) {
    const err = new Error('Folder not found');
    err.status = 404;
    throw err;
  }
  const safeFolder = formatFolderRow(folder, wid);

  const folderKeywords = await sql`
    SELECT
      tk.id,
      tk.keyword,
      tk.category,
      COALESCE(i.serp_top_n, kf_kw.serp_top_n, ws_kw.default_serp_top_n, 25)::int AS target_pin_count,
      wk.top_pin_id,
      wk.top_pin_title,
      wk.top_pin_image,
      wk.last_crawled_at,
      COALESCE(wk.metadata, tk.metadata, '{}'::jsonb) AS metadata
    FROM keyword_folder_items i
    JOIN keyword_folders kf_kw ON kf_kw.id = i.folder_id
    LEFT JOIN workspace_settings ws_kw ON ws_kw.workspace_id = kf_kw.workspace_id
    JOIN tracked_keywords tk ON tk.id = i.keyword_id
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
    WHERE i.folder_id = ${fid}
      AND i.workspace_id = ${wid}
    ORDER BY tk.keyword ASC;
  `;

  const totalKeywords = folderKeywords.length;
  const keywordIds = folderKeywords.map(k => k.id);

  let activeTrackedPinsCount = 0;
  if (totalKeywords === 0) {
    const [cntRow] = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM campaign_tracked_pins
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND is_active = TRUE;
    `;
    activeTrackedPinsCount = Number(cntRow?.cnt || 0);
  }

  if (totalKeywords === 0 && activeTrackedPinsCount === 0) {
    return {
      _crossover_schema_v: 7,
      folder: safeFolder,
      summary: {
        total_keywords: 0,
        total_unique_pins: 0,
        active_pins_count: 0,
        vault_pins_count: 0,
        tracked_only_pins_count: 0,
        super_pins_count: 0,
        newborn_pins_count: 0,
        creator_pins_count: 0,
        related_pins_count: 0,
        tracked_pins_count: 0,
        vacuum_pins_count: 0,
        breakout_baby_domains_count: 0,
        universal_tags_count: 0,
        shared_pivots_count: 0,
        monopoly_domain_count: 0,
        competitor_audience_gains: { '24h': 0, '7d': 0, 'all': 0, matched_creators_count: 0 }
      },
      super_pins: [],
      all_pins: [],
      tag_bridges: [],
      guided_pivots: [],
      dominant_colors: [],
      top_creators: [],
      seasonality: {
        status: 'insufficient_data',
        composite_wave: [],
        rolling_months: [],
        peak_months: [],
        recommended_launch_window: 'Add keywords to see launch window',
        trends_loaded_count: 0
      },
      topic_cluster_blueprint: null
    };
  }

  // 2. Query aggregated unique pins (active + vault + campaign tracked, zero LIMIT truncation), capsules, and per-pin rolling repin gains in parallel
  // [INVARIANT: TARGETED-JSONB-PROJECTION]
  let repinWindowDegraded = false;
  let [pinRows, capsuleRows, repinWindowRows] = await Promise.all([
    queryAggregatedFolderPins(sql, fid, wid),
    keywordIds.length > 0
      ? sql`
          SELECT
            ke.id,
            ke.seed_keyword_id AS keyword_id,
            ke.expanded_term AS term,
            COALESCE(NULLIF(ke.display_label, ''), ke.expanded_term) AS display_label,
            COALESCE(ke.expansion_score, 0) AS score,
            ke.dominant_color,
            COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) AS display_order,
            COALESCE(tk.keyword, ke.seed_term) AS keyword_text
          FROM keyword_expansions ke
          LEFT JOIN tracked_keywords tk ON tk.id = ke.seed_keyword_id
          WHERE ke.workspace_id = ${wid}
            AND ke.source_type IN ('serp_capsule', 'pin_graph_capsule')
            AND (ke.folder_id = ${fid} OR ke.seed_keyword_id = ANY(${keywordIds}))
          ORDER BY ke.expansion_score DESC, COALESCE(NULLIF(ke.metadata->>'display_order', '')::int, 10) ASC;
        `
      : Promise.resolve([]),
    sql`
      WITH folder_pins AS (
        SELECT pin_id, (MIN(anchor_ts) AT TIME ZONE 'UTC')::date AS ws_anchor_date
        FROM (
          SELECT c.pin_id, c.first_seen_at AS anchor_ts
          FROM keyword_folder_items i
          JOIN keyword_serp_positions c ON c.workspace_id = ${wid} AND c.keyword_id = i.keyword_id
          WHERE i.folder_id = ${fid}
            AND i.workspace_id = ${wid}
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = c.keyword_id AND kip.pin_id = c.pin_id
            )
          UNION ALL
          SELECT ctp.pin_id, LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AS anchor_ts
          FROM campaign_tracked_pins ctp
          LEFT JOIN workspace_newborn_pins wnp
            ON wnp.pin_id = ctp.pin_id
           AND wnp.workspace_id = ctp.workspace_id
          WHERE ctp.folder_id = ${fid}
            AND ctp.workspace_id = ${wid}
            AND ctp.is_active = TRUE
        ) raw_fp
        GROUP BY pin_id
      ),
      pin_metrics AS (
        SELECT
          pdm.pin_id,
          pdm.recorded_date,
          pdm.repin_count,
          COALESCE(pdm.save_count, 0) AS save_count,
          FIRST_VALUE(pdm.repin_count) OVER (PARTITION BY pdm.pin_id ORDER BY pdm.recorded_date DESC) AS latest_repins,
          FIRST_VALUE(COALESCE(pdm.save_count, 0)) OVER (PARTITION BY pdm.pin_id ORDER BY pdm.recorded_date DESC) AS latest_saves,
          FIRST_VALUE(pdm.recorded_date) OVER (PARTITION BY pdm.pin_id ORDER BY pdm.recorded_date DESC) AS latest_date
        FROM pins_daily_metrics pdm
        JOIN folder_pins fp ON fp.pin_id = pdm.pin_id
        WHERE pdm.recorded_date >= GREATEST(((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '45 days')::date, COALESCE(fp.ws_anchor_date, DATE '1970-01-01'))
          AND pdm.repin_count IS NOT NULL
      ),
      pin_baselines AS (
        SELECT
          pm.pin_id,
          pm.latest_repins,
          pm.latest_saves,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '5 days'))[1] AS base_repins_5d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '5 days'))[1] AS base_saves_5d,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '7 days'))[1] AS base_repins_7d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '7 days'))[1] AS base_saves_7d,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '10 days'))[1] AS base_repins_10d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '10 days'))[1] AS base_saves_10d,
          (ARRAY_AGG(pm.repin_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '15 days'))[1] AS base_repins_15d,
          (ARRAY_AGG(pm.save_count ORDER BY pm.recorded_date DESC) FILTER (WHERE pm.recorded_date <= pm.latest_date - INTERVAL '15 days'))[1] AS base_saves_15d
        FROM pin_metrics pm
        GROUP BY pm.pin_id, pm.latest_repins, pm.latest_saves, pm.latest_date
      )
      SELECT
        pb.pin_id,
        CASE
          WHEN pb.base_repins_5d IS NULL THEN NULL
          WHEN pb.base_repins_5d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_5d > 0 AND pb.base_repins_5d < 100
            AND (pb.latest_repins - pb.base_repins_5d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_5d) < (pb.latest_repins - pb.base_repins_5d) * 0.25 THEN 0
          WHEN pb.base_repins_5d > 0
            AND pb.latest_repins >= pb.base_repins_5d * 4
            AND (pb.latest_repins - pb.base_repins_5d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_5d) < (pb.latest_repins - pb.base_repins_5d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_5d)
        END AS repins_5d,
        CASE
          WHEN pb.base_repins_7d IS NULL THEN NULL
          WHEN pb.base_repins_7d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_7d > 0 AND pb.base_repins_7d < 100
            AND (pb.latest_repins - pb.base_repins_7d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_7d) < (pb.latest_repins - pb.base_repins_7d) * 0.25 THEN 0
          WHEN pb.base_repins_7d > 0
            AND pb.latest_repins >= pb.base_repins_7d * 4
            AND (pb.latest_repins - pb.base_repins_7d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_7d) < (pb.latest_repins - pb.base_repins_7d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_7d)
        END AS repins_7d,
        CASE
          WHEN pb.base_repins_10d IS NULL THEN NULL
          WHEN pb.base_repins_10d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_10d > 0 AND pb.base_repins_10d < 100
            AND (pb.latest_repins - pb.base_repins_10d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_10d) < (pb.latest_repins - pb.base_repins_10d) * 0.25 THEN 0
          WHEN pb.base_repins_10d > 0
            AND pb.latest_repins >= pb.base_repins_10d * 4
            AND (pb.latest_repins - pb.base_repins_10d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_10d) < (pb.latest_repins - pb.base_repins_10d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_10d)
        END AS repins_10d,
        CASE
          WHEN pb.base_repins_15d IS NULL THEN NULL
          WHEN pb.base_repins_15d <= 0 AND pb.latest_repins >= 10 THEN 0
          WHEN pb.base_repins_15d > 0 AND pb.base_repins_15d < 100
            AND (pb.latest_repins - pb.base_repins_15d) >= 500
            AND GREATEST(0, pb.latest_saves - pb.base_saves_15d) < (pb.latest_repins - pb.base_repins_15d) * 0.25 THEN 0
          WHEN pb.base_repins_15d > 0
            AND pb.latest_repins >= pb.base_repins_15d * 4
            AND (pb.latest_repins - pb.base_repins_15d) >= 200
            AND GREATEST(0, pb.latest_saves - pb.base_saves_15d) < (pb.latest_repins - pb.base_repins_15d) * 0.15 THEN 0
          ELSE GREATEST(0, pb.latest_repins - pb.base_repins_15d)
        END AS repins_15d
      FROM pin_baselines pb;
    `.catch((err) => {
      repinWindowDegraded = true;
      console.warn(`[calculateFolderCrossover] Rolling repin window query warning for folder ${fid}:`, err?.message || err);
      return [];
    })
  ]);

  if (!pinRows) pinRows = [];
  if (!capsuleRows) capsuleRows = [];
  if (!repinWindowRows) repinWindowRows = [];

  const matrix = await buildFolderCrossoverMatrix({
    sql,
    folder: safeFolder,
    folderKeywords,
    totalKeywords,
    pinRows,
    displacedRows: [],
    capsuleRows,
    repinWindowRows,
    workspaceId: wid
  });
  if (repinWindowDegraded && matrix && typeof matrix === 'object') {
    matrix.degraded = true;
  }
  return matrix;
}
