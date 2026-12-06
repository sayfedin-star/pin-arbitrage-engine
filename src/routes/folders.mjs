/**
 * src/routes/folders.mjs
 *
 * Campaign Folders Native Fastify Route Plugin (`/api/folders` and `/api/folders/*`, `< 330 LOC`).
 * Handles folder CRUD (including nullable `serp_top_n`, `newborn_cadence_days`, `auto_track_serp_creators`
 * inheritance and campaign crawl switches), visual crossover, and folder cluster fleet audit dispatch.
 * Keyword item linking is mounted from `./folders-items-routes.mjs`; entity sub-routes from `./folders-subroutes.mjs`.
 */

import {
  listFolders,
  listFoldersLite,
  getFolder,
  createFolder,
  updateFolder,
  deleteFolder
} from '../modules/keywords/folders-crud.mjs';
import { decodeHtmlEntities } from '../domain/normalizers.mjs';
import { calculateFolderCrossover } from '../modules/keywords/folders-crossover.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, methodNotAllowedResponse, invalidateWorkspaceEdgeCache, redactSecrets } from '../http/security-and-response.mjs';
import { registerFolderItemsRoutes } from './folders-items-routes.mjs';
import { registerFolderEntitySubroutes } from './folders-subroutes.mjs';

async function invalidateFolderCrossCaches(workspaceId, fid = null, { includeCreators = false } = {}) {
  invalidateFolderCache(fid, workspaceId);
  await invalidateWorkspaceEdgeCache(
    workspaceId,
    'keywords',
    'folders',
    'domains:leaderboard',
    'domains:dossier',
    'search:autocomplete',
    ...(includeCreators ? ['creators'] : [])
  );
  await invalidateGlobalPulseCache(workspaceId, fid).catch(() => {});
}

function parseNumericFolderId(rawId) {
  return parseStrictPositiveInt(rawId);
}

function handleFolderScopedErr(err) {
  if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
    const code = err.code || (err.status === 404 ? 'NOT_FOUND' : (err.status === 409 ? 'CONFLICT' : 'BAD_REQUEST'));
    return jsonResponse({ success: false, error: code, message: redactSecrets(err.message) }, err.status);
  }
  throw err;
}

