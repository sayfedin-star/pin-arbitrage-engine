/**
 * src/modules/newborn/harvester-surfaces-helpers.mjs
 *
 * Internal Zone-A auth session lease burst runner & board discovery path helper
 * extracted from `harvester-surfaces.mjs`.
 */

import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { withWorkspaceAuthSessionLease } from '../workspaces/auth-session-guard.mjs';
import {
  harvestFreshBoardsSurface,
  harvestBoardFeedSurface,
  harvestBoardMoreIdeasSurface
} from './surface-search-boards.mjs';

const DENY_REASONS_DISABLE_ZONE_A = new Set(['cookie_unhealthy', 'cooldown_active', 'daily_budget_exhausted']);

export function createZoneABurstRunner({
  sql,
  router,
  wid,
  leaseMode = 'fleet',
  leaseOptions = {},
  cookieSource = '',
  signal = null,
  surfaceDiagnostics = {},
  isRateLimitError
}) {
  const zoneASem = new Semaphore(1);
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
    return zoneASem.run(async () => {
      if (!router.canUseAuthSession || zoneADisabledReason) {
        return burstFn(guestRouterView);
      }
      let burstResult;
      const leaseRes = await withWorkspaceAuthSessionLease(sql, wid, async (leaseCtx) => {
        const leasedRouter = {
          ...router,
          canUseAuthSession: router.canUseAuthSession,
          pidgetsBreaker: router?.pidgetsBreaker,
          discoveryBreaker: router?.discoveryBreaker,
          trendsBreaker: router?.trendsBreaker,
          apiBreaker: router?.apiBreaker,
          requestJson: async (url, reqOpts = {}) => {
            const res = await router.requestJson(url, reqOpts);
            if (Number(res?.status || 0) === 429 && !(router?._authState?.cooldownUntilMs > Date.now())) {
              await leaseCtx.reportCooldown({ status: 429, retryAfterSec: Number(res?.retryAfter) || 180, reason: 'newborn_zone_a_429' }).catch((cdErr) => { if (isFatalPgSqlError(cdErr)) throw cdErr; });
              zoneADisabledReason = 'cooldown_active';
            }
            return res;
          }
        };
        try {
          burstResult = await burstFn(leasedRouter);
          return { bursted: true };
        } catch (err) {
          if (isRateLimitError(err) || Number(err?.httpStatus ?? err?.status ?? 0) === 429) {
            await leaseCtx.reportCooldown({ status: 429, retryAfterSec: Number(err?.retryAfterSec || 180), reason: 'newborn_zone_a_429' }).catch((cdErr) => { if (isFatalPgSqlError(cdErr)) throw cdErr; });
            zoneADisabledReason = 'cooldown_active';
          }
          throw err;
        }
      }, {
        mode: leaseMode === 'interactive' ? 'interactive' : 'fleet',
        cookieSource: cookieSource || router?.cookieSource || `workspace:${wid}:pinterest_cookie_enc`,
        signal,
        ...(leaseOptions && typeof leaseOptions === 'object' ? leaseOptions : {}),
        onFallback: (deny) => deny
      });
      if (!leaseRes?.acquired) {
        if (DENY_REASONS_DISABLE_ZONE_A.has(leaseRes?.reason)) zoneADisabledReason = leaseRes.reason;
        if (surfaceDiagnostics && typeof surfaceDiagnostics === 'object') {
          surfaceDiagnostics.auth_lease_fallback = leaseRes?.reason || 'lease_busy';
          if (leaseRes?.auth_busy_degraded) surfaceDiagnostics.auth_busy_degraded = true;
        }
        return burstFn(guestRouterView);
      }
      return burstResult;
    });
  };

  return {
    runZoneABurst,
    isZoneADisabled: () => Boolean(zoneADisabledReason)
  };
}

export async function runBoardDiscoveryPath({
  router,
  settings,
  settingsOverrides,
  surfacesCfg,
  boardQueriesToRun,
  boardSlicesByQuery,
  cleanSeedBoards,
  nowMs,
  signal,
  funnel,
  freshBoardsDiscovered,
  surfacesExecuted,
  ingestPinsWithRoot,
  runZoneABurst,
  isZoneADisabled,
  isHalted
}) {
  const maxBoardsLimit = Math.max(1, Math.min(50, Number(surfacesCfg.fresh_boards?.max_boards_to_expand) || 10));
  const perQueryBoardCap = boardQueriesToRun.length > 1 ? Math.max(2, Math.ceil(maxBoardsLimit / boardQueriesToRun.length)) : maxBoardsLimit;
  if (surfacesCfg.fresh_boards?.enabled && boardQueriesToRun.length > 0) {
    surfacesExecuted.push('fresh_boards');
    const seenBoardIds = new Set();
    for (const q of boardQueriesToRun) {
      if (isHalted()) break;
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
  if (boardsToExpand.length === 0 || isHalted()) return;

  const boardSem = new Semaphore(5);
  const runBoardFeedBatch = async (feedOpts) => {
    surfacesExecuted.push('board_feed');
    await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
      if (isHalted()) return;
      const bfRes = await harvestBoardFeedSurface(router, board, { ...feedOpts, signal });
      funnel.boards_scanned++;
      funnel.pages_scrolled += Number(bfRes.pages_fetched || 0);
      ingestPinsWithRoot(bfRes.pins, board?.seed_query);
    })));
  };

  if (surfacesCfg.board_feed?.enabled === true) {
    await runBoardFeedBatch({
      maxPages: surfacesCfg.board_feed.max_pages,
      pageSize: surfacesCfg.board_feed.page_size || 250,
      targetPins: surfacesCfg.board_feed.target_pins_per_board ?? null
    });
  }

  if (surfacesCfg.board_more_ideas?.enabled && !isHalted()) {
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
        const moreIdeasMaxPages = Math.max(1, Math.min(80, Math.ceil(moreIdeasTargetPins / 25)));
        let authSkippedMoreIdeas = false;
        await Promise.all(boardsToExpand.map((board) => boardSem.run(async () => {
          if (authSkippedMoreIdeas || isHalted()) return;
          const bmiRes = await harvestBoardMoreIdeasSurface(activeRouter, board, {
            maxPages: moreIdeasMaxPages, pageSize: moreIdeasPageSize, targetPins: moreIdeasTargetPins, signal
          });
          if (!surfacesCfg.board_feed?.enabled) funnel.boards_scanned++;
          funnel.pages_scrolled += Number(bmiRes.pages_fetched || 0);
          ingestPinsWithRoot(bmiRes.pins, board?.seed_query);
          if (bmiRes.skipped_auth_only) authSkippedMoreIdeas = true;
        })));
      });
    }
    if (fellBackToGuest && !surfacesCfg.board_feed?.enabled && !isHalted()) {
      await runBoardFeedBatch({
        maxPages: Math.max(1, Math.min(20, Math.ceil(moreIdeasTargetPins / 100) + 1)),
        pageSize: 250,
        targetPins: moreIdeasTargetPins
      });
    }
  }
}
