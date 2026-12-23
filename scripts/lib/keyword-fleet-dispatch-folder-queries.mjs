/**
 * scripts/lib/keyword-fleet-dispatch-folder-queries.mjs
 *
 * Stage 0 keyword fleet helper parsers, standalone velocity counters,
 * folder-scoped keyword dispatch queries, and Mode C (`folder_pin_partition`) dispatcher.
 * Re-exported via `scripts/lib/keyword-fleet-dispatch-queries.mjs`.
 */

import { parseJsonObject } from '../../src/utils.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { clampSerpTopN } from '../../src/lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  applyCookieAwareShardCap,
  getWorkspaceCookiePoolSummary
} from '../../src/modules/workspaces/cookie-pool.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  isCampaignFolderMetadataPaused,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { formatOpaqueShardLabel, redactFolder } from '../../src/lib/ci-redaction.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { appendStepSummary, resolveDynamicFleetWorkerCount } from './fleet-runner.mjs';
import { resolveFleetLaneBudget } from './fleet-lane-budget.mjs';
import { resolveStage0ExpansionConfig } from './keyword-fleet-dispatch-config.mjs';

export { resolveStage0ExpansionConfig };

/**
 * Applies Zone-A cookie-aware shard cap (`min(plannedShards, K * M)`, with Pure Guest `K=0`/`M=0`
 * fallback to `plannedShards`) for Daily Pulse Phase 1A SERP dispatch across single or all workspaces.
 */
export async function resolvePhase1ACookieAwareCap(sql, { plannedShards = 0, workspaceId = null, serpKeywordIds = [] } = {}) {
  const base = Math.max(0, Math.floor(Number(plannedShards) || 0));
  if (base <= 1 || typeof sql !== 'function') return base;
  const cleanKwIds = Array.isArray(serpKeywordIds) ? serpKeywordIds.map(toPositiveIntOrNull).filter((n) => n !== null) : [];
  if (cleanKwIds.length === 0) return base;
  const wid = toPositiveIntOrNull(workspaceId);
  try {
    if (wid !== null) {
      const summary = await getWorkspaceCookiePoolSummary(sql, wid);
      return applyCookieAwareShardCap({
        plannedShards: base,
        healthyPoolCount: summary?.healthy_count,
        authMaxConcurrentShardsPerCookie: summary?.auth_max_concurrent_shards_per_cookie,
        guestOnly: false
      });
    }
    const rows = await sql`
      SELECT
        wcp.workspace_id::int AS workspace_id,
        COUNT(*) FILTER (WHERE wcp.is_enabled = TRUE AND COALESCE(NULLIF(LOWER(wcp.cookie_health), ''), 'untested') NOT IN ('expired', 'decrypt_failed') AND (wcp.auth_cooldown_until IS NULL OR wcp.auth_cooldown_until <= NOW()))::int AS healthy_count,
        COALESCE(ws.auth_max_concurrent_shards_per_cookie, 4)::int AS auth_max_concurrent_shards_per_cookie
      FROM workspace_cookie_pool wcp
      LEFT JOIN workspace_settings ws ON ws.workspace_id = wcp.workspace_id
      WHERE wcp.is_enabled = TRUE
        AND (
          EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = wcp.workspace_id AND wk.keyword_id = ANY(${cleanKwIds}::int[]))
          OR EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = wcp.workspace_id AND kfi.keyword_id = ANY(${cleanKwIds}::int[]) AND kfi.is_active = TRUE)
        )
      GROUP BY wcp.workspace_id, ws.auth_max_concurrent_shards_per_cookie;`;
    let capped = base;
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const k = Number(row?.healthy_count || 0);
      if (!Number.isFinite(k) || k <= 0) continue;
      capped = Math.min(capped, applyCookieAwareShardCap({
        plannedShards: base, healthyPoolCount: k,
        authMaxConcurrentShardsPerCookie: row?.auth_max_concurrent_shards_per_cookie, guestOnly: false
      }));
    }
    return capped;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return base;
  }
}