export async function foldersRoutesPlugin(app) {
  // 1. Visual Crossover on /api/folders/:id/crossover & /api/folders/:id/raw-visual-crossover
  async function handleFolderCrossover(request) {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric folder_id is required' }, 400);
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const crossover = await calculateFolderCrossover(sql, folderId, { refresh, env, ctx, workspaceId });
    return jsonResponse({ success: true, crossover }, 200, refresh ? 0 : 30);
  }
  app.get('/api/folders/:id/crossover', handleFolderCrossover);
  app.get('/api/folders/:id/raw-visual-crossover', handleFolderCrossover);

  // 2. POST /api/folders/:id/dispatch-audit
  app.post('/api/folders/:id/dispatch-audit', async (request) => {
    const { sql, workspaceId, env } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
    const body = await request.json().catch(() => ({}));
    const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
    const primStr = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    if (body.crawl_scope !== undefined && body.crawl_scope !== null && (typeof body.crawl_scope !== 'string' || !body.crawl_scope.trim())) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Invalid crawl_scope.' }, 400);
    }
    const crawlScopeInput = primStr(body.crawl_scope || folderMeta.crawl_scope || 'all_pins').trim() || 'all_pins';
    const scopeCheck = validateWorkflowChoiceInputs('keyword-intelligence-velocity.yml', { crawl_scope: crawlScopeInput });
    if (!scopeCheck.ok) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopeCheck.message }, 400);
    }
    const rawRequestedHarvest = body.enable_serp_harvest ?? folderMeta.enable_serp_harvest;
    const requestedSerpHarvest = (rawRequestedHarvest === undefined || rawRequestedHarvest === null || rawRequestedHarvest === '')
      ? true
      : !(rawRequestedHarvest === false || rawRequestedHarvest === 0 || ['false', '0'].includes(primStr(rawRequestedHarvest).trim().toLowerCase()));
    const serpEnabled = folderRow?.serp_crawl_enabled !== false;
    const effectiveSerpEnabled = serpEnabled && requestedSerpHarvest;
    const velocityEnabled = folderRow?.velocity_tracking_enabled !== false;
    const isCrawlingPaused = Boolean(
      (!effectiveSerpEnabled && !velocityEnabled) ||
      folderMeta.block_fleet || folderMeta.block_gha_fleet || folderMeta.pause_crawlers ||
      folderMeta.is_crawler_paused || ['paused', 'archived'].includes(primStr(folderMeta.status).toLowerCase())
    );
    if (isCrawlingPaused) {
      return jsonResponse({
        success: false,
        error: 'FOLDER_CRAWLING_PAUSED',
        message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
      }, 409);
    }
    const rawFolderMaxPins = body.max_pins ?? folderRow?.serp_top_n ?? folderMeta.max_pins ?? '';
    const rawFolderMaxSerpPins = body.max_serp_pins ?? body.max_pins ?? folderRow?.serp_top_n ?? folderMeta.max_serp_pins ?? folderMeta.max_pins ?? '';
    const maxPinsInput = primStr(rawFolderMaxPins).trim();
    const maxSerpPinsInput = primStr(rawFolderMaxSerpPins).trim() || maxPinsInput;
    const maxCatalogInspectInput = primStr(body.max_catalog_inspect || folderMeta.max_catalog_inspect || '0') || '0';
    const enableSerpHarvestInput = effectiveSerpEnabled ? 'true' : 'false';

    const dRes = await dispatchGitHubWorkflow(env, {
      workflowFile: 'keyword-intelligence-velocity.yml',
      allowPat: true,
      timeoutMs: 8000,
      inputs: {
        target_keyword: '',
        folder_id: String(folderId),
        workspace_id: String(Number(workspaceId) || 1),
        crawl_scope: crawlScopeInput,
        max_pins: maxPinsInput,
        max_serp_pins: maxSerpPinsInput,
        max_catalog_inspect: maxCatalogInspectInput,
        enable_serp_harvest: enableSerpHarvestInput
      }
    });
    if (!dRes.ok) {
      return jsonResponse({ success: false, error: dRes.missingToken ? 'GITHUB_TOKEN_MISSING' : dRes.error, message: dRes.error }, dRes.missingToken ? 503 : (dRes.status || 502));
    }
    const safeFolderName = decodeHtmlEntities(String(folderRow.name || ''));
    return jsonResponse({
      success: true,
      folder_id: folderId,
      folder_name: safeFolderName,
      message: `Parallel Fleet Audit dispatched successfully for folder "${safeFolderName}"!`
    });
  });

  // 3 & 9. Folder keyword item linking routes
  registerFolderItemsRoutes(app, { invalidateFolderCrossCaches, parseNumericFolderId, handleFolderScopedErr });

  // 4-8. Entity sub-routes (tracked pins, promoted ads, pin graph seeds, newborn inbox, pruning, creators, domains)
  registerFolderEntitySubroutes(app, { invalidateFolderCrossCaches, parseNumericFolderId });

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
    if (searchParams.has('id') || searchParams.has('folder_id')) {
      const rawId = searchParams.has('id') ? searchParams.get('id') : searchParams.get('folder_id');
      const folderId = parseNumericFolderId(rawId);
      if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400);
      return await handleGetSingleFolder(sql, folderId, workspaceId, searchParams);
    }
    const projectId = searchParams.get('project_id') || 'default';
    const isLite = searchParams.get('lite') === 'true';
    try {
      const folders = isLite
        ? await listFoldersLite(sql, { projectId, workspaceId })
        : await listFolders(sql, { projectId, workspaceId });
      return jsonResponse({ success: true, workspace_id: workspaceId, folders: Array.isArray(folders) ? folders : [] }, 200, 10);
    } catch (err) {
      console.warn('[Folders Fallback] listFolders failed:', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Folders hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  const STATIC_FOLDER_SUBPATH_ALLOW = { items: 'POST, DELETE', 'by-keyword': 'GET, HEAD' };

  app.get('/api/folders/:id', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '');
    const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[rawId.toLowerCase()];
    if (staticAllow) return methodNotAllowedResponse(staticAllow);
    const folderId = parseNumericFolderId(rawId);
    if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400);
    return await handleGetSingleFolder(sql, folderId, workspaceId, searchParams);
  });

  app.post('/api/folders', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body.status && (typeof body.status !== 'string' || !['active', 'archived', 'paused', 'completed'].includes(body.status.toLowerCase()))) {
      return jsonResponse({ success: false, error: 'Invalid folder status. Allowed values: active, archived, paused, completed' }, 400);
    }
    const rawTopN = (body.serp_top_n === undefined || body.serp_top_n === null || body.serp_top_n === '')
      ? null
      : body.serp_top_n;
    const rawCadence = (body.newborn_cadence_days === undefined || body.newborn_cadence_days === null || body.newborn_cadence_days === '')
      ? null
      : body.newborn_cadence_days;
    const created = await createFolder(sql, {
      ...body,
      serp_top_n: rawTopN,
      newborn_cadence_days: rawCadence,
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
    }
    const body = await request.json().catch(() => ({}));
    const rawTargetId = hasPathId
      ? request.params.id
      : (body.id ?? body.folder_id ?? searchParams.get('id') ?? searchParams.get('folder_id'));
    const targetFolderId = parseStrictPositiveInt(rawTargetId);
    if (!targetFolderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400);
    try {
      await assertFolderInWorkspace(sql, targetFolderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }

    const updatePatch = { ...body, workspaceId };
    const wantsResetSerpTopN = body.reset_serp_top_n === true || body.serp_top_n === null;
    if (wantsResetSerpTopN) {
      updatePatch.serp_top_n = null;
      updatePatch.metadata = { ...(normalizeFolderMetadata(body.metadata)), serp_top_n_inherited: true };
    } else if (body.serp_top_n !== undefined && body.serp_top_n !== '') {
      const baseMeta = normalizeFolderMetadata(body.metadata);
      if (baseMeta.serp_top_n_inherited === undefined) updatePatch.metadata = { ...baseMeta, serp_top_n_inherited: false };
    }
    if (body.reset_newborn_cadence_days === true || body.newborn_cadence_days === null || body.newborn_cadence_days === '') {
      updatePatch.newborn_cadence_days = null;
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
  async function handleDeleteFolder(request) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const hasPathId = request.params?.id !== undefined;
    if (hasPathId) {
      const rawId = String(request.params.id || '');
      const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[rawId.toLowerCase()];
      if (staticAllow) return methodNotAllowedResponse(staticAllow);
    }
    let rawDelId = hasPathId ? request.params.id : (searchParams.get('id') ?? searchParams.get('folder_id'));
    if ((rawDelId === null || rawDelId === undefined || rawDelId === '') && !hasPathId) {
      try {
        const body = await request.json();
        rawDelId = body.id ?? body.folder_id;
      } catch (_) {}
    }
    const delFolderId = parseStrictPositiveInt(rawDelId);
    if (!delFolderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400);
    try {
      await assertFolderInWorkspace(sql, delFolderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const deleted = await deleteFolder(sql, delFolderId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, delFolderId);
    return jsonResponse({ success: true, deleted });
  }
  app.delete('/api/folders', handleDeleteFolder);
  app.delete('/api/folders/:id', handleDeleteFolder);
}
