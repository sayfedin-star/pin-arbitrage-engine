/**
 * src/modules/newborn/harvester-finalize.mjs
 *
 * Harvester Persistence, Auto-Enroll, Run Telemetry Finalization,
 * and Error Recovery Handlers (`< 360 LOC`).
 */

import { sanitizeForJsonb } from '../../utils.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { stampAutomationRunTimestamp } from './settings.mjs';
import { buildRelatedPinsStatus } from '../workspaces/context.mjs';
import { mergeCampaignPinGraphRules } from '../related-pins/rule-evaluator.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { evaluatePinAutoRules, buildNewbornCrossoverMatrix } from './intelligence.mjs';
import { upsertStagedCandidatesBatch } from './harvester-db.mjs';
import { advanceNewbornCadenceAfterRun } from './cadence-store.mjs';
import { isAbortError } from './harvester-surfaces.mjs';

function countRookieOutlierCreators(candidates = []) {
  const creators = new Set();
  let anonymousCount = 0;
  for (const c of (Array.isArray(candidates) ? candidates : [])) {
    if (!c?.is_rookie_outlier) continue;
    const uname = String(c.effective_creator_username || c.origin_creator_username || c.pinner_username || '').trim().toLowerCase();
    if (uname) creators.add(uname);
    else anonymousCount++;
  }
  return creators.size + anonymousCount;
}

/**
 * Persists verified candidates (UMP-first -> `workspace_newborn_pins` -> `newborn_run_candidates`),
 * auto-enrolls tracked creator pins, runs auto-promotions, and updates `newborn_runs` telemetry/status.
 * Enforces `chk_nr_status`: `newborn_runs.status` uses `'partial'` on wall-clock timeout (NEVER `'partial_timeout'`),
 * while per-shard `telemetry.shards[shardKey].status` records `'partial_timeout'`.
 */
