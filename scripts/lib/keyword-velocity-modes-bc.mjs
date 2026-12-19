/**
 * scripts/lib/keyword-velocity-modes-bc.mjs
 *
 * Execution Mode C (`folder_pin_partition`) and re-export of Mode B (`pin_partition`)
 * from `./keyword-velocity-mode-b.mjs`.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { activeSerpCampaignFilterSql, shardModSql } from '../../src/lib/sql-guards.mjs';
import { redactFolder } from '../../src/lib/ci-redaction.mjs';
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
  fetchNewbornInboxPinsForWorker,
  runPhase1ASerpBatch,
  computePhase1ABarrierTimeoutMs,
  pollPhase1ABarrier,
  runStage1ExpansionSafe,
  inspectAndFlushVelocitySlice
} from './keyword-velocity-pools.mjs';

export { runSingleKeywordPartitionMode } from './keyword-velocity-mode-b.mjs';

async function queryModeCCompactFolderSerpSlice(sql, {
  folderId,
  workspaceId = null,
  terms = [],
  workerIndex = 0,
  workerTotal = 1
} = {}) {
  const fid = toPositiveIntOrNull(folderId);
  if (fid === null) return [];
  const wid = toPositiveIntOrNull(workspaceId);
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = clampInt(workerIndex, 0, 0, safeTotal - 1);
  const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  const termsClause = cleanTerms.length > 0 ? sql`AND LOWER(tk.keyword) = ANY(${cleanTerms})` : sql``;
  const rows = await sql`
    WITH ordered_kw AS (
      SELECT tk.id, (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.is_active = TRUE
        AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}::int)
        ${termsClause}
        AND ${activeSerpCampaignFilterSql(sql, 'kf')}
    )
    SELECT id FROM ordered_kw WHERE (row_idx % ${safeTotal}) = ${safeIndex} ORDER BY id ASC;
  `;
  return (rows || []).map((r) => toPositiveIntOrNull(r.id)).filter((n) => n !== null);
}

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
  const targetKeywordsList = isWildcardTarget(cleanRawTarget)
    ? []
    : splitCsv(cleanRawTarget, { lower: true, unique: true });
  const effectiveMySerpInput = serpKeywordIdsInput.length > 0 ? serpKeywordIdsInput : keywordIdsInput;
  const effectiveVelocityIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : allKeywordIdsInput;
  const fallbackScopedIds = [...scopedKeywordIdsInput, ...targetKeywordIdsInput]
    .map(toPositiveIntOrNull)
    .filter((n) => n !== null);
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
          folderId: fid, workspaceId: effectiveFolderWid, terms: targetKeywordsList, workerIndex, workerTotal
        })
      : (effectiveSerpHarvest && allSerpKeywordIdsInput.length > 0
        ? allSerpKeywordIdsInput.filter((_, idx) => idx % workerTotal === workerIndex)
        : []));
  const folderRunToken = resolveFleetRunToken(process.env);
  const folderRedactCtx = { folders: folderRow?.name ? [folderRow.name] : [] };

  let phase1aTotalFailureC = false;
  if (effectiveSerpHarvest && mySerpKeywordIds.length > 0 && !signal?.aborted) {
    console.log(`[Phase 1A] Runner ${workerIndex + 1}/${workerTotal}: Ingesting assigned ${mySerpKeywordIds.length} keywords in parallel (token: ${folderRunToken})...`);
    const batchRes = await runPhase1ASerpBatch(sql, mySerpKeywordIds, {
      concurrency: Math.min(4, Math.max(1, mySerpKeywordIds.length)),
      runToken: folderRunToken,
      cookie,
      explicitMaxSerpPins,
      explicitFolderId: fid,
      explicitWorkspaceId: effectiveFolderWid,
      redactCtx: folderRedactCtx,
      signal,
      logStartPerKeyword: true
    });
    if (batchRes.allFailed) {
      phase1aTotalFailureC = true;
      console.warn(`[Phase 1A Warning] All ${batchRes.serpErrorCount} assigned keyword SERP harvests failed on runner ${workerIndex + 1}/${workerTotal}.`);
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
  let phase1aBarrierTimedOutC = false;
  if (effectiveSerpHarvest && workerTotal > 1 && !allSerpCompleteLocallyC && !signal?.aborted) {
    const barrierTotalKw = Math.max(
      serpBarrierIdsC.length,
      targetKeywordsList.length,
      effectiveVelocityIds.length,
      mySerpKeywordIds.length * workerTotal
    );
    const barrierTimeoutMs = computePhase1ABarrierTimeoutMs(barrierTotalKw);
    console.log(`[Phase 1A] Barrier Sync: Waiting for peer runners (token: ${folderRunToken}, timeout: ${Math.round(barrierTimeoutMs / 1000)}s)...`);
    const barrierPollSql = sql?.noRetry || sql;
    const scopeClause = targetKeywordsList.length > 0
      ? barrierPollSql`AND LOWER(tk.keyword) = ANY(${targetKeywordsList})`
      : (serpBarrierIdsC.length > 0 ? barrierPollSql`AND tk.id = ANY(${serpBarrierIdsC})` : barrierPollSql``);
    const barrierCleared = await pollPhase1ABarrier({
      signal,
      totalKeywords: barrierTotalKw,
      timeoutMs: barrierTimeoutMs,
      checkPending: async () => {
        const [row] = await withDbRetry(() => barrierPollSql`
          SELECT COUNT(*)::int as pending
          FROM keyword_folder_items kfi
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.folder_id = ${fid}
            AND kfi.is_active = TRUE
            ${scopeClause}
            AND COALESCE(
              tk.metadata->'phase1a_runs'->${folderRunToken}->>'completed_at',
              CASE WHEN tk.metadata->>'phase1a_completed_token' = ${folderRunToken} THEN ${folderRunToken} ELSE NULL END
            ) IS NULL;
        `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
        return Number(row?.pending || 0);
      }
    });
    if (!barrierCleared && !signal?.aborted) {
      phase1aBarrierTimedOutC = true;
      console.warn(`[Phase 1A] Mode C runner ${workerIndex + 1}/${workerTotal} proceeding into Phase 1B after barrier timeout on Folder #${fid} (token: ${folderRunToken}).`);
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
    await runStage1ExpansionSafe(sql, {
      runnerLabel: `Runner ${workerIndex + 1}/${workerTotal}`,
      redactCtx: folderRedactCtx,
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
      SELECT ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ksp.guest_rank_position, ksp.last_known_guest_rank, ump.creator_username, ump.board_name, ump.board_id, ump.board_url, ump.description, ump.alt_text, ump.dominant_color, ump.comment_count, ump.share_count, ump.save_count, ump.repin_count, ump.daily_save_velocity, ump.created_at_pinterest, ump.creation_method, ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated, ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.is_repin, ump.root_age_verified, ump.root_pin_id, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url, ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
        CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
      JOIN tracked_keywords tk ON tk.id = ksp.keyword_id
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE kfi.folder_id = ${fid}
        AND kfi.workspace_id = ${folderRow.workspace_id}
        AND kfi.is_active = TRUE
        AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        AND ${liveMasterPinPredicateSql(phase1bSql, 'ump')}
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
        withDbRetry(() => fetchCampaignTrackedPinsForWorker(phase1bSql, { workerIndex, workerTotal, folderId: fid, workspaceId: effectiveFolderWid }), phase1bRetryOpts),
        withDbRetry(() => fetchNewbornInboxPinsForWorker(phase1bSql, workerIndex, workerTotal, { folderId: fid, workspaceId: effectiveFolderWid }), phase1bRetryOpts)
      ]);

  const addedTrackedCount = mergePriorityPins(allPins, folderTrackedPins, 'is_campaign_tracked');
  const addedNewbornCount = mergePriorityPins(allPins, folderNewbornInboxPins, 'is_newborn_inbox_pin');
  if (addedTrackedCount > 0 || addedNewbornCount > 0) {
    console.log(`  [+] [Mode C] Merged ${addedTrackedCount} campaign_tracked_pins + ${addedNewbornCount} workspace_newborn_pins into Folder #${fid} slice.`);
  }

  const isFolderPrio = (p) => Boolean(p.is_campaign_tracked || p.is_watchlist_pin || p.is_newborn_inbox_pin);
  allPins.sort((a, b) => {
    const prioA = isFolderPrio(a);
    const prioB = isFolderPrio(b);
    if (prioA !== prioB) return prioA ? -1 : 1;
    const rA = Number(a.rank_position) || Number(a.guest_rank_position) || Number(a.last_known_rank) || Number(a.last_known_guest_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.guest_rank_position) || Number(b.last_known_rank) || Number(b.last_known_guest_rank) || 9999;
    return rA !== rB ? rA - rB : String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const priorityCount = allPins.filter(isFolderPrio).length;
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
    const directKid = toPositiveIntOrNull(p.keyword_id);
    if (directKid !== null) folderKeywordIdSet.add(directKid);
    if (Array.isArray(p.folder_positions)) {
      for (const fp of p.folder_positions) {
        const fpKid = toPositiveIntOrNull(fp?.keyword_id);
        if (fpKid !== null) folderKeywordIdSet.add(fpKid);
      }
    }
  }
  const folderContext = { is_synthetic_context: true, folder_id: fid, workspace_id: effectiveFolderWid, keyword: folderRow.name, all_keyword_ids: Array.from(folderKeywordIdSet), id: null };

  const { enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount } = await inspectAndFlushVelocitySlice({
    sql, pins: myPins, context: folderContext,
    sliceLabel: `Folder Slice ${workerIndex + 1}/${workerTotal}`,
    workspaceId: effectiveFolderWid, logPrefix: '[Mode C]', signal
  });
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedList.length} pins | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL.`);

  if (stepSummaryPath) {
    let md = `### 📁 Folder Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    md += `- **Folder**: \`Folder #${fid}\`\n`;
    if (phase1aTotalFailureC) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
    if (phase1aBarrierTimedOutC) md += '- **Phase 1A Barrier**: ⚠️ Timed out waiting for peer runners; Phase 1B proceeded with available SERP pins\n';
    md += `- **Assigned Slice Pins**: **${myPins.length}** | **Cached**: **${cachedCount}** | **Live**: **${fetchedCount}** | **Deferred**: **${myPins.length - enrichedList.length}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if ((phase1aTotalFailureC || (myPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
