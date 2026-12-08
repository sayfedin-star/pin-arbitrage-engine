/**
 * scripts/lib/creator-velocity-pin-refresh.mjs
 *
 * 50-pin Pidgets pre-hydration and PinResource/HTML fallback enrichment
 * for Creator Fleet Phase 2 & Mode B catalog refresh.
 */

import {
  fetchPinFromPinResource,
  fetchPinsBatchFromPidgets,
  fetchPinFromPinterest
} from '../../src/core/pinterest/index.mjs';
import { isRepinHydrationJump } from '../../src/lib/math.mjs';
import { shouldSkipFreshPinEnrichment, sanitizeVisualAnnotations } from '../../src/domain/pin-intelligence.mjs';
import { hasFreshDeepDnaCheck } from '../../src/domain/pin-intelligence-meta.mjs';
import {
  CREATOR_PIDGETS_DEDUP_WINDOW_MS
} from './creator-velocity-context.mjs';
import {
  resolveCreatorForceRefresh,
  isWithinCreatorPidgetsDedupWindow,
  computeNormalized24hVelocity
} from './creator-velocity-velocity.mjs';

const REPIN_BACKFILL_COOLDOWN_MS = 24 * 3600 * 1000;

function hasFreshRepinBackfillCheck(meta, nowMs = Date.now(), windowMs = REPIN_BACKFILL_COOLDOWN_MS) {
  const raw = meta?.repin_backfill_checked_at;
  if (!raw) return false;
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) && ts <= nowMs && (nowMs - ts) < windowMs;
}

/**
 * Stage-1 concurrent 50-pin Pidgets pre-pass for Phase 2 slices.
 * Passes the full `pidgetsIds` array directly into `batchPidgetsFn` so `fetchPinsBatchFromPidgets`
 * executes its built-in concurrent worker pool (`concurrency: 4`) while respecting `widgets` AIMD.
 */
export async function prehydrateCreatorCatalogWithPidgets(slicePins, options = {}) {
  const {
    useFreshnessGate = true,
    useUmpFields = false,
    includeAllValidPins = false,
    batchPidgetsFn = fetchPinsBatchFromPidgets,
    concurrency = 4,
    signal = null,
    nowMs = Date.now(),
    dedupWindowMs = CREATOR_PIDGETS_DEDUP_WINDOW_MS
  } = options;
  const forceRefresh = resolveCreatorForceRefresh(options);
  const effectiveConcurrency = Math.max(1, Math.min(8, Number(concurrency) || 4));

  const seenIds = new Set();
  const pidgetsIds = [];
  for (const p of (Array.isArray(slicePins) ? slicePins : [])) {
    const pid = String(p?.pin_id || '').trim();
    if (!/^\d{10,30}$/.test(pid) || seenIds.has(pid)) continue;
    const rawPrevSaves = useUmpFields ? (p.ump_saves ?? p.save_count) : (p.saves ?? p.save_count);
    const prevSaves = rawPrevSaves != null ? Math.max(0, Number(rawPrevSaves)) : null;
    const meta = (p.ump_metadata && typeof p.ump_metadata === 'object')
      ? p.ump_metadata
      : (p.metadata && typeof p.metadata === 'object' ? p.metadata : {});
    const rawPrevRepins = useUmpFields ? (p.ump_repins ?? p.repin_count) : (p.repins ?? p.repin_count);
    const prevRepins = rawPrevRepins != null ? Math.max(0, Number(rawPrevRepins)) : null;
    const needsRepinHydration = prevRepins === null && !hasFreshRepinBackfillCheck(meta, nowMs);
    if (useFreshnessGate && !forceRefresh && prevSaves != null && !needsRepinHydration) {
      if (isWithinCreatorPidgetsDedupWindow(p.last_scraped_at, nowMs, dedupWindowMs)) {
        continue;
      }
    }
    if (includeAllValidPins || needsRepinHydration) {
      seenIds.add(pid);
      pidgetsIds.push(pid);
      continue;
    }
    const cleanAnnotations = sanitizeVisualAnnotations(p.visual_annotations ?? meta.visual_annotations, { maxItems: 15 });
    const hasAnnotationsOrFreshCheck = cleanAnnotations.length > 0 || hasFreshDeepDnaCheck(meta, { nowMs });
    if (hasAnnotationsOrFreshCheck && p.created_at_pinterest) {
      seenIds.add(pid);
      pidgetsIds.push(pid);
    }
  }

  const combined = new Map();
  if (pidgetsIds.length === 0) return combined;

  try {
    const res = await batchPidgetsFn(pidgetsIds, {
      concurrency: effectiveConcurrency,
      ...(signal ? { signal } : {})
    });
    if (res instanceof Map) {
      for (const [k, v] of res.entries()) {
        combined.set(String(k), v);
      }
    }
  } catch (_) {}
  return combined;
}

