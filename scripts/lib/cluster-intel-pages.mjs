/**
 * scripts/lib/cluster-intel-pages.mjs
 *
 * Extracted 2-Mode Option A Related Pins Paginated Crawler (`<= 310 NL`).
 * Supports the 2 canonical `pin_graph_rules.engine_mode` settings:
 * - `'seo_pure'` (Default): `RelatedPinFeedResource/get` (strictly `ZERO_COOKIE`, `gated` omitted;
 *   retains `e1_*` + numeric items -> `resolveGuestPinsFourTier({ maxAgeDays: 0, maxPidgetsCreators: 200 })`)
 * - `'personalized'`: `RelatedModulesResource/get` (`AUTH_SESSION` `_auth=1`, preserving 100% numeric IDs
 *   & `pin_graph_capsule`; auto-degrades cleanly to `'seo_pure'` `RelatedPinFeedResource` when cookie
 *   unavailable/401/412 — `0` guest `RelatedModulesResource` calls)
 */

import { sleep, randomJitterMs } from '../../src/core/pinterest/index.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { isCircuitBreakerOpenError } from '../../src/http/circuit-breaker-guard.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { flushAuthTelemetryDelta } from '../../src/modules/workspaces/auth-session-guard.mjs';
import { normalizeRelatedPinEngineMode } from '../../src/modules/workspaces/settings-helpers.mjs';
import { resolveGuestPinsFourTier } from '../../src/modules/pins/guest-pin-resolver.mjs';
import {
  RELATED_ENGINE_KEYS,
  buildRelatedPinFeedUrl,
  buildRelatedModulesUrl,
  resolveRelatedEngineSequence,
  extractRelatedPinFeedItems,
  extractRelatedResourceBookmark
} from '../../src/modules/related-pins/engine-requests.mjs';
import { fetchWithRetry } from './cluster-intel-http.mjs';
import {
  parsePinCandidate,
  extractPinsFromEntity,
  captureGuidedSearchCapsules
} from './cluster-intel-parser.mjs';

/**
 * Resolves effective `pin_graph_rules.engine_mode` for a seed pin, falling back to
 * workspace settings when a standalone `cluster_seeds` row lacks pre-merged rules.
 */
