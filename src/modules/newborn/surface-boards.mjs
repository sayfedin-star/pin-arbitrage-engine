/**
 * src/modules/newborn/surface-boards.mjs
 *
 * Fresh Boards Search, Board Feed, and Board "Find More Ideas" Surface Harvesters (`< 500 LOC`).
 */

import { parseCleanMetric, safeString } from '../../core/pinterest/pins.mjs';
import { formatPinterestBoardUrl } from '../../domain/wire-sanitizer.mjs';
import {
  boardMatchesSeedQuery,
  parseBoardPath,
  extractBookmark,
  normalizeSurfaceCandidatePin,
  mergeCandidatePinRecords
} from './surface-normalizers.mjs';

const NATURAL_BASE_SEARCH_PAGE_SIZE = 25;

function isDeadlineExceeded(deadlineMs, wallClockNow = Date.now) {
  const limit = Number(deadlineMs);
  return Number.isFinite(limit) && limit > 0 && wallClockNow() >= limit;
}

function buildPinterestResourceUrl(resourceName, sourceUrl, opts) {
  return `https://www.pinterest.com/resource/${resourceName}/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}`;
}

function buildPidgetsBoardPinsUrl(ownerUsername, boardSlug) {
  return `https://widgets.pinterest.com/v3/pidgets/boards/${encodeURIComponent(ownerUsername)}/${encodeURIComponent(boardSlug)}/pins/`;
}

function ingestNormalizedBoardPins(pinsMap, list, ctx, pinTarget = null) {
  for (const raw of list) {
    if (pinTarget !== null && pinsMap.size >= pinTarget) break;
    const norm = normalizeSurfaceCandidatePin(raw, ctx);
    if (norm) pinsMap.set(norm.pin_id, mergeCandidatePinRecords(pinsMap.get(norm.pin_id), norm));
  }
}

/**
 * SURFACE 4: Fresh Boards Search (`BaseSearchResource/get`, `scope: "boards"`, strict zero-cookie!).
 */
export async function harvestFreshBoardsSurface(
  router,
  query,
  { maxPages = 2, maxBoards = null, maxBoardAgeDays = 90, nowMs = Date.now(), signal = null, deadlineMs = null, wallClockNow = Date.now } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    return { ok: false, surface: 'fresh_boards', query: '', boards: [], total_boards_scanned: 0, pages_fetched: 0 };
  }

  const targetBoards = maxBoards !== null && maxBoards !== undefined && Number(maxBoards) > 0
    ? Math.max(1, Math.min(50, Math.round(Number(maxBoards))))
    : null;
  const neededPages = targetBoards ? Math.max(Number(maxPages) || 1, Math.ceil(targetBoards / 12)) : (Number(maxPages) || 1);
  const maxP = Math.max(1, Math.min(8, neededPages));
  const maxAge = Math.max(1, Math.min(365, Number(maxBoardAgeDays) || 90));
  const encodedQ = encodeURIComponent(cleanQuery);
  const sourceUrl = `/search/boards/?q=${encodedQ}`;

  const freshBoardsMap = new Map();
  let totalBoardsScanned = 0;
  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;

  for (let page = 1; page <= maxP; page++) {
    if (signal?.aborted || isDeadlineExceeded(deadlineMs, wallClockNow)) break;
    const opts = { query: cleanQuery, scope: 'boards', page_size: NATURAL_BASE_SEARCH_PAGE_SIZE, ...(bookmark ? { bookmarks: [bookmark] } : {}) };
    const res = await router.requestJson(buildPinterestResourceUrl('BaseSearchResource', sourceUrl, opts), {
      endpointKey: 'search_boards', sourceUrl, handler: 'www/search/boards.js', signal
    });

    if (!res.ok || !res.data) break;
    pagesFetched++;

    const rr = res.data?.resource_response?.data || res.data?.data || {};
    const items = Array.isArray(rr) ? rr : (rr.results || rr.items || rr.boards || []);

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const boardId = String(item.id ?? item.board_id ?? item.node_id ?? '').trim();
      if (!boardId || boardId.startsWith('-')) continue;
      totalBoardsScanned++;

      const modRaw = item.board_order_modified_at || item.boardOrderModifiedAt || item.last_pin_save_time || null;
      let modIso = null;
      let modAgeDays = null;
      if (modRaw) {
        const d = new Date(modRaw);
        if (!Number.isNaN(d.getTime())) {
          modIso = d.toISOString();
          modAgeDays = Math.max(0, (nowMs - d.getTime()) / 86_400_000);
        }
      }
      if (modAgeDays === null || modAgeDays > maxAge) continue;

      const rawUrl = safeString(item.url || '');
      const parsedPath = parseBoardPath(rawUrl, item.owner?.username || '');
      const boardName = safeString(item.name || 'Untitled Board');
      if (!boardMatchesSeedQuery(boardName, parsedPath.board_slug || '', cleanQuery)) continue;

      const fallbackPath = (parsedPath.owner_username && parsedPath.board_slug) ? `/${parsedPath.owner_username}/${parsedPath.board_slug}/` : '';
      const fullUrl = formatPinterestBoardUrl(rawUrl || fallbackPath);
      if (!freshBoardsMap.has(boardId)) {
        freshBoardsMap.set(boardId, {
          board_id: boardId,
          name: boardName,
          url: fullUrl,
          clean_path: parsedPath.clean_path,
          owner_username: parsedPath.owner_username || null,
          board_slug: parsedPath.board_slug || null,
          pin_count: parseCleanMetric(item.pin_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
          follower_count: parseCleanMetric(item.follower_count ?? 0, 0, { preserveCeiling: true, cap: 0 }),
          board_order_modified_at: modIso,
          board_age_days: Math.round(modAgeDays * 10) / 10,
          seed_query: cleanQuery
        });
      }
    }

    if (targetBoards !== null && freshBoardsMap.size >= targetBoards) break;
    bookmark = extractBookmark(res.data);
    if (!bookmark || bookmark === lastBookmark) break;
    lastBookmark = bookmark;
  }

  const sortedBoards = Array.from(freshBoardsMap.values()).sort(
    (a, b) => (a.board_age_days ?? 9999) - (b.board_age_days ?? 9999) || (b.follower_count || 0) - (a.follower_count || 0)
  );

  return {
    ok: sortedBoards.length > 0 || pagesFetched > 0,
    surface: 'fresh_boards',
    query: cleanQuery,
    boards: targetBoards !== null ? sortedBoards.slice(0, targetBoards) : sortedBoards,
    total_boards_scanned: totalBoardsScanned,
    pages_fetched: pagesFetched
  };
}

