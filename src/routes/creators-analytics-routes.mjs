/**
 * src/routes/creators-analytics-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Detail, Pins Inventory, Top URLs (+ drilldown),
 * Account Studio Tracked Pins, Related Seeds & Intersections:
 * - GET /api/creators/detail
 * - GET /api/creators/all-pins
 * - GET /api/creators/top-urls
 * - GET /api/creators/top-urls/pins
 * - GET / DELETE /api/creators/tracked-pins
 * - POST /api/creators/tracked-pins/bulk
 * - GET / POST / DELETE /api/creators/related-pins/seeds
 * - GET /api/creators/related-pins/intersections
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import {
  getCompetitorSeeds,
  addCompetitorSeeds,
  deleteCompetitorSeed
} from '../modules/creators/competitors-crud.mjs';
import {
  getCompetitorDetail,
  listCompetitorAccountPins,
  getTopDestinationUrls,
  getTopDestinationUrlPins,
  getCompetitorRelatedIntersections
} from '../modules/creators/creator-analytics.mjs';
import {
  getTrackedPinsForCreator,
  bulkEnrollTrackedPins,
  deleteTrackedPinsForCreator
} from '../modules/creators/tracked-pins-service.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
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
  resolveExplicitStrictId,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
} from './creators-route-helpers.mjs';
import { API_ERROR_RESPONSES } from './schemas/hot-responses.mjs';
import { CREATOR_DETAIL_200_SCHEMA } from './schemas/creator-detail-schema.mjs';

const hasNonPrimPin = (v) => v !== undefined && v !== null && (Array.isArray(v)
  ? v.some((x) => typeof x !== 'string' && typeof x !== 'number')
  : (typeof v !== 'string' && typeof v !== 'number'));

export async function creatorsAnalyticsRoutesPlugin(app) {
  // 1. GET /api/creators/detail (tenant-guarded)
  app.get('/api/creators/detail', {
    schema: {
      response: {
        200: CREATOR_DETAIL_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
  }, async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'id or username is required' });
    if (!v.ok) return v.response;
    try {
      const hasFullSweep = v.owned?.hasFullSweep === true;
      const isPaused = v.owned?.isPaused === true;
      const watchlistMode = v.owned?.watchlistMode || (hasFullSweep ? 'full_sweep' : 'not_watched');
      const bypass = searchParams.get('bypass_cache') === '1' || searchParams.get('refresh') === 'true' || searchParams.has('_t');
      const cacheKey = buildCanonicalCacheKey('creators:detail', {
        workspace_id: numericWid,
        idOrUser: v.target,
        username: v.username,
        has_full_sweep: hasFullSweep,
        is_paused: isPaused,
        watchlist_mode: watchlistMode
      });
      const detailData = await getCreatorCachedOrFetch(cacheKey, async () => {
        const detail = await getCompetitorDetail(sql, v.target, {
          username: v.username,
          workspaceId: numericWid,
          hasFullSweep,
          isPaused,
          watchlistMode,
          prefetchedProfile: v.owned?.profile || null
        });
        return { success: true, ...detail };
      }, { ttlMs: 20000, staleMs: 60000, forceRefresh: bypass });
      return jsonResponse(detailData, 200, 20);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      const status = err?.status ?? err?.statusCode;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, status === 404 || status === 400 ? status : 500);
    }
  });

  // 2. GET /api/creators/all-pins (tenant-guarded)
  app.get('/api/creators/all-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'source_folder_id'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'id or username is required' });
    if (!v.ok) return v.response;
    try {
      const hasFullSweep = v.owned?.hasFullSweep === true;
      const cacheParams = {
        ...parseCreatorAllPinsQueryParams(searchParams, {
          workspaceId: numericWid,
          idOrUser: v.target,
          username: v.username,
          folderId: folderCheck.folderId
        }),
        hasFullSweep,
        has_full_sweep: hasFullSweep
      };
      const cacheKey = buildCanonicalCacheKey('creators:all-pins', cacheParams);
      const bypass = searchParams.get('bypass_cache') === '1' || searchParams.get('refresh') === 'true' || searchParams.has('_t');
      const allPinsData = await getCreatorCachedOrFetch(cacheKey, async () => {
        const data = await listCompetitorAccountPins(sql, v.target, {
          ...cacheParams,
          prefetchedProfile: v.owned?.profile || null
        });
        return { success: true, ...data };
      }, { ttlMs: 20000, staleMs: 60000, forceRefresh: bypass });
      return jsonResponse(allPinsData, 200, 15);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, 500);
    }
  });

  // 3. GET /api/creators/top-urls & GET /api/creators/top-urls/pins (tenant-guarded)
  app.get('/api/creators/top-urls', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    try {
      const hasFullSweep = v.owned?.hasFullSweep === true;
      const cacheParams = {
        workspace_id: numericWid,
        workspaceId: numericWid,
        hasFullSweep,
        has_full_sweep: hasFullSweep,
        id: v.target,
        limit: clampLimit(searchParams.get('limit'), 50, 1000),
        page: Number(searchParams.get('page') || 1),
        search: searchParams.get('search') || '',
        sort: searchParams.get('sort') || 'saves_desc',
        filter_type: searchParams.get('filter_type') || 'all',
        scope: searchParams.get('scope') || 'ecosystem'
      };
      const cacheKey = buildCanonicalCacheKey('creators:top-urls', cacheParams);
      const bypass = searchParams.get('bypass_cache') === '1' || searchParams.get('refresh') === 'true' || searchParams.has('_t');
      const topUrlsData = await getCreatorCachedOrFetch(cacheKey, async () => {
        const result = await getTopDestinationUrls(sql, v.target, cacheParams);
        return { success: true, ...result };
      }, { ttlMs: 20000, staleMs: 60000, forceRefresh: bypass });
      return jsonResponse(topUrlsData, 200, 15);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  app.get('/api/creators/top-urls/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const slug = searchParams.get('slug') || searchParams.get('clean_slug') || '';
    const url = searchParams.get('url') || '';
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid);
    if (!v.ok) return v.response;
    if (!slug && !url) return jsonResponse({ error: 'slug or url is required' }, 400);
    try {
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
        scope: searchParams.get('scope') || 'ecosystem',
        limit: clampLimit(searchParams.get('limit'), 50, 200),
        offset: Math.max(0, parseInt(searchParams.get('offset'), 10) || 0)
      };
      const cacheKey = buildCanonicalCacheKey('creators:top-urls:pins', cacheParams);
      const bypass = searchParams.get('bypass_cache') === '1' || searchParams.get('refresh') === 'true' || searchParams.has('_t');
      const data = await getCreatorCachedOrFetch(cacheKey, async () => {
        const result = await getTopDestinationUrlPins(sql, v.target, cacheParams);
        return { success: true, ...result };
      }, { ttlMs: 15000, staleMs: 45000, forceRefresh: bypass });
      return jsonResponse(data, 200, 15);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  // 4. GET / POST /bulk / DELETE /api/creators/tracked-pins
  app.get('/api/creators/tracked-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'source_folder_id'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const resTarget = resolveCreatorTarget(null, searchParams);
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    const { competitorId, username, target } = resTarget;
    const limit = clampLimit(searchParams.get('limit'), 100, 500);
    const hasExplicitOffset = searchParams.has('offset');
    const rawPage = parseInt(searchParams.get('page'), 10);
    const offset = hasExplicitOffset
      ? Math.max(0, parseInt(searchParams.get('offset'), 10) || 0)
      : (Number.isInteger(rawPage) && rawPage > 1 ? (rawPage - 1) * limit : 0);
    let canonicalCompId = competitorId || null;
    let canonicalUser = username;
    if (target !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      canonicalCompId = own.owned?.id || competitorId || null;
      canonicalUser = own.owned?.username || username;
    }
    try {
      const result = await getTrackedPinsForCreator(sql, {
        workspaceId: numericWid,
        competitorId: canonicalCompId,
        username: canonicalUser,
        sourceFolderId: folderCheck.folderId,
        limit,
        offset
      });
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 0);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  app.post('/api/creators/tracked-pins/bulk', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const body = await request.json().catch(() => ({}));
    const v = await verifyRequiredCreatorTarget(sql, body, searchParams, numericWid);
    if (!v.ok) return v.response;
    const folderCheck = await validateOptionalFolderParam(sql, body, searchParams, ['source_folder_id', 'folder_id', 'folderId'], numericWid, 'source_folder_id');
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const sourceFolderId = folderCheck.folderId;

    try {
      if (body.mode !== undefined && body.mode !== null && typeof body.mode !== 'string') return jsonResponse({ error: 'mode must be "ids" or "filter".' }, 400);
      if (hasNonPrimPin(body.pin_ids) || hasNonPrimPin(body.pinIds)) return jsonResponse({ error: 'Valid pin_ids are required' }, 400);
      const mode = (body.mode !== undefined ? toSafePrimitiveString(body.mode) : ((Array.isArray(body.pin_ids) || Array.isArray(body.pinIds)) ? 'ids' : 'filter')).trim().toLowerCase();
      const filters = (body.filters && typeof body.filters === 'object') ? body.filters : {
        min_age_days: body.min_age_days, max_age_days: body.max_age_days,
        min_saves: body.min_saves, max_saves: body.max_saves,
        min_repins: body.min_repins, max_repins: body.max_repins,
        min_velocity_24h: body.min_velocity_24h ?? body.min_velocity,
        board_id: body.board_id, board: body.board ?? body.board_name,
        link_state: body.link_state ?? body.link_filter, q: body.q ?? body.search
      };
      const result = await bulkEnrollTrackedPins(sql, {
        workspaceId: numericWid, competitorId: v.owned?.id || null, username: v.username,
        mode, pinIds: body.pin_ids || body.pinIds || [], filters,
        enrollmentSource: toSafePrimitiveString(body.enrollment_source) || 'manual_filter', sourceFolderId
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 0);
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  app.delete('/api/creators/tracked-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const body = await request.json().catch(() => ({}));
    const resTarget = resolveCreatorTarget(body, searchParams);
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    const { competitorId, username, target: delTarget } = resTarget;
    const allForCompetitor = searchParams.get('all_for_competitor') === 'true' || searchParams.get('all') === 'true' || Boolean(body.all_for_competitor || body.all);
    if (hasNonPrimPin(body.pin_id) || hasNonPrimPin(body.pin_ids) || hasNonPrimPin(body.pinIds)) return jsonResponse({ error: 'Valid pin_ids are required' }, 400);
    const rawPinParam = searchParams.get('pin_id') || searchParams.get('pin_ids') || '';
    const pinIds = Array.isArray(body.pin_ids || body.pinIds)
      ? (body.pin_ids || body.pinIds)
      : (body.pin_id ? [body.pin_id] : rawPinParam.split(',').map((s) => s.trim()).filter(Boolean));

    if (!allForCompetitor && pinIds.length === 0) {
      return jsonResponse({ error: 'pin_ids or all_for_competitor=true is required' }, 400);
    }
    let canonicalCompId = competitorId || null;
    let canonicalUser = username;
    if (delTarget !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
      canonicalCompId = own.owned?.id || competitorId || null;
      canonicalUser = own.owned?.username || username;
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

  // 5. GET / POST / DELETE /api/creators/related-pins/seeds (tenant-guarded)
  app.get('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    try {
      const result = await getCompetitorSeeds(sql, v.target, { workspaceId: numericWid });
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  app.post('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, body, searchParams, numericWid, { missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    if (hasNonPrimPin(body.pin_ids) || hasNonPrimPin(body.pins)) return jsonResponse({ error: 'Valid pin_ids are required' }, 400);
    try {
      const result = await addCompetitorSeeds(sql, v.target, body.pin_ids || body.pins || [], { workspaceId: numericWid });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  app.delete('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const resTarget = resolveCreatorTarget(body, searchParams);
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    const seedRes = resolveExplicitStrictId(body, searchParams, ['seed_id'], 'seed_id');
    if (!seedRes.ok) return jsonResponse(seedRes.payload, seedRes.status);
    if (hasNonPrimPin(body.pin_id) || hasNonPrimPin(body.pin_ids)) return jsonResponse({ error: 'Valid pin_id is required' }, 400);
    let pinId = searchParams.get('pin_id') || searchParams.get('pin_ids') || body.pin_id || body.pin_ids;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let own = null;
    if (resTarget.target !== '') {
      own = await checkCreatorOwnership(sql, resTarget, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
    }
    if (seedRes.present) {
      const [seedRow] = await sql`
        SELECT competitor_id, pin_id
        FROM competitor_seed_pins
        WHERE id = ${seedRes.id} AND workspace_id = ${numericWid}
        LIMIT 1;
      `;
      if (!seedRow) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Seed #${seedRes.id} not found in current workspace` }, 404);
      }
      if (own && Number(seedRow.competitor_id) !== Number(own.owned?.id)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'seed_id does not match target creator.' }, 400);
      }
      if (!own) {
        own = await checkCreatorOwnership(sql, Number(seedRow.competitor_id), numericWid);
        if (!own.ok) return jsonResponse(own.payload, own.status);
      }
      pinId = pinId || seedRow.pin_id;
    }
    if (!own || !pinId) return jsonResponse({ error: 'competitor_id and pin_id are required' }, 400);
    try {
      const result = await deleteCompetitorSeed(sql, own.owned?.id || resTarget.target, pinId, { workspaceId: numericWid });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });

  // 6. GET /api/creators/related-pins/intersections (tenant-guarded)
  app.get('/api/creators/related-pins/intersections', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    try {
      const result = await getCompetitorRelatedIntersections(sql, v.target, {
        workspaceId: numericWid,
        min_overlap: Number(searchParams.get('min_overlap') || 2),
        page: Number(searchParams.get('page') || 1),
        limit: clampLimit(searchParams.get('limit'), 50, 1000),
        filter: searchParams.get('filter') || 'all',
        search: searchParams.get('search') || ''
      });
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      if (isTransientPgConnectionError(err)) throw err;
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500);
    }
  });
}
