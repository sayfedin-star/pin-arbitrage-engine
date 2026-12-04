/**
 * scripts/lib/keyword-velocity-modes-bc.mjs
 *
 * Execution Mode C (`folder_pin_partition`) and re-export of Mode B (`pin_partition`)
 * from `./keyword-velocity-mode-b.mjs` (`< 330 LOC`).
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import {
  classifyFatalSerpSqlError,
  stampPhase1ABarrierToken,
  fetchCampaignTrackedPinsForWorker,
  fetchNewbornInboxPinsForWorker,
  runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import { redactFolder, redactText } from './ci-redaction.mjs';

export { runSingleKeywordPartitionMode } from './keyword-velocity-mode-b.mjs';

function mergePriorityPins(allPins, extraPins, flagKey) {
  if (!Array.isArray(extraPins) || extraPins.length === 0) return 0;
  const pinIndexById = new Map(allPins.map((p, idx) => [String(p.pin_id), idx]));
  let addedCount = 0;
  for (const ep of extraPins) {
    if (!ep?.pin_id) continue;
    const pid = String(ep.pin_id);
    const existingIdx = pinIndexById.get(pid);
    if (existingIdx !== undefined) {
      allPins[existingIdx][flagKey] = true;
    } else {
      pinIndexById.set(pid, allPins.length);
      allPins.push({ ...ep, [flagKey]: true });
      addedCount++;
    }
  }
  return addedCount;
}

/**
 * Execution Mode C: Folder Cluster Pin-Slice Sharding
 */
