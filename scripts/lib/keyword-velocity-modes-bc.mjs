/**
 * scripts/lib/keyword-velocity-modes-bc.mjs
 *
 * Execution Mode C (`folder_pin_partition`) and re-export of Mode B (`pin_partition`)
 * from `./keyword-velocity-mode-b.mjs`.
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleepAbortable } from '../../src/utils.mjs';
import { PHASE1A_PARETO_POLICY } from '../../src/lib/cookie-runtime-policy.mjs';
import { activeSerpCampaignFilterSql, shardModSql } from '../../src/lib/sql-guards.mjs';
import { redactFolder } from '../../src/lib/ci-redaction.mjs';
import { clampInt, isWildcardTarget, splitCsv, toPositiveIntOrNull } from './fleet-matrix.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { recordDailyPulsePhase1ASoftWallClockHit, recordDailyPulsePhase1AAuthDeferrals } from './keyword-fleet-manifest.mjs';
import { runPhase1ASerpBatch, runStage1ExpansionSafe } from './keyword-velocity-pools.mjs';
import { shouldFailVelocitySliceExit } from './keyword-velocity-phase1b.mjs';
import { runPhase1BDynamicQueueWorker } from './phase1b-work-batches.mjs';
import { resolvePhase1BEmptyAnnotationRetryConfig } from './keyword-velocity-hydrate.mjs';

export { runSingleKeywordPartitionMode } from './keyword-velocity-mode-b.mjs';

const PHASE1A_SOFT_WALL_CLOCK_MS = 50 * 60 * 1000;
const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

async function queryModeCCompactFolderSerpSlice(sql, { folderId, workspaceId = null, terms = [], workerIndex = 0, workerTotal = 1 } = {}) {
  const fid = toPositiveIntOrNull(folderId);
  if (fid === null) return [];
  const wid = toPositiveIntOrNull(workspaceId);
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = clampInt(workerIndex, 0, 0, safeTotal - 1);
  const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  const termsClause = cleanTerms.length > 0 ? sql`AND LOWER(tk.keyword) = ANY(${cleanTerms})` : sql``;
  const rows = await sql`
    SELECT tk.id FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
    LEFT JOIN workspace_keywords wk ON wk.workspace_id = kf.workspace_id AND wk.keyword_id = tk.id
    WHERE kfi.folder_id = ${fid} AND kfi.is_active = TRUE
      AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}::int) ${termsClause}
      AND ${activeSerpCampaignFilterSql(sql, 'kf')} AND ${shardModSql(sql, 'tk.id::text', safeIndex, safeTotal)}
    GROUP BY tk.id
    ORDER BY MIN(wk.last_crawled_at) ASC NULLS FIRST, tk.id ASC;`;
  return (rows || []).map((r) => toPositiveIntOrNull(r.id)).filter((n) => n !== null);
}

/**
 * Execution Mode C: Folder Cluster Pin-Slice Sharding
 */
