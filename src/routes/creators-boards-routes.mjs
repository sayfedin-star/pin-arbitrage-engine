/**
 * src/routes/creators-boards-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Boards, Board Details, Board Sections & Latest Pins:
 * - GET /api/creators/boards (supports `sort`: growing_7d | saves_desc | repins_desc | age_asc | pins_desc)
 * - GET / POST /api/creators/board-detail
 * - POST /api/creators/board-detail/sync
 * - GET /api/boards/:boardId/sections
 * - GET /api/creators/:username/latest-pins
 */

import { getCompetitorBoards, getOrSyncBoardDetail } from '../modules/creators/boards-service.mjs';
import { fetchCreatorLatestPinsPidgets, fetchBoardSectionsResource } from '../core/pinterest/index.mjs';
import { sanitizeWireMetadata } from '../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  CLIENT_COOKIE_FORBIDDEN_PAYLOAD,
  hasForbiddenClientCookie,
  resolveWorkspaceCookieForCreators,
  invalidateCreatorsCache,
  checkCreatorOwnership,
  dispatchCreatorFleetSweep,
  guardDirectModeCircuitBreaker,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString
} from './creators-route-helpers.mjs';

const VALID_BOARD_SORTS = new Set(['growing_7d', 'saves_desc', 'repins_desc', 'age_asc', 'pins_desc']);

export async function creatorsBoardsRoutesPlugin(app) {
  // 1. GET /api/creators/boards (tenant-guarded)
  app.get('/api/creators/boards', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const resolved = resolveCreatorTarget(null, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const idOrUser = resolved.target;
    if (idOrUser === '') return jsonResponse({ error: 'competitor_id or username is required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid, { allowDefaultUnowned: true });
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const canonicalTarget = own.owned?.id || idOrUser;
    const canonicalUser = own.owned?.username || '';

    const rawSort = String(searchParams.get('sort') || 'pins_desc').trim().toLowerCase();
    const sort = VALID_BOARD_SORTS.has(rawSort) ? rawSort : 'pins_desc';

    const cacheKey = buildCanonicalCacheKey('creators:boards', {
      workspace_id: numericWid,
      idOrUser: canonicalTarget,
      username: canonicalUser,
      sort
    });
    try {
      const boardsData = await getCachedOrFetch(cacheKey, async () => {
        const boards = await getCompetitorBoards(sql, canonicalTarget, { username: canonicalUser, sort });
        return { success: true, sort, boards };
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

  // 2. GET /api/creators/board-detail ([INVARIANT: READ-ONLY-GET-SAFE], tenant-guarded)
  app.get('/api/creators/board-detail', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const resolved = resolveCreatorTarget(null, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const username = resolved.target;
    if (username === '') return jsonResponse({ error: 'username and board are required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid, { allowDefaultUnowned: true });
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const boardRes = resolveExplicitNonEmptyString(null, searchParams, ['board', 'board_name', 'slug', 'board_slug'], 'board');
    if (!boardRes.ok) return jsonResponse(boardRes.payload, boardRes.status);
    if (!boardRes.present) return jsonResponse({ error: 'username and board are required' }, 400);
    const board = boardRes.value;
    try {
      const boardData = await getOrSyncBoardDetail(sql, own.owned?.username || username, board, {
        forceRefresh: false,
        allowScrape: false,
        readOnly: true
      });
      return jsonResponse({ success: true, board: boardData }, 200, 60);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 3. POST /api/creators/board-detail & POST /api/creators/board-detail/sync (tenant-guarded + Zero-VPS-Egress fleet dispatch)
  async function handleBoardDetailSync(request, reply) {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    let body = {};
    try { body = await request.json(); } catch (_) {}
    if (hasForbiddenClientCookie(body)) return jsonResponse(CLIENT_COOKIE_FORBIDDEN_PAYLOAD, 400);
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    const username = resolved.target;
    if (username === '') return jsonResponse({ error: 'username and board are required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const boardRes = resolveExplicitNonEmptyString(body, searchParams, ['board', 'board_name', 'slug', 'board_slug'], 'board');
    if (!boardRes.ok) return jsonResponse(boardRes.payload, boardRes.status);
    if (!boardRes.present) return jsonResponse({ error: 'username and board are required' }, 400);
    const board = boardRes.value;
    if (body?.execution_mode !== 'direct') {
      return dispatchCreatorFleetSweep(env, {
        owned: own.owned,
        fallbackTarget: own.owned?.username || username,
        targetBoards: String(board),
        numericWid,
        modeLabel: 'board-detail'
      });
    }
    if (await guardDirectModeCircuitBreaker(env, reply)) return;
    try {
      const wsCookie = await resolveWorkspaceCookieForCreators(sql, numericWid, env);
      const boardData = await getOrSyncBoardDetail(sql, own.owned?.username || username, board, {
        forceRefresh: true,
        allowScrape: true,
        readOnly: false,
        cookie: wsCookie,
        workspaceId: numericWid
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
      const safeSections = Array.isArray(res.sections)
        ? sanitizeWireMetadata(res.sections, { parseJson: false })
        : [];
      return jsonResponse({
        ok: res.ok,
        board_id: boardId,
        sections: safeSections,
        count: safeSections.length,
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
      const safeUser = res.user && typeof res.user === 'object'
        ? sanitizeWireMetadata(res.user, { parseJson: false })
        : { username };
      const safePins = Array.isArray(res.pins)
        ? sanitizeWireMetadata(res.pins, { parseJson: false })
        : [];
      return jsonResponse({
        ok: res.ok,
        user: safeUser,
        pins: safePins,
        count: safePins.length,
        ...(res.error ? { error: redactSecrets(res.error) } : {})
      }, res.ok ? 200 : 502);
    } catch (err) {
      return jsonResponse({ ok: false, error: redactSecrets(err.message), user: { username }, pins: [] }, 500);
    }
  });
}
