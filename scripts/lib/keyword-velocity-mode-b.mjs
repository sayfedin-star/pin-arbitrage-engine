/**
 * scripts/lib/keyword-velocity-mode-b.mjs
 *
 * Execution Mode B (`pin_partition`): Single-Keyword Pin-Slice Sharding.
 * Independently enforces `serp_crawl_enabled` (Phase 1A) and `velocity_tracking_enabled` (Phase 1B)
 * via explicit dispatch env flags or `resolveKeywordCampaignSwitches`.
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { PHASE1A_PARETO_POLICY } from '../../src/lib/cookie-runtime-policy.mjs';
import { redactKeyword } from '../../src/lib/ci-redaction.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { resolveKeywordCampaignSwitches } from './keyword-fleet-dispatch-queries.mjs';
import {
  runPhase1ASerpBatch,
  runStage1ExpansionSafe
} from './keyword-velocity-pools.mjs';
import { shouldFailVelocitySliceExit } from './keyword-velocity-phase1b.mjs';
import { runPhase1BDynamicQueueWorker } from './phase1b-work-batches.mjs';
import { resolvePhase1BEmptyAnnotationRetryConfig } from './keyword-velocity-hydrate.mjs';

const isTestEnv = () => process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);

export async function runSingleKeywordPartitionMode({ sql, signal = null, cfg }) {
  const {
    fleetPhase = 'all',
    workerIndex, workerTotal, targetKeyword, keywordIdInput, workspaceIdInput,
    hasExplicitKeywordIdsEnv = false, keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    hasExplicitAllKeywordIdsEnv = false, allKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput,
    runExpansion = false, hasExplicitExpansionIdsEnv = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    cookie, stepSummaryPath, explicitMaxSerpPins, enableSerpHarvest
  } = cfg;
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
        concurrency: PHASE1A_PARETO_POLICY.concurrency, cookie, explicitMaxSerpPins,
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
  if (workerTotal > 1 && workerIndex > 0 && !isTestEnv()) {
    await sleepAbortable(Math.min(15_000, workerIndex * 850), signal).catch((err) => {
      if (!signal?.aborted) throw err;
    });
  }
  if (signal?.aborted) return;

  const retryConfig = await resolvePhase1BEmptyAnnotationRetryConfig(sql, { workspaceId: workspaceIdInput, logPrefix: '[Mode B]' });
  const {
    assignedPinCount = 0, enrichedCount = 0, unifiedDbSynced = 0, cachedCount = 0, fetchedCount = 0, deadCount = 0,
    terminalSkippedCount = 0, skippedSameDayCount = 0, sameDayAttemptSkippedCount = 0, stampedStubCount = 0,
    transientDeferredCount = 0, softWallClockHit = false, remainingCount = 0, batchesClaimed = 0
  } = await runPhase1BDynamicQueueWorker({
    sql, mode: 'pin_partition', cfg, context: kwRow,
    sliceLabel: `Keyword Slice ${workerIndex + 1}/${workerTotal}`,
    logPrefix: '[Mode B]', workspaceId: workspaceIdInput,
    defaultKeywordId: kwRow.id, scopedKeywordIds: [kwRow.id],
    includeStandalonePools: false, retryConfig, signal,
    hydrationScope: { includeSerpKeywordIds: false }
  });
  if (assignedPinCount === 0) {
    if (phase1aFailedB && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const hydratedSameDaySkipCount = Math.max(0, skippedSameDayCount - sameDayAttemptSkippedCount);
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedCount} pins across ${batchesClaimed} batch(es) (hydrated same-day skipped: ${hydratedSameDaySkipCount}, stamped stubs: ${stampedStubCount}, attempt-skipped: ${sameDayAttemptSkippedCount}) | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL${softWallClockHit ? ` [soft-wall-clock: ${remainingCount} deferred]` : ''}${transientDeferredCount > 0 ? ` [pidgets-deferred: ${transientDeferredCount}]` : ''}.`);

  if (stepSummaryPath) {
    let md = `### 🧩 Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    md += `- **Keyword**: \`Keyword #${kwRow.id}\`\n`;
    if (softWallClockHit) md += `- **Phase 1B Soft Wall-Clock**: ⏱️ Cleanly exited at 80m budget (**${remainingCount}** pins deferred)\n`;
    if (transientDeferredCount > 0) md += `- **Phase 1B Transient Deferrals**: ⚠️ **${transientDeferredCount}** Pidgets pin(s) deferred to bounded resume\n`;
    md += `- **Assigned Slice Pins**: **${assignedPinCount}** (Batches: **${batchesClaimed}**) | **Cached**: **${cachedCount}** (Same-Day Hydrated Skip: **${hydratedSameDaySkipCount}**) | **Live**: **${fetchedCount}** | **Stamped Stubs**: **${stampedStubCount}** | **Same-Day Attempt Skip**: **${sameDayAttemptSkippedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 || skippedSameDayCount > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if (shouldFailVelocitySliceExit({
    phase1aFailed: phase1aFailedB,
    softWallClockHit,
    transientDeferredCount,
    assignedPinCount,
    enrichedCount,
    deadCount,
    terminalSkippedCount,
    aborted: Boolean(signal?.aborted)
  })) process.exitCode = 1;
}
