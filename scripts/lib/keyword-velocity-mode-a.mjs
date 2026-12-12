/**
 * scripts/lib/keyword-velocity-mode-a.mjs
 *
 * Execution Mode A (`keyword_sweep`): Global Two-Phase Distributed Pin-Partition Fleet (`< 310 LOC`).
 * - Delegates keyword/SERP SQL queries to `./keyword-velocity-mode-a-queries.mjs`
 * - Unions Dual-SERP pins + `campaign_tracked_pins` + `workspace_watchlist` (non-paused) + 100% `workspace_newborn_pins`
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql
} from '../../src/lib/sql-guards.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import { runStage1ExpansionSlice } from './keyword-fleet-expansion.mjs';
import {
  classifyFatalSerpSqlError,
  stampPhase1ABarrierToken,
  fetchCampaignTrackedPinsForWorker,
  fetchWatchlistPinsForWorker,
  fetchNewbornInboxPinsForWorker,
  runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';
import {
  queryModeACampaignScopedKeywordIds,
  queryModeATargetedKeywordIds,
  queryModeACompactSerpSlice,
  queryModeAGlobalSerpPins,
  fetchCreatorTrackedPinsForWorker,
  fetchFullSweepWatchlistBoardPinsForWorker
} from './keyword-velocity-mode-a-queries.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactText } from '../../src/lib/ci-redaction.mjs';

export async function runGlobalKeywordSweepMode({ sql, signal = null, cfg }) {
  const {
    workerIndex,
    workerTotal,
    compactMatrix = false,
    hasExplicitKeywordIdsEnv = false,
    hasExplicitAllKeywordIdsEnv = false,
    hasExplicitAllSerpKeywordIdsEnv = false,
    runExpansion = false,
    expansionKeywordIdsInput = [],
    expansionCountry = 'US',
    scopedKeywordsEnv = false,
    scopedKeywordIdsInput = [],
    targetKeywordIdsInput = [],
    rawTargetKeyword = '',
    targetKeyword,
    keywordIdInput,
    keywordIdsInput = [],
    serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [],
    allSerpKeywordIdsInput = [],
    velocityKeywordIdsInput = allKeywordIdsInput,
    workspaceIdInput,
    intakeBatchId = '',
    cookie,
    stepSummaryPath,
    explicitMaxSerpPins,
    maxCatalogInspect,
    enableSerpHarvest
  } = cfg;

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const fallbackScopedIds = Array.from(new Set(
    [...scopedKeywordIdsInput, ...targetKeywordIdsInput].map(Number).filter((n) => Number.isInteger(n) && n > 0)
  ));
  const isTargetedCommaRun = Boolean(
    intakeBatchId || scopedKeywordsEnv || fallbackScopedIds.length > 0 || (cleanRawTarget && !['all', 'cron', '*'].includes(cleanRawTarget))
  );
  const commaTargets = (cleanRawTarget && !['all', 'cron', '*'].includes(cleanRawTarget))
    ? Array.from(new Set(cleanRawTarget.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)))
    : [];

  let velocityKeywordIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : [];
  if (velocityKeywordIds.length === 0 && !hasExplicitAllKeywordIdsEnv) {
    if (fallbackScopedIds.length > 0) {
      velocityKeywordIds = fallbackScopedIds;
    } else if (isTargetedCommaRun && commaTargets.length > 0) {
      velocityKeywordIds = await queryModeATargetedKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: commaTargets });
    } else if (scopedKeywordsEnv) {
      velocityKeywordIds = [];
    } else if (targetKeyword && workerTotal === 1) {
      velocityKeywordIds = await queryModeATargetedKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: [targetKeyword] });
    } else {
      velocityKeywordIds = await queryModeACampaignScopedKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql });
    }
  }

  let allSerpFleetKeywordIds = [];
  if (enableSerpHarvest) {
    if (hasExplicitAllSerpKeywordIdsEnv || (Array.isArray(allSerpKeywordIdsInput) && allSerpKeywordIdsInput.length > 0)) {
      allSerpFleetKeywordIds = allSerpKeywordIdsInput;
    } else if (isTargetedCommaRun && commaTargets.length > 0) {
      allSerpFleetKeywordIds = await queryModeATargetedKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: commaTargets });
    } else if (scopedKeywordsEnv) {
      allSerpFleetKeywordIds = serpKeywordIdsInput.length > 0 ? serpKeywordIdsInput : fallbackScopedIds;
    } else if (targetKeyword && workerTotal === 1 && !hasExplicitKeywordIdsEnv) {
      allSerpFleetKeywordIds = await queryModeATargetedKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: [targetKeyword] });
    } else if (!hasExplicitKeywordIdsEnv || ['all', 'cron', '*'].includes(cleanRawTarget)) {
      allSerpFleetKeywordIds = await queryModeACampaignScopedKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql });
    } else {
      allSerpFleetKeywordIds = serpKeywordIdsInput;
    }
  }

  const useCompactDbSerpSlice = Boolean(
    compactMatrix && enableSerpHarvest && !hasExplicitKeywordIdsEnv && serpKeywordIdsInput.length === 0 && (!scopedKeywordsEnv || commaTargets.length > 0)
  );
  const mySerpKeywordIds = hasExplicitKeywordIdsEnv
    ? serpKeywordIdsInput
    : (serpKeywordIdsInput.length > 0
      ? serpKeywordIdsInput
      : (useCompactDbSerpSlice
        ? await queryModeACompactSerpSlice(sql, {
            workspaceIdInput,
            filterSqlFn: activeSerpCampaignFilterSql,
            terms: isTargetedCommaRun ? commaTargets : [],
            workerIndex,
            workerTotal
          })
        : (keywordIdInput && workerTotal === 1
          ? allSerpFleetKeywordIds.filter((id) => id === keywordIdInput)
          : allSerpFleetKeywordIds.filter((_, idx) => idx % workerTotal === workerIndex))));

  const hasExpansionWork = Boolean(
    runExpansion && workspaceIdInput && (
      expansionKeywordIdsInput.length > 0
      || (compactMatrix && (!scopedKeywordsEnv || Boolean(intakeBatchId) || commaTargets.length > 0))
    )
  );

  const baseSql = sql?.noRetry || sql;
  const [
    preCheckCampaignTracked,
    preCheckWatchlistPins,
    preCheckNewbornInboxPins,
    preCheckCreatorTrackedPins,
    preCheckFullSweepBoardPins
  ] = (!isTargetedCommaRun && velocityKeywordIds.length === 0)
    ? await Promise.all([
        fetchCampaignTrackedPinsForWorker(baseSql, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
        fetchWatchlistPinsForWorker(baseSql, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
        fetchNewbornInboxPinsForWorker(baseSql, workerIndex, workerTotal, { workspaceId: workspaceIdInput }),
        fetchCreatorTrackedPinsForWorker(baseSql, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
        fetchFullSweepWatchlistBoardPinsForWorker(baseSql, { workerIndex, workerTotal, workspaceId: workspaceIdInput })
      ])
    : [[], [], [], [], []];

  if (
    velocityKeywordIds.length === 0 &&
    mySerpKeywordIds.length === 0 &&
    !hasExpansionWork &&
    preCheckCampaignTracked.length === 0 &&
    preCheckWatchlistPins.length === 0 &&
    preCheckNewbornInboxPins.length === 0 &&
    preCheckCreatorTrackedPins.length === 0 &&
    preCheckFullSweepBoardPins.length === 0
  ) {
    console.log('[!] No active keywords, expansions, tracked pins, Watchlist pins, Creator pins, or Newborn inbox pins in this worker slice. Exiting cleanly.');
    return;
  }

  if (workerTotal > 1 && !process.env.CRAWL_RUN_ID && !process.env.GITHUB_RUN_ID) {
    console.warn('[Phase 1A] Multi-worker mode without CRAWL_RUN_ID or GITHUB_RUN_ID; falling back to 10-minute bucket token.');
  }
  const fleetRunToken = String(
    process.env.CRAWL_RUN_ID ||
    (process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT || '1'}` : null) ||
    `bucket_${Math.floor(Date.now() / 600000)}`
  );

  let phase1aTotalFailureA = false;
  if (enableSerpHarvest && mySerpKeywordIds.length > 0 && !signal?.aborted) {
    const modeACookieCache = new Map();
    console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Harvesting Dual-SERP for ${mySerpKeywordIds.length} assigned keywords (token: ${fleetRunToken})...`);
    const serpSem = new Semaphore(2);
    let fatalSerpDbErr = null;
    let serpSuccessCount = 0;
    let serpErrorCount = 0;
    await Promise.allSettled(
      mySerpKeywordIds.map((kid) => serpSem.run(async () => {
        if (signal?.aborted) return;
        const effectiveToken = crypto.randomUUID();
        try {
          const { crawlRes: res, dynamicMaxTopN, syncRes, syncWarning } = await runPhase1ASerpHarvestForKeyword(sql, kid, {
            cookie,
            explicitMaxSerpPins,
            leaseToken: effectiveToken,
            explicitWorkspaceId: workspaceIdInput,
            cookieCache: modeACookieCache,
            resolveWorkspaceCookie: true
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
          const isFatalSqlError = classifyFatalSerpSqlError(err);
          console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP error (code=${err?.code || 'N/A'}): ${redactSecrets(redactText(err?.message || String(err), { keywords: commaTargets }))}`);
          if (isFatalSqlError && !fatalSerpDbErr) fatalSerpDbErr = err;
        } finally {
          try {
            await stampPhase1ABarrierToken(sql, kid, fleetRunToken, effectiveToken);
          } catch (barrierErr) {
            console.warn(`  [!] [Phase 1A] Keyword ID ${kid} barrier token update failed: ${redactSecrets(redactText(barrierErr?.message || String(barrierErr)))}`);
          }
        }
      }))
    );
    if (fatalSerpDbErr) throw new Error(`[Phase 1A Fatal DB Error] ${fatalSerpDbErr.message}`);
    if (serpErrorCount > 0 && serpSuccessCount === 0) {
      phase1aTotalFailureA = true;
      console.error(`[Phase 1A Error] All ${serpErrorCount} assigned keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
    }
  } else if (!enableSerpHarvest) {
    console.log('[Phase 1A] SERP harvest disabled via ENABLE_SERP_HARVEST=false. Proceeding directly to Phase 1B.');
  }

  const serpBarrierIds = allSerpFleetKeywordIds.length > 0 ? allSerpFleetKeywordIds : mySerpKeywordIds;
  const mySerpIdSet = new Set(mySerpKeywordIds);
  const hasPeerSerpWork = serpBarrierIds.some((id) => !mySerpIdSet.has(id));
  if (enableSerpHarvest && workerTotal > 1 && hasPeerSerpWork && !signal?.aborted) {
    console.log(`[Phase 1A] Barrier Sync: Waiting for peer workers across ${serpBarrierIds.length} SERP keyword(s) (token: ${fleetRunToken})...`);
    const barrierStart = Date.now();
    const BARRIER_TIMEOUT_MS = 150000;
    const barrierPollSql = sql?.noRetry || sql;
    while (Date.now() - barrierStart < BARRIER_TIMEOUT_MS && !signal?.aborted) {
      let pendingCount = 0;
      const pollDelayMs = (Date.now() - barrierStart) < 10_000 ? 500 : 1000;
      try {
        const [pendingRow] = await withDbRetry(() => barrierPollSql`
          SELECT COUNT(*)::int AS pending
          FROM tracked_keywords
          WHERE id = ANY(${serpBarrierIds})
            AND COALESCE(
              metadata->'phase1a_runs'->${fleetRunToken}->>'completed_at',
              CASE WHEN metadata->>'phase1a_completed_token' = ${fleetRunToken} THEN ${fleetRunToken} ELSE NULL END
            ) IS NULL;
        `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
        pendingCount = Number(pendingRow?.pending || 0);
      } catch (pollErr) {
        console.warn(`  [Phase 1A Sync] Transient barrier poll warning: ${redactSecrets(redactText(pollErr?.message || String(pollErr)))}`);
        await sleep(pollDelayMs);
        continue;
      }
      if (pendingCount === 0) {
        console.log(`[Phase 1A] Barrier Sync cleared in ${((Date.now() - barrierStart) / 1000).toFixed(1)}s!`);
        break;
      }
      console.log(`  [Phase 1A Sync] ${pendingCount} keyword(s) still harvesting SERP...`);
      await sleep(pollDelayMs);
    }
  } else if (enableSerpHarvest && serpBarrierIds.length > 0 && !signal?.aborted) {
    console.log('[Phase 1A] Barrier Sync fast-bypassed (all SERP keywords completed locally).');
  }

  if (hasExpansionWork && !signal?.aborted) {
    try {
      const expRes = await runStage1ExpansionSlice(sql, {
        expansionKeywordIds: expansionKeywordIdsInput,
        workspaceId: workspaceIdInput,
        folderId: null,
        country: expansionCountry,
        compactMode: compactMatrix,
        intakeBatchId,
        scopedTerms: commaTargets,
        workerIndex,
        workerTotal,
        signal
      });
      if (expRes) {
        console.log(`[Phase 1A-Exp] Worker ${workerIndex + 1}/${workerTotal}: upserted=${expRes.total_upserted} (typeahead=${expRes.typeahead_upserted}, interest=${expRes.interest_upserted}, trends=${expRes.trends_upserted})`);
      }
    } catch (expErr) {
      if (isFatalPgSqlError(expErr)) throw expErr;
      console.warn(`[Phase 1A-Exp] Worker ${workerIndex + 1}/${workerTotal} expansion warning: ${redactSecrets(redactText(expErr?.message || String(expErr), { keywords: commaTargets }))}`);
    }
  }

  if (signal?.aborted) return;
  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

  const phase1bSqlA = sql?.noRetry || sql;
  let myPins = await queryModeAGlobalSerpPins(phase1bSqlA, {
    velocityKeywordIds,
    workspaceIdInput,
    workerIndex,
    workerTotal
  });

  const [
    campaignTrackedPins,
    watchlistPins,
    newbornInboxPins,
    creatorTrackedPins,
    fullSweepBoardPins
  ] = isTargetedCommaRun
    ? [[], [], [], [], []]
    : (velocityKeywordIds.length === 0
      ? [
          preCheckCampaignTracked,
          preCheckWatchlistPins,
          preCheckNewbornInboxPins,
          preCheckCreatorTrackedPins,
          preCheckFullSweepBoardPins
        ]
      : await Promise.all([
          fetchCampaignTrackedPinsForWorker(phase1bSqlA, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
          fetchWatchlistPinsForWorker(phase1bSqlA, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
          fetchNewbornInboxPinsForWorker(phase1bSqlA, workerIndex, workerTotal, { workspaceId: workspaceIdInput }),
          fetchCreatorTrackedPinsForWorker(phase1bSqlA, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
          fetchFullSweepWatchlistBoardPinsForWorker(phase1bSqlA, { workerIndex, workerTotal, workspaceId: workspaceIdInput })
        ]));

  const extraTrackedPins = [
    ...campaignTrackedPins,
    ...watchlistPins,
    ...newbornInboxPins,
    ...creatorTrackedPins,
    ...fullSweepBoardPins
  ];
  if (extraTrackedPins.length > 0) {
    const existingPinMap = new Map(myPins.map((p) => [String(p.pin_id), p]));
    for (const extraPin of extraTrackedPins) {
      if (!extraPin?.pin_id) continue;
      const pid = String(extraPin.pin_id);
      const existing = existingPinMap.get(pid);
      if (existing) {
        if (extraPin.is_campaign_tracked) existing.is_campaign_tracked = true;
        if (extraPin.is_watchlist_pin) existing.is_watchlist_pin = true;
        if (extraPin.is_newborn_inbox_pin) existing.is_newborn_inbox_pin = true;
        if (extraPin.is_creator_tracked_pin) existing.is_creator_tracked_pin = true;
        if (extraPin.is_full_sweep_board_pin) existing.is_full_sweep_board_pin = true;
      } else {
        existingPinMap.set(pid, extraPin);
        myPins.push(extraPin);
      }
    }
  }

  const isPriorityPin = (p) => Boolean(
    p.is_campaign_tracked || p.is_watchlist_pin || p.is_newborn_inbox_pin || p.is_creator_tracked_pin || p.is_full_sweep_board_pin
  );
  myPins.sort((a, b) => {
    const prioA = isPriorityPin(a);
    const prioB = isPriorityPin(b);
    if (prioA !== prioB) return prioA ? -1 : 1;
    if (a.is_displaced !== b.is_displaced) return a.is_displaced ? 1 : -1;
    const rA = Number(a.rank_position) || Number(a.guest_rank_position) || Number(a.last_known_rank) || Number(a.last_known_guest_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.guest_rank_position) || Number(b.last_known_rank) || Number(b.last_known_guest_rank) || 9999;
    if (rA !== rB) return rA - rB;
    return String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const priorityCount = myPins.filter(isPriorityPin).length;
    const perWorkerCap = Math.max(priorityCount, Math.max(1, Math.ceil(maxCatalogInspect / workerTotal)));
    if (myPins.length > perWorkerCap) myPins = myPins.slice(0, perWorkerCap);
  }

  console.log(`[*] Worker #${workerIndex + 1}/${workerTotal} Assigned Unique Slice: ${myPins.length} pins (${myPins.filter((p) => !p.is_displaced).length} active + ${myPins.filter((p) => p.is_displaced).length} vault | newborn=${newbornInboxPins.length} | creator=${creatorTrackedPins.length + fullSweepBoardPins.length})`);
  if (myPins.length === 0) {
    if (phase1aTotalFailureA && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const wsSettings = workspaceIdInput
    ? await getWorkspaceSettings(sql, workspaceIdInput).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[Mode A] Workspace ${workspaceIdInput} settings lookup warning:`, redactSecrets(err?.message || String(err)));
        return null;
      })
    : null;
  const emptyAnnotationRetryEnabled = normalizeEmptyAnnotationRetryEnabled(wsSettings?.empty_annotation_retry_enabled, true);
  const emptyAnnotationRetryDays = normalizeEmptyAnnotationRetryDays(wsSettings?.empty_annotation_retry_days, 7);

  const fleetContext = {
    is_global_fleet: true,
    is_synthetic_context: true,
    all_keyword_ids: velocityKeywordIds,
    workspace_id: workspaceIdInput,
    id: null
  };
  const enrichedList = await inspectPinsConcurrently(myPins, fleetContext, `Global Swarm Slice ${workerIndex + 1}/${workerTotal}`, {
    signal,
    emptyAnnotationRetryEnabled,
    emptyAnnotationRetryDays
  });
  const unifiedDbSynced = await flushToUnifiedPostgres(buildUnifiedSyncList(myPins, enrichedList), fleetContext, signal, { sql, workspaceId: workspaceIdInput });
  console.log(`\n✅ Global Swarm Slice ${workerIndex + 1}/${workerTotal} Complete: Enriched ${enrichedList.length}/${myPins.length} unique pins | Synced ${unifiedDbSynced} chunk(s) to Unified PostgreSQL.`);

  if (stepSummaryPath) {
    try {
      const cachedCount = enrichedList.filter((p) => p.from_hydration_cache).length;
      const fetchedCount = enrichedList.filter((p) => !p.from_hydration_cache).length;
      const deadCount = enrichedList.filter((p) => p.is_deleted).length;
      let md = `### 🌐 Global Swarm Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
      md += `- **SERP Keywords Harvested (Phase 1A)**: **${mySerpKeywordIds.length}**\n`;
      if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
      md += `- **Unique Slice Pins (Phase 1B)**: **${myPins.length}** (Newborn Inbox: **${newbornInboxPins.length}**)\n`;
      md += `- **Cached**: **${cachedCount}** | **Live**: **${fetchedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 ? 'Yes' : 'No'}**\n\n`;
      fs.appendFileSync(stepSummaryPath, md, 'utf8');
    } catch (_) {}
  }

  if ((phase1aTotalFailureA || (myPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
