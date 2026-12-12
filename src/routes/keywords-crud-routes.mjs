/**
 * src/routes/keywords-crud-routes.mjs
 *
 * Native Fastify Route Plugin for Keywords CRUD, Sync, Settings, Status & Pin Deletion:
 * - GET / POST / DELETE /api/keywords
 * - POST /api/keywords/sync, /settings, /status
 * - DELETE /api/keywords/:keywordId/pins/:pinId
 */

import {
  listKeywords
} from '../modules/keywords/service.mjs';
import { runModularKeywordIntake } from '../modules/keywords/intake-orchestrator.mjs';
import { invalidateFolderCache, invalidateGlobalPulseCache } from '../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  assertFolderInWorkspace
} from '../modules/workspaces/context.mjs';
import { parseStrictPositiveInt } from '../modules/workspaces/entity-lifecycle.mjs';
import {
  jsonResponse,
  clampLimit,
  sendPinterestCircuitBreakerResponse,
  buildCanonicalCacheKey,
  getCachedOrFetch,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache,
  pickPartialDispatchFields,
  redactSecrets
} from '../http/security-and-response.mjs';
import { registerKeywordSyncRoute } from './keywords-sync-route.mjs';
import { registerKeywordMutationSubroutes } from './keywords-mutation-routes.mjs';

async function invalidateKeywordMutationCaches(workspaceId, extraKeys = []) {
  await invalidateWorkspaceEdgeCache(
    workspaceId,
    'keywords', 'folders', 'domains:leaderboard', 'domains:dossier', 'creators', 'search:autocomplete',
    ...extraKeys
  );
  invalidateFolderCache(null, workspaceId);
  invalidateGlobalPulseCache(workspaceId).catch(() => {});
}

function handleKeywordScopedErr(err, reply = null) {
  const status = err?.status ?? err?.statusCode;
  if (status === 429 && err?.code === 'PINTEREST_RATE_LIMITED') {
    return sendPinterestCircuitBreakerResponse({
      remaining_seconds: err.retryAfter,
      reason: err.reason
    }, reply);
  }
  if (status === 502 || status === 503) {
    const partial = pickPartialDispatchFields(err);
    return jsonResponse({
      success: false,
      error: err.code || (status === 503 ? 'GITHUB_TOKEN_MISSING' : 'GITHUB_DISPATCH_FAILED'),
      message: redactSecrets(err.message),
      ...(partial || {})
    }, status);
  }
  if (status === 404 || status === 400 || status === 409) {
    return jsonResponse({
      success: false,
      error: err.code || (status === 409 ? 'KEYWORD_SHARED' : (status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST')),
      message: redactSecrets(err.message)
    }, status);
  }
  throw err;
}

export async function keywordsCrudRoutesPlugin(app) {
  // 1. GET /api/keywords
  app.get('/api/keywords', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const search = searchParams.get('search') || '';
    const limit = clampLimit(searchParams.get('limit'), 1000, 1000);
    const offset = Math.max(0, parseInt(searchParams.get('offset'), 10) || 0);
    const forceRefresh = searchParams.get('refresh') === 'true';
    const rawFolderId = searchParams.get('folder_id') ?? searchParams.get('folder');

    let folderId = null;
    if (rawFolderId !== null && String(rawFolderId).trim() !== '') {
      const parsedFolder = parseStrictPositiveInt(rawFolderId);
      if (!parsedFolder) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Valid positive integer folder_id is required' }, 400);
      }
      folderId = parsedFolder;
      try {
        await assertFolderInWorkspace(sql, folderId, workspaceId);
      } catch (err) {
        if (err?.status === 404 || err?.statusCode === 404) {
          return jsonResponse({ success: false, error: 'NOT_FOUND', message: redactSecrets(err.message || 'Folder not found in current workspace') }, 404);
        }
        throw err;
      }
    }

    const cacheKey = buildCanonicalCacheKey('keywords:hub', { workspace_id: workspaceId, search, limit, offset, folder_id: folderId });
    if (forceRefresh) {
      await invalidateWorkspaceEdgeCache(workspaceId, 'keywords');
      await invalidateEdgeCache(cacheKey);
    }

    try {
      const keywords = await getCachedOrFetch(
        cacheKey,
        () => listKeywords(sql, { search, limit, offset, folderId, workspaceId }),
        21600000,
        3600000,
        { forceRefresh }
      );
      return jsonResponse({ success: true, keywords: Array.isArray(keywords) ? keywords : [], source: 'unified_postgres' }, 200, 8);
    } catch (err) {
      console.error('[Keywords Error]', err.message);
      return jsonResponse({
        success: false, error: 'DB_UNAVAILABLE', degraded: true,
        message: 'Keywords hub temporarily unavailable while database is waking up. Retry in 3 seconds.'
      }, 503, 0, { 'Retry-After': '3' });
    }
  });

  // 2. POST /api/keywords (Legacy alias consolidated onto Modular Keyword Intake SSOT; 0 oldest-folder auto-link)
  app.post('/api/keywords', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({
        success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
      }, 400);
    }
    const numericWid = Number(workspaceId) || DEFAULT_WORKSPACE_ID;
    let result;
    try {
      result = await runModularKeywordIntake(sql, {
        ...body,
        workspaceId: numericWid,
        folder_id: body?.folder_id ?? body?.folderId ?? null,
        env,
        ctx
      });
    } catch (err) {
      if (err?.partial_dispatch === true) {
        await invalidateKeywordMutationCaches(numericWid);
      }
      return handleKeywordScopedErr(err, reply);
    }
    const primaryKeyword = Array.isArray(result?.keywords) ? (result.keywords[0] || null) : null;
    await invalidateKeywordMutationCaches(numericWid);
    return jsonResponse({ ...result, success: true, keyword: primaryKeyword });
  });

  // 2B. POST /api/keywords/intake (Modular Keyword Intake + 4-Source Expansion + Optional SERP/Newborn/Related Pins)
  app.post('/api/keywords/intake', async (request, reply) => {
    const { sql, workspaceId, env, ctx } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'cookie')) {
      return jsonResponse({
        success: false, error: 'CLIENT_COOKIE_FORBIDDEN',
        message: 'Raw cookies cannot be passed in request payloads. Configure cookies in Workspace Settings.'
      }, 400);
    }
    try {
      const result = await runModularKeywordIntake(sql, { ...body, workspaceId, env, ctx });
      await invalidateKeywordMutationCaches(workspaceId);
      return jsonResponse(result);
    } catch (err) {
      if (err?.partial_dispatch === true) {
        await invalidateKeywordMutationCaches(workspaceId);
      }
      return handleKeywordScopedErr(err, reply);
    }
  });

  // 3. POST /api/keywords/sync (single + batch keyword_ids CSV fleet dispatch)
  registerKeywordSyncRoute(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr });

  registerKeywordMutationSubroutes(app, { invalidateKeywordMutationCaches, handleKeywordScopedErr });
}
