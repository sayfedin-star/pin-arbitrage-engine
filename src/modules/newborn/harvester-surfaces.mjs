/**
 * src/modules/newborn/harvester-surfaces.mjs
 *
 * Multi-Surface Discovery Path Runners & Related Pin Snowball Expansion (`< 500 LOC`).
 * Persists `BaseSearchResource` `rankedGuides` (`serp_capsule`) and Idea Page expansions
 * into `public.keyword_expansions` via `../keywords/expansion-engine.mjs`.
 */

import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { CircuitBreakerOpenError } from '../../core/pinterest/client.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import {
  persistSearchRankedGuides,
  persistInterestExpansions,
  persistTrendsExpansions
} from '../keywords/expansion-engine.mjs';
import {
  resolveIdeaPageIntelligence,
  harvestGrowingTrendsSurface,
  harvestZeroQueryPopularSurface
} from './surface-trends.mjs';
import {
  harvestPinSerpWithCapsulesSurface,
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface,
  harvestIdeasHubSurface
} from './surface-search-boards.mjs';
import {
  harvestHomeFeedSurface,
  harvestRelatedPinSnowballSurface
} from './surface-social-snowball.mjs';
import { resolveGuestE1CandidatesZeroCookie } from './guest-e1-resolver.mjs';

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

