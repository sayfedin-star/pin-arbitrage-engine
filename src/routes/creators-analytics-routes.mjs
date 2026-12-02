/**
 * src/routes/creators-analytics-routes.mjs
 *
 * Native Fastify Route Plugin for Creator Detail, Pins Inventory, Top URLs, Related Seeds & Intersections:
 * - GET /api/creators/detail
 * - GET /api/creators/all-pins
 * - GET /api/creators/top-urls
 * - GET / POST / DELETE /api/creators/related-pins/seeds
 * - GET /api/creators/related-pins/intersections
 * - GET /api/creators/pins
 * - DELETE /api/creators/pin-snapshot
 * (Retired `/api/creators/archive-overview`, `/api/creators/topics`, `/api/creators/pin-detail` omitted.)
 */

import {
  getCompetitorSeeds,
  addCompetitorSeeds,
  deleteCompetitorSeed
} from '../modules/creators/competitors-crud.mjs';
import {
  getCompetitorDetail,
  listCompetitorAccountPins,
  listArchivedPins,
  getTopDestinationUrls,
  getCompetitorRelatedIntersections
} from '../modules/creators/creator-analytics.mjs';
import { assertPinInWorkspace, deletePinSnapshotByTarget } from '../modules/pins/snapshot-service.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';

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

