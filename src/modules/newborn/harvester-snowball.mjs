/**
 * src/modules/newborn/harvester-snowball.mjs
 *
 * Extracted Related Pins Deep Scroll Snowball Phase & Shared Harvester Error Guards (`< 160 LOC`).
 * Re-exported via `src/modules/newborn/harvester-surfaces.mjs`.
 */

import { CircuitBreakerOpenError } from '../../core/pinterest/client.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { harvestRelatedPinSnowballSurface } from './surface-social-snowball.mjs';

export function isAbortError(err, signal = null) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
}

export function isRateLimitError(err) {
  return Boolean(
    err instanceof CircuitBreakerOpenError ||
    err?.name === 'CircuitBreakerOpenError' ||
    err?.code === 'CIRCUIT_BREAKER_OPEN'
  );
}

/**
 * Path 5: Related Pins Deep Scroll (`RelatedModulesResource/get` / `RelatedPinFeedResource/get`).
 */
export async function runRelatedPinSnowballPhase({
  router, settings, cleanSeeds, cleanSeedPinIds, resolveRootPin, engineMode = 'seo_pure', signal, funnel,
  candidateMap, surfacesExecuted, surfaceDiagnostics, ingestCandidate, enrichAndScoreIds, reportProgress, state
}) {
  const surfacesCfg = settings.discovery.surfaces;
  const maxHops = Math.max(1, settings.discovery.snowball.max_hops || 1);
  const seedCap = settings.discovery.snowball.seed_cap || 10;
  const relatedTargetPins = surfacesCfg.related_pin_snowball?.target_pins ?? null;

  const expandedSeeds = new Set();
  let currentFrontier = Array.from(new Set([
    ...cleanSeedPinIds,
    ...(cleanSeedPinIds.length === 0
      ? Array.from(candidateMap.values())
          .filter((c) => c.qualified === true && c.is_golden_pin)
          .sort((a, b) => (b.repin_count || 0) - (a.repin_count || 0) || (b.golden_score || 0) - (a.golden_score || 0))
          .slice(0, seedCap).map((c) => c.pin_id)
      : [])
  ])).slice(0, seedCap);

  const snowballDiag = {
    engine_mode: engineMode, seed_pin_ids: [...currentFrontier], pages_fetched: 0, pins_collected: 0,
    last_http_status: null, error: null, skipped_auth_only: false
  };

  if (currentFrontier.length > 0) {
    surfacesExecuted.push('related_pin_snowball');
    await reportProgress('snowballing', `Scrolling Related Pins from ${currentFrontier.length} seed pin(s)…`, 84);
  }

  const perSeedTarget = relatedTargetPins ? Math.max(50, Math.ceil(Number(relatedTargetPins) / Math.max(1, currentFrontier.length))) : null;

  try {
    for (let hop = 1; hop <= maxHops && currentFrontier.length > 0; hop++) {
      if (state.cancelledTriggered || signal?.aborted || state.salvageTriggered) break;
      const newSnowballIds = [];
      const newSnowballIdSet = new Set();
      let authSkipped = false;

      for (const seedId of currentFrontier) {
        if (state.cancelledTriggered || signal?.aborted || state.salvageTriggered) break;
        if (expandedSeeds.has(seedId)) continue;
        expandedSeeds.add(seedId);

        const parentCand = candidateMap.get(seedId);
        const sbRes = await harvestRelatedPinSnowballSurface(router, seedId, {
          maxPages: surfacesCfg.related_pin_snowball?.max_pages || 10,
          pageSize: surfacesCfg.related_pin_snowball?.page_size || 25,
          targetPins: perSeedTarget, hop, seedQuery: parentCand?.seed_query || cleanSeeds[0] || null,
          engineMode, signal
        });
        funnel.pages_scrolled += Number(sbRes.pages_fetched || 0);
        snowballDiag.pages_fetched += Number(sbRes.pages_fetched || 0);
        snowballDiag.pins_collected += Number((sbRes.pins || []).length);
        if (sbRes.last_http_status != null) snowballDiag.last_http_status = sbRes.last_http_status;
        if (sbRes.error) snowballDiag.error = sbRes.error;
        if (sbRes.skipped_auth_only) {
          snowballDiag.skipped_auth_only = true;
          authSkipped = true;
          break;
        }

        for (const sp of (sbRes.pins || [])) {
          const targetKey = (resolveRootPin && sp.is_repin && sp.origin_pin_id && sp.origin_pin_id !== sp.pin_id && !sp.is_hydrated) ? sp.origin_pin_id : sp.pin_id;
          const existingCand = candidateMap.get(targetKey);
          const needsEnrich = !existingCand || !existingCand.is_hydrated || !existingCand.created_at_pinterest;
          const storedPinId = ingestCandidate(sp);
          if (storedPinId && needsEnrich && !newSnowballIdSet.has(storedPinId)) {
            newSnowballIdSet.add(storedPinId);
            newSnowballIds.push(storedPinId);
          }
        }
      }

      if (authSkipped || state.cancelledTriggered || signal?.aborted) break;
      state.snowballHopsExecuted = hop;
      funnel.scrolled_pins = candidateMap.size;

      if (newSnowballIds.length > 0) {
        await enrichAndScoreIds(newSnowballIds, `2b. Verifying root dates for Related Pins (hop ${hop})`);
      }

      currentFrontier = (hop < maxHops && !state.cancelledTriggered && !signal?.aborted && !state.salvageTriggered)
        ? newSnowballIds.map((id) => candidateMap.get(id))
            .filter((c) => c && c.qualified === true && c.is_golden_pin && !expandedSeeds.has(c.pin_id))
            .sort((a, b) => (b.repin_count || 0) - (a.repin_count || 0))
            .slice(0, seedCap).map((c) => c.pin_id)
        : [];
    }
  } catch (sbErr) {
    if (isAbortError(sbErr, signal)) {
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
    } else if (isRateLimitError(sbErr) && candidateMap.size > 0) {
      state.salvageTriggered = true;
      state.stopReason = state.stopReason || 'rate_limited_snowball';
      snowballDiag.error = redactSecrets(sbErr.message);
    } else {
      throw sbErr;
    }
  }

  surfaceDiagnostics.related_pin_snowball = snowballDiag;
}