export async function fetchStandaloneVelocityCounts(sql, workspaceId = null) {
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const hasWid = workspaceId !== null;
  const kfWidClause = hasWid ? sql`AND kf.workspace_id = ${workspaceId}` : sql``;
  const wwWidClause = hasWid ? sql`AND ww.workspace_id = ${workspaceId}` : sql``;
  const wnpWidClause = hasWid ? sql`AND wnp.workspace_id = ${workspaceId}` : sql``;
  const wctpWidClause = hasWid ? sql`AND wctp.workspace_id = ${workspaceId}` : sql``;

  const [trackedCntRows, watchlistCntRows, newbornCntRows, creatorTrackedCntRows, fullSweepBoardCntRows] = await Promise.all([
    sql`
      SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE
        ${kfWidClause}
        AND ${liveUmpSql}
        AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
    `,
    sql`
      SELECT COUNT(DISTINCT ww.entity_key)::int AS total
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
      WHERE ww.entity_type = 'pin'
        AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ${liveUmpSql}
        ${wwWidClause};
    `,
    sql`
      SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
      FROM workspace_newborn_pins wnp
      LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted')
        ${wnpWidClause}
        AND ${liveUmpSql}
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
    `,
    sql`
      SELECT COUNT(DISTINCT wctp.pin_id)::int AS total
      FROM public.workspace_creator_tracked_pins wctp
      INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
      WHERE wctp.is_active = TRUE
        ${wctpWidClause}
        AND ${liveUmpSql}
        AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })};
    `,
    sql`
      SELECT COUNT(DISTINCT cbp.pin_id)::int AS total
      FROM competitor_board_pins cbp
      JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
      JOIN workspace_watchlist ww
        ON ww.entity_type = 'creator'
       AND ww.entity_key = cp.username
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE ww.is_paused = FALSE
        AND ww.sweep_mode = 'full_sweep'
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ${liveUmpSql}
        ${wwWidClause};
    `
  ]);

  return {
    campaignTrackedPinsCount: Number(trackedCntRows?.[0]?.total || 0),
    watchlistPinsCount: Number(watchlistCntRows?.[0]?.total || 0),
    newbornInboxPinsCount: Number(newbornCntRows?.[0]?.total || 0),
    creatorTrackedPinsCount: Number(creatorTrackedCntRows?.[0]?.total || 0),
    fullSweepWatchlistBoardPinsCount: Number(fullSweepBoardCntRows?.[0]?.total || 0)
  };
}

