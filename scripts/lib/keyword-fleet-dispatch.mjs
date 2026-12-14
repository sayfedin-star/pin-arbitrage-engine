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
  formatOpaqueShardLabel,
  formatOpaqueIdList,
  redactKeyword
} from '../../src/lib/ci-redaction.mjs';
import { isWildcardTarget, splitCsv } from './fleet-matrix.mjs';
import {
  appendStepSummary,
  resolveDynamicFleetWorkerCount,
  shouldUseCompactMatrix,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  emitFleetDispatchOutputs,
  renderMarkdownTable
} from './fleet-runner.mjs';
import { dispatchFolderPinPartitionMode } from './keyword-fleet-dispatch-folder-queries.mjs';
import {
  clampSerpTopN, parseOptionalWorkspaceId, ensureKeywordRow, resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches, resolveKeywordEffectiveSerpTopN,
  fetchActiveSerpKeywords, fetchActiveVelocityKeywords, fetchStandaloneVelocityCounts,
  fetchVelocityKeywordsExistingPinCount, fetchKeywordExistingPinCount,
  fetchIntakeBatchKeywordsForDispatch
} from './keyword-fleet-dispatch-queries.mjs';

function buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins }) {
  let md = '## 🚀 Stage 0: Dynamic Fleet Orchestrator & Dispatcher\n\n';
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Tasks Dispatched**: **${matrixTasks.length}** (Max Concurrent Runners: **20**) | **Topology**: \`Unified PostgreSQL SSOT\`\n\n`;

  if (mode === 'folder_pin_partition') {
    const kwSummary = formatOpaqueIdList(summaryDetails.keywordIds || [], { label: 'Keywords' });
    md += '### 📁 Folder Cluster True Distributed SERP & Pin Partition\n\n';
    md += `- **Folder**: \`Folder #${summaryDetails.folderId}\`\n`;
    md += `- **Cluster Scope**: **${kwSummary}** distributed across **${matrixTasks.length}** parallel runner(s)\n`;
    md += '- **Execution Architecture**: Two-Phase Distributed Fleet (Phase 1A: Parallel SERP Harvest + Phase 1B: Pin Slice Sharding)\n\n';
  } else if (mode === 'keyword_sweep') {
    const kwSummary = formatOpaqueIdList(summaryDetails.keywordIds || [], { label: 'Keywords' });
    md += `### 📋 Assigned Global Swarm Workers Matrix (${kwSummary} -> ${matrixTasks.length} Worker(s))\n\n`;
    md += renderMarkdownTable(
      ['Runner #', 'Assigned Shard', 'Keywords Count', 'SERP Quota'],
      matrixTasks.map((t) => [
        `**Runner ${t.worker_index + 1}/${t.worker_total}**`,
        `\`${t.display_label || `Shard ${t.worker_index + 1}/${t.worker_total}`}\``,
        t.keywords_count || 0,
        t.max_pins || `Per-KW (DB ${globalFallbackSerpPins})`
      ]),
      ['center', 'left', 'center', 'center']
    );
  } else {
    md += '### 🎯 Single-Keyword Distributed Partition\n\n';
    md += `- **Target Keyword**: \`Keyword #${summaryDetails.keywordId}\`\n`;
    md += `- **Parallel Runners**: **${matrixTasks.length}** runner(s) allocated\n`;
    md += '- **Execution Architecture**: Two-Phase Distributed Fleet (Phase 1A: Lead Runner SERP Harvest + Phase 1B: Pin Slice Inspection)\n\n';
  }
  return md;
}

