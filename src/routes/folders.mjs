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
import {
  assertKeywordInWorkspace,
  assertKeywordsInWorkspace
} from '../modules/keywords/displaced-and-tombstones.mjs';
import { decodeHtmlEntities } from '../domain/normalizers.mjs';
import { calculateFolderCrossover } from '../modules/keywords/folders-crossover.mjs';
import { normalizeFolderMetadata } from '../modules/keywords/folders-crossover-helpers.mjs';
import { dispatchGitHubWorkflow } from '../http/github-workflow.mjs';
import { assertFolderInWorkspace, invalidateWorkspaceCache } from '../modules/workspaces/context.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, methodNotAllowedResponse } from '../http/security-and-response.mjs';
import {
  buildClampedRoomSearchParams,
  enforceCrossoverWireBudget
} from '../lib/wire-budget.mjs';
import { FOLDER_DETAIL_200_SCHEMA } from './schemas/hot-responses.mjs';
import { FOLDERS_LIST_200_SCHEMA, FOLDER_CROSSOVER_200_SCHEMA } from './schemas/folders-newborn-schemas.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import {
  hasOwn,
  isBypassCacheQuery,
  isPlainObj,
  primStr,
  rejectForbiddenClientCookie,
  sendDbUnavailableDegraded
} from './route-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { registerFolderEntitySubroutes } from './folders-subroutes.mjs';

const STATIC_FOLDER_SUBPATH_ALLOW = { 'by-keyword': 'GET, HEAD' };
const RETIRED_FOLDER_SUBPATHS = new Set(['items']);
const ALLOWED_FOLDER_STATUSES = new Set(['active', 'archived', 'paused', 'completed']);
const handleFolderErr = (err, env, reply, allowedStatuses = [400, 404, 409]) => (
  handleRouteContractError(err, { env, reply, allowedStatuses })
);

function hasFolderTaxonomySettingMutation(body) {
  if (!isPlainObj(body)) return false;
  const meta = isPlainObj(body.metadata) ? body.metadata : null;
  return Boolean(
    body.taxonomy_scope_include_related !== undefined
    || body.reset_taxonomy_scope_include_related === true
    || body.taxonomy_refresh_days !== undefined
    || body.reset_taxonomy_refresh_days === true
    || (meta && (hasOwn(meta, 'taxonomy_scope_include_related') || hasOwn(meta, 'taxonomy_refresh_days')))
  );
}

async function invalidateFolderCrossCaches(
  workspaceId,
  fid = null,
  { includeCreators = true, includeWorkspaces = false, includeTaxonomy = false, workspaceWide = false } = {}
) {
  const scopes = ['folders', 'domains', 'pins', 'pulse', 'newborn', 'keywords'];
  if (includeCreators) scopes.push('creators', 'watchlist');
  if (includeTaxonomy) scopes.push('trends', 'taxonomy');
  invalidateWorkspaceMutation(workspaceId, {
    folderId: workspaceWide ? null : fid,
    scopes,
    edgePrefixes: includeWorkspaces ? ['workspaces'] : null
  });
  if (includeWorkspaces) invalidateWorkspaceCache();
}

function resolveFolderPathId(rawParam) {
  const rawId = String(rawParam || '');
  const lowerId = rawId.toLowerCase();
  if (RETIRED_FOLDER_SUBPATHS.has(lowerId)) {
    return { ok: false, response: jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Route not found.' }, 404) };
  }
  const staticAllow = STATIC_FOLDER_SUBPATH_ALLOW[lowerId];
  if (staticAllow) return { ok: false, response: methodNotAllowedResponse(staticAllow) };
  const folderId = parseStrictPositiveInt(rawId);
  if (!folderId) {
    return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400) };
  }
  return { ok: true, folderId };
}

