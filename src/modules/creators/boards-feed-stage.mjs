/**
 * src/modules/creators/boards-feed-stage.mjs
 *
 * Extracted Stage-2 zero-cookie `BoardFeedResource` pagination helper
 * for `boards-pins-sync.mjs` (`< 120 LOC`, 0 SCCs).
 */

import { sleep, randomJitterMs } from '../../core/pinterest/index.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { qualifyPin } from '../../domain/normalizers.mjs';
import { upsertCompetitorPins } from './creator-ingest.mjs';
import { hydrateAndPersistBoardPins } from './boards-pins-hydrate.mjs';
import { isRateLimitOrForbidden, readHostBreakerSafe, tripBreakerSafe } from './boards-rate-limit-helpers.mjs';

export async function syncBoardFeedFallbackStage(sql, {
  numericId, cleanUsername, boardId, resolvedBoardId, boardName, boardUrl,
  mode, maxPages, env, deadlineMs, signal, rssDegraded, sharedRssState, pubDatesMap,
  totalFetched, allQualifiedCount, pagesCrawled,
  runHttp, fetchBoardFeedFn, fetchPinsBatchFromPidgetsFn
}) {
  const pageLimit = Math.max(0, Math.min(Number(maxPages) || 0, 200));
  if (pageLimit <= 0 || !boardId) {
    return {
      earlyReturn: null, totalFetched, allQualifiedCount, pagesCrawled,
      rateLimited: false, rateLimitedHost: null, circuitBreakerHost: null,
      stoppedReason: null, truncatedByBudget: false
    };
  }

  let currentBookmark = null;
  let lastSeenBookmark = null;
  let boardFeedOffset = 0;
  let consecutiveEmptyPages = 0;
  let stoppedReason = null;
  let truncatedByBudget = false;
  let circuitBreakerHost = null;

  for (let page = 1; page <= pageLimit; page++) {
    if (signal?.aborted) { stoppedReason = 'aborted'; truncatedByBudget = true; break; }
    if (deadlineMs > 0 && Date.now() >= deadlineMs) { stoppedReason = 'max_duration'; truncatedByBudget = true; break; }
    const cbState = await readHostBreakerSafe(env, 'www', 'syncCompetitorBoardPins');
    if (cbState?.active) {
      stoppedReason = 'circuit_breaker_open';
      circuitBreakerHost = 'www';
      truncatedByBudget = true;
      const msg = redactSecrets(`Circuit breaker open (${cbState.remaining_seconds || 60}s remaining): ${cbState.reason || 'rate limit'}`);
      if (page === 1 && totalFetched === 0) {
        return {
          earlyReturn: {
            ok: false, error: msg, stopped_reason: stoppedReason, circuit_breaker_host: 'www',
            truncated_by_budget: true, circuit_breaker_open: true, board_stats: null, ...(rssDegraded ? { rss_degraded: true } : {})
          }
        };
      }
      break;
    }

    pagesCrawled++;
    const res = await runHttp(() => fetchBoardFeedFn(boardId, boardUrl, currentBookmark, ''));
    if (!res.ok) {
      const safeErr = redactSecrets(res.error || `BoardFeedResource error ${res.status}`);
      if (isRateLimitOrForbidden(res.status, res.error)) {
        sharedRssState.disabled = true;
        await tripBreakerSafe(env, `HTTP ${res.status || '429/403'} in BoardFeedResource (@${cleanUsername}): ${safeErr}`, 900, 'www', 'syncCompetitorBoardPins');
        return {
          earlyReturn: {
            ok: totalFetched > 0, board_id: resolvedBoardId, board_name: boardName,
            pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
            qualified: allQualifiedCount, inserted: allQualifiedCount,
            error: safeErr, status: res.status || 429, rate_limited: true,
            rate_limited_host: 'www', stopped_reason: 'rate_limited', truncated_by_budget: true
          }
        };
      }
      if (page === 1 && totalFetched === 0) return { earlyReturn: { ok: false, error: safeErr, status: res.status } };
      stoppedReason = 'feed_error';
      truncatedByBudget = true;
      break;
    }

    const pins = (res.pins || []).map((p, idx) => {
      const pid = String(p?.pin_id || p?.id || '').trim();
      return {
        ...p,
        competitor_id: numericId,
        board_id: p.board_id || resolvedBoardId,
        board_name: boardName,
        created_at_pinterest: p.created_at_pinterest || pubDatesMap.get(pid) || null,
        rank_position: p.rank_position ?? (boardFeedOffset + idx + 1)
      };
    });
    boardFeedOffset += pins.length;
    totalFetched += pins.length;
    if (pins.length === 0) consecutiveEmptyPages++;
    else consecutiveEmptyPages = 0;

    if (pins.length > 0 && numericId) {
      const hydratedFeedPins = await hydrateAndPersistBoardPins(sql, numericId, pins, {
        resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn: upsertCompetitorPins
      });
      if (mode !== 'discovery') {
        for (const p of hydratedFeedPins) {
          const qRes = qualifyPin(p);
          if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
        }
      }
    }

    currentBookmark = res.nextBookmark;
    if (consecutiveEmptyPages >= 2 || !currentBookmark || currentBookmark === '-end-' || currentBookmark === lastSeenBookmark) break;
    lastSeenBookmark = currentBookmark;

    if (page < pageLimit) {
      if (signal?.aborted) { stoppedReason = 'aborted'; truncatedByBudget = true; break; }
      if (deadlineMs > 0 && Date.now() >= deadlineMs) { stoppedReason = 'max_duration'; truncatedByBudget = true; break; }
      await sleep(mode === 'discovery' ? randomJitterMs(200, 400) : randomJitterMs(800, 1400));
    }
  }

  return {
    earlyReturn: null, totalFetched, allQualifiedCount, pagesCrawled,
    rateLimited: false, rateLimitedHost: null, circuitBreakerHost,
    stoppedReason, truncatedByBudget
  };
}
