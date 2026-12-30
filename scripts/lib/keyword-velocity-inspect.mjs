/**
 * scripts/lib/keyword-velocity-inspect.mjs
 *
 * Two-Lane Concurrent Pin Inspection Engine (`<= 240 NL`):
 * - Stage 1: Zero-cookie 50x Pidgets bulk pre-pass for structurally complete pins.
 * - Stage 2: Deep `fetchPinHybrid` + `PinResource/get` fallback for missing DNA or `--force-deep`.
 * Delegates Stage-2 record synthesis to `./keyword-velocity-inspect-record.mjs`.
 */

import {
  fetchPinFromPinterest,
  fetchPinFromPinResource,
  fetchPinHybrid,
  fetchPinsBatchFromPidgets
} from '../../src/core/pinterest/index.mjs';
import { globalPidgetsCircuitBreaker, globalPinterestCircuitBreaker } from '../../src/lib/circuit-breaker.mjs';
import { Semaphore } from '../../src/utils.mjs';
import {
  parseIntEnv,
  isPinConfirmedDeleted,
  evaluateHydrationGuard,
  isSplitLaneDeepPidgetsCandidate,
  canSatisfyPinFromPidgets,
  classifyInspectPinOutcome,
  buildCachedCarryoverRecord,
  buildPidgetsEnrichedPin
} from './keyword-velocity-guard.mjs';
import { buildInspectedPinRecord } from './keyword-velocity-inspect-record.mjs';

const CONCURRENCY = parseIntEnv(process.env.CONCURRENCY, 12, 1, 50);
const BATCH_SIZE = parseIntEnv(process.env.BATCH_SIZE, 250, 10, 1000);
const SLEEP_MS_MIN = parseIntEnv(process.env.SLEEP_MS_MIN, 300, 150, 30000);
const SLEEP_MS_MAX = parseIntEnv(process.env.SLEEP_MS_MAX, 600, SLEEP_MS_MIN, 60000);

function isForceRefreshEnabled(options = {}) {
  if (options.force !== undefined) return Boolean(options.force);
  const rawForce = String(process.env.FORCE_REFRESH ?? '').trim().toLowerCase();
  if (rawForce === 'false' || rawForce === '0') return false;
  return process.argv.includes('--force') || rawForce === 'true' || rawForce === '1';
}

function isForceDeepEnabled(options = {}) {
  if (options.forceDeep !== undefined) return Boolean(options.forceDeep);
  if (options.forceDeepRefresh !== undefined) return Boolean(options.forceDeepRefresh);
  return process.argv.includes('--force-deep') || process.env.FORCE_DEEP_REFRESH === 'true' || process.env.FORCE_DEEP_REFRESH === '1';
}

function isSameDayUnhydratableSkip(pin, nowMs, options = {}) {
  if (!pin || typeof pin !== 'object') return false;
  if (options.skipSameDayUtc === false || isForceRefreshEnabled(options) || isForceDeepEnabled(options)) return false;
  const attemptedUtc = String(pin.metadata?.hydration_attempted_utc || '').trim();
  if (!attemptedUtc) return false;
  const cleanTarget = /^\d{4}-\d{2}-\d{2}$/.test(String(options.targetUtcDate || '').trim())
    ? String(options.targetUtcDate).trim()
    : null;
  const targetDayIso = cleanTarget || new Date(nowMs).toISOString().slice(0, 10);
  return attemptedUtc >= targetDayIso && (pin.save_count == null || pin.is_hydrated === false);
}

