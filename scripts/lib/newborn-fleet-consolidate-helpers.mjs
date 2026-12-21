/**
 * scripts/lib/newborn-fleet-consolidate-helpers.mjs
 *
 * Stage 2 Newborn Fleet DB-run consolidation, completed-only cadence protection,
 * server-PAT auto-resume trigger, and executive telemetry markdown rendering (`<= 340 NL`).
 */

import { invalidateWorkspaceEdgeCache, redactSecrets } from '../../src/http/security-and-response.mjs';
import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { refreshFolderSummaryStats } from '../../src/modules/keywords/folder-summary-stats.mjs';
import { stampAutomationRunTimestamp } from '../../src/modules/newborn/settings.mjs';
import { advanceNewbornCadenceAfterRun } from '../../src/modules/newborn/cadence-store.mjs';
import { getRunWorkItemSummary, markWorkItemsCompleted } from '../../src/modules/newborn/work-items-repo.mjs';
import { MAX_NEWBORN_RESUME_ATTEMPTS } from '../../src/modules/newborn/run-resume-service.mjs';
import { isPlainObject } from './fleet-matrix.mjs';
import { parsePositiveInt } from './newborn-fleet-dispatch.mjs';
import {
  triggerServerPatAutoResume,
  triggerScheduledRehuntChain,
  buildNewbornTelemetryMarkdown
} from './newborn-fleet-consolidate-io.mjs';

export { buildNewbornTelemetryMarkdown };

const FINISHED_SHARD_STATUSES = new Set(['completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled']);

function summarizeRunConsolidationStatus(runRow, {
  shardsTotal, shardsCompleted, shardsFailed, anyRateLimited, anyPartialTimeout, partialTimeoutShards,
  hasPendingWorkItems, pendingWorkItemsCount, totalScrolled, verifiedWinners, goldenCount
}) {
  if (runRow.cancel_requested_at || runRow.status === 'cancelled') {
    return {
      finalStatus: 'cancelled',
      stopReason: 'operator_cancelled',
      finalDetail: `Fleet run cancelled (${shardsCompleted}/${shardsTotal} shards completed, ${verifiedWinners} winners saved).`
    };
  }
  if (shardsCompleted === 0 && !anyPartialTimeout) {
    return {
      finalStatus: 'failed',
      stopReason: shardsFailed > 0 ? 'all_shards_failed' : 'zero_shards_completed',
      finalDetail: shardsFailed > 0
        ? `Fleet run failed across ${shardsFailed}/${shardsTotal} shards.`
        : `Fleet run failed (0/${shardsTotal} shards completed).`
    };
  }
  if (anyRateLimited) {
    return {
      finalStatus: 'partial_rate_limited',
      stopReason: 'pinterest_rate_limit_circuit_open',
      finalDetail: `Fleet finished with rate-limit salvage (${shardsCompleted}/${shardsTotal} shards, ${totalScrolled} scrolled -> ${verifiedWinners} winners).`
    };
  }
  if (anyPartialTimeout) {
    return {
      finalStatus: 'partial',
      stopReason: 'worker_wall_clock_budget',
      finalDetail: `Fleet paused at worker wall-clock budget (${partialTimeoutShards}/${shardsTotal} shard${partialTimeoutShards === 1 ? '' : 's'} timed out cleanly, ${totalScrolled} scrolled -> ${verifiedWinners} winners).`
    };
  }
  if (shardsFailed > 0 || shardsCompleted < shardsTotal || hasPendingWorkItems) {
    return {
      finalStatus: 'partial',
      stopReason: shardsFailed > 0
        ? 'partial_shard_failures'
        : (hasPendingWorkItems ? 'pending_work_items_remaining' : 'incomplete_shards'),
      finalDetail: hasPendingWorkItems
        ? `Fleet finished partially (${shardsCompleted}/${shardsTotal} shards, ${pendingWorkItemsCount} pending items remaining, ${verifiedWinners} winners).`
        : `Fleet finished partially (${shardsCompleted}/${shardsTotal} shards completed, ${shardsFailed} failed, ${verifiedWinners} winners).`
    };
  }
  return {
    finalStatus: 'completed',
    stopReason: null,
    finalDetail: `Fleet completed (${shardsCompleted}/${shardsTotal} shards, ${totalScrolled} scrolled -> ${verifiedWinners} winners, ${goldenCount} golden).`
  };
}

