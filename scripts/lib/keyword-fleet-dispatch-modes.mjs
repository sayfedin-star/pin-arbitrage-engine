/**
 * scripts/lib/keyword-fleet-dispatch-modes.mjs
 *
 * Bounded shard task builder, single-keyword pin-partition dispatcher, and Stage 0
 * step-summary markdown renderer for `scripts/lib/keyword-fleet-dispatch.mjs`.
 */

import {
  formatOpaqueShardLabel,
  formatOpaqueIdList,
  redactKeyword
} from '../../src/lib/ci-redaction.mjs';
import { PHASE1B_ENVOY_MAX_SHARDS } from '../../src/lib/cookie-runtime-policy.mjs';
import { parseBoolFlag } from './fleet-matrix.mjs';
import {
  shouldUseCompactMatrix,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  renderMarkdownTable
} from './fleet-runner.mjs';
import { resolveFleetLaneBudget } from '../../src/lib/fleet-lane-budget.mjs';
import { computePhase1BWorkloadPlan } from './keyword-fleet-dispatch-config.mjs';
import { countDueVelocityPins } from './keyword-fleet-resume.mjs';
import {
  ensureKeywordRow,
  resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches,
  resolveKeywordEffectiveSerpTopN
} from './keyword-fleet-dispatch-queries.mjs';

export function buildDispatchStepSummary({
  mode, matrixTasks, phase1aMatrixTasks = [], summaryDetails, globalFallbackSerpPins, laneBudget = null
}) {
  const phase1aCount = Array.isArray(phase1aMatrixTasks) ? phase1aMatrixTasks.length : 0;
  const phase1bCount = Array.isArray(matrixTasks) ? matrixTasks.length : 0;
  const laneCapText = laneBudget ? `${laneBudget.maxShards} (${laneBudget.lane})` : '20';
  let md = '## 🚀 Stage 0: Dynamic Fleet Orchestrator & Dispatcher\n\n';
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Phase 1A (SERP)**: **${phase1aCount}** | **Phase 1B (Velocity)**: **${phase1bCount}** | **Lane Cap**: **${laneCapText}** | **Topology**: \`Two-Job Zero-Barrier PG16\`\n\n`;

  if (mode === 'folder_pin_partition') {
    const kwSummary = formatOpaqueIdList(summaryDetails.keywordIds || [], { label: 'Keywords' });
    md += '### 📁 Folder Cluster Two-Job Distributed SERP & Pin Partition\n\n';
    md += `- **Folder**: \`Folder #${summaryDetails.folderId}\`\n`;
    md += `- **Cluster Scope**: **${kwSummary}** (Phase 1A: **${phase1aCount}** Zone-A runner(s) -> Phase 1B: **${phase1bCount}** Zero-Cookie runner(s))\n`;
    md += '- **Execution Architecture**: Two-Job Distributed Fleet (`phase1a-serp` -> `phase1b-velocity`, 0 barrier polling)\n\n';
  } else if (mode === 'keyword_sweep') {
    const kwSummary = formatOpaqueIdList(summaryDetails.keywordIds || [], { label: 'Keywords' });
    const displayTasks = phase1aCount > 0 ? phase1aMatrixTasks : matrixTasks;
    md += `### 📋 Assigned Global Swarm Workers Matrix (${kwSummary} -> Phase 1A: ${phase1aCount}, Phase 1B: ${phase1bCount})\n\n`;
    md += renderMarkdownTable(
      ['Runner #', 'Assigned Shard', 'Keywords Count', 'SERP Quota'],
      displayTasks.map((t) => [
        `**Runner ${t.worker_index + 1}/${t.worker_total}**`,
        `\`${t.display_label || `Shard ${t.worker_index + 1}/${t.worker_total}`}\``,
        t.keywords_count || 0,
        t.max_serp_pins || `Per-KW (DB ${globalFallbackSerpPins})`
      ]),
      ['center', 'left', 'center', 'center']
    );
  } else {
    md += '### 🎯 Single-Keyword Two-Job Distributed Partition\n\n';
    md += `- **Target Keyword**: \`Keyword #${summaryDetails.keywordId}\`\n`;
    md += `- **Parallel Runners**: Phase 1A **${phase1aCount}** -> Phase 1B **${phase1bCount}** runner(s)\n`;
    md += '- **Execution Architecture**: Two-Job Distributed Fleet (`phase1a-serp` -> `phase1b-velocity`, 0 barrier polling)\n\n';
  }
  return md;
}

