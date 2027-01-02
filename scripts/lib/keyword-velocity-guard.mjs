/**
 * scripts/lib/keyword-velocity-guard.mjs
 *
 * Pure Two-Lane Hydration Guard, Pidgets 50x acceptance checks,
 * HTTP outcome classification, and re-exports from `./keyword-velocity-records.mjs`.
 */

import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { evaluateLivePinMetricAcceptance } from '../../src/lib/math-hydration.mjs';
import { isStage1AnnotationCheckSatisfied } from '../../src/modules/workspaces/settings-helpers.mjs';
import { toIsoOrNull } from '../../src/utils.mjs';
import { clampInt, toTimestampMs } from './fleet-matrix.mjs';
import { isPinConfirmedDeleted } from './keyword-velocity-records.mjs';

export { isPinConfirmedDeleted };
export {
  resolvePinKeywordId,
  buildCachedCarryoverRecord,
  buildPidgetsEnrichedPin,
  buildUnifiedSyncList
} from './keyword-velocity-records.mjs';

const PIDGETS_DEDUP_WINDOW_MS = 10 * 60 * 1000; // 10-minute dedup window for Pidgets fast telemetry

export function parseIntEnv(rawVal, fallback, min = null, max = null) {
  return clampInt(rawVal, fallback, min, max);
}

function resolveForceRefreshFlag(options = {}) {
  if (options.force !== undefined) return Boolean(options.force);
  const rawForce = String(process.env.FORCE_REFRESH ?? '').trim().toLowerCase();
  if (rawForce === 'false' || rawForce === '0') return false;
  return (
    process.argv.includes('--force') ||
    rawForce === 'true' ||
    rawForce === '1'
  );
}

function toUtcDateIso(tsMs) {
  if (!Number.isFinite(tsMs)) return '';
  return new Date(tsMs).toISOString().slice(0, 10);
}

function resolveForceDeepFlag(options = {}) {
  if (options.forceDeep !== undefined) return Boolean(options.forceDeep);
  if (options.forceDeepRefresh !== undefined) return Boolean(options.forceDeepRefresh);
  return (
    process.argv.includes('--force-deep') ||
    process.env.FORCE_DEEP_REFRESH === 'true' ||
    process.env.FORCE_DEEP_REFRESH === '1'
  );
}

