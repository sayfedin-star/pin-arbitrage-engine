/**
 * scripts/lib/keyword-velocity-pools.mjs
 *
 * Sharded Standalone Pin Pool Queries & Shared Phase 1A/1B Execution Primitives
 * for the 20-Runner Daily Velocity Fleet (Modes A / B / C).
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isAbortError } from '../../src/lib/validators.mjs';
import {
  normalizeManualShardsPerCookie,
  resolveEffectiveZoneAShardCap
} from '../../src/lib/cookie-runtime-policy.mjs';
import { activeSerpCampaignFilterSql, activeVelocityCampaignFilterSql, shardModSql, trackedCreatorPinWatchlistGuardSql } from '../../src/lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  buildCampaignNotDismissedPinSql,
  buildNewbornNotDismissedPinSql
} from '../../src/modules/workspaces/campaign-dismissals-sql.mjs';
import { Semaphore, sleepAbortable } from '../../src/utils.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactText } from '../../src/lib/ci-redaction.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { runSettledFatalSafe } from './fleet-runner.mjs';
import { runStage1ExpansionSlice } from './keyword-fleet-expansion.mjs';
import { fetchIntakeCapsuleModeByKeywordId } from './keyword-fleet-dispatch-config.mjs';
import {
  classifyFatalSerpSqlError, createPhase1AShardContextCache,
  preloadPhase1AShardData, releaseKeywordCrawlLease, runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';
import { PHASE1B_SOFT_WALL_CLOCK_MS, inspectAndFlushVelocitySlice, shouldFailVelocitySliceExit } from './keyword-velocity-phase1b.mjs';
import { resolvePhase1BForceFlags, phase1bDuePinPredicateSql } from './keyword-velocity-hydrate.mjs';

export { PHASE1B_SOFT_WALL_CLOCK_MS, inspectAndFlushVelocitySlice, shouldFailVelocitySliceExit };

const isTestEnv = () => typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || Boolean(process.env?.NODE_TEST_CONTEXT));
const staggeredShardCaches = new WeakSet();

function normalizePoolShard({
  workerIndex = 0, workerTotal = 20, folderId = null, workspaceId = null, shardSalt = null, activeBuckets = null
} = {}) {
  const wTotal = Math.max(1, Number(workerTotal) || 20);
  const wIdx = clampInt(workerIndex, 0, 0, wTotal - 1);
  const shardOpts = shardSalt ? { shardSalt, activeBuckets } : null;
  return { wIdx, wTotal, cleanFolderId: toPositiveIntOrNull(folderId), cleanWid: toPositiveIntOrNull(workspaceId), shardOpts };
}

function standaloneSkinnyKeyColsSql(targetSql) {
  return targetSql`NULL::int AS keyword_id, NULL::int AS rank_position, NULL::int AS last_known_rank, NULL::int AS guest_rank_position, NULL::int AS last_known_guest_rank`;
}

function resolvePoolDueSql(targetSql, opts = {}) {
  const { bypassSameDaySkip } = resolvePhase1BForceFlags(opts);
  return phase1bDuePinPredicateSql(targetSql, {
    alias: 'ump', bypassSameDaySkip,
    targetUtcDate: opts?.targetUtcDate || null,
    emptyAnnotationRetryEnabled: opts?.emptyAnnotationRetryEnabled ?? true,
    emptyAnnotationRetryDays: opts?.emptyAnnotationRetryDays ?? 7
  });
}

export async function fetchCampaignTrackedPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanFolderId, cleanWid, shardOpts } = normalizePoolShard(opts);
  const folderCondSql = cleanFolderId !== null ? targetSql`AND ctp.folder_id = ${cleanFolderId}` : targetSql``;
  const widCondSql = cleanWid !== null ? targetSql`AND ctp.workspace_id = ${cleanWid} AND kf.workspace_id = ${cleanWid}` : targetSql``;
  try {
    return await targetSql`
      SELECT DISTINCT ON (ctp.pin_id)
        ctp.pin_id, ${standaloneSkinnyKeyColsSql(targetSql)},
        COALESCE(ump.last_scraped_at, ctp.added_at) AS crawled_at, ctp.added_at AS updated_at,
        FALSE AS is_displaced, TRUE AS is_campaign_tracked
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')} ${resolvePoolDueSql(targetSql, opts)}
        AND ${activeVelocityCampaignFilterSql(targetSql, 'kf')}
        AND ${buildCampaignNotDismissedPinSql(targetSql, { workspaceIdExpr: 'ctp.workspace_id', folderIdExpr: 'ctp.folder_id', pinIdExpr: 'ctp.pin_id' })}
        AND ${shardModSql(targetSql, 'ctp.pin_id', wIdx, wTotal, shardOpts)} ${folderCondSql} ${widCondSql}
      ORDER BY ctp.pin_id ASC, ctp.added_at DESC;`;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchCampaignTrackedPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

export async function fetchWatchlistPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanWid, shardOpts } = normalizePoolShard(opts);
  const widCondSql = cleanWid !== null ? targetSql`AND ww.workspace_id = ${cleanWid}` : targetSql``;
  try {
    return await targetSql`
      SELECT DISTINCT ON (ww.entity_key)
        ww.entity_key AS pin_id, ${standaloneSkinnyKeyColsSql(targetSql)},
        COALESCE(ump.last_scraped_at, ww.created_at) AS crawled_at, ww.updated_at AS updated_at,
        FALSE AS is_displaced, TRUE AS is_watchlist_pin
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
      WHERE ww.entity_type = 'pin' AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ww.entity_key ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')} ${resolvePoolDueSql(targetSql, opts)}
        AND ${shardModSql(targetSql, 'ww.entity_key', wIdx, wTotal, shardOpts)} ${widCondSql}
      ORDER BY ww.entity_key ASC, ww.updated_at DESC;`;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchWatchlistPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

export async function fetchNewbornInboxPinsForWorker(targetSql, workerIndexOrOpts = 0, workerTotalArg = 20, extraOpts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const isObj = workerIndexOrOpts !== null && typeof workerIndexOrOpts === 'object';
  const mergedOpts = isObj
    ? workerIndexOrOpts
    : { workerIndex: workerIndexOrOpts, workerTotal: workerTotalArg, ...(extraOpts && typeof extraOpts === 'object' ? extraOpts : {}) };
  const { wIdx, wTotal, cleanFolderId, cleanWid, shardOpts } = normalizePoolShard(mergedOpts);
  const folderCondSql = cleanFolderId !== null ? targetSql`AND wnp.folder_id = ${cleanFolderId}` : targetSql``;
  const widCondSql = cleanWid !== null ? targetSql`AND wnp.workspace_id = ${cleanWid}` : targetSql``;
  try {
    return await targetSql`
      SELECT DISTINCT ON (wnp.pin_id)
        wnp.pin_id, ${standaloneSkinnyKeyColsSql(targetSql)},
        COALESCE(ump.last_scraped_at, wnp.first_seen_at) AS crawled_at, wnp.updated_at AS updated_at,
        FALSE AS is_displaced, TRUE AS is_newborn_inbox_pin
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')} ${resolvePoolDueSql(targetSql, mergedOpts)}
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(targetSql, 'kf')})
        AND ${buildNewbornNotDismissedPinSql(targetSql, { wnpAlias: 'wnp' })}
        AND ${shardModSql(targetSql, 'wnp.pin_id', wIdx, wTotal, shardOpts)} ${folderCondSql} ${widCondSql}
      ORDER BY wnp.pin_id ASC, wnp.updated_at DESC;`;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchNewbornInboxPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

export async function fetchCreatorTrackedPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanWid, shardOpts } = normalizePoolShard(opts);
  const widCondSql = cleanWid !== null ? targetSql`AND wctp.workspace_id = ${cleanWid}` : targetSql``;
  return await targetSql`
    SELECT DISTINCT ON (wctp.pin_id)
      wctp.pin_id, ${standaloneSkinnyKeyColsSql(targetSql)},
      COALESCE(ump.last_scraped_at, wctp.enrolled_at) AS crawled_at, wctp.enrolled_at AS updated_at,
      FALSE AS is_displaced, TRUE AS is_creator_tracked_pin
    FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
    JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
    WHERE wctp.is_active = TRUE AND wctp.pin_id ~ '^[0-9]{10,30}$'
      AND ${liveMasterPinPredicateSql(targetSql, 'ump')} ${resolvePoolDueSql(targetSql, opts)}
      AND ${trackedCreatorPinWatchlistGuardSql(targetSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      AND ${shardModSql(targetSql, 'wctp.pin_id', wIdx, wTotal, shardOpts)} ${widCondSql}
    ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC;`;
}

export async function fetchFullSweepWatchlistBoardPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanWid, shardOpts } = normalizePoolShard(opts);
  const widCondSql = cleanWid !== null ? targetSql`AND ww.workspace_id = ${cleanWid}` : targetSql``;
  return await targetSql`
    SELECT DISTINCT ON (cbp.pin_id)
      cbp.pin_id, ${standaloneSkinnyKeyColsSql(targetSql)},
      COALESCE(ump.last_scraped_at, cbp.discovered_at) AS crawled_at, cbp.discovered_at AS updated_at,
      FALSE AS is_displaced, TRUE AS is_full_sweep_board_pin
    FROM competitor_board_pins cbp
    JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
    JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    WHERE ww.is_paused = FALSE AND ww.sweep_mode = 'full_sweep'
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      AND cbp.pin_id ~ '^[0-9]{10,30}$'
      AND ${liveMasterPinPredicateSql(targetSql, 'ump')} ${resolvePoolDueSql(targetSql, opts)}
      AND ${shardModSql(targetSql, 'cbp.pin_id', wIdx, wTotal, shardOpts)} ${widCondSql}
    ORDER BY cbp.pin_id ASC, cbp.discovered_at DESC;`;
}

/**
 * Loads active Phase 1A workspace pool/policy summaries (`auth_max_concurrent_shards_per_cookie`
 * nullable Auto Adaptive, live `aimd_target_rps`, `healthyCookieCount`, `queueDepth`, and
 * `activeWorkersOnWorkspace`) for multi-worker work-stealing sweeps.
 */
