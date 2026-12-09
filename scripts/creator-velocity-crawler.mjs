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
 *    - Phase 2: 20-worker `workspace_creator_tracked_pins` Pidgets hydration
 *      (`idx_wctp_active_mod20`, skipping paused watchlisted creators, 50-pin batches).
 *
 * 2. MODE='single_account_swarm' (Single-Account 20-Worker Swarm):
 *    - Zero-cookie profile, boards, and catalog hydration across 20 workers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePinterestUsername } from '../src/domain/normalizers.mjs';
import { matchesTargetBoard, parseTargetBoardsTokens } from '../src/domain/board-matcher.mjs';
import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { syncCompetitorProfile } from '../src/modules/creators/competitors-crud.mjs';
import { syncCompetitorBoards, syncCompetitorBoardPins } from '../src/modules/creators/boards-service.mjs';
import { syncCompetitorPins } from '../src/modules/creators/creator-ingest.mjs';
import { Semaphore } from '../src/utils.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  activeCreatorFolderFilterSql,
  watchlistCreatorActivePredicateSql,
  trackedCreatorPinWatchlistGuardSql
} from '../src/lib/sql-guards.mjs';
import {
  runFleetLifecycle,
  resolveWorkerPartition
} from './lib/fleet-runner.mjs';
import { redactCreator, redactText } from '../src/lib/ci-redaction.mjs';
import {
  PHASE2_PIDGETS_DEDUP_MINUTES,
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  resolveCreatorSyncBounds,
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
import {
  fetchTrackedCreatorPinsForWorker,
  runPhase2TrackedPinsHydration,
  runSingleAccountSwarm
} from './lib/creator-velocity-phase2.mjs';

export {
  parseWorkerRuntimeEnv, runMultiAccountBatchWorker, isWatchlistFullSweepDue, loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep, updateCreatorPhase1Metadata, flushCreatorProfilesChunk,
  prehydrateCreatorCatalogWithPidgets, processCreatorCatalogPin, purgeDeadCreatorsImmediate,
  runPhase1ABatchPulse, runPhase1BWatchlistFullSweep, fetchTrackedCreatorPinsForWorker, runPhase2TrackedPinsHydration
};

const isDirectCrawlerRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('creator-velocity-crawler.mjs')
  )
);

function parseWorkerRuntimeEnv(env = process.env) {
  const mode = String(env.MODE || 'creator_sweep').toLowerCase().trim();
  const { workerIndex, workerTotal } = resolveWorkerPartition({ env });
  const hasExplicitAccountIdsEnv = env.ACCOUNT_IDS !== undefined;
  const hasExplicitAllAccountIdsEnv = env.ALL_ACCOUNT_IDS !== undefined;
  const targetAccountInput = normalizePinterestUsername(env.TARGET_ACCOUNT || '');
  const accountIdInput = env.ACCOUNT_ID ? parseInt(env.ACCOUNT_ID, 10) : null;
  const accountIdsInput = String(env.ACCOUNT_IDS || '')
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  const allAccountIdsInput = String(env.ALL_ACCOUNT_IDS || '')
    .split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  const rawWorkspaceEnv = String(env.WORKSPACE_ID || '').trim();
  const workspaceIdInput = (rawWorkspaceEnv && rawWorkspaceEnv.toLowerCase() !== 'all' && Number.isInteger(Number(rawWorkspaceEnv)) && Number(rawWorkspaceEnv) > 0)
    ? Number(rawWorkspaceEnv)
    : null;
  const rawFolderEnv = String(env.FOLDER_ID || '').trim();
  const folderIdInput = (/^[1-9]\d*$/.test(rawFolderEnv)) ? Number(rawFolderEnv) : null;
  const crawlMode = String(env.CRAWL_MODE || 'refresh').toLowerCase().trim();
  const isPulseOnly = crawlMode === 'pulse_only';
  const maxPagesInput = env.MAX_PAGES ? parseInt(env.MAX_PAGES, 10) : (mode === 'creator_sweep' ? 500 : 1000);
  const maxPages = isPulseOnly
    ? 1
    : (Number.isFinite(maxPagesInput) && maxPagesInput > 0
      ? Math.min(2000, maxPagesInput)
      : (mode === 'creator_sweep' ? 500 : 1000));
  const personalBoardsOnly = env.PERSONAL_BOARDS_ONLY !== 'false';
  const targetBoardsInput = String(env.TARGET_BOARDS || '').trim();
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;
  const rawPhase2MaxPins = parseInt(env.PHASE2_MAX_PINS || '1000', 10);
  const phase2MaxPins = Number.isFinite(rawPhase2MaxPins) && rawPhase2MaxPins > 0 ? Math.min(5000, rawPhase2MaxPins) : 1000;
  const rawPhase2MaxDeepFallback = parseInt(env.PHASE2_MAX_DEEP_FALLBACK ?? '100', 10);
  const phase2MaxDeepFallback = Number.isFinite(rawPhase2MaxDeepFallback) && rawPhase2MaxDeepFallback >= 0
    ? Math.min(2000, rawPhase2MaxDeepFallback)
    : 100;
  const rawPhase2FreshHours = parseInt(env.PHASE2_FRESHNESS_HOURS || '18', 10);
  const phase2FreshHours = Number.isFinite(rawPhase2FreshHours) && rawPhase2FreshHours > 0 ? rawPhase2FreshHours : 18;

  return {
    mode, workerIndex, workerTotal, hasExplicitAccountIdsEnv, hasExplicitAllAccountIdsEnv,
    targetAccountInput, accountIdInput, accountIdsInput, allAccountIdsInput, workspaceIdInput,
    folderIdInput, crawlMode, maxPages, personalBoardsOnly, targetBoardsInput, stepSummaryPath,
    phase2MaxPins, phase2MaxDeepFallback, phase2FreshHours
  };
}

