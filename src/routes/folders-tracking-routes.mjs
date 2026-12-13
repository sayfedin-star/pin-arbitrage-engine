/**
 * src/routes/folders-tracking-routes.mjs
 *
 * Extracted Campaign Folder Tracked Pins, Pin Graph Seeds, Promoted Ads & Manual Hunt
 * sub-routes (`< 330 LOC`). Mounted by `src/routes/folders-subroutes.mjs`.
 */

import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { invalidateFolderCache } from '../lib/cache-registry.mjs';
import { invalidateKeywordTaxonomyCache } from '../modules/keywords/keyword-taxonomy-service.mjs';
import {
  addCampaignTrackedPins,
  getCampaignTrackedPinsSummary,
  removeCampaignTrackedPin,
  listCampaignPinGraphSeeds,
  addCampaignPinGraphSeeds,
  removeCampaignPinGraphSeed
} from '../modules/workspaces/tracking.mjs';
import { bulkDismissCampaignTrackedPins } from '../modules/workspaces/campaign-tracking-service.mjs';
import { listFolderPromotedPins } from '../modules/keywords/serp-promoted-store.mjs';
import { triggerManualFolderNewbornHunt } from '../modules/newborn/rehunt-scheduler.mjs';
import { launchManualRelatedSeedDeep } from '../modules/related-pins/seed-deep-dispatch.mjs';
import { buildHuntOverridesFromBody } from './newborn-helpers.mjs';
import {
  jsonResponse,
  invalidateWorkspaceEdgeCache,
  isValidPinId,
  handleScopedHttpError,
  redactSecrets
} from '../http/security-and-response.mjs';

const isBadPrimScalar = (v) => v !== undefined && v !== null && typeof v !== 'string' && typeof v !== 'number';
const hasBadPrimList = (v) => v !== undefined && v !== null && (Array.isArray(v)
  ? v.some((x) => typeof x !== 'string' && typeof x !== 'number')
  : (typeof v !== 'string' && typeof v !== 'number'));

