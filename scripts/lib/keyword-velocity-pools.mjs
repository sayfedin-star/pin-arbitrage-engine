/**
 * scripts/lib/keyword-velocity-pools.mjs
 *
 * Shared Phase 1A SERP Execution, Work-Stealing Workspace Summaries & Stage-1 Expansion
 * Primitives for the 20-Runner Daily Velocity Fleet (Modes A / B / C).
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isAbortError } from '../../src/lib/validators.mjs';
import {
  PHASE1A_PARETO_POLICY,
  normalizeManualShardsPerCookie,
  resolvePhase1AZoneAShardCap
} from '../../src/lib/cookie-runtime-policy.mjs';
import { isPhase1aDueSql, resolveWorkspacePhase1AClaimMode } from '../../src/modules/keywords/phase1a-due-sql.mjs';
import { activeSerpCampaignFilterSql } from '../../src/lib/sql-guards.mjs';
import { Semaphore, sleepAbortable } from '../../src/utils.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { releaseKeywordCrawlLease } from '../../src/modules/keywords/serp-crawler-dual.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactText } from '../../src/lib/ci-redaction.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { runSettledFatalSafe } from './fleet-runner.mjs';
import { runStage1ExpansionSlice } from './keyword-fleet-expansion.mjs';
import { fetchIntakeCapsuleModeByKeywordId } from './keyword-fleet-dispatch-config.mjs';
import {
  classifyFatalSerpSqlError, createPhase1AShardContextCache,
  preloadPhase1AShardData, runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';

const isTestEnv = () => typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || Boolean(process.env?.NODE_TEST_CONTEXT));
const staggeredShardCaches = new WeakSet();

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
    ? targetSql`AND ${isPhase1aDueSql(targetSql, { wkAlias: 'wk', staleBeforeIso: cleanStale, claimMode: 'dual' })}`
    : targetSql``;
  const rows = await targetSql`
    SELECT
      wk.workspace_id::int AS workspace_id,
      COUNT(DISTINCT wk.keyword_id)::int AS queue_depth,
      ws.auth_max_concurrent_shards_per_cookie::int AS auth_max_concurrent_shards_per_cookie,
      COUNT(DISTINCT wcp.id) FILTER (WHERE wcp.is_enabled = TRUE)::int AS enabled_count,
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
      const enabledCookieCount = r?.enabled_count !== undefined && r?.enabled_count !== null
        ? Math.max(0, Math.floor(Number(r.enabled_count) || 0))
        : healthyCookieCount;
      const queueDepth = Math.max(0, Math.floor(Number(r?.queue_depth || 0)));
      const rawRps = Number(r?.min_target_rps);
      const minTargetRps = Number.isFinite(rawRps) && rawRps > 0 ? rawRps : 2.0;
      const manualShardsPerCookie = normalizeManualShardsPerCookie(r?.auth_max_concurrent_shards_per_cookie, null);
      const guestOnly = false;
      const claimMode = resolveWorkspacePhase1AClaimMode({ enabledCookieCount, healthyCookieCount });
      const activeWorkersOnWorkspace = resolvePhase1AZoneAShardCap({
        plannedShards: safeTotal,
        guestOnly,
        enabledCookieCount,
        healthyCookieCount,
        manualShardsPerCookie
      });
      return {
        workspaceId: wid,
        enabledCookieCount,
        healthyCookieCount,
        claimMode,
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
  concurrency = PHASE1A_PARETO_POLICY.concurrency, cookie = null, explicitMaxSerpPins = null,
  explicitFolderId = null, explicitWorkspaceId = null, intakeBatchId = null,
  redactCtx = {}, signal = null, logStartPerKeyword = false,
  workerIndex = null, workerTotal = null, activeWorkersOnWorkspace = null,
  enabledCookieCount = null, claimMode = null, hasEnabledPoolCookie = undefined, skipTier3Pidgets = undefined,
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
    ...(enabledCookieCount !== null && enabledCookieCount !== undefined ? { enabledCookieCount } : {}),
    authLane: resolvedAuthLane
  });
  const [capsuleModeByKwId, preloadedShardData] = await Promise.all([
    fetchIntakeCapsuleModeByKeywordId(sql, keywordIds, { workspaceId: explicitWorkspaceId, intakeBatchId: effectiveBatchId }),
    preloadPhase1AShardData(sql, keywordIds, { explicitFolderId, explicitWorkspaceId, explicitMaxSerpPins })
  ]);
  const sem = new Semaphore(Math.max(1, concurrency));
  let fatalSerpDbErr = null, serpSuccessCount = 0, serpErrorCount = 0, authDeferredCount = 0;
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
            ...(claimMode ? { claimMode } : {}),
            ...(typeof hasEnabledPoolCookie === 'boolean' ? { hasEnabledPoolCookie } : {}),
            ...(skipTier3Pidgets !== undefined ? { skipTier3Pidgets } : {}),
            ...(signal ? { signal } : {})
          });
          leaseConfirmedClear = Array.isArray(workspaceResults)
            && workspaceResults.every((wr) => wr?.crawlRes?.lease_released === true || wr?.crawlRes?.in_progress === true);
          const wsResList = Array.isArray(workspaceResults) && workspaceResults.length > 0 ? workspaceResults : (res ? [{ crawlRes: res }] : []);
          const isDeferredCooldown = wsResList.length > 0 && wsResList.every(
            (wr) => wr?.crawlRes?.deferred === true && (!wr?.crawlRes?.auth_lease_reason || wr.crawlRes.auth_lease_reason === 'cooldown_active')
          );
          const kwAuthDeferred = Boolean(
            isDeferredCooldown
            || (hasEnabledPoolCookie === true && claimMode === 'guest_fallback')
            || wsResList.some((wr) => wr?.crawlRes?.deferred === true || wr?.crawlRes?.auth_lease_reason === 'cooldown_active'
              || (hasEnabledPoolCookie === true && wr?.crawlRes?.incomplete === true && wr?.crawlRes?.mode === 'guest_only'))
          );
          if (kwAuthDeferred) authDeferredCount++;
          if (isDeferredCooldown) {
            console.log(`  [~] [Phase 1A] Keyword ID ${kid} Auth cooldown deferred (reason=${res?.reason || 'auth_cooldown_deferred'})`);
            return;
          }
          const authCount = Number(res?.crawled_pins || 0);
          const guestCount = Number(res?.guest_pins_count || 0) + Number(res?.unresolved_guest_count || 0);
          if (res && res.success === false && !res.in_progress && !res.deferred) {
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
              await releaseKeywordCrawlLease(sql, { workspaceId: explicitWorkspaceId, keywordId: kid, effectiveToken });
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
  return {
    serpSuccessCount, serpErrorCount,
    ...(authDeferredCount > 0 ? { authDeferredCount } : {}),
    allFailed: serpErrorCount > 0 && serpSuccessCount === 0 && authDeferredCount === 0
  };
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
