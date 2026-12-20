/**
 * scripts/lib/keyword-fleet-dispatch.mjs
 *
 * Stage 0 Intelligent Dynamic 20-Runner Fleet Dispatcher (Modes A / B / C).
 * - Executes zero-cookie Stage 0 4-source keyword expansion (`keyword-fleet-expansion.mjs`) on GHA.
 * - Gates SERP vs Velocity campaign switches via `activeSerpCampaignFilterSql` & `activeVelocityCampaignFilterSql`.
 * - Inherits SERP Top-N via `COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)`.
 */

import { clampSerpQuota } from '../../src/modules/keywords/settings.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  isCiRedactionEnabled,
  formatOpaqueShardLabel
} from '../../src/lib/ci-redaction.mjs';
import { isWildcardTarget, splitCsv } from './fleet-matrix.mjs';
import {
  resolveDynamicFleetWorkerCount,
  emitFleetShardPlanOutputs
} from './fleet-runner.mjs';
import { dispatchFolderPinPartitionMode } from './keyword-fleet-dispatch-folder-queries.mjs';
import {
  clampSerpTopN, parseOptionalWorkspaceId, ensureKeywordRow, resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches,
  fetchActiveSerpKeywords, fetchActiveVelocityKeywords, fetchStandaloneVelocityCounts,
  fetchVelocityKeywordsExistingPinCount,
  fetchIntakeBatchKeywordsForDispatch
} from './keyword-fleet-dispatch-queries.mjs';
import {
  buildDispatchStepSummary,
  buildBoundedShardedTasks,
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
  if (!batchCheck.ok) throw new RangeError(batchCheck.message);
  const intakeBatchId = batchCheck.batchId;
  const workspaceId = parsedWid ?? batchCheck.batchWorkspaceId;
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;
  const githubOutputPath = env.GITHUB_OUTPUT || null;

  console.log('=== KEYWORD INTELLIGENCE & VELOCITY FLEET DISPATCHER (20-RUNNER) ===');

  const wsSettings = workspaceId !== null ? await getWorkspaceSettings(sql, workspaceId) : null;
  const envHarvest = env.ENABLE_SERP_HARVEST?.trim();
  const enableSerpHarvest = (envHarvest !== undefined && envHarvest !== '') ? (envHarvest === 'true' || envHarvest === '1') : true;

  const envSerpPins = env.MAX_SERP_PINS?.trim();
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

  const isSweepAll = !intakeBatchId && isWildcardTarget(rawTargetKeyword);
  const commaKeywords = splitCsv(rawTargetKeyword, { lower: true });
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
  console.log(`[Config] Catalog Inspect:    ${maxCatalogInspect === 0 ? 'UNLIMITED / ALL PINS' : `${maxCatalogInspect} pins`}`);

  const explicitExpOff = ['false', '0'].includes(String(env.RUN_KEYWORD_EXPANSION || '').trim().toLowerCase());
  const runExpansionEnabled = (Boolean(intakeBatchId) || (!isSweepAll && commaKeywords.length > 0)) && !explicitExpOff;
  const emitEmptyOutputs = (outMode) => emitFleetShardPlanOutputs({ mode: outMode, matrixTasks: [], githubOutputPath });

  const sharedCtx = {
    rawFolderId, workspaceId, env, envHarvest, enableSerpHarvest, globalFallbackSerpPins,
    intakeBatchId, runExpansionEnabled, commaKeywords, maxSerpPins, explicitEnvSerpPins,
    envCatalogInspect, maxCatalogInspect, isSweepAll, ciRedact, stepSummaryPath, emitEmptyOutputs,
    ensureKeywordRow, fetchIntakeBatchKeywordsForDispatch, buildBoundedShardedTasks
  };

  let mode = 'keyword_sweep';
  let matrixTasks = [];
  let summaryDetails = {};
  let expansionSummary = null;

  if (rawFolderId) {
    const out = await dispatchFolderPinPartitionMode(sql, sharedCtx);
    if (out.earlyResult) return out.earlyResult;
    ({ mode, matrixTasks, summaryDetails, expansionSummary } = out);
  } else if (isSweepAll || Boolean(intakeBatchId) || commaKeywords.length > 1) {
    let serpTargetRows = [];
    let velocityTargetRows = [];
    let expansionTargetRows = [];
    let expansionCountry = 'US';
    if (intakeBatchId) {
      const batchRes = await fetchIntakeBatchKeywordsForDispatch(sql, { workspaceId, intakeBatchId, folderId: null, globalFallbackSerpPins });
      ({ serpTargetRows, velocityTargetRows } = batchRes);
      if (runExpansionEnabled && workspaceId !== null && batchRes.batchRows.length > 0) {
        const eligible = batchRes.batchRows.filter((r) => !r.expansionBlockedByFolder);
        const expCfg = resolveStage0ExpansionConfig(env, eligible, workspaceId, intakeBatchId);
        const targetExpRows = Array.isArray(expCfg.eligibleRows) ? expCfg.eligibleRows : eligible;
        if (expCfg.shouldRun && targetExpRows.length > 0) {
          expansionTargetRows = targetExpRows;
          expansionCountry = expCfg.country;
        }
      }
    } else if (commaKeywords.length > 1) {
      const expansionTargets = [];
      for (const kwStr of commaKeywords) {
        const sw = await resolveKeywordCampaignSwitches(sql, kwStr, workspaceId);
        if (sw.foreignBlocked) continue;
        const canExpandKw = runExpansionEnabled && !sw.expansionBlockedByFolder && workspaceId !== null;
        const row = (canExpandKw || !sw.blocked) ? await ensureKeywordRow(sql, kwStr, maxSerpPins || globalFallbackSerpPins, workspaceId) : null;
        if (row && canExpandKw) expansionTargets.push(row);
        if (sw.blocked || !row) continue;
        if (sw.serpAllowed) serpTargetRows.push(row);
        if (sw.velocityAllowed) velocityTargetRows.push(row);
      }
      if (runExpansionEnabled && workspaceId !== null && expansionTargets.length > 0) {
        const expCfg = resolveStage0ExpansionConfig(env, expansionTargets, workspaceId);
        const targetExpRows = Array.isArray(expCfg.eligibleRows) ? expCfg.eligibleRows : expansionTargets;
        if (expCfg.shouldRun && targetExpRows.length > 0) {
          expansionTargetRows = targetExpRows;
          expansionCountry = expCfg.country;
        }
      }
    } else {
      [serpTargetRows, velocityTargetRows] = await Promise.all([
        fetchActiveSerpKeywords(sql, { workspaceId, globalFallbackSerpPins }),
        fetchActiveVelocityKeywords(sql, { workspaceId })
      ]);
    }

    const hasExpansionTargets = expansionTargetRows.length > 0;
    if (hasExpansionTargets) {
      expansionSummary = { enabled: true, deferred_to_stage1: true, target_count: expansionTargetRows.length, country: expansionCountry };
    }
    if (!enableSerpHarvest) serpTargetRows = [];

    const standalone = isSweepAll
      ? await fetchStandaloneVelocityCounts(sql, workspaceId)
      : { campaignTrackedPinsCount: 0, watchlistPinsCount: 0, newbornInboxPinsCount: 0, creatorTrackedPinsCount: 0, fullSweepWatchlistBoardPinsCount: 0 };
    const {
      campaignTrackedPinsCount, watchlistPinsCount, newbornInboxPinsCount,
      creatorTrackedPinsCount = 0, fullSweepWatchlistBoardPinsCount = 0
    } = standalone;
    const totalStandaloneTracked = campaignTrackedPinsCount + watchlistPinsCount + newbornInboxPinsCount + creatorTrackedPinsCount + fullSweepWatchlistBoardPinsCount;
    const existingSerpAndVaultPins = velocityTargetRows.length > 0
      ? await fetchVelocityKeywordsExistingPinCount(sql, { velocityKeywordIds: velocityTargetRows.map((r) => r.id), workspaceId })
      : 0;

    if (serpTargetRows.length > 0 || velocityTargetRows.length > 0 || totalStandaloneTracked > 0 || hasExpansionTargets) {
      const serpDualPinBudget = serpTargetRows.reduce(
        (sum, r) => sum + clampSerpTopN(explicitEnvSerpPins ?? r.effective_serp_top_n ?? r.target_pin_count, globalFallbackSerpPins) * 2,
        0
      );
      const sweepItemCount = Math.max(serpTargetRows.length, velocityTargetRows.length, expansionTargetRows.length);
      const workerCount = resolveDynamicFleetWorkerCount({ itemCount: sweepItemCount, effectivePinWorkload: totalStandaloneTracked + existingSerpAndVaultPins + serpDualPinBudget, env });
      const topNExtra = `Top ${explicitEnvSerpPins ?? globalFallbackSerpPins}`;
      const idleLabel = velocityTargetRows.length > 0
        ? 'Velocity'
        : (campaignTrackedPinsCount > 0 ? 'Campaign Tracked' : (newbornInboxPinsCount > 0 ? 'Newborn Inbox' : (creatorTrackedPinsCount > 0 || fullSweepWatchlistBoardPinsCount > 0 ? 'Creator Pins' : 'Watchlist')));

      matrixTasks = buildBoundedShardedTasks({
        mode, workerCount, itemCount: sweepItemCount,
        hasDurableDbReloadKey: isSweepAll || Boolean(intakeBatchId),
        serpRows: serpTargetRows, velocityRows: velocityTargetRows, expansionRows: expansionTargetRows,
        intakeBatchId, isSweepAll, ciRedact, commaKeywords,
        workspaceIdStr: workspaceId !== null ? String(workspaceId) : 'all',
        hasExpansionTargets, expansionCountry,
        resolvedMaxSerpPins: explicitEnvSerpPins !== null ? String(explicitEnvSerpPins) : '',
        resolvedMaxCatalogInspect: maxCatalogInspect,
        enableSerpHarvest,
        buildExtraFields: ({ w, serpChunk, expChunk }) => {
          const displayLabel = serpChunk.length > 0
            ? formatOpaqueShardLabel({ slot: w + 1, total: workerCount, count: serpChunk.length, unit: 'kw', extra: topNExtra })
            : (expChunk.length > 0
              ? formatOpaqueShardLabel({ slot: w + 1, total: workerCount, count: expChunk.length, unit: 'kw', extra: 'Expand' })
              : formatOpaqueShardLabel({ slot: w + 1, total: workerCount, extra: idleLabel }));
          return {
            display_label: displayLabel,
            keyword: displayLabel,
            keyword_id: serpChunk[0]?.id || expChunk[0]?.id || serpTargetRows[0]?.id || velocityTargetRows[0]?.id || expansionTargetRows[0]?.id || null,
            velocity_keywords_count: velocityTargetRows.length,
            campaign_tracked_pins_count: campaignTrackedPinsCount,
            watchlist_pins_count: watchlistPinsCount,
            newborn_inbox_pins_count: newbornInboxPinsCount,
            creator_tracked_pins_count: creatorTrackedPinsCount,
            full_sweep_watchlist_board_pins_count: fullSweepWatchlistBoardPinsCount,
            category: 'Global Pin Swarm'
          };
        }
      });
    }

    summaryDetails = {
      mode: `Global Two-Phase Distributed Pin Swarm (${matrixTasks.length} Worker${matrixTasks.length === 1 ? '' : 's'})`,
      keywordsCount: serpTargetRows.length,
      keywordIds: serpTargetRows.map((r) => r.id),
      velocityKeywordsCount: velocityTargetRows.length,
      campaignTrackedPinsCount, watchlistPinsCount, newbornInboxPinsCount,
      creatorTrackedPinsCount, fullSweepWatchlistBoardPinsCount,
      runnersAssigned: matrixTasks.length
    };
  } else {
    const out = await dispatchSinglePinPartitionMode(sql, sharedCtx);
    if (out.earlyResult) return out.earlyResult;
    ({ mode, matrixTasks, summaryDetails, expansionSummary } = out);
  }

  const planOut = await emitFleetShardPlanOutputs({
    mode,
    matrixTasks,
    githubOutputPath,
    stepSummaryPath,
    stepSummaryMarkdown: stepSummaryPath
      ? buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins })
      : ''
  });
  return { mode: planOut.mode, taskCount: planOut.taskCount, matrixTasks: planOut.matrixTasks, expansionSummary };
}