export async function creatorsAnalyticsRoutesPlugin(app) {
  // 1. GET /api/creators/detail
  app.get('/api/creators/detail', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const username = searchParams.get('username') || searchParams.get('account');
    const id = searchParams.get('id') || searchParams.get('competitor_id');
    const idOrUser = username || id;
    if (!idOrUser) return jsonResponse({ error: 'id or username is required' }, 400);
    try {
      const cacheKey = buildCanonicalCacheKey('creators:detail', { workspace_id: workspaceId, idOrUser, username: username || '' });
      const detailData = await getCachedOrFetch(cacheKey, async () => {
        const detail = await getCompetitorDetail(sql, idOrUser, { username });
        return { success: true, ...detail };
      }, 20000, 60000);
      return jsonResponse(detailData, 200, 20);
    } catch (err) {
      const isNotFound = err.message && err.message.toLowerCase().includes('not found');
      return jsonResponse({ success: false, error: err.message }, isNotFound ? 404 : 500);
    }
  });

  // 2. GET /api/creators/all-pins
  app.get('/api/creators/all-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const username = searchParams.get('username') || searchParams.get('account');
    const id = searchParams.get('id') || searchParams.get('competitor_id');
    const idOrUser = username || id;
    if (!idOrUser) return jsonResponse({ error: 'id or username is required' }, 400);
    try {
      const cacheParams = {
        workspace_id: workspaceId,
        idOrUser,
        username: username || '',
        search: searchParams.get('search') || '',
        board: searchParams.get('board') || searchParams.get('board_name') || searchParams.get('slug') || '',
        min_saves: Number(searchParams.get('min_saves') || 0),
        sort: searchParams.get('sort') || 'saves_desc',
        page: Number(searchParams.get('page') || 1),
        limit: clampLimit(searchParams.get('limit'), 50, 1000),
        qualified_only: searchParams.get('qualified_only') === 'true',
        product_only: searchParams.get('product_only') === 'true',
        articles_only: searchParams.get('articles_only') === 'true',
        ranked_only: searchParams.get('ranked_only') === 'true',
        stage: searchParams.get('stage') || '',
        high_velocity: searchParams.get('high_velocity') === 'true',
        changed_only: searchParams.get('changed_only') === 'true',
        scope: searchParams.get('scope') || 'official'
      };
      const cacheKey = buildCanonicalCacheKey('creators:all-pins', cacheParams);
      const allPinsData = await getCachedOrFetch(cacheKey, async () => {
        const data = await listCompetitorAccountPins(sql, idOrUser, cacheParams);
        return { success: true, ...data };
      }, 20000, 60000);
      return jsonResponse(allPinsData, 200, 15);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 3. GET /api/creators/top-urls
  app.get('/api/creators/top-urls', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const id = searchParams.get('id') || searchParams.get('competitor_id') || searchParams.get('username') || searchParams.get('account');
    if (!id) return jsonResponse({ error: 'competitor_id is required' }, 400);
    try {
      const cacheParams = {
        workspace_id: workspaceId,
        id,
        limit: clampLimit(searchParams.get('limit'), 50, 1000),
        page: Number(searchParams.get('page') || 1),
        search: searchParams.get('search') || '',
        sort: searchParams.get('sort') || 'saves_desc',
        filter_type: searchParams.get('filter_type') || 'all',
        scope: searchParams.get('scope') || 'ecosystem'
      };
      const cacheKey = buildCanonicalCacheKey('creators:top-urls', cacheParams);
      const topUrlsData = await getCachedOrFetch(cacheKey, async () => {
        const result = await getTopDestinationUrls(sql, id, cacheParams);
        return { success: true, ...result };
      }, 20000, 60000);
      return jsonResponse(topUrlsData, 200, 15);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 4. GET / POST / DELETE /api/creators/related-pins/seeds
  app.get('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const id = searchParams.get('id') || searchParams.get('competitor_id');
    if (!id) return jsonResponse({ error: 'competitor_id is required' }, 400);
    try {
      const result = await getCompetitorSeeds(sql, id, { workspaceId });
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  app.post('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const id = body.competitor_id || body.id;
    if (!id) return jsonResponse({ error: 'competitor_id is required' }, 400);
    try {
      const result = await addCompetitorSeeds(sql, id, body.pin_ids || body.pins || [], { workspaceId });
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  app.delete('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    let id = searchParams.get('competitor_id') || searchParams.get('id');
    let pinId = searchParams.get('pin_id') || searchParams.get('pin_ids');
    if (!id || !pinId) {
      const body = await request.json().catch(() => ({}));
      id = id || body.competitor_id || body.id;
      pinId = pinId || body.pin_id || body.pin_ids;
    }
    if (!id || !pinId) return jsonResponse({ error: 'competitor_id and pin_id are required' }, 400);
    try {
      const result = await deleteCompetitorSeed(sql, id, pinId, { workspaceId });
      await invalidateCreatorsCache(workspaceId);
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 5. GET /api/creators/related-pins/intersections
  app.get('/api/creators/related-pins/intersections', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const id = searchParams.get('id') || searchParams.get('competitor_id');
    if (!id) return jsonResponse({ error: 'competitor_id is required' }, 400);
    try {
      const result = await getCompetitorRelatedIntersections(sql, id, {
        workspaceId,
        min_overlap: Number(searchParams.get('min_overlap') || 2),
        page: Number(searchParams.get('page') || 1),
        limit: clampLimit(searchParams.get('limit'), 50, 1000),
        filter: searchParams.get('filter') || 'all',
        search: searchParams.get('search') || ''
      });
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 6. GET /api/creators/pins
  app.get('/api/creators/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const topic = searchParams.get('topic') || '';
    const board = searchParams.get('board') || '';
    const stage = searchParams.get('stage') || '';
    const account = searchParams.get('account') || searchParams.get('username') || '';
    const minSaves = Number(searchParams.get('min_saves') || 0);
    const maxSaves = searchParams.get('max_saves') ? Number(searchParams.get('max_saves')) : null;
    const timeframe = searchParams.get('timeframe') || '24h';
    const changedOnly = searchParams.get('changed_only') === 'true' || searchParams.get('changed_only') === '1';
    const sortBy = searchParams.get('sort') || searchParams.get('sort_by') || 'saves';
    const order = searchParams.get('order') || 'desc';
    const limit = clampLimit(searchParams.get('limit'), 50, 1000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);

    const cacheKey = buildCanonicalCacheKey('pinarchive:pins', {
      workspace_id: workspaceId,
      search, topic, board, stage, account,
      min_saves: minSaves, max_saves: maxSaves ?? '',
      timeframe, changed_only: changedOnly,
      sort: sortBy, order, limit, offset
    });

    try {
      const data = await getCachedOrFetch(cacheKey, async () => {
        const pins = await listArchivedPins(sql, {
          search, topic, board, stage, account, minSaves, maxSaves,
          timeframe, changedOnly, sortBy, order, limit, offset
        });
        return { success: true, pins, total: pins.total ?? pins.length };
      }, 10000, 30000);
      return jsonResponse(data, 200, 10);
    } catch (err) {
      console.error('[CreatorsRoute.GET /pins] DB error:', err?.message || err);
      return jsonResponse({
        success: false,
        error: 'DB_UNAVAILABLE',
        degraded: true,
        message: 'Creator pins temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 7. DELETE /api/creators/pin-snapshot
  app.delete('/api/creators/pin-snapshot', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const snapshotId = searchParams.get('id') || searchParams.get('snapshot_id') || body.id || body.snapshot_id;
    const pinId = searchParams.get('pin_id') || body.pin_id;
    if (!snapshotId || !pinId) return jsonResponse({ error: 'snapshot_id and pin_id are required' }, 400);
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let pinOwnership;
    try {
      pinOwnership = await assertPinInWorkspace(sql, pinId, numericWid);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return jsonResponse({ success: false, error: err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', message: err.message }, err.status);
      }
      throw err;
    }
    if (Number(pinOwnership?.otherWorkspaceCount || 0) > 0) {
      return jsonResponse({
        success: false,
        error: 'PIN_SNAPSHOT_SHARED',
        message: 'Pin is shared across multiple workspaces; historical snapshots cannot be deleted globally.'
      }, 409);
    }
    let delRes;
    try {
      delRes = await deletePinSnapshotByTarget({
        sql,
        pinId,
        rawTarget: snapshotId,
        fallbackDate: searchParams.get('date') || body.date || null,
        throwOnError: true
      });
    } catch (err) {
      console.error(`[CreatorsRoute.DELETE snapshots] delete failed for pin ${pinId}:`, err?.message || err);
      return jsonResponse({
        success: false,
        error: 'SNAPSHOT_DELETE_FAILED',
        message: err?.message || String(err)
      }, 500);
    }
    if (!delRes.ok) {
      return jsonResponse({ error: delRes.message || 'Valid YYYY-MM-DD snapshot date or intraday checkpoint ID is required' }, delRes.status || 400);
    }
    await invalidateCreatorsCache(numericWid);
    await Promise.all([
      Promise.resolve(invalidateEdgeCache(`pin:dossier?pin_id=${pinId}`)).catch(() => {}),
      Promise.resolve(invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: pinId, workspace_id: numericWid }))).catch(() => {}),
      Promise.resolve(invalidateEdgeCache('keywords:pin-dossier')).catch(() => {})
    ]);
    return jsonResponse({ success: true, deleted_snapshot: snapshotId, deleted_date: delRes.deletedDate, pin_id: pinId });
  });
}
