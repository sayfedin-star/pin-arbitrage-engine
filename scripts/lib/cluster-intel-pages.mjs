/**
 * scripts/lib/cluster-intel-pages.mjs
 *
 * Extracted Engine-Aware Related Pins Paginated Crawler (`< 185 LOC`).
 * Keeps `scripts/lib/cluster-intel-crawl.mjs` comfortably `< 400 LOC`.
 *
 * Supports all 3 `pin_graph_rules.engine_mode` settings:
 * - `'seo_pure'` (Default): `RelatedPinFeedResource/get` (`_auth=1`, `gated` omitted; graceful skip on missing/expired cookie)
 * - `'personalized'`: `RelatedModulesResource/get` (`v3_related_modules_for_pin`)
 * - `'both'`: Dual Merge running `RelatedPinFeedResource` first, then `RelatedModulesResource`,
 *   deduplicated by `candidate_pin_id` strictly within `maxPages`.
 */

import { CircuitBreakerOpenError, sleep, randomJitterMs } from '../../src/core/pinterest/index.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { flushAuthTelemetryDelta } from '../../src/modules/workspaces/auth-session-guard.mjs';
import { normalizeRelatedPinEngineMode } from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  RELATED_ENGINE_KEYS,
  buildRelatedPinFeedUrl,
  buildRelatedModulesUrl,
  resolveRelatedEngineSequence,
  computeDualEnginePageBudgets,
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
 * Paginates Related Pins for `pinId` across the selected engine(s), returning
 * deduplicated `candidatesMap`, `authoritativeCandidateCounts`, `utilitySnapshot`,
 * and `guidedSearchCapsulesMap`.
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
  const isCircuitBreakerOpenErr = (err) => Boolean(err instanceof CircuitBreakerOpenError || err?.code === 'CIRCUIT_BREAKER_OPEN');
  const isAuthCookieUnavailableErr = (err) => Boolean(err?.code === 'AUTH_COOKIE_UNAVAILABLE');
  const cleanPinId = String(pinId || '').trim();
  const cleanEngineMode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  const getSlotState = () => authHooks?.getState?.() || seedAuthState || null;
  const isSlotDegraded = () => Boolean(getSlotState()?.degraded || getSlotState()?.expired);
  const isSlotCooling = () => Boolean(authHooks?.checkLocalSlotReady?.()?.cooling || Number(getSlotState()?.cooldownUntilMs || 0) > Date.now());
  const isSlotBreakerOpen = () => Boolean(authHooks?.getCircuitBreaker?.()?.isOpen?.());
  const cooldownActiveOnStart = isSlotCooling();
  const breakerOpenOnStart = isSlotBreakerOpen();
  const hasValidAuth = Boolean(usedAuthCookie && !isSlotDegraded() && !cooldownActiveOnStart && !breakerOpenOnStart);
  const engineSequence = hasValidAuth
    ? resolveRelatedEngineSequence(cleanEngineMode)
    : [RELATED_ENGINE_KEYS.PERSONALIZED];
  const pageBudgets = hasValidAuth
    ? computeDualEnginePageBudgets(cleanEngineMode, maxPages)
    : { [RELATED_ENGINE_KEYS.PERSONALIZED]: Math.max(1, Number(maxPages) || 1) };

  const candidatesMap = new Map();
  let authoritativeCandidateCounts = null;
  let utilitySnapshot = null;
  const guidedSearchBubbles = new Set();
  const guidedSearchCapsulesMap = new Map();
  const enginesUsed = [];
  let totalPagesFetched = 0;
  let forceGuestFallback = !hasValidAuth;
  let circuitBreakerOpen = breakerOpenOnStart;
  let authCookieUnavailable = Boolean(!breakerOpenOnStart && usedAuthCookie && !hasValidAuth);
  let seoAuthFailed = false;
  let authRequiredFailed = false;

  if (!/^\d{10,30}$/.test(cleanPinId)) {
    return {
      engineMode: cleanEngineMode, enginesUsed, totalPagesFetched, candidatesMap,
      authoritativeCandidateCounts, utilitySnapshot, guidedSearchCapsulesMap,
      circuitBreakerOpen: false, authCookieUnavailable: false, seoAuthFailed: false, authRequiredFailed: false
    };
  }

  if (deferGuestFallback && usedAuthCookie && !hasValidAuth) {
    return {
      engineMode: cleanEngineMode, enginesUsed, totalPagesFetched, candidatesMap,
      authoritativeCandidateCounts, utilitySnapshot, guidedSearchCapsulesMap,
      circuitBreakerOpen, authCookieUnavailable, seoAuthFailed, authRequiredFailed
    };
  }

  if (!hasValidAuth && cleanEngineMode !== 'personalized') {
    console.log(`[*] RelatedPinFeedResource (${cleanEngineMode}) requires valid Zone-A auth cookie for seed ${cleanPinId}; degrading cleanly to RelatedModulesResource (Guest Mode).`);
  }

  const cooldownAwareSleep = async (ms) => {
    if (isSlotCooling()) {
      throw Object.assign(new Error('HTTP error 429: Zone-A auth cooldown'), {
        httpStatus: 429, rateLimited: true, noRetry: true, skipCircuitBreaker: true
      });
    }
    await sleep(ms);
  };
  const fetchPageGuarded = async (targetUrl, useAuthHeaders, isSeoPure) => {
    const baseOpts = {
      signal,
      ...(authHooks ? { authHooks } : { authState: seedAuthState }),
      allowGuestFallback: !isSeoPure && !(deferGuestFallback && useAuthHeaders),
      sleepImpl: cooldownAwareSleep,
      ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}),
      ...(dispatcher ? { dispatcher } : {})
    };
    return fetchWithRetry(targetUrl, useAuthHeaders ? baseHeaders : guestHeaders, 3, baseOpts);
  };

  try {
  for (let idx = 0; idx < engineSequence.length; idx++) {
    const engineKey = engineSequence[idx];
    if (signal?.aborted) break;
    const isSeoPure = engineKey === RELATED_ENGINE_KEYS.SEO_PURE;
    const engineMaxPages = Math.max(1, Number(pageBudgets[engineKey]) || 1);

    if (isSeoPure && (!usedAuthCookie || isSlotDegraded())) {
      console.log(`[*] Skipping RelatedPinFeedResource (${cleanEngineMode}) for seed ${pinId}: valid Zone-A auth cookie required.`);
      continue;
    }

    let bookmark = null;
    let enginePages = 0;

    for (let page = 1; page <= engineMaxPages; page++) {
      if (signal?.aborted) {
        console.log(`[*] Signal aborted before page ${page} for seed ${pinId}. Stopping pagination cleanly.`);
        break;
      }
      if ((page > 1 || totalPagesFetched > 0) && !skipDelay) {
        await sleep(randomJitterMs(350, 750));
        if (signal?.aborted) break;
      }
      const engineLabel = isSeoPure ? 'RelatedPinFeedResource' : 'RelatedModulesResource';
      console.log(`[*] [${engineLabel} Page ${page}/${engineMaxPages}] Requesting for seed ${pinId}...`);

      const targetUrl = isSeoPure
        ? buildRelatedPinFeedUrl(cleanPinId, { bookmark, pageSize: 25 })
        : buildRelatedModulesUrl(cleanPinId, { bookmark, pageSize: 24 });

      let responseData;
      const useAuthHeaders = isSeoPure || (!forceGuestFallback && usedAuthCookie && !isSlotDegraded() && !isSlotCooling() && hasValidAuth);
      try {
        responseData = await fetchPageGuarded(targetUrl, useAuthHeaders, isSeoPure);
      } catch (err) {
        if (isCircuitBreakerOpenErr(err)) {
          circuitBreakerOpen = true;
          if (useAuthHeaders) forceGuestFallback = true;
          if (isSeoPure) seoAuthFailed = true;
        } else if (isAuthCookieUnavailableErr(err)) {
          authCookieUnavailable = true;
          forceGuestFallback = true;
          if (isSeoPure) seoAuthFailed = true;
        } else if (err?.rateLimited || err?.httpStatus === 429 || (err?.httpStatus === 403 && !err?.breakerExempt) || isSlotCooling()) {
          forceGuestFallback = true;
          if (isSeoPure) seoAuthFailed = true;
        } else if (isSeoPure && (err?.authRequired || isSlotDegraded())) {
          seoAuthFailed = true;
        } else if (useAuthHeaders && (err?.authRequired || isSlotDegraded())) {
          authRequiredFailed = true;
          forceGuestFallback = true;
        }
        console.error(`[-] Failed to fetch ${engineLabel} page ${page} for seed ${cleanPinId}: ${redactSecrets(err?.message || String(err))}`);
        break;
      }

      enginePages++;
      totalPagesFetched++;

      const nextBookmark = extractRelatedResourceBookmark(responseData);
      if (isSeoPure) {
        const seoPins = extractRelatedPinFeedItems(responseData, pinId);
        console.log(`[+] [${engineLabel} Page ${page}] Received ${seoPins.length} SEO pure pin(s).`);
        if (seoPins.length === 0) break;
        for (const pinObj of seoPins) {
          const parsed = parsePinCandidate(pinObj, pinId, null, utilitySnapshot, {
            defaultProvenanceEngine: 'P2P_SEO_PURE'
          });
          if (parsed && !candidatesMap.has(parsed.candidate_pin_id)) {
            candidatesMap.set(parsed.candidate_pin_id, parsed);
          }
        }
      } else {
        const resourceResponse = responseData?.resource_response || responseData;
        const items = resourceResponse?.data || [];
        console.log(`[+] [${engineLabel} Page ${page}] Received ${items.length} raw entities.`);
        if (!Array.isArray(items) || items.length === 0) break;

        for (const item of items) {
          if (!authoritativeCandidateCounts && item?.aux_fields?.candidate_counts) {
            try {
              const rawCounts = typeof item.aux_fields.candidate_counts === 'string'
                ? JSON.parse(item.aux_fields.candidate_counts)
                : item.aux_fields.candidate_counts;
              const twoTowerBase = Number(rawCounts.P2P_TWO_TOWER_EMBEDDING_CAND || 0);
              const plpCand = Number(rawCounts.P2P_TWO_TOWER_PLP_CORPUS_CAND || 0);
              const midFunnelFresh = Number(rawCounts.P2P_TWO_TOWER_MID_FUNNEL_FRESH_EMBEDDING_CAND || 0);
              const p2bFresh = Number(rawCounts.P2P_P2B2P_FRESH || 0);
              authoritativeCandidateCounts = {
                navboost_count: Number(rawCounts.P2P_NAVBOOST_CAND || 0),
                recgpt_count: Number(rawCounts.P2P_RECGPT || 0),
                randomwalk_count: Number(rawCounts.P2P_RANDOMWALK_CAND || 0),
                two_tower_count: twoTowerBase + plpCand,
                fresh_candidate_count: p2bFresh > 0 ? p2bFresh : midFunnelFresh
              };
            } catch (err) {
              console.warn('[Telemetry] Error parsing candidate counts:', err.message);
            }
          }
          if (item?.aux_fields?.utility_config?.weights && !utilitySnapshot) {
            utilitySnapshot = item.aux_fields.utility_config.weights;
          }

          captureGuidedSearchCapsules(item, { pinId, guidedSearchBubbles, guidedSearchCapsulesMap, env });

          const pinsToProcess = extractPinsFromEntity(item);
          for (const pinObj of pinsToProcess) {
            const parsed = parsePinCandidate(pinObj, pinId, item, utilitySnapshot);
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
    if (deferGuestFallback && (circuitBreakerOpen || authCookieUnavailable || authRequiredFailed || (isSeoPure && seoAuthFailed)) && totalPagesFetched === 0) break;
    if (
      !deferGuestFallback &&
      isSeoPure &&
      seoAuthFailed &&
      candidatesMap.size === 0 &&
      !engineSequence.includes(RELATED_ENGINE_KEYS.PERSONALIZED)
    ) {
      console.log(`[*] RelatedPinFeedResource returned auth error for seed ${pinId}; falling back cleanly to RelatedModulesResource (Guest Mode).`);
      forceGuestFallback = true;
      engineSequence.push(RELATED_ENGINE_KEYS.PERSONALIZED);
      pageBudgets[RELATED_ENGINE_KEYS.PERSONALIZED] = Math.max(1, Number(maxPages) || 1);
    }
  }
  } finally {
    if (!authHooks && seedAuthState && seedAuthState.pendingRequests > 0 && typeof sql === 'function' && workspaceId) {
      const pending = seedAuthState.pendingRequests;
      seedAuthState.pendingRequests = 0;
      await flushAuthTelemetryDelta(sql, workspaceId, {
        cookieId: seedAuthState.cookieId ?? cookieId,
        cookieSource: seedAuthState.cookieSource || cookieSource,
        requests: pending
      });
    }
  }

  return {
    engineMode: cleanEngineMode,
    enginesUsed,
    totalPagesFetched,
    candidatesMap,
    authoritativeCandidateCounts,
    utilitySnapshot,
    guidedSearchCapsulesMap,
    circuitBreakerOpen,
    authCookieUnavailable,
    seoAuthFailed,
    authRequiredFailed
  };
}
