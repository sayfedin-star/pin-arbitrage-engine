/**
 * src/modules/newborn/harvester.mjs
 *
 * Multi-Surface Newborn Discovery Harvester, 50x Pidgets Pre-Triage, Zero-Cookie Pin Hydration,
 * Multi-Hop Related Pins Snowball, UMP-First `workspace_newborn_pins` Persistence,
 * Auto-Creator Tracking Enrollment, and Related Pins Graph Auto-Trigger (`< 500 LOC`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isNewbornFolderPaused } from '../../lib/sql-guards.mjs';
import { NewbornCookieRouter } from './cookie-router.mjs';
import {
  resolveEffectiveNewbornSettings,
  resolveNewbornRawCookie
} from './settings.mjs';
import { getWorkspaceSettings } from '../workspaces/context.mjs';
import { mergeCandidatePinRecords } from './surface-normalizers.mjs';
import {
  scoreNewbornCandidate,
  evaluatePinAutoRules,
  buildPeerAnnotationCounts,
  synthesizeNewbornCrossoverBlueprint
} from './intelligence.mjs';
import {
  applyWorkspaceExtractionTargetsToSettings,
  upsertStagedCandidatesBatch
} from './harvester-db.mjs';
import {
  runDiscoverySurfacePaths,
  runRelatedPinSnowballPhase
} from './harvester-surfaces.mjs';
import {
  hasFreshDeepDnaCheck,
  runPinHydrationBatch,
  enrichAndScoreCandidates,
  hydrateOptInCreators
} from './harvester-hydration.mjs';
import {
  finalizeHarvestPipeline,
  recordHarvestPipelineFailure
} from './harvester-finalize.mjs';

export {
  applyWorkspaceExtractionTargetsToSettings,
  upsertStagedCandidatesBatch
};

/**
 * Executes the complete Multi-Surface Newborn Discovery + Hydration + Snowball + Staging Pipeline.
 */
