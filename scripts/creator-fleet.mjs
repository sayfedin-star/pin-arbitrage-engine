#!/usr/bin/env node

/**
 * scripts/creator-fleet.mjs
 *
 * Unified Creator Intelligence Fleet Orchestrator:
 *   --stage=dispatch    -> Stage 0 Dynamic 20-Runner Swarm Dispatcher (Modes A / B / C)
 *   --stage=consolidate -> Stage 2 Creator Telemetry, Snapshot Healing & Executive Report Consolidator
 *
 * // [INVARIANT: DETERMINISTIC-CRC32-SHARDING]
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTargetBoardsTokens } from '../src/domain/board-matcher.mjs';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { isCreatorFolderMetadataPaused } from '../src/lib/sql-guards.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-crud.mjs';
import {
  isCiRedactionEnabled, formatOpaqueShardLabel, redactCredentialSecrets, redactCreator, redactFolder, redactText
} from '../src/lib/ci-redaction.mjs';
import { isWildcardTarget, shouldUseCompactMatrix } from './lib/fleet-matrix.mjs';
import { resolveFleetLaneBudget } from './lib/fleet-lane-budget.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../src/modules/overnight/overnight-collision-guard.mjs';
import {
  appendStepSummary, resolveDynamicFleetWorkerCount, parseOptionalWorkspaceId,
  formatFleetStatusBadge, enforceBoundedFleetMatrix, emitFleetDispatchOutputs,
  parseFleetStageArgs, runTwoStageFleetCli
} from './lib/fleet-runner.mjs';
import {
  healCreatorCeilings, parseTargetAccountsCsv, queryActiveCreatorsForDispatch,
  queryDispatchTelemetryCounts, resolveOrRegisterTargetCreator,
  queryConsolidateCreatorMatrix, queryConsolidateTopRisingPins
} from './lib/creator-fleet-helpers.mjs';
import {
  buildDispatchStepSummaryMarkdown,
  buildConsolidateStepSummaryMarkdown
} from './lib/creator-fleet-reports.mjs';

export const VALID_CREATOR_FLEET_STAGES = Object.freeze(['dispatch', 'consolidate']);

async function queryBatchWorkloadCount(sql, competitorIds, { workspaceId = null } = {}) {
  if (!Array.isArray(competitorIds) || competitorIds.length === 0) return 0;
  const [row] = await sql`
    SELECT (
      (SELECT COUNT(DISTINCT wctp.pin_id)::int
       FROM public.workspace_creator_tracked_pins wctp
       WHERE wctp.is_active = TRUE
         AND wctp.competitor_id = ANY(${competitorIds}::int[])
         AND (${workspaceId}::int IS NULL OR wctp.workspace_id = ${workspaceId}))
      +
      (SELECT COALESCE(SUM(GREATEST(COALESCE(cb.pin_count, 0), 1)), 0)::int
       FROM public.competitor_boards cb
       WHERE cb.competitor_id = ANY(${competitorIds}::int[]))
    )::int AS workload_count;
  `;
  return Math.max(0, Number(row?.workload_count || 0));
}

async function runDeadCreatorPruneSafe(sql, pruneFn, logPrefix) {
  try {
    const res = await pruneFn(sql, {});
    if (res?.deleted_count > 0) {
      console.log(
        `[*] ${logPrefix} permanently purged ${res.deleted_count} dead (0/0 or 1/1) creator account(s) ` +
        `(watchlist cleaned: ${res.deleted_watchlist_count || 0}).`
      );
    }
    return res;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[!] ${logPrefix} dead creator prune warning:`, redactCredentialSecrets(redactText(err?.message || String(err))));
    return { deleted_count: 0 };
  }
}

/**
 * Parses and validates `--stage=dispatch|consolidate` CLI arguments.
 */
export function parseCreatorFleetArgs(argv = process.argv.slice(2), env = process.env) {
  return parseFleetStageArgs(argv, env, {
    validStages: VALID_CREATOR_FLEET_STAGES,
    scriptName: 'creator-fleet.mjs'
  });
}

/**
 * Stage 0: Creator Intelligence Fleet Dispatcher
 */