async function computePerKeywordNetNewMap(sql, { runId, workspaceId, completedKeywords }) {
  const out = new Map();
  if (typeof sql !== 'function' || !Array.isArray(completedKeywords) || completedKeywords.length === 0) return out;
  const rows = await sql`
    WITH net_new_pins AS (
      SELECT
        rc.pin_id,
        LOWER(BTRIM(COALESCE(rc.seed_query, ''))) AS seed_q,
        LOWER(BTRIM(COALESCE(wnp.metadata->>'root_seed_query', ''))) AS root_q,
        rc.matched_queries
      FROM newborn_run_candidates rc
      JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = rc.workspace_id AND wnp.pin_id = rc.pin_id
      WHERE rc.run_id = ${runId}
        AND rc.workspace_id = ${workspaceId}
        AND wnp.first_run_id = ${runId}
        AND COALESCE(wnp.stage, 'discovered') <> 'discarded'
    )
    SELECT kw, COUNT(DISTINCT nnp.pin_id)::int AS net_new_count
    FROM UNNEST(${completedKeywords}::text[]) AS kw
    JOIN net_new_pins nnp
      ON nnp.seed_q = kw
      OR nnp.root_q = kw
      OR (jsonb_typeof(nnp.matched_queries) = 'array' AND nnp.matched_queries ? kw)
    GROUP BY kw;
  `;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const k = String(r?.kw || '').trim().toLowerCase();
    if (k) out.set(k, Number(r.net_new_count || 0));
  }
  return out;
}

