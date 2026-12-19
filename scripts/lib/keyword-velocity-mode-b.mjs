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
import { resolveFleetRunToken } from './fleet-matrix.mjs';
import { appendStepSummary } from './fleet-runner.mjs';
import { resolveKeywordCampaignSwitches } from './keyword-fleet-dispatch-queries.mjs';
import {
  runPhase1ASerpBatch,
  pollPhase1ABarrier,
  runStage1ExpansionSafe,
  inspectAndFlushVelocitySlice
} from './keyword-velocity-pools.mjs';

export async function runSingleKeywordPartitionMode({ sql, signal = null, cfg }) {
  const {
    workerIndex, workerTotal, targetKeyword, keywordIdInput, workspaceIdInput,
    hasExplicitKeywordIdsEnv = false, keywordIdsInput = [], serpKeywordIdsInput = keywordIdsInput,
    hasExplicitAllKeywordIdsEnv = false, allKeywordIdsInput = [], velocityKeywordIdsInput = allKeywordIdsInput,
    runExpansion = false, hasExplicitExpansionIdsEnv = false, expansionKeywordIdsInput = [], expansionCountry = 'US',
    cookie, stepSummaryPath, explicitMaxSerpPins, maxCatalogInspect, enableSerpHarvest
  } = cfg;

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

  const runToken = resolveFleetRunToken(process.env);
  const kwRedactCtx = { keywords: kwRow?.keyword ? [kwRow.keyword] : [] };

  let phase1aFailedB = false;
  let phase1aBarrierTimedOutB = false;
  if (effectiveSerpHarvest && !signal?.aborted) {
    if (workerIndex === 0) {
      const batchRes = await runPhase1ASerpBatch(sql, [kwRow.id], {
        concurrency: 1, runToken, cookie, explicitMaxSerpPins,
        explicitWorkspaceId: workspaceIdInput, redactCtx: kwRedactCtx, signal
      });
      phase1aFailedB = batchRes.allFailed;
    } else if (workerTotal > 1) {
      const barrierPollSql = sql?.noRetry || sql;
      const barrierCleared = await pollPhase1ABarrier({
        signal,
        totalKeywords: 1,
        logClear: false,
        checkPending: async () => {
          const rows = await withDbRetry(() => barrierPollSql`
            SELECT COALESCE(
              CASE WHEN (metadata->'phase1a_runs'->${runToken}->>'completed_at') IS NOT NULL THEN ${runToken} ELSE NULL END,
              metadata->>'phase1a_completed_token'
            ) AS barrier_token
            FROM tracked_keywords WHERE id = ${kwRow.id}
          `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
          return rows?.[0]?.barrier_token === runToken ? 0 : -1;
        }
      });
      if (!barrierCleared && !signal?.aborted) {
        phase1aBarrierTimedOutB = true;
        console.warn(`[Phase 1A] Mode B worker ${workerIndex + 1}/${workerTotal} proceeding into Phase 1B after barrier timeout for Keyword #${kwRow.id} (token: ${runToken}).`);
      }
    }
  }

  if (hasExpansionWork && !signal?.aborted) {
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

  if (signal?.aborted) return;
  if (!velocityAllowed) {
    console.log(`[Phase 1B] Velocity tracking disabled for ${redactKeyword(kwRow.keyword, { id: kwRow.id })}. Skipping Phase 1B.`);
    return;
  }
  if (workerTotal > 1 && workerIndex > 0) await sleep(Math.min(1200, workerIndex * 60));

  const phase1bSqlB = sql?.noRetry || sql;
  let allPins = await withDbRetry(() => phase1bSqlB`
    SELECT DISTINCT ON (ksp.pin_id)
      ksp.pin_id, ksp.keyword_id, ksp.rank_position, ksp.last_known_rank, ksp.guest_rank_position, ksp.last_known_guest_rank,
      ump.creator_username, ump.board_name, ump.description, ump.alt_text, ump.dominant_color,
      ump.comment_count, ump.share_count,
      ump.save_count, ump.repin_count, ump.daily_save_velocity,
      ump.created_at_pinterest, ump.creation_method,
      ump.is_hydrated, ump.is_hydrated AS is_deep_hydrated,
      ump.last_scraped_at, ump.visual_annotations, ump.image_signature,
      ump.board_id, ump.board_url, ump.is_repin, ump.root_age_verified, ump.root_pin_id,
      ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
      ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kwRow.id}
      AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
      AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
      AND ${liveMasterPinPredicateSql(phase1bSqlB, 'ump')}
      AND ${shardModSql(phase1bSqlB, 'ksp.pin_id', workerIndex, workerTotal)}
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

  const { enrichedList, unifiedDbSynced, cachedCount, fetchedCount, deadCount } = await inspectAndFlushVelocitySlice({
    sql, pins: allPins, context: kwRow,
    sliceLabel: `Keyword Slice ${workerIndex + 1}/${workerTotal}`,
    workspaceId: workspaceIdInput, logPrefix: '[Mode B]', defaultKeywordId: kwRow.id, signal
  });
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedList.length} pins | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL.`);

  if (stepSummaryPath) {
    let md = `### 🧩 Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
    md += `- **Keyword**: \`Keyword #${kwRow.id}\`\n`;
    if (phase1aBarrierTimedOutB) md += '- **Phase 1A Barrier**: ⚠️ Timed out waiting for worker 1; Phase 1B proceeded with available SERP pins\n';
    md += `- **Assigned Slice Pins**: **${allPins.length}** | **Cached**: **${cachedCount}** | **Live**: **${fetchedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 ? 'Yes' : 'No'}**\n\n`;
    appendStepSummary(md, stepSummaryPath);
  }

  if ((phase1aFailedB || (allPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