export async function runCreatorFleetDispatch({
  sql,
  env = process.env,
  pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators
}) {
  const rawTargetAccount = String(env.TARGET_ACCOUNT || '').trim();
  const rawCrawlMode = String(env.CRAWL_MODE || '').trim().toLowerCase();
  const rawMaxPages = String(env.MAX_PAGES || '').trim();
  const workspaceId = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const personalBoardsOnly = env.PERSONAL_BOARDS_ONLY !== 'false';
  const targetBoards = String(env.TARGET_BOARDS || '').trim();
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;
  const githubOutputPath = env.GITHUB_OUTPUT || null;
  const baseLaneBudget = resolveFleetLaneBudget({ workflow: 'creator_sync', env });
  const overnightSync = await syncStage0OvernightHeartbeatOrCap(sql, {
    stage: 'creator_sync', workflowFile: 'crawler-pipeline.yml', triggerSource: env.TRIGGER_SOURCE || '',
    workspaceScope: workspaceId ?? 'all', githubRunId: env.GITHUB_RUN_ID || null, baseMaxShards: baseLaneBudget.maxShards
  });
  const laneBudget = { ...baseLaneBudget, maxShards: overnightSync.maxShards };

  let validatedMaxPages = null;
  if (rawMaxPages) {
    const parsedPages = Number(rawMaxPages);
    if (!Number.isInteger(parsedPages) || parsedPages < 1 || parsedPages > 2000) {
      throw new RangeError(`Invalid MAX_PAGES "${rawMaxPages}": must be an integer in [1, 2000].`);
    }
    validatedMaxPages = parsedPages;
  }

  console.log('================================================================');
  console.log('   🚀 CREATOR INTELLIGENCE FLEET DISPATCHER (20-RUNNER SWARM)');
  console.log('================================================================');

  await healCreatorCeilings(sql, { includeSnapshots: false });
  await runDeadCreatorPruneSafe(sql, pruneDeadZeroOneCreatorsFn, 'Dispatch pre-pass');

  const isSweepAll = isWildcardTarget(rawTargetAccount);
  const targetHandles = isSweepAll ? [] : parseTargetAccountsCsv(rawTargetAccount);
  const cleanTargetAccount = targetHandles[0] || '';
  const ciRedact = isCiRedactionEnabled(env);
  if (!isSweepAll && targetHandles.length === 0) {
    throw new RangeError('Invalid TARGET_ACCOUNT: no valid Pinterest usernames found.');
  }

  const targetLogLabel = !rawTargetAccount
    ? '<ALL ACTIVE CREATORS>'
    : (isSweepAll
      ? rawTargetAccount
      : (targetHandles.length > 1
        ? `${targetHandles.length} creators (${ciRedact ? '[redacted]' : targetHandles.slice(0, 5).map((h) => `@${h}`).join(', ')})`
        : redactCreator(cleanTargetAccount, { env })));
  console.log(`[Config] Target Account:    "${targetLogLabel}"`);
  console.log(`[Config] Workspace Scope:   "${workspaceId ?? 'all'}"`);
  console.log(`[Config] Crawl Mode:        "${rawCrawlMode || (isSweepAll ? 'refresh' : 'sharded_boards')}"`);
  console.log(`[Config] Max Pages Cap:     "${rawCrawlMode === 'pulse_only' ? '1' : (validatedMaxPages ?? (isSweepAll ? '3' : '1000'))}"`);
  console.log(`[Config] Personal Only:     ${personalBoardsOnly}`);
  console.log(`[Config] Target Boards:     "${targetBoards ? (ciRedact ? '[redacted]' : targetBoards) : '<ALL BOARDS>'}"`);

  let mode = 'creator_sweep';
  let matrixTasks = [];
  let summaryDetails = {};
  const emitPausedEmpty = async (emptyMode) => {
    await emitFleetDispatchOutputs({ mode: emptyMode, matrixTasks: [], githubOutputPath });
    return { mode: emptyMode, taskCount: 0, matrixTasks: [], paused: true };
  };

  let folderId = null;
  const rawFolderId = String(env.FOLDER_ID || '').trim();
  if (rawFolderId) {
    const fid = Number(rawFolderId);
    if (!Number.isInteger(fid) || fid <= 0) {
      throw new RangeError(`Invalid FOLDER_ID "${rawFolderId}": must be a positive integer.`);
    }
    folderId = fid;
    console.log(`[Config] Folder Scope:      ID ${fid}`);
    const [folderRow] = workspaceId !== null
      ? await sql`SELECT id, name, metadata FROM keyword_folders WHERE id = ${fid} AND workspace_id = ${workspaceId} LIMIT 1;`
      : await sql`SELECT id, name, metadata FROM keyword_folders WHERE id = ${fid} LIMIT 1;`;
    if (folderRow && isCreatorFolderMetadataPaused(folderRow.metadata)) {
      console.log(`\n  [!] GUARD: ${redactFolder(folderRow.name, { id: fid, env })} competitor tracking is paused.`);
      return emitPausedEmpty(mode);
    }
  }

  let telemetryCounts = { activeTrackedPinsCount: 0, activeWatchlistCreators: 0, pausedWatchlistCreators: 0, fullSweepDueCreators: 0 };
  const exceedsBoardCompactThreshold = shouldUseCompactMatrix({ itemCount: parseTargetBoardsTokens(targetBoards).length });
  const baseTask = {
    personal_boards_only: personalBoardsOnly,
    target_boards: (ciRedact || exceedsBoardCompactThreshold) ? '' : targetBoards,
    folder_id: folderId !== null ? String(folderId) : '',
    workspace_id: workspaceId !== null ? String(workspaceId) : 'all'
  };

  if (isSweepAll) {
    mode = 'creator_sweep';
    console.log(folderId !== null
      ? `\n[*] Mode Selected: MODE A (Campaign-Scoped Creator Sweep for Folder #${folderId})`
      : '\n[*] Mode Selected: MODE A (Scheduled Sweep across All Active Creators)');

    const [activeProfiles, counts] = await Promise.all([
      queryActiveCreatorsForDispatch(sql, { workspaceId, folderId }),
      queryDispatchTelemetryCounts(sql, { workspaceId, folderId })
    ]);
    telemetryCounts = counts;
    console.log(`[*] Resolved ${activeProfiles.length} active creator(s), ${counts.activeWatchlistCreators} active watchlisted (${counts.fullSweepDueCreators} full_sweep due), and ${counts.activeTrackedPinsCount} active tracked creator pin(s).`);

    const crawlMode = rawCrawlMode || 'refresh';
    const isPulseOnlyDispatch = crawlMode === 'pulse_only';

    if (activeProfiles.length === 0 && (isPulseOnlyDispatch || counts.activeTrackedPinsCount === 0)) {
      console.log('[!] Warning: Zero active creator profiles and zero tracked creator pins found. Emitting empty matrix.');
      summaryDetails = {
        mode: isPulseOnlyDispatch ? 'Scheduled Pulse-Only Creator Sweep (0 Active Accounts)' : 'Scheduled Creator Sweep (0 Active Accounts)',
        accountsCount: 0,
        activeTrackedPinsCount: isPulseOnlyDispatch ? 0 : counts.activeTrackedPinsCount,
        activeWatchlistCreators: counts.activeWatchlistCreators,
        fullSweepDueCreators: isPulseOnlyDispatch ? 0 : counts.fullSweepDueCreators,
        runnersAssigned: 0
      };
    } else {
      const maxPages = isPulseOnlyDispatch ? 1 : (validatedMaxPages ?? 3);
      const effectivePinWorkload = isPulseOnlyDispatch ? 0 : (counts.activeTrackedPinsCount + activeProfiles.length * (maxPages * 25));
      const workerCount = resolveDynamicFleetWorkerCount({ itemCount: activeProfiles.length, effectivePinWorkload, maxWorkers: laneBudget.maxShards, env });
      const compactMatrix = shouldUseCompactMatrix({ itemCount: activeProfiles.length }) || exceedsBoardCompactThreshold;

      matrixTasks = Array.from({ length: workerCount }, (_, w) => {
        const chunk = activeProfiles.filter((_, idx) => idx % workerCount === w);
        const displayLabel = chunk.length > 0
          ? formatOpaqueShardLabel({ slot: w + 1, total: workerCount, count: chunk.length, unit: 'creators' })
          : formatOpaqueShardLabel({ slot: w + 1, total: workerCount, extra: 'Tracked Pins' });
        return {
          mode: 'creator_sweep', target_account: '', display_label: displayLabel, account_name: displayLabel,
          account_id: compactMatrix ? null : (chunk[0]?.id ?? activeProfiles[0]?.id ?? null),
          account_ids: compactMatrix ? '' : chunk.map((p) => p.id).join(','),
          all_account_ids: '', accounts_count: chunk.length, compact_matrix: compactMatrix,
          tracked_pins_total: isPulseOnlyDispatch ? 0 : counts.activeTrackedPinsCount,
          full_sweep_due_creators: isPulseOnlyDispatch ? 0 : counts.fullSweepDueCreators,
          worker_index: w, worker_slot: w + 1, worker_total: workerCount, max_pages: maxPages, crawl_mode: crawlMode, ...baseTask
        };
      });
      summaryDetails = {
        mode: isPulseOnlyDispatch
          ? `Global Pulse-Only Creator Sweep (${workerCount} Worker${workerCount === 1 ? '' : 's'})`
          : `Global Phased Creator Swarm (${workerCount} Worker${workerCount === 1 ? '' : 's'})`,
        accountsCount: activeProfiles.length, accountIds: activeProfiles.map((p) => p.id),
        activeTrackedPinsCount: isPulseOnlyDispatch ? 0 : counts.activeTrackedPinsCount,
        activeWatchlistCreators: counts.activeWatchlistCreators,
        fullSweepDueCreators: isPulseOnlyDispatch ? 0 : counts.fullSweepDueCreators,
        runnersAssigned: matrixTasks.length
      };
    }
  } else if (targetHandles.length > 1) {
    mode = 'multi_account_batch';
    console.log(`\n[*] Mode Selected: MODE C (Multi-Account Parallel Batch for ${targetHandles.length} creators)`);
    const activeTargets = [];
    for (const handle of targetHandles) {
      const { paused, accRow } = await resolveOrRegisterTargetCreator(sql, handle, { workspaceId, env });
      if (!paused && accRow?.id) activeTargets.push(accRow);
    }
    if (activeTargets.length === 0) {
      console.log('\n  [!] GUARD: All targeted creators in batch are paused/blocked.');
      return emitPausedEmpty(mode);
    }
    const crawlMode = rawCrawlMode || 'sharded_boards';
    const isPulseOnlyDispatch = crawlMode === 'pulse_only';
    const maxPages = isPulseOnlyDispatch ? 1 : (validatedMaxPages ?? 1000);
    const dbBatchWorkload = isPulseOnlyDispatch
      ? 0
      : await queryBatchWorkloadCount(sql, activeTargets.map((p) => p.id), { workspaceId });
    const batchPinWorkload = isPulseOnlyDispatch
      ? 0
      : Math.max(dbBatchWorkload, activeTargets.reduce((sum, acc) => sum + Math.max(Number(acc?.total_pins || 0), maxPages * 25), 0));
    const workerCount = resolveDynamicFleetWorkerCount({ itemCount: activeTargets.length, effectivePinWorkload: batchPinWorkload, maxWorkers: laneBudget.maxShards, env });
    const compactMatrix = shouldUseCompactMatrix({ itemCount: activeTargets.length }) || exceedsBoardCompactThreshold;
    const allBatchIdsCsv = compactMatrix ? '' : activeTargets.map((p) => p.id).join(',');

    matrixTasks = Array.from({ length: workerCount }, (_, w) => {
      const chunk = activeTargets.filter((_, idx) => idx % workerCount === w);
      const displayLabel = chunk.length > 0
        ? formatOpaqueShardLabel({ slot: w + 1, total: workerCount, count: chunk.length, unit: 'creators', extra: crawlMode })
        : formatOpaqueShardLabel({ slot: w + 1, total: workerCount, extra: `${crawlMode} shard` });
      return {
        mode: 'multi_account_batch',
        target_account: (ciRedact || compactMatrix) ? '' : chunk.map((p) => p.username).join(','),
        display_label: displayLabel, account_name: displayLabel,
        account_id: compactMatrix ? null : (chunk[0]?.id ?? null),
        account_ids: compactMatrix ? '' : chunk.map((p) => p.id).join(','),
        all_account_ids: allBatchIdsCsv, accounts_count: chunk.length, compact_matrix: compactMatrix,
        worker_index: w, worker_slot: w + 1, worker_total: workerCount, max_pages: maxPages, crawl_mode: crawlMode, ...baseTask
      };
    });
    summaryDetails = {
      mode: `Multi-Account Parallel Batch (${activeTargets.length} Creators -> ${workerCount} Worker${workerCount === 1 ? '' : 's'})`,
      accountId: activeTargets[0]?.id ?? 0, accountsCount: activeTargets.length,
      accountIds: activeTargets.map((p) => p.id), runnersAssigned: matrixTasks.length
    };
  } else {
    mode = 'single_account_swarm';
    console.log(`\n[*] Mode Selected: MODE B (Single-Account Swarm for ${redactCreator(cleanTargetAccount, { env })})`);
    const { paused, accRow } = await resolveOrRegisterTargetCreator(sql, cleanTargetAccount, { workspaceId, env });
    if (paused) {
      console.log(`\n  [!] GUARD: ${redactCreator(cleanTargetAccount, { id: accRow?.id, env })} is paused/blocked across watchlist/folders.`);
      return emitPausedEmpty(mode);
    }

    console.log(`  [+] Creator Profile Confirmed: ${redactCreator(accRow.username, { id: accRow.id, env })}`);
    const crawlMode = rawCrawlMode || 'sharded_boards';
    const isPulseOnlyDispatch = crawlMode === 'pulse_only';
    const maxPages = isPulseOnlyDispatch ? 1 : (validatedMaxPages ?? 1000);
    const effectivePinWorkload = isPulseOnlyDispatch ? 0 : Math.max(Math.max(0, Number(accRow.total_pins) || 0), maxPages * 25);
    const workerCount = resolveDynamicFleetWorkerCount({ itemCount: 1, effectivePinWorkload, maxWorkers: laneBudget.maxShards, env });

    matrixTasks = Array.from({ length: workerCount }, (_, idx) => {
      const displayLabel = formatOpaqueShardLabel({ slot: idx + 1, total: workerCount, entityLabel: 'Creator', entityId: accRow.id, extra: crawlMode });
      return {
        mode: 'single_account_swarm', target_account: ciRedact ? '' : accRow.username,
        display_label: displayLabel, account_name: `Creator #${accRow.id}`,
        account_id: accRow.id, account_ids: String(accRow.id), all_account_ids: String(accRow.id), accounts_count: 1,
        compact_matrix: exceedsBoardCompactThreshold,
        worker_index: idx, worker_slot: idx + 1, worker_total: workerCount, max_pages: maxPages, crawl_mode: crawlMode, ...baseTask
      };
    });
    summaryDetails = {
      mode: `Single-Account Distributed Swarm (${workerCount} Worker${workerCount === 1 ? '' : 's'})`,
      targetAccount: `Creator #${accRow.id}`, accountId: accRow.id, runnersAssigned: matrixTasks.length
    };
  }

  const bounded = enforceBoundedFleetMatrix(matrixTasks, {
    label: 'Creator fleet matrix_tasks',
    compactFn: (tasks) => tasks.map((t) => ({
      ...t,
      target_account: '',
      target_boards: '',
      account_id: t.mode === 'single_account_swarm' ? t.account_id : null,
      account_ids: t.mode === 'single_account_swarm' ? t.account_ids : '',
      all_account_ids: t.mode === 'single_account_swarm' ? t.all_account_ids : '',
      compact_matrix: true
    }))
  });
  matrixTasks = bounded.matrixTasks;
  await emitFleetDispatchOutputs({ mode, matrixTasks, githubOutputPath, label: 'Creator fleet matrix_tasks' });

  console.log('\n================================================================');
  console.log(`✅ CREATOR FLEET DISPATCH COMPLETE (mode=${mode}, tasks=${matrixTasks.length})`);
  console.log('================================================================');

  if (stepSummaryPath && appendStepSummary(buildDispatchStepSummaryMarkdown({ mode, matrixTasks, summaryDetails }), stepSummaryPath)) {
    console.log('[+] Wrote Creator Dispatcher Markdown to $GITHUB_STEP_SUMMARY');
  }

  return { mode, taskCount: matrixTasks.length, matrixTasks, ...telemetryCounts };
}

