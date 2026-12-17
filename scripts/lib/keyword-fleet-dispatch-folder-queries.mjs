/**
 * scripts/lib/keyword-fleet-dispatch-folder-queries.mjs
 *
 * Stage 0 keyword fleet helper parsers, standalone velocity counters,
 * folder-scoped keyword dispatch queries, and Mode C (`folder_pin_partition`) dispatcher.
 * Re-exported via `scripts/lib/keyword-fleet-dispatch-queries.mjs`.
 */

import { parseJsonObject } from '../../src/utils.mjs';
import { clampSerpTopN } from '../../src/lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { buildCampaignPinMembershipUnionSql } from '../../src/modules/workspaces/campaign-scope-sql.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  isCampaignFolderMetadataPaused,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { formatOpaqueShardLabel, redactFolder } from '../../src/lib/ci-redaction.mjs';
import { isPlainObject, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { appendStepSummary, resolveDynamicFleetWorkerCount } from './fleet-runner.mjs';

export function resolveStage0ExpansionConfig(env = {}, keywordRows = [], effectiveWid = null, intakeBatchId = null) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  const validWid = toPositiveIntOrNull(effectiveWid);
  const widKey = validWid !== null ? `intake_ws_${validWid}` : null;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const rows = Array.isArray(keywordRows) ? keywordRows : [];
  const intakeEntries = [];

  for (const row of rows) {
    let entry = null;
    if (cleanBatchId) {
      const wkMeta = parseJsonObject(row?.wk_metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const wkBatch = isPlainObject(wkMeta?.intake_batches) ? wkMeta.intake_batches[cleanBatchId] : null;
      if (isPlainObject(wkBatch)) {
        entry = wkBatch;
      } else if (widKey) {
        const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
        const tkBatches = tkMeta?.[widKey]?.batches;
        const tkBatch = isPlainObject(tkBatches) ? tkBatches[cleanBatchId] : null;
        if (isPlainObject(tkBatch)) entry = tkBatch;
      }
    }
    if (!entry && widKey) {
      const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const legacy = tkMeta?.[widKey];
      if (isPlainObject(legacy)) entry = legacy;
    }
    if (entry) intakeEntries.push(entry);
  }

  let shouldRun = true;
  if (explicitEnv === 'true' || explicitEnv === 'false' || explicitEnv === '1' || explicitEnv === '0') {
    shouldRun = explicitEnv !== 'false' && explicitEnv !== '0';
  } else if (intakeEntries.length > 0) {
    const hasTrue = intakeEntries.some((m) => m.run_expansion === true);
    const hasFalse = intakeEntries.some((m) => m.run_expansion === false);
    if (hasFalse && !hasTrue) shouldRun = false;
  }

  const envCountry = String(env?.TREND_COUNTRY ?? '').trim().toUpperCase();
  const metaCountry = intakeEntries
    .map((m) => String(m?.country ?? '').trim().toUpperCase())
    .find((c) => /^[A-Z]{2}$/.test(c));
  const country = (/^[A-Z]{2}$/.test(envCountry) ? envCountry : '') || metaCountry || 'US';
  return { shouldRun, country };
}

export async function fetchStandaloneVelocityCounts(sql, workspaceId = null) {
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const hasWid = workspaceId !== null;
  const kfWidClause = hasWid ? sql`AND kf.workspace_id = ${workspaceId}` : sql``;
  const wwWidClause = hasWid ? sql`AND ww.workspace_id = ${workspaceId}` : sql``;
  const wnpWidClause = hasWid ? sql`AND wnp.workspace_id = ${workspaceId}` : sql``;
  const wctpWidClause = hasWid ? sql`AND wctp.workspace_id = ${workspaceId}` : sql``;

  const [
    trackedCntRows,
    watchlistCntRows,
    newbornCntRows,
    creatorTrackedCntRows,
    fullSweepBoardCntRows
  ] = await Promise.all([
    sql`
      SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE
        ${kfWidClause}
        AND ${liveUmpSql}
        AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
    `,
    sql`
      SELECT COUNT(DISTINCT ww.entity_key)::int AS total
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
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
      LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.stage <> 'discarded'
        ${wnpWidClause}
        AND ${liveUmpSql}
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
    `,
    sql`
      SELECT COUNT(DISTINCT wctp.pin_id)::int AS total
      FROM public.workspace_creator_tracked_pins wctp
      INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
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
       AND LOWER(ww.entity_key) = LOWER(cp.username)
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      LEFT JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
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
  const rows = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int AS total
    FROM keyword_serp_positions ksp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ANY(${cleanIds}::int[])
      AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid}::int)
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

async function fetchFolderKeywordsForDispatch(sql, {
  folderId,
  scopedTerms = null,
  effectiveSerpEnabled = true,
  velocityEnabled = true
}) {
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

export async function fetchFolderExistingPinCount(sql, { folderId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !folderId) return 0;
  const wid = toPositiveIntOrNull(workspaceId);
  const fpSubquery = wid !== null
    ? buildCampaignPinMembershipUnionSql(sql, { fid: folderId, wid, surface: 'all', includeRelated: true })
    : sql`
        SELECT ksp.pin_id
        FROM keyword_serp_positions ksp
        JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kfi.folder_id = ${folderId}
          AND kfi.is_active = TRUE
          AND ksp.workspace_id = kf.workspace_id
        UNION
        SELECT ctp.pin_id
        FROM campaign_tracked_pins ctp
        WHERE ctp.folder_id = ${folderId}
          AND ctp.is_active = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM campaign_dismissed_pins cdp
            WHERE cdp.workspace_id = ctp.workspace_id AND cdp.folder_id = ctp.folder_id AND cdp.pin_id = ctp.pin_id
          )
        UNION
        SELECT wnp.pin_id
        FROM workspace_newborn_pins wnp
        WHERE wnp.folder_id = ${folderId}
          AND wnp.stage <> 'discarded'
          AND NOT EXISTS (
            SELECT 1 FROM campaign_dismissed_pins cdp
            WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = wnp.folder_id AND cdp.pin_id = wnp.pin_id
          )
      `;
  const rows = await sql`
    SELECT COUNT(DISTINCT fp.pin_id)::int AS total
    FROM (${fpSubquery}) fp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = fp.pin_id
    WHERE ${liveMasterPinPredicateSql(sql, 'ump')};
  `;
  return Number(rows?.[0]?.total || 0);
}

export async function fetchKeywordExistingPinCount(sql, { keywordId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !keywordId) return 0;
  const wid = toPositiveIntOrNull(workspaceId);
  const rows = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int AS total
    FROM keyword_serp_positions ksp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${keywordId}
      AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid}::int)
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
    ? await ctx.fetchIntakeBatchKeywordsForDispatch(sql, {
        workspaceId: effectiveWid,
        intakeBatchId: ctx.intakeBatchId,
        folderId: fid,
        globalFallbackSerpPins: folderFallbackTopN
      })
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
    if (expCfg.shouldRun && candidateTargets.length > 0) {
      expansionTargetRows = candidateTargets;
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
  const numWorkers = resolveDynamicFleetWorkerCount({ itemCount: folderItemCount, effectivePinWorkload: existingFolderPins + serpPinBudget, env: ctx.env });
  const folderTopNLabel = `Top ${ctx.explicitEnvSerpPins ?? folderFallbackTopN}`;

  const matrixTasks = ctx.buildBoundedShardedTasks({
    mode,
    workerCount: numWorkers,
    itemCount: folderItemCount,
    hasDurableDbReloadKey: ctx.isSweepAll || Boolean(ctx.intakeBatchId),
    serpRows: folderKeywords,
    velocityRows: folderVelocityKeywords,
    expansionRows: expansionTargetRows,
    intakeBatchId: ctx.intakeBatchId,
    isSweepAll: ctx.isSweepAll,
    ciRedact: ctx.ciRedact,
    commaKeywords: ctx.commaKeywords,
    workspaceIdStr: String(folderRow.workspace_id),
    hasExpansionTargets,
    expansionCountry,
    resolvedMaxSerpPins,
    resolvedMaxCatalogInspect,
    enableSerpHarvest: effectiveSerpEnabled,
    buildExtraFields: ({ w, serpChunk, expChunk }) => ({
      folder_id: fid,
      folder_name: `Folder #${fid}`,
      display_label: formatOpaqueShardLabel({
        slot: w + 1,
        total: numWorkers,
        entityLabel: 'Folder',
        entityId: fid,
        count: serpChunk.length || expChunk.length,
        unit: 'kw',
        extra: serpChunk.length > 0 ? folderTopNLabel : (expChunk.length > 0 ? 'Expand' : folderTopNLabel)
      }),
      keyword: `Folder #${fid}`
    })
  });

  return {
    earlyResult: null,
    mode,
    matrixTasks,
    expansionSummary,
    summaryDetails: {
      mode: 'Folder Cluster True Distributed SERP & Pin Partition',
      folderName: `Folder #${fid}`,
      folderId: fid,
      keywordsCount: folderKeywords.length,
      keywordIds: folderKeywords.map((k) => k.id),
      runnersAssigned: matrixTasks.length
    }
  };
}
