/**
 * src/modules/creators/boards-pins-hydrate.mjs
 *
 * Layer 3 Stage-1 board pin harvester (`< 240 LOC`, leaf primitives in `./boards-pins-hydrate-core.mjs`):
 * - Zero-cookie `Pidgets` board pins + RSS `<pubDate>` + Board Sections `Pidgets` fan-out
 * - Treats isolated HTTP 403 on public-widget board/section endpoints as localized non-rate-limited
 *   skips without tripping the global `pidgets` circuit breaker, while preserving `www` 429/403 and
 *   `pidgets` 429 isolation.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { qualifyPin } from '../../domain/normalizers.mjs';
import {
  readHostBreakerSafe,
  tripBreakerSafe,
  isRateLimitOrForbidden,
  isPidgetsRateLimited,
  isPidgetsForbidden,
  hydrateAndPersistBoardPins,
  backfillNullRepinCreatorPins
} from './boards-pins-hydrate-core.mjs';

export {
  readHostBreakerSafe,
  tripBreakerSafe,
  isRateLimitOrForbidden,
  isPidgetsRateLimited,
  hydrateAndPersistBoardPins
};

/**
 * Stage 1 board pin harvester: Zero-cookie `Pidgets` board pins + RSS `<pubDate>` +
 * Board Sections `Pidgets` fan-out.
 *
 * Strictly scopes `runHttp` permits around leaf HTTP fetches only — never wraps
 * `hydrateAndPersistBoardPins` inside an outer `runHttp` callback (prevents
 * reentrant non-reentrant `Semaphore` deadlocks when sections >= semaphore limit).
 */
