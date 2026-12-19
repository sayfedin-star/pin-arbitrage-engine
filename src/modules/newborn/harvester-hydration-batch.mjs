/**
 * src/modules/newborn/harvester-hydration-batch.mjs
 *
 * Zero-Cookie `PinResource/get` Batch Hydrator with HALF_OPEN Serial Probe Safety,
 * Confirmed 404/410 Tombstoning, and Root Telemetry-Preserving Repin Unwrapping (`< 230 LOC`).
 * Re-exported by `src/modules/newborn/harvester-hydration.mjs`.
 */

import { Semaphore, sleepAbortable } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { resolveNonSelfRootPinId } from '../../domain/pin-intelligence-slim.mjs';
import {
  resolveCanonicalDeletedStatus,
  tombstoneMasterPins
} from '../pins/tombstone.mjs';
import { buildStage1DeepDnaMetaPatch } from '../workspaces/settings-helpers.mjs';
import { mergeCandidatePinRecords } from './surface-normalizers.mjs';
import { hydratePinZeroCookie } from './surface-hydrators.mjs';
import { isAbortError, isRateLimitError } from './harvester-surfaces.mjs';

/**
 * Hydrates a batch of candidates via Zero-Cookie `PinResource/get` with HALF_OPEN serial probe safety.
 */
export async function runPinHydrationBatch(
  batchPins,
  ctx,
  { progressPrefix = '2. Verifying root ages & annotations', maxConcurrency = 4, startPct = 48, spanPct = 34 } = {}
) {
  const { router, rootPinCache, nowMs, resolveRootPin, signal, candidateMap, attemptedHydrationPinIds, funnel, ingestCandidate, reportProgress, state } = ctx;
  const hydratePinFn = typeof ctx.hydratePinFn === 'function' ? ctx.hydratePinFn : hydratePinZeroCookie;
  const unwrappedIds = new Set();
  const pendingTombstones = [];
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
      const hyd = await hydratePinFn(cand.pin_id, router, { rootPinCache, nowMs, resolveRootPin, signal });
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
        pendingTombstones.push({
          pin_id: cand.pin_id,
          status: hyd.status,
          deleted_status: deletedStatus,
          deleted_at: deletedAt
        });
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
          const rootPinObj = hyd.root_pin && typeof hyd.root_pin === 'object' ? hyd.root_pin : null;
          const rootMetaObj = rootPinObj?.metadata && typeof rootPinObj.metadata === 'object' ? rootPinObj.metadata : {};
          const unwrappedRootRecord = rootPinObj
            ? {
                ...hydratedPinWithDna,
                ...rootPinObj,
                pin_id: rootId,
                metadata: {
                  ...hydratedPinWithDna.metadata,
                  ...rootMetaObj,
                  ...stage1MetaPatch
                }
              }
            : { ...hydratedPinWithDna, pin_id: rootId };
          const mergedRoot = mergeCandidatePinRecords(
            candidateMap.get(rootId),
            mergeCandidatePinRecords(existingCand, {
              ...unwrappedRootRecord,
              root_pin_id: resolveNonSelfRootPinId(rootId, rootId),
              unwrapped_from_repin_id: cand.pin_id
            })
          );
          mergedRoot.pin_id = rootId;
          mergedRoot.root_pin_id = resolveNonSelfRootPinId(rootId, rootId);
          mergedRoot.root_age_verified = true;
          mergedRoot.metadata = {
            ...(mergedRoot.metadata && typeof mergedRoot.metadata === 'object' ? mergedRoot.metadata : {}),
            ...rootMetaObj,
            ...stage1MetaPatch
          };
          if (rootPinObj) {
            if (rootPinObj.save_count !== undefined) {
              mergedRoot.save_count = rootPinObj.save_count;
              mergedRoot.has_explicit_saves = rootPinObj.has_explicit_saves !== undefined
                ? Boolean(rootPinObj.has_explicit_saves)
                : rootPinObj.save_count !== null;
            }
            if (rootPinObj.repin_count !== undefined) {
              mergedRoot.repin_count = rootPinObj.repin_count;
              mergedRoot.has_explicit_repins = rootPinObj.has_explicit_repins !== undefined
                ? Boolean(rootPinObj.has_explicit_repins)
                : rootPinObj.repin_count !== null;
            }
            if (typeof rootPinObj.is_repin === 'boolean') {
              mergedRoot.is_repin = rootPinObj.is_repin;
            }
          }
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

  if (pendingTombstones.length > 0 && ctx.sql && typeof ctx.sql === 'function') {
    await tombstoneMasterPins(ctx.sql, pendingTombstones, {
      deletedAt: new Date(nowMs).toISOString(),
      displaceSerp: true
    }).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn('[harvester-hydration] tombstoneMasterPins batch warning:', redactSecrets(err?.message || String(err)));
    });
  }

  return { unwrappedIds, hydratedDone, rateLimited: hydrationRateLimited || state.hydrationRateLimitedGlobal };
}
