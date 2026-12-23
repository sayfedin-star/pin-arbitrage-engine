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
import {
  applyCookieAwareShardCap,
  getWorkspaceCookiePoolSummary
} from '../../src/modules/workspaces/cookie-pool.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  isCampaignFolderMetadataPaused
} from '../../src/lib/sql-guards.mjs';
import { formatOpaqueShardLabel, redactFolder } from '../../src/lib/ci-redaction.mjs';
import { parseBoolFlag, resolveOptionAShardCount, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { resolveFleetLaneBudget } from './fleet-lane-budget.mjs';
import {
  resolveStage0ExpansionConfig,
  computePhase1BWorkloadPlan
} from './keyword-fleet-dispatch-config.mjs';
import { countDueVelocityPins } from './keyword-fleet-resume.mjs';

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
            (wk.last_crawled_at IS NULL) AS is_uncrawled,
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

  const todayUtcIso = new Date().toISOString().slice(0, 10);
  const forceRefresh = Boolean(ctx.forceRefresh ?? (parseBoolFlag(ctx.env?.FORCE_REFRESH, false) || parseBoolFlag(ctx.env?.FORCE_DEEP_REFRESH, false)));
  const existingDuePinsToday = velocityEnabled
    ? await countDueVelocityPins(sql, {
        todayUtcIso,
        workspaceId: effectiveWid,
        folderId: fid,
        targetKeyword: scopedTerms ? scopedTerms.join(',') : '',
        intakeBatchId: ctx.intakeBatchId,
        velocityKeywordIds: folderVelocityKeywords.map((k) => k.id),
        forceRefresh
      })
    : 0;
  const folderItemCount = Math.max(folderKeywords.length, folderVelocityKeywords.length, expansionTargetRows.length);
  const rawLaneBudget = resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: ctx.env?.TRIGGER_SOURCE || '', keywordCount: folderItemCount, env: ctx.env });
  const laneBudget = ctx.applyOvernightBudgetCap ? await ctx.applyOvernightBudgetCap(rawLaneBudget) : rawLaneBudget;
  const phase1aItems = Math.max(folderKeywords.length, expansionTargetRows.length);
  const rawPhase1aWorkers = phase1aItems > 0
    ? Math.min(phase1aItems, resolveOptionAShardCount({
        workload: phase1aItems,
        itemsPerShard: 25,
        minShards: 1,
        maxShards: laneBudget.maxShards
      }))
    : 0;
  const phase1aWorkers = rawPhase1aWorkers > 0
    ? Math.min(phase1aItems, await resolvePhase1ACookieAwareCap(sql, { plannedShards: rawPhase1aWorkers, workspaceId: effectiveWid, serpKeywordIds: folderKeywords.map((k) => k.id) }))
    : 0;
  const phase1bPlan = velocityEnabled
    ? computePhase1BWorkloadPlan({
        existingDuePinsToday,
        enableSerpHarvest: effectiveSerpEnabled,
        serpTargetRows: folderKeywords,
        velocityTargetRows: folderVelocityKeywords,
        explicitEnvSerpPins: ctx.explicitEnvSerpPins,
        fallbackTopN: folderFallbackTopN,
        maxShards: laneBudget.maxShards
      })
    : { shardCount: 0 };
  const phase1bWorkers = phase1bPlan.shardCount;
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