export async function loadPhase1AWorkStealingWorkspaces(targetSql, {
  workspaceId = null,
  totalWorkers = 1,
  staleBeforeIso = null
} = {}) {
  if (typeof targetSql !== 'function') return [];
  const cleanWid = toPositiveIntOrNull(workspaceId);
  const safeTotal = Math.max(1, Math.trunc(Number(totalWorkers) || 1));
  const cleanStale = typeof staleBeforeIso === 'string' && staleBeforeIso.trim() ? staleBeforeIso.trim() : null;
  const staleFilterSql = cleanStale
    ? targetSql`AND (wk.last_crawled_at IS NULL OR wk.last_crawled_at < ${cleanStale}::timestamptz OR COALESCE(wk.last_crawl_status, 'pending') <> 'ok')`
    : targetSql``;
  const rows = await targetSql`
    SELECT
      wk.workspace_id::int AS workspace_id,
      COUNT(DISTINCT wk.keyword_id)::int AS queue_depth,
      ws.auth_max_concurrent_shards_per_cookie::int AS auth_max_concurrent_shards_per_cookie,
      COUNT(DISTINCT wcp.id) FILTER (
        WHERE wcp.is_enabled = TRUE
          AND COALESCE(NULLIF(LOWER(wcp.cookie_health), ''), 'untested') NOT IN ('expired', 'decrypt_failed')
          AND (wcp.auth_cooldown_until IS NULL OR wcp.auth_cooldown_until <= NOW())
      )::int AS healthy_count,
      COALESCE(MIN(wcp.aimd_target_rps) FILTER (
        WHERE wcp.is_enabled = TRUE
          AND COALESCE(NULLIF(LOWER(wcp.cookie_health), ''), 'untested') NOT IN ('expired', 'decrypt_failed')
          AND (wcp.auth_cooldown_until IS NULL OR wcp.auth_cooldown_until <= NOW())
      ), 2.0)::real AS min_target_rps
    FROM workspace_keywords wk
    LEFT JOIN workspace_settings ws ON ws.workspace_id = wk.workspace_id
    LEFT JOIN workspace_cookie_pool wcp ON wcp.workspace_id = wk.workspace_id
    WHERE wk.is_active = TRUE
      AND (${cleanWid}::int IS NULL OR wk.workspace_id = ${cleanWid})
      ${staleFilterSql}
      AND (
        EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
          WHERE kfi.workspace_id = wk.workspace_id
            AND kfi.keyword_id = wk.keyword_id
            AND kfi.is_active = TRUE
            AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
        )
        OR NOT EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_any
          WHERE kfi_any.workspace_id = wk.workspace_id
            AND kfi_any.keyword_id = wk.keyword_id
        )
      )
    GROUP BY wk.workspace_id, ws.auth_max_concurrent_shards_per_cookie
    ORDER BY wk.workspace_id ASC;`;
  return (Array.isArray(rows) ? rows : [])
    .map((r) => {
      const wid = toPositiveIntOrNull(r?.workspace_id);
      if (wid === null) return null;
      const healthyCookieCount = Math.max(0, Math.floor(Number(r?.healthy_count || 0)));
      const queueDepth = Math.max(0, Math.floor(Number(r?.queue_depth || 0)));
      const rawRps = Number(r?.min_target_rps);
      const minTargetRps = Number.isFinite(rawRps) && rawRps > 0 ? rawRps : 2.0;
      const manualShardsPerCookie = normalizeManualShardsPerCookie(r?.auth_max_concurrent_shards_per_cookie, null);
      const guestOnly = false;
      const activeWorkersOnWorkspace = resolveEffectiveZoneAShardCap({
        plannedShards: safeTotal,
        guestOnly,
        healthyCookieCount,
        manualShardsPerCookie,
        queueDepth,
        minTargetRps
      });
      return {
        workspaceId: wid,
        healthyCookieCount,
        manualShardsPerCookie,
        queueDepth,
        minTargetRps,
        guestOnly,
        activeWorkersOnWorkspace
      };
    })
    .filter(Boolean);
}

