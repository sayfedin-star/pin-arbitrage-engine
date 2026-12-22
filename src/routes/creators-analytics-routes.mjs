/**
 * src/routes/creators-analytics-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Detail, Pins Inventory, Top URLs (+ drilldown),
 * and Account Studio Tracked Pins:
 * - GET /api/creators/detail
 * - GET /api/creators/all-pins
 * - GET /api/creators/top-urls
 * - GET /api/creators/top-urls/pins
 * - GET / DELETE /api/creators/tracked-pins
 * - POST /api/creators/tracked-pins/bulk
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { getCompetitorDetail } from '../modules/creators/creator-detail-service.mjs';
import {
  handleCreatorBoardPinsRequest,
  queryBoardPinKpis,
  resolveAllPinsPageAndOffset
} from './creators-board-pins-helpers.mjs';
import { listCompetitorAccountPins } from '../modules/creators/creator-pins-list.mjs';
import { getTopDestinationUrls, getTopDestinationUrlPins } from '../modules/creators/creator-harvest-and-archive.mjs';
import {
  getTrackedPinsForCreator,
  bulkEnrollTrackedPins,
  deleteTrackedPinsForCreator
} from '../modules/creators/tracked-pins-service.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  getCreatorCachedOrFetch,
  invalidateCreatorsCache,
  checkCreatorOwnership,
  parseCreatorAllPinsQueryParams,
  resolveCreatorTarget,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
} from './creators-route-helpers.mjs';
import {
  hasNonPrimitivePinList,
  isBypassCacheQuery,
  resolveEffectiveWorkspaceId
} from './route-helpers.mjs';
import { boundPageParam, boundOffsetParam } from './route-bounds-helpers.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { CREATOR_DETAIL_200_SCHEMA } from './schemas/creator-detail-schema.mjs';
import { CREATOR_ALL_PINS_200_SCHEMA, CREATOR_TOP_URLS_200_SCHEMA } from './schemas/creators-related-schemas.mjs';

const MAX_TRACKED_PIN_IDS = 500;

async function runCachedCreatorRead(searchParams, {
  cachePrefix,
  cacheParams,
  fetcher,
  ttlMs = 20000,
  staleMs = 60000,
  cacheSeconds = 15,
  resolveErrorStatus = (err) => err?.status || 500
}) {
  try {
    const bypass = isBypassCacheQuery(searchParams, { includeTimestamp: true });
    const data = await getCreatorCachedOrFetch(
      buildCanonicalCacheKey(cachePrefix, cacheParams),
      async () => ({ success: true, ...(await fetcher()) }),
      { ttlMs, staleMs, forceRefresh: bypass }
    );
    return jsonResponse(data, 200, cacheSeconds);
  } catch (err) {
    if (isTransientPgConnectionError(err)) throw err;
    return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, resolveErrorStatus(err));
  }
}

export async function creatorsAnalyticsRoutesPlugin(app) {
  // 1. GET /api/creators/detail (tenant-guarded)
  app.get('/api/creators/detail', buildOkResponseSchema(CREATOR_DETAIL_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'id or username is required' });
    if (!v.ok) return v.response;
    const hasFullSweep = v.owned?.hasFullSweep === true;
    const isPaused = v.owned?.isPaused === true;
    const watchlistMode = v.owned?.watchlistMode || (hasFullSweep ? 'full_sweep' : 'not_watched');
    const includeCurators = searchParams.get('include_curators') === 'true';
    return runCachedCreatorRead(searchParams, {
      cachePrefix: 'creators:detail',
      cacheParams: {
        workspace_id: numericWid,
        idOrUser: v.target,
        username: v.username,
        has_full_sweep: hasFullSweep,
        is_paused: isPaused,
        watchlist_mode: watchlistMode,
        include_curators: includeCurators
      },
      cacheSeconds: 20,
      fetcher: () => getCompetitorDetail(sql, v.target, {
        username: v.username,
        workspaceId: numericWid,
        hasFullSweep,
        isPaused,
        watchlistMode,
        includeCurators,
        prefetchedProfile: v.owned?.profile || null
      }),
      resolveErrorStatus: (err) => {
        const status = err?.status ?? err?.statusCode;
        return status === 404 || status === 400 ? status : 500;
      }
    });
  });

  // 2. GET /api/creators/all-pins (tenant-guarded, supports page + offset + board_kpis)
  app.get('/api/creators/all-pins', buildOkResponseSchema(CREATOR_ALL_PINS_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'source_folder_id'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'id or username is required' });
    if (!v.ok) return v.response;
    const hasFullSweep = v.owned?.hasFullSweep === true;
    const { limit, page, offset } = resolveAllPinsPageAndOffset(searchParams, 10, 100);
    const includeBoardKpis = searchParams.get('include_board_kpis') === 'true' || searchParams.get('include_board_kpis') === '1';
    const cacheParams = {
      ...parseCreatorAllPinsQueryParams(searchParams, {
        workspaceId: numericWid,
        idOrUser: v.target,
        username: v.username,
        folderId: folderCheck.folderId
      }),
      page,
      limit,
      offset,
      include_board_kpis: includeBoardKpis,
      include_curators: searchParams.get('include_curators') === 'true',
      hasFullSweep,
      has_full_sweep: hasFullSweep
    };
    return runCachedCreatorRead(searchParams, {
      cachePrefix: 'creators:all-pins',
      cacheParams,
      fetcher: async () => {
        const wantsKpis = includeBoardKpis && Boolean(cacheParams.board || cacheParams.board_id);
        const [listData, boardKpis] = await Promise.all([
          listCompetitorAccountPins(sql, v.target, { ...cacheParams, prefetchedProfile: v.owned?.profile || null }),
          wantsKpis
            ? queryBoardPinKpis(sql, {
                competitorId: v.owned?.id || null,
                workspaceId: numericWid,
                hasFullSweep,
                normCreator: v.username,
                boardId: cacheParams.board_id,
                boardName: cacheParams.board
              })
            : Promise.resolve(null)
        ]);
        const pinsCount = Array.isArray(listData?.pins) ? listData.pins.length : 0;
        const total = Number(listData?.total || 0);
        return {
          ...listData,
          offset,
          has_more: (offset + pinsCount) < total,
          ...(boardKpis ? { board_kpis: boardKpis } : {})
        };
      },
      resolveErrorStatus: () => 500
    });
  });

  // 2b. GET /api/creators/boards/:boardId/pins (dedicated board detail server pagination + board_kpis)
  app.get('/api/creators/boards/:boardId/pins', buildOkResponseSchema(CREATOR_ALL_PINS_200_SCHEMA), (request) => handleCreatorBoardPinsRequest(request, runCachedCreatorRead));

  // 3. GET /api/creators/top-urls & GET /api/creators/top-urls/pins (tenant-guarded)
  app.get('/api/creators/top-urls', buildOkResponseSchema(CREATOR_TOP_URLS_200_SCHEMA), async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    const hasFullSweep = v.owned?.hasFullSweep === true;
    const cacheParams = {
      workspace_id: numericWid,
      workspaceId: numericWid,
      hasFullSweep,
      has_full_sweep: hasFullSweep,
      id: v.target,
      limit: clampLimit(searchParams.get('limit'), 10, 100),
      page: boundPageParam(searchParams.get('page')),
      search: searchParams.get('search') || '',
      sort: searchParams.get('sort') || 'saves_desc',
      filter_type: searchParams.get('filter_type') || 'all',
      scope: searchParams.get('scope') || '',
      include_curators: searchParams.get('include_curators') === 'true'
    };
    return runCachedCreatorRead(searchParams, {
      cachePrefix: 'creators:top-urls',
      cacheParams,
      fetcher: () => getTopDestinationUrls(sql, v.target, cacheParams)
    });
  });

  app.get('/api/creators/top-urls/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const slug = searchParams.get('slug') || searchParams.get('clean_slug') || '';
    const url = searchParams.get('url') || '';
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid);
    if (!v.ok) return v.response;
    if (!slug && !url) return jsonResponse({ error: 'slug or url is required' }, 400);
    const hasFullSweep = v.owned?.hasFullSweep === true;
    const cacheParams = {
      workspace_id: numericWid,
      workspaceId: numericWid,
      hasFullSweep,
      has_full_sweep: hasFullSweep,
      id: v.target,
      slug,
      url,
      domain: searchParams.get('domain') || '',
      scope: searchParams.get('scope') || '',
      include_curators: searchParams.get('include_curators') === 'true',
      limit: clampLimit(searchParams.get('limit'), 10, 100),
      offset: boundOffsetParam(searchParams.get('offset'))
    };
    return runCachedCreatorRead(searchParams, {
      cachePrefix: 'creators:top-urls:pins',
      cacheParams,
      ttlMs: 15000,
      staleMs: 45000,
      fetcher: () => getTopDestinationUrlPins(sql, v.target, cacheParams)
    });
  });

  // 4. GET / POST /bulk / DELETE /api/creators/tracked-pins
  app.get('/api/creators/tracked-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'source_folder_id'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const resTarget = resolveCreatorTarget(null, searchParams);
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    const { limit, offset } = resolveAllPinsPageAndOffset(searchParams, 10, 100);
    let canonicalCompId = resTarget.competitorId || null;
    let canonicalUser = resTarget.username;
    if (resTarget.target !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      canonicalCompId = own.owned?.id || resTarget.competitorId || null;
      canonicalUser = own.owned?.username || resTarget.username;
    }
    try {
      const result = await getTrackedPinsForCreator(sql, {
        workspaceId: numericWid,
        competitorId: canonicalCompId,
        username: canonicalUser,
        sourceFolderId: folderCheck.folderId,
        enrollmentFilter: searchParams.get('enrollment_filter') || 'all',
        q: searchParams.get('q') || searchParams.get('search') || '',
        sort: searchParams.get('sort') || 'velocity_desc',
        limit,
        offset
      });
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 15);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  app.post('/api/creators/tracked-pins/bulk', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const body = await request.json().catch(() => ({}));
    const v = await verifyRequiredCreatorTarget(sql, body, searchParams, numericWid);
    if (!v.ok) return v.response;
    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['source_folder_id', 'folder_id', 'folderId'], numericWid, 'source_folder_id');
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);

    try {
      if (body.mode !== undefined && body.mode !== null && typeof body.mode !== 'string') {
        return jsonResponse({ error: 'mode must be "ids", "filter", or "quick_peek_pin".' }, 400);
      }
      const rawBulkPinIds = body.pin_ids ?? body.pinIds;
      if (Array.isArray(rawBulkPinIds) && rawBulkPinIds.length > MAX_TRACKED_PIN_IDS) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `At most ${MAX_TRACKED_PIN_IDS} pin_ids may be supplied per request.` }, 400);
      }
      if (hasNonPrimitivePinList(body.pin_id) || hasNonPrimitivePinList(body.pin_ids) || hasNonPrimitivePinList(body.pinIds)) {
        return jsonResponse({ error: 'Valid pin_ids are required' }, 400);
      }
      const mode = (body.mode !== undefined ? toSafePrimitiveString(body.mode) : ((Array.isArray(body.pin_ids) || Array.isArray(body.pinIds)) ? 'ids' : 'filter')).trim().toLowerCase();
      const rawFilters = (body.filters && typeof body.filters === 'object') ? body.filters : {
        min_age_days: body.min_age_days, max_age_days: body.max_age_days,
        min_saves: body.min_saves, max_saves: body.max_saves,
        min_repins: body.min_repins, max_repins: body.max_repins,
        min_velocity_24h: body.min_velocity_24h ?? body.min_velocity,
        board_id: body.board_id, board: body.board ?? body.board_name,
        link_state: body.link_state ?? body.link_filter, q: body.q ?? body.search
      };
      const rawScope = toSafePrimitiveString(body.scope ?? rawFilters.scope).trim().toLowerCase();
      const includeCurators = Boolean(
        body.include_curators === true || body.include_curators === 'true'
        || rawFilters.include_curators === true || rawFilters.include_curators === 'true'
        || rawScope === 'ecosystem' || rawScope === 'all'
      );
      const filters = {
        ...rawFilters,
        ...(includeCurators ? { include_curators: true, scope: rawScope || 'ecosystem' } : (rawScope ? { scope: rawScope } : {}))
      };
      const result = await bulkEnrollTrackedPins(sql, {
        workspaceId: numericWid,
        competitorId: v.owned?.id || null,
        username: v.username,
        mode,
        pinId: body.pin_id ?? body.pinId ?? '',
        pinIds: body.pin_ids || body.pinIds || [],
        action: body.action || 'enroll',
        filters,
        includeCurators,
        scope: rawScope || (includeCurators ? 'ecosystem' : 'official'),
        enrollmentSource: toSafePrimitiveString(body.enrollment_source) || 'manual_filter',
        sourceFolderId: folderCheck.folderId
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 0);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      const errStatus = Number(err?.status || err?.statusCode || 0);
      const isRateLimited = errStatus === 429 || err?.code === 'PINTEREST_RATE_LIMITED' || err?.code === 'CIRCUIT_BREAKER_OPEN';
      if (isRateLimited) {
        const retryAfter = Math.max(1, Number(err?.retryAfterSeconds ?? err?.remainingSeconds ?? err?.retryAfter ?? err?.retry_after) || 60);
        return jsonResponse({
          success: false,
          ...(err?.code ? { code: err.code } : {}),
          error: redactSecrets(err?.message || String(err)),
          retry_after: retryAfter,
          ...(err?.host ? { host: err.host } : {})
        }, 429, 0, { 'Retry-After': String(retryAfter), 'X-Circuit-Breaker': 'OPEN' });
      }
      return jsonResponse({
        success: false,
        ...(err?.code ? { code: err.code } : {}),
        error: redactSecrets(err?.message || String(err))
      }, errStatus || 500);
    }
  });

  app.delete('/api/creators/tracked-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    const body = await request.json().catch(() => ({}));
    const resTarget = resolveCreatorTarget(body, searchParams);
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    const allForCompetitor = searchParams.get('all_for_competitor') === 'true' || searchParams.get('all') === 'true' || Boolean(body.all_for_competitor || body.all);
    const rawDeletePinIds = body.pin_ids ?? body.pinIds;
    if (!allForCompetitor && Array.isArray(rawDeletePinIds) && rawDeletePinIds.length > MAX_TRACKED_PIN_IDS) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `At most ${MAX_TRACKED_PIN_IDS} pin_ids may be supplied per request.` }, 400);
    }
    if (hasNonPrimitivePinList(body.pin_id) || hasNonPrimitivePinList(body.pin_ids) || hasNonPrimitivePinList(body.pinIds)) {
      return jsonResponse({ error: 'Valid pin_ids are required' }, 400);
    }
    const rawPinParam = searchParams.get('pin_id') || searchParams.get('pin_ids') || '';
    const pinIds = Array.isArray(rawDeletePinIds)
      ? rawDeletePinIds
      : (body.pin_id ? [body.pin_id] : rawPinParam.split(',').map((s) => s.trim()).filter(Boolean));
    if (!allForCompetitor && pinIds.length === 0) {
      return jsonResponse({ error: 'pin_ids or all_for_competitor=true is required' }, 400);
    }
    if (!allForCompetitor && pinIds.length > MAX_TRACKED_PIN_IDS) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: `At most ${MAX_TRACKED_PIN_IDS} pin_ids may be supplied per request.` }, 400);
    }
    let canonicalCompId = resTarget.competitorId || null;
    let canonicalUser = resTarget.username;
    if (resTarget.target !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      canonicalCompId = own.owned?.id || resTarget.competitorId || null;
      canonicalUser = own.owned?.username || resTarget.username;
    }
    try {
      const result = await deleteTrackedPinsForCreator(sql, {
        workspaceId: numericWid, competitorId: canonicalCompId, username: canonicalUser, pinIds, allForCompetitor
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 0);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });
}