export async function executeNewbornHarvestPipeline(sql, options = {}) {
  const {
    seedQueries = [], seedPinIds = [], seedBoards = [], folderId = null,
    clusterId = null, workspaceId = null, existingRunId = null, settingsOverrides = null,
    rawCookieOverride = null, routerOptions = {}, runType = 'discovery', snowballOnly = false,
    enableRelatedPins = false, nowMs = Date.now(), signal = null, shardMode = false,
    shardIndex = 0, shardTotal = 1, onProgress = null, onAutoPromotePins = null
  } = options;

  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const isShardMode = Boolean(shardMode);
  const numericShardIndex = Math.max(0, Number(shardIndex) || 0);
  const numericShardTotal = Math.max(1, Number(shardTotal) || 1);
  const numericFolderId = folderId != null && Number(folderId) > 0 ? Number(folderId) : null;
  const numericClusterId = clusterId != null && Number(clusterId) > 0 ? Number(clusterId) : null;

  const { settings } = await resolveEffectiveNewbornSettings(sql, {
    overrides: settingsOverrides, workspaceId: wid
  });

  let wsSettings = null;
  let folderPinGraphRules = {};
  if (sql && typeof sql === 'function') {
    wsSettings = await getWorkspaceSettings(sql, wid).catch((err) => {
      console.error('[newborn/harvester] getWorkspaceSettings DB error:', redactSecrets(err?.message || String(err)));
      throw err;
    });
    if (wsSettings && wsSettings.updated_at) {
      applyWorkspaceExtractionTargetsToSettings(settings, wsSettings, settingsOverrides, {
        hasCustomProfile: false
      });
    }
    if (numericFolderId !== null) {
      const fRows = await sql`SELECT pin_graph_rules, newborn_crawl_enabled, metadata FROM keyword_folders WHERE id = ${numericFolderId} AND workspace_id = ${wid} LIMIT 1;`;
      if (fRows?.[0] && isNewbornFolderPaused(fRows[0])) {
        const isDisabled = fRows[0].newborn_crawl_enabled === false;
        const err = new Error(
          isDisabled
            ? `Newborn discovery crawling is disabled for campaign folder ${numericFolderId}.`
            : `Crawling is paused or fleet ingestion is blocked for campaign folder ${numericFolderId}.`
        );
        err.status = 409;
        err.code = isDisabled ? 'CAMPAIGN_NEWBORN_CRAWL_DISABLED' : 'FOLDER_CRAWLING_PAUSED';
        throw err;
      }
      if (fRows?.[0]?.pin_graph_rules && typeof fRows[0].pin_graph_rules === 'object') {
        folderPinGraphRules = fRows[0].pin_graph_rules;
      }
    }
  }

  const resolveRootPin = Boolean(settings.qualification?.resolve_root_pin === true);
  const resolvedCookie = rawCookieOverride !== null && rawCookieOverride !== undefined
    ? { rawCookie: String(rawCookieOverride).trim(), source: 'override' }
    : await resolveNewbornRawCookie(sql, options.env || routerOptions.env || {}, { workspaceId: wid });

  const router = new NewbornCookieRouter({
    rawCookie: resolvedCookie.rawCookie,
    sql,
    workspaceId: wid,
    cookieSource: resolvedCookie.source || '',
    ...routerOptions
  });

  const cleanSeeds = Array.from(new Set((Array.isArray(seedQueries) ? seedQueries : [seedQueries]).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
  const cleanSeedBoards = Array.isArray(seedBoards) ? seedBoards.filter((sb) => sb && (sb.board_id || sb.clean_path || sb.url)) : [];
  const cleanSeedPinIds = Array.from(new Set((Array.isArray(seedPinIds) ? seedPinIds : [seedPinIds]).map((id) => String(id || '').trim()).filter(Boolean)));
  const hasExplicitSeeds = cleanSeeds.length > 0 || cleanSeedBoards.length > 0 || cleanSeedPinIds.length > 0;

  let runRowId = existingRunId != null && Number(existingRunId) > 0 ? Number(existingRunId) : null;
  if (sql && typeof sql === 'function' && runRowId === null && !isShardMode) {
    try {
      const [insertedRun] = await sql`
        INSERT INTO newborn_runs (
          run_type, status, progress_stage, progress_detail, progress_pct,
          folder_id, cluster_id, workspace_id, seed_queries, cookie_mode, started_at
        )
        VALUES (
          ${runType}, 'running', 'harvesting', '1. Harvesting search & fresh boards...', 10,
          ${numericFolderId}, ${numericClusterId}, ${wid},
          ${jsonbParam(sql, cleanSeeds)}, ${router.effectiveMode}, NOW()
        )
        RETURNING id;
      `;
      runRowId = insertedRun?.id ? Number(insertedRun.id) : null;
    } catch (err) {
      console.error('[newborn/harvester] Failed to insert newborn_runs row:', redactSecrets(err?.message || String(err)));
      throw err;
    }
  }

  const funnel = { scrolled_pins: 0, matched_repins: 0, hydrated_pins: 0, board_repins_unwrapped: 0, verified_winners: 0, boards_scanned: 0, pages_scrolled: 0 };
  const state = {
    runIdeaPage: null, stopReason: null, salvageTriggered: false, cancelledTriggered: Boolean(signal?.aborted),
    hydrationRateLimitedGlobal: false, dbPreHydratedCount: 0, snowballHopsExecuted: 0
  };
  let lastDbProgressWriteMs = 0;
  let lastDbProgressStage = null;

  const reportProgress = async (stage, detail, pct, counters = null, { forceDbWrite = false } = {}) => {
    const clampedPct = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    if (counters && typeof counters === 'object') {
      if (counters.scrolled_pins !== undefined) funnel.scrolled_pins = Number(counters.scrolled_pins) || 0;
      if (counters.matched_repins !== undefined) funnel.matched_repins = Number(counters.matched_repins) || 0;
      if (counters.hydrated_pins !== undefined) funnel.hydrated_pins = Number(counters.hydrated_pins) || 0;
      if (counters.verified_winners !== undefined) funnel.verified_winners = Number(counters.verified_winners) || 0;
    }
    if (typeof onProgress === 'function') {
      try {
        onProgress({ stage, detail, pct: clampedPct, counters, funnel: { ...funnel }, idea_page: state.runIdeaPage, cookie_mode: router.effectiveMode });
      } catch (_) {}
    }
    if (sql && typeof sql === 'function' && runRowId !== null && !isShardMode) {
      const nowTick = Date.now();
      const isTerminal = stage === 'completed' || stage === 'partial_rate_limited' || stage === 'cancelled' || stage === 'failed';
      if (!forceDbWrite && stage === lastDbProgressStage && !isTerminal && (nowTick - lastDbProgressWriteMs) < 2500) return;
      lastDbProgressWriteMs = nowTick;
      lastDbProgressStage = stage;
      const liveTelemetryPatch = { funnel: { ...funnel }, ...(state.runIdeaPage ? { idea_page: state.runIdeaPage } : {}) };
      await sql`
        UPDATE newborn_runs
        SET
          progress_stage = ${stage}, progress_detail = ${detail}, progress_pct = ${clampedPct}, cookie_mode = ${router.effectiveMode},
          candidates_discovered = COALESCE(${counters?.candidates_discovered ?? funnel.scrolled_pins}::int, candidates_discovered),
          candidates_qualified = COALESCE(${counters?.candidates_qualified ?? null}::int, candidates_qualified),
          golden_pins_count = COALESCE(${counters?.golden_pins_count ?? null}::int, golden_pins_count),
          telemetry = COALESCE(telemetry, '{}'::jsonb) || ${jsonbParam(sql, liveTelemetryPatch)}
        WHERE id = ${runRowId};
      `.catch((err) => {
        console.error('[newborn/harvester] reportProgress DB update error:', redactSecrets(err?.message || String(err)));
        throw err;
      });
    }
  };

  const surfacesCfg = settings.discovery.surfaces;
  const surfacesExecuted = [];
  const candidateMap = new Map();
  const activeQueryPool = new Set(cleanSeeds);
  const discoveredCapsules = new Set();
  const discoveredTrends = [];
  const freshBoardsDiscovered = [];
  const rootPinCache = new Map();
  const matchedRepinPinIds = new Set();
  const attemptedHydrationPinIds = new Set();
  const surfaceDiagnostics = {};

  const ingestCandidate = (cand) => {
    if (!cand || !cand.pin_id) return null;
    if (resolveRootPin && cand.is_repin && cand.origin_pin_id && cand.origin_pin_id !== cand.pin_id && !cand.is_hydrated) {
      const unwrapped = { ...cand, pin_id: cand.origin_pin_id, root_pin_id: cand.origin_pin_id, unwrapped_from_repin_id: cand.pin_id, is_repin: false };
      candidateMap.set(unwrapped.pin_id, mergeCandidatePinRecords(candidateMap.get(unwrapped.pin_id), unwrapped));
      return unwrapped.pin_id;
    }
    candidateMap.set(cand.pin_id, mergeCandidatePinRecords(candidateMap.get(cand.pin_id), cand));
    return cand.pin_id;
  };

  const hydCtx = {
    sql, wid, settings, router, rootPinCache, nowMs, resolveRootPin, isShardMode, signal,
    candidateMap, matchedRepinPinIds, attemptedHydrationPinIds, funnel, ingestCandidate, reportProgress, state
  };
  const enrichAndScoreIds = (ids, prefix) => enrichAndScoreCandidates(ids, hydCtx, prefix);
  const hasExplicitIntent = hasExplicitSeeds || Boolean(surfacesCfg.home_feed?.enabled);

  try {
    await reportProgress('harvesting', '1. Scrolling enabled Pinterest extraction paths…', 8);

    if (!snowballOnly && !state.cancelledTriggered) {
      await runDiscoverySurfacePaths({
        sql, router, settings, settingsOverrides, options, wid, numericFolderId, numericClusterId,
        cleanSeeds, cleanSeedBoards, hasExplicitIntent, isShardMode, numericShardIndex, nowMs, signal,
        funnel, candidateMap, activeQueryPool, discoveredCapsules, discoveredTrends, freshBoardsDiscovered,
        surfacesExecuted, ingestCandidate, reportProgress, state
      });
    }

    if (signal?.aborted) {
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
    }
    funnel.scrolled_pins = candidateMap.size;
    await enrichAndScoreIds(Array.from(candidateMap.keys()));

    const explicitSnowOff = settingsOverrides?.discovery?.snowball?.enabled === false ||
      settingsOverrides?.discovery?.surfaces?.related_pin_snowball?.enabled === false ||
      settingsOverrides?.discovery?.surfaces?.related_pins?.enabled === false;
    const relatedPathEnabled = Boolean(
      !state.cancelledTriggered && !signal?.aborted && !state.salvageTriggered && (
        snowballOnly || cleanSeedPinIds.length > 0 ||
        ((surfacesCfg.related_pin_snowball?.enabled === true || settings.discovery.snowball?.enabled === true) && !explicitSnowOff && (settings.discovery.snowball?.max_hops === undefined || settings.discovery.snowball.max_hops > 0))
      )
    );
    if (relatedPathEnabled) {
      await runRelatedPinSnowballPhase({
        router, settings, cleanSeeds, cleanSeedPinIds, resolveRootPin, signal, funnel,
        candidateMap, surfacesExecuted, surfaceDiagnostics, ingestCandidate, enrichAndScoreIds, reportProgress, state
      });
    }

    const preScoredCandidates = Array.from(candidateMap.values()).map((c) => scoreNewbornCandidate(c, settings, { nowMs }));
    for (const c of preScoredCandidates) candidateMap.set(c.pin_id, c);
    await hydrateOptInCreators(preScoredCandidates, hydCtx);

    const minAge = Number(settings.qualification?.min_age_days ?? 0);
    const maxAge = Number(settings.qualification?.max_age_days ?? 30);
    const minRepinsGate = Math.max(0, Number(settings.qualification?.min_repin_count ?? 0));
    const minSavesGate = Math.max(0, Number(settings.qualification?.min_save_count ?? 0));

    const evaluateQualifiedWinners = (list) => list
      .filter((c) => {
        if (!c || c.qualified !== true || !c.created_at_pinterest) return false;
        if (c.root_age_verified === false || c.repin_root_unverified === true) return false;
        const age = c.age_days != null ? Number(c.age_days) : NaN;
        return Number.isFinite(age) && age >= minAge && age <= maxAge;
      })
      .sort((a, b) => (Number(b.repin_count ?? 0) - Number(a.repin_count ?? 0)) || (Number(a.age_days ?? 9999) - Number(b.age_days ?? 9999)));

    let allEvaluated = Array.from(candidateMap.values()).map((c) => scoreNewbornCandidate(c, settings, { nowMs }));
    let verifiedQualified = evaluateQualifiedWinners(allEvaluated);

    const unhydratedWinners = verifiedQualified.filter((c) => {
      if (attemptedHydrationPinIds.has(c.pin_id)) return false;
      const hasAnns = Array.isArray(c.visual_annotations) && c.visual_annotations.length > 0;
      const hasFreshDna = hasFreshDeepDnaCheck(c.metadata?.deep_dna_checked_at ?? c.deep_dna_checked_at, nowMs);
      return !c.is_hydrated || (!hasAnns && !hasFreshDna);
    });
    if (unhydratedWinners.length > 0 && !state.cancelledTriggered && !signal?.aborted && !state.salvageTriggered && !state.hydrationRateLimitedGlobal) {
      const winnerPassRes = await runPinHydrationBatch(unhydratedWinners, hydCtx, {
        progressPrefix: '3. Hydrating verified Golden Pin annotations',
        maxConcurrency: isShardMode ? 6 : 8,
        startPct: 86,
        spanPct: 6
      });
      for (const pid of new Set([...unhydratedWinners.map((c) => c.pin_id), ...winnerPassRes.unwrappedIds])) {
        const cur = candidateMap.get(pid);
        if (cur) candidateMap.set(pid, scoreNewbornCandidate(cur, settings, { nowMs }));
      }
      allEvaluated = Array.from(candidateMap.values()).map((c) => scoreNewbornCandidate(c, settings, { nowMs }));
      verifiedQualified = evaluateQualifiedWinners(allEvaluated);
    }

    const discardedInMemoryCount = Math.max(0, allEvaluated.length - verifiedQualified.length);
    funnel.scrolled_pins = Math.max(funnel.scrolled_pins, allEvaluated.length);
    funnel.verified_winners = verifiedQualified.length;

    const peerAnnCounts = buildPeerAnnotationCounts(verifiedQualified);
    for (const cand of verifiedQualified) cand.crossover_blueprint = synthesizeNewbornCrossoverBlueprint(cand, peerAnnCounts);

    let autoWatchlistedCount = 0;
    if (settings.automation.auto_track_enabled) {
      for (const cand of verifiedQualified) {
        if (evaluatePinAutoRules(cand, settings).meets_watchlist && settings.automation.pin_promotion_rules.destinations.stage_to_watchlist) {
          cand.stage = 'watchlist';
          autoWatchlistedCount++;
        }
      }
    }

    await reportProgress(
      'persisting',
      `3. Saving ${verifiedQualified.length} verified Golden Pin winner${verifiedQualified.length === 1 ? '' : 's'}…`,
      94,
      {
        scrolled_pins: funnel.scrolled_pins, matched_repins: funnel.matched_repins, verified_winners: verifiedQualified.length,
        candidates_discovered: funnel.scrolled_pins, candidates_qualified: verifiedQualified.length,
        golden_pins_count: verifiedQualified.filter((c) => c.is_golden_pin).length
      }
    );

    return await finalizeHarvestPipeline({
      sql, router, settings, wsSettings, folderPinGraphRules, wid, runRowId,
      numericFolderId, numericClusterId, runType, snowballOnly, enableRelatedPins, nowMs,
      signal, isShardMode, numericShardIndex, numericShardTotal, cleanSeeds, resolveRootPin,
      maxAge, minRepinsGate, minSavesGate, funnel, state, surfacesExecuted, surfaceDiagnostics,
      discoveredTrends, freshBoardsDiscovered, verifiedQualified, discardedInMemoryCount,
      autoWatchlistedCount, onProgress, onAutoPromotePins
    });
  } catch (err) {
    await recordHarvestPipelineFailure(err, { sql, runRowId, isShardMode, numericShardIndex, numericShardTotal, signal, surfacesExecuted, router, funnel });
    throw err;
  }
}
