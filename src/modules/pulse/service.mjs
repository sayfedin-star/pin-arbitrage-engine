/**
 * Global 24-Hour Algorithmic Pulse & Multi-Dimensional Crossover Service
 *
 * Thin orchestrator & public Barrel.
 * Strict DAG:
 *   pulse-normalizers.mjs (leaf) & pulse-queries.mjs (leaf)
 *   <- pulse-pin-merger.mjs, pulse-capsule-crossovers.mjs, pulse-crossover-miner.mjs, pulse-payload-builder.mjs, pulse-blueprint.mjs
 *   <- service.mjs (orchestrator)
 *
 * // [INVARIANT: CENTRAL-HUB-SKELETAL-COMPACTION]
 * // [INVARIANT: ZERO-HUB-SNAPSHOTS]
 * // [INVARIANT: FOLDER-SINGLE-PASS-CTE]
 */

import { Semaphore } from '../../utils.mjs';
import { requestContextStorage } from '../../http/security-and-response.mjs';
import { DEFAULT_WORKSPACE_ID } from '../workspaces/context.mjs';
import {
  pulseMemoryCache,
  pulseForceRefreshCooldown
} from '../../lib/cache-registry.mjs';
import {
  queryActiveSerp,
  queryCampaignTrackedPins,
  queryVaultAndVacuum,
  queryViralCreatorPins,
  queryGuidedCapsules,
  queryBreakoutCreators,
  queryWinnersAndDomains,
  queryKPIs
} from './pulse-queries.mjs';
import { mergeAndScorePulsePins } from './pulse-pin-merger.mjs';
import {
  accumulateTelemetryAndSingleTags,
  mineNgramCrossoversAndIndices,
  formatAnnotationCrossovers,
  buildGuidedCapsuleCrossovers
} from './pulse-crossover-miner.mjs';
import {
  formatMatrixPinSummary,
  buildBreakoutAndSurgeFeeds,
  buildCreatorBreakouts,
  buildVacuumsAndBridges,
  buildHiddenGemsTelemetry,
  assemblePulsePayload
} from './pulse-payload-builder.mjs';

/**
 * Main Service Function: getGlobal24hPulseService
 */
