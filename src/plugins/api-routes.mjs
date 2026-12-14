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
import { CANONICAL_CACHE_SCOPES } from '../lib/cache-epochs.mjs';
import {
  invalidateWorkspaceCaches,
  invalidateWorkspaceSettingsBootstrapCache
} from '../lib/cache-registry.mjs';
import {
  inMemoryRunProgressCache,
  activeRunAbortControllers
} from '../modules/newborn/run-queue-state.mjs';
import { POST_CRAWL_FANOUT_PATH, executePostCrawlFanout } from '../modules/fanout/post-crawl-fanout.mjs';
import { normalizeRawUrlPathForRouter, parseStrictPositiveInt } from '../lib/validators.mjs';
import { isBrowserSessionRequest } from '../http/auth-gate.mjs';
import { buildCircuitBreakerErrorPayload } from '../http/circuit-breaker-guard.mjs';
import { sanitizeParsedJsonBody } from '../http/json-body-sanitizer.mjs';
import {
  requestContextStorage,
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

const CANONICAL_SCOPE_SET = new Set(CANONICAL_CACHE_SCOPES);
const GLOBAL_WILDCARD_SCOPES = new Set(['global', 'all', 'all_folders', '*']);

const FLEET_ROUTABLE_NEWBORN_PATHS = new Set([
  '/api/newborn/cluster/hunt',
  '/api/newborn/cluster/build',
  '/api/newborn/cluster/enrich',
  '/api/newborn/discover'
]);

function isPinterestOutboundProxyGet(method, pathname) {
  if (method !== 'GET') return false;
  return (
    pathname === '/api/keywords/visual-search' ||
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/pins/resolve-shortlink' ||
    /^\/api\/pins\/[^/]+\/annotations-intel$/.test(pathname) ||
    /^\/api\/boards\/[^/]+\/sections$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/boards\/[^/]+\/latest-pins$/.test(pathname) ||
    pathname === '/api/keywords/trends' ||
    pathname === '/api/keywords/trends/popular-pins' ||
    pathname === '/api/keywords/related-interests' ||
    pathname === '/api/keywords/typeahead' ||
    pathname === '/api/newborn/idea-intelligence'
  );
}

function resolveOutboundCircuitBreakerHost(pathname) {
  if (pathname === '/api/keywords/trends' || pathname === '/api/keywords/trends/popular-pins') {
    return 'trends';
  }
  if (
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    pathname === '/api/pins/resolve-shortlink'
  ) {
    return 'api';
  }
  if (
    /^\/api\/creators\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/creators\/[^/]+\/boards\/[^/]+\/latest-pins$/.test(pathname) ||
    /^\/api\/pins\/[^/]+\/related-pins\/hydrate$/.test(pathname)
  ) {
    return 'pidgets';
  }
  return 'www';
}

function isNonDbApiRoute(method, pathname) {
  return (
    pathname === '/api/cache/invalidate' ||
    pathname === '/api/cache/post-crawl-fanout' ||
    pathname === '/api/pins/resolve-shortlink' ||
    pathname === '/api/urls/global-saves' ||
    pathname === '/api/urls/batch-global-saves' ||
    (method === 'GET' && (
      pathname === '/api/workspaces' ||
      pathname === '/api/workspaces/settings' ||
      pathname === '/api/newborn/launchpad' ||
      pathname === '/api/newborn/idea-intelligence' ||
      pathname === '/api/newborn/clusters'
    )) ||
    (method === 'POST' && pathname === '/api/workspaces/switch')
  );
}

function parseOptionalFanoutScopes(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw === 'string') return { ok: true, value: raw };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') return { ok: false, message: 'scopes array entries must be strings.' };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, message: 'scopes must be a string or array of strings.' };
}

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
      /^\/api\/newborn\/candidates\/[^/]+\/fetch-account$/.test(pathname) ||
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
    }

    request.paeApi = { sql, workspaceId, env, ctx: effectiveCtx, searchParams };
  });

  // Authenticated Cache Invalidation Endpoint (atomic multi-scope + machine all-workspaces sentinel + gated resets)
  app.post('/api/cache/invalidate', async (request) => {
    const { workspaceId, searchParams } = request.paeApi;
    const body = await request.json().catch(() => ({}));
    if (body?.scope !== undefined && body?.scope !== null && typeof body.scope !== 'string') {
      return jsonResponse({ success: false, error: 'BAD_REQUEST', message: 'scope must be a string.' }, 400, -1);
    }
    if (body?.scopes !== undefined && body?.scopes !== null) {
      if (!Array.isArray(body.scopes) || body.scopes.some((s) => typeof s !== 'string' || !s.trim())) {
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

    const requestedScopes = [];
    const pushScopeToken = (raw) => {
      const tok = String(raw || '').trim().toLowerCase();
      if (tok && !requestedScopes.includes(tok)) requestedScopes.push(tok);
    };
    if (typeof body?.scope === 'string') {
      for (const part of body.scope.split(',')) pushScopeToken(part);
    }
    if (Array.isArray(body?.scopes)) {
      for (const item of body.scopes) pushScopeToken(item);
    }
    const hasGlobalWildcard = requestedScopes.some((s) => GLOBAL_WILDCARD_SCOPES.has(s));
    const hasWorkspaceWildcard = requestedScopes.includes('workspace');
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
        effectiveScopes = specificScopes.includes('newborn') && !specificScopes.includes('domains')
          ? [...specificScopes, 'domains']
          : specificScopes;
        regRes = invalidateWorkspaceCaches(null, { scopes: effectiveScopes });
        const nonCanonical = effectiveScopes.filter((s) => !CANONICAL_SCOPE_SET.has(s) && s !== 'settings');
        if (nonCanonical.length > 0) await invalidateEdgeCache(...nonCanonical);
      } else {
        regRes = invalidateWorkspaceCaches(null);
        await invalidateEdgeCache();
      }
    } else if (isSpecificScope) {
      regRes = invalidateWorkspaceCaches(targetWorkspaceId, { folderId, scopes: specificScopes });
      const nonCanonical = specificScopes.filter((s) => !CANONICAL_SCOPE_SET.has(s) && s !== 'settings');
      if (nonCanonical.length > 0) await invalidateWorkspaceEdgeCache(targetWorkspaceId, ...nonCanonical);
    } else {
      regRes = invalidateWorkspaceCaches(targetWorkspaceId, { folderId });
      await invalidateWorkspaceEdgeCache(targetWorkspaceId);
    }

    const expandedSet = new Set([...effectiveScopes, ...(regRes?.expanded_scopes || [])]);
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

    try {
      const result = await executePostCrawlFanout({
        sql, env, workspaceId: effectiveWorkspaceId, folderId: fidCheck.value, keywordId: kidCheck.value,
        source: typeof body?.source === 'string' ? body.source : 'crawler',
        scopes: scopesCheck.value
      });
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
}
