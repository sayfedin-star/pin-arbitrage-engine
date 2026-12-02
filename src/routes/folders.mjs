/**
 * src/routes/folders.mjs
 *
 * Campaign Folders Native Fastify Route Plugin (`/api/folders` and `/api/folders/*`).
 * Handles folder CRUD, keyword/creator/domain linking, pruning, visual crossover,
 * tracked pins, pin graph seeds, and folder cluster fleet audit dispatch.
 * (Retired `GET /api/folders/crossover` omitted; `/api/folders/:id/crossover` and
 * `/api/folders/:id/raw-visual-crossover` preserved.)
 */

import {
  listFolders,
  listFoldersLite,
  getFolder,
  createFolder,
  updateFolder,
  deleteFolder,
  addKeywordToFolder,
  batchAddKeywordsToFolder,
  removeKeywordFromFolder,
  batchRemoveKeywordsFromFolder,
  getFoldersForKeyword,
  listFolderCreators,
  listFolderCreatorsWithDiscovery,
  linkCreatorToFolder,
  unlinkCreatorFromFolder,
  listFolderPinnedDomains,
  pinDomainToFolder,
  unpinDomainFromFolder,
  pruneFolderPins,
  bulkPulseTrackFolderCreators,
  toggleFolderCreatorTracking
} from '../modules/keywords/folders-crud.mjs';
import { calculateFolderCrossover } from '../modules/keywords/folders-crossover.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { addKeyword } from '../modules/keywords/settings.mjs';
import {
  assertFolderInWorkspace,
  getWorkspaceSettings
} from '../modules/workspaces/context.mjs';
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
  jsonResponse,
  methodNotAllowedResponse,
  buildCanonicalCacheKey,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';

async function invalidateFolderCrossCaches(workspaceId, fid = null, { includeCreators = false } = {}) {
  invalidateFolderCache(fid, workspaceId);
  await Promise.all([
    invalidateEdgeCache('keywords'),
    invalidateEdgeCache('folders'),
    invalidateEdgeCache('domains:leaderboard'),
    invalidateEdgeCache('domains:dossier'),
    invalidateEdgeCache(`ws:${workspaceId}:search:autocomplete`),
    ...(includeCreators ? [invalidateEdgeCache('creators')] : [])
  ].map((p) => Promise.resolve(p).catch(() => {})));
  await invalidateGlobalPulseCache(workspaceId, fid).catch(() => {});
}

