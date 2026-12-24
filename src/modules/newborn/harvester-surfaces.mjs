/**
 * src/modules/newborn/harvester-surfaces.mjs
 *
 * Multi-Surface Discovery Path Runners (`< 400 LOC`).
 * Persists `BaseSearchResource` `rankedGuides` (`serp_capsule`) and Idea Page expansions
 * into `public.keyword_expansions` via `../keywords/expansion-engine.mjs`.
 */

import { CircuitBreakerOpenError } from '../../core/pinterest/client.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS } from '../workspaces/context.mjs';
import {
  persistSearchRankedGuides,
  persistInterestExpansions,
  persistTrendsExpansions,
  handleExpansionPersistError
} from '../keywords/expansion-engine.mjs';
import {
  resolveIdeaPageIntelligence,
  harvestGrowingTrendsSurface,
  harvestZeroQueryPopularSurface
} from './surface-trends.mjs';
import {
  harvestPinSerpWithCapsulesSurface,
  harvestIdeasHubSurface,
  harvestHomeFeedSurface
} from './surface-search-boards.mjs';
import { resolveGuestE1CandidatesZeroCookie } from './surface-normalizers.mjs';
import {
  createZoneABurstRunner,
  runBoardDiscoveryPath,
  runStage0PivotsIdeasPath
} from './harvester-surfaces-helpers.mjs';
import { runIsolatedWorkItem } from './work-item-isolation.mjs';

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

