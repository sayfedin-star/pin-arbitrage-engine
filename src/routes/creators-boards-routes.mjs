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
import { queryWorkspaceOwnedPinIds } from '../modules/workspaces/ownership-sql.mjs';
import { FULL_SWEEP_REQUIRED_PAYLOAD, assertFullSweepOrUpgrade } from './creators-dispatch-helpers.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  redactSecrets,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import { normalizePinterestUsername } from '../domain/normalizers.mjs';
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
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const canonicalTarget = own.owned?.id || idOrUser;
    const canonicalUser = own.owned?.username || '';
    const hasFullSweep = own.owned?.hasFullSweep === true;

    const rawSort = String(searchParams.get('sort') || 'pins_desc').trim().toLowerCase();
    const sort = VALID_BOARD_SORTS.has(rawSort) ? rawSort : 'pins_desc';

    const cacheKey = buildCanonicalCacheKey('creators:boards', {
      workspace_id: numericWid,
      idOrUser: canonicalTarget,
      username: canonicalUser,
      sort,
      has_full_sweep: hasFullSweep
    });
    try {
      const boardsData = await getCachedOrFetch(cacheKey, async () => {
        const boards = await getCompetitorBoards(sql, canonicalTarget, {
          username: canonicalUser,
          sort,
          workspaceId: numericWid,
          hasFullSweep
        });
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
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    if (own.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
    const boardRes = resolveExplicitNonEmptyString(null, searchParams, ['board', 'board_name', 'slug', 'board_slug'], 'board');
    if (!boardRes.ok) return jsonResponse(boardRes.payload, boardRes.status);
    if (!boardRes.present) return jsonResponse({ error: 'username and board are required' }, 400);
    const board = boardRes.value;
    try {
      const boardData = await getOrSyncBoardDetail(sql, own.owned?.username || username, board, {
        forceRefresh: false,
        allowScrape: false,
        readOnly: true,
        workspaceId: numericWid,
        hasFullSweep: true
      });
      return jsonResponse({ success: true, board: boardData }, 200, 60);
    } catch (err) {
      const st = err?.status === 403 || err?.status === 404 ? err.status : 500;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, st);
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
    const sweepGate = await assertFullSweepOrUpgrade(sql, {
      owned: own.owned,
      body,
      workspaceId: numericWid,
      crawlMode: 'sharded_boards'
    });
    if (!sweepGate.ok) return sweepGate.response;
    if (sweepGate.upgraded) await invalidateCreatorsCache(numericWid);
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
        workspaceId: numericWid,
        hasFullSweep: true
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, board: boardData }, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, 500);
    }
  }
  app.post('/api/creators/board-detail', handleBoardDetailSync);
  app.post('/api/creators/board-detail/sync', handleBoardDetailSync);

  // 4. GET /api/boards/:boardId/sections (workspace-owned + host-accurate 'www' circuit breaker)
  app.get('/api/boards/:boardId/sections', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const boardId = String(request.params?.boardId || '').trim();
    if (!boardId) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST', message: 'boardId is required' }, 400);
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const requestedUser = normalizePinterestUsername(searchParams.get('username') || '');
    let ownerRow = null;
    if (typeof sql === 'function') {
      const [row] = await sql`
        SELECT cb.board_id, cb.competitor_id, cp.username
        FROM competitor_boards cb
        JOIN competitor_profiles cp ON cp.id = cb.competitor_id
        WHERE cb.board_id = ${boardId}
        LIMIT 1;
      `;
      ownerRow = row || null;
    }
    if (!ownerRow?.competitor_id) {
      if (!requestedUser) {
        return jsonResponse({ ok: false, error: 'NOT_FOUND', message: 'Board not found in current workspace' }, 404);
      }
      const ownByUser = await checkCreatorOwnership(sql, { ok: true, target: requestedUser, username: requestedUser, competitorId: null }, numericWid);
      if (!ownByUser.ok) return jsonResponse(ownByUser.payload, ownByUser.status);
      if (ownByUser.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
    } else {
      const own = await checkCreatorOwnership(sql, {
        ok: true,
        target: Number(ownerRow.competitor_id),
        competitorId: Number(ownerRow.competitor_id),
        username: normalizePinterestUsername(ownerRow.username || '')
      }, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      if (requestedUser && normalizePinterestUsername(ownerRow.username || '') !== requestedUser) {
        return jsonResponse({ ok: false, error: 'NOT_FOUND', message: 'Board not found for creator in current workspace' }, 404);
      }
      if (own.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
    }

    if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;

    try {
      const username = normalizePinterestUsername(ownerRow?.username || requestedUser || '');
      const boardSlug = searchParams.get('slug') || searchParams.get('board') || '';
      const res = await fetchBoardSectionsResource(boardId, username, boardSlug);
      if (res?.status === 429 || res?.status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/boards/:boardId/sections`, 900, 'www').catch(() => {});
      }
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

  // 5. GET /api/creators/:username/latest-pins (workspace-owned + host-accurate 'pidgets' circuit breaker)
  app.get('/api/creators/:username/latest-pins', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const rawUsername = String(request.params?.username || '').trim();
    const cleanUser = normalizePinterestUsername(rawUsername);
    if (!cleanUser) {
      return jsonResponse({ ok: false, error: 'BAD_REQUEST', message: 'username is required' }, 400);
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, {
      ok: true,
      target: cleanUser,
      username: cleanUser,
      competitorId: null
    }, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);

    if (await guardDirectModeCircuitBreaker(env, reply, 'pidgets')) return;

    try {
      const resolvedUsername = own.owned?.username || cleanUser;
      const res = await fetchCreatorLatestPinsPidgets(resolvedUsername);
      if (res?.status === 429 || res?.status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/creators/:username/latest-pins`, 900, 'pidgets').catch(() => {});
      }
      const safeUser = res.user && typeof res.user === 'object'
        ? sanitizeWireMetadata(res.user, { parseJson: false })
        : { username: resolvedUsername };
      const rawSafePins = Array.isArray(res.pins)
        ? sanitizeWireMetadata(res.pins, { parseJson: false })
        : [];
      const candidateIds = rawSafePins
        .map((p) => String(p?.id ?? p?.pin_id ?? '').trim())
        .filter(Boolean);
      const ownedPinIds = (typeof sql === 'function' && candidateIds.length > 0)
        ? await queryWorkspaceOwnedPinIds(sql, candidateIds, numericWid)
        : new Set();
      const safePins = rawSafePins.map((p) => {
        const pid = String(p?.id ?? p?.pin_id ?? '').trim();
        return (p && typeof p === 'object') ? { ...p, in_workspace_db: pid ? ownedPinIds.has(pid) : false } : p;
      });
      return jsonResponse({
        ok: res.ok,
        user: safeUser,
        pins: safePins,
        count: safePins.length,
        ...(res.error ? { error: redactSecrets(res.error) } : {})
      }, res.ok ? 200 : 502);
    } catch (err) {
      return jsonResponse({ ok: false, error: redactSecrets(err.message), user: { username: cleanUser }, pins: [] }, 500);
    }
  });
}