export async function resolveSeedEngineMode(sql, seed, seedWorkspaceId, env = process.env, preloadedWsRules = null) {
  const fromSeed = seed?.pin_graph_rules?.engine_mode
    || seed?.campaign_links?.find((l) => l?.pin_graph_rules?.engine_mode)?.pin_graph_rules?.engine_mode
    || seed?.workspace_pin_graph_rules?.engine_mode
    || preloadedWsRules?.engine_mode
    || null;
  if (fromSeed) return normalizeRelatedPinEngineMode(fromSeed, 'seo_pure');
  if (env?.RELATED_ENGINE_MODE) return normalizeRelatedPinEngineMode(env.RELATED_ENGINE_MODE, 'seo_pure');
  if (typeof sql === 'function' && seedWorkspaceId) {
    try {
      const [row] = await sql`
        SELECT pin_graph_rules
        FROM workspace_settings
        WHERE workspace_id = ${seedWorkspaceId}
        LIMIT 1;
      `;
      if (row?.pin_graph_rules?.engine_mode) {
        return normalizeRelatedPinEngineMode(row.pin_graph_rules.engine_mode, 'seo_pure');
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
    }
  }
  return 'seo_pure';
}

/**
 * Paginates Related Pins for `pinId` under 2-mode Option A (`'seo_pure'` Zero-Cookie +
 * 4-tier guest resolver, or `'personalized'` AUTH_SESSION with automatic degradation to
 * `'seo_pure'`), returning deduplicated `candidatesMap` and `guidedSearchCapsulesMap`.
 */
export async function crawlSeedRelatedPages({
  sql = null,
  workspaceId = null,
  cookieId = null,
  cookieSource = '',
  pinId,
  engineMode = 'seo_pure',
  maxPages = 20,
  baseHeaders,
  guestHeaders,
  usedAuthCookie = false,
  seedAuthState,
  authHooks = null,
  deferGuestFallback = false,
  signal = null,
  dispatcher = null,
  fetchImpl = undefined,
  skipDelay = false,
  env = process.env
}) {
  const isAuthCookieUnavailableErr = (err) => Boolean(err?.code === 'AUTH_COOKIE_UNAVAILABLE');
  const cleanPinId = String(pinId || '').trim();
  const cleanEngineMode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  const clampedMaxPages = Math.max(1, Math.min(200, Math.round(Number(maxPages) || 1)));
  const getSlotState = () => authHooks?.getState?.() || seedAuthState || null;
  const isSlotDegraded = () => Boolean(getSlotState()?.degraded || getSlotState()?.expired);
  const isSlotCooling = () => Boolean(authHooks?.checkLocalSlotReady?.()?.cooling || Number(getSlotState()?.cooldownUntilMs || 0) > Date.now());
  const isSlotBreakerOpen = () => Boolean(authHooks?.getCircuitBreaker?.()?.isOpen?.());
  const cooldownActiveOnStart = isSlotCooling();
  const breakerOpenOnStart = isSlotBreakerOpen();
  const hasValidAuth = Boolean(usedAuthCookie && !isSlotDegraded() && !cooldownActiveOnStart && !breakerOpenOnStart);

  const engineSequence = cleanEngineMode === 'personalized'
    ? (hasValidAuth ? resolveRelatedEngineSequence('personalized') : [RELATED_ENGINE_KEYS.SEO_PURE])
    : resolveRelatedEngineSequence('seo_pure');

  const candidatesMap = new Map();
  const rawSeoItems = [];
  const rawSeoSeenKeys = new Set();
  const guidedSearchBubbles = new Set();
  const guidedSearchCapsulesMap = new Map();
  const enginesUsed = [];
  let totalPagesFetched = 0;
  let circuitBreakerOpen = cleanEngineMode === 'personalized' ? breakerOpenOnStart : false;
  let authCookieUnavailable = Boolean(cleanEngineMode === 'personalized' && !breakerOpenOnStart && usedAuthCookie && !hasValidAuth);
  let personalizedAuthFailed = false;
  let authRequiredFailed = false;

  if (!/^\d{10,30}$/.test(cleanPinId)) {
    return {
      engineMode: cleanEngineMode, enginesUsed, totalPagesFetched, candidatesMap,
      guidedSearchCapsulesMap,
      circuitBreakerOpen: false, authCookieUnavailable: false, personalizedAuthFailed: false, authRequiredFailed: false
    };
  }

  if (deferGuestFallback && cleanEngineMode === 'personalized' && usedAuthCookie && !hasValidAuth) {
    return {
      engineMode: cleanEngineMode, enginesUsed, totalPagesFetched, candidatesMap,
      guidedSearchCapsulesMap,
      circuitBreakerOpen, authCookieUnavailable, personalizedAuthFailed: true, authRequiredFailed
    };
  }

  if (cleanEngineMode === 'personalized' && !hasValidAuth) {
    console.log(`[*] RelatedModulesResource (personalized) requires valid Zone-A auth cookie for seed ${cleanPinId}; auto-degrading cleanly to RelatedPinFeedResource (Zero-Cookie seo_pure).`);
  }

  const cooldownAwareSleep = async (ms) => {
    if (isSlotCooling()) {
      throw Object.assign(new Error('HTTP error 429: Zone-A auth cooldown'), {
        httpStatus: 429, rateLimited: true, noRetry: true, skipCircuitBreaker: true
      });
    }
    await sleep(ms);
  };

  const fetchPageGuarded = async (targetUrl, isSeoPure) => {
    if (isSeoPure) {
      // RelatedPinFeedResource ALWAYS executes strictly in ZERO_COOKIE mode with guestHeaders (never sends Cookie/auth).
      return fetchWithRetry(targetUrl, guestHeaders, 3, {
        endpointKey: 'related_pin_feed',
        zone: 'ZERO_COOKIE',
        signal,
        allowGuestFallback: true,
        ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}),
        ...(dispatcher ? { dispatcher } : {})
      });
    }
    // RelatedModulesResource ALWAYS executes strictly in AUTH_SESSION mode (0 guest RelatedModulesResource calls).
    return fetchWithRetry(targetUrl, baseHeaders, 3, {
      endpointKey: 'related_modules',
      zone: 'AUTH_COOKIE',
      signal,
      ...(authHooks ? { authHooks } : { authState: seedAuthState }),
      allowGuestFallback: false,
      sleepImpl: cooldownAwareSleep,
      ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}),
      ...(dispatcher ? { dispatcher } : {})
    });
  };

  try {
    for (let idx = 0; idx < engineSequence.length; idx++) {
      const engineKey = engineSequence[idx];
      if (signal?.aborted) break;
      const isSeoPure = engineKey === RELATED_ENGINE_KEYS.SEO_PURE;
      const isPersonalized = engineKey === RELATED_ENGINE_KEYS.PERSONALIZED;

      if (isPersonalized && (!usedAuthCookie || isSlotDegraded())) {
        personalizedAuthFailed = true;
        console.log(`[*] Skipping RelatedModulesResource (personalized) for seed ${pinId}: valid Zone-A auth cookie required.`);
        if (!deferGuestFallback && candidatesMap.size === 0 && !engineSequence.includes(RELATED_ENGINE_KEYS.SEO_PURE)) {
          engineSequence.push(RELATED_ENGINE_KEYS.SEO_PURE);
        }
        continue;
      }

      let bookmark = null;
      let enginePages = 0;

      for (let page = 1; page <= clampedMaxPages; page++) {
        if (signal?.aborted) {
          console.log(`[*] Signal aborted before page ${page} for seed ${pinId}. Stopping pagination cleanly.`);
          break;
        }
        if ((page > 1 || totalPagesFetched > 0) && !skipDelay) {
          await sleep(randomJitterMs(350, 750));
          if (signal?.aborted) break;
        }
        const engineLabel = isSeoPure ? 'RelatedPinFeedResource' : 'RelatedModulesResource';
        console.log(`[*] [${engineLabel} Page ${page}/${clampedMaxPages}] Requesting for seed ${pinId}...`);

        const targetUrl = isSeoPure
          ? buildRelatedPinFeedUrl(cleanPinId, { bookmark, pageSize: 25 })
          : buildRelatedModulesUrl(cleanPinId, { bookmark, pageSize: 24 });

        let responseData;
        try {
          responseData = await fetchPageGuarded(targetUrl, isSeoPure);
        } catch (err) {
          if (isCircuitBreakerOpenError(err)) {
            circuitBreakerOpen = true;
            if (isPersonalized) personalizedAuthFailed = true;
          } else if (isAuthCookieUnavailableErr(err)) {
            authCookieUnavailable = true;
            if (isPersonalized) personalizedAuthFailed = true;
          } else if (isPersonalized && (err?.rateLimited || err?.httpStatus === 429 || (err?.httpStatus === 403 && !err?.breakerExempt) || isSlotCooling())) {
            personalizedAuthFailed = true;
          } else if (isPersonalized && (err?.authRequired || err?.httpStatus === 401 || err?.httpStatus === 412 || isSlotDegraded())) {
            personalizedAuthFailed = true;
            authRequiredFailed = true;
          } else if (err?.authRequired || isSlotDegraded()) {
            authRequiredFailed = true;
          }
          console.error(`[-] Failed to fetch ${engineLabel} page ${page} for seed ${cleanPinId}: ${redactSecrets(err?.message || String(err))}`);
          break;
        }

        enginePages++;
        totalPagesFetched++;

        const nextBookmark = extractRelatedResourceBookmark(responseData);
        if (isSeoPure) {
          const seoPins = extractRelatedPinFeedItems(responseData, cleanPinId);
          console.log(`[+] [${engineLabel} Page ${page}] Received ${seoPins.length} SEO pure item(s).`);
          if (seoPins.length === 0) break;
          for (const pinObj of seoPins) {
            const rawId = String(pinObj?.id ?? pinObj?.pin_id ?? '').trim();
            if (!rawId || rawSeoSeenKeys.has(rawId)) continue;
            rawSeoSeenKeys.add(rawId);
            rawSeoItems.push(pinObj);
          }
        } else {
          const resourceResponse = responseData?.resource_response || responseData;
          const items = resourceResponse?.data || [];
          console.log(`[+] [${engineLabel} Page ${page}] Received ${items.length} raw entities.`);
          if (!Array.isArray(items) || items.length === 0) break;

          for (const item of items) {
            captureGuidedSearchCapsules(item, { pinId: cleanPinId, guidedSearchBubbles, guidedSearchCapsulesMap, env });

            const pinsToProcess = extractPinsFromEntity(item);
            for (const pinObj of pinsToProcess) {
              const parsed = parsePinCandidate(pinObj, cleanPinId, item);
              if (parsed && !candidatesMap.has(parsed.candidate_pin_id)) {
                candidatesMap.set(parsed.candidate_pin_id, parsed);
              }
            }
          }
        }

        if (!nextBookmark || nextBookmark === bookmark) break;
        bookmark = nextBookmark;
      }

      if (enginePages > 0) enginesUsed.push(engineKey);
      if (deferGuestFallback && isPersonalized && (circuitBreakerOpen || authCookieUnavailable || authRequiredFailed || personalizedAuthFailed) && totalPagesFetched === 0) {
        break;
      }
      if (
        !deferGuestFallback &&
        isPersonalized &&
        personalizedAuthFailed &&
        candidatesMap.size === 0 &&
        !engineSequence.includes(RELATED_ENGINE_KEYS.SEO_PURE)
      ) {
        console.log(`[*] RelatedModulesResource returned auth error for seed ${cleanPinId}; auto-degrading cleanly to RelatedPinFeedResource (Zero-Cookie seo_pure).`);
        engineSequence.push(RELATED_ENGINE_KEYS.SEO_PURE);
      }
    }

    if (rawSeoItems.length > 0 && !signal?.aborted) {
      const resolvedOut = await resolveGuestPinsFourTier(rawSeoItems, {
        sql,
        workspaceId,
        fetchImpl,
        dispatcher,
        signal,
        maxAgeDays: 0,
        maxPidgetsCreators: 200,
        allowPidgetsWithoutRouter: true
      });
      for (const resolved of (Array.isArray(resolvedOut?.resolvedPins) ? resolvedOut.resolvedPins : [])) {
        const rawPin = resolved?.raw_item || resolved;
        const pinPayload = resolved?.has_hydrated_repins || rawPin?._repin_source === 'pidgets'
          ? { ...rawPin, has_explicit_repins: true }
          : rawPin;
        const parsed = parsePinCandidate(pinPayload, cleanPinId, null, {
          defaultProvenanceEngine: 'P2P_SEO_PURE'
        });
        if (parsed && !candidatesMap.has(parsed.candidate_pin_id)) {
          candidatesMap.set(parsed.candidate_pin_id, parsed);
        }
      }
    }
  } finally {
    if (!authHooks && seedAuthState && seedAuthState.pendingRequests > 0 && typeof sql === 'function' && workspaceId) {
      const pending = seedAuthState.pendingRequests;
      seedAuthState.pendingRequests = 0;
      await flushAuthTelemetryDelta(sql, workspaceId, {
        cookieId: seedAuthState.cookieId ?? cookieId,
        cookieSource: seedAuthState.cookieSource || cookieSource,
        authLane: 'related_pins',
        requests: pending
      });
    }
  }

  return {
    engineMode: cleanEngineMode,
    enginesUsed,
    totalPagesFetched,
    candidatesMap,
    guidedSearchCapsulesMap,
    circuitBreakerOpen,
    authCookieUnavailable,
    personalizedAuthFailed,
    authRequiredFailed
  };
}