export async function finalizeHarvestPipeline(ctx) {
  const {
    sql, router, settings, wsSettings, folderPinGraphRules, wid, runRowId,
    numericFolderId, numericClusterId, runType, nowMs,
    signal, isShardMode, numericShardIndex, numericShardTotal, cleanSeeds, resolveRootPin,
    maxAge, minRepinsGate, minSavesGate, funnel, state, surfacesExecuted, surfaceDiagnostics,
    discoveredTrends, freshBoardsDiscovered, verifiedQualified, discardedInMemoryCount,
    autoWatchlistedCount, alreadyPersisted = false, persistedSummary = null, onProgress, onAutoPromotePins
  } = ctx;

  let persistedCandidates = verifiedQualified;
  let netNewPinsCount = Number(persistedSummary?.netNewPinsCount || 0);
  let creatorTrackedEnrolledCount = Number(persistedSummary?.creatorTrackedEnrolledCount || 0);
  let autoPromotedCount = Number(persistedSummary?.autoPromotedCount || 0);
  const mergedGraphRules = mergeCampaignPinGraphRules(wsSettings?.pin_graph_rules || {}, folderPinGraphRules);
  const relatedPinsStatus = buildRelatedPinsStatus(mergedGraphRules, { enabledOverride: false });

  if (!alreadyPersisted) {
    if (sql && typeof sql === 'function' && persistedCandidates.length > 0) {
      const upRes = await upsertStagedCandidatesBatch(sql, persistedCandidates, {
        runId: runRowId,
        folderId: numericFolderId,
        sourceKeywordId: ctx.sourceKeywordId ?? ctx.numericSourceKeywordId ?? null,
        rootSeedQuery: ctx.rootSeedQuery ?? null,
        workspaceId: wid,
        nowMs
      });
      persistedCandidates = upRes.rows;
      netNewPinsCount = Number(upRes.net_new_count || 0);
      state.dismissedSkippedCount = Number(state.dismissedSkippedCount || 0) + Number(upRes.discarded_skipped_count || 0);

      const enrollRes = await autoEnrollCreatorTrackedPinsBatch(sql, {
        workspaceId: wid,
        items: persistedCandidates,
        enrollmentSource: 'auto_newborn',
        sourceFolderId: numericFolderId
      }).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn('[newborn/harvester] autoEnrollCreatorTrackedPinsBatch warning:', redactSecrets(err?.message || String(err)));
        return { enrolled_count: 0 };
      });
      creatorTrackedEnrolledCount = Number(enrollRes?.enrolled_count || 0);
    }

    if (settings.automation.auto_track_enabled && !state.cancelledTriggered) {
      const promotablePinIds = persistedCandidates
        .filter((c) => c.stage !== 'promoted' && c.stage !== 'discarded')
        .filter((c) => evaluatePinAutoRules(c, settings).meets_promotion)
        .map((c) => c.pin_id);
      if (promotablePinIds.length > 0 && typeof onAutoPromotePins === 'function') {
        const promoRes = await onAutoPromotePins(promotablePinIds, settings);
        autoPromotedCount += Number(promoRes?.promoted_count || 0);
      }
    }
  }

  const qualifiedCount = persistedSummary?.qualifiedCount !== undefined
    ? Number(persistedSummary.qualifiedCount)
    : persistedCandidates.length;
  const goldenPinsCount = persistedSummary?.goldenPinsCount !== undefined
    ? Number(persistedSummary.goldenPinsCount)
    : persistedCandidates.filter((c) => c.is_golden_pin).length;
  const rookieCreatorsCount = persistedSummary?.rookieCreatorsCount !== undefined
    ? Number(persistedSummary.rookieCreatorsCount)
    : countRookieOutlierCreators(persistedCandidates);
  const effectiveWatchlistedCount = persistedSummary?.autoWatchlistedCount !== undefined
    ? Number(persistedSummary.autoWatchlistedCount)
    : autoWatchlistedCount;
  const crossoverMatrix = buildNewbornCrossoverMatrix(persistedCandidates, { limit: 30 });
  const routerTelemetry = router.getRedactedTelemetry();
  const isCancelled = Boolean(state.cancelledTriggered || signal?.aborted);
  const isRateLimited = !isCancelled && Boolean(state.salvageTriggered);
  const isBudgetTimeout = !isCancelled && !isRateLimited && Boolean(state.budgetExceeded || state.partialTimeout);
  const finalStatus = isCancelled
    ? 'cancelled'
    : (isRateLimited ? 'partial_rate_limited' : (isBudgetTimeout ? 'partial' : 'completed'));
  const shardStatus = isBudgetTimeout ? 'partial_timeout' : finalStatus;
  const resolvedStopReason = isCancelled
    ? 'operator_cancelled'
    : (isRateLimited
      ? (state.stopReason || 'rate_limited_discovery')
      : (isBudgetTimeout ? (state.stopReason || 'worker_wall_clock_budget') : null));
  const salvagedPinsCount = finalStatus === 'partial_rate_limited' ? funnel.scrolled_pins : 0;
  const keywordsCompleted = persistedSummary?.keywordsCompleted !== undefined
    ? Number(persistedSummary.keywordsCompleted)
    : (isBudgetTimeout ? 0 : cleanSeeds.length);
  const keywordsRemaining = persistedSummary?.keywordsRemaining !== undefined
    ? Number(persistedSummary.keywordsRemaining)
    : Math.max(0, cleanSeeds.length - keywordsCompleted);

  let finalProgressDetail = `Scrolled ${funnel.scrolled_pins} pins -> ${funnel.matched_repins} matched Re-pins -> ${qualifiedCount} verified Golden Pin${qualifiedCount === 1 ? '' : 's'}.`;
  if (finalStatus === 'cancelled') {
    finalProgressDetail = `Cancelled by operator — saved ${qualifiedCount} verified Golden Pin${qualifiedCount === 1 ? '' : 's'} from ${funnel.scrolled_pins} scrolled.`;
  } else if (finalStatus === 'partial_rate_limited') {
    finalProgressDetail = `Rate-limited during discovery — salvaged ${funnel.scrolled_pins} scrolled -> ${funnel.matched_repins} matched Re-pins -> ${qualifiedCount} verified Golden Pin${qualifiedCount === 1 ? '' : 's'}.`;
  } else if (isBudgetTimeout) {
    finalProgressDetail = `Wall-clock budget reached (${keywordsCompleted}/${cleanSeeds.length} kw) — saved ${qualifiedCount} verified Golden Pin${qualifiedCount === 1 ? '' : 's'} from ${funnel.scrolled_pins} scrolled.`;
  }

  const summaryFunnel = {
    ...funnel,
    db_pre_hydrated: state.dbPreHydratedCount,
    dismissed_skipped: Number(state.dismissedSkippedCount || 0),
    already_known_skipped: Number(state.alreadyKnownSkippedCount || 0),
    verified_winners: qualifiedCount,
    net_new_pins: netNewPinsCount
  };
  const finalTelemetry = sanitizeForJsonb({
    router: routerTelemetry,
    funnel: summaryFunnel,
    idea_page: state.runIdeaPage,
    cluster_id: numericClusterId,
    fresh_boards_found: freshBoardsDiscovered.length,
    growing_trends_found: discoveredTrends.length,
    total_scanned_count: funnel.scrolled_pins,
    discarded_in_memory_count: discardedInMemoryCount,
    dismissed_skipped_count: summaryFunnel.dismissed_skipped,
    already_known_skipped_count: summaryFunnel.already_known_skipped,
    net_new_pins_count: netNewPinsCount,
    rookie_creators_count: rookieCreatorsCount,
    stop_reason: resolvedStopReason,
    ...(isBudgetTimeout ? { partial_timeout: true, keywords_completed: keywordsCompleted, keywords_remaining: keywordsRemaining } : {}),
    salvaged_pins_count: salvagedPinsCount,
    creator_tracked_enrolled_count: creatorTrackedEnrolledCount,
    related_pins_status: relatedPinsStatus,
    ...(Object.keys(surfaceDiagnostics).length > 0 ? { surface_diagnostics: surfaceDiagnostics } : {}),
    applied_filters: { max_age_days: maxAge, min_repin_count: minRepinsGate, min_save_count: minSavesGate, resolve_root_pin: resolveRootPin }
  });

  const uniqueSurfacesExecuted = Array.from(new Set(surfacesExecuted));
  let shardTelemetryPersisted = false;
  if (sql && typeof sql === 'function') {
    if (isShardMode && runRowId !== null) {
      const shardKey = String(numericShardIndex);
      const shardSummary = sanitizeForJsonb({
        shard_index: numericShardIndex, shard_total: numericShardTotal, status: shardStatus, stop_reason: resolvedStopReason,
        keywords_count: cleanSeeds.length, keywords_completed: keywordsCompleted, keywords_remaining: keywordsRemaining,
        ...(isBudgetTimeout ? { partial_timeout: true } : {}),
        scrolled_pins: funnel.scrolled_pins, matched_repins: funnel.matched_repins,
        db_pre_hydrated: state.dbPreHydratedCount, hydrated_pins: funnel.hydrated_pins,
        dismissed_skipped: Number(state.dismissedSkippedCount || 0),
        already_known_skipped: Number(state.alreadyKnownSkippedCount || 0),
        net_new_pins: netNewPinsCount,
        verified_winners: qualifiedCount, golden_pins_count: goldenPinsCount, rookie_creators_count: rookieCreatorsCount,
        surfaces_used: uniqueSurfacesExecuted, cookie_mode: router.effectiveMode, completed_at: new Date().toISOString()
      });
      const shardProgressDetail = isBudgetTimeout
        ? `Fleet shard ${numericShardIndex + 1}/${numericShardTotal} paused at wall-clock budget (${keywordsCompleted}/${cleanSeeds.length} kw, ${qualifiedCount} winners saved).`
        : `Fleet shard ${numericShardIndex + 1}/${numericShardTotal} finished (${funnel.scrolled_pins} scrolled -> ${qualifiedCount} winners).`;
      await sql`
        UPDATE newborn_runs
        SET
          status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
          shards_completed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN shards_completed ELSE shards_completed + 1 END,
          shards_failed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') = 'failed' THEN GREATEST(0, shards_failed - 1) ELSE shards_failed END,
          candidates_discovered = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN candidates_discovered ELSE candidates_discovered + ${funnel.scrolled_pins} END,
          candidates_qualified = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN candidates_qualified ELSE candidates_qualified + ${qualifiedCount} END,
          golden_pins_count = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN golden_pins_count ELSE golden_pins_count + ${goldenPinsCount} END,
          rookie_creators_count = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN rookie_creators_count ELSE rookie_creators_count + ${rookieCreatorsCount} END,
          auto_watchlisted_count = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN auto_watchlisted_count ELSE auto_watchlisted_count + ${effectiveWatchlistedCount} END,
          auto_promoted_count = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN auto_promoted_count ELSE auto_promoted_count + ${autoPromotedCount} END,
          snowball_hops_executed = GREATEST(snowball_hops_executed, ${state.snowballHopsExecuted}),
          surfaces_used = COALESCE((SELECT jsonb_agg(DISTINCT elem) FROM (SELECT jsonb_array_elements(COALESCE(surfaces_used, '[]'::jsonb)) AS elem UNION SELECT jsonb_array_elements(${jsonbParam(sql, uniqueSurfacesExecuted)}) AS elem) ms), '[]'::jsonb),
          cookie_mode = ${router.effectiveMode},
          progress_stage = CASE WHEN cancel_requested_at IS NOT NULL OR status = 'cancelled' THEN 'cancelled' ELSE 'running' END,
          progress_detail = ${shardProgressDetail},
          progress_pct = LEAST(95, ROUND(((CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') IN ('completed', 'partial', 'partial_rate_limited', 'partial_timeout', 'cancelled') THEN shards_completed ELSE shards_completed + 1 END)::numeric / GREATEST(1, shards_total)) * 90)),
          telemetry = jsonb_set(jsonb_set(COALESCE(telemetry, '{}'::jsonb), '{shards}', COALESCE(telemetry->'shards', '{}'::jsonb), true), ARRAY['shards', ${shardKey}], ${jsonbParam(sql, shardSummary)}, true)
        WHERE id = ${runRowId};
      `.catch((dbErr) => {
        console.error('[newborn/harvester] Failed to update shard newborn_runs:', redactSecrets(dbErr?.message || String(dbErr)));
        throw dbErr;
      });
      shardTelemetryPersisted = true;
    } else if (!isShardMode) {
      await stampAutomationRunTimestamp(sql, 'discovery', new Date(nowMs).toISOString(), { workspaceId: wid }).catch((dbErr) => {
        console.error('[newborn/harvester] stampAutomationRunTimestamp DB error:', redactSecrets(dbErr?.message || String(dbErr)));
        throw dbErr;
      });
      if (runRowId !== null) {
        await sql`
          UPDATE newborn_runs
          SET
            status = ${finalStatus}, progress_stage = ${finalStatus}, progress_detail = ${finalProgressDetail},
            progress_pct = 100, error_message = NULL, surfaces_used = ${jsonbParam(sql, uniqueSurfacesExecuted)},
            shards_completed = CASE WHEN ${finalStatus} = 'completed' THEN GREATEST(shards_completed, shards_total, 1) ELSE shards_completed END,
            cookie_mode = ${router.effectiveMode}, candidates_discovered = ${funnel.scrolled_pins},
            candidates_qualified = ${qualifiedCount}, golden_pins_count = ${goldenPinsCount},
            rookie_creators_count = ${rookieCreatorsCount},
            auto_watchlisted_count = ${effectiveWatchlistedCount}, auto_promoted_count = ${autoPromotedCount},
            snowball_hops_executed = ${state.snowballHopsExecuted}, telemetry = ${jsonbParam(sql, finalTelemetry)}, completed_at = NOW()
          WHERE id = ${runRowId};
        `.catch((dbErr) => {
          console.error('[newborn/harvester] Failed to finalize newborn_runs:', redactSecrets(dbErr?.message || String(dbErr)));
          throw dbErr;
        });
      }
      const cadenceSeeds = isBudgetTimeout ? cleanSeeds.slice(0, keywordsCompleted) : cleanSeeds;
      if (finalStatus !== 'cancelled' && finalStatus !== 'failed' && (!isBudgetTimeout || cadenceSeeds.length > 0) && (runType === 'discovery' || runType === 'scheduled_rehunt')) {
        await advanceNewbornCadenceAfterRun(sql, {
          workspaceId: wid,
          folderId: numericFolderId,
          seedQueries: cadenceSeeds,
          netNewPinsCount,
          nowMs
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[newborn/harvester] advanceNewbornCadenceAfterRun warning:', redactSecrets(err?.message || String(err)));
        });
      }
    }
  }

  if (typeof onProgress === 'function' && !isShardMode) {
    try {
      onProgress({
        stage: finalStatus, status: finalStatus, detail: finalProgressDetail, pct: 100,
        counters: { scrolled_pins: funnel.scrolled_pins, matched_repins: funnel.matched_repins, hydrated_pins: funnel.hydrated_pins, verified_winners: qualifiedCount, candidates_discovered: funnel.scrolled_pins, candidates_qualified: qualifiedCount, golden_pins_count: goldenPinsCount },
        funnel: { ...funnel, verified_winners: qualifiedCount }, idea_page: state.runIdeaPage, cookie_mode: router.effectiveMode,
        stop_reason: resolvedStopReason, partial_timeout: isBudgetTimeout, salvaged_pins_count: salvagedPinsCount, surface_diagnostics: surfaceDiagnostics
      });
    } catch (_) {}
  }

  return {
    ok: true,
    status: finalStatus,
    shard_status: shardStatus,
    partial_timeout: isBudgetTimeout,
    stop_reason: resolvedStopReason,
    keywords_completed: keywordsCompleted,
    keywords_remaining: keywordsRemaining,
    shard_telemetry_persisted: shardTelemetryPersisted,
    salvaged_pins_count: salvagedPinsCount,
    surface_diagnostics: surfaceDiagnostics,
    run_id: runRowId,
    cluster_id: numericClusterId,
    run_type: runType,
    shard_mode: isShardMode,
    shard_index: numericShardIndex,
    shard_total: numericShardTotal,
    resolve_root_pin: resolveRootPin,
    profile: null,
    cookie_mode: router.effectiveMode,
    surfaces_executed: uniqueSurfacesExecuted,
    snowball_hops_executed: state.snowballHopsExecuted,
    idea_page: state.runIdeaPage,
    related_pins_status: relatedPinsStatus,
    funnel: summaryFunnel,
    stats: {
      scrolled_pins: funnel.scrolled_pins,
      dismissed_skipped: summaryFunnel.dismissed_skipped,
      already_known_skipped: summaryFunnel.already_known_skipped,
      matched_repins: funnel.matched_repins,
      db_pre_hydrated: state.dbPreHydratedCount,
      hydrated_pins: funnel.hydrated_pins,
      net_new_pins: netNewPinsCount,
      candidates_scanned: funnel.scrolled_pins,
      candidates_discarded_in_memory: discardedInMemoryCount,
      candidates_discovered: funnel.scrolled_pins,
      candidates_qualified: qualifiedCount,
      golden_pins_count: goldenPinsCount,
      rookie_creators_count: rookieCreatorsCount,
      fresh_boards_count: freshBoardsDiscovered.length,
      auto_watchlisted_count: effectiveWatchlistedCount,
      auto_promoted_count: autoPromotedCount,
      creator_tracked_enrolled_count: creatorTrackedEnrolledCount
    },
    router_telemetry: routerTelemetry,
    trends: discoveredTrends,
    fresh_boards: freshBoardsDiscovered,
    candidates: persistedCandidates,
    crossover_matrix: crossoverMatrix
  };
}

