/**
 * Keyword Folders Crossover Matrix & Server-Paginated Overview Engine (v10)
 * Extracted from src/modules/keywords/folders-service.mjs
 */

import {
  CROSSOVER_TTL_MS,
  crossoverCache,
  folderForceRefreshCooldown,
  buildFolderCacheKey,
  registerWorkspaceCache
} from '../../lib/cache-registry.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { isPgProgrammingError } from './trends-cache.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { formatFolderRow } from './folders-read.mjs';
import {
  CROSSOVER_SCHEMA_VERSION,
  buildFolderCrossoverMatrix
} from './folders-crossover-builders.mjs';
import {
  queryAggregatedFolderPins,
  queryAnchoredPinWindowMetrics,
  queryFolderOverviewAuxCounts
} from './folders-crossover-sql.mjs';
import {
  parseCrossoverQueryOptions,
  sliceFolderCrossoverResponse
} from './folders-crossover-query.mjs';

const crossoverViewCache = registerWorkspaceCache(
  'crossoverViewCache',
  new TtlSingleflightCache({ maxEntries: 250, maxBytes: 16 * 1024 * 1024, defaultTtlMs: CROSSOVER_TTL_MS }),
  {
    scope: 'folders',
    epochScopes: ['folders', 'newborn', 'domains'],
    scopeResolver: (key) => {
      const m = /^ws:\d+:folder:(\d+)(?::|$)/.exec(String(key || ''));
      return m ? ['folders_ws', 'newborn_ws', `folder_f_${m[1]}`, 'domains'] : ['folders', 'folders_ws', 'newborn', 'newborn_ws', 'domains'];
    },
    workspaceScoped: true,
    folderScoped: true
  }
);

/**
 * Server-Paginated Campaign Overview Intelligence Engine (v10, < 65 KiB wire lock).
 * Caches the computed base campaign pin & summary snapshot under `ws:${wid}:folder:${fid}`
 * and serves warm window/filter/sort/page switches in < 2ms with atomic exact+prefix eviction.
 */
