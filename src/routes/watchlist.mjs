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
  safeWaitUntil, invalidateEdgeCache, invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import { dispatchGitHubWorkflow, resolveGitHubAuth } from '../http/github-workflow.mjs';
import {
  domainIntelligenceCache, creatorIntelligenceCache,
  invalidateFolderCache, invalidateGlobalPulseCache, invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { invalidateKeywordTaxonomyCache } from '../modules/keywords/keyword-taxonomy-service.mjs';
import { fetchUserResource } from '../core/pinterest/index.mjs';
import { syncCompetitorProfile } from '../modules/creators/competitors-crud.mjs';
import { quickPulseCreator, runFullSweepCreator } from '../modules/creators/creator-harvest-and-archive.mjs';
import { classifyFetchedCreatorProfile, upsertCreatorNonBusinessCacheBatch } from '../modules/fanout/creator-metrics-due-sql.mjs';
import {
  VALID_WATCHLIST_TYPES, VALID_WATCHLIST_SWEEP_MODES, VALID_CREATOR_TRACKING_MODES,
  assertFolderInWorkspace, getWorkspaceSettingsBundle, normalizeWatchlistSweepMode
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  listWatchlist, normalizeWatchlistEntityKey, assertCreatorNotInNonBusinessCache,
  upsertWatchlistItem, updateWatchlistItem, bulkUpdateWatchlistItems,
  removeWatchlistItemByEntity, removeWatchlistItem, removeWatchlistItemsBulk
} from '../modules/workspaces/watchlist-service.mjs';
import { attachHydratedCreatorFields } from '../modules/workspaces/watchlist-helpers.mjs';
import { parseBulkWatchlistIds, normalizeBulkUpdatePayload, ensureWatchlistCompetitorProfileRow } from '../modules/workspaces/watchlist-bulk.mjs';
import { WATCHLIST_GET_200_SCHEMA } from './schemas/hot-responses.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import { normalizeExternalDomain } from '../domain/pin-intelligence-domain.mjs';
import { registerWatchlistRelatedRoutes } from './watchlist-related-routes.mjs';
import { schedulePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { resolveEffectiveWorkspaceId } from './route-helpers.mjs';

const NO_STORE_HEADER = 'private, no-store, no-cache, must-revalidate';
const INITIAL_GLOBAL_FETCH = globalThis.fetch;

function isUnmockedOfflineTestMode(env) {
  return String(env?.NODE_ENV ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'test'
    && globalThis.fetch === INITIAL_GLOBAL_FETCH;
}

async function bustAllWorkspaceStudioCaches(workspaceId, pinId = null) {
  const effectiveWid = resolveEffectiveWorkspaceId(workspaceId);
  invalidateWorkspaceCaches(effectiveWid, { scopes: ['watchlist', 'creators', 'domains', 'pins', 'folders', 'pulse', 'search'] });
  if (pinId) invalidateWorkspaceCaches(effectiveWid, { pinId, scopes: ['pins', 'visual_lens'] });
  domainIntelligenceCache.invalidateWorkspace(effectiveWid, '');
  creatorIntelligenceCache.invalidateWorkspace(effectiveWid, '');
  invalidateFolderCache(null, effectiveWid);
  invalidateKeywordTaxonomyCache(effectiveWid);
  await Promise.all([
    Promise.resolve(invalidateEdgeCache(`ws:${effectiveWid}:`)).catch(() => {}),
    Promise.resolve(invalidateWorkspaceEdgeCache(
      effectiveWid,
      'pins', 'folders', 'keywords', 'newborn', 'search:autocomplete',
      'watchlist', 'domains', 'domains:leaderboard', 'domains:dossier', 'creators', 'pinarchive'
    )).catch(() => {})
  ]);
  await invalidateGlobalPulseCache(effectiveWid).catch(() => {});
}

function sendBreaker429(reply, cb) {
  const retrySec = Math.max(1, Number(cb?.remaining_seconds ?? cb?.remainingSeconds) || 60);
  reply.header('Retry-After', String(retrySec));
  reply.header('X-Circuit-Breaker', 'OPEN');
  return jsonResponse({
    success: false, error: 'CIRCUIT_BREAKER_OPEN',
    message: `Pinterest www host circuit breaker active (${retrySec}s remaining).`, retry_after: retrySec
  }, 429, -1);
}

const errJson = (err, fallbackStatus = 400) => jsonResponse({ success: false, error: redactSecrets(err?.message || String(err)) }, err?.status || fallbackStatus, -1);

async function dispatchCreatorFullSweepWorkflow(sql, env, workspaceId, username) {
  await ensureWatchlistCompetitorProfileRow(sql, username, { clearPulseOnly: true });
  return dispatchGitHubWorkflow(env, {
    workflowFile: 'crawler-pipeline.yml', allowPat: true,
    inputs: { target_account: username, crawl_mode: 'sharded_boards', workspace_id: String(workspaceId) }
  });
}

async function maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item) {
  if (!item || String(item.entity_type || '').toLowerCase() !== 'creator' || item.sweep_mode !== 'full_sweep' || item.is_paused || item.should_dispatch_full_sweep === false) return false;
  if (!resolveGitHubAuth(env, { allowPat: true })?.token) return false;
  const dRes = await dispatchCreatorFullSweepWorkflow(sql, env, workspaceId, item.entity_key).catch(() => ({ ok: false }));
  return Boolean(dRes?.ok);
}

function parseWatchlistItemId(request) {
  const id = parseStrictPositiveInt(String(request.params?.id || ''));
  return id
    ? { ok: true, id }
    : { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer watchlist item ID is required.' }, 400, -1) };
}

async function runGateBeforeInsertCreatorPulse(sql, env, reply, workspaceId, cleanKey) {
  const existingRows = await sql`
    SELECT id, username, display_name, avatar_url, website_url, monthly_reach, profile_views,
           total_pins, total_boards, follower_count, delta_reach_24h, delta_views_24h, last_synced_at, metadata
    FROM competitor_profiles WHERE LOWER(username) = LOWER(${cleanKey}) LIMIT 1;
  `;
  const existingProf = Array.isArray(existingRows) ? (existingRows[0] || null) : null;
  const isAlreadyHydrated = Boolean(existingProf?.id && existingProf.last_synced_at && (Number(existingProf.monthly_reach || 0) > 0 || Number(existingProf.profile_views || 0) > 0));
  if (isAlreadyHydrated || isUnmockedOfflineTestMode(env)) return { ok: true, profile: existingProf, pulsed: false };

  const cb = await checkPinterestCircuitBreaker(env, 'www');
  if (cb?.active) return { ok: false, response: sendBreaker429(reply, cb) };

  const liveRes = await fetchUserResource(cleanKey, '', { timeoutMs: 6500 });
  const classified = classifyFetchedCreatorProfile(liveRes, cleanKey);
  if (classified.classification === 'not_found') {
    await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
    return { ok: false, response: jsonResponse({ success: false, error: 'CREATOR_NOT_FOUND', message: `@${cleanKey} does not exist on Pinterest and was not added to Watchlist.` }, 404, -1) };
  }
  if (classified.classification === 'personal' || classified.classification === 'dead_shell') {
    await upsertCreatorNonBusinessCacheBatch(sql, [classified]);
    const isPersonal = classified.classification === 'personal';
    return {
      ok: false,
      response: jsonResponse({
        success: false, error: isPersonal ? 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' : 'CREATOR_NOT_ELIGIBLE',
        ...(isPersonal ? { is_personal_account: true } : {}),
        message: isPersonal
          ? `@${cleanKey} is a Pinterest Personal Account lacking business reach metrics and cannot be watchlisted.`
          : `@${cleanKey} is an inactive or empty Pinterest account and cannot be watchlisted.`
      }, 422, -1)
    };
  }
  if (classified.classification === 'transient_error') {
    if (classified.httpStatus === 429) {
      await tripPinterestCircuitBreaker(env, `Rate limit during watchlist creator pulse (@${cleanKey})`, 900, 'www').catch(() => {});
      return { ok: false, response: sendBreaker429(reply, { remaining_seconds: 60 }) };
    }
    return { ok: false, response: jsonResponse({ success: false, error: 'CREATOR_VERIFICATION_UNAVAILABLE', message: `Unable to verify @${cleanKey} on Pinterest right now (HTTP ${classified.httpStatus || 503}).` }, 503, -1) };
  }

  const synced = await syncCompetitorProfile(sql, cleanKey, '', {
    workspaceId, pulseOnly: true, forceRefresh: true, skipBoardsMetadata: true, fetchUserResource: async () => liveRes
  });
  return { ok: true, profile: synced || liveRes, pulsed: true };
}

async function runInlineZeroCookieMetricsSync(sql, workspaceId, username) {
  const profileId = await ensureWatchlistCompetitorProfileRow(sql, username);
  let capturedProfile = null;
  const pulse = await quickPulseCreator(sql, profileId, '', {
    workspaceId, pulseOnly: true,
    syncCompetitorProfileFn: async (s, u, _c, opts) => {
      const synced = await syncCompetitorProfile(s, u, '', {
        ...opts, forceRefresh: true, skipBoardsMetadata: true,
        fetchUserResource: (handle) => fetchUserResource(handle, '', { timeoutMs: 6500 })
      });
      capturedProfile = synced || null;
      return synced;
    }
  });
  if (pulse?.pruned || pulse?.protected || !capturedProfile) return pulse;
  const pickNum = (a, b) => (Number(a || 0) > 0 ? Number(a) : Number(b || 0));
  return {
    ...pulse, monthly_reach: pickNum(pulse.monthly_reach, capturedProfile.monthly_reach),
    profile_views: pickNum(pulse.profile_views, capturedProfile.profile_views),
    follower_count: pickNum(pulse.follower_count, capturedProfile.follower_count),
    total_pins: pickNum(pulse.total_pins, capturedProfile.total_pins),
    total_boards: Number(capturedProfile.total_boards || 0), website_url: capturedProfile.website_url || null,
    profile: capturedProfile || pulse.profile
  };
}

async function handleBulkWatchlistPost(sql, env, ctx, reply, workspaceId, body) {
  const rawIds = Array.isArray(body?.ids) ? body.ids : body?.item_ids;
  const parsed = normalizeBulkUpdatePayload(body);

  if (parsed.bulkAction === 'sync') {
    const cleanIds = parseBulkWatchlistIds(rawIds);
    const targetRows = await sql`
      SELECT id, entity_type, entity_key, sweep_mode, is_paused FROM workspace_watchlist
      WHERE workspace_id = ${workspaceId} AND id = ANY(${cleanIds}::bigint[]) AND entity_type = 'creator'
      ORDER BY id ASC;
    `;
    const list = Array.isArray(targetRows) ? targetRows : [];
    const metricsRows = list.filter((r) => String(r.sweep_mode || '').toLowerCase() !== 'full_sweep');
    const fullRows = list.filter((r) => String(r.sweep_mode || '').toLowerCase() === 'full_sweep');
    if (metricsRows.length > 0) {
      const cb = await checkPinterestCircuitBreaker(env, 'www');
      if (cb?.active) return sendBreaker429(reply, cb);
    }

    const results = [];
    let breakerTripped = false;
    for (const r of metricsRows) {
      if (breakerTripped) {
        results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: false, error: 'CIRCUIT_BREAKER_OPEN' });
        continue;
      }
      try {
        const res = await runInlineZeroCookieMetricsSync(sql, workspaceId, String(r.entity_key));
        results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: true, is_paused: Boolean(r.is_paused), ...res });
      } catch (err) {
        const msg = redactSecrets(err?.message || String(err));
        if (err?.status === 429 || err?.statusCode === 429 || msg.includes('429')) {
          breakerTripped = true;
          await tripPinterestCircuitBreaker(env, `Rate limit in bulk watchlist sync: ${msg}`, 900, 'www').catch(() => {});
        }
        results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'metrics_only', ok: false, error: msg });
      }
    }
    let dispatchedCount = 0;
    const hasGh = Boolean(resolveGitHubAuth(env, { allowPat: true })?.token);
    for (const r of fullRows) {
      if (!hasGh) { results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'full_sweep', ok: false, error: 'GITHUB_TOKEN_MISSING' }); continue; }
      const dRes = await dispatchCreatorFullSweepWorkflow(sql, env, workspaceId, String(r.entity_key)).catch(() => ({ ok: false }));
      if (dRes?.ok) dispatchedCount++;
      results.push({ id: Number(r.id), username: r.entity_key, crawl_mode: 'full_sweep', ok: Boolean(dRes?.ok), dispatched: Boolean(dRes?.ok), is_paused: Boolean(r.is_paused) });
    }
    await bustAllWorkspaceStudioCaches(workspaceId);
    schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_bulk_sync', scopes: ['watchlist', 'creators', 'domains'] });
    return jsonResponse({ success: true, bulk: true, action: 'sync', synced_count: results.filter((x) => x.crawl_mode === 'metrics_only' && x.ok).length, dispatched_count: dispatchedCount, results }, 200, -1);
  }

  const bulkRes = await bulkUpdateWatchlistItems(sql, { workspaceId, ids: rawIds, ...parsed });
  let fleetDispatchedCount = 0;
  for (const item of bulkRes.items) if (await maybeDispatchCreatorFullSweepFleet(sql, env, workspaceId, item)) fleetDispatchedCount++;
  await bustAllWorkspaceStudioCaches(workspaceId);
  schedulePostCrawlFanout({ sql, env, ctx, workspaceId, source: 'watchlist_bulk_update', scopes: ['watchlist', 'creators', 'domains', 'pins'] });
  return jsonResponse({ success: true, bulk: true, action: parsed.bulkAction || 'update', updated_count: bulkRes.updated_count, fleet_dispatched: fleetDispatchedCount > 0, fleet_dispatched_count: fleetDispatchedCount, items: bulkRes.items }, 200, -1);
}

