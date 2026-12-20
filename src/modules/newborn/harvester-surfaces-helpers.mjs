/**
 * src/modules/newborn/harvester-surfaces-helpers.mjs
 *
 * Internal Zone-A auth session lease burst runner & board discovery path helper
 * extracted from `harvester-surfaces.mjs`.
 */

import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { runWorkspaceAuthSession } from '../workspaces/auth-session-guard.mjs';
import {
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface
} from './surface-search-boards.mjs';

const DENY_REASONS_DISABLE_ZONE_A = new Set(['cookie_unhealthy', 'cooldown_active']);

export function createZoneABurstRunner({
  sql,
  router,
  wid,
  cookieSource = '',
  surfaceDiagnostics = {},
  isRateLimitError
}) {
  let zoneADisabledReason = null;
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

  const runZoneABurst = async (burstFn) => {
    if (!router?.canUseAuthSession || zoneADisabledReason || typeof sql !== 'function' || !wid) {
      return burstFn(router?.canUseAuthSession && !zoneADisabledReason ? router : guestRouterView);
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
            if (router?._authState?.cooldownUntilMs > Date.now()) {
              zoneADisabledReason = 'cooldown_active';
            }
          } else if (res?.usedAuthCookie === true) {
            const status = Number(res?.status || 0);
            if (status === 429) {
              const cd = await sessionCtx.reportCooldown({ status: 429, retryAfterSec: Number(res?.retryAfter) || 90, retryAfter: res?.retryAfter, reason: 'newborn_zone_a_429' }).catch((cdErr) => { if (isFatalPgSqlError(cdErr)) throw cdErr; });
              if (cd?.triggered) zoneADisabledReason = 'cooldown_active';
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
          const cd = await sessionCtx.reportCooldown({ status: 429, retryAfterSec: Number(err?.retryAfterSec || 90), retryAfter: err?.retryAfter, reason: 'newborn_zone_a_429' }).catch((cdErr) => { if (isFatalPgSqlError(cdErr)) throw cdErr; });
          if (cd?.triggered) zoneADisabledReason = 'cooldown_active';
        }
        throw err;
      } finally {
        if (!routerOwnsAuthHooks) await router?.flushTelemetry?.();
      }
    }, {
      cookieSource: cookieSource || router?.cookieSource || `workspace:${wid}:pinterest_cookie_enc`,
      authHooks: routerOwnsAuthHooks ? router._authHooks : null,
      authState: router?._authState || null
    });
    if (sessionRes?.blocked) {
      if (DENY_REASONS_DISABLE_ZONE_A.has(sessionRes.reason)) zoneADisabledReason = sessionRes.reason;
      if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') {
        surfaceDiagnostics.auth_guard_fallback = sessionRes.reason || 'auth_blocked';
      }
      return burstFn(guestRouterView);
    }
    return burstResult;
  };

  return {
    runZoneABurst,
    isZoneADisabled: () => Boolean(zoneADisabledReason)
  };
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
  router,
  settings,
  settingsOverrides,
  surfacesCfg,
  boardQueriesToRun,
  boardSlicesByQuery,
  cleanSeedBoards,
  shardSeenBoardIds = new Map(),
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
  isHalted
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
  const runBoardFeedBatch = async (feedOpts) => {
    surfacesExecuted.push('board_feed');
    await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
      if (halted()) return;
      const bfRes = await harvestBoardFeedSurface(router, board, { ...feedOpts, signal, deadlineMs, wallClockNow });
      funnel.boards_scanned++;
      funnel.pages_scrolled += Number(bfRes.pages_fetched || 0);
      const { arg } = stampBoardPinAttributions(bfRes.pins, board);
      ingestPinsWithRoot(bfRes.pins, arg);
    })));
  };

  if (surfacesCfg.board_feed?.enabled === true) {
    await runBoardFeedBatch({
      maxPages: surfacesCfg.board_feed.max_pages,
      pageSize: surfacesCfg.board_feed.page_size || 250,
      targetPins: surfacesCfg.board_feed.target_pins_per_board ?? null
    });
  }

  if (surfacesCfg.board_more_ideas?.enabled && !halted()) {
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
        await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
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
      await runBoardFeedBatch({
        maxPages: Math.max(1, Math.min(20, Math.ceil(moreIdeasTargetPins / 100) + 1)),
        pageSize: 250,
        targetPins: moreIdeasTargetPins
      });
    }
  }
}
