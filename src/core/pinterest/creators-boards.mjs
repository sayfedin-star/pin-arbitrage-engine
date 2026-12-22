/**
 * src/core/pinterest/creators-boards.mjs
 *
 * Strict Zero-Cookie Pinterest Creator Boards, Board Sections, and Board Feed Clients
 * (Zero Inline 429/403 Retries).
 */

import { cancelResponseBody, readBoundedResponseJson } from '../../lib/bounded-response.mjs';
import {
  getPinterestXhrHeaders,
  randomJitterMs,
  sleep,
  getDefaultDispatcher,
  pinterestFetch
} from './client.mjs';
import { encodeHeaderPath } from './header-encoding.mjs';
import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { formatPin } from './pin-formatter.mjs';
import { parseCleanMetric } from './pin-metrics.mjs';
import { normalizeBoardVase } from './creators-pidgets.mjs';
import { fetchUserProfileUnauth, parseSsrIsoTimestamp as parseBoardIsoTimestamp } from './creators-ssr.mjs';

/**
 * Board Sections Client (`BoardSectionsResource`, strict ZERO_COOKIE).
 */
export async function fetchBoardSectionsResource(boardId, usernameOrSourceUrl = '', boardSlug = '', options = {}) {
  const cleanBoardId = String(boardId || '').trim();
  if (!cleanBoardId) {
    return { ok: false, error: 'invalid_board_id', board_id: '', sections: [] };
  }

  const opts = (typeof usernameOrSourceUrl === 'object' && usernameOrSourceUrl !== null)
    ? usernameOrSourceUrl
    : (typeof boardSlug === 'object' && boardSlug !== null ? boardSlug : (options || {}));

  const dispatcher = opts.dispatcher || getDefaultDispatcher();
  const timeoutMs = opts.timeoutMs || 8000;
  const breakerOpt = opts.circuitBreaker !== undefined ? { circuitBreaker: opts.circuitBreaker } : {};

  let sourceUrl = '/';
  let cleanUser = '';
  if (typeof usernameOrSourceUrl === 'string' && usernameOrSourceUrl.trim()) {
    if (usernameOrSourceUrl.startsWith('/')) {
      sourceUrl = usernameOrSourceUrl;
    } else {
      cleanUser = usernameOrSourceUrl.replace(/^@/, '').trim();
      const slug = typeof boardSlug === 'string' ? boardSlug.trim() : '';
      sourceUrl = slug ? `/${cleanUser}/${slug}/` : `/${cleanUser}/`;
    }
  }
  sourceUrl = encodeHeaderPath(sourceUrl) || '/';

  const dataPayload = { options: { board_id: cleanBoardId }, context: {} };
  const url = `https://www.pinterest.com/resource/BoardSectionsResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${encodeURIComponent(JSON.stringify(dataPayload))}`;
  const headers = getPinterestXhrHeaders(cleanUser, '', { sourceUrl, zone: 'ZERO_COOKIE' });

  try {
    const res = await pinterestFetch(url, {
      headers,
      zone: 'ZERO_COOKIE',
      timeoutMs,
      signal: opts.signal,
      dispatcher,
      ...breakerOpt
    });

    if (res.status === 404) {
      await cancelResponseBody(res);
      return { ok: false, status: 404, error: 'board_not_found', board_id: cleanBoardId, sections: [] };
    }
    if (!res.ok) {
      await cancelResponseBody(res);
      return { ok: false, status: res.status, rate_limited: res.status === 429, error: `http_${res.status}`, board_id: cleanBoardId, sections: [] };
    }

    const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
    const rawSections = json?.resource_response?.data || json?.data || [];
    const sectionList = Array.isArray(rawSections) ? rawSections : [];

    const sections = sectionList.map((s) => {
      const previewPins = (s.preview_pins || []).map((p) => {
        const standardImg = sanitizeHttpUrl(p.images?.['736x']?.url || p.images?.['236x']?.url || '');
        const rawSaves = p.aggregated_pin_data?.aggregated_stats?.saves ?? p.aggregated_stats?.saves ?? p.save_count ?? null;
        const saveNum = (rawSaves !== null && rawSaves !== undefined && rawSaves !== '') ? Number(rawSaves) : NaN;
        const saveCount = Number.isFinite(saveNum) ? Math.max(0, saveNum) : null;

        const rawRepins = p.repin_count ?? p.repins ?? null;
        const repinNum = (rawRepins !== null && rawRepins !== undefined && rawRepins !== '') ? Number(rawRepins) : NaN;
        const repinCount = Number.isFinite(repinNum) ? Math.max(0, repinNum) : null;

        return {
          id: String(p.id || ''),
          image_url: standardImg,
          image_hd_url: standardImg ? standardImg.replace(/\/(236x|474x|564x|736x)\//, '/1200x/') : '',
          save_count: saveCount,
          has_explicit_saves: saveCount !== null,
          repin_count: repinCount,
          has_explicit_repins: repinCount !== null
        };
      });

      return {
        id: String(s.id || ''),
        title: decodeHtmlEntities(s.title || s.name || ''),
        slug: s.slug || '',
        pin_count: Number(s.pin_count || 0),
        preview_pins: previewPins
      };
    });

    return { ok: true, board_id: cleanBoardId, sections, count: sections.length };
  } catch (err) {
    return { ok: false, error: err.message, board_id: cleanBoardId, sections: [] };
  }
}

/**
 * Creator Boards Resource Client (`BoardsResource`, strict ZERO_COOKIE, zero inline retries).
 * Preserves authentic `board_created_at` (never `NOW()`), `section_count`, and decoded text fields.
 */
export async function fetchBoardsResource(username, _activeCookie = '', maxPages = 45, options = {}) {
  const cleanUser = String(username || '').replace(/^@/, '').trim().toLowerCase();
  if (!cleanUser) return { ok: false, error: 'invalid_username', boards: [] };
  const dispatcher = options.dispatcher || getDefaultDispatcher();
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};

  const boards = [];
  const seenBoardIds = new Set();
  let bookmark = null;
  let lastSeenBookmark = null;
  let consecutiveEmptyPages = 0;
  let encounteredRateLimit = false;
  const pageLimit = Math.max(1, Math.min(Number(maxPages) || 45, 100));
  const pageSize = Math.max(1, Math.min(250, Math.floor(Number(options.pageSize) || 250)));

  for (let page = 1; page <= pageLimit; page++) {
    const opts = {
      privacy_filter: 'all',
      sort: 'last_pinned_to',
      field_set_key: 'profile_grid_item',
      filter_stories: false,
      username: cleanUser,
      page_size: pageSize,
      group_by: 'visibility',
      include_archived: true,
      filter_all_pins: false,
      add_fields: 'board.{meal_plan,collaborator_count,is_collaborative,owner}'
    };
    if (bookmark) opts.bookmarks = [bookmark];

    const src = encodeHeaderPath(`/${cleanUser}/`) || '/';
    const url = `https://www.pinterest.com/resource/BoardsResource/get/?source_url=${encodeURIComponent(src)}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}&_=${Date.now()}`;
    const headers = getPinterestXhrHeaders(cleanUser, '', { sourceUrl: src, zone: 'ZERO_COOKIE' });

    try {
      const res = await pinterestFetch(url, {
        headers,
        zone: 'ZERO_COOKIE',
        timeoutMs: options.timeoutMs || 8000,
        signal: options.signal,
        dispatcher,
        ...breakerOpt
      });

      if (!res.ok) {
        await cancelResponseBody(res);
        if (res.status === 429 || res.status === 403) {
          encounteredRateLimit = true;
          if (page === 1) {
            return { ok: false, status: res.status, rate_limited: res.status === 429, boards: [] };
          }
          break;
        }
        if (page === 1) {
          if (res.status < 500) {
            const unauth = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs: options.timeoutMs, rawText: options.rawText === true, ...breakerOpt });
            if (unauth.ok && Array.isArray(unauth.initial_boards) && unauth.initial_boards.length > 0) {
              return { ok: true, boards: unauth.initial_boards };
            }
          }
          return { ok: false, status: res.status, boards: [] };
        }
        break;
      }

      const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
      if (json.resource_response?.status === 'failure' || json.resource_response?.error) {
        if (page === 1) {
          const errMsg = json.resource_response?.error?.message || json.resource_response?.message || 'Pinterest resource failure';
          return { ok: false, error: errMsg, boards: [] };
        }
        break;
      }

      const items = json.resource_response?.data || [];
      const rawList = Array.isArray(items) ? items : (items?.items || items?.boards || []);
      if (rawList.length === 0) {
        consecutiveEmptyPages++;
      } else {
        consecutiveEmptyPages = 0;
      }

      for (const item of rawList) {
        if (item && (item.type === 'board' || item.id || item.node_id)) {
          const boardId = String(item.id || item.node_id || '').trim();
          if (!boardId || boardId === 'undefined' || boardId.startsWith('-')) continue;
          if (seenBoardIds.has(boardId)) continue;
          seenBoardIds.add(boardId);

          if ((item.name === 'Untitled Board' || !item.name) && !item.url) continue;
          const lastPinned = parseBoardIsoTimestamp(item.board_order_modified_at);
          const boardCreatedAt = parseBoardIsoTimestamp(item.created_at);
          const sectionCount = parseCleanMetric(item.section_count || 0);
          let boardUrl = '';
          if (item.url) {
            const decodedUrl = decodeHtmlEntities(String(item.url));
            const rawBoardUrl = !decodedUrl.startsWith('http') && !decodedUrl.startsWith('/') ? `/${decodedUrl}` : decodedUrl;
            boardUrl = sanitizeHttpUrl(rawBoardUrl, { pinterestBase: true });
          }
          const coverImg = sanitizeHttpUrl(
            item.image_cover_hd_url || item.image_cover_url || item.images?.['736x']?.url || item.images?.['236x']?.url || item.image_thumbnail_url || ''
          ) || null;
          const decodeText = options.rawText !== true;
          const boardVase = normalizeBoardVase(item.board_vase || [], { decodeText });
          const desc = decodeText ? decodeHtmlEntities(item.description || '') : String(item.description || '');
          const name = decodeText ? decodeHtmlEntities(item.name || 'Untitled Board') : String(item.name || 'Untitled Board');

          const rawOwner = item.owner || {};
          const ownerUsername = rawOwner.username ? String(rawOwner.username).toLowerCase() : null;
          const collaboratorCount = parseCleanMetric(item.collaborator_count || 0);
          const isCollaborative = Boolean(item.is_collaborative || item.collaborative);
          const isGroupBoard = Boolean(isCollaborative || (ownerUsername && ownerUsername !== cleanUser) || collaboratorCount > 0);

          boards.push({
            board_id: boardId,
            name,
            url: boardUrl,
            pin_count: parseCleanMetric(item.pin_count || 0, 0, { preserveCeiling: true, cap: 0 }),
            follower_count: parseCleanMetric(item.follower_count || 0, 0, { preserveCeiling: true, cap: 0 }),
            last_pinned_at: lastPinned,
            board_created_at: boardCreatedAt,
            created_at: boardCreatedAt,
            section_count: sectionCount,
            image_cover_url: coverImg,
            board_vase: boardVase,
            description: desc,
            is_group_board: isGroupBoard,
            owner_username: ownerUsername,
            collaborator_count: collaboratorCount,
            metadata: {
              image_cover_url: coverImg,
              board_vase: boardVase,
              description: desc,
              section_count: sectionCount,
              privacy: item.privacy || 'public',
              is_collaborative: isCollaborative,
              is_group_board: isGroupBoard,
              owner_username: ownerUsername,
              collaborator_count: collaboratorCount
            }
          });
        }
      }

      const rawBookmark = json.resource_response?.bookmark ||
        (Array.isArray(json.resource_response?.bookmarks) ? json.resource_response.bookmarks[0] : null);
      bookmark = (rawBookmark && rawBookmark !== '-end-') ? String(rawBookmark).trim() : null;

      if (consecutiveEmptyPages >= 2 || !bookmark || bookmark === lastSeenBookmark) break;
      lastSeenBookmark = bookmark;

      if (page < pageLimit) {
        const delayMs = options.sleepMs !== undefined ? Math.max(0, Number(options.sleepMs) || 0) : randomJitterMs(250, 450);
        if (delayMs > 0) await sleep(delayMs);
      }
    } catch (err) {
      const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
      if (isBreakerOpen) encounteredRateLimit = true;
      if (page === 1) {
        if (!isBreakerOpen) {
          const unauth = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs: options.timeoutMs, rawText: options.rawText === true, ...breakerOpt });
          if (unauth.ok && Array.isArray(unauth.initial_boards) && unauth.initial_boards.length > 0) {
            return { ok: true, boards: unauth.initial_boards };
          }
        }
        return { ok: false, status: isBreakerOpen ? 429 : 0, rate_limited: isBreakerOpen, error: err.message, boards: [] };
      }
      break;
    }
  }

  if (boards.length === 0 && !encounteredRateLimit) {
    const unauth = await fetchUserProfileUnauth(cleanUser, { dispatcher, signal: options.signal, timeoutMs: options.timeoutMs, rawText: options.rawText === true, ...breakerOpt });
    if (unauth.ok && Array.isArray(unauth.initial_boards) && unauth.initial_boards.length > 0) {
      return { ok: true, boards: unauth.initial_boards };
    }
  }

  return { ok: true, boards };
}