export async function calculateFolderCrossover(sql, folderId, options = {}) {
  const { refresh = false, workspaceId = null, searchParams = null } = options || {};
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

  // Upfront strict query & window validation (rejects retired 5d/7d/10d/15d/30d with HTTP 400)
  const queryOpts = parseCrossoverQueryOptions(searchParams || options);

  const key = buildFolderCacheKey(fid, parsedWid);
  const viewKey = `${key}:v10:${queryOpts.cacheSuffix}`;
  let effectiveRefresh = Boolean(refresh);
  let cooldownServed = false;

  // [INVARIANT: FOLDER-FORCE-REFRESH-COOLDOWN]
  // 15-second per-folder in-memory cooldown on forced ?refresh=true requests
  if (effectiveRefresh && folderForceRefreshCooldown.has(key)) {
    effectiveRefresh = false;
    cooldownServed = true;
  }

  if (!effectiveRefresh) {
    const cachedView = crossoverViewCache.get(viewKey);
    if (cachedView && cachedView._crossover_schema_v === CROSSOVER_SCHEMA_VERSION) {
      return cooldownServed ? { ...cachedView, cooldown_cached: true } : cachedView;
    }
    const cachedBase = crossoverCache.get(key);
    if (cachedBase && cachedBase._crossover_schema_v === CROSSOVER_SCHEMA_VERSION) {
      const sliced = sliceFolderCrossoverResponse(cachedBase, queryOpts);
      if (cachedBase.degraded !== true) {
        crossoverViewCache.set(viewKey, sliced, { ttlMs: CROSSOVER_TTL_MS });
      }
      return cooldownServed ? { ...sliced, cooldown_cached: true } : sliced;
    }
  }

  if (effectiveRefresh) {
    folderForceRefreshCooldown.set(key, Date.now());
  }

  let baseSnapshot;
  try {
    baseSnapshot = await crossoverCache.getOrFetch(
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

  const sliced = sliceFolderCrossoverResponse(baseSnapshot, queryOpts);
  if (baseSnapshot && baseSnapshot.degraded !== true) {
    crossoverViewCache.set(viewKey, sliced, { ttlMs: CROSSOVER_TTL_MS });
  }
  return cooldownServed ? { ...sliced, cooldown_cached: true } : sliced;
}

async function _executeFolderCrossover(sql, fid, wid) {
  // 1. Fetch Folder & Member Keywords (strictly scoped to caller's workspace)
  const [folder] = await sql`
    SELECT
      kf.*,
      COALESCE(kf.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(kf.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      ws.extraction_targets AS ws_extraction_targets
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

  const [folderKeywords, auxCounts] = await Promise.all([
    sql`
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
    `,
    queryFolderOverviewAuxCounts(sql, fid, wid).catch((err) => {
      if (isPgProgrammingError(err)) throw err;
      console.warn(`[calculateFolderCrossover] Aux counts warning for folder ${fid}:`, err?.message || err);
      return { pin_graph_seeds_count: 0, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 0 };
    })
  ]);

  const safeKeywords = Array.isArray(folderKeywords) ? folderKeywords : [];
  const totalKeywords = safeKeywords.length;
  const folderWithHeader = {
    ...safeFolder,
    keyword_count: totalKeywords,
    item_count: totalKeywords,
    creator_count: auxCounts.creator_count,
    pinned_domain_count: auxCounts.pinned_domain_count,
    promoted_ads_count: auxCounts.promoted_ads_count,
    pin_graph_seeds_count: auxCounts.pin_graph_seeds_count
  };

  let activeTrackedPinsCount = 0;
  if (totalKeywords === 0) {
    const unionSql = buildCampaignPinMembershipUnionSql(sql, { fid, wid, surface: 'all', includeRelated: true });
    const [cntRow] = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM (${unionSql}) active_campaign_pins
      WHERE pin_id IS NOT NULL;
    `;
    activeTrackedPinsCount = Number(cntRow?.cnt || 0);
  }

  if (totalKeywords === 0 && activeTrackedPinsCount === 0) {
    return {
      _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
      folder: {
        ...folderWithHeader,
        domain_count: 0,
        discovered_creator_count: auxCounts.creator_count,
        unique_pins_count: 0,
        total_unique_pins: 0,
        pin_count: 0
      },
      summary: {
        total_keywords: 0,
        total_unique_pins: 0,
        unique_creative_pins_count: 0,
        active_pins_count: 0,
        active_serp_slots_count: 0,
        vault_pins_count: 0,
        tracked_only_pins_count: 0,
        super_pins_count: 0,
        newborn_pins_count: 0,
        related_pins_count: 0,
        tracked_pins_count: 0,
        vacuum_pins_count: 0,
        breakout_baby_domains_count: 0,
        rockets_count: 0,
        surging_24h_count: 0,
        universal_tags_count: 0,
        monopoly_domain_count: 0,
        monopoly_creator_count: 0,
        pin_graph_seeds_count: auxCounts.pin_graph_seeds_count,
        avg_daily_velocity: null,
        scope_counts: {
          all: 0, active_only: 0, vault_only: 0, tracked_only: 0,
          super_only: 0, newborn_only: 0, related_only: 0
        },
        keyword_counts: [],
        competitor_audience_gains: { '24h': 0, '3d': null, 'all': 0, matched_creators_count: 0, matched_3d_creators_count: 0 },
        multi_window_gains: {
          '24h': { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
          '3d': { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
          'all': { saves: 0, repins: 0, saves_coverage: 0, repins_coverage: 0 }
        }
      },
      all_pins: [],
      has_super_pins: false,
      top_creators: [],
      seasonality: {
        status: 'insufficient_data',
        composite_wave: [],
        rolling_months: [],
        peak_months: [],
        recommended_launch_window: 'Add keywords to see launch window',
        trends_loaded_count: 0
      }
    };
  }

  // 2. Execute 5-surface union ONCE in queryAggregatedFolderPins, then reuse resolved pins for window metrics
  let repinWindowDegraded = false;
  let pinRows = await queryAggregatedFolderPins(sql, fid, wid, { includeRelated: true });
  if (!pinRows) pinRows = [];
  let repinWindowRows = pinRows.length > 0
    ? await queryAnchoredPinWindowMetrics(sql, fid, wid, { includeRelated: true, precomputedPins: pinRows }).catch((err) => {
        if (isPgProgrammingError(err)) throw err;
        repinWindowDegraded = true;
        console.warn(`[calculateFolderCrossover] Anchored window metrics warning for folder ${fid}:`, err?.message || err);
        return [];
      })
    : [];

  if (!repinWindowRows) repinWindowRows = [];

  const matrix = await buildFolderCrossoverMatrix({
    sql,
    folder: folderWithHeader,
    folderKeywords: safeKeywords,
    totalKeywords,
    pinRows,
    displacedRows: [],
    repinWindowRows,
    repinWindowDegraded,
    workspaceId: wid,
    pinGraphSeedsCount: auxCounts.pin_graph_seeds_count
  });
  if (repinWindowDegraded && matrix && typeof matrix === 'object') {
    matrix.degraded = true;
  }
  return matrix;
}
