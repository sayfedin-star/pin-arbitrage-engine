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
import {
  resolveDynamicFleetWorkerCount,
  shouldUseCompactMatrix,
  COMPACT_MATRIX_BYTE_THRESHOLD,
  renderMarkdownTable
} from './fleet-runner.mjs';
import {
  ensureKeywordRow,
  resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches,
  resolveKeywordEffectiveSerpTopN,
  fetchKeywordExistingPinCount
} from './keyword-fleet-dispatch-queries.mjs';

export function buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins }) {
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

export function buildBoundedShardedTasks({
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
