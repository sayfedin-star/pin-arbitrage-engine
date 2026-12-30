#!/usr/bin/env node

/**
 * scripts/creator-velocity-crawler.mjs
 *
 * Creator Intelligence & Velocity Autonomous Fleet Worker (20-Runner Swarm)
 *
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 * // [INVARIANT: DETERMINISTIC-CRC32-SHARDING]
 * // [INVARIANT: ONE-WAY-PROMOTION]
 *
 * Execution Modes:
 * 1. MODE='creator_sweep' (Scheduled Multi-Creator Phased Swarm):
 *    - Phase 1A: Daily lightweight zero-cookie `UserResource/get` + immediate
 *      zero-tolerance `(0, 0)` & `(1, 1)` dead-account purge.
 *    - Phase 1B: Watchlisted `full_sweep` (Incremental 7d Fast-Sync + weekly
 *      Board totals/gains refresh, 100% zero-cookie without auth cookie gate)
 *      for unpaused due creators, stamping `last_swept_at` & `next_sweep_at`.
 *
 * 2. MODE='single_account_swarm' (Single-Account 20-Worker Swarm):
 *    - Zero-cookie profile, boards, and catalog hydration across 20 workers.
 *
 * 3. MODE='multi_account_batch' (Multi-Account Interactive Batch):
 *    - Zero-cookie profile, boards, and tracked-pin catalog hydration across workers.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePinterestUsername } from '../src/domain/normalizers.mjs';
import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  clampInt,
  parseBoolFlag,
  parseCsvPositiveInts,
  parseOptionalPositiveInt,
  parseOptionalWorkspaceId
} from './lib/fleet-matrix.mjs';
import {
  appendStepSummary,
  runFleetLifecycle,
  resolveWorkerPartition
} from './lib/fleet-runner.mjs';
import { redactCreator, redactText } from '../src/lib/ci-redaction.mjs';
import {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep,
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk
} from './lib/creator-velocity-context.mjs';
import {
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin
} from './lib/creator-velocity-pin-refresh.mjs';
import {
  purgeDeadCreatorsImmediate,
  runPhase1ABatchPulse
} from './lib/creator-velocity-phase1a.mjs';
import {
  runPhase1BWatchlistFullSweep,
  runModeACreatorSweep
} from './lib/creator-velocity-phase1b.mjs';
import { runSingleAccountSwarm } from './lib/creator-velocity-swarm.mjs';
import { parseTargetAccountsCsv } from './lib/creator-fleet-helpers.mjs';
import {
  resolveAssignedAccountIds,
  resolveAllBatchAccountIds,
  runMultiAccountBatchWorker
} from './lib/creator-velocity-worker-slices.mjs';

export {
  parseWorkerRuntimeEnv, run as runCreatorVelocityWorker, runMultiAccountBatchWorker, isWatchlistFullSweepDue, loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep, updateCreatorPhase1Metadata, flushCreatorProfilesChunk,
  prehydrateCreatorCatalogWithPidgets, processCreatorCatalogPin, purgeDeadCreatorsImmediate,
  runPhase1ABatchPulse, runPhase1BWatchlistFullSweep
};

const isDirectCrawlerRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('creator-velocity-crawler.mjs')
  )
);

const CREATOR_SOFT_WALL_CLOCK_MS = 45 * 60 * 1000;

function parseWorkerRuntimeEnv(env = process.env) {
  const mode = String(env.MODE || 'creator_sweep').toLowerCase().trim();
  const { workerIndex, workerTotal } = resolveWorkerPartition({ env });
  const compactMatrix = parseBoolFlag(env.COMPACT_MATRIX, false);
  const hasExplicitAccountIdsEnv = env.ACCOUNT_IDS !== undefined;
  const hasExplicitAllAccountIdsEnv = env.ALL_ACCOUNT_IDS !== undefined;
  const targetAccountInput = normalizePinterestUsername(env.TARGET_ACCOUNT || '');
  const targetAccountsInput = parseTargetAccountsCsv(env.TARGET_ACCOUNT || '');
  const accountIdInput = parseOptionalPositiveInt(env.ACCOUNT_ID, 'ACCOUNT_ID');
  const accountIdsInput = parseCsvPositiveInts(env.ACCOUNT_IDS);
  const allAccountIdsInput = parseCsvPositiveInts(env.ALL_ACCOUNT_IDS);
  const workspaceIdInput = parseOptionalWorkspaceId(env.WORKSPACE_ID);
  const folderIdInput = parseOptionalPositiveInt(env.FOLDER_ID, 'FOLDER_ID');
  const crawlMode = String(env.CRAWL_MODE || 'refresh').toLowerCase().trim();
  const defaultMaxPages = mode === 'creator_sweep' ? 500 : 1000;
  const maxPages = crawlMode === 'pulse_only' ? 1 : clampInt(env.MAX_PAGES, defaultMaxPages, 1, 2000);
  const personalBoardsOnly = env.PERSONAL_BOARDS_ONLY !== 'false';
  const targetBoardsInput = String(env.TARGET_BOARDS || '').trim();
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;
  const rawPhase2Max = String(env.PHASE2_MAX_PINS ?? '').trim().toLowerCase();
  const phase2MaxPins = (!rawPhase2Max || rawPhase2Max === '0' || rawPhase2Max === 'all' || rawPhase2Max === 'unlimited')
    ? null
    : clampInt(rawPhase2Max, 1000, 1, 100000);
  const phase2MaxDeepFallback = clampInt(env.PHASE2_MAX_DEEP_FALLBACK, 100, 0, 2000);
  const phase2FreshHours = clampInt(env.PHASE2_FRESHNESS_HOURS, 18, 1);
  const softWallClockMs = clampInt(
    env.CREATOR_SOFT_WALL_CLOCK_MS ?? env.SOFT_WALL_CLOCK_MS,
    CREATOR_SOFT_WALL_CLOCK_MS, 1000, 120 * 60 * 1000
  );

  return {
    mode, compactMatrix, workerIndex, workerTotal, hasExplicitAccountIdsEnv, hasExplicitAllAccountIdsEnv,
    targetAccountInput, targetAccountsInput, accountIdInput, accountIdsInput, allAccountIdsInput, workspaceIdInput,
    folderIdInput, crawlMode, maxPages, personalBoardsOnly, targetBoardsInput, stepSummaryPath,
    phase2MaxPins, phase2MaxDeepFallback, phase2FreshHours, softWallClockMs
  };
}

/**
 * Main Swarm Worker Engine
 */
