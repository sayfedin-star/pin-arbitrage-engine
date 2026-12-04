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
import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { activeCreatorFolderFilterSql } from '../src/lib/sql-guards.mjs';
import {
  runFleetLifecycle,
  resolveWorkerPartition
} from './lib/fleet-runner.mjs';
import { redactCreator, redactText } from './lib/ci-redaction.mjs';
import {
  PHASE2_PIDGETS_DEDUP_MINUTES,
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
  runPhase1BWatchlistFullSweep
} from './lib/creator-velocity-phase1b.mjs';
import {
  fetchTrackedCreatorPinsForWorker,
  runPhase2TrackedPinsHydration,
  runSingleAccountSwarm
} from './lib/creator-velocity-phase2.mjs';

export {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep,
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk,
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin,
  purgeDeadCreatorsImmediate,
  runPhase1ABatchPulse,
  runPhase1BWatchlistFullSweep,
  fetchTrackedCreatorPinsForWorker,
  runPhase2TrackedPinsHydration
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
  const maxPagesInput = env.MAX_PAGES ? parseInt(env.MAX_PAGES, 10) : (mode === 'creator_sweep' ? 500 : 1000);
  const maxPages = Number.isFinite(maxPagesInput) && maxPagesInput > 0
    ? Math.min(2000, maxPagesInput)
    : (mode === 'creator_sweep' ? 500 : 1000);
  const personalBoardsOnly = env.PERSONAL_BOARDS_ONLY !== 'false';
  const targetBoardsInput = String(env.TARGET_BOARDS || '').trim();
  const stepSummaryPath = env.GITHUB_STEP_SUMMARY || null;
  const rawPhase2MaxPins = parseInt(env.PHASE2_MAX_PINS || '250', 10);
  const phase2MaxPins = Number.isFinite(rawPhase2MaxPins) && rawPhase2MaxPins > 0 ? Math.min(2000, rawPhase2MaxPins) : 250;
  const rawPhase2FreshHours = parseInt(env.PHASE2_FRESHNESS_HOURS || '18', 10);
  const phase2FreshHours = Number.isFinite(rawPhase2FreshHours) && rawPhase2FreshHours > 0 ? rawPhase2FreshHours : 18;

  return {
    mode,
    workerIndex,
    workerTotal,
    hasExplicitAccountIdsEnv,
    hasExplicitAllAccountIdsEnv,
    targetAccountInput,
    accountIdInput,
    accountIdsInput,
    allAccountIdsInput,
    workspaceIdInput,
    folderIdInput,
    crawlMode,
    maxPages,
    personalBoardsOnly,
    targetBoardsInput,
    stepSummaryPath,
    phase2MaxPins,
    phase2FreshHours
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
        WHERE cp.is_active = TRUE
          AND EXISTS (
            SELECT 1
            FROM folder_competitor_items fci
            JOIN keyword_folders kf ON kf.id = fci.folder_id
            WHERE fci.competitor_id = cp.id
              AND fci.folder_id = ${cfg.folderIdInput}
              AND (${cfg.workspaceIdInput}::int IS NULL OR COALESCE(kf.workspace_id, 1) = ${cfg.workspaceIdInput})
              AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
          )
      )
      SELECT id FROM ordered_creators
      WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
    `;
    return folderRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  const rows = cfg.workspaceIdInput !== null
    ? await dbSql`
        WITH ordered_creators AS (
          SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.last_synced_at ASC NULLS FIRST, cp.id ASC) - 1) AS row_idx
          FROM competitor_profiles cp
          WHERE cp.is_active = TRUE
            AND (
              EXISTS (
                SELECT 1 FROM workspace_watchlist ww
                WHERE ww.entity_type = 'creator'
                  AND COALESCE(ww.workspace_id, 1) = ${cfg.workspaceIdInput}
                  AND ww.is_paused = FALSE
                  AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
              )
              OR EXISTS (
                SELECT 1
                FROM folder_competitor_items fci
                JOIN keyword_folders kf ON kf.id = fci.folder_id
                WHERE fci.competitor_id = cp.id
                  AND COALESCE(kf.workspace_id, 1) = ${cfg.workspaceIdInput}
                  AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
              )
            )
        )
        SELECT id FROM ordered_creators
        WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
      `
    : await dbSql`
        WITH ordered_creators AS (
          SELECT cp.id, (ROW_NUMBER() OVER (ORDER BY cp.last_synced_at ASC NULLS FIRST, cp.id ASC) - 1) AS row_idx
          FROM competitor_profiles cp
          WHERE cp.is_active = TRUE
            AND (
              EXISTS (
                SELECT 1 FROM workspace_watchlist ww
                WHERE ww.entity_type = 'creator'
                  AND ww.is_paused = FALSE
                  AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
              )
              OR (
                NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)
                AND NOT EXISTS (
                  SELECT 1 FROM workspace_watchlist ww
                  WHERE ww.entity_type = 'creator'
                    AND ww.is_paused = TRUE
                    AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(LTRIM(BTRIM(cp.username), '@'))
                )
              )
              OR EXISTS (
                SELECT 1
                FROM folder_competitor_items fci
                JOIN keyword_folders kf ON kf.id = fci.folder_id
                WHERE fci.competitor_id = cp.id
                  AND ${activeCreatorFolderFilterSql(dbSql, 'kf')}
              )
            )
        )
        SELECT id FROM ordered_creators
        WHERE MOD(row_idx, ${cfg.workerTotal}) = ${cfg.workerIndex};
      `;

  return rows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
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
      SELECT id, username, display_name, avatar_url, monthly_reach, profile_views,
             total_pins, total_boards, follower_count, tracking_mode, custom_label,
             source_folder_id, metadata
      FROM competitor_profiles
      WHERE id = ANY(${myAccountIds}::int[])
      ORDER BY last_synced_at ASC NULLS FIRST, id ASC;
    `;
  }

  const watchlistContext = await loadWatchlistCreatorContext(dbSql, { workspaceId: cfg.workspaceIdInput });

  // PHASE 1A: Daily lightweight zero-cookie UserResource/get + immediate 0/0 & 1/1 purge
  const phase1aRes = await runPhase1ABatchPulse(dbSql, myAccounts, { signal });

  if (signal?.aborted) return;

  // PHASE 1B: Watchlisted Full Sweep (100% zero-cookie; incremental 7d + weekly boards)
  const phase1bRes = await runPhase1BWatchlistFullSweep(dbSql, myAccounts, watchlistContext, {
    workspaceId: cfg.workspaceIdInput,
    maxPages: cfg.maxPages,
    personalBoardsOnly: cfg.personalBoardsOnly,
    excludeIds: phase1aRes.deadIds,
    skipProfileCheck: true,
    env,
    signal
  });

  if (signal?.aborted) return;

  // PHASE 2: 20-Worker workspace_creator_tracked_pins 50-pin Pidgets Hydration
  const phase2Res = await runPhase2TrackedPinsHydration(dbSql, {
    workerIndex: cfg.workerIndex,
    workerTotal: cfg.workerTotal,
    workspaceId: cfg.workspaceIdInput,
    folderId: cfg.folderIdInput,
    limit: cfg.phase2MaxPins,
    pidgetsDedupMinutes: PHASE2_PIDGETS_DEDUP_MINUTES,
    deepFreshnessHours: cfg.phase2FreshHours,
    signal
  });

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
