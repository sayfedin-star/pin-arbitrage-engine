/**
 * src/modules/newborn/harvester-surfaces-helpers.mjs
 *
 * Internal Zone-A multi-cookie burst runner (non-permanent cooldown handling + pool failover),
 * Stage-0 pivot Ideas execution, and deadlock-free cross-shard board claim + discovery path
 * helpers extracted from `harvester-surfaces.mjs` (`<= 380 NL`).
 */

import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { runWorkspaceAuthSession } from '../workspaces/auth-session-guard.mjs';
import {
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface
} from './surface-search-boards.mjs';
import { harvestIdeasLikeThisQuery } from './surface-ideas-smart.mjs';
import {
  claimBoardsBatch,
  resolveCanonicalBoardWorkKey
} from './work-items-repo.mjs';
import { runIsolatedWorkItem } from './work-item-isolation.mjs';

export function createZoneABurstRunner({ sql, router, wid, cookieSource = '', signal = null, surfaceDiagnostics = {}, isRateLimitError }) {
  let zoneAPermanentlyDisabledReason = null;
  let zoneACooldownUntilMs = 0;

  const guestRouterView = {
    ...router,
    canUseAuthSession: false,
    effectiveMode: 'guest_fallback_lease',
    pidgetsBreaker: router?.pidgetsBreaker,
    discoveryBreaker: router?.discoveryBreaker,
    trendsBreaker: router?.trendsBreaker,
    apiBreaker: router?.apiBreaker,
    requestJson: (url, reqOpts = {}) => router.requestJson(url, { ...reqOpts, zone: 'ZERO_COOKIE' })
  };

  const getSingleCookieCooldownMs = () => Math.max(zoneACooldownUntilMs, Number(router?._authState?.cooldownUntilMs || 0));
  const recordCooldownMs = (cd) => {
    if (!cd?.triggered) return;
    const untilMs = cd.cooldownUntil ? Date.parse(cd.cooldownUntil) : (Date.now() + (cd.retryAfterSec || 90) * 1000);
    if (Number.isFinite(untilMs)) zoneACooldownUntilMs = Math.max(zoneACooldownUntilMs, untilMs);
  };
  const isZoneADisabled = () => {
    if (zoneAPermanentlyDisabledReason) return true;
    if (router?.poolSession && router.poolSession.size > 0) return !router.canUseAuthSession;
    return !router?.canUseAuthSession || getSingleCookieCooldownMs() > Date.now();
  };

  const runZoneABurst = async (burstFn) => {
    if (!router?.canUseAuthSession || zoneAPermanentlyDisabledReason || typeof sql !== 'function' || !wid) {
      return burstFn(router?.canUseAuthSession && !zoneAPermanentlyDisabledReason ? router : guestRouterView);
    }

    if (router?.poolSession && router.poolSession.size > 0) {
      let sel = await router.poolSession.selectActiveCookie({ allowSleepWhenAllCooling: false, signal });
      if (!sel.ok && sel.allCooling) sel = await router.poolSession.selectActiveCookie({ allowSleepWhenAllCooling: true, signal });
      if (!sel.ok) {
        if (sel.degradedToGuest) zoneAPermanentlyDisabledReason = sel.reason || 'cookie_unhealthy';
        if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') surfaceDiagnostics.auth_guard_fallback = sel.reason || 'auth_blocked';
        return burstFn(guestRouterView);
      }
      return await burstFn(router);
    }

    if (getSingleCookieCooldownMs() > Date.now()) {
      if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') surfaceDiagnostics.auth_guard_fallback = 'cooldown_active';
      return burstFn(guestRouterView);
    }

    let burstResult;
    const routerOwnsAuthHooks = Boolean(router?._authHooks && typeof router._authHooks.onAuthCooldown === 'function');
    const sessionRes = await runWorkspaceAuthSession(sql, wid, async (sessionCtx) => {
      const guardedRouter = {
        ...router,
        canUseAuthSession: router.canUseAuthSession,
        pidgetsBreaker: router?.pidgetsBreaker,
        discoveryBreaker: router?.discoveryBreaker,
        trendsBreaker: router?.trendsBreaker,
        apiBreaker: router?.apiBreaker,
        requestJson: async (url, reqOpts = {}) => {
          const res = await router.requestJson(url, reqOpts);
          if (routerOwnsAuthHooks) {
            const cdMs = Number(router?._authState?.cooldownUntilMs || 0);
            if (cdMs > Date.now()) zoneACooldownUntilMs = Math.max(zoneACooldownUntilMs, cdMs);
          } else if (res?.usedAuthCookie === true) {
            const status = Number(res?.status || 0);
            if (status === 429) {
              const cd = await sessionCtx.reportCooldown({ status: 429, retryAfterSec: Number(res?.retryAfter) || 90, retryAfter: res?.retryAfter, reason: 'newborn_zone_a_429' })
                .catch((cdErr) => { if (isFatalPgSqlError(cdErr)) throw cdErr; });
              recordCooldownMs(cd);
            } else if (res?.ok && status >= 200 && status < 300) {
              await sessionCtx.authHooks?.onAuthSuccess?.({ status, url });
            }
          }
          return res;
        }
      };
      try {
        burstResult = await burstFn(guardedRouter);
        return { bursted: true };
      } catch (err) {
        if ((isRateLimitError(err) || Number(err?.httpStatus ?? err?.status ?? 0) === 429) && !err?._authCooldownRecorded) {
          if (err && typeof err === 'object') err._authCooldownRecorded = true;
          const cd = await sessionCtx.reportCooldown({ status: 429, retryAfterSec: Number(err?.retryAfterSec || 90), retryAfter: err?.retryAfter, reason: 'newborn_zone_a_429' })
            .catch((cdErr) => { if (isFatalPgSqlError(cdErr)) throw cdErr; });
          recordCooldownMs(cd);
        }
        throw err;
      } finally {
        if (!routerOwnsAuthHooks) await router?.flushTelemetry?.();
      }
    }, {
      cookieId: router?.cookieId ?? null,
      cookieSource: cookieSource || router?.cookieSource || '',
      authHooks: routerOwnsAuthHooks ? router._authHooks : null,
      authState: router?._authState || null
    });

    if (sessionRes?.blocked) {
      if (sessionRes.reason === 'cookie_unhealthy') zoneAPermanentlyDisabledReason = 'cookie_unhealthy';
      else if (sessionRes.reason === 'cooldown_active') {
        const untilMs = sessionRes.cooldownUntil ? Date.parse(sessionRes.cooldownUntil) : (Date.now() + 60_000);
        if (Number.isFinite(untilMs)) zoneACooldownUntilMs = Math.max(zoneACooldownUntilMs, untilMs);
      }
      if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') surfaceDiagnostics.auth_guard_fallback = sessionRes.reason || 'auth_blocked';
      return burstFn(guestRouterView);
    }
    return burstResult;
  };

  return { runZoneABurst, isZoneADisabled };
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
        const subRes = await runZoneABurst((activeRouter) => harvestIdeasLikeThisQuery(activeRouter, pivotQuery, {
          sourceUrl: piv?.source_url || '/ideas/',
          maxPages: Math.max(1, Math.min(40, Math.ceil(targetPins / 25) + 2)),
          targetPins,
          pinsMap: localPins,
          guestE1Items: localE1,
          signal: effectiveSignal
        }));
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

function resolveBoardIdentity(board) {
  const bid = String(board?.board_id || board?.id || '').trim();
  const pathKey = String(board?.clean_path || board?.url || '').trim().toLowerCase().replace(/\/+$/, '');
  return { bid, pathKey: pathKey ? `path:${pathKey}` : '' };
}

function collectBoardRootQueries(board, extraRoot = null) {
  return Array.from(new Set([
    ...(Array.isArray(board?.matched_seed_queries) ? board.matched_seed_queries : []),
    ...(board?.seed_query ? [board.seed_query] : []),
    ...(extraRoot ? [extraRoot] : [])
  ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
}

function stampBoardPinAttributions(pins, board) {
  const roots = collectBoardRootQueries(board);
  if (roots.length === 0) return { roots, arg: board?.seed_query || null };
  for (const p of (pins || [])) {
    if (!p || typeof p !== 'object') continue;
    if (!p.root_seed_query) p.root_seed_query = roots[0];
    p.matched_queries = Array.from(new Set([
      ...(Array.isArray(p.matched_queries) ? p.matched_queries : []),
      ...(p.seed_query ? [p.seed_query] : []),
      ...roots
    ].map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)));
  }
  return { roots, arg: roots.length > 1 ? roots : roots[0] };
}

export async function runBoardDiscoveryPath({
  sql = null,
  wid = null,
  runRowId = null,
  numericShardIndex = 0,
  router,
  settings,
  settingsOverrides,
  surfacesCfg,
  boardQueriesToRun,
  boardSlicesByQuery,
  cleanSeedBoards,
  shardSeenBoardIds = new Map(),
  surfaceDiagnostics = {},
  nowMs,
  signal,
  deadlineMs = null,
  wallClockNow = Date.now,
  funnel,
  freshBoardsDiscovered,
  surfacesExecuted,
  ingestPinsWithRoot,
  runZoneABurst,
  isZoneADisabled,
  isHalted,
  workItemTracker = null,
  isBudgetAbortError = null
}) {
  const isDeadlineReached = () => {
    const limit = Number(deadlineMs);
    return Number.isFinite(limit) && limit > 0 && wallClockNow() >= limit;
  };
  const halted = () => Boolean(isHalted?.() || isDeadlineReached());
  const rawMaxBoards = Number(surfacesCfg.fresh_boards?.max_boards_per_keyword);
  const maxBoardsPerKeyword = Number.isFinite(rawMaxBoards) && rawMaxBoards > 0
    ? Math.max(1, Math.min(50, Math.round(rawMaxBoards)))
    : 5;

  const seenPathKeys = new Map();
  const registerShardBoard = (board, rootQuery = null) => {
    if (!board || typeof board !== 'object') return null;
    const roots = collectBoardRootQueries(board, rootQuery);
    const { bid, pathKey } = resolveBoardIdentity(board);
    const existing = (bid && shardSeenBoardIds.get(bid))
      || (pathKey && (seenPathKeys.get(pathKey) || shardSeenBoardIds.get(pathKey)))
      || null;
    if (existing) {
      const mergedRoots = collectBoardRootQueries(existing);
      for (const r of roots) {
        if (!mergedRoots.includes(r)) mergedRoots.push(r);
      }
      existing.matched_seed_queries = mergedRoots;
      if (!existing.seed_query && mergedRoots[0]) existing.seed_query = mergedRoots[0];
      if (bid && !existing.board_id) existing.board_id = bid;
      if (bid && !shardSeenBoardIds.has(bid)) shardSeenBoardIds.set(bid, existing);
      if (pathKey && !seenPathKeys.has(pathKey)) seenPathKeys.set(pathKey, existing);
      return existing;
    }
    const entry = {
      ...board,
      seed_query: board.seed_query || roots[0] || null,
      matched_seed_queries: roots
    };
    if (bid) shardSeenBoardIds.set(bid, entry);
    else if (pathKey) shardSeenBoardIds.set(pathKey, entry);
    if (pathKey) seenPathKeys.set(pathKey, entry);
    freshBoardsDiscovered.push(entry);
    return entry;
  };

  for (const sb of (cleanSeedBoards || [])) {
    registerShardBoard(sb, sb?.seed_query || null);
  }

  if (surfacesCfg.fresh_boards?.enabled && boardQueriesToRun.length > 0) {
    surfacesExecuted.push('fresh_boards');
    for (const q of boardQueriesToRun) {
      if (halted()) break;
      await runIsolatedWorkItem({
        itemKind: 'keyword', itemKey: q, surface: 'fresh_boards',
        tracker: workItemTracker, signal, isBudgetAbortError,
        fn: async () => {
          const bRes = await harvestFreshBoardsSurface(router, q, {
            maxPages: surfacesCfg.fresh_boards.max_pages, maxBoards: maxBoardsPerKeyword,
            maxBoardAgeDays: settings.discovery.max_board_age_days, nowMs, signal, deadlineMs, wallClockNow
          });
          const qSliceCfg = boardSlicesByQuery?.[q] || null;
          const qBoardsRaw = (Array.isArray(bRes.boards) ? bRes.boards : []).slice(0, maxBoardsPerKeyword);
          const qBoardsFiltered = (qSliceCfg && qSliceCfg.total > 1 && Array.isArray(qSliceCfg.indices) && qSliceCfg.indices.length > 0)
            ? qBoardsRaw.filter((_, idx) => qSliceCfg.indices.includes(idx % qSliceCfg.total))
            : qBoardsRaw;
          for (const b of qBoardsFiltered) {
            registerShardBoard(b, q);
          }
        }
      });
    }
  }

  const allBoardsToExpand = freshBoardsDiscovered;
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
  if (boardsToExpand.length === 0 || halted()) return;

  const boardSem = new Semaphore(5);
  const runBoardFeedBatch = async (targetBoards, feedOpts) => {
    if (!Array.isArray(targetBoards) || targetBoards.length === 0) return;
    surfacesExecuted.push('board_feed');
    await Promise.all(targetBoards.map((board) => boardSem.run(async () => {
      if (halted()) return;
      const bfRes = await harvestBoardFeedSurface(router, board, { ...feedOpts, signal, deadlineMs, wallClockNow });
      funnel.boards_scanned++;
      funnel.pages_scrolled += Number(bfRes.pages_fetched || 0);
      const { arg } = stampBoardPinAttributions(bfRes.pins, board);
      ingestPinsWithRoot(bfRes.pins, arg);
    })));
  };

  if (surfacesCfg.board_feed?.enabled === true) {
    await runBoardFeedBatch(boardsToExpand, {
      maxPages: surfacesCfg.board_feed.max_pages,
      pageSize: surfacesCfg.board_feed.page_size || 250,
      targetPins: surfacesCfg.board_feed.target_pins_per_board ?? null
    });
  }

  if (surfacesCfg.board_more_ideas?.enabled && !halted()) {
    let moreIdeasBoards = boardsToExpand;
    if (typeof sql === 'function' && runRowId > 0 && wid > 0) {
      const claimRes = await claimBoardsBatch(sql, {
        runId: runRowId,
        workspaceId: wid,
        shardIndex: numericShardIndex,
        boards: boardsToExpand
      });
      if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') {
        surfaceDiagnostics.boards_claimed = (Number(surfaceDiagnostics.boards_claimed) || 0) + claimRes.claimedCount;
        surfaceDiagnostics.boards_dedup_skipped = (Number(surfaceDiagnostics.boards_dedup_skipped) || 0) + claimRes.skippedDuplicateCount;
      }
      moreIdeasBoards = boardsToExpand.filter((b) => claimRes.claimedKeys.has(resolveCanonicalBoardWorkKey(b)));
    }
    if (moreIdeasBoards.length === 0 || halted()) return;

    const moreIdeasTargetPins = Number(surfacesCfg.board_more_ideas.target_pins_per_board ?? surfacesCfg.fresh_boards?.target_pins_per_board ?? 100) || 100;
    let fellBackToGuest = !router.canUseAuthSession || isZoneADisabled();
    if (!fellBackToGuest) {
      await runZoneABurst(async (activeRouter) => {
        if (!activeRouter.canUseAuthSession) {
          fellBackToGuest = true;
          return;
        }
        surfacesExecuted.push('board_more_ideas');
        const moreIdeasPageSize = Math.max(10, Math.min(50, Number(surfacesCfg.board_more_ideas.page_size) || 25));
        const moreIdeasMaxPages = Math.max(1, Math.min(40, Math.ceil(moreIdeasTargetPins / 25) + 2));
        let authSkippedMoreIdeas = false;
        await Promise.all(moreIdeasBoards.map((board) => boardSem.run(async () => {
          if (authSkippedMoreIdeas || halted()) return;
          const bmiRes = await harvestBoardMoreIdeasSurface(activeRouter, board, {
            maxPages: moreIdeasMaxPages, pageSize: moreIdeasPageSize, targetPins: moreIdeasTargetPins, signal, deadlineMs, wallClockNow
          });
          if (!surfacesCfg.board_feed?.enabled) funnel.boards_scanned++;
          funnel.pages_scrolled += Number(bmiRes.pages_fetched || 0);
          const { arg } = stampBoardPinAttributions(bmiRes.pins, board);
          ingestPinsWithRoot(bmiRes.pins, arg);
          if (bmiRes.skipped_auth_only) authSkippedMoreIdeas = true;
        })));
      });
    }
    if (fellBackToGuest && !surfacesCfg.board_feed?.enabled && !halted()) {
      await runBoardFeedBatch(moreIdeasBoards, {
        maxPages: Math.max(1, Math.min(20, Math.ceil(moreIdeasTargetPins / 100) + 1)),
        pageSize: 250,
        targetPins: moreIdeasTargetPins
      });
    }
  }
}