function isNonTransientDeepAttempt(fetchRes, fetchError, signal = null) {
  if (signal?.aborted || fetchError || !fetchRes || typeof fetchRes !== 'object') return false;
  if (fetchRes.ok !== true) return false;
  if (fetchRes.isTransient === true || fetchRes.is_transient_error === true) return false;
  if (fetchRes.rate_limited === true || fetchRes.rateLimited === true) return false;
  if (fetchRes.circuit_open === true || fetchRes.circuitOpen === true) return false;
  const outcome = classifyInspectPinOutcome(fetchRes, fetchError);
  if (outcome.isRateLimited || outcome.isTransient || outcome.isConfirmed404) return false;
  const status = Number(fetchRes.status);
  if (Number.isFinite(status) && status > 0 && (status < 200 || status >= 300)) return false;
  const errMsg = String(fetchRes.error || '').toLowerCase();
  if (/(?:breaker|circuit|timeout|aborted|rate[_ ]limit|429|403|econn|socket|network|fetch failed)/i.test(errMsg)) {
    return false;
  }
  return true;
}

/**
 * Deep Closeup Inspection for a single pin entity (Stage 2 fallback, In-Memory Enrichment, Zero DB writes).
 */
async function inspectPin(pin, kw, options = {}) {
  const signal = options.signal || null;
  if (signal?.aborted) return null;
  if (isPinConfirmedDeleted(pin)) return null;

  if (!options.skipGuard) {
    const guard = evaluateHydrationGuard(pin, options.nowMs ?? Date.now(), options);
    if (guard.lane === 'deleted') return null;
    if (!guard.shouldFetch && guard.reuseTelemetry) {
      return buildCachedCarryoverRecord(pin, kw, guard.reuseTelemetry);
    }
  }

  const hybridFn = typeof options.fetchPinHybridFn === 'function' ? options.fetchPinHybridFn : fetchPinHybrid;
  const htmlFn = typeof options.fetchPinFromPinterestFn === 'function' ? options.fetchPinFromPinterestFn : fetchPinFromPinterest;

  let detail = null;
  let isDead = false;
  let fetchError = null;
  let fetchRes = null;

  try {
    fetchRes = await hybridFn(pin.pin_id, signal ? { signal } : {});
    const { isRateLimited, isTransient, isConfirmed404: isConfirmedDead } = classifyInspectPinOutcome(fetchRes, null);
    const isBlockedOrTransient = isRateLimited || isTransient || fetchRes?.isTransient === true || Number(fetchRes?.status) === 403;
    if (!fetchRes?.ok && !isConfirmedDead && !isBlockedOrTransient && !signal?.aborted) {
      const retryJitter = options.skipJitter ? 0 : (500 + Math.floor(Math.random() * 600));
      if (retryJitter > 0) await new Promise((r) => setTimeout(r, retryJitter));
      fetchRes = await htmlFn(pin.pin_id, '', signal ? { signal } : undefined);
    }
  } catch (err) {
    fetchError = err;
    const { isRateLimited, isConfirmed404: isConfirmedDead } = classifyInspectPinOutcome(null, err);
    if (!isConfirmedDead && !isRateLimited && !signal?.aborted) {
      const retryJitter = options.skipJitter ? 0 : (500 + Math.floor(Math.random() * 600));
      if (retryJitter > 0) await new Promise((r) => setTimeout(r, retryJitter));
      try {
        fetchRes = await htmlFn(pin.pin_id, '', signal ? { signal } : undefined);
        fetchError = null;
      } catch (retryErr) {
        fetchError = retryErr;
      }
    }
  }

  let pinResourceChecked = false;
  let failureOutcome = null;
  const resolvedHybridPin = fetchRes?.pin || fetchRes?.data || null;

  if (fetchRes?.ok && resolvedHybridPin) {
    detail = resolvedHybridPin;
    pinResourceChecked = Boolean(
      fetchRes.fastPath === true || fetchRes.pinResourceChecked === true || detail.pin_resource_checked === true ||
      detail._pin_resource_checked === true || detail._source === 'PinResource' || detail.source === 'pin_resource_fast_path'
    );
    const hasLinkedInDetail = Boolean(
      detail.has_linked_annotations ||
      (Array.isArray(detail.annotations_with_links) && detail.annotations_with_links.length > 0) ||
      (Array.isArray(detail.annotations) && detail.annotations.some((a) => a && typeof a === 'object' && (a.url || a.idea_id)))
    );
    const resourceFn = typeof options.fetchPinFromPinResourceFn === 'function'
      ? options.fetchPinFromPinResourceFn
      : (typeof options.fetchPinHybridFn === 'function' ? null : fetchPinFromPinResource);
    if (!hasLinkedInDetail && !pinResourceChecked && resourceFn && /^\d{10,30}$/.test(String(pin.pin_id || '')) && !signal?.aborted) {
      try {
        const rawResource = await resourceFn(pin.pin_id, signal ? { signal } : undefined);
        const resourcePin = rawResource && typeof rawResource === 'object'
          ? (rawResource.ok === true && rawResource.pin ? rawResource.pin : (rawResource.ok === false ? null : rawResource))
          : null;
        if (resourcePin && typeof resourcePin === 'object') {
          pinResourceChecked = true;
          const resLinks = Array.isArray(resourcePin.annotations_with_links) ? resourcePin.annotations_with_links : [];
          if (Array.isArray(resourcePin.annotations) && resourcePin.annotations.length > 0 &&
            (resourcePin.has_linked_annotations || !Array.isArray(detail.annotations) || detail.annotations.length === 0)) {
            detail = {
              ...detail,
              annotations: resourcePin.annotations,
              tags: resourcePin.tags || detail.tags,
              annotations_with_links: resLinks.length > 0 ? resLinks : (detail.annotations_with_links || []),
              has_linked_annotations: Boolean(resourcePin.has_linked_annotations || resLinks.length > 0)
            };
          } else if (resLinks.length > 0) {
            detail = { ...detail, annotations_with_links: resLinks, has_linked_annotations: true };
          }
        }
      } catch (_) {}
    }
  } else {
    failureOutcome = classifyInspectPinOutcome(fetchRes, fetchError);
    if (failureOutcome.isRateLimited) {
      console.warn(`    [429 RATE LIMIT] Pin ${pin.pin_id} received 429; deferring to host circuit breaker.`);
    } else if (failureOutcome.isTransient) {
      console.warn(`    [TRANSIENT/TIMEOUT] Pin ${pin.pin_id} transient error (${fetchRes?.status || fetchError?.message || 'timeout'}).`);
    } else if (failureOutcome.isConfirmed404) {
      isDead = true;
      fetchError = '404_not_found';
    } else {
      console.warn(`    [!] Pin ${pin.pin_id} fetch warning (non-fatal, isolated):`, fetchRes?.error || fetchError?.message || 'Empty response');
    }
  }

  if (!options.skipJitter) {
    const usedFastPath = Boolean(fetchRes?.fastPath);
    const minJitter = usedFastPath ? SLEEP_MS_MIN : Math.max(900, SLEEP_MS_MIN);
    const maxJitter = usedFastPath ? SLEEP_MS_MAX : Math.max(1400, SLEEP_MS_MAX);
    const jitter = minJitter + Math.floor(Math.random() * Math.max(1, maxJitter - minJitter));
    await new Promise((r) => setTimeout(r, jitter));
  }

  const nonTransientDeepAttempt = !isDead && Boolean(detail) && isNonTransientDeepAttempt(fetchRes, fetchError, signal);
  if (!detail && !isDead) {
    const outcome = failureOutcome || classifyInspectPinOutcome(fetchRes, fetchError);
    const isCircuitOpen = fetchRes?.circuit_open === true || fetchRes?.circuitOpen === true;
    if (outcome.isRateLimited || outcome.isTransient || fetchRes?.isTransient === true || isCircuitOpen || Number(fetchRes?.status) === 403 || signal?.aborted) {
      options.onTransientError?.({
        pinId: pin?.pin_id ?? null, status: fetchRes?.status ?? null,
        rateLimited: Boolean(outcome.isRateLimited || isCircuitOpen), circuitOpen: isCircuitOpen
      });
    }
    return null;
  }
  return buildInspectedPinRecord(pin, detail, {
    fetchRes, fetchError, isDead, pinResourceChecked, nonTransientDeepAttempt,
    nowMs: options.nowMs ?? Date.now(), targetUtcDate: options.targetUtcDate ?? null, pidgetsPin: options.pidgetsPin ?? null
  }, kw);
}