export function registerFolderTrackingSubroutes(app, {
  invalidateFolderCrossCaches,
  requireOwnedFolder
}) {
  const bustFolderTrackingCaches = async (workspaceId, folderId) => {
    invalidateFolderCache(folderId, workspaceId);
    invalidateKeywordTaxonomyCache(workspaceId);
    await Promise.all([
      Promise.resolve(invalidateFolderCrossCaches(workspaceId, folderId)).catch(() => {}),
      Promise.resolve(invalidateWorkspaceEdgeCache(
        workspaceId,
        'pins',
        'folders',
        'newborn',
        'search:autocomplete',
        'watchlist'
      )).catch(() => {})
    ]);
  };

  // 4. Tracked pins: /api/folders/:id/tracked-pins/*
  app.get('/api/folders/:id/tracked-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const sourceType = searchParams.get('source_type') || searchParams.get('source') || null;
    const limit = Number(searchParams.get('limit') || 250);
    const offset = Number(searchParams.get('offset') || 0);
    const summary = await getCampaignTrackedPinsSummary(sql, {
      folderId: own.folderId,
      workspaceId,
      sourceType,
      limit,
      offset,
      verifiedFolder: own.folderRow
    });
    return jsonResponse({
      success: true,
      folder_id: summary.folder_id,
      workspace_id: summary.workspace_id,
      serp_top_n: summary.serp_top_n,
      total: summary.total,
      source_counts: summary.source_counts,
      tracked_pins: summary.items,
      items: summary.items
    }, 200, 15);
  });

  app.post('/api/folders/:id/tracked-pins', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (hasBadPrimList(body.pin_ids) || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source) || isBadPrimScalar(body.source_ref)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_ids or source_type value.' }, 400);
    }
    if (body.execution_mode !== undefined && body.execution_mode !== null && typeof body.execution_mode !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'execution_mode must be a string.' }, 400);
    }
    const explicitExecMode = typeof body.execution_mode === 'string' && body.execution_mode.trim()
      ? body.execution_mode.trim()
      : null;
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
      return handleScopedHttpError(err, [400, 404, 409, 429, 502, 503]);
    }
    await bustFolderTrackingCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, ...result });
  });

  // Exact +1 dedicated POST route for atomic bulk tracked-pin dismissal (up to 500 pin IDs, active-search guarded)
  app.post('/api/folders/:id/tracked-pins/dismiss', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid source_type value.' }, 400);
    }
    const rawPinIds = body.pin_ids !== undefined ? body.pin_ids : body.pinIds;
    const sourceType = body.source_type ?? body.source ?? null;
    let result;
    try {
      result = await bulkDismissCampaignTrackedPins(sql, {
        folderId: own.folderId,
        workspaceId,
        pinIds: rawPinIds,
        sourceType,
        verifiedFolder: own.folderRow
      });
    } catch (err) {
      return handleScopedHttpError(err, [400, 404, 409]);
    }
    if (result.dismissed_count > 0) {
      await bustFolderTrackingCaches(workspaceId, own.folderId);
    }
    return jsonResponse({ success: true, ...result });
  });

  app.delete('/api/folders/:id/tracked-pins/:pinId', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const pinId = String(request.params?.pinId || '').trim();
    const sourceType = searchParams.get('source_type') || searchParams.get('source') || null;
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignTrackedPin(sql, {
      folderId: own.folderId,
      workspaceId,
      pinId,
      sourceType,
      verifiedFolder: own.folderRow
    });
    if (result.dismissed_count > 0 || result.removed > 0) {
      await bustFolderTrackingCaches(workspaceId, own.folderId);
    }
    return jsonResponse({ success: true, ...result });
  });

  // 4B. Campaign Promoted Ads tab: GET /api/folders/:id/promoted-ads
  app.get('/api/folders/:id/promoted-ads', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const activeOnly = searchParams.get('active_only') === 'true';
    const limit = Math.max(1, Math.min(500, Number(searchParams.get('limit') || 200)));
    const result = await listFolderPromotedPins(sql, own.folderId, {
      workspaceId,
      activeOnly,
      limit,
      verifiedFolder: own.folderRow
    });
    return jsonResponse({ success: true, workspace_id: workspaceId, ...result }, 200, 15);
  });

  // 5. Pin graph seeds: /api/folders/:id/pin-graph-seeds/*
  app.get('/api/folders/:id/pin-graph-seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const status = searchParams.get('status') || null;
    const seeds = await listCampaignPinGraphSeeds(sql, { folderId: own.folderId, workspaceId, status, verifiedFolder: own.folderRow });
    return jsonResponse({
      success: true,
      folder_id: own.folderId,
      workspace_id: workspaceId,
      total: seeds.length,
      pin_graph_seeds_count: seeds.length,
      seeds
    }, 200, 15);
  });

  app.post('/api/folders/:id/pin-graph-seeds', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (
      hasBadPrimList(body.pin_ids) ||
      hasBadPrimList(body.seed_pin_ids) ||
      isBadPrimScalar(body.pin_id) ||
      isBadPrimScalar(body.seed_pin_id) ||
      isBadPrimScalar(body.source_type) ||
      isBadPrimScalar(body.source) ||
      isBadPrimScalar(body.depth)
    ) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid seed pin_ids or source_type.' }, 400);
    }
    const rawPinsInput = body.pin_ids !== undefined
      ? body.pin_ids
      : (body.seed_pin_ids !== undefined
        ? body.seed_pin_ids
        : (body.pin_id !== undefined ? [body.pin_id] : (body.seed_pin_id !== undefined ? [body.seed_pin_id] : [])));
    const rawPinList = Array.isArray(rawPinsInput) ? rawPinsInput : (rawPinsInput !== null ? [rawPinsInput] : []);
    if (
      rawPinList.length === 0 ||
      rawPinList.some((id) => (typeof id !== 'string' && typeof id !== 'number') || !isValidPinId(String(id).trim()))
    ) {
      return jsonResponse({
        success: false,
        error: 'BAD_REQUEST',
        message: 'Provide at least one valid numeric pin_id (10-30 digits).'
      }, 400);
    }
    const cleanPinIds = Array.from(new Set(rawPinList.map((id) => String(id).trim()))).sort((a, b) => a.localeCompare(b));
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
        return handleScopedHttpError(err, [400, 404, 409]);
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
      return handleScopedHttpError(err, [400, 404, 409]);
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
  app.post('/api/folders/:id/newborn-hunt', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    const rawKeywords = Array.isArray(body?.keywords)
      ? body.keywords
      : (typeof body?.keywords === 'string'
        ? body.keywords.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
        : null);
    const settingsOverrides = buildHuntOverridesFromBody(body);
    try {
      const result = await triggerManualFolderNewbornHunt(sql, {
        env,
        workspaceId,
        folderId: own.folderId,
        keywords: rawKeywords,
        executionMode: body?.execution_mode ?? null,
        settingsOverrides,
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
      if (err?.status >= 400 && err?.status < 500) {
        return jsonResponse({
          success: false,
          error: err.code || (err.status === 409 ? 'CONFLICT' : 'BAD_REQUEST'),
          message: err.message
        }, err.status, -1);
      }
      throw err;
    }
  });
}