export function hasCompleteStructuralDna(pin, currentUtcTimestamp = Date.now(), options = {}) {
  const meta = (pin?.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const currentMethod = String(pin?.creation_method || pin?.method || meta.creation_method || meta.method || '').trim();
  if (currentMethod === 'unhydrated_stub' || pin?.is_hydrated === false) {
    return false;
  }
  const cleanAnns = sanitizeVisualAnnotations(pin?.visual_annotations ?? meta.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
  const hasAnnotations = pin?.has_visual_annotations === true || cleanAnns.length > 0;
  const annotationCheckSatisfied = isStage1AnnotationCheckSatisfied(pin, {
    hasAnnotations,
    enabled: options.emptyAnnotationRetryEnabled ?? true,
    retryDays: options.emptyAnnotationRetryDays ?? 7,
    nowMs: currentUtcTimestamp
  });
  return Boolean(
    pin?.created_at_pinterest &&
    annotationCheckSatisfied
  );
}

/**
 * Universal 2-Stage Pin Lifecycle Hydration Guard across ALL 4 Active Surfaces
 * (Active SERP, Displaced Vault, Newborn Pins, Campaign Related/Tracked Pins):
 * - Timestamp SSOT is strictly `last_scraped_at` (NEVER `keyword_serp_positions.crawled_at`).
 * - Stage 1 (`deep`): Zero-Cookie `PinResource` runs once upon discovery whenever structural DNA
 *   (`created_at_pinterest`, canonical `creation_method`, `visual_annotations`) or `save_count` is missing,
 *   or once after the configured 7-day empty-annotation retry window (`empty_annotation_retry_enabled`).
 * - Stage 2 (`pidgets`): 50x Zero-Cookie Pidgets refreshes daily `save_count` & `repin_count` for all
 *   Stage-1-complete pins across all 4 surfaces whenever older than the 10-minute dedup window (or `--force`).
 */
export function evaluateHydrationGuard(pin, currentUtcTimestamp = Date.now(), options = {}) {
  if (isPinConfirmedDeleted(pin)) {
    return {
      shouldFetch: false,
      lane: 'deleted',
      shouldFetchDeep: false,
      reason: 'confirmed_deleted_archived_404',
      reuseTelemetry: null
    };
  }
  const lastScrapedTs = pin?.last_scraped_at || pin?.metadata?.last_scraped_at || null;
  const meta = (pin?.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const currentMethod = String(pin?.creation_method || pin?.method || meta.creation_method || meta.method || '').trim();
  const isForce = resolveForceRefreshFlag(options);
  const isForceDeep = resolveForceDeepFlag(options);
  const dedupWindowMs = Number.isFinite(Number(options.dedupWindowMs))
    ? Math.max(0, Number(options.dedupWindowMs))
    : PIDGETS_DEDUP_WINDOW_MS;

  if (isForceDeep) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'force_deep_refresh', reuseTelemetry: null };
  }

  if (currentMethod === 'unhydrated_stub' || pin?.is_hydrated === false) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'unhydrated_stub', reuseTelemetry: null };
  }
  if (!pin?.created_at_pinterest) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'missing_created_at_pinterest', reuseTelemetry: null };
  }
  if (pin?.save_count == null) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'missing_save_count', reuseTelemetry: null };
  }
  if (!hasCompleteStructuralDna(pin, currentUtcTimestamp, options)) {
    return { shouldFetch: true, lane: 'deep', shouldFetchDeep: true, reason: 'missing_structural_dna', reuseTelemetry: null };
  }

  const lastScrapedMs = toTimestampMs(lastScrapedTs);
  const elapsedMs = Number.isFinite(lastScrapedMs) ? (currentUtcTimestamp - lastScrapedMs) : Infinity;
  const reuseTelemetry = {
    save_count: pin.save_count != null ? Number(pin.save_count) : null,
    repin_count: pin.repin_count != null ? Number(pin.repin_count) : null,
    comment_count: pin.comment_count != null ? Number(pin.comment_count) : null,
    share_count: pin.share_count != null ? Number(pin.share_count) : null,
    daily_save_velocity: null
  };

  if (!isForce && Number.isFinite(lastScrapedMs) && elapsedMs >= 0 && elapsedMs < dedupWindowMs) {
    return {
      shouldFetch: false,
      lane: 'cache',
      shouldFetchDeep: false,
      sameDaySkipped: false,
      reason: 'pidgets_dedup_window_10m',
      reuseTelemetry
    };
  }

  if (!isForce && options.skipSameDayUtc !== false && Number.isFinite(lastScrapedMs)) {
    if (options.enforceDailyFreshnessCap === true) {
      const cleanTarget = /^\d{4}-\d{2}-\d{2}$/.test(String(options.targetUtcDate || '').trim())
        ? String(options.targetUtcDate).trim()
        : null;
      const targetDayIso = cleanTarget || toUtcDateIso(currentUtcTimestamp);
      if (toUtcDateIso(lastScrapedMs) >= targetDayIso) {
        return {
          shouldFetch: false,
          lane: 'cache',
          shouldFetchDeep: false,
          sameDaySkipped: true,
          reason: 'same_day_utc_hydrated_skip',
          reuseTelemetry
        };
      }
    } else {
      const runStartedIso = toIsoOrNull(options.runStartedAt);
      const runStartedMs = runStartedIso ? Date.parse(runStartedIso) : NaN;
      if (Number.isFinite(runStartedMs) && lastScrapedMs >= runStartedMs) {
        return {
          shouldFetch: false,
          lane: 'cache',
          shouldFetchDeep: false,
          sameDaySkipped: true,
          reason: 'current_run_hydrated_skip',
          reuseTelemetry
        };
      }
    }
  }

  return {
    shouldFetch: true,
    lane: 'pidgets',
    shouldFetchDeep: false,
    sameDaySkipped: false,
    reason: isForce ? 'force_pidgets_refresh' : 'pidgets_fast_telemetry',
    reuseTelemetry: null
  };
}