export async function runFolderPinPartitionMode({ sql, signal = null, cfg, runPhase1ASerpBatchFn = runPhase1ASerpBatch }) {
  const {
    fleetPhase = 'all', workerIndex, workerTotal, folderIdInput: fid, workspaceIdInput,
    compactMatrix = false, intakeBatchId = '', rawTargetKeyword = '',
    keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    allKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput, allSerpKeywordIdsInput = [],
    scopedKeywordIdsInput = [], targetKeywordIdsInput = [],
    runExpansion = false, expansionKeywordIdsInput = [], expansionCountry = 'US', scopedKeywordsEnv = false,
    cookie, stepSummaryPath, explicitMaxSerpPins, enableSerpHarvest, manifestKey = ''
  } = cfg;
  const runPhase1A = fleetPhase !== 'phase1b';
  const runPhase1B = fleetPhase !== 'phase1a';

  if (!fid) { console.error('[-] FATAL: FOLDER_ID is required for folder_pin_partition.'); process.exitCode = 1; return; }

  const [folderRow] = await sql`
    SELECT id, name, description, COALESCE(serp_crawl_enabled, TRUE) AS serp_crawl_enabled,
      COALESCE(velocity_tracking_enabled, TRUE) AS velocity_tracking_enabled, workspace_id::int AS workspace_id
    FROM keyword_folders WHERE id = ${fid} LIMIT 1;`;
  if (!folderRow) { console.error(`[-] FATAL: Folder ${fid} not found in database.`); process.exitCode = 1; return; }
  if (workspaceIdInput !== null && Number(folderRow.workspace_id) !== Number(workspaceIdInput)) {
    console.error(`[-] FATAL: Folder ${fid} belongs to workspace ${folderRow.workspace_id}, not ${workspaceIdInput}.`);
    process.exitCode = 1;
    return;
  }

  const effectiveFolderWid = workspaceIdInput ?? folderRow.workspace_id;
  const cleanRawTarget = String(rawTargetKeyword || '').trim().toLowerCase();
  const targetKeywordsList = (intakeBatchId || isWildcardTarget(cleanRawTarget))
    ? []
    : splitCsv(cleanRawTarget, { lower: true, unique: true });
  const effectiveMySerpInput = serpKeywordIdsInput.length > 0 ? serpKeywordIdsInput : keywordIdsInput;
  const effectiveVelocityIds = velocityKeywordIdsInput.length > 0 ? velocityKeywordIdsInput : allKeywordIdsInput;
  const fallbackScopedIds = [...scopedKeywordIdsInput, ...targetKeywordIdsInput].map(toPositiveIntOrNull).filter((n) => n !== null);
  const scopedKeywordIds = (scopedKeywordsEnv || fallbackScopedIds.length > 0)
    ? Array.from(new Set([...fallbackScopedIds, ...allSerpKeywordIdsInput, ...effectiveVelocityIds, ...effectiveMySerpInput])) : [];
  const isScopedFolderTarget = Boolean(scopedKeywordsEnv || targetKeywordsList.length > 0 || scopedKeywordIds.length > 0 || intakeBatchId);

  console.log(`[*] Target Folder Identified: ${redactFolder(folderRow.name, { id: folderRow.id })}`);

  const effectiveSerpHarvest = runPhase1A && enableSerpHarvest && folderRow.serp_crawl_enabled !== false;
  const mySerpKeywordIds = !runPhase1A
    ? []
    : (effectiveMySerpInput.length > 0
      ? effectiveMySerpInput
      : (compactMatrix && effectiveSerpHarvest && !intakeBatchId && (!scopedKeywordsEnv || targetKeywordsList.length > 0)
        ? await queryModeCCompactFolderSerpSlice(sql, { folderId: fid, workspaceId: effectiveFolderWid, terms: targetKeywordsList, workerIndex, workerTotal })
        : (effectiveSerpHarvest && allSerpKeywordIdsInput.length > 0 ? allSerpKeywordIdsInput.filter((_, idx) => idx % workerTotal === workerIndex) : [])));
  const folderRedactCtx = { folders: folderRow?.name ? [folderRow.name] : [] };

  let phase1aTotalFailureC = false;
  let phase1aSoftWallClockHit = false;
  let phase1aSuccessCount = 0;
  let phase1aAuthDeferredCount = 0;
  const rawPhase1aWall = cfg.phase1aSoftWallClockMs ?? process.env.PHASE1A_SOFT_WALL_CLOCK_MS ?? (fleetPhase === 'phase1a' ? process.env.SOFT_WALL_CLOCK_MS : undefined);
  const phase1aSoftWallMs = rawPhase1aWall !== undefined && rawPhase1aWall !== null && String(rawPhase1aWall).trim() !== ''
    ? clampInt(rawPhase1aWall, PHASE1A_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000) : PHASE1A_SOFT_WALL_CLOCK_MS;
  if (effectiveSerpHarvest && mySerpKeywordIds.length > 0 && !signal?.aborted) {
    console.log(`[Phase 1A] Runner ${workerIndex + 1}/${workerTotal}: Ingesting assigned ${mySerpKeywordIds.length} keywords in parallel (soft wall-clock=${Math.round(phase1aSoftWallMs / 60000)}m)...`);
    const phase1aCtrl = new AbortController();
    const onParentAbort = () => phase1aCtrl.abort(signal?.reason);
    if (signal) signal.addEventListener('abort', onParentAbort, { once: true });
    let phase1aTimer = null;
    if (phase1aSoftWallMs > 0) {
      phase1aTimer = setTimeout(() => {
        phase1aSoftWallClockHit = true;
        console.warn(`[Phase 1A] Runner ${workerIndex + 1}/${workerTotal}: Soft wall-clock budget (${Math.round(phase1aSoftWallMs / 60000)}m) reached — stopping new SERP harvests cleanly.`);
        phase1aCtrl.abort(new Error('Phase 1A soft wall-clock budget reached'));
      }, phase1aSoftWallMs);
      if (typeof phase1aTimer.unref === 'function') phase1aTimer.unref();
    }
    try {
      const batchRes = await runPhase1ASerpBatchFn(sql, mySerpKeywordIds, {
        concurrency: PHASE1A_PARETO_POLICY.concurrency,
        cookie, explicitMaxSerpPins, explicitFolderId: fid, explicitWorkspaceId: effectiveFolderWid,
        redactCtx: folderRedactCtx, signal: phase1aCtrl.signal, logStartPerKeyword: true, workerIndex, workerTotal
      });
      phase1aSuccessCount = Number(batchRes?.serpSuccessCount || 0);
      phase1aAuthDeferredCount += Number(batchRes?.authDeferredCount || 0);
      if (batchRes.allFailed && !phase1aSoftWallClockHit) {
        phase1aTotalFailureC = true;
        console.warn(`[Phase 1A Warning] All ${batchRes.serpErrorCount} assigned keyword SERP harvests failed on runner ${workerIndex + 1}/${workerTotal}.`);
      }
    } finally {
      if (phase1aTimer) clearTimeout(phase1aTimer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
      if (phase1aSoftWallClockHit && manifestKey && typeof sql === 'function') {
        await recordDailyPulsePhase1ASoftWallClockHit(sql, { manifestKey, workerIndex, completedCount: phase1aSuccessCount, assignedCount: mySerpKeywordIds.length })
          .catch((err) => { if (isFatalPgSqlError(err)) throw err; console.warn(`[Phase 1A] Soft wall-clock stamp warning: ${err?.message || err}`); });
      }
      if (phase1aAuthDeferredCount > 0 && manifestKey && typeof sql === 'function') {
        await recordDailyPulsePhase1AAuthDeferrals(sql, { manifestKey, workerIndex, deferredCount: phase1aAuthDeferredCount })
          .catch((err) => { if (isFatalPgSqlError(err)) throw err; console.warn(`[Phase 1A] Auth deferral stamp warning: ${err?.message || err}`); });
      }
    }
  } else if (runPhase1A && !effectiveSerpHarvest) {
    console.log('[Phase 1A] SERP harvest disabled for this folder/run.');
  }

  const hasExpansionWork = Boolean(
    runPhase1A && runExpansion && effectiveFolderWid && (expansionKeywordIdsInput.length > 0 || (compactMatrix && (!scopedKeywordsEnv || Boolean(intakeBatchId) || targetKeywordsList.length > 0)))
  );
  if (hasExpansionWork && !signal?.aborted && !phase1aSoftWallClockHit) {
    await runStage1ExpansionSafe(sql, {
      runnerLabel: `Runner ${workerIndex + 1}/${workerTotal}`, redactCtx: folderRedactCtx,
      expansionKeywordIds: expansionKeywordIdsInput, workspaceId: effectiveFolderWid, folderId: fid,
      country: expansionCountry, compactMode: compactMatrix, intakeBatchId, scopedTerms: targetKeywordsList,
      workerIndex, workerTotal, signal
    });
  }

  if (!runPhase1B) { if (phase1aTotalFailureC && !signal?.aborted && !phase1aSoftWallClockHit) process.exitCode = 1; return; }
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

  if (workerTotal > 1 && workerIndex > 0 && !isTestEnv()) {
    await sleepAbortable(Math.min(15_000, workerIndex * 850), signal).catch((err) => {
      if (!signal?.aborted) throw err;
    });
  }
  if (signal?.aborted) return;

  const retryConfig = await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: effectiveFolderWid, logPrefix: '[Mode C]' });
  const folderKeywordIdSet = new Set([...effectiveVelocityIds, ...phase1bScopedIds, ...mySerpKeywordIds]);
  const folderContext = { is_synthetic_context: true, folder_id: fid, workspace_id: effectiveFolderWid, keyword: folderRow.name, all_keyword_ids: Array.from(folderKeywordIdSet), id: null };
  const hasExplicitScopedIds = Boolean(scopedKeywordsEnv || fallbackScopedIds.length > 0 || effectiveVelocityIds.length > 0 || intakeBatchId);
  const scopedIdsForQueue = phase1bScopedIds.length > 0 ? phase1bScopedIds : (hasExplicitScopedIds ? [] : null);
  const queueTargetTerms = targetKeywordsList.length > 0 ? targetKeywordsList : null;

  const {
    assignedPinCount = 0, enrichedCount = 0, unifiedDbSynced = 0, cachedCount = 0, fetchedCount = 0, deadCount = 0,
    terminalSkippedCount = 0, skippedSameDayCount = 0, sameDayAttemptSkippedCount = 0, stampedStubCount = 0,
    transientDeferredCount = 0, softWallClockHit = false, remainingCount = 0, batchesClaimed = 0
  } = await runPhase1BDynamicQueueWorker({
    sql, mode: 'folder_pin_partition', cfg, context: folderContext,
    sliceLabel: `Folder Slice ${workerIndex + 1}/${workerTotal}`,
    logPrefix: '[Mode C]', workspaceId: effectiveFolderWid, folderId: fid,
    scopedKeywordIds: scopedIdsForQueue,
    targetTerms: queueTargetTerms,
    includeStandalonePools: !isScopedFolderTarget,
    retryConfig, signal,
    hydrationScope: {
      includeSerpKeywordIds: true, folderId: fid,
      keywordIds: scopedIdsForQueue,
      targetTerms: queueTargetTerms
    }
  });
  if (assignedPinCount === 0) { if (phase1aTotalFailureC && !signal?.aborted) process.exitCode = 1; return; }

  const hydratedSameDaySkipCount = Math.max(0, skippedSameDayCount - sameDayAttemptSkippedCount);
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedCount} pins across ${batchesClaimed} batch(es) (hydrated same-day skipped: ${hydratedSameDaySkipCount}, stamped stubs: ${stampedStubCount}, attempt-skipped: ${sameDayAttemptSkippedCount}) | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL${softWallClockHit ? ` [soft-wall-clock: ${remainingCount} deferred]` : ''}${transientDeferredCount > 0 ? ` [pidgets-deferred: ${transientDeferredCount}]` : ''}.`);

  if (stepSummaryPath) {
    let md = `### 📁 Folder Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n- **Folder**: \`Folder #${fid}\`\n`;
    if (phase1aSoftWallClockHit) md += `- **Phase 1A Soft Wall-Clock**: ⏱️ Cleanly exited at ${Math.round(phase1aSoftWallMs / 60000)}m budget (**${phase1aSuccessCount}/${mySerpKeywordIds.length}** completed)\n`;
    if (phase1aTotalFailureC) md += '- **Phase 1A Status**: ⚠️ All assigned SERP harvests failed on this runner\n';
    if (softWallClockHit) md += `- **Phase 1B Soft Wall-Clock**: ⏱️ Cleanly exited at 80m budget (**${remainingCount}** pins deferred)\n`;
    if (transientDeferredCount > 0) md += `- **Phase 1B Transient Deferrals**: ⚠️ **${transientDeferredCount}** Pidgets pin(s) deferred to bounded resume\n`;
    md += `- **Assigned Slice Pins**: **${assignedPinCount}** (Batches: **${batchesClaimed}**) | **Cached**: **${cachedCount}** (Same-Day Hydrated Skip: **${hydratedSameDaySkipCount}**) | **Live**: **${fetchedCount}** | **Stamped Stubs**: **${stampedStubCount}** | **Same-Day Attempt Skip**: **${sameDayAttemptSkippedCount}** | **Deferred**: **${Math.max(0, assignedPinCount - enrichedCount)}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 || skippedSameDayCount > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if (shouldFailVelocitySliceExit({
    phase1aFailed: phase1aTotalFailureC,
    softWallClockHit,
    transientDeferredCount,
    assignedPinCount,
    enrichedCount,
    deadCount,
    terminalSkippedCount,
    aborted: Boolean(signal?.aborted)
  })) process.exitCode = 1;
}
