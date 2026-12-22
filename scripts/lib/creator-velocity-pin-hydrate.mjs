/**
 * scripts/lib/creator-velocity-pin-hydrate.mjs
 *
 * Pidgets pre-hydration, PinResource/HTML fallback ladder, and L0 authentic title
 * selection helpers for Creator Fleet Phase 2 & Mode B (`< 150 LOC`).
 */

import {
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinFromPinterest
} from '../../src/core/pinterest/index.mjs';
import {
  MAX_VISUAL_ANNOTATION_TAGS,
  sanitizeVisualAnnotations
} from '../../src/domain/pin-intelligence-titles.mjs';
import { resolveNonSelfRootPinId } from '../../src/domain/pin-intelligence-slim.mjs';
import { isPinTombstoned } from '../../src/lib/live-pin-sql.mjs';
import { evaluateLivePinMetricAcceptance } from '../../src/lib/math-hydration.mjs';
import { resolveCanonicalDeletedStatus } from '../../src/modules/pins/tombstone.mjs';
import { isStage1AnnotationCheckSatisfied } from '../../src/modules/workspaces/settings-helpers.mjs';
import { extractAuthenticPinTitle } from '../../src/domain/pin-title-engine.mjs';
import { CREATOR_PIDGETS_DEDUP_WINDOW_MS } from './creator-velocity-context.mjs';
import { resolveCreatorForceRefresh, isWithinCreatorPidgetsDedupWindow, isSameUtcCalendarDay } from './creator-velocity-velocity.mjs';

const REPIN_BACKFILL_COOLDOWN_MS = 24 * 3600 * 1000;

export function hasFreshRepinBackfillCheck(meta, nowMs = Date.now(), windowMs = REPIN_BACKFILL_COOLDOWN_MS) {
  const raw = meta?.repin_backfill_checked_at;
  if (!raw) return false;
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) && ts <= nowMs && (nowMs - ts) < windowMs;
}

export function resolveRefreshedPinTitle(fresh, existingPin, meta = {}) {
  const existingEval = extractAuthenticPinTitle(
    { pin_id: existingPin?.pin_id, title: existingPin?.title, description: existingPin?.description, destination_url: existingPin?.destination_url || existingPin?.link || '', metadata: meta },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );
  const freshEval = extractAuthenticPinTitle(
    {
      ...(fresh && typeof fresh === 'object' ? fresh : {}),
      pin_id: existingPin?.pin_id || fresh?.pin_id,
      destination_url: fresh?.link || fresh?.destination_url || existingPin?.destination_url || existingPin?.link || '',
      metadata: { ...meta, ...(fresh?.metadata && typeof fresh.metadata === 'object' ? fresh.metadata : {}) }
    },
    { allowSlugFallback: true, allowTagFallback: false, decodeEntities: true }
  );
  const autoAlt = freshEval.auto_alt_text || existingEval.auto_alt_text || meta?.auto_alt_text || '';
  if (freshEval.title && freshEval.title_tier >= existingEval.title_tier) {
    return { title: freshEval.title, title_tier: freshEval.title_tier, auto_alt_text: autoAlt };
  }
  if (existingEval.title) {
    return { title: existingEval.title, title_tier: existingEval.title_tier, auto_alt_text: autoAlt };
  }
  return { title: freshEval.title || '', title_tier: freshEval.title_tier, auto_alt_text: autoAlt };
}