export function isSameDayUnhydratableSkip(pin, nowMs, options = {}) {
  if (!pin || typeof pin !== 'object') return false;
  if (options.skipSameDayUtc === false || resolveForceRefreshFlag(options) || resolveForceDeepFlag(options)) return false;
  if (pin.save_count != null && pin.is_hydrated !== false) return false;
  if (options.enforceDailyFreshnessCap === true) {
    const attemptedUtc = String(pin.metadata?.hydration_attempted_utc || '').trim();
    if (!attemptedUtc) return false;
    const cleanTarget = /^\d{4}-\d{2}-\d{2}$/.test(String(options.targetUtcDate || '').trim())
      ? String(options.targetUtcDate).trim()
      : null;
    return attemptedUtc >= (cleanTarget || new Date(nowMs).toISOString().slice(0, 10));
  }
  const runStartedIso = toIsoOrNull(options.runStartedAt);
  const rawAt = String(pin.metadata?.hydration_attempted_at || '').trim();
  const attemptedAtIso = rawAt.includes('T') ? toIsoOrNull(rawAt) : null;
  if (!runStartedIso || !attemptedAtIso) return false;
  return Date.parse(attemptedAtIso) >= Date.parse(runStartedIso);
}

/**
 * Identifies already-hydrated pins routed to Stage-2 Deep strictly for missing structural DNA
 * (`deep_dna_checked_at` / empty-annotation retry) so Stage-1 Pidgets 50x can fetch live
 * `save_count`/`repin_count` at 1/50th cost without blocking Deep DNA inspection.
 */
export function isSplitLaneDeepPidgetsCandidate(pin, guard) {
  if (!pin || !guard || guard.lane !== 'deep' || guard.reason !== 'missing_structural_dna') return false;
  if (pin.is_hydrated === false || pin.save_count == null || !pin.created_at_pinterest) return false;
  const meta = (pin.metadata && typeof pin.metadata === 'object') ? pin.metadata : {};
  const method = String(pin.creation_method || pin.method || meta.creation_method || meta.method || '').trim();
  return method !== 'unhydrated_stub' && !isPinConfirmedDeleted(pin);
}

/**
 * Strict Stage-2 acceptance contract for zero-cookie Pidgets 50x fast telemetry.
 * Uniformly requires Stage-1 structural DNA completion across all 4 active surfaces.
 */
export function canSatisfyPinFromPidgets(pin, pidgetsPin, currentUtcTimestamp = Date.now(), options = {}) {
  if (isPinConfirmedDeleted(pin)) return false;
  const pid = String(pin?.pin_id || '').trim();
  if (!/^\d{10,30}$/.test(pid)) return false;
  const prevSaves = pin?.save_count ?? null;
  const prevRepins = pin?.repin_count ?? null;
  const acceptance = evaluateLivePinMetricAcceptance(pidgetsPin, {
    prevSaves,
    prevRepins,
    requireExplicitSavesForPositive: true
  });
  if (!acceptance.acceptedSaves || acceptance.repinsCollapsed) return false;
  const rawRepins = pidgetsPin.repin_count ?? pidgetsPin.repins;
  if (rawRepins !== null && rawRepins !== undefined && acceptance.liveRepins === null) {
    return false;
  }
  return hasCompleteStructuralDna(pin, currentUtcTimestamp, options);
}

export function classifyInspectPinOutcome(res, err = null) {
  const msg = `${err?.message || ''} ${res?.error || ''} ${err?.name || ''}`.toLowerCase();
  const isTimeout = msg.includes('timeout') || msg.includes('etimedout') || msg.includes('econnreset') || msg.includes('aborterror');
  const isRateLimited = Boolean(
    res?.rate_limited === true ||
    res?.status === 429 ||
    res?.code === 429 ||
    err?.status === 429 ||
    err?.code === 429
  );
  const isTransient = Boolean(
    res?.is_transient_error === true ||
    (Number(res?.status) >= 500 && Number(res?.status) <= 599) ||
    isTimeout
  );
  const resStatus = Number(res?.status);
  const errStatus = Number(err?.status);
  const isConfirmed404 = !isRateLimited && !isTransient && Boolean(
    res?.confirmed_deleted === true ||
    resStatus === 404 ||
    resStatus === 410 ||
    errStatus === 404 ||
    errStatus === 410
  );
  return { isRateLimited, isTransient, isConfirmed404 };
}