/**
 * SURFACE 5: Fresh Board Pin Feeds (`BoardFeedResource/get` zero-cookie, with zero-cookie Pidgets board fallback).
 */
export async function harvestBoardFeedSurface(
  router,
  board = {},
  { maxPages = 2, pageSize = 250, targetPins = null, signal = null, deadlineMs = null, wallClockNow = Date.now } = {}
) {
  const boardId = String(board.board_id || board.id || '').trim();
  const parsedPath = parseBoardPath(board.url || board.clean_path || '', board.owner_username || '');
  const pSize = Math.max(10, Math.min(250, Number(pageSize) || 250));
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(25, Math.min(400, Math.round(Number(targetPins))))
    : null;
  const maxP = Math.max(1, Math.min(20, pinTarget ? Math.ceil(pinTarget / Math.min(100, Math.max(25, pSize))) + 2 : (Number(maxPages) || 2)));

  const pinsMap = new Map();
  let pagesFetched = 0;
  let usedPidgetsFallback = false;

  if (boardId) {
    let bookmark = null;
    let lastBookmark = null;
    let consecutiveEmptyPages = 0;
    for (let page = 1; page <= maxP; page++) {
      if (signal?.aborted || isDeadlineExceeded(deadlineMs, wallClockNow)) break;
      if (pinTarget !== null && pinsMap.size >= pinTarget) break;
      const opts = {
        board_id: boardId, board_url: parsedPath.clean_path, field_set_key: 'grid_item',
        filter_section_pins: true, sort: 'default', page_size: pSize,
        ...(bookmark ? { bookmarks: [bookmark] } : {})
      };
      const res = await router.requestJson(buildPinterestResourceUrl('BoardFeedResource', parsedPath.clean_path, opts), {
        endpointKey: 'board_feed', sourceUrl: parsedPath.clean_path, handler: 'www/[username]/[slug].js', signal
      });

      if (!res.ok || !res.data) break;
      pagesFetched++;

      const rr = res.data?.resource_response?.data || res.data?.data || [];
      const list = Array.isArray(rr) ? rr : (rr.items || rr.pins || rr.results || []);
      consecutiveEmptyPages = list.length === 0 ? consecutiveEmptyPages + 1 : 0;
      ingestNormalizedBoardPins(pinsMap, list, {
        surface: 'board_feed', seed_query: board.seed_query || board.name || null,
        board_id: boardId, board_name: board.name || null, board_url: board.url || parsedPath.clean_path,
        board_pin_count: board.pin_count ?? null, board_follower_count: board.follower_count ?? null,
        board_order_modified_at: board.board_order_modified_at || null
      }, pinTarget);

      if (pinTarget !== null && pinsMap.size >= pinTarget) break;
      if (consecutiveEmptyPages >= 2) break;
      bookmark = extractBookmark(res.data);
      if (!bookmark || bookmark === lastBookmark) break;
      lastBookmark = bookmark;
    }
  }

  if (pinsMap.size === 0 && !signal?.aborted && !isDeadlineExceeded(deadlineMs, wallClockNow) && parsedPath.owner_username && parsedPath.board_slug) {
    const pidRes = await router.requestJson(buildPidgetsBoardPinsUrl(parsedPath.owner_username, parsedPath.board_slug), {
      endpointKey: 'pidgets', referer: 'https://www.pinterest.com/', signal
    });

    if (pidRes.ok && pidRes.data) {
      usedPidgetsFallback = true;
      pagesFetched++;
      const rawBoard = pidRes.data?.data?.board || {};
      const boardName = board.name || rawBoard.name || null;
      const boardUrl = board.url || rawBoard.url || parsedPath.clean_path;
      ingestNormalizedBoardPins(pinsMap, pidRes.data?.data?.pins || [], {
        surface: 'board_feed', seed_query: board.seed_query || boardName,
        board_id: boardId || rawBoard.id || null, board_name: boardName, board_url: boardUrl,
        discovery_board_name: boardName, discovery_board_url: boardUrl,
        board_pin_count: board.pin_count ?? rawBoard.pin_count ?? null,
        board_follower_count: board.follower_count ?? rawBoard.follower_count ?? null,
        board_order_modified_at: board.board_order_modified_at || null
      });
    }
  }

  return {
    ok: pinsMap.size > 0,
    surface: 'board_feed',
    pins: Array.from(pinsMap.values()),
    used_pidgets_fallback: usedPidgetsFallback,
    pages_fetched: pagesFetched
  };
}

