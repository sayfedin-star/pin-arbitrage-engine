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

import { sleep, randomJitterMs } from '../../src/core/pinterest/index.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { withWorkspaceAuthSessionLease } from '../../src/modules/workspaces/auth-session-guard.mjs';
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
  cookieSource = '',
  leaseMode = 'fleet',
  leaseOptions = null,
  pinId,
  engineMode = 'seo_pure',
  maxPages = 20,
  baseHeaders,
  guestHeaders,
  usedAuthCookie = false,
  seedAuthState,
  signal = null,
  dispatcher = null,
  fetchImpl = undefined,
  skipDelay = false,
  env = process.env
}) {
  const cleanPinId = String(pinId || '').trim();
  const cleanEngineMode = normalizeRelatedPinEngineMode(engineMode, 'seo_pure');
  const cooldownActiveOnStart = Boolean(seedAuthState?.cooldownUntilMs > Date.now());
  const hasValidAuth = Boolean(usedAuthCookie && !seedAuthState?.degraded && !cooldownActiveOnStart);
  const engineSequence = hasValidAuth
    ? resolveRelatedEngineSequence(cleanEngineMode)
    : [RELATED_ENGINE_KEYS.PERSONALIZED];
  const pageBudgets = hasValidAuth
    ? computeDualEnginePageBudgets(cleanEngineMode, maxPages)
    : { [RELATED_ENGINE_KEYS.PERSONALIZED]: Math.max(1, Number(maxPages) || 1) };

  if (!hasValidAuth && cleanEngineMode !== 'personalized') {
    console.log(`[*] RelatedPinFeedResource (${cleanEngineMode}) requires valid Zone-A auth cookie for seed ${cleanPinId}; degrading cleanly to RelatedModulesResource (Guest Mode).`);
  }

  const candidatesMap = new Map();
  let authoritativeCandidateCounts = null;
  let utilitySnapshot = null;
  const guidedSearchBubbles = new Set();
  const guidedSearchCapsulesMap = new Map();
  const enginesUsed = [];
  let totalPagesFetched = 0;
  let forceGuestFallback = !hasValidAuth;

  if (!/^\d{10,30}$/.test(cleanPinId)) {
    return {
      engineMode: cleanEngineMode, enginesUsed, totalPagesFetched, candidatesMap,
      authoritativeCandidateCounts, utilitySnapshot, guidedSearchCapsulesMap
    };
  }

  const cooldownAwareSleep = async (ms) => {
    if (seedAuthState?.cooldownUntilMs > Date.now()) {
      throw Object.assign(new Error('HTTP error 429: Zone-A auth cooldown'), {
        httpStatus: 429, rateLimited: true, noRetry: true, skipCircuitBreaker: true
      });
    }
    await sleep(ms);
  };
  const fetchPageWithLease = async (targetUrl, useAuthHeaders, isSeoPure) => {
    const baseOpts = {
      signal, authState: seedAuthState, allowGuestFallback: !isSeoPure,
      sleepImpl: cooldownAwareSleep,
      ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}),
      ...(dispatcher ? { dispatcher } : {})
    };
    if (!useAuthHeaders || typeof sql !== 'function' || !workspaceId) {
      return fetchWithRetry(targetUrl, useAuthHeaders ? baseHeaders : guestHeaders, 3, baseOpts);
    }
    let pagePayload;
    const leaseRes = await withWorkspaceAuthSessionLease(sql, workspaceId, async () => {
      pagePayload = await fetchWithRetry(targetUrl, baseHeaders, 3, baseOpts);
      return { bursted: true };
    }, {
      mode: leaseMode === 'interactive' ? 'interactive' : 'fleet',
      cookieSource: cookieSource || `workspace:${workspaceId}:pinterest_cookie_enc`,
      signal,
      ...(leaseOptions && typeof leaseOptions === 'object' ? leaseOptions : {}),
      onFallback: (deny) => deny
    });
    if (!leaseRes?.acquired) {
      forceGuestFallback = true;
      if (leaseRes?.reason === 'cookie_unhealthy' && seedAuthState) {
        seedAuthState.degraded = true;
        seedAuthState.degradedReason = leaseRes.cookieHealth || 'cookie_unhealthy';
      } else if (leaseRes?.reason === 'cooldown_active' && seedAuthState) {
        const parsedCd = leaseRes.cooldownUntil ? Date.parse(leaseRes.cooldownUntil) : NaN;
        seedAuthState.cooldownUntilMs = Math.max(seedAuthState.cooldownUntilMs || 0, Number.isFinite(parsedCd) ? parsedCd : (Date.now() + 60_000));
      }
      if (isSeoPure) {
        throw Object.assign(new Error(`Zone-A lease unavailable (${leaseRes?.reason || 'lease_busy'})`), {
          authRequired: leaseRes?.reason !== 'cooldown_active',
          rateLimited: leaseRes?.reason === 'cooldown_active'
        });
      }
      return fetchWithRetry(targetUrl, guestHeaders, 3, baseOpts);
    }
    return pagePayload;
  };

  for (let idx = 0; idx < engineSequence.length; idx++) {
    const engineKey = engineSequence[idx];
    if (signal?.aborted) break;
    const isSeoPure = engineKey === RELATED_ENGINE_KEYS.SEO_PURE;
    const engineMaxPages = Math.max(1, Number(pageBudgets[engineKey]) || 1);

    if (isSeoPure && (!usedAuthCookie || seedAuthState?.degraded)) {
      console.log(`[*] Skipping RelatedPinFeedResource (${cleanEngineMode}) for seed ${pinId}: valid Zone-A auth cookie required.`);
      continue;
    }

    let bookmark = null;
    let enginePages = 0;
    let seoAuthFailed = false;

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
      try {
        const useAuthHeaders = isSeoPure || (!forceGuestFallback && usedAuthCookie && !seedAuthState?.degraded && !(seedAuthState?.cooldownUntilMs > Date.now()) && hasValidAuth);
        responseData = await fetchPageWithLease(targetUrl, useAuthHeaders, isSeoPure);
      } catch (err) {
        if (err?.rateLimited || err?.httpStatus === 429 || seedAuthState?.cooldownUntilMs > Date.now()) {
          forceGuestFallback = true;
          if (isSeoPure) seoAuthFailed = true;
        } else if (isSeoPure && err?.authRequired) {
          seoAuthFailed = true;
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
    if (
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

  return {
    engineMode: cleanEngineMode,
    enginesUsed,
    totalPagesFetched,
    candidatesMap,
    authoritativeCandidateCounts,
    utilitySnapshot,
    guidedSearchCapsulesMap
  };
}