function handleExpansionPersistError(label) {
  return (err) => {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[newborn/harvester] Failed to persist ${label} expansions:`, redactSecrets(err?.message || String(err)));
  };
}

/**
 * Executes Idea Page lookup, unseeded Trends/Zero-Query, and parallel Search/Boards/Ideas/Home paths.
 */
export async function runDiscoverySurfacePaths({
  sql, router, settings, settingsOverrides, options, wid, numericFolderId, numericClusterId,
  cleanSeeds, cleanSeedBoards, hasExplicitIntent, isShardMode, numericShardIndex, nowMs, signal,
  funnel, candidateMap, activeQueryPool, discoveredCapsules, discoveredTrends, freshBoardsDiscovered,
  surfacesExecuted, surfaceDiagnostics = {}, ingestCandidate, reportProgress, state
}) {
  const surfacesCfg = settings.discovery.surfaces;
  let discoveryHalted = false;
  const guestE1Queue = [];

  try {
    const shouldResolveRunIdeaPage = cleanSeeds.length > 0 && !signal?.aborted &&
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

    if (!hasExplicitIntent && !signal?.aborted) {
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

      if (surfacesCfg.zero_query_popular?.enabled && !signal?.aborted) {
        const zqRes = await harvestZeroQueryPopularSurface(router, { country: settings.discovery.country });
        surfacesExecuted.push('zero_query_popular');
        for (const p of (zqRes.pins || [])) ingestCandidate(p);
        if (activeQueryPool.size === 0) {
          for (const term of (zqRes.terms || []).slice(0, 4)) activeQueryPool.add(term);
        }
      }
    }

    const maxQueriesLimit = Math.max(1, Math.min(100, Number(settings.discovery?.max_queries_per_run) || 25));
    const queriesToRun = Array.from(activeQueryPool).slice(0, maxQueriesLimit);
    const explicitSurfaceQueries = settingsOverrides?.discovery?.surface_queries || options.surfaceQueries || null;
    const searchQueriesToRun = Array.isArray(explicitSurfaceQueries?.pin_serp_capsules) ? explicitSurfaceQueries.pin_serp_capsules.filter((q) => queriesToRun.includes(q)) : queriesToRun;
    const boardQueriesToRun = Array.isArray(explicitSurfaceQueries?.fresh_boards) ? explicitSurfaceQueries.fresh_boards.filter((q) => queriesToRun.includes(q)) : queriesToRun;
    const ideasQueriesToRun = Array.isArray(explicitSurfaceQueries?.ideas_feeds) ? explicitSurfaceQueries.ideas_feeds.filter((q) => queriesToRun.includes(q)) : queriesToRun;
    const boardSlicesByQuery = (explicitSurfaceQueries?.board_slices_by_query && typeof explicitSurfaceQueries.board_slices_by_query === 'object') ? explicitSurfaceQueries.board_slices_by_query : null;

    const pathTasks = [];
    const runPathGuard = async (fn) => {
      try {
        await fn();
      } catch (pathErr) {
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
    if (surfacesCfg.pin_serp_capsules?.enabled && searchQueriesToRun.length > 0) {
      surfacesExecuted.push('pin_serp_capsules');
      pathTasks.push(runPathGuard(async () => {
        for (const q of searchQueriesToRun) {
          if (signal?.aborted || discoveryHalted) break;
          let serpPagesReported = 0;
          const serpRes = await harvestPinSerpWithCapsulesSurface(router, q, {
            maxPages: surfacesCfg.pin_serp_capsules.max_pages,
            pageSize: 25,
            targetPins: surfacesCfg.pin_serp_capsules.target_pins ?? null,
            collectGuestE1: guestE1Queue,
            signal,
            onPageProgress: async ({ pagesFetched }) => {
              serpPagesReported += 1;
              funnel.pages_scrolled += 1;
              funnel.scrolled_pins = candidateMap.size;
              await reportProgress('harvesting', `1. Deep-scrolling Search (page ${pagesFetched}, ${candidateMap.size} pins scrolled)…`, Math.min(30, 12 + Math.round(pagesFetched * 0.4)), { scrolled_pins: candidateMap.size, candidates_discovered: candidateMap.size });
            }
          });
          funnel.pages_scrolled += Math.max(0, Number(serpRes.pages_fetched || 0) - serpPagesReported);
          for (const p of (serpRes.pins || [])) ingestCandidate(p);
          const discoveredGuides = serpRes.ranked_guides || serpRes.capsules || [];
          for (const cap of discoveredGuides) {
            if (cap?.term) discoveredCapsules.add(`${q} ${cap.term}`.trim().toLowerCase());
          }
          if (typeof sql === 'function' && discoveredGuides.length > 0) {
            await persistSearchRankedGuides(sql, {
              workspaceId: wid, folderId: numericFolderId, clusterId: numericClusterId, seedTerm: q,
              guides: discoveredGuides, sourceType: 'serp_capsule', hopDepth: 1, country: settings.discovery.country
            }).catch(handleExpansionPersistError('serp_capsule'));
          }
        }
      }));
    }

    // Path 2: Matching Boards -> Board More Ideas / Board Feed
    if ((surfacesCfg.fresh_boards?.enabled && boardQueriesToRun.length > 0) || cleanSeedBoards.length > 0) {
      pathTasks.push(runPathGuard(async () => {
        const maxBoardsLimit = Math.max(1, Math.min(50, Number(surfacesCfg.fresh_boards?.max_boards_to_expand) || 10));
        const perQueryBoardCap = boardQueriesToRun.length > 1 ? Math.max(2, Math.ceil(maxBoardsLimit / boardQueriesToRun.length)) : maxBoardsLimit;
        if (surfacesCfg.fresh_boards?.enabled && boardQueriesToRun.length > 0) {
          surfacesExecuted.push('fresh_boards');
          const seenBoardIds = new Set();
          for (const q of boardQueriesToRun) {
            if (signal?.aborted || discoveryHalted) break;
            const bRes = await harvestFreshBoardsSurface(router, q, {
              maxPages: surfacesCfg.fresh_boards.max_pages, maxBoards: perQueryBoardCap,
              maxBoardAgeDays: settings.discovery.max_board_age_days, nowMs, signal
            });
            const qSliceCfg = boardSlicesByQuery?.[q] || null;
            const qBoardsRaw = Array.isArray(bRes.boards) ? bRes.boards : [];
            const qBoardsFiltered = (qSliceCfg && qSliceCfg.total > 1 && Array.isArray(qSliceCfg.indices) && qSliceCfg.indices.length > 0)
              ? qBoardsRaw.filter((_, idx) => qSliceCfg.indices.includes(idx % qSliceCfg.total))
              : qBoardsRaw;
            for (const b of qBoardsFiltered) {
              if (!seenBoardIds.has(b.board_id)) {
                seenBoardIds.add(b.board_id);
                freshBoardsDiscovered.push(b);
              }
            }
          }
        }
        if (cleanSeedBoards.length > 0) freshBoardsDiscovered.splice(0, 0, ...[...cleanSeedBoards].reverse());

        const allBoardsToExpand = freshBoardsDiscovered.slice(0, maxBoardsLimit);
        const alreadyPerQuerySliced = Boolean(boardSlicesByQuery && Object.keys(boardSlicesByQuery).length > 0);
        const rawSliceTotal = Number(settingsOverrides?.discovery?.board_slice_total ?? settings.discovery?.board_slice_total ?? 1);
        const boardSliceTotal = (!alreadyPerQuerySliced && Number.isInteger(rawSliceTotal) && rawSliceTotal > 1) ? rawSliceTotal : 1;
        const rawSliceIndices = Array.isArray(settingsOverrides?.discovery?.board_slice_indices)
          ? settingsOverrides.discovery.board_slice_indices
          : (Array.isArray(settings.discovery?.board_slice_indices) ? settings.discovery.board_slice_indices : null);
        const rawSliceIdx = Number(settingsOverrides?.discovery?.board_slice_index ?? settings.discovery?.board_slice_index ?? 0);
        const allowedSliceSet = boardSliceTotal > 1
          ? new Set((rawSliceIndices && rawSliceIndices.length > 0 ? rawSliceIndices : [rawSliceIdx]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < boardSliceTotal))
          : null;
        const boardsToExpand = (allowedSliceSet && allowedSliceSet.size > 0)
          ? allBoardsToExpand.filter((_, idx) => allowedSliceSet.has(idx % boardSliceTotal))
          : allBoardsToExpand;
        if (boardsToExpand.length === 0 || signal?.aborted || discoveryHalted) return;

        const boardSem = new Semaphore(5);
        if (surfacesCfg.board_feed?.enabled === true) {
          surfacesExecuted.push('board_feed');
          await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
            if (signal?.aborted || discoveryHalted) return;
            const bfRes = await harvestBoardFeedSurface(router, board, {
              maxPages: surfacesCfg.board_feed.max_pages, pageSize: surfacesCfg.board_feed.page_size || 100,
              targetPins: surfacesCfg.board_feed.target_pins_per_board ?? null, signal
            });
            funnel.boards_scanned++;
            funnel.pages_scrolled += Number(bfRes.pages_fetched || 0);
            for (const p of (bfRes.pins || [])) ingestCandidate(p);
          })));
        }

        if (surfacesCfg.board_more_ideas?.enabled && !signal?.aborted && !discoveryHalted) {
          const moreIdeasTargetPins = Number(surfacesCfg.board_more_ideas.target_pins_per_board ?? surfacesCfg.fresh_boards?.target_pins_per_board ?? 100) || 100;
          if (router.canUseAuthSession) {
            surfacesExecuted.push('board_more_ideas');
            const moreIdeasPageSize = Math.max(10, Math.min(50, Number(surfacesCfg.board_more_ideas.page_size) || 25));
            const moreIdeasMaxPages = Math.max(1, Math.min(80, Math.ceil(moreIdeasTargetPins / 25)));
            let authSkippedMoreIdeas = false;
            await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
              if (authSkippedMoreIdeas || signal?.aborted || discoveryHalted) return;
              const bmiRes = await harvestBoardMoreIdeasSurface(router, board, {
                maxPages: moreIdeasMaxPages, pageSize: moreIdeasPageSize, targetPins: moreIdeasTargetPins, signal
              });
              if (!surfacesCfg.board_feed?.enabled) funnel.boards_scanned++;
              funnel.pages_scrolled += Number(bmiRes.pages_fetched || 0);
              for (const p of (bmiRes.pins || [])) ingestCandidate(p);
              if (bmiRes.skipped_auth_only) authSkippedMoreIdeas = true;
            })));
          } else if (!surfacesCfg.board_feed?.enabled) {
            surfacesExecuted.push('board_feed');
            await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
              if (signal?.aborted || discoveryHalted) return;
              const bfRes = await harvestBoardFeedSurface(router, board, {
                maxPages: Math.max(1, Math.min(20, Math.ceil(moreIdeasTargetPins / 25))), pageSize: 25,
                targetPins: moreIdeasTargetPins, signal
              });
              funnel.boards_scanned++;
              funnel.pages_scrolled += Number(bfRes.pages_fetched || 0);
              for (const p of (bfRes.pins || [])) ingestCandidate(p);
            })));
          }
        }
      }));
    }

    // Path 3: Smart Anti-Duplicate Official Idea Page Feed ("Ideas like this" + Auto-Pivots when Search ON)
    if (surfacesCfg.ideas_feeds?.enabled && ideasQueriesToRun.length > 0) {
      surfacesExecuted.push('ideas_feeds');
      const coveredSearchQueries = new Set([
        ...(surfacesCfg.pin_serp_capsules?.enabled ? searchQueriesToRun : []),
        ...(Array.isArray(settings?.discovery?.covered_search_queries) ? settings.discovery.covered_search_queries : []),
        ...(Array.isArray(settingsOverrides?.discovery?.covered_search_queries) ? settingsOverrides.discovery.covered_search_queries : [])
      ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean));
      pathTasks.push(runPathGuard(async () => {
        const configuredCap = Math.max(1, Number(surfacesCfg.ideas_feeds.max_interests_per_run) || 3);
        const effectiveCap = ideasQueriesToRun.length > 1 ? Math.min(ideasQueriesToRun.length, Math.max(configuredCap, Math.min(ideasQueriesToRun.length, 10))) : configuredCap;
        const interestTerms = ideasQueriesToRun.slice(0, effectiveCap);
        for (let i = 0; i < interestTerms.length; i++) {
          if (signal?.aborted || discoveryHalted) break;
          const idRes = await harvestIdeasHubSurface(router, interestTerms[i], {
            maxPages: surfacesCfg.ideas_feeds.max_pages,
            targetPins: surfacesCfg.ideas_feeds.target_pins ?? null,
            preResolvedInterest: (state.runIdeaPage?.found && state.runIdeaPage.term === String(interestTerms[i] || '').trim().toLowerCase()) ? state.runIdeaPage : null,
            coveredSearchQueries,
            collectGuestE1: guestE1Queue,
            signal
          });
          funnel.pages_scrolled += Number(idRes.pages_fetched || 0);
          for (const p of (idRes.pins || [])) ingestCandidate(p);
        }
      }));
    }

    // Path 4: Authenticated Home Feed (OFF by default)
    if (surfacesCfg.home_feed?.enabled) {
      surfacesExecuted.push('home_feed');
      pathTasks.push(runPathGuard(async () => {
        if (signal?.aborted || discoveryHalted) return;
        const hfRes = await harvestHomeFeedSurface(router, {
          maxPages: surfacesCfg.home_feed.max_pages, pageSize: surfacesCfg.home_feed.page_size || 50,
          targetPins: surfacesCfg.home_feed.target_pins ?? 250, seedQuery: cleanSeeds[0] || 'home feed', signal
        });
        funnel.pages_scrolled += Number(hfRes.pages_fetched || 0);
        for (const p of (hfRes.pins || [])) ingestCandidate(p);
      }));
    }

    const settledPaths = await Promise.allSettled(pathTasks);
    const rejectedErrors = settledPaths.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (guestE1Queue.length > 0 && !state.cancelledTriggered && !signal?.aborted) {
      const e1Res = await resolveGuestE1CandidatesZeroCookie(guestE1Queue, {
        sql, router, maxAgeDays: settings.qualification?.max_age_days ?? 30, nowMs, signal
      });
      for (const resolvedPin of (e1Res.resolvedPins || [])) ingestCandidate(resolvedPin);
      if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') {
        surfaceDiagnostics.guest_e1_resolution = e1Res.stats;
      }
    }
    if (rejectedErrors.length > 0) {
      const rateErr = rejectedErrors.find((e) => isRateLimitError(e));
      if (rateErr) throw rateErr;
      const nonAbortErr = rejectedErrors.find((e) => !isAbortError(e, signal));
      if (nonAbortErr) throw nonAbortErr;
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
    }
  } catch (discErr) {
    if (isAbortError(discErr, signal)) {
      state.cancelledTriggered = true;
      state.stopReason = 'operator_cancelled';
    } else if (isRateLimitError(discErr) && candidateMap.size > 0) {
      state.salvageTriggered = true;
      state.stopReason = 'rate_limited_discovery';
      await reportProgress('pretriaging', `Pinterest rate limit hit after ${candidateMap.size} pins — salvaging harvested candidates via Pidgets…`, 32, { scrolled_pins: candidateMap.size, candidates_discovered: candidateMap.size }, { forceDbWrite: true });
    } else {
      throw discErr;
    }
  }
}

/**
 * Path 5: Related Pins Deep Scroll (`RelatedModulesResource/get`).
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
