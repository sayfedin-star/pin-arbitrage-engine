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
 * - GET /api/creators/pins
 * - DELETE /api/creators/pin-snapshot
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
  getTopDestinationUrlPins,
  getCompetitorRelatedIntersections
} from '../modules/creators/creator-analytics.mjs';
import {
  getTrackedPinsForCreator,
  bulkEnrollTrackedPins,
  deleteTrackedPinsForCreator
} from '../modules/creators/tracked-pins-service.mjs';
import { assertPinInWorkspace, deletePinSnapshotByTarget } from '../modules/pins/snapshot-service.mjs';
import { DEFAULT_WORKSPACE_ID } from '../modules/workspaces/context.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import {
  jsonResponse,
  clampLimit,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';
import {
  invalidateCreatorsCache,
  checkCreatorOwnership,
  resolveCreatorTarget,
  resolveExplicitNonEmptyString,
  resolveExplicitStrictId,
  validateOptionalFolderParam,
  verifyRequiredCreatorTarget
} from './creators-route-helpers.mjs';

const hasNonPrimPin = (v) => v !== undefined && v !== null && (Array.isArray(v)
  ? v.some((x) => typeof x !== 'string' && typeof x !== 'number')
  : (typeof v !== 'string' && typeof v !== 'number'));

export async function creatorsAnalyticsRoutesPlugin(app) {
  // 1. GET /api/creators/detail (tenant-guarded)
  app.get('/api/creators/detail', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { allowDefaultUnowned: true, missingMessage: 'id or username is required' });
    if (!v.ok) return v.response;
    try {
      const cacheKey = buildCanonicalCacheKey('creators:detail', { workspace_id: numericWid, idOrUser: v.target, username: v.username });
      const detailData = await getCachedOrFetch(cacheKey, async () => {
        const detail = await getCompetitorDetail(sql, v.target, { username: v.username });
        return { success: true, ...detail };
      }, 20000, 60000);
      return jsonResponse(detailData, 200, 20);
    } catch (err) {
      const isNotFound = err.message && err.message.toLowerCase().includes('not found');
      return jsonResponse({ success: false, error: err.message }, isNotFound ? 404 : 500);
    }
  });

  // 2. GET /api/creators/all-pins (tenant-guarded)
  app.get('/api/creators/all-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'source_folder_id'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { allowDefaultUnowned: true, missingMessage: 'id or username is required' });
    if (!v.ok) return v.response;
    try {
      const cacheParams = {
        workspace_id: numericWid,
        idOrUser: v.target,
        username: v.username,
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
        const data = await listCompetitorAccountPins(sql, v.target, cacheParams);
        return { success: true, ...data };
      }, 20000, 60000);
      return jsonResponse(allPinsData, 200, 15);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, 500);
    }
  });

  // 3. GET /api/creators/top-urls & GET /api/creators/top-urls/pins (tenant-guarded)
  app.get('/api/creators/top-urls', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { allowDefaultUnowned: true, missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    try {
      const cacheParams = {
        workspace_id: numericWid,
        workspaceId: numericWid,
        id: v.target,
        limit: clampLimit(searchParams.get('limit'), 50, 1000),
        page: Number(searchParams.get('page') || 1),
        search: searchParams.get('search') || '',
        sort: searchParams.get('sort') || 'saves_desc',
        filter_type: searchParams.get('filter_type') || 'all',
        scope: searchParams.get('scope') || 'ecosystem'
      };
      const cacheKey = buildCanonicalCacheKey('creators:top-urls', cacheParams);
      const topUrlsData = await getCachedOrFetch(cacheKey, async () => {
        const result = await getTopDestinationUrls(sql, v.target, cacheParams);
        return { success: true, ...result };
      }, 20000, 60000);
      return jsonResponse(topUrlsData, 200, 15);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  app.get('/api/creators/top-urls/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const slug = searchParams.get('slug') || searchParams.get('clean_slug') || '';
    const url = searchParams.get('url') || '';
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { allowDefaultUnowned: true });
    if (!v.ok) return v.response;
    if (!slug && !url) return jsonResponse({ error: 'slug or url is required' }, 400);
    try {
      const cacheParams = {
        workspace_id: numericWid,
        workspaceId: numericWid,
        id: v.target,
        slug,
        url,
        domain: searchParams.get('domain') || '',
        limit: clampLimit(searchParams.get('limit'), 50, 200),
        offset: Math.max(0, parseInt(searchParams.get('offset'), 10) || 0)
      };
      const cacheKey = buildCanonicalCacheKey('creators:top-urls:pins', cacheParams);
      const data = await getCachedOrFetch(cacheKey, async () => {
        const result = await getTopDestinationUrlPins(sql, v.target, cacheParams);
        return { success: true, ...result };
      }, 15000, 45000);
      return jsonResponse(data, 200, 15);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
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
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    let canonicalCompId = competitorId || null;
    let canonicalUser = username;
    if (target !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid, { allowDefaultUnowned: true });
      if (!own.ok) return jsonResponse(own.payload, own.status);
      canonicalCompId = own.owned?.id || competitorId || null;
      canonicalUser = own.owned?.username || username;
    }
    try {
      const result = await getTrackedPinsForCreator(sql, { workspaceId: numericWid, competitorId: canonicalCompId, username: canonicalUser, limit, offset });
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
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
      const mode = (body.mode !== undefined ? toSafePrimitiveString(body.mode) : (Array.isArray(body.pin_ids) ? 'ids' : 'filter')).trim().toLowerCase();
      const filters = (body.filters && typeof body.filters === 'object') ? body.filters : {
        min_age_days: body.min_age_days, max_age_days: body.max_age_days,
        min_saves: body.min_saves, max_saves: body.max_saves,
        min_repins: body.min_repins, max_repins: body.max_repins,
        min_velocity_24h: body.min_velocity_24h, board_id: body.board_id,
        link_state: body.link_state, q: body.q ?? body.search
      };
      const result = await bulkEnrollTrackedPins(sql, {
        workspaceId: numericWid, competitorId: v.owned?.id || null, username: v.username,
        mode, pinIds: body.pin_ids || body.pinIds || [], filters,
        enrollmentSource: toSafePrimitiveString(body.enrollment_source) || 'manual_filter', sourceFolderId
      });
      await invalidateCreatorsCache(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result }, 200, 0);
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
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
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  // 5. GET / POST / DELETE /api/creators/related-pins/seeds (tenant-guarded)
  app.get('/api/creators/related-pins/seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { allowDefaultUnowned: true, missingMessage: 'competitor_id is required' });
    if (!v.ok) return v.response;
    try {
      const result = await getCompetitorSeeds(sql, v.target, { workspaceId: numericWid });
      return jsonResponse({ success: true, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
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
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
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
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  // 6. GET /api/creators/related-pins/intersections (tenant-guarded)
  app.get('/api/creators/related-pins/intersections', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const v = await verifyRequiredCreatorTarget(sql, null, searchParams, numericWid, { allowDefaultUnowned: true, missingMessage: 'competitor_id is required' });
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
      return jsonResponse({ success: false, error: err.message }, err.status || 500);
    }
  });

  // 7. GET /api/creators/pins
  app.get('/api/creators/pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const folderCheck = await validateOptionalFolderParam(sql, null, searchParams, ['folder_id', 'source_folder_id'], numericWid);
    if (!folderCheck.ok) return jsonResponse(folderCheck.payload, folderCheck.status);
    const search = searchParams.get('search') || '';
    const topic = searchParams.get('topic') || '';
    const board = searchParams.get('board') || '';
    const stage = searchParams.get('stage') || '';
    const resTarget = resolveCreatorTarget(null, searchParams);
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    const id = resTarget.competitorId ?? '';
    const account = resTarget.username;
    const targetRef = resTarget.target;
    let resolvedAccount = account;
    if (targetRef !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid, { allowDefaultUnowned: true });
      if (!own.ok) return jsonResponse(own.payload, own.status);
      resolvedAccount = own.owned?.username || account;
    }
    const minSaves = Number(searchParams.get('min_saves') || 0);
    const maxSaves = searchParams.get('max_saves') ? Number(searchParams.get('max_saves')) : null;
    const timeframe = searchParams.get('timeframe') || '24h';
    const changedOnly = searchParams.get('changed_only') === 'true' || searchParams.get('changed_only') === '1';
    const sortBy = searchParams.get('sort') || searchParams.get('sort_by') || 'saves';
    const order = searchParams.get('order') || 'desc';
    const limit = clampLimit(searchParams.get('limit'), 50, 1000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);

    const cacheKey = buildCanonicalCacheKey('pinarchive:pins', {
      workspace_id: numericWid,
      search, topic, board, stage, id, account: resolvedAccount,
      min_saves: minSaves, max_saves: maxSaves ?? '',
      timeframe, changed_only: changedOnly,
      sort: sortBy, order, limit, offset
    });

    try {
      const data = await getCachedOrFetch(cacheKey, async () => {
        const pins = await listArchivedPins(sql, {
          search, topic, board, stage, account: resolvedAccount, minSaves, maxSaves,
          timeframe, changedOnly, sortBy, order, limit, offset, workspaceId: numericWid
        });
        return { success: true, pins, total: pins.total ?? pins.length };
      }, 10000, 30000);
      return jsonResponse(data, 200, 10);
    } catch (err) {
      console.error('[CreatorsRoute.GET /pins] DB error:', err?.message || err);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Creator pins temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 8. DELETE /api/creators/pin-snapshot
  app.delete('/api/creators/pin-snapshot', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    const resTarget = resolveCreatorTarget(body, searchParams, { excludeBareId: true });
    if (!resTarget.ok) return jsonResponse(resTarget.payload, resTarget.status);
    if (resTarget.target !== '') {
      const own = await checkCreatorOwnership(sql, resTarget, numericWid);
      if (!own.ok) return jsonResponse(own.payload, own.status);
    }
    const snapRes = resolveExplicitNonEmptyString(body, searchParams, ['snapshot_id', 'id'], 'snapshot_id');
    if (!snapRes.ok) return jsonResponse(snapRes.payload, snapRes.status);
    const pinRes = resolveExplicitNonEmptyString(body, searchParams, ['pin_id'], 'pin_id');
    if (!pinRes.ok) return jsonResponse(pinRes.payload, pinRes.status);
    const snapshotId = snapRes.value;
    const pinId = pinRes.value;
    if (!snapshotId || !pinId) return jsonResponse({ error: 'snapshot_id and pin_id are required' }, 400);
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
        success: false, error: 'PIN_SNAPSHOT_SHARED',
        message: 'Pin is shared across multiple workspaces; historical snapshots cannot be deleted globally.'
      }, 409);
    }
    let delRes;
    try {
      delRes = await deletePinSnapshotByTarget({
        sql, pinId, rawTarget: snapshotId,
        fallbackDate: searchParams.get('date') || body.date || null,
        throwOnError: true
      });
    } catch (err) {
      console.error(`[CreatorsRoute.DELETE snapshots] delete failed for pin ${pinId}:`, err?.message || err);
      return jsonResponse({ success: false, error: 'SNAPSHOT_DELETE_FAILED', message: err?.message || String(err) }, 500);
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