/**
 * Stage 2: Creator Fleet Telemetry & Executive Report Consolidation Engine
 */
export async function runCreatorFleetConsolidate({
  sql,
  env = process.env,
  pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators
}) {
  const mode = String(env.MODE || 'creator_sweep').toLowerCase().trim();
  const rawTargetAccount = String(env.TARGET_ACCOUNT || '').trim();
  const targetAccount = isWildcardTarget(rawTargetAccount) ? '' : parseTargetAccountsCsv(rawTargetAccount);
  const workspaceId = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const fleetStatus = formatFleetStatusBadge(env);

  console.log('================================================================');
  console.log('   📊 STAGE 2: CREATOR FLEET CONSOLIDATOR & EXECUTIVE REPORT');
  console.log('================================================================');

  await healCreatorCeilings(sql, { includeSnapshots: true });
  const pruneRes = await runDeadCreatorPruneSafe(sql, pruneDeadZeroOneCreatorsFn, 'Consolidate');

  const [activeProfiles, counts, topRisingPins] = await Promise.all([
    queryConsolidateCreatorMatrix(sql, targetAccount),
    queryDispatchTelemetryCounts(sql, { workspaceId }),
    queryConsolidateTopRisingPins(sql, targetAccount)
  ]);

  const totals = {
    totalActiveCreators: activeProfiles.length,
    totalCombinedAudience: activeProfiles.reduce((acc, p) => acc + Number(p.total_audience || 0), 0),
    totalCombinedImpressions: activeProfiles.reduce((acc, p) => acc + Number(p.impressions || 0), 0),
    totalCatalogPins: activeProfiles.reduce((acc, p) => acc + Number(p.catalog_pins || 0), 0),
    totalQualifiedWinners: activeProfiles.reduce((acc, p) => acc + Number(p.qualified_winners || 0), 0),
    activeTrackedPinsCount: counts.activeTrackedPinsCount
  };

  const mdReport = buildConsolidateStepSummaryMarkdown({ mode, fleetStatus, activeProfiles, topRisingPins, totals });
  if (appendStepSummary(mdReport, env.GITHUB_STEP_SUMMARY || null)) {
    console.log('[+] Successfully wrote Creator Consolidation Markdown to $GITHUB_STEP_SUMMARY');
  }

  try {
    await sql`ANALYZE competitor_profiles, competitor_boards, competitor_board_pins, competitor_history_snapshots, workspace_creator_tracked_pins, universal_master_pins;`;
  } catch (vErr) {
    if (isFatalPgSqlError(vErr)) throw vErr;
    console.warn('[!] ANALYZE Creator Hub tables warning:', redactCredentialSecrets(redactText(vErr?.message || String(vErr))));
  }

  console.log('\n================================================================');
  console.log('✅ CREATOR FLEET CONSOLIDATION COMPLETE');
  console.log('================================================================');
  return {
    mode,
    totalActiveCreators: totals.totalActiveCreators,
    totalCatalogPins: totals.totalCatalogPins,
    totalQualifiedWinners: totals.totalQualifiedWinners,
    activeTrackedPinsCount: totals.activeTrackedPinsCount,
    prunedCount: Number(pruneRes?.deleted_count || 0)
  };
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runTwoStageFleetCli({
    prefix: 'creator-fleet',
    parseArgsFn: parseCreatorFleetArgs,
    dispatchFn: runCreatorFleetDispatch,
    consolidateFn: runCreatorFleetConsolidate
  }).catch((err) => {
    console.error('[-] Fatal Creator Fleet Error:', redactCredentialSecrets(redactText(err?.message || String(err))));
    process.exit(1);
  });
}
