/**
 * scripts/lib/keyword-velocity-pools.mjs
 *
 * Sharded Standalone Pin Pool Queries & Shared Phase 1A/1B Execution Primitives
 * for the 20-Runner Daily Velocity Fleet (Modes A / B / C).
 */

import crypto from 'node:crypto';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import {
  activeVelocityCampaignFilterSql,
  shardModSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/serp-crawler.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactText } from '../../src/lib/ci-redaction.mjs';
import { clampInt, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { runSettledFatalSafe } from './fleet-runner.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import { runStage1ExpansionSlice } from './keyword-fleet-expansion.mjs';
import { fetchIntakeCapsuleModeByKeywordId } from './keyword-fleet-dispatch-config.mjs';
import {
  classifyFatalSerpSqlError,
  createPhase1AShardContextCache,
  stampPhase1ABarrierToken,
  runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';

function normalizePoolShard({ workerIndex = 0, workerTotal = 20, folderId = null, workspaceId = null } = {}) {
  const wTotal = Math.max(1, Number(workerTotal) || 20);
  const wIdx = clampInt(workerIndex, 0, 0, wTotal - 1);
  return {
    wIdx, wTotal,
    cleanFolderId: toPositiveIntOrNull(folderId),
    cleanWid: toPositiveIntOrNull(workspaceId)
  };
}

function standaloneUmpColsSql(targetSql) {
  return targetSql`
    NULL::int AS keyword_id, NULL::int AS rank_position, NULL::int AS last_known_rank,
    NULL::int AS guest_rank_position, NULL::int AS last_known_guest_rank,
    ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
    ump.comment_count, ump.share_count, ump.save_count, ump.repin_count,
    ump.daily_save_velocity, ump.daily_repin_velocity, ump.created_at_pinterest, ump.creation_method,
    COALESCE(ump.is_hydrated, FALSE) AS is_hydrated, COALESCE(ump.is_hydrated, FALSE) AS is_deep_hydrated,
    ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.board_id, ump.board_url,
    ump.is_repin, ump.root_age_verified, ump.root_pin_id, ump.metadata, ump.title,
    COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url
  `;
}

function standaloneBaselineColsSql(targetSql) {
  return targetSql`
    CASE
      WHEN ump.last_scraped_at IS NOT NULL
       AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      THEN ump.save_count
      ELSE NULL
    END AS baseline_day_saves,
    CASE
      WHEN ump.last_scraped_at IS NOT NULL
       AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date
      THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date
      ELSE NULL
    END AS baseline_day_date,
    '[]'::jsonb AS folder_positions
  `;
}

export async function fetchCampaignTrackedPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanFolderId, cleanWid } = normalizePoolShard(opts);
  const folderCondSql = cleanFolderId !== null ? targetSql`AND ctp.folder_id = ${cleanFolderId}` : targetSql``;
  const widCondSql = cleanWid !== null ? targetSql`AND ctp.workspace_id = ${cleanWid} AND kf.workspace_id = ${cleanWid}` : targetSql``;
  try {
    return await targetSql`
      SELECT DISTINCT ON (ctp.pin_id)
        ctp.pin_id,
        ${standaloneUmpColsSql(targetSql)},
        COALESCE(ump.last_scraped_at, ctp.added_at) AS crawled_at,
        ctp.added_at AS updated_at,
        FALSE AS is_displaced,
        TRUE AS is_campaign_tracked,
        ${standaloneBaselineColsSql(targetSql)}
      FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.is_active = TRUE
        AND ctp.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
        AND ${activeVelocityCampaignFilterSql(targetSql, 'kf')}
        AND ${shardModSql(targetSql, 'ctp.pin_id', wIdx, wTotal)}
        ${folderCondSql}
        ${widCondSql}
      ORDER BY ctp.pin_id ASC, ctp.added_at DESC;
    `;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchCampaignTrackedPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

export async function fetchWatchlistPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanWid } = normalizePoolShard(opts);
  const widCondSql = cleanWid !== null ? targetSql`AND ww.workspace_id = ${cleanWid}` : targetSql``;
  try {
    return await targetSql`
      SELECT DISTINCT ON (ww.entity_key)
        ww.entity_key AS pin_id,
        ${standaloneUmpColsSql(targetSql)},
        COALESCE(ump.last_scraped_at, ww.created_at) AS crawled_at,
        ww.updated_at AS updated_at,
        FALSE AS is_displaced,
        TRUE AS is_watchlist_pin,
        ${standaloneBaselineColsSql(targetSql)}
      FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
      WHERE ww.entity_type = 'pin'
        AND ww.is_paused = FALSE
        AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ww.entity_key ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
        AND ${shardModSql(targetSql, 'ww.entity_key', wIdx, wTotal)}
        ${widCondSql}
      ORDER BY ww.entity_key ASC, ww.updated_at DESC;
    `;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchWatchlistPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

export async function fetchNewbornInboxPinsForWorker(targetSql, workerIndexOrOpts = 0, workerTotalArg = 20, extraOpts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const isObj = workerIndexOrOpts !== null && typeof workerIndexOrOpts === 'object';
  const { wIdx, wTotal, cleanFolderId, cleanWid } = normalizePoolShard(
    isObj
      ? workerIndexOrOpts
      : { workerIndex: workerIndexOrOpts, workerTotal: workerTotalArg, folderId: extraOpts?.folderId, workspaceId: extraOpts?.workspaceId }
  );
  const folderCondSql = cleanFolderId !== null ? targetSql`AND wnp.folder_id = ${cleanFolderId}` : targetSql``;
  const widCondSql = cleanWid !== null ? targetSql`AND wnp.workspace_id = ${cleanWid}` : targetSql``;
  try {
    return await targetSql`
      SELECT DISTINCT ON (wnp.pin_id)
        wnp.pin_id,
        ${standaloneUmpColsSql(targetSql)},
        COALESCE(ump.last_scraped_at, wnp.first_seen_at) AS crawled_at,
        wnp.updated_at AS updated_at,
        FALSE AS is_displaced,
        TRUE AS is_newborn_inbox_pin,
        ${standaloneBaselineColsSql(targetSql)}
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted')
        AND wnp.pin_id ~ '^[0-9]{10,30}$'
        AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(targetSql, 'kf')})
        AND ${shardModSql(targetSql, 'wnp.pin_id', wIdx, wTotal)}
        ${folderCondSql}
        ${widCondSql}
      ORDER BY wnp.pin_id ASC, wnp.updated_at DESC;
    `;
  } catch (err) {
    console.error('[keyword-velocity-crawler] fetchNewbornInboxPinsForWorker SQL error:', err?.message || err);
    throw err;
  }
}

export async function fetchCreatorTrackedPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanWid } = normalizePoolShard(opts);
  const widCondSql = cleanWid !== null ? targetSql`AND wctp.workspace_id = ${cleanWid}` : targetSql``;
  return await targetSql`
    SELECT DISTINCT ON (wctp.pin_id)
      wctp.pin_id,
      ${standaloneUmpColsSql(targetSql)},
      COALESCE(ump.last_scraped_at, wctp.enrolled_at) AS crawled_at,
      wctp.enrolled_at AS updated_at,
      FALSE AS is_displaced,
      TRUE AS is_creator_tracked_pin,
      ${standaloneBaselineColsSql(targetSql)}
    FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
    JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
    WHERE wctp.is_active = TRUE
      AND wctp.pin_id ~ '^[0-9]{10,30}$'
      AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
      AND ${trackedCreatorPinWatchlistGuardSql(targetSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      AND ${shardModSql(targetSql, 'wctp.pin_id', wIdx, wTotal)}
      ${widCondSql}
    ORDER BY wctp.pin_id ASC, wctp.enrolled_at DESC;
  `;
}

