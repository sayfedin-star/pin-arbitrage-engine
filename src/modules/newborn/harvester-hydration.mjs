/**
 * src/modules/newborn/harvester-hydration.mjs
 *
 * Harvester Pidgets Pre-Triage, PinResource Batch Hydration (delegated to
 * `./harvester-hydration-batch.mjs`), and Opt-In Creator Reach Enrichment (`< 260 LOC`).
 */

import { Semaphore } from '../../utils.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { isStage1AnnotationCheckSatisfied } from '../workspaces/settings-helpers.mjs';
import {
  pretriageCandidatesWithPidgets,
  hydrateUserZeroCookie
} from './surface-hydrators.mjs';
import { scoreNewbornCandidate } from './intelligence.mjs';
import {
  filterKnownAndDiscardedCandidates,
  preHydrateCandidatesFromDb
} from './harvester-db.mjs';
import { isAbortError, isRateLimitError } from './harvester-surfaces.mjs';
import { runPinHydrationBatch as executePinHydrationBatch } from './harvester-hydration-batch.mjs';

const MAX_NEWBORN_SHARD_PINRESOURCE = 500;

export async function runPinHydrationBatch(batchPins, ctx, opts = {}) {
  const list = Array.isArray(batchPins) ? batchPins : [];
  const state = ctx?.state && typeof ctx.state === 'object' ? ctx.state : null;
  if (list.length === 0) {
    return await executePinHydrationBatch(list, ctx, opts);
  }
  const usedBefore = Math.max(0, Number(state?.shardPinResourceCount || 0));
  const remaining = Math.max(0, MAX_NEWBORN_SHARD_PINRESOURCE - usedBefore);
  if (remaining === 0) {
    if (state) state.shardPinResourceCeilingHit = true;
    return {
      unwrappedIds: new Set(),
      hydratedDone: 0,
      rateLimited: Boolean(state?.hydrationRateLimitedGlobal),
      ceilingHit: true
    };
  }
  const capped = list.length > remaining;
  const bounded = capped ? list.slice(0, remaining) : list;
  if (capped) {
    if (state) state.shardPinResourceCeilingHit = true;
    console.warn(`[harvester-hydration] Per-shard PinResource ceiling (${MAX_NEWBORN_SHARD_PINRESOURCE}) reached — capped batch from ${list.length} to ${remaining} pin(s).`);
  }
  const beforeAttempted = ctx?.attemptedHydrationPinIds instanceof Set ? ctx.attemptedHydrationPinIds.size : 0;
  const res = await executePinHydrationBatch(bounded, ctx, opts);
  const afterAttempted = ctx?.attemptedHydrationPinIds instanceof Set ? ctx.attemptedHydrationPinIds.size : beforeAttempted;
  const attemptedDelta = Math.max(0, afterAttempted - beforeAttempted);
  const consumed = attemptedDelta > 0 ? Math.min(bounded.length, attemptedDelta) : Math.max(0, Number(res?.hydratedDone || 0));
  if (state) state.shardPinResourceCount = usedBefore + consumed;
  return capped ? { ...res, ceilingHit: true } : res;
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
 * Runs 50x Pidgets pre-triage -> min repin/save gate -> UMP DB pre-hydration -> bounded per-shard PinResource hydration -> scoring.
 */
export async function enrichAndScoreCandidates(targetIds, ctx, progressLabelPrefix = '2. Verifying root ages & annotations') {
  const {
    sql, wid, folderId = null, settings, router, nowMs, resolveRootPin, isShardMode,
    emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7,
    skipAlreadyKnown = false, signal, candidateMap, matchedRepinPinIds, funnel, ingestCandidate, reportProgress, state
  } = ctx;
  if (targetIds.length === 0 || state.cancelledTriggered || signal?.aborted) return;

  const filterRes = await filterKnownAndDiscardedCandidates(sql, {
    pinIds: targetIds,
    workspaceId: wid,
    folderId,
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
        concurrency: 2,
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
    folderId,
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
