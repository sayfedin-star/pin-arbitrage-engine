/**
 * src/modules/newborn/harvester-guest-fallback.mjs
 *
 * Layer-4 Guest-Fallback Router View & Surface Diagnostics Helpers (`<= 190 NL`, 0 SCCs).
 * Prevents Zone-A fallback from blindly forcing `zone: 'ZERO_COOKIE'` onto auth-only endpoints
 * (`home_feed` / `UserHomefeedResource`, `zero_query_popular` / `SearchTabResource`,
 * `board_more_ideas`, `related_pin_feed`), while allowing `ZERO_COOKIE` (`STRICT_ZERO`) surfaces
 * (`related_modules` / `RelatedModulesResource`, `best_pins_ideas` / `BestPinsFeedAltResource`,
 * `trends_api`, `board_feed`) and dual-zone `K=1` pivot fallback to execute cleanly without auth contamination.
 */

import {
  COOKIE_ZONES,
  ENDPOINT_BOUNDARY_RULES,
  STRICT_ZERO_COOKIE_URL_PATTERNS,
  resolveUrlCookieZone
} from '../../core/pinterest/client-transport.mjs';
import { harvestIdeasLikeThisQuery } from './surface-ideas-smart.mjs';
import { runIsolatedWorkItem } from './work-item-isolation.mjs';

function isAuthOnlyEndpointForGuestFallback(url, reqOpts = {}) {
  const u = String(url || '');
  if (String(reqOpts?.zone || '').trim().toUpperCase() === 'ZERO_COOKIE') return false;
  if (reqOpts?.allowGuestRetry === true) return false;
  const endpointKey = String(reqOpts?.endpointKey || '').trim();
  if (
    endpointKey === 'related_modules' ||
    endpointKey === 'best_pins_ideas' ||
    /RelatedModulesResource\/+get|BestPinsFeedAltResource\/+get/i.test(u)
  ) {
    return false;
  }
  if (STRICT_ZERO_COOKIE_URL_PATTERNS.some((re) => re.test(u))) return false;
  const rule = resolveUrlCookieZone(u, endpointKey);
  if (rule.zone !== COOKIE_ZONES.AUTH_SESSION) return false;
  if (rule.requiresAuthCookie && !rule.allowGuestRetry) return true;
  if (
    rule === ENDPOINT_BOUNDARY_RULES.search_tab_ideas ||
    endpointKey === 'search_tab_ideas' ||
    /SearchTabResource\/+get/i.test(u) ||
    /UserHomefeedResource\/+get/i.test(u)
  ) {
    return true;
  }
  return false;
}

/**
 * Propagates permanent auth degradation (`cookie_unhealthy` / `degradedToGuest`) back onto
 * the router instance so `router.getRedactedTelemetry().auth_degraded` stays truthful.
 */
export function syncRouterAuthDegradation(router, reason = 'cookie_unhealthy') {
  if (!router || typeof router !== 'object') return;
  const cleanReason = String(reason || 'cookie_unhealthy');
  if (typeof router.markAuthDegraded === 'function') {
    router.markAuthDegraded(cleanReason);
    return;
  }
  const slot = router.poolSession?.getActiveSlot?.();
  if (slot && typeof slot === 'object') {
    slot.degraded = true;
    slot.degradedReason = slot.degradedReason || cleanReason;
  }
}

/**
 * Builds an immutable guest-fallback view of `router`:
 * - Auth-only endpoints short-circuit at 0 wire calls with `skippedAuthOnly: true` & `authRequiredFallback: true`.
 * - `ZERO_COOKIE` (`related_modules`, `best_pins_ideas`, `trends_api`, `board_feed`) and dual-zone
 *   (`search_pins`) endpoints execute cleanly in `ZERO_COOKIE` with zero cookie/auth contamination.
 */