export async function prehydrateCreatorCatalogWithPidgets(slicePins, options = {}) {
  const {
    useFreshnessGate = true, useUmpFields = false, includeAllValidPins = false,
    batchPidgetsFn = fetchPinsBatchFromPidgets, concurrency = 2, signal = null,
    nowMs = Date.now(), dedupWindowMs = CREATOR_PIDGETS_DEDUP_WINDOW_MS,
    emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7
  } = options;
  const forceRefresh = resolveCreatorForceRefresh(options);
  const effectiveConcurrency = Math.max(1, Math.min(8, Number(concurrency) || 2));
  const seenIds = new Set();
  const pidgetsIds = [];

  for (const p of (Array.isArray(slicePins) ? slicePins : [])) {
    const pid = String(p?.pin_id || '').trim();
    if (!/^\d{10,30}$/.test(pid) || seenIds.has(pid)) continue;
    const rawPrevSaves = useUmpFields ? (p.ump_saves ?? p.save_count) : (p.saves ?? p.save_count);
    const prevSaves = rawPrevSaves != null ? Math.max(0, Number(rawPrevSaves)) : null;
    const meta = (p.ump_metadata && typeof p.ump_metadata === 'object') ? p.ump_metadata : (p.metadata && typeof p.metadata === 'object' ? p.metadata : {});
    if (isPinTombstoned(p) || isPinTombstoned(meta)) continue;
    const rawPrevRepins = useUmpFields ? (p.ump_repins ?? p.repin_count) : (p.repins ?? p.repin_count);
    const prevRepins = rawPrevRepins != null ? Math.max(0, Number(rawPrevRepins)) : null;
    const needsRepinHydration = prevRepins === null && !hasFreshRepinBackfillCheck(meta, nowMs);
    if (useFreshnessGate && !forceRefresh && prevSaves != null && !needsRepinHydration) {
      if (isSameUtcCalendarDay(p.last_scraped_at, nowMs) && isWithinCreatorPidgetsDedupWindow(p.last_scraped_at, nowMs, dedupWindowMs)) continue;
    }
    if (includeAllValidPins || needsRepinHydration) {
      seenIds.add(pid); pidgetsIds.push(pid); continue;
    }
    const cleanAnnotations = sanitizeVisualAnnotations(p.visual_annotations ?? meta.visual_annotations, { maxItems: MAX_VISUAL_ANNOTATION_TAGS });
    const stage1Satisfied = isStage1AnnotationCheckSatisfied({
      visualAnnotations: cleanAnnotations,
      metadata: meta,
      retryEnabled: emptyAnnotationRetryEnabled,
      retryDays: emptyAnnotationRetryDays,
      nowMs
    });
    if (stage1Satisfied && p.created_at_pinterest) {
      seenIds.add(pid); pidgetsIds.push(pid);
    }
  }

  const combined = new Map();
  if (pidgetsIds.length === 0) return combined;
  try {
    const res = await batchPidgetsFn(pidgetsIds, { concurrency: effectiveConcurrency, ...(signal ? { signal } : {}) });
    if (res instanceof Map) {
      for (const [k, v] of res.entries()) combined.set(String(k), v);
    }
  } catch (_) {}
  return combined;
}

function toThrownDeletedEnvelope(err) {
  if (!err || typeof err !== 'object') return null;
  const st = Number(err.status ?? err.http_status ?? err.statusCode ?? 0);
  if (err.rate_limited === true || err.is_transient_error === true || st === 429 || (st >= 500 && st <= 599)) return null;
  if (st === 404 || st === 410 || err.confirmed_deleted === true || isPinTombstoned(err)) {
    return { ok: false, status: st === 410 ? 410 : 404, confirmed_deleted: true, deleted_status: resolveCanonicalDeletedStatus(err) };
  }
  return null;
}

