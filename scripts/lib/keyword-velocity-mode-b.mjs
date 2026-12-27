/**
 * scripts/lib/keyword-velocity-mode-b.mjs
 *
 * Execution Mode B (`pin_partition`): Single-Keyword Pin-Slice Sharding.
 * Independently enforces `serp_crawl_enabled` (Phase 1A) and `velocity_tracking_enabled` (Phase 1B)
 * via explicit dispatch env flags or `resolveKeywordCampaignSwitches`.
 */

import { withDbRetry } from '../../src/db/client.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { redactKeyword } from '../../src/lib/ci-redaction.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { resolveKeywordCampaignSwitches } from './keyword-fleet-dispatch-queries.mjs';
import {
  runPhase1ASerpBatch,
  runStage1ExpansionSafe,
  inspectAndFlushVelocitySlice,
  shouldFailVelocitySliceExit
} from './keyword-velocity-pools.mjs';
import {
  resolvePhase1BForceFlags,
  resolvePhase1BEmptyAnnotationRetryConfig,
  phase1bDuePinPredicateSql
} from './keyword-velocity-hydrate.mjs';

export async function runSingleKeywordPartitionMode({ sql, signal = null, cfg }) {
  const {
    fleetPhase = 'all',
    workerIndex, workerTotal, targetKeyword, keywordIdInput, workspaceIdInput,
    hasExplicitKeywordIdsEnv = false, keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    hasExplicitAllKeywordIdsEnv = false, allKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput,
    runExpansion = false, hasExplicitExpansionIdsEnv = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    cookie, stepSummaryPath, explicitMaxSerpPins, maxCatalogInspect, enableSerpHarvest, softWallClockMs = null, manifestKey = '',
    targetUtcDate = null, shardSalt = null, dueMod20Buckets = null, pidgetsCooldownState = null
  } = cfg;
  const shardOpts = shardSalt ? { shardSalt, activeBuckets: dueMod20Buckets } : null;
  const runPhase1A = fleetPhase !== 'phase1b';
  const runPhase1B = fleetPhase !== 'phase1a';

  let kwRow = null;
  if (keywordIdInput) {
    [kwRow] = await sql`
      SELECT tk.id, tk.keyword, tk.category, wk.last_crawled_at, COALESCE(wk.updated_at, tk.updated_at) AS updated_at
      FROM tracked_keywords tk
      LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id AND (${workspaceIdInput}::int IS NULL OR wk.workspace_id = ${workspaceIdInput})
      WHERE tk.id = ${keywordIdInput}
      LIMIT 1;
    `;
  }
  if (!kwRow && targetKeyword) {
    [kwRow] = await sql`
      SELECT tk.id, tk.keyword, tk.category, wk.last_crawled_at, COALESCE(wk.updated_at, tk.updated_at) AS updated_at
      FROM tracked_keywords tk
      LEFT JOIN workspace_keywords wk ON wk.keyword_id = tk.id AND (${workspaceIdInput}::int IS NULL OR wk.workspace_id = ${workspaceIdInput})
      WHERE LOWER(tk.keyword) = ${targetKeyword}
      LIMIT 1;
    `;
  }
  if (!kwRow) {
    console.error(`[-] FATAL: Keyword ${redactKeyword(targetKeyword, { id: keywordIdInput })} not found for pin_partition.`);
    process.exitCode = 1;
    return;
  }

  console.log(`[*] Target Keyword Identified: ${redactKeyword(kwRow.keyword, { id: kwRow.id })}`);

  const sw = (!hasExplicitKeywordIdsEnv || !hasExplicitAllKeywordIdsEnv)
    ? await resolveKeywordCampaignSwitches(sql, String(kwRow.keyword || '').trim().toLowerCase(), workspaceIdInput)
    : null;
  const serpAllowed = hasExplicitKeywordIdsEnv ? serpKeywordIdsInput.includes(Number(kwRow.id)) : Boolean(sw?.serpAllowed);
  const effectiveSerpHarvest = Boolean(enableSerpHarvest && serpAllowed);
  const velocityAllowed = hasExplicitAllKeywordIdsEnv ? velocityKeywordIdsInput.includes(Number(kwRow.id)) : Boolean(sw?.velocityAllowed);
  const hasExpansionWork = Boolean(
    runExpansion && workspaceIdInput &&
    (expansionKeywordIdsInput.includes(Number(kwRow.id)) || (!hasExplicitExpansionIdsEnv && workerIndex === 0))
  );

  if (!effectiveSerpHarvest && !velocityAllowed && !hasExpansionWork) {
    console.log(`[Mode B] SERP harvest, velocity tracking, and expansion are disabled for ${redactKeyword(kwRow.keyword, { id: kwRow.id })}. Exiting cleanly.`);
    return;
  }

  const kwRedactCtx = { keywords: kwRow?.keyword ? [kwRow.keyword] : [] };

  let phase1aFailedB = false;
  if (runPhase1A && effectiveSerpHarvest && !signal?.aborted) {
    if (workerIndex === 0) {
      const batchRes = await runPhase1ASerpBatch(sql, [kwRow.id], {
        concurrency: 1, cookie, explicitMaxSerpPins,
        explicitWorkspaceId: workspaceIdInput, redactCtx: kwRedactCtx, signal,
        workerIndex: 0, workerTotal: 1
      });
      phase1aFailedB = batchRes.allFailed;
    }
  }

  if (runPhase1A && hasExpansionWork && !signal?.aborted) {
    await runStage1ExpansionSafe(sql, {
      runnerLabel: `Worker ${workerIndex + 1}/${workerTotal}`,
      redactCtx: kwRedactCtx,
      expansionKeywords: [kwRow],
      workspaceId: workspaceIdInput,
      folderId: null,
      country: expansionCountry,
      signal
    });
  }

  if (!runPhase1B) {
    if (phase1aFailedB && !signal?.aborted) process.exitCode = 1;
    return;
  }

  if (signal?.aborted) return;
  if (!velocityAllowed) {
    console.log(`[Phase 1B] Velocity tracking disabled for ${redactKeyword(kwRow.keyword, { id: kwRow.id })}. Skipping Phase 1B.`);
    return;
  }
  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

  const phase1bSqlB = sql?.noRetry || sql;
  const { bypassSameDaySkip } = resolvePhase1BForceFlags(cfg);
  const retryConfig = await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: workspaceIdInput, logPrefix: '[Mode B]' });
  const duePredicateSql = phase1bDuePinPredicateSql(phase1bSqlB, { alias: 'ump', bypassSameDaySkip, targetUtcDate, ...retryConfig });
  let allPins = await withDbRetry(() => phase1bSqlB`
    SELECT DISTINCT ON (ksp.pin_id)
      ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank,
      ksp.guest_rank_position, ksp.last_known_guest_rank,
      ksp.crawled_at, ksp.updated_at, ksp.is_displaced
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kwRow.id}
      AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
      AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
      AND ${liveMasterPinPredicateSql(phase1bSqlB, 'ump')}
      ${duePredicateSql}
      AND ${shardModSql(phase1bSqlB, 'ksp.pin_id', workerIndex, workerTotal, shardOpts)}
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ksp.workspace_id
          AND kip.keyword_id = ksp.keyword_id
          AND kip.pin_id = ksp.pin_id
      )
    ORDER BY ksp.pin_id, ksp.is_displaced ASC, LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) ASC;
  `, { maxRetries: 2, baseDelayMs: 1500, maxDelayMs: 6000, retryOnStatementTimeout: true });

  allPins.sort((a, b) => {
    const isNumA = /^[0-9]+$/.test(a.pin_id);
    const isNumB = /^[0-9]+$/.test(b.pin_id);
    if (isNumA !== isNumB) return isNumA ? -1 : 1;
    if (Boolean(a.is_displaced) !== Boolean(b.is_displaced)) return a.is_displaced ? 1 : -1;
    const rA = Number(a.rank_position) || Number(a.guest_rank_position) || Number(a.last_known_rank) || Number(a.last_known_guest_rank) || 9999;
    const rB = Number(b.rank_position) || Number(b.guest_rank_position) || Number(b.last_known_rank) || Number(b.last_known_guest_rank) || 9999;
    return rA !== rB ? rA - rB : String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const perWorkerCap = Math.max(1, Math.ceil(maxCatalogInspect / workerTotal));
    if (allPins.length > perWorkerCap) allPins = allPins.slice(0, perWorkerCap);
  }
  if (allPins.length === 0) {
    if (phase1aFailedB && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const {
    enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount, skippedSameDayCount,
    sameDayAttemptSkippedCount = 0, stampedStubCount = 0, transientDeferredCount = 0, softWallClockHit, remainingCount
  } = await inspectAndFlushVelocitySlice({
    sql, pins: allPins, context: kwRow,
    sliceLabel: `Keyword Slice ${workerIndex + 1}/${workerTotal}`,
    workspaceId: workspaceIdInput, logPrefix: '[Mode B]', defaultKeywordId: kwRow.id, signal, softWallClockMs,
    manifestKey, workerIndex, targetUtcDate, retryConfig,
    ...(pidgetsCooldownState ? { inspectOptions: { pidgetsCooldownState } } : {}),
    hydrationScope: { includeSerpKeywordIds: false }
  });
  const hydratedSameDaySkipCount = Math.max(0, skippedSameDayCount - sameDayAttemptSkippedCount);
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedList.length} pins (hydrated same-day skipped: ${hydratedSameDaySkipCount}, stamped stubs: ${stampedStubCount}, attempt-skipped: ${sameDayAttemptSkippedCount}) | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL${softWallClockHit ? ` [soft-wall-clock: ${remainingCount} deferred]` : ''}${transientDeferredCount > 0 ? ` [pidgets-deferred: ${transientDeferredCount}]` : ''}.`);

  if (stepSummaryPath) {
    let md = `### 🧩 Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    md += `- **Keyword**: \`Keyword #${kwRow.id}\`\n`;
    if (softWallClockHit) md += `- **Phase 1B Soft Wall-Clock**: ⏱️ Cleanly exited at 80m budget (**${remainingCount}** pins deferred)\n`;
    if (transientDeferredCount > 0) md += `- **Phase 1B Transient Deferrals**: ⚠️ **${transientDeferredCount}** Pidgets pin(s) deferred to bounded resume\n`;
    md += `- **Assigned Slice Pins**: **${allPins.length}** | **Cached**: **${cachedCount}** (Same-Day Hydrated Skip: **${hydratedSameDaySkipCount}**) | **Live**: **${fetchedCount}** | **Stamped Stubs**: **${stampedStubCount}** | **Same-Day Attempt Skip**: **${sameDayAttemptSkippedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 || skippedSameDayCount > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if (shouldFailVelocitySliceExit({
    phase1aFailed: phase1aFailedB,
    softWallClockHit,
    transientDeferredCount,
    assignedPinCount: allPins.length,
    enrichedCount: enrichedList.length,
    aborted: Boolean(signal?.aborted)
  })) process.exitCode = 1;
}
