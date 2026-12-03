#!/usr/bin/env node

/**
 * scripts/creator-fleet.mjs
 *
 * Unified Creator Intelligence Fleet Orchestrator:
 *   --stage=dispatch    -> Stage 0 Dynamic 20-Runner Swarm Dispatcher (Modes A / B)
 *   --stage=consolidate -> Stage 2 Creator Telemetry, Snapshot Healing & Executive Report Consolidator
 *
 * // [INVARIANT: DETERMINISTIC-CRC32-SHARDING]
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePinterestUsername } from '../src/domain/normalizers.mjs';
import { pruneDeadZeroOneCreators } from '../src/modules/creators/competitors-crud.mjs';
import {
  runFleetLifecycle,
  writeGitHubOutput,
  appendStepSummary,
  parseCliFlags,
  DEFAULT_FLEET_WORKER_TOTAL
} from './lib/fleet-runner.mjs';
import {
  parseOptionalWorkspaceId,
  isFolderMetadataPaused,
  healCreatorCeilings,
  queryActiveCreatorsForDispatch,
  queryDispatchTelemetryCounts,
  resolveOrRegisterTargetCreator,
  queryConsolidateCreatorMatrix,
  queryConsolidateTopRisingPins
} from './lib/creator-fleet-helpers.mjs';
import {
  buildDispatchStepSummaryMarkdown,
  buildConsolidateStepSummaryMarkdown
} from './lib/creator-fleet-reports.mjs';

export const VALID_CREATOR_FLEET_STAGES = Object.freeze(['dispatch', 'consolidate']);

/**
 * Parses and validates `--stage=dispatch|consolidate` CLI arguments.
 */