/**
 * Shared Phase 1A SERP harvest semaphore runner with fatal-SQL propagation
 * and guaranteed `workspace_keywords` lease release across Modes A, B, and C.
 */
export async function runPhase1ASerpBatch(sql, keywordIds, {
  concurrency = 2, cookie = null, explicitMaxSerpPins = null,
  explicitFolderId = null, explicitWorkspaceId = null, intakeBatchId = null,
  redactCtx = {}, signal = null, logStartPerKeyword = false,
  workerIndex = null, workerTotal = null, activeWorkersOnWorkspace = null,
  leaseToken = null, preClaimedLeaseToken = null, managedBatchLease = false,
  shardContextCache: injectedShardContextCache = null,
  crawlFn: injectedCrawlFn = null,
  sleepFn = sleepAbortable, allowPhaseStaggerInTest = false, skipPhaseStagger = false
} = {}) {
  if (signal?.aborted) return { serpSuccessCount: 0, serpErrorCount: 0, allFailed: false };
  const resolvedWorkerTotal = Math.max(1, Math.trunc(Number(workerTotal ?? (typeof process !== 'undefined' ? process.env?.WORKER_TOTAL : null)) || 1));
  const effectiveActiveWorkers = Math.max(1, Math.trunc(Number(activeWorkersOnWorkspace ?? resolvedWorkerTotal) || 1));
  const resolvedWorkerIndex = workerIndex !== null && workerIndex !== undefined ? Math.max(0, Math.trunc(Number(workerIndex) || 0)) : null;
  const sharedPreClaimedToken = preClaimedLeaseToken || leaseToken || null;
  const effectiveBatchId = intakeBatchId ?? (typeof process !== 'undefined' ? process.env?.INTAKE_BATCH_ID : null) ?? null;
  const resolvedAuthLane = (explicitFolderId !== null && explicitFolderId !== undefined) || Boolean(effectiveBatchId) ? 'folder_intake' : 'stage1a_serp';
  const shardContextCache = injectedShardContextCache || createPhase1AShardContextCache(sql, {
    ...(resolvedWorkerIndex !== null ? { shardIndex: resolvedWorkerIndex } : {}),
    workerTotal: effectiveActiveWorkers,
    activeWorkersOnWorkspace: effectiveActiveWorkers,
    authLane: resolvedAuthLane
  });
  const [capsuleModeByKwId, preloadedShardData] = await Promise.all([
    fetchIntakeCapsuleModeByKeywordId(sql, keywordIds, { workspaceId: explicitWorkspaceId, intakeBatchId: effectiveBatchId }),
    preloadPhase1AShardData(sql, keywordIds, { explicitFolderId, explicitWorkspaceId, explicitMaxSerpPins })
  ]);
  const sem = new Semaphore(Math.max(1, concurrency));
  let fatalSerpDbErr = null, serpSuccessCount = 0, serpErrorCount = 0;
  try {
    if (!skipPhaseStagger && !signal?.aborted && (!isTestEnv() || allowPhaseStaggerInTest) && keywordIds.length > 0 && typeof shardContextCache?.getOrLoad === 'function' && !staggeredShardCaches.has(shardContextCache)) {
      let staggerWid = toPositiveIntOrNull(explicitWorkspaceId);
      if (staggerWid === null && preloadedShardData?.ownerWorkspacesReliable) {
        for (const kid of keywordIds) {
          const w = preloadedShardData.ownerWorkspacesByKw?.get(Number(kid))?.[0];
          if (w) { staggerWid = w; break; }
        }
      }
      if (staggerWid !== null) {
        staggeredShardCaches.add(shardContextCache);
        const staggerCtx = await shardContextCache.getOrLoad(staggerWid);
        const staggerMs = Number(staggerCtx?.poolSession?.computePhaseStaggerMs?.({ nowMs: Date.now() }) || 0);
        if (Number.isFinite(staggerMs) && staggerMs > 0) {
          try { await sleepFn(staggerMs, signal); } catch (staggerErr) { if (!isAbortError(staggerErr, signal)) throw staggerErr; }
        }
      }
    }
    if (!signal?.aborted) {
      await runSettledFatalSafe(keywordIds.map((kid) => sem.run(async () => {
        if (signal?.aborted) return;
        const effectiveToken = sharedPreClaimedToken || crypto.randomUUID();
        let taskFatalErr = null, leaseConfirmedClear = false;
        const kwCapsuleMode = capsuleModeByKwId.get(Number(kid)) || null;
        const crawlFn = injectedCrawlFn
          || (kwCapsuleMode ? (tSql, kwId, opts) => crawlKeywordSERP(tSql, kwId, { ...opts, capsule_mode: kwCapsuleMode }) : undefined);
        try {
          if (logStartPerKeyword) console.log(`  [*] [Phase 1A] Harvesting SERP for Keyword ID ${kid}...`);
          const { crawlRes: res, workspaceResults = [], dynamicMaxTopN } = await runPhase1ASerpHarvestForKeyword(sql, kid, {
            cookie, explicitMaxSerpPins, leaseToken: effectiveToken, preClaimedLeaseToken: sharedPreClaimedToken,
            skipLeaseRelease: Boolean(managedBatchLease),
            ...(crawlFn ? { crawlFn } : {}),
            explicitFolderId, explicitWorkspaceId, shardContextCache, preloadedShardData, resolveWorkspaceCookie: true,
            ...(signal ? { signal } : {})
          });
          leaseConfirmedClear = Array.isArray(workspaceResults)
            && workspaceResults.every((wr) => wr?.crawlRes?.lease_released === true || wr?.crawlRes?.in_progress === true);
          const authCount = Number(res?.crawled_pins || 0);
          const guestCount = Number(res?.guest_pins_count || 0) + Number(res?.unresolved_guest_count || 0);
          if (res && res.success === false && !res.in_progress) {
            serpErrorCount++;
            console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP FAILED/SOFT_BLOCKED (reason=${res.reason || 'zero_organic_results'}, e1_tokens=${res.e1_token_count || 0}, promoted=${res.promoted_count || 0})`);
            return;
          }
          serpSuccessCount++;
          console.log(`  [+] [Phase 1A] Keyword ID ${kid} Dual-SERP complete (auth=${authCount}, guest=${guestCount}, promoted=${res?.promoted_count || 0}${dynamicMaxTopN !== null ? `, max_serp_top_n=${dynamicMaxTopN}` : ''})`);
        } catch (err) {
          if (isAbortError(err, signal)) return;
          serpErrorCount++;
          console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP error (code=${err?.code || 'N/A'}): ${redactSecrets(redactText(err?.message || String(err), redactCtx))}`);
          if (isFatalPgSqlError(err) || classifyFatalSerpSqlError(err)) {
            if (!fatalSerpDbErr) fatalSerpDbErr = err;
            if (isFatalPgSqlError(err)) taskFatalErr = err;
          }
        } finally {
          if (!leaseConfirmedClear && !managedBatchLease) {
            try {
              await releaseKeywordCrawlLease(sql, kid, effectiveToken, explicitWorkspaceId);
            } catch (leaseErr) {
              if (isFatalPgSqlError(leaseErr)) {
                if (!fatalSerpDbErr) fatalSerpDbErr = leaseErr;
                if (!taskFatalErr) taskFatalErr = leaseErr;
              } else {
                console.warn(`  [!] [Phase 1A] Keyword ID ${kid} crawl lease release warning: ${redactSecrets(redactText(leaseErr?.message || String(leaseErr)))}`);
              }
            }
          }
        }
        if (taskFatalErr) throw taskFatalErr;
      })));
    }
  } finally {
    if (!injectedShardContextCache && typeof shardContextCache?.flushAll === 'function') await shardContextCache.flushAll();
  }

  if (fatalSerpDbErr) {
    if (isFatalPgSqlError(fatalSerpDbErr)) throw fatalSerpDbErr;
    const wrapped = new Error(`[Phase 1A Fatal DB Error] ${fatalSerpDbErr.message}`);
    if (fatalSerpDbErr.code) wrapped.code = fatalSerpDbErr.code;
    if (fatalSerpDbErr.sqlState) wrapped.sqlState = fatalSerpDbErr.sqlState;
    wrapped.cause = fatalSerpDbErr;
    throw wrapped;
  }
  return { serpSuccessCount, serpErrorCount, allFailed: serpErrorCount > 0 && serpSuccessCount === 0 };
}

/**
 * Shared Stage-1 expansion runner with fatal-SQL rethrow and redacted warning handling.
 */
export async function runStage1ExpansionSafe(sql, { runnerLabel, redactCtx = {}, ...expOpts }) {
  try {
    const expRes = await runStage1ExpansionSlice(sql, expOpts);
    if (expRes) {
      console.log(`[Phase 1A-Exp] ${runnerLabel}: upserted=${expRes.total_upserted} (typeahead=${expRes.typeahead_upserted}, interest=${expRes.interest_upserted}, trends=${expRes.trends_upserted})`);
    }
  } catch (expErr) {
    if (isFatalPgSqlError(expErr)) throw expErr;
    console.warn(`[Phase 1A-Exp] ${runnerLabel} expansion warning: ${redactSecrets(redactText(expErr?.message || String(expErr), redactCtx))}`);
  }
}
