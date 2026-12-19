/**
 * scripts/lib/keyword-velocity-mode-a.mjs
 *
 * Execution Mode A (`keyword_sweep`): Global Two-Phase Distributed Pin-Partition Fleet.
 * Unions Dual-SERP pins + `campaign_tracked_pins` + `workspace_watchlist` (non-paused)
 * + 100% `workspace_newborn_pins` + `workspace_creator_tracked_pins` + full-sweep board pins.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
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
  resolveFleetRunToken,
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
  computePhase1ABarrierTimeoutMs,
  pollPhase1ABarrier,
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
    WITH ordered_kw AS (
      SELECT tk.id, (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
      FROM tracked_keywords tk
      WHERE ${termsClause} ${whereSql}
    )
    SELECT id FROM ordered_kw WHERE (row_idx % ${safeTotal}) = ${safeIndex} ORDER BY id ASC;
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
    WITH global_ksp AS (
      SELECT
        ksp.pin_id, ksp.keyword_id,
        ksp.rank_position, ksp.last_known_rank,
        ksp.guest_rank_position, ksp.last_known_guest_rank,
        ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
        ump.comment_count, ump.share_count,
        ump.save_count, ump.repin_count, ump.daily_save_velocity,
        ump.created_at_pinterest, ump.creation_method,
        ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated,
        ump.last_scraped_at, ump.visual_annotations, ump.image_signature,
        ump.board_id, ump.board_url, ump.is_repin, ump.root_age_verified, ump.root_pin_id, ump.metadata, ump.title,
        COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
        ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.keyword_id = ANY(${velocityKeywordIds})
        AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        AND ${liveMasterPinPredicateSql(phase1bSqlA, 'ump')}
        AND ${shardModSql(phase1bSqlA, 'ksp.pin_id', workerIndex, workerTotal)}
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ksp.workspace_id
            AND kip.keyword_id = ksp.keyword_id
            AND kip.pin_id = ksp.pin_id
        )
    ),
    aggregated_positions AS (
      SELECT
        pin_id,
        jsonb_agg(jsonb_build_object(
          'keyword_id', keyword_id,
          'rank_position', rank_position,
          'guest_rank_position', guest_rank_position,
          'is_displaced', is_displaced,
          'last_known_rank', last_known_rank,
          'last_known_guest_rank', last_known_guest_rank
        )) AS folder_positions
      FROM global_ksp
      GROUP BY pin_id
    )
    SELECT DISTINCT ON (g.pin_id)
      g.pin_id, g.keyword_id, g.rank_position, g.last_known_rank, g.guest_rank_position, g.last_known_guest_rank,
      g.creator_username, g.board_name, g.description, g.alt_text, g.dominant_color,
      g.comment_count, g.share_count,
      g.save_count, g.repin_count, g.daily_save_velocity,
      g.created_at_pinterest, g.creation_method,
      g.is_hydrated, g.is_deep_hydrated, g.last_scraped_at, g.visual_annotations, g.image_signature,
      g.board_id, g.board_url, g.is_repin, g.root_age_verified, g.root_pin_id, g.metadata, g.title, g.domain, g.destination_url, g.image_url,
      g.crawled_at, g.updated_at, g.is_displaced,
      g.baseline_day_saves, g.baseline_day_date,
      ap.folder_positions
    FROM global_ksp g
    JOIN aggregated_positions ap ON ap.pin_id = g.pin_id
    ORDER BY g.pin_id, g.is_displaced ASC, LEAST(COALESCE(g.rank_position, 9999), COALESCE(g.guest_rank_position, 9999)) ASC;
  `, retryOpts);
}

const PRIORITY_FLAGS = [
  'is_campaign_tracked',
  'is_watchlist_pin',
  'is_newborn_inbox_pin',
  'is_creator_tracked_pin',
  'is_full_sweep_board_pin'
];

export async function runGlobalKeywordSweepMode({ sql, signal = null, cfg }) {
  const {
    workerIndex, workerTotal, compactMatrix = false,
    hasExplicitKeywordIdsEnv = false, hasExplicitAllKeywordIdsEnv = false, hasExplicitAllSerpKeywordIdsEnv = false,
    runExpansion = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    scopedKeywordsEnv = false, scopedKeywordIdsInput = [], targetKeywordIdsInput = [],
    rawTargetKeyword = '', targetKeyword, keywordIdInput,
    keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [], allSerpKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput,
    workspaceIdInput, intakeBatchId = '', cookie, stepSummaryPath, explicitMaxSerpPins,
    maxCatalogInspect, enableSerpHarvest
  } = cfg;

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const fallbackScopedIds = Array.from(new Set(
    [...scopedKeywordIdsInput, ...targetKeywordIdsInput].map(toPositiveIntOrNull).filter((n) => n !== null)
  ));
  const isWildcard = isWildcardTarget(cleanRawTarget);
  const isTargetedCommaRun = Boolean(intakeBatchId || scopedKeywordsEnv || fallbackScopedIds.length > 0 || !isWildcard);
  const commaTargets = isWildcard ? [] : splitCsv(cleanRawTarget, { lower: true, unique: true });

  let velocityKeywordIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : [];
  if (velocityKeywordIds.length === 0 && !hasExplicitAllKeywordIdsEnv) {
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
  if (enableSerpHarvest) {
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
    compactMatrix && enableSerpHarvest && !hasExplicitKeywordIdsEnv && serpKeywordIdsInput.length === 0 && (!isTargetedCommaRun || commaTargets.length > 0)
  );
  const mySerpKeywordIds = hasExplicitKeywordIdsEnv || serpKeywordIdsInput.length > 0
    ? serpKeywordIdsInput
    : (useCompactDbSerpSlice
      ? await queryModeACompactSerpSlice(sql, {
          workspaceIdInput, filterSqlFn: activeSerpCampaignFilterSql,
          terms: isTargetedCommaRun ? commaTargets : [], requireTerms: isTargetedCommaRun, workerIndex, workerTotal
        })
      : (keywordIdInput && workerTotal === 1
        ? allSerpFleetKeywordIds.filter((id) => id === keywordIdInput)
        : allSerpFleetKeywordIds.filter((_, idx) => idx % workerTotal === workerIndex)));

  const hasExpansionWork = Boolean(
    runExpansion && workspaceIdInput && (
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

  const preCheckPools = (!isTargetedCommaRun && velocityKeywordIds.length === 0)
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

  if (workerTotal > 1 && !process.env.CRAWL_RUN_ID && !process.env.GITHUB_RUN_ID) {
    console.warn('[Phase 1A] Multi-worker mode without CRAWL_RUN_ID or GITHUB_RUN_ID; falling back to 10-minute bucket token.');
  }
  const fleetRunToken = resolveFleetRunToken(process.env);

  let phase1aTotalFailureA = false;
  if (enableSerpHarvest && mySerpKeywordIds.length > 0 && !signal?.aborted) {
    console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Harvesting Dual-SERP for ${mySerpKeywordIds.length} assigned keywords (token: ${fleetRunToken})...`);
    const batchRes = await runPhase1ASerpBatch(sql, mySerpKeywordIds, {
      concurrency: 2, runToken: fleetRunToken, cookie, explicitMaxSerpPins,
      explicitWorkspaceId: workspaceIdInput, redactCtx: { keywords: commaTargets }, signal
    });
    if (batchRes.allFailed) {
      phase1aTotalFailureA = true;
      console.error(`[Phase 1A Error] All ${batchRes.serpErrorCount} assigned keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
    }
  } else if (!enableSerpHarvest) {
    console.log('[Phase 1A] SERP harvest disabled via ENABLE_SERP_HARVEST=false. Proceeding directly to Phase 1B.');
  }

  const serpBarrierIds = allSerpFleetKeywordIds.length > 0 ? allSerpFleetKeywordIds : mySerpKeywordIds;
  const mySerpIdSet = new Set(mySerpKeywordIds);
  const hasPeerSerpWork = serpBarrierIds.some((id) => !mySerpIdSet.has(id));
  let phase1aBarrierTimedOutA = false;
  if (enableSerpHarvest && workerTotal > 1 && hasPeerSerpWork && !signal?.aborted) {
    const barrierTimeoutMs = computePhase1ABarrierTimeoutMs(serpBarrierIds.length);
    console.log(`[Phase 1A] Barrier Sync: Waiting for peer workers across ${serpBarrierIds.length} SERP keyword(s) (token: ${fleetRunToken}, timeout: ${Math.round(barrierTimeoutMs / 1000)}s)...`);
    const barrierPollSql = sql?.noRetry || sql;
    const barrierCleared = await pollPhase1ABarrier({
      signal,
      totalKeywords: serpBarrierIds.length,
      timeoutMs: barrierTimeoutMs,
      checkPending: async () => {
        const [row] = await withDbRetry(() => barrierPollSql`
          SELECT COUNT(*)::int AS pending
          FROM tracked_keywords
          WHERE id = ANY(${serpBarrierIds})
            AND COALESCE(
              metadata->'phase1a_runs'->${fleetRunToken}->>'completed_at',
              CASE WHEN metadata->>'phase1a_completed_token' = ${fleetRunToken} THEN ${fleetRunToken} ELSE NULL END
            ) IS NULL;
        `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
        return Number(row?.pending || 0);
      }
    });
    if (!barrierCleared && !signal?.aborted) {
      phase1aBarrierTimedOutA = true;
      console.warn(`[Phase 1A] Mode A worker ${workerIndex + 1}/${workerTotal} proceeding into Phase 1B after barrier timeout across ${serpBarrierIds.length} SERP keyword(s) (token: ${fleetRunToken}).`);
    }
  } else if (enableSerpHarvest && serpBarrierIds.length > 0 && !signal?.aborted) {
    console.log('[Phase 1A] Barrier Sync fast-bypassed (all SERP keywords completed locally).');
  }

  if (hasExpansionWork && !signal?.aborted) {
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

  if (signal?.aborted) return;
  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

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
  const { enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount } = await inspectAndFlushVelocitySlice({
    sql, pins: myPins, context: fleetContext,
    sliceLabel: `Global Swarm Slice ${workerIndex + 1}/${workerTotal}`,
    workspaceId: workspaceIdInput, logPrefix: '[Mode A]', signal
  });
  console.log(`\n✅ Global Swarm Slice ${workerIndex + 1}/${workerTotal} Complete: Enriched ${enrichedList.length}/${myPins.length} unique pins | Synced ${unifiedDbSynced} chunk(s) to Unified PostgreSQL.`);

  if (stepSummaryPath) {
    let md = `### 🌐 Global Swarm Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    md += `- **SERP Keywords Harvested (Phase 1A)**: **${mySerpKeywordIds.length}**\n`;
    if (phase1aTotalFailureA) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
    if (phase1aBarrierTimedOutA) md += '- **Phase 1A Barrier**: ⚠️ Timed out waiting for peer workers; Phase 1B proceeded with available SERP pins\n';
    md += `- **Unique Slice Pins (Phase 1B)**: **${myPins.length}** (Newborn Inbox: **${newbornInboxPins.length}**)\n`;
    md += `- **Cached**: **${cachedCount}** | **Live**: **${fetchedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if ((phase1aTotalFailureA || (myPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
