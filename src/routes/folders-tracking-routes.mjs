/**
 * src/routes/folders-tracking-routes.mjs
 *
 * Extracted Campaign Folder Tracked Pins, Pin Graph Seeds, Promoted Ads & Manual Hunt
 * sub-routes. Mounted by `src/routes/folders-subroutes.mjs`.
 */

import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { resolveEffectiveExecutionMode } from '../modules/workspaces/context.mjs';
import {
  addCampaignTrackedPins,
  getCampaignTrackedPinsSummary,
  removeCampaignTrackedPin,
  bulkDismissCampaignTrackedPins
} from '../modules/workspaces/campaign-tracking-service.mjs';
import { addCampaignPinGraphSeeds, listCampaignPinGraphSeeds, removeCampaignPinGraphSeed } from '../modules/workspaces/pin-graph-seeds-service.mjs';
import { listFolderKeywordsSlim } from '../modules/keywords/folders-read.mjs';
import { listFolderPromotedPins } from '../modules/keywords/serp-promoted-store.mjs';
import { triggerManualFolderNewbornHunt } from '../modules/newborn/rehunt-scheduler.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { buildHuntOverridesFromBody } from './newborn-helpers.mjs';
import { jsonResponse, redactSecrets } from '../http/security-and-response.mjs';
import {
  enforceArrayWireBudget,
  enforcePromotedAdsWireBudget,
  paginateArraySlice,
  parseCampaignRoomPagination
} from '../lib/wire-budget.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { parsePaginationParams, parseStrictPinIdList } from './route-helpers.mjs';

const MAX_BULK_PIN_IDS = 500;
const tooManyPinIdsResp = (cnt) => jsonResponse({ success: false, error: 'BAD_REQUEST', message: `Maximum ${MAX_BULK_PIN_IDS} pin_ids allowed per request (received ${cnt}).` }, 400);
const isBadPrimScalar = (v) => v !== undefined && v !== null && typeof v !== 'string' && typeof v !== 'number';
const hasBadPrimList = (v) => v !== undefined && v !== null && (Array.isArray(v)
  ? v.some((x) => typeof x !== 'string' && typeof x !== 'number')
  : (typeof v !== 'string' && typeof v !== 'number'));

