/**
 * src/routes/creators-boards-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Boards, Board Details, Board Sections & Latest Pins:
 * - GET /api/creators/boards (supports `sort`: growing_7d | saves_desc | repins_desc | age_asc | pins_desc)
 * - GET /api/creators/board-detail
 * - GET /api/boards/:boardId/sections
 * - GET /api/creators/:username/latest-pins
 * - GET /api/creators/:username/boards/:boardId/latest-pins
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { getCompetitorBoards, getOrSyncBoardDetail } from '../modules/creators/boards-service.mjs';
import { syncCompetitorBoardsMetadata } from '../modules/creators/boards-metadata-sync.mjs';
import {
  fetchCreatorLatestPinsPidgets,
  fetchBoardPinsPidgets,
  fetchBoardSectionsResource
} from '../core/pinterest/index.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata } from '../domain/wire-sanitizer.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { admitQuickPeekCreator } from '../modules/creators/quick-peek-admission.mjs';
import {
  resolveQuickPeekCreatorMetadata,
  annotateQuickPeekPins
} from '../modules/creators/quick-peek-metadata.mjs';
import { workspaceOwnsCreatorSql } from '../modules/workspaces/ownership-sql.mjs';
import { creatorHasFullSweepModeSql } from '../modules/creators/creator-velocity-anchor-sql.mjs';
import { FULL_SWEEP_REQUIRED_PAYLOAD } from './creators-dispatch-helpers.mjs';
import {
  apiOk,
  apiError,
  clampLimit,
  checkPinterestCircuitBreaker,
  jsonResponse,
  buildCanonicalCacheKey,
  redactSecrets,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../domain/normalizers.mjs';
import {
  checkCreatorOwnership,
  getCreatorCachedOrFetch,
  guardDirectModeCircuitBreaker,
  invalidateCreatorsCache,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString
} from './creators-route-helpers.mjs';

const VALID_BOARD_SORTS = new Set(['growing_7d', 'saves_desc', 'repins_desc', 'age_asc', 'pins_desc']);

function resolveBoardTargetFromRow(boardRow, fallbackUsername = '', querySlug = '') {
  let boardOwner = '';
  let boardSlug = '';
  const rawUrl = String(boardRow?.url || '').trim();
  if (rawUrl) {
    const pathPart = /^https?:\/\//i.test(rawUrl)
      ? (() => { try { return new URL(rawUrl).pathname; } catch (_) { return ''; } })()
      : rawUrl.split(/[?#]/)[0];
    const parts = pathPart.split('/').filter(Boolean);
    if (parts.length >= 2) {
      boardOwner = normalizePinterestUsername(parts[0]);
      boardSlug = parts[1];
    } else if (parts.length === 1 && !/^https?:/i.test(rawUrl)) {
      boardSlug = parts[0];
    }
  }
  if (!boardOwner) {
    let meta = boardRow?.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = null; } }
    boardOwner = normalizePinterestUsername(meta?.owner_username || '') || normalizePinterestUsername(fallbackUsername) || String(fallbackUsername || '').trim().toLowerCase();
  }
  if (!boardSlug) {
    const explicit = String(querySlug || '').trim().split(/[?#]/)[0];
    const parts = explicit ? explicit.split('/').filter(Boolean) : [];
    if (parts.length >= 2) boardSlug = parts[1];
    else if (parts.length === 1) boardSlug = parts[0];
  }
  if (!boardSlug) {
    const name = decodeHtmlEntities(String(boardRow?.name || '')).trim().toLowerCase();
    boardSlug = name ? name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') : '';
  }
  return { boardOwner, boardSlug };
}

function paginateBoards(allBoards, page = 1, limit = 10) {
  const list = Array.isArray(allBoards) ? allBoards : [];
  const total = list.length;
  const start = (page - 1) * limit;
  return {
    boards: list.slice(start, start + limit),
    total,
    page,
    limit,
    total_pages: Math.max(1, Math.ceil(total / limit))
  };
}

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
    const limit = clampLimit(searchParams.get('limit'), 10, 100);
    const page = Math.max(1, parseInt(searchParams.get('page'), 10) || 1);

    const cacheKey = buildCanonicalCacheKey('creators:boards', {
      workspace_id: numericWid,
      idOrUser: canonicalTarget,
      username: canonicalUser,
      sort,
      page,
      limit,
      has_full_sweep: hasFullSweep
    });
    const bypass = searchParams.get('bypass_cache') === '1' || searchParams.get('refresh') === 'true' || searchParams.has('_t');
    try {
      const boardsData = await getCreatorCachedOrFetch(cacheKey, async () => {
        const allBoards = await getCompetitorBoards(sql, canonicalTarget, {
          username: canonicalUser,
          sort,
          workspaceId: numericWid,
          hasFullSweep
        });
        return { success: true, sort, ...paginateBoards(allBoards, page, limit) };
      }, { ttlMs: 30000, staleMs: 60000, forceRefresh: bypass });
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

  // 1b. POST /api/creators/boards/sync-metadata (zero-cookie public boards baseline/delta sync — never upgrades to full_sweep, never returns 403, never leaks competitor_board_pins/latest-pins)
  app.post('/api/creators/boards/sync-metadata', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    if (resolved.target === '') return apiError('BAD_REQUEST', 'competitor_id or username is required', 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);

    if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;

    const canonicalId = own.owned?.id || null;
    const canonicalUser = normalizePinterestUsername(own.owned?.username || resolved.username) || '';
    const hasFullSweep = own.owned?.hasFullSweep === true;
    const rawSort = String(body?.sort || searchParams.get('sort') || 'pins_desc').trim().toLowerCase();
    const sort = VALID_BOARD_SORTS.has(rawSort) ? rawSort : 'pins_desc';
    const rawMaxPages = body?.max_pages ?? body?.maxPages ?? null;

    try {
      const syncRes = await syncCompetitorBoardsMetadata(sql, {
        competitorId: canonicalId,
        username: canonicalUser,
        maxPages: rawMaxPages,
        autoCreate: true
      });
      if (!syncRes?.ok) {
        if (syncRes?.rate_limited || syncRes?.status === 429 || syncRes?.status === 403) {
          await tripPinterestCircuitBreaker(env, `HTTP ${syncRes.status || 429} in /api/creators/boards/sync-metadata`, 900, 'www').catch(() => {});
        }
        const failStatus = syncRes?.status === 429 || syncRes?.rate_limited ? 429 : 502;
        return apiError(
          failStatus === 429 ? 'PINTEREST_RATE_LIMITED' : 'BOARDS_METADATA_SYNC_FAILED',
          redactSecrets(syncRes?.error || 'Failed to sync public board metadata.'),
          failStatus
        );
      }
      await invalidateCreatorsCache(numericWid);
      const boards = await getCompetitorBoards(sql, syncRes.competitor_id || canonicalId || canonicalUser, {
        username: syncRes.username || canonicalUser,
        sort,
        workspaceId: numericWid,
        hasFullSweep
      });
      return apiOk({
        competitor_id: syncRes.competitor_id,
        username: syncRes.username,
        has_full_sweep: hasFullSweep,
        is_baseline: Boolean(syncRes.is_baseline),
        fetched_count: Number(syncRes.fetched_count || 0),
        synced_count: Number(syncRes.synced_count || 0),
        new_boards_count: Number(syncRes.new_boards_count || 0),
        sort,
        boards
      }, 200, 0);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return apiError('BOARDS_METADATA_SYNC_ERROR', redactSecrets(err?.message || String(err)), 500);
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
    const isPreview = searchParams.get('preview') === '1' || searchParams.get('preview') === 'true';
    if (!isPreview && own.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
    const boardRes = resolveExplicitNonEmptyString(null, searchParams, ['board', 'board_name', 'slug', 'board_slug'], 'board');
    if (!boardRes.ok) return jsonResponse(boardRes.payload, boardRes.status);
    if (!boardRes.present) return jsonResponse({ error: 'username and board are required' }, 400);
    const board = boardRes.value;
    try {
      const boardData = await getOrSyncBoardDetail(sql, own.owned?.username || username, board, {
        forceRefresh: false,
        allowScrape: false,
        readOnly: true,
        preview: isPreview,
        workspaceId: numericWid,
        hasFullSweep: own.owned?.hasFullSweep === true
      });
      return jsonResponse({ success: true, ...(isPreview && own.owned?.hasFullSweep !== true ? { preview_only: true } : {}), board: boardData }, 200, 60);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      const st = err?.status === 403 || err?.status === 404 ? err.status : 500;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, st);
    }
  });

  // 3. GET /api/boards/:boardId/sections (workspace-owned + host-accurate 'www' circuit breaker)
  app.get('/api/boards/:boardId/sections', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const boardId = String(request.params?.boardId || '').trim();
    if (!boardId) {
      return apiError('BAD_REQUEST', 'boardId is required', 400);
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const requestedUser = normalizePinterestUsername(searchParams.get('username') || '');
    let ownerRow = null;
    if (requestedUser) {
      const ownByUser = await checkCreatorOwnership(
        sql,
        { ok: true, target: requestedUser, username: requestedUser, competitorId: null },
        numericWid
      );
      if (!ownByUser.ok) return jsonResponse(ownByUser.payload, ownByUser.status);
      if (ownByUser.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
      const ownedCompId = Number(ownByUser.owned?.id);
      if (typeof sql === 'function' && Number.isInteger(ownedCompId) && ownedCompId > 0) {
        const [row] = await sql`
          SELECT cb.board_id, cb.competitor_id, cp.username
          FROM competitor_boards cb
          JOIN competitor_profiles cp ON cp.id = cb.competitor_id
          WHERE cb.board_id = ${boardId}
            AND cb.competitor_id = ${ownedCompId}
            AND ${creatorHasFullSweepModeSql(sql, numericWid, 'cp')}
          LIMIT 1;
        `;
        ownerRow = row || null;
      }
      if (!ownerRow?.competitor_id || ownerRow.has_full_sweep === false) {
        return apiError('NOT_FOUND', 'Board not found in current workspace', 404);
      }
    } else {
      if (typeof sql === 'function') {
        const [row] = await sql`
          SELECT cb.board_id, cb.competitor_id, cp.username
          FROM competitor_boards cb
          JOIN competitor_profiles cp ON cp.id = cb.competitor_id
          WHERE cb.board_id = ${boardId}
            AND ${workspaceOwnsCreatorSql(sql, numericWid, 'cp')}
            AND ${creatorHasFullSweepModeSql(sql, numericWid, 'cp')}
          ORDER BY cb.id ASC
          LIMIT 1;
        `;
        ownerRow = row || null;
      }
      if (!ownerRow?.competitor_id || ownerRow.has_full_sweep === false) {
        return apiError('NOT_FOUND', 'Board not found in current workspace', 404);
      }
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
      if (res.ok) {
        return apiOk({
          board_id: boardId,
          sections: safeSections,
          count: safeSections.length
        }, 200, 21600);
      }
      return apiError(
        'BOARD_SECTIONS_FETCH_FAILED',
        res.error || 'Failed to fetch board sections.',
        502,
        { board_id: boardId, sections: safeSections, count: safeSections.length }
      );
    } catch (err) {
      return apiError('BOARD_SECTIONS_ERROR', redactSecrets(err.message), 500, { board_id: boardId, sections: [] });
    }
  });

  // 4. GET /api/creators/:username/latest-pins (Sub-3ms indexed Quick Peek 50 admission + host-accurate 'pidgets' CB)
  app.get('/api/creators/:username/latest-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const rawUsername = String(request.params?.username || '').trim();
    const cleanUser = normalizePinterestUsername(rawUsername);
    if (!cleanUser) {
      return apiError('BAD_REQUEST', 'username is required', 400);
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const limit = clampLimit(searchParams.get('limit'), 50, 50);
    const pinId = String(searchParams.get('pin_id') || '').trim();
    const domain = String(searchParams.get('domain') || '').trim();

    const admission = await admitQuickPeekCreator(sql, {
      workspaceId: numericWid,
      username: cleanUser,
      pinId,
      domain
    });
    if (!admission.admitted) {
      return apiError(admission.error || 'NOT_FOUND', admission.message || 'Creator not found in current workspace', admission.status || 404);
    }

    if (await guardDirectModeCircuitBreaker(env, reply, 'pidgets')) return;

    try {
      const resolvedUsername = admission.username || cleanUser;
      const wwwCb = await checkPinterestCircuitBreaker(env, 'www').catch(() => null);
      const res = await fetchCreatorLatestPinsPidgets(resolvedUsername, {
        skipRss: Boolean(wwwCb?.active)
      });
      if (res?.status === 429 || res?.status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/creators/:username/latest-pins`, 900, 'pidgets').catch(() => {});
      }
      if (res?.rss_status === 429 || res?.rss_status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.rss_status} RSS in /api/creators/:username/latest-pins`, 900, 'www').catch(() => {});
      }
      const safeUser = res.user && typeof res.user === 'object'
        ? sanitizeWireMetadata(res.user, { parseJson: false })
        : { username: resolvedUsername };
      const [meta, safePins] = await Promise.all([
        resolveQuickPeekCreatorMetadata(sql, {
          admission,
          widgetUser: safeUser,
          probePublicHeader: !admission.is_enrolled_competitor && !wwwCb?.active,
          onWwwRateLimit: (r) => tripPinterestCircuitBreaker(env, `HTTP ${r?.status || 429} UserResource in /api/creators/:username/latest-pins`, 900, 'www').catch(() => {})
        }),
        annotateQuickPeekPins(sql, res.pins, {
          workspaceId: numericWid,
          competitorId: admission.competitor_id,
          limit
        })
      ]);
      if (res.ok) {
        return apiOk({
          ...meta,
          user: safeUser,
          pins: safePins,
          count: safePins.length,
          limit
        }, 200, 30);
      }
      const failStatus = res?.status === 429 ? 429 : 502;
      return apiError(
        failStatus === 429 ? 'PINTEREST_RATE_LIMITED' : 'LATEST_PINS_FETCH_FAILED',
        res.error || 'Failed to fetch latest pins.',
        failStatus,
        { ...meta, user: safeUser, pins: safePins, count: safePins.length, limit }
      );
    } catch (err) {
      return apiError('LATEST_PINS_ERROR', redactSecrets(err.message), 500, { user: { username: cleanUser }, pins: [] });
    }
  });

  // 5. GET /api/creators/:username/boards/:boardId/latest-pins (read-only zero-cookie Pidgets board preview)
  app.get('/api/creators/:username/boards/:boardId/latest-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const cleanUser = normalizePinterestUsername(String(request.params?.username || '').trim());
    const boardId = String(request.params?.boardId || '').trim();
    if (!cleanUser || !boardId) {
      return apiError('BAD_REQUEST', 'username and boardId are required', 400);
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const own = await checkCreatorOwnership(sql, {
      ok: true,
      target: cleanUser,
      username: cleanUser,
      competitorId: null
    }, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);

    const ownedCompId = Number(own.owned?.id);
    if (!Number.isInteger(ownedCompId) || ownedCompId <= 0) {
      return apiError('NOT_FOUND', 'Board not found for creator in current workspace', 404);
    }

    const boardRows = await sql`
      SELECT cb.id, cb.board_id, cb.competitor_id, cb.name, cb.url, cb.pin_count, cb.follower_count, cb.metadata
      FROM competitor_boards cb
      WHERE cb.board_id = ${boardId} AND cb.competitor_id = ${ownedCompId}
      LIMIT 1;
    `;
    const boardRow = Array.isArray(boardRows) ? (boardRows[0] || null) : null;
    if (!boardRow) {
      return apiError('NOT_FOUND', 'Board not found for creator in current workspace', 404);
    }

    if (await guardDirectModeCircuitBreaker(env, reply, 'pidgets')) return;

    try {
      const { boardOwner, boardSlug } = resolveBoardTargetFromRow(
        boardRow,
        own.owned?.username || cleanUser,
        searchParams.get('slug') || ''
      );
      if (!boardOwner || !boardSlug) {
        return apiError('BAD_REQUEST', 'Board slug could not be resolved for preview', 400);
      }
      const res = await fetchBoardPinsPidgets(boardOwner, boardSlug);
      if (res?.status === 429 || res?.status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/creators/:username/boards/:boardId/latest-pins`, 900, 'pidgets').catch(() => {});
      }
      const safePidgetsBoard = res.board && typeof res.board === 'object'
        ? sanitizeWireMetadata(res.board, { parseJson: false })
        : {};
      const safeBoard = {
        ...safePidgetsBoard,
        board_id: String(boardRow.board_id || safePidgetsBoard.board_id || boardId),
        name: decodeHtmlEntities(String(safePidgetsBoard.name || boardRow.name || '')).trim(),
        url: sanitizeHttpUrl(String(safePidgetsBoard.url || boardRow.url || ''), { allowRelative: true }) || null,
        pin_count: Number(safePidgetsBoard.pin_count ?? boardRow.pin_count ?? 0),
        follower_count: Number(safePidgetsBoard.follower_count ?? boardRow.follower_count ?? 0)
      };
      const safePins = await annotateQuickPeekPins(sql, res.pins, {
        workspaceId: numericWid,
        competitorId: ownedCompId,
        limit: clampLimit(searchParams.get('limit'), 50, 50)
      });
      if (res.ok) {
        return apiOk({
          board: safeBoard,
          pins: safePins,
          count: safePins.length
        }, 200, 30);
      }
      const failStatus = res?.status === 429 ? 429 : 502;
      return apiError(
        failStatus === 429 ? 'PINTEREST_RATE_LIMITED' : 'BOARD_LATEST_PINS_FETCH_FAILED',
        res.error || 'Failed to fetch board latest pins.',
        failStatus,
        { board: safeBoard, pins: safePins, count: safePins.length }
      );
    } catch (err) {
      return apiError('BOARD_LATEST_PINS_ERROR', redactSecrets(err.message), 500, { board: { board_id: boardId }, pins: [], count: 0 });
    }
  });
}
