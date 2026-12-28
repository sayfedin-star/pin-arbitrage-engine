/**
 * scripts/lib/keyword-velocity-mode-a.mjs
 *
 * Execution Mode A (`keyword_sweep`): Global Two-Phase Distributed Pin-Partition Fleet.
 * Unions Dual-SERP pins + `campaign_tracked_pins` + `workspace_watchlist` (non-paused)
 * + 100% `workspace_newborn_pins` + `workspace_creator_tracked_pins` + full-sweep board pins.
 */

import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleepAbortable } from '../../src/utils.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql, activeSerpCampaignFilterSql, activeVelocityCampaignFilterSql, activeScopedKeywordWhereSql } from '../../src/lib/sql-guards.mjs';
import { clampInt, isWildcardTarget, splitCsv, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { recordDailyPulsePhase1ASoftWallClockHit } from './keyword-fleet-manifest.mjs';
import { createPhase1AShardContextCache } from './keyword-velocity-db.mjs';
import {
  PHASE1A_LEASE_TTL_SECONDS, PHASE1A_DEFAULT_CLAIM_BATCH_SIZE, computeEligiblePhase1AWorkspacesForWorker,
  claimPhase1AKeywordLeaseBatch, releasePhase1ALeaseTokenBatch, runPhase1AWorkStealingSweep
} from './keyword-velocity-lease-queue.mjs';
import {
  fetchCampaignTrackedPinsForWorker, fetchWatchlistPinsForWorker, fetchNewbornInboxPinsForWorker,
  fetchCreatorTrackedPinsForWorker, fetchFullSweepWatchlistBoardPinsForWorker,
  loadPhase1AWorkStealingWorkspaces, runPhase1ASerpBatch, runStage1ExpansionSafe,
  inspectAndFlushVelocitySlice, shouldFailVelocitySliceExit
} from './keyword-velocity-pools.mjs';
import { resolvePhase1BForceFlags, resolvePhase1BEmptyAnnotationRetryConfig, phase1bDuePinPredicateSql } from './keyword-velocity-hydrate.mjs';

const PHASE1A_SOFT_WALL_CLOCK_MS = 50 * 60 * 1000;
const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
const PRIORITY_FLAGS = ['is_campaign_tracked', 'is_watchlist_pin', 'is_newborn_inbox_pin', 'is_creator_tracked_pin', 'is_full_sweep_board_pin'];

async function queryModeAKeywordIds(sql, { workspaceIdInput = null, filterSqlFn, terms = [] }) {
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const termsClause = terms.length > 0 ? sql`LOWER(tk.keyword) = ANY(${terms}) AND` : sql``;
  const wkJoinCond = workspaceIdInput !== null ? sql`AND wk.workspace_id = ${workspaceIdInput}` : sql``;
  const rows = await sql`
    SELECT tk.id FROM tracked_keywords tk LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id ${wkJoinCond}
    WHERE ${termsClause} ${whereSql} GROUP BY tk.id ORDER BY MIN(wk.last_crawled_at) ASC NULLS FIRST, tk.id ASC;`;
  return (rows || []).map((r) => Number(r.id));
}

async function queryModeACompactSerpSlice(sql, {
  workspaceIdInput = null, filterSqlFn = activeSerpCampaignFilterSql, terms = [], requireTerms = false, workerIndex = 0, workerTotal = 1
} = {}) {
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = clampInt(workerIndex, 0, 0, safeTotal - 1);
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  if (requireTerms && cleanTerms.length === 0) return [];
  const termsClause = cleanTerms.length > 0 ? sql`LOWER(tk.keyword) = ANY(${cleanTerms}) AND` : sql``;
  const wkJoinCond = workspaceIdInput !== null ? sql`AND wk.workspace_id = ${workspaceIdInput}` : sql``;
  const rows = await sql`
    SELECT tk.id FROM tracked_keywords tk LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id ${wkJoinCond}
    WHERE ${termsClause} ${whereSql} AND ${shardModSql(sql, 'tk.id::text', safeIndex, safeTotal)}
    GROUP BY tk.id ORDER BY MIN(wk.last_crawled_at) ASC NULLS FIRST, tk.id ASC;`;
  return (rows || []).map((r) => toPositiveIntOrNull(r.id)).filter((n) => n !== null);
}

async function queryModeAGlobalSerpPins(phase1bSqlA, {
  velocityKeywordIds = [], useUnscopedGlobalVelocitySql = false, workspaceIdInput = null,
  workerIndex = 0, workerTotal = 1, duePredicateSql = null, shardOpts = null,
  retryOpts = { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true }
}) {
  if (!useUnscopedGlobalVelocitySql && (!Array.isArray(velocityKeywordIds) || velocityKeywordIds.length === 0)) return [];
  const effectiveDueSql = duePredicateSql ?? phase1bSqlA``;
  const notIgnoredSql = phase1bSqlA`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const skinnyColsSql = phase1bSqlA`ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ksp.guest_rank_position, ksp.last_known_guest_rank, ksp.crawled_at, ksp.updated_at, ksp.is_displaced`;
  const shardAndUmpSql = phase1bSqlA`AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' AND ${shardModSql(phase1bSqlA, 'ksp.pin_id', workerIndex, workerTotal, shardOpts)} AND ${liveMasterPinPredicateSql(phase1bSqlA, 'ump')} ${effectiveDueSql} AND ${notIgnoredSql}`;
  const orderSql = phase1bSqlA`ORDER BY ksp.pin_id, ksp.is_displaced ASC, LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) ASC;`;

  if (useUnscopedGlobalVelocitySql) {
    return await withDbRetry(() => phase1bSqlA`
      WITH active_velocity_ws_keywords AS MATERIALIZED (
        SELECT DISTINCT kfi.workspace_id, kfi.keyword_id
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        WHERE kfi.is_active = TRUE AND (${workspaceIdInput}::int IS NULL OR kf.workspace_id = ${workspaceIdInput})
          AND ${activeVelocityCampaignFilterSql(phase1bSqlA, 'kf')}
        UNION
        SELECT wk.workspace_id, wk.keyword_id FROM workspace_keywords wk
        WHERE wk.is_active = TRUE AND (${workspaceIdInput}::int IS NULL OR wk.workspace_id = ${workspaceIdInput})
          AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.workspace_id = wk.workspace_id AND kfi_any.keyword_id = wk.keyword_id)
      )
      SELECT DISTINCT ON (ksp.pin_id) ${skinnyColsSql}
      FROM keyword_serp_positions ksp
      JOIN active_velocity_ws_keywords awk ON awk.workspace_id = ksp.workspace_id AND awk.keyword_id = ksp.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput}) ${shardAndUmpSql}
      ${orderSql}`, retryOpts);
  }
  return await withDbRetry(() => phase1bSqlA`
    SELECT DISTINCT ON (ksp.pin_id) ${skinnyColsSql}
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ANY(${velocityKeywordIds})
      AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput}) ${shardAndUmpSql}
    ${orderSql}`, retryOpts);
}

export async function runGlobalKeywordSweepMode({ sql, signal = null, cfg }) {
  const {
    fleetPhase = 'all', workerIndex, workerTotal, compactMatrix = false,
    hasExplicitKeywordIdsEnv = false, hasExplicitAllKeywordIdsEnv = false, hasExplicitAllSerpKeywordIdsEnv = false,
    runExpansion = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    scopedKeywordsEnv = false, scopedKeywordIdsInput = [], targetKeywordIdsInput = [],
    rawTargetKeyword = '', targetKeyword, keywordIdInput,
    keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [], allSerpKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput,
    workspaceIdInput, intakeBatchId = '', cookie, stepSummaryPath, explicitMaxSerpPins,
    maxCatalogInspect, enableSerpHarvest, softWallClockMs = null, manifestKey = '',
    targetUtcDate = null, shardSalt = null, dueMod20Buckets = null, pidgetsCooldownState = null
  } = cfg;
  const shardOpts = shardSalt ? { shardSalt, activeBuckets: dueMod20Buckets } : null;
  const runPhase1A = fleetPhase !== 'phase1b';
  const runPhase1B = fleetPhase !== 'phase1a';

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const fallbackScopedIds = Array.from(new Set([...scopedKeywordIdsInput, ...targetKeywordIdsInput].map(toPositiveIntOrNull).filter((n) => n !== null)));
  const isWildcard = isWildcardTarget(cleanRawTarget);
  const isTargetedCommaRun = Boolean(intakeBatchId || scopedKeywordsEnv || fallbackScopedIds.length > 0 || !isWildcard);
  const commaTargets = isWildcard ? [] : splitCsv(cleanRawTarget, { lower: true, unique: true });

  let velocityKeywordIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : [];
  const useUnscopedGlobalVelocitySql = Boolean(
    runPhase1B && !isTargetedCommaRun && !hasExplicitAllKeywordIdsEnv && velocityKeywordIds.length === 0 && !(targetKeyword && workerTotal === 1)
  );
  if (runPhase1B && !useUnscopedGlobalVelocitySql && velocityKeywordIds.length === 0 && !hasExplicitAllKeywordIdsEnv) {
    if (fallbackScopedIds.length > 0) velocityKeywordIds = fallbackScopedIds;
    else if (isTargetedCommaRun && commaTargets.length > 0) velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: commaTargets });
    else if (isTargetedCommaRun) velocityKeywordIds = [];
    else if (targetKeyword && workerTotal === 1) velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: [targetKeyword] });
  }

  const baseSql = sql?.noRetry || sql;
  const { bypassSameDaySkip } = resolvePhase1BForceFlags(cfg);
  const useWorkStealingSweep = Boolean(
    runPhase1A && enableSerpHarvest && !hasExplicitKeywordIdsEnv && serpKeywordIdsInput.length === 0
    && !isTargetedCommaRun && (cfg.useWorkStealingQueue === true || (!keywordIdInput && workerTotal >= 1))
    && typeof sql === 'function'
  );
  const workStealingStaleBeforeIso = bypassSameDaySkip
    ? null
    : `${targetUtcDate || new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  let workStealingWorkspaces = [];
  let eligibleWorkStealingWids = [];
  if (useWorkStealingSweep) {
    workStealingWorkspaces = await loadPhase1AWorkStealingWorkspaces(sql, {
      workspaceId: workspaceIdInput, totalWorkers: workerTotal, staleBeforeIso: workStealingStaleBeforeIso
    });
    eligibleWorkStealingWids = computeEligiblePhase1AWorkspacesForWorker({
      workspaces: workStealingWorkspaces, workerIndex, totalWorkers: workerTotal
    });
  }
  const activeWorkStealingSweep = useWorkStealingSweep;

  let allSerpFleetKeywordIds = [];
  if (runPhase1A && enableSerpHarvest && !activeWorkStealingSweep) {
    if (hasExplicitAllSerpKeywordIdsEnv || (Array.isArray(allSerpKeywordIdsInput) && allSerpKeywordIdsInput.length > 0)) allSerpFleetKeywordIds = allSerpKeywordIdsInput;
    else if (isTargetedCommaRun && commaTargets.length > 0) allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: commaTargets });
    else if (isTargetedCommaRun) allSerpFleetKeywordIds = serpKeywordIdsInput.length > 0 ? serpKeywordIdsInput : fallbackScopedIds;
    else if (targetKeyword && workerTotal === 1 && !hasExplicitKeywordIdsEnv) allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: [targetKeyword] });
    else if (!hasExplicitKeywordIdsEnv || (cleanRawTarget && isWildcard)) allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql });
    else allSerpFleetKeywordIds = serpKeywordIdsInput;
  }

  const useCompactDbSerpSlice = Boolean(
    runPhase1A && !activeWorkStealingSweep && compactMatrix && enableSerpHarvest && !hasExplicitKeywordIdsEnv && serpKeywordIdsInput.length === 0 && (!isTargetedCommaRun || commaTargets.length > 0)
  );
  const mySerpKeywordIds = !runPhase1A || activeWorkStealingSweep
    ? []
    : (hasExplicitKeywordIdsEnv || serpKeywordIdsInput.length > 0
      ? serpKeywordIdsInput
      : (useCompactDbSerpSlice
        ? await queryModeACompactSerpSlice(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: isTargetedCommaRun ? commaTargets : [], requireTerms: isTargetedCommaRun, workerIndex, workerTotal })
        : (keywordIdInput && workerTotal === 1
          ? allSerpFleetKeywordIds.filter((id) => id === keywordIdInput)
          : allSerpFleetKeywordIds.filter((_, idx) => idx % workerTotal === workerIndex))));

  const hasExpansionWork = Boolean(
    runPhase1A && runExpansion && workspaceIdInput && (expansionKeywordIdsInput.length > 0 || (compactMatrix && (!isTargetedCommaRun || Boolean(intakeBatchId) || commaTargets.length > 0)))
  );

  let cachedRetryConfig = null;
  const getRetryConfig = async () => {
    if (!cachedRetryConfig) cachedRetryConfig = await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: workspaceIdInput, logPrefix: '[Mode A]' });
    return cachedRetryConfig;
  };
  const fetchStandalonePools = (target, retryCfg) => {
    const poolOpts = {
      workerIndex, workerTotal, workspaceId: workspaceIdInput, skipSameDayUtc: !bypassSameDaySkip,
      ...(targetUtcDate ? { targetUtcDate } : {}),
      ...(shardSalt ? { shardSalt, activeBuckets: dueMod20Buckets } : {}),
      ...(retryCfg || {})
    };
    return Promise.all([
      fetchCampaignTrackedPinsForWorker(target, poolOpts),
      fetchWatchlistPinsForWorker(target, poolOpts),
      fetchNewbornInboxPinsForWorker(target, poolOpts),
      fetchCreatorTrackedPinsForWorker(target, poolOpts),
      fetchFullSweepWatchlistBoardPinsForWorker(target, poolOpts)
    ]);
  };

  const preCheckPools = (runPhase1B && !isTargetedCommaRun && !useUnscopedGlobalVelocitySql && velocityKeywordIds.length === 0)
    ? await fetchStandalonePools(baseSql, await getRetryConfig())
    : [[], [], [], [], []];

  if (!useUnscopedGlobalVelocitySql && velocityKeywordIds.length === 0 && mySerpKeywordIds.length === 0 && !(activeWorkStealingSweep && eligibleWorkStealingWids.length > 0) && !hasExpansionWork && preCheckPools.every((arr) => arr.length === 0)) {
    console.log('[!] No active keywords, expansions, tracked pins, Watchlist pins, Creator pins, or Newborn inbox pins in this worker slice. Exiting cleanly.');
    return;
  }

  let phase1aTotalFailureA = false;
  let phase1aSoftWallClockHit = false;
  let phase1aSuccessCount = 0;
  let phase1aAssignedCount = mySerpKeywordIds.length;
  const rawPhase1aWall = cfg.phase1aSoftWallClockMs ?? process.env.PHASE1A_SOFT_WALL_CLOCK_MS ?? (fleetPhase === 'phase1a' ? process.env.SOFT_WALL_CLOCK_MS : undefined);
  const phase1aSoftWallMs = rawPhase1aWall !== undefined && rawPhase1aWall !== null && String(rawPhase1aWall).trim() !== ''
    ? clampInt(rawPhase1aWall, PHASE1A_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000) : PHASE1A_SOFT_WALL_CLOCK_MS;

  if (runPhase1A && enableSerpHarvest && (mySerpKeywordIds.length > 0 || (activeWorkStealingSweep && eligibleWorkStealingWids.length > 0)) && !signal?.aborted) {
    const phase1aCtrl = new AbortController();
    const onParentAbort = () => phase1aCtrl.abort(signal?.reason);
    if (signal) signal.addEventListener('abort', onParentAbort, { once: true });
    let phase1aTimer = null;
    if (phase1aSoftWallMs > 0) {
      phase1aTimer = setTimeout(() => {
        phase1aSoftWallClockHit = true;
        console.warn(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Soft wall-clock budget (${Math.round(phase1aSoftWallMs / 60000)}m) reached — stopping new SERP harvests cleanly.`);
        phase1aCtrl.abort(new Error('Phase 1A soft wall-clock budget reached'));
      }, phase1aSoftWallMs);
      if (typeof phase1aTimer.unref === 'function') phase1aTimer.unref();
    }
    try {
      if (activeWorkStealingSweep) {
        console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Work-stealing sweep across ${eligibleWorkStealingWids.length} eligible workspace(s) (batch=${PHASE1A_DEFAULT_CLAIM_BATCH_SIZE}, ttl=${PHASE1A_LEASE_TTL_SECONDS}s, soft wall-clock=${Math.round(phase1aSoftWallMs / 60000)}m)...`);
        const wsMetaById = new Map(workStealingWorkspaces.map((w) => [w.workspaceId, w]));
        const wsCaches = new Map();
        let sweepErrors = 0, flushFatalErr = null, workerPhaseStaggerApplied = false;
        try {
          await runPhase1AWorkStealingSweep(sql, {
            workspaceIds: eligibleWorkStealingWids, workerIndex, totalWorkers: workerTotal,
            batchSize: PHASE1A_DEFAULT_CLAIM_BATCH_SIZE, leaseTtlSeconds: PHASE1A_LEASE_TTL_SECONDS,
            staleBeforeIso: workStealingStaleBeforeIso, makeLeaseToken: () => crypto.randomUUID(),
            claimBatchFn: claimPhase1AKeywordLeaseBatch, releaseBatchFn: releasePhase1ALeaseTokenBatch,
            shouldStop: () => Boolean(signal?.aborted || phase1aCtrl.signal.aborted || phase1aSoftWallClockHit),
            processBatch: async (claimedRows, { leaseToken }) => {
              const byWs = new Map();
              for (const row of claimedRows) {
                const rWid = toPositiveIntOrNull(row?.workspace_id), rKid = toPositiveIntOrNull(row?.keyword_id);
                if (rWid !== null && rKid !== null) (byWs.get(rWid) || byWs.set(rWid, []).get(rWid)).push(rKid);
              }
              for (const [wid, kwIds] of byWs.entries()) {
                if (signal?.aborted || phase1aCtrl.signal.aborted || phase1aSoftWallClockHit) break;
                const activeWsWorkers = wsMetaById.get(wid)?.activeWorkersOnWorkspace || workerTotal;
                const wsCache = wsCaches.get(wid) || wsCaches.set(wid, createPhase1AShardContextCache(sql, { shardIndex: workerIndex, workerTotal: activeWsWorkers, activeWorkersOnWorkspace: activeWsWorkers, authLane: 'stage1a_serp' })).get(wid);
                phase1aAssignedCount += kwIds.length;
                const batchRes = await runPhase1ASerpBatch(sql, kwIds, {
                  concurrency: 2, cookie, explicitMaxSerpPins, explicitWorkspaceId: wid, redactCtx: { keywords: commaTargets },
                  signal: phase1aCtrl.signal, workerIndex, workerTotal: activeWsWorkers, activeWorkersOnWorkspace: activeWsWorkers,
                  shardContextCache: wsCache, preClaimedLeaseToken: leaseToken, managedBatchLease: true, skipPhaseStagger: workerPhaseStaggerApplied
                });
                workerPhaseStaggerApplied = true;
                phase1aSuccessCount += Number(batchRes?.serpSuccessCount || 0);
                sweepErrors += Number(batchRes?.serpErrorCount || 0);
              }
            }
          });
        } finally {
          for (const wsCache of wsCaches.values()) {
            await wsCache.flushAll().catch((err) => { if (isFatalPgSqlError(err) && !flushFatalErr) flushFatalErr = err; });
          }
        }
        if (flushFatalErr) throw flushFatalErr;
        if (sweepErrors > 0 && phase1aSuccessCount === 0 && !phase1aSoftWallClockHit) {
          phase1aTotalFailureA = true;
          console.error(`[Phase 1A Error] All ${sweepErrors} claimed keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
        }
      } else {
        console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Harvesting Dual-SERP for ${mySerpKeywordIds.length} assigned keywords (soft wall-clock=${Math.round(phase1aSoftWallMs / 60000)}m)...`);
        const batchRes = await runPhase1ASerpBatch(sql, mySerpKeywordIds, {
          concurrency: 2, cookie, explicitMaxSerpPins,
          explicitWorkspaceId: workspaceIdInput, intakeBatchId, redactCtx: { keywords: commaTargets },
          signal: phase1aCtrl.signal, workerIndex, workerTotal
        });
        phase1aSuccessCount = Number(batchRes?.serpSuccessCount || 0);
        if (batchRes.allFailed && !phase1aSoftWallClockHit) {
          phase1aTotalFailureA = true;
          console.error(`[Phase 1A Error] All ${batchRes.serpErrorCount} assigned keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
        }
      }
    } finally {
      if (phase1aTimer) clearTimeout(phase1aTimer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
      if (phase1aSoftWallClockHit && manifestKey && typeof sql === 'function') {
        await recordDailyPulsePhase1ASoftWallClockHit(sql, { manifestKey, workerIndex, completedCount: phase1aSuccessCount, assignedCount: phase1aAssignedCount })
          .catch((err) => { if (isFatalPgSqlError(err)) throw err; console.warn(`[Phase 1A] Soft wall-clock stamp warning: ${err?.message || err}`); });
      }
    }
  } else if (runPhase1A && !enableSerpHarvest) {
    console.log('[Phase 1A] SERP harvest disabled via ENABLE_SERP_HARVEST=false.');
  }

  if (hasExpansionWork && !signal?.aborted && !phase1aSoftWallClockHit) {
    await runStage1ExpansionSafe(sql, {
      runnerLabel: `Worker ${workerIndex + 1}/${workerTotal}`, redactCtx: { keywords: commaTargets },
      expansionKeywordIds: expansionKeywordIdsInput, workspaceId: workspaceIdInput, folderId: null,
      country: expansionCountry, compactMode: compactMatrix, intakeBatchId, scopedTerms: commaTargets,
      workerIndex, workerTotal, signal
    });
  }

  if (!runPhase1B) {
    if (stepSummaryPath) {
      let md = `### 🌐 Phase 1A SERP Slice ${workerIndex + 1}/${workerTotal}\n\n- **SERP Keywords Harvested**: **${phase1aAssignedCount}**\n`;
      if (phase1aSoftWallClockHit) md += `- **Phase 1A Soft Wall-Clock**: ⏱️ Cleanly exited at ${Math.round(phase1aSoftWallMs / 60000)}m budget (**${phase1aSuccessCount}/${phase1aAssignedCount}** completed)\n`;
      if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
      appendStepSummary(`${md}\n`, stepSummaryPath);
    }
    if (phase1aTotalFailureA && !signal?.aborted && !phase1aSoftWallClockHit) process.exitCode = 1;
    return;
  }

  if (signal?.aborted) return;
  if (workerTotal > 1 && workerIndex > 0 && !isTestEnv()) await sleepAbortable(Math.min(15000, workerIndex * 750), signal);

  const phase1bSqlA = sql?.noRetry || sql;
  const retryConfig = await getRetryConfig();
  const duePredicateSql = phase1bDuePinPredicateSql(phase1bSqlA, { alias: 'ump', bypassSameDaySkip, targetUtcDate, ...retryConfig });
  let myPins = await queryModeAGlobalSerpPins(phase1bSqlA, {
    velocityKeywordIds, useUnscopedGlobalVelocitySql, workspaceIdInput, workerIndex, workerTotal, duePredicateSql, shardOpts
  });

  const [campaignTrackedPins, watchlistPins, newbornInboxPins, creatorTrackedPins, fullSweepBoardPins] = isTargetedCommaRun
    ? [[], [], [], [], []]
    : (!useUnscopedGlobalVelocitySql && velocityKeywordIds.length === 0 ? preCheckPools : await fetchStandalonePools(phase1bSqlA, retryConfig));

  const extraTrackedPins = [...campaignTrackedPins, ...watchlistPins, ...newbornInboxPins, ...creatorTrackedPins, ...fullSweepBoardPins];
  if (extraTrackedPins.length > 0) {
    const existingPinMap = new Map(myPins.map((p) => [String(p.pin_id), p]));
    for (const extraPin of extraTrackedPins) {
      if (!extraPin?.pin_id) continue;
      const pid = String(extraPin.pin_id);
      const existing = existingPinMap.get(pid);
      if (existing) { for (const f of PRIORITY_FLAGS) if (extraPin[f]) existing[f] = true; }
      else { existingPinMap.set(pid, extraPin); myPins.push(extraPin); }
    }
  }

  const isPriorityPin = (p) => PRIORITY_FLAGS.some((f) => Boolean(p[f]));
  myPins.sort((a, b) => {
    const prioA = isPriorityPin(a), prioB = isPriorityPin(b);
    if (prioA !== prioB) return prioA ? -1 : 1;
    if (Boolean(a.is_displaced) !== Boolean(b.is_displaced)) return a.is_displaced ? 1 : -1;
    const rA = Number(a.rank_position) || Number(a.guest_rank_position) || Number(a.last_known_rank) || Number(a.last_known_guest_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.guest_rank_position) || Number(b.last_known_rank) || Number(b.last_known_guest_rank) || 9999;
    return rA !== rB ? rA - rB : String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const perWorkerCap = Math.max(myPins.filter(isPriorityPin).length, Math.max(1, Math.ceil(maxCatalogInspect / workerTotal)));
    if (myPins.length > perWorkerCap) myPins = myPins.slice(0, perWorkerCap);
  }

  console.log(`[*] Worker #${workerIndex + 1}/${workerTotal} Assigned Unique Slice: ${myPins.length} pins (${myPins.filter((p) => !p.is_displaced).length} active + ${myPins.filter((p) => p.is_displaced).length} vault | newborn=${newbornInboxPins.length} | creator=${creatorTrackedPins.length + fullSweepBoardPins.length})`);
  if (myPins.length === 0) {
    if (phase1aTotalFailureA && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const fleetContext = { is_global_fleet: true, is_synthetic_context: true, all_keyword_ids: velocityKeywordIds, workspace_id: workspaceIdInput, id: null };
  const {
    enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount, skippedSameDayCount,
    sameDayAttemptSkippedCount = 0, stampedStubCount = 0, transientDeferredCount = 0, softWallClockHit, remainingCount
  } = await inspectAndFlushVelocitySlice({
    sql, pins: myPins, context: fleetContext,
    sliceLabel: `Global Swarm Slice ${workerIndex + 1}/${workerTotal}`,
    workspaceId: workspaceIdInput, logPrefix: '[Mode A]', signal, softWallClockMs, manifestKey, workerIndex, targetUtcDate, retryConfig,
    ...(pidgetsCooldownState ? { inspectOptions: { pidgetsCooldownState } } : {}),
    hydrationScope: {
      includeSerpKeywordIds: useUnscopedGlobalVelocitySql || velocityKeywordIds.length > 0,
      keywordIds: useUnscopedGlobalVelocitySql ? null : velocityKeywordIds
    }
  });
  const hydratedSameDaySkipCount = Math.max(0, skippedSameDayCount - sameDayAttemptSkippedCount);
  console.log(`\n✅ Global Swarm Slice ${workerIndex + 1}/${workerTotal} Complete: Enriched ${enrichedList.length}/${myPins.length} unique pins (hydrated same-day skipped: ${hydratedSameDaySkipCount}, stamped stubs: ${stampedStubCount}, attempt-skipped: ${sameDayAttemptSkippedCount}) | Synced ${unifiedDbSynced} chunk(s) to Unified PostgreSQL${softWallClockHit ? ` [soft-wall-clock: ${remainingCount} deferred]` : ''}${transientDeferredCount > 0 ? ` [pidgets-deferred: ${transientDeferredCount}]` : ''}.`);

  if (stepSummaryPath) {
    const phase1bBudgetMin = Math.round((Number(softWallClockMs ?? process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS) || 4800000) / 60000);
    let md = `### 🌐 Global Swarm Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    if (runPhase1A) md += `- **SERP Keywords Harvested (Phase 1A)**: **${phase1aAssignedCount}**\n`;
    if (phase1aSoftWallClockHit) md += `- **Phase 1A Soft Wall-Clock**: ⏱️ Cleanly exited at ${Math.round(phase1aSoftWallMs / 60000)}m budget\n`;
    if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
    if (softWallClockHit) md += `- **Phase 1B Soft Wall-Clock**: ⏱️ Cleanly exited at ${phase1bBudgetMin}m budget (**${remainingCount}** pins deferred to bounded resume)\n`;
    if (transientDeferredCount > 0) md += `- **Phase 1B Transient Deferrals**: ⚠️ **${transientDeferredCount}** Pidgets pin(s) deferred to bounded resume\n`;
    md += `- **Unique Slice Pins (Phase 1B)**: **${myPins.length}** (Newborn Inbox: **${newbornInboxPins.length}**)\n`;
    md += `- **Cached**: **${cachedCount}** (Same-Day Hydrated Skip: **${hydratedSameDaySkipCount}**) | **Live**: **${fetchedCount}** | **Stamped Stubs**: **${stampedStubCount}** | **Same-Day Attempt Skip**: **${sameDayAttemptSkippedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 || skippedSameDayCount > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if (shouldFailVelocitySliceExit({
    phase1aFailed: phase1aTotalFailureA,
    softWallClockHit,
    transientDeferredCount,
    assignedPinCount: myPins.length,
    enrichedCount: enrichedList.length,
    aborted: Boolean(signal?.aborted)
  })) process.exitCode = 1;
}
