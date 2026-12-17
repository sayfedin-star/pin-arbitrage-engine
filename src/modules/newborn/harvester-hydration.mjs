/**
 * src/modules/newborn/harvester-hydration.mjs
 *
 * Harvester Pidgets Pre-Triage, PinResource Batch Hydration (with HALF_OPEN Probe Guard),
 * and Opt-In Creator Reach Enrichment (`< 500 LOC`).
 */

import { Semaphore, sleepAbortable } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import {
  resolveCanonicalDeletedStatus,
  tombstoneMasterPins
} from '../pins/tombstone.mjs';
import {
  isStage1AnnotationCheckSatisfied,
  buildStage1DeepDnaMetaPatch
} from '../workspaces/settings-helpers.mjs';
import { mergeCandidatePinRecords } from './surface-normalizers.mjs';
import {
  pretriageCandidatesWithPidgets,
  hydratePinZeroCookie,
  hydrateUserZeroCookie
} from './surface-hydrators.mjs';
import { scoreNewbornCandidate } from './intelligence.mjs';
import {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from './harvester-db.mjs';
import { isAbortError, isRateLimitError } from './harvester-surfaces.mjs';

function computeKnownAgeDays(cand, nowMs) {
  if (!cand) return null;
  if (cand.created_at_pinterest) {
    const parsedMs = Date.parse(String(cand.created_at_pinterest));
    if (Number.isFinite(parsedMs)) return Math.max(0, (nowMs - parsedMs) / 86_400_000);
  }
  if (cand.age_days !== null && cand.age_days !== undefined && Number.isFinite(Number(cand.age_days))) {
    return Number(cand.age_days);
  }
  return null;
}

/**
 * Hydrates a batch of candidates via Zero-Cookie `PinResource/get` with HALF_OPEN serial probe safety.
 */
export async function runPinHydrationBatch(
  batchPins,
  ctx,
  { progressPrefix = '2. Verifying root ages & annotations', maxConcurrency = 4, startPct = 48, spanPct = 34 } = {}
) {
  const { router, rootPinCache, nowMs, resolveRootPin, signal, candidateMap, attemptedHydrationPinIds, funnel, ingestCandidate, reportProgress, state } = ctx;
  const unwrappedIds = new Set();
  let hydratedDone = 0;
  let hydrationRateLimited = false;

  if (!Array.isArray(batchPins) || batchPins.length === 0 || state.cancelledTriggered || signal?.aborted || state.hydrationRateLimitedGlobal) {
    return { unwrappedIds, hydratedDone, rateLimited: state.hydrationRateLimitedGlobal };
  }

  const reportEvery = Math.max(8, Math.ceil(batchPins.length / 5));
  const remainingCooldownMs = Number(router.discoveryBreaker?.getRemainingCooldownMs?.() || 0);
  if (remainingCooldownMs > 0 && remainingCooldownMs <= 35_000) {
    const waitMs = Math.min(remainingCooldownMs + 500, 35_000);
    await reportProgress(
      'hydrating_pins',
      `Waiting ${Math.ceil(waitMs / 1000)}s for Pinterest cooldown before verifying ${batchPins.length} matched pins…`,
      Math.max(40, startPct - 2),
      { scrolled_pins: candidateMap.size, matched_repins: funnel.matched_repins, candidates_discovered: candidateMap.size },
      { forceDbWrite: true }
    );
    try {
      await sleepAbortable(waitMs, signal, 'Operator cancelled');
    } catch (sleepErr) {
      if (isAbortError(sleepErr, signal)) {
        state.cancelledTriggered = true;
        state.stopReason = 'operator_cancelled';
      }
    }
  }

  if (state.cancelledTriggered || signal?.aborted) {
    return { unwrappedIds, hydratedDone, rateLimited: state.hydrationRateLimitedGlobal };
  }

  await reportProgress(
    'hydrating_pins',
    `${progressPrefix} (0/${batchPins.length} matched pins)…`,
    startPct,
    { scrolled_pins: candidateMap.size, matched_repins: funnel.matched_repins, candidates_discovered: candidateMap.size }
  );

  const hydrateSingleCandidate = async (cand) => {
    if (state.cancelledTriggered || signal?.aborted || hydrationRateLimited || state.hydrationRateLimitedGlobal) return false;
    attemptedHydrationPinIds.add(cand.pin_id);
    try {
      const hyd = await hydratePinZeroCookie(cand.pin_id, router, { rootPinCache, nowMs, resolveRootPin, signal });
      if (!hyd.ok && (hyd.confirmed_deleted === true || hyd.status === 404 || hyd.status === 410)) {
        const existingCand = candidateMap.get(cand.pin_id) || cand;
        const deletedAt = new Date(nowMs).toISOString();
        const deletedStatus = resolveCanonicalDeletedStatus(hyd, {
          prevStatus: existingCand?.metadata?.deleted_status || null
        });
        const delPatch = { pin_status: deletedStatus, is_deleted: true, deleted_status: deletedStatus, deleted_at: deletedAt };
        const existingDeletedAt = typeof existingCand?.metadata?.deleted_at === 'string' && existingCand.metadata.deleted_at.trim()
          ? existingCand.metadata.deleted_at.trim()
          : '';
        const mergedDelPatch = existingDeletedAt ? { ...delPatch, deleted_at: existingDeletedAt } : delPatch;
        candidateMap.set(cand.pin_id, {
          ...existingCand,
          ...mergedDelPatch,
          daily_save_velocity: null,
          daily_repin_velocity: null,
          delta_saves_24h: null,
          delta_repins_24h: null,
          gains_5d: null,
          gains_7d: null,
          gains_10d: null,
          gains_15d: null,
          was_live_scraped: false,
          qualified: false,
          metadata: {
            ...(existingCand?.metadata && typeof existingCand.metadata === 'object' ? existingCand.metadata : {}),
            ...mergedDelPatch
          }
        });
        if (ctx.sql && typeof ctx.sql === 'function') {
          await tombstoneMasterPins(
            ctx.sql,
            { pin_id: cand.pin_id, status: hyd.status, deleted_status: deletedStatus, deleted_at: deletedAt },
            { deletedAt, displaceSerp: true }
          ).catch((err) => {
            if (isFatalPgSqlError(err)) throw err;
            console.warn('[harvester-hydration] tombstoneMasterPins warning:', redactSecrets(err?.message || String(err)));
          });
        }
        hydratedDone++;
        funnel.hydrated_pins++;
        return false;
      }
      if (!hyd.ok && hyd.status === 429) {
        hydrationRateLimited = true;
        state.hydrationRateLimitedGlobal = true;
        state.salvageTriggered = true;
        state.stopReason = state.stopReason || 'rate_limited_hydration';
        return false;
      }
      if (hyd.ok && hyd.pin) {
        const existingCand = candidateMap.get(cand.pin_id) || cand;
        const stage1MetaPatch = buildStage1DeepDnaMetaPatch({
          pinResourceChecked: hyd.pin.pin_resource_checked === true,
          hadAnnotations: Array.isArray(hyd.pin.visual_annotations) && hyd.pin.visual_annotations.length > 0,
          prevDeepDnaCheckedAt: existingCand?.metadata?.deep_dna_checked_at ?? existingCand?.deep_dna_checked_at ?? null,
          prevEmptyAnnotationRetriedAt: existingCand?.metadata?.empty_annotation_retried_at ?? existingCand?.empty_annotation_retried_at ?? null,
          nowIso: new Date(nowMs).toISOString()
        });
        const hydratedPinWithDna = {
          ...hyd.pin,
          ...(stage1MetaPatch.deep_dna_checked_at ? { deep_dna_checked_at: stage1MetaPatch.deep_dna_checked_at } : {}),
          ...(stage1MetaPatch.empty_annotation_retried_at ? { empty_annotation_retried_at: stage1MetaPatch.empty_annotation_retried_at } : {}),
          metadata: {
            ...(hyd.pin.metadata && typeof hyd.pin.metadata === 'object' ? hyd.pin.metadata : {}),
            ...stage1MetaPatch
          }
        };
        if (resolveRootPin && hydratedPinWithDna.is_repin && hydratedPinWithDna.root_pin_id && hydratedPinWithDna.root_pin_id !== cand.pin_id && hydratedPinWithDna.root_age_verified === true) {
          const rootId = hydratedPinWithDna.root_pin_id;
          const mergedRoot = mergeCandidatePinRecords(
            candidateMap.get(rootId),
            mergeCandidatePinRecords(existingCand, { ...hydratedPinWithDna, pin_id: rootId, root_pin_id: resolveNonSelfRootPinId(rootId, rootId), unwrapped_from_repin_id: cand.pin_id })
          );
          mergedRoot.pin_id = rootId;
          mergedRoot.root_pin_id = resolveNonSelfRootPinId(rootId, rootId);
          mergedRoot.root_age_verified = true;
          if (stage1MetaPatch.deep_dna_checked_at) mergedRoot.deep_dna_checked_at = stage1MetaPatch.deep_dna_checked_at;
          if (stage1MetaPatch.empty_annotation_retried_at) mergedRoot.empty_annotation_retried_at = stage1MetaPatch.empty_annotation_retried_at;
          candidateMap.set(rootId, mergedRoot);
          candidateMap.delete(cand.pin_id);
          attemptedHydrationPinIds.add(rootId);
          unwrappedIds.add(rootId);
          funnel.board_repins_unwrapped++;
        } else {
          ingestCandidate(hydratedPinWithDna);
        }
      }
      hydratedDone++;
      funnel.hydrated_pins++;
      if (hydratedDone % reportEvery === 0 || hydratedDone === batchPins.length) {
        const pct = startPct + Math.round((hydratedDone / Math.max(1, batchPins.length)) * spanPct);
        await reportProgress(
          'hydrating_pins',
          `${progressPrefix} (${hydratedDone}/${batchPins.length} pins)…`,
          pct,
          { scrolled_pins: candidateMap.size, matched_repins: funnel.matched_repins, hydrated_pins: funnel.hydrated_pins, candidates_discovered: candidateMap.size }
        );
      }
      return Boolean(hyd.ok);
    } catch (hydErr) {
      if (isAbortError(hydErr, signal)) {
        state.cancelledTriggered = true;
        state.stopReason = 'operator_cancelled';
        return false;
      }
      if (isRateLimitError(hydErr)) {
        hydrationRateLimited = true;
        state.hydrationRateLimitedGlobal = true;
        state.salvageTriggered = true;
        state.stopReason = state.stopReason || 'rate_limited_hydration';
        return false;
      }
      throw hydErr;
    }
  };

  const breakerState = router.discoveryBreaker?.state || 'CLOSED';
  const needsHalfOpenSerialProbe = state.salvageTriggered || breakerState === 'OPEN' || breakerState === 'HALF_OPEN';

  if (needsHalfOpenSerialProbe) {
    const probeOk = await hydrateSingleCandidate(batchPins[0]);
    const probeRecoveredBreaker = router.discoveryBreaker?.state === 'CLOSED';
    if ((probeOk || probeRecoveredBreaker) && !hydrationRateLimited && !state.hydrationRateLimitedGlobal && !state.cancelledTriggered && !signal?.aborted && batchPins.length > 1) {
      const salvageSem = new Semaphore(3);
      await Promise.all(batchPins.slice(1).map((cand) => salvageSem.run(() => hydrateSingleCandidate(cand))));
    }
  } else {
    const normalSem = new Semaphore(Math.max(1, Number(maxConcurrency) || 8));
    await Promise.all(batchPins.map((cand) => normalSem.run(() => hydrateSingleCandidate(cand))));
  }

  return { unwrappedIds, hydratedDone, rateLimited: hydrationRateLimited || state.hydrationRateLimitedGlobal };
}

/**
 * Runs 50x Pidgets pre-triage -> min repin/save gate -> UMP DB pre-hydration -> uncapped PinResource hydration -> scoring.
 */
export async function enrichAndScoreCandidates(targetIds, ctx, progressLabelPrefix = '2. Verifying root ages & annotations') {
  const {
    sql, wid, settings, router, nowMs, resolveRootPin, isShardMode,
    emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7,
    skipAlreadyKnown = false, signal, candidateMap, matchedRepinPinIds, funnel, ingestCandidate, reportProgress, state
  } = ctx;
  if (targetIds.length === 0 || state.cancelledTriggered || signal?.aborted) return;

  const filterRes = await filterKnownAndDiscardedCandidates(sql, {
    pinIds: targetIds,
    workspaceId: wid,
    candidateMap,
    skipAlreadyKnown: Boolean(skipAlreadyKnown)
  });
  state.dismissedSkippedCount = Number(state.dismissedSkippedCount || 0) + filterRes.dismissedSkippedCount;
  state.alreadyKnownSkippedCount = Number(state.alreadyKnownSkippedCount || 0) + filterRes.alreadyKnownSkippedCount;
  funnel.dismissed_skipped = state.dismissedSkippedCount;
  funnel.already_known_skipped = state.alreadyKnownSkippedCount;
  const activeTargetIds = filterRes.remainingIds;
  if (activeTargetIds.length === 0) return;

  const minRepinsGate = Math.max(0, Number(settings.qualification?.min_repin_count ?? 0));
  const minSavesGate = Math.max(0, Number(settings.qualification?.min_save_count ?? 0));
  const minAge = Number(settings.qualification?.min_age_days ?? 0);
  const maxAge = Number(settings.qualification?.max_age_days ?? 30);

  if (settings.discovery.hydration.enable_pidgets_pretriage) {
    await reportProgress(
      'pretriaging',
      `1b. Checking Re-pins across ${activeTargetIds.length} scrolled pins (50x Zero-Cookie Pidgets)…`,
      34,
      { scrolled_pins: candidateMap.size, candidates_discovered: candidateMap.size }
    );
    try {
      const pidgetsMap = await pretriageCandidatesWithPidgets(activeTargetIds, router, {
        concurrency: 6,
        signal,
        onBatchProgress: async ({ completedBatches, totalBatches }) => {
          const pct = 34 + Math.round((completedBatches / Math.max(1, totalBatches)) * 12);
          await reportProgress(
            'pretriaging',
            `1b. Checking Re-pins via 50x Pidgets (${completedBatches}/${totalBatches} batches)…`,
            pct,
            { scrolled_pins: candidateMap.size, candidates_discovered: candidateMap.size }
          );
        }
      });
      for (const [, pInfo] of pidgetsMap.entries()) ingestCandidate(pInfo);
    } catch (pidErr) {
      if (isAbortError(pidErr, signal)) {
        state.cancelledTriggered = true;
        state.stopReason = 'operator_cancelled';
        return;
      }
      if (!isRateLimitError(pidErr)) throw pidErr;
      state.salvageTriggered = true;
      state.stopReason = state.stopReason || 'rate_limited_pidgets';
    }
  }

  if (state.cancelledTriggered || signal?.aborted) {
    state.cancelledTriggered = true;
    state.stopReason = 'operator_cancelled';
    return;
  }

  const matchingPreGate = activeTargetIds
    .map((pid) => candidateMap.get(pid))
    .filter(Boolean)
    .filter((c) => {
      const rawRepins = c.repin_count != null ? Number(c.repin_count) : null;
      const isConfirmedRepinZero = Boolean(c.is_hydrated || c.has_pidgets_repins);
      const repinsVal = (rawRepins === 0 && !isConfirmedRepinZero) ? null : rawRepins;
      const savesVal = c.save_count != null ? Number(c.save_count) : null;
      const isBoardOrigin = Array.isArray(c.discovered_surfaces) && (c.discovered_surfaces.includes('board_feed') || c.discovered_surfaces.includes('board_more_ideas'));
      const rescueRepinCandidate = Boolean(resolveRootPin && (c.is_repin || isBoardOrigin) && savesVal !== null && savesVal >= minRepinsGate);
      const passesRepins = minRepinsGate === 0 || repinsVal === null || repinsVal >= minRepinsGate || rescueRepinCandidate;
      const passesSaves = minSavesGate === 0 || savesVal === null || savesVal >= minSavesGate;
      return passesRepins && passesSaves;
    });

  for (const c of matchingPreGate) {
    if (c?.pin_id) matchedRepinPinIds.add(c.pin_id);
  }
  funnel.matched_repins = matchedRepinPinIds.size;

  const reusedCount = await preHydrateCandidatesFromDb(sql, {
    pinIds: matchingPreGate.map((c) => c.pin_id),
    workspaceId: wid,
    candidateMap,
    ingestCandidate,
    resolveRootPin,
    emptyAnnotationRetryEnabled,
    emptyAnnotationRetryDays,
    nowMs
  });
  state.dbPreHydratedCount += reusedCount;
  funnel.db_pre_hydrated = state.dbPreHydratedCount;

  const orderedForHydration = matchingPreGate
    .map((c) => candidateMap.get(c.pin_id))
    .filter(Boolean)
    .filter((c) => {
      if (isPinTombstoned(c)) return false;
      const stage1Satisfied = isStage1AnnotationCheckSatisfied({
        visualAnnotations: c.visual_annotations,
        metadata: c.metadata,
        deepDnaCheckedAt: c.deep_dna_checked_at,
        emptyAnnotationRetriedAt: c.empty_annotation_retried_at,
        retryEnabled: emptyAnnotationRetryEnabled,
        retryDays: emptyAnnotationRetryDays,
        nowMs
      });
      const rootSatisfied = resolveRootPin ? (c.root_age_verified === true) : (c.root_age_verified !== null);
      const rawRepins = c.repin_count != null ? Number(c.repin_count) : null;
      const needsRepinHydration = minRepinsGate > 0 && (rawRepins === null || (rawRepins === 0 && !c.is_hydrated && !c.has_pidgets_repins));
      const needsHydration = !c.is_hydrated || !c.created_at_pinterest || !rootSatisfied || !stage1Satisfied || needsRepinHydration;
      if (!needsHydration) return false;
      const knownAge = computeKnownAgeDays(c, nowMs);
      if (knownAge !== null) {
        if (knownAge > maxAge) return false;
        if (knownAge < minAge && (!resolveRootPin || !c.is_repin)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aDirect = Number(a.repin_count ?? 0) >= minRepinsGate ? 1 : 0;
      const bDirect = Number(b.repin_count ?? 0) >= minRepinsGate ? 1 : 0;
      if (bDirect !== aDirect) return bDirect - aDirect;
      const aSig = Math.max(Number(a.repin_count ?? 0), Number(a.save_count ?? 0));
      const bSig = Math.max(Number(b.repin_count ?? 0), Number(b.save_count ?? 0));
      return (bSig - aSig) || (Number(b.repin_count ?? 0) - Number(a.repin_count ?? 0));
    });

  const { unwrappedIds } = await runPinHydrationBatch(orderedForHydration, ctx, {
    progressPrefix: progressLabelPrefix,
    maxConcurrency: isShardMode ? 6 : 8,
    startPct: 48,
    spanPct: 34
  });

  for (const pid of new Set([...activeTargetIds, ...unwrappedIds])) {
    const cur = candidateMap.get(pid);
    if (cur) candidateMap.set(pid, scoreNewbornCandidate(cur, settings, { nowMs }));
  }
}

/**
 * Strict opt-in creator reach hydration (OFF by default unless `auto_fetch_accounts === true`).
 */
export async function hydrateOptInCreators(preScoredCandidates, ctx) {
  const { settings, router, signal, reportProgress, state } = ctx;
  if (
    state.cancelledTriggered ||
    signal?.aborted ||
    state.salvageTriggered ||
    settings.discovery.hydration.auto_fetch_accounts !== true ||
    !(settings.discovery.hydration.max_user_hydrations_per_run > 0)
  ) {
    return;
  }

  const creatorBuckets = new Map();
  for (const cand of preScoredCandidates) {
    if (!cand.created_at_pinterest || cand.root_age_verified === false || cand.qualified !== true) continue;
    const uname = cand.effective_creator_username;
    if (!uname) continue;
    if (!creatorBuckets.has(uname)) creatorBuckets.set(uname, []);
    creatorBuckets.get(uname).push(cand);
  }

  const prioritizedCreators = Array.from(creatorBuckets.entries())
    .sort((a, b) => Math.max(...b[1].map((c) => Number(c.repin_count || 0))) - Math.max(...a[1].map((c) => Number(c.repin_count || 0))))
    .slice(0, settings.discovery.hydration.max_user_hydrations_per_run)
    .map(([uname]) => uname);

  if (prioritizedCreators.length === 0) return;

  await reportProgress('hydrating_creators', `3. Pulling account reach for ${prioritizedCreators.length} opt-in creators…`, 88);
  const userHydrateSem = new Semaphore(4);
  await Promise.all(
    prioritizedCreators.map((uname) => userHydrateSem.run(async () => {
      if (state.cancelledTriggered || signal?.aborted) return;
      try {
        const uRes = await hydrateUserZeroCookie(uname, router, { signal });
        if (uRes.ok && uRes.user) {
          for (const cand of (creatorBuckets.get(uname) || [])) {
            if (cand.origin_creator_username === uname) cand.origin_creator_followers = uRes.user.follower_count;
            else if (cand.pinner_username === uname) cand.pinner_followers = uRes.user.follower_count;
            cand.effective_creator_followers = uRes.user.follower_count;
            cand.creator_monthly_reach = uRes.user.monthly_reach;
            cand.creator_profile_views = uRes.user.profile_views;
            cand.creator_pin_count = uRes.user.pin_count;
          }
        }
      } catch (uErr) {
        if (isAbortError(uErr, signal)) {
          state.cancelledTriggered = true;
          state.stopReason = 'operator_cancelled';
        } else if (isRateLimitError(uErr)) {
          state.salvageTriggered = true;
          state.stopReason = state.stopReason || 'rate_limited_creators';
        }
      }
    }))
  );
}
