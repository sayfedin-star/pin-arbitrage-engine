/**
 * scripts/lib/keyword-velocity-mode-a.mjs
 *
 * Execution Mode A (`keyword_sweep`): Global Two-Phase Distributed Pin-Partition Fleet.
 * - Gates active campaign keyword selection via `activeVelocityCampaignFilterSql(sql, 'kf')`.
 * - Unions SERP pins + `campaign_tracked_pins` + `workspace_watchlist` (non-paused) + `workspace_newborn_pins`!
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  shardModSql
} from '../../src/lib/sql-guards.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import {
  classifyFatalSerpSqlError,
  stampPhase1ABarrierToken,
  fetchCampaignTrackedPinsForWorker,
  fetchWatchlistPinsForWorker,
  fetchNewbornInboxPinsForWorker,
  runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import { redactText } from './ci-redaction.mjs';

export async function runGlobalKeywordSweepMode({ sql, signal = null, cfg }) {
  const {
    workerIndex,
    workerTotal,
    hasExplicitKeywordIdsEnv = false,
    hasExplicitAllKeywordIdsEnv = false,
    hasExplicitAllSerpKeywordIdsEnv = false,
    scopedKeywordsEnv = false,
    rawTargetKeyword = '',
    targetKeyword,
    keywordIdInput,
    keywordIdsInput = [],
    serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [],
    allSerpKeywordIdsInput = [],
    velocityKeywordIdsInput = allKeywordIdsInput,
    workspaceIdInput,
    crawlScope,
    cookie,
    stepSummaryPath,
    explicitMaxSerpPins,
    maxCatalogInspect,
    enableSerpHarvest
  } = cfg;

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const isTargetedCommaRun = Boolean(scopedKeywordsEnv || (cleanRawTarget && !['all', 'cron', '*'].includes(cleanRawTarget)));
  const commaTargets = (cleanRawTarget && !['all', 'cron', '*'].includes(cleanRawTarget))
    ? Array.from(new Set(cleanRawTarget.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)))
    : [];

  const queryCampaignScopedKeywordIds = async (filterSqlFn) => {
    const rows = workspaceIdInput !== null
      ? await sql`
          SELECT tk.id
          FROM tracked_keywords tk
          WHERE (
              EXISTS (
                SELECT 1
                FROM keyword_folder_items kfi
                JOIN keyword_folders kf ON kf.id = kfi.folder_id
                WHERE kfi.keyword_id = tk.id
                  AND kfi.is_active = TRUE
                  AND kf.workspace_id = ${workspaceIdInput}
                  AND ${filterSqlFn(sql, 'kf')}
              )
              OR (
                EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceIdInput} AND wk.keyword_id = tk.id AND wk.is_active = TRUE)
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_any
                  JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                  WHERE kfi_any.keyword_id = tk.id AND kf_any.workspace_id = ${workspaceIdInput}
                )
              )
            )
          ORDER BY tk.id ASC;
        `
      : await sql`
          SELECT tk.id
          FROM tracked_keywords tk
          WHERE (
              EXISTS (
                SELECT 1
                FROM keyword_folder_items kfi
                JOIN keyword_folders kf ON kf.id = kfi.folder_id
                WHERE kfi.keyword_id = tk.id
                  AND kfi.is_active = TRUE
                  AND ${filterSqlFn(sql, 'kf')}
              )
              OR EXISTS (
                SELECT 1 FROM workspace_keywords wk
                WHERE wk.keyword_id = tk.id
                  AND wk.is_active = TRUE
                  AND NOT EXISTS (
                    SELECT 1 FROM keyword_folder_items kfi_u
                    JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                    WHERE kfi_u.keyword_id = tk.id AND kf_u.workspace_id = wk.workspace_id
                  )
              )
            )
          ORDER BY tk.id ASC;
        `;
    return (rows || []).map((r) => Number(r.id));
  };

  const queryTargetedKeywordIds = async (filterSqlFn, terms) => {
    const rows = workspaceIdInput !== null
      ? await sql`
          SELECT tk.id
          FROM tracked_keywords tk
          WHERE LOWER(tk.keyword) = ANY(${terms})
            AND (
              EXISTS (
                SELECT 1 FROM keyword_folder_items kfi
                JOIN keyword_folders kf ON kf.id = kfi.folder_id
                WHERE kfi.keyword_id = tk.id
                  AND kfi.is_active = TRUE
                  AND kf.workspace_id = ${workspaceIdInput}
                  AND ${filterSqlFn(sql, 'kf')}
              )
              OR (
                EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${workspaceIdInput} AND wk.keyword_id = tk.id AND wk.is_active = TRUE)
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_folder_items kfi_any
                  JOIN keyword_folders kf_any ON kf_any.id = kfi_any.folder_id
                  WHERE kfi_any.keyword_id = tk.id AND kf_any.workspace_id = ${workspaceIdInput}
                )
              )
            )
          ORDER BY tk.id ASC;
        `
      : await sql`
          SELECT tk.id
          FROM tracked_keywords tk
          WHERE LOWER(tk.keyword) = ANY(${terms})
            AND (
              EXISTS (
                SELECT 1 FROM keyword_folder_items kfi
                JOIN keyword_folders kf ON kf.id = kfi.folder_id
                WHERE kfi.keyword_id = tk.id
                  AND kfi.is_active = TRUE
                  AND ${filterSqlFn(sql, 'kf')}
              )
              OR EXISTS (
                SELECT 1 FROM workspace_keywords wk
                WHERE wk.keyword_id = tk.id
                  AND wk.is_active = TRUE
                  AND NOT EXISTS (
                    SELECT 1 FROM keyword_folder_items kfi_u
                    JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
                    WHERE kfi_u.keyword_id = tk.id AND kf_u.workspace_id = wk.workspace_id
                  )
              )
            )
          ORDER BY tk.id ASC;
        `;
    return (rows || []).map((r) => Number(r.id));
  };

  let velocityKeywordIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : [];
  if (velocityKeywordIds.length === 0 && !hasExplicitAllKeywordIdsEnv) {
    if (isTargetedCommaRun && commaTargets.length > 0) {
      velocityKeywordIds = await queryTargetedKeywordIds(activeVelocityCampaignFilterSql, commaTargets);
    } else if (scopedKeywordsEnv) {
      velocityKeywordIds = [];
    } else if (targetKeyword && workerTotal === 1) {
      velocityKeywordIds = await queryTargetedKeywordIds(activeVelocityCampaignFilterSql, [targetKeyword]);
    } else {
      velocityKeywordIds = await queryCampaignScopedKeywordIds(activeVelocityCampaignFilterSql);
    }
  }

  let allSerpFleetKeywordIds = [];
  if (enableSerpHarvest) {
    if (hasExplicitAllSerpKeywordIdsEnv || (Array.isArray(allSerpKeywordIdsInput) && allSerpKeywordIdsInput.length > 0)) {
      allSerpFleetKeywordIds = allSerpKeywordIdsInput;
    } else if (isTargetedCommaRun && commaTargets.length > 0) {
      allSerpFleetKeywordIds = await queryTargetedKeywordIds(activeSerpCampaignFilterSql, commaTargets);
    } else if (scopedKeywordsEnv) {
      allSerpFleetKeywordIds = serpKeywordIdsInput;
    } else if (targetKeyword && workerTotal === 1 && !hasExplicitKeywordIdsEnv) {
      allSerpFleetKeywordIds = await queryTargetedKeywordIds(activeSerpCampaignFilterSql, [targetKeyword]);
    } else if (!hasExplicitKeywordIdsEnv || ['all', 'cron', '*'].includes(cleanRawTarget)) {
      allSerpFleetKeywordIds = await queryCampaignScopedKeywordIds(activeSerpCampaignFilterSql);
    } else {
      allSerpFleetKeywordIds = serpKeywordIdsInput;
    }
  }

  const mySerpKeywordIds = hasExplicitKeywordIdsEnv
    ? serpKeywordIdsInput
    : (keywordIdInput && workerTotal === 1
      ? allSerpFleetKeywordIds.filter((id) => id === keywordIdInput)
      : allSerpFleetKeywordIds.filter((_, idx) => idx % workerTotal === workerIndex));

  const baseSql = sql?.noRetry || sql;
  const [preCheckCampaignTracked, preCheckWatchlistPins, preCheckNewbornInboxPins] = (!isTargetedCommaRun && velocityKeywordIds.length === 0)
    ? await Promise.all([
        fetchCampaignTrackedPinsForWorker(baseSql, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
        fetchWatchlistPinsForWorker(baseSql, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
        fetchNewbornInboxPinsForWorker(baseSql, workerIndex, workerTotal, { workspaceId: workspaceIdInput })
      ])
    : [[], [], []];

  if (
    velocityKeywordIds.length === 0 &&
    mySerpKeywordIds.length === 0 &&
    preCheckCampaignTracked.length === 0 &&
    preCheckWatchlistPins.length === 0 &&
    preCheckNewbornInboxPins.length === 0
  ) {
    console.log('[!] No active keywords, Campaign tracked pins, Watchlist pins, or Newborn inbox pins in this worker slice. Exiting cleanly.');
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
    console.log(`[Phase 1A] Worker ${workerIndex + 1}/${workerTotal}: Harvesting SERPs for ${mySerpKeywordIds.length} assigned keywords (token: ${fleetRunToken})...`);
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
          serpSuccessCount++;
          if (syncWarning) console.warn(`  [!] [Phase 1A] Keyword ID ${kid} Top-N campaign sync warning: ${syncWarning}`);
          const topNSyncMsg = syncRes.campaigns > 0
            ? ` | synced ${syncRes.synced} Top-N pin(s) across ${syncRes.campaigns} campaign(s)`
            : '';
          console.log(`  [+] [Phase 1A] Keyword ID ${kid} SERP harvest complete (${res?.crawled_pins || 0} pins${dynamicMaxTopN !== null ? `, max_serp_top_n=${dynamicMaxTopN}` : ''}${topNSyncMsg})`);
        } catch (err) {
          serpErrorCount++;
          const isFatalSqlError = classifyFatalSerpSqlError(err);
          console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP error (code=${err?.code || 'N/A'}): ${redactText(err.message, { keywords: commaTargets })}`);
          if (isFatalSqlError && !fatalSerpDbErr) fatalSerpDbErr = err;
        } finally {
          try {
            await stampPhase1ABarrierToken(sql, kid, fleetRunToken, effectiveToken);
          } catch (barrierErr) {
            console.warn(`  [!] [Phase 1A] Keyword ID ${kid} barrier token update failed: ${redactText(barrierErr?.message || String(barrierErr))}`);
          }
        }
      }))
    );
    if (fatalSerpDbErr) throw new Error(`[Phase 1A Fatal DB Error] ${fatalSerpDbErr.message}`);
    if (serpErrorCount > 0 && serpSuccessCount === 0) {
      phase1aTotalFailureA = true;
      console.warn(`[Phase 1A Warning] All ${serpErrorCount} assigned keyword SERP harvests failed on worker ${workerIndex + 1}/${workerTotal}.`);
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
            AND (metadata->>'phase1a_completed_token') IS DISTINCT FROM ${fleetRunToken};
        `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
        pendingCount = Number(pendingRow?.pending || 0);
      } catch (pollErr) {
        console.warn(`  [Phase 1A Sync] Transient barrier poll warning: ${redactText(pollErr?.message || String(pollErr))}`);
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

  if (signal?.aborted) return;
  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

  const phase1bSqlA = sql?.noRetry || sql;
  const phase1bRetryOpts = { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true };
  let myPins = velocityKeywordIds.length > 0
    ? await withDbRetry(() => phase1bSqlA`
        WITH global_ksp AS (
          SELECT
            ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank,
            ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
            ump.comment_count, ump.share_count,
            ump.save_count, ump.repin_count, ump.daily_save_velocity,
            ump.created_at_pinterest, ump.creation_method,
            ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated,
            ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
            ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
            CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
            CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
          FROM keyword_serp_positions ksp
          JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
          WHERE ksp.keyword_id = ANY(${velocityKeywordIds})
            AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
            AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
            AND (${crawlScope === 'active_serp'}::boolean = FALSE OR ksp.is_displaced = FALSE)
            AND ${shardModSql(phase1bSqlA, 'ksp.pin_id', workerIndex, workerTotal)}
            AND (
              ksp.is_displaced = FALSE
              OR COALESCE(ksp.last_known_rank, 999) <= 50
              OR COALESCE(ump.daily_save_velocity, 0) >= 5
              OR ksp.updated_at >= NOW() - INTERVAL '3 days'
              OR MOD(EXTRACT(DOY FROM CURRENT_DATE)::int + ksp.keyword_id, 5) = 0
            )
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
              'is_displaced', is_displaced,
              'last_known_rank', last_known_rank
            )) AS folder_positions
          FROM global_ksp
          GROUP BY pin_id
        )
        SELECT DISTINCT ON (g.pin_id)
          g.pin_id, g.keyword_id, g.rank_position, g.last_known_rank,
          g.creator_username, g.board_name, g.description, g.alt_text, g.dominant_color,
          g.comment_count, g.share_count,
          g.save_count, g.repin_count, g.daily_save_velocity,
          g.created_at_pinterest, g.creation_method,
          g.is_hydrated, g.is_deep_hydrated, g.last_scraped_at, g.visual_annotations, g.image_signature, g.metadata, g.title, g.domain, g.destination_url, g.image_url,
          g.crawled_at, g.updated_at, g.is_displaced,
          g.baseline_day_saves, g.baseline_day_date,
          ap.folder_positions
        FROM global_ksp g
        JOIN aggregated_positions ap ON ap.pin_id = g.pin_id
        ORDER BY g.pin_id, g.is_displaced ASC, g.rank_position ASC NULLS LAST;
      `, phase1bRetryOpts)
    : [];

  const [campaignTrackedPins, watchlistPins, newbornInboxPins] = isTargetedCommaRun
    ? [[], [], []]
    : (velocityKeywordIds.length === 0
      ? [preCheckCampaignTracked, preCheckWatchlistPins, preCheckNewbornInboxPins]
      : await Promise.all([
          fetchCampaignTrackedPinsForWorker(phase1bSqlA, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
          fetchWatchlistPinsForWorker(phase1bSqlA, { workerIndex, workerTotal, workspaceId: workspaceIdInput }),
          fetchNewbornInboxPinsForWorker(phase1bSqlA, workerIndex, workerTotal, { workspaceId: workspaceIdInput })
        ]));

  const extraTrackedPins = [...campaignTrackedPins, ...watchlistPins, ...newbornInboxPins];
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
      } else {
        existingPinMap.set(pid, extraPin);
        myPins.push(extraPin);
      }
    }
  }

  myPins.sort((a, b) => {
    const prioA = Boolean(a.is_campaign_tracked || a.is_watchlist_pin || a.is_newborn_inbox_pin);
    const prioB = Boolean(b.is_campaign_tracked || b.is_watchlist_pin || b.is_newborn_inbox_pin);
    if (prioA !== prioB) return prioA ? -1 : 1;
    if (a.is_displaced !== b.is_displaced) return a.is_displaced ? 1 : -1;
    const rA = Number(a.rank_position) || Number(a.last_known_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.last_known_rank) || 9999;
    if (rA !== rB) return rA - rB;
    return String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const priorityCount = myPins.filter((p) => p.is_campaign_tracked || p.is_watchlist_pin || p.is_newborn_inbox_pin).length;
    const perWorkerCap = Math.max(priorityCount, Math.max(1, Math.ceil(maxCatalogInspect / workerTotal)));
    if (myPins.length > perWorkerCap) myPins = myPins.slice(0, perWorkerCap);
  }

  console.log(`[*] Worker #${workerIndex + 1}/${workerTotal} Assigned Unique Slice: ${myPins.length} pins (${myPins.filter((p) => !p.is_displaced).length} active + ${myPins.filter((p) => p.is_displaced).length} vault | newborn_inbox=${newbornInboxPins.length})`);
  if (myPins.length === 0) return;

  const fleetContext = {
    is_global_fleet: true,
    is_synthetic_context: true,
    all_keyword_ids: velocityKeywordIds,
    id: null
  };
  const enrichedList = await inspectPinsConcurrently(myPins, fleetContext, `Global Swarm Slice ${workerIndex + 1}/${workerTotal}`, { signal });
  const unifiedDbSynced = await flushToUnifiedPostgres(buildUnifiedSyncList(myPins, enrichedList), fleetContext, signal, { sql });
  console.log(`\n✅ Global Swarm Slice ${workerIndex + 1}/${workerTotal} Complete: Enriched ${enrichedList.length}/${myPins.length} unique pins | Synced to Unified PostgreSQL.`);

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

  if (myPins.length > 0 && enrichedList.length === 0 && !signal?.aborted) process.exitCode = 1;
}
