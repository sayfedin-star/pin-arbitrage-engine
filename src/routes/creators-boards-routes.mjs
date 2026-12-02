/**
 * src/routes/creators-boards-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Boards, Board Details, Board Sections & Latest Pins:
 * - GET /api/creators/boards
 * - GET / POST /api/creators/board-detail
 * - POST /api/creators/board-detail/sync
 * - GET /api/boards/:boardId/sections
 * - GET /api/creators/:username/latest-pins
 */

import { getCompetitorBoards, getOrSyncBoardDetail } from '../modules/creators/boards-service.mjs';
import { fetchCreatorLatestPinsPidgets, fetchBoardSectionsResource } from '../core/pinterest/index.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../modules/workspaces/context.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  redactSecrets
} from '../http/security-and-response.mjs';

const CLIENT_COOKIE_FORBIDDEN_PAYLOAD = {
  ok: false,
  error: 'CLIENT_COOKIE_FORBIDDEN',
  message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.'
};

function hasForbiddenClientCookie(body) {
  return Boolean(body && body.cookie !== undefined && String(body.cookie).trim() !== '');
}

async function invalidateCreatorsCache(workspaceId) {
  const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
  invalidateFolderCache(null, numericWid);
  await Promise.all([
    Promise.resolve(invalidateEdgeCache('creators')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('folders')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('pinarchive')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('topics')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('settings')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('domains:leaderboard')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('domains:dossier')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${numericWid}:search:autocomplete`)).catch(() => {}),
    Promise.resolve(invalidateGlobalPulseCache(numericWid)).catch(() => {})
  ]);
}

export async function creatorsBoardsRoutesPlugin(app) {
  // 1. GET /api/creators/boards
  app.get('/api/creators/boards', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const username = searchParams.get('username') || searchParams.get('account');
    const competitorId = searchParams.get('competitor_id') || searchParams.get('id');
    const idOrUser = username || competitorId;
    if (!idOrUser) return jsonResponse({ error: 'competitor_id or username is required' }, 400);

    const cacheKey = buildCanonicalCacheKey('creators:boards', {
      workspace_id: workspaceId,
      idOrUser,
      username: username || ''
    });
    try {
      const boardsData = await getCachedOrFetch(cacheKey, async () => {
        const boards = await getCompetitorBoards(sql, idOrUser, { username });
        return { success: true, boards };
      }, 30000, 60000);
      return jsonResponse(boardsData, 200, 30);
    } catch (err) {
      console.error('[CreatorsRoute.GET /boards] DB error:', err?.message || err);
      return jsonResponse({
        success: false,
        error: 'DB_UNAVAILABLE',
        degraded: true,
        message: 'Competitor boards temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 2. GET /api/creators/board-detail ([INVARIANT: READ-ONLY-GET-SAFE])
  app.get('/api/creators/board-detail', async (request) => {
    const { sql, searchParams } = request.paeApi;
    const username = searchParams.get('username') || searchParams.get('account') || searchParams.get('id');
    const board = searchParams.get('board') || searchParams.get('board_name') || searchParams.get('slug') || searchParams.get('board_slug');
    if (!username || !board) return jsonResponse({ error: 'username and board are required' }, 400);
    try {
      const boardData = await getOrSyncBoardDetail(sql, username, board, {
        forceRefresh: false,
        allowScrape: false,
        readOnly: true
      });
      return jsonResponse({ success: true, board: boardData }, 200, 60);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 3. POST /api/creators/board-detail & POST /api/creators/board-detail/sync
  async function handleBoardDetailSync(request) {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    let body = {};
    try { body = await request.json(); } catch (_) {}
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const username = body.username || body.account || body.id || searchParams.get('username') || searchParams.get('account') || searchParams.get('id');
    const board = body.board || body.board_name || body.slug || searchParams.get('board') || searchParams.get('board_name') || searchParams.get('slug');
    if (!username || !board) return jsonResponse({ error: 'username and board are required' }, 400);
    try {
      const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
      const resolved = await resolveActivePinterestCookie(sql, { workspaceId: numericWid, env })
        .catch(() => ({ rawCookie: '' }));
      const wsCookie = resolved?.rawCookie || '';
      const boardData = await getOrSyncBoardDetail(sql, username, board, {
        forceRefresh: true,
        allowScrape: true,
        readOnly: false,
        cookie: wsCookie,
        workspaceId
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, board: boardData }, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, 500);
    }
  }
  app.post('/api/creators/board-detail', handleBoardDetailSync);
  app.post('/api/creators/board-detail/sync', handleBoardDetailSync);

  // 4. GET /api/boards/:boardId/sections
  app.get('/api/boards/:boardId/sections', async (request) => {
    const { searchParams } = request.paeApi;
    const boardId = String(request.params?.boardId || '').trim();
    if (!boardId) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST', message: 'boardId is required' }, 400);
    }
    try {
      const username = searchParams.get('username') || '';
      const boardSlug = searchParams.get('slug') || searchParams.get('board') || '';
      const res = await fetchBoardSectionsResource(boardId, username, boardSlug);
      return jsonResponse({
        ok: res.ok,
        board_id: boardId,
        sections: res.sections || [],
        count: (res.sections || []).length,
        ...(res.error ? { error: redactSecrets(res.error) } : {})
      }, res.ok ? 200 : 502, res.ok ? 21600 : 0);
    } catch (err) {
      return jsonResponse({ ok: false, error: redactSecrets(err.message), board_id: boardId, sections: [] }, 500, 0);
    }
  });

  // 5. GET /api/creators/:username/latest-pins
  app.get('/api/creators/:username/latest-pins', async (request) => {
    const username = String(request.params?.username || '').trim();
    if (!username) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST', message: 'username is required' }, 400);
    }
    try {
      const res = await fetchCreatorLatestPinsPidgets(username);
      return jsonResponse({
        ok: res.ok,
        user: res.user || { username },
        pins: res.pins || [],
        count: (res.pins || []).length,
        ...(res.error ? { error: redactSecrets(res.error) } : {})
      }, res.ok ? 200 : 502);
    } catch (err) {
      return jsonResponse({ ok: false, error: redactSecrets(err.message), user: { username }, pins: [] }, 500);
    }
  });
}
