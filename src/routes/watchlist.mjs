/**
 * src/routes/watchlist.mjs
 *
 * V5 Unified Workspace Watchlist Native Fastify Route Plugin (`/api/watchlist` & `/api/watchlist/:id`).
 * Strictly isolated per active `workspaceId` with `Cache-Control: private, no-store` + `Vary: Cookie`.
 */

import {
  redactSecrets,
  jsonResponse,
  buildCanonicalCacheKey,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  VALID_WATCHLIST_TYPES,
  VALID_WATCHLIST_SWEEP_MODES,
  VALID_CREATOR_TRACKING_MODES,
  assertFolderInWorkspace
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem,
  removeWatchlistItem,
  removeWatchlistItemByEntity
} from '../modules/workspaces/tracking.mjs';
import { WATCHLIST_GET_200_SCHEMA } from './schemas/hot-responses.mjs';

async function bustRadarCaches(workspaceId, pinId = null) {
  const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  const cleanPid = pinId ? String(pinId).trim() : '';
  invalidateFolderCache(null, effectiveWid);
  await Promise.all([
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:`)).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:creators`)).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:domains:leaderboard`)).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:domains:dossier`)).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:keywords`)).catch(() => {}),
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:newborn`)).catch(() => {}),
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

async function maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item) {
  if (
    !item ||
    String(item.entity_type || '').toLowerCase() !== 'creator' ||
    item.sweep_mode !== 'full_sweep' ||
    item.is_paused ||
    item.should_dispatch_full_sweep === false
  ) {
    return false;
  }
  const ghAuth = resolveGitHubAuth(env, { allowPat: true });
  if (!ghAuth?.token) {
    return false;
  }
  await sql`
    INSERT INTO competitor_profiles (username, display_name, updated_at)
    VALUES (${item.entity_key}, ${item.entity_key}, NOW())
    ON CONFLICT (username) DO UPDATE SET
      metadata = (CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only',
      updated_at = NOW();
  `;
  const dRes = await dispatchGitHubWorkflow(env, {
    workflowFile: 'crawler-pipeline.yml',
    allowPat: true,
    inputs: {
      target_account: item.entity_key,
      crawl_mode: 'sharded_boards',
      workspace_id: String(workspaceId)
    }
  }).catch(() => ({ ok: false }));
  return Boolean(dRes?.ok);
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
        valid_sweep_modes: VALID_WATCHLIST_SWEEP_MODES,
        valid_creator_tracking_modes: VALID_CREATOR_TRACKING_MODES,
        ...result
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500, -1);
    }
  });

  // 2. POST /api/watchlist
  app.post('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const rawFolderId = body?.added_from_folder_id ?? body?.folder_id ?? null;
      if (rawFolderId !== null && rawFolderId !== undefined && (typeof rawFolderId !== 'string' || rawFolderId.trim() !== '')) {
        const parsedFolder = parseStrictPositiveInt(rawFolderId);
        if (!parsedFolder) {
          return jsonResponse({ success: false, error: 'Valid positive integer folder_id is required' }, 400, -1);
        }
        await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      }
      const item = await upsertWatchlistItem(sql, {
        workspaceId,
        entityType: body?.entity_type,
        entityKey: body?.entity_key ?? body?.username ?? body?.domain ?? body?.pin_id,
        sweepMode: body?.sweep_mode,
        creatorTrackingMode: body?.creator_tracking_mode,
        isPaused: body?.is_paused,
        notes: body?.notes !== undefined ? body.notes : (body?.display_label ?? ''),
        addedFromFolderId: rawFolderId
      });
      const fleetDispatched = await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item);
      await bustRadarCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      return jsonResponse({ success: true, item, fleet_dispatched: fleetDispatched }, 201, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 3. PATCH /api/watchlist/:id
  app.patch('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const rawId = String(request.params?.id || '');
    const id = parseStrictPositiveInt(rawId);
    if (!id) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer watchlist item ID is required.' }, 400, -1);
    }
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const item = await updateWatchlistItem(sql, {
        workspaceId,
        id,
        sweepMode: body?.sweep_mode,
        creatorTrackingMode: body?.creator_tracking_mode,
        isPaused: body?.is_paused,
        notes: body?.notes
      });
      const fleetDispatched = await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item);
      await bustRadarCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      return jsonResponse({ success: true, item, fleet_dispatched: fleetDispatched }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 4A. DELETE /api/watchlist (Idempotent delete by entity_type + entity_key via query or JSON body)
  app.delete('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const entityType = searchParams?.get('entity_type') ?? body?.entity_type;
      const entityKey =
        searchParams?.get('entity_key') ??
        searchParams?.get('username') ??
        searchParams?.get('domain') ??
        searchParams?.get('pin_id') ??
        body?.entity_key ??
        body?.username ??
        body?.domain ??
        body?.pin_id;
      const result = await removeWatchlistItemByEntity(sql, { workspaceId, entityType, entityKey });
      await bustRadarCaches(workspaceId, result.entity_type === 'pin' ? result.entity_key : null);
      return jsonResponse({
        success: true,
        removed: result.removed,
        entity_type: result.entity_type,
        entity_key: result.entity_key,
        ...(result.id ? { id: result.id } : {})
      }, 200, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 4B. DELETE /api/watchlist/:id
  app.delete('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const rawId = String(request.params?.id || '');
    const id = parseStrictPositiveInt(rawId);
    if (!id) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer watchlist item ID is required.' }, 400, -1);
    }
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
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