export function createGuestFallbackRouterView(router, { reason = null, status = null } = {}) {
  const resolvedReason = String(
    reason ||
    router?.getDegradedReason?.() ||
    router?.poolSession?.getActiveSlot?.()?.degradedReason ||
    (router?.hasInitialAuthCookie ? 'AUTH_GUARD_FALLBACK' : 'NO_AUTH_COOKIE_CONFIGURED')
  );
  const isCooling = resolvedReason === 'cooldown_active' || resolvedReason === 'AUTH_COOLDOWN_ACTIVE';
  const isBreaker = resolvedReason === 'circuit_breaker_open';
  const resolvedStatus = Number(status) > 0
    ? Number(status)
    : (isCooling ? 429 : (isBreaker ? 503 : 412));

  return {
    ...router,
    isGuestFallbackView: true,
    poolSession: null,
    authCookieHeader: '',
    canUseAuthSession: false,
    effectiveMode: 'guest_fallback_lease',
    pidgetsBreaker: router?.pidgetsBreaker,
    discoveryBreaker: router?.discoveryBreaker,
    trendsBreaker: router?.trendsBreaker,
    apiBreaker: router?.apiBreaker,
    requestJson: async (url, reqOpts = {}) => {
      if (isAuthOnlyEndpointForGuestFallback(url, reqOpts)) {
        if (router?.telemetry && typeof router.telemetry === 'object') {
          router.telemetry.skippedAuthOnlyEndpoints = (Number(router.telemetry.skippedAuthOnlyEndpoints) || 0) + 1;
        }
        return {
          ok: false,
          status: resolvedStatus,
          zone: COOKIE_ZONES.AUTH_SESSION,
          usedAuthCookie: false,
          skippedAuthOnly: true,
          authRequiredFallback: true,
          authRequired: !isCooling && !isBreaker,
          breakerRecorded: false,
          retryAfter: null,
          data: null,
          error: resolvedReason
        };
      }
      return router.requestJson(url, { ...reqOpts, zone: 'ZERO_COOKIE', cookie: '', allowGuestRetry: false });
    }
  };
}

export function mergeGuestE1Stats(surfaceDiagnostics, stats) {
  if (!surfaceDiagnostics || typeof surfaceDiagnostics !== 'object' || !stats || typeof stats !== 'object') return;
  const prev = surfaceDiagnostics.guest_e1_resolution;
  if (!prev || typeof prev !== 'object') {
    surfaceDiagnostics.guest_e1_resolution = { ...stats };
    return;
  }
  const merged = { ...prev };
  for (const [key, val] of Object.entries(stats)) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      merged[key] = (Number(merged[key]) || 0) + val;
    } else if (val !== undefined) {
      merged[key] = val;
    }
  }
  surfaceDiagnostics.guest_e1_resolution = merged;
}

/**
 * Executes pre-planned Stage-0 globally deduplicated `'pivot'` rows from `newborn_run_work_items`
 * directly via `"Ideas like this"` (`rs: 'ipsf'`) without redundant `InterestResource/get` calls.
 */
export async function runStage0PivotsIdeasPath({
  chunkPivots,
  surfacesCfg,
  effectiveSignal,
  funnel,
  guestE1Queue,
  e1RootBySeedQuery,
  ingestCandidate,
  runZoneABurst,
  isHalted,
  workItemTracker = null,
  isBudgetAbortError = null
}) {
  const defaultTarget = Number(surfacesCfg.ideas_feeds?.target_pins ?? 100) || 100;
  for (const piv of chunkPivots) {
    if (isHalted()) break;
    const pivotQuery = String(piv?.query || piv?.item_key || '').trim();
    if (!pivotQuery) continue;
    const pivotKey = String(piv?.item_key || pivotQuery).trim();
    await runIsolatedWorkItem({
      itemKind: 'pivot', itemKey: pivotKey, surface: 'ideas_feeds_pivot',
      tracker: workItemTracker, signal: effectiveSignal, isBudgetAbortError,
      fn: async () => {
        const rootTerm = String(piv?.root_seed_query || '').trim().toLowerCase();
        const targetPins = Number(piv?.target_pins) > 0 ? Number(piv.target_pins) : Math.max(25, Math.min(250, defaultTarget));
        const localPins = new Map();
        const localE1 = [];
        const subRes = await runZoneABurst((activeRouter) => {
          const pivotRouter = activeRouter?.canUseAuthSession === false && activeRouter?.isGuestFallbackView !== true
            ? createGuestFallbackRouterView(activeRouter)
            : activeRouter;
          return harvestIdeasLikeThisQuery(pivotRouter, pivotQuery, {
            sourceUrl: piv?.source_url || '/ideas/',
            maxPages: Math.max(1, Math.min(40, Math.ceil(targetPins / 25) + 2)),
            targetPins,
            pinsMap: localPins,
            guestE1Items: localE1,
            signal: effectiveSignal
          });
        });
        funnel.pages_scrolled += Number(subRes?.pages_fetched || 0);
        for (const e1 of localE1) {
          const e1Seed = String(e1?.seed_query || pivotQuery).trim().toLowerCase();
          if (rootTerm && e1Seed && !e1RootBySeedQuery.has(e1Seed)) e1RootBySeedQuery.set(e1Seed, rootTerm);
          guestE1Queue.push(e1);
        }
        for (const p of localPins.values()) {
          if (p && typeof p === 'object') {
            if (rootTerm && !p.root_seed_query) p.root_seed_query = rootTerm;
            if (!p.pivot_query) p.pivot_query = pivotQuery;
          }
          ingestCandidate(p);
        }
      }
    });
  }
}
