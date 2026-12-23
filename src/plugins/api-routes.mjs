/**
 * src/plugins/api-routes.mjs
 *
 * Native Fastify v5 Radix-Tree API Plugin.
 * Encapsulates an API-scoped `preHandler` hook (circuit breaker, DB availability gate,
 * active workspace resolution, `request.paeApi` population) and registers all native
 * domain route plugins plus `POST /api/cache/invalidate` & `POST /api/cache/post-crawl-fanout`.
 */

import { getSqlClient } from '../db/client.mjs';
import {
  parseWorkspaceIdFromRequest,
  resolveActiveWorkspaceId,
  invalidateWorkspaceCache
} from '../modules/workspaces/context.mjs';
import {
  invalidateWorkspaceCaches,
  invalidateWorkspaceSettingsBootstrapCache
} from '../lib/cache-registry.mjs';
import {
  inMemoryRunProgressCache,
  activeRunAbortControllers
} from '../modules/newborn/run-queue-state.mjs';
import { POST_CRAWL_FANOUT_PATH, executePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { markFolderSummaryDirty } from '../modules/keywords/folder-summary-stats.mjs';
import { validateIntakeBatchId } from '../modules/keywords/intake-helpers.mjs';
import { normalizeRawUrlPathForRouter, parseStrictPositiveInt } from '../lib/validators.mjs';
import { isBrowserSessionRequest } from '../http/auth-gate.mjs';
import { buildCircuitBreakerErrorPayload } from '../http/circuit-breaker-guard.mjs';
import {
  requestContextStorage,
  sanitizeParsedJsonBody,
  checkPinterestCircuitBreaker,
  getCorsHeaders,
  jsonResponse,
  apiError,
  redactSecrets,
  invalidateEdgeCache,
  invalidateWorkspaceEdgeCache
} from '../http/security-and-response.mjs';
import {
  guardMachineOnlyRoute,
  parseOptionalPositiveIntField
} from '../routes/route-helpers.mjs';

import { NEWBORN_CRAWLER_PATHS } from '../routes/newborn-helpers.mjs';
import { workspacesRoutesPlugin } from '../routes/workspaces.mjs';
import { watchlistRoutesPlugin } from '../routes/watchlist.mjs';
import { domainsRoutesPlugin } from '../routes/domains.mjs';
import { foldersRoutesPlugin } from '../routes/folders.mjs';
import { pinsRoutesPlugin } from '../routes/pins.mjs';
import { urlGlobalSavesRoutesPlugin } from '../routes/urls-global-saves.mjs';
import { newbornCandidatesRoutesPlugin } from '../routes/newborn-candidates-routes.mjs';
import { newbornRunsRoutesPlugin } from '../routes/newborn-runs-routes.mjs';
import { creatorsCrudRoutesPlugin } from '../routes/creators-crud-routes.mjs';
import { creatorsSyncRoutesPlugin } from '../routes/creators-sync-routes.mjs';
import { creatorsBoardsRoutesPlugin } from '../routes/creators-boards-routes.mjs';
import { creatorsAnalyticsRoutesPlugin } from '../routes/creators-analytics-routes.mjs';
import { keywordsCrudRoutesPlugin } from '../routes/keywords-crud-routes.mjs';
import { keywordsSerpRoutesPlugin } from '../routes/keywords-serp-routes.mjs';
import { keywordsExpansionRoutesPlugin } from '../routes/keywords-expansion-routes.mjs';
import { overnightRoutesPlugin } from '../routes/overnight-routes.mjs';
import {
  CANONICAL_SCOPE_SET,
  GLOBAL_WILDCARD_SCOPES,
  FLEET_ROUTABLE_NEWBORN_PATHS,
  isPinterestOutboundProxyGet,
  resolveOutboundCircuitBreakerHost,
  isNonDbApiRoute,
  parseOptionalFanoutScopes
} from './api-routes-guards.mjs';

const MAX_INVALIDATE_SCOPES = 32;

/**
 * Registers all native Fastify v5 domain API route plugins under an encapsulated
 * `preHandler` hook that populates `request.paeApi`.
 */
export async function apiRoutesPlugin(app, options = {}) {
  const env = options.env || {};
  const ctx = options.ctx || null;

  app.decorateRequest('paeApi', null);

  app.addHook('preHandler', async (request, reply) => {
    const reqUrl = String(request.url || '/api');
    const qIdx = reqUrl.indexOf('?');
    const rawPathname = qIdx === -1 ? reqUrl : reqUrl.slice(0, qIdx);
    const searchParams = new URLSearchParams(qIdx === -1 ? '' : reqUrl.slice(qIdx + 1));
    const pathname = normalizeRawUrlPathForRouter(rawPathname);
    const method = (request.method || 'GET').toUpperCase();

    // 1. Unified SQL Client Resolution (respect explicit empty DATABASE_URL override)
    const effectiveDsn = Object.prototype.hasOwnProperty.call(env || {}, 'DATABASE_URL')
      ? env.DATABASE_URL
      : process.env?.DATABASE_URL;
    const sql = env?.SQL_CLIENT || (effectiveDsn ? getSqlClient(env, { connection: { jit: 'off' } }) : null);

    // 2. Mutating JSON Body Sanitization & Host-Accurate Circuit Breaker Gate
    const isMutatingMethod = method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
    if (isMutatingMethod && request.body !== undefined && !request._paeJsonParsed) {
      const ct = String(request.headers?.['content-type'] || '').toLowerCase();
      const isJsonCt = ct.includes('application/json') || ct.includes('+json');
      let candidate = request.body;
      if (!isJsonCt) {
        if (Buffer.isBuffer(candidate)) candidate = candidate.toString('utf8');
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (!trimmed) {
            candidate = {};
          } else {
            try {
              candidate = JSON.parse(trimmed);
            } catch (_) {
              return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, 400, -1);
            }
          }
        }
      }
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'Request body must be a JSON object.' }, 400, -1);
      }
      request.body = sanitizeParsedJsonBody(candidate);
      request._paeJsonParsed = true;
    }

    const isProxyGet = isPinterestOutboundProxyGet(method, pathname);
    const isCrawlerEndpoint =
      (NEWBORN_CRAWLER_PATHS.has(pathname) && !FLEET_ROUTABLE_NEWBORN_PATHS.has(pathname)) ||
      /^\/api\/pins\/[^/]+\/related-pins\/hydrate$/.test(pathname) ||
      isProxyGet;

    if (isCrawlerEndpoint && (isMutatingMethod || isProxyGet)) {
      const cb = await checkPinterestCircuitBreaker(env, resolveOutboundCircuitBreakerHost(pathname));
      if (cb?.active) {
        const dynamicCors = getCorsHeaders(request.headers?.origin || request.headers?.Origin || null, env);
        const { body: cbBody, headers: cbHeaders } = buildCircuitBreakerErrorPayload(cb);
        reply.code(429).header('Content-Type', 'application/json; charset=utf-8');
        for (const [k, v] of Object.entries({ ...cbHeaders, ...dynamicCors })) reply.header(k, v);
        return reply.send(cbBody);
      }
    }

    // 3. Database Availability Gate (preserving non-DB allowlist)
    if (!sql && !isNonDbApiRoute(method, pathname)) {
      return apiError(
        'DB_UNAVAILABLE',
        'Database connection unavailable.',
        503,
        { hint: 'Configure DATABASE_URL in .env or environment settings.' },
        null,
        reply
      );
    }

    // 4. Active Workspace Resolution & AsyncLocalStorage / `request.paeApi` Binding
    const outerStore = requestContextStorage.getStore();
    const externalCustomCtx = outerStore?.customCtx && outerStore.customCtx !== ctx ? outerStore.customCtx : null;
    const effectiveCtx = externalCustomCtx || ctx;
    const workspaceId = sql
      ? await resolveActiveWorkspaceId(sql, request, searchParams)
      : parseWorkspaceIdFromRequest(request, searchParams);
    if (outerStore) {
      outerStore.workspaceId = workspaceId;
      outerStore.ctx = effectiveCtx;
      outerStore.sql = sql;
    }

    request.paeApi = { sql, workspaceId, env, ctx: effectiveCtx, searchParams };
  });

  // Authenticated Cache Invalidation Endpoint (atomic multi-scope + machine all-workspaces sentinel + gated resets)
  app.post('/api/cache/invalidate', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body?.scope !== undefined && body?.scope !== null && typeof body.scope !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'scope must be a string.' }, 400, -1);
    }
    if (body?.scopes !== undefined && body?.scopes !== null) {
      if (!Array.isArray(body.scopes)) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'scopes must be an array of non-empty strings.' }, 400, -1);
      }
      if (body.scopes.length > MAX_INVALIDATE_SCOPES) {
        return jsonResponse({
          success: false,
          error: 'TOO_MANY_SCOPES',
          message: `At most ${MAX_INVALIDATE_SCOPES} cache invalidation scopes may be provided per request.`
        }, 400, -1);
      }
      if (body.scopes.some((s) => typeof s !== 'string' || !s.trim())) {
        return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'scopes must be an array of non-empty strings.' }, 400, -1);
      }
    }
    if (body?.event !== undefined && body?.event !== null && typeof body.event !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'event must be a string.' }, 400, -1);
    }

    const wsCheck = parseOptionalPositiveIntField(body?.workspace_id, 'workspace_id', { allowAll: true });
    if (!wsCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1);
    const bodyWorkspaceId = wsCheck.value;
    const isAllWorkspacesSentinel = wsCheck.isAll || (
      !wsCheck.explicit && searchParams?.has?.('workspace_id') && String(searchParams.get('workspace_id') || '').trim().toLowerCase() === 'all'
    );

    const isBrowserSessionCaller = isBrowserSessionRequest(request);
    if (isBrowserSessionCaller && (isAllWorkspacesSentinel || (bodyWorkspaceId !== null && bodyWorkspaceId !== workspaceId))) {
      return jsonResponse({
        success: false,
        error: 'CROSS_WORKSPACE_CACHE_FLUSH_FORBIDDEN',
        message: 'Browser session callers may only invalidate cache for their active workspace.'
      }, 403, -1);
    }

    const rawCookieHeader = Array.isArray(request.headers?.cookie)
      ? request.headers.cookie.join('; ')
      : String(request.headers?.cookie || '');
    const targetWorkspaceId = isBrowserSessionCaller ? workspaceId : (bodyWorkspaceId || workspaceId);
    const hasExplicitNumericWorkspace = !isAllWorkspacesSentinel && Boolean(
      bodyWorkspaceId !== null
      || request.headers?.['x-workspace-id']
      || /(?:^|;\s*)pae_workspace_id=\d+/i.test(rawCookieHeader)
      || (searchParams?.has?.('workspace_id') && String(searchParams.get('workspace_id') || '').trim().toLowerCase() !== 'all')
    );

    const fidCheck = parseOptionalPositiveIntField(body?.folder_id ?? searchParams?.get('folder_id') ?? null, 'folder_id');
    if (!fidCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: fidCheck.message }, 400, -1);
    const folderId = fidCheck.value;

    const requestedScopeSet = new Set();
    let rawScopeTokens = 0;
    const tooManyScopesResponse = () => jsonResponse({
      success: false,
      error: 'TOO_MANY_SCOPES',
      message: `At most ${MAX_INVALIDATE_SCOPES} cache invalidation scopes may be provided per request.`
    }, 400, -1);
    const pushScopeToken = (raw) => {
      const tok = String(raw || '').trim().toLowerCase();
      if (!tok) return true;
      rawScopeTokens += 1;
      if (rawScopeTokens > MAX_INVALIDATE_SCOPES) return false;
      requestedScopeSet.add(tok);
      return true;
    };
    if (typeof body?.scope === 'string' && body.scope) {
      let start = 0;
      let partsSeen = 0;
      while (start <= body.scope.length) {
        partsSeen += 1;
        if (partsSeen > MAX_INVALIDATE_SCOPES * 4) return tooManyScopesResponse();
        const comma = body.scope.indexOf(',', start);
        const part = comma === -1 ? body.scope.slice(start) : body.scope.slice(start, comma);
        if (!pushScopeToken(part)) return tooManyScopesResponse();
        if (comma === -1) break;
        start = comma + 1;
      }
    }
    if (Array.isArray(body?.scopes)) {
      for (const item of body.scopes) {
        if (!pushScopeToken(item)) return tooManyScopesResponse();
      }
    }
    const requestedScopes = Array.from(requestedScopeSet);
    const hasGlobalWildcard = requestedScopes.some((s) => GLOBAL_WILDCARD_SCOPES.has(s));
    const hasWorkspaceWildcard = requestedScopeSet.has('workspace');
    const specificScopes = requestedScopes.filter((s) => !GLOBAL_WILDCARD_SCOPES.has(s) && s !== 'workspace');
    const isSpecificScope = specificScopes.length > 0 && !hasGlobalWildcard && !hasWorkspaceWildcard;

    const isGlobal = isBrowserSessionCaller ? false : (
      isAllWorkspacesSentinel
      || hasGlobalWildcard
      || (!hasExplicitNumericWorkspace && !folderId && !hasWorkspaceWildcard)
    );

    let regRes = null;
    let effectiveScopes = specificScopes;
    if (isGlobal) {
      if (isSpecificScope) {
        effectiveScopes = requestedScopeSet.has('newborn') && !requestedScopeSet.has('domains')
          ? [...specificScopes, 'domains']
          : specificScopes;
        regRes = invalidateWorkspaceCaches(null, { scopes: effectiveScopes, skipFolderDirty: true });
        const nonCanonical = effectiveScopes.filter((s) => !CANONICAL_SCOPE_SET.has(s) && s !== 'settings');
        if (nonCanonical.length > 0) await invalidateEdgeCache(nonCanonical);
      } else {
        regRes = invalidateWorkspaceCaches(null, { skipFolderDirty: true });
        await invalidateEdgeCache();
      }
    } else if (isSpecificScope) {
      regRes = invalidateWorkspaceCaches(targetWorkspaceId, { folderId, scopes: specificScopes, skipFolderDirty: true });
      const nonCanonical = specificScopes.filter((s) => !CANONICAL_SCOPE_SET.has(s) && s !== 'settings');
      if (nonCanonical.length > 0) await invalidateWorkspaceEdgeCache(targetWorkspaceId, nonCanonical);
    } else {
      regRes = invalidateWorkspaceCaches(targetWorkspaceId, { folderId, skipFolderDirty: true });
      await invalidateWorkspaceEdgeCache(targetWorkspaceId);
    }

    const expandedSet = new Set([...effectiveScopes, ...(regRes?.expanded_scopes || [])]);
    const shouldDirtyFolderStats = !isSpecificScope || hasWorkspaceWildcard
      || ['folders', 'newborn', 'domains', 'keywords', 'creators', 'watchlist', 'pins', 'taxonomy', 'pulse'].some((s) => expandedSet.has(s));
    if (sql && shouldDirtyFolderStats) {
      await markFolderSummaryDirty(sql, isGlobal ? null : targetWorkspaceId, isGlobal ? null : folderId);
    }
    const regEvictedSet = new Set(regRes?.evicted_caches || []);
    if ((!isSpecificScope || hasWorkspaceWildcard || expandedSet.has('workspace_settings') || expandedSet.has('settings'))
      && !regEvictedSet.has('workspaceSettingsBootstrapCache')) {
      invalidateWorkspaceSettingsBootstrapCache(isGlobal ? null : targetWorkspaceId);
    }
    if (!isSpecificScope || hasWorkspaceWildcard || expandedSet.has('workspaces')) {
      invalidateWorkspaceCache();
    }
    if (!isSpecificScope || expandedSet.has('newborn')) {
      for (const [runId, entry] of inMemoryRunProgressCache.entries()) {
        if (activeRunAbortControllers.has(runId)) continue;
        if (isGlobal || Number(entry?.workspace_id) === Number(targetWorkspaceId)) {
          inMemoryRunProgressCache.delete(runId);
        }
      }
    }

    const effectiveScope = isBrowserSessionCaller && (requestedScopes.length === 0 || hasGlobalWildcard)
      ? 'workspace'
      : (typeof body?.scope === 'string' && body.scope.trim()
          ? body.scope.trim()
          : (effectiveScopes.length === 1
              ? effectiveScopes[0]
              : (effectiveScopes.length > 1 ? effectiveScopes.join(',') : (hasWorkspaceWildcard ? 'workspace' : 'all'))));

    return jsonResponse({
      success: true,
      invalidated: true,
      invalidated_all_workspaces: isGlobal,
      epoch: String(Date.now()),
      scope: effectiveScope,
      scopes: isSpecificScope ? effectiveScopes : [effectiveScope],
      workspace_id: isGlobal && isAllWorkspacesSentinel ? 'all' : targetWorkspaceId,
      ...(folderId ? { folder_id: folderId } : {}),
      event: body?.event || 'manual'
    });
  });

  // Machine-Authenticated 3-Pronged Post-Crawl Fan-Out Endpoint
  app.post(POST_CRAWL_FANOUT_PATH, async (request) => {
    const blocked = guardMachineOnlyRoute(request, POST_CRAWL_FANOUT_PATH);
    if (blocked) return blocked;

    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));

    const wsCheck = parseOptionalPositiveIntField(body?.workspace_id, 'workspace_id', { allowAll: true });
    if (!wsCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: wsCheck.message }, 400, -1);
    const fidCheck = parseOptionalPositiveIntField(body?.folder_id, 'folder_id');
    if (!fidCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: fidCheck.message }, 400, -1);
    const kidCheck = parseOptionalPositiveIntField(body?.keyword_id, 'keyword_id');
    if (!kidCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: kidCheck.message }, 400, -1);
    const runCheck = parseOptionalPositiveIntField(body?.run_id, 'run_id');
    if (!runCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: runCheck.message }, 400, -1);

    if (body?.source !== undefined && body?.source !== null && typeof body.source !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'source must be a string.' }, 400, -1);
    }
    const scopesCheck = parseOptionalFanoutScopes(body?.scopes);
    if (!scopesCheck.ok) return jsonResponse({ success: false, error: 'BAD_REQUEST', message: scopesCheck.message }, 400, -1);

    const hasExplicitHeaderOrQueryWs = Boolean(request.headers?.['x-workspace-id'] || searchParams?.has?.('workspace_id'));
    let effectiveWorkspaceId = wsCheck.value;
    if (!wsCheck.explicit && fidCheck.value === null && kidCheck.value === null && hasExplicitHeaderOrQueryWs) {
      effectiveWorkspaceId = parseStrictPositiveInt(workspaceId);
    }
    const batchCheck = validateIntakeBatchId(body?.intake_batch_id, effectiveWorkspaceId);
    if (!batchCheck.ok) {
      return jsonResponse({ success: false, error: batchCheck.code || 'BAD_REQUEST', message: batchCheck.message }, batchCheck.status || 400, -1);
    }
    if (effectiveWorkspaceId === null && batchCheck.batchWorkspaceId !== null) {
      effectiveWorkspaceId = batchCheck.batchWorkspaceId;
    }

    try {
      const result = await executePostCrawlFanout({
        sql, env, workspaceId: effectiveWorkspaceId, folderId: fidCheck.value, keywordId: kidCheck.value,
        intakeBatchId: batchCheck.batchId || null,
        runId: runCheck.value,
        source: typeof body?.source === 'string' ? body.source : 'crawler',
        event: typeof body?.event === 'string' ? body.event : null,
        scopes: scopesCheck.value
      });
      if (result?.deferred_overnight_active) {
        return jsonResponse(result, 202, -1, { 'Retry-After': String(Math.max(1, Number(result.retry_after_seconds) || 60)) });
      }
      return jsonResponse(result, 200, -1);
    } catch (err) {
      return jsonResponse({
        success: false,
        error: err?.code || 'FANOUT_FAILED',
        message: redactSecrets(err?.message || 'Post-crawl fan-out failed.')
      }, err?.status || 500, -1);
    }
  });

  // Register native radix-tree domain API route plugins (pulse is registered inside domainsRoutesPlugin;
  // newborn launchpad + cluster routes are registered inside newbornRunsRoutesPlugin)
  app.register(workspacesRoutesPlugin);
  app.register(watchlistRoutesPlugin);
  app.register(domainsRoutesPlugin);
  app.register(foldersRoutesPlugin);
  app.register(pinsRoutesPlugin);
  app.register(urlGlobalSavesRoutesPlugin);
  app.register(newbornCandidatesRoutesPlugin);
  app.register(newbornRunsRoutesPlugin);
  app.register(creatorsCrudRoutesPlugin);
  app.register(creatorsSyncRoutesPlugin);
  app.register(creatorsBoardsRoutesPlugin);
  app.register(creatorsAnalyticsRoutesPlugin);
  app.register(keywordsCrudRoutesPlugin);
  app.register(keywordsSerpRoutesPlugin);
  app.register(keywordsExpansionRoutesPlugin);
  app.register(overnightRoutesPlugin);
}