export function parseCreatorFleetArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv);
  const rawStage = String(flags.stage ?? env?.FLEET_STAGE ?? '').trim().toLowerCase();
  if (!VALID_CREATOR_FLEET_STAGES.includes(rawStage)) {
    throw new Error(
      `Invalid or missing --stage="${rawStage}" for creator-fleet.mjs. Expected --stage=dispatch or --stage=consolidate.`
    );
  }
  return { stage: rawStage, flags };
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

  try {
    const prePruneRes = await pruneDeadZeroOneCreatorsFn(sql, { requireMultiStrike: false });
    if (prePruneRes?.deleted_count > 0) {
      console.log(
        `[*] Dispatch pre-pass permanently purged ${prePruneRes.deleted_count} dead (0/0 or 1/1) creator account(s) ` +
        `(watchlist cleaned: ${prePruneRes.deleted_watchlist_count || 0}).`
      );
    }
  } catch (pruneErr) {
    console.warn('[!] Dispatch dead creator pre-prune warning:', pruneErr?.message || pruneErr);
  }

  const isSweepAll = !rawTargetAccount ||
    rawTargetAccount.toLowerCase() === 'all' ||
    rawTargetAccount.toLowerCase() === 'cron' ||
    rawTargetAccount.toLowerCase() === '*';

  const cleanTargetAccount = normalizePinterestUsername(rawTargetAccount);

  console.log(`[Config] Target Account:    "${rawTargetAccount ? '@' + cleanTargetAccount : '<ALL ACTIVE CREATORS>'}"`);
  console.log(`[Config] Workspace Scope:   "${workspaceId ?? 'all'}"`);
  console.log(`[Config] Crawl Mode:        "${rawCrawlMode || (isSweepAll ? 'refresh' : 'sharded_boards')}"`);
  console.log(`[Config] Max Pages Cap:     "${validatedMaxPages ?? (isSweepAll ? '3' : '1000')}"`);
  console.log(`[Config] Personal Only:     ${personalBoardsOnly}`);
  console.log(`[Config] Target Boards:     "${targetBoards || '<ALL BOARDS>'}"`);

  let mode = 'creator_sweep';
  let matrixTasks = [];
  let summaryDetails = {};
  const WORKER_COUNT = DEFAULT_FLEET_WORKER_TOTAL;

  const rawFolderId = String(env.FOLDER_ID || '').trim();
  if (rawFolderId) {
    const fid = Number(rawFolderId);
    if (!Number.isInteger(fid) || fid <= 0) {
      throw new RangeError(`Invalid FOLDER_ID "${rawFolderId}": must be a positive integer.`);
    }
    console.log(`[Config] Folder Scope:      ID ${fid}`);
    const [folderRow] = workspaceId !== null
      ? await sql`SELECT id, name, metadata FROM keyword_folders WHERE id = ${fid} AND COALESCE(workspace_id, 1) = ${workspaceId} LIMIT 1;`
      : await sql`SELECT id, name, metadata FROM keyword_folders WHERE id = ${fid} LIMIT 1;`;
    if (folderRow && isFolderMetadataPaused(folderRow.metadata)) {
      console.log(`\n  [!] GUARD: Folder "${folderRow.name}" competitor tracking is paused.`);
      await writeGitHubOutput('mode', mode, githubOutputPath);
      await writeGitHubOutput('task_count', '0', githubOutputPath);
      await writeGitHubOutput('matrix_tasks', '[]', githubOutputPath);
      return { mode, taskCount: 0, matrixTasks: [], paused: true };
    }
  }

  let telemetryCounts = {
    activeTrackedPinsCount: 0,
    activeWatchlistCreators: 0,
    pausedWatchlistCreators: 0,
    fullSweepDueCreators: 0
  };

  if (isSweepAll) {
    mode = 'creator_sweep';
    console.log('\n[*] Mode Selected: MODE A (Scheduled Sweep across All Active Creators)');

    const [activeProfiles, counts] = await Promise.all([
      queryActiveCreatorsForDispatch(sql, { workspaceId }),
      queryDispatchTelemetryCounts(sql, { workspaceId })
    ]);
    telemetryCounts = counts;

    console.log(
      `[*] Resolved ${activeProfiles.length} active creator(s), ` +
      `${counts.activeWatchlistCreators} active watchlisted (${counts.fullSweepDueCreators} full_sweep due), ` +
      `and ${counts.activeTrackedPinsCount} active tracked creator pin(s).`
    );

    if (activeProfiles.length === 0 && counts.activeTrackedPinsCount === 0) {
      console.log('[!] Warning: Zero active creator profiles and zero tracked creator pins found. Emitting empty matrix.');
      matrixTasks = [];
      summaryDetails = {
        mode: 'Scheduled Creator Sweep (0 Active Accounts)',
        accountsCount: 0,
        activeTrackedPinsCount: 0,
        activeWatchlistCreators: counts.activeWatchlistCreators,
        fullSweepDueCreators: counts.fullSweepDueCreators,
        runnersAssigned: 0
      };
    } else {
      const maxPages = validatedMaxPages ?? 3;
      const crawlMode = rawCrawlMode || 'refresh';

      matrixTasks = Array.from({ length: WORKER_COUNT }, (_, w) => {
        const chunk = activeProfiles.filter((_, idx) => idx % WORKER_COUNT === w);
        return {
          mode: 'creator_sweep',
          target_account: '',
          account_name: chunk.length > 0
            ? `@${chunk[0].username} (+${Math.max(0, chunk.length - 1)} creators)`
            : `Creator Swarm Worker #${w + 1}`,
          account_id: chunk[0]?.id ?? activeProfiles[0]?.id ?? null,
          account_ids: chunk.map((p) => p.id).join(','),
          account_usernames: chunk.map((p) => p.username).join(','),
          all_account_ids: '',
          accounts_count: chunk.length,
          tracked_pins_total: counts.activeTrackedPinsCount,
          full_sweep_due_creators: counts.fullSweepDueCreators,
          worker_index: w,
          worker_slot: w + 1,
          worker_total: WORKER_COUNT,
          max_pages: maxPages,
          crawl_mode: crawlMode,
          personal_boards_only: personalBoardsOnly,
          target_boards: targetBoards,
          workspace_id: workspaceId !== null ? String(workspaceId) : 'all'
        };
      });

      summaryDetails = {
        mode: 'Global Phased Creator Swarm (20 Persistent Workers)',
        accountsCount: activeProfiles.length,
        activeTrackedPinsCount: counts.activeTrackedPinsCount,
        activeWatchlistCreators: counts.activeWatchlistCreators,
        fullSweepDueCreators: counts.fullSweepDueCreators,
        runnersAssigned: matrixTasks.length,
        accountsList: activeProfiles.map((p) => '@' + p.username)
      };
    }
  } else {
    mode = 'single_account_swarm';
    console.log(`\n[*] Mode Selected: MODE B (Single-Account 20-Worker Swarm for @${cleanTargetAccount})`);
    const { paused, accRow } = await resolveOrRegisterTargetCreator(sql, cleanTargetAccount, { workspaceId });
    if (paused) {
      console.log(`\n  [!] GUARD: Creator @${cleanTargetAccount} is paused/blocked across watchlist/folders.`);
      await writeGitHubOutput('mode', mode, githubOutputPath);
      await writeGitHubOutput('task_count', '0', githubOutputPath);
      await writeGitHubOutput('matrix_tasks', '[]', githubOutputPath);
      return { mode, taskCount: 0, matrixTasks: [], paused: true };
    }

    console.log(`  [+] Creator Profile Confirmed: @${accRow.username} (ID: ${accRow.id})`);
    const maxPages = validatedMaxPages ?? 1000;
    const crawlMode = rawCrawlMode || 'sharded_boards';

    matrixTasks = Array.from({ length: WORKER_COUNT }, (_, idx) => ({
      mode: 'single_account_swarm',
      target_account: accRow.username,
      account_name: `@${accRow.username}`,
      account_id: accRow.id,
      account_ids: String(accRow.id),
      account_usernames: accRow.username,
      all_account_ids: String(accRow.id),
      accounts_count: 1,
      worker_index: idx,
      worker_slot: idx + 1,
      worker_total: WORKER_COUNT,
      max_pages: maxPages,
      crawl_mode: crawlMode,
      personal_boards_only: personalBoardsOnly,
      target_boards: targetBoards,
      workspace_id: workspaceId !== null ? String(workspaceId) : 'all'
    }));

    summaryDetails = {
      mode: 'Single-Account Distributed 20-Worker Swarm',
      targetAccount: '@' + accRow.username,
      accountId: accRow.id,
      runnersAssigned: matrixTasks.length
    };
  }

  const matrixJson = JSON.stringify(matrixTasks);
  await writeGitHubOutput('mode', mode, githubOutputPath);
  await writeGitHubOutput('task_count', String(matrixTasks.length), githubOutputPath);
  await writeGitHubOutput('matrix_tasks', matrixJson, githubOutputPath);

  console.log('\n================================================================');
  console.log(`✅ CREATOR FLEET DISPATCH COMPLETE (mode=${mode}, tasks=${matrixTasks.length})`);
  console.log('================================================================');

  if (stepSummaryPath) {
    const md = buildDispatchStepSummaryMarkdown({ mode, matrixTasks, summaryDetails });
    if (appendStepSummary(md, stepSummaryPath)) {
      console.log('[+] Wrote Creator Dispatcher Markdown to $GITHUB_STEP_SUMMARY');
    }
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
  const isSweepAll = !rawTargetAccount ||
    rawTargetAccount.toLowerCase() === 'all' ||
    rawTargetAccount.toLowerCase() === 'cron' ||
    rawTargetAccount.toLowerCase() === '*';
  const targetAccount = isSweepAll ? '' : rawTargetAccount.replace(/^@+/, '').toLowerCase();
  const workspaceId = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const stage1Result = String(env.STAGE1_RESULT || 'success').toLowerCase().trim();
  const fleetStatus = (stage1Result !== 'success' && stage1Result !== '')
    ? `🟡 **Partial Run (Stage 1 status: ${stage1Result})**`
    : '🟢 **Completed Successfully**';
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;

  console.log('================================================================');
  console.log('   📊 STAGE 2: CREATOR FLEET CONSOLIDATOR & EXECUTIVE REPORT');
  console.log('================================================================');

  await healCreatorCeilings(sql, { includeSnapshots: true });

  let pruneRes = { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  try {
    pruneRes = await pruneDeadZeroOneCreatorsFn(sql, { requireMultiStrike: false });
    if (pruneRes?.deleted_count > 0) {
      console.log(
        `[*] Permanently purged ${pruneRes.deleted_count} dead (0/0 or 1/1) creator account(s) ` +
        `(watchlist cleaned: ${pruneRes.deleted_watchlist_count || 0}).`
      );
    }
  } catch (pruneErr) {
    console.warn('[!] Dead creator auto-prune warning:', pruneErr?.message || pruneErr);
  }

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

  const mdReport = buildConsolidateStepSummaryMarkdown({
    mode,
    fleetStatus,
    activeProfiles,
    topRisingPins,
    totals
  });

  if (appendStepSummary(mdReport, stepSummaryPath)) {
    console.log('[+] Successfully wrote Creator Consolidation Markdown to $GITHUB_STEP_SUMMARY');
  }

  try {
    await sql`ANALYZE competitor_profiles, competitor_boards, competitor_board_pins, competitor_history_snapshots, workspace_creator_tracked_pins, universal_master_pins;`
      .catch((err) => console.warn('    [!] ANALYZE Creator Hub tables warning:', err.message));
  } catch (vErr) {
    console.warn('[!] ANALYZE warning (non-fatal):', vErr.message);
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

async function runCreatorFleet(argv = process.argv.slice(2), options = {}) {
  const env = options.env || process.env;
  const { stage } = parseCreatorFleetArgs(argv, env);
  const sqlOptions = stage === 'consolidate'
    ? { connection: { statement_timeout: 120000 } }
    : undefined;

  return runFleetLifecycle(
    `creator-fleet-${stage}`,
    async ({ sql }) => (stage === 'dispatch'
      ? runCreatorFleetDispatch({ sql, env })
      : runCreatorFleetConsolidate({ sql, env })),
    { ...options, sqlOptions: options.sqlOptions ?? sqlOptions }
  );
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runCreatorFleet().catch((err) => {
    console.error('[-] Fatal Creator Fleet Error:', err?.message || err);
    process.exit(1);
  });
}