/**
 * Shared pin enrichment and metric computation helper for Mode A Phase 2 & Mode B catalog refresh.
 */
export async function processCreatorCatalogPin(p, options, collectors) {
  const {
    fallbackUsername = '',
    useFreshnessGate = false,
    useUmpFields = false,
    pidgetsMap = null,
    requireDeepFields = false,
    pidgetsOnly = false,
    tryConsumeDeepFallbackFn = null,
    fetchPinFromPinResourceFn = null,
    fetchPinFromPinterestFn = null,
    nowMs = Date.now(),
    dedupWindowMs = CREATOR_PIDGETS_DEDUP_WINDOW_MS
  } = options;
  const forceRefresh = resolveCreatorForceRefresh(options);
  const { refreshedPins, metricSnapshots, masterPinsToSync } = collectors;
  const effectivePidgetsMap = pidgetsMap instanceof Map ? pidgetsMap : (collectors.pidgetsMap instanceof Map ? collectors.pidgetsMap : null);

  const rawPrevSaves = useUmpFields ? (p.ump_saves ?? p.save_count) : (p.saves ?? p.save_count);
  const prevSaves = rawPrevSaves != null ? Math.max(0, Number(rawPrevSaves)) : null;
  const rawPrevRepins = useUmpFields ? (p.ump_repins ?? p.repin_count) : (p.repins ?? p.repin_count);
  const prevRepins = rawPrevRepins != null ? Math.max(0, Number(rawPrevRepins)) : null;
  const prevComments = Math.max(0, Number(useUmpFields ? (p.ump_comments ?? p.comment_count ?? 0) : (p.comments ?? p.comment_count ?? 0)));
  const prevShares = Math.max(0, Number(p.share_count ?? p.shares ?? 0));
  const prevVelocity = useUmpFields
    ? ((p.prev_velocity != null || p.ump_velocity != null) ? Number(p.prev_velocity ?? p.ump_velocity) : null)
    : (p.velocity != null ? Number(p.velocity) : null);

  const meta = (p.ump_metadata && typeof p.ump_metadata === 'object')
    ? p.ump_metadata
    : (p.metadata && typeof p.metadata === 'object' ? p.metadata : {});
  const cleanExistingAnnotations = sanitizeVisualAnnotations(p.visual_annotations ?? meta.visual_annotations, { maxItems: 15 });
  const hasExistingAnnotations = cleanExistingAnnotations.length > 0;
  const hasFreshDeepDna = hasFreshDeepDnaCheck(meta, { nowMs });
  const hasAnnotationsOrFreshDeepDna = hasExistingAnnotations || hasFreshDeepDna;

  const masterSnapshot = {
    last_scraped_at: p.last_scraped_at,
    save_count: prevSaves,
    created_at_pinterest: p.created_at_pinterest,
    is_hydrated: p.is_hydrated ?? true,
    visual_annotations: cleanExistingAnnotations,
    image_signature: p.image_signature,
    creation_method: p.creation_method,
    metadata: meta
  };

  const needsRepinHydration = prevRepins === null && !hasFreshRepinBackfillCheck(meta, nowMs);
  const isWithinDedupWindow = isWithinCreatorPidgetsDedupWindow(p.last_scraped_at, nowMs, dedupWindowMs);
  const isFreshWithin18h = shouldSkipFreshPinEnrichment(masterSnapshot, 18, nowMs) || (
    hasFreshDeepDna &&
    Boolean(p.created_at_pinterest) &&
    isWithinCreatorPidgetsDedupWindow(p.last_scraped_at, nowMs, 18 * 3600 * 1000)
  );
  const pushCacheHit = (stampRepinBackfillCheck = false) => {
    refreshedPins.push({
      pin_id: String(p.pin_id),
      saves: prevSaves,
      repins: prevRepins,
      comments: prevComments,
      share_count: Number(p.ump_shares ?? p.share_count ?? 0),
      velocity: null,
      delta_saves: null,
      delta_repins: null,
      from_hydration_cache: true,
      was_live_scraped: false
    });
    if (stampRepinBackfillCheck) {
      masterPinsToSync.push({
        pin_id: String(p.pin_id),
        competitor_id: p.competitor_id != null ? Number(p.competitor_id) : (options.competitorId != null ? Number(options.competitorId) : null),
        board_id: String(p.board_id || '').trim() || null,
        creator_username: useUmpFields ? fallbackUsername : (p.account_username || fallbackUsername || ''),
        board_name: p.board_name || '',
        title: p.title || '',
        domain: useUmpFields ? '' : (p.domain || ''),
        destination_url: p.destination_url || p.link || '',
        image_url: p.image_url || '',
        description: useUmpFields ? (p.description || '') : '',
        visual_annotations: cleanExistingAnnotations,
        image_signature: p.image_signature || null,
        creation_method: p.creation_method || null,
        created_at_pinterest: p.created_at_pinterest || null,
        saves: prevSaves,
        repins: prevRepins,
        comments: prevComments,
        share_count: Number(p.ump_shares ?? p.share_count ?? 0),
        velocity: null,
        daily_save_velocity: null,
        delta_saves_24h: null,
        daily_repin_velocity: null,
        delta_repins_24h: null,
        is_hydrated: Boolean(p.is_hydrated || prevSaves != null),
        from_hydration_cache: true,
        was_live_scraped: false,
        metadata: { ...meta, repin_backfill_checked_at: new Date(nowMs).toISOString() }
      });
    }
    return { refreshed: true, usedPidgets: false, fromCache: true };
  };

  if (useFreshnessGate && !forceRefresh && prevSaves != null && !needsRepinHydration && !requireDeepFields && (pidgetsOnly || (hasAnnotationsOrFreshDeepDna && p.created_at_pinterest))) {
    if (isWithinDedupWindow) return pushCacheHit(false);
  }

  const pidgetsPin = effectivePidgetsMap ? effectivePidgetsMap.get(String(p.pin_id)) : null;
  if (pidgetsPin?.is_transient_error === true && !requireDeepFields) {
    return { refreshed: false, usedPidgets: false, fromCache: false, deferredTransient: true };
  }
  const pidgetsSaves = (pidgetsPin && !pidgetsPin.is_missing && !pidgetsPin.is_transient_error && pidgetsPin.has_explicit_saves && pidgetsPin.saves != null)
    ? Math.max(0, Number(pidgetsPin.saves))
    : null;
  const pidgetsSavesConsistent = pidgetsSaves !== null
    && !(pidgetsSaves === 0 && (prevSaves ?? 0) > 0)
    && !(prevSaves != null && prevSaves > 0 && pidgetsSaves < prevSaves * 0.8);
  const pidgetsHasExplicitRepins = Boolean(
    pidgetsPin && !pidgetsPin.is_missing && !pidgetsPin.is_transient_error && pidgetsPin.has_explicit_repins === true && pidgetsPin.repins != null
  );
  const savesAlreadyFreshForRepinOnly = Boolean(pidgetsOnly || isWithinDedupWindow || isFreshWithin18h);
  const isRepinBackfillWithPidgets = Boolean(
    !requireDeepFields &&
    prevSaves != null &&
    prevRepins === null &&
    pidgetsHasExplicitRepins &&
    (pidgetsSavesConsistent || (pidgetsSaves === null && savesAlreadyFreshForRepinOnly))
  );
  const canUsePidgets = Boolean(
    isRepinBackfillWithPidgets || (
      !requireDeepFields &&
      (pidgetsOnly || (hasAnnotationsOrFreshDeepDna && p.created_at_pinterest)) &&
      pidgetsPin &&
      !pidgetsPin.is_missing &&
      !pidgetsPin.is_transient_error &&
      pidgetsSavesConsistent
    )
  );

  if (!canUsePidgets && pidgetsOnly) {
    return { refreshed: false, usedPidgets: false, fromCache: false };
  }

  if (!canUsePidgets && useFreshnessGate && !forceRefresh && prevSaves != null && !requireDeepFields) {
    if (needsRepinHydration && (isWithinDedupWindow || isFreshWithin18h)) {
      return pushCacheHit(Boolean(pidgetsPin));
    }
    if (!needsRepinHydration && !pidgetsPin && isFreshWithin18h) {
      return pushCacheHit(false);
    }
  }

  let fallbackToRepinOnlyPidgets = false;
  if (!canUsePidgets && typeof tryConsumeDeepFallbackFn === 'function' && !tryConsumeDeepFallbackFn()) {
    if (!requireDeepFields && prevSaves != null && prevRepins === null && pidgetsHasExplicitRepins && pidgetsSaves === null) {
      fallbackToRepinOnlyPidgets = true;
    } else {
      return { refreshed: false, usedPidgets: false, fromCache: false, deepFallbackCapped: true };
    }
  }

  let actuallyUsedPidgets = canUsePidgets || fallbackToRepinOnlyPidgets;
  let fresh = actuallyUsedPidgets
    ? { ...pidgetsPin, visual_annotations: cleanExistingAnnotations }
    : await (typeof fetchPinFromPinResourceFn === 'function' ? fetchPinFromPinResourceFn(p.pin_id) : fetchPinFromPinResource(p.pin_id)).catch(() => null);
  const rawSaves = fresh ? Math.max(0, Number(fresh.saves || fresh.save_count || 0)) : 0;
  const skipHtmlFallbackForRepinOnlyPidgets = Boolean(actuallyUsedPidgets && pidgetsHasExplicitRepins && pidgetsSaves === null);

  if (!fresh || (!skipHtmlFallbackForRepinOnlyPidgets && ((rawSaves === 0 && (prevSaves ?? 0) > 0) || (prevSaves != null && prevSaves > 0 && rawSaves < prevSaves * 0.8)))) {
    actuallyUsedPidgets = false;
    const fetchRes = await (typeof fetchPinFromPinterestFn === 'function' ? fetchPinFromPinterestFn(p.pin_id, '') : fetchPinFromPinterest(p.pin_id, '')).catch(() => null);
    if (fetchRes?.ok && fetchRes?.pin) {
      if (fresh) {
        const mergedIsRepin = Boolean(fresh.is_repin === true || fetchRes.pin.is_repin === true);
        const hasExplicitRepin = Boolean(fresh.has_explicit_repin_flag || fetchRes.pin.has_explicit_repin_flag || mergedIsRepin);
        const mergedRootPinId = fresh.root_pin_id || fetchRes.pin.root_pin_id || null;
        const mergedRootAgeVerified = mergedIsRepin
          ? Boolean((fresh.root_age_verified === true || fetchRes.pin.root_age_verified === true) && mergedRootPinId)
          : Boolean(fresh.root_age_verified === true || fetchRes.pin.root_age_verified === true);
        fresh = {
          ...fresh,
          ...fetchRes.pin,
          ...(hasExplicitRepin ? { is_repin: mergedIsRepin, has_explicit_repin_flag: true } : {}),
          ...(mergedRootPinId ? { root_pin_id: mergedRootPinId } : {}),
          ...(typeof fresh.root_age_verified === 'boolean' || typeof fetchRes.pin.root_age_verified === 'boolean'
            ? { root_age_verified: mergedRootAgeVerified }
            : {})
        };
      } else {
        fresh = fetchRes.pin;
      }
    }
  }

  const freshHasRepins = Boolean(fresh && (fresh.has_explicit_repins === true || Number(fresh.repins || fresh.repin_count || 0) > 0));
  if (fresh && pidgetsHasExplicitRepins && !freshHasRepins) {
    fresh = { ...fresh, repins: pidgetsPin.repins, repin_count: pidgetsPin.repins, has_explicit_repins: true };
  }

  if (!fresh && pidgetsPin && !pidgetsPin.is_missing && !pidgetsPin.is_transient_error && (pidgetsSaves !== null || pidgetsHasExplicitRepins)) {
    actuallyUsedPidgets = true;
    fresh = { ...pidgetsPin, visual_annotations: cleanExistingAnnotations };
  }

  if (!fresh) return { refreshed: false, usedPidgets: false, fromCache: false };

  const hasExplicitFreshSaves = fresh.has_explicit_saves === true || (fresh.saves != null && Number.isFinite(Number(fresh.saves))) || (fresh.save_count != null && Number.isFinite(Number(fresh.save_count)));
  const rawFreshSavesNum = hasExplicitFreshSaves ? Number(fresh.saves ?? fresh.save_count ?? 0) : null;
  const rawFreshSaves = (rawFreshSavesNum !== null && Number.isFinite(rawFreshSavesNum)) ? Math.max(0, rawFreshSavesNum) : null;
  const hasExplicitFreshRepins = fresh.has_explicit_repins === true;
  const rawFreshRepinsNum = (fresh.repins != null || fresh.repin_count != null) ? Number(fresh.repins ?? fresh.repin_count ?? 0) : null;
  const rawFreshRepins = (rawFreshRepinsNum !== null && Number.isFinite(rawFreshRepinsNum)) ? Math.max(0, rawFreshRepinsNum) : null;
  const rawFreshCommentsNum = Number(fresh.comments ?? fresh.comment_count ?? prevComments);
  const rawFreshComments = Number.isFinite(rawFreshCommentsNum) ? Math.max(0, rawFreshCommentsNum) : prevComments;
  const freshSharesNum = Number(fresh.share_count ?? fresh.shares ?? (useUmpFields ? 0 : prevShares));
  const freshShares = Number.isFinite(freshSharesNum) ? Math.max(0, freshSharesNum) : (useUmpFields ? 0 : prevShares);

  const freshRepins = (rawFreshRepins !== null && (rawFreshRepins > 0 || hasExplicitFreshRepins)) ? rawFreshRepins : prevRepins;
  const freshSaves = (rawFreshSaves !== null && (rawFreshSaves > 0 || hasExplicitFreshSaves)) ? rawFreshSaves : prevSaves;
  const freshComments = rawFreshComments >= 0 && (fresh.comments != null || fresh.comment_count != null) ? rawFreshComments : prevComments;

  const totalReactions = (typeof fresh.reactions === 'object' && fresh.reactions !== null)
    ? Object.values(fresh.reactions).reduce((acc, v) => acc + (Number(v) || 0), 0)
    : Number(fresh.reactions || 0);

  const resolvedBoardId = String(
    p.board_id || fresh.board_id || fresh.board?.entityId || fresh.board?.id || ''
  ).trim() || null;

  const baseMasterRecord = {
    pin_id: String(p.pin_id),
    competitor_id: p.competitor_id != null ? Number(p.competitor_id) : (options.competitorId != null ? Number(options.competitorId) : null),
    board_id: resolvedBoardId,
    creator_username: useUmpFields ? fallbackUsername : (p.account_username || fallbackUsername || ''),
    board_name: p.board_name || fresh.board_name || fresh.board?.name || '',
    title: fresh.title || p.title || '',
    domain: fresh.domain || fresh.link_domain || (useUmpFields ? '' : (p.domain || '')),
    destination_url: fresh.link || fresh.destination_url || p.destination_url || p.link || '',
    image_url: fresh.image_url || p.image_url || '',
    description: fresh.description || (useUmpFields ? (p.description || '') : ''),
    alt_text: fresh.alt_text || (useUmpFields ? '' : (p.alt_text || '')),
    dominant_color: (() => {
      const c = String(fresh.dominant_color || (useUmpFields ? '' : (p.dominant_color || ''))).trim();
      return (!c || c.toLowerCase() === '#888888') ? null : c;
    })(),
    visual_annotations: sanitizeVisualAnnotations(
      fresh.visual_annotations || fresh.annotations || (useUmpFields ? cleanExistingAnnotations : (p.annotations || cleanExistingAnnotations)),
      { maxItems: 15 }
    ),
    image_signature: fresh.image_signature || p.image_signature || null,
    creation_method: fresh.creation_method || fresh.method || p.creation_method || null,
    created_at_pinterest: p.created_at_pinterest || fresh.created_at_pinterest || fresh.created_at || null,
    ...(typeof fresh.is_repin === 'boolean'
      ? { is_repin: fresh.is_repin, has_explicit_repin_flag: fresh.has_explicit_repin_flag ?? true }
      : (typeof p.is_repin === 'boolean'
        ? { is_repin: p.is_repin, has_explicit_repin_flag: Boolean(p.root_age_verified === true || p.is_repin === true) }
        : {})),
    ...(fresh.root_pin_id || p.root_pin_id ? { root_pin_id: fresh.root_pin_id || p.root_pin_id } : {}),
    ...(typeof fresh.root_age_verified === 'boolean'
      ? { root_age_verified: fresh.root_age_verified }
      : (p.root_age_verified === true ? { root_age_verified: true } : {})),
    repins: freshRepins,
    comments: freshComments,
    share_count: freshShares,
    reactions: fresh.reactions || {},
    metadata: {
      ...meta,
      ...(fresh.metadata && typeof fresh.metadata === 'object' ? fresh.metadata : {}),
      ...(!actuallyUsedPidgets ? { deep_dna_checked_at: new Date(nowMs).toISOString() } : {}),
      ...(prevRepins === null && freshRepins === null ? { repin_backfill_checked_at: new Date(nowMs).toISOString() } : {})
    }
  };

  if (freshSaves === null) {
    refreshedPins.push({
      pin_id: String(p.pin_id),
      saves: null,
      repins: freshRepins,
      comments: freshComments,
      share_count: freshShares,
      velocity: null,
      delta_saves: null,
      delta_repins: null
    });
    masterPinsToSync.push({
      ...baseMasterRecord,
      saves: null,
      velocity: null,
      daily_repin_velocity: null,
      delta_repins_24h: null,
      is_hydrated: false
    });
  } else {
    const prevIsHydrated = Boolean(p.is_hydrated);
    const pinCreatedAt = p.created_at_pinterest || fresh.created_at_pinterest || fresh.created_at || null;
    const hasLiveFreshSaves = hasExplicitFreshSaves && rawFreshSaves !== null;
    const hasFreshRepins = freshRepins !== null;

    let velocity = null;
    let deltaSaves = null;
    let isSameDay = true;
    let elapsedDays = 0;
    if (hasLiveFreshSaves) {
      const saveVel = computeNormalized24hVelocity(
        p,
        freshSaves,
        prevSaves,
        prevVelocity ?? 0,
        hasFreshRepins ? freshRepins : 0,
        prevRepins,
        { prevIsHydrated, pinCreatedAt, nowMs }
      );
      velocity = saveVel.velocity;
      deltaSaves = saveVel.deltaSaves;
      isSameDay = saveVel.isSameDay;
      elapsedDays = saveVel.elapsedDays;
    }

    let deltaRepins = null;
    let dailyRepinVelocity = null;
    if (hasFreshRepins && hasLiveFreshSaves && !isSameDay) {
      const safePrevRepins = prevRepins ?? 0;
      const isRepinJump = isRepinHydrationJump(
        { save_count: prevSaves, repin_count: prevRepins, is_hydrated: prevIsHydrated },
        { save_count: freshSaves, repin_count: freshRepins },
        { prevIsHydrated, elapsedDays: Math.max(1, elapsedDays), pinCreatedAt }
      );
      const rawMultiDayRepinDelta = isRepinJump ? 0 : Math.max(0, freshRepins - safePrevRepins);
      deltaRepins = Math.min(25000, Math.round(rawMultiDayRepinDelta / Math.max(1, elapsedDays)));
      dailyRepinVelocity = Math.min(25000, Math.round((rawMultiDayRepinDelta / Math.max(1, elapsedDays)) * 100) / 100);
    }

    refreshedPins.push({
      pin_id: String(p.pin_id),
      saves: freshSaves,
      repins: freshRepins,
      comments: freshComments,
      share_count: freshShares,
      velocity,
      delta_saves: deltaSaves,
      delta_repins: deltaRepins,
      ...(!hasLiveFreshSaves ? { from_hydration_cache: true, was_live_scraped: false } : {})
    });

    if (Array.isArray(metricSnapshots) && hasLiveFreshSaves) {
      metricSnapshots.push({
        pin_id: String(p.pin_id),
        saves: freshSaves,
        repins: freshRepins,
        comments: freshComments,
        share_count: freshShares,
        reaction_count: totalReactions,
        velocity,
        repin_velocity: dailyRepinVelocity
      });
    }

    masterPinsToSync.push({
      ...baseMasterRecord,
      saves: freshSaves,
      repins: freshRepins,
      velocity,
      daily_save_velocity: velocity,
      delta_saves_24h: (!hasLiveFreshSaves || isSameDay || deltaSaves === null) ? null : (velocity != null ? Math.round(velocity) : null),
      daily_repin_velocity: dailyRepinVelocity,
      delta_repins_24h: deltaRepins,
      is_hydrated: true,
      ...(!hasLiveFreshSaves ? { from_hydration_cache: true, was_live_scraped: false } : {})
    });
  }

  return { refreshed: true, usedPidgets: actuallyUsedPidgets, fromCache: false };
}
