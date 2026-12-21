/**
 * Keyword Folders Crossover Matrix & SQL-Paginated Overview Engine (v10)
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

function buildEmptyCrossoverSnapshot(folderWithHeader, auxCounts) {
  return {
    _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
    _sql_paginated: true,
    _sql_filtered_total: 0,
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
      competitor_audience_gains: { '24h': 0, '3d': null, 'all': 0, matched_creators_count: 0, matched_3d_creators_count: 0 },
      multi_window_gains: {
        '24h': { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
        '3d': { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
        'all': { saves: 0, repins: 0, saves_coverage: 0, repins_coverage: 0 }
      }
    },
    all_pins: [],
    has_super_pins: false,
    top_creators: []
  };
}

/**
 * SQL-Paginated Campaign Overview Intelligence Engine (v10, < 65 KiB wire lock).
 * `crossoverCache` holds ONLY lightweight campaign header/keyword metadata (never full 15k-pin arrays),
 * while `crossoverViewCache` caches per-query lean `< 65 KiB` paginated views (32 MB + 16 MB = 48 MB cap).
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

  const queryOpts = parseCrossoverQueryOptions(searchParams || options);
  const key = buildFolderCacheKey(fid, parsedWid);
  const viewKey = `${key}:v10:${queryOpts.cacheSuffix}`;
  let effectiveRefresh = Boolean(refresh);
  let cooldownServed = false;

  if (effectiveRefresh && folderForceRefreshCooldown.has(key)) {
    effectiveRefresh = false;
    cooldownServed = true;
  }

  if (!effectiveRefresh) {
    const cachedView = crossoverViewCache.get(viewKey);
    if (cachedView && cachedView._crossover_schema_v === CROSSOVER_SCHEMA_VERSION) {
      return cooldownServed ? { ...cachedView, cooldown_cached: true } : cachedView;
    }
  } else {
    folderForceRefreshCooldown.set(key, Date.now());
  }

  let sliced;
  try {
    sliced = await crossoverViewCache.getOrFetch(
      viewKey,
      async () => {
        const meta = await crossoverCache.getOrFetch(
          key,
          async () => await _loadFolderCrossoverMeta(sql, fid, parsedWid),
          {
            ttlMs: CROSSOVER_TTL_MS,
            forceRefresh: effectiveRefresh,
            shouldCache: (val) => Boolean(val && val._meta_schema_v === CROSSOVER_SCHEMA_VERSION)
          }
        );
        if (meta.isEmpty) {
          return sliceFolderCrossoverResponse(meta.emptySnapshot, queryOpts);
        }
        if (!effectiveRefresh && meta._unpaginatedBase && meta._unpaginatedBase._crossover_schema_v === CROSSOVER_SCHEMA_VERSION) {
          return sliceFolderCrossoverResponse(meta._unpaginatedBase, queryOpts);
        }
        const pageSnapshot = await _executeFolderCrossoverPage(sql, fid, parsedWid, meta, queryOpts);
        if (pageSnapshot?.degraded === true) {
          crossoverCache.delete(key);
        } else if (pageSnapshot && pageSnapshot._sql_paginated !== true && pageSnapshot._crossover_schema_v === CROSSOVER_SCHEMA_VERSION) {
          meta._unpaginatedBase = pageSnapshot;
        }
        return sliceFolderCrossoverResponse(pageSnapshot, queryOpts);
      },
      {
        ttlMs: CROSSOVER_TTL_MS,
        forceRefresh: effectiveRefresh,
        shouldCache: (val) => Boolean(val && val._crossover_schema_v === CROSSOVER_SCHEMA_VERSION && val.degraded !== true)
      }
    );
  } catch (err) {
    if (effectiveRefresh) folderForceRefreshCooldown.delete(key);
    throw err;
  }

  return cooldownServed ? { ...sliced, cooldown_cached: true } : sliced;
}

async function _loadFolderCrossoverMeta(sql, fid, wid) {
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
        tk.id, tk.keyword, tk.category,
        COALESCE(i.serp_top_n, kf_kw.serp_top_n, ws_kw.default_serp_top_n, 25)::int AS target_pin_count,
        wk.top_pin_id, wk.top_pin_title, wk.top_pin_image, wk.last_crawled_at,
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

  const isEmpty = totalKeywords === 0 && activeTrackedPinsCount === 0;
  return {
    _meta_schema_v: CROSSOVER_SCHEMA_VERSION,
    folderWithHeader,
    safeKeywords,
    totalKeywords,
    auxCounts,
    isEmpty,
    emptySnapshot: isEmpty ? buildEmptyCrossoverSnapshot(folderWithHeader, auxCounts) : null
  };
}

async function _executeFolderCrossoverPage(sql, fid, wid, meta, queryOpts) {
  const { folderWithHeader, safeKeywords, totalKeywords, auxCounts } = meta;
  let repinWindowDegraded = false;
  let rawRows = await queryAggregatedFolderPins(sql, fid, wid, {
    includeRelated: true,
    queryOpts,
    totalKeywords
  });
  if (!Array.isArray(rawRows)) rawRows = [];

  const sqlPaginated = rawRows.length > 0 && rawRows[0]?._sql_paginated === true;
  let sqlSummary = sqlPaginated && rawRows[0]?._sql_summary && typeof rawRows[0]._sql_summary === 'object'
    ? rawRows[0]._sql_summary
    : null;
  let sqlFilteredTotal = sqlPaginated && rawRows[0]?._filtered_total != null
    ? Number(rawRows[0]._filtered_total)
    : null;
  let pinRows = sqlPaginated ? rawRows.filter((r) => r && r.pin_id != null) : rawRows;

  // Clamp out-of-range explicit page back to last valid page cleanly
  if (sqlPaginated && pinRows.length === 0 && sqlFilteredTotal > 0 && queryOpts.page > 1) {
    const clampedPage = Math.max(1, Math.ceil(sqlFilteredTotal / queryOpts.pageSize));
    if (clampedPage !== queryOpts.page) {
      const retryRows = await queryAggregatedFolderPins(sql, fid, wid, {
        includeRelated: true,
        queryOpts: { ...queryOpts, page: clampedPage },
        totalKeywords
      });
      if (Array.isArray(retryRows) && retryRows.length > 0) {
        sqlSummary = retryRows[0]?._sql_summary || sqlSummary;
        sqlFilteredTotal = retryRows[0]?._filtered_total != null ? Number(retryRows[0]._filtered_total) : sqlFilteredTotal;
        pinRows = retryRows.filter((r) => r && r.pin_id != null);
      }
    }
  }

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
    pinGraphSeedsCount: auxCounts.pin_graph_seeds_count,
    sqlPaginated,
    sqlSummary,
    sqlFilteredTotal
  });
  if (repinWindowDegraded && matrix && typeof matrix === 'object') {
    matrix.degraded = true;
  }
  return matrix;
}