async function resolveAssignedAccountIds(dbSql, cfg) {
  let allFleetAccountIds = cfg.allAccountIdsInput.length > 0
    ? cfg.allAccountIdsInput
    : (cfg.accountIdsInput.length > 0 ? cfg.accountIdsInput : []);

  if (cfg.hasExplicitAccountIdsEnv) {
    return cfg.accountIdsInput;
  }
  if (cfg.hasExplicitAllAccountIdsEnv) {
    return cfg.allAccountIdsInput.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
  }
  if (allFleetAccountIds.length > 0) {
    return allFleetAccountIds.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
  }

  if (cfg.folderIdInput !== null) {
    const folderRows = await dbSql`
      WITH ordered_creators AS (
        SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.last_synced_at ASC NULLS FIRST, cp.id ASC) - 1) AS row_idx
        FROM competitor_profiles cp
        WHERE EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id
            WHERE fci.competitor_id = cp.id
              AND fci.folder_id = ${cfg.folderIdInput}
              AND fci.is_active = TRUE
              AND (${cfg.workspaceIdInput}::int IS NULL OR kf.workspace_id = ${cfg.workspaceIdInput})
              AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
          )
      )
      SELECT id FROM ordered_creators
      WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
    `;
    return folderRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  const rows = await dbSql`
    WITH ordered_creators AS (
      SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.last_synced_at ASC NULLS FIRST, cp.id ASC) - 1) AS row_idx
      FROM competitor_profiles cp
      WHERE (
          EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
            WHERE ww.entity_type = 'creator'
              AND (${cfg.workspaceIdInput}::int IS NULL OR ww.workspace_id = ${cfg.workspaceIdInput})
              AND ww.is_paused = FALSE
              AND LOWER(ww.entity_key) = LOWER(cp.username)
              AND ${watchlistCreatorActivePredicateSql(dbSql, { wwAlias: 'ww', wsAlias: 'ws' })}
          )
          OR EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
            WHERE fci.competitor_id = cp.id
              AND fci.is_active = TRUE
              AND (${cfg.workspaceIdInput}::int IS NULL OR kf.workspace_id = ${cfg.workspaceIdInput})
              AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            WHERE (${cfg.workspaceIdInput}::int IS NULL OR wctp.workspace_id = ${cfg.workspaceIdInput})
              AND wctp.competitor_id = cp.id
              AND wctp.is_active = TRUE
              AND ${trackedCreatorPinWatchlistGuardSql(dbSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
          )
        )
    )
    SELECT id FROM ordered_creators
    WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
  `;

  return rows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
}

async function runMultiAccountBatchWorker(
  dbSql,
  myAccounts = [],
  cfg = {},
  {
    env = process.env,
    signal = null,
    runPhase1ABatchPulseFn = runPhase1ABatchPulse,
    syncCompetitorProfileFn = syncCompetitorProfile,
    syncCompetitorBoardsFn = syncCompetitorBoards,
    syncCompetitorPinsFn = syncCompetitorPins,
    syncCompetitorBoardPinsFn = syncCompetitorBoardPins,
    stampWatchlistCreatorSweepFn = stampWatchlistCreatorSweep
  } = {}
) {
  const accounts = Array.isArray(myAccounts) ? myAccounts.filter((a) => a && Number(a.id) > 0) : [];
  const crawlMode = String(cfg?.crawlMode || 'sharded_boards').trim().toLowerCase();
  const workspaceIdInput = cfg?.workspaceIdInput ?? null;
  const personalBoardsOnly = cfg?.personalBoardsOnly !== false;
  const targetBoardTokens = parseTargetBoardsTokens(cfg?.targetBoardsInput || '').map((s) => s.toLowerCase());
  const hasTargetBoards = targetBoardTokens.length > 0;
  const syncBounds = resolveCreatorSyncBounds(env, { defaultMaxPages: cfg?.maxPages ?? 1000 });
  const targetPages = crawlMode === 'pulse_only' ? 1 : Math.min(2000, crawlMode === 'refresh' ? 3 : syncBounds.maxPages);

  if (accounts.length === 0 || signal?.aborted) {
    return { mode: 'multi_account_batch', crawlMode, accountsAssigned: 0, accountsProcessed: 0, boardsCrawled: 0, stampedCount: 0, errors: [] };
  }
  if (crawlMode === 'pulse_only') {
    const phase1aRes = await runPhase1ABatchPulseFn(dbSql, accounts, {
      signal, concurrency: 2, ownerLockedBoardsMeta: false, syncBoardsMetadata: true, workspaceId: workspaceIdInput
    });
    return {
      mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length,
      accountsProcessed: phase1aRes.accountsProcessed, boardsCrawled: 0, stampedCount: 0, phase1aRes, errors: []
    };
  }

  let accountsProcessed = 0, boardsCrawled = 0, stampedCount = 0;
  const errors = [];
  for (const acc of accounts) {
    if (signal?.aborted) break;
    const targetId = Number(acc.id);
    const targetAccount = normalizePinterestUsername(acc.username) || String(acc.username || '').replace(/^@+/, '').trim().toLowerCase();
    if (!targetAccount) continue;
    const creatorLabel = redactCreator(targetAccount, { id: targetId, env });
    let hadRateLimitOrFatal = false;

    try {
      const profileRes = await syncCompetitorProfileFn(dbSql, targetAccount, '', {
        pulseOnly: false, ...(workspaceIdInput ? { workspaceId: workspaceIdInput } : {})
      });
      if (profileRes?.pruned) { accountsProcessed++; continue; }
    } catch (err) {
      const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
      console.warn(`[MultiBatch] Profile sync warning (${creatorLabel}):`, msg);
      errors.push(msg);
    }

    if (signal?.aborted) break;
    try {
      await syncCompetitorBoardsFn(dbSql, targetId, targetAccount, '');
    } catch (err) {
      const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
      console.warn(`[MultiBatch] Boards sync warning (${creatorLabel}):`, msg);
      errors.push(msg);
    }

    if (!hasTargetBoards && !signal?.aborted) {
      try {
        const pinRes = await syncCompetitorPinsFn(dbSql, targetId, targetAccount, {
          mode: crawlMode === 'refresh' ? 'refresh' : (crawlMode === 'discovery' ? 'discovery' : 'sharded_boards'),
          maxPages: targetPages, cookie: '', workspaceId: workspaceIdInput, signal
        });
        if (pinRes?.rate_limited || ['rate_limited', 'circuit_breaker_open', 'aborted'].includes(pinRes?.stopped_reason)) hadRateLimitOrFatal = true;
      } catch (err) {
        const msg = redactSecrets(redactText(err?.message || String(err), { handles: [targetAccount], env }));
        console.warn(`[MultiBatch] Created pins warning (${creatorLabel}):`, msg);
        errors.push(msg);
      }
    }

    if (!signal?.aborted && (crawlMode === 'sharded_boards' || hasTargetBoards || crawlMode !== 'refresh')) {
      try {
        const boards = await dbSql`SELECT board_id, name, url, metadata FROM competitor_boards WHERE competitor_id = ${targetId} ORDER BY pin_count DESC NULLS LAST, board_id ASC;`;
        let filtered = Array.isArray(boards) ? boards : [];
        if (personalBoardsOnly) filtered = filtered.filter((b) => !b.metadata?.is_group_board && !b.metadata?.is_collaborative);
        if (hasTargetBoards) filtered = filtered.filter((b) => matchesTargetBoard({ ...b, username: b?.username || targetAccount }, targetBoardTokens));
        const boardSem = new Semaphore(4);
        await Promise.allSettled(filtered.slice(0, syncBounds.maxBoards).map((b) => boardSem.run(async () => {
          if (signal?.aborted) return;
          try {
            const bRes = await syncCompetitorBoardPinsFn(dbSql, targetId, targetAccount, b, {
              mode: 'discovery', maxPages: Math.min(20, targetPages), cookie: '', workspaceId: workspaceIdInput, signal, env
            });
            if (bRes?.ok !== false) boardsCrawled++;
            if (bRes?.rate_limited || ['rate_limited', 'circuit_breaker_open', 'aborted'].includes(bRes?.stopped_reason)) hadRateLimitOrFatal = true;
          } catch (bErr) {
            errors.push(redactSecrets(redactText(bErr?.message || String(bErr), { handles: [targetAccount], env })));
          }
        })));
      } catch (bQueryErr) {
        errors.push(redactSecrets(redactText(bQueryErr?.message || String(bQueryErr), { handles: [targetAccount], env })));
      }
    }

    await dbSql`UPDATE competitor_profiles SET updated_at = NOW() WHERE id = ${targetId};`.catch(() => {});
    if (!hasTargetBoards && !hadRateLimitOrFatal && !signal?.aborted) {
      const stamped = await stampWatchlistCreatorSweepFn(dbSql, { username: targetAccount, workspaceId: workspaceIdInput, forceStamp: true }).catch(() => []);
      stampedCount += Array.isArray(stamped) ? stamped.length : 0;
    }
    accountsProcessed++;
  }
  return { mode: 'multi_account_batch', crawlMode, accountsAssigned: accounts.length, accountsProcessed, boardsCrawled, stampedCount, errors };
}

/**
 * Main Swarm Worker Engine
 */
async function run({ sql: dbSql, signal = null, env = process.env } = {}) {
  const cfg = parseWorkerRuntimeEnv(env);

  console.log('================================================================');
  console.log(`   🐝 CREATOR VELOCITY WORKER #${cfg.workerIndex + 1}/${cfg.workerTotal}`);
  console.log('================================================================');
  console.log(`[Worker] Mode:           ${cfg.mode}`);
  console.log(`[Worker] Target Account: "${cfg.targetAccountInput ? redactCreator(cfg.targetAccountInput, { id: cfg.accountIdInput, env }) : '<ALL>'}"`);
  console.log(`[Worker] Workspace:      ${cfg.workspaceIdInput ?? 'all'}`);
  console.log(`[Worker] Worker Slot:    ${cfg.workerIndex + 1} of ${cfg.workerTotal}`);
  console.log(`[Worker] Max Pages:      ${cfg.maxPages}`);

  if (cfg.mode === 'single_account_swarm') {
    return runSingleAccountSwarm(dbSql, { ...cfg, env }, { signal });
  }
  if (cfg.mode === 'multi_account_batch') {
    const myAccountIds = await resolveAssignedAccountIds(dbSql, cfg);
    const myAccounts = myAccountIds.length > 0
      ? await dbSql`
          SELECT id, username, display_name, avatar_url, bio, website_url, monthly_reach, profile_views,
                 total_pins, total_boards, follower_count, following_count, metadata
          FROM competitor_profiles
          WHERE id = ANY(${myAccountIds}::int[])
          ORDER BY array_position(${myAccountIds}::int[], id);
        `
      : [];
    const batchRes = await runMultiAccountBatchWorker(dbSql, myAccounts, cfg, { env, signal });
    console.log(`\n✅ Multi-Account Batch Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Complete: processed=${batchRes.accountsProcessed}/${batchRes.accountsAssigned}, boards=${batchRes.boardsCrawled}, stamped=${batchRes.stampedCount}.`);
    if (cfg.stepSummaryPath) {
      try {
        fs.appendFileSync(cfg.stepSummaryPath, `### 🐝 Multi-Account Batch Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Summary\n\n- **Assigned Creators Processed**: **${batchRes.accountsProcessed}/${batchRes.accountsAssigned}** (Mode: \`${cfg.crawlMode}\`)\n- **Boards Crawled**: **${batchRes.boardsCrawled}** | **Watchlist Sweeps Stamped**: **${batchRes.stampedCount}**\n\n`, 'utf8');
      } catch (_) {}
    }
    return batchRes;
  }

  // MODE A: Global Phased 20-Worker Creator Swarm
  const myAccountIds = await resolveAssignedAccountIds(dbSql, cfg);
  if (myAccountIds.length === 0) {
    console.log(`[Phase 1] Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} has 0 assigned creator accounts; proceeding directly to Phase 2 tracked pins slice.`);
  } else {
    console.log(`[Phase 1] Assigned ${myAccountIds.length} creator account(s) to Worker #${cfg.workerIndex + 1}/${cfg.workerTotal}...`);
  }

  let myAccounts = [];
  if (myAccountIds.length > 0) {
    myAccounts = await dbSql`
      SELECT id, username, display_name, avatar_url, bio, website_url, monthly_reach, profile_views,
             total_pins, total_boards, follower_count, following_count, metadata
      FROM competitor_profiles
      WHERE id = ANY(${myAccountIds}::int[])
      ORDER BY last_synced_at ASC NULLS FIRST, id ASC;
    `;
  }

  const sweepRes = await runModeACreatorSweep(dbSql, myAccounts, cfg, {
    env,
    signal,
    pidgetsDedupMinutes: PHASE2_PIDGETS_DEDUP_MINUTES,
    loadWatchlistCreatorContextFn: loadWatchlistCreatorContext,
    runPhase1ABatchPulseFn: runPhase1ABatchPulse,
    runPhase1BWatchlistFullSweepFn: runPhase1BWatchlistFullSweep,
    runPhase2TrackedPinsHydrationFn: runPhase2TrackedPinsHydration
  });
  if (sweepRes.aborted) return;
  const { phase1aRes, phase1bRes, phase2Res } = sweepRes;

  console.log(
    `\n✅ Swarm Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Complete: ` +
    `Phase 1A pulsed=${phase1aRes.accountsProcessed} (pruned=${phase1aRes.prunedCount}) | ` +
    `Phase 1B fullSweeps=${phase1bRes.sweptCount}/${phase1bRes.eligibleCount} | ` +
    `Phase 2 trackedPins=${phase2Res.refreshedCount}/${phase2Res.sliceCount}.`
  );

  if (cfg.stepSummaryPath) {
    try {
      let md = `### 🐝 Swarm Worker #${cfg.workerIndex + 1}/${cfg.workerTotal} Summary\n\n`;
      md += `- **Phase 1A Pulsed Creators**: **${phase1aRes.accountsProcessed}** (Dead 0/0 & 1/1 Pruned: **${phase1aRes.prunedCount}**)\n`;
      md += `- **Phase 1B Watchlist Full Sweeps**: **${phase1bRes.sweptCount}/${phase1bRes.eligibleCount}** (Stamped: **${phase1bRes.stampedCount}**)\n`;
      md += `- **Phase 2 Tracked Creator Pins Slice**: **${phase2Res.sliceCount}** pins\n`;
      md += `- **Refreshed via Pidgets / Fast-Path**: **${phase2Res.refreshedCount}** pins (Pidgets hits: **${phase2Res.pidgetsHitCount}**)\n`;
      md += `- **Master Pins Synced to PostgreSQL**: **${phase2Res.syncedCount}**\n\n`;
      fs.appendFileSync(cfg.stepSummaryPath, md, 'utf8');
    } catch (_) {}
  }

  return { phase1aRes, phase1bRes, phase2Res };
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