function buildBoundedShardedTasks({
  mode, workerCount, itemCount, hasDurableDbReloadKey, serpRows, velocityRows, expansionRows,
  intakeBatchId, isSweepAll, ciRedact, commaKeywords, workspaceIdStr, hasExpansionTargets,
  expansionCountry, resolvedMaxSerpPins, resolvedMaxCatalogInspect, enableSerpHarvest,
  buildExtraFields
}) {
  const buildForMode = (compact, { deduplicateAllSerp = false } = {}) => {
    const omitIdLists = compact && hasDurableDbReloadKey;
    const velocityIdsCsv = omitIdLists ? '' : velocityRows.map((r) => r.id).join(',');
    const allSerpIdsCsv = (omitIdLists || deduplicateAllSerp) ? '' : serpRows.map((r) => r.id).join(',');
    const allKeywordIdsCsv = compact ? '' : velocityIdsCsv;

    return Array.from({ length: workerCount }, (_, w) => {
      const serpChunk = serpRows.filter((_, idx) => idx % workerCount === w);
      const serpChunkCsv = omitIdLists ? '' : serpChunk.map((r) => r.id).join(',');
      const expChunk = expansionRows.filter((_, idx) => idx % workerCount === w);
      const expChunkCsv = omitIdLists ? '' : expChunk.map((r) => r.id).join(',');
      const velChunk = velocityRows.filter((_, idx) => idx % workerCount === w);
      const scopedChunkCsv = (!hasDurableDbReloadKey && !omitIdLists)
        ? Array.from(new Set([...serpChunk.map((r) => r.id), ...velChunk.map((r) => r.id), ...expChunk.map((r) => r.id)])).join(',')
        : '';
      const targetKeyword = mode === 'keyword_sweep'
        ? (isSweepAll ? 'all' : (compact || intakeBatchId || ciRedact ? '' : commaKeywords.join(',')))
        : ((!compact && !intakeBatchId && !isSweepAll && !ciRedact) ? commaKeywords.join(',') : '');
      const extra = buildExtraFields({ w, serpChunk, expChunk, compact });

      return {
        mode,
        compact_matrix: compact,
        target_keyword: targetKeyword,
        intake_batch_id: intakeBatchId,
        scoped_keywords: !isSweepAll || Boolean(intakeBatchId),
        scoped_keyword_ids: scopedChunkCsv,
        workspace_id: workspaceIdStr,
        ...extra,
        keyword_ids: serpChunkCsv,
        serp_keyword_ids: serpChunkCsv,
        all_serp_keyword_ids: allSerpIdsCsv,
        velocity_keyword_ids: velocityIdsCsv,
        all_keyword_ids: allKeywordIdsCsv,
        run_expansion: hasExpansionTargets && (omitIdLists || expChunk.length > 0),
        expansion_keyword_ids: expChunkCsv,
        expansion_keywords_count: expChunk.length,
        expansion_country: expansionCountry,
        keywords_count: serpChunk.length,
        worker_index: w,
        worker_slot: w + 1,
        worker_total: workerCount,
        max_pins: resolvedMaxSerpPins,
        max_serp_pins: resolvedMaxSerpPins,
        max_catalog_inspect: resolvedMaxCatalogInspect,
        enable_serp_harvest: serpRows.length > 0 ? enableSerpHarvest : false
      };
    });
  };

  let compact = shouldUseCompactMatrix({ itemCount });
  let tasks = buildForMode(compact);
  if (!compact && shouldUseCompactMatrix({ matrixTasks: tasks, maxBytes: COMPACT_MATRIX_BYTE_THRESHOLD })) {
    compact = true;
    tasks = buildForMode(true);
  }
  if (compact && !hasDurableDbReloadKey && shouldUseCompactMatrix({ matrixTasks: tasks, maxBytes: COMPACT_MATRIX_BYTE_THRESHOLD })) {
    tasks = buildForMode(true, { deduplicateAllSerp: true });
  }
  return tasks;
}

