/**
 * scripts/lib/keyword-fleet-dispatch.mjs
 *
 * Stage 0 Intelligent Dynamic 20-Runner Fleet Dispatcher (Modes A / B / C, `< 500 LOC`).
 * - Executes zero-cookie Stage 0 4-source keyword expansion (`keyword-fleet-expansion.mjs`) on GHA.
 * - Gates SERP vs Velocity campaign switches via `activeSerpCampaignFilterSql` & `activeVelocityCampaignFilterSql`.
 * - Inherits SERP Top-N via `COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)`.
 */

import { clampSerpQuota } from '../../src/modules/keywords/service.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  writeGitHubOutput,
  appendStepSummary,
  resolveDynamicFleetWorkerCount,
  shouldUseCompactMatrix,
  serializeFleetMatrixJson,
  COMPACT_MATRIX_BYTE_THRESHOLD
} from './fleet-runner.mjs';
import { isCiRedactionEnabled, formatOpaqueShardLabel } from '../../src/lib/ci-redaction.mjs';
import { buildDispatchStepSummary } from './keyword-fleet-reports.mjs';
import {
  clampSerpTopN, parseOptionalWorkspaceId, ensureKeywordRow, resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches, fetchActiveSerpKeywords,
  fetchActiveVelocityKeywords, fetchStandaloneVelocityCounts,
  fetchVelocityKeywordsExistingPinCount,
  fetchIntakeBatchKeywordsForDispatch
} from './keyword-fleet-dispatch-queries.mjs';
import {
  dispatchFolderPinPartitionMode,
  dispatchSinglePinPartitionMode
} from './keyword-fleet-dispatch-modes.mjs';

/**
 * Stage 0: Intelligent Dynamic Fleet Dispatcher (20-Runner Matrix)
 */
