/**
 * src/routes/watchlist.mjs
 *
 * V6 Unified Workspace Watchlist Native Fastify Route Plugin (`/api/watchlist` & `/api/watchlist/:id`).
 * - Route-layer zero-cookie gate-before-insert pulse on `M` enrollment (0 Tarjan SCCs in `workspaces/*`)
 * - Direct `< 1s` inline zero-cookie sync for `M` (`HTTP 200` + `429` breaker + paused preservation) vs `202` async for `F`
 * - Bulk mode/tag/pause/sync updates (`POST /api/watchlist`) & bulk ID deletion (`DELETE /api/watchlist`)
 * - Full workspace-wide cross-studio cache invalidation (Watchlist + Creators + 6-hour Domains)
 */

import {
  redactSecrets, jsonResponse, checkPinterestCircuitBreaker, tripPinterestCircuitBreaker,
  safeWaitUntil
} from '../http/security-and-response.mjs';
import { resolveGitHubAuth } from '../http/github-workflow.mjs';
import { runFullSweepCreator } from '../modules/creators/creator-harvest-and-archive.mjs';
import {
  VALID_WATCHLIST_TYPES, VALID_WATCHLIST_SWEEP_MODES, VALID_CREATOR_TRACKING_MODES,
  assertFolderInWorkspace, normalizeWatchlistSweepMode, resolveEffectiveExecutionMode
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  listWatchlist, normalizeWatchlistEntityKey, assertCreatorNotInNonBusinessCache,
  upsertWatchlistItem, updateWatchlistItem,
  removeWatchlistItemByEntity, removeWatchlistItem, removeWatchlistItemsBulk
} from '../modules/workspaces/watchlist-service.mjs';
import { attachHydratedCreatorFields } from '../modules/workspaces/watchlist-helpers.mjs';
import { ensureWatchlistCompetitorProfileRow } from '../modules/workspaces/watchlist-bulk.mjs';
import { WATCHLIST_GET_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { normalizeExternalDomain } from '../domain/pin-intelligence-domain.mjs';
import { registerWatchlistRelatedRoutes } from './watchlist-related-routes.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { getSqlInstanceTag, isBypassCacheQuery } from './route-helpers.mjs';
import { boundPageParam, boundOffsetParam } from './route-bounds-helpers.mjs';
import {
  watchlistListCache, bustAllWorkspaceStudioCaches, sendBreaker429, errJson,
  dispatchCreatorFullSweepWorkflow, maybeDispatchCreatorFullSweepFleet,
  parseWatchlistItemId, runGateBeforeInsertCreatorPulse,
  runInlineZeroCookieMetricsSync, handleBulkWatchlistPost
} from './watchlist-helpers.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';

export async function watchlistRoutesPlugin(app) {
  // 1. GET /api/watchlist
  app.get('/api/watchlist', buildOkResponseSchema(WATCHLIST_GET_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const entityType = String(searchParams?.get('entity_type') || '').trim().toLowerCase() || null;
      const limit = boundPageParam(searchParams?.get('limit'), { defaultPage: 250, maxPage: 500 });
      const rawOffset = searchParams?.get('offset');
      const hasOffset = rawOffset !== null && rawOffset !== undefined && String(rawOffset).trim() !== '';
      const page = boundPageParam(searchParams?.get('page'));
      const offset = hasOffset ? boundOffsetParam(rawOffset) : boundOffsetParam((page - 1) * limit);
      const bypassCache = isBypassCacheQuery(searchParams);
      const cacheKey = `ws:${workspaceId}:watchlist:t:${entityType || 'all'}:l:${limit}:o:${offset}:db:${getSqlInstanceTag(sql)}`;
      const payload = await watchlistListCache.getOrFetch(cacheKey, async () => {
        const result = await listWatchlist(sql, { workspaceId, entityType, limit, offset });
        return {
          success: true, workspace_id: workspaceId,
          valid_entity_types: VALID_WATCHLIST_TYPES, valid_sweep_modes: VALID_WATCHLIST_SWEEP_MODES,
          valid_creator_tracking_modes: VALID_CREATOR_TRACKING_MODES, ...result
        };
      }, { forceRefresh: bypassCache });
      return jsonResponse(payload, 200, -1);
    } catch (err) { return await errJson(err, 500, { env, reply }); }
  });

  // 2. POST /api/watchlist (Single upsert + Gate-Before-Insert `M` Pulse OR Bulk mutations)
  app.post('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const body = await request.json().catch(() => ({}));
      if (Array.isArray(body?.ids) || Array.isArray(body?.item_ids)) {
        return await handleBulkWatchlistPost(sql, env, ctx, reply, workspaceId, body, request);
      }

      const rawEntityType = typeof body?.entity_type === 'string' ? body.entity_type.trim().toLowerCase() : '';
      let rawEntityKey = body?.entity_key ?? body?.username ?? body?.domain ?? body?.pin_id;
      if (rawEntityType === 'domain') {
        const rawDomainStr = typeof rawEntityKey === 'string' ? rawEntityKey.trim() : '';
        const canonicalDomain = rawDomainStr && !/[\s[\]{}<>"']/.test(rawDomainStr) ? normalizeExternalDomain(rawDomainStr) : '';
        if (!canonicalDomain) return jsonResponse({ success: false, error: 'Valid external domain is required' }, 400, -1);
        rawEntityKey = canonicalDomain;
      }

      const rawFolderId = body?.added_from_folder_id ?? body?.folder_id ?? null;
      let parsedFolder = null;
      if (rawFolderId !== null && rawFolderId !== undefined && (typeof rawFolderId !== 'string' || rawFolderId.trim() !== '')) {
        parsedFolder = parseStrictPositiveInt(rawFolderId);
        if (!parsedFolder) return jsonResponse({ success: false, error: 'Valid positive integer folder_id is required' }, 400, -1);
        await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      }

      const rawNotes = body?.notes !== undefined ? body.notes : (body?.display_label ?? '');
      if (rawNotes !== null && typeof rawNotes !== 'string') return jsonResponse({ success: false, error: 'notes must be a string.' }, 400, -1);
      const rawSweepMode = body?.sweep_mode !== undefined ? body.sweep_mode : body?.creator_tracking_mode;
      if (rawSweepMode !== undefined && rawSweepMode !== null && typeof rawSweepMode !== 'string') return jsonResponse({ success: false, error: 'sweep_mode must be a string.' }, 400, -1);
      if (body?.is_paused !== undefined && body?.is_paused !== null && typeof body?.is_paused !== 'boolean') return jsonResponse({ success: false, error: 'is_paused must be a boolean.' }, 400, -1);

      let hydratedProfile = null;
      let pulseHydrated = false;
      let checkedNonBizCache = false;
      if (rawEntityType === 'creator') {
        const cleanCreatorKey = normalizeWatchlistEntityKey('creator', rawEntityKey);
        if (!cleanCreatorKey) return jsonResponse({ success: false, error: 'Invalid entity_key for creator.' }, 400, -1);
        await assertCreatorNotInNonBusinessCache(sql, cleanCreatorKey);
        checkedNonBizCache = true;
        if (normalizeWatchlistSweepMode(rawSweepMode) === 'metrics_only') {
          const gate = await runGateBeforeInsertCreatorPulse(sql, env, reply, workspaceId, cleanCreatorKey);
          if (!gate.ok) return gate.response;
          hydratedProfile = gate.profile;
          pulseHydrated = Boolean(gate.pulsed);
        }
      }

      const item = await upsertWatchlistItem(sql, {
        workspaceId, entityType: body?.entity_type, entityKey: rawEntityKey,
        sweepMode: body?.sweep_mode, creatorTrackingMode: body?.creator_tracking_mode, isPaused: body?.is_paused,
        notes: rawNotes, addedFromFolderId: rawFolderId, skipNonBusinessCacheCheck: checkedNonBizCache
      });
      const fleetDispatched = await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item);
      await bustAllWorkspaceStudioCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      if (!fleetDispatched && !item?.is_paused) {
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId, folderId: parsedFolder, source: 'watchlist_upsert', scopes: ['watchlist', 'creators', 'domains', 'pins'] });
      }
      return jsonResponse({
        success: true, item: hydratedProfile ? attachHydratedCreatorFields(item, hydratedProfile) : item,
        fleet_dispatched: fleetDispatched, ...(pulseHydrated ? { pulse_hydrated: true } : {})
      }, 201, -1);
    } catch (err) {
      if (err?.is_personal_account && Number(err?.status) >= 400 && Number(err?.status) < 500) {
        return jsonResponse({
          success: false, error: err?.code || 'PERSONAL_ACCOUNT_NOT_ELIGIBLE',
          message: redactSecrets(err?.message || String(err)), is_personal_account: true
        }, err.status, -1);
      }
      return await errJson(err, 500, { env, reply });
    }
  });

  // 3. PATCH /api/watchlist/:id
  app.patch('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const idCheck = parseWatchlistItemId(request);
    if (!idCheck.ok) return idCheck.response;
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const body = await request.json().catch(() => ({}));
      const item = await updateWatchlistItem(sql, {
        workspaceId, id: idCheck.id, sweepMode: body?.sweep_mode, creatorTrackingMode: body?.creator_tracking_mode,
        isPaused: body?.is_paused, notes: body?.notes, ...(body?.added_from_folder_id === null ? { addedFromFolderId: null } : {})
      });
      const fleetDispatched = await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item);
      await bustAllWorkspaceStudioCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      if (!fleetDispatched && !item?.is_paused) {
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId, folderId: item?.added_from_folder_id ?? null, source: 'watchlist_update', scopes: ['watchlist', 'creators', 'domains', 'pins'] });
      }
      return jsonResponse({ success: true, item, fleet_dispatched: fleetDispatched }, 200, -1);
    } catch (err) { return await errJson(err, 500, { env, reply }); }
  });

  // 4A. DELETE /api/watchlist (Single entity delete OR Bulk ID array deletion)
  app.delete('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const body = await request.json().catch(() => ({}));
      if (Array.isArray(body?.ids) || Array.isArray(body?.item_ids)) {
        const bulkResult = await removeWatchlistItemsBulk(sql, { workspaceId, ids: Array.isArray(body.ids) ? body.ids : body.item_ids });
        await bustAllWorkspaceStudioCaches(workspaceId);
        return jsonResponse({ success: true, bulk: true, ...bulkResult }, 200, -1);
      }
      const entityType = searchParams?.get('entity_type') ?? body?.entity_type;
      const entityKey = searchParams?.get('entity_key') ?? searchParams?.get('username') ?? searchParams?.get('domain') ?? searchParams?.get('pin_id')
        ?? body?.entity_key ?? body?.username ?? body?.domain ?? body?.pin_id;
      const result = await removeWatchlistItemByEntity(sql, { workspaceId, entityType, entityKey });
      await bustAllWorkspaceStudioCaches(workspaceId, result.entity_type === 'pin' ? result.entity_key : null);
      return jsonResponse({ success: true, removed: result.removed, entity_type: result.entity_type, entity_key: result.entity_key, ...(result.id ? { id: result.id } : {}) }, 200, -1);
    } catch (err) { return await errJson(err, 500, { env, reply }); }
  });

  // 4B. DELETE /api/watchlist/:id
  app.delete('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const idCheck = parseWatchlistItemId(request);
    if (!idCheck.ok) return idCheck.response;
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const result = await removeWatchlistItem(sql, { workspaceId, id: idCheck.id });
      const deletedPinKey = result?.entity_type === 'pin' ? result.entity_key : (result?.deleted?.entity_type === 'pin' ? result.deleted.entity_key : null);
      await bustAllWorkspaceStudioCaches(workspaceId, deletedPinKey);
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) { return await errJson(err, 500, { env, reply }); }
  });

  // 4C. POST /api/watchlist/:id/sync — Direct `< 1s` inline zero-cookie pulse for `M` (`200`), async `202` for `F`
  app.post('/api/watchlist/:id/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const idCheck = parseWatchlistItemId(request);
    if (!idCheck.ok) return idCheck.response;
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const body = await request.json().catch(() => ({}));
      const rows = await sql`
        SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused
        FROM workspace_watchlist WHERE id = ${idCheck.id} AND workspace_id = ${workspaceId} LIMIT 1;
      `;
      const row = Array.isArray(rows) ? (rows[0] || null) : null;
      if (!row) return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Watchlist item #${idCheck.id} not found in active workspace.` }, 404, -1);
      if (String(row.entity_type || '').toLowerCase() !== 'creator') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Manual creator sync is only supported for creator watchlist entries.' }, 400, -1);
      }

      const username = String(row.entity_key || '').trim();
      const storedMode = String(row.sweep_mode || '').toLowerCase() === 'full_sweep' ? 'full_sweep' : 'metrics_only';
      const requestedMode = String(body?.crawl_mode || '').toLowerCase();
      const isFull = (requestedMode === 'metrics_only' || requestedMode === 'pulse_only')
        ? false
        : ((requestedMode === 'full_sweep' || requestedMode === 'sharded_boards') ? true : storedMode === 'full_sweep');

      if (!isFull) {
        const cb = await checkPinterestCircuitBreaker(env, 'www');
        if (cb?.active) return sendBreaker429(reply, cb);
        try {
          const result = await runInlineZeroCookieMetricsSync(sql, workspaceId, username);
          await bustAllWorkspaceStudioCaches(workspaceId);
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_direct_pulse', scopes: ['watchlist', 'creators', 'domains'] });
          return jsonResponse({ success: true, execution_mode: 'direct', crawl_mode: 'metrics_only', is_paused: Boolean(row.is_paused), username, ...result }, 200, -1);
        } catch (pulseErr) {
          const msg = redactSecrets(pulseErr?.message || String(pulseErr));
          if (pulseErr?.status === 429 || msg.includes('429')) {
            await tripPinterestCircuitBreaker(env, `Rate limit in watchlist inline M sync (@${username}): ${msg}`, 900, 'www').catch(() => {});
            return sendBreaker429(reply, { remaining_seconds: 60 });
          }
          throw pulseErr;
        }
      }

      let execMode;
      try {
        execMode = resolveEffectiveExecutionMode({ requestedMode: body?.execution_mode ?? null, env });
      } catch (err) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: err.message }, 400, -1);
      }

      if (execMode === 'fleet') {
        if (!resolveGitHubAuth(env, { allowPat: true })?.token) {
          return jsonResponse({ success: false, error: 'GITHUB_TOKEN_MISSING', code: 'GITHUB_TOKEN_MISSING', message: 'GitHub Actions token is not configured for fleet sync.' }, 503, -1);
        }
        const dRes = await dispatchCreatorFullSweepWorkflow(sql, env, workspaceId, username);
        if (!dRes?.ok) return jsonResponse({ success: false, error: 'FLEET_DISPATCH_FAILED', message: redactSecrets(dRes?.error || 'Failed to dispatch creator sync workflow.') }, 502, -1);
        await bustAllWorkspaceStudioCaches(workspaceId);
        return jsonResponse({ success: true, dispatched: true, accepted: true, queued: true, execution_mode: 'fleet', crawl_mode: 'full_sweep', is_paused: Boolean(row.is_paused), username }, 202, -1);
      }

      const cb = await checkPinterestCircuitBreaker(env, 'www');
      if (cb?.active) return sendBreaker429(reply, cb);
      const profileId = await ensureWatchlistCompetitorProfileRow(sql, username);
      safeWaitUntil(ctx, async () => {
        try {
          await runFullSweepCreator(sql, profileId, { workspaceId, env });
          await bustAllWorkspaceStudioCaches(workspaceId);
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_direct_full_sweep', scopes: ['watchlist', 'creators', 'pins', 'domains'] });
        } catch (err) {
          if (err?.message && (err.message.includes('429') || err.message.includes('403'))) {
            await tripPinterestCircuitBreaker(env, `Rate limit in watchlist manual full sweep: ${err.message}`, 900, err?.host || 'www').catch(() => {});
          }
        }
      }, 'watchlistCreatorManualFullSweep');

      return jsonResponse({ success: true, accepted: true, queued: true, execution_mode: 'direct', crawl_mode: 'full_sweep', is_paused: Boolean(row.is_paused), username, message: 'Creator full sweep queued in background.' }, 202, -1);
    } catch (err) { return await errJson(err, 500, { env, reply }); }
  });

  // 5. Watchlist Pins Related Extraction (+2 routes: extract-related & scheduled-related/trigger)
  registerWatchlistRelatedRoutes(app);
}