export function buildBoundedShardedTasks({
  mode, workerCount, itemCount, hasDurableDbReloadKey, serpRows, velocityRows, expansionRows,
  intakeBatchId, isSweepAll, ciRedact, commaKeywords, workspaceIdStr, hasExpansionTargets,
  expansionCountry, resolvedMaxSerpPins, resolvedMaxCatalogInspect, enableSerpHarvest,
  workStealingSerp = false,
  buildExtraFields
}) {
  const buildForMode = (compact) => {
    const omitIdLists = compact && hasDurableDbReloadKey;
    const velocityIdsCsv = omitIdLists ? '' : velocityRows.map((r) => r.id).join(',');

    return Array.from({ length: workerCount }, (_, w) => {
      const serpChunk = serpRows.filter((_, idx) => idx % workerCount === w);
      const serpChunkCsv = (omitIdLists || workStealingSerp) ? '' : serpChunk.map((r) => r.id).join(',');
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
        serp_keyword_ids: serpChunkCsv,
        velocity_keyword_ids: velocityIdsCsv,
        run_expansion: hasExpansionTargets && (omitIdLists || expChunk.length > 0),
        expansion_keyword_ids: expChunkCsv,
        expansion_keywords_count: expChunk.length,
        expansion_country: expansionCountry,
        keywords_count: serpChunk.length,
        worker_index: w,
        worker_slot: w + 1,
        worker_total: workerCount,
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
  return tasks;
}

export async function dispatchSinglePinPartitionMode(sql, ctx) {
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
  const todayUtcIso = ctx.todayUtcIso || new Date().toISOString().slice(0, 10);
  const forceRefresh = Boolean(ctx.forceRefresh ?? (parseBoolFlag(ctx.env?.FORCE_REFRESH, false) || parseBoolFlag(ctx.env?.FORCE_DEEP_REFRESH, false)));
  const existingKwDuePins = sw.velocityAllowed
    ? await countDueVelocityPins(sql, {
        todayUtcIso,
        workspaceId: ctx.workspaceId,
        targetKeyword: singleKeyword,
        velocityKeywordIds: [kwRow.id],
        forceRefresh,
        enforceDailyFreshnessCap: Boolean(ctx.enforceDailyFreshnessCap),
        runStartedAt: ctx.runStartedAt || null
      })
    : 0;
  if (singleSerpEnabled && ctx.waitForAuthCookies) {
    await ctx.waitForAuthCookies([kwRow.id]);
  }
  const rawLaneBudget = resolveFleetLaneBudget({
    workflow: 'daily_pulse',
    phase1bOnly: !singleSerpEnabled && !shouldRunExpansion,
    keywordCount: 1,
    env: ctx.env
  });
  const laneBudget = ctx.applyOvernightBudgetCap ? await ctx.applyOvernightBudgetCap(rawLaneBudget) : rawLaneBudget;
  const singleRowForPlan = { ...kwRow, effective_serp_top_n: singleKeywordTargetPins };
  const phase1bPlan = sw.velocityAllowed
    ? computePhase1BWorkloadPlan({
        existingDuePinsToday: existingKwDuePins,
        enableSerpHarvest: singleSerpEnabled,
        serpTargetRows: singleSerpEnabled ? [singleRowForPlan] : [],
        velocityTargetRows: [singleRowForPlan],
        explicitEnvSerpPins: ctx.explicitEnvSerpPins,
        fallbackTopN: singleKeywordTargetPins,
        maxShards: Math.min(laneBudget.maxShards, PHASE1B_ENVOY_MAX_SHARDS)
      })
    : { shardCount: 0 };
  const numWorkers = phase1bPlan.shardCount;
  const singleSerpIdsCsv = singleSerpEnabled ? String(kwRow.id) : '';
  const singleVelocityIdsCsv = sw.velocityAllowed ? String(kwRow.id) : '';
  const workspaceIdStr = ctx.workspaceId !== null ? String(ctx.workspaceId) : 'all';

  const phase1aMatrixTasks = (singleSerpEnabled || shouldRunExpansion)
    ? [{
        mode,
        compact_matrix: false,
        display_label: formatOpaqueShardLabel({
          slot: 1, total: 1, entityLabel: 'Keyword', entityId: kwRow.id,
          extra: singleSerpEnabled ? `SERP Top ${singleKeywordTargetPins}` : 'Expand'
        }),
        keyword: `Keyword #${kwRow.id}`,
        keyword_id: kwRow.id,
        workspace_id: workspaceIdStr,
        intake_batch_id: '',
        serp_keyword_ids: singleSerpIdsCsv,
        velocity_keyword_ids: '',
        run_expansion: shouldRunExpansion,
        expansion_keyword_ids: shouldRunExpansion ? String(kwRow.id) : '',
        expansion_keywords_count: shouldRunExpansion ? 1 : 0,
        expansion_country: expansionCountry,
        worker_index: 0,
        worker_slot: 1,
        worker_total: 1,
        max_serp_pins: singleDispatchedMaxPins,
        max_catalog_inspect: ctx.maxCatalogInspect,
        enable_serp_harvest: singleSerpEnabled
      }]
    : [];

  const matrixTasks = sw.velocityAllowed && numWorkers > 0
    ? Array.from({ length: numWorkers }, (_, idx) => ({
        mode,
        compact_matrix: false,
        display_label: formatOpaqueShardLabel({
          slot: idx + 1, total: numWorkers, entityLabel: 'Keyword', entityId: kwRow.id,
          extra: `Velocity Top ${singleKeywordTargetPins}`
        }),
        keyword: `Keyword #${kwRow.id}`,
        keyword_id: kwRow.id,
        workspace_id: workspaceIdStr,
        intake_batch_id: '',
        serp_keyword_ids: '',
        velocity_keyword_ids: singleVelocityIdsCsv,
        run_expansion: false,
        expansion_keyword_ids: '',
        expansion_keywords_count: 0,
        expansion_country: expansionCountry,
        worker_index: idx,
        worker_slot: idx + 1,
        worker_total: numWorkers,
        max_serp_pins: singleDispatchedMaxPins,
        max_catalog_inspect: ctx.maxCatalogInspect,
        enable_serp_harvest: false
      }))
    : [];

  return {
    earlyResult: null,
    mode,
    phase1aMatrixTasks,
    matrixTasks,
    laneBudget,
    manifestPayload: {
      workspaceId: ctx.workspaceId,
      folderId: null,
      intakeBatchId: '',
      serpKeywordIds: singleSerpEnabled ? [kwRow.id] : [],
      velocityKeywordIds: sw.velocityAllowed ? [kwRow.id] : [],
      expansionKeywordIds: shouldRunExpansion ? [kwRow.id] : []
    },
    expansionSummary,
    summaryDetails: {
      mode: 'Single-Keyword Two-Job Distributed Pin Partition',
      keyword: redactKeyword(kwRow.keyword, { id: kwRow.id, force: true }),
      keywordId: kwRow.id,
      runnersAssigned: Math.max(phase1aMatrixTasks.length, matrixTasks.length)
    }
  };
}
