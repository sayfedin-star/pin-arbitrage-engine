/**
 * scripts/lib/keyword-fleet-dispatch-modes.mjs
 *
 * Mode C (`folder_pin_partition`) and Mode B (`pin_partition`) dispatchers
 * extracted from `scripts/lib/keyword-fleet-dispatch.mjs`.
 */

import { parseJsonObject } from '../../src/utils.mjs';
import { isCampaignFolderMetadataPaused } from '../../src/lib/sql-guards.mjs';
import { appendStepSummary, resolveDynamicFleetWorkerCount } from './fleet-runner.mjs';
import { formatOpaqueShardLabel, redactKeyword, redactFolder } from '../../src/lib/ci-redaction.mjs';
import { runStage0KeywordExpansions } from './keyword-fleet-expansion.mjs';
import {
  clampSerpTopN,
  ensureKeywordRow,
  resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches,
  resolveKeywordEffectiveSerpTopN,
  fetchFolderRowForDispatch,
  fetchFolderKeywordsForDispatch,
  fetchFolderExistingPinCount,
  fetchKeywordExistingPinCount,
  fetchIntakeBatchKeywordsForDispatch
} from './keyword-fleet-dispatch-queries.mjs';

export async function dispatchFolderPinPartitionMode(sql, {
  rawFolderId,
  workspaceId,
  env,
  envHarvest,
  enableSerpHarvest,
  globalFallbackSerpPins,
  intakeBatchId,
  runExpansionEnabled,
  commaKeywords,
  maxSerpPins,
  explicitEnvSerpPins,
  envCatalogInspect,
  maxCatalogInspect,
  isSweepAll,
  ciRedact,
  stepSummaryPath,
  emitEmptyOutputs
}) {
  const mode = 'folder_pin_partition';
  let localEnableSerpHarvest = enableSerpHarvest;
  let expansionSummary = null;
  const fid = Number(rawFolderId);
  if (!Number.isInteger(fid) || fid <= 0) {
    throw new RangeError(`Invalid FOLDER_ID "${rawFolderId}": must be a positive integer.`);
  }

  const folderRow = await fetchFolderRowForDispatch(sql, { folderId: fid, workspaceId });
  if (!folderRow) throw new Error(`FATAL: Folder ID ${fid} not found in database.`);

  const folderMeta = parseJsonObject(folderRow.metadata, { fallback: {}, unwrapDoubleEncoded: true });
  const serpEnabled = folderRow.serp_crawl_enabled !== false;
  const velocityEnabled = folderRow.velocity_tracking_enabled !== false;
  if ((envHarvest === undefined || envHarvest === '') && folderMeta.enable_serp_harvest !== undefined) {
    localEnableSerpHarvest = Boolean(folderMeta.enable_serp_harvest);
  }
  const effectiveSerpEnabled = serpEnabled && localEnableSerpHarvest;
  const folderFallbackTopN = clampSerpTopN(folderRow.serp_top_n ?? folderRow.workspace_default_serp_top_n, globalFallbackSerpPins);

  const effectiveWid = workspaceId ?? (Number.isSafeInteger(Number(folderRow.workspace_id)) && Number(folderRow.workspace_id) > 0 ? Number(folderRow.workspace_id) : null);
  let batchFolderInfo = null;
  if (intakeBatchId && effectiveWid !== null) {
    batchFolderInfo = await fetchIntakeBatchKeywordsForDispatch(sql, {
      workspaceId: effectiveWid,
      intakeBatchId,
      folderId: fid,
      globalFallbackSerpPins: folderFallbackTopN
    });
  }
  if (runExpansionEnabled && effectiveWid !== null && !isCampaignFolderMetadataPaused(folderMeta)) {
    let expansionTargets = [];
    if (batchFolderInfo) {
      expansionTargets = batchFolderInfo.batchRows;
    } else {
      for (const kwStr of commaKeywords) {
        const ensured = await ensureKeywordRow(sql, kwStr, maxSerpPins || folderFallbackTopN, effectiveWid);
        if (ensured) expansionTargets.push(ensured);
      }
    }
    const expCfg = resolveStage0ExpansionConfig(env, expansionTargets, effectiveWid);
    if (expCfg.shouldRun && expansionTargets.length > 0) {
      expansionSummary = await runStage0KeywordExpansions(sql, {
        keywords: expansionTargets,
        workspaceId: effectiveWid,
        folderId: fid,
        country: expCfg.country
      });
    }
  }

  if (isCampaignFolderMetadataPaused(folderMeta) || (!effectiveSerpEnabled && !velocityEnabled)) {
    console.log(`\n  [!] GUARD: ${redactFolder(folderRow.name, { id: fid, env })} has crawling paused or disabled.`);
    await emitEmptyOutputs(mode);
    appendStepSummary(
      `## 🚀 Stage 0: Dynamic Fleet Orchestrator & Dispatcher\n\n> **Folder**: \`Folder #${fid}\` | **Status**: \`PAUSED\`\n\nCrawlers are paused or disabled for this folder. Emitted 0 tasks.\n`,
      stepSummaryPath
    );
    return { earlyResult: { mode, taskCount: 0, matrixTasks: [], paused: true, expansionSummary } };
  }

  const resolvedMaxSerpPins = explicitEnvSerpPins !== null ? String(explicitEnvSerpPins) : '';
  const resolvedMaxCatalogInspect = (!envCatalogInspect && folderMeta.max_catalog_inspect !== undefined)
    ? Math.max(0, parseInt(folderMeta.max_catalog_inspect, 10))
    : maxCatalogInspect;

  const scopedTerms = !intakeBatchId && !isSweepAll && commaKeywords.length > 0 ? commaKeywords : null;
  const [folderKeywords, folderVelocityKeywords] = batchFolderInfo
    ? [effectiveSerpEnabled ? batchFolderInfo.serpTargetRows : [], velocityEnabled ? batchFolderInfo.velocityTargetRows : []]
    : await fetchFolderKeywordsForDispatch(sql, {
        folderId: fid,
        scopedTerms,
        effectiveSerpEnabled,
        velocityEnabled
      });
  console.log(`  [+] Target Folder: ${redactFolder(folderRow.name, { id: folderRow.id, env })} | ${folderKeywords.length} SERP-active / ${folderVelocityKeywords.length} velocity-active keyword(s) | Default Top-N=${folderFallbackTopN}`);

  if (((!isSweepAll || Boolean(intakeBatchId)) && folderKeywords.length === 0 && folderVelocityKeywords.length === 0) || (!velocityEnabled && folderKeywords.length === 0)) {
    await emitEmptyOutputs(mode);
    return { earlyResult: { mode, taskCount: 0, matrixTasks: [], expansionSummary } };
  }

  const compactBatchMatrix = Boolean(intakeBatchId && Math.max(folderKeywords.length, folderVelocityKeywords.length) > 50);
  const velocityIdsCsv = compactBatchMatrix ? '' : folderVelocityKeywords.map((k) => k.id).join(',');
  const allFolderSerpIdsCsv = compactBatchMatrix ? '' : folderKeywords.map((k) => k.id).join(',');
  const existingFolderPins = velocityEnabled
    ? await fetchFolderExistingPinCount(sql, { folderId: fid, workspaceId: folderRow.workspace_id })
    : 0;
  const serpPinBudget = effectiveSerpEnabled
    ? folderKeywords.reduce((sum, k) => sum + clampSerpTopN(explicitEnvSerpPins ?? k.effective_serp_top_n ?? k.target_pin_count, folderFallbackTopN), 0)
    : 0;
  const folderItemCount = Math.max(folderKeywords.length, folderVelocityKeywords.length);
  const effectivePinWorkload = existingFolderPins + serpPinBudget;
  const numWorkers = resolveDynamicFleetWorkerCount({
    itemCount: folderItemCount,
    effectivePinWorkload,
    env
  });
  const folderTopNLabel = `Top ${explicitEnvSerpPins ?? folderFallbackTopN}`;
  const matrixTasks = Array.from({ length: numWorkers }, (_, idx) => {
    const assignedKeywords = folderKeywords.filter((_, kIdx) => kIdx % numWorkers === idx);
    const assignedCsv = assignedKeywords.map((k) => k.id).join(',');
    const displayLabel = formatOpaqueShardLabel({
      slot: idx + 1,
      total: numWorkers,
      entityLabel: 'Folder',
      entityId: fid,
      count: assignedKeywords.length,
      unit: 'kw',
      extra: folderTopNLabel
    });
    return {
      mode: 'folder_pin_partition',
      target_keyword: (!intakeBatchId && !isSweepAll && !ciRedact) ? commaKeywords.join(',') : '',
      intake_batch_id: intakeBatchId,
      scoped_keywords: !isSweepAll || Boolean(intakeBatchId),
      folder_id: fid,
      folder_name: `Folder #${fid}`,
      display_label: displayLabel,
      workspace_id: String(folderRow.workspace_id),
      keyword: `Folder #${fid}`,
      keyword_ids: assignedCsv,
      serp_keyword_ids: assignedCsv,
      all_serp_keyword_ids: allFolderSerpIdsCsv,
      velocity_keyword_ids: velocityIdsCsv,
      all_keyword_ids: velocityIdsCsv,
      keywords_count: assignedKeywords.length,
      worker_index: idx,
      worker_slot: idx + 1,
      worker_total: numWorkers,
      max_pins: resolvedMaxSerpPins,
      max_serp_pins: resolvedMaxSerpPins,
      max_catalog_inspect: resolvedMaxCatalogInspect,
      enable_serp_harvest: folderKeywords.length > 0 ? effectiveSerpEnabled : false
    };
  });

  const summaryDetails = {
    mode: 'Folder Cluster True Distributed SERP & Pin Partition',
    folderName: `Folder #${fid}`,
    folderId: fid,
    keywordsCount: folderKeywords.length,
    keywordIds: folderKeywords.map((k) => k.id),
    runnersAssigned: matrixTasks.length
  };

  return { earlyResult: null, mode, matrixTasks, summaryDetails, expansionSummary };
}