export async function foldersRoutesPlugin(app) {
  // 1. Server-Paginated Campaign Overview & Crossover (v10) on /api/folders/:id/crossover
  app.get('/api/folders/:id/crossover', buildOkResponseSchema(FOLDER_CROSSOVER_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, ctx, searchParams } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid numeric folder_id is required' }, 400);
    }
    const refresh = searchParams.get('refresh') === 'true' || searchParams.get('force') === 'true';
    const { searchParams: clampedParams } = buildClampedRoomSearchParams(searchParams, { defaultLimit: 10, maxLimit: 50 });
    try {
      await assertFolderInWorkspace(sql, folderId, workspaceId);
      const crossover = await calculateFolderCrossover(sql, folderId, { refresh, env, ctx, workspaceId, searchParams: clampedParams });
      return jsonResponse(enforceCrossoverWireBudget({ success: true, crossover }), 200, refresh ? 0 : 30);
    } catch (err) {
      return await handleFolderErr(err, env, reply);
    }
  });

  // 2. POST /api/folders/:id/dispatch-audit
  app.post('/api/folders/:id/dispatch-audit', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    }
    try {
      const folderRow = await assertFolderInWorkspace(sql, folderId, workspaceId);
      const body = await request.json().catch(() => ({}));
      const folderMeta = normalizeFolderMetadata(folderRow?.metadata);
      const rawRequestedHarvest = body.enable_serp_harvest ?? folderMeta.enable_serp_harvest;
      const requestedSerpHarvest = (rawRequestedHarvest === undefined || rawRequestedHarvest === null || rawRequestedHarvest === '')
        ? true
        : !(rawRequestedHarvest === false || rawRequestedHarvest === 0 || ['false', '0'].includes(primStr(rawRequestedHarvest).trim().toLowerCase()));
      const effectiveSerpEnabled = folderRow?.serp_crawl_enabled !== false && requestedSerpHarvest;
      const velocityEnabled = folderRow?.velocity_tracking_enabled !== false;
      const isCrawlingPaused = Boolean(
        (!effectiveSerpEnabled && !velocityEnabled)
        || folderMeta.block_fleet || folderMeta.block_gha_fleet || folderMeta.pause_crawlers
        || folderMeta.is_crawler_paused || ['paused', 'archived'].includes(primStr(folderMeta.status).toLowerCase())
      );
      if (isCrawlingPaused) {
        return jsonResponse({
          success: false,
          error: 'FOLDER_CRAWLING_PAUSED',
          message: 'Crawling is paused or fleet ingestion is blocked for this campaign. Update Settings & Pruning to resume.'
        }, 409);
      }
      const maxSerpPinsInput = primStr(body.max_serp_pins ?? folderRow?.serp_top_n ?? folderMeta.max_serp_pins ?? '').trim();
      const maxCatalogInspectInput = primStr(body.max_catalog_inspect || folderMeta.max_catalog_inspect || '0') || '0';

      const dRes = await dispatchGitHubWorkflow(env, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        allowPat: true,
        timeoutMs: 8000,
        inputs: {
          target_keyword: '',
          intake_batch_id: '',
          folder_id: String(folderId),
          workspace_id: String(Number(workspaceId) || 1),
          max_serp_pins: maxSerpPinsInput,
          max_catalog_inspect: maxCatalogInspectInput,
          enable_serp_harvest: effectiveSerpEnabled ? 'true' : 'false'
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
    } catch (err) {
      return await handleFolderErr(err, env, reply, [400, 404, 409, 502, 503]);
    }
  });

  // 3 & 9. Folder keyword item linking routes
  async function assertKeywordsOwnedInWorkspace(sql, rawIds, workspaceId, env, reply) {
    const parsed = parseStrictPositiveIntList(rawIds);
    if (!parsed.ok) {
      return { ok: false, response: jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400) };
    }
    try {
      await assertKeywordsInWorkspace(sql, parsed.ids, workspaceId);
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) return { ok: false, response: await handleFolderErr(err, env, reply) };
      throw err;
    }
    return { ok: true, ids: parsed.ids };
  }

  app.get('/api/folders/by-keyword', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const kwId = parseStrictPositiveInt(searchParams.get('keyword_id'));
    if (!kwId) {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keyword_id is required' }, 400);
    }
    try {
      await assertKeywordInWorkspace(sql, kwId, workspaceId);
      const folders = await getFoldersForKeyword(sql, kwId, { workspaceId });
      return jsonResponse({ success: true, folders }, 200, 15);
    } catch (err) {
      return await handleFolderErr(err, env, reply);
    }
  });

  app.post('/api/folders/:id/items', async (request, reply) => {
    const { sql, workspaceId, searchParams, env, ctx } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'Valid folder ID is required' }, 400);
    let verifiedFolder;
    try {
      verifiedFolder = await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return await handleFolderErr(err, env, reply);
    }
    const body = await request.json().catch(() => ({}));
    if (Array.isArray(body.keywords)) {
      const cookieErr = rejectForbiddenClientCookie(body);
      if (cookieErr) return cookieErr;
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
        await invalidateFolderCrossCaches(workspaceId, folderId, { includeTaxonomy: true, workspaceWide: true });
        return jsonResponse({ ...intakeResult, success: true, keyword_ids: createdIds, added: count, added_count: count });
      } catch (err) {
        if (err?.partial_dispatch === true) await invalidateFolderCrossCaches(workspaceId, folderId, { includeTaxonomy: true, workspaceWide: true });
        return await handleFolderErr(err, env, reply, [400, 404, 409, 502, 503]);
      }
    }
    if (body.keyword_ids !== undefined) {
      const check = await assertKeywordsOwnedInWorkspace(sql, body.keyword_ids, workspaceId, env, reply);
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
    const check = await assertKeywordsOwnedInWorkspace(sql, [keywordId], workspaceId, env, reply);
    if (!check.ok) return check.response;
    const item = await addKeywordToFolder(sql, folderId, check.ids[0], typeof body.notes === 'string' ? body.notes : '', { workspaceId, verifiedFolder });
    const count = item ? 1 : 0;
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, item, added: count, added_count: count });
  });

  app.delete('/api/folders/:id/items/:keywordId', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const folderId = parseStrictPositiveInt(request.params?.id);
    if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
    let verifiedFolder;
    try {
      verifiedFolder = await assertFolderInWorkspace(sql, folderId, workspaceId);
    } catch (err) {
      return await handleFolderErr(err, env, reply);
    }
    const kwId = parseStrictPositiveInt(request.params?.keywordId);
    if (!kwId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer keywordId is required' }, 400);
    const deleted = await removeKeywordFromFolder(sql, folderId, kwId, { workspaceId, verifiedFolder });
    await invalidateFolderCrossCaches(workspaceId, folderId);
    return jsonResponse({ success: true, deleted });
  });

  // 4-8. Entity sub-routes (tracked pins, promoted ads, pin graph seeds, newborn inbox, pruning, creators, domains)
  registerFolderEntitySubroutes(app, { invalidateFolderCrossCaches, parseNumericFolderId: parseStrictPositiveInt });

  // 10. Base Folder CRUD: GET / POST / PATCH / DELETE on /api/folders & /api/folders/:id
  async function handleGetSingleFolder(sql, folderId, workspaceId, searchParams, env, reply) {
    const degradedMsg = 'Campaign folder temporarily unavailable while database is waking up. Retry in 3 seconds.';
    if (!sql) return sendDbUnavailableDegraded(degradedMsg);
    const refreshFolder = isBypassCacheQuery(searchParams);
    let folder = null;
    try {
      folder = await getFolder(sql, folderId, { workspaceId, bypassCache: refreshFolder });
    } catch (err) {
      console.warn('[Folders Fallback] getFolder failed:', err.message);
      return await handleRouteContractError(err, { env, reply, degradedMessage: degradedMsg });
    }
    if (!folder) return jsonResponse({ error: 'Folder not found' }, 404);
    return jsonResponse({ success: true, folder }, 200, refreshFolder ? 0 : 15);
  }

  app.get('/api/folders', buildOkResponseSchema(FOLDERS_LIST_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    if (searchParams.has('id') || searchParams.has('folder_id')) {
      const rawId = searchParams.has('id') ? searchParams.get('id') : searchParams.get('folder_id');
      const folderId = parseStrictPositiveInt(rawId);
      if (!folderId) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder id is required' }, 400);
      return await handleGetSingleFolder(sql, folderId, workspaceId, searchParams, env, reply);
    }
    const projectId = searchParams.get('project_id') || 'default';
    const isLite = searchParams.get('lite') === 'true';
    const bypassCache = isBypassCacheQuery(searchParams);
    try {
      const folders = isLite
        ? await listFoldersLite(sql, { projectId, workspaceId, bypassCache })
        : await listFolders(sql, { projectId, workspaceId, bypassCache });
      return jsonResponse({ success: true, workspace_id: workspaceId, folders: Array.isArray(folders) ? folders : [] }, 200, bypassCache ? 0 : 10);
    } catch (err) {
      console.warn('[Folders Fallback] listFolders failed:', err.message);
      return await handleRouteContractError(err, {
        env,
        reply,
        degradedMessage: 'Folders hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      });
    }
  });

  app.get('/api/folders/:id', buildOkResponseSchema(FOLDER_DETAIL_200_SCHEMA), async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const idCheck = resolveFolderPathId(request.params?.id);
    if (!idCheck.ok) return idCheck.response;
    return await handleGetSingleFolder(sql, idCheck.folderId, workspaceId, searchParams, env, reply);
  });

  app.post('/api/folders', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body.status && (typeof body.status !== 'string' || !ALLOWED_FOLDER_STATUSES.has(body.status.toLowerCase()))) {
      return jsonResponse({ success: false, error: 'Invalid folder status. Allowed values: active, archived, paused, completed' }, 400);
    }
    const normalizeNullable = (v) => (v === undefined || v === null || v === '' ? null : v);
    const created = await createFolder(sql, {
      ...body,
      serp_top_n: normalizeNullable(body.serp_top_n),
      newborn_cadence_days: normalizeNullable(body.newborn_cadence_days),
      workspaceId
    });
    await invalidateFolderCrossCaches(workspaceId, created?.id || null, {
      includeWorkspaces: true,
      includeTaxonomy: hasFolderTaxonomySettingMutation(body)
    });
    return jsonResponse({ success: true, folder: created });
  });

  app.patch('/api/folders/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const idCheck = resolveFolderPathId(request.params?.id);
    if (!idCheck.ok) return idCheck.response;
    const body = await request.json().catch(() => ({}));
    const targetFolderId = idCheck.folderId;
    try {
      await assertFolderInWorkspace(sql, targetFolderId, workspaceId);
    } catch (err) {
      return await handleFolderErr(err, env, reply);
    }
    const updatePatch = { ...body, workspaceId };
    if (body.reset_serp_top_n === true || body.serp_top_n === null) {
      updatePatch.serp_top_n = null;
      updatePatch.metadata = { ...normalizeFolderMetadata(body.metadata), serp_top_n_inherited: true };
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
  app.delete('/api/folders/:id', async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const idCheck = resolveFolderPathId(request.params?.id);
    if (!idCheck.ok) return idCheck.response;
    let verifiedFolder;
    try {
      verifiedFolder = await assertFolderInWorkspace(sql, idCheck.folderId, workspaceId);
    } catch (err) {
      return await handleFolderErr(err, env, reply);
    }
    const deleted = await deleteFolder(sql, idCheck.folderId, { workspaceId, verifiedFolder });
    await invalidateFolderCrossCaches(workspaceId, idCheck.folderId, { includeWorkspaces: true, includeTaxonomy: true });
    return jsonResponse({ success: true, deleted });
  });
}
