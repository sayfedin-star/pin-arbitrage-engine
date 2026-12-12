/**
 * scripts/lib/keyword-fleet-dispatch-modes.mjs
 *
 * Mode C (`folder_pin_partition`) and Mode B (`pin_partition`) dispatchers
 * extracted from `scripts/lib/keyword-fleet-dispatch.mjs`.
 */

import { parseJsonObject } from '../../src/utils.mjs';
import { isCampaignFolderMetadataPaused } from '../../src/lib/sql-guards.mjs';
import {
  appendStepSummary,
  resolveDynamicFleetWorkerCount,
  shouldUseCompactMatrix,
  COMPACT_MATRIX_BYTE_THRESHOLD
} from './fleet-runner.mjs';
import { formatOpaqueShardLabel, redactKeyword, redactFolder } from '../../src/lib/ci-redaction.mjs';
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
  const folderPaused = isCampaignFolderMetadataPaused(folderMeta);
  let expansionTargetRows = [];
  let expansionCountry = 'US';
  let shouldRunExpansion = false;
  if (runExpansionEnabled && effectiveWid !== null && !folderPaused) {
    let candidateTargets = [];
    if (batchFolderInfo) {
      candidateTargets = batchFolderInfo.batchRows;
    } else {
      for (const kwStr of commaKeywords) {
        const ensured = await ensureKeywordRow(sql, kwStr, maxSerpPins || folderFallbackTopN, effectiveWid);
        if (ensured) candidateTargets.push(ensured);
      }
    }
    const expCfg = resolveStage0ExpansionConfig(env, candidateTargets, effectiveWid, intakeBatchId);
    if (expCfg.shouldRun && candidateTargets.length > 0) {
      expansionTargetRows = candidateTargets;
      expansionCountry = expCfg.country;
      shouldRunExpansion = true;
      expansionSummary = {
        enabled: true,
        deferred_to_stage1: true,
        target_count: expansionTargetRows.length,
        country: expansionCountry
      };
    }
  }

  const hasExpansionTargets = shouldRunExpansion && expansionTargetRows.length > 0;
  if (folderPaused || (!effectiveSerpEnabled && !velocityEnabled && !hasExpansionTargets)) {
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
  console.log(`  [+] Target Folder: ${redactFolder(folderRow.name, { id: folderRow.id, env })} | ${folderKeywords.length} SERP-active / ${folderVelocityKeywords.length} velocity-active / ${expansionTargetRows.length} expansion keyword(s) | Default Top-N=${folderFallbackTopN}`);

  if (
    !hasExpansionTargets &&
    (
      ((!isSweepAll || Boolean(intakeBatchId)) && folderKeywords.length === 0 && folderVelocityKeywords.length === 0) ||
      (!velocityEnabled && folderKeywords.length === 0)
    )
  ) {
    await emitEmptyOutputs(mode);
    return { earlyResult: { mode, taskCount: 0, matrixTasks: [], expansionSummary } };
  }

  const existingFolderPins = velocityEnabled
    ? await fetchFolderExistingPinCount(sql, { folderId: fid, workspaceId: folderRow.workspace_id })
    : 0;
  const serpPinBudget = effectiveSerpEnabled
    ? folderKeywords.reduce((sum, k) => sum + clampSerpTopN(explicitEnvSerpPins ?? k.effective_serp_top_n ?? k.target_pin_count, folderFallbackTopN) * 2, 0)
    : 0;
  const folderItemCount = Math.max(folderKeywords.length, folderVelocityKeywords.length, expansionTargetRows.length);
  const effectivePinWorkload = existingFolderPins + serpPinBudget;
  const numWorkers = resolveDynamicFleetWorkerCount({
    itemCount: folderItemCount,
    effectivePinWorkload,
    env
  });
  const folderTopNLabel = `Top ${explicitEnvSerpPins ?? folderFallbackTopN}`;
  const hasDurableDbReloadKey = isSweepAll || Boolean(intakeBatchId);
  const buildModeCTasks = (compact, { deduplicateAllSerp = false } = {}) => {
    const omitIdLists = compact && hasDurableDbReloadKey;
    const velocityIdsCsv = omitIdLists ? '' : folderVelocityKeywords.map((k) => k.id).join(',');
    const allFolderSerpIdsCsv = (omitIdLists || deduplicateAllSerp) ? '' : folderKeywords.map((k) => k.id).join(',');
    const allKeywordIdsCsv = compact ? '' : velocityIdsCsv;
    return Array.from({ length: numWorkers }, (_, idx) => {
      const assignedKeywords = folderKeywords.filter((_, kIdx) => kIdx % numWorkers === idx);
      const assignedCsv = omitIdLists ? '' : assignedKeywords.map((k) => k.id).join(',');
      const assignedExpKeywords = expansionTargetRows.filter((_, kIdx) => kIdx % numWorkers === idx);
      const assignedExpCsv = omitIdLists ? '' : assignedExpKeywords.map((k) => k.id).join(',');
      const assignedVel = folderVelocityKeywords.filter((_, kIdx) => kIdx % numWorkers === idx);
      const scopedChunkCsv = (!hasDurableDbReloadKey && !omitIdLists)
        ? Array.from(new Set([...assignedKeywords.map((k) => k.id), ...assignedVel.map((k) => k.id), ...assignedExpKeywords.map((k) => k.id)])).join(',')
        : '';
      const displayLabel = formatOpaqueShardLabel({
        slot: idx + 1,
        total: numWorkers,
        entityLabel: 'Folder',
        entityId: fid,
        count: assignedKeywords.length || assignedExpKeywords.length,
        unit: 'kw',
        extra: assignedKeywords.length > 0 ? folderTopNLabel : (assignedExpKeywords.length > 0 ? 'Expand' : folderTopNLabel)
      });
      return {
        mode: 'folder_pin_partition',
        compact_matrix: compact,
        target_keyword: (!compact && !intakeBatchId && !isSweepAll && !ciRedact) ? commaKeywords.join(',') : '',
        intake_batch_id: intakeBatchId,
        scoped_keywords: !isSweepAll || Boolean(intakeBatchId),
        scoped_keyword_ids: scopedChunkCsv,
        folder_id: fid,
        folder_name: `Folder #${fid}`,
        display_label: displayLabel,
        workspace_id: String(folderRow.workspace_id),
        keyword: `Folder #${fid}`,
        keyword_ids: assignedCsv,
        serp_keyword_ids: assignedCsv,
        all_serp_keyword_ids: allFolderSerpIdsCsv,
        velocity_keyword_ids: velocityIdsCsv,
        all_keyword_ids: allKeywordIdsCsv,
        run_expansion: hasExpansionTargets && (omitIdLists || assignedExpKeywords.length > 0),
        expansion_keyword_ids: assignedExpCsv,
        expansion_keywords_count: assignedExpKeywords.length,
        expansion_country: expansionCountry,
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
  };
  let compactMatrix = shouldUseCompactMatrix({ itemCount: folderItemCount });
  let matrixTasks = buildModeCTasks(compactMatrix);
  if (!compactMatrix && shouldUseCompactMatrix({ matrixTasks, maxBytes: COMPACT_MATRIX_BYTE_THRESHOLD })) {
    compactMatrix = true;
    matrixTasks = buildModeCTasks(true);
  }
  if (compactMatrix && !hasDurableDbReloadKey && shouldUseCompactMatrix({ matrixTasks, maxBytes: COMPACT_MATRIX_BYTE_THRESHOLD })) {
    matrixTasks = buildModeCTasks(true, { deduplicateAllSerp: true });
  }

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
  const expansionBlockedByFolder = Boolean(sw.expansionBlockedByFolder);
  const singleSerpEnabled = sw.serpAllowed && enableSerpHarvest;
  const kwRow = (!sw.foreignBlocked && ((runExpansionEnabled && !expansionBlockedByFolder && effectiveWid !== null) || (!sw.blocked && (singleSerpEnabled || sw.velocityAllowed))))
    ? await ensureKeywordRow(sql, singleKeyword, maxSerpPins || globalFallbackSerpPins, workspaceId)
    : null;

  let shouldRunExpansion = false;
  let expansionCountry = 'US';
  if (runExpansionEnabled && !expansionBlockedByFolder && effectiveWid !== null && kwRow && !sw.foreignBlocked) {
    const expCfg = resolveStage0ExpansionConfig(env, [kwRow], effectiveWid);
    if (expCfg.shouldRun) {
      shouldRunExpansion = true;
      expansionCountry = expCfg.country;
      expansionSummary = {
        enabled: true,
        deferred_to_stage1: true,
        target_count: 1,
        country: expansionCountry
      };
    }
  }

  if (sw.foreignBlocked || !kwRow || ((sw.blocked || (!singleSerpEnabled && !sw.velocityAllowed)) && !shouldRunExpansion)) {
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
  const serpPinBudget = singleSerpEnabled ? (singleKeywordTargetPins * 2) : 0;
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
      extra: singleSerpEnabled ? `Top ${singleKeywordTargetPins}` : (shouldRunExpansion && idx === 0 ? 'Expand' : `Top ${singleKeywordTargetPins}`)
    });
    const assignExpHere = Boolean(shouldRunExpansion && idx === 0);
    return {
      mode: 'pin_partition',
      compact_matrix: false,
      display_label: displayLabel,
      keyword: `Keyword #${kwRow.id}`,
      keyword_id: kwRow.id,
      workspace_id: workspaceId !== null ? String(workspaceId) : 'all',
      intake_batch_id: '',
      keyword_ids: singleSerpIdsCsv,
      serp_keyword_ids: singleSerpIdsCsv,
      velocity_keyword_ids: singleVelocityIdsCsv,
      all_keyword_ids: singleVelocityIdsCsv,
      run_expansion: assignExpHere,
      expansion_keyword_ids: assignExpHere ? String(kwRow.id) : '',
      expansion_keywords_count: assignExpHere ? 1 : 0,
      expansion_country: expansionCountry,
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