export async function runFolderPinPartitionMode({ sql, signal = null, cfg }) {
  const {
    workerIndex, workerTotal, folderIdInput: fid, workspaceIdInput,
    rawTargetKeyword = '', keywordIdsInput = [], allKeywordIdsInput = [], allSerpKeywordIdsInput = [],
    scopedKeywordsEnv = false,
    crawlScope, cookie, stepSummaryPath, explicitMaxSerpPins, maxCatalogInspect, enableSerpHarvest
  } = cfg;

  if (!fid) {
    console.error('[-] FATAL: FOLDER_ID is required for folder_pin_partition.');
    process.exitCode = 1;
    return;
  }

  const [folderRow] = await sql`
    SELECT
      id, name, description,
      COALESCE(serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
      COALESCE(velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled,
      COALESCE(workspace_id, 1)::int AS workspace_id
    FROM keyword_folders
    WHERE id = ${fid}
    LIMIT 1;
  `;
  if (!folderRow) {
    console.error(`[-] FATAL: Folder ${fid} not found in database.`);
    process.exitCode = 1;
    return;
  }
  if (workspaceIdInput !== null && Number(folderRow.workspace_id || 1) !== Number(workspaceIdInput)) {
    console.error(`[-] FATAL: Folder ${fid} belongs to workspace ${folderRow.workspace_id}, not ${workspaceIdInput}.`);
    process.exitCode = 1;
    return;
  }

  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const targetKeywordsList = (cleanRawTarget && !['all', 'cron', '*'].includes(cleanRawTarget))
    ? Array.from(new Set(cleanRawTarget.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)))
    : [];
  const scopedKeywordIds = scopedKeywordsEnv
    ? Array.from(new Set([...allSerpKeywordIdsInput, ...allKeywordIdsInput, ...keywordIdsInput]))
    : [];
  const isScopedFolderTarget = targetKeywordsList.length > 0 || scopedKeywordIds.length > 0;

  console.log(`[*] Target Folder Identified: ${redactFolder(folderRow.name, { id: folderRow.id })}`);

  const effectiveSerpHarvest = enableSerpHarvest && folderRow.serp_crawl_enabled !== false;
  const folderRunToken = String(
    process.env.CRAWL_RUN_ID ||
    (process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT || '1'}` : null) ||
    `bucket_${Math.floor(Date.now() / 600000)}`
  );

  let phase1aTotalFailureC = false;
  if (effectiveSerpHarvest && keywordIdsInput.length > 0 && !signal?.aborted) {
    console.log(`[Phase 1A] Runner ${workerIndex + 1}/${workerTotal}: Ingesting assigned ${keywordIdsInput.length} keywords in parallel (token: ${folderRunToken})...`);
    let fatalSerpDbErr = null;
    let serpSuccessCount = 0;
    let serpErrorCount = 0;
    const kwSem = new Semaphore(Math.min(4, Math.max(1, keywordIdsInput.length)));
    const modeCCookieCache = new Map();
    await Promise.allSettled(keywordIdsInput.map((kid) => kwSem.run(async () => {
      if (signal?.aborted) return;
      const effectiveToken = crypto.randomUUID();
      try {
        console.log(`  [*] [Phase 1A] Harvesting SERP for Keyword ID ${kid}...`);
        const { crawlRes: res, dynamicMaxTopN, syncRes, syncWarning } = await runPhase1ASerpHarvestForKeyword(sql, kid, {
          cookie,
          explicitMaxSerpPins,
          leaseToken: effectiveToken,
          explicitFolderId: fid,
          explicitWorkspaceId: workspaceIdInput ?? folderRow.workspace_id,
          cookieCache: modeCCookieCache,
          resolveWorkspaceCookie: true
        });
        serpSuccessCount++;
        if (syncWarning) console.warn(`  [!] [Phase 1A] Keyword ID ${kid} Top-N campaign sync warning: ${syncWarning}`);
        const topNSyncMsg = syncRes.campaigns > 0 ? ` | synced ${syncRes.synced} Top-N pin(s) across ${syncRes.campaigns} campaign(s)` : '';
        console.log(`  [+] [Phase 1A] Keyword ID ${kid} SERP harvest complete:`, res?.pins_collected || res?.total_pins_processed || res?.crawled_pins || 'OK', `${dynamicMaxTopN !== null ? `(max_serp_top_n=${dynamicMaxTopN})` : ''}${topNSyncMsg}`.trim());
      } catch (err) {
        serpErrorCount++;
        const isFatalSqlError = classifyFatalSerpSqlError(err);
        console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP error (code=${err?.code || 'N/A'}):`, redactText(err.message, { folders: folderRow?.name ? [folderRow.name] : [] }));
        if (isFatalSqlError && !fatalSerpDbErr) fatalSerpDbErr = err;
      } finally {
        try {
          await stampPhase1ABarrierToken(sql, kid, folderRunToken, effectiveToken);
        } catch (barrierErr) {
          console.warn(`  [!] [Phase 1A] Keyword ID ${kid} barrier token update failed: ${redactText(barrierErr?.message || String(barrierErr))}`);
        }
      }
    })));
    if (fatalSerpDbErr) throw new Error(`[Phase 1A Fatal DB Error] ${fatalSerpDbErr.message}`);
    if (serpErrorCount > 0 && serpSuccessCount === 0) {
      phase1aTotalFailureC = true;
      console.warn(`[Phase 1A Warning] All ${serpErrorCount} assigned keyword SERP harvests failed on runner ${workerIndex + 1}/${workerTotal}.`);
    }
  } else if (!effectiveSerpHarvest) {
    console.log('[Phase 1A] SERP harvest disabled for this folder/run. Skipping directly to Phase 1B.');
  } else {
    console.log('[Phase 1A] No keywords assigned to this runner. Waiting for peers at barrier sync...');
  }

  const mySerpIdSetC = new Set(keywordIdsInput);
  const allSerpCompleteLocallyC = allSerpKeywordIdsInput.length > 0 && allSerpKeywordIdsInput.every((id) => mySerpIdSetC.has(id));
  if (effectiveSerpHarvest && workerTotal > 1 && !allSerpCompleteLocallyC && !signal?.aborted) {
    console.log(`[Phase 1A] Barrier Sync: Waiting for peer runners (token: ${folderRunToken})...`);
    const barrierStart = Date.now();
    const BARRIER_TIMEOUT_MS = 150000;
    const barrierPollSql = sql?.noRetry || sql;
    while (Date.now() - barrierStart < BARRIER_TIMEOUT_MS && !signal?.aborted) {
      let pendingCount = 0;
      const pollDelayMs = (Date.now() - barrierStart) < 10_000 ? 500 : 1000;
      try {
        const [pendingRow] = await withDbRetry(() => (
          targetKeywordsList.length > 0
            ? barrierPollSql`
                SELECT COUNT(*)::int as pending
                FROM keyword_folder_items kfi
                JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
                WHERE kfi.folder_id = ${fid}
                  AND tk.is_active = TRUE
                  AND LOWER(tk.keyword) = ANY(${targetKeywordsList})
                  AND (tk.metadata->>'phase1a_completed_token') IS DISTINCT FROM ${folderRunToken};
              `
            : (scopedKeywordIds.length > 0
              ? barrierPollSql`
                  SELECT COUNT(*)::int as pending
                  FROM keyword_folder_items kfi
                  JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
                  WHERE kfi.folder_id = ${fid}
                    AND tk.is_active = TRUE
                    AND tk.id = ANY(${scopedKeywordIds})
                    AND (tk.metadata->>'phase1a_completed_token') IS DISTINCT FROM ${folderRunToken};
                `
              : barrierPollSql`
                  SELECT COUNT(*)::int as pending
                  FROM keyword_folder_items kfi
                  JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
                  WHERE kfi.folder_id = ${fid}
                    AND tk.is_active = TRUE
                    AND (tk.metadata->>'phase1a_completed_token') IS DISTINCT FROM ${folderRunToken};
                `)
        ), { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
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
  } else if (effectiveSerpHarvest && !signal?.aborted) {
    console.log('[Phase 1A] Barrier Sync fast-bypassed (all folder SERP keywords completed locally).');
  }

  if (signal?.aborted) return;

  if (folderRow.velocity_tracking_enabled === false) {
    console.log(`[Phase 1B] Velocity tracking disabled on folder #${fid} (velocity_tracking_enabled=false). Exiting cleanly.`);
    return;
  }

  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

  const phase1bSql = sql?.noRetry || sql;
  const phase1bRetryOpts = { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true };
  const isOnlyActive = crawlScope === 'active_serp';

  let allPins = await withDbRetry(() => (
    targetKeywordsList.length > 0
      ? phase1bSql`
          WITH folder_ksp AS (
            SELECT ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color, ump.comment_count, ump.share_count, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.created_at_pinterest, ump.creation_method, ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated, ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url, ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
              CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
              CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
            FROM keyword_serp_positions ksp
            JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id
            JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
            JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
            WHERE kfi.folder_id = ${fid} AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
              AND LOWER(tk.keyword) = ANY(${targetKeywordsList})
              AND (${isOnlyActive}::boolean = FALSE OR ksp.is_displaced = FALSE)
              AND ${shardModSql(phase1bSql, 'ksp.pin_id', workerIndex, workerTotal)}
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          ),
          aggregated_positions AS (
            SELECT pin_id, jsonb_agg(jsonb_build_object('keyword_id', keyword_id, 'rank_position', rank_position, 'is_displaced', is_displaced, 'last_known_rank', last_known_rank)) AS folder_positions
            FROM folder_ksp GROUP BY pin_id
          )
          SELECT DISTINCT ON (f.pin_id) f.*, ap.folder_positions
          FROM folder_ksp f JOIN aggregated_positions ap ON ap.pin_id = f.pin_id
          ORDER BY f.pin_id, f.is_displaced ASC, f.rank_position ASC NULLS LAST;
        `
      : (scopedKeywordIds.length > 0
        ? phase1bSql`
            WITH folder_ksp AS (
              SELECT ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color, ump.comment_count, ump.share_count, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.created_at_pinterest, ump.creation_method, ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated, ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url, ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
                CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
                CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
              FROM keyword_serp_positions ksp
              JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id
              JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
              WHERE kfi.folder_id = ${fid} AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
                AND ksp.keyword_id = ANY(${scopedKeywordIds})
                AND (${isOnlyActive}::boolean = FALSE OR ksp.is_displaced = FALSE)
                AND ${shardModSql(phase1bSql, 'ksp.pin_id', workerIndex, workerTotal)}
                AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
            ),
            aggregated_positions AS (
              SELECT pin_id, jsonb_agg(jsonb_build_object('keyword_id', keyword_id, 'rank_position', rank_position, 'is_displaced', is_displaced, 'last_known_rank', last_known_rank)) AS folder_positions
              FROM folder_ksp GROUP BY pin_id
            )
            SELECT DISTINCT ON (f.pin_id) f.*, ap.folder_positions
            FROM folder_ksp f JOIN aggregated_positions ap ON ap.pin_id = f.pin_id
            ORDER BY f.pin_id, f.is_displaced ASC, f.rank_position ASC NULLS LAST;
          `
        : phase1bSql`
            WITH folder_ksp AS (
              SELECT ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color, ump.comment_count, ump.share_count, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.created_at_pinterest, ump.creation_method, ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated, ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url, ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
                CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
                CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
              FROM keyword_serp_positions ksp
              JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id
              JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
              WHERE kfi.folder_id = ${fid} AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
                AND (${isOnlyActive}::boolean = FALSE OR ksp.is_displaced = FALSE)
                AND ${shardModSql(phase1bSql, 'ksp.pin_id', workerIndex, workerTotal)}
                AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
            ),
            aggregated_positions AS (
              SELECT pin_id, jsonb_agg(jsonb_build_object('keyword_id', keyword_id, 'rank_position', rank_position, 'is_displaced', is_displaced, 'last_known_rank', last_known_rank)) AS folder_positions
              FROM folder_ksp GROUP BY pin_id
            )
            SELECT DISTINCT ON (f.pin_id) f.*, ap.folder_positions
            FROM folder_ksp f JOIN aggregated_positions ap ON ap.pin_id = f.pin_id
            ORDER BY f.pin_id, f.is_displaced ASC, f.rank_position ASC NULLS LAST;
          `)
  ), phase1bRetryOpts);

  const [folderTrackedPins, folderNewbornInboxPins] = isScopedFolderTarget
    ? [[], []]
    : await Promise.all([
        withDbRetry(
          () => fetchCampaignTrackedPinsForWorker(phase1bSql, { workerIndex, workerTotal, folderId: fid, workspaceId: workspaceIdInput }),
          phase1bRetryOpts
        ).catch((err) => {
          console.warn(`  [!] [Mode C] fetchCampaignTrackedPinsForWorker warning for folder ${fid}:`, err?.message || err);
          return [];
        }),
        withDbRetry(
          () => fetchNewbornInboxPinsForWorker(phase1bSql, workerIndex, workerTotal, { folderId: fid, workspaceId: workspaceIdInput }),
          phase1bRetryOpts
        ).catch((err) => {
          console.warn(`  [!] [Mode C] fetchNewbornInboxPinsForWorker warning for folder ${fid}:`, err?.message || err);
          return [];
        })
      ]);

  const addedTrackedCount = mergePriorityPins(allPins, folderTrackedPins, 'is_campaign_tracked');
  const addedNewbornCount = mergePriorityPins(allPins, folderNewbornInboxPins, 'is_newborn_inbox_pin');
  if (addedTrackedCount > 0 || addedNewbornCount > 0) {
    console.log(`  [+] [Mode C] Merged ${addedTrackedCount} campaign_tracked_pins + ${addedNewbornCount} workspace_newborn_pins into Folder #${fid} slice.`);
  }

  allPins.sort((a, b) => {
    const prioA = Boolean(a.is_campaign_tracked || a.is_watchlist_pin || a.is_newborn_inbox_pin);
    const prioB = Boolean(b.is_campaign_tracked || b.is_watchlist_pin || b.is_newborn_inbox_pin);
    if (prioA !== prioB) return prioA ? -1 : 1;
    const rA = Number(a.rank_position) || Number(a.last_known_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.last_known_rank) || 9999;
    if (rA !== rB) return rA - rB;
    return String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const priorityCount = allPins.filter((p) => p.is_campaign_tracked || p.is_watchlist_pin || p.is_newborn_inbox_pin).length;
    const perWorkerCap = Math.max(priorityCount, Math.max(1, Math.ceil(maxCatalogInspect / workerTotal)));
    if (allPins.length > perWorkerCap) allPins = allPins.slice(0, perWorkerCap);
  }

  const myPins = allPins;
  console.log(`[*] Total Unique Folder Pins: ${allPins.length} | Worker Slice: ${myPins.length} pins assigned`);
  if (myPins.length === 0) return;

  const folderKeywordIdSet = new Set([...allKeywordIdsInput, ...keywordIdsInput]);
  for (const p of myPins) {
    if (Number.isInteger(Number(p.keyword_id)) && Number(p.keyword_id) > 0) folderKeywordIdSet.add(Number(p.keyword_id));
    if (Array.isArray(p.folder_positions)) {
      for (const fp of p.folder_positions) {
        if (Number.isInteger(Number(fp?.keyword_id)) && Number(fp.keyword_id) > 0) folderKeywordIdSet.add(Number(fp.keyword_id));
      }
    }
  }
  const folderContext = { is_synthetic_context: true, folder_id: fid, keyword: folderRow.name, all_keyword_ids: Array.from(folderKeywordIdSet), id: null };

  const enrichedList = await inspectPinsConcurrently(myPins, folderContext, `Folder Slice ${workerIndex + 1}/${workerTotal}`, { signal });
  const unifiedDbSynced = await flushToUnifiedPostgres(buildUnifiedSyncList(myPins, enrichedList), folderContext, signal, { sql });
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedList.length} pins | Flushed to Unified PostgreSQL.`);

  if (stepSummaryPath) {
    try {
      const cachedCount = enrichedList.filter((p) => p.from_hydration_cache).length;
      const fetchedCount = enrichedList.filter((p) => !p.from_hydration_cache).length;
      const deadCount = enrichedList.filter((p) => p.is_deleted).length;
      let md = `### 📁 Folder Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
      md += `- **Folder**: \`Folder #${fid}\`\n`;
      if (phase1aTotalFailureC) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
      md += `- **Assigned Slice Pins**: **${myPins.length}** | **Cached**: **${cachedCount}** | **Live**: **${fetchedCount}** | **Deferred**: **${myPins.length - enrichedList.length}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 ? 'Yes' : 'No'}**\n\n`;
      fs.appendFileSync(stepSummaryPath, md, 'utf8');
    } catch (_) {}
  }

  if (myPins.length > 0 && enrichedList.length === 0 && !signal?.aborted) process.exitCode = 1;
}