export async function hydrateCreatorCatalogPinSource(p, ctx) {
  const {
    pidgetsPin, pidgetsSaves, pidgetsHasExplicitRepins, prevSaves,
    cleanExistingAnnotations, actuallyUsedPidgets: initialUsedPidgets,
    fetchPinFromPinResourceFn, fetchPinFromPinterestFn
  } = ctx;

  let actuallyUsedPidgets = initialUsedPidgets;
  let pinResourceChecked = false;
  let isConfirmedDeleted = false;
  let deletedStatus = null;
  let isRateLimited = false;
  let fresh = null;
  if (actuallyUsedPidgets) {
    fresh = { ...pidgetsPin, visual_annotations: cleanExistingAnnotations };
  } else {
    const rawResourceRes = await (
      typeof fetchPinFromPinResourceFn === 'function'
        ? fetchPinFromPinResourceFn(p.pin_id, { returnEnvelope: true })
        : fetchPinFromPinResource(p.pin_id, { returnEnvelope: true })
    ).catch(toThrownDeletedEnvelope);
    if (rawResourceRes && typeof rawResourceRes === 'object') {
      if ('ok' in rawResourceRes) {
        const resStatus = Number(rawResourceRes.status || 0);
        const isTransient = Boolean(rawResourceRes.is_transient_error === true || (resStatus >= 500 && resStatus <= 599));
        if (rawResourceRes.rate_limited === true || resStatus === 429) {
          isRateLimited = true;
        } else if (!isTransient && rawResourceRes.ok === false && (rawResourceRes.confirmed_deleted === true || resStatus === 404 || resStatus === 410 || isPinTombstoned(rawResourceRes))) {
          isConfirmedDeleted = true;
          deletedStatus = resolveCanonicalDeletedStatus(rawResourceRes);
        } else if (rawResourceRes.ok === true && rawResourceRes.pin && typeof rawResourceRes.pin === 'object') {
          pinResourceChecked = true;
          fresh = rawResourceRes.pin;
        }
      } else {
        const rawStatus = Number(rawResourceRes.status || 0);
        const isTransient = Boolean(rawResourceRes.is_transient_error === true || (rawStatus >= 500 && rawStatus <= 599));
        if (!isTransient && (isPinTombstoned(rawResourceRes) || rawResourceRes.confirmed_deleted === true || rawStatus === 404 || rawStatus === 410)) {
          isConfirmedDeleted = true;
          deletedStatus = resolveCanonicalDeletedStatus(rawResourceRes);
        } else if (!isTransient) {
          pinResourceChecked = true;
          fresh = rawResourceRes;
        }
      }
    }
  }
  if (isConfirmedDeleted || isRateLimited) {
    return { fresh: null, actuallyUsedPidgets: false, pinResourceChecked: false, isConfirmedDeleted, deletedStatus, isRateLimited };
  }
  const prevRepins = ctx.prevRepins ?? p?.ump_repins ?? p?.repins ?? p?.repin_count ?? null;
  const initialEval = fresh ? evaluateLivePinMetricAcceptance(fresh, { prevSaves, prevRepins }) : null;
  const skipHtmlFallback = Boolean(actuallyUsedPidgets && pidgetsHasExplicitRepins && pidgetsSaves === null);
  const needsHtmlFallback = !fresh || (!skipHtmlFallback && Boolean(
    initialEval && (initialEval.savesCollapsed || (!initialEval.acceptedSaves && (prevSaves ?? 0) > 0))
  ));

  if (needsHtmlFallback) {
    actuallyUsedPidgets = false;
    if (fresh && (initialEval?.savesCollapsed || !initialEval?.acceptedSaves)) {
      fresh = { ...fresh, saves: null, save_count: null, has_explicit_saves: false };
    }
    const fetchRes = await (typeof fetchPinFromPinterestFn === 'function' ? fetchPinFromPinterestFn(p.pin_id, '') : fetchPinFromPinterest(p.pin_id, '')).catch(toThrownDeletedEnvelope);
    const htmlStatus = Number(fetchRes?.status || 0);
    const htmlTransient = Boolean(fetchRes?.is_transient_error === true || (htmlStatus >= 500 && htmlStatus <= 599));
    if (fetchRes && fetchRes.ok === false && !fetchRes.rate_limited && !htmlTransient && htmlStatus !== 429 && (fetchRes.confirmed_deleted === true || htmlStatus === 404 || htmlStatus === 410)) {
      return {
        fresh: null,
        actuallyUsedPidgets: false,
        pinResourceChecked,
        isConfirmedDeleted: true,
        deletedStatus: resolveCanonicalDeletedStatus(fetchRes),
        isRateLimited: false
      };
    }
    if (fetchRes?.ok && fetchRes?.pin) {
      const htmlPin = fetchRes.pin;
      const htmlRawSaves = htmlPin.save_count ?? htmlPin.saves;
      const htmlSavesPatch = htmlRawSaves !== undefined && htmlRawSaves !== null
        ? { saves: htmlRawSaves, save_count: htmlRawSaves }
        : {};
      if (fresh) {
        const hasAuthPinResRepin = pinResourceChecked && typeof fresh.is_repin === 'boolean';
        const mergedIsRepin = hasAuthPinResRepin
          ? fresh.is_repin
          : (typeof htmlPin.is_repin === 'boolean' ? htmlPin.is_repin : fresh.is_repin);
        const hasExplicitRepin = typeof mergedIsRepin === 'boolean';
        const mergedRootPinId = resolveNonSelfRootPinId(fresh.root_pin_id || htmlPin.root_pin_id, p.pin_id);
        const mergedRootAgeVerified = mergedIsRepin === true
          ? Boolean((fresh.root_age_verified === true || htmlPin.root_age_verified === true) && mergedRootPinId)
          : Boolean(fresh.root_age_verified === true || htmlPin.root_age_verified === true);
        fresh = {
          ...fresh, ...htmlPin, ...htmlSavesPatch,
          ...(hasExplicitRepin ? { is_repin: mergedIsRepin, has_explicit_repin_flag: true } : {}),
          ...(mergedRootPinId ? { root_pin_id: mergedRootPinId } : { root_pin_id: null }),
          ...(typeof fresh.root_age_verified === 'boolean' || typeof htmlPin.root_age_verified === 'boolean' ? { root_age_verified: mergedRootAgeVerified } : {})
        };
      } else {
        const cleanRootPinId = resolveNonSelfRootPinId(htmlPin.root_pin_id, p.pin_id);
        fresh = { ...htmlPin, ...htmlSavesPatch, root_pin_id: cleanRootPinId };
      }
    }
  }

  if (fresh) {
    const finalEval = evaluateLivePinMetricAcceptance(fresh, { prevSaves, prevRepins });
    if (finalEval.savesCollapsed || (!finalEval.acceptedSaves && (fresh.saves != null || fresh.save_count != null))) {
      fresh = { ...fresh, saves: null, save_count: null, has_explicit_saves: false };
    }
    if (finalEval.repinsCollapsed) {
      fresh = { ...fresh, repins: null, repin_count: null, has_explicit_repins: false };
    }
  }

  const validPidgetsPin = Boolean(pidgetsPin && !pidgetsPin.is_missing && !pidgetsPin.is_transient_error);
  const pidgetsEval = validPidgetsPin ? evaluateLivePinMetricAcceptance(pidgetsPin, { prevSaves, prevRepins }) : null;
  const freshHasRepins = Boolean(fresh && (fresh.has_explicit_repins === true || Number(fresh.repins || fresh.repin_count || 0) > 0));
  if (fresh && validPidgetsPin && pidgetsHasExplicitRepins && pidgetsEval?.acceptedRepins && !freshHasRepins) {
    fresh = { ...fresh, repins: pidgetsEval.repinCount, repin_count: pidgetsEval.repinCount, has_explicit_repins: true };
  }
  if (!fresh && !ctx.requireDeepFields && validPidgetsPin && pidgetsHasExplicitRepins && pidgetsEval?.acceptedRepins) {
    actuallyUsedPidgets = true;
    const keepPidgetsSaves = pidgetsSaves !== null && pidgetsEval.acceptedSaves;
    fresh = {
      ...pidgetsPin,
      ...(keepPidgetsSaves
        ? { saves: pidgetsEval.saveCount, save_count: pidgetsEval.saveCount, has_explicit_saves: true }
        : { saves: null, save_count: null, has_explicit_saves: false }),
      repins: pidgetsEval.repinCount,
      repin_count: pidgetsEval.repinCount,
      has_explicit_repins: true,
      visual_annotations: cleanExistingAnnotations
    };
  }
  return { fresh, actuallyUsedPidgets, pinResourceChecked, isConfirmedDeleted: false, deletedStatus: null, isRateLimited: false };
}