/**
 * Two-Lane Concurrent Pin Inspection:
 * - Stage 1: Zero-cookie Pidgets 50x bulk pre-pass for all structurally complete pins.
 * - Stage 2: Deep `fetchPinHybrid` fallback ONLY for missing DNA, `--force-deep`, or Pidgets fallback cases.
 */
export async function inspectPinsConcurrently(pins, kw, label = 'Worker', options = {}) {
  if (!pins || pins.length === 0) {
    if (options.statsOut && typeof options.statsOut === 'object') {
      Object.assign(options.statsOut, {
        deadlineSkipped: 0, deadlineHit: false, pidgetsTransientSkipCount: 0,
        deepTransientSkipCount: 0, sameDayAttemptSkippedCount: 0, stampedStubCount: 0
      });
      if ('deferredPinIds' in options.statsOut || 'terminalSkippedCount' in options.statsOut) {
        Object.assign(options.statsOut, {
          terminalSkippedCount: 0, pidgetsRateLimited: false, pidgetsWafBlocked: false,
          pidgetsBreakerOpen: false, deepRateLimited: false, wwwBreakerOpen: false, deferredPinIds: []
        });
      }
    }
    return [];
  }
  const sem = new Semaphore(CONCURRENCY);
  const enrichedPins = [];
  const deferredPinSet = new Set();
  let completedCount = 0, pidgetsHitCount = 0, deepFallbackCount = 0, cacheHitCount = 0;
  let sameDayAttemptSkippedCount = 0, stampedStubCount = 0, deadlineSkippedCount = 0, terminalSkippedCount = 0;
  const total = pins.length;
  const nowMs = options.nowMs ?? Date.now();
  const deadlineMs = Number.isFinite(Number(options.deadlineMs)) && Number(options.deadlineMs) > 0 ? Number(options.deadlineMs) : null;
  const isPastDeadline = () => Boolean(deadlineMs && Date.now() >= deadlineMs);
  const batchPidgetsFn = typeof options.batchPidgetsFn === 'function' ? options.batchPidgetsFn : fetchPinsBatchFromPidgets;

  const pinDecisions = pins.map((p) => {
    const guard = evaluateHydrationGuard(p, nowMs, options);
    return { pin: p, guard, isSplitLanePidgets: isSplitLaneDeepPidgetsCandidate(p, guard), sameDayAttemptSkipped: isSameDayUnhydratableSkip(p, nowMs, options) };
  });

  const pidgetsCandidateIds = [];
  for (const { pin, guard, isSplitLanePidgets, sameDayAttemptSkipped } of pinDecisions) {
    const pid = String(pin?.pin_id || '').trim();
    if (!sameDayAttemptSkipped && (guard.lane === 'pidgets' || isSplitLanePidgets) && /^\d{10,30}$/.test(pid)) pidgetsCandidateIds.push(pid);
  }

  let pidgetsMap = new Map();
  let pidgetsTransientSkipCount = 0, deepTransientSkipCount = 0;
  let pidgetsRateLimited = false, pidgetsWafBlocked = false, deepRateLimited = false;
  const activePidgetsBreaker = options.circuitBreaker !== undefined ? options.circuitBreaker : globalPidgetsCircuitBreaker;
  let pidgetsBreakerOpen = Boolean(activePidgetsBreaker?.isOpen?.());
  let wwwBreakerOpen = Boolean(globalPinterestCircuitBreaker.isOpen());
  if (pidgetsCandidateIds.length > 0 && !options.signal?.aborted && !isPastDeadline()) {
    try {
      const batchRes = await batchPidgetsFn(pidgetsCandidateIds, {
        concurrency: 1,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(deadlineMs !== null ? { deadlineMs } : {}),
        ...(options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {})
      });
      if (batchRes instanceof Map) {
        pidgetsMap = batchRes;
        if (batchRes.rateLimited === true) {
          pidgetsRateLimited = true;
          for (const cid of pidgetsCandidateIds) {
            if (!pidgetsMap.has(cid)) pidgetsMap.set(cid, { pin_id: cid, is_missing: false, is_transient_error: true, rate_limited: true });
          }
        }
        for (const entry of pidgetsMap.values()) {
          if (entry?.is_transient_error === true) {
            if (entry.rate_limited === true) pidgetsRateLimited = true;
            if (Number(entry.status) === 403) pidgetsWafBlocked = true;
          }
        }
      }
      if (activePidgetsBreaker?.isOpen?.()) pidgetsBreakerOpen = true;
    } catch (pErr) {
      // Strict Pidgets purity: NEVER fall through to www.pinterest.com PinResource on Pidgets 429 or batch failure.
      console.warn(`  [!] ${label}: Stage-1 Pidgets 50x pre-pass transient failure (deferring ${pidgetsCandidateIds.length} candidate(s) with 0 PinResource fallback): ${pErr.message}`);
      const errStatus = Number(pErr?.status) || 0;
      const errBreakerOpen = pErr?.code === 'CIRCUIT_BREAKER_OPEN' || pErr?.name === 'CircuitBreakerOpenError';
      const errRateLimited = errStatus === 429 || errBreakerOpen;
      if (errRateLimited) pidgetsRateLimited = true;
      if (errStatus === 403) pidgetsWafBlocked = true;
      if (errBreakerOpen || activePidgetsBreaker?.isOpen?.()) pidgetsBreakerOpen = true;
      for (const cid of pidgetsCandidateIds) {
        if (!pidgetsMap.has(cid)) {
          pidgetsMap.set(cid, { pin_id: cid, is_missing: false, is_transient_error: true, rate_limited: errRateLimited, status: errStatus });
        }
      }
    }
  }

  console.log(`  [*] ${label}: Inspecting ${total} pins (Stage-1 Pidgets candidates: ${pidgetsCandidateIds.length}, Concurrency: ${CONCURRENCY}, Hub Batch: ${BATCH_SIZE})...`);

  const pool = pinDecisions.map(({ pin: p, guard, isSplitLanePidgets, sameDayAttemptSkipped }) => sem.run(async () => {
    const pid = String(p?.pin_id || '').trim();
    if (options.signal?.aborted) { if (pid) deferredPinSet.add(pid); return; }
    try {
      if (guard.lane === 'deleted') { terminalSkippedCount++; return; }
      if (sameDayAttemptSkipped) {
        sameDayAttemptSkippedCount++;
        const cachedRec = buildCachedCarryoverRecord(p, kw, {
          save_count: p.save_count != null ? Number(p.save_count) : null,
          repin_count: p.repin_count != null ? Number(p.repin_count) : null,
          comment_count: p.comment_count != null ? Number(p.comment_count) : null,
          share_count: p.share_count != null ? Number(p.share_count) : null,
          daily_save_velocity: null
        });
        cachedRec.is_hydrated = Boolean(p.is_hydrated && p.save_count != null);
        cachedRec.same_day_skipped = true;
        cachedRec.same_day_attempt_skipped = true;
        cachedRec.skip_db_flush = true;
        enrichedPins.push(cachedRec);
        return;
      }
      if (!guard.shouldFetch && guard.reuseTelemetry) {
        cacheHitCount++;
        const cachedRec = buildCachedCarryoverRecord(p, kw, guard.reuseTelemetry);
        if (guard.sameDaySkipped) {
          cachedRec.same_day_skipped = true;
          cachedRec.skip_db_flush = true;
        }
        enrichedPins.push(cachedRec);
        return;
      }

      const pidgetsPin = (guard.lane === 'pidgets' || isSplitLanePidgets) ? pidgetsMap.get(pid) : undefined;
      if (guard.lane === 'pidgets' && canSatisfyPinFromPidgets(p, pidgetsPin, nowMs, options)) {
        pidgetsHitCount++;
        enrichedPins.push(buildPidgetsEnrichedPin(p, pidgetsPin, kw));
        return;
      }

      if (isPastDeadline()) {
        deadlineSkippedCount += 1;
        if (pid) deferredPinSet.add(pid);
        return;
      }

      if (guard.lane === 'pidgets' && pidgetsPin?.is_transient_error === true) {
        pidgetsTransientSkipCount++;
        if (pidgetsPin.rate_limited === true) pidgetsRateLimited = true;
        if (Number(pidgetsPin.status) === 403) pidgetsWafBlocked = true;
        if (pid) deferredPinSet.add(pid);
        return;
      }

      deepFallbackCount++;
      let pinHadDeepTransient = false;
      const enriched = await inspectPin(p, kw, {
        ...options,
        skipGuard: true,
        nowMs,
        ...(isSplitLanePidgets && pidgetsPin ? { pidgetsPin } : {}),
        onTransientError: (info) => {
          pinHadDeepTransient = true;
          deepTransientSkipCount++;
          if (info?.rateLimited) deepRateLimited = true;
          if (info?.circuitOpen) wwwBreakerOpen = true;
          options.onTransientError?.(info);
        }
      });
      if (enriched) {
        if (enriched.scrape_failed === true && enriched.extra_meta?.hydration_attempted_utc) stampedStubCount++;
        enrichedPins.push(enriched);
      } else if (pinHadDeepTransient || options.signal?.aborted) {
        if (pid) deferredPinSet.add(pid);
      }
    } catch (err) {
      console.warn(`    [!] Pin #${p.pin_id} inspect error:`, err.message);
      if (options.signal?.aborted || isPastDeadline()) { if (pid) deferredPinSet.add(pid); }
    } finally {
      completedCount++;
      if (completedCount % 50 === 0 || completedCount === total) {
        console.log(`  [Progress] ${label}: Inspected ${completedCount}/${total} pins (${Math.round((completedCount / total) * 100)}%) [Pidgets: ${pidgetsHitCount} | Deep: ${deepFallbackCount} | Cache: ${cacheHitCount} | StampedStubs: ${stampedStubCount} | AttemptSkipped: ${sameDayAttemptSkippedCount} | PidgetsDeferred: ${pidgetsTransientSkipCount} | DeepDeferred: ${deepTransientSkipCount}]...`);
      }
    }
  }));

  await Promise.allSettled(pool);
  if (globalPinterestCircuitBreaker.isOpen()) wwwBreakerOpen = true;
  if (activePidgetsBreaker?.isOpen?.()) pidgetsBreakerOpen = true;
  if (options.statsOut && typeof options.statsOut === 'object') {
    const orderedDeferred = [];
    const seenDeferred = new Set();
    for (const p of pins) {
      const pid = String(p?.pin_id || '').trim();
      if (pid && deferredPinSet.has(pid) && !seenDeferred.has(pid)) { seenDeferred.add(pid); orderedDeferred.push(pid); }
    }
    Object.assign(options.statsOut, {
      deadlineSkipped: deadlineSkippedCount, deadlineHit: deadlineSkippedCount > 0,
      pidgetsTransientSkipCount, deepTransientSkipCount, sameDayAttemptSkippedCount, stampedStubCount,
      terminalSkippedCount, pidgetsRateLimited, pidgetsWafBlocked, pidgetsBreakerOpen,
      deepRateLimited, wwwBreakerOpen, deferredPinIds: orderedDeferred
    });
  }
  return enrichedPins;
}
