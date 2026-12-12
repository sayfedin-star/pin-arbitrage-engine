/**
 * scripts/lib/keyword-velocity-modes-bc.mjs
 *
 * Execution Mode C (`folder_pin_partition`) and re-export of Mode B (`pin_partition`)
 * from `./keyword-velocity-mode-b.mjs` (`< 330 LOC`).
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { Semaphore } from '../../src/utils.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import { runStage1ExpansionSlice } from './keyword-fleet-expansion.mjs';
import { queryModeCCompactFolderSerpSlice } from './keyword-velocity-mode-a-queries.mjs';
import {
  classifyFatalSerpSqlError,
  stampPhase1ABarrierToken,
  fetchCampaignTrackedPinsForWorker,
  fetchNewbornInboxPinsForWorker,
  runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactFolder, redactText } from '../../src/lib/ci-redaction.mjs';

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
    compactMatrix = false, intakeBatchId = '',
    rawTargetKeyword = '', keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput, allSerpKeywordIdsInput = [],
    scopedKeywordIdsInput = [], targetKeywordIdsInput = [],
    runExpansion = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    scopedKeywordsEnv = false,
    cookie, stepSummaryPath, explicitMaxSerpPins, maxCatalogInspect, enableSerpHarvest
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
      workspace_id::int AS workspace_id
    FROM keyword_folders
    WHERE id = ${fid}
    LIMIT 1;
  `;
  if (!folderRow) {
    console.error(`[-] FATAL: Folder ${fid} not found in database.`);
    process.exitCode = 1;
    return;
  }
  if (workspaceIdInput !== null && Number(folderRow.workspace_id) !== Number(workspaceIdInput)) {
    console.error(`[-] FATAL: Folder ${fid} belongs to workspace ${folderRow.workspace_id}, not ${workspaceIdInput}.`);
    process.exitCode = 1;
    return;
  }

  const effectiveFolderWid = workspaceIdInput ?? folderRow.workspace_id;
  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const targetKeywordsList = (cleanRawTarget && !['all', 'cron', '*'].includes(cleanRawTarget))
    ? Array.from(new Set(cleanRawTarget.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)))
    : [];
  const effectiveMySerpInput = serpKeywordIdsInput.length > 0 ? serpKeywordIdsInput : keywordIdsInput;
  const effectiveVelocityIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : allKeywordIdsInput;
  const fallbackScopedIds = [...scopedKeywordIdsInput, ...targetKeywordIdsInput]
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  const scopedKeywordIds = (scopedKeywordsEnv || fallbackScopedIds.length > 0)
    ? Array.from(new Set([...fallbackScopedIds, ...allSerpKeywordIdsInput, ...effectiveVelocityIds, ...effectiveMySerpInput]))
    : [];
  const isScopedFolderTarget = Boolean(
    scopedKeywordsEnv || targetKeywordsList.length > 0 || scopedKeywordIds.length > 0 || intakeBatchId
  );

  console.log(`[*] Target Folder Identified: ${redactFolder(folderRow.name, { id: folderRow.id })}`);

  const effectiveSerpHarvest = enableSerpHarvest && folderRow.serp_crawl_enabled !== false;
  const mySerpKeywordIds = effectiveMySerpInput.length > 0
    ? effectiveMySerpInput
    : (compactMatrix && effectiveSerpHarvest && !intakeBatchId && (!scopedKeywordsEnv || targetKeywordsList.length > 0)
      ? await queryModeCCompactFolderSerpSlice(sql, {
          folderId: fid,
          workspaceId: effectiveFolderWid,
          terms: targetKeywordsList,
          workerIndex,
          workerTotal
        })
      : (effectiveSerpHarvest && allSerpKeywordIdsInput.length > 0
        ? allSerpKeywordIdsInput.filter((_, idx) => idx % workerTotal === workerIndex)
        : []));
  const folderRunToken = String(
    process.env.CRAWL_RUN_ID ||
    (process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT || '1'}` : null) ||
    `bucket_${Math.floor(Date.now() / 600000)}`
  );

  let phase1aTotalFailureC = false;
  if (effectiveSerpHarvest && mySerpKeywordIds.length > 0 && !signal?.aborted) {
    console.log(`[Phase 1A] Runner ${workerIndex + 1}/${workerTotal}: Ingesting assigned ${mySerpKeywordIds.length} keywords in parallel (token: ${folderRunToken})...`);
    let fatalSerpDbErr = null;
    let serpSuccessCount = 0;
    let serpErrorCount = 0;
    const kwSem = new Semaphore(Math.min(4, Math.max(1, mySerpKeywordIds.length)));
    const modeCCookieCache = new Map();
    await Promise.allSettled(mySerpKeywordIds.map((kid) => kwSem.run(async () => {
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
        if (res && res.success === false && !res.in_progress) {
          serpErrorCount++;
          console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP FAILED/SOFT_BLOCKED (reason=${res.reason || 'zero_organic_results'}, e1_tokens=${res.e1_token_count || 0}, promoted=${res.promoted_count || 0})`);
          return;
        }
        serpSuccessCount++;
        if (syncWarning) console.warn(`  [!] [Phase 1A] Keyword ID ${kid} Top-N campaign sync warning: ${syncWarning}`);
        const topNSyncMsg = syncRes.campaigns > 0 ? ` | synced ${syncRes.synced} Top-N pin(s) across ${syncRes.campaigns} campaign(s)` : '';
        const authCount = Number(res?.crawled_pins || 0);
        const guestCount = Number(res?.guest_pins_count || 0) + Number(res?.unresolved_guest_count || 0);
        console.log(`  [+] [Phase 1A] Keyword ID ${kid} Dual-SERP complete: auth=${authCount}, guest=${guestCount}, promoted=${res?.promoted_count || 0} ${dynamicMaxTopN !== null ? `(max_serp_top_n=${dynamicMaxTopN})` : ''}${topNSyncMsg}`.trim());
      } catch (err) {
        serpErrorCount++;
        const isFatalSqlError = classifyFatalSerpSqlError(err);
        console.error(`  [!] [Phase 1A] Keyword ID ${kid} SERP error (code=${err?.code || 'N/A'}):`, redactSecrets(redactText(err?.message || String(err), { folders: folderRow?.name ? [folderRow.name] : [] })));
        if (isFatalSqlError && !fatalSerpDbErr) fatalSerpDbErr = err;
      } finally {
        try {
          await stampPhase1ABarrierToken(sql, kid, folderRunToken, effectiveToken);
        } catch (barrierErr) {
          console.warn(`  [!] [Phase 1A] Keyword ID ${kid} barrier token update failed: ${redactSecrets(redactText(barrierErr?.message || String(barrierErr)))}`);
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

  const mySerpIdSetC = new Set(mySerpKeywordIds);
  const serpBarrierIdsC = allSerpKeywordIdsInput.length > 0 ? allSerpKeywordIdsInput : scopedKeywordIds;
  const allSerpCompleteLocallyC = (serpBarrierIdsC.length > 0 && serpBarrierIdsC.every((id) => mySerpIdSetC.has(id)))
    || (scopedKeywordsEnv && targetKeywordsList.length === 0 && serpBarrierIdsC.length === 0);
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
                  AND kfi.is_active = TRUE
                  AND LOWER(tk.keyword) = ANY(${targetKeywordsList})
                  AND COALESCE(
                    tk.metadata->'phase1a_runs'->${folderRunToken}->>'completed_at',
                    CASE WHEN tk.metadata->>'phase1a_completed_token' = ${folderRunToken} THEN ${folderRunToken} ELSE NULL END
                  ) IS NULL;
              `
            : (serpBarrierIdsC.length > 0
              ? barrierPollSql`
                  SELECT COUNT(*)::int as pending
                  FROM keyword_folder_items kfi
                  JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
                  WHERE kfi.folder_id = ${fid}
                    AND kfi.is_active = TRUE
                    AND tk.id = ANY(${serpBarrierIdsC})
                    AND COALESCE(
                      tk.metadata->'phase1a_runs'->${folderRunToken}->>'completed_at',
                      CASE WHEN tk.metadata->>'phase1a_completed_token' = ${folderRunToken} THEN ${folderRunToken} ELSE NULL END
                    ) IS NULL;
                `
              : barrierPollSql`
                  SELECT COUNT(*)::int as pending
                  FROM keyword_folder_items kfi
                  JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
                  WHERE kfi.folder_id = ${fid}
                    AND kfi.is_active = TRUE
                    AND COALESCE(
                      tk.metadata->'phase1a_runs'->${folderRunToken}->>'completed_at',
                      CASE WHEN tk.metadata->>'phase1a_completed_token' = ${folderRunToken} THEN ${folderRunToken} ELSE NULL END
                    ) IS NULL;
                `)
        ), { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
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
  } else if (effectiveSerpHarvest && !signal?.aborted) {
    console.log('[Phase 1A] Barrier Sync fast-bypassed (all folder SERP keywords completed locally).');
  }

  const hasExpansionWork = Boolean(
    runExpansion && effectiveFolderWid && (
      expansionKeywordIdsInput.length > 0
      || (compactMatrix && (!scopedKeywordsEnv || Boolean(intakeBatchId) || targetKeywordsList.length > 0))
    )
  );
  if (hasExpansionWork && !signal?.aborted) {
    try {
      const expRes = await runStage1ExpansionSlice(sql, {
        expansionKeywordIds: expansionKeywordIdsInput,
        workspaceId: effectiveFolderWid,
        folderId: fid,
        country: expansionCountry,
        compactMode: compactMatrix,
        intakeBatchId,
        scopedTerms: targetKeywordsList,
        workerIndex,
        workerTotal,
        signal
      });
      if (expRes) {
        console.log(`[Phase 1A-Exp] Runner ${workerIndex + 1}/${workerTotal}: upserted=${expRes.total_upserted} (typeahead=${expRes.typeahead_upserted}, interest=${expRes.interest_upserted}, trends=${expRes.trends_upserted})`);
      }
    } catch (expErr) {
      if (isFatalPgSqlError(expErr)) throw expErr;
      console.warn(`[Phase 1A-Exp] Runner ${workerIndex + 1}/${workerTotal} expansion warning: ${redactSecrets(redactText(expErr?.message || String(expErr), { folders: folderRow?.name ? [folderRow.name] : [] }))}`);
    }
  }

  if (signal?.aborted) return;

  if (folderRow.velocity_tracking_enabled === false) {
    console.log(`[Phase 1B] Velocity tracking disabled on folder #${fid} (velocity_tracking_enabled=false). Exiting cleanly.`);
    return;
  }
  const phase1bScopedIds = effectiveVelocityIds.length > 0 ? effectiveVelocityIds : scopedKeywordIds;
  if ((Boolean(intakeBatchId) || scopedKeywordsEnv) && targetKeywordsList.length === 0 && phase1bScopedIds.length === 0) {
    console.log(`[Phase 1B] Scoped folder run on folder #${fid} has 0 velocity targets. Exiting cleanly.`);
    return;
  }

  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

  const phase1bSql = sql?.noRetry || sql;
  const phase1bRetryOpts = { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true };

  let allPins = await withDbRetry(() => phase1bSql`
    WITH folder_ksp AS (
      SELECT ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ksp.guest_rank_position, ksp.last_known_guest_rank, ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color, ump.comment_count, ump.share_count, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.created_at_pinterest, ump.creation_method, ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated, ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url, ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi
        ON kfi.workspace_id = ksp.workspace_id
       AND kfi.keyword_id = ksp.keyword_id
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${folderRow.workspace_id}
        AND kfi.is_active = TRUE
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        AND ${liveMasterPinPredicateSql(phase1bSql, 'ump', { hasVelocityColumn: true })}
        AND (${targetKeywordsList.length === 0}::boolean OR LOWER(tk.keyword) = ANY(${targetKeywordsList}))
        AND (${targetKeywordsList.length > 0 || phase1bScopedIds.length === 0}::boolean OR ksp.keyword_id = ANY(${phase1bScopedIds}))
        AND ${shardModSql(phase1bSql, 'ksp.pin_id', workerIndex, workerTotal)}
        AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = kfi.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
    ),
    aggregated_positions AS (
      SELECT pin_id, jsonb_agg(jsonb_build_object('keyword_id', keyword_id, 'rank_position', rank_position, 'guest_rank_position', guest_rank_position, 'is_displaced', is_displaced, 'last_known_rank', last_known_rank, 'last_known_guest_rank', last_known_guest_rank)) AS folder_positions
      FROM folder_ksp GROUP BY pin_id
    )
    SELECT DISTINCT ON (f.pin_id) f.*, ap.folder_positions
    FROM folder_ksp f JOIN aggregated_positions ap ON ap.pin_id = f.pin_id
    ORDER BY f.pin_id, f.is_displaced ASC, LEAST(COALESCE(f.rank_position, 9999), COALESCE(f.guest_rank_position, 9999)) ASC;
  `, phase1bRetryOpts);

  const [folderTrackedPins, folderNewbornInboxPins] = isScopedFolderTarget
    ? [[], []]
    : await Promise.all([
        withDbRetry(
          () => fetchCampaignTrackedPinsForWorker(phase1bSql, { workerIndex, workerTotal, folderId: fid, workspaceId: effectiveFolderWid }),
          phase1bRetryOpts
        ),
        withDbRetry(
          () => fetchNewbornInboxPinsForWorker(phase1bSql, workerIndex, workerTotal, { folderId: fid, workspaceId: effectiveFolderWid }),
          phase1bRetryOpts
        )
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
    const rA = Number(a.rank_position) || Number(a.guest_rank_position) || Number(a.last_known_rank) || Number(a.last_known_guest_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.guest_rank_position) || Number(b.last_known_rank) || Number(b.last_known_guest_rank) || 9999;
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
  if (myPins.length === 0) {
    if (phase1aTotalFailureC && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const folderKeywordIdSet = new Set([...effectiveVelocityIds, ...mySerpKeywordIds]);
  for (const p of myPins) {
    if (Number.isInteger(Number(p.keyword_id)) && Number(p.keyword_id) > 0) folderKeywordIdSet.add(Number(p.keyword_id));
    if (Array.isArray(p.folder_positions)) {
      for (const fp of p.folder_positions) {
        if (Number.isInteger(Number(fp?.keyword_id)) && Number(fp.keyword_id) > 0) folderKeywordIdSet.add(Number(fp.keyword_id));
      }
    }
  }
  const folderContext = { is_synthetic_context: true, folder_id: fid, workspace_id: effectiveFolderWid, keyword: folderRow.name, all_keyword_ids: Array.from(folderKeywordIdSet), id: null };

  const wsSettingsC = effectiveFolderWid
    ? await getWorkspaceSettings(sql, effectiveFolderWid).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[Mode C] Workspace ${effectiveFolderWid} settings lookup warning:`, redactSecrets(err?.message || String(err)));
        return null;
      })
    : null;
  const enrichedList = await inspectPinsConcurrently(myPins, folderContext, `Folder Slice ${workerIndex + 1}/${workerTotal}`, {
    signal,
    emptyAnnotationRetryEnabled: wsSettingsC?.empty_annotation_retry_enabled ?? true,
    emptyAnnotationRetryDays: wsSettingsC?.empty_annotation_retry_days ?? 7
  });
  const unifiedDbSynced = await flushToUnifiedPostgres(buildUnifiedSyncList(myPins, enrichedList), folderContext, signal, { sql, workspaceId: effectiveFolderWid });
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedList.length} pins | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL.`);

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

  if ((phase1aTotalFailureC || (myPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
