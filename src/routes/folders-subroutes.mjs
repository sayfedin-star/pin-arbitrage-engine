/**
 * src/routes/folders-subroutes.mjs
 *
 * Extracted Campaign Folder entity sub-routes (`< 500 LOC`):
 * - Tracked pins (`/api/folders/:id/tracked-pins*`)
 * - Pin graph seeds (`/api/folders/:id/pin-graph-seeds*`)
 * - Newborn Inbox (`/api/folders/:id/newborn-inbox`, `/promote`, `/discard`)
 * - Pruning (`/api/folders/:id/prune-pins`)
 * - Creators (`/api/folders/:id/creators*`)
 * - Pinned domains (`/api/folders/:id/domains*`)
 */

import {
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderPinnedDomains,
  pinDomainToFolder,
  unpinDomainFromFolder,
  pruneFolderPins,
  bulkPulseTrackFolderCreators,
  resolveFolderCreatorTrackingMode,
  toggleFolderCreatorTracking
} from '../modules/keywords/folders-crud.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { toSafePrimitiveString } from '../domain/normalizers.mjs';
import { invalidateFolderCache } from '../lib/cache-registry.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import {
  addCampaignTrackedPins,
  getCampaignTrackedPinsSummary,
  syncCampaignTopNSerpPins,
  removeCampaignTrackedPin,
  listCampaignPinGraphSeeds,
  addCampaignPinGraphSeeds,
  removeCampaignPinGraphSeed
} from '../modules/workspaces/tracking.mjs';
import {
  listFolderNewbornInbox,
  promoteFolderNewbornInbox,
  discardFolderNewbornInbox
} from '../modules/newborn/inbox-service.mjs';
import {
  jsonResponse,
  buildCanonicalCacheKey,
  invalidateEdgeCache,
  guardDirectModeCircuitBreaker
} from '../http/security-and-response.mjs';
import {
  dispatchGitHubWorkflow,
  resolveGitHubAuth
} from '../http/github-workflow.mjs';
import {
  handleFolderSubrouteError,
  validateOwnedPruneKeywordIds,
  resolveFolderCreatorLinkInput,
  executeFolderCreatorsBulkRemove,
  resolveFolderCreatorUnlinkInput
} from './folders-subroutes-helpers.mjs';