export async function fetchVelocityKeywordsExistingPinCount(sql, { velocityKeywordIds = [], workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(velocityKeywordIds) || velocityKeywordIds.length === 0) return 0;
  const cleanIds = Array.from(new Set(velocityKeywordIds.map(toPositiveIntOrNull).filter((n) => n !== null)));
  if (cleanIds.length === 0) return 0;
  const wid = toPositiveIntOrNull(workspaceId);
  const kspWidSql = wid !== null ? sql`AND ksp.workspace_id = ${wid}` : sql``;
  const rows = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int AS total
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ANY(${cleanIds}::int[])
      ${kspWidSql}
      AND ${liveMasterPinPredicateSql(sql, 'ump')}
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ksp.workspace_id
          AND kip.keyword_id = ksp.keyword_id
          AND kip.pin_id = ksp.pin_id
      );
  `;
  return Number(rows?.[0]?.total || 0);
}

async function fetchFolderRowForDispatch(sql, { folderId, workspaceId = null }) {
  const widClause = workspaceId !== null ? sql`AND kf.workspace_id = ${workspaceId}` : sql``;
  const [folderRow] = await sql`
    SELECT
      kf.id, kf.name, kf.description, kf.metadata,
      kf.serp_top_n, kf.serp_crawl_enabled, kf.velocity_tracking_enabled,
      kf.workspace_id::int AS workspace_id,
      COALESCE(ws.default_serp_top_n, 25)::int AS workspace_default_serp_top_n
    FROM keyword_folders kf
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE kf.id = ${folderId} ${widClause}
    LIMIT 1;
  `;
  return folderRow || null;
}

async function fetchFolderKeywordsForDispatch(sql, { folderId, scopedTerms = null, effectiveSerpEnabled = true, velocityEnabled = true }) {
  const scopedClause = scopedTerms ? sql`AND LOWER(tk.keyword) = ANY(${scopedTerms})` : sql``;
  return Promise.all([
    effectiveSerpEnabled
      ? sql`
          SELECT
            tk.id, tk.keyword, tk.category,
            COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
            wk.last_crawled_at,
            COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          LEFT JOIN workspace_keywords wk ON wk.workspace_id = kf.workspace_id AND wk.keyword_id = tk.id
          WHERE kfi.folder_id = ${folderId}
            AND kfi.is_active = TRUE
            ${scopedClause}
            AND ${activeSerpCampaignFilterSql(sql, 'kf')}
          ORDER BY wk.last_crawled_at ASC NULLS FIRST, kfi.added_at ASC;
        `
      : Promise.resolve([]),
    velocityEnabled
      ? sql`
          SELECT tk.id
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.folder_id = ${folderId}
            AND kfi.is_active = TRUE
            ${scopedClause}
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
          ORDER BY tk.id ASC;
        `
      : Promise.resolve([])
  ]);
}

async function fetchFolderExistingPinCount(sql, { folderId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !folderId) return 0;
  const wid = toPositiveIntOrNull(workspaceId);
  const fpSubquery = wid !== null
    ? buildCampaignPinMembershipUnionSql(sql, { fid: folderId, wid, surface: 'all', includeRelated: true })
    : sql`
        SELECT ksp.pin_id FROM keyword_serp_positions ksp
        JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kfi.folder_id = ${folderId} AND kfi.is_active = TRUE AND ksp.workspace_id = kf.workspace_id
        UNION
        SELECT ctp.pin_id FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${folderId} AND ctp.is_active = TRUE
          AND NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = ctp.workspace_id AND cdp.folder_id = ctp.folder_id AND cdp.pin_id = ctp.pin_id)
        UNION
        SELECT wnp.pin_id FROM workspace_newborn_pins wnp
        WHERE wnp.folder_id = ${folderId} AND wnp.stage IN ('discovered', 'watchlist', 'promoted')
          AND NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = wnp.folder_id AND cdp.pin_id = wnp.pin_id)`;
  const rows = await sql`
    WITH membership_union AS MATERIALIZED (${fpSubquery})
    SELECT COUNT(DISTINCT fp.pin_id)::int AS total
    FROM membership_union fp
    JOIN universal_master_pins ump ON ump.pin_id = fp.pin_id
    WHERE ${liveMasterPinPredicateSql(sql, 'ump')};
  `;
  return Number(rows?.[0]?.total || 0);
}

export async function fetchKeywordExistingPinCount(sql, { keywordId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !keywordId) return 0;
  const wid = toPositiveIntOrNull(workspaceId);
  const kspWidSql = wid !== null ? sql`AND ksp.workspace_id = ${wid}` : sql``;
  const rows = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int AS total
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${keywordId}
      ${kspWidSql}
      AND ${liveMasterPinPredicateSql(sql, 'ump')};
  `;
  return Number(rows?.[0]?.total || 0);
}

