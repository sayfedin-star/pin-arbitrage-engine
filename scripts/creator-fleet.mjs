#!/usr/bin/env node

/**
 * scripts/creator-fleet.mjs
 *
 * Unified Creator Intelligence Fleet Orchestrator:
 *   --stage=dispatch    -> Stage 0 Dynamic 20-Runner Swarm Dispatcher (Modes A / B / C + <=5 Inline Fast-Path)
 *   --stage=consolidate -> Stage 2 Creator Telemetry, Snapshot Healing & Executive Report Consolidator
 *
 * // [INVARIANT: DETERMINISTIC-CRC32-SHARDING]
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTargetBoardsTokens } from '../src/domain/board-matcher.mjs';
import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-crud.mjs';
import {
  isCiRedactionEnabled, redactCredentialSecrets, redactCreator, redactFolder, redactText
} from '../src/lib/ci-redaction.mjs';
import { isWildcardTarget, shouldUseCompactMatrix } from './lib/fleet-matrix.mjs';
import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../src/modules/overnight/overnight-collision-guard.mjs';
import {
  appendStepSummary, parseOptionalWorkspaceId,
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
import {
  buildModeACreatorSweepPlan,
  buildModeCMultiAccountPlan,
  buildModeBSingleAccountPlan,
  compactCreatorMatrixTasks,
  shouldRunCreatorInlineFastPath,
  executeCreatorInlineFastPath
} from './lib/creator-fleet-inline-fastpath.mjs';

export const VALID_CREATOR_FLEET_STAGES = Object.freeze(['dispatch', 'consolidate']);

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
  signal = null,
  pruneDeadZeroOneCreatorsFn = pruneDeadZeroOneCreators,
  runInlineWorkerFn = null,
  runInlineConsolidateFn = null
}) {
  const rawTargetAccount = String(env.TARGET_ACCOUNT || '').trim();
  const rawCrawlMode = String(env.CRAWL_MODE || '').trim().toLowerCase();
  const rawMaxPages = String(env.MAX_PAGES || '').trim();
  const workspaceId = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const personalBoardsOnly = env.PERSONAL_BOARDS_ONLY !== 'false';
  const targetBoards = String(env.TARGET_BOARDS || '').trim();
  const [stepSummaryPath, githubOutputPath] = [env.GITHUB_STEP_SUMMARY || null, env.GITHUB_OUTPUT || null];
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

  console.log('================================================================\n   🚀 CREATOR INTELLIGENCE FLEET DISPATCHER (20-RUNNER SWARM)\n================================================================');
  await healCreatorCeilings(sql, { includeSnapshots: false });
  await runDeadCreatorPruneSafe(sql, pruneDeadZeroOneCreatorsFn, 'Dispatch pre-pass');

  const isSweepAll = isWildcardTarget(rawTargetAccount);
  const targetHandles = isSweepAll ? [] : parseTargetAccountsCsv(rawTargetAccount);
  const cleanTargetAccount = targetHandles[0] || '';
  const ciRedact = isCiRedactionEnabled(env);
  if (!isSweepAll && targetHandles.length === 0) throw new RangeError('Invalid TARGET_ACCOUNT: no valid Pinterest usernames found.');

  const targetLogLabel = !rawTargetAccount
    ? '<ALL ACTIVE CREATORS>'
    : (isSweepAll
      ? rawTargetAccount
      : (targetHandles.length > 1
        ? `${targetHandles.length} creators (${ciRedact ? '[redacted]' : targetHandles.slice(0, 5).map((h) => `@${h}`).join(', ')})`
        : redactCreator(cleanTargetAccount, { env })));
  console.log(
    `[Config] Target Account: "${targetLogLabel}" | Workspace: "${workspaceId ?? 'all'}" | ` +
    `Mode: "${rawCrawlMode || (isSweepAll ? 'refresh' : 'sharded_boards')}" | ` +
    `Max Pages: "${rawCrawlMode === 'pulse_only' ? '1' : (validatedMaxPages ?? (isSweepAll ? '3' : '1000'))}" | ` +
    `Personal Only: ${personalBoardsOnly} | Boards: "${targetBoards ? (ciRedact ? '[redacted]' : targetBoards) : '<ALL BOARDS>'}"`
  );

  let mode = 'creator_sweep';
  let plan = { matrixTasks: [], summaryDetails: {}, crawlMode: rawCrawlMode || 'refresh', maxPages: validatedMaxPages ?? 3, targetAccounts: [] };
  const emitPausedEmpty = async (emptyMode) => {
    await emitFleetDispatchOutputs({ mode: emptyMode, matrixTasks: [], githubOutputPath, extraOutputs: { ran_inline: 'false' } });
    return { mode: emptyMode, taskCount: 0, matrixTasks: [], ranInline: false, paused: true };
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
      ? await sql`SELECT id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled FROM keyword_folders WHERE id = ${fid} AND workspace_id = ${workspaceId} LIMIT 1;`
      : await sql`SELECT id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled FROM keyword_folders WHERE id = ${fid} LIMIT 1;`;
    if (
      folderRow
      && folderRow.serp_crawl_enabled === false
      && folderRow.newborn_crawl_enabled === false
      && folderRow.velocity_tracking_enabled === false
    ) {
      console.log(`\n  [!] GUARD: ${redactFolder(folderRow.name, { id: fid, env })} has all campaign switches disabled.`);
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
    console.log(`[*] Resolved ${activeProfiles.length} active creator(s), ${counts.activeWatchlistCreators} active watchlisted (${counts.fullSweepDueCreators} full_sweep due), and ${counts.activeTrackedPinsCount} Stage 2 full-sweep/manual tracked creator pin(s).`);
    plan = buildModeACreatorSweepPlan({
      activeProfiles, counts, rawCrawlMode, validatedMaxPages, laneBudget, baseTask, exceedsBoardCompactThreshold
    });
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
    plan = buildModeCMultiAccountPlan({
      activeTargets, rawCrawlMode, validatedMaxPages, laneBudget, baseTask, ciRedact, exceedsBoardCompactThreshold
    });
  } else {
    mode = 'single_account_swarm';
    console.log(`\n[*] Mode Selected: MODE B (Single-Account Swarm for ${redactCreator(cleanTargetAccount, { env })})`);
    const { paused, accRow } = await resolveOrRegisterTargetCreator(sql, cleanTargetAccount, { workspaceId, env });
    if (paused) {
      console.log(`\n  [!] GUARD: ${redactCreator(cleanTargetAccount, { id: accRow?.id, env })} is paused/blocked across watchlist/folders.`);
      return emitPausedEmpty(mode);
    }
    console.log(`  [+] Creator Profile Confirmed: ${redactCreator(accRow.username, { id: accRow.id, env })}`);
    plan = buildModeBSingleAccountPlan({
      accRow, rawCrawlMode, validatedMaxPages, laneBudget, baseTask, ciRedact, exceedsBoardCompactThreshold
    });
  }

  if (shouldRunCreatorInlineFastPath({
    env, runInlineWorkerFn, creatorsCount: plan.targetAccounts.length,
    activeTrackedPinsCount: telemetryCounts.activeTrackedPinsCount,
    fullSweepDueCreators: telemetryCounts.fullSweepDueCreators,
    crawlMode: plan.crawlMode, maxPages: plan.maxPages
  })) {
    return executeCreatorInlineFastPath({
      sql, env, signal, mode, targetAccounts: plan.targetAccounts, rawTargetAccount, targetBoards,
      personalBoardsOnly, workspaceId, folderId, crawlMode: plan.crawlMode, maxPages: plan.maxPages,
      telemetryCounts, githubOutputPath, stepSummaryPath, runInlineWorkerFn,
      consolidateFn: typeof runInlineConsolidateFn === 'function' ? runInlineConsolidateFn : runCreatorFleetConsolidate,
      pruneDeadZeroOneCreatorsFn
    });
  }

  const { matrixTasks } = enforceBoundedFleetMatrix(plan.matrixTasks, {
    label: 'Creator fleet matrix_tasks', compactFn: compactCreatorMatrixTasks
  });
  await emitFleetDispatchOutputs({
    mode, matrixTasks, githubOutputPath, extraOutputs: { ran_inline: 'false' }, label: 'Creator fleet matrix_tasks'
  });

  console.log(`\n✅ CREATOR FLEET DISPATCH COMPLETE (mode=${mode}, tasks=${matrixTasks.length}, ran_inline=false)`);
  if (stepSummaryPath && appendStepSummary(buildDispatchStepSummaryMarkdown({ mode, matrixTasks, summaryDetails: plan.summaryDetails }), stepSummaryPath)) {
    console.log('[+] Wrote Creator Dispatcher Markdown to $GITHUB_STEP_SUMMARY');
  }
  return { mode, taskCount: matrixTasks.length, matrixTasks, ranInline: false, ...telemetryCounts };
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