export function registerFolderEntitySubroutes(app, { invalidateFolderCrossCaches, parseNumericFolderId }) {
  async function requireOwnedFolder(sql, rawId, workspaceId) {
    const folderId = parseNumericFolderId(rawId);
    if (!folderId) return { ok: false, response: jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400) };
    try {
      const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
      return { ok: true, folderId, folderRow };
    } catch (err) {
      return { ok: false, response: handleFolderSubrouteError(err) };
    }
  }

  // 4. Tracked pins: /api/folders/:id/tracked-pins/*
  app.post('/api/folders/:id/tracked-pins/sync-top-n', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const body = await request.json().catch(() => ({}));
    const result = await syncCampaignTopNSerpPins(sql, {
      folderId, workspaceId, topN: body?.top_n ?? body?.serp_top_n ?? null
    });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, ...result });
  });

  app.get('/api/folders/:id/tracked-pins', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const sourceType = searchParams.get('source_type') || searchParams.get('source') || null;
    const limit = Number(searchParams.get('limit') || 250);
    const offset = Number(searchParams.get('offset') || 0);
    const summary = await getCampaignTrackedPinsSummary(sql, { folderId, workspaceId, sourceType, limit, offset });
    return jsonResponse({
      success: true,
      folder_id: summary.folder_id,
      workspace_id: summary.workspace_id,
      serp_top_n: summary.serp_top_n,
      total: summary.total,
      source_counts: summary.source_counts,
      tracked_pins: summary.items,
      items: summary.items
    });
  });

  const isBadPrimScalar = (v) => v !== undefined && v !== null && typeof v !== 'string' && typeof v !== 'number';
  const hasBadPrimList = (v) => v !== undefined && v !== null && (Array.isArray(v) ? v.some((x) => typeof x !== 'string' && typeof x !== 'number') : (typeof v !== 'string' && typeof v !== 'number'));

  app.post('/api/folders/:id/tracked-pins', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const body = await request.json().catch(() => ({}));
    if (hasBadPrimList(body.pin_ids) || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source) || isBadPrimScalar(body.source_ref)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_ids or source_type value.' }, 400);
    }
    const pinIds = Array.isArray(body.pin_ids) ? body.pin_ids : (body.pin_id ? [body.pin_id] : []);
    const rawSourceType = toSafePrimitiveString(body.source_type || body.source || 'newborn').trim().toLowerCase() || 'newborn';
    const effectiveSourceType = rawSourceType === 'creator' ? 'search' : rawSourceType;
    const result = await addCampaignTrackedPins(sql, {
      folderId, workspaceId, pinIds,
      sourceType: effectiveSourceType,
      sourceRef: toSafePrimitiveString(body.source_ref)
    });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    await Promise.all(
      pinIds.slice(0, 100).map((pid) => {
        const cleanPid = toSafePrimitiveString(pid).trim();
        if (!cleanPid) return Promise.resolve();
        return Promise.all([
          Promise.resolve(invalidateEdgeCache(`pin:dossier?pin_id=${cleanPid}`)).catch(() => {}),
          Promise.resolve(invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: cleanPid, workspace_id: effectiveWid }))).catch(() => {})
        ]);
      })
    );
    return jsonResponse({ success: true, ...result });
  });

  async function handleDeleteTrackedPin(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    let pinId = request.params?.pinId || searchParams.get('pin_id');
    let sourceType = searchParams.get('source_type') || searchParams.get('source') || null;
    if (!pinId) {
      const body = await request.json().catch(() => ({}));
      if (isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_id or source_type.' }, 400);
      }
      pinId = body.pin_id || '';
      sourceType = sourceType || body.source_type || body.source || null;
    }
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignTrackedPin(sql, { folderId, workspaceId, pinId, sourceType });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    const cleanPid = toSafePrimitiveString(pinId).trim();
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    await Promise.all([
      Promise.resolve(invalidateEdgeCache(`pin:dossier?pin_id=${cleanPid}`)).catch(() => {}),
      Promise.resolve(invalidateEdgeCache(buildCanonicalCacheKey('pin:dossier', { pin_id: cleanPid, workspace_id: effectiveWid }))).catch(() => {})
    ]);
    return jsonResponse({ success: true, ...result });
  }
  app.delete('/api/folders/:id/tracked-pins', handleDeleteTrackedPin);
  app.delete('/api/folders/:id/tracked-pins/:pinId', handleDeleteTrackedPin);

  // 5. Pin graph seeds: /api/folders/:id/pin-graph-seeds/*
  app.get('/api/folders/:id/pin-graph-seeds', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const status = searchParams.get('status') || null;
    const seeds = await listCampaignPinGraphSeeds(sql, { folderId, workspaceId, status });
    return jsonResponse({ success: true, folder_id: folderId, workspace_id: workspaceId, seeds });
  });

  app.post('/api/folders/:id/pin-graph-seeds', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const body = await request.json().catch(() => ({}));
    if (hasBadPrimList(body.pin_ids) || hasBadPrimList(body.seed_pin_ids) || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.seed_pin_id) || isBadPrimScalar(body.source_type) || isBadPrimScalar(body.source)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid seed pin_ids or source_type.' }, 400);
    }
    const pinIds = Array.isArray(body.pin_ids)
      ? body.pin_ids
      : (Array.isArray(body.seed_pin_ids) ? body.seed_pin_ids : (body.pin_id || body.seed_pin_id ? [body.pin_id || body.seed_pin_id] : []));
    const result = await addCampaignPinGraphSeeds(sql, {
      folderId, workspaceId, pinIds,
      sourceType: toSafePrimitiveString(body.source_type || body.source) || 'manual',
      depth: body.depth ?? 1
    });
    invalidateFolderCache(folderId, workspaceId);
    return jsonResponse({ success: true, ...result });
  });

  async function handleDeletePinGraphSeed(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    let pinId = request.params?.pinId || searchParams.get('pin_id') || searchParams.get('seed_pin_id');
    if (!pinId) {
      const body = await request.json().catch(() => ({}));
      if (isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.seed_pin_id)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid pin_id.' }, 400);
      }
      pinId = body.pin_id || body.seed_pin_id || '';
    }
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignPinGraphSeed(sql, { folderId, workspaceId, pinId });
    invalidateFolderCache(folderId, workspaceId);
    return jsonResponse({ success: true, ...result });
  }
  app.delete('/api/folders/:id/pin-graph-seeds', handleDeletePinGraphSeed);
  app.delete('/api/folders/:id/pin-graph-seeds/:pinId', handleDeletePinGraphSeed);

  // 5B. Campaign Newborn Inbox: GET /api/folders/:id/newborn-inbox, POST .../promote & .../discard
  app.get('/api/folders/:id/newborn-inbox', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const result = await listFolderNewbornInbox(sql, {
      workspaceId,
      folderId,
      stage: searchParams.get('stage') || 'discovered',
      minSaves: searchParams.get('min_saves') !== null ? Number(searchParams.get('min_saves')) : null,
      minRepins: searchParams.get('min_repins') !== null ? Number(searchParams.get('min_repins')) : null,
      maxAgeDays: (searchParams.get('max_age_days') ?? searchParams.get('max_pin_age_days')) !== null
        ? Number(searchParams.get('max_age_days') ?? searchParams.get('max_pin_age_days'))
        : null,
      linklessOnly: searchParams.get('linkless_only') === 'true',
      q: searchParams.get('q') || searchParams.get('search') || '',
      sort: searchParams.get('sort') || 'golden_score',
      limit: Number(searchParams.get('limit') || 50),
      offset: Number(searchParams.get('offset') || 0)
    });
    return jsonResponse({ success: true, folder_id: folderId, workspace_id: workspaceId, ...result });
  });

  app.post('/api/folders/:id/newborn-inbox/promote', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    if (hasBadPrimList(body.pin_ids) || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.mode) || isBadPrimScalar(body.source)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid promote payload.' }, 400);
    }
    const pinIds = Array.isArray(body.pin_ids) ? body.pin_ids : (body.pin_id ? [body.pin_id] : []);
    const mode = body.mode || (body.filters ? 'filter' : 'ids');
    const result = await promoteFolderNewbornInbox(sql, {
      workspaceId, folderId, mode, pinIds, filters: body.filters || {}, ...(body.source !== undefined ? { source: body.source } : {})
    });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    await Promise.resolve(invalidateEdgeCache(`ws:${workspaceId}:newborn`)).catch(() => {});
    return jsonResponse({ success: true, folder_id: folderId, workspace_id: workspaceId, ...result });
  });

  app.post('/api/folders/:id/newborn-inbox/discard', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    if (hasBadPrimList(body.pin_ids) || isBadPrimScalar(body.pin_id) || isBadPrimScalar(body.mode)) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid discard payload.' }, 400);
    }
    const pinIds = Array.isArray(body.pin_ids) ? body.pin_ids : (body.pin_id ? [body.pin_id] : []);
    const mode = body.mode || (body.filters ? 'filter' : 'ids');
    const result = await discardFolderNewbornInbox(sql, {
      workspaceId, folderId, mode, pinIds, filters: body.filters || {}
    });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    await Promise.resolve(invalidateEdgeCache(`ws:${workspaceId}:newborn`)).catch(() => {});
    return jsonResponse({ success: true, folder_id: folderId, workspace_id: workspaceId, ...result });
  });

  // 6. POST /api/folders/:id/prune-pins
  app.post('/api/folders/:id/prune-pins', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const body = await request.json().catch(() => ({}));
    const rawPruneKids = body.keyword_ids !== undefined ? body.keyword_ids : body.keywordIds;
    const kwCheck = await validateOwnedPruneKeywordIds(sql, rawPruneKids, workspaceId);
    if (!kwCheck.ok) return kwCheck.response;
    let result;
    try {
      result = await pruneFolderPins(sql, folderId, {
        dry_run: body.dry_run, dryRun: body.dryRun,
        keyword_ids: kwCheck.ids, keywordIds: kwCheck.ids,
        scope: body.scope,
        min_folder_age_days: body.min_folder_age_days, minFolderAgeDays: body.minFolderAgeDays,
        min_pin_age_days: body.min_pin_age_days, minPinAgeDays: body.minPinAgeDays,
        max_saves: body.max_saves, maxSaves: body.maxSaves,
        max_repins: body.max_repins, maxRepins: body.maxRepins,
        skip_rising_velocity: body.skip_rising_velocity, skipRisingVelocity: body.skipRisingVelocity
      }, { env, ctx, workspaceId });
    } catch (err) {
      if (err?.status === 409 || err?.code === 'SERP_TOMBSTONE_SHARED') {
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: err.message }, 409);
      }
      return handleFolderSubrouteError(err);
    }
    if (!result?.dry_run) await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse(result);
  });

  // 7. Folder creators: /api/folders/:id/creators/*
  app.get('/api/folders/:id/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const withDiscovery = searchParams.get('discovery') !== 'false';
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const vaultScope = searchParams.get('vault_scope') || 'high_signal';
    let payload;
    if (withDiscovery) {
      const discoveryData = await listFolderCreatorsWithDiscovery(sql, folderId, { vaultScope, workspaceId });
      payload = { success: true, folder_id: folderId, creators: discoveryData.all_creators, vault_scope: vaultScope, totals: discoveryData.totals };
    } else {
      const creators = await listFolderCreators(sql, folderId, { workspaceId });
      payload = { success: true, creators, folder_id: folderId, vault_scope: vaultScope };
    }
    return jsonResponse(payload, 200, refresh ? 0 : 30);
  });

  app.post('/api/folders/:id/creators/bulk-pulse-track', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId, folderRow } = own;
    const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
    if (folderMeta.pause_competitors || folderMeta.block_fleet || folderMeta.block_gha_fleet || ['paused', 'archived'].includes(String(folderMeta.status || '').toLowerCase())) {
      return jsonResponse({ success: false, error: 'FOLDER_COMPETITORS_PAUSED', message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.' }, 409);
    }
    const body = await request.json().catch(() => ({}));
    if (body && body.cookie !== undefined && body.cookie !== null && (typeof body.cookie !== 'string' || body.cookie.trim() !== '')) {
      return jsonResponse({ ok: false, error: 'CLIENT_COOKIE_FORBIDDEN', message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.' }, 400);
    }
    try {
      resolveFolderCreatorTrackingMode(body?.tracking_mode, 'pulse_only');
    } catch (err) {
      return handleFolderSubrouteError(err);
    }
    if (body?.sync_now === true && body?.execution_mode !== 'direct') {
      const ghAuth = resolveGitHubAuth(env, { allowPat: true });
      if (!ghAuth?.token) {
        return jsonResponse({
          success: false, error: 'GITHUB_TOKEN_MISSING',
          message: 'GITHUB_TOKEN or GITHUB_PAT is required to dispatch creator fleet sync.'
        }, 503);
      }
      const result = await bulkPulseTrackFolderCreators(sql, folderId, { ...body, sync_now: false }, { env, ctx, workspaceId });
      const dRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'crawler-pipeline.yml', allowPat: true,
        inputs: { crawl_mode: 'refresh', folder_id: String(folderId), workspace_id: String(Number(workspaceId) || 1) }
      }).catch(() => ({ ok: false }));
      await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
      return jsonResponse({ ...result, fleet_dispatched: Boolean(dRes?.ok), execution_mode: 'fleet' }, 200);
    }
    if (body?.sync_now === true && body?.execution_mode === 'direct') {
      if (await guardDirectModeCircuitBreaker(env, reply)) return;
    }
    const result = await bulkPulseTrackFolderCreators(sql, folderId, body, { env, ctx, workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse(result, 200);
  });

  app.post('/api/folders/:id/creators/bulk-remove', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    const res = await executeFolderCreatorsBulkRemove(sql, { folderId: own.folderId, workspaceId, body });
    if (!res.ok) return res.response;
    await invalidateFolderCrossCaches(workspaceId, own.folderId, { includeCreators: true });
    return jsonResponse({ success: true, folder_id: own.folderId, removed_count: res.removedCount, skipped_count: res.skippedCount }, 200);
  });

  app.post('/api/folders/:id/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const body = await request.json().catch(() => ({}));
    const resolved = await resolveFolderCreatorLinkInput(sql, body, workspaceId, searchParams);
    if (!resolved.ok) return resolved.response;
    try {
      if (resolved.mode === 'id') {
        if (body.tracked === false) {
          await unlinkCreatorFromFolder(sql, folderId, resolved.competitorId, { workspaceId });
          await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
          return jsonResponse({ success: true, linked: false, tracked: false, is_tracked: false, folder_id: folderId, competitor_id: resolved.competitorId });
        }
        const linked = await linkCreatorToFolder(sql, folderId, resolved.competitorId, { workspaceId });
        await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
        return jsonResponse({ success: true, linked, folder_id: folderId });
      }
      if (body.action !== undefined && body.action !== null && typeof body.action !== 'string') {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'action must be a string.' }, 400);
      }
      const linkOnly = toSafePrimitiveString(body.action).toLowerCase() === 'link';
      const result = await toggleFolderCreatorTracking(sql, folderId, resolved.username, { linkOnly, tracked: body.tracked, workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
      return jsonResponse({ success: true, linked: result.is_tracked, folder_id: folderId, ...result });
    } catch (err) {
      return handleFolderSubrouteError(err);
    }
  });

  async function handleUnlinkFolderCreator(request) {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const { folderId } = own;
    const resolved = await resolveFolderCreatorUnlinkInput(sql, request, { folderId, workspaceId });
    if (!resolved.ok) return resolved.response;
    if (resolved.skipped) return jsonResponse({ success: true, unlinked: false, skipped: true, folder_id: folderId });
    const unlinked = await unlinkCreatorFromFolder(sql, folderId, resolved.competitorId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse({ success: true, unlinked, folder_id: folderId });
  }
  app.delete('/api/folders/:id/creators', handleUnlinkFolderCreator);
  app.delete('/api/folders/:id/creators/:cid', handleUnlinkFolderCreator);

  // 8. Folder pinned domains: /api/folders/:id/domains/*
  app.get('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const domains = await listFolderPinnedDomains(sql, own.folderId, { workspaceId });
    return jsonResponse({ success: true, domains, pinned_domains: domains, folder_id: own.folderId });
  });

  app.post('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const body = await request.json().catch(() => ({}));
    if (!body.domain || typeof body.domain !== 'string') return jsonResponse({ success: false, error: 'domain is required' }, 400);
    if (body.notes !== undefined && body.notes !== null && typeof body.notes !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'notes must be a string' }, 400);
    }
    try {
      const pinned = await pinDomainToFolder(sql, own.folderId, body.domain, body.notes || '', { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, own.folderId);
      return jsonResponse({ success: true, pinned, folder_id: own.folderId });
    } catch (err) {
      return handleFolderSubrouteError(err);
    }
  });

  app.delete('/api/folders/:id/domains/:domain', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const own = await requireOwnedFolder(sql, request.params?.id, workspaceId);
    if (!own.ok) return own.response;
    const domain = String(request.params?.domain || '').trim();
    if (!domain) return jsonResponse({ success: false, error: 'domain is required' }, 400);
    const unpinned = await unpinDomainFromFolder(sql, own.folderId, domain, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, own.folderId);
    return jsonResponse({ success: true, unpinned, folder_id: own.folderId });
  });
}