export async function fetchFullSweepWatchlistBoardPinsForWorker(targetSql, opts = {}) {
  if (!targetSql || typeof targetSql !== 'function') return [];
  const { wIdx, wTotal, cleanWid } = normalizePoolShard(opts);
  const widCondSql = cleanWid !== null ? targetSql`AND ww.workspace_id = ${cleanWid}` : targetSql``;
  return await targetSql`
    SELECT DISTINCT ON (cbp.pin_id)
      cbp.pin_id,
      ${standaloneUmpColsSql(targetSql)},
      COALESCE(ump.last_scraped_at, cbp.discovered_at) AS crawled_at,
      cbp.discovered_at AS updated_at,
      FALSE AS is_displaced,
      TRUE AS is_full_sweep_board_pin,
      ${standaloneBaselineColsSql(targetSql)}
    FROM competitor_board_pins cbp
    JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
    JOIN workspace_watchlist ww
      ON ww.entity_type = 'creator'
     AND ww.entity_key = cp.username
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
    JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
    WHERE ww.is_paused = FALSE
      AND ww.sweep_mode = 'full_sweep'
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      AND cbp.pin_id ~ '^[0-9]{10,30}$'
      AND ${liveMasterPinPredicateSql(targetSql, 'ump')}
      AND ${shardModSql(targetSql, 'cbp.pin_id', wIdx, wTotal)}
      ${widCondSql}
    ORDER BY cbp.pin_id ASC, cbp.discovered_at DESC;
  `;
}