export async function dispatchSinglePinPartitionMode(sql, {
  commaKeywords,
  workspaceId,
  enableSerpHarvest,
  runExpansionEnabled,
  maxSerpPins,
  globalFallbackSerpPins,
  env,
  explicitEnvSerpPins,
  maxCatalogInspect,
  emitEmptyOutputs
}) {
  const mode = 'pin_partition';
  let expansionSummary = null;
  const singleKeyword = commaKeywords[0];
  const effectiveWid = workspaceId;
  const sw = await resolveKeywordCampaignSwitches(sql, singleKeyword, workspaceId);
  const singleSerpEnabled = sw.serpAllowed && enableSerpHarvest;
  const kwRow = (!sw.foreignBlocked && ((runExpansionEnabled && effectiveWid !== null) || (!sw.blocked && (singleSerpEnabled || sw.velocityAllowed))))
    ? await ensureKeywordRow(sql, singleKeyword, maxSerpPins || globalFallbackSerpPins, workspaceId)
    : null;

  if (runExpansionEnabled && effectiveWid !== null && kwRow && !sw.foreignBlocked) {
    const expCfg = resolveStage0ExpansionConfig(env, [kwRow], effectiveWid);
    if (expCfg.shouldRun) {
      expansionSummary = await runStage0KeywordExpansions(sql, {
        keywords: [kwRow],
        workspaceId: effectiveWid,
        folderId: null,
        country: expCfg.country
      });
    }
  }

  if (sw.blocked || (!singleSerpEnabled && !sw.velocityAllowed) || !kwRow) {
    await emitEmptyOutputs(mode);
    return {
      earlyResult: {
        mode,
        taskCount: 0,
        matrixTasks: [],
        paused: true,
        blocked: Boolean(sw.blocked),
        foreignBlocked: Boolean(sw.foreignBlocked),
        expansionSummary
      }
    };
  }

  const inheritedTopN = await resolveKeywordEffectiveSerpTopN(sql, kwRow.id, globalFallbackSerpPins, { workspaceId });
  const singleKeywordTargetPins = explicitEnvSerpPins !== null ? explicitEnvSerpPins : inheritedTopN;
  const singleDispatchedMaxPins = explicitEnvSerpPins !== null
    ? String(explicitEnvSerpPins)
    : (workspaceId !== null ? String(singleKeywordTargetPins) : '');
  const existingKwPins = sw.velocityAllowed
    ? await fetchKeywordExistingPinCount(sql, { keywordId: kwRow.id, workspaceId })
    : 0;
  const serpPinBudget = singleSerpEnabled ? singleKeywordTargetPins : 0;
  const effectivePinWorkload = existingKwPins + serpPinBudget;
  const numWorkers = resolveDynamicFleetWorkerCount({
    itemCount: 1,
    effectivePinWorkload,
    env
  });
  const singleSerpIdsCsv = singleSerpEnabled ? String(kwRow.id) : '';
  const singleVelocityIdsCsv = sw.velocityAllowed ? String(kwRow.id) : '';

  const matrixTasks = Array.from({ length: numWorkers }, (_, idx) => {
    const displayLabel = formatOpaqueShardLabel({
      slot: idx + 1,
      total: numWorkers,
      entityLabel: 'Keyword',
      entityId: kwRow.id,
      extra: `Top ${singleKeywordTargetPins}`
    });
    return {
      mode: 'pin_partition',
      display_label: displayLabel,
      keyword: `Keyword #${kwRow.id}`,
      keyword_id: kwRow.id,
      workspace_id: workspaceId !== null ? String(workspaceId) : 'all',
      intake_batch_id: '',
      keyword_ids: singleSerpIdsCsv,
      serp_keyword_ids: singleSerpIdsCsv,
      velocity_keyword_ids: singleVelocityIdsCsv,
      all_keyword_ids: singleVelocityIdsCsv,
      worker_index: idx,
      worker_slot: idx + 1,
      worker_total: numWorkers,
      max_pins: singleDispatchedMaxPins,
      max_serp_pins: singleDispatchedMaxPins,
      max_catalog_inspect: maxCatalogInspect,
      enable_serp_harvest: singleSerpEnabled
    };
  });

  const summaryDetails = {
    mode: 'Single-Keyword Distributed Pin Partition',
    keyword: redactKeyword(kwRow.keyword, { id: kwRow.id, force: true }),
    keywordId: kwRow.id,
    runnersAssigned: matrixTasks.length
  };

  return { earlyResult: null, mode, matrixTasks, summaryDetails, expansionSummary };
}