export async function getGlobal24hPulseService(sql, env, options = {}) {
  const folderId = options.folderId || options.folder_id || 'all';
  const rawWindow = String(options.window || '24h').toLowerCase();
  const windowParam = ['24h', '5d', '7d', '10d', '15d', '30d'].includes(rawWindow) ? rawWindow : '24h';
  const forceRefresh = Boolean(options.forceRefresh || options.force_refresh);
  const parsedMinAudience = Number(options.minAudience ?? options.min_audience ?? 0);
  const minAudience = Number.isFinite(parsedMinAudience) && parsedMinAudience > 0 ? parsedMinAudience : 0;
  const bypassCache = Boolean(options.bypassCache || options.skipCache);
  const testId = options.testId ? String(options.testId).trim() : '';

  const parsedFolderId = (folderId && folderId !== 'all') ? Number(folderId) : null;
  const folderIdNum = (parsedFolderId !== null && Number.isInteger(parsedFolderId) && parsedFolderId > 0) ? parsedFolderId : null;
  const rawWsId = options.workspaceId ?? options.workspace_id ?? requestContextStorage?.getStore?.()?.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const parsedWsId = Number(rawWsId);
  const wid = Number.isInteger(parsedWsId) && parsedWsId > 0 ? parsedWsId : DEFAULT_WORKSPACE_ID;
  const cacheKey = options.cacheKey || (
    testId
      ? `ws:${wid}:pulse:${folderIdNum ?? 'all'}:${windowParam}:${minAudience}:${testId}`
      : `ws:${wid}:pulse:${folderIdNum ?? 'all'}:${windowParam}:${minAudience}`
  );

  let effectiveRefresh = forceRefresh;
  if (!bypassCache && effectiveRefresh && env && (env.DATABASE_URL || env.ENFORCE_COOLDOWN)) {
    if (pulseForceRefreshCooldown.has(cacheKey)) {
      effectiveRefresh = false;
    }
  }

  const computePulsePayload = async () => {
    const startEpoch = pulseMemoryCache.epoch;
    let degraded = false;
    // Phase A: Bounded-concurrency hub queries (max <= 6 simultaneous PG pool slots)
    const poolSem = new Semaphore(5);
    const [
      activeSerpRows,
      campaignTrackedRows,
      vaultData,
      guidedCapsuleRows,
      creatorBreakoutRows,
      winnerData,
      creatorViralRows,
      matviewKpis
    ] = await Promise.all([
      poolSem.run(() => queryActiveSerp(sql, folderIdNum, wid)),
      poolSem.run(() => queryCampaignTrackedPins(sql, folderIdNum, wid).catch((err) => {
        console.warn('[Pulse.queryCampaignTrackedPins] Query degraded:', err?.message || err);
        degraded = true;
        return [];
      })),
      poolSem.run(() => queryVaultAndVacuum(sql, folderIdNum, env, wid)),
      poolSem.run(() => queryGuidedCapsules(sql, folderIdNum, wid)),
      poolSem.run(() => queryBreakoutCreators(sql, folderIdNum, wid)),
      poolSem.run(() => queryWinnersAndDomains(sql, wid, folderIdNum, windowParam)),
      poolSem.run(() => queryViralCreatorPins(sql, folderIdNum, wid, windowParam).catch(() => {
        degraded = true;
        return [];
      })),
      poolSem.run(() => queryKPIs(sql, folderIdNum, wid, windowParam).catch(() => {
        degraded = true;
        return null;
      }))
    ]);

    const { vacuumRows, vaultPins } = vaultData;
    const { paWinners, domainRollups } = winnerData;
    const nowMs = Date.now();

    // Cross-Table Pin Merge & Velocity Scoring
    const {
      allActivePins,
      paPinsList,
      scopedPaWinners,
      vacuumKwMap,
      keywordPinStats,
      totalSavesVelocity,
      totalRepinsDelta,
      pinsGainingCount,
      freshRocketCount,
      bridgePinsCount
    } = mergeAndScorePulsePins({
      activeSerpRows,
      campaignTrackedRows,
      vaultPins,
      creatorViralRows,
      paWinners,
      vacuumRows,
      folderIdNum,
      windowParam,
      nowMs
    });

    // Phase B: N-Gram Crossover Mining, Inverted Indices & Telemetry Accumulation
    const {
      allowZeroGainFallback,
      singleTagMap,
      boardStatsMap,
      colorStatsMap,
      creationMethodMap
    } = accumulateTelemetryAndSingleTags(allActivePins, windowParam);

    const {
      keywordIdToPinsMap,
      tagNormToPinsMap,
      pairTagMap,
      tripletTagMap
    } = mineNgramCrossoversAndIndices(allActivePins, windowParam, allowZeroGainFallback, singleTagMap);

    // Phase C: Feed Partitioning, Crossover Formatting, Creators, Bridges, Vacuums & Hidden Gems
    const {
      breakoutPinsTop250,
      freshRocketPinsTop100,
      vaultSurgePinsFormatted,
      vacuumHijackCandidates,
      domainlessViralCandidates,
      domainlessViralTotalCount,
      vaultSurgeTotalCount
    } = buildBreakoutAndSurgeFeeds({ allActivePins, paPinsList });

    const {
      singleAnnotations,
      pairCrossovers,
      tripletCrossovers
    } = formatAnnotationCrossovers({
      singleTagMap,
      pairTagMap,
      tripletTagMap,
      formatMatrixPinSummary
    });

    const {
      guidedCapsuleCrossovers,
      sharedCapsulesCount
    } = buildGuidedCapsuleCrossovers({
      guidedCapsuleRows,
      totalSavesVelocity,
      allActivePinsCount: allActivePins.length,
      keywordPinStats,
      tagNormToPinsMap,
      keywordIdToPinsMap,
      formatMatrixPinSummary
    });

    const {
      creatorBreakouts,
      breakoutCreatorsCount
    } = buildCreatorBreakouts({ creatorBreakoutRows, minAudience, nowMs });

    const {
      bridgePins,
      keywordVacuumOpportunities,
      totalVacuumTop10_24h
    } = buildVacuumsAndBridges({ allActivePins, vacuumKwMap, keywordPinStats });

    const {
      winningBoards,
      vacuumHijackPins,
      domainlessViralPins,
      creationMethodBreakdown,
      dominantColorPalette,
      topArbitrageDomains,
      totalActivePinsCount,
      totalActiveSerpSlots,
      liveDomainCount
    } = buildHiddenGemsTelemetry({
      boardStatsMap,
      vacuumHijackCandidates,
      domainlessViralCandidates,
      allActivePins,
      activeSerpRows,
      creationMethodMap,
      colorStatsMap,
      domainRollups,
      windowParam
    });

    // Phase D: Executive KPI Ribbon, Payload Assembly & Wire Byte-Budget Enforcement
    const payload = assemblePulsePayload({
      folderId,
      windowParam,
      minAudience,
      totalActivePinsCount,
      totalActiveSerpSlots,
      pinsGainingCount,
      totalSavesVelocity,
      totalRepinsDelta,
      freshRocketCount,
      breakoutCreatorsCount,
      bridgePinsCount,
      sharedCapsulesCount,
      totalVacuumTop10_24h,
      domainlessViralTotalCount,
      vaultSurgeTotalCount,
      liveDomainCount,
      matviewKpis,
      breakoutPinsTop250,
      freshRocketPinsTop100,
      vaultSurgePinsFormatted,
      paWinners: scopedPaWinners,
      singleAnnotations,
      pairCrossovers,
      tripletCrossovers,
      guidedCapsuleCrossovers,
      creatorBreakouts,
      bridgePins,
      keywordVacuumOpportunities,
      winningBoards,
      vacuumHijackPins,
      domainlessViralPins,
      creationMethodBreakdown,
      dominantColorPalette,
      topArbitrageDomains
    });

    if (degraded) {
      payload.degraded = true;
    }

    if (!degraded && !bypassCache && pulseMemoryCache.isWriteValid(cacheKey, startEpoch)) {
      pulseForceRefreshCooldown.set(cacheKey, Date.now());
    }

    return payload;
  };

  if (bypassCache) {
    return await computePulsePayload();
  }

  return await pulseMemoryCache.getOrFetch(cacheKey, computePulsePayload, {
    forceRefresh: effectiveRefresh,
    shouldCache: (val) => Boolean(val && val.success !== false && val.degraded !== true)
  });
}
