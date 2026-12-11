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
import {
  queryAggregatedFolderPins,
  queryFolderCapsules,
  queryAnchoredPinWindowMetrics
} from './folders-crossover-sql.mjs';

const CROSSOVER_SCHEMA_VERSION = 8;

/**
 * Deep Algorithmic Crossover Matrix Engine
 * Calculates multi-dimensional overlaps across all keywords in a folder:
 * 1. Multi-Ranking Super-Pins (pins occupying rank positions in >= 2 keywords across Active + Vault)
 * 2. Universal Tag Bridges, Server SSOT 2-Tag Pairs & 3-Tag Triplets (Apriori minSup = 2)
 * 3. Shared Guided Pivots (Search & pin-graph capsules that act as semantic connectors)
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
    if (cached && cached._crossover_schema_v === CROSSOVER_SCHEMA_VERSION) {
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
        shouldCache: (val) => Boolean(val && val._crossover_schema_v === CROSSOVER_SCHEMA_VERSION && val.degraded !== true)
      }
    );
  } catch (err) {
    if (effectiveRefresh) {
      folderForceRefreshCooldown.delete(key);
    }
    throw err;
  }
}

async function _executeFolderCrossover(sql, fid, wid) {
  // 1. Fetch Folder & Member Keywords (strictly scoped to caller's workspace)
  const [folder] = await sql`
    SELECT kf.*, ws.extraction_targets AS ws_extraction_targets
    FROM keyword_folders kf
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE kf.id = ${fid}
      AND kf.workspace_id = ${wid}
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
  const keywordIds = folderKeywords.map((k) => k.id);

  let activeTrackedPinsCount = 0;
  if (totalKeywords === 0) {
    const [cntRow] = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM (
        SELECT pin_id FROM campaign_tracked_pins
        WHERE folder_id = ${fid} AND workspace_id = ${wid} AND is_active = TRUE
        UNION
        SELECT pin_id FROM workspace_newborn_pins
        WHERE folder_id = ${fid} AND workspace_id = ${wid} AND stage <> 'discarded'
      ) active_campaign_pins;
    `;
    activeTrackedPinsCount = Number(cntRow?.cnt || 0);
  }

  if (totalKeywords === 0 && activeTrackedPinsCount === 0) {
    return {
      _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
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
        tag_pairs_count: 0,
        tag_triplets_count: 0,
        shared_pivots_count: 0,
        monopoly_domain_count: 0,
        competitor_audience_gains: { '24h': 0, '7d': 0, 'all': 0, matched_creators_count: 0 }
      },
      super_pins: [],
      all_pins: [],
      tag_bridges: [],
      tag_pairs: [],
      tag_triplets: [],
      guided_pivots: [],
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

  // 2. Query aggregated pins, capsules (including folder-level pin_graph_capsule even with 0 keywords), and anchored post-anchor metrics in parallel
  // [INVARIANT: TARGETED-JSONB-PROJECTION]
  let repinWindowDegraded = false;
  let [pinRows, capsuleRows, repinWindowRows] = await Promise.all([
    queryAggregatedFolderPins(sql, fid, wid),
    queryFolderCapsules(sql, fid, wid, keywordIds),
    queryAnchoredPinWindowMetrics(sql, fid, wid).catch((err) => {
      repinWindowDegraded = true;
      console.warn(`[calculateFolderCrossover] Anchored window metrics warning for folder ${fid}:`, err?.message || err);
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
    repinWindowDegraded,
    workspaceId: wid
  });
  if (repinWindowDegraded && matrix && typeof matrix === 'object') {
    matrix.degraded = true;
  }
  return matrix;
}