function parseNumericFolderId(rawId) {
  const str = String(rawId || '').trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number(str);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function foldersRoutesPlugin(app) {
  // 1. Visual Crossover on /api/folders/:id/crossover & /api/folders/:id/raw-visual-crossover
  async function handleFolderCrossover(request) {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '').trim();
    if (!rawId || isNaN(Number(rawId))) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric folder_id is required' }, 400);
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    await assertFolderInWorkspace(sql, Number(rawId), workspaceId);
    const crossover = await calculateFolderCrossover(sql, Number(rawId), { refresh, env, ctx, workspaceId });
    return jsonResponse({ success: true, crossover }, 200, refresh ? 0 : 30);
  }
  app.get('/api/folders/:id/crossover', handleFolderCrossover);
  app.get('/api/folders/:id/raw-visual-crossover', handleFolderCrossover);

  // 2. POST /api/folders/:id/dispatch-audit
  app.post('/api/folders/:id/dispatch-audit', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'NOT_FOUND', message: `Endpoint '/api/folders/${request.params?.id}/dispatch-audit' not found on pin-arbitrage-engine API.` }, 404);
    }
    const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
    const isCrawlingPaused = Boolean(
      folderMeta.block_fleet || folderMeta.block_gha_fleet || folderMeta.pause_crawlers ||
      folderMeta.is_crawler_paused || ['paused', 'archived'].includes(String(folderMeta.status || '').toLowerCase())
    );
    if (isCrawlingPaused) {
      return jsonResponse({
        success: false,
        error: 'FOLDER_CRAWLING_PAUSED',
        message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
      }, 409);
    }
    const crawlScopeInput = String(body.crawl_scope || folderMeta.crawl_scope || 'all_pins');
    const rawFolderMaxPins = body.max_pins ?? folderMeta.max_pins ?? '';
    const rawFolderMaxSerpPins = body.max_serp_pins ?? body.max_pins ?? folderMeta.max_serp_pins ?? folderMeta.max_pins ?? '';
    const maxPinsInput = rawFolderMaxPins !== undefined && rawFolderMaxPins !== null ? String(rawFolderMaxPins).trim() : '';
    const maxSerpPinsInput = rawFolderMaxSerpPins !== undefined && rawFolderMaxSerpPins !== null ? String(rawFolderMaxSerpPins).trim() : maxPinsInput;
    const maxCatalogInspectInput = String(body.max_catalog_inspect || folderMeta.max_catalog_inspect || '0');
    const enableSerpHarvestInput = String(body.enable_serp_harvest ?? folderMeta.enable_serp_harvest ?? 'true');

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'keyword-intelligence-velocity.yml',
      timeoutMs: 8000,
      inputs: {
        target_keyword: '',
        folder_id: String(folderId),
        crawl_scope: crawlScopeInput,
        max_pins: maxPinsInput,
        max_serp_pins: maxSerpPinsInput,
        max_catalog_inspect: maxCatalogInspectInput,
        enable_serp_harvest: enableSerpHarvestInput
      }
    });
    if (!dRes.ok) return jsonResponse({ success: false, error: dRes.error }, dRes.status);
    return jsonResponse({
      success: true,
      folder_id: folderId,
      folder_name: folderRow.name,
      message: `20-Runner Parallel Fleet Audit dispatched successfully for folder "${folderRow.name}"!`
    });
  });

  // 3. Static sub-routes: /api/folders/by-keyword and /api/folders/items
  app.get('/api/folders/by-keyword', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const keywordId = searchParams.get('keyword_id');
    if (!keywordId) return jsonResponse({ success: false, error: 'keyword_id is required' }, 400);
    const folders = await getFoldersForKeyword(sql, keywordId, { workspaceId });
    return jsonResponse({ success: true, folders });
  });

  app.post('/api/folders/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const itemFolderId = body.folder_id || searchParams.get('folder_id');
    if (!itemFolderId) return jsonResponse({ success: false, error: 'folder_id is required' }, 400);
    await assertFolderInWorkspace(sql, itemFolderId, workspaceId);
    if (Array.isArray(body.keyword_ids)) {
      const result = await batchAddKeywordsToFolder(sql, itemFolderId, body.keyword_ids, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, itemFolderId);
      return jsonResponse({ success: true, ...result });
    }
    const keywordId = body.keyword_id || searchParams.get('keyword_id');
    if (!keywordId) return jsonResponse({ error: 'keyword_id or keyword_ids is required' }, 400);
    const item = await addKeywordToFolder(sql, itemFolderId, keywordId, body.notes || '', { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, itemFolderId);
    return jsonResponse({ success: true, item });
  });

  app.delete('/api/folders/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    let itemFolderId = searchParams.get('folder_id');
    let keywordId = searchParams.get('keyword_id');
    let keywordIds = null;
    const rawQueryIds = typeof searchParams.getAll === 'function' ? searchParams.getAll('keyword_ids') : [];
    const singleQueryIds = rawQueryIds.length === 0 ? searchParams.get('keyword_ids') : null;
    const combinedQueryIds = rawQueryIds.length > 0 ? rawQueryIds : (singleQueryIds ? [singleQueryIds] : []);
    if (combinedQueryIds.length > 0) {
      const parsedQueryIds = combinedQueryIds
        .flatMap((v) => String(v || '').split(','))
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (parsedQueryIds.length > 0) keywordIds = parsedQueryIds;
    }
    try {
      const body = await request.json();
      itemFolderId = itemFolderId || body.folder_id;
      keywordId = keywordId || body.keyword_id;
      if (Array.isArray(body.keyword_ids) && (body.keyword_ids.length > 0 || keywordIds === null)) {
        keywordIds = body.keyword_ids;
      }
    } catch (_) {}
    if (!itemFolderId) return jsonResponse({ success: false, error: 'folder_id is required' }, 400);
    await assertFolderInWorkspace(sql, itemFolderId, workspaceId);
    if (Array.isArray(keywordIds)) {
      const result = await batchRemoveKeywordsFromFolder(sql, itemFolderId, keywordIds, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, itemFolderId);
      return jsonResponse({ success: true, ...result });
    }
    if (!keywordId) return jsonResponse({ error: 'folder_id and keyword_id (or keyword_ids) are required' }, 400);
    const deleted = await removeKeywordFromFolder(sql, itemFolderId, keywordId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, itemFolderId);
    return jsonResponse({ success: true, deleted });
  });

  // 4. Tracked pins: /api/folders/:id/tracked-pins/*
  app.post('/api/folders/:id/tracked-pins/sync-top-n', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const body = await request.json().catch(() => ({}));
    const result = await syncCampaignTopNSerpPins(sql, {
      folderId,
      workspaceId,
      topN: body?.top_n ?? body?.serp_top_n ?? null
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

  app.post('/api/folders/:id/tracked-pins', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const body = await request.json().catch(() => ({}));
    const pinIds = Array.isArray(body.pin_ids) ? body.pin_ids : (body.pin_id ? [body.pin_id] : []);
    const result = await addCampaignTrackedPins(sql, {
      folderId,
      workspaceId,
      pinIds,
      sourceType: body.source_type || body.source || 'newborn',
      sourceRef: body.source_ref || ''
    });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    const effectiveWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : 1;
    await Promise.all(
      pinIds.slice(0, 100).map((pid) => {
        const cleanPid = String(pid || '').trim();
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
      pinId = body.pin_id || '';
      sourceType = sourceType || body.source_type || body.source || null;
    }
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignTrackedPin(sql, { folderId, workspaceId, pinId, sourceType });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    const cleanPid = String(pinId || '').trim();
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
    const pinIds = Array.isArray(body.pin_ids)
      ? body.pin_ids
      : (Array.isArray(body.seed_pin_ids) ? body.seed_pin_ids : (body.pin_id || body.seed_pin_id ? [body.pin_id || body.seed_pin_id] : []));
    const result = await addCampaignPinGraphSeeds(sql, {
      folderId,
      workspaceId,
      pinIds,
      sourceType: body.source_type || body.source || 'manual',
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
      pinId = body.pin_id || body.seed_pin_id || '';
    }
    if (!pinId) return jsonResponse({ success: false, error: 'pin_id is required' }, 400);
    const result = await removeCampaignPinGraphSeed(sql, { folderId, workspaceId, pinId });
    invalidateFolderCache(folderId, workspaceId);
    return jsonResponse({ success: true, ...result });
  }
  app.delete('/api/folders/:id/pin-graph-seeds', handleDeletePinGraphSeed);
  app.delete('/api/folders/:id/pin-graph-seeds/:pinId', handleDeletePinGraphSeed);

  // 6. POST /api/folders/:id/prune-pins
  app.post('/api/folders/:id/prune-pins', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    let result;
    try {
      result = await pruneFolderPins(sql, folderId, {
        dry_run: body.dry_run,
        dryRun: body.dryRun,
        keyword_ids: body.keyword_ids,
        keywordIds: body.keywordIds,
        scope: body.scope,
        min_folder_age_days: body.min_folder_age_days,
        minFolderAgeDays: body.minFolderAgeDays,
        min_pin_age_days: body.min_pin_age_days,
        minPinAgeDays: body.minPinAgeDays,
        max_saves: body.max_saves,
        maxSaves: body.maxSaves,
        max_repins: body.max_repins,
        maxRepins: body.maxRepins,
        skip_rising_velocity: body.skip_rising_velocity,
        skipRisingVelocity: body.skipRisingVelocity
      }, { env, ctx, workspaceId });
    } catch (err) {
      if (err?.status === 409 || err?.code === 'SERP_TOMBSTONE_SHARED') {
        return jsonResponse({ success: false, error: err?.code || 'SERP_TOMBSTONE_SHARED', message: err.message }, 409);
      }
      throw err;
    }
    if (!result?.dry_run) await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse(result);
  });

  // 7. Folder creators: /api/folders/:id/creators/*
  app.get('/api/folders/:id/creators', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const withDiscovery = searchParams.get('discovery') !== 'false';
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const vaultScope = searchParams.get('vault_scope') || 'high_signal';
    let payload;
    if (withDiscovery) {
      const discoveryData = await listFolderCreatorsWithDiscovery(sql, folderId, { vaultScope, workspaceId });
      payload = {
        success: true,
        folder_id: folderId,
        creators: discoveryData.all_creators,
        vault_scope: vaultScope,
        totals: discoveryData.totals
      };
    } else {
      const creators = await listFolderCreators(sql, folderId, { workspaceId });
      payload = { success: true, creators, folder_id: folderId, vault_scope: vaultScope };
    }
    return jsonResponse(payload, 200, refresh ? 0 : 30);
  });

  app.post('/api/folders/:id/creators/bulk-pulse-track', async (request) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
    const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
    if (
      folderMeta.pause_competitors || folderMeta.block_fleet || folderMeta.block_gha_fleet ||
      ['paused', 'archived'].includes(String(folderMeta.status || '').toLowerCase())
    ) {
      return jsonResponse({
        success: false,
        error: 'FOLDER_COMPETITORS_PAUSED',
        message: 'Competitor crawling is paused or fleet ingestion is blocked for this campaign.'
      }, 409);
    }
    const body = await request.json().catch(() => ({}));
    if (body && body.cookie !== undefined && String(body.cookie).trim() !== '') {
      return jsonResponse({
        ok: false,
        error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Client-supplied cookies are rejected; workspace cookies are resolved server-side.'
      }, 400);
    }
    const result = await bulkPulseTrackFolderCreators(sql, folderId, body, { env, ctx, workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse(result, 200);
  });

  app.post('/api/folders/:id/creators/bulk-remove', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    const rawIds = Array.isArray(body.competitor_ids) ? body.competitor_ids : (Array.isArray(body.ids) ? body.ids : []);
    const rawUsernames = Array.isArray(body.usernames) ? body.usernames : [];
    const numericIds = new Set();
    const candidateUsernames = new Set();
    let skippedCount = 0;

    for (const item of rawIds) {
      const str = String(item ?? '').trim();
      if (!str) continue;
      if (/^\d+$/.test(str)) {
        numericIds.add(Number(str));
      } else {
        const clean = str.replace(/^serp_/, '').replace(/^@+/, '').trim().toLowerCase();
        if (clean) candidateUsernames.add(clean);
        else skippedCount++;
      }
    }
    for (const u of rawUsernames) {
      const clean = String(u ?? '').replace(/^serp_/, '').replace(/^@+/, '').trim().toLowerCase();
      if (clean) candidateUsernames.add(clean);
    }

    if (candidateUsernames.size > 0) {
      const userArr = Array.from(candidateUsernames);
      const matchedRows = await sql`
        SELECT id, LOWER(username) AS uname
        FROM competitor_profiles
        WHERE LOWER(username) = ANY(${userArr}::text[]);
      `;
      const matchedSet = new Set();
      for (const r of (matchedRows || [])) {
        if (r?.id) numericIds.add(Number(r.id));
        if (r?.uname) matchedSet.add(r.uname);
      }
      for (const u of candidateUsernames) {
        if (!matchedSet.has(u)) skippedCount++;
      }
    }

    const idsToUnlink = Array.from(numericIds).filter((n) => Number.isFinite(n) && n > 0);
    let removedCount = 0;
    if (idsToUnlink.length > 0) {
      const deleted = await sql`
        DELETE FROM folder_competitor_items
        WHERE folder_id = ${folderId}
          AND competitor_id = ANY(${idsToUnlink}::int[])
        RETURNING competitor_id;
      `;
      removedCount = Array.isArray(deleted) ? deleted.length : 0;
    }

    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse({ success: true, folder_id: folderId, removed_count: removedCount, skipped_count: skippedCount }, 200);
  });

  app.post('/api/folders/:id/creators', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    const numericCid = Number(body.competitor_id || body.creator_id || body.id);
    if (Number.isFinite(numericCid) && numericCid > 0) {
      const linked = await linkCreatorToFolder(sql, folderId, numericCid, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
      return jsonResponse({ success: true, linked, folder_id: folderId });
    }
    const rawUser = String(body.username || body.competitor_id || body.creator_id || body.id || '');
    const cleanUsername = rawUser.replace(/^serp_/, '').trim().toLowerCase().replace(/^@/, '');
    if (cleanUsername) {
      const linkOnly = String(body.action || '').toLowerCase() === 'link';
      const result = await toggleFolderCreatorTracking(sql, folderId, cleanUsername, { linkOnly, workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
      return jsonResponse({ success: true, linked: result.is_tracked, folder_id: folderId, ...result });
    }
    return jsonResponse({ success: false, error: 'Valid competitor_id or username is required' }, 400);
  });

  async function handleUnlinkFolderCreator(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    let competitorId = null;
    let rawUser = '';
    if (request.params?.cid) {
      const segment = String(request.params.cid);
      const num = Number(segment);
      if (Number.isFinite(num) && num > 0 && /^\d+$/.test(segment.trim())) competitorId = num;
      else rawUser = segment;
    } else {
      const body = await request.json().catch(() => ({}));
      const rawId = searchParams.get('competitor_id') || searchParams.get('cid') || body.competitor_id || body.creator_id || body.id;
      const rawIdStr = String(rawId ?? '').trim();
      if (rawIdStr && /^\d+$/.test(rawIdStr)) competitorId = Number(rawIdStr);
      else rawUser = searchParams.get('username') || body.username || rawIdStr || '';
    }

    const cleanUsername = String(rawUser || '').replace(/^serp_/, '').trim().toLowerCase().replace(/^@/, '');
    if (!competitorId && cleanUsername) {
      const [existing] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUsername} LIMIT 1;`;
      if (existing?.id) competitorId = existing.id;
      else return jsonResponse({ success: true, unlinked: false, skipped: true, folder_id: folderId });
    }
    if (!competitorId) return jsonResponse({ success: false, error: 'Valid creator ID or username is required' }, 400);
    const unlinked = await unlinkCreatorFromFolder(sql, folderId, competitorId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId, { includeCreators: true });
    return jsonResponse({ success: true, unlinked, folder_id: folderId });
  }
  app.delete('/api/folders/:id/creators', handleUnlinkFolderCreator);
  app.delete('/api/folders/:id/creators/:cid', handleUnlinkFolderCreator);

  // 8. Folder pinned domains: /api/folders/:id/domains/*
  app.get('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const domains = await listFolderPinnedDomains(sql, folderId, { workspaceId });
    return jsonResponse({ success: true, domains, pinned_domains: domains, folder_id: folderId });
  });

  app.post('/api/folders/:id/domains', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    if (!body.domain) return jsonResponse({ success: false, error: 'domain is required' }, 400);
    const pinned = await pinDomainToFolder(sql, folderId, body.domain, body.notes || '', { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, pinned, folder_id: folderId });
  });

  app.delete('/api/folders/:id/domains/:domain', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const domain = String(request.params?.domain || '').trim();
    if (!domain) return jsonResponse({ success: false, error: 'domain is required' }, 400);
    const unpinned = await unpinDomainFromFolder(sql, folderId, domain, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, unpinned, folder_id: folderId });
  });

  // 9. Folder items: /api/folders/:id/items/*
  app.post('/api/folders/:id/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    if (Array.isArray(body.keywords) && body.keywords.length > 0) {
      const cleanTerms = Array.from(new Set(
        body.keywords.map((k) => String(typeof k === 'string' ? k : (k?.keyword || '')).trim()).filter(Boolean)
      ));
      if (cleanTerms.length === 0) {
        return jsonResponse({ success: false, error: 'keywords must contain at least one non-empty keyword' }, 400);
      }
      const createdIds = [];
      for (const term of cleanTerms) {
        const row = await addKeyword(sql, { keyword: term, workspaceId });
        if (row?.id) createdIds.push(Number(row.id));
      }
      const result = createdIds.length > 0
        ? await batchAddKeywordsToFolder(sql, folderId, createdIds, { workspaceId })
        : { added: 0 };
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, keyword_ids: createdIds, added_count: createdIds.length, ...result });
    }
    if (Array.isArray(body.keyword_ids)) {
      const result = await batchAddKeywordsToFolder(sql, folderId, body.keyword_ids, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result });
    }
    const keywordId = body.keyword_id || searchParams.get('keyword_id');
    if (!keywordId) return jsonResponse({ error: 'keyword_id, keyword_ids, or keywords is required' }, 400);
    const item = await addKeywordToFolder(sql, folderId, keywordId, body.notes || '', { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, item });
  });

  async function handleDeleteFolderItems(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    await assertFolderInWorkspace(sql, folderId, workspaceId);
    let keywordId = request.params?.keywordId || searchParams.get('keyword_id');
    let keywordIds = null;
    const combinedQueryIds = [...searchParams.getAll('keyword_ids'), ...searchParams.getAll('keyword_ids[]')];
    if (combinedQueryIds.length > 0) {
      const parsedQueryIds = combinedQueryIds
        .flatMap((v) => String(v || '').split(','))
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (parsedQueryIds.length > 0) keywordIds = parsedQueryIds;
    }
    try {
      const body = await request.json();
      keywordId = keywordId || body.keyword_id;
      if (Array.isArray(body.keyword_ids) && (body.keyword_ids.length > 0 || keywordIds === null)) {
        keywordIds = body.keyword_ids;
      }
    } catch (_) {}
    if (Array.isArray(keywordIds)) {
      const result = await batchRemoveKeywordsFromFolder(sql, folderId, keywordIds, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result });
    }
    if (!keywordId) return jsonResponse({ error: 'keyword_id or keyword_ids is required' }, 400);
    const deleted = await removeKeywordFromFolder(sql, folderId, keywordId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, deleted });
  }
  app.delete('/api/folders/:id/items', handleDeleteFolderItems);
  app.delete('/api/folders/:id/items/:keywordId', handleDeleteFolderItems);

  // 10. Base Folder CRUD: GET / POST / PUT / PATCH / DELETE on /api/folders & /api/folders/:id
  async function handleGetSingleFolder(sql, folderId, workspaceId, searchParams) {
    if (!sql) {
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Campaign folder temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
    let folder = null;
    try {
      folder = await getFolder(sql, folderId, { workspaceId });
    } catch (err) {
      console.warn('[Folders Fallback] getFolder failed:', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Campaign folder temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
    const refreshFolder = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    if (!folder) return jsonResponse({ error: 'Folder not found' }, 404);
    return jsonResponse({ success: true, folder }, 200, refreshFolder ? 0 : 15);
  }

  app.get('/api/folders', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const explicitId = searchParams.get('id') || searchParams.get('folder_id');
    if (explicitId) {
      return await handleGetSingleFolder(sql, explicitId, workspaceId, searchParams);
    }
    const projectId = searchParams.get('project_id') || 'default';
    const isLite = searchParams.get('lite') === 'true';
    try {
      const folders = isLite
        ? await listFoldersLite(sql, { projectId, workspaceId })
        : await listFolders(sql, { projectId, workspaceId });
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        folders: Array.isArray(folders) ? folders : []
      }, 200, 10);
    } catch (err) {
      console.warn('[Folders Fallback] listFolders failed:', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Folders hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  const STATIC_FOLDER_SUBPATH_ALLOW = {
    items: 'POST, DELETE',
    'by-keyword': 'GET, HEAD'
  };

  app.get('/api/folders/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '');
    const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[rawId.toLowerCase()];
    if (staticAllow) return methodNotAllowedResponse(staticAllow);
    const folderId = parseNumericFolderId(rawId);
    if (!folderId) {
      return jsonResponse({
        success: false,
        error: 'NOT_FOUND',
        message: `Endpoint '/api/folders/${rawId}' not found on pin-arbitrage-engine API.`
      }, 404);
    }
    return await handleGetSingleFolder(sql, folderId, workspaceId, searchParams);
  });

  app.post('/api/folders', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body.status && !['active', 'archived', 'paused', 'completed'].includes(String(body.status).toLowerCase())) {
      return jsonResponse({ success: false, error: 'Invalid folder status. Allowed values: active, archived, paused, completed' }, 400);
    }
    let effectiveSerpTopN = body.serp_top_n;
    if (effectiveSerpTopN === undefined || effectiveSerpTopN === null || effectiveSerpTopN === '') {
      const wsSettings = await getWorkspaceSettings(sql, workspaceId).catch(() => null);
      if (wsSettings && Number.isFinite(Number(wsSettings.default_serp_top_n))) {
        effectiveSerpTopN = Math.min(100, Math.max(5, Math.round(Number(wsSettings.default_serp_top_n))));
      }
    }
    const created = await createFolder(sql, {
      ...body,
      ...(effectiveSerpTopN !== undefined ? { serp_top_n: effectiveSerpTopN } : {}),
      workspaceId
    });
    await invalidateFolderCrossCaches(workspaceId, created?.id || null);
    return jsonResponse({ success: true, folder: created });
  });

  async function handleFolderUpdate(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const hasPathId = request.params?.id !== undefined;
    if (hasPathId) {
      const rawId = String(request.params.id || '');
      const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[rawId.toLowerCase()];
      if (staticAllow) return methodNotAllowedResponse(staticAllow);
      if (!parseNumericFolderId(rawId)) {
        return jsonResponse({
          success: false,
          error: 'NOT_FOUND',
          message: `Endpoint '/api/folders/${rawId}' not found on pin-arbitrage-engine API.`
        }, 404);
      }
    }
    const body = await request.json().catch(() => ({}));
    const targetFolderId = hasPathId
      ? Number(request.params.id)
      : (body.id || body.folder_id || searchParams.get('id') || searchParams.get('folder_id'));
    if (!targetFolderId) return jsonResponse({ success: false, error: 'Folder id is required' }, 400);
    await assertFolderInWorkspace(sql, targetFolderId, workspaceId);

    const updatePatch = { ...body, workspaceId };
    const wantsResetSerpTopN = body.reset_serp_top_n === true || body.serp_top_n === null;
    if (wantsResetSerpTopN) {
      const wsSettings = await getWorkspaceSettings(sql, workspaceId).catch(() => null);
      const wsTopN = Number.isFinite(Number(wsSettings?.default_serp_top_n))
        ? Math.min(100, Math.max(5, Math.round(Number(wsSettings.default_serp_top_n))))
        : 20;
      updatePatch.serp_top_n = wsTopN;
      updatePatch.metadata = { ...(normalizeFolderMetadata(body.metadata)), serp_top_n_inherited: true };
    } else if (body.serp_top_n !== undefined && body.serp_top_n !== '') {
      const baseMeta = normalizeFolderMetadata(body.metadata);
      if (baseMeta.serp_top_n_inherited === undefined) {
        updatePatch.metadata = { ...baseMeta, serp_top_n_inherited: false };
      }
    }
    if (body.reset_pin_graph_rules === true) updatePatch.pin_graph_rules = {};

    const updated = await updateFolder(sql, targetFolderId, updatePatch);
    if (!updated) return jsonResponse({ success: false, error: 'Folder not found' }, 404);
    await invalidateFolderCrossCaches(workspaceId, targetFolderId);
    return jsonResponse({ success: true, folder: updated });
  }
  app.put('/api/folders', handleFolderUpdate);
  app.patch('/api/folders', handleFolderUpdate);
  app.put('/api/folders/:id', handleFolderUpdate);
  app.patch('/api/folders/:id', handleFolderUpdate);

  // [INVARIANT: GUARD-ACCIDENTAL-FOLDER-DELETION]
  // Only DELETE /api/folders/:id (numeric) or DELETE /api/folders?id=:id deletes a folder.
  async function handleDeleteFolder(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const hasPathId = request.params?.id !== undefined;
    if (hasPathId) {
      const rawId = String(request.params.id || '');
      const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[rawId.toLowerCase()];
      if (staticAllow) return methodNotAllowedResponse(staticAllow);
      if (!parseNumericFolderId(rawId)) {
        return jsonResponse({
          success: false,
          error: 'NOT_FOUND',
          message: `Endpoint '/api/folders/${rawId}' not found on pin-arbitrage-engine API.`
        }, 404);
      }
    }
    let delFolderId = hasPathId ? Number(request.params.id) : (searchParams.get('id') || searchParams.get('folder_id'));
    if (!delFolderId && !hasPathId) {
      try {
        const body = await request.json();
        delFolderId = body.id || body.folder_id;
      } catch (_) {}
    }
    if (!delFolderId) return jsonResponse({ success: false, error: 'Folder id is required' }, 400);
    await assertFolderInWorkspace(sql, delFolderId, workspaceId);
    const deleted = await deleteFolder(sql, delFolderId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, delFolderId);
    return jsonResponse({ success: true, deleted });
  }
  app.delete('/api/folders', handleDeleteFolder);
  app.delete('/api/folders/:id', handleDeleteFolder);
}
