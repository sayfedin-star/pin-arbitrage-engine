/**
 * src/modules/creators/boards-pins-sync.mjs
 *
 * Layer 3 helper for zero-cookie board pin harvesting (`Pidgets` + RSS `<pubDate>` +
 * Sections `Pidgets` + optional `BoardFeedResource`) under bounded `new Semaphore(8)`.
 */

import { Semaphore } from '../../utils.mjs';
import {
  fetchBoardFeedResource,
  fetchBoardPinsPidgets,
  fetchBoardRssPubDates,
  fetchBoardSectionsResource,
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

function isRateLimitOrForbidden(status, errorMsg = '') {
  const numericStatus = Number(status || 0);
  if (numericStatus === 429 || numericStatus === 403) return true;
  return /\b(429|403)\b|rate\s*limit|access\s*denied/i.test(String(errorMsg || ''));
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
    fetchSectionPinsPidgetsFn = fetchSectionPinsPidgets
  } = {}
) {
  const sharedHttpSem = httpSem || new Semaphore(8);
  const runHttp = (fn) => sharedHttpSem.run(fn);
  let cleanUsername = normalizePinterestUsername(username);
  const rawCompIdStr = String(competitorId ?? '').trim().replace(/^serp_/i, '');
  let numericId = /^\d+$/.test(rawCompIdStr) ? parseInt(rawCompIdStr, 10) : NaN;

  if (cleanUsername) {
    try {
      const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
      if (c?.id) { numericId = c.id; cleanUsername = c.username; }
    } catch (_) {}
  } else if (!cleanUsername && !isNaN(numericId)) {
    try {
      const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
      if (c?.username) cleanUsername = c.username;
    } catch (_) {}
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
  let pubDatesMap = new Map();

  // Stage 1: Zero-cookie Pidgets board pins + RSS <pubDate> (in parallel under shared httpSem)
  if (usePidgets && boardSlug && !signal?.aborted) {
    const [pidgetsRes, rssRes] = await Promise.all([
      runHttp(() => Promise.resolve(fetchBoardPinsPidgetsFn(cleanUsername, boardSlug, { signal }))).catch(() => ({ ok: false, pins: [] })),
      runHttp(() => Promise.resolve(fetchBoardRssPubDatesFn(cleanUsername, boardSlug, { signal }))).catch(() => ({ ok: false, pubDatesByPinId: new Map() }))
    ]);
    if (isRateLimitOrForbidden(rssRes?.status, rssRes?.error) || isRateLimitOrForbidden(pidgetsRes?.status, pidgetsRes?.error)) {
      const rssRateLimited = isRateLimitOrForbidden(rssRes?.status, rssRes?.error);
      const rlRes = rssRateLimited ? rssRes : pidgetsRes;
      const rlHost = rssRateLimited ? 'www' : 'pidgets';
      const safeErr = redactSecrets(rlRes?.error || `HTTP ${rlRes?.status || 429} in board Pidgets/RSS`);
      rateLimited = true;
      stoppedReason = 'rate_limited';
      truncatedByBudget = true;
      await tripPinterestCircuitBreaker(env, `HTTP ${rlRes?.status || '429/403'} in board Pidgets/RSS (@${cleanUsername}): ${safeErr}`, 900, rlHost).catch(() => {});
      return {
        ok: false, board_id: resolvedBoardId, board_name: boardName,
        pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
        qualified: allQualifiedCount, inserted: allQualifiedCount,
        error: safeErr, status: rlRes?.status || 429, rate_limited: true,
        stopped_reason: stoppedReason, truncated_by_budget: true, board_stats: null
      };
    }
    if (rssRes?.pubDatesByPinId instanceof Map) pubDatesMap = rssRes.pubDatesByPinId;

    const pidgetsPins = Array.isArray(pidgetsRes?.pins) ? pidgetsRes.pins : [];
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
      await upsertCompetitorPins(sql, numericId, enrichedPidgetsPins, {
        competitor_id: numericId, board_id: resolvedBoardId, creator_username: cleanUsername, account_username: cleanUsername
      });
      totalFetched += enrichedPidgetsPins.length;
      for (const p of enrichedPidgetsPins) {
        const qRes = qualifyPin(p);
        if (typeof qRes === 'boolean' ? qRes : Boolean(qRes?.qualified)) allQualifiedCount++;
      }
    }

    const sectionCount = Number(board?.section_count ?? board?.metadata?.section_count ?? 0);
    if (sectionCount > 0 && boardId && !boardId.startsWith('cb-') && !signal?.aborted) {
      try {
        const secRes = await runHttp(() => fetchBoardSectionsFn(boardId, cleanUsername, boardSlug, { signal }));
        if (isRateLimitOrForbidden(secRes?.status, secRes?.error)) {
          const safeErr = redactSecrets(secRes?.error || `HTTP ${secRes?.status || 429} in BoardSectionsResource`);
          rateLimited = true;
          stoppedReason = 'rate_limited';
          truncatedByBudget = true;
          await tripPinterestCircuitBreaker(env, `HTTP ${secRes?.status || '429/403'} in BoardSectionsResource (@${cleanUsername}): ${safeErr}`, 900).catch(() => {});
          return {
            ok: totalFetched > 0, board_id: resolvedBoardId, board_name: boardName,
            pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
            qualified: allQualifiedCount, inserted: allQualifiedCount,
            error: safeErr, status: secRes?.status || 429, rate_limited: true,
            stopped_reason: stoppedReason, truncated_by_budget: true, board_stats: null
          };
        }
        const sections = Array.isArray(secRes?.sections) ? secRes.sections : [];
        await Promise.all(sections.map((sec) => runHttp(async () => {
          const secId = String(sec?.id || sec?.section_id || '').trim();
          if (!secId || signal?.aborted || rateLimited) return;
          const spRes = await Promise.resolve(fetchSectionPinsPidgetsFn(secId, { signal })).catch(() => ({ ok: false, pins: [] }));
          if (isRateLimitOrForbidden(spRes?.status, spRes?.error)) {
            rateLimited = true;
            stoppedReason = 'rate_limited';
            truncatedByBudget = true;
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
            await upsertCompetitorPins(sql, numericId, secPins, {
              competitor_id: numericId, board_id: resolvedBoardId, creator_username: cleanUsername, account_username: cleanUsername
            });
            totalFetched += secPins.length;
          }
        })));
      } catch (_) {}
    }
  }

  // Stage 2: Zero-cookie BoardFeedResource pagination
  const pageLimit = Math.max(0, Math.min(Number(maxPages) || 0, 200));
  if (useBoardFeed && !rateLimited && pageLimit > 0 && boardId) {
    let currentBookmark = null;
    let lastSeenBookmark = null;
    for (let page = 1; page <= pageLimit; page++) {
      if (signal?.aborted) { stoppedReason = 'aborted'; truncatedByBudget = true; break; }
      if (deadlineMs > 0 && Date.now() >= deadlineMs) { stoppedReason = 'max_duration'; truncatedByBudget = true; break; }
      const cbState = await checkPinterestCircuitBreaker(env).catch(() => null);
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
          stoppedReason = 'rate_limited';
          truncatedByBudget = true;
          await tripPinterestCircuitBreaker(env, `HTTP ${res.status || '429/403'} in BoardFeedResource (@${cleanUsername}): ${safeErr}`, 900).catch(() => {});
          return {
            ok: totalFetched > 0, board_id: resolvedBoardId, board_name: boardName,
            pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
            qualified: allQualifiedCount, inserted: allQualifiedCount,
            error: safeErr, status: res.status || 429, rate_limited: true,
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
        await upsertCompetitorPins(sql, numericId, pins, {
          competitor_id: numericId, board_id: resolvedBoardId, creator_username: cleanUsername, account_username: cleanUsername
        });
        if (mode !== 'discovery') {
          for (const p of pins) {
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
    } catch (_) {}
  }

  return {
    ok: true, board_id: resolvedBoardId, board_name: boardName,
    pages_crawled: pagesCrawled, total_fetched: totalFetched, crawled: totalFetched,
    qualified: allQualifiedCount, inserted: allQualifiedCount,
    rate_limited: rateLimited, truncated_by_budget: truncatedByBudget,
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
    fetchSectionPinsPidgetsFn = fetchSectionPinsPidgets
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
    numericId = await resolveLocalCompetitorId(sql, cleanUsername, { expectedUsername: cleanUsername });
  } else if (!cleanUsername && !isNaN(numericId)) {
    try {
      const [c] = await sql`SELECT id, username FROM competitor_profiles WHERE id = ${numericId} LIMIT 1;`;
      if (c?.username) cleanUsername = normalizePinterestUsername(c.username);
    } catch (err) {
      errors.push({ stage: 'resolve_profile', message: redactSecrets(err.message) });
    }
  }

  if (!cleanUsername) {
    return {
      ok: false, primary_source: 'zero_cookie_board_fanout', boards_synced: 0, boards_found: 0,
      boards_crawled: 0, total_pins_ingested: 0, qualified: 0, truncated_by_budget: false,
      stopped_reason: 'invalid_username', errors: [...errors, { stage: 'validate', message: 'Username is required to crawl creator boards.' }]
    };
  }

  const initialCb = await checkPinterestCircuitBreaker(env).catch(() => null);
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
      errors.push({ stage: 'sync_boards', message: redactSecrets(err.message) });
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
      errors.push({ stage: 'load_boards', message: redactSecrets(err.message) });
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
    const cbState = await checkPinterestCircuitBreaker(env).catch(() => null);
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
        fetchBoardFeedFn, fetchBoardPinsPidgetsFn, fetchBoardRssPubDatesFn, fetchBoardSectionsFn, fetchSectionPinsPidgetsFn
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
      const safeMsg = redactSecrets(err.message);
      errors.push({ stage: 'board_feed', board_id: bId, board_name: bName, message: safeMsg });
      if (err?.code === 'CIRCUIT_BREAKER_OPEN') {
        truncatedByBudget = true; stoppedReason = 'circuit_breaker_open'; abortFanout = true;
      } else if (isRateLimitOrForbidden(err?.status, err?.message)) {
        const errHost = err?.host || 'www';
        await tripPinterestCircuitBreaker(env, `Board sync exception (@${cleanUsername}): ${safeMsg}`, 900, errHost).catch(() => {});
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
