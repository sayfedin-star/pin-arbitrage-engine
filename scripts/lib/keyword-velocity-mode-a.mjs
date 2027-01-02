/**
 * scripts/lib/keyword-velocity-mode-a.mjs
 *
 * Execution Mode A (`keyword_sweep`): Global Two-Phase Distributed Pin-Swarm Fleet.
 * Unions Dual-SERP pins + `campaign_tracked_pins` + `workspace_watchlist` (non-paused)
 * + 100% `workspace_newborn_pins` + `workspace_creator_tracked_pins` + full-sweep board pins
 * via the Phase-1B dynamic PG16 work-stealing batch queue.
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleepAbortable, toIsoOrNull } from '../../src/utils.mjs';
import { PHASE1A_PARETO_POLICY } from '../../src/lib/cookie-runtime-policy.mjs';
import { resolveWorkspacePhase1AClaimMode } from '../../src/modules/keywords/phase1a-due-sql.mjs';
import { shardModSql, activeSerpCampaignFilterSql, activeVelocityCampaignFilterSql, activeScopedKeywordWhereSql } from '../../src/lib/sql-guards.mjs';
import { clampInt, isWildcardTarget, splitCsv, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { recordDailyPulsePhase1ASoftWallClockHit, recordDailyPulsePhase1AAuthDeferrals } from './keyword-fleet-manifest.mjs';
import { createPhase1AShardContextCache } from './keyword-velocity-db.mjs';
import {
  PHASE1A_LEASE_TTL_SECONDS, PHASE1A_DEFAULT_CLAIM_BATCH_SIZE, computeEligiblePhase1AWorkspacesForWorker,
  claimPhase1AKeywordLeaseBatch, releasePhase1ALeaseTokenBatch, runPhase1AWorkStealingSweep
} from './keyword-velocity-lease-queue.mjs';
import {
  loadPhase1AWorkStealingWorkspaces, runPhase1ASerpBatch, runStage1ExpansionSafe
} from './keyword-velocity-pools.mjs';
import { shouldFailVelocitySliceExit } from './keyword-velocity-phase1b.mjs';
import { runPhase1BDynamicQueueWorker } from './phase1b-work-batches.mjs';
import { resolvePhase1BForceFlags, resolvePhase1BEmptyAnnotationRetryConfig } from './keyword-velocity-hydrate.mjs';

const PHASE1A_SOFT_WALL_CLOCK_MS = 50 * 60 * 1000;
const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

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
    enableSerpHarvest, softWallClockMs = null, manifestKey = '', targetUtcDate = null
  } = cfg;
  const runPhase1A = fleetPhase !== 'phase1b';
  const runPhase1B = fleetPhase !== 'phase1a';

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const fallbackScopedIds = Array.from(new Set([...scopedKeywordIdsInput, ...targetKeywordIdsInput].map(toPositiveIntOrNull).filter((n) => n !== null)));
  const isWildcard = isWildcardTarget(cleanRawTarget);
  const isTargetedCommaRun = Boolean(intakeBatchId || scopedKeywordsEnv || fallbackScopedIds.length > 0 || !isWildcard);
  const commaTargets = isWildcard ? [] : splitCsv(cleanRawTarget, { lower: true, unique: true });

  const hasSingleNonWildcardTarget = Boolean(targetKeyword && !isWildcardTarget(targetKeyword) && workerTotal === 1);
  let velocityKeywordIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : [];
  const useUnscopedGlobalVelocitySql = Boolean(
    runPhase1B && !isTargetedCommaRun && !hasExplicitAllKeywordIdsEnv && velocityKeywordIds.length === 0 && !hasSingleNonWildcardTarget
  );
  if (runPhase1B && !useUnscopedGlobalVelocitySql && velocityKeywordIds.length === 0 && !hasExplicitAllKeywordIdsEnv) {
    if (fallbackScopedIds.length > 0) velocityKeywordIds = fallbackScopedIds;
    else if (isTargetedCommaRun && commaTargets.length > 0) velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: commaTargets });
    else if (isTargetedCommaRun) velocityKeywordIds = [];
    else if (hasSingleNonWildcardTarget) velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: [targetKeyword] });
  }

  const { bypassSameDaySkip } = resolvePhase1BForceFlags(cfg);
  const enforceDailyFreshnessCap = cfg.enforceDailyFreshnessCap === true;
  const runStartedAt = toIsoOrNull(cfg.runStartedAt);
  const useWorkStealingSweep = Boolean(
    runPhase1A && enableSerpHarvest && !hasExplicitKeywordIdsEnv && serpKeywordIdsInput.length === 0
    && !isTargetedCommaRun && (cfg.useWorkStealingQueue === true || (!keywordIdInput && workerTotal >= 1))
    && typeof sql === 'function'
  );
  const workStealingStaleBeforeIso = bypassSameDaySkip
    ? null
    : (enforceDailyFreshnessCap
      ? `${targetUtcDate || new Date().toISOString().slice(0, 10)}T00:00:00.000Z`
      : (runStartedAt || toIsoOrNull(cfg.sweepStartedAt) || new Date().toISOString()));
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
    else if (hasSingleNonWildcardTarget && !hasExplicitKeywordIdsEnv) allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: [targetKeyword] });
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

  if (isTargetedCommaRun && velocityKeywordIds.length === 0 && mySerpKeywordIds.length === 0 && !(activeWorkStealingSweep && eligibleWorkStealingWids.length > 0) && !hasExpansionWork) {
    console.log('[!] No active keywords, expansions, or velocity targets in this scoped worker slice. Exiting cleanly.');
    return;
  }

  let phase1aTotalFailureA = false, phase1aSoftWallClockHit = false, phase1aSuccessCount = 0, phase1aAuthDeferredCount = 0;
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
        const wsAuthDeferredById = new Map();
        const resolveLiveWorkspaceClaimMode = async (wid) => {
          const wsMeta = wsMetaById.get(wid);
          const cached = wsCaches.get(wid)?.peek?.(wid) || null;
          if (cached?.poolSession) {
            const nowMs = Date.now();
            await cached.poolSession.syncFromDb?.({ nowMs });
            const liveEnabled = Math.max(Number(wsMeta?.enabledCookieCount || 0), Number(cached.poolSession.size || 0));
            const liveHealthy = cached.poolSession.getActiveCookie?.({ nowMs }) ? 1 : 0;
            return resolveWorkspacePhase1AClaimMode({ enabledCookieCount: liveEnabled, healthyCookieCount: liveHealthy });
          }
          return resolveWorkspacePhase1AClaimMode({
            enabledCookieCount: Number(wsMeta?.enabledCookieCount || 0),
            healthyCookieCount: Number(wsMeta?.healthyCookieCount || 0)
          });
        };
        let sweepErrors = 0, flushFatalErr = null, workerPhaseStaggerApplied = false;
        try {
          await runPhase1AWorkStealingSweep(sql, {
            workspaceIds: eligibleWorkStealingWids, workspaces: workStealingWorkspaces,
            workerIndex, totalWorkers: workerTotal,
            batchSize: PHASE1A_DEFAULT_CLAIM_BATCH_SIZE, leaseTtlSeconds: PHASE1A_LEASE_TTL_SECONDS,
            staleBeforeIso: workStealingStaleBeforeIso, resolveWorkspaceClaimMode: resolveLiveWorkspaceClaimMode,
            makeLeaseToken: () => crypto.randomUUID(),
            claimBatchFn: claimPhase1AKeywordLeaseBatch, releaseBatchFn: releasePhase1ALeaseTokenBatch,
            shouldStop: () => Boolean(signal?.aborted || phase1aCtrl.signal.aborted || phase1aSoftWallClockHit),
            processBatch: async (claimedRows, { leaseToken, claimMode: batchClaimMode = 'dual' }) => {
              const byWs = new Map();
              for (const row of claimedRows) {
                const rWid = toPositiveIntOrNull(row?.workspace_id), rKid = toPositiveIntOrNull(row?.keyword_id);
                if (rWid !== null && rKid !== null) (byWs.get(rWid) || byWs.set(rWid, []).get(rWid)).push(rKid);
              }
              for (const [wid, kwIds] of byWs.entries()) {
                if (signal?.aborted || phase1aCtrl.signal.aborted || phase1aSoftWallClockHit) break;
                const wsMeta = wsMetaById.get(wid);
                const activeWsWorkers = wsMeta?.activeWorkersOnWorkspace || workerTotal;
                const enabledCookieCount = Number(wsMeta?.enabledCookieCount || 0);
                const wsCache = wsCaches.get(wid) || wsCaches.set(wid, createPhase1AShardContextCache(sql, {
                  shardIndex: workerIndex, workerTotal: activeWsWorkers, activeWorkersOnWorkspace: activeWsWorkers,
                  enabledCookieCount, authLane: 'stage1a_serp'
                })).get(wid);
                phase1aAssignedCount += kwIds.length;
                const batchRes = await runPhase1ASerpBatch(sql, kwIds, {
                  concurrency: PHASE1A_PARETO_POLICY.concurrency, cookie, explicitMaxSerpPins, explicitWorkspaceId: wid,
                  redactCtx: { keywords: commaTargets }, signal: phase1aCtrl.signal, workerIndex,
                  workerTotal: activeWsWorkers, activeWorkersOnWorkspace: activeWsWorkers,
                  enabledCookieCount, claimMode: batchClaimMode, hasEnabledPoolCookie: enabledCookieCount > 0,
                  shardContextCache: wsCache, preClaimedLeaseToken: leaseToken, managedBatchLease: true,
                  skipPhaseStagger: workerPhaseStaggerApplied
                });
                workerPhaseStaggerApplied = true;
                phase1aSuccessCount += Number(batchRes?.serpSuccessCount || 0);
                sweepErrors += Number(batchRes?.serpErrorCount || 0);
                const batchAuthDeferred = Number(batchRes?.authDeferredCount || 0);
                if (batchAuthDeferred > 0) {
                  phase1aAuthDeferredCount += batchAuthDeferred;
                  wsAuthDeferredById.set(wid, (wsAuthDeferredById.get(wid) || 0) + batchAuthDeferred);
                }
              }
            }
          });
          if (!signal?.aborted && !phase1aCtrl.signal.aborted && !phase1aSoftWallClockHit) {
            for (const wid of eligibleWorkStealingWids) {
              const wsMeta = wsMetaById.get(wid);
              if (!wsMeta || Number(wsMeta.enabledCookieCount || 0) <= 0 || Number(wsMeta.queueDepth || 0) <= 0) continue;
              if ((await resolveLiveWorkspaceClaimMode(wid)) === 'guest_fallback' && (wsAuthDeferredById.get(wid) || 0) === 0) {
                phase1aAuthDeferredCount += Number(wsMeta.queueDepth);
              }
            }
          }
        } finally {
          for (const wsCache of wsCaches.values()) {
            await wsCache.flushAll().catch((err) => { if (isFatalPgSqlError(err) && !flushFatalErr) flushFatalErr = err; });
          }
        }
        if (flushFatalErr) throw flushFatalErr;
        if (sweepErrors > 0 && phase1aSuccessCount === 0 && phase1aAuthDeferredCount === 0 && !phase1aSoftWallClockHit) {
          phase1aTotalFailureA = true;
          console.error(`[Phase 1A Error] All ${sweepErrors} claimed keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
        }
      } else {
        console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Harvesting Dual-SERP for ${mySerpKeywordIds.length} assigned keywords (soft wall-clock=${Math.round(phase1aSoftWallMs / 60000)}m)...`);
        const batchRes = await runPhase1ASerpBatch(sql, mySerpKeywordIds, {
          concurrency: PHASE1A_PARETO_POLICY.concurrency, cookie, explicitMaxSerpPins,
          explicitWorkspaceId: workspaceIdInput, intakeBatchId, redactCtx: { keywords: commaTargets },
          signal: phase1aCtrl.signal, workerIndex, workerTotal
        });
        phase1aSuccessCount = Number(batchRes?.serpSuccessCount || 0);
        phase1aAuthDeferredCount += Number(batchRes?.authDeferredCount || 0);
        if (batchRes.allFailed && phase1aAuthDeferredCount === 0 && !phase1aSoftWallClockHit) {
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
      if (phase1aAuthDeferredCount > 0 && manifestKey && typeof sql === 'function') {
        await recordDailyPulsePhase1AAuthDeferrals(sql, { manifestKey, workerIndex, deferredCount: phase1aAuthDeferredCount })
          .catch((err) => { if (isFatalPgSqlError(err)) throw err; console.warn(`[Phase 1A] Auth deferral stamp warning: ${err?.message || err}`); });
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
  if (isTargetedCommaRun && velocityKeywordIds.length === 0) {
    if (phase1aTotalFailureA && !signal?.aborted) process.exitCode = 1;
    return;
  }
  if (workerTotal > 1 && workerIndex > 0 && !isTestEnv()) {
    await sleepAbortable(Math.min(15_000, workerIndex * 850), signal).catch((err) => {
      if (!signal?.aborted) throw err;
    });
  }
  if (signal?.aborted) return;

  const retryConfig = await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: workspaceIdInput, logPrefix: '[Mode A]' });
  const fleetContext = { is_global_fleet: true, is_synthetic_context: true, all_keyword_ids: velocityKeywordIds, workspace_id: workspaceIdInput, id: null };
  const {
    assignedPinCount = 0, enrichedCount = 0, unifiedDbSynced = 0, cachedCount = 0, fetchedCount = 0, deadCount = 0,
    terminalSkippedCount = 0, skippedSameDayCount = 0, sameDayAttemptSkippedCount = 0, stampedStubCount = 0,
    transientDeferredCount = 0, softWallClockHit = false, remainingCount = 0, batchesClaimed = 0
  } = await runPhase1BDynamicQueueWorker({
    sql, mode: 'keyword_sweep', cfg: { ...cfg, enforceDailyFreshnessCap, runStartedAt }, context: fleetContext,
    sliceLabel: `Global Swarm Slice ${workerIndex + 1}/${workerTotal}`,
    logPrefix: '[Mode A]', workspaceId: workspaceIdInput,
    scopedKeywordIds: useUnscopedGlobalVelocitySql ? null : velocityKeywordIds,
    includeStandalonePools: !isTargetedCommaRun,
    retryConfig, signal,
    hydrationScope: {
      includeSerpKeywordIds: useUnscopedGlobalVelocitySql || velocityKeywordIds.length > 0,
      keywordIds: useUnscopedGlobalVelocitySql ? null : velocityKeywordIds
    }
  });
  if (assignedPinCount === 0) {
    if (phase1aTotalFailureA && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const hydratedSameDaySkipCount = Math.max(0, skippedSameDayCount - sameDayAttemptSkippedCount);
  console.log(`\n✅ Global Swarm Slice ${workerIndex + 1}/${workerTotal} Complete: Enriched ${enrichedCount}/${assignedPinCount} unique pins across ${batchesClaimed} batch(es) (hydrated same-day skipped: ${hydratedSameDaySkipCount}, stamped stubs: ${stampedStubCount}, attempt-skipped: ${sameDayAttemptSkippedCount}) | Synced ${unifiedDbSynced} chunk(s) to Unified PostgreSQL${softWallClockHit ? ` [soft-wall-clock: ${remainingCount} deferred]` : ''}${transientDeferredCount > 0 ? ` [pidgets-deferred: ${transientDeferredCount}]` : ''}.`);

  if (stepSummaryPath) {
    const phase1bBudgetMin = Math.round((Number(softWallClockMs ?? process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS) || 4800000) / 60000);
    let md = `### 🌐 Global Swarm Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    if (runPhase1A) md += `- **SERP Keywords Harvested (Phase 1A)**: **${phase1aAssignedCount}**\n`;
    if (phase1aSoftWallClockHit) md += `- **Phase 1A Soft Wall-Clock**: ⏱️ Cleanly exited at ${Math.round(phase1aSoftWallMs / 60000)}m budget\n`;
    if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
    if (softWallClockHit) md += `- **Phase 1B Soft Wall-Clock**: ⏱️ Cleanly exited at ${phase1bBudgetMin}m budget (**${remainingCount}** pins deferred to bounded resume)\n`;
    if (transientDeferredCount > 0) md += `- **Phase 1B Transient Deferrals**: ⚠️ **${transientDeferredCount}** Pidgets pin(s) deferred to bounded resume\n`;
    md += `- **Unique Slice Pins (Phase 1B)**: **${assignedPinCount}** (Batches Claimed: **${batchesClaimed}**)\n`;
    md += `- **Cached**: **${cachedCount}** (Same-Day Hydrated Skip: **${hydratedSameDaySkipCount}**) | **Live**: **${fetchedCount}** | **Stamped Stubs**: **${stampedStubCount}** | **Same-Day Attempt Skip**: **${sameDayAttemptSkippedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 || skippedSameDayCount > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if (shouldFailVelocitySliceExit({
    phase1aFailed: phase1aTotalFailureA, softWallClockHit, transientDeferredCount,
    assignedPinCount, enrichedCount, deadCount, terminalSkippedCount, aborted: Boolean(signal?.aborted)
  })) process.exitCode = 1;
}
