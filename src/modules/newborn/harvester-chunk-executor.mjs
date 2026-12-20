/**
 * src/modules/newborn/harvester-chunk-executor.mjs
 *
 * 4-Keyword Chunked Checkpointing Executor for Multi-Surface Newborn Discovery (`< 400 LOC`).
 * Per chunk: Discovery (chunk-0-only `home_feed`, explicit `seedBoards`, `growing_trends`,
 * `zero_query_popular`) -> Guest E1 -> 50x Pidgets + chunked SQL pre-hydration -> Winner
 * PinResource hydration -> immediate PG16 persistence (`upsertStagedCandidatesBatch` +
 * `autoEnrollCreatorTrackedPinsBatch`) -> chunk Map/Set heap release, under a soft 150m
 * worker wall-clock budget with cross-chunk winner deduplication (`seenPersistedPinIds`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import { isStage1AnnotationCheckSatisfied } from '../workspaces/settings-helpers.mjs';
import { autoEnrollCreatorTrackedPinsBatch } from '../creators/tracked-pins-repo.mjs';
import { mergeCandidatePinRecords } from './surface-normalizers.mjs';
import {
  scoreNewbornCandidate,
  evaluatePinAutoRules,
  buildPeerAnnotationCounts,
  synthesizeNewbornCrossoverBlueprint
} from './intelligence.mjs';
import {
  upsertStagedCandidatesBatch,
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from './harvester-db.mjs';
import { runDiscoverySurfacePaths } from './harvester-surfaces.mjs';
import {
  runPinHydrationBatch,
  enrichAndScoreCandidates,
  hydrateOptInCreators
} from './harvester-hydration.mjs';
import { markWorkItemsCompleted } from './work-items-repo.mjs';

const DEFAULT_NEWBORN_CHUNK_SIZE = 4;
const DEFAULT_WORKER_WALL_CLOCK_BUDGET_MS = 150 * 60 * 1000;
const SHARD_IN_MEMORY_CANDIDATES_CAP = 1000;

export function resolveChunkSize(options = {}, env = {}) {
  const raw = options?.chunkSize ?? env?.NEWBORN_CHUNK_SIZE;
  const parsed = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? Math.max(1, Math.min(25, Math.floor(parsed))) : DEFAULT_NEWBORN_CHUNK_SIZE;
}

export function resolveWorkerWallClockBudgetMs(options = {}, env = {}) {
  const raw = options?.maxWallClockMs ?? env?.NEWBORN_WORKER_TIME_BUDGET_MS;
  if (raw === 0 || raw === false || raw === null) return null;
  const parsed = raw !== undefined && raw !== '' ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_WORKER_WALL_CLOCK_BUDGET_MS;
}

function splitWorkChunks(cleanSeeds, stage0Pivots, chunkSize) {
  const seeds = Array.isArray(cleanSeeds) ? cleanSeeds : [];
  const pivots = Array.isArray(stage0Pivots) ? stage0Pivots : [];
  if (seeds.length === 0 && pivots.length === 0) return [{ seeds: [], pivots: [] }];
  if (seeds.length === 0) {
    return Array.from({ length: Math.ceil(pivots.length / chunkSize) }, (_, c) => ({ seeds: [], pivots: pivots.slice(c * chunkSize, (c + 1) * chunkSize) }));
  }
  const numChunks = Math.ceil(seeds.length / chunkSize);
  const pivotsPerChunk = pivots.length > 0 ? Math.ceil(pivots.length / numChunks) : 0;
  return Array.from({ length: numChunks }, (_, c) => ({
    seeds: seeds.slice(c * chunkSize, (c + 1) * chunkSize),
    pivots: pivotsPerChunk > 0 ? pivots.slice(c * pivotsPerChunk, (c + 1) * pivotsPerChunk) : []
  }));
}

function getRookieCreatorDedupKey(cand) {
  const uname = String(cand?.effective_creator_username || cand?.origin_creator_username || cand?.pinner_username || '').trim().toLowerCase();
  return uname ? `u:${uname}` : `p:${cand?.pin_id || ''}`;
}

export async function executeHarvestChunks({
  sql, router, settings, wsSettings, settingsOverrides, options, wid, runRowId,
  numericFolderId, numericClusterId, numericSourceKeywordId, resolvedRootSeedQuery, runType,
  leaseMode, leaseOptions, cleanSeeds, cleanSeedBoards, hasExplicitIntent, resolveRootPin,
  isShardMode, numericShardIndex, nowMs, signal, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays,
  chunkSize, deadlineMs, wallClockNow = Date.now, stage0Pivots = null, keywordPayloads = null, workItemsManaged = false, deferKeywordCompletion = false,
  funnel, state, surfacesExecuted, surfaceDiagnostics, discoveredCapsules, discoveredTrends,
  freshBoardsDiscovered, reportProgress, onAutoPromotePins
}) {
  const chunks = splitWorkChunks(cleanSeeds, stage0Pivots, chunkSize);
  const minAge = Number(settings.qualification?.min_age_days ?? 0);
  const maxAge = Number(settings.qualification?.max_age_days ?? 30);

  const isWallClockExceeded = () => deadlineMs !== null && Number.isFinite(deadlineMs) && wallClockNow() >= deadlineMs;
  const markWallClockBudgetStop = () => {
    state.budgetExceeded = true;
    state.partialTimeout = true;
    state.stopReason = state.stopReason || 'worker_wall_clock_budget';
  };

  const evaluateQualifiedWinners = (list) => list
    .filter((c) => {
      if (!c || c.qualified !== true || !c.created_at_pinterest) return false;
      if (isPinTombstoned(c)) return false;
      if (c.root_age_verified === false || c.repin_root_unverified === true) return false;
      const age = c.age_days != null ? Number(c.age_days) : NaN;
      return Number.isFinite(age) && age >= minAge && age <= maxAge;
    })
    .sort((a, b) => (Number(b.repin_count ?? 0) - Number(a.repin_count ?? 0)) || (Number(a.age_days ?? 9999) - Number(b.age_days ?? 9999)));

  const stampCandidateAttribution = (prev, merged, incoming) => {
    const root = String(resolvedRootSeedQuery || prev?.root_seed_query || incoming?.root_seed_query || merged?.root_seed_query || '').trim().toLowerCase() || null;
    const candSeed = String(incoming?.seed_query || merged?.seed_query || '').trim();
    const pivot = String(prev?.pivot_query || incoming?.pivot_query || merged?.pivot_query || (root && candSeed && candSeed.toLowerCase() !== root ? candSeed : '')).trim() || null;
    if (root) merged.root_seed_query = root;
    if (pivot) merged.pivot_query = pivot;
    return merged;
  };

  const shardSeenBoardIds = new Map();
  const seenScrolledPinIds = new Set();
  const seenEvaluatedPinIds = new Set();
  const seenMatchedRepinPinIds = new Set();
  const attemptedHydrationPinIds = new Set();
  const seenPersistedPinIds = new Set();
  const seenGoldenPinIds = new Set();
  const seenRookieCreatorKeys = new Set();
  const seenAutoWatchlistedPinIds = new Set();
  const seenAutoPromotedPinIds = new Set();
  const persistedCandidates = [];

  let netNewPinsCount = 0;
  let creatorTrackedEnrolledCount = 0;
  let autoPromotedCount = 0;
  let chunksExecuted = 0;
  let keywordsCompleted = 0;

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    if (state.cancelledTriggered || signal?.aborted) {
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
      break;
    }
    if (state.budgetExceeded || isWallClockExceeded()) {
      markWallClockBudgetStop();
      break;
    }

    const { seeds: chunkSeeds, pivots: chunkPivots } = chunks[chunkIndex];
    const candidateMap = new Map();
    const activeQueryPool = new Set(chunkSeeds);
    const chunkRootPinCache = new Map();
    const chunkFreshBoards = [];

    const ingestCandidate = (cand) => {
      if (!cand || !cand.pin_id) return null;
      if (resolveRootPin && cand.is_repin && cand.origin_pin_id && cand.origin_pin_id !== cand.pin_id && !cand.is_hydrated) {
        const unwrapped = {
          ...cand,
          pin_id: cand.origin_pin_id,
          root_pin_id: resolveNonSelfRootPinId(cand.origin_pin_id, cand.origin_pin_id),
          unwrapped_from_repin_id: cand.pin_id,
          is_repin: false
        };
        const prev = candidateMap.get(unwrapped.pin_id);
        candidateMap.set(unwrapped.pin_id, stampCandidateAttribution(prev, mergeCandidatePinRecords(prev, unwrapped), unwrapped));
        seenScrolledPinIds.add(unwrapped.pin_id);
        return unwrapped.pin_id;
      }
      const prev = candidateMap.get(cand.pin_id);
      candidateMap.set(cand.pin_id, stampCandidateAttribution(prev, mergeCandidatePinRecords(prev, cand), cand));
      seenScrolledPinIds.add(cand.pin_id);
      return cand.pin_id;
    };

    const hydCtx = {
      sql, wid, folderId: numericFolderId, settings, router, rootPinCache: chunkRootPinCache, nowMs, resolveRootPin, isShardMode,
      emptyAnnotationRetryEnabled, emptyAnnotationRetryDays,
      skipAlreadyKnown: runType === 'scheduled_rehunt',
      signal, candidateMap, matchedRepinPinIds: seenMatchedRepinPinIds, attemptedHydrationPinIds,
      funnel, ingestCandidate, reportProgress, state
    };

    await runDiscoverySurfacePaths({
      sql, router, settings, wsSettings, settingsOverrides, options, wid, runRowId, numericFolderId, numericClusterId,
      leaseMode, leaseOptions, cookieSource: router.cookieSource || '',
      cleanSeeds: chunkSeeds, cleanSeedBoards: chunkIndex === 0 ? cleanSeedBoards : [],
      hasExplicitIntent: chunkIndex === 0 ? hasExplicitIntent : true,
      isShardMode, numericShardIndex, nowMs, signal,
      chunkIndex, chunkPivots, keywordPayloads, workItemsManaged,
      deadlineMs, wallClockNow, shardSeenBoardIds, seenScrolledPinIds,
      funnel, candidateMap, activeQueryPool, discoveredCapsules, discoveredTrends,
      freshBoardsDiscovered: chunkFreshBoards, surfacesExecuted, surfaceDiagnostics,
      ingestCandidate, reportProgress, state
    });
    for (const b of chunkFreshBoards) freshBoardsDiscovered.push(b);

    const discoveryInterruptedByBudget = Boolean(state.budgetExceeded);
    if (signal?.aborted) {
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
    }

    for (const pid of candidateMap.keys()) seenScrolledPinIds.add(pid);
    funnel.scrolled_pins = seenScrolledPinIds.size;

    const chunkPinIds = Array.from(candidateMap.keys());
    const skipSlowNetworkForBudget = Boolean(discoveryInterruptedByBudget || isWallClockExceeded());
    if (chunkPinIds.length > 0 && !state.cancelledTriggered && !signal?.aborted) {
      if (skipSlowNetworkForBudget) {
        if (chunkIndex < chunks.length - 1 || discoveryInterruptedByBudget) markWallClockBudgetStop();
        const filterRes = await filterKnownAndDiscardedCandidates(sql, {
          pinIds: chunkPinIds, workspaceId: wid, folderId: numericFolderId, candidateMap, skipAlreadyKnown: runType === 'scheduled_rehunt'
        });
        state.dismissedSkippedCount = Number(state.dismissedSkippedCount || 0) + filterRes.dismissedSkippedCount;
        state.alreadyKnownSkippedCount = Number(state.alreadyKnownSkippedCount || 0) + filterRes.alreadyKnownSkippedCount;
        funnel.dismissed_skipped = state.dismissedSkippedCount;
        funnel.already_known_skipped = state.alreadyKnownSkippedCount;
        if (filterRes.remainingIds.length > 0) {
          const reusedCount = await preHydrateCandidatesFromDb(sql, {
            pinIds: filterRes.remainingIds, workspaceId: wid, folderId: numericFolderId, candidateMap, ingestCandidate,
            resolveRootPin, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays, nowMs
          });
          state.dbPreHydratedCount += reusedCount;
          funnel.db_pre_hydrated = state.dbPreHydratedCount;
        }
      } else {
        await enrichAndScoreCandidates(chunkPinIds, hydCtx);
      }
    }

    const preScoredCandidates = Array.from(candidateMap.values()).map((c) => scoreNewbornCandidate(c, settings, { nowMs }));
    for (const c of preScoredCandidates) candidateMap.set(c.pin_id, c);

    if (!state.budgetExceeded && !isWallClockExceeded()) {
      await hydrateOptInCreators(preScoredCandidates, hydCtx);
    }

    let allEvaluated = Array.from(candidateMap.values()).map((c) => scoreNewbornCandidate(c, settings, { nowMs }));
    let verifiedQualified = evaluateQualifiedWinners(allEvaluated);

    const unhydratedWinners = verifiedQualified.filter((c) => {
      if (attemptedHydrationPinIds.has(c.pin_id)) return false;
      const stage1Satisfied = isStage1AnnotationCheckSatisfied({
        visualAnnotations: c.visual_annotations,
        metadata: c.metadata,
        deepDnaCheckedAt: c.deep_dna_checked_at,
        emptyAnnotationRetriedAt: c.empty_annotation_retried_at,
        retryEnabled: emptyAnnotationRetryEnabled,
        retryDays: emptyAnnotationRetryDays,
        nowMs
      });
      return !c.is_hydrated || !stage1Satisfied;
    });
    if (
      unhydratedWinners.length > 0 &&
      !state.cancelledTriggered && !signal?.aborted &&
      !state.salvageTriggered && !state.hydrationRateLimitedGlobal &&
      !state.budgetExceeded && !isWallClockExceeded()
    ) {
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

    for (const c of allEvaluated) {
      if (c?.pin_id) seenEvaluatedPinIds.add(c.pin_id);
    }

    const peerAnnCounts = buildPeerAnnotationCounts(verifiedQualified);
    const chunkWatchlistedIds = new Set();
    for (const cand of verifiedQualified) {
      cand.crossover_blueprint = synthesizeNewbornCrossoverBlueprint(cand, peerAnnCounts);
      stampCandidateAttribution(null, cand, cand);
      if (
        settings.automation.auto_track_enabled &&
        evaluatePinAutoRules(cand, settings).meets_watchlist &&
        settings.automation.pin_promotion_rules.destinations.stage_to_watchlist
      ) {
        cand.stage = 'watchlist';
        chunkWatchlistedIds.add(cand.pin_id);
      }
    }

    let chunkPersisted = verifiedQualified;
    if (verifiedQualified.length > 0) {
      const newUniqueInChunk = verifiedQualified.filter((c) => !seenPersistedPinIds.has(c.pin_id)).length;
      if (sql && typeof sql === 'function') {
        const upRes = await upsertStagedCandidatesBatch(sql, verifiedQualified, {
          runId: runRowId,
          folderId: numericFolderId,
          sourceKeywordId: numericSourceKeywordId,
          rootSeedQuery: resolvedRootSeedQuery,
          workspaceId: wid,
          nowMs
        });
        chunkPersisted = upRes.rows;
        netNewPinsCount += Math.min(Number(upRes.net_new_count || 0), newUniqueInChunk);
        state.dismissedSkippedCount = Number(state.dismissedSkippedCount || 0) + Number(upRes.discarded_skipped_count || 0);

        const enrollRes = await autoEnrollCreatorTrackedPinsBatch(sql, {
          workspaceId: wid,
          items: chunkPersisted,
          enrollmentSource: 'auto_newborn',
          sourceFolderId: numericFolderId
        }).catch((err) => {
          if (isFatalPgSqlError(err)) throw err;
          console.warn('[newborn/harvester] autoEnrollCreatorTrackedPinsBatch warning:', redactSecrets(err?.message || String(err)));
          return { enrolled_count: 0 };
        });
        creatorTrackedEnrolledCount += Number(enrollRes?.enrolled_count || 0);
      }

      if (settings.automation.auto_track_enabled && !state.cancelledTriggered) {
        const promotablePinIds = chunkPersisted
          .filter((c) => !seenAutoPromotedPinIds.has(c.pin_id) && c.stage !== 'promoted' && c.stage !== 'discarded')
          .filter((c) => evaluatePinAutoRules(c, settings).meets_promotion)
          .map((c) => c.pin_id);
        if (promotablePinIds.length > 0 && typeof onAutoPromotePins === 'function') {
          const promoRes = await onAutoPromotePins(promotablePinIds, settings);
          autoPromotedCount += Number(promoRes?.promoted_count || 0);
          for (const pid of promotablePinIds) seenAutoPromotedPinIds.add(pid);
        }
      }

      for (const cand of chunkPersisted) {
        if (!cand?.pin_id) continue;
        if (chunkWatchlistedIds.has(cand.pin_id)) seenAutoWatchlistedPinIds.add(cand.pin_id);
        if (seenPersistedPinIds.has(cand.pin_id)) continue;
        seenPersistedPinIds.add(cand.pin_id);
        if (cand.is_golden_pin) seenGoldenPinIds.add(cand.pin_id);
        if (cand.is_rookie_outlier) seenRookieCreatorKeys.add(getRookieCreatorDedupKey(cand));
        if (!isShardMode || persistedCandidates.length < SHARD_IN_MEMORY_CANDIDATES_CAP) {
          persistedCandidates.push(cand);
        }
      }
    }

    funnel.scrolled_pins = Math.max(funnel.scrolled_pins, seenScrolledPinIds.size);
    funnel.verified_winners = seenPersistedPinIds.size;

    candidateMap.clear();
    activeQueryPool.clear();
    chunkRootPinCache.clear();
    chunksExecuted += 1;

    const chunkFinishedCleanly = !discoveryInterruptedByBudget && !state.cancelledTriggered && !signal?.aborted && !state.salvageTriggered && !state.hydrationRateLimitedGlobal;
    if (chunkFinishedCleanly) {
      keywordsCompleted += chunkSeeds.length;
      if (typeof sql === 'function' && runRowId > 0 && (chunkSeeds.length > 0 || chunkPivots.length > 0)) {
        const doneItems = [
          ...(deferKeywordCompletion ? [] : chunkSeeds.map((k) => ({ item_kind: 'keyword', item_key: k }))),
          ...chunkPivots.map((p) => ({ item_kind: 'pivot', item_key: p.item_key }))
        ];
        if (doneItems.length > 0) {
          await markWorkItemsCompleted(sql, { runId: runRowId, workspaceId: wid, items: doneItems }).catch((wiErr) => {
            if (isFatalPgSqlError(wiErr)) throw wiErr;
            console.warn('[newborn/harvester] markWorkItemsCompleted warning:', redactSecrets(wiErr?.message || String(wiErr)));
          });
        }
      }
    }
    if (chunkIndex < chunks.length - 1 && isWallClockExceeded()) {
      markWallClockBudgetStop();
    }

    if (chunks.length > 1 && chunkIndex < chunks.length - 1 && !state.budgetExceeded && !state.cancelledTriggered && !state.salvageTriggered) {
      const pct = Math.min(92, 12 + Math.round(((chunkIndex + 1) / chunks.length) * 80));
      await reportProgress(
        'harvesting',
        `Checkpointed chunk ${chunkIndex + 1}/${chunks.length} (${seenPersistedPinIds.size} winners saved)…`,
        pct,
        {
          scrolled_pins: funnel.scrolled_pins,
          matched_repins: funnel.matched_repins,
          verified_winners: seenPersistedPinIds.size,
          candidates_discovered: funnel.scrolled_pins,
          candidates_qualified: seenPersistedPinIds.size,
          golden_pins_count: seenGoldenPinIds.size
        }
      );
    }

    if (state.cancelledTriggered || signal?.aborted || state.budgetExceeded || state.salvageTriggered || state.hydrationRateLimitedGlobal) {
      break;
    }
  }

  return {
    persistedCandidates,
    persistedSummary: {
      qualifiedCount: seenPersistedPinIds.size,
      goldenPinsCount: seenGoldenPinIds.size,
      rookieCreatorsCount: seenRookieCreatorKeys.size,
      netNewPinsCount,
      creatorTrackedEnrolledCount,
      autoWatchlistedCount: seenAutoWatchlistedPinIds.size,
      autoPromotedCount,
      discardedInMemoryCount: Math.max(0, seenEvaluatedPinIds.size - seenPersistedPinIds.size),
      chunksExecuted,
      chunksTotal: chunks.length,
      keywordsCompleted,
      keywordsRemaining: Math.max(0, cleanSeeds.length - keywordsCompleted)
    }
  };
}