/**
 * SURFACE 6: Board "Find more ideas" (`BoardContentRecommendationResource/get` via `/<user>/<slug>/more_ideas/`).
 */
export async function harvestBoardMoreIdeasSurface(
  router,
  board = {},
  { maxPages = 6, pageSize = 25, targetPins = null, signal = null, deadlineMs = null, wallClockNow = Date.now } = {}
) {
  let boardId = String(board.board_id || board.id || '').trim();
  const parsedPath = parseBoardPath(board.url || board.clean_path || '', board.owner_username || '');
  if (!parsedPath.owner_username || !parsedPath.board_slug) {
    return { ok: false, surface: 'board_more_ideas', pins: [], skipped_auth_only: false, pages_fetched: 0 };
  }

  let resolvedBoardName = board.name || null;
  if (!boardId && !signal?.aborted && !isDeadlineExceeded(deadlineMs, wallClockNow)) {
    const metaOpts = { username: parsedPath.owner_username, slug: parsedPath.board_slug, field_set_key: 'detailed' };
    const metaRes = await router.requestJson(buildPinterestResourceUrl('BoardResource', parsedPath.clean_path, metaOpts), {
      endpointKey: 'board_feed', sourceUrl: parsedPath.clean_path, handler: 'www/[username]/[slug].js', signal
    }).catch(() => ({ ok: false }));
    const metaData = metaRes?.data?.resource_response?.data || metaRes?.data?.data || null;
    if (metaData && (metaData.id || metaData.entity_id)) {
      boardId = String(metaData.id || metaData.entity_id).trim();
      if (metaData.name && !resolvedBoardName) resolvedBoardName = String(metaData.name).trim();
    }
    if (!boardId && !signal?.aborted && !isDeadlineExceeded(deadlineMs, wallClockNow)) {
      const pidMeta = await router.requestJson(buildPidgetsBoardPinsUrl(parsedPath.owner_username, parsedPath.board_slug), {
        endpointKey: 'pidgets', referer: 'https://www.pinterest.com/', signal
      }).catch(() => ({ ok: false }));
      const rawBoard = pidMeta?.data?.data?.board || null;
      if (rawBoard?.id) {
        boardId = String(rawBoard.id).trim();
        if (rawBoard.name && !resolvedBoardName) resolvedBoardName = String(rawBoard.name).trim();
      }
    }
  }
  if (!boardId) {
    return { ok: false, surface: 'board_more_ideas', pins: [], skipped_auth_only: false, pages_fetched: 0 };
  }

  const moreIdeasSourceUrl = `/${parsedPath.owner_username}/${parsedPath.board_slug}/more_ideas/`;
  const pSize = Math.max(10, Math.min(50, Number(pageSize) || 25));
  const pinTarget = targetPins !== null && targetPins !== undefined && Number(targetPins) > 0
    ? Math.max(25, Math.min(400, Math.round(Number(targetPins))))
    : null;
  const maxP = Math.max(1, Math.min(40, pinTarget ? (Math.ceil(pinTarget / Math.min(25, pSize)) + 2) : (Number(maxPages) || 6)));

  const pinsMap = new Map();
  let bookmark = null;
  let lastBookmark = null;
  let pagesFetched = 0;
  let consecutiveEmptyPages = 0;
  let skippedAuthOnly = false;
  let useLegacyFallback = false;

  const extractMoreIdeasList = (data) => {
    const rr = data?.resource_response?.data ?? data?.data ?? [];
    if (Array.isArray(rr)) return rr;
    if (rr && typeof rr === 'object') return rr.results || rr.items || rr.pins || rr.recommendations || [];
    return [];
  };

  const moreIdeasCtx = {
    surface: 'board_more_ideas', seed_query: board.seed_query || resolvedBoardName || null,
    board_id: boardId, board_name: resolvedBoardName || null, board_url: board.url || parsedPath.clean_path,
    discovery_board_name: resolvedBoardName || null, discovery_board_url: board.url || parsedPath.clean_path,
    board_pin_count: board.pin_count ?? null, board_follower_count: board.follower_count ?? null,
    board_order_modified_at: board.board_order_modified_at || null
  };
  const moreIdeasReqOpts = { endpointKey: 'board_more_ideas', sourceUrl: moreIdeasSourceUrl, handler: 'www/[username]/[slug]/more_ideas.js', signal };
  const buildPrimaryUrl = (bm) => buildPinterestResourceUrl('BoardContentRecommendationResource', moreIdeasSourceUrl, {
    id: boardId, board_id: boardId, type: 'board', page_size: pSize, ...(bm ? { bookmarks: [bm] } : {})
  });
  const buildLegacyUrl = (bm) => buildPinterestResourceUrl('BoardFeedResource', moreIdeasSourceUrl, {
    board_id: boardId, board_url: parsedPath.clean_path, current_page: 'board_more_ideas',
    add_vase: true, field_set_key: 'grid_item', page_size: pSize, ...(bm ? { bookmarks: [bm] } : {})
  });

  for (let page = 1; page <= maxP; page++) {
    if (signal?.aborted || isDeadlineExceeded(deadlineMs, wallClockNow) || (pinTarget !== null && pinsMap.size >= pinTarget)) break;
    let res = await router.requestJson(useLegacyFallback ? buildLegacyUrl(bookmark) : buildPrimaryUrl(bookmark), moreIdeasReqOpts);
    if (res.skippedAuthOnly || res.authRequiredFallback) { skippedAuthOnly = true; break; }

    let list = res.ok && res.data ? extractMoreIdeasList(res.data) : [];
    if (page === 1 && !useLegacyFallback && !signal?.aborted && !isDeadlineExceeded(deadlineMs, wallClockNow) && ((!res.ok && (res.status === 404 || res.status === 400)) || (res.ok && list.length === 0))) {
      useLegacyFallback = true;
      res = await router.requestJson(buildLegacyUrl(null), moreIdeasReqOpts);
      if (res.skippedAuthOnly || res.authRequiredFallback) { skippedAuthOnly = true; break; }
      list = res.ok && res.data ? extractMoreIdeasList(res.data) : [];
    }

    if (!res.ok || !res.data) break;
    pagesFetched++;
    const sizeBefore = pinsMap.size;
    ingestNormalizedBoardPins(pinsMap, list, moreIdeasCtx, pinTarget);

    if (pinsMap.size === sizeBefore) {
      consecutiveEmptyPages++;
      if (consecutiveEmptyPages >= 2) break;
    } else {
      consecutiveEmptyPages = 0;
    }

    if (pinTarget !== null && pinsMap.size >= pinTarget) break;
    bookmark = extractBookmark(res.data);
    if (!bookmark || bookmark === lastBookmark) break;
    lastBookmark = bookmark;
  }

  return {
    ok: pinsMap.size > 0,
    surface: 'board_more_ideas',
    pins: Array.from(pinsMap.values()),
    skipped_auth_only: skippedAuthOnly,
    used_legacy_fallback: useLegacyFallback,
    pages_fetched: pagesFetched
  };
}
