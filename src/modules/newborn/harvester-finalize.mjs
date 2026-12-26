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
import { mergeCampaignPinGraphRules } from '../related-pins/rule-evaluator.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { evaluatePinAutoRules, buildNewbornCrossoverMatrix } from './intelligence.mjs';
import { upsertStagedCandidatesBatch } from './harvester-db.mjs';
import { advanceNewbornCadenceAfterRun } from './cadence-store.mjs';
import { isAbortError } from './harvester-surfaces.mjs';
import { invalidateNewbornRunCache } from './run-read-cache.mjs';
import { persistNewbornShardCompletion, persistNewbornShardFailure } from './shard-telemetry-sql.mjs';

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
    pin_graph_rules: mergedGraphRules,
    ...(Object.keys(surfaceDiagnostics).length > 0 ? { surface_diagnostics: surfaceDiagnostics } : {}),
    applied_filters: { max_age_days: maxAge, min_repin_count: minRepinsGate, min_save_count: minSavesGate, resolve_root_pin: resolveRootPin }
  });

  const uniqueSurfacesExecuted = Array.from(new Set(surfacesExecuted));
  let shardTelemetryPersisted = false;
  if (sql && typeof sql === 'function') {
    if (isShardMode && runRowId !== null) {
      const shardSummary = {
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
      };
      const shardProgressDetail = isBudgetTimeout
        ? `Fleet shard ${numericShardIndex + 1}/${numericShardTotal} paused at wall-clock budget (${keywordsCompleted}/${cleanSeeds.length} kw, ${qualifiedCount} winners saved).`
        : `Fleet shard ${numericShardIndex + 1}/${numericShardTotal} finished (${funnel.scrolled_pins} scrolled -> ${qualifiedCount} winners).`;
      await persistNewbornShardCompletion(sql, {
        runRowId,
        workspaceId: wid,
        shardIndex: numericShardIndex,
        shardSummary,
        progressDetail: shardProgressDetail,
        counters: {
          scrolled_pins: funnel.scrolled_pins,
          qualified_count: qualifiedCount,
          golden_pins_count: goldenPinsCount,
          rookie_creators_count: rookieCreatorsCount,
          auto_watchlisted_count: effectiveWatchlistedCount,
          auto_promoted_count: autoPromotedCount,
          snowball_hops_executed: state.snowballHopsExecuted
        },
        surfacesExecuted: uniqueSurfacesExecuted,
        cookieMode: router.effectiveMode,
        logTag: '[newborn/harvester]'
      });
      shardTelemetryPersisted = true;
    } else if (!isShardMode) {
      if (runRowId !== null) {
        await sql`
          UPDATE newborn_runs
          SET
            status = ${finalStatus}, progress_stage = ${finalStatus}, progress_detail = ${finalProgressDetail},
            progress_pct = 100, error_message = NULL,
            surfaces_used = CASE WHEN surfaces_used IS NOT DISTINCT FROM ${jsonbParam(sql, uniqueSurfacesExecuted)} THEN surfaces_used ELSE ${jsonbParam(sql, uniqueSurfacesExecuted)} END,
            shards_completed = CASE WHEN ${finalStatus} = 'completed' THEN GREATEST(shards_completed, shards_total, 1) ELSE shards_completed END,
            cookie_mode = ${router.effectiveMode}, candidates_discovered = ${funnel.scrolled_pins},
            candidates_qualified = ${qualifiedCount}, golden_pins_count = ${goldenPinsCount},
            rookie_creators_count = ${rookieCreatorsCount},
            auto_watchlisted_count = ${effectiveWatchlistedCount}, auto_promoted_count = ${autoPromotedCount},
            snowball_hops_executed = ${state.snowballHopsExecuted}, telemetry = ${jsonbParam(sql, finalTelemetry)}, completed_at = NOW()
          WHERE status IN ('queued', 'running', 'waiting_for_serp')
            AND id = ${runRowId};
        `.catch((dbErr) => {
          console.error('[newborn/harvester] Failed to finalize newborn_runs:', redactSecrets(dbErr?.message || String(dbErr)));
          throw dbErr;
        });
        invalidateNewbornRunCache(runRowId, wid);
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
    pin_graph_rules: mergedGraphRules,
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

export async function recordHarvestPipelineFailure(err, { sql, wid = null, runRowId, isShardMode, numericShardIndex, numericShardTotal, signal, surfacesExecuted, router, funnel }) {
  const safeErrMsg = redactSecrets(err?.message || 'Unknown harvest error').slice(0, 1000);
  if (!sql || typeof sql !== 'function' || runRowId === null) return;
  if (isShardMode) {
    await persistNewbornShardFailure(sql, {
      runRowId,
      workspaceId: wid,
      shardIndex: numericShardIndex,
      shardTotal: numericShardTotal,
      errorMessage: safeErrMsg
    });
    return;
  }
  const aborted = isAbortError(err, signal);
  const status = aborted ? 'cancelled' : 'failed';
  const detail = aborted ? 'Cancelled by operator.' : safeErrMsg;
  const errMsg = aborted ? null : safeErrMsg;
  const extraTelemetry = aborted ? { stop_reason: 'operator_cancelled' } : { error: safeErrMsg };
  const uniqueSurfaces = Array.from(new Set(surfacesExecuted));
  await sql`
    UPDATE newborn_runs
    SET status = ${status}, progress_stage = ${status}, progress_detail = ${detail}, error_message = ${errMsg},
        shards_failed = CASE WHEN ${status} = 'failed' THEN GREATEST(shards_failed, 1) ELSE shards_failed END,
        surfaces_used = CASE WHEN surfaces_used IS NOT DISTINCT FROM ${jsonbParam(sql, uniqueSurfaces)} THEN surfaces_used ELSE ${jsonbParam(sql, uniqueSurfaces)} END,
        cookie_mode = ${router.effectiveMode},
        telemetry = ${jsonbParam(sql, { router: router.getRedactedTelemetry(), funnel: { ...funnel }, ...extraTelemetry })}, completed_at = NOW()
    WHERE status IN ('queued', 'running', 'waiting_for_serp')
      AND id = ${runRowId};
  `.catch((dbErr) => {
    if (isFatalPgSqlError(dbErr)) throw dbErr;
    console.warn('[newborn/harvester-finalize] harvest failure update warning:', redactSecrets(dbErr?.message || String(dbErr)));
  });
  invalidateNewbornRunCache(runRowId, wid);
}