export async function dispatchFolderPinPartitionMode(sql, ctx) {
  const mode = 'folder_pin_partition';
  const fid = Number(ctx.rawFolderId);
  if (!Number.isInteger(fid) || fid <= 0) {
    throw new RangeError(`Invalid FOLDER_ID "${ctx.rawFolderId}": must be a positive integer.`);
  }
  const folderRow = await fetchFolderRowForDispatch(sql, { folderId: fid, workspaceId: ctx.workspaceId });
  if (!folderRow) throw new Error(`FATAL: Folder ID ${fid} not found in database.`);

  const folderMeta = parseJsonObject(folderRow.metadata, { fallback: {}, unwrapDoubleEncoded: true });
  const serpEnabled = folderRow.serp_crawl_enabled !== false;
  const velocityEnabled = folderRow.velocity_tracking_enabled !== false;
  const localEnableSerpHarvest = ((ctx.envHarvest === undefined || ctx.envHarvest === '') && folderMeta.enable_serp_harvest !== undefined)
    ? Boolean(folderMeta.enable_serp_harvest)
    : ctx.enableSerpHarvest;
  const effectiveSerpEnabled = serpEnabled && localEnableSerpHarvest;
  const folderFallbackTopN = clampSerpTopN(folderRow.serp_top_n ?? folderRow.workspace_default_serp_top_n, ctx.globalFallbackSerpPins);
  const effectiveWid = ctx.workspaceId ?? toPositiveIntOrNull(folderRow.workspace_id);

  const batchFolderInfo = (ctx.intakeBatchId && effectiveWid !== null)
    ? await ctx.fetchIntakeBatchKeywordsForDispatch(sql, { workspaceId: effectiveWid, intakeBatchId: ctx.intakeBatchId, folderId: fid, globalFallbackSerpPins: folderFallbackTopN })
    : null;

  const folderPaused = isCampaignFolderMetadataPaused(folderMeta);
  let expansionTargetRows = [];
  let expansionCountry = 'US';
  let expansionSummary = null;
  if (ctx.runExpansionEnabled && effectiveWid !== null && !folderPaused) {
    const candidateTargets = batchFolderInfo ? batchFolderInfo.batchRows : [];
    if (!batchFolderInfo) {
      for (const kwStr of ctx.commaKeywords) {
        const ensured = await ctx.ensureKeywordRow(sql, kwStr, ctx.maxSerpPins || folderFallbackTopN, effectiveWid);
        if (ensured) candidateTargets.push(ensured);
      }
    }
    const expCfg = resolveStage0ExpansionConfig(ctx.env, candidateTargets, effectiveWid, ctx.intakeBatchId);
    const targetExpRows = Array.isArray(expCfg.eligibleRows) ? expCfg.eligibleRows : candidateTargets;
    if (expCfg.shouldRun && targetExpRows.length > 0) {
      expansionTargetRows = targetExpRows;
      expansionCountry = expCfg.country;
      expansionSummary = { enabled: true, deferred_to_stage1: true, target_count: expansionTargetRows.length, country: expansionCountry };
    }
  }

  const hasExpansionTargets = expansionTargetRows.length > 0;
  if (folderPaused || (!effectiveSerpEnabled && !velocityEnabled && !hasExpansionTargets)) {
    console.log(`\n  [!] GUARD: ${redactFolder(folderRow.name, { id: fid, env: ctx.env })} has crawling paused or disabled.`);
    await ctx.emitEmptyOutputs(mode);
    appendStepSummary(
      `## 🚀 Stage 0: Dynamic Fleet Orchestrator & Dispatcher\n\n> **Folder**: \`Folder #${fid}\` | **Status**: \`PAUSED\`\n\nCrawlers are paused or disabled for this folder. Emitted 0 tasks.\n`,
      ctx.stepSummaryPath
    );
    return { earlyResult: { mode, taskCount: 0, matrixTasks: [], paused: true, expansionSummary } };
  }

  const resolvedMaxSerpPins = ctx.explicitEnvSerpPins !== null ? String(ctx.explicitEnvSerpPins) : '';
  const resolvedMaxCatalogInspect = (!ctx.envCatalogInspect && folderMeta.max_catalog_inspect !== undefined)
    ? Math.max(0, parseInt(folderMeta.max_catalog_inspect, 10))
    : ctx.maxCatalogInspect;
  const scopedTerms = !ctx.intakeBatchId && !ctx.isSweepAll && ctx.commaKeywords.length > 0 ? ctx.commaKeywords : null;
  const [folderKeywords, folderVelocityKeywords] = batchFolderInfo
    ? [effectiveSerpEnabled ? batchFolderInfo.serpTargetRows : [], velocityEnabled ? batchFolderInfo.velocityTargetRows : []]
    : await fetchFolderKeywordsForDispatch(sql, { folderId: fid, scopedTerms, effectiveSerpEnabled, velocityEnabled });
  console.log(`  [+] Target Folder: ${redactFolder(folderRow.name, { id: folderRow.id, env: ctx.env })} | ${folderKeywords.length} SERP-active / ${folderVelocityKeywords.length} velocity-active / ${expansionTargetRows.length} expansion keyword(s) | Default Top-N=${folderFallbackTopN}`);

  if (
    !hasExpansionTargets &&
    (((!ctx.isSweepAll || Boolean(ctx.intakeBatchId)) && folderKeywords.length === 0 && folderVelocityKeywords.length === 0) ||
      (!velocityEnabled && folderKeywords.length === 0))
  ) {
    await ctx.emitEmptyOutputs(mode);
    return { earlyResult: { mode, taskCount: 0, matrixTasks: [], expansionSummary } };
  }

  const existingFolderPins = velocityEnabled
    ? await fetchFolderExistingPinCount(sql, { folderId: fid, workspaceId: folderRow.workspace_id })
    : 0;
  const serpPinBudget = effectiveSerpEnabled
    ? folderKeywords.reduce((sum, k) => sum + clampSerpTopN(ctx.explicitEnvSerpPins ?? k.effective_serp_top_n ?? k.target_pin_count, folderFallbackTopN) * 2, 0)
    : 0;
  const folderItemCount = Math.max(folderKeywords.length, folderVelocityKeywords.length, expansionTargetRows.length);
  const rawLaneBudget = resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: ctx.env?.TRIGGER_SOURCE || '', keywordCount: folderItemCount, env: ctx.env });
  const laneBudget = ctx.applyOvernightBudgetCap ? await ctx.applyOvernightBudgetCap(rawLaneBudget) : rawLaneBudget;
  const phase1aItems = Math.max(folderKeywords.length, expansionTargetRows.length);
  const rawPhase1aWorkers = phase1aItems > 0
    ? Math.min(phase1aItems, resolveDynamicFleetWorkerCount({ itemCount: phase1aItems, effectivePinWorkload: serpPinBudget + expansionTargetRows.length * 10, maxWorkers: laneBudget.maxShards, env: ctx.env }))
    : 0;
  const phase1aWorkers = rawPhase1aWorkers > 0
    ? await resolvePhase1ACookieAwareCap(sql, { plannedShards: rawPhase1aWorkers, workspaceId: effectiveWid, serpKeywordIds: folderKeywords.map((k) => k.id) })
    : 0;
  const hasPhase1bWork = velocityEnabled && (folderVelocityKeywords.length > 0 || existingFolderPins > 0 || folderKeywords.length > 0);
  const phase1bWorkers = hasPhase1bWork
    ? resolveDynamicFleetWorkerCount({ itemCount: Math.max(folderVelocityKeywords.length, folderKeywords.length), effectivePinWorkload: existingFolderPins + serpPinBudget, maxWorkers: laneBudget.maxShards, env: ctx.env })
    : 0;
  const folderTopNLabel = `Top ${ctx.explicitEnvSerpPins ?? folderFallbackTopN}`;
  const commonArgs = {
    mode, itemCount: folderItemCount, hasDurableDbReloadKey: ctx.isSweepAll || Boolean(ctx.intakeBatchId),
    intakeBatchId: ctx.intakeBatchId, isSweepAll: ctx.isSweepAll, ciRedact: ctx.ciRedact, commaKeywords: ctx.commaKeywords,
    workspaceIdStr: String(folderRow.workspace_id), expansionCountry, resolvedMaxSerpPins, resolvedMaxCatalogInspect
  };
  const mkExtra = (total, extraTag) => ({ w, serpChunk, expChunk }) => ({
    folder_id: fid,
    folder_name: `Folder #${fid}`,
    display_label: formatOpaqueShardLabel({
      slot: w + 1, total, entityLabel: 'Folder', entityId: fid, count: serpChunk.length || expChunk.length,
      unit: 'kw', extra: serpChunk.length > 0 ? folderTopNLabel : (expChunk.length > 0 ? 'Expand' : extraTag)
    }),
    keyword: `Folder #${fid}`
  });

  const phase1aMatrixTasks = phase1aWorkers > 0
    ? ctx.buildBoundedShardedTasks({
        ...commonArgs, workerCount: phase1aWorkers, serpRows: folderKeywords, velocityRows: [],
        expansionRows: expansionTargetRows, hasExpansionTargets, enableSerpHarvest: effectiveSerpEnabled,
        buildExtraFields: mkExtra(phase1aWorkers, folderTopNLabel)
      })
    : [];
  const matrixTasks = phase1bWorkers > 0
    ? ctx.buildBoundedShardedTasks({
        ...commonArgs, workerCount: phase1bWorkers, serpRows: [], velocityRows: folderVelocityKeywords,
        expansionRows: [], hasExpansionTargets: false, enableSerpHarvest: false,
        buildExtraFields: mkExtra(phase1bWorkers, 'Velocity')
      })
    : [];

  return {
    earlyResult: null, mode, phase1aMatrixTasks, matrixTasks, laneBudget, expansionSummary,
    manifestPayload: {
      workspaceId: effectiveWid, folderId: fid, intakeBatchId: ctx.intakeBatchId,
      serpKeywordIds: folderKeywords.map((k) => k.id),
      velocityKeywordIds: folderVelocityKeywords.map((k) => k.id),
      expansionKeywordIds: expansionTargetRows.map((k) => k.id)
    },
    summaryDetails: {
      mode: 'Folder Cluster Two-Job Distributed SERP & Pin Partition',
      folderName: `Folder #${fid}`, folderId: fid, keywordsCount: folderKeywords.length,
      keywordIds: folderKeywords.map((k) => k.id), runnersAssigned: Math.max(phase1aMatrixTasks.length, matrixTasks.length)
    }
  };
}