/**
 * Board Feed Resource Client (`BoardFeedResource`, strict ZERO_COOKIE, zero inline retries).
 */
export async function fetchBoardFeedResource(boardId, boardUrl, bookmark = null, _activeCookie = '', options = {}) {
  const cleanId = String(boardId || '').trim();
  if (!cleanId) return { ok: false, error: 'invalid_board_id', pins: [], nextBookmark: null };
  const dispatcher = options.dispatcher || getDefaultDispatcher();

  let srcUrl = String(boardUrl || '').trim();
  if (srcUrl.startsWith('http')) {
    try { srcUrl = new URL(srcUrl).pathname; } catch (_) {}
  }
  if (!srcUrl.startsWith('/')) srcUrl = `/${srcUrl}`;
  if (!srcUrl.endsWith('/')) srcUrl = `${srcUrl}/`;
  srcUrl = encodeHeaderPath(srcUrl) || '/';

  const pathParts = srcUrl.split('/').filter(Boolean);
  const username = pathParts[0] || '';

  const pageSize = Math.max(1, Math.min(250, Math.floor(Number(options.pageSize) || 250)));
  const opts = {
    board_id: cleanId,
    board_url: srcUrl,
    field_set_key: 'grid_item',
    filter_section_pins: true,
    sort: 'default',
    page_size: pageSize
  };
  if (bookmark) opts.bookmarks = [bookmark];

  const url = `https://www.pinterest.com/resource/BoardFeedResource/get/?source_url=${encodeURIComponent(
    srcUrl
  )}&data=${encodeURIComponent(JSON.stringify({ options: opts, context: {} }))}&_=${Date.now()}`;
  const headers = getPinterestXhrHeaders(username, '', { sourceUrl: srcUrl, zone: 'ZERO_COOKIE' });
  const timeoutMs = options.timeoutMs || 8000;
  const breakerOpt = options.circuitBreaker !== undefined ? { circuitBreaker: options.circuitBreaker } : {};

  try {
    const res = await pinterestFetch(url, {
      headers,
      zone: 'ZERO_COOKIE',
      timeoutMs,
      signal: options.signal,
      dispatcher,
      ...breakerOpt
    });

    if (!res.ok) {
      await cancelResponseBody(res);
      return { ok: false, status: res.status, rate_limited: res.status === 429, pins: [], nextBookmark: null };
    }
    const json = await readBoundedResponseJson(res, 4 * 1024 * 1024);
    if (json.resource_response?.status === 'failure' || json.resource_response?.error) {
      const errMsg = json.resource_response?.error?.message || json.resource_response?.message || 'Pinterest resource failure';
      return { ok: false, error: errMsg, pins: [], nextBookmark: null };
    }
    const data = json.resource_response?.data;
    const rawBookmark = json.resource_response?.bookmark ||
      (Array.isArray(json.resource_response?.bookmarks) ? json.resource_response.bookmarks[0] : null);
    const nextBookmark = (rawBookmark && rawBookmark !== '-end-') ? String(rawBookmark).trim() : null;
    const rawList = Array.isArray(data) ? data : (data?.items || data?.pins || data?.results || []);

    const formattedPins = [];
    for (const raw of rawList) {
      const p = formatPin(raw && typeof raw === 'object' ? { ...raw, _source: raw._source || 'BoardFeedResource' } : raw);
      if (p && p.pin_id) formattedPins.push(p);
    }

    return { ok: true, pins: formattedPins, nextBookmark };
  } catch (err) {
    const isBreakerOpen = err?.code === 'CIRCUIT_BREAKER_OPEN';
    return { ok: false, status: isBreakerOpen ? 429 : 0, rate_limited: isBreakerOpen, error: err.message, pins: [], nextBookmark: null };
  }
}