function mergeGuestE1Stats(surfaceDiagnostics, stats) {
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
 * Executes Idea Page lookup, unseeded Trends/Zero-Query, and parallel Search/Boards/Ideas/Home paths.
 */
export async function runDiscoverySurfacePaths({
  sql, router, settings, wsSettings: _wsSettings = null, settingsOverrides, options, wid, runRowId = null, numericFolderId, numericClusterId,
  leaseMode = 'fleet', leaseOptions = {}, cookieSource = '',
  cleanSeeds, cleanSeedBoards, hasExplicitIntent, isShardMode, numericShardIndex, nowMs, signal,
  chunkIndex = 0, chunkPivots = null, keywordPayloads = null, workItemsManaged = false, workItemTracker = null,
  deadlineMs = null, wallClockNow = Date.now, shardSeenBoardIds = new Map(), seenScrolledPinIds = null,
  funnel, candidateMap, activeQueryPool, discoveredCapsules, discoveredTrends, freshBoardsDiscovered,
  surfacesExecuted, surfaceDiagnostics = {}, ingestCandidate, reportProgress, state
}) {
  const surfacesCfg = settings.discovery.surfaces;
  const isFirstChunk = Number(chunkIndex) === 0;
  const numericDeadlineMs = Number(deadlineMs);
  const hasDeadline = Number.isFinite(numericDeadlineMs) && numericDeadlineMs > 0;
  const isBudgetExceeded = () => hasDeadline && wallClockNow() >= numericDeadlineMs;
  const getLiveScrolledCount = () => (seenScrolledPinIds instanceof Set ? seenScrolledPinIds.size : candidateMap.size);

  let discoveryHalted = false;
  let budgetCtrl = null;
  let budgetTimer = null;
  let onParentAbort = null;
  let effectiveSignal = signal;

  if (hasDeadline) {
    budgetCtrl = new AbortController();
    effectiveSignal = budgetCtrl.signal;
    if (signal?.aborted) {
      budgetCtrl.abort(signal.reason);
    } else if (signal && typeof signal.addEventListener === 'function') {
      onParentAbort = () => {
        if (!budgetCtrl.signal.aborted) budgetCtrl.abort(signal.reason);
      };
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const remainingMs = numericDeadlineMs - wallClockNow();
    if (remainingMs <= 0) {
      if (!budgetCtrl.signal.aborted) budgetCtrl.abort(new Error('worker_wall_clock_budget'));
    } else if (wallClockNow === Date.now) {
      budgetTimer = setTimeout(() => {
        if (!budgetCtrl.signal.aborted) budgetCtrl.abort(new Error('worker_wall_clock_budget'));
      }, Math.min(remainingMs, 2_147_483_647));
      budgetTimer.unref?.();
    }
  }

  const markBudgetStop = () => {
    state.budgetExceeded = true;
    state.partialTimeout = true;
    state.stopReason = state.stopReason || 'worker_wall_clock_budget';
    discoveryHalted = true;
  };
  const checkBudgetStop = () => {
    if (isBudgetExceeded() || (!signal?.aborted && budgetCtrl?.signal?.aborted)) {
      markBudgetStop();
      return true;
    }
    return false;
  };
  const isBudgetAbortError = (err) => Boolean(
    !signal?.aborted && (
      isBudgetExceeded() ||
      (budgetCtrl?.signal?.aborted && (err?.message === 'worker_wall_clock_budget' || isAbortError(err, budgetCtrl.signal)))
    )
  );

  const guestE1Queue = [];
  const { runZoneABurst, isZoneADisabled } = createZoneABurstRunner({
    sql, router, wid, leaseMode, leaseOptions, cookieSource, signal: effectiveSignal, surfaceDiagnostics, isRateLimitError
  });
  const ingestPinsWithRoot = (pins, rawRoot) => {
    const rootList = Array.isArray(rawRoot)
      ? Array.from(new Set(rawRoot.map((r) => String(r || '').trim().toLowerCase()).filter(Boolean)))
      : (() => {
          const single = String(rawRoot || '').trim().toLowerCase();
          return single ? [single] : [];
        })();
    const primaryRoot = rootList[0] || '';
    for (const p of (pins || [])) {
      if (p && typeof p === 'object') {
        if (primaryRoot && !p.root_seed_query) p.root_seed_query = primaryRoot;
        if (rootList.length > 0) {
          p.matched_queries = Array.from(new Set([
            ...(Array.isArray(p.matched_queries) ? p.matched_queries : []),
            ...(p.seed_query ? [p.seed_query] : []),
            ...rootList
          ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
        }
      }
      ingestCandidate(p);
    }
  };

  try {
    if (checkBudgetStop()) return;

    const shouldResolveRunIdeaPage = !workItemsManaged && isFirstChunk && cleanSeeds.length > 0 && !signal?.aborted && !checkBudgetStop() &&
      (!isShardMode || numericShardIndex === 0 || surfacesCfg.ideas_feeds?.enabled !== false);
    if (shouldResolveRunIdeaPage) {
      state.runIdeaPage = await resolveIdeaPageIntelligence(cleanSeeds[0], { router, country: settings.discovery.country }).catch(() => null);
      if (state.runIdeaPage?.found) {
        if (typeof sql === 'function') {
          await persistInterestExpansions(sql, {
            workspaceId: wid, folderId: numericFolderId, clusterId: numericClusterId, seedTerm: cleanSeeds[0],
            relatedInterests: state.runIdeaPage.related_interests || [], ideasPivots: state.runIdeaPage.ideas_pivots || [],
            hopDepth: 1, country: settings.discovery.country
          }).catch(handleExpansionPersistError('idea_page'));
        }
        await reportProgress('harvesting', `Resolved Idea Page (${state.runIdeaPage.formatted_volume} searches) — scrolling enabled paths…`, 12);
      }
    }

    if (isFirstChunk && !hasExplicitIntent && !signal?.aborted && !checkBudgetStop()) {
      if (surfacesCfg.growing_trends?.enabled) {
        const trRes = await harvestGrowingTrendsSurface(router, {
          sql, country: settings.discovery.country, l1Interest: settings.discovery.default_l1_interest || 'all',
          limit: surfacesCfg.growing_trends.limit || 25
        });
        surfacesExecuted.push('growing_trends');
        for (const t of (trRes.trends || [])) discoveredTrends.push(t);
        for (const p of (trRes.pins || [])) ingestCandidate(p);
        if (typeof sql === 'function' && Array.isArray(trRes.trends) && trRes.trends.length > 0) {
          await persistTrendsExpansions(sql, {
            workspaceId: wid, folderId: numericFolderId, clusterId: numericClusterId,
            seedTerm: settings.discovery.default_l1_interest || 'pinterest_trends', items: trRes.trends,
            sourceType: 'trends_growing', country: settings.discovery.country,
            l1Interest: settings.discovery.default_l1_interest !== 'all' ? settings.discovery.default_l1_interest : null
          }).catch(handleExpansionPersistError('growing_trends'));
        }
        if (activeQueryPool.size === 0) {
          for (const term of (trRes.terms || []).slice(0, 4)) activeQueryPool.add(term);
        }
      }

      if (surfacesCfg.zero_query_popular?.enabled && !signal?.aborted && !checkBudgetStop()) {
        const zqRes = await runZoneABurst((activeRouter) => harvestZeroQueryPopularSurface(activeRouter, { country: settings.discovery.country }));
        surfacesExecuted.push('zero_query_popular');
        for (const p of (zqRes.pins || [])) ingestCandidate(p);
        if (activeQueryPool.size === 0) {
          for (const term of (zqRes.terms || []).slice(0, 4)) activeQueryPool.add(term);
        }
      }
    }

    const queriesToRun = Array.from(activeQueryPool);
    const querySet = new Set(queriesToRun);
    const explicitSurfaceQueries = settingsOverrides?.discovery?.surface_queries || options.surfaceQueries || null;
    const searchQueriesToRun = Array.isArray(explicitSurfaceQueries?.pin_serp_capsules) ? explicitSurfaceQueries.pin_serp_capsules.filter((q) => querySet.has(q)) : queriesToRun;
    const boardQueriesToRun = Array.isArray(explicitSurfaceQueries?.fresh_boards) ? explicitSurfaceQueries.fresh_boards.filter((q) => querySet.has(q)) : queriesToRun;
    const ideasQueriesToRun = Array.isArray(explicitSurfaceQueries?.ideas_feeds) ? explicitSurfaceQueries.ideas_feeds.filter((q) => querySet.has(q)) : queriesToRun;
    const boardSlicesByQuery = (explicitSurfaceQueries?.board_slices_by_query && typeof explicitSurfaceQueries.board_slices_by_query === 'object') ? explicitSurfaceQueries.board_slices_by_query : null;
    const chunkSeedBoards = isFirstChunk ? cleanSeedBoards : [];

    const pathTasks = [];
    const runPathGuard = async (fn) => {
      try {
        await fn();
      } catch (pathErr) {
        if (isBudgetAbortError(pathErr)) {
          markBudgetStop();
          return;
        }
        if (isAbortError(pathErr, signal)) {
          state.cancelledTriggered = true;
          state.stopReason = 'operator_cancelled';
          discoveryHalted = true;
          return;
        }
        if (isRateLimitError(pathErr)) discoveryHalted = true;
        throw pathErr;
      }
    };

    // Path 1: Search (`BaseSearchResource/get`) + rankedGuides persistence
    if (surfacesCfg.pin_serp_capsules?.enabled && searchQueriesToRun.length > 0 && !checkBudgetStop()) {
      surfacesExecuted.push('pin_serp_capsules');
      pathTasks.push(runPathGuard(async () => {
        for (const q of searchQueriesToRun) {
          if (signal?.aborted || discoveryHalted || checkBudgetStop()) break;
          await runIsolatedWorkItem({ itemKind: 'keyword', itemKey: q, surface: 'pin_serp_capsules', tracker: workItemTracker, signal: effectiveSignal, isBudgetAbortError, fn: async () => {
            let serpPagesReported = 0;
            const serpRes = await runZoneABurst((activeRouter) => harvestPinSerpWithCapsulesSurface(activeRouter, q, {
              maxPages: surfacesCfg.pin_serp_capsules.max_pages,
              pageSize: 25,
              targetPins: surfacesCfg.pin_serp_capsules.target_pins ?? null,
              collectGuestE1: guestE1Queue,
              signal: effectiveSignal,
              onPageProgress: async ({ pagesFetched }) => {
                serpPagesReported += 1;
                funnel.pages_scrolled += 1;
                const liveScrolled = getLiveScrolledCount();
                funnel.scrolled_pins = liveScrolled;
                await reportProgress('harvesting', `1. Deep-scrolling Search (page ${pagesFetched}, ${liveScrolled} pins scrolled)…`, Math.min(30, 12 + Math.round(pagesFetched * 0.4)), { scrolled_pins: liveScrolled, candidates_discovered: liveScrolled });
              }
            }));
            funnel.pages_scrolled += Math.max(0, Number(serpRes.pages_fetched || 0) - serpPagesReported);
            ingestPinsWithRoot(serpRes.pins, q);
            const discoveredGuides = serpRes.ranked_guides || serpRes.capsules || [];
            for (const cap of discoveredGuides) {
              if (cap?.term) discoveredCapsules.add(`${q} ${cap.term}`.trim().toLowerCase());
            }
            if (typeof sql === 'function' && discoveredGuides.length > 0) {
              const rawCapsuleMode = String(
                settingsOverrides?.discovery?.capsule_mode ||
                settings?.discovery?.capsule_mode ||
                WORKSPACE_OPERATIONAL_DEFAULTS.default_capsule_mode
              ).trim().toLowerCase();
              const capsuleMode = rawCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
              await persistSearchRankedGuides(sql, {
                workspaceId: wid, folderId: numericFolderId, clusterId: numericClusterId, seedTerm: q,
                guides: discoveredGuides, mode: capsuleMode, sourceType: 'serp_capsule', hopDepth: 1, country: settings.discovery.country
              }).catch(handleExpansionPersistError('serp_capsule'));
            }
          } });
        }
      }));
    }

    // Path 2: Matching Boards -> Board More Ideas / Board Feed (with cross-shard deadlock-free claim)
    if (((surfacesCfg.fresh_boards?.enabled && boardQueriesToRun.length > 0) || chunkSeedBoards.length > 0) && !checkBudgetStop()) {
      pathTasks.push(runPathGuard(() => runBoardDiscoveryPath({
        sql, wid, runRowId, numericShardIndex, router, settings, settingsOverrides, surfacesCfg, boardQueriesToRun, boardSlicesByQuery,
        cleanSeedBoards: chunkSeedBoards, shardSeenBoardIds, surfaceDiagnostics, nowMs, signal: effectiveSignal, deadlineMs, wallClockNow, funnel, freshBoardsDiscovered, surfacesExecuted,
        ingestPinsWithRoot, runZoneABurst, isZoneADisabled, workItemTracker, isBudgetAbortError, isHalted: () => Boolean(signal?.aborted || discoveryHalted || checkBudgetStop())
      })));
    }

    // Path 3: Smart Anti-Duplicate Official Idea Page Feed (Stage-0 global pivots when managed, else inline auto-pivots)
    const e1RootBySeedQuery = new Map();
    const runHasSearchCoverage = Boolean(
      surfacesCfg.pin_serp_capsules?.enabled ||
      (Array.isArray(settingsOverrides?.discovery?.covered_search_queries) && settingsOverrides.discovery.covered_search_queries.length > 0) ||
      (Array.isArray(settings?.discovery?.covered_search_queries) && settings.discovery.covered_search_queries.length > 0)
    );
    const useStage0Pivots = Boolean(
      workItemsManaged && ((Array.isArray(chunkPivots) && chunkPivots.length > 0) || runHasSearchCoverage)
    );
    if (surfacesCfg.ideas_feeds?.enabled && !checkBudgetStop() && (useStage0Pivots ? (Array.isArray(chunkPivots) && chunkPivots.length > 0) : ideasQueriesToRun.length > 0)) {
      surfacesExecuted.push('ideas_feeds');
      if (useStage0Pivots) {
        pathTasks.push(runPathGuard(() => runStage0PivotsIdeasPath({
          chunkPivots, surfacesCfg, effectiveSignal, funnel, guestE1Queue, e1RootBySeedQuery, ingestCandidate, runZoneABurst,
          workItemTracker, isBudgetAbortError, isHalted: () => Boolean(signal?.aborted || discoveryHalted || checkBudgetStop())
        })));
      } else {
        const coveredSearchQueries = new Set([
          ...(surfacesCfg.pin_serp_capsules?.enabled ? searchQueriesToRun : []),
          ...(Array.isArray(settings?.discovery?.covered_search_queries) ? settings.discovery.covered_search_queries : []),
          ...(Array.isArray(settingsOverrides?.discovery?.covered_search_queries) ? settingsOverrides.discovery.covered_search_queries : [])
        ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean));
        pathTasks.push(runPathGuard(async () => {
          for (const interestTerm of ideasQueriesToRun) {
            if (signal?.aborted || discoveryHalted || checkBudgetStop()) break;
            await runIsolatedWorkItem({ itemKind: 'keyword', itemKey: interestTerm, surface: 'ideas_feeds', tracker: workItemTracker, signal: effectiveSignal, isBudgetAbortError, fn: async () => {
              const rootTerm = String(interestTerm || '').trim().toLowerCase();
              const preFromWork = keywordPayloads instanceof Map ? (keywordPayloads.get(rootTerm)?.interest || null) : null;
              const preResolvedInterest = preFromWork || ((state.runIdeaPage?.found && state.runIdeaPage.term === rootTerm) ? state.runIdeaPage : null);
              const localIdeaE1 = [];
              const idRes = await runZoneABurst((activeRouter) => harvestIdeasHubSurface(activeRouter, interestTerm, {
                maxPages: surfacesCfg.ideas_feeds.max_pages, targetPins: surfacesCfg.ideas_feeds.target_pins ?? null,
                preResolvedInterest, coveredSearchQueries, collectGuestE1: localIdeaE1, signal: effectiveSignal
              }));
              for (const e1 of localIdeaE1) {
                const e1Seed = String(e1?.seed_query || '').trim().toLowerCase();
                if (rootTerm && e1Seed && !e1RootBySeedQuery.has(e1Seed)) e1RootBySeedQuery.set(e1Seed, rootTerm);
                guestE1Queue.push(e1);
              }
              funnel.pages_scrolled += Number(idRes.pages_fetched || 0);
              for (const p of (idRes.pins || [])) {
                if (p && typeof p === 'object' && rootTerm) {
                  const candSeed = String(p.seed_query || '').trim();
                  if (!p.root_seed_query) p.root_seed_query = rootTerm;
                  if (candSeed && candSeed.toLowerCase() !== rootTerm && !p.pivot_query) p.pivot_query = candSeed;
                }
                ingestCandidate(p);
              }
            } });
          }
        }));
      }
    }

    // Path 4: Authenticated Home Feed (OFF by default; strictly chunk 0 only)
    if (isFirstChunk && surfacesCfg.home_feed?.enabled && !checkBudgetStop()) {
      surfacesExecuted.push('home_feed');
      pathTasks.push(runPathGuard(async () => {
        if (signal?.aborted || discoveryHalted || checkBudgetStop()) return;
        const hfRes = await runZoneABurst((activeRouter) => harvestHomeFeedSurface(activeRouter, {
          maxPages: surfacesCfg.home_feed.max_pages, pageSize: surfacesCfg.home_feed.page_size || 50,
          targetPins: surfacesCfg.home_feed.target_pins ?? 250, seedQuery: cleanSeeds[0] || 'home feed', signal: effectiveSignal
        }));
        funnel.pages_scrolled += Number(hfRes.pages_fetched || 0);
        for (const p of (hfRes.pins || [])) ingestCandidate(p);
      }));
    }

    const settledPaths = await Promise.allSettled(pathTasks);
    const rejectedErrors = settledPaths.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (guestE1Queue.length > 0 && !state.cancelledTriggered && !signal?.aborted && !checkBudgetStop()) {
      const e1Res = await resolveGuestE1CandidatesZeroCookie(guestE1Queue, {
        sql, router, workspaceId: wid, maxAgeDays: settings.qualification?.max_age_days ?? 30, nowMs, signal: effectiveSignal
      });
      for (const resolvedPin of (e1Res.resolvedPins || [])) {
        if (resolvedPin && typeof resolvedPin === 'object') {
          const resolvedSeed = String(resolvedPin.seed_query || '').trim();
          const mappedRoot = resolvedSeed ? e1RootBySeedQuery.get(resolvedSeed.toLowerCase()) : null;
          if (mappedRoot) {
            if (!resolvedPin.root_seed_query) resolvedPin.root_seed_query = mappedRoot;
            if (resolvedSeed.toLowerCase() !== mappedRoot && !resolvedPin.pivot_query) resolvedPin.pivot_query = resolvedSeed;
          }
        }
        ingestCandidate(resolvedPin);
      }
      mergeGuestE1Stats(surfaceDiagnostics, e1Res.stats);
    }
    if (rejectedErrors.length > 0) {
      const rateErr = rejectedErrors.find((e) => isRateLimitError(e));
      if (rateErr) throw rateErr;
      const nonAbortErr = rejectedErrors.find((e) => !isAbortError(e, signal) && !isBudgetAbortError(e));
      if (nonAbortErr) throw nonAbortErr;
      if (rejectedErrors.some((e) => isBudgetAbortError(e))) {
        markBudgetStop();
      } else {
        state.cancelledTriggered = true;
        state.stopReason = 'operator_cancelled';
      }
    }
  } catch (discErr) {
    if (isBudgetAbortError(discErr)) {
      markBudgetStop();
    } else if (isAbortError(discErr, signal)) {
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
    } else if (isRateLimitError(discErr) && getLiveScrolledCount() > 0) {
      const liveScrolled = getLiveScrolledCount();
      state.salvageTriggered = true;
      state.stopReason = 'rate_limited_discovery';
      await reportProgress('pretriaging', `Pinterest rate limit hit after ${liveScrolled} pins — salvaging harvested candidates via Pidgets…`, 32, { scrolled_pins: liveScrolled, candidates_discovered: liveScrolled }, { forceDbWrite: true });
    } else {
      throw discErr;
    }
  } finally {
    if (budgetTimer !== null) clearTimeout(budgetTimer);
    if (onParentAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}
