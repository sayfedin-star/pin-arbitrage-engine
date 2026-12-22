/**
 * scripts/lib/keyword-velocity-mode-a.mjs
 *
 * Execution Mode A (`keyword_sweep`): Global Two-Phase Distributed Pin-Partition Fleet.
 * Unions Dual-SERP pins + `campaign_tracked_pins` + `workspace_watchlist` (non-paused)
 * + 100% `workspace_newborn_pins` + `workspace_creator_tracked_pins` + full-sweep board pins.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { sleepAbortable } from '../../src/utils.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  shardModSql,
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  activeScopedKeywordWhereSql
} from '../../src/lib/sql-guards.mjs';
import {
  clampInt,
  isWildcardTarget,
  splitCsv,
  toPositiveIntOrNull
} from './fleet-matrix.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import {
  fetchCampaignTrackedPinsForWorker,
  fetchWatchlistPinsForWorker,
  fetchNewbornInboxPinsForWorker,
  fetchCreatorTrackedPinsForWorker,
  fetchFullSweepWatchlistBoardPinsForWorker,
  runPhase1ASerpBatch,
  runStage1ExpansionSafe,
  inspectAndFlushVelocitySlice
} from './keyword-velocity-pools.mjs';

async function queryModeAKeywordIds(sql, { workspaceIdInput = null, filterSqlFn, terms = [] }) {
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const termsClause = terms.length > 0 ? sql`LOWER(tk.keyword) = ANY(${terms}) AND` : sql``;
  const rows = await sql`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE ${termsClause} ${whereSql}
    ORDER BY tk.id ASC;
  `;
  return (rows || []).map((r) => Number(r.id));
}

async function queryModeACompactSerpSlice(sql, {
  workspaceIdInput = null,
  filterSqlFn = activeSerpCampaignFilterSql,
  terms = [],
  requireTerms = false,
  workerIndex = 0,
  workerTotal = 1
} = {}) {
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = clampInt(workerIndex, 0, 0, safeTotal - 1);
  const whereSql = activeScopedKeywordWhereSql(sql, { workspaceId: workspaceIdInput, filterSqlFn });
  const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  if (requireTerms && cleanTerms.length === 0) return [];
  const termsClause = cleanTerms.length > 0 ? sql`LOWER(tk.keyword) = ANY(${cleanTerms}) AND` : sql``;
  const rows = await sql`
    SELECT tk.id
    FROM tracked_keywords tk
    WHERE ${termsClause} ${whereSql}
      AND ${shardModSql(sql, 'tk.id::text', safeIndex, safeTotal)}
    ORDER BY tk.id ASC;
  `;
  return (rows || []).map((r) => toPositiveIntOrNull(r.id)).filter((n) => n !== null);
}

async function queryModeAGlobalSerpPins(phase1bSqlA, {
  velocityKeywordIds = [],
  workspaceIdInput = null,
  workerIndex = 0,
  workerTotal = 1,
  retryOpts = { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true }
}) {
  if (!Array.isArray(velocityKeywordIds) || velocityKeywordIds.length === 0) return [];
  return await withDbRetry(() => phase1bSqlA`
    WITH scoped_ksp AS MATERIALIZED (
      SELECT
        ksp.pin_id, ksp.keyword_id,
        ksp.rank_position, ksp.last_known_rank,
        ksp.guest_rank_position, ksp.last_known_guest_rank,
        ksp.crawled_at, ksp.updated_at, ksp.is_displaced
      FROM keyword_serp_positions ksp
      WHERE ksp.keyword_id = ANY(${velocityKeywordIds})
        AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        AND ${shardModSql(phase1bSqlA, 'ksp.pin_id', workerIndex, workerTotal)}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
    ),
    best_ksp AS (
      SELECT DISTINCT ON (sk.pin_id)
        sk.pin_id, sk.keyword_id,
        sk.rank_position, sk.last_known_rank,
        sk.guest_rank_position, sk.last_known_guest_rank,
        sk.crawled_at, sk.updated_at, sk.is_displaced
      FROM scoped_ksp sk
      ORDER BY sk.pin_id, sk.is_displaced ASC, LEAST(COALESCE(sk.rank_position, 9999), COALESCE(sk.guest_rank_position, 9999)) ASC
    ),
    aggregated_positions AS (
      SELECT
        sk.pin_id,
        jsonb_agg(jsonb_build_object(
          'keyword_id', sk.keyword_id,
          'rank_position', sk.rank_position,
          'guest_rank_position', sk.guest_rank_position,
          'is_displaced', sk.is_displaced,
          'last_known_rank', sk.last_known_rank,
          'last_known_guest_rank', sk.last_known_guest_rank
        )) AS folder_positions
      FROM scoped_ksp sk
      GROUP BY sk.pin_id
    )
    SELECT
      bk.pin_id, bk.keyword_id, bk.rank_position, bk.last_known_rank, bk.guest_rank_position, bk.last_known_guest_rank,
      ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
      ump.comment_count, ump.share_count,
      ump.save_count, ump.repin_count, ump.daily_save_velocity,
      ump.created_at_pinterest, ump.creation_method,
      ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated,
      ump.last_scraped_at, ump.visual_annotations, ump.image_signature,
      ump.board_id, ump.board_url, ump.is_repin, ump.root_age_verified, ump.root_pin_id, ump.metadata, ump.title,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
      bk.crawled_at, bk.updated_at, bk.is_displaced,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date,
      ap.folder_positions
    FROM best_ksp bk
    JOIN universal_master_pins ump ON ump.pin_id = bk.pin_id
    JOIN aggregated_positions ap ON ap.pin_id = bk.pin_id
    WHERE ${liveMasterPinPredicateSql(phase1bSqlA, 'ump')};
  `, retryOpts);
}

const PHASE1A_SOFT_WALL_CLOCK_MS = 50 * 60 * 1000;
const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
const PRIORITY_FLAGS = [
  'is_campaign_tracked',
  'is_watchlist_pin',
  'is_newborn_inbox_pin',
  'is_creator_tracked_pin',
  'is_full_sweep_board_pin'
];

export async function runGlobalKeywordSweepMode({ sql, signal = null, cfg }) {
  const {
    fleetPhase = 'all',
    workerIndex, workerTotal, compactMatrix = false,
    hasExplicitKeywordIdsEnv = false, hasExplicitAllKeywordIdsEnv = false, hasExplicitAllSerpKeywordIdsEnv = false,
    runExpansion = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    scopedKeywordsEnv = false, scopedKeywordIdsInput = [], targetKeywordIdsInput = [],
    rawTargetKeyword = '', targetKeyword, keywordIdInput,
    keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [], allSerpKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput,
    workspaceIdInput, intakeBatchId = '', cookie, stepSummaryPath, explicitMaxSerpPins,
    maxCatalogInspect, enableSerpHarvest, softWallClockMs = null, manifestKey = ''
  } = cfg;
  const runPhase1A = fleetPhase !== 'phase1b';
  const runPhase1B = fleetPhase !== 'phase1a';

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const fallbackScopedIds = Array.from(new Set(
    [...scopedKeywordIdsInput, ...targetKeywordIdsInput].map(toPositiveIntOrNull).filter((n) => n !== null)
  ));
  const isWildcard = isWildcardTarget(cleanRawTarget);
  const isTargetedCommaRun = Boolean(intakeBatchId || scopedKeywordsEnv || fallbackScopedIds.length > 0 || !isWildcard);
  const commaTargets = isWildcard ? [] : splitCsv(cleanRawTarget, { lower: true, unique: true });

  let velocityKeywordIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : [];
  if (runPhase1B && velocityKeywordIds.length === 0 && !hasExplicitAllKeywordIdsEnv) {
    if (fallbackScopedIds.length > 0) {
      velocityKeywordIds = fallbackScopedIds;
    } else if (isTargetedCommaRun && commaTargets.length > 0) {
      velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: commaTargets });
    } else if (isTargetedCommaRun) {
      velocityKeywordIds = [];
    } else if (targetKeyword && workerTotal === 1) {
      velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql, terms: [targetKeyword] });
    } else {
      velocityKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeVelocityCampaignFilterSql });
    }
  }

  let allSerpFleetKeywordIds = [];
  if (runPhase1A && enableSerpHarvest) {
    if (hasExplicitAllSerpKeywordIdsEnv || (Array.isArray(allSerpKeywordIdsInput) && allSerpKeywordIdsInput.length > 0)) {
      allSerpFleetKeywordIds = allSerpKeywordIdsInput;
    } else if (isTargetedCommaRun && commaTargets.length > 0) {
      allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: commaTargets });
    } else if (isTargetedCommaRun) {
      allSerpFleetKeywordIds = serpKeywordIdsInput.length > 0 ? serpKeywordIdsInput : fallbackScopedIds;
    } else if (targetKeyword && workerTotal === 1 && !hasExplicitKeywordIdsEnv) {
      allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql, terms: [targetKeyword] });
    } else if (!hasExplicitKeywordIdsEnv || (cleanRawTarget && isWildcard)) {
      allSerpFleetKeywordIds = await queryModeAKeywordIds(sql, { workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql });
    } else {
      allSerpFleetKeywordIds = serpKeywordIdsInput;
    }
  }

  const useCompactDbSerpSlice = Boolean(
    runPhase1A && compactMatrix && enableSerpHarvest && !hasExplicitKeywordIdsEnv && serpKeywordIdsInput.length === 0 && (!isTargetedCommaRun || commaTargets.length > 0)
  );
  const mySerpKeywordIds = !runPhase1A
    ? []
    : (hasExplicitKeywordIdsEnv || serpKeywordIdsInput.length > 0
      ? serpKeywordIdsInput
      : (useCompactDbSerpSlice
        ? await queryModeACompactSerpSlice(sql, {
            workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql,
            terms: isTargetedCommaRun ? commaTargets : [], requireTerms: isTargetedCommaRun, workerIndex, workerTotal
          })
        : (keywordIdInput && workerTotal === 1
          ? allSerpFleetKeywordIds.filter((id) => id === keywordIdInput)
          : allSerpFleetKeywordIds.filter((_, idx) => idx % workerTotal === workerIndex))));

  const hasExpansionWork = Boolean(
    runPhase1A && runExpansion && workspaceIdInput && (
      expansionKeywordIdsInput.length > 0
      || (compactMatrix && (!isTargetedCommaRun || Boolean(intakeBatchId) || commaTargets.length > 0))
    )
  );

  const baseSql = sql?.noRetry || sql;
  const fetchStandalonePools = (target) => Promise.all([
    fetchCampaignTrackedPinsForWorker(target, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
    fetchWatchlistPinsForWorker(target, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
    fetchNewbornInboxPinsForWorker(target, workerIndex, workerTotal, { workspaceId: workspaceIdInput }),
    fetchCreatorTrackedPinsForWorker(target, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
    fetchFullSweepWatchlistBoardPinsForWorker(target, { workerIndex, workerTotal, workspaceId: workspaceIdInput })
  ]);

  const preCheckPools = (runPhase1B && !isTargetedCommaRun && velocityKeywordIds.length === 0)
    ? await fetchStandalonePools(baseSql)
    : [[], [], [], [], []];

  if (
    velocityKeywordIds.length === 0 &&
    mySerpKeywordIds.length === 0 &&
    !hasExpansionWork &&
    preCheckPools.every((arr) => arr.length === 0)
  ) {
    console.log('[!] No active keywords, expansions, tracked pins, Watchlist pins, Creator pins, or Newborn inbox pins in this worker slice. Exiting cleanly.');
    return;
  }

  let phase1aTotalFailureA = false;
  let phase1aSoftWallClockHit = false;
  let phase1aSuccessCount = 0;
  const rawPhase1aWall = cfg.phase1aSoftWallClockMs
    ?? process.env.PHASE1A_SOFT_WALL_CLOCK_MS
    ?? (fleetPhase === 'phase1a' ? process.env.SOFT_WALL_CLOCK_MS : undefined);
  const phase1aSoftWallMs = rawPhase1aWall !== undefined && rawPhase1aWall !== null && String(rawPhase1aWall).trim() !== ''
    ? clampInt(rawPhase1aWall, PHASE1A_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000)
    : PHASE1A_SOFT_WALL_CLOCK_MS;

  if (runPhase1A && enableSerpHarvest && mySerpKeywordIds.length > 0 && !signal?.aborted) {
    if (workerTotal > 1 && workerIndex > 0 && !isTestEnv()) {
      await sleepAbortable(Math.min(15000, workerIndex * 750), signal);
    }
    if (!signal?.aborted) {
      console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Harvesting Dual-SERP for ${mySerpKeywordIds.length} assigned keywords (soft wall-clock=${Math.round(phase1aSoftWallMs / 60000)}m)...`);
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
        const batchRes = await runPhase1ASerpBatch(sql, mySerpKeywordIds, {
          concurrency: 2, cookie, explicitMaxSerpPins,
          explicitWorkspaceId: workspaceIdInput, redactCtx: { keywords: commaTargets }, signal: phase1aCtrl.signal
        });
        phase1aSuccessCount = Number(batchRes?.serpSuccessCount || 0);
        if (batchRes.allFailed && !phase1aSoftWallClockHit) {
          phase1aTotalFailureA = true;
          console.error(`[Phase 1A Error] All ${batchRes.serpErrorCount} assigned keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
        }
      } finally {
        if (phase1aTimer) clearTimeout(phase1aTimer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
      }
    }
  } else if (runPhase1A && !enableSerpHarvest) {
    console.log('[Phase 1A] SERP harvest disabled via ENABLE_SERP_HARVEST=false.');
  }

  if (hasExpansionWork && !signal?.aborted && !phase1aSoftWallClockHit) {
    await runStage1ExpansionSafe(sql, {
      runnerLabel: `Worker ${workerIndex + 1}/${workerTotal}`,
      redactCtx: { keywords: commaTargets },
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
  }

  if (!runPhase1B) {
    if (stepSummaryPath) {
      let md = `### 🌐 Phase 1A SERP Slice ${workerIndex + 1}/${workerTotal}\n\n`;
      md += `- **SERP Keywords Harvested**: **${mySerpKeywordIds.length}**\n`;
      if (phase1aSoftWallClockHit) {
        md += `- **Phase 1A Soft Wall-Clock**: ⏱️ Cleanly exited at ${Math.round(phase1aSoftWallMs / 60000)}m budget (**${phase1aSuccessCount}/${mySerpKeywordIds.length}** completed)\n`;
      }
      if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
      appendStepSummary(`${md}\n`, stepSummaryPath);
    }
    if (phase1aTotalFailureA && !signal?.aborted && !phase1aSoftWallClockHit) process.exitCode = 1;
    return;
  }

  if (signal?.aborted) return;
  if (workerTotal > 1 && workerIndex > 0 && !isTestEnv()) {
    await sleepAbortable(Math.min(15000, workerIndex * 750), signal);
  }

  const phase1bSqlA = sql?.noRetry || sql;
  let myPins = await queryModeAGlobalSerpPins(phase1bSqlA, {
    velocityKeywordIds, workspaceIdInput, workerIndex, workerTotal
  });

  const [campaignTrackedPins, watchlistPins, newbornInboxPins, creatorTrackedPins, fullSweepBoardPins] = isTargetedCommaRun
    ? [[], [], [], [], []]
    : (velocityKeywordIds.length === 0 ? preCheckPools : await fetchStandalonePools(phase1bSqlA));

  const extraTrackedPins = [...campaignTrackedPins, ...watchlistPins, ...newbornInboxPins, ...creatorTrackedPins, ...fullSweepBoardPins];
  if (extraTrackedPins.length > 0) {
    const existingPinMap = new Map(myPins.map((p) => [String(p.pin_id), p]));
    for (const extraPin of extraTrackedPins) {
      if (!extraPin?.pin_id) continue;
      const pid = String(extraPin.pin_id);
      const existing = existingPinMap.get(pid);
      if (existing) {
        for (const f of PRIORITY_FLAGS) if (extraPin[f]) existing[f] = true;
      } else {
        existingPinMap.set(pid, extraPin);
        myPins.push(extraPin);
      }
    }
  }

  const isPriorityPin = (p) => PRIORITY_FLAGS.some((f) => Boolean(p[f]));
  myPins.sort((a, b) => {
    const prioA = isPriorityPin(a);
    const prioB = isPriorityPin(b);
    if (prioA !== prioB) return prioA ? -1 : 1;
    if (a.is_displaced !== b.is_displaced) return a.is_displaced ? 1 : -1;
    const rA = Number(a.rank_position) || Number(a.guest_rank_position) || Number(a.last_known_rank) || Number(a.last_known_guest_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.guest_rank_position) || Number(b.last_known_rank) || Number(b.last_known_guest_rank) || 9999;
    return rA !== rB ? rA - rB : String(a.pin_id).localeCompare(String(b.pin_id));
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

  const fleetContext = {
    is_global_fleet: true, is_synthetic_context: true,
    all_keyword_ids: velocityKeywordIds, workspace_id: workspaceIdInput, id: null
  };
  const { enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount, skippedSameDayCount, transientDeferredCount = 0, softWallClockHit, remainingCount } = await inspectAndFlushVelocitySlice({
    sql, pins: myPins, context: fleetContext,
    sliceLabel: `Global Swarm Slice ${workerIndex + 1}/${workerTotal}`,
    workspaceId: workspaceIdInput, logPrefix: '[Mode A]', signal, softWallClockMs,
    manifestKey, workerIndex
  });
  console.log(`\n✅ Global Swarm Slice ${workerIndex + 1}/${workerTotal} Complete: Enriched ${enrichedList.length}/${myPins.length} unique pins (same-day skipped: ${skippedSameDayCount}) | Synced ${unifiedDbSynced} chunk(s) to Unified PostgreSQL${softWallClockHit ? ` [soft-wall-clock: ${remainingCount} deferred]` : ''}${transientDeferredCount > 0 ? ` [pidgets-deferred: ${transientDeferredCount}]` : ''}.`);

  if (stepSummaryPath) {
    const phase1bBudgetMin = Math.round((Number(softWallClockMs ?? process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS) || 4800000) / 60000);
    let md = `### 🌐 Global Swarm Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    if (runPhase1A) md += `- **SERP Keywords Harvested (Phase 1A)**: **${mySerpKeywordIds.length}**\n`;
    if (phase1aSoftWallClockHit) md += `- **Phase 1A Soft Wall-Clock**: ⏱️ Cleanly exited at ${Math.round(phase1aSoftWallMs / 60000)}m budget\n`;
    if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
    if (softWallClockHit) md += `- **Phase 1B Soft Wall-Clock**: ⏱️ Cleanly exited at ${phase1bBudgetMin}m budget (**${remainingCount}** pins deferred to bounded resume)\n`;
    if (transientDeferredCount > 0) md += `- **Phase 1B Transient Deferrals**: ⚠️ **${transientDeferredCount}** Pidgets pin(s) deferred to bounded resume\n`;
    md += `- **Unique Slice Pins (Phase 1B)**: **${myPins.length}** (Newborn Inbox: **${newbornInboxPins.length}**)\n`;
    md += `- **Cached**: **${cachedCount}** (Same-Day UTC Skip: **${skippedSameDayCount}**) | **Live**: **${fetchedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 || skippedSameDayCount > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if ((phase1aTotalFailureA || (!softWallClockHit && myPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
