/**
 * src/modules/creators/boards-pins-sync.mjs
 *
 * Layer 3 helper for zero-cookie board pin harvesting (`Pidgets` + RSS `<pubDate>` +
 * Sections `Pidgets` + optional `BoardFeedResource`) under bounded `new Semaphore(8)`.
 */

import { Semaphore } from '../../utils.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import {
  fetchBoardFeedResource,
  fetchBoardPinsPidgets,
  fetchBoardRssPubDates,
  fetchBoardSectionsResource,
  fetchPinsBatchFromPidgets,
  fetchSectionPinsPidgets,
  sleep,
  randomJitterMs
} from '../../core/pinterest/index.mjs';
import {
  redactSecrets,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker
} from '../../http/security-and-response.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, qualifyPin } from '../../domain/normalizers.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { upsertCompetitorPins } from './creator-ingest.mjs';
import {
  generateSyntheticBoardId,
  extractBoardSlug,
  recomputeBoardTotalsAndGains
} from './boards-read-and-detail.mjs';
import {
  isRateLimitOrForbidden,
  hydrateAndPersistBoardPins,
  syncBoardPidgetsAndSectionsStage
} from './boards-pins-hydrate.mjs';

async function readBreakerSafe(env, label) {
  try {
    return await checkPinterestCircuitBreaker(env, 'www');
  } catch (err) {
    console.warn(`[${label}] Circuit breaker read warning:`, redactSecrets(err?.message || String(err)));
    return null;
  }
}

async function tripBreakerSafe(env, reason, ttlSec, host, label) {
  try {
    await tripPinterestCircuitBreaker(env, reason, ttlSec, host);
  } catch (err) {
    console.warn(`[${label}] Circuit breaker trip warning:`, redactSecrets(err?.message || String(err)));
  }
}

/**
 * Harvest pins from a single board using zero-cookie `Pidgets` board pins + RSS `<pubDate>` +
 * optional section `Pidgets` + optional `BoardFeedResource` pagination, then atomically recomputes
 * per-board totals and gains on `competitor_boards`.
 */