export async function syncBoardPidgetsAndSectionsStage(
  sql,
  {
    numericId,
    cleanUsername,
    board,
    boardId,
    resolvedBoardId,
    boardName,
    boardSlug,
    env = null,
    signal = null,
    rssState = null,
    runHttp = (fn) => fn(),
    fetchBoardPinsPidgetsFn,
    fetchBoardRssPubDatesFn,
    fetchBoardSectionsFn,
    fetchSectionPinsPidgetsFn,
    fetchPinsBatchFromPidgetsFn,
    upsertCompetitorPinsFn
  }
) {
  let totalFetched = 0;
  let allQualifiedCount = 0;
  let rateLimited = false;
  let rateLimitedHost = null;
  let stoppedReason = null;
  let truncatedByBudget = false;
  let rssDegraded = Boolean(rssState?.disabled);
  let pubDatesMap = new Map();
  let sectionsSkippedForbidden = 0;

  let shouldFetchRss = !rssDegraded;
  if (shouldFetchRss) {
    const wwwCb = await readHostBreakerSafe(env, 'www', 'syncBoardPidgetsAndSectionsStage');
    if (wwwCb?.active) {
      shouldFetchRss = false;
      rssDegraded = true;
      if (rssState) rssState.disabled = true;
    }
  }

  const [pidgetsRes, rssRes] = await Promise.all([
    runHttp(() => Promise.resolve(fetchBoardPinsPidgetsFn(cleanUsername, boardSlug, { signal }))).catch(() => ({ ok: false, pins: [] })),
    shouldFetchRss
      ? runHttp(() => Promise.resolve(fetchBoardRssPubDatesFn(cleanUsername, boardSlug, { signal }))).catch(() => ({ ok: false, pubDatesByPinId: new Map() }))
      : Promise.resolve({ ok: false, skipped: true, pubDatesByPinId: new Map() })
  ]);

  const rssRateLimited = shouldFetchRss && isRateLimitOrForbidden(rssRes?.status, rssRes?.error);
  const pidgetsRateLimited = isPidgetsRateLimited(pidgetsRes?.status, pidgetsRes?.error, pidgetsRes?.rate_limited);
  const pidgetsForbiddenSkipped = !pidgetsRateLimited && isPidgetsForbidden(pidgetsRes?.status, pidgetsRes?.error, pidgetsRes?.rate_limited);

  // Isolate www RSS 429/403: trip ONLY 'www' breaker, disable RSS for remainder of sweep,
  // keep pubDatesMap empty, and continue hydrating/persisting succeeded widgets Pidgets pins!
  if (rssRateLimited) {
    rssDegraded = true;
    if (rssState) rssState.disabled = true;
    const safeRssErr = redactSecrets(rssRes?.error || `HTTP ${rssRes?.status || 429} in board RSS`);
    await tripBreakerSafe(env, `HTTP ${rssRes?.status || '429/403'} in board RSS (@${cleanUsername}): ${safeRssErr}`, 900, 'www', 'syncBoardPidgetsAndSectionsStage');
  }

  if (pidgetsRateLimited) {
    const safePidErr = redactSecrets(pidgetsRes?.error || `HTTP ${pidgetsRes?.status || 429} in board Pidgets`);
    await tripBreakerSafe(env, `HTTP ${pidgetsRes?.status || 429} in board Pidgets (@${cleanUsername}): ${safePidErr}`, 900, 'pidgets', 'syncBoardPidgetsAndSectionsStage');
    return {
      earlyReturn: {
        ok: false, board_id: resolvedBoardId, board_name: boardName,
        pages_crawled: 0, total_fetched: totalFetched, crawled: totalFetched,
        qualified: allQualifiedCount, inserted: allQualifiedCount,
        error: safePidErr, status: pidgetsRes?.status || 429, rate_limited: true,
        rate_limited_host: 'pidgets',
        stopped_reason: 'rate_limited', truncated_by_budget: true, board_stats: null
      }
    };
  }
  if (!rssRateLimited && rssRes?.pubDatesByPinId instanceof Map) pubDatesMap = rssRes.pubDatesByPinId;

  const pidgetsPins = pidgetsForbiddenSkipped ? [] : (Array.isArray(pidgetsRes?.pins) ? pidgetsRes.pins : []);
  const enrichedPidgetsPins = pidgetsPins.map((p, idx) => {
    const pid = String(p?.pin_id || p?.id || '').trim();
    return {
      ...p,
      competitor_id: numericId,
      board_id: p.board_id || resolvedBoardId,
      board_name: boardName,
      created_at_pinterest: p.created_at_pinterest || pubDatesMap.get(pid) || null,
      rank_position: p.rank_position ?? (idx + 1)
    };
  });

  if (enrichedPidgetsPins.length > 0 && numericId) {
    const hydratedPidgetsPins = await hydrateAndPersistBoardPins(sql, numericId, enrichedPidgetsPins, {
      resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn
    });
    totalFetched += hydratedPidgetsPins.length;
    for (const p of hydratedPidgetsPins) {
      const qRes = qualifyPin(p);
      if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
    }
  }

  const sectionCount = Number(board?.section_count ?? board?.metadata?.section_count ?? 0);
  if (sectionCount > 0 && boardId && !boardId.startsWith('cb-') && !signal?.aborted) {
    const wwwCbSec = rssDegraded ? { active: true } : await readHostBreakerSafe(env, 'www', 'syncBoardPidgetsAndSectionsStage');
    if (!wwwCbSec?.active) {
      try {
        const secRes = await runHttp(() => fetchBoardSectionsFn(boardId, cleanUsername, boardSlug, { signal }));
        if (isRateLimitOrForbidden(secRes?.status, secRes?.error)) {
          rssDegraded = true;
          if (rssState) rssState.disabled = true;
          const safeErr = redactSecrets(secRes?.error || `HTTP ${secRes?.status || 429} in BoardSectionsResource`);
          await tripBreakerSafe(env, `HTTP ${secRes?.status || '429/403'} in BoardSectionsResource (@${cleanUsername}): ${safeErr}`, 900, 'www', 'syncBoardPidgetsAndSectionsStage');
        } else {
          const sections = Array.isArray(secRes?.sections) ? secRes.sections : [];
          await Promise.all(sections.map(async (sec) => {
            const secId = String(sec?.id || sec?.section_id || '').trim();
            if (!secId || signal?.aborted || rateLimited) return;
            const spRes = await runHttp(() => Promise.resolve(
              fetchSectionPinsPidgetsFn(secId, { signal })
            )).catch(() => ({ ok: false, pins: [] }));
            if (isPidgetsRateLimited(spRes?.status, spRes?.error, spRes?.rate_limited)) {
              const alreadyRateLimited = rateLimited;
              rateLimited = true;
              rateLimitedHost = 'pidgets';
              stoppedReason = 'rate_limited';
              truncatedByBudget = true;
              if (!alreadyRateLimited) {
                const safeSpErr = redactSecrets(spRes?.error || `HTTP ${spRes?.status || 429} in Section Pidgets`);
                await tripBreakerSafe(env, `HTTP ${spRes?.status || 429} in Section Pidgets (@${cleanUsername}): ${safeSpErr}`, 900, 'pidgets', 'syncBoardPidgetsAndSectionsStage');
              }
              return;
            }
            if (isPidgetsForbidden(spRes?.status, spRes?.error, spRes?.rate_limited)) {
              sectionsSkippedForbidden += 1;
              return;
            }
            const secPins = (Array.isArray(spRes?.pins) ? spRes.pins : []).map((p) => {
              const pid = String(p?.pin_id || p?.id || '').trim();
              return {
                ...p,
                competitor_id: numericId,
                board_id: p.board_id || resolvedBoardId,
                board_name: boardName,
                created_at_pinterest: p.created_at_pinterest || pubDatesMap.get(pid) || null
              };
            });
            if (secPins.length > 0 && numericId) {
              const hydratedSecPins = await hydrateAndPersistBoardPins(sql, numericId, secPins, {
                resolvedBoardId, cleanUsername, signal, runHttp, fetchPinsBatchFromPidgetsFn, upsertCompetitorPinsFn
              });
              totalFetched += hydratedSecPins.length;
              for (const p of hydratedSecPins) {
                const qRes = qualifyPin(p);
                if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
              }
            }
          }));
        }
      } catch (_) {}
    }
  }

  if (numericId && !rateLimited && !signal?.aborted) {
    await backfillNullRepinCreatorPins(sql, numericId, {
      boardId: resolvedBoardId,
      cleanUsername,
      signal,
      runHttp,
      fetchPinsBatchFromPidgetsFn,
      upsertCompetitorPinsFn
    });
  }

  return {
    earlyReturn: null,
    totalFetched,
    allQualifiedCount,
    rateLimited,
    rateLimitedHost,
    stoppedReason,
    truncatedByBudget,
    rssDegraded,
    pubDatesMap,
    pidgetsForbiddenSkipped,
    sectionsSkippedForbidden
  };
}
