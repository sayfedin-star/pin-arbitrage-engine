/**
 * Global 24-Hour Algorithmic Pulse Service
 *
 * Thin orchestrator & public Barrel.
 * Strict DAG:
 *   pulse-normalizers.mjs (leaf) & pulse-queries.mjs (leaf)
 *   <- pulse-pin-merger.mjs, pulse-payload-builder.mjs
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
  queryBreakoutCreators,
  queryWinnersAndDomains,
  queryKPIs
} from './pulse-queries.mjs';
import { parseStrictPulseWindow } from './pulse-queries-kpis.mjs';
import { mergeAndScorePulsePins } from './pulse-pin-merger.mjs';
import {
  buildBreakoutAndSurgeFeeds,
  buildCreatorBreakouts,
  computePulseActiveCoverage,
  assemblePulsePayload
} from './pulse-payload-builder.mjs';

/**
 * Main Service Function: getGlobal24hPulseService
 */
export async function getGlobal24hPulseService(sql, env, options = {}) {
  const folderId = options.folderId || options.folder_id || 'all';
  const { window: windowParam } = parseStrictPulseWindow(options.window ?? options.timeframe);
  const forceRefresh = Boolean(options.forceRefresh || options.force_refresh || options.refresh);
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
    const pulseEpoch = pulseMemoryCache.captureEpochSnapshot(cacheKey);
    const cooldownEpoch = pulseForceRefreshCooldown.captureEpochSnapshot(cacheKey);
    let degraded = false;
    // Phase A: Bounded-concurrency hub queries (max <= 5 simultaneous PG pool slots)
    const poolSem = new Semaphore(5);
    const [
      activeSerpRows,
      campaignTrackedRows,
      vaultData,
      creatorBreakoutRows,
      winnerData,
      creatorViralRows,
      matviewKpis
    ] = await Promise.all([
      poolSem.run(() => queryActiveSerp(sql, folderIdNum, wid, windowParam)),
      poolSem.run(() => queryCampaignTrackedPins(sql, folderIdNum, wid, windowParam).catch((err) => {
        console.warn('[Pulse.queryCampaignTrackedPins] Query degraded:', err?.message || err);
        degraded = true;
        return [];
      })),
      poolSem.run(() => queryVaultAndVacuum(sql, folderIdNum, env, wid, windowParam)),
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
    const { paWinners } = winnerData;
    const nowMs = Date.now();

    // Cross-Table Pin Merge & Velocity Scoring
    const {
      allActivePins,
      paPinsList,
      totalSavesVelocity,
      totalRepinsDelta,
      pinsGainingCount,
      freshRocketCount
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

    // Phase C: Feed Partitioning, Creators & Active Coverage KPIs
    const {
      breakoutPinsTop250,
      freshRocketPinsTop100,
      vaultSurgePinsFormatted,
      domainlessViralTotalCount,
      vaultSurgeTotalCount
    } = buildBreakoutAndSurgeFeeds({ allActivePins, paPinsList });

    const {
      creatorBreakouts,
      breakoutCreatorsCount
    } = buildCreatorBreakouts({ creatorBreakoutRows, minAudience, nowMs });

    const {
      totalActivePinsCount,
      totalActiveSerpSlots,
      liveDomainCount
    } = computePulseActiveCoverage({ allActivePins, activeSerpRows });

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
      domainlessViralTotalCount,
      vaultSurgeTotalCount,
      liveDomainCount,
      matviewKpis,
      breakoutPinsTop250,
      freshRocketPinsTop100,
      vaultSurgePinsFormatted,
      creatorBreakouts
    });

    if (degraded) {
      payload.degraded = true;
    }

    if (
      !degraded &&
      !bypassCache &&
      pulseMemoryCache.isEpochSnapshotValid(cacheKey, pulseEpoch) &&
      pulseForceRefreshCooldown.isEpochSnapshotValid(cacheKey, cooldownEpoch)
    ) {
      pulseForceRefreshCooldown.set(cacheKey, Date.now(), { epochSnapshot: cooldownEpoch });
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