export function registerFolderTrackingSubroutes(app, { invalidateFolderCrossCaches, requireOwnedFolder }) {
  const bustFolderTrackingCaches = async (workspaceId, folderId) => {
    await Promise.resolve(invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true, includeTaxonomy: true })).catch(() => {});
  };

  // 4. Tracked pins: /api/folders/:id/tracked-pins/*
  app.get('/api/folders/:id/tracked-pins', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pg = parseCampaignRoomPagination(searchParams, { defaultLimit: 25, maxLimit: 50 });
    try {
      const summary = await getCampaignTrackedPinsSummary(sql, {
        folderId: own.folderId,
        workspaceId,
        sourceType: searchParams.get('source_type') || searchParams.get('source') || null,
        limit: pg.limit,
        offset: pg.offset,
        verifiedFolder: own.folderRow
      });
      const total = Number(summary.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / pg.limit));
      const payload = enforceArrayWireBudget({
        success: true,
        folder_id: summary.folder_id,
        workspace_id: summary.workspace_id,
        serp_top_n: summary.serp_top_n,
        total,
        pagination: { page: pg.page, limit: pg.limit, offset: pg.offset, total, total_pages: totalPages },
        source_counts: summary.source_counts,
        items: Array.isArray(summary.items) ? summary.items : []
      }, {
        listPaths: ['items'],
        compactSteps: [(p, { truncateText }) => {
          if (Array.isArray(p?.items)) {
            p.items = p.items.map((it) => (it && typeof it === 'object'
              ? { ...it, title: truncateText(it.title, 100), board_name: truncateText(it.board_name, 60) }
              : it));
          }
        }]
      });
      return jsonResponse(payload, 200, 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 4A. Paginated & Searchable Slim Campaign Keywords: GET /api/folders/:id/keywords?fields=slim
  app.get('/api/folders/:id/keywords', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const rawFields = String(searchParams.get('fields') ?? 'slim').trim().toLowerCase() || 'slim';
    if (rawFields !== 'slim') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid fields parameter. Allowed values: slim.' }, 400);
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const q = String(searchParams.get('q') ?? searchParams.get('search') ?? '').trim();
    const { limit, offset, page } = parsePaginationParams(searchParams, { defaultLimit: 500, maxLimit: 500, limitParamNames: ['limit', 'page_size'] });
    try {
      const res = await listFolderKeywordsSlim(sql, own.folderId, { workspaceId, q, limit, offset, page, includeMeta: true });
      const payload = enforceArrayWireBudget({
        success: true,
        folder_id: own.folderId,
        workspace_id: workspaceId,
        fields: 'slim',
        ...(q ? { q } : {}),
        total: res.total,
        limit: res.limit,
        offset: res.offset,
        page: res.page,
        total_pages: res.total_pages,
        has_more: res.has_more,
        pagination: { page: res.page, limit: res.limit, offset: res.offset, total: res.total, total_pages: res.total_pages, has_more: res.has_more },
        keywords: res.keywords
      }, {
        listPaths: ['keywords'],
        compactSteps: [(p, { truncateText }) => {
          if (Array.isArray(p?.keywords)) {
            p.keywords = p.keywords.map((k) => (k && typeof k === 'object' ? { id: k.id, keyword: truncateText(k.keyword, 64), pin_count: k.pin_count } : k));
          }
        }]
      });
      const returnedLen = Array.isArray(payload.keywords) ? payload.keywords.length : 0;
      const finalHasMore = (res.offset + returnedLen) < res.total;
      if (payload.has_more !== finalHasMore) {
        payload.has_more = finalHasMore;
        if (payload.pagination) payload.pagination = { ...payload.pagination, has_more: finalHasMore };
      }
      return jsonResponse(payload, 200, refresh ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  app.post('/api/folders/:id/tracked-pins', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (Array.isArray(body.pin_ids) && body.pin_ids.length > MAX_BULK_PIN_IDS) return tooManyPinIdsResp(body.pin_ids.length);
    if (hasBadPrimList(body.pin_ids) || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source) || isBadPrimScalar(body.source_ref)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_ids or source_type value.' }, 400);
    }
    let explicitExecMode;
    try {
      explicitExecMode = resolveEffectiveExecutionMode({ requestedMode: body.execution_mode ?? null, env });
    } catch (err) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400);
    }
    const pinIds = Array.isArray(body.pin_ids) ? body.pin_ids : (body.pin_id ? [body.pin_id] : []);
    const rawSourceType = toSafePrimitiveString(body.source_type || body.source || 'newborn').trim().toLowerCase() || 'newborn';
    const effectiveSourceType = rawSourceType === 'creator' ? 'search' : rawSourceType;
    let result;
    try {
      result = await addCampaignTrackedPins(sql, {
        folderId: own.folderId,
        workspaceId,
        pinIds,
        sourceType: effectiveSourceType,
        sourceRef: toSafePrimitiveString(body.source_ref),
        executionMode: explicitExecMode,
        verifiedFolder: own.folderRow,
        env,
        ctx
      });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 429, 502, 503] });
    }
    await bustFolderTrackingCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, ...result });
  });

  // Exact +1 dedicated POST route for atomic bulk tracked-pin dismissal (up to 500 pin IDs, active-search guarded)
  app.post('/api/folders/:id/tracked-pins/dismiss', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid source_type value.' }, 400);
    }
    let result;
    try {
      result = await bulkDismissCampaignTrackedPins(sql, {
        folderId: own.folderId,
        workspaceId,
        pinIds: body.pin_ids !== undefined ? body.pin_ids : body.pinIds,
        sourceType: body.source_type ?? body.source ?? null,
        verifiedFolder: own.folderRow
      });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409] });
    }
    if (result.dismissed_count > 0) await bustFolderTrackingCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, ...result });
  });

  app.delete('/api/folders/:id/tracked-pins/:pinId', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pinId = String(request.params?.pinId || '').trim();
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignTrackedPin(sql, {
      folderId: own.folderId,
      workspaceId,
      pinId,
      sourceType: searchParams.get('source_type') || searchParams.get('source') || null,
      verifiedFolder: own.folderRow
    });
    if (result.dismissed_count > 0 || result.removed > 0) await bustFolderTrackingCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, ...result });
  });

  // 4B. Campaign Promoted Ads tab: GET /api/folders/:id/promoted-ads
  app.get('/api/folders/:id/promoted-ads', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pg = parseCampaignRoomPagination(searchParams, { defaultLimit: 10, maxLimit: 50, limitParamNames: ['page_size', 'limit'] });
    const bypassCache = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    try {
      const result = await listFolderPromotedPins(sql, own.folderId, {
        workspaceId,
        activeOnly: searchParams.get('active_only') === 'true',
        page: pg.page,
        pageSize: pg.limit,
        q: searchParams.get('q') || '',
        domain: searchParams.get('domain') || '',
        keyword: searchParams.get('keyword') || '',
        sort: searchParams.get('sort') || 'active',
        verifiedFolder: own.folderRow,
        bypassCache
      });
      return jsonResponse(enforcePromotedAdsWireBudget({ success: true, workspace_id: workspaceId, ...result }), 200, bypassCache ? 0 : 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  // 5. Pin graph seeds: /api/folders/:id/pin-graph-seeds/*
  app.get('/api/folders/:id/pin-graph-seeds', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pg = parseCampaignRoomPagination(searchParams, { defaultLimit: 25, maxLimit: 50 });
    try {
      const seeds = await listCampaignPinGraphSeeds(sql, {
        folderId: own.folderId,
        workspaceId,
        status: searchParams.get('status') || null,
        verifiedFolder: own.folderRow
      });
      const sliced = paginateArraySlice(seeds, pg);
      const payload = enforceArrayWireBudget({
        success: true,
        folder_id: own.folderId,
        workspace_id: workspaceId,
        total: sliced.total,
        pin_graph_seeds_count: sliced.total,
        pagination: { page: sliced.page, limit: sliced.limit, total: sliced.total, total_pages: sliced.total_pages },
        seeds: sliced.items
      }, {
        listPaths: ['seeds'],
        compactSteps: [(p, { truncateText }) => {
          if (Array.isArray(p?.seeds)) {
            p.seeds = p.seeds.map((s) => (s && typeof s === 'object' ? { ...s, title: truncateText(s.title, 80) } : s));
          }
        }]
      });
      return jsonResponse(payload, 200, 15);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  app.post('/api/folders/:id/pin-graph-seeds', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    const overBulkCount = Array.isArray(body.pin_ids) && body.pin_ids.length > MAX_BULK_PIN_IDS
      ? body.pin_ids.length
      : (Array.isArray(body.seed_pin_ids) && body.seed_pin_ids.length > MAX_BULK_PIN_IDS ? body.seed_pin_ids.length : 0);
    if (overBulkCount > 0) return tooManyPinIdsResp(overBulkCount);
    if (
      hasBadPrimList(body.pin_ids) || hasBadPrimList(body.seed_pin_ids)
      || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.seed_pin_id)
      || isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source) || isBadPrimScalar(body.depth)
    ) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid seed pin_ids or source_type.' }, 400);
    }
    const rawPinsInput = body.pin_ids !== undefined
      ? body.pin_ids
      : (body.seed_pin_ids !== undefined
        ? body.seed_pin_ids
        : (body.pin_id !== undefined ? [body.pin_id] : (body.seed_pin_id !== undefined ? [body.seed_pin_id] : [])));
    const rawPinList = Array.isArray(rawPinsInput) ? rawPinsInput : (rawPinsInput !== null ? [rawPinsInput] : []);
    const parsedPins = parseStrictPinIdList(rawPinList, { max: MAX_BULK_PIN_IDS });
    if (!parsedPins.ok) {
      return parsedPins.exceededMax
        ? tooManyPinIdsResp(rawPinList.length)
        : jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Provide at least one valid numeric pin_id (10-30 digits).' }, 400);
    }
    const cleanPinIds = parsedPins.pinIds;
    const cleanSource = toSafePrimitiveString(body.source_type || body.source).trim().toLowerCase() || 'manual';
    const cleanDepth = Math.min(3, Math.max(1, Math.round(Number(body.depth) || 1)));

    if (body.dispatch_now === true) {
      let dispatchResult;
      try {
        dispatchResult = await launchManualRelatedSeedDeep(sql, {
          workspaceId,
          folderId: own.folderId,
          pinIds: cleanPinIds,
          maxPages: body.max_pages ?? body.maxPages ?? 20,
          forceRecrawl: Boolean(body.force_recrawl ?? body.forceRecrawl ?? body.force),
          sourceType: cleanSource,
          env,
          verifiedFolder: own.folderRow
        });
      } catch (err) {
        return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409, 502, 503] });
      }
      if (!dispatchResult?.ok) {
        return jsonResponse({
          success: false,
          error: dispatchResult?.error || 'DISPATCH_FAILED',
          message: redactSecrets(dispatchResult?.message || 'Failed to dispatch Related Pins Fleet.')
        }, dispatchResult?.status || 502, -1);
      }
      await bustFolderTrackingCaches(workspaceId, own.folderId);
      const effectiveSource = ['manual', 'trigger', 'newborn', 'search'].includes(cleanSource) ? cleanSource : 'manual';
      const seededIds = Array.isArray(dispatchResult.seed_pin_ids) ? dispatchResult.seed_pin_ids : cleanPinIds;
      return jsonResponse({
        success: true,
        added: Number(dispatchResult.seed_count ?? seededIds.length),
        folder_id: own.folderId,
        workspace_id: workspaceId,
        source_type: effectiveSource,
        depth: cleanDepth,
        seeds: seededIds.map((pid) => ({ seed_pin_id: pid, source_type: effectiveSource, status: 'queued' })),
        dispatch: dispatchResult
      });
    }

    let result;
    try {
      result = await addCampaignPinGraphSeeds(sql, {
        folderId: own.folderId,
        workspaceId,
        pinIds: cleanPinIds,
        sourceType: cleanSource,
        depth: cleanDepth,
        verifiedFolder: own.folderRow
      });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, allowedStatuses: [400, 404, 409] });
    }
    await bustFolderTrackingCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, ...result });
  });

  app.delete('/api/folders/:id/pin-graph-seeds/:pinId', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const pinId = String(request.params?.pinId || '').trim();
    if (pinId.toLowerCase() === 'dispatch') {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Route not found.' }, 404);
    }
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignPinGraphSeed(sql, { folderId: own.folderId, workspaceId, pinId, verifiedFolder: own.folderRow });
    await bustFolderTrackingCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, ...result });
  });

  // 5B. Manual Campaign "Hunt Newborn Now": POST /api/folders/:id/newborn-hunt
  app.post('/api/folders/:id/newborn-hunt', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    const rawKeywords = Array.isArray(body?.keywords)
      ? body.keywords
      : (typeof body?.keywords === 'string' ? body.keywords.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean) : null);
    try {
      const result = await triggerManualFolderNewbornHunt(sql, {
        env,
        workspaceId,
        folderId: own.folderId,
        keywords: rawKeywords,
        executionMode: body?.execution_mode ?? null,
        settingsOverrides: buildHuntOverridesFromBody(body),
        shards: body?.shards ?? null,
        ctx,
        verifiedFolder: own.folderRow
      });
      if (!result.ok) {
        return jsonResponse({
          success: false,
          error: result.error || 'DISPATCH_FAILED',
          message: result.message || 'Failed to launch campaign Newborn hunt.',
          ...(result.guest_dead_surfaces ? { guest_dead_surfaces: result.guest_dead_surfaces } : {})
        }, result.status || 400, -1);
      }
      await bustFolderTrackingCaches(workspaceId, own.folderId);
      return jsonResponse({ success: true, ...result }, 202, -1);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply, cacheSeconds: -1, allowedStatuses: [400, 404, 409, 502, 503] });
    }
  });
}
