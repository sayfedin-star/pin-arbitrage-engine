/**
 * src/routes/watchlist.mjs
 *
 * V6 Unified Workspace Watchlist Native Fastify Route Plugin (`/api/watchlist` & `/api/watchlist/:id`).
 * Strictly isolated per active `workspaceId` with `Cache-Control: private, no-store` + `Vary: Cookie`.
 */

import {
  redactSecrets,
  jsonResponse,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  safeWaitUntil,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache, invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { invalidateKeywordTaxonomyCache } from '../modules/keywords/keyword-taxonomy-service.mjs';
import { quickPulseCreator, runFullSweepCreator } from '../modules/creators/creator-analytics.mjs';
import {
  VALID_WATCHLIST_TYPES,
  VALID_WATCHLIST_SWEEP_MODES,
  VALID_CREATOR_TRACKING_MODES,
  assertFolderInWorkspace,
  getWorkspaceSettingsBundle,
  resolveActivePinterestCookie
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem,
  removeWatchlistItem,
  removeWatchlistItemByEntity
} from '../modules/workspaces/tracking.mjs';
import { API_ERROR_RESPONSES, WATCHLIST_GET_200_SCHEMA } from './schemas/hot-responses.mjs';
import { normalizeExternalDomain } from '../domain/pin-intelligence.mjs';
import { registerWatchlistRelatedRoutes } from './watchlist-related-routes.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';

async function bustRadarCaches(workspaceId, pinId = null) {
  const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
  invalidateWorkspaceCaches(effectiveWid, pinId ? { pinId } : {});
  invalidateFolderCache(null, effectiveWid);
  invalidateKeywordTaxonomyCache(effectiveWid);
  await Promise.all([
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:`)).catch(() => {}),
    Promise.resolve(invalidateWorkspaceEdgeCache(
      effectiveWid,
      'pins',
      'folders',
      'keywords',
      'newborn',
      'search:autocomplete',
      'watchlist',
      'domains:leaderboard',
      'domains:dossier',
      'creators'
    )).catch(() => {})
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
    schema: {
      response: {
        200: WATCHLIST_GET_200_SCHEMA,
        ...API_ERROR_RESPONSES
      }
    }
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
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const rawEntityType = typeof body?.entity_type === 'string' ? body.entity_type.trim().toLowerCase() : '';
      let rawEntityKey = body?.entity_key ?? body?.username ?? body?.domain ?? body?.pin_id;
      if (rawEntityType === 'domain') {
        const rawDomainStr = typeof rawEntityKey === 'string' ? rawEntityKey.trim() : '';
        const canonicalDomain = rawDomainStr && !/[\s[\]{}<>"']/.test(rawDomainStr)
          ? normalizeExternalDomain(rawDomainStr)
          : '';
        if (!canonicalDomain) {
          return jsonResponse({ success: false, error: 'Valid external domain is required' }, 400, -1);
        }
        rawEntityKey = canonicalDomain;
      }
      const rawFolderId = body?.added_from_folder_id ?? body?.folder_id ?? null;
      let parsedFolder = null;
      if (rawFolderId !== null && rawFolderId !== undefined && (typeof rawFolderId !== 'string' || rawFolderId.trim() !== '')) {
        parsedFolder = parseStrictPositiveInt(rawFolderId);
        if (!parsedFolder) {
          return jsonResponse({ success: false, error: 'Valid positive integer folder_id is required' }, 400, -1);
        }
        await assertFolderInWorkspace(sql, parsedFolder, workspaceId);
      }
      const item = await upsertWatchlistItem(sql, {
        workspaceId,
        entityType: body?.entity_type,
        entityKey: rawEntityKey,
        sweepMode: body?.sweep_mode,
        creatorTrackingMode: body?.creator_tracking_mode,
        isPaused: body?.is_paused,
        notes: body?.notes !== undefined ? body.notes : (body?.display_label ?? ''),
        addedFromFolderId: rawFolderId
      });
      const fleetDispatched = await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item);
      await bustRadarCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      if (!fleetDispatched && !item?.is_paused) {
        schedulePostCrawlFanout({
          sql,
          env,
          ctx,
          workspaceId,
          folderId: parsedFolder,
          source: 'watchlist_upsert',
          scopes: ['watchlist', 'creators', 'domains', 'pins']
        });
      }
      return jsonResponse({ success: true, item, fleet_dispatched: fleetDispatched }, 201, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 400, -1);
    }
  });

  // 3. PATCH /api/watchlist/:id
  app.patch('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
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
        notes: body?.notes,
        ...(body?.added_from_folder_id === null ? { addedFromFolderId: null } : {})
      });
      const fleetDispatched = await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item);
      await bustRadarCaches(workspaceId, item?.entity_type === 'pin' ? item.entity_key : null);
      if (!fleetDispatched && !item?.is_paused) {
        schedulePostCrawlFanout({
          sql,
          env,
          ctx,
          workspaceId,
          folderId: item?.added_from_folder_id ?? null,
          source: 'watchlist_update',
          scopes: ['watchlist', 'creators', 'domains', 'pins']
        });
      }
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

  // 4C. POST /api/watchlist/:id/sync — Manual creator Sync Now (allows paused Full Sweep without 403 or unpausing)
  app.post('/api/watchlist/:id/sync', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    const id = parseStrictPositiveInt(String(request.params?.id || ''));
    if (!id) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer watchlist item ID is required.' }, 400, -1);
    }
    if (!sql) {
      return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const rows = await sql`
        SELECT id, workspace_id, entity_type, entity_key, sweep_mode, is_paused
        FROM workspace_watchlist
        WHERE id = ${id} AND workspace_id = ${workspaceId}
        LIMIT 1;
      `;
      const row = Array.isArray(rows) ? (rows[0] || null) : null;
      if (!row) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Watchlist item #${id} not found in active workspace.` }, 404, -1);
      }
      if (String(row.entity_type || '').toLowerCase() !== 'creator') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Manual creator sync is only supported for creator watchlist entries.' }, 400, -1);
      }

      const username = String(row.entity_key || '').trim();
      const storedMode = String(row.sweep_mode || '').toLowerCase() === 'full_sweep' ? 'full_sweep' : 'metrics_only';
      const requestedMode = String(body?.crawl_mode || '').toLowerCase();
      const isFull = requestedMode === 'metrics_only' || requestedMode === 'pulse_only'
        ? false
        : (storedMode === 'full_sweep');
      const crawlMode = isFull ? 'full_sweep' : 'metrics_only';

      const bundle = await getWorkspaceSettingsBundle(sql, workspaceId);
      const wsMode = String(bundle?.wsSettings?.execution_mode || 'fleet').toLowerCase() === 'direct' ? 'direct' : 'fleet';
      const reqExec = String(body?.execution_mode || '').toLowerCase();
      const execMode = (reqExec === 'direct' || reqExec === 'fleet') ? reqExec : wsMode;

      if (execMode === 'fleet') {
        const ghAuth = resolveGitHubAuth(env, { allowPat: true });
        if (!ghAuth?.token) {
          return jsonResponse({
            success: false,
            error: 'GITHUB_TOKEN_MISSING',
            code: 'GITHUB_TOKEN_MISSING',
            message: 'GitHub Actions token is not configured for fleet sync.'
          }, 503, -1);
        }
        if (isFull) {
          await sql`
            INSERT INTO competitor_profiles (username, display_name, updated_at)
            VALUES (${username}, ${username}, NOW())
            ON CONFLICT (username) DO UPDATE SET
              metadata = (CASE WHEN jsonb_typeof(competitor_profiles.metadata) = 'object' THEN competitor_profiles.metadata ELSE '{}'::jsonb END) - 'profile_pulse_only',
              updated_at = NOW();
          `;
        }
        const dRes = await dispatchGitHubWorkflow(env, {
          workflowFile: 'crawler-pipeline.yml',
          allowPat: true,
          inputs: {
            target_account: username,
            crawl_mode: isFull ? 'sharded_boards' : 'pulse_only',
            workspace_id: String(workspaceId)
          }
        });
        if (!dRes?.ok) {
          return jsonResponse({
            success: false,
            error: 'FLEET_DISPATCH_FAILED',
            message: redactSecrets(dRes?.error || 'Failed to dispatch creator sync workflow.')
          }, 502, -1);
        }
        await bustRadarCaches(workspaceId);
        return jsonResponse({
          success: true,
          dispatched: true,
          accepted: true,
          queued: true,
          execution_mode: 'fleet',
          crawl_mode: crawlMode,
          is_paused: Boolean(row.is_paused),
          username
        }, 202, -1);
      }

      const cb = await checkPinterestCircuitBreaker(env, 'www');
      if (cb?.active) {
        const retrySec = Math.max(1, Number(cb.remaining_seconds ?? cb.remainingSeconds) || 60);
        reply.header('Retry-After', String(retrySec));
        reply.header('X-Circuit-Breaker', 'OPEN');
        return jsonResponse({
          success: false,
          error: 'CIRCUIT_BREAKER_OPEN',
          message: `Pinterest www host circuit breaker active (${retrySec}s remaining).`,
          retry_after: retrySec
        }, 429, -1);
      }

      const profRows = await sql`
        INSERT INTO competitor_profiles (username, display_name, updated_at)
        VALUES (${username}, ${username}, NOW())
        ON CONFLICT (username) DO UPDATE SET updated_at = NOW()
        RETURNING id, username;
      `;
      const profileId = Number(profRows?.[0]?.id) || username;
      const resolvedCookie = await resolveActivePinterestCookie(sql, { workspaceId, env });
      const cookie = resolvedCookie?.rawCookie || '';

      if (!isFull) {
        const result = await quickPulseCreator(sql, profileId, cookie, { workspaceId, pulseOnly: true });
        await bustRadarCaches(workspaceId);
        schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_direct_pulse', scopes: ['watchlist', 'creators'] });
        return jsonResponse({
          success: true,
          execution_mode: 'direct',
          crawl_mode: 'metrics_only',
          is_paused: Boolean(row.is_paused),
          username,
          ...result
        }, 200, -1);
      }

      safeWaitUntil(ctx, async () => {
        try {
          await runFullSweepCreator(sql, profileId, { workspaceId, env });
          await bustRadarCaches(workspaceId);
          schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_direct_full_sweep', scopes: ['watchlist', 'creators', 'pins', 'domains'] });
        } catch (err) {
          if (err?.message && (err.message.includes('429') || err.message.includes('403'))) {
            await tripPinterestCircuitBreaker(env, `Rate limit in watchlist manual full sweep: ${err.message}`, 900, err?.host || 'www').catch(() => {});
          }
        }
      }, 'watchlistCreatorManualFullSweep');

      return jsonResponse({
        success: true,
        accepted: true,
        queued: true,
        execution_mode: 'direct',
        crawl_mode: 'full_sweep',
        is_paused: Boolean(row.is_paused),
        username,
        message: 'Creator full sweep queued in background.'
      }, 202, -1);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err.status || 500, -1);
    }
  });

  // 5. Watchlist Pins Related Extraction (+2 routes: extract-related & scheduled-related/trigger)
  registerWatchlistRelatedRoutes(app);
}
