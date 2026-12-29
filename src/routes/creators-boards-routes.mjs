/**
 * src/routes/creators-boards-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Boards, Board Details, Board Sections & Latest Pins:
 * - GET /api/creators/boards (supports `sort`: growing_7d | saves_desc | repins_desc | age_asc | pins_desc)
 * - POST /api/creators/boards/sync-metadata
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
import { getPinterestCircuitBreaker } from '../lib/circuit-breaker.mjs';
import { sanitizeHttpUrl, sanitizeWireMetadata } from '../domain/wire-sanitizer.mjs';
import { admitQuickPeekCreator } from '../modules/creators/quick-peek-admission.mjs';
import { resolveQuickPeekCreatorMetadata, annotateQuickPeekPins } from '../modules/creators/quick-peek-metadata.mjs';
import { workspaceOwnsCreatorSql } from '../modules/workspaces/ownership-sql.mjs';
import { creatorHasFullSweepModeSql } from '../modules/creators/creator-velocity-anchor-sql.mjs';
import { FULL_SWEEP_REQUIRED_PAYLOAD } from './creators-dispatch-helpers.mjs';
import {
  apiOk,
  apiError,
  clampLimit,
  checkPinterestCircuitBreaker,
  guardDirectModeCircuitBreaker,
  jsonResponse,
  buildCanonicalCacheKey,
  redactSecrets,
  tripPinterestCircuitBreaker
} from '../http/security-and-response.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../domain/normalizers.mjs';
import {
  checkCreatorOwnership,
  getCreatorCachedOrFetch,
  invalidateCreatorsCache,
  paginateBoardsList,
  resolveBoardTargetFromRow,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString
} from './creators-route-helpers.mjs';
import {
  isBypassCacheQuery,
  resolveEffectiveWorkspaceId,
  sendDbUnavailableDegraded
} from './route-helpers.mjs';
import { boundPageParam } from './route-bounds-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { CREATOR_BOARDS_200_SCHEMA } from './schemas/creators-related-schemas.mjs';

const VALID_BOARD_SORTS = new Set(['growing_7d', 'saves_desc', 'repins_desc', 'age_asc', 'pins_desc']);

function normalizeBoardSort(raw) {
  const s = String(raw || 'pins_desc').trim().toLowerCase();
  return VALID_BOARD_SORTS.has(s) ? s : 'pins_desc';
}

function sendPidgetsFetchResult(res, { okPayload, failCode, failMessage }) {
  if (res.ok) return apiOk(okPayload, 200, 30);
  const failStatus = res?.status === 429 ? 429 : 502;
  const retryAfter = Number(res?.retryAfter ?? res?.retry_after);
  const pidgetsBreaker = getPinterestCircuitBreaker('pidgets');
  const remMs = Number(pidgetsBreaker?.getRemainingCooldownMs?.() ?? 0);
  const breakerRa = (Number.isFinite(remMs) && remMs > 0) ? Math.max(1, Math.ceil(remMs / 1000)) : null;
  const parsedRa = (Number.isFinite(retryAfter) && retryAfter > 0) ? Math.max(1, Math.ceil(retryAfter)) : null;
  const cleanRa = failStatus === 429
    ? (pidgetsBreaker?.isOpen?.() ? (breakerRa ?? parsedRa ?? 600) : (parsedRa ?? breakerRa ?? 600))
    : null;
  const extra = cleanRa !== null ? { ...okPayload, retry_after: cleanRa } : okPayload;
  const customHeaders = cleanRa !== null ? { 'Retry-After': String(cleanRa), 'X-Circuit-Breaker': 'OPEN' } : null;
  return apiError(failStatus === 429 ? 'PINTEREST_RATE_LIMITED' : failCode, res.error || failMessage, failStatus, extra, customHeaders);
}

export async function creatorsBoardsRoutesPlugin(app) {
  // 1. GET /api/creators/boards (tenant-guarded)
  app.get('/api/creators/boards', buildOkResponseSchema(CREATOR_BOARDS_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const resolved = resolveCreatorTarget(null, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    if (resolved.target === '') return jsonResponse({ error: 'competitor_id or username is required' }, 400);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);

    const canonicalTarget = own.owned?.id || resolved.target;
    const canonicalUser = own.owned?.username || '';
    const hasFullSweep = own.owned?.hasFullSweep === true;
    const sort = normalizeBoardSort(searchParams.get('sort'));
    const limit = clampLimit(searchParams.get('limit'), 10, 100);
    const page = boundPageParam(searchParams.get('page'));
    const cacheKey = buildCanonicalCacheKey('creators:boards', {
      workspace_id: numericWid, idOrUser: canonicalTarget, username: canonicalUser, sort, page, limit, has_full_sweep: hasFullSweep
    });
    try {
      const boardsData = await getCreatorCachedOrFetch(cacheKey, async () => {
        const allBoards = await getCompetitorBoards(sql, canonicalTarget, { username: canonicalUser, sort, workspaceId: numericWid, hasFullSweep });
        return { success: true, sort, ...paginateBoardsList(allBoards, page, limit) };
      }, { ttlMs: 30000, staleMs: 60000, forceRefresh: isBypassCacheQuery(searchParams, { includeTimestamp: true }) });
      return jsonResponse(boardsData, 200, 30);
    } catch (err) {
      if (isTransientPgConnectionError(err)) {
        console.error('[CreatorsRoute.GET /boards] DB error:', redactSecrets(err?.message || String(err)));
        return sendDbUnavailableDegraded('Competitor boards temporarily unavailable while database is waking up. Retry in 3 seconds.');
      }
      throw err;
    }
  });

  // 1b. POST /api/creators/boards/sync-metadata (zero-cookie public boards baseline/delta sync — never upgrades to full_sweep)
  app.post('/api/creators/boards/sync-metadata', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const resolved = resolveCreatorTarget(body, searchParams);
    if (!resolved.ok) return jsonResponse(resolved.payload, resolved.status);
    if (resolved.target === '') return apiError('BAD_REQUEST', 'competitor_id or username is required', 400);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;

    const canonicalId = own.owned?.id || null;
    const canonicalUser = normalizePinterestUsername(own.owned?.username || resolved.username) || '';
    const hasFullSweep = own.owned?.hasFullSweep === true;
    const sort = normalizeBoardSort(body?.sort || searchParams.get('sort'));
    try {
      const syncRes = await syncCompetitorBoardsMetadata(sql, {
        competitorId: canonicalId,
        username: canonicalUser,
        maxPages: body?.max_pages ?? body?.maxPages ?? null,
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
    if (resolved.target === '') return jsonResponse({ error: 'username and board are required' }, 400);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const own = await checkCreatorOwnership(sql, resolved, numericWid);
    if (!own.ok) return jsonResponse(own.payload, own.status);
    const isPreview = searchParams.get('preview') === '1' || searchParams.get('preview') === 'true';
    if (!isPreview && own.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
    const boardRes = resolveExplicitNonEmptyString(null, searchParams, ['board', 'board_name', 'slug', 'board_slug'], 'board');
    if (!boardRes.ok) return jsonResponse(boardRes.payload, boardRes.status);
    if (!boardRes.present) return jsonResponse({ error: 'username and board are required' }, 400);
    try {
      const boardData = await getOrSyncBoardDetail(sql, own.owned?.username || resolved.target, boardRes.value, {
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
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err?.status === 403 || err?.status === 404 ? err.status : 500);
    }
  });

  // 3. GET /api/boards/:boardId/sections (workspace-owned + host-accurate 'www' circuit breaker)
  app.get('/api/boards/:boardId/sections', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const boardId = String(request.params?.boardId || '').trim();
    if (!boardId) return apiError('BAD_REQUEST', 'boardId is required', 400);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const requestedUser = normalizePinterestUsername(searchParams.get('username') || '');
    let ownerRow = null;
    if (requestedUser) {
      const ownByUser = await checkCreatorOwnership(sql, { ok: true, target: requestedUser, username: requestedUser, competitorId: null }, numericWid);
      if (!ownByUser.ok) return jsonResponse(ownByUser.payload, ownByUser.status);
      if (ownByUser.owned?.hasFullSweep !== true) return jsonResponse(FULL_SWEEP_REQUIRED_PAYLOAD, 403);
      const ownedCompId = Number(ownByUser.owned?.id);
      if (typeof sql === 'function' && Number.isInteger(ownedCompId) && ownedCompId > 0) {
        const [row] = await sql`
          SELECT cb.board_id, cb.competitor_id, cp.username
          FROM competitor_boards cb
          JOIN competitor_profiles cp ON cp.id = cb.competitor_id
          WHERE cb.board_id = ${boardId} AND cb.competitor_id = ${ownedCompId}
            AND ${creatorHasFullSweepModeSql(sql, numericWid, 'cp')}
          LIMIT 1;
        `;
        ownerRow = row || null;
      }
    } else if (typeof sql === 'function') {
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
    if (await guardDirectModeCircuitBreaker(env, reply, 'www')) return;

    try {
      const res = await fetchBoardSectionsResource(
        boardId,
        normalizePinterestUsername(ownerRow?.username || requestedUser || ''),
        searchParams.get('slug') || searchParams.get('board') || ''
      );
      if (res?.status === 429 || res?.status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/boards/:boardId/sections`, 900, 'www').catch(() => {});
      }
      const safeSections = Array.isArray(res.sections) ? sanitizeWireMetadata(res.sections, { parseJson: false }) : [];
      if (res.ok) return apiOk({ board_id: boardId, sections: safeSections, count: safeSections.length }, 200, 21600);
      return apiError('BOARD_SECTIONS_FETCH_FAILED', res.error || 'Failed to fetch board sections.', 502, {
        board_id: boardId, sections: safeSections, count: safeSections.length
      });
    } catch (err) {
      return apiError('BOARD_SECTIONS_ERROR', redactSecrets(err.message), 500, { board_id: boardId, sections: [] });
    }
  });

  // 4. GET /api/creators/:username/latest-pins (Sub-3ms indexed Quick Peek 50 admission + host-accurate 'pidgets' CB)
  app.get('/api/creators/:username/latest-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const cleanUser = normalizePinterestUsername(String(request.params?.username || '').trim());
    if (!cleanUser) return apiError('BAD_REQUEST', 'username is required', 400);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const limit = clampLimit(searchParams.get('limit'), 50, 50);
    const admission = await admitQuickPeekCreator(sql, {
      workspaceId: numericWid,
      username: cleanUser,
      pinId: String(searchParams.get('pin_id') || '').trim(),
      domain: String(searchParams.get('domain') || '').trim()
    });
    if (!admission.admitted) {
      return apiError(admission.error || 'NOT_FOUND', admission.message || 'Creator not found in current workspace', admission.status || 404);
    }
    if (await guardDirectModeCircuitBreaker(env, reply, 'pidgets')) return;

    try {
      const resolvedUsername = admission.username || cleanUser;
      const wwwCb = await checkPinterestCircuitBreaker(env, 'www').catch(() => null);
      const res = await fetchCreatorLatestPinsPidgets(resolvedUsername, { skipRss: Boolean(wwwCb?.active) });
      if (res?.status === 429 && !getPinterestCircuitBreaker('pidgets').isOpen()) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/creators/:username/latest-pins`, Number(res?.retryAfter) || 600, 'pidgets').catch(() => {});
      }
      if (res?.rss_status === 429 || res?.rss_status === 403) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.rss_status} RSS in /api/creators/:username/latest-pins`, 900, 'www').catch(() => {});
      }
      if (res.ok === false && res?.status === 429) {
        return sendPidgetsFetchResult(res, {
          okPayload: { username: resolvedUsername, user: { username: resolvedUsername }, pins: [], count: 0, limit },
          failCode: 'LATEST_PINS_FETCH_FAILED',
          failMessage: 'Failed to fetch latest pins.'
        });
      }
      const safeUser = res.user && typeof res.user === 'object' ? sanitizeWireMetadata(res.user, { parseJson: false }) : { username: resolvedUsername };
      const [meta, safePins] = await Promise.all([
        resolveQuickPeekCreatorMetadata(sql, {
          admission,
          widgetUser: safeUser,
          probePublicHeader: !admission.is_enrolled_competitor && !wwwCb?.active,
          onWwwRateLimit: (r) => tripPinterestCircuitBreaker(env, `HTTP ${r?.status || 429} UserResource in /api/creators/:username/latest-pins`, 900, 'www').catch(() => {})
        }),
        annotateQuickPeekPins(sql, res.pins, { workspaceId: numericWid, competitorId: admission.competitor_id, limit })
      ]);
      return sendPidgetsFetchResult(res, {
        okPayload: { ...meta, user: safeUser, pins: safePins, count: safePins.length, limit },
        failCode: 'LATEST_PINS_FETCH_FAILED',
        failMessage: 'Failed to fetch latest pins.'
      });
    } catch (err) {
      return apiError('LATEST_PINS_ERROR', redactSecrets(err.message), 500, { user: { username: cleanUser }, pins: [] });
    }
  });

  // 5. GET /api/creators/:username/boards/:boardId/latest-pins (read-only zero-cookie Pidgets board preview)
  app.get('/api/creators/:username/boards/:boardId/latest-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const cleanUser = normalizePinterestUsername(String(request.params?.username || '').trim());
    const boardId = String(request.params?.boardId || '').trim();
    if (!cleanUser || !boardId) return apiError('BAD_REQUEST', 'username and boardId are required', 400);
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const own = await checkCreatorOwnership(sql, { ok: true, target: cleanUser, username: cleanUser, competitorId: null }, numericWid);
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
    if (!boardRow) return apiError('NOT_FOUND', 'Board not found for creator in current workspace', 404);
    if (await guardDirectModeCircuitBreaker(env, reply, 'pidgets')) return;

    try {
      const { boardOwner, boardSlug } = resolveBoardTargetFromRow(boardRow, own.owned?.username || cleanUser, searchParams.get('slug') || '');
      if (!boardOwner || !boardSlug) return apiError('BAD_REQUEST', 'Board slug could not be resolved for preview', 400);
      const res = await fetchBoardPinsPidgets(boardOwner, boardSlug);
      if (res?.status === 429 && !getPinterestCircuitBreaker('pidgets').isOpen()) {
        await tripPinterestCircuitBreaker(env, `HTTP ${res.status} in /api/creators/:username/boards/:boardId/latest-pins`, Number(res?.retryAfter) || 600, 'pidgets').catch(() => {});
      }
      if (res.ok === false && res?.status === 429) {
        return sendPidgetsFetchResult(res, {
          okPayload: { username: own.owned?.username || cleanUser, board: { board_id: String(boardRow.board_id || boardId) }, pins: [], count: 0 },
          failCode: 'BOARD_LATEST_PINS_FETCH_FAILED',
          failMessage: 'Failed to fetch board latest pins.'
        });
      }
      const safePidgetsBoard = res.board && typeof res.board === 'object' ? sanitizeWireMetadata(res.board, { parseJson: false }) : {};
      const safeBoard = {
        ...safePidgetsBoard,
        board_id: String(boardRow.board_id || safePidgetsBoard.board_id || boardId),
        name: decodeHtmlEntities(String(safePidgetsBoard.name || boardRow.name || '')).trim(),
        url: sanitizeHttpUrl(String(safePidgetsBoard.url || boardRow.url || ''), { allowRelative: true }) || null,
        pin_count: Number(safePidgetsBoard.pin_count ?? boardRow.pin_count ?? 0),
        follower_count: Number(safePidgetsBoard.follower_count ?? boardRow.follower_count ?? 0)
      };
      const isPersonalAccount = String(own.owned?.profile?.profile_status || own.owned?.profile_status || '').trim().toLowerCase() === 'personal';
      const isEnrolledCompetitor = Boolean(!isPersonalAccount && Number.isInteger(ownedCompId) && ownedCompId > 0);
      const canTrackPins = Boolean(isEnrolledCompetitor && !isPersonalAccount);
      const safePins = await annotateQuickPeekPins(sql, res.pins, {
        workspaceId: numericWid,
        competitorId: ownedCompId,
        limit: clampLimit(searchParams.get('limit'), 50, 50)
      });
      return sendPidgetsFetchResult(res, {
        okPayload: {
          username: own.owned?.username || cleanUser,
          competitor_id: isEnrolledCompetitor ? ownedCompId : null,
          is_tracked_in_workspace: isEnrolledCompetitor,
          is_enrolled_competitor: isEnrolledCompetitor,
          preview_only: !isEnrolledCompetitor,
          is_personal_account: isPersonalAccount,
          can_track_pins: canTrackPins,
          has_full_sweep: own.owned?.hasFullSweep === true,
          board: safeBoard,
          pins: safePins,
          count: safePins.length
        },
        failCode: 'BOARD_LATEST_PINS_FETCH_FAILED',
        failMessage: 'Failed to fetch board latest pins.'
      });
    } catch (err) {
      return apiError('BOARD_LATEST_PINS_ERROR', redactSecrets(err.message), 500, { board: { board_id: boardId }, pins: [], count: 0 });
    }
  });
}