/**
 * Shared Phase 1A SERP harvest semaphore runner with fatal-SQL propagation
 * and guaranteed barrier token stamping across Modes A, B, and C.
 */
export async function runPhase1ASerpBatch(sql, keywordIds, {
  concurrency = 2, runToken, cookie = null, explicitMaxSerpPins = null,
  explicitFolderId = null, explicitWorkspaceId = null, intakeBatchId = null,
  redactCtx = {}, signal = null, logStartPerKeyword = false
} = {}) {
  const shardContextCache = createPhase1AShardContextCache(sql);
  const effectiveBatchId = intakeBatchId ?? (typeof process !== 'undefined' ? process.env?.INTAKE_BATCH_ID : null) ?? null;
  const capsuleModeByKwId = await fetchIntakeCapsuleModeByKeywordId(sql, keywordIds, {
    workspaceId: explicitWorkspaceId, intakeBatchId: effectiveBatchId
  });
  const sem = new Semaphore(Math.max(1, concurrency));
  let fatalSerpDbErr = null;
  let serpSuccessCount = 0;
  let serpErrorCount = 0;
  try {
    await runSettledFatalSafe(
      keywordIds.map((kid) => sem.run(async () => {
        if (signal?.aborted) return;
        const effectiveToken = crypto.randomUUID();
        let taskFatalErr = null;
        const kwCapsuleMode = capsuleModeByKwId.get(Number(kid)) || null;
        const crawlFn = kwCapsuleMode
          ? (tSql, kwId, opts) => crawlKeywordSERP(tSql, kwId, { ...opts, capsule_mode: kwCapsuleMode })
          : undefined;
        try {
          if (logStartPerKeyword) console.log(`  [*] [Phase 1A] Harvesting SERP for Keyword ID ${kid}...`);
          const { crawlRes: res, dynamicMaxTopN, syncRes, syncWarning } = await runPhase1ASerpHarvestForKeyword(sql, kid, {
            cookie, explicitMaxSerpPins, leaseToken: effectiveToken,
            ...(crawlFn ? { crawlFn } : {}),
            explicitFolderId, explicitWorkspaceId, shardContextCache, resolveWorkspaceCookie: true
          });
          const authCount = Number(res?.crawled_pins || 0);
          const guestCount = Number(res?.guest_pins_count || 0) + Number(res?.unresolved_guest_count || 0);
          if (res && res.success === false && !res.in_progress) {
            serpErrorCount++;
            console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP FAILED/SOFT_BLOCKED (reason=${res.reason || 'zero_organic_results'}, e1_tokens=${res.e1_token_count || 0}, promoted=${res.promoted_count || 0})`);
            return;
          }
          serpSuccessCount++;
          if (syncWarning) console.warn(`  [!] [Phase 1A] Keyword ID ${kid} Top-N campaign sync warning: ${syncWarning}`);
          const topNSyncMsg = syncRes.campaigns > 0
            ? ` | synced ${syncRes.synced} Top-N pin(s) across ${syncRes.campaigns} campaign(s)`
            : '';
          console.log(`  [+] [Phase 1A] Keyword ID ${kid} Dual-SERP complete (auth=${authCount}, guest=${guestCount}, promoted=${res?.promoted_count || 0}${dynamicMaxTopN !== null ? `, max_serp_top_n=${dynamicMaxTopN}` : ''}${topNSyncMsg})`);
        } catch (err) {
          serpErrorCount++;
          console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP error (code=${err?.code || 'N/A'}): ${redactSecrets(redactText(err?.message || String(err), redactCtx))}`);
          if (isFatalPgSqlError(err) || classifyFatalSerpSqlError(err)) {
            if (!fatalSerpDbErr) fatalSerpDbErr = err;
            if (isFatalPgSqlError(err)) taskFatalErr = err;
          }
        } finally {
          try {
            await stampPhase1ABarrierToken(sql, kid, runToken, effectiveToken);
          } catch (barrierErr) {
            if (isFatalPgSqlError(barrierErr)) {
              if (!fatalSerpDbErr) fatalSerpDbErr = barrierErr;
              if (!taskFatalErr) taskFatalErr = barrierErr;
            } else {
              console.warn(`  [!] [Phase 1A] Keyword ID ${kid} barrier token update failed: ${redactSecrets(redactText(barrierErr?.message || String(barrierErr)))}`);
            }
          }
        }
        if (taskFatalErr) throw taskFatalErr;
      }))
    );
  } finally {
    await shardContextCache.flushAll();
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
    serpSuccessCount,
    serpErrorCount,
    allFailed: serpErrorCount > 0 && serpSuccessCount === 0
  };
}

