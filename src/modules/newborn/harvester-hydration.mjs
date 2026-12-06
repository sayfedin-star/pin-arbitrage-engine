/**
 * src/modules/newborn/harvester-hydration.mjs
 *
 * Harvester Pidgets Pre-Triage, PinResource Batch Hydration (with HALF_OPEN Probe Guard),
 * and Opt-In Creator Reach Enrichment (`< 500 LOC`).
 */

import { Semaphore } from '../../utils.mjs';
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

const DEEP_DNA_COOLDOWN_MS = 14 * 86_400_000;

export function hasFreshDeepDnaCheck(rawTs, nowMs = Date.now()) {
  if (!rawTs) return false;
  const ts = Date.parse(String(rawTs));
  return Number.isFinite(ts) && ts > 0 && (nowMs - ts) >= 0 && (nowMs - ts) < DEEP_DNA_COOLDOWN_MS;
}

function sleepAbortable(ms, signal = null) {
  const duration = Math.max(0, Number(ms) || 0);
  if (signal?.aborted) return Promise.reject(signal.reason || new DOMException('Operator cancelled', 'AbortError'));
  if (duration === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      reject(signal.reason || new DOMException('Operator cancelled', 'AbortError'));
    };
    timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      resolve();
    }, duration);
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
  });
}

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
      await sleepAbortable(waitMs, signal);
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
      if (!hyd.ok && hyd.status === 429) {
        hydrationRateLimited = true;
        state.hydrationRateLimitedGlobal = true;
        state.salvageTriggered = true;
        state.stopReason = state.stopReason || 'rate_limited_hydration';
        return false;
      }
      if (hyd.ok && hyd.pin) {
        const deepCheckedIso = new Date(nowMs).toISOString();
        const hydratedPinWithDna = {
          ...hyd.pin,
          deep_dna_checked_at: deepCheckedIso,
          metadata: { ...(hyd.pin.metadata && typeof hyd.pin.metadata === 'object' ? hyd.pin.metadata : {}), deep_dna_checked_at: deepCheckedIso }
        };
        const existingCand = candidateMap.get(cand.pin_id) || cand;
        if (resolveRootPin && hydratedPinWithDna.is_repin && hydratedPinWithDna.root_pin_id && hydratedPinWithDna.root_pin_id !== cand.pin_id && hydratedPinWithDna.root_age_verified === true) {
          const rootId = hydratedPinWithDna.root_pin_id;
          const mergedRoot = mergeCandidatePinRecords(
            candidateMap.get(rootId),
            mergeCandidatePinRecords(existingCand, { ...hydratedPinWithDna, pin_id: rootId, root_pin_id: rootId, unwrapped_from_repin_id: cand.pin_id })
          );
          mergedRoot.pin_id = rootId;
          mergedRoot.root_pin_id = rootId;
          mergedRoot.root_age_verified = true;
          mergedRoot.deep_dna_checked_at = deepCheckedIso;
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
  const { sql, wid, settings, router, nowMs, resolveRootPin, isShardMode, skipAlreadyKnown = false, signal, candidateMap, matchedRepinPinIds, funnel, ingestCandidate, reportProgress, state } = ctx;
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
      const repinsVal = c.repin_count != null ? Number(c.repin_count) : null;
      const savesVal = c.save_count != null ? Number(c.save_count) : null;
      const isBoardOrigin = Array.isArray(c.discovered_surfaces) && (c.discovered_surfaces.includes('board_feed') || c.discovered_surfaces.includes('board_more_ideas'));
      const rescueRepinCandidate = Boolean(resolveRootPin && (c.is_repin || isBoardOrigin || (!c.is_hydrated && repinsVal === 0)) && savesVal !== null && savesVal >= minRepinsGate);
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
    nowMs
  });
  state.dbPreHydratedCount += reusedCount;
  funnel.db_pre_hydrated = state.dbPreHydratedCount;

  const orderedForHydration = matchingPreGate
    .map((c) => candidateMap.get(c.pin_id))
    .filter(Boolean)
    .filter((c) => {
      const hasAnnotations = Array.isArray(c.visual_annotations) && c.visual_annotations.length > 0;
      const hasFreshDeepDna = hasFreshDeepDnaCheck(c.metadata?.deep_dna_checked_at ?? c.deep_dna_checked_at, nowMs);
      const rootSatisfied = resolveRootPin ? (c.root_age_verified === true) : (c.root_age_verified !== null);
      const needsHydration = !c.is_hydrated || !c.created_at_pinterest || !rootSatisfied || (!hasAnnotations && !hasFreshDeepDna);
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
