/**
 * src/routes/folders.mjs
 *
 * Campaign Folders Native Fastify Route Plugin (`/api/folders` and `/api/folders/*`).
 * Handles read routes, keyword item linking, and visual crossover.
 * Write/audit routes live in `./folders-write-routes.mjs`; entity sub-routes live in `./folders-subroutes.mjs`.
 */

import {
  listFolders,
  listFoldersLite,
  getFolder,
  addKeywordToFolder,
  batchAddKeywordsToFolder,
  removeKeywordFromFolder,
  getFoldersForKeyword
} from '../modules/keywords/folders-crud.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { formatIntakeWireResponse } from '../modules/keywords/intake-wire.mjs';
import {
  assertKeywordInWorkspace,
  assertKeywordsInWorkspace
} from '../modules/keywords/displaced-and-tombstones.mjs';
import { calculateFolderCrossover } from '../modules/keywords/folders-crossover.mjs';
import { assertFolderInWorkspace, invalidateWorkspaceCache } from '../modules/workspaces/context.mjs';
import { folderCreatorsCache } from '../lib/cache-registry.mjs';
import { invalidateWorkspaceMutation } from '../modules/workspaces/workspace-invalidation.mjs';
import { markFolderSummaryDirty } from '../modules/keywords/folder-summary-stats.mjs';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../modules/workspaces/entity-lifecycle.mjs';
import { jsonResponse, methodNotAllowedResponse, requestContextStorage } from '../http/security-and-response.mjs';
import { buildClampedRoomSearchParams } from '../lib/wire-budget.mjs';
import { enforceCrossoverWireBudget } from '../lib/wire-budget-compactors.mjs';
import { FOLDER_DETAIL_200_SCHEMA } from './schemas/hot-responses.mjs';
import { FOLDERS_LIST_200_SCHEMA, FOLDER_CROSSOVER_200_SCHEMA } from './schemas/folders-newborn-schemas.mjs';
import { buildOkResponseSchema } from './schemas/shared-primitives.mjs';
import {
  hasOwn,
  isBypassCacheQuery,
  isPlainObj,
  rejectForbiddenClientCookie,
  sendDbUnavailableDegraded
} from './route-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { registerFolderEntitySubroutes } from './folders-subroutes.mjs';
import { registerFolderWriteRoutes } from './folders-write-routes.mjs';

const STATIC_FOLDER_SUBPATH_ALLOW = { 'by-keyword': 'GET, HEAD' };
const RETIRED_FOLDER_SUBPATHS = new Set(['items']);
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
  const activeSql = requestContextStorage.getStore()?.sql || null;
  invalidateWorkspaceMutation(workspaceId, {
    folderId: workspaceWide ? null : fid,
    scopes,
    edgePrefixes: includeWorkspaces ? ['workspaces'] : null,
    skipFolderDirty: Boolean(activeSql)
  });
  if (includeWorkspaces) invalidateWorkspaceCache();
  if (activeSql) {
    await markFolderSummaryDirty(activeSql, workspaceId, workspaceWide ? null : fid);
  }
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

  // 2. Folder keyword item linking routes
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
        const fullKeywords = Array.isArray(intakeResult?.registeredKeywords)
          ? intakeResult.registeredKeywords
          : (Array.isArray(intakeResult?.keywords) ? intakeResult.keywords : []);
        const createdIds = fullKeywords
          .map((k) => Number(k?.id))
          .filter((id) => Number.isInteger(id) && id > 0);
        const count = createdIds.length;
        await invalidateFolderCrossCaches(workspaceId, folderId, { includeTaxonomy: true, workspaceWide: true });
        return jsonResponse(formatIntakeWireResponse(intakeResult, {
          registeredKeywords: fullKeywords,
          extraFields: { success: true, keyword_ids: createdIds, added: count, added_count: count }
        }));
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

  // 3. Entity sub-routes & write/dispatch routes
  registerFolderEntitySubroutes(app, {
    invalidateFolderCrossCaches,
    parseNumericFolderId: parseStrictPositiveInt,
    folderCreatorsCache
  });
  registerFolderWriteRoutes(app, {
    handleFolderErr,
    invalidateFolderCrossCaches,
    hasFolderTaxonomySettingMutation,
    resolveFolderPathId
  });

  // 4. Base Folder Reads: GET /api/folders & GET /api/folders/:id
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
      if (isLite) {
        const folders = await listFoldersLite(sql, { projectId, workspaceId, bypassCache });
        return jsonResponse({ success: true, workspace_id: workspaceId, folders: Array.isArray(folders) ? folders : [] }, 200, bypassCache ? 0 : 10);
      }
      const hub = await listFolders(sql, {
        projectId,
        workspaceId,
        bypassCache,
        q: searchParams.get('q') || searchParams.get('search') || '',
        sort: searchParams.get('sort') || '',
        sortDir: searchParams.get('sort_dir') || searchParams.get('dir') || '',
        limit: searchParams.get('limit') ?? searchParams.get('page_size'),
        page: searchParams.get('page'),
        offset: searchParams.get('offset'),
        includeMeta: true
      });
      const folders = Array.isArray(hub?.folders) ? hub.folders : [];
      return jsonResponse({
        success: true,
        workspace_id: workspaceId,
        folders,
        total: Number(hub?.total ?? folders.length),
        limit: Number(hub?.limit ?? 50),
        offset: Number(hub?.offset ?? 0),
        page: Number(hub?.page ?? 1),
        total_pages: Number(hub?.total_pages ?? 1),
        has_more: Boolean(hub?.has_more),
        pagination: {
          page: Number(hub?.page ?? 1),
          limit: Number(hub?.limit ?? 50),
          offset: Number(hub?.offset ?? 0),
          total: Number(hub?.total ?? folders.length),
          total_pages: Number(hub?.total_pages ?? 1),
          has_more: Boolean(hub?.has_more)
        },
        sort: hub?.sort || 'updated_at',
        sort_dir: hub?.sort_dir || 'desc',
        ...(hub?.q ? { q: hub.q } : {}),
        stats_refreshing: Boolean(hub?.stats_refreshing),
        total_keywords_count: Number(hub?.total_keywords_count ?? 0)
      }, 200, (bypassCache || hub?.stats_refreshing) ? 0 : 10);
    } catch (err) {
      if (err?.status === 400) return await handleFolderErr(err, env, reply, [400]);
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
}