export async function consolidateNewbornDbRun(sql, { runId, requestedWid, nowMs, env = process.env, fetchImpl = null } = {}) {
  let wid = requestedWid;
  let consolidatedRun = null;

  if (runId && sql && typeof sql === 'function') {
    const [runRow] = await sql`
      SELECT
        id, workspace_id, folder_id, run_type, status, cancel_requested_at, shards_total, shards_completed, shards_failed,
        seed_queries, selected_keywords, config_snapshot, surfaces_used, telemetry, candidates_discovered, candidates_qualified, golden_pins_count, rookie_creators_count
      FROM newborn_runs
      WHERE id = ${runId}
      LIMIT 1;
    `;
    if (runRow) {
      wid = parsePositiveInt(runRow.workspace_id) || wid;
      if (wid === null) {
        throw new RangeError(`newborn_runs #${runId} has missing/invalid workspace_id; refusing to default to workspace 1.`);
      }
      const existingTelemetry = isPlainObject(runRow.telemetry) ? runRow.telemetry : {};
      const shardsMap = isPlainObject(existingTelemetry.shards) ? existingTelemetry.shards : {};
      const shardEntries = Object.values(shardsMap).filter(isPlainObject);

      const totals = { scrolled_pins: 0, matched_repins: 0, db_pre_hydrated: 0, hydrated_pins: 0, dismissed_skipped: 0, already_known_skipped: 0, net_new_pins: 0 };
      let anyRateLimited = false;
      let anyPartialTimeout = false;
      let partialTimeoutShards = 0;
      let telemetryFinishedShards = 0;
      let totalKeywordsCompleted = 0;
      let totalKeywordsRemaining = 0;
      const mergedSurfacesSet = new Set((Array.isArray(runRow.surfaces_used) ? runRow.surfaces_used : []).map((s) => String(s || '').trim()).filter(Boolean));
      for (const s of shardEntries) {
        for (const k of Object.keys(totals)) totals[k] += Number(s[k] || 0);
        const shardStatus = String(s.status || '').trim();
        if (FINISHED_SHARD_STATUSES.has(shardStatus)) telemetryFinishedShards++;
        if (shardStatus === 'partial_rate_limited') anyRateLimited = true;
        if (shardStatus === 'partial_timeout' || s.partial_timeout === true || s.stop_reason === 'worker_wall_clock_budget') {
          anyPartialTimeout = true;
          partialTimeoutShards++;
        }
        if (s.keywords_completed != null) totalKeywordsCompleted += Math.max(0, Number(s.keywords_completed) || 0);
        if (s.keywords_remaining != null) totalKeywordsRemaining += Math.max(0, Number(s.keywords_remaining) || 0);
        for (const surf of (Array.isArray(s.surfaces_used) ? s.surfaces_used : [])) {
          const cleanSurf = String(surf || '').trim();
          if (cleanSurf) mergedSurfacesSet.add(cleanSurf);
        }
      }
      const mergedSurfaces = Array.from(mergedSurfacesSet);
      if (shardEntries.length === 0) totals.scrolled_pins = Number(runRow.candidates_discovered || 0);

      const [authRows, workItemSummary] = await Promise.all([
        sql`
          SELECT
            COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded')::int AS verified_winners,
            COUNT(*) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded' AND wnp.is_golden_pin = TRUE)::int AS golden_pins_count,
            COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(COALESCE(wnp.metadata->>'effective_creator_username', ump.origin_creator_username, ump.pinner_username, ump.creator_username, ''))), ''), rc.pin_id)) FILTER (WHERE rc.qualified_in_run = TRUE AND COALESCE(wnp.stage, 'discovered') <> 'discarded' AND wnp.is_rookie_outlier = TRUE)::int AS rookie_creators_count,
            COUNT(*) FILTER (WHERE wnp.first_run_id = ${runId} AND COALESCE(wnp.stage, 'discovered') <> 'discarded')::int AS db_net_new_pins
          FROM newborn_run_candidates rc
          LEFT JOIN workspace_newborn_pins wnp ON wnp.workspace_id = rc.workspace_id AND wnp.pin_id = rc.pin_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          WHERE rc.run_id = ${runId} AND rc.workspace_id = ${wid};
        `,
        getRunWorkItemSummary(sql, { runId, workspaceId: wid }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          return {
            total_work_items: 0, pending_work_items: 0, completed_work_items: 0,
            completed_keywords_count: 0, pending_keywords_count: 0,
            completed_pivots_count: 0, pending_pivots_count: 0, completed_keywords: []
          };
        })
      ]);
      const authCounts = Array.isArray(authRows) ? authRows[0] : null;
      const verifiedWinners = Number(authCounts?.verified_winners ?? runRow.candidates_qualified ?? 0);
      const goldenCount = Number(authCounts?.golden_pins_count ?? runRow.golden_pins_count ?? 0);
      const rookieCreatorsCount = Number(authCounts?.rookie_creators_count ?? runRow.rookie_creators_count ?? 0);
      const effectiveNetNewPins = Number(authCounts?.db_net_new_pins ?? totals.net_new_pins);
      const shardsTotal = Math.max(1, Number(runRow.shards_total) || shardEntries.length || 1);
      const shardsCompleted = Math.max(Number(runRow.shards_completed || 0), telemetryFinishedShards);
      const shardsFailed = Number(runRow.shards_failed || 0);
      const allRunKeywords = Array.isArray(runRow.selected_keywords) && runRow.selected_keywords.length > 0
        ? runRow.selected_keywords
        : (Array.isArray(runRow.seed_queries) ? runRow.seed_queries : []);
      const snapshotStrategy = isPlainObject(runRow.config_snapshot) ? (runRow.config_snapshot?.shard_plan?.strategy || null) : null;
      if (
        snapshotStrategy === 'multi_dimensional' && !runRow.cancel_requested_at && !anyPartialTimeout && !anyRateLimited &&
        shardsFailed === 0 && shardsCompleted >= shardsTotal &&
        workItemSummary.pending_keywords_count > 0 && workItemSummary.pending_pivots_count === 0 && allRunKeywords.length > 0
      ) {
        await markWorkItemsCompleted(sql, { runId, workspaceId: wid, items: allRunKeywords.map((k) => ({ item_kind: 'keyword', item_key: k })) });
        const mergedDone = Array.from(new Set([...workItemSummary.completed_keywords, ...allRunKeywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean)]));
        workItemSummary.pending_work_items = Math.max(0, workItemSummary.pending_work_items - workItemSummary.pending_keywords_count);
        workItemSummary.completed_work_items += workItemSummary.pending_keywords_count;
        workItemSummary.completed_keywords_count = mergedDone.length;
        workItemSummary.pending_keywords_count = 0;
        workItemSummary.completed_keywords = mergedDone;
      }
      const hasPendingWorkItems = workItemSummary.total_work_items > 0 && workItemSummary.pending_work_items > 0;
      const effCompletedKw = workItemSummary.total_work_items > 0 ? workItemSummary.completed_keywords_count : totalKeywordsCompleted;
      const effPendingKw = workItemSummary.total_work_items > 0 ? workItemSummary.pending_keywords_count : totalKeywordsRemaining;

      const { finalStatus, stopReason, finalDetail } = summarizeRunConsolidationStatus(runRow, {
        shardsTotal, shardsCompleted, shardsFailed, anyRateLimited, anyPartialTimeout, partialTimeoutShards,
        hasPendingWorkItems, pendingWorkItemsCount: workItemSummary.pending_work_items,
        totalScrolled: totals.scrolled_pins, verifiedWinners, goldenCount
      });
      const currentResumeAttempt = Math.max(0, Math.floor(Number(existingTelemetry.resume_attempt || 0)));
      const mergedTelemetry = {
        ...existingTelemetry,
        stop_reason: stopReason,
        resume_attempt: currentResumeAttempt,
        ...(workItemSummary.total_work_items > 0 ? {
          work_items: {
            total: workItemSummary.total_work_items,
            completed: workItemSummary.completed_work_items,
            pending: workItemSummary.pending_work_items,
            completed_keywords: workItemSummary.completed_keywords_count,
            pending_keywords: workItemSummary.pending_keywords_count,
            completed_pivots: workItemSummary.completed_pivots_count,
            pending_pivots: workItemSummary.pending_pivots_count
          }
        } : {}),
        ...(anyPartialTimeout || hasPendingWorkItems ? { partial_timeout_shards: partialTimeoutShards, keywords_completed: effCompletedKw, keywords_remaining: effPendingKw } : {}),
        rookie_creators_count: rookieCreatorsCount,
        net_new_pins_count: effectiveNetNewPins,
        funnel: { ...(existingTelemetry.funnel || {}), ...totals, verified_winners: verifiedWinners, net_new_pins: effectiveNetNewPins },
        consolidated_at: new Date(nowMs).toISOString()
      };

      // Step 4 commits final status (including 'partial') FIRST before any auto-resume call
      await sql`
        UPDATE newborn_runs
        SET status = ${finalStatus}, progress_stage = ${finalStatus}, progress_detail = ${finalDetail}, progress_pct = 100,
            candidates_discovered = ${totals.scrolled_pins}, candidates_qualified = ${verifiedWinners},
            golden_pins_count = ${goldenCount}, rookie_creators_count = ${rookieCreatorsCount},
            surfaces_used = ${jsonbParam(sql, mergedSurfaces)}, telemetry = ${jsonbParam(sql, mergedTelemetry)}, completed_at = NOW()
        WHERE id = ${runId};
      `;

      // Advance cadence STRICTLY for `status = 'completed'` keywords with per-keyword net-new awareness
      const runTypeNorm = String(runRow.run_type || 'discovery').toLowerCase();
      const completedCadenceKeywords = workItemSummary.total_work_items > 0
        ? workItemSummary.completed_keywords
        : (finalStatus === 'completed' ? allRunKeywords : []);
      const isPartialOrRateLimited = finalStatus === 'partial' || finalStatus === 'partial_rate_limited';

      if (
        finalStatus !== 'failed' &&
        finalStatus !== 'cancelled' &&
        (runTypeNorm === 'discovery' || runTypeNorm === 'scheduled_rehunt') &&
        completedCadenceKeywords.length > 0
      ) {
        const netNewByKeyword = await computePerKeywordNetNewMap(sql, {
          runId, workspaceId: wid, completedKeywords: completedCadenceKeywords
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          return null;
        });
        await advanceNewbornCadenceAfterRun(sql, {
          workspaceId: wid,
          folderId: runRow.folder_id ?? null,
          seedQueries: completedCadenceKeywords,
          netNewPinsCount: effectiveNetNewPins,
          netNewByKeyword,
          preserveEmptyCyclesOnZero: isPartialOrRateLimited,
          explicitCompletedOnly: true,
          nowMs
        }).catch((cadenceErr) => {
          if (isFatalPgSqlError(cadenceErr)) throw cadenceErr;
          console.warn('[newborn-fleet-consolidate] advanceNewbornCadenceAfterRun warning:', redactSecrets(cadenceErr?.message || String(cadenceErr)));
        });
      }

      await stampAutomationRunTimestamp(sql, 'discovery', new Date(nowMs).toISOString(), { workspaceId: wid })
        .catch((stampErr) => {
          if (isFatalPgSqlError(stampErr)) throw stampErr;
          console.warn('[newborn-fleet-consolidate] stampAutomationRunTimestamp warning:', redactSecrets(stampErr?.message || String(stampErr)));
        });
      const targetFolderIds = runRow.folder_id ? [Number(runRow.folder_id)] : null;
      await refreshFolderSummaryStats(sql, wid, targetFolderIds, { chunkSize: 10 })
        .catch((statsErr) => {
          if (isFatalPgSqlError(statsErr)) throw statsErr;
          console.warn('[newborn-fleet-consolidate] refreshFolderSummaryStats warning:', redactSecrets(statsErr?.message || String(statsErr)));
        });
      await invalidateWorkspaceEdgeCache(wid, 'newborn');

      let autoResume = {
        eligible: false,
        triggered: false,
        resume_attempt: currentResumeAttempt,
        max_attempts: MAX_NEWBORN_RESUME_ATTEMPTS,
        pending_work_items: workItemSummary.pending_work_items
      };
      if (finalStatus === 'partial' && !runRow.cancel_requested_at && workItemSummary.pending_work_items > 0) {
        if (currentResumeAttempt < MAX_NEWBORN_RESUME_ATTEMPTS) {
          const resumeRes = await triggerServerPatAutoResume({ runId, workspaceId: wid, env, fetchImpl });
          autoResume = { ...autoResume, eligible: true, ...resumeRes };
        } else {
          autoResume.reason = 'resume_attempt_cap_reached';
        }
      }

      // Strictly AFTER terminal run status commit in PG16: chain next due scheduled_rehunt campaign
      let rehuntChain = { eligible: false, attempted: false, triggered: false };
      if (runTypeNorm === 'scheduled_rehunt' && !autoResume.triggered && finalStatus === 'completed') {
        const chainRes = await triggerScheduledRehuntChain({ workspaceId: wid, env, fetchImpl });
        rehuntChain = { eligible: true, ...chainRes };
      }

      consolidatedRun = {
        run_id: runId, status: finalStatus, stop_reason: stopReason,
        shards_total: shardsTotal, shards_completed: shardsCompleted, shards_failed: shardsFailed,
        ...(anyPartialTimeout || hasPendingWorkItems ? { partial_timeout_shards: partialTimeoutShards, keywords_completed: effCompletedKw, keywords_remaining: effPendingKw } : {}),
        scrolled_pins: totals.scrolled_pins, db_pre_hydrated: totals.db_pre_hydrated, hydrated_pins: totals.hydrated_pins,
        verified_winners: verifiedWinners, golden_pins_count: goldenCount, rookie_creators_count: rookieCreatorsCount,
        net_new_pins: effectiveNetNewPins, surfaces_used: mergedSurfaces, auto_resume: autoResume, rehunt_chain: rehuntChain
      };
    }
  }

  return { wid, consolidatedRun };
}
