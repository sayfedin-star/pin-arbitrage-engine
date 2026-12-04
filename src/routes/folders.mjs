/**
 * src/routes/folders.mjs
 *
 * Campaign Folders Native Fastify Route Plugin (`/api/folders` and `/api/folders/*`, `< 500 LOC`).
 * Handles folder CRUD (including nullable `serp_top_n` inheritance and campaign crawl switches),
 * keyword linking, visual crossover, and folder cluster fleet audit dispatch.
 * Entity sub-routes (tracked pins, pin graph seeds, newborn inbox, pruning, creators, domains)
 * are mounted from `./folders-subroutes.mjs`.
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
  getFoldersForKeyword
} from '../modules/keywords/folders-crud.mjs';
import { decodeHtmlEntities } from '../domain/normalizers.mjs';
import { calculateFolderCrossover } from '../modules/keywords/folders-crossover.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import { dispatchGitHubWorkflow, validateWorkflowChoiceInputs } from '../http/github-workflow.mjs';
import { addKeyword } from '../modules/keywords/settings.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/service.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList
} from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  methodNotAllowedResponse,
  invalidateEdgeCache
} from '../http/security-and-response.mjs';
import { registerFolderEntitySubroutes } from './folders-subroutes.mjs';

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
  return parseStrictPositiveInt(rawId);
}

function handleFolderScopedErr(err) {
  if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
    const code = err.code || (err.status === 404 ? 'NOT_FOUND' : (err.status === 409 ? 'CONFLICT' : 'BAD_REQUEST'));
    return jsonResponse({ success: false, error: code, message: err.message }, err.status);
  }
  throw err;
}

async function assertKeywordsOwnedInWorkspace(sql, rawIds, workspaceId) {
  const parsed = parseStrictPositiveIntList(rawIds);
  if (!parsed.ok) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400) };
  }
  for (const kid of parsed.ids) {
    try {
      await assertKeywordInWorkspace(sql, kid, workspaceId);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return { ok: false, response: handleFolderScopedErr(err) };
      }
      throw err;
    }
  }
  return { ok: true, ids: parsed.ids };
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
      message: `20-Runner Parallel Fleet Audit dispatched successfully for folder "${safeFolderName}"!`
    });
  });

  // 3. Static sub-routes: /api/folders/by-keyword and /api/folders/items
  app.get('/api/folders/by-keyword', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const kwId = parseStrictPositiveInt(searchParams.get('keyword_id'));
    if (!kwId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    try {
      await assertKeywordInWorkspace(sql, kwId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const folders = await getFoldersForKeyword(sql, kwId, { workspaceId });
    return jsonResponse({ success: true, folders });
  });

  app.post('/api/folders/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawFolderId = body.folder_id !== undefined ? body.folder_id : searchParams.get('folder_id');
    const itemFolderId = parseStrictPositiveInt(rawFolderId);
    if (!itemFolderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    try {
      await assertFolderInWorkspace(sql, itemFolderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    if (body.keyword_ids !== undefined) {
      const check = await assertKeywordsOwnedInWorkspace(sql, body.keyword_ids, workspaceId);
      if (!check.ok) return check.response;
      const result = await batchAddKeywordsToFolder(sql, itemFolderId, check.ids, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, itemFolderId);
      return jsonResponse({ success: true, ...result });
    }
    const keywordId = body.keyword_id !== undefined ? body.keyword_id : searchParams.get('keyword_id');
    if (keywordId === undefined || keywordId === null || keywordId === '') {
      return jsonResponse({ error: 'keyword_id or keyword_ids is required' }, 400);
    }
    const check = await assertKeywordsOwnedInWorkspace(sql, [keywordId], workspaceId);
    if (!check.ok) return check.response;
    const item = await addKeywordToFolder(sql, itemFolderId, check.ids[0], typeof body.notes === 'string' ? body.notes : '', { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, itemFolderId);
    return jsonResponse({ success: true, item });
  });

  async function handleRemoveFolderKeywords(request, { fromPath = false } = {}) {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    const rawFolderId = fromPath
      ? request.params?.id
      : (searchParams.get('folder_id') ?? body?.folder_id);
    const folderId = parseStrictPositiveInt(rawFolderId);
    if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }

    if (request.params?.keywordId !== undefined) {
      const kwId = parseStrictPositiveInt(request.params.keywordId);
      if (!kwId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required' }, 400);
      const deleted = await removeKeywordFromFolder(sql, folderId, kwId, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, deleted });
    }

    const rawQueryIds = typeof searchParams.getAll === 'function'
      ? [...searchParams.getAll('keyword_ids'), ...searchParams.getAll('keyword_ids[]')]
      : [];
    const singleQueryIds = rawQueryIds.length === 0 ? searchParams.get('keyword_ids') : null;
    const combinedQueryIds = rawQueryIds.length > 0 ? rawQueryIds : (singleQueryIds !== null ? [singleQueryIds] : []);
    const hasQueryIds = combinedQueryIds.length > 0;
    const hasBodyIds = body && typeof body === 'object' && body.keyword_ids !== undefined;

    if (hasBodyIds || hasQueryIds) {
      const rawList = hasBodyIds
        ? body.keyword_ids
        : combinedQueryIds.flatMap((v) => String(v ?? '').split(',')).map((s) => s.trim());
      const kwCheck = await assertKeywordsOwnedInWorkspace(sql, rawList, workspaceId);
      if (!kwCheck.ok) return kwCheck.response;
      const result = await batchRemoveKeywordsFromFolder(sql, folderId, kwCheck.ids, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result });
    }

    const rawKeywordId = searchParams.get('keyword_id') ?? body?.keyword_id;
    const kwId = parseStrictPositiveInt(rawKeywordId);
    if (!kwId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id or keyword_ids is required' }, 400);
    const deleted = await removeKeywordFromFolder(sql, folderId, kwId, { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, deleted });
  }

  app.delete('/api/folders/items', (request) => handleRemoveFolderKeywords(request, { fromPath: false }));

  // 4-8. Entity sub-routes (tracked pins, pin graph seeds, newborn inbox, pruning, creators, domains)
  registerFolderEntitySubroutes(app, { invalidateFolderCrossCaches, parseNumericFolderId });

  // 9. Folder items: /api/folders/:id/items/*
  app.post('/api/folders/:id/items', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const body = await request.json().catch(() => ({}));
    if (Array.isArray(body.keywords) && body.keywords.length > 0) {
      const cleanTerms = Array.from(new Set(
        body.keywords.map((k) => (typeof k === 'string' ? k : (typeof k?.keyword === 'string' ? k.keyword : '')).trim()).filter(Boolean)
      ));
      if (cleanTerms.length === 0) {
        return jsonResponse({ success: false, error: 'keywords must contain at least one non-empty keyword' }, 400);
      }
      const createdIds = [];
      for (const term of cleanTerms) {
        const row = await addKeyword(sql, { keyword: term, workspaceId, folderId }, { workspaceId, folderId, autoLinkDefaultFolder: false });
        if (row?.id) createdIds.push(Number(row.id));
      }
      const result = createdIds.length > 0
        ? await batchAddKeywordsToFolder(sql, folderId, createdIds, { workspaceId })
        : { added: 0 };
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, keyword_ids: createdIds, added_count: createdIds.length, ...result });
    }
    if (body.keyword_ids !== undefined) {
      const check = await assertKeywordsOwnedInWorkspace(sql, body.keyword_ids, workspaceId);
      if (!check.ok) return check.response;
      const result = await batchAddKeywordsToFolder(sql, folderId, check.ids, { workspaceId });
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result });
    }
    const keywordId = body.keyword_id !== undefined ? body.keyword_id : searchParams.get('keyword_id');
    if (keywordId === undefined || keywordId === null || keywordId === '') {
      return jsonResponse({ error: 'keyword_id, keyword_ids, or keywords is required' }, 400);
    }
    const check = await assertKeywordsOwnedInWorkspace(sql, [keywordId], workspaceId);
    if (!check.ok) return check.response;
    const item = await addKeywordToFolder(sql, folderId, check.ids[0], typeof body.notes === 'string' ? body.notes : '', { workspaceId });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, item });
  });

  app.delete('/api/folders/:id/items', (request) => handleRemoveFolderKeywords(request, { fromPath: true }));
  app.delete('/api/folders/:id/items/:keywordId', (request) => handleRemoveFolderKeywords(request, { fromPath: true }));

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
    // Preserve nullable `serp_top_n`: NULL inherits `workspace_settings.default_serp_top_n` dynamically!
    const rawTopN = (body.serp_top_n === undefined || body.serp_top_n === null || body.serp_top_n === '')
      ? null
      : body.serp_top_n;
    const created = await createFolder(sql, {
      ...body,
      serp_top_n: rawTopN,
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
      // Store NULL in `keyword_folders.serp_top_n` so `COALESCE(kf.serp_top_n, ws.default_serp_top_n, 20)` inherits live
      updatePatch.serp_top_n = null;
      updatePatch.metadata = { ...(normalizeFolderMetadata(body.metadata)), serp_top_n_inherited: true };
    } else if (body.serp_top_n !== undefined && body.serp_top_n !== '') {
      const baseMeta = normalizeFolderMetadata(body.metadata);
      if (baseMeta.serp_top_n_inherited === undefined) updatePatch.metadata = { ...baseMeta, serp_top_n_inherited: false };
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