export async function watchlistRoutesPlugin(app) {
  // 1. GET /api/watchlist
  app.get('/api/watchlist', buildOkResponseSchema(WATCHLIST_GET_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const result = await listWatchlist(sql, {
        workspaceId, entityType: searchParams?.get('entity_type') || null,
        limit: Number(searchParams?.get('limit') || 250), offset: Number(searchParams?.get('offset') || 0)
      });
      return jsonResponse({
        success: true, workspace_id: workspaceId,
        valid_entity_types: VALID_WATCHLIST_TYPES, valid_sweep_modes: VALID_WATCHLIST_SWEEP_MODES,
        valid_creator_tracking_modes: VALID_CREATOR_TRACKING_MODES, ...result
      }, 200, -1);
    } catch (err) { return errJson(err, 500); }
  });

  // 2. POST /api/watchlist (Single upsert + Gate-Before-Insert `M` Pulse OR Bulk mutations)
  app.post('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const body = await request.json().catch(() => ({}));
      if (Array.isArray(body?.ids) || Array.isArray(body?.item_ids)) {
        return await handleBulkWatchlistPost(sql, env, ctx, reply, workspaceId, body);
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
      return jsonResponse({
        success: false, error: err?.code || redactSecrets(err?.message || String(err)),
        message: redactSecrets(err?.message || String(err)), ...(err?.is_personal_account ? { is_personal_account: true } : {})
      }, err.status || 400, -1);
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
    } catch (err) { return errJson(err, 400); }
  });

  // 4A. DELETE /api/watchlist (Single entity delete OR Bulk ID array deletion)
  app.delete('/api/watchlist', async (request, reply) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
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
    } catch (err) { return errJson(err, 400); }
  });

  // 4B. DELETE /api/watchlist/:id
  app.delete('/api/watchlist/:id', async (request, reply) => {
    const { sql, workspaceId } = request.paeApi;
    reply.header('Cache-Control', NO_STORE_HEADER);
    const idCheck = parseWatchlistItemId(request);
    if (!idCheck.ok) return idCheck.response;
    if (!sql) return jsonResponse({ success: false, error: 'Database unavailable' }, 503, -1);
    try {
      const result = await removeWatchlistItem(sql, { workspaceId, id: idCheck.id });
      const deletedPinKey = result?.entity_type === 'pin' ? result.entity_key : (result?.deleted?.entity_type === 'pin' ? result.deleted.entity_key : null);
      await bustAllWorkspaceStudioCaches(workspaceId, deletedPinKey);
      return jsonResponse({ success: true, ...result }, 200, -1);
    } catch (err) { return errJson(err, 400); }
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

      const bundle = await getWorkspaceSettingsBundle(sql, workspaceId);
      const wsMode = String(bundle?.wsSettings?.execution_mode || 'fleet').toLowerCase() === 'direct' ? 'direct' : 'fleet';
      const reqExec = String(body?.execution_mode || '').toLowerCase();
      const execMode = (reqExec === 'direct' || reqExec === 'fleet') ? reqExec : wsMode;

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
    } catch (err) { return errJson(err, 500); }
  });

  // 5. Watchlist Pins Related Extraction (+2 routes: extract-related & scheduled-related/trigger)
  registerWatchlistRelatedRoutes(app);
}
