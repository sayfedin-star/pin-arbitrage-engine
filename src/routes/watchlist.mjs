/**
 * src/routes/watchlist.mjs
 *
 * V4 Unified Workspace Watchlist Native Fastify Route Plugin (`/api/watchlist` & `/api/watchlist/:id`).
 * Strictly isolated per active `workspaceId` with `Cache-Control: private, no-store` + `Vary: Cookie`.
 */

import {
  redactSecrets,
  jsonResponse,
  buildCanonicalCacheKey,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';
import { invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  VALID_WATCHLIST_TYPES,
  VALID_CREATOR_TRACKING_MODES,
  assertFolderInWorkspace
} from '../modules/workspaces/context.mjs';
import {
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem,
  removeWatchlistItem
} from '../modules/workspaces/tracking.mjs';
import { WATCHLIST_GET_200_SCHEMA } from './schemas/hot-responses.mjs';

async function bustRadarCaches(workspaceId, pinId = null) {
  const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const cleanPid = pinId ? String(pinId).trim() : '';
  await Promise.all([
    Promise.resolve(invalidateEdgeCache('creators')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache('domains:leaderboard')).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:search:autocomplete`)).catch(() => {}),
    ...(cleanPid
      ? [
          Promise.resolve(invalidateEdgeCache(`pin:dossier?pin_id=${cleanPid}`)).catch(() => {}),
          Promise.resolve(invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: cleanPid, workspace_id: effectiveWid }))).catch(() => {})
        ]
      : [])
  ]);
  await invalidateGlobalPulseCache(effectiveWid).catch(() => {});
}

export async function watchlistRoutesPlugin(app) {
  // 1. GET /api/watchlist
  app.get('/api/watchlist', {
    schema: { response: { 200: WATCHLIST_GET_200_SCHEMA } }
  }, async (request, reply) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const entityType = searchParams?.get('entity_type') || null;
      const limit = Number(searchParams?.get('limit') || 250);
      const offset = Number(searchParams?.get('offset') || 0);
      const result = await listWatchlist(sql, { workspaceId, entityType, limit, offset });
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        valid_entity_types: VALID_WATCHLIST_TYPES,
        valid_creator_tracking_modes: VALID_CREATOR_TRACKING_MODES,
        ...result
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500, -1);
    }
  });

  // 2. POST /api/watchlist
  app.post('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const rawFolderId = body?.added_from_folder_id ?? body?.folder_id ?? null;
      if (rawFolderId !== null && rawFolderId !== undefined && String(rawFolderId).trim() !== '') {
        const parsedFolder = Number(rawFolderId);
        if (!Number.isInteger(parsedFolder) || parsedFolder <= 0) {
          return jsonResponse({ success: false, error: 'Valid positive integer folder_id is required' }, 400, -1);
        }
        await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      }
      const item = await upsertWatchlistItem(sql, {
        workspaceId,
        entityType: body?.entity_type,
        entityKey: body?.entity_key ?? body?.username ?? body?.domain ?? body?.pin_id,
        creatorTrackingMode: body?.creator_tracking_mode ?? 'metrics_only',
        notes: body?.notes ?? '',
        addedFromFolderId: rawFolderId
      });
      await bustRadarCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      return jsonResponse({ success: true, item }, 201, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 3. PATCH /api/watchlist/:id
  app.patch('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const rawId = String(request.params?.id || '');
    if (!/^\d+$/.test(rawId)) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Endpoint '/api/watchlist/${rawId}' not found on pin-arbitrage-engine API.` }, 404, -1);
    }
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    const id = Number(rawId);
    try {
      const body = await request.json().catch(() => ({}));
      const item = await updateWatchlistItem(sql, {
        workspaceId,
        id,
        creatorTrackingMode: body?.creator_tracking_mode,
        notes: body?.notes
      });
      await bustRadarCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      return jsonResponse({ success: true, item }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 4. DELETE /api/watchlist/:id
  app.delete('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const rawId = String(request.params?.id || '');
    if (!/^\d+$/.test(rawId)) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Endpoint '/api/watchlist/${rawId}' not found on pin-arbitrage-engine API.` }, 404, -1);
    }
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    const id = Number(rawId);
    try {
      const result = await removeWatchlistItem(sql, { workspaceId, id });
      const deletedPinKey = result?.entity_type === 'pin'
        ? result.entity_key
        : (result?.deleted?.entity_type === 'pin' ? result.deleted.entity_key : null);
      await bustRadarCaches(workspaceId, deletedPinKey);
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });
}