/**
 * Dynamically scales the Phase 1A barrier timeout between 150s and 900s based on total fleet keywords.
 */
export function computePhase1ABarrierTimeoutMs(totalKeywords = 0) {
  const count = Math.max(0, Number(totalKeywords) || 0);
  return Math.max(150_000, Math.min(900_000, Math.ceil(count / 20) * 18_000));
}

/**
 * Shared Phase 1A distributed barrier polling loop (500ms fast-poll for first 10s, then 1000ms).
 */
export async function pollPhase1ABarrier({ signal = null, checkPending, totalKeywords = 0, timeoutMs = null, logClear = true } = {}) {
  const budgetMs = (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
    ? timeoutMs
    : computePhase1ABarrierTimeoutMs(totalKeywords);
  const barrierStart = Date.now();
  let lastPendingCount = null;
  while (Date.now() - barrierStart < budgetMs && !signal?.aborted) {
    const pollDelayMs = (Date.now() - barrierStart) < 10_000 ? 500 : 1000;
    try {
      const pendingCount = await checkPending();
      lastPendingCount = pendingCount;
      if (pendingCount === 0) {
        if (logClear) console.log(`[Phase 1A] Barrier Sync cleared in ${((Date.now() - barrierStart) / 1000).toFixed(1)}s!`);
        return true;
      }
      if (pendingCount > 0) console.log(`  [Phase 1A Sync] ${pendingCount} keyword(s) still harvesting SERP...`);
    } catch (pollErr) {
      if (isFatalPgSqlError(pollErr)) throw pollErr;
      console.warn(`  [Phase 1A Sync] Transient barrier poll warning: ${redactSecrets(redactText(pollErr?.message || String(pollErr)))}`);
    }
    await sleep(pollDelayMs);
  }
  if (!signal?.aborted) {
    console.warn(`[Phase 1A] Barrier Sync TIMED OUT after ${((Date.now() - barrierStart) / 1000).toFixed(1)}s (budget=${Math.round(budgetMs / 1000)}s, pending=${lastPendingCount ?? 'unknown'}); proceeding to Phase 1B with partial SERP state.`);
  }
  return false;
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

/**
 * Shared Phase 1B workspace settings lookup, concurrent pin inspection, and Unified PostgreSQL flush.
 */
export async function inspectAndFlushVelocitySlice({
  sql, pins, context, sliceLabel, workspaceId = null,
  logPrefix = '[Velocity]', defaultKeywordId = null, signal = null
}) {
  const wsSettings = workspaceId
    ? await getWorkspaceSettings(sql, workspaceId).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`${logPrefix} Workspace ${workspaceId} settings lookup warning:`, redactSecrets(err?.message || String(err)));
        return null;
      })
    : null;
  const enrichedList = await inspectPinsConcurrently(pins, context, sliceLabel, {
    signal,
    emptyAnnotationRetryEnabled: normalizeEmptyAnnotationRetryEnabled(wsSettings?.empty_annotation_retry_enabled, true),
    emptyAnnotationRetryDays: normalizeEmptyAnnotationRetryDays(wsSettings?.empty_annotation_retry_days, 7)
  });
  const unifiedDbSynced = await flushToUnifiedPostgres(
    buildUnifiedSyncList(pins, enrichedList, defaultKeywordId),
    context,
    signal,
    { sql, workspaceId }
  );
  const cachedCount = enrichedList.filter((p) => p.from_hydration_cache).length;
  const fetchedCount = enrichedList.filter((p) => !p.from_hydration_cache).length;
  const deadCount = enrichedList.filter((p) => p.is_deleted).length;
  return { enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount };
}