async function dispatchSinglePinPartitionMode(sql, ctx) {
  const mode = 'pin_partition';
  const singleKeyword = ctx.commaKeywords[0];
  const sw = await resolveKeywordCampaignSwitches(sql, singleKeyword, ctx.workspaceId);
  const expansionBlockedByFolder = Boolean(sw.expansionBlockedByFolder);
  const singleSerpEnabled = sw.serpAllowed && ctx.enableSerpHarvest;
  const kwRow = (!sw.foreignBlocked && ((ctx.runExpansionEnabled && !expansionBlockedByFolder && ctx.workspaceId !== null) || (!sw.blocked && (singleSerpEnabled || sw.velocityAllowed))))
    ? await ensureKeywordRow(sql, singleKeyword, ctx.maxSerpPins || ctx.globalFallbackSerpPins, ctx.workspaceId)
    : null;

  let shouldRunExpansion = false;
  let expansionCountry = 'US';
  let expansionSummary = null;
  if (ctx.runExpansionEnabled && !expansionBlockedByFolder && ctx.workspaceId !== null && kwRow && !sw.foreignBlocked) {
    const expCfg = resolveStage0ExpansionConfig(ctx.env, [kwRow], ctx.workspaceId);
    if (expCfg.shouldRun) {
      shouldRunExpansion = true;
      expansionCountry = expCfg.country;
      expansionSummary = { enabled: true, deferred_to_stage1: true, target_count: 1, country: expansionCountry };
    }
  }

  if (sw.foreignBlocked || !kwRow || ((sw.blocked || (!singleSerpEnabled && !sw.velocityAllowed)) && !shouldRunExpansion)) {
    await ctx.emitEmptyOutputs(mode);
    return {
      earlyResult: {
        mode, taskCount: 0, matrixTasks: [], paused: true,
        blocked: Boolean(sw.blocked), foreignBlocked: Boolean(sw.foreignBlocked), expansionSummary
      }
    };
  }

  const inheritedTopN = await resolveKeywordEffectiveSerpTopN(sql, kwRow.id, ctx.globalFallbackSerpPins, { workspaceId: ctx.workspaceId });
  const singleKeywordTargetPins = ctx.explicitEnvSerpPins !== null ? ctx.explicitEnvSerpPins : inheritedTopN;
  const singleDispatchedMaxPins = ctx.explicitEnvSerpPins !== null
    ? String(ctx.explicitEnvSerpPins)
    : (ctx.workspaceId !== null ? String(singleKeywordTargetPins) : '');
  const existingKwPins = sw.velocityAllowed
    ? await fetchKeywordExistingPinCount(sql, { keywordId: kwRow.id, workspaceId: ctx.workspaceId })
    : 0;
  const numWorkers = resolveDynamicFleetWorkerCount({
    itemCount: 1,
    effectivePinWorkload: existingKwPins + (singleSerpEnabled ? singleKeywordTargetPins * 2 : 0),
    env: ctx.env
  });
  const singleSerpIdsCsv = singleSerpEnabled ? String(kwRow.id) : '';
  const singleVelocityIdsCsv = sw.velocityAllowed ? String(kwRow.id) : '';

  const matrixTasks = Array.from({ length: numWorkers }, (_, idx) => {
    const assignExpHere = Boolean(shouldRunExpansion && idx === 0);
    return {
      mode,
      compact_matrix: false,
      display_label: formatOpaqueShardLabel({
        slot: idx + 1, total: numWorkers, entityLabel: 'Keyword', entityId: kwRow.id,
        extra: singleSerpEnabled ? `Top ${singleKeywordTargetPins}` : (assignExpHere ? 'Expand' : `Top ${singleKeywordTargetPins}`)
      }),
      keyword: `Keyword #${kwRow.id}`,
      keyword_id: kwRow.id,
      workspace_id: ctx.workspaceId !== null ? String(ctx.workspaceId) : 'all',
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
      max_catalog_inspect: ctx.maxCatalogInspect,
      enable_serp_harvest: singleSerpEnabled
    };
  });

  return {
    earlyResult: null,
    mode,
    matrixTasks,
    expansionSummary,
    summaryDetails: {
      mode: 'Single-Keyword Distributed Pin Partition',
      keyword: redactKeyword(kwRow.keyword, { id: kwRow.id, force: true }),
      keywordId: kwRow.id,
      runnersAssigned: matrixTasks.length
    }
  };
}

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
  const emitEmptyOutputs = (outMode) => emitFleetDispatchOutputs({ mode: outMode, matrixTasks: [], githubOutputPath });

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
        if (expCfg.shouldRun && eligible.length > 0) {
          expansionTargetRows = eligible;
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
        if (expCfg.shouldRun) {
          expansionTargetRows = expansionTargets;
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

  await emitFleetDispatchOutputs({ mode, matrixTasks, githubOutputPath });
  if (stepSummaryPath) {
    appendStepSummary(buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins }), stepSummaryPath);
  }
  return { mode, taskCount: matrixTasks.length, matrixTasks, expansionSummary };
}
