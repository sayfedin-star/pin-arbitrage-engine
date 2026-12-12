/**
 * scripts/lib/keyword-velocity-mode-b.mjs
 *
 * Execution Mode B (`pin_partition`): Single-Keyword Pin-Slice Sharding (`< 210 LOC`).
 * Independently enforces `serp_crawl_enabled` (Phase 1A) and `velocity_tracking_enabled` (Phase 1B)
 * via explicit dispatch env flags or `resolveKeywordCampaignSwitches`.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { withDbRetry } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { sleep } from '../../src/core/pinterest/index.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import { shardModSql } from '../../src/lib/sql-guards.mjs';
import { buildUnifiedSyncList } from './keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './keyword-velocity-inspect.mjs';
import { runStage1ExpansionSlice } from './keyword-fleet-expansion.mjs';
import {
  classifyFatalSerpSqlError,
  stampPhase1ABarrierToken,
  runPhase1ASerpHarvestForKeyword
} from './keyword-velocity-db.mjs';
import { flushToUnifiedPostgres } from './keyword-velocity-flush.mjs';
import { resolveKeywordCampaignSwitches } from './keyword-fleet-dispatch-queries.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactKeyword, redactText } from '../../src/lib/ci-redaction.mjs';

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
  const serpAllowed = hasExplicitKeywordIdsEnv
    ? serpKeywordIdsInput.includes(Number(kwRow.id))
    : Boolean(sw?.serpAllowed);
  const effectiveSerpHarvest = Boolean(enableSerpHarvest && serpAllowed);
  const velocityAllowed = hasExplicitAllKeywordIdsEnv
    ? velocityKeywordIdsInput.includes(Number(kwRow.id))
    : Boolean(sw?.velocityAllowed);

  const hasExpansionWork = Boolean(
    runExpansion &&
    workspaceIdInput &&
    (expansionKeywordIdsInput.includes(Number(kwRow.id)) || (!hasExplicitExpansionIdsEnv && workerIndex === 0))
  );

  if (!effectiveSerpHarvest && !velocityAllowed && !hasExpansionWork) {
    console.log(`[Mode B] SERP harvest, velocity tracking, and expansion are disabled for ${redactKeyword(kwRow.keyword, { id: kwRow.id })}. Exiting cleanly.`);
    return;
  }

  const runToken = String(
    process.env.CRAWL_RUN_ID ||
    (process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT || '1'}` : null) ||
    `bucket_${Math.floor(Date.now() / 600000)}`
  );

  let phase1aFailedB = false;
  if (effectiveSerpHarvest && !signal?.aborted) {
    if (workerIndex === 0) {
      const effectiveToken = crypto.randomUUID();
      let fatalSerpDbErrB = null;
      const modeBCookieCache = new Map();
      try {
        const { crawlRes: res, dynamicMaxTopN, syncRes, syncWarning } = await runPhase1ASerpHarvestForKeyword(sql, kwRow.id, {
          cookie,
          explicitMaxSerpPins,
          leaseToken: effectiveToken,
          explicitWorkspaceId: workspaceIdInput,
          cookieCache: modeBCookieCache,
          resolveWorkspaceCookie: true
        });
        if (res && res.success === false && !res.in_progress) {
          phase1aFailedB = true;
          console.error(`[Phase 1A] Lead Runner SERP FAILED/SOFT_BLOCKED for Keyword ID ${kwRow.id}: reason=${res.reason || 'zero_organic_results'}, e1_tokens=${res.e1_token_count || 0}, promoted=${res.promoted_count || 0}`);
        } else {
          if (syncWarning) console.warn(`[Phase 1A] Keyword ID ${kwRow.id} Top-N campaign sync warning: ${syncWarning}`);
          const topNSyncMsg = syncRes.campaigns > 0 ? ` | synced ${syncRes.synced} Top-N pin(s) across ${syncRes.campaigns} campaign(s)` : '';
          const authCount = Number(res?.crawled_pins || 0);
          const guestCount = Number(res?.guest_pins_count || 0) + Number(res?.unresolved_guest_count || 0);
          console.log(`[Phase 1A] Lead Runner Dual-SERP ingest complete: auth=${authCount}, guest=${guestCount}, promoted=${res?.promoted_count || 0} ${dynamicMaxTopN !== null ? `(max_serp_top_n=${dynamicMaxTopN})` : ''}${topNSyncMsg}`.trim());
        }
      } catch (err) {
        phase1aFailedB = true;
        const isFatalSqlError = classifyFatalSerpSqlError(err);
        console.warn(`[Phase 1A] Lead Runner SERP error (code=${err?.code || 'N/A'}):`, redactSecrets(redactText(err?.message || String(err), { keywords: kwRow?.keyword ? [kwRow.keyword] : [] })));
        if (isFatalSqlError) fatalSerpDbErrB = err;
      } finally {
        try {
          await stampPhase1ABarrierToken(sql, kwRow.id, runToken, effectiveToken);
        } catch (barrierErr) {
          console.warn(`[Worker 0] Phase 1A barrier token update failed: ${redactSecrets(redactText(barrierErr?.message || String(barrierErr)))}`);
        }
      }
      if (fatalSerpDbErrB) throw new Error(`[Phase 1A Fatal DB Error] ${fatalSerpDbErrB.message}`);
    } else if (workerTotal > 1) {
      const barrierStart = Date.now();
      const barrierDeadline = barrierStart + 150000;
      const barrierPollSql = sql?.noRetry || sql;
      while (Date.now() < barrierDeadline && !signal?.aborted) {
        const pollDelayMs = (Date.now() - barrierStart) < 10_000 ? 500 : 1000;
        try {
          const rows = await withDbRetry(() => barrierPollSql`
            SELECT COALESCE(
              CASE WHEN (metadata->'phase1a_runs'->${runToken}->>'completed_at') IS NOT NULL THEN ${runToken} ELSE NULL END,
              metadata->>'phase1a_completed_token'
            ) AS barrier_token
            FROM tracked_keywords WHERE id = ${kwRow.id}
          `, { maxRetries: 2, baseDelayMs: 300, maxDelayMs: 1200 });
          if (rows?.[0]?.barrier_token === runToken) break;
        } catch (pollErr) {
          console.warn(`  [Phase 1A Sync] Transient barrier poll warning: ${redactSecrets(redactText(pollErr?.message || String(pollErr)))}`);
        }
        await sleep(pollDelayMs);
      }
    }
  }

  if (hasExpansionWork && !signal?.aborted) {
    try {
      const expRes = await runStage1ExpansionSlice(sql, {
        expansionKeywords: [kwRow],
        workspaceId: workspaceIdInput,
        folderId: null,
        country: expansionCountry,
        signal
      });
      if (expRes) {
        console.log(`[Phase 1A-Exp] Worker ${workerIndex + 1}/${workerTotal}: upserted=${expRes.total_upserted} (typeahead=${expRes.typeahead_upserted}, interest=${expRes.interest_upserted}, trends=${expRes.trends_upserted})`);
      }
    } catch (expErr) {
      if (isFatalPgSqlError(expErr)) throw expErr;
      console.warn(`[Phase 1A-Exp] Worker ${workerIndex + 1}/${workerTotal} expansion warning: ${redactSecrets(redactText(expErr?.message || String(expErr), { keywords: kwRow?.keyword ? [kwRow.keyword] : [] }))}`);
    }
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
      ump.last_scraped_at, ump.visual_annotations, ump.image_signature, ump.metadata, ump.title, COALESCE(ump.clean_domain, ump.domain, '') AS domain, ump.destination_url, ump.image_url,
      ksp.crawled_at, ksp.updated_at, ksp.is_displaced,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN ump.save_count ELSE NULL END AS baseline_day_saves,
      CASE WHEN ump.last_scraped_at IS NOT NULL AND (ump.last_scraped_at AT TIME ZONE 'UTC')::date < (NOW() AT TIME ZONE 'UTC')::date THEN (ump.last_scraped_at AT TIME ZONE 'UTC')::date ELSE NULL END AS baseline_day_date
    FROM keyword_serp_positions ksp
    JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${kwRow.id}
      AND (${workspaceIdInput}::int IS NULL OR ksp.workspace_id = ${workspaceIdInput})
      AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
      AND ${liveMasterPinPredicateSql(phase1bSqlB, 'ump', { hasVelocityColumn: true })}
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
    if (rA !== rB) return rA - rB;
    return String(a.pin_id).localeCompare(String(b.pin_id));
  });

  if (maxCatalogInspect > 0) {
    const perWorkerCap = Math.max(1, Math.ceil(maxCatalogInspect / workerTotal));
    if (allPins.length > perWorkerCap) allPins = allPins.slice(0, perWorkerCap);
  }
  if (allPins.length === 0) {
    if (phase1aFailedB && !signal?.aborted) process.exitCode = 1;
    return;
  }

  const wsSettingsB = workspaceIdInput
    ? await getWorkspaceSettings(sql, workspaceIdInput).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn(`[Mode B] Workspace ${workspaceIdInput} settings lookup warning:`, redactSecrets(err?.message || String(err)));
        return null;
      })
    : null;
  const enrichedList = await inspectPinsConcurrently(allPins, kwRow, `Keyword Slice ${workerIndex + 1}/${workerTotal}`, {
    signal,
    emptyAnnotationRetryEnabled: wsSettingsB?.empty_annotation_retry_enabled ?? true,
    emptyAnnotationRetryDays: wsSettingsB?.empty_annotation_retry_days ?? 7
  });
  const unifiedDbSynced = await flushToUnifiedPostgres(buildUnifiedSyncList(allPins, enrichedList, kwRow.id), kwRow, signal, { sql, workspaceId: workspaceIdInput });
  console.log(`\n✅ Slice ${workerIndex + 1}/${workerTotal} Complete: Inspected ${enrichedList.length} pins | Flushed ${unifiedDbSynced} chunk(s) to Unified PostgreSQL.`);

  if (stepSummaryPath) {
    try {
      const cachedCount = enrichedList.filter((p) => p.from_hydration_cache).length;
      const fetchedCount = enrichedList.filter((p) => !p.from_hydration_cache).length;
      const deadCount = enrichedList.filter((p) => p.is_deleted).length;
      let md = `### 🧩 Runner Slice ${workerIndex + 1}/${workerTotal} Summary\n\n`;
      md += `- **Keyword**: \`Keyword #${kwRow.id}\`\n`;
      md += `- **Assigned Slice Pins**: **${allPins.length}** | **Cached**: **${cachedCount}** | **Live**: **${fetchedCount}** | **Dead/404**: **${deadCount}** | **Synced**: **${unifiedDbSynced > 0 ? 'Yes' : 'No'}**\n\n`;
      fs.appendFileSync(stepSummaryPath, md, 'utf8');
    } catch (_) {}
  }

  if ((phase1aFailedB || (allPins.length > 0 && enrichedList.length === 0)) && !signal?.aborted) process.exitCode = 1;
}