export async function recordHarvestPipelineFailure(err, { sql, runRowId, isShardMode, numericShardIndex, numericShardTotal, signal, surfacesExecuted, router, funnel }) {
  const safeErrMsg = redactSecrets(err?.message || 'Unknown harvest error').slice(0, 1000);
  if (!sql || typeof sql !== 'function' || runRowId === null) return;
  if (isShardMode) {
    const shardKey = String(numericShardIndex);
    const failedShardPayload = { shard_index: numericShardIndex, shard_total: numericShardTotal, status: 'failed', error: safeErrMsg, failed_at: new Date().toISOString() };
    await sql`
      UPDATE newborn_runs
      SET
        shards_failed = CASE WHEN COALESCE(telemetry->'shards'->${shardKey}->>'status', '') = 'failed' THEN shards_failed ELSE shards_failed + 1 END,
        telemetry = jsonb_set(jsonb_set(COALESCE(telemetry, '{}'::jsonb), '{shards}', COALESCE(telemetry->'shards', '{}'::jsonb), true), ARRAY['shards', ${shardKey}], ${jsonbParam(sql, failedShardPayload)}, true)
      WHERE id = ${runRowId};
    `.catch((dbErr) => {
      if (isFatalPgSqlError(dbErr)) throw dbErr;
      console.warn('[newborn/harvester-finalize] shard failure update warning:', redactSecrets(dbErr?.message || String(dbErr)));
    });
  } else {
    const aborted = isAbortError(err, signal);
    const status = aborted ? 'cancelled' : 'failed';
    const detail = aborted ? 'Cancelled by operator.' : safeErrMsg;
    const errMsg = aborted ? null : safeErrMsg;
    const extraTelemetry = aborted ? { stop_reason: 'operator_cancelled' } : { error: safeErrMsg };
    await sql`
      UPDATE newborn_runs
      SET status = ${status}, progress_stage = ${status}, progress_detail = ${detail}, error_message = ${errMsg},
          shards_failed = CASE WHEN ${status} = 'failed' THEN GREATEST(shards_failed, 1) ELSE shards_failed END,
          surfaces_used = ${jsonbParam(sql, Array.from(new Set(surfacesExecuted)))}, cookie_mode = ${router.effectiveMode},
          telemetry = ${jsonbParam(sql, { router: router.getRedactedTelemetry(), funnel: { ...funnel }, ...extraTelemetry })}, completed_at = NOW()
      WHERE id = ${runRowId};
    `.catch((dbErr) => {
      if (isFatalPgSqlError(dbErr)) throw dbErr;
      console.warn('[newborn/harvester-finalize] harvest failure update warning:', redactSecrets(dbErr?.message || String(dbErr)));
    });
  }
}
