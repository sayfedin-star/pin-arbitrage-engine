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
import { Semaphore } from '../../src/utils.mjs';
import {
  parseIntEnv,
  isPinConfirmedDeleted,
  evaluateHydrationGuard,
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
    if (!fetchRes?.ok && !isConfirmedDead && !isRateLimited && !isTransient && !signal?.aborted) {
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
  const resolvedHybridPin = fetchRes?.pin || fetchRes?.data || null;

  if (fetchRes?.ok && resolvedHybridPin) {
    detail = resolvedHybridPin;
    pinResourceChecked = Boolean(
      fetchRes.fastPath === true ||
      fetchRes.pinResourceChecked === true ||
      detail.pin_resource_checked === true ||
      detail._pin_resource_checked === true ||
      detail._source === 'PinResource' ||
      detail.source === 'pin_resource_fast_path'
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
          if (
            Array.isArray(resourcePin.annotations) &&
            resourcePin.annotations.length > 0 &&
            (resourcePin.has_linked_annotations || !Array.isArray(detail.annotations) || detail.annotations.length === 0)
          ) {
            detail = {
              ...detail,
              annotations: resourcePin.annotations,
              tags: resourcePin.tags || detail.tags,
              annotations_with_links: resourcePin.annotations_with_links || detail.annotations_with_links || [],
              has_linked_annotations: Boolean(resourcePin.has_linked_annotations || (Array.isArray(resourcePin.annotations_with_links) && resourcePin.annotations_with_links.length > 0))
            };
          } else if (Array.isArray(resourcePin.annotations_with_links) && resourcePin.annotations_with_links.length > 0) {
            detail = {
              ...detail,
              annotations_with_links: resourcePin.annotations_with_links,
              has_linked_annotations: true
            };
          }
        }
      } catch (_) {}
    }
  } else {
    const outcome = classifyInspectPinOutcome(fetchRes, fetchError);
    if (outcome.isRateLimited) {
      console.warn(`    [429 RATE LIMIT] Pin ${pin.pin_id} received 429; deferring to host circuit breaker.`);
    } else if (outcome.isTransient) {
      console.warn(`    [TRANSIENT/TIMEOUT] Pin ${pin.pin_id} transient error (${fetchRes?.status || fetchError?.message || 'timeout'}).`);
    } else if (outcome.isConfirmed404) {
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

  if (!detail && !isDead) return null;
  return buildInspectedPinRecord(pin, detail, { fetchRes, fetchError, isDead, pinResourceChecked }, kw);
}

/**
 * Two-Lane Concurrent Pin Inspection:
 * - Stage 1: Zero-cookie Pidgets 50x bulk pre-pass for all structurally complete pins.
 * - Stage 2: Deep `fetchPinHybrid` fallback ONLY for missing DNA, `--force-deep`, or Pidgets fallback cases.
 */
export async function inspectPinsConcurrently(pins, kw, label = 'Worker', options = {}) {
  if (!pins || pins.length === 0) return [];
  const sem = new Semaphore(CONCURRENCY);
  const enrichedPins = [];
  let completedCount = 0;
  let pidgetsHitCount = 0;
  let deepFallbackCount = 0;
  let cacheHitCount = 0;
  const total = pins.length;
  const nowMs = options.nowMs ?? Date.now();
  const deadlineMs = Number.isFinite(Number(options.deadlineMs)) && Number(options.deadlineMs) > 0
    ? Number(options.deadlineMs)
    : null;
  const isPastDeadline = () => Boolean(deadlineMs && Date.now() >= deadlineMs);
  const batchPidgetsFn = typeof options.batchPidgetsFn === 'function' ? options.batchPidgetsFn : fetchPinsBatchFromPidgets;

  const pinDecisions = pins.map((p) => ({
    pin: p,
    guard: evaluateHydrationGuard(p, nowMs, options)
  }));

  const pidgetsCandidateIds = [];
  for (const { pin, guard } of pinDecisions) {
    const pid = String(pin?.pin_id || '').trim();
    if (guard.lane === 'pidgets' && /^\d{10,30}$/.test(pid)) {
      pidgetsCandidateIds.push(pid);
    }
  }

  let pidgetsMap = new Map();
  let pidgetsTransientSkipCount = 0;
  if (pidgetsCandidateIds.length > 0 && !options.signal?.aborted && !isPastDeadline()) {
    try {
      const batchRes = await batchPidgetsFn(pidgetsCandidateIds, {
        concurrency: 5,
        ...(options.signal ? { signal: options.signal } : {})
      });
      if (batchRes instanceof Map) pidgetsMap = batchRes;
    } catch (pErr) {
      console.warn(`  [!] ${label}: Stage-1 Pidgets 50x pre-pass warning (falling back to Stage 2): ${pErr.message}`);
    }
  }

  console.log(`  [*] ${label}: Inspecting ${total} pins (Stage-1 Pidgets candidates: ${pidgetsCandidateIds.length}, Concurrency: ${CONCURRENCY}, Hub Batch: ${BATCH_SIZE})...`);

  const pool = pinDecisions.map(({ pin: p, guard }) => sem.run(async () => {
    if (options.signal?.aborted || isPastDeadline()) return;
    try {
      if (guard.lane === 'deleted') return;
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

      if (guard.lane === 'pidgets') {
        const pidgetsPin = pidgetsMap.get(String(p.pin_id));
        if (canSatisfyPinFromPidgets(p, pidgetsPin, nowMs, options)) {
          pidgetsHitCount++;
          enrichedPins.push(buildPidgetsEnrichedPin(p, pidgetsPin, kw));
          return;
        }
        if (pidgetsPin?.is_transient_error === true) {
          pidgetsTransientSkipCount++;
          return;
        }
      }

      deepFallbackCount++;
      const enriched = await inspectPin(p, kw, { ...options, skipGuard: true, nowMs });
      if (enriched) enrichedPins.push(enriched);
    } catch (err) {
      console.warn(`    [!] Pin #${p.pin_id} inspect error:`, err.message);
    } finally {
      completedCount++;
      if (completedCount % 50 === 0 || completedCount === total) {
        console.log(`  [Progress] ${label}: Inspected ${completedCount}/${total} pins (${Math.round((completedCount / total) * 100)}%) [Pidgets: ${pidgetsHitCount} | Deep: ${deepFallbackCount} | Cache: ${cacheHitCount} | PidgetsDeferred: ${pidgetsTransientSkipCount}]...`);
      }
    }
  }));

  await Promise.allSettled(pool);
  return enrichedPins;
}