async function run({ sql: dbSql, signal = null, env = process.env, runModeACreatorSweepFn = runModeACreatorSweep } = {}) {
  const cfg = parseWorkerRuntimeEnv(env);
  const deadlineMs = cfg.softWallClockMs > 0 ? (Date.now() + cfg.softWallClockMs) : null;

  console.log('================================================================');
  console.log(`   🐝 CREATOR VELOCITY WORKER #${cfg.workerIndex + 1}/${cfg.workerTotal}`);
  console.log('================================================================');
  console.log(`[Worker] Mode:           ${cfg.mode}`);
  console.log(`[Worker] Target Account: "${cfg.targetAccountInput ? redactCreator(cfg.targetAccountInput, { id: cfg.accountIdInput, env }) : '<ALL>'}"`);
  console.log(`[Worker] Workspace:      ${cfg.workspaceIdInput ?? 'all'}`);
  console.log(`[Worker] Worker Slot:    ${cfg.workerIndex + 1} of ${cfg.workerTotal}`);
  console.log(`[Worker] Max Pages:      ${cfg.maxPages}`);
  console.log(`[Worker] Phase2 Cap:     ${cfg.phase2MaxPins ?? 'uncapped'} | Soft Wall-Clock: ${Math.round(cfg.softWallClockMs / 60000)}m`);

  if (cfg.mode === 'single_account_swarm') {
    return runSingleAccountSwarm(dbSql, { ...cfg, env }, { signal, deadlineMs });
  }
  if (cfg.mode === 'multi_account_batch') {
    const myAccountIds = await resolveAssignedAccountIds(dbSql, cfg);
    const allBatchAccountIds = await resolveAllBatchAccountIds(dbSql, cfg, myAccountIds);
    const idsToLoad = allBatchAccountIds.length > 0 ? allBatchAccountIds : myAccountIds;
    const allBatchAccounts = idsToLoad.length > 0
      ? await dbSql`
          SELECT id, username, display_name, avatar_url, bio, website_url, monthly_reach, profile_views,
                 total_pins, total_boards, follower_count, following_count, profile_status, metadata
          FROM competitor_profiles
          WHERE id = ANY(${idsToLoad}::int[])
          ORDER BY array_position(${idsToLoad}::int[], id);
        `
      : [];
    const myIdSet = new Set(myAccountIds);
    const myAccounts = allBatchAccounts.filter((acc) => myIdSet.has(Number(acc.id)));
    const batchRes = await runMultiAccountBatchWorker(dbSql, myAccounts, { ...cfg, allBatchAccounts }, { env, signal, deadlineMs });
    console.log(`\n✅ Multi-Account Batch Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Complete: processed=${batchRes.accountsProcessed}/${batchRes.accountsAssigned}, boards=${batchRes.boardsCrawled}, phase2=${batchRes.phase2RefreshedCount || 0}, stamped=${batchRes.stampedCount}.`);
    if (cfg.stepSummaryPath) {
      appendStepSummary(
        `### 🐝 Multi-Account Batch Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Summary\n\n` +
        `- **Assigned Creators Processed**: **${batchRes.accountsProcessed}/${batchRes.accountsAssigned}** (Mode: \`${cfg.crawlMode}\`)\n` +
        `- **Boards Crawled**: **${batchRes.boardsCrawled}** | **Phase-2 Pins Refreshed**: **${batchRes.phase2RefreshedCount || 0}** | **Watchlist Sweeps Stamped**: **${batchRes.stampedCount}**\n\n`,
        cfg.stepSummaryPath
      );
    }
    return batchRes;
  }

  // MODE A: Global Phased 20-Worker Creator Swarm (Phase 1A + Phase 1B)
  const myAccountIds = await resolveAssignedAccountIds(dbSql, cfg);
  if (myAccountIds.length === 0) {
    console.log(`[Phase 1] Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} has 0 assigned creator accounts.`);
  } else {
    console.log(`[Phase 1] Assigned ${myAccountIds.length} creator account(s) to Worker #${cfg.workerIndex + 1}/${cfg.workerTotal}...`);
  }

  let myAccounts = [];
  if (myAccountIds.length > 0) {
    myAccounts = await dbSql`
      SELECT id, username, display_name, avatar_url, bio, website_url, monthly_reach, profile_views,
             total_pins, total_boards, follower_count, following_count, profile_status, metadata
      FROM competitor_profiles
      WHERE id = ANY(${myAccountIds}::int[])
      ORDER BY last_synced_at ASC NULLS FIRST, id ASC;
    `;
  }

  const sweepRes = await runModeACreatorSweepFn(dbSql, myAccounts, cfg, {
    env,
    signal,
    deadlineMs,
    loadWatchlistCreatorContextFn: loadWatchlistCreatorContext,
    runPhase1ABatchPulseFn: runPhase1ABatchPulse,
    runPhase1BWatchlistFullSweepFn: runPhase1BWatchlistFullSweep
  });
  if (sweepRes.aborted || signal?.aborted) return;
  const { phase1aRes, phase1bRes } = sweepRes;

  const phase1aHttpErrors = Number(phase1aRes?.httpErrorCount || 0);
  console.log(
    `\n✅ Swarm Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Complete: ` +
    `Phase 1A pulsed=${phase1aRes.accountsProcessed} (pruned=${phase1aRes.prunedCount}, failedBatches=${Number(phase1aRes?.failedBatches || 0)}, httpErrors=${phase1aHttpErrors}) | ` +
    `Phase 1B fullSweeps=${phase1bRes.sweptCount}/${phase1bRes.eligibleCount}.`
  );

  if (cfg.stepSummaryPath) {
    let md = `### 🐝 Swarm Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Summary\n\n`;
    md += `- **Phase 1A Pulsed Creators**: **${phase1aRes.accountsProcessed}** (Dead 0/0 & 1/1 Pruned: **${phase1aRes.prunedCount}**, Failed Flush Batches: **${Number(phase1aRes?.failedBatches || 0)}**, HTTP Errors: **${phase1aHttpErrors}**)\n`;
    md += `- **Phase 1B Watchlist Full Sweeps**: **${phase1bRes.sweptCount}/${phase1bRes.eligibleCount}** (Stamped: **${phase1bRes.stampedCount}**)\n\n`;
    appendStepSummary(md, cfg.stepSummaryPath);
  }

  const countCollection = (col) => (col instanceof Set ? col.size : (Array.isArray(col) ? col.length : Number(col?.size || 0)));
  const phase1aFailedBatches = Number(phase1aRes?.failedBatches || 0);
  const phase1aDroppedCreators = Number(phase1aRes?.droppedCreators || 0);
  const phase1aFlushed = Number(phase1aRes?.flushedCount || 0);
  const phase1aTombstoned = Number(phase1aRes?.tombstonedCount || 0);
  const phase1aTombstonedIdsSize = countCollection(phase1aRes?.tombstonedIds);
  const phase1aPersonalChurned = Number(phase1aRes?.personalChurnedCount || 0);
  const phase1aPersonalIdsSize = countCollection(phase1aRes?.personalIds);
  const phase1aDeadIdsSize = countCollection(phase1aRes?.deadIds);
  const phase1aPruned = Number(phase1aRes?.prunedCount || 0);
  const phase1aStrikeRecorded = Number(phase1aRes?.strikeRecordedCount || 0);
  const phase1bAttempted = Number(phase1bRes?.attemptedCount ?? phase1bRes?.eligibleCount ?? 0);
  const phase1bSwept = Number(phase1bRes?.sweptCount || 0);
  const phase1bErrors = Array.isArray(phase1bRes?.errors) ? phase1bRes.errors : [];
  const failureReasons = [];
  if (phase1aFailedBatches > 0 || phase1aDroppedCreators > 0) {
    failureReasons.push(`Phase 1A dropped ${phase1aFailedBatches} DB flush batch(es) (${phase1aDroppedCreators} creator(s))`);
  }
  if (
    phase1aHttpErrors > 0 &&
    phase1aFlushed === 0 &&
    phase1aTombstoned === 0 &&
    phase1aTombstonedIdsSize === 0 &&
    phase1aPersonalChurned === 0 &&
    phase1aPersonalIdsSize === 0 &&
    phase1aDeadIdsSize === 0 &&
    phase1aPruned === 0 &&
    phase1aStrikeRecorded === 0
  ) {
    failureReasons.push(`Phase 1A failed 100% of creator pulses (0 flushed, httpErrors=${phase1aHttpErrors})`);
  }
  if (phase1bAttempted > 0 && phase1bSwept === 0 && phase1bErrors.length > 0) {
    failureReasons.push(`Phase 1B failed 100% of attempted sweeps (0/${phase1bAttempted}, errors=${phase1bErrors.length})`);
  }
  if (failureReasons.length > 0) {
    throw new Error(`Creator velocity sweep failed: ${failureReasons.join('; ')}`);
  }

  return { phase1aRes, phase1bRes };
}

if (isDirectCrawlerRun) {
  runFleetLifecycle(
    'creator-velocity',
    async ({ sql: dbSql, signal }) => run({ sql: dbSql, signal }),
    { setDefaultDispatcher }
  ).catch((err) => {
    console.error('[-] Fatal Worker Error:', redactSecrets(redactText(err?.message || String(err))));
    process.exitCode = 1;
  });
}