export async function runKeywordFleetDispatch({ sql, env = process.env }) {
  const rawTargetKeyword = String(env.TARGET_KEYWORD || '').trim();
  const rawFolderId = String(env.FOLDER_ID || '').trim();
  const parsedWid = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const batchCheck = validateIntakeBatchId(env.INTAKE_BATCH_ID || '', parsedWid);
  if (!batchCheck.ok) {
    throw new RangeError(batchCheck.message);
  }
  const intakeBatchId = batchCheck.batchId;
  const workspaceId = parsedWid ?? batchCheck.batchWorkspaceId;
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;
  const githubOutputPath = env.GITHUB_OUTPUT || null;

  console.log('=== KEYWORD INTELLIGENCE & VELOCITY FLEET DISPATCHER (20-RUNNER) ===');

  const wsSettings = workspaceId !== null ? await getWorkspaceSettings(sql, workspaceId) : null;
  const envHarvest = env.ENABLE_SERP_HARVEST?.trim();
  let enableSerpHarvest = (envHarvest !== undefined && envHarvest !== '')
    ? (envHarvest === 'true' || envHarvest === '1')
    : true;

  const envSerpPins = env.MAX_SERP_PINS?.trim() || env.MAX_PINS?.trim();
  let explicitEnvSerpPins = null;
  if (envSerpPins) {
    const parsedPins = Number(envSerpPins);
    if (!Number.isFinite(parsedPins) || parsedPins <= 0) {
      throw new RangeError(`Invalid MAX_SERP_PINS "${envSerpPins}": must be a positive number.`);
    }
    explicitEnvSerpPins = clampSerpQuota(parsedPins);
  }
  const globalFallbackSerpPins = clampSerpTopN(wsSettings?.default_serp_top_n, 25);
  const maxSerpPins = explicitEnvSerpPins ?? globalFallbackSerpPins;

  const envCatalogInspect = env.MAX_CATALOG_INSPECT?.trim();
  let maxCatalogInspect = 0;
  if (envCatalogInspect !== undefined && envCatalogInspect !== '') {
    const parsedInspect = Number(envCatalogInspect);
    if (!Number.isFinite(parsedInspect) || parsedInspect < 0) {
      throw new RangeError(`Invalid MAX_CATALOG_INSPECT "${envCatalogInspect}": must be a non-negative integer.`);
    }
    maxCatalogInspect = Math.floor(parsedInspect);
  }

  const isSweepAll = !intakeBatchId && (!rawTargetKeyword || rawTargetKeyword.toLowerCase() === 'all' || rawTargetKeyword.toLowerCase() === 'cron' || rawTargetKeyword.toLowerCase() === '*');
  const commaKeywords = rawTargetKeyword.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const ciRedact = isCiRedactionEnabled(env);
  const targetInputLog = intakeBatchId
    ? `<INTAKE_BATCH:${intakeBatchId}>`
    : (isSweepAll
      ? (rawTargetKeyword || '<EMPTY: ALL ACTIVE KEYWORDS>')
      : (ciRedact ? `[redacted: ${commaKeywords.length} keyword(s)]` : rawTargetKeyword));

  console.log(`[Config] Target Input:       "${targetInputLog}"`);
  console.log(`[Config] Folder ID:          "${rawFolderId || '<NONE>'}"`);
  console.log(`[Config] Workspace Scope:    "${workspaceId ?? 'all'}"`);
  console.log(`[Config] Intake Batch ID:    "${intakeBatchId || '<NONE>'}"`);
  console.log(`[Config] SERP Harvest Quota: ${explicitEnvSerpPins !== null ? `${explicitEnvSerpPins} pins (explicit override)` : `Per-Keyword DB target (workspace default: ${globalFallbackSerpPins} pins)`} (${enableSerpHarvest ? 'ENABLED' : 'DISABLED: AUDIT ONLY'})`);
  console.log(`[Config] Catalog Inspect:    ${maxCatalogInspect === 0 ? 'UNLIMITED / ALL PINS' : maxCatalogInspect + ' pins'}`);

  const explicitExpOff = ['false', '0'].includes(String(env.RUN_KEYWORD_EXPANSION || '').trim().toLowerCase());
  const runExpansionEnabled = (Boolean(intakeBatchId) || (!isSweepAll && commaKeywords.length > 0)) && !explicitExpOff;

  let mode = 'keyword_sweep';
  let matrixTasks = [];
  let summaryDetails = {};
  let expansionSummary = null;
  const emitEmptyOutputs = async (outMode) => {
    await writeGitHubOutput('mode', outMode, githubOutputPath);
    await writeGitHubOutput('task_count', '0', githubOutputPath);
    await writeGitHubOutput('matrix_tasks', '[]', githubOutputPath);
  };

  if (rawFolderId) {
    const folderOut = await dispatchFolderPinPartitionMode(sql, {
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
    });
    if (folderOut.earlyResult) return folderOut.earlyResult;
    mode = folderOut.mode;
    matrixTasks = folderOut.matrixTasks;
    summaryDetails = folderOut.summaryDetails;
    expansionSummary = folderOut.expansionSummary;
  } else if (isSweepAll || Boolean(intakeBatchId) || commaKeywords.length > 1) {
    mode = 'keyword_sweep';
    let serpTargetRows = [];
    let velocityTargetRows = [];
    let expansionTargetRows = [];
    let expansionCountry = 'US';
    let shouldRunExpansion = false;
    if (intakeBatchId) {
      const batchRes = await fetchIntakeBatchKeywordsForDispatch(sql, {
        workspaceId,
        intakeBatchId,
        folderId: null,
        globalFallbackSerpPins
      });
      serpTargetRows = batchRes.serpTargetRows;
      velocityTargetRows = batchRes.velocityTargetRows;
      if (runExpansionEnabled && workspaceId !== null && batchRes.batchRows.length > 0) {
        const expansionEligibleRows = batchRes.batchRows.filter((r) => !r.expansionBlockedByFolder);
        const expCfg = resolveStage0ExpansionConfig(env, expansionEligibleRows, workspaceId, intakeBatchId);
        if (expCfg.shouldRun && expansionEligibleRows.length > 0) {
          expansionTargetRows = expansionEligibleRows;
          expansionCountry = expCfg.country;
          shouldRunExpansion = true;
        }
      }
    } else if (commaKeywords.length > 1) {
      const effectiveWid = workspaceId;
      const expansionTargets = [];
      for (const kwStr of commaKeywords) {
        const sw = await resolveKeywordCampaignSwitches(sql, kwStr, workspaceId);
        if (sw.foreignBlocked) continue;
        const canExpandKw = runExpansionEnabled && !sw.expansionBlockedByFolder && effectiveWid !== null;
        const row = (canExpandKw || !sw.blocked)
          ? await ensureKeywordRow(sql, kwStr, maxSerpPins || globalFallbackSerpPins, workspaceId)
          : null;
        if (row && canExpandKw) expansionTargets.push(row);
        if (sw.blocked || !row) continue;
        if (sw.serpAllowed) serpTargetRows.push(row);
        if (sw.velocityAllowed) velocityTargetRows.push(row);
      }
      if (runExpansionEnabled && effectiveWid !== null && expansionTargets.length > 0) {
        const expCfg = resolveStage0ExpansionConfig(env, expansionTargets, effectiveWid);
        if (expCfg.shouldRun) {
          expansionTargetRows = expansionTargets;
          expansionCountry = expCfg.country;
          shouldRunExpansion = true;
        }
      }
    } else {
      [serpTargetRows, velocityTargetRows] = await Promise.all([
        fetchActiveSerpKeywords(sql, { workspaceId, globalFallbackSerpPins }),
        fetchActiveVelocityKeywords(sql, { workspaceId })
      ]);
    }

    if (shouldRunExpansion && expansionTargetRows.length > 0) {
      expansionSummary = {
        enabled: true,
        deferred_to_stage1: true,
        target_count: expansionTargetRows.length,
        country: expansionCountry
      };
    }

    if (!enableSerpHarvest) serpTargetRows = [];

    const standalone = isSweepAll
      ? await fetchStandaloneVelocityCounts(sql, workspaceId)
      : {
          campaignTrackedPinsCount: 0,
          watchlistPinsCount: 0,
          newbornInboxPinsCount: 0,
          creatorTrackedPinsCount: 0,
          fullSweepWatchlistBoardPinsCount: 0
        };
    const {
      campaignTrackedPinsCount,
      watchlistPinsCount,
      newbornInboxPinsCount,
      creatorTrackedPinsCount = 0,
      fullSweepWatchlistBoardPinsCount = 0
    } = standalone;
    const totalStandaloneTracked =
      campaignTrackedPinsCount +
      watchlistPinsCount +
      newbornInboxPinsCount +
      creatorTrackedPinsCount +
      fullSweepWatchlistBoardPinsCount;

    const existingSerpAndVaultPins = velocityTargetRows.length > 0
      ? await fetchVelocityKeywordsExistingPinCount(sql, {
          velocityKeywordIds: velocityTargetRows.map((r) => r.id),
          workspaceId
        })
      : 0;

    const hasExpansionTargets = shouldRunExpansion && expansionTargetRows.length > 0;
    if (serpTargetRows.length > 0 || velocityTargetRows.length > 0 || totalStandaloneTracked > 0 || hasExpansionTargets) {
      const serpDualPinBudget = serpTargetRows.reduce(
        (sum, r) => sum + clampSerpTopN(explicitEnvSerpPins ?? r.effective_serp_top_n ?? r.target_pin_count, globalFallbackSerpPins) * 2,
        0
      );
      const sweepItemCount = Math.max(serpTargetRows.length, velocityTargetRows.length, expansionTargetRows.length);
      const effectivePinWorkload = totalStandaloneTracked + existingSerpAndVaultPins + serpDualPinBudget;
      const WORKER_COUNT = resolveDynamicFleetWorkerCount({
        itemCount: sweepItemCount,
        effectivePinWorkload,
        env
      });
      const topNExtra = `Top ${explicitEnvSerpPins ?? globalFallbackSerpPins}`;
      const hasDurableDbReloadKey = isSweepAll || Boolean(intakeBatchId);
      const buildModeATasks = (compact, { deduplicateAllSerp = false } = {}) => {
        const omitIdLists = compact && hasDurableDbReloadKey;
        const velocityKeywordIdsCsv = omitIdLists ? '' : velocityTargetRows.map((r) => r.id).join(',');
        const allSerpIdsCsv = (omitIdLists || deduplicateAllSerp) ? '' : serpTargetRows.map((r) => r.id).join(',');
        const allKeywordIdsCsv = compact ? '' : velocityKeywordIdsCsv;
        const tasks = [];
        for (let w = 0; w < WORKER_COUNT; w++) {
          const serpChunk = serpTargetRows.filter((_, idx) => idx % WORKER_COUNT === w);
          const serpChunkCsv = omitIdLists ? '' : serpChunk.map((r) => r.id).join(',');
          const expChunk = expansionTargetRows.filter((_, idx) => idx % WORKER_COUNT === w);
          const expChunkCsv = omitIdLists ? '' : expChunk.map((r) => r.id).join(',');
          const velChunk = velocityTargetRows.filter((_, idx) => idx % WORKER_COUNT === w);
          const scopedChunkCsv = (!hasDurableDbReloadKey && !omitIdLists)
            ? Array.from(new Set([...serpChunk.map((r) => r.id), ...velChunk.map((r) => r.id), ...expChunk.map((r) => r.id)])).join(',')
            : '';
          const displayLabel = serpChunk.length > 0
            ? formatOpaqueShardLabel({ slot: w + 1, total: WORKER_COUNT, count: serpChunk.length, unit: 'kw', extra: topNExtra })
            : (expChunk.length > 0
              ? formatOpaqueShardLabel({ slot: w + 1, total: WORKER_COUNT, count: expChunk.length, unit: 'kw', extra: 'Expand' })
              : formatOpaqueShardLabel({
                  slot: w + 1,
                  total: WORKER_COUNT,
                  extra: velocityTargetRows.length > 0
                    ? 'Velocity'
                    : (campaignTrackedPinsCount > 0
                      ? 'Campaign Tracked'
                      : (newbornInboxPinsCount > 0
                        ? 'Newborn Inbox'
                        : (creatorTrackedPinsCount > 0 || fullSweepWatchlistBoardPinsCount > 0 ? 'Creator Pins' : 'Watchlist')))
                }));
          tasks.push({
            mode: 'keyword_sweep',
            compact_matrix: compact,
            target_keyword: isSweepAll ? 'all' : (compact || intakeBatchId || ciRedact ? '' : commaKeywords.join(',')),
            intake_batch_id: intakeBatchId,
            scoped_keywords: !isSweepAll || Boolean(intakeBatchId),
            scoped_keyword_ids: scopedChunkCsv,
            workspace_id: workspaceId !== null ? String(workspaceId) : 'all',
            display_label: displayLabel,
            keyword: displayLabel,
            keyword_id: serpChunk[0]?.id || expChunk[0]?.id || serpTargetRows[0]?.id || velocityTargetRows[0]?.id || expansionTargetRows[0]?.id || null,
            keyword_ids: serpChunkCsv,
            serp_keyword_ids: serpChunkCsv,
            all_serp_keyword_ids: allSerpIdsCsv,
            velocity_keyword_ids: velocityKeywordIdsCsv,
            all_keyword_ids: allKeywordIdsCsv,
            run_expansion: hasExpansionTargets && (omitIdLists || expChunk.length > 0),
            expansion_keyword_ids: expChunkCsv,
            expansion_keywords_count: expChunk.length,
            expansion_country: expansionCountry,
            keywords_count: serpChunk.length,
            velocity_keywords_count: velocityTargetRows.length,
            campaign_tracked_pins_count: campaignTrackedPinsCount,
            watchlist_pins_count: watchlistPinsCount,
            newborn_inbox_pins_count: newbornInboxPinsCount,
            creator_tracked_pins_count: creatorTrackedPinsCount,
            full_sweep_watchlist_board_pins_count: fullSweepWatchlistBoardPinsCount,
            category: 'Global Pin Swarm',
            worker_index: w,
            worker_slot: w + 1,
            worker_total: WORKER_COUNT,
            max_pins: explicitEnvSerpPins !== null ? String(explicitEnvSerpPins) : '',
            max_serp_pins: explicitEnvSerpPins !== null ? String(explicitEnvSerpPins) : '',
            max_catalog_inspect: maxCatalogInspect,
            enable_serp_harvest: serpTargetRows.length > 0 ? enableSerpHarvest : false
          });
        }
        return tasks;
      };
      let isCompactMatrix = shouldUseCompactMatrix({ itemCount: sweepItemCount });
      matrixTasks = buildModeATasks(isCompactMatrix);
      if (!isCompactMatrix && shouldUseCompactMatrix({ matrixTasks, maxBytes: COMPACT_MATRIX_BYTE_THRESHOLD })) {
        isCompactMatrix = true;
        matrixTasks = buildModeATasks(true);
      }
      if (isCompactMatrix && !hasDurableDbReloadKey && shouldUseCompactMatrix({ matrixTasks, maxBytes: COMPACT_MATRIX_BYTE_THRESHOLD })) {
        matrixTasks = buildModeATasks(true, { deduplicateAllSerp: true });
      }
    }

    summaryDetails = {
      mode: `Global Two-Phase Distributed Pin Swarm (${matrixTasks.length} Worker${matrixTasks.length === 1 ? '' : 's'})`,
      keywordsCount: serpTargetRows.length,
      keywordIds: serpTargetRows.map((r) => r.id),
      velocityKeywordsCount: velocityTargetRows.length,
      campaignTrackedPinsCount,
      watchlistPinsCount,
      newbornInboxPinsCount,
      creatorTrackedPinsCount,
      fullSweepWatchlistBoardPinsCount,
      runnersAssigned: matrixTasks.length
    };
  } else {
    const singleOut = await dispatchSinglePinPartitionMode(sql, {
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
    });
    if (singleOut.earlyResult) return singleOut.earlyResult;
    mode = singleOut.mode;
    matrixTasks = singleOut.matrixTasks;
    summaryDetails = singleOut.summaryDetails;
    expansionSummary = singleOut.expansionSummary;
  }

  const { matrixJson } = serializeFleetMatrixJson(matrixTasks);
  await writeGitHubOutput('mode', mode, githubOutputPath);
  await writeGitHubOutput('task_count', String(matrixTasks.length), githubOutputPath);
  await writeGitHubOutput('matrix_tasks', matrixJson, githubOutputPath);

  if (stepSummaryPath) {
    const md = buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins });
    appendStepSummary(md, stepSummaryPath);
  }

  return { mode, taskCount: matrixTasks.length, matrixTasks, expansionSummary };
}
