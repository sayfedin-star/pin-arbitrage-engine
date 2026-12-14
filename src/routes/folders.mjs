/**
 * src/routes/folders.mjs
 *
 * Campaign Folders Native Fastify Route Plugin (`/api/folders` and `/api/folders/*`).
 * Handles folder CRUD (including nullable `serp_top_n`, `newborn_cadence_days`, `auto_track_serp_creators`
 * inheritance and campaign crawl switches), keyword item linking, visual crossover, and folder cluster fleet audit dispatch.
 * Entity sub-routes are mounted from `./folders-subroutes.mjs`.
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
  getFoldersForKeyword
} from '../modules/keywords/folders-crud.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { assertKeywordInWorkspace, assertKeywordsInWorkspace } from '../modules/keywords/service.mjs';
import { decodeHtmlEntities } from '../domain/normalizers.mjs';
import { calculateFolderCrossover } from '../modules/keywords/folders-crossover.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import {
  invalidateFolderCache,
  invalidateGlobalPulseCache,
  invalidateWorkspaceCaches
} from '../lib/cache-registry.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import {
  assertFolderInWorkspace,
  invalidateWorkspaceCache
} from '../modules/workspaces/context.mjs';
import {
  parseStrictPositiveInt,
  parseStrictPositiveIntList
} from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  methodNotAllowedResponse,
  sendPinterestCircuitBreakerResponse,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache,
  handleScopedHttpError
} from '../http/security-and-response.mjs';
import { API_ERROR_RESPONSES, FOLDER_DETAIL_200_SCHEMA } from './schemas/hot-responses.mjs';
import { registerFolderEntitySubroutes } from './folders-subroutes.mjs';

function hasFolderTaxonomySettingMutation(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const meta = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : null;
  return Boolean(
    body.taxonomy_scope_include_related !== undefined
    || body.reset_taxonomy_scope_include_related === true
    || body.taxonomy_refresh_days !== undefined
    || body.reset_taxonomy_refresh_days === true
    || (meta && (
      Object.prototype.hasOwnProperty.call(meta, 'taxonomy_scope_include_related')
      || Object.prototype.hasOwnProperty.call(meta, 'taxonomy_refresh_days')
    ))
  );
}

async function invalidateFolderCrossCaches(
  workspaceId,
  fid = null,
  { includeCreators = false, includeWorkspaces = false, includeTaxonomy = false } = {}
) {
  invalidateFolderCache(fid, workspaceId);
  if (includeTaxonomy) {
    invalidateWorkspaceCaches(workspaceId, { folderId: fid, scopes: ['trends', 'taxonomy'] });
  }
  await invalidateWorkspaceEdgeCache(
    workspaceId,
    'keywords',
    'folders',
    'domains:leaderboard',
    'domains:dossier',
    'search:autocomplete',
    ...(includeCreators ? ['creators'] : []),
    ...(includeTaxonomy ? ['trends', 'taxonomy'] : [])
  );
  if (includeWorkspaces) {
    invalidateWorkspaceCache();
    await invalidateEdgeCache('workspaces');
  }
  await invalidateGlobalPulseCache(workspaceId, fid).catch(() => {});
}

function parseNumericFolderId(rawId) {
  return parseStrictPositiveInt(rawId);
}

const handleFolderScopedErr = (err) => handleScopedHttpError(err, [400, 404, 409]);

export async function foldersRoutesPlugin(app) {
  // 1. Server-Paginated Campaign Overview & Crossover (v10) on /api/folders/:id/crossover
  app.get('/api/folders/:id/crossover', async (request) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric folder_id is required' }, 400);
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
      const crossover = await calculateFolderCrossover(sql, folderId, {
        refresh,
        env,
        ctx,
        workspaceId,
        searchParams
      });
      return jsonResponse({ success: true, crossover }, 200, refresh ? 0 : 30);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
  });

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
        intake_batch_id: '',
        folder_id: String(folderId),
        workspace_id: String(Number(workspaceId) || 1),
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
  async function assertKeywordsOwnedInWorkspace(sql, rawIds, workspaceId) {
    const parsed = parseStrictPositiveIntList(rawIds);
    if (!parsed.ok) {
      return {
        ok: false,
        response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400)
      };
    }
    try {
      await assertKeywordsInWorkspace(sql, parsed.ids, workspaceId);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        return { ok: false, response: handleFolderScopedErr(err) };
      }
      throw err;
    }
    return { ok: true, ids: parsed.ids };
  }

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
    return jsonResponse({ success: true, folders }, 200, 15);
  });

  app.post('/api/folders/:id/items', async (request, reply) => {
    const { sql, workspaceId, searchParams, env, ctx } = request.paeApi;
    const folderId = parseNumericFolderId(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    let verifiedFolder;
    try {
      verifiedFolder = await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const body = await request.json().catch(() => ({}));
    if (Array.isArray(body.keywords)) {
      if (Object.prototype.hasOwnProperty.call(body, 'cookie')) {
        return jsonResponse({
          success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
          message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
        }, 400);
      }
      try {
        const intakeResult = await runModularKeywordIntake(sql, {
          ...body,
          keywords: body.keywords,
          workspaceId,
          folderId,
          folder_id: folderId,
          env,
          ctx
        });
        const createdIds = (Array.isArray(intakeResult?.keywords) ? intakeResult.keywords : [])
          .map((k) => Number(k?.id))
          .filter((id) => Number.isInteger(id) && id > 0);
        const count = createdIds.length;
        await invalidateFolderCrossCaches(workspaceId, folderId);
        return jsonResponse({
          ...intakeResult,
          success: true,
          keyword_ids: createdIds,
          added: count,
          added_count: count
        });
      } catch (err) {
        if (err?.partial_dispatch === true) {
          await invalidateFolderCrossCaches(workspaceId, folderId);
        }
        if ((err?.status ?? err?.statusCode) === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
          return sendPinterestCircuitBreakerResponse({
            remaining_seconds: err.retryAfter,
            reason: err.reason
          }, reply);
        }
        return handleScopedHttpError(err, [400, 404, 409, 502, 503]);
      }
    }
    if (body.keyword_ids !== undefined) {
      const check = await assertKeywordsOwnedInWorkspace(sql, body.keyword_ids, workspaceId);
      if (!check.ok) return check.response;
      const result = await batchAddKeywordsToFolder(sql, folderId, check.ids, { workspaceId, verifiedFolder });
      const count = Number(result?.added_count ?? result?.added ?? 0);
      await invalidateFolderCrossCaches(workspaceId, folderId);
      return jsonResponse({ success: true, ...result, added: count, added_count: count });
    }
    const keywordId = body.keyword_id !== undefined ? body.keyword_id : searchParams.get('keyword_id');
    if (keywordId === undefined || keywordId === null || keywordId === '') {
      return jsonResponse({ error: 'keyword_id, keyword_ids, or keywords is required' }, 400);
    }
    const check = await assertKeywordsOwnedInWorkspace(sql, [keywordId], workspaceId);
    if (!check.ok) return check.response;
    const item = await addKeywordToFolder(sql, folderId, check.ids[0], typeof body.notes === 'string' ? body.notes : '', { workspaceId, verifiedFolder });
    const count = item ? 1 : 0;
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, item, added: count, added_count: count });
  });

  app.delete('/api/folders/:id/items/:keywordId', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    let verifiedFolder;
    try {
      verifiedFolder = await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const kwId = parseStrictPositiveInt(request.params?.keywordId);
    if (!kwId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required' }, 400);
    const deleted = await removeKeywordFromFolder(sql, folderId, kwId, { workspaceId, verifiedFolder });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, deleted });
  });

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
    const refreshFolder = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true' || searchParams.get('bypass_cache') === '1';
    let folder = null;
    try {
      folder = await getFolder(sql, folderId, { workspaceId, bypassCache: refreshFolder });
    } catch (err) {
      console.warn('[Folders Fallback] getFolder failed:', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Campaign folder temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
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
    const bypassCache = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true' || searchParams.get('bypass_cache') === '1';
    try {
      const folders = isLite
        ? await listFoldersLite(sql, { projectId, workspaceId, bypassCache })
        : await listFolders(sql, { projectId, workspaceId, bypassCache });
      return jsonResponse({ success: true, workspace_id: workspaceId, folders: Array.isArray(folders) ? folders : [] }, 200, bypassCache ? 0 : 10);
    } catch (err) {
      console.warn('[Folders Fallback] listFolders failed:', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Folders hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  const STATIC_FOLDER_SUBPATH_ALLOW = { 'by-keyword': 'GET, HEAD' };
  const RETIRED_FOLDER_SUBPATHS = new Set(['items']);

  app.get('/api/folders/:id', {
    schema: { response: { 200: FOLDER_DETAIL_200_SCHEMA, ...API_ERROR_RESPONSES } }
  }, async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const rawId = String(request.params?.id || '');
    const lowerId = rawId.toLowerCase();
    if (RETIRED_FOLDER_SUBPATHS.has(lowerId)) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Route not found.' }, 404);
    const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[lowerId];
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
    await invalidateFolderCrossCaches(workspaceId, created?.id || null, {
      includeWorkspaces: true,
      includeTaxonomy: hasFolderTaxonomySettingMutation(body)
    });
    return jsonResponse({ success: true, folder: created });
  });

  app.patch('/api/folders/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const rawId = String(request.params?.id || '');
    const lowerId = rawId.toLowerCase();
    if (RETIRED_FOLDER_SUBPATHS.has(lowerId)) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Route not found.' }, 404);
    const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[lowerId];
    if (staticAllow) return methodNotAllowedResponse(staticAllow);
    const body = await request.json().catch(() => ({}));
    const targetFolderId = parseStrictPositiveInt(rawId);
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
    if (body.reset_taxonomy_refresh_days === true || body.taxonomy_refresh_days === null || body.taxonomy_refresh_days === '') {
      updatePatch.taxonomy_refresh_days = null;
      updatePatch.reset_taxonomy_refresh_days = true;
    }
    if (body.reset_taxonomy_scope_include_related === true || body.taxonomy_scope_include_related === null || body.taxonomy_scope_include_related === '') {
      updatePatch.taxonomy_scope_include_related = null;
      updatePatch.reset_taxonomy_scope_include_related = true;
    }
    if (body.reset_pin_graph_rules === true) updatePatch.pin_graph_rules = {};

    const updated = await updateFolder(sql, targetFolderId, updatePatch);
    if (!updated) return jsonResponse({ success: false, error: 'Folder not found' }, 404);
    await invalidateFolderCrossCaches(workspaceId, targetFolderId, {
      includeWorkspaces: true,
      includeTaxonomy: hasFolderTaxonomySettingMutation(body)
    });
    return jsonResponse({ success: true, folder: updated });
  });

  // [INVARIANT: GUARD-ACCIDENTAL-FOLDER-DELETION]
  app.delete('/api/folders/:id', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const rawId = String(request.params?.id || '');
    const lowerId = rawId.toLowerCase();
    if (RETIRED_FOLDER_SUBPATHS.has(lowerId)) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Route not found.' }, 404);
    const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[lowerId];
    if (staticAllow) return methodNotAllowedResponse(staticAllow);
    const delFolderId = parseStrictPositiveInt(rawId);
    if (!delFolderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400);
    let verifiedFolder;
    try {
      verifiedFolder = await assertFolderInWorkspace(sql, delFolderId, workspaceId);
    } catch (err) {
      return handleFolderScopedErr(err);
    }
    const deleted = await deleteFolder(sql, delFolderId, { workspaceId, verifiedFolder });
    await invalidateFolderCrossCaches(workspaceId, delFolderId, {
      includeWorkspaces: true,
      includeTaxonomy: true
    });
    return jsonResponse({ success: true, deleted });
  });
}
