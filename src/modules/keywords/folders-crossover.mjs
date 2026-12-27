/**
 * Keyword Folders Crossover Matrix & SQL-Paginated Overview Engine (v10)
 * Extracted from src/modules/keywords/folders-service.mjs
 */

import {
  CROSSOVER_TTL_MS,
  crossoverCache,
  crossoverSummaryCache,
  folderForceRefreshCooldown,
  buildFolderCacheKey,
  registerWorkspaceCache
} from '../../lib/cache-registry.mjs';
import { TtlSingleflightCache } from '../../lib/ttl-cache.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { buildCampaignPinMembershipUnionSql } from '../workspaces/campaign-scope-sql.mjs';
import { formatFolderRow } from './folders-read.mjs';
import {
  CROSSOVER_SCHEMA_VERSION,
  buildFolderCrossoverMatrix
} from './folders-crossover-builders.mjs';
import { fetchCreatorEnrichment } from './folders-crossover-enrichment.mjs';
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
      return m
        ? ['folders_ws', 'newborn_ws', `folder_f_${m[1]}`, 'domains_ws']
        : ['folders', 'folders_ws', 'newborn', 'newborn_ws', 'domains', 'domains_ws'];
    },
    workspaceScoped: true,
    folderScoped: true
  }
);

function buildEmptyCrossoverSnapshot(folderWithHeader, auxCounts) {
  return {
    _crossover_schema_v: CROSSOVER_SCHEMA_VERSION,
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
      newborn_pins_count: 0,
      related_pins_count: 0,
      tracked_pins_count: 0,
      monopoly_domain_count: 0,
      monopoly_creator_count: 0,
      pin_graph_seeds_count: auxCounts.pin_graph_seeds_count,
      avg_daily_velocity: null,
      scope_counts: {
        all: 0, active_only: 0, vault_only: 0, newborn_only: 0, related_only: 0
      },
      competitor_audience_gains: { '24h': 0, '3d': null, 'all': 0, matched_creators_count: 0, matched_3d_creators_count: 0 },
      multi_window_gains: {
        '24h': { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
        '3d': { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 },
        'all': { saves: 0, repins: 0, saves_coverage: 0, repins_coverage: 0 }
      }
    },
    all_pins: [],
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
        const cachedMeta = effectiveRefresh ? null : crossoverCache.get(key);
        const validMeta = (cachedMeta && cachedMeta._meta_schema_v === CROSSOVER_SCHEMA_VERSION)
          ? cachedMeta
          : null;
        if (validMeta) {
          if (validMeta.isEmpty) {
            return sliceFolderCrossoverResponse(validMeta.emptySnapshot, queryOpts);
          }
          const pageSnapshot = await _executeFolderCrossoverPage(sql, fid, parsedWid, validMeta, queryOpts, { effectiveRefresh });
          if (pageSnapshot?.degraded === true) {
            crossoverCache.delete(key);
            crossoverViewCache.delete(viewKey);
            if (effectiveRefresh) folderForceRefreshCooldown.delete(key);
          }
          return sliceFolderCrossoverResponse(pageSnapshot, queryOpts);
        }

        const coldResult = await _loadColdFolderCrossoverPage(sql, fid, parsedWid, key, queryOpts, { effectiveRefresh });
        if (coldResult.isEmpty) {
          return sliceFolderCrossoverResponse(coldResult.emptySnapshot, queryOpts);
        }
        if (coldResult.pageSnapshot?.degraded === true) {
          crossoverCache.delete(key);
          crossoverViewCache.delete(viewKey);
          if (effectiveRefresh) folderForceRefreshCooldown.delete(key);
        }
        return sliceFolderCrossoverResponse(coldResult.pageSnapshot, queryOpts);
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

function _prepareSummaryCacheState(fid, wid, queryOpts, effectiveRefresh) {
  const folderKey = buildFolderCacheKey(fid, wid);
  const summaryKey = `${folderKey}:summary:${queryOpts.window}`;
  if (effectiveRefresh) {
    crossoverSummaryCache.invalidate(`${folderKey}:summary:`);
  }
  const rawCachedSummary = effectiveRefresh ? null : crossoverSummaryCache.get(summaryKey);
  const cachedSummary = (rawCachedSummary && rawCachedSummary._summary_schema_v === CROSSOVER_SCHEMA_VERSION)
    ? rawCachedSummary
    : null;
  const skipSummary = Boolean(cachedSummary);
  const summaryEpochSnap = skipSummary ? null : crossoverSummaryCache.captureEpochSnapshot(summaryKey);
  return { summaryKey, cachedSummary, skipSummary, summaryEpochSnap };
}

async function _queryFolderKeywords(sql, fid, wid) {
  return await sql`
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
  `;
}

async function _loadColdFolderCrossoverPage(sql, fid, wid, metaKey, queryOpts, { effectiveRefresh = false } = {}) {
  const metaEpochSnap = crossoverCache.captureEpochSnapshot(metaKey);

  // Step 1: Fail-closed ~0.2 ms folder ownership check FIRST (404 if missing or wrong workspace)
  const [folder] = await sql`
    SELECT
      kf.*,
      COALESCE(kf.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n,
      COALESCE(kf.newborn_cadence_days, ws.default_newborn_cadence_days, 10)::int AS effective_newborn_cadence_days,
      ws.taxonomy_refresh_days AS ws_taxonomy_refresh_days, ws.taxonomy_scope_include_related AS ws_taxonomy_scope_include_related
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
  const summaryState = _prepareSummaryCacheState(fid, wid, queryOpts, effectiveRefresh);

  // Step 2: Parallelize folder keywords, aux counts, and main aggregated pins query
  const [folderKeywords, auxCounts, rawRows] = await Promise.all([
    _queryFolderKeywords(sql, fid, wid),
    queryFolderOverviewAuxCounts(sql, fid, wid).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[calculateFolderCrossover] Aux counts warning for folder ${fid}:`, err?.message || err);
      return { pin_graph_seeds_count: 0, promoted_ads_count: 0, pinned_domain_count: 0, creator_count: 0 };
    }),
    queryAggregatedFolderPins(sql, fid, wid, {
      includeRelated: true,
      queryOpts,
      skipSummary: summaryState.skipSummary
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

  const safeRawRows = Array.isArray(rawRows) ? rawRows : [];
  let activeTrackedPinsCount = 0;
  if (totalKeywords === 0) {
    const first = safeRawRows[0] || null;
    const summaryTotal = (!summaryState.skipSummary && first?._sql_summary && typeof first._sql_summary === 'object')
      ? Number(first._sql_summary.total_unique_pins ?? 0)
      : null;
    const hasRows = safeRawRows.some((r) => r && r.pin_id != null) || Number(first?._filtered_total || 0) > 0;
    if (hasRows || (summaryTotal !== null && summaryTotal > 0)) {
      activeTrackedPinsCount = Math.max(1, summaryTotal || 0);
    } else if (summaryTotal === 0) {
      activeTrackedPinsCount = 0;
    } else {
      const unionSql = buildCampaignPinMembershipUnionSql(sql, { fid, wid, surface: 'all', includeRelated: true });
      const [cntRow] = await sql`
        SELECT COUNT(*)::int AS cnt
        FROM (${unionSql}) active_campaign_pins
        WHERE pin_id IS NOT NULL;
      `;
      activeTrackedPinsCount = Number(cntRow?.cnt || 0);
    }
  }

  const isEmpty = totalKeywords === 0 && activeTrackedPinsCount === 0;
  const meta = {
    _meta_schema_v: CROSSOVER_SCHEMA_VERSION,
    folderWithHeader,
    safeKeywords,
    totalKeywords,
    auxCounts,
    isEmpty,
    emptySnapshot: isEmpty ? buildEmptyCrossoverSnapshot(folderWithHeader, auxCounts) : null
  };
  crossoverCache.set(metaKey, meta, { ttlMs: CROSSOVER_TTL_MS, epochSnapshot: metaEpochSnap });

  if (isEmpty) {
    return { isEmpty: true, emptySnapshot: meta.emptySnapshot, pageSnapshot: null };
  }
  const pageSnapshot = await _finishFolderCrossoverPage(sql, fid, wid, meta, queryOpts, safeRawRows, summaryState);
  return { isEmpty: false, emptySnapshot: null, pageSnapshot };
}

async function _executeFolderCrossoverPage(sql, fid, wid, meta, queryOpts, { effectiveRefresh = false } = {}) {
  const summaryState = _prepareSummaryCacheState(fid, wid, queryOpts, effectiveRefresh);
  let rawRows = await queryAggregatedFolderPins(sql, fid, wid, {
    includeRelated: true,
    queryOpts,
    skipSummary: summaryState.skipSummary
  });
  if (!Array.isArray(rawRows)) rawRows = [];
  return await _finishFolderCrossoverPage(sql, fid, wid, meta, queryOpts, rawRows, summaryState);
}

async function _finishFolderCrossoverPage(sql, fid, wid, meta, queryOpts, rawRows, summaryState) {
  const { folderWithHeader, safeKeywords, totalKeywords, auxCounts } = meta;
  const { summaryKey, cachedSummary, skipSummary, summaryEpochSnap } = summaryState;

  let repinWindowDegraded = false;
  const firstRow = rawRows[0] || null;
  let sqlSummary = !skipSummary && firstRow?._sql_summary && typeof firstRow._sql_summary === 'object'
    ? firstRow._sql_summary
    : null;
  let sqlFilteredTotal = firstRow?._filtered_total != null
    ? Number(firstRow._filtered_total)
    : null;
  let pinRows = rawRows.filter((r) => r && r.pin_id != null);

  // Clamp out-of-range explicit page back to last valid page cleanly
  if (pinRows.length === 0 && sqlFilteredTotal > 0 && queryOpts.page > 1) {
    const clampedPage = Math.max(1, Math.ceil(sqlFilteredTotal / queryOpts.pageSize));
    if (clampedPage !== queryOpts.page) {
      const retrySkipSummary = Boolean(skipSummary || sqlSummary);
      const retryRows = await queryAggregatedFolderPins(sql, fid, wid, {
        includeRelated: true,
        queryOpts: { ...queryOpts, page: clampedPage },
        skipSummary: retrySkipSummary
      });
      if (Array.isArray(retryRows) && retryRows.length > 0) {
        if (!retrySkipSummary && retryRows[0]?._sql_summary) sqlSummary = retryRows[0]._sql_summary;
        sqlFilteredTotal = retryRows[0]?._filtered_total != null ? Number(retryRows[0]._filtered_total) : sqlFilteredTotal;
        pinRows = retryRows.filter((r) => r && r.pin_id != null);
      }
    }
  }

  // Step 3: Parallelize anchored pin window metrics + creator enrichment once pinRows resolves
  const pageCreatorHandles = Array.from(new Set(
    pinRows
      .map((r) => String(r?.creator_username || r?.metadata?.pinner?.username || '').replace(/^@+/, '').trim().toLowerCase())
      .filter(Boolean)
  ));

  const [repinWindowRowsRaw, preloadedCreatorEnrichment] = await Promise.all([
    pinRows.length > 0
      ? queryAnchoredPinWindowMetrics(sql, fid, wid, { includeRelated: true, precomputedPins: pinRows }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          repinWindowDegraded = true;
          console.warn(`[calculateFolderCrossover] Anchored window metrics warning for folder ${fid}:`, err?.message || err);
          return [];
        })
      : Promise.resolve([]),
    fetchCreatorEnrichment(sql, {
      creatorHandles: pageCreatorHandles,
      effectiveFolderId: fid,
      effectiveWorkspaceId: wid,
      skipCreatorRollup: Boolean(cachedSummary)
    })
  ]);
  const repinWindowRows = Array.isArray(repinWindowRowsRaw) ? repinWindowRowsRaw : [];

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
    sqlSummary,
    sqlFilteredTotal,
    cachedSummary,
    preloadedCreatorEnrichment
  });
  if (repinWindowDegraded && matrix && typeof matrix === 'object') {
    matrix.degraded = true;
  }
  if (matrix?.degraded === true) {
    crossoverSummaryCache.delete(summaryKey);
  } else if (!cachedSummary && matrix?.summary) {
    crossoverSummaryCache.set(
      summaryKey,
      {
        _summary_schema_v: CROSSOVER_SCHEMA_VERSION,
        summary: matrix.summary,
        top_creators: matrix.top_creators
      },
      { ttlMs: CROSSOVER_TTL_MS, epochSnapshot: summaryEpochSnap }
    );
  }
  return matrix;
}