export async function syncCompetitorBoardPins(
  sql,
  competitorId,
  username,
  board,
  {
    mode = 'daily',
    maxPages = 50,
    env = null,
    deadlineMs = 0,
    signal = null,
    usePidgets = true,
    useBoardFeed = true,
    httpSem = null,
    fetchBoardFeedFn = fetchBoardFeedResource,
    fetchBoardPinsPidgetsFn = fetchBoardPinsPidgets,
    fetchBoardRssPubDatesFn = fetchBoardRssPubDates,
    fetchBoardSectionsFn = fetchBoardSectionsResource,
    fetchSectionPinsPidgetsFn = fetchSectionPinsPidgets,
    fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets
  } = {}
) {
  const sharedHttpSem = httpSem || new Semaphore(8);
  const runHttp = (fn) => sharedHttpSem.run(fn);
  let cleanUsername = normalizePinterestUsername(username);
  const rawCompIdStr = String(competitorId ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompIdStr) ? parseInt(rawCompIdStr, 10) : NaN;

  if (cleanUsername) {
    const profRows = await sql`SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
    const c = Array.isArray(profRows) ? profRows[0] : null;
    if (c?.id) { numericId = c.id; cleanUsername = c.username; }
  } else if (!cleanUsername && !isNaN(numericId)) {
    const profRows = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
    const c = Array.isArray(profRows) ? profRows[0] : null;
    if (c?.username) cleanUsername = c.username;
  }

  if (!cleanUsername) throw new Error('Username is required to sync board pins');

  const boardId = String(board?.board_id || board?.id || '').trim();
  const boardName = decodeHtmlEntities(String(board?.name || 'Untitled Board')).trim();
  const boardSlug = extractBoardSlug(board?.url || '', boardName);
  const resolvedBoardId = boardId || generateSyntheticBoardId(numericId || 0, boardName);
  let boardUrl = String(board?.url || '').trim();
  if (!boardUrl) {
    boardUrl = `/${cleanUsername}/${encodeURIComponent(boardSlug || boardName.toLowerCase().replace(/\s+/g, '-'))}/`;
  }

  let totalFetched = 0;
  let allQualifiedCount = 0;
  let pagesCrawled = 0;
  let stoppedReason = null;
  let truncatedByBudget = false;
  let rateLimited = false;
  let rateLimitedHost = null;
  let pubDatesMap = new Map();

  // Stage 1: Zero-cookie Pidgets board pins + RSS <pubDate> + Sections (leaf-scoped runHttp permits)
  if (usePidgets && boardSlug && !signal?.aborted) {
    const stage1 = await syncBoardPidgetsAndSectionsStage(sql, {
      numericId,
      cleanUsername,
      board,
      boardId,
      resolvedBoardId,
      boardName,
      boardSlug,
      env,
      signal,
      runHttp,
      fetchBoardPinsPidgetsFn,
      fetchBoardRssPubDatesFn,
      fetchBoardSectionsFn,
      fetchSectionPinsPidgetsFn,
      fetchPinsBatchFromPidgetsFn,
      upsertCompetitorPinsFn: upsertCompetitorPins
    });
    if (stage1?.earlyReturn) return stage1.earlyReturn;
    totalFetched += stage1.totalFetched;
    allQualifiedCount += stage1.allQualifiedCount;
    rateLimited = stage1.rateLimited;
    rateLimitedHost = stage1.rateLimitedHost || null;
    stoppedReason = stage1.stoppedReason;
    truncatedByBudget = stage1.truncatedByBudget;
    pubDatesMap = stage1.pubDatesMap;
  }

  // Stage 2: Zero-cookie BoardFeedResource pagination
  const pageLimit = Math.max(0, Math.min(Number(maxPages) || 0, 200));
  if (useBoardFeed && !rateLimited && pageLimit > 0 && boardId) {
    let currentBookmark = null;
    let lastSeenBookmark = null;
    for (let page = 1; page <= pageLimit; page++) {
      if (signal?.aborted) { stoppedReason = 'aborted'; truncatedByBudget = true; break; }
      if (deadlineMs > 0 && Date.now() >= deadlineMs) { stoppedReason = 'max_duration'; truncatedByBudget = true; break; }
      const cbState = await readBreakerSafe(env, 'syncCompetitorBoardPins');
      if (cbState?.active) {
        stoppedReason = 'circuit_breaker_open';
        truncatedByBudget = true;
        const msg = redactSecrets(`Circuit breaker open (${cbState.remaining_seconds || 60}s remaining): ${cbState.reason || 'rate limit'}`);
        if (page === 1 && totalFetched === 0) {
          return { ok: false, error: msg, stopped_reason: stoppedReason, truncated_by_budget: true, circuit_breaker_open: true };
        }
        break;
      }

      pagesCrawled++;
      const res = await runHttp(() => fetchBoardFeedFn(boardId, boardUrl, currentBookmark, ''));
      if (!res.ok) {
        const safeErr = redactSecrets(res.error || `BoardFeedResource error ${res.status}`);
        if (isRateLimitOrForbidden(res.status, res.error)) {
          rateLimited = true;
          rateLimitedHost = 'www';
          stoppedReason = 'rate_limited';
          truncatedByBudget = true;
          await tripBreakerSafe(env, `HTTP ${res.status || '429/403'} in BoardFeedResource (@${cleanUsername}): ${safeErr}`, 900, 'www', 'syncCompetitorBoardPins');
          return {
            ok: totalFetched > 0, board_id: resolvedBoardId, board_name: boardName,
            pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
            qualified: allQualifiedCount, inserted: allQualifiedCount,
            error: safeErr, status: res.status || 429, rate_limited: true,
            rate_limited_host: 'www',
            stopped_reason: stoppedReason, truncated_by_budget: true
          };
        }
        if (page === 1 && totalFetched === 0) return { ok: false, error: safeErr, status: res.status };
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
          rank_position: p.rank_position ?? ((page - 1) * 25 + idx + 1)
        };
      });
      totalFetched += pins.length;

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
      if (!currentBookmark || currentBookmark === '-end-' || currentBookmark === lastSeenBookmark) break;
      lastSeenBookmark = currentBookmark;

      if (page < pageLimit) {
        if (signal?.aborted) { stoppedReason = 'aborted'; truncatedByBudget = true; break; }
        if (deadlineMs > 0 && Date.now() >= deadlineMs) { stoppedReason = 'max_duration'; truncatedByBudget = true; break; }
        await sleep(mode === 'discovery' ? randomJitterMs(200, 400) : randomJitterMs(800, 1400));
      }
    }
  }

  let boardStats = null;
  if (
    numericId &&
    resolvedBoardId &&
    !truncatedByBudget &&
    !rateLimited &&
    !signal?.aborted &&
    (totalFetched > 0 || Number(board?.pin_count || 0) === 0)
  ) {
    try {
      boardStats = await recomputeBoardTotalsAndGains(sql, numericId, resolvedBoardId);
    } catch (statsErr) {
      if (isFatalPgSqlError(statsErr)) throw statsErr;
      console.warn('[syncCompetitorBoardPins] Board stats recompute warning:', redactSecrets(statsErr?.message || String(statsErr)));
    }
  }

  return {
    ok: true, board_id: resolvedBoardId, board_name: boardName,
    pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
    qualified: allQualifiedCount, inserted: allQualifiedCount,
    rate_limited: rateLimited,
    ...(rateLimitedHost ? { rate_limited_host: rateLimitedHost } : {}),
    truncated_by_budget: truncatedByBudget,
    stopped_reason: stoppedReason, board_stats: boardStats
  };
}

/**
 * Bounded `new Semaphore(8)` parallel zero-cookie board fan-out across ALL creator boards.
 */
export async function syncAllCompetitorBoardPins(
  sql,
  competitorId,
  username,
  {
    maxPagesPerBoard = 50,
    maxBoards = 0,
    maxDurationMs = 0,
    concurrency = 8,
    signal = null,
    env = null,
    mode = 'full',
    syncBoardsFirst = true,
    personalBoardsOnly = false,
    usePidgets = true,
    useBoardFeed = true,
    syncBoardsFn = null,
    fetchBoardFeedFn = fetchBoardFeedResource,
    fetchBoardPinsPidgetsFn = fetchBoardPinsPidgets,
    fetchBoardRssPubDatesFn = fetchBoardRssPubDates,
    fetchBoardSectionsFn = fetchBoardSectionsResource,
    fetchSectionPinsPidgetsFn = fetchSectionPinsPidgets,
    fetchPinsBatchFromPidgetsFn = fetchPinsBatchFromPidgets
  } = {}
) {
  let cleanUsername = normalizePinterestUsername(username);
  const rawCompIdStr = String(competitorId ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompIdStr) ? parseInt(rawCompIdStr, 10) : NaN;
  const errors = [];
  const deadlineMs = Number(maxDurationMs) > 0 ? Date.now() + Number(maxDurationMs) : 0;
  const boardCap = Number(maxBoards) > 0 ? Math.max(1, Math.floor(Number(maxBoards))) : 0;
  let truncatedByBudget = false;
  let stoppedReason = null;

  if (cleanUsername && isNaN(numericId)) {
    numericId = await resolveLocalCompetitorId(sql, cleanUsername, { expectedUsername: cleanUsername, throwOnError: true });
  } else if (!cleanUsername && !isNaN(numericId)) {
    try {
      const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
      if (c?.username) cleanUsername = normalizePinterestUsername(c.username);
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      errors.push({ stage: 'resolve_profile', message: redactSecrets(err?.message || String(err)) });
    }
  }

  if (!cleanUsername) {
    return {
      ok: false, primary_source: 'zero_cookie_board_fanout', boards_synced: 0, boards_found: 0,
      boards_crawled: 0, total_pins_ingested: 0, qualified: 0, truncated_by_budget: false,
      stopped_reason: 'invalid_username', errors: [...errors, { stage: 'validate', message: 'Username is required to crawl creator boards.' }]
    };
  }

  const initialCb = await readBreakerSafe(env, 'syncAllCompetitorBoardPins');
  if (initialCb?.active) {
    return {
      ok: false, primary_source: 'zero_cookie_board_fanout', competitor_id: numericId, username: cleanUsername,
      boards_synced: 0, boards_found: 0, boards_crawled: 0, total_pins_ingested: 0, qualified: 0,
      truncated_by_budget: true, stopped_reason: 'circuit_breaker_open', boards: [],
      errors: [...errors, { stage: 'circuit_breaker', message: redactSecrets(`Circuit breaker open (${initialCb.remaining_seconds || 60}s remaining)`) }]
    };
  }

  let boardsSynced = 0;
  let syncedBoardList = [];
  if (syncBoardsFirst && typeof syncBoardsFn === 'function') {
    try {
      const boardsRes = await syncBoardsFn(sql, numericId, cleanUsername);
      boardsSynced = Number(boardsRes?.synced_boards_count || boardsRes?.synced || 0);
      if (Array.isArray(boardsRes?.boards)) syncedBoardList = boardsRes.boards;
      if (boardsRes && boardsRes.ok === false && boardsRes.error) {
        errors.push({ stage: 'sync_boards', message: redactSecrets(boardsRes.error) });
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      errors.push({ stage: 'sync_boards', message: redactSecrets(err?.message || String(err)) });
    }
  }

  let dbBoards = [];
  if (numericId && !isNaN(numericId)) {
    try {
      dbBoards = await sql`
        SELECT board_id, name, url, pin_count, section_count, metadata
        FROM competitor_boards
        WHERE competitor_id = ${numericId}
        ORDER BY COALESCE(pin_count, 0) DESC, name ASC;
      `;
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      errors.push({ stage: 'load_boards', message: redactSecrets(err?.message || String(err)) });
    }
  }

  const allCandidateBoards = (Array.isArray(dbBoards) && dbBoards.length > 0 ? dbBoards : syncedBoardList)
    .filter((b) => {
      if (!b) return false;
      const isCollaborative = Boolean(b.is_collaborative || b.metadata?.is_collaborative || b.metadata?.is_group_board);
      if (personalBoardsOnly && isCollaborative) return false;
      return Boolean(String(b.board_id || b.id || '').trim() || String(b.name || '').trim());
    });

  let candidateBoards = allCandidateBoards;
  if (boardCap > 0 && allCandidateBoards.length > boardCap) {
    candidateBoards = allCandidateBoards.slice(0, boardCap);
    truncatedByBudget = true;
    stoppedReason = 'max_boards';
  }

  let boardsCrawled = 0;
  let totalPinsIngested = 0;
  let totalQualified = 0;
  let abortFanout = false;
  const perBoard = [];
  const maxConc = Math.max(1, Math.min(8, Number(concurrency) || 8));
  const sem = new Semaphore(maxConc);
  const httpSem = new Semaphore(maxConc);

  await Promise.all(candidateBoards.map((board) => sem.run(async () => {
    if (abortFanout) return;
    if (signal?.aborted) { truncatedByBudget = true; stoppedReason = 'aborted'; abortFanout = true; return; }
    if (deadlineMs > 0 && Date.now() >= deadlineMs) { truncatedByBudget = true; stoppedReason = 'max_duration'; abortFanout = true; return; }
    const cbState = await readBreakerSafe(env, 'syncAllCompetitorBoardPins');
    if (cbState?.active) {
      truncatedByBudget = true; stoppedReason = 'circuit_breaker_open'; abortFanout = true;
      errors.push({ stage: 'circuit_breaker', message: redactSecrets(`Circuit breaker open (${cbState.remaining_seconds || 60}s remaining)`) });
      return;
    }

    const bName = decodeHtmlEntities(String(board.name || 'Untitled Board')).trim();
    const bId = String(board.board_id || board.id || '').trim();
    try {
      const res = await syncCompetitorBoardPins(sql, numericId, cleanUsername, board, {
        mode, maxPages: maxPagesPerBoard, env, deadlineMs, signal, usePidgets, useBoardFeed, httpSem,
        fetchBoardFeedFn, fetchBoardPinsPidgetsFn, fetchBoardRssPubDatesFn, fetchBoardSectionsFn, fetchSectionPinsPidgetsFn, fetchPinsBatchFromPidgetsFn
      });
      if (res?.ok) {
        boardsCrawled++;
        const fetched = Number(res.total_fetched || res.crawled || 0);
        totalPinsIngested += fetched;
        totalQualified += Number(res.qualified || 0);
        perBoard.push({ board_id: bId, board_name: bName, pins: fetched, pages: Number(res.pages_crawled || 0), ...(res.board_stats ? { stats: res.board_stats } : {}) });
      }
      if (res?.rate_limited || res?.stopped_reason === 'rate_limited') {
        errors.push({ stage: 'board_feed', board_id: bId, board_name: bName, message: redactSecrets(res?.error || 'Pinterest HTTP 429/403 rate limit') });
        truncatedByBudget = true; stoppedReason = 'rate_limited'; abortFanout = true;
      } else if (res?.stopped_reason === 'circuit_breaker_open' || res?.stopped_reason === 'max_duration' || res?.stopped_reason === 'aborted') {
        truncatedByBudget = true; stoppedReason = res.stopped_reason; abortFanout = true;
      } else if (!res?.ok) {
        errors.push({ stage: 'board_feed', board_id: bId, board_name: bName, message: redactSecrets(res?.error || 'Board sync failed') });
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      const safeMsg = redactSecrets(err?.message || String(err));
      errors.push({ stage: 'board_feed', board_id: bId, board_name: bName, message: safeMsg });
      if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
        truncatedByBudget = true; stoppedReason = 'circuit_breaker_open'; abortFanout = true;
      } else if (isRateLimitOrForbidden(err?.status, err?.message)) {
        const errHost = err?.host || 'www';
        await tripBreakerSafe(env, `Board sync exception (@${cleanUsername}): ${safeMsg}`, 900, errHost, 'syncAllCompetitorBoardPins');
        truncatedByBudget = true; stoppedReason = 'rate_limited'; abortFanout = true;
      }
    }
  })));

  return {
    ok: errors.length === 0 || totalPinsIngested > 0 || boardsCrawled > 0,
    primary_source: 'zero_cookie_board_fanout',
    competitor_id: numericId,
    username: cleanUsername,
    boards_synced: boardsSynced,
    boards_found: allCandidateBoards.length,
    boards_crawled: boardsCrawled,
    total_pins_ingested: totalPinsIngested,
    qualified: totalQualified,
    truncated_by_budget: truncatedByBudget,
    stopped_reason: stoppedReason,
    boards: perBoard,
    errors
  };
}
